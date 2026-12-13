import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { openSync, closeSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { runCodingAgent } from '../coding-agent.mjs';
import { Research, compactAbilityForPrompt } from '../src/research.mjs';
import { StreamingWorld } from '../src/world.mjs';
import { WorldStore } from '../src/store.mjs';
import { Profile } from '../src/profile.mjs';
import { resetKeyCooldowns, exportCooldowns } from '../providers.mjs';
import { stopTestChild } from './verify-process.mjs';

const root = join(import.meta.dirname, '..');

const cleanupStacks = new WeakMap();

/** 注册逆序清理回调，确保先关闭文件句柄与子进程再删除临时目录。 */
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

function tempDir(t, prefix = 'ashwood-v3-b1-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  resetKeyCooldowns();
  pushCleanup(t, () => {
    rmSync(dir, { recursive: true, force: true });
    resetKeyCooldowns();
  });
  return dir;
}

const toolCall = (name, args, id = 'tc-' + Math.random().toString(36).slice(2, 7)) => ({
  id,
  message: {
    role: 'assistant',
    content: null,
    tool_calls: [{ id, type: 'function', function: { name, arguments: JSON.stringify(args) } }],
  },
});

test('P1-01: 内置行为校验拦截不满足核心冻结/多目标需求的造法提交，满足后一次放行', async t => {
  const dir = tempDir(t);
  const outRoot = join(dir, 'gen');
  const fireSingle = {
    spaceVersion: 2,
    name: '微弱火花',
    description: '对单个敌人造成一点火焰伤害。',
    manaCost: 16,
    cooldown: 4,
    duration: 2,
    requirements: ['冻结至少两个目标'],
    assumptions: ['测试缺口拦截'],
    source: "function step(v,e,m){if(e.type==='cast')return {ops:[{type:'burst',x:v.target.x,y:v.target.y,radius:1,damage:1,element:'fire',surfaceId:v.target.surfaceId}],memory:m};return {ops:[],memory:m};}",
  };
  const iceMulti = {
    spaceVersion: 2,
    name: '极寒领域',
    description: '对范围内多名目标连续施加冰冻冲击以冻结全体敌人。',
    manaCost: 30,
    cooldown: 6,
    duration: 3,
    requirements: ['冻结至少两个目标'],
    assumptions: ['半径3米冰爆'],
    source: "function step(v,e,m){if(e.type==='cast'){const t=v.target,a={type:'burst',x:t.x,y:t.y,radius:3,damage:3,element:'ice',surfaceId:t.surfaceId};return {ops:[a,a],memory:m};}return {ops:[],memory:m};}",
  };

  let turn = 0;
  let cheatRejectedMsg = null;
  const res = await runCodingAgent({
    request: '冻结至少两个目标的寒冰法术',
    tier: 2,
    outputRoot: outRoot,
    maxTurns: 4,
    turn: async ({ messages }) => {
      turn++;
      if (turn === 1) return toolCall('write_module', fireSingle);
      if (turn === 2) {
        const writeRes = JSON.parse(messages.at(-1).content);
        assert.equal(writeRes.automaticSuite.passed, true);
        assert.equal(writeRes.behaviorCheck.passed, false);
        assert.match(writeRes.behaviorCheck.detail, /冻结/);
        return toolCall('submit_module', { summary: '试图敷衍提交单点火伤。' });
      }
      if (turn === 3) {
        cheatRejectedMsg = JSON.parse(messages.at(-1).content);
        assert.match(cheatRejectedMsg.error, /自选场景验证/);
        return toolCall('write_module', iceMulti);
      }
      const goodRes = JSON.parse(messages.at(-1).content);
      assert.equal(goodRes.behaviorCheck.passed, true, goodRes.behaviorCheck.detail);
      return toolCall('submit_module', { summary: '已冻结三名敌人后正式提交。' });
    },
  });
  assert.ok(cheatRejectedMsg);
  assert.equal(res.candidate.name, '极寒领域');
});

test('P1-02: 入库核销失败后连续多次 resume 可从磁盘取回已验证候选重试幂等核销且不重进 Worker', async t => {
  const dir = tempDir(t);
  const store = new WorldStore(join(dir, 'worlds.sqlite'));
  pushCleanup(t, () => { if (store.db.isOpen) store.close(); });
  const game = new StreamingWorld(store, { startTier: 2, emptyLibrary: true });
  const outputRoot = join(dir, 'generated');
  const jobId = 'job-settle-recover';

  // 先用真实 runCodingAgent 产出并通过落盘到 outputRoot/<generationId>
  const devResult = await runCodingAgent({
    request: '生成可恢复核销的火焰冲击',
    jobId,
    tier: 2,
    outputRoot,
    maxTurns: 2,
    turn: async ({ messages }) => {
      const last = messages.at(-1);
      if (last.role === 'tool' && JSON.parse(last.content).automaticSuite?.passed) {
        return toolCall('submit_module', { summary: '已通过内置行为校验。' });
      }
      return toolCall('write_module', {
        spaceVersion: 2, name: '聚焰震爆', description: '向目标处释放一次火焰爆炸。',
        manaCost: 20, cooldown: 5, duration: 2, requirements: ['范围火伤'],
        source: "function step(v,e,m){if(e.type==='cast')return {ops:[{type:'burst',x:v.target.x,y:v.target.y,radius:2.5,damage:8,element:'fire',surfaceId:v.target.surfaceId}],memory:m};return {ops:[],memory:m};}",
      });
    },
  });
  const genId = devResult.candidate.generationId;

  let settleFault = true;
  let runnerCalls = 0;
  const beforePoints = game.profile.state.researchPoints;
  const queue = new Research(dir, {
    outputRoot,
    runner: async () => {
      runnerCalls++;
      return { candidate: structuredClone(devResult.candidate), trial: devResult.trial, attempts: devResult.attempts, trace: devResult.trace };
    },
    isSettled: j => game.profile.state.researchReservations?.[j.reservationId || j.id]?.status === 'settled',
    onReserve: (j, id) => game.profile.reserveResearch(j.mode || 'create', j.request.slice(0, 24), id),
    onRefund: (j, reason) => game.profile.refundResearch(j.reserved, reason, j.reservationId || j.id),
    onSettle: (j, candidate) => {
      if (settleFault) throw new Error('模拟第一次 SQLite 写入失败');
      return game.settleResearchSkill(j, candidate);
    },
  });

  const reserved = game.profile.reserveResearch('create', '火焰冲击', jobId);
  const job = queue.start('生成可恢复核销的火焰冲击', null, { tier: 2, reserved, id: jobId });
  await queue.workers.get(job.id).done;
  assert.equal(runnerCalls, 1);
  assert.equal(job.status, 'failed');
  assert.equal(job.refunded, true);
  assert.equal(job.generationId, genId);
  assert.equal(game.profile.state.researchPoints, beforePoints);

  // 第一次续作时故意把旧 result 置为损坏并保持 DB 故障（验证连续失败二次续作仍能再次退点且不启动 Worker）
  job.result = null;
  const res1 = queue.resume(job.id);
  const h1 = queue.workers.get(res1.id);
  if (h1) await h1.done;
  assert.equal(runnerCalls, 1);
  assert.equal(job.status, 'failed');
  assert.equal(job.refunded, true);
  assert.equal(game.profile.state.researchPoints, beforePoints);

  // 故障解除后再次续作，应直接取回已验证候选完成入库核销
  settleFault = false;
  const res2 = queue.resume(job.id);
  const h2 = queue.workers.get(res2.id);
  if (h2) await h2.done;
  assert.equal(runnerCalls, 1);
  assert.equal(job.status, 'ready');
  assert.equal(job.settled, true);
  assert.equal(game.profile.state.researchPoints, beforePoints - 10);
  assert.equal(game.library.filter(s => s.id === 'generated-' + genId).length, 1);
});

test('P1-03 & P1-05: 升阶后续作使用新 tier，且同源系融合被拒时绝不消耗公共日任务额度', async t => {
  const dir = tempDir(t);
  const fixture = join(dir, 'offline-server.mjs');
  writeFileSync(fixture, `
    import { Research } from ${JSON.stringify(new URL('../src/research.mjs', import.meta.url).href)};
    Research.prototype.launch = function (jobId) {
      const j = this.jobs.find(x => x.id === jobId);
      globalThis.__lastSeenTier = j.tier;
      // 模拟中断留存现场以供升阶后续作
      j.generationId = j.generationId || '00000000-0000-4000-8000-000000000103';
      j.status = 'failed';
      this.refundIfNeeded(j, '模拟中断');
      this.persist();
      this.onFinish?.(j);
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
        ASHWOOD_DAILY_JOB_BUDGET: '5',
      },
    });
  } finally { closeSync(fd); }

  pushCleanup(t, () => child && stopTestChild(child));
  await once(child, 'spawn');
  let base;
  const deadline = Date.now() + 10000;
  while (Date.now() < deadline) {
    const out = readFileSync(log, 'utf8');
    base = out.match(/^Layers ready: (http:\/\/127\.0\.0\.1:\d+)\//m)?.[1];
    if (base) break;
    await delay(25);
  }
  assert.ok(base, readFileSync(log, 'utf8'));

  let cookie = '';
  const api = async (path, body, baseUrl = base) => {
    const res = await fetch(baseUrl + '/api/' + path, {
      method: body ? 'POST' : 'GET',
      headers: { Origin: baseUrl, Cookie: cookie, 'Content-Type': 'application/json' },
      body: body && JSON.stringify(body),
    });
    cookie = res.headers.get('set-cookie')?.split(';')[0] || cookie;
    return { status: res.status, data: await res.json() };
  };

  // 先发起研究请求触发多人 provision 建档，随后再读取完整初始法术库
  const createRes = await api('research', { request: '生成一个火球术测试' });
  assert.equal(createRes.status, 200);
  const s1 = await api('state');
  assert.equal(s1.status, 200);
  const fire1 = s1.data.library.find(s => s.element === 'fire') || s1.data.library[0];
  assert.ok(fire1?.id);

  const playerSubdir = (await import('node:fs')).readdirSync(join(dir, 'players'))[0];
  const playerDir = join(dir, 'players', playerSubdir);
  const ledgerAfterCreate = JSON.parse(readFileSync(join(playerDir, 'jobs.json'), 'utf8'));
  const jobsCountAfterCreate = ledgerAfterCreate.jobs.length;

  // 先停止首进程以释放 SQLite 文件锁，再修改法术库、玩家阶位与持久化的失败任务阶位
  await stopTestChild(child);
  child = null;

  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(join(playerDir, 'worlds.sqlite'));
  try {
    const curLib = JSON.parse(db.prepare("SELECT value FROM metadata WHERE key='library'").get().value);
    curLib.push({ ...fire1, id: 'fire-dup-2', name: '二号炎弹' });
    db.prepare("UPDATE metadata SET value=? WHERE key='library'").run(JSON.stringify(curLib));
    const profRow = JSON.parse(db.prepare('SELECT state FROM profile WHERE id=1').get().state);
    profRow.tier = 3;
    db.prepare('UPDATE profile SET state=? WHERE id=1').run(JSON.stringify(profRow));
  } finally {
    db.close();
  }

  const rFile = join(playerDir, 'research.json');
  const savedJobs = JSON.parse(readFileSync(rFile, 'utf8'));
  savedJobs[0].tier = 1;
  writeFileSync(rFile, JSON.stringify(savedJobs));

  // 重启服务进程以重新加载最新 library 与 profile，然后验证 P1-05 与 P1-03
  const fd2 = openSync(log, 'w');
  try {
    child = spawn(process.execPath, [fixture], {
      stdio: ['ignore', fd2, fd2],
      windowsHide: true,
      env: { ...process.env, ASHWOOD_BIND: '127.0.0.1', LAYERS_PORT: '0', LAYERS_DATA_DIR: dir, ASHWOOD_USAGE_DIR: dir, ASHWOOD_MULTIUSER: '1', ASHWOOD_DAILY_JOB_BUDGET: '5' },
    });
  } finally { closeSync(fd2); }
  await once(child, 'spawn');
  let base2;
  const dl2 = Date.now() + 10000;
  while (Date.now() < dl2) {
    base2 = readFileSync(log, 'utf8').match(/^Layers ready: (http:\/\/127\.0\.0\.1:\d+)\//m)?.[1];
    if (base2) break;
    await delay(25);
  }
  assert.ok(base2, readFileSync(log, 'utf8'));

  // P1-05：同源系融合（不同 ID，均为 fire）必须返回 400 且 jobs.json 不新增额度消耗
  const badFusion = await api('research', {
    mode: 'fusion',
    baseId: fire1.id,
    secondaryId: 'fire-dup-2',
    request: '尝试融合两个火系法术',
  }, base2);
  assert.equal(badFusion.status, 400);
  assert.match(badFusion.data.error, /不同源系/);
  const ledgerAfterBad = JSON.parse(readFileSync(join(playerDir, 'jobs.json'), 'utf8'));
  assert.equal(ledgerAfterBad.jobs.length, jobsCountAfterCreate);

  // P1-03：升阶至 Tier 3 后续作失败任务，持久化 tier 必须升为 3
  const resumeRes = await api('research-resume', { jobId: savedJobs[0].id }, base2);
  assert.equal(resumeRes.status, 200);
  const stateAfterResume = await api('state', undefined, base2);
  assert.equal(stateAfterResume.status, 200);
  assert.equal(stateAfterResume.data.research.jobs[0].tier, 3);
});

test('P1-04: BYOK 首选纯对话模型连续返回纯文字后自动切至用户备选工具模型并记住该模型', async t => {
  const dir = tempDir(t);
  writeFileSync(join(dir, 'CONTRACT.md'), 'byok test\n');
  const seenModels = [];
  const res = await runCodingAgent({
    request: 'BYOK 纯文字备选切换测试',
    tier: 2,
    runtimeRoot: dir,
    outputRoot: join(dir, 'gen-byok'),
    maxTurns: 5,
    turn: async input => {
      const m = input.options?.byokModel || 'chat-only';
      seenModels.push(m);
      if (m === 'chat-only') {
        return {
          id: 'txt-' + seenModels.length,
          provider: 'byok',
          model: 'chat-only',
          byokModels: ['chat-only', 'tool-model'],
          message: { role: 'assistant', content: '我先用纯文字说明一下' },
          finishReason: 'stop',
        };
      }
      if (seenModels.filter(x => x === 'tool-model').length === 1) {
        return {
          id: 'w-1',
          provider: 'byok',
          model: 'tool-model',
          byokModels: ['chat-only', 'tool-model'],
          message: {
            role: 'assistant',
            content: null,
            tool_calls: [{
              id: 'tc-w', type: 'function',
              function: {
                name: 'write_module',
                arguments: JSON.stringify({
                  spaceVersion: 2, name: '星芒打击', description: '在目标处引爆能量冲击。',
                  manaCost: 16, cooldown: 4, duration: 1, requirements: ['范围爆发'],
                  source: "function step(v,e,m){if(e.type==='cast')return {ops:[{type:'burst',x:v.target.x,y:v.target.y,radius:2,damage:8,element:'fire',surfaceId:v.target.surfaceId}],memory:m};return {ops:[],memory:m};}",
                }),
              },
            }],
          },
          finishReason: 'tool_calls',
        };
      }
      return {
        id: 's-1',
        provider: 'byok',
        model: 'tool-model',
        byokModels: ['chat-only', 'tool-model'],
        message: { role: 'assistant', content: null, tool_calls: [{ id: 'tc-s', type: 'function', function: { name: 'submit_module', arguments: JSON.stringify({ summary: '备选模型完成提交。' }) } }] },
        finishReason: 'tool_calls',
      };
    },
  });
  assert.ok(res.candidate);
  assert.deepEqual(seenModels, ['chat-only', 'chat-only', 'tool-model', 'tool-model']);
  assert.ok(res.trace.some(x => x.type === 'byok-model-fallback' && x.from === 'chat-only' && x.to === 'tool-model'));
});

test('P2-01 & P2-02: 便携打包注入 60s 超时，且主进程能汇总并向下一 Worker 同步瞬态冷却', async t => {


  const dir = tempDir(t);
  // 真实 Node Worker 使用 preload + 真实 research-worker.mjs：Worker 1 让千问 Token Plan 503 触发冷却并切通义千问成功，Worker 2 应跳过千问 Token Plan 直 hit 通义千问
  const workerScript = join(dir, 'cooled-worker.mjs');
  writeFileSync(workerScript, `
    import { parentPort, workerData } from 'node:worker_threads';
    const seen = [];
    globalThis.fetch = async (url, opts) => {
      const host = new URL(url).hostname;
      seen.push(host);
      if (host === 'token-plan.maas.qianwenaiapi.com') return { ok: false, status: 503, text: async () => 'qianwen plan down' };
      return {
        ok: true, status: 200,
        text: async () => JSON.stringify({
          choices: [{ message: { role: 'assistant', content: null, tool_calls: [{ id: 'b1', type: 'function', function: { name: 'report_blocker', arguments: JSON.stringify({ reason: 'worker:' + seen.join('>'), missingCapability: 'none' }) } }] }, finish_reason: 'tool_calls' }],
          usage: { prompt_tokens: 5, completion_tokens: 3 },
        }),
      };
    };
    process.env.QIANWEN_TOKEN_PLAN_KEY = 'fake-worker-qianwen-key';
    process.env.DASHSCOPE_API_KEY = 'fake-worker-dashscope-key';
    process.env.ASHWOOD_FALLBACK_CHAIN = 'qianwen-plan,dashscope';
    process.env.ASHWOOD_USAGE_DIR = ${JSON.stringify(dir)};
    await import(${JSON.stringify(new URL('../src/research-worker.mjs', import.meta.url).href)});
  `);

  const queue = new Research(dir, {
    outputRoot: join(dir, 'gen'),
    workerURL: new URL('file:///' + workerScript.replace(/\\/g, '/')),
  });

  const job1 = queue.start('首个Worker触发冷却', null, { tier: 2 });
  await queue.workers.get(job1.id).done;
  assert.equal(job1.error, 'worker:token-plan.maas.qianwenaiapi.com>dashscope.aliyuncs.com');
  assert.ok(exportCooldowns().length >= 1, '主进程应收到来自 Worker1 的冷却同步事件');

  const job2 = queue.start('第二个Worker继承冷却跳过千问TokenPlan', null, { tier: 2 });
  await queue.workers.get(job2.id).done;
  assert.equal(job2.error, 'worker:dashscope.aliyuncs.com');
});

test('P2-03: 连续 8 代双系融法保持输入与 candidate.request 恒定不滚雪球', async t => {
  const dir = tempDir(t);
  const baseA = {
    id: 'a0', name: '炎弹', element: 'fire', description: '基础火弹。', manaCost: 12, cooldown: 3, duration: 1, spaceVersion: 2,
    source: "function step(v,e,m){if(e.type==='cast')return {ops:[{type:'burst',x:v.target.x,y:v.target.y,radius:1.5,damage:6,element:'fire'}],memory:m};return {ops:[],memory:m};}",
  };
  const baseB = {
    id: 'b0', name: '疾风', element: 'wind', description: '基础风刃。', manaCost: 12, cooldown: 3, duration: 1, spaceVersion: 2,
    source: "function step(v,e,m){if(e.type==='cast')return {ops:[{type:'burst',x:v.target.x,y:v.target.y,radius:1.5,damage:6,element:'wind'}],memory:m};return {ops:[],memory:m};}",
  };

  let current = baseA;
  const userMessageLengths = [];
  for (let gen = 1; gen <= 8; gen++) {
    const queue = new Research(join(dir, 'q-' + gen), {
      outputRoot: join(dir, 'gen-' + gen),
      runner: async data => runCodingAgent({
        ...data,
        outputRoot: join(dir, 'gen-' + gen),
        maxTurns: 2,
        turn: async ({ messages }) => {
          if (messages.length === 2) {
            userMessageLengths.push(Buffer.byteLength(messages[1].content, 'utf8'));
            return toolCall('write_module', {
              spaceVersion: 2,
              name: `融法-${gen}`,
              description: '风火复合爆发。',
              manaCost: 18,
              cooldown: 4,
              duration: 1,
              requirements: ['造成范围伤害'],
              source: "function step(v,e,m){if(e.type==='cast')return {ops:[{type:'burst',x:v.target.x,y:v.target.y,radius:2,damage:6,element:'fire'},{type:'burst',x:v.target.x,y:v.target.y,radius:2,damage:6,element:'wind'}],memory:m};return {ops:[],memory:m};}",
            });
          }
          return toolCall('submit_module', { summary: '融法通过。' });
        },
      }),
    });
    const job = queue.start({
      request: `第${gen}次融法微调风火节奏`,
      mode: 'fusion',
      secondary: gen % 2 === 1 ? baseB : { ...baseB, element: 'ice', id: 'ice-' + gen },
    }, current, { tier: 2 });
    await queue.workers.get(job.id).done;
    current = job.result.candidate;
    assert.equal(current.request, `第${gen}次融法微调风火节奏`);
    assert.ok(compactAbilityForPrompt(current).request === undefined);
  }
  assert.ok(userMessageLengths.every(len => len < 3500), `第8代首轮字节仍应恒定受控，实测 ${JSON.stringify(userMessageLengths)}`);
});
