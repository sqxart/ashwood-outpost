import { validateByokConfig, safeHttpsRequest } from './llm-safety.mjs';
import { redact } from '../providers.mjs';

const ping = { type: 'function', function: { name: 'ping', description: '确认连接', parameters: { type: 'object', properties: {} } } };

function chatChoice(response) {
  if (!response.ok) return null;
  try {
    const message = JSON.parse(response.text).choices?.[0]?.message;
    return message?.role === 'assistant' && (typeof message.content === 'string' || Array.isArray(message.tool_calls)) ? message : null;
  } catch { return null; }
}

export async function probeByok({ baseUrl, apiKey, candidateModels = [] }, { lookup, requestFn, signal, timeoutMs = 12000 } = {}) {
  const config = validateByokConfig({ baseUrl, apiKey, model: 'probe' });
  const endpoint = new URL(config.baseUrl);
  const keys = [config.apiKey, config.baseUrl, endpoint.hostname];
  const request = (path, method, body) => safeHttpsRequest({
    method, url: config.baseUrl + path, headers: { Authorization: 'Bearer ' + config.apiKey },
    body, timeoutMs, lookup, requestFn, signal, redactKeys: keys,
  });
  let listed = [];
  try {
    const response = await request('/models', 'GET');
    if (response.ok) {
      const items = JSON.parse(response.text).data;
      if (Array.isArray(items)) listed = items.map(item => item?.id);
    }
  } catch (error) {
    if (error.status === 400 || signal?.aborted || error.message.includes('超时')) throw error;
  }
  const candidates = listed.length ? listed : Array.isArray(candidateModels) ? candidateModels : [];
  const ids = [...new Set(candidates.filter(id => typeof id === 'string' && id.trim() && id.length <= 128 &&
    !/[\x00-\x1f\x7f,]/.test(id) && !/embedding|(?:^|[-_/])tts|whisper|image|moderation/i.test(id) &&
    !id.includes(config.apiKey)).map(id => id.trim()))].slice(0, 8);
  const models = [];
  let cursor = 0;
  async function worker() {
    while (cursor < ids.length && !signal?.aborted) {
      const index = cursor++, id = ids[index], start = performance.now();
      let chatOk = false, toolCallingOk = false, note;
      try {
        const body = { model: id, messages: [{ role: 'user', content: 'ping' }], max_tokens: 24 };
        let response = await request('/chat/completions', 'POST', { ...body, tools: [ping], tool_choice: { type: 'function', function: { name: 'ping' } } });
        let message = chatChoice(response);
        toolCallingOk = Boolean(message?.tool_calls?.some(call => call?.function?.name === 'ping'));
        if (!message && [400, 422].includes(response.status)) {
          response = await request('/chat/completions', 'POST', body);
          message = chatChoice(response);
        }
        chatOk = Boolean(message);
        note = chatOk ? (toolCallingOk ? '支持工具调用' : '仅对话') : (response.ok ? '未返回有效对话' : 'HTTP ' + response.status);
      } catch (error) {
        note = redact(error.message, keys);
      }
      models[index] = { id, chatOk, toolCallingOk, latencyMs: Math.round(performance.now() - start), note };
    }
  }
  await Promise.all([worker(), worker()]);
  return { ok: true, listedCount: listed.length, models };
}
