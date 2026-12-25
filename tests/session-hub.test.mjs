import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { mkdtempSync, existsSync, mkdirSync, readFileSync, writeFileSync, readdirSync, appendFileSync, utimesSync, rmSync, openSync, closeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as pause } from 'node:timers/promises';
import { SessionHub, IpRateLimiter, sessionKey } from '../src/session-hub.mjs';
import { JobScheduler, JobLedger, GlobalDailyBudget, DAILY_BUDGET_MESSAGE, parseFreeAiQuota, reserveQuota, verifyVipCode, digest } from '../src/job-ledger.mjs';
import { Research } from '../src/research.mjs';
import { normalizeAbility } from '../ability.mjs';
import { trialAbility, runAbilitySuite } from '../trial.mjs';
import { makeWorld, equip, cast, stepWorld } from '../world.mjs';
import { createConnection } from '../public/connection.mjs';
import { providers } from '../providers.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const seeds = JSON.parse(readFileSync(new URL('../fixtures/seed-spells.json', import.meta.url), 'utf8'));
const idle = () => new Promise(resolve => setImmediate(resolve));
function temporary(t) {
  const directory = mkdtempSync(join(tmpdir(), 'ashwood-session-test-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}
function fixture(t, options = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'ashwood-hub-test-'));
  const hub = new SessionHub({ directory, budget: new GlobalDailyBudget({ usageFile: join(directory, 'usage.jsonl') }), ...options });
  t.after(async () => { try { await hub.shutdown(); } finally { rmSync(directory, { recursive: true, force: true }); } });
  return { hub, directory };
}
async function waitFor(predicate, detail) {
  const until = Date.now() + 10000;
  while (Date.now() < until) { if (await predicate()) return; await pause(10); }
  throw new Error(detail);
}

test('lazy visitors allocate no player files; concurrent case variants open one SQLite and retain an edited library', async t => {
  const { hub, directory } = fixture(t);
  const visitor = await hub.identify();
  assert.equal(Buffer.from(visitor.sessionCode, 'base64url').length, 16);
  assert.equal(visitor.handle.ephemeral, true);
  assert.equal(visitor.handle.game.snapshot().location, 'camp');
  assert.equal(existsSync(join(directory, 'players')), false);
  const code = 'My-Custom-Room-123';
  const opened = await Promise.all(Array.from({ length: 12 }, (_, i) => hub.open(i % 2 ? code.toUpperCase() : code, { write: true })));
  assert.ok(opened.every(h => h === opened[0]));
  const h = opened[0];
  assert.equal(h.key, sessionKey(code.toLowerCase()));
  assert.equal(h.ephemeral, false);
  assert.equal(h.game.library.length, 6);
  assert.equal(h.store.db.prepare('PRAGMA journal_mode').get().journal_mode, 'wal');
  assert.equal(h.store.db.prepare('PRAGMA synchronous').get().synchronous, 2);
  assert.equal(readdirSync(join(directory, 'players')).length, 1);
  hub.withSession(h.key, h => h.game.deleteSkill('seed-ice'));
  assert.equal(hub.evict(h.key), true);
  assert.equal(h.store.db.isOpen, false);
  assert.ok(!existsSync(join(h.dir, 'worlds.sqlite-wal')) || readFileSync(join(h.dir, 'worlds.sqlite-wal')).length === 0);
  const reopened = await hub.open(code);
  assert.equal(reopened.game.library.some(s => s.id === 'seed-ice'), false);
});

test('all six seed spells normalize and pass real layered execution/restoration suites with observable effects', () => {
  assert.equal(seeds.length, 6);
  assert.equal(new Set(seeds.map(s => s.id)).size, 6);
  for (const s of seeds) {
    assert.equal(s.spaceVersion, 2); assert.equal(s.tier, 2);
    assert.ok(s.requirements.length && s.assumptions.length);
    assert.equal(normalizeAbility(s, 2).spaceVersion, 2);
    const suite = runAbilitySuite(s, 2);
    assert.equal(suite.passed, true, `${s.name}: ${JSON.stringify(suite.errors)}`);
  }
  const fire = trialAbility(seeds[0], 2);
  assert.equal(fire.passed, true, JSON.stringify(fire.errors));
  assert.equal(fire.metrics.totalSpawned, 1); assert.equal(fire.metrics.burstCount, 1); assert.ok(fire.metrics.totalDamage > 0);
  const wind = trialAbility(seeds[1], 2);
  assert.equal(wind.passed, true); assert.ok(wind.metrics.totalDamage > 0);
  const beam = trialAbility(seeds[2], 2, { enemies: [{ id: 'a', x: 13, y: 12 }, { id: 'b', x: 16, y: 12 }], target: { x: 16, y: 12 } });
  assert.equal(beam.passed, true); assert.equal(beam.metrics.uniqueTargetsHit, 2);
  const ice = trialAbility(seeds[3], 2);
  assert.equal(ice.passed, true); assert.ok(ice.events.some(e => e.type === 'status-expired' && e.reason === 'consumed'));
  const w = makeWorld(); w.paused = false; w.started = true; w.grid.walls = []; w.enemies = []; w.props = []; w.player.tier = 2;
  equip(w, seeds[4], 'q'); cast(w, 'q', { targetX: w.player.x + 2, targetY: w.player.y, x: 1, y: 0 });
  assert.ok(w.props.some(p => p.kind === 'decoy' && p.element === 'plant'));
  for (let i = 0; i < 125; i++) stepWorld(w, {}, .05);
  assert.ok(!w.props.some(p => p.kind === 'decoy' && p.hp > 0 && p.until > w.time));
  const space = trialAbility(seeds[5], 2, { duration: 1 });
  assert.equal(space.passed, true); assert.ok(space.metrics.heroDistanceMoved > 0); assert.equal(space.metrics.heroShield, 20);
});

test('five-minute camp, fifteen-minute eviction, references, job protection and phased saves', async t => {
  let now = 1_800_000_000_000;
  const { hub } = fixture(t, { now: () => now, startTier: 4 });
  const h = await hub.open('timers-and-saves', { write: true });
  hub.withSession(h.key, h => h.game.create('A', 'time', 'time'));
  assert.equal(h.savePhase, parseInt(h.key.slice(0, 8), 16) % 2500);
  assert.equal(h.nextSaveAt % 2500, h.savePhase);
  assert.ok(h.nextSaveAt - now <= 2500);
  now += 299999; hub.tickAll(.033); assert.ok(h.game.world);
  const inputAt = h.lastInputAt;
  hub.withSession(h.key, () => h.game.snapshot());
  hub.touch(h, 'save'); assert.equal(h.lastInputAt, inputAt);
  now += 2; hub.tickAll(.033); assert.equal(h.game.world, null);
  now += 900001;
  let release;
  const held = hub.withSession(h.key, () => new Promise(resolve => { release = resolve; }));
  hub.tickAll(.033); assert.equal(hub.handles.has(h.key), true); assert.equal(h.refs, 1);
  release(); await held;
  const job = h.ledger.begin('maintenance');
  hub.tickAll(.033); assert.equal(hub.handles.has(h.key), true);
  h.ledger.finish(job.id, { status: 'failed' });
  hub.tickAll(.033); assert.equal(hub.handles.has(h.key), false);
  assert.equal(h.store.db.isOpen, false);
  assert.throws(() => hub.withSession(h.key, () => assert.fail('closed DB callback')), e => e.status === 503);
});

test('据点久候后首次建档、创建世界和进入任务都重新计时', async t => {
  let now = 1000;
  const { hub } = fixture(t, { now: () => now, startTier: 4 });
  const h = await hub.open('timer-at-departure');
  now += 300001;
  await hub.open('timer-at-departure', { write: true });
  assert.equal(h.lastInputAt, now);
  for (const action of ['create','enter']) {
    now += 300001;
    hub.touch(h, action);
    if (action === 'create') h.game.create('A', '久候后出发', 'departure');
    else h.game.startMission('T1');
    hub.tickAll(1/30);
    assert.equal(h.game.world?.id, action === 'create' ? 'A' : 'T1');
    now += 300001;
    hub.tickAll(1/30);
    assert.equal(h.game.world, null);
  }
});

test('capacity evicts the oldest idle handle; all active returns 503 and retryAfter 5', async t => {
  let now = 1000;
  const { hub } = fixture(t, { now: () => now, maxActive: 2, startTier: 4 });
  const a = await hub.open('oldest'); now++;
  const b = await hub.open('second'); now++;
  await hub.open('third');
  assert.equal(hub.handles.has(a.key), false); assert.equal(hub.handles.has(b.key), true);
  for (const h of [...hub.handles.values()]) {
    await hub.openKey(h.key, { write: true, ip: h.key });
    hub.withSession(h.key, () => h.game.create('A', 'active', h.key));
  }
  await assert.rejects(hub.open('fourth'), e => e.status === 503 && e.retryAfter === 5 && e.message === '前哨通道繁忙，请稍候片刻再试');
});

test('five consecutive tick failures freeze only that session and never stop healthy ticks', async t => {
  const { hub } = fixture(t);
  const a = await hub.open('faulty', { write: true }), b = await hub.open('healthy', { write: true });
  let camps = 0, healthy = 0;
  a.game.tick = () => { throw Error('injected fault'); }; a.game.camp = () => { camps++; };
  b.game.tick = () => { healthy++; };
  for (let i = 0; i < 6; i++) hub.tickAll(.033);
  assert.equal(camps, 1); assert.equal(a.faultCount, 0); assert.equal(a.frozen, true); assert.equal(healthy, 6);
});

test('scheduler defaults to four FIFO slots and removes aborted waiters', async () => {
  const scheduler = new JobScheduler();
  assert.equal(scheduler.maxConcurrentJobs, 4);
  await Promise.all(['a', 'b', 'c', 'd'].map(id => scheduler.acquire(id)));
  const controller = new AbortController();
  const cancelled = scheduler.acquire('e', controller.signal);
  const rejection = assert.rejects(cancelled, { name: 'AbortError' });
  let sixth = false;
  const waiting = scheduler.acquire('f').then(() => { sixth = true; });
  await idle(); assert.equal(sixth, false);
  controller.abort(); await rejection;
  scheduler.release('a'); await waiting;
  assert.equal(scheduler.running.size, 4); assert.equal(scheduler.queue.length, 0);
  await assert.rejects(scheduler.acquire('g', AbortSignal.abort()), { name: 'AbortError' });
  for (const id of [...scheduler.running]) scheduler.release(id);
});

test('research cancellation before and just after slot acquisition never launches a worker and refunds once', async t => {
  const directory = temporary(t), scheduler = new JobScheduler({ maxConcurrentJobs: 1 });
  await scheduler.acquire('occupant');
  let refunds = 0;
  const workerURL = new URL('data:text/javascript,throw new Error("must not spawn")');
  const queue = new Research(directory, { scheduler, workerURL, onRefund: () => { refunds++; return 10; } });
  const j = queue.start('取消排队测试', null, { reserved: 10 });
  const handle = queue.workers.get(j.id);
  assert.equal(handle.worker, null); assert.equal(scheduler.queue.length, 1);
  await queue.cancel(j.id); await queue.cancel(j.id);
  assert.equal(refunds, 1); assert.equal(handle.worker, null); assert.equal(scheduler.queue.length, 0);
  scheduler.release('occupant');
  const race = queue.start('拿槽之后取消', null, { reserved: 10 });
  const raceHandle = queue.workers.get(race.id);
  await queue.cancel(race.id);
  assert.equal(raceHandle.worker, null); assert.equal(scheduler.running.size, 0); assert.equal(refunds, 2);
});

test('real worker receives isolated output and session environment; exit and errors release slots', async t => {
  const directory = temporary(t), scheduler = new JobScheduler({ maxConcurrentJobs: 1 });
  const code = `import {workerData,parentPort} from 'node:worker_threads';
    if(workerData.sessionKey !== process.env.ASHWOOD_SESSION_KEY || !workerData.outputRoot.endsWith('generated')) throw Error('isolation lost');
    parentPort.postMessage({type:'ready',result:{candidate:null,reason:'offline worker finished'}});`;
  const queue = new Research(directory, { scheduler, sessionKey: 'session-test', outputRoot: join(directory, 'generated'), workerURL: new URL('data:text/javascript,' + encodeURIComponent(code)) });
  const job = queue.start('工作线程隔离测试');
  const handle = queue.workers.get(job.id); await handle.done;
  assert.equal(job.status, 'failed'); assert.equal(job.error, 'offline worker finished'); assert.equal(scheduler.running.size, 0);
  queue.workerURL = new URL('data:text/javascript,throw new Error("worker failure")');
  const failed = queue.start('工作线程失败测试'); await queue.workers.get(failed.id).done;
  assert.match(failed.error, /worker failure/); assert.equal(scheduler.running.size, 0);
});

test('daily UTC budgets deduplicate call rows, count queued tasks and survive restart', t => {
  const directory = temporary(t), usageFile = join(directory, 'usage.jsonl');
  let now = Date.parse('2026-11-17T00:00:00Z');
  const budget = new GlobalDailyBudget({ usageFile, now: () => now, tokenBudget: 15, jobBudget: 2 });
  budget.start('a', 'one', 'research');
  const call = { id: 'call', jobId: 'a', sessionKey: 'one', startedAt: new Date(now).toISOString(), usage: { input_tokens: 10, output_tokens: 4 } };
  appendFileSync(usageFile, JSON.stringify({ ...call, usage: null }) + '\n' + JSON.stringify(call) + '\n{broken\n');
  assert.deepEqual(budget.usage(), { day: '2026-11-17', tokens: 14, jobs: 1 });
  budget.start('b', 'two', 'maintenance');
  assert.throws(() => budget.start('c', 'three', 'blueprint'), { message: DAILY_BUDGET_MESSAGE });
  const restarted = new GlobalDailyBudget({ usageFile, now: () => now, tokenBudget: 14, jobBudget: 120 });
  assert.throws(() => restarted.assertAvailable(), { message: DAILY_BUDGET_MESSAGE });
  now += 86_400_000;
  assert.equal(budget.assertAvailable().jobs, 0);
  assert.equal(budget.tokenBudget, 15);
  const defaults = new GlobalDailyBudget({ usageFile });
  assert.equal(defaults.tokenBudget, 2_000_000); assert.equal(defaults.jobBudget, 120);
});

test('ten free reservations, candidate/call settlement, refund idempotency, VIP and shared maintenance pool', t => {
  const directory = temporary(t), session = { key: 'quota', quotaUsed: 0, vip: false, exportTokens: [], ephemeral: false };
  const ledger = new JobLedger({ session, filename: join(directory, 'jobs.json') });
  const jobs = Array.from({ length: 10 }, () => ledger.begin('research'));
  assert.equal(session.quotaUsed, 10);
  assert.throws(() => ledger.begin('blueprint'), e => e.status === 429);
  ledger.finish(jobs[0].id, { status: 'ready', candidate: {}, calls: 0 });
  assert.equal(session.quotaUsed, 9); assert.equal(jobs[0].refunded, true);
  ledger.finish(jobs[0].id, { status: 'cancelled' }); assert.equal(session.quotaUsed, 9);
  ledger.finish(jobs[1].id, { status: 'ready', candidate: {}, calls: 1 }); assert.equal(jobs[1].settled, true);
  ledger.finish(jobs[1].id, { status: 'failed', calls: 1 }); assert.equal(session.quotaUsed, 9);
  ledger.finish(jobs[2].id, { status: 'failed', calls: 4 }); assert.equal(session.quotaUsed, 8);
  const maintenance = ledger.begin('maintenance'); assert.equal(maintenance.reservedQuota, 0);
  const blueprint = ledger.begin('blueprint'); assert.equal(blueprint.reservedQuota, 1);
  session.vip = true;
  const vip = ledger.begin('blueprint'); assert.equal(vip.reservedQuota, 0);
  const restored = new JobLedger({ session: { ...session }, filename: ledger.filename });
  restored.reconcile(); assert.equal(restored.runningOrQueuedJobs, 0); assert.equal(restored.session.quotaUsed, 1);
  assert.equal(restored.session.vip, true);
  const spy = t.mock.method(crypto, 'timingSafeEqual');
  assert.equal(verifyVipCode('long', 'long'), true); assert.equal(verifyVipCode('x', 'long'), false); assert.equal(verifyVipCode('', ''), false);
  assert.equal(spy.mock.calls.length, 3);
  for (const call of spy.mock.calls) assert.deepEqual(call.arguments.map(a => a.length), [32, 32]);
});

test('completed and recovered tasks prune generated subdirectories to the newest fifty', t => {
  const directory = temporary(t), outputRoot = join(directory, 'generated'); mkdirSync(outputRoot);
  for (let i = 0; i < 55; i++) { const path = join(outputRoot, String(i)); mkdirSync(path); utimesSync(path, i + 1, i + 1); }
  const session = { key: 'prune', quotaUsed: 0, vip: false, exportTokens: [], ephemeral: true };
  const ledger = new JobLedger({ session, outputRoot });
  const job = ledger.begin('maintenance'); ledger.finish(job.id, { status: 'completed', candidate: {}, calls: 1 });
  assert.equal(readdirSync(outputRoot).length, 50); assert.equal(existsSync(join(outputRoot, '4')), false); assert.equal(existsSync(join(outputRoot, '54')), true);
  mkdirSync(join(outputRoot, 'latest')); ledger.reconcile(); assert.equal(readdirSync(outputRoot).length, 50);
});

test('hub research lifetime holds a reference, settles successful calls and refunds failure/cancel across reopen', async t => {
  let finish;
  const { hub } = fixture(t, { startTier: 2, researchOptions: { runner: () => new Promise(resolve => { finish = resolve; }) } });
  const h = await hub.open('research-lifecycle', { write: true });
  const run = id => hub.withSession(h.key, () => {
    h.ledger.begin('research', { id });
    const reserved = h.game.profile.reserveResearch('create', id, id);
    return h.research.start('测试研究生命周期', null, { tier: 2, reserved, id });
  });
  const job = run('job-a'); await idle();
  assert.ok(h.refs > 0); assert.equal(hub.evict(h.key), false);
  const done = h.research.workers.get(job.id).done;
  finish({ candidate: { ...seeds[0], generationId: 'offline-success' }, attempts: ['call-a'] }); await done;
  assert.equal(h.ledger.jobs.get(job.id).settled, true); assert.equal(h.quotaUsed, 1); assert.equal(h.refs, 0);
  run('job-b'); await idle(); await h.research.cancel('job-b');
  assert.equal(h.ledger.jobs.get('job-b').refunded, true); assert.equal(h.quotaUsed, 1);
  const failed = run('job-c'); await idle(); const failedDone = h.research.workers.get(failed.id).done;
  finish({ candidate: null }); await failedDone; assert.equal(h.quotaUsed, 1);
  assert.equal(h.game.profile.state.reservedPoints, 0);
  hub.evict(h.key); const reopened = await hub.open('research-lifecycle');
  assert.equal(reopened.quotaUsed, 1); assert.equal(reopened.ledger.runningOrQueuedJobs, 0);
});

test('Tier 4 zero-point resumes get unique reservations and cannot bypass quota or daily budgets', async t => {
  let launches = 0;
  const { hub } = fixture(t, { startTier: 4, researchOptions: { runner: (_data, progress) => {
    launches++; progress({ generationId: 'resume-fixture' }); return new Promise(() => {});
  } } });
  const h = await hub.open('free-tier-resume', { write: true });
  const initialId = 'free-original';
  const job = hub.withSession(h.key, () => {
    const reserved = h.game.profile.reserveResearch('create', 'free', initialId);
    assert.equal(reserved, 0);
    h.ledger.begin('research', { id: initialId });
    return h.research.start('零点数续作回归', null, { id: initialId, reserved, tier: 4 });
  });
  await idle(); await h.research.cancel(job.id);
  assert.equal(job.refunded, false); // Legacy research-point flag is false for a zero reservation.
  assert.equal(h.quotaUsed, 0);
  const ids = new Set([initialId]);
  for (let i = 0; i < 2; i++) {
    hub.withSession(h.key, () => h.research.resume(job.id));
    assert.ok(!ids.has(job.reservationId)); ids.add(job.reservationId);
    assert.equal(h.quotaUsed, 1);
    assert.throws(() => h.research.resume(job.id), /续作/);
    assert.equal(h.ledger.jobs.size, i + 2);
    await idle(); await h.research.cancel(job.id);
    assert.equal(h.quotaUsed, 0);
  }
  assert.equal(hub.budget.usage().jobs, 3); assert.equal(launches, 3);
  hub.budget.jobBudget = 3;
  assert.throws(() => h.research.resume(job.id), { message: DAILY_BUDGET_MESSAGE });
  hub.budget.jobBudget = 120; h.quotaUsed = 10;
  assert.throws(() => h.research.resume(job.id), /访客创造次数已用尽/);
  h.quotaUsed = 0; hub.budget.tokenBudget = 0;
  assert.throws(() => h.research.resume(job.id), { message: DAILY_BUDGET_MESSAGE });
  assert.equal(launches, 3); assert.equal(h.ledger.jobs.size, 3); assert.equal(hub.budget.usage().jobs, 3);
});

test('model generate and agentTurn log explicit session keys and environment fallback without external calls', async t => {
  const directory = temporary(t);
  writeFileSync(join(directory, 'CONTRACT.md'), 'offline fixture');
  writeFileSync(join(directory, 'settings.json'), JSON.stringify({ provider: 'deepseek', model: 'deepseek-flash', maxCalls: null, timeoutMs: 1000 }));
  const source = readFileSync(new URL('../model.mjs', import.meta.url), 'utf8')
    .replace("'./providers.mjs'", JSON.stringify(new URL('../providers.mjs', import.meta.url).href))
    .replace('const root=path.dirname(fileURLToPath(import.meta.url));', 'const root=' + JSON.stringify(directory) + ';')
    .replaceAll("process.env.ASHWOOD_USAGE_DIR||path.join(root,'data')", "path.join(root,'data')");
  const model = await import('data:text/javascript;base64,' + Buffer.from(source).toString('base64'));
  const oldKey = process.env.DEEPSEEK_API_KEY, oldSession = process.env.ASHWOOD_SESSION_KEY;
  process.env.DEEPSEEK_API_KEY = 'offline'; process.env.ASHWOOD_SESSION_KEY = 'worker-session';
  t.after(() => {
    if (oldKey === undefined) delete process.env.DEEPSEEK_API_KEY; else process.env.DEEPSEEK_API_KEY = oldKey;
    if (oldSession === undefined) delete process.env.ASHWOOD_SESSION_KEY; else process.env.ASHWOOD_SESSION_KEY = oldSession;
  });
  t.mock.method(globalThis, 'fetch', async () => ({ ok: true, text: async () => JSON.stringify({ choices: [{ message: { role: 'assistant', content: JSON.stringify({ supported: true, source: seeds[0].source }) }, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 2 } }) }));
  await model.generate({ request: 'offline', tier: 2, jobId: 'generate', signal: new AbortController().signal, options: { sessionKey: 'explicit-generate' } });
  await model.agentTurn({ messages: [], tools: [], jobId: 'turn', folder: join(directory, 'turn'), options: { sessionKey: 'explicit-turn' } });
  await model.agentTurn({ messages: [], tools: [], jobId: 'fallback', folder: join(directory, 'fallback') });
  assert.deepEqual(model.ledger().map(r => r.sessionKey), ['explicit-generate', 'explicit-turn', 'worker-session']);
});

test('IP quotas use only an explicitly trusted rightmost forwarded hop and share switch/VIP counters', () => {
  let now = 0;
  const raw = { headers: { 'x-forwarded-for': '198.51.100.1, 203.0.113.9' }, socket: { remoteAddress: '127.0.0.1' } };
  assert.equal(new IpRateLimiter().ip(raw), '127.0.0.1');
  assert.equal(new IpRateLimiter({ trustProxy: true }).ip(raw), '203.0.113.9');
  const limiter = new IpRateLimiter({ now: () => now });
  for (const [kind, limit, window] of [['create', 30, 3_600_000], ['ai', 15, 86_400_000], ['switch', 5, 60_000]]) {
    const ip = kind;
    for (let i = 0; i < limit; i++) limiter.check(ip, kind === 'switch' && i % 2 ? 'vip' : kind);
    assert.throws(() => limiter.check(ip, kind), e => e.status === 429);
    now += window; assert.doesNotThrow(() => limiter.check(ip, kind));
  }
});

test('export tokens persist only as hashes; switching reissues private cookies and revocation survives reopen', async t => {
  const { hub } = fixture(t);
  const h = await hub.open('persistent-room', { write: true });
  const { exportCode } = hub.withSession(h.key, () => hub.exportSession(h));
  assert.equal(Buffer.from(exportCode, 'base64url').length, 16);
  assert.deepEqual(h.exportTokens, [digest(exportCode)]);
  assert.ok(!readFileSync(h.ledger.filename, 'utf8').includes(exportCode));
  const switched = await hub.switchSession({ exportCode }); assert.equal(switched.handle, h);
  assert.notEqual(switched.sessionCode, exportCode);
  assert.ok(!readFileSync(hub.indexFile, 'utf8').includes(switched.sessionCode));
  hub.evict(h.key);
  const restored = (await hub.identify(switched.sessionCode)).handle;
  assert.equal(restored.key, h.key);
  hub.withSession(restored.key, () => hub.revokeExport(restored, exportCode));
  await assert.rejects(hub.switchSession({ exportCode }));
  await assert.rejects(hub.switchSession({ roomCode: 'short' }));
  const room = await hub.switchSession({ roomCode: 'CUSTOM-ROOM-1234' });
  assert.equal((await hub.switchSession({ roomCode: 'custom-room-1234' })).handle, room.handle);
});

test('hidden polling observes the one-second request start/completion gap, force and foreground behavior', async t => {
  let now = 1000, calls = 0, complete;
  t.mock.method(Date, 'now', () => now);
  const previousDocument = globalThis.document;
  globalThis.document = { hidden: true }; t.after(() => { if (previousDocument === undefined) delete globalThis.document; else globalThis.document = previousDocument; });
  t.mock.method(globalThis, 'fetch', async () => { calls++; if (complete) await complete; return { ok: true, json: async () => ({ epoch: 1 }) }; });
  const conn = createConnection({ getInput: () => ({}), inWorld: () => false, receive: () => {}, status: () => {} });
  await conn.poll();
  for (now = 1055; now < 2000; now += 55) await conn.poll();
  assert.equal(calls, 1);
  now = 2000; await conn.poll(); assert.equal(calls, 2);
  now = 2001; await conn.poll({ force: true }); assert.equal(calls, 3);
  globalThis.document.hidden = false; await conn.poll(); assert.equal(calls, 4);
  globalThis.document.hidden = true;
  now = 4000; let release; complete = new Promise(resolve => { release = resolve; });
  const running = conn.poll(); now = 4500; await conn.poll({ force: true }); assert.equal(calls, 5);
  release(); await running; complete = null;
  now = 5499; await conn.poll(); assert.equal(calls, 5);
  now = 5500; await conn.poll(); assert.equal(calls, 6);
});

async function boot(t, overrides = {}, prepare = null, entry = 'server.mjs') {
  const directory = mkdtempSync(join(tmpdir(), 'ashwood-http-test-'));
  if (prepare) await prepare(directory);
  const script = typeof entry === 'function' ? entry(directory) : entry;
  const log = join(directory, 'server.log'), fd = openSync(log, 'w');
  let child;
  try { child = spawn(process.execPath, [script], { cwd: root, env: { ...process.env, ...Object.fromEntries(Object.values(providers).map(p => [p.env, ''])), LAYERS_PORT: '0', LAYERS_DATA_DIR: directory, ASHWOOD_USAGE_DIR: directory, ASHWOOD_MULTIUSER: '1', ASHWOOD_START_TIER: '4', ASHWOOD_ALLOWED_HOSTS: 'outpost.example', ASHWOOD_VIP_CODE: 'test-vip', ...overrides }, windowsHide: true, stdio: ['ignore', fd, fd] }); }
  finally { closeSync(fd); }
  t.after(async () => {
    if (child.exitCode === null) { const exited = once(child, 'exit'); child.kill(); await exited; }
    rmSync(directory, { recursive: true, force: true });
  });
  let port;
  await waitFor(() => { if (child.exitCode !== null) throw Error(readFileSync(log, 'utf8')); port = readFileSync(log, 'utf8').match(/Layers ready: http:\/\/[^:]+:(\d+)/)?.[1]; return port; }, 'server startup');
  const base = `http://127.0.0.1:${port}`;
  async function request(path, { method = 'GET', data = {}, cookie, origin = base, headers = {} } = {}) {
    const r = await fetch(base + path, { method, headers: { ...(cookie ? { Cookie: cookie } : {}), ...(origin ? { Origin: origin } : {}), 'Content-Type': 'application/json', ...headers }, ...(method === 'POST' ? { body: typeof data === 'string' ? data : JSON.stringify(data) } : {}) });
    return { status: r.status, data: await r.json(), cookie: r.headers.get('set-cookie'), headers: r.headers };
  }
  return { request, directory, base };
}

test('multiuser HTTP enforces Origin, lazy cookies, health/error privacy, switch/export/revoke and VIP limits', async t => {
  const { request, directory } = await boot(t);
  const health = await request('/api/health');
  assert.deepEqual(Object.keys(health.data).sort(), ['activeSessions', 'app', 'maxActive', 'multiuser', 'ok', 'port']);
  assert.equal(health.data.activeSessions, 0);
  assert.equal((await request('/api/save', { method: 'POST', origin: null })).status, 403);
  assert.equal((await request('/api/save', { method: 'POST', origin: 'https://evil.example' })).status, 403);
  assert.equal((await request('/static', { method: 'POST', origin: null })).status, 403);
  const first = await request('/api/state');
  assert.match(first.cookie, /^ashwood_sid=[A-Za-z0-9_-]{22}; HttpOnly; SameSite=Lax; Path=\/; Max-Age=2592000$/);
  const cookie = first.cookie.split(';')[0], sid = cookie.split('=')[1];
  assert.equal(existsSync(join(directory, 'players')), false);
  assert.equal((await request('/api/session/status', { cookie })).data.ephemeral, true);
  const entered = await request('/api/create', { cookie, method: 'POST', data: { id: 'A', seed: 'http', name: 'http' }, origin: 'https://outpost.example' });
  assert.equal(entered.status, 200);
  const state = await request('/api/state', { cookie }); assert.equal(state.data.library.length, 6);
  const bad = await request('/api/save', { cookie, method: 'POST', data: '{bad json with D:\\secret' });
  assert.equal(bad.status, 400); assert.deepEqual(bad.data, { error: '请求无效' });
  const exported = await request('/api/session/export', { cookie, method: 'POST' });
  assert.match(exported.data.exportCode, /^[A-Za-z0-9_-]{22}$/);
  const switched = await request('/api/session/switch', { method: 'POST', data: { exportCode: exported.data.exportCode } });
  assert.equal(switched.status, 200); assert.notEqual(switched.cookie.split(';')[0], cookie);
  assert.equal((await request('/api/state', { cookie: switched.cookie.split(';')[0] })).data.world.seed, 'http');
  assert.equal((await request('/api/session/vip', { cookie, method: 'POST', data: { code: 'test-vip' } })).data.vip, true);
  await request('/api/session/revoke-export', { cookie, method: 'POST', data: { exportCode: exported.data.exportCode } });
  assert.equal((await request('/api/session/switch', { method: 'POST', data: { exportCode: exported.data.exportCode } })).status, 400);
  for (let i = 0; i < 2; i++) assert.equal((await request('/api/session/vip', { cookie, method: 'POST', data: { code: 'bad' } })).status, 400);
  assert.equal((await request('/api/session/switch', { method: 'POST', data: { roomCode: 'another-room-123' } })).status, 429);
  for (const response of [first, health, entered, state, bad, exported, switched]) {
    assert.ok(!JSON.stringify(response.data).includes(sid)); assert.ok(!JSON.stringify(response.data).includes('ashwood_sid'));
  }
});

test('HTTP busy envelope, per-IP provisioning, and trusted-proxy Secure cookies', async t => {
  const { request } = await boot(t, { ASHWOOD_MAX_ACTIVE: '1', ASHWOOD_TRUST_PROXY: '1' });
  const first = await request('/api/state', { headers: { 'X-Forwarded-Proto': 'https' } });
  assert.ok(first.cookie.endsWith('; Secure'));
  const cookie = first.cookie.split(';')[0];
  await request('/api/create', { cookie, method: 'POST', data: { id: 'A', seed: 'busy' } });
  const busy = await request('/api/state');
  assert.equal(busy.status, 503); assert.deepEqual(busy.data, { error: '前哨通道繁忙，请稍候片刻再试', retryAfter: 5 }); assert.equal(busy.headers.get('retry-after'), '5');
  await request('/api/camp', { cookie, method: 'POST' });
  // 导出存档会实际建档，可用于核验同一出口的创建额度。
  for (let i = 0; i < 29; i++) assert.equal((await request('/api/session/export', { method: 'POST' })).status, 200);
  assert.equal((await request('/api/session/export', { method: 'POST' })).status, 429);
});

test('共用 Cookie 切档后拒绝旧页写入和旧 SSE 游标', async t => {
  const { request } = await boot(t);
  const a = await request('/api/state');
  assert.ok(a.data.sessionId);
  const switched = await request('/api/session/switch', { method:'POST', cookie:a.cookie.split(';')[0], data:{roomCode:'switch-to-save-b'} });
  const cookie = switched.cookie.split(';')[0], headers = {'X-Ashwood-Session': a.data.sessionId};
  assert.notEqual(a.data.sessionId, switched.data.sessionId);
  const stale = path => request(path, { method:'POST', cookie, headers, data:{id:'B'} });
  assert.equal((await stale('/api/save')).status,409);
  const status = await request('/api/session/status', { cookie });
  assert.equal(status.data.ephemeral,true);
  assert.equal(status.data.sessionId,switched.data.sessionId);
  assert.equal((await request('/api/create',{method:'POST',cookie,data:{id:'B',seed:'keep-b'}})).status,200);
  for(const path of ['/api/camp','/api/delete-world','/api/input','/api/session/export'])
    assert.equal((await stale(path)).status,409,path);
  for(const path of ['/api/state','/api/stream'])
    assert.equal((await request(path+'?sessionId='+a.data.sessionId,{cookie})).status,409,path);
  const b = (await request('/api/state',{cookie})).data;
  assert.equal(b.world.seed,'keep-b');
  assert.equal(b.sessionId,status.data.sessionId);
});

test('HTTP research validates before budget accounting and returns safe business errors', async t => {
  const code = 'p'.repeat(22), cookie = `ashwood_sid=${code}`;
  const { request, directory } = await boot(t, { ASHWOOD_START_TIER: '1' }, async directory => {
    const hub = new SessionHub({ directory, startTier: 1 });
    try {
      const h = await hub.open(code, { write: true });
      hub.withSession(h.key, () => { h.game.profile.state.researchPoints = 0; h.game.profile.persist(); });
    } finally { await hub.shutdown(); }
  });
  const post = data => request('/api/research', { cookie, method: 'POST', data });
  assert.match((await post({ request: '点数不足时不登记任务' })).data.error, /研究点不足/);
  assert.match((await post({ request: '短' })).data.error, /4—4000/);
  assert.match((await post({ request: '错误模式不登记', mode: 'invalid' })).data.error, /未知研究模式/);
  assert.match((await post({ request: '失效基底不登记', mode: 'revise', baseId: 'missing' })).data.error, /请选择/);
  const locked = await request('/api/equip', { cookie, method: 'POST', data: { id: 'seed-fire', slot: 'e' } });
  assert.match(locked.data.error, /槽.*未解锁/);
  assert.equal(existsSync(join(directory, 'usage.jsonl')), false);
  const saved = JSON.parse(readFileSync(join(directory, 'players', sessionKey(code), 'jobs.json'), 'utf8'));
  assert.equal(saved.jobs.length, 0); assert.equal(saved.quotaUsed, 0);
  assert.deepEqual((await request('/api/save', { cookie, method: 'POST', data: '{bad json with D:\\secret' })).data, { error: '请求无效' });
});

test('HTTP research.start failure refunds both reservations after a successful point reservation', async t => {
  const code = 'f'.repeat(22), cookie = `ashwood_sid=${code}`;
  const { request, directory } = await boot(t, {}, async directory => {
    const hub = new SessionHub({ directory, startTier: 2 });
    try {
      const h = await hub.open(code, { write: true });
      hub.withSession(h.key, () => {
        h.game.profile.state.researchPoints = 100; h.game.profile.persist();
        h.store.saveLibrary([...h.game.library, { ...seeds[0], id: 'same-fire' }]);
      });
    } finally { await hub.shutdown(); }
    writeFileSync(join(directory, 'fail-start-server.mjs'), `
      import { Research } from ${JSON.stringify(new URL('../src/research.mjs', import.meta.url).href)};
      Research.prototype.start = function () { throw new Error('模拟派发阶段异常'); };
      await import(${JSON.stringify(new URL('../server.mjs', import.meta.url).href)});
    `);
  }, directory => join(directory, 'fail-start-server.mjs'));

  // 1) 同源融法由 P1-05 前置校验直接拦截：返回 400 且不预留点数、不写 jobs.json、不计日额度
  const rejected = await request('/api/research', { cookie, method: 'POST', data: { request: '同源融法前置拦截', mode: 'fusion', baseId: 'seed-fire', secondaryId: 'same-fire' } });
  assert.equal(rejected.status, 400); assert.match(rejected.data.error, /两个不同元素/);
  assert.equal((await request('/api/session/status', { cookie })).data.quotaUsed, 0);
  assert.equal((await request('/api/state', { cookie })).data.profile.researchPoints, 100);
  assert.equal(JSON.parse(readFileSync(join(directory, 'players', sessionKey(code), 'jobs.json'), 'utf8')).jobs.length, 0);

  // 2) 合法输入通过预留与账本登记后在 research.start 阶段抛错：触发双端回滚退还
  const failed = await request('/api/research', { cookie, method: 'POST', data: { request: '合法请求触发派发失败回滚' } });
  assert.equal(failed.status, 400);
  const status = await request('/api/session/status', { cookie }); assert.equal(status.data.quotaUsed, 0);
  const state = await request('/api/state', { cookie });
  assert.equal(state.data.profile.researchPoints, 100); assert.equal(state.data.profile.reservedPoints, 0);
  const saved = JSON.parse(readFileSync(join(directory, 'players', sessionKey(code), 'jobs.json'), 'utf8'));
  assert.equal(saved.jobs.length, 1); assert.equal(saved.jobs[0].status, 'failed'); assert.equal(saved.jobs[0].refunded, true);
});

test('研究派出后里程碑写入失败，保留作业和点数预留', async t => {
  const code='m'.repeat(22), cookie='ashwood_sid='+code;
  const { request, directory }=await boot(t, { ASHWOOD_START_TIER:'1' }, async directory=>{
    const hub=new SessionHub({directory,startTier:1});
    try {
      const h=await hub.open(code,{write:true});
      h.game.startMission('T1');
      h.store.db.exec(`CREATE TRIGGER fail_milestone BEFORE UPDATE OF state ON worlds
        WHEN json_extract(NEW.state,'$.stats.researchSubmitted') > 0
        BEGIN SELECT RAISE(ABORT,'milestone failure'); END`);
    } finally { await hub.shutdown(); }
  });
  const res=await request('/api/research',{method:'POST',cookie,data:{request:'点燃前方的草地'}});
  assert.equal(res.status,200,JSON.stringify(res.data));
  const [job]=res.data.research.jobs;
  assert.equal(job.status,'running');
  assert.match(readFileSync(join(directory,'server.log'),'utf8'),/研究里程碑保存失败.*milestone failure/);
  const state=(await request('/api/state',{cookie})).data;
  assert.equal(state.profile.researchReservations[job.id].status,'reserved');
  assert.ok(state.profile.reservedPoints>0);
  const ledger=JSON.parse(readFileSync(join(directory,'players',sessionKey(code),'jobs.json'),'utf8'));
  assert.equal(ledger.jobs.find(j=>j.id===job.id).status,'running');
});

test('400 sanitizer preserves business messages but hides syntax, path, SQLite and internal exceptions', async () => {
  const serverSource = readFileSync(new URL('../server.mjs', import.meta.url), 'utf8');
  const functionSource = serverSource.slice(serverSource.indexOf('function publicError('), serverSource.indexOf('async function gameApi('));
  const { publicError } = await import('data:text/javascript;base64,' + Buffer.from(functionSource + '\nexport { publicError };').toString('base64'));
  for (const error of [new SyntaxError('解析失败'), new Error('无法打开 D:\\secret\\worlds.sqlite'), new Error('/private/players/worlds.sqlite'), new Error('sqlite read failure'), new Error('路径包含/分隔符'), new TypeError('Cannot read properties of undefined')]) assert.equal(publicError(error), '请求无效');
  assert.equal(publicError(new Error('法术槽尚未解锁')), '法术槽尚未解锁');
  assert.equal(publicError(Object.assign(new Error('internal failure'), { publicMessage: '研究点不足' })), '研究点不足');
});

test('HTTP AI daily IP limit returns 429 after fifteen launches and budget exhaustion preserves gameplay', async t => {
  const { request, directory } = await boot(t);
  const cookie = (await request('/api/state')).cookie.split(';')[0];
  for (let i = 0; i < 15; i++) {
    const start = await request('/api/research', { cookie, method: 'POST', data: { request: '离线取消研究测试' } });
    assert.equal(start.status, 200, JSON.stringify(start.data));
    await request('/api/research-cancel', { cookie, method: 'POST' });
  }
  assert.equal((await request('/api/research', { cookie, method: 'POST', data: { request: '超过当天IP限额' } })).status, 429);
  assert.equal((await request('/api/session/status', { cookie })).data.quotaUsed, 0);
  assert.equal((await request('/api/enter', { cookie, method: 'POST', data: { id: 'T1' } })).status, 200);
  assert.equal(readFileSync(join(directory, 'usage.jsonl'), 'utf8').trim().split('\n').length, 15);
});

test('short multiuser soak exercises movement, casting and hot eviction below the p95 gate', async t => {
  const directory = temporary(t), logfile = join(directory, 'soak.log'), fd = openSync(logfile, 'w');
  let child;
  try { child = spawn(process.execPath, ['scripts/soak-multiuser.mjs', '--duration-ms', '1200', '--sessions', '3'], { cwd: root, windowsHide: true, stdio: ['ignore', fd, fd] }); }
  finally { closeSync(fd); }
  const [code] = await once(child, 'exit');
  const output = readFileSync(logfile, 'utf8'); assert.equal(code, 0, output);
  const result = JSON.parse(output.split('\n').find(line => line.startsWith('{')));
  assert.ok(result.p95 <= 20 && result.inputs > 0 && result.casts > 0 && result.evictions > 0);
});

test('一个会话保存失败仍关闭全部连接并保存健康会话',async t=>{
  const dir=temporary(t),hub=new SessionHub({directory:dir,startTier:4});
  const a=await hub.open('failure',{write:true}),b=await hub.open('healthy',{write:true});
  const saved=t.mock.method(b.game,'save'),closed=t.mock.method(b.store,'close');
  t.mock.method(a.game,'save',()=>{throw Error('flush fault');});
  await assert.rejects(hub.shutdown(),err=>err instanceof AggregateError&&err.errors.some(e=>e.message==='flush fault'));
  assert.equal(saved.mock.callCount(),1);assert.equal(closed.mock.callCount(),1);
  assert.equal(a.store.db.isOpen,false);assert.equal(b.store.db.isOpen,false);assert.equal(hub.activeSessions,0);
});

test('轮询和操控独立计数，到 10 秒窗口边界恢复',()=>{
  let now=0;const limiter=new IpRateLimiter({now:()=>now});
  for(const [kind,limit] of [['poll',2000],['action',1500]]){
    for(let i=0;i<limit;i++)limiter.check('same-ip',kind);
    assert.throws(()=>limiter.check('same-ip',kind),err=>err.status===429&&err.message==='请求过于频繁，请稍后再试');
    limiter.check('other-ip',kind);
  }
  now=10000;limiter.check('same-ip','poll');limiter.check('same-ip','action');
});

test('日预算从 UTF-8 半行续读，替换同 ID 贡献并处理日志截断',t=>{
  const usageFile=join(temporary(t),'usage.jsonl'),day='2026-10-01';
  const budget=new GlobalDailyBudget({usageFile,now:()=>Date.parse(day)});
  const row={id:'call',jobId:'j',sessionKey:'s',startedAt:day,input_tokens:7};
  writeFileSync(usageFile,JSON.stringify(row));
  assert.equal(budget.usage().tokens,7);assert.equal(budget.usage().jobs,1);
  const final=Buffer.from(JSON.stringify({...row,input_tokens:13,note:'结算'})+'\n');
  const cut=final.indexOf(Buffer.from('结'))+1;
  appendFileSync(usageFile,Buffer.concat([Buffer.from('\n'),final.subarray(0,cut)]));assert.equal(budget.usage().tokens,7);
  appendFileSync(usageFile,final.subarray(cut));
  assert.deepEqual(budget.usage(),{day,tokens:13,jobs:1});assert.equal(budget.calls('j','s'),1);
  appendFileSync(usageFile,JSON.stringify({...row,byok:true})+'\n');
  assert.deepEqual(budget.usage(),{day,tokens:0,jobs:0});
  writeFileSync(usageFile,'');assert.deepEqual(budget.records(),[]);assert.equal(budget.calls('j','s'),0);
});

test('IpRateLimiter 支持环境变量与构造参数覆盖 create/ai/switch 限额且非法值回落默认', t => {
  const keys = ['ASHWOOD_IP_CREATE_LIMIT', 'ASHWOOD_IP_AI_LIMIT', 'ASHWOOD_IP_SWITCH_LIMIT'];
  const saved = Object.fromEntries(keys.map(k => [k, process.env[k]]));
  t.after(() => {
    for (const k of keys) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  });

  process.env.ASHWOOD_IP_CREATE_LIMIT = '8';
  process.env.ASHWOOD_IP_AI_LIMIT = '20';
  process.env.ASHWOOD_IP_SWITCH_LIMIT = '7';
  let now = 1000;
  const envLimiter = new IpRateLimiter({ now: () => now });
  for (const [kind, limit] of [['create', 8], ['ai', 20], ['switch', 7]]) {
    for (let i = 0; i < limit; i++) envLimiter.check('nat-ip', kind === 'switch' && i % 2 ? 'vip' : kind);
    assert.throws(() => envLimiter.check('nat-ip', kind === 'switch' ? 'vip' : kind), err => err.status === 429);
  }

  for (const invalid of ['0', '-5', 'abc', '2.5', '']) {
    process.env.ASHWOOD_IP_CREATE_LIMIT = invalid;
    process.env.ASHWOOD_IP_AI_LIMIT = invalid;
    process.env.ASHWOOD_IP_SWITCH_LIMIT = invalid;
    const fallbackLimiter = new IpRateLimiter({ now: () => now });
    for (let i = 0; i < 30; i++) fallbackLimiter.check('def-create', 'create');
    assert.throws(() => fallbackLimiter.check('def-create', 'create'), err => err.status === 429);
    for (let i = 0; i < 15; i++) fallbackLimiter.check('def-ai', 'ai');
    assert.throws(() => fallbackLimiter.check('def-ai', 'ai'), err => err.status === 429);
    for (let i = 0; i < 5; i++) fallbackLimiter.check('def-sw', 'switch');
    assert.throws(() => fallbackLimiter.check('def-sw', 'vip'), err => err.status === 429);
  }

  process.env.ASHWOOD_IP_CREATE_LIMIT = '8';
  const paramLimiter = new IpRateLimiter({ now: () => now, limits: { create: 2, ai: -1, switch: 0 } });
  for (let i = 0; i < 2; i++) paramLimiter.check('param-ip', 'create');
  assert.throws(() => paramLimiter.check('param-ip', 'create'), err => err.status === 429);
  for (let i = 0; i < 15; i++) paramLimiter.check('param-ip', 'ai');
  assert.throws(() => paramLimiter.check('param-ip', 'ai'), err => err.status === 429);
});

test('ASHWOOD_FREE_AI_QUOTA=unlimited 关闭访客次数限额且不影响 0 配额拦截', t => {
  const prev = process.env.ASHWOOD_FREE_AI_QUOTA;
  t.after(() => {
    if (prev === undefined) delete process.env.ASHWOOD_FREE_AI_QUOTA;
    else process.env.ASHWOOD_FREE_AI_QUOTA = prev;
  });

  for (const flag of ['unlimited', 'off', 'none', 'false']) {
    process.env.ASHWOOD_FREE_AI_QUOTA = flag;
    assert.equal(parseFreeAiQuota(), Infinity);
  }
  assert.equal(parseFreeAiQuota('0'), 0);
  assert.equal(parseFreeAiQuota('invalid'), 10);

  process.env.ASHWOOD_FREE_AI_QUOTA = 'unlimited';
  const { hub } = fixture(t);
  const directory = temporary(t);
  const session = { key: 'unlim-guest', quotaUsed: 0, vip: false, exportTokens: [], ephemeral: false };
  const ledger = new JobLedger({ session, filename: join(directory, 'jobs.json') });
  for (let i = 0; i < 15; i++) {
    const job = ledger.begin('research');
    assert.equal(job.reservedQuota, 0);
    ledger.finish(job.id, { status: 'ready', calls: 1, candidate: {} });
  }
  assert.equal(session.quotaUsed, 0);
  assert.equal(hub.status({ ...session, ephemeral: true }).freeAIQuota, '不限');

  process.env.ASHWOOD_FREE_AI_QUOTA = '0';
  assert.throws(() => reserveQuota({ vip: false, quotaUsed: 0 }, 'research'), err => err.status === 429);
  assert.equal(hub.status({ ...session, ephemeral: true }).freeAIQuota, 0);
});

test('connection.mjs 建连后启用 SSE 推帧、免轮询短路并在断线后无缝回落 HTTP 轮询', async t => {
  let fetches = 0;
  const instances = [];
  class FakeEventSource {
    constructor(url) {
      this.url = url;
      this.listeners = new Map();
      this.closed = false;
      instances.push(this);
    }
    addEventListener(type, fn) { this.listeners.set(type, fn); }
    emit(type, data) {
      const payload = typeof data === 'string' ? data : JSON.stringify(data);
      if (type === 'message') this.onmessage?.({ data: payload });
      else this.listeners.get(type)?.({ data: payload });
    }
    fail() { this.onerror?.(new Error('stream down')); }
    close() { this.closed = true; }
  }

  t.mock.method(globalThis, 'fetch', async url => {
    fetches++;
    assert.match(url, /\/api\/state\?since=-1&researchVersion=-1&profileVersion=-1/);
    return { ok: true, json: async () => ({ epoch: 5, researchVersion: 2, profileVersion: 9, tag: 'http' }) };
  });

  const received = [];
  const conn = createConnection({
    getInput: () => ({}),
    inWorld: () => false,
    receive: s => received.push(s),
    status: () => {},
    EventSourceImpl: FakeEventSource,
  });

  await conn.poll();
  assert.equal(fetches, 1);
  assert.equal(instances.length, 1);
  assert.match(instances[0].url, /\/api\/stream\?since=5&researchVersion=2&profileVersion=9/);

  // SSE 健康期间普通 poll() 直接短路不发 HTTP
  instances[0].emit('message', { epoch: 5, researchVersion: 2, profileVersion: 10, tag: 'sse' });
  await conn.poll();
  assert.equal(fetches, 1);
  assert.equal(received.at(-1).tag, 'sse');

  // SSE 断线后立刻回落 HTTP 轮询
  instances[0].fail();
  assert.equal(instances[0].closed, true);
  await conn.poll();
  assert.equal(fetches, 2);
  conn.close();
});

test('多用户 HTTP /api/stream 推送 SSE 帧并在 POST 动作后立即推送世界进入快照', async t => {
  const { request, base } = await boot(t);
  const first = await request('/api/state');
  const cookie = first.cookie.split(';')[0];
  const ac = new AbortController();
  t.after(() => ac.abort());

  const streamUrl = `${base}/api/stream?since=${first.data.epoch}&researchVersion=${first.data.researchVersion}&profileVersion=${first.data.profileVersion}`;
  const resp = await fetch(streamUrl, { headers: { Cookie: cookie, 'Accept-Encoding': 'gzip' }, signal: ac.signal });
  assert.equal(resp.status, 200);
  assert.match(resp.headers.get('content-type') || '', /text\/event-stream/);
  assert.equal(resp.headers.get('content-encoding'), 'gzip');
  assert.equal(resp.headers.get('x-accel-buffering'), 'no');

  const reader = resp.body.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  const frames = [];
  const readLoop = (async () => {
    try {
      while (!ac.signal.aborted) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        for (let sep = buf.indexOf('\n\n'); sep >= 0; sep = buf.indexOf('\n\n')) {
          const block = buf.slice(0, sep);
          buf = buf.slice(sep + 2);
          const dataLine = block.split('\n').find(l => l.startsWith('data: '));
          if (dataLine && !block.includes('event: heartbeat')) {
            frames.push(JSON.parse(dataLine.slice(6)));
          }
        }
      }
    } catch {}
  })();

  const entered = await request('/api/enter', { cookie, method: 'POST', data: { id: 'T1' } });
  assert.equal(entered.status, 200);
  await waitFor(() => frames.find(f => f.location === 'world' && f.mission?.id === 'T1'), 'SSE world push after POST /api/enter');

  // 暂停后世界静止时严格去重：首轮增量落定后 350ms 内不推任何重复快照
  const paused = await request('/api/pause', { cookie, method: 'POST', data: { paused: true } });
  assert.equal(paused.status, 200);
  await waitFor(() => frames.find(f => f.combat?.paused === true && f.chunks === null), 'SSE paused slim settle');
  const countBeforeIdle = frames.length;
  await pause(350);
  assert.equal(frames.length, countBeforeIdle);

  // 返营 POST 后立即收到 location: 'camp' 推送
  const camped = await request('/api/camp', { cookie, method: 'POST', data: {} });
  assert.equal(camped.status, 200);
  await waitFor(() => frames.find(f => f.location === 'camp'), 'SSE camp push after POST /api/camp');
  ac.abort();
  await readLoop;
});

test('可信代理链跳过 IPv4/IPv6 子网，直连来源不可信时忽略转发头', () => {
  const limiter = new IpRateLimiter({ trustProxy:true, trustedProxies:'10.7.0.0/16,2001:db8:12::/48' });
  const source = remoteAddress => limiter.ip({socket:{remoteAddress},headers:{
    'x-forwarded-for':'198.51.100.6, 203.0.113.9, 2001:db8:12::1, ::ffff:10.7.4.5',
  }});
  for (const address of ['::1','::ffff:127.0.0.1','10.7.2.8','2001:db8:12::2'])
    assert.equal(source(address), '203.0.113.9');
  assert.equal(source('10.8.0.1'), '10.8.0.1');
});

for (const proxy of ['0','1']) test('同出口 25 个会话各自计桶，匿名请求共享 IP 配额，信任反代='+proxy, async t => {
  const { request } = await boot(t, { ASHWOOD_MAX_ACTIVE:'64', ASHWOOD_TRUST_PROXY:proxy,
    ASHWOOD_SESSION_POLL_LIMIT:'1', ASHWOOD_SESSION_ACTION_LIMIT:'1', ASHWOOD_IP_AI_LIMIT:'1' });
  const headers = { 'X-Forwarded-For':'203.0.113.11' };
  const cookies = await Promise.all(Array.from({length:25}, async () => {
    const res = await request('/api/session/export', { method:'POST', headers });
    assert.equal(res.status, 200);
    return res.cookie.split(';')[0];
  }));
  for (const [path, method, expected] of [
    ['/api/session/status','GET',200], ['/api/input','POST',200],
  ]) {
    const call = cookie => request(path, { method, cookie, headers });
    assert.deepEqual((await Promise.all(cookies.map(call))).map(res => res.status), cookies.map(() => expected));
    assert.equal((await call(cookies[0])).status, 429);
    assert.equal((await call()).status, expected);
    assert.equal((await call('ashwood_sid=bad')).status, 429);
  }
  const probe = cookie => request('/api/byok-probe', {method:'POST',cookie,headers});
  assert.equal((await probe(cookies[0])).status,400);
  for (const cookie of [...cookies.slice(1),undefined,'ashwood_sid=bad']) assert.equal((await probe(cookie)).status,429);
});

test('非法首写保留访客身份和建档配额，共创受限时保留种子世界',async t=>{
  const {request,directory}=await boot(t,{ASHWOOD_IP_CREATE_LIMIT:'1',ASHWOOD_IP_AI_LIMIT:'1'});
  const cookie=(await request('/api/state')).cookie.split(';')[0];
  const post=(action,data)=>request('/api/'+action,{cookie,method:'POST',data});
  for(const [route,data] of [
    ['equip',{slot:'q',id:'absent'}],['unequip',{slot:'absent'}],['equip-chip',{slot:'anchor',id:'absent'}],
    ['delete-skill',{id:'absent'}],['adopt-manual',{manualId:'absent'}],['enter',{id:'absent'}],
    ['delete-world',{id:'absent'}],['upgrade',{key:'absent'}],['research',{request:'短'}],
    ['create',{id:'invalid id',seed:'test'}],['research-resume',{jobId:'absent'}],
  ])assert.equal((await post(route,data)).status,400,route);
  assert.equal((await request('/api/session/status',{cookie})).data.ephemeral,true);
  assert.equal(existsSync(join(directory,'players')),false);
  assert.equal((await post('byok-probe',{})).status,400);
  assert.equal((await post('create',{id:'kept',seed:'seed-only',blueprintPrompt:'林地'})).status,200);
  const state=(await request('/api/state',{cookie})).data;
  assert.equal(state.world.seed,'seed-only');
  assert.match(state.message,/种子布局/);
  assert.equal(existsSync(join(directory,'usage.jsonl')),false);
});

test('评审别名共享独立限流，空访客不会启动导出线程',async t=>{
  const {request,directory}=await boot(t,{},dir=>{
    const preload=join(dir,'review-preload.cjs');
    writeFileSync(preload,`const threads=require('node:worker_threads'),Worker=threads.Worker;
      threads.Worker=class extends Worker{constructor(url,options){
        if(options?.workerData?.type==='ashwood-review')throw Error('空访客启动了评审线程');
        super(url,options);
      }};require('node:module').syncBuiltinESMExports();`);
    writeFileSync(join(dir,'review-entry.mjs'),`import './review-preload.cjs';await import(${JSON.stringify(new URL('../server.mjs',import.meta.url).href)});`);
  },dir=>join(dir,'review-entry.mjs'));
  const cookie=(await request('/api/state')).cookie.split(';')[0];
  for(let i=0;i<30;i++){
    const res=await request(i%2?'/api/review':'/api/review-export',{cookie});
    assert.equal(res.status,200);
    assert.equal(res.data.summary.totalCalls,0);
    assert.deepEqual(res.data.generated,[]);
  }
  assert.equal((await request('/api/review',{cookie})).status,429);
  assert.equal((await request('/api/state',{cookie})).status,200);
  assert.equal(existsSync(join(directory,'players')),false);
});

test('同档同版本导出只编码一次，档案写入立即失效',async t=>{
  const {request,directory}=await boot(t,{},dir=>{
    writeFileSync(join(dir,'archive-entry.mjs'),`
      import {appendFileSync} from 'node:fs';
      import {WorldStore} from ${JSON.stringify(new URL('../src/store.mjs',import.meta.url).href)};
      const original=WorldStore.prototype.exportSnapshot;
      WorldStore.prototype.exportSnapshot=function(){appendFileSync(${JSON.stringify(join(dir,'exports'))},'x');return original.call(this)};
      await import(${JSON.stringify(new URL('../server.mjs',import.meta.url).href)});`);
  },dir=>join(dir,'archive-entry.mjs'));
  const init=await request('/api/session/export',{method:'POST'});
  const cookie=init.cookie.split(';')[0];
  const get=()=>request('/api/session/archive',{cookie});
  const batch=await Promise.all(Array.from({length:8},get));
  for(const row of batch){assert.equal(row.status,200);assert.deepEqual(row.data,batch[0].data);}
  assert.equal(readFileSync(join(directory,'exports'),'utf8'),'x');
  assert.equal((await request('/api/weapon',{cookie,method:'POST',data:{weapon:'rapier'}})).status,200);
  assert.notDeepEqual((await get()).data,batch[0].data);
  assert.equal(readFileSync(join(directory,'exports'),'utf8'),'xx');
});
