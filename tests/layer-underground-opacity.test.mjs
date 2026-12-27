import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import * as THREE from '../public/vendor/three/three.module.js';
import { createVisibilityView, isHiddenUndergroundSurface } from '../public/layer-visibility.mjs';
import { structuresFor } from '../src/generator.mjs';
import { visible } from '../src/space.mjs';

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

test('isHiddenUndergroundSurface hides outdoor z>=0 props and keeps B1/basin/stair rules intact', () => {
  const p = { x: 0, y: 0, z: -4 };
  const cave = { level: -4, underground: true, stair: null };
  const stairToSurface = { level: -4, underground: true, stair: { from: -4, to: 0 } };
  const openBasin = { level: -4, underground: false, stair: null };

  for (const kind of [
    'autumn-slipstream', 'leaf-wall', 'bounce-cap', 'dew-orb', 'amethyst-column',
    'gale-rift', 'mana-cluster', 'brood-sac', 'crate', 'barrel', 'plant-pad', 'wind-turbine', 'refract-prism',
  ]) {
    assert.equal(isHiddenUndergroundSurface({ kind, z: 0, surfaceId: 'terrain' }, p, cave), true, kind + ' cave terrain');
    assert.equal(isHiddenUndergroundSurface({ kind, z: 0, surfaceId: 'terrain' }, p, stairToSurface), true, kind + ' stair terrain');
    assert.equal(isHiddenUndergroundSurface({ kind, z: 0, ownerChunk: '0,0' }, p, cave), true, kind + ' chunk prop');
    assert.equal(isHiddenUndergroundSurface({ kind, z: 0, surfaceId: 'hall' }, p, cave), true, kind + ' cave indoor');
    assert.equal(isHiddenUndergroundSurface({ kind, z: 0, surfaceId: 'hall' }, p, stairToSurface), false, kind + ' stair indoor');
    assert.equal(isHiddenUndergroundSurface({ kind, z: -4, surfaceId: 'wing' }, p, cave), false, kind + ' same B1');
    assert.equal(isHiddenUndergroundSurface({ kind, z: 0, surfaceId: 'terrain' }, p, openBasin), false, kind + ' open basin');
  }
  // Companions remain available to be ghosted instead of popping away abruptly.
  assert.equal(isHiddenUndergroundSurface({ kind: 'companion', z: 0, surfaceId: 'terrain' }, p, cave), false);
});

test('syncEnemyGhost fades Line/Points/Sprite/ShaderMaterial/dewGroundHalo, hides actorContact, and ignores clipValue lag underground', t => {
  const view = createVisibilityView({ THREE });
  const g = new THREE.Group();
  const bodyRoot = new THREE.Group();
  bodyRoot.name = 'bodyRoot';
  g.add(bodyRoot);

  const boxGeo = new THREE.BoxGeometry();
  const lineGeo = new THREE.BufferGeometry().setFromPoints([new THREE.Vector3(), new THREE.Vector3(1, 0, 0)]);
  const ptsGeo = new THREE.BufferGeometry().setFromPoints([new THREE.Vector3(0, 1, 0)]);
  const origMeshMat = new THREE.MeshStandardMaterial({ color: 0xffaa44 });
  const origLineMat = new THREE.LineBasicMaterial({ color: 0xffcc60, opacity: 1 });
  const origLoopMat = new THREE.LineBasicMaterial({ color: 0xffa446, opacity: 0.9 });
  const origSegMat = new THREE.LineBasicMaterial({ color: 0xffffff, opacity: 0.8 });
  const origPtsMat = new THREE.PointsMaterial({ color: 0xffe088, opacity: 0.95 });
  const origSpriteMat = new THREE.SpriteMaterial({ color: 0xffffff, opacity: 1 });
  const origShaderMat = new THREE.ShaderMaterial({ transparent: true, uniforms: { uOpacity: { value: 0.85 } } });
  const origHaloMat = new THREE.MeshBasicMaterial({ color: 0x8af5e2, transparent: true, opacity: 0.28, depthWrite: false });
  const sharedContactMat = new THREE.MeshBasicMaterial({ color: 0x1a292b, transparent: true, opacity: 1, depthWrite: false });

  const mesh = new THREE.Mesh(boxGeo, origMeshMat);
  const line = new THREE.Line(lineGeo, origLineMat);
  const lineLoop = new THREE.LineLoop(lineGeo, origLoopMat);
  const lineSegs = new THREE.LineSegments(lineGeo, origSegMat);
  const points = new THREE.Points(ptsGeo, origPtsMat);
  const sprite = new THREE.Sprite(origSpriteMat);
  const shield = new THREE.Mesh(boxGeo, origShaderMat);
  const halo = new THREE.Mesh(boxGeo, origHaloMat);
  const contact = new THREE.Mesh(boxGeo, sharedContactMat);
  contact.name = 'actorContact';

  bodyRoot.add(mesh, line, lineLoop, lineSegs, points, sprite, shield);
  g.add(halo, contact);
  g.userData.dewGroundHalo = halo;

  t.after(() => {
    for (const geo of [boxGeo, lineGeo, ptsGeo]) geo.dispose();
    for (const mat of [origMeshMat, origLineMat, origLoopMat, origSegMat, origPtsMat, origSpriteMat, origShaderMat, origHaloMat, sharedContactMat]) mat.dispose();
  });

  const entry = { e: { id: 'eco-1', kind: 'autumn-slipstream', z: 0 }, g };
  // Simulate immediate underground entry while clipValue is still easing down from 3.3.
  const host = { clipValue: 3.3, info: { underground: true, level: -4 }, state: { world: { z: -4 } } };
  view.syncEnemyGhost.call(host, entry, host.state.world);

  assert.equal(entry.ghostOpacity, 0.25);
  assert.equal(contact.visible, false);
  assert.equal(sharedContactMat.opacity, 1);
  for (const obj of [mesh, line, lineLoop, lineSegs, points, sprite, shield]) {
    assert.equal(obj.userData.ghostFaded, true);
    assert.equal(obj.material.transparent, true);
    assert.equal(obj.material.depthWrite, false);
    assert.equal(obj.material.opacity, 0.25);
  }
  assert.equal(shield.material.uniforms.uOpacity.value, 0.25);
  assert.equal(origShaderMat.uniforms.uOpacity.value, 0.85);
  assert.equal(halo.userData.ghostFaded, true);
  assert.ok(Math.abs(halo.material.opacity - 0.1) < 1e-6);
  assert.equal(typeof g.userData.refreshGhost, 'function');

  // Simulate async GLB mount attaching a fresh mesh and line after ghosting started.
  const lateMesh = new THREE.Mesh(boxGeo, origMeshMat);
  const lateLine = new THREE.Line(lineGeo, origLineMat);
  bodyRoot.add(lateMesh, lateLine);
  g.userData.refreshGhost();
  assert.equal(lateMesh.userData.ghostFaded, true);
  assert.equal(lateMesh.material.opacity, 0.25);
  assert.equal(lateLine.userData.ghostFaded, true);
  assert.equal(lateLine.material.opacity, 0.25);

  // Restore on same floor.
  const clonedMats = [mesh, line, lineLoop, lineSegs, points, sprite, shield, halo, lateMesh, lateLine].map(o => o.material);
  const disposals = clonedMats.map(m => t.mock.method(m, 'dispose'));
  host.info = { underground: false, level: 0 };
  host.state.world = { z: 0 };
  view.syncEnemyGhost.call(host, entry, host.state.world);
  assert.equal(entry.ghostOpacity, null);
  assert.equal(contact.visible, true);
  assert.equal(g.userData.refreshGhost, undefined);
  assert.equal(mesh.material, origMeshMat);
  assert.equal(line.material, origLineMat);
  assert.equal(lineLoop.material, origLoopMat);
  assert.equal(lineSegs.material, origSegMat);
  assert.equal(points.material, origPtsMat);
  assert.equal(sprite.material, origSpriteMat);
  assert.equal(shield.material, origShaderMat);
  assert.equal(halo.material, origHaloMat);
  assert.ok(disposals.every(d => d.mock.callCount() === 1));
});

test('LayerScene hides surface ecology props leaking through ruin-aqueduct terrainHoles and scales dewGroundHalo/telegraph when ghosted', async t => {
  const { LayerScene, floorInfo } = await loadLayerScene();
  const scene = Object.create(LayerScene.prototype);
  const structures = structuresFor('greywood-21847', { version: 'greywood-layers-4', worldKind: 'persistent' });
  const space = { structures };
  const p = { id: 'hero', x: -76, y: -2, z: -4 };
  assert.equal(floorInfo(space, p).underground, true);
  // Sanity: raw ray visibility leaks straight through the unroofed B1 terrainHole.
  assert.equal(visible(space, p, { x: -76, y: -2, z: 0 }), true);

  const slipstream = { id: 'wind-1', kind: 'autumn-slipstream', x: -76, y: -2, z: 0, radius: 4.5, surfaceId: 'terrain' };
  const leafWall = { id: 'leaf-1', kind: 'leaf-wall', x: -75, y: -2, z: 0, hp: 12, maxHp: 12, surfaceId: 'terrain' };
  const caveLeaf = { id: 'leaf-b1', kind: 'leaf-wall', x: -74, y: -2, z: -4, hp: 12, maxHp: 12, surfaceId: 'ruin-aqueduct:canal:floor' };
  const dew = { id: 'dew-1', kind: 'dew-orb', x: -73, y: -2, z: 0, cooldownUntil: 0, surfaceId: 'ruin-aqueduct:hall:floor' };
  const state = {
    time: 10,
    world: p,
    space,
    entities: [slipstream, leafWall, caveLeaf, dew],
    combat: { mistEchoes: [{ id: 'echo-surf', x: -76, y: -2, z: 0, active: true }, { id: 'echo-b1', x: -76, y: -2, z: -4, active: true }] },
  };
  scene.buildEntity = e => {
    const g = new THREE.Group();
    const m = new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshBasicMaterial({ color: 0xffffff }));
    g.add(m);
    if (e.kind === 'dew-orb') {
      const halo = new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshBasicMaterial({ color: 0x8af5e2, transparent: true, opacity: 0.28, depthWrite: false }));
      g.add(halo);
      g.userData.dewGroundHalo = halo;
    }
    return g;
  };
  scene.update(state);
  assert.equal(scene.dynamic.get('wind-1').g.visible, false);
  assert.equal(scene.dynamic.get('leaf-1').g.visible, false);
  assert.equal(scene.dynamic.get('dew-1').g.visible, false);
  assert.equal(scene.dynamic.get('leaf-b1').g.visible, true);
  assert.equal(scene.dynamic.get('leaf-b1').ghostOpacity, null);
  assert.equal(scene.soundRipples.get('echo-surf').visible, false);
  assert.equal(scene.soundRipples.get('echo-b1').visible, true);

  // Returning to the surface restores baseVisible without needing a fresh snapshot.
  p.z = 0;
  scene.info = floorInfo(space, p);
  scene.applyFloorView(1);
  assert.equal(scene.dynamic.get('wind-1').g.visible, true);
  assert.equal(scene.dynamic.get('leaf-1').g.visible, true);
  assert.equal(scene.dynamic.get('dew-1').g.visible, true);

  // When a dew-orb is ghosted above clip plane, animateEntity scales halo opacity by ghostOpacity.
  const dewEntry = scene.dynamic.get('dew-1');
  dewEntry.e.z = 4;
  scene.clipValue = 2;
  scene.syncEnemyGhost(dewEntry, { z: 0 });
  assert.equal(dewEntry.ghostOpacity, 0.25);
  scene.animateEntity(dewEntry, 0, 0.016);
  assert.ok(dewEntry.g.userData.dewGroundHalo.material.opacity <= 0.1, `expected dimmed halo, got ${dewEntry.g.userData.dewGroundHalo.material.opacity}`);

  // Removal while ghosted disposes both sharedMaterial and ghostMaterials exactly once.
  const halo = dewEntry.g.userData.dewGroundHalo;
  const origDispose = t.mock.method(halo.userData.sharedMaterial, 'dispose');
  const ghostDispose = t.mock.method(halo.userData.ghostMaterials, 'dispose');
  scene.removeDynamic(dewEntry);
  assert.equal(origDispose.mock.callCount(), 1);
  assert.equal(ghostDispose.mock.callCount(), 1);

  // Telegraph opacity scales down when its enemy is ghosted.
  const ranger = { e: { id: 'r1', kind: 'ranger', x: 0, y: 0, z: 4, hp: 10, windup: 12, attackX: 1, attackY: 0 }, g: new THREE.Group(), ghostOpacity: 0.32 };
  ranger.g.visible = true;
  scene.createTelegraph(ranger);
  scene.syncTelegraph(ranger);
  const line = ranger.telegraphVisual.userData.line;
  assert.ok(Math.abs(line.material.opacity - 0.9 * 0.32) < 1e-6);
  ranger.ghostOpacity = null;
  scene.syncTelegraph(ranger);
  assert.ok(Math.abs(line.material.opacity - 0.9) < 1e-6);
  scene.removeTelegraph(ranger);
});

test('vfx-manager hides surface spellMeshes leaking through terrainHoles underground', async () => {
  const { createUpgradedEffectsView } = await import('../public/vfx/vfx-manager.mjs');
  const structures = structuresFor('greywood-21847', { version: 'greywood-layers-4', worldKind: 'persistent' });
  const space = { structures };
  const effects = createUpgradedEffectsView({
    THREE,
    ELEMENT_COLORS: { fire: 0xff8a36, wind: 0x79d9cf },
    trace: () => null, // simulate unblocked ray through terrainHole
    eye: e => ({ x: e.x, y: e.y, z: (e.z ?? 0) + 1.2 }),
  });
  const host = {
    scene: new THREE.Scene(),
    spellMeshes: new Map(),
    dynamic: new Map(),
    info: { level: -4, underground: true, stair: null },
  };
  effects.updateSpellEffects.call(host, {
    time: 5,
    world: { id: 'hero', x: -76, y: -2, z: -4 },
    space,
    combat: {
      effects: [
        { id: 'fx-surface', kind: 'field', element: 'wind', x: -76, y: -2, z: 0, radius: 3, until: 10 },
        { id: 'fx-cave', kind: 'field', element: 'fire', x: -76, y: -2, z: -4, radius: 2, until: 10 },
      ],
    },
  });
  assert.equal(host.spellMeshes.get('fx-surface').visible, false);
  assert.equal(host.spellMeshes.get('fx-cave').visible, true);

  // When on a stairwell opening connecting to surface, allow the ray-checked effect.
  host.info = { level: -4, underground: true, stair: { from: -4, to: 0 } };
  effects.updateSpellEffects.call(host, {
    time: 5,
    world: { id: 'hero', x: -76, y: -2, z: -4 },
    space,
    combat: {
      effects: [
        { id: 'fx-surface', kind: 'field', element: 'wind', x: -76, y: -2, z: 0, radius: 3, until: 10 },
      ],
    },
  });
  assert.equal(host.spellMeshes.get('fx-surface').visible, true);
  effects.clearSpellEffectsState.call(host);
});
