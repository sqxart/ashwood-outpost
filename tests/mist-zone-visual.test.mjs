import assert from 'node:assert/strict';
import test from 'node:test';
import * as THREE from '../public/vendor/three/three.module.js';
import { woodlandMist } from '../public/woodland-mist.mjs';
import { createVisibilityView } from '../public/layer-visibility.mjs';

function makeHost(softwareRenderer) {
  const clip = new THREE.Plane(new THREE.Vector3(0, -1, 0), 10.5);
  const structureGroup = new THREE.Group();
  const mistMeshes = [];
  const scene = new THREE.Scene();
  scene.add(structureGroup);
  const view = createVisibilityView({
    THREE,
    visible: () => true,
    floorOf: z => (z <= -2 ? -4 : z <= 1 ? 0 : 4),
    floorMeta: () => ({ color: 0x8d9a80 }),
    wallFloor: () => 0,
    CLIP_ABOVE: 3.3,
  });
  return Object.assign(
    {
      softwareRenderer,
      clip,
      clipValue: 10.5,
      viewLevel: 0,
      info: { level: 0, underground: false, covered: false, nearStructure: false },
      scene,
      structureGroup,
      mistMeshes,
      geo: {
        mistPlane: new THREE.PlaneGeometry(1, 1),
        unitRing: new THREE.RingGeometry(0.91, 1, 48),
      },
      initLayerResources() {},
      chunks: new Map(),
      surfaceMeshes: [],
      wallMeshes: [],
      decorGroups: [],
      dynamic: new Map(),
      soundRipples: new Map(),
      openBasinObjects: new WeakSet(),
      skyColor: new THREE.Color(0xcbd2c1),
      caveColor: new THREE.Color(0x1d2725),
      state: { time: 0, world: { x: 16, y: 20, z: 0 }, combat: { vision: { inMist: false, radius: 18 } } },
    },
    view
  );
}

function makeMockCanvasEnv() {
  let created = 0;
  const canvases = [];
  const doc = {
    createElement(tag) {
      assert.equal(tag, 'canvas');
      created++;
      const canvas = {
        width: 0,
        height: 0,
        lastImageData: null,
        getContext(type) {
          assert.equal(type, '2d');
          return {
            createImageData(w, h) {
              return { width: w, height: h, data: new Uint8ClampedArray(w * h * 4) };
            },
            putImageData(img) {
              canvas.lastImageData = img;
            },
            createRadialGradient() {
              return { addColorStop() {} };
            },
            beginPath() {},
            arc() {},
            fill() {},
            fillStyle: null,
          };
        },
      };
      canvases.push(canvas);
      return canvas;
    },
  };
  return { doc, getCreated: () => created, canvases };
}

test('woodlandMist uses organic compact elliptical / room-wide rounded SDF and iridescent corrosive palette', () => {
  const clip = new THREE.Plane(new THREE.Vector3(0, -1, 0), 10.5);
  const compact = woodlandMist(THREE, { corrosive: true }, 3, 3, clip, 0);
  const room = woodlandMist(THREE, { corrosive: true }, 14, 12, clip, 1);
  const calm = woodlandMist(THREE, { corrosive: false }, 4, 4, clip, 0);

  for (const mat of [compact, room, calm]) {
    assert.equal(mat.clipping, true);
    assert.deepEqual(mat.clippingPlanes, [clip]);
    assert.equal(mat.transparent, true);
    assert.equal(mat.depthWrite, false);
    assert.equal(mat.side, THREE.DoubleSide);
    assert.doesNotMatch(mat.fragmentShader, /min\(edges\.x,\s*edges\.y\)/);
    assert.match(mat.fragmentShader, /#include <clipping_planes_fragment>/);
    assert.match(mat.fragmentShader, /#include <tonemapping_fragment>/);
    assert.match(mat.fragmentShader, /#include <colorspace_fragment>/);
    assert.match(mat.fragmentShader, /uCompact>\.5/);
    assert.match(mat.fragmentShader, /edgeBand/);
    assert.match(mat.fragmentShader, /motes/);
  }
  assert.equal(compact.uniforms.uCompact.value, 1);
  assert.equal(compact.uniforms.uDanger.value, 1);
  assert.equal(compact.uniforms.uLayer.value, 0);
  assert.equal(room.uniforms.uCompact.value, 0);
  assert.equal(room.uniforms.uDanger.value, 1);
  assert.equal(room.uniforms.uLayer.value, 1);
  assert.equal(calm.uniforms.uCompact.value, 1);
  assert.equal(calm.uniforms.uDanger.value, 0);
  // Corrosive base tone should be deep plum-indigo rather than pale lavender.
  const hsl = {};
  compact.uniforms.uTone.value.getHSL(hsl);
  assert.ok(hsl.l < 0.45, `expected deep plum-indigo lightness < 0.45, got ${hsl.l}`);

  compact.dispose();
  room.dispose();
  calm.dispose();
});

test('buildMistZone is Node-safe without document under softwareRenderer and adds ring + 3 vents for compact corrosive pools', t => {
  const prevDoc = Object.getOwnPropertyDescriptor(globalThis, 'document');
  delete globalThis.document;
  t.after(() => {
    if (prevDoc) Object.defineProperty(globalThis, 'document', prevDoc);
    else delete globalThis.document;
  });

  const host = makeHost(true);
  host.buildMistZone({ id: 'mist', label: '蚀雾测试圈', rect: [27.5, 18.5, 30.5, 21.5], z: 0, corrosive: true });
  host.buildMistZone({ id: 'calm', label: '轻雾', rect: [0, 0, 3, 3], z: 0, corrosive: false });
  host.buildMistZone({ id: 'room', label: '深渊雾涡', rect: [9, 5, 23, 17], z: -4, corrosive: true });

  const compactGroup = host.mistMeshes[0];
  const calmGroup = host.mistMeshes[1];
  const roomGroup = host.mistMeshes[2];

  const compactSheets = compactGroup.children.filter(c => c.name.startsWith('mistSheet-'));
  const compactRing = compactGroup.getObjectByName('mistSporeRing');
  const compactVents = compactGroup.children.filter(c => c.name === 'mistSporeVent');
  assert.equal(compactSheets.length, 2);
  assert.ok(compactRing);
  assert.equal(compactVents.length, 3);
  for (const obj of [...compactSheets, compactRing]) {
    assert.deepEqual(obj.material.clippingPlanes, [host.clip]);
    assert.equal(obj.material.depthWrite, false);
    assert.equal(obj.material.transparent, true);
  }
  compactGroup.traverse(node => {
    if (node.isMesh) assert.deepEqual(node.material.clippingPlanes, [host.clip]);
  });

  // Calm and room-wide mist zones should stay clean without compact spore vents or ring.
  assert.equal(calmGroup.getObjectByName('mistSporeRing'), undefined);
  assert.equal(calmGroup.children.filter(c => c.name === 'mistSporeVent').length, 0);
  assert.equal(roomGroup.getObjectByName('mistSporeRing'), undefined);
  assert.equal(roomGroup.children.filter(c => c.name === 'mistSporeVent').length, 0);
});

test('buildMistZone hardware path uses woodlandMist shaders, reuses vent geometries, and disposes uniquely with zero leaks', t => {
  const host = makeHost(false);
  host.buildMistZone({ id: 'mist-a', rect: [27.5, 18.5, 30.5, 21.5], z: 0, corrosive: true });
  host.buildMistZone({ id: 'mist-b', rect: [4, 4, 8, 8], z: 0, corrosive: true });

  const a = host.mistMeshes[0];
  const b = host.mistMeshes[1];
  assert.equal(a.userData.mistMaterials.length, 2);
  assert.equal(a.userData.mistMaterial, a.userData.mistMaterials[0]);
  assert.equal(a.children.filter(c => c.name === 'mistSporeVent').length, 3);
  assert.equal(b.children.filter(c => c.name === 'mistSporeVent').length, 3);

  // Vents reuse shared low-poly geometries across zones.
  const ventsA = a.children.filter(c => c.name === 'mistSporeVent');
  const ventsB = b.children.filter(c => c.name === 'mistSporeVent');
  for (let i = 0; i < 3; i++) {
    assert.equal(ventsA[0].children[i].geometry, ventsA[1].children[i].geometry);
    assert.equal(ventsA[0].children[i].geometry, ventsB[0].children[i].geometry);
  }

  // Every mesh inside mistMeshes owns a distinct disposable material (safe for clearStructure traversal).
  const seenMats = new Set();
  const disposals = [];
  for (const g of host.mistMeshes) {
    g.traverse(node => {
      if (!node.isMesh) return;
      assert.equal(seenMats.has(node.material), false, `shared material detected on ${node.name}`);
      seenMats.add(node.material);
      disposals.push(t.mock.method(node.material, 'dispose'));
    });
  }
  // Exact mirror of layer-building.mjs clearStructure()
  for (const mist of host.mistMeshes) {
    mist.traverse(node => {
      if (node.isMesh) node.material.dispose();
    });
  }
  assert.ok(seenMats.size >= 24);
  assert.ok(disposals.every(d => d.mock.callCount() === 1));
});

test('softwareRenderer caches procedural feathered radial-cloud CanvasTextures with transparent borders and zero per-zone realloc', t => {
  const prevDoc = Object.getOwnPropertyDescriptor(globalThis, 'document');
  const mock = makeMockCanvasEnv();
  Object.defineProperty(globalThis, 'document', { value: mock.doc, writable: true, configurable: true });
  t.after(() => {
    if (prevDoc) Object.defineProperty(globalThis, 'document', prevDoc);
    else delete globalThis.document;
  });

  const host = makeHost(true);
  host.buildMistZone({ id: 'pool-1', rect: [27.5, 18.5, 30.5, 21.5], z: 0, corrosive: true });
  const createdAfterFirst = mock.getCreated();
  // 2 mist sheets + 1 spore ring = 3 textures cached on first compact corrosive pool.
  assert.equal(createdAfterFirst, 3);

  host.buildMistZone({ id: 'pool-2', rect: [2, 2, 5, 5], z: 0, corrosive: true });
  assert.equal(mock.getCreated(), createdAfterFirst, 'second compact corrosive pool must reuse cached CanvasTextures');

  const sheet0 = host.mistMeshes[0].getObjectByName('mistSheet-0');
  const sheet1 = host.mistMeshes[0].getObjectByName('mistSheet-1');
  const ring = host.mistMeshes[0].getObjectByName('mistSporeRing');
  assert.ok(sheet0.material.map?.isTexture);
  assert.ok(sheet1.material.map?.isTexture);
  assert.ok(ring.material.map?.isTexture);
  assert.equal(sheet0.material.map, host.mistMeshes[1].getObjectByName('mistSheet-0').material.map);
  assert.equal(ring.material.map, host.mistMeshes[1].getObjectByName('mistSporeRing').material.map);

  // Verify the procedural radial-cloud texture has exact zero-alpha corners/borders and visible core.
  for (const canvas of mock.canvases) {
    const img = canvas.lastImageData;
    const w = img.width, h = img.height, d = img.data;
    const alphaAt = (x, y) => d[(y * w + x) * 4 + 3];
    assert.equal(alphaAt(0, 0), 0);
    assert.equal(alphaAt(w - 1, 0), 0);
    assert.equal(alphaAt(0, h - 1), 0);
    assert.equal(alphaAt(w - 1, h - 1), 0);
    assert.equal(alphaAt(w >> 1, 0), 0);
    assert.equal(alphaAt(0, h >> 1), 0);
  }
  const coreData = mock.canvases[0].lastImageData;
  const centerIdx = ((coreData.height >> 1) * coreData.width + (coreData.width >> 1)) * 4;
  assert.ok(coreData.data[centerIdx + 3] > 60, 'cloud center alpha must be visibly opaque');

  // Verify updateVision animates drift and vent pulse safely on software mist pools.
  host.state.time = 3.5;
  host.updateVision(0.016);
  assert.notEqual(sheet0.rotation.z, 0);
  assert.ok(host.mistMeshes[0].userData.mistVentGlows.every(m => m.opacity >= 0.45 && m.opacity <= 1));
});

test('applyFloorView hides mist pools, spore ring, and vents underground, above-layer, and when cleared', () => {
  const host = makeHost(false);
  host.buildMistZone({ id: 'east-mist', rect: [27.5, 18.5, 30.5, 21.5], z: 0, corrosive: true });
  host.buildMistZone({ id: 'b1-mist', rect: [9, 5, 23, 17], z: -4, corrosive: true });

  // Ground floor shows z=0 pool and hides basement mist.
  host.info = { level: 0, underground: false, covered: false, nearStructure: false };
  host.state.world = { x: 16, y: 20, z: 0 };
  host.clipValue = 10.5;
  host.applyFloorView(0.016);
  assert.equal(host.mistMeshes[0].visible, true);
  assert.equal(host.mistMeshes[1].visible, false);

  // Underground B1 hides z=0 mist (and its entire subtree of ring + vents) and shows z=-4 mist.
  host.info = { level: -4, underground: true, covered: true, nearStructure: true };
  host.state.world = { x: 16, y: 12, z: -4 };
  host.viewLevel = -4;
  host.clipValue = -0.7;
  host.applyFloorView(0.016);
  assert.equal(host.mistMeshes[0].visible, false);
  assert.equal(host.mistMeshes[1].visible, true);

  // Purified / cleared mist stays hidden even on same floor.
  host.info = { level: 0, underground: false, covered: false, nearStructure: false };
  host.state.world = { x: 16, y: 20, z: 0 };
  host.state.combat.vision.clearedMistIds = ['east-mist'];
  host.clipValue = 10.5;
  host.applyFloorView(0.016);
  assert.equal(host.mistMeshes[0].visible, false);
});
