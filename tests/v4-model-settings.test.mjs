import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { closeSync, existsSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setImmediate as settle, setTimeout as wait } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { Worker } from 'node:worker_threads';
import { agentTurn, modelState, REASONING_EFFORTS, resolveTurnModel, updateModelSettings } from '../model.mjs';
import { mountV4Client } from '../public/v4-client-boot.mjs';

const modelURL = new URL('../model.mjs', import.meta.url);
const settingsFile = new URL('../settings.json', import.meta.url);
const baseModel = 'qwen3.8-max', strongModel = 'qwen4-max', selectedModel = 'deepseek-v4.1-flash';

function tempDirectory(t) {
  const directory = mkdtempSync(join(tmpdir(), 'ashwood-model-settings-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

function usageFixture(t) {
  const directory = tempDirectory(t);
  const previous = process.env.ASHWOOD_USAGE_DIR;
  process.env.ASHWOOD_USAGE_DIR = directory;
  t.after(() => {
    if (previous === undefined) delete process.env.ASHWOOD_USAGE_DIR;
    else process.env.ASHWOOD_USAGE_DIR = previous;
  });
  return directory;
}

test('默认模型、强模型及可选思考强度', t => {
  usageFixture(t);
  const state = modelState();
  assert.equal(state.provider, 'qianwen-plan');
  assert.equal(state.model, baseModel);
  assert.equal(state.strongModel, strongModel);
  assert.equal(state.reasoningEffort, 'medium');
  assert.ok(state.allowedModels.includes(selectedModel));
  assert.deepEqual(state.allowedReasoningEfforts, ['low', 'medium', 'high']);
  assert.ok(Object.isFrozen(REASONING_EFFORTS));
});

test('配置独立落盘，已运行 Worker 和新加载模块可读取更新', async t => {
  const directory = usageFixture(t);
  const file = join(directory, 'model-settings.json');
  const baseline = readFileSync(settingsFile);
  const worker = new Worker(`
    const { parentPort, workerData } = require('node:worker_threads');
    const loaded = import(workerData);
    parentPort.on('message', async () => {
      const { model, reasoningEffort } = (await loaded).modelState();
      parentPort.postMessage({ model, reasoningEffort });
    });
  `, { eval: true, workerData: modelURL.href });
  t.after(() => worker.terminate());
  async function workerState() {
    const reply = once(worker, 'message');
    worker.postMessage('read');
    return (await reply)[0];
  }
  assert.deepEqual(await workerState(), { model: baseModel, reasoningEffort: 'medium' });
  updateModelSettings({ model: selectedModel, reasoningEffort: 'low', apiKey: 'ignored', baseUrl: 'ignored' });
  for (const reasoningEffort of REASONING_EFFORTS) {
    updateModelSettings({ reasoningEffort });
    assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { provider: 'qianwen-plan', model: selectedModel, reasoningEffort });
    assert.deepEqual(await workerState(), { model: selectedModel, reasoningEffort });
    assert.equal(modelState().reasoningEffort, reasoningEffort);
    assert.equal(resolveTurnModel(), selectedModel);
  }
  const reloaded = await import(modelURL.href + '?reload');
  assert.equal(reloaded.modelState().model, selectedModel);
  assert.equal(reloaded.modelState().reasoningEffort, 'high');
  assert.deepEqual(readFileSync(settingsFile), baseline);

  writeFileSync(file, JSON.stringify({ provider: 'deepseek', model: selectedModel, reasoningEffort: 'low' }));
  assert.deepEqual(await workerState(), { model: baseModel, reasoningEffort: 'low' });
  writeFileSync(file, 'invalid');
  assert.deepEqual(await workerState(), { model: baseModel, reasoningEffort: 'medium' });
});

test('拒绝未知模型、非字符串模型和 none，保留已保存配置', t => {
  const directory = usageFixture(t);
  const file = join(directory, 'model-settings.json');
  updateModelSettings({ model: selectedModel, reasoningEffort: 'low' });
  const previous = readFileSync(file);
  for (const model of ['unknown-model', 'deepseek-flash', '', null, 42]) {
    assert.throws(() => updateModelSettings({ model }), { message: '请选择当前厂商支持列表中的模型' });
  }
  assert.throws(() => updateModelSettings({ reasoningEffort: 'none' }), { message: '思考强度仅支持 low、medium、high' });
  assert.deepEqual(readFileSync(file), previous);
});

test('旧 configure 契约与已有运行时覆盖同步生效', async t => {
  const directory = usageFixture(t);
  const providerURL = new URL('../providers.mjs', import.meta.url).href;
  const isolatedFile = join(directory, 'model.mjs');
  const isolatedSettings = join(directory, 'settings.json');
  writeFileSync(isolatedFile, readFileSync(modelURL, 'utf8').replace('./providers.mjs', providerURL));
  writeFileSync(isolatedSettings, readFileSync(settingsFile));
  writeFileSync(join(directory, 'CONTRACT.md'), '');
  const isolated = await import(pathToFileURL(isolatedFile));
  const previous = process.env.DASHSCOPE_API_KEY;
  process.env.DASHSCOPE_API_KEY = 'offline-test';
  t.after(() => {
    if (previous === undefined) delete process.env.DASHSCOPE_API_KEY;
    else process.env.DASHSCOPE_API_KEY = previous;
  });
  isolated.updateModelSettings({ model: selectedModel, reasoningEffort: 'low' });
  isolated.configure('dashscope', 'qwen3.8-flash');
  assert.equal(isolated.modelState().model, 'qwen3.8-flash');
  assert.equal(isolated.modelState().reasoningEffort, 'low');
  assert.equal(JSON.parse(readFileSync(isolatedSettings, 'utf8')).model, 'qwen3.8-flash');
});

test('千问 Token Plan 与 OpenAI Responses API 使用默认设置、复杂任务与第 5 轮规则，以及显式强度', async t => {
  const directory = usageFixture(t);
  const prevPlan = process.env.QIANWEN_TOKEN_PLAN_KEY, prevOpenai = process.env.OPENAI_API_KEY;
  process.env.QIANWEN_TOKEN_PLAN_KEY = 'offline-plan-test';
  process.env.OPENAI_API_KEY = 'offline-openai-test';
  t.after(() => {
    if (prevPlan === undefined) delete process.env.QIANWEN_TOKEN_PLAN_KEY;
    else process.env.QIANWEN_TOKEN_PLAN_KEY = prevPlan;
    if (prevOpenai === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = prevOpenai;
  });

  const planRequests = [], requests = [];
  t.mock.method(globalThis, 'fetch', async (url, request) => {
    const href = String(url);
    if (href.includes('token-plan.maas.qianwenaiapi.com')) {
      assert.match(href, /\/compatible-mode\/v1\/chat\/completions$/);
      planRequests.push(JSON.parse(request.body));
      return { ok: true, text: async () => JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }] }) };
    }
    assert.match(href, /\/responses$/);
    requests.push(JSON.parse(request.body));
    return { ok: true, text: async () => JSON.stringify({
      output: [{ type: 'message', content: [{ type: 'output_text', text: 'ok' }] }],
    }) };
  });

  // 1. 默认千问 Token Plan：enable_thinking: false 与从 turnIndex>=4 / 复杂任务切换 qwen4-max
  updateModelSettings({ model: selectedModel, reasoningEffort: 'low' });
  for (const [taskKind, turnIndex, expectedModel] of [
    ['ability', 0, selectedModel],
    ['ability', 3, selectedModel],
    ['ability', 4, strongModel],
    ['fusion', 0, strongModel],
    ['world-blueprint', 0, strongModel],
    ['maintenance-v2', 0, strongModel],
  ]) {
    await agentTurn({ folder: directory, messages: [{ role: 'user', content: 'offline' }], tools: [], taskKind, turnIndex });
    assert.equal(planRequests.at(-1).model, expectedModel);
    assert.equal(planRequests.at(-1).enable_thinking, false);
  }

  // 2. 隔离 OpenAI Responses API：保留 reasoning.effort 与从 turnIndex>=4 / 复杂任务切换 gpt-6.2-astra
  const openaiDir = tempDirectory(t);
  const openaiSelected = 'gpt-6.1-sol', openaiStrong = 'gpt-6.2-astra';
  const providerURL = new URL('../providers.mjs', import.meta.url).href;
  const isoFile = join(openaiDir, 'model.mjs');
  writeFileSync(isoFile, readFileSync(modelURL, 'utf8')
    .replace('./providers.mjs', providerURL)
    .replaceAll("process.env.ASHWOOD_USAGE_DIR||path.join(root,'data')", "path.join(root,'usage')"));
  writeFileSync(join(openaiDir, 'settings.json'), JSON.stringify({ provider: 'openai', model: 'gpt-6.2-sol', strongModel: openaiStrong, reasoningEffort: 'medium', timeoutMs: 1000, maxCalls: null }));
  writeFileSync(join(openaiDir, 'CONTRACT.md'), '');
  const isoMod = await import(pathToFileURL(isoFile));
  isoMod.updateModelSettings({ model: openaiSelected, reasoningEffort: 'low' });
  const cases = [
    ['ability', 0, undefined, openaiSelected, 'low'],
    ['ability', 3, undefined, openaiSelected, 'low'],
    ['ability', 4, undefined, openaiStrong, 'high'],
    ['fusion', 0, undefined, openaiStrong, 'high'],
    ['world-blueprint', 0, undefined, openaiStrong, 'high'],
    ['maintenance-v2', 0, undefined, openaiStrong, 'high'],
    ['fusion', 0, 'medium', openaiStrong, 'medium'],
  ];
  for (const [taskKind, turnIndex, reasoningEffort, model, effort] of cases) {
    await isoMod.agentTurn({ folder: openaiDir, messages: [{ role: 'user', content: 'offline' }], tools: [], taskKind, turnIndex, options: { reasoningEffort } });
    assert.equal(requests.at(-1).model, model);
    assert.equal(requests.at(-1).reasoning.effort, effort);
  }
});

async function startServer(t, multiuser) {
  const directory = mkdtempSync(join(tmpdir(), 'ashwood-model-settings-'));
  const logfile = join(directory, 'server.log');
  let child, exit, spawnError;
  t.after(async () => {
    child?.kill();
    await exit;
    rmSync(directory, { recursive: true, force: true });
  });
  const fd = openSync(logfile, 'w');
  try {
    child = spawn(process.execPath, ['server.mjs'], {
      cwd: new URL('..', import.meta.url),
      env: {
        ...process.env, LAYERS_PORT: '0', LAYERS_DATA_DIR: directory, ASHWOOD_USAGE_DIR: directory,
        ASHWOOD_BIND: '127.0.0.1', ASHWOOD_MULTIUSER: multiuser ? '1' : '0',
      },
      windowsHide: true,
      stdio: ['ignore', fd, fd],
    });
  } finally {
    closeSync(fd);
  }
  exit = new Promise(resolve => child.once('close', resolve));
  child.once('error', error => { spawnError = error; });
  const deadline = Date.now() + 10000;
  while (Date.now() < deadline) {
    if (spawnError) throw spawnError;
    const log = readFileSync(logfile, 'utf8');
    if (child.exitCode !== null) throw new Error(`Server exited (${child.exitCode})\n${log}`);
    const origin = log.match(/Layers ready: (http:\/\/127\.0\.0\.1:\d+)\//)?.[1];
    if (origin) return { origin, directory };
    await wait(25);
  }
  throw new Error(`Server startup timed out\n${readFileSync(logfile, 'utf8')}`);
}

function postSettings(origin, body, source = origin) {
  return fetch(origin + '/api/model-settings', {
    method: 'POST',
    headers: { Origin: source, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

test('真实单机 API 公开设置并校验修改请求', { timeout: 15000 }, async t => {
  const { origin } = await startServer(t, false);
  const stats = async () => {
    const response = await fetch(origin + '/api/model-stats');
    assert.equal(response.status, 200);
    return response.json();
  };
  const defaults = await stats();
  assert.equal(defaults.model, baseModel);
  assert.equal(defaults.strongModel, strongModel);
  assert.equal(defaults.reasoningEffort, 'medium');
  assert.equal(defaults.canConfigureModel, true);
  assert.deepEqual(defaults.allowedReasoningEfforts, REASONING_EFFORTS);
  assert.ok(defaults.allowedModels.includes(selectedModel));
  assert.ok(defaults.providers.length);
  assert.deepEqual(defaults.statsByModel, []);
  assert.doesNotMatch(JSON.stringify(defaults), /apiKey|baseUrl/);

  const saved = await postSettings(origin, { model: selectedModel, reasoningEffort: 'low' });
  assert.equal(saved.status, 200);
  const result = await saved.json();
  assert.equal(result.ok, true);
  assert.equal(result.model, selectedModel);
  assert.equal(result.reasoningEffort, 'low');
  assert.equal((await stats()).model, selectedModel);
  assert.equal((await stats()).reasoningEffort, 'low');

  for (const [payload, error] of [
    [{ model: 'deepseek-flash' }, '请选择当前厂商支持列表中的模型'],
    [{ reasoningEffort: 'none' }, '思考强度仅支持 low、medium、high'],
  ]) {
    const response = await postSettings(origin, payload);
    assert.equal(response.status, 400);
    assert.deepEqual(await response.json(), { error });
  }
  const denied = await postSettings(origin, { reasoningEffort: 'high' }, 'http://localhost:1');
  assert.equal(denied.status, 403);
  assert.equal((await stats()).reasoningEffort, 'low');
});

test('真实多人 API 拦截全局修改，且拦截发生在访客建档前', { timeout: 15000 }, async t => {
  const { origin, directory } = await startServer(t, true);
  async function health() {
    return (await fetch(origin + '/api/health')).json();
  }
  const before = await health();
  const denied = await postSettings(origin, { model: selectedModel, reasoningEffort: 'low' });
  assert.equal(denied.status, 403);
  assert.deepEqual(await denied.json(), { error: '多人网页模式下不支持修改全局默认模型' });
  assert.equal(denied.headers.has('set-cookie'), false);
  assert.equal((await health()).activeSessions, before.activeSessions);
  assert.equal(existsSync(join(directory, 'model-settings.json')), false);
  writeFileSync(join(directory,'usage.jsonl'), [
    {id:'public', model:'公开模型', provider:'qianwen-plan',status:'completed'},
    {id:'private', model:'私人模型', provider:'自备网关', byok:true, sessionKey:'other', status:'completed'},
  ].map(row => JSON.stringify(row)).join('\n'));
  const response = await fetch(origin + '/api/model-stats');
  assert.equal(response.status, 200);
  const state = await response.json();
  assert.equal(state.canConfigureModel, false);
  assert.deepEqual(state.statsByModel.map(row => row.model), ['公开模型']);
  assert.doesNotMatch(JSON.stringify(state), /私人模型|自备网关/);
  assert.equal(response.headers.has('set-cookie'), false);
  assert.equal((await health()).activeSessions, before.activeSessions);
});

class Element extends EventTarget {
  children = [];
  parentElement = null;
  dataset = {};
  style = {};
  textContent = '';
  append(...nodes) {
    for (const node of nodes) {
      node.remove();
      this.children.push(node);
      node.parentElement = this;
    }
  }
  replaceChildren(...nodes) {
    for (const child of [...this.children]) child.remove();
    this.append(...nodes);
  }
  after(node) {
    const parent = this.parentElement;
    parent.children.splice(parent.children.indexOf(this) + 1, 0, node);
    node.parentElement = parent;
  }
  remove() {
    if (!this.parentElement) return;
    const children = this.parentElement.children;
    children.splice(children.indexOf(this), 1);
    this.parentElement = null;
  }
  setAttribute() {}
  find(id) {
    if (this.id === id) return this;
    for (const child of this.children) {
      const match = child.find(id);
      if (match) return match;
    }
    return null;
  }
}

function mockWorkshop(t, fetchImpl) {
  const root = new Element(), modelStats = new Element(), route = new Element(), history = new Element();
  modelStats.id = 'modelStats';
  route.id = 'modelRoute';
  history.id = 'modelHistory';
  root.append(modelStats);
  modelStats.append(route, history);
  const doc = Object.assign(new EventTarget(), {
    getElementById: id => root.find(id), querySelector: () => null, createElement: () => new Element(),
  });
  const tones = [], events = [];
  const audio = {
    init() {}, dispose() {}, isMuted: () => false, getVolume: () => 1, playUiTone: tone => tones.push(tone),
  };
  const client = mountV4Client({ doc, scene: {}, fetchImpl, audio, showEvent: event => events.push(event) });
  let disposed = false;
  const dispose = () => {
    if (disposed) return;
    disposed = true;
    client.dispose();
  };
  t.after(dispose);
  return { dispose, doc, events, history, modelStats, route, tones };
}

const uiStats = {
  provider: 'qianwen-plan', model: baseModel, reasoningEffort: 'medium', strongModel,
  allowedModels: [baseModel, selectedModel], allowedReasoningEfforts: ['low', 'medium', 'high'],
  providers: [{ id: 'qianwen-plan', name: '千问 Token Plan', fallbackProvider: 'dashscope' }, { id: 'dashscope', name: '通义千问' }],
  canConfigureModel: true,
};

test('工坊下拉挂载、保存、恢复失败选择并卸载', async t => {
  const posts = [];
  const { dispose, doc, events, history, modelStats, route, tones } = mockWorkshop(t, async (url, request) => {
    if (url === '/api/model-stats') return { ok: true, json: async () => uiStats };
    assert.equal(url, '/api/model-settings');
    assert.equal(request.method, 'POST');
    assert.equal(request.headers['Content-Type'], 'application/json');
    const payload = JSON.parse(request.body);
    posts.push(payload);
    if (payload.reasoningEffort === 'high') return { ok: false, json: async () => ({ error: '保存失败' }) };
    return { ok: true, json: async () => ({ ...uiStats, ...payload, ok: true }) };
  });
  await settle();
  const controls = doc.getElementById('v4ModelControls');
  const model = controls.find('v4ModelSelect'), effort = controls.find('v4EffortSelect');
  assert.deepEqual(modelStats.children, [route, controls, history]);
  assert.equal(model.value, baseModel);
  assert.equal(effort.value, 'medium');
  assert.deepEqual(effort.children.map(option => [option.value, option.textContent]), [['low', '低'], ['medium', '中'], ['high', '高']]);
  model.value = selectedModel;
  await model.onchange();
  effort.value = 'low';
  await effort.onchange();
  effort.value = 'high';
  await effort.onchange();
  assert.deepEqual(posts, [
    { model: selectedModel, reasoningEffort: 'medium' },
    { model: selectedModel, reasoningEffort: 'low' },
    { model: selectedModel, reasoningEffort: 'high' },
  ]);
  assert.equal(model.value, selectedModel);
  assert.equal(effort.value, 'low');
  assert.equal(route.textContent, `千问 Token Plan · ${selectedModel} → 通义千问`);
  assert.deepEqual(tones, ['tab', 'tab']);
  assert.deepEqual(events, ['模型设置已保存', '模型设置已保存', '保存失败']);

  const listener = t.mock.method(modelStats, 'removeEventListener');
  dispose();
  assert.deepEqual(modelStats.children, [route, history]);
  assert.equal(model.onchange, null);
  assert.equal(effort.onchange, null);
  assert.equal(listener.mock.calls[0].arguments[0], 'toggle');
});

test('多人模式禁用两个下拉并显示提示', async t => {
  const calls = [];
  const { doc } = mockWorkshop(t, async url => {
    calls.push(url);
    return { ok: true, json: async () => ({ ...uiStats, canConfigureModel: false }) };
  });
  await settle();
  const controls = doc.getElementById('v4ModelControls');
  const model = controls.find('v4ModelSelect'), effort = controls.find('v4EffortSelect');
  assert.equal(model.disabled, true);
  assert.equal(effort.disabled, true);
  assert.ok(controls.children.some(child => !child.hidden && child.textContent === '多人网页模式下不支持修改全局默认模型'));
  await model.onchange();
  assert.deepEqual(calls, ['/api/model-stats']);
});
