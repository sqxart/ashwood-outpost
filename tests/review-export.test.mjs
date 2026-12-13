import { startTestServer, stopTestChild } from './verify-process.mjs';
import { setTimeout as delay } from 'node:timers/promises';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, utimesSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createReviewDispatcher, collectReviewBundle, exportReviewJson, exportReviewMarkdown } from '../src/review-export.mjs';
import * as THREE from '../public/vendor/three/three.module.js';
import { createVfxEngine } from '../public/vfx/vfx-manager.mjs';
import { buildReplayFramesFromTrial, buildSyntheticTrial, collectReplayTrials, summarizeBundle, prepareReviewBundle, createDemoBundle,
  exportReviewJson as clientJson, exportReviewMarkdown as clientMarkdown } from '../public/review.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
function fixture(t) {
  const directory = mkdtempSync(path.join(tmpdir(), 'ashwood-review-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const put = (relative, value) => {
    const target = path.join(directory, relative);
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, typeof value === 'string' ? value : JSON.stringify(value), 'utf8');
    return target;
  };
  return { directory, put };
}
const trial = { passed: true, scenario: { name: '连招试演' }, metrics: { totalDamage: 32 }, checks: [{ name: '伤害达标', passed: true }],
  trace: [{ time: 0, hero: { x: 1, y: 2, z: 0 }, enemies: [{ id: 'target', x: 3, y: 2, hp: 100 }], fields: [{ x: 3, y: 2, radius: 2 }], markers: [{ x: 3, y: 2, radius: 1 }] },
    { time: .5, projectiles: [{ id: 'p', x: 2, y: 2, z: 1, vx: 4, vy: 0 }], enemies: [{ id: 'target', x: 3, y: 2, hp: 68 }] }] };

test('空会话、目录缺失与非法 JSON 均返回空证据', t => {
  const { directory, put } = fixture(t);
  for (const dataDir of [undefined, directory, path.join(directory, 'missing')]) {
    const b = collectReviewBundle({ dataDir });
    assert.deepEqual(b.summary, { researchTotal: 0, researchReady: 0, researchFailed: 0, generatedCount: 0, evolutionCount: 0,
      totalCalls: 0, inputTokens: 0, outputTokens: 0, totalTokens: 0, quotaUsed: 0, vip: false });
    for (const key of ['ledgerJobs', 'researchJobs', 'generated', 'evolutions']) assert.deepEqual(b[key], []);
    assert.equal(b.usage.completedCalls, 0);
  }
  put('research.json', '{'); put('jobs.json', '{');
  assert.equal(collectReviewBundle({ dataDir: directory }).summary.researchTotal, 0);
});

test('五源完整聚合，严格保留最近 50 条，读取真实套件包装与最终校验信息', t => {
  const { directory, put } = fixture(t);
  put('generated/g-54/failure.json',{error:'offline transport at test.invalid',code:'NETWORK',revision:7});
  const candidate = { id: 'spell', name: '连招', tier: 2, manaCost: 12, cooldown: 3, duration: 4, source: 'function step() { return {}; }',
    inspector: { rounds: 4, revisions: 2, elapsedMs: 1800, passedTrials: 1 } };
  put('jobs.json', { vip: true, quotaUsed: 2, exportTokens: ['secret-token'], jobs: [{ id: 'job', kind: 'research', status: 'ready', calls: 2, settled: true, refunded: false, createdAt: '2026-11-17', updatedAt: '2026-11-17', apiKey: 'ledger-key' }] });
  put('research.json', { jobs: [{ id: 'job', request: '元素连招', promptRequest: 'private-prompt', mode: 'fusion', tags: ['连招'], status: 'ready', generationId: 'g-54', result: { candidate, trial: { isolated: true, reports: [{ report: { passed: true, scenarios: [trial] } }] } } }, { id: 'fail', status: 'failed' }] });
  for (let i = 0; i < 55; i++) {
    const relative = `generated/g-${String(i).padStart(2, '0')}`;
    put(`${relative}/request.json`, { jobId: 'job', request: '元素连招', tier: 2, mode: 'fusion', taskKind: 'fusion', apiKey: 'request-key', previous: { source: 'private-source' } });
    put(`${relative}/module.json`, { ...candidate, inspector: undefined });
    put(`${relative}/response.json`, candidate);
    put(`${relative}/reports/trial-1.json`, { id: 'suite', report: { passed: true, scenarios: [trial] } });
    put(`${relative}/verification.json`, { isolated: true, agentVerified: true, reports: [{ report: trial }] });
    put(`${relative}/agent-trace.json`, { revision: 2, trace: [{ round: 1, tool: 'run_trial', arguments: { apiKey: 'tool-key' }, result: 'private-result' }, { round: 4, tool: 'submit_module' }] });
    utimesSync(path.join(directory, relative), 1000 + i, 1000 + i);
  }
  assert.deepEqual(collectReviewBundle({dataDir:directory}).generated[0].failure,
    {code:'NETWORK',revision:7,error:'模型调用或结果解析失败，请重试'});
  const evolution = { id: 'e2', stationId: 'station-2', worldId: 'world', triggerSig: 'sig', adaptations: ['耐火'], v1Name: '初版', v2Candidate: candidate, diffSummary: '扩大领域', trialReport: trial, createdAt: '2026-11-17T01:00:00Z' };
  put('evolutions/e2.json', { ...evolution, apiKey: 'evolution-key', diagnostics: 'private-diagnostics' });
  put('evolutions/e1.json', { ...evolution, id: 'e1', createdAt: '2026-11-16T01:00:00Z' });
  put('usage.jsonl', [
    { id: 'start', kind: 'job-start', sessionKey: 'ours' },
    { id: 'call', sessionKey: 'ours', provider: 'mock', model: 'basic', taskKind: 'fusion', status: 'running', usage: null },
    { id: 'foreign', sessionKey: 'other', status: 'completed', usage: { input_tokens: 999999 } },
    { id: 'call', sessionKey: 'ours', provider: 'mock', model: 'basic', taskKind: 'fusion', status: 'completed', elapsedMs: 80, usage: { input_tokens: 100, output_tokens: 40 }, startedAt: '2026-11-17T00:00:00Z', headers: { Authorization: 'Bearer header-key' } },
    { id: 'call', sessionKey: 'ours', status: 'running' },
    { id: 'failed', sessionKey: 'ours', provider: 'mock', model: 'strong', taskKind: 'maintenance-v2', status: 'failed', usage: { prompt_tokens: 20, completion_tokens: 5 } },
    { id: 'legacy', status: 'completed', usage: { input_tokens: 999999 } },
  ].map(JSON.stringify).join('\n') + '\n\n{"broken":');
  const b = collectReviewBundle({ dataDir: directory, sessionKey: 'ours' });
  assert.equal(b.generated.length, 50); assert.equal(b.generated[0].generationId, 'g-54'); assert.equal(b.generated.at(-1).generationId, 'g-05');
  assert.deepEqual(Object.keys(b.evolutions[0]).sort(), Object.keys(evolution).sort());
  assert.equal(b.evolutions[0].id, 'e2'); assert.deepEqual(b.evolutions[0].adaptations, ['耐火']); assert.equal(b.evolutions[0].v2Candidate.name, '连招');
  assert.equal(b.evolutions[0].trialReport.passed, true);
  assert.equal(b.summary.researchReady, 1); assert.equal(b.summary.researchFailed, 1); assert.equal(b.summary.quotaUsed, 2); assert.equal(b.summary.vip, true);
  assert.equal(b.generated[0].candidate.inspector.rounds, 4); assert.equal(b.generated[0].traceSummary.rounds, 4); assert.equal(b.generated[0].traceSummary.revisions, 2);
  assert.deepEqual(b.generated[0].traceSummary.toolCalls.map(c => c.tool), ['run_trial', 'submit_module']);
  assert.equal(collectReplayTrials(b.generated[0].trialReports)[0].trace.length, 2);
  assert.equal(b.usage.totalCalls, 2); assert.equal(b.usage.completedCalls, 1); assert.equal(b.usage.failedCalls, 1);
  assert.equal(b.usage.inputTokens, 120); assert.equal(b.usage.outputTokens, 45); assert.equal(b.usage.totalTokens, 165);
  assert.equal(b.usage.byTaskKind.fusion.totalCalls, 1); assert.equal(b.usage.byModel['mock/basic'].elapsedMs, 80);
  assert.equal(b.usage.recentCalls.find(c => c.id === 'call').status, 'completed');
  const output = exportReviewJson(b) + exportReviewMarkdown(b);
  for (const text of ['secret-token', 'private-prompt', 'ledger-key', 'request-key', 'private-source', 'tool-key', 'private-result', 'evolution-key', 'header-key', 'exportTokens', 'apiKey', 'promptRequest']) assert.ok(!output.includes(text), text);
  assert.equal(collectReviewBundle({ dataDir: directory, maxGenerated: 3 }).generated.length, 3);
  assert.equal(collectReviewBundle({ dataDir: directory, maxGenerated: 1000 }).generated.length, 50);
  assert.equal(collectReviewBundle({ dataDir: directory, maxGenerated: 0 }).generated.length, 0);
  assert.equal(collectReviewBundle({ dataDir: directory }).usage.totalCalls, 4);
});

test('支持数组与单任务历史格式，并将长 trace 精简为保留首尾的 300 帧', t => {
  const { directory, put } = fixture(t);
  put('research.json', [{ id: 'a', status: 'ready', candidate: { name: '旧法术' } }]);
  assert.equal(collectReviewBundle({ dataDir: directory }).researchJobs[0].candidate.name, '旧法术');
  put('research.json', { id: 'b', status: 'failed' });
  put('generated/long/reports/trial-1.json', { ...trial, trace: Array.from({ length: 601 }, (_, i) => ({ time: i / 30, projectiles: [] })) });
  const b = collectReviewBundle({ dataDir: directory });
  assert.equal(b.researchJobs[0].id, 'b');
  const frames = b.generated[0].trialReports[0].trace;
  assert.equal(frames.length, 300); assert.equal(frames[0].time, 0); assert.equal(frames.at(-1).time, 20);
});

test('链接隔离：跳过生成目录、报告文件及整类目录的 Junction', t => {
  const { directory, put } = fixture(t);
  const foreign = path.join(directory, 'foreign'), session = path.join(directory, 'session');
  mkdirSync(session); put('foreign/secret/reports/trial-1.json', { passed: true }); put('foreign/secret/request.json', { request: 'foreign-private' });
  mkdirSync(path.join(session, 'generated'));
  symlinkSync(path.join(foreign, 'secret'), path.join(session, 'generated', 'linked'), process.platform === 'win32' ? 'junction' : 'dir');
  symlinkSync(foreign, path.join(session, 'evolutions'), process.platform === 'win32' ? 'junction' : 'dir');
  assert.equal(collectReviewBundle({ dataDir: session }).generated.length, 0);
  assert.equal(collectReviewBundle({ dataDir: session }).evolutions.length, 0);
  symlinkSync(foreign, path.join(directory, 'alias'), process.platform === 'win32' ? 'junction' : 'dir');
  assert.equal(collectReviewBundle({ dataDir: path.join(directory, 'alias') }).generated.length, 0);
});

test('共享 usage 文件只能在指定会话键时读取，其他数据仍留在会话内', t => {
  const { directory, put } = fixture(t);
  const session = path.join(directory, 'session'); mkdirSync(session);
  const usageFile = put('shared/usage.jsonl', [{ id: 'a', sessionKey: 'ours', status: 'completed', usage: { input_tokens: 4 } }, { id: 'b', sessionKey: 'other', status: 'completed', usage: { input_tokens: 9000 } }].map(JSON.stringify).join('\n'));
  assert.equal(collectReviewBundle({ dataDir: session, usageFile }).usage.totalCalls, 0);
  const b = collectReviewBundle({ dataDir: session, usageFile, sessionKey: 'ours' });
  assert.equal(b.usage.inputTokens, 4); assert.equal(b.usage.totalCalls, 1);
  assert.equal(collectReviewBundle({ dataDir: session, usageFile, sessionKey: ' ' }).usage.totalCalls, 0);
});

test('二次脱敏覆盖嵌套凭证、错误文本、绝对路径及前端导出', () => {
  const b = createDemoBundle();
  b.exportTokens = ['secret-token']; b.apiKey = 'private-key'; b.headers = { Authorization: 'Bearer bearer-value' };
  b.temporary = { token: 'temporary-token', privateKey: 'temporary-key' };
  b.generated[0].failure = { error: 'secret-token private-key Bearer bearer-value apiKey=inline-key ashwood_sid=session-cookie C:\\private\\host.json /home/player/secret.json' };
  b.researchJobs[0].candidate.inspector.credentials = { key: 'nested-key' };
  b.researchJobs[0].candidate.source += '\n// nested-key secret-token temporary-token temporary-key /用户/存档/记录.json';
  for (const fn of [exportReviewJson, exportReviewMarkdown, clientJson, clientMarkdown]) {
    const output = fn(b);
    for (const text of ['secret-token', 'private-key', 'bearer-value', 'inline-key', 'session-cookie', 'nested-key', 'temporary-token', 'temporary-key', 'exportTokens', 'apiKey', 'Authorization', 'ashwood_sid', 'C:\\private', '/home/player', '/用户/存档']) assert.ok(!output.includes(text), `${fn.name}: ${text}`);
  }
  const safe = prepareReviewBundle(b);
  assert.equal(safe.apiKey, undefined); assert.equal(safe.summary.successRate, 1);
  assert.throws(() => prepareReviewBundle({}), /schemaVersion/);
});

test('Markdown 包含中文任务统计、演化表、校验与源码、路由和 Token 汇总', () => {
  const b = createDemoBundle();
  const markdown = exportReviewMarkdown(b);
  for (const text of ['任务统计', 'Token 汇总', '研发通过率', '校验摘要', '```js', 'v1 → v2', 'stationId', 'adaptations', 'diffSummary', '模型分级路由', '最近模型调用', '1600']) assert.ok(markdown.includes(text), text);
  assert.equal(clientMarkdown(b), markdown);
  assert.equal(clientJson(b), exportReviewJson(b));
  assert.ok(exportReviewJson(b).includes('\n  "schemaVersion"'));
});

test('无头帧转换兼容真实试演结构，稳定补 ID、排序时间并不修改原报告', () => {
  const original = JSON.stringify(trial);
  const frames = buildReplayFramesFromTrial({ report: { scenarios: [trial] } }, { element: 'ice' });
  assert.equal(frames.length, 2); assert.equal(frames[0].world.x, 1);
  assert.equal(frames[0].entities[0].id, 'target'); assert.equal(frames[0].combat.fields[0].id, 'field-0');
  assert.equal(frames[0].combat.effects[0].kind, 'marker'); assert.equal(frames[1].combat.projectiles[0].element, 'ice');
  assert.equal(frames[1].combat.projectiles[0].z, 1); assert.equal(JSON.stringify(trial), original);
  assert.deepEqual(buildReplayFramesFromTrial({}), []);
  assert.equal(buildReplayFramesFromTrial([{ time: 2 }, { time: 1 }])[0].time, 1);
  assert.equal(summarizeBundle({}).successRate, 0); assert.equal(summarizeBundle(createDemoBundle()).generatedCount, 1);
  assert.equal(collectReplayTrials([{ report: { scenarios: [trial, trial] } }]).length, 2);
});

test('真实 VFX 引擎可消费全部合成帧、生成预警网格并完成重播清理', () => {
  const scene = new THREE.Scene();
  const host = { scene, camera: new THREE.PerspectiveCamera(), spellMeshes: new Map(), dynamic: new Map(), hero: null };
  const vfx = createVfxEngine({ THREE, scene });
  try {
    for (const kind of ['combo', 'telegraph']) {
      const frames = buildReplayFramesFromTrial(buildSyntheticTrial(kind));
      vfx.syncSnapshot(host, frames[0]);
      assert.ok(host.spellMeshes.has('demo-warning'));
      for (const frame of frames) { vfx.syncSnapshot(host, frame); vfx.animate(host, 1 / 30, frame.time); }
      vfx.clearWorldState(host);
      assert.equal(host.spellMeshes.size, 0);
    }
    vfx.syncSnapshot(host, buildReplayFramesFromTrial(trial)[0]);
    assert.ok(host.spellMeshes.has('field-0')); assert.ok(host.spellMeshes.has('marker-0'));
  } finally { vfx.clearWorldState(host); vfx.dispose(); }
});

test('独立 HTML 和模块具备导入映射、精确 VFX 路径与无头初始化保护', () => {
  const html = readFileSync(path.join(root, 'public/review.html'), 'utf8');
  const js = readFileSync(path.join(root, 'public/review.mjs'), 'utf8');
  for (const text of ['type="importmap"', '/vendor/three/three.module.js', '/vendor/three/addons/', 'src="/review.mjs"', '/assets/outpost-theme.css', 'accept=".json,application/json"']) assert.ok(html.includes(text), text);
  assert.ok(html.indexOf('type="importmap"') < html.indexOf('src="/review.mjs"'));
  assert.ok(js.includes("import * as THREE from './vendor/three/three.module.js'"));
  assert.ok(js.includes("import { createVfxEngine } from './vfx/vfx-manager.mjs'"));
  assert.ok(js.includes("fetch('/api/review')"));
  assert.ok(js.includes("typeof window !== 'undefined' && typeof document !== 'undefined'"));
  assert.ok(!js.includes('app.mjs')); assert.ok(!html.includes('app.mjs'));
});

test('同键共享导出，独立取消等待者，最后断连释放线程并清除排队任务', async () => {
  const workers = [];
  const dispatch = createReviewDispatcher({ maxWorkers: 1, maxWaiters: 3, createWorker() {
    const worker = new EventEmitter();
    worker.terminate = () => { worker.stopped = true; worker.emit('exit', 1); };
    workers.push(worker);
    return worker;
  } });
  const call = (key, controller) => dispatch({}, 'json', { coalescingKey: key, signal: controller?.signal });
  const a = new AbortController(), b = new AbortController(), q = new AbortController();
  const first = call('x', a), second = call('x', b), third = call('x');
  await assert.rejects(call('x'), {status:503, message:'检视导出繁忙，请稍后再试'});
  const queued = call('y', q), next = call('z', b);
  await Promise.resolve();
  assert.equal(workers.length, 1);
  a.abort(); q.abort();
  await Promise.all([assert.rejects(first, { name:'AbortError' }), assert.rejects(queued, { name:'AbortError' })]);
  assert.equal(workers[0].stopped, undefined);
  workers[0].emit('message', '结果'); workers[0].emit('exit', 0);
  assert.deepEqual(await Promise.all([second, third]), ['结果','结果']);
  assert.equal(workers.length, 2);
  b.abort(); await assert.rejects(next, { name:'AbortError' });
  assert.equal(workers[1].stopped, true);
  const last = call('z');
  await new Promise(resolve => setImmediate(resolve));
  workers[2].emit('error', Error('离线故障')); workers[2].emit('exit', 1);
  await assert.rejects(last, /离线故障/);
});

test('关闭 HTTP 导出连接后终止线程，并允许排队的另一格式启动', {timeout:15000}, async t => {
  const { directory, put } = fixture(t);
  // 保持真实线程在途，通过文件事件确定客户端断开的时机。
  const preload = put('track-review.cjs', `
    const threads = require('node:worker_threads');
    if (threads.isMainThread) {
      const { appendFileSync } = require('node:fs');
      const record = value => appendFileSync(require('node:path').join(process.env.LAYERS_DATA_DIR,'events'), value+'\\n');
      threads.Worker = class extends threads.Worker {
        constructor(url, options) {
          if (options?.workerData?.type !== 'ashwood-review') { super(url, options); return; }
          super("require('node:worker_threads').parentPort.on('message',()=>{})", {eval:true});
          this.format = options.workerData.format;
          record('start '+this.format);
        }
        terminate() { record('stop '+this.format); return super.terminate(); }
      };
      require('node:module').syncBuiltinESMExports();
    }
  `);
  const { child, base } = await startTestServer(directory, {
    NODE_OPTIONS:'--require "'+preload.split(path.sep).join('/')+'"', ASHWOOD_MAX_REVIEW_WORKERS:'1',
  });
  try {
    const file = path.join(directory,'events');
    const events = () => existsSync(file) ? readFileSync(file,'utf8').trim().split('\n') : [];
    async function waitEvent(value) {
      const end = Date.now() + 4000;
      while (!events().includes(value) && Date.now() < end) await delay(10);
      assert.ok(events().includes(value), value);
    }
    const a = new AbortController(), b = new AbortController();
    const json = fetch(base+'/api/review?format=json',{signal:a.signal});
    await waitEvent('start json');
    const md = fetch(base+'/api/review?format=md',{signal:b.signal});
    a.abort(); await assert.rejects(json, {name:'AbortError'});
    await waitEvent('start md');
    b.abort(); await assert.rejects(md, {name:'AbortError'});
    await waitEvent('stop md');
    assert.deepEqual(events(), ['start json','stop json','start md','stop md']);
  } finally { await stopTestChild(child); }
});
