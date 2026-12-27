import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { openSync, closeSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, rmdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { WorldStore } from '../src/store.mjs';
import { StreamingWorld } from '../src/world.mjs';
import { createGauntletMission } from '../src/raid-gauntlet.mjs';
import { GENERATOR_VERSION_V2 } from '../src/generator.mjs';
import { SessionHub } from '../src/session-hub.mjs';
import { GlobalDailyBudget } from '../src/job-ledger.mjs';
import { stopTestChild } from './verify-process.mjs';

/** 隔离本次测试的 SQLite、研发队列和用量文件。 */
function temporary() {
  return mkdtempSync(join(tmpdir(), 'ashwood-batch1b-'));
}

/** 只替换远程生成和一次终态尾写，HTTP 路由、会话回调和 SQLite 使用生产实现。 */
async function offlineServer(dir, multi) {
  const fixture = join(dir, 'offline.mjs');
  const researchURL = new URL('../src/research.mjs', import.meta.url).href;
  const serverURL = new URL('../server.mjs', import.meta.url).href;
  const worldURL = new URL('../src/world.mjs', import.meta.url).href;
  writeFileSync(fixture, `
    import { Research } from ${JSON.stringify(researchURL)};
    import { StreamingWorld } from ${JSON.stringify(worldURL)};
    const settle = StreamingWorld.prototype.settleResearchSkill;
    StreamingWorld.prototype.settleResearchSkill = function (job, candidate) {
      if (this.profile.state.researchReservations[job.reservationId]?.status === 'settled')
        throw Error('重启重复进入结算');
      return settle.call(this, job, candidate);
    };
    const launch = Research.prototype.launch, persist = Research.prototype.persist;
    Research.prototype.launch = function (...args) {
      this.injectTailFailure = true;
      this.runner = async () => ({candidate:{generationId:'batch1b', name:'测试术式',
        source:'function step(){return {ops:[],memory:{}}}', description:'离线试演', manaCost:8, duration:1, cooldown:2}});
      return launch.apply(this, args);
    };
    Research.prototype.persist = function () {
      if (this.injectTailFailure && this.job?.status === 'ready') throw Error('注入终态尾写失败');
      return persist.call(this);
    };
    await import(${JSON.stringify(serverURL)});
  `, 'utf8');
  // 通过临时日志读取系统分配的端口，兼容 Windows 受限进程的标准流。
  const log = join(dir, 'server.log'), fd = openSync(log, 'w');
  let child;
  try {
    child = spawn(process.execPath, [fixture], {stdio:['ignore', fd, fd], windowsHide:true, env:{
      ...process.env, ASHWOOD_BIND:'127.0.0.1', LAYERS_PORT:'0', LAYERS_DATA_DIR:dir,
      ASHWOOD_USAGE_DIR:dir, ASHWOOD_START_TIER:'1', ASHWOOD_MULTIUSER:multi ? '1' : '0',
    }});
  } finally { closeSync(fd); }
  try {
    await once(child, 'spawn');
    const deadline = Date.now() + 10000;
    while (Date.now() < deadline) {
      const output = readFileSync(log, 'utf8');
      if (child.exitCode !== null) throw Error('测试服务提前退出：' + output);
      const base = output.match(/^Layers ready: (http:\/\/127\.0\.0\.1:\d+)\//m)?.[1];
      if (base) return {child, base};
      await delay(25);
    }
    throw Error('等待测试服务就绪超时：' + readFileSync(log, 'utf8'));
  } catch (error) {
    await stopTestChild(child);
    throw error;
  }
}

/** 用真实文件重命名错误和 SQLite 写入错误检验两种部署的启动、续作及结算路径。 */
for (const multi of [false, true]) test('P1-03/P1-08 ' + (multi ? '多人' : '单机') + '研究写失败可原地重试，尾写失败可重启对账', async t => {
  const dir = temporary();
  let server, db, cookie = '';
  t.after(async () => {
    db?.close();
    await stopTestChild(server?.child);
    rmSync(dir, {recursive:true, force:true});
  });
  server = await offlineServer(dir, multi);
  async function api(path, body) {
    const res = await fetch(server.base + '/api/' + path, {
      method:body ? 'POST' : 'GET', headers:{Origin:server.base, Cookie:cookie, 'Content-Type':'application/json'},
      body:body && JSON.stringify(body),
    });
    cookie = res.headers.get('set-cookie')?.split(';')[0] || cookie;
    return { status:res.status, data:await res.json() };
  }
  assert.equal((await api('difficulty', {key:'standard'})).status, 200);
  const playerDir = multi ? join(dir, 'players', readdirSync(join(dir, 'players'))[0]) : dir;
  const filename = join(playerDir, 'research.json');
  db = new DatabaseSync(join(playerDir, 'worlds.sqlite'));
  const state = () => JSON.parse(db.prepare('SELECT state FROM profile').get().state);
  const library = () => JSON.parse(db.prepare("SELECT value FROM metadata WHERE key='library'").get().value);
  const ledger = () => JSON.parse(readFileSync(join(playerDir, 'jobs.json'), 'utf8'));
  const count = kind => db.prepare('SELECT count(*) AS n FROM ledger WHERE kind=?').get(kind).n;
  const before = state().researchPoints, initialLibrary = library();
  const input = {request:'生成离线测试术式'};

  // 把原子替换的目标设为目录，验证真实 rename 失败后的内存、余额与账本。
  mkdirSync(filename);
  assert.ok((await api('research', input)).status >= 400);
  const empty = (await api('state')).data.research;
  assert.equal(empty.jobs.length, 0);
  assert.equal(empty.runningCount, 0);
  assert.equal(state().researchPoints, before);
  assert.equal(state().reservedPoints, 0);
  if (multi) {
    assert.equal(ledger().jobs.length, 1);
    assert.equal(ledger().jobs[0].status, 'failed');
    assert.equal(ledger().quotaUsed, 0);
  }
  rmdirSync(filename);

  /** 等待异步回调完成，再从 HTTP 和磁盘分别核查结果。 */
  async function terminal(status) {
    for (let i = 0; i < 100; i++) {
      const snapshot = (await api('state')).data;
      if (snapshot.research.status === status) return snapshot;
      await delay(20);
    }
    assert.fail('研究未进入预期终态 ' + status);
  }
  db.exec("CREATE TRIGGER fault AFTER UPDATE ON metadata WHEN NEW.key='library' BEGIN SELECT RAISE(ABORT,'术库写入失败'); END");
  assert.equal((await api('research', input)).status, 200);
  const failed = (await terminal('failed')).research;
  const id = failed.id, originalReservation = failed.reservationId;
  assert.equal(failed.refunded, true);
  assert.equal(state().researchPoints, before);
  assert.deepEqual(library(), initialLibrary);
  db.exec('DROP TRIGGER fault');

  // 续作已预留新点数，写失败必须保留原任务以及原预留的终态。
  const oldFile = readFileSync(filename);
  renameSync(filename, filename + '.saved');
  mkdirSync(filename);
  const resume = () => api('research-resume', {jobId:id});
  assert.ok((await resume()).status >= 400);
  assert.deepEqual((await api('state')).data.research, failed);
  assert.equal(state().researchPoints, before);
  assert.equal(state().reservedPoints, 0);
  assert.equal(Object.values(state().researchReservations).length, 3);
  assert.ok(Object.values(state().researchReservations).every(row => row.status === 'refunded'));
  if (multi) {
    assert.equal(ledger().jobs.length, 3);
    assert.ok(ledger().jobs.every(row => row.status === 'failed'));
    assert.equal(ledger().quotaUsed, 0);
  }
  rmdirSync(filename);
  renameSync(filename + '.saved', filename);
  assert.deepEqual(readFileSync(filename), oldFile);

  // 核销流水在术库写入之后故障，两者必须共同撤销。
  db.exec("CREATE TRIGGER fault AFTER INSERT ON ledger WHEN NEW.kind='settle' BEGIN SELECT RAISE(ABORT,'核销失败'); END");
  assert.equal((await resume()).status, 200);
  const second = await terminal('failed');
  assert.notEqual(second.research.reservationId, originalReservation);
  assert.deepEqual(second.library.map(s => s.id), initialLibrary.map(s => s.id));
  assert.deepEqual(library(), initialLibrary);
  assert.equal(state().researchPoints, before);
  assert.equal(state().reservedPoints, 0);
  assert.equal(count('settle'), 0);
  db.exec('DROP TRIGGER fault');

  assert.equal((await resume()).status, 200);
  const ready = await terminal('ready');
  const reservation = ready.research.reservationId;
  const assertSettled = () => {
    assert.equal(library().filter(s => s.id === 'generated-batch1b').length, 1);
    assert.equal(state().researchPoints, before - failed.reserved);
    assert.equal(state().reservedPoints, 0);
    assert.equal(state().researchReservations[reservation].status, 'settled');
    assert.equal(count('settle'), 1);
    assert.equal(count('refund'), 4);
  };
  assertSettled();
  assert.equal(ready.research.settled, true);
  assert.equal(ready.research.refunded, false);
  if (multi) assert.equal(ledger().jobs.find(row => row.id === reservation).status, 'ready');
  const [stale] = JSON.parse(readFileSync(filename, 'utf8'));
  assert.equal(stale.status, 'running');
  assert.equal(stale.settled, false);
  assert.equal(stale.result.candidate.id, 'generated-batch1b');

  // 强制退出保留崩溃窗口，下一进程必须根据 SQLite 补写 ready。
  await stopTestChild(server.child);
  server = await offlineServer(dir, multi);
  const restored = (await api('state')).data.research;
  assert.equal(restored.status, 'ready');
  assert.equal(restored.settled, true);
  assert.equal(restored.refunded, false);
  assert.equal(JSON.parse(readFileSync(filename, 'utf8'))[0].settled, true);
  assertSettled();
});

/** 通过同一文件重开真实世界，验证检查点与档案使用相同的提交边界。 */
function worlds(t) {
  const dir = temporary(), games = [];
  t.after(() => {
    for (const game of games) {
      game.cancelInspections();
      if (game.store.db.isOpen) game.store.close();
    }
    rmSync(dir, {recursive:true, force:true});
  });
  return () => {
    const game = new StreamingWorld(new WorldStore(join(dir, 'worlds.sqlite')), {startTier:1, emptyLibrary:true});
    games.push(game);
    return game;
  };
}

test('P1-04 双波房清房失败保留最后一击，下一拍的圣物和出口共同提交', t => {
  const open = worlds(t), game = open();
  const mission = createGauntletMission('batch1b');
  mission.roomIndex = mission.totalRooms - 2;
  game.store.createWorld('R', '双波房', mission.seed, 'raid', GENERATOR_VERSION_V2);
  game.enter('R', {mission});
  const room = mission.rooms[mission.roomIndex], enemies = game.runtime.enemies;
  const doors = game.runtime.props.filter(e => e.portal);
  assert.ok(room.doubleWave && doors.length && enemies.length);
  for (const e of enemies) e.hp = 0;
  game.tick(1/30);
  assert.equal(room.wave, 2);
  assert.ok(enemies.some(e => e.hp > 0));
  for (const e of enemies) e.hp = 0;
  const before = game.profile.state, version = game.profile.version, epoch = game.epoch;
  const offer = game.profile.offerRelicChoice;
  t.mock.method(game.profile, 'offerRelicChoice', function (...args) {
    offer.apply(this, args);
    throw Error('注入圣物故障');
  }, {times:1});
  assert.throws(() => game.tick(1/30), /注入圣物故障/);
  assert.equal(room.cleared, false);
  assert.ok(doors.every(door => !door.active));
  assert.ok(enemies.every(e => e.hp === 0));
  assert.equal(game.profile.state, before);
  assert.equal(game.profile.version, version);
  assert.equal(game.epoch, epoch);
  assert.equal(game.profile.ledger().filter(row => row.kind === 'relic-offer').length, 0);
  assert.equal(game.store.world('R').state.mission.rooms[mission.roomIndex].cleared, false);
  game.tick(1/30);
  assert.ok(room.cleared && doors.every(door => door.active));
  game.tick(1/30);
  game.store.close();
  const restored = open();
  restored.tick(1/30);
  assert.equal(restored.runtime.mission.rooms[mission.roomIndex].cleared, true);
  assert.ok(doors.every(door => restored.store.entity('R', door.id).active));
  assert.equal(restored.profile.state.relics.pendingChoices.length, 1);
  assert.equal(restored.profile.ledger().filter(row => row.kind === 'relic-offer').length, 1);
});

for (const fault of ['grant', 'checkpoint']) test('P1-05 ' + fault + ' 故障后整批标志可重试，重开无重复奖励', t => {
  const open = worlds(t), game = open();
  game.setDifficulty('standard');
  game.store.createWorld('A', '回收测试', 'batch1b', 'persistent', GENERATOR_VERSION_V2);
  game.enter('A');
  const [hunter, ranger, crate, chest] = ['rusher', 'ranger', 'crate', 'crate'].map((kind, i) =>
    ({kind, id:'audit-' + i, name:'回收目标' + i, x:16, y:29, z:0, hp:10, maxHp:10}));
  hunter.poiKind = 'hunt-circle';
  Object.assign(chest, {challengeChest:true, chestState:'claimed', chestNotified:false});
  game.runtime.enemies.push(hunter, ranger);
  game.runtime.props.push(crate, chest);
  game.save();
  for (const e of [hunter, ranger, crate, chest]) e.hp = 0;
  game.setInput({});
  const before = game.profile.state, version = game.profile.version;
  const cached = game.getWorlds();
  const savedAt = game.savedAt;
  const target = fault === 'grant' ? game.profile : game;
  // 在完整检查点函数返回后抛错，覆盖事务最终提交前的内存缓存。
  const method = fault === 'grant' ? 'grant' : 'save';
  const original = target[method];
  t.mock.method(target, method, function (...args) {
    const result = original.apply(this, args);
    if (fault === 'grant' && args[1] !== 'salvage') return result;
    throw Error('注入回收故障');
  });
  assert.throws(() => game.tick(1/30), /注入回收故障/);
  assert.equal(game.profile.state, before);
  assert.equal(game.profile.version, version);
  assert.equal(chest.chestNotified, false);
  assert.equal(Object.hasOwn(hunter, 'defeated'), false);
  for (const e of [hunter, ranger, crate, chest]) {
    assert.equal(Object.hasOwn(e, 'salvaged'), false);
    assert.equal(game.store.entity('A', e.id).hp, 10);
  }
  assert.equal(game.cachedWorlds, cached);
  assert.equal(game.savedAt, savedAt);
  target[method].mock.restore();
  game.tick(1/30);
  assert.ok(hunter.defeated && chest.chestNotified);
  assert.ok([hunter, ranger, crate, chest].every(e => e.salvaged));
  game.store.close();
  const restarted = open();
  restarted.setInput({});
  restarted.tick(1/30);
  assert.equal(restarted.profile.state.salvage, before.salvage + 17);
  assert.equal(restarted.profile.state.researchPoints, before.researchPoints + 5);
  for (const kind of ['field-encounter', 'salvage'])
    assert.equal(restarted.profile.ledger().filter(row => row.kind === kind).length, 1);
  assert.ok([hunter, ranger, crate, chest].every(e => restarted.store.entity('A', e.id).salvaged));
});

test('P1-08 无 Worker 可取消，续作同步派发故障保留原任务并关闭新账本', async t => {
  const dir = temporary();
  const hub = new SessionHub({directory:dir, startTier:1,
    budget:new GlobalDailyBudget({usageFile:join(dir, 'usage.jsonl')}),
    researchOptions:{runner:async () => new Promise(() => {})}});
  t.after(async () => {
    try { await hub.shutdown(); } finally { rmSync(dir, {recursive:true, force:true}); }
  });
  const {research, game, ledger} = await hub.open('batch1b', {write:true});
  const id = 'ghost', before = game.profile.state.researchPoints;
  const reserved = game.profile.reserveResearch('create', '', id);
  ledger.begin('research', {id});
  // 首写失败不能发布队列副本、占用 Worker 或暂存本次密钥。
  const empty = research.jobs, version = research.version;
  const firstWrite = t.mock.method(research, 'writeJobsFile', () => { throw Error('首次写盘失败'); });
  assert.throws(() => research.start('离线取消验证', null, {id, reserved, byok:{apiKey:'temporary'}}), /首次写盘失败/);
  assert.equal(research.jobs, empty);
  assert.equal(research.version, version);
  assert.equal(research.workers.size, 0);
  assert.equal(research.runningCount(), 0);
  assert.equal(research.byokCreds.size, 0);
  firstWrite.mock.restore();
  // 模拟在排队阶段尚未绑定工作线程的运行任务。
  const launch = t.mock.method(research, 'launch', () => {});
  const job = research.start('离线取消验证', null, {id, reserved, byok:{apiKey:'temporary'}});
  job.generationId = 'retry';
  assert.equal(research.workers.size, 0);
  await research.cancel(id);
  assert.equal(job.status, 'cancelled');
  assert.equal(game.profile.state.researchPoints, before);
  assert.equal(ledger.jobs.get(id).status, 'cancelled');
  assert.equal(research.byokCreds.size, 0);
  assert.equal(research.runningCount(), 0);
  launch.mock.restore();
  const prior = structuredClone(job);
  const resumeWrite = t.mock.method(research, 'writeJobsFile', () => { throw Error('续作写盘失败'); });
  assert.throws(() => research.resume(id, '', {byok:{apiKey:'temporary'}}), /续作写盘失败/);
  assert.equal(research.findJob(id), job);
  assert.deepEqual(job, prior);
  assert.equal(research.workers.size, 0);
  assert.equal(research.runningCount(), 0);
  assert.equal(research.byokCreds.size, 0);
  resumeWrite.mock.restore();
  const broken = t.mock.method(research, 'launch', () => { throw Error('派发失败'); });
  assert.throws(() => research.resume(id, '', {byok:{apiKey:'temporary'}}), /派发失败/);
  assert.deepEqual(research.findJob(id), prior);
  assert.deepEqual(JSON.parse(readFileSync(research.filename, 'utf8')), [prior]);
  assert.equal(game.profile.state.researchPoints, before);
  assert.equal(game.profile.state.reservedPoints, 0);
  assert.equal(ledger.runningOrQueuedJobs, 0);
  assert.equal([...ledger.jobs.values()].at(-1).status, 'failed');
  assert.equal(research.runningCount(), 0);
  assert.equal(research.workers.size, 0);
  assert.equal(research.byokCreds.size, 0);
  broken.mock.restore();
  assert.equal(research.resume(id), job);
  await research.cancel(id);
});
