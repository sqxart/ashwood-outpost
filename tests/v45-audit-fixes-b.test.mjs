import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';
import { setImmediate as settle } from 'node:timers/promises';
import * as THREE from '../public/vendor/three/three.module.js';
import { createModelBudgetQueue, defaultModelBudgetQueue } from '../public/model-budget-queue.mjs';
import { resetModelLoaderCache, syncOrganAttachments } from '../public/model-loader.mjs';
import { GLTFLoader } from '../public/vendor/three/addons/loaders/GLTFLoader.js';
import { createAudioSystem } from '../public/audio.mjs';

const hooks = registerHooks({ resolve(spec, ctx, next) {
  return next(spec.startsWith('/shared/') ? new URL('../src/' + spec.slice(8), import.meta.url).href : spec, ctx);
} });
let LayerScene;
try { ({ LayerScene } = await import('../public/layer-scene.mjs')); }
finally { hooks.deregister(); }

/** 快照保留同一靶场、坐标和事件编号，只有场次变化。 */
function range(runId, effects = []) {
  return { location: 'world', world: { id: 'RANGE', x: 2, y: 2, z: 0 }, time: 1,
    mission: { kind: 'range', runId }, space: { structures: [] }, combat: { effects } };
}
function headless(t) {
  const layer = Object.create(LayerScene.prototype);
  layer.update(range('a'));
  t.after(() => layer.__vfxEngine.dispose());
  return layer;
}

test('靶场重开清除旧残痕，新场首帧可重用事件编号，旧靶场以移动世代区分', t => {
  const layer = headless(t);
  const effects = [{ kind: 'landing', id: 'land', x: 2, y: 2, z: 0 },
    { kind: 'titan-aegis', id: 'shield', x: 2, y: 2, z: 0 }];
  const clear = t.mock.method(layer, 'clearSpellEffectsState');
  for (const [run, epoch] of [['a',1], ['b',2], [undefined,3], [undefined,4]]) {
    const snap = { ...range(run, effects), movement: { epoch } };
    layer.update(snap);
    layer.update(snap);
    const diag = layer.getVfxDiagnostics();
    assert.equal(diag.activeResidues, 1);
    assert.equal(diag.activeForms, 1);
    assert.equal(clear.mock.callCount(), epoch - 1);
  }
  layer.update({ location: 'camp' });
  assert.ok(Object.values(layer.getVfxDiagnostics()).every(count => count === 0));
});

test('半空撞击只在原位发射粒子，地面残痕及冲击环贴合可走楼板', t => {
  const layer = headless(t), engine = layer.__vfxEngine;
  const burst = t.mock.method(engine.particles, 'emitBurst');
  const floor = { id: 'deck', z: 4, rect: [0,0,8,8], holes: [], walkable: true, layer: 'upper' };
  const space = { structures: [{ bounds: floor.rect, surfaces: [floor], walls: [], links: [] }] };
  function hit(id, z) {
    const snap = range('a', [{ kind: 'landing', id, x: 2, y: 2, z }]);
    snap.combat.events = [{ type: 'impact', projectileId: 'bolt', kind: id === 'wall' ? 'wall' : 'ground' }];
    layer.update({ ...snap, space });
  }
  const flight = range('a');
  flight.combat.projectiles = [{ id: 'bolt', x: 1, y: 2, z: 2, until: 4 }];
  layer.update({ ...flight, space });
  hit('wall', 2);
  assert.equal(burst.mock.calls.at(-1).arguments[0].z, 2);
  assert.equal(layer.getVfxDiagnostics().activeResidues, 0);
  assert.equal(engine.rings.activeCount, 0);
  hit('deck', 4.08);
  assert.equal(engine.rings.activeCount, 1);
  assert.equal(layer.getVfxDiagnostics().activeResidues, 1);
  const mark = layer.scene.children.find(o => o.name === 'residue' && o.visible);
  assert.equal(mark.position.y, 4.045);
});

test('权威剑弧提前消失与预测剑弧超时都完成自己的动画，不截断后挥的一刀', t => {
  const layer = headless(t), body = new THREE.Group();
  let now = 0;
  layer.combatAnimationTime = () => now;
  const slash = { kind: 'slash', id: 'server', x: 2, y: 2, angle: 0, combo: 1, weapon: 'balanced', radius: 2, arc: 90 };
  layer.update(range('a', [slash]));
  const first = layer.heroSlashAnim;
  layer.animateSpellEffects(.1, .1);
  layer.animateHeroSlash(body);
  assert.notEqual(body.rotation.y, 0);
  layer.update(range('a'));
  assert.equal(first.progress, 1);
  layer.animateHeroSlash(body);
  assert.deepEqual(body.rotation.toArray().slice(0,3), [0,0,0]);
  assert.equal(layer.heroSlashAnim, null);

  const old = layer.triggerLocalSlash(slash);
  now = .35;
  const next = layer.triggerLocalSlash(slash);
  layer.animateSpellEffects(.5, .02);
  assert.equal(old.userData.slash.progress, 1);
  assert.equal(old.parent, null);
  assert.equal(layer.heroSlashAnim, next.userData.slash);
  assert.ok(layer.heroSlashAnim.progress < 1);
  layer.animateSpellEffects(1, .02);
  assert.equal(layer.heroSlashAnim.progress, 1);
  layer.animateHeroSlash(body);
  assert.equal(layer.heroSlashAnim, null);
});

test('最后一个 A 驱动注销时仅结算 A 的纹理等待，B 仍按帧预算执行', async () => {
  const queue = createModelBudgetQueue({ framePaced: true });
  const uploaded = [], a = { initTexture() { uploaded.push('a'); } }, b = { initTexture() { uploaded.push('b'); } };
  queue.registerDriver(1, a); queue.registerDriver(2, a); queue.registerDriver(3, b);
  const textures = [{ isTexture: true }, { isTexture: true }];
  const waitA = queue.prewarmTextureBatch(textures, { renderer: a });
  let finishedB = false;
  const waitB = queue.prewarmTextureBatch(textures, { renderer: b }).then(() => { finishedB = true; });
  queue.unregisterDriver(1);
  assert.equal(queue.getDiagnostics().pendingTextures, 4);
  queue.unregisterDriver(2);
  assert.equal(await waitA, 0);
  assert.equal(queue.getDiagnostics().pendingTextures, 2);
  assert.equal(finishedB, false);
  queue.flushFrame({ renderer: b, budgetMs: Infinity });
  await waitB;
  assert.deepEqual(uploaded, ['b','b']);
  queue.clear();
});

test('批量撤换器官在预热挂起时清理每个槽位的纹理预算', async t => {
  resetModelLoaderCache();
  t.after(() => { defaultModelBudgetQueue.clear(); resetModelLoaderCache(); });
  t.mock.method(globalThis, 'fetch', async () => Response.json({ version: 1, slots: {
    'organ-crystal-spines': { url: 'spines' }, 'organ-arcane-halo': { url: 'halo' },
  } }));
  const renderer = { initTexture() { assert.fail('已撤销的纹理仍在上传'); } };
  t.mock.method(GLTFLoader.prototype, 'loadAsync', async () => ({
    scene: new THREE.Group().add(new THREE.Mesh(new THREE.BoxGeometry(),
      new THREE.MeshBasicMaterial({ map: new THREE.Texture() }))),
  }));
  for (const [key, value] of [['window', {}], ['requestAnimationFrame', () => 1]]) {
    const prior = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { configurable: true, value });
    t.after(() => prior ? Object.defineProperty(globalThis, key, prior) : Reflect.deleteProperty(globalThis, key));
  }
  defaultModelBudgetQueue.registerDriver('scene', renderer);
  const foe = new THREE.Group();
  syncOrganAttachments(foe, ['organ-crystal-spines', 'organ-arcane-halo']);
  const deadline = performance.now() + 2000;
  while (defaultModelBudgetQueue.getDiagnostics().pendingTextures < 2 && performance.now() < deadline) await settle();
  assert.equal(defaultModelBudgetQueue.getDiagnostics().pendingTextures, 2);
  syncOrganAttachments(foe, []);
  assert.equal(defaultModelBudgetQueue.getDiagnostics().pendingTextures, 0);
  defaultModelBudgetQueue.flushFrame({ renderer });
  await settle();
  assert.equal(foe.children.length, 0);
});

test('冷缓存挥剑音在回营并重进同一世界后仍作废，下一刀复用解码结果', async t => {
  let resolveDecode, fetches = 0;
  const played = [], buffer = {};
  const ctx = { state: 'running', currentTime: 1, destination: {},
    createGain: () => ({ gain: {}, connect() {} }),
    decodeAudioData: () => new Promise(resolve => { resolveDecode = resolve; }),
    createBufferSource: () => ({ connect() {}, stop() {}, start() { played.push(this.buffer); } }),
  };
  const audio = createAudioSystem({ createContext: () => ctx, fetchImpl: async path =>
    path.endsWith('.json') ? Response.json({}) : { ok: true, async arrayBuffer() { fetches++; return new ArrayBuffer(1); } } });
  t.after(audio.dispose);
  await audio.unlock();
  audio.syncEvents(range('a'));
  audio.playLocalSlash(1);
  await settle();
  assert.equal(typeof resolveDecode, 'function');
  audio.syncEvents({ location: 'camp' });
  audio.syncEvents(range('a'));
  resolveDecode(buffer);
  await settle();
  assert.deepEqual(played, []);
  audio.playLocalSlash(1);
  assert.deepEqual(played, [buffer]);
  assert.equal(fetches, 1);
});

test('预热失败可重试，同一目标只编译一批，主角无雾与三形变剪影程序保活到销毁', async () => {
  const layer = Object.create(LayerScene.prototype);
  layer.initLayerResources();
  layer.scene.fog = new THREE.Fog(0xffffff, 1, 100);
  layer.heroScene = new THREE.Scene();
  layer.camera = new THREE.PerspectiveCamera();
  let fail = true, attempts = 0, disposed = false;
  const samples = [], freed = new Set();
  layer.renderer = { async compileAsync(object, camera, target) {
    attempts++;
    if (fail) throw Error('模拟编译失败');
    if (object.isGroup) for (const child of object.children) {
      samples.push({ target, mesh: child });
      for (const resource of [child.geometry, child.material]) resource?.addEventListener('dispose', () => freed.add(resource));
    }
  } };
  try {
    assert.equal(await layer.warmupVfxShaders(), false);
    assert.ok(!layer._vfxWarmedModes?.has('direct'));
    fail = false;
    const first = layer.warmupVfxShaders(), count = attempts;
    assert.deepEqual(await Promise.all([first, layer.warmupVfxShaders()]), [true, true]);
    assert.equal(await layer.warmupVfxShaders(), true);
    assert.equal(attempts, count);
    const engine = layer.__vfxEngine;
    const ghost = samples.find(s => s.target === layer.scene && s.mesh.material.isMeshBasicMaterial
      && s.mesh.material.color.equals(engine.occlusionGhosts.materials.normal.color)
      && s.mesh.geometry.morphAttributes.position?.length === 3);
    assert.ok(ghost?.mesh.geometry.morphTargetsRelative);
    const heroVariants = samples.filter(s => s.target === layer.heroScene && s.mesh.material.isMeshStandardMaterial);
    for (const mat of [engine.entities.freezeMaterial, engine.entities.hitFlashMaterial]) {
      assert.ok(heroVariants.some(s => s.mesh.material.color.equals(mat.color) && s.mesh.material.flatShading === mat.flatShading));
    }
    assert.equal(freed.size, 0);
    engine.dispose();
    disposed = true;
    for (const resource of [ghost.mesh.geometry, ghost.mesh.material, ...heroVariants.map(s => s.mesh.material)]) {
      assert.ok(freed.has(resource));
    }
  } finally {
    if (!disposed) layer.__vfxEngine?.dispose();
  }
});
