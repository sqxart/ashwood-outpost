import { checkToyInputSafety, isStaticToyMode } from './toy-bridge.mjs';
const { TOY_MAX_TOKENS, buildToySpellMessages, buildToyRepairMessages, extractSpellJson } = await import(
  import.meta.url.startsWith('file:') ? '../src/toy-spell-prompt.mjs' : '/shared/toy-spell-prompt.mjs'
);
const { checkContentGuard } = await import(
  import.meta.url.startsWith('file:') ? '../src/content-guard.mjs' : '/shared/content-guard.mjs'
);

/**
 * B 站 Toy `toy.llmChat` 真·AI 自由造法闭环：
 * 安全审核 → Round 1（直出 JSON）→ Worker QuickJS trial.mjs 试演 → 失败带摘要修复 1 轮（硬上限 2 轮）。
 * 任何失败均返回结构化中文提示与一键降级 0 Token 造法标记，不暴露厂商/Key/模型名。
 */

const ERROR_MESSAGES = {
  not_login: { message: '请先登录 B 站账号后再使用 AI 造法，也可直接切换极速本地造法体验。', canFallbackOffline: true },
  no_credential: { message: '当前 AI 造法通道尚未配置，已为你保留极速本地造法与符文积木。', canFallbackOffline: true },
  rate_limited: { message: '操作太频繁啦，请稍后再试，或先用极速本地造法立即生成。', canFallbackOffline: true },
  up_quota_exceeded: { message: '今日全站 AI 造法额度已用完，明日 0 点恢复；现在可立即使用极速本地造法。', canFallbackOffline: true },
  content_rejected: { message: '输入或生成内容未通过安全检测，请调整为游戏内法术描述后重试。', canFallbackOffline: true },
  invalid_key: { message: 'AI 造法通道凭证暂不可用，请稍后重试或改用极速本地造法。', canFallbackOffline: true },
  insufficient_quota: { message: 'AI 造法通道额度已耗尽，暂无法调用；请切换极速本地造法立即成术。', canFallbackOffline: true },
  model_unavailable: { message: 'AI 造法服务暂不可用，请稍后重试或切换极速本地造法。', canFallbackOffline: true },
  vendor_rate_limited: { message: 'AI 造法服务当前较忙（限流中），请稍后重试或先用极速本地造法。', canFallbackOffline: true },
  vendor_error: { message: 'AI 造法服务暂不可用，请稍后重试或切换极速本地造法。', canFallbackOffline: true },
  bad_request: { message: '本次造法请求格式不合规，请精简描述后重试或改用极速本地造法。', canFallbackOffline: true },
  safety_unavailable: { message: '安全检测服务暂不可用，本次未放行；请稍后重试或改用符文积木。', canFallbackOffline: true },
  not_supported: { message: '当前环境暂不支持 AI 造法，可一键使用极速本地造法或符文积木。', canFallbackOffline: true },
  timeout: { message: 'AI 造法响应超时，请稍后重试，或切换极速本地造法即时成术。', canFallbackOffline: true },
  invalid_output: { message: '两轮自动验术均未生成合规术式，建议简化描述或改用极速本地造法。', canFallbackOffline: true },
  unknown: { message: 'AI 造法暂时不可用，请稍后重试或切换极速本地造法。', canFallbackOffline: true },
};

const OFFICIAL_LLM_CODES = new Set([
  'no_credential',
  'not_login',
  'rate_limited',
  'up_quota_exceeded',
  'content_rejected',
  'invalid_key',
  'insufficient_quota',
  'model_unavailable',
  'vendor_rate_limited',
  'vendor_error',
  'bad_request',
]);

/** 归一化 `toy.llmChat`（优先读取官方 `error.llmCode`）与安全检测的各类错误码，返回面向玩家的清晰中文提示。 */
export function mapToyLlmError(error) {
  if (!error) return { code: 'unknown', ...ERROR_MESSAGES.unknown };
  const llmCode = typeof error?.llmCode === 'string' ? error.llmCode.trim().toLowerCase() : '';
  if (llmCode && Object.hasOwn(ERROR_MESSAGES, llmCode)) {
    const entry = ERROR_MESSAGES[llmCode];
    return { code: llmCode, message: entry.message, canFallbackOffline: entry.canFallbackOffline };
  }
  const rawCode = String(error?.code ?? error?.errCode ?? error?.reason ?? error?.status ?? '').trim().toLowerCase();
  if (rawCode && Object.hasOwn(ERROR_MESSAGES, rawCode)) {
    const entry = ERROR_MESSAGES[rawCode];
    return { code: rawCode, message: entry.message, canFallbackOffline: entry.canFallbackOffline };
  }
  const rawMsg = String(error?.message ?? error ?? '').toLowerCase();
  const hay = `${llmCode} ${rawCode} ${rawMsg}`;
  let code = 'unknown';
  if (hay.includes('not_login') || hay.includes('not login') || hay.includes('unlogin') || hay.includes('未登录')) code = 'not_login';
  else if (hay.includes('no_credential') || hay.includes('no credential') || hay.includes('未配置')) code = 'no_credential';
  else if (hay.includes('insufficient_quota') || hay.includes('欠费') || hay.includes('余额不足')) code = 'insufficient_quota';
  else if (hay.includes('up_quota_exceeded') || hay.includes('quota_exceeded') || hay.includes('今日') || hay.includes('耗尽')) code = 'up_quota_exceeded';
  else if (hay.includes('vendor_rate_limited')) code = 'vendor_rate_limited';
  else if (hay.includes('307044') || hay.includes('rate_limit') || hay.includes('rate limit') || hay.includes('too many') || hay.includes('频繁')) code = 'rate_limited';
  else if (hay.includes('content_rejected') || hay.includes('rejected') || hay.includes('敏感') || hay.includes('违规') || hay.includes('未通过安全检测')) code = 'content_rejected';
  else if (hay.includes('invalid_key')) code = 'invalid_key';
  else if (hay.includes('model_unavailable')) code = 'model_unavailable';
  else if (hay.includes('vendor_error')) code = 'vendor_error';
  else if (hay.includes('bad_request')) code = 'bad_request';
  else if (hay.includes('safety_unavailable') || hay.includes('unavailable') || hay.includes('无法完成输入安全检测')) code = 'safety_unavailable';
  else if (hay.includes('not_supported') || hay.includes('not support') || hay.includes('不支持')) code = 'not_supported';
  else if (hay.includes('timeout') || hay.includes('超时') || hay.includes('failed to fetch') || hay.includes('networkerror') || hay.includes('load failed')) code = 'timeout';
  else if (hay.includes('invalid_output') || hay.includes('两轮试演')) code = 'invalid_output';
  else if (OFFICIAL_LLM_CODES.has(llmCode)) code = llmCode;
  const entry = ERROR_MESSAGES[code] || ERROR_MESSAGES.unknown;
  return { code, message: entry.message, canFallbackOffline: entry.canFallbackOffline };
}

export async function getToyLlmAvailability(toy = globalThis.window?.toy) {
  if (!toy || typeof toy.llmChat !== 'function') {
    return { available: false, code: 'not_supported', label: '当前环境未挂载 AI 接口，可使用极速本地造法与法术殿堂' };
  }
  if (typeof toy.isSupport === 'function') {
    try {
      const ok = await toy.isSupport('llmChat');
      if (!ok) return { available: false, code: 'not_supported', label: '当前环境暂未启用 AI 造法，可使用极速本地造法' };
    } catch {
      return { available: false, code: 'not_supported', label: '当前环境暂未启用 AI 造法，可使用极速本地造法' };
    }
  }
  return { available: true, code: 'ready', label: 'AI 自由造法就绪（繁忙时自动切极速本地造法）' };
}

function readLlmContent(response) {
  if (typeof response === 'string') return response;
  if (response?.code !== undefined && Number(response.code) !== 0) {
    throw Object.assign(new Error(response.message || response.msg || String(response.code)), { code: response.code });
  }
  if (response?.error) {
    throw Object.assign(new Error(typeof response.error === 'string' ? response.error : (response.error.message || 'AI 接口异常')), {
      code: response.error?.code || response.code,
    });
  }
  const content = response?.content
    ?? response?.text
    ?? response?.data?.content
    ?? response?.data?.text
    ?? response?.choices?.[0]?.message?.content
    ?? response?.data?.choices?.[0]?.message?.content;
  if (typeof content !== 'string' || !content.trim()) {
    throw Object.assign(new Error('AI 返回内容为空'), { code: 'invalid_output' });
  }
  return content;
}

/**
 * 执行最多 2 轮 `toy.llmChat` 自由造法（硬上限 2 轮）。
 * 返回：{ ok, entry, spell, rounds, summary } 或 { ok:false, errorCode, errorMessage, canFallbackOffline:true, rounds }
 */
export async function forgeToyAiSpell({
  request,
  tier = 2,
  mode = 'create',
  baseSpell = null,
  secondarySpell = null,
  equipSlot = null,
  toy = globalThis.window?.toy,
  toyMode = isStaticToyMode(),
  trialSpell,
  maxTokens = TOY_MAX_TOKENS,
  onProgress = () => {},
} = {}) {
  const cleaned = String(request ?? '').trim();
  if (cleaned.length < 2) {
    return { ok: false, errorCode: 'empty', errorMessage: '请先输入 2 字以上的法术构思。', canFallbackOffline: true, rounds: 0 };
  }
  if (typeof trialSpell !== 'function') {
    throw new Error('缺少 Worker 沙箱试演回调 trialSpell');
  }

  // 第一道本地内容检查（零耗时，避免浪费限额）
  const localGuard = checkContentGuard(cleaned, { field: '法术构思' });
  if (!localGuard.ok) {
    return { ok: false, errorCode: 'content_rejected', errorMessage: localGuard.message, canFallbackOffline: true, rounds: 0 };
  }

  const avail = await getToyLlmAvailability(toy);
  if (!avail.available) {
    const mapped = mapToyLlmError({ code: avail.code });
    return { ok: false, errorCode: mapped.code, errorMessage: mapped.message, canFallbackOffline: true, rounds: 0 };
  }

  // 第二道官方 checkInputSafety（unavailable 严禁放行）
  onProgress('正在进行输入安全检测…');
  try {
    await checkToyInputSafety(cleaned, { scene: 'spell_create', toy, toyMode });
  } catch (error) {
    const mapped = mapToyLlmError(error);
    return { ok: false, errorCode: mapped.code, errorMessage: mapped.message, canFallbackOffline: true, rounds: 0 };
  }

  const cappedTokens = Math.max(256, Math.min(TOY_MAX_TOKENS, Math.floor(Number(maxTokens) || TOY_MAX_TOKENS)));
  let previousOutput = '';
  let lastError = '';

  for (let round = 1; round <= 2; round++) {
    onProgress(round === 1 ? 'AI 正在构筑术式（第 1/2 轮）…' : '自动验术发现问题，正在修复（第 2/2 轮）…');
    const messages = round === 1
      ? buildToySpellMessages({ request: cleaned, tier, mode, baseSpell, secondarySpell })
      : buildToyRepairMessages({ request: cleaned, tier, previousOutput, errorSummary: lastError });
    let rawOutput = '';
    try {
      const response = await toy.llmChat({ messages, maxTokens: cappedTokens });
      rawOutput = readLlmContent(response);
      previousOutput = rawOutput;
    } catch (error) {
      const mapped = mapToyLlmError(error);
      return { ok: false, errorCode: mapped.code, errorMessage: mapped.message, canFallbackOffline: true, rounds: round };
    }

    let candidate;
    try {
      candidate = extractSpellJson(rawOutput, { defaultTier: tier });
    } catch (error) {
      if (error?.code === 'content_rejected') {
        const mapped = mapToyLlmError(error);
        return { ok: false, errorCode: mapped.code, errorMessage: mapped.message, canFallbackOffline: true, rounds: round };
      }
      lastError = error?.message || 'JSON 解析失败';
      continue;
    }

    onProgress(`正在自动验术「${candidate.name}」（第 ${round}/2 轮）…`);
    const trialRes = await trialSpell(candidate, { tier, commit: true, equipSlot });
    if (trialRes?.ok && trialRes?.passed !== false) {
      return {
        ok: true,
        rounds: round,
        spell: trialRes.entry || candidate,
        entry: trialRes.entry || candidate,
        duplicate: Boolean(trialRes.duplicate),
        summary: trialRes.summary || {},
      };
    }
    lastError = trialRes?.errorSummary || (trialRes?.errors || []).join('；') || trialRes?.error || '自动验术未通过';
  }

  const mapped = mapToyLlmError({ code: 'invalid_output' });
  return {
    ok: false,
    errorCode: mapped.code,
    errorMessage: mapped.message,
    detail: lastError,
    canFallbackOffline: true,
    rounds: 2,
  };
}
