import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { ECONOMY } from '../src/economy.mjs';
import { clearSimSystems, listSimSystems } from '../src/sim-hooks.mjs';
import { WorldStore } from '../src/store.mjs';
import { MemoryStore } from '../src/memory-store.mjs';
import { StreamingWorld, registerWorldSystems } from '../src/world.mjs';
import { encodeSpellShareCode, decodeSpellShareCode } from '../src/spell-share.mjs';
import {
  REFACTOR_OPERATORS,
  normalizeLineage,
  advanceLineage,
  formatLineageSummary,
  rankRefactorOperators,
  buildRefactoredSpell,
} from '../src/spell-refactor.mjs';
import {
  resetCombatTelemetry,
  resetRoomTelemetry,
  recordEnemyDamage,
  recordHeroDamageTaken,
  recordSpellCast,
  recordCastBlocked,
  projectCombatTelemetry,
} from '../src/combat-telemetry.mjs';
import { createLocalSimEngine } from '../public/local-sim-core.mjs';
import * as worldMod from '../src/world.mjs';
import * as storeMod from '../src/memory-store.mjs';
import * as snapMod from '../src/snapshot-encoder.mjs';
import * as abilityMod from '../ability.mjs';
import * as trialMod from '../trial.mjs';
import * as spellShareMod from '../src/spell-share.mjs';
import * as manualsMod from '../src/trial-manuals.mjs';
import * as missionsMod from '../src/missions.mjs';
import * as genMod from '../src/generator.mjs';
import * as evoMod from '../src/station-evolution.mjs';
import * as econMod from '../src/economy.mjs';
import * as rootWorldMod from '../world.mjs';
import { cast, damage } from '../world.mjs';

function makeTempGame(t, opts = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'ashwood-v6-w1-'));
  const store = new WorldStore(join(dir, 'test.sqlite'));
  const game = new StreamingWorld(store, opts);
  t.after(() => {
    game.cancelInspections?.();
    store.close?.();
    rmSync(dir, { recursive: true, force: true });
  });
  return { game, store };
}

test('ECONOMY.researchCost.revise === 0 且 Tier 0 保持原有门控文案，0 消耗预留可正常结清', t => {
  assert.equal(ECONOMY.researchCost.revise, 0);
  const { game: g0 } = makeTempGame(t, { startTier: 0 });
  assert.throws(() => g0.profile.reserveResearch('revise', '测试修订'), /第一试炼层/);
  assert.throws(() => g0.refactorSkill({ operatorId: 'homing' }), /第一试炼层/);

  for (const tier of [1, 2, 3, 4]) {
    const { game } = makeTempGame(t, { startTier: tier });
    assert.equal(game.profile.researchCost('revise'), 0);
    const beforeRp = game.profile.state.researchPoints;
    const cost = game.profile.reserveResearch('revise', `t${tier}`, `res-${tier}`);
    assert.equal(cost, 0);
    assert.equal(game.profile.state.researchPoints, beforeRp);
    assert.equal(game.profile.refundResearch(0, '取消', `res-${tier}`), 0);
    assert.equal(game.profile.state.researchReservations[`res-${tier}`].status, 'refunded');
  }
});

test('6 类定向重构算子保元素与融合源系、尊重 Tier 权限并通过 QuickJS 沙箱', t => {
  const { game } = makeTempGame(t, { startTier: 2 });
  const baseSkill = {
    ...game.library[0],
    id: 'base-fire-ice',
    name: '冰焰飞弹',
    element: 'fire',
    fusionElements: ['fire', 'ice'],
    tier: 2,
    manaCost: 20,
    cooldown: 6,
    duration: 4,
    spaceVersion: 2,
    budgetVersion: 2,
    source: `function step(view,event,memory){
      if(event.type==='cast'){
        const d=Math.hypot(view.target.x-view.hero.x,view.target.y-view.hero.y)||1;
        const ux=(view.target.x-view.hero.x)/d, uy=(view.target.y-view.hero.y)/d;
        return {ops:[{type:'projectile',tag:'f1',dx:ux*0.5,dy:uy*0.5,vx:ux*9,vy:uy*9,damage:10,life:2.5,radius:0.25,element:'fire'}],memory:{}};
      }
      return {ops:[],memory};
    }`,
  };
  game.recordSkill(baseSkill);

  // Tier 1 拒绝 Tier 2 算子
  assert.throws(() => buildRefactoredSpell(baseSkill, 'repel', { tier: 1 }), /Tier 2/);
  assert.throws(() => buildRefactoredSpell(baseSkill, 'armorBreak', { tier: 1 }), /Tier 2/);
  assert.throws(() => buildRefactoredSpell(baseSkill, 'shieldFlow', { tier: 1 }), /Tier 2/);

  for (const op of REFACTOR_OPERATORS) {
    const res = game.refactorSkill({ baseId: baseSkill.id, operatorId: op.id });
    assert.equal(res.entry.element, 'fire', `${op.id} 必须保留主元素`);
    assert.deepEqual(res.entry.fusionElements, ['fire', 'ice'], `${op.id} 必须保留融合元素`);
    assert.equal(res.entry.lineage.rootId, baseSkill.id);
    assert.equal(res.entry.lineage.version, 2);
    assert.deepEqual(res.entry.lineage.tweakHistory, [op.badge]);
    assert.ok(res.entry.id !== baseSkill.id, '必须生成新 ID');
    if (op.id === 'efficiency') {
      assert.ok(res.entry.manaCost < baseSkill.manaCost, 'efficiency 必须降低魔耗');
      assert.ok(res.entry.cooldown < baseSkill.cooldown, 'efficiency 必须缩短冷却');
    }
  }
});

test('重构不自动删除旧代 ID 护住芯片引用，且 pruneLineageSkills 跳过已装备和已灌注旧代', t => {
  const { game } = makeTempGame(t, { startTier: 3 });
  const base = game.library[0];
  game.equip(base.id, 'q');
  game.equipChip('companion', base.id);

  // 连续重构 3 代
  const r1 = game.refactorSkill({ baseId: base.id, operatorId: 'homing' });
  assert.ok(game.library.some(s => s.id === base.id), '旧代必须保留');
  assert.equal(game.profile.state.chips.companion, base.id, '巡修员芯片引用不得断开');
  assert.equal(game.profile.state.equipped.q, r1.entry.id, '在槽法术应热更到新一代');

  const r2 = game.refactorSkill({ baseId: r1.entry.id, operatorId: 'efficiency' });
  const r3 = game.refactorSkill({ baseId: r2.entry.id, operatorId: 'expand' });
  assert.equal(game.profile.state.equipped.q, r3.entry.id);
  assert.equal(game.profile.state.chips.companion, base.id);

  // 清理旧代：base（芯片占用）与 r3（最新且已装备）保留，r1 与 r2 可清理
  const pruned = game.pruneLineageSkills({ rootId: normalizeLineage(base.lineage, base).rootId });
  assert.ok(pruned.removedIds.includes(r1.entry.id));
  assert.ok(pruned.removedIds.includes(r2.entry.id));
  assert.ok(!pruned.removedIds.includes(base.id), '芯片引用的旧代不可被清理');
  assert.ok(!pruned.removedIds.includes(r3.entry.id), '最新一代不可被清理');
  assert.ok(game.library.some(s => s.id === base.id));
  assert.ok(game.library.some(s => s.id === r3.entry.id));
});

test('脱战换槽 0s 就绪；激战换槽继承冷却并最小 1.0s 缓冲；先卸再装防刷；靶场豁免', t => {
  const { game } = makeTempGame(t, { startTier: 3 });
  game.skipTrials({ returnCamp: false });
  const [s1, s2] = game.library;
  game.startMission('R', { gauntlet: true, seed: 'v6-cd-test' });
  const w = game.runtime;
  const p = w.player;
  w.time = 10;

  // 放置一名存活敌军在 6m 内，确保处于激战态
  w.enemies = [{
    id: 'foe-1', kind: 'rusher', name: '突袭兽',
    x: p.x + 5, y: p.y, z: p.z ?? 0, surfaceId: p.surfaceId,
    hp: 100, maxHp: 100, cooldown: 99, windup: 0, rush: 0, stunUntil: 0, burnUntil: 0,
  }];
  assert.equal(game.isOutOfCombat(), false);

  game.equip(s2.id, 'q');
  // 激战且原就绪（0）→ 施加 1.0s 缓冲
  assert.equal(p.cooldowns.q, w.time + 1);

  // 激战且原剩余 3.5s → 继承 3.5s
  p.cooldowns.q = w.time + 3.5;
  game.equip(s1.id, 'q');
  assert.equal(p.cooldowns.q, w.time + 3.5);

  // 先卸再装不能抹掉冷却
  game.unequip('q');
  assert.equal(p.cooldowns.q, w.time + 3.5);
  game.equip(s2.id, 'q');
  assert.equal(p.cooldowns.q, w.time + 3.5);

  // 脱战态（肃清房间）→ 冷却清零
  w.mission.rooms[w.mission.roomIndex].cleared = true;
  assert.equal(game.isOutOfCombat(), true);
  game.equip(s1.id, 'q');
  assert.equal(p.cooldowns.q, 0);

  // 试演靶场豁免 1.0s 缓冲（即使周围有存活木桩）
  game.camp();
  game.enterTrialRange(s1.id);
  game.runtime.time = 5;
  game.runtime.player.cooldowns.q = 9;
  game.equip(s2.id, 'q');
  assert.equal(game.runtime.player.cooldowns.q, 0);
});

test('细粒度双口径遥测（room/run）与中性标签排序，且不注册第 11 个 SimSystem', t => {
  clearSimSystems();
  t.after(() => clearSimSystems());
  registerWorldSystems();
  assert.equal(listSimSystems().length, 10);

  const { game } = makeTempGame(t, { startTier: 3 });
  game.skipTrials({ returnCamp: false });
  const s1 = game.library[0];
  game.equip(s1.id, 'q');
  game.startMission('R', { gauntlet: true, seed: 'v6-tel-test' });
  const w = game.runtime;
  resetCombatTelemetry(w);
  w.player.mana = 0;

  // 缺魔空按
  assert.throws(() => cast(w, 'q', { x: 1, y: 0 }), /魔力不足/);
  assert.throws(() => cast(w, 'q', { x: 1, y: 0 }), /魔力不足/);
  // 冷却连按
  w.player.mana = w.player.maxMana;
  w.player.cooldowns.q = w.time + 5;
  assert.throws(() => cast(w, 'q', { x: 1, y: 0 }), /恢复/);
  assert.throws(() => cast(w, 'q', { x: 1, y: 0 }), /恢复/);

  // 模拟施法、多段命中（同一 castId 去重）、剑击与承伤来源
  recordSpellCast(w, { skill: s1, slot: 'q', castId: 'c1', manaSpent: 10, overcharged: true });
  recordSpellCast(w, { skill: s1, slot: 'q', castId: 'c2', manaSpent: 10, overcharged: false });
  recordSpellCast(w, { skill: s1, slot: 'q', castId: 'c3', manaSpent: 10, overcharged: false });
  const foe = { id: 'f1', hp: 500, maxHp: 500 };
  recordEnemyDamage(w, foe, 24, { team: 'hero', abilityId: s1.id, castId: 'c1', element: 'fire' });
  recordEnemyDamage(w, foe, 12, { team: 'hero', abilityId: s1.id, castId: 'c1', element: 'fire' });
  recordEnemyDamage(w, foe, 18, { team: 'hero', element: 'physical' });
  recordEnemyDamage(w, foe, 10, { team: 'hero', casterKind: 'companion', element: 'fire' });
  recordEnemyDamage(w, foe, 8, { team: 'hero', casterKind: 'anchor', element: 'lightning' });
  recordEnemyDamage(w, foe, 6, { team: 'hero', abilityId: s1.id, castId: 'c1', periodic: true, element: 'fire' });
  recordHeroDamageTaken(w, 15, 5, { damageCategory: 'melee', sourceName: '裂岩守卫' });
  recordHeroDamageTaken(w, 22, 0, { damageCategory: 'projectile', sourceName: '棘刺哨兵' });
  recordHeroDamageTaken(w, 9, 0, { damageCategory: 'environment', sourceName: '腐化毒雾' });

  const proj = projectCombatTelemetry(w);
  assert.equal(proj.room.skills[0].casts, 3);
  assert.equal(proj.room.skills[0].hitCasts, 1, '同一 castId 多次命中只计 1 次有效命中');
  assert.equal(proj.room.skills[0].hitRate, 33.3);
  assert.equal(proj.room.skills[0].noManaTries, 2);
  assert.equal(proj.room.skills[0].cdMashTries, 2);
  assert.equal(proj.room.skills[0].overchargeCasts, 1);
  assert.equal(proj.room.breakdown.sword.damage, 18);
  assert.equal(proj.room.breakdown.companion.damage, 10);
  assert.equal(proj.room.breakdown.anchor.damage, 8);
  assert.equal(proj.room.breakdown.dot.damage, 6);
  assert.equal(proj.room.taken.shieldBlocked, 5);
  assert.deepEqual(proj.room.taken.topThreats.map(x => x.name), ['棘刺哨兵', '裂岩守卫']);

  const ranked = rankRefactorOperators({ tier: 2, skillStats: proj.room.skills[0], takenStats: proj.room.taken });
  assert.equal(ranked.cards.length, 6);
  assert.equal(rankRefactorOperators({ tier: 1, skillStats: proj.room.skills[0], takenStats: proj.room.taken }).cards.length, 3);
  assert.ok(ranked.labels.length >= 1 && ranked.labels.length <= 2);
  assert.equal(ranked.cards[0].recommended, true);

  // 切房只重置 room，保留 run
  resetRoomTelemetry(w);
  const afterRoom = projectCombatTelemetry(w);
  assert.equal(afterRoom.room.breakdown.totalDamage, 0);
  assert.equal(afterRoom.run.skills[0].casts, 3);
  assert.equal(afterRoom.run.taken.topThreats.length, 2);

  // 实打实走 damage() 触发一次真实承伤分类
  w.player.invulnerable = 0;
  w.player.shield = 10;
  damage(w, w.player, 14, { team: 'enemy', scaledDamage: true, damageCategory: 'melee', sourceName: '突袭兽' });
  const afterReal = projectCombatTelemetry(w);
  assert.equal(afterReal.room.taken.shieldBlocked, 10);
  assert.equal(afterReal.room.taken.melee, 4);
  assert.equal(afterReal.room.taken.topThreats[0].name, '突袭兽');
});

test('lineage 截断最多 6 条，AW1 分享码向后兼容附带/缺失 lineage', () => {
  let ln = normalizeLineage(null, { id: 'seed-fire', name: '焰矢' });
  for (let i = 1; i <= 8; i++) {
    ln = advanceLineage({ id: `s-${i}`, name: `焰矢 v${i}`, version: i, lineage: ln }, `+T${i}`);
  }
  assert.equal(ln.tweakHistory.length, 6);
  assert.equal(ln.tweakHistory[0], '+T3');
  assert.equal(ln.version, 9);
  assert.match(formatLineageSummary({ lineage: ln }), /v9 · 衍生自 焰矢/);

  const baseSpell = {
    name: '星轨焰弹',
    description: '追踪火弹',
    element: 'fire',
    tier: 2,
    manaCost: 16,
    cooldown: 5,
    duration: 3,
    spaceVersion: 2,
    budgetVersion: 2,
    source: 'function step(view,event,memory){return{ops:event.type==="cast"?[{type:"projectile",tag:"a",dx:.5,dy:0,vx:9,vy:0,damage:8,life:2,radius:.2,element:"fire"}]:[],memory};}',
  };
  const oldCode = encodeSpellShareCode(baseSpell);
  const oldDecoded = decodeSpellShareCode(oldCode);
  assert.equal(oldDecoded.lineage, undefined);
  assert.equal(normalizeLineage(oldDecoded.lineage, oldDecoded).version, 1);

  const newCode = encodeSpellShareCode({ ...baseSpell, lineage: ln });
  const newDecoded = decodeSpellShareCode(newCode);
  assert.deepEqual(newDecoded.lineage, ln);
});

test('离线 Worker local-sim-core 支持 spell-refactor 与 prune-lineage 双轨同构', async () => {
  const engine = createLocalSimEngine({
    registerWorldSystems: worldMod.registerWorldSystems,
    StreamingWorld: worldMod.StreamingWorld,
    MemoryStore,
    encodeSnapshot: snapMod.encodeSnapshot,
    findSnapshot: snapMod.findSnapshot,
    snapshotGeneration: snapMod.snapshotGeneration,
    initAbilityRuntime: abilityMod.initAbilityRuntime,
    prepareAbilityRuntime: abilityMod.prepareAbilityRuntime,
    compileCheckAbility: abilityMod.compileCheckAbility,
    runWorkshopRangeTrial: trialMod.runWorkshopRangeTrial,
    trialAbility: trialMod.trialAbility,
    normalizeSharedSpell: spellShareMod.normalizeSharedSpell,
    setWorldFixtures: worldMod.setWorldFixtures,
    setTrialManuals: manualsMod.setTrialManuals,
    isMission: missionsMod.isMission,
    GENERATOR_VERSION_V4: genMod.GENERATOR_VERSION_V4,
    revertLocalStationProtocol: evoMod.revertLocalStationProtocol,
    canResearch: econMod.canResearch,
    spellTier: econMod.spellTier,
    resolveSkillElement: rootWorldMod.resolveSkillElement,
  }, { startTier: 2 });
  engine.init();

  const { data: state } = engine.getState();
  const baseId = state.library[0].id;
  const { body: r1 } = await engine.handleAction('spell-refactor', { baseId, operatorId: 'homing' });
  assert.equal(r1.ok, true);
  assert.equal(r1.entry.lineage.version, 2);

  const { body: r2 } = await engine.handleAction('spell-refactor', { baseId: r1.entry.id, operatorId: 'efficiency' });
  assert.equal(r2.ok, true);
  assert.equal(r2.entry.lineage.version, 3);

  const { body: p } = await engine.handleAction('prune-lineage', { rootId: r1.entry.lineage.rootId });
  assert.equal(p.ok, true);
  assert.ok(p.count >= 1);
  assert.ok(r1.entry.id !== baseId);
  assert.equal(storeMod.MemoryStore, MemoryStore);
  engine.dispose();
});
