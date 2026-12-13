import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { makeWorld, buildCasterContext, castAs, stepWorld, DT } from '../world.mjs';
import { trialAbility } from '../trial.mjs';
import { StreamingWorld } from '../src/world.mjs';
import { Profile } from '../src/profile.mjs';
import { WorldStore } from '../src/store.mjs';
import { inspectChipCompatibility, clearChipCache } from '../src/caster.mjs';
import {
  registerCompanionsSystem, syncCompanionsOnEnter, stepCompanions, reviveCompanion,
  resolveCompanionSkill, selectCompanionTarget, companionInteractPriority, onCompanionDamage,
} from '../src/companions.mjs';
import { registerSimSystem, unregisterSimSystem, listSimSystems, emitWorldEnter, emitWorldCamp, emitBeaconLit, resolveInteractPriority } from '../src/sim-hooks.mjs';

function spell(ops = [], extra = {}) {
  return { id: 'chip-test', name: '芯片测试术式', description: '验证共鸣芯片实际行为', manaCost: 20, cooldown: 3, duration: 1, spaceVersion: 2,
    source: `function step(v,e,m){return {ops:e.type==='cast'?${JSON.stringify(ops)}:[],memory:m}}`, ...extra };
}
function arena() {
  const w = makeWorld(42);
  Object.assign(w, { paused: false, enemies: [], props: [], items: [], camp: { x: 2, y: 2 } });
  w.grid.walls = [];
  Object.assign(w.player, { x: 10, y: 10, z: 0, surfaceId: null, layer: 'ground', tier: 3, mana: 50, maxMana: 120 });
  return w;
}
function dummy(id = 'enemy', x = 14, y = 10, extra = {}) {
  return { id, kind: 'rusher', name: '测试目标', x, y, z: 0, hp: 500, maxHp: 500, homeX: x, homeY: y, cooldown: 999, windup: 0, rush: 0, stunUntil: 999, ...extra };
}
function enter(w, skill = spell(), chips = { companion: skill.id, anchor: null }, mission = null) {
  syncCompanionsOnEnter(w, { profile: { state: { chips, tier: 3 } }, mission, skills: [skill] });
  return w.companions[0];
}
function registered(t) {
  const previous = listSimSystems().find(s => s.id === 'companions');
  const system = registerCompanionsSystem();
  t.after(() => { unregisterSimSystem('companions'); if (previous) registerSimSystem(previous); });
  return system;
}
function freeze(value) {
  if (!value || typeof value !== 'object') return;
  Object.values(value).forEach(freeze); Object.freeze(value);
}

test('导入无自动注册；未启用芯片的全部钩子零修改，包括未点亮信标', t => {
  assert.equal(listSimSystems().some(s => s.id === 'companions'), false);
  const system = registered(t);
  assert.equal(system.priority, 20);
  registerCompanionsSystem();
  assert.equal(listSimSystems().filter(s => s.id === 'companions').length, 1);
  for (const active of [false, true]) {
    const w = arena(); delete w.ext; delete w.companions;
    w.props.push({ id: 'b', kind: 'beacon', active, x: 12, y: 10 });
    const before = JSON.stringify(w); freeze(w);
    const ctx = { profile: { state: { chips: active ? {} : { anchor: 'chip' } } }, mission: { id: 'T1' } };
    emitWorldEnter(w, ctx); emitWorldCamp(w, ctx); emitBeaconLit(w, w.props[0], ctx);
    emitWorldEnter(w, null);
    system.step(w, .05); system.onDamage(w, dummy(), 4, { casterKind: 'companion', element: 'fire' });
    assert.equal(system.selectTarget(w, dummy()), null);
    assert.equal(system.interactPriority(w), null);
    assert.equal(JSON.stringify(w), before);
  }
});

test('芯片预检按源码哈希与身份缓存，清理后才重新执行真实沙箱', () => {
  clearChipCache(); let ticks = 0;
  registerSimSystem({ id: 'count-chip-trial', step() { ticks++; } });
  try {
    const skill = spell();
    const first = inspectChipCompatibility(skill);
    assert.deepEqual(first, { compatible: true, reason: null, blocker: null, moduleHash: createHash('sha256').update(skill.source).digest('hex') });
    assert.ok(ticks > 0 && ticks <= 61, '单次预检不超过三秒模拟');
    const count = ticks;
    assert.equal(inspectChipCompatibility({ ...skill, id: 'same-source' }), first);
    assert.equal(ticks, count);
    const anchor = inspectChipCompatibility(skill, 'anchor');
    assert.equal(anchor.compatible, true); assert.notEqual(anchor, first); assert.ok(ticks > count);
    const hashed = { ...skill, moduleHash: 'supplied-hash' };
    assert.equal(inspectChipCompatibility(hashed).moduleHash, 'supplied-hash');
    const beforeHit = ticks;
    assert.equal(inspectChipCompatibility(hashed), inspectChipCompatibility({ ...hashed }));
    assert.equal(ticks, beforeHit);
    clearChipCache();
    assert.notEqual(inspectChipCompatibility(skill), first); assert.ok(ticks > beforeHit);
  } finally { unregisterSimSystem('count-chip-trial'); clearChipCache(); }
});

test('静态预检忽略注释及说明字符串，准确识别两种自身原语', () => {
  clearChipCache();
  const harmless = spell([], { source: `
    // {type:'shift'}; shield();
    /* {type:'shield'}; shift(); */
    function step(v,e,m){
      const help = 'type: "shift"'; const url = 'https://example.test/*shield*/';
      const text = "/* type: 'shield' */"; const queue = [1]; queue.shift();
      return {ops:[],memory:m};
    }
  ` });
  assert.equal(inspectChipCompatibility(harmless).compatible, true);
  for (const [op, reason] of [['shift', '含自身折跃位移，仅限角色亲自施放'], ['shield', '含个人护盾术式，不适配共鸣芯片']]) {
    for (const source of [spell([{ type: op }]).source, `function step(){return {ops:[{'type' /* comment */ : '${op}'}]}}`, `${op}();`]) {
      const result = inspectChipCompatibility(spell([], { source }));
      assert.equal(result.compatible, false); assert.equal(result.blocker, op); assert.equal(result.reason, reason);
    }
  }
  assert.equal(inspectChipCompatibility(spell([{ type: 'shield' }, { type: 'shift' }])).blocker, 'shift');
  assert.equal(inspectChipCompatibility(spell([], { source: `function step(){const url='https://x';return {ops:[{type:'shift'}]}}` })).blocker, 'shift');
});

test('真实试演识别动态位移和运行报错，攻击与控场可通过', () => {
  clearChipCache();
  const dynamic = spell([], { source: `function step(v,e,m){const op='sh'+'ift';return {ops:e.type==='cast'?[{type:op,dx:1,dy:0,distance:1}]:[],memory:m}}` });
  assert.equal(inspectChipCompatibility(dynamic).blocker, 'shift');
  for (const source of [`function step(){throw Error('chip failure')}`, `function step(v,e,m){if(e.type==='tick')throw Error('tick failure');return {ops:[],memory:m}}`]) {
    const result = inspectChipCompatibility(spell([], { source }));
    assert.equal(result.blocker, 'trial'); assert.equal(result.reason, '芯片沙箱预检未通过，请选用稳定攻击或控场术式');
    assert.ok(result.errors.some(e => e.includes('failure')));
  }
  const attack = spell([{ type: 'burst', x: 14, y: 12, radius: 1, damage: 2, element: 'ice' }]);
  for (const kind of ['companion', 'anchor', 'nemesis']) assert.equal(inspectChipCompatibility(attack, kind).compatible, true);
});

test('档案芯片权限、卸装联动与图鉴幂等写入均可从 SQLite 恢复', () => {
  const seed = { chips: { companion: 'old' }, codex: ['first'], equipped: { r: 'keep' }, custom: 1 };
  const normalized = Profile.normalize(seed);
  assert.deepEqual(normalized.chips, { companion: 'old', anchor: null }); assert.deepEqual(normalized.codex, ['first']);
  assert.notEqual(normalized.codex, seed.codex); assert.equal(normalized.equipped.r, 'keep'); assert.equal(normalized.custom, 1);
  assert.deepEqual(Profile.normalize({ codex: null }).codex, []);
  const folder = mkdtempSync(join(tmpdir(), 'ashwood-chips-')), file = join(folder, 'profile.sqlite');
  let store = new WorldStore(file);
  try {
    let profile = new Profile(store);
    assert.throws(() => profile.setChip('q', 'chip'), { message: '无效的共鸣芯片槽位' });
    assert.throws(() => profile.setChip('companion', 'chip'), { message: '达到复合学者（Tier 2）后开放巡修员共鸣芯片槽' });
    profile.raiseTier(2); profile.setChip('companion', 'chip');
    assert.throws(() => profile.setChip('anchor', 'chip'), { message: '达到地区守护者（Tier 3）后开放哨戒锚点芯片槽' });
    const oldPublic = profile.public();
    profile.raiseTier(3); profile.setChip('anchor', 'chip'); profile.setEquipped('q', 'chip');
    profile.recordCodex('defector'); const version = profile.version; profile.recordCodex('defector');
    assert.equal(profile.version, version); assert.deepEqual(profile.public().codex, ['defector']);
    assert.equal(oldPublic.chips.anchor, null); assert.equal(profile.public().chips.anchor, 'chip');
    store.close(); store = new WorldStore(file); profile = new Profile(store);
    assert.deepEqual(profile.public().chips, { companion: 'chip', anchor: 'chip' });
    assert.deepEqual(profile.public().codex, ['defector']);
    profile.unequipSkill('chip');
    assert.equal(profile.state.equipped.q, undefined); assert.deepEqual(profile.public().chips, { companion: null, anchor: null });
    profile.setChip('companion', 'new'); profile.setChip('companion', '');
    assert.deepEqual(new Profile(store).public().chips, { companion: null, anchor: null });
  } finally { store.close(); rmSync(folder, { recursive: true, force: true }); }
});

test('入场只在指定场景生成一次巡修员，绑定定义可 JSON 恢复并换芯片', () => {
  for (const mission of [{ id: 'T1' }, { id: 'T2' }]) {
    const w = arena(), before = structuredClone(w);
    enter(w, spell(), undefined, mission); assert.deepEqual(w, before);
  }
  for (const mission of [null, { id: 'T3' }, { id: 'T4' }, { id: 'T5' }, { id: 'R' }, { kind: 'raid' }]) {
    const w = arena(), skill = spell(), c = enter(w, skill, undefined, mission);
    assert.equal(c.id, 'companion-1'); assert.equal(c.name, '灰林巡修员'); assert.equal(c.hp, 90); assert.equal(c.maxHp, 90);
    assert.equal(c.state, 'follow'); assert.equal(c.stasisUntil, null); assert.equal(c.stuckAt, null);
    assert.ok(Math.hypot(c.x - w.player.x, c.y - w.player.y) <= 2);
    assert.deepEqual(c.lastProgressPos, { x: c.x, y: c.y, z: c.z });
    enter(w, skill, undefined, mission); assert.equal(w.companions.length, 1);
    assert.deepEqual(JSON.parse(JSON.stringify(w.ext)), w.ext); assert.deepEqual(JSON.parse(JSON.stringify(c)), c);
    const restored = JSON.parse(JSON.stringify(w));
    assert.deepEqual(resolveCompanionSkill(restored, restored.companions[0]), skill);
    const next = spell([], { id: 'replacement' }); enter(w, next, undefined, mission);
    assert.equal(w.companions[0].equippedChip, next.id); assert.deepEqual(resolveCompanionSkill(w, next.id), next);
  }
});

test('定义解析支持当前技能、上下文数组与字典，锚点在信标点亮后才启用', t => {
  const w = arena(), skill = spell(); w.skills = [skill];
  assert.equal(resolveCompanionSkill(w, skill.id), skill);
  const newer = { ...skill, cooldown: 6 };
  assert.equal(resolveCompanionSkill(w, skill.id, { chipSkills: { [skill.id]: newer } }), newer);
  assert.equal(resolveCompanionSkill(w, skill.id, { library: [newer] }), newer);
  assert.equal(resolveCompanionSkill(w, 'missing'), null);
  registered(t);
  w.props.push({ id: 'b', kind: 'beacon', active: false, x: 11, y: 10, z: 0 });
  const ctx = { profile: { state: { chips: { anchor: skill.id }, tier: 3 } }, skills: [skill] };
  emitWorldEnter(w, ctx); assert.deepEqual(w.ext, {}); assert.equal(w.companions.length, 0);
  w.props[0].active = true; emitBeaconLit(w, w.props[0], ctx);
  assert.equal(w.ext.chips.anchor, skill.id); assert.equal(w.companions.length, 0);
});

test('巡修员按 4.8m/s 跟随、推进未亮信标、近敌拉扯，并受墙体阻挡', () => {
  const w = arena(), c = enter(w); c.x = 4; w.player.x = 12;
  stepCompanions(w, .1); assert.ok(Math.abs(c.x - 4.48) < 1e-8); assert.equal(c.state, 'follow');
  w.props.push({ id: 'repair', kind: 'beacon', x: 8, y: 10, z: 0, active: false });
  stepCompanions(w, .1); assert.equal(c.state, 'repair'); assert.equal(c.targetBeaconId, 'repair');
  w.props[0].active = true; w.enemies = [dummy('close', c.x + 1, 10)];
  c.equippedChip = null; const before = c.x; stepCompanions(w, .1);
  assert.equal(c.state, 'kite'); assert.ok(c.x < before);
  w.enemies = []; c.x = 9.5; w.player.x = 14; w.grid.walls = [[10, 10]];
  for (let i = 0; i < 10; i++) stepCompanions(w, .1);
  assert.ok(c.x <= 9.7, '不能穿过实体墙');
});

test('连续三秒无法靠近才脱困，跨层落点同步高度与表面，正常推进不传送', () => {
  const w = arena();
  w.space = { structures: [{ surfaces: [{ id: 'upper', rect: [2, 2, 28, 20], z: 4, layer: 'upper', walkable: true, holes: [] }], walls: [], links: [], terrainHoles: [] }] };
  Object.assign(w.player, { z: 4, surfaceId: 'upper', layer: 'upper' });
  const c = enter(w); assert.equal(c.z, 4);
  Object.assign(c, { z: 0, surfaceId: 'terrain', layer: 'ground' });
  stepCompanions(w, .1); assert.equal(c.stuckAt, 0);
  w.time = 2.99; stepCompanions(w, .1); assert.equal(c.z, 0);
  w.time = 3; stepCompanions(w, .1);
  assert.equal(c.z, 4); assert.equal(c.surfaceId, 'upper'); assert.equal(c.layer, 'upper'); assert.equal(c.stuckAt, null);
  assert.ok(Math.hypot(c.x - w.player.x, c.y - w.player.y) <= 2);
  const flat = arena(), follower = enter(flat); follower.x = 3; flat.player.x = 25;
  stepCompanions(flat, .1); flat.time = 3; stepCompanions(flat, .1);
  assert.ok(follower.x < 5, '有效靠近玩家时不能误传送');
  flat.time = 6.01; stepCompanions(flat, 0);
  assert.ok(Math.hypot(follower.x - flat.player.x, follower.y - flat.player.y) <= 2, '水平失联同样可脱困');
});

test('真实敌方施法令巡修员进入十二秒休整，不掉补给，计时结束恢复54HP', t => {
  registered(t);
  const w = arena(), c = enter(w); Object.assign(c, { hp: 1, x: 14 });
  const enemy = dummy('attacker', 17); w.enemies = [enemy];
  const hit = spell([{ type: 'burst', x: 14, y: 10, radius: .5, damage: 2, element: 'ice' }]);
  castAs(w, buildCasterContext('nemesis', enemy, { damageScale: 1 }), hit, { x: -1, y: 0 }, { rethrow: true });
  const down = w.companions[0];
  assert.equal(down.hp, 0); assert.equal(down.stasis, true); assert.equal(down.state, 'stasis');
  assert.equal(down.stasisUntil, 12); assert.equal(down.emergencyAt, 0); assert.equal(w.drops.length, 0);
  w.time = 11.99; stepCompanions(w, 0); assert.equal(down.hp, 0);
  w.time = 12; stepCompanions(w, 0);
  assert.equal(down.hp, 54); assert.equal(down.stasis, false); assert.equal(down.stasisUntil, null); assert.equal(down.state, 'follow');
  down.hp = -1; w.time = 20; stepCompanions(w, 0); assert.equal(down.stasisUntil, 32);
  down.stasisUntil = null; w.time = 100; stepCompanions(w, 0); assert.equal(down.stasis, true);
});

test('F 唤醒高于信标交互，距离、同层和遮挡均限制交互与直接调用', t => {
  registered(t);
  const w = arena(), c = enter(w); c.hp = 0; stepCompanions(w, 0);
  assert.deepEqual(resolveInteractPriority(w, { id: 'beacon', priority: 0 }), { kind: 'revive-companion', id: c.id, priority: 10, label: '唤醒巡修员' });
  assert.equal(reviveCompanion(w, c.id), true); assert.equal(c.hp, 54); assert.equal(c.stasisUntil, null); assert.equal(c.state, 'follow');
  assert.equal(reviveCompanion(w, c.id), false);
  c.hp = 0; stepCompanions(w, 0); c.x = 6;
  assert.equal(companionInteractPriority(w), null); assert.equal(reviveCompanion(w, c.id), false);
  c.x = 9; c.z = 4; assert.equal(companionInteractPriority(w), null); assert.equal(reviveCompanion(w, c.id), false);
  c.z = 0; c.x = 8.5; w.player.x = 10.5; w.grid.walls = [[9, 10]];
  assert.equal(companionInteractPriority(w), null); assert.equal(reviveCompanion(w, c.id), false);
});

test('敌人只优先选择六米内更近、同层可见且未休整的巡修员', () => {
  const w = arena(), c = enter(w), enemy = dummy('enemy', 4);
  assert.equal(selectCompanionTarget(w, enemy), c);
  c.hp = 0; assert.equal(selectCompanionTarget(w, enemy), null);
  c.hp = 90; c.stasis = true; assert.equal(selectCompanionTarget(w, enemy), null);
  c.stasis = false; c.z = 4; assert.equal(selectCompanionTarget(w, enemy), null);
  c.z = 0; c.x = 11; assert.equal(selectCompanionTarget(w, enemy), null);
  c.x = 9; w.player.x = 3; assert.equal(selectCompanionTarget(w, enemy), null);
  w.player.x = 10; w.grid.walls = [[6, 10]]; assert.equal(selectCompanionTarget(w, enemy), null);
});

test('巡修员与已亮锚点实际施法，事务后独立冷却保留且不扣玩家魔力', t => {
  registered(t);
  const w = arena(), skill = spell([{ type: 'burst', x: 14, y: 10, radius: .5, damage: 2, element: 'ice' }]);
  w.props = [{ id: 'lit', kind: 'beacon', active: true, x: 11, y: 12, z: 0 }, { id: 'dark', kind: 'beacon', active: false, x: 28, y: 18, z: 0 }];
  const c = enter(w, skill, { companion: skill.id, anchor: skill.id }); w.enemies = [dummy()];
  const mana = w.player.mana; stepCompanions(w, 0);
  assert.equal(w.enemies[0].hp, 496); assert.equal(w.player.mana, mana); assert.equal(w.stats.createdDamage, 0);
  assert.notEqual(w.companions[0], c, '真实施法已提交新实体引用');
  assert.equal(w.companions[0].cooldownUntil, 4.5); assert.equal(w.props[0].nextChipCastAt, 5.5);
  assert.equal(w.props[1].nextChipCastAt, undefined);
  assert.deepEqual(w.active.map(a => a.caster.kind), ['companion', 'anchor']);
  for (let i = 0; i < 88; i++) stepWorld(w, {}, DT);
  assert.equal(w.enemies[0].hp, 496);
  for (let i = 0; i < 4; i++) stepWorld(w, {}, DT);
  assert.equal(w.enemies[0].hp, 494, '4.5秒后只有巡修员再次施法');
  for (let i = 0; i < 20; i++) stepWorld(w, {}, DT);
  assert.equal(w.enemies[0].hp, 492, '5.5秒后锚点独立再次施法');
});

test('芯片冷却倍率、14m边界及同层视线限制，失败施法也保留冷却', () => {
  const w = arena(), skill = spell([], { cooldown: 8 });
  enter(w, skill); w.enemies = [dummy('enemy', 23.01)];
  stepCompanions(w, 0); assert.equal(w.active.length, 0);
  w.enemies[0].x = 23; w.enemies[0].z = 4; stepCompanions(w, 0); assert.equal(w.active.length, 0);
  w.enemies[0].z = 0; w.grid.walls = [[15, 10]]; stepCompanions(w, 0); assert.equal(w.active.length, 0);
  w.grid.walls = []; stepCompanions(w, 0);
  assert.equal(w.companions[0].cooldownUntil, 9.2);
  w.props = [{ id: 'b', kind: 'beacon', active: true, x: 9, y: 10, z: 0 }]; w.ext.chips.anchor = skill.id;
  stepCompanions(w, 0); assert.equal(w.props[0].nextChipCastAt, 10);
  const bad = arena(); enter(bad, spell([], { source: `function step(){throw Error('bad chip')}` })); bad.enemies = [dummy()];
  stepCompanions(bad, 0); assert.equal(bad.ext.casterLog.length, 1); assert.equal(bad.companions[0].cooldownUntil, 4.5);
  stepCompanions(bad, 0); assert.equal(bad.ext.casterLog.length, 1);
});

test('跨单位共鸣在2.5秒内接续异系伤害，单次12伤害、8回魔并保留JSON状态', () => {
  const w = arena(); enter(w); const target = dummy(); w.enemies = [target]; w.time = 10;
  onCompanionDamage(w, target, 2, { casterKind: 'companion', element: 'ice' });
  assert.deepEqual(w.ext.sharedResonance, { element: 'ice', casterKind: 'companion', targetId: target.id, until: 12.5 });
  onCompanionDamage(w, target, 2, { element: 'ice' }); assert.equal(target.hp, 500);
  w.time = 12.5; onCompanionDamage(w, target, 2, { casterKind: 'hero', element: 'wind' });
  assert.equal(target.hp, 488); assert.equal(w.player.mana, 58); assert.equal(w.ext.sharedResonance, null);
  const fx = w.effects.at(-1);
  assert.equal(fx.kind, 'resonance'); assert.equal(fx.until, 13.1); assert.equal(fx.z, 0); assert.equal(fx.surfaceId, null);
  onCompanionDamage(w, target, 2, { element: 'fire' }); assert.equal(target.hp, 488);
  onCompanionDamage(w, target, 2, { casterKind: 'anchor', element: 'ice' });
  w.player.mana = 119; onCompanionDamage(w, target, 2, { element: 'wind' }); assert.equal(w.player.mana, 120);
  assert.deepEqual(JSON.parse(JSON.stringify(w.ext)), w.ext);
});

test('共鸣排除超时、远处、跨层、非玩家与递归伤害，可接续附近目标', () => {
  const w = arena(); enter(w); const first = dummy('first'), nearby = dummy('nearby', 16), far = dummy('far', 22);
  w.enemies = [first, nearby, far];
  const prime = () => onCompanionDamage(w, first, 1, { casterKind: 'anchor', element: 'ice' });
  prime(); onCompanionDamage(w, far, 1, { element: 'wind' }); assert.equal(far.hp, 500);
  nearby.z = 4; onCompanionDamage(w, nearby, 1, { element: 'wind' }); assert.equal(nearby.hp, 500);
  nearby.z = 0; onCompanionDamage(w, nearby, 1, { casterKind: 'nemesis', element: 'wind' }); assert.equal(nearby.hp, 500);
  onCompanionDamage(w, nearby, 1, { resonance: true, element: 'wind' }); assert.equal(nearby.hp, 500);
  w.time = 2.51; onCompanionDamage(w, nearby, 1, { element: 'wind' }); assert.equal(nearby.hp, 500);
  prime(); onCompanionDamage(w, nearby, 1, { element: 'wind' }); assert.equal(nearby.hp, 488);
  w.ext.sharedResonance = null; onCompanionDamage(w, first, 0, { casterKind: 'anchor', element: 'ice' }); assert.equal(w.ext.sharedResonance, null);
  onCompanionDamage(w, first, 1, null); assert.equal(w.ext.sharedResonance, null);
});

test('真实芯片命中后玩家施法触发额外共鸣，不会重复消耗同一记录', t => {
  registered(t);
  const w = arena(), attack = element => spell([{ type: 'burst', x: 14, y: 10, radius: .5, damage: 2, element }], { id: element });
  enter(w, attack('ice')); w.enemies = [dummy()]; stepCompanions(w, 0);
  assert.equal(w.enemies[0].hp, 498); assert.equal(w.ext.sharedResonance.casterKind, 'companion');
  castAs(w, buildCasterContext('hero', w.player), attack('wind'), { x: 1, y: 0 }, { rethrow: true });
  assert.equal(w.enemies[0].hp, 484); assert.equal(w.player.mana, 58); assert.equal(w.ext.sharedResonance, null);
  assert.equal(w.effects.filter(e => e.kind === 'resonance').length, 1);
});

test('工坊芯片容器独立、文案权限精确，灌注和兼容性变更触发重绘', async () => {
  class Node {
    constructor(tag) { this.tag = tag; this.children = []; this.dataset = {}; this.attributes = {}; this.value = ''; this.classList = { add() {}, remove() {} }; }
    append(...children) { this.children.push(...children); }
    replaceChildren(...children) { this.children = children; }
    add(child) { this.append(child); }
    setAttribute(key, value) { this.attributes[key] = value; }
    addEventListener() {}
  }
  const oldDocument = globalThis.document, oldOption = globalThis.Option, nodes = new Map(), clicks = [];
  globalThis.document = { createElement: tag => new Node(tag), getElementById: id => { if (!nodes.has(id)) nodes.set(id, new Node('div')); return nodes.get(id); } };
  globalThis.Option = Node;
  try {
    const source = readFileSync(new URL('../public/workshop-ui.mjs', import.meta.url), 'utf8').replace("'/shared/economy.mjs'", JSON.stringify(new URL('../src/economy.mjs', import.meta.url).href));
    const { createWorkshopUI } = await import('data:text/javascript;base64,' + Buffer.from(source).toString('base64'));
    const skill = spell(), state = { profile: { tier: 1, equipped: {}, chips: {} }, library: [skill] };
    const ui = createWorkshopUI({ onEquipChip: (...args) => clicks.push(args) });
    const row = () => nodes.get('magicList').children[0], chips = () => row().children.find(n => n.className === 'chip-actions').children;
    ui.renderLibrary(state);
    assert.equal(row().children.find(n => n.className === 'magic-actions').children.filter(n => n.tag === 'button').length, 7);
    assert.equal(row().children.findIndex(n => n.className === 'chip-actions'), row().children.findIndex(n => n.className === 'magic-actions') + 1);
    assert.deepEqual(chips().map(b => b.textContent), ['伙伴共鸣芯片', '哨戒锚点芯片']);
    assert.ok(chips().every(b => b.disabled));
    assert.equal(chips()[0].title, '达到复合学者（Tier 2）后开放随行伙伴共鸣芯片槽（适配巡修员 / 铁卫魔像 / 星盘鸦）');
    assert.equal(chips()[1].title, '达到地区守护者（Tier 3）后开放哨戒锚点芯片槽');
    state.profile.tier = 2; ui.renderLibrary(state); assert.equal(chips()[0].disabled, false); assert.equal(chips()[1].disabled, true);
    chips()[0].onclick(); assert.deepEqual(clicks, [[skill, 'companion']]);
    state.profile.tier = 3; state.profile.chips = { companion: skill.id, anchor: skill.id }; ui.renderLibrary(state);
    assert.deepEqual(chips().map(b => b.textContent), ['✓ 已灌注伙伴', '✓ 已灌注锚点']); assert.ok(chips().every(b => b.attributes['aria-pressed'] === 'true'));
    state.profile.companionKind = 'golem'; ui.renderLibrary(state);
    assert.deepEqual(chips().map(b => b.textContent), ['✓ 已灌注 · 铁卫魔像', '✓ 已灌注锚点']);
    state.profile.companionKind = 'raven'; state.profile.chips = {}; ui.renderLibrary(state);
    assert.deepEqual(chips().map(b => b.textContent), ['伙伴芯片 · 星盘鸦', '哨戒锚点芯片']);
    state.profile.tier = 3; delete state.profile.companionKind; state.profile.chips = { companion: skill.id, anchor: skill.id }; ui.renderLibrary(state);
    const previous = row(); skill.chipCompatibility = { anchor: { compatible: false, reason: '含个人护盾术式，不适配共鸣芯片' } }; ui.renderLibrary(state);
    assert.notEqual(row(), previous); assert.equal(chips()[1].disabled, true); assert.equal(chips()[1].title, skill.chipCompatibility.anchor.reason);
    skill.chipCompatibility.anchor.compatible = true; state.profile.chips = {}; ui.renderLibrary(state);
    assert.equal(chips()[1].disabled, false); assert.equal(chips()[1].title, ''); assert.equal(chips()[1].attributes['aria-pressed'], 'false');
    const legacy = createWorkshopUI({}); legacy.renderLibrary(state); assert.doesNotThrow(() => chips()[0].onclick());
  } finally { globalThis.document = oldDocument; globalThis.Option = oldOption; }
});

test('注册巡修员系统后未装备芯片的21条Trace哈希与冻结基线一致', t => {
  registered(t);
  const library = JSON.parse(readFileSync(new URL('../fixtures/library.json', import.meta.url), 'utf8'));
  const baseline = JSON.parse(readFileSync(new URL('../fixtures/trace-baseline.json', import.meta.url), 'utf8'));
  const scenarios = [
    ['outpost-hall', { name: 'trace-hall', scene: 'outpost', hero: { x: 16, y: 16, z: 0 }, target: { x: 16, y: 10, z: 0 }, enemies: [{ id: 'same', x: 16, y: 10, z: 0 }, { id: 'up', x: 16, y: 10, z: 4 }, { id: 'down', x: 16, y: 10, z: -4 }], duration: 3, restoreAt: .5 }],
    ['outpost-terrace', { name: 'trace-terrace', scene: 'outpost', hero: { x: 17, y: 23, z: 4 }, target: { x: 23, y: 23, z: 4 }, enemies: [{ id: 'open', x: 23, y: 23, z: 4 }], duration: 3, restoreAt: .5 }],
    ['outpost-basement', { name: 'trace-basement', scene: 'outpost', hero: { x: 16, y: 16, z: -4 }, target: { x: 16, y: 10, z: -4 }, enemies: [{ id: 'below', x: 16, y: 10, z: -4 }], duration: 3, restoreAt: .5 }],
  ];
  const stableJSON = value => JSON.stringify(value, (_key, item) => item && typeof item === 'object' && !Array.isArray(item) ? Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]])) : item);
  assert.equal(baseline.records.length, 21);
  for (const skill of library) for (const [scenarioName, scenario] of scenarios) {
    const expected = baseline.records.find(r => r.skillId === skill.id && r.scenarioName === scenarioName);
    const report = trialAbility(skill, Math.max(skill.tier || 2, 2), scenario);
    const hash = createHash('sha256').update(stableJSON({ passed: report.passed, trace: report.trace, events: report.events, metrics: report.metrics })).digest('hex');
    assert.equal(hash, expected.hash, `${skill.name} / ${scenarioName}`);
  }
});

test('冷快照只做静态预览，真实装备拒绝动态位移，后台试演更新同一字段',async t=>{
  clearChipCache();t.after(clearChipCache);
  const store=new WorldStore(':memory:'),skill=spell([],{
    source:"function step(v,e,m){return {ops:e.type==='cast'?[{type:['shi','ft'].join(''),x:v.hero.x,y:v.hero.y}]:[],memory:m};}"
  });
  store.saveLibrary([skill]);
  const game=new StreamingWorld(store,{startTier:4});
  t.after(()=>{game.cancelInspections();store.close();});
  let steps=0;registerSimSystem({id:'snapshot-preflight-count',step(){steps++;}});
  t.after(()=>unregisterSimSystem('snapshot-preflight-count'));
  const cold=game.snapshot();
  assert.equal(steps,0);assert.equal(cold.library[0].chipCompatibility.companion.compatible,true);
  assert.throws(()=>game.equipChip('companion',skill.id));assert.equal(game.profile.state.chips.companion,null);
  while(game.inspectionTasks.length)await new Promise(resolve=>setImmediate(resolve));
  const warm=game.snapshot(cold.epoch);
  assert.ok(warm.epoch>cold.epoch);assert.equal(warm.library[0].chipCompatibility.companion.compatible,false);
});
