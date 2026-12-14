import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { cast, makeWorld, stepWorld } from '../world.mjs';
import { trialAbility } from '../trial.mjs';
import { inspectChipCompatibility, clearChipCache } from '../src/caster.mjs';
import { Profile } from '../src/profile.mjs';
import { WorldStore } from '../src/store.mjs';
import { listSimSystems, unregisterSimSystem } from '../src/sim-hooks.mjs';
import { visionState, isEntityRevealed } from '../src/space.mjs';
import { entityMeta } from '../src/entity-kinds.mjs';
import { StreamingWorld } from '../src/world.mjs';
import { ABYSS_SYSTEM_ID, createAbyssMission, registerAbyssSystem } from '../src/abyss-spiral.mjs';

const beforeImport = listSimSystems();
const nemesis = await import('../src/nemesis.mjs');
const afterImport = listSimSystems();
const { NEMESIS_SYSTEM_ID, registerNemesisSystem, clearNemesisCache, inspectNemesisSpell, sampleNemesisSpells } = nemesis;

/** 每个测试独立注册并清理，适配单进程测试模式。 */
function system(t) {
  t.after(() => unregisterSimSystem(NEMESIS_SYSTEM_ID));
  t.after(clearNemesisCache);
  clearNemesisCache();
  return registerNemesisSystem();
}

/** 所有法术都进入真实 QuickJS，默认只在释放瞬间产生作用。 */
function spell(ops, extra = {}) {
  return { id: 'test-spell', name: '测试术式', description: '用于宿敌真实试演。', tier: 2,
    manaCost: 60, cooldown: 5, duration: .1, element: 'ice', previewRadius: 1,
    source: `function step(view,event,memory){return {ops:event.type==='cast'?${ops}:[],memory};}`, ...extra };
}
const burst = (extra = {}) => spell("[{type:'burst',x:view.target.x,y:view.target.y,radius:.6,damage:18,element:'ice'}]", extra);

/** 清空基础关卡，只留下位于平地的宿敌和玩家。 */
function arena() {
  const w = makeWorld(125);
  Object.assign(w, { paused: false, started: true, enemies: [], props: [], items: [], space: { structures: [] }, camp: { x: -100, y: -100 } });
  w.grid.walls = [];
  Object.assign(w.player, { x: 10, y: 10, z: 0, surfaceId: 'terrain', layer: 'ground', tier: 2 });
  return w;
}

function defector(w, skills = [burst()], extra = {}) {
  const e = { id: 'defector-test', kind: 'defector', name: '灰林叛逃者', team: 'enemy', elite: true,
    hp: 180, maxHp: 180, x: 14, y: 10, z: 0, surfaceId: 'terrain', layer: 'ground',
    homeX: 14, homeY: 10, homeZ: 0, homeSurfaceId: 'terrain', sampledSpells: skills,
    adaptations: [], telegraphUntil: null, telegraphTarget: null, pendingCast: null, cooldownUntil: 0, spellIndex: 0, ...extra };
  w.enemies.push(e);
  return e;
}

function advance(w, duration) {
  for (let i = 0; i < Math.round(duration / .05); i++) stepWorld(w, {}, .05);
}

test('第七层精锐与回声拟态仿写玩家常规和自创法术，越权原语只产生同元素安全弹', t => {
  const sys = registerAbyssSystem();
  t.after(()=>unregisterSimSystem(ABYSS_SYSTEM_ID));
  const shield = spell("[{type:'shield',amount:4,duration:1}]",{id:'generated-veil',name:'藏锋甲',element:'shadow'});
  for (const [skill,custom,eligible] of [[burst({id:'seed-ice'}),false,true],
    [burst({id:'generated-crystal',name:'琉璃碎'}),true,true],[shield,true,false]]) {
    assert.equal(inspectNemesisSpell(skill).eligible,eligible);
    const w=arena();
    w.mission=createAbyssMission('mimic','standard',{adaptive:true});
    w.skills=[{...skill,slot:'q'}];
    const enemy=defector(w,[],{kind:'elite',archetype:custom?'echo-mimic':null,elite:!custom});
    cast(w,'q',{x:1,y:0,targetId:enemy.id,targetX:enemy.x,targetY:enemy.y});
    sys.step(w,.1);
    const rec=w.mission.abyssEvolution.stats.spellCounts[skill.id];
    assert.deepEqual([rec.count,rec.name,rec.element,rec.isCustom,rec.eligible],[1,skill.name,skill.element,custom,eligible]);
    w.mission.floor=7;
    sys.onEnter(w);
    const armed=w.enemies[0];
    assert.deepEqual(armed.mimickedSpell,{id:skill.id,skillId:skill.id,name:skill.name,element:skill.element,isCustom:custom});
    assert.ok(armed.abyssOrgans.includes('organ-arcane-halo'));
    sys.step(w,.1);
    assert.equal(w.projectiles.length,0);
    w.time+=5.5;
    sys.step(w,.1);
    sys.step(w,.1);
    const bolts=w.projectiles.filter(b=>b.tag==='abyss-mimic');
    assert.equal(bolts.length,1);
    assert.deepEqual([bolts[0].team,bolts[0].element,bolts[0].preventHardControl,bolts[0].heroDamageCapPerCast],
      ['enemy',skill.element,true,22]);
    assert.equal(armed.shield??0,0);
    assert.ok(!w.active.some(a=>a.caster.kind==='nemesis'));
    const hp=w.player.hp;
    advance(w,.65);
    assert.ok(w.player.hp<hp && w.player.hp>=hp-22);
    assert.deepEqual(w.ext.casterLog??[],[]);
  }
});

/** 使用系统临时目录中的独立 SQLite 文件，不接触试玩存档。 */
function profileFor(t) {
  const folder = mkdtempSync(join(tmpdir(), 'ashwood-nemesis-'));
  const store = new WorldStore(join(folder, 'profile.sqlite'));
  t.after(() => {
    store.close();
    const tempRoot = resolve(tmpdir());
    const tempPrefix = tempRoot.endsWith(sep) ? tempRoot : tempRoot + sep;
    const target = resolve(folder);
    assert.ok(target !== tempRoot && target.startsWith(tempPrefix));
    rmSync(folder, { recursive: true, force: true });
  });
  return { profile: new Profile(store), store };
}

/** 严格检查世界中没有被 JSON 静默吞掉或改写的值。 */
function assertJSON(value) {
  assert.notEqual(value, undefined);
  assert.notEqual(typeof value, 'function');
  assert.ok(!(value instanceof Map) && !(value instanceof Set));
  if (typeof value === 'number') assert.ok(Number.isFinite(value));
  if (value && typeof value === 'object') for (const child of Object.values(value)) assertJSON(child);
}

test('宿敌导入不注册，显式注册幂等且钩子齐备', t => {
  assert.deepEqual(afterImport, beforeImport);
  const s = system(t);
  assert.equal(s.id, 'nemesis');
  assert.equal(s.priority, 40);
  for (const hook of ['overlay', 'onEnter', 'step', 'onChunkLoad', 'onDamage']) assert.equal(typeof s[hook], 'function');
  registerNemesisSystem();
  assert.equal(listSimSystems().filter(s => s.id === NEMESIS_SYSTEM_ID).length, 1);
});

test('真实宿敌试演拒绝动态拼接的五类越权原语', t => {
  system(t);
  for (const op of ['shift', 'shield', 'push', 'status', 'decoy']) {
    const skill = spell(`[{type:['${op.slice(0, 2)}','${op.slice(2)}'].join(''),x:view.target.x,y:view.target.y}]`, { id: op });
    const direct = trialAbility(skill, 2, { duration: 2.5 }, { casterKind: 'nemesis' });
    assert.equal(direct.passed, false, op);
    assert.ok(direct.errors.length > 0, op);
    const inspected = inspectNemesisSpell(skill);
    assert.equal(inspected.eligible, false, op);
    assert.ok(inspected.errors.some(error => error.includes(op)), JSON.stringify(inspected.errors));
  }
});

test('五个白名单原语真实产出有效表现，空程序不入池', t => {
  system(t);
  const ops = [
    "[{type:'projectile',tag:'bolt',vx:view.aim.x*8,vy:view.aim.y*8,damage:12,life:2,element:'fire'}]",
    "[{type:'burst',x:view.target.x,y:view.target.y,radius:1,damage:12}]",
    "[{type:'beam',x2:view.target.x,y2:view.target.y,damage:10}]",
    "[{type:'marker',tag:'mark',x:view.target.x,y:view.target.y,radius:1,duration:1}]",
    "[{type:'field',x:view.target.x,y:view.target.y,radius:1,damage:5,duration:2}]",
  ];
  const skills = ops.map((op, i) => spell(op, { id: `allowed-${i}` }));
  for (const skill of skills) {
    const result = inspectNemesisSpell(skill);
    assert.equal(result.eligible, true, `${skill.id}: ${JSON.stringify(result.errors)}`);
  }
  assert.equal(inspectNemesisSpell(spell('[]')).eligible, false);
  assert.equal(sampleNemesisSpells(skills, { seed: 'pool', count: 3 }).length, 3);
});

test('同模块命中缓存不重跑试演，清缓存后会重新试演', t => {
  system(t);
  const skill = burst({ moduleHash: 'cache-proof' }), first = inspectNemesisSpell(skill);
  const cached = { moduleHash: 'cache-proof', get source() { throw new Error('重复读取源码'); } };
  assert.equal(inspectNemesisSpell(cached), first);
  clearNemesisCache();
  assert.equal(inspectNemesisSpell({ ...skill, source: 'invalid' }).eligible, false);
});

test('种子抽样与库顺序无关，数量限定一至三，空库和全拒绝库有可施放保底', t => {
  system(t);
  const skills = [burst(), spell("[{type:'field',x:view.target.x,y:view.target.y,radius:1,damage:3,duration:2}]", { id: 'field' })];
  for (const seed of [42, 'ashwood']) {
    assert.deepEqual(sampleNemesisSpells(skills, { seed }), sampleNemesisSpells([...skills].reverse(), { seed }));
    assert.equal(sampleNemesisSpells(skills, { seed, count: 0 }).length, 1);
    assert.equal(sampleNemesisSpells(skills, { seed, count: 9 }).length, 2);
  }
  for (const library of [[], [spell("[{type:'shift',x:1,y:0}]")]]) {
    const sampled = sampleNemesisSpells(library, { seed: 1 });
    assert.equal(sampled.length, 1);
    assert.equal(inspectNemesisSpell(sampled[0]).eligible, true);
  }
});

test('预警严格提前一秒，完整模拟释放后设置冷却', t => {
  const s = system(t), w = arena();
  defector(w);
  s.step(w, .05);
  const e = w.enemies[0], fx = w.effects.find(fx => fx.kind === 'telegraph');
  assert.equal(w.player.hp, 100);
  assert.equal(w.active.length, 0);
  assert.equal(e.telegraphUntil, 1);
  assert.deepEqual(e.telegraphTarget, { x: 10, y: 10, z: 0, radius: 1, label: '测试术式' });
  assert.deepEqual(fx, { id: e.pendingCast.telegraphId, kind: 'telegraph', x: 10, y: 10, z: 0,
    surfaceId: 'terrain', radius: 1, label: '测试术式', element: 'ice', startedAt: 0, until: 1 });
  advance(w, .95);
  assert.equal(w.player.hp, 100);
  advance(w, .05);
  assert.ok(w.player.hp < 100);
  assert.ok(Math.abs(w.enemies[0].cooldownUntil - 6) < 1e-9);
  assert.equal(w.enemies[0].pendingCast, null);
  assert.equal(w.enemies[0].telegraphTarget, null);
  assert.ok(!w.effects.some(fx => fx.kind === 'telegraph'));
  assert.deepEqual(w.ext.casterLog || [], []);
});

test('移动玩家不能改变预警已锁定的落点', t => {
  const s = system(t), w = arena();
  defector(w);
  s.step(w, .05);
  w.player.y = 13;
  advance(w, 1.05);
  assert.equal(w.player.hp, 100);
  const fx = w.effects.find(fx => fx.kind === 'burst');
  assert.deepEqual([fx.x, fx.y], [10, 10]);
});

for (const interruption of ['stunUntil', 'freezeUntil', 'rootUntil', 'death']) test(`预警半秒时${interruption}立即取消且不释放`, t => {
  const s = system(t), w = arena();
  defector(w);
  s.step(w, .05);
  advance(w, .5);
  const e = w.enemies[0];
  if (interruption === 'death') { e.hp = 0; s.onDamage(w, e, 180, {}); }
  else { e[interruption] = 10; s.step(w, .05); }
  assert.equal(e.pendingCast, null);
  assert.equal(e.telegraphUntil, null);
  assert.equal(e.telegraphTarget, null);
  assert.ok(!w.effects.some(fx => fx.kind === 'telegraph'));
  advance(w, 1.5);
  assert.equal(w.player.hp, 100);
  assert.equal(w.projectiles.length + w.fields.length + w.active.length, 0);
});

test('高伤复合法术即时及延迟合计封顶二十二，恢复不重置且无硬控位移', t => {
  const s = system(t), w = arena();
  const skill = spell(`[
    {type:'burst',x:view.target.x,y:view.target.y,radius:.6,damage:18,impulse:-3,element:'ice'},
    {type:'field',x:view.target.x+.4,y:view.target.y,radius:1,damage:5,duration:4,pull:4,element:'plant'},
    {type:'projectile',tag:'late',vx:view.aim.x*2,vy:view.aim.y*2,damage:14,life:4,element:'ice'}
  ]`);
  defector(w, [skill]);
  s.step(w, .05);
  advance(w, 1.05);
  const active = w.active[0];
  assert.ok(active);
  assert.deepEqual(active.caster.allowedOps, ['projectile', 'burst', 'beam', 'marker', 'field']);
  assert.equal(active.caster.damageScale, .45);
  assert.equal(active.caster.heroDamageCapPerCast, 22);
  assert.equal(active.caster.preventHardControl, true);
  w.enemies[0].cooldownUntil = 100;
  advance(w, .5);
  const restored = JSON.parse(JSON.stringify(w));
  advance(w, 3.4);
  advance(restored, 3.4);
  assert.deepEqual(restored, w);
  assert.ok(w.events.some(e => e.type === 'impact' && e.targetId === 'hero' && e.time > 1.1));
  assert.ok(Math.abs(w.stats.damageTaken - 22) < 1e-9);
  assert.equal(nemesis.getNemesisCastDamage(w, active.id), 22);
  assert.ok(nemesis.getNemesisCastDamage(w, active.id) <= 22);
  assert.equal(w.active.length, 0);
  assert.deepEqual([w.player.x, w.player.y], [10, 10]);
  for (const key of ['chillUntil', 'freezeUntil', 'rootUntil', 'stunUntil']) assert.equal(w.player[key] ?? 0, 0);
  assert.deepEqual(w.ext.casterLog || [], []);
});

test('范围外追近，目标脱离后归位；无空间时仍可移动与施法', t => {
  const s = system(t);
  for (const layered of [true, false]) {
    const w = arena();
    if (!layered) delete w.space;
    defector(w, [burst()], { x: 24, homeX: 24 });
    advance(w, 2);
    assert.ok(w.enemies[0].x < 20.1, '追至十米施法范围');
    assert.ok(w.effects.some(fx => fx.kind === 'telegraph'));
    w.player.x = 100;
    advance(w, 1.1);
    const before = w.enemies[0].x;
    advance(w, .5);
    assert.ok(w.enemies[0].x > before, '脱战后返回出生点');
    assert.ok(w.enemies[0].x <= 24);
    assert.equal(typeof s.step, 'function');
  }
});

test('墙体、楼板和超距均不泄露；首次可见持久化图鉴且情报卡只出现一次', t => {
  const s = system(t), { profile, store } = profileFor(t), w = arena();
  const e = defector(w, [burst()], { cooldownUntil: 100 });
  s.onEnter(w, { profile, overlays: [] });
  assert.equal(entityMeta('defector').revealRule, 'vision');
  const hidden = () => {
    const vision = visionState(w.space, w.player, w.enemies, w.seed, { time: w.time });
    assert.equal(isEntityRevealed(w.space, w.player, e, vision), false);
    s.step(w, 0);
    assert.equal(profile.hasCodex('defector'), false);
    assert.equal(w.ext.nemesis?.intelCards.length ?? 0, 0);
  };
  w.space.structures = [{ bounds: [0, 0, 30, 30], walls: [{ rect: [12, 0, 12.2, 20], z1: 0, z2: 5 }], surfaces: [] }];
  hidden();
  w.space.structures = [{ bounds: [0, 0, 30, 30], walls: [], surfaces: [{ id: 'ceiling', rect: [0, 0, 30, 30], z: 2, holes: [], walkable: true }] }];
  e.z = 4;
  hidden();
  w.space.structures = [];
  e.z = 0; e.x = 50;
  hidden();
  e.x = 14;
  s.step(w, 0);
  assert.ok(profile.hasCodex('defector'));
  assert.ok(new Profile(store).hasCodex('defector'));
  assert.equal(profile.state.codexDetails.defector.title, '灰林叛逃者');
  assert.deepEqual(profile.state.codexDetails.defector.spells, e.sampledSpells);
  const card = w.ext.nemesis.intelCards[0];
  assert.equal(card.duration, 4.5);
  assert.equal(card.until - card.startedAt, 4.5);
  s.step(w, 0);
  assert.equal(w.ext.nemesis.intelCards.length, 1);
  w.time = 4.5;
  s.step(w, 0);
  assert.equal(w.ext.nemesis.intelCards.length, 0);
  const again = arena();
  defector(again, [burst()], { cooldownUntil: 100 });
  s.onEnter(again, { profile: new Profile(store), overlays: [] });
  s.step(again, 0);
  assert.equal(again.ext.nemesis.intelCards.length, 0);
});

test('平面视野受十四米和墙体限制，延后绑定档案仍可补写图鉴', t => {
  const s = system(t), { profile } = profileFor(t), w = arena();
  delete w.space;
  const e = defector(w, [burst()], { x: 25, cooldownUntil: 100 });
  s.step(w, 0);
  assert.equal(w.ext.nemesis?.intelCards.length ?? 0, 0);
  e.x = 14;
  w.grid.walls = [[12, 10]];
  s.step(w, 0);
  assert.equal(w.ext.nemesis?.intelCards.length ?? 0, 0);
  w.grid.walls = [];
  s.step(w, 0);
  assert.equal(w.ext.nemesis.intelCards.length, 1);
  nemesis.flushNemesisCodex(w, profile);
  assert.ok(profile.hasCodex('defector'));
  assert.equal(w.ext.nemesis.intelCards.length, 1);
});

test('生成覆盖仅用于指定世界，装配幂等且保留死亡状态', t => {
  const s = system(t), w = arena();
  for (const mission of ['T1', 'T2', 'T3', 'T4', 'T5']) assert.deepEqual(s.overlay(mission, 3), []);
  for (const mission of ['R', 'A']) {
    assert.equal(s.overlay(mission, 'seed').length, 1);
    assert.deepEqual(s.overlay(mission, 'seed', { disableNemesis: true }), []);
  }
  const overlays = s.overlay('A', 12);
  s.onEnter(w, { overlays, library: [] });
  assert.equal(w.enemies.length, 1);
  const e = w.enemies[0];
  for (const key of ['id', 'kind', 'name', 'elite', 'hp', 'maxHp', 'x', 'y', 'z', 'surfaceId', 'layer', 'homeX', 'homeY', 'homeZ', 'sampledSpells', 'telegraphUntil', 'telegraphTarget', 'adaptations']) assert.ok(Object.hasOwn(e, key), key);
  assert.ok(Math.hypot(e.x - w.player.x, e.y - w.player.y) >= 8);
  assert.equal(e.sampledSpells.length, 1);
  e.hp = 0;
  s.onEnter(w, { overlays, library: [] });
  assert.equal(w.enemies.length, 1);
  assert.equal(w.enemies[0].hp, 0);
  w.enemies = [];
  s.onEnter(w, { overlays, library: [] });
  assert.equal(w.enemies.length, 0, '已卸载的宿敌交给区块恢复，不在入场时复制');
});

test('JSON 恢复保留预警与抽样并复现后续施法', t => {
  const s = system(t), w = arena();
  defector(w);
  s.step(w, 0);
  advance(w, .5);
  assertJSON(w);
  const restored = JSON.parse(JSON.stringify(w));
  assert.deepEqual(restored, w);
  advance(w, .6);
  advance(restored, .6);
  assert.deepEqual(restored, w);
  assertJSON(w);
});

test('真实区块卸载与恢复同步平移宿敌和预警圈时钟', t => {
  const s = system(t), { store } = profileFor(t);
  const game = new StreamingWorld(store, { startTier: 4 });
  game.profile.change('fixture', '开放宿敌休眠测试世界', draft => { draft.tier = 4; draft.trials.T5 = { cleared: true, clears: 1 }; });
  game.create('A', '宿敌休眠测试', 'nemesis-sleep');
  const w = game.runtime;
  Object.assign(w.player, { x: 16, y: 29, z: 0, surfaceId: 'terrain', layer: 'ground' });
  w.enemies = []; w.props = [];
  defector(w, [burst()], { x: 20, y: 29, homeX: 20, homeY: 29 });
  s.step(w, 0);
  const until = w.enemies[0].telegraphUntil, telegraphId = w.enemies[0].pendingCast.telegraphId;
  w.time += .5;
  w.player.x = 160;
  game.syncChunks();
  assert.ok(!w.enemies.some(e => e.id === 'defector-test'));
  w.time += 10;
  w.player.x = 16;
  game.syncChunks();
  const restored = w.enemies.find(e => e.id === 'defector-test');
  assert.ok(restored);
  assert.equal(restored.telegraphUntil, until + 10);
  assert.equal(w.effects.find(fx => fx.id === telegraphId).until, until + 10);
  restored.cooldownUntil = 100;
  const hp = w.player.hp;
  w.time = until + 9.95;
  s.step(w, 0);
  assert.equal(w.player.hp, hp);
  w.time = until + 10;
  s.step(w, 0);
  assert.ok(w.player.hp < hp);
});

test('图鉴兼容旧存档，细节补齐仅写一次且公开副本不能修改档案', t => {
  system(t);
  const { profile, store } = profileFor(t);
  assert.deepEqual(Profile.normalize({ codex: ['old'] }).codex, ['old']);
  assert.deepEqual(Profile.normalize({ codex: ['old'] }).codexDetails, {});
  assert.equal(profile.recordCodex('old'), true);
  assert.equal(profile.recordCodex('old'), false);
  const detail = { title: '旧图鉴', spells: [{ name: '测试术式' }] };
  assert.equal(profile.recordCodex('old', detail), false);
  detail.spells[0].name = '外部改动';
  assert.equal(profile.state.codexDetails.old.spells[0].name, '测试术式');
  const version = profile.version;
  assert.equal(profile.recordCodex('old', { title: '重复' }), false);
  assert.equal(profile.version, version);
  assert.deepEqual(profile.getCodexEntries(), ['old']);
  assert.throws(() => profile.getCodexEntries().push('other'), TypeError);
  assert.deepEqual(profile.public().codex, ['old']);
  assert.deepEqual(new Profile(store).state.codexDetails, profile.state.codexDetails);
});

test('同源码与公开哈希的两套合法预算分别接受真实宿敌与芯片试演',t=>{
  system(t);clearChipCache();t.after(clearChipCache);
  const skill=burst({moduleHash:'same',manaCost:60});
  const cheaper={...skill,manaCost:8};
  for(const [inspect,key] of [[inspectNemesisSpell,'eligible'],[inspectChipCompatibility,'compatible']]){
    assert.equal(inspect(skill)[key],true);
    assert.equal(inspect(cheaper)[key],false);
    assert.equal(inspect({...skill})[key],true);
  }
});
