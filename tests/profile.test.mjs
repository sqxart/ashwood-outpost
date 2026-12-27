import { prepareTeaching, unlockWorlds } from './fixtures/progression.mjs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { WorldStore } from '../src/store.mjs';
import { StreamingWorld } from '../src/world.mjs';
import { DIFFICULTIES, ECONOMY } from '../src/economy.mjs';
import { Profile } from '../src/profile.mjs';
import { GENERATOR_VERSION_V2, structuresFor } from '../src/generator.mjs';
import { registerEncountersSystem, unregisterEncountersSystem } from '../src/encounters.mjs';
import { listSimSystems } from '../src/sim-hooks.mjs';

const folder=mkdtempSync(join(tmpdir(),'ashwood-profile-'));
const stores=new Set();
/** 跟踪测试连接，确保断言失败时仍能在目录回收前关闭数据库。 */
function openStore(...args){const store=new WorldStore(...args);stores.add(store);return store;}
test.after(()=>{try{for(const store of stores)if(store.db.isOpen)store.close();}finally{rmSync(folder,{recursive:true,force:true});}});
/** 把玩家放到指定节点信标旁（按真实锚点定位）并按 F 点亮。 */
function light(game, node) {
  prepareTeaching(game);
  const beacon = game.runtime.props.find(p => p.id === `outpost:device-${node}`);
  assert.ok(beacon, `应存在 ${node} 信标`);
  Object.assign(game.runtime.player, { x: beacon.x, y: beacon.y + 1.5, z: beacon.z, surfaceId: beacon.surfaceId, layer: beacon.layer });
  game.syncChunks();
  assert.ok(game.nearby(), `${node} 信标应在可激活范围内`);
  game.activate();
}
/** V2 区域行动：解封重力压板、触发并破除遗迹核心遭遇门禁后点亮核心。 */
function lightRaid(game, ruinId) {
  const structures = structuresFor(game.world.seed, { version: GENERATOR_VERSION_V2, worldKind: 'raid', blueprintRev: game.world.blueprint_rev ?? 1, blueprint: game.worldBlueprint });
  const ruin = structures.find(s => s.id === ruinId);
  const core = ruin?.anchors.find(a => a.id.endsWith(':device-core'));
  assert.ok(core, `${ruinId} 应包含遗迹核心`);
  if (core.lockedBy) {
    const pad = ruin.anchors.find(a => a.kind === 'plant-pad');
    assert.ok(pad, `${ruinId} 封印核心应配对古木重力压板`);
    Object.assign(game.runtime.player, { x: pad.x, y: pad.y, z: pad.z, surfaceId: pad.surfaceId, layer: pad.layer });
    game.syncChunks();
    game.runtime.props.push({ id: `totem-${ruinId}`, kind: 'decoy', element: 'plant', hp: 20, until: game.runtime.time + 60, x: pad.x, y: pad.y, z: pad.z, surfaceId: pad.surfaceId });
    game.activateTotemPlates();
  }
  prepareTeaching(game);
  Object.assign(game.runtime.player, { x: core.x, y: core.y, z: core.z, surfaceId: core.surfaceId, layer: core.layer });
  game.syncChunks();
  for (const enemy of game.runtime.enemies) enemy.hp = 0;
  game.activate();
  const liveCore = game.runtime.props.find(p => p.id === core.id);
  assert.ok(liveCore && !liveCore.active && liveCore.encounter?.state === 'active', `${ruinId} 首次激活应被核心遭遇门禁拦截`);
  const enc = liveCore.encounter;
  if (enc.kind === 'hold') {
    for (let i = 0; i < 320 && enc.state !== 'cleared'; i++) {
      for (const enemy of game.runtime.enemies) enemy.hp = 0;
      game.runtime.player.hp = game.runtime.player.maxHp;
      game.setInput({ x: 0, y: 0 });
      game.tick(0.1);
    }
  } else if (enc.kind === 'prism-seal') {
    for (const id of enc.sealIds) {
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
  assert.equal(enc.state, 'cleared', `${ruinId} 遭遇应已清除`);
  for (const enemy of game.runtime.enemies) enemy.hp = 0;
  game.activate();
  assert.equal(liveCore.active, true, `${ruinId} 破除遭遇后应成功点亮`);
}
const open = name => { const store = openStore(`${folder}/${name}.sqlite`); return { store, game: new StreamingWorld(store) }; };

for (const mode of ['persistent','raid','plate']) {
  test(`信标检查点失败可重试，重新载入后重放不重复发奖 · ${mode}`, () => {
    const store=openStore(join(folder,'beacon-'+mode+'.sqlite'));
    const game=new StreamingWorld(store,{startTier:4});
    if(mode==='raid')game.startMission('R');
    else game.create('A','信标回滚','beacon-checkpoint');
    const worldId=game.world.id, nodes=mode==='raid'?['ground','upper','basement']:['ground'];
    const count=kind=>store.db.prepare('SELECT COUNT(*) n FROM ledger WHERE kind=?').get(kind).n;
    for(const node of nodes){
      const {x,y,z,surfaceId}=game.runtime.player;
      const id='test:device-'+node, at={x,y,z,surfaceId};
      game.runtime.props.push({id,name:'测试信标',kind:'beacon',active:false,...at,
        ...(mode==='plate'?{trigger:'plant-decoy'}:{})});
      if(mode==='plate')game.runtime.props.push({id:'test-totem',kind:'decoy',hp:20,element:'plant',until:60,...at});
      game.save();
      const before=structuredClone(game.profile.state), restored=[...(game.runtime.mission?.restored??[])];
      const operate=()=>mode==='plate'?game.activateTotemPlates():game.activate();
      // 在奖励和世界进度已经写入、实体行即将点亮时模拟磁盘失败。
      store.db.exec(`CREATE TRIGGER reject_beacon BEFORE INSERT ON entities
        WHEN NEW.id LIKE 'test:device-%' AND json_extract(NEW.state,'$.active')=1
        BEGIN SELECT RAISE(ABORT,'beacon checkpoint failure'); END`);
      const oldCount=count(mode==='raid'?'raid-node':'beacon');
      assert.throws(operate,/beacon checkpoint failure/);
      assert.deepEqual(game.profile.state,before);
      assert.deepEqual(new Profile(store).state,before);
      assert.equal(count(mode==='raid'?'raid-node':'beacon'),oldCount);
      assert.equal(store.entity(worldId,id).active,false);
      assert.deepEqual(store.world(worldId).state.mission?.restored??[],restored);
      assert.equal(game.runtime.ext.unlockedPads?.[id],undefined);
      store.db.exec('DROP TRIGGER reject_beacon');
      operate();
      assert.equal(store.entity(worldId,id).active,true);
      assert.equal(count(mode==='raid'?'raid-node':'beacon'),oldCount+1);
    }
    const resumed=new StreamingWorld(store), p=resumed.profile, awarded=structuredClone(p.public());
    const m=resumed.runtime.mission;
    if(mode==='raid'){
      assert.deepEqual(m.restored,nodes);assert.equal(m.completed,true);
      assert.equal(count('raid-success'),1);assert.equal(count('raid-full'),1);
      m.restored=[];m.completed=false;
    }else assert.equal(p.state.restoredBeacons,1);
    for(const node of nodes)resumed.onBeaconLit(resumed.runtime.props.find(e=>e.id==='test:device-'+node));
    assert.deepEqual(structuredClone(p.public()),awarded);
  });
}

test('档案回调和 SQLite 写入失败不泄露半次扣点，重启读取同一状态', () => {
  const {store,game}=open('atomic-change'),p=game.profile;
  const before=structuredClone(p.public());
  assert.throws(()=>p.change('failure','callback',draft=>{draft.researchPoints-=10;draft.upgrades.maxHp=3;throw Error('callback failed');}),/callback failed/);
  assert.deepEqual(structuredClone(p.public()),before);
  store.db.exec("CREATE TRIGGER reject_ledger BEFORE INSERT ON ledger BEGIN SELECT RAISE(ABORT,'disk write failed'); END");
  assert.throws(()=>p.grant({rp:10},'failure','sqlite'),/disk write failed/);
  assert.deepEqual(structuredClone(p.public()),before);
  assert.deepEqual(structuredClone(new Profile(store).public()),before);
  store.db.exec('DROP TRIGGER reject_ledger');
  const rp = 10, scaledRp = Math.round(rp * DIFFICULTIES[p.state.difficulty].rewardMult);
  p.grant({rp:10},'grant','works');
  assert.equal(new Profile(store).state.researchPoints,before.researchPoints+scaledRp);
});

test('新档案从灰林来客起步：入口按权限逐级开放，未取得火种不能施法', () => {
  const { store, game } = open('fresh');
  const p = game.profile.state;
  assert.equal(p.tier, 0); assert.equal(p.researchPoints, ECONOMY.initialResearchPoints); assert.equal(p.legacy, false);
  assert.throws(() => game.startMission('T2'), /断墙哨卡/);
  assert.throws(() => game.startMission('R'), /地区守护者/);
  assert.throws(() => game.create('A', 'A', 'seed'), /第五试炼层/);
  const hub = game.snapshot().hub;
  assert.equal(hub.trials[0].locked, null); assert.ok(hub.trials[1].locked); assert.ok(hub.raid.locked); assert.ok(hub.persistent.every(s => s.locked));
  game.startMission('T1');
  assert.equal(game.snapshot().mission.id, 'T1'); assert.equal(game.snapshot().world.kind, 'trial');
  assert.deepEqual(game.snapshot().profile.unlockedSlots,['q']);
  // V5.8.5 方案 A：已装配的合法预置/二阶法术不再在 T1/T2 实战被阶位拦截，E 槽仍按成长阶段锁定。
  assert.equal(game.cast('q', { x: 16, y: 10, z: 0, surfaceId: 'outpost:hall' }), true);
  assert.throws(() => game.cast('e', { x: 16, y: 10, z: 0, surfaceId: 'outpost:hall' }), /E 槽/);
  store.close();
});

test('三阶试炼逐层解锁 Tier 1–3，区域行动完成后跃迁 Tier 4；重玩只给练习奖励', t => {
  const hadEncounters = listSimSystems().some(s => s.id === 'encounters');
  if (!hadEncounters) { registerEncountersSystem(); t.after(unregisterEncountersSystem); }
  const { store, game } = open('ladder');
  game.startMission('T1'); light(game, 'ground');
  let s = game.profile.state; assert.equal(s.tier, 1);
  assert.equal(s.researchPoints, ECONOMY.initialResearchPoints + Math.round(15 * DIFFICULTIES[s.difficulty].rewardMult));
  assert.equal(game.runtime.mission.completed, true);
  assert.throws(() => game.cast('e', { x: 16, y: 10, z: 0, surfaceId: 'outpost:hall' }), /E 槽/);
  game.camp();

  // 重玩：实例被重置（信标回到未点亮），只给练习奖励
  game.startMission('T1');
  assert.ok(game.runtime.props.filter(e => e.kind === 'beacon').every(e => !e.active));
  const mult = DIFFICULTIES[game.profile.state.difficulty].rewardMult;
  const before = game.profile.state.researchPoints; light(game, 'ground');
  assert.equal(game.profile.state.researchPoints, before + Math.round(ECONOMY.rewards.trialReplay.rp * mult)); assert.equal(game.profile.state.trials.T1.clears, 2);
  game.camp();

  game.startMission('T2'); light(game, 'upper'); assert.equal(game.profile.state.tier, 1, '只点亮一处不应完成'); light(game, 'basement');
  assert.equal(game.profile.state.tier, 2); game.camp();
  game.startMission('T3'); light(game, 'ground');
  assert.equal(game.profile.state.tier, 3); game.camp();

  // 区域行动 R 使用 V2 野外营地 + 3 座独立遗迹核心与遭遇门禁；Tier 5 里程碑之后独立发放奖励。
  unlockWorlds(game);
  const rp = game.profile.state.researchPoints;
  game.startMission('R'); assert.match(game.runtime.mission.seed, /^raid-/);
  assert.equal(game.snapshot().world.kind, 'raid');
  lightRaid(game, 'ruin-observatory'); lightRaid(game, 'ruin-aqueduct');
  assert.equal(game.profile.state.tier, 4); assert.equal(game.runtime.mission.completed, true);
  const salvageBeforeThird = game.profile.state.salvage;
  lightRaid(game, 'ruin-skybridge');
  const r = ECONOMY.rewards;
  assert.equal(game.profile.state.researchPoints, rp + Math.round(r.raidNode.rp * mult) * 2 + Math.round(r.raidSuccess.rp * mult));
  assert.ok(game.profile.state.salvage >= salvageBeforeThird + Math.round(r.raidNode.salvage * mult) + Math.round(r.raidFullRestore.salvage * mult)
    + (Math.round(r.raidNode.rp * mult) + Math.round(r.raidFullRestore.rp * mult)) * ECONOMY.rpToSalvageRate);
  assert.ok(game.profile.state.relics.pendingChoices.length >= 3, '点亮三座遗迹核心应触发待选圣物');
  game.camp();
  s = game.profile.state; assert.equal(s.raid.runs, 1); assert.equal(s.raid.successes, 1); assert.equal(s.raid.fullRestores, 1);
  assert.ok(game.snapshot().profile.researchFree);
  // 任务实例不出现在持久世界列表里；Tier 3 起可以创建持久世界 C
  assert.deepEqual(game.store.worlds().map(w => w.id), []);
  game.create('C', '灰林前哨 C', 'c-seed'); assert.equal(game.snapshot().world.kind, 'persistent'); game.camp();
  assert.deepEqual(game.store.worlds().map(w => w.id), ['C']);
  store.close();
});

test('区域行动中途撤离记录为未完成，节点奖励保留；任务进度随存档恢复', t => {
  const hadEncounters = listSimSystems().some(s => s.id === 'encounters');
  if (!hadEncounters) { registerEncountersSystem(); t.after(unregisterEncountersSystem); }
  const file = `${folder}/raid.sqlite`;
  let store = openStore(file), game = new StreamingWorld(store, { startTier: 3 });
  unlockWorlds(game); game.startMission('R'); lightRaid(game, 'ruin-skybridge'); game.save(); store.close();
  store = openStore(file); game = new StreamingWorld(store);
  assert.equal(game.runtime.mission.id, 'R'); assert.deepEqual(game.runtime.mission.restored, ['upper']);
  game.camp();
  const s = game.profile.state; assert.equal(s.raid.runs, 1); assert.equal(s.raid.successes, 0); assert.equal(s.raid.bestNodes, 1); assert.equal(s.tier, 3);
  assert.ok(game.profile.ledger().some(l => l.kind === 'raid-node'));
  store.close();
});

test('击毁回收残骸材料只结算一次，持久世界首次点亮信标给研究点', () => {
  const { store, game } = (() => { const store = openStore(`${folder}/salvage.sqlite`); return { store, game: new StreamingWorld(store, { startTier: 3 }) }; })();
  unlockWorlds(game);game.create('A', 'A', 'salvage','',{version:GENERATOR_VERSION_V2});
  const enemy = game.runtime.enemies[0], crate = game.runtime.props.find(e => e.kind === 'crate');
  enemy.hp = 0; crate.hp = 0;
  game.setInput({}); game.tick(.05); game.setInput({}); game.tick(.05);
  const mult = DIFFICULTIES[game.profile.state.difficulty].rewardMult;
  assert.equal(game.profile.state.salvage, Math.round(ECONOMY.rewards.kill[enemy.kind] * mult) + Math.round(ECONOMY.rewards.kill.crate * mult));
  const rp = game.profile.state.researchPoints; light(game, 'ground');
  assert.equal(game.profile.state.researchPoints, rp + Math.round(ECONOMY.rewards.beacon.rp * mult)); assert.equal(game.profile.state.restoredBeacons, 1);
  game.camp(); game.enter('A'); game.setInput({}); game.tick(.05);
  assert.equal(game.profile.state.salvage, Math.round(ECONOMY.rewards.kill[enemy.kind] * mult) + Math.round(ECONOMY.rewards.kill.crate * mult) + Math.round(ECONOMY.rewards.beacon.salvage * mult), '重新载入不应重复结算');
  store.close();
});

test('旧存档首次建档迁移为复合学者，可直接进入旧世界并保留首通奖励资格', () => {
  const file = `${folder}/legacy.sqlite`;
  let store = openStore(file);
  store.createWorld('A', '旧世界', 'old'); store.close();
  store = openStore(file); const game = new StreamingWorld(store);
  const s = game.profile.state; assert.equal(s.legacy, true); assert.equal(s.tier, 2); assert.equal(s.researchPoints, ECONOMY.legacyResearchPoints);
  game.enter('A'); game.camp();
  game.startMission('T1'); light(game, 'ground');
  assert.equal(game.profile.state.researchPoints, ECONOMY.legacyResearchPoints + Math.round(ECONOMY.rewards.trialFirstClear.T1.rp * DIFFICULTIES[game.profile.state.difficulty].rewardMult));
  store.close();
});
