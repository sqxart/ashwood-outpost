import assert from 'node:assert/strict';
import test from 'node:test';
import * as THREE from '../public/vendor/three/three.module.js';
import { createInput } from '../public/input.mjs';
import { createPickingView } from '../public/layer-picking.mjs';

function platformView({ blocked = false } = {}) {
  const world = { x: 12, y: 9, z: 4, surfaceId: 'platform' };
  const camera = new THREE.OrthographicCamera(-8, 8, 5, -5, .1, 100);
  camera.position.set(12, 33, 33);
  camera.lookAt(12, 4, 9);
  camera.updateMatrixWorld();
  const rect = { left: 40, top: 20, width: 640, height: 400 };
  return {
    ...createPickingView({
      THREE, eye: p => p, supportNear: () => blocked ? { id: 'terrain', height: 0 } : null,
      trace: () => blocked ? { kind: 'wall', x: 14, y: 9, z: 2 } : null,
    }),
    state: { world }, canvas: new EventTarget(), canvasRect: rect, camera,
    ray: new THREE.Raycaster(), plane: new THREE.Plane(new THREE.Vector3(0, 1, 0)),
    dynamic: new Map(), surfaceMeshes: [],
    project(x, y, z) {
      const ndc = new THREE.Vector3(x, z, y).project(camera);
      return { x: (ndc.x + 1) * rect.width / 2, y: (1 - ndc.y) * rect.height / 2 };
    },
  };
}

test('楼板外与墙后指针仅在近战时投到脚下高度，拾取缓存隔离', t => {
  t.mock.method(performance, 'now', () => 100);
  for (const blocked of [false, true]) {
    const scene = platformView({ blocked });
    const screen = scene.project(16, 7, 4);
    const xy = [screen.x + scene.canvasRect.left, screen.y + scene.canvasRect.top];
    assert.equal(scene.ground(...xy), null);
    scene.canvas.meleeIntent = true;
    const target = scene.ground(...xy);
    assert.ok(Math.abs(target.x - 16) < 1e-8 && Math.abs(target.y - 7) < 1e-8);
    assert.equal(target.z, 4);
    assert.equal(target.surfaceId, 'platform');
    assert.equal(target.aimOnly, true);
    assert.ok(!('id' in target) && !('targetId' in target));
    delete scene.canvas.meleeIntent;
    assert.equal(scene.meleeAim(...xy), target);
    assert.equal(scene.ground(...xy), null);
    assert.equal(scene.blockedAim?.reason, blocked ? '墙体' : undefined);
  }
});

test('射线平行于脚下平面时，按指针相对角色的屏幕方向挥剑', () => {
  const scene = platformView();
  scene.camera.position.set(12, 6, 33);
  scene.camera.lookAt(12, 6, 9);
  scene.camera.updateMatrixWorld();
  const feet = scene.project(12, 9, 4);
  const target = scene.meleeAim(scene.canvasRect.left + feet.x - 30, scene.canvasRect.top + feet.y + 40);
  assert.ok(Math.abs(target.x - 11.4) < 1e-8 && Math.abs(target.y - 9.8) < 1e-8);
  assert.equal(target.aimOnly, true);
});

test('左键单击和按住在平台外沿同一方向挥剑，松手后恢复普通拾取', t => {
  const scene = platformView(), { canvas, state: { world } } = scene;
  const win = new EventTarget();
  for (const [key, value] of Object.entries({ document: new EventTarget(), window: win })) {
    const descriptor = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
    t.after(() => descriptor ? Object.defineProperty(globalThis, key, descriptor) : delete globalThis[key]);
  }
  let click;
  canvas.focus = () => {};
  const input = createInput({
    canvas, view: () => ({ inWorld: true }), changed() {},
    action: (name, point) => { if (name === 'attack') click = scene.ground(point.x, point.y); },
  });
  const screen = scene.project(16, 7, world.z);
  const clientX = screen.x + scene.canvasRect.left, clientY = screen.y + scene.canvasRect.top;
  canvas.dispatchEvent(Object.assign(new Event('pointerdown'), { button: 0, clientX, clientY }));
  assert.equal(click.aimOnly, true);
  assert.equal(scene.ground(clientX, clientY), null);
  const packet = () => input.packet(world, scene, { packet: () => ({}) });
  const held = packet();
  assert.equal(held.attack, true);
  assert.equal(held.attackHold, true);
  assert.ok(Math.abs(held.aimX - 4) < 1e-8 && Math.abs(held.aimY + 2) < 1e-8);
  assert.deepEqual([held.targetX, held.targetY, held.targetZ, held.surfaceId], [click.x, click.y, world.z, world.surfaceId]);
  assert.ok(!('targetId' in held));
  win.dispatchEvent(new Event('pointerup'));
  const released = packet();
  assert.equal(released.attack, false);
  assert.equal(released.attackHold, false);
  assert.ok(!('aimX' in released) && !('targetX' in released));
});
