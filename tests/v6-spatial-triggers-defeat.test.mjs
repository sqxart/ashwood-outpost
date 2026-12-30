import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  resolveRestRefactorPill,
  buildDefeatSummary,
} from '../public/hud-layout.mjs';
import { clearSimSystems, listSimSystems } from '../src/sim-hooks.mjs';
import { registerWorldSystems } from '../src/world.mjs';
import { LOCAL_ACTIONS } from '../public/local-sim-transport.mjs';
import { startTestServer, stopTestChild } from './verify-process.mjs';

const root = join(import.meta.dirname, '..');

function baseWorldState(overrides = {}) {
  return {
    location: 'world',
    world: { id: 'A', x: 10, y: 10, z: 0, paused: false, ...(overrides.world || {}) },
    profile: { tier: 2, sparkAwakened: true, ...(overrides.profile || {}) },
    mission: overrides.mission ?? null,
    combat: {
      defeated: false,
      enemies: [],
      props: [],
      telemetry: { run: { taken: { total: 0, melee: 0, projectile: 0, environment: 0, shieldBlocked: 0, topThreats: [] } } },
      ...(overrides.combat || {}),
    },
  };
}

test('Raid 清房胶囊与深渊每 3 层修整 / 每 5 层首领后间歇及增幅弹窗避让', () => {
  const raidUncleared = baseWorldState({
    mission: { id: 'R', gauntlet: true, roomIndex: 0, rooms: [{ cleared: false }] },
  });
  assert.equal(resolveRestRefactorPill(raidUncleared), null);

  const raidCleared = baseWorldState({
    mission: { id: 'R', gauntlet: true, roomIndex: 1, rooms: [{ cleared: true }, { cleared: true }] },
  });
  assert.equal(resolveRestRefactorPill(raidCleared)?.kind, 'raid-clear');

  const raidWorkshopOpen = resolveRestRefactorPill(raidCleared, { workshopOpen: true });
  assert.equal(raidWorkshopOpen, null);

  const abyssNormalFloor2 = baseWorldState({
    mission: { id: 'ABYSS', abyss: true, floor: 2, rooms: [{ cleared: true, rest: false, boss: false }] },
  });
  assert.equal(resolveRestRefactorPill(abyssNormalFloor2), null);

  const abyssRestFloor3 = baseWorldState({
    mission: { id: 'ABYSS', abyss: true, floor: 3, rooms: [{ cleared: true, rest: true, boss: false }] },
  });
  assert.equal(resolveRestRefactorPill(abyssRestFloor3)?.kind, 'abyss-rest');

  const abyssBoonOpen = baseWorldState({
    mission: { id: 'ABYSS', abyss: true, floor: 5, pendingBoonChoice: ['boon-a'], rooms: [{ cleared: true, rest: false, boss: true }] },
  });
  assert.equal(resolveRestRefactorPill(abyssBoonOpen), null);

  const abyssBossFloor5 = baseWorldState({
    mission: { id: 'ABYSS', abyss: true, floor: 5, pendingBoonChoice: null, rooms: [{ cleared: true, rest: false, boss: true }] },
  });
  assert.equal(resolveRestRefactorPill(abyssBossFloor5)?.kind, 'abyss-boss');

  const abyssTier0 = baseWorldState({
    profile: { tier: 0, sparkAwakened: true },
    mission: { id: 'ABYSS', abyss: true, floor: 3, rooms: [{ cleared: true, rest: true, boss: false }] },
  });
  assert.equal(resolveRestRefactorPill(abyssTier0), null);
});

test('全模式阵亡摘要 buildDefeatSummary 与重开入参映射', () => {
  const taken = {
    total: 140,
    melee: 60,
    projectile: 70,
    environment: 10,
    shieldBlocked: 25,
    topThreats: [
      { name: '裂隙射手', damage: 70, pct: 50 },
      { name: '灰林重盾兵', damage: 60, pct: 42.9 },
      { name: '孢雾', damage: 10, pct: 7.1 },
    ],
  };
  const trialDefeat = buildDefeatSummary(baseWorldState({
    mission: { id: 'T3', kind: 'trial' },
    combat: { defeated: true, telemetry: { run: { taken } } },
  }));
  assert.deepEqual(trialDefeat.retryPayload, { id: 'T3' });
  assert.equal(trialDefeat.topThreats.length, 2);
  assert.equal(trialDefeat.totalTaken, 140);

  const raidDefeat = buildDefeatSummary(baseWorldState({
    mission: { id: 'R', gauntlet: true },
    combat: { defeated: true },
  }));
  assert.deepEqual(raidDefeat.retryPayload, { id: 'R' });

  const abyssDefeat = buildDefeatSummary(baseWorldState({
    mission: { id: 'ABYSS', abyss: true },
    combat: { defeated: true },
  }));
  assert.deepEqual(abyssDefeat.retryPayload, { id: 'ABYSS' });

  const worldDefeat = buildDefeatSummary(baseWorldState({
    world: { id: 'B' },
    combat: { defeated: true },
  }));
  assert.deepEqual(worldDefeat.retryPayload, { id: 'B' });

  assert.equal(buildDefeatSummary(baseWorldState({ combat: { defeated: false } })), null);
});

test('overload-forge 已从肉鸽事件池下线且旧存档残留会被自动清空', async () => {
  const { ROGUE_EVENT_KINDS, rollRogueEvent, ensurePendingEvent } = await import('../src/rogue-events.mjs');
  assert.equal(ROGUE_EVENT_KINDS.includes('overload-forge'), false);
  assert.equal(rollRogueEvent('demo', 'r1', 'anvil'), null);
  const m = { seed: 'demo', pendingEvent: { id: 'old', kind: 'overload-forge', roomKey: 'r1' }, resolvedEvents: [] };
  assert.equal(ensurePendingEvent(m, { layoutId: 'r1', eventKind: 'anvil' }), null);
  assert.equal(m.pendingEvent, null);
});

test('Wave 3 架构锁与 Toy 共享模块登记校验', t => {
  const prevCount = listSimSystems().length;
  clearSimSystems();
  registerWorldSystems();
  assert.equal(listSimSystems().length, 10);
  if (prevCount === 0) t.after(() => clearSimSystems());
  assert.ok(LOCAL_ACTIONS.has('spell-refactor') && LOCAL_ACTIONS.has('prune-lineage'), 'LOCAL_ACTIONS 必须包含 spell-refactor 与 prune-lineage');
  const buildToy = readFileSync(join(root, 'scripts/build-toy.mjs'), 'utf8');
  assert.match(buildToy, /'combat-telemetry'/);
  assert.match(buildToy, /'spell-refactor'/);
  const app = readFileSync(join(root, 'public/app.mjs'), 'utf8');
  assert.doesNotMatch(app, /interactionRefactorBtn/);
  assert.match(app, /combatRestRefactorPill/);
  assert.match(app, /defeatSettlementCard/);
  assert.match(app, /查看实战数据/);
  assert.match(app, /重构再战/);
});

test('HTTP /api/spell-refactor 与 /api/prune-lineage 返回完整结果不被 campActions 吞掉', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ashwood-v6-http-'));
  let server;
  try {
    server = await startTestServer(dir, { ASHWOOD_START_TIER: '4' });
    const stateRes = await fetch(server.base + '/api/state');
    assert.equal(stateRes.status, 200);
    const st = await stateRes.json();
    const baseId = st.library[0].id;
    await fetch(server.base + '/api/equip', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: baseId, slot: 'q' }),
    });
    const refRes = await fetch(server.base + '/api/spell-refactor', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ baseId, operatorId: 'homing' }),
    });
    assert.equal(refRes.status, 200);
    const refBody = await refRes.json();
    assert.equal(refBody.ok, true);
    assert.ok(refBody.entry?.id && refBody.entry.id !== baseId, '应返回新一代 entry.id');
    assert.deepEqual(refBody.replacedSlots, ['q']);

    const ref2Res = await fetch(server.base + '/api/spell-refactor', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ baseId: refBody.entry.id, operatorId: 'efficiency' }),
    });
    assert.equal(ref2Res.status, 200);
    const ref2Body = await ref2Res.json();
    assert.ok(ref2Body.entry?.id && ref2Body.entry.id !== refBody.entry.id);
    assert.deepEqual(ref2Body.replacedSlots, ['q']);

    const pruneRes = await fetch(server.base + '/api/prune-lineage', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ rootId: baseId }),
    });
    assert.equal(pruneRes.status, 200);
    const pruneBody = await pruneRes.json();
    assert.equal(pruneBody.ok, true);
    assert.equal(pruneBody.count, 2);
    assert.ok(Array.isArray(pruneBody.removedIds) && pruneBody.removedIds.includes(baseId));
  } finally {
    try { await stopTestChild(server?.child); } finally { rmSync(dir, { recursive: true, force: true }); }
  }
});
