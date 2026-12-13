import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import {
  biomeLutCacheStats, generateChunk, GENERATOR_VERSION_V2, GENERATOR_VERSION_V3,
  GENERATOR_VERSION_V4, isV3Plus, noise, seedNumber, structuresFor, terrainAt, terrainVertices,
} from '../src/generator.mjs';
import { createModelEnhancer, resetModelLoaderCache, resolveSlotName } from '../public/model-loader.mjs';
import { BoxGeometry, Group, Mesh, MeshStandardMaterial, Vector3 } from '../public/vendor/three/three.module.js';
import { GLTFLoader } from '../public/vendor/three/addons/loaders/GLTFLoader.js';
import { trialAbility } from '../trial.mjs';
import { startTestServer, stopTestChild } from './verify-process.mjs';

const read = path => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');
const sha256 = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const seed = 'v4-baseline-lock';
const persistent = { worldKind: 'persistent' };
const modified = { ...persistent, worldModifiers: { traits: ['dense-ruins', 'starlit'] } };
const v4 = { ...persistent, version: GENERATOR_VERSION_V4 };

test('V2/V3 结构、区块与地形保持七项 SHA-256 基线', () => {
  const v2 = GENERATOR_VERSION_V2, v3 = GENERATOR_VERSION_V3;
  const cases = [
    ['V2 结构', structuresFor(seed, { ...persistent, version: v2 }), '3d42718c4c729e6f61d752c358fb9b0b7be9d159b42fe31b8e442c104cc81dd9'],
    ['V3 结构', structuresFor(seed, { ...modified, version: v3 }), 'df95d5980ae1bb2899bc5e505e43cfbe32a2bee1a14f02d015e01bd57d4b428f'],
    ['V2 区块', generateChunk(seed, 0, 0, v2, persistent), '2265f7b74f6f90807b80ff369a7efaefcb0671d9c1f487a762c04768eca01a0e'],
    ['V3 区块', generateChunk(seed, 2, -1, v3, modified), '1a801163a72373a5b0d6e28f936a75cc4492c083a8419674d5d52fdd6dc5fe19'],
    ['V2 地形顶点', terrainVertices(seed, 1, 1, { version: v2 }), '1fc2e335bbf847ef956ef03806d33027b1cf43e822375980191b981b69efb839'],
    ['V3 地形顶点', terrainVertices(seed, 2, -1, { version: v3 }), '0b502a50e82975b1fc549c7eec483704b03dd061dbb7b2d530e248eaa5e7eb83'],
    ['V3 地形点', terrainAt(seedNumber(seed), 85, -42, { version: v3 }), '599228cb750f12dcd5548294c8989016800f965b0f4097c1638b2c0df2844442'],
  ];
  for (const [label, value, expected] of cases) assert.equal(sha256(value), expected, label);
});

test('V4 双轴群系、出生安全区、相邻区块接缝与缓存上限', () => {
  assert.equal(isV3Plus(GENERATOR_VERSION_V2), false);
  assert.ok(isV3Plus(GENERATOR_VERSION_V3));
  assert.ok(isV3Plus(GENERATOR_VERSION_V4));
  const numericSeed = seedNumber(seed);
  const at = (x, y) => terrainAt(numericSeed, x, y, v4);
  const biomes = new Set();
  for (let y = -320; y <= 320; y += 32) {
    for (let x = -320; x <= 320; x += 32) {
      const { height, biome, moisture, ether, climate } = at(x + 13, y + 15);
      assert.equal(height, 0);
      assert.ok(moisture >= 0 && moisture <= 1 && ether >= 0 && ether <= 1);
      assert.equal(climate, moisture * 0.5 + (1 - ether) * 0.5);
      biomes.add(biome);
    }
  }
  assert.deepEqual(biomes, new Set(['ashwood', 'amethyst', 'mycelia', 'autumn']));
  assert.deepEqual(biomeLutCacheStats(), { size: 256, max: 256 });

  // 取远离出生区的单元格中心，两轴都应等于四个浮点网格角的均值。
  const sampled = at(97, -95);
  const corners = [[96, -96], [98, -96], [96, -94], [98, -94]];
  for (const [axis, scale, salt, baseline] of [['moisture', 96, 804, 0.5], ['ether', 104, 805, 0.4]]) {
    const mean = corners.reduce((sum, [x, y]) => sum + Math.fround(noise(numericSeed, x, y, scale, salt)), 0) / 4;
    assert.equal(sampled[axis], baseline + (mean - baseline));
  }

  for (let y = -1; y <= 37; y++) {
    for (let x = 5; x <= 35; x++) {
      const { biome, moisture, ether } = at(x, y);
      assert.deepEqual([biome, moisture, ether], ['ashwood', 0.5, 0.4]);
    }
  }
  const center = terrainVertices(seed, -3, 3, v4);
  const east = terrainVertices(seed, -2, 3, v4);
  const south = terrainVertices(seed, -3, 4, v4);
  const eastEdge = center.filter(p => p.x === -64);
  const southEdge = center.filter(p => p.y === 128);
  assert.deepEqual(eastEdge, east.filter(p => p.x === -64));
  assert.deepEqual(southEdge, south.filter(p => p.y === 128));
  for (const [edge, dx, dy] of [[eastEdge, 1e-6, 0], [southEdge, 0, 1e-6]]) {
    for (const point of edge) {
      const before = at(point.x - dx, point.y - dy), after = at(point.x + dx, point.y + dy);
      for (const axis of ['moisture', 'ether']) assert.ok(Math.abs(before[axis] - after[axis]) < 1e-7);
    }
  }
  const chunk = generateChunk(seed, -3, 3, GENERATOR_VERSION_V4, persistent);
  const vegetation = chunk.entities.filter(e => e.kind === 'tree' || e.kind === 'rock');
  assert.ok(vegetation.length > 0);
  for (const e of vegetation) assert.equal(e.biome, at(e.x, e.y).biome);
});

test('POST /api/create 默认创建并持久化 V4 世界', { timeout: 15000 }, async () => {
  const directory = mkdtempSync(join(tmpdir(), 'ashwood-v4-'));
  let server;
  try {
    server = await startTestServer(directory, { ASHWOOD_START_TIER: '4' });
    const signal = AbortSignal.timeout(3000);
    const create = await fetch(server.base + '/api/create', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: 'A', name: 'V4 契约', seed }), signal,
    });
    const result = await create.json();
    assert.equal(create.status, 200, JSON.stringify(result));
    const response = await fetch(server.base + '/api/state', { signal });
    assert.equal(response.status, 200);
    const { world } = await response.json();
    assert.equal(world.id, 'A');
    assert.equal(world.kind, 'persistent');
    assert.equal(world.version, GENERATOR_VERSION_V4);

    const db = new DatabaseSync(join(directory, 'worlds.sqlite'), { readOnly: true });
    try {
      const saved = db.prepare('SELECT version, kind FROM worlds WHERE id = ?').get('A');
      assert.equal(saved.version, GENERATOR_VERSION_V4);
      assert.equal(saved.kind, 'persistent');
    } finally {
      db.close();
    }
  } finally {
    try { await stopTestChild(server?.child); }
    finally { rmSync(directory, { recursive: true, force: true }); }
  }
});

test('资产交接忽略规则与 94 个模型槽位清单', () => {
  const slots = Object.values(JSON.parse(read('public/assets/models/manifest.json')).slots);
  assert.equal(slots.length, 94);
  const ready = slots.filter(slot => slot.status === 'ready');
  const pending = slots.filter(slot => slot.status === 'pending');
  assert.equal(ready.length + pending.length, 94);
  assert.ok(ready.length >= 15);
  assert.ok(ready.every(slot => typeof slot.url === 'string' && slot.url.startsWith('/assets/') && existsSync(new URL(`../public/${slot.url.slice(1)}`, import.meta.url))));
  assert.deepEqual({
    existing: slots.filter(slot => slot.channel === 'existing').length,
    lap: slots.filter(slot => slot.channel === 'lap').length,
    colab: slots.filter(slot => slot.channel === 'colab').length,
  }, { existing: 15, lap: 50, colab: 29 });
});

test('模型槽位解析遵循宝箱、原型、清单变体与原类型的顺序', () => {
  const slots = { raven: {} };
  assert.equal(resolveSlotName('crate', { challengeChest: true, archetype: 'echo-mimic', variant: 'raven' }, slots), 'cursed-chest');
  assert.equal(resolveSlotName('rusher', { archetype: 'shieldbearer', variant: 'raven' }, slots), 'shieldbearer');
  assert.equal(resolveSlotName('companion', { archetype: '', variant: 'raven' }, slots), 'raven');
  assert.equal(resolveSlotName('tree', { variant: 'unlisted' }, slots), 'tree');
  assert.equal(resolveSlotName('hero'), 'hero');
});

/** 向无头测试提供浏览器入口与清单，记录所有清单请求。 */
function mockManifest(t, slots) {
  resetModelLoaderCache();
  const previousWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
  Object.defineProperty(globalThis, 'window', { value: {}, configurable: true });
  t.after(() => {
    if (previousWindow) Object.defineProperty(globalThis, 'window', previousWindow);
    else delete globalThis.window;
    resetModelLoaderCache();
  });
  return t.mock.method(globalThis, 'fetch', async () => Response.json({ version: 1, slots }));
}

/** 创建与正式渲染层相同的根组及视觉体标记。 */
function modelGroup() {
  const group = new Group(), body = new Group();
  body.userData.isVisualBody = true;
  group.userData.bodyRoot = body;
  group.add(body);
  return { group, body };
}

test('预加载和实体增强跳过 pending 或缺少 URL 的槽位', async t => {
  const fetchMock = mockManifest(t, { hero: { status: 'pending', url: '/pending.glb' }, ranger: { status: 'ready' } });
  const requests = [];
  const enhance = createModelEnhancer({ loadProto: async url => { requests.push(url); } });
  for (const kind of ['hero', 'ranger']) {
    const { group, body } = modelGroup();
    const procedural = new Group();
    body.add(procedural);
    await enhance(group, { kind });
    assert.deepEqual(body.children, [procedural]);
    assert.equal(body.userData.modelSlot, undefined);
  }
  assert.equal(fetchMock.mock.callCount(), 1);
  assert.deepEqual(requests, []);
});

test('同 URL 共用一次请求，连续失败按 2 秒、4 秒递增并封顶 60 秒', async t => {
  const url = '/retry.glb';
  const fetchMock = mockManifest(t, { hero: { status: 'ready', url }, alternate: { status: 'ready', url } });
  const requests = [];
  let time = 1000;
  const enhance = createModelEnhancer({
    now: () => time,
    loadProto: async requested => {
      assert.equal(requested, url);
      requests.push(time);
      throw new Error('模拟模型请求失败');
    },
  });
  const first = modelGroup().group, second = modelGroup().group;
  const attempt = () => Promise.all([enhance(first, { kind: 'hero' }), enhance(second, { kind: 'alternate' })]);
  await attempt();
  let expectedRequests = [time];
  assert.deepEqual(requests, expectedRequests);
  for (const delay of [2000, 4000, 8000, 16000, 32000, 60000, 60000]) {
    time += delay - 1;
    await attempt();
    assert.deepEqual(requests, expectedRequests);
    time += 1;
    await attempt();
    expectedRequests = [...expectedRequests, time];
    assert.deepEqual(requests, expectedRequests);
  }
  assert.equal(fetchMock.mock.callCount(), 1);
  resetModelLoaderCache();
  await attempt();
  assert.deepEqual(requests, [...expectedRequests, time]);
  assert.equal(fetchMock.mock.callCount(), 2);
});

test('模型就绪回调保留根组挂件与主角回调', async t => {
  mockManifest(t, { hero: { status: 'ready', url: '/hero.glb' } });
  const { group, body } = modelGroup();
  body.position.x = 2;
  const nested = new Group(), attachment = new Group(), rootAttachment = new Group();
  attachment.name = 'weapon';
  attachment.position.x = 3;
  rootAttachment.name = 'hp';
  nested.add(attachment);
  body.add(nested);
  group.add(rootAttachment);
  group.userData.attachments = ['weapon', 'hp'];
  const originalPosition = attachment.getWorldPosition(new Vector3());
  const scene = new Group();
  const mesh = new Mesh(new BoxGeometry(), new MeshStandardMaterial());
  scene.add(mesh);
  t.after(() => {
    group.userData.releaseModel?.();
    mesh.geometry.dispose();
    mesh.material.dispose();
  });
  const callbacks = [];
  let time = 1000, requests = 0;
  t.mock.method(GLTFLoader.prototype, 'loadAsync', async () => {
    if (++requests === 1) throw new Error('模拟加载中断');
    return { scene };
  });
  const enhance = createModelEnhancer({
    now: () => time,
    onModelReady: (...args) => callbacks.push(args),
    onHeroReady: (...args) => callbacks.push(args),
  });
  await enhance(group, { kind: 'hero' });
  assert.equal(requests, 1);
  assert.ok(attachment.parent === nested);
  time += 2000;
  await enhance(group, { kind: 'hero' });
  assert.equal(requests, 2);
  const [instance] = body.children;
  assert.equal(body.userData.modelSlot, 'hero');
  assert.equal(body.children.length, 1);
  assert.ok(instance !== scene);
  assert.ok(attachment.parent === group);
  assert.ok(rootAttachment.parent === group);
  assert.deepEqual(attachment.getWorldPosition(new Vector3()), originalPosition);
  assert.equal(callbacks.length, 2);
  const cloneSkeleton = callbacks[0][2].cloneSkeleton;
  assert.equal(typeof cloneSkeleton, 'function');
  assert.deepEqual(callbacks, [[group, instance, { slot: 'hero', cloneSkeleton }], [group, cloneSkeleton]]);
});

test('六个初始法术与八份试炼手册符合契约', () => {
  assert.equal(JSON.parse(read('fixtures/seed-spells.json')).length, 6);
  const manuals = JSON.parse(read('fixtures/trial-manuals.json'));
  assert.equal(manuals.length, 8);
  for (const manual of manuals) {
    if (['T1', 'T2'].includes(manual.trial)) {
      assert.ok(manual.manaCost <= 35 && manual.duration <= 4 && manual.tier === 1, manual.id);
    }
    const scenario = { target: { x: 15, y: 12 } };
    const report = trialAbility(manual, manual.minTier, scenario);
    assert.equal(report.passed, true, `${manual.id}: ${report.errors.join(', ')}`);
    assert.equal(report.metrics.manaSpent, manual.manaCost, manual.id);
  }
});
