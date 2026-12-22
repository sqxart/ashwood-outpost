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
  not_login: { message: '请先登录 B 站账号后再使用 AI 生成，也可直接点「快速本地生成」。', canFallbackOffline: true },
  no_credential: { message: 'AI 生成通道尚未配置，可先点「快速本地生成」。', canFallbackOffline: true },
  rate_limited: { message: '操作太频繁，请稍后再试，或先点「快速本地生成」。', canFallbackOffline: true },
  up_quota_exceeded: { message: '今日 AI 生成额度已用完，明日 0 点恢复；现在可点「快速本地生成」。', canFallbackOffline: true },
  content_rejected: { message: '输入或生成内容未通过安全检测，请调整为游戏内魔法描述后重试。', canFallbackOffline: true },
  invalid_key: { message: 'AI 生成服务凭证暂不可用，请稍后重试或点「快速本地生成」。', canFallbackOffline: true },
  insufficient_quota: { message: 'AI 生成额度已耗尽，可先点「快速本地生成」。', canFallbackOffline: true },
  model_unavailable: { message: 'AI 生成服务暂不可用，请稍后重试或点「快速本地生成」。', canFallbackOffline: true },
  vendor_rate_limited: { message: 'AI 生成服务较忙（限流中），请稍后重试或先点「快速本地生成」。', canFallbackOffline: true },
  vendor_error: { message: 'AI 生成服务暂不可用，请稍后重试或点「快速本地生成」。', canFallbackOffline: true },
  bad_request: { message: '本次请求格式不合规，请精简描述后重试或点「快速本地生成」。', canFallbackOffline: true },
  safety_unavailable: { message: '安全检测暂不可用，本次未放行；请稍后重试或点「快速本地生成」。', canFallbackOffline: true },
  not_supported: { message: '当前环境暂不支持 AI 生成，可点「快速本地生成」。', canFallbackOffline: true },
  timeout: { message: 'AI 生成响应超时，请稍后重试，或点「快速本地生成」。', canFallbackOffline: true },
  invalid_output: { message: '两次自动校验仍未生成可用魔法，可简化描述再试，或直接点「快速本地生成」。', canFallbackOffline: true },
  unknown: { message: 'AI 生成暂时不可用，请稍后重试或点「快速本地生成」。', canFallbackOffline: true },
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
    return { available: false, code: 'not_supported', label: '当前环境未挂载 AI 接口，可使用快速本地生成与法术殿堂' };
  }
  if (typeof toy.isSupport === 'function') {
    try {
      const ok = await toy.isSupport('llmChat');
      if (!ok) return { available: false, code: 'not_supported', label: '当前环境暂未启用 AI 造法，可使用快速本地生成' };
    } catch {
      return { available: false, code: 'not_supported', label: '当前环境暂未启用 AI 造法，可使用快速本地生成' };
    }
  }
  return { available: true, code: 'ready', label: 'AI 自由造法就绪（繁忙时自动切快速本地生成）' };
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

/** 将底层校验/沙箱报错转为面向玩家的简短中文原因（不含内部代码术语）。 */
export function formatForgeErrorReason(detail = '', errorCode = '') {
  const text = String(detail || '');
  if (/魔力预算|总作用超过/.test(text)) return '威力超出魔力预算';
  if (/未产生有效伤害|未造成有效/.test(text)) return '未产生有效伤害或效果';
  if (/ops 数组和 memory 对象|JSON|不是合法/.test(text)) return '脚本格式异常';
  if (/状态每秒伤害|damage|超出范围|光束长度|速度.*12|不超过12/.test(text)) return '参数超出允许范围';
  if (/重复|标记必须唯一|同时维持/.test(text)) return '弹体或标记数量超限';
  if (/需要二阶|当前成长阶段尚不支持|未知原语/.test(text)) return '包含当前阶段不支持的效果';
  if (/Random|Math\.random|Date\.now|performance\.now|JSON restore|reproduce/i.test(text)) return '回放稳定性未通过';
  if (/undefined|null|TypeError|ReferenceError|SyntaxError|is not a function|props/i.test(text)) return '生成脚本运行出错';
  if (errorCode === 'invalid_output') return '自动校验未通过';
  return '';
}

const r2 = n => Math.round(n * 100) / 100;

function wrapStepEnsureMemory(source) {
  const src = String(source || '');
  if (!src.trim() || src.includes('__awOrig')) return null;
  if (/\bfunction\s+step\s*\(/.test(src)) {
    const renamed = src.replace(/\bfunction\s+step\s*\(/, 'function __awOrig(');
    return `function step(view,event,memory){const _m=memory&&typeof memory==='object'&&!Array.isArray(memory)?memory:{};\n${renamed}\nconst _r=__awOrig(view,event,_m);const _o=_r&&Array.isArray(_r.ops)?_r.ops:[];const _nm=_r&&_r.memory&&typeof _r.memory==='object'&&!Array.isArray(_r.memory)?_r.memory:_m;return {ops:_o,memory:_nm};}`;
  }
  return null;
}

function patchStatusDamage(source) {
  let changed = false;
  const patched = String(source || '').replace(/\{[^{}]*\btype\s*:\s*['"]status['"][^{}]*\}/g, obj => {
    if (/\bconsume\s*:\s*true\b/.test(obj)) return obj;
    if (/\bdamage\s*:\s*(-?\d+(?:\.\d+)?)/.test(obj)) {
      return obj.replace(/\bdamage\s*:\s*(-?\d+(?:\.\d+)?)/, (m, val) => {
        const n = Number(val);
        if (!Number.isFinite(n) || n < 0.1) { changed = true; return 'damage:0.5'; }
        if (n > 5) { changed = true; return 'damage:5'; }
        return m;
      });
    }
    changed = true;
    return obj.replace(/(\btype\s*:\s*['"]status['"]\s*,?)/, '$1damage:0.5,');
  });
  return changed ? patched : null;
}

function patchNumericBounds(source, errorText, tier) {
  let next = String(source || '');
  const maxRange = tier >= 2 ? 15.5 : 7.5;
  const maxRadius = tier >= 2 ? 5.8 : 2.9;
  const maxLife = tier >= 2 ? 11.5 : 7.5;
  if (/光束长度/.test(errorText)) {
    next = next.replace(/\*\s*(?:1[6-9]|2\d)(?:\.\d+)?\b/g, `*${maxRange}`);
    if (tier < 2) next = next.replace(/\*\s*(?:[89]|1[0-5])(?:\.\d+)?\b/g, `*${maxRange}`);
  }
  if (/速度不超过12|速度.*12|速度无效/.test(errorText)) {
    next = next.replace(/(\b(?:vx|vy|vz)\s*:\s*[^,}\n]*?\*\s*)(1[2-9](?:\.\d+)?|[2-9]\d(?:\.\d+)?)/g, '$111.5');
    next = next.replace(/(\b(?:vx|vy|vz)\s*:\s*)(-?)(1[2-9](?:\.\d+)?|[2-9]\d(?:\.\d+)?)/g, '$1$211.5');
  }
  if (/弹体伤害超出范围/.test(errorText)) {
    next = next.replace(/\{[^{}]*\btype\s*:\s*['"]projectile['"][^{}]*\}/g, obj =>
      obj.replace(/\bdamage\s*:\s*(\d+(?:\.\d+)?)/, (m, v) => Number(v) > 14 ? 'damage:14' : Number(v) < 1 ? 'damage:1' : m));
  }
  if (/爆发伤害超出范围/.test(errorText)) {
    next = next.replace(/\{[^{}]*\btype\s*:\s*['"]burst['"][^{}]*\}/g, obj =>
      obj.replace(/\bdamage\s*:\s*(\d+(?:\.\d+)?)/, (m, v) => Number(v) > 18 ? 'damage:18' : Number(v) < 1 ? 'damage:1' : m));
  }
  if (/区域每秒伤害超出范围/.test(errorText)) {
    next = next.replace(/\{[^{}]*\btype\s*:\s*['"]field['"][^{}]*\}/g, obj =>
      obj.replace(/\bdamage\s*:\s*(\d+(?:\.\d+)?)/, (m, v) => Number(v) > 5 ? 'damage:5' : Number(v) < 1 ? 'damage:1' : m));
  }
  if (/作用半径超出范围|标记半径超出范围/.test(errorText)) {
    next = next.replace(/\bradius\s*:\s*(\d+(?:\.\d+)?)/g, (m, v) => Number(v) > maxRadius ? `radius:${maxRadius}` : m);
  }
  if (/弹体持续超出范围/.test(errorText)) {
    next = next.replace(/\blife\s*:\s*(\d+(?:\.\d+)?)/g, (m, v) => Number(v) > maxLife ? `life:${maxLife}` : m);
  }
  if (/护盾超出范围/.test(errorText)) {
    next = next.replace(/\bamount\s*:\s*(\d+(?:\.\d+)?)/g, (m, v) => Number(v) > 30 ? 'amount:30' : Number(v) < 1 ? 'amount:1' : m);
  }
  return next !== source ? next : null;
}

function scaleDownSourcePower(source, factor = 0.78) {
  let changed = false;
  const scaleProp = (obj, prop, min, max = Infinity) => obj.replace(
    new RegExp(`(\\b${prop}\\s*:\\s*)(\\d+(?:\\.\\d+)?)`),
    (m, prefix, raw) => {
      const n = Number(raw);
      if (!Number.isFinite(n) || n <= min) return m;
      const next = Math.max(min, Math.min(max, r2(n * factor)));
      if (next === n) return m;
      changed = true;
      return `${prefix}${next}`;
    },
  );
  const patched = String(source || '').replace(/\{[^{}]*\btype\s*:\s*['"](field|burst|projectile|beam|shield)['"][^{}]*\}/g, (obj, kind) => {
    let out = obj;
    if (kind === 'field') {
      out = scaleProp(out, 'damage', 1.2, 5);
      out = scaleProp(out, 'radius', 1.0, 6);
      out = scaleProp(out, 'duration', 1.2, 4);
      out = scaleProp(out, 'pull', 0.4, 4);
    } else if (kind === 'burst') {
      out = scaleProp(out, 'damage', 3, 18);
      out = scaleProp(out, 'radius', 1.2, 6);
      out = scaleProp(out, 'impulse', 0.3, 3);
    } else if (kind === 'projectile') {
      out = scaleProp(out, 'damage', 3, 14);
    } else if (kind === 'beam') {
      out = scaleProp(out, 'damage', 3, 14);
    } else if (kind === 'shield') {
      out = scaleProp(out, 'amount', 6, 30);
    }
    return out;
  });
  return changed ? patched : null;
}

/**
 * 0 Token 确定性候选自愈器：针对 4 类高频机械错误生成微修候选，零额外大模型调用。
 * 返回：{ candidate, kind, progress } 或 null。
 */
export function healSpellCandidate(candidate, errorText = '', tier = 2) {
  if (!candidate || typeof candidate !== 'object') return null;
  const err = String(errorText || '');
  const maxMana = tier >= 2 ? 60 : 35;

  // 1. 缺 memory 对象或 ops 返回值结构缺失
  if (/ops 数组和 memory 对象|memory 对象/.test(err)) {
    const wrapped = wrapStepEnsureMemory(candidate.source);
    if (wrapped) {
      return { candidate: { ...candidate, source: wrapped }, kind: 'memory_wrap', progress: '自动补全状态返回结构并重验…' };
    }
  }

  // 2. status.damage: 0 或缺省
  if (/状态每秒伤害|status.*damage|damage.*0\.1/i.test(err)) {
    const patched = patchStatusDamage(candidate.source);
    if (patched) {
      return { candidate: { ...candidate, source: patched }, kind: 'status_damage', progress: '自动修正状态伤害下限并重验…' };
    }
  }

  // 3. 轻度数值越界（光束长度/速度/伤害/半径/持续时间/护盾）
  if (/超出范围|光束长度|速度不超过12|速度.*12|速度无效/.test(err)) {
    const patched = patchNumericBounds(candidate.source, err, tier);
    if (patched) {
      return { candidate: { ...candidate, source: patched }, kind: 'numeric_clamp', progress: '自动收敛越界数值并重验…' };
    }
  }

  // 4. 魔力功率预算超支：先直接拉满合法 manaCost，再保守缩放高耗原语参数
  if (/魔力预算|总作用超过/.test(err)) {
    const curMana = Number(candidate.manaCost) || 0;
    if (curMana < maxMana) {
      return {
        candidate: { ...candidate, manaCost: maxMana },
        kind: 'budget_mana',
        progress: `功率偏高，自动调整魔耗至 ${maxMana} 重验…`,
      };
    }
    const scaled = scaleDownSourcePower(candidate.source, 0.78);
    if (scaled) {
      return {
        candidate: { ...candidate, source: scaled },
        kind: 'budget_scale',
        progress: '满额魔耗仍偏高，自动微调威力与范围重验…',
      };
    }
  }

  return null;
}

/**
 * 执行最多 2 轮 `toy.llmChat` 自由造法（硬上限 2 轮，每轮失败最多追加 2 次 0 Token 确定性自愈重验）。
 * 返回：{ ok, entry, spell, rounds, summary } 或 { ok:false, errorCode, errorMessage, detail, reasonHint, canFallbackOffline:true, rounds }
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

    onProgress(`正在自动校验「${candidate.name}」（第 ${round}/2 轮）…`);
    let trialRes = await trialSpell(candidate, { tier, commit: true, equipSlot });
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
    lastError = trialRes?.errorSummary || (trialRes?.errors || []).join('；') || trialRes?.error || '自动校验未通过';

    // 0 Token 确定性自愈闭环（每轮最多 2 次不同微修，不额外消耗模型轮次）
    let current = candidate;
    const seen = new Set([`${current.manaCost}|${current.source}`]);
    for (let attempt = 0; attempt < 2; attempt++) {
      const healed = healSpellCandidate(current, lastError, tier);
      if (!healed) break;
      const sig = `${healed.candidate.manaCost}|${healed.candidate.source}`;
      if (seen.has(sig)) break;
      seen.add(sig);
      current = healed.candidate;
      onProgress(healed.progress);
      trialRes = await trialSpell(current, { tier, commit: true, equipSlot });
      if (trialRes?.ok && trialRes?.passed !== false) {
        return {
          ok: true,
          rounds: round,
          budgetHealed: healed.kind === 'budget_mana' || healed.kind === 'budget_scale',
          autoHealed: true,
          healKind: healed.kind,
          spell: trialRes.entry || current,
          entry: trialRes.entry || current,
          duplicate: Boolean(trialRes.duplicate),
          summary: trialRes.summary || {},
        };
      }
      lastError = trialRes?.errorSummary || (trialRes?.errors || []).join('；') || trialRes?.error || lastError;
    }
  }

  const mapped = mapToyLlmError({ code: 'invalid_output' });
  const reasonHint = formatForgeErrorReason(lastError, mapped.code);
  return {
    ok: false,
    errorCode: mapped.code,
    errorMessage: mapped.message,
    detail: lastError,
    reasonHint,
    canFallbackOffline: true,
    rounds: 2,
  };
}
