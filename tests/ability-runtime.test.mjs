import assert from 'node:assert/strict';
import test from 'node:test';
import { getQuickJS } from 'quickjs-emscripten';
import { evaluate, setQuickJSInstance } from '../ability.mjs';

test('同步法术留下微任务时连同缓存销毁运行时，下次求值重建', async t => {
  const quickjs = await getQuickJS(), runtimes = [];
  setQuickJSInstance({ newRuntime() {
    const runtime = quickjs.newRuntime();
    runtimes.push(runtime);
    return runtime;
  } });
  t.after(() => setQuickJSInstance(quickjs));
  const source = 'function step(){return {ops:[],memory:{result:42}}}';
  assert.equal(evaluate(source, {}, {}).memory.result, 42);
  for (const body of ['return {ops:[],memory:{}}', 'throw Error("中断")']) {
    assert.throws(() => evaluate(`function step(){Promise.resolve().then(()=>1);${body}}`, {}, {}), /微任务|中断/);
    assert.equal(runtimes.at(-1).alive, false);
    assert.equal(evaluate(source, {}, {}).memory.result, 42);
    assert.equal(runtimes.at(-1).hasPendingJob(), false);
  }
  assert.equal(runtimes.length, 3);
});
