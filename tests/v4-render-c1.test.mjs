import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import * as THREE from '../public/vendor/three/three.module.js';
import { buildEnemyModel, buildPropModel, companionModel, heroModel, registerModelEnhancer } from '../public/models.mjs';
import { attachSlotPrefab, createModelEnhancer, DECOR_SLOTS, mountDecorSlot, mountOrganAttachment, ORGAN_SLOTS, resetModelLoaderCache, syncOrganAttachments } from '../public/model-loader.mjs';
import { GLTFLoader } from '../public/vendor/three/addons/loaders/GLTFLoader.js';
import { buildingSurface, syncOutpostArt } from '../public/outpost-art.mjs';
import { createVfxEngine } from '../public/vfx/vfx-manager.mjs';
import { EntityVfxController } from '../public/vfx/vfx-hit-react.mjs';
import { createWoodlandGround } from '../public/woodland-ground.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const url = path => new URL(path, import.meta.url).href;
const source = file => readFileSync(join(root, file), 'utf8');
const manifestFile = 'public/assets/models/manifest.json';
const moduleUrl = text => `data:text/javascript;base64,${Buffer.from(text).toString('base64')}`;
const digest = path => createHash('sha256').update(readFileSync(path)).digest('hex');

test('94 manifest model files are ready', t => {
  const manifest = JSON.parse(source(manifestFile));
  assert.equal(Object.keys(manifest.slots).length, 94);
  for (const { status, url } of Object.values(manifest.slots)) {
    assert.equal(status, 'ready', url);
    assert.match(url, /^\/assets\/models\/.+\.glb$/);
    const file = join(root, 'public', url);
    assert.ok(existsSync(file), file);
    assert.ok(readFileSync(file).byteLength > 0, file);
  }
});

test('阶段 B 合入的 hero/shadow-core/abyss-portal GLB 节点契约及 10 张指引缩略图全部就位', async t => {
  const bytes = rel => readFileSync(join(root, rel));
  // 直接解析 GLB Chunk-0 JSON，避免 Node 无浏览器环境解码内嵌 WebP 时报错
  const parseGlbNodeNames = rel => {
    const buf = bytes(rel);
    assert.equal(buf.readUInt32LE(0), 0x46546c67, `${rel} 缺少 glTF 魔数`);
    const chunk0Len = buf.readUInt32LE(12);
    assert.equal(buf.readUInt32LE(16), 0x4e4f534a, `${rel} Chunk-0 非 JSON`);
    const gltfJson = JSON.parse(buf.toString('utf8', 20, 20 + chunk0Len));
    return new Set((gltfJson.nodes || []).map(n => n?.name).filter(Boolean));
  };

  const heroNodes = parseGlbNodeNames('public/assets/models/hero.glb');
  for (const nodeName of ['hero_pbr', 'hero_sword', 'WoodlandEquipment']) {
    assert.ok(heroNodes.has(nodeName), `hero.glb 缺少节点 ${nodeName}`);
  }
  const shadowNodes = parseGlbNodeNames('public/assets/models/shadow-core.glb');
  assert.ok(shadowNodes.has('shadow-core_pbr'), 'shadow-core.glb 缺少节点 shadow-core_pbr');
  const portalNodes = parseGlbNodeNames('public/assets/models/abyss-portal.glb');
  assert.ok(portalNodes.has('abyss-portal_pbr'), 'abyss-portal.glb 缺少节点 abyss-portal_pbr');

  // shadow-core 在 GLB 加载完成后隐藏程序化占位核心并保留蚀痕环
  mockGlobal(t, 'window', {});
  resetModelLoaderCache(); t.after(resetModelLoaderCache);
  const manifest = JSON.parse(source(manifestFile));
  t.mock.method(globalThis, 'fetch', async () => Response.json(manifest));
  const coreGroup = buildPropModel({ id: 'core-glb', kind: 'shadow-core', x: 0, y: 0, z: 0, hp: 10 });
  const shadowScene = new THREE.Group();
  const shadowGeo = new THREE.BoxGeometry(1, 1, 1);
  const shadowMat = new THREE.MeshStandardMaterial();
  const shadowMesh = new THREE.Mesh(shadowGeo, shadowMat);
  shadowMesh.name = 'shadow-core_pbr';
  shadowScene.add(shadowMesh);
  t.after(() => { shadowGeo.dispose(); shadowMat.dispose(); });
  const enhance = createModelEnhancer({
    manifestUrl: '/b-test-manifest.json',
    loadProto: async () => ({ gltf: { scene: shadowScene.clone(true) }, baseMinY: 0 }),
  });
  await enhance(coreGroup, { kind: 'shadow-core' });
  t.after(() => coreGroup.userData.releaseModel?.());
  assert.equal(coreGroup.userData.bodyRoot.userData.modelSlot, 'shadow-core');
  assert.equal(coreGroup.userData.shadowCore.visible, false);
  assert.ok(coreGroup.userData.shadowRing.parent === coreGroup);

  for (const png of [
    't1-lightning-rod.png', 't1-barrel.png', 't1-beacon.png', 't2-turbine.png', 't2-shieldbearer.png', 't3-stele.png',
    't3-prism.png', 't4-plant-pad.png', 't4-shadow-core.png', 't5-stele.png', 't5-beacon.png',
  ]) {
    assert.ok(bytes(`public/assets/guide/${png}`).length > 1024, png);
  }
});

const worldGenerator = JSON.stringify(url('../src/generator.mjs'));
const layerSource = source('public/layer-scene.mjs');
const absoluteImports = text => text.replace(/from '(\.\/.+?)'/g, (_, path) => `from ${JSON.stringify(url(`../public/${path.slice(2)}`))}`);
const understoryUrl = moduleUrl(absoluteImports(source('public/woodland-understory.mjs')).replace("'/shared/generator.mjs'", worldGenerator));
const worldUrl = moduleUrl(absoluteImports(source('public/scene.mjs')
  .replace("'./woodland-understory.mjs'", JSON.stringify(understoryUrl))
  .replace("'/shared/generator.mjs'", worldGenerator)
  .replace('new THREE.WebGLRenderer(', 'new canvas.Renderer(')));
const importedScenes = async () => ({
  ...await import(worldUrl),
  ...await import(moduleUrl(absoluteImports(layerSource
    .replace("'./scene.mjs'", JSON.stringify(worldUrl))
    .replace("'/shared/space.mjs'", JSON.stringify(url('../src/space.mjs')))))),
});

test('P0-7 无头入口保留静态导入白名单、楼层与白底 HUD', async () => {
  assert.deepEqual(layerSource.split('\n').slice(0, 8).map(line => line.trimEnd()), [
    "import { createBuildingView } from './layer-building.mjs';",
    "import { createEffectsView } from './layer-effects.mjs';",
    "import { createVisibilityView } from './layer-visibility.mjs';",
    "import { createPickingView } from './layer-picking.mjs';",
    "import * as THREE from './vendor/three/three.module.js';",
    "import { WorldScene } from './scene.mjs';",
    "import { THEME_PALETTES, themeTexture, buildEnemyModel, heroModel, companionModel } from './models.mjs';",
    "import { inside,heightAt,surfaces,visible,trace,eye,supportNear } from '/shared/space.mjs';",
  ]);
  assert.equal([...layerSource.matchAll(/^\s*import\s+(?!\()/gm)].length, 8);
  assert.deepEqual(source('public/models.mjs').match(/^import .*$/gm), [
    "import { AFFIX_CATALOG } from './monster-catalog.mjs';",
    "import * as THREE from './vendor/three/three.module.js';",
  ]);
  const { LayerScene, FLOORS, floorOf, wallFloor } = await importedScenes();
  const headless = Object.create(LayerScene.prototype);
  headless.initLayerResources();
  headless.render(0);
  assert.ok(headless.scene.isScene);
  assert.equal(floorOf(8), 8);
  assert.equal(wallFloor({ z1: 8 }), 8);
  assert.equal(FLOORS.length, 5);
  assert.equal(FLOORS[0].code, '3F');
  assert.equal(existsSync(join(root, 'public/woodland-hud.css')), false);
  const html = source('public/index.html');
  assert.match(html, /data-theme="light" data-density="compact"/);
  assert.match(html, /href="\/assets\/outpost-theme\.css"/);
  assert.doesNotMatch(html + source('public/app.mjs') + source('public/style.css'), /woodland-hud\.css/);
});

const mockedGlobals = new WeakMap();
function mockGlobal(t, name, value) {
  // 同一用例可多次替换驱动，只恢复进入用例前的描述符。
  if (!mockedGlobals.has(t)) mockedGlobals.set(t, new Set());
  const names = mockedGlobals.get(t);
  if (!names.has(name)) {
    names.add(name);
    const previous = Object.getOwnPropertyDescriptor(globalThis, name);
    t.after(() => previous ? Object.defineProperty(globalThis, name, previous) : delete globalThis[name]);
  }
  Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
}

function host(width, height) {
  return {
    rect: { width, height, left: 8, top: 16 }, children: [],
    appendChild(canvas) {
      if (canvas.parentElement) canvas.parentElement.children.splice(canvas.parentElement.children.indexOf(canvas), 1);
      this.children.push(canvas);
      canvas.parentElement = this;
    },
  };
}

function sceneCanvas(t, rendererName) {
  mockGlobal(t, 'devicePixelRatio', 2);
  mockGlobal(t, 'window', new EventTarget());
  mockGlobal(t, 'ResizeObserver', class { observe() {} disconnect() {} });
  const home = host(640, 480), canvas = new EventTarget();
  home.appendChild(canvas);
  canvas.getBoundingClientRect = () => canvas.parentElement.rect;
  canvas.Renderer = class {
    constructor({ canvas }) { this.domElement = canvas; this.shadowMap = {}; this.sizes = []; this.ratios = []; this.rendered = []; }
    getContext() { return { getParameter: () => rendererName }; }
    setPixelRatio(ratio) { this.ratios.push(ratio); }
    setSize(...size) { this.sizes.push(size); }
    render(scene) { this.rendered.push(scene); }
    clear() {}
    dispose() {}
  };
  return { canvas, home };
}

test('隐藏区块祖先或地表网格后，地下实体可以再次被检视', async () => {
  const { LayerScene } = await importedScenes();
  const scene = Object.create(LayerScene.prototype);
  scene.camera = new THREE.OrthographicCamera(-6,6,6,-6,.1,40);
  scene.camera.position.set(0,16,1);
  scene.camera.lookAt(0,-4,0);
  scene.camera.updateMatrixWorld();
  scene.canvasRect = { left: 0, top: 0, width: 240, height: 240 };
  scene.state = { world: { z: -4 } };
  scene.clipValue = 1;
  const entity = { id: 'chest', kind: 'crate', x: 0, y: 0, z: -4 };
  scene.dynamic = new Map([[entity.id, { e: entity, g: new THREE.Group() }]]);
  const ground = new THREE.Mesh(new THREE.BoxGeometry(10,.1,10), new THREE.MeshBasicMaterial());
  const ancestor = new THREE.Group(), group = new THREE.Group();
  ancestor.add(group); group.add(ground); ancestor.updateMatrixWorld();
  scene.chunks = new Map([['0,0', { group }]]);
  const { x, y } = scene.project(0,0,-3.2);
  assert.equal(scene.inspectAt(x,y), null);
  ground.visible = false;
  assert.equal(scene.inspectAt(x,y), entity);
  ground.visible = true; ancestor.visible = false;
  assert.equal(scene.inspectAt(x,y), entity);
  ground.geometry.dispose(); ground.material.dispose();
});

test('同元素弹芯壳共用几何，退场只销毁材质，引擎卸载各释放一次', () => {
  const scene = new THREE.Scene(), host = { scene, dynamic: new Map() };
  const engine = createVfxEngine({ THREE, scene });
  const bolts = ['a', 'b'].map(id => ({ id, element: 'ice', x: 1, y: 1, z: 1, vx: 1, vy: 0 }));
  const sync = projectiles => engine.syncSnapshot(host, { time: 1, world: { x: 0, y: 0 }, combat: { projectiles } });
  sync(bolts);
  const a = host.spellMeshes.get('a').children, b = host.spellMeshes.get('b').children;
  assert.equal(a.length, 3);
  let geometryReleases = 0, materialReleases = 0;
  for (const [i, mesh] of a.entries()) {
    assert.equal(mesh.geometry, b[i].geometry);
    assert.notEqual(mesh.material, b[i].material);
    mesh.geometry.addEventListener('dispose', () => geometryReleases++);
    mesh.material.addEventListener('dispose', () => materialReleases++);
  }
  sync([bolts[1]]);
  assert.deepEqual([geometryReleases, materialReleases], [0, 3]);
  engine.dispose();
  assert.equal(geometryReleases, 3);
});

test('WebGL 构造或设置尺寸失败后保留无图形入口与可释放的兼容提示', async t => {
  const { WorldScene, LayerScene } = await importedScenes();
  for (const Scene of [WorldScene, LayerScene]) {
    const { canvas, home } = sceneCanvas(t, 'SwiftShader');
    const notices = [];
    canvas.ownerDocument = { defaultView: new EventTarget(), createElement: () => ({
      style: {}, setAttribute() {}, remove() { notices.splice(notices.indexOf(this), 1); },
    }) };
    home.appendChild = node => notices.push(node);
    const Driver = canvas.Renderer;
    for (const late of [false, true]) {
      let releases = 0;
      canvas.Renderer = class extends Driver {
        constructor(options) { super(options); if (!late) throw Error('无 WebGL'); }
        setSize() { throw Error('上下文已失效'); }
        dispose() { releases++; }
      };
      const scene = new Scene(canvas);
      assert.deepEqual([scene.softwareRenderer, scene.renderer, scene.contextLost], [true, null, true]);
      assert.equal(releases, Number(late));
      assert.match(notices[0].textContent, /硬件加速.*刷新/);
      scene.update({ location: 'camp' });
      scene.resize(); scene.render(100);
      assert.equal(scene.ground(1, 1), null);
      assert.deepEqual(scene.otherFloorTargets(), []);
      assert.equal(scene.diagnostics().frameP95, 0);
      scene.dispose(); assert.equal(notices.length, 0);
    }
  }
});

test('P1-8 单画布往返两个子视图，隐藏尺寸和上下文恢复都受保护', async t => {
  const { WorldScene, LayerScene } = await importedScenes();
  class HeadlessLayer extends LayerScene { _initPostPipeline() {} }
  const { canvas, home } = sceneCanvas(t, 'SwiftShader');
  for (const Scene of [WorldScene, HeadlessLayer]) {
    const scene = new Scene(canvas), { renderer } = scene;
    const hub = host(320, 240), workshop = host(0, 0), views = [], pointer = { x: 8, y: 16 };
    const draw = mode => (...args) => views.push([mode, ...args]);
    scene.state = {};
    scene.registerSubView('hub', draw('hub'));
    scene.registerSubView('workshop', draw('workshop'));
    scene.render(scene.last + 16);
    const worldDraws = renderer.rendered.length;
    assert.ok(worldDraws > 0);
    assert.equal(scene.setViewHost(hub, 'hub'), true);
    assert.deepEqual(renderer.sizes.at(-1), [320, 240, false]);
    scene.render(100, pointer);
    const rect = scene.canvasRect, resizeCount = renderer.sizes.length;
    const postSizes = [];
    if (scene instanceof LayerScene) scene.postPipeline = { setSize: (...size) => postSizes.push(size) };
    assert.equal(scene.setViewHost(workshop, 'workshop'), false);
    assert.equal(scene.resize(), false);
    assert.equal(scene.cacheCanvasRect(), rect);
    assert.equal(renderer.sizes.length, resizeCount);
    assert.deepEqual(postSizes, []);
    assert.deepEqual([home.children, hub.children, workshop.children], [[], [], [canvas]]);
    scene.render(101, pointer);
    assert.deepEqual(views, [['hub', 100, pointer, renderer], ['workshop', 101, pointer, renderer]]);
    assert.equal(renderer.rendered.length, worldDraws);
    scene.registerSubView('workshop', null);
    scene.render(102, pointer);
    assert.equal(views.length, 2);

    const context = [];
    scene.onContextLost = event => context.push(event.type);
    scene.onContextRestored = event => context.push(event.type);
    const lost = new Event('webglcontextlost', { cancelable: true });
    canvas.dispatchEvent(lost);
    assert.equal(lost.defaultPrevented, true);
    assert.equal(scene.contextLost, true);
    scene.setViewHost(hub, 'hub');
    scene.render(103, pointer);
    assert.equal(views.length, 2);
    canvas.dispatchEvent(new Event('webglcontextrestored'));
    assert.equal(scene.contextLost, false);
    assert.deepEqual(context, ['webglcontextlost', 'webglcontextrestored']);
    scene.render(104, pointer);
    assert.equal(views.at(-1)[0], 'hub');
    scene.restoreWorldHost();
    assert.equal(scene.activeView, 'world');
    assert.deepEqual([home.children, hub.children, workshop.children], [[canvas], [], []]);
    if (scene instanceof LayerScene) assert.deepEqual(postSizes.at(-1), [640, 480]);
    scene.postPipeline = null;
    const samples = [...scene.frameTimes];
    scene.render(10000);
    assert.deepEqual(scene.frameTimes, samples);
    scene.render(10016);
    assert.equal(scene.frameTimes.at(-1), 16);
    assert.ok(renderer.rendered.length > worldDraws);
    scene.dispose();
    canvas.dispatchEvent(new Event('webglcontextlost'));
    assert.equal(context.length, 2);
  }
});

test('P1-9 软件分支保留树石和迷雾玩法，硬件分支接入林地材质与场景装饰', async t => {
  const { LayerScene } = await importedScenes();
  class HeadlessLayer extends LayerScene { _initPostPipeline() {} }
  const scenes = [];
  t.after(() => { for (const scene of scenes) scene.dispose(); });
  const { canvas } = sceneCanvas(t, 'SwiftShader');
  const scene = new HeadlessLayer(canvas);
  scenes.push(scene);
  assert.equal(scene.softwareRenderer, true);
  assert.equal(scene.terrainMaterial.constructor, THREE.MeshStandardMaterial);
  assert.equal(scene.terrainMaterial.onBeforeCompile, THREE.Material.prototype.onBeforeCompile);
  assert.equal(scene.understory, null);
  assert.equal(scene.contacts, undefined);
  assert.ok(scene.renderer.ratios.every(ratio => ratio === 1));
  scene.understory = { populate() { assert.fail('software understory'); }, dispose() {} };
  scene.scatterGround = () => assert.fail('software ground scatter');
  scene.renderer.isWebGLRenderer = true;
  const world = { seed: 'c1', id: 'c1', kind: 'persistent', version: 3, worldModifiers: { traits: [] } };
  const chunk = { key: '0:0', cx: 0, cy: 0, revision: 1, entities: [
    { kind: 'tree', x: 2, y: 3, variant: 0 }, { kind: 'rock', x: 4, y: 5, variant: 0 },
  ] };
  assert.equal(scene.terrainOptions(world).worldModifiers, world.worldModifiers);
  const built = scene.buildChunk(chunk, world);
  scene.chunks.set(chunk.key, built);
  assert.deepEqual(built.group.children.slice(1).map(mesh => mesh.geometry.type), ['CylinderGeometry', 'ConeGeometry', 'ConeGeometry', 'DodecahedronGeometry']);

  const basic = buildingSurface(THREE, scene, 'wall', 'T2');
  t.after(() => basic.dispose());
  assert.equal(basic.color.getHex(), 0x778176);
  assert.equal(basic.map, null);
  assert.equal(basic.onBeforeCompile, THREE.Material.prototype.onBeforeCompile);
  assert.equal(scene.nightResources, undefined);
  syncOutpostArt({ softwareRenderer: true, get state() { assert.fail('software outpost art'); } });

  t.mock.method(THREE.TextureLoader.prototype, 'load', () => new THREE.Texture());
  const hardwareCanvas = new EventTarget();
  hardwareCanvas.getBoundingClientRect = canvas.getBoundingClientRect;
  hardwareCanvas.Renderer = class extends canvas.Renderer { getContext() { return { getParameter: () => 'GPU' }; } };
  const hardware = new HeadlessLayer(hardwareCanvas);
  scenes.push(hardware);
  assert.equal(hardware.softwareRenderer, false);
  assert.equal(hardware.renderer.ratios.at(-1), 1.25);
  assert.ok(hardware.terrainMaterial.userData.canopyLight?.isTexture);
  assert.ok(hardware.hero.getObjectByName('actorContact'));
  const art = hardware.buildChunk(chunk, world);
  hardware.chunks.set(chunk.key, art);
  assert.ok(art.group.getObjectByName('woodland oak'));
  assert.ok(art.group.getObjectByName('woodland boulder'));
  assert.ok(art.group.children.every(mesh => mesh.geometry !== hardware.geo.trunk));
  hardware.initLayerResources();
  hardware.buildMistZone({ z: 0, rect: [0, 0, 4, 4] });
  hardware.state = { time: 5, world: { x: 0, y: 0, z: 0 }, combat: { vision: { inMist: true, radius: 5 } } };
  hardware.updateVision(1);
  assert.equal(hardware.mistMeshes[0].userData.mistMaterial.uniforms.uSeconds.value, 5);
  assert.equal(hardware.mistMeshes[0].userData.mistMaterials.length, 2);
  assert.ok(hardware.mistMeshes[0].userData.mistMaterials.every(mat => mat.uniforms.uSeconds.value === 5));
  assert.ok(hardware.scene.fog.near < 40);
  assert.ok(hardware.visionShroud.material.opacity > .45);
  hardware.state.combat.vision.watchtowerVision = true;
  hardware.updateVision(1);
  assert.ok(hardware.scene.fog.near > 69);
  assert.ok(hardware.visionShroud.material.opacity < .07);
});

test('敌怪、伙伴和佩剑保留根组挂件，GLB 替换接通动作并提亮敌怪材质', async t => {
  const species = {
    'moss-burrower': ['苔岩背甲', '前探钻爪'], 'root-warden': ['盘根木盾', '古树荆冠'],
    'prism-eye': ['虚空棱镜核', '双悬浮环'], 'mycelia-broodmother': ['菌丝孢卵囊'],
    'shadow-hound': ['幽影骨翼', '暗紫双角'], 'echo-mimic': ['拟态镜面', '双奥术晶'],
  };
  const models = Object.entries(species).map(([archetype, organs]) => {
    const enemy = buildEnemyModel({ kind: 'rusher', archetype, staggerUntil: 4 }, 'outpost', 3);
    assert.ok(enemy.getObjectByName('破防金环'));
    assert.deepEqual(enemy.userData.attachments, ['生命条', '蓄力预警环', ...organs]);
    return [archetype, enemy];
  });
  for (const [variant, part] of [['companion', '工装躯干'], ['golem', '铁卫石盾'], ['raven', '星盘羽翼']]) {
    const companion = companionModel({ variant });
    assert.ok(companion.getObjectByName(part));
    assert.deepEqual(companion.userData.attachments, ['生命条', '协同光环']);
    models.push([variant, companion]);
  }
  const hero = heroModel();
  const sword = hero.getObjectByName('heroSword');
  assert.equal(sword.userData.socket, 'handR');
  assert.deepEqual(sword.position.toArray(), [.34, .68, .22]);
  assert.deepEqual(hero.userData.attachments, ['heroSword']);
  hero.userData.setWeapon('greatsword');
  assert.ok(sword.getObjectByName('剑刃').scale.x > heroModel('rapier').getObjectByName('剑刃').scale.x);
  models.push(['hero', hero]);

  mockGlobal(t, 'window', {});
  resetModelLoaderCache();
  t.after(() => resetModelLoaderCache());
  const manifest = JSON.parse(source(manifestFile));
  t.mock.method(globalThis, 'fetch', async () => Response.json(manifest));
  const ready = new Map();
  const geometry = new THREE.BoxGeometry(), material = new THREE.MeshStandardMaterial();
  t.after(() => { geometry.dispose(); material.dispose(); });
  const enhance = createModelEnhancer({
    manifestUrl: '/c1-test-manifest.json',
    loadProto: async () => {
      const scene = new THREE.Group();
      const asset = new THREE.Mesh(geometry, material);
      asset.name = 'WoodlandEquipment';
      scene.add(asset);
      return { gltf: { scene }, baseMinY: -.5 };
    },
    onModelReady: (model, instance, options) => ready.set(model, { instance, ...options }),
  });
  const luminance = color => .2126 * color.r + .7152 * color.g + .0722 * color.b;
  for (const [slot, model] of models) {
    const { bodyRoot, attachments, visualSlot } = model.userData;
    const nodes = attachments.map(name => model.children.find(child => child.name === name));
    assert.ok(nodes.every(Boolean), slot);
    // Exercise relocation as well as attachments already on the root.
    if (model === hero) bodyRoot.attach(sword);
    const old = [...bodyRoot.children];
    await enhance(model, { kind: visualSlot });
    t.after(() => model.userData.releaseModel?.());
    const { instance } = ready.get(model);
    assert.equal(bodyRoot.userData.modelSlot, slot);
    assert.deepEqual(bodyRoot.children, [instance]);
    assert.ok(nodes.every(node => node.parent === model), slot);
    assert.ok(old.every(node => node.parent !== bodyRoot));
    const skin = instance.getObjectByName('WoodlandEquipment').material;
    if (Object.hasOwn(species, slot)) {
      assert.equal(skin.color.getHex(), 0xffffff);
      assert.equal(skin.emissive.getHex(), 0x96ad9a);
      assert.equal(skin.emissiveIntensity, .22);
      assert.ok(luminance(skin.emissive) / luminance(new THREE.Color(0x758778)) >= 1.18);
      assert.ok(luminance(skin.color) / luminance(new THREE.Color(0xd6e4d7)) >= 1.14);
    } else {
      assert.equal(skin.color.getHex(), 0xffe8cb);
      assert.equal(skin.emissiveIntensity, .30);
    }
  }
  assert.equal(sword.userData.socket, 'handR');
  assert.deepEqual(sword.position.toArray(), [.34, .68, .22]);
  const { LayerScene } = await importedScenes();
  const layer = Object.create(LayerScene.prototype);
  Object.assign(layer, { hero, ghostScene: new THREE.Scene(), ghostMaterial: new THREE.MeshBasicMaterial() });
  const equipment = hero.userData.bodyRoot.getObjectByName('WoodlandEquipment');
  layer.rebuildHeroGhost(ready.get(hero).cloneSkeleton);
  layer.animateStride(hero.userData.bodyRoot, true, .1, .1, 0, .96);
  assert.ok(equipment.morphTargetInfluences[0] > 0);
  assert.ok(equipment.morphTargetInfluences[2] > 0);
  assert.equal(layer.ghost.getObjectByName('WoodlandEquipment').morphTargetInfluences, equipment.morphTargetInfluences);
});

test('右手握持点跟随动作，主体银剑与外挂佩剑随换装、附魔及挥砍互斥', async t => {
  const hero=heroModel(), data=hero.userData, sword=hero.getObjectByName('heroSword');
  t.after(()=>{data.releaseWeapon();data.releaseModel();});
  assert.deepEqual(data.swordSocket,{
    x:-.34,y:.72,z:.24,position:[-.34,.72,.24],
    rotation:[.32,0,-.14],rx:.32,ry:0,rz:-.14,rotX:.32,rotY:0,rotZ:-.14,
  });
  assert.deepEqual(sword.position.toArray(),[.34,.68,.22]);
  assert.ok(sword.visible);
  const grip=sword.getObjectByName('剑柄'), point=new THREE.Vector3(-.34,.72,.24);
  assert.ok(grip.parent===sword);
  sword.position.fromArray(data.swordSocket.position);
  sword.rotation.fromArray(data.swordSocket.rotation);
  assert.ok(grip.getWorldPosition(new THREE.Vector3()).distanceTo(point)<1e-8);
  assert.deepEqual(sword.rotation.toArray().slice(0,3),[.32,0,-.14]);

  mockGlobal(t,'window',{});
  resetModelLoaderCache();t.after(resetModelLoaderCache);
  t.mock.method(globalThis,'fetch',async()=>Response.json({version:1,slots:{hero:{url:'c1/hero'}}}));
  const scene=new THREE.Group(), embedded=new THREE.Group();embedded.name='hero_sword';scene.add(embedded);
  await createModelEnhancer({loadProto:async()=>({gltf:{scene},baseMinY:0})})(hero,{kind:'hero'});
  const silver=data.bodyRoot.getObjectByName('hero_sword');
  const check=external=>assert.deepEqual([sword.visible,silver.visible],[external,!external]);
  check(false);
  for(const weapon of ['greatsword','rapier']){
    data.setWeapon(weapon);check(true);
    data.setWeapon('balanced');check(false);
  }
  data.setWeaponEnchant('ice');check(true);
  data.setWeapon('rapier');data.setWeapon('balanced');check(true);
  const {LayerScene}=await importedScenes(), layer=Object.create(LayerScene.prototype);
  layer.hero=hero;layer.heroSlashAnim={progress:.3};
  layer.animateStride(data.bodyRoot,true,.1,.1);
  data.setWeaponEnchant(null);check(true);
  layer.heroSlashAnim.progress=1;
  layer.animateStride(data.bodyRoot,false,.2,.1);check(false);
});

test('传送门和野外建筑异步替换主体并保留根组效果', async t => {
  mockGlobal(t,'window',{});
  resetModelLoaderCache();t.after(resetModelLoaderCache);
  const manifest=JSON.parse(source(manifestFile));
  t.mock.method(globalThis,'fetch',async()=>Response.json(manifest));
  const enhance=createModelEnhancer({loadProto:async url=>{
    const scene=new THREE.Group();scene.name=url;return {gltf:{scene},baseMinY:0};
  }});
  let pending;
  registerModelEnhancer((g,meta)=>{pending=enhance(g,meta);});
  t.after(()=>registerModelEnhancer(null));
  for(const entity of [
    {portal:true},{portal:true,active:true,portalOption:{rewardType:'relic'}},
    {poiKind:'field-anvil'},{poiKind:'element-altar',element:'fire'},
    {raidSpring:true,radius:2},{poiKind:'corrupt-obelisk'},{poiKind:'puzzle-stash',hp:8},
  ]){
    pending=null;
    const g=buildPropModel({kind:'prop',adaptations:['adapt-fire'],...entity});
    const slot=entity.portal?'abyss-portal':entity.raidSpring?'glimmer-spring':entity.poiKind;
    const {bodyRoot,vortex,sigils}=g.userData, old=[...bodyRoot.children];
    const mark=g.getObjectByName('野外刻印'), locks=g.getObjectByName('portalLocks');
    assert.ok(pending);await pending;
    if(slot==='puzzle-stash'){
      assert.ok(bodyRoot.getObjectByName('符文藏宝箱'));
      assert.ok(old.every(node=>node.parent===bodyRoot));
    }else{
      assert.equal(manifest.slots[slot].status,'ready');
      assert.equal(bodyRoot.userData.modelSlot,slot);
      assert.deepEqual(bodyRoot.children.map(node=>node.name),[manifest.slots[slot].url]);
      assert.ok(old.every(node=>node.parent===null));
    }
    if(entity.portal){
      assert.ok(g.getObjectByName('portalVortex')===vortex && vortex.parent===g);
      assert.ok(vortex.getObjectByName('漩涡符文'));
      if(entity.active)assert.ok(!locks);
      else{
        assert.ok(locks.parent===g);
        assert.deepEqual(locks.children.map(node=>node.name),['封印锁链','封印锁链']);
      }
    }else assert.ok(mark.parent===g && sigils.parent===g);
    g.userData.releaseModel?.();
  }
});

test('器官与装饰共享母版，取消挂接和重复卸载只回收实例资源', async t => {
  assert.deepEqual(ORGAN_SLOTS,['organ-crystal-spines','organ-arcane-halo','organ-bone-shield','organ-venom-sac','organ-shadow-wings']);
  assert.deepEqual(DECOR_SLOTS,['pillar-carved-ruin','brazier-hanging','road-lantern','decor-rubble-pile']);
  assert.ok(Object.isFrozen(ORGAN_SLOTS)&&Object.isFrozen(DECOR_SLOTS));
  const manifest=JSON.parse(source(manifestFile));
  for(const slot of [...ORGAN_SLOTS,...DECOR_SLOTS])assert.equal(manifest.slots[slot].status,'ready');
  mockGlobal(t,'window',{});
  resetModelLoaderCache();t.after(resetModelLoaderCache);
  const config={url:'c1/shared',scale:2,yaw:.25};
  t.mock.method(globalThis,'fetch',async()=>Response.json({version:1,slots:{[ORGAN_SLOTS[0]]:config,[DECOR_SLOTS[0]]:config}}));
  const geometry=new THREE.BoxGeometry(),texture=new THREE.Texture(),material=new THREE.MeshStandardMaterial({map:texture});
  const sourceMesh=new THREE.InstancedMesh(geometry,material,1);
  const disposals=[geometry,material,texture,sourceMesh].map(resource=>t.mock.method(resource,'dispose'));
  t.after(()=>{for(const resource of [sourceMesh,geometry,material,texture])resource.dispose();});
  const started=Promise.withResolvers(),loaded=Promise.withResolvers();
  const loader=t.mock.method(GLTFLoader.prototype,'loadAsync',()=>{started.resolve();return loaded.promise;});
  const parent=new THREE.Group(),removed=new THREE.Group(),cancelled=new AbortController();
  let instance;
  const first=mountOrganAttachment(parent,ORGAN_SLOTS[0],{scale:.25,position:[1,2,3],rotation:[0,.5,0],name:'spines',
    receiveShadow:false,onReady:node=>{instance=node;}});
  const second=mountDecorSlot(parent,DECOR_SLOTS[0]);
  const late=attachSlotPrefab(removed,ORGAN_SLOTS[0]);
  const aborted=attachSlotPrefab(parent,DECOR_SLOTS[0],{signal:cancelled.signal});
  await started.promise;
  removed.userData.modelDisposed=true;cancelled.abort();
  loaded.resolve({scene:new THREE.Group().add(sourceMesh)});
  const [releaseA,releaseB]=await Promise.all([first,second]);
  assert.ok(await late===null && await aborted===null);
  assert.equal(loader.mock.callCount(),1);
  assert.equal(removed.children.length,0);assert.equal(parent.children.length,2);
  assert.deepEqual(instance.scale.toArray(),[.5,.5,.5]);assert.equal(instance.rotation.y,.75);
  assert.deepEqual(instance.position.toArray(),[1,2,3]);assert.equal(instance.name,'spines');
  const a=instance.children[0], b=parent.getObjectByName(DECOR_SLOTS[0]).children[0];
  assert.ok(a!==b && a.geometry===b.geometry && a.material===b.material);
  assert.ok(a.castShadow && !a.receiveShadow && b.receiveShadow);
  const counts=[a,b].map(batch=>t.mock.method(batch,'dispose'));
  releaseA();releaseA();
  assert.ok(b.parent.parent===parent);
  releaseB();releaseB();
  assert.equal(parent.children.length,0);
  assert.deepEqual(counts.map(fn=>fn.mock.callCount()),[1,1]);
  assert.deepEqual(disposals.map(fn=>fn.mock.callCount()),[0,0,0,0]);
});

test('syncOrganAttachments 按白名单挂接自适应器官、跨层去重并在实体销毁时零泄漏释放', async t => {
  mockGlobal(t, 'window', {});
  resetModelLoaderCache(); t.after(resetModelLoaderCache);
  const cfgA = { url: 'c1/organ-a', scale: 1, yaw: 0 };
  const cfgB = { url: 'c1/organ-b', scale: 1, yaw: 0 };
  t.mock.method(globalThis, 'fetch', async () => Response.json({
    version: 1,
    slots: { 'organ-crystal-spines': cfgA, 'organ-arcane-halo': cfgB },
  }));
  const geo = new THREE.BoxGeometry(), tex = new THREE.Texture(), mat = new THREE.MeshStandardMaterial({ map: tex });
  const protoA = new THREE.InstancedMesh(geo, mat, 1), protoB = new THREE.InstancedMesh(geo, mat, 1);
  const disposals = [geo, mat, tex, protoA, protoB].map(resource => t.mock.method(resource, 'dispose'));
  t.after(() => { for (const resource of [protoA, protoB, geo, mat, tex]) resource.dispose(); });
  const loader = t.mock.method(GLTFLoader.prototype, 'loadAsync', async url => ({
    scene: new THREE.Group().add(url === 'c1/organ-a' ? protoA : protoB),
  }));

  const { LayerScene } = await importedScenes();
  class HeadlessLayer extends LayerScene { _initPostPipeline() {} }
  const { canvas } = sceneCanvas(t, 'SwiftShader');
  const scene = new HeadlessLayer(canvas);
  try {
    const world = { x: 16, y: 16, z: 0, id: 'c1-organs', seed: 'c1-organs', kind: 'persistent' };
    const foe = { id: 'adapted', kind: 'rusher', x: 18, y: 16, z: 0, hp: 40, maxHp: 40,
      abyssOrgans: ['organ-crystal-spines', 'unknown-organ', 'organ-crystal-spines'] };
    scene.update({ time: 1, world, space: { structures: [] }, entities: [foe], combat: { companions: [] } });
    await new Promise(resolve => setTimeout(resolve, 20));

    const entry = scene.dynamic.get('adapted');
    const organRoot = entry.g.getObjectByName('organRoot');
    assert.ok(organRoot && organRoot.parent === entry.g);
    assert.ok(organRoot.parent !== entry.g.userData.bodyRoot);
    assert.equal(organRoot.children.length, 1);
    const spineBatch = organRoot.children[0].children[0];
    const spineDispose = t.mock.method(spineBatch, 'dispose');
    entry.g.userData.bodyRoot.clear();
    assert.equal(organRoot.children.length, 1);
    assert.equal(loader.mock.callCount(), 1);

    // 相同器官列表重复同步应被签名去重拦截
    assert.equal(syncOrganAttachments(entry.g, ['organ-crystal-spines', 'organ-crystal-spines']), false);
    assert.equal(loader.mock.callCount(), 1);

    // 切换器官列表应释放旧实例并挂载新器官
    scene.update({ time: 2, world, space: { structures: [] },
      entities: [{ ...foe, abyssOrgans: ['organ-arcane-halo'] }], combat: { companions: [] } });
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(spineDispose.mock.callCount(), 1);
    const haloRoot = entry.g.getObjectByName('organRoot');
    assert.equal(haloRoot.children.length, 1);
    assert.equal(haloRoot.children[0].name, 'organ-arcane-halo');
    const haloDispose = t.mock.method(haloRoot.children[0].children[0], 'dispose');

    // 实体离开/移除时通过 removeDynamic 触发 releaseOrgans 零泄漏清理
    scene.update({ time: 3, world, space: { structures: [] }, entities: [], combat: { companions: [] } });
    assert.equal(haloDispose.mock.callCount(), 1);
    assert.ok(!entry.g.getObjectByName('organRoot'));
    assert.equal(entry.g.userData.releaseOrgans, undefined);
    assert.deepEqual(disposals.map(fn => fn.mock.callCount()), [0, 0, 0, 0, 0]);
  } finally {
    scene.dispose();
  }
});

test('同世界快照切换佩剑、伙伴变体与破防状态', async t => {
  const { LayerScene } = await importedScenes();
  class HeadlessLayer extends LayerScene { _initPostPipeline() {} }
  const { canvas } = sceneCanvas(t, 'SwiftShader');
  const scene = new HeadlessLayer(canvas);
  try {
    const world = { x: 16, y: 16, z: 0, id: 'c1', seed: 'c1', kind: 'persistent' };
    const enemy = { id: 'foe', kind: 'rusher', archetype: 'echo-mimic', x: 17, y: 16, z: 0, hp: 40, maxHp: 40 };
    const companion = { id: 'ally', kind: 'companion', variant: 'golem', x: 16, y: 17, z: 0, hp: 60, maxHp: 60 };
    const snapshot = (time, weapon, foe, ally) => ({ time, world: { ...world, weapon }, space: { structures: [] },
      entities: [foe], combat: { companions: [ally] } });
    scene.update(snapshot(1, 'greatsword', enemy, companion));
    const hero = scene.hero, sword = hero.getObjectByName('heroSword');
    assert.equal(scene.aimLine.frustumCulled, false);
    const body = hero.userData.bodyRoot;
    const silver = new THREE.Group();
    silver.name = 'hero_sword';
    body.add(silver);
    body.userData.modelSlot = 'hero';
    hero.userData.setWeapon('balanced');
    scene.rebuildHeroGhost();
    const ghostSword = scene.ghost.getObjectByName('hero_sword');
    assert.equal(ghostSword.visible, true);
    hero.userData.setWeapon('greatsword');
    scene.render(16);
    assert.equal(silver.visible, false);
    assert.equal(ghostSword.visible, false);
    assert.equal(scene.ghost.getObjectByName('hero_sword'), ghostSword);
    const broadBlade = sword.getObjectByName('剑刃').scale.x;
    assert.ok(scene.dynamic.get('ally').g.getObjectByName('铁卫石盾'));
    assert.ok(scene.dynamic.get('foe').g.getObjectByName('破防金环') === undefined);

    const staggered = { ...enemy, phase: 2, phaseTwoTriggered: true, staggerUntil: 3 };
    const raven = { ...companion, variant: 'raven' };
    scene.update(snapshot(2, 'rapier', staggered, raven));
    assert.ok(scene.hero === hero);
    assert.ok(sword.parent === hero);
    assert.ok(sword.getObjectByName('剑刃').scale.x < broadBlade);
    assert.ok(scene.dynamic.get('ally').g.getObjectByName('星盘羽翼'));
    assert.ok(scene.dynamic.get('foe').g.getObjectByName('破防金环'));
    scene.update(snapshot(4, 'rapier', staggered, raven));
    assert.ok(scene.dynamic.get('foe').g.getObjectByName('破防金环') === undefined);
    const telegraph = scene.dynamic.get('foe').telegraphVisual;
    const createEnemy = t.mock.method(scene, 'enemyModel');
    scene.update(snapshot(5, 'rapier', { ...enemy, hp: 0 }, raven));
    scene.update(snapshot(6, 'rapier', { ...enemy, hp: -1 }, raven));
    assert.equal(createEnemy.mock.callCount(), 0);
    assert.equal(scene.dynamic.has('foe'), false);
    assert.equal(telegraph.parent, null);
  } finally {
    scene.dispose();
  }
});

test('七系领域增加边缘刻线，元素飞弹保留圣物剑气和泰坦护盾反馈', t => {
  const scene = new THREE.Scene(), host = { scene, spellMeshes: new Map() };
  const vfx = createVfxEngine({ THREE, scene });
  try {
    const origin = { x: 2, y: 2, z: 0, until: 3 };
    const state = { time: 1, combat: {
      fields: ['fire', 'wind', 'lightning', 'ice', 'plant', 'space', 'shadow'].map(element => ({ ...origin, id: element, element, radius: 2 })),
      projectiles: [
        { ...origin, id: 'bolt', element: 'lightning', vx: 3, vy: 0, radius: .25 },
        { ...origin, id: 'echo', element: 'space', vx: 3, vy: 0, relicProjectile: 'echo-slash' },
      ],
      effects: [{ ...origin, id: 'warning', kind: 'telegraph' }, { ...origin, id: 'shield', kind: 'titan-aegis' }],
    } };
    const spawn = t.mock.method(vfx.rings, 'spawn');
    vfx.animate(host, 1 / 60, 2);
    vfx.syncSnapshot(host, state);
    for (const { id } of state.combat.fields) {
      const field = host.spellMeshes.get(id), fringe = field.getObjectByName('elemental-field-edge');
      assert.equal(field.material.uniforms.uMode.value, 0);
      assert.ok(fringe?.isMesh);
      assert.equal(fringe.material.uniforms.uTime, field.material.uniforms.uTime);
    }
    assert.ok(host.spellMeshes.get('warning').getObjectByName('elemental-field-edge') === undefined);
    const core = host.spellMeshes.get('bolt').getObjectByName('弹道亮芯');
    assert.ok(core.material.vertexColors && core.geometry.hasAttribute('color'));
    assert.equal(core.rotation.z, 6.4);
    assert.equal(host.spellMeshes.get('echo').name, 'swordWave');
    assert.ok(spawn.mock.calls.some(({ arguments: [ring] }) => ring.element === 'glimmer'));
  } finally {
    vfx.clearWorldState(host);
    vfx.dispose();
  }
});

test('88ms 受击跨越异步换模，保留贴图、材质数组和根组挂件', async t => {
  mockGlobal(t, 'window', {});
  resetModelLoaderCache();
  t.after(resetModelLoaderCache);
  t.mock.method(globalThis, 'fetch', async () => Response.json({ version: 1, slots: { rusher: { url: 'c1/flash' } } }));
  const fx = new EntityVfxController({ THREE }), group = new THREE.Group(), body = new THREE.Group();
  const texture = new THREE.Texture(), emissiveMap = new THREE.Texture(), geometry = new THREE.BoxGeometry();
  const mapped = new THREE.MeshStandardMaterial({ map: texture, emissiveMap, normalMap: texture, roughnessMap: texture });
  const custom = mapped.clone(), shared = new THREE.MeshBasicMaterial();
  custom.customProgramCacheKey = () => 'equipment';
  custom.onBeforeCompile = shader => { shader.uniforms.uEquipment = { value: 1 }; };
  const proto = new THREE.Group(), skin = new THREE.Mesh(geometry, [mapped, custom]);
  proto.add(skin, new THREE.Mesh(geometry, [mapped, shared]));
  const enhance = createModelEnhancer({ loadProto: async () => ({ gltf: { scene: proto }, baseMinY: 0 }) });
  t.after(() => {
    fx.clear(() => group); fx.dispose(); group.userData.releaseModel?.();
    for (const item of [mapped, custom, shared, geometry, texture, emissiveMap]) item.dispose();
  });
  group.userData.bodyRoot = body;
  body.userData.isVisualBody = true;
  group.add(body);
  const procedural = new THREE.Mesh(geometry, shared);
  body.add(procedural);
  const attachments = ['actorContact', 'footRing', '生命条', '被动光环', 'vfxShieldDome', 'swordEnchantEdge'].map(name => {
    const mesh = new THREE.Mesh(geometry, shared);
    mesh.name = name;
    group.add(mesh);
    return mesh;
  });
  const checkAttachments = () => assert.ok(attachments.every(m => m.material === shared && !m.userData.vfxFlashing));
  const hit = () => { fx.triggerHit('enemy', group); fx.update(0, 0, () => group); };
  hit();
  assert.ok(procedural.material === fx.hitFlashMaterial);
  assert.equal(fx.hitFlashMaterial.emissiveIntensity, 0.48);
  checkAttachments();
  fx.update(.088, .088, () => group);
  assert.ok(procedural.material === shared && !procedural.userData.vfxOrigMaterial);
  hit();
  await enhance(group, { kind: 'rusher' });
  const [owned, mixed] = body.children[0].children, array = owned.material, mat = array[0];
  const mixedOriginal = mixed.userData.vfxOrigMaterial;
  assert.ok(mat !== mapped && mat.userData.instanceOwned && !mapped.userData.instanceOwned);
  assert.ok(mat.map === texture && mat.emissiveMap === emissiveMap && mat.normalMap === texture && mat.roughnessMap === texture);
  assert.ok(owned.userData.vfxFlashing && !owned.userData.vfxOrigMaterial);
  assert.ok(mixed.material[0] === mat && mixed.material[1] === fx.hitFlashMaterial);
  assert.equal(mat.customProgramCacheKey(), 'ashwood-hit-fresnel-v1');
  assert.equal(array[1].customProgramCacheKey(), 'equipment:ashwood-hit-fresnel-v1');
  const shader = { uniforms: {}, fragmentShader: THREE.ShaderLib.standard.fragmentShader };
  array[1].onBeforeCompile(shader);
  assert.equal(shader.uniforms.uEquipment.value, 1);
  assert.ok(shader.uniforms.uHitFlash === array[1].userData._hitFresnelUniform);
  assert.match(shader.fragmentShader, /totalEmissiveRadiance \+= hitEdge/);
  const { baseEmissiveHex, baseEmissiveIntensity, _hitFresnelUniform: uniform } = mat.userData;
  assert.equal(uniform.value, 1);
  assert.ok(mat.emissive.getHex() !== baseEmissiveHex && mat.emissiveIntensity > baseEmissiveIntensity);
  const version = mat.version;
  hit();
  checkAttachments();
  fx.update(.088, .176, () => group);
  assert.ok(owned.material === array && mixed.material === mixedOriginal && mixed.material[1] === shared);
  assert.ok(!owned.userData.vfxFlashing && !mat.userData._vfxSavedEmissive && !group.userData.refreshHitFlash);
  assert.deepEqual([mat.emissive.getHex(), mat.emissiveIntensity, uniform.value], [baseEmissiveHex, baseEmissiveIntensity, 0]);
  hit();
  assert.equal(mat.version, version);
  assert.equal(uniform.value, 1);
});

test('真实快照区分英雄破盾、敌怪结界换模击破和超时消散', async t => {
  const { LayerScene } = await importedScenes();
  class HeadlessLayer extends LayerScene { _initPostPipeline() {} }
  const layer = new HeadlessLayer(sceneCanvas(t, 'SwiftShader').canvas);
  const player = { id: 'shield-room', x: 0, y: 0, z: 0, hp: 100 };
  const foe = { id: 'ward', kind: 'rusher', x: 2, y: 0, z: 0, hp: 30, maxHp: 30 };
  const sync = (time, shield, wardShield, hit = {}) => layer.update({
    time, world: { ...player, shield }, space: { structures: [] },
    entities: [{ ...foe, wardShield, wardShieldUntil: 4, ...hit }], combat: {},
  });
  sync(1, 10, 0);
  const engine = layer.__vfxEngine, { shards, rings, entities } = engine;
  const shardResources = [shards.mesh, shards.geometry, shards.material].map(resource => t.mock.method(resource, 'dispose'));
  const shake = t.mock.method(entities, 'addCameraShake'), burst = t.mock.method(shards, 'emitBreak');
  const ring = t.mock.method(rings, 'spawn');
  sync(1.1, 10, 10);
  const old = layer.dynamic.get('ward').g;
  assert.ok(old.getObjectByName('vfxShieldDome')?.visible);
  sync(2, 0, 0);
  layer.animateSpellEffects(2, 1 / 60);
  assert.ok(old !== layer.dynamic.get('ward').g && !old.getObjectByName('vfxShieldDome'));
  assert.ok(!layer.hero.getObjectByName('vfxShieldDome'));
  assert.equal(shards.activeCount, 32);
  assert.deepEqual(burst.mock.calls.map(c => c.arguments[0].color).sort(), [0x7692ff, 0x9ce7ff].sort());
  assert.equal(shake.mock.callCount(), 2);
  assert.equal(ring.mock.callCount(), 2);
  assert.ok(ring.mock.calls.every(c => c.arguments[0].mode === 2 && c.arguments[0].endRadius === 1.9));
  sync(2.2, 0, 10);
  sync(5, 0, 0);
  assert.equal(burst.mock.callCount(), 2);
  assert.equal(shake.mock.callCount(), 2);
  assert.equal(ring.mock.calls.at(-1).arguments[0].opacity, 0.35);
  sync(5.1, 0, 10);
  sync(5.2, 0, 0, { hp: 28 });
  assert.equal(burst.mock.callCount(), 3);
  engine.clearWorldState(layer);
  assert.equal(shards.activeCount, 0);
  assert.equal(rings.activeCount, 0);
  layer.dispose();
  assert.ok(!shards.mesh.parent);
  assert.ok(shardResources.every(fn => fn.mock.callCount() === 1));
});

test('超时护盾只出柔光环，远处破盾回调一次，碎片在原楼层落稳回收', t => {
  const scene = new THREE.Scene(), engine = createVfxEngine({ THREE, scene });
  t.after(() => engine.dispose());
  const { entities, shards, rings, particles } = engine, group = new THREE.Group();
  const ring = t.mock.method(rings, 'spawn'), sparks = t.mock.method(particles, 'emitBurst');
  const onShieldBreak = t.mock.fn(), ctx = { rings, shards, onShieldBreak, hero: { x: 0, y: 0 } };
  const shield = (time, amount, until) => entities.syncEntity(
    { id: 'distant', x: 10, y: 0, z: -4, shield: amount, shieldUntil: until }, group, time, particles, ctx);
  shield(1, 5, 2); shield(2, 0, 2);
  assert.equal(onShieldBreak.mock.callCount(), 0);
  assert.equal(sparks.mock.callCount(), 0);
  assert.equal(ring.mock.calls[0].arguments[0].opacity, 0.35);
  shield(3, 5, 4); shield(3.1, 0, 4); shield(3.2, 0, 4);
  assert.equal(onShieldBreak.mock.callCount(), 1);
  assert.equal(onShieldBreak.mock.calls[0].arguments[0].kind, 'shield');
  assert.equal(sparks.mock.calls[0].arguments[0].count, 7);
  entities.update(.016, 3.2, () => group);
  assert.equal(entities.cameraShakeOffset.length(), 0);
  shards.update(.016);
  assert.equal(shards.activeCount, 16);
  const matrix = new THREE.Matrix4();
  for (let i = 0; i < 25; i++) {
    shards.update(.016);
    for (let j = 0; j < shards.activeCount; j++) {
      shards.mesh.getMatrixAt(j, matrix);
      assert.ok(matrix.elements[13] >= -4);
    }
  }
  shards.update(.2);
  assert.equal(shards.activeCount, 0);
});

test('轮廓按实心楼面、视野和距离筛选，共用骨架并随换模与帧耗回收', t => {
  const scene = new THREE.Scene(), engine = createVfxEngine({ THREE, scene });
  const host = { scene, dynamic: new Map(), clipValue: 10.5 };
  const geometry = new THREE.BoxGeometry(), material = new THREE.MeshStandardMaterial();
  const structure = { surfaces: [
    { layer: 'upper', z: 4, rect: [-1, -1, 16, 1], holes: [[2.7, -1, 3.3, 1]], walkable: true },
    { layer: 'roof', z: 8, rect: [17, -1, 19, 1], holes: [], walkable: false },
  ] };
  const state = { world: { x: 0, y: 0, z: 4 }, space: { structures: [structure] } };
  const pool = engine.occlusionGhosts;
  const bone = new THREE.Bone(), skeleton = new THREE.Skeleton([bone]);
  t.after(() => { geometry.dispose(); material.dispose(); skeleton.dispose(); });
  const borrowed = [geometry, material, skeleton].map(resource => t.mock.method(resource, 'dispose'));
  const owned = Object.values(pool.materials).map(mat => t.mock.method(mat, 'dispose'));
  for (let i = 19; i >= 0; i--) {
    const e = { id: i, kind: i === 2 ? 'defector' : 'rusher', elite: i === 1, x: i, y: 0, hp: i === 4 ? 0 : 2 };
    const g = new THREE.Group(), body = new THREE.Group();
    g.userData.isEnemy = i !== 8;
    g.visible = i !== 5;
    g.userData.bodyRoot = body;
    g.position.x = i; g.scale.setScalar(1.35);
    body.position.y = 0.4;
    const mesh = i ? new THREE.Mesh(geometry, material) : new THREE.SkinnedMesh(geometry, material);
    if (!i) { mesh.add(bone); mesh.bind(skeleton); }
    mesh.userData.ghostFaded = i === 6;
    mesh.position.set(.3, .7, -.1);
    const socket = new THREE.Group();
    socket.scale.setScalar(.42); socket.rotation.y = .7; socket.add(mesh);
    body.add(socket); g.add(body); scene.add(g);
    host.dynamic.set(i, { e, g });
  }
  engine.syncSnapshot(host, state);
  assert.deepEqual([...pool.ghosts.keys()], [0, 1, 2, 7, 9, 10, 11, 12, 13, 14, 15, 16]);
  const skinned = pool.ghosts.get(0).group.children[0];
  const body = host.dynamic.get(0).g.userData.bodyRoot, original = body.children[0].children[0];
  assert.ok(skinned.skeleton === skeleton && skinned.geometry === geometry && skinned.isSkinnedMesh);
  assert.ok(skinned.userData.borrowedGeometry && skinned.userData.borrowedSkeleton);
  assert.ok(skinned.matrix.equals(original.matrixWorld));
  for (const [id, hex, opacity] of [[0, 0xff4c58, .42], [1, 0xffb338, .48], [2, 0xc96eff, .54]]) {
    const proxy = pool.ghosts.get(id).group.children[0], mat = proxy.material;
    assert.deepEqual([mat.color.getHex(), mat.opacity, mat.depthFunc, proxy.renderOrder], [hex, opacity, THREE.GreaterDepth, 12]);
    assert.ok(mat.depthTest && !mat.depthWrite && !mat.clippingPlanes && !mat.toneMapped);
  }
  assert.ok(pool.ghosts.get(7).group.children[0].material === skinned.material);
  const animate = dt => engine.animate(host, dt, 2);
  body.clear();
  const replacement = new THREE.Mesh(geometry, material);
  body.userData.modelSlot = 'rusher';
  body.add(replacement);
  animate(1 / 60);
  assert.ok(!skinned.parent);
  assert.ok(pool.ghosts.get(0).group.children[0].matrix.equals(replacement.matrixWorld));
  for (const entry of host.dynamic.values()) if (entry.e.id < 17) entry.g.visible = false;
  animate(1 / 60);
  assert.deepEqual([...pool.ghosts.keys()], [17, 18, 19]);
  host.dynamic.get(17).e.x = 22;
  host.dynamic.get(18).e.hp = 0;
  animate(1 / 60);
  assert.deepEqual([...pool.ghosts.keys()], [19]);
  host.clipValue = 8.1;
  animate(1 / 60);
  assert.equal(pool.activeCount, 0);
  host.clipValue = 10.5;
  for (let i = 0; i < 40; i++) animate(.05);
  assert.ok(!pool.active && !pool.activeCount);
  for (let i = 0; i < 60; i++) animate(.032);
  assert.ok(pool.active && pool.activeCount === 1);
  engine.clearWorldState(host);
  animate(1 / 60);
  assert.equal(pool.activeCount, 0);
  assert.ok(!scene.getObjectByName('vfxEnemyOcclusionGhost'));
  assert.ok(owned.every(fn => fn.mock.callCount() === 0));
  engine.dispose();
  assert.ok(owned.every(fn => fn.mock.callCount() === 1));
  assert.ok(borrowed.every(fn => fn.mock.callCount() === 0));
});

test('渲染优化门禁：关闭同步 Shader 报错检测、地形缓存键、受击高光预挂及 VFX 异步预热', async t => {
  const { WorldScene } = await importedScenes();
  const { canvas } = sceneCanvas(t, 'NVIDIA GeForce RTX');
  const BaseDriver = canvas.Renderer;
  let capturedRenderer = null;
  canvas.Renderer = class extends BaseDriver {
    constructor(opts) {
      super(opts);
      this.debug = { checkShaderErrors: true };
      capturedRenderer = this;
    }
  };
  const worldScene = new WorldScene(canvas);
  try {
    assert.equal(capturedRenderer.debug.checkShaderErrors, false, '应关闭 checkShaderErrors 避免同步 getProgramInfoLog 卡顿');
  } finally {
    worldScene.dispose();
  }

  const groundMat = createWoodlandGround();
  t.after(() => groundMat.dispose());
  assert.equal(groundMat.customProgramCacheKey?.(), 'ashwood-woodland-ground-v1');

  // prepareInstance 已预先挂载 hit-fresnel，首次受击不应触发重编导致 mat.version 递增
  mockGlobal(t, 'window', {});
  resetModelLoaderCache();
  t.after(resetModelLoaderCache);
  const manifest = JSON.parse(source(manifestFile));
  t.mock.method(globalThis, 'fetch', async () => Response.json(manifest));
  const protoScene = new THREE.Group();
  const protoGeo = new THREE.BoxGeometry(1, 1, 1);
  const protoMat = new THREE.MeshStandardMaterial();
  protoScene.add(new THREE.Mesh(protoGeo, protoMat));
  t.after(() => { protoGeo.dispose(); protoMat.dispose(); });
  const enhance = createModelEnhancer({
    manifestUrl: '/perf-hit-manifest.json',
    loadProto: async () => ({ gltf: { scene: protoScene.clone(true) }, baseMinY: 0 }),
  });
  const enemy = { id: 'e-fresnel', kind: 'rusher', x: 0, y: 0, z: 0, hp: 20 };
  const foeGroup = buildEnemyModel(enemy, 'ashwood', 0);
  await enhance(foeGroup, enemy);
  t.after(() => foeGroup.userData.releaseModel?.());
  const mesh = foeGroup.userData.bodyRoot.children[0].children[0];
  const mat = mesh.material;
  assert.equal(mat.customProgramCacheKey?.(), 'ashwood-hit-fresnel-v1');
  const beforeVersion = mat.version;
  const vfxCtrl = new EntityVfxController({ THREE });
  t.after(() => vfxCtrl.dispose());
  vfxCtrl.syncEntity({ ...enemy, lastHitAt: 0 }, foeGroup, 1.0);
  vfxCtrl.syncEntity({ ...enemy, lastHitAt: 1.1 }, foeGroup, 1.1);
  assert.equal(mat.version, beforeVersion, '首次受击不得再次修改材质触发 PBR 重编');

  // VFX 异步预热：幂等、覆盖多个自定义网格/材质，并在 dispose 时清理
  const vfxScene = new THREE.Scene();
  const engine = createVfxEngine({ THREE, scene: vfxScene });
  const compileCalls = [];
  const mockRenderer = {
    async compileAsync(obj, cam, sc) {
      compileCalls.push({ obj, cam, sc });
    },
  };
  const cam = new THREE.PerspectiveCamera();
  await engine.warmupShaders(mockRenderer, cam, vfxScene);
  await engine.warmupShaders(mockRenderer, cam, vfxScene);
  assert.equal(compileCalls.length, 5, 'warmupShaders 应预热 5 个批目标且保持幂等只跑一次');
  assert.ok(compileCalls[0].obj.children.length === 0, '预热完成后应清解临时 group 引用');
  engine.dispose();
});

test('渲染帧收起超时预测刀和提前撤回权威刀的拖尾，同时还原身体姿态', async t => {
  const { LayerScene } = await importedScenes();
  class HeadlessLayer extends LayerScene { _initPostPipeline() {} }
  const { canvas } = sceneCanvas(t, 'SwiftShader');
  const scene = new HeadlessLayer(canvas);
  try {
    let seconds = 1;
    scene.combatAnimationTime = () => seconds;
    const strike = { id: 'slash', kind: 'slash', x: 3, y: 3, z: 0, angle: 0, combo: 1, arc: 95,
      radius: 2.6, weapon: 'balanced', startedAt: 1, until: 1.45 };
    const frame = effects => ({ time: 1.12, location: 'world', world: { x: 3, y: 3, z: 0, id: 'range' },
      space: { structures: [] }, entities: [], combat: { effects } });
    scene.update(frame([]));
    const ribbon = scene.hero.getObjectByName('weaponTrailRibbon');
    const body = scene.hero.userData.bodyRoot;
    for (const local of [false, true]) {
      if (local) scene.triggerLocalSlash(strike);
      else scene.update(frame([strike]));
      seconds += .12;
      scene.render(seconds * 1000);
      assert.equal(ribbon.visible, true);
      assert.notEqual(body.rotation.y, 0);
      if (local) seconds += .5;
      else scene.update(frame([]));
      scene.render(seconds * 1000 + 16);
      assert.equal(ribbon.visible, false);
      assert.equal(ribbon.material.opacity, 0);
      assert.equal(scene.heroSlashAnim, null);
      assert.deepEqual(body.rotation.toArray().slice(0,3), [0,0,0]);
      assert.deepEqual(body.position.toArray(), [0,0,0]);
    }
  } finally {
    scene.dispose();
  }
});
