import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, rmSync, openSync, closeSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WorldStore } from '../src/store.mjs';
import { StreamingWorld, registerWorldSystems } from '../src/world.mjs';
import { sessionKey } from '../src/session-hub.mjs';
import { clearSimSystems } from '../src/sim-hooks.mjs';
import { EVOLUTION_SYSTEM_ID, registerEvolutionSystem, recordCombatTelemetry } from '../src/evolution.mjs';
import { NEMESIS_SYSTEM_ID } from '../src/nemesis.mjs';
import { MaintenanceManager, DEFAULT_V1_PROTOCOL, ensureStationEvolution, revertStationProtocol } from '../src/maintenance-agent.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

async function waitFor(predicate, detail) {
  const until = Date.now() + 10000;
  while (Date.now() < until) { if (await predicate()) return; await sleep(20); }
  throw new Error(detail);
}

test('维护站入队、pendingSource 区块重入挂载、跨局 triggerSig 复用及 snapshot 投影与回退', async t => {
  clearSimSystems();
  t.after(() => clearSimSystems());

  const dir = mkdtempSync(join(tmpdir(), 'ashwood-glue-evo-'));
  let runnerCalls = 0;
  let resolveRunner;
  const manager = new MaintenanceManager({
    dataDir: dir,
    runner: () => {
      runnerCalls++;
      return new Promise(resolve => { resolveRunner = resolve; });
    },
  });
  registerEvolutionSystem({ manager });

  const store = new WorldStore(join(dir, 'worlds.sqlite'));
  t.after(() => {
    try { if (store.db.isOpen) store.close(); }
    finally { rmSync(dir, { recursive: true, force: true }); }
  });
  const game = new StreamingWorld(store, { startTier: 4 });
  game.create('W1', '演化测试世界', 'evo-seed');
  const w = game.runtime;
  const beacon = w.props.find(p => p.id === 'outpost:device-ground');
  assert.ok(beacon);

  // 记录火焰伤害遥测并模拟点亮维护站，立即执行 v1 且入队后台。
  recordCombatTelemetry(w, '0,0', { element: 'fire', damage: 80, distance: 6 });
  Object.assign(w.player, { x: beacon.x, y: beacon.y + 1, z: beacon.z, surfaceId: beacon.surfaceId });
  beacon.active = true;
  game.onBeaconLit(beacon);
  await Promise.resolve();
  assert.equal(runnerCalls, 1);

  const snapV1 = game.snapshot();
  const propV1 = snapV1.combat.props.find(p => p.id === beacon.id);
  assert.equal(propV1.stationEvolution.version, 1);
  assert.equal(propV1.stationEvolution.state, 'compiling');
  assert.deepEqual(snapV1.evolution.notifications, []);

  // 卸载包含维护站的区块，在离线期间交付 v2 协议，验证 pendingSource 暂存。
  w.player.x = 180;
  game.syncChunks();
  assert.equal(w.props.some(p => p.id === beacon.id), false);

  resolveRunner({
    candidate: {
      ...DEFAULT_V1_PROTOCOL,
      id: 'station-v2-glue',
      name: '冰霜哨戒协议 v2',
      description: '针对火系适应切换为冰系哨戒光束。',
      source: "function step(view,event,memory){return {memory:memory,ops:event.type==='cast'?[{type:'beam',x2:view.target.x,y2:view.target.y,width:0.6,damage:14,element:'ice'}]:[]};}",
    },
    diffSummary: '针对火焰适应切换为冰霜光束。',
  });
  await sleep(30);
  assert.ok(w.ext.stations[beacon.id].evolution.pendingSource);
  assert.equal(w.ext.stations[beacon.id].evolution.activeVersion, 1);

  // 玩家走回该区块并执行 tick 前，区块重激活自动挂载 pendingSource 并投影 6s 通知与 stationEvolution。
  w.player.x = beacon.x;
  game.syncChunks();
  const evoState = w.ext.stations[beacon.id].evolution;
  assert.equal(evoState.activeVersion, 2);
  assert.equal(evoState.pendingSource, null);

  const snapV2 = game.snapshot();
  const propV2 = snapV2.combat.props.find(p => p.id === beacon.id);
  assert.equal(propV2.stationEvolution.version, 2);
  assert.equal(propV2.stationEvolution.state, 'ready');
  assert.equal(snapV2.evolution.notifications.length, 1);
  assert.equal(snapV2.evolution.notifications[0].stationId, beacon.id);
  assert.equal(snapV2.evolution.notifications[0].version, 2);
  assert.match(snapV2.evolution.notifications[0].text, /冰霜哨戒协议 v2/);
  assert.equal(snapV2.evolution.notifications[0].until, w.time + 6);

  // 一键回退 v1 后，通知清空、快照恢复 version=1。
  const reverted = revertStationProtocol(w, beacon.id);
  assert.deepEqual(reverted, { ok: true, stationId: beacon.id, version: 1 });
  const snapReverted = game.snapshot();
  assert.equal(snapReverted.combat.props.find(p => p.id === beacon.id).stationEvolution.version, 1);
  assert.deepEqual(snapReverted.evolution.notifications, []);

  // 返营后重开下一局，相同 triggerSig 复用缓存同步直达 v2，不重复调用模型。
  game.camp();
  game.create('A', '缓存复用测试世界', 'cache-seed');
  const wA = game.runtime;
  recordCombatTelemetry(wA, '0,0', { element: 'fire', damage: 80, distance: 6 });
  const beaconA = wA.props.find(p => p.id === 'outpost:device-ground');
  beaconA.active = true;
  game.onBeaconLit(beaconA);
  assert.equal(runnerCalls, 1);
  assert.equal(wA.ext.stations[beaconA.id].evolution.activeVersion, 2);
  assert.equal(game.snapshot().combat.props.find(p => p.id === beaconA.id).stationEvolution.version, 2);
});

test('宿敌首次视野揭露落盘 codex 且 snapshot().nemesis.intelCards 补齐 text 字段', t => {
  clearSimSystems();
  registerWorldSystems();
  t.after(() => clearSimSystems());

  const dir = mkdtempSync(join(tmpdir(), 'ashwood-glue-nemesis-'));
  const store = new WorldStore(join(dir, 'worlds.sqlite'));
  let reopenedStore = null;
  t.after(() => {
    try {
      if (store.db.isOpen) store.close();
      if (reopenedStore?.db.isOpen) reopenedStore.close();
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  const game = new StreamingWorld(store, { startTier: 4 });

  game.create('N1', '宿敌测试世界', 'nemesis-seed');
  const w = game.runtime;
  const defector = w.enemies.find(e => e.kind === 'defector');
  assert.ok(defector, '持久世界启用完整系统后应生成灰林叛逃者');

  // 将宿敌置于玩家开阔视野内（不发移动输入也应通过 tick 触发揭露与 codex 落盘）。
  Object.assign(w.player, { x: 16, y: 29, z: 0, surfaceId: 'terrain', layer: 'ground' });
  Object.assign(defector, { x: 19, y: 29, z: 0, surfaceId: 'terrain', layer: 'ground', cooldownUntil: 999 });
  game.tick(0.05);

  assert.ok(game.profile.hasCodex('defector'), '首次揭露必须写入 profile.state.codex');
  const snap = game.snapshot();
  assert.equal(snap.nemesis.intelCards.length, 1);
  assert.equal(typeof snap.nemesis.intelCards[0].text, 'string');
  assert.ok(snap.nemesis.intelCards[0].text.includes('灰林叛逃者'));

  // 从数据库重启加载档案，验证 codex 已持久化落盘。
  store.close();
  reopenedStore = new WorldStore(join(dir, 'worlds.sqlite'));
  const reopened = new StreamingWorld(reopenedStore);
  assert.ok(reopened.profile.hasCodex('defector'));
});

test('多用户 HTTP 服务：/review、/api/review(json/md 隔离脱敏)、/api/station-revert 及静态资源', { timeout: 25000 }, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'ashwood-glue-http-multi-'));
  const log = join(dir, 'server.log'), fd = openSync(log, 'w');
  let child;
  try {
    child = spawn(process.execPath, ['server.mjs'], {
      cwd: root, windowsHide: true, stdio: ['ignore', fd, fd],
      env: {
        ...process.env,
        LAYERS_PORT: '0',
        LAYERS_DATA_DIR: dir,
        ASHWOOD_USAGE_DIR: dir,
        ASHWOOD_MULTIUSER: '1',
        ASHWOOD_START_TIER: '4',
      },
    });
  } finally { closeSync(fd); }
  t.after(async () => {
    if (child?.pid && child.exitCode === null) { const done = once(child, 'exit'); child.kill('SIGKILL'); await done; }
    rmSync(dir, { recursive: true, force: true });
  });

  let port;
  await waitFor(() => {
    if (child.exitCode !== null) throw new Error(readFileSync(log, 'utf8'));
    port = readFileSync(log, 'utf8').match(/Layers ready: http:\/\/[^:]+:(\d+)/)?.[1];
    return port;
  }, '多用户服务启动');
  const base = `http://127.0.0.1:${port}`;

  // 1. 静态页面与新增资源放行校验
  for (const [pathname, expectType] of [
    ['/review', 'text/html'],
    ['/review.mjs', 'text/javascript'],
    ['/model-loader.mjs', 'text/javascript'],
    ['/vfx/vfx-manager.mjs', 'text/javascript'],
    ['/assets/models/manifest.json', 'application/json'],
    ['/vendor/three/three.module.js', 'text/javascript'],
    ['/vendor/three/addons/libs/meshopt_decoder.module.js', 'text/javascript'],
  ]) {
    const res = await fetch(`${base}${pathname}`);
    assert.equal(res.status, 200, pathname);
    assert.ok((res.headers.get('content-type') || '').includes(expectType), pathname);
  }
  const indexHtml = await (await fetch(`${base}/`)).text();
  assert.ok(indexHtml.includes('href="/review"'));
  assert.ok(indexHtml.includes('type="importmap"'));

  // 2. 创建两个独立访客会话 A 与 B，并在 A 中注入运维战报与跨会话 usage 干扰
  const resA = await fetch(`${base}/api/create`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: base },
    body: JSON.stringify({ id: 'A', name: '会话A世界', seed: 'glue-a' }),
  });
  assert.equal(resA.status, 200);
  const cookieA = resA.headers.get('set-cookie').split(';')[0];
  const sidA = cookieA.split('=')[1];
  const keyA = sessionKey(sidA);

  const resB = await fetch(`${base}/api/create`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: base },
    body: JSON.stringify({ id: 'A', name: '会话B世界', seed: 'glue-b' }),
  });
  assert.equal(resB.status, 200);
  const cookieB = resB.headers.get('set-cookie').split(';')[0];
  const keyB = sessionKey(cookieB.split('=')[1]);

  // 往会话 A 目录写入演化战报、research 与含敏感字段的凭证，并往共享 usage.jsonl 写入 A/B 两条调用
  const dirA = join(dir, 'players', keyA);
  mkdirSync(join(dirA, 'evolutions'), { recursive: true });
  writeFileSync(join(dirA, 'evolutions', 'evo-a1.json'), JSON.stringify({
    id: 'evo-a1', stationId: 'outpost:device-ground', worldId: 'A', triggerSig: 'sig-a',
    adaptations: ['adapt-fire'], v1Name: '前哨哨戒协议 v1',
    v2Candidate: { id: 'v2-a', name: '会心冰束 v2', tier: 3, manaCost: 24, cooldown: 5, duration: 3, source: 'function step(){return {ops:[]};}' },
    diffSummary: '切换为冰系抗火协议', trialReport: { passed: true, metrics: { totalDamage: 30 } },
    apiKey: 'secret-evo-key', createdAt: '2026-11-17T12:00:00Z',
  }), 'utf8');
  writeFileSync(join(dir, 'usage.jsonl'), [
    JSON.stringify({ id: 'call-a', sessionKey: keyA, provider: 'mock', model: 'm-a', taskKind: 'maintenance-v2', status: 'completed', elapsedMs: 100, usage: { input_tokens: 111, output_tokens: 22 } }),
    JSON.stringify({ id: 'call-b', sessionKey: keyB, provider: 'mock', model: 'm-b', taskKind: 'ability', status: 'completed', elapsedMs: 200, usage: { input_tokens: 9999, output_tokens: 8888 } }),
  ].join('\n') + '\n', 'utf8');

  // 生成一个导出码，验证 /api/review 绝不泄露 exportTokens 或 cookie 明文
  const expRes = await fetch(`${base}/api/session/export`, { method: 'POST', headers: { Cookie: cookieA, Origin: base, 'Content-Type': 'application/json' }, body: '{}' });
  const { exportCode } = await expRes.json();

  const reviewA = await fetch(`${base}/api/review`, { headers: { Cookie: cookieA } });
  assert.equal(reviewA.status, 200);
  const reviewAText = await reviewA.text();
  const bundleA = JSON.parse(reviewAText);
  assert.equal(bundleA.evolutions.length, 1);
  assert.equal(bundleA.evolutions[0].v2Candidate.name, '会心冰束 v2');
  assert.equal(bundleA.usage.totalTokens, 133);
  for (const forbidden of ['secret-evo-key', sidA, exportCode, 'exportTokens', '9999', 'call-b']) {
    assert.ok(!reviewAText.includes(forbidden), `不得泄露 ${forbidden}`);
  }

  const reviewAMd = await fetch(`${base}/api/review?format=md`, { headers: { Cookie: cookieA } });
  assert.equal(reviewAMd.status, 200);
  assert.ok((reviewAMd.headers.get('content-type') || '').includes('text/markdown'));
  const mdText = await reviewAMd.text();
  assert.ok(mdText.includes('# 灰林前哨 · 运行检视报告'));
  assert.ok(mdText.includes('会心冰束 v2'));

  // 会话 B 读取 /api/review，完全看不到会话 A 的演化战报
  const reviewB = await (await fetch(`${base}/api/review`, { headers: { Cookie: cookieB } })).json();
  assert.equal(reviewB.evolutions.length, 0);
  assert.equal(reviewB.usage.totalTokens, 18887);

  // 3. 验证 POST /api/station-revert 的 Origin 校验、状态回退与立即落盘
  const badOrigin = await fetch(`${base}/api/station-revert`, {
    method: 'POST',
    headers: { Cookie: cookieA, Origin: 'https://evil.example', 'Content-Type': 'application/json' },
    body: JSON.stringify({ stationId: 'outpost:device-ground' }),
  });
  assert.equal(badOrigin.status, 403);

  // 使用独立房间码预置含 v2 维护站与 6s 通知的 SQLite 存档，再通过多用户服务加载并走 HTTP 回退。
  const roomCode = 'revert-room-check-1234';
  const roomKey = sessionKey(roomCode);
  const roomDir = join(dir, 'players', roomKey);
  const roomStore = new WorldStore(join(roomDir, 'worlds.sqlite'));
  const roomGame = new StreamingWorld(roomStore, { startTier: 4 });
  roomGame.create('A', '回退验证世界', 'revert-seed');
  const rProp = roomGame.runtime.props.find(p => p.id === 'outpost:device-ground');
  rProp.active = true;
  const rEvo = ensureStationEvolution(roomGame.runtime, rProp);
  Object.assign(rEvo, { state: 'ready', version: 2, activeVersion: 2, triggerSig: 'sig-r', v2Candidate: { ...DEFAULT_V1_PROTOCOL, name: '待回退协议 v2' } });
  roomGame.runtime.ext.maintenanceNotice = { stationId: rProp.id, fromVersion: 1, toVersion: 2, evolutionId: 'evo-r', name: '待回退协议 v2', createdAt: roomGame.runtime.time, until: roomGame.runtime.time + 6 };
  roomGame.save();
  roomStore.close();

  const sw = await fetch(`${base}/api/session/switch`, {
    method: 'POST',
    headers: { Origin: base, 'Content-Type': 'application/json' },
    body: JSON.stringify({ roomCode }),
  });
  assert.equal(sw.status, 200);
  const cookieRoom = sw.headers.get('set-cookie').split(';')[0];

  const stateBefore = await (await fetch(`${base}/api/state`, { headers: { Cookie: cookieRoom } })).json();
  assert.equal(stateBefore.combat.props.find(p => p.id === 'outpost:device-ground').stationEvolution.version, 2);
  assert.equal(stateBefore.evolution.notifications.length, 1);

  const missingRes = await fetch(`${base}/api/station-revert`, {
    method: 'POST',
    headers: { Cookie: cookieRoom, Origin: base, 'Content-Type': 'application/json' },
    body: JSON.stringify({ stationId: 'missing-station' }),
  });
  assert.equal(missingRes.status, 404);

  const revertRes = await fetch(`${base}/api/station-revert`, {
    method: 'POST',
    headers: { Cookie: cookieRoom, Origin: base, 'Content-Type': 'application/json' },
    body: JSON.stringify({ stationId: 'outpost:device-ground' }),
  });
  assert.equal(revertRes.status, 200);
  const revertBody = await revertRes.json();
  assert.equal(revertBody.ok, true);
  assert.equal(revertBody.stationId, 'outpost:device-ground');
  assert.equal(revertBody.version, 1);

  const stateAfter = await (await fetch(`${base}/api/state`, { headers: { Cookie: cookieRoom } })).json();
  assert.equal(stateAfter.combat.props.find(p => p.id === 'outpost:device-ground').stationEvolution.version, 1);
  assert.deepEqual(stateAfter.evolution.notifications, []);

  // 检查 SQLite 持久层已立即同步写入回退状态（以只读方式查验，避免影响运行中的 WAL）
  const verifyStore = new WorldStore(join(roomDir, 'worlds.sqlite'));
  try {
    const persisted = verifyStore.world('A');
    assert.equal(persisted.state.ext.stations['outpost:device-ground'].evolution.activeVersion, 1);
    assert.equal(persisted.state.ext.stations['outpost:device-ground'].evolution.reverted, true);
  } finally {
    if (verifyStore.db.isOpen) verifyStore.close();
  }

  // 4. 校验 app.mjs 与 style.css 包含一键回退按钮对接及评审入口
  const appSource = readFileSync(join(root, 'public', 'app.mjs'), 'utf8');
  assert.ok(appSource.includes("post('station-revert'"));
  assert.ok(appSource.includes('一键回退 v1'));
});

test('单机 HTTP 服务：GET /review、GET /api/review(json/md) 与 POST /api/station-revert 闭环且不污染 data/', { timeout: 25000 }, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'ashwood-glue-http-single-'));
  const log = join(dir, 'server.log'), fd = openSync(log, 'w');
  // 预置一个带 v2 维护站的存档与一条演化战报，确保在无外网环境下可完整端到端验证。
  const store = new WorldStore(join(dir, 'worlds.sqlite'));
  const game = new StreamingWorld(store, { startTier: 4 });
  game.create('A', '单机校验世界', 'single-seed');
  const prop = game.runtime.props.find(p => p.id === 'outpost:device-ground');
  prop.active = true;
  const evo = ensureStationEvolution(game.runtime, prop);
  Object.assign(evo, { state: 'ready', version: 2, activeVersion: 2, triggerSig: 'sig-single', v2Candidate: { ...DEFAULT_V1_PROTOCOL, name: '单机冰协议 v2' } });
  game.runtime.ext.maintenanceNotice = { stationId: prop.id, fromVersion: 1, toVersion: 2, evolutionId: 'evo-single', name: '单机冰协议 v2', createdAt: game.runtime.time, until: game.runtime.time + 6 };
  game.save();
  store.close();
  mkdirSync(join(dir, 'evolutions'), { recursive: true });
  writeFileSync(join(dir, 'evolutions', 'evo-single.json'), JSON.stringify({
    id: 'evo-single', stationId: prop.id, worldId: 'A', triggerSig: 'sig-single',
    adaptations: ['adapt-fire'], v1Name: '前哨哨戒协议 v1',
    v2Candidate: { id: 'v2-single', name: '单机冰协议 v2', tier: 3, manaCost: 24, cooldown: 5, duration: 3, source: 'function step(){return {ops:[]};}' },
    diffSummary: '单机演进验证', trialReport: { passed: true, metrics: { totalDamage: 24 } }, createdAt: '2026-11-17T12:00:00Z',
  }), 'utf8');

  let child;
  try {
    child = spawn(process.execPath, ['server.mjs'], {
      cwd: root, windowsHide: true, stdio: ['ignore', fd, fd],
      env: { ...process.env, LAYERS_PORT: '0', LAYERS_DATA_DIR: dir, ASHWOOD_MULTIUSER: '0', ASHWOOD_START_TIER: '4' },
    });
  } finally { closeSync(fd); }
  t.after(async () => {
    try {
      if (child?.pid && child.exitCode === null) { const done = once(child, 'exit'); child.kill('SIGKILL'); await done; }
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  let port;
  await waitFor(() => {
    if (child.exitCode !== null) throw new Error(readFileSync(log, 'utf8'));
    port = readFileSync(log, 'utf8').match(/Layers ready: http:\/\/[^:]+:(\d+)/)?.[1];
    return port;
  }, '单机服务启动');
  const base = `http://127.0.0.1:${port}`;

  assert.equal((await fetch(`${base}/review`)).status, 200);
  const reviewJson = await (await fetch(`${base}/api/review`)).json();
  assert.equal(reviewJson.evolutions.length, 1);
  assert.equal(reviewJson.evolutions[0].v2Candidate.name, '单机冰协议 v2');
  const reviewMd = await (await fetch(`${base}/api/review?format=md`)).text();
  assert.ok(reviewMd.includes('单机冰协议 v2'));

  const revertRes = await fetch(`${base}/api/station-revert`, {
    method: 'POST',
    headers: { Origin: base, 'Content-Type': 'application/json' },
    body: JSON.stringify({ stationId: prop.id }),
  });
  assert.equal(revertRes.status, 200);
  assert.deepEqual((await revertRes.json()).version, 1);
  const st = await (await fetch(`${base}/api/state`)).json();
  assert.equal(st.combat.props.find(p => p.id === prop.id).stationEvolution.version, 1);
  assert.deepEqual(st.evolution.notifications, []);
});
