import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import * as THREE from '../public/vendor/three/three.module.js';
import { createAudioSystem } from '../public/audio.mjs';
import { createPreviewCard } from '../public/hub-diorama.mjs';
import { clearSimSystems, listSimSystems } from '../src/sim-hooks.mjs';
import { WorldStore } from '../src/store.mjs';
import { registerWorldSystems } from '../src/world.mjs';
import { makeWorld, observation } from '../world.mjs';

const root = join(import.meta.dirname, '..');

function countStaticImports(rel) {
  const src = readFileSync(join(root, rel), 'utf8');
  return src.split(/\r?\n/).filter(line => /^\s*import\s+/.test(line)).length;
}

test('架构红线与锁定边界：10 个 Sim 系统上限、静态导入计数、HTML 主题引用与 app 核心接口', t => {
  t.after(clearSimSystems);
  clearSimSystems();
  registerWorldSystems();
  assert.equal(listSimSystems().length, 10, '全局 Sim 系统必须精确锁定为 10 个');

  assert.equal(countStaticImports('public/layer-scene.mjs'), 8, 'public/layer-scene.mjs 顶层静态 import 禁止新增');
  assert.equal(countStaticImports('public/models.mjs'), 2, 'public/models.mjs 顶层静态 import 禁止新增');

  const html = readFileSync(join(root, 'public/index.html'), 'utf8');
  assert.ok(html.includes('/assets/outpost-theme.css'), 'index.html 必须引用前哨主题样式');
  assert.ok(html.includes('id="worldCanvas"') && html.includes('id="playArea"'));

  const app = readFileSync(join(root, 'public/app.mjs'), 'utf8');
  assert.match(app, /if\(scene\.canvas\)installInspectTooltip\(\);/);
  assert.match(app, /import\('\.\/v4-client-boot\.mjs'\)/);
});

test('observation() 远距与跨层预筛以及 exploredSet 查表与原逻辑严格等价', () => {
  const w = makeWorld(4242);
  w.space = {
    structures: [{
      id: 'audit-struct',
      bounds: [0, 0, 50, 50],
      surfaces: [
        { id: 's1', layer: 0, z: 0, rect: [0, 0, 50, 50], holes: [], walkable: true },
        { id: 's2', layer: 1, z: 4, rect: [0, 0, 50, 50], holes: [], walkable: true },
      ],
      walls: [],
      links: [],
      terrainHoles: [],
    }],
  };
  w.player.x = 15;
  w.player.y = 11;
  w.player.z = 0;
  w.player.surfaceId = 's1';
  w.player.layer = 0;
  w.player.tier = 2;

  w.enemies = [
    { id: 'e-near', kind: 'rusher', x: 18, y: 11, z: 0, surfaceId: 's1', layer: 0, hp: 20, windup: 0 },
    { id: 'e-diag-out', kind: 'rusher', x: 28, y: 24, z: 0, surfaceId: 's1', layer: 0, hp: 20, windup: 0 },
    { id: 'e-far-x', kind: 'ranger', x: 45, y: 11, z: 0, surfaceId: 's1', layer: 0, hp: 20, windup: 0 },
    { id: 'e-other-surface', kind: 'rusher', x: 16, y: 11, z: 4, surfaceId: 's2', layer: 1, hp: 20, windup: 0 },
    { id: 'e-dead', kind: 'rusher', x: 16, y: 12, z: 0, surfaceId: 's1', layer: 0, hp: 0, windup: 0 },
  ];
  w.props = [
    { id: 'o-near', kind: 'crate', x: 15, y: 14, z: 0, surfaceId: 's1', layer: 0, hp: 10 },
    { id: 'o-far', kind: 'crate', x: 15, y: 35, z: 0, surfaceId: 's1', layer: 0, hp: 10 },
    { id: 'o-other-surface', kind: 'barrel', x: 15, y: 13, z: 4, surfaceId: 's2', layer: 1, hp: 10 },
  ];
  for (let x = 0; x < 30; x++) {
    for (let y = 0; y < 22; y++) {
      if ((x + y) % 2 === 0) w.explored.push(`${x},${y}`);
    }
  }

  const active = {
    id: 'act1',
    caster: null,
    aim: { x: 1, y: 0 },
    target: { x: 21, y: 11, z: 0, surfaceId: 's1' },
    start: 0,
    power: 10,
    spaceVersion: 1,
  };
  const obs = observation(w, active);
  assert.deepEqual(obs.enemies.map(e => e.id), ['e-near']);
  assert.deepEqual(obs.objects.map(o => o.id), ['o-near']);

  const expectedWalls = w.grid.walls.filter(([x, y]) => w.explored.includes(`${x},${y}`));
  assert.deepEqual(obs.knownWalls, expectedWalls);
});

test('WorldStore 增量 checkpoint 在未变、局部更新、事务回滚与清层后保持一致性', t => {
  const dir = mkdtempSync(join(tmpdir(), 'ashwood-store-audit-'));
  const store = new WorldStore(join(dir, 'world.sqlite'));
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  store.createWorld('w-audit', '巡检世界', 'seed-audit', 'persistent');
  const world = store.world('w-audit');
  const e1 = { id: 'e1', kind: 'rusher', x: 3, y: 4, hp: 20 };
  const e2 = { id: 'e2', kind: 'crate', x: 68, y: 68, hp: 12 };
  const chunkA = new Map([['0,0', { discovered: true }], ['2,2', { discovered: false }]]);

  // 首次保存落盘两实体与区块
  assert.equal(store.checkpoint(world, { clock: 1 }, [e1, e2], chunkA, 'w-audit'), true);
  // 再次完全无改动保存应短路返回 false
  assert.equal(store.checkpoint(world, { clock: 1 }, [e1, e2], chunkA, 'w-audit'), false);

  // 模拟休眠区块 e2 不在当前驻留数组里，只更新 e1
  const e1Updated = { ...e1, hp: 15 };
  assert.equal(store.checkpoint(world, { clock: 2 }, [e1Updated], new Map([['0,0', { discovered: true }]]), 'w-audit'), true);
  assert.equal(store.entity('w-audit', 'e1')?.hp, 15);
  assert.equal(store.entity('w-audit', 'e2')?.hp, 12, '未传出的休眠实体不应被增量检查点误删');

  // 外层事务回滚时，内存基线不得被未提交写入污染
  assert.throws(() => {
    store.transaction(() => {
      store.checkpoint(world, { clock: 3 }, [{ ...e1Updated, hp: 1 }], new Map(), 'w-audit');
      throw new Error('模拟中途失败');
    });
  }, /模拟中途失败/);
  assert.equal(store.entity('w-audit', 'e1')?.hp, 15);
  assert.equal(store.checkpoint(world, { clock: 3 }, [{ ...e1Updated, hp: 9 }], new Map(), 'w-audit'), true);
  assert.equal(store.entity('w-audit', 'e1')?.hp, 9);

  // 清空 ABYSS 房间与世界删除均正确失效基线
  store.createWorld('ABYSS', '深渊', 'seed-abyss', 'trial');
  const abyss = store.world('ABYSS');
  store.checkpoint(abyss, { floor: 1 }, [{ id: 'ae1', kind: 'rusher', x: 2, y: 2, hp: 10 }], new Map([['0,0', { ok: true }]]), 'ABYSS');
  store.clearAbyssRoom();
  assert.equal(store.entity('ABYSS', 'ae1'), null);
  store.resetWorld('ABYSS');
  assert.equal(store.world('ABYSS'), null);
});

test('老世界大量休眠实体下的嵌套与冷启动 checkpoint 不执行全表扫描且回滚零污染', t => {
  const dir = mkdtempSync(join(tmpdir(), 'ashwood-store-nested-'));
  const dbFile = join(dir, 'world.sqlite');
  let store = new WorldStore(dbFile);
  t.after(() => {
    try { store?.close(); } catch {}
    rmSync(dir, { recursive: true, force: true });
  });

  store.createWorld('w-heavy', '重度存档', 'seed-heavy', 'persistent');
  const world = store.world('w-heavy');
  const dormant = [];
  const dormantChunks = new Map();
  for (let i = 0; i < 520; i++) {
    const cx = 10 + (i % 26);
    dormant.push({ id: `dormant-${i}`, kind: i === 0 ? 'crate' : 'rusher', x: cx * 32 + 4, y: 320, hp: i < 3 ? 0 : 25 });
    dormantChunks.set(`${cx},10`, { discovered: true });
  }
  const activeCrate = { id: 'active-crate', kind: 'crate', x: 16, y: 16, hp: 10 };
  assert.equal(store.checkpoint(world, { clock: 1 }, [...dormant, activeCrate], new Map([...dormantChunks, ['0,0', { discovered: true }]]), 'w-heavy'), true);
  assert.deepEqual(store.counts('w-heavy'), { destroyed: 1, beacons: 0, kills: 2 });
  store.close();

  // 重新打开冷库并记录 SQLite prepare 语句，断言绝不出现无 WHERE id/chunk_key 过滤的 entities 全表扫描
  store = new WorldStore(dbFile);
  assert.equal(store.db.prepare('PRAGMA synchronous').get().synchronous, 2);
  const preparedSql = [];
  const origPrepare = store.db.prepare.bind(store.db);
  store.db.prepare = sql => {
    preparedSql.push(String(sql));
    return origPrepare(sql);
  };

  store.transaction(() => {
    const w = store.world('w-heavy');
    const updated = { ...activeCrate, hp: 0 };
    assert.equal(store.checkpoint(w, { clock: 2 }, [updated], new Map([['0,0', { discovered: true }]]), 'w-heavy'), true);
    // 同事务内再次无改动调用必须看到未提交视图并短路 false
    assert.equal(store.checkpoint(w, { clock: 2 }, [updated], new Map([['0,0', { discovered: true }]]), 'w-heavy'), false);
  });

  assert.equal(preparedSql.some(sql => /FROM entities WHERE world_id=\?\s*$/i.test(sql)), false, '不应触发 entities 全表扫描');
  assert.equal(preparedSql.some(sql => /FROM chunks WHERE world_id=\?\s*$/i.test(sql)), false, '不应触发 chunks 全表扫描');
  assert.deepEqual(store.counts('w-heavy'), { destroyed: 2, beacons: 0, kills: 2 });
  assert.equal(store.entity('w-heavy', 'dormant-519')?.hp, 25);

  // 事务回滚不得污染内存基线与 counts
  assert.throws(() => {
    store.transaction(() => {
      store.checkpoint(world, { clock: 3 }, [{ ...activeCrate, hp: 5 }], new Map(), 'w-heavy');
      throw new Error('forced nested rollback');
    });
  }, /forced nested rollback/);
  assert.equal(store.entity('w-heavy', 'active-crate')?.hp, 0);
  assert.deepEqual(store.counts('w-heavy'), { destroyed: 2, beacons: 0, kills: 2 });
  // 验证基线仍精确反映数据库，再次重复写入同一已提交状态应短路返回 false
  assert.equal(store.checkpoint(world, { clock: 2 }, [{ ...activeCrate, hp: 0 }], new Map([['0,0', { discovered: true }]]), 'w-heavy'), false);
});

test('前端 audio 与 hub-diorama dispose 完整清理监听器、播放态与多材质贴图', async t => {
  const listeners = new Map();
  const prevDoc = globalThis.document;
  globalThis.document = {
    createElement: () => ({ canPlayType: () => 'probably' }),
    addEventListener(type, fn, cap) { listeners.set(`${type}:${Boolean(cap)}`, fn); },
    removeEventListener(type, fn, cap) {
      if (listeners.get(`${type}:${Boolean(cap)}`) === fn) listeners.delete(`${type}:${Boolean(cap)}`);
    },
  };
  t.after(() => { globalThis.document = prevDoc; });

  let closed = false;
  const fakeContext = {
    state: 'running',
    sampleRate: 22050,
    currentTime: 0,
    destination: {},
    createGain: () => ({ gain: { value: 1, setValueAtTime() {}, linearRampToValueAtTime() {} }, connect() {} }),
    createBuffer: (ch, len, rate) => ({ getChannelData: () => new Float32Array(len), numberOfChannels: ch, length: len, sampleRate: rate }),
    createBufferSource: () => ({ buffer: null, loop: false, connect() {}, start() {}, stop() {}, onended: null }),
    close: async () => { closed = true; },
  };
  const audioPending = createAudioSystem({
    fetchImpl: async () => ({ ok: false }),
    createContext: async () => fakeContext,
  });
  audioPending.init();
  assert.equal(listeners.size, 5);
  audioPending.dispose();
  assert.equal(listeners.size, 0, 'audio.dispose 必须注销 document 监听');

  const audio = createAudioSystem({
    fetchImpl: async () => ({ ok: false }),
    createContext: async () => fakeContext,
  });
  await audio.unlock();
  assert.equal(listeners.size, 1, '解锁后仅保留页面可见性监听');
  audio.dispose();
  assert.equal(closed, true, 'audio.dispose 必须关闭 AudioContext');
  assert.equal(audio.getDebugState().bgm, null);
  assert.equal(audio.getDebugState().ambience, null);

  // hub-diorama / createPreviewCard：数组材质 + 贴图应在 dispose 时全部释放
  const makeNode = (tag = 'div') => {
    const node = {
      tag,
      children: [],
      className: '',
      id: '',
      textContent: '',
      hidden: false,
      style: {},
      classList: { toggle() {} },
      setAttribute() {},
      closest: () => null,
      checkVisibility: () => true,
      getBoundingClientRect: () => ({ width: 200, height: 150 }),
      append(...items) { for (const x of items) { x.parentElement = node; node.children.push(x); } },
      insertBefore(item) { item.parentElement = node; node.children.push(item); },
      remove() { node.removed = true; },
    };
    return node;
  };
  const parent = makeNode('section');
  const fakeDoc = {
    createElement: makeNode,
    defaultView: { matchMedia: () => ({ matches: false }) },
  };
  const tex = new THREE.Texture();
  const geo = new THREE.BoxGeometry(1, 1, 1);
  const matA = new THREE.MeshBasicMaterial({ map: tex });
  const matB = new THREE.MeshBasicMaterial();
  const disposeCounts = { tex: 0, geo: 0, matA: 0, matB: 0 };
  t.mock.method(tex, 'dispose', () => { disposeCounts.tex++; });
  t.mock.method(geo, 'dispose', () => { disposeCounts.geo++; });
  t.mock.method(matA, 'dispose', () => { disposeCounts.matA++; });
  t.mock.method(matB, 'dispose', () => { disposeCounts.matB++; });

  let registeredRender = null;
  let hostRestored = false;
  const fakeScene = {
    activeView: 'preview-audit',
    registerSubView(_id, fn) { registeredRender = fn; },
    setViewHost() {},
    restoreWorldHost() { hostRestored = true; },
  };
  const card = createPreviewCard({
    doc: fakeDoc,
    scene: fakeScene,
    parent,
    id: 'preview-audit',
    title: 'audit',
    buildScene() {
      const s = new THREE.Scene();
      const camera = new THREE.PerspectiveCamera(40, 1, .1, 10);
      s.add(new THREE.Mesh(geo, [matA, matB]));
      return { scene: s, camera, select() {}, animate() {} };
    },
  });
  card.sync(true, 'ok', 'x');
  assert.ok(registeredRender);
  card.dispose();
  assert.equal(registeredRender, null);
  assert.equal(hostRestored, true);
  assert.deepEqual(disposeCounts, { tex: 1, geo: 1, matA: 1, matB: 1 });
});
