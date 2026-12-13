import dns from 'node:dns';
import https from 'node:https';
import { isIP } from 'node:net';

export const BYOK_HEADERS = Object.freeze({ baseUrl: 'x-ashwood-byok-base-url', apiKey: 'x-ashwood-byok-api-key', model: 'x-ashwood-byok-model', fallbackModels: 'x-ashwood-byok-fallback-models' });
export const MAX_BYOK_RESPONSE_BYTES = 2 * 1024 * 1024;
const restrictedAddressMessage = '自定义网关地址解析到受限内网或保留地址，已拒绝连接';
const controls = /[\x00-\x1f\x7f]/;

/** 生成可由 HTTP 胶水直接识别的中文参数错误。 */
function invalid(message) { return Object.assign(new Error(message), { status: 400 }); }

/** 替换全部候选凭据；空字符串不参与替换。 */
function redact(message, keys) {
  let text = String(message);
  for (const key of [...keys].filter(Boolean).sort((a, b) => b.length - a.length)) text = text.replaceAll(key, '[redacted]');
  return text;
}

/** 只接受默认端口的 HTTPS 地址，不允许内嵌凭据与片段。 */
function parseGatewayUrl(value) {
  let url;
  try { url = new URL(value); } catch { throw invalid('仅支持 https:// 默认 443 端口的 OpenAI 兼容网关地址'); }
  if (url.protocol !== 'https:' || (url.port && url.port !== '443') || url.username || url.password || url.hash || String(value).includes('#')) {
    throw invalid('仅支持 https:// 默认 443 端口的 OpenAI 兼容网关地址，且不能包含凭据或片段');
  }
  return url;
}

/** 提取普通对象或 Headers 中的 BYOK 三项配置，空白配置视为未启用。 */
export function extractByokConfig(headers) {
  const values = Object.fromEntries(Object.entries(BYOK_HEADERS).map(([field, name]) => {
    const value = typeof headers?.get === 'function' ? headers.get(name) : Object.entries(headers || {}).find(([key]) => key.toLowerCase() === name)?.[1];
    return [field, value ?? ''];
  }));
  if (Object.values(values).every(value => typeof value === 'string' && !value.trim())) return null;
  if ([values.baseUrl, values.apiKey, values.model].some(value => typeof value !== 'string' || !value.trim())) throw invalid('BYOK 配置不完整，请同时填写 BaseURL、API Key 与模型名称');
  return validateByokConfig(values);
}

/** 规范化并冻结凭据，错误中不回显任何用户配置。 */
export function validateByokConfig({ baseUrl, apiKey, model, fallbackModels } = {}) {
  if (typeof baseUrl !== 'string') throw invalid('请填写合法的 BYOK 网关地址');
  const url = parseGatewayUrl(baseUrl.trim());
  if (typeof apiKey !== 'string' || controls.test(apiKey) || apiKey.trim().length < 12) throw invalid('API Key 长度至少需要 12 个字符，且不能包含控制字符');
  if (typeof model !== 'string' || controls.test(model) || !model.trim() || model.trim().length > 128) throw invalid('模型名称长度须为 1—128 个字符，且不能包含控制字符');
  const ids = fallbackModels === undefined || fallbackModels === '' ? []
    : typeof fallbackModels === 'string' ? fallbackModels.split(',') : fallbackModels;
  if (!Array.isArray(ids) || ids.some(id => typeof id !== 'string' || !id.trim() || id.trim().length > 128 || controls.test(id) || id.includes(','))) {
    throw invalid('备用模型名称须为 1—128 个字符，且不能包含逗号或控制字符');
  }
  const fallback = [...new Set(ids.map(id => id.trim()))].filter(id => id !== model.trim()).slice(0, 8);
  return Object.freeze({ ...(fallback.length ? { fallbackModels: Object.freeze(fallback) } : {}), baseUrl: url.href.replace(/\/+$/, ''), apiKey: apiKey.trim(), model: model.trim() });
}

/** 将已确认合法的 IPv6 展开为八个 16 位组，兼容点分 IPv4 尾部。 */
function ipv6Groups(ip) {
  let text = ip.toLowerCase();
  if (text.includes('.')) {
    const colon = text.lastIndexOf(':'), bytes = text.slice(colon + 1).split('.').map(Number);
    text = text.slice(0, colon + 1) + ((bytes[0] << 8) | bytes[1]).toString(16) + ':' + ((bytes[2] << 8) | bytes[3]).toString(16);
  }
  const [head, tail] = text.split('::');
  const left = head ? head.split(':').map(n => parseInt(n, 16)) : [];
  const right = tail ? tail.split(':').map(n => parseInt(n, 16)) : [];
  return text.includes('::') ? [...left, ...Array(8 - left.length - right.length).fill(0), ...right] : left;
}

/** 逐位检查地址及隧道内嵌 IPv4；非法输入一律拒绝。 */
export function isForbiddenIp(ip) {
  if (typeof ip !== 'string') return true;
  const address = ip.split('%')[0], family = isIP(address);
  if (family === 4) {
    const [a, b, c] = address.split('.').map(Number);
    return a === 0 || a === 10 || a === 127 || (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && (b === 168 || (b === 0 && (c === 0 || c === 2)))) ||
      (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) ||
      (a === 203 && b === 0 && c === 113) || a >= 224;
  }
  if (family !== 6) return true;
  const g = ipv6Groups(address);
  if (g.every(n => n === 0) || (g.slice(0, 7).every(n => n === 0) && g[7] === 1)) return true;
  if ((g[0] & 0xfe00) === 0xfc00 || (g[0] & 0xffc0) === 0xfe80 || (g[0] & 0xffc0) === 0xfec0 ||
      (g[0] & 0xff00) === 0xff00 || (g[0] === 0x100 && g.slice(1, 4).every(n => n === 0)) ||
      (g[0] === 0x2001 && g[1] === 0xdb8)) return true;
  // 映射、兼容、NAT64 与 6to4 都检查内嵌 IPv4，不能只检查地址文本前缀。
  const mapped = g.slice(0, 5).every(n => n === 0) && g[5] === 0xffff;
  const compatible = g.slice(0, 6).every(n => n === 0);
  const nat64 = g[0] === 0x64 && g[1] === 0xff9b && ((g[2] === 0 && g.slice(3, 6).every(n => n === 0)) || g[2] === 1);
  if (mapped || compatible || nat64 || g[0] === 0x2002) {
    const hi = g[0] === 0x2002 ? g[1] : g[6], lo = g[0] === 0x2002 ? g[2] : g[7];
    return isForbiddenIp([hi >> 8, hi & 255, lo >> 8, lo & 255].join('.'));
  }
  return false;
}

/** 只向客户端暴露固定说明，避免回显地址、凭据或中止原因。 */
function gatewayError(publicMessage, status = 400) {
  return Object.assign(new Error(publicMessage), { publicMessage, status });
}

/** 允许取消等待，全量解析后检查每条记录。 */
export async function resolveAndValidatePublicAddress(hostname, { lookup = dns.promises.lookup, signal, timeoutMs } = {}) {
  const cancelled = () => gatewayError('自定义网关域名解析已取消', 499);
  if (signal?.aborted) throw cancelled();
  const host = hostname.replace(/^\[|\]$/g, '');
  if (isIP(host.split('%')[0])) {
    if (isForbiddenIp(host)) throw invalid(restrictedAddressMessage);
    return [{ address: host, family: isIP(host.split('%')[0]) }];
  }
  let timer, onAbort;
  try {
    const interrupted = new Promise((_, reject) => {
      onAbort = () => reject(cancelled());
      signal?.addEventListener('abort', onAbort, { once: true });
      if (Number.isFinite(timeoutMs)) {
        timer = setTimeout(() => reject(gatewayError('自定义网关域名解析超时', 504)), timeoutMs);
      }
    });
    const pending = Promise.resolve().then(() => lookup(host, { all: true }));
    // 系统解析器可能在请求结束后才失败，接住迟到的拒绝。
    pending.catch(() => {});
    const addresses = await Promise.race([pending, interrupted]);
    if (!Array.isArray(addresses) || !addresses.length || addresses.some(entry => isForbiddenIp(entry?.address))) throw invalid(restrictedAddressMessage);
    return addresses.map(entry => ({ address: entry.address, family: isIP(entry.address.split('%')[0]) }));
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
  }
}

/** 统一预检研究网关；离线占位域名在真正连接时仍须经安全请求器解析。 */
export async function validateByokGatewayHeaders(headers, { lookup, signal, timeoutMs = 5000 } = {}) {
  let byok;
  try {
    byok = extractByokConfig(headers);
  } catch (error) {
    throw gatewayError(error.message.replace(/https?:\/\//gi, 'HTTPS ').replace(/[\\/]/g, ' ').replace(/[a-z]:/gi, ''));
  }
  if (!byok) return null;
  const { hostname } = new URL(byok.baseUrl);
  if (/(^|\.)(localhost|local|internal)\.?$/i.test(hostname)) throw gatewayError(restrictedAddressMessage);
  try {
    await resolveAndValidatePublicAddress(hostname, { lookup, signal, timeoutMs });
  } catch (error) {
    if (error.publicMessage) throw error;
    if (error.status === 400) throw gatewayError(restrictedAddressMessage);
    if (!['ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED', 'ETIMEDOUT', 'ENODATA', 'ESERVFAIL'].includes(error.code)) {
      throw gatewayError('自定义网关域名解析异常，请稍后重试');
    }
  }
  return byok;
}

/** 通过固定公网 DNS、连接地址复检和响应限额执行 HTTPS JSON 请求。 */
export async function safeHttpsRequest({ method = 'POST', url, headers = {}, body, timeoutMs = 90000, maxBytes = MAX_BYOK_RESPONSE_BYTES, signal, lookup, requestFn = https.request, redactKeys = [] }) {
  const keys = Array.isArray(redactKeys) ? redactKeys : [redactKeys];
  try {
    const urlObj = parseGatewayUrl(url);
    if (signal?.aborted) throw new Error('BYOK 请求已取消');
    const hostname = urlObj.hostname.replace(/^\[|\]$/g, '');
    const limit = Math.min(MAX_BYOK_RESPONSE_BYTES, Number.isFinite(maxBytes) && maxBytes >= 0 ? maxBytes : MAX_BYOK_RESPONSE_BYTES);
    return await new Promise((resolve, reject) => {
      let req, response, timer, pinned, detachSocket, settled = false;
      /** 单次结束请求并解除取消与超时监听，避免重复结算。 */
      const finish = (error, result) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        detachSocket?.();
        signal?.removeEventListener('abort', onAbort);
        if (error) { reject(error); response?.destroy(); req?.destroy(); }
        else resolve(result);
      };
      /** 中断时不转发可能携带凭据的调用方 reason。 */
      const onAbort = () => finish(new Error('BYOK 请求已取消'));
      /** 只把预先验证的地址交给连接层，不再执行第二次 DNS 查询。 */
      const pinnedLookup = (host, opts, cb) => {
        if (typeof opts === 'function') { cb = opts; opts = {}; }
        if (opts?.all) cb(null, [{ ...pinned }]);
        else cb(null, pinned.address, pinned.family);
      };
      /** 拒绝重定向并在累计字节超过上限时立即销毁响应流。 */
      const onResponse = res => {
        response = res;
        res.on('error', error => finish(error));
        res.on('aborted', () => finish(new Error('BYOK 网关响应意外中断')));
        if (settled) { res.destroy(); return; }
        if (res.statusCode >= 300 && res.statusCode < 400) { finish(new Error('BYOK 网关不允许 HTTP 重定向')); return; }
        let size = 0;
        const chunks = [];
        res.on('data', chunk => {
          if (settled) return;
          const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          size += bytes.length;
          if (size > limit) { finish(new Error('BYOK 网关响应体超过 2 MiB 上限')); return; }
          chunks.push(bytes);
        });
        res.on('end', () => finish(null, { ok: res.statusCode >= 200 && res.statusCode < 300, status: res.statusCode, text: Buffer.concat(chunks).toString('utf8') }));
        res.on('close', () => { if (!settled) finish(new Error('BYOK 网关响应意外关闭')); });
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      timer = setTimeout(() => finish(new Error('BYOK 网关请求超时')), timeoutMs);
      if (signal?.aborted) return onAbort();
      resolveAndValidatePublicAddress(urlObj.hostname, { lookup }).then(addresses => {
        if (settled) return;
        pinned = addresses[0];
        req = requestFn({ protocol: 'https:', hostname, port: 443, path: urlObj.pathname + urlObj.search, method, servername: hostname, lookup: pinnedLookup, headers: { ...headers, 'Content-Type': 'application/json' }, timeout: timeoutMs }, onResponse);
        req.on('error', error => finish(error));
        req.on('timeout', () => finish(new Error('BYOK 网关请求超时')));
        req.on('socket', socket => {
          /** 新建和复用连接均检查实际地址，包含连接完成后的地址。 */
          const check = () => { if (socket.remoteAddress && isForbiddenIp(socket.remoteAddress)) finish(invalid(restrictedAddressMessage)); };
          if (settled) return;
          check();
          if (!settled && socket.connecting !== false) {
            socket.once('connect', check);
            socket.once('secureConnect', check);
            detachSocket = () => {
              socket.off('connect', check);
              socket.off('secureConnect', check);
            };
          }
        });
        req.once('close', () => {
          if (!response) finish(new Error('BYOK 网关连接已关闭'));
          else detachSocket?.();
        });
        if (method === 'GET') req.end();
        else req.end(JSON.stringify(body));
      }).catch(error => finish(error));
    });
  } catch (error) {
    const clean = new Error(redact(error?.message || 'BYOK 网关请求失败', keys));
    if (error?.status) clean.status = error.status;
    throw clean;
  }
}

export function safeHttpsPostJson(options) {
  return safeHttpsRequest({ ...options, method: 'POST' });
}
