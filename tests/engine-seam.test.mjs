import { startTestServer, stopTestChild } from './verify-process.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { makeWorld, equip, cast, stepWorld, observation, DT } from '../world.mjs';
import { trialAbility } from '../trial.mjs';
import { cloneSpellState, commitSpellState } from '../src/spell-state.mjs';
import { StreamingWorld, layeredRuntime } from '../src/world.mjs';
import { WorldStore, keyAt } from '../src/store.mjs';
import { GENERATOR_VERSION_V2 } from '../src/generator.mjs';

const library = JSON.parse(readFileSync(new URL('../fixtures/library.json', import.meta.url), 'utf8'));
const baseline = JSON.parse(readFileSync(new URL('../fixtures/trace-baseline.json', import.meta.url), 'utf8'));
const scenarios = [
  ['outpost-hall', { name: 'trace-hall', scene: 'outpost', hero: { x: 16, y: 16, z: 0 }, target: { x: 16, y: 10, z: 0 }, enemies: [{ id: 'same', x: 16, y: 10, z: 0 }, { id: 'up', x: 16, y: 10, z: 4 }, { id: 'down', x: 16, y: 10, z: -4 }], duration: 3, restoreAt: 0.5 }],
  ['outpost-terrace', { name: 'trace-terrace', scene: 'outpost', hero: { x: 17, y: 23, z: 4 }, target: { x: 23, y: 23, z: 4 }, enemies: [{ id: 'open', x: 23, y: 23, z: 4 }], duration: 3, restoreAt: 0.5 }],
  ['outpost-basement', { name: 'trace-basement', scene: 'outpost', hero: { x: 16, y: 16, z: -4 }, target: { x: 16, y: 10, z: -4 }, enemies: [{ id: 'below', x: 16, y: 10, z: -4 }], duration: 3, restoreAt: 0.5 }],
];

/** 递归排序对象键，保留数组顺序与 JSON 的原有编码规则。 */
function stableJSON(value) {
  return JSON.stringify(value, (_key, item) => item && typeof item === 'object' && !Array.isArray(item)
    ? Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]])) : item);
}

/** 创建只用于门禁的合法法术描述，源码保持真实 QuickJS 执行路径。 */
function spell(source) {
  return { name: '缝合层门禁术式', description: '验证状态隔离与存档续作。', source, manaCost: 20, cooldown: 3, duration: 4, spaceVersion: 2 };
}

/** 只剔除只读空间，其他状态必须无损往返 JSON。 */
function assertJSONWorld(world) {
  const { space, ...state } = world;
  assert.deepEqual(JSON.parse(JSON.stringify(state)), structuredClone(state));
}

test('全部法术在三个立体场景中的 Trace 哈希与修改前基线逐帧一致', () => {
  assert.equal(baseline.records.length, library.length * scenarios.length);
  const records = new Map(baseline.records.map(record => [record.skillId + '/' + record.scenarioName, record]));
  assert.equal(records.size, baseline.records.length, '基线不得包含重复记录');
  for (const skill of library) for (const [scenarioName, scenario] of scenarios) {
    const label = skill.name + ' / ' + scenarioName;
    const expected = records.get(skill.id + '/' + scenarioName);
    assert.ok(expected, label + ' 缺少基线');
    const report = trialAbility(skill, Math.max(skill.tier || 2, 2), scenario);
    const observed = { passed: report.passed, trace: report.trace, events: report.events, metrics: report.metrics };
    const hash = createHash('sha256').update(stableJSON(observed)).digest('hex');
    assert.equal(hash, expected.hash, label);
    assert.equal(report.passed, expected.passed, label);
    assert.equal(report.events.length, expected.eventCount, label);
    assert.equal(report.trace.length, expected.traceCount, label);
    assert.equal(expected.skillName, skill.name, label);
    assert.equal(expected.spaceVersion, skill.spaceVersion ?? 1, label);
    assert.equal(report.metrics.restoreMatches, true, label + ' 恢复后续作必须一致');
  }
});

test('活跃程序、状态、扩展、同伴、投射物与领域可无损序列化为 JSON', () => {
  const initial = makeWorld(42);
  assert.deepEqual(initial.ext, {});
  assert.deepEqual(initial.companions, []);
  assertJSONWorld(initial);
  const w = layeredRuntime([]);
  assert.deepEqual(w.ext, {});
  assert.deepEqual(w.companions, []);
  Object.assign(w.player, { x: 16, y: 16, z: 0, surfaceId: 'outpost:hall', layer: 'ground' });
  w.enemies = [{ ...initial.enemies[0], id: 'target', x: 16, y: 13, z: 0, surfaceId: 'outpost:hall', layer: 'ground', hp: 500, maxHp: 500, stunUntil: 999 }];
  w.props = [{ ...initial.props[1], x: 17, y: 13, z: 0, surfaceId: 'outpost:hall', layer: 'ground', hp: 100, maxHp: 100 }];
  w.ext = { ledger: { tokens: ['门禁'], expiresAt: null }, rng: { seed: 42 } };
  w.companions = [{ id: 'companion', x: 15, y: 16, z: 0, hp: 40, stasisUntil: null, state: { nextCastAt: 0 } }];
  equip(w, spell(`
    // 同时维持静止弹体与持续领域，逐帧保存程序记忆。
    function step(view, event, memory) {
      memory.ticks = (memory.ticks || 0) + (event.type === 'tick' ? 1 : 0);
      return { memory, ops: event.type === 'cast' ? [
        { type: 'projectile', tag: 'held', dx: 1, vx: 0, vy: 0, damage: 2, life: 4 },
        { type: 'field', x: 16, y: 13, radius: 1, damage: 1, duration: 3 }
      ] : [] };
    }
  `), 'q');
  equip(w, spell(`
    // 第二个程序维持目标状态、护盾和场景标记。
    function step(view, event, memory) {
      memory.ticks = (memory.ticks || 0) + (event.type === 'tick' ? 1 : 0);
      return { memory, ops: event.type === 'cast' ? [
        { type: 'status', targetId: 'target', key: 'seam', label: '门禁状态', element: 'fire', damage: 2, duration: 3 },
        { type: 'shield', amount: 8, duration: 2 },
        { type: 'marker', tag: 'mark', x: 16, y: 13, radius: 0.5, duration: 3 }
      ] : [] };
    }
  `), 'e');
  cast(w, 'q', { x: 0, y: -1, targetId: 'target' });
  cast(w, 'e', { x: 0, y: -1, targetId: 'target' });
  assertJSONWorld(w);
  for (let i = 0; i < 12; i++) {
    stepWorld(w, {}, DT);
    assertJSONWorld(w);
  }
  assert.equal(w.active.length, 2);
  assert.ok(w.active.every(active => active.memory.ticks === 12));
  assert.equal(w.enemies[0].statuses.length, 1);
  assert.equal(w.projectiles.length, 1);
  assert.equal(w.fields.length, 1);
  assert.ok(w.effects.some(effect => effect.kind === 'marker'));
  assert.ok(w.enemies[0].hp < 500);
  assert.equal(w.journal.some(entry => entry.kind === 'failure'), false);
});

test('非法操作完整回滚扩展与同伴草稿，非可变键保持原样', () => {
  const w = makeWorld(789);
  w.grid.walls = [[1, 1]];
  w.explored = ['1,1'];
  w.camp = { x: 2, y: 2, label: '只读据点' };
  w.items = [{ id: 'kept', kind: 'ember', x: 20, y: 20, collected: false }];
  w.enemies = [];
  w.props = [];
  Object.assign(w.player, { tier: 2, x: 10, y: 10 });
  w.ext = { ledger: { count: 3, tokens: ['保留'] } };
  w.companions = [{ id: 'kept-companion', hp: 40, state: { stasisUntil: null } }];
  equip(w, spell(`
    // 先改写观察副本和记忆，先生成弹体，再以非法领域触发整次回滚。
    function step(view, event, memory) {
      view.hero.hp = 0;
      view.knownWalls[0][0] = 999;
      memory.dirty = true;
      return { memory, ops: [
        { type: 'projectile', tag: 'rollback', dx: 1, vx: 2, vy: 0, damage: 2, life: 1 },
        { type: 'field', x: 12, y: 10, radius: 999, damage: 1, duration: 1 }
      ] };
    }
  `));
  const before = structuredClone(w);
  assert.throws(() => cast(w, 'q'), /作用半径超出范围/);
  assert.deepEqual(w, before);

  // QuickJS 不直接访问宿主扩展；在同一个事务草稿接口验证扩展系统的嵌套写入隔离。
  const draft = cloneSpellState(w);
  draft.ext.ledger.count++;
  draft.ext.ledger.tokens.push('丢弃');
  draft.companions[0].hp = 1;
  draft.companions[0].state.stasisUntil = 12;
  draft.companions.push({ id: 'discarded', hp: 1 });
  const draftBefore = structuredClone(draft);
  assert.throws(() => cast(draft, 'q'), /作用半径超出范围/);
  assert.deepEqual(draft, draftBefore);
  assert.deepEqual(w.ext, before.ext);
  assert.deepEqual(w.companions, before.companions);
  assert.deepEqual(w, before);

  // 提交仅接受可变键；items 本来就是可变状态，失败路径同样由整世界比较覆盖。
  const committed = cloneSpellState(w);
  committed.ext.ledger.count = 4;
  committed.companions[0].hp = 35;
  for (const key of ['version', 'seed', 'camp', 'grid', 'explored']) committed[key] = null;
  commitSpellState(w, committed);
  assert.equal(w.ext.ledger.count, 4);
  assert.equal(w.companions[0].hp, 35);
  for (const key of ['version', 'seed', 'camp', 'grid', 'explored']) assert.deepEqual(w[key], before[key], key);
  assert.deepEqual(w.items, before.items);
});

test('实体深层时间后缀随区块休眠精确平移，世界状态与重载结果保持一致', t => {
  const directory = mkdtempSync(join(tmpdir(), 'ashwood-engine-seam-'));
  const filename = join(directory, 'worlds.sqlite');
  const stores = [];
  t.after(() => {
    for (const store of stores) if (store.db.isOpen) store.close();
    rmSync(directory, { recursive: true, force: true });
  });
  let store = new WorldStore(filename);
  stores.push(store);
  let game = new StreamingWorld(store, { startTier: 4 });
  game.create('A', '休眠门禁', 'engine-seam','',{version:GENERATOR_VERSION_V2});
  assert.deepEqual(game.runtime.ext, {});
  assert.deepEqual(game.runtime.companions, []);
  const w = game.runtime;
  w.ext = { nextCastAt: 15, ledger: { expiresAt: null } };
  w.companions = [{ id: 'persistent-companion', stasisUntil: 12, hp: 40 }];
  const extBefore = structuredClone(w.ext), companionsBefore = structuredClone(w.companions);
  equip(w, spell(`
    // 程序记忆中的绝对戳由 timeOffset 提供虚拟时钟，不应逐字段改写。
    function step(view, event, memory) {
      if (event.type === 'cast') memory = { nextCastAt: 2, nested: { hatchAt: 3 } };
      return { memory, ops: event.type === 'cast' ? [
        { type: 'projectile', tag: 'sleeping', dx: 1, vx: 0, vy: 0, damage: 1, life: 4 },
        { type: 'field', x: 19, y: 33, radius: 1, damage: 1, duration: 3 }
      ] : [] };
    }
  `));
  cast(w, 'q', { x: 0, y: 1, targetX: 19, targetY: 33, targetZ: 0, surfaceId: 'terrain' });
  const activeBefore = structuredClone(w.active[0]);
  const prop = w.props.find(entity => entity.id === 'outpost:crate-yard');
  const enemy = w.enemies[0];
  assert.ok(prop && enemy);
  for (const entity of [prop, enemy]) Object.assign(entity, {
    stasisUntil: 12, chargedUntil: null, coolZeroUntil: 0,
    nested: { nextCastAt: 15, hatchAt: 20, stages: [{ telegraphUntil: 18, pulseLastTick: 2 }], memory: { hatchAt: 30 }, nav: { nextCastAt: 40 } },
    start: 0, until: 25, cooldown: 11, windup: 9, rush: 8, invulnerable: 7,
    burnUntil: 6, burnLastTick: 1, lastTick: 2, feedbackAt: 3,
    statuses: [{ id: 'sleep-status', key: 'sleep', label: '休眠状态', element: 'fire', dps: 1, abilityId: activeBefore.skillId, overcharged: false, hitTargetIds: [], until: 14, startedAt: 0, lastTick: 0 }],
    memory: { nextCastAt: 22 }, timeOffset: 4, nav: { until: 5 },
  });
  const entityIds = [prop.id, enemy.id], keys = [keyAt(prop), keyAt(enemy)];
  Object.assign(w.player, { x: 160, y: 29, z: 0, surfaceId: 'terrain', layer: 'ground' });
  game.syncChunks();
  for (const key of keys) assert.equal(game.chunks.has(key), false);
  assert.equal(w.active.length, 0);
  assert.equal(w.projectiles.length, 0);
  assert.equal(w.fields.length, 0);
  const sleptAt = store.chunk('A', keys[0]).time;
  assert.equal(store.chunk('A', keys[1]).time, sleptAt);
  for (let i = 0; i < 40; i++) { game.setInput({}); game.tick(DT); }
  const dt = w.time - sleptAt;
  assert.ok(dt > 0);
  Object.assign(w.player, { x: 16, y: 29, z: 0, surfaceId: 'terrain', layer: 'ground' });
  game.syncChunks();
  const restored = [...w.props, ...w.enemies].filter(entity => entityIds.includes(entity.id));
  assert.equal(restored.length, 2);
  for (const entity of restored) {
    assert.equal(entity.stasisUntil, 12 + dt);
    assert.equal(entity.chargedUntil, null);
    assert.equal(entity.coolZeroUntil, 0);
    assert.deepEqual(entity.nested, { nextCastAt: 15 + dt, hatchAt: 20 + dt, stages: [{ telegraphUntil: 18 + dt, pulseLastTick: 2 + dt }], memory: { hatchAt: 30 }, nav: { nextCastAt: 40 } });
    for (const [key, value] of Object.entries({ start: 0, until: 25, cooldown: 11, windup: 9, rush: 8, invulnerable: 7, burnUntil: 6, burnLastTick: 1, lastTick: 2, feedbackAt: 3 })) assert.equal(entity[key], value + dt, key);
    assert.equal(entity.statuses[0].until, 14 + dt);
    assert.equal(entity.statuses[0].startedAt, dt);
    assert.equal(entity.statuses[0].lastTick, dt);
    assert.deepEqual(entity.memory, { nextCastAt: 22 });
    assert.equal(entity.timeOffset, 4 + dt);
    assert.equal(Object.hasOwn(entity, 'nav'), false);
  }
  assert.equal(w.active.length, 1);
  assert.equal(w.projectiles.length, 1);
  assert.equal(w.fields.length, 1);
  assert.equal(w.active[0].start, activeBefore.start + dt);
  assert.equal(w.active[0].until, activeBefore.until + dt);
  assert.equal(w.active[0].timeOffset, dt);
  assert.deepEqual(w.active[0].memory, activeBefore.memory);
  assert.equal(observation(w, w.active[0]).time, sleptAt);
  assert.deepEqual(w.ext, extBefore);
  assert.deepEqual(w.companions, companionsBefore);
  game.save();
  const expectedEntities = structuredClone(restored);
  const expectedPrograms = structuredClone({ active: w.active, projectiles: w.projectiles, fields: w.fields });
  store.close();
  store = new WorldStore(filename);
  stores.push(store);
  game = new StreamingWorld(store, { startTier: 4 });
  assert.deepEqual([...game.runtime.props, ...game.runtime.enemies].filter(entity => entityIds.includes(entity.id)), expectedEntities);
  assert.deepEqual({ active: game.runtime.active, projectiles: game.runtime.projectiles, fields: game.runtime.fields }, expectedPrograms);
  assert.deepEqual(game.runtime.ext, extBefore);
  assert.deepEqual(game.runtime.companions, companionsBefore);

  // 旧存档可能缺字段或显式为 null，两种情况都必须补齐纯 JSON 默认值。
  for (const legacyNull of [false, true]) {
    const state = game.durableState();
    if (legacyNull) { state.ext = null; state.companions = null; }
    else { delete state.ext; delete state.companions; }
    store.checkpoint(game.world, state, [...game.runtime.enemies, ...game.runtime.props], game.chunkStates());
    game = new StreamingWorld(store, { startTier: 4 });
    assert.deepEqual(game.runtime.ext, {});
    assert.deepEqual(game.runtime.companions, []);
  }

  // 绕过 JSON 存储的空值转换，验证恢复边界会拒绝误传的非有限计时戳。
  game.camp();
  const readEntities = store.entities.bind(store);
  for (const invalid of [Infinity, -Infinity, NaN]) {
    const mocked = t.mock.method(store, 'entities', (worldId, key) => readEntities(worldId, key).map(entity => entity.id === prop.id ? { ...entity, nested: { hatchAt: invalid } } : entity));
    assert.throws(() => new StreamingWorld(store, { startTier: 4 }).enter('A'), /休眠计时字段 hatchAt 必须是有限数字或 null/);
    mocked.mock.restore();
  }
});

// Wave 1.0b 追加门禁，以上四项门禁与既有 Trace 基线保持原样。
import * as THREE from 'three';
import { swordAttack, action } from '../world.mjs';
import { ENTITY_KINDS, entityMeta, isEnemyKind, isDynamicKind, isStaticObstacleKind, isSolidObstacleKind, isPickableKind, isOtherFloorTargetKind, isGhostableKind, isVisionHiddenKind } from '../src/entity-kinds.mjs';
import { isSolidObstacle, isEntityRevealed } from '../src/space.mjs';
import { createPickingView } from '../public/layer-picking.mjs';
import { createVisibilityView } from '../public/layer-visibility.mjs';
import { registerSimSystem, unregisterSimSystem, listSimSystems, clearSimSystems, emitSimStep, emitSimDamage, emitSimHit, emitSimSpellOp, selectSimEnemyTarget, emitWorldEnter, emitWorldCamp, emitChunkLoad, emitChunkUnload, emitBeaconLit, resolveInteractPriority, collectMissionOverlays } from '../src/sim-hooks.mjs';

/** 核对全部类型、真实视线与渲染查询，并通过隔离服务验证共享模块路由。 */
test('Wave 1.0b：实体注册表、双端视图与共享 HTTP 路由保持一致', { timeout: 20000 }, async t => {
  const keys = ['team', 'enemy', 'persist', 'solid', 'pickable', 'otherFloorTarget', 'ghostable', 'revealRule', 'salvage', 'ai'];
  const expected = {
    rusher: ['enemy', true, true, false, true, true, true, 'vision', true, 'rusher'],
    ranger: ['enemy', true, true, false, true, true, true, 'vision', true, 'ranger'],
    elite: ['enemy', true, true, false, true, true, true, 'vision', false, 'elite'],
    crate: ['neutral', false, true, true, true, true, false, 'always', true, null],
    barrel: ['neutral', false, true, true, true, true, false, 'always', true, null],
    beacon: ['hero', false, true, true, false, true, false, 'always', false, null],
    decoy: ['hero', false, false, true, false, false, false, 'always', false, null],
    tree: ['neutral', false, false, true, false, false, false, 'always', false, null],
    rock: ['neutral', false, false, true, false, false, false, 'always', false, null],
    companion: ['hero', false, false, false, false, false, false, 'always', false, 'companion'],
    'spore-nest': ['enemy', true, true, true, true, true, true, 'vision', false, 'nest'],
    defector: ['enemy', true, true, false, true, true, true, 'vision', false, 'defector'],
    'plant-pad': ['neutral', false, true, false, false, false, false, 'always', false, null],
    'wind-turbine': ['neutral', false, true, false, false, false, false, 'always', false, null],
    'refract-prism': ['neutral', false, true, false, false, false, false, 'always', false, null],
    'gale-rift': ['neutral', false, true, false, false, false, false, 'always', false, null],
    'mana-cluster': ['neutral', false, true, false, false, false, false, 'always', false, null],
    'autumn-slipstream': ['neutral', false, true, false, false, false, false, 'always', false, null],
    'leaf-wall': ['neutral', false, true, true, true, true, false, 'always', false, null],
    'bounce-cap': ['neutral', false, true, false, false, false, false, 'always', false, null],
    'dew-orb': ['neutral', false, true, false, false, false, false, 'always', false, null],
    'amethyst-column': ['neutral', false, true, true, true, true, false, 'always', false, null],
    'brood-sac': ['enemy', false, true, false, true, true, true, 'vision', false, null],
    'trial-stele': ['neutral', false, true, true, false, false, false, 'always', false, null],
    'bridge-gate': ['neutral', false, true, true, false, false, false, 'always', false, null],
    'lightning-rod': ['neutral', false, true, true, true, true, false, 'always', false, null],
    'frost-jar': ['neutral', false, true, true, true, true, false, 'always', false, null],
    'shadow-core': ['enemy', false, true, true, true, true, true, 'vision', false, null],
  };
  assert.deepEqual(Object.keys(ENTITY_KINDS).sort(), Object.keys(expected).sort());
  const space = { structures: [] }, player = { x: 10, y: 10, z: 0 }, vision = { radius: 3, lights: [] };
  for (const [kind, values] of Object.entries(expected)) {
    const meta = Object.fromEntries(keys.map((key, i) => [key, values[i]]));
    assert.deepEqual(entityMeta(kind), meta, kind);
    assert.equal(isEnemyKind(kind), meta.enemy, kind);
    assert.equal(isDynamicKind(kind), meta.enemy || meta.persist, kind);
    assert.equal(isStaticObstacleKind(kind), ['tree', 'rock'].includes(kind), kind);
    for (const [query, field] of [[isSolidObstacleKind, 'solid'], [isPickableKind, 'pickable'], [isOtherFloorTargetKind, 'otherFloorTarget'], [isGhostableKind, 'ghostable']]) assert.equal(query(kind), meta[field], kind);
    assert.equal(isVisionHiddenKind(kind), meta.revealRule === 'vision', kind);
    assert.equal(isSolidObstacle({ kind, hp: 1, until: 5 }, 0), meta.solid, kind);
    assert.equal(isSolidObstacle({ kind, hp: 0 }, 0), false, kind);
    const entity = { kind, x: 20, y: 10, z: 0, hp: 1 };
    assert.equal(isEntityRevealed(space, player, entity, vision), meta.revealRule !== 'vision', kind);
    assert.equal(isEntityRevealed(space, player, { ...entity, x: 11 }, vision), true, kind);
    assert.equal(isEntityRevealed(space, player, { ...entity, hp: 0 }, vision), true, kind);
  }
  assert.equal(isSolidObstacle({ kind: 'decoy', hp: 1, until: 5 }, 5), false);
  assert.equal(isSolidObstacle(null), false);
  for (const kind of ['unknown', '__proto__', 'constructor', undefined]) {
    assert.equal(entityMeta(kind), undefined);
    for (const query of [isEnemyKind, isDynamicKind, isStaticObstacleKind, isSolidObstacleKind, isPickableKind, isOtherFloorTargetKind, isGhostableKind, isVisionHiddenKind]) assert.equal(query(kind), false);
  }

  // Node 直接导入含顶层 await 的两个视图，并执行新增类型的拾取与幽灵显示。
  const picking = createPickingView({ THREE, visible: () => true, floorOf: z => z >= 2 ? 4 : 0 });
  const dynamic = new Map(Object.keys(expected).map(kind => [kind, { e: { id: kind, kind, x: 10, y: 10, z: 4, hp: 1 }, g: { visible: true } }]));
  const view = { ...picking, state: { world: player, space }, info: { level: 0 }, dynamic, project: (x, y) => ({ x, y }) };
  assert.deepEqual(view.otherFloorTargets().map(target => target.e.kind), Object.entries(expected).filter(([, values]) => values[5]).map(([kind]) => kind));
  Object.assign(view, { dynamic: new Map([['companion', dynamic.get('companion')], ['defector', dynamic.get('defector')]]), canvasRect: { left: 0, top: 0, width: 100, height: 100 }, camera: { position: { x: 0, y: 0, z: 0 } }, ray: { setFromCamera() {} } });
  assert.equal(view.ground(10, 10).kind, 'defector');
  const visibility = createVisibilityView({});
  for (const kind of Object.keys(expected)) {
    const mesh = new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshBasicMaterial());
    const material = mesh.material, entry = { e: dynamic.get(kind).e, g: mesh };
    visibility.syncEnemyGhost.call({ clipValue: 2 }, entry, player);
    const fades = kind !== 'tree' && kind !== 'rock';
    assert.equal(Boolean(mesh.userData.ghostFaded), fades, kind);
    if (fades) assert.equal(mesh.material.opacity, expected[kind][6] || kind === 'companion' ? .32 : .25, kind);
    visibility.syncEnemyGhost.call({ clipValue: 2 }, entry, { ...player, z: 4 });
    assert.equal(mesh.material, material, kind);
    visibility.syncEnemyGhost.call({ clipValue: 2 }, entry, player);
    visibility.syncEnemyGhost.call({ clipValue: 10 }, entry, player);
    assert.equal(Boolean(mesh.userData.ghostFaded), false, kind);
    assert.equal(mesh.material, material, kind);
    mesh.geometry.dispose();
    if (mesh.material !== material) mesh.material.dispose();
    material.dispose();
  }

  const directory = mkdtempSync(join(tmpdir(), 'ashwood-shared-kinds-'));
  const { child, base } = await startTestServer(directory);
  t.after(async () => {
    try { await stopTestChild(child); } finally { rmSync(directory, { recursive: true, force: true }); }
  });
  const response = await fetch(base + '/shared/entity-kinds.mjs');
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type'), /text\/javascript/);
  const source = await response.text();
  assert.equal(source, readFileSync(new URL('../src/entity-kinds.mjs', import.meta.url), 'utf8'));
  const shared = await import('data:text/javascript;base64,' + Buffer.from(source).toString('base64'));
  assert.deepEqual(shared.ENTITY_KINDS, ENTITY_KINDS);
  assert.equal((await fetch(base + '/shared/sim-hooks.mjs')).status, 404);
});

/** 创建无墙体与随机干扰的战斗场，仍走真实战斗入口。 */
function seamArena() {
  const w = makeWorld(42);
  Object.assign(w, { paused: false, enemies: [], props: [], items: [], drops: [], camp: { x: 1, y: 1 } });
  w.grid.walls = [];
  Object.assign(w.player, { x: 10, y: 10, z: 0, tier: 2, mana: 120, maxMana: 120 });
  return w;
}

/** 构造可受伤且默认静止的测试实体，便于观察实际扣血与寻敌。 */
function seamEntity(kind, id = kind, extra = {}) {
  return { id, kind, name: '钩子门禁实体', x: 12, y: 10, z: 0, hp: 50, maxHp: 50, homeX: 12, homeY: 10, cooldown: 0, windup: 0, rush: 0, stunUntil: 999, ...extra };
}

/** 覆盖全部十二个钩子的真实调用链，验证优先级、休眠保存与无系统时的退化路径。 */
test('Wave 1.0b：战斗、世界生命周期与系统注册清理形成完整闭环', t => {
  assert.deepEqual(listSimSystems(), []);
  const directory = mkdtempSync(join(tmpdir(), 'ashwood-sim-hooks-'));
  let store;
  t.after(() => {
    clearSimSystems();
    if (store?.db.isOpen) store.close();
    rmSync(directory, { recursive: true, force: true });
  });
  for (const system of [null, {}, { id: '' }, { id: ' ' }, { id: 3 }]) assert.throws(() => registerSimSystem(system), /非空字符串 id/);
  assert.throws(() => registerSimSystem({ id: 'bad-priority', priority: NaN }), /有限数字/);
  const calls = [], loads = [], overlays = [{ id: '主叠加' }], lateOverlay = { id: '后叠加' };
  let selectedTarget = null, candidate = null, lateCandidate = null, trackedId = null, campHp;
  /** 记录原始参数引用，检查分发没有改写上下文。 */
  const record = (name, ...args) => calls.push({ name, args });
  const system = {
    id: 'seam',
    step(w, dt) { record('step', w, dt); },
    onDamage(w, target, amount, source) { record('onDamage', w, target, amount, source); },
    onHit(w, hit) { record('onHit', w, hit); },
    onSpellOp(w, active, op, result) { record('onSpellOp', w, active, op, result); },
    selectTarget(w, enemy) { record('selectTarget', w, enemy); return selectedTarget; },
    onEnter(w, ctx) { record('onEnter', w, ctx); w.ext.seam = { entered: true }; },
    onCamp(w, ctx) { record('onCamp', w, ctx); campHp = w.player.hp; w.ext.seam.camped = true; },
    onChunkLoad(w, key, chunk, dt) {
      record('onChunkLoad', w, key, chunk, dt);
      const tracked = [...w.enemies, ...w.props].find(e => e.id === trackedId && keyAt(e) === key);
      loads.push({ key, dt, tracked: tracked ? structuredClone(tracked) : null });
    },
    onChunkUnload(w, key, chunk) {
      record('onChunkUnload', w, key, chunk);
      const tracked = w.props.find(e => e.id === trackedId && keyAt(e) === key);
      if (tracked) tracked.sleepCount++;
    },
    onBeaconLit(w, e, ctx) { record('onBeaconLit', w, e, ctx); },
    interactPriority(w) { record('interactPriority', w); return candidate; },
    overlay(missionId, seed, flags) { record('overlay', missionId, seed, flags); return overlays; },
  };
  registerSimSystem({ id: 'late', priority: -20, step() { assert.fail('被替换的系统不可再执行'); } });
  registerSimSystem(system);
  registerSimSystem({ id: 'first', priority: -5, selectTarget(w, enemy) { record('invalidTarget', w, enemy); return { x: NaN, y: 1, hp: 10 }; }, overlay() { return null; } });
  registerSimSystem({ id: 'late', priority: 5, step(w, dt) { record('lateStep', w, dt); }, selectTarget(w, enemy) { record('lateTarget', w, enemy); return null; }, interactPriority() { return lateCandidate; }, overlay() { return [lateOverlay]; } });
  assert.deepEqual(listSimSystems().map(entry => entry.id), ['first', 'seam', 'late']);
  const listed = listSimSystems(); listed.pop();
  assert.equal(listSimSystems().length, 3);

  store = new WorldStore(join(directory, 'worlds.sqlite'));
  const game = new StreamingWorld(store, { startTier: 4 }), flags = { seam: true };
  game.profile.state.flags = flags;
  game.startMission('T1');
  const w = game.runtime;
  const entered = calls.find(call => call.name === 'onEnter');
  assert.equal(entered.args[0], w);
  assert.equal(entered.args[1].world, game.world);
  assert.equal(entered.args[1].profile, game.profile);
  assert.equal(entered.args[1].store, store);
  assert.equal(entered.args[1].mission, w.mission);
  assert.deepEqual(entered.args[1].overlays, [...overlays, lateOverlay]);
  assert.deepEqual(calls.find(call => call.name === 'overlay').args, ['T1', game.world.seed, flags]);
  assert.equal(calls.find(call => call.name === 'overlay').args[2], game.profile.state.flags);
  assert.deepEqual(store.world('T1').state.ext.seam, { entered: true });
  assert.equal(loads.length, 9);
  for (const call of calls.filter(call => call.name === 'onChunkLoad')) {
    assert.equal(call.args[0], w);
    assert.equal(call.args[2], game.chunks.get(call.args[1]));
    assert.equal(call.args[3], 0);
  }
  const beforeSameChunk = calls.length; game.syncChunks(); assert.equal(calls.length, beforeSameChunk);

  // 新类型经存档还原时必须按元数据分流，卸载钩子的实体写入也必须保存。
  const persistedKinds = ['spore-nest', 'defector', 'plant-pad', 'wind-turbine', 'refract-prism', 'gale-rift', 'mana-cluster', 'brood-sac'];
  for (const kind of persistedKinds) {
    const entity = seamEntity(kind, 'saved-' + kind, { x: 19, y: 29, nextCastAt: 4, sleepCount: 0 });
    (isEnemyKind(kind) ? w.enemies : w.props).push(entity);
  }
  trackedId = 'saved-brood-sac';
  const trackedKey = keyAt(w.props.find(e => e.id === trackedId));
  const oldChunks = new Map(game.chunks);
  w.time = 2; Object.assign(w.player, { x: 160, y: 29 }); game.syncChunks();
  const unloaded = calls.filter(call => call.name === 'onChunkUnload');
  assert.equal(unloaded.length, 9);
  for (const call of unloaded) {
    assert.equal(call.args[0], w);
    assert.equal(call.args[2], oldChunks.get(call.args[1]));
    assert.equal(game.chunks.has(call.args[1]), false);
  }
  assert.equal(store.entities('T1', trackedKey).find(e => e.id === trackedId).sleepCount, 1);
  w.time = 12; Object.assign(w.player, { x: 16, y: 29 }); game.syncChunks();
  for (const kind of persistedKinds) {
    const entities = isEnemyKind(kind) ? w.enemies : w.props;
    assert.equal(entities.find(e => e.id === 'saved-' + kind).nextCastAt, 14, kind);
  }
  const restored = loads.find(load => load.key === trackedKey && load.dt === 10);
  assert.equal(restored.tracked.sleepCount, 1);
  assert.equal(restored.tracked.nextCastAt, 14);

  const beacon = w.props.find(e => e.kind === 'beacon');
  Object.assign(w.player, { x: beacon.x, y: beacon.y - 1, z: beacon.z, surfaceId: beacon.surfaceId });
  lateCandidate = { id: 'low', priority: -1 };
  assert.equal(game.nearby(), beacon);
  candidate = { id: 'repair', kind: 'companion', priority: 20 };
  assert.equal(game.nearby(), candidate);
  lateCandidate = { id: 'higher', priority: 30 };
  assert.equal(game.nearby(), lateCandidate);
  lateCandidate.priority = 20;
  assert.equal(game.nearby(), candidate);
  const defaultNearby = { id: 'default', priority: 50 };
  assert.equal(resolveInteractPriority(w, defaultNearby), defaultNearby);
  candidate = null; lateCandidate = { id: 'negative', priority: -1 };
  assert.equal(resolveInteractPriority(w, null), lateCandidate);
  candidate = null; lateCandidate = null;
  beacon.active = true; game.onBeaconLit(beacon);
  const lit = calls.find(call => call.name === 'onBeaconLit');
  assert.equal(lit.args[0], w); assert.equal(lit.args[1], beacon);
  assert.equal(lit.args[2].world, game.world); assert.equal(lit.args[2].profile, game.profile);
  assert.equal(lit.args[2].store, store); assert.equal(lit.args[2].mission, w.mission);
  w.player.hp = 37; game.camp();
  assert.equal(campHp, 37);
  assert.equal(game.runtime, null);
  assert.equal(store.world('T1').state.ext.seam.camped, true);
  const camp = calls.find(call => call.name === 'onCamp');
  assert.equal(camp.args[0], w); assert.equal(camp.args[1].store, store);
  assert.equal(camp.args[1].profile, game.profile); assert.equal(camp.args[1].mission, w.mission);

  const battle = seamArena(), enemy = seamEntity('ranger', 'selector', { stunUntil: 0 });
  battle.enemies = [enemy];
  battle.props = [seamEntity('decoy', 'decoy', { x: 11, until: 100 })];
  selectedTarget = seamEntity('companion', 'ally', { x: 12, y: 12 });
  battle.companions = [selectedTarget];
  const selectionStart = calls.length; stepWorld(battle, {}, DT);
  assert.equal(enemy.attackX, 0); assert.equal(enemy.attackY, 1);
  assert.deepEqual(calls.slice(selectionStart).map(call => call.name), ['invalidTarget', 'selectTarget', 'step', 'lateStep']);
  assert.deepEqual(calls.at(-2).args, [battle, DT]);
  assert.equal(calls[selectionStart + 1].args[1], enemy);
  selectedTarget = null; enemy.windup = 0; stepWorld(battle, {}, DT);
  assert.equal(enemy.attackX, -1); assert.equal(enemy.attackY, 0);
  battle.props = []; Object.assign(battle.player, { x: 12, y: 8 }); enemy.windup = 0; stepWorld(battle, {}, DT);
  assert.equal(enemy.attackX, 0); assert.equal(enemy.attackY, -1);

  const melee = seamArena(), struck = seamEntity('rusher'); melee.enemies = [struck];
  const hp = struck.hp; swordAttack(melee, { targetX: 12, targetY: 10 });
  const swordHit = calls.findLast(call => call.name === 'onHit');
  const swordDamage = calls.findLast(call => call.name === 'onDamage');
  assert.equal(swordDamage.args[0], melee); assert.equal(swordDamage.args[1], struck);
  assert.equal(swordDamage.args[2], hp - struck.hp); assert.deepEqual(swordDamage.args[3], { team: 'hero' });
  assert.equal(swordHit.args[0], melee); assert.equal(swordHit.args[1].source, 'sword');
  assert.equal(swordHit.args[1].targetId, struck.id); assert.equal(swordHit.args[1].damage, hp - struck.hp);
  melee.enemies = []; melee.time = 1; const missesStart = calls.length;
  swordAttack(melee, { targetX: 12, targetY: 10 }); action(melee, { type: 'wind' });
  assert.equal(calls.length, missesStart, '空挥与空推不得生成单位命中通知');
  melee.enemies = [struck]; melee.time = 5; action(melee, { type: 'wind' });
  assert.equal(calls.findLast(call => call.name === 'onHit').args[1].source, 'wind');

  const projectileWorld = seamArena(), victim = seamEntity('rusher'); projectileWorld.enemies = [victim];
  const projectile = { id: 'seam-shot', x: 11.8, y: 10, vx: 2, vy: 0, damage: 7, radius: .18, until: 10, team: 'hero', element: 'thorn', pierce: 0, hitIds: [] };
  projectileWorld.projectiles = [projectile]; stepWorld(projectileWorld, {}, DT);
  const impact = calls.findLast(call => call.name === 'onHit');
  assert.equal(impact.args[0], projectileWorld); assert.equal(impact.args[1].projectile, projectile);
  assert.equal(impact.args[1].source, 'projectile'); assert.equal(impact.args[1].kind, 'target');
  assert.equal(impact.args[1].targetId, victim.id); assert.equal(impact.args[1].damage, 7);
  assert.equal(victim.hp, 43);
  projectileWorld.enemies = [];
  Object.assign(projectileWorld.player, { hp: 20, shield: 3, shieldUntil: 100 });
  projectileWorld.projectiles = [{ ...projectile, id: 'enemy-shot', x: 10, vx: 0, team: 'enemy', hitIds: [], until: 10 }];
  stepWorld(projectileWorld, {}, DT);
  const playerDamage = calls.findLast(call => call.name === 'onDamage');
  assert.equal(playerDamage.args[1], projectileWorld.player); assert.equal(playerDamage.args[2], 4);
  assert.equal(playerDamage.args[3].team, 'enemy'); assert.equal(projectileWorld.player.hp, 16);

  // 原有补给兜底包含 elite 和未知类型；诱饵、信标与巡修员不能刷补给。
  for (const [kind, drops] of [['rusher', 1], ['ranger', 1], ['elite', 1], ['crate', 1], ['barrel', 0], ['unknown', 1], ['decoy', 0], ['companion', 0], ['beacon', 0]]) {
    const death = seamArena(), target = seamEntity(kind, kind, { hp: 1, until: 10 });
    death.props = [target];
    death.fields = [{ id: 'lethal', x: 12, y: 10, z: 0, radius: .3, dps: 100, start: 0, lastTick: 0, until: 1, team: 'environment' }];
    stepWorld(death, {}, DT);
    assert.equal(target.hp, 0, kind); assert.equal(death.drops.length, drops, kind);
    assert.equal(calls.findLast(call => call.name === 'onDamage' && call.args[1] === target).args[2], 1, kind);
  }

  // 法术原语通知在 1.0c 接线前直接验证参数透传，不在此批修改执行器。
  const active = { id: 'reserved' }, op = { type: 'burst' }, result = { damage: 7 };
  emitSimSpellOp(projectileWorld, active, op, result);
  assert.deepEqual(calls.findLast(call => call.name === 'onSpellOp').args, [projectileWorld, active, op, result]);
  const hooks = ['step', 'onDamage', 'onHit', 'onSpellOp', 'selectTarget', 'onEnter', 'onCamp', 'onChunkLoad', 'onChunkUnload', 'onBeaconLit', 'interactPriority', 'overlay'];
  assert.deepEqual(hooks.filter(hook => !calls.some(call => call.name === hook)), []);
  for (const id of ['first', 'seam', 'late']) assert.equal(unregisterSimSystem(id), true);
  assert.equal(unregisterSimSystem('seam'), false); clearSimSystems(); assert.deepEqual(listSimSystems(), []);

  // 空注册表不触碰参数、不留下世界状态，返回空叠加时也不分配新数组。
  const quiet = Object.freeze({}), count = calls.length;
  emitSimStep(quiet, DT); emitSimDamage(quiet, victim, 1, result); emitSimHit(quiet, result); emitSimSpellOp(quiet, active, op, result);
  emitWorldEnter(quiet, result); emitWorldCamp(quiet, result); emitChunkLoad(quiet, '0,0', quiet, 0); emitChunkUnload(quiet, '0,0', quiet); emitBeaconLit(quiet, victim, result);
  assert.equal(selectSimEnemyTarget(quiet, enemy), null);
  assert.equal(resolveInteractPriority(quiet, defaultNearby), defaultNearby);
  assert.equal(collectMissionOverlays('T1', 'seed', quiet), collectMissionOverlays('T1', 'seed', quiet));
  assert.deepEqual(collectMissionOverlays('T1', 'seed', quiet), []);
  assert.deepEqual(quiet, {}); assert.equal(calls.length, count);
});

/** 在全钩子注册与清理之后重新核对原有二十一条基线，禁止重录期望值。 */
test('Wave 1.0b：零注册系统时全部 21 条 Trace 哈希与既有基线一致', () => {
  assert.deepEqual(listSimSystems(), []);
  assert.equal(baseline.records.length, 21);
  for (const skill of library) for (const [scenarioName, scenario] of scenarios) {
    const expected = baseline.records.find(record => record.skillId === skill.id && record.scenarioName === scenarioName);
    assert.ok(expected, skill.name + ' / ' + scenarioName);
    const report = trialAbility(skill, Math.max(skill.tier || 2, 2), scenario);
    const hash = createHash('sha256').update(stableJSON({ passed: report.passed, trace: report.trace, events: report.events, metrics: report.metrics })).digest('hex');
    assert.equal(hash, expected.hash, skill.name + ' / ' + scenarioName);
  }
});

// Wave 1.0c 只追加门禁；前两批测试与原始 Trace 夹具保持原样。
import { buildCasterContext, resolveCasterEntity, targetsFor, castAs, clearAbilityStatuses, lineClear } from '../world.mjs';

/** 装配真实施法者实体，默认站在玩家身旁并保持静止。 */
function seamCaster(w, kind, extra = {}, options = {}) {
  const entity = seamEntity(kind === 'anchor' ? 'beacon' : kind === 'nemesis' ? 'defector' : 'companion', kind, {
    x: w.player.x, y: w.player.y, z: w.player.z ?? 0, surfaceId: w.player.surfaceId ?? null,
    team: kind === 'nemesis' ? 'enemy' : 'hero', hp: kind === 'nemesis' ? 180 : 90,
    maxHp: kind === 'nemesis' ? 180 : 90, tier: 2, active: true, ...extra,
  });
  (kind === 'companion' ? w.companions : kind === 'anchor' ? w.props : w.enemies).push(entity);
  return buildCasterContext(kind, entity, options);
}

/** 将指定原语交给真实 QuickJS 施法入口，避免绕过执行器。 */
function seamOps(ops, id = 'shared') {
  return { ...spell('function step(view,event,memory){return {memory,ops:event.type==="cast"?' + JSON.stringify(ops) + ':[]};}'), id, manaCost: 60 };
}

/** 推进完整战斗流水线，包含弹体、领域、状态和敌方寻敌。 */
function advanceSeam(w, seconds) { for (let i = 0; i < Math.ceil(seconds / DT); i++) stepWorld(w, {}, DT); }

/** 只提取玩家创造技能的统计，非玩家施法必须保持这些值不变。 */
function seamScore(w) {
  return structuredClone(Object.fromEntries(['abilityCasts', 'createdHits', 'createdDamage', 'abilityDamage', 'usedSkills', 'statusDamageByTarget'].map(key => [key, w.stats[key]])));
}

test('Wave 1.0c：上下文默认值、覆盖项、JSON 引用和三阵营目标集合准确', () => {
  const w = seamArena();
  const hero = buildCasterContext('hero', w.player);
  assert.deepEqual(hero, { casterId: 'hero', kind: 'hero', team: 'hero', entityRef: { array: 'player', id: 'hero' }, abilityNs: null, tier: 2, range: 16, maxRadius: 6, areaScale: 1, shieldCap: 40, allowedOps: null, damageScale: 1, heroDamageCapPerCast: null, preventHardControl: false });
  const companion = seamCaster(w, 'companion', { bonuses: { areaScale: 1.25, shieldCapBonus: 7 } });
  const anchor = seamCaster(w, 'anchor');
  const nemesis = seamCaster(w, 'nemesis');
  assert.equal(companion.abilityNs, 'chip:companion');
  assert.equal(companion.areaScale, 1.25); assert.equal(companion.shieldCap, 47);
  assert.equal(anchor.abilityNs, 'protocol:anchor'); assert.equal(nemesis.abilityNs, 'nemesis:nemesis');
  assert.equal(nemesis.damageScale, .45); assert.equal(nemesis.heroDamageCapPerCast, 22); assert.equal(nemesis.preventHardControl, true);
  assert.deepEqual(nemesis.allowedOps, ['projectile', 'burst', 'beam', 'marker', 'field']);
  const custom = buildCasterContext('companion', w.companions[0], { casterId: 'custom', array: 'props', abilityNs: null, tier: 1, range: 5, maxRadius: 2, areaScale: .5, shieldCap: 9, allowedOps: ['end'], damageScale: 0, heroDamageCapPerCast: 4, preventHardControl: true, team: 'enemy' });
  assert.deepEqual(custom, { casterId: 'custom', kind: 'companion', team: 'enemy', entityRef: { array: 'props', id: 'companion' }, abilityNs: null, tier: 1, range: 5, maxRadius: 2, areaScale: .5, shieldCap: 9, allowedOps: ['end'], damageScale: 0, heroDamageCapPerCast: 4, preventHardControl: true });
  const low = buildCasterContext('companion', { id: 'low', tier: 1 });
  assert.equal(low.range, 8); assert.equal(low.maxRadius, 3);
  for (const ctx of [hero, companion, anchor, nemesis, custom, low]) assert.deepEqual(JSON.parse(JSON.stringify(ctx)), structuredClone(ctx));
  assert.equal(resolveCasterEntity(w), w.player);
  const restored = JSON.parse(JSON.stringify(w));
  for (const ctx of [hero, companion, anchor, nemesis]) {
    const entity = resolveCasterEntity(w, ctx), resolved = resolveCasterEntity(restored, ctx);
    assert.equal(resolved.id, entity.id); assert.notEqual(resolved, entity);
  }
  w.companions.push(null, seamEntity('companion', 'resting', { stasis: true }), seamEntity('companion', 'dead', { hp: 0 }));
  const decoy = seamEntity('decoy', 'ally-decoy', { until: 2 });
  w.props.push(decoy, seamEntity('decoy', 'enemy-decoy', { team: 'enemy', until: 2 }), seamEntity('decoy', 'expired', { until: 0 }), seamEntity('crate', 'crate'));
  assert.deepEqual(targetsFor(w), [...w.enemies, ...w.props]);
  assert.deepEqual(targetsFor(w, 'enemy'), [w.player, w.companions[0], decoy]);
  assert.deepEqual(targetsFor(w, 'environment'), [w.player, w.companions[0], ...w.enemies, ...w.props]);
});

test('Wave 1.0c：同伴与锚点按自身楼层、权限和生命观察并施法', () => {
  for (const kind of ['companion', 'anchor']) {
    const w = layeredRuntime([]);
    Object.assign(w.player, { x: 16, y: 16, z: 0, surfaceId: 'outpost:hall', tier: 1 });
    w.enemies = [seamEntity('rusher', 'terrace', { x: 23, y: 23, z: 4, surfaceId: 'outpost:terrace', hp: 200 })]; w.props = [];
    const ctx = seamCaster(w, kind, { x: 17, y: 23, z: 4, surfaceId: 'outpost:terrace', shield: 3 }, { shieldCap: 12 });
    const before = structuredClone(w.player);
    const active = castAs(w, ctx, seamOps([
      { type: 'shield', amount: 10, duration: 1 },
      { type: 'projectile', tag: 'upper', dx: 1, vx: 2, vy: 0, damage: 2, life: 1 },
      { type: 'marker', tag: 'upper', x: 23, y: 23, radius: .5, duration: 1 },
    ]), { x: 1, y: 0, targetId: 'terrace' }, { rethrow: true });
    const view = observation(w, active);
    assert.equal(view.tier, 2); assert.equal(view.hero.x, 17); assert.equal(view.hero.z, 4);
    assert.equal(view.hero.hp, 90); assert.equal(view.hero.shield, 12);
    assert.deepEqual(view.enemies.map(e => e.id), ['terrace']);
    assert.equal(w.projectiles[0].x, 18); assert.equal(w.projectiles[0].z, 4.6);
    assert.equal(w.effects.find(e => e.kind === 'marker').z, 4);
    assert.deepEqual(w.player, before);
    advanceSeam(w, 1.1); assert.equal(resolveCasterEntity(w, ctx).shield, 0);
    const denied = buildCasterContext(kind, resolveCasterEntity(w, ctx), { range: 2, maxRadius: 1, abilityNs: 'limited' });
    assert.throws(() => castAs(w, denied, seamOps([{ type: 'marker', tag: 'far', x: 23, y: 23, radius: .5 }]), {}, { rethrow: true }), /标记位置/);
    assert.throws(() => castAs(w, denied, seamOps([{ type: 'burst', x: 17, y: 23, radius: 2, damage: 1 }]), {}, { rethrow: true }), /作用半径/);
  }
  const w = seamArena(), ctx = seamCaster(w, 'nemesis', { x: 14 });
  w.companions.push(seamEntity('companion', 'ally', { x: 11, team: 'hero' }));
  w.props.push(seamEntity('crate', 'box'), seamEntity('decoy', 'totem', { until: 10 }));
  const active = castAs(w, ctx, seamOps([]), { x: -1, y: 0, targetId: 'hero' }, { rethrow: true });
  const view = observation(w, active);
  assert.deepEqual(view.enemies.map(e => e.id), ['hero', 'ally']);
  assert.deepEqual(view.objects.map(e => e.id), ['totem']);
  assert.equal(view.hero.x, 14); assert.equal(view.target.id, 'hero');
});

test('Wave 1.0c：同技能命名空间独立，换装与玩家施放不受非玩家程序阻塞', () => {
  const w = seamArena(); w.enemies = [seamEntity('rusher', 'victim', { hp: 1000 })];
  const candidate = seamOps([
    { type: 'burst', x: 12, y: 10, radius: .3, damage: 2 },
    { type: 'status', targetId: 'victim', key: 'shared', damage: 2, duration: 2 },
    { type: 'field', x: 12, y: 10, radius: .3, damage: 1, duration: 1 },
    { type: 'projectile', tag: 'held', dy: 1, vx: 0, vy: 0, damage: 1, life: 2 },
    { type: 'marker', tag: 'held', x: 12, y: 10, radius: .3, duration: 2 },
  ]);
  const skill = equip(w, candidate), companion = seamCaster(w, 'companion'), anchor = seamCaster(w, 'anchor', { y: 9 });
  const player = structuredClone(w.player), score = seamScore(w), journal = structuredClone(w.journal);
  for (const ctx of [companion, anchor]) castAs(w, ctx, skill, { x: 1, y: 0, targetId: 'victim' }, { rethrow: true });
  assert.deepEqual(w.player, player); assert.deepEqual(w.journal, journal); assert.deepEqual(seamScore(w), score);
  assert.deepEqual(w.enemies[0].statuses.map(s => s.abilityId), ['chip:companion:' + skill.id, 'protocol:anchor:' + skill.id]);
  assert.ok(w.projectiles.every(b => b.casterKind !== 'hero' && b.team === 'hero' && b.castId));
  advanceSeam(w, .25); assert.deepEqual(seamScore(w), score);
  assert.throws(() => castAs(w, companion, skill, {}, { rethrow: true }), /仍在维持/);
  assert.deepEqual(w.journal, journal);
  equip(w, candidate);
  assert.equal(w.active.length, 2); assert.equal(w.enemies[0].statuses.length, 2);
  cast(w, 'q', { x: 1, y: 0, targetId: 'victim' });
  assert.equal(w.active.length, 3); assert.equal(w.enemies[0].statuses.length, 3);
  assert.equal(w.stats.abilityCasts, 1); assert.equal(w.stats.createdDamage, 2);
  assert.deepEqual(w.stats.usedSkills, [skill.id]);
});

test('Wave 1.0c：删除技能同时清除命名空间实体、全部阵营状态并持久化', t => {
  const directory = mkdtempSync(join(tmpdir(), 'ashwood-caster-delete-'));
  const store = new WorldStore(join(directory, 'worlds.sqlite'));
  t.after(() => { if (store.db.isOpen) store.close(); rmSync(directory, { recursive: true, force: true }); });
  const game = new StreamingWorld(store, { startTier: 4 });
  const skill = game.recordSkill(seamOps([
    { type: 'status', targetId: 'victim', key: 'owned', damage: 1, duration: 3 },
    { type: 'projectile', tag: 'owned', dy: 1, vx: 0, vy: 0, damage: 1, life: 3 },
    { type: 'field', x: 18, y: 29, radius: .3, damage: 1, duration: 3 },
    { type: 'marker', tag: 'owned', x: 18, y: 29, radius: .3, duration: 3 },
    { type: 'decoy', x: 20, y: 29, duration: 3 },
  ]));
  game.recordSkill(seamOps([], 'keep')); game.equip(skill.id, 'q'); game.create('A', '多施法者删除', 'caster-delete');
  const w = game.runtime; w.props = []; w.enemies = [seamEntity('rusher', 'victim', { x: 18, y: 29, surfaceId: 'terrain', hp: 1000 })];
  const companion = seamCaster(w, 'companion'), anchor = seamCaster(w, 'anchor', { y: 28 });
  for (const ctx of [companion, anchor]) castAs(w, ctx, skill, { x: 1, y: 0, targetId: 'victim' }, { rethrow: true });
  cast(w, 'q', { x: 1, y: 0, targetId: 'victim' });
  for (const entity of [w.player, ...w.companions, ...w.enemies, ...w.props]) {
    (entity.statuses ??= []).push({ id: 'nested-' + entity.id, abilityId: 'protocol:station:v2:' + skill.id, key: 'nested', element: 'fire', dps: 1, until: 10 });
    entity.statuses.push({ id: 'kept-' + entity.id, abilityId: 'chip:ally:keep', key: 'keep', element: 'fire', dps: 1, until: 10 });
  }
  assert.equal(w.active.length, 3); assert.ok(w.props.some(p => p.kind === 'decoy'));
  game.deleteSkill(skill.id);
  for (const key of ['active', 'projectiles', 'fields', 'effects', 'props']) assert.equal(w[key].some(e => e.skillId === skill.id || e.abilityId === skill.id || String(e.abilityId || '').endsWith(':' + skill.id)), false, key);
  for (const entity of [w.player, ...w.companions, ...w.enemies, ...w.props]) assert.deepEqual(entity.statuses.map(s => s.abilityId), ['chip:ally:keep']);
  const restored = new StreamingWorld(store, { startTier: 4 });
  assert.equal(restored.library.some(s => s.id === skill.id), false);
  assert.equal(restored.runtime.active.length, 0);
  assert.equal(restored.runtime.companions[0].statuses[0].abilityId, 'chip:ally:keep');
});

test('Wave 1.0c：位移仅对玩家开放，显式原语清单允许 end 并可收紧玩家权限', () => {
  for (const kind of ['companion', 'anchor']) {
    const w = seamArena(), ctx = seamCaster(w, kind, {}, { allowedOps: ['shift'] });
    const before = structuredClone(resolveCasterEntity(w, ctx));
    assert.throws(() => castAs(w, ctx, seamOps([{ type: 'shift', x: 11, y: 10 }]), {}, { rethrow: true }), /仅玩家/);
    assert.deepEqual(resolveCasterEntity(w, ctx), before); assert.equal(w.player.x, 10);
    const end = { ...ctx, allowedOps: ['end'] };
    assert.equal(castAs(w, end, seamOps([{ type: 'end' }]), {}, { rethrow: true }).finished, true);
  }
  const w = seamArena(), hero = buildCasterContext('hero', w.player, { allowedOps: ['shield'] });
  assert.throws(() => castAs(w, hero, seamOps([{ type: 'shift', x: 11, y: 10 }]), {}, { rethrow: true }), /尚不支持/);
});

test('Wave 1.0c：非玩家初次、逐帧与碰撞失败完整回滚且只写有界扩展日志', t => {
  t.after(clearSimSystems);
  registerSimSystem({ id: 'caster-rollback', onSpellOp(w) { w.ext.draftTouched = true; if (w.companions[0]) w.companions[0].hp = 1; } });
  for (const kind of ['companion', 'anchor', 'nemesis']) {
    const w = seamArena(), ctx = seamCaster(w, kind), before = structuredClone(w);
    const bad = seamOps([
      { type: 'projectile', tag: 'discard', vx: 1, vy: 0, damage: 1, life: 1 },
      { type: 'burst', x: 12, y: 10, radius: 99, damage: 1 },
    ]);
    assert.equal(castAs(w, ctx, bad), null);
    const log = w.ext.casterLog;
    assert.equal(log.length, 1); assert.match(log[0].error, /作用半径/);
    assert.deepEqual(log[0], { time: 0, casterId: ctx.casterId, kind, abilityId: ctx.abilityNs + ':shared', error: log[0].error });
    assert.deepEqual(w, { ...before, ext: { ...before.ext, casterLog: log } });
    assert.throws(() => castAs(w, ctx, bad, {}, { rethrow: true }), /作用半径/);
    for (let i = 0; i < 65; i++) castAs(w, ctx, { id: 'bad-' + i, source: '' });
    assert.equal(w.ext.casterLog.length, 64);
    assert.equal(w.ext.casterLog[0].abilityId, ctx.abilityNs + ':bad-1');
    assert.equal(w.ext.casterLog.at(-1).abilityId, ctx.abilityNs + ':bad-64');
    assert.deepEqual(w.journal, before.journal);
  }
  clearSimSystems();
  for (const eventType of ['tick', 'impact']) {
    const w = seamArena(), ctx = seamCaster(w, 'companion');
    w.enemies = [seamEntity('rusher', 'target')];
    const journal = structuredClone(w.journal), score = seamScore(w);
    const candidate = { ...seamOps([]), source: `function step(view,event,memory){
      if(event.type==='cast')return {memory,ops:[{type:'projectile',tag:'trigger',dx:1.8,vx:1,vy:0,damage:1,life:1}]};
      if(event.type==='${eventType}')return {memory:{discard:true},ops:[{type:'shield',amount:8,duration:1},{type:'burst',x:12,y:10,radius:99,damage:1}]};
      return {memory,ops:[]};
    }` };
    castAs(w, ctx, candidate, {}, { rethrow: true }); advanceSeam(w, .1);
    assert.equal(resolveCasterEntity(w, ctx).shield ?? 0, 0);
    assert.equal(w.ext.casterLog.length, 1); assert.match(w.ext.casterLog[0].error, /作用半径/);
    assert.equal(w.active.length, 0); assert.deepEqual(w.journal, journal); assert.deepEqual(seamScore(w), score);
  }
  const absent = seamArena(), missing = buildCasterContext('companion', { id: 'missing' });
  assert.throws(() => castAs(absent, missing, seamOps([]), {}, { rethrow: true }), /不在场/);
  const dead = seamCaster(absent, 'companion', { hp: 0 });
  assert.throws(() => castAs(absent, dead, seamOps([]), {}, { rethrow: true }), /无法施法/);
  assert.throws(() => castAs(absent, { kind: 'unknown' }, seamOps([]), {}, { rethrow: true }), /类型无效/);
});

test('Wave 1.0c：图腾锚点归属隔离，旧玩家图腾兼容且短距离墙体真实阻挡', () => {
  const w = seamArena(); w.grid.width = 60;
  const ctx = seamCaster(w, 'companion', { x: 24, y: 10.5 });
  castAs(w, ctx, seamOps([{ type: 'decoy', x: 24.9, y: 10.5, duration: 8 }], 'totem'), {}, { rethrow: true });
  const decoy = w.props.find(e => e.kind === 'decoy');
  assert.equal(decoy.casterId, ctx.casterId); assert.equal(decoy.team, 'hero'); assert.equal(decoy.abilityId, 'chip:companion:totem');
  const burst = seamOps([{ type: 'burst', x: 24.9, y: 10.5, radius: .3, damage: 1 }]);
  Object.assign(w.player, { x: 3, y: 10.5 }); equip(w, burst);
  assert.throws(() => cast(w, 'q'), /作用中心/);
  Object.assign(resolveCasterEntity(w, ctx), { x: 3, y: 10.5 });
  assert.ok(castAs(w, ctx, burst, {}, { rethrow: true }));
  w.grid.walls = [[25, 10]];
  assert.equal(lineClear(w, decoy, { x: 25.2, y: 10.5, z: 0 }), false);
  const blocked = seamOps([{ type: 'burst', x: 25.2, y: 10.5, radius: .3, damage: 1 }], 'blocked');
  assert.throws(() => castAs(w, ctx, blocked, {}, { rethrow: true }), /作用中心/);
  w.grid.walls = [];
  assert.ok(castAs(w, ctx, blocked, {}, { rethrow: true }));
  // 老玩家图腾没有 casterId 仍可使用，旧敌方图腾不得冒充玩家。
  const legacy = seamArena(); legacy.grid.width = 60; legacy.player.x = 3;
  legacy.props = [seamEntity('decoy', 'legacy', { x: 25, until: 10 })];
  equip(legacy, seamOps([{ type: 'burst', x: 25, y: 10, radius: .3, damage: 1 }]));
  assert.doesNotThrow(() => cast(legacy, 'q'));
  legacy.player.cooldowns.q = 0; legacy.active = []; legacy.props[0].team = 'enemy';
  assert.throws(() => cast(legacy, 'q'), /作用中心/);
});

test('Wave 1.0c：宿敌缩放与连锁只攻击玩家阵营，冰冻、缠绕和强推均被豁免', () => {
  for (const element of ['fire', 'ice', 'plant', 'wind', 'space', 'lightning']) {
    const w = seamArena(), ctx = seamCaster(w, 'nemesis', { x: 14 });
    w.companions.push(seamEntity('companion', 'ally', { x: 11, team: 'hero', stunUntil: 0 }));
    w.enemies.push(seamEntity('rusher', 'enemy-ally', { x: 10.1 }));
    w.props.push(seamEntity('crate', 'box', { x: 10.1 }), seamEntity('barrel', 'barrel', { x: 10.2 }), seamEntity('decoy', 'enemy-decoy', { x: 10.1, team: 'enemy', until: 10 }));
    const score = seamScore(w);
    castAs(w, ctx, seamOps([{ type: 'burst', x: 10, y: 10, radius: .3, damage: 10, impulse: -3, element }]), {}, { rethrow: true });
    assert.equal(w.player.hp, 95.5, element);
    assert.deepEqual([w.player.x, w.player.y], [10, 10], element);
    for (const key of ['chillUntil', 'freezeUntil', 'rootUntil', 'stunUntil']) assert.equal(w.player[key] ?? 0, 0, element + '/' + key);
    assert.equal(w.enemies.find(e => e.id === 'enemy-ally').hp, 50, element);
    assert.ok(w.props.every(e => e.hp === 50), element);
    assert.ok(Math.abs(w.companions[0].hp - (element === 'lightning' ? 48.65 : 50)) < 1e-9, '连锁缩放只能结算一次');
    assert.deepEqual(seamScore(w), score);
    const effect = w.effects.find(e => e.kind === 'burst');
    assert.equal(effect.team, 'enemy'); assert.equal(effect.casterKind, 'nemesis'); assert.equal(effect.damageScale, .45);
  }
  const w = seamArena(), ctx = seamCaster(w, 'nemesis', { x: 14 });
  for (const op of [{ type: 'shift', x: 15, y: 10 }, { type: 'push', targetId: 'hero', dx: 1, dy: 0, force: 3 }, { type: 'shield', amount: 1, duration: 1 }, { type: 'status', targetId: 'hero', key: 'root', damage: 1, duration: 1 }]) {
    assert.throws(() => castAs(w, ctx, seamOps([op]), {}, { rethrow: true }), /尚不支持/);
  }
  const explicit = { ...ctx, allowedOps: [...ctx.allowedOps, 'status', 'push'] };
  castAs(w, explicit, seamOps([
    { type: 'status', targetId: 'hero', key: 'ice', damage: 5, duration: 8, element: 'ice' },
    { type: 'status', targetId: 'hero', key: 'plant', damage: 5, duration: 8, element: 'plant' },
    { type: 'push', targetId: 'hero', dx: 1, dy: 0, force: 3 },
  ]), {}, { rethrow: true });
  advanceSeam(w, 8.1);
  assert.ok(Math.abs(w.stats.damageTaken - 22) < 1e-9);
  assert.ok(Math.abs(w.player.hp - 78) < 1e-9); assert.equal(w.player.x, 10); assert.equal(w.player.statuses.length, 0);
  for (const key of ['chillUntil', 'freezeUntil', 'rootUntil', 'stunUntil']) assert.equal(w.player[key] ?? 0, 0);
  assert.equal(w.stats.createdDamage, 0); assert.equal(w.stats.statusDamageByTarget, undefined);
});

test('Wave 1.0c：同次宿敌施法的即时、延迟弹体与领域合计封顶 22，JSON 恢复不重置额度', t => {
  t.after(clearSimSystems);
  registerSimSystem({ id: 'cap-damage', onDamage(w, target, amount, source) { if (target === w.player && source.castId) (w.ext.actualDamage ??= []).push(amount); } });
  const w = seamArena(), ctx = seamCaster(w, 'nemesis', { x: 14 }), score = seamScore(w);
  const candidate = { ...seamOps([
    { type: 'burst', x: 10, y: 10, radius: .6, damage: 18, impulse: -3, element: 'ice' },
    { type: 'field', x: 10.4, y: 10, radius: 1, damage: 5, duration: 4, pull: 4, element: 'plant' },
    { type: 'projectile', tag: 'late', vx: -2, vy: 0, damage: 14, life: 4, element: 'ice' },
  ]), duration: .1 };
  const active = castAs(w, ctx, candidate, { x: -1, y: 0, targetId: 'hero' }, { rethrow: true });
  assert.equal(w.player.hp, 91.9); assert.equal(w.ext.heroDamageByCast[active.id], 8.1);
  for (const entity of [...w.projectiles, ...w.fields]) {
    assert.equal(entity.castId, active.id); assert.equal(entity.team, 'enemy'); assert.equal(entity.casterKind, 'nemesis');
    assert.equal(entity.damageScale, .45); assert.equal(entity.heroDamageCapPerCast, 22); assert.equal(entity.preventHardControl, true);
  }
  advanceSeam(w, .5); const restored = JSON.parse(JSON.stringify(w));
  advanceSeam(w, 3.4); advanceSeam(restored, 3.4);
  assert.equal(JSON.stringify(w), JSON.stringify(restored));
  assert.ok(w.events.some(e => e.type === 'impact' && e.targetId === 'hero' && e.time > candidate.duration));
  assert.equal(w.active.length, 0); assert.ok(w.fields.length > 0, '程序结束后领域继续结算');
  assert.ok(Math.abs(w.stats.damageTaken - 22) < 1e-9); assert.ok(Math.abs(w.player.hp - 78) < 1e-9);
  assert.equal(w.ext.heroDamageByCast[active.id], 22);
  const calls = w.ext.actualDamage.length, lastHit = w.player.lastHitAt, nextId = w.nextId;
  advanceSeam(w, .3);
  assert.equal(w.ext.actualDamage.length, calls); assert.equal(w.player.lastHitAt, lastHit); assert.equal(w.nextId, nextId);
  assert.deepEqual([w.player.x, w.player.y], [10, 10]); assert.deepEqual(seamScore(w), score);
  for (const key of ['chillUntil', 'freezeUntil', 'rootUntil', 'stunUntil']) assert.equal(w.player[key] ?? 0, 0);
});

test('Wave 1.0c：trialAbility 支持 companion / anchor / nemesis 试演装配，敌方 6m 优先友军且爆炸桶波及友军', t => {
  t.after(clearSimSystems);
  const opEvents = [];
  registerSimSystem({ id: 'seam-op-probe', onSpellOp(_w, _a, op, res) { opEvents.push({ type: op.type, res }); } });

  const boltSkill = { ...spell('function step(v,e,m){return {memory:m,ops:e.type==="cast"?[{type:"projectile",tag:"probe",vx:(v.aim?.x??1)*10,vy:(v.aim?.y??0)*10,damage:10,life:1.5,element:"ice"},{type:"end"}]:[]};}'), id: 'shared-probe', manaCost: 60 };
  for (const kind of ['companion', 'anchor']) {
    const rep = trialAbility(boltSkill, 2, {
      scene: 'outpost', hero: { x: 16, y: 16, z: 0 }, target: { x: 20, y: 16, z: 0 }, aim: { x: 1, y: 0 },
      enemies: [{ id: 'target', x: 20, y: 16, z: 0, hp: 100 }], duration: 1.5, restoreAt: 0.4
    }, { casterKind: kind });
    assert.equal(rep.passed, true, kind + ': ' + JSON.stringify(rep.errors));
    assert.equal(rep.metrics.damageByTarget.target, 10, kind);
    assert.equal(rep.metrics.heroDamageTaken, 0, kind);
    assert.equal(rep.metrics.manaSpent, 0, kind);
  }
  const failCompanion = trialAbility(seamOps([{ type: 'shift', x: 18, y: 16 }]), 2, { scene: 'outpost', hero: { x: 16, y: 16, z: 0 }, enemies: [] }, { casterKind: 'companion' });
  assert.equal(failCompanion.passed, false);
  assert.match(failCompanion.errors[0], /仅玩家/);

  const nemesisReport = trialAbility(boltSkill, 2, {
    scene: 'outpost', hero: { x: 16, y: 16, z: 0, hp: 100 }, target: { x: 20, y: 16, z: 0 }, aim: { x: 1, y: 0 },
    enemies: [{ id: 'bystander', x: 18, y: 16, z: 0, hp: 100 }], duration: 1.5
  }, { casterKind: 'nemesis' });
  assert.equal(nemesisReport.passed, true, JSON.stringify(nemesisReport.errors));
  assert.equal(nemesisReport.metrics.heroDamageTaken, 4.5);
  assert.equal(nemesisReport.metrics.damageByTarget.bystander, 0);
  assert.ok(opEvents.some(e => e.type === 'projectile' && e.res.applied === true));
  assert.ok(opEvents.some(e => e.type === 'end' && e.res.applied === true));

  // 敌人 6m 内主动瞄准最近可见存活同伴（休整跳过），且易燃桶爆炸正确波及同伴不掉落补给。
  const w = seamArena();
  const ranger = seamEntity('ranger', 'scout', { x: 12, y: 10, stunUntil: 0, cooldown: 0 });
  const restingAlly = seamEntity('companion', 'resting', { x: 11, y: 12, team: 'hero', hp: 90, stasis: true });
  const activeAlly = seamEntity('companion', 'active-ally', { x: 12, y: 14, team: 'hero', hp: 50, maxHp: 90 });
  const barrel = seamEntity('barrel', 'boom', { x: 12.6, y: 14, hp: 1, maxHp: 9 });
  w.enemies = [ranger];
  w.companions = [restingAlly, activeAlly];
  w.props = [barrel];
  stepWorld(w, {}, DT);
  assert.equal(ranger.attackX, 0);
  assert.equal(ranger.attackY, 1);
  advanceSeam(w, 0.25);
  assert.equal(barrel.hp, 1);
  w.enemies = [];
  w.fields = [{ id: 'pop', x: 12.6, y: 14, z: 0, radius: .4, dps: 40, start: w.time, lastTick: w.time, until: w.time + .2, team: 'hero' }];
  const hpBeforeBoom = activeAlly.hp;
  advanceSeam(w, 0.1);
  assert.equal(barrel.hp, 0);
  assert.ok(activeAlly.hp < hpBeforeBoom, '易燃桶爆炸与火焰场必须同时波及在场友军');
});

test('Wave 1.0c 全部改动后零注册状态下 21 条 Trace 基线哈希依旧严格一致', () => {
  clearSimSystems();
  for (const skill of library) for (const [scenarioName, scenario] of scenarios) {
    const expected = baseline.records.find(r => r.skillId === skill.id && r.scenarioName === scenarioName);
    const report = trialAbility(skill, Math.max(skill.tier || 2, 2), scenario);
    const hash = createHash('sha256').update(stableJSON({ passed: report.passed, trace: report.trace, events: report.events, metrics: report.metrics })).digest('hex');
    assert.equal(hash, expected.hash, skill.name + ' / ' + scenarioName);
  }
});

import * as seamSpace from '../src/space.mjs';
import { outpostBlueprint, placeStructure } from '../src/structures.mjs';
import { advanceMovement, MovementPrediction } from '../src/movement.mjs';

/** 保留分桶前的包围盒求交算法，参考查询不调用实际空间查询实现。 */
function seamFullBoxHit(a, b, rect, z1, z2, r) {
  let lo = 0, hi = 1;
  for (const [v, d, min, max] of [[a.x, b.x - a.x, rect[0] - r, rect[2] + r], [a.y, b.y - a.y, rect[1] - r, rect[3] + r], [a.z, b.z - a.z, z1 - r, z2 + r]]) {
    if (Math.abs(d) < 1e-9) { if (v < min || v > max) return null; continue; }
    let t1 = (min - v) / d, t2 = (max - v) / d;
    if (t1 > t2) [t1, t2] = [t2, t1];
    lo = Math.max(lo, t1); hi = Math.min(hi, t2);
    if (lo > hi) return null;
  }
  return lo;
}

/** 用原有全表扫描顺序和精确运算构造独立参考，不进行任何分桶筛选。 */
function seamFullScan(space) {
  const surfaces = space.structures.flatMap(s => s.surfaces || []), walls = space.structures.flatMap(s => s.walls || []);
  const holes = space.structures.flatMap(s => s.terrainHoles || []);
  const inside = (p, rect) => p.x >= rect[0] && p.x <= rect[2] && p.y >= rect[1] && p.y <= rect[3];
  const heightAt = (s, x, y) => s.zEnd === undefined ? s.z : s.z + (s.zEnd - s.z) * (y - s.rect[1]) / (s.rect[3] - s.rect[1]);
  return {
    surfaceAt(x, y, id) { return surfaces.find(s => s.id === id && inside({ x, y }, s.rect) && !s.holes.some(h => inside({ x, y }, h))); },
    supports(x, y) {
      const p = { x, y }, all = surfaces.filter(s => s.walkable && inside(p, s.rect) && !s.holes.some(h => inside(p, h))).map(s => ({ ...s, height: heightAt(s, x, y) }));
      const groundCovered = surfaces.some(s => s.walkable && s.z === 0 && s.zEnd === undefined && inside(p, s.rect));
      if (!groundCovered && !holes.some(h => inside(p, h))) all.push({ id: 'terrain', label: '前哨野外', layer: 'ground', z: 0, height: 0, walkable: true });
      return all;
    },
    bodyBlocked(p, r = .3, height = 1.35) {
      const z = p.z ?? 0;
      if (walls.some(w => z + height > w.z1 + .025 && z < w.z2 - .025 && p.x + r > w.rect[0] && p.x - r < w.rect[2] && p.y + r > w.rect[1] && p.y - r < w.rect[3])) return true;
      return surfaces.filter(s => s.zEnd !== undefined).some(s => {
        if (p.surfaceId === s.id || !(p.x + r > s.rect[0] && p.x - r < s.rect[2] && p.y + r > s.rect[1] && p.y - r < s.rect[3])) return false;
        if (Math.abs(p.x - s.rect[0]) < r || Math.abs(p.x - s.rect[2]) < r) return false;
        const y1 = Math.max(s.rect[1], Math.min(s.rect[3], p.y - r)), y2 = Math.max(s.rect[1], Math.min(s.rect[3], p.y + r));
        const sz = Math.min(heightAt(s, p.x, y1), heightAt(s, p.x, y2));
        return sz > z + .48 && z + height > sz - .12;
      });
    },
    trace(a, b, r = 0, { ignoreWalls = false } = {}) {
      let nearest = null;
      const add = (t, kind, surfaceId = null) => {
        if (t === null || t < 0 || t < 1e-6 && r === 0 || t > 1) return;
        if (!nearest || t < nearest.t) nearest = { t, kind, surfaceId, x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t, z: a.z + (b.z - a.z) * t };
      };
      if (!ignoreWalls) for (const w of walls) if (w.kind !== 'rail') add(seamFullBoxHit(a, b, w.rect, w.z1, w.z2, r), 'wall');
      for (const s of surfaces) {
        const slope = s.zEnd === undefined ? 0 : (s.zEnd - s.z) / (s.rect[3] - s.rect[1]);
        const delta = b.z - a.z - slope * (b.y - a.y);
        if (Math.abs(delta) < 1e-9) continue;
        const t = (heightAt(s, a.x, a.y) - a.z) / delta;
        if (Math.abs(t) < 1e-6 && delta > 0) continue;
        const p = { x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t };
        if (inside(p, s.rect) && !s.holes.some(h => inside(p, h))) add(t, 'surface', s.id);
      }
      if (a.z * b.z <= 0 && a.z !== b.z) {
        const t = -a.z / (b.z - a.z), p = { x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t };
        if (!(Math.abs(t) < 1e-6 && b.z > a.z) && !holes.some(h => inside(p, h))) add(t, 'surface', 'terrain');
      }
      return nearest;
    },
  };
}

/** 在前哨四周放置四座密集遗迹，覆盖正负区块、重叠楼板、斜坡、栏杆和洞口。 */
function seamDenseSpace() {
  const structures = [placeStructure(outpostBlueprint())];
  for (const [n, [ox, oy]] of [[-96, -64], [64, -64], [-96, 64], [64, 64]].entries()) {
    const ruin = { id: `dense-${n}`, surfaces: [], walls: [], terrainHoles: [], links: [] };
    for (let i = 0; i < 48; i++) {
      const x = ox + i % 8 * 4, y = oy + Math.floor(i / 8) * 4, z = [-4, 0, 2, 4, 8][i % 5];
      const hole = [x + 1, y + 1, x + 2, y + 2];
      ruin.surfaces.push({ id: `${ruin.id}:floor-${i}`, label: '门禁遗迹楼板', layer: i % 9 === 0 ? 'stairs' : 'ground', rect: [x, y, x + 4, y + 4], z, ...(i % 9 === 0 ? { zEnd: z + 4 } : {}), walkable: i % 7 !== 0, holes: [hole] });
      ruin.walls.push({ id: `${ruin.id}:wall-${i}`, rect: [x + 3.8, y, x + 4.2, y + 3.5], z1: z, z2: z + 3.95, kind: i % 11 === 0 ? 'rail' : 'wall' });
      ruin.terrainHoles.push(hole);
    }
    // 跨多格的表面先写入，检查候选去重和重叠面顺序不会随格子遍历改变。
    ruin.surfaces.unshift({ id: `${ruin.id}:bridge`, label: '门禁跨格桥面', layer: 'upper', rect: [ox, oy, ox + 32, oy + 24], z: 4, holes: [[ox + 8, oy + 8, ox + 20, oy + 16]], walkable: true });
    structures.push(ruin);
  }
  return { structures };
}

test('Wave 1.0d：多遗迹分桶与朴素全表查询在随机射线、半径、格边界和跨层点位上精确一致', () => {
  const space = seamDenseSpace(), reference = seamFullScan(space);
  const all = space.structures.flatMap(s => s.surfaces);
  for (const key of ['surfaces', 'walls', 'terrainHoles']) assert.ok(space.structures.flatMap(s => s[key]).length >= 150, key);
  let seed = 0x10d2026;
  const random = () => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed / 4294967296; };
  const results = new Set();
  for (let i = 0; i < 360; i++) {
    const structure = space.structures[i % space.structures.length], f = structure.surfaces[Math.floor(random() * structure.surfaces.length)];
    const x = f.rect[0] + random() * (f.rect[2] - f.rect[0]), y = f.rect[1] + random() * (f.rect[3] - f.rect[1]);
    let a = { x, y, z: f.z + 3 + random() }, b = { x: x + random() * 8 - 4, y: y + random() * 8 - 4, z: f.z - 3 };
    if (i % 6 === 0) {
      const wall = structure.walls[Math.floor(random() * structure.walls.length)], wy = wall.rect[1] + random() * (wall.rect[3] - wall.rect[1]);
      a = { x: wall.rect[0] - .6, y: wy, z: wall.z1 + 1.2 }; b = { x: wall.rect[2] + .6, y: wy, z: a.z };
    } else if (i % 6 === 1) {
      a = { x: x - 48, y: y - 32, z: 12 }; b = { x: x + 48, y: y + 32, z: -8 };
    } else if (i % 6 === 2) {
      const hole = structure.terrainHoles[Math.floor(random() * structure.terrainHoles.length)];
      a = { x: (hole[0] + hole[2]) / 2, y: (hole[1] + hole[3]) / 2, z: 10 }; b = { ...a, z: -8 };
    } else if (i % 6 === 3) {
      a = { x: 15 + random() * 2, y: 22, z: .8 + random() }; b = { ...a, y: 18 };
    } else if (i % 6 === 4) {
      a = { x: Math.floor(x / 4) * 4, y: Math.floor(y / 4) * 4, z: 8 }; b = { x: a.x + 4, y: a.y + 4, z: -4 };
    }
    for (const r of [0, .3]) for (const ignoreWalls of [false, true]) {
      const expected = reference.trace(a, b, r, { ignoreWalls });
      assert.deepEqual(seamSpace.trace(space, a, b, r, { ignoreWalls }), expected, `射线 ${i}，半径 ${r}，忽略墙体 ${ignoreWalls}`);
      results.add(expected?.kind || 'clear');
    }
    for (const p of [a, { x, y, z: f.z + random() * 2, surfaceId: i % 2 ? f.id : 'terrain' }]) {
      assert.deepEqual(seamSpace.supports(space, p.x, p.y), reference.supports(p.x, p.y), `支撑点 ${i}`);
      assert.deepEqual(seamSpace.surfaceAt(space, p.x, p.y, f.id), reference.surfaceAt(p.x, p.y, f.id), `指定表面 ${i}`);
      for (const r of [0, .3, .7]) for (const height of [.6, 1.35, 3]) assert.equal(seamSpace.bodyBlocked(space, p, r, height), reference.bodyBlocked(p, r, height), `实体碰撞 ${i}`);
      assert.equal(seamSpace.skyVisible(space, p), !reference.trace({ x: p.x, y: p.y, z: p.z + .08 }, { x: p.x, y: p.y, z: 40 }), `天空 ${i}`);
    }
  }
  assert.deepEqual(results, new Set(['wall', 'surface', 'clear']));
  // 每个表面都检查四角与洞口边界，包含负整数格以及零宽水平投影。
  for (const f of all) for (const rect of [f.rect, ...f.holes]) for (const [x, y] of [[rect[0], rect[1]], [rect[0], rect[3]], [rect[2], rect[1]], [rect[2], rect[3]]]) {
    assert.deepEqual(seamSpace.surfaceAt(space, x, y, f.id), reference.surfaceAt(x, y, f.id));
    assert.deepEqual(seamSpace.supports(space, x, y), reference.supports(x, y));
    const a = { x, y, z: 12 }, b = { x, y, z: -8 };
    assert.deepEqual(seamSpace.trace(space, a, b, .3), reference.trace(a, b, .3));
  }
});

test('Wave 1.0d：短射线裁剪远处几何，超过十六格的射线完整回退全表', () => {
  const space = seamDenseSpace();
  let reads = 0;
  for (const structure of space.structures.slice(1)) for (const item of [...structure.surfaces, ...structure.walls]) {
    const rect = item.rect;
    Object.defineProperty(item, 'rect', { enumerable: true, get() { reads++; return rect; } });
  }
  seamSpace.surfaces(space);
  const reference = seamFullScan(space), a = { x: .5, y: .5, z: 12 };
  for (const [b, fullScan] of [[{ x: 15.5, y: 15.5, z: -8 }, false], [{ x: 16.5, y: 15.5, z: -8 }, true], [{ x: 240, y: -240, z: -8 }, true]]) {
    reads = 0;
    const actual = seamSpace.trace(space, a, b, .3), indexedReads = reads;
    reads = 0;
    assert.deepEqual(actual, reference.trace(a, b, .3));
    assert.ok(reads > 150, '参考查询必须实际遍历远处几何');
    assert.equal(indexedReads, fullScan ? reads : 0, '短射线不访问远处几何，长射线完整访问');
  }
});

test('Wave 1.0d：半径跨格、等距优先级、穿门和长射线地形洞口均不漏检', () => {
  const space = { structures: [{
    surfaces: [
      { id: 'first', rect: [4, -4, 12, 4], z: 2, holes: [], walkable: true },
      { id: 'second', rect: [0, -4, 8, 4], z: 2, holes: [], walkable: true },
    ],
    walls: [{ rect: [4, 0, 4.2, 4], z1: 0, z2: 3, kind: 'wall' }],
    terrainHoles: [[-4, -4, 0, 0]],
  }] };
  const reference = seamFullScan(space), edge = { x: 3.8, y: 2, z: 0 };
  assert.equal(seamSpace.bodyBlocked(space, edge, .3), true, '中心在相邻桶，半径仍会碰墙');
  assert.equal(seamSpace.bodyBlocked(space, edge, .1), false);
  const radiusRay = seamSpace.trace(space, { ...edge, z: 1 }, { ...edge, y: 3, z: 1 }, .3);
  assert.equal(radiusRay.kind, 'wall');
  assert.equal(seamSpace.trace(space, { x: 1, y: -2, z: 4 }, { x: 11, y: -2, z: 0 }).surfaceId, 'first', '相同交点按全表顺序取首个表面');
  assert.deepEqual(seamSpace.supports(space, 5, -2).map(s => s.id), ['first', 'second', 'terrain']);
  const a = { x: -42, y: -2, z: 4 }, b = { x: 38, y: -2, z: -4 };
  assert.equal(seamSpace.trace(space, a, b), null, '长射线与地面交于洞口');
  assert.deepEqual(seamSpace.trace(space, { ...a, y: -5 }, { ...b, y: -5 }), reference.trace({ ...a, y: -5 }, { ...b, y: -5 }));
  assert.equal(seamSpace.trace(space, { ...a, y: -5 }, { ...b, y: -5 }).surfaceId, 'terrain');
  const outpost = { structures: [placeStructure(outpostBlueprint())] };
  assert.equal(seamSpace.trace(outpost, { x: 16, y: 22, z: 1 }, { x: 16, y: 18, z: 1 }), null, '正门仍畅通');
  const upperA = { x: 13, y: 22, z: 1 }, upperB = { x: 13, y: 18, z: 5 };
  assert.deepEqual(seamSpace.trace(outpost, upperA, upperB, .3, { ignoreWalls: true }), seamFullScan(outpost).trace(upperA, upperB, .3, { ignoreWalls: true }));
  assert.equal(seamSpace.trace(outpost, upperA, upperB, .3, { ignoreWalls: true }).kind, 'surface', '忽略墙体仍须阻挡楼板');
});

test('Wave 1.0d：原地增删后四类缓存立即失效，缺省数组及结构引用替换正常工作', () => {
  const structure = { surfaces: [], walls: [], terrainHoles: [] }, space = { structures: [structure, {}] };
  const shared = { structures: space.structures }, p = { x: 2, y: 2, z: 0 };
  assert.deepEqual(seamSpace.supports(space, p.x, p.y).map(s => s.id), ['terrain']);
  assert.equal(seamSpace.bodyBlocked(space, p), false);
  structure.surfaces.push({ id: 'floor', rect: [0, 0, 4, 4], z: 0, holes: [[1, 1, 3, 3]], walkable: true });
  structure.surfaces.push({ id: 'roof', rect: [0, 0, 4, 4], z: 4, holes: [], walkable: false });
  structure.walls.push({ rect: [3.9, 0, 4.1, 4], z1: 0, z2: 3 });
  structure.terrainHoles.push([8, 8, 12, 12]);
  seamSpace.invalidateGeometry(shared);
  assert.deepEqual(seamSpace.supports(space, 2, 2), [], '平地覆盖按矩形判定，即使表面自身有洞');
  assert.deepEqual(seamSpace.supports(space, 10, 10), [], '地形洞口禁止生成默认地面');
  assert.equal(seamSpace.surfaceAt(space, .5, .5, 'floor').id, 'floor');
  assert.equal(seamSpace.bodyBlocked(space, { x: 3.8, y: 2, z: 0 }), true);
  assert.equal(seamSpace.skyVisible(space, p), false);
  assert.equal(seamSpace.trace(space, { x: 10, y: 10, z: 1 }, { x: 10, y: 10, z: -1 }), null);
  assert.equal(seamSpace.trace(space, { x: -30, y: 10, z: 1 }, { x: 50, y: 10, z: -1 }), null);
  for (const key of ['surfaces', 'walls', 'terrainHoles']) structure[key].length = 0;
  seamSpace.invalidateGeometry(space);
  for (const point of [p, { x: 10, y: 10, z: 0 }]) {
    assert.deepEqual(seamSpace.supports(shared, point.x, point.y).map(s => s.id), ['terrain']);
    assert.equal(seamSpace.bodyBlocked(shared, point), false);
    assert.equal(seamSpace.skyVisible(shared, point), true);
    assert.equal(seamSpace.trace(shared, { ...point, z: 1 }, { ...point, z: -1 }).surfaceId, 'terrain');
  }
  assert.equal(seamSpace.surfaceAt(shared, .5, .5, 'floor'), undefined);
  space.structures = [{ surfaces: [{ id: 'new', rect: [-4, -4, 4, 4], z: 0, holes: [], walkable: true }] }];
  assert.deepEqual(seamSpace.supports(space, 2, 2).map(s => s.id), ['new']);
  assert.equal(seamSpace.bodyBlocked(space, p), false);
  assert.equal(seamSpace.trace(space, { ...p, z: 1 }, { ...p, z: -1 }).surfaceId, 'new');
  assert.deepEqual(seamSpace.navigation(space, { ...p, surfaceId: 'new' }, { x: 3, y: 2, z: 0, surfaceId: 'terrain' }), { x: 1, y: 0 });
});

test('Wave 1.0d：无楼梯表面引用的升降连接不会干扰门口与楼梯寻路', () => {
  const structure = placeStructure(outpostBlueprint()), plain = { structures: [structuredClone(structure)] };
  structure.links.unshift(
    { kind: 'lift', from: 'outpost:hall', to: 'outpost:upper', start: { x: 23, y: 18, z: 0 }, end: { x: 23, y: 18, z: 4 } },
    { kind: 'lift', from: 'terrain', to: 'outpost:hall', landing: { x: 16, y: 18, surfaceId: 'outpost:hall' } },
  );
  const space = { structures: [structure, {}] };
  for (const [start, target] of [
    [{ x: 16, y: 22, z: 0, surfaceId: 'terrain' }, { x: 16, y: 18, z: 0, surfaceId: 'outpost:hall' }],
    [{ x: 8.5, y: 18, z: 0, surfaceId: 'outpost:hall' }, { x: 8.5, y: 3, z: 4, surfaceId: 'outpost:upper' }],
  ]) {
    const actor = { ...start };
    for (let i = 0; i < 400 && Math.hypot(actor.x - target.x, actor.y - target.y) > .15; i++) {
      const direction = seamSpace.navigation(space, actor, target);
      assert.deepEqual(direction, seamSpace.navigation(plain, actor, target), '升降连接不得改变常规路径');
      assert.ok(Math.hypot(direction.x, direction.y) > .9, '门口与楼梯存在有效通路');
      seamSpace.moveOnSurfaces(space, actor, direction.x * .1, direction.y * .1);
    }
    assert.ok(Math.hypot(actor.x - target.x, actor.y - target.y) <= .15, '必须实际到达目标');
    assert.ok(Math.abs(actor.z - target.z) < 1e-12);
    assert.equal(actor.surfaceId, target.surfaceId);
  }
});

/** 创建隔离的权威快照，避免预测回放修改用于比较的服务端状态。 */
function seamMovementSnapshot(space, player, session, ack = 0) {
  return { world: structuredClone(player), space, movement: { epoch: 'wave-1.0d', session, ack }, entities: [], time: 0 };
}

test('Wave 1.0d：升降期间权威移动、逐帧预测与未确认重放完全冻结，落地后恢复', () => {
  const space = { structures: [] }, session = 'lift-session';
  const player = { x: 40, y: 40, z: 0, surfaceId: 'terrain', zone: { moveSpeedScale: 1.35 } };
  const prediction = new MovementPrediction(session), input = { x: 1, y: -1, sprint: true };
  prediction.reconcile(seamMovementSnapshot(space, player, session));
  prediction.advance(input, .07);
  assert.ok(prediction.pending.length > 0, '先保留真实的未确认移动输入');
  player.lift = { fromZ: 0, toZ: 4 };
  const frozen = structuredClone(player);
  advanceMovement(space, player, input, .1, [], { speedScale: 2 });
  assert.deepEqual(player, frozen);
  prediction.reconcile(seamMovementSnapshot(space, player, session));
  assert.deepEqual(prediction.position, frozen, '已有输入在升降快照上重放时也冻结');
  for (const dt of [.016, .033, .12]) {
    prediction.advance(input, dt);
    assert.deepEqual(prediction.position, frozen, '升降期间每一帧都不得偏移');
    prediction.reconcile(seamMovementSnapshot(space, player, session));
    assert.deepEqual(prediction.position, frozen, '未确认队列重放不得偏移');
  }
  const ack = prediction.sequence;
  delete player.lift;
  prediction.reconcile(seamMovementSnapshot(space, player, session, ack));
  prediction.advance(input, .04);
  advanceMovement(space, player, input, .04);
  assert.ok(player.x > frozen.x && player.y < frozen.y, '落地后重新接受输入');
  assert.equal(prediction.position.x, player.x);
  assert.equal(prediction.position.y, player.y);
  player.fall = { fromZ: 4, toZ: 0 };
  const falling = structuredClone(player);
  advanceMovement(space, player, input, .04);
  assert.deepEqual(player, falling, '原有下落守卫继续生效');
  assert.doesNotThrow(() => advanceMovement(null, player, input, .04));
});

test('Wave 1.0d：移速按显式选项、区域、常驻加成依次取值，非法倍率退回原速', () => {
  const space = { structures: [] };
  const cases = [
    [{}, undefined, 1],
    [{ bonuses: { moveSpeedScale: 1.2 } }, undefined, 1.2],
    [{ zone: { moveSpeedScale: 1.35 }, bonuses: { moveSpeedScale: .8 } }, undefined, 1.35],
    [{ zone: { moveSpeedScale: null }, bonuses: { moveSpeedScale: 1.2 } }, undefined, 1.2],
    [{ zone: { moveSpeedScale: 1.35 } }, { speedScale: 2 }, 2],
    [{ zone: { moveSpeedScale: 1.35 } }, { speedScale: null }, 1.35],
  ];
  for (const invalid of [0, -1, NaN, Infinity, -Infinity, '1.35']) {
    cases.push([{ zone: { moveSpeedScale: invalid }, bonuses: { moveSpeedScale: 2 } }, undefined, 1]);
    cases.push([{ zone: { moveSpeedScale: 1.35 } }, { speedScale: invalid }, 1]);
    cases.push([{ bonuses: { moveSpeedScale: invalid } }, undefined, 1]);
  }
  for (const [modifiers, options, scale] of cases) for (const sprint of [false, true]) {
    const player = { x: 0, y: 0, z: 0, surfaceId: 'terrain', ...modifiers };
    advanceMovement(space, player, { x: 1, sprint }, .04, [], options);
    assert.ok(Math.abs(player.x - (sprint ? 11.5 : 7.5) * scale * .04) < 1e-12, `倍率 ${scale}，冲刺 ${sprint}`);
    assert.equal(player.y, 0);
  }
});

test('Wave 1.0d：区域倍率 1.35 的逐帧预测与延迟确认重放和服务端精确一致', () => {
  const space = { structures: [] }, session = 'scaled-session';
  for (const modifiers of [{}, { zone: { moveSpeedScale: 1.35 }, bonuses: { moveSpeedScale: .8 } }, { bonuses: { moveSpeedScale: 1.2 } }]) {
    const player = { x: -40, y: -40, z: 0, surfaceId: 'terrain', ...modifiers };
    const prediction = new MovementPrediction(session), snapshots = [seamMovementSnapshot(space, player, session)];
    prediction.reconcile(structuredClone(snapshots[0]));
    let ack = 0;
    for (let frame = 0; frame < 90; frame++) {
      const dt = [.016, .033, .07, .011, .05][frame % 5], input = { x: frame % 3 ? 1 : -.4, y: frame % 2 ? .6 : -1, sprint: frame % 4 === 0 };
      const before = { x: player.x, y: player.y };
      prediction.advance(input, dt);
      for (const command of prediction.pending.filter(command => command.seq > ack)) {
        advanceMovement(space, player, command, command.dt);
        ack = command.seq;
      }
      const scale = modifiers.zone?.moveSpeedScale ?? modifiers.bonuses?.moveSpeedScale ?? 1;
      const distance = (input.sprint ? 11.5 : 7.5) * scale * dt / Math.max(1, Math.hypot(input.x, input.y));
      assert.ok(Math.abs(player.x - before.x - input.x * distance) < 1e-12, '服务端按实际倍率保留完整输入时长');
      assert.ok(Math.abs(player.y - before.y - input.y * distance) < 1e-12);
      assert.ok(Math.abs(prediction.position.x - player.x) < 1e-12, `第 ${frame} 帧横向预测`);
      assert.ok(Math.abs(prediction.position.y - player.y) < 1e-12, `第 ${frame} 帧纵向预测`);
      snapshots.push(seamMovementSnapshot(space, player, session, ack));
      prediction.reconcile(structuredClone(snapshots[Math.max(0, snapshots.length - 3)]));
      assert.ok(Math.abs(prediction.position.x - player.x) < 1e-12, `第 ${frame} 帧横向重放`);
      assert.ok(Math.abs(prediction.position.y - player.y) < 1e-12, `第 ${frame} 帧纵向重放`);
    }
    prediction.reconcile(seamMovementSnapshot(space, player, session, ack));
    assert.equal(prediction.pending.length, 0);
  }
});

test('Wave 1.0e：Snapshot Schema v3 文档、夹具与实体注册表及移动守卫联动合规', () => {
  const doc = readFileSync(new URL('../docs/ARCHITECTURE.md', import.meta.url), 'utf8');
  assert.ok(doc.length > 0);
  const snap = JSON.parse(readFileSync(new URL('../fixtures/snapshot-v3.json', import.meta.url), 'utf8'));
  assert.equal(snap.schemaVersion, 3);
  assert.deepEqual(JSON.parse(JSON.stringify(snap)), snap, '快照夹具必须纯 JSON 无损往返');

  // 校对全部 z 段映射到合法 layer，并核对 lift 链接具备落点坐标。
  const allowedLayers = new Map([[-4, 'basement'], [0, 'ground'], [2, 'mid'], [4, 'upper']]);
  for (const s of snap.space.structures.flatMap(st => st.surfaces)) {
    assert.equal(allowedLayers.get(s.z), s.layer, s.id);
  }
  const liftLink = snap.space.structures.flatMap(st => st.links).find(l => l.kind === 'lift');
  assert.ok(liftLink?.landing?.surfaceId && Number.isFinite(liftLink.landing.x) && Number.isFinite(liftLink.landing.y));

  // 所有出现的实体类型必须在统一 ENTITY_KINDS 注册表登记。
  for (const entity of [...snap.combat.companions, ...snap.combat.enemies, ...snap.combat.props]) {
    assert.ok(entityMeta(entity.kind), `未登记的实体类型: ${entity.kind}`);
  }
  assert.deepEqual(snap.combat.effects.map(e => e.kind).sort(), ['refract-beam', 'telegraph']);
  assert.equal(typeof snap.profile.chips.companion, 'string');
  assert.ok(Array.isArray(snap.profile.codex) && snap.profile.codex.includes('defector'));
  assert.equal(snap.combat.companions[0].state, 'stasis');
  assert.ok(Number.isFinite(snap.combat.companions[0].stasisUntil));

  // Snapshot v3 中的 world.lift 与 world.zone 驱动前端 MovementPrediction 同步冻结与加速。
  const pred = new MovementPrediction(snap.movement.session);
  pred.reconcile(snap);
  const frozenX = pred.position.x;
  pred.advance({ x: 1, y: 0 }, 0.05);
  assert.equal(pred.position.x, frozenX, 'Snapshot v3 world.lift 生效期间客户端必须冻结预测');
  const unlockedSnap = structuredClone(snap);
  unlockedSnap.world.lift = null;
  unlockedSnap.movement.ack = pred.sequence;
  pred.reconcile(unlockedSnap);
  pred.advance({ x: 1, y: 0 }, 0.04);
  assert.ok(Math.abs(pred.position.x - (frozenX + 7.5 * 1.25 * 0.04)) < 1e-12, 'Snapshot v3 world.zone.moveSpeedScale 驱动预测增速');
});

test('Wave 1.0 全部五个小批完成后 21 条 Trace 基线哈希依旧 100% 一致', () => {
  clearSimSystems();
  for (const skill of library) for (const [scenarioName, scenario] of scenarios) {
    const expected = baseline.records.find(r => r.skillId === skill.id && r.scenarioName === scenarioName);
    const report = trialAbility(skill, Math.max(skill.tier || 2, 2), scenario);
    const hash = createHash('sha256').update(stableJSON({ passed: report.passed, trace: report.trace, events: report.events, metrics: report.metrics })).digest('hex');
    assert.equal(hash, expected.hash, skill.name + ' / ' + scenarioName);
  }
});
