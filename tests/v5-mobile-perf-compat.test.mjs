import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { runInNewContext } from 'node:vm';
import * as THREE from '../public/vendor/three/three.module.js';
import { GLTFLoader } from '../public/vendor/three/addons/loaders/GLTFLoader.js';
import { signalAny, signalTimeout } from '../public/signal-compat.mjs';
import { createAudioSystem, resolveAudioFormats } from '../public/audio.mjs';
import { attachSlotPrefab, getPrototypeCacheStats, loadSlotPrototype, resetModelLoaderCache, setPrototypeCacheLimit } from '../public/model-loader.mjs';
import { LayeredPostPipeline } from '../public/vfx/vfx-post.mjs';

const source = name => readFileSync(new URL(`../public/${name}`, import.meta.url), 'utf8');
const worldUrl = new URL('../public/scene.mjs?v5-mobile-perf-compat', import.meta.url).href;
const hooks = registerHooks({
  resolve(specifier, context, next) {
    const path = specifier.startsWith('/shared/') ? new URL(`../src/${specifier.slice(8)}`, import.meta.url).href : specifier;
    return next(path, context);
  },
  load(url, context, next) {
    const result = next(url, context);
    if (url !== worldUrl) return result;
    return { ...result, source: String(result.source)
      .replace('new THREE.WebGLRenderer(', 'new canvas.Renderer(')
      .replace('new THREE.PMREMGenerator(renderer)', 'new renderer.PMREMGenerator()') };
  },
});
const { WorldScene, resolveRendererProfile } = await import(worldUrl);
const { LayerScene } = await import('../public/layer-scene.mjs');
hooks.deregister();

function replace(t, target, property, value) {
  const descriptor = Object.getOwnPropertyDescriptor(target, property);
  Object.defineProperty(target, property, { configurable: true, writable: true, value });
  t.after(() => {
    if (descriptor) Object.defineProperty(target, property, descriptor);
    else delete target[property];
  });
}

test('AbortSignal 回退转发原因、处理已中止信号并清理监听器', async t => {
  replace(t, AbortSignal, 'timeout', undefined);
  replace(t, AbortSignal, 'any', undefined);
  const time = signalTimeout(5);
  await delay(15);
  assert.equal(time.reason.name, 'TimeoutError');
  const first = new AbortController(), second = new AbortController();
  const remove = t.mock.method(first.signal, 'removeEventListener');
  const merged = signalAny([first.signal, null, second.signal]);
  assert.equal(merged.aborted, false);
  const reason = new Error('cancelled');
  second.abort(reason);
  assert.equal(merged.reason, reason);
  assert.equal(remove.mock.callCount(), 1);
  assert.equal(signalAny([first.signal, second.signal]).reason, reason);
  assert.equal(signalAny([null, first.signal]), first.signal);
  assert.equal(signalAny([]), undefined);
  for (const name of ['connection.mjs', 'app.mjs']) assert.doesNotMatch(source(name), /AbortSignal\.(timeout|any)\s*\(/);
});

test('桌面、移动和软件渲染档位', () => {
  const desktop = { devicePixelRatio: 3 };
  const phone = { ...desktop, navigator: { userAgent: 'iPhone', hardwareConcurrency: 4 } };
  assert.deepEqual(resolveRendererProfile({ win: desktop }), {
    isMobile: false, antialias: true, pixelRatio: 1.5, defaultQuality: 'high', dustCount: 144,
  });
  assert.deepEqual(resolveRendererProfile({ win: phone }), {
    isMobile: true, antialias: false, pixelRatio: 1, defaultQuality: 'low', dustCount: 48,
  });
  const fast = { ...phone, location: { search: '?touch=1' }, navigator: { hardwareConcurrency: 8, deviceMemory: 8 } };
  assert.equal(resolveRendererProfile({ win: fast }).pixelRatio, 1.25);
  assert.equal(resolveRendererProfile({ win: fast, software: true }).pixelRatio, 1);
});

test('WebGL 恢复换掉环境贴图和后处理，保留当前档位及外部回调', async t => {
  const canvas = new EventTarget(), win = Object.assign(new EventTarget(), { devicePixelRatio: 3, location: { search: '?mobile=1' } });
  const storage = new Map(), targets = [];
  let scene;
  t.after(() => scene?.dispose());
  replace(t, globalThis, 'window', win);
  replace(t, globalThis, 'ResizeObserver', class { observe() {} disconnect() {} });
  replace(t, globalThis, 'localStorage', { getItem: key => storage.get(key), setItem: (key, value) => storage.set(key, value) });
  canvas.getBoundingClientRect = () => ({ left: 0, top: 0, width: 320, height: 180 });
  canvas.Renderer = class {
    isWebGLRenderer = true;
    shadowMap = {};
    PMREMGenerator = class {
      fromEquirectangular() {
        const target = { texture: new THREE.Texture(), dispose: t.mock.fn() };
        targets.push(target);
        return target;
      }
      dispose() {}
    };
    constructor({ antialias }) { this.antialias = antialias; }
    getContext() { return { getParameter: () => 'GPU' }; }
    setPixelRatio(ratio) { this.ratio = ratio; }
    setSize() {}
    dispose() {}
  };
  scene = new WorldScene(canvas);
  assert.equal(scene.renderer.antialias, false);
  scene.heroScene = new THREE.Scene();
  scene.onContextRestored = t.mock.fn();
  scene.resize = t.mock.fn();
  scene.restoreLayerContext = LayerScene.prototype.restoreLayerContext;
  scene._buildPostPipeline = LayerScene.prototype._buildPostPipeline;
  scene._vfxWarmedModes = new Set(['hdr']);
  scene._postModules = { LayeredPostPipeline: class {
    constructor({ quality }) { this.quality = quality; }
    setSize(...size) { this.size = size; }
    setQuality(quality) { this.quality = quality; }
  } };
  const oldPipeline = { quality: 'medium', dispose: t.mock.fn() };
  scene.postPipeline = oldPipeline;
  const restore = new Event('webglcontextrestored');
  canvas.dispatchEvent(restore);
  assert.equal(targets[0].dispose.mock.callCount(), 1);
  assert.equal(scene.scene.environment, targets[1].texture);
  assert.equal(scene.heroScene.environment, targets[1].texture);
  assert.equal(oldPipeline.dispose.mock.callCount(), 1);
  assert.equal(scene.postPipeline.quality, 'medium');
  assert.deepEqual(scene.postPipeline.size, [320, 180]);
  assert.equal(scene._vfxWarmedModes.size, 0);
  assert.equal(scene.resize.mock.callCount(), 1);
  assert.deepEqual(scene.onContextRestored.mock.calls[0].arguments, [restore]);

  LayerScene.prototype.initDust.call(scene);
  assert.equal(scene.dust.geometry.attributes.position.count, 48);
  t.after(() => { scene.dust.geometry.dispose(); scene.dust.material.dispose(); });
  const layer = LayerScene.prototype;
  layer.setRenderQuality.call(scene, 'medium');
  assert.equal(scene.renderer.ratio, 1.25);
  assert.equal(layer.readStoredQuality.call(scene), 'medium');
  layer.setRenderQuality.call(scene, 'low', { persist: false });
  assert.equal(scene.renderer.ratio, 1);
  assert.equal(layer.getRenderQuality.call(scene), 'low');
  assert.equal(layer.readStoredQuality.call(scene), 'medium');
});

test('模型 LRU 刷新命中顺序，释放最旧空闲母版并保护引用和 hero', async t => {
  replace(t, globalThis, 'window', { location: { search: '?mobile=1' } });
  resetModelLoaderCache();
  assert.equal(getPrototypeCacheStats().limit, 32);
  setPrototypeCacheLimit(3);
  const slots = Object.fromEntries(['hero', 'a', 'b', 'c', 'd'].map(slot => [slot, { url: `/models/${slot}-v5.glb` }]));
  const assets = new Map();
  t.mock.method(globalThis, 'fetch', async () => Response.json({ version: 1, slots }));
  t.mock.method(GLTFLoader.prototype, 'loadAsync', async url => {
    const scene = new THREE.Group();
    const geometry = new THREE.BoxGeometry(), texture = new THREE.Texture();
    const material = new THREE.MeshStandardMaterial({ map: texture });
    const disposed = [geometry, material, texture].map(resource => t.mock.method(resource, 'dispose'));
    assets.set(url, disposed);
    scene.add(new THREE.Mesh(geometry, material));
    return { scene };
  });
  const disposals = slot => assets.get(slots[slot].url).map(spy => spy.mock.callCount());
  const parent = new THREE.Group();
  t.after(() => { setPrototypeCacheLimit(0); resetModelLoaderCache(); });
  const hero = await loadSlotPrototype('hero');
  const a = await loadSlotPrototype('a');
  await loadSlotPrototype('b');
  assert.equal((await loadSlotPrototype('a')).gltf, a.gltf);
  await loadSlotPrototype('c');
  assert.deepEqual(disposals('b'), [1, 1, 1]);
  const release = await attachSlotPrefab(parent, 'a');
  assert.equal(parent.children.length, 1);
  await loadSlotPrototype('d');
  assert.deepEqual(disposals('c'), [1, 1, 1]);
  assert.deepEqual(disposals('a'), [0, 0, 0]);
  assert.deepEqual(getPrototypeCacheStats(), { size: 3, limit: 3, activeUrls: [slots.a.url] });
  setPrototypeCacheLimit(1);
  assert.equal(getPrototypeCacheStats().size, 2);
  release();
  release();
  assert.deepEqual(disposals('a'), [1, 1, 1]);
  assert.deepEqual(disposals('hero'), [0, 0, 0]);
  assert.equal((await loadSlotPrototype('hero')).gltf, hero.gltf);
  assert.deepEqual(getPrototypeCacheStats(), { size: 1, limit: 1, activeUrls: [] });
});

test('iOS 手势同步构造并 resume AudioContext，优先请求 m4a', async t => {
  const requests = [], listeners = new Map(), calls = [];
  const doc = {
    defaultView: { navigator: { userAgent: 'iPhone AppleWebKit' } },
    createElement: () => ({ canPlayType: () => 'maybe' }),
    addEventListener: (type, callback, capture) => listeners.set(type, { callback, capture }),
    removeEventListener: type => listeners.delete(type),
  };
  assert.deepEqual(resolveAudioFormats(doc, doc.defaultView.navigator), ['m4a', 'webm', 'ogg']);
  assert.deepEqual(resolveAudioFormats(doc, { userAgent: 'AppleWebKit Chrome' }), ['ogg', 'webm']);
  assert.deepEqual(resolveAudioFormats({}, doc.defaultView.navigator), ['ogg', 'webm']);
  const noVorbis = { createElement: () => ({ canPlayType: type => type.startsWith('audio/mp4') ? 'maybe' : '' }) };
  assert.deepEqual(resolveAudioFormats(noVorbis, {}), ['m4a', 'webm', 'ogg']);
  replace(t, globalThis, 'AudioContext', class {
    state = 'suspended';
    currentTime = 1;
    constructor() { calls.push('construct'); }
    async resume() { calls.push('resume'); this.state = 'running'; }
    createGain() { return { gain: {}, connect() {} }; }
    async decodeAudioData() { return {}; }
  });
  const audio = createAudioSystem({ doc, fetchImpl: async url => {
    requests.push(url);
    return url.endsWith('.json') ? Response.json({ sfxGroups: { attack: ['sfx-test.m4a'] } }) : new Response(new Uint8Array([1]));
  } });
  t.after(() => audio.dispose());
  audio.init();
  for (const type of ['pointerdown', 'touchend', 'click', 'keydown']) assert.equal(listeners.get(type)?.capture, true);
  listeners.get('pointerdown').callback({ type: 'pointerdown', pointerType: 'touch' });
  assert.deepEqual(calls, []);
  const result = listeners.get('touchend').callback({ type: 'touchend' });
  assert.deepEqual(calls, ['construct', 'resume']);
  assert.equal(audio.unlock(), result);
  assert.equal(await result, true);
  assert.equal(listeners.has('click'), false);
  await audio.playSfx('sfx-test');
  assert.deepEqual(requests, ['/assets/audio/audio-manifest.json', '/assets/audio/sfx/sfx-test.m4a']);
});

test('首次状态就绪后桌面自动进入，触屏按钮同步解锁音频', () => {
  const app = source('app.mjs');
  const start = app.indexOf('function finalizeBootSplash()');
  const endMatch = start >= 0 ? app.slice(start).match(/\r?\nif\s*\([^\n]*BiliApp\|MicroMessenger/) : null;
  assert.ok(start >= 0 && endMatch?.index > 0, '应能精确截取 finalizeBootSplash 函数体');
  const finalize = app.slice(start, start + endMatch.index);
  assert.doesNotMatch(finalize, /BiliApp|MicroMessenger/);
  function boot(touch, search, ready) {
    const calls = [];
    const nodes = {
      bootSplash: { remove: () => calls.push('remove') },
      bootSplashText: { textContent: '' },
      bootEnterBtn: { hidden: true },
    };
    runInNewContext(finalize + '\nfinalizeBootSplash();', {
      $: id => nodes[id], state: {}, isTouchMode: () => touch, detectTouchCapability: () => touch,
      bootParams: new URLSearchParams(search), bootAudioReady: ready,
      window: { __ashwoodAudioUnlock: () => calls.push('unlock') },
    });
    return { calls, enter: nodes.bootEnterBtn };
  }
  assert.deepEqual(boot(false, '', false).calls, ['remove']);
  assert.deepEqual(boot(true, '?autoboot=1', false).calls, ['remove']);
  assert.equal(boot(true, '', false).enter.hidden, true);
  const { calls, enter } = boot(true, '', true);
  assert.equal(enter.hidden, false);
  enter.onclick();
  assert.deepEqual(calls, ['unlock', 'remove']);
});

test('首屏字节数、移动端遮罩、WebView 提示和切后台存档', () => {
  const html = source('index.html');
  const style = html.match(/<style id="bootSplashStyle">[\s\S]+?<\/style>/)?.[0];
  const splash = html.match(/<div id="bootSplash"[\s\S]+?<\/div><\/div>/)?.[0];
  assert.ok(style && splash);
  assert.ok(Buffer.byteLength(style + splash) < 1800);
  assert.match(splash, /id="bootEnterBtn"[^>]+hidden/);
  assert.match(html, /id="webviewNotice"[^>]+hidden/);
  const css = source('mobile.css');
  assert.match(css, /html:is\(\[data-touch-mode="1"\], \[data-toy-mode="1"\]\)[^{]+\.v4-quick-btn[^}]+backdrop-filter: none/);
  assert.match(css, /@media \(pointer: coarse\)\s*\{\s*:is\(\.v4-quick-btn[^}]+backdrop-filter: none/);
  assert.doesNotMatch(css, /(?:-webkit-)?backdrop-filter:\s*(?!none\b)\S/);

  const app = source('app.mjs'), connection = source('connection.mjs');
  const flush = app.slice(app.indexOf("window.addEventListener('pagehide'"), app.indexOf('/** 渲染与本地移动预测'));
  const window = new EventTarget(), document = new EventTarget(), beacons = [];
  const state = { location: 'hub' };
  let now = 100;
  runInNewContext(flush, { window, document, globalThis: { document }, state, Date: { now: () => now },
    movement: { packet: () => ({}) }, navigator: { sendBeacon: url => (beacons.push(url), true) } });
  document.hidden = true;
  document.dispatchEvent(new Event('visibilitychange'));
  assert.deepEqual(beacons, []);
  state.location = 'world';
  document.dispatchEvent(new Event('visibilitychange'));
  window.dispatchEvent(new Event('pagehide'));
  assert.deepEqual(beacons, ['/api/save', '/api/input']);
  now += 1000;
  window.dispatchEvent(new Event('pagehide'));
  assert.deepEqual(beacons.slice(-2), ['/api/input', '/api/save']);
  assert.match(connection, /localTransport\.flushSave\(\)\.catch/);
  for (const type of ['pagehide', 'visibilitychange']) {
    assert.match(connection, new RegExp(`addEventListener\\?\\.\\('${type}'`));
    assert.match(connection, new RegExp(`removeEventListener\\?\\.\\('${type}'`));
  }
});

test('后处理自动降级忽略冷加载单帧尖峰并在切管线前异步预编着色器', async () => {
  const downgraded = [];
  const compiledTargets = [];
  let activeTarget = { tag: 'hdr-rt' };
  const programs = [];
  let readyPolls = 0;
  const renderer = {
    info: { programs },
    getSize: v => v.set(64, 64),
    getPixelRatio: () => 1,
    getRenderTarget: () => activeTarget,
    setRenderTarget: target => { activeTarget = target; },
    compile(sc) {
      compiledTargets.push({ scene: sc.name, target: activeTarget });
      programs.push({
        isReady: () => ++readyPolls >= 2,
      });
    },
  };
  class Composer {
    constructor(_r, target) { this.renderTarget1 = target; this.target = target; }
    addPass() {}
    setPixelRatio() {}
    setSize() {}
    dispose() { this.target?.dispose?.(); }
  }
  const scene = new THREE.Scene(); scene.name = 'main';
  const heroScene = new THREE.Scene(); heroScene.name = 'hero';
  const camera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
  const pipeline = new LayeredPostPipeline({
    THREE, renderer, scene, heroScene, camera, quality: 'high', autoDowngrade: true,
    onAutoDowngrade: q => downgraded.push(q),
    postModules: { EffectComposer: Composer, RenderPass: class {}, UnrealBloomPass: class { dispose() {} }, OutputPass: class { dispose() {} } },
  });

  // 初始 10 帧冷却窗内的慢帧与单帧冷加载尖峰都不应毒化自动降级。
  for (let i = 0; i < 10; i++) pipeline.recordFrameMs(35);
  assert.deepEqual(downgraded, []);
  pipeline.recordFrameMs(1038);
  for (let i = 0; i < 34; i++) pipeline.recordFrameMs(16.6);
  assert.deepEqual(downgraded, []);
  assert.equal(pipeline.quality, 'high');

  // 持续 35 帧真实慢渲染（即使单帧超过 80ms，封顶后中位数仍 > 21.5ms）必须触发降级回调。
  for (let i = 0; i < 35; i++) pipeline.recordFrameMs(i % 2 === 0 ? 52 : 95);
  assert.deepEqual(downgraded, ['medium']);
  assert.equal(pipeline._switching, true);

  // 切到 low 时先切 renderTarget=null 触发异步预编，等待 isReady() 完成后才原子改 quality。
  const pending = pipeline.transitionQuality('low', { timeoutMs: 500 });
  assert.equal(pipeline.quality, 'high');
  assert.equal(activeTarget.tag, 'hdr-rt');
  assert.deepEqual(compiledTargets.map(x => [x.scene, x.target]), [['main', null], ['hero', null]]);
  assert.equal(await pending, true);
  assert.equal(pipeline.quality, 'low');
  assert.equal(pipeline._switching, false);
  pipeline.dispose();

  // 无 compile 回退直接调用 setQuality 时必须清零 _switching，防止 medium -> low 自动降级被永久锁死。
  const fallbackDowngrades = [];
  const fallbackPipeline = new LayeredPostPipeline({
    THREE,
    renderer: { getSize: v => v.set(64, 64), getPixelRatio: () => 1 },
    scene,
    heroScene,
    camera,
    quality: 'high',
    autoDowngrade: true,
    onAutoDowngrade: q => {
      fallbackDowngrades.push(q);
      fallbackPipeline.setQuality(q);
    },
    postModules: { EffectComposer: Composer, RenderPass: class {}, UnrealBloomPass: class { dispose() {} }, OutputPass: class { dispose() {} } },
  });
  for (let i = 0; i < 10; i++) fallbackPipeline.recordFrameMs(16);
  for (let i = 0; i < 35; i++) fallbackPipeline.recordFrameMs(35);
  assert.deepEqual(fallbackDowngrades, ['medium']);
  assert.equal(fallbackPipeline.quality, 'medium');
  assert.equal(fallbackPipeline._switching, false);
  for (let i = 0; i < 10; i++) fallbackPipeline.recordFrameMs(16);
  for (let i = 0; i < 35; i++) fallbackPipeline.recordFrameMs(35);
  assert.deepEqual(fallbackDowngrades, ['medium', 'low']);
  assert.equal(fallbackPipeline.quality, 'low');
  assert.equal(fallbackPipeline._switching, false);
  fallbackPipeline.dispose();

  // high -> medium 切换预热应包含 bloomPass.blendMaterial，且直接 setQuality 会递增 _transitionToken 取消陈旧异步过渡。
  const prewarmedMats = [];
  const blendMat = new THREE.MeshBasicMaterial();
  const hiPassMat = new THREE.MeshBasicMaterial();
  const compMat = new THREE.MeshBasicMaterial();
  const blurMat = new THREE.MeshBasicMaterial();
  const outputMat = new THREE.MeshBasicMaterial();
  const swapPrograms = [];
  const swapRenderer = {
    info: { programs: swapPrograms },
    getSize: v => v.set(64, 64),
    getPixelRatio: () => 1,
    getRenderTarget: () => activeTarget,
    setRenderTarget: target => { activeTarget = target; },
    compile(sc) {
      sc.traverse(obj => { if (obj.isMesh && obj.material) prewarmedMats.push(obj.material); });
      swapPrograms.push({ isReady: () => false });
    },
  };
  const swapPipeline = new LayeredPostPipeline({
    THREE,
    renderer: swapRenderer,
    scene,
    heroScene,
    camera,
    quality: 'high',
    autoDowngrade: false,
    postModules: {
      EffectComposer: Composer,
      RenderPass: class {},
      UnrealBloomPass: class {
        materialHighPassFilter = hiPassMat;
        separableBlurMaterials = [blurMat];
        compositeMaterial = compMat;
        blendMaterial = blendMat;
        dispose() {}
      },
      OutputPass: class { material = outputMat; dispose() {} },
    },
  });
  const staleTransition = swapPipeline.transitionQuality('low', { timeoutMs: 200 });
  assert.equal(swapPipeline._switching, true);
  const tokenBefore = swapPipeline._transitionToken;
  swapPipeline.setQuality('medium');
  assert.equal(swapPipeline._switching, false);
  assert.ok(swapPipeline._transitionToken > tokenBefore);
  assert.equal(swapPipeline.quality, 'medium');
  assert.equal(prewarmedMats.includes(blendMat), true);
  assert.equal(await staleTransition, false);
  assert.equal(swapPipeline.quality, 'medium');
  swapPipeline.dispose();
  for (const m of [blendMat, hiPassMat, compMat, blurMat, outputMat]) m.dispose();
});

test('low 升级 HDR 预热 VFX 着色器时分配临时 HalfFloatType 目标并在编译结束后释放', async () => {
  const seenTargets = [];
  let currentTarget = null;
  const renderer = {
    getRenderTarget: () => currentTarget,
    setRenderTarget: target => {
      currentTarget = target;
      seenTargets.push(target);
    },
    compileAsync: async () => {},
  };
  const fake = Object.create(LayerScene.prototype);
  fake.initLayerResources();
  fake.renderer = renderer;
  fake.camera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
  fake.heroScene = new THREE.Scene();
  fake.postPipeline = { quality: 'low', composer: null };
  let disposedProbe = 0;
  const origDispose = THREE.WebGLRenderTarget.prototype.dispose;
  THREE.WebGLRenderTarget.prototype.dispose = function() {
    disposedProbe++;
    return origDispose.call(this);
  };
  try {
    const ok = await fake.warmupVfxShaders({ mode: 'hdr' });
    assert.equal(ok, true);
  } finally {
    THREE.WebGLRenderTarget.prototype.dispose = origDispose;
    fake.__vfxEngine?.dispose();
  }
  const probe = seenTargets.find(t => t instanceof THREE.WebGLRenderTarget);
  assert.ok(probe, 'composer 缺失时应分配临时 HDR WebGLRenderTarget');
  assert.equal(probe.width, 1);
  assert.equal(probe.height, 1);
  assert.equal(probe.texture.type, THREE.HalfFloatType);
  assert.equal(disposedProbe, 1);
  assert.equal(currentTarget, null);
});

test('同世界流式增减远端遗迹仅重建相交边缘区块，保留脚下区块与动态实体', () => {
  const removedChunks = [];
  const removedDynamics = [];
  let resetCalls = 0;
  const fake = Object.create(LayerScene.prototype);
  fake.initLayerResources();
  fake.chunks.set('0,0', { group: new THREE.Group(), revision: 0 });
  fake.chunks.set('-1,2', { group: new THREE.Group(), revision: 0 });
  fake.dynamic.set('e1', { g: new THREE.Group(), e: { id: 'e1' } });
  fake.elevationRigs = new Map();
  fake.structureGroup = new THREE.Group();
  fake.postPipeline = { resetPerfWindow() { resetCalls++; } };
  fake.removeChunk = key => { removedChunks.push(key); fake.chunks.delete(key); };
  fake.removeDynamic = entry => { removedDynamics.push(entry.e?.id ?? entry.g?.name); };
  fake.removeElevation = () => {};
  fake.buildStructure = () => {};
  fake.buildEntity = e => { const g = new THREE.Group(); g.name = e.id; return g; };
  fake.updateSpellEffects = () => {};
  fake.updateVision = () => {};
  fake.syncSounds = () => {};

  const outpost = { id: 'outpost', theme: 'outpost', bounds: [2, 2, 26, 26], surfaces: [], walls: [] };
  const farRuin = { id: '-1,2/ruined-bastion', theme: 'ruined-bastion', bounds: [-28, 68, -4, 92], surfaces: [], walls: [] };
  const crateEntity = { id: 'e1', kind: 'crate', x: 10, y: 10, z: 0 };
  const baseState = {
    location: 'world', time: 1,
    world: { id: 'A', version: 'greywood-layers-4', kind: 'persistent', x: 16, y: 16, z: 0 },
    space: { structures: [outpost] },
    entities: [crateEntity], combat: { enemies: [], props: [crateEntity], effects: [], projectiles: [], fields: [] },
  };
  fake.update(baseState);
  assert.equal(resetCalls, 1);
  // 模拟首帧建好两个区块和动态实体后，远处 -1,2 遗迹流式进入。
  const existing = fake.dynamic.get('e1');
  assert.ok(existing);
  removedChunks.length = 0;
  removedDynamics.length = 0;
  fake.chunks.set('0,0', { group: new THREE.Group(), revision: 0 });
  fake.chunks.set('-1,2', { group: new THREE.Group(), revision: 0 });
  fake.update({ ...baseState, time: 2, space: { structures: [outpost, farRuin] } });
  assert.deepEqual(removedChunks, ['-1,2']);
  assert.equal(fake.chunks.has('0,0'), true);
  assert.equal(fake.dynamic.get('e1'), existing);
  assert.deepEqual(removedDynamics, []);
  assert.equal(resetCalls, 1);

  // 深渊螺旋换层或新开局（即使 world.id、arenaBounds 与 structures 相同）必须触发完整 worldScope 重置与性能窗口重置。
  const abyssArena = { id: 'abyss-room', theme: 'abyss', bounds: [0, 0, 32, 32], surfaces: [], walls: [] };
  const abyssProp = { id: 'a1', kind: 'crate', x: 8, y: 8, z: 0 };
  const abyssBase = {
    location: 'world', time: 3,
    world: { id: 'ABYSS', version: 'greywood-layers-4', kind: 'abyss', x: 16, y: 16, z: 0 },
    mission: { id: 'ABYSS', kind: 'abyss', runId: 'run-1', floor: 1 },
    space: { arenaBounds: [0, 0, 32, 32], structures: [abyssArena] },
    entities: [abyssProp], combat: { enemies: [], props: [abyssProp], effects: [], projectiles: [], fields: [] },
  };
  fake.update(abyssBase);
  assert.equal(resetCalls, 2);
  const floor1Entity = fake.dynamic.get('a1');
  assert.ok(floor1Entity);
  removedChunks.length = 0;
  removedDynamics.length = 0;
  fake.chunks.set('0,0', { group: new THREE.Group(), revision: 0 });
  fake.update({ ...abyssBase, time: 4, mission: { ...abyssBase.mission, floor: 2 } });
  assert.deepEqual(removedChunks, ['0,0']);
  assert.deepEqual(removedDynamics, ['a1']);
  assert.notEqual(fake.dynamic.get('a1'), floor1Entity);
  assert.equal(resetCalls, 3);

  const floor2Entity = fake.dynamic.get('a1');
  removedChunks.length = 0;
  removedDynamics.length = 0;
  fake.chunks.set('0,0', { group: new THREE.Group(), revision: 0 });
  fake.update({ ...abyssBase, time: 5, mission: { ...abyssBase.mission, runId: 'run-2', floor: 2 } });
  assert.deepEqual(removedChunks, ['0,0']);
  assert.deepEqual(removedDynamics, ['a1']);
  assert.notEqual(fake.dynamic.get('a1'), floor2Entity);
  assert.equal(resetCalls, 4);
});
