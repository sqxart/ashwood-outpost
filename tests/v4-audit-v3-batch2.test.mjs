import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, openSync, closeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { DatabaseSync } from 'node:sqlite';
import { StreamingWorld, registerWorldSystems } from '../src/world.mjs';
import { WorldStore } from '../src/store.mjs';
import { listSimSystems, unregisterSimSystem } from '../src/sim-hooks.mjs';
import { damage } from '../world.mjs';
import { GENERATOR_VERSION_V3 } from '../src/generator.mjs';
import { stopTestChild } from './verify-process.mjs';

const cleanupStacks = new WeakMap();

/** 注册逆序清理回调，保证在删除临时目录前先停止子进程、关闭 SQLite 并卸载临时系统。 */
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

function tempDir(t, prefix = 'ashwood-v3-b2-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  pushCleanup(t, () => {
    rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

test('P1-06: 后台 paused:true 与无按键心跳不刷新空闲计时，300s 返营并允许新玩家驱逐占座', async t => {
  const dir = tempDir(t);
  const clockFile = join(dir, 'clock-offset.txt');
  writeFileSync(clockFile, '0', 'utf8');
  const setClockOffset = ms => writeFileSync(clockFile, String(ms), 'utf8');

  const serverEntry = join(dir, 'fake-clock-server.mjs');
  writeFileSync(serverEntry, `
    import { readFileSync } from 'node:fs';
    const realNow = Date.now.bind(Date);
    Date.now = () => realNow() + Number(readFileSync(${JSON.stringify(clockFile)}, 'utf8') || 0);
    await import(${JSON.stringify(new URL('../server.mjs', import.meta.url).href)});
  `);

  const log = join(dir, 'srv.log');
  const fd = openSync(log, 'w');
  let child;
  try {
    child = spawn(process.execPath, [serverEntry], {
      stdio: ['ignore', fd, fd],
      windowsHide: true,
      env: {
        ...process.env,
        ASHWOOD_BIND: '127.0.0.1',
        LAYERS_PORT: '0',
        LAYERS_DATA_DIR: dir,
        ASHWOOD_USAGE_DIR: dir,
        ASHWOOD_MULTIUSER: '1',
        ASHWOOD_START_TIER: '4',
        ASHWOOD_MAX_ACTIVE: '1',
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

  const makeClient = () => {
    let cookie = '';
    return async (path, body) => {
      const res = await fetch(base + '/api/' + path, {
        method: body !== undefined ? 'POST' : 'GET',
        headers: {
          Origin: base,
          ...(cookie ? { Cookie: cookie } : {}),
          ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });
      const sc = res.headers.get('set-cookie');
      if (sc) cookie = sc.split(';')[0];
      return { status: res.status, data: await res.json() };
    };
  };

  // 1) 玩家 A 进入世界并通过首个真实移动 claim 控制权
  const clientA = makeClient();
  const createA = await clientA('create', { id: 'A', name: 'A', seed: 'p106-a' });
  assert.equal(createA.status, 200);
  const s0 = await clientA('state');
  const epochA = s0.data.movement.epoch;
  const baseSessionA = s0.data.movement.session;
  let seqA = 1;
  let revA = 1;
  const claimRes = await clientA('input', {
    x: 1, y: 0, inputRevision: revA++,
    movement: {
      epoch: epochA,
      session: 'tab-a',
      baseSession: baseSessionA,
      claim: true,
      seqBase: 1,
      ack: 0,
      commands: [{ seq: seqA++, dt: 0.033, x: 1, y: 0, sprint: false }],
    },
  });
  assert.equal(claimRes.status, 200);
  assert.equal(claimRes.data.inputAccepted, true);

  // 2) 先在 300s 窗口内分 4 轮推进至 +244 秒，每轮发后台 paused:true 与静止无按键包，确认返回 inputAccepted:true 且仍在世界内
  let offset = 0;
  for (let round = 0; round < 6; round++) {
    offset += 61_000;
    setClockOffset(offset);
    await delay(80);
    const r1 = await clientA('input', {
      inputRevision: revA++,
      paused: true,
      movement: {
        epoch: epochA,
        session: 'tab-a',
        seqBase: seqA,
        ack: seqA - 1,
        commands: [{ seq: seqA++, dt: 0.033, x: 0, y: 0, sprint: false }],
      },
    });
    assert.equal(r1.status, 200);
    assert.equal(r1.data.ok, true);

    const r2 = await clientA('input', {
      x: 0, y: 0, sprint: false,
      inputRevision: revA++,
      movement: {
        epoch: epochA,
        session: 'tab-a',
        seqBase: seqA,
        ack: seqA - 1,
        commands: [{ seq: seqA++, dt: 0.033, x: 0, y: 0, sprint: false }],
      },
    });
    assert.equal(r2.status, 200);
    assert.equal(r2.data.ok, true);
    if (offset < 300_000) {
      assert.equal(r1.data.inputAccepted, true);
      assert.equal(r2.data.inputAccepted, true);
    }
    await delay(80);
  }

  // 超过 300 秒无真实操作后应自动返营，且玩家 B 能正常驱逐玩家 A 创建世界 B
  const sAfterIdle = await clientA('state');
  assert.equal(sAfterIdle.data.location, 'camp');
  assert.equal(sAfterIdle.data.world, null);

  const clientB = makeClient();
  const createB = await clientB('create', { id: 'B', name: 'B', seed: 'p106-b' });
  assert.equal(createB.status, 200, JSON.stringify(createB.data));

  // 3) 对玩家 B 周期发送真实移动、attack、dash、cast 覆盖总共 > 600s，验证健康活跃会话持续在线且不放行玩家 C
  const sB0 = await clientB('state');
  const epochB = sB0.data.movement.epoch;
  const baseSessionB = sB0.data.movement.session;
  const realMove = await clientB('input', {
    x: 0, y: 1, inputRevision: 1,
    movement: {
      epoch: epochB, session: 'tab-b', baseSession: baseSessionB, claim: true, seqBase: 1, ack: 0,
      commands: [{ seq: 1, dt: 0.033, x: 0, y: 1, sprint: false }],
    },
  });
  assert.equal(realMove.data.inputAccepted, true);

  for (const [path, body] of [
    ['attack', { x: 17, y: 29 }],
    ['dash', { x: 1, y: 0, movement: { epoch: epochB, session: 'tab-b', seqBase: 2, ack: 1, commands: [{ seq: 2, dt: 0.033, x: 1, y: 0, dash: { x: 1, y: 0 } }] } }],
    ['cast', { slot: 'q', target: { x: 17, y: 29, z: 0, surfaceId: 'terrain' } }],
  ]) {
    offset += 210_000;
    setClockOffset(offset);
    await delay(60);
    const act = await clientB(path, body);
    assert.equal(act.status, 200);
    assert.equal(act.data.inputAccepted, true);
    await delay(60);
    const curB = await clientB('state');
    assert.equal(curB.data.location, 'world', `${path} 后应仍留在世界内`);
  }

  const clientC = makeClient();
  const createC = await clientC('create', { id: 'C', name: 'C', seed: 'p106-c' });
  assert.equal(createC.status, 503);
});

test('P1-07: 已毁与到期图腾不跨块复活，保存故障保留待删记录并在重试后从 SQLite 彻底删除同时保留休眠活实体', async t => {
  const prevSystems = new Set(listSimSystems().map(s => s.id));
  registerWorldSystems();
  pushCleanup(t, () => {
    for (const s of listSimSystems()) if (!prevSystems.has(s.id)) unregisterSimSystem(s.id);
  });

  const dir = tempDir(t);
  const dbPath = join(dir, 'worlds.sqlite');
  let store = new WorldStore(dbPath);
  pushCleanup(t, () => { if (store?.db?.isOpen) store.close(); });

  let game = new StreamingWorld(store, { startTier: 4 });
  game.create('W1', '图腾持久世界', 'seed-totem-p107', '', { version: GENERATOR_VERSION_V3 });

  // 前往 (5,0) 区块生成并持久化一个休眠标记箱体实体，随后折返出生区使 (5,0) 卸载休眠
  Object.assign(game.runtime.player, { x: 176, y: 29, z: 0, surfaceId: 'terrain' });
  game.syncChunks();
  const farCrate = game.runtime.props.find(e => e.kind === 'crate' && Math.floor(e.x / 32) === 5)
    || (() => {
      const c = { id: 'dormant-crate-5-0', kind: 'crate', name: '远端箱', x: 176, y: 27, z: 0, surfaceId: 'terrain', hp: 18, maxHp: 18 };
      game.runtime.props.push(c);
      return c;
    })();
  farCrate.hp = 11;
  game.save();

  Object.assign(game.runtime.player, { x: 16, y: 29, z: 0, surfaceId: 'terrain' });
  game.syncChunks();
  assert.equal(game.runtime.props.some(e => e.id === farCrate.id), false, '远处活实体应在折返后从内存卸载');

  // 放置两个 24 HP 图腾并保存进 SQLite
  const w = game.runtime;
  const killedTotem = { id: 'totem-killed', kind: 'decoy', name: '诱饵图腾甲', x: 18, y: 28, z: 0, surfaceId: 'terrain', hp: 24, maxHp: 24, until: w.time + 20, team: 'hero' };
  const expiredTotem = { id: 'totem-expired', kind: 'decoy', name: '诱饵图腾乙', x: 19, y: 28, z: 0, surfaceId: 'terrain', hp: 24, maxHp: 24, until: w.time + 0.01, team: 'hero' };
  w.props.push(killedTotem, expiredTotem);
  assert.equal(game.save(), true);

  const countTotems = s => s.db.prepare("SELECT id FROM entities WHERE world_id='W1' AND id IN ('totem-killed','totem-expired')").all();
  assert.equal(countTotems(store).length, 2);

  // 击毁甲并推进一帧使甲被移除、乙到期移除
  damage(w, killedTotem, 24, { team: 'enemy', element: 'fire' });
  assert.equal(killedTotem.hp, 0);
  game.setInput({});
  game.tick(1 / 30);
  assert.equal(w.props.some(e => e.id === 'totem-killed' || e.id === 'totem-expired'), false);
  assert.deepEqual(new Set(w.removedEntityIds), new Set(['totem-killed', 'totem-expired']));

  // 注入删除触发器故障，验证保存事务回滚后 removedEntityIds 保留且不误从区块加载复活；撤回故障后再保存能彻底从 SQLite 删除
  store.db.exec("CREATE TRIGGER deny_totem_del BEFORE DELETE ON entities WHEN OLD.id='totem-killed' BEGIN SELECT RAISE(ABORT,'实体删除故障'); END");
  assert.throws(() => game.save(), /实体删除故障/);
  assert.deepEqual(new Set(game.runtime.removedEntityIds), new Set(['totem-killed', 'totem-expired']));
  assert.equal(countTotems(store).length, 2);

  store.db.exec('DROP TRIGGER deny_totem_del');
  assert.equal(game.save(), true);
  assert.equal(game.runtime.removedEntityIds, undefined);
  assert.equal(countTotems(store).length, 0);

  // 未手动 save() 时若图腾已移除并走去远处跨块同步（syncChunks 内部保存）再折返，依然彻底消失
  const thirdTotem = { id: 'totem-cross', kind: 'decoy', name: '诱饵图腾丙', x: 18, y: 28, z: 0, surfaceId: 'terrain', hp: 24, maxHp: 24, until: game.runtime.time + 0.01, team: 'hero' };
  game.runtime.props.push(thirdTotem);
  assert.equal(game.save(), true);
  game.setInput({});
  game.tick(1 / 30);
  Object.assign(game.runtime.player, { x: 176, y: 29, z: 0, surfaceId: 'terrain' });
  game.syncChunks();
  Object.assign(game.runtime.player, { x: 16, y: 29, z: 0, surfaceId: 'terrain' });
  game.syncChunks();
  assert.equal(game.runtime.props.some(e => e.id === 'totem-killed' || e.id === 'totem-expired' || e.id === 'totem-cross'), false);

  // 返营重进以及重建 StreamingWorld 后，两只图腾均不再出现，同时休眠 (5,0) 的箱子完好保留
  game.camp();
  game.enter('W1');
  assert.equal(game.runtime.props.some(e => e.id === 'totem-killed' || e.id === 'totem-expired'), false);
  game.save();
  store.close();

  store = new WorldStore(dbPath);
  game = new StreamingWorld(store, { startTier: 4 });
  assert.equal(game.world.id, 'W1');
  assert.equal(game.runtime.props.some(e => e.id === 'totem-killed' || e.id === 'totem-expired'), false);
  Object.assign(game.runtime.player, { x: 176, y: 29, z: 0, surfaceId: 'terrain' });
  game.syncChunks();
  const reloadedCrate = game.runtime.props.find(e => e.id === farCrate.id);
  assert.ok(reloadedCrate, '休眠区块的存活实体应完整保留');
  assert.equal(reloadedCrate.hp, 11);
});

test('P1-08: T3 受棱镜保护靶卫免死不触发击杀或补给掉落，仅折射光束击杀时正常结算；嵌套致死归属唯一', t => {
  const prevSystems = new Set(listSimSystems().map(s => s.id));
  registerWorldSystems();
  pushCleanup(t, () => {
    for (const s of listSimSystems()) if (!prevSystems.has(s.id)) unregisterSimSystem(s.id);
  });

  const store = new WorldStore(':memory:');
  pushCleanup(t, () => { if (store.db.isOpen) store.close(); });
  const game = new StreamingWorld(store, { startTier: 4, emptyLibrary: true });
  game.startMission('T3');

  const w = game.runtime;
  const target = w.enemies.find(e => e.prismTarget === true);
  assert.ok(target, 'T3 应存在棱镜对岸靶卫');
  assert.equal(target.hp, 6);

  const kills0 = w.stats.kills;
  const drops0 = w.drops.length;
  for (let i = 0; i < 3; i++) {
    damage(w, target, 100, { team: 'hero', element: 'fire', abilityId: 'test-direct' });
    assert.equal(target.hp, 6, '普通伤害命中受保护靶卫应立即恢复血量');
    assert.equal(w.stats.kills, kills0);
    assert.equal(w.drops.length, drops0);
  }
  assert.equal(w.effects.filter(ef => ef.kind === 'defeat').length, 0);

  // 仅当折射光束击中时真正死亡，且只产生 1 次击杀与 1 份补给
  damage(w, target, 100, { team: 'hero', kind: 'refract-beam', element: 'lightning' });
  assert.ok(target.hp <= 0);
  assert.equal(w.stats.kills, kills0 + 1);
  assert.equal(w.drops.length, drops0 + 1);
  assert.equal(w.effects.filter(ef => ef.kind === 'defeat').length, 1);

  // 嵌套致死验证：T2 fallOutKill 敌人在外层非致死伤害下于 onDamage 内部嵌套跌落致死，应且只算 1 次击杀
  game.camp();
  game.startMission('T2');
  const w2 = game.runtime;
  const fallEnemy = { id: 'fall-guard', kind: 'rusher', name: '悬崖卫兵', x: 10, y: 10, z: 0, surfaceId: 'terrain', hp: 20, maxHp: 20, fallOutKill: true };
  w2.enemies.push(fallEnemy);
  const k2 = w2.stats.kills;
  const d2 = w2.drops.length;
  damage(w2, fallEnemy, 5, { team: 'hero', kind: 'fall' });
  assert.ok(fallEnemy.hp <= 0);
  assert.equal(w2.stats.kills, k2 + 1);
  assert.equal(w2.drops.length, d2 + 1);
});
