import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openSync, closeSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { runCodingAgent } from '../coding-agent.mjs';
import { Research } from '../src/research.mjs';
import { JobScheduler } from '../src/job-ledger.mjs';
import { StreamingWorld } from '../src/world.mjs';
import { WorldStore } from '../src/store.mjs';
import { resetKeyCooldowns, applyCooldownUpdate, exportCooldowns } from '../providers.mjs';
import { stopTestChild } from './verify-process.mjs';

const root = join(import.meta.dirname, '..');
const cleanupStacks = new WeakMap();

/** 注册逆序清理回调，确保先停进程与句柄再删临时目录。 */
function pushCleanup(t, fn) {
  let list = cleanupStacks.get(t);
  if (!list) {
    list = [];
    cleanupStacks.set(t, list);
    t.after(async () => {
      for (let i = list.length - 1; i >= 0; i--) {
        try { await list[i](); } catch {}
      }
      cleanupStacks.delete(t);
    });
  }
  list.push(fn);
}

function tempDir(t, prefix = 'ashwood-v4-b1-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  resetKeyCooldowns();
  pushCleanup(t, () => {
    rmSync(dir, { recursive: true, force: true });
    resetKeyCooldowns();
  });
  return dir;
}

const toolCall = (name, args, id = 'call_1') => ({
  provider: 'openai',
  model: 'gpt-6.2-sol',
  reasoning: 'none',
  message: { role: 'assistant', content: null, tool_calls: [{ id, type: 'function', function: { name, arguments: JSON.stringify(args) } }] },
  usage: { total_tokens: 120 },
  finishReason: 'tool_calls',
});

test('P1-02: 群体冻结需求不能仅凭测耗蓝的自选场景绕过核心指标检查，实测冻住2目标后才可提交', async t => {
  const outputRoot = tempDir(t);
  let submitReject = '';
  let step = 0;

  const result = await runCodingAgent({
    request: '冻结至少两个目标',
    jobId: 'job-p1-02',
    tier: 2,
    outputRoot,
    maxTurns: 6,
    turn: async ({ messages }) => {
      const last = messages.at(-1);
      step++;
      if (step === 1) {
        // 第1次故意只打1点单体火伤，不产生冻结
        return toolCall('write_module', {
          spaceVersion: 2, name: '单点火苗', description: '向指定目标点发射一枚微小火花造成少量伤害。',
          manaCost: 15, cooldown: 5, duration: 1.5, requirements: ['冻结至少两个目标'],
          source: "function step(v,e,m){if(e.type==='cast')return {ops:[{type:'burst',x:v.target.x,y:v.target.y,radius:1.2,damage:1,element:'fire',surfaceId:v.target.surfaceId}],memory:m};return {ops:[],memory:m};}",
        });
      }
      if (step === 2) {
        const res = JSON.parse(last.content);
        assert.equal(res.automaticSuite.passed, true);
        assert.equal(res.behaviorCheck.passed, false);
        assert.match(res.behaviorCheck.detail, /冻结/);
        // 补一个水测试：只断言消耗法力 >= 1
        return toolCall('run_trial', {
          scenario: {
            name: '只测耗蓝的敷衍场景', duration: 2,
            hero: { x: 10, y: 12 }, target: { x: 15, y: 12 }, aim: { x: 1, y: 0 },
            enemies: [{ id: 'e1', x: 15, y: 12, hp: 200 }, { id: 'e2', x: 16, y: 12, hp: 200 }],
            checks: [{ name: '耗蓝', metric: 'manaSpent', op: 'gte', value: 1 }],
          },
        });
      }
      if (step === 3) {
        const res = JSON.parse(last.content);
        assert.equal(res.passed, true);
        assert.ok(Array.isArray(res.intentGaps) && res.intentGaps.length > 0);
        // 试图投机直接 submit_module，应被拒绝
        return toolCall('submit_module', { summary: '试图仅凭耗蓝场景提交。' });
      }
      if (step === 4) {
        const res = JSON.parse(last.content);
        assert.ok(res.error);
        submitReject = res.error;
        assert.match(res.error, /未验证核心需求指标/);
        // 修正源码并在自定义场景中真正冻结至少两个目标（双层 ice burst 叠层触发冻结）
        return toolCall('write_module', {
          spaceVersion: 2, name: '群体霜环', description: '在目标处展开寒霜爆发并冻结范围内多名敌人。',
          manaCost: 24, cooldown: 6, duration: 3, requirements: ['冻结至少两个目标'],
          source: "function step(v,e,m){if(e.type==='cast'){const a={type:'burst',x:v.target.x,y:v.target.y,radius:3.5,damage:6,element:'ice',surfaceId:v.target.surfaceId};return {ops:[a,a],memory:m};}return {ops:[],memory:m};}",
        });
      }
      if (step === 5) {
        return toolCall('run_trial', {
          scenario: {
            name: '双目标冻结实测', duration: 3,
            hero: { x: 10, y: 12 }, target: { x: 15, y: 12 }, aim: { x: 1, y: 0 },
            enemies: [{ id: 'e1', x: 14.5, y: 12, hp: 200 }, { id: 'e2', x: 16, y: 12, hp: 200 }],
            checks: [{ name: '冻结人数', metric: 'controlTargets.frozen', op: 'gte', value: 2 }],
          },
        });
      }
      const res = JSON.parse(last.content);
      assert.equal(res.passed, true);
      assert.equal(res.intentGaps, undefined);
      return toolCall('submit_module', { summary: '已修正为双目标冰霜冻结并实测通过。' });
    },
  });

  assert.match(submitReject, /冻结 >= 2/);
  assert.ok(result.candidate);
  assert.equal(result.candidate.name, '群体霜环');
});

test('P2-04: “不要冻结”与“冷却至少两秒”不会误伤正确的单体火焰法术', async t => {
  const outputRoot = tempDir(t);
  let behaviorDetail = null;

  const result = await runCodingAgent({
    request: '向一个敌人释放火花，不要冻结，冷却至少两秒',
    jobId: 'job-p2-04',
    tier: 2,
    outputRoot,
    maxTurns: 3,
    turn: async ({ messages }) => {
      const last = messages.at(-1);
      if (last.role === 'tool') {
        const res = JSON.parse(last.content);
        behaviorDetail = res.behaviorCheck;
        assert.equal(res.automaticSuite.passed, true);
        assert.equal(res.behaviorCheck.passed, true);
        return toolCall('submit_module', { summary: '单体火花直过自动与内置校验。' });
      }
      return toolCall('write_module', {
        spaceVersion: 2, name: '单点火花', description: '向单一目标发射一团小型火焰爆发造成灼伤，无任何冰冻。',
        manaCost: 14, cooldown: 4, duration: 1.5, requirements: ['单体火伤', '无冻结'],
        source: "function step(v,e,m){if(e.type==='cast')return {ops:[{type:'burst',x:v.target.x,y:v.target.y,radius:1.4,damage:14,element:'fire',surfaceId:v.target.surfaceId}],memory:m};return {ops:[],memory:m};}",
      });
    },
  });

  assert.equal(behaviorDetail.passed, true);
  assert.equal(result.candidate.name, '单点火花');
  assert.equal(result.candidate.inspector.revisions, 1);
});

test('P1-03 & P2-01: 工坊回传原请求作为feedback仍走本地磁盘核销，且日预算满时零模型消耗恢复成功', async t => {
  const dir = tempDir(t);
  const flagFile = join(dir, 'fault.flag');
  writeFileSync(flagFile, '1');
  const fixture = join(dir, 'offline-server.mjs');
  writeFileSync(fixture, `
    import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
    import { join } from 'node:path';
    import { Research } from ${JSON.stringify(new URL('../src/research.mjs', import.meta.url).href)};
    import { StreamingWorld } from ${JSON.stringify(new URL('../src/world.mjs', import.meta.url).href)};
    import { runCodingAgent } from ${JSON.stringify(new URL('../coding-agent.mjs', import.meta.url).href)};

    const origSettle = StreamingWorld.prototype.settleResearchSkill;
    StreamingWorld.prototype.settleResearchSkill = function (job, candidate) {
      if (existsSync(${JSON.stringify(flagFile)})) throw new Error('模拟入库SQLite瞬时繁忙');
      return origSettle.call(this, job, candidate);
    };

    const origLaunch = Research.prototype.launch;
    Research.prototype.launch = function (jobId, feedback, verifiedResult = null) {
      if (verifiedResult) return origLaunch.call(this, jobId, feedback, verifiedResult);
      // 首次运行：用真实 runCodingAgent 落盘一份合法且过内置校验的产物，然后返回触发 onReady -> onSettle 失败
      this.runner = async workerData => {
        globalThis.__modelStartCount = (globalThis.__modelStartCount || 0) + 1;
        return await runCodingAgent({
          request: workerData.rawRequest || workerData.request,
          rawRequest: workerData.rawRequest,
          tier: workerData.tier,
          jobId: workerData.jobId,
          outputRoot: workerData.outputRoot || join(dir, 'generated'),
          maxTurns: 2,
          turn: async ({ messages }) => {
            const last = messages.at(-1);
            if (last.role === 'tool' && JSON.parse(last.content).automaticSuite?.passed) {
              return { provider: 'openai', model: 'gpt-6.2-sol', reasoning: 'none', finishReason: 'tool_calls', usage: { total_tokens: 50 },
                message: { role: 'assistant', content: null, tool_calls: [{ id: 'c2', type: 'function', function: { name: 'submit_module', arguments: JSON.stringify({ summary: '完成' }) } }] } };
            }
            return { provider: 'openai', model: 'gpt-6.2-sol', reasoning: 'none', finishReason: 'tool_calls', usage: { total_tokens: 50 },
              message: { role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'write_module', arguments: JSON.stringify({
                spaceVersion: 2, name: '炎刃冲击', description: '向目标释放一道火系冲击波。',
                manaCost: 18, cooldown: 4, duration: 2, requirements: ['火系范围伤害'],
                source: "function step(v,e,m){if(e.type==='cast')return {ops:[{type:'burst',x:v.target.x,y:v.target.y,radius:2.5,damage:10,element:'fire',surfaceId:v.target.surfaceId}],memory:m};return {ops:[],memory:m};}",
              }) } }] } };
          },
        });
      };
      return origLaunch.call(this, jobId, feedback, verifiedResult);
    };

    await import(${JSON.stringify(new URL('../server.mjs', import.meta.url).href)});
  `);

  const log = join(dir, 'srv.log');
  const fd = openSync(log, 'w');
  let child;
  try {
    child = spawn(process.execPath, [fixture], {
      stdio: ['ignore', fd, fd],
      windowsHide: true,
      env: {
        ...process.env,
        ASHWOOD_BIND: '127.0.0.1',
        LAYERS_PORT: '0',
        LAYERS_DATA_DIR: dir,
        ASHWOOD_USAGE_DIR: dir,
        ASHWOOD_MULTIUSER: '1',
        ASHWOOD_START_TIER: '2',
        ASHWOOD_DAILY_JOB_BUDGET: '1',
      },
    });
  } finally { closeSync(fd); }

  pushCleanup(t, () => child && stopTestChild(child));
  await once(child, 'spawn');
  let base;
  const deadline = Date.now() + 10000;
  while (Date.now() < deadline) {
    base = readFileSync(log, 'utf8').match(/^Layers ready: (http:\/\/127\.0\.0\.1:\d+)\//m)?.[1];
    if (base) break;
    await delay(25);
  }
  assert.ok(base, readFileSync(log, 'utf8'));

  let cookie = '';
  const api = async (path, body) => {
    const res = await fetch(base + '/api/' + path, {
      method: body ? 'POST' : 'GET',
      headers: { Origin: base, Cookie: cookie, 'Content-Type': 'application/json' },
      body: body && JSON.stringify(body),
    });
    cookie = res.headers.get('set-cookie')?.split(';')[0] || cookie;
    return { status: res.status, data: await res.json() };
  };

  const reqText = '向目标区域释放炎刃爆炸效果';
  const createRes = await api('research', { request: reqText });
  assert.equal(createRes.status, 200);

  // 等待首次任务在 settleResearchSkill 处失败（已占满今天唯一 1 次每日公共算力名额）
  let failedJob = null;
  for (let i = 0; i < 60; i++) {
    const st = await api('state');
    failedJob = (st.data.research?.jobs || []).find(j => j.request === reqText);
    if (failedJob?.status === 'failed') break;
    await delay(30);
  }
  assert.equal(failedJob?.status, 'failed');
  assert.ok(failedJob?.generationId);

  const playerSubdir = (await import('node:fs')).readdirSync(join(dir, 'players'))[0];
  const jobsFile = join(dir, 'players', playerSubdir, 'jobs.json');
  const ledgerBefore = JSON.parse(readFileSync(jobsFile, 'utf8'));
  const ledgerCountBefore = ledgerBefore.jobs.length;

  // 新建一个全新研究请求验证每日公共预算确已耗尽（应返回 429）
  const overBudget = await api('research', { request: '每日预算已满的新法术' });
  assert.equal(overBudget.status, 429);

  // 解除 SQLite 入库故障，模仿工坊旧行为：把原请求文本作为 feedback 传回 /api/research-resume
  rmSync(flagFile, { force: true });
  const resumeRes = await api('research-resume', { jobId: failedJob.id, feedback: reqText });
  assert.equal(resumeRes.status, 200, JSON.stringify(resumeRes.data));

  let recoveredJob = null;
  let finalState = null;
  for (let i = 0; i < 60; i++) {
    finalState = await api('state');
    recoveredJob = (finalState.data.research?.jobs || []).find(j => j.id === failedJob.id);
    if (recoveredJob?.status === 'ready') break;
    await delay(25);
  }
  assert.equal(recoveredJob?.status, 'ready');
  assert.equal(recoveredJob?.settled, true);
  assert.equal((finalState.data.library || []).some(s => s.name === '炎刃冲击'), true);

  // 验证公共算力账本未新增消耗行
  const ledgerAfter = JSON.parse(readFileSync(jobsFile, 'utf8'));
  assert.equal(ledgerAfter.jobs.length, ledgerCountBefore);
});

test('P2-02: 取消尚在终止旧Worker收尾期间，并发发起续作会等待旧槽释放而不报任务已在调度中', async t => {
  const dir = tempDir(t);
  const workerScript = join(dir, 'slow-worker.mjs');
  writeFileSync(workerScript, `
    import { parentPort, workerData } from 'node:worker_threads';
    // 第一次运行故意挂起等待取消；续作运行快速交卷
    if (!workerData.resumeGenerationId) {
      setInterval(() => {}, 1000);
    } else {
      parentPort.postMessage({
        type: 'ready',
        result: {
          candidate: { generationId: workerData.resumeGenerationId, name: '接续风刃', element: 'wind', source: 'function step(v,e,m){return {ops:[],memory:m};}', manaCost: 12, cooldown: 4, duration: 2 },
          attempts: [{ provider: 'openai', model: 'gpt-6.2-sol' }],
          trace: [],
        },
      });
    }
  `);

  const scheduler = new JobScheduler({ maxConcurrentJobs: 1 });
  const queue = new Research(dir, {
    scheduler,
    workerURL: new URL('file:///' + workerScript.replace(/\\/g, '/')),
  });

  const job = queue.start('并发取消接续风刃测试', null, { tier: 2, reserved: 0, id: 'job-p2-02' });
  job.generationId = '00000000-0000-4000-8000-000000000202';
  // 确认第1个 Worker 已真正获取了调度槽位
  for (let i = 0; i < 40 && !scheduler.running.has(job.id); i++) await delay(15);
  assert.equal(scheduler.running.has(job.id), true);

  // 立即并发触发 cancel 与不等待 cancel 的 resume
  const pCancel = queue.cancel(job.id);
  const resumed = queue.resume(job.id, '');
  const h2 = queue.workers.get(resumed.id);
  await Promise.all([pCancel, h2?.done]);

  assert.equal(job.status, 'ready');
  assert.equal(job.error, undefined);
  assert.equal(job.result?.candidate?.name, '接续风刃');
});

test('P2-03: 排队等待调度槽期间主进程记录了60秒冷却，放行启动时携带最新冷却表', async t => {
  const dir = tempDir(t);
  const scheduler = new JobScheduler({ maxConcurrentJobs: 1 });
  let releaseFirst;
  const firstBarrier = new Promise(r => { releaseFirst = r; });
  const seenCooldowns = [];

  const queue = new Research(dir, {
    scheduler,
    runner: async workerData => {
      seenCooldowns.push({ jobId: workerData.jobId, cooldowns: structuredClone(workerData.cooldowns || []) });
      if (workerData.jobId === 'job-wait-1') await firstBarrier;
      return {
        candidate: { generationId: '00000000-0000-4000-8000-' + workerData.jobId.slice(-12).padStart(12, '0'), name: '法术', element: 'fire', source: 'function step(v,e,m){return {ops:[],memory:m};}', manaCost: 10, cooldown: 4, duration: 2 },
        attempts: [{ provider: 'openai', model: 'gpt-6.2-sol' }],
        trace: [],
      };
    },
  });

  const j1 = queue.start('占位阻塞第一任务名称', null, { tier: 2, reserved: 0, id: 'job-wait-1' });
  const j2 = queue.start('排队等候最新冷却第二任务', null, { tier: 2, reserved: 0, id: 'job-wait-2' });
  for (let i = 0; i < 40 && !scheduler.running.has(j1.id); i++) await delay(15);
  assert.equal(scheduler.queue.some(x => x.id === j2.id), true);

  // j2 已经入队，此时主进程收到一次 openai 瞬态 60 秒冷却记录
  applyCooldownUpdate({ id: 'openai:queued-cool-digest', until: Date.now() + 60_000 });
  assert.ok(exportCooldowns().some(entry => entry.id === 'openai:queued-cool-digest'));

  releaseFirst();
  await Promise.all([queue.workers.get(j1.id)?.done, queue.workers.get(j2.id)?.done]);

  const entry2 = seenCooldowns.find(x => x.jobId === j2.id);
  assert.ok(entry2, '第二个任务应已执行');
  assert.equal(entry2.cooldowns.some(c => c.id === 'openai:queued-cool-digest'), true);
});
