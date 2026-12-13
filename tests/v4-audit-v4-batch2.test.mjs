import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { closeSync, mkdtempSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { WorldStore } from '../src/store.mjs';
import { StreamingWorld } from '../src/world.mjs';
import { damage, makeWorld } from '../world.mjs';
import { EVOLUTION_SYSTEM_ID, registerEvolutionSystem } from '../src/evolution.mjs';
import { listSimSystems, registerSimSystem, unregisterSimSystem } from '../src/sim-hooks.mjs';
import { DEFAULT_V1_PROTOCOL, MaintenanceManager, ensureStationEvolution, revertStationProtocol } from '../src/maintenance-agent.mjs';
import { createTrialGuide } from '../public/trial-guide.mjs';
import { createConnection, post } from '../public/connection.mjs';
import { MovementPrediction } from '../src/movement.mjs';
import { borrowTrialManual } from '../src/trial-manuals.mjs';
import { stopTestChild } from './verify-process.mjs';

const cleanups = new WeakMap();
function pushCleanup(t, fn) {
  if (!cleanups.has(t)) {
    const stack = [];
    cleanups.set(t, stack);
    t.after(async () => {
      const errors = [];
      for (const cleanup of stack.reverse()) {
        try { await cleanup(); } catch (error) { errors.push(error); }
      }
      if (errors.length) throw new AggregateError(errors);
    });
  }
  cleanups.get(t).push(fn);
}
function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'ashwood-v4-b2-'));
  pushCleanup(t, () => rmSync(dir, { recursive: true, force: true }));
  return dir;
}
function world(t, filename = ':memory:', options = {}) {
  const store = new WorldStore(filename);
  pushCleanup(t, () => store.close());
  return new StreamingWorld(store, { startTier: 4, ...options });
}
function evolution(t, manager) {
  const previous = listSimSystems().find(s => s.id === EVOLUTION_SYSTEM_ID);
  registerEvolutionSystem({ manager });
  pushCleanup(t, () => {
    unregisterSimSystem(EVOLUTION_SYSTEM_ID);
    if (previous) registerSimSystem(previous);
  });
}

test('B1 成功装配与转向续期，失败装配、静止和暂停输入到期返营', async t => {
  const dir = tempDir(t);
  const clock = join(dir, 'clock');
  writeFileSync(clock, '0');
  const fixture = `
    import { readFileSync } from 'node:fs';
    const start = Date.now();
    Date.now = () => start + Number(readFileSync(${JSON.stringify(clock)}, 'utf8'));
    await import(${JSON.stringify(new URL('../server.mjs', import.meta.url).href)});
  `;
  const log = join(dir, 'server.log');
  const fd = openSync(log, 'w');
  let child;
  try {
    child = spawn(process.execPath, ['--input-type=module', '-e', fixture], {
      windowsHide: true, stdio: ['ignore', fd, fd],
      env: { ...process.env, ASHWOOD_BIND: '127.0.0.1', LAYERS_PORT: '0', LAYERS_DATA_DIR: dir,
        ASHWOOD_USAGE_DIR: dir, ASHWOOD_MULTIUSER: '1', ASHWOOD_START_TIER: '4' },
    });
  } finally { closeSync(fd); }
  pushCleanup(t, () => stopTestChild(child));
  let base;
  const deadline = Date.now() + 10000;
  while (!base && Date.now() < deadline && child.exitCode === null) {
    base = readFileSync(log, 'utf8').match(/Layers ready: (http:\/\/127\.0\.0\.1:\d+)/)?.[1];
    if (!base) await delay(25);
  }
  assert.ok(base, '临时服务应已就绪');
  let cookie = '';
  async function api(action, data, success = true) {
    const res = await fetch(base + '/api/' + action, {
      method: data ? 'POST' : 'GET', headers: { Origin: base, Cookie: cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify(data),
    });
    cookie = res.headers.get('set-cookie')?.split(';')[0] ?? cookie;
    assert.equal(res.ok, success);
    return res.json();
  }
  async function at(offset) {
    writeFileSync(clock + '.tmp', String(offset));
    renameSync(clock + '.tmp', clock);
    await delay(100);
  }
  await api('enter', { id: 'T1' });
  await api('input', { aimX: 1, aimY: 0 });
  await at(299900);
  await api('equip', { id: 'seed-ice', slot: 'q' });
  await at(300001);
  assert.equal((await api('state')).location, 'world');
  await at(599800);
  await api('input', { aimX: 0, aimY: 1 });
  await at(599901);
  assert.equal((await api('state')).location, 'world');
  await at(899700);
  await api('equip', { id: 'missing', slot: 'q' }, false);
  await api('input', { aimX: 0, aimY: 2 });
  await api('input', { paused: true, aimX: 1, aimY: 0 });
  await at(899801);
  assert.equal((await api('state')).location, 'camp');
});

test('B2 冰系相克追伤击杀只结算一次击杀、补给和击退特效', t => {
  evolution(t);
  const w = makeWorld(42);
  const enemy = { id: 'counter', kind: 'rusher', hp: 14, maxHp: 14, x: 4, y: 5, adaptations: ['adapt-fire'] };
  w.enemies.push(enemy);
  const before = [w.stats.kills, w.drops.length, w.effects.filter(e => e.kind === 'defeat').length];
  damage(w, enemy, 10, { team: 'hero', element: 'ice' });
  assert.equal(enemy.hp, 0);
  damage(w, enemy, 10, { team: 'hero', element: 'ice' });
  assert.deepEqual([w.stats.kills, w.drops.length, w.effects.filter(e => e.kind === 'defeat').length], before.map(n => n + 1));
});

test('B3 回退 v2 后删除已保存图腾的实体行，重进仍保持删除', t => {
  const game = world(t);
  game.create('B3', '测试站', 'b3');
  const w = game.runtime;
  const prop = { id: 'station', kind: 'beacon', x: w.player.x, y: w.player.y, hp: 20 };
  w.props.push(prop);
  Object.assign(ensureStationEvolution(w, prop), { state: 'ready', activeVersion: 2, version: 2 });
  w.props.push({ ...prop, id: 'totem', kind: 'decoy', abilityId: 'protocol:station:v2:test' });
  game.save();
  const row = game.store.db.prepare("SELECT id FROM entities WHERE world_id='B3' AND id='totem'");
  assert.ok(row.get());
  assert.equal(revertStationProtocol(w, prop.id).ok, true);
  game.camp();
  assert.equal(row.get(), undefined);
  game.enter('B3');
  assert.equal(game.runtime.props.some(p => p.id === 'totem'), false);
});

test('B4 生成中返营，重进按本次点亮的落盘战报恢复 v2', async t => {
  const dir = tempDir(t);
  const result = Promise.withResolvers();
  const manager = new MaintenanceManager({ dataDir: dir, runner: () => result.promise });
  evolution(t, manager);
  const game = world(t, join(dir, 'worlds.sqlite'));
  game.create('B4', '维护站', 'b4');
  const w = game.runtime;
  const prop = { id: 'station', kind: 'beacon', x: w.player.x, y: w.player.y, hp: 20, active: true };
  w.props.push(prop);
  const pending = manager.enqueue(w, prop, { dominantElement: 'fire', adaptations: ['adapt-fire'] });
  await Promise.resolve();
  assert.equal(w.ext.stations.station.evolution.state, 'compiling');
  game.camp();
  result.resolve({ candidate: { ...DEFAULT_V1_PROTOCOL, id: 'ice-v2',
    source: DEFAULT_V1_PROTOCOL.source.replace('lightning', 'ice') } });
  const report = await pending;
  assert.ok(report?.trialReport.passed);
  manager.cache.clear();
  game.enter('B4');
  const evo = game.runtime.ext.stations.station.evolution;
  assert.equal(evo.state, 'ready');
  assert.equal(evo.activeVersion, 2);
  assert.equal(evo.evolutionId, report.id);
  assert.equal(evo.v2Candidate.id, report.v2Candidate.id);
  Object.assign(evo, { state: 'queued', activeVersion: 1, pendingReportId: 'evo-other' });
  game.camp();
  game.enter('B4');
  assert.equal(game.runtime.ext.stations.station.evolution.state, 'failed');
  assert.equal(game.runtime.ext.stations.station.evolution.activeVersion, 1);
  // 旧档可能已将生成记为中断，且没有预留战报编号。
  const legacy = game.runtime.ext.stations.station.evolution;
  delete legacy.pendingReportId;
  Object.assign(legacy, { version: 1, evolutionId: null, v2Candidate: null });
  game.camp();
  game.enter('B4');
  assert.equal(game.runtime.ext.stations.station.evolution.activeVersion, 2);
  assert.equal(game.runtime.ext.stations.station.evolution.evolutionId, report.id);
});

test('B5 T1 火种觉醒后显示可刻录秘典并保留后续试炼前置', async t => {
  const game = world(t, ':memory:', { startTier: 0 });
  game.startMission('T1');
  const snap = game.snapshot();
  assert.equal(snap.profile.tier, 0);
  assert.equal(snap.profile.sparkAwakened, true);
  const nodes = [];
  const column = { insertBefore() {}, querySelector() { return null; } };
  const doc = { getElementById: () => null, querySelector: () => column, createElement() {
    const node = { children: [], append(...items) { this.children.push(...items); }, replaceChildren(...items) { this.children = items; } };
    nodes.push(node);
    return node;
  } };
  const guide = createTrialGuide({ doc, onAdoptManual: id => game.adoptTrialManual(id) });
  guide.sync(snap);
  assert.equal(nodes.find(node => node.id === 'trialManualsPanel').hidden, false);
  const meta = nodes.find(node => node.id === 'trialManualsMeta');
  const manuals = snap.trialManuals.filter(m => m.trial === 'T1');
  assert.equal(meta.textContent, `0 / ${manuals.length} 已刻录`);
  const before = game.profile.state.researchPoints;
  await nodes.find(node => node.textContent === '刻录入库').onclick();
  assert.ok(game.library.some(s => s.id === manuals[0].id));
  assert.equal(game.profile.state.researchPoints, before - 10);
});

test('B6 观察页借用施法认领控制权，重传同一动作只施放一次', async t => {
  const game = world(t);
  game.startMission('T1');
  const w = game.runtime;
  borrowTrialManual(w, w.props.find(p => p.kind === 'trial-stele'));
  const owner = new MovementPrediction('tab-a');
  owner.reconcile(game.snapshot());
  owner.beginInput();
  assert.equal(game.setInput({ movement: owner.packet() }), true);
  const observer = new MovementPrediction('tab-b');
  let body;
  const perform = data => game.cast(data.slot, data.target, { movement: data.movement });
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (url.startsWith('/api/state')) return Response.json(game.snapshot());
    assert.equal(url, '/api/cast');
    body = JSON.parse(options.body);
    return Response.json({ ok: true, inputAccepted: perform(body) });
  });
  const connection = createConnection({ getInput: () => ({ movement: observer.packet() }),
    inWorld: () => observer.canSendInput, receive: snap => observer.reconcile(snap), status() {} });
  pushCleanup(t, () => connection.close());
  await connection.poll();
  assert.equal(observer.canSendInput, false);
  const casts = w.stats.abilityCasts;
  const result = await post('cast', { slot: 'borrowed', target: { x: w.player.x + 1, y: w.player.y } });
  assert.equal(result.inputAccepted, true);
  assert.equal(game.movement.session, 'tab-b');
  assert.equal(body.movement.baseSession, 'tab-a');
  assert.equal(body.movement.actionId, game.movement.actionAck);
  assert.equal(body.movement.actions[0].slot, 'borrowed');
  assert.equal(perform(body), true);
  assert.equal(w.stats.abilityCasts, casts + 1);
});

