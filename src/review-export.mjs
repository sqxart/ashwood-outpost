import { publicJobError } from './public-job-error.mjs';
import { JobScheduler } from './job-ledger.mjs';
import { lstatSync, readFileSync, readdirSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { Worker, parentPort, workerData } from 'node:worker_threads';
import { createReadStream } from 'node:fs';
import { createInterface } from 'node:readline';

const list = value => Array.isArray(value) ? value : [];
const pick = (value, keys) => Object.fromEntries(keys.filter(key => value?.[key] !== undefined).map(key => [key, value[key]]));
const number = value => Number.isFinite(Number(value)) ? Math.max(0, Number(value)) : 0;
const sensitive = key => /(?:exporttokens?|apikey|authorization|cookie|ashwoodsid|password|secret|credential|byok|headers?|promptrequest|environment|^env$|accessToken|refreshToken|outputroot|datadir|filename|filepath|directory|privatekey|^token$|sessiontoken|^sid$|^bearer$)/i.test(key.replace(/[^a-z0-9]/gi, ''));

/** 收集凭证值，避免它们以错误文本或源码注释的形式再次出现。 */
function findSecrets(value, secrets = new Set()) {
  if (!value || typeof value !== 'object') return secrets;
  const remember = item => {
    if (typeof item === 'string' && item) secrets.add(item);
    else if (Array.isArray(item)) item.forEach(remember);
    else if (item && typeof item === 'object') Object.values(item).forEach(remember);
  };
  for (const [key, item] of Object.entries(value)) {
    if (sensitive(key)) remember(item);
    else findSecrets(item, secrets);
  }
  return secrets;
}

/** 导出边界再次脱敏；不读取环境变量，也不向调用者返回文件系统错误。 */
export function sanitize(value, secrets = findSecrets(value)) {
  if (typeof value === 'string') {
    let text = value;
    for (const secret of [...secrets].sort((a, b) => b.length - a.length)) text = text.split(secret).join('〔已隐去〕');
    return text
      .replace(/(?:exportTokens?|api[_-]?key|ashwood_sid|authorization|password|secret|access[_-]?token)\s*[=:]\s*(?:\[[^\]\r\n]*\]|"[^"\r\n]*"|'[^'\r\n]*'|[^\s,;]+)/gi, '〔凭证已隐去〕')
      .replace(/\bBearer\s+[\w.\-]+|\bsk-[\w-]+/gi, '〔凭证已隐去〕')
      .replace(/(?:[a-z]:[\\/]|\\\\)[^\s"'<>`]+|(?<![\w:])\/(?:[\p{L}\p{N}_.-]+\/)+[\p{L}\p{N}_.\/-]*/giu, '〔路径已隐去〕');
  }
  if (Array.isArray(value)) return value.map(item => sanitize(item, secrets));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value)
    .filter(([key]) => !sensitive(key) && !['__proto__', 'constructor', 'prototype'].includes(key))
    .map(([key, item]) => [sanitize(key, secrets), sanitize(item, secrets)]));
  return value;
}

/** 每级拒绝符号链接和 Junction；只访问明确的会话相对路径。 */
function scopedReader(dataDir, secrets) {
  const root = typeof dataDir === 'string' && dataDir ? path.resolve(dataDir) : null;
  function safe(relative) {
    if (!root) return null;
    try {
      if (!lstatSync(root).isDirectory() || lstatSync(root).isSymbolicLink()) return null;
      const target = path.resolve(root, relative);
      const rel = path.relative(root, target);
      if (rel.startsWith('..') || path.isAbsolute(rel)) return null;
      let current = root;
      for (const part of rel.split(path.sep).filter(Boolean)) {
        current = path.join(current, part);
        if (lstatSync(current).isSymbolicLink()) return null;
      }
      const resolved = path.relative(realpathSync(root), realpathSync(target));
      return resolved.startsWith('..') || path.isAbsolute(resolved) ? null : target;
    } catch { return null; }
  }
  const json = relative => {
    try {
      const target = safe(relative);
      if (!target || !lstatSync(target).isFile()) return null;
      const value = JSON.parse(readFileSync(target, 'utf8'));
      findSecrets(value, secrets);
      return value;
    } catch { return null; }
  };
  const entries = relative => {
    try {
      const target = safe(relative);
      return target ? readdirSync(target, { withFileTypes: true }).filter(e => !e.isSymbolicLink()) : [];
    } catch { return []; }
  };
  return { root, safe, json, entries };
}

const candidateSummary = candidate => candidate && typeof candidate === 'object'
  ? pick(candidate, ['id', 'name', 'tier', 'manaCost', 'cooldown', 'duration', 'description', 'element', 'fusionElements', 'source', 'inspector']) : null;

/** 均匀采样，保留首尾与时间轴；保留回放需要的坐标和实体字段。 */
function traceSummaryFrames(trace) {
  const frames = list(trace);
  const sampled = frames.length > 300 ? Array.from({ length: 300 }, (_, i) => frames[Math.round(i * (frames.length - 1) / 299)]) : frames;
  const entity = value => pick(value, ['id', 'kind', 'tag', 'name', 'team', 'element', 'x', 'y', 'z', 'vx', 'vy', 'vz', 'radius', 'until', 'startedAt', 'hp', 'maxHp', 'shield', 'damage', 'amount', 'text', 'angle', 'length', 'width', 'pull', 'overcharged', 'exposure', 'surfaceId', 'combo']);
  return sampled.map(frame => ({ time: number(frame?.time), hero: frame?.hero ? entity(frame.hero) : null,
    ...Object.fromEntries(['enemies', 'projectiles', 'fields', 'markers', 'effects'].map(key => [key, list(frame?.[key] ?? frame?.combat?.[key]).map(entity)])) }));
}

function reportSummary(value, withTrace = false) {
  if (!value || typeof value !== 'object') return null;
  const report = value.report || value;
  return { ...pick(report, ['id', 'passed', 'description', 'errors', 'metrics', 'checks', 'sourceHash']),
    scenario: pick(report.scenario || value.scenario, ['id', 'name', 'kind', 'duration']),
    ...(withTrace ? { trace: traceSummaryFrames(report.trace) } : {}),
    ...(Array.isArray(report.scenarios) ? { scenarios: report.scenarios.map(r => reportSummary(r, withTrace)) } : {}),
    ...(Array.isArray(report.reports) ? { reports: report.reports.map(r => reportSummary(r, withTrace)) } : {}) };
}

function verificationSummary(value) {
  if (!value || typeof value !== 'object') return null;
  return { ...pick(value, ['passed', 'isolated', 'agentVerified', 'tier', 'description', 'agentSummary', 'requirements', 'assumptions', 'revision', 'metrics', 'checks']),
    reports: list(value.reports).map(r => reportSummary(r)),
    intentCases: list(value.intentCases).map(r => reportSummary(r)) };
}

function summarizeTrace(value) {
  const rows = list(value?.trace ?? value);
  const tools = rows.filter(row => typeof row?.tool === 'string').map(row => ({ round: number(row.round), tool: row.tool }));
  return { rounds: Math.max(number(value?.rounds), ...rows.map(row => number(row?.round)), 0),
    revisions: number(value?.revision ?? value?.revisions), toolCalls: tools };
}

/** 用调用 ID 合并开始与结束记录，在归集前应用会话过滤。 */
function addUsageLine(calls,line,sessionKey){
  let row;
  try { row=JSON.parse(line); } catch { return; }
  if(!row||typeof row.id!=='string'||!row.id||row.kind==='job-start'||(sessionKey&&row.sessionKey!==sessionKey))return;
  const prev=calls.get(row.id);
  const terminal=record=>['completed','failed'].includes(record?.status);
  if(terminal(prev)&&!terminal(row))return;
  calls.set(row.id,{...prev,...row,usage:row.usage??prev?.usage??null});
}
/** 汇总已按作用域过滤并去重的调用。 */
function summarizeUsage(calls) {
  const zero = () => ({ totalCalls: 0, completedCalls: 0, failedCalls: 0, inputTokens: 0, outputTokens: 0, totalTokens: 0, elapsedMs: 0 });
  const total = { ...zero(), byModel: Object.create(null), byTaskKind: Object.create(null), recentCalls: [] };
  for (const row of calls.values()) {
    const raw = row.usage || {};
    const inputTokens = number(raw.input_tokens ?? raw.prompt_tokens ?? raw.inputTokens);
    const outputTokens = number(raw.output_tokens ?? raw.completion_tokens ?? raw.outputTokens);
    const usage = { input_tokens: inputTokens, output_tokens: outputTokens, total_tokens: number(raw.total_tokens ?? raw.totalTokens) || inputTokens + outputTokens };
    const call = { ...pick(row, ['id', 'jobId', 'provider', 'model', 'taskKind', 'status', 'elapsedMs', 'startedAt']), usage };
    const modelKey = `${row.provider || '未知厂商'}/${row.model || '未知模型'}`;
    const taskKey = row.taskKind || 'ability';
    for (const bucket of [total, total.byModel[modelKey] ??= zero(), total.byTaskKind[taskKey] ??= zero()]) {
      bucket.totalCalls++;
      bucket.completedCalls += row.status === 'completed' ? 1 : 0;
      bucket.failedCalls += row.status === 'failed' ? 1 : 0;
      bucket.inputTokens += inputTokens;
      bucket.outputTokens += outputTokens;
      bucket.totalTokens += usage.total_tokens;
      bucket.elapsedMs += number(row.elapsedMs);
    }
    total.recentCalls.push(call);
  }
  total.recentCalls.sort((a, b) => String(b.startedAt || '').localeCompare(String(a.startedAt || '')));
  total.recentCalls = total.recentCalls.slice(0, 100);
  return total;
}

/** 只有显式绑定会话的导出可读取外置共享日志。 */
function usageTarget(reader,key,usageFile){
  if(!reader.root)return null;
  const target=usageFile?path.resolve(usageFile):path.join(reader.root,'usage.jsonl');
  const rel=path.relative(reader.root,target);
  try{
    const allowed=rel.startsWith('..')||path.isAbsolute(rel)
      ?key&&!lstatSync(target).isSymbolicLink()&&realpathSync(target)===target:reader.safe(rel);
    return allowed&&lstatSync(target).isFile()?target:null;
  }catch{return null;}
}
/** 聚合当前会话五类证据。外部共享用量文件必须提供会话键才能读取。 */
export function collectReviewBundle(options = {}) {return buildReviewBundle(options);}
/** 使用相同的脱敏器与投影构造同步或后台导出的证据包。 */
function buildReviewBundle(options,usageCalls) {
  const {dataDir,sessionKey=null,usageFile=null,maxGenerated=50}=options;
  const key = typeof sessionKey === 'string' && sessionKey.trim() ? sessionKey : null;
  const secrets = new Set();
  const reader = scopedReader(dataDir, secrets);
  const ledger = reader.json('jobs.json') || {};
  const research = reader.json('research.json');
  const jobs = Array.isArray(research) ? research : Array.isArray(research?.jobs) ? research.jobs : research?.id ? [research] : [];
  const researchJobs = jobs.filter(j => j && typeof j === 'object').map(j => ({
    ...pick(j, ['id', 'mode', 'request', 'tags', 'tier', 'status', 'stage', 'error', 'generationId', 'createdAt', 'updatedAt']),
    ...(j.error ? { error: publicJobError(j.error) } : {}),
    ...(['failed','interrupted'].includes(j.status) ? { stage: publicJobError(j.error || j.stage) } : {}),
    elapsedMs: number(j.elapsedMs ?? j.result?.candidate?.inspector?.elapsedMs ?? j.candidate?.inspector?.elapsedMs),
    candidate: candidateSummary(j.result?.candidate ?? j.candidate), verification: verificationSummary(j.result?.trial ?? j.verification),
  }));
  const cap = Math.min(50, Math.max(0, Number.isFinite(Number(maxGenerated)) ? Math.floor(Number(maxGenerated)) : 50));
  const leaves = reader.entries('generated').filter(e => e.isDirectory()).flatMap(e =>
    e.name === 'blueprints' ? reader.entries('generated/blueprints').filter(child => child.isDirectory())
      .map(child => path.join('generated','blueprints',child.name)) : [path.join('generated',e.name)]);
  const dirs = leaves.flatMap(relative => {
    const target = reader.safe(relative);
    try { return target ? [{ relative, name: path.basename(relative), mtime: lstatSync(target).mtimeMs }] : []; } catch { return []; }
  }).sort((a, b) => b.mtime - a.mtime || a.name.localeCompare(b.name)).slice(0, cap);
  const generated = dirs.map(dir => {
    const get = file => reader.json(path.join(dir.relative, file));
    const module = get('module.json'), response = get('response.json');
    const trials = reader.entries(path.join(dir.relative, 'reports')).filter(e => e.isFile() && /^trial-.*\.json$/.test(e.name))
      .sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }))
      .map(e => reportSummary(get(path.join('reports', e.name)), true)).filter(Boolean);
    const failure = pick(get('failure.json'), ['code', 'revision', 'error']);
    if (Object.hasOwn(failure, 'error')) failure.error = publicJobError(failure.error);
    return { generationId: dir.name, request: pick(get('request.json'), ['jobId', 'request', 'tier', 'mode', 'taskKind']),
      candidate: candidateSummary(module || response ? { ...(module?.candidate ?? module), ...(response?.candidate ?? response) } : null),
      verification: verificationSummary(get('verification.json')),
      blocker: pick(get('blocker.json'), ['reason', 'missingCapability']), failure,
      traceSummary: summarizeTrace(get('agent-trace.json')), trialReports: trials };
  });
  const evolutionKeys = ['id', 'stationId', 'worldId', 'triggerSig', 'adaptations', 'v1Name', 'v2Candidate', 'diffSummary', 'trialReport', 'createdAt'];
  const evolutions = reader.entries('evolutions').filter(e => e.isFile() && e.name.endsWith('.json')).map(e => reader.json(path.join('evolutions', e.name)))
    .filter(value => value && typeof value === 'object').map(value => ({ ...Object.fromEntries(evolutionKeys.map(k => [k, value[k] ?? null])),
      v2Candidate: candidateSummary(value.v2Candidate), trialReport: reportSummary(value.trialReport, true) }))
    .sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
  const calls=usageCalls??new Map();
  if(!usageCalls){
    const target=usageTarget(reader,key,usageFile);
    if(target)try{
      for(const line of readFileSync(target,'utf8').split(/\r?\n/))addUsageLine(calls,line,key);
    }catch{/* 日志可能正在轮换。 */}
  }
  const usage=summarizeUsage(calls);
  const bundle = { schemaVersion: 1, generatedAt: new Date().toISOString(), sessionKey: key,
    summary: { researchTotal: researchJobs.length, researchReady: researchJobs.filter(j => j.status === 'ready').length,
      researchFailed: researchJobs.filter(j => j.status === 'failed').length, generatedCount: generated.length, evolutionCount: evolutions.length,
      totalCalls: usage.totalCalls, inputTokens: usage.inputTokens, outputTokens: usage.outputTokens, totalTokens: usage.totalTokens,
      quotaUsed: number(ledger.quotaUsed), vip: ledger.vip === true },
    ...(ledger.archived && { archivedLedger: pick(ledger.archived, ['jobs','calls','settled','refunded']) }),
    ledgerJobs: list(ledger.jobs).map(j => pick(j, ['id', 'kind', 'status', 'calls', 'settled', 'refunded', 'createdAt', 'updatedAt'])),
    researchJobs, generated, evolutions, usage, ...(options.v4 === undefined ? {} : { v4: options.v4 }) };
  findSecrets(options.v4, secrets);
  return sanitizeBundle(bundle, secrets);
}

function normalizeV4(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const label = (value, fallback) => typeof value === 'string' && value.trim() ? value.trim() : fallback;
  const count = value => Number.isFinite(value) ? Math.max(0, Math.trunc(value)) : 0;
  const companionKind = label(raw.companionKind, 'companion');
  const companionNames = { companion: '灰林巡修员', golem: '重装铁卫魔像', raven: '奥术星盘鸦' };
  const abyss = raw.abyss || {};
  const build = abyss.bestBuild;
  return {
    generatorVersion: label(raw.generatorVersion, 'greywood-layers-4'),
    worldKind: label(raw.worldKind, 'camp'),
    companionKind,
    companionName: label(raw.companionName, Object.hasOwn(companionNames, companionKind) ? companionNames[companionKind] : companionNames.companion),
    abyss: {
      runs: count(abyss.runs),
      bestFloor: count(abyss.bestFloor),
      totalFloorsCleared: count(abyss.totalFloorsCleared),
      bestBuild: build && typeof build === 'object' && !Array.isArray(build) ? {
        floor: count(build.floor),
        difficulty: label(build.difficulty, 'standard'),
        weapon: label(build.weapon, 'balanced'),
        boonCount: count(build.boonCount),
        relicCount: count(build.relicCount),
      } : null,
    },
  };
}

function sanitizeBundle(value, secrets) {
  const bundle = sanitize(value, secrets);
  if (bundle && Object.hasOwn(bundle, 'v4')) {
    const v4 = normalizeV4(bundle.v4);
    if (v4) bundle.v4 = v4;
    else delete bundle.v4;
  }
  return bundle;
}

/** 返回可直接作为 UTF-8 响应体发送的检视 JSON。 */
export function exportReviewJson(bundle) { return JSON.stringify(sanitizeBundle(bundle), null, 2); }

const cell = value => (typeof value === 'object' ? JSON.stringify(value) : String(value ?? '—')).replace(/\|/g, '\\|').replace(/[\r\n]+/g, ' ');
const table = (headers, rows) => [headers, headers.map(() => '---'), ...rows].map(row => `| ${row.map(cell).join(' | ')} |`).join('\n');

function v4Rows({ generatorVersion, worldKind, companionName, companionKind, abyss }) {
  const { runs, bestFloor, totalFloorsCleared, bestBuild } = abyss;
  return [
    ['生成器版本 / 模式', `${generatorVersion} / ${worldKind}`],
    ['随行伙伴形态', `${companionName} (${companionKind})`],
    ['深渊探索次数 / 累计通层', `${runs} 次 / ${totalFloorsCleared} 层`],
    ['个人最高突破层数', `${bestFloor} 层`],
    ['最优构筑摘要', bestBuild ? `难度 ${bestBuild.difficulty} · 武器 ${bestBuild.weapon} · 增幅 ${bestBuild.boonCount} 项 · 圣物 ${bestBuild.relicCount} 件` : '—'],
  ];
}

/** 生成中文运行检视报告；源码只呈现证据，绝不执行。 */
export function exportReviewMarkdown(bundle) {
  const b = sanitizeBundle(bundle), s = b.summary || {}, u = b.usage || {};
  const rate = s.researchTotal ? `${(100 * number(s.researchReady) / s.researchTotal).toFixed(1)}%` : '0%';
  const lines = ['# 灰林前哨 · 运行检视报告', '', `生成时间：${b.generatedAt || '—'}`, '', '## 会话概览与 Token 汇总', '',
    table(['任务统计', '数值'], [['研发任务', s.researchTotal || 0], ['已通过 / 失败', `${s.researchReady || 0} / ${s.researchFailed || 0}`], ['研发通过率（全部任务）', rate],
      ['生成归档 / 演化战报', `${s.generatedCount || 0} / ${s.evolutionCount || 0}`], ['AI 配额已用', s.quotaUsed || 0], ['VIP', s.vip ? '是' : '否'],
      ['模型调用', u.totalCalls || 0], ['调用完成 / 失败', `${u.completedCalls || 0} / ${u.failedCalls || 0}`], ['输入 Token', s.inputTokens || 0], ['输出 Token', s.outputTokens || 0], ['总 Token', s.totalTokens || 0]]),
    '', '## 法术研发队列与校验摘要', '', table(['任务', '模式', '状态', '请求', '耗时 ms', '校验摘要'], list(b.researchJobs).map(j => [j.id, j.mode, j.status, j.request, j.elapsedMs, j.candidate?.inspector || j.verification])),
    '', '### 代表性法术源码', ''];
  const candidates = [...list(b.researchJobs).map(j => j.candidate), ...list(b.generated).map(g => g.candidate)].filter(c => c?.source);
  const seen = new Set();
  for (const candidate of candidates) {
    if (seen.has(candidate.source) || seen.size >= 3) continue;
    seen.add(candidate.source);
    const source = candidate.source.split('\n').slice(0, 60).join('\n');
    const fence = '`'.repeat(Math.max(3, ...[...source.matchAll(/`+/g)].map(m => m[0].length + 1)));
    lines.push(`#### ${cell(candidate.name)}`, '', `校验摘要：${cell(candidate.inspector)}`, '', `${fence}js`, source, fence, '');
  }
  if (!seen.size) lines.push('当前会话没有可展示的法术源码。', '');
  lines.push('## 维护站演化 v1 → v2 对比表', '', table(['维护站 stationId', '适应变化 adaptations', 'v1 → v2', '变化摘要 diffSummary', '试演结果'],
    list(b.evolutions).map(e => [e.stationId, e.adaptations, `${e.v1Name || '—'} → ${e.v2Candidate?.name || '—'}`, e.diffSummary, e.trialReport?.passed === true ? '通过' : e.trialReport?.passed === false ? '未通过' : '未记录'])),
  '', '## 模型分级路由与耗时统计', '', table(['厂商 / 模型', '调用', '输入 Token', '输出 Token', '总 Token', '平均耗时 ms'], Object.entries(u.byModel || {}).map(([name, row]) => [name, row.totalCalls, row.inputTokens, row.outputTokens, row.totalTokens, row.totalCalls ? Math.round(row.elapsedMs / row.totalCalls) : 0])),
  '', table(['任务类型', '调用', '总 Token'], Object.entries(u.byTaskKind || {}).map(([kind, row]) => [kind, row.totalCalls, row.totalTokens])),
  '', '### 最近模型调用', '', table(['调用', '任务', '厂商 / 模型', '状态', '耗时 ms', '总 Token', '开始时间'], list(u.recentCalls).map(c => [c.id, c.taskKind || 'ability', `${c.provider || '—'} / ${c.model || '—'}`, c.status, c.elapsedMs, c.usage?.total_tokens, c.startedAt])), '');
  if (b.v4 && typeof b.v4 === 'object') lines.push('## V4 生态、随行伙伴与深渊档案', '', table(['项目', '当前值'], v4Rows(b.v4)), '');
  return lines.join('\n');
}

/** 将归档解析、日志聚合、脱敏和格式化放到导出线程，主模拟线程只发送结果。 */
const workerLimit = Number(process.env.ASHWOOD_MAX_REVIEW_WORKERS);
export const MAX_CONCURRENT_REVIEW_WORKERS = Number.isSafeInteger(workerLimit) && workerLimit > 0 ? workerLimit : 2;
const createReviewWorker = (options, format) => new Worker(new URL(import.meta.url), {
  workerData: { type: 'ashwood-review', options, format },
});

export function createReviewDispatcher({ maxWorkers = MAX_CONCURRENT_REVIEW_WORKERS, createWorker = createReviewWorker, maxWaiters = 16 } = {}) {
  const slots = new JobScheduler({ maxConcurrentJobs: maxWorkers });
  const pending = new Map();
  async function run(task, options, format) {
    const { signal } = task.controller;
    await slots.acquire(task, signal);
    try {
      signal.throwIfAborted();
      return await new Promise((resolve, reject) => {
        const worker = createWorker(options, format);
        const stop = () => { void worker.terminate(); };
        signal.addEventListener('abort', stop, { once: true });
        let result, failure;
        worker.once('message', message => { result = message; });
        worker.once('error', error => { failure = error; });
        worker.once('exit', code => {
          signal.removeEventListener('abort', stop);
          if (failure || code || result === undefined) reject(failure ?? new Error('检视导出中断'));
          else resolve(result);
        });
      });
    } finally { slots.release(task); }
  }
  return function reviewResponse(options, format, { signal, coalescingKey = Symbol() } = {}) {
    if (signal?.aborted) return Promise.reject(signal.reason);
    let task = pending.get(coalescingKey);
    if (task && task.waiters.size >= maxWaiters) {
      return Promise.reject(Object.assign(new Error('检视导出繁忙，请稍后再试'), { status: 503, retryAfter: 1 }));
    }
    if (!task) {
      task = { controller: new AbortController(), waiters: new Set() };
      pending.set(coalescingKey, task);
      const settle = (method, value) => {
        if (pending.get(coalescingKey) === task) pending.delete(coalescingKey);
        for (const waiter of task.waiters) {
          waiter.detach();
          waiter[method](value);
        }
        task.waiters.clear();
      };
      run(task, options, format).then(value => settle('resolve', value), error => settle('reject', error));
    }
    return new Promise((resolve, reject) => {
      const abort = () => {
        task.waiters.delete(waiter);
        reject(signal.reason);
        if (!task.waiters.size) {
          pending.delete(coalescingKey);
          task.controller.abort();
        }
      };
      const waiter = { resolve, reject, detach: () => signal?.removeEventListener('abort', abort) };
      task.waiters.add(waiter);
      signal?.addEventListener('abort', abort, { once: true });
    });
  };
}
export const reviewResponse = createReviewDispatcher();
if(parentPort&&workerData?.type==='ashwood-review'){
  const {options,format}=workerData,calls=new Map();
  const target=usageTarget(scopedReader(options.dataDir,new Set()),options.sessionKey,options.usageFile);
  if(target){
    try{
      const lines=createInterface({input:createReadStream(target,{encoding:'utf8'}),crlfDelay:Infinity});
      for await(const line of lines)addUsageLine(calls,line,options.sessionKey);
    }catch(error){if(error.code!=='ENOENT')throw error;}
  }
  const bundle=buildReviewBundle(options,calls);
  parentPort.postMessage(format==='json'?exportReviewJson(bundle):exportReviewMarkdown(bundle));
}
