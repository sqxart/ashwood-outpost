import { unlockWorlds } from './fixtures/progression.mjs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { WorldStore } from '../src/store.mjs';
import { StreamingWorld } from '../src/world.mjs';
import { Research } from '../src/research.mjs';
import { ECONOMY } from '../src/economy.mjs';
import { cast, makeWorld, stepWorld } from '../world.mjs';

const folder=mkdtempSync(join(tmpdir(),'ashwood-workshop-'));
const stores=new Set();
/** 跟踪测试连接，确保断言失败时仍能在目录回收前关闭数据库。 */
function openStore(...args){const store=new WorldStore(...args);stores.add(store);return store;}
test.after(()=>{try{for(const store of stores)if(store.db.isOpen)store.close();}finally{rmSync(folder,{recursive:true,force:true});}});
const tickFlush = () => new Promise(r => setTimeout(r, 20));

test('Q2 研究账本闭环：3 任务并行与第 4 项拦截、成功核销入库带谱系、失败与取消全额退点', async () => {
  const dir = folder + '/ledger';
  const store = openStore(dir + '-worlds.sqlite');
  const game = new StreamingWorld(store, { startTier: 2 });
  const initialRp = game.profile.state.researchPoints;
  const deferred = new Map();

  const research = new Research(dir, {
    runner: data => new Promise((resolve, reject) => { deferred.set(data.jobId, { data, resolve, reject }); }),
    onSettle: (job, candidate) => {
      if (job.reserved > 0) game.profile.settleResearch(job.reserved, candidate.name);
      game.recordSkill(candidate);
    },
    onRefund: (job, reason) => { game.profile.refundResearch(job.reserved, reason); },
  });

  const baseSkill = game.library[0];
  const startJob = (req, base = null, mode = base ? 'revise' : 'create', tags = []) => {
    if (research.runningCount() >= ECONOMY.researchSlots) throw new Error('法术工坊最多同时运行 3 项研究任务');
    const reserved = game.profile.reserveResearch(mode, req.slice(0, 12));
    return research.start({ request: req, mode, tags }, base, { tier: game.profile.state.tier, reserved });
  };

  const j1 = startJob('将火雨重铸为连续追踪火球并附带印记', baseSkill, 'reforge', ['spread', 'lob']);
  const j2 = startJob('召唤一道可以聚拢周边敌人的旋风', null, 'create', ['pull']);
  const j3 = startJob('修订灼焰领域以增加范围与减速感', baseSkill, 'revise', []);

  const expectedCost = ECONOMY.researchCost.reforge + ECONOMY.researchCost.create + ECONOMY.researchCost.revise;
  assert.equal(game.profile.state.researchPoints, initialRp - expectedCost);
  assert.equal(game.profile.state.reservedPoints, expectedCost);
  assert.equal(research.public().runningCount, 3);

  // 第 4 项并行研究被拦截，研究点不能被多扣
  assert.throws(() => startJob('第四个并行任务会被拒绝'), /3 项/);
  assert.equal(game.profile.state.researchPoints, initialRp - expectedCost);

  // 取消第 2 项：全额退还 create(10)
  await research.cancel(j2.id);
  assert.equal(game.profile.state.researchPoints, initialRp - expectedCost + ECONOMY.researchCost.create);
  assert.equal(game.profile.state.reservedPoints, ECONOMY.researchCost.reforge + ECONOMY.researchCost.revise);

  // 第 3 项失败：全额退还 revise(6)
  deferred.get(j3.id).reject(Object.assign(new Error('沙箱超时'), { generationId: 'fail-gen-3' }));
  await tickFlush();
  assert.equal(game.profile.state.researchPoints, initialRp - ECONOMY.researchCost.reforge);
  assert.equal(game.profile.state.reservedPoints, ECONOMY.researchCost.reforge);

  // 第 1 项通过沙箱试演：核销预留点并写入魔法库，保留父版本谱系与版本号 v2
  deferred.get(j1.id).resolve({
    candidate: {
      generationId: 'reforge-1', name: '升阶火雨·印记', description: '重铸后的二阶火雨',
      manaCost: 30, cooldown: 5, duration: 3, tier: 2, spaceVersion: 2,
      source: 'function step(){ return { ops:[{ type:"end" }], memory:{} }; }',
    },
    trial: { passed: true },
  });
  await tickFlush();

  assert.equal(game.profile.state.researchPoints, initialRp - ECONOMY.researchCost.reforge);
  assert.equal(game.profile.state.reservedPoints, 0);
  const added = game.library.find(s => s.id === 'generated-reforge-1');
  assert.ok(added);
  assert.equal(added.version, (baseSkill.version || 1) + 1);
  assert.equal(added.parentId, baseSkill.id);
  assert.equal(added.parentName, baseSkill.name);
  assert.deepEqual(added.tags, ['spread', 'lob']);
  store.close();
});

test('研究权限门控：Tier 0 禁止研究，Tier 1 禁止重铸，Tier 4 研究免消耗', async () => {
  const store0 = openStore(folder + '/tier0.sqlite');
  const game0 = new StreamingWorld(store0, { startTier: 0 });
  assert.throws(() => game0.profile.reserveResearch('create'), /第一试炼层/);
  game0.profile.raiseTier(1);
  assert.throws(() => game0.profile.reserveResearch('reforge'), /Tier 2/);
  const c1 = game0.profile.reserveResearch('create');
  assert.equal(c1, ECONOMY.researchCost.create);
  store0.close();

  const dir4 = folder + '/tier4';
  const store4 = openStore(dir4 + '-worlds.sqlite');
  const game4 = new StreamingWorld(store4, { startTier: 4 });
  const rp4 = game4.profile.state.researchPoints;
  const r4 = new Research(dir4, {
    runner: async () => ({
      candidate: {
        generationId: 'free-4', name: '共创星火', description: '免研究点验证',
        manaCost: 12, cooldown: 3, duration: 1, tier: 2, spaceVersion: 2,
        source: 'function step(){ return { ops:[{ type:"end" }], memory:{} }; }',
      },
      trial: { passed: true },
    }),
    onSettle: (job, c) => { if (job.reserved > 0) game4.profile.settleResearch(job.reserved, c.name); game4.recordSkill(c); },
  });
  const reserved = game4.profile.reserveResearch('reforge', '免费测试');
  assert.equal(reserved, 0);
  r4.start({ request: '测试 Tier 4 免费研究', mode: 'reforge' }, game4.library[0], { tier: 4, reserved });
  await tickFlush();
  assert.equal(game4.profile.state.researchPoints, rp4);
  assert.ok(game4.library.some(s => s.id === 'generated-free-4'));
  store4.close();
});

test('据点直接装配 Q/E 跨世界生效；整备强化真实生效且不增加法术魔力消耗', () => {
  const store = openStore(folder + '/armory.sqlite');
  const game = new StreamingWorld(store, { startTier: 3 });

  // 在据点（未进世界）直接切换 Q 槽为魔法库里的另一项魔法
  const windBlade = game.library.find(s => s.name === '贯穿风刃');
  assert.ok(windBlade);
  assert.equal(game.runtime, null);
  game.equip(windBlade.id, 'q');
  assert.equal(game.profile.state.equipped.q, windBlade.id);

  // 发放残骸材料并在据点购买 5 项强化
  game.profile.grant({ salvage: 300 }, 'test', '测试补贴');
  for (const key of ['maxHp', 'maxMana', 'shieldCap', 'slotCooldown', 'slotArea']) game.upgrade(key);

  // 进入新建持久世界，检验跨世界装配与生命/魔力上限加成
  unlockWorlds(game);game.create('A', '整备验证世界', 'armory-seed');
  assert.equal(game.runtime.skills.find(s => s.slot === 'q').id, windBlade.id);
  assert.equal(game.runtime.player.maxHp, 120 + ECONOMY.upgrades.maxHp.step);
  assert.equal(game.runtime.player.maxMana, 120 + ECONOMY.upgrades.maxMana.step);

  // 用隔离战斗世界直接检验冷却 -10%、范围 +15%、护盾上限 +8，且法术魔力消耗不变
  const bonuses = game.profile.bonuses();
  const makeTestWorld = withBonuses => {
    const w = makeWorld(42);
    w.grid.walls = [];
    w.player.tier = 2;
    w.player.x = 10; w.player.y = 10; w.player.mana = 100;
    if (withBonuses) w.player.bonuses = bonuses;
    w.enemies = [{ id: 'dummy', kind: 'rusher', name: '木桩', x: 12.15, y: 10, hp: 50, maxHp: 50, homeX: 12.15, homeY: 10, cooldown: 0, windup: 0, rush: 0, attackX: 0, attackY: 0, burnUntil: 0, stunUntil: 0 }];
    w.skills = [{
      id: 'test-burst', name: '测试爆裂护盾', description: '半径2爆发加护盾', tier: 2,
      manaCost: 50, cooldown: 10, duration: .2, slot: 'q', spaceVersion: 2,
      source: `function step(v,e,m){
        if(e.type==='cast') return { ops:[{ type:'burst', x:10, y:10, radius:2, damage:10, element:'fire' }, { type:'shield', amount:30, duration:3 }, { type:'shield', amount:20, duration:3 }, { type:'end' }], memory:{} };
        return { ops:[], memory:m };
      }`,
    }];
    return w;
  };

  const baseW = makeTestWorld(false);
  cast(baseW, 'q', { x: 1, y: 0 });
  assert.equal(baseW.enemies[0].hp, 50, '基础半径 2 应打不到距离 2.15 的目标');
  assert.equal(baseW.player.shield, 40, '基础护盾上限应为 40');
  assert.equal(baseW.player.cooldowns.q, 10);

  const upW = makeTestWorld(true);
  cast(upW, 'q', { x: 1, y: 0 });
  assert.equal(upW.enemies[0].hp, 40, '范围 +15% 后实际半径 2.3 应命中距离 2.15 的目标');
  assert.equal(upW.player.shield, 48, '护盾容量 +8 后上限应提升至 48');
  assert.equal(upW.player.cooldowns.q, 9, '槽位冷却 -10% 后冷却应由 10s 降至 9s');
  assert.equal(upW.player.mana, 50, '宿主属性修饰不应增加法术魔力消耗');
  store.close();
});
