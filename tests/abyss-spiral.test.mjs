import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { closeSync, mkdtempSync, openSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { cast, combatStatus, damage, makeWorld, stepWorld, swordAttack } from '../world.mjs';
import { trialAbility } from '../trial.mjs';
import { ABYSS_BOONS, ABYSS_DIFFICULTY_PROFILES, ABYSS_DOMAIN_LAWS, ABYSS_MUTATIONS, ABYSS_SYSTEM_ID, abyssBoonCards, abyssCombatTuning,
  abyssMutationCards, abyssStructure, boonChoices, createAbyssMission, mergeAbyssBoons, registerAbyssSystem } from '../src/abyss-spiral.mjs';
import { DIFFICULTIES } from '../src/economy.mjs';
import { counterElementFor } from '../src/evolution.mjs';
import { stepCompanions } from '../src/companions.mjs';
import { CHUNK_SIZE, GENERATOR_VERSION_V2 } from '../src/generator.mjs';
import { evaluateZoneModifiers } from '../src/modifiers.mjs';
import { monsterSpeed, tuneMonster } from '../src/monster-affixes.mjs';
import { buildRoomFromTemplate, RAID_ROOM_TEMPLATES } from '../src/raid-rooms.mjs';
import { clearSimSystems, emitSimHit, listSimSystems } from '../src/sim-hooks.mjs';
import { WorldStore } from '../src/store.mjs';
import { StreamingWorld } from '../src/world.mjs';
import { abyssAssembly, ABYSS_COMBAT_MODULES, ABYSS_COVER_VARIANTS, ABYSS_ELITE_FORMATIONS,
  ABYSS_MECHANISM_SETS, ABYSS_SPECIES_SQUADS, ABYSS_THEMES, composeAbyssRoom, rotateAbyssModule } from '../src/abyss-composer.mjs';
import { validateStructureReachability } from '../src/pieces.mjs';
import { bodyBlocked, heightAt, inside, supports } from '../src/space.mjs';
import { AFFIX_CATALOG, MONSTER_CATALOG } from '../public/monster-catalog.mjs';

function cleanSystems(t) {
  clearSimSystems();
  t.after(() => clearSimSystems());
}

function interact(game, prop) {
  assert.ok(prop);
  Object.assign(game.runtime.player, { x: prop.x, y: prop.y, z: prop.z, surfaceId: prop.surfaceId, layer: prop.layer });
  assert.equal(game.nearby()?.id, prop.id);
  game.activate();
}

test('深渊目录完整，显式注册后对沙箱及非深渊世界保持空操作', t => {
  cleanSystems(t);
  assert.equal(ABYSS_BOONS.length, 36);
  assert.equal(new Set(ABYSS_BOONS.map(b => b.id)).size, 36);
  assert.deepEqual([...new Set(ABYSS_BOONS.map(b => b.category))],
    ['元素增伤', '施法运转', '剑技协同', '生存续航与协同']);
  const client = readFileSync(new URL('../public/v4-client-boot.mjs', import.meta.url), 'utf8');
  const clientRows = client.split('const boonCatalog = new Map([')[1].split('].map(')[0].trim().split('\n');
  assert.deepEqual(clientRows.map(line => JSON.parse(line.trim().replace(/,$/, ''))),
    ABYSS_BOONS.map(({id, name, category, description}) => [id, name, category, description]));
  assert.deepEqual(['balanced','greatsword','rapier'].map(weapon => ABYSS_BOONS.filter(b => b.weaponTag === weapon).length), [3,3,3]);
  assert.equal(ABYSS_BOONS.filter(b => b.highTier).length, 3);
  assert.equal(ABYSS_MUTATIONS.length, 6);
  assert.equal(new Set(ABYSS_MUTATIONS.map(m => m.id)).size, 6);
  for (const entry of ABYSS_BOONS) {
    assert.match(entry.name, /^\p{Script=Han}+$/u);
    assert.match(entry.category, /^\p{Script=Han}+$/u);
    assert.doesNotMatch(entry.description, /[a-zA-Z_]/);
  }
  const skill = JSON.parse(readFileSync(new URL('../fixtures/library.json', import.meta.url), 'utf8'))[0];
  const scenario = { name: 'abyss-sandbox-inert', duration: 1 };
  const baseline = trialAbility(skill, 2, scenario);
  assert.deepEqual(listSimSystems(), []);
  const system = registerAbyssSystem();
  assert.deepEqual(listSimSystems().map(s => s.id), [ABYSS_SYSTEM_ID]);
  assert.deepEqual(trialAbility(skill, 2, scenario), baseline);
  for (const mission of [null, { kind: 'trial', abyss: true }, { kind: 'raid' }, { kind: 'persistent' }]) {
    const w = makeWorld();
    w.mission = mission;
    w.ext.abyss = { boons: ABYSS_BOONS.map(b => b.id), cooldowns: {} };
    const before = structuredClone(w);
    system.onEnter(w);
    system.step(w, .1);
    system.onDamage(w, w.enemies[0], 10);
    system.onHit(w, { source: 'sword', kind: 'target', targetId: w.enemies[0].id, damage: 10 });
    system.onSpellOp(w, { caster: { kind: 'hero' } });
    assert.equal(system.selectTarget(w, w.enemies[0]), null);
    system.onCamp(w);
    assert.deepEqual(w, before);
  }
});

const repeatBoon = (id, count) => Array(count).fill(id);
const near = (actual, expected) => assert.ok(Math.abs(actual - expected) < 1e-8, `${actual} ≠ ${expected}`);

test('深渊增幅可重复取得，资源线性叠加，其余数值按阈值软递减', t => {
  const store = new WorldStore(':memory:');
  t.after(() => store.close());
  const game = new StreamingWorld(store, { startTier: 4, emptyLibrary: true });
  game.startMission('ABYSS', { seed: 'boon-stacks' });
  const w = game.runtime, m = w.mission;
  const ids = [...repeatBoon('boon-iron-vitality', 5), ...repeatBoon('boon-deep-well', 5),
    ...repeatBoon('boon-abyss-bastion', 2), ...repeatBoon('boon-abyss-conduit', 2)];
  for (const id of ids) {
    m.pendingBoonChoice = [id];
    game.chooseAbyssBoon(id);
  }
  assert.deepEqual(w.ext.abyss.boons, ids);
  assert.deepEqual(m.chosenBoons, ids);
  assert.equal(w.player.maxHp, 505);
  assert.equal(w.player.maxMana, 440);
  assert.equal(w.player.bonuses.shieldCapBonus, 90);
  w.ext.abyss.boons = [];
  game.applyBonuses();
  assert.deepEqual(w.ext.abyss.boons, ids);
  assert.deepEqual(game.snapshot().mission.chosenBoonCards.map(({id, stacks}) => [id, stacks]),
    [['boon-iron-vitality',5],['boon-deep-well',5],['boon-abyss-bastion',2],['boon-abyss-conduit',2]]);
  assert.equal(Object.hasOwn(abyssBoonCards(['boon-fire-core'])[0], 'stacks'), false);
  assert.equal(Object.hasOwn(w.player.bonuses, 'swordMods'), false);

  const small = mergeAbyssBoons(['boon-windrunner','boon-quick-chant','boon-wide-domain']);
  assert.deepEqual([small.moveSpeedScale,small.cooldownScale,small.areaScale], [1.16,.85,1.22]);
  const count = 12;
  const stacked = mergeAbyssBoons([
    ...repeatBoon('boon-windrunner',count), ...repeatBoon('boon-quick-chant',count), ...repeatBoon('boon-wide-domain',count),
    ...repeatBoon('boon-abyss-overdrive',2),
  ]);
  near(stacked.moveSpeedScale, 1.55+.55*(1-Math.exp(-(1.16**count-1.55)/.55)));
  near(stacked.cooldownScale, .25+.20*(.85**count/.45));
  near(stacked.areaScale, 2.2+Math.log1p(1.22**count*(1+.03*19)**2-2.2)*.65);
  const lateArea = mergeAbyssBoons(repeatBoon('boon-wide-domain',5000)).areaScale;
  assert.ok(Number.isFinite(lateArea) && lateArea > stacked.areaScale);
  const overflow = mergeAbyssBoons([...repeatBoon('boon-sword-echo',4), ...repeatBoon('boon-finisher-mastery',3)]);
  assert.deepEqual([overflow.swordWaveLevel,overflow.swordFinisherLevel], [2,1]);
  assert.deepEqual(overflow.swordMods, { waveDamageMult:1.22**2, finisherDamageMult:1.25**2 });
  near(overflow.moveSpeedScale, 1.06**3);
  const fire20 = repeatBoon('boon-fire-core', 20);
  const dmgByDiff = ['standard', 'hazard', 'cataclysm', 'abyss'].map(diff =>
    mergeAbyssBoons(fire20, {}, [], undefined, diff).elementDamageMult.fire);
  assert.ok(dmgByDiff[0] > dmgByDiff[1] && dmgByDiff[1] > dmgByDiff[2] && dmgByDiff[2] > dmgByDiff[3]);
});

test('候选优先给未拥有增幅，每十层保留高阶席位，集齐后仍可选择所有分类', () => {
  const m = createAbyssMission('catalog-order');
  const byId = new Map(ABYSS_BOONS.map(boon => [boon.id,boon]));
  const allIds = [...byId.keys()];
  for (const weapon of ['balanced','greatsword','rapier']) {
    const own = new Set(), categories = new Set();
    for (let floor = 1; floor <= 60; floor++) {
      m.floor = floor;
      m.unlockedHighTierBoons = Math.floor((floor - 1) / 10);
      m.chosenBoons = [...own];
      const choices = boonChoices(m,weapon);
      assert.deepEqual(choices, boonChoices(m,weapon));
      assert.equal(new Set(choices).size, 3);
      if (floor < 10) assert.ok(choices.every(id => !byId.get(id).highTier));
      if (floor % 10 === 0) assert.ok(choices.some(id => byId.get(id).highTier));
      if (allIds.filter(id => !own.has(id) && (floor >= 10 || !byId.get(id).highTier)).length >= 3 &&
        (floor % 10 !== 0 || allIds.some(id => byId.get(id).highTier && !own.has(id))))
        assert.ok(choices.every(id => !own.has(id)));
      own.add(choices[0]);
      if (floor >= 40) for (const id of choices) categories.add(byId.get(id).category);
    }
    assert.deepEqual(own, new Set(allIds));
    assert.equal(categories.size, 4);
  }
});

test('十八种骨架四向旋转，遍历机关和掩体后所有占位仍可步行抵达', () => {
  const nextOptions = [{label:'研究点'},{label:'残骸'}];
  const themes = Object.keys(ABYSS_THEMES), covers = Object.keys(ABYSS_COVER_VARIANTS);
  const appliedCovers = new Set();
  assert.equal(ABYSS_COMBAT_MODULES.length, 18);
  assert.equal(Object.keys(ABYSS_MECHANISM_SETS).length, 9);
  for (const mod of ABYSS_COMBAT_MODULES) for (const rotation of [0,90,180,270]) {
    const turned = rotateAbyssModule(mod,rotation);
    const liftAvailable = turned.surfaces.some(f => f.z > 0 && f.zEnd === undefined);
    for (const [i,mechanism] of Object.keys(ABYSS_MECHANISM_SETS).entries()) for (const coverVariant of covers) {
      const context = [mod.id, rotation, mechanism, coverVariant].join(' ');
      const room = {floor:49,nextOptions,assembly:{moduleId:mod.id,rotation,theme:themes[i % themes.length],
        mechanismIds:[mechanism],squadId:'pursuit',seedSalt:i,coverVariant}};
      const s = composeAbyssRoom(room), space = {structures:[s],arenaBounds:s.bounds};
      if (coverVariant === 'none') assert.deepEqual(composeAbyssRoom(JSON.parse(JSON.stringify(room))),s);
      if (s.walls.length > turned.walls.length) appliedCovers.add(coverVariant);
      const [left, top, right, bottom] = s.bounds, W = right-left, D = bottom-top;
      assert.ok(W >= 24 && W <= 48 && D >= 22 && D <= 44);
      assert.ok(Math.ceil(right/CHUNK_SIZE)-Math.floor(left/CHUNK_SIZE) <= 3);
      assert.ok(Math.ceil(bottom/CHUNK_SIZE)-Math.floor(top/CHUNK_SIZE) <= 3);
      assert.ok(s.spawn.x >= 0 && s.spawn.y >= 0 && s.spawn.x < 32 && s.spawn.y < 32);
      assert.deepEqual(s.anchors.filter(a=>a.portal).map(a=>[a.y,a.z]),[[2.2,0],[2.2,0]]);
      assert.deepEqual(s.anchors.filter(a=>!a.team && !a.portal).map(a=>a.kind),
        mechanism === 'wind' && !liftAvailable ? [] : ABYSS_MECHANISM_SETS[mechanism]);
      for (const l of s.links) {
        if (l.kind === 'lift') {
          assert.deepEqual(l.landing,s.anchors.find(a=>a.kind==='wind-turbine').updraft.landing);
          assert.ok(!bodyBlocked(space,l.landing));
        } else for (const p of [l.start,l.end]) {
          assert.equal(heightAt(s.surfaces.find(f=>f.id===l.surface),p.x,p.y),p.z);
          assert.ok(supports(space,p.x,p.y).some(f=>f.id===p.surfaceId && f.height===p.z));
        }
      }
      const slots = [...s.anchors, ...s.decors, ...turned.enemySlots, ...turned.propSlots, ...turned.portalSlots];
      for (const a of slots) {
        assert.ok(supports(space,a.x,a.y).some(f=>
          (f.id===a.surfaceId || f.id===s.id+':'+a.surfaceId) && f.height===a.z), context);
        assert.ok(!bodyBlocked(space,a),context+' '+a.id);
        if (a.team==='enemy') assert.ok(Math.hypot(a.x-s.spawn.x,a.y-s.spawn.y)>=5);
      }
      // 可达性校验默认只检查信标，将全部占位槽视作信标以证明全模块皆纯步行可达。
      const beacons = slots.map(a=>({...a,kind:'beacon',
        surfaceId:a.surfaceId.startsWith(s.id+':') ? a.surfaceId : s.id+':'+a.surfaceId}));
      assert.ok(validateStructureReachability({...s,anchors:beacons}));
      const pad = [s.spawn.x-3,s.spawn.y-5,s.spawn.x+3,s.spawn.y+1];
      for (let x=pad[0]; x<=pad[2]; x+=.5) for (let y=pad[1]; y<=pad[3]; y+=.5) {
        assert.deepEqual(supports(space,x,y).map(f=>f.height),[0],context);
        assert.ok(!bodyBlocked(space,{x,y,z:0}),context);
      }
      assert.ok(!slots.some(a=>inside(a,pad,-.5)),context);
    }
  }
  assert.deepEqual(appliedCovers, new Set(covers.filter(id=>id !== 'none')));
});

test('49–72 层牌组可重现，跨圈不连续复用骨架、转角组合或精英编组', () => {
  const seed = 'abyss-deck-rotation', templateId = 'test-template';
  const decks = () => Array.from({length:24}, (_,i)=>abyssAssembly(seed,49+i,templateId));
  const assemblies = decks();
  assert.deepEqual(decks(), assemblies);
  assert.equal(new Set(assemblies.map(a=>a.moduleId)).size, ABYSS_COMBAT_MODULES.length);
  assert.equal(new Set(assemblies.map(a=>a.formationId)).size, ABYSS_ELITE_FORMATIONS.length);
  assert.deepEqual(new Set(assemblies.map(a=>a.coverVariant)),
    new Set(Object.keys(ABYSS_COVER_VARIANTS).filter(id=>id !== 'none')));
  const templates = createAbyssMission(seed).rooms[0];
  for (let i=0; i<assemblies.length; i++) {
    const floor = 49+i, assembly = assemblies[i], prev = assemblies[i-1];
    const formation = ABYSS_ELITE_FORMATIONS.find(f=>f.id===assembly.formationId);
    if (prev) {
      assert.notDeepEqual([assembly.moduleId,assembly.rotation], [prev.moduleId,prev.rotation]);
      assert.notEqual(assembly.formationId,prev.formationId);
    }
    assert.ok(ABYSS_SPECIES_SQUADS[assembly.squadId].every(id=>
      Object.hasOwn(MONSTER_CATALOG,id) || ['rusher','ranger','elite'].includes(id)));
    const room = { ...templates, floor, assembly };
    const structure = composeAbyssRoom(room);
    assert.deepEqual(abyssStructure({seed, rooms:[room], activeMutations:[]}), structure);
    const combatTuning = abyssCombatTuning(DIFFICULTIES.abyss,floor,['mut-gale-currents']);
    const w = { seed, time:0, mission:{kind:'abyss',floor}, combatTuning };
    assert.ok(combatTuning.speedMult <= 1.45);
    const enemies = structure.anchors.filter(a=>a.team === 'enemy');
    assert.ok(enemies.some(e=>e.elite));
    for (const enemy of enemies) {
      tuneMonster(w,enemy);
      if (enemy.elite) assert.deepEqual(enemy.spellAffixes,formation.affixes);
      assert.equal(enemy.spellAffixes.length, 2);
      assert.ok(enemy.spellAffixes.every(id=>Object.hasOwn(AFFIX_CATALOG,id)));
      assert.ok(monsterSpeed(w,{...enemy,wardHasteUntil:1}) <= 1.45);
    }
  }
  for (let floor=1; floor<49; floor++) {
    const assembly = abyssAssembly(seed,floor,templateId);
    assert.ok(assembly.coverVariant && assembly.coverVariant!=='none');
    assert.ok(assembly.formationId && ABYSS_ELITE_FORMATIONS.some(f=>f.id===assembly.formationId));
    if (floor===1) assert.ok(['sentries','vanguard','spores','casters','grove'].includes(assembly.squadId));
  }
  const combatDecks = Array.from({length:90}, (_,i)=>49+i)
    .filter(floor=>floor%3!==0 && floor%5!==0)
    .map(floor=>abyssAssembly(seed,floor,templateId));
  assert.equal(new Set(combatDecks.map(a=>a.moduleId)).size, ABYSS_COMBAT_MODULES.length);
  assert.equal(new Set(combatDecks.map(a=>a.formationId)).size, ABYSS_ELITE_FORMATIONS.length);
  for (let i=1; i<combatDecks.length; i++) {
    assert.notDeepEqual([combatDecks[i].moduleId,combatDecks[i].rotation],
      [combatDecks[i-1].moduleId,combatDecks[i-1].rotation]);
    assert.notEqual(combatDecks[i].formationId,combatDecks[i-1].formationId);
  }
});

test('围死守军的掩体先被剥离，骨架也损坏时才回退到模板', t => {
  const mission = createAbyssMission('abyss-cover-fallback'), room = mission.rooms[0];
  const mod = structuredClone(ABYSS_COMBAT_MODULES.find(m=>m.id==='staggered-bastion'));
  mod.id = 'test-surrounded-guards';
  mod.walls = [];
  mod.enemySlots = [[14,14],[18,14],[14,16],[18,16]].map(([x,y])=>({...mod.spawnPad,x,y}));
  ABYSS_COMBAT_MODULES.push(mod);
  ABYSS_COVER_VARIANTS['test-enclosure'] = [
    [-5,-4,5,-3.5], [-5,3.5,5,4], [-5,-3.5,-4.5,3.5], [4.5,-3.5,5,3.5],
  ];
  t.after(() => {
    ABYSS_COMBAT_MODULES.pop();
    delete ABYSS_COVER_VARIANTS['test-enclosure'];
  });
  mission.floor = room.floor = 49;
  Object.assign(room.assembly,{moduleId:mod.id,rotation:0,theme:'missing-theme',squadId:'veterans',
    coverVariant:'test-enclosure',formationId:'lance-haste'});
  const blocked = composeAbyssRoom(room);
  assert.equal(blocked.walls.length,4);
  assert.equal(blocked.theme,'outpost');
  assert.deepEqual(blocked.decors.map(d=>d.kind),ABYSS_THEMES.outpost);
  const repaired = abyssStructure(mission);
  assert.deepEqual(repaired,composeAbyssRoom({...room,assembly:{...room.assembly,coverVariant:'none'}}));
  assert.equal(room.assembly.coverVariant,'test-enclosure');
  assert.ok(validateStructureReachability(repaired));
  const broken = structuredClone(mission), legacy = structuredClone(mission);
  mod.surfaces.push({ ...mod.surfaces[0], id:'isolated', rect:[13,12,19,18], z:4, layer:'upper' });
  mod.enemySlots = mod.enemySlots.map(p=>({...p,z:4,surfaceId:'isolated',layer:'upper'}));
  Object.assign(legacy.rooms[0],RAID_ROOM_TEMPLATES.find(t=>t.id===room.templateId));
  delete legacy.rooms[0].assembly;
  const fallback = abyssStructure(broken);
  assert.deepEqual(fallback,abyssStructure(legacy));
  assert.ok(validateStructureReachability(fallback));
});

test('旧房间与损坏的拼装描述都能恢复模板，特殊层仍沿用原节奏', () => {
  const mission = createAbyssMission('abyss-test-1'), room = mission.rooms[0];
  assert.ok(room.assembly);
  const old = structuredClone(mission);
  delete old.rooms[0].assembly;
  const broken = structuredClone(mission);
  broken.rooms[0].assembly.moduleId = 'retired-module';
  const fallback = abyssStructure(broken);
  assert.ok(validateStructureReachability(fallback));
  assert.strictEqual(abyssStructure(broken),fallback);
  assert.equal(fallback.anchors.filter(a=>a.portal).length,2);
  assert.deepEqual(abyssStructure(old).surfaces.map(s=>s.id),fallback.surfaces.map(s=>s.id));
  assert.notDeepEqual(abyssStructure(mission),fallback);
  assert.equal(createAbyssMission('abyss-test-1').abyssEvolution.enabled,false);
});

test('画像只统计玩家命中，抗性、控制、反震和偏转依层生效，相克与共鸣按抗前伤害破甲', t => {
  cleanSystems(t);
  const store = new WorldStore(':memory:');
  t.after(()=>store.close());
  const game = new StreamingWorld(store,{startTier:4,registerSystems:true});
  game.setDifficulty('standard');
  game.startMission('ABYSS',{seed:'abyss-test-1'});
  const w = game.runtime, evo = w.mission.abyssEvolution;
  assert.equal(evo.enabled,true);
  const system = listSimSystems().find(s=>s.id===ABYSS_SYSTEM_ID);
  const fresh = () => {
    const enemy = {...w.player,id:'guard',kind:'elite',name:'守卫',elite:true,team:'enemy',hp:300,maxHp:300,
      x:w.player.x+1,shield:0,wardShield:0,adaptations:[],stunUntil:0};
    w.enemies = [enemy];
    return enemy;
  };
  let e = fresh();
  damage(w,e,10,{team:'hero',casterKind:'companion',element:'wind'});
  damage(w,e,10,{team:'environment',element:'fire'});
  assert.equal(evo.stats.totalDamage,0);
  damage(w,e,20,{team:'hero',element:'fire',kind:'melee'});
  damage(w,e,2,{team:'hero',element:'plant',kind:'melee'});
  assert.equal(evo.stats.byElement.fire,20);
  assert.equal(evo.stats.debuffs.root,1);
  const enter = floor => {
    w.mission.floor=floor;
    e = fresh();
    system.onEnter(w);
  };
  enter(3);
  assert.equal(evo.profile.dominantElement,'fire');
  assert.deepEqual(e.abyssOrgans,['organ-crystal-spines','organ-venom-sac']);
  assert.equal(e.abyssControlReduction,.4);
  damage(w,e,20,{team:'hero',element:'fire'});
  assert.equal(e.hp,289);
  e.adaptations.push('adapt-carapace');
  damage(w,e,20,{team:'hero',element:'fire'});
  assert.equal(e.hp,280);
  damage(w,e,2,{team:'hero',element:'plant'});
  assert.ok(Math.abs(e.rootUntil-w.time-.9)<1e-8);
  for (const source of [{element:'ice'},{element:'fire',isResonance:true}]) {
    e.abyssBreakUntil=e.adaptationBrokenUntil=e.staggerUntil=0;
    e.abyssBreakProgress=0;
    e.abyssBreakThreshold=30;
    e.windup=e.rush=10;
    const hp=e.hp;
    damage(w,e,10,{team:'hero',...source});
    assert.equal(e.abyssBreakProgress,source.isResonance?15:10);
    assert.ok(!e.abyssBreakUntil);
    const before=e.hp,remaining=source.isResonance?10:20;
    damage(w,e,remaining,{team:'hero',...source});
    assert.equal(before-e.hp,1.5*remaining);
    assert.ok(e.hp<hp);
    assert.deepEqual([e.abyssBreakProgress,e.abyssBreakUntil,e.staggerUntil,e.adaptationBrokenUntil,e.windup,e.rush],
      [0,w.time+3,w.time+3,w.time+3,0,0]);
    damage(w,e,20,{team:'hero',element:'fire'});
    assert.equal(e.lastHitAmount,27);
    damage(w,e,1,{team:'hero',element:'plant'});
    assert.equal(e.rootUntil,w.time+1.5);
    assert.ok(w.effects.some(f=>f.kind==='resonance'));
  }
  enter(5);
  assert.equal(e.abyssTacticalCounter,'thorns');
  assert.ok(e.abyssOrgans.includes('organ-bone-shield'));
  assert.equal(evo.profile.resistances.fire,.5);
  const hp=w.player.hp;
  damage(w,e,5,{team:'hero',kind:'melee'});
  assert.ok(w.player.hp<hp);
  const reflected=w.player.hp;
  damage(w,e,5,{team:'hero',kind:'melee'});
  assert.equal(w.player.hp,reflected);
  assert.equal(e.abyssCounterReadyAt,w.time+1.8);
  w.player.hp=1;
  w.time+=2;
  damage(w,e,5,{team:'hero',kind:'melee'});
  assert.equal(w.player.hp,1);
  damage(w,e,500,{team:'hero',abilityId:'beam',element:'wind'});
  enter(7);
  assert.equal(e.abyssTacticalCounter,'deflect-blink');
  assert.equal(e.abyssControlReduction,.6);
  assert.equal(evo.profile.resistances.wind,.55);
  assert.ok(e.abyssOrgans.includes('organ-shadow-wings'));
  damage(w,e,10,{team:'hero',abilityId:'beam',element:'wind'});
  assert.equal(e.wardShield,12);
  assert.equal(e.abyssCounterReadyAt,w.time+5.5);
  assert.deepEqual(game.snapshot().mission.abyssEvolution,evo);
  assert.match(evo.profile.counterHint,/暗影.*共鸣.*3 秒/);
  assert.ok(w.journal.some(n=>n.text.includes(evo.profile.briefing)));
});

test('跨槽共鸣穿过微盾按抗前值积累，破甲追伤只结算一次', () => {
  const w=makeWorld();
  w.mission=createAbyssMission('resonance','standard',{adaptive:true});
  w.grid.walls=[];
  Object.assign(w.player,{x:10,y:10,tier:3});
  w.skills=['fire','wind'].map((element,i)=>({id:'seed-'+element,slot:i?'e':'q',element,name:'引信',
    tier:2,manaCost:10,cooldown:1,duration:.2,source:'function step(view,event,memory){return {ops:[],memory}}'}));
  const e={id:'guard',name:'棘甲守卫',kind:'elite',x:12,y:10,hp:100,maxHp:100,shield:20,shieldUntil:9,
    abyssResistances:{wind:.55},abyssCounterElement:'shadow',abyssBreakThreshold:18};
  w.enemies=[e];
  const aim={x:1,y:0,targetX:12,targetY:10};
  cast(w,'q',aim);
  cast(w,'e',aim);
  const guard=w.enemies[0];
  assert.equal(guard.abyssBreakUntil,w.time+3);
  assert.equal(guard.hp,94);
  assert.equal(guard.shield,8);
  const event=w.events.find(evt=>evt.type==='resonance');
  assert.equal(event.pair,'fire+wind');
  assert.ok(!Object.hasOwn(event,'isResonance'));
});

function swordWorld(weapon, ids, abyss = true) {
  const w = makeWorld();
  if (abyss) w.mission = createAbyssMission('sword-combat');
  w.time = 10;
  w.paused = false;
  w.grid.walls = [];
  w.enemies = [];
  w.props = [];
  Object.assign(w.player,{ x:10,y:10,weapon,tier:4,mana:20,bonuses:mergeAbyssBoons(ids) });
  return w;
}

function swordTarget(x, y = 10, extra = {}) {
  return { id:`target-${x}-${y}`,name:'守卫',kind:'rusher',x,y,hp:150,maxHp:150,cooldown:99,stunUntil:99,...extra };
}

const swordAim = { targetX:13,targetY:10 };

test('制式长剑扩展冲刺与满月命中范围，剑气提速增伤、穿透回蓝，满月缩短已解锁槽冷却', () => {
  const w = swordWorld('balanced',['boon-longsword-cleave','boon-longsword-pierce','boon-longsword-flow',
    'boon-longsword-flow','boon-finisher-mastery','boon-finisher-mastery',...repeatBoon('boon-sword-echo',3)]);
  const p = w.player;
  const dashTarget = swordTarget(14.3);
  w.enemies = [dashTarget];
  p.dashStrikeUntil = w.time+1;
  swordAttack(w,swordAim);
  near(dashTarget.hp,150-16.5);
  const dashWave = w.projectiles[0];
  near(dashWave.vx,15*1.25);
  near(dashWave.damage,7*1.22*1.35);

  const moonTarget = swordTarget(14.2);
  w.enemies = [moonTarget];
  p.upgrades.extraSlots = 1;
  p.comboStep = 2;
  Object.assign(p.cooldowns,{ melee:0,q:13,e:10.4,1:15,2:15 });
  swordAttack(w,swordAim);
  assert.deepEqual([p.cooldowns.q,p.cooldowns.e,p.cooldowns[1],p.cooldowns[2]],[12,10,14,15]);
  near(moonTarget.hp,150-17*1.25);

  w.projectiles = [];
  w.enemies = [];
  p.cooldowns.melee = 0;
  p.comboUntil = 0;
  p.enchant = {element:'wind',until:15};
  p.mana = 20;
  swordAttack(w,swordAim);
  const wave = w.projectiles[0];
  assert.equal(wave.pierce,2);
  w.enemies = [12,13,14,15].map(x => swordTarget(x));
  for (let i = 0; i < 8; i++) stepWorld(w,{},.05,{locomotion:false});
  assert.deepEqual(w.enemies.map(e => e.hp < e.maxHp),[true,true,true,false]);
  near(p.mana,20+3+2*3+.4*2.2);
});

test('灰林重剑验证霸体底线、铁山冲撞、偏转护盾和一次性增伤、重砸破甲失衡', () => {
  const ids = [...repeatBoon('boon-greatsword-poise',3),...repeatBoon('boon-greatsword-parry',2),
    'boon-greatsword-shatter','boon-finisher-mastery'];
  const w = swordWorld('greatsword',ids), p = w.player;
  const dashTarget = swordTarget(12);
  w.enemies = [dashTarget];
  p.dashStrikeUntil = 11;
  swordAttack(w,swordAim);
  near(dashTarget.hp,150-17*1.75*1.28**3);
  damage(w,p,20,{team:'enemy'});
  near(p.hp,93);

  w.enemies = [];
  p.cooldowns.melee = 0;
  p.comboUntil = 0;
  const bolt = { id:'incoming',team:'enemy',x:11,y:10,vx:-5,vy:0,damage:5,until:12,hitIds:[] };
  w.projectiles = [bolt];
  swordAttack(w,swordAim);
  assert.equal(bolt.team,'hero');
  assert.equal(p.shield,16);
  assert.equal(p.shieldUntil,Number.MAX_SAFE_INTEGER);
  assert.equal(w.ext.greatswordParryEmpoweredUntil,15);
  const target = swordTarget(12);
  w.enemies = [target];
  p.cooldowns.melee = 0;
  p.comboUntil = 0;
  swordAttack(w,swordAim);
  near(target.hp,150-17*1.15*1.25**2);
  assert.equal(w.ext.greatswordParryEmpoweredUntil,undefined);

  const shielded = swordTarget(12,10,{shield:20,ward:'magic',elite:true});
  w.enemies = [shielded];
  p.cooldowns.melee = 0;
  p.comboStep = 2;
  swordAttack(w,swordAim);
  near(shielded.hp,150-(17*1.85*1.35-20));
  assert.equal(shielded.shield,0);
  assert.equal(shielded.ward,null);
  near(shielded.staggerUntil,13.35);
});

test('流光细剑延伸刺击与星爆、强化弱点和回复，其他世界仍按原剑技结算', () => {
  const ids = ['boon-rapier-crit','boon-rapier-star',...repeatBoon('boon-rapier-focus',2),'boon-finisher-mastery'];
  const w = swordWorld('rapier',ids), p = w.player;
  const dashTarget = swordTarget(17,10,{windup:11});
  w.enemies = [dashTarget];
  p.dashStrikeUntil = 11;
  swordAttack(w,swordAim);
  near(dashTarget.hp,150-7.5*1.85*1.35*1.25);
  assert.equal(p.mana,37);
  p.comboStep = 2;
  p.cooldowns.melee = 0;
  p.enchant = {element:'ice',until:11};
  const starCenter = swordTarget(16), bystander = swordTarget(16,12.1);
  w.enemies = [starCenter,bystander];
  swordAttack(w,swordAim);
  assert.ok(starCenter.hp<150);
  near(bystander.hp,150-6*1.35);
  near(w.effects.find(f => f.kind==='burst').radius,1.8*1.25);
  const skill = { id:'seed-focus-test',slot:'q',element:'fire',name:'引信',tier:2,manaCost:20,cooldown:1,duration:.2,
    source:'function step(view,event,memory){return {ops:[],memory}}' };
  w.skills = [skill];
  const before = p.mana;
  assert.equal(cast(w,'q').focused,true);
  near(w.player.mana,before-20+4+6);

  const ordinary = swordWorld('rapier',ids,false), baseline = swordWorld('rapier',[],false);
  for (const world of [ordinary,baseline]) {
    world.enemies = [swordTarget(12,10,{windup:11})];
    world.skills = [skill];
    world.player.focusStacks = 3;
    world.player.focusUntil = 11;
    world.player.dashStrikeUntil = 11;
    swordAttack(world,swordAim);
    cast(world,'q');
  }
  assert.deepEqual(ordinary.enemies,baseline.enemies);
  assert.deepEqual(ordinary.projectiles,baseline.projectiles);
  assert.equal(ordinary.player.mana,baseline.player.mana);
});

test('权威入口尊重关闭选项，SQLite 恢复保留已冻结的本层画像与后续统计', t => {
  cleanSystems(t);
  const dir=mkdtempSync(join(tmpdir(),'abyss-profile-')), filename=join(dir,'world.sqlite');
  let store=new WorldStore(filename);
  t.after(()=>{store.close();rmSync(dir,{recursive:true,force:true});});
  let game=new StreamingWorld(store,{registerSystems:true,startTier:4});
  game.startMission('ABYSS',{seed:'abyss-test-1',adaptive:false});
  let w=game.runtime;
  damage(w,w.enemies[0],5,{team:'hero',element:'fire'});
  assert.equal(w.mission.abyssEvolution.stats.totalDamage,0);
  game.camp();
  game.startMission('ABYSS',{seed:'abyss-test-1'});
  w=game.runtime;
  for (let i=1;i<=3;i++) {
    for (const e of w.enemies) damage(w,e,9999,{team:'hero',element:'plant'});
    game.tick(1/30);
    interact(game,w.props.find(p=>p.portal));
  }
  assert.equal(w.mission.floor,4);
  damage(w,w.enemies[0],3,{team:'hero',element:'ice'});
  const saved=structuredClone(w.mission.abyssEvolution);
  assert.deepEqual(saved.profile.resistances,{plant:.45});
  game.save();store.close();store=new WorldStore(filename);
  game=new StreamingWorld(store,{registerSystems:true,startTier:4});
  assert.deepEqual(game.snapshot().mission.abyssEvolution,saved);
  assert.ok(game.runtime.enemies.every(e=>e.abyssResistances.plant===.45));
});

test('深渊一至十层经权威入口清层、择门、结算与重开，整备和首领节奏稳定', t => {
  cleanSystems(t);
  const directory = mkdtempSync(join(tmpdir(), 'ashwood-abyss-'));
  const filename = join(directory, 'test.sqlite');
  let store = new WorldStore(filename);
  t.after(() => { store.close(); rmSync(directory, { recursive: true, force: true }); });
  let game = new StreamingWorld(store, { startTier: 4, registerSystems: true });
  assert.throws(() => store.createWorld('ABYSS', '保留编号', 'test'), /保留/);
  game.create('A', '持久世界', 'abyss-test-home');
  const base = structuredClone(game.runtime.player.bonuses);
  game.camp();
  game.startMission('ABYSS', { seed: 'abyss-test-1' });
  assert.equal(game.world.version, GENERATOR_VERSION_V2);
  assert.equal(game.world.seed, 'abyss-test-1');
  const w = game.runtime, m = w.mission;
  assert.equal(game.snapshot().world.kind, 'abyss');
  assert.deepEqual(game.snapshot().world.ruinWaypoints, []);

  for (let floor = 1; floor <= 10; floor++) {
    const room = m.rooms[0];
    assert.equal(m.floor, floor);
    assert.equal(m.rooms.length, 1);
    assert.equal(room.nextOptions.length, 2);
    assert.deepEqual(room.nextOptions.map(option => option.rewardType), ['boon-upgrade', 'abyss-temper']);
    assert.ok(room.nextOptions.every(option => option.floor === floor + 1));
    assert.equal(room.rest, [3, 6, 9].includes(floor));
    assert.equal(room.boss, [5, 10].includes(floor));
    assert.equal(Boolean(room.assembly),!(room.rest || room.boss || room.eventKind==='wager'));
    assert.equal(game.chunks.size, 9);
    assert.ok(w.enemies.every(enemy => monsterSpeed(w, { ...enemy, spellAffixes: ['tailwind-haste'], wardHasteUntil: w.time + 1 }) <= 1.45));

    if (room.rest) {
      assert.ok(room.cleared, '抵达整备层即可通行');
      const spring = w.props.find(e => e.raidSpring), anvil = w.props.find(e => e.raidAnvil);
      assert.ok(spring && anvil);
      assert.ok(w.props.some(e => e.challengeChest));
      if (floor === 3) {
        w.player.hp = 50;
        w.player.mana = 20;
        interact(game, spring);
        assert.equal(w.player.hp, 50 + w.player.maxHp * .4);
        assert.equal(w.player.mana, Math.min(w.player.maxMana, 20 + w.player.maxMana * .6));
        const salvage = game.profile.state.salvage;
        interact(game, anvil);
        assert.equal(game.profile.state.salvage - salvage, 23);
        assert.equal(w.player.forgedSwordUntil, w.time + 45);
      }
    }
    if (room.boss) {
      assert.equal(room.bossFloor, floor);
      assert.ok(w.enemies.some(e => e.boss && e.hp > 0));
    }
    if (floor === 10) {
      assert.equal(m.activeMutations.length, 1);
      assert.equal(room.rewardMultiplier, 2);
    }

    // 通过伤害入口处理孢巢甲壳、首领阶段锁血与倒下时可能出现的暗影回响。
    for (let wave = 0; wave < 6 && w.enemies.some(e => e.hp > 0); wave++) {
      for (const enemy of [...w.enemies]) damage(w, enemy, 10000, { team: 'hero', element: 'fire' });
      game.tick(1 / 30);
    }
    if (!room.cleared) game.tick(1 / 30);
    assert.equal(m.clearedFloors, floor, JSON.stringify({ room: room.templateId, paused: w.paused, hp: w.player.hp, enemies: w.enemies.map(e => [e.kind, e.hp]) }));
    assert.ok(room.cleared);
    const options = m.pendingBoonChoice;
    assert.equal(new Set(options).size, 3);
    assert.ok(options.every(id => ABYSS_BOONS.some(boon => boon.id === id)));
    const doors = w.props.filter(e => e.portal);
    assert.equal(doors.length, 2);
    assert.ok(doors.every(e => e.active));
    if (room.boss) {
      assert.ok(game.profile.state.relics.pendingChoices.some(choice => choice.choiceId === m.runId + ':abyss-boss-f' + floor));
      const rewards = game.profile.ledger(8);
      const factor = room.rewardMultiplier * (m.activeMutations.includes('mut-rich-spoils') ? 1.25 : 1);
      const bossRp = Math.round(10 * factor * 1.3), bossSal = Math.round(10 * factor * 1.3);
      const flrRp = Math.round(8 * factor * 1.3), flrSal = Math.round(14 * factor * 1.3);
      assert.deepEqual(rewards.filter(row => ['abyss-floor', 'abyss-boss'].includes(row.kind)).slice(0, 2)
        .map(({ rp, salvage }) => [rp, salvage]), [[0, bossSal + bossRp * 2], [0, flrSal + flrRp * 2]]);
    }
    assert.throws(() => game.chooseAbyssBoon('boon-missing'), /请选择/);
    const option = options[floor % 2 === 0 ? 0 : 1];
    if (floor % 2 !== 0) {
      assert.equal(game.chooseAbyssBoon(option).id, option);
      assert.equal(m.pendingBoonChoice, null);
    }
    const door = doors[floor % 2], oldId = door.id, epoch = game.movement.epoch;
    const before = game.profile.state.researchPoints;
    interact(game, door);
    assert.notEqual(game.movement.epoch, epoch);
    const claim = { epoch, session: 'abyss-test-tab', baseSession: null, claim: true, commands: [] };
    assert.equal(game.setInput({ movement: claim }), false);
    assert.equal(game.setInput({ movement: { ...claim, epoch: game.movement.epoch } }), true);
    assert.ok(m.chosenBoons.includes(option));
    assert.ok(w.ext.abyss.boons.includes(option));
    assert.equal(store.entity('ABYSS', oldId), null);
    if (floor === 10) assert.equal(game.profile.state.researchPoints, before);
  }

  const boons = [...m.chosenBoons];
  assert.equal(m.floor, 11);
  assert.equal(game.snapshot().hub.abyss.runs, 0);
  assert.deepEqual(w.player.bonuses, mergeAbyssBoons(boons, base, m.activeMutations));
  store.close();
  store = new WorldStore(filename);
  game = new StreamingWorld(store, { registerSystems: true });
  assert.equal(game.runtime.mission.floor, 11);
  assert.deepEqual(game.runtime.ext.abyss.boons, boons);
  assert.ok(game.runtime.props.every(e => !e.portal || e.portalOption.floor === 12));
  game.camp();
  const record = game.profile.state.abyss;
  assert.equal(record.runs, 1);
  assert.equal(record.bestFloor, 10);
  assert.equal(record.totalFloorsCleared, 10);
  assert.equal(record.bestBuild.floor, 10);
  assert.deepEqual(record.bestBuild.boons, boons);
  assert.deepEqual(record.history, [record.last]);
  for (const key of ['leaderboard', 'top10', 'score', 'rank', 'ranking']) assert.ok(!Object.hasOwn(record, key));
  assert.equal(game.profile.state.boons, undefined);
  assert.equal(store.world('ABYSS').state.ext.abyss, undefined);
  game.enter('A');
  assert.deepEqual(game.runtime.player.bonuses, base);
  assert.equal(game.runtime.ext.abyss, undefined);
  store.close();
  store = new WorldStore(filename);
  game = new StreamingWorld(store);
  assert.deepEqual(game.profile.state.abyss, record);
});

test('瞬态剑击、恢复、护盾及蚀雾效果沿用正常战斗钩子和冷却', t => {
  cleanSystems(t);
  const store = new WorldStore(':memory:');
  t.after(() => store.close());
  const game = new StreamingWorld(store, { startTier: 4, registerSystems: true });
  game.startMission('ABYSS', { seed: 'abyss-test-1' });
  const w = game.runtime, p = w.player, m = w.mission;
  const select = id => { m.pendingBoonChoice = [id]; return game.chooseAbyssBoon(id); };
  p.hp = 40;
  select('boon-iron-vitality');
  assert.equal(p.maxHp, 165);
  assert.equal(p.hp, 70);
  for (const id of ['boon-focus-surge', 'boon-blade-whet', 'boon-ember-hilt', 'boon-parry-ward',
    'boon-sword-echo', 'boon-finisher-mastery', 'boon-life-siphon', 'boon-cleanse-dew', 'boon-aegis-shell']) select(id);
  assert.equal(p.upgrades.swordWave, 1);
  assert.equal(p.upgrades.swordFinisher, 1);
  assert.equal(mergeAbyssBoons(['boon-sword-echo'], { swordWaveLevel: 2 }).swordWaveLevel, 2);
  const enemy = w.enemies[0];
  assert.ok(enemy);
  enemy.hp = 100;
  enemy.adaptations = ['adapt-carapace'];
  enemy.shield = 20;
  enemy.shieldUntil = w.time + 1;
  p.mana = 20;
  const hit = { source: 'sword', kind: 'target', targetId: enemy.id, damage: 0 };
  emitSimHit(w, hit);
  assert.equal(enemy.hp, 95);
  assert.equal(enemy.shield, 16);
  assert.equal(enemy.burnUntil, w.time + 1.5);
  assert.equal(p.mana, 23);
  assert.equal(p.shield, 6);
  emitSimHit(w, hit);
  assert.equal(enemy.hp, 95);
  assert.equal(p.mana, 23);
  assert.equal(p.shield, 6);
  Object.assign(enemy, { hp: 100, maxHp: 100, shield: 0 });
  for (let i = 1; i <= 3; i++) {
    damage(w, enemy, 10, { team: 'hero', element: 'fire' });
    assert.equal(enemy.hp, 100 - 8 * i);
    assert.equal(p.hp, 70);
  }
  assert.ok(!enemy.adaptations.includes('adapt-carapace'));
  damage(w, enemy, 1000, { team: 'hero', element: 'fire' });
  assert.equal(enemy.hp, 0);
  assert.equal(p.hp, 78);
  assert.equal(p.mana, 29);
  damage(w, enemy, 1000, { team: 'hero', element: 'fire' });
  assert.equal(p.hp, 78);
  assert.equal(p.mana, 29);
  p.mistCorrosion = 50;
  const abyss = listSimSystems().find(system => system.id === ABYSS_SYSTEM_ID);
  abyss.step(w, .5);
  assert.equal(p.mistCorrosion, 44);
  for (const id of ['boon-focus-surge','boon-blade-whet','boon-ember-hilt','boon-parry-ward',
    'boon-life-siphon','boon-cleanse-dew','boon-aegis-shell']) select(id);
  w.time += 1.5;
  Object.assign(enemy,{hp:100,shield:20,shieldUntil:w.time+5,shieldBrokenUntil:0,abyssSiphoned:false});
  emitSimHit(w,hit);
  assert.deepEqual([enemy.hp,enemy.shield,enemy.burnUntil],[90,12,w.time+3]);
  assert.deepEqual([p.mana,p.shield],[35,18]);
  damage(w,enemy,1000,{team:'hero',element:'fire'});
  assert.deepEqual([p.hp,p.mana],[94,47]);
  abyss.step(w,.5);
  assert.equal(p.mistCorrosion,32);
  select('boon-abyss-bastion');
  select('boon-abyss-bastion');
  for (const foe of w.enemies) foe.hp = 0;
  game.tick(1 / 30);
  interact(game, w.props.find(e => e.portal));
  assert.equal(p.shield,146);
  const counts = Object.fromEntries([...new Set(m.chosenBoons)].map(id =>
    [id, m.chosenBoons.filter(other => other === id).length]));
  assert.deepEqual(w.ext.abyss.boonCounts, counts);
  delete w.ext.abyss.boonCounts;
  game.save();
  const loaded = new StreamingWorld(store).runtime;
  assert.deepEqual(loaded.ext.abyss.boonCounts, counts);
  // 热路径若枚举展示列表，测试会立即报错。
  loaded.ext.abyss.boons = new Proxy(loaded.ext.abyss.boons, { get() { throw Error('重复扫描增幅列表'); } });
  loaded.player.mistCorrosion = 50;
  abyss.step(loaded,.5);
  assert.equal(loaded.player.mistCorrosion, 50 - 6 * counts['boon-cleanse-dew']);
});

test('十层次抗性可被相克破甲，二十层精锐刷新护盾并以共享伤害预算连射', t => {
  cleanSystems(t);
  const system = registerAbyssSystem();
  const w = swordWorld('balanced',[]), m = w.mission;
  const evo = m.abyssEvolution;
  evo.enabled = true;
  Object.assign(evo.stats.byElement,{fire:200,plant:60});
  Object.assign(evo.stats,{totalDamage:260,meleeDamage:260});
  evo.stats.debuffs.freeze = 4;
  evo.stats.spellCounts.flame = {id:'flame',name:'余烬',element:'fire',count:3,damage:200};
  const guardAt = floor => {
    m.floor = floor;
    const e = swordTarget(14,10,{elite:true,stunUntil:0});
    w.enemies = [e];
    system.onEnter(w);
    return e;
  };
  const tenth = guardAt(10);
  assert.deepEqual([evo.tier,evo.ring,evo.profile.controlReduction],[4,0,.6]);
  assert.deepEqual(evo.profile.resistances,{fire:.55,plant:.25});
  assert.equal(evo.profile.secondaryElement,'plant');
  assert.equal(tenth.abyssSecondaryCounterElement,counterElementFor('plant'));
  assert.notEqual(tenth.abyssCounterElement,tenth.abyssSecondaryCounterElement);
  damage(w,tenth,10,{team:'hero',element:tenth.abyssSecondaryCounterElement});
  assert.equal(tenth.abyssBreakProgress,10);
  damage(w,tenth,20,{team:'hero',element:tenth.abyssSecondaryCounterElement});
  assert.equal(tenth.abyssBreakUntil,13);
  assert.equal(abyssCombatTuning('standard',10).extraMinAffix,2);

  const twentieth = guardAt(20);
  assert.deepEqual([evo.tier,evo.ring,evo.profile.resistances.plant],[5,0,.30]);
  assert.deepEqual(twentieth.abyssOrgans,['organ-arcane-halo','organ-bone-shield','organ-crystal-spines']);
  assert.equal(twentieth.abyssShieldRefreshAt,19);
  const volley = angles => {
    assert.equal(w.projectiles.length,angles.length);
    assert.equal(new Set(w.projectiles.map(b=>b.castId)).size,1);
    for (const [index,bolt] of w.projectiles.entries()) {
      near(Math.atan2(bolt.vy,bolt.vx),angles[index]);
      assert.equal(bolt.heroDamageCapPerCast,22);
    }
  };
  w.time = 16;
  system.step(w,.1);
  volley([Math.PI-.14,-Math.PI+.14]);
  w.projectiles = [];
  w.time = 19;
  for (const key of ['staggerUntil','freezeUntil','stunUntil']) {
    twentieth[key] = 20;
    system.step(w,.1);
    assert.equal(twentieth.shield,undefined);
    twentieth[key] = 0;
  }
  system.step(w,.1);
  assert.equal(twentieth.shield,24);
  assert.equal(twentieth.shieldUntil,Number.MAX_SAFE_INTEGER);
  assert.equal(twentieth.abyssShieldRefreshAt,28);

  evo.floorHistory = [{ floor:29, ...structuredClone(evo.stats) }];
  const thirtieth = guardAt(30);
  assert.equal(evo.profile.resistances.plant,.35);
  thirtieth.abyssShieldRefreshAt = thirtieth.abyssMimicAt = 28;
  m.domainLaws = ['law-counterstar','law-aftershock'];
  w.time = 28;
  system.step(w,.1);
  volley([Math.PI-.22,Math.PI,-Math.PI+.22]);
  assert.ok(w.projectiles.every(b => Math.abs(Math.hypot(b.vx,b.vy)-8.8)<1e-8));
  assert.equal(thirtieth.shield,46);
  const hp = w.player.hp;
  for (const source of w.projectiles) {
    w.player.invulnerable = 0;
    damage(w,w.player,12,source);
  }
  assert.equal(w.player.hp,hp-22);
});

test('标准探索沿用原公式，后三档按难度曲线爬升，异变卡显示实际升阶数值', () => {
  const active = ['mut-volatile-foes','mut-rich-spoils','mut-gale-currents','mut-mana-surge'];
  for (const tuning of Object.values(DIFFICULTIES)) for (let floor = 1; floor <= 15; floor++) {
    const actual = abyssCombatTuning(tuning,floor,active);
    const depth = floor-1, growth = Math.log1p(depth/5), prof = ABYSS_DIFFICULTY_PROFILES[tuning.id];
    const hpDeep = prof.id === 'standard' ? 1 :
      (1 + prof.hpLin * depth + prof.hpQuad * Math.pow(Math.max(0, depth - 5), 1.35)) *
      Math.pow(1 + prof.hpExp, Math.min(200, Math.max(0, depth - 9)));
    const dmgLate = prof.id === 'standard' ? 1 : (1 + prof.dmgLateLin * Math.min(80, depth));
    assert.deepEqual([actual.hpMult,actual.dmgMult,actual.speedMult,actual.cooldownMult,actual.affixBonusChance],[
      tuning.hpMult*(1+.45*growth+.025*depth)*1.18*hpDeep, tuning.dmgMult*(1+.28*growth+.012*depth)*1.15*dmgLate,
      Math.min(1.45,tuning.speedMult*(1+.13*growth)*1.08), tuning.cooldownMult/(1+.16*growth)*.9*.85,
      Math.min(1,tuning.affixBonusChance+.22*growth),
    ]);
  }
  const ward = 'mut-arcane-wards', rich = 'mut-rich-spoils';
  const cards = abyssMutationCards([ward,rich],{includeDescription:true,levels:{[ward]:2,[rich]:3}});
  assert.deepEqual(cards.map(card=>card.name),['虚空重甲 II','深渊富脉 III']);
  assert.match(cards[0].description,/45 点护盾/);
  assert.match(cards[1].description,/通层奖励增加 50%/);
});

test('连通七十层的增幅、异变和进化，环阶切换双域律，移速与清泉规则持续生效', t => {
  cleanSystems(t);
  const store = new WorldStore(':memory:');
  t.after(() => store.close());
  const game = new StreamingWorld(store, { startTier: 4, registerSystems: true, emptyLibrary: true });
  game.startMission('ABYSS', { seed: 'spoils-1' });
  const w = game.runtime, m = w.mission;
  const system = listSimSystems().find(s=>s.id===ABYSS_SYSTEM_ID), evo = m.abyssEvolution;
  const seen = new Set(), rests = [], lawsByRing = [];
  let firstMutation;
  for (let floor = 1; floor <= 70; floor++) {
    assert.equal(m.floor, floor);
    assert.equal(m.rooms.length, 1);
    assert.equal(m.activeMutations.length,Math.min(6,Math.floor(floor/10)));
    m.activeMutations.forEach(id => seen.add(id));
    if (floor === 10) {
      firstMutation = m.activeMutations[0];
      assert.equal(firstMutation,'mut-rich-spoils');
      assert.equal(m.mutationLevels[firstMutation],1);
      const elite = w.enemies.filter(e=>e.elite||e.boss);
      assert.ok(elite.length > 0 && elite.every(e=>e.spellAffixes.length===2));
    }
    if (floor === 20) {
      assert.equal(m.mutationLevels[firstMutation],2);
      assert.match(game.snapshot().mission.activeMutationCards[0].name,/ II$/);
    }
    if (floor >= 49 && m.rooms[0].assembly) {
      const room = m.rooms[0], formation = ABYSS_ELITE_FORMATIONS.find(f=>f.id===room.assembly.formationId);
      assert.equal(room.encounterType,'深渊守军 · '+formation.name);
      const elites = w.enemies.filter(e=>e.elite);
      assert.ok(elites.length > 0);
      for (const elite of elites) assert.deepEqual(elite.spellAffixes,formation.affixes);
    }
    if (floor >= 30) {
      const ring = Math.floor((floor-20)/10);
      assert.deepEqual([evo.tier,evo.ring,evo.profile.ring],[5+ring,ring,ring]);
      assert.match(evo.profile.briefing,new RegExp(`Tier ${5+ring} · 环 ${ring}`));
      assert.deepEqual(evo.floorHistory.map(entry=>entry.floor),Array.from({length:10},(_,i)=>floor-10+i));
      assert.equal(evo.floorHistory.some(entry=>entry.byElement.fire>0),false);
      assert.equal(evo.profile.dominantElement,'wind');
      assert.equal(new Set(m.domainLaws).size,2);
      assert.ok(m.domainLawCards.every(card=>ABYSS_DOMAIN_LAWS.some(law=>law.id===card.id) && evo.profile.briefing.includes(card.name)));
      if (floor%10===0) {
        assert.notDeepEqual(m.domainLaws,lawsByRing.at(-1));
        assert.deepEqual(game.snapshot().mission.domainLawCards,m.domainLawCards);
        lawsByRing.push(m.domainLaws);
      } else assert.deepEqual(m.domainLaws,lawsByRing.at(-1));
    }
    if (m.rooms[0].rest) rests.push(m.rooms[0].templateId);
    if (floor === 15) {
      assert.ok(m.rooms[0].boss);
      assert.ok(w.props.some(e => e.raidSpring));
      assert.equal(abyssStructure(m), abyssStructure(m));
    }
    if (w.enemies.length) system.onDamage(w,w.enemies[0],floor<20?200:10,
      {team:'hero',kind:'melee',element:floor<20?'fire':'wind'});
    for (const e of w.enemies) e.hp = 0;
    game.tick(1 / 30);
    if (floor === 10 || floor === 20) {
      const reward = game.profile.ledger(8).find(row=>row.kind==='abyss-floor');
      assert.equal(reward.rp,0);
      assert.equal(reward.salvage,floor===10?98:108);
    }
    if (floor%10===0) {
      assert.ok(m.pendingBoonChoice.some(id=>ABYSS_BOONS.find(boon=>boon.id===id)?.highTier));
      assert.equal(m.unlockedHighTierBoons,floor/10);
    }
    interact(game, w.props.find(e => e.portal));
    if (floor===41) {
      assert.equal(m.chosenBoons.length,82);
      assert.ok(new Set(m.chosenBoons).size < m.chosenBoons.length);
    }
  }
  assert.equal(seen.size, 6);
  assert.equal(m.mutationLevels[firstMutation],7);
  assert.deepEqual(Object.values(m.mutationLevels),[7,6,5,4,3,2]);
  assert.ok(rests.every((id, index) => id === (index % 2 === 0 ? 'spring-sanctuary' : 'anvil-foundry')));
  assert.equal(evo.stats.byElement.fire > evo.stats.byElement.wind,true);
  assert.equal(m.chosenBoons.length,140);
  const tuning = abyssCombatTuning(DIFFICULTIES.abyss, 10000, ['mut-gale-currents']);
  assert.equal(tuning.speedMult, 1.45);
  assert.equal(monsterSpeed({ time: 1, combatTuning: tuning, mission: { kind: 'abyss' } },
    { spellAffixes: ['tailwind-haste'], wardHasteUntil: 2 }), 1.45);
  const count = store.db.prepare("SELECT count(*) n FROM entities WHERE world_id='ABYSS'").get().n;
  assert.equal(count, w.enemies.length + w.props.length);
});

test('正式 HTTP 服务支持进入深渊、重随增幅、返营和超限精炼', async t => {
  cleanSystems(t);
  const dir = mkdtempSync(join(tmpdir(), 'ashwood-abyss-http-'));
  const log = join(dir, 'server.log');
  const fd = openSync(log, 'w');
  let child;
  t.after(async () => {
    if (child?.pid && child.exitCode === null && child.signalCode === null) {
      const done = once(child, 'exit');
      child.kill();
      await done;
    }
    rmSync(dir, { recursive: true, force: true });
  });
  try {
    child = spawn(process.execPath, ['server.mjs'], {
      cwd: new URL('..', import.meta.url), windowsHide: true,
      env: { ...process.env, LAYERS_PORT: '0', ASHWOOD_BIND: '127.0.0.1', LAYERS_DATA_DIR: dir,
        ASHWOOD_USAGE_DIR: dir, ASHWOOD_MULTIUSER: '0', ASHWOOD_START_TIER: '4' },
      stdio: ['ignore', fd, fd],
    });
  } finally {
    closeSync(fd);
  }
  let origin;
  const deadline = performance.now() + 10000;
  while (!origin && performance.now() < deadline && child.exitCode === null) {
    origin = readFileSync(log, 'utf8').match(/Layers ready: (http:\/\/127\.0\.0\.1:\d+)/)?.[1];
    if (!origin) await delay(20);
  }
  assert.ok(origin, readFileSync(log, 'utf8'));
  const request = async (path, data) => {
    const response = await fetch(origin + '/api/' + path, {
      method: data ? 'POST' : 'GET', headers: { origin, 'content-type': 'application/json' },
      body: data && JSON.stringify(data), signal: AbortSignal.timeout(5000),
    });
    return { status: response.status, body: await response.json() };
  };
  assert.equal((await request('abyss-boon', { boonId: 'boon-fire-core' })).status, 400);
  assert.equal((await request('abyss-boon-reroll', {})).status, 400);
  assert.equal((await request('overclock', { key: 'rerollDiscount' })).status, 400);
  // 赌约房允许玩家跳过守卫，真实服务可直接生成增幅选项。
  const seed = Array.from({ length: 100 }, (_, i) => 'abyss-http-' + i)
    .find(value => createAbyssMission(value).rooms[0].eventKind === 'wager');
  assert.ok(seed);
  const entered = await request('enter', { id: 'ABYSS', seed });
  assert.equal(entered.status, 200);
  let state = (await request('state')).body;
  assert.equal(state.world.kind, 'abyss');
  assert.equal(state.world.seed, seed);
  for (let i = 0; !state.mission.pendingBoonChoice && i < 30; i++) {
    await delay(30);
    state = (await request('state')).body;
  }
  assert.equal(state.mission.pendingBoonChoice?.length, 3);
  const reroll = await request('abyss-boon-reroll', {});
  assert.equal(reroll.status, 200);
  assert.equal(reroll.body.cost, state.mission.boonRerollCost);
  assert.equal(reroll.body.profile.salvage, state.profile.salvage - reroll.body.cost);
  assert.equal(reroll.body.mission.boonRerollCount, 1);
  assert.equal(reroll.body.mission.boonRerollCost, 25);
  assert.ok(reroll.body.mission.pendingBoonChoice.every(id => !state.mission.pendingBoonChoice.includes(id)));
  assert.ok(reroll.body.research);
  assert.equal((await request('abyss-boon-reroll', {})).status, 400);
  const boonId = reroll.body.mission.pendingBoonChoice[0];
  const chosen = await request('abyss-boon', { boonId });
  assert.equal(chosen.status, 200);
  assert.equal(chosen.body.ok, true);
  assert.equal(chosen.body.chosen.id, boonId);
  assert.deepEqual(chosen.body.mission.chosenBoons, [boonId]);
  assert.equal(chosen.body.mission.pendingBoonChoice, null);
  assert.equal(chosen.body.mission.boonRerollCount, 0);
  assert.ok(chosen.body.research);
  assert.equal((await request('abyss-boon', { boonId })).status, 400);
  const camp = await request('camp', {});
  assert.equal(camp.status, 200);
  const profile = (await request('state')).body.hub.abyss;
  assert.equal(profile.bestFloor, 1);
  assert.deepEqual(profile.bestBuild.boons, [boonId]);
  assert.equal((await request('enter', { id: 'ABYSS', seed })).status, 200);
  state = (await request('state')).body;
  for (let i = 0; !state.mission.pendingBoonChoice && i < 30; i++) {
    await delay(30);
    state = (await request('state')).body;
  }
  assert.equal((await request('camp', {})).status, 200);
  const overclock = await request('overclock', { key: 'rerollDiscount' });
  assert.equal(overclock.status, 200);
  assert.equal(overclock.body.item.level, 1);
  assert.equal(overclock.body.item.maxLevel, 7);
  assert.equal(overclock.body.profile.salvage, state.profile.salvage - 25);
  assert.ok(overclock.body.research);
  assert.equal((await request('enter', { id: 'ABYSS' })).status, 200);
  assert.match((await request('state')).body.world.seed, /^abyss-/);
});

test('深渊第三层的野战锻台不会成为巡修员的维修目标', t => {
  cleanSystems(t);
  const store = new WorldStore(':memory:');
  t.after(() => store.close());
  const game = new StreamingWorld(store, { startTier: 4, registerSystems: true });
  game.startMission('ABYSS', { seed: 'abyss-test-1' });
  const w = game.runtime;
  for (let floor = 1; floor < 3; floor++) {
    for (const enemy of w.enemies) enemy.hp = 0;
    game.tick(1 / 30);
    interact(game, w.props.find(e => e.portal));
  }
  assert.equal(w.mission.floor, 3);
  const anvil = w.props.find(e => e.raidAnvil);
  assert.equal(anvil?.poiKind, 'field-anvil');
  const { x, y, z, surfaceId, layer } = anvil;
  Object.assign(w.player, { x, y, z, surfaceId, layer });
  const companion = { id: 'test-companion', kind: 'companion', hp: 90, x, y, z, surfaceId, layer };
  w.companions = [companion];
  stepCompanions(w, 1 / 30);
  assert.equal(companion.targetBeaconId, null);
  assert.equal(companion.state, 'follow');

  w.props.push({ id: 'test-beacon', kind: 'beacon', active: false, x, y, z, surfaceId, layer });
  stepCompanions(w, 1 / 30);
  assert.equal(companion.targetBeaconId, 'test-beacon');
  assert.equal(companion.state, 'repair');
});

test('深渊快照补齐旧异变卡、增幅卡、技能元素及玩家减益', t => {
  cleanSystems(t);
  const store = new WorldStore(':memory:');
  t.after(() => store.close());
  const game = new StreamingWorld(store, { startTier: 4, registerSystems: true, emptyLibrary: true });
  game.startMission('ABYSS', { seed: 'abyss-snapshot' });
  const w = game.runtime, p = w.player, m = w.mission;
  const { id: boonId, name, category, description } = ABYSS_BOONS[0];
  const mutation = ABYSS_MUTATIONS.find(entry => entry.id === 'mut-dense-mist');
  m.pendingBoonChoice = [boonId];
  game.chooseAbyssBoon(boonId);
  m.activeMutations = [mutation.id];
  const legacyCards = [{ id: mutation.id, name: mutation.name }];
  m.activeMutationCards = structuredClone(legacyCards);
  game.save();

  w.time = 10;
  Object.assign(p, { burnUntil: 11.234, chillUntil: 11, freezeUntil: 11, rootUntil: 11,
    stunUntil: 11, shadowUntil: 11, shockUntil: 11, statuses: [
      { key: 'burn', until: 12 },
      { id: 'venom', label: '孢子毒素', element: 'plant', dps: 2, until: 12 },
      { key: 'weakness', effect: '伤害降低', until: 11 },
      { until: 11 },
      { id: 'expired', until: 10 },
      { id: 'rounds-to-zero', until: 10.001 },
      { id: 'blessing', beneficial: true, until: 12 },
    ] });
  const { x, y, z, layer } = p;
  const rect = [x - 1, y - 1, x + 1, y + 1];
  const mist = { bounds: rect, mistZones: [{ label: mutation.name, rect, z, corrosive: true }] };
  w.space.structures.unshift(mist);
  const sac = { kind: 'brood-sac', id: 'test-sac', name: '孢囊', hp: 10, x, y, z, layer };
  w.props.push(sac);
  p.zone = evaluateZoneModifiers(w);
  w.skills = [
    { id: 'explicit', element: 'ice', source: 'fire', inspector: {} },
    { id: 'inferred', source: 'const element = "lightning";', inspector: {} },
    { id: 'default' },
  ];

  const { mission, combat } = game.snapshot();
  assert.deepEqual(mission.chosenBoons, [boonId]);
  assert.deepEqual(mission.chosenBoonCards, [{ id: boonId, name, category, description }]);
  assert.deepEqual(mission.activeMutationCards, [mutation]);
  assert.deepEqual(m.activeMutationCards, legacyCards);
  assert.equal(Object.hasOwn(m, 'chosenBoonCards'), false);
  game.save();
  const saved = store.world('ABYSS').state.mission;
  assert.deepEqual(saved.chosenBoons, [boonId]);
  assert.equal(Object.hasOwn(saved, 'chosenBoonCards'), false);
  assert.deepEqual(combat.skills, [
    { id: 'explicit', element: 'ice' }, { id: 'inferred', element: 'lightning' }, { id: 'default', element: 'fire' },
  ]);
  assert.deepEqual(combat.player.debuffs, [
    { key: 'burn', label: '灼烧', element: 'fire', until: 11.234, remaining: 1.23, effect: '持续受到火焰伤害' },
    { key: 'chill', label: '冰缓', element: 'ice', until: 11, remaining: 1, effect: '移动与行动速度降低' },
    { key: 'freeze', label: '冻结', element: 'ice', until: 11, remaining: 1, effect: '无法移动或行动' },
    { key: 'root', label: '缠绕定身', element: 'plant', until: 11, remaining: 1, effect: '无法移动' },
    { key: 'stun', label: '眩晕', element: 'lightning', until: 11, remaining: 1, effect: '无法行动与施法' },
    { key: 'shadow', label: '暗影蚀痕', element: 'shadow', until: 11, remaining: 1, effect: '受到伤害提高 25%' },
    { key: 'shock', label: '感电', element: 'lightning', until: 11, remaining: 1, effect: '雷系易伤与传导受击' },
    { key: 'venom', label: '孢子毒素', element: 'plant', until: 12, remaining: 2, effect: '持续扣血' },
    { key: 'weakness', label: '持续负面状态', element: 'neutral', until: 11, remaining: 1, effect: '伤害降低' },
    { key: 'status', label: '持续负面状态', element: 'neutral', until: 11, remaining: 1, effect: '持续减益' },
    { key: 'corrosive-mist', label: mutation.name, element: 'shadow', until: 11, remaining: 1, effect: '侵蚀值持续累积，降低魔力回复' },
    { key: 'zone-debuff', label: '孢囊', element: 'plant', until: 11, remaining: 1, effect: '移动与魔力回复受阻' },
  ]);
  assert.deepEqual(combatStatus(w), {
    focusStacks: 0, focusRemaining: 0, enchant: null, lastCast: null, mistCorrosion: 0, corrosionStage: 0,
  });

  w.time = 12;
  w.space.structures.shift();
  Object.assign(sac, { kind: 'gale-rift' });
  w.props.push({ ...sac, id: 'test-cluster', kind: 'mana-cluster' });
  p.zone = evaluateZoneModifiers(w);
  assert.deepEqual(game.snapshot().combat.player.debuffs, []);
});

test('深渊同伴正常入场随换层跟随、十层晶柱可触发分裂且高台传送门不被楼板压顶', t => {
  cleanSystems(t);
  const store = new WorldStore(':memory:');
  t.after(() => store.close());
  const game = new StreamingWorld(store, { startTier: 4, registerSystems: true });
  const chip = game.getInspectedLibrary().find(s => s.chipCompatibility?.companion?.compatible);
  assert.ok(chip);
  game.equipChip('companion', chip.id);
  game.startMission('ABYSS', { seed: 'abyss-companion-crystal' });
  assert.equal(game.runtime.companions.length, 1);
  assert.equal(game.runtime.companions[0].equippedChip, chip.id);
  assert.deepEqual(game.snapshot().mission.nodeNames, []);

  // 第十层观象台晶柱应触发双股分裂
  const w = game.runtime;
  const col = { id: 'amethyst-probe', kind: 'amethyst-column', x: 10, y: 19, z: 0, surfaceId: 'floor' };
  w.props.push(col);
  const beforeProj = w.projectiles.length;
  emitSimHit(w, {
    source: 'projectile',
    targetKind: 'amethyst-column',
    targetId: col.id,
    projectile: { id: 'p-1', team: 'hero', element: 'fire', x: 10, y: 19, z: 0, surfaceId: 'floor', vx: 10, vy: 0, damage: 20 },
  });
  assert.equal(w.projectiles.length, beforeProj + 2);
  assert.ok(w.projectiles.slice(beforeProj).every(b => b.crystalSplit === true));

  // boss-sanctum-stepped 与 wind-spiral 传送门位于高台，不压在底层地面受压顶
  for (const [templateId, width, depth, expectedSurface, expectedZ] of [
    ['boss-sanctum-stepped', 32, 26, 'sanctuary', 4],
    ['wind-spiral', 26, 24, 'crown', 4],
  ]) {
    const struct = buildRoomFromTemplate({
      templateId, name: templateId, theme: 'T3', width, depth,
      layoutId: 'check-' + templateId,
      rewardPreview: [{ label: 'A', bonusSummary: 'a' }, { label: 'B', bonusSummary: 'b' }],
    }, 0);
    const portals = struct.anchors.filter(a => a.portal);
    assert.equal(portals.length, 2);
    for (const portal of portals) {
      assert.equal(portal.z, expectedZ);
      assert.equal(portal.surfaceId, `check-${templateId}:${expectedSurface}`);
    }
  }
});
