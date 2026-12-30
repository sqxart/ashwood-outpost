import assert from 'node:assert/strict';
import { once } from 'node:events';
import { closeSync, existsSync, mkdtempSync, openSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { runInNewContext } from 'node:vm';
import { getQuickJS } from 'quickjs-emscripten';
import { initAbilityRuntime } from '../ability.mjs';
import { createConnection, post } from '../public/connection.mjs';
import { createLocalSimTransport } from '../public/local-sim-transport.mjs';
import { createDebouncedSaver, createLocalIdbStore } from '../public/local-idb-store.mjs';
import { createArchivePersistence, createLocalSimEngine } from '../public/local-sim-core.mjs';
import { canResearch, spellTier } from '../src/economy.mjs';
import { GENERATOR_VERSION_V4, structuresFor } from '../src/generator.mjs';
import { MemoryStore } from '../src/memory-store.mjs';
import { chunkOptionsForWorld, isMission } from '../src/missions.mjs';
import { MovementPrediction } from '../src/movement.mjs';
import { Profile } from '../src/profile.mjs';
import { providers } from '../providers.mjs';
import { listSimSystems, unregisterSimSystem } from '../src/sim-hooks.mjs';
import { encodeSnapshot, findSnapshot, snapshotGeneration } from '../src/snapshot-encoder.mjs';
import { revertLocalStationProtocol } from '../src/station-evolution.mjs';
import { shutdownInspectionPool } from '../src/inspection-pool.mjs';
import { setTrialManuals } from '../src/trial-manuals.mjs';
import { WorldStore } from '../src/store.mjs';
import { registerWorldSystems, setWorldFixtures, StreamingWorld } from '../src/world.mjs';
import { resolveSkillElement } from '../world.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const fixtures = new Map(['library', 'seed-spells', 'trial-manuals'].map(name => [
  `/sim/fixtures/${name}.json`, JSON.parse(readFileSync(new URL(`../fixtures/${name}.json`, import.meta.url), 'utf8')),
]));
const workerUrl = new URL('../public/local-sim-worker.mjs', import.meta.url);
const workerCode = readFileSync(workerUrl, 'utf8').replace(/^(?:import[^\n]+\n)+/, '');
const archiveKey = 'memoryStoreSnapshot';

function validRuinSpecs() {
  return [
    {
      id: 'ruin-skybridge', name: '风廊九折塔', theme: 'skybridge', coreName: '风廊九折核心',
      nodes: [
        { id: 'entry', piece: 'entry-gatehouse', rotation: 0 },
        { id: 'hall', piece: 'hall-pillared', rotation: 0, attachTo: 'entry', fromPort: 'north', toPort: 'south' },
        { id: 'shaft', piece: 'vert-wind-shaft', rotation: 90, attachTo: 'hall', fromPort: 'east', toPort: 'west' },
        { id: 'bridge', piece: 'upper-broken-bridge', rotation: 90, attachTo: 'shaft', fromPort: 'east', toPort: 'west' },
        { id: 'core', piece: 'core-sky-altar', rotation: 90, attachTo: 'bridge', fromPort: 'east', toPort: 'west' },
      ],
    },
    {
      id: 'ruin-aqueduct', name: '深渊古木渠', theme: 'aqueduct', coreName: '古木渠心', lockCoreToPadNode: 'sanctum',
      nodes: [
        { id: 'entry', piece: 'entry-courtyard', rotation: 0 },
        { id: 'hall', piece: 'hall-crossroads', rotation: 0, attachTo: 'entry', fromPort: 'north', toPort: 'south' },
        { id: 'stair', piece: 'vert-sunken-stair', rotation: 0, attachTo: 'hall', fromPort: 'north', toPort: 'south' },
        { id: 'brood', piece: 'base-brood-chamber', rotation: 0, attachTo: 'stair', fromPort: 'north', toPort: 'south' },
        { id: 'sanctum', piece: 'base-ancient-sanctum', rotation: 0, attachTo: 'brood', fromPort: 'west', toPort: 'east' },
        { id: 'core', piece: 'core-root-shrine', rotation: 0, attachTo: 'brood', fromPort: 'north', toPort: 'south' },
      ],
    },
    {
      id: 'ruin-observatory', name: '星象折射回廊', theme: 'observatory', coreName: '星象核心',
      nodes: [
        { id: 'entry', piece: 'entry-bastion', rotation: 0 },
        { id: 'hall', piece: 'hall-crossroads', rotation: 0, attachTo: 'entry', fromPort: 'north', toPort: 'south' },
        { id: 'stair', piece: 'vert-grand-stair', rotation: 270, attachTo: 'hall', fromPort: 'west', toPort: 'east' },
        { id: 'deck', piece: 'upper-observatory-deck', rotation: 270, attachTo: 'stair', fromPort: 'west', toPort: 'east' },
        { id: 'prism', piece: 'upper-prism-gallery', rotation: 270, attachTo: 'deck', fromPort: 'west', toPort: 'east' },
        { id: 'core', piece: 'core-star-nexus', rotation: 270, attachTo: 'prism', fromPort: 'west', toPort: 'east' },
      ],
    },
  ];
}

class TestIndexedDB {
  stores = new Map();
  open() {
    const stores = this.stores;
    const request = { result: {
      objectStoreNames: { contains: name => stores.has(name) },
      createObjectStore: name => stores.set(name, new Map()),
      transaction: (names, mode) => {
        const operations = [];
        const tx = {
          objectStore(name) {
            assert.ok(names.includes(name));
            const records = stores.get(name);
            const enqueue = op => {
              const req = {};
              operations.push(() => { req.result = structuredClone(op()); req.onsuccess?.(); });
              return req;
            };
            return {
              get: key => enqueue(() => records.get(key)),
              getAll: () => enqueue(() => [...records.values()]),
              put: row => enqueue(() => { records.set(row.storageKey, structuredClone(row)); }),
              delete: key => enqueue(() => records.delete(key)),
            };
          },
        };
        queueMicrotask(async () => {
          if (mode === 'readwrite') await this.beforeCommit?.();
          for (const op of operations) op();
          tx.oncomplete();
        });
        return tx;
      },
      close() {},
    } };
    queueMicrotask(() => { if (!stores.size) request.onupgradeneeded(); request.onsuccess(); });
    return request;
  }
}

function workerHarness(t, { indexedDBImpl = new TestIndexedDB(), namespace = 'routeA-sync', forwardArchiveFetch = false, archiveCalls = null, archiveFetch, fallbackTimer = false, observeEngine } = {}) {
  const knownSystems = new Set(listSimSystems().map(system => system.id));
  let game;
  const workers = [];
  class ObservableWorld extends StreamingWorld {
    constructor(...args) { super(...args); game = this; }
  }
  const openStore = () => createLocalIdbStore({ namespace, indexedDBImpl });

  class MockWorker {
    timers = new Set();
    terminated = false;
    constructor(url, options) {
      workers.push(this);
      assert.equal(url, '/local-sim-worker.mjs');
      assert.deepEqual(options, { type: 'module' });
      this.self = { postMessage: data => {
        const message = structuredClone(data);
        queueMicrotask(() => { if (!this.terminated) this.onmessage({ data: message }); });
      } };
      runInNewContext(workerCode, {
        self: this.self, performance, clearTimeout, structuredClone, AbortController, AbortSignal: fallbackTimer ? undefined : AbortSignal,
        setTimeout: (fn, ms) => {
          const timer = setTimeout(() => { this.timers.delete(timer); fn(); }, ms);
          this.timers.add(timer);
          return timer;
        },
        fetch: async (url, fetchOpts) => {
          if (archiveFetch && url.startsWith('/api/session/archive')) return archiveFetch(url, fetchOpts);
          if (forwardArchiveFetch && url.startsWith('/api/session/archive')) {
            archiveCalls?.push(url);
            return globalThis.fetch(url, fetchOpts);
          }
          return Response.json(fixtures.get(url));
        },
        loadBrowserQuickJS: async () => getQuickJS(),
        createLocalIdbStore: opts => createLocalIdbStore({ ...opts, indexedDBImpl }),
        createDebouncedSaver, createArchivePersistence,
        createLocalSimEngine(...args) {
          const engine = createLocalSimEngine(...args);
          observeEngine?.(engine);
          return engine;
        },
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
  return { MockWorker, workers, namespace, get game() { return game; }, openStore };
}

async function bootWrappedMultiuserServer(t, { dir: existingDir = null } = {}) {
  const dir = existingDir || mkdtempSync(join(tmpdir(), 'ashwood-routeA-sync-'));
  const wrapper = join(dir, 'wrapped-server.mjs');
  const researchUrl = pathToFileURL(join(root, 'src', 'research.mjs')).href;
  const blueprintUrl = pathToFileURL(join(root, 'src', 'world-blueprint.mjs')).href;
  const worldUrl = pathToFileURL(join(root, 'world.mjs')).href;
  const serverUrl = pathToFileURL(join(root, 'server.mjs')).href;

  writeFileSync(wrapper, `
import crypto from 'node:crypto';
import { Research } from ${JSON.stringify(researchUrl)};
import { BlueprintForge } from ${JSON.stringify(blueprintUrl)};
import { resolveSkillElement } from ${JSON.stringify(worldUrl)};

const VALID_SPECS = ${JSON.stringify(validRuinSpecs())};
const TEST_SOURCE = "function step(view,event,memory){return {memory,ops:event.type==='cast'?[{type:'marker',tag:'cloud-sync',x:view.hero.x,y:view.hero.y,radius:1,duration:1}]:[]};}";

Research.prototype.launch = function (jobId, feedback = '') {
  const j = this.jobs.find(x => x.id === jobId);
  if (!j) return;
  const controller = new AbortController();
  const handle = { cancelled: false, finished: false, worker: null, controller };
  this.workers.set(j.id, handle);
  handle.done = new Promise(resolve => {
    setTimeout(() => {
      if (handle.cancelled || j.status !== 'running') return resolve();
      this.workers.delete(j.id);
      if (j.request.includes('触发失败') && !feedback) {
        j.status = 'failed';
        j.generationId = '11111111-1111-4111-8111-111111111111';
        j.error = '模拟远端造法失败';
        j.stage = j.error;
        this.persist();
        this.refundIfNeeded(j, j.error);
        this.persist();
        this.onFinish?.(j);
        return resolve();
      }
      const genId = crypto.randomUUID();
      const prev = j.previous;
      const candidate = {
        id: 'generated-' + genId,
        generationId: genId,
        name: j.mode === 'fusion' ? '冰雷双系星陨' : j.mode === 'revise' ? '炽焰修订式' : '极光脉冲弹',
        description: j.request,
        element: j.mode === 'create' ? 'ice' : (prev?.element || 'fire'),
        tier: j.tier || 1,
        manaCost: 6, cooldown: 1.5, duration: 1, spaceVersion: 2,
        source: TEST_SOURCE,
        version: prev ? (prev.version || 1) + 1 : 1,
        parentId: prev?.id || null,
        parentName: prev?.name || null,
        mode: j.mode,
        tags: j.tags,
        ...(j.mode === 'fusion' ? { fusionElements: [resolveSkillElement(prev), resolveSkillElement(j.secondary)], secondaryId: j.secondaryId } : {}),
      };
      j.result = { candidate, trial: { passed: true } };
      j.generationId = genId;
      this.persist();
      if (!j.settled && !this.isSettled?.(j)) this.onSettle?.(j, candidate);
      j.settled = true;
      j.status = 'ready';
      j.stage = '试演通过，可以采用。';
      this.persist();
      this.onFinish?.(j);
      resolve();
    }, 30);
  });
};

BlueprintForge.prototype.forge = function ({ prompt = '', onComplete = null, silent = false, targetId = null } = {}) {
  const cleanPrompt = String(prompt || '').trim();
  this.status = 'forging';
  this.currentKind = silent ? 'auto' : 'manual';
  this.currentPrompt = cleanPrompt || '随机肉鸽立体遗迹变体';
  this.lastError = null;
  this.version++;
  this.activePromise = new Promise(resolve => {
    setTimeout(() => {
      const bp = {
        id: 'bp-' + crypto.randomUUID().slice(0, 8),
        ...(targetId ? { blueprintTargetId: targetId } : {}),
        title: '远端星图_' + (cleanPrompt || '默认').slice(0, 6),
        summary: '已通过沙箱预演的三座立体遗迹',
        prompt: cleanPrompt,
        createdAt: new Date().toISOString(),
        ruinSpecs: VALID_SPECS,
      };
      if (onComplete) onComplete(bp);
      else {
        this.readyPool.push(bp);
        this.persist();
      }
      this.status = 'idle';
      this.version++;
      resolve(bp);
    }, 35);
  });
  return this.activePromise;
};

await import(${JSON.stringify(serverUrl)});
`, 'utf8');

  const log = join(dir, 'server.log');
  const fd = openSync(log, 'w');
  let child;
  try {
    child = spawn(process.execPath, [wrapper], {
      cwd: root,
      env: {
        ...process.env,
        ...Object.fromEntries(Object.values(providers).map(p => [p.env, ''])),
        LAYERS_PORT: '0',
        LAYERS_DATA_DIR: dir,
        ASHWOOD_USAGE_DIR: dir,
        ASHWOOD_MULTIUSER: '1',
        ASHWOOD_START_TIER: '0',
      },
      windowsHide: true,
      stdio: ['ignore', fd, fd],
    });
  } finally {
    closeSync(fd);
  }
  t.after(async () => {
    if (child.exitCode === null) {
      const exited = once(child, 'exit');
      child.kill();
      await exited;
    }
    rmSync(dir, { recursive: true, force: true });
  });

  let port;
  const deadline = Date.now() + 10000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(readFileSync(log, 'utf8'));
    const match = readFileSync(log, 'utf8').match(/Layers ready: http:\/\/[^:]+:(\d+)/);
    if (match) { port = match[1]; break; }
    await delay(20);
  }
  assert.ok(port, '测试服务端未能启动');
  const base = `http://127.0.0.1:${port}`;
  return { base, dir };
}

function attachBrowserFetchBridge(t, base, initialCookie = '') {
  const realFetch = globalThis.fetch;
  let cookieJar = initialCookie;
  t.mock.method(globalThis, 'fetch', async (url, options = {}) => {
    if (typeof url === 'string' && url.startsWith('/')) {
      const headers = new Headers(options.headers || {});
      headers.set('Origin', base);
      if (cookieJar) headers.set('Cookie', cookieJar);
      const response = await realFetch(base + url, { ...options, headers });
      const setCookie = response.headers.get('set-cookie');
      if (setCookie) cookieJar = setCookie.split(';')[0];
      return response;
    }
    return realFetch(url, options);
  });
  return { getCookie: () => cookieJar, setCookie: c => { cookieJar = c; } };
}

async function until(check, description) {
  const deadline = performance.now() + 5000;
  while (!check() && performance.now() < deadline) await delay(15);
  assert.ok(check(), description);
}

test('真多用户服务端(远端Tier 0)与本地模拟端协同完成造法/修订/融法/失败退点/续作并零污染远端存档', async t => {
  const { base } = await bootWrappedMultiuserServer(t);
  attachBrowserFetchBridge(t, base);
  const harness = workerHarness(t);
  const store = harness.openStore();
  t.after(() => store.close());

  // 本地初始设置为 Tier 1（仅已唤醒并通关 T1，研究点 40），而远端 ASHWOOD_START_TIER=0。
  const seed = new MemoryStore();
  const seedProfile = new Profile(seed, { startTier: 1 });
  seedProfile.state.trials.T1 = { cleared: true, bestTime: 30 };
  seedProfile.persist();
  await store.setMeta(archiveKey, seed.exportSnapshot());
  seed.close();

  const states = [];
  const predictor = new MovementPrediction('sync-test');
  const connection = createConnection({
    getInput: () => ({ movement: predictor.packet() }),
    inWorld: () => states.at(-1)?.location === 'world',
    receive: state => states.push(structuredClone(state)),
    status: () => {},
    WorkerImpl: harness.MockWorker,
    namespace: harness.namespace,
    remotePollMs: 25,
  });
  t.after(() => connection.close());

  await connection.poll();
  assert.equal(connection.mode, 'local');
  const latest = () => states.at(-1);
  assert.equal(latest().profile.tier, 1);
  assert.equal(latest().profile.researchPoints, 40);

  // 1) Tier 0 远端不再拒单：本地 Tier 1 发起 create，扣除 10 RP -> 完成后入库并核销。
  const createdRes = await post('research', { request: '生成一枚低温脉冲法术' });
  assert.ok(createdRes.jobId);
  assert.equal(latest().profile.researchPoints, 30);
  assert.equal(latest().profile.reservedPoints, 10);
  await until(() => latest().library.some(s => s.name === '极光脉冲弹'), '新建法术自动同步到本地术库');
  assert.equal(latest().profile.reservedPoints, 0);
  const reservationId = createdRes.research.jobs.find(job => job.id === createdRes.jobId).reservationId;
  const replay = await fetch('/api/research', { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ localSim: { tier: 1 }, request: '生成一枚低温脉冲法术', reservationId }) });
  const duplicate = await replay.json();
  assert.equal(replay.status, 200);
  assert.equal(duplicate.jobId, createdRes.jobId);
  assert.equal(duplicate.research.jobs.length, 1);
  const customSpell = latest().library.find(s => s.name === '极光脉冲弹');
  assert.ok(customSpell?.id.startsWith('generated-'));

  // 2) 对仅存在于本地 IDB 的自创魔法发起 revise（V6 起修订 0 消耗，服务端靠 localSim.previous 校验）。
  await post('research', { request: '强化脉冲并缩短冷却', mode: 'revise', baseId: customSpell.id });
  assert.equal(latest().profile.researchPoints, 30);
  await until(() => latest().library.some(s => s.name === '炽焰修订式' && s.parentId === customSpell.id), '基于本地自创法术修订成功');

  // 3) 本地升级为 Tier 2 后与远端未知的本地自创冰系法术做双系融法（fusion）。
  harness.game.profile.state.tier = 2;
  harness.game.profile.persist();
  const fireSkill = latest().library.find(s => resolveSkillElement(s) === 'fire');
  await post('research', {
    request: '融合火焰与冰脉冲为双系星陨', mode: 'fusion',
    baseId: fireSkill.id, secondaryId: customSpell.id,
  });
  assert.equal(latest().profile.researchPoints, 16);
  await until(() => latest().library.some(s => s.name === '冰雷双系星陨'), '双系融法协同成功');
  const fused = latest().library.find(s => s.name === '冰雷双系星陨');
  assert.deepEqual(fused.fusionElements, ['fire', 'ice']);

  // 4) 失败任务触发本地全额退点（16 -> 6 -> 16），随后触发 research-resume（16 -> 6 -> 核销入库），并通过 research-adopt 装配。
  const failRes = await post('research', { request: '触发失败的实验法术' });
  assert.equal(latest().profile.researchPoints, 6);
  await until(() => latest().research?.jobs?.find(j => j.id === failRes.jobId)?.status === 'failed'
    && latest().profile.researchPoints === 16, '远端失败后本地自动全额退点');
  assert.equal(latest().profile.reservedPoints, 0);

  await post('research-resume', { jobId: failRes.jobId, feedback: '改用稳定弹道重试' });
  assert.equal(latest().profile.researchPoints, 6);
  assert.equal(latest().profile.reservedPoints, 10);
  await until(() => latest().research?.jobs?.find(j => j.id === failRes.jobId)?.status === 'ready'
    && latest().profile.reservedPoints === 0, '续作完成后核销本次本地研究点');

  await post('research-adopt', { jobId: failRes.jobId, slot: 'q' });
  assert.ok(latest().profile.equipped.q?.startsWith('generated-'));

  // 5) 核实远端会话状态未受本地造法污染：远端仍是初始 tier=0 且未装备本地槽位。
  const remoteState = await (await fetch('/api/state')).json();
  assert.equal(remoteState.profile.tier, 0);
  assert.equal(remoteState.library.some(s => s.id === customSpell.id), false);
});

test('真多用户服务端 AI 蓝图锻造经 /api/blueprint-consume 自动回写本地 R 局与持久世界', async t => {
  const { base } = await bootWrappedMultiuserServer(t);
  attachBrowserFetchBridge(t, base);
  const harness = workerHarness(t);
  const store = harness.openStore();
  t.after(() => store.close());

  const seed = new MemoryStore();
  const seedProfile = new Profile(seed, { startTier: 3 });
  seedProfile.state.trials.T5 = { cleared: true, bestTime: 40 };
  seedProfile.persist();
  await store.setMeta(archiveKey, seed.exportSnapshot());
  seed.close();

  const states = [];
  const connection = createConnection({
    getInput: () => ({}),
    inWorld: () => states.at(-1)?.location === 'world',
    receive: state => states.push(structuredClone(state)),
    status: () => {},
    WorkerImpl: harness.MockWorker,
    namespace: harness.namespace,
    remotePollMs: 25,
  });
  t.after(() => connection.close());
  await connection.poll();
  const latest = () => states.at(-1);

  // 1) 据点手动锻造蓝图 -> 自动拉回入本地预制池 -> R 局 0ms 消费生效。
  await post('forge-blueprint', { prompt: '星象观测古塔' });
  await until(() => latest().blueprintForge?.readyCount === 1
    && latest().blueprintForge?.nextBlueprint?.title?.includes('远端星图'), '蓝图锻造后经 /api/blueprint-consume 拉入本地池');
  await post('enter', { id: 'R', gauntlet: false });
  assert.equal(latest().location, 'world');
  assert.match(latest().message, /AI 蓝图 · 远端星图_/);
  assert.equal(latest().blueprintForge.readyCount, 0);
  await post('camp');

  // 2) 创建持久世界传入 blueprintPrompt -> 后台锻造并回写 applyRemoteBlueprint 更新修订号。
  await post('create', { id: 'w-ai-local', name: '云图测试界', seed: 'cloud-seed-1', blueprintPrompt: '深渊古木迷宫' });
  assert.equal(latest().world.id, 'w-ai-local');
  await until(() => (harness.game.store.world('w-ai-local')?.blueprint_rev ?? 1) > 1, '持久世界异步 AI 蓝图回写更新 blueprint_rev');
  assert.ok(harness.game.store.getWorldBlueprint('w-ai-local').title.includes('远端星图_深渊古木迷宫'));
});

test('WorldStore.exportSnapshot 与 MemoryStore.fromSnapshot 完整保留世界、蓝图、账本与自创法术', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'ashwood-export-snap-'));
  const sqliteFile = join(dir, 'worlds.sqlite');
  let sqlStore = new WorldStore(sqliteFile);
  t.after(() => {
    try { sqlStore.close(); } catch {}
    rmSync(dir, { recursive: true, force: true });
  });

  const sqlGame = new StreamingWorld(sqlStore, { startTier: 3, emptyLibrary: true });
  const seedSpells = fixtures.get('/sim/fixtures/seed-spells.json');
  const customSpell = {
    ...seedSpells[0],
    id: 'generated-custom-archive-spell',
    name: '老存档专属秘法',
    version: 3,
  };
  sqlGame.recordSkill(customSpell);
  sqlGame.recordSkill(seedSpells[0]);
  sqlGame.equip(customSpell.id, 'q');
  sqlGame.profile.state.trials.T5 = { cleared: true, bestTime: 22 };
  sqlGame.profile.persist();
  sqlGame.create('w-old', '旧日要塞', 'legacy-seed-77', '', { version: GENERATOR_VERSION_V4 });
  sqlStore.saveWorldBlueprintRevision('w-old', { id: 'bp-old', title: '旧日蓝图', summary: '测试', ruinSpecs: validRuinSpecs() });
  sqlGame.save();

  const exported = sqlStore.exportSnapshot();
  sqlStore.close();

  const memStore = MemoryStore.fromSnapshot(exported);
  t.after(() => memStore.close());
  const memGame = new StreamingWorld(memStore);
  assert.equal(memGame.profile.state.tier, 3);
  assert.equal(memGame.profile.state.trials.T5.cleared, true);
  assert.equal(memGame.profile.state.equipped.q, customSpell.id);
  assert.ok(memGame.library.some(s => s.id === customSpell.id && s.name === '老存档专属秘法'));
  assert.equal(memGame.world?.id, 'w-old');
  assert.equal(memStore.world('w-old')?.blueprint_rev, 2);
  assert.equal(memStore.getWorldBlueprint('w-old')?.title, '旧日蓝图');
  assert.ok(memStore.listLedger(20).length >= 0);
});

test('多用户服务端旧 Cookie 存档自动无缝迁回本地（含已污染临时库恢复），新访客纯净使用 6 个种子法术', async t => {
  // 先用 SessionHub 落盘模拟服务重启前老玩家的磁盘存档（重剑 + 困难难度 + T5通关 + 自创法术）。
  const dir = mkdtempSync(join(tmpdir(), 'ashwood-routeA-migrate-'));
  const oldCode = 'legacyUserRoom12345678';
  const seedSpells = fixtures.get('/sim/fixtures/seed-spells.json');
  const oldSpell = {
    ...seedSpells[0],
    id: 'generated-legacy-user-spell',
    name: '老玩家火球改',
    version: 2,
  };
  const { SessionHub } = await import('../src/session-hub.mjs');
  const seedHub = new SessionHub({ directory: dir, startTier: 3 });
  const oldHandle = await seedHub.open(oldCode, { write: true });
  seedHub.withSession(oldHandle.key, () => {
    oldHandle.game.setWeapon('greatsword');
    oldHandle.game.setDifficulty('hazard');
    oldHandle.game.profile.state.trials.T5 = { cleared: true, bestTime: 25 };
    oldHandle.game.profile.persist();
    oldHandle.game.recordSkill(oldSpell);
    oldHandle.game.equip(oldSpell.id, 'q');
    oldHandle.game.save();
  });
  await seedHub.shutdown();
  await shutdownInspectionPool();
  t.after(() => shutdownInspectionPool());

  const { base } = await bootWrappedMultiuserServer(t, { dir });
  const bridge = attachBrowserFetchBridge(t, base);

  // 1) 无 Cookie 访客查询 /api/session/archive 返回 hasArchive:false，且不触发写盘建档。
  const anonArchive = await (await fetch('/api/session/archive')).json();
  assert.deepEqual(anonArchive, { hasArchive: false, sessionId: null });
  assert.equal(readdirSync(join(dir, 'players')).length, 1);

  // 2) 切换到持有老 Cookie 的玩家（模拟服务重启后老会话在磁盘上尚未热加载）。
  bridge.setCookie(`ashwood_sid=${oldCode}`);
  const { sessionId } = await (await fetch('/api/session/status')).json();
  const mismatch = await fetch('/api/session/archive?expectedSessionId=wrong-page');
  assert.equal(mismatch.status, 409);
  assert.deepEqual(await mismatch.json(), { error: '当前页面所属存档已在另一标签页切换，请刷新页面后继续', sessionId });
  assert.equal((await (await fetch('/api/session/archive?expectedSessionId=' + sessionId)).json()).sessionId, sessionId);

  const openConn = (harness, opts = {}) => {
    const states = [];
    const conn = createConnection({
      getInput: () => ({}),
      inWorld: () => false,
      receive: s => states.push(structuredClone(s)),
      status: () => {},
      WorkerImpl: harness.MockWorker,
      namespace: harness.namespace,
      ...opts,
    });
    t.after(() => conn.close());
    return { conn, states };
  };

  // 3) 场景 A：空 IDB（老玩家升级后首次打开默认本地模式）自动拉回老存档与自创法术，且只迁移一次。
  const idbA = new TestIndexedDB();
  const callsA = [];
  const harnessA = workerHarness(t, { indexedDBImpl: idbA, forwardArchiveFetch: true, archiveCalls: callsA, namespace: 'migrate-empty' });
  const { conn: connA, states: statesA } = openConn(harnessA);
  await connA.poll();
  await until(() => statesA.at(-1)?.profile.weapon === 'greatsword', '云档通过校验后发布恢复帧');
  assert.equal(callsA.length, 1);
  assert.equal(statesA.at(-1).profile.weapon, 'greatsword');
  assert.equal(statesA.at(-1).profile.difficulty, 'hazard');
  assert.equal(statesA.at(-1).profile.trials.T5.cleared, true);
  assert.equal(statesA.at(-1).profile.equipped.q, oldSpell.id);
  assert.ok(statesA.at(-1).library.some(s => s.id === oldSpell.id));
  await connA.close();

  // 第二次重开同一份空 IDB 迁移后的存档，已标记 cloudMigrated，不再请求 /api/session/archive。
  const callsA2 = [];
  const harnessA2 = workerHarness(t, { indexedDBImpl: idbA, forwardArchiveFetch: true, archiveCalls: callsA2, namespace: 'migrate-empty' });
  const { conn: connA2 } = openConn(harnessA2);
  await connA2.poll();
  assert.equal(callsA2.length, 0);
  await connA2.close();

  const sharedIdb = new TestIndexedDB();
  const storeB = createLocalIdbStore({ namespace: 'migrate-polluted', indexedDBImpl: sharedIdb });
  t.after(() => storeB.close());
  const pollutedSeed = new MemoryStore();
  new Profile(pollutedSeed, { startTier: 0 });
  pollutedSeed.saveLibrary(fixtures.get('/sim/fixtures/library.json'));
  await storeB.setMeta(archiveKey, pollutedSeed.exportSnapshot());
  pollutedSeed.close();
  await storeB.close();

  // 4) 场景 B：IDB 已被早期 fixtures/library.json 污染（7 个开发测试法术）时刷新，自动备份临时档并还原云端老档。
  const callsB = [];
  const harnessB = workerHarness(t, { indexedDBImpl: sharedIdb, namespace: 'migrate-polluted', forwardArchiveFetch: true, archiveCalls: callsB });
  const { conn: connB, states: statesB } = openConn(harnessB);
  await connB.poll();
  await until(() => statesB.at(-1)?.profile.weapon === 'greatsword', '云档通过校验后发布恢复帧');
  assert.equal(callsB.length, 1);
  assert.equal(statesB.at(-1).profile.weapon, 'greatsword');
  assert.equal(statesB.at(-1).profile.difficulty, 'hazard');
  assert.ok(statesB.at(-1).library.some(s => s.id === oldSpell.id));
  assert.equal(statesB.at(-1).library.some(s => s.id === 'legacy-368047cf-2a6d-4be2-82d8-d0c861cc08f2'), false);
  const storeBCheck = harnessB.openStore();
  t.after(() => storeBCheck.close());
  assert.ok(await storeBCheck.getMeta('preMigrationSnapshot'));
  assert.equal(await storeBCheck.getMeta('cloudMigrated'), true);
  await storeBCheck.close();
  await connB.close();

  // 复核二次启动同一已迁移 IDB 不会重复请求。
  const callsB2 = [];
  const harnessB2 = workerHarness(t, { indexedDBImpl: sharedIdb, namespace: 'migrate-polluted', forwardArchiveFetch: true, archiveCalls: callsB2 });
  const { conn: connB2 } = openConn(harnessB2);
  await connB2.poll();
  assert.equal(callsB2.length, 0);
  await connB2.close();

  // 5) 全新访客（无旧 Cookie）以及无旧存档但被污染的 Tier 0 访客，均使用纯净 6 个 seedSpells 且默认装配 Q/E。
  bridge.setCookie('');
  const cleanIdb = new TestIndexedDB();
  const callsC = [];
  const harnessC = workerHarness(t, { indexedDBImpl: cleanIdb, namespace: 'fresh-clean', forwardArchiveFetch: true, archiveCalls: callsC });
  const { conn: connC, states: statesC } = openConn(harnessC);
  await connC.poll();
  assert.equal(callsC.length, 1);
  assert.equal(statesC.at(-1).library.length, 6);
  assert.equal(statesC.at(-1).profile.equipped.q, 'seed-fire');
  assert.equal(statesC.at(-1).profile.equipped.e, 'seed-wind');
  assert.equal(statesC.at(-1).library.some(s => s.id === 'legacy-368047cf-2a6d-4be2-82d8-d0c861cc08f2'), false);
  await connC.close();

  // 被污染但无云端存档的 Tier 0 本地档也洗净为 6 个 seedSpells。
  const pollutedNewIdb = new TestIndexedDB();
  const sNew = createLocalIdbStore({ namespace: 'polluted-new', indexedDBImpl: pollutedNewIdb });
  t.after(() => sNew.close());
  const tmpStore = new MemoryStore();
  new Profile(tmpStore, { startTier: 0 });
  tmpStore.saveLibrary(fixtures.get('/sim/fixtures/library.json'));
  await sNew.setMeta(archiveKey, tmpStore.exportSnapshot());
  tmpStore.close();
  await sNew.close();
  const harnessD = workerHarness(t, { indexedDBImpl: pollutedNewIdb, namespace: 'polluted-new', forwardArchiveFetch: true });
  const { conn: connD, states: statesD } = openConn(harnessD);
  await connD.poll();
  await until(() => statesD.at(-1)?.library.length === 6, '未游玩旧档完成初始术库清理');
  assert.equal(statesD.at(-1).library.length, 6);
  assert.equal(statesD.at(-1).profile.equipped.q, 'seed-fire');
  assert.equal(statesD.at(-1).profile.equipped.e, 'seed-wind');
  await connD.close();
});

/** 运行实际 Worker 入口，并收集发给页面的状态。 */
function connectWorker(t, harness, options = {}) {
  const states = [];
  const conn = createConnection({ getInput: () => ({}), inWorld: () => false, receive: state => states.push(state),
    status: () => {}, WorkerImpl: harness.MockWorker, namespace: harness.namespace, ...options });
  t.after(() => conn.close());
  return { conn, states };
}

test('云请求挂起时已出首帧，超时标记待迁移；重开后只备份云档且保留玩家新进度', async t => {
  const indexedDBImpl = new TestIndexedDB(), namespace = 'retry-archive';
  const harness = workerHarness(t, { namespace, indexedDBImpl, fallbackTimer: true,
    archiveFetch: (url, { signal }) => new Promise((_, reject) =>
      signal.addEventListener('abort', () => reject(signal.reason), { once: true })) });
  const { conn, states } = connectWorker(t, harness);
  await conn.poll();
  assert.equal(conn.mode, 'local');
  assert.equal(states.at(-1).location, 'camp');
  const store = harness.openStore();
  t.after(() => store.close());
  assert.equal(await store.getMeta('cloudMigrationPending'), null);
  const weapon = await post('weapon', { weapon: 'greatsword' });
  assert.equal(weapon.persisted, true);
  const snapshot = await store.getMeta(archiveKey);
  assert.equal(JSON.parse(snapshot.profileState).weapon, 'greatsword');
  async function waitMeta(key) {
    const deadline = performance.now() + 5500;
    while (!(await store.getMeta(key)) && performance.now() < deadline) await delay(10);
    assert.equal(await store.getMeta(key), true);
  }
  await waitMeta('cloudMigrationPending');
  assert.equal(await store.getMeta('cloudMigrated'), null);
  await conn.close();
  const cloud = { ...snapshot, profileState: JSON.stringify({ ...JSON.parse(snapshot.profileState), weapon: 'balanced' }) };
  const retry = workerHarness(t, { namespace, indexedDBImpl, archiveFetch: () => Response.json({ hasArchive: true, snapshot: cloud }) });
  const { conn: reopened } = connectWorker(t, retry);
  await reopened.poll();
  await waitMeta('cloudMigrated');
  assert.equal(await store.getMeta('cloudMigrationPending'), null);
  assert.deepEqual(await store.getMeta('cloudArchiveBackup'), cloud);
  assert.equal(JSON.parse((await store.getMeta(archiveKey)).profileState).weapon, 'greatsword');
});

test('空或损坏的备份在替换前拒绝；仅内存模式仍可换武器并报告写入状态', async t => {
  const harness = workerHarness(t, { indexedDBImpl: null });
  const { conn } = connectWorker(t, harness);
  await conn.poll();
  const result = await post('weapon', { weapon: 'greatsword' });
  assert.equal(result.ok, true);
  assert.equal(result.backend, 'memory');
  assert.equal(result.persisted, false);
  assert.ok(result.degradedReason);
  const transport = conn.activeTransport;
  const backup = await transport.exportBackup();
  for (const invalid of [null, undefined, {}, { version: 1 }, { ...backup.meta[archiveKey], chunks: 3 }]) {
    await assert.rejects(transport.importBackup({ ...backup, meta: { [archiveKey]: invalid } }), /快照格式无效/);
    assert.deepEqual((await transport.exportBackup()).meta, backup.meta);
  }
  assert.equal((await transport.flushSave()).saved, false);
  await transport.action('enter',{id:'T1'});
  await assert.rejects(transport.action('save',{}),/尚未写入本地存档/);
});

test('会话启动、后台刷盘、同档崩溃重启及再次失败后的服务端通知', async t => {
  const sessionId = 'cloud-page';
  const harness = workerHarness(t, { namespace: 'session:' + sessionId });
  const store = harness.openStore();
  t.after(() => store.close());
  const document = new EventTarget(), win = new EventTarget(), modes = [];
  win.CustomEvent = CustomEvent;
  const previous = { document: globalThis.document, window: globalThis.window };
  Object.assign(globalThis, { document, window: win });
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete globalThis[key];
      else globalThis[key] = value;
    }
  });
  win.addEventListener('ashwood:sim-mode', event => modes.push(event.detail));
  t.mock.method(globalThis, 'fetch', async path => Response.json(path === '/api/session/status' ? { sessionId }
    : { _order: 1, _generation: 1, epoch: 1, location: 'camp', sessionId }));
  const callbacks = [];
  const { conn, states } = connectWorker(t, harness, { namespace: undefined, onModeChange: (...args) => callbacks.push(args) });
  await conn.poll();
  await post('weapon', { weapon: 'greatsword' });
  const { rev } = await store.getSnapshotRecord(archiveKey);
  document.hidden = true;
  document.dispatchEvent(new Event('visibilitychange'));
  await delay(15);
  assert.ok((await store.getSnapshotRecord(archiveKey)).rev > rev);
  harness.workers[0].onerror({ message: '第一次中断' });
  await until(() => harness.workers.length === 2 && conn.connected, '从同一命名空间重启');
  assert.equal(states.at(-1).profile.weapon, 'greatsword');
  assert.deepEqual(modes, []);
  harness.workers[1].onerror({ message: '再次中断' });
  await until(() => conn.mode === 'server' && conn.connected, '切入服务端');
  assert.deepEqual(modes, [{ mode: 'server', reason: 'worker-runtime' }]);
  assert.equal(callbacks[0][1].reason, 'worker-runtime');
});

test('绑定会话后先刷盘再切档，页面卸载信标不会写到新账号', async t => {
  const namespace = 'session:old';
  const harness = workerHarness(t, { namespace, archiveFetch: (path) => {
    assert.equal(path, '/api/session/archive?expectedSessionId=old');
    return Response.json({ hasArchive: false, sessionId: 'old' });
  } });
  const store = harness.openStore(), nativeBeacons = [];
  t.after(() => store.close());
  const oldWindow = globalThis.window;
  globalThis.window = { navigator: { sendBeacon: (...args) => nativeBeacons.push(args) } };
  t.after(() => { if (oldWindow === undefined) delete globalThis.window; else globalThis.window = oldWindow; });
  let revBeforeSwitch;
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (url === '/api/session/status') return Response.json({ sessionId: 'old' });
    assert.equal(url, '/api/session/switch');
    assert.equal(options.headers['X-Ashwood-Session'], 'old');
    const record = await store.getSnapshotRecord(archiveKey);
    assert.ok(record.rev > revBeforeSwitch);
    assert.equal(JSON.parse(record.snapshot.profileState).weapon, 'greatsword');
    return Response.json({ ok: true, sessionId: 'new' });
  });
  const { conn } = connectWorker(t, harness, { namespace: undefined });
  await conn.poll();
  await post('weapon', { weapon: 'greatsword' });
  revBeforeSwitch = (await store.getSnapshotRecord(archiveKey)).rev;
  await post('session/switch', { roomCode: 'some-other-room' });
  assert.equal(harness.workers[0].terminated, true);
  assert.equal(conn.activeTransport, null);
  globalThis.window.navigator.sendBeacon('/api/input', '{}');
  globalThis.window.navigator.sendBeacon('/api/save', '{}');
  await delay(0);
  assert.deepEqual(nativeBeacons, []);
});

test('同命名空间收到其他窗口的修订广播后锁住旧写者', async t => {
  const indexedDBImpl = new TestIndexedDB(), namespace = 'multi-tab';
  const oldWindow = globalThis.window;
  globalThis.window = { BroadcastChannel };
  t.after(() => { if (oldWindow === undefined) delete globalThis.window; else globalThis.window = oldWindow; });
  const a = workerHarness(t, { namespace, indexedDBImpl });
  const b = workerHarness(t, { namespace, indexedDBImpl });
  const store = a.openStore();
  t.after(() => store.close());
  await store.setMeta('cloudMigrated', true);
  const first = connectWorker(t, a);
  await first.conn.poll();
  const second = connectWorker(t, b);
  await second.conn.poll();
  await post('weapon', { weapon: 'greatsword' });
  await until(() => first.states.at(-1)?.message.includes('已在其他窗口更新'), '旧窗口收到冲突提示');
  const rev = (await store.getSnapshotRecord(archiveKey)).rev;
  const status = await first.conn.activeTransport.flushSave();
  assert.equal(status.conflict, true);
  assert.equal(status.persisted, false);
  await first.conn.close();
  assert.equal((await store.getSnapshotRecord(archiveKey)).rev, rev);
  assert.equal(JSON.parse((await store.getMeta(archiveKey)).profileState).weapon, 'greatsword');
});

test('恢复旧档只对缺失的装备字段按术库补齐，保留卸空和自创槽位', async t => {
  const seedSpells = fixtures.get('/sim/fixtures/seed-spells.json');
  const library = [{ ...seedSpells[0], id: 'custom-player' }, seedSpells[1]];
  const initial = new MemoryStore();
  t.after(() => initial.close());
  initial.saveLibrary(library);
  const profile = new Profile(initial).state;
  for (const [equipped, expected] of [
    [undefined, { q: 'custom-player', e: library[1].id }],
    [null, { q: 'custom-player', e: library[1].id }],
    [{}, {}],
    [{ q: null, e: null }, { q: null, e: null }],
    [{ q: 'generated-6177fa70-d119-495b-b5ec-3d8203675fea', e: 'custom-player' }, { q: null, e: 'custom-player' }],
  ]) {
    initial.saveProfileState({ ...profile, equipped });
    const harness = workerHarness(t);
    const store = harness.openStore();
    await store.setMeta(archiveKey, initial.exportSnapshot());
    await store.setMeta('cloudMigrated', true);
    const { conn, states } = connectWorker(t, harness);
    await conn.poll();
    assert.deepEqual(states.at(-1).profile.equipped, expected);
    await conn.close();
    await store.close();
  }
});

test('内存事务按写入路径撤销，嵌套导入和发布钩子共同回滚', t => {
  const store = new MemoryStore();
  t.after(() => store.close());
  for (const id of ['one', 'two', 'three']) {
    store.createWorld(id, id, 'seed');
    store.visit(id, '0,0');
    store.checkpoint(store.world(id), { tag: 'before' }, [
      { id: 'target', x: 2, y: 2, hp: 5, kind: 'rusher' },
    ], [['0,0', { tag: 'before' }]]);
  }
  const before = store.exportSnapshot(), location = store.savedLocation, baselines = structuredClone(store.baselines);
  const imported = new MemoryStore().exportSnapshot();
  const clone = structuredClone;
  t.mock.method(globalThis, 'structuredClone', value => {
    assert.ok(!(value?.worlds instanceof Map), '局部事务不复制整库');
    return clone(value);
  });
  assert.throws(() => store.transaction(() => {
    store.markSkillRemoval('old');
    store.finishSkillRemoval('one', 'old');
    store.resetWorld('two');
    store.setMetadata('staging', 'working');
    store.saveLibrary([]);
    store.setChunkGen('one', '0,0', GENERATOR_VERSION_V4, 1);
    store.saveWorldBlueprintRevision('one', { title: '新修订' });
    store.transaction(() => {
      store.cleanSkillRows('before', 'one', () => ({ tag: 'updated' }));
      store.checkpoint(store.world('one'), {}, [], [['0,0', {}]], null, ['target']);
      store.saveProfileState({ tier: 3 });
      store.appendLedger({ rp: 3 });
      store.importSnapshot(imported);
      store.createWorld('temp', '临时', 'seed');
      store.appendLedger({ salvage: 7 });
    });
    throw Error('中断');
  }), /中断/);
  assert.deepEqual(store.exportSnapshot(), before);
  assert.deepEqual(store.baselines, baselines);
  assert.equal(store.savedLocation, location);
});

test('账本在新增、备份恢复与读取时提供有限数值及文本', () => {
  const store = new MemoryStore();
  store.appendLedger({ at: 42, kind: true, rp: '12.5', salvage: 'Infinity', note: {} });
  const snapshot = store.exportSnapshot();
  snapshot.ledger.push({ seq: 2, at: null, kind: 4, rp: '恶意', salvage: '-3', note: ['文本'] });
  store.importSnapshot(snapshot);
  assert.deepEqual(store.listLedger(), [
    { seq: 2, at: '', kind: '4', rp: 0, salvage: -3, note: '文本' },
    { seq: 1, at: '42', kind: 'true', rp: 12.5, salvage: 0, note: '[object Object]' },
  ]);
  assert.equal(typeof store.exportSnapshot().ledger[1].rp, 'number');
});

function openCloudConnection(t, harness, options = {}) {
  const connection = createConnection({ getInput: () => ({}), inWorld: () => false,
    receive: () => {}, status: () => {}, WorkerImpl: harness.MockWorker,
    namespace: harness.namespace, startTier: 3, remotePollMs: 30, ...options });
  t.after(() => connection.close());
  return connection;
}

test('云单前已落盘预留，响应丢失后重开对账，旧版本与局部缺项均不退款', async t => {
  const harness = workerHarness(t), store = harness.openStore();
  t.after(() => store.close());
  let id, reads = 0, version = 10, full = false, rejectOrder = false, orders = 0;
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (url === '/api/state') {
      reads++;
      return Response.json({ researchVersion: version, researchFull: full, research: { jobs: [] } });
    }
    assert.equal(url, '/api/research');
    orders++;
    id = JSON.parse(options.body).reservationId;
    assert.equal(JSON.parse((await store.getMeta(archiveKey)).profileState).researchReservations[id].status, 'reserved');
    if (rejectOrder) return Response.json({ error: '校验失败' }, { status: 422 });
    throw new Error('响应丢失');
  });
  let connection = openCloudConnection(t, harness);
  await connection.poll();
  const submit = () => post('research', { request: '显示一道标记' });
  const starting = harness.game.profile.state.researchPoints;
  await Promise.all([assert.rejects(submit(), /响应丢失/), assert.rejects(submit(), /响应丢失/)]);
  assert.equal(orders, 1);
  const originalId = id;
  await assert.rejects(submit(), /响应丢失/);
  assert.equal(orders, 2);
  assert.equal(id, originalId);
  assert.equal(harness.game.profile.state.researchPoints, starting - 10);
  await connection.close();
  connection = openCloudConnection(t, harness);
  await connection.poll();
  await until(() => reads && harness.game.store.getMetadata('lastResearchVersion') === 10, '重开后主动拉取研究状态');
  const status = () => harness.game.profile.state.researchReservations[id].status;
  assert.equal(status(), 'reserved');
  await connection.activeTransport.syncRemote({ remoteMeta: {
    researchVersion: 9, research: { jobs: [{ reservationId: id, status: 'failed' }] },
  } });
  assert.equal(status(), 'reserved');
  version = 9;
  full = true;
  let before = reads;
  await until(() => reads > before, '收到乱序全量响应');
  assert.equal(status(), 'reserved');
  version = 10;
  before = reads;
  await until(() => reads > before, '收到同版本全量响应');
  assert.equal(status(), 'reserved');
  version = 11;
  await until(() => status() === 'refunded', '更新的权威全量响应结算缺失任务');
  assert.equal(harness.game.profile.state.researchPoints, starting);
  rejectOrder = true;
  await assert.rejects(submit(), /校验失败/);
  assert.equal(JSON.parse((await store.getMeta(archiveKey)).profileState).researchReservations[id].status, 'refunded');
  assert.equal(harness.game.profile.state.researchPoints, starting);
});

test('等待蓝图及等待 ACK 时均可刷新，409 重取后仍只写目标世界一次', async t => {
  const harness = workerHarness(t), store = harness.openStore();
  t.after(() => store.close());
  const blueprint = { id: 'bp-reload', title: '折转遗迹', prompt: '折转', ruinSpecs: validRuinSpecs() };
  let ready = false, conflict = true, leased = false, allowAck = false, acked = false, attempts = 0;
  const forge = () => ({ status: ready ? 'idle' : 'forging', readyCount: Number(ready && !leased && !acked), leasedCount: Number(leased && !acked) });
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (url === '/api/forge-blueprint') {
      blueprint.blueprintTargetId = JSON.parse(options.body).blueprintTargetId;
      return Response.json({ blueprintForge: forge() });
    }
    if (url === '/api/state') return Response.json({ sessionId: conflict ? 'old' : 'new', blueprintForge: forge() });
    assert.equal(url, '/api/blueprint-consume');
    const data = JSON.parse(options.body);
    if (data.lease) {
      if (conflict) { conflict = false; return Response.json({}, { status: 409 }); }
      leased = true;
      return Response.json({ deliveryId: blueprint.id, blueprint, blueprintForge: forge() });
    }
    assert.deepEqual(data, { ackDeliveryId: blueprint.id });
    const saved = MemoryStore.fromSnapshot(await store.getMeta(archiveKey));
    assert.equal(saved.getWorldBlueprint('reload-world').id, blueprint.id);
    assert.deepEqual(await store.getMeta('pendingBlueprintWorlds'), []);
    assert.deepEqual(await store.getMeta('blueprintReceipts'), [blueprint.id]);
    attempts++;
    if (!allowAck) return Response.json({}, { status: 503 });
    acked = true;
    return Response.json({ ok: true, blueprintForge: forge() });
  });
  let connection = openCloudConnection(t, harness);
  await connection.poll();
  harness.game.profile.state.trials.T5 = { cleared: true };
  harness.game.profile.persist();
  await post('create', { id: 'reload-world', seed: 'audit-ashwood', blueprintPrompt: blueprint.prompt });
  assert.ok(blueprint.blueprintTargetId);
  assert.deepEqual(await store.getMeta('pendingBlueprintWorlds'), [
    { worldId: 'reload-world', prompt: blueprint.prompt, targetId: blueprint.blueprintTargetId },
  ]);
  await connection.activeTransport.syncRemote({ delivery: { blueprint: { id: 'other', prompt: blueprint.prompt, blueprintTargetId: null } } });
  assert.equal(harness.game.store.world('reload-world').blueprint_rev, 1);
  const old = structuresFor('audit-ashwood', { version: GENERATOR_VERSION_V4, worldKind: 'persistent', blueprintRev: 1 })
    .find(item => item.id === 'ruin-skybridge');
  const core = old.anchors.find(anchor => anchor.id.endsWith(':device-core'));
  Object.assign(harness.game.runtime.player, { x: core.x, y: core.y });
  harness.game.syncChunks();
  await post('save');
  await connection.close();
  ready = true;
  connection = openCloudConnection(t, harness);
  await connection.poll();
  await until(() => attempts > 0, '409 后重新取得租约并落盘');
  const revision = harness.game.store.world('reload-world').blueprint_rev;
  assert.equal(harness.game.store.getWorldBlueprint('reload-world').lockedRuins[old.id].rev, 1);
  await connection.close();
  allowAck = true;
  connection = openCloudConnection(t, harness);
  await connection.poll();
  await until(() => acked, '重开后补发 ACK');
  await connection.close();
  assert.deepEqual(await store.getMeta('blueprintReceipts'), []);
  assert.equal(MemoryStore.fromSnapshot(await store.getMeta(archiveKey)).world('reload-world').blueprint_rev, revision);
});

test('已验证续作可在零 RP 下提交，且不生成新预留', async t => {
  const harness = workerHarness(t);
  const connection = openCloudConnection(t, harness);
  await connection.poll();
  harness.game.profile.state.researchPoints = 0;
  harness.game.profile.persist();
  const routes = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    routes.push(url);
    if (url.endsWith('-check')) return Response.json({ verified: true, jobId: 'existing', mode: 'create' });
    const data = JSON.parse(options.body);
    assert.equal(data.verifiedOnly, true);
    assert.equal(data.reservationId, undefined);
    return Response.json({ ok: true, jobId: 'existing', researchVersion: 1, research: { jobs: [] } });
  });
  await post('research-resume', { jobId: 'existing' });
  assert.deepEqual(routes, ['/api/research-resume-check', '/api/research-resume']);
  assert.deepEqual(harness.game.profile.state.researchReservations ?? {}, {});
});

test('连续输入与防抖中的动作不导出存档，刷盘只克隆变更的蓝图池', async t => {
  let archives = 0, pools = 0;
  const harness = workerHarness(t, { observeEngine(engine) {
    const archive = engine.exportArchive, pool = engine.exportBlueprintPool;
    engine.exportArchive = () => { archives++; return archive(); };
    engine.exportBlueprintPool = () => { pools++; return pool(); };
  } });
  const connection = openCloudConnection(t, harness);
  await connection.poll();
  await post('enter', { id: 'T1' });
  archives = pools = 0;
  for (const paused of [true, false, true]) {
    await post('input', {});
    await post('pause', { paused });
  }
  assert.deepEqual([archives, pools], [0, 0]);
  await connection.activeTransport.flushSave();
  assert.deepEqual([archives, pools], [1, 0]);
  await connection.activeTransport.syncRemote({ queuedBlueprint: { id: 'pool-change' } });
  assert.deepEqual([archives, pools], [2, 1]);
});

test('本地 Worker 默认未传 onArchive 时不向主线程序列化拷贝 archive 载荷，显式监听时才发送', async t => {
  const harness = workerHarness(t, { namespace: 'no-archive-copy' });
  const wrapSpy = (postedTypes) => class SpyWorker extends harness.MockWorker {
    constructor(url, opts) {
      super(url, opts);
      const origPost = this.self.postMessage;
      this.self.postMessage = data => {
        postedTypes.push(data?.type);
        return origPost(data);
      };
    }
  };

  const silentTypes = [];
  const t1 = createLocalSimTransport({
    WorkerImpl: wrapSpy(silentTypes),
    namespace: 'no-archive-copy-1',
  });
  t.after(() => t1.stop());
  await t1.start();
  await t1.action('enter', { id: 'T1' });
  await t1.flushSave();
  assert.equal(silentTypes.includes('archive'), false, '默认未传 onArchive 时 Worker 不应向主线程拷贝发送 archive');
  await t1.stop();

  const received = [];
  const emitTypes = [];
  const t2 = createLocalSimTransport({
    WorkerImpl: wrapSpy(emitTypes),
    namespace: 'no-archive-copy-2',
    onArchive: snap => received.push(snap),
  });
  t.after(() => t2.stop());
  await t2.start();
  await t2.action('enter', { id: 'T1' });
  await t2.flushSave();
  assert.equal(emitTypes.includes('archive'), true, '显式传入 onArchive 时应发送 archive 事件');
  assert.ok(received.length >= 1);
});

test('正式世界的显式保存与备份等待 IDB 提交，自动检查点相同也刷新', async t => {
  const db=new TestIndexedDB(), harness=workerHarness(t,{indexedDBImpl:db});
  const transport=createLocalSimTransport({WorkerImpl:harness.MockWorker,namespace:harness.namespace});
  t.after(()=>transport.stop());await transport.start({cloudUnavailable:true});
  await transport.action('enter',{id:'T1'});
  await transport.action('pause',{paused:true});
  const store=harness.openStore();t.after(()=>store.close());
  for (const operation of ['save','backup']) {
    const game=harness.game;
    game.runtime.player.x+=.25;
    const expected=game.runtime.player.x;
    if(operation==='save'){game.save();assert.equal(game.save(),false);}
    const entered=Promise.withResolvers(), release=Promise.withResolvers();
    db.beforeCommit=()=>{entered.resolve();return release.promise;};
    let done=false;
    const result=(operation==='save'?transport.action('save',{}):transport.exportBackup()).then(value=>{done=true;return value;});
    try {
      await Promise.race([entered.promise,result]);
      assert.equal(done,false,'提交前不能报告成功');
    }finally{release.resolve();delete db.beforeCommit;}
    const body=await result;
    const snapshot=operation==='save'?await store.getMeta(archiveKey):body.meta[archiveKey];
    if(operation==='save')assert.equal(body.saved,true);
    assert.equal(MemoryStore.fromSnapshot(snapshot).world('T1').state.player.x,expected);
  }
});

test('蓝图交付元数据先验后替换，损坏备份保留全档，旧档缺字段可补齐', async t => {
  const harness=workerHarness(t),transport=createLocalSimTransport({WorkerImpl:harness.MockWorker,namespace:harness.namespace});
  t.after(()=>transport.stop());await transport.start({cloudUnavailable:true});
  await transport.action('weapon',{weapon:'greatsword'});
  const backup=await transport.exportBackup();
  for(const fields of [{pendingBlueprintWorlds:null},{pendingBlueprintWorlds:[{}]},
    {pendingBlueprintWorlds:[{worldId:'a',prompt:'词条',targetId:2}]},{blueprintReceipts:'x'},
    {blueprintReceipts:[null]},{blueprintPool:[null]}]){
    await assert.rejects(transport.importBackup({...backup,meta:{...backup.meta,...fields}}),/蓝图/);
    assert.deepEqual((await transport.exportBackup()).meta,backup.meta);
  }
  delete backup.meta.pendingBlueprintWorlds;delete backup.meta.blueprintReceipts;
  await transport.importBackup(backup);
  const restored=await transport.exportBackup();
  assert.deepEqual(restored.meta.pendingBlueprintWorlds,[]);assert.deepEqual(restored.meta.blueprintReceipts,[]);
});

test('迟到云档保留为备份，靶场原引擎继续本场；暂停跳过快照直到版本变化', async t => {
  const cloud=Promise.withResolvers();let engine;
  const harness=workerHarness(t,{archiveFetch:()=>cloud.promise,observeEngine:e=>{engine=e;}});
  const transport=createLocalSimTransport({WorkerImpl:harness.MockWorker,namespace:harness.namespace});
  t.after(()=>transport.stop());await transport.start();
  const archived=await transport.exportArchive();
  await transport.action('trial-range',{mode:'equipped'});
  const game=harness.game, local=engine, id=game.runtime.mission.runId;
  cloud.resolve(Response.json({hasArchive:true,snapshot:archived}));
  const store=harness.openStore();t.after(()=>store.close());
  for(let i=0;i<100&&!await store.getMeta('cloudMigrated');i++)await delay(10);
  assert.deepEqual(await store.getMeta('cloudArchiveBackup'),archived);
  assert.equal((await transport.getState()).mission.runId,id);
  await transport.action('pause',{paused:true});local.buildStreamFrame({force:true});
  const snapshots=t.mock.method(game,'snapshot');
  for(let i=0;i<60;i++)assert.equal(local.tick(),null);
  assert.equal(snapshots.mock.callCount(),0);
  local.setRemoteMeta({research:{jobs:[]},researchVersion:33});
  assert.ok(local.tick());assert.equal(snapshots.mock.callCount(),1);
  game.message+='！';assert.ok(local.tick());
  await transport.action('pause',{paused:false});assert.ok(local.tick());
});

test('队列取消只撤销未执行的动作，提交中的动作返回实际结果', async t => {
  const db=new TestIndexedDB(),h=workerHarness(t,{indexedDBImpl:db});
  const transport=createLocalSimTransport({WorkerImpl:h.MockWorker});
  t.after(()=>transport.stop());await transport.start({cloudUnavailable:true});
  await transport.action('weapon',{weapon:'balanced'});
  const entered=Promise.withResolvers(), release=Promise.withResolvers();
  db.beforeCommit=()=>{entered.resolve();return release.promise;};
  const first=new AbortController(),second=new AbortController();
  const running=transport.action('weapon',{weapon:'greatsword'},{},{signal:first.signal});
  try {
    await entered.promise;
    const queued=transport.action('weapon',{weapon:'rapier'},{},{signal:second.signal});
    second.abort();first.abort();
    await assert.rejects(queued,{name:'AbortError'});
  }finally{delete db.beforeCommit;release.resolve();}
  assert.equal((await running).persisted,true);assert.equal(h.game.profile.state.weapon,'greatsword');
});

test('stop 优先唤醒权威移动等待，等最终检查点提交后确认', async t => {
  const db=new TestIndexedDB(),h=workerHarness(t,{indexedDBImpl:db});
  const transport=createLocalSimTransport({WorkerImpl:h.MockWorker,namespace:h.namespace});
  t.after(()=>transport.stop());await transport.start({cloudUnavailable:true});
  await transport.action('enter',{id:'T1'});
  const game=h.game,w=game.runtime,packet={epoch:game.movement.epoch,session:'wait',claim:true,baseSession:null,commands:[]};
  await transport.action('input',{movement:packet});
  w.player.cooldowns.melee=w.time+100;w.player.x+=.3;
  const expected=w.player.x;
  const action=transport.action('attack',{movement:{...packet,actionId:1,actions:[{type:'attack',id:1,seq:0,target:{x:17,y:28}}]}});
  await until(()=>game.movementWaiters?.size===1,'动作进入真实冷却等待');
  const entering=Promise.withResolvers(),release=Promise.withResolvers();
  db.beforeCommit=()=>{entering.resolve();return release.promise;};
  let done=false;const stopping=transport.stop().then(result=>{done=true;return result;});
  try{
    await entering.promise;
    assert.equal((await action).inputAccepted,false);assert.equal(game.movementWaiters.size,0);assert.equal(done,false);
    await assert.rejects(transport.action('camp',{}),/未运行/);
  }finally{delete db.beforeCommit;release.resolve();}
  assert.equal((await stopping).saved,true);
  const store=h.openStore();t.after(()=>store.close());
  assert.equal(MemoryStore.fromSnapshot(await store.getMeta(archiveKey)).world('T1').state.player.x,expected);
});
