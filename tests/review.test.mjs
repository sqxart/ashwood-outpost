import assert from 'node:assert/strict';
import test from 'node:test';
import { buildReplayFramesFromTrial, createDemoBundle, initializeReview, replayElement } from '../public/review.mjs';

test('回放优先还原帧元素，旧档案按候选元数据和字面量取色', () => {
  assert.equal(replayElement({ element: 'wind', fusionElements: ['ice'] }), 'wind');
  assert.equal(replayElement({ fusionElements: ['ice'] }), 'ice');
  assert.equal(replayElement({ source: "throw 1; ({element:'plant'})" }), 'plant');
  assert.equal(replayElement({ description: '雷电击穿目标' }), 'lightning');
  assert.equal(replayElement(null), 'neutral');
  const [frame] = buildReplayFramesFromTrial({ trace: [{ time: 0, projectiles: [{}, { element: 'shadow' }] }] }, { element: 'ice' });
  assert.deepEqual(frame.combat.projectiles.map(e => e.element), ['ice', 'shadow']);
});

test('回放可反复进出页面缓存，丢失上下文后恢复所选条目，卸载时释放舞台', async t => {
  const win = new EventTarget(), doc = new EventTarget();
  const controls = new Map(), frames = new Map(), canvases = new Set(), renderers = [];
  let frameId = 0, observers = 0;
  /** 驱动一帧真实回放逻辑，并检查页面只维持一条渲染循环。 */
  function step(now) {
    assert.equal(frames.size, 1);
    const [[id, callback]] = frames;
    frames.delete(id);
    callback(now);
  }
  const control = id => {
    if (!controls.has(id)) controls.set(id, new EventTarget());
    return controls.get(id);
  };
  doc.getElementById = control;
  doc.createElement = () => ({ getContext: () => null });
  win.matchMedia = () => ({ matches: false });
  Object.assign(control('stage'), { clientWidth: 640, clientHeight: 480, prepend: canvas => canvases.add(canvas) });
  const globals = {
    window: win, document: doc,
    requestAnimationFrame: callback => { frames.set(++frameId, callback); return frameId; },
    cancelAnimationFrame: id => frames.delete(id),
    ResizeObserver: class { observe() { observers++; } disconnect() { observers--; } },
  };
  for (const [key, value] of Object.entries(globals)) {
    const original = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { configurable: true, value });
    t.after(() => { if (original) Object.defineProperty(globalThis, key, original); else delete globalThis[key]; });
  }
  const bundle = createDemoBundle();
  bundle.generated[0].trialReports = [{ trace: [0, 1, 2].map(time => ({
    time, projectiles: time ? [{ id: 'bolt', x: time, y: 0 }] : [],
  })) }];
  t.mock.method(globalThis, 'fetch', async () => ({ ok: true, json: async () => bundle }));
  const navigate = (type, persisted) => win.dispatchEvent(Object.assign(new Event(type), { persisted }));
  const click = id => control(id).dispatchEvent(new Event('click'));
  /** 只替换 GPU 驱动，舞台、控件、尾迹与回放时间轴均使用正式实现。 */
  function createRenderer() {
    const renderer = {
      lost: false, disposals: 0, setSize() {}, setPixelRatio() {},
      domElement: { remove: () => canvases.delete(renderer.domElement) },
      getContext: () => ({ isContextLost: () => renderer.lost }),
      render(scene) { this.scene = scene; },
      dispose() { this.disposals++; },
    };
    renderers.push(renderer);
    return renderer;
  }
  await initializeReview(createRenderer);
  const [first] = renderers;
  step(100); step(160);
  const timeline = control('timeline'), elapsed = Number(timeline.value);
  assert.ok(elapsed > 0);
  navigate('pagehide', true);
  assert.equal(frames.size, 0);
  assert.deepEqual([canvases.size, observers, first.disposals], [1, 1, 0]);
  navigate('pageshow', true); navigate('pageshow', true);
  step(5000);
  assert.equal(Number(timeline.value), elapsed);
  step(5050);
  assert.ok(Number(timeline.value) > elapsed);
  click('play');
  const paused = timeline.value;
  step(5100);
  assert.equal(timeline.value, paused);
  assert.equal(frames.size, 0);

  // 从有活动弹道的时刻向前拖动，旧的两点尾迹必须在下一帧前撤下。
  const seek = seconds => { timeline.value = String(seconds); timeline.dispatchEvent(new Event('input')); };
  const trails = first.scene.getObjectByName('vfxProjectileTrails');
  seek(2);
  assert.ok(trails.geometry.drawRange.count > 0);
  seek(0);
  assert.equal(trails.geometry.drawRange.count, 0);
  step(5200);
  assert.equal(frames.size, 0);

  const selector = control('replay-select');
  selector.value = '1'; selector.dispatchEvent(new Event('change'));
  const label = control('replay-label').textContent;
  assert.match(label, /v2/);
  navigate('pagehide', true);
  first.lost = true;
  control('replay-label').textContent = '';
  navigate('pageshow', true);
  assert.equal(renderers.length, 2);
  assert.deepEqual([canvases.size, observers, first.disposals], [1, 1, 1]);
  // 新舞台必须已载入该条目的实际帧，按钮的监听器也要指向新舞台。
  assert.equal(control('replay-label').textContent, label);
  click('restart'); step(6000); step(6070);
  assert.ok(Number(timeline.value) > 0);
  const second = renderers[1];
  seek(2);
  assert.equal(second.scene.getObjectByName('vfxProjectileTrails').geometry.drawRange.count, 0);
  seek(Number(control('timeline').max));
  step(6100);
  assert.equal(frames.size, 0);
  click('combo-preview');
  assert.match(control('replay-label').textContent, /元素连招/);
  let geometryDisposals = 0;
  second.scene.getObjectByName('vfxProjectileTrails').geometry.addEventListener('dispose', () => geometryDisposals++);
  navigate('pagehide', false);
  assert.deepEqual([frames.size, canvases.size, observers, second.disposals, geometryDisposals], [0, 0, 0, 1, 1]);
});
