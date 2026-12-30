import { publicJobError } from './public-job-error.mjs';
import { assertServerContentAllowed } from './content-guard-node.mjs';
import { frozenCopy } from './public-state.mjs';
import { Worker } from 'node:worker_threads';
import { randomUUID, createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync, renameSync, rmSync, realpathSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { ECONOMY, INSPIRATION_TAGS } from './economy.mjs';
import { withInspector } from './inspector.mjs';
import { advanceLineage } from './spell-refactor.mjs';
import { resolveSkillElement } from '../world.mjs';
import { redact, exportCooldowns, applyCooldownUpdate } from '../providers.mjs';

const TAG_MAP = new Map(INSPIRATION_TAGS.map(t => [t.id, t]));
const MAX_HISTORY = 12;
const TERMINAL_STATUSES = new Set(['ready', 'failed', 'cancelled', 'interrupted']);

/** 把旧版单任务 research.json 或新版结构规范化为任务数组。 */
function loadJobs(filename) {
  if (!existsSync(filename)) return [];
  const raw = JSON.parse(readFileSync(filename, 'utf8'));
  if (!raw) return [];
  const list = Array.isArray(raw) ? raw : Array.isArray(raw.jobs) ? raw.jobs : [raw];
  return list.filter(Boolean);
}

/** 公开任务进度和可审阅的源码、透视镜，不暴露内部续作输入。 */
function toPublic(j) {
  const { previous, secondary, result, promptRequest, ...rest } = j;
  return {
    ...rest,
    ...(j.error ? { error: publicJobError(j.error) } : {}),
    ...(['failed', 'interrupted'].includes(j.status) ? { stage: publicJobError(j.error || j.stage) } : {}),
    candidate: result?.candidate ? withInspector(result.candidate) : null,
    verification: result?.trial,
  };
}

/** 仅保留融法与修订所需的法术元数据及当前源码，避免祖先提示文本逐代指数膨胀。 */
export function compactAbilityForPrompt(skill) {
  if (!skill || typeof skill !== 'object') return skill ?? null;
  const compact = {};
  for (const key of ['id', 'name', 'description', 'element', 'fusionElements', 'manaCost', 'cooldown', 'duration', 'spaceVersion', 'source']) {
    if (skill[key] !== undefined) compact[key] = skill[key];
  }
  return compact;
}

/** 构造前校验研究输入参数、权限阶位及双系融法规则（供 HTTP 入口预检与队列共用）。 */
export function validateResearchInput(input, previous = null, { tier = 2 } = {}) {
  if (!Number.isInteger(tier) || tier < 1 || tier > 4) throw new Error('尚未觉醒初阶法术权限');
  const opts = typeof input === 'string'
    ? { request: input, mode: previous ? 'revise' : 'create', tags: [] }
    : { mode: previous ? 'revise' : 'create', tags: [], ...(input || {}) };
  const request = opts.request;
  if (!Object.hasOwn(ECONOMY.researchCost, opts.mode)) throw new Error('未知研究模式');
  if (opts.mode === 'fusion') {
    if (tier < 2) throw new Error('融合魔法需要 Tier 2 权限');
    if (!previous?.id || !previous.source || !opts.secondary?.id || !opts.secondary.source || previous.id === opts.secondary.id) throw new Error('请选择两个不同且有效的已有魔法');
    if (resolveSkillElement(previous) === resolveSkillElement(opts.secondary)) throw new Error('双系融合需要两个不同元素的魔法');
  }
  if (typeof request !== 'string' || request.trim().length < 4 || request.length > 4000) throw new Error('请用 4—4000 字描述想法');
  assertServerContentAllowed(request, { field: '法术构思' });
  if (typeof opts.feedback === 'string' && opts.feedback.trim()) {
    assertServerContentAllowed(opts.feedback, { field: '续作反馈' });
  }
  const tags = Array.isArray(opts.tags) ? opts.tags.filter(id => TAG_MAP.has(id)) : [];
  return { opts, request, tags };
}

/** 构造包含战术灵感词条与重铸指引的模型输入描述。 */
function buildPromptRequest(request, mode, tags, previous, secondary) {
  const parts = [];
  if (mode === 'fusion') parts.push(`【融合魔法 · 双系复合】读取基底 A 与副法术 B 的元数据和源码，融合为单槽双系复合法术；保留两系核心行为，合并入口、记忆与功率预算，通过沙箱试演后提交。\n基底 A：${JSON.stringify(compactAbilityForPrompt(previous))}\n副法术 B：${JSON.stringify(compactAbilityForPrompt(secondary))}`);
  if (mode === 'reforge' && previous) parts.push(`【同题升阶重铸】在保留「${previous.name}」核心体验的前提下，升级为 Tier 2 复合机制（可搭配状态叠层、护盾、牵引或跨槽联动）。`);
  if (tags.length) {
    const cues = tags.map(id => TAG_MAP.get(id)).filter(Boolean).map(t => `${t.label}（${t.prompt}）`);
    if (cues.length) parts.push(`【战术灵感】${cues.join('；')}`);
  }
  parts.push(request);
  return parts.join('\n');
}

/** 归一化续作反馈：若前端回传的原请求文本与原任务一致，视为空反馈以优先重试已验证成果核销。 */
function normalizeFeedback(job, feedback) {
  const text = typeof feedback === 'string' ? feedback.trim() : '';
  if (!text) return '';
  if (text === String(job?.request || '').trim() || text === String(job?.promptRequest || '').trim()) return '';
  return text;
}

/**
 * 法术工坊 2.0 后台研究调度器：支持最多 3 项并行研究、中断续作、版本谱系与预留退还回调。
 */
export class Research {
  /** 创建研究调度器，凭据映射只存在于本进程内存。 */
  constructor(directory, { runner = null, onSettle = null, isSettled = null, onRefund = null, onReserve = null, workerURL = new URL('./research-worker.mjs', import.meta.url), scheduler = null, outputRoot = null, sessionKey = null, withSession = fn => fn(), onFinish = null, onResume = null } = {}) {
    this.file = this.filename = join(directory, 'research.json');
    this.runner = runner;
    this.onSettle = onSettle;
    this.onRefund = onRefund; this.onReserve=onReserve; this.workerURL=workerURL;
    Object.assign(this, { scheduler, outputRoot, sessionKey, withSession, onFinish, onResume, isSettled });
    this.workers = new Map();
    this.cancelling = new Map();
    this.inFlight = new Set();
    this.byokCreds = new Map();
    this.version = 0;this.publicVersion=-1;this.publicCache=null;
    this.jobs = loadJobs(this.file);
    this.reconcileInterrupted();
  }

  refundIfNeeded(job, reason) {
    if (!job || !(job.reserved > 0) || job.settled || job.refunded) return 0;
    const refunded = this.onRefund?.(job, reason) || 0;
    job.refunded = true;
    return refunded;
  }

  /** 重启遗留任务只退还一次；可重复对账已中断但尚未退点的旧记录。 */
  reconcileInterrupted() {
    let dirty = false;
    for (const j of this.jobs) {
      if (['running', 'ready'].includes(j.status) && j.result?.candidate && !j.refunded) {
        // SQLite 可能已提交而任务文件还停在 running，不能重复扣点或退款。
        if (!j.settled && !this.isSettled?.(j)) this.onSettle?.(j, j.result.candidate);
        const stage = '试演通过，可以采用。';
        if (!j.settled || j.status !== 'ready') {
          Object.assign(j, { settled:true, status:'ready', stage });
          dirty = true;
        }
      }
      if (j.status === 'running' && !this.workers.has(j.id)) {
        j.status = 'interrupted';
        j.error = '服务重启研究中断，退还预留研究点';
        j.stage = j.error;
        dirty = true;
      }
      if (['interrupted','failed','cancelled'].includes(j.status) && j.reserved > 0 && !j.settled && !j.refunded) {
        this.refundIfNeeded(j, '服务重启研究中断，退还预留研究点');
        dirty = true;
      }
    }
    if (dirty) this.persist();
    return dirty;
  }

  runningCount() { return this.jobs.filter(j => j.status === 'running').length; }

  get job() { return this.jobs.at(-1) || null; }

  /** 用同目录临时文件原子替换任务列表，失败时保留上一次完整文件。 */
  writeJobsFile(jobs) {
    mkdirSync(dirname(this.filename), { recursive: true });
    const temp = this.filename + '.' + randomUUID() + '.tmp';
    try {
      writeFileSync(temp, JSON.stringify(jobs), 'utf8');
      renameSync(temp, this.filename);
    } catch (error) {
      rmSync(temp, { force:true });
      throw error;
    }
  }

  /** 已发布的进度即使写盘失败，也应让内存快照失效。 */
  persist() {
    this.version++;
    this.writeJobsFile(this.jobs);
  }

  public() {
    if(this.publicVersion===this.version)return this.publicCache;
    const publicJobs = this.jobs.map(toPublic);
    const runningCount = this.runningCount();
    const readyCount = this.jobs.filter(j => j.status === 'ready').length;
    const base = publicJobs.at(-1) || { status: 'idle', stage: '' };
    this.publicCache=frozenCopy({ ...base, jobs: publicJobs, runningCount, readyCount, maxSlots: ECONOMY.researchSlots });
    this.publicVersion=this.version;return this.publicCache;
  }

  /** 根据 jobId 查找就绪任务；不传则返回最新一个 ready 任务。 */
  readyJob(jobId) {
    if (jobId) return this.jobs.find(j => j.id === jobId && j.status === 'ready') || null;
    return [...this.jobs].reverse().find(j => j.status === 'ready') || null;
  }

  /** 查找用于续作的任务。 */
  findJob(jobId) { return this.jobs.find(j => j.id === jobId) || null; }

  /** 创建任务；自带网关凭据独立暂存，不写入任务对象。 */
  start(input, previous = null, { tier = 2, reserved = 0, id = randomUUID(), reservationId = id, byok = null, localSim = false } = {}) {
    if (this.runningCount() >= ECONOMY.researchSlots) throw new Error(`法术工坊最多同时运行 ${ECONOMY.researchSlots} 项研究任务`);
    const { opts, request, tags } = validateResearchInput(input, previous, { tier });
    const promptRequest = buildPromptRequest(request, opts.mode, tags, previous, opts.secondary);
    const job = {
      id, reservationId,
      ...(localSim ? { localSim: true } : {}),
      request,
      promptRequest,
      mode: opts.mode,
      tags,
      baseId: previous?.id || null,
      baseName: previous?.name || null,
      baseVersion: previous?.version || 1,
      previous,
      secondary: opts.mode === 'fusion' ? opts.secondary : null,
      secondaryId: opts.mode === 'fusion' ? opts.secondary.id : null,
      tier,
      reserved,
      settled: false,
      refunded: false,
      status: 'running',
      stage: '正在启动研究',
      generationId: null,
      createdAt: new Date().toISOString(),
    };
    // 首次写盘前只操作副本，历史任务的预留和临时凭据仍然有效。
    const priorJobs = this.jobs, nextJobs = [...priorJobs, job], evicted = [];
    while (nextJobs.length > MAX_HISTORY) {
      const idx = nextJobs.findIndex(j => TERMINAL_STATUSES.has(j.status));
      if (idx === -1) break;
      evicted.push(...nextJobs.splice(idx, 1));
    }
    this.writeJobsFile(nextJobs);
    this.jobs = nextJobs;
    this.version++;
    try {
      for (const old of evicted) {
        this.refundIfNeeded(old, '研究队列归档清理退还');
        this.byokCreds.delete(old.id);
      }
      if (byok) this.byokCreds.set(id, { ...byok });
      this.launch(id);
    } catch (error) {
      // 同步入队失败时撤销已发布的任务，调用方按原启动预留结束账本。
      this.discardLaunch(id);
      this.jobs = priorJobs;
      this.refundIfNeeded(job, '启动失败退还');
      this.persist();
      throw error;
    }
    return job;
  }

  /** 同步派发失败时解绑半初始化句柄，阻止延迟回调再次结算。 */
  discardLaunch(id) {
    const handle = this.workers.get(id);
    if (handle) {
      handle.cancelled = true;
      handle.controller.abort();
      this.workers.delete(id);
    }
    this.byokCreds.delete(id);
  }

  /** 按任务与生成记录从磁盘校验并读取已通过试演的候选成果（阶位升级或存在新反馈时跳过）。 */
  loadVerifiedDiskResult(job, targetTier) {
    if (!job?.generationId || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(job.generationId)) return null;
    const baseRoot = this.outputRoot || process.env.ASHWOOD_GENERATED_DIR || join(dirname(this.file), 'generated');
    if (!existsSync(baseRoot)) return null;
    const genRoot = realpathSync(baseRoot);
    const folder = resolve(genRoot, job.generationId);
    if (!existsSync(folder)) return null;
    const rel = relative(genRoot, realpathSync(folder));
    if (!rel || rel.startsWith('..') || rel.includes('..')) return null;
    const stateFile = join(folder, 'agent-state.json'), responseFile = join(folder, 'response.json'), verifyFile = join(folder, 'verification.json');
    if (!existsSync(stateFile) || !existsSync(responseFile) || !existsSync(verifyFile)) return null;
    try {
      const state = JSON.parse(readFileSync(stateFile, 'utf8'));
      const candidate = JSON.parse(readFileSync(responseFile, 'utf8'));
      const trial = JSON.parse(readFileSync(verifyFile, 'utf8'));
      if (state?.status !== 'ready' || state.jobId !== job.id || state.generationId !== job.generationId) return null;
      if (targetTier > (state.tier ?? targetTier)) return null;
      if (!state.candidate || !state.moduleHash || candidate?.generationId !== job.generationId || candidate?.moduleHash !== state.moduleHash) return null;
      if (trial?.moduleHash !== state.moduleHash || typeof candidate.source !== 'string') return null;
      const sourceHash = createHash('sha256').update(candidate.source).digest('hex');
      const stateHash = createHash('sha256').update(JSON.stringify(state.candidate)).digest('hex');
      if (candidate.sourceHash !== sourceHash || stateHash !== state.moduleHash || candidate.source !== state.candidate.source) return null;
      return { candidate, trial, attempts: state.attempts || [], trace: state.trace || [] };
    } catch {
      return null;
    }
  }

  /** 将瞬态凭据与当前冷却表传给 Worker 或 runner，所有终态均立即清理映射。 */
  launch(jobId, feedback, verifiedResult = null) {
    const j = this.jobs.find(x => x.id === jobId);
    if (!j) return;
    const byok = this.byokCreds.get(j.id) || null;
    const secrets = byok ? [byok.apiKey, byok.baseUrl].filter(Boolean) : [];
    /** 清理上游回显的凭据，避免进度、错误或候选结果带入存档。 */
    const scrub = value => JSON.parse(JSON.stringify(value, (key, item) => {
      if (['byok', 'apiKey', 'baseUrl'].includes(key)) return undefined;
      return typeof item === 'string' ? redact(item, secrets) : item;
    }));
    const workerData = {
      request: j.promptRequest || j.request,
      rawRequest: j.request,
      previous: j.previous,
      secondary: j.secondary,
      mode: j.mode,
      jobId: j.id,
      tier: j.tier ?? 2,
      cooldowns: exportCooldowns(),
      ...(byok ? { byok } : {}),
      ...(this.outputRoot ? { outputRoot: this.outputRoot } : {}),
      ...(this.sessionKey ? { sessionKey: this.sessionKey } : {}),
      ...(j.generationId ? { resumeGenerationId: j.generationId, feedback } : {}),
    };
    const controller = new AbortController();
    const handle = { cancelled: false, finished: false, worker: null, controller };
    this.workers.set(j.id, handle);
    const active = () => !handle.cancelled && !handle.finished && j.status === 'running' && this.workers.get(j.id) === handle;

    /** 只保存脱敏后的研究进度。 */
    const onProgress = progress => {
      if (!active()) return;
      Object.assign(j, scrub(progress));
      j.status = 'running';
      this.persist();
    };
    /** 失败时释放瞬态凭据，并记录脱敏后的错误。 */
    const onFail = (error, generationId) => {
      if (!active()) return;
      handle.finished = true;
      this.workers.delete(j.id);
      this.byokCreds.delete(j.id);
      // 进度写盘失败时线程可能仍在等待模型，主动终止以便归还调度槽。
      handle.controller.abort();
      if (handle.worker) void handle.worker.terminate().catch(error => {
        console.warn('研究线程终止失败', j.id, redact(error.message,secrets));
      });
      j.status = 'failed';
      j.error = redact(error?.message || error || '研究失败', secrets);
      j.stage = j.error;
      j.generationId = generationId || j.generationId;
      // 每个收尾步骤可独立失败。原子写保留最近的完整记录供启动对账。
      for (const settle of [
        () => this.persist(),
        () => this.refundIfNeeded(j, publicJobError(j.error)),
        () => this.persist(),
        () => this.onFinish?.(j),
      ]) {
        try { settle(); }
        catch (failure) { console.warn('研究失败收尾待对账', j.id, redact(failure.message, secrets)); }
      }
    };
    /** 完成时先清理结果中的凭据回显，再结算并释放映射。 */
    const onReady = result => {
      if (!active()) return;
      result = scrub(result ?? null);
      if (!result?.candidate) {
        j.result = result;
        j.unsupported = Boolean(result?.unsupported);
        onFail(result?.reason || result?.message || '超出沙箱原语能力边界，未生成可用魔法');
        return;
      }
      const prev = j.previous;
      if (result?.candidate) {
        const lineage = prev
          ? advanceLineage(prev, j.mode === 'fusion' ? '双系融合' : j.mode === 'reforge' ? '升阶重铸' : 'AI修订')
          : { rootId: 'generated-' + result.candidate.generationId, rootName: result.candidate.name, version: 1, tweakHistory: [] };
        Object.assign(result.candidate, {
          id: 'generated-' + result.candidate.generationId,
          version: prev ? Math.max((prev.version || 1) + 1, lineage.version) : 1,
          parentId: prev?.id || null,
          parentName: prev?.name || null,
          mode: j.mode,
          tags: j.tags,
          lineage,
          ...(j.mode === 'fusion' ? { fusionElements: [resolveSkillElement(prev), resolveSkillElement(j.secondary)], secondaryId: j.secondaryId } : {}),
        });
      }
      j.result = result;
      j.generationId = result?.candidate?.generationId || j.generationId;
      try {
        this.persist();
        if (!j.settled && !this.isSettled?.(j)) this.onSettle?.(j, result.candidate);
      } catch (error) {
        onFail(error);
        return;
      }
      // 结算已提交；尾写失败时保留内存终态，由启动对账补齐任务文件。
      j.settled = true;
      j.status = 'ready';
      j.stage = '试演通过，可以采用。';
      handle.finished = true;
      this.workers.delete(j.id);
      this.byokCreds.delete(j.id);
      try { this.persist(); }
      catch (error) {
        this.publicVersion = -1;
        console.warn('研究已核销，任务终态待重启补记', j.id, error.message);
      }
      this.onFinish?.(j);
    };
    // 从排队到线程退出始终持有会话引用，确保进度与结算回调能够完成。
    handle.done = this.withSession(async () => {
      let acquired = false;
      try {
        // 若上一轮同一任务仍在异步终止与归还调度槽，等待其彻底退出后再继续。
        const closing = this.cancelling.get(j.id);
        if (closing) await closing;
        if (!active() || handle.cancelled) return;
        if (verifiedResult) {
          onReady(verifiedResult);
          return;
        }
        if (this.scheduler) {
          await this.scheduler.acquire(j.id, controller.signal);
          acquired = true;
        }
        if (!active() || handle.cancelled) return;
        // 排队期间主进程可能新增了提供商冷却状态，放行后再采样最新冷却表。
        workerData.cooldowns = exportCooldowns();
        if (this.runner) {
          let abort;
          const cancelled = new Promise(resolve => { abort = resolve; controller.signal.addEventListener('abort', abort, { once: true }); });
          try { await Promise.race([Promise.resolve().then(() => active() ? this.runner(workerData, onProgress) : null).then(onReady, err => onFail(err, err?.generationId)), cancelled]); }
          finally { controller.signal.removeEventListener('abort', abort); }
          return;
        }
        const worker = new Worker(this.workerURL, { workerData, ...(this.sessionKey ? { env: { ...process.env, ASHWOOD_SESSION_KEY: this.sessionKey } } : {}) });
        handle.worker = worker;
        await new Promise(resolve => {
          worker.on('message', message => {
            try {
              if (message.type === 'progress') onProgress(message.progress);
              else if (message.type === 'cooldown') applyCooldownUpdate(message.entry);
              else if (message.type === 'ready') onReady(message.result);
              else onFail(message.error, message.generationId);
            } catch (error) { onFail(error); }
          });
          worker.on('error', error => onFail(error));
          worker.on('exit', code => {
            try { if (active()) onFail(new Error(code === 0 ? '研究工作线程意外提前退出' : `研究工作线程异常退出 (code=${code})`)); }
            finally { resolve(); }
          });
        });
      } catch (error) { onFail(error, error?.generationId); }
      finally { if (acquired) this.scheduler.release(j.id); }
    });
    this.inFlight.add(handle.done);
    handle.done.then(() => this.inFlight.delete(handle.done), () => this.inFlight.delete(handle.done));
  }

  /** 停服等待所有回调退出，包括已经发布终态、仍在归还调度槽的线程。 */
  async stop() {
    const tasks = [...this.workers.keys()].map(id => this.cancel(id));
    const results = await Promise.allSettled([...tasks, ...this.cancelling.values(), ...this.inFlight]);
    const failed = results.find(result => result.status === 'rejected');
    if (failed) throw failed.reason;
  }

  /** 解析续作目标、归一化反馈、当前阶位与磁盘已验证成果。 */
  resolveResumeState(jobIdOrFeedback, maybeFeedback, tier = null) {
    const byId = typeof jobIdOrFeedback === 'string' ? this.jobs.find(j => j.id === jobIdOrFeedback) : null;
    const j = byId || [...this.jobs].reverse().find(x => x.generationId && x.status !== 'ready');
    if (!j || j.status === 'running' || j.status === 'ready' || !j.generationId) return null;
    const feedback = normalizeFeedback(j, byId ? maybeFeedback : jobIdOrFeedback);
    const resolvedTier = Number.isInteger(tier) ? Math.max(j.tier ?? 1, tier) : (j.tier ?? 1);
    const verified = !feedback ? this.loadVerifiedDiskResult(j, resolvedTier) : null;
    return { job: j, feedback, resolvedTier, verified };
  }

  /** 预判续作是否可直接取回已验证成果而无需模型调用与公共算力记账。 */
  peekVerifiedResume(jobIdOrFeedback, maybeFeedback, tier = null) {
    return this.resolveResumeState(jobIdOrFeedback, maybeFeedback, tier)?.verified || null;
  }

  /** 兼容旧续作签名；第三参数可补充重启后丢失的瞬态 BYOK 凭据与当前权限阶位。 */
  resume(jobIdOrFeedback, maybeFeedback, { byok = null, tier = null } = {}) {
    const resolved = this.resolveResumeState(jobIdOrFeedback, maybeFeedback, tier);
    if (!resolved) throw new Error('没有可以续作的现场');
    const { job: j, feedback, resolvedTier, verified } = resolved;
    if (typeof feedback === 'string' && feedback.trim()) {
      assertServerContentAllowed(feedback, { field: '续作反馈' });
    }
    if (this.runningCount() >= ECONOMY.researchSlots) throw new Error(`法术工坊最多同时运行 ${ECONOMY.researchSlots} 项研究任务`);
    const prior = structuredClone(j), next = { ...prior }, index = this.jobs.indexOf(j);
    next.tier = resolvedTier;
    let newReservation = false;
    if (this.onResume) {
      Object.assign(next, this.onResume(j, { byok, verified: Boolean(verified) }));
      newReservation = next.reservationId !== (prior.reservationId || prior.id);
    } else if (j.refunded && !j.settled) {
      if (!this.onReserve && j.reserved > 0) throw new Error('恢复研究需要重新预留研究点');
      next.reservationId = randomUUID();
      next.reserved = this.onReserve?.(j, next.reservationId) ?? 0;
      next.refunded = false;
      newReservation = true;
    }
    Object.assign(next, { status:'running', stage: verified ? '正在重试入库核销' : '正在续作研究' });
    delete next.error;
    delete next.unsupported;
    // 未直接取回已验证成果时清理旧候选结果，避免重启对账误把未核销记录标为 ready。
    if (!verified) delete next.result;
    const nextJobs = [...this.jobs];
    nextJobs[index] = next;
    let published = false;
    try {
      this.writeJobsFile(nextJobs);
      // 保留已交给调用方的任务引用，写盘成功才发布续作状态。
      delete j.error;
      delete j.unsupported;
      if (!verified) delete j.result;
      Object.assign(j, next);
      nextJobs[index] = j;
      this.jobs = nextJobs;
      this.version++;
      published = true;
      if (byok) this.byokCreds.set(j.id, { ...byok });
      this.launch(j.id, feedback, verified);
    } catch (error) {
      this.discardLaunch(j.id);
      if (published) {
        for (const key of Object.keys(j)) if (!Object.hasOwn(prior, key)) delete j[key];
        Object.assign(j, prior);
      }
      try {
        if (newReservation) {
          // 以本次预留标识退点并关闭相应账本，旧任务仍可继续重试。
          this.refundIfNeeded(next, '续作启动失败退还');
          this.onFinish?.({ ...next, status:'failed' });
        }
      } finally {
        if (published) this.persist();
      }
      throw error;
    }
    return j;
  }

  /** 取消任务并立即释放凭据，同时记录异步退出收尾 Promise 供并发续作排队等待。 */
  async cancel(jobId) {
    const j = jobId ? this.jobs.find(x => x.id === jobId) : [...this.jobs].reverse().find(x => x.status === 'running');
    if (!j) return;
    this.byokCreds.delete(j.id);
    const handle = this.workers.get(j.id);
    // 入队后尚未绑定 Worker 的任务也占用槽位，必须照常取消并退点。
    if (!handle && j.status !== 'running') return this.cancelling.get(j.id);
    const worker = handle?.worker;
    if (handle) {
      handle.cancelled = true;
      handle.controller?.abort();
      this.workers.delete(j.id);
    }
    j.status = 'cancelled';
    j.stage = '已取消，已有开发记录保留。';
    const previous = this.cancelling.get(j.id);
    const exited = Promise.withResolvers();
    this.cancelling.set(j.id, exited.promise);
    try {
      this.refundIfNeeded(j, '已取消');
      this.persist();
      this.onFinish?.(j);
    } finally {
      try { await worker?.terminate(); }
      finally {
        await Promise.allSettled([previous, handle?.done]);
        exited.resolve();
        if (this.cancelling.get(j.id) === exited.promise) this.cancelling.delete(j.id);
      }
    }
  }

  /** 移除终态任务，同时清理可能残留的瞬态凭据。 */
  dismiss(jobId) {
    const idx = this.jobs.findIndex(j => j.id === jobId);
    if (idx === -1) return false;
    const j = this.jobs[idx];
    if (j.status === 'running') throw new Error('请先取消进行中的研究');
    this.byokCreds.delete(j.id);
    this.refundIfNeeded(j, '移除任务');
    this.jobs.splice(idx, 1);
    this.persist();
    return true;
  }

  /** 装配成功后移除该产出的所有就绪记录，保留其他任务。 */
  dismissByCandidateId(candidateId) {
    for (const j of [...this.jobs]) if (j.status === 'ready' && j.result?.candidate?.id === candidateId) this.dismiss(j.id);
  }
}
