import { computeChipInspection, inspectionKey, readyChipInspection, recordChipInspection } from './caster.mjs';
import { computeNemesisInspection, inspectNemesisSpell, recordNemesisInspection } from './nemesis.mjs';

/** 已有报告或确定的静态阻断均无需排队。 */
export function inspectionReady(skill, kind, key) {
  return kind === 'nemesis' ? inspectNemesisSpell(skill, { readyOnly: true }) : readyChipInspection(skill, key);
}

/** 接收方核实当前定义后，将报告发布到对应身份的缓存。 */
export function recordInspection({ kind, key, result }) {
  if (kind === 'nemesis') recordNemesisInspection(key, result.moduleHash, result);
  else recordChipInspection(key, result);
}

export function createInlineInspectionRunner() {
  const queues = new Map();
  let timer = null, active = null, sequence = 0;

  function schedule() {
    if (timer === null && active === null && queues.size) timer = setTimeout(dispatch, 0);
  }

  function dispatch() {
    timer = null;
    const [owner, jobs] = queues.entries().next().value;
    const job = jobs.shift();
    queues.delete(owner);
    if (jobs.length) queues.set(owner, jobs);
    active = job;

    const { requestId, kind, key, skill } = job;
    const reply = { requestId, kind, key };
    try {
      const closed = owner?.store && (owner.store.isOpen === false || owner.store.db?.isOpen === false);
      if (closed) throw new Error('会话已关闭');
      if (inspectionKey(skill, kind) !== key) throw new Error('排队期间法术定义已变更');
      reply.result = kind === 'nemesis' ? computeNemesisInspection(skill) : computeChipInspection(skill, kind);
    } catch (error) {
      reply.error = String(error?.message ?? error);
    }
    try {
      if (active === job) job.onDone?.(reply);
    } finally {
      active = null;
      schedule();
    }
  }

  return {
    runInspectionTask({ owner, skill, kind, key }, onDone) {
      const jobs = queues.get(owner) ?? [];
      jobs.push({ owner, skill, kind, key, onDone, requestId: ++sequence });
      queues.set(owner, jobs);
      schedule();
    },
    cancelOwnerInspections(owner) {
      queues.delete(owner);
      if (active?.owner === owner) active = null;
      if (!queues.size && timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
    },
  };
}

let currentRunner = createInlineInspectionRunner();

export function setInspectionRunner(runner) {
  currentRunner = runner;
}

export function runInspectionTask(task, onDone) {
  return currentRunner.runInspectionTask(task, onDone);
}

export function cancelOwnerInspections(owner) {
  return currentRunner.cancelOwnerInspections(owner);
}
