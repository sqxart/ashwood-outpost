import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { damage, makeWorld, stepWorld, DT } from '../world.mjs';
import { ARCHETYPES, SPECIES_CATALOG, MONSTER_CATALOG, BOSS_CATALOG } from '../public/monster-catalog.mjs';
import { ABYSS_BOSS_TEMPLATES, RAID_BOSS_TEMPLATES, RAID_ROOM_TEMPLATES, buildRoomFromTemplate } from '../src/raid-rooms.mjs';
import { PRIMITIVE_TRIGGERS, PRIMITIVE_FORMS, PRIMITIVE_ELEMENTS, PRIMITIVE_DERIVATIVES,
  synthesizeEnemyPrimitive } from '../src/enemy-primitives.mjs';
import { registerMonsterAffixesSystem, tuneMonster } from '../src/monster-affixes.mjs';
import { CHUNK_SIZE, GENERATOR_VERSION_V3, GENERATOR_VERSION_V4, generateChunk, seedNumber, terrainAt } from '../src/generator.mjs';
import { generateFarBiomeRuin } from '../src/ruin-dag.mjs';
import { advanceMovement } from '../src/movement.mjs';
import { registerEvolutionSystem } from '../src/evolution.mjs';
import { listSimSystems, registerSimSystem, unregisterSimSystem } from '../src/sim-hooks.mjs';
import { bodyBlocked, moveOnSurfaces, supports } from '../src/space.mjs';
import { validateStructureReachability } from '../src/pieces.mjs';
import { queuePrismRefract } from '../src/mechanisms.mjs';
import { stepAbyssSpiral } from '../src/abyss-spiral.mjs';
import { applyCompanionVariant, COMPANION_VARIANTS, reviveCompanion, selectCompanionTarget, stepCompanions } from '../src/companions.mjs';
import { Profile } from '../src/profile.mjs';
import { WorldStore } from '../src/store.mjs';
import { registerWorldSystems, StreamingWorld } from '../src/world.mjs';

function isolatedSystems(t, register) {
  const before = new Map(listSimSystems().map(s => [s.id, s]));
  register();
  for (const system of listSimSystems().filter(s => before.get(s.id) !== s)) {
    t.after(() => {
      unregisterSimSystem(system.id);
      if (before.has(system.id)) registerSimSystem(before.get(system.id));
    });
  }
}

function arena() {
  const w = makeWorld(42);
  w.grid.walls = [];
  Object.assign(w, { paused: false, enemies: [], props: [], camp: { x: 2, y: 2 } });
  Object.assign(w.player, { x: 14, y: 10, z: 0, surfaceId: null });
  return w;
}

function foe(archetype, x, y = 10, extra = {}) {
  const { kind, name, hp } = MONSTER_CATALOG[archetype] ?? { kind: 'defector', name: '试验靶', hp: 100 };
  return { archetype, id: archetype ?? 'dummy', kind, name, hp, maxHp: hp, x, y, z: 0, team: 'enemy',
    homeX: x, homeY: y, homeZ: 0, cooldown: 100, windup: 0, rush: 0, ...extra };
}

function advance(w, ticks) {
  for (let i = 0; i < ticks; i++) stepWorld(w, {}, DT);
}

function closeTo(actual, expected) {
  assert.ok(Math.abs(actual - expected) < 1e-8, `${actual} ≠ ${expected}`);
}

test('目录保留原型，持久 V4 各群系自然生成六种物种，V3 和 V4 行动沿用旧生态', () => {
  assert.deepEqual(Object.keys(ARCHETYPES), ['shieldbearer', 'spore-bomber', 'spell-weaver']);
  assert.deepEqual(Object.values(ARCHETYPES).map(e => [e.kind, e.hp, e.name]),
    [['rusher', 76, '裂岩重盾卫'], ['rusher', 30, '剧毒自爆孢虫'], ['ranger', 44, '灰林织法者']]);
  assert.deepEqual(Object.keys(SPECIES_CATALOG),
    ['moss-burrower', 'root-warden', 'prism-eye', 'mycelia-broodmother', 'shadow-hound', 'echo-mimic']);
  assert.equal(Object.keys(MONSTER_CATALOG).length, 9);
  assert.equal(RAID_ROOM_TEMPLATES.length, 12);
  assert.equal(RAID_BOSS_TEMPLATES.length, 3);
  assert.equal(ABYSS_BOSS_TEMPLATES.length, 4);

  const found = new Set(), seed = 'ashwood', persistent = { worldKind: 'persistent' };
  const old = new Set();
  for (let i = 0; i < 512 && (found.size < 6 || old.size < 3); i++) {
    const cx = 6 + i % 32, cy = -16 + Math.floor(i / 32);
    for (const e of generateChunk(seed, cx, cy, GENERATOR_VERSION_V4, persistent).entities) {
      const species = SPECIES_CATALOG[e.archetype];
      if (!species) continue;
      assert.equal(e.biome, terrainAt(seedNumber(seed), e.x, e.y, { ...persistent, version: GENERATOR_VERSION_V4 }).biome);
      assert.ok(e.biome === species.biome || e.archetype === 'moss-burrower' && e.biome === 'mycelia');
      assert.deepEqual([e.kind, e.name, e.hp, e.maxHp], [species.kind, species.name, species.hp, species.hp]);
      found.add(e.archetype);
    }
    for (const e of generateChunk(seed, cx, cy, GENERATOR_VERSION_V3, persistent).entities.filter(e => e.archetype)) {
      assert.ok(Object.hasOwn(ARCHETYPES, e.archetype));
      old.add(e.archetype);
    }
    assert.ok(generateChunk(seed, cx, cy, GENERATOR_VERSION_V4, { worldKind: 'raid' }).entities
      .every(e => !Object.hasOwn(SPECIES_CATALOG, e.archetype)));
  }
  assert.deepEqual([...found].sort(), Object.keys(SPECIES_CATALOG).sort());
  assert.equal(old.size, 3);
});

test('六种物种通过实际战斗步进完成蓄力、命中、召唤与元素复制', t => {
  isolatedSystems(t, () => {
    registerMonsterAffixesSystem();
    registerEvolutionSystem({ manager: { step() {} } });
  });
  function spawn(archetype, x) {
    const w = arena(), e = foe(archetype, x);
    w.enemies.push(e);
    return { w, e, p: w.player };
  }
  {
    const { w, e, p } = spawn('moss-burrower', 8);
    advance(w, 1);
    assert.ok(e.burrowedUntil > w.time);
    assert.ok(w.effects.some(f => f.label === '苔岩潜地兽即将破土'));
    damage(w, e, 25, { team: 'hero' });
    assert.equal(e.hp, 58);
    advance(w, 15);
    assert.ok(e.burrowAt > w.time);
    assert.equal(p.hp, 90);
    closeTo(p.x, 13.5);
  }
  {
    const { w, p } = spawn('root-warden', 9);
    advance(w, 1);
    closeTo(p.rootUntil, w.time + 1.1);
    const [field] = w.fields;
    assert.deepEqual([field.radius, field.dps, field.element], [2.2, 4, 'plant']);
    closeTo(field.until, w.time + 3);
    const ally = { id: 'entering-ally', x: 15, y: 10, z: 0, hp: 40 };
    w.companions = [ally];
    advance(w, 1);
    assert.ok(ally.rootUntil > w.time);
  }
  {
    const { w, e, p } = spawn('prism-eye', 6);
    advance(w, 1);
    assert.ok(e.beamReleaseAt > w.time);
    advance(w, 13);
    assert.ok(w.effects.some(f => f.kind === 'beam' && f.width === .55 && f.element === 'space' && f.length <= 13));
    assert.equal(p.hp, 89);
  }
  {
    const { w, e } = spawn('mycelia-broodmother', 8.6);
    advance(w, 1);
    const child = w.enemies.find(x => x.broodParentId === e.id);
    assert.deepEqual([child.archetype, child.name, child.hp, child.maxHp], ['spore-bomber', '菌丝幼体', 22, 22]);
    closeTo(child.echoUntil, w.time + 14);
    assert.ok(w.projectiles.some(b => b.damage === 8 && b.element === 'plant'));
    e.hatchAt = 0;
    advance(w, 1);
    e.hatchAt = 0;
    advance(w, 1);
    assert.equal(w.enemies.filter(x => x.broodParentId === e.id).length, 2);
  }
  {
    const { w, e, p } = spawn('shadow-hound', 8);
    advance(w, 1);
    closeTo(e.x, p.x + 2.4);
    assert.equal(p.hp, 91);
    closeTo(p.shadowUntil, w.time + 2.5);
  }
  {
    const { w, e } = spawn('echo-mimic', 6);
    damage(w, e, 2, { team: 'hero', element: 'fire' });
    damage(w, e, 2, { team: 'hero', casterKind: 'companion', element: 'ice' });
    advance(w, 1);
    assert.equal(w.ext.lastHeroElement, 'fire');
    assert.equal(w.projectiles.filter(b => b.tag === 'mimic-bolt' && b.element === 'fire' && b.damage === 6).length, 3);
  }
});

test('原生原语覆盖 560 种合法组合，命中走具体原语并落实四种衍生', t => {
  isolatedSystems(t, registerMonsterAffixesSystem);
  const expected = PRIMITIVE_TRIGGERS.length * PRIMITIVE_FORMS.length * PRIMITIVE_ELEMENTS.length * PRIMITIVE_DERIVATIVES.length;
  const synthesized = new Map();
  for (let i = 0; i < 12000 && synthesized.size < expected; i++) {
    const spec = synthesizeEnemyPrimitive({ seed: 42, entityId: i, element: PRIMITIVE_ELEMENTS[i % PRIMITIVE_ELEMENTS.length] });
    synthesized.set(spec.key, spec);
  }
  assert.equal(expected, 560);
  assert.equal(synthesized.size, expected);
  const request = { seed: 'a4-2', entityId: 'warden', telemetry: { byElement: { fire: 82, ice: 18 } } };
  const expectedSpec = synthesizeEnemyPrimitive(request);
  assert.deepEqual(synthesizeEnemyPrimitive(request), expectedSpec);
  assert.equal(expectedSpec.element, 'ice');
  assert.equal(synthesizeEnemyPrimitive({ ...request, element: 'plant' }).element, 'plant');

  for (const spec of synthesized.values()) {
    assert.deepEqual(JSON.parse(JSON.stringify(spec)), spec);
    assert.ok(spec.interval >= 4.5 && spec.interval <= 6 && spec.damage >= 7 && spec.damage <= 11 && spec.radius >= 1.9 && spec.radius <= 2.6);
    const w = arena(), p = w.player;
    const e = foe(undefined, 8, 10, { nativePrimitive: spec, spellAffixes: [] });
    const shieldAlly = foe(undefined, 9, 15.5, { id: 'shield-ally', hp: 15 });
    w.enemies.push(e, shieldAlly);
    const witness = { id: 'pull-witness', x: spec.form === 'beam' ? 22 : p.x, y: 11.8, z: 0, hp: 100 };
    w.companions = [witness];
    if (spec.trigger === 'onHit') {
      damage(w, e, 3, { team: 'hero' });
      assert.equal(e.nativePrimitiveAt, undefined, spec.key);
      damage(w, e, 4, { team: 'hero' });
      closeTo(e.nativePrimitiveAt, w.time + spec.interval);
    } else if (spec.trigger === 'onDeath') {
      damage(w, e, 100, { team: 'hero' });
      assert.equal(e.nativeDeathTriggered, true, spec.key);
    } else {
      if (spec.trigger === 'halfHp') e.hp = 50;
      advance(w, 1);
      if (spec.trigger === 'halfHp') assert.equal(e.nativeHalfTriggered, true, spec.key);
      else closeTo(e.nativePrimitiveAt, w.time + spec.interval);
    }

    const bolts = w.projectiles.filter(b => b.tag === spec.key);
    assert.equal(bolts.length, (spec.form === 'bolt' ? 1 : 0) + (spec.derivative === 'split' ? 2 : 0), spec.key);
    if (spec.form === 'bolt') assert.ok(bolts[0].turnRate > 0 && bolts[0].element === spec.element, spec.key);
    if (spec.derivative === 'split') {
      const sideBolts = bolts.slice(-2);
      assert.deepEqual(sideBolts.map(b => b.damage), Array(2).fill(Math.max(4, Math.round(spec.damage * .55))), spec.key);
      closeTo(Math.atan2(sideBolts[0].vy, sideBolts[0].vx), -.42);
      closeTo(Math.atan2(sideBolts[1].vy, sideBolts[1].vx), .42);
    }
    if (spec.form === 'burst' || spec.form === 'beam') {
      const effect = w.effects.find(f => f.kind === spec.form && f.element === spec.element);
      assert.match(effect?.label ?? '', /^\p{Script=Han}+$/u, spec.key);
    }
    if (spec.form === 'field') {
      assert.equal(w.fields[0].team, 'enemy', spec.key);
      assert.equal(w.fields[0].element, spec.element, spec.key);
      closeTo(w.fields[0].until, w.time + 3);
    }
    if (spec.derivative === 'shield') {
      const ally = e.hp > 0 && e.hp < shieldAlly.hp ? e : shieldAlly;
      assert.equal(ally.wardShield, 14, spec.key);
      closeTo(ally.wardShieldUntil, w.time + 3);
    }
    advance(w, 19);
    assert.ok(p.hp < p.maxHp, spec.key);
    if (spec.derivative === 'pull') assert.ok(witness.y < 11.4, spec.key);
    if (spec.derivative === 'slow') assert.ok(p.frostSlowUntil > w.time, spec.key);
    assert.equal(w.active.length, 0, spec.key);
  }
});

test('原语仅为已启用难度或演化的精英生成，并由区块遥测驱动', () => {
  const w = arena(), e = foe(undefined, 10, 10, { elite: true });
  tuneMonster(w, e);
  assert.equal(e.nativePrimitive, undefined);
  w.ext.evolutionEnabled = true;
  w.ext.combatTelemetry = { '0,0': { byElement: { lightning: 5 } }, global: { byElement: { wind: 10 } } };
  tuneMonster(w, e);
  assert.equal(e.nativePrimitive.element, 'plant');
  const existing = e.nativePrimitive;
  w.ext.combatTelemetry['0,0'].byElement = { wind: 10 };
  tuneMonster(w, e);
  assert.strictEqual(e.nativePrimitive, existing);
  const common = foe('moss-burrower', CHUNK_SIZE + 2);
  tuneMonster(w, common);
  assert.equal(common.nativePrimitive, undefined);
});

test('伙伴形态即时切换、按比例保血，并可从 SQLite 重新载入', t => {
  const directory = mkdtempSync(join(tmpdir(), 'ashwood-a4-2-companion-'));
  const path = join(directory, 'profile.sqlite');
  let store = new WorldStore(path);
  t.after(() => { store.close(); rmSync(directory, { recursive: true, force: true }); });
  let game = new StreamingWorld(store, { startTier: 4 });
  assert.equal(Profile.normalize({ companionKind: 'constructor' }).companionKind, 'companion');
  assert.throws(() => game.profile.setCompanionKind('unknown'), /未知伙伴形态/);
  game.setCompanionKind('golem');
  game.profile.setChip('companion', game.library[0].id);
  game.create('A', '伙伴验证', 'a4-2-variant');
  const c = game.runtime.companions[0];
  assert.deepEqual([c.variant, c.hp, c.maxHp, c.damageTakenMult], ['golem', 155, 155, .72]);
  c.hp /= 2;
  game.setCompanionKind('raven');
  assert.deepEqual([c.variant, c.hp, c.maxHp, game.runtime.ext.companionKind], ['raven', 36, 72, 'raven']);
  store.close();
  store = new WorldStore(path);
  game = new StreamingWorld(store);
  assert.equal(game.profile.public().companionKind, 'raven');
  assert.deepEqual(game.profile.public().companionVariants, COMPANION_VARIANTS);
  assert.equal(game.runtime.companions[0].hp, 36);
  game.setCompanionKind('companion');
  assert.deepEqual([game.runtime.companions[0].variant, game.runtime.companions[0].hp], ['companion', 45]);
});

test('魔像承伤和嘲讽并主动迎敌，星盘鸦移动、芯片冷却与星尘弹符合形态', () => {
  const w = arena(), p = w.player;
  const c = { id: 'companion-1', kind: 'companion', team: 'hero', x: 10, y: 10, z: 0 };
  w.companions = [c];
  applyCompanionVariant(c, 'golem');
  damage(w, c, 20, { team: 'enemy' });
  closeTo(c.hp, 155 - 20 * .72);
  p.x = 20;
  const e = foe(undefined, 2.6);
  assert.equal(selectCompanionTarget(w, e), c);
  e.x = 2.4;
  assert.equal(selectCompanionTarget(w, e), null);
  p.x = 14;
  e.x = 8;
  w.enemies = [e];
  stepCompanions(w, .1);
  assert.equal(c.state, 'guard');
  closeTo(c.x, 9.64);
  closeTo(e.x, 7.6);
  assert.equal(e.hp, 96);
  c.stasis = true;
  c.hp = 0;
  p.x = c.x;
  assert.equal(reviveCompanion(w, c.id), true);
  assert.equal(c.hp, 85);

  applyCompanionVariant(c, 'raven');
  p.x = 14;
  stepCompanions(w, .1);
  closeTo(c.x, 10.22);
  const skill = { id: 'empty-test-chip', name: '测试芯片', manaCost: 1, cooldown: 3, duration: .1, spaceVersion: 2,
    source: 'function step(){return {ops:[]}}' };
  c.equippedChip = skill.id;
  w.ext.chipSkills = { [skill.id]: skill };
  e.x = 28;
  stepCompanions(w, 0);
  const raven = w.companions[0];
  closeTo(raven.cooldownUntil, w.time + 4.5 * .8);
  stepCompanions(w, 0);
  const [star] = w.projectiles;
  assert.deepEqual([star.tag, star.team, star.casterKind, star.element, star.damage], ['stardust', 'hero', 'companion', 'space', 5]);
  closeTo(Math.hypot(star.vx, star.vy), 12);
  closeTo(raven.pebbleAt, w.time + 4);
  advance(w, 32);
  assert.equal(w.enemies[0].hp, 91);
});

test('四首领房具有支撑与双向石阶，受击或步进在半血时只开启一次二阶段', t => {
  isolatedSystems(t, registerMonsterAffixesSystem);
  const profiles = Object.keys(BOSS_CATALOG);
  for (const [i, template] of ABYSS_BOSS_TEMPLATES.entries()) {
    const room = buildRoomFromTemplate({ ...template, templateId: template.id, layoutId: template.id, rewardPreview: [] }, 0);
    validateStructureReachability(room);
    const space = { structures: [room], arenaBounds: room.bounds };
    for (const a of room.anchors) {
      assert.ok(supports(space, a.x, a.y).some(s => s.id === a.surfaceId && Math.abs(s.height - a.z) < .01), a.id);
      assert.ok(!bodyBlocked(space, a), a.id);
    }
    for (const stairs of room.links.filter(l => l.kind === 'stair')) {
      for (const [start, end] of [[stairs.start, stairs.end], [stairs.end, stairs.start]]) {
        const dir = Math.sign(end.y - start.y), walker = { ...start, y: start.y - dir * .8 };
        moveOnSurfaces(space, walker, 0, end.y + dir * .8 - walker.y, .3, []);
        assert.equal(walker.surfaceId, end.surfaceId, stairs.id);
        assert.equal(walker.z, end.z, stairs.id);
      }
    }
    const w = arena(), boss = room.anchors.find(a => a.boss), cfg = BOSS_CATALOG[profiles[i]];
    assert.deepEqual([boss.bossProfile, boss.name, boss.maxHp, boss.ward], [cfg.id, cfg.name, cfg.maxHp, cfg.ward]);
    Object.assign(w, { space, enemies: [boss], props: room.anchors.filter(a => a.team !== 'enemy') });
    Object.assign(w.player, room.spawn);
    if (i % 2) {
      boss.hp = boss.maxHp * .5;
      advance(w, 1);
    } else damage(w, boss, boss.maxHp * .5, { team: 'hero' });
    assert.equal(boss.phase, 2);
    assert.equal(boss.shield, 35);
    closeTo(boss.shieldUntil, w.time + 8);
    assert.equal(w.fields.length, 2);
    assert.ok(w.fields.every(f => f.element === cfg.hazard && f.preventHardControl && !bodyBlocked(space, f)));
    const guard = w.enemies[1];
    assert.ok(['shadow-hound', 'moss-burrower', 'prism-eye'].includes(guard?.archetype));
    closeTo(guard.echoUntil, w.time + 22);
    assert.equal(w.journal.filter(n => n.text.includes(cfg.phaseTwoTitle)).length, 1);
    advance(w, 1);
    assert.equal(w.journal.filter(n => n.text.includes(cfg.phaseTwoTitle)).length, 1);
  }
});

test('护甲和相克均启动三秒易伤，普通伤害放大，坠落伤害沿用原值', t => {
  isolatedSystems(t, () => registerEvolutionSystem({ manager: { step() {} } }));
  const w = arena(), e = foe('root-warden', 8, 10, { hp: 200, maxHp: 200, ward: 'magic' });
  w.enemies = [e];
  damage(w, e, 10, { team: 'hero', element: 'wind' });
  assert.equal(e.ward, null);
  closeTo(e.hp, 190);
  closeTo(e.staggerUntil, w.time + 3);
  damage(w, e, 10, { team: 'hero' });
  closeTo(e.hp, 176.5);
  damage(w, e, 10, { kind: 'fall' });
  closeTo(e.hp, 166.5);
  w.time = 3;
  damage(w, e, 10);
  closeTo(e.hp, 156.5);
  e.adaptations = ['adapt-plant'];
  damage(w, e, 10, { team: 'hero', element: 'lightning', preventHardControl: true });
  closeTo(e.hp, 141.5);
  closeTo(e.staggerUntil, w.time + 3);
  assert.ok(!(e.stunUntil > w.time));
  damage(w, e, 10, { team: 'hero', element: 'lightning' });
  closeTo(e.stunUntil, w.time + 1.2);
  assert.match(w.journal.at(-1).text, /相克击破/);
  damage(w, e, 10, { team: 'hero' });
  closeTo(e.lastHitAmount, 13.5);
});

test('权威深渊第十层选择星蚀统领，两个真实折射束解开过载护甲', t => {
  isolatedSystems(t, registerWorldSystems);
  const store = new WorldStore(':memory:');
  t.after(() => store.close());
  const game = new StreamingWorld(store, { startTier: 4 });
  game.startMission('ABYSS', { seed: 'a4-2-overlord' });
  const w = game.runtime;
  while (w.mission.floor < 10) {
    const room = w.mission.rooms[0];
    for (const e of w.enemies) e.hp = 0;
    stepAbyssSpiral(game);
    const door = w.props.find(p => p.portal);
    assert.ok(door?.active);
    if (door.portalOption.floor === 10) {
      assert.equal(door.portalOption.templateId, 'boss-abyss-observatory');
      door.portalOption.templateId = RAID_BOSS_TEMPLATES[1].id;
    }
    Object.assign(w.player, { x: door.x, y: door.y, z: door.z, surfaceId: door.surfaceId, layer: door.layer });
    game.activate();
    assert.notEqual(w.mission.rooms[0], room);
  }
  const room = w.mission.rooms[0], boss = w.enemies.find(e => e.boss);
  assert.equal(room.templateId, 'boss-abyss-observatory');
  assert.equal(boss.name, '星蚀深渊统领');
  assert.equal(boss.ward, 'overcharge');
  assert.deepEqual(w.enemies.filter(e => !e.boss).map(e => e.archetype).sort(), ['prism-eye', 'shadow-hound']);
  const prisms = w.props.filter(p => p.kind === 'refract-prism');
  assert.equal(prisms.length, 2);
  for (const [i, prism] of prisms.entries()) {
    assert.equal(queuePrismRefract(w, prism, w.player, {}, { castId: 'test-prism-' + i, baseDamage: 6, element: 'space' }), true);
    advance(w, 1);
    stepAbyssSpiral(game);
    assert.ok(w.effects.some(e => e.kind === 'refract-beam' && e.prismId === prism.id));
    assert.equal(boss.ward, i === 0 ? 'overcharge' : null);
  }
  closeTo(boss.staggerUntil, w.time + 3);
  assert.ok(w.props.filter(p => p.portal).every(p => !p.active));
});

test('V4 远方遗迹在 120 组种子与四群系下零出生点冲突，rootUntil 对玩家施加 0.18 倍移速', () => {
  const chunk = generateChunk('a4-2-ecology', 36, -16, GENERATOR_VERSION_V4, { version: GENERATOR_VERSION_V4, worldKind: 'persistent' });
  assert.equal(chunk.key, '36,-16');
  for (let i = 0; i < 120; i++) {
    for (const biome of ['ashwood', 'autumn', 'mycelia', 'amethyst']) {
      const ruin = generateFarBiomeRuin(`ruin-far-${i}-${biome}`, `far-seed-${i}`, {}, { biome, version: GENERATOR_VERSION_V4 });
      assert.ok(validateStructureReachability(ruin));
    }
  }
  const space = { structures: [] };
  const basePlayer = { x: 10, y: 10, z: 0, surfaceId: 'terrain', layer: 'ground', speed: 1, dashUntil: 0, lungeUntil: 0 };
  const normal = { ...basePlayer };
  const rooted = { ...basePlayer, rootUntil: 1.1 };
  advanceMovement(space, normal, { x: 1, y: 0 }, .1, [], { time: 0, speedScale: 1 });
  advanceMovement(space, rooted, { x: 1, y: 0 }, .1, [], { time: 0, speedScale: 1 });
  closeTo(normal.x - 10, .75);
  closeTo(rooted.x - 10, .75 * .18);
  const dashing = { ...basePlayer, rootUntil: 1.1, dashUntil: .2, dashX: 1, dashY: 0 };
  advanceMovement(space, dashing, { x: 0, y: 0 }, .1, [], { time: 0 });
  closeTo(dashing.x - 10, 1.85);
});
