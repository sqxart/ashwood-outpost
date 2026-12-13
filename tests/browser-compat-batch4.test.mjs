import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { runInNewContext } from 'node:vm';
import { getQuickJS } from 'quickjs-emscripten';
import { initAbilityRuntime } from '../ability.mjs';
import { createConnection, post } from '../public/connection.mjs';
import { createDebouncedSaver, createLocalIdbStore } from '../public/local-idb-store.mjs';
import { createArchivePersistence, createLocalSimEngine } from '../public/local-sim-core.mjs';
import { createLocalSimTransport, resolveSimMode } from '../public/local-sim-transport.mjs';
import { canResearch, spellTier } from '../src/economy.mjs';
import { GENERATOR_VERSION_V4 } from '../src/generator.mjs';
import { MemoryStore } from '../src/memory-store.mjs';
import { chunkOptionsForWorld, isMission } from '../src/missions.mjs';
import { MovementPrediction } from '../src/movement.mjs';
import { Profile } from '../src/profile.mjs';
import { listSimSystems, unregisterSimSystem } from '../src/sim-hooks.mjs';
import { encodeSnapshot, findSnapshot, snapshotGeneration } from '../src/snapshot-encoder.mjs';
import { ensureStationEvolution, revertLocalStationProtocol } from '../src/station-evolution.mjs';
import { setTrialManuals } from '../src/trial-manuals.mjs';
import { registerWorldSystems, setWorldFixtures, StreamingWorld } from '../src/world.mjs';
import { resolveSkillElement } from '../world.mjs';

/** Node 测试替身负责 IndexedDB 的事件和跨连接共享记录，存档读写由真实适配器完成。 */
class TestIndexedDB {
  stores = new Map();

  open() {
    const stores = this.stores;
    const request = { result: {
      objectStoreNames: { contains: name => stores.has(name) },
      createObjectStore: name => stores.set(name, new Map()),
      transaction: names => {
        const operations = [];
        const tx = {
          objectStore(name) {
            assert.ok(names.includes(name));
            const records = stores.get(name);
            const enqueue = operation => {
              const request = {};
              operations.push(() => {
                request.result = structuredClone(operation());
                request.onsuccess?.();
              });
              return request;
            };
            return {
              get: key => enqueue(() => records.get(key)),
              getAll: () => enqueue(() => [...records.values()]),
              put: row => enqueue(() => { records.set(row.storageKey, structuredClone(row)); }),
              delete: key => enqueue(() => records.delete(key)),
            };
          },
        };
        queueMicrotask(() => {
          for (const operation of operations) operation();
          tx.oncomplete();
        });
        return tx;
      },
      close() {},
    } };
    queueMicrotask(() => {
      if (!stores.size) request.onupgradeneeded();
      request.onsuccess();
    });
    return request;
  }
}

const fixtures = new Map(['library', 'seed-spells', 'trial-manuals'].map(name => [
  `/sim/fixtures/${name}.json`, JSON.parse(readFileSync(new URL(`../fixtures/${name}.json`, import.meta.url), 'utf8')),
]));
const workerUrl = new URL('../public/local-sim-worker.mjs', import.meta.url);
const workerCode = readFileSync(workerUrl, 'utf8').replace(/^(?:import[^\n]+\n)+/, '');
const archiveKey = 'memoryStoreSnapshot';

function workerHarness(t, { failInit = false } = {}) {
  const indexedDBImpl = new TestIndexedDB();
  const namespace = 'batch4';
  const workers = [], messages = [], frames = [];
  const knownSystems = new Set(listSimSystems().map(system => system.id));
  let game;
  class ObservableWorld extends StreamingWorld {
    constructor(...args) { super(...args); game = this; }
  }
  const openStore = () => createLocalIdbStore({ namespace, indexedDBImpl });

  /** 使用真实 Worker 脚本，替换浏览器载入模块和线程间消息边界。 */
  class MockWorker {
    timers = new Set();
    terminated = false;

    constructor(url, options) {
      assert.equal(url, '/local-sim-worker.mjs');
      assert.deepEqual(options, { type: 'module' });
      workers.push(this);
      this.self = { postMessage: data => {
        if (data.type === 'snapshot') frames.push(data.frame);
        const message = structuredClone(data);
        queueMicrotask(() => { if (!this.terminated) this.onmessage({ data: message }); });
      } };
      runInNewContext(workerCode, {
        self: this.self, performance, clearTimeout,
        setTimeout: (fn, ms) => {
          const timer = setTimeout(() => { this.timers.delete(timer); fn(); }, ms);
          this.timers.add(timer);
          return timer;
        },
        fetch: async url => Response.json(fixtures.get(url)),
        loadBrowserQuickJS: async () => {
          if (failInit) throw new Error('模拟 QuickJS 初始化失败');
          return getQuickJS();
        },
        createLocalIdbStore: options => createLocalIdbStore({ ...options, indexedDBImpl }),
        createDebouncedSaver, createLocalSimEngine, createArchivePersistence,
        __ashwoodSimDepsLoader: async () => ({
          registerWorldSystems, StreamingWorld: ObservableWorld, MemoryStore,
          encodeSnapshot, findSnapshot, snapshotGeneration, initAbilityRuntime,
          setWorldFixtures, setTrialManuals, isMission, GENERATOR_VERSION_V4,
          chunkOptionsForWorld, revertLocalStationProtocol, canResearch, spellTier, resolveSkillElement,
        }),
      }, { filename: workerUrl.pathname });
    }

    postMessage(data) {
      const message = structuredClone(data);
      messages.push(message);
      queueMicrotask(() => { if (!this.terminated) this.self.onmessage({ data: message }); });
    }

    terminate() {
      this.terminated = true;
      for (const timer of this.timers) clearTimeout(timer);
      this.timers.clear();
    }
  }

  t.after(() => {
    for (const system of listSimSystems()) if (!knownSystems.has(system.id)) unregisterSimSystem(system.id);
  });
  return { MockWorker, namespace, get game() { return game; }, openStore, workers, messages, frames };
}

function connect(t, options = {}) {
  const states = [], statuses = [], streams = [];
  const predictor = new MovementPrediction('batch4-input');
  class Stream {
    constructor(url) { this.url = url; streams.push(this); }
    close() { this.closed = true; }
  }
  const connection = createConnection({
    getInput: () => ({ movement: predictor.packet() }), inWorld: () => states.at(-1)?.location === 'world',
    receive(state) { states.push(structuredClone(state)); if (state.movement) predictor.reconcile(state); },
    status: online => statuses.push(online), EventSourceImpl: Stream, ...options,
  });
  t.after(() => connection.close());
  return { connection, predictor, states, statuses, streams, get state() { return states.at(-1); } };
}

function openLocal(t, options = {}, harness = workerHarness(t)) {
  const ui = connect(t, { simMode: 'local', WorkerImpl: harness.MockWorker, namespace: harness.namespace,
    startTier: 3, ...options });
  const store = harness.openStore();
  t.after(() => store.close());
  return { harness, ui, store };
}

function mockWindow(t) {
  const nativeCalls = [];
  const original = (...args) => { nativeCalls.push(args); return false; };
  const win = { navigator: { sendBeacon: original } };
  Object.defineProperty(globalThis, 'window', { configurable: true, value: win });
  t.after(() => { delete globalThis.window; });
  return { win, original, nativeCalls };
}

async function until(check, description) {
  const deadline = performance.now() + 4000;
  while (!check() && performance.now() < deadline) await delay(10);
  assert.ok(check(), description);
}

const aim = state => ({ x: state.world.x, y: state.world.y - 2, z: state.world.z });
const libraryFrom = archive => JSON.parse(new Map(archive.metadata).get('library'));

test('模式默认走本地，显式回退服务端优先，缺少 Worker 自动回退', async t => {
  assert.equal(resolveSimMode({ search: '?sim=local' }), 'local');
  assert.equal(resolveSimMode({ search: '?sim=server' }), 'server');
  assert.equal(resolveSimMode({ search: '' }), 'local');
  assert.equal(resolveSimMode({ simMode: 'server', search: '?sim=local' }), 'server');
  assert.equal(resolveSimMode({ simMode: 'local', search: '?sim=server' }), 'local');
  class DummyWorker { terminate() {} }
  const { connection: defaultLocal } = connect(t, { WorkerImpl: DummyWorker });
  assert.equal(defaultLocal.mode, 'local');
  const { connection } = connect(t, { simMode: 'local', WorkerImpl: {} });
  assert.equal(connection.mode, 'server');
  assert.equal(connection.activeTransport, null);
  const { connection: noWorker } = connect(t);
  assert.equal(noWorker.mode, 'server');
  await assert.rejects(createLocalSimTransport({ WorkerImpl: null }).start(), /Worker/);
});

test('本地玩法走 Worker，独立合并推帧与内联快照，购买装配和维护站修改写入 IDB', async t => {
  const fetch = t.mock.method(globalThis, 'fetch', async () => assert.fail('本地玩法发出了 API 请求'));
  const { ui, harness, store } = openLocal(t);
  const { connection, predictor, statuses, streams } = ui;
  const seed = new MemoryStore();
  new Profile(seed, { startTier: 3 }).change('test', '整备材料', profile => { profile.salvage = 40; });
  seed.saveLibrary(fixtures.get('/sim/fixtures/seed-spells.json'));
  await store.setMeta(archiveKey, seed.exportSnapshot());
  seed.close();

  await Promise.all([connection.poll(), connection.poll()]);
  assert.equal(harness.workers.length, 1);
  assert.equal(connection.connected, true);
  assert.deepEqual(statuses, [true]);
  assert.equal(ui.state.location, 'camp');
  await connection.poll();
  assert.equal(harness.messages.some(msg => msg.type === 'state'), false);
  await connection.poll({ force: true });
  assert.equal(harness.messages.find(msg => msg.type === 'state').cursor.generation, snapshotGeneration);
  await post('upgrade', { key: 'maxMana' });
  assert.equal(ui.state.profile.upgrades.maxMana, 1);
  await post('equip', { id: 'seed-fire', slot: 'q' });
  assert.equal(ui.state.profile.equipped.q, 'seed-fire');

  await post('enter', { id: 'T1' });
  assert.equal(ui.state.mission.id, 'T1');
  const start = ui.state;
  for (let i = 0; i < 8; i++) predictor.advance({ x: 0, y: -1 }, 1 / 30);
  assert.equal((await post('input', { movement: predictor.packet() })).inputAccepted, true);
  await until(() => ui.state.movement.ack === 8, '推帧确认全部移动输入');
  assert.ok(Math.hypot(ui.state.world.x - start.world.x, ui.state.world.y - start.world.y) > 0.5);
  assert.ok(ui.states.filter(state => state.location === 'world').every(state => state.space && state.profile && state.combat));
  assert.ok(harness.frames.some(frame => frame._delta));

  assert.equal((await post('attack', { ...aim(ui.state), movement: predictor.packet() })).inputAccepted, true);
  await until(() => ui.states.some(state => state.combat?.effects.some(effect => effect.kind === 'slash')), '挥剑特效上屏');
  const mana = ui.state.world.mana;
  assert.equal((await post('cast', { slot: 'q', target: aim(ui.state) })).inputAccepted, true);
  assert.ok(ui.state.world.mana < mana);
  const game = harness.game;
  const stele = game.runtime.props.find(prop => prop.kind === 'trial-stele');
  const { x, y, z, layer, surfaceId } = game.runtime.player;
  Object.assign(stele, { x, y, z, layer, surfaceId });
  assert.equal((await post('activate')).inputAccepted, true);
  assert.ok(ui.state.combat.player.borrowed);
  const inline = harness.messages.filter(msg => ['attack', 'cast', 'activate'].includes(msg.action));
  assert.ok(inline.every(msg => msg.meta.inline && msg.meta.baseOrder && msg.data.movement.actionId));
  await post('pause', { paused: true });
  assert.equal(ui.state.world.tacticalPaused, true);
  await post('pause', { paused: false });
  assert.equal(ui.state.world.tacticalPaused, false);

  const station = game.runtime.props.find(prop => prop.kind === 'beacon');
  const evolution = ensureStationEvolution(game.runtime, station);
  evolution.activeVersion = 2;
  assert.equal((await post('station-revert', { stationId: station.id })).version, 1);
  assert.equal(ui.state.combat.props.find(prop => prop.id === station.id).stationEvolution.version, 1);
  await post('save');
  const midRun = await store.getMeta(archiveKey);
  assert.equal(midRun.sessionWorldId, 'T1');
  assert.deepEqual(midRun, await connection.activeTransport.exportArchive());
  await post('camp');
  assert.equal(ui.state.location, 'camp');
  const archived = await store.getMeta(archiveKey);
  assert.equal(archived.sessionWorldId, null);
  const profile = JSON.parse(archived.profileState);
  assert.equal(profile.upgrades.maxMana, 1);
  assert.equal(profile.equipped.q, 'seed-fire');
  assert.equal((await store.status()).backend, 'idb');
  assert.equal(fetch.mock.callCount(), 0);
  assert.equal(streams.length, 0);
});

test('云端研究就绪自动入库，采纳后真实施法，装备静默归档，锻造状态按需轮询', async t => {
  const { ui, harness, store } = openLocal(t, { remotePollMs: 25 });
  const candidate = {
    id: 'batch4-cloud', name: '云端测试法术', description: '在施法者脚下生成标记',
    source: "function step(view,event,memory){return {memory,ops:event.type==='cast'?[{type:'marker',tag:'batch4',x:view.hero.x,y:view.hero.y,radius:1,duration:1}]:[]};}",
    tier: 1, manaCost: 8, cooldown: 2, duration: 1, spaceVersion: 2, element: 'fire',
  };
  const second = { ...candidate, id: 'batch4-cloud-second' };
  const running = { status: 'running', jobs: [{ id: 'job-a', status: 'running' }] };
  const ready = { status: 'ready', jobs: [
    { id: 'job-a', status: 'ready', candidate }, { id: 'job-b', status: 'ready', candidate: second },
  ] };
  let cloudResearch = ready, stage = 'research', stateReads = 0, forgeReads = 0, remoteBlueprintReady = true;
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    requests.push({ url, options });
    switch (url) {
      case '/api/research':
        running.jobs[0].reservationId=ready.jobs[0].reservationId=JSON.parse(options.body).reservationId;
        return Response.json({ ok: true, jobId: 'job-a', research: running, sessionId: 'cloud-session' });
      case '/api/state':
        assert.equal(options.headers['X-Ashwood-Session'], 'cloud-session');
        stateReads++;
        if (stage === 'forge') return Response.json({ research: cloudResearch, sessionId: 'cloud-session',
          blueprintForge: ++forgeReads === 1 ? { status: 'forging', prompt: '古树' }
            : { status: 'idle', readyCount: remoteBlueprintReady ? 1 : 0, nextBlueprint: remoteBlueprintReady ? { id: 'bp1', title: '古树' } : null } });
        return Response.json({ sessionId: 'cloud-session', research: stateReads === 1 ? running : ready, researchVersion: stateReads });
      case '/api/research-adopt':
        assert.equal(options.headers['X-Ashwood-Session'], 'cloud-session');
        assert.equal(options.headers['X-Ashwood-Local-Sim'], '1');
        assert.deepEqual(JSON.parse(options.body), { jobId: 'job-a', slot: 'q' });
        cloudResearch = { status: 'ready', jobs: [ready.jobs[1]] };
        return Response.json({ ok: true, research: cloudResearch, researchVersion: ++stateReads });
      case '/api/research-dismiss':
        assert.deepEqual(JSON.parse(options.body), { jobId: 'job-b' });
        cloudResearch = { status: 'idle', jobs: [] };
        return Response.json({ ok: true, research: cloudResearch, researchVersion: ++stateReads });
      case '/api/forge-blueprint':
        stage = 'forge';
        return Response.json({ ok: true, research: cloudResearch, researchVersion: ++stateReads });
      case '/api/blueprint-consume':
        remoteBlueprintReady = false;
        return Response.json({ ok: true, blueprint: { id: 'bp1', title: '古树', summary: '森木遗迹', prompt: '古树', createdAt: '2026-11-21T00:00:00Z' }, blueprintForge: { status: 'idle', readyCount: 0, maxPool: 3, nextBlueprint: null } });
      default: return assert.fail(`不应发出 ${url}`);
    }
  });

  await ui.connection.poll();
  assert.equal(ui.state.blueprintForge.status, 'idle');
  await post('research', { request: '标记当前位置' }, { 'X-Byok-Key': 'test' });
  assert.equal(requests[0].options.headers['X-Byok-Key'], 'test');
  assert.equal(ui.state.profile.reservedPoints, 10);
  assert.equal(ui.state.research.jobs[0].status, 'running');
  await until(() => ui.state.library.some(skill => skill.id === second.id), '候选法术自动同步到本地术库');
  await until(() => harness.messages.filter(msg => msg.candidate).length === 2, '两个候选分别入库');
  assert.equal(ui.state.profile.reservedPoints, 0);
  assert.equal(ui.state.profile.researchPoints, 30);
  assert.ok(ui.states.some(state => state.researchVersion === 1 && state.research.jobs[0].status === 'running'));
  assert.ok(libraryFrom(await store.getMeta(archiveKey)).some(skill => skill.id === second.id && skill.source === second.source));
  await delay(85);
  assert.equal(stateReads, 2);

  await post('research-adopt', { jobId: 'job-a', slot: 'q' });
  assert.equal(ui.state.profile.equipped.q, candidate.id);
  assert.equal(JSON.parse((await store.getMeta(archiveKey)).profileState).equipped.q, candidate.id);
  await post('enter', { id: 'T1' });
  const mana = ui.state.world.mana;
  assert.equal((await post('cast', { slot: 'q', target: aim(ui.state) })).inputAccepted, true);
  assert.ok(ui.state.world.mana < mana);
  assert.ok(ui.state.combat.effects.some(effect => effect.kind === 'marker' && effect.tag === 'batch4'));
  await post('camp');
  await post('equip', { id: second.id, slot: 'e' });
  await until(() => ui.state.research.jobs.length === 0, '静默归档远端任务');
  assert.equal(requests.filter(({ url }) => url === '/api/research-dismiss').length, 1);
  assert.deepEqual(harness.messages.filter(msg => msg.candidate).map(msg => msg.candidate.id), [candidate.id, second.id, candidate.id]);

  await post('forge-blueprint', { prompt: '古树' });
  assert.equal(ui.state.blueprintForge.status, 'forging');
  await until(() => ui.state.blueprintForge.nextBlueprint?.id === 'bp1', '锻造完成蓝图入池上屏');
  assert.equal(ui.state.blueprintForge.readyCount, 1);
  await delay(85);
  assert.equal(forgeReads, 2);
  assert.equal(ui.streams.length, 0);
});

test('本地 Beacon 执行输入与即时保存，备份句柄可恢复 IDB，关闭时撤销代理', async t => {
  const { win, original, nativeCalls } = mockWindow(t);
  const { ui, harness, store } = openLocal(t);
  await ui.connection.poll();
  await post('enter', { id: 'T1' });
  const debug = win.__ashwoodLocalSim;
  assert.equal(debug.mode, 'local');
  const bundle = await debug.exportBackup();
  ui.predictor.advance({ x: 0, y: -1 }, 1 / 30);
  assert.equal(win.navigator.sendBeacon('/api/input', JSON.stringify({ movement: ui.predictor.packet() })), true);
  await until(() => ui.state.movement.ack === 1, '离页输入到达 Worker');
  const before = harness.messages.length;
  assert.equal(win.navigator.sendBeacon('/api/save', '{}'), true);
  await until(() => harness.messages.slice(before).some(msg => msg.type === 'flush-save'), '信标触发即时保存请求');
  assert.equal(win.navigator.sendBeacon('/metrics', 'test'), false);
  assert.deepEqual(nativeCalls, [['/metrics', 'test']]);
  await debug.flushSave();
  assert.notDeepEqual(await store.getMeta(archiveKey), bundle.meta[archiveKey]);
  await debug.importBackup(bundle);
  assert.deepEqual((await debug.exportBackup()).meta[archiveKey], bundle.meta[archiveKey]);
  await ui.connection.close();
  assert.equal(win.navigator.sendBeacon, original);
  assert.equal(win.__ashwoodLocalSim, undefined);
  assert.equal(harness.workers[0].terminated, true);
});

for (const failure of ['worker-init', 'worker-runtime']) {
  test(`${failure} 故障清理 Worker，立即以服务端快照和 SSE 接管`, async t => {
    const { win, original } = mockWindow(t);
    const harness = workerHarness(t, { failInit: failure === 'worker-init' });
    const modeChanges = [], requests = [];
    const { ui } = openLocal(t, { onModeChange: (...args) => modeChanges.push(args) }, harness);
    t.mock.method(globalThis, 'fetch', async url => {
      requests.push(url);
      // 服务端序号和代次都早于 Worker，只有清理本地基线后才能接管。
      return Response.json({ epoch: 1, _order: 1, _generation: 1, location: 'camp', message: '服务端已接管' });
    });
    await ui.connection.poll();
    if (failure === 'worker-runtime') {
      const worker = harness.workers[0];
      assert.equal(ui.connection.mode, 'local');
      assert.deepEqual(requests.filter(url => url !== '/api/session/status'), []);
      worker.onerror({ message: '模拟运行期崩溃' });
      await until(() => harness.workers[1] && ui.connection.connected, '等待同档自愈');
      assert.equal(ui.connection.mode, 'local');
      assert.equal(worker.terminated, true);
      harness.workers[1].onerror({ message: '模拟自愈后再次崩溃' });
      assert.equal(harness.workers[1].terminated, true);
    }
    await until(() => ui.state?.message === '服务端已接管', '等待服务器接管');
    assert.equal(ui.connection.mode, 'server');
    assert.equal(ui.connection.connected, true);
    assert.equal(ui.connection.activeTransport, null);
    assert.equal(modeChanges.length, 1);
    const [[mode, { reason, error }]] = modeChanges;
    assert.equal(mode, 'server');
    assert.equal(reason, failure);
    assert.match(error.message, /模拟/);
    assert.equal(harness.workers[0].terminated, true);
    assert.equal(win.__ashwoodLocalSim, undefined);
    assert.equal(win.navigator.sendBeacon, original);
    assert.deepEqual(requests.filter(url => url !== '/api/session/status'), ['/api/state?since=-1&researchVersion=-1&profileVersion=-1&delta=1']);
    assert.equal(ui.streams.length, 1);
  });
}

test('远端 409 清除云会话并重取指纹，保留本地连接且不重发业务动作', async t => {
  const { ui } = openLocal(t);
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    requests.push([url, options.headers?.['X-Ashwood-Session']]);
    if (url === '/api/state') return Response.json({ sessionId: 'new' });
    if (requests.length === 2) return Response.json({ error: '会话已过期' }, { status: 409 });
    return Response.json({ ok: true, sessionId: requests.length === 1 ? 'old' : 'new' });
  });
  await ui.connection.poll();
  await post('session/vip', { code: 'test' });
  await assert.rejects(post('session/export'), /会话已过期/);
  await post('session/export');
  assert.deepEqual(requests, [
    ['/api/session/vip', undefined], ['/api/session/export', 'old'], ['/api/state', undefined], ['/api/session/export', 'new'],
  ]);
  assert.equal(ui.connection.mode, 'local');
  assert.equal(ui.connection.connected, true);
});

test('传输层支持并发 RPC、AbortSignal、消息故障和初始化超时', async () => {
  let worker;
  class SilentWorker {
    sent = [];
    constructor() { worker = this; }
    postMessage(msg) { this.sent.push(msg); }
    terminate() { this.terminated = true; }
    emit(data) { this.onmessage({ data }); }
  }
  const failures = [];
  const transport = createLocalSimTransport({ WorkerImpl: SilentWorker, onFatal: error => failures.push(error) });
  const starting = transport.start();
  const [init] = worker.sent;
  worker.emit({ type: 'ready', requestId: init.requestId, state: {}, generation: 1 });
  assert.deepEqual(await starting, { state: {}, generation: 1 });
  const controller = new AbortController();
  const cancelled = transport.action('input', {}, {}, { signal: controller.signal });
  const success = transport.getState();
  const [, input, state] = worker.sent;
  worker.emit({ type: 'response', requestId: state.requestId, ok: true, result: { epoch: 3 } });
  controller.abort();
  assert.deepEqual(worker.sent.at(-1), { type: 'cancel', requestId: input.requestId });
  worker.emit({ type: 'cancelled', requestId: input.requestId });
  await assert.rejects(cancelled, { name: 'AbortError' });
  await assert.rejects(transport.action('input', {}, {}, { signal: controller.signal }), { name: 'AbortError' });
  worker.emit({ type: 'response', requestId: input.requestId, ok: true, result: {} });
  assert.deepEqual(await success, { epoch: 3 });
  assert.equal(worker.sent.length, 4);
  const pending = transport.exportArchive();
  worker.onmessageerror();
  await assert.rejects(pending, /Worker 消息/);
  assert.equal(failures.length, 1);
  assert.equal(worker.terminated, true);
  await transport.stop();

  const timeout = createLocalSimTransport({ WorkerImpl: SilentWorker, initTimeoutMs: 10, onFatal: error => failures.push(error) });
  await assert.rejects(timeout.start(), /启动超时/);
  assert.equal(worker.terminated, true);
  assert.equal(failures.length, 2);
});

test('显式服务端或无 Worker 回退继续用 HTTP 和 SSE，不启动 Worker 或云端轮询', async t => {
  const calls = [];
  const { connection, streams } = connect(t, { simMode: 'server', WorkerImpl: class { constructor() { assert.fail('启动了 Worker'); } } });
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    calls.push(url);
    if (url.startsWith('/api/state?')) return Response.json({ epoch: 2, _order: 1, location: 'camp' });
    assert.equal(options.method, 'POST');
    return Response.json({ ok: true });
  });
  await connection.poll();
  assert.equal(connection.mode, 'server');
  assert.equal(streams.length, 1);
  assert.match(streams[0].url, /^\/api\/stream\?/);
  assert.equal((await post('save')).ok, true);
  await connection.poll();
  assert.deepEqual(calls, ['/api/state?since=-1&researchVersion=-1&profileVersion=-1&delta=1', '/api/save']);
});

test('停机回包前 Worker 失联时明确返回保存未确认',async()=>{
  let worker;
  class LostWorker {
    constructor(){worker=this;}
    postMessage(msg){
      if(msg.type==='init')queueMicrotask(()=>this.onmessage({data:{type:'ready',requestId:msg.requestId,state:{}}}));
    }
    terminate(){this.terminated=true;}
  }
  const transport=createLocalSimTransport({WorkerImpl:LostWorker});await transport.start();
  const stopped=transport.stop();worker.onmessageerror();
  const result=await stopped;
  assert.equal(result.saved,false);assert.equal(result.persisted,false);assert.equal(worker.terminated,true);
});
