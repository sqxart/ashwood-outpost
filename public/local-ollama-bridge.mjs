const { TOY_MAX_TOKENS, buildToySpellMessages, buildToyRepairMessages, extractSpellJson } = await import(
  import.meta.url.startsWith('file:') ? '../src/toy-spell-prompt.mjs' : '/shared/toy-spell-prompt.mjs'
);
const { healSpellCandidate } = await import('./toy-spell-forge.mjs');

/**
 * 仅限开源 / 自部署桌面版使用的本机 Ollama / OpenAI 兼容本地端点桥接。
 * scripts/build-toy.mjs 打包 B 站 Toy 包时会显式排除此文件，确保 Toy 包零回环地址探测。
 */

const DEFAULT_OLLAMA_BASE = 'http://127.0.0.1:11434';

function rankLocalModel(name) {
  const s = String(name || '');
  if (/(?:^|\/)ashwood-spell/i.test(s)) return 0;
  if (/(?:^|\/)qwen3/i.test(s)) return 1;
  if (/coder/i.test(s)) return 2;
  return 3;
}

export function normalizeLocalBaseUrl(baseUrl) {
  const raw = String(baseUrl || DEFAULT_OLLAMA_BASE).trim().replace(/\/+$/, '');
  const parsed = new URL(raw);
  if (!['http:', 'https:'].includes(parsed.protocol)) throw new Error('仅支持 http/https 本地端点地址');
  return parsed.origin + parsed.pathname.replace(/\/+$/, '');
}

/** 一键探测本机 Ollama 模型列表（兼容 /api/tags 与 /v1/models）。 */
export async function probeLocalOllama({ baseUrl = DEFAULT_OLLAMA_BASE, fetchImpl = globalThis.fetch, timeoutMs = 4000 } = {}) {
  const origin = normalizeLocalBaseUrl(baseUrl);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    let models = [];
    try {
      const res = await fetchImpl(`${origin}/api/tags`, { signal: controller.signal });
      if (res.ok) {
        const data = await res.json();
        models = Array.isArray(data?.models) ? data.models.map(m => m?.name || m?.model).filter(Boolean) : [];
      }
    } catch (error) {
      if (error?.name === 'AbortError') throw new Error('探测本机 Ollama 超时，请确认服务已启动');
      const v1 = await fetchImpl(`${origin}/v1/models`, { signal: controller.signal }).catch(() => null);
      if (v1?.ok) {
        const data = await v1.json();
        models = Array.isArray(data?.data) ? data.data.map(m => m?.id).filter(Boolean) : [];
      } else {
        throw new Error(`无法连接本机 Ollama（${origin}）。请先启动 Ollama 并设置 OLLAMA_ORIGINS=* 允许网页访问。`);
      }
    }
    models.sort((a, b) => rankLocalModel(a) - rankLocalModel(b));
    return { ok: true, baseUrl: origin, models };
  } finally {
    clearTimeout(timer);
  }
}

/** 调用本机 OpenAI 兼容端点生成法术，最多 2 轮并叠加 0 Token 确定性自愈后经 Worker trial.mjs 试演入库。 */
export async function forgeWithLocalOllama({
  baseUrl = DEFAULT_OLLAMA_BASE,
  model,
  request,
  tier = 2,
  forbidden = false,
  trialSpell,
  fetchImpl = globalThis.fetch,
  onProgress = () => {},
} = {}) {
  const origin = normalizeLocalBaseUrl(baseUrl);
  const modelName = String(model || '').trim();
  if (!modelName) throw new Error('请先探测并选择本机模型');
  let previousOutput = '', lastError = '';
  for (let round = 1; round <= 2; round++) {
    onProgress(round === 1 ? `本机模型 ${modelName} 构筑中（1/2）…` : `正在自动修复（2/2）…`);
    const messages = round === 1
      ? buildToySpellMessages({ request, tier, forbidden })
      : buildToyRepairMessages({ request, tier, previousOutput, errorSummary: lastError, forbidden });
    const payload = {
      model: modelName,
      messages,
      max_tokens: TOY_MAX_TOKENS,
      temperature: 0.25,
      repeat_penalty: 1.05,
      ...(/qwen3|ashwood-spell/i.test(modelName) ? { chat_template_kwargs: { enable_thinking: false } } : {}),
    };
    const res = await fetchImpl(`${origin}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    if (!res.ok) throw new Error(`本机模型返回 HTTP ${res.status}`);
    const data = await res.json();
    const text = data?.choices?.[0]?.message?.content || '';
    previousOutput = text;
    let candidate;
    try {
      candidate = extractSpellJson(text, { defaultTier: tier });
    } catch (error) {
      lastError = error.message;
      continue;
    }
    if (forbidden) {
      candidate = { ...candidate, forbidden: true, budgetVersion: Math.max(Number(candidate.budgetVersion) || 0, 2) };
    }
    let current = candidate;
    let healed = false;
    for (let attempt = 0; attempt <= 2; attempt++) {
      const trialRes = await trialSpell(current, { tier, commit: true });
      if (trialRes?.ok) {
        return {
          ok: true,
          rounds: round,
          healed,
          entry: trialRes.entry || current,
          summary: trialRes.summary,
        };
      }
      lastError = trialRes?.errorSummary || trialRes?.error || '沙箱试演未通过';
      if (attempt >= 2) break;
      const fix = healSpellCandidate(current, lastError, tier);
      if (!fix?.candidate || JSON.stringify(fix.candidate) === JSON.stringify(current)) break;
      current = fix.candidate;
      healed = true;
      onProgress(fix.progress || '自动修正法术参数并重验…');
    }
  }
  return { ok: false, rounds: 2, errorMessage: `两轮试演未通过：${lastError}` };
}
