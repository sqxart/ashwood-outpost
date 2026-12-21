import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import vm from 'node:vm';
import { initAbilityRuntime } from '../ability.mjs';
import { createDebouncedSaver, createLocalIdbStore } from '../public/local-idb-store.mjs';
import { createArchivePersistence, createLocalSimEngine } from '../public/local-sim-core.mjs';
import { applySnapshotChanges, mergeSnapshot } from '../public/snapshot.mjs';
import { GENERATOR_VERSION_V4 } from '../src/generator.mjs';
import { MemoryStore } from '../src/memory-store.mjs';
import { chunkOptionsForWorld, isMission } from '../src/missions.mjs';
import { listSimSystems, unregisterSimSystem } from '../src/sim-hooks.mjs';
import { encodeSnapshot, findSnapshot, snapshotGeneration } from '../src/snapshot-encoder.mjs';
import { ensureStationEvolution, revertLocalStationProtocol } from '../src/station-evolution.mjs';
import { setTrialManuals } from '../src/trial-manuals.mjs';
import { registerWorldSystems, setWorldFixtures, StreamingWorld } from '../src/world.mjs';
import { startTestServer, stopTestChild } from './verify-process.mjs';

/** 递归下载实际分发的模块，使用浏览器全局环境链接并求值。 */
async function checkHttpGraph(base) {
  const workerPath = '/local-sim-worker.mjs';
  const generatorPath = '/sim/src/generator.mjs';
  const courtyardPath = '/sim/src/trial-courtyards.mjs';
  const stageTwoPaths = ['/sim/ability.mjs', '/sim/trial.mjs', '/sim/src/spell-share.mjs', '/sim/src/trial-manuals.mjs', '/sim/src/world.mjs',
    '/sim/src/memory-store.mjs', '/sim/src/snapshot-encoder.mjs', '/sim/src/missions.mjs',
    '/sim/src/station-evolution.mjs', '/sim/src/economy.mjs', '/sim/world.mjs'];
  const paths = [workerPath, generatorPath, courtyardPath, ...stageTwoPaths];
  const context = vm.createContext({
    URL, TextEncoder, TextDecoder, structuredClone, setTimeout, clearTimeout, crypto: globalThis.crypto, self: {},
  });
  const modules = new Map();
  const resolve = (specifier, parent) => {
    assert.match(specifier, /^(?:\.{1,2}\/|\/sim\/)/, `${parent} 导入 ${specifier}`);
    const url = new URL(specifier, parent);
    assert.equal(url.origin, base, parent);
    if (new URL(parent).pathname.startsWith('/sim/')) assert.ok(url.pathname.startsWith('/sim/'), url.href);
    return url.href;
  };
  async function importModuleDynamically(specifier, parent) {
    const url = resolve(specifier, parent.identifier);
    if (parent.identifier === base + generatorPath) {
      assert.equal(specifier, './trial-courtyards.mjs');
      assert.equal(url, base + courtyardPath);
      assert.equal(context.process?.versions?.node, 'browser-sim');
    } else {
      assert.equal(parent.identifier, base + workerPath);
      if (specifier === generatorPath) {
        assert.equal(context.process?.versions?.node, 'browser-sim');
      } else {
        assert.ok(stageTwoPaths.includes(specifier), `${parent.identifier} 动态导入 ${specifier}`);
        assert.equal(Object.hasOwn(context, 'process'), false);
        assert.equal(modules.get(base + generatorPath).status, 'evaluated');
      }
    }
    const module = modules.get(url);
    await module.evaluate();
    return module;
  }
  async function scan(url) {
    if (modules.has(url)) return;
    const response = await fetch(url);
    assert.equal(response.status, 200, url);
    let source = await response.text();
    // 在测试中直接调用实际的 Worker 依赖加载器，无需初始化 QuickJS 和存档。
    if (url === base + workerPath) source += '\nexport { loadSimDeps };\n';
    const module = new vm.SourceTextModule(source, {
      context, identifier: url,
      initializeImportMeta: meta => { meta.url = url; },
      importModuleDynamically,
    });
    modules.set(url, module);
    for (const { specifier } of module.moduleRequests) await scan(resolve(specifier, url));
  }
  const root = `${base}/`;
  for (const path of paths) await scan(new URL(path, root).href);
  const entry = new vm.SourceTextModule(paths.map(path => `import '.${path}';`).join('\n'), {
    context, identifier: root,
  });
  await entry.link((specifier, parent) => modules.get(resolve(specifier, parent.identifier)));
  const worker = modules.get(base + workerPath);
  await worker.evaluate();
  assert.equal(typeof context.self.onmessage, 'function');
  const deps = worker.namespace.loadSimDeps();
  assert.equal(worker.namespace.loadSimDeps(), deps);
  await deps;
  assert.equal(Object.hasOwn(context, 'process'), false);
  await entry.evaluate();
  const generatorNamespace = modules.get(base + generatorPath).namespace;
  const [courtyard] = generatorNamespace.structuresFor('trial-T1', {
    version: generatorNamespace.GENERATOR_VERSION_V4, worldKind: 'trial',
  });
  assert.ok(courtyard.anchors.some(anchor => anchor.id === 'outpost:t1-rod'));
  for (const module of modules.values()) assert.equal(module.status, 'evaluated', module.identifier);
}

test('实际 HTTP 白名单覆盖本地模拟依赖图，Node 后端与基线夹具仍返回 403', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'ashwood-batch3-'));
  let server;
  t.after(async () => {
    try { await stopTestChild(server?.child); }
    finally { await rm(dir, { recursive: true, force: true }); }
  });
  server = await startTestServer(dir);
  for (const file of ['chunk-key', 'crypto-compat', 'inspection-adapter', 'memory-store', 'station-evolution']) {
    const response = await fetch(`${server.base}/sim/src/${file}.mjs`);
    assert.equal(response.status, 200, file);
    assert.ok((await response.text()).length > 0, file);
  }
  const library = await fetch(`${server.base}/sim/fixtures/library.json`);
  assert.equal(library.status, 200);
  assert.ok((await library.json()).length > 0);
  for (const path of ['/sim/fixtures/trace-baseline.json', '/sim/src/store.mjs']) {
    const response = await fetch(server.base + path);
    assert.equal(response.status, 403, path);
    await response.json();
  }

  if (vm.SourceTextModule) await checkHttpGraph(server.base);
  else {
    const source = `import assert from 'node:assert/strict'; import vm from 'node:vm';
      await (${checkHttpGraph})(process.argv[1]);`;
    await promisify(execFile)(process.execPath, ['--experimental-vm-modules', '--input-type=module', '-e', source, server.base],
      { timeout: 15000, windowsHide: true });
  }
});

function decodeFrames() {
  const states = new Map();
  let previous, deltaCount = 0;
  return {
    accept(frame) {
      if (!frame) return previous;
      let base = previous;
      let raw = frame;
      if (frame._delta) {
        base = states.get(frame._base);
        assert.ok(base, `缺少快照基线 ${frame._base}`);
        raw = applySnapshotChanges(base, frame._delta);
        deltaCount++;
      }
      previous = mergeSnapshot(base, raw);
      states.set(frame._order, previous);
      return previous;
    },
    get deltaCount() { return deltaCount; },
  };
}

const cursorFor = (frame, state) => ({
  base: frame._order, since: state.epoch, profileVersion: state.profileVersion,
  researchVersion: state.researchVersion, generation: snapshotGeneration,
});

test('本地模拟推进权威位移、合并增量帧与动作回包，并恢复法术和世界存档', async t => {
  const existing = new Set(listSimSystems().map(system => system.id));
  let game;
  class ObservableWorld extends StreamingWorld {
    constructor(...args) { super(...args); game = this; }
  }
  const deps = { registerWorldSystems, StreamingWorld: ObservableWorld, MemoryStore, encodeSnapshot,
    findSnapshot, snapshotGeneration, initAbilityRuntime, setWorldFixtures, setTrialManuals,
    isMission, GENERATOR_VERSION_V4, chunkOptionsForWorld, revertLocalStationProtocol };
  const engine = createLocalSimEngine(deps, { startTier: 3 });
  t.after(() => {
    engine.dispose();
    for (const system of listSimSystems()) if (!existing.has(system.id)) unregisterSimSystem(system.id);
  });
  const research = { status: 'running', stage: '试演', jobs: [] };
  engine.init({ remoteMeta: { research, researchVersion: 4, blueprintForge: { status: 'idle' } } });
  const http = decodeFrames(), stream = decodeFrames();
  const campFrame = engine.getState().data, camp = http.accept(campFrame);
  assert.equal(camp.location, 'camp');
  assert.deepEqual(camp.research, research);
  assert.equal(engine.snapshotPayload(cursorFor(campFrame, camp)).research, null);
  const stale = engine.getState({ ...cursorFor(campFrame, camp), generation: snapshotGeneration - 1 }).data;
  assert.equal(stale._generation, snapshotGeneration);
  assert.deepEqual(stale.research, research);
  assert.ok(stale.profile);
  stream.accept(engine.tick());
  assert.equal(engine.tick(), null);
  engine.setRemoteMeta({ blueprintForge: { status: 'running' } });
  assert.equal(stream.accept(engine.tick()).blueprintForge.status, 'running');
  engine.setRemoteMeta({ research: { status: 'ready' }, researchVersion: 5 });
  assert.equal(stream.accept(engine.tick()).research.status, 'ready');

  assert.equal((await engine.handleAction('enter', { id: 'T1' })).archiveDirty, true);
  let frame = engine.getState(cursorFor(campFrame, camp)).data;
  let state = http.accept(frame);
  const start = stream.accept(engine.tick());
  assert.equal(start.mission.id, 'T1');
  const movement = {
    epoch: start.movement.epoch, session: 'batch3', baseSession: null, claim: true,
    commands: Array.from({ length: 10 }, (_, index) => ({ seq: index + 1, x: 0, y: -1, dt: 1 / 30 })),
  };
  const input = await engine.handleAction('input', { movement }, { inline: true });
  assert.deepEqual(Object.keys(input.body), ['ok', 'inputAccepted', 'movement']);
  assert.equal(input.body.inputAccepted, true);
  assert.equal(input.archiveDirty, false);
  let moved;
  for (const command of movement.commands) moved = stream.accept(engine.tick(command.dt));
  assert.equal(moved.movement.ack, 10);
  assert.ok(Math.hypot(moved.world.x - start.world.x, moved.world.y - start.world.y) > 0.5);

  async function inline(action, data) {
    const cursor = cursorFor(frame, state);
    const result = await engine.handleAction(action, data, { ...cursor, baseOrder: cursor.base, inline: true });
    frame = result.body._snapshot;
    assert.ok(frame, action);
    state = http.accept(frame);
    return result;
  }
  const target = { x: moved.world.x, y: moved.world.y - 3, z: moved.world.z };
  assert.equal((await inline('attack', target)).body.inputAccepted, true);
  assert.ok(stream.accept(engine.tick()).combat.effects.some(effect => effect.kind === 'slash'));
  const mana = state.world.mana;
  assert.equal((await inline('cast', { slot: 'q', target })).body.inputAccepted, true);
  assert.ok(state.world.mana < mana);
  const stele = game.runtime.props.find(prop => prop.kind === 'trial-stele');
  assert.ok(stele);
  const { x, y, z, layer, surfaceId } = game.runtime.player;
  Object.assign(stele, { x, y, z, layer, surfaceId });
  assert.equal(game.nearby()?.id, stele.id);
  const activation = await inline('activate');
  assert.equal(activation.body.inputAccepted, true);
  assert.equal(activation.archiveDirty, true);
  assert.ok(state.combat.player.borrowed);
  assert.equal((await inline('pause', { paused: true })).archiveDirty, true);
  assert.equal(state.world.tacticalPaused, true);
  assert.equal((await inline('pause', { paused: true })).archiveDirty, false);
  await inline('pause', { paused: false });
  assert.equal(state.world.tacticalPaused, false);
  assert.ok(stream.deltaCount > 0);
  assert.ok(http.deltaCount > 0);

  const w = game.runtime;
  const station = w.props.find(prop => prop.kind === 'beacon');
  assert.ok(station);
  const evo = ensureStationEvolution(w, station);
  Object.assign(evo, { activeVersion: 2, state: 'compiling', queuedAt: w.time, litToken: '旧令牌', pendingSource: '等候挂载' });
  w.ext.maintenanceNotice = { stationId: station.id, until: w.time + 6 };
  const abilityId = `protocol:${station.id}:v2:测试`;
  for (const key of ['active', 'projectiles', 'fields', 'effects']) w[key].push({ id: key + '-v2', abilityId });
  const status = { id: 'status-v2', abilityId }, other = { id: 'hero-status', abilityId: 'seed-fire' };
  Object.assign(w.player, { statuses: [status, other], burnUntil: w.time + 10, burnSource: abilityId });
  const summon = { ...station, kind: 'decoy', id: 'batch3-decoy', abilityId };
  w.props.push(summon);
  assert.equal(engine.snapshotPayload().combat.props.find(prop => prop.id === station.id).stationEvolution.version, 2);
  const reverted = await engine.handleAction('station-revert', { stationId: station.id });
  assert.equal(reverted.archiveDirty, true);
  assert.equal(reverted.body.version, 1);
  assert.equal(evo.state, 'failed');
  assert.equal(evo.reverted, true);
  assert.equal(evo.error, '已退回初版协议');
  assert.equal(evo.queuedAt, null);
  assert.equal(evo.pendingSource, null);
  assert.notEqual(evo.litToken, '旧令牌');
  assert.equal(w.ext.stations[station.id].nextProtocolCastAt, w.time);
  assert.equal(w.ext.maintenanceNotice, null);
  assert.deepEqual(w.player.statuses, [other]);
  assert.equal(w.player.burnSource, undefined);
  for (const key of ['active', 'projectiles', 'fields', 'effects', 'props']) {
    assert.equal(w[key].some(value => value.abilityId === abilityId), false, key);
  }
  assert.equal(engine.snapshotPayload().combat.props.find(prop => prop.id === station.id).stationEvolution.version, 1);
  assert.equal((await engine.handleAction('station-revert', { stationId: '不存在' })).archiveDirty, false);

  const candidate = {
    id: 'batch3-remote', name: '本地测试法术', description: '施放时生成一道标记',
    source: "function step(view,event,memory){return {memory,ops:event.type==='cast'?[{type:'marker',tag:'local',x:view.hero.x,y:view.hero.y,radius:1,duration:1}]:[]};}",
    tier: 1, manaCost: 8, cooldown: 2, duration: 1, spaceVersion: 2, element: 'fire',
  };
  await inline('camp');
  assert.equal(state.location, 'camp');
  assert.equal(stream.accept(engine.tick()).location, 'camp');
  const adopted = engine.recordRemoteSkill(candidate, 'q');
  assert.equal(adopted.entry.id, candidate.id);
  assert.ok(adopted.archive.profileState);
  await engine.handleAction('enter', { id: 'T1' });
  const ready = engine.getState().data;
  const cast = await engine.handleAction('cast', {
    slot: 'q', target: { x: ready.world.x, y: ready.world.y - 1, z: ready.world.z },
  }, { inline: true });
  assert.equal(cast.body.inputAccepted, true);
  assert.ok(cast.body._snapshot.world.mana < ready.world.mana);
  await engine.handleAction('save');
  const archive = engine.exportArchive();
  const before = engine.getState().data;
  engine.init({ snapshot: JSON.parse(JSON.stringify(archive)) });
  const after = engine.getState().data;
  assert.equal(after.world.id, 'T1');
  for (const key of ['x', 'y', 'z', 'mana']) assert.equal(after.world[key], before.world[key], key);
  assert.equal(after.profile.equipped.q, candidate.id);
  assert.ok(after.library.some(skill => skill.id === candidate.id));
  assert.equal(after.combat.skills.find(skill => skill.slot === 'q').id, candidate.id);
  const blueprint = { title: '远端测试蓝图' };
  game.towerSurveys.set('旧修订', {});
  const rev = engine.applyRemoteBlueprint('T1', blueprint);
  assert.equal(rev, 2);
  assert.deepEqual(game.worldBlueprint, blueprint);
  assert.equal(game.worldOptions.blueprintRev, rev);
  assert.equal(game.runtime.space.terrainOptions.blueprintRev, rev);
  assert.equal(game.towerSurveys.size, 0);
  assert.ok(engine.getState().data.epoch > after.epoch);
  assert.deepEqual(game.store.getWorldBlueprint('T1', rev), blueprint);
});

test('存档桥接支持自动保存、备份恢复和定时保存失败后的重试', async t => {
  const store = createLocalIdbStore({ namespace: 'batch3-source', indexedDBImpl: null });
  const restored = createLocalIdbStore({ namespace: 'batch3-target', indexedDBImpl: null });
  const saveSnapshot = store.saveSnapshotChecked;
  let notifyWrite;
  let fail = false;
  store.saveSnapshotChecked = async (...args) => {
    try {
      if (fail) throw new Error('模拟写入失败');
      return await saveSnapshot(...args);
    } finally {
      notifyWrite?.();
    }
  };
  const persistence = createArchivePersistence(store, { createDebouncedSaver, delayMs: 5, maxWaitMs: 20 });
  const target = createArchivePersistence(restored, { createDebouncedSaver });
  t.after(async () => {
    persistence.cancel(); target.cancel();
    await Promise.all([store.close(), restored.close()]);
  });
  assert.equal(await persistence.load(), null);
  const memory = new MemoryStore();
  t.after(() => memory.close());
  const initial = memory.exportSnapshot();
  const write = () => new Promise(resolve => { notifyWrite = resolve; });
  let written = write();
  persistence.schedule(initial);
  await written;
  assert.deepEqual(await persistence.load(), initial);
  const backup = await persistence.exportBackup();
  assert.deepEqual(await target.importBackup(backup), initial);

  fail = true;
  written = write();
  persistence.schedule({ ...initial, nextLedgerSeq: 2 });
  await written;
  await delay(0);
  assert.equal(await persistence.flushSafe(), false);
  assert.deepEqual(await persistence.load(), initial);
  fail = false;
  const latest = { ...initial, nextLedgerSeq: 3 };
  persistence.schedule(latest);
  assert.equal(await persistence.flushSafe(), true);
  assert.deepEqual(await persistence.load(), latest);
});
