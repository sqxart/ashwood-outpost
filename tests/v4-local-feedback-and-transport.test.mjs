import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setImmediate as settle } from 'node:timers/promises';
import * as THREE from 'three';
import { createAudioSystem } from '../public/audio.mjs';
import { createConnection, post } from '../public/connection.mjs';
import { createEffectsView } from '../public/layer-effects.mjs';
import { mountV4Client, predictMeleeHits } from '../public/v4-client-boot.mjs';
import { MovementPrediction } from '../src/movement.mjs';
import { Element } from './helpers/dom-element.mjs';
import { startTestServer, stopTestChild } from './verify-process.mjs';

test('真实 API 按 UTF-8 字节封包，攻击和冲刺经 HTTP 增量直接更新连接', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'ashwood-feedback-'));
  let child;
  t.after(async () => {
    if (child) await stopTestChild(child);
    rmSync(directory, { recursive: true, force: true });
  });
  const started = await startTestServer(directory, { ASHWOOD_START_TIER: '4' });
  child = started.child;
  const nativeFetch = globalThis.fetch;
  const actions = new Map();
  t.mock.method(globalThis, 'fetch', async (path, options) => {
    const response = await nativeFetch(started.base + path, options);
    const bytes = Buffer.from(await response.clone().arrayBuffer());
    assert.equal(response.headers.get('content-length'), String(bytes.byteLength), path);
    assert.equal(response.headers.get('transfer-encoding'), null, path);
    if (['/api/attack', '/api/dash'].includes(path)) {
      actions.set(path, { body: JSON.parse(bytes), headers: options.headers });
    }
    return response;
  });
  for (const path of ['/api/health', '/api/model-stats', '/api/state', '/api/review']) {
    const response = await fetch(path);
    assert.equal(response.status, 200, path);
    assert.match(response.headers.get('content-type'), /^application\/json/);
    assert.ok(await response.json());
  }
  const markdown = await fetch('/api/review?format=md');
  assert.match(markdown.headers.get('content-type'), /^text\/markdown/);
  assert.ok(await markdown.text());
  const badFormat = await fetch('/api/review?format=invalid');
  assert.equal(badFormat.status, 400);
  assert.match((await badFormat.json()).error, /检视导出格式/);
  await post('enter', { id: 'T1' });

  const prediction = new MovementPrediction('feedback-http');
  const received = [];
  const connection = createConnection({
    getInput: () => ({ movement: prediction.packet() }), inWorld: () => true, status() {},
    receive(snapshot) { received.push(snapshot); prediction.reconcile(snapshot); },
  });
  t.after(() => connection.close());
  await connection.poll();
  assert.equal(received.length, 1);
  const { x, y } = prediction.position;
  prediction.beginInput();
  const attack = await post('attack', { x: x + 2, y, movement: prediction.packet() });
  assert.equal(received.length, 2);
  assert.equal(attack.inputAccepted, true);
  assert.equal(received[1].movement.actionAck, 1);
  assert.ok(received[1].combat.effects.some(effect => effect.kind === 'slash'));
  assert.equal(attack._snapshot, undefined);

  const charges = received[1].world.dashCharges;
  prediction.advance({ dash: { dx: 1, dy: 0 } }, 1 / 60);
  const dash = await post('dash', { movement: prediction.packet() });
  assert.equal(received.length, 3);
  assert.equal(dash.inputAccepted, true);
  assert.equal(received[2].movement.ack, dash.movement.ack);
  assert.equal(received[2].movement.actionAck, 1);
  assert.equal(received[2].world.dashCharges, charges - 1);
  assert.equal(dash._snapshot, undefined);

  for (const { body, headers } of actions.values()) {
    assert.equal(headers['X-Ashwood-Inline-Snapshot'], '1');
    assert.equal(String(body._snapshot._base), headers['X-Ashwood-Base']);
    assert.ok(body._snapshot._delta);
  }
  assert.equal(actions.size, 2);
});

test('本地冲刺、命中和交互立即发射特效，延迟回声保留伤害和真实状态', t => {
  let seconds = 10;
  const enemy = { id: 'enemy', x: 2, y: 1, z: 0, hp: 40 };
  const group = new THREE.Group();
  const host = {
    ...createEffectsView({ THREE }), scene: new THREE.Scene(),
    combatAnimationTime: () => seconds, initLayerResources() {},
    dynamic: new Map([[enemy.id, { e: enemy, g: group }]]),
  };
  const world = { x: 1, y: 1, z: 0 };
  const update = (effects = []) => host.updateSpellEffects({ time: seconds, world, combat: { effects } });
  update();
  const engine = host.__vfxEngine;
  t.after(() => engine.dispose());
  const ring = t.mock.method(engine.rings, 'spawn');
  const burst = t.mock.method(engine.particles, 'emitBurst');
  const flash = t.mock.method(engine.entities, 'triggerHit');
  const number = t.mock.method(engine.floatingNumbers, 'spawn');
  const shake = t.mock.method(engine.entities, 'addCameraShake');
  const dash = (id, x = world.x) => ({ id, kind: 'dash', x, y: world.y });

  host.triggerLocalDash({ ...world, dx: 1, dy: 0, perfectDodge: true });
  assert.equal(engine.rings.activeCount, 1);
  host.animateSpellEffects(seconds, 1 / 60);
  assert.equal(engine.particles.activeCount, 10);
  assert.equal(ring.mock.calls[0].arguments[0].endRadius, 1.75);
  assert.equal(burst.mock.calls[0].arguments[0].dirX, -1);
  seconds = 11.2;
  update([dash('same-origin')]);
  assert.equal(ring.mock.callCount(), 1);
  assert.equal(burst.mock.callCount(), 1);

  host.triggerLocalDash(world);
  update([dash('different-origin', 4)]);
  assert.equal(ring.mock.callCount(), 3);
  seconds = 12.81;
  update([dash('outside-window')]);
  assert.equal(ring.mock.callCount(), 4);
  assert.equal(burst.mock.callCount(), 4);

  host.triggerLocalHit({ targetId: enemy.id, x: enemy.x, y: enemy.y, element: 'fire', armored: true, dirX: 1 });
  assert.deepEqual(flash.mock.calls[0].arguments, [enemy.id, group, 1, 0]);
  assert.equal(ring.mock.callCount(), 5);
  assert.equal(burst.mock.calls.at(-1).arguments[0].element, 'neutral');
  assert.equal(engine.floatingNumbers.activeNumberCount, 0);
  seconds += 1.2;
  const hit = { id: 'confirmed', kind: 'hit', x: enemy.x, y: enemy.y, amount: 18, crit: true, wardBroken: true };
  Object.assign(enemy, { hp: 22, lastHitAt: seconds });
  update([hit]);
  assert.equal(engine.floatingNumbers.activeNumberCount, 1);
  assert.equal(number.mock.calls[0].arguments[0].amount, 18);
  assert.equal(number.mock.calls[0].arguments[0].tag, 'BREAK');
  assert.equal(shake.mock.callCount(), 1);
  assert.equal(flash.mock.callCount(), 1);
  assert.equal(ring.mock.callCount(), 5);
  assert.equal(burst.mock.callCount(), 5);
  update([{ ...hit, id: 'remote-hit', x: 12, wardBroken: false }]);
  assert.equal(number.mock.calls[1].arguments[0].tag, 'CRIT');
  assert.equal(ring.mock.callCount(), 6);
  assert.equal(burst.mock.callCount(), 6);
  assert.equal(shake.mock.callCount(), 1);

  host.triggerLocalInteract({ x: 3, y: 1, z: 2, kind: 'trial-stele', element: 'space' });
  assert.equal(ring.mock.callCount(), 7);
  assert.equal(burst.mock.callCount(), 7);
  assert.equal(ring.mock.calls.at(-1).arguments[0].z, 2.14);

  host.triggerLocalDash(world);
  host.triggerLocalHit({ targetId: enemy.id, x: enemy.x, y: enemy.y });
  host.clearSpellEffectsState();
  assert.equal(engine.rings.activeCount, 0);
  update([dash('next-world'), { ...hit, id: 'next-world-hit' }]);
  assert.equal(engine.rings.activeCount, 2);
});

test('近战预测覆盖扇面、落点圆和长方盒，并过滤死物、跨层和墙体遮挡', () => {
  const same = { id: 'same', x: 1, y: 0, z: 0, hp: 10 };
  const high = { ...same, id: 'high', z: 4 };
  const behind = { ...same, id: 'behind', x: 2 };
  const dead = { ...same, id: 'dead', hp: 0 };
  const offAxis = { ...same, id: 'off-axis', y: 0.7 };
  const crate = { ...same, id: 'crate', kind: 'crate', x: 0.7 };
  const snapshot = {
    combat: { enemies: [same, high, behind, dead, offAxis] },
    entities: [crate, { ...crate, id: 'beacon', kind: 'beacon' }],
    space: { structures: [{ walls: [{ rect: [1.4, -0.5, 1.6, 0.5], z1: 0, z2: 2 }] }] },
  };
  const slash = { x: 0, y: 0, z: 0, angle: 0, radius: 3, arc: 100 };
  assert.deepEqual(predictMeleeHits(snapshot, slash), [same, offAxis, crate]);
  assert.deepEqual(predictMeleeHits({ ...snapshot, space: null }, slash), [same, behind, offAxis, crate]);
  assert.deepEqual(predictMeleeHits(snapshot, { ...slash, length: 3, halfWidth: 0.4 }), [same, crate]);
  assert.deepEqual(predictMeleeHits(snapshot, { ...slash, impactX: 1, impactY: 0.7, impactRadius: 0.2 }), [offAxis]);
});

test('Space、左键和 F 在当前事件中反馈，第二段冲刺扣完充能后第三段被拦截', async t => {
  let now = 1000;
  t.mock.method(performance, 'now', () => now);
  const body = new Element('body');
  const playArea = new Element('main', body, 'playArea');
  const canvas = new Element('canvas', playArea, 'worldCanvas');
  const hud = new Element('div', playArea, 'worldHud');
  const activate = new Element('button', hud, 'activateButton');
  const listeners = new Map(), canvasListeners = new Map();
  canvas.addEventListener = (name, handler) => canvasListeners.set(name, handler);
  canvas.removeEventListener = name => canvasListeners.delete(name);
  canvas.readMovementAxes = () => ({ x: 0, y: -1 });
  const doc = {
    createElement: tag => new Element(tag), createElementNS: (_ns, tag) => new Element(tag),
    getElementById: id => body.querySelector('#' + id), querySelector: selector => body.querySelector(selector),
    addEventListener: (name, handler) => listeners.set(name, handler), removeEventListener: name => listeners.delete(name),
  };
  const w = { id: 'w', x: 6, y: 4, z: 0, dashCharges: 2, dashUntil: 0 };
  const enemy = { id: 'enemy', x: 7, y: 4, z: 0, hp: 12, ward: 'magic' };
  const stele = { id: 'stele', kind: 'trial-stele', x: 6, y: 5, z: 0 };
  const snap = { location: 'world', time: 1, world: w, combat: { player: { weapon: 'balanced' }, enemies: [enemy], props: [stele] } };
  const dash = [], hit = [], interact = [], sounds = [];
  const aim = () => ({ x: 8, y: 4, z: 0 });
  const scene = {
    canvas, activeView: 'world', ground: aim, meleeAim: aim,
    triggerLocalDash: spec => dash.push(spec), triggerLocalHit: spec => hit.push(spec), triggerLocalInteract: spec => interact.push(spec),
  };
  const client = mountV4Client({
    doc, scene, getState: () => snap,
    audio: {
      init() {}, syncState() {}, syncEvents() {}, playUiTone() {}, dispose() {},
      isMuted: () => false, getVolume: () => 0.55,
      playLocalDash: () => sounds.push(['dash']), playLocalHit: armored => sounds.push(['hit', armored]),
      playLocalInteract: kind => sounds.push(['interact', kind]),
    },
  });
  const key = (code, overrides = {}) => listeners.get('keydown')({ code, ...overrides });

  key('Space');
  assert.deepEqual(dash, [{ x: 6, y: 4, z: 0, dx: 0, dy: -1 }]);
  assert.deepEqual(sounds, [['dash']]);
  now += 200;
  snap.time += 0.2;
  // 第二段模拟旧入口先就地推进移动并扣完最后一格充能。
  Object.assign(w, { dashUntil: snap.time + 0.18, dashCharges: 0 });
  key('Space');
  assert.equal(dash.length, 2);
  key('Space');
  now += 200;
  snap.time += 0.2;
  key('Space');
  assert.equal(dash.length, 2);
  assert.deepEqual(sounds, [['dash'], ['dash']]);

  scene.heroSlashAnim = { isLocal: true, spec: { ...w, angle: 0, radius: 2.75, arc: 105, combo: 1 } };
  canvasListeners.get('pointerdown')({ button: 0, clientX: 40, clientY: 60 });
  assert.equal(hit[0].targetId, enemy.id);
  assert.equal(hit[0].armored, true);
  assert.deepEqual(sounds.at(-1), ['hit', true]);
  now += 350;
  scene.render(now);
  assert.equal(hit.length, 2);

  key('KeyF', { target: { tagName: 'INPUT' } });
  assert.equal(interact.length, 0);
  key('KeyF');
  assert.deepEqual(interact, [{ x: stele.x, y: stele.y, z: 0, kind: stele.kind, element: 'space' }]);
  assert.deepEqual(sounds.at(-1), ['interact', stele.kind]);
  key('KeyF', { repeat: true });
  listeners.get('click')({ target: activate });
  assert.equal(interact.length, 1);
  now += 180;
  snap.nearby = { id: 'known', kind: 'beacon', x: 5.5, y: 4, z: 0 };
  listeners.get('click')({ target: new Element('kbd', activate) });
  assert.deepEqual(interact.at(-1), { x: 5.5, y: 4, z: 0, kind: 'beacon', element: 'glimmer' });
  assert.deepEqual(sounds.at(-1), ['interact', 'beacon']);
  await settle();
  client.dispose();
  assert.equal(listeners.has('click'), false);
  assert.equal(listeners.has('keydown'), false);
  assert.equal(canvasListeners.has('pointerdown'), false);
});

test('本地冲刺只合成短音，近战和交互选对应音轨，迟到石碑确认不双响', async t => {
  let now = 2000;
  t.mock.method(performance, 'now', () => now);
  const buffers = [], paths = [];
  const context = {
    get currentTime() { return now / 1000; }, state: 'running', sampleRate: 32000, destination: {},
    createGain: () => ({ gain: { value: 0 }, connect() {}, disconnect() {} }),
    createBuffer: (_channels, length) => ({ length, getChannelData: () => new Float32Array(length) }),
    createBufferSource: () => ({ connect() {}, disconnect() {}, start() { buffers.push(this.buffer); }, stop() {} }),
    decodeAudioData: async data => data,
  };
  const audio = createAudioSystem({ createContext: () => context, fetchImpl: async path => {
    paths.push(path);
    return path.endsWith('audio-manifest.json') ? Response.json({}) : new Response(new Uint8Array([1]));
  } });
  t.after(() => audio.dispose());
  audio.playLocalDash();
  assert.equal(buffers.length, 0);
  await audio.unlock();
  audio.playLocalDash();
  assert.equal(buffers[0].length, 2880);
  assert.equal(paths.some(path => path.includes('dash')), false);
  const stele = { id: 's', kind: 'trial-stele' };
  const snapshot = { location: 'world', time: 1, world: { id: 'w' }, combat: { props: [stele] } };
  audio.syncEvents(snapshot);
  audio.playLocalHit();
  audio.playLocalHit(true);
  audio.playLocalInteract();
  audio.playLocalInteract(stele.kind);
  assert.equal(buffers.length, 5, '冷加载时本地反馈须在输入事件中播放');
  await settle();
  assert.deepEqual(paths.filter(path => path.includes('/sfx/')).map(path => path.split('/').at(-1).split('.')[0]),
    ['sfx-hit-light', 'sfx-hit-armor', 'sfx-ui-confirm', 'sfx-stele-chime']);
  assert.equal(buffers.length, 5);
  now += 1200;
  audio.syncEvents({ ...snapshot, time: 2, combat: { props: [{ ...stele, highlightHint: true }] } });
  await settle();
  assert.equal(buffers.length, 5);
  audio.playLocalHit();
  assert.equal(buffers[5].byteLength, 1, '已缓存的采样须在输入事件中播放');
  audio.setMuted(true);
  audio.playLocalDash();
  audio.playLocalHit();
  audio.playLocalInteract(stele.kind);
  assert.equal(buffers.length, 6);
});
