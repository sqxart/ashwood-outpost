export const SPELL_FEEDBACK_PREFIX = 'AWFB1:';
export const SPELL_FEEDBACK_NOTE_LIMIT = 80;
export const SPELL_FEEDBACK_CODE_MAX = 8000;
export const SPELL_FEEDBACK_DECOMPRESSED_MAX = 32768;

export const SPELL_FEEDBACK_TAGS = Object.freeze([
  Object.freeze({ id: 'forge_failed', label: '生成失败 / 报错', shortLabel: '生成失败' }),
  Object.freeze({ id: 'unsupported_mechanic', label: '提示不支持，希望加入该机制', shortLabel: '机制缺失' }),
  Object.freeze({ id: 'effect_mismatch', label: '实际效果与描述不符', shortLabel: '效果不符' }),
  Object.freeze({ id: 'combat_feel', label: '打不中 / 数值刮痧 / 手感奇怪', shortLabel: '实战手感' }),
]);

const TAG_MAP = new Map(SPELL_FEEDBACK_TAGS.map(item => [item.id, item]));
const ALLOWED_MODES = new Set(['create', 'revise', 'reforge', 'fusion', 'offline', 'blocks', 'codex', 'library', 'trial', '']);
const ALLOWED_CHANNELS = new Set(['toy_llm', 'offline', 'blocks', 'byok', 'server', 'local', 'external', 'library', '']);
const ALLOWED_ENTRIES = new Set(['fallback', 'result', 'library', 'job', 'manual', '']);
const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const SENSITIVE_KEY_RE = /^(?:api[_-]?key|base[_-]?url|authorization|auth|cookie|set[_-]?cookie|token|access[_-]?token|refresh[_-]?token|session[_-]?token|export[_-]?tokens?|byok|secret|password|passwd|credential|ashwood[_-]?sid|headers?|private[_-]?key|raw[_-]?ip|client[_-]?ip|remote[_-]?address|x[_-]?forwarded[_-]?for|data[_-]?dir|output[_-]?root|file[_-]?path|file[_-]?name|directory|env|environment|sid|bearer)$/i;
const SENSITIVE_KEY_LOOSE_RE = /(?:apikey|baseurl|authorization|cookie|ashwoodsid|password|secret|credential|byok|privatekey|accesstoken|refreshtoken|exporttoken|sessiontoken|datadir|outputroot|filepath|filename|remoteaddress|clientip|xforwardedfor)/i;

const SECRET_ASSIGN_RE = /(?:exportTokens?|api[_-]?key|base[_-]?url|ashwood_sid|authorization|cookie|set-cookie|password|passwd|secret|access[_-]?token|refresh[_-]?token|session[_-]?token|byok[_-]?key)\s*[=:]\s*(?:\[[^\]\r\n]*\]|"[^"\r\n]*"|'[^'\r\n]*'|[^\s,;)]+)/gi;
const BEARER_OR_KEY_RE = /\bBearer\s+[\w.\-~+/=]+|\bBasic\s+[A-Za-z0-9+/=]{8,}|\bsk-[A-Za-z0-9_-]{12,}|\bAIza[0-9A-Za-z_-]{20,}|\bgh[pousr]_[A-Za-z0-9]{20,}|\bgithub_pat_[A-Za-z0-9_]{20,}|\bAKIA[0-9A-Z]{16}\b/gi;
const WIN_PATH_RE = /(?:[A-Za-z]:[\\/]|\\\\)[^\s"'<>`]+/g;
const UNIX_PATH_RE = /(?<![\w:/])\/(?:Users|home|root|etc|var|opt|srv|mnt|media|tmp|private|workspace|app)\/[^\s"'<>`]+/gi;
const IPV4_RE = /(?<![\w.])(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})(?![\w.])/g;
const IPV6_RE = /(?<![\w:])(?:[0-9a-f]{1,4}:){2,7}[0-9a-f]{1,4}(?![\w:])/gi;
const URL_WITH_CREDS_OR_API_RE = /\bhttps?:\/\/(?:[^\s/@]+@)?[^\s"'<>`]+/gi;

export function isSensitiveFeedbackKey(key) {
  const name = String(key ?? '');
  if (!name) return false;
  if (UNSAFE_KEYS.has(name) || SENSITIVE_KEY_RE.test(name)) return true;
  const compact = name.replace(/[^a-z0-9]/gi, '');
  return SENSITIVE_KEY_LOOSE_RE.test(compact) || compact.toLowerCase() === 'token' || compact.toLowerCase() === 'ip';
}

/** 清理文本中的密钥、凭据、本机路径、URL 与原始 IP。 */
export function redactFeedbackText(value, limit = 0) {
  if (value == null) return '';
  let text = String(value).replace(/\u0000/g, '');
  text = text
    .replace(SECRET_ASSIGN_RE, '〔凭证已隐去〕')
    .replace(BEARER_OR_KEY_RE, '〔凭证已隐去〕')
    .replace(URL_WITH_CREDS_OR_API_RE, '〔地址已隐去〕')
    .replace(WIN_PATH_RE, '〔路径已隐去〕')
    .replace(UNIX_PATH_RE, '〔路径已隐去〕')
    .replace(IPV4_RE, (full, a, b, c, d) => {
      const nums = [Number(a), Number(b), Number(c), Number(d)];
      if (nums.some(n => n > 255)) return full;
      return '〔IP已隐去〕';
    })
    .replace(IPV6_RE, '〔IP已隐去〕');
  if (limit > 0 && text.length > limit) text = text.slice(0, limit);
  return text;
}

/** 递归剔除敏感字段并脱敏字符串值。 */
export function redactFeedbackData(value, depth = 0) {
  if (depth > 8 || value == null) return value;
  if (typeof value === 'string') return redactFeedbackText(value);
  if (typeof value === 'number') return Number.isFinite(value) ? value : 0;
  if (typeof value === 'boolean') return value;
  if (Array.isArray(value)) return value.slice(0, 24).map(item => redactFeedbackData(item, depth + 1));
  if (typeof value === 'object') {
    const out = {};
    for (const key of Object.keys(value)) {
      if (isSensitiveFeedbackKey(key)) continue;
      out[key] = redactFeedbackData(value[key], depth + 1);
    }
    return out;
  }
  return undefined;
}

function cleanSingleLine(value, limit) {
  return redactFeedbackText(value).replace(/\p{Cc}/gu, ' ').replace(/\s+/g, ' ').trim().slice(0, limit);
}

function cleanCode(value, limit = 2400) {
  if (typeof value !== 'string') return '';
  return redactFeedbackText(value).replace(/\r\n/g, '\n').trim().slice(0, limit);
}

function finiteNumber(value, min = -1e9, max = 1e9, fallback = 0) {
  const num = Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.min(max, Math.max(min, Math.round(num * 100) / 100));
}

function intInRange(value, min, max, fallback) {
  const num = Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(num)));
}

function normalizeBaseSpellSummary(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const name = cleanSingleLine(raw.name, 40);
  const id = cleanSingleLine(raw.id, 64);
  const element = cleanSingleLine(raw.element, 20);
  if (!name && !id) return null;
  return {
    ...(id ? { id } : {}),
    ...(name ? { name } : {}),
    ...(element ? { element } : {}),
    tier: intInRange(raw.tier, 1, 5, 2),
    ...(raw.version != null ? { version: intInRange(raw.version, 1, 999, 1) } : {}),
  };
}

function normalizeRoundErrors(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const item of raw.slice(0, 8)) {
    if (typeof item === 'string') {
      const error = cleanSingleLine(item, 220);
      if (error) out.push({ round: out.length + 1, stage: 'trial', error });
      continue;
    }
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const error = cleanSingleLine(item.error ?? item.message ?? '', 220);
    if (!error) continue;
    out.push({
      round: intInRange(item.round, 0, 99, out.length + 1),
      stage: cleanSingleLine(item.stage ?? 'trial', 24) || 'trial',
      error,
    });
  }
  return out;
}

function normalizeTrialSummary(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const damage = finiteNumber(raw.damage ?? raw.totalDamage, 0, 1e6, 0);
  const hits = intInRange(raw.hits ?? raw.uniqueTargetsHit, 0, 1e5, 0);
  const ops = intInRange(raw.ops ?? raw.totalSpawned, 0, 1e4, 0);
  const buffs = intInRange(raw.buffs ?? raw.heroBuffsApplied, 0, 1e3, 0);
  const shield = finiteNumber(raw.shield ?? raw.maxHeroShield ?? raw.heroShield, 0, 1e5, 0);
  const groundImpacts = intInRange(raw.groundImpacts, 0, 1e4, 0);
  const heroHealed = finiteNumber(raw.heroHealed, 0, 1e5, 0);
  const out = {};
  if (damage > 0 || raw.damage !== undefined || raw.totalDamage !== undefined) out.damage = damage;
  if (hits > 0 || raw.hits !== undefined || raw.uniqueTargetsHit !== undefined) out.hits = hits;
  if (ops > 0 || raw.ops !== undefined || raw.totalSpawned !== undefined) out.ops = ops;
  if (buffs > 0 || raw.buffs !== undefined || raw.heroBuffsApplied !== undefined) out.buffs = buffs;
  if (shield > 0) out.shield = shield;
  if (groundImpacts > 0) out.groundImpacts = groundImpacts;
  if (heroHealed > 0) out.heroHealed = heroHealed;
  return Object.keys(out).length ? out : null;
}

function normalizeCombatSnapshot(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const missionId = cleanSingleLine(raw.missionId ?? raw.worldId ?? '', 40);
  const activeBuffs = Array.isArray(raw.activeBuffs)
    ? raw.activeBuffs.slice(0, 8).map(item => cleanSingleLine(typeof item === 'string' ? item : item?.kind ?? item?.name ?? '', 24)).filter(Boolean)
    : [];
  const relicIds = Array.isArray(raw.relicIds)
    ? raw.relicIds.slice(0, 6).map(item => cleanSingleLine(item, 40)).filter(Boolean)
    : [];
  const out = {
    ...(missionId ? { missionId } : {}),
    ...(raw.tier != null ? { tier: intInRange(raw.tier, 0, 5, 0) } : {}),
    ...(raw.floor != null ? { floor: intInRange(raw.floor, 0, 9999, 0) } : {}),
    ...(raw.spellCasts != null ? { spellCasts: intInRange(raw.spellCasts, 0, 1e6, 0) } : {}),
    ...(raw.spellHits != null ? { spellHits: intInRange(raw.spellHits, 0, 1e6, 0) } : {}),
    ...(raw.spellDamage != null ? { spellDamage: finiteNumber(raw.spellDamage, 0, 1e7, 0) } : {}),
    ...(activeBuffs.length ? { activeBuffs } : {}),
    ...(relicIds.length ? { relicIds } : {}),
  };
  return Object.keys(out).length ? out : null;
}

/** 获取反馈标签中文说明。 */
export function getFeedbackTagMeta(tagId) {
  return TAG_MAP.get(tagId) || TAG_MAP.get('effect_mismatch');
}

/** 严格校验并标准化法术反馈对象，拒绝原型污染并剔除全部密钥与本机路径/IP。 */
export function normalizeFeedbackPayload(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('反馈内容必须是普通对象');
  }
  const proto = Object.getPrototypeOf(raw);
  if (proto !== Object.prototype && proto !== null) {
    throw new Error('反馈内容必须是普通对象');
  }
  for (const key of Reflect.ownKeys(raw)) {
    if (UNSAFE_KEYS.has(key)) throw new Error('反馈内容包含非法字段');
  }
  const tag = String(raw.tag || '').trim();
  if (!TAG_MAP.has(tag)) throw new Error('请选择有效的反馈类型');

  const modeRaw = cleanSingleLine(raw.mode ?? 'create', 24);
  const mode = ALLOWED_MODES.has(modeRaw) ? (modeRaw || 'create') : 'create';
  const channelRaw = cleanSingleLine(raw.channel ?? '', 24);
  const channel = ALLOWED_CHANNELS.has(channelRaw) ? channelRaw : '';
  const entryRaw = cleanSingleLine(raw.entrySource ?? '', 24);
  const entrySource = ALLOWED_ENTRIES.has(entryRaw) ? entryRaw : '';

  const rawSource = cleanCode(raw.rawSource ?? '', 3000);
  const finalSource = cleanCode(raw.finalSource ?? '', 3000);
  const baseSpellSummary = normalizeBaseSpellSummary(raw.baseSpellSummary);
  const roundErrors = normalizeRoundErrors(raw.roundErrors);
  const trialSummary = normalizeTrialSummary(raw.trialSummary);
  const combatSnapshot = normalizeCombatSnapshot(raw.combatSnapshot);
  const healKind = cleanSingleLine(raw.healKind ?? '', 40);
  const errorCode = cleanSingleLine(raw.errorCode ?? '', 40);
  const ts = cleanSingleLine(raw.ts ?? new Date().toISOString(), 40);

  return {
    schemaVersion: 1,
    tag,
    note: cleanSingleLine(raw.note ?? '', SPELL_FEEDBACK_NOTE_LIMIT),
    prompt: cleanSingleLine(raw.prompt ?? '', 400),
    mode,
    tier: intInRange(raw.tier, 0, 5, 2),
    forbidden: raw.forbidden === true,
    channel,
    version: intInRange(raw.version, 1, 999, 1),
    spellId: cleanSingleLine(raw.spellId ?? '', 80),
    spellName: cleanSingleLine(raw.spellName ?? '', 60),
    ...(baseSpellSummary ? { baseSpellSummary } : {}),
    ...(rawSource ? { rawSource } : {}),
    ...(finalSource ? { finalSource } : {}),
    ...(healKind ? { healKind } : {}),
    ...(errorCode ? { errorCode } : {}),
    ...(roundErrors.length ? { roundErrors } : {}),
    ...(trialSummary ? { trialSummary } : {}),
    ...(combatSnapshot ? { combatSnapshot } : {}),
    ...(entrySource ? { entrySource } : {}),
    ts,
  };
}

function bytesToBase64Url(bytes) {
  let binary = '';
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
  return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/g, '');
}

function base64UrlToBytes(text) {
  if (!/^[A-Za-z0-9_-]+$/.test(text)) throw new Error('诊断码字符无效');
  const padded = text.replaceAll('-', '+').replaceAll('_', '/');
  const rem = padded.length % 4;
  const full = rem ? padded + '='.repeat(4 - rem) : padded;
  const binary = atob(full);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

async function readStreamCapped(stream, maxBytes) {
  const reader = stream.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new Error('诊断码解压后超出安全上限');
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return merged;
}

async function deflateRawBytes(bytes) {
  if (typeof globalThis.CompressionStream !== 'function') {
    throw new Error('当前环境不支持 deflate-raw 压缩');
  }
  const stream = new globalThis.CompressionStream('deflate-raw');
  const writer = stream.writable.getWriter();
  const writePromise = writer.write(bytes).then(() => writer.close());
  const readPromise = readStreamCapped(stream.readable, SPELL_FEEDBACK_DECOMPRESSED_MAX);
  const [, compressed] = await Promise.all([writePromise, readPromise]);
  return compressed;
}

async function inflateRawBytes(bytes) {
  if (typeof globalThis.DecompressionStream !== 'function') {
    throw new Error('当前环境不支持 deflate-raw 解压');
  }
  const stream = new globalThis.DecompressionStream('deflate-raw');
  const writer = stream.writable.getWriter();
  const writePromise = writer.write(bytes).then(() => writer.close()).catch(error => {
    throw new Error(`诊断码解压失败：${error?.message || '数据损坏'}`);
  });
  const readPromise = readStreamCapped(stream.readable, SPELL_FEEDBACK_DECOMPRESSED_MAX);
  const [, plain] = await Promise.all([writePromise, readPromise]);
  return plain;
}

function toCompactPayload(normalized, sourceCap = 1200) {
  const rs = normalized.rawSource ? normalized.rawSource.slice(0, sourceCap) : '';
  const fs = normalized.finalSource ? normalized.finalSource.slice(0, sourceCap) : '';
  const same = Boolean(rs && fs && rs === fs);
  const compact = {
    v: 1,
    tg: normalized.tag,
    ...(normalized.note ? { n: normalized.note } : {}),
    ...(normalized.prompt ? { p: normalized.prompt.slice(0, 200) } : {}),
    ...(normalized.mode && normalized.mode !== 'create' ? { m: normalized.mode } : {}),
    t: normalized.tier,
    ...(normalized.forbidden ? { fb: 1 } : {}),
    ...(normalized.channel ? { ch: normalized.channel } : {}),
    ...(normalized.version > 1 ? { ver: normalized.version } : {}),
    ...(normalized.spellId ? { id: normalized.spellId } : {}),
    ...(normalized.spellName ? { sn: normalized.spellName } : {}),
    ...(normalized.baseSpellSummary ? { bs: normalized.baseSpellSummary } : {}),
    ...(rs ? { rs } : {}),
    ...(fs && !same ? { fs } : {}),
    ...(same ? { sm: 1 } : {}),
    ...(normalized.healKind ? { hk: normalized.healKind } : {}),
    ...(normalized.errorCode ? { ec: normalized.errorCode } : {}),
    ...(normalized.roundErrors?.length ? { re: normalized.roundErrors } : {}),
    ...(normalized.trialSummary ? { ts: normalized.trialSummary } : {}),
    ...(normalized.combatSnapshot ? { cs: normalized.combatSnapshot } : {}),
    ...(normalized.entrySource ? { es: normalized.entrySource } : {}),
    ...(normalized.ts ? { at: normalized.ts } : {}),
  };
  return compact;
}

function fromCompactPayload(compact) {
  if (!compact || typeof compact !== 'object' || Array.isArray(compact)) {
    throw new Error('诊断码内容不是有效对象');
  }
  if (compact.v !== 1) throw new Error('诊断码版本不受支持');
  const rawSource = typeof compact.rs === 'string' ? compact.rs : '';
  const finalSource = compact.sm === 1 ? rawSource : (typeof compact.fs === 'string' ? compact.fs : '');
  return normalizeFeedbackPayload({
    tag: compact.tg,
    note: compact.n ?? '',
    prompt: compact.p ?? '',
    mode: compact.m ?? 'create',
    tier: compact.t ?? 2,
    forbidden: compact.fb === 1 || compact.fb === true,
    channel: compact.ch ?? '',
    version: compact.ver ?? 1,
    spellId: compact.id ?? '',
    spellName: compact.sn ?? '',
    baseSpellSummary: compact.bs ?? null,
    rawSource,
    finalSource,
    healKind: compact.hk ?? '',
    errorCode: compact.ec ?? '',
    roundErrors: compact.re ?? [],
    trialSummary: compact.ts ?? null,
    combatSnapshot: compact.cs ?? null,
    entrySource: compact.es ?? '',
    ts: compact.at ?? '',
  });
}

/** 将标准化反馈对象压缩编码为 AWFB1:<base64url(deflate-raw(json))> 短码。 */
export async function encodeSpellFeedbackCode(rawPayload) {
  const normalized = normalizeFeedbackPayload(rawPayload);
  const encoder = new TextEncoder();
  const caps = [1400, 700, 280, 0];
  let lastCode = '';
  for (const cap of caps) {
    const compact = toCompactPayload(normalized, cap);
    const jsonBytes = encoder.encode(JSON.stringify(compact));
    const deflated = await deflateRawBytes(jsonBytes);
    const code = `${SPELL_FEEDBACK_PREFIX}${bytesToBase64Url(deflated)}`;
    lastCode = code;
    if (code.length <= SPELL_FEEDBACK_CODE_MAX) return code;
  }
  throw new Error(`诊断码超出长度上限 (${lastCode.length} > ${SPELL_FEEDBACK_CODE_MAX})`);
}

/** 从纯文本或混杂评论区粘贴内容中提取全部 AWFB1: 诊断码字面量。 */
export function findSpellFeedbackCodes(text) {
  if (typeof text !== 'string' || !text) return [];
  const matches = text.match(/AWFB1:[A-Za-z0-9_-]{8,}/g) || [];
  return [...new Set(matches)];
}

/** 解码单个 AWFB1: 诊断码，返回脱敏并校验后的反馈对象。 */
export async function decodeSpellFeedbackCode(input) {
  if (typeof input !== 'string') throw new Error('诊断码必须是文本');
  const candidate = input.trim().startsWith(SPELL_FEEDBACK_PREFIX)
    ? input.trim().split(/\s/)[0]
    : findSpellFeedbackCodes(input)[0];
  if (!candidate || !candidate.startsWith(SPELL_FEEDBACK_PREFIX)) {
    throw new Error('未找到以 AWFB1: 开头的诊断码');
  }
  if (candidate.length > SPELL_FEEDBACK_CODE_MAX) {
    throw new Error('诊断码超出允许长度');
  }
  const encoded = candidate.slice(SPELL_FEEDBACK_PREFIX.length);
  let compressed;
  try {
    compressed = base64UrlToBytes(encoded);
  } catch {
    throw new Error('诊断码格式错误或已截断');
  }
  const plain = await inflateRawBytes(compressed);
  let parsed;
  try {
    parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(plain));
  } catch {
    throw new Error('诊断码内容不是有效的 UTF-8 JSON');
  }
  return fromCompactPayload(parsed);
}

/** 从混杂文本中批量解码所有合法诊断码，并收集无效项原因。 */
export async function extractSpellFeedbackCodes(text) {
  const tokens = findSpellFeedbackCodes(text);
  const decoded = [];
  const errors = [];
  for (const code of tokens) {
    try {
      const payload = await decodeSpellFeedbackCode(code);
      decoded.push({ code, payload });
    } catch (error) {
      errors.push({ code: code.slice(0, 32), error: error?.message || '解码失败' });
    }
  }
  return { decoded, errors };
}

/** 生成 3 行可读摘要 + AWFB1 诊断码，不含外部链接或内部路径。 */
export function formatSpellFeedbackReport(rawPayload, code) {
  const p = normalizeFeedbackPayload(rawPayload);
  const tagMeta = getFeedbackTagMeta(p.tag);
  const name = p.spellName || '未命名';
  const promptSummary = (p.prompt || '（未填写描述）').slice(0, 72);
  const line1 = `【灰林造法反馈】[${tagMeta.label}] ${name} (v${p.version} · T${p.tier} · 禁忌:${p.forbidden ? '开' : '关'})`;
  const line2 = `描述：${promptSummary}`;
  const notePart = p.note ? `补充：${p.note} ` : '';
  const line3 = `${notePart}诊断码：${code}`;
  return `${line1}\n${line2}\n${line3}`;
}
