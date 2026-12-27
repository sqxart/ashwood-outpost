import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { closeSync, existsSync, mkdtempSync, openSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { unlockWorlds, prepareTeaching } from './fixtures/progression.mjs';
import { WorldStore } from '../src/store.mjs';
import { StreamingWorld, registerWorldSystems } from '../src/world.mjs';
import { SessionHub } from '../src/session-hub.mjs';
import { checkBeaconGate, clearSimSystems, listSimSystems } from '../src/sim-hooks.mjs';
import { ENCOUNTER_SYSTEM_ID } from '../src/encounters.mjs';
import { maintenanceManager } from '../src/maintenance-agent.mjs';
import {
  GENERATOR_VERSION,
  GENERATOR_VERSION_V2,
  GENERATOR_VERSION_V4,
  structuresFor,
  terrainAt,
  terrainVertices,
} from '../src/generator.mjs';
import { chunkOptionsForWorld, worldKindFor } from '../src/missions.mjs';
import { RELIC_CATALOG } from '../src/relics.mjs';
import { buildEnemyModel, buildPropModel, registerModelEnhancer } from '../public/models.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

async function waitFor(predicate, label, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await predicate();
    if (value) return value;
    await sleep(40);
  }
  throw new Error(`等待超时：${label}`);
}

/** 递归收集目录下全部文件，扫描是否出现明文凭据。 */
function collectAllFiles(dir, out = []) {
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) collectAllFiles(full, out);
    else out.push(full);
  }
  return out;
}

/** 完成核心上挂载的三种遭遇门禁之一。 */
function clearCoreEncounter(game, core) {
  const enc = core.encounter;
  assert.ok(enc && enc.state === 'active', '核心应先进入激活态遭遇');
  if (enc.kind === 'hold') {
    for (let i = 0; i < 320 && enc.state !== 'cleared'; i++) {
      for (const enemy of game.runtime.enemies) enemy.hp = 0;
      game.runtime.player.hp = game.runtime.player.maxHp;
      game.setInput({ x: 0, y: 0 });
      game.tick(0.1);
    }
  } else if (enc.kind === 'prism-seal') {
    for (const id of enc.sealIds || []) {
      const seal = game.runtime.props.find(p => p.id === id);
      if (seal) seal.hp = 0;
    }
    game.setInput({ x: 0, y: 0 });
    game.tick(0.05);
  } else if (enc.kind === 'defector') {
    const boss = game.runtime.enemies.find(e => e.id === enc.defectorId);
    if (boss) boss.hp = 0;
    game.setInput({ x: 0, y: 0 });
    game.tick(0.05);
  }
  assert.equal(enc.state, 'cleared', `遭遇 ${enc.kind} 应已清除`);
}

test('三模式 worldKind 隔离透传与旧存档兼容（trial / raid / persistent）', t => {
  clearSimSystems();
  t.after(() => clearSimSystems());
  const dir = mkdtempSync(join(tmpdir(), 'ashwood-wave35-modes-'));
  const store = new WorldStore(join(dir, 'worlds.sqlite'));
  t.after(() => {
    if (store.db.isOpen) store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const game = new StreamingWorld(store, { startTier: 3 });
  unlockWorlds(game);

  // 1. 试炼模式（trial）
  assert.equal(worldKindFor({ id: 'T1' }), 'trial');
  game.startMission('T1');
  const snapT1 = game.snapshot();
  assert.equal(snapT1.world.kind, 'trial');
  assert.equal(snapT1.world.version, GENERATOR_VERSION_V4);
  assert.deepEqual(snapT1.world.ruinWaypoints, []);
  game.camp();

  // 2. 区域行动（raid）：V2 野外营地 + 3 遗迹，ruinWaypoints 与 raid 结构表严格对齐
  assert.equal(worldKindFor({ id: 'R' }), 'raid');
  game.startMission('R');
  const snapRaid = game.snapshot();
  assert.equal(snapRaid.world.kind, 'raid');
  assert.equal(snapRaid.world.version, GENERATOR_VERSION_V2);
  const raidOpts = chunkOptionsForWorld(game.world);
  assert.deepEqual(raidOpts, { version: GENERATOR_VERSION_V2, worldKind: 'raid', blueprintRev: game.world.blueprint_rev ?? 1 });
  const raidStructs = structuresFor(game.world.seed, { ...raidOpts, blueprint: game.worldBlueprint });
  const persistStructs = structuresFor(game.world.seed, { version: GENERATOR_VERSION_V2, worldKind: 'persistent', blueprint: game.worldBlueprint });
  assert.equal(snapRaid.world.ruinWaypoints.length, 3);
  for (const wp of snapRaid.world.ruinWaypoints) {
    const struct = raidStructs.find(s => s.id === wp.id);
    const core = struct?.anchors.find(a => a.id.endsWith(':device-core'));
    assert.ok(core, `${wp.id} 应在 raid 结构表中命中核心`);
    assert.equal(wp.x, core.x);
    assert.equal(wp.y, core.y);
  }
  assert.equal(raidStructs[0].id, 'field-camp');
  assert.equal(persistStructs[0].id, 'outpost');
  assert.notEqual(raidStructs, persistStructs);
  // 地形函数透传与未传兼容
  const vRaid = terrainVertices(game.world.seed, 0, 0, raidOpts);
  const vLegacy = terrainVertices(game.world.seed, 0, 0);
  const vLegacyExplicit = terrainVertices(game.world.seed, 0, 0, { version: GENERATOR_VERSION, worldKind: 'persistent' });
  assert.deepEqual(vLegacy, vLegacyExplicit);
  assert.equal(vRaid.length, vLegacy.length);
  const tLegacy = terrainAt(42, 16, 16);
  assert.deepEqual(tLegacy, terrainAt(42, 16, 16, { version: GENERATOR_VERSION, worldKind: 'persistent' }));
  game.camp();

  // 3. 持久世界（persistent）
  game.create('A', '前哨 A', 'persist-seed','',{version:GENERATOR_VERSION_V2});
  const snapA = game.snapshot();
  assert.equal(snapA.world.kind, 'persistent');
  assert.equal(snapA.world.version, GENERATOR_VERSION_V2);
  assert.equal(chunkOptionsForWorld({ id: 'A' }).worldKind, 'persistent');
  assert.equal(game.runtime.space.terrainOptions.worldKind, 'persistent');
  game.camp();
});

test('checkBeaconGate 拦截/清除、挑战箱防重结算与清核圣物抉择', async t => {
  clearSimSystems();
  const prevMaintenanceRunner = maintenanceManager.runner;
  maintenanceManager.runner = async () => { throw new Error('offline-test-stub'); };
  t.after(async () => {
    maintenanceManager.runner = prevMaintenanceRunner;
    clearSimSystems();
  });
  registerWorldSystems();
  assert.ok(listSimSystems().some(s => s.id === ENCOUNTER_SYSTEM_ID));

  const dir = mkdtempSync(join(tmpdir(), 'ashwood-wave35-enc-'));
  const store = new WorldStore(join(dir, 'worlds.sqlite'));
  t.after(() => {
    if (store.db.isOpen) store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const game = new StreamingWorld(store, { startTier: 3 });
  game.setDifficulty('standard');
  unlockWorlds(game);

  // 普通试炼信标不受遗迹遭遇门禁拦截
  game.startMission('T1');
  const t1Beacon = game.runtime.props.find(p => p.kind === 'beacon');
  assert.equal(checkBeaconGate(game.runtime, t1Beacon, { profile: game.profile, world: game.world }), null);
  game.camp();

  // 区域行动遗迹核心触发 checkBeaconGate
  game.startMission('R');
  const structs = structuresFor(game.world.seed, { version: GENERATOR_VERSION_V2, worldKind: 'raid', blueprint: game.worldBlueprint });
  const obs = structs.find(s => s.id === 'ruin-observatory');
  const coreAnchor = obs.anchors.find(a => a.id.endsWith(':device-core'));
  prepareTeaching(game);
  Object.assign(game.runtime.player, { x: coreAnchor.x, y: coreAnchor.y, z: coreAnchor.z, surfaceId: coreAnchor.surfaceId, layer: coreAnchor.layer });
  game.syncChunks();
  for (const enemy of game.runtime.enemies) enemy.hp = 0;

  game.activate();
  const liveCore = game.runtime.props.find(p => p.id === coreAnchor.id);
  assert.equal(liveCore.active, false);
  assert.equal(liveCore.encounter.state, 'active');
  const blockedSnap = game.snapshot();
  assert.equal(blockedSnap.combat.props.find(p => p.id === coreAnchor.id).encounter.state, 'active');
  assert.equal(blockedSnap.world.ruinWaypoints.find(w => w.id === 'ruin-observatory').encounter.state, 'active');

  clearCoreEncounter(game, liveCore);
  for (const enemy of game.runtime.enemies) enemy.hp = 0;
  game.activate();
  assert.equal(liveCore.active, true);
  assert.ok(game.profile.state.relics.pendingChoices.length >= 1, '点亮遗迹核心应派发待选战术圣物');

  // 挑战箱联动防重结算：不叠加通用 crate 奖励、二次 tick 不重发
  for (const existing of game.runtime.props) if (existing.kind === 'crate') existing.salvaged = true;
  for (const existing of game.runtime.enemies) existing.salvaged = true;
  const p = game.runtime.player;
  const chest = {
    id: 'glue-test-chest',
    kind: 'crate',
    name: '噬法挑战宝箱',
    challengeChest: true,
    hp: 0,
    maxHp: 24,
    x: p.x + 1.5,
    y: p.y,
    z: p.z,
    surfaceId: p.surfaceId,
    layer: p.layer,
  };
  game.runtime.props.push(chest);
  const rpBefore = game.profile.state.researchPoints;
  const salvageBefore = game.profile.state.salvage;
  const pendingBefore = game.profile.state.relics.pendingChoices.length;
  game.setInput({ x: 0, y: 0 });
  game.tick(0.05);
  game.setInput({ x: 0, y: 0 });
  game.tick(0.05);
  assert.equal(game.profile.state.researchPoints, rpBefore + 8);
  assert.equal(game.profile.state.salvage, salvageBefore + 12);
  assert.equal(game.profile.state.relics.pendingChoices.length, pendingBefore + 1);
  assert.equal(chest.chestState, 'claimed');
  assert.equal(chest.salvaged, true);
  assert.match(game.message, /噬法挑战宝箱/);
  await Promise.allSettled([...(maintenanceManager.jobs.get(game.runtime)?.values() || [])].map(j => j.promise));
  game.camp();
});

test('HTTP 圣物三选一与装备路由、Origin 403 拦截、属性刷新及 SQLite 持久化', { timeout: 25000 }, async t => {
  clearSimSystems();
  t.after(() => clearSimSystems());

  const dir = mkdtempSync(join(tmpdir(), 'ashwood-wave35-relic-http-'));
  const dbPath = join(dir, 'worlds.sqlite');
  let seedStore = new WorldStore(dbPath);
  const seedGame = new StreamingWorld(seedStore, { startTier: 4 });
  seedGame.create('A', '圣物试验前哨', 'relic-seed');
  // 注入两份待选圣物以覆盖选泽、自动装备、卸下、批设超限及重载持久化
  const c1 = seedGame.profile.offerRelicChoice('run-http-1', 'ruin-observatory', 'seed-1');
  const c2 = seedGame.profile.offerRelicChoice('run-http-2', 'ruin-skybridge', 'seed-2');
  // 找到一件包含数值加成的圣物，以便验证运行时属性实时刷新
  const statChoice = [c1, c2].find(c => c.options.some(o => o.modifiers?.maxHpBonus || o.modifiers?.maxManaBonus || o.modifiers?.cooldownScale || o.modifiers?.manaRegenScale || o.modifiers?.elementDamageMult)) || c1;
  const statOpt = statChoice.options.find(o => o.modifiers?.maxHpBonus || o.modifiers?.maxManaBonus || o.modifiers?.cooldownScale || o.modifiers?.manaRegenScale || o.modifiers?.elementDamageMult) || statChoice.options[0];
  seedGame.save();
  seedGame.camp();
  seedStore.close();

  const startChild = async logName => {
    const log = join(dir, logName);
    const fd = openSync(log, 'w');
    let child;
    try {
      child = spawn(process.execPath, ['server.mjs'], {
        cwd: root,
        windowsHide: true,
        stdio: ['ignore', fd, fd],
        env: { ...process.env, LAYERS_PORT: '0', LAYERS_DATA_DIR: dir, ASHWOOD_MULTIUSER: '0', ASHWOOD_START_TIER: '4' },
      });
    } finally {
      closeSync(fd);
    }
    let port;
    await waitFor(() => {
      if (child.exitCode !== null) throw new Error(readFileSync(log, 'utf8'));
      port = readFileSync(log, 'utf8').match(/Layers ready: http:\/\/[^:]+:(\d+)/)?.[1];
      return port;
    }, `圣物测试服务启动(${logName})`);
    return { child, base: `http://127.0.0.1:${port}` };
  };

  let proc = await startChild('server-1.log');
  t.after(async () => {
    if (proc?.child?.pid && proc.child.exitCode === null) {
      const done = once(proc.child, 'exit');
      proc.child.kill('SIGKILL');
      await done;
    }
    rmSync(dir, { recursive: true, force: true });
  });

  // 先进入世界以便验证世界内属性实时刷新
  const enterRes = await fetch(`${proc.base}/api/enter`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: proc.base },
    body: JSON.stringify({ id: 'A' }),
  });
  assert.equal(enterRes.status, 200);
  const beforeState = await (await fetch(`${proc.base}/api/state`)).json();
  const baseMaxHp = beforeState.world.maxHp;
  const baseMaxMana = beforeState.world.maxMana;

  // 非法跨源 Origin 拦截返回 403
  const evilRes = await fetch(`${proc.base}/api/relic-choose`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: 'https://evil.example' },
    body: JSON.stringify({ choiceId: statChoice.choiceId, relicId: statOpt.id }),
  });
  assert.equal(evilRes.status, 403);

  // 同源请求选择圣物并自动装备
  const chooseRes = await fetch(`${proc.base}/api/relic-choose`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: proc.base },
    body: JSON.stringify({ choiceId: statChoice.choiceId, relicId: statOpt.id, autoEquip: true }),
  });
  assert.equal(chooseRes.status, 200);
  const chooseJson = await chooseRes.json();
  assert.equal(chooseJson.ok, true);
  assert.ok(chooseJson.relics.equipped.includes(statOpt.id));

  const afterChooseState = await (await fetch(`${proc.base}/api/state`)).json();
  assert.ok(afterChooseState.profile.relics.owned.some(r => r.id === statOpt.id));
  if (statOpt.modifiers?.maxHpBonus) {
    assert.equal(afterChooseState.world.maxHp, baseMaxHp + statOpt.modifiers.maxHpBonus);
  }
  if (statOpt.modifiers?.maxManaBonus) {
    assert.equal(afterChooseState.world.maxMana, baseMaxMana + statOpt.modifiers.maxManaBonus);
  }
  assert.deepEqual(afterChooseState.world.bonuses, afterChooseState.profile.staticModifiers);

  // 卸下圣物后上限恢复，尝试超 3 槽批量装备被拒绝 400
  const unequipRes = await fetch(`${proc.base}/api/relic-equip`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: proc.base },
    body: JSON.stringify({ relicId: statOpt.id, equip: false }),
  });
  assert.equal(unequipRes.status, 200);
  const afterUnequipState = await (await fetch(`${proc.base}/api/state`)).json();
  assert.equal(afterUnequipState.world.maxHp, baseMaxHp);
  assert.equal(afterUnequipState.world.maxMana, baseMaxMana);

  const reequipRes = await fetch(`${proc.base}/api/relic-equip`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: proc.base },
    body: JSON.stringify({ relicId: statOpt.id, equip: true }),
  });
  assert.equal(reequipRes.status, 200);

  const overLimitRes = await fetch(`${proc.base}/api/relic-equip`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: proc.base },
    body: JSON.stringify({ ids: RELIC_CATALOG.slice(0, 4).map(r => r.id) }),
  });
  assert.equal(overLimitRes.status, 400);

  // 关闭服务并重启，验证 SQLite 持久化
  const done1 = once(proc.child, 'exit');
  proc.child.kill('SIGTERM');
  await done1;
  proc = await startChild('server-2.log');

  const reloadedState = await (await fetch(`${proc.base}/api/state`)).json();
  assert.ok(reloadedState.profile.relics.owned.some(r => r.id === statOpt.id));
  assert.ok(reloadedState.profile.relics.equipped.includes(statOpt.id));
});

test('BYOK 网关多用户隔离：配额与预算豁免、SSRF 400 脱敏拒绝及零落盘扫描', { timeout: 25000 }, async t => {
  clearSimSystems();
  t.after(() => clearSimSystems());

  // 1. SessionHub 集成测试：配额耗尽后公池拒签，BYOK 在 start 与 resume 上均豁免且 runner 收到内存凭据，磁盘零落盘
  const hubDir = mkdtempSync(join(tmpdir(), 'ashwood-wave35-byok-hub-'));
  const oldQuota = process.env.ASHWOOD_FREE_AI_QUOTA;
  const oldJobBudget = process.env.ASHWOOD_DAILY_JOB_BUDGET;
  process.env.ASHWOOD_FREE_AI_QUOTA = '0';
  process.env.ASHWOOD_DAILY_JOB_BUDGET = '0';

  const seenWorkerByok = [];
  let failOnce = true;
  const hub = new SessionHub({
    directory: hubDir,
    startTier: 2,
    researchOptions: {
      runner: async workerData => {
        seenWorkerByok.push(structuredClone(workerData.byok || null));
        if (failOnce) {
          failOnce = false;
          const err = new Error(`upstream error ${workerData.byok?.apiKey || ''} @ ${workerData.byok?.baseUrl || ''}`);
          err.generationId = 'gen-byok-resume-1';
          throw err;
        }
        return {
          candidate: {
            id: 'generated-gen-byok-resume-1',
            generationId: 'gen-byok-resume-1',
            name: 'BYOK 星弧弹',
            description: '发射稳定火球测试术式',
            manaCost: 14,
            cooldown: 2,
            duration: 1,
            spaceVersion: 2,
            source: "function step(v,e,m){return {ops:e.type==='cast'?[{type:'burst',x:v.target.x,y:v.target.y,radius:1.2,damage:4,element:'fire'}]:[],memory:m}}",
          },
          summary: '试演通过',
        };
      },
    },
  });
  t.after(async () => {
    if (oldQuota === undefined) delete process.env.ASHWOOD_FREE_AI_QUOTA;
    else process.env.ASHWOOD_FREE_AI_QUOTA = oldQuota;
    if (oldJobBudget === undefined) delete process.env.ASHWOOD_DAILY_JOB_BUDGET;
    else process.env.ASHWOOD_DAILY_JOB_BUDGET = oldJobBudget;
    await hub.shutdown();
    rmSync(hubDir, { recursive: true, force: true });
  });

  const identified = await hub.identify(undefined, { write: true, ip: '198.51.100.10' });
  const fakeByok = {
    baseUrl: 'https://gateway.example.com',
    apiKey: 'sk-test-byok-only-placeholder-987654',
    model: 'test-model-byok',
  };

  await hub.withSession(identified.handle.key, async h => {
    // 无 BYOK 受日预算=0 拦阻
    assert.throws(() => h.ledger.begin('research', { id: 'no-byok-1', byok: false }), /配额已用尽/);

    // 携带 BYOK 开始研发并豁免配额（首轮模拟带 generationId 失败以便测续作）
    const id1 = 'byok-job-1';
    const reserved = h.game.profile.reserveResearch('create', '火球测试', id1);
    h.ledger.begin('research', { id: id1, byok: true });
    h.research.start({ request: '发射一枚紧凑型火球术', mode: 'create' }, null, { tier: 2, reserved, id: id1, byok: fakeByok });

    await waitFor(() => h.research.findJob(id1)?.status === 'failed', 'BYOK 首轮失败以准备续作');
    assert.equal(seenWorkerByok.length, 1);
    assert.deepEqual(seenWorkerByok[0], fakeByok);
    assert.ok(!h.research.findJob(id1).error.includes(fakeByok.apiKey), '错误信息必须脱敏 apiKey');
    assert.ok(!h.research.findJob(id1).error.includes('gateway.example.com'), '错误信息必须脱敏 baseUrl');

    // 续作（resume）再次带 BYOK 豁免公池预算与游客限额，成功生成
    h.research.resume(id1, '调整为更稳妥的范围', { byok: fakeByok });
    await waitFor(() => h.research.findJob(id1)?.status === 'ready', 'BYOK 续作完成');
    assert.equal(seenWorkerByok.length, 2);
    assert.deepEqual(seenWorkerByok[1], fakeByok);
  });

  // 全目录扫描：所有落盘文件中严禁存在明文 apiKey 或 baseUrl
  for (const file of collectAllFiles(hubDir)) {
    const content = readFileSync(file);
    assert.equal(content.includes(fakeByok.apiKey), false, `发现 apiKey 落盘泄露：${file}`);
    assert.equal(content.includes('gateway.example.com'), false, `发现 baseUrl 落盘泄露：${file}`);
  }

  // 2. HTTP 多用户服务层：SSRF 与非法 BYOK 头返回脱敏 400
  const httpDir = mkdtempSync(join(tmpdir(), 'ashwood-wave35-byok-http-'));
  const log = join(httpDir, 'server.log'), fd = openSync(log, 'w');
  let child;
  try {
    child = spawn(process.execPath, ['server.mjs'], {
      cwd: root,
      windowsHide: true,
      stdio: ['ignore', fd, fd],
      env: {
        ...process.env,
        LAYERS_PORT: '0',
        LAYERS_DATA_DIR: httpDir,
        ASHWOOD_USAGE_DIR: httpDir,
        ASHWOOD_MULTIUSER: '1',
        ASHWOOD_START_TIER: '4',
        ASHWOOD_FREE_AI_QUOTA: '0',
        ASHWOOD_DAILY_JOB_BUDGET: '0',
      },
    });
  } finally {
    closeSync(fd);
  }
  t.after(async () => {
    if (child?.pid && child.exitCode === null) {
      const done = once(child, 'exit');
      child.kill('SIGKILL');
      await done;
    }
    rmSync(httpDir, { recursive: true, force: true });
  });

  let port;
  await waitFor(() => {
    if (child.exitCode !== null) throw new Error(readFileSync(log, 'utf8'));
    port = readFileSync(log, 'utf8').match(/Layers ready: http:\/\/[^:]+:(\d+)/)?.[1];
    return port;
  }, '多用户 BYOK 服务启动');
  const base = `http://127.0.0.1:${port}`;

  const initRes = await fetch(`${base}/api/create`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: base },
    body: JSON.stringify({ id: 'A', name: 'BYOK测试世界', seed: 'byok-http' }),
  });
  assert.equal(initRes.status, 200);
  const cookie = initRes.headers.get('set-cookie').split(';')[0];

  for (const badUrl of [
    'http://gateway.example.com',
    'https://127.0.0.1',
    'https://10.0.0.8',
    'https://169.254.169.254',
    'https://localhost',
    'https://[::1]',
  ]) {
    const res = await fetch(`${base}/api/research`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: base,
        Cookie: cookie,
        'X-Ashwood-Byok-Base-Url': badUrl,
        'X-Ashwood-Byok-Api-Key': 'sk-test-ssrf-check-0000',
        'X-Ashwood-Byok-Model': 'test-model',
      },
      body: JSON.stringify({ request: '召唤一道安全的微光飞弹', mode: 'create' }),
    });
    assert.equal(res.status, 400, `${badUrl} 应被拒绝返回 400`);
    const body = await res.json();
    assert.ok(typeof body.error === 'string' && body.error.length > 0 && body.error !== '请求无效', `${badUrl} 应返回清晰脱敏提示`);
    assert.equal(body.error.includes('sk-test-ssrf-check-0000'), false);
  }
});

test('S1 美术 manifest.json 15 槽全激活校验与模型槽位映射', t => {
  const manifestPath = join(root, 'public/assets/models/manifest.json');
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  const expectedSlots = Object.entries(manifest.slots)
    .filter(([, slot]) => slot.channel === 'existing')
    .map(([slot]) => slot);
  assert.equal(expectedSlots.length, 15);

  for (const slot of expectedSlots) {
    const entry = manifest.slots[slot];
    assert.ok(entry, `manifest 应包含槽位 ${slot}`);
    assert.notEqual(entry.enabled, false, `槽位 ${slot} 不应被禁用`);
    const rel = String(entry.url || '').replace(/^\/+/, '');
    const glbPath = join(root, 'public', rel);
    assert.ok(existsSync(glbPath), `${slot} 对应模型文件应存在：${glbPath}`);
    const size = statSync(glbPath).size;
    assert.ok(size > 1024, `${slot} 模型文件不应为空：${size}`);
    const magic = readFileSync(glbPath).subarray(0, 4).toString('ascii');
    assert.equal(magic, 'glTF', `${slot} 应为合法 GLB 文件头`);
  }

  // 验证 models.mjs 槽位分配能识别挑战箱、流亡术士与腐菌孢巢
  const seenKinds = [];
  registerModelEnhancer((_g, meta) => seenKinds.push(meta.kind));
  t.after(() => registerModelEnhancer(null));
  buildPropModel({ id: 'chest-1', kind: 'crate', challengeChest: true, hp: 10, maxHp: 10 });
  buildPropModel({ id: 'crate-1', kind: 'crate', hp: 10, maxHp: 10 });
  buildPropModel({ id: 'nest-1', kind: 'spore-nest', radius: 5 });
  buildEnemyModel({ id: 'def-1', kind: 'defector', elite: true, hp: 120, maxHp: 120 });
  assert.deepEqual(seenKinds, ['cursed-chest', 'crate', 'spore-nest', 'defector']);
});
