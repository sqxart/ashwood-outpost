import http from 'node:http';
import https from 'node:https';
import tls from 'node:tls';
import { createHash } from 'node:crypto';
import { validateByokConfig, safeHttpsPostJson, MAX_BYOK_RESPONSE_BYTES } from './src/llm-safety.mjs';

// 服务侧密钥仅从环境读取，浏览器只能取得厂商元数据。
const ORIGINAL_FETCH = globalThis.fetch;
export const providers = {
  openai: {
    name: 'OpenAI', env: 'OPENAI_API_KEY', base: 'https://api.openai.com/v1', wireApi: 'responses', proxyEnv: 'OPENAI_PROXY_URL',
    model: 'gpt-6.2-sol', models: ['gpt-6.2-sol', 'gpt-6.2-astra', 'gpt-6.1-sol', 'gpt-6-astra', 'gpt-5.4', 'gpt-5-mini'],
    fallbackProvider: 'qianwen-plan', docs: 'https://platform.openai.com/docs/api-reference/responses',
  },
  volcengine: {
    name: '火山方舟 Coding Plan', env: 'VOLCENGINE_ARK_KEYS', base: 'https://ark.cn-beijing.volces.com/api/coding/v3',
    model: 'deepseek-v4.1-flash', models: ['deepseek-v4.1-flash', 'deepseek-v4.1-flash-economy', 'deepseek-v4-pro', 'kimi-k3.1-pro', 'glm-5.3-flash', 'glm-5.3', 'minimax-m3', 'ark-code-latest'],
    fallbackProvider: 'deepseek', docs: 'https://www.volcengine.com/docs/82379/1925114',
  },
  'volcengine-agent': {
    name: '火山方舟 Agent Plan', env: 'VOLCENGINE_AGENT_KEYS', base: 'https://ark.cn-beijing.volces.com/api/plan/v3',
    model: 'deepseek-v4.1-flash', models: ['deepseek-v4.1-flash', 'deepseek-v4-pro', 'doubao-seed-2.1-pro', 'kimi-k3.1-pro', 'glm-5.3', 'ark-code-latest'],
    fallbackProvider: 'volcengine', docs: 'https://www.volcengine.com/docs/82379/1925114',
  },
  deepseek: { name: 'DeepSeek', env: 'DEEPSEEK_API_KEY', base: 'https://api.deepseek.com', model: 'deepseek-flash', models: ['deepseek-flash', 'deepseek-chat', 'deepseek-v4-pro'], docs: 'https://api-docs.deepseek.com/api/create-chat-completion/' },
  gemini: {
    name: 'Google Gemini', env: 'GEMINI_API_KEY', base: 'https://generativelanguage.googleapis.com/v1beta/openai',
    model: 'gemini-3.8-flash', models: ['gemini-3.8-flash', 'gemini-3.6-flash', 'gemini-2.5-pro'],
    fallbackProvider: 'dashscope', docs: 'https://ai.google.dev/gemini-api/docs/openai',
  },
  dashscope: {
    name: '通义千问', env: 'DASHSCOPE_API_KEY', base: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    model: 'deepseek-v4.1-flash',
    models: ['deepseek-v4.1-flash-1017', 'deepseek-v4.1-flash-1214', 'deepseek-v4.1-flash', 'deepseek-v4-pro', 'qwen3.8-flash', 'qwen-plus', 'qwen3.8-max', 'qwen4-max', 'qwen-flash', 'qwen3-coder-flash'],
    fallbackProvider: 'qianwen-plan', docs: 'https://help.aliyun.com/zh/model-studio/qwen-api-via-openai-chat-completions',
  },
  'qianwen-plan': {
    name: '千问 Token Plan', env: 'QIANWEN_TOKEN_PLAN_KEY', base: 'https://token-plan.maas.qianwenaiapi.com/compatible-mode/v1',
    model: 'qwen3.8-max',
    models: ['deepseek-v4.1-flash', 'qwen3.8-max', 'deepseek-v4-flash-0731', 'qwen4-max-preview', 'qwen4-max', 'qwen3.7-plus', 'qwen3.7-max', 'deepseek-v4-pro', 'deepseek-v4-pro-0813', 'glm-5.2', 'qwen3.6-flash'],
    docs: 'https://platform.qianwenai.com/docs/token-plan/overview',
  },
  zhipu: { name: '智谱 GLM', env: 'ZHIPU_API_KEY', base: 'https://open.bigmodel.cn/api/paas/v4', model: 'glm-4.7-flash', models: ['glm-4.7-flash', 'glm-5.3'], docs: 'https://docs.bigmodel.cn/cn/api/introduction' },
  mimo: { name: '小米 MiMo', env: 'MIMO_API_KEY', base: 'https://api.xiaomimimo.com/v1', model: 'mimo-v2.6-flash', models: ['mimo-v2.6-flash', 'mimo-v2.6-pro'], docs: 'https://platform.xiaomimimo.com/docs/en-US/usage-guide/passing-back-reasoning_content' },
};
export const KEY_COOLDOWN_MS = 300_000;
export const TRANSIENT_COOLDOWN_MS = 60_000;
const cooldowns = new Map(), cursors = new Map();
let cooldownListener = null;

function setCooldown(id, until) {
  cooldowns.set(id, until);
  cooldownListener?.({ id, until });
}
function clearCooldown(id) {
  if (cooldowns.delete(id)) cooldownListener?.({ id, until: 0 });
}

/** 导出仍未到期的脱敏（SHA-256 摘要）厂商冷却记录，供 Worker 启动初始化。 */
export function exportCooldowns(now = Date.now) {
  const current = now();
  const list = [];
  for (const [id, until] of cooldowns.entries()) {
    if (until > current) list.push({ id, until });
  }
  return list;
}
/** 将跨进程/跨线程同步的冷却条目合并进本进程缓存（仅保留更大截止时间戳）。 */
export function importCooldowns(entries, now = Date.now) {
  if (!Array.isArray(entries)) return;
  const current = now();
  for (const item of entries) {
    if (typeof item?.id === 'string' && Number.isFinite(item?.until) && item.until > current) {
      cooldowns.set(item.id, Math.max(cooldowns.get(item.id) || 0, item.until));
    }
  }
}
/** 接收单个冷却更新或成功清零事件（用于主线程汇总 Worker 冷却状态）。 */
export function applyCooldownUpdate(entry, now = Date.now) {
  if (!entry || typeof entry.id !== 'string' || !Number.isFinite(entry.until)) return;
  if (entry.until <= 0) cooldowns.delete(entry.id);
  else if (entry.until > now()) cooldowns.set(entry.id, Math.max(cooldowns.get(entry.id) || 0, entry.until));
}
/** 订阅当前进程发生的冷却变更（仅供研究 Worker 回传主进程）。 */
export function setCooldownListener(listener) { cooldownListener = typeof listener === 'function' ? listener : null; }

/** 按逗号拆分密钥环并去除空白和重复项。 */
export function parseKeyRing(raw) { return [...new Set(String(raw || '').split(',').map(key => key.trim()).filter(Boolean))]; }
/** 解析可选的厂商回退链环境变量；未配置时沿用内置回退配置。 */
export function fallbackOf(id) {
  const raw = process.env.ASHWOOD_FALLBACK_CHAIN;
  if (typeof raw === 'string' && raw.trim()) {
    const chain = [...new Set(raw.split(',').map(item => item.trim()).filter(item => Object.hasOwn(providers, item)))];
    if (chain.length) {
      const index = chain.indexOf(id);
      if (index >= 0) return chain[index + 1] ?? null;
    }
  }
  return providers[id]?.fallbackProvider ?? null;
}
/** 清理测试或运维所需的瞬态冷却与轮询状态。 */
export function resetKeyCooldowns() { cooldowns.clear(); cursors.clear(); }
const isVolcProvider = id => id === 'volcengine' || id === 'volcengine-agent';
/** 取得当前环境中的候选密钥；单密钥厂商不按逗号拆分。 */
function providerKeys(id) {
  const raw = process.env[providers[id]?.env];
  return isVolcProvider(id) ? parseKeyRing(raw) : (raw?.trim() ? [raw.trim()] : []);
}
/** 只公开是否已配置，不公开密钥与哈希。 */
export function providerList() { return Object.entries(providers).map(([id, p]) => ({ id, name: p.name, configured: providerKeys(id).length > 0, model: p.model, models: p.models, host: new URL(p.base).hostname, fallbackProvider: fallbackOf(id) })); }
/** 对全部服务侧候选密钥及调用方指定的秘密统一脱敏。 */
export function redact(message, keyOrKeys = []) {
  const keys = [...Object.keys(providers).flatMap(providerKeys), ...(Array.isArray(keyOrKeys) ? keyOrKeys : [keyOrKeys])];
  let text = String(message);
  for (const key of [...new Set(keys)].filter(key => typeof key === 'string' && key).sort((a, b) => b.length - a.length)) text = text.replaceAll(key, '[redacted]');
  return text;
}
/** 用厂商和密钥哈希索引内存冷却池，避免池内留存明文密钥。 */
function cooldownId(provider, key) { return provider + ':' + createHash('sha256').update(key).digest('hex'); }
/** 判断火山密钥是否因配额、限流或账户限制需要冷却。 */
function shouldCool(status, raw) { return status === 429 || (status === 403 && /quota|rate.?limit|limit.?exceed|throttl|balance|credit|insufficient|exhaust|account.*(?:restrict|disable|suspend|overdue)|配额|限流|额度|余额|套餐|用尽|超限|账户.*(?:受限|限制|禁用|欠费)/i.test(raw)); }

/** 从指定厂商开始寻找有密钥的下一站。 */
export function configuredProvider(provider, excluded = []) {
  const visited = new Set(), skip = new Set(excluded);
  while (providers[provider] && !visited.has(provider)) {
    if (!skip.has(provider) && providerKeys(provider).length) return provider;
    visited.add(provider);
    provider = fallbackOf(provider);
  }
  return null;
}

const oversizedResponse = () => Object.assign(new Error('模型响应过大，超过 2 MiB'), { code: 'MODEL_RESPONSE_TOO_LARGE' });

/** 流读取期间按字节限长，完整通过后才允许记录或解析响应。 */
async function readModelResponse(response) {
  if (!response.body?.getReader) {
    const value = typeof response.text === 'function' ? await response.text() : response.text;
    if (Buffer.byteLength(value) > MAX_BYOK_RESPONSE_BYTES) throw oversizedResponse();
    return value;
  }
  const reader = response.body.getReader(), chunks = [];
  let length = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > MAX_BYOK_RESPONSE_BYTES) {
        void reader.cancel().catch(() => {});
        throw oversizedResponse();
      }
      chunks.push(value);
    }
    return Buffer.concat(chunks, length).toString('utf8');
  } finally { reader.releaseLock(); }
}

/** 代理只参与 CONNECT，模型密钥在上游 TLS 连接建立后发送。 */
function providerHttpPost(p, url, options) {
  const proxyUrl = p.proxyEnv && (process.env[p.proxyEnv] || process.env.HTTPS_PROXY || process.env.HTTP_PROXY);
  if (!proxyUrl || globalThis.fetch !== ORIGINAL_FETCH) return fetch(url, options);
  const proxy = new URL(proxyUrl), target = new URL(url);
  const transport = { 'http:': http, 'https:': https }[proxy.protocol];
  if (!transport) throw new Error('模型代理须使用 HTTP 或 HTTPS');
  const authority = target.hostname + ':443';
  const headers = { Host: authority };
  if (proxy.username || proxy.password) {
    const credentials = decodeURIComponent(proxy.username) + ':' + decodeURIComponent(proxy.password);
    headers['Proxy-Authorization'] = 'Basic ' + Buffer.from(credentials).toString('base64');
  }
  return new Promise((resolve, reject) => {
    const { signal } = options;
    signal.throwIfAborted();
    let tunnel, socket, upstream, settled = false;
    const agent = new https.Agent({ keepAlive: false });
    const finish = (error, result) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener('abort', cancel);
      upstream?.destroy();
      agent.destroy();
      socket?.destroy();
      tunnel?.destroy();
      if (error?.code === 'MODEL_RESPONSE_TOO_LARGE') reject(error);
      else if (error) reject(Object.assign(new Error('模型代理连接失败'), { code: 'MODEL_PROXY_FAILURE' }));
      else resolve(result);
    };
    const cancel = () => finish(signal.reason);
    tunnel = transport.request({ hostname: proxy.hostname.replace(/^\[|\]$/g, ''), port: proxy.port || undefined,
      method: 'CONNECT', path: authority, headers, signal });
    signal.addEventListener('abort', cancel, { once: true });
    tunnel.once('error', finish);
    tunnel.once('connect', (response, connection, head) => {
      socket = connection;
      if (settled) return socket.destroy();
      if (response.statusCode !== 200) return finish(new Error('代理 CONNECT HTTP ' + response.statusCode));
      if (head.length) socket.unshift(head);
      agent.createConnection = () => tls.connect({ socket, servername: target.hostname });
      upstream = https.request(target, { agent, method: options.method, headers: options.headers, signal }, res => {
        const chunks = [];
        let length = 0;
        res.on('data', chunk => {
          length += chunk.length;
          if (length > MAX_BYOK_RESPONSE_BYTES) { finish(oversizedResponse()); res.destroy(); }
          else chunks.push(chunk);
        });
        res.on('error', finish);
        res.on('end', () => {
          if (settled) return;
          const raw = Buffer.concat(chunks).toString('utf8');
          finish(null, { ok: res.statusCode >= 200 && res.statusCode < 300, status: res.statusCode, text: async () => raw });
        });
      });
      upstream.once('error', finish);
      upstream.end(options.body);
    });
    tunnel.end();
  });
}

function toResponsesPayload(model, body) {
  const instructions = [], input = [];
  for (const message of body.messages) {
    const content = String(message.content || '');
    if (message.role === 'system') instructions.push(content);
    if (message.role === 'user') input.push({ role: 'user', content });
    if (message.role === 'tool') input.push({ type: 'function_call_output', call_id: message.tool_call_id, output: content });
    if (message.role === 'assistant') {
      if (content) input.push({ role: 'assistant', content });
      for (const call of message.tool_calls || []) {
        input.push({ type: 'function_call', call_id: call.id, name: call.function.name,
          arguments: typeof call.function.arguments === 'string' ? call.function.arguments : JSON.stringify(call.function.arguments || {}) });
      }
    }
  }
  const payload = { model, store: false, instructions: instructions.join('\n\n'), input,
    max_output_tokens: body.max_tokens || 8192, reasoning: { effort: body.reasoningEffort || 'medium' } };
  if (body.tools?.length) payload.tools = body.tools.map(({ function: fn }) => ({ type: 'function', name: fn.name, description: fn.description, parameters: fn.parameters }));
  if (body.response_format?.type === 'json_object') payload.text = { format: { type: 'json_object' } };
  return payload;
}

function normalizeResponsesResult(raw) {
  const data = parseResponse(raw);
  if (!Array.isArray(data.output) || data.error || data.status === 'failed') {
    throw Object.assign(new Error('OpenAI 未返回有效输出'), { code: 'MODEL_OUTPUT_INVALID' });
  }
  const texts = [], toolCalls = [];
  for (const item of data.output) {
    if (item.type === 'message') {
      for (const part of item.content || []) if (typeof part.text === 'string') texts.push(part.text);
    }
    if (item.type === 'function_call') toolCalls.push({ id: item.call_id || item.id, type: 'function', function: { name: item.name, arguments: item.arguments || '{}' } });
  }
  const usage = { prompt_tokens: data.usage?.input_tokens ?? 0, prompt_tokens_details: { cached_tokens: data.usage?.input_tokens_details?.cached_tokens ?? 0 }, completion_tokens: data.usage?.output_tokens ?? 0 };
  const message = { role: 'assistant', content: texts.join('') || null };
  if (toolCalls.length) message.tool_calls = toolCalls;
  return JSON.stringify({ choices: [{ message, finish_reason: toolCalls.length ? 'tool_calls' : data.status === 'incomplete' ? 'length' : 'stop' }], usage });
}

/** 将每次上游尝试计入实际使用的厂商与模型。 */
async function attemptRequest({ provider, model, send, secrets = [], onRaw, onAttempt }) {
  const started = Date.now();
  let response, raw;
  try {
    response = await send();
    raw = redact(await readModelResponse(response), secrets);
  } catch (error) {
    onAttempt?.({ provider, model, success: false, elapsedMs: Date.now() - started });
    if (error?.code === 'MODEL_RESPONSE_TOO_LARGE') throw error;
    const message = error?.code === 'MODEL_PROXY_FAILURE' ? '模型代理连接失败'
      : error?.name === 'AbortError' ? '模型请求已取消'
      : error?.name === 'TimeoutError' ? '模型请求超时' : '模型网络连接失败';
    return { error: new Error(message) };
  }
  await onRaw(raw);
  onAttempt?.({ provider, model, success: response.ok, elapsedMs: Date.now() - started });
  if (response.ok) return { raw };
  const name = providers[provider]?.name || 'BYOK';
  return { status: response.status, raw, error: Object.assign(new Error(name + ' HTTP ' + response.status), { status: response.status }) };
}

const modelRejected = status => status === 400 || status === 404;
const transient = status => status === 429 || (status >= 500 && status < 600);
const isTransientCooldown = (status, aborted) => !aborted && (status == null || transient(status));
const ALTERNATE_MODELS = {
  openai: 'gpt-6.2-sol',
  volcengine: 'ark-code-latest',
  'volcengine-agent': 'ark-code-latest',
  deepseek: 'deepseek-chat',
  gemini: 'gemini-3.6-flash',
  dashscope: 'deepseek-v4.1-flash-1214',
  'qianwen-plan': 'deepseek-v4.1-flash',
};

function exhausted(errors, triedProviders = 1) {
  const error = new Error('主备接口调用均失败。' + errors.map(e => e.message).join('；'));
  error.status = [...errors].reverse().find(e => e.status != null)?.status;
  error.triedProviders = triedProviders;
  return error;
}

async function postCompletion({ provider, model, body, signal, timeoutMs, byok, safetyOptions,
  onRaw = () => {}, onAttempt, now = Date.now, cooldownMs = KEY_COOLDOWN_MS, transientCooldownMs = TRANSIENT_COOLDOWN_MS, triedProviders = new Set(), excludeModels = [] }) {
  const errors = [], secrets = [];
  try {
    if (byok) {
      const config = validateByokConfig(byok);
      secrets.push(byok.apiKey, byok.baseUrl, config.apiKey, config.baseUrl);
      const excluded = new Set(excludeModels || []);
      const allModels = [config.model, ...(config.fallbackModels || [])];
      const ordered = model && allModels.includes(model) ? [model, ...allModels.filter(m => m !== model)] : allModels;
      const candidates = ordered.filter(id => !excluded.has(id));
      for (const candidate of (candidates.length ? candidates : ordered)) {
        signal?.throwIfAborted();
        const result = await attemptRequest({ provider: 'byok', model: candidate, secrets, onRaw, onAttempt,
          send: () => safeHttpsPostJson({ ...safetyOptions, url: config.baseUrl + '/chat/completions',
            headers: { Authorization: 'Bearer ' + config.apiKey }, body: { ...body, model: candidate }, timeoutMs, signal,
            redactKeys: [...Object.keys(providers).flatMap(providerKeys), ...secrets] }) });
        if (!result.error) return { raw: result.raw, provider: 'byok', model: candidate };
        if (signal?.aborted || (result.status == null && result.error.status) ||
            (result.status != null && !modelRejected(result.status) && !transient(result.status))) throw result.error;
        errors.push(result.error);
      }
      throw exhausted(errors);
    }
    if (!providers[provider]) throw new Error('所选厂商不存在');
    const skippedCooled = [], attemptedProviders = new Set();

    /** 用单一密钥按主/备模型尝试请求，并在成功时解除冷却、在限额或瞬态故障时写入冷却。 */
    const tryKeyCandidates = async ({ provider: curProvider, p, key, id, baseModel, alternate }) => {
      attemptedProviders.add(curProvider);
      for (const candidate of new Set([baseModel, alternate].filter(Boolean))) {
        signal?.throwIfAborted();
        const responses = p.wireApi === 'responses', payload = responses ? toResponsesPayload(candidate, body) : { ...body, model: candidate };
        delete payload.reasoningEffort;
        if (curProvider === 'dashscope' || curProvider === 'qianwen-plan') payload.enable_thinking = false;
        const deadline = AbortSignal.timeout(timeoutMs);
        const result = await attemptRequest({ provider: curProvider, model: candidate, onRaw, onAttempt, send: () =>
          providerHttpPost(p, p.base + (responses ? '/responses' : '/chat/completions'), {
            method: 'POST', headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' },
            body: JSON.stringify(payload), signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
          }) });
        if (!result.error) {
          clearCooldown(id);
          return { ok: true, result: { raw: responses ? normalizeResponsesResult(result.raw) : result.raw, provider: curProvider, model: candidate } };
        }
        signal?.throwIfAborted();
        const { status, raw, error } = result;
        errors.push(error);
        if (isVolcProvider(curProvider) && shouldCool(status, raw)) {
          setCooldown(id, now() + cooldownMs);
          return { ok: false, nextKey: true };
        }
        if (isTransientCooldown(status, signal?.aborted)) {
          setCooldown(id, now() + transientCooldownMs);
        }
        if (isVolcProvider(curProvider) && status === 401) return { ok: false, nextKey: true };
        if (alternate && candidate !== alternate && modelRejected(status)) continue;
        const canFallBack = status == null || modelRejected(status) || transient(status) || status === 401 || status === 402 || ((curProvider === 'openai' || curProvider === 'gemini') && status === 403);
        if (!canFallBack) throw error;
        return { ok: false, nextKey: false };
      }
      return { ok: false, nextKey: false };
    };

    while ((provider = configuredProvider(provider, triedProviders))) {
      signal?.throwIfAborted();
      triedProviders.add(provider);
      const p = providers[provider], keys = providerKeys(provider), start = cursors.get(provider) || 0;
      const baseModel = p.models.includes(model) ? model : p.model;
      const alternate = ALTERNATE_MODELS[provider];
      let attempted = false;
      keysLoop: for (let offset = 0; offset < keys.length; offset++) {
        const index = (start + offset) % keys.length, key = keys[index], id = cooldownId(provider, key);
        const readyAt = cooldowns.get(id) || 0;
        if (readyAt > now()) {
          skippedCooled.push({ provider, p, key, id, baseModel, alternate, readyAt });
          continue;
        }
        cursors.set(provider, (index + 1) % keys.length);
        attempted = true;
        const attempt = await tryKeyCandidates({ provider, p, key, id, baseModel, alternate });
        if (attempt.ok) return attempt.result;
        if (!attempt.nextKey) break keysLoop;
      }
      if (!attempted) errors.push(new Error(p.name + ' 密钥均处于冷却中'));
      provider = fallbackOf(provider);
    }
    // 所有候选厂商均在冷却中时，兜底放行冷却最早到期的单个候选避免全部锁死。
    if (attemptedProviders.size === 0 && skippedCooled.length) {
      skippedCooled.sort((a, b) => a.readyAt - b.readyAt);
      const attempt = await tryKeyCandidates(skippedCooled[0]);
      if (attempt.ok) return attempt.result;
    }
    if (errors.length) throw exhausted(errors, Math.max(1, attemptedProviders.size));
    throw new Error('未配置环境变量密钥，回退密钥未配置');
  } catch (error) {
    const clean = new Error(redact(error?.message || '模型请求失败', secrets));
    clean.status = error.status;
    clean.code = error.code;
    clean.triedProviders = error.triedProviders;
    throw clean;
  }
}

/** 探测厂商连通性，失败摘要也经过全量密钥脱敏。 */
export async function probeProvider(id) {
  const p = providers[id], key = providerKeys(id)[0];
  if (!p || !key) throw new Error('该厂商未配置环境变量');
  const start = Date.now();
  try {
    const r = await fetch(p.base + '/models', { headers: { Authorization: 'Bearer ' + key }, signal: AbortSignal.timeout(12000) });
    if (!r.ok) return { id, ok: false, status: r.status, elapsedMs: Date.now() - start };
    const data = JSON.parse(redact(await readModelResponse(r)));
    return { id, ok: true, status: r.status, elapsedMs: Date.now() - start, models: (data.data || []).map(x => x.id).filter(x => typeof x === 'string') };
  } catch (error) { return { id, ok: false, elapsedMs: Date.now() - start, error: redact(error.message) }; }
}
/** 将 OpenAI 兼容用量规范化为账本格式。 */
function responseUsage(response) { return response.usage ? { input_tokens: response.usage.prompt_tokens, cached_input_tokens: response.usage.prompt_cache_hit_tokens ?? response.usage.prompt_tokens_details?.cached_tokens ?? 0, output_tokens: response.usage.completion_tokens } : null; }
/** 解析已脱敏的响应，格式错误不回显原始响应内容。 */
function parseResponse(raw) {
  try { return JSON.parse(raw); }
  catch { throw Object.assign(new Error('模型响应格式不完整；原始响应已保存，可以继续修复'), { code: 'MODEL_OUTPUT_INVALID' }); }
}
/** 生成单次 JSON 能力结果；BYOK 负载不添加厂商专属思考字段。 */
export async function complete({ provider, model, prompt, signal, timeoutMs = 90000, byok = null, safetyOptions, now, cooldownMs, onAttempt }) {
  const body = { model, messages: [{ role: 'system', content: 'You implement runtime combat ability programs. Return ONLY a JSON object matching the supplied schema. Do not use tools.' }, { role: 'user', content: prompt }], stream: false, max_tokens: 4096, response_format: { type: 'json_object' } };
  const route = await postCompletion({ provider, model, body, signal, timeoutMs, byok, safetyOptions, now, cooldownMs, onAttempt });
  const response = parseResponse(route.raw), content = response.choices?.[0]?.message?.content;
  if (typeof content !== 'string' || !content.trim()) throw new Error('模型没有返回可用的 JSON 正文');
  if (response.choices[0].finish_reason === 'length') throw new Error('模型输出达到本次上限，未采用截断源码');
  let result;
  try { result = JSON.parse(content.replace(/^```(?:json)?\s*/, '').replace(/\s*```$/, '')); }
  catch { throw Object.assign(new Error('模型没有返回完整的 JSON 能力格式'), { code: 'MODEL_OUTPUT_INVALID' }); }
  return { response, result, usage: responseUsage(response), provider: route.provider, model: route.model };
}

/** 保存脱敏原文后返回助手工具调用，保留无效输出供续作修复。 */
export async function completeTurn({ provider, model, messages, tools, signal, timeoutMs = 90000, onRaw = () => {}, byok = null, safetyOptions, now, cooldownMs, reasoningEffort, excludeProviders, excludeModels, onAttempt }) {
  const body = { model, messages, tools, tool_choice: 'auto', stream: false, max_tokens: 8192 };
  if (!byok && reasoningEffort) body.reasoningEffort = reasoningEffort;
  const route = await postCompletion({ provider, model, body, signal, timeoutMs, byok, safetyOptions, onRaw, now, cooldownMs, onAttempt, triedProviders: new Set(excludeProviders), excludeModels });
  const response = parseResponse(route.raw), choice = response.choices?.[0], message = choice?.message, usage = responseUsage(response);
  if (!message) throw Object.assign(new Error('模型未返回有效消息'), { code: 'MODEL_OUTPUT_INVALID', usage });
  return { response, message: { role: 'assistant', content: message.content ?? null, ...(message.tool_calls ? { tool_calls: message.tool_calls } : {}) }, usage, finishReason: choice.finish_reason, provider: route.provider, model: route.model };
}
