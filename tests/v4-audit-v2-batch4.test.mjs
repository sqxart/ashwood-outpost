import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate as settle } from 'node:timers/promises';
import * as THREE from '../public/vendor/three/three.module.js';
import { cast } from '../world.mjs';
import { StreamingWorld, layeredRuntime } from '../src/world.mjs';
import { WorldStore, keyAt } from '../src/store.mjs';
import { GENERATOR_VERSION_V4 } from '../src/generator.mjs';
import { createVisibilityView } from '../public/layer-visibility.mjs';
import { EntityVfxController } from '../public/vfx/vfx-hit-react.mjs';
import { createAudioSystem } from '../public/audio.mjs';
import * as workshop from '../public/workshop-ui.mjs';

/** 替换本测试所需的浏览器全局对象，退出时归还原属性描述符。 */
function installGlobal(t, name, value) {
  const original = Object.getOwnPropertyDescriptor(globalThis, name);
  Object.defineProperty(globalThis, name, { configurable: true, value });
  t.after(() => {
    if (original) Object.defineProperty(globalThis, name, original);
    else delete globalThis[name];
  });
}

/** 从真实施法入口取得捕获点，重开场景以隔离冷却和施法状态。 */
function aimAt(z, aim, enemy) {
  const w = layeredRuntime([]);
  const surface = (id, height, rect) => ({ id, layer: id, z: height, rect, holes: [], walkable: true });
  w.space.structures = [{ surfaces: [
    surface('高台', 8, [-1, -3, 17, 3]), surface('地下', -4, [-1, -3, 17, 3]),
    surface('远台', 8, [19, -3, 25, 3]),
  ] }];
  Object.assign(w.player, { x: 0, y: 0, z, surfaceId: z === 8 ? '高台' : z === -4 ? '地下' : 'terrain' });
  if (enemy) w.enemies.push({ kind: 'ranger', hp: 100, maxHp: 100, ...enemy });
  w.skills = [{ id: 'aim', slot: 'q', manaCost: 8, cooldown: 3, duration: 1, spaceVersion: 2,
    source: 'function step(view,event,memory){return {ops:[],memory};}' }];
  cast(w, 'q', { x: 1, y: 0, ...aim });
  return w.active[0].target;
}

test('P2-16 高台和地下同层的十六米锁定保留实体坐标', () => {
  for (const [z, layer] of [[8, '高台'], [-4, '地下']]) {
    const enemy = { id: 'edge', x: 16, y: 0, z, layer, surfaceId: layer };
    assert.deepEqual(aimAt(z, { targetId: enemy.id }, enemy), enemy);
    assert.deepEqual(aimAt(z, { targetX: 16, targetY: 0 }), { ...enemy, id: null });
  }
});

test('P2-16 超距锁定退回自由瞄准，先按实际表面高裁剪再解析落点', () => {
  const enemy = { id: 'far', x: 20, y: 0, z: 8, surfaceId: '远台' };
  // 指针给出地面高度，但点选的远台高八米；射程边缘位于中间的高台上。
  const target = aimAt(0, { targetId: 'far', targetX: 20, targetY: 0, targetZ: 0, surfaceId: '远台' }, enemy);
  assert.equal(target.x, 20 * 16 / Math.hypot(20, 8));
  assert.deepEqual(target, { x: target.x, y: 0, z: 8, surfaceId: '高台', layer: '高台', id: null });
});

test('P2-16 z=8 高台十六米边界释放 burst/field/marker/绝对坐标 projectile 全部通过三维射程校验', () => {
  const w = layeredRuntime([]);
  w.space.structures = [{ surfaces: [{ id: '高台', layer: '高台', z: 8, rect: [-1, -3, 17, 3], holes: [], walkable: true }] }];
  Object.assign(w.player, { x: 0, y: 0, z: 8, surfaceId: '高台', mana: 120, maxMana: 120 });
  const enemy = { id: 'edge-op', kind: 'ranger', x: 16, y: 0, z: 8, layer: '高台', surfaceId: '高台', hp: 100, maxHp: 100 };
  w.enemies.push(enemy);
  w.skills = [{
    id: 'edge-ops', slot: 'q', manaCost: 24, cooldown: 2, duration: 1, spaceVersion: 2,
    source: `function step(view, event, memory) {
      if (event.type !== 'cast') return { ops: [], memory };
      const t = view.target;
      return { ops: [
        { type: 'marker', tag: 'm', x: t.x, y: t.y, surfaceId: t.surfaceId, radius: 1, duration: 1 },
        { type: 'burst', x: t.x, y: t.y, surfaceId: t.surfaceId, damage: 2, radius: 1 },
        { type: 'field', tag: 'f', x: t.x, y: t.y, surfaceId: t.surfaceId, damage: 1, radius: 1, duration: 1 },
        { type: 'projectile', tag: 'b', x: t.x, y: t.y, surfaceId: t.surfaceId, vx: 0, vy: 0, damage: 1, life: 1 },
      ], memory };
    }`,
  }];
  cast(w, 'q', { x: 1, y: 0, targetId: enemy.id });
  assert.equal(w.enemies.find(e => e.id === enemy.id).hp, 98);
  assert.equal(w.fields.length, 1);
  assert.equal(w.projectiles.length, 1);
  assert.ok(w.effects.some(fx => fx.kind === 'marker' && fx.x === 16 && fx.z === 8));
  assert.ok(w.effects.some(fx => fx.kind === 'burst' && fx.x === 16 && fx.z === 8));
});

test('P2-17 驻留时点亮核心，卸载并返营重入后仍为已修复', t => {
  const store = new WorldStore(':memory:');
  const game = new StreamingWorld(store, { startTier: 4, emptyLibrary: true });
  t.after(() => { game.cancelInspections(); store.close(); });
  store.createWorld('batch4', '路标测试', 'batch4-ruin', 'persistent', GENERATOR_VERSION_V4);
  game.enter('batch4');
  const points = () => game.snapshot().world.ruinWaypoints;
  const ruin = points().find(wp => wp.id.startsWith('ruin-'));
  assert.ok(ruin);
  const restored = () => points().find(wp => wp.id === ruin.id).restored;
  Object.assign(game.runtime.player, { x: ruin.x, y: ruin.y, z: ruin.z });
  game.syncChunks();
  const core = game.runtime.props.find(p => p.id === ruin.id + ':device-core');
  assert.ok(core);
  const coreChunkKey = keyAt(core);
  assert.ok(game.chunks.has(coreChunkKey));
  assert.equal(restored(), false);
  // 直接改变驻留实体，覆盖绕过点亮信标回调的恢复路径。
  core.active = true;
  assert.equal(restored(), true);
  game.runtime.player.x += 192;
  game.syncChunks();
  assert.equal(game.chunks.has(coreChunkKey), false);
  assert.equal(restored(), true);
  assert.equal(store.entity('batch4', core.id).active, true);
  game.camp();
  game.enter('batch4');
  assert.equal(game.chunks.has(coreChunkKey), false);
  const batch = t.mock.method(store, 'entitiesByIds');
  assert.equal(restored(), true);
  const coreReads = batch.mock.calls.filter(({ arguments: [, ids] }) => ids.includes(core.id));
  assert.equal(coreReads.length, 1);
  assert.deepEqual(coreReads[0].arguments[1].sort(),
    points().filter(wp => wp.id.startsWith('ruin-')).map(wp => wp.id + ':device-core').sort());
});

test('P2-18 白闪期间退出虚化，魔甲、符文环、材质数组和实体各自恢复', t => {
  const view = createVisibilityView({ THREE }), g = new THREE.Group();
  const entry = { g, e: { kind: 'ranger', z: 8 } };
  const geometry = new THREE.BoxGeometry();
  const armor = new THREE.MeshStandardMaterial({ transparent: true, opacity: .14, depthWrite: false });
  const ring = new THREE.MeshBasicMaterial({ transparent: true, blending: THREE.AdditiveBlending, opacity: .3 });
  const originals = [armor, ring, [new THREE.MeshStandardMaterial(), new THREE.MeshStandardMaterial()], new THREE.MeshStandardMaterial()];
  const meshes = originals.map(material => new THREE.Mesh(geometry, material));
  meshes[1].name = '符文环';
  g.add(...meshes);
  const flash = new EntityVfxController({ THREE });
  t.after(() => { flash.dispose(); geometry.dispose(); for (const mat of originals.flat()) mat.dispose(); });
  const sync = playerZ => view.syncEnemyGhost.call({ clipValue: 5 }, entry, { z: playerZ });
  const traverse = t.mock.method(g, 'traverse');
  sync(8);
  assert.equal(traverse.mock.callCount(), 0);
  const originalDisposals = originals.flat().map(mat => t.mock.method(mat, 'dispose'));
  sync(0);
  const disposals = meshes.flatMap(mesh => [mesh.material].flat()).map(mat => {
    assert.deepEqual([mat.opacity, mat.transparent, mat.depthWrite], [.32, true, false]);
    return t.mock.method(mat, 'dispose');
  });
  // 模拟仍占用显示槽的白闪，检查退出时改写实际闪光结束逻辑的恢复指针。
  for (const mesh of meshes.filter(m => m !== meshes[1])) {
    mesh.userData.vfxFlashing = true;
    mesh.userData.vfxOrigMaterial = mesh.material;
    mesh.material = flash.hitFlashMaterial;
  }
  sync(0);
  sync(8);
  assert.equal(entry.ghostOpacity, null);
  for (const [i, mesh] of meshes.entries()) {
    if (mesh.userData.vfxFlashing) {
      assert.equal(mesh.material, flash.hitFlashMaterial);
      assert.equal(mesh.userData.vfxOrigMaterial, originals[i]);
    }
    for (const key of ['sharedMaterial', 'ghostMaterials', 'ghostFaded']) assert.equal(key in mesh.userData, false);
  }
  flash._applyFlash(g, false);
  meshes.forEach((mesh, i) => assert.equal(mesh.material, originals[i]));
  assert.deepEqual([armor.opacity, armor.transparent, armor.depthWrite], [.14, true, false]);
  assert.equal(meshes[1].material.blending, THREE.AdditiveBlending);
  assert.ok(disposals.every(mock => mock.mock.callCount() === 1));
  assert.ok(originalDisposals.every(mock => mock.mock.callCount() === 0));
  const visits = traverse.mock.callCount();
  sync(8);
  assert.equal(traverse.mock.callCount(), visits);

  // 先闪后跨层，闪光仍可在虚化中自然结束，实例自发光和共享数组均须恢复。
  armor.userData.instanceOwned = true;
  flash._applyFlash(g, true);
  sync(0);
  flash._applyFlash(g, false);
  for (const mesh of meshes) {
    assert.equal(mesh.material, mesh.userData.ghostMaterials);
    assert.equal(mesh.userData.vfxFlashing, undefined);
  }
  assert.equal(armor.emissive.getHex(), 0);
  assert.equal(meshes[0].material.emissive.getHex(), 0);
  sync(8);
  meshes.forEach((mesh, i) => assert.equal(mesh.material, originals[i]));
});

const camp = { location: 'camp' }, wild = { location: 'world', world: { biome: 'ashwood' } };
const catalog = { bgm: ['bgm-hub.ogg', 'bgm-explore.ogg'], ambience: [] };

/** 假音频时钟按预约时间计算播放区间，能识别已预约停止但仍在淡出的旧曲。 */
function audioFixture(t, respond) {
  installGlobal(t, 'localStorage', undefined);
  const calls = [], loops = [];
  const context = {
    state: 'running', currentTime: 2, destination: {},
    createGain: () => ({
      gain: { value: 0, linearRampToValueAtTime() {}, setValueAtTime() {} }, connect() {}, disconnect() {},
    }),
    createBufferSource: () => ({
      connect() {}, disconnect() {},
      start(at) { this.from = at; this.until = Infinity; if (this.loop) loops.push(this); },
      stop(at = context.currentTime) { this.until = at; },
    }),
    async decodeAudioData(file) {
      if (file === '损坏音轨') throw Error('解码失败');
      return file;
    },
  };
  const audio = createAudioSystem({ createContext: () => context, fetchImpl: async url => {
    const file = url.split('/').at(-1);
    calls.push(file);
    return respond(file);
  } });
  t.after(audio.dispose);
  audio.syncState(camp);
  return { audio, context, calls, loops };
}

/** 正常清单和音频响应，仅传递测试曲名给解码器。 */
function success(file) {
  return { ok: true, json: async () => catalog, arrayBuffer: async () => file };
}

test('P2-19 清单失败后退避，同页切回场景时合并清单请求并恢复播放', async t => {
  let online = false;
  const { audio, calls } = audioFixture(t, file => online ? success(file) : { ok: false });
  await audio.unlock();
  await settle();
  audio.syncState(camp);
  await settle();
  assert.deepEqual(calls, ['audio-manifest.json']);
  assert.equal(audio.getDebugState().playingBgm, null);
  online = true;
  audio.syncState(wild);
  audio.syncState(camp);
  await settle();
  assert.equal(audio.getDebugState().playingBgm, 'bgm-hub');
  assert.equal(calls.filter(file => file === 'audio-manifest.json').length, 2);
});

test('P2-19 双格式失败后按退避重试，成功缓冲仅解码一次', async t => {
  let now = 10000, online = false;
  t.mock.method(Date, 'now', () => now);
  const { audio, calls, loops } = audioFixture(t, file => {
    if (online || file === 'audio-manifest.json') return success(file);
    return file.endsWith('.ogg') ? success('损坏音轨') : { ok: false };
  });
  await audio.unlock();
  await settle();
  const failed = ['audio-manifest.json', 'bgm-hub.ogg', 'bgm-hub.webm'];
  assert.deepEqual(calls, failed);
  online = true;
  now += 499;
  audio.syncState(camp);
  await settle();
  assert.deepEqual(calls, failed);
  now++;
  audio.syncState(camp);
  audio.syncState(camp);
  await settle();
  assert.equal(audio.getDebugState().playingBgm, 'bgm-hub');
  audio.setMuted(true);
  audio.setMuted(false);
  await settle();
  assert.deepEqual(calls, [...failed, 'bgm-hub.ogg']);
  assert.equal(loops.length, 2);
  assert.ok(loops[0].until <= loops[1].from);
});

test('P2-19 新曲等待或失败时旧曲连续，成功切曲无循环重叠，静音立即淡出', async t => {
  let release, online = false;
  const { audio, calls, loops, context } = audioFixture(t, file => {
    if (file === 'bgm-explore.ogg' && !online) return new Promise(resolve => { release = resolve; });
    if (file === 'bgm-explore.webm' && !online) return { ok: false };
    return success(file);
  });
  await audio.unlock();
  await settle();
  const [old] = loops;
  audio.syncState(wild);
  await settle();
  assert.equal(old.until, Infinity);
  release({ ok: false });
  await settle();
  assert.equal(audio.getDebugState().playingBgm, 'bgm-hub');
  assert.equal(old.until, Infinity);
  audio.setMuted(true);
  assert.equal(audio.getDebugState().playingBgm, null);
  assert.equal(old.until, context.currentTime + .85);
  context.currentTime = old.until;
  audio.syncState(camp);
  audio.setMuted(false);
  await settle();
  online = true;
  audio.syncState(wild);
  await settle();
  assert.equal(audio.getDebugState().playingBgm, 'bgm-explore');
  assert.equal(calls.filter(file => file === 'bgm-explore.ogg').length, 2);
  assert.deepEqual(loops.map(source => source.buffer), ['bgm-hub.ogg', 'bgm-hub.ogg', 'bgm-explore.ogg']);
  for (let i = 1; i < loops.length; i++) assert.ok(loops[i - 1].until <= loops[i].from);
});

test('P2-20 工坊保存和清除失败时，面板、配置和请求头跟随本页选择', t => {
  const cfg = { enabled: true, baseUrl: 'https://gateway.example/v1', apiKey: 'sk-test-placeholder-123456', model: '本页模型' };
  const stale = { ...cfg, model: '旧模型' };
  const storage = {
    getItem: () => JSON.stringify(stale),
    setItem() { throw Error('存储受限'); },
    removeItem() { throw Error('清理受限'); },
  };
  installGlobal(t, 'localStorage', storage);
  const nodes = new Map(['byokEnabled', 'byokBaseUrl', 'byokApiKey', 'byokModel', 'byokStatus',
    '[data-byok-save]', '[data-byok-clear]'].map(key => [key, {}]));
  const panel = { querySelector: key => nodes.get(key) };
  const host = { append: node => nodes.set(node.id, node) };
  installGlobal(t, 'document', {
    querySelector: () => host, getElementById: id => nodes.get(id), createElement: () => panel,
  });
  workshop.createWorkshopUI().renderSlotBar({});
  const field = key => nodes.get(key);
  assert.equal(field('byokModel').value, stale.model);
  field('byokModel').value = cfg.model;
  field('[data-byok-save]').onclick();
  assert.equal(field('byokEnabled').checked, true);
  assert.match(field('byokStatus').textContent, /已启用.*存储受限.*当前页面/);
  assert.deepEqual(workshop.readByokConfig(), cfg);
  assert.deepEqual(workshop.getByokHeaders(), {
    'X-Ashwood-Byok-Base-Url': cfg.baseUrl, 'X-Ashwood-Byok-Api-Key': cfg.apiKey, 'X-Ashwood-Byok-Model': cfg.model,
  });
  field('[data-byok-clear]').onclick();
  assert.equal(field('byokEnabled').checked, false);
  assert.equal(field('byokApiKey').value, '');
  assert.match(field('byokStatus').textContent, /停用.*清理受限.*公共算力/);
  assert.deepEqual(workshop.readByokConfig(), { enabled: false, baseUrl: '', model: '', apiKey: '' });
  assert.deepEqual(workshop.getByokHeaders(), {});
  assert.equal(JSON.parse(storage.getItem()).enabled, true);

  // 换成正常存储后先显示该实例的旧配置，再实时读取外部更新。
  const normal = new Map([[workshop.BYOK_STORAGE_KEY, JSON.stringify(stale)]]);
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
    getItem: key => normal.get(key), setItem: (key, value) => normal.set(key, value), removeItem: key => normal.delete(key),
  } });
  assert.deepEqual(workshop.readByokConfig(), stale);
  assert.deepEqual(workshop.saveByokConfig(cfg), cfg);
  normal.set(workshop.BYOK_STORAGE_KEY, JSON.stringify(stale));
  assert.equal(workshop.getByokHeaders()['X-Ashwood-Byok-Model'], stale.model);
});
