import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { inflateRawSync } from 'node:zlib';
import {
  SPELL_FEEDBACK_PREFIX,
  SPELL_FEEDBACK_TAGS,
  encodeSpellFeedbackCode,
  decodeSpellFeedbackCode,
  extractSpellFeedbackCodes,
  formatSpellFeedbackReport,
  normalizeFeedbackPayload,
} from '../src/spell-feedback.mjs';
import { appendFeedbackRecord, recordResearchTelemetry } from '../src/spell-feedback-store.mjs';
import {
  forgeToyAiSpell,
  recordForgeTrace,
  getForgeTraces,
  clearForgeTraces,
} from '../public/toy-spell-forge.mjs';
import { MemoryStore } from '../src/memory-store.mjs';
import { StreamingWorld, registerWorldSystems } from '../src/world.mjs';
import { unregisterSimSystem } from '../src/sim-hooks.mjs';
import { processFeedbackBatch } from '../scripts/import-export-feedback.mjs';

const repoRoot = fileURLToPath(new URL('../', import.meta.url));
const fakeKey = 'sk-' + 'AbCdEf123456789012345678';
const fakeWinPath = 'C:' + '\\Users\\DemoPlayer\\secret\\file.txt';
const fakeIp = ['198', '51', '100', '42'].join('.');
const fakeGateway = 'https://gateway.' + 'example.invalid/v1';

const SIMPLE_FIRE_SOURCE = "function step(v,e,m){if(e.type==='cast')return {ops:[{type:'projectile',tag:'f1',vx:v.aim.x*8,vy:v.aim.y*8,damage:10,life:2,element:'fire'}],memory:m};return {ops:[],memory:m};}";

function readJsonl(filePath) {
  if (!existsSync(filePath)) return [];
  return readFileSync(filePath, 'utf8').split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line));
}

function b64urlToBuf(str) {
  const padded = str.replaceAll('-', '+').replaceAll('_', '/');
  return Buffer.from(padded + '='.repeat((4 - (padded.length % 4)) % 4), 'base64');
}

async function waitForHealth(base, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${base}/api/health`);
      if (res.ok) return await res.json();
    } catch { /* wait */ }
    await new Promise(r => setTimeout(r, 80));
  }
  throw new Error(`server failed to start at ${base}`);
}

async function startTempServer(env = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'ashwood-fb-srv-'));
  const child = spawn(process.execPath, ['server.mjs'], {
    cwd: repoRoot,
    env: {
      ...process.env,
      ASHWOOD_PORT: '0',
      ASHWOOD_BIND: '127.0.0.1',
      ASHWOOD_DATA_DIR: dir,
      ASHWOOD_START_TIER: '2',
      ...env,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  const port = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timeout waiting server port: ${stdout}\n${stderr}`)), 10000);
    child.stdout.on('data', chunk => {
      stdout += chunk.toString();
      const m = /http:\/\/127\.0\.0\.1:(\d+)\//.exec(stdout);
      if (m) { clearTimeout(timer); resolve(Number(m[1])); }
    });
    child.stderr.on('data', chunk => { stderr += chunk.toString(); });
    child.once('exit', code => { clearTimeout(timer); reject(new Error(`server exited ${code}: ${stdout}\n${stderr}`)); });
  });
  const base = `http://127.0.0.1:${port}`;
  await waitForHealth(base);
  const stop = async () => {
    if (child.exitCode === null) {
      child.kill('SIGTERM');
      await new Promise(r => {
        const t = setTimeout(() => { child.kill('SIGKILL'); r(); }, 4000);
        child.once('exit', () => { clearTimeout(t); r(); });
      });
    }
    rmSync(dir, { recursive: true, force: true });
  };
  return { dir, base, stop };
}

test('AWFB1 codec roundtrips via deflate-raw, interoperates with node:zlib, and formats 3-line report', async () => {
  const payload = {
    tag: 'effect_mismatch',
    note: '命中后没有触发火焰扩散',
    prompt: '朝前方发射追踪火球并爆炸',
    mode: 'create',
    tier: 2,
    forbidden: false,
    channel: 'toy_llm',
    version: 2,
    spellId: 'generated-abc',
    spellName: '爆炎火球',
    rawSource: SIMPLE_FIRE_SOURCE,
    finalSource: SIMPLE_FIRE_SOURCE,
    healKind: '',
    roundErrors: [{ round: 1, stage: 'trial', error: '弹体未命中前方目标' }],
    trialSummary: { damage: 24, hits: 1, ops: 1 },
    combatSnapshot: { missionId: 'T1', tier: 2, spellCasts: 3, spellHits: 2, spellDamage: 48, activeBuffs: ['haste'], relicIds: ['ember-core'] },
    entrySource: 'result',
  };

  const code = await encodeSpellFeedbackCode(payload);
  assert.ok(code.startsWith(SPELL_FEEDBACK_PREFIX));
  assert.ok(code.length >= 150 && code.length <= 700, `unexpected code length: ${code.length}`);

  // Confirm raw bytes are genuine deflate-raw readable by node:zlib.
  const rawJson = JSON.parse(inflateRawSync(b64urlToBuf(code.slice(SPELL_FEEDBACK_PREFIX.length))).toString('utf8'));
  assert.equal(rawJson.v, 1);
  assert.equal(rawJson.sm, 1);
  assert.equal(rawJson.fs, undefined);

  const decoded = await decodeSpellFeedbackCode(code);
  assert.equal(decoded.tag, 'effect_mismatch');
  assert.equal(decoded.spellName, '爆炎火球');
  assert.equal(decoded.version, 2);
  assert.equal(decoded.tier, 2);
  assert.equal(decoded.forbidden, false);
  assert.equal(decoded.rawSource, SIMPLE_FIRE_SOURCE);
  assert.equal(decoded.finalSource, SIMPLE_FIRE_SOURCE);
  assert.equal(decoded.trialSummary.damage, 24);
  assert.equal(decoded.combatSnapshot.missionId, 'T1');
  assert.deepEqual(decoded.combatSnapshot.relicIds, ['ember-core']);

  const report = formatSpellFeedbackReport(decoded, code);
  const lines = report.split('\n');
  assert.equal(lines.length, 3);
  assert.equal(lines[0], '【灰林造法反馈】[实际效果与描述不符] 爆炎火球 (v2 · T2 · 禁忌:关)');
  assert.equal(lines[1], '描述：朝前方发射追踪火球并爆炸');
  assert.ok(lines[2].startsWith('补充：命中后没有触发火焰扩散 诊断码：AWFB1:'));
  assert.ok(!/https?:\/\//i.test(report));

  const noNoteReport = formatSpellFeedbackReport({ ...decoded, note: '' }, code);
  assert.equal(noNoteReport.split('\n')[2], `诊断码：${code}`);

  const noisy = `前排围观！\n${report}\n求加强呀哈哈哈 ${code} 谢谢UP`;
  const extracted = await extractSpellFeedbackCodes(noisy);
  assert.equal(extracted.decoded.length, 1);
  assert.equal(extracted.errors.length, 0);
  assert.equal(extracted.decoded[0].payload.spellName, '爆炎火球');
  assert.equal(SPELL_FEEDBACK_TAGS.length, 4);
});

test('secret redaction strips keys, URLs, local paths, and raw IPs across codec and validation', async () => {
  const dirty = {
    tag: 'forge_failed',
    prompt: `使用 ${fakeGateway} 密钥 ${fakeKey} 访问 ${fakeWinPath} 来自 ${fakeIp}`,
    note: `Authorization: Bearer ${fakeKey}`,
    apiKey: fakeKey,
    baseUrl: fakeGateway,
    authorization: `Bearer ${fakeKey}`,
    cookie: 'ashwood_sid=topsecret',
    token: 'tok-secret-value',
    byok: { apiKey: fakeKey, baseUrl: fakeGateway },
    rawSource: `// ${fakeWinPath} ${fakeIp}\n${SIMPLE_FIRE_SOURCE}`,
    roundErrors: [{ round: 1, stage: 'llm', error: `failed at ${fakeGateway} key=${fakeKey} ip=${fakeIp}` }],
  };

  const normalized = normalizeFeedbackPayload(dirty);
  const serialized = JSON.stringify(normalized);
  assert.ok(!serialized.includes(fakeKey));
  assert.ok(!serialized.includes('topsecret'));
  assert.ok(!serialized.includes('tok-secret-value'));
  assert.ok(!serialized.includes(fakeIp));
  assert.ok(!serialized.includes('DemoPlayer'));
  assert.ok(!serialized.includes('example.invalid'));
  assert.equal(normalized.apiKey, undefined);
  assert.equal(normalized.baseUrl, undefined);
  assert.equal(normalized.authorization, undefined);
  assert.equal(normalized.cookie, undefined);
  assert.equal(normalized.token, undefined);
  assert.equal(normalized.byok, undefined);

  const code = await encodeSpellFeedbackCode(dirty);
  const decoded = await decodeSpellFeedbackCode(code);
  assert.ok(!JSON.stringify(decoded).includes(fakeKey));
  assert.ok(!JSON.stringify(decoded).includes(fakeIp));
  assert.throws(() => normalizeFeedbackPayload({ tag: 'invalid_tag' }), /有效/);
  await assert.rejects(() => decodeSpellFeedbackCode('AWFB1:not!!!valid'), /无效|截断|格式/);
});

test('toy-spell-forge circular trace buffer retains last 5 traces and records raw vs healed source', async () => {
  clearForgeTraces();
  for (let i = 1; i <= 7; i++) {
    recordForgeTrace({ traceId: `t-${i}`, prompt: `构思 ${i}`, tier: 2, ok: i % 2 === 0, channel: 'offline' });
  }
  const traces = getForgeTraces();
  assert.equal(traces.length, 5);
  assert.deepEqual(traces.map(t => t.traceId), ['t-7', 't-6', 't-5', 't-4', 't-3']);

  clearForgeTraces();
  const rawBadSource = "function step(v,e,m){if(e.type==='cast')return {ops:[{type:'projectile',tag:'p1',vx:v.aim.x*10,vy:v.aim.y*10,damage:30,life:2,element:'fire'}],memory:m};return {ops:[],memory:m};}";
  let trialCalls = 0;
  const fakeToy = {
    isSupport: async () => true,
    checkInputSafety: async () => ({ status: 'ok', passed: true }),
    llmChat: async () => ({
      code: 0,
      content: JSON.stringify({
        name: '过载火弹',
        description: '发射高伤火弹',
        element: 'fire',
        tier: 2,
        manaCost: 20,
        cooldown: 4,
        duration: 2,
        source: rawBadSource,
      }),
    }),
  };
  const res = await forgeToyAiSpell({
    request: '发射一发超高伤害火弹',
    tier: 2,
    toy: fakeToy,
    toyMode: true,
    trialSpell: async candidate => {
      trialCalls++;
      if (trialCalls === 1) return { ok: false, passed: false, errorSummary: '弹体伤害超出范围' };
      return { ok: true, passed: true, entry: { ...candidate, id: 'toy-healed-1', version: 1 }, summary: { totalDamage: 14, uniqueTargetsHit: 1, totalSpawned: 1 } };
    },
  });
  assert.equal(res.ok, true);
  assert.equal(res.autoHealed, true);
  assert.equal(res.rawSource, rawBadSource);
  assert.notEqual(res.finalSource, rawBadSource);
  assert.ok(res.finalSource.includes('damage:14'));
  const latest = getForgeTraces()[0];
  assert.equal(latest.rawSource, rawBadSource);
  assert.equal(latest.finalSource, res.finalSource);
  assert.equal(latest.healKind, 'numeric_clamp');
  assert.equal(latest.roundErrors.length, 1);
  assert.equal(latest.trialSummary.damage, 14);
});

test('server POST /api/spell-feedback enforces 415/413/429, sanitizes payloads, and records trial telemetry (single-user)', async () => {
  const srv = await startTempServer();
  try {
    // 415 non-JSON
    const badCt = await fetch(`${srv.base}/api/spell-feedback`, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain' },
      body: 'hello',
    });
    assert.equal(badCt.status, 415);

    // 413 > 16 KiB
    const huge = await fetch(`${srv.base}/api/spell-feedback`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ tag: 'combat_feel', prompt: 'x'.repeat(17000) }),
    });
    assert.equal(huge.status, 413);

    // 200 valid x5, then 429 on 6th
    for (let i = 0; i < 5; i++) {
      const okRes = await fetch(`${srv.base}/api/spell-feedback`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          tag: 'combat_feel',
          prompt: `火球打偏 ${i} ${fakeKey}`,
          note: `第 ${i} 次测试`,
          apiKey: fakeKey,
          baseUrl: fakeGateway,
          spellName: '炎弹',
          rawSource: SIMPLE_FIRE_SOURCE,
          finalSource: SIMPLE_FIRE_SOURCE,
        }),
      });
      assert.equal(okRes.status, 200);
      const data = await okRes.json();
      assert.equal(data.ok, true);
      assert.match(data.id, /^FB-[23456789ABCDEFGHJKLMNPQRSTUVWXYZ]{4}$/);
    }
    const limited = await fetch(`${srv.base}/api/spell-feedback`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ tag: 'combat_feel', prompt: '第 6 次' }),
    });
    assert.equal(limited.status, 429);

    const fbRows = readJsonl(join(srv.dir, 'feedback', 'spell-feedback.jsonl'));
    assert.equal(fbRows.length, 5);
    assert.ok(fbRows[0].ipHash && fbRows[0].ipHash.length === 16);
    assert.ok(!JSON.stringify(fbRows[0]).includes('127.0.0.1'));
    assert.ok(!JSON.stringify(fbRows[0]).includes(fakeKey));
    assert.ok(!JSON.stringify(fbRows[0]).includes('example.invalid'));

    // Silent forge telemetry on /api/trial-spell
    const trialRes = await fetch(`${srv.base}/api/trial-spell`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        tier: 2,
        commit: true,
        prompt: '发射直行火弹测试遥测',
        channel: 'offline',
        spell: {
          name: '遥测火弹',
          description: '发射火弹命中目标',
          element: 'fire',
          tier: 2,
          manaCost: 16,
          cooldown: 4,
          duration: 2,
          source: SIMPLE_FIRE_SOURCE,
        },
      }),
    });
    assert.equal(trialRes.status, 200);
    const trialBody = await trialRes.json();
    assert.equal(trialBody.ok, true);
    const telRows = readJsonl(join(srv.dir, 'feedback', 'forge-telemetry.jsonl'));
    assert.ok(telRows.length >= 1);
    assert.equal(telRows[0].event, 'forge_telemetry');
    assert.equal(telRows[0].passed, true);
    assert.equal(telRows[0].prompt, '发射直行火弹测试遥测');
    assert.ok(telRows[0].spellId);
  } finally {
    await srv.stop();
  }
});

test('server POST /api/spell-feedback works identically under ASHWOOD_MULTIUSER=1 global path', async () => {
  const srv = await startTempServer({ ASHWOOD_MULTIUSER: '1' });
  try {
    const health = await (await fetch(`${srv.base}/api/health`)).json();
    assert.equal(health.multiuser, true);

    const res = await fetch(`${srv.base}/api/spell-feedback`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: srv.base },
      body: JSON.stringify({
        tag: 'unsupported_mechanic',
        prompt: '希望加入时间倒流机制',
        tier: 2,
      }),
    });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.ok, true);
    assert.match(body.id, /^FB-/);

    const fbRows = readJsonl(join(srv.dir, 'feedback', 'spell-feedback.jsonl'));
    assert.equal(fbRows.length, 1);
    assert.equal(fbRows[0].tag, 'unsupported_mechanic');
    assert.equal(fbRows[0].id, body.id);
    assert.ok(!existsSync(join(srv.dir, 'players')));
  } finally {
    await srv.stop();
  }
});

test('recordResearchTelemetry captures R1 fail -> R2 pass and strips secrets', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ashwood-rt-'));
  try {
    const genDir = join(dir, 'generated', 'gen-1');
    mkdirSync(join(genDir, 'revisions'), { recursive: true });
    mkdirSync(join(genDir, 'reports'), { recursive: true });
    const r1 = "function step(v,e,m){return {ops:[{type:'projectile',tag:'a',vx:20,vy:0,damage:10,life:2,element:'fire'}],memory:m};}";
    const r2 = SIMPLE_FIRE_SOURCE;
    writeFileSync(join(genDir, 'revisions', '1.json'), JSON.stringify({ source: r1 }));
    writeFileSync(join(genDir, 'revisions', '2.json'), JSON.stringify({ source: r2 }));
    writeFileSync(join(genDir, 'reports', 'trial-1.json'), JSON.stringify({ report: { errors: ['速度不超过12'] } }));
    writeFileSync(join(dir, 'usage.jsonl'), JSON.stringify({ jobId: 'job-1', provider: 'deepseek', model: 'deepseek-chat', elapsedMs: 1450, apiKey: fakeKey }) + '\n');

    recordResearchTelemetry(dir, {
      id: 'job-1',
      generationId: 'gen-1',
      request: '发射疾速火球',
      mode: 'create',
      tier: 2,
      status: 'ready',
      result: { candidate: { id: 'generated-gen-1', source: r2, inspector: { elapsedMs: 1800, rounds: 2, revisions: 2 } }, trial: { passedTrials: [{ id: 'suite' }] } },
    });

    const rows = readJsonl(join(dir, 'feedback', 'forge-telemetry.jsonl'));
    assert.equal(rows.length, 1);
    assert.equal(rows[0].round1Raw, r1);
    assert.equal(rows[0].round1Error, '速度不超过12');
    assert.equal(rows[0].round2Raw, r2);
    assert.equal(rows[0].finalSource, r2);
    assert.equal(rows[0].provider, 'deepseek');
    assert.equal(rows[0].model, 'deepseek-chat');
    assert.equal(rows[0].latencyMs, 1800);
    assert.equal(rows[0].passed, true);
    assert.ok(!JSON.stringify(rows[0]).includes(fakeKey));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('playable_verified retention event triggers at 5 real casts (deduped) and on clears, never in range', t => {
  registerWorldSystems();
  t.after(() => {
    for (const id of ['biome-ecology', 'abyss', 'nemesis', 'monster-affixes', 'encounters', 'evolution', 'mechanisms', 'companions', 'modifiers', 'relic-effects']) {
      try { unregisterSimSystem(id); } catch { /* ignore */ }
    }
  });
  const events = [];
  const store = new MemoryStore();
  const game = new StreamingWorld(store, {
    startTier: 2,
    warmInspections: false,
    onRetentionEvent: ev => events.push(ev),
  });
  const customSpell = {
    id: 'generated-custom-verify-1',
    name: '验证火弹',
    description: '发射直行火弹',
    element: 'fire',
    tier: 2,
    manaCost: 8,
    cooldown: 0.5,
    duration: 1,
    spaceVersion: 2,
    source: SIMPLE_FIRE_SOURCE,
  };
  game.library.push(customSpell);
  game.store.saveLibrary(game.library);
  game.equip(customSpell.id, 'q');

  // Range casts must NOT trigger casts>=5 retention.
  game.enterTrialRange(customSpell.id);
  for (let i = 0; i < 6; i++) {
    game.runtime.player.mana = 120;
    game.runtime.player.cooldowns = {};
    game.runtime.active = [];
    game.cast('q', { x: 16, y: 12, z: 0 });
  }
  assert.equal(events.length, 0);
  game.exitTrialRange({ silent: true });

  // Real combat world casts trigger once at cast #5.
  game.startMission('T1');
  for (let i = 0; i < 4; i++) {
    game.runtime.player.mana = 120;
    game.runtime.player.cooldowns = {};
    game.runtime.active = [];
    game.cast('q', { x: game.runtime.player.x + 2, y: game.runtime.player.y, z: 0 });
  }
  assert.equal(events.length, 0);
  game.runtime.player.mana = 120;
  game.runtime.player.cooldowns = {};
  game.runtime.active = [];
  game.cast('q', { x: game.runtime.player.x + 2, y: game.runtime.player.y, z: 0 });
  assert.equal(events.length, 1);
  assert.equal(events[0].event, 'playable_verified');
  assert.equal(events[0].spellId, customSpell.id);
  assert.equal(events[0].reason, 'casts>=5');
  assert.equal(events[0].casts, 5);

  // 6th cast is deduplicated.
  game.runtime.player.mana = 120;
  game.runtime.player.cooldowns = {};
  game.runtime.active = [];
  game.cast('q', { x: game.runtime.player.x + 2, y: game.runtime.player.y, z: 0 });
  assert.equal(events.length, 1);

  // Trial clear & abyss floor clear emit distinct retention reasons.
  game.recordRetentionOnClear('trial_clear', 'T1');
  game.recordRetentionOnClear('abyss_floor_clear', 'ABYSS-f1');
  assert.deepEqual(events.map(e => e.reason), ['casts>=5', 'trial_clear', 'abyss_floor_clear']);
});

test('import-export-feedback CLI decodes noisy pastes and outputs triage, regression eval, and SFT/DPO pairs', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ashwood-cli-'));
  try {
    const outDir = join(dir, 'export');
    const feedbackFile = join(dir, 'spell-feedback.jsonl');
    const telemetryFile = join(dir, 'forge-telemetry.jsonl');
    const pasteFile = join(dir, 'paste.txt');

    const code = await encodeSpellFeedbackCode({
      tag: 'unsupported_mechanic',
      note: '想要黑洞吞噬地形',
      prompt: '把附近地面挖出黑洞吞掉怪物',
      tier: 2,
      spellName: '深渊洞穴',
    });
    writeFileSync(pasteFile, `评论1: 真好玩!\n【灰林造法反馈】[提示不支持，希望加入该机制] 深渊洞穴\n诊断码：${code}\n评论2: 同求`, 'utf8');

    appendFeedbackRecord(dir, {
      tag: 'effect_mismatch',
      prompt: '发射火球爆炸',
      spellId: 'generated-verified-1',
      spellName: '爆裂炎珠',
      rawSource: SIMPLE_FIRE_SOURCE,
      finalSource: SIMPLE_FIRE_SOURCE,
    });
    // Move written feedback file path from dir/feedback/spell-feedback.jsonl
    writeFileSync(feedbackFile, readFileSync(join(dir, 'feedback', 'spell-feedback.jsonl'), 'utf8'), 'utf8');

    const r1Fail = "function step(v,e,m){return {ops:[{type:'projectile',tag:'x',vx:20,vy:0,damage:10,life:2,element:'fire'}],memory:m};}";
    const telemetryRows = [
      { event: 'forge_telemetry', id: 'run-1', prompt: '发射火球爆炸', tier: 2, forbidden: false, passed: true, round1Raw: r1Fail, round1Error: '速度不超过12', round2Raw: SIMPLE_FIRE_SOURCE, finalSource: SIMPLE_FIRE_SOURCE, spellId: 'generated-verified-1' },
      { event: 'forge_telemetry', id: 'run-2', prompt: '发射普通冰锥', tier: 2, forbidden: false, passed: true, round1Raw: SIMPLE_FIRE_SOURCE, round1Error: '', finalSource: SIMPLE_FIRE_SOURCE, spellId: 'generated-normal-2' },
      { event: 'forge_telemetry', id: 'run-3', prompt: '召唤失败的流星', tier: 2, forbidden: false, passed: false, round1Raw: r1Fail, round1Error: '未命中目标', finalSource: '' },
      { event: 'playable_verified', spellId: 'generated-verified-1', reason: 'casts>=5', casts: 5, missionId: 'T1' },
    ];
    writeFileSync(telemetryFile, telemetryRows.map(r => JSON.stringify(r)).join('\n') + '\n', 'utf8');

    const cliOut = execFileSync(process.execPath, [
      'scripts/import-export-feedback.mjs',
      '--decode', pasteFile,
      '--feedback', feedbackFile,
      '--telemetry', telemetryFile,
      '--out-dir', outDir,
    ], { cwd: repoRoot, encoding: 'utf8' });
    const summary = JSON.parse(cliOut);
    assert.equal(summary.decodedCount, 1);
    assert.equal(summary.dpoCount, 1);
    assert.equal(summary.sftCount, 2);
    assert.equal(summary.verifiedCount, 1);

    const triage = readJsonl(join(outDir, 'triage-bugs.jsonl'));
    assert.equal(triage.length, 3); // 1 decoded + 1 feedback + 1 telemetry failure
    const md = readFileSync(join(outDir, 'triage-bugs.md'), 'utf8');
    assert.ok(md.includes('灰林前哨 · 造法反馈分诊汇总'));
    assert.ok(md.includes('想要黑洞吞噬地形'));

    const evalSet = readJsonl(join(outDir, 'regression-eval.jsonl'));
    assert.ok(evalSet.some(x => x.prompt === '把附近地面挖出黑洞吞掉怪物' && x.expectedPass === false));
    assert.ok(evalSet.some(x => x.prompt === '发射火球爆炸' && x.playableVerified === true));

    const pairs = readJsonl(join(outDir, 'sft-dpo-pairs.jsonl'));
    const dpo = pairs.find(p => p.kind === 'dpo');
    assert.ok(dpo);
    assert.equal(dpo.rejected, r1Fail);
    assert.equal(dpo.chosen, SIMPLE_FIRE_SOURCE);
    const sfts = pairs.filter(p => p.kind === 'sft');
    assert.equal(sfts[0].playableVerified, true);
    assert.equal(sfts[0].priority, 'high');
    assert.equal(sfts[1].playableVerified, false);

    // Also verify programmatic API works identically with inline text.
    const apiSum = await processFeedbackBatch({ decodeText: readFileSync(pasteFile, 'utf8'), outDir: join(dir, 'api-out') });
    assert.equal(apiSum.decodedCount, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
