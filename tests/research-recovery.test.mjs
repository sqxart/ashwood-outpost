import test from 'node:test';
import assert from 'node:assert/strict';
import fs, { mkdtempSync, mkdirSync, readFileSync, writeFileSync, appendFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Worker } from 'node:worker_threads';
import { request } from 'node:http';
import { startTestServer, stopTestChild } from './verify-process.mjs';
import { WorldStore } from '../src/store.mjs';
import { Profile } from '../src/profile.mjs';
import { StreamingWorld } from '../src/world.mjs';
import { Research as ResearchQueue } from '../src/research.mjs';
import { runCodingAgent, DEFAULT_TURN_LIMIT } from '../coding-agent.mjs';
import { trialAbility } from '../trial.mjs';
import { agentTurn, settings } from '../model.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));

/** 每项测试独享临时目录；失败路径也关闭 SQLite 后再回收目录。 */
function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'ashwood-server-audit-'));
  const stores = [];
  t.after(() => {
    try { for (const store of stores) if (store.db.isOpen) store.close(); }
    finally { rmSync(directory, { recursive: true, force: true }); }
  });
  return { directory, store(name = 'worlds') { const store = new WorldStore(join(directory, name + '.sqlite')); stores.push(store); return store; } };
}

/** 为模型调用及其工作线程提供独立用量目录，退出时还原调用方环境。 */
async function withUsageFixture(t, run) {
  const f = fixture(t), previous = process.env.ASHWOOD_USAGE_DIR;
  process.env.ASHWOOD_USAGE_DIR = join(f.directory, 'data');
  try { await run(f); }
  finally {
    if (previous === undefined) delete process.env.ASHWOOD_USAGE_DIR;
    else process.env.ASHWOOD_USAGE_DIR = previous;
  }
}

/** 等待可观测状态，而不依赖后台任务恰好在某个固定延时完成。 */
async function waitFor(predicate, detail, timeout = 8000) {
  const until = Date.now() + timeout;
  while (Date.now() < until) { if (await predicate()) return; await pause(10); }
  throw new Error(detail);
}

/** 模拟真实工具消息，所有研发测试均不请求外部模型。 */
function toolCall(name, args, id = 'audit-call') {
  return { id, message: { role: 'assistant', content: null, tool_calls: [{ id, type: 'function', function: { name, arguments: JSON.stringify(args) } }] } };
}

/** 将队列的实际预留与退款连接到 SQLite 档案。 */
function queueFor(directory, profile, runner, onSettle = () => {}) {
  return new ResearchQueue(directory, { runner, onSettle, onRefund: (job, reason) => profile.refundResearch(job.reserved, reason) });
}

test('研究结算跨重启幂等，不会退还或核销另一项任务的预留', t => {
  const f=fixture(t),store=f.store(),p=new Profile(store,{startTier:1});
  const before=p.state.researchPoints;
  p.reserveResearch('create','A','reservation-a');p.reserveResearch('create','B','reservation-b');
  assert.equal(p.refundResearch(10,'failed','reservation-a'),10);
  const restarted=new Profile(store);
  assert.equal(restarted.refundResearch(10,'repeat','reservation-a'),0);
  assert.equal(restarted.state.reservedPoints,10);
  assert.equal(restarted.settleResearch(10,'B','reservation-b'),10);
  assert.equal(restarted.settleResearch(10,'repeat','reservation-b'),0);
  assert.equal(restarted.refundResearch(10,'late failure','reservation-b'),0);
  assert.equal(restarted.state.researchPoints,before-10);
});

test('Worker 提前退出有终态；退款后续作先验证再预留，取消不重复退款', async t => {
  const f=fixture(t),p=new Profile(f.store(),{startTier:1});
  const worker=join(f.directory,'early-exit.mjs');writeFileSync(worker,'process.exit(0)');
  let reserveCalls=0;
  const queue=new ResearchQueue(f.directory,{workerURL:pathToFileURL(worker),onRefund:(j,r)=>p.refundResearch(j.reserved,r,j.reservationId),onReserve:(j,id)=>{reserveCalls++;return p.reserveResearch('create','retry',id);}});
  const reserved=p.reserveResearch('create','worker','worker-a');
  const job=queue.start('测试工作线程退出',null,{tier:1,reserved,id:'worker-a'});
  await waitFor(()=>job.status==='failed','Worker exit left a running job');
  assert.match(job.error,/提前退出/);assert.equal(p.state.reservedPoints,0);
  assert.throws(()=>queue.resume(job.id),/续作/);assert.equal(reserveCalls,0);
  job.generationId='saved-progress';queue.runner=()=>new Promise(()=>{});
  queue.resume(job.id);assert.equal(reserveCalls,1);assert.equal(p.state.reservedPoints,10);
  assert.throws(()=>queue.resume(job.id),/续作/);assert.equal(reserveCalls,1);
  await queue.cancel(job.id);await queue.cancel(job.id);
  assert.equal(p.state.researchPoints,40);assert.equal(p.state.reservedPoints,0);
});

test('显式研发轮次优先于 settings，settings 优先于默认值', async t => {
  const f=fixture(t),previous=settings.maxTurns;
  settings.maxTurns=2;
  try{
    for(const [maxTurns,expected] of [[undefined,2],[3,3]]){
      let count=0;
      await assert.rejects(runCodingAgent({request:'验证研发轮数优先级',tier:1,runtimeRoot:f.directory,outputRoot:join(f.directory,'generated'),maxTurns,turn:async()=>{count++;return{id:String(count),message:{role:'assistant',content:'继续'}};}}),/开发上限/);
      assert.equal(count,expected);
    }
  }finally{if(previous===undefined)delete settings.maxTurns;else settings.maxTurns=previous;}
});

test('report_blocker 与无 candidate 结果进入 failed，全额退款且不入库', async t => {
  const f = fixture(t), game = new StreamingWorld(f.store(), { startTier: 1, emptyLibrary: true });
  const before = game.profile.state.researchPoints;
  let settlements = 0;
  const queue = queueFor(f.directory, game.profile, data => runCodingAgent({ ...data, runtimeRoot: f.directory, outputRoot: join(f.directory, 'generated'), turn: async () => toolCall('report_blocker', { reason: '当前缺少跨世界传送能力', missingCapability: '跨世界传送' }) }), () => { settlements++; });
  const reserved = game.profile.reserveResearch('create');
  assert.ok(reserved > 0);
  const job = queue.start('创造跨世界传送门', null, { tier: 1, reserved });
  await waitFor(() => job.status !== 'running', '研究未结束');
  assert.equal(job.status, 'failed');
  assert.equal(job.result.candidate, null);
  assert.equal(job.unsupported, true);
  assert.match(job.error, /跨世界传送/);
  assert.equal(game.profile.state.researchPoints, before);
  assert.equal(game.profile.state.reservedPoints, 0);
  assert.equal(settlements, 0);
  assert.equal(queue.readyJob(job.id), null);
  assert.deepEqual(game.library, []);
  assert.equal(queue.public().readyCount, 0);
  
});

test('研发默认限额为 DEFAULT_TURN_LIMIT，旧工具输出与参数仅在请求副本中压缩，超限退款', async t => {
  assert.equal(DEFAULT_TURN_LIMIT, 60);
  const f = fixture(t), profile = new Profile(f.store(), { startTier: 1 });
  const prevStrong = settings.strongModel;
  settings.strongModel = null;
  writeFileSync(join(f.directory, 'CONTRACT.md'), '中文运行规则与工具长输出'.repeat(1800), 'utf8');
  const requests = [], before = profile.state.researchPoints;
  try {
    const queue = queueFor(f.directory, profile, data => runCodingAgent({ ...data, runtimeRoot: f.directory, outputRoot: join(f.directory, 'generated'), turn: async input => {
      requests.push(structuredClone(input.messages));
      if (requests.length > DEFAULT_TURN_LIMIT + 1) throw Error(`test bounded at ${DEFAULT_TURN_LIMIT + 1} rounds`);
      if (requests.length === 1) return toolCall('read_runtime', { file: 'CONTRACT.md' }, 'c-1');
      if (requests.length === 2) return toolCall('read_runtime', { file: 'CONTRACT.md', startLine: 1, lineCount: 1, padding: 'p'.repeat(1800) }, 'c-2');
      return toolCall('read_runtime', { file: 'CONTRACT.md', startLine: 1, lineCount: 1 }, 'c-' + requests.length);
    } }));
    const job = queue.start('创造离线测试能力', null, { tier: 1, reserved: profile.reserveResearch('create') });
    await waitFor(() => job.status !== 'running', '研发轮次未结束');
    assert.equal(requests.length, DEFAULT_TURN_LIMIT);
    assert.equal(job.status, 'failed');
    assert.match(job.error, new RegExp(`${DEFAULT_TURN_LIMIT}轮开发上限`));
    const recent = requests[3].find(m => m.role === 'tool').content;
    const old = requests[4].find(m => m.role === 'tool').content;
    assert.ok(recent.length > 1200);
    assert.ok(old.length < recent.length);
    assert.match(old, /已省略旧工具长输出/);
    const compressedCall = requests[6].find(m => m.role === 'assistant' && m.tool_calls?.[0]?.id === 'c-2').tool_calls[0];
    assert.ok(compressedCall.function.arguments.length <= 1200);
    assert.doesNotThrow(() => JSON.parse(compressedCall.function.arguments));
    const state = JSON.parse(readFileSync(join(f.directory, 'generated', job.generationId, 'agent-state.json'), 'utf8'));
    assert.equal(state.messages.find(m => m.role === 'tool').content, recent);
    assert.ok(state.messages.find(m => m.role === 'assistant' && m.tool_calls?.[0]?.id === 'c-2').tool_calls[0].function.arguments.length > 1800);
    assert.equal(profile.state.researchPoints, before);
    assert.equal(profile.state.reservedPoints, 0);
  } finally {
    if (prevStrong === undefined) delete settings.strongModel; else settings.strongModel = prevStrong;
  }
});

test('公网多用户模式默认 24 轮上限，且连续 3 轮纯文字触发 AGENT_NO_PROGRESS 熔断', async t => {
  const f = fixture(t), oldMulti = process.env.ASHWOOD_MULTIUSER;
  writeFileSync(join(f.directory, 'CONTRACT.md'), 'public mode contract\n', 'utf8');
  process.env.ASHWOOD_MULTIUSER = '1';
  try {
    let callsCount = 0;
    await assert.rejects(
      runCodingAgent({
        request: '公网 24 轮上限检查',
        tier: 1,
        runtimeRoot: f.directory,
        outputRoot: join(f.directory, 'gen-multi'),
        turn: async () => {
          callsCount++;
          if (callsCount > 25) throw Error('bounded at 25');
          return toolCall('read_runtime', { file: 'CONTRACT.md', startLine: 1, lineCount: 1 }, 'm-' + callsCount);
        }
      }),
      /24轮开发上限/
    );
    assert.equal(callsCount, 24);
  } finally {
    if (oldMulti === undefined) delete process.env.ASHWOOD_MULTIUSER; else process.env.ASHWOOD_MULTIUSER = oldMulti;
  }

  let textRounds = 0;
  await assert.rejects(
    runCodingAgent({
      request: '纯文字熔断检查',
      tier: 1,
      maxTurns: 10,
      runtimeRoot: f.directory,
      outputRoot: join(f.directory, 'gen-text'),
      turn: async () => ({ id: 'txt-' + (++textRounds), message: { role: 'assistant', content: '我只是想想但不调用工具' } })
    }),
    err => err.code === 'AGENT_NO_PROGRESS' && /连续3轮/.test(err.message)
  );
  assert.equal(textRounds, 3);
});

test('trial.mjs 在 outpost 下注入楼层墙柱阻挡、支持 y<26 露台、拒绝对齐重叠并给出动态浮空指引', () => {
  const boltSource = `function step(v,e){if(e.type!=='cast')return {ops:[],memory:{}};return {ops:[{type:'projectile',tag:'b1',dx:.4,dy:0,vx:10,vy:0,damage:10,life:2,element:'fire'},{type:'end'}],memory:{}};}`;
  const candidate = { spaceVersion: 2, name: '测墙火弹', description: '直线发射一枚火弹测试立体墙柱阻挡效果。', manaCost: 16, cooldown: 3, duration: 2, source: boltSource };
  const blocked = trialAbility(candidate, 2, {
    scene: 'outpost',
    hero: { x: 10, y: 12, z: 0 },
    target: { x: 18, y: 12, z: 0 },
    aim: { x: 1, y: 0 },
    walls: [[13, 12]],
    enemies: [{ id: 'behind', x: 18, y: 12, z: 0, hp: 100 }],
    duration: 2
  });
  assert.equal(blocked.passed, true, JSON.stringify(blocked.errors));
  assert.equal(blocked.metrics.damageByTarget.behind, 0);

  const terraceOk = trialAbility(candidate, 2, {
    scene: 'outpost',
    hero: { x: 17, y: 23, z: 4 },
    target: { x: 24, y: 23, z: 4 },
    aim: { x: 1, y: 0 },
    walls: [[20, 23]],
    enemies: [{ id: 'terrace-dummy', x: 24, y: 23, z: 4, hp: 100 }],
    duration: 2
  });
  assert.equal(terraceOk.passed, true, JSON.stringify(terraceOk.errors));
  assert.equal(terraceOk.metrics.damageByTarget['terrace-dummy'], 0);

  const overlap = trialAbility(candidate, 2, {
    scene: 'outpost',
    hero: { x: 10, y: 12, z: 0 },
    walls: [[10, 12]],
    enemies: [{ id: 'dummy', x: 16, y: 12, z: 0, hp: 100 }]
  });
  assert.equal(overlap.passed, false);
  assert.match(overlap.errors[0], /overlap/i);

  const floating = trialAbility(candidate, 2, {
    scene: 'outpost',
    hero: { x: 16, y: 16, z: 0 },
    enemies: [{ id: 'float', x: 16, y: 10, z: 2, hp: 100 }]
  });
  assert.equal(floating.passed, false);
  assert.match(floating.errors[0], /hall/);
  assert.match(floating.errors[0], /z=0/);
});

test('model.mjs 支持 strongModel 合法性校验、任务/轮次路由与 429/5xx 指数退避重试', t => withUsageFixture(t, async f => {
  const oldFetch = globalThis.fetch, oldKey = process.env.DEEPSEEK_API_KEY;
  const prevProvider = settings.provider, prevModel = settings.model, prevStrong = settings.strongModel;
  process.env.DEEPSEEK_API_KEY = 'offline-audit';
  const usedModels = [];
  let failCount = 0;
  globalThis.fetch = async (_url, options) => {
    const body = JSON.parse(options.body);
    usedModels.push(body.model);
    if (failCount < 2) {
      failCount++;
      return { ok: false, status: failCount === 1 ? 429 : 503, text: async () => 'temporary rate limit' };
    }
    return {
      ok: true,
      text: async () => JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 2 } })
    };
  };
  try {
    settings.provider = 'deepseek';
    settings.model = 'deepseek-flash';
    settings.strongModel = 'deepseek-v4-pro';
    await agentTurn({ messages: [{ role: 'user', content: 'hi' }], tools: [], folder: join(f.directory, 'm1'), turnIndex: 0, retryBaseMs: 5 });
    assert.equal(usedModels.at(-1), 'deepseek-flash');
    assert.equal(failCount, 2);

    await agentTurn({ messages: [{ role: 'user', content: 'hi' }], tools: [], folder: join(f.directory, 'm2'), turnIndex: 0, taskKind: 'fusion', retryBaseMs: 5 });
    assert.equal(usedModels.at(-1), 'deepseek-v4-pro');

    await agentTurn({ messages: [{ role: 'user', content: 'hi' }], tools: [], folder: join(f.directory, 'm3'), turnIndex: 6, retryBaseMs: 5 });
    assert.equal(usedModels.at(-1), 'deepseek-v4-pro');

    settings.strongModel = 'invalid-unknown-model';
    await agentTurn({ messages: [{ role: 'user', content: 'hi' }], tools: [], folder: join(f.directory, 'm4'), turnIndex: 7, taskKind: 'maintenance-v2', retryBaseMs: 5 });
    assert.equal(usedModels.at(-1), 'deepseek-flash');
    assert.equal(readFileSync(join(f.directory, 'data', 'usage.jsonl'), 'utf8').trim().split('\n').length, 8);
  } finally {
    globalThis.fetch = oldFetch;
    if (oldKey === undefined) delete process.env.DEEPSEEK_API_KEY; else process.env.DEEPSEEK_API_KEY = oldKey;
    settings.provider = prevProvider;
    settings.model = prevModel;
    if (prevStrong === undefined) delete settings.strongModel; else settings.strongModel = prevStrong;
  }
}));

test('重启 running 任务转 interrupted 并退款，历史裁剪先退还未结算预留', async t => {
  const f = fixture(t), profile = new Profile(f.store(), { startTier: 1 });
  const before = profile.state.researchPoints, reserved = profile.reserveResearch('create');
  writeFileSync(join(f.directory, 'research.json'), JSON.stringify([{ id: 'restart', request: '重启任务', status: 'running', reserved }]), 'utf8');
  const queue = queueFor(f.directory, profile, async () => ({ candidate: null, unsupported: true, reason: '离线失败' }));
  assert.equal(queue.jobs[0].status, 'interrupted');
  assert.equal(queue.jobs[0].refunded, true);
  assert.equal(profile.state.researchPoints, before);
  assert.equal(profile.state.reservedPoints, 0);
  queue.reconcileInterrupted();
  assert.equal(profile.state.researchPoints, before);
  const oldReserved = profile.reserveResearch('create');
  queue.jobs = Array.from({ length: 12 }, (_, i) => ({ id: 'history-' + i, status: 'failed', reserved: i === 0 ? oldReserved : 0, settled: false, refunded: false }));
  queue.persist();
  const job = queue.start('触发历史任务裁剪', null, { tier: 1, reserved: 0 });
  assert.equal(queue.jobs.length, 12);
  assert.equal(queue.findJob('history-0'), null);
  assert.equal(profile.state.researchPoints, before);
  assert.equal(profile.state.reservedPoints, 0);
  await waitFor(() => job.status === 'failed', '裁剪后的新任务未结束');
  
});

/** 在内存加载原始 model 实现，仅把数据根目录定向到临时目录并暴露私有记账入口。 */
function isolatedModel(directory) {
  writeFileSync(join(directory,'CONTRACT.md'),'offline contract');
  writeFileSync(join(directory, 'settings.json'), JSON.stringify({ provider: 'deepseek', model: 'audit', maxCalls: null, timeoutMs: 1000 }));
  const source = readFileSync(new URL('../model.mjs', import.meta.url), 'utf8')
    .replace("'./providers.mjs'", JSON.stringify(new URL('../providers.mjs', import.meta.url).href))
    .replace('const root=path.dirname(fileURLToPath(import.meta.url));', 'const root=' + JSON.stringify(directory) + ';');
  return 'data:text/javascript;base64,' + Buffer.from(source + '\nexport {recordCall};\n').toString('base64');
}

test('usage.jsonl 跨线程并发追加、损坏尾行容错，以及 request.json 增量摘要', t => withUsageFixture(t, async f => {
  const url = isolatedModel(f.directory), model = await import(url);
  for (let i = 0; i < 15; i++) model.recordCall({ id: 'serial-' + i, status: 'completed', usage: { input_tokens: i } });
  const workers = [];
  try {
    await Promise.all(Array.from({ length: 4 }, (_, workerIndex) => new Promise((resolve, reject) => {
      const worker = new Worker(`const {workerData}=require('node:worker_threads'); import(workerData.url).then(({recordCall})=>{for(let i=0;i<60;i++)recordCall({id:workerData.workerIndex+'-'+i,status:'completed',usage:{input_tokens:1}});}).catch(e=>{console.error(e);process.exitCode=1;});`, { eval: true, workerData: { url, workerIndex } });
      workers.push(worker);
      worker.once('error', reject);
      worker.once('exit', code => code === 0 ? resolve() : reject(new Error('记账线程退出码 ' + code)));
    })));
  } finally { await Promise.all(workers.map(worker => worker.terminate())); }
  const usageFile = join(f.directory, 'data', 'usage.jsonl');
  appendFileSync(usageFile, '{"id":"broken', 'utf8');
  const ledger = model.ledger();
  assert.equal(ledger.length, 255);
  assert.equal(new Set(ledger.map(row => row.id)).size, 255);
  assert.equal(ledger.reduce((sum, row) => sum + row.usage.input_tokens, 0), 345);

  // 补换行后继续追加合法记录；模型请求由本地替身接管，不使用真实密钥或外部网络。
  appendFileSync(usageFile, '\n', 'utf8');
  const oldFetch = globalThis.fetch, oldKey = process.env.DEEPSEEK_API_KEY;
  process.env.DEEPSEEK_API_KEY = 'offline-audit';
  const messages = Array.from({ length: 10 }, (_, i) => ({ role: i ? 'user' : 'system', content: '增量消息-' + i }));
  let sent;
  globalThis.fetch = async (_url, options) => {
    sent = JSON.parse(options.body);
    return { ok: true, text: async () => JSON.stringify({ choices: [{ message: { role: 'assistant', content: '离线响应' }, finish_reason: 'stop' }], usage: { prompt_tokens: 20, completion_tokens: 2 } }) };
  };
  try {
    const output = await model.agentTurn({ messages, tools: [], folder: join(f.directory, 'generation'), turnIndex: 7 });
    const audit = JSON.parse(readFileSync(join(f.directory, 'generation', 'calls', output.id, 'request.json'), 'utf8'));
    assert.equal(audit.messageCount, 10);
    assert.equal(audit.turnIndex, 7);
    assert.equal(Object.hasOwn(audit, 'messages'), false);
    assert.deepEqual(audit.newMessages, messages.slice(-4));
    assert.deepEqual(sent.messages, messages);
    assert.equal(model.ledger().length, 256);
    assert.equal(model.ledger().find(row => row.id === output.id).status, 'completed');
  } finally {
    globalThis.fetch = oldFetch;
    if (oldKey === undefined) delete process.env.DEEPSEEK_API_KEY; else process.env.DEEPSEEK_API_KEY = oldKey;
  }
}));

/** 手工写入请求字节，延时发送下一段以确保 UTF-8 字符跨读取块。 */
function httpCall(port, path, { method = 'GET', host = `127.0.0.1:${port}`, origin, bytes, split } = {}) {
  return new Promise((resolve, reject) => {
    const req = request({ hostname: '127.0.0.1', port, path, method, headers: { Host: host, ...(origin ? { Origin: origin } : {}), ...(bytes ? { 'Content-Type': 'application/json', 'Content-Length': bytes.length } : {}) } }, res => {
      const chunks = [];
      res.on('data', part => chunks.push(part));
      res.on('end', () => { try { resolve({ status: res.statusCode, value: JSON.parse(Buffer.concat(chunks).toString('utf8')) }); } catch (error) { reject(error); } });
      res.on('error', reject);
    });
    req.on('error', reject);
    req.setTimeout(3000, () => req.destroy(new Error('HTTP 请求超时')));
    if (split !== undefined) { req.flushHeaders(); req.write(bytes.subarray(0, split)); setTimeout(() => req.end(bytes.subarray(split)), 40); }
    else req.end(bytes);
  });
}

test('真实服务接受跨块 UTF-8 中文，优先拒绝非法 Host，并兼容本地 Origin', { timeout: 20000 }, async t => {
  const f = fixture(t);
  const server = await startTestServer(f.directory, { ASHWOOD_START_TIER: '4', ASHWOOD_EMPTY_LIBRARY: '0' });
  const port = server.health.port;
  try {
    const name = '灰林前哨·中文跨块存档', bytes = Buffer.from(JSON.stringify({ id: 'A', name, seed: '中文种子' }));
    const result = await httpCall(port, '/api/create', { method: 'POST', bytes, split: bytes.indexOf(Buffer.from('灰')) + 1 });
    assert.equal(result.status, 200, JSON.stringify(result.value));
    assert.equal((await httpCall(port, '/api/state')).value.world.name, name);
    for (const [path, method] of [['/api/state', 'GET'], ['/api/save', 'POST'], ['/', 'GET']]) {
      const blocked = await httpCall(port, path, { method, host: 'evil.example:' + port, bytes: method === 'POST' ? Buffer.from('{') : undefined });
      assert.equal(blocked.status, 403);
      assert.equal(blocked.value.error, '禁止非法 Host 访问');
    }
    assert.equal((await httpCall(port, '/api/save', { method: 'POST', host: 'localhost:' + port, origin: 'http://localhost:' + port, bytes: Buffer.from('{}') })).status, 200);
    assert.equal((await httpCall(port, '/api/save', { method: 'POST', origin: 'http://evil.example', bytes: Buffer.from('{}') })).status, 403);
  } finally {
    await stopTestChild(server.child);
  }
});

test('T4 古木压板点选压板本体放置植物图腾（半径 0.5 与 1.2）时顺移落位并激活终端，且侧边栏样式统一', t => {
  for (const radius of [0.5, 1.2]) {
    const f = fixture(t), game = new StreamingWorld(f.store(), { startTier: 4 });
    Object.assign(game.profile.state.trials, { T1: { cleared: true }, T2: { cleared: true }, T3: { cleared: true } });
    game.startMission('T4');
    const plate = game.runtime.props.find(p => p.trigger === 'plant-decoy');
    assert.ok(plate, 'T4 应当存在古木压板终端');
    const skill = {
      id: `totem-r-${radius}`,
      spaceVersion: 2,
      name: '古木图腾测试',
      description: '在目标处部署植物图腾。',
      manaCost: 16,
      cooldown: 3,
      duration: 2,
      source: `function step(v, e, m) { if (e.type !== 'cast') return { ops: [], memory: m }; return { ops: [{ type: 'decoy', x: v.target.x, y: v.target.y, duration: 5, radius: ${radius}, element: 'plant' }], memory: m }; }`
    };
    game.library.push(skill);
    game.equip(skill.id, 'q');
    // 玩家站在同层通道南侧向古木压板本体坐标施法
    Object.assign(game.runtime.player, { x: plate.x, y: plate.y + 3.5, z: plate.z, surfaceId: plate.surfaceId, layer: 'ground' });
    game.setInput({ paused: false, x: 0, y: 0, aimX: 0, aimY: -1 });
    assert.equal(game.cast('q', { x: plate.x, y: plate.y, z: plate.z, surfaceId: plate.surfaceId }), true);
    game.tick(0.05);
    const placed = game.runtime.props.find(p => p.kind === 'decoy' && p.element === 'plant' && p.hp > 0);
    assert.ok(placed, `radius=${radius} 直接点压板本体不应被静默吞掉`);
    const currentPlate = game.runtime.props.find(p => p.id === plate.id);
    assert.equal(currentPlate?.active, true, `radius=${radius} 放置的图腾应立即激活古木重力压板`);
    const bridgeGate = game.runtime.props.find(p => p.id === plate.unlockGateId);
    assert.equal(bridgeGate?.unlocked, true, '古木压板激活后应解封吊桥闸门');
    const beacon = game.runtime.props.find(p => p.id === 'outpost:device-ground');
    Object.assign(game.runtime.player, { x: beacon.x, y: beacon.y + 1.5, z: beacon.z, surfaceId: beacon.surfaceId, layer: beacon.layer });
    game.syncChunks();
    game.activate();
    assert.ok(game.runtime.mission.restored.includes('ground'), '压板开闸后靠大厅终端按 F 应计入已恢复');
  }
  const css = readFileSync(join(root, 'public', 'style.css'), 'utf8');
  assert.equal(/#hubWorkshopBtn:not\(\.active\)/.test(css), false, '左侧菜单不应仅给法术工坊加竖紫线');
  assert.equal(/#beaconCount\s*\{/.test(css), false, '恢复设备数字不应单独使用蓝底高亮');
  assert.equal(/\/\*\s*\?\?/.test(css), false, 'style.css 不应保留乱码注释');
});

test('compressArguments 压缩超长历史 write_module 参数时保留合法 source 与键名且不含 _truncated/sourcePreview', async t => {
  const f = fixture(t), profile = new Profile(f.store(), { startTier: 2 });
  writeFileSync(join(f.directory, 'CONTRACT.md'), 'offline contract\n', 'utf8');
  const prevStrong = settings.strongModel;
  settings.strongModel = null;
  const requests = [];
  const longSource = `function step(view, event, memory) {\n  if (event.type !== 'cast') return { ops: [], memory };\n  // ${'注释填充'.repeat(420)}\n  return { ops: [{ type: 'burst', x: view.target.x, y: view.target.y, radius: 2, damage: 10, element: 'fire' }], memory };\n}`;
  try {
    const queue = queueFor(f.directory, profile, data => runCodingAgent({
      ...data,
      maxTurns: 6,
      runtimeRoot: f.directory,
      outputRoot: join(f.directory, 'gen-compress'),
      turn: async input => {
        requests.push(structuredClone(input.messages));
        if (requests.length === 1) {
          return toolCall('write_module', {
            name: '长源码压缩测试',
            description: '验证参数摘要保留合法 source 键。',
            spaceVersion: 2,
            manaCost: 20,
            cooldown: 4,
            duration: 2,
            requirements: ['命中造成火焰范围伤害'],
            assumptions: ['半径 2 米'],
            source: longSource
          }, 'wm-long');
        }
        return toolCall('read_runtime', { file: 'CONTRACT.md', startLine: 1, lineCount: 1 }, 'r-' + requests.length);
      }
    }));
    const job = queue.start('压缩键名安全检查', null, { tier: 2, reserved: profile.reserveResearch('create') });
    await waitFor(() => job.status !== 'running', '压缩测试任务未结束');
    const compressedMsg = requests[5].find(m => m.role === 'assistant' && m.tool_calls?.[0]?.id === 'wm-long');
    assert.ok(compressedMsg, '第 6 轮请求应包含第 1 轮工具调用记录');
    const rawArgs = compressedMsg.tool_calls[0].function.arguments;
    assert.ok(rawArgs.length <= 1200, `压缩后参数应 <= 1200 字符，实际 ${rawArgs.length}`);
    const parsed = JSON.parse(rawArgs);
    assert.equal(Object.hasOwn(parsed, '_truncated'), false, '绝不能生成 _truncated 诱导字段');
    assert.equal(Object.hasOwn(parsed, 'sourcePreview'), false, '绝不能将 source 改名为 sourcePreview');
    assert.equal(parsed.name, '长源码压缩测试');
    assert.deepEqual(parsed.requirements, ['命中造成火焰范围伤害']);
    assert.equal(typeof parsed.source, 'string');
    assert.match(parsed.source, /function step\(view,event,memory\)/);
  } finally {
    if (prevStrong === undefined) delete settings.strongModel; else settings.strongModel = prevStrong;
  }
});

test('trialAbility 支持 extraCasts 多轮施法验证火种套娃引爆与传染，且遵守真实冷却与 JSON 恢复一致性', () => {
  const sparkSource = `function step(view, event, memory) {
    if (event.type !== 'cast') return { ops: [], memory };
    const list = [...(view.enemies || []), ...(view.objects || [])].filter(e => e && e.hp > 0);
    const focus = (view.target && view.target.id && list.find(e => e.id === view.target.id)) || null;
    if (!focus) return { ops: [], memory };
    const hasSeed = t => (t.statuses || []).some(s => s && s.key === 'huozhong' && s.remaining > 0);
    if (!hasSeed(focus)) {
      return { ops: [{ type: 'status', targetId: focus.id, key: 'huozhong', label: '火种', element: 'fire', damage: 1, duration: 5 }], memory };
    }
    const ops = [{ type: 'burst', x: focus.x, y: focus.y, radius: 3, damage: 12, element: 'fire' }];
    for (const e of list) {
      if (e.id !== focus.id && !hasSeed(e) && Math.hypot(e.x - focus.x, e.y - focus.y) <= 3) {
        ops.push({ type: 'status', targetId: e.id, key: 'huozhong', label: '火种', element: 'fire', damage: 1, duration: 2 });
      }
    }
    return { ops, memory };
  }`;
  const candidate = { spaceVersion: 2, name: '火种引爆', description: '先挂火种，再次施法引爆并传染周边。', manaCost: 56, cooldown: 3, duration: 0.5, source: sparkSource };
  const rep = trialAbility(candidate, 2, {
    scene: 'flat',
    hero: { x: 10, y: 12 },
    target: { x: 14, y: 12, id: 'seed' },
    enemies: [
      { id: 'seed', x: 14, y: 12, hp: 200 },
      { id: 'e2', x: 16, y: 12, hp: 200 },
      { id: 'far', x: 21, y: 12, hp: 200 }
    ],
    duration: 5.5,
    restoreAt: 0.5,
    extraCasts: [{ time: 3.5, target: { x: 14, y: 12, id: 'seed' } }]
  });
  assert.equal(rep.passed, true, JSON.stringify(rep.errors));
  assert.equal(rep.metrics.restoreMatches, true);
  assert.ok(rep.metrics.manaSpent >= 112, `应包含两次施法蓝耗，实际 ${rep.metrics.manaSpent}`);
  assert.equal(rep.metrics.burstCount, 1, '第二次施法应成功引爆火种');
  assert.ok(rep.metrics.damageByTarget.e2 >= 12, '引爆波及范围目标 e2');
  assert.equal(rep.metrics.statusesAppliedByTarget.e2, 1, '波及目标 e2 应被传染火种');
  assert.equal(rep.metrics.damageByTarget.far, 0, '范围外目标 far 不应受损');

  // 冷却未结束时提前触发 extraCasts 必须遵守真实冷却报错
  const earlyRep = trialAbility(candidate, 2, {
    scene: 'flat',
    hero: { x: 10, y: 12 },
    target: { x: 14, y: 12, id: 'seed' },
    enemies: [{ id: 'seed', x: 14, y: 12, hp: 200 }],
    duration: 4,
    extraCasts: [{ time: 1.0, target: { x: 14, y: 12, id: 'seed' } }]
  });
  assert.equal(earlyRep.passed, false);
  assert.match(earlyRep.errors[0], /还在恢复/);
});



test('取消写盘失败仍等到真实研究线程退出',async t=>{
  const {directory}=fixture(t);
  const queue=new ResearchQueue(directory,{workerURL:new URL('data:text/javascript,setInterval(()=>{},1000)')});
  const job=queue.start('取消时保存故障',null,{tier:1});
  const handle=queue.workers.get(job.id);
  await waitFor(()=>handle.worker,'工作线程未启动');
  t.after(()=>handle.worker.terminate());
  t.mock.method(queue,'persist',()=>{throw Error('模拟写盘失败');});
  await assert.rejects(queue.cancel(job.id),/模拟写盘失败/);
  assert.equal(handle.worker.threadId,-1);
  assert.equal(queue.workers.size,0);
  assert.equal(queue.cancelling.size,0);
});

test('单轮工具调用有界，续作上下文只含实际处理的调用',async t=>{
  const {directory}=fixture(t);
  let folder;
  const writes=t.mock.method(fs,'renameSync');
  const calls=Array.from({length:24},(_,i)=>toolCall('read_runtime',{file:'module.js'},String(i)).message.tool_calls[0]);
  const turn=async args=>{
    folder=args.folder;
    return {id:'test-turn',message:{role:'assistant',content:null,tool_calls:calls}};
  };
  await assert.rejects(runCodingAgent({request:'检查工具调用数量',tier:1,jobId:'bounded',outputRoot:directory,
    runtimeRoot:directory,maxTurns:1,turn}),/开发上限/);
  const state=JSON.parse(readFileSync(join(folder,'agent-state.json'),'utf8'));
  for(const name of ['agent-state.json','agent-trace.json']){
    assert.equal(writes.mock.calls.filter(call=>call.arguments[1]===join(folder,name)).length,3);
  }
  assert.equal(state.messages.find(m=>m.tool_calls).tool_calls.length,16);
  assert.equal(state.messages.filter(m=>m.role==='tool').length,16);
});
