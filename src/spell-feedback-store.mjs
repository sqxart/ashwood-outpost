import { createHash, randomBytes } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { sanitize } from './review-export.mjs';
import { normalizeFeedbackPayload, redactFeedbackData } from './spell-feedback.mjs';

const RECEIPT_ALPHABET = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';

function randomReceiptId() {
  const bytes = randomBytes(4);
  let tail = '';
  for (let i = 0; i < 4; i++) tail += RECEIPT_ALPHABET[bytes[i] % RECEIPT_ALPHABET.length];
  return `FB-${tail}`;
}

export function feedbackDirForDataDir(dataDir) {
  return join(dataDir, 'feedback');
}

export function hashFeedbackIp(ip, salt = '') {
  if (!ip) return '';
  return createHash('sha256').update(`${salt}:${String(ip)}`).digest('hex').slice(0, 16);
}

function appendJsonlLine(filePath, record) {
  mkdirSync(join(filePath, '..'), { recursive: true });
  appendFileSync(filePath, `${JSON.stringify(record)}\n`, 'utf8');
}

/** 将玩家提交的反馈脱敏后追加写入全局 data/feedback/spell-feedback.jsonl。 */
export function appendFeedbackRecord(dataDir, rawPayload, { ip = '', salt = '', receiptId = randomReceiptId() } = {}) {
  const normalized = normalizeFeedbackPayload(rawPayload);
  const cleaned = sanitize(redactFeedbackData(normalized));
  const record = {
    id: receiptId,
    ts: cleaned.ts || new Date().toISOString(),
    ...(ip ? { ipHash: hashFeedbackIp(ip, salt) } : {}),
    ...cleaned,
  };
  const filePath = join(feedbackDirForDataDir(dataDir), 'spell-feedback.jsonl');
  appendJsonlLine(filePath, record);
  return { id: receiptId, filePath, record };
}

/** 静默追加一条脱敏后的造法遥测或留存标签记录到 forge-telemetry.jsonl。 */
export function appendForgeTelemetry(dataDir, rawRecord) {
  if (!dataDir || !rawRecord || typeof rawRecord !== 'object') return null;
  const cleaned = sanitize(redactFeedbackData({
    ts: rawRecord.ts || new Date().toISOString(),
    ...rawRecord,
  }));
  const filePath = join(feedbackDirForDataDir(dataDir), 'forge-telemetry.jsonl');
  appendJsonlLine(filePath, cleaned);
  return { filePath, record: cleaned };
}

function readJsonSafe(filePath) {
  try {
    if (!existsSync(filePath)) return null;
    return JSON.parse(readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

function extractRevisionSource(genDir, rev) {
  const data = readJsonSafe(join(genDir, 'revisions', `${rev}.json`));
  return typeof data?.source === 'string' ? data.source : '';
}

function extractUsageMeta(dataDir, jobId) {
  const usageFile = join(dataDir, 'usage.jsonl');
  if (!jobId || !existsSync(usageFile)) return { provider: '', model: '', latencyMs: 0 };
  let provider = '', model = '', latencyMs = 0;
  try {
    const lines = readFileSync(usageFile, 'utf8').split(/\r?\n/);
    for (const line of lines) {
      if (!line.trim()) continue;
      let row;
      try { row = JSON.parse(line); } catch { continue; }
      if (row?.jobId !== jobId) continue;
      if (typeof row.provider === 'string' && row.provider && row.provider !== 'byok') provider = row.provider;
      else if (row.provider === 'byok') provider = 'byok';
      if (typeof row.model === 'string' && row.model) model = row.model;
      if (Number.isFinite(Number(row.elapsedMs))) latencyMs += Math.max(0, Number(row.elapsedMs));
    }
  } catch { /* 用量日志读取失败不影响主流程 */ }
  return { provider, model, latencyMs: Math.round(latencyMs) };
}

/** 从服务端 Research 任务终态及 generated/<id> 目录提取脱敏遥测，静默写入 forge-telemetry.jsonl。 */
export function recordResearchTelemetry(dataDir, job, generatedRoot = join(dataDir, 'generated')) {
  if (!dataDir || !job || typeof job !== 'object') return null;
  try {
    const genDir = job.generationId ? join(generatedRoot, job.generationId) : null;
    const rev1Source = genDir ? extractRevisionSource(genDir, 1) : '';
    const rev2Source = genDir ? extractRevisionSource(genDir, 2) : '';
    const candidate = job.result?.candidate || (genDir ? readJsonSafe(join(genDir, 'module.json')) : null);
    const failure = genDir ? readJsonSafe(join(genDir, 'failure.json')) : null;
    const blocker = genDir ? readJsonSafe(join(genDir, 'blocker.json')) : null;
    let round1Error = '';
    if (genDir) {
      const report1 = readJsonSafe(join(genDir, 'reports', 'trial-1.json'));
      const errs = report1?.report?.errors || report1?.errors || [];
      if (Array.isArray(errs) && errs.length) round1Error = errs.map(e => typeof e === 'string' ? e : (e?.message || '')).filter(Boolean).join('；').slice(0, 400);
      else if (report1?.report?.behaviorCheck?.passed === false) round1Error = String(report1.report.behaviorCheck.detail || '').slice(0, 400);
    }
    if (!round1Error && job.status !== 'ready') {
      round1Error = String(job.error || failure?.error || blocker?.reason || '').slice(0, 400);
    }
    const usageMeta = extractUsageMeta(dataDir, job.id);
    const elapsed = Number(candidate?.inspector?.elapsedMs);
    const latencyMs = Number.isFinite(elapsed) && elapsed > 0 ? Math.round(elapsed) : usageMeta.latencyMs;
    const finalSource = typeof candidate?.source === 'string' ? candidate.source : (rev2Source || rev1Source || '');
    const record = {
      event: 'forge_telemetry',
      id: String(job.id || ''),
      ts: new Date().toISOString(),
      prompt: String(job.request || '').slice(0, 400),
      mode: String(job.mode || 'create'),
      tier: Number.isInteger(job.tier) ? job.tier : 2,
      forbidden: candidate?.forbidden === true,
      provider: usageMeta.provider || 'server',
      model: usageMeta.model || '',
      latencyMs,
      round1Raw: rev1Source,
      round1Error,
      round2Raw: rev2Source || '',
      finalSource,
      healKind: job.result?.healKind || null,
      passed: job.status === 'ready',
      trialSummary: job.result?.trial?.passedTrials ? { passedCount: job.result.trial.passedTrials.length } : (candidate?.inspector ? { rounds: candidate.inspector.rounds, revisions: candidate.inspector.revisions } : null),
      spellId: candidate?.id || null,
    };
    return appendForgeTelemetry(dataDir, record);
  } catch {
    return null;
  }
}
