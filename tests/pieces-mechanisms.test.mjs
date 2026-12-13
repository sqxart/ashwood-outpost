import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { PIECE_CATALOG, RUIN_TEMPLATES, layerOfZ, round6, rotatePiece, buildRuinStructure, validateStructureReachability } from '../src/pieces.mjs';
import { outpostBlueprint, placeStructure, validateStructure } from '../src/structures.mjs';
import { GENERATOR_VERSION, GENERATOR_VERSION_V2, structuresFor, generateChunk, CHUNK_SIZE } from '../src/generator.mjs';
import { MISSIONS, nodeOf, raidTemplateFor, shouldForceCampLegacyRaid, missionState } from '../src/missions.mjs';
import { WorldStore } from '../src/store.mjs';
import { registerMechanismsSystem, triggerWindTurbine, queuePrismRefract, stepMechanisms } from '../src/mechanisms.mjs';
import { computeStaticModifiers, evaluateZoneModifiers, registerModifiersSystem } from '../src/modifiers.mjs';
import { unregisterSimSystem, listSimSystems, emitSimStep, emitSimHit, emitSimSpellOp, registerSimSystem } from '../src/sim-hooks.mjs';
import { moveOnSurfaces, surfaceAt, heightAt } from '../src/space.mjs';
import { makeWorld, equip, cast, stepWorld, swordAttack, action } from '../world.mjs';
import { trialAbility } from '../trial.mjs';

/** 用例结束时恢复被替换的同名系统，或注销本用例新增的系统。 */
function useSystem(t, register) {
  const previous = listSimSystems();
  const { id } = register();
  const original = previous.find(system => system.id === id);
  t.after(() => original ? registerSimSystem(original) : unregisterSimSystem(id));
}
const clone = value => structuredClone(value);
const coreOf = s => s.anchors.find(a => a.id.endsWith(':device-core'));
const turbineAt = (x = 12, y = 10) => ({ id: 'turbine', kind: 'wind-turbine', x, y, z: 0, layer: 'ground', active: false, chargedUntil: null });
const prismAt = (id = 'prism', x = 10, y = 10) => ({ id, kind: 'refract-prism', x, y, z: 0, layer: 'ground', radius: .65, lastRefractAt: null });
function arena() {
  const w = makeWorld(42);
  Object.assign(w, { paused: false, enemies: [], props: [], items: [], space: { structures: [] } });
  w.grid.walls = [];
  Object.assign(w.player, { x: 10, y: 10, z: 0, surfaceId: 'terrain', layer: 'ground', tier: 3, mana: 300, maxMana: 300 });
  return w;
}
const targetAt = (id, x, y, extra = {}) => ({ id, kind: 'rusher', x, y, z: 0, layer: 'ground', surfaceId: 'terrain', hp: 100, maxHp: 100, stunUntil: 999, ...extra });

test('九构件、z 段映射、180° 坡向与全部嵌套坐标保持一致', () => {
  assert.deepEqual(Object.keys(PIECE_CATALOG).sort(), ['hall-entry', 'stair-straight', 'ramp-switchback', 'skybridge-span', 'terrace-steps', 'sunken-aqueduct', 'observatory-deck', 'wind-shaft', 'prism-gallery'].sort());
  for (const [z, expected] of [[-4, 'basement'], [-2, 'basement'], [-1.999999, 'ground'], [1, 'ground'], [1.000001, 'mid'], [2, 'mid'], [3, 'mid'], [3.000001, 'upper'], [7, 'upper']]) assert.equal(layerOfZ(z), expected);
  for (const p of Object.values(PIECE_CATALOG)) {
    for (const key of ['ports', 'surfaces', 'walls', 'links', 'anchors', 'decors', 'mistZones']) assert.ok(Array.isArray(p[key]), p.id + '/' + key);
    const rotated = rotatePiece(p, 180);
    assert.deepEqual(rotatePiece(rotated, 180), rotatePiece(p));
    assert.equal(validateStructure(placeStructure(rotated, { id: p.id, x: .12345678, y: -.98765432 })), true);
    for (const surface of p.surfaces.filter(s => s.zEnd !== undefined)) {
      const other = rotated.surfaces.find(s => s.id === surface.id);
      assert.equal(other.z, surface.zEnd); assert.equal(other.zEnd, surface.z); assert.equal(other.axis, 'y');
      const link = p.links.find(l => l.surface === surface.id), rotatedLink = rotated.links.find(l => l.surface === surface.id);
      for (const end of ['start', 'end']) {
        const point = rotatedLink[end];
        assert.equal(point.x, round6(p.bounds[0] + p.bounds[2] - link[end].x));
        assert.equal(point.y, round6(p.bounds[1] + p.bounds[3] - link[end].y));
        assert.equal(point.z, link[end].z);
        assert.equal(heightAt(other, point.x, point.y), point.z);
      }
    }
    assert.throws(() => rotatePiece(p, 90), /0°\/180°/);
    assert.throws(() => rotatePiece(p, 270), /0°\/180°/);
  }
  const stair = placeStructure(rotatePiece(PIECE_CATALOG['stair-straight'], 180), { id: 'rotated', x: .12345678, y: -.98765432 });
  assert.equal(stair.bounds[0], round6(.12345678));
  const space = { structures: [stair] }, flight = stair.surfaces.find(s => s.zEnd !== undefined);
  const x = (flight.rect[0] + flight.rect[2]) / 2;
  for (const [y, z] of [[flight.rect[1], flight.z], [flight.rect[3], flight.zEnd]]) assert.equal(heightAt(surfaceAt(space, x, y, flight.id), x, y), z);
});

test('三遗迹在两种朝向与平移后均有步行通路，升空流不能代替楼梯', () => {
  for (const id of Object.keys(RUIN_TEMPLATES)) for (const rotation of [0, 180]) {
    const s = buildRuinStructure(id, { rotation, x: -40.1234567, y: 80.7654321 });
    assert.equal(validateStructureReachability(s), true);
    assert.equal(coreOf(s).kind, 'beacon');
    const noLift = clone(s); noLift.links = noLift.links.filter(l => l.kind !== 'lift');
    assert.equal(validateStructureReachability(noLift), true);
    const isolated = clone(s); isolated.links = isolated.links.filter(l => l.kind !== 'stair');
    assert.throws(() => validateStructureReachability(isolated), /纯步行/);
  }
  const mid = buildRuinStructure('ruin-observatory').surfaces.find(s => s.layer === 'mid');
  assert.equal(mid.z, 2);
  const basement = buildRuinStructure('ruin-aqueduct');
  assert.equal(coreOf(basement).z, -4);
  assert.ok(basement.anchors.some(a => a.kind === 'plant-pad' && a.trigger === 'plant-decoy'));
  const sky = buildRuinStructure('ruin-skybridge', { x: 100, y: -100 });
  const link = sky.links.find(l => l.kind === 'lift'), turbine = sky.anchors.find(a => a.kind === 'wind-turbine');
  assert.deepEqual(link.landing, turbine.updraft.landing);
  assert.equal(link.landing.surfaceId, 'ruin-skybridge:wind:head');
  for (const mutate of [s => { s.links.find(l => l.kind === 'lift').landing.surfaceId = 'missing'; }, s => { s.links.find(l => l.kind === 'lift').landing.z = -4; },
    s => { s.surfaces.find(f => f.id === link.landing.surfaceId).holes.push([105, -79, 111, -73]); }]) {
    const bad = clone(sky); mutate(bad); assert.throws(() => validateStructure(bad), /落点|升降/);
  }
});

test('真实移动沿三座遗迹的备用步道到达主信标，不使用机关状态', () => {
  const routes = {
    'ruin-skybridge': [[2, 6], [2, 9], [2, 23], [4, 25], [4, 46], [6, 50]],
    'ruin-aqueduct': [[2, 6], [2, 9], [2, 23], [10, 26]],
    'ruin-observatory': [[4, 6], [4, 9], [4, 17], [4, 25], [6, 36]],
  };
  for (const [id, waypoints] of Object.entries(routes)) for (const rotation of [0, 180]) {
    const s = buildRuinStructure(id, { rotation }), player = clone(s.spawn), space = { structures: [s] };
    for (const [rawX, rawY] of waypoints) {
      const x = rotation ? s.bounds[0] + s.bounds[2] - rawX : rawX, y = rotation ? s.bounds[1] + s.bounds[3] - rawY : rawY;
      for (let i = 0; i < 600 && Math.hypot(player.x - x, player.y - y) > .03; i++) {
        const d = Math.hypot(x - player.x, y - player.y), scale = Math.min(.1 / d, 1);
        moveOnSurfaces(space, player, (x - player.x) * scale, (y - player.y) * scale);
      }
      assert.ok(Math.hypot(player.x - x, player.y - y) <= .03, `${id}/${rotation} 未走到 ${x},${y}，实际 ${player.x},${player.y},${player.z}`);
    }
    assert.ok(Math.abs(player.z - coreOf(s).z) < 1e-6);
    assert.equal(player.surfaceId, coreOf(s).surfaceId);
  }
});

test('连通性检查拒绝洞内信标、错误出生面和不可行走节点', () => {
  const s = buildRuinStructure('ruin-observatory'), beacon = coreOf(s);
  for (const mutate of [s => { s.spawn.surfaceId = 'missing'; }, s => { s.surfaces.find(f => f.id === beacon.surfaceId).walkable = false; },
    s => { s.surfaces.find(f => f.id === beacon.surfaceId).holes.push([beacon.x - 1, beacon.y - 1, beacon.x + 1, beacon.y + 1]); }]) {
    const bad = clone(s); mutate(bad); assert.throws(() => validateStructureReachability(bad), /出生点|纯步行/);
  }
});

test('默认与 v1 生成维持单前哨，v2 缓存、三遗迹边界与跨区块实体稳定', () => {
  for (const variant of ['outpost', 'T1', 'T2', 'T3', 'T4', 'T5']) {
    const seed = variant === 'outpost' ? 'persistent-seed' : `trial-${variant}`;
    const legacy = [placeStructure(outpostBlueprint({ variant }))];
    assert.deepEqual(structuresFor(seed), legacy);
    assert.deepEqual(structuresFor(seed, { version: GENERATOR_VERSION, blueprintRev: 9 }), legacy);
    assert.deepEqual(generateChunk(seed, 0, 0), generateChunk(seed, 0, 0, GENERATOR_VERSION));
  }
  for (const seed of ['raid-1', 'raid-2', '世界种子']) {
    const options = { version: GENERATOR_VERSION_V2, blueprintRev: 2 }, structures = structuresFor(seed, options);
    assert.equal(structures.length, 4);
    assert.equal(structuresFor(seed, options), structures);
    assert.notEqual(structuresFor(seed, { ...options, blueprintRev: 3 }), structures);
    for (let i = 0; i < structures.length; i++) for (let j = i + 1; j < structures.length; j++) {
      const a = structures[i].bounds, b = structures[j].bounds;
      assert.ok(a[2] <= b[0] || a[0] >= b[2] || a[3] <= b[1] || a[1] >= b[3]);
    }
    const ids = new Set();
    for (const structure of structures.slice(1)) {
      const b = structure.bounds;
      for (let cx = Math.floor(b[0] / CHUNK_SIZE); cx <= Math.floor(b[2] / CHUNK_SIZE); cx++) for (let cy = Math.floor(b[1] / CHUNK_SIZE); cy <= Math.floor(b[3] / CHUNK_SIZE); cy++) {
        const chunk = generateChunk(seed, cx, cy, GENERATOR_VERSION_V2, options);
        assert.deepEqual(chunk, generateChunk(seed, cx, cy, GENERATOR_VERSION_V2, options));
        for (const e of chunk.entities) {
          if (e.kind === 'tree' || e.kind === 'rock') assert.ok(e.x < b[0] || e.x > b[2] || e.y < b[1] || e.y > b[3]);
          else { assert.ok(!ids.has(e.id), e.id); ids.add(e.id); }
        }
      }
    }
    assert.ok([...ids].filter(id => id.endsWith(':device-core')).length === 3);
  }
  assert.throws(() => generateChunk('seed', 0, 0, 'unknown'), /不支持/);
  assert.throws(() => structuresFor('seed', { version: 'unknown' }), /不支持/);
});

test('旧 SQLite 库原位迁移，区块生成版本冻结、蓝图往返与任务重置相互隔离', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ashwood-pieces-')), filename = join(dir, 'worlds.sqlite');
  let store;
  try {
    const old = new DatabaseSync(filename);
    old.exec("CREATE TABLE worlds(id TEXT PRIMARY KEY,name TEXT,seed TEXT,version TEXT,state TEXT); INSERT INTO worlds VALUES('A','old','seed','greywood-layers-1','{}');");
    old.close();
    store = new WorldStore(filename);
    assert.equal(store.world('A').version, GENERATOR_VERSION);
    assert.equal(store.getWorldBlueprint('A'), null);
    assert.equal(store.getChunkGen('A', '0,0'), null);
    store.setChunkGen('A', '0,0', GENERATOR_VERSION, 1);
    store.setChunkGen('A', '0,0', GENERATOR_VERSION_V2, 8);
    assert.deepEqual(store.getChunkGen('A', '0,0'), { generator_version: GENERATOR_VERSION, blueprint_rev: 1 });
    const blueprint = { revision: 3, ruins: ['ruin-skybridge'], note: '坐标冻结' };
    store.setWorldBlueprint('A', blueprint);
    store.createWorld('R', 'raid', 'raid-1', 'raid'); store.setChunkGen('R', '0,0', GENERATOR_VERSION_V2, 3);
    store.setWorldBlueprint('R', JSON.stringify(blueprint));
    store.close(); store = new WorldStore(filename);
    assert.deepEqual(store.getWorldBlueprint('A'), blueprint);
    assert.deepEqual(store.getWorldBlueprint('R'), blueprint);
    assert.equal(store.db.prepare('PRAGMA journal_mode').get().journal_mode, 'wal');
    assert.equal(store.db.prepare('PRAGMA synchronous').get().synchronous, 2);
    store.resetWorld('R'); assert.equal(store.getChunkGen('R', '0,0'), null);
    assert.equal(store.getChunkGen('A', '0,0').blueprint_rev, 1);
  } finally { store?.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('任务节点兼容旧楼层，raid 种子确定主题，只有旧未结算 R 需要恢复返营', () => {
  assert.deepEqual(MISSIONS.R.nodes, ['ground', 'upper', 'basement']);
  for (const node of MISSIONS.R.nodes) assert.equal(nodeOf(`outpost:device-${node}`), node);
  for (const id of Object.keys(RUIN_TEMPLATES)) assert.equal(nodeOf(`${id}:device-core`), id);
  assert.equal(nodeOf('device-core'), 'device-core'); assert.equal(nodeOf('guard-ground'), null);
  assert.equal(nodeOf('evil:ruin-skybridge:device-core'), null);
  const themes = new Set();
  for (let i = 0; i < 30; i++) { const seed = `raid-${i}`; assert.deepEqual(raidTemplateFor(seed), raidTemplateFor(seed)); themes.add(raidTemplateFor(seed).templateId); }
  assert.equal(themes.size, 3);
  const mission = missionState('R', 'raid-old');
  assert.equal(shouldForceCampLegacyRaid({ version: GENERATOR_VERSION, state: { mission } }), true);
  assert.equal(shouldForceCampLegacyRaid({ version: GENERATOR_VERSION_V2 }, mission), false);
  for (const flag of ['completed', 'settled', 'failed']) assert.equal(shouldForceCampLegacyRaid({ version: GENERATOR_VERSION }, { ...mission, [flag]: true }), false);
  assert.equal(shouldForceCampLegacyRaid({ version: GENERATOR_VERSION }, missionState('T1', 'trial-T1')), false);
});

test('七种风语义入口与八秒充能窗口，非风命中不激活', t => {
  useSystem(t, registerMechanismsSystem);
  const sources = [
    (w, p) => emitSimHit(w, { source: 'projectile', projectile: { id: 'wind-shot', element: 'wind', damage: 5 }, targetId: p.id }),
    (w, p) => emitSimSpellOp(w, { id: 'burst' }, { type: 'burst', element: 'wind', x: p.x, y: p.y, radius: 2, damage: 4 }, { applied: true }),
    (w, p) => emitSimSpellOp(w, { id: 'field' }, { type: 'field', element: 'wind', x: p.x, y: p.y, radius: 2, damage: 3 }, { applied: true }),
    (w, p) => emitSimSpellOp(w, { id: 'beam' }, { type: 'beam', element: 'wind', x1: 10, y1: 10, x2: p.x + 1, y2: p.y, damage: 4 }, { applied: true }),
    (w, p) => emitSimSpellOp(w, { id: 'push' }, { type: 'push', targetId: p.id }, { applied: true }),
    (w, p) => emitSimHit(w, { source: 'sword', element: 'wind', targetId: p.id }),
    (w, p) => emitSimHit(w, { source: 'wind', element: 'wind', targetId: p.id }),
  ];
  for (const activate of sources) {
    const w = arena(), p = turbineAt(); w.props = [p];
    emitSimHit(w, { targetId: p.id, element: 'fire', damage: 5 }); assert.equal(p.active, false);
    activate(w, p); assert.equal(p.active, true); assert.equal(p.chargedUntil, 8);
    w.time = 7.999; emitSimStep(w, .01); assert.equal(p.active, true);
    w.time = 8; emitSimStep(w, .001); assert.equal(p.active, false); assert.equal(p.chargedUntil, null);
    assert.deepEqual(w.ext, {});
  }
});

test('真实施法、移动弹体、持续领域、附魔剑气与基础风术均能触发无 HP 叶轮', t => {
  useSystem(t, registerMechanismsSystem);
  const operations = [
    { type: 'projectile', tag: 'wind', vx: 8, vy: 0, damage: 4, life: 2, element: 'wind' },
    { type: 'burst', x: 12, y: 10, radius: 1, damage: 4, element: 'wind' },
    { type: 'field', x: 12, y: 10, radius: 1, damage: 2, duration: 1, element: 'wind' },
    { type: 'beam', x2: 13, y2: 10, width: .3, damage: 4, element: 'wind' },
  ];
  for (const op of operations) {
    const w = arena(); w.props = [turbineAt()];
    const source = `function step(view,event,memory){return {ops:event.type==='cast'?[${JSON.stringify(op)},{type:'end'}]:[],memory}}`;
    equip(w, { name: '机关验证', description: '验证风术与叶轮的实际接触', source, manaCost: 40, cooldown: 3, duration: 3, spaceVersion: 2 }, 'q');
    cast(w, 'q', { targetX: 12, targetY: 10, targetZ: 0 });
    for (let i = 0; i < 10 && !w.props[0].active; i++) stepWorld(w, {}, .05);
    assert.equal(w.props[0].active, true, op.type);
  }
  for (const input of ['sword-wave', 'basic-wind']) {
    const w = arena(); w.props = [turbineAt()];
    if (input === 'sword-wave') { w.player.upgrades.swordWave = 2; w.player.enchant = { element: 'wind', until: 5 }; swordAttack(w, { targetX: 14, targetY: 10, targetZ: 0 }); }
    else action(w, { type: 'wind' });
    for (let i = 0; i < 10 && !w.props[0].active; i++) stepWorld(w, {}, .05);
    assert.equal(w.props[0].active, true, input);
  }
});

test('上升流持续 0.65s 后落到实心台面，过期充能及洞口不会启动升空', () => {
  const s = buildRuinStructure('ruin-skybridge'), w = arena(); w.space.structures = [s];
  const turbine = clone(s.anchors.find(a => a.kind === 'wind-turbine')); w.props = [turbine];
  Object.assign(w.player, turbine.updraft); delete w.player.landing;
  triggerWindTurbine(w, turbine, { element: 'wind' }); stepMechanisms(w, .05);
  assert.equal(w.player.lift.duration, .65); assert.equal(w.player.lift.fromZ, 0);
  w.time = .64; stepMechanisms(w, .05); assert.ok(w.player.lift); assert.equal(w.player.z, 0);
  w.time = .65; stepMechanisms(w, .01); assert.equal(w.player.lift, null);
  for (const key of ['x', 'y', 'z', 'surfaceId', 'layer']) assert.equal(w.player[key], turbine.updraft.landing[key]);
  Object.assign(w.player, { x: turbine.x, y: turbine.y, z: 0, layer: 'ground' });
  w.time = 8; stepMechanisms(w, .05); assert.equal(w.player.lift, null);
  triggerWindTurbine(w, turbine, { element: 'wind' });
  const floor = s.surfaces.find(f => f.id === turbine.updraft.landing.surfaceId), p = turbine.updraft.landing;
  floor.holes.push([p.x - 1, p.y - 1, p.x + 1, p.y + 1]);
  stepMechanisms(w, .05); assert.equal(w.player.lift, null);
});

test('植物图腾压板仅在同层存活植物诱饵重合时激活，不改写信标目标', () => {
  const w = arena(), pad = { id: 'pad', kind: 'plant-pad', trigger: 'plant-decoy', x: 10, y: 10, z: 0, active: false, targetNodeId: 'core' };
  const decoy = { id: 'plant', kind: 'decoy', x: 11, y: 10, z: 0, hp: 24, until: 3, element: 'plant' };
  w.props = [pad, decoy]; stepMechanisms(w, .05); assert.equal(pad.active, true); assert.deepEqual(w.ext, {});
  decoy.z = 4; stepMechanisms(w, .05); assert.equal(pad.active, false);
  decoy.z = 0; w.time = 3; stepMechanisms(w, .05); assert.equal(pad.active, false);
});

test('折射下一 tick 发射、优先护甲目标，单根施法最多三跳且倍率不重复衰减', () => {
  const w = arena(), prisms = [prismAt('p1'), prismAt('p2', 11), prismAt('p3', 12), prismAt('p4', 13)]; w.props = prisms;
  const near = targetAt('near', 14, 10), warded = targetAt('ward', 18, 10, { ward: 'magic' });
  w.enemies = [near, warded, targetAt('up', 11, 10, { z: 4, layer: 'upper', ward: 'magic' }), targetAt('far', 50, 10, { ward: 'magic' })];
  for (const prism of prisms) queuePrismRefract(w, prism, w.player, { damage: 10 }, { castId: 'root', element: 'lightning' });
  assert.equal(w.ext.refractQueue.length, 3); stepMechanisms(w, .05); assert.equal(w.effects.length, 0);
  w.time = .05; stepMechanisms(w, .05);
  assert.equal(w.effects.length, 3); assert.equal(w.ext.refractCounts.root, 3);
  assert.deepEqual(w.effects.map(f => f.depth), [1, 2, 3]);
  assert.ok(Math.abs(warded.hp - (100 - 10 * (.85 + .7225 + .614125))) < 1e-10); assert.equal(near.hp, 100);
  for (const beam of w.effects) {
    for (const key of ['id', 'kind', 'x', 'y', 'z', 'x1', 'y1', 'x2', 'y2', 'z2', 'length', 'width', 'angle', 'element', 'prismId', 'depth', 'until']) assert.notEqual(beam[key], undefined, key);
    assert.equal(beam.kind, 'refract-beam'); assert.equal(beam.owner, null);
    assert.equal(beam.rootCastId, 'root'); assert.equal(beam.damage, 10 * .85 ** beam.depth);
  }
  assert.equal(queuePrismRefract(w, prisms[3], w.player, { damage: 10 }, { castId: 'root' }), false);
  assert.deepEqual(JSON.parse(JSON.stringify(w.ext)), w.ext);
});

test('同棱镜多命中只检查一次视线，遮挡目标下一 tick 回退至最近可见敌人', () => {
  const w = arena(), prism = prismAt(); w.props = [prism];
  w.space.structures = [{ surfaces: [], terrainHoles: [], walls: [{ id: 'wall', rect: [12, 9, 12.2, 11], z1: 0, z2: 3 }] }];
  const blocked = targetAt('blocked', 14, 10, { ward: 'magic' }), clear = targetAt('clear', 10, 14); w.enemies = [blocked, clear];
  for (const castId of ['first', 'second']) queuePrismRefract(w, prism, w.player, { damage: 10 }, { castId });
  w.time = .1; stepMechanisms(w, .1);
  assert.equal(prism.lastRefractAt, .1); assert.equal(clear.hp, 100); assert.equal(blocked.hp, 100);
  stepMechanisms(w, .1); assert.equal(w.effects.length, 0);
  w.time = .2; stepMechanisms(w, .1); assert.equal(clear.hp, 91.5); assert.equal(blocked.hp, 100);
  assert.equal(w.effects.length, 1);
  // JSON 恢复继续使用同一限额与队列。
  const resumed = { ...w, ...JSON.parse(JSON.stringify({ props: w.props, enemies: w.enemies, ext: w.ext, effects: w.effects })) };
  resumed.time = .3; stepMechanisms(resumed, .1); resumed.time = .4; stepMechanisms(resumed, .1);
  assert.equal(resumed.enemies[1].hp, 83);
});

test('区域规则的半径、楼层、叠加、摧毁失效及静态修饰相互独立', t => {
  const w = arena(); w.props = [
    { id: 'gale', kind: 'gale-rift', name: '狂风裂隙', x: 10, y: 10, z: 0 },
    { id: 'mana', kind: 'mana-cluster', name: '高能晶簇', x: 10, y: 10, z: 0 },
    { id: 'brood', kind: 'brood-sac', name: '母体孢囊', x: 10, y: 10, z: 0, hp: 30 },
  ];
  const snapshot = clone(w), zone = evaluateZoneModifiers(w);
  assert.deepEqual(w, snapshot); assert.equal(zone.moveSpeedScale, 1.35 * .85); assert.equal(zone.cooldownScale, .85);
  assert.equal(zone.manaRegenScale, 1.8 * .75); assert.deepEqual(zone.elementDamageMult, { lightning: 1.25, space: 1.2 });
  assert.deepEqual(zone.activeAnomalies.map(a => a.radius), [6, 5.5, 6]);
  w.props[2].hp = 0; assert.equal(evaluateZoneModifiers(w).moveSpeedScale, 1.35);
  w.player.x = 16; assert.deepEqual(evaluateZoneModifiers(w).activeAnomalies.map(a => a.id), ['gale']);
  w.player.x = 16.001; assert.equal(evaluateZoneModifiers(w).activeAnomalies.length, 0);
  w.player.x = 10; w.player.z = 4; assert.equal(evaluateZoneModifiers(w).activeAnomalies.length, 0);
  w.player.z = 0; useSystem(t, registerModifiersSystem); emitSimStep(w, .05); assert.equal(w.player.zone.moveSpeedScale, 1.35);
  w.props = []; emitSimStep(w, .05); assert.equal(w.player.zone, null);
  const profile = { upgrades: { maxHp: 2, maxMana: 1, shieldCap: 1, slotCooldown: 1, slotArea: 1 }, relics: { equipped: ['r'], owned: [{ id: 'r', modifiers: { manaRegenScale: 1.2, elementDamageMult: { fire: 1.1 } } }] } };
  const copy = clone(profile), modifiers = computeStaticModifiers(profile);
  assert.equal(modifiers.maxHpBonus, 24); assert.equal(modifiers.cooldownScale, .9); assert.equal(modifiers.areaScale, 1.15);
  assert.equal(modifiers.manaRegenScale, 1.2); assert.deepEqual(modifiers.elementDamageMult, { fire: 1.1 }); assert.deepEqual(profile, copy);
});

test('已注册系统在无机关奇观时保持冻结世界零修改，优先级为 10/30', t => {
  useSystem(t, registerMechanismsSystem); useSystem(t, registerModifiersSystem);
  assert.deepEqual(listSimSystems().filter(s => ['modifiers', 'mechanisms'].includes(s.id)).map(s => [s.id, s.priority]), [['modifiers', 10], ['mechanisms', 30]]);
  const w = Object.freeze({ props: Object.freeze([]), player: Object.freeze({}), ext: Object.freeze({}), time: 0 });
  emitSimHit(w, {}); emitSimSpellOp(w, {}, {}, {}); emitSimStep(w, .05);
  assert.equal(triggerWindTurbine(w, turbineAt(), {}), false);
  assert.equal(queuePrismRefract(w, prismAt(), {}, { damage: 10 }, {}), false);
  assert.equal(Object.hasOwn(w.player, 'zone'), false); assert.deepEqual(w.ext, {});
});

test('机关与修饰器同时注册后 21 条 Trace 基线哈希仍完全一致', t => {
  useSystem(t, registerMechanismsSystem); useSystem(t, registerModifiersSystem);
  const library = JSON.parse(readFileSync(new URL('../fixtures/library.json', import.meta.url), 'utf8'));
  const baseline = JSON.parse(readFileSync(new URL('../fixtures/trace-baseline.json', import.meta.url), 'utf8'));
  const scenarios = [
    ['outpost-hall', { name: 'trace-hall', scene: 'outpost', hero: { x: 16, y: 16, z: 0 }, target: { x: 16, y: 10, z: 0 }, enemies: [{ id: 'same', x: 16, y: 10, z: 0 }, { id: 'up', x: 16, y: 10, z: 4 }, { id: 'down', x: 16, y: 10, z: -4 }], duration: 3, restoreAt: .5 }],
    ['outpost-terrace', { name: 'trace-terrace', scene: 'outpost', hero: { x: 17, y: 23, z: 4 }, target: { x: 23, y: 23, z: 4 }, enemies: [{ id: 'open', x: 23, y: 23, z: 4 }], duration: 3, restoreAt: .5 }],
    ['outpost-basement', { name: 'trace-basement', scene: 'outpost', hero: { x: 16, y: 16, z: -4 }, target: { x: 16, y: 10, z: -4 }, enemies: [{ id: 'below', x: 16, y: 10, z: -4 }], duration: 3, restoreAt: .5 }],
  ];
  for (const skill of library) for (const [scenarioName, scenario] of scenarios) {
    const expected = baseline.records.find(r => r.skillId === skill.id && r.scenarioName === scenarioName), report = trialAbility(skill, Math.max(skill.tier || 2, 2), scenario);
    const encoded = JSON.stringify({ passed: report.passed, trace: report.trace, events: report.events, metrics: report.metrics }, (_key, value) => value && typeof value === 'object' && !Array.isArray(value) ? Object.fromEntries(Object.keys(value).sort().map(k => [k, value[k]])) : value);
    assert.equal(createHash('sha256').update(encoded).digest('hex'), expected.hash, `${skill.id}/${scenarioName}`);
  }
});
