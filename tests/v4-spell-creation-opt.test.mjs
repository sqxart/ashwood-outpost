import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { completeTurn, resetKeyCooldowns, TRANSIENT_COOLDOWN_MS, fallbackOf, providers } from '../providers.mjs';
import { runCodingAgent } from '../coding-agent.mjs';

const modelSource = readFileSync(new URL('../model.mjs', import.meta.url), 'utf8');
const providersUrl = new URL('../providers.mjs', import.meta.url).href;
const contractPath = new URL('../CONTRACT.md', import.meta.url);

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'ashwood-spell-opt-'));
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
    resetKeyCooldowns();
  });
  resetKeyCooldowns();
  return dir;
}

function setEnv(t, entries) {
  const saved = {};
  for (const [k, v] of Object.entries(entries)) {
    saved[k] = process.env[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  t.after(() => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });
}

function setupIsolatedModel(dir, settingsOverride = {}) {
  writeFileSync(join(dir, 'CONTRACT.md'), readFileSync(contractPath, 'utf8'));
  writeFileSync(join(dir, 'settings.json'), JSON.stringify({
    provider: 'openai',
    model: 'gpt-6.2-sol',
    strongModel: 'gpt-6.2-astra',
    reasoningEffort: 'medium',
    timeoutMs: 2000,
    maxCalls: null,
    ...settingsOverride,
  }));
  const code = modelSource
    .replace("'./providers.mjs'", JSON.stringify(providersUrl))
    .replace('const root=path.dirname(fileURLToPath(import.meta.url));', `const root=${JSON.stringify(dir)};`);
  const modFile = join(dir, 'model.mjs');
  writeFileSync(modFile, code);
  return import(pathToFileURL(modFile).href);
}

const okOpenAI = (toolName, args) => JSON.stringify({
  status: 'completed',
  output: toolName
    ? [{ type: 'function_call', call_id: 'call_' + Math.random().toString(36).slice(2, 7), name: toolName, arguments: JSON.stringify(args) }]
    : [{ type: 'message', content: [{ text: 'ok' }] }],
  usage: { input_tokens: 10, output_tokens: 5 },
});

const okChat = (toolName, args) => JSON.stringify({
  choices: [{
    message: toolName
      ? { role: 'assistant', content: null, tool_calls: [{ id: 'call_' + Math.random().toString(36).slice(2, 7), type: 'function', function: { name: toolName, arguments: JSON.stringify(args) } }] }
      : { role: 'assistant', content: 'ok' },
    finish_reason: toolName ? 'tool_calls' : 'stop',
  }],
  usage: { prompt_tokens: 10, completion_tokens: 5 },
});

const validSkillArgs = {
  spaceVersion: 2,
  name: '霜蚀新星',
  description: '在目标处展开寒霜领域并留下易伤印记。',
  manaCost: 24,
  cooldown: 6,
  duration: 3,
  requirements: ['在目标位置造成冰系范围伤害'],
  assumptions: ['半径 2 米'],
  source: "function step(view,event,memory){if(event.type==='cast'){const t=view.target;return {ops:[{type:'burst',x:t.x,y:t.y,radius:2,damage:10,element:'ice',surfaceId:t.surfaceId}],memory};}return {ops:[],memory};}",
};

test('千问 Token Plan 与回退链 5xx/超时 60s 短冷却及全冷却兜底放行最早到期厂商', async t => {
  setEnv(t, {
    QIANWEN_TOKEN_PLAN_KEY: 'fake-plan-cool',
    DASHSCOPE_API_KEY: 'fake-dash-cool',
    ASHWOOD_FALLBACK_CHAIN: undefined,
  });
  assert.equal(TRANSIENT_COOLDOWN_MS, 60_000);
  assert.equal(fallbackOf('qianwen-plan'), null);
  assert.equal(fallbackOf('dashscope'), 'qianwen-plan');
  assert.equal(providers['qianwen-plan'].model, 'qwen3.8-max');
  process.env.ASHWOOD_FALLBACK_CHAIN = 'qianwen-plan,dashscope';

  let clock = 100_000;
  let mode = 'plan-timeout';
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const body = JSON.parse(options.body);
    const host = new URL(url).hostname;
    calls.push({ host, model: body.model });
    if (mode === 'plan-timeout' && host === 'token-plan.maas.qianwenaiapi.com') {
      throw new DOMException('request aborted due to timeout', 'TimeoutError');
    }
    if (mode === 'both-503') {
      return { ok: false, status: 503, text: async () => 'upstream busy' };
    }
    return { ok: true, status: 200, text: async () => okChat() };
  });

  // 1. 千问 Token Plan 超时触发 60s 瞬态冷却并立即回退至通义千问
  const r1 = await completeTurn({ provider: 'qianwen-plan', model: 'qwen3.8-max', messages: [], tools: [], now: () => clock });
  assert.equal(r1.provider, 'dashscope');
  assert.equal(r1.model, 'qwen3.8-max');
  assert.deepEqual(calls.map(c => c.host), ['token-plan.maas.qianwenaiapi.com', 'dashscope.aliyuncs.com']);

  // 2. 冷却窗口内再次请求千问 Token Plan，应零延迟跳过并直接命中通义千问；若通义千问此时 503 则同样冷却并抛 triedProviders=1
  calls.length = 0;
  clock += 5_000;
  const r2 = await completeTurn({ provider: 'qianwen-plan', model: 'qwen3.8-max', messages: [], tools: [], now: () => clock });
  assert.equal(r2.provider, 'dashscope');
  assert.deepEqual(calls.map(c => c.host), ['dashscope.aliyuncs.com']);

  mode = 'both-503';
  calls.length = 0;
  clock += 5_000;
  await assert.rejects(
    completeTurn({ provider: 'dashscope', model: 'qwen3.8-max', messages: [], tools: [], now: () => clock }),
    err => err.status === 503 && err.triedProviders === 1
  );
  // 两家各自在 100s+60s=160s 与 110s+60s=170s 到期；全部处于冷却时放行最早到期的千问 Token Plan
  mode = 'all-recover';
  calls.length = 0;
  clock += 1_000;
  const rescue = await completeTurn({ provider: 'qianwen-plan', model: 'qwen3.8-max', messages: [], tools: [], now: () => clock });
  assert.equal(rescue.provider, 'qianwen-plan');
  assert.deepEqual(calls.map(c => c.host), ['token-plan.maas.qianwenaiapi.com']);
});

test('多厂商全链失败不重复外层 3x 重试，且任务记住已成功的 fallback provider', async t => {
  const dir = tempDir(t);
  const model = await setupIsolatedModel(dir);
  setEnv(t, {
    ASHWOOD_USAGE_DIR: join(dir, 'data'),
    OPENAI_API_KEY: 'fake-openai-mem',
    QIANWEN_TOKEN_PLAN_KEY: 'fake-plan-mem',
    ASHWOOD_FALLBACK_CHAIN: 'openai,qianwen-plan',
  });

  const hits = [];
  let failAll = true;
  t.mock.method(globalThis, 'fetch', async url => {
    const host = new URL(url).hostname;
    hits.push(host);
    if (failAll) return { ok: false, status: 503, text: async () => 'service unavailable' };
    if (host === 'api.openai.com') return { ok: false, status: 502, text: async () => 'bad gateway' };
    const step = hits.filter(h => h === 'token-plan.maas.qianwenaiapi.com').length;
    return {
      ok: true,
      status: 200,
      text: async () => step === 1
        ? okChat('write_module', validSkillArgs)
        : okChat('submit_module', { summary: '冰爆法术已验证通过并交付。' }),
    };
  });

  // 1. 两厂商都在同一轮 503 失败：triedProviders=2，agentTurn 不再额外放大 3 倍
  await assert.rejects(
    model.agentTurn({ messages: [{ role: 'user', content: 'test' }], tools: [], folder: join(dir, 'fail-fast'), retryBaseMs: 1 }),
    err => err.status === 503
  );
  assert.deepEqual(hits, ['api.openai.com', 'token-plan.maas.qianwenaiapi.com']);

  // 2. 清理冷却后，第 0 轮 OpenAI 502 回退到千问并写模块；第 1 轮必须直接记忆千问提交，不再重撞 OpenAI
  resetKeyCooldowns();
  hits.length = 0;
  failAll = false;
  const result = await runCodingAgent({
    request: '记忆回退测试冰霜范围伤害',
    tier: 2,
    runtimeRoot: dir,
    outputRoot: join(dir, 'gen'),
    maxTurns: 4,
    turn: model.agentTurn,
  });
  assert.ok(result.candidate);
  assert.deepEqual(hits, ['api.openai.com', 'token-plan.maas.qianwenaiapi.com', 'token-plan.maas.qianwenaiapi.com']);
});

test('连续只调 read_runtime 触发提示、源码拒读与不退轮切厂商', async t => {
  const dir = tempDir(t);
  writeFileSync(join(dir, 'CONTRACT.md'), 'test contract\n');
  writeFileSync(join(dir, 'world.mjs'), 'export function sample(){ return 1; }\n');
  setEnv(t, {
    OPENAI_API_KEY: 'fake-openai-ro',
    QIANWEN_TOKEN_PLAN_KEY: 'fake-plan-ro',
    ASHWOOD_FALLBACK_CHAIN: 'openai,qianwen-plan',
  });

  const seenProviders = [], toolResults = [];
  let roundCounter = 0;
  const res = await runCodingAgent({
    request: '只读护栏测试',
    tier: 2,
    runtimeRoot: dir,
    outputRoot: join(dir, 'gen-ro'),
    maxTurns: 6,
    turn: async input => {
      seenProviders.push(input.options?.provider ?? 'default');
      const r = roundCounter++;
      if (r < 4) {
        return {
          id: 'c-' + r,
          provider: input.options?.provider || 'openai',
          message: { role: 'assistant', content: null, tool_calls: [{ id: 'tc-' + r, type: 'function', function: { name: 'read_runtime', arguments: JSON.stringify({ file: 'world.mjs', startLine: 1, lineCount: 10 }) } }] },
        };
      }
      const toolMsgs = input.messages.filter(m => m.role === 'tool').map(m => JSON.parse(m.content));
      toolResults.splice(0, toolResults.length, ...toolMsgs);
      if (r === 4) {
        return {
          id: 'c-4',
          provider: input.options?.provider || 'qianwen-plan',
          message: { role: 'assistant', content: null, tool_calls: [{ id: 'tc-4', type: 'function', function: { name: 'write_module', arguments: JSON.stringify(validSkillArgs) } }] },
        };
      }
      return {
        id: 'c-5',
        provider: input.options?.provider || 'qianwen-plan',
        message: { role: 'assistant', content: null, tool_calls: [{ id: 'tc-5', type: 'function', function: { name: 'submit_module', arguments: JSON.stringify({ summary: '触发护栏后已正常完成。' }) } }] },
      };
    },
  });
  assert.ok(res.candidate);
  assert.equal(roundCounter, 6); // 确认未倒退 localRound
  assert.equal(toolResults[2].notice?.includes('write_module'), true);
  assert.equal(toolResults[3].skipped, true);
  assert.equal(seenProviders[3], 'qianwen-plan');
  assert.equal(seenProviders[4], 'qianwen-plan');
  assert.ok(res.trace.some(entry => entry.type === 'provider-fallback' && entry.reason === 'read-only-loop' && entry.from === 'openai' && entry.to === 'qianwen-plan'));
});

test('续作遇到 revision===0 且脏历史过长时自动清洗模型消息并成功提交', async t => {
  const dir = tempDir(t);
  writeFileSync(join(dir, 'CONTRACT.md'), 'test contract\n');
  const outputRoot = join(dir, 'gen-resume');
  let generationId;

  await assert.rejects(
    runCodingAgent({
      request: '干净续作冰爆术',
      jobId: 'dirty-resume-job',
      tier: 2,
      runtimeRoot: dir,
      outputRoot,
      maxTurns: 4,
      turn: async ({ turnIndex }) => ({
        id: 'dirty-' + turnIndex,
        message: { role: 'assistant', content: null, tool_calls: [{ id: 'dr-' + turnIndex, type: 'function', function: { name: 'read_runtime', arguments: JSON.stringify({ file: 'CONTRACT.md', startLine: 1, lineCount: 1 }) } }] },
      }),
    }),
    err => { generationId = err.generationId; return /开发上限/.test(err.message); }
  );

  const stateBefore = JSON.parse(readFileSync(join(outputRoot, generationId, 'agent-state.json'), 'utf8'));
  assert.equal(stateBefore.revision, 0);
  assert.ok(stateBefore.messages.length > 6);

  let firstResumeMessages = null;
  const result = await runCodingAgent({
    request: '干净续作冰爆术',
    jobId: 'dirty-resume-job',
    tier: 2,
    runtimeRoot: dir,
    outputRoot,
    resumeGenerationId: generationId,
    maxTurns: 3,
    turn: async ({ messages, turnIndex }) => {
      if (!firstResumeMessages) {
        firstResumeMessages = structuredClone(messages);
        return { id: 'ok-w', message: { role: 'assistant', content: null, tool_calls: [{ id: 'w-1', type: 'function', function: { name: 'write_module', arguments: JSON.stringify(validSkillArgs) } }] } };
      }
      return { id: 'ok-s', message: { role: 'assistant', content: null, tool_calls: [{ id: 's-' + turnIndex, type: 'function', function: { name: 'submit_module', arguments: JSON.stringify({ summary: '清洗脏历史后顺利提交。' }) } }] } };
    },
  });

  assert.ok(result.candidate);
  assert.equal(firstResumeMessages.length, 3);
  assert.equal(firstResumeMessages[0].role, 'system');
  assert.equal(firstResumeMessages[1].role, 'user');
  assert.equal(firstResumeMessages[2].role, 'user');
  assert.ok(result.trace.some(entry => entry.type === 'resume-history-reset'));
  assert.ok(result.attempts.length >= 6);
});

test('CONTRACT.md 含完整七系元素机制且无中文前缀示范污染', () => {
  const contract = readFileSync(contractPath, 'utf8');
  assert.equal(contract.includes('"中文：实际效果'), false);
  assert.equal(contract.includes('name:"星火涌流"'), true);
  assert.match(contract, /shadow.*x1\.25|shadow.*vulnerability/i);
  assert.match(contract, /ice.*chills.*freezes/i);
  assert.match(contract, /statusDamageByTarget/);
});
