import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { Writable } from 'node:stream';
import { setTimeout as pause } from 'node:timers/promises';
import { createGzip, gunzipSync } from 'node:zlib';
import { createConnection, post } from '../public/connection.mjs';
import { MovementPrediction } from '../src/movement.mjs';
import { createStreamRegistry } from '../src/sse-stream.mjs';
import { createSseDecoder, evaluateSseMetrics, evaluateServerTickMetrics } from '../scripts/soak-multiuser.mjs';

/** 用真实连接入口驱动轮询与 SSE，并在测试结束时关闭连接。 */
function connect(t, fetch, receive) {
  let stream;
  class Stream {
    constructor() { stream = this; }
    close() {}
  }
  t.mock.method(globalThis, 'fetch', fetch);
  const connection = createConnection({EventSourceImpl: Stream, getInput: () => ({}),
    inWorld: () => true, receive, status() {}});
  t.after(() => connection.close());
  return {poll: () => connection.poll({force: true}), send: data => stream.onmessage({data: JSON.stringify(data)})};
}

/** 构造携带玩家位置的全量帧和仅更新位置的正式增量帧。 */
function full(gen, order, x) {
  return {_generation: gen, _order: order, epoch: 1, location: 'world', world: {id: 'A', x, y: 1}, time: 1};
}
function delta(base, order, x) {
  return {_base: base, _order: order, _delta: [[['world', 'x'], x]]};
}

for (const order of [2, 200]) {
  test(`P1-06 新全量序号 ${order} 接管后，迟到轮询的无代次增量不能改写游标`, async t => {
    const urls = [], positions = [], pending = Promise.withResolvers();
    const c = connect(t, async url => {
      urls.push(new URL(url, 'http://localhost'));
      if (urls.length === 2) return pending.promise;
      return Response.json(urls.length === 1 ? full(1, 100, 11) : full(2, order + 2, 30));
    }, state => positions.push(state.world.x));
    await c.poll();
    const oldPoll = c.poll();
    assert.equal(urls[1].searchParams.get('base'), '100');
    c.send(full(2, order, 20));
    pending.resolve(Response.json(delta(100, 999, 12)));
    await oldPoll;
    // 旧包序号比后续两帧都高，误写 lastOrder 会导致两帧全丢。
    c.send(delta(order, order + 1, 25));
    c.send(delta(order + 1, order + 2, 30));
    await c.poll();
    assert.deepEqual(positions, [11, 20, 25, 30]);
    assert.equal(urls[2].searchParams.get('base'), String(order + 2));
    assert.equal(urls[2].searchParams.get('generation'), '2');
  });
}

test('P1-06 动作全量接管后，旧 SSE 基线和显式异代增量都不能推帧', async t => {
  const positions = [];
  const c = connect(t, async url => Response.json(url === '/api/pause'
    ? {_snapshot: full(2, 2, 20)} : full(1, 10, 10)), state => positions.push(state.world.x));
  await c.poll();
  await post('pause');
  c.send(delta(10, 99, 12));
  c.send(full(2, 3, 21));
  c.send({...delta(3, 100, 13), _generation: 3});
  c.send(delta(3, 4, 22));
  assert.deepEqual(positions, [10, 20, 21, 22]);
});

test('P1-07 两次独立补发特效时，真实预测器每次都从同一权威位置重放', async t => {
  const initial = {...full(1, 10, 4), movement: {epoch: 'walk', session: 'owner', ack: 0}, space: {structures: []}};
  const prediction = new MovementPrediction('owner'), effects = [], positions = [];
  // 交给解码器的原始 world 与 current.state.world 共用，可直接观察权威坐标。
  const c = connect(t, async () => ({ok: true, json: async () => initial}), state => {
    prediction.reconcile(state);
    if (state._lateEffects) {
      effects.push(state._lateEffects[0].combat.effects[0].id);
      positions.push(state.world.x);
    }
  });
  await c.poll();
  prediction.advance({x: 1}, .05);
  const predicted = prediction.position.x;
  assert.ok(predicted > 4);
  for (const order of [8, 9]) {
    c.send({...full(1, order, 2), combat: {effects: [{id: order}]}});
    assert.equal(initial.world.x, 4);
    assert.equal(prediction.pending.length, 1);
  }
  assert.deepEqual(effects, [8, 9]);
  assert.deepEqual(positions, [predicted, predicted]);
});

/** 可暂停写回调而不触发背压；小水位可单独制造已背压的响应。 */
function slowEntry(gzip, highWaterMark = 16384) {
  const chunks = [], firstWrite = Promise.withResolvers();
  let blocked = true, resume;
  const res = new Writable({highWaterMark, write(chunk, encoding, done) {
    chunks.push(Buffer.from(chunk));
    firstWrite.resolve();
    if (blocked) resume = done;
    else done();
  }});
  const sink = gzip ? createGzip() : res;
  if (gzip) sink.pipe(res);
  return {res, sink, firstWrite: firstWrite.promise, chunks, release() { blocked = false; resume?.(); }};
}

for (const gzip of [false, true]) {
  const format = gzip ? 'gzip' : '明文';
  test(`P2-11 ${format} 写完让位通知才释放，旧响应关闭不摘除新流`, async t => {
    const registry = createStreamRegistry(), old = slowEntry(gzip), active = slowEntry(false);
    t.after(() => registry.stop());
    registry.open('a', old);
    registry.open('a', active);
    await old.firstWrite;
    assert.equal(old.closed, true);
    assert.ok(registry.drainingStreams.has(old));
    const finished = once(old.res, 'finish');
    old.release();
    await finished;
    assert.equal(registry.drainingStreams.size, 0);
    assert.equal(old.disposed, true);
    const bytes = Buffer.concat(old.chunks);
    assert.equal((gzip ? gunzipSync(bytes) : bytes).toString(), 'event: superseded\ndata: {}\n\n');
    assert.equal(registry.streamClients.get('a'), active);
  });

  test(`P2-11 ${format} 下游已背压时立即销毁，不排队写让位事件`, t => {
    const registry = createStreamRegistry(), old = slowEntry(gzip, 1);
    t.after(() => registry.stop());
    registry.open('a', old);
    assert.equal(old.res.write('x'), false);
    assert.equal(old.res.writableNeedDrain, true);
    const end = t.mock.method(old.sink, 'end');
    registry.open('a', slowEntry(false));
    assert.equal(end.mock.callCount(), 0);
    assert.ok(old.res.destroyed && old.sink.destroyed);
    assert.equal(registry.drainingStreams.size, 0);
  });

  for (const stop of [false, true]) {
    test(`P2-11 ${format} 无背压但消费停滞时，${stop ? '停服' : '超时'}销毁旧流`, async t => {
      const registry = createStreamRegistry({drainTimeoutMs: stop ? 1500 : 50});
      t.after(() => registry.stop());
      const old = slowEntry(gzip), active = slowEntry(false);
      registry.open('a', old);
      registry.open('a', active);
      assert.ok(registry.drainingStreams.has(old));
      if (stop) registry.stop();
      else await pause(80);
      assert.equal(old.disposed, true);
      assert.ok(old.res.destroyed && old.sink.destroyed);
      assert.equal(registry.drainingStreams.size, 0);
      if (stop) {
        assert.equal(registry.streamClients.size, 0);
        assert.ok(active.res.destroyed);
      } else assert.equal(registry.streamClients.get('a'), active);
    });
  }
}

/** 用可控的到达时刻投递与服务端相同的单行数据事件。 */
function sendFrame(decoder, data, at) {
  decoder.readLine('data: ' + JSON.stringify(data), at);
  decoder.readLine('', at);
}

test('P2-21 首帧后只有心跳，结束时计入停流空窗', () => {
  const d = createSseDecoder(0);
  sendFrame(d, {_order: 1, time: 2}, 10);
  for (const line of [': 心跳', 'data: ', '', 'event: heartbeat', 'data: {}', '']) d.readLine(line, 990);
  assert.throws(() => evaluateSseMetrics(d, {endAt: 1010, durationMs: 1000}), /停流空窗 1000 ms/);
  assert.equal(d.decodedFrames, 1);
});

test('P2-21 基线失配、非法序号和损坏 JSON 保留原游标并报告解码错误', () => {
  const d = createSseDecoder(0);
  sendFrame(d, {_order: 5, time: 1}, 0);
  assert.throws(() => sendFrame(d, delta(4, 6, 1), 30), /基线失配/);
  assert.throws(() => sendFrame(d, delta(5, 5, 1), 30), /序号无效/);
  assert.throws(() => sendFrame(d, {time: 2}, 30), /序号无效/);
  assert.throws(() => d.readLine('data: {"_base":5,"_delta":[', 30), SyntaxError);
  assert.equal(d.decodeErrors, 4);
  assert.equal(d.lastOrder, 5);
  assert.equal(d.decodedFrames, 1);
  assert.throws(() => evaluateSseMetrics(d, {endAt: 100, durationMs: 100}), /解码出错/);
});

test('P2-21 连续增量还原原始帧与静态省略字段，统计模拟推进和到达间隔', () => {
  const d = createSseDecoder(0);
  sendFrame(d, {_order: 10, epoch: 1, time: 2, space: {structures: []}, world: {x: 1}}, 10);
  sendFrame(d, {_base: 10, _order: 12, _delta: [[['space'], null], [['time'], 2.5]]}, 80);
  sendFrame(d, {_base: 12, _order: 14, _delta: [[['world', 'x'], 3], [['time'], 3]]}, 110);
  evaluateSseMetrics(d, {endAt: 130, durationMs: 120, minFrames: 3, maxStreamGapMs: 75});
  assert.equal(d.decodedFrames, 3);
  assert.deepEqual(d.state, {epoch: 1, time: 3, space: {structures: []}, world: {x: 3}});
  assert.deepEqual([d.lastOrder, d.lastSimTime, d.simTimeAdvance, d.maxGapMs], [14, 3, 1, 70]);
  assert.throws(() => evaluateSseMetrics(d, {endAt: 130, minFrames: 4, maxStreamGapMs: 75}), /有效帧不足/);
  assert.throws(() => evaluateSseMetrics(d, {endAt: 130, minFrames: 3, maxStreamGapMs: 60}), /停流空窗 70 ms/);
});

test('P2-21 回调很快也能检出两拍之间阻塞和持续到达延迟', () => {
  const metrics = {tick: {p95: 2, max: 4}, tickInterval: {samples: 50, p95: 34, max: 38}};
  evaluateServerTickMetrics(metrics);
  metrics.tickInterval.max = 420;
  assert.throws(() => evaluateServerTickMetrics(metrics), /tickInterval.max 420/);
  Object.assign(metrics.tickInterval, {p95: 110, max: 150});
  assert.throws(() => evaluateServerTickMetrics(metrics), /tickInterval.p95 110/);
});
