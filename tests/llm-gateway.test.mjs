import fs from 'node:fs';
import { probeByok } from '../src/byok-probe.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { startTestServer, stopTestChild } from './verify-process.mjs';
import { EventEmitter } from 'node:events';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, readdirSync, rmSync, appendFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { BYOK_HEADERS, MAX_BYOK_RESPONSE_BYTES, extractByokConfig, validateByokConfig, isForbiddenIp, resolveAndValidatePublicAddress, safeHttpsPostJson } from '../src/llm-safety.mjs';
import { providers, providerList, parseKeyRing, resetKeyCooldowns, KEY_COOLDOWN_MS, redact, complete, completeTurn, fallbackOf } from '../providers.mjs';
import { GlobalDailyBudget, JobLedger, JobScheduler } from '../src/job-ledger.mjs';
import { Research } from '../src/research.mjs';

// 这里的所有密钥均为离线测试假串，不能用于真实服务。
const alpha = 'fake-ark-key-alpha-123', beta = 'fake-ark-key-beta-456', ds = 'fake-ds-key-789';
const byok = Object.freeze({ baseUrl: 'https://gateway.example.com/v1', apiKey: 'fake-byok-key-offline-123', model: 'offline-model' });
const publicLookup = async () => [{ address: '1.1.1.1', family: 4 }];

/** 创建独立测试目录，永不读取或改写玩家 data 目录。 */
function temporary(t) {
  const directory = mkdtempSync(join(tmpdir(), 'ashwood-llm-gateway-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}
/** 暂时设置测试环境并在结束后准确恢复缺失值。 */
function environment(t, values) {
  const saved = Object.fromEntries(Object.keys(values).map(key => [key, process.env[key]]));
  for (const [key, value] of Object.entries(values)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
  t.after(() => { for (const [key, value] of Object.entries(saved)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; } resetKeyCooldowns(); });
  resetKeyCooldowns();
}
/** 构造 OpenAI 兼容响应，支持 JSON 生成与工具轮次两条路径。 */
function completion(content = JSON.stringify({ supported: true, source: 'function step(){return {ops:[]};}' })) {
  return JSON.stringify({ choices: [{ message: { role: 'assistant', content }, finish_reason: 'stop' }], usage: { prompt_tokens: 5, completion_tokens: 2 } });
}
/** 以 EventEmitter 模拟 HTTPS 请求与响应，任何测试均不建立网络连接。 */
function fakeHttps({ status = 200, chunks = ['{}'], error = null, remote = '1.1.1.1', socketAfterConnect = null, inspect = () => {}, hang = false } = {}) {
  const state = { requests: [], response: null, request: null };
  state.requestFn = (options, callback) => {
    const req = new EventEmitter(); state.request = req; state.requests.push(options);
    req.destroy = () => { req.destroyed = true; };
    req.end = body => {
      queueMicrotask(() => {
        try {
          inspect(options, JSON.parse(body));
          const socket = new EventEmitter(); socket.remoteAddress = remote;
          req.emit('socket', socket);
          if (socketAfterConnect) { socket.remoteAddress = socketAfterConnect; socket.emit('connect'); }
          if (req.destroyed || hang) return;
          if (error) { req.emit('error', new Error(error)); return; }
          const res = new EventEmitter(); res.statusCode = status;
          res.destroy = () => { res.destroyed = true; }; state.response = res;
          callback(res);
          for (const chunk of chunks) { if (res.destroyed) break; res.emit('data', chunk); }
          if (!res.destroyed) res.emit('end');
        } catch (err) { req.emit('error', err); }
      });
    };
    return req;
  };
  return state;
}
/** 构造仅改存储根与 providers 导入地址的 model 内存副本。 */
function modelUrl(directory, settings = {}) {
  mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, 'CONTRACT.md'), 'offline contract');
  writeFileSync(join(directory, 'settings.json'), JSON.stringify({ provider: 'volcengine', model: 'deepseek-v4.1-flash', strongModel: 'deepseek-v4-pro', timeoutMs: 1000, maxCalls: null, ...settings }));
  const source = readFileSync(new URL('../model.mjs', import.meta.url), 'utf8')
    .replace("'./providers.mjs'", JSON.stringify(new URL('../providers.mjs', import.meta.url).href))
    .replace('const root=path.dirname(fileURLToPath(import.meta.url));', 'const root=' + JSON.stringify(directory) + ';')
    .replaceAll("process.env.ASHWOOD_USAGE_DIR||path.join(root,'data')", "path.join(root,'usage')");
  return 'data:text/javascript;base64,' + Buffer.from(source).toString('base64');
}
/** 扫描本测试目录里的实际落盘文件，确认没有凭据值或凭据字段。 */
function assertNoCredentials(directory, secrets = [byok.apiKey, byok.baseUrl]) {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const file = join(directory, entry.name);
    if (entry.isDirectory()) assertNoCredentials(file, secrets);
    else {
      const text = readFileSync(file, 'utf8');
      for (const secret of secrets) assert.equal(text.includes(secret), false, `凭据写入 ${entry.name}`);
      assert.doesNotMatch(text, /"(?:apiKey|baseUrl)"\s*:/);
    }
  }
}

test('BYOK 请求头提取与配置严格校验', () => {
  assert.equal(extractByokConfig({}), null);
  assert.equal(extractByokConfig({ [BYOK_HEADERS.apiKey]: '   ' }), null);
  assert.throws(() => extractByokConfig({ [BYOK_HEADERS.apiKey]: byok.apiKey }), { status: 400, message: 'BYOK 配置不完整，请同时填写 BaseURL、API Key 与模型名称' });
  for (const baseUrl of ['http://example.com/v1', 'https://example.com:8443/v1', 'https://user:pass@example.com/v1', 'https://example.com/v1#hash', 'https://example.com/v1#', 'broken']) assert.throws(() => validateByokConfig({ ...byok, baseUrl }), { status: 400 });
  for (const apiKey of ['short', 'fake-key\n123456', 'fake-key\x00123456', 'fake-key\r123456']) assert.throws(() => validateByokConfig({ ...byok, apiKey }), { status: 400 });
  for (const model of ['', 'x'.repeat(129), 'model\nname']) assert.throws(() => validateByokConfig({ ...byok, model }), { status: 400 });
  const headers = { 'X-Ashwood-Byok-Base-Url': ' https://gateway.example.com:443/v1/// ', 'X-Ashwood-Byok-Api-Key': ' ' + byok.apiKey + ' ', 'X-Ashwood-Byok-Model': ' offline-model ' };
  assert.deepEqual(extractByokConfig(headers), byok);
  assert.ok(Object.isFrozen(extractByokConfig(new Headers(headers))));
});

test('IPv4、IPv6 与全部内嵌地址形式逐位拒绝，公网边界保持可用', () => {
  const forbidden = ['127.0.0.1', '10.0.0.1', '172.16.5.4', '172.31.255.255', '192.168.1.1', '169.254.169.254', '100.64.0.1', '100.127.255.254', '0.0.0.0', '0.9.8.7', '192.0.0.9', '192.0.2.1', '198.18.0.1', '198.19.255.255', '198.51.100.2', '203.0.113.2', '224.0.0.1', '239.255.255.255', '240.0.0.1', '255.255.255.255', '::1', '::', 'fc00::1', 'fd12::1', 'fe80::1', 'febf::1', 'fec0::1', 'feff::1', 'ff02::1', '100::abcd', '2001:db8::1', '::ffff:127.0.0.1', '::ffff:7f00:1', '0:0:0:0:0:ffff:7f00:1', '::ffff:10.0.0.8', '64:ff9b::10.0.0.1', '64:ff9b::a00:1', '64:ff9b:1:abcd::a00:1', '::a00:1', '::127.0.0.1', '2002:7f00:1::1', 'fe80::1%eth0', '', 'not-an-ip', '999.0.0.1', '1::2::3', null];
  for (const ip of forbidden) assert.equal(isForbiddenIp(ip), true, String(ip));
  for (const ip of ['1.1.1.1', '8.8.8.8', '100.63.255.255', '100.128.0.0', '172.15.255.255', '172.32.0.0', '198.17.255.255', '198.20.0.0', '2606:4700:4700::1111', '::ffff:808:808', '64:ff9b::808:808', '64:ff9b:1::808:808', '::808:808', '2002:808:808::1']) assert.equal(isForbiddenIp(ip), false, ip);
});

test('DNS 拒绝任意混合内网记录和空结果，字面地址不执行 DNS', async () => {
  for (const addresses of [[], [{ address: '1.1.1.1' }, { address: '10.0.0.1' }], [{ address: '2606:4700:4700::1111' }, { address: '::ffff:7f00:1' }]]) {
    await assert.rejects(resolveAndValidatePublicAddress('example.com', { lookup: async () => addresses }), { status: 400, message: '自定义网关地址解析到受限内网或保留地址，已拒绝连接' });
  }
  const lookup = () => assert.fail('IP 字面量不应执行 DNS');
  assert.deepEqual(await resolveAndValidatePublicAddress('[2606:4700:4700::1111]', { lookup }), [{ address: '2606:4700:4700::1111', family: 6 }]);
  await assert.rejects(resolveAndValidatePublicAddress('[::1]', { lookup }), { status: 400 });
});

test('HTTPS 固定首个公网地址并正确设置 SNI、端口、路径与 JSON 头', async () => {
  let lookups = 0;
  const mock = fakeHttps({ chunks: ['{"ok":', 'true}'], inspect: (options, body) => {
    assert.equal(options.protocol, 'https:'); assert.equal(options.method, 'POST');
    assert.equal(options.hostname, 'gateway.example.com'); assert.equal(options.servername, options.hostname);
    assert.equal(options.port, 443); assert.equal(options.path, '/v1/chat/completions?q=1');
    assert.equal(options.headers['Content-Type'], 'application/json'); assert.deepEqual(body, { test: true });
    options.lookup(options.hostname, {}, (err, address, family) => { assert.equal(err, null); assert.equal(address, '1.1.1.1'); assert.equal(family, 4); });
    options.lookup(options.hostname, { all: true }, (err, addresses) => assert.deepEqual(addresses, [{ address: '1.1.1.1', family: 4 }]));
    options.lookup(options.hostname, (err, address) => assert.equal(address, '1.1.1.1'));
  } });
  const result = await safeHttpsPostJson({ url: byok.baseUrl + '/chat/completions?q=1', body: { test: true }, lookup: async (host, options) => {
    assert.equal(host, 'gateway.example.com'); assert.deepEqual(options, { all: true }); lookups++;
    return lookups === 1 ? [{ address: '1.1.1.1', family: 4 }, { address: '8.8.8.8', family: 4 }] : [{ address: '127.0.0.1', family: 4 }];
  }, requestFn: mock.requestFn });
  assert.deepEqual(result, { ok: true, status: 200, text: '{"ok":true}' }); assert.equal(lookups, 1);
});

test('HTTPS URL 与混合 DNS 在建立请求前拒绝', async () => {
  const requestFn = () => assert.fail('安全校验失败不得建立请求');
  for (const url of ['http://example.com', 'https://example.com:8443', 'https://u:p@example.com', 'https://example.com#hash']) await assert.rejects(safeHttpsPostJson({ url, body: {}, requestFn }), { status: 400 });
  await assert.rejects(safeHttpsPostJson({ url: byok.baseUrl, body: {}, requestFn, lookup: async () => [{ address: '1.1.1.1' }, { address: '127.0.0.1' }] }), { status: 400 });
});

test('重定向、超大响应与实际内网连接均立即销毁', async () => {
  for (const setup of [{ status: 302, errorMessage: 'BYOK 网关不允许 HTTP 重定向' }, { chunks: [Buffer.alloc(MAX_BYOK_RESPONSE_BYTES + 64)], errorMessage: 'BYOK 网关响应体超过 2 MiB 上限' }, { remote: '127.0.0.1', errorMessage: '受限内网' }, { remote: null, socketAfterConnect: '::ffff:7f00:1', errorMessage: '受限内网' }]) {
    const mock = fakeHttps(setup);
    await assert.rejects(safeHttpsPostJson({ url: byok.baseUrl, body: {}, maxBytes: MAX_BYOK_RESPONSE_BYTES * 2, lookup: publicLookup, requestFn: mock.requestFn }), new RegExp(setup.errorMessage));
    assert.equal(mock.request.destroyed, true);
    if (mock.response) assert.equal(mock.response.destroyed, true);
  }
  const exact = fakeHttps({ chunks: [Buffer.alloc(MAX_BYOK_RESPONSE_BYTES)] });
  assert.equal((await safeHttpsPostJson({ url: byok.baseUrl, body: {}, lookup: publicLookup, requestFn: exact.requestFn })).text.length, MAX_BYOK_RESPONSE_BYTES);
  const smaller = fakeHttps({ chunks: [Buffer.alloc(33)] });
  await assert.rejects(safeHttpsPostJson({ url: byok.baseUrl, body: {}, maxBytes: 32, lookup: publicLookup, requestFn: smaller.requestFn }), /2 MiB/);
});

test('出站错误脱敏，并可通过取消或超时终止', async () => {
  const mock = fakeHttps({ error: 'transport failed ' + byok.apiKey });
  await assert.rejects(safeHttpsPostJson({ url: byok.baseUrl, body: {}, lookup: publicLookup, requestFn: mock.requestFn, redactKeys: [byok.apiKey] }), error => { assert.match(error.message, /\[redacted\]/); assert.equal(error.stack.includes(byok.apiKey), false); return true; });
  const stalled = fakeHttps({ hang: true });
  await assert.rejects(safeHttpsPostJson({ url: byok.baseUrl, body: {}, lookup: publicLookup, requestFn: stalled.requestFn, timeoutMs: 5 }), /超时/);
  assert.equal(stalled.request.destroyed, true);
  const controller = new AbortController(), cancelled = fakeHttps({ hang: true });
  const promise = safeHttpsPostJson({ url: byok.baseUrl, body: {}, lookup: publicLookup, requestFn: cancelled.requestFn, signal: controller.signal });
  await new Promise(resolve => setImmediate(resolve)); controller.abort(byok.apiKey);
  await assert.rejects(promise, /已取消/); assert.equal(cancelled.request.destroyed, true);
});

test('火山密钥轮询、五分钟冷却、恢复与全量密钥脱敏', async t => {
  environment(t, { VOLCENGINE_ARK_KEYS: ` ${alpha},${beta},${alpha}, ,`, DEEPSEEK_API_KEY: ds });
  assert.equal(KEY_COOLDOWN_MS, 300_000); assert.deepEqual(parseKeyRing(process.env.VOLCENGINE_ARK_KEYS), [alpha, beta]);
  assert.equal(providerList().find(p => p.id === 'volcengine').configured, true);
  assert.equal(JSON.stringify(providerList()).includes(alpha), false);
  let clock = 1000; const sent = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const key = options.headers.Authorization.slice(7); sent.push(key);
    const body = JSON.parse(options.body); assert.equal('thinking' in body, false); assert.equal('enable_thinking' in body, false);
    return key === alpha && clock < 301000 ? { ok: false, status: 429, text: async () => alpha + beta } : { ok: true, status: 200, text: async () => completion() };
  });
  const args = { provider: 'volcengine', model: providers.volcengine.model, prompt: 'offline', now: () => clock };
  assert.equal((await complete(args)).provider, 'volcengine'); assert.deepEqual(sent, [alpha, beta]);
  clock = 300999; await complete(args); assert.deepEqual(sent, [alpha, beta, beta]);
  clock = 301000; await complete(args); assert.equal(sent.at(-1), alpha);
  assert.equal(redact(alpha + ' ' + beta + ' ' + ds, [alpha, beta]), '[redacted] [redacted] [redacted]');
});

test('火山全冷却或未配置时回退 DeepSeek，合法强模型保留', async t => {
  environment(t, { VOLCENGINE_ARK_KEYS: alpha + ',' + beta, DEEPSEEK_API_KEY: ds });
  const sent = [], raw = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const key = options.headers.Authorization.slice(7), body = JSON.parse(options.body); sent.push({ key, body });
    assert.equal('thinking' in body, false);
    if (key !== ds) return { ok: false, status: key === alpha ? 429 : 403, text: async () => 'account restricted quota ' + alpha + beta + ds };
    return { ok: true, text: async () => completion() };
  });
  const first = await completeTurn({ provider: 'volcengine', model: providers.volcengine.model, messages: [], tools: [], onRaw: text => raw.push(text) });
  assert.equal(first.provider, 'deepseek'); assert.equal(first.model, 'deepseek-flash'); assert.deepEqual(sent.map(x => x.key), [alpha, beta, ds]);
  await complete({ provider: 'volcengine', model: 'deepseek-v4-pro', prompt: 'offline' });
  assert.equal(sent.at(-1).body.model, 'deepseek-v4-pro'); assert.equal(sent.length, 4);
  for (const key of [alpha, beta, ds]) assert.equal(raw.join('').includes(key), false);
  delete process.env.VOLCENGINE_ARK_KEYS;
  assert.equal((await complete({ provider: 'volcengine', model: providers.volcengine.model, prompt: 'offline' })).provider, 'deepseek');
  delete process.env.DEEPSEEK_API_KEY;
  await assert.rejects(complete({ provider: 'volcengine', model: providers.volcengine.model, prompt: 'offline' }), /回退密钥未配置/);
});

test('非配额 403 不轮换；仅 DashScope 带厂商思考字段；所有异常清除候选密钥', async t => {
  environment(t, { VOLCENGINE_ARK_KEYS: alpha + ',' + beta, DEEPSEEK_API_KEY: ds, DASHSCOPE_API_KEY: 'fake-dashscope-key-123', QIANWEN_TOKEN_PLAN_KEY: 'fake-qianwen-plan-key-123', ZHIPU_API_KEY: 'fake-zhipu-key-123', MIMO_API_KEY: 'fake-mimo-key-123' });
  const sent = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    sent.push({ url, body: JSON.parse(options.body) });
    if (url.includes('volces')) return { ok: false, status: 403, text: async () => 'permission denied ' + alpha + ' ' + beta };
    if (url.includes('deepseek')) throw new Error('offline transport test.invalid:777 ' + alpha + ' ' + beta + ' ' + ds);
    return { ok: true, text: async () => completion() };
  });
  await assert.rejects(complete({ provider: 'volcengine', model: providers.volcengine.model, prompt: 'offline' }), error => { assert.match(error.message, /HTTP 403/); for (const key of [alpha, beta]) assert.equal(error.message.includes(key), false); return true; });
  assert.equal(sent.length, 1);
  await assert.rejects(completeTurn({ provider: 'deepseek', model: providers.deepseek.model, messages: [], tools: [] }), error => { assert.match(error.message,/模型网络连接失败/); for (const key of [alpha, beta, ds,'test.invalid','777']) assert.equal(error.stack.includes(key), false); return true; });
  for (const provider of ['dashscope', 'qianwen-plan', 'zhipu', 'mimo']) for (const call of [complete, completeTurn]) {
    await call({ provider, model: providers[provider].model, prompt: 'offline', messages: [], tools: [] });
    const body = sent.at(-1).body; assert.equal('thinking' in body, false);
    assert.equal(body.enable_thinking, (provider === 'dashscope' || provider === 'qianwen-plan') ? false : undefined);
  }
});

test('BYOK 两种调用均绕开 fetch，并清除响应与错误中的凭据', async t => {
  t.mock.method(globalThis, 'fetch', () => assert.fail('BYOK 不得调用 fetch'));
  for (const call of [complete, completeTurn]) {
    const mock = fakeHttps({ chunks: [completion(JSON.stringify({ supported: true, source: 'source', note: byok.apiKey + ' ' + byok.baseUrl }))], inspect: (options, body) => {
      assert.equal(options.headers.Authorization, 'Bearer ' + byok.apiKey); assert.equal(body.model, byok.model);
      assert.equal('thinking' in body, false); assert.equal('enable_thinking' in body, false);
    } });
    const raw = [];
    const result = await call({ provider: 'dashscope', model: 'ignored', byok, prompt: 'offline', messages: [], tools: [], onRaw: text => raw.push(text), safetyOptions: { lookup: publicLookup, requestFn: mock.requestFn } });
    assert.equal(result.provider, 'byok'); assert.equal(result.model, byok.model);
    for (const secret of [byok.apiKey, byok.baseUrl]) { assert.equal(JSON.stringify(result).includes(secret), false); assert.equal(raw.join('').includes(secret), false); }
  }
  const mock = fakeHttps({ error: byok.apiKey + ' at ' + byok.baseUrl });
  await assert.rejects(complete({ byok, prompt: 'offline', safetyOptions: { lookup: publicLookup, requestFn: mock.requestFn } }), error => { assert.equal(error.stack.includes(byok.apiKey), false); assert.equal(error.stack.includes(byok.baseUrl), false); return true; });
});

test('公共日预算和访客额度已满仍允许 BYOK，结算退款保持额度不变', t => {
  const directory = temporary(t), usageFile = join(directory, 'usage.jsonl');
  const budget = new GlobalDailyBudget({ usageFile, jobBudget: 1, tokenBudget: 10 });
  budget.start('public-job', 'session', 'research');
  const session = { key: 'session', quotaUsed: 10, vip: false }, ledger = new JobLedger({ session, budget, filename: join(directory, 'jobs.json') });
  assert.throws(() => ledger.begin('research'), { status: 429 });
  const before = budget.usage();
  const job = ledger.begin('research', { byok: true });
  assert.equal(job.byok, true); assert.equal(job.reservedQuota, 0); assert.equal(session.quotaUsed, 10);
  appendFileSync(usageFile, JSON.stringify({ id: 'byok-call', jobId: job.id, byok: true, startedAt: new Date().toISOString(), usage: { input_tokens: 10000, output_tokens: 10000 } }) + '\n');
  assert.deepEqual(budget.usage(), before);
  ledger.finish(job.id, { status: 'ready', calls: 1, candidate: {} }); assert.equal(session.quotaUsed, 10);
  const cancelled = ledger.begin('research', { byok: true }); ledger.finish(cancelled.id, { status: 'cancelled' }); assert.equal(session.quotaUsed, 10);
  assertNoCredentials(directory);
});

test('模型内存副本自动回退并记实际厂商；BYOK 跳过预算且落盘零凭据', async t => {
  const directory = temporary(t), model = await import(modelUrl(directory));
  environment(t, { VOLCENGINE_ARK_KEYS: undefined, DEEPSEEK_API_KEY: ds });
  t.mock.method(globalThis, 'fetch', async url => url.includes('volces') ? { ok: false, status: 429, text: async () => 'quota exhausted' } : { ok: true, text: async () => completion() });
  await model.agentTurn({ messages: [], tools: [], folder: join(directory, 'public') });
  assert.equal(model.ledger()[0].provider, 'deepseek'); assert.equal(model.ledger()[0].model, 'deepseek-flash');
  process.env.VOLCENGINE_ARK_KEYS = alpha + ',' + beta;
  await model.agentTurn({ messages: [], tools: [], folder: join(directory, 'cooled') });
  assert.equal(model.ledger()[1].provider, 'deepseek'); assert.equal(model.ledger()[1].model, 'deepseek-flash');
  delete process.env.VOLCENGINE_ARK_KEYS;
  model.settings.maxCalls = 0;
  await assert.rejects(model.agentTurn({ messages: [], tools: [], folder: join(directory, 'blocked') }), /上限已用完/);
  delete process.env.DEEPSEEK_API_KEY;
  const mock = fakeHttps({ chunks: [completion(JSON.stringify({ supported: true, source: 'function step(){return {ops:[]};}', note: byok.apiKey + ' ' + byok.baseUrl }))] });
  const options = { byok, safetyOptions: { lookup: publicLookup, requestFn: mock.requestFn } };
  await model.generate({ request: '离线生成测试', tier: 2, options });
  await model.agentTurn({ messages: [{ role: 'user', content: 'echo ' + byok.apiKey + ' ' + byok.baseUrl }], tools: [], folder: join(directory, 'byok'), options });
  const records = model.ledger().filter(row => row.byok);
  assert.equal(records.length, 2); assert.ok(records.every(row => row.provider === 'byok' && row.model === byok.model));
  assertNoCredentials(directory);
});

test('研究 runner 收到瞬态凭据；进度、失败、成功、续作与取消均不持久化', async t => {
  const directory = temporary(t); let received;
  const queue = new Research(directory, { runner: async (data, progress) => {
    received = data.byok; progress({ stage: 'echo ' + data.byok.apiKey, apiKey: data.byok.apiKey, byok: data.byok });
    return { candidate: { generationId: 'offline-generation', name: '离线测试', source: 'source', description: data.byok.baseUrl } };
  } });
  const job = queue.start('测试瞬态凭据传递', null, { byok });
  assert.equal(queue.byokCreds.size, 1); assert.equal(Object.hasOwn(job, 'byok'), false);
  await queue.workers.get(job.id).done;
  assert.deepEqual(received, byok); assert.equal(job.status, 'ready'); assert.equal(queue.byokCreds.size, 0);
  assert.equal(JSON.stringify(queue.public()).includes(byok.apiKey), false); assert.equal(JSON.stringify(queue.public()).includes(byok.baseUrl), false);
  queue.dismiss(job.id);
  queue.runner = async data => { received = data.byok; throw Object.assign(new Error(data.byok.apiKey + ' ' + data.byok.baseUrl), { generationId: 'offline-resume' }); };
  const failed = queue.start('测试失败凭据清理', null, { byok }); await queue.workers.get(failed.id).done;
  assert.equal(failed.status, 'failed'); assert.equal(queue.byokCreds.size, 0);
  queue.resume(failed.id, '重试', { byok }); await queue.workers.get(failed.id).done;
  assert.deepEqual(received, byok); assert.equal(queue.byokCreds.size, 0);
  const scheduler = new JobScheduler({ maxConcurrentJobs: 1 }); await scheduler.acquire('occupant'); queue.scheduler = scheduler;
  const cancelled = queue.start('测试取消凭据清理', null, { byok });
  assert.equal(queue.byokCreds.size, 1); await queue.cancel(cancelled.id); scheduler.release('occupant');
  assert.equal(queue.byokCreds.size, 0); queue.dismiss(cancelled.id);
  assertNoCredentials(directory);
});

test('真实 research-worker 经 coding-agent 和 model 自动读取 workerData.byok，离线完成安全 HTTPS 闭环', async t => {
  const directory = temporary(t), usageFile = join(directory, 'usage.jsonl');
  const code = `
    import assert from 'node:assert/strict';
    import https from 'node:https';
    import dns from 'node:dns';
    import {EventEmitter} from 'node:events';
    import {workerData} from 'node:worker_threads';
    import {dirname,join} from 'node:path';
    // 工作线程只使用离线替身，保证真实研发模块不访问网络与玩家目录。
    process.env.ASHWOOD_USAGE_DIR=dirname(workerData.outputRoot);
    for(const name of ['VOLCENGINE_ARK_KEYS','DEEPSEEK_API_KEY'])delete process.env[name];
    globalThis.fetch=()=>{throw Error('BYOK must not fetch');};
    dns.promises.lookup=async()=>[{address:'1.1.1.1',family:4}];
    https.request=(options,callback)=>{
      assert.equal(options.servername,'gateway.example.com');
      options.lookup(options.hostname,{},(err,address)=>assert.equal(address,'1.1.1.1'));
      const req=new EventEmitter();req.destroy=()=>{};
      req.end=raw=>queueMicrotask(()=>{
        const body=JSON.parse(raw);assert.equal(body.model,workerData.byok.model);assert.equal('thinking' in body,false);
        const res=new EventEmitter();res.statusCode=200;res.destroy=()=>{};callback(res);
        res.emit('data',Buffer.from(JSON.stringify({choices:[{message:{role:'assistant',content:null,tool_calls:[{id:'offline-tool',type:'function',function:{name:'report_blocker',arguments:JSON.stringify({reason:'离线闭环已验证',missingCapability:'offline fixture'})}}]},finish_reason:'tool_calls'}]})));
        res.emit('end');
      });return req;
    };
    const model=await import(${JSON.stringify(new URL('../model.mjs', import.meta.url).href)});model.settings.maxCalls=0;
    await import(${JSON.stringify(new URL('../src/research-worker.mjs', import.meta.url).href)});
  `;
  const queue = new Research(directory, { outputRoot: join(directory, 'generated'), workerURL: new URL('data:text/javascript,' + encodeURIComponent(code)) });
  const job = queue.start('真实工作线程网关闭环', null, { byok }); const handle = queue.workers.get(job.id);
  t.after(async () => { if (!handle.finished) await queue.cancel(job.id); });
  await handle.done;
  assert.equal(job.error, '离线闭环已验证'); assert.equal(queue.byokCreds.size, 0);
  const rows = readFileSync(usageFile, 'utf8').trim().split('\n').map(line => JSON.parse(line));
  assert.ok(rows.length >= 2); assert.ok(rows.every(row => row.byok === true && row.provider === 'byok' && row.model === byok.model));
  assertNoCredentials(directory);
});

test('Responses 无状态重放工具调用，合并系统指令、正文与用量', async t => {
  environment(t, { OPENAI_API_KEY: 'offline-openai-responses' });
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(url, 'https://api.openai.com/v1/responses');
    requests.push(JSON.parse(options.body));
    const output = requests.length === 1
      ? [{ type: 'message', content: [{ text: '准备' }] }, { type: 'function_call', id: 'fc_1', call_id: 'c1', name: 'inspect', arguments: '{}' }]
      : [{ type: 'message', content: [{ text: '{"supported":' }, { text: 'true}' }] }];
    return { ok: true, text: async () => JSON.stringify({ status: 'completed', output,
      usage: { input_tokens: 30, output_tokens: 12, input_tokens_details: { cached_tokens: 4 } } }) };
  });
  const messages = [{ role: 'system', content: '规则一' }, { role: 'user', content: '请检查' }, { role: 'system', content: '规则二' }];
  const tools = [{ type: 'function', function: { name: 'inspect', description: '检查', parameters: { type: 'object', properties: {} } } }];
  const route = { provider: 'openai', model: 'gpt-6.2-astra' };
  const first = await completeTurn({ ...route, messages, tools, reasoningEffort: 'high' });
  assert.deepEqual(first.usage, { input_tokens: 30, cached_input_tokens: 4, output_tokens: 12 });
  assert.equal(first.finishReason, 'tool_calls');
  assert.equal(first.message.tool_calls[0].id, 'c1');
  await completeTurn({ ...route, messages: [...messages, first.message, { role: 'tool', tool_call_id: 'c1', content: '通过' }], tools });
  assert.deepEqual(requests[1].input, [{ role: 'user', content: '请检查' }, { role: 'assistant', content: '准备' },
    { type: 'function_call', call_id: 'c1', name: 'inspect', arguments: '{}' }, { type: 'function_call_output', call_id: 'c1', output: '通过' }]);
  assert.equal(requests[0].instructions, '规则一\n\n规则二');
  assert.deepEqual(requests[0].tools, [{ type: 'function', ...tools[0].function }]);
  assert.deepEqual(requests[0].reasoning, { effort: 'high' });
  assert.equal(requests[0].max_output_tokens, 8192);
  assert.deepEqual((await complete({ ...route, prompt: '返回 JSON' })).result, { supported: true });
  assert.deepEqual(requests[2].text, { format: { type: 'json_object' } });
});

test('OpenAI 与千问 Token Plan 按状态切换模型、厂商，火山与 DeepSeek 仍可修复模型名', async t => {
  const planKey = 'offline-qianwen-fallback', openaiKey = 'offline-openai-fallback';
  environment(t, { OPENAI_API_KEY: openaiKey, QIANWEN_TOKEN_PLAN_KEY: planKey, VOLCENGINE_ARK_KEYS: alpha, DEEPSEEK_API_KEY: ds });
  let arkStatus = 400;
  const sent = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const { model } = JSON.parse(options.body);
    sent.push(model);
    const status = url.includes('openai.com') ? 404
      : url.includes('token-plan.maas.qianwenaiapi.com') ? (model === 'qwen3.8-max' ? 404 : 200)
      : url.includes('volces') ? arkStatus
      : model === 'deepseek-flash' ? 400 : 200;
    return { ok: status === 200, status, text: async () => status === 200 ? completion() : 'offline' };
  });
  const result = await complete({ provider: 'openai', model: 'gpt-6.2-astra', prompt: '离线检查' });
  assert.equal(result.provider, 'qianwen-plan');
  assert.equal(result.model, 'deepseek-v4.1-flash');
  assert.deepEqual(sent, ['gpt-6.2-astra', 'gpt-6.2-sol', 'qwen3.8-max', 'deepseek-v4.1-flash']);
  for (arkStatus of [400, 401, 404, 502]) {
    sent.length = 0;
    const route = await completeTurn({ provider: 'volcengine', model: providers.volcengine.model, messages: [], tools: [] });
    assert.equal(route.model, 'deepseek-chat');
    assert.deepEqual(sent, [providers.volcengine.model, ...([400, 404].includes(arkStatus) ? ['ark-code-latest'] : []), 'deepseek-flash', 'deepseek-chat']);
  }
});

test('造法连续两轮纯文本后保留工具上下文并切换厂商，账本区分实际模型', async t => {
  const { runCodingAgent } = await import('../coding-agent.mjs');
  const directory = temporary(t), model = await import(modelUrl(directory, { provider: 'openai', model: 'gpt-6.2-sol' }));
  environment(t, { OPENAI_API_KEY: 'offline-openai-textonly', QIANWEN_TOKEN_PLAN_KEY: 'offline-plan-textonly' });
  const sent = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const body = JSON.parse(options.body);
    sent.push(body.model);
    const raw = url.includes('openai.com')
      ? { output: [{ type: 'message', content: [{ text: '需要检查' }] }] }
      : { choices: [{ message: { role: 'assistant', tool_calls: [{ id: 'block', type: 'function', function: { name: 'report_blocker', arguments: JSON.stringify({ reason: '结束离线试验', missingCapability: '离线示例' }) } }] } }] };
    if (url.includes('token-plan.maas.qianwenaiapi.com')) assert.equal(body.messages.filter(m => m.role === 'assistant' && m.content === '需要检查').length, 2);
    return { ok: true, text: async () => JSON.stringify(raw) };
  });
  const result = await runCodingAgent({ request: '离线路由试验', tier: 1, runtimeRoot: directory,
    outputRoot: join(directory, 'generated'), turn: model.agentTurn, maxTurns: 2 });
  assert.ok(result.unsupported);
  assert.deepEqual(sent, ['gpt-6.2-sol', 'gpt-6.2-sol', 'qwen3.8-max']);
  assert.deepEqual(model.modelState().statsByModel.map(({ provider, calls, successes, failures, successRate }) => [provider, calls, successes, failures, successRate]),
    [['openai', 2, 2, 0, 1], ['qianwen-plan', 1, 1, 0, 1]]);
});

test('BYOK 通过已验证的安全通道按选择顺序切换模型', async () => {
  const sent = [], statuses = [429, 502, 200];
  const requestFn = (options, callback) => fakeHttps({ status: statuses[sent.length], chunks: [completion()],
    inspect: (_options, body) => sent.push(body.model) }).requestFn(options, callback);
  const result = await completeTurn({ byok: { ...byok, fallbackModels: ['second', 'third'] },
    messages: [], tools: [], safetyOptions: { lookup: publicLookup, requestFn } });
  assert.deepEqual(sent, [byok.model, 'second', 'third']);
  assert.equal(result.provider, 'byok');
  assert.equal(result.model, 'third');
});

/** 在内存替换浏览器的共享模块路径，无需 document 或 window 即可导入。 */
async function workshopModule() {
  const source = readFileSync(new URL('../public/workshop-ui.mjs', import.meta.url), 'utf8').replace("'/shared/economy.mjs'", JSON.stringify(new URL('../src/economy.mjs', import.meta.url).href));
  return import('data:text/javascript;base64,' + Buffer.from(source).toString('base64'));
}

test('工坊纯函数无 DOM、无存储或 SecurityError 均安全；合法配置生成并清除请求头', async t => {
  const storageDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'localStorage'), docDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'document');
  t.after(() => { if (storageDescriptor) Object.defineProperty(globalThis, 'localStorage', storageDescriptor); else delete globalThis.localStorage; if (docDescriptor) Object.defineProperty(globalThis, 'document', docDescriptor); else delete globalThis.document; });
  delete globalThis.localStorage; delete globalThis.document;
  const ui = await workshopModule(), cfg = { enabled: true, ...byok };
  const direct = await import('../public/workshop-ui.mjs'); assert.equal(direct.BYOK_STORAGE_KEY, ui.BYOK_STORAGE_KEY);
  assert.equal(ui.BYOK_STORAGE_KEY, 'ashwood.byok.v1');
  for (const unavailable of [false, true]) {
    if (unavailable) Object.defineProperty(globalThis, 'localStorage', { configurable: true, get() { throw new DOMException('storage blocked', 'SecurityError'); } });
    assert.equal(ui.readByokConfig().enabled, false); assert.deepEqual(ui.saveByokConfig(cfg), cfg); assert.equal(ui.clearByokConfig().enabled, false); assert.deepEqual(ui.getByokHeaders(), {});
  }
  const store = new Map();
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: { getItem: key => store.get(key) ?? null, setItem: (key, value) => store.set(key, value), removeItem: key => store.delete(key) } });
  assert.equal(ui.validateClientByok({ ...cfg, baseUrl: 'http://example.com' }).error, '仅支持 https:// 默认 443 端口的 OpenAI 兼容网关地址');
  assert.equal(ui.validateClientByok({ ...cfg, baseUrl: 'https://example.com:8443' }).ok, false);
  assert.equal(ui.validateClientByok({ ...cfg, apiKey: 'short' }).error, 'API Key 长度至少需要 12 个字符');
  assert.equal(ui.validateClientByok({ ...cfg, model: ' ' }).error, '请填写模型名称');
  assert.throws(() => ui.saveByokConfig({ ...cfg, apiKey: 'short' }), /至少需要 12/);
  ui.saveByokConfig({ ...cfg, baseUrl: byok.baseUrl + '/' });
  assert.deepEqual(ui.getByokHeaders(), { 'X-Ashwood-Byok-Base-Url': byok.baseUrl, 'X-Ashwood-Byok-Api-Key': byok.apiKey, 'X-Ashwood-Byok-Model': byok.model });
  const saved = ui.saveByokConfig({ ...cfg, fallbackModels: ['second', byok.model, 'third', 'second'] });
  assert.deepEqual(saved.fallbackModels, ['second','third']);
  assert.equal(ui.getByokHeaders()['X-Ashwood-Byok-Fallback-Models'], 'second,third');
  assert.deepEqual(extractByokConfig(ui.getByokHeaders()), { ...byok, fallbackModels: ['second','third'] });
  ui.saveByokConfig({ ...cfg, enabled: false }); assert.deepEqual(ui.getByokHeaders(), {});
  ui.clearByokConfig(); assert.equal(store.size, 0); assert.deepEqual(ui.getByokHeaders(), {});
  store.set(ui.BYOK_STORAGE_KEY, '{broken'); assert.equal(ui.readByokConfig().enabled, false);
  store.set(ui.BYOK_STORAGE_KEY, JSON.stringify({ ...cfg, model: '' })); assert.deepEqual(ui.getByokHeaders(), {});
  assert.doesNotThrow(() => { ui.showWorkshopToast('offline'); assert.equal(ui.latestBadge(), null); const compass = ui.createSpellCompass(); compass.render(); compass.apply(); const workshop = ui.createWorkshopUI(); workshop.renderJobs({}); workshop.renderLibrary({}); workshop.renderSlotBar({}); });
});

test('BYOK 面板惰性挂载一次，按钮真实执行保存、重建恢复、校验提示与清除', async t => {
  const descriptors = Object.fromEntries(['document', 'localStorage'].map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  t.after(() => { for (const [key, descriptor] of Object.entries(descriptors)) { if (descriptor) Object.defineProperty(globalThis, key, descriptor); else delete globalThis[key]; } });
  const stored = new Map(), nodes = new Map(), panels = [];
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: { getItem: key => stored.get(key) ?? null, setItem: (key, value) => stored.set(key, value), removeItem: key => stored.delete(key) } });
  /** 最小 DOM 替身只解析挂载控件；事件直接调用产品代码绑定的处理器。 */
  const document = {
    getElementById: id => nodes.get(id) || null,
    querySelector: selector => selector === '.research-panel' ? { append: node => { panels.push(node); nodes.set(node.id, node); } } : null,
    createElement: tag => {
      const buttons = new Map();
      return {
        tagName: tag, querySelector: selector => buttons.get(selector),
        set innerHTML(html) {
          this.markup = html;
          for (const match of html.matchAll(/<(input|p)\b([^>]*\bid="([^"]+)"[^>]*)>/g)) nodes.set(match[3], { value: '', checked: false, type: /\btype="([^"]+)"/.exec(match[2])?.[1], textContent: '' });
          for (const name of ['save', 'clear']) buttons.set('[data-byok-' + name + ']', {});
        },
      };
    },
  };
  Object.defineProperty(globalThis, 'document', { configurable: true, value: document });
  const ui = await workshopModule(), workshop = ui.createWorkshopUI();
  workshop.renderJobs({}); workshop.renderSlotBar({}); workshop.renderLibrary({});
  assert.equal(panels.length, 1); assert.equal(panels[0].id, 'byokPanel');
  assert.match(panels[0].markup, /自带模型网关（BYOK · 跳过站内额度限制）/);
  assert.equal(nodes.get('byokApiKey').type, 'password');
  assert.match(panels[0].markup, /autocomplete="off"/);
  assert.equal(nodes.get('byokStatus').textContent, '未启用（使用前哨公共算力）');
  nodes.get('byokEnabled').checked = true;
  nodes.get('byokBaseUrl').value = byok.baseUrl;
  nodes.get('byokApiKey').value = 'short';
  nodes.get('byokModel').value = byok.model;
  panels[0].querySelector('[data-byok-save]').onclick();
  assert.equal(nodes.get('byokStatus').textContent, 'API Key 长度至少需要 12 个字符'); assert.equal(stored.size, 0);
  nodes.get('byokApiKey').value = byok.apiKey;
  panels[0].querySelector('[data-byok-save]').onclick();
  assert.equal(nodes.get('byokStatus').textContent, '已启用本地 BYOK 网关'); assert.equal(ui.getByokHeaders()['X-Ashwood-Byok-Api-Key'], byok.apiKey);
  nodes.clear(); workshop.renderJobs({}); assert.equal(panels.length, 2);
  assert.equal(nodes.get('byokEnabled').checked, true); assert.equal(nodes.get('byokApiKey').value, byok.apiKey);
  panels[1].querySelector('[data-byok-clear]').onclick();
  assert.equal(nodes.get('byokEnabled').checked, false); assert.equal(nodes.get('byokApiKey').value, '');
  assert.equal(nodes.get('byokStatus').textContent, '未启用（使用前哨公共算力）'); assert.equal(stored.size, 0); assert.deepEqual(ui.getByokHeaders(), {});
});

test('工坊按勾选顺序保存主模型与兜底模型，禁用探测失败的选项', async t => {
  const ui = await workshopModule();
  const nodes = new Map(), stored = new Map();
  function element() {
    return { children: [], value: '', append(...items) { this.children.push(...items); },
      replaceChildren(...items) { this.children = items; }, querySelector(key) { return nodes.get(key); } };
  }
  const host = { append(panel) { nodes.set(panel.id, panel); } };
  for (const key of ['byokEnabled','byokBaseUrl','byokApiKey','byokModel','byokModelList','byokStatus',
    '[data-byok-probe]','[data-byok-save]','[data-byok-clear]']) nodes.set(key, element());
  const document = { querySelector: () => host, getElementById: id => nodes.get(id), createElement: element };
  for (const [key, value] of Object.entries({ document, localStorage: {
    getItem: k => stored.get(k), setItem: (k, v) => stored.set(k, v), removeItem: k => stored.delete(k),
  } })) {
    const descriptor = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { configurable: true, value });
    t.after(() => { if (descriptor) Object.defineProperty(globalThis, key, descriptor); else delete globalThis[key]; });
  }
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(url, '/api/byok-probe');
    assert.deepEqual(JSON.parse(options.body), { baseUrl: byok.baseUrl, apiKey: byok.apiKey, candidateModels: [] });
    return { ok: true, json: async () => ({ models: [
      { id: 'slow', chatOk: true, note: '仅对话', latencyMs: 3 },
      { id: 'fast', chatOk: true, note: '支持工具调用', latencyMs: 1 },
      { id: 'down', chatOk: false, note: 'HTTP 503', latencyMs: 2 },
    ] }) };
  });
  ui.createWorkshopUI().renderJobs({});
  nodes.get('byokBaseUrl').value = byok.baseUrl;
  nodes.get('byokApiKey').value = byok.apiKey;
  nodes.get('byokEnabled').checked = true;
  await nodes.get('[data-byok-probe]').onclick();
  const boxes = nodes.get('byokModelList').children.map(label => label.children[0]);
  assert.equal(boxes[2].disabled, true);
  for (const index of [1, 0]) { boxes[index].checked = true; boxes[index].onchange(); }
  assert.equal(nodes.get('byokModel').value, 'fast');
  nodes.get('[data-byok-save]').onclick();
  assert.equal(ui.getByokHeaders()['X-Ashwood-Byok-Fallback-Models'], 'slow');
});

test('探测接口拒绝内网，列出对话模型并用两路请求验证工具调用', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'ashwood-byok-probe-'));
  let server;
  t.after(async () => {
    await stopTestChild(server?.child);
    rmSync(directory, { recursive: true, force: true });
  });
  const preload = join(directory, 'probe-transport.mjs');
  writeFileSync(preload, `
    import https from 'node:https';
    import { EventEmitter } from 'node:events';
    let active = 0;
    https.request = (options, receive) => {
      const req = new EventEmitter();
      req.destroy = () => {};
      req.end = payload => {
        if (options.hostname !== '1.1.1.1' || ++active > 2) throw new Error('探测目标或并发数错误');
        const res = new EventEmitter();
        res.statusCode = 200;
        let data;
        if (options.method === 'GET') {
          if (payload !== undefined || options.path !== '/v1/models') throw new Error('模型清单请求错误');
          if (options.headers.Authorization.endsWith('candidate-only')) res.statusCode = 404;
          data = {data: ['tools','chat','reject','embedding-a','tools'].map(id => ({id}))};
        } else {
          const body = JSON.parse(payload);
          if (body.model === 'reject') res.statusCode = 401;
          if (body.model === 'chat' && body.tools) res.statusCode = 400;
          data = { choices: [{message: body.tools ?
            {role:'assistant',tool_calls:[{function:{name:body.tools[0].function.name}}]} : {role:'assistant',content:'pong'}}] };
        }
        setTimeout(() => { active--; receive(res); res.emit('data',JSON.stringify(data)); res.emit('end'); }, 10);
      };
      return req;
    };
  `);
  server = await startTestServer(directory, { NODE_OPTIONS: '--import ' + pathToFileURL(preload).href });
  const post = (data, headers = {}) => fetch(server.base + '/api/byok-probe', { method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(data) });
  const blocked = await post({ baseUrl: 'https://127.0.0.1/v1', apiKey: byok.apiKey });
  assert.equal(blocked.status, 400);
  assert.match((await blocked.json()).error, /受限内网/);
  const response = await post({ baseUrl: 'https://1.1.1.1/v1', apiKey: byok.apiKey });
  assert.equal(response.status, 200);
  const result = await response.json();
  assert.equal(result.listedCount, 5);
  assert.deepEqual(result.models.map(m => [m.id,m.chatOk,m.toolCallingOk]), [
    ['tools',true,true], ['chat',true,false], ['reject',false,false],
  ]);
  assert.ok(result.models.every(m => m.latencyMs >= 0 && m.note));
  const fallback = await post({ candidateModels: ['tools','tools'] }, {
    [BYOK_HEADERS.baseUrl]: 'https://1.1.1.1/v1', [BYOK_HEADERS.apiKey]: 'fake-key-candidate-only',
  });
  assert.deepEqual((await fallback.json()).models.map(m => m.id), ['tools']);
  assert.ok(!readdirSync(directory).includes('usage.jsonl'));
  const stats = await (await fetch(server.base + '/api/model-stats')).json();
  assert.equal(stats.provider, 'qianwen-plan');
  assert.equal(stats.model, 'qwen3.8-max');
  assert.deepEqual(stats.statsByModel, []);
  assert.ok(stats.providers.every(p => !p.apiKey));
});

test('Gemini 兼容端点、自定义回退链 openai->gemini->dashscope 与 deepseek-v4.1-flash-1214 兜底', async t => {
  const geminiKey = 'fake-gemini-key-abc', dashKey = 'fake-dashscope-key-xyz', openaiKey = 'fake-openai-402';
  environment(t, {
    OPENAI_API_KEY: openaiKey,
    GEMINI_API_KEY: geminiKey,
    DASHSCOPE_API_KEY: dashKey,
    ASHWOOD_FALLBACK_CHAIN: 'openai,gemini,dashscope',
  });
  const list = providerList();
  assert.equal(list.find(p => p.id === 'openai').fallbackProvider, 'gemini');
  const gemini = list.find(p => p.id === 'gemini');
  assert.equal(gemini.configured, true);
  assert.equal(gemini.host, 'generativelanguage.googleapis.com');
  assert.equal(gemini.fallbackProvider, 'dashscope');
  const dash = list.find(p => p.id === 'dashscope');
  assert.ok(dash.models.includes('deepseek-v4.1-flash-1017'));
  assert.ok(dash.models.includes('deepseek-v4.1-flash-1214'));
  assert.ok(dash.models.includes('qwen3.8-flash'));
  assert.ok(dash.models.includes('qwen3.8-max'));
  assert.equal(dash.fallbackProvider, null);
  assert.equal(JSON.stringify(list).includes(geminiKey), false);
  assert.equal(fallbackOf('volcengine'), 'deepseek');

  const trace = [];
  const send = t.mock.method(globalThis, 'fetch', async (url, options) => {
    const body = JSON.parse(options.body);
    trace.push({ url, auth: options.headers.Authorization, model: body.model, body });
    if (url.includes('openai.com')) return { ok: false, status: 402, text: async () => 'quota exhausted ' + openaiKey };
    if (url.includes('generativelanguage.googleapis.com')) return { ok: false, status: 403, text: async () => 'forbidden ' + geminiKey };
    if (url.includes('dashscope.aliyuncs.com') && body.model === 'deepseek-v4.1-flash') return { ok: false, status: 404, text: async () => 'missing' };
    return { ok: true, status: 200, text: async () => completion() };
  });

  const routed = await complete({ provider: 'openai', model: 'gpt-6.2-sol', prompt: '三级回退试验' });
  assert.equal(routed.provider, 'dashscope');
  assert.equal(routed.model, 'deepseek-v4.1-flash-1214');
  assert.deepEqual(trace.map(item => [item.model, item.auth]), [
    ['gpt-6.2-sol', 'Bearer ' + openaiKey],
    ['gemini-3.8-flash', 'Bearer ' + geminiKey],
    ['deepseek-v4.1-flash', 'Bearer ' + dashKey],
    ['deepseek-v4.1-flash-1214', 'Bearer ' + dashKey],
  ]);
  assert.equal(trace[1].url, 'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions');
  assert.equal('enable_thinking' in trace[1].body, false);
  assert.equal('reasoningEffort' in trace[1].body, false);
  assert.equal(trace[2].body.enable_thinking, false);
  assert.equal(trace[3].body.enable_thinking, false);

  trace.length = 0;
  // 在同一替身上切换行为，收尾时一次恢复真实网络入口。
  send.mock.mockImplementation(async (url, options) => {
    const body = JSON.parse(options.body);
    trace.push({ url, model: body.model });
    if (url.includes('openai.com')) return { ok: false, status: 429, text: async () => 'rate limit' };
    return { ok: true, status: 200, text: async () => completion() };
  });
  const gemResult = await completeTurn({ provider: 'openai', model: 'gpt-6.2-sol', messages: [{ role: 'user', content: 'hi' }], tools: [] });
  assert.equal(gemResult.provider, 'gemini');
  assert.equal(gemResult.model, 'gemini-3.8-flash');
  assert.equal(redact(geminiKey + ' ' + dashKey), '[redacted] [redacted]');

  delete process.env.ASHWOOD_FALLBACK_CHAIN;
  assert.equal(fallbackOf('openai'), 'qianwen-plan');
  assert.equal(fallbackOf('qianwen-plan'), null);
  assert.equal(fallbackOf('gemini'), 'dashscope');
  assert.equal(fallbackOf('dashscope'), 'qianwen-plan');
  assert.equal(fallbackOf('volcengine-agent'), 'volcengine');
});

test('通义千问默认回退千问 Token Plan，火山 Agent 限流冷却后仍可回退 Coding Plan', async t => {
  const agentKey = 'fake-agent-key-7f999', codingKey = 'fake-coding-key-4e888', planKey = 'fake-plan-key-111';
  environment(t, {
    DASHSCOPE_API_KEY: 'fake-dash-123',
    QIANWEN_TOKEN_PLAN_KEY: planKey,
    VOLCENGINE_AGENT_KEYS: agentKey,
    VOLCENGINE_ARK_KEYS: codingKey,
  });
  let clock = 1000;
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    calls.push({ url, auth: options.headers.Authorization, model: JSON.parse(options.body).model });
    if (url.includes('dashscope.aliyuncs.com')) return { ok: false, status: 429, text: async () => 'dashscope quota ' + agentKey };
    if (url.includes('/api/plan/v3/')) return { ok: false, status: 429, text: async () => 'agent rate limit' };
    return { ok: true, status: 200, text: async () => completion() };
  });

  const first = await complete({ provider: 'dashscope', model: 'deepseek-v4.1-flash', prompt: '默认千问互备', now: () => clock });
  assert.equal(first.provider, 'qianwen-plan');
  assert.equal(first.model, 'deepseek-v4.1-flash');

  calls.length = 0;
  const volcFallback = await complete({ provider: 'volcengine-agent', model: 'deepseek-v4.1-flash', prompt: '双火山池回退', now: () => clock });
  assert.equal(volcFallback.provider, 'volcengine');
  assert.deepEqual(calls.map(c => [new URL(c.url).pathname, c.auth]), [
    ['/api/plan/v3/chat/completions', 'Bearer ' + agentKey],
    ['/api/coding/v3/chat/completions', 'Bearer ' + codingKey],
  ]);

  // Agent Plan 密钥仍在冷却期时直接跳过 /api/plan/v3，直接命中 Coding Plan
  calls.length = 0;
  const second = await completeTurn({ provider: 'volcengine-agent', model: 'deepseek-v4.1-flash', messages: [{ role: 'user', content: 'hi' }], tools: [], now: () => clock + 1000 });
  assert.equal(second.provider, 'volcengine');
  assert.equal(calls.length, 1);
  assert.equal(new URL(calls[0].url).pathname, '/api/coding/v3/chat/completions');
  assert.equal(redact(agentKey + ' ' + codingKey + ' ' + planKey), '[redacted] [redacted] [redacted]');
});

test('千问 Token Plan 专属端点、404 切 deepseek-v4.1-flash 且默认仅走单通道', async t => {
  const planKey = 'fake-sk-sp-plan-key-999', dashKey = 'fake-sk-dash-key-888';
  environment(t, {
    QIANWEN_TOKEN_PLAN_KEY: planKey,
    DASHSCOPE_API_KEY: dashKey,
  });
  assert.equal(fallbackOf('qianwen-plan'), null);
  const seen = [];
  const send = t.mock.method(globalThis, 'fetch', async (url, options) => {
    const body = JSON.parse(options.body);
    seen.push({ url, auth: options.headers.Authorization, model: body.model, enableThinking: body.enable_thinking });
    if (url.includes('token-plan.maas.qianwenaiapi.com') && body.model === 'qwen3.8-max') {
      return { ok: false, status: 404, text: async () => 'missing model ' + planKey };
    }
    return { ok: true, status: 200, text: async () => completion() };
  });

  const alt = await complete({ provider: 'qianwen-plan', model: 'qwen3.8-max', prompt: 'plan fallback' });
  assert.equal(alt.provider, 'qianwen-plan');
  assert.equal(alt.model, 'deepseek-v4.1-flash');
  assert.deepEqual(seen.map(s => [new URL(s.url).hostname, s.model, s.enableThinking]), [
    ['token-plan.maas.qianwenaiapi.com', 'qwen3.8-max', false],
    ['token-plan.maas.qianwenaiapi.com', 'deepseek-v4.1-flash', false],
  ]);

  seen.length = 0;
  // 默认不外跳其他厂商；显式配置回退链时仍按链切换。
  send.mock.mockImplementation(async (url, options) => {
    seen.push({ url, model: JSON.parse(options.body).model });
    if (url.includes('token-plan.maas.qianwenaiapi.com')) return { ok: false, status: 429, text: async () => 'rate limit' };
    return { ok: true, status: 200, text: async () => completion() };
  });
  await assert.rejects(
    completeTurn({ provider: 'qianwen-plan', model: 'qwen3.8-max', messages: [{ role: 'user', content: 'hi' }], tools: [] }),
    err => err.status === 429
  );
  assert.deepEqual(seen.map(s => new URL(s.url).hostname), ['token-plan.maas.qianwenaiapi.com']);
  assert.equal(redact(planKey + ' ' + dashKey), '[redacted] [redacted]');
});

test('环境变量 ASHWOOD_PROVIDER、ASHWOOD_MODEL 与 ASHWOOD_STRONG_MODEL 覆盖及非法值回落', async t => {
  const directory = temporary(t);
  environment(t, {
    ASHWOOD_PROVIDER: 'dashscope',
    ASHWOOD_MODEL: undefined,
    ASHWOOD_STRONG_MODEL: undefined,
  });
  const modelMod = await import(modelUrl(directory, { provider: 'openai', model: 'gpt-6.2-sol', strongModel: 'gpt-6.2-astra' }));
  let state = modelMod.modelState();
  assert.equal(state.provider, 'dashscope');
  assert.equal(state.model, 'deepseek-v4.1-flash');
  assert.equal(state.strongModel, null);
  assert.equal(modelMod.resolveTurnModel({ taskKind: 'ability', turnIndex: 0 }), 'deepseek-v4.1-flash');
  assert.equal(modelMod.resolveTurnModel({ taskKind: 'world-blueprint', turnIndex: 0 }), 'qwen3.8-max');

  process.env.ASHWOOD_MODEL = 'qwen-plus';
  process.env.ASHWOOD_STRONG_MODEL = 'qwen3.8-max';
  state = modelMod.modelState();
  assert.equal(state.model, 'qwen-plus');
  assert.equal(state.strongModel, 'qwen3.8-max');
  assert.equal(modelMod.resolveTurnModel({ taskKind: 'ability', turnIndex: 6 }), 'qwen3.8-max');

  process.env.ASHWOOD_PROVIDER = 'unknown-vendor';
  process.env.ASHWOOD_MODEL = 'invalid-model';
  process.env.ASHWOOD_STRONG_MODEL = 'invalid-strong';
  state = modelMod.modelState();
  assert.equal(state.provider, 'openai');
  assert.equal(state.model, 'gpt-6.2-sol');
  assert.equal(state.strongModel, 'gpt-6.2-astra');
});

test('四级优先级回退链 volcengine -> volcengine-agent -> openai -> qianwen-plan 含火山配额 403 冷却降级与脱敏', async t => {
  const arkKey = 'ark-fake-coding-111', agentKey = 'ark-fake-agent-222', openaiKey = 'sk-proj-fake-openai-333', planKey = 'sk-sp-fake-plan-444';
  environment(t, {
    VOLCENGINE_ARK_KEYS: arkKey,
    VOLCENGINE_AGENT_KEYS: agentKey,
    OPENAI_API_KEY: openaiKey,
    QIANWEN_TOKEN_PLAN_KEY: planKey,
    ASHWOOD_FALLBACK_CHAIN: 'volcengine,volcengine-agent,openai,qianwen-plan',
  });
  assert.equal(fallbackOf('volcengine'), 'volcengine-agent');
  assert.equal(fallbackOf('volcengine-agent'), 'openai');
  assert.equal(fallbackOf('openai'), 'qianwen-plan');
  assert.equal(fallbackOf('qianwen-plan'), null);

  let clock = 10_000;
  const trace = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const auth = options.headers.Authorization;
    const body = JSON.parse(options.body);
    trace.push({ url, auth, model: body.model });
    if (url.includes('/api/coding/v3/')) return { ok: false, status: 429, text: async () => 'coding quota ' + arkKey };
    if (url.includes('/api/plan/v3/')) return { ok: false, status: 403, text: async () => 'weekly quota limit exceeded ' + agentKey };
    if (url.includes('api.openai.com/v1/responses')) return { ok: false, status: 402, text: async () => 'insufficient ' + openaiKey };
    if (url.includes('token-plan.maas.qianwenaiapi.com')) return { ok: true, status: 200, text: async () => completion() };
    throw new Error('unexpected url ' + url);
  });

  const out = await completeTurn({ provider: 'volcengine', model: 'deepseek-v4.1-flash', messages: [{ role: 'user', content: 'hi' }], tools: [], now: () => clock });
  assert.equal(out.provider, 'qianwen-plan');
  assert.equal(out.model, 'deepseek-v4.1-flash');
  assert.deepEqual(trace.map(x => new URL(x.url).pathname), [
    '/api/coding/v3/chat/completions',
    '/api/plan/v3/chat/completions',
    '/v1/responses',
    '/compatible-mode/v1/chat/completions',
  ]);

  // 冷却期内第二次调用零延迟跳过双火山，直达 OpenAI -> 千问 Token Plan
  trace.length = 0;
  clock += 1000;
  const second = await completeTurn({ provider: 'volcengine', model: 'deepseek-v4.1-flash', messages: [{ role: 'user', content: 'hi2' }], tools: [], now: () => clock });
  assert.equal(second.provider, 'qianwen-plan');
  assert.deepEqual(trace.map(x => new URL(x.url).pathname), [
    '/v1/responses',
    '/compatible-mode/v1/chat/completions',
  ]);
  assert.equal(redact(`${arkKey} ${agentKey} ${openaiKey} ${planKey}`), '[redacted] [redacted] [redacted] [redacted]');
});

test('DNS 超时和外部取消立即退出，迟到的解析结果不会启动连接', {timeout: 3000}, async () => {
  let finishLookup, requests = 0;
  const options = { lookup: () => new Promise(resolve => { finishLookup = resolve; }),
    requestFn: () => { requests++; throw Error(); }, timeoutMs: 15 };
  await assert.rejects(safeHttpsPostJson({ url: byok.baseUrl, ...options }), /超时/);
  finishLookup(await publicLookup());
  const controller = new AbortController();
  const cancelled = safeHttpsPostJson({ url: byok.baseUrl, ...options, signal: controller.signal });
  controller.abort();
  await assert.rejects(cancelled, /取消/);
  finishLookup(await publicLookup());
  await assert.rejects(probeByok(byok, options), /超时/);
  finishLookup(await publicLookup());
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(requests, 0);
});

test('已连接和新建 socket 在请求完成后均无残留监听', async () => {
  const socket = Object.assign(new EventEmitter(), { remoteAddress:'1.1.1.1' });
  const requestFn = (_, respond) => {
    const req = new EventEmitter();
    req.end = () => {
      req.emit('socket', socket);
      assert.equal(socket.listenerCount('connect'), Number(socket.connecting));
      const res = Object.assign(new EventEmitter(), { statusCode:200 });
      respond(res); res.emit('end');
    };
    return req;
  };
  for (let i = 0; i < 24; i++) {
    socket.connecting = i === 0;
    await safeHttpsPostJson({ url: byok.baseUrl, lookup: publicLookup, requestFn });
    assert.equal(socket.listenerCount('connect') + socket.listenerCount('secureConnect'), 0);
  }
});

test('模型统计重复查询命中缓存，按字节续读追加并处理半个汉字和日志轮换', async t => {
  const directory = temporary(t), model = await import(modelUrl(directory));
  const dir = join(directory, 'usage'), file = join(dir, 'usage.jsonl');
  mkdirSync(dir);
  const row = { id:'a', provider:'openai', model:'内置', status:'completed' };
  writeFileSync(file, JSON.stringify(row) + '\n');
  const read = t.mock.method(fs, 'readSync');
  assert.equal(model.modelState().calls, 1);
  const calls = read.mock.callCount();
  assert.equal(model.modelState().calls, 1);
  assert.equal(read.mock.callCount(), calls);
  const pos = fs.statSync(file).size;
  const next = Buffer.from(JSON.stringify({...row,id:'b', model:'私用', byok:true}) + '\n');
  const split = next.indexOf(Buffer.from('私')) + 1;
  appendFileSync(file, next.subarray(0, split));
  assert.equal(model.modelState().calls, 1);
  assert.equal(read.mock.calls.at(-1).arguments[4], pos);
  appendFileSync(file, next.subarray(split));
  assert.equal(model.modelState().calls, 2);
  assert.equal(read.mock.calls.at(-1).arguments[4], pos + split);
  assert.equal(model.modelState({multiuser:true}).calls, 1);
  writeFileSync(file, '{}\n');
  assert.deepEqual(model.ledger(), [{}]);
  fs.renameSync(file, file + '.old');
  writeFileSync(file, JSON.stringify({...row, id:'new'}));
  assert.deepEqual(model.ledger().map(r => r.id), ['new']);
});

test('研发失败后快照不含原始上游响应或本地路径', t => {
  const dir = temporary(t);
  const raw = 'HTTP 502 <html>https://private.example/</html> at C:/secret /opt/secret';
  writeFileSync(join(dir,'research.json'), JSON.stringify([{ id:'j', status:'failed', error:raw, stage:raw }]));
  const view = new Research(dir).public();
  assert.equal(view.jobs[0].error, view.stage);
  assert.doesNotMatch(JSON.stringify(view), /private|secret|502|<html>/);
});
