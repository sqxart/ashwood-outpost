import test from 'node:test';
import assert from 'node:assert/strict';
import { damage } from '../world.mjs';
import {
  ABYSS_DIFFICULTY_PROFILES,
  abyssCombatTuning,
  mergeAbyssBoons,
  registerAbyssSystem,
} from '../src/abyss-spiral.mjs';
import {
  ABYSS_BOSS_THRESHOLDS,
  BOSS_DIFFICULTY_PROFILES,
  projectBossSnapshot,
} from '../src/abyss-boss-phases.mjs';
import { DIFFICULTIES } from '../src/economy.mjs';
import { registerMonsterAffixesSystem } from '../src/monster-affixes.mjs';
import { emitSimStep, listSimSystems, registerSimSystem, unregisterSimSystem } from '../src/sim-hooks.mjs';
import { WorldStore } from '../src/store.mjs';
import { StreamingWorld } from '../src/world.mjs';

/**
 * 隔离测试进程中的模拟系统表，确保测完恢复原始注册顺序。
 * @param {import('node:test').TestContext} t 测试上下文
 * @param {...Function} register 要注册的系统函数
 */
function isolatedSystems(t, ...register) {
  const original = listSimSystems();
  for (const { id } of original) unregisterSimSystem(id);
  t.after(() => {
    for (const { id } of listSimSystems()) unregisterSimSystem(id);
    for (const system of original) registerSimSystem(system);
  });
  for (const add of register) add();
}

function createAbyssSession(t, difficulty = 'abyss', seed = 'v45-diff-balance') {
  const store = new WorldStore(':memory:');
  t.after(() => {
    if (store.db.isOpen) store.close();
  });
  const game = new StreamingWorld(store, { startTier: 4, emptyLibrary: true });
  game.setDifficulty(difficulty);
  game.startMission('ABYSS', { seed });
  return { game, store };
}

function advanceToFloor(game, targetFloor) {
  for (let floor = game.runtime.mission.floor + 1; floor <= targetFloor; floor++) {
    const w = game.runtime;
    for (let wave = 0; wave < 12 && !w.mission.rooms[0].cleared; wave++) {
      w.time += 1.5;
      for (const e of [...w.enemies]) if (e.hp > 0) damage(w, e, 10000, { team: 'hero', element: 'fire' });
      game.tick(1 / 30);
    }
    if (!w.mission.rooms[0].cleared) game.tick(1 / 30);
    assert.equal(w.mission.rooms[0].cleared, true, `第 ${floor - 1} 层应顺利清场`);
    const portal = w.props.find(prop => prop.portal && prop.active);
    assert.ok(portal, `第 ${floor - 1} 层应开启传送门`);
    Object.assign(w.player, { x: portal.x, y: portal.y, z: portal.z, surfaceId: portal.surfaceId, layer: portal.layer });
    game.activate();
    assert.equal(w.mission.floor, floor);
  }
}

test('四档难度增幅收敛：元素增伤与范围逐档收紧，极高叠层无 Infinity，standard 保持兼容', () => {
  const fire30 = Array(30).fill('boon-fire-core');
  const wide25 = Array(25).fill('boon-wide-domain');
  const fire5000 = Array(5000).fill('boon-fire-core');

  // 默认缺省与 standard 保持一致。
  const legacyDefault = mergeAbyssBoons(fire30);
  const explicitStandard = mergeAbyssBoons(fire30, {}, [], undefined, 'standard');
  assert.equal(legacyDefault.elementDamageMult.fire, explicitStandard.elementDamageMult.fire);
  assert.ok(explicitStandard.elementDamageMult.fire > 500);

  const fireByDiff = ['standard', 'hazard', 'cataclysm', 'abyss'].map(d =>
    mergeAbyssBoons(fire30, {}, [], undefined, d).elementDamageMult.fire);
  for (let i = 1; i < fireByDiff.length; i++) {
    assert.ok(Number.isFinite(fireByDiff[i]) && fireByDiff[i] < fireByDiff[i - 1],
      `火系增伤应随难度递减收敛: ${fireByDiff.join(' > ')}`);
  }
  assert.ok(fireByDiff[3] < 8, `绝境 30 层火系增伤应被控制在合理倍数，实测 ${fireByDiff[3]}`);

  for (const d of ['hazard', 'cataclysm', 'abyss']) {
    const huge = mergeAbyssBoons(fire5000, { elementDamageMult: { fire: 2 } }, [], undefined, d);
    assert.ok(Number.isFinite(huge.elementDamageMult.fire) && huge.elementDamageMult.fire > fireByDiff[3]);
  }

  const areaByDiff = ['standard', 'hazard', 'cataclysm', 'abyss'].map(d =>
    mergeAbyssBoons(wide25, {}, [], undefined, d).areaScale);
  for (let i = 1; i < areaByDiff.length; i++) {
    assert.ok(areaByDiff[i] <= areaByDiff[i - 1]);
  }
  assert.equal(areaByDiff[1], ABYSS_DIFFICULTY_PROFILES.hazard.areaMax);
  assert.equal(areaByDiff[2], ABYSS_DIFFICULTY_PROFILES.cataclysm.areaMax);
  assert.equal(areaByDiff[3], ABYSS_DIFFICULTY_PROFILES.abyss.areaMax);
});

test('四档难度怪物数值曲线：standard 轻缓，后三档按深层阶梯递增且极高层有限、移速不越界', () => {
  for (const floor of [1, 10, 20, 30, 50]) {
    const hps = ['standard', 'hazard', 'cataclysm', 'abyss'].map(d => abyssCombatTuning(DIFFICULTIES[d], floor).hpMult);
    for (let i = 1; i < hps.length; i++) {
      assert.ok(hps[i] > hps[i - 1], `第 ${floor} 层血量倍率应随难度递增: ${hps.join(' < ')}`);
    }
    if (floor >= 30) {
      assert.ok(hps[3] > hps[0] * 15, `第 ${floor} 层绝境敌方应显著高于标准探索: abyss=${hps[3]} vs std=${hps[0]}`);
    }
  }
  for (const d of Object.keys(DIFFICULTIES)) {
    const extreme = abyssCombatTuning(d, 10000, ['mut-gale-currents', 'mut-volatile-foes']);
    assert.ok(Number.isFinite(extreme.hpMult) && Number.isFinite(extreme.dmgMult));
    assert.ok(extreme.speedMult > 0 && extreme.speedMult <= 1.45);
  }
});

test('高难适应进化、按缩放 maxHp 百分比入场盾/周期刷盾与破甲阈值生效', t => {
  isolatedSystems(t, registerMonsterAffixesSystem, registerAbyssSystem);
  const { game } = createAbyssSession(t, 'abyss', 'v45-shield-scaling');
  advanceToFloor(game, 6);
  const w = game.runtime;
  const evo = w.mission.abyssEvolution;
  // abyss 难度 6 层提前进入 Tier 4 并开启双抗性（<= 0.55）。
  assert.equal(evo.tier, 4);
  assert.ok(Object.values(evo.profile.resistances).every(v => v <= .55));

  // 在第 6 层切入一个带精锐的测试场景验证百分比护盾、不重复叠加、周期刷盾与缩放破甲阈值。
  advanceToFloor(game, 10);
  const boss = w.enemies.find(e => e.boss);
  assert.ok(boss && boss.maxHp > boss.baseMaxHp);
  const expectedBreak = Math.round(boss.maxHp * ABYSS_DIFFICULTY_PROFILES.abyss.breakThresholdPct);
  assert.equal(boss.abyssBreakThreshold, Math.max(18, expectedBreak));
  assert.equal(boss.abyssEntryShieldApplied, true);
  assert.ok(boss.shield >= Math.round(boss.maxHp * ABYSS_DIFFICULTY_PROFILES.abyss.entryShieldPct));

  // 已消费部分入场护盾后再次触发 onEnter，绝不会重复刷新满盾。
  const reducedShield = Math.max(5, boss.shield - 100);
  boss.shield = reducedShield;
  emitSimStep(w, 0);
  game.save();
  const reenteredShield = boss.shield;
  assert.equal(reenteredShield, reducedShield);

  // 触发 9s 周期刷盾时，按实际 maxHp * 16% + 域律补足，高于固定底座 24。
  boss.shield = 0;
  w.time = boss.abyssShieldRefreshAt + .01;
  emitSimStep(w, 0);
  const minPctRefresh = Math.round(boss.maxHp * ABYSS_DIFFICULTY_PROFILES.abyss.refreshShieldPct);
  assert.ok(boss.shield >= minPctRefresh && boss.shield > 24);
});

test('深渊 Boss 三阶段严格锁血、同帧防跨段/保盾、护幕与爆发韧性及破招解除', async t => {
  for (const diff of ['hazard', 'cataclysm', 'abyss']) {
    await t.test(diff, () => {
      isolatedSystems(t, registerMonsterAffixesSystem, registerAbyssSystem);
      const { game } = createAbyssSession(t, diff, 'v45-boss-' + diff);
      advanceToFloor(game, 5);
      const w = game.runtime;
      const boss = w.enemies.find(e => e.boss);
      assert.ok(boss);
      const prof = BOSS_DIFFICULTY_PROFILES[diff];
      w.player.hp = 40;
      w.player.mana = 30;
      w.mission.chosenBoons.push('boon-life-siphon');
      boss.ward = null;
      boss.shield = 0;
      boss.nativePrimitive = { key: 'test-death', trigger: 'onDeath', kind: 'burst', element: 'fire' };

      // 1) 满血承受毁灭打击：锁定 65% 进入阶段 2，开启对应百分比护盾与护幕，不误触击杀回血与死后技。
      damage(w, boss, boss.maxHp * 5, { team: 'hero', element: 'fire' });
      assert.equal(boss.phase, 2);
      assert.equal(boss.hp, Math.ceil(boss.maxHp * ABYSS_BOSS_THRESHOLDS.stage2));
      const stage2Shield = Math.max(35, Math.round(boss.maxHp * prof.shieldPct2));
      assert.equal(boss.shield, stage2Shield);
      assert.ok(boss.bossState.phaseGuardUntil > w.time);
      assert.equal(w.player.hp, 40);
      assert.equal(Boolean(boss.nativeDeathTriggered), false);

      // 2) 同帧再砸超巨额伤害：HP 与刚生成的阶段护盾均完好保留。
      damage(w, boss, boss.maxHp * 5, { team: 'hero', element: 'fire' });
      assert.equal(boss.phase, 2);
      assert.equal(boss.hp, Math.ceil(boss.maxHp * ABYSS_BOSS_THRESHOLDS.stage2));
      assert.equal(boss.shield, stage2Shield);

      // 验证快照仍维持严格 12 字段契约。
      const snap = projectBossSnapshot(w);
      assert.deepEqual(Object.keys(snap).sort(), [
        'element', 'hp', 'id', 'maxHp', 'maxPhases', 'maxShield',
        'mechanicHint', 'name', 'phase', 'shield', 'staggerWindow', 'staggering',
      ]);

      // 3) 护幕时间内破盾前先测试护幕 90% 直接减伤，再恢复护盾并用过载破招立即解除护幕进入 2.5s 失衡。
      w.time += .1;
      const windMult = w.player.bonuses?.elementDamageMult?.wind ?? 1;
      boss.shield = 0;
      boss.bossState.observedShield = 0;
      boss.bossState.hadShield = false;
      const preGuardHp = boss.hp;
      const smallHit = Math.max(5, Math.round(boss.maxHp * .05));
      damage(w, boss, smallHit, { team: 'hero', element: 'wind' });
      assert.ok(preGuardHp - boss.hp <= smallHit * windMult * .11, `护幕期间直接扣血应减免 90%`);
      assert.ok(boss.hp >= Math.ceil(preGuardHp * .92));
      boss.shield = boss.bossState.observedShield = stage2Shield;
      boss.bossState.hadShield = true;
      damage(w, boss, stage2Shield + 20, { team: 'hero', element: 'lightning', overcharged: true });
      assert.equal(boss.bossState.interruptedCount, 1);
      assert.ok(boss.staggerUntil > w.time);
      assert.equal(boss.bossState.phaseGuardUntil, 0);

      // 推进过 2.5s 失衡期后再打向阶段 3，验证 30% 锁血与护盾。
      w.time = boss.staggerUntil + .05;
      emitSimStep(w, .05);
      damage(w, boss, boss.maxHp * 5, { team: 'hero', element: 'fire' });
      assert.equal(boss.phase, 3);
      assert.equal(boss.hp, Math.ceil(boss.maxHp * ABYSS_BOSS_THRESHOLDS.stage3));
      const stage3Shield = Math.max(24, Math.round(boss.maxHp * prof.shieldPct3));
      assert.equal(boss.shield, stage3Shield);

      // 4) 验证绝境难度阶段 3 周期开窗额外再生 14% 盾；清空护幕与护盾后测爆发韧性。
      if (diff === 'abyss') {
        boss.shield = 0;
        boss.shieldUntil = w.time;
        boss.bossState.staggerWindowUntil = 0;
        boss.abyssShieldRefreshAt = w.time + 999; // 隔离生态周期刷盾，单独验证阶段 3 开窗 14% 护盾
        w.time = boss.bossState.nextWindowAt + .01;
        emitSimStep(w, .01);
        assert.equal(boss.shield, Math.max(24, Math.round(boss.maxHp * prof.stage3WindowShieldPct)));
      }

      // 清掉护盾、护幕与适应抗性/破甲弱点，单独精确校验非失衡期 1s 窗口爆发韧性保护。
      boss.shield = 0;
      boss.shieldUntil = 0;
      boss.abyssResistances = null;
      boss.abyssCounterElement = null;
      boss.abyssSecondaryCounterElement = null;
      boss.adaptations = [];
      boss.bossState.phaseGuardUntil = 0;
      boss.bossState.staggerWindowUntil = 0;
      boss.staggerUntil = 0;
      w.time += 2;
      const beforeBurstHp = boss.hp;
      const hitAmount = beforeBurstHp; // 足以打穿阶段 3 剩余 HP 的基础爆发（受 dealt <= beforeBurstHp 截断）
      const actualWindHit = Math.min(beforeBurstHp, hitAmount * windMult);
      damage(w, boss, hitAmount, { team: 'hero', element: 'wind' });
      assert.ok(boss.hp > 0, `${diff} 非失衡期 1 秒爆破阶段 3 不应直接被秒杀`);
      const threshold = boss.maxHp * prof.burstThresholdPct;
      const expectedNet = threshold + (actualWindHit - threshold) * (1 - prof.burstRefundRatio);
      assert.ok(Math.abs((beforeBurstHp - boss.hp) - expectedNet) < 1e-6);

      // 5) 破招失衡期间解除爆发韧性，可直接打出完整伤害；阶段 3 <= 4% 斩杀线不返还、干脆击杀。
      boss.staggerUntil = w.time + 2.5;
      boss.hp = Math.round(boss.maxHp * .28);
      const staggerBefore = boss.hp;
      damage(w, boss, Math.round(boss.maxHp * .15), { team: 'hero', element: 'ice' });
      assert.ok(staggerBefore - boss.hp >= Math.round(boss.maxHp * .15) * 1.34);

      boss.staggerUntil = 0;
      w.time += 5; // 衰减窗清零后低于门槛伤害全额穿透，最后在 <= 4% 斩杀线干脆击杀并触发死后原语
      boss.hp = Math.round(boss.maxHp * .12);
      const decayBefore = boss.hp;
      const underThreshold = Math.max(2, Math.floor(boss.maxHp * Math.min(.06, prof.burstThresholdPct * .4 / windMult)));
      damage(w, boss, underThreshold, { team: 'hero', element: 'wind' });
      assert.ok(Math.abs((decayBefore - boss.hp) - underThreshold * windMult) < 1e-6);

      w.time += 5;
      boss.hp = boss.maxHp * .035; // 处于 <= 4% 斩杀线
      damage(w, boss, boss.maxHp * .20, { team: 'hero', element: 'ice' });
      assert.equal(boss.hp, 0);
      assert.equal(boss.nativeDeathTriggered, true);
    });
  }
});

test('standard 难度单打击穿多段时兜底防跳段/秒杀，并保持三阶段常规无韧性手感', t => {
  isolatedSystems(t, registerMonsterAffixesSystem, registerAbyssSystem);
  const { game } = createAbyssSession(t, 'standard', 'v45-boss-std');
  advanceToFloor(game, 5);
  const w = game.runtime;
  const boss = w.enemies.find(e => e.boss);
  boss.ward = null;
  boss.shield = 0;

  // 100% 一发超高爆发也不会直接跳过 2 阶段秒死
  damage(w, boss, boss.maxHp * 10, { team: 'hero', element: 'fire' });
  assert.equal(boss.phase, 2);
  assert.equal(boss.hp, Math.ceil(boss.maxHp * ABYSS_BOSS_THRESHOLDS.stage2));

  w.time += .1;
  boss.shield = 0;
  damage(w, boss, boss.maxHp * 10, { team: 'hero', element: 'fire' });
  assert.equal(boss.phase, 3);
  assert.equal(boss.hp, Math.ceil(boss.maxHp * ABYSS_BOSS_THRESHOLDS.stage3));

  // 标准探索进入三阶段且离开锁血帧后，不施加爆发韧性上限，可痛快收尾
  w.time += .1;
  boss.shield = 0;
  damage(w, boss, boss.maxHp * 2, { team: 'hero', element: 'fire' });
  assert.equal(boss.hp, 0);
});
