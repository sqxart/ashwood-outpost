import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { getEventListeners } from 'node:events';
import test from 'node:test';
import * as THREE from '../public/vendor/three/three.module.js';
import { collectObjectTextures, createModelBudgetQueue, defaultModelBudgetQueue, resolveSlotPriority } from '../public/model-budget-queue.mjs';
import { createModelEnhancer, resetModelLoaderCache } from '../public/model-loader.mjs';
import { heroModel, WEAPON_TRAIL_PROFILES } from '../public/models.mjs';
import { EntityVfxController, ensureHitFresnelMaterial } from '../public/vfx/vfx-hit-react.mjs';
import { LayeredPostPipeline } from '../public/vfx/vfx-post.mjs';
import { FloatingNumberPool } from '../public/vfx/vfx-floating-text.mjs';

const pacedQueue = () => createModelBudgetQueue({ framePaced: true, now: () => 0 });
const near = (value, expected) => assert.ok(Math.abs(value - expected) < 1e-6, `${value} ≠ ${expected}`);

function setGlobal(t, name, value) {
  const previous = Object.getOwnPropertyDescriptor(globalThis, name);
  Object.defineProperty(globalThis, name, { configurable: true, value });
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, name, previous);
    else delete globalThis[name];
  });
}

test('模型与分层场景保留 2 / 8 个顶层静态导入', () => {
  for (const [file, count] of [['models', 2], ['layer-scene', 8]]) {
    const source = readFileSync(new URL(`../public/${file}.mjs`, import.meta.url), 'utf8');
    assert.equal([...source.matchAll(/^import\b(?!\s*[.(])/gm)].length, count, file);
  }
});

test('五种换模任务按优先级分三帧挂载', async () => {
  const queue = pacedQueue(), order = [];
  const slots = ['understory', 'rusher', 'hero', 'boss-abyss', 'sword-blade'];
  const pending = slots.map(slot => queue.enqueueTask({
    priority: resolveSlotPriority(slot), run: () => { order.push(slot); return slot; },
  }));
  assert.deepEqual(order, []);
  for (const [expected, remaining] of [[['hero', 'sword-blade'], 3], [['boss-abyss', 'rusher'], 1], [['understory'], 0]]) {
    const frame = queue.flushFrame({ maxTasks: 2 });
    assert.deepEqual(order.splice(0), expected);
    assert.equal(frame.processedTasks, expected.length);
    assert.equal(frame.remainingTasks, remaining);
  }
  assert.deepEqual(await Promise.all(pending), slots);
  assert.equal(queue.getDiagnostics().totalFlushedTasks, 5);
  for (const [slot, priority] of [['elite', 70], ['organ-bone-shield', 25], ['ranger', 50],
    ['golem', 50], ['raven', 50], ['companion', 50], ['crate', 30], ['decor-rubble-pile', 20]]) {
    assert.equal(resolveSlotPriority(slot), priority, slot);
  }
  assert.equal(resolveSlotPriority('prop-ecotone-mosslog', 'understory'), 10);
});

test('首项耗时 6 ms 时保留同级后续任务及贴图到下一帧', async () => {
  let ms = 0;
  const queue = createModelBudgetQueue({ framePaced: true, now: () => ms });
  const first = queue.enqueueTask({ run: () => { ms += 6; } });
  const second = queue.enqueueTask({ run: () => '第二项' });
  const renderer = { initTexture() {} };
  queue.enqueueTextures([new THREE.Texture()]);
  const frame = queue.flushFrame({ renderer, maxTasks: 10, budgetMs: 4.5 });
  assert.deepEqual(frame, { processedTasks: 1, processedTextures: 0, remainingTasks: 1, remainingTextures: 1, elapsedMs: 6 });
  assert.equal(queue.flushFrame({ renderer }).processedTextures, 1);
  await first;
  assert.equal(await second, '第二项');
});

test('数组材质与多网格共享的三张贴图按 2 + 1 次预热', () => {
  const queue = pacedQueue(), calls = [];
  const [a, b, c] = Array.from({ length: 3 }, () => new THREE.Texture());
  const renderer = { initTexture: tex => calls.push(tex.uuid) };
  const mat = new THREE.MeshStandardMaterial({ map: a, normalMap: b, roughnessMap: c, metalnessMap: a });
  const geo = new THREE.BufferGeometry();
  const root = new THREE.Group().add(new THREE.Mesh(geo, [mat, mat]), new THREE.Mesh(geo, mat));
  assert.deepEqual(collectObjectTextures(root).map(tex => tex.uuid).sort(), [a.uuid, b.uuid, c.uuid].sort());
  assert.equal(queue.enqueueTextures([a, b, a, b]), 2);
  assert.equal(queue.enqueueTextures([c], { priority: 90 }), 1);
  assert.equal(queue.flushFrame({ renderer, maxTextures: 2 }).processedTextures, 2);
  assert.deepEqual(calls, [c.uuid, a.uuid]);
  assert.equal(queue.enqueueTextures([a, b, c]), 0);
  assert.equal(queue.flushFrame({ renderer }).processedTextures, 1);
  assert.deepEqual(calls, [c.uuid, a.uuid, b.uuid]);
  assert.equal(queue.getDiagnostics().totalFlushedTextures, 3);
  for (const resource of [geo, mat, a, b, c]) resource.dispose();
});

test('按所有者、信号和整体清理均解开等待并摘除监听', async () => {
  const queue = pacedQueue(), ownerA = {}, ownerB = {};
  const controller = new AbortController(), other = new AbortController();
  const run = () => assert.fail('已取消任务仍被执行');
  const byOwner = queue.enqueueTask({ run, owner: ownerA, signal: controller.signal });
  const bySignal = queue.enqueueTask({ run, owner: ownerB, signal: controller.signal });
  const byClear = queue.enqueueTask({ run, owner: ownerB, signal: other.signal });
  const tex = new THREE.Texture();
  queue.enqueueTextures([tex], { owner: ownerA });
  queue.registerDriver(Symbol());
  assert.equal(queue.cancelByOwner(ownerA), 2);
  assert.equal(await byOwner, null);
  assert.equal(getEventListeners(controller.signal, 'abort').length, 1);
  assert.equal(queue.enqueueTextures([tex], { owner: ownerB }), 1);
  controller.abort();
  assert.equal(await bySignal, null);
  assert.equal(await queue.enqueueTask({ signal: controller.signal, run }), null);
  assert.equal(getEventListeners(controller.signal, 'abort').length, 0);
  queue.clear();
  assert.equal(await byClear, null);
  assert.equal(getEventListeners(other.signal, 'abort').length, 0);
  assert.deepEqual(queue.getDiagnostics(), { pendingTasks: 0, pendingTextures: 0,
    activeDrivers: 0, framePaced: true, totalFlushedTasks: 0, totalFlushedTextures: 0 });
  assert.equal(queue.flushFrame().processedTasks, 0);
});

test('同级先进先出，单项失败后继续换模并释放监听', async () => {
  const queue = pacedQueue(), controller = new AbortController(), order = [];
  const failed = queue.enqueueTask({ signal: controller.signal, run: () => {
    order.push('先'); throw new Error('加载失败');
  } });
  const next = queue.enqueueTask({ signal: controller.signal, run: () => order.push('后') });
  queue.flushFrame();
  await assert.rejects(failed, /加载失败/);
  await next;
  assert.deepEqual(order, ['先', '后']);
  assert.equal(getEventListeners(controller.signal, 'abort').length, 0);
});

test('默认调度仅在同时具备帧驱与 rAF 时排队', async t => {
  setGlobal(t, 'requestAnimationFrame', undefined);
  const queue = createModelBudgetQueue(), token = Symbol();
  queue.registerDriver(token);
  let calls = 0;
  const direct = queue.enqueueTask({ run: () => ++calls });
  assert.equal(calls, 1);
  assert.equal(await direct, 1);
  Object.defineProperty(globalThis, 'requestAnimationFrame', { value: () => {} });
  assert.ok(queue.isFramePaced());
  const pending = queue.enqueueTask({ run: () => ++calls });
  queue.unregisterDriver(token);
  assert.equal(await pending, null);
  assert.equal(calls, 1);
  assert.equal(queue.isFramePaced(), false);
  assert.equal(await queue.enqueueTask({ run: () => ++calls }), 2);
});

test('实体换模在出队时重新核对存活、挂载位置、槽位和宝箱血量', async t => {
  setGlobal(t, 'window', {});
  setGlobal(t, 'requestAnimationFrame', () => {});
  resetModelLoaderCache();
  t.after(resetModelLoaderCache);
  const queue = defaultModelBudgetQueue;
  queue.registerDriver(Symbol());
  const slots = { crate: { url: 'test-crate', status: 'ready' } };
  t.mock.method(globalThis, 'fetch', async () => Response.json({ version: 1, slots }));
  const source = new THREE.Group();
  const enhance = createModelEnhancer({ loadProto: async () => ({ gltf: { scene: source }, baseMinY: 0 }) });
  // 以真实入队为同步点，避免用 sleep 猜测动态导入何时结束。
  const enqueue = queue.enqueueTask;
  let queued;
  t.mock.method(queue, 'enqueueTask', opts => {
    const result = enqueue(opts);
    queued.resolve();
    return result;
  });
  for (const invalidate of [
    g => { g.userData.modelDisposed = true; },
    g => g.userData.bodyRoot.removeFromParent(),
    g => { g.userData.entity.archetype = 'cursed-chest'; },
    g => { g.userData.entity.hp = 0; },
    () => {},
  ]) {
    const g = new THREE.Group(), body = new THREE.Group(), placeholder = new THREE.Group();
    body.userData.isVisualBody = true;
    g.userData.bodyRoot = body;
    g.userData.entity = { hp: 2 };
    g.add(body.add(placeholder));
    queued = Promise.withResolvers();
    const ready = enhance(g, { kind: 'crate' });
    await queued.promise;
    assert.ok(body.children[0] === placeholder);
    invalidate(g);
    queue.flushFrame();
    await ready;
    const live = !g.userData.modelDisposed && body.parent === g && !g.userData.entity.archetype && g.userData.entity.hp > 0;
    assert.equal(body.userData.modelSlot, live ? 'crate' : undefined);
    assert.ok((body.children[0] === placeholder) === !live);
    g.userData.releaseModel?.();
  }
});

test('微顿钳位到 25–42 ms，180 ms 冷却按真实步长计时', t => {
  const fx = new EntityVfxController({ THREE });
  t.after(() => fx.dispose());
  assert.ok(fx.triggerHitStop({ durationMs: 60 }));
  near(fx.advanceVisualTime(0.02), 0.02 * 0.14);
  near(fx.advanceVisualTime(0.03), 0.022 * 0.14 + 0.008);
  assert.equal(fx.hitStopActive, false);
  assert.equal(fx.triggerHitStop(), false);
  near(fx.advanceVisualTime(0.129), 0.129);
  assert.equal(fx.triggerHitStop(), false);
  near(fx.advanceVisualTime(0.002), 0.002);
  assert.ok(fx.triggerHitStop({ durationMs: 10 }));
  near(fx.advanceVisualTime(0.03), 0.025 * 0.14 + 0.005);
  near(fx.advanceVisualTime(0.016), 0.016);
});

test('减少动态效果禁用微顿并减弱微震，首次受击只更新预挂的高光 uniform', t => {
  const normal = new EntityVfxController({ THREE });
  const reduced = new EntityVfxController({ THREE, reducedMotion: true });
  t.after(() => { normal.dispose(); reduced.dispose(); });
  assert.equal(reduced.triggerHitStop(), false);
  near(reduced.advanceVisualTime(0.01), 0.01);
  for (const fx of [normal, reduced]) {
    fx.triggerImpactShake({ crit: true });
    fx.update(0.01, 1, () => null);
  }
  assert.ok(reduced.cameraShakeOffset.length() > 0);
  assert.ok(reduced.cameraShakeOffset.length() < normal.cameraShakeOffset.length());

  const mat = new THREE.MeshStandardMaterial(), geo = new THREE.BoxGeometry();
  const mesh = new THREE.Mesh(geo, mat), group = new THREE.Group().add(mesh);
  mat.userData.instanceOwned = true;
  const uniform = ensureHitFresnelMaterial(mat, THREE), version = mat.version;
  assert.equal(uniform.value, 0);
  normal.triggerHit('enemy', group);
  normal.update(0.016, 1.016, () => group);
  assert.ok(mesh.material === mat);
  assert.equal(uniform.value, 1);
  assert.equal(mat.version, version);
  normal.clear();
  assert.equal(uniform.value, 0);
  geo.dispose(); mat.dispose();
});

test('高档 Bloom 命中脉冲限幅并衰减，低档忽略脉冲', () => {
  class Composer {
    constructor(_renderer, target) { this.target = target; }
    addPass() {}
    setPixelRatio() {}
    setSize() {}
    dispose() { this.target.dispose(); }
  }
  class BloomPass {
    constructor(_size, strength) { this.strength = strength; }
  }
  const pipeline = new LayeredPostPipeline({ THREE, quality: 'high',
    renderer: { getSize: size => size.set(64, 64), getPixelRatio: () => 1 },
    postModules: { EffectComposer: Composer, RenderPass: class {}, UnrealBloomPass: BloomPass, OutputPass: class {} },
  });
  const base = pipeline.bloomPass.strength;
  near(pipeline.pulseImpact(0.5), 0.12);
  near(pipeline.bloomPass.strength, base + 0.12);
  pipeline.updateImpact(0.1);
  assert.ok(pipeline.bloomPass.strength > base && pipeline.bloomPass.strength < base + 0.031);
  pipeline.updateImpact(1);
  near(pipeline.bloomPass.strength, base);
  pipeline.setQuality('low');
  assert.equal(pipeline.pulseImpact(0.5), 0);
  pipeline.setQuality('high');
  pipeline.pulseImpact(0.5);
  pipeline.dispose();
  assert.equal(pipeline._impactBoost, 0);
  assert.ok(!pipeline.bloomPass && !pipeline.composer);
});

test('三剑拖尾的实测宽长、透明度和衰减随武器切换，附魔后混色', t => {
  const hero = heroModel(), data = hero.userData;
  t.after(() => data.releaseModel());
  const trail = hero.getObjectByName('weaponTrailRibbon');
  assert.ok(trail?.parent === hero.getObjectByName('heroSword'));
  const measured = {};
  for (const [weapon, profile] of Object.entries(WEAPON_TRAIL_PROFILES)) {
    data.setWeapon(weapon);
    data.updateWeaponTrail({ active: true, progress: 0 });
    assert.equal(trail.visible, false);
    data.updateWeaponTrail({ active: true, progress: 0.5 });
    assert.ok(trail.visible && trail.material.opacity > 0);
    const peak = trail.material.opacity, width = trail.scale.x, length = trail.scale.y;
    near(peak, profile.maxOpacity);
    data.updateWeaponTrail({ active: true, progress: 0.25 });
    const fade = trail.material.opacity / peak;
    near(fade, Math.sin(Math.PI / 4) ** profile.fadePower);
    measured[weapon] = { peak, width, length, fade };
  }
  const { greatsword, balanced, rapier } = measured;
  assert.ok(greatsword.width > balanced.width && balanced.width > rapier.width);
  assert.ok(greatsword.length > rapier.length && rapier.length > balanced.length);
  assert.ok(greatsword.peak > rapier.peak && rapier.peak > balanced.peak);
  assert.ok(greatsword.fade > balanced.fade && balanced.fade > rapier.fade);
  const plain = trail.material.color.getHex();
  data.setWeaponEnchant('fire');
  const fire = hero.getObjectByName('swordEnchantEdge').material.color.getHex();
  const mixed = trail.material.color.getHex();
  assert.ok(mixed !== plain && mixed !== fire);
  const materials = ['weaponTrailRibbon', 'swordEnchantGlow', 'swordEnchantEdge'].map(name =>
    t.mock.method(hero.getObjectByName(name).material, 'dispose'));
  const holder = hero.getObjectByName('glbHolder');
  holder.add(new THREE.Group());
  data.releaseWeapon();
  assert.equal(holder.children.length, 0);
  assert.ok(materials.every(spy => spy.mock.callCount() === 1));
});

test('旧暴击签名和三种风格的字形共用一个实例网格', () => {
  const scene = new THREE.Scene(), pool = new FloatingNumberPool({ THREE, scene });
  const point = { x: 1, y: 2, z: 3, amount: 18 };
  for (const style of [{ isCrit: true, tag: 'CRIT' }, { crit: true }, { shatter: true }, { resonance: true }]) {
    pool.spawn({ ...point, ...style });
  }
  pool.update(0.01);
  assert.equal(pool.activeNumberCount, 4);
  assert.equal(pool.activeGlyphCount, 4 + 4 + 3 + 3);
  assert.equal(scene.children.length, 1);
  assert.ok(scene.children[0] === pool.mesh && pool.mesh.isInstancedMesh);
  // 两种暴击签名产生相同的词条、数字、感叹号图集坐标。
  const uv = pool.geometry.getAttribute('aUvRect').array;
  assert.deepEqual(uv.slice(6 * 4, 10 * 4), uv.slice(10 * 4, 14 * 4));
  pool.dispose();
  assert.equal(scene.children.length, 0);
  assert.equal(pool.activeNumberCount + pool.activeGlyphCount, 0);
});

test('破甲仅在生命周期 15%–25% 放慢位移并点亮描边', t => {
  const pool = new FloatingNumberPool({ THREE });
  t.after(() => pool.dispose());
  pool.spawn({ amount: 18, shatter: true });
  const m = new THREE.Matrix4(), pulse = pool.geometry.getAttribute('aOutlinePulse');
  function sample(dt) {
    pool.update(dt);
    pool.mesh.getMatrixAt(0, m);
    return { y: m.elements[13], pulse: pulse.getX(0) };
  }
  const dt = 0.96 * 0.025;
  const before = sample(0.96 * 0.125), start = sample(dt), inside = sample(dt);
  assert.equal(before.pulse, 0);
  assert.ok(inside.pulse > 0);
  const slowed = inside.y - start.y;
  assert.ok(slowed > 0 && slowed < (start.y - before.y) * 0.35);
  const end = sample(3 * dt), after = sample(dt);
  assert.equal(after.pulse, 0);
  assert.ok(after.y - end.y > slowed * 2);
});

test('暴击提前弹起，共鸣延续弹跳，两者寿命均长于普通飘字', t => {
  function curve(style) {
    const pool = new FloatingNumberPool({ THREE });
    t.after(() => pool.dispose());
    pool.spawn({ ...style, amount: 18 });
    const m = new THREE.Matrix4();
    function scaleAtStep(dt) {
      pool.update(dt);
      pool.mesh.getMatrixAt(0, m);
      return m.elements[5];
    }
    const early = scaleAtStep(0.064), middle = scaleAtStep(0.136), late = scaleAtStep(0.25);
    return { early, middle, late, pool };
  }
  const normal = curve({}), crit = curve({ crit: true }), resonance = curve({ resonance: true });
  assert.ok(crit.early / crit.middle > 1.5);
  near(normal.middle, normal.late);
  near(crit.middle, crit.late);
  assert.ok(resonance.middle > resonance.late * 1.1);
  for (const { pool } of [normal, crit, resonance]) pool.update(0.35);
  assert.equal(normal.pool.activeGlyphCount, 0);
  assert.ok(crit.pool.activeGlyphCount > 0 && resonance.pool.activeGlyphCount > 0);
  crit.pool.update(0.14); resonance.pool.update(0.14);
  assert.equal(crit.pool.activeGlyphCount, 0);
  assert.ok(resonance.pool.activeGlyphCount > 0);
  resonance.pool.update(0.05);
  assert.equal(resonance.pool.activeGlyphCount, 0);
});
