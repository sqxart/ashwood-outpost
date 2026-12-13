import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { sha256Hex, randomUUID, dirnameCompat } from '../src/crypto-compat.mjs';
import { CHUNK_SIZE } from '../src/generator.mjs';
import { keyAt } from '../src/chunk-key.mjs';
import { keyAt as storeKeyAt } from '../src/store.mjs';
import { TRIAL_MANUALS, getTrialManuals, setTrialManuals } from '../src/trial-manuals.mjs';
import { EVOLUTION_SYSTEM_ID, getDefaultMaintenanceManager, registerEvolutionSystem, setDefaultMaintenanceManager } from '../src/evolution.mjs';
import { listSimSystems, registerSimSystem, unregisterSimSystem } from '../src/sim-hooks.mjs';
import { createLocalMaintenanceManager } from '../src/station-evolution.mjs';
import { makeWorld } from '../world.mjs';

const nodeHash = input => createHash('sha256').update(input).digest('hex');

test('同步 SHA-256 与 Node 的 UTF-8 文本和字节哈希一致', () => {
  const bytes = Uint8Array.of(3, 0, 128, 255, 7);
  for (const input of ['', 'abc', '灰林前哨 🌲', '边界'.repeat(80), bytes, bytes.subarray(1, 4)]) {
    assert.equal(sha256Hex(input), nodeHash(input));
  }
  for (const length of [55, 56, 63, 64, 65, 119, 120]) {
    const input = 'a'.repeat(length);
    assert.equal(sha256Hex(input), nodeHash(input));
  }
  assert.equal(sha256Hex(bytes.buffer), nodeHash(bytes));
  const view = new DataView(bytes.buffer, 1, 3);
  assert.equal(sha256Hex(view), nodeHash(view));
  assert.equal(sha256Hex(42), nodeHash('42'));
  assert.equal(sha256Hex(null), nodeHash(''));
});

test('UUID 优先使用原生入口，并可逐级回退到字节随机源和 Math.random', t => {
  const v4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'crypto');
  t.after(() => {
    if (descriptor) Object.defineProperty(globalThis, 'crypto', descriptor);
    else delete globalThis.crypto;
  });
  const ids = Array.from({ length: 32 }, () => randomUUID());
  for (const id of ids) assert.match(id, v4);
  assert.equal(new Set(ids).size, ids.length);

  const nativeId = '12345678-1234-4567-89ab-0123456789ab';
  const replaceCrypto = value => Object.defineProperty(globalThis, 'crypto', { configurable: true, value });
  replaceCrypto({ randomUUID: () => nativeId, getRandomValues: () => assert.fail('已有原生 UUID 入口') });
  assert.equal(randomUUID(), nativeId);
  replaceCrypto({ getRandomValues: bytes => bytes.fill(0xff) });
  assert.equal(randomUUID(), 'ffffffff-ffff-4fff-bfff-ffffffffffff');

  replaceCrypto(undefined);
  t.mock.method(Math, 'random', () => 0.5);
  assert.equal(randomUUID(), '80808080-8080-4080-8080-808080808080');
});

test('dirname 兼容 POSIX、Windows 盘符和网络共享路径', () => {
  for (const [input, parent] of [
    ['/a/b/c.mjs', '/a/b'],
    ['/a', '/'],
    ['/', '/'],
    ['foo.mjs', '.'],
    ['a/b/', 'a'],
    ['D:\\data\\world.db', 'D:\\data'],
    ['C:\\file.txt', 'C:\\'],
    ['C:\\', 'C:\\'],
    ['C:/', 'C:/'],
    ['C:relative.txt', 'C:'],
    ['\\\\server\\share\\folder', '\\\\server\\share\\'],
  ]) assert.equal(dirnameCompat(input), parent, input);
});

test('分块键与存储模块共享实现，坐标按区块边界向下取整', () => {
  assert.equal(keyAt, storeKeyAt);
  assert.equal(keyAt({ x: 0, y: CHUNK_SIZE - 1 }), '0,0');
  assert.equal(keyAt({ x: CHUNK_SIZE, y: 2 * CHUNK_SIZE }), '1,2');
  assert.equal(keyAt({ x: -0.01, y: -CHUNK_SIZE }), '-1,-1');
  assert.equal(keyAt({ x: -CHUNK_SIZE - 0.01, y: CHUNK_SIZE }), '-2,1');
});

test('Node 自动加载试炼秘典，替换数据时保留数组引用', t => {
  const original = [...TRIAL_MANUALS];
  t.after(() => setTrialManuals(original));
  const fixture = JSON.parse(readFileSync(new URL('../fixtures/trial-manuals.json', import.meta.url), 'utf8'));
  assert.ok(original.length > 0);
  assert.deepEqual(original, fixture);
  const manuals = [{ id: 'test-manual', trial: 'T1' }];
  assert.equal(setTrialManuals(manuals), TRIAL_MANUALS);
  assert.equal(getTrialManuals(), TRIAL_MANUALS);
  assert.deepEqual(TRIAL_MANUALS, manuals);
  assert.throws(() => setTrialManuals(null), TypeError);
});

/** 保存同名注册项，以便与共享模块实例的测试并行配置兼容。 */
function restoreEvolutionAfter(t) {
  const previousManager = getDefaultMaintenanceManager();
  const previousSystem = listSimSystems().find(system => system.id === EVOLUTION_SYSTEM_ID);
  t.after(() => {
    setDefaultMaintenanceManager(previousManager);
    unregisterSimSystem(EVOLUTION_SYSTEM_ID);
    if (previousSystem) registerSimSystem(previousSystem);
  });
}

test('演化系统在注册后切换默认管理器，并在本地执行哨戒', t => {
  restoreEvolutionAfter(t);
  const system = registerEvolutionSystem();
  const w = makeWorld(1234);
  const prop = { id: 'test-station', kind: 'beacon', active: true, x: 10, y: 10, z: 0 };
  w.grid.walls = [];
  w.props = [prop];
  w.enemies = [{ id: 'test-enemy', kind: 'rusher', x: 14, y: 10, z: 0, hp: 200, maxHp: 200 }];
  const calls = [];
  const custom = {
    onEnter: (...args) => calls.push(args),
    step: (...args) => calls.push(args),
    enqueue: (...args) => calls.push(args),
  };
  const ctx = {
    overlays: [{ system: EVOLUTION_SYSTEM_ID }],
    store: { filename: 'D:\\data\\world.db' },
  };
  assert.equal(setDefaultMaintenanceManager(custom), custom);
  system.onEnter(w, ctx);
  system.onBeaconLit(w, prop, ctx);
  system.step(w, 0.05);
  system.onChunkLoad(w);
  assert.deepEqual(calls, [
    [w, ctx],
    [w, prop, { dominantElement: null, adaptations: [], dataDir: 'D:\\data', sessionKey: undefined, scheduler: undefined, ledger: undefined }],
    [w, 0.05],
    [w],
  ]);

  const local = createLocalMaintenanceManager();
  setDefaultMaintenanceManager(local);
  const station = w.ext.stations[prop.id];
  delete station.evolution.pendingSource;
  station.evolution.activeVersion = 2;
  w.ext.maintenanceNotice = { until: w.time };
  system.onEnter(w, ctx);
  assert.equal(calls.length, 4);
  assert.equal(w.ext.maintenanceNotice, null);
  assert.equal(w.ext.stations[prop.id].evolution.pendingSource, null);
  assert.equal(w.props[0].stationEvolution.version, 1);
  assert.ok(w.enemies[0].hp < 200);
  const cooldown = w.ext.stations[prop.id].nextProtocolCastAt;
  assert.equal(cooldown, w.time + 5);
  system.onChunkLoad(w);
  assert.equal(w.ext.stations[prop.id].nextProtocolCastAt, cooldown);
});

test('显式传入的局部管理器只执行已有方法', t => {
  restoreEvolutionAfter(t);
  setDefaultMaintenanceManager({ step: () => assert.fail('应使用显式管理器') });
  const calls = [];
  const system = registerEvolutionSystem({ manager: { step: (...args) => calls.push(args) } });
  const w = { time: 0, props: [], enemies: [] };
  const prop = { id: 'mock-station', kind: 'beacon' };
  system.onEnter(w);
  system.onBeaconLit({ ...w, ext: {}, props: [prop] }, prop);
  system.step(w, 0.1);
  system.onChunkLoad(w);
  assert.deepEqual(calls, [[w, 0.1], [w]]);
});

test('批次一模块无静态 Node 内置导入，演化和词缀模块不再引用存储及后台维护', () => {
  const modules = [
    'src/chunk-key.mjs', 'src/crypto-compat.mjs', 'src/station-evolution.mjs',
    'src/monster-affixes.mjs', 'src/caster.mjs', 'trial.mjs', 'src/nemesis.mjs',
    'src/abyss-spiral.mjs', 'src/raid-gauntlet.mjs', 'src/evolution.mjs', 'src/trial-manuals.mjs',
  ];
  const source = file => readFileSync(new URL('../' + file, import.meta.url), 'utf8');
  for (const file of modules) assert.doesNotMatch(source(file), /\bfrom\s*['"]node:/, file);
  for (const file of ['src/evolution.mjs', 'src/monster-affixes.mjs']) {
    assert.doesNotMatch(source(file), /store\.mjs|maintenance-agent\.mjs/, file);
  }
});
