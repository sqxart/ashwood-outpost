/** 多会话共享一个可复用的预检线程，每次轮转一个会话，空闲两秒释放 WASM。 */
import { Worker } from 'node:worker_threads';
import { listSimSystems } from './sim-hooks.mjs';
import { computeChipInspection, inspectionKey } from './caster.mjs';
import { computeNemesisInspection } from './nemesis.mjs';
import { inspectionReady, recordInspection, setInspectionRunner } from './inspection-adapter.mjs';

export { inspectionReady, recordInspection };

const queues = new Map();
let worker, active, idleTimer, turn, terminating;
let fallback = false;
let sequence = 0;

/** 每轮最多派发一个任务，降级试演也在单独的事件循环分片中运行。 */
function schedule() {
  if (active || turn || terminating) return;
  if (queues.size) {
    clearTimeout(idleTimer);
    turn = setImmediate(dispatch);
    turn.unref();
  } else if (worker) {
    clearTimeout(idleTimer);
    idleTimer = setTimeout(retireWorker, 2000);
    idleTimer.unref();
  }
}

function retireWorker() {
  clearTimeout(idleTimer);
  if (worker && !terminating) {
    const retiring = worker;
    worker = null;
    terminating = retiring.terminate().finally(() => {
      terminating = null;
      schedule();
    });
  }
  return terminating;
}

/** 取消的在途任务仍占用线程，收到原请求的回执后才派发下一项。 */
function finish(reply) {
  if (active?.requestId !== reply.requestId) return;
  const job = active;
  active = null;
  try { job.onDone?.(reply); } finally { schedule(); }
}

function createWorker() {
  const instance = new Worker(new URL('./inspection-worker.mjs', import.meta.url), {
    workerData: { systems: listSimSystems().map(system => system.id) },
  });
  instance.on('message', reply => { if (worker === instance) finish(reply); });
  instance.on('error', error => {
    if (worker !== instance) return;
    retireWorker();
    if (active) finish({ requestId: active.requestId, error: error.message });
  });
  instance.on('exit', code => {
    if (worker !== instance) return;
    worker = null;
    if (active) finish({ requestId: active.requestId, error: '预检线程退出：' + code });
  });
  instance.unref();
  return instance;
}

function dispatch() {
  turn = null;
  const [owner, jobs] = queues.entries().next().value;
  const job = jobs.shift();
  queues.delete(owner);
  if (jobs.length) queues.set(owner, jobs);
  active = job;
  const { requestId, skill, kind, key } = job;
  const message = { requestId, skill, kind, key };
  try {
    if (owner?.store && (owner.store.isOpen === false || owner.store.db?.isOpen === false)) throw new Error('会话已关闭');
    if (!worker && !fallback) {
      try { worker = createWorker(); }
      catch (error) {
        if (!['EPERM', 'EACCES', 'ERR_WORKER_INIT_FAILED'].includes(error.code)) throw error;
        fallback = true;
      }
    }
    if (!fallback) {
      worker.postMessage(message);
      return;
    }
    if (inspectionKey(skill, kind) !== key) throw new Error('排队期间法术定义已变更');
    const result = kind === 'nemesis' ? computeNemesisInspection(skill) : computeChipInspection(skill, kind);
    finish({ requestId, kind, key, result });
  } catch (error) {
    finish({ requestId, kind, key, error: String(error?.message ?? error) });
  }
}

/** 登记预检任务，轮转顺序与各会话的法术库大小无关。 */
export function runInspectionTask({ owner, skill, kind, key }, onDone) {
  const jobs = queues.get(owner) ?? [];
  jobs.push({ owner, skill, kind, key, onDone, requestId: ++sequence });
  queues.set(owner, jobs);
  schedule();
}

/** 丢弃该会话的排队任务并解除在途回调及其对世界的引用。 */
export function cancelOwnerInspections(owner) {
  queues.delete(owner);
  if (active?.owner === owner) {
    active.owner = active.onDone = active.skill = null;
  }
  if (!queues.size && turn) {
    clearImmediate(turn);
    turn = null;
    schedule();
  }
}

/** 停服时通知等待方并等待在途线程退出，下次启动可以重新建池。 */
export async function shutdownInspectionPool() {
  clearImmediate(turn);
  turn = null;
  const pending = [...queues.values()].flat();
  queues.clear();
  if (active) pending.push(active);
  active = null;
  fallback = false;
  const stopped = retireWorker();
  for (const job of pending) job.onDone?.({ requestId: job.requestId, cancelled: true });
  await stopped;
}

setInspectionRunner({ runInspectionTask, cancelOwnerInspections });
