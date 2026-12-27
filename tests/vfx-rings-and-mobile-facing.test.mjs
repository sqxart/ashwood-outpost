import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import * as THREE from '../public/vendor/three/three.module.js';
import { ring, buildPropModel } from '../public/models.mjs';
import { createContactShadow } from '../public/woodland-actors.mjs';
import { createBuildingView } from '../public/layer-building.mjs';
import { createSpellFormsController } from '../public/vfx/vfx-spell-forms.mjs';
import { resolveElementProfile } from '../public/vfx/vfx-palette.mjs';
import {
  createEffectsView,
  resolveTelegraphProgress,
  updateTelegraphProgress,
} from '../public/layer-effects.mjs';

async function loadLayerScene() {
  const threeURL = new URL('../public/vendor/three/three.module.js', import.meta.url).href;
  const modelsURL = new URL('../public/models.mjs', import.meta.url).href;
  const spaceURL = new URL('../src/space.mjs', import.meta.url).href;
  const visibilityURL = new URL('../public/layer-visibility.mjs', import.meta.url).href;
  const buildingURL = new URL('../public/layer-building.mjs', import.meta.url).href;
  const effectsURL = new URL('../public/layer-effects.mjs', import.meta.url).href;
  const pickingURL = new URL('../public/layer-picking.mjs', import.meta.url).href;
  const source = readFileSync(new URL('../public/layer-scene.mjs', import.meta.url), 'utf8')
    .replace("'./layer-building.mjs'", JSON.stringify(buildingURL))
    .replace("'./layer-effects.mjs'", JSON.stringify(effectsURL))
    .replace("'./layer-visibility.mjs'", JSON.stringify(visibilityURL))
    .replace("'./layer-picking.mjs'", JSON.stringify(pickingURL))
    .replace("'./vendor/three/three.module.js'", JSON.stringify(threeURL))
    .replace("'./models.mjs'", JSON.stringify(modelsURL))
    .replace("import { WorldScene } from './scene.mjs';", 'class WorldScene {}')
    .replace("'/shared/space.mjs'", JSON.stringify(spaceURL));
  return import('data:text/javascript;base64,' + Buffer.from(source).toString('base64'));
}

function collectNames(root) {
  const names = new Set();
  root.traverse(obj => {
    if (obj?.name) names.add(obj.name);
  });
  return names;
}

function collectMeshes(root) {
  const meshes = [];
  root.traverse(obj => {
    if (obj?.isMesh) meshes.push(obj);
  });
  return meshes;
}

test('models.mjs upgraded zone/prop rings build cleanly in Node without document and preserve Chinese names', () => {
  assert.equal(typeof document, 'undefined');

  const standaloneRing = ring(2.5, 0xffd65c, 0.72, 'swirl');
  assert.equal(standaloneRing.material.transparent, true);
  assert.equal(standaloneRing.material.depthWrite, false);
  assert.equal(standaloneRing.material.opacity, 0.72);
  assert.equal(standaloneRing.userData.isAuraRing, true);
  assert.equal(standaloneRing.userData.auraStyle, 'swirl');

  const cases = [
    [{ id: 'slip-1', kind: 'autumn-slipstream', radius: 4.5 }, ['顺风气流环', '金叶旋风翼']],
    [{ id: 'mana-1', kind: 'mana-cluster', radius: 5.5 }, ['奇观领域环', '领域脉冲']],
    [{ id: 'gale-1', kind: 'gale-rift', radius: 6 }, ['奇观领域环', '悬风环', '风羽流动环', '风轨']],
    [{ id: 'spring-1', kind: 'glimmer-spring', poiKind: 'glimmer-spring', radius: 3.2 }, ['野外刻印', '泉池', '泉眼']],
    [{ id: 'brood-1', kind: 'brood-sac', radius: 6 }, ['奇观领域环', '领域脉冲']],
    [{ id: 'nest-1', kind: 'spore-nest', radius: 5.5 }, ['奇观领域环', '腐菌孢巢', '毒孢菌盖']],
    [{ id: 'turb-1', kind: 'wind-turbine', active: true, updraft: { radius: 2.0 } }, ['风轮气环', '上升风柱']],
    [{ id: 'prism-1', kind: 'refract-prism', lastRefractAt: 1 }, ['棱镜共鸣环', '折射闪环']],
    [{ id: 'bounce-1', kind: 'bounce-cap', cooldownUntil: 0 }, ['弹力菌环', '青绿巨菌伞']],
    [{ id: 'beacon-1', kind: 'beacon', active: true }, ['底部共鸣环', '内环', '通天光束柱']],
  ];

  for (const [entity, requiredNames] of cases) {
    const model = buildPropModel(entity, 0);
    const names = collectNames(model);
    for (const req of requiredNames) {
      assert.ok(names.has(req), `${entity.kind} missing expected mesh/group name: ${req}`);
    }
    const auraRings = collectMeshes(model).filter(m => m.userData?.isAuraRing);
    assert.ok(auraRings.length >= 1, `${entity.kind} should contain at least one aura ring`);
    for (const r of auraRings) {
      assert.equal(r.material.transparent, true, `${entity.kind}:${r.name} transparent`);
      assert.equal(r.material.depthWrite, false, `${entity.kind}:${r.name} depthWrite`);
      assert.equal(r.userData.baseOpacity, r.material.opacity, `${entity.kind}:${r.name} baseOpacity`);
    }
  }
});

test('models.mjs aura rings use cached CanvasTexture and wind-turbine attaches spiral updraft ribbons when document is available', t => {
  const calls = { createCanvas: 0 };
  const fakeCtx = {
    clearRect() {},
    fillRect() {},
    save() {},
    restore() {},
    translate() {},
    rotate() {},
    beginPath() {},
    closePath() {},
    moveTo() {},
    lineTo() {},
    arc() {},
    stroke() {},
    fill() {},
    createRadialGradient() {
      return { addColorStop() {} };
    },
  };
  const prevDoc = globalThis.document;
  globalThis.document = {
    createElement(tag) {
      if (tag === 'canvas') {
        calls.createCanvas++;
        return { width: 0, height: 0, getContext: () => fakeCtx };
      }
      return {};
    },
  };
  t.after(() => {
    if (prevDoc === undefined) delete globalThis.document;
    else globalThis.document = prevDoc;
  });

  const slipA = buildPropModel({ id: 's-a', kind: 'autumn-slipstream', radius: 4.5 }, 0);
  const slipB = buildPropModel({ id: 's-b', kind: 'autumn-slipstream', radius: 4.5 }, 0);
  const ringA = slipA.getObjectByName('顺风气流环');
  const ringB = slipB.getObjectByName('顺风气流环');
  assert.ok(ringA.material.map, 'swirl ring should have CanvasTexture map');
  assert.equal(ringA.material.map, ringB.material.map, 'texture should be cached across instances');
  assert.equal(ringA.material.color.getHex(), 0xffa446, 'ring color hex should match prop tint');
  assert.equal(ringA.material.depthWrite, false);

  const countBeforeSecondTurbine = calls.createCanvas;
  const turbineA = buildPropModel({ id: 't-a', kind: 'wind-turbine', active: true, updraft: { radius: 2.0 } }, 0);
  const turbineB = buildPropModel({ id: 't-b', kind: 'wind-turbine', active: true, updraft: { radius: 2.0 } }, 0);
  assert.ok(turbineA.getObjectByName('上升风柱'));
  assert.equal(turbineA.userData.updraftRibbons?.length, 2, 'active turbine should add spiral updraft ribbons');
  assert.equal(
    turbineA.userData.updraftRibbons[0].material.map,
    turbineB.userData.updraftRibbons[0].material.map,
    'updraft ribbon texture must be cached'
  );
  assert.equal(calls.createCanvas - countBeforeSecondTurbine, 1, 'second turbine should reuse cached updraft ribbon texture');
});

test('layer-effects.mjs styleTelegraphMesh and updateTelegraphProgress are Node-safe, respect opacity and clippingPlanes', () => {
  const clipPlane = new THREE.Plane(new THREE.Vector3(0, -1, 0), 3.3);
  const view = createEffectsView({
    THREE,
    ELEMENT_COLORS: { fire: 0xff8a36 },
    trace: () => null,
    eye: p => p,
    supportNear: () => null,
  });

  const makeDisc = () => new THREE.Mesh(
    new THREE.PlaneGeometry(2, 2),
    new THREE.ShaderMaterial({
      transparent: true,
      depthWrite: false,
      clippingPlanes: [clipPlane],
      uniforms: {
        uBaseColor: { value: new THREE.Color(0xffffff) },
        uCoreColor: { value: new THREE.Color(0xffffff) },
        uSecondaryColor: { value: new THREE.Color(0xffffff) },
        uOpacity: { value: 0.5 },
        uProgress: { value: 0.25 },
      },
    })
  );

  const enemyDisc = makeDisc();
  view.styleTelegraphMesh(enemyDisc, 'enemy', clipPlane);
  assert.equal(enemyDisc.userData.telegraphTeam, 'enemy');
  const enemyNames = collectNames(enemyDisc);
  for (const req of ['telegraphFill', 'telegraphDarkEdge', 'telegraphOutline', 'telegraphChargeRing']) {
    assert.ok(enemyNames.has(req), `enemy telegraph missing ${req}`);
  }
  const charge = enemyDisc.getObjectByName('telegraphChargeRing');
  const fill = enemyDisc.getObjectByName('telegraphFill');
  const outline = enemyDisc.getObjectByName('telegraphOutline');
  for (const layer of [fill, outline, charge]) {
    assert.equal(layer.material.depthWrite, false);
    assert.equal(layer.material.transparent, true);
    assert.deepEqual(layer.material.clippingPlanes, [clipPlane]);
  }

  const p0 = resolveTelegraphProgress(enemyDisc, { startedAt: 10, until: 12 }, 10.5);
  assert.ok(Math.abs(p0 - 0.25) < 1e-6);
  updateTelegraphProgress(enemyDisc, p0, 1.0);
  const scaleEarly = charge.scale.x;
  assert.ok(Math.abs(scaleEarly - (0.08 + 0.88 * 0.25)) < 1e-6);
  assert.ok(fill.material.opacity <= fill.userData.baseOpacity * 0.5 + 1e-6, 'layer opacity should scale fill opacity');

  updateTelegraphProgress(enemyDisc, 0.9, 1.5);
  assert.ok(charge.scale.x > scaleEarly, 'charge ring must expand with progress');
  assert.ok(outline.rotation.z > 0, 'outline should gently rotate over time');

  // Re-styling to player replaces enemy-only dark edge cleanly.
  view.styleTelegraphMesh(enemyDisc, 'player', clipPlane);
  assert.equal(enemyDisc.userData.telegraphTeam, 'player');
  const playerNames = collectNames(enemyDisc);
  assert.equal(playerNames.has('telegraphDarkEdge'), false);
  assert.ok(playerNames.has('telegraphFill'));
  assert.ok(playerNames.has('telegraphOutline'));
  assert.ok(playerNames.has('telegraphChargeRing'));

  // updateSpellEffects routes enemy and player telegraph teams cleanly without throwing.
  const host = Object.assign(Object.create(view), {
    scene: new THREE.Scene(),
    spellMeshes: new Map(),
    dynamic: new Map(),
    clip: clipPlane,
    hero: null,
  });
  host.updateSpellEffects({
    time: 10.5,
    world: { id: 'hero', x: 0, y: 0, z: 0 },
    space: { structures: [] },
    combat: {
      effects: [
        { id: 'tg-enemy', kind: 'telegraph', renderKind: 'telegraph', team: 'enemy', x: 2, y: 2, z: 0, radius: 2, startedAt: 10, until: 12 },
        { id: 'tg-player', kind: 'telegraph', renderKind: 'telegraph', team: 'player', x: 4, y: 2, z: 0, radius: 1.5, startedAt: 10, until: 12 },
      ],
    },
  });
  assert.equal(host.spellMeshes.get('tg-enemy')?.userData?.telegraphTeam, 'enemy');
  assert.equal(host.spellMeshes.get('tg-player')?.userData?.telegraphTeam, 'player');
});

test('shortestAngleDelta and lerpAngle wrap across +-PI cleanly and clamp dt', async () => {
  const { shortestAngleDelta, lerpAngle } = await loadLayerScene();
  const from = Math.PI - 0.1;
  const to = -Math.PI + 0.1;
  const delta = shortestAngleDelta(from, to);
  assert.ok(Math.abs(delta - 0.2) < 1e-6, `expected +0.2, got ${delta}`);

  const next = lerpAngle(from, to, 0.05, 16);
  assert.ok(next > from && next < from + 0.2, `expected short positive turn past +PI, got ${next}`);
  assert.equal(lerpAngle(from, to, 0, 16), from);
  assert.equal(lerpAngle(from, to, 10, 16), lerpAngle(from, to, 0.1, 16), 'dt must be clamped to 0.1s');
});

test('resolveTouchTarget validates alive entities across state lists and rejects dead/stale targets', async () => {
  const { resolveTouchTarget } = await loadLayerScene();
  const dummy = { id: 'dummy-1', name: '标准桩', x: 5, y: 2, z: 0, hp: 50 };
  const deadEnemy = { id: 'e-dead', name: '倒下哨兵', x: 3, y: 1, z: 0, hp: 0 };
  const prop = { id: 'crate-1', name: '木箱', x: 1, y: 4, z: 0, hp: 10 };
  const state = {
    entities: [dummy, deadEnemy],
    combat: { enemies: [], props: [prop] },
  };
  assert.equal(resolveTouchTarget(state, { id: 'dummy-1' }), dummy);
  assert.equal(resolveTouchTarget(state, prop), prop);
  assert.equal(resolveTouchTarget(state, { id: 'e-dead' }), null);
  assert.equal(resolveTouchTarget(state, { id: 'missing-id' }), null);
  assert.equal(resolveTouchTarget(state, null), null);
});

test('resolveHeroFacingAngle follows exact mobile priority order', async () => {
  const { resolveHeroFacingAngle } = await loadLayerScene();
  const hero = { x: 0, y: 0, z: 0 };
  const nearTarget = { id: 't1', x: 5, y: 0, z: 0, hp: 10 }; // angle = +PI/2
  const farTarget = { id: 't2', x: 10, y: 0, z: 0, hp: 10 }; // > 8.5m

  // 1. Attacking + locked target beats joystick movement.
  const atkAngle = resolveHeroFacingAngle(hero, { attacking: true, moveAxes: { x: 0, y: -1 } }, nearTarget);
  assert.ok(Math.abs(atkAngle - Math.PI / 2) < 1e-6);

  // 2. Joystick movement (hypot > 0.08) beats non-attacking locked target.
  const moveAngle = resolveHeroFacingAngle(hero, { attacking: false, moveAxes: { x: 0, y: -1 } }, nearTarget);
  assert.ok(Math.abs(Math.abs(moveAngle) - Math.PI) < 1e-6);

  // 3. Small stick noise (<= 0.08) falls through to locked target within 8.5m.
  const lockAngle = resolveHeroFacingAngle(hero, { attacking: false, moveAxes: { x: 0.03, y: 0.03 } }, nearTarget);
  assert.ok(Math.abs(lockAngle - Math.PI / 2) < 1e-6);

  // 4. Target beyond 8.5m falls through to finite aimX/aimY.
  const fallbackAim = resolveHeroFacingAngle(hero, { attacking: false, aimX: -1, aimY: 0 }, farTarget);
  assert.ok(Math.abs(fallbackAim + Math.PI / 2) < 1e-6);

  // 5. Nothing valid returns null so hero preserves current heading.
  assert.equal(resolveHeroFacingAngle(hero, { attacking: false }, farTarget), null);
});

test('LayerScene syncLockReticle animates counter-rotating rings and respects layer ghostOpacity', async () => {
  const { LayerScene } = await loadLayerScene();
  const scene = Object.create(LayerScene.prototype);
  const outerMat = new THREE.MeshBasicMaterial({ color: 0xff2436, transparent: true, opacity: 0.96, depthWrite: false });
  const innerMat = new THREE.MeshBasicMaterial({ color: 0xff4838, transparent: true, opacity: 0.9, depthWrite: false });
  const chevronMat = new THREE.MeshBasicMaterial({ color: 0xff2a3a, transparent: true, opacity: 0.96, depthWrite: false });
  const chevronBackMat = new THREE.MeshBasicMaterial({ color: 0x260408, transparent: true, opacity: 0.68, depthWrite: false });
  chevronBackMat.userData.baseOpacity = 0.68;
  const outerRing = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), outerMat);
  outerRing.userData.baseOpacity = 0.96;
  const innerRing = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), innerMat);
  innerRing.userData.baseOpacity = 0.9;
  const chevrons = new THREE.Group();
  chevrons.userData.baseOpacity = 0.96;
  const reticle = new THREE.Group();
  reticle.add(outerRing, innerRing, chevrons);
  reticle.userData = { outerRing, innerRing, chevrons, chevronMat, chevronBackMat };
  scene.lockReticle = reticle;
  scene._lockReticleAlpha = 0;
  scene._lastLockPos = null;
  scene.info = { underground: false, stair: null };
  const target = { id: 'e-1', x: 4, y: 6, z: 4, radius: 1.0 };
  scene.dynamic = new Map([['e-1', { g: { position: new THREE.Vector3(4, 4, 6) }, ghostOpacity: 0.25 }]]);

  scene.syncLockReticle(target, { x: 0, y: 0, z: 0 }, 1.2, 0.1);
  assert.equal(reticle.visible, true);
  assert.equal(reticle.position.x, 4);
  assert.equal(reticle.position.y, 4.06);
  assert.equal(reticle.position.z, 6);
  assert.ok(outerRing.rotation.z > 0 && innerRing.rotation.z < 0, 'rings must counter-rotate');
  assert.ok(outerMat.opacity <= 0.96 * 0.25 + 1e-6, 'reticle opacity must follow ghostOpacity');
  assert.ok(chevronBackMat.opacity <= 0.68 * 0.25 + 1e-6, 'chevron backing opacity must follow ghostOpacity');
  const scaleA = chevrons.scale.x;
  const opacityA = chevronMat.opacity;
  scene.syncLockReticle(target, { x: 0, y: 0, z: 0 }, 1.2 + Math.PI / (2 * 5.2), 0.05);
  assert.ok(Math.abs(chevrons.scale.x - scaleA) > 0.01, 'chevrons must breathe in scale');
  assert.ok(Math.abs(chevronMat.opacity - opacityA) > 0.01, 'chevrons must breathe in opacity');

  // Clearing target smoothly fades out and keeps last position until fully hidden.
  for (let i = 0; i < 12; i++) scene.syncLockReticle(null, { x: 0, y: 0, z: 0 }, 1.2 + i * 0.05, 0.05);
  assert.equal(reticle.visible, false);
});

function makeRecordingCanvasEnv() {
  const styles = [];
  const stops = [];
  const calls = { createCanvas: 0 };
  const makeCtx = () => ({
    set strokeStyle(v) { styles.push(String(v)); },
    set fillStyle(v) { if (typeof v === 'string') styles.push(v); },
    lineWidth: 1,
    lineCap: 'butt',
    clearRect() {},
    fillRect() {},
    save() {},
    restore() {},
    translate() {},
    rotate() {},
    beginPath() {},
    closePath() {},
    moveTo() {},
    lineTo() {},
    arc() {},
    stroke() {},
    fill() {},
    createLinearGradient() {
      return { addColorStop(t, c) { stops.push([t, String(c)]); } };
    },
    createRadialGradient() {
      return { addColorStop(t, c) { stops.push([t, String(c)]); } };
    },
  });
  return {
    styles,
    stops,
    calls,
    document: {
      createElement(tag) {
        if (tag === 'canvas') {
          calls.createCanvas++;
          return { width: 0, height: 0, getContext: () => makeCtx() };
        }
        return {};
      },
    },
  };
}

test('Phase 2: red buildLockReticle Node fallback, dark backing textures, footRing notch, and dust bokeh', async t => {
  assert.equal(typeof document, 'undefined');
  const clipPlane = new THREE.Plane(new THREE.Vector3(0, -1, 0), 5);
  const { buildLockReticle } = await loadLayerScene();
  const fallback = buildLockReticle(THREE, clipPlane);
  assert.equal(fallback.name, 'touchLockReticle');
  const outerFb = fallback.getObjectByName('lockReticleOuter');
  const innerFb = fallback.getObjectByName('lockReticleInner');
  const chevFb = fallback.getObjectByName('lockReticleChevrons');
  assert.equal(outerFb.material.color.getHex(), 0xff2436);
  assert.equal(innerFb.material.color.getHex(), 0xff4838);
  assert.equal(fallback.userData.chevronMat.color.getHex(), 0xff2a3a);
  assert.equal(fallback.userData.chevronBackMat.color.getHex(), 0x260408);
  assert.equal(outerFb.material.depthWrite, false);
  assert.equal(innerFb.material.depthWrite, false);
  assert.equal(chevFb.children.length, 8, '4 chevrons with dark backing silhouettes');
  assert.deepEqual(outerFb.material.clippingPlanes, [clipPlane]);

  // Now verify CanvasTexture generation & caching with mocked document/window.
  const env = makeRecordingCanvasEnv();
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  globalThis.document = env.document;
  globalThis.window = {};
  t.after(() => {
    if (prevDoc === undefined) delete globalThis.document;
    else globalThis.document = prevDoc;
    if (prevWin === undefined) delete globalThis.window;
    else globalThis.window = prevWin;
  });

  const mod = await loadLayerScene();
  const reticleTex = mod.buildLockReticle(THREE, clipPlane);
  assert.ok(reticleTex.getObjectByName('lockReticleOuter').material.map, 'outer red reticle uses CanvasTexture');
  assert.ok(reticleTex.getObjectByName('lockReticleInner').material.map, 'inner red reticle uses CanvasTexture');
  assert.ok(env.styles.includes('rgba(38,4,8,0.68)'), 'dark crimson-black backing ring required');
  assert.ok(env.styles.includes('#ff2436'), 'vivid scarlet outer arc required');
  assert.ok(env.styles.includes('#ff4838'), 'vermilion inner arc required');
  assert.ok(env.styles.includes('rgba(255,220,214,0.92)'), 'coral-white ticks/pips required');

  const countBefore = env.calls.createCanvas;
  mod.getLockReticleTexture(THREE, 'outer');
  mod.getLockReticleTexture(THREE, 'inner');
  assert.equal(env.calls.createCanvas, countBefore, 'lock reticle textures must be cached');

  const footTexA = mod.getFootRingTexture(THREE);
  const footTexB = mod.getFootRingTexture(THREE);
  assert.ok(footTexA, 'footRing directional notch texture created');
  assert.equal(footTexA, footTexB, 'footRing texture must be cached');

  const dustTexA = mod.getDustBokehTexture(THREE);
  const dustTexB = mod.getDustBokehTexture(THREE);
  assert.ok(dustTexA, 'ambientDust bokeh texture created');
  assert.equal(dustTexA, dustTexB, 'ambientDust bokeh texture must be cached');

  const dustHost = Object.create(mod.LayerScene.prototype);
  dustHost.renderer = {};
  dustHost.scene = new THREE.Scene();
  dustHost.follow = new THREE.Vector3(2, 0, 3);
  dustHost.state = { world: { x: 2, y: 3, z: 0 } };
  dustHost.renderProfile = { dustCount: 16 };
  dustHost.initDust();
  assert.equal(dustHost.dust.name, 'ambientDust');
  assert.equal(dustHost.dust.material.map, dustTexA);
  assert.equal(dustHost.dust.material.vertexColors, true);
  assert.equal(dustHost.dust.material.depthWrite, false);
  dustHost.animateDust(0);
  const p0 = [
    dustHost.dust.geometry.attributes.position.getX(0),
    dustHost.dust.geometry.attributes.position.getY(0),
    dustHost.dust.geometry.attributes.position.getZ(0),
  ];
  const op0 = dustHost.dust.material.opacity;
  dustHost.animateDust(1.3);
  const p1 = [
    dustHost.dust.geometry.attributes.position.getX(0),
    dustHost.dust.geometry.attributes.position.getY(0),
    dustHost.dust.geometry.attributes.position.getZ(0),
  ];
  assert.notDeepEqual(p0, p1, 'ambientDust positions must drift');
  assert.notEqual(dustHost.dust.material.opacity, op0, 'ambientDust opacity must gently breathe');
  dustHost.dust.geometry.dispose();
  dustHost.dust.material.dispose();
});

test('Phase 2: decoy plinth/aura, 96x96 dual-zone contact shadow, chasmRim and compass route markers', t => {
  // 1. models.mjs decoy stepped rune inlay plinth & element-matched rune aura (Node-safe).
  for (const element of ['plant', 'ice', 'lightning', 'fire', 'wind', 'space', 'shadow']) {
    const decoy = buildPropModel({ kind: 'decoy', element }, 0);
    const base = decoy.getObjectByName('图腾底座');
    const plinth = decoy.getObjectByName('源系符文台');
    const aura = decoy.getObjectByName('源系光环');
    assert.ok(base, `${element} decoy missing 图腾底座`);
    assert.ok(plinth, `${element} decoy missing 源系符文台`);
    assert.ok(aura, `${element} decoy missing 源系光环`);
    assert.equal(aura.userData.auraStyle, 'rune');
    assert.equal(plinth.userData.auraStyle, 'pulse');
    assert.ok(plinth.position.y > base.position.y + 0.075, '源系符文台 must sit cleanly atop 图腾底座');
    assert.equal(plinth.material.depthWrite, false);
    assert.equal(aura.material.depthWrite, false);
  }

  // 2. woodland-actors.mjs 96x96 dual-zone ambient-occlusion contact shadow.
  const contacts = createContactShadow();
  const root = new THREE.Group();
  contacts.attach(root, 1.2);
  const shadow = root.getObjectByName('actorContact');
  assert.ok(shadow);
  assert.equal(shadow.material.depthWrite, false);
  const tex = shadow.material.map;
  assert.equal(tex.image.width, 96);
  assert.equal(tex.image.height, 96);
  const px = (x, y) => {
    const at = (y * 96 + x) * 4;
    return [tex.image.data[at], tex.image.data[at + 1], tex.image.data[at + 2], tex.image.data[at + 3]];
  };
  const center = px(48, 48);
  const outer = px(48, 22);
  assert.ok(center[3] > outer[3] && outer[3] > 0, 'dual-zone shadow must have denser core and feathered outer penumbra');
  assert.ok(outer[2] >= outer[1] && outer[1] > outer[0], `outer penumbra should be cool-teal tinted, got ${outer}`);
  assert.ok(center[0] < outer[0] && center[1] < outer[1], 'inner core must be darker than outer penumbra');
  contacts.dispose();

  // 3. layer-building.mjs Node-safe fallback + cached CanvasTexture chasmRim & compass markers.
  const makeBuildingHost = () => {
    const clip = new THREE.Plane(new THREE.Vector3(0, -1, 0), 10.5);
    const view = createBuildingView({
      THREE,
      themeTexture: () => null,
      THEMES: { outpost: { sky: 0xcbd2c1, cave: 0x1d2725, floor: 0xb6bca8, wall: 0x727d76, accent: 0x94aa98, glow: 0xd9f89a } },
      inside: (p, r) => p.x >= r[0] && p.x <= r[2] && p.y >= r[1] && p.y <= r[3],
      heightAt: () => 0,
      surfaces: () => [],
      visible: () => true,
      supportNear: () => null,
      floorOf: () => 0,
      floorMeta: () => ({ wall: 0x727d76 }),
      routeMarkers: () => [{ x: 2, y: 2, z: 0, text: '二层 ↑' }],
      STAIR_COLOR: 0x808080,
      ROOF_COLOR: 0x505050,
    });
    return Object.assign(view, {
      clip,
      geo: { cube: new THREE.BoxGeometry(1, 1, 1), circle: new THREE.RingGeometry(0.37, 0.44, 32), decorColumn: new THREE.CylinderGeometry(0.5, 0.5, 1, 8) },
      structureGroup: new THREE.Group(),
      structureMaterials: new Map(),
      surfaceMeshes: [], wallMeshes: [], pitWallMeshes: [], pitFloorMeshes: [], pitBaseMeshes: [], pitShaftFrames: [],
      openBasinObjects: new WeakSet(), chasmMeshes: [], decorGroups: [], mistMeshes: [], labels: [],
      chunks: new Map(),
      skyColor: new THREE.Color(),
      caveColor: new THREE.Color(),
      scene: new THREE.Scene(),
      softwareRenderer: false,
      themeKey: 'outpost',
      theme: { sky: 0xcbd2c1, cave: 0x1d2725, floor: 0xb6bca8, wall: 0x727d76, accent: 0x94aa98, glow: 0xd9f89a },
      clearArena() {},
      clearOutpostArt() {},
      buildArena() {},
      surfaceMesh() {},
      buildCliffWarnings() {},
      buildPitWells() {},
      buildDecor() {},
      buildMistZone() {},
      initLayerResources() {},
    });
  };
  const space = {
    structures: [{
      theme: 'outpost',
      surfaces: [
        { rect: [0, 0, 3, 10], z: 0, walkable: true },
        { rect: [5, 0, 10, 10], z: 0, walkable: true },
      ],
      walls: [],
      terrainHoles: [[3, 3, 5, 5]],
      anchors: [{ x: 6, y: 6, z: 0, descentLanding: true }],
      links: [],
    }],
  };
  const nodeHost = makeBuildingHost();
  nodeHost.softwareRenderer = true;
  nodeHost.buildStructure(space);
  const fbRim = nodeHost.chasmMeshes.find(m => m.name === 'chasmRim');
  const fbRoute = nodeHost.wallMeshes.find(m => m.userData?.sign && m.name === 'routeCompassMarker');
  const fbLanding = nodeHost.wallMeshes.find(m => m.userData?.sign && m.name === 'descentLandingMarker');
  assert.ok(fbRim, 'Node fallback chasmRim exists');
  assert.ok(fbRoute && fbLanding, 'Node fallback route & descentLanding markers exist');
  assert.equal(fbRoute.material.transparent, true);
  assert.equal(fbRoute.material.depthWrite, false);

  const env = makeRecordingCanvasEnv();
  const prevDoc = globalThis.document;
  globalThis.document = env.document;
  t.after(() => {
    if (prevDoc === undefined) delete globalThis.document;
    else globalThis.document = prevDoc;
  });
  const texHost = makeBuildingHost();
  texHost.buildStructure(space);
  const texRim = texHost.chasmMeshes.find(m => m.name === 'chasmRim');
  const texRoute = texHost.wallMeshes.find(m => m.userData?.sign && m.name === 'routeCompassMarker');
  assert.ok(texRim.material.map, 'chasmRim uses weathered stone-curb CanvasTexture');
  assert.ok(texRoute.material.map, 'route compass marker uses CanvasTexture');
  assert.equal(texRoute.material.transparent, true);
  assert.equal(texRoute.material.depthWrite, false);
  assert.ok(env.stops.some(([stop, col]) => stop === 0 && col.endsWith(',0)')), 'compass marker center must be translucent');
});

test('Phase 2: vfx-spell-forms vortex wind ribbon, blackhole accretion halo, and elemental decoy-totem tinting', t => {
  const env = makeRecordingCanvasEnv();
  const prevDoc = globalThis.document;
  globalThis.document = env.document;
  t.after(() => {
    if (prevDoc === undefined) delete globalThis.document;
    else globalThis.document = prevDoc;
  });

  const clipPlane = new THREE.Plane(new THREE.Vector3(0, -1, 0), 8);
  const vScene = new THREE.Scene();
  const controller = createSpellFormsController({ THREE, scene: vScene, clippingPlanes: [clipPlane] });

  controller.syncFromSnapshot({ dynamic: new Map(), spellMeshes: new Map(), hero: null }, {
    time: 1,
    world: null,
    combat: {
      fields: [
        { id: 'v-1', element: 'wind', pull: 2, x: 0, y: 0, z: 0, radius: 2 },
        { id: 'bh-1', element: 'space', pull: 3, x: 4, y: 0, z: 0, radius: 3 },
      ],
      effects: [
        { id: 'd-fire', kind: 'decoy', element: 'fire', x: 8, y: 0, z: 0, radius: 0.4, renderKind: 'marker' },
        { id: 'd-ice', kind: 'decoy', element: 'ice', x: 10, y: 0, z: 0, radius: 0.4, renderKind: 'marker' },
      ],
    },
  }, null, 1);

  const vortex = vScene.children.find(n => n.name === 'vortex');
  const blade = vortex.children[2];
  assert.ok(blade.material.map, 'vortex blade uses feathered wind-streak CanvasTexture');
  assert.equal(blade.material.depthWrite, false);
  assert.equal(blade.material.transparent, true);
  assert.deepEqual(blade.material.clippingPlanes, [clipPlane]);

  const blackhole = vScene.children.find(n => n.name === 'blackhole');
  assert.equal(blackhole.children[0].material.color.getHex(), 0x0c0618, 'blackhole void core uses #0c0618');
  assert.ok(blackhole.children[0].material.opacity < 0.7, 'blackhole core opacity stays < 0.7');
  const halo = blackhole.getObjectByName('blackholeAccretionHalo');
  assert.ok(halo?.material.map, 'blackhole accretion halo uses CanvasTexture');
  assert.equal(halo.material.depthWrite, false);
  const rotBefore = halo.rotation.y;
  controller.update(0.25, 1.25);
  assert.notEqual(halo.rotation.y, rotBefore, 'accretion halo must spin');

  const decoys = vScene.children.filter(n => n.name === 'decoy-totem');
  assert.equal(decoys.length, 2);
  const fireDecoy = decoys.find(d => d.userData.element === 'fire');
  const iceDecoy = decoys.find(d => d.userData.element === 'ice');
  assert.ok(fireDecoy && iceDecoy);
  assert.equal(fireDecoy.getObjectByName('decoyRuneHalo').material.color.getHex(), resolveElementProfile('fire').baseHex);
  assert.equal(iceDecoy.getObjectByName('decoyRuneHalo').material.color.getHex(), resolveElementProfile('ice').baseHex);
  assert.equal(fireDecoy.getObjectByName('decoySpiritBlade').material.color.getHex(), resolveElementProfile('fire').coreHex);
  assert.equal(iceDecoy.getObjectByName('decoySpiritBlade').material.color.getHex(), resolveElementProfile('ice').coreHex);
  assert.ok(fireDecoy.getObjectByName('decoyRuneHalo').material.map, 'decoy rune halo uses CanvasTexture');
  assert.equal(fireDecoy.getObjectByName('decoyRuneHalo').userData.sharedMaterial, true);

  controller.dispose();
});

test('resolveLockReticleRadius scales by explicit radius, monster tier, mesh scale, and clamps [0.68, 2.45]', async () => {
  const { resolveLockReticleRadius } = await loadLayerScene();

  // Explicit radius scaled and clamped to [0.68, 2.45].
  assert.equal(resolveLockReticleRadius({ radius: 0.2 }), 0.68);
  assert.ok(Math.abs(resolveLockReticleRadius({ radius: 1.0 }) - 1.48) < 1e-6);
  assert.equal(resolveLockReticleRadius({ radius: 3.0 }), 2.45);
  assert.equal(resolveLockReticleRadius({ radius: 0, kind: 'ranger' }), 0.86);
  assert.equal(resolveLockReticleRadius({ radius: Number.NaN, kind: 'spore' }), 0.72);

  // Small species / archetype tier (~0.72).
  for (const kind of ['spore-bomber', 'critter', 'beetle', 'spider', 'hatchling']) {
    assert.ok(Math.abs(resolveLockReticleRadius({ kind }) - 0.72) < 1e-6, `${kind} should be ~0.72`);
  }
  // Ranger / caster (~0.86).
  assert.ok(Math.abs(resolveLockReticleRadius({ kind: 'ranger' }) - 0.86) < 1e-6);
  assert.ok(Math.abs(resolveLockReticleRadius({ archetype: 'caster' }) - 0.86) < 1e-6);
  // Rusher / standard dummy (~0.98).
  assert.ok(Math.abs(resolveLockReticleRadius({ kind: 'rusher' }) - 0.98) < 1e-6);
  assert.ok(Math.abs(resolveLockReticleRadius({ kind: 'dummy', name: '标准桩' }) - 0.98) < 1e-6);
  // Shieldbearer / elite / heavy (~1.38).
  assert.ok(Math.abs(resolveLockReticleRadius({ kind: 'rusher', archetype: 'shieldbearer' }) - 1.38) < 1e-6);
  assert.ok(Math.abs(resolveLockReticleRadius({ kind: 'elite', elite: true }) - 1.38) < 1e-6);
  assert.ok(Math.abs(resolveLockReticleRadius({ archetype: 'warden' }) - 1.38) < 1e-6);
  // Boss / broodmother / abyss boss (~1.95–2.35).
  const bossR = resolveLockReticleRadius({ kind: 'rusher', boss: true });
  const broodR = resolveLockReticleRadius({ kind: 'broodmother', boss: true });
  const abyssR = resolveLockReticleRadius({ kind: 'abyss-boss', name: '深渊领主' });
  assert.ok(bossR >= 1.95 && bossR <= 2.35, `boss radius=${bossR}`);
  assert.ok(broodR >= 1.95 && broodR <= 2.35 && broodR > bossR, `broodmother radius=${broodR}`);
  assert.ok(abyssR >= 1.95 && abyssR <= 2.35, `abyss boss radius=${abyssR}`);

  // Large locked mesh scale gently expands without exploding and respects upper clamp.
  const scaled = resolveLockReticleRadius({ kind: 'rusher' }, { g: { scale: { x: 2.0, y: 2.0, z: 2.0 } } });
  assert.ok(scaled > 1.2 && scaled < 1.6, `expected gentle scale blend, got ${scaled}`);
  assert.equal(resolveLockReticleRadius({ boss: true }, { g: { scale: { x: 4, y: 4, z: 4 } } }), 2.45);
});

test('syncLockReticle acquire snap/twist/chevron-bite/shockwave pulse lifecycle and dispose', async t => {
  const env = makeRecordingCanvasEnv();
  const prevDoc = globalThis.document;
  globalThis.document = env.document;
  t.after(() => {
    if (prevDoc === undefined) delete globalThis.document;
    else globalThis.document = prevDoc;
  });

  const mod = await loadLayerScene();
  const clipPlane = new THREE.Plane(new THREE.Vector3(0, -1, 0), 6);
  const reticle = mod.buildLockReticle(THREE, clipPlane);
  const { outerRing, innerRing, pulseRing, chevrons, chevronMat } = reticle.userData;
  assert.ok(pulseRing, 'lockReticlePulse child must exist');
  assert.equal(pulseRing.name, 'lockReticlePulse');
  assert.equal(pulseRing.material.depthWrite, false);
  assert.deepEqual(pulseRing.material.clippingPlanes, [clipPlane]);
  assert.ok(pulseRing.material.map, 'pulse ring uses cached CanvasTexture');
  const countBefore = env.calls.createCanvas;
  mod.getLockReticleTexture(THREE, 'pulse');
  assert.equal(env.calls.createCanvas, countBefore, 'pulse texture must be cached');

  const scene = Object.create(mod.LayerScene.prototype);
  scene.scene = new THREE.Scene();
  scene.lockReticle = reticle;
  scene._lockReticleAlpha = 0;
  scene._lastLockPos = null;
  scene._lastLockedId = null;
  scene._lockAcquireTimer = 0;
  scene.info = { underground: false, stair: null };
  scene.dynamic = new Map([
    ['e-1', { g: { position: new THREE.Vector3(3, 0, 4), scale: new THREE.Vector3(1, 1, 1), userData: {}, traverse() {}, getObjectByName() { return null; } }, ghostOpacity: null }],
    ['e-2', { g: { position: new THREE.Vector3(6, 0, 2), scale: new THREE.Vector3(1, 1, 1), userData: {}, traverse() {}, getObjectByName() { return null; } }, ghostOpacity: 0.4 }],
  ]);

  const e1 = { id: 'e-1', x: 3, y: 4, z: 0, kind: 'rusher' };
  const e2 = { id: 'e-2', x: 6, y: 2, z: 0, boss: true };

  // t = 0: initial acquire triggers 0.28s snap (1.68x, +70deg twist, chevrons 1.42, flash 0xfff0ec, pulse 0.85x).
  scene.syncLockReticle(e1, { x: 0, y: 0, z: 0 }, 0, 0.05);
  assert.equal(reticle.visible, true);
  assert.ok(Math.abs(outerRing.scale.x - 1.68) < 0.02, `expected ~1.68x outer snap, got ${outerRing.scale.x}`);
  assert.ok(Math.abs(innerRing.scale.x - 1.68) < 0.02, `expected ~1.68x inner snap, got ${innerRing.scale.x}`);
  assert.ok(Math.abs(outerRing.rotation.z - (70 * Math.PI) / 180) < 0.02, `expected +70deg twist, got ${outerRing.rotation.z}`);
  assert.ok(Math.abs(chevrons.scale.x - 1.42) < 0.02, `expected 1.42 chevron bite, got ${chevrons.scale.x}`);
  assert.equal(chevronMat.color.getHex(), 0xfff0ec, 'acquire flash starts at hot coral white 0xfff0ec');
  assert.equal(pulseRing.visible, true);
  assert.ok(Math.abs(pulseRing.scale.x - 0.85) < 0.02, `expected 0.85x pulse start, got ${pulseRing.scale.x}`);
  const pulseStartOpacity = pulseRing.material.opacity;
  assert.ok(pulseStartOpacity > 0.4, 'pulse must be bright on acquire');

  // t = 0.14s: halfway through ease-out (0.07 + 0.07).
  scene.syncLockReticle(e1, { x: 0, y: 0, z: 0 }, 0, 0.07);
  scene.syncLockReticle(e1, { x: 0, y: 0, z: 0 }, 0, 0.07);
  assert.ok(outerRing.scale.x > 1.05 && outerRing.scale.x < 1.35, `mid outer scale=${outerRing.scale.x}`);
  assert.ok(outerRing.rotation.z > 0.1 && outerRing.rotation.z < 0.6, `mid twist=${outerRing.rotation.z}`);
  assert.ok(chevrons.scale.x > 1.02 && chevrons.scale.x < 1.25, `mid chevron scale=${chevrons.scale.x}`);
  assert.ok(pulseRing.visible && pulseRing.scale.x > 1.3 && pulseRing.scale.x < 1.72, `mid pulse scale=${pulseRing.scale.x}`);
  assert.ok(pulseRing.material.opacity > 0.2 && pulseRing.material.opacity < pulseStartOpacity, 'pulse fades as it expands');

  // t = 0.35s: acquire finished, rings settled at 1.0x, twist 0, chevron color 0xff2a3a, pulse hidden.
  for (let i = 0; i < 3; i++) scene.syncLockReticle(e1, { x: 0, y: 0, z: 0 }, 0, 0.07);
  assert.ok(Math.abs(outerRing.scale.x - 1.0) < 0.02, `settled outer scale=${outerRing.scale.x}`);
  assert.ok(Math.abs(innerRing.scale.x - 1.0) < 0.02, `settled inner scale=${innerRing.scale.x}`);
  assert.ok(Math.abs(outerRing.rotation.z) < 1e-4, `settled outer twist=${outerRing.rotation.z}`);
  assert.equal(chevronMat.color.getHex(), 0xff2a3a, 'chevron color settles back to 0xff2a3a');
  assert.equal(pulseRing.visible, false, 'pulse hides cleanly after 0.28s');
  assert.equal(pulseRing.material.opacity, 0);

  // Switching target e-1 -> e-2 re-triggers acquire pulse, scales for boss, and respects ghostOpacity=0.4.
  scene.syncLockReticle(e2, { x: 0, y: 0, z: 0 }, 0, 0.05);
  assert.equal(pulseRing.visible, true);
  assert.ok(reticle.scale.x >= 1.95 && reticle.scale.x <= 2.35, `boss reticle scale=${reticle.scale.x}`);
  assert.ok(Math.abs(outerRing.scale.x - 1.68) < 0.02);
  assert.ok(pulseRing.material.opacity <= 0.92 * 0.4 + 1e-6, 'pulse opacity respects ghostOpacity');

  // Unlocking clears lastLockedId; re-acquiring e-2 triggers snap again.
  scene.syncLockReticle(null, { x: 0, y: 0, z: 0 }, 0, 0.05);
  assert.equal(pulseRing.visible, false);
  scene.syncLockReticle(e2, { x: 0, y: 0, z: 0 }, 0, 0.05);
  assert.equal(pulseRing.visible, true, 're-acquiring from null must re-trigger pulse');

  // Underground target stays hidden.
  scene.info = { underground: true, stair: null };
  scene.dynamic.set('e-top', { g: { position: new THREE.Vector3(2, 4, 2), userData: {}, traverse() {}, getObjectByName() { return null; } }, ghostOpacity: null });
  scene.syncLockReticle({ id: 'e-top', x: 2, y: 2, z: 4 }, { x: 0, y: 0, z: -4 }, 0, 0.05);
  assert.equal(pulseRing.visible, false);

  // Disposing reticle disposes pulseRing geometry and material.
  const pulseGeoSpy = t.mock.method(pulseRing.geometry, 'dispose');
  const pulseMatSpy = t.mock.method(pulseRing.material, 'dispose');
  Object.getPrototypeOf(mod.LayerScene.prototype).dispose = () => {};
  scene.dispose();
  assert.equal(pulseGeoSpy.mock.callCount(), 1);
  assert.equal(pulseMatSpy.mock.callCount(), 1);
});

test('heroChronoAura, heroRepelAura, stealth opacity restore, levitate +0.28m hover restore, and charm traitor halo', async t => {
  const env = makeRecordingCanvasEnv();
  const prevDoc = globalThis.document;
  globalThis.document = env.document;
  t.after(() => {
    if (prevDoc === undefined) delete globalThis.document;
    else globalThis.document = prevDoc;
  });

  const mod = await loadLayerScene();
  const clipPlane = new THREE.Plane(new THREE.Vector3(0, -1, 0), 8);
  const scene = Object.create(mod.LayerScene.prototype);
  scene.clip = clipPlane;
  scene.scene = new THREE.Scene();
  scene.dynamic = new Map();
  scene.geo = {};
  scene.hero = new THREE.Group();
  const bodyRoot = new THREE.Group();
  const torsoMat = new THREE.MeshStandardMaterial({ color: 0x6ea88e, transparent: false, opacity: 1 });
  const torso = new THREE.Mesh(new THREE.BoxGeometry(0.6, 1.0, 0.4), torsoMat);
  bodyRoot.add(torso);
  scene.hero.add(bodyRoot);
  scene.hero.userData = { bodyRoot };
  const footRing = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), new THREE.MeshBasicMaterial({ transparent: true, opacity: 0.74, depthWrite: false }));
  footRing.name = 'footRing';
  footRing.position.y = 0.05;
  scene.hero.add(footRing);
  scene.footRing = footRing;
  const chronoStyleStart = env.styles.length;
  scene.ensureHeroBuffAuras(true, false);
  const chronoStyles = env.styles.slice(chronoStyleStart);
  const repelStyleStart = env.styles.length;
  scene.ensureHeroBuffAuras(false, true);
  const repelStyles = env.styles.slice(repelStyleStart);

  const chronoTex = mod.getHeroBuffAuraTexture(THREE, 'chrono');
  const gearTex = mod.getHeroBuffAuraTexture(THREE, 'chrono-gears');
  const hourTex = mod.getHeroBuffAuraTexture(THREE, 'chrono-hand-hour');
  const minTex = mod.getHeroBuffAuraTexture(THREE, 'chrono-hand-min');
  const repelTex = mod.getHeroBuffAuraTexture(THREE, 'repel');
  const vortexTex = mod.getHeroBuffAuraTexture(THREE, 'repel-vortex');
  const ribbonTex = mod.getHeroBuffAuraTexture(THREE, 'repel-ribbon');
  const charmTex = mod.getHeroBuffAuraTexture(THREE, 'charm');
  assert.ok(chronoTex && gearTex && hourTex && minTex && repelTex && vortexTex && ribbonTex && charmTex, 'all multi-layer chrono, repel, and charm textures must be created');
  if ('SRGBColorSpace' in THREE) {
    for (const tx of [chronoTex, gearTex, hourTex, minTex, repelTex, vortexTex, ribbonTex, charmTex]) {
      assert.equal(tx.colorSpace, THREE.SRGBColorSpace, 'buff aura texture must use SRGBColorSpace');
    }
  }
  assert.ok(chronoStyles.includes('rgba(16,11,18,0.82)'), 'chrono chapter ring requires deep obsidian backing');
  assert.ok(chronoStyles.includes('#f5c85c'), 'chrono requires antique gold #f5c85c');
  assert.ok(chronoStyles.includes('#d93848') || chronoStyles.includes('#d43646'), 'chrono requires ruby jewel accent');
  assert.ok(repelStyles.includes('rgba(4,26,28,0.72)'), 'repel outer ring requires deep jade contrast backing');
  const { dial, gears, handHour, handMin, crown: chronoCrown } = scene.heroChronoAura.userData;
  const { ring: repelRing, vortex: repelVortex, crown: repelCrown, ribbons } = scene.heroRepelAura.userData;
  assert.equal(dial.geometry.parameters.width, 3.48, 'heroChronoDial width is 3.48');
  assert.equal(gears.geometry.parameters.width, 2.42, 'heroChronoGears width is 2.42');
  assert.equal(dial.material.toneMapped, false, 'heroChronoDial must disable toneMapping');
  assert.equal(repelRing.geometry.parameters.width, 4.68, 'heroRepelRing sits concentric outside chrono dial');
  assert.equal(repelRing.material.toneMapped, false, 'heroRepelRing must disable toneMapping');
  assert.equal(ribbons.length, 3, 'heroRepelAura creates 3 tapered 3D wind ribbons');
  assert.ok(dial.renderOrder > repelRing.renderOrder, 'chrono dial must render above repel outer ring');
  assert.ok(dial.position.y > repelRing.position.y, 'chrono dial y must stay above repel ring');
  assert.ok(repelRing.geometry.parameters.width > dial.geometry.parameters.width, 'repel ring diameter must exceed chrono dial');
  const countBefore = env.calls.createCanvas;
  assert.equal(mod.getHeroBuffAuraTexture(THREE, 'chrono'), chronoTex);
  assert.equal(mod.getHeroBuffAuraTexture(THREE, 'chrono-gears'), gearTex);
  assert.equal(mod.getHeroBuffAuraTexture(THREE, 'repel'), repelTex);
  assert.equal(mod.getHeroBuffAuraTexture(THREE, 'repel-vortex'), vortexTex);
  assert.equal(mod.getHeroBuffAuraTexture(THREE, 'charm'), charmTex);
  assert.equal(env.calls.createCanvas, countBefore, 'buff/charm textures must be cached');

  assert.equal(scene.heroChronoAura.visible, false);
  assert.equal(dial.material.depthWrite, false);
  assert.equal(scene.heroRepelAura.visible, false);
  assert.equal(repelRing.material.depthWrite, false);

  // Activate all 4 hero buffs via state.combat.player.activeBuffs fallback.
  const versionBeforeStealth = torsoMat.version;
  scene.state = {
    time: 5,
    combat: {
      player: {
        activeBuffs: [
          { kind: 'chrono', remaining: 3, amount: 0.45 },
          { kind: 'auraRepel', remaining: 3, amount: 1.0 },
          { kind: 'stealth', remaining: 3, amount: 0.6 },
          { kind: 'levitate', remaining: 3, amount: 1 },
        ],
      },
    },
  };
  for (let i = 0; i < 10; i++) scene.syncHeroBuffVisuals({ x: 0, y: 0, z: 0 }, 0.5 + i * 0.05, 0.1);
  assert.equal(scene.heroChronoAura.visible, true);
  assert.ok(dial.material.opacity > 0.7);
  assert.ok(dial.rotation.z < 0 && gears.rotation.z > 0, 'chrono dial and gears must counter-rotate');
  assert.notEqual(handHour.rotation.z, handMin.rotation.z, 'hour and minute hands must rotate independently');
  assert.equal(scene.heroRepelAura.visible, true);
  assert.ok(repelRing.material.opacity > 0.7);
  assert.ok(repelRing.rotation.z > 0 && repelVortex.rotation.z < 0, 'repel outer ring and wind vortex must counter-rotate');
  assert.ok(ribbons.every(r => r.material.opacity > 0.5), 'all 3 wind ribbons must fade in');
  if (chronoCrown) assert.ok(chronoCrown.material.uniforms.uOpacity.value > 0.6);
  if (repelCrown) assert.ok(repelCrown.material.uniforms.uOpacity.value > 0.5);
  assert.ok(Math.abs(torsoMat.opacity - 0.38) < 0.02, `stealth opacity should settle ~0.38, got ${torsoMat.opacity}`);
  assert.ok(torsoMat.version > versionBeforeStealth, 'stealth must set needsUpdate=true when flipping transparent false->true');
  assert.equal(torsoMat.depthWrite, false);
  assert.ok(Math.abs(bodyRoot.position.y - 0.28) <= 0.05, `levitate hover should be ~+0.28m, got ${bodyRoot.position.y}`);
  assert.equal(scene.hero.position.y, 0, 'levitate must not lift hero root grounding');
  assert.equal(footRing.position.y, 0.05, 'levitate must not lift footRing');

  // Clear all buffs: auras fade to hidden, stealth restores exact original opacity/transparent/depthWrite, levitate returns to 0.
  const versionDuringStealth = torsoMat.version;
  scene.state.combat.player.activeBuffs = [];
  for (let i = 0; i < 16; i++) scene.syncHeroBuffVisuals({ x: 0, y: 0, z: 0 }, 1.2 + i * 0.05, 0.1);
  assert.equal(scene.heroChronoAura.visible, false);
  assert.equal(dial.material.opacity, 0);
  assert.equal(gears.material.opacity, 0);
  assert.equal(handHour.material.opacity, 0);
  assert.equal(handMin.material.opacity, 0);
  assert.equal(scene.heroRepelAura.visible, false);
  assert.equal(repelRing.material.opacity, 0);
  assert.equal(repelVortex.material.opacity, 0);
  assert.ok(ribbons.every(r => r.material.opacity === 0));
  assert.equal(torsoMat.opacity, 1, 'stealth must restore exact original opacity 1.0');
  assert.equal(torsoMat.transparent, false, 'stealth must restore original transparent flag');
  assert.ok(torsoMat.version > versionDuringStealth, 'exiting stealth must set needsUpdate=true when flipping transparent true->false');
  assert.equal(torsoMat.depthWrite, true, 'stealth must restore original depthWrite flag');
  assert.equal(bodyRoot.position.y, 0, 'levitate must restore bodyRoot.position.y cleanly to 0');

  // Charm traitor halo on enemies respects clippingPlanes, ghostOpacity, expiration cleanup, and removeDynamic cleanup.
  const enemyG = new THREE.Group();
  enemyG.userData = { isEnemy: true, bodyRoot: new THREE.Group(), windupRing: { visible: false, scale: { setScalar() {} } } };
  scene.scene.add(enemyG);
  const entry = { g: enemyG, e: { id: 'en-1', kind: 'rusher', hp: 20, charmUntil: 10 }, ghostOpacity: 0.32 };
  scene.dynamic.set('en-1', entry);
  scene.animateEntity(entry, 1.0, 0.05);
  const halo = enemyG.getObjectByName('charmTraitorHalo');
  assert.ok(halo, 'charmTraitorHalo must attach when e.charmUntil > simTime');
  assert.equal(halo.material.map, charmTex);
  assert.equal(halo.material.depthWrite, false);
  assert.deepEqual(halo.material.clippingPlanes, [clipPlane]);
  assert.ok(Math.abs(halo.material.opacity - 0.9 * 0.32) < 1e-6, 'charm halo must respect ghostOpacity');
  const ownMatDispose = t.mock.method(halo.material, 'dispose');

  // Rotating over time.
  scene.animateEntity(entry, 1.5, 0.05);
  assert.notEqual(halo.rotation.z, 0, 'charm halo must rotate');

  // Expiring charm detaches and disposes halo material cleanly (including any ghostMaterials).
  const fakeGhostMat = new THREE.MeshBasicMaterial({ transparent: true, opacity: 0.32 });
  const ghostMatDispose = t.mock.method(fakeGhostMat, 'dispose');
  halo.userData.sharedMaterial = halo.material;
  halo.userData.ghostMaterials = fakeGhostMat;
  halo.userData.ghostFaded = true;
  entry.e.charmUntil = 1;
  scene.animateEntity(entry, 2.0, 0.05);
  assert.equal(enemyG.getObjectByName('charmTraitorHalo'), undefined, 'expired charm must remove halo');
  assert.equal(ghostMatDispose.mock.callCount(), 1, 'ghost material must be disposed on charm expire');
  assert.equal(ownMatDispose.mock.callCount(), 1, 'own charm halo material must be disposed on charm expire');

  // Also verify removeDynamic cleans up active charm halo (via e.charmed flag).
  const enemyG2 = new THREE.Group();
  enemyG2.userData = { isEnemy: true, bodyRoot: new THREE.Group(), windupRing: { visible: false, scale: { setScalar() {} } } };
  scene.scene.add(enemyG2);
  const entry2 = { g: enemyG2, e: { id: 'en-2', kind: 'elite', elite: true, hp: 40, charmed: true }, ghostOpacity: null };
  scene.dynamic.set('en-2', entry2);
  scene.animateEntity(entry2, 0.5, 0.05);
  const halo2 = enemyG2.getObjectByName('charmTraitorHalo');
  assert.ok(halo2 && halo2.userData.baseY > 1.5, 'elite enemy charm halo positioned higher');
  const halo2Dispose = t.mock.method(halo2.material, 'dispose');
  scene.removeDynamic(entry2);
  assert.equal(halo2Dispose.mock.callCount(), 1, 'removeDynamic must dispose active charm halo material');

  // Dispose disposes all multi-layer chrono and repel aura geometries/materials cleanly (deduplicating shared ribbonGeo).
  const chronoDialGeoSpy = t.mock.method(dial.geometry, 'dispose');
  const chronoGearsMatSpy = t.mock.method(gears.material, 'dispose');
  const chronoMinMatSpy = t.mock.method(handMin.material, 'dispose');
  const repelRingGeoSpy = t.mock.method(repelRing.geometry, 'dispose');
  const repelVortexMatSpy = t.mock.method(repelVortex.material, 'dispose');
  const ribbonGeoSpy = t.mock.method(ribbons[0].geometry, 'dispose');
  const ribbon0MatSpy = t.mock.method(ribbons[0].material, 'dispose');
  const ribbon2MatSpy = t.mock.method(ribbons[2].material, 'dispose');
  Object.getPrototypeOf(mod.LayerScene.prototype).dispose = () => {};
  scene.dispose();
  assert.equal(chronoDialGeoSpy.mock.callCount(), 1);
  assert.equal(chronoGearsMatSpy.mock.callCount(), 1);
  assert.equal(chronoMinMatSpy.mock.callCount(), 1);
  assert.equal(repelRingGeoSpy.mock.callCount(), 1);
  assert.equal(repelVortexMatSpy.mock.callCount(), 1);
  assert.equal(ribbonGeoSpy.mock.callCount(), 1, 'shared ribbon geometry must be disposed once');
  assert.equal(ribbon0MatSpy.mock.callCount(), 1);
  assert.equal(ribbon2MatSpy.mock.callCount(), 1);
});
