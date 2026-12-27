import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { cast, damage, stepWorld, swordAttack, triggerDash } from '../world.mjs';
import { mountEndgameHud } from '../public/hud-endgame-v45.mjs';
import { registerAbyssSystem } from '../src/abyss-spiral.mjs';
import { registerEncountersSystem } from '../src/encounters.mjs';
import { GENERATOR_VERSION_V2 } from '../src/generator.mjs';
import { createGauntletMission } from '../src/raid-gauntlet.mjs';
import { registerRelicEffectsSystem } from '../src/relic-effects.mjs';
import { computeRelicSetBonuses } from '../src/relic-sets.mjs';
import { RELIC_CATALOG, RELIC_SCHOOLS, mergeRelicModifiers } from '../src/relics.mjs';
import { rollRogueEvent } from '../src/rogue-events.mjs';
import { emitSimStep, listSimSystems, registerSimSystem, unregisterSimSystem } from '../src/sim-hooks.mjs';
import { WorldStore } from '../src/store.mjs';
import { StreamingWorld } from '../src/world.mjs';
import { Element } from './helpers/dom-element.mjs';

/** 同进程验收只注册本测试需要的系统，结束后恢复原表及原顺序。 */
function isolatedSystems(t, ...register) {
  const original = listSimSystems();
  for (const { id } of original) unregisterSimSystem(id);
  t.after(() => {
    for (const { id } of listSimSystems()) unregisterSimSystem(id);
    for (const system of original) registerSimSystem(system);
  });
  for (const add of register) add();
}

/** 用隔离数据库启动真实世界，需验证重开时才创建临时目录。 */
function session(t, { persistent = false } = {}) {
  const dir = persistent ? mkdtempSync(join(tmpdir(), 'ashwood-v45-c-')) : null;
  const filename = dir ? join(dir, 'worlds.sqlite') : ':memory:';
  let store = new WorldStore(filename);
  t.after(() => {
    if (store.db.isOpen) store.close();
    if (dir) rmSync(dir, { recursive: true, force: true });
  });
  return {
    game: new StreamingWorld(store, { startTier: 4, emptyLibrary: true }),
    reopen() {
      assert.ok(dir);
      store.close();
      store = new WorldStore(filename);
      return new StreamingWorld(store);
    },
  };
}

function near(actual, expected) {
  assert.ok(Math.abs(actual - expected) < 1e-7, actual + ' ≠ ' + expected);
}

function portals(game) {
  const doors = game.runtime.props.filter(prop => prop.portal);
  assert.ok(doors.length > 0, '当前房间有传送门');
  return doors;
}

function interact(game, prop) {
  assert.ok(prop);
  const { x, y, z, surfaceId, layer } = prop;
  Object.assign(game.runtime.player, { x, y: y + 1, z, surfaceId, layer });
  assert.equal(game.nearby()?.id, prop.id);
  game.activate();
}

/** 清掉非验收目标，清房、门禁和下一房仍走生产入口。 */
function clearRoom(game) {
  for (let wave = 0; wave < 2; wave++) {
    for (const enemy of game.runtime.enemies) enemy.hp = 0;
    game.tick(1 / 30);
    if (portals(game).every(door => door.active)) return;
  }
  assert.fail('肃清后传送门仍未开启');
}

function abyssBoss(game, adaptive = false) {
  game.setDifficulty('standard');
  game.startMission('ABYSS', { seed: 'v45-track-c-boss', adaptive });
  assert.equal(game.snapshot().combat.boss, null);
  for (let floor = 2; floor <= 5; floor++) {
    clearRoom(game);
    interact(game, portals(game)[0]);
    assert.equal(game.runtime.mission.floor, floor);
  }
  const w = game.runtime;
  const boss = w.enemies.find(enemy => enemy.boss);
  assert.ok(boss);
  return { w, boss };
}

function enterBossPhase(w, boss, ratio) {
  boss.hp = boss.maxHp * ratio;
  emitSimStep(w, 0);
}

test('深渊首领在 65% 和 30% 血线进入新阶段，快照包含机制字段', t => {
  isolatedSystems(t, registerAbyssSystem);
  const { game } = session(t);
  const { w, boss } = abyssBoss(game);
  const initial = game.snapshot().combat.boss;
  assert.deepEqual(Object.keys(initial).sort(),
    ['id', 'name', 'hp', 'maxHp', 'phase', 'maxPhases', 'shield', 'maxShield',
      'staggerWindow', 'staggering', 'mechanicHint', 'element'].sort());
  assert.equal(initial.id, boss.id);
  assert.equal(initial.name, boss.name);
  assert.equal(initial.maxPhases, 3);
  assert.equal(initial.hp, initial.maxHp);
  assert.ok(initial.mechanicHint && initial.element);

  enterBossPhase(w, boss, .651);
  assert.equal(boss.phase, 1);
  const before = w.fields.length;
  enterBossPhase(w, boss, .65);
  const stage2 = game.snapshot().combat.boss;
  assert.equal(stage2.phase, 2);
  assert.equal(stage2.hp, Math.round(boss.maxHp * .65));
  assert.equal(stage2.shield, Math.max(35, Math.round(boss.maxHp * .16)));
  assert.ok(stage2.maxShield >= stage2.shield);
  assert.equal(stage2.staggerWindow, 5);
  assert.ok(!stage2.staggering);
  assert.match(stage2.mechanicHint, /破招/);
  const hazards = w.fields.slice(before);
  assert.equal(hazards.length, 2);
  assert.ok(hazards.every(field => field.team === 'enemy' && field.dps > 0 && field.until > w.time));

  enterBossPhase(w, boss, .301);
  assert.equal(boss.phase, 2);
  boss.shield = 0;
  boss.shieldUntil = w.time;
  enterBossPhase(w, boss, .30);
  const stage3 = game.snapshot().combat.boss;
  assert.equal(stage3.phase, 3);
  assert.equal(stage3.shield, Math.max(24, Math.round(boss.maxHp * .12)));
  assert.equal(stage3.staggerWindow, 5);
  assert.equal(boss.abyssEnraged, true);
  assert.equal(w.fields.length, before + 3);
  assert.equal(w.fields.at(-1).team, 'enemy');
  enterBossPhase(w, boss, .90);
  assert.equal(game.snapshot().combat.boss.phase, 3);
});

test('四条破招路径分别打断蓄力，易伤生效，超时余波保底留 1 HP', async t => {
  for (const route of ['过载', '异系共鸣', '破盾', '累计', '超时']) {
    await t.test(route, sub => {
      isolatedSystems(sub, registerAbyssSystem);
      const { game } = session(sub);
      const { w, boss: initialBoss } = abyssBoss(game, route === '异系共鸣');
      let boss = initialBoss;
      const bossId = boss.id;
      boss.ward = null;
      boss.wardShield = 0;
      enterBossPhase(w, boss, .65);
      assert.ok(boss.shield > 0);

      if (route === '超时') {
        const state = boss.bossState;
        const { x, y, z, layer, surfaceId } = boss;
        Object.assign(w.player, { x, y, z, layer, surfaceId, hp: 3, invulnerable: 0 });
        // 隔离破招超时余波与周期性脉冲。
        state.hazardNextAt = state.staggerWindowUntil + 1;
        w.time = state.staggerWindowUntil;
        emitSimStep(w, 0);
        assert.equal(w.player.hp, 1);
        assert.equal(w.player.lastHitAmount, 2);
        assert.equal(state.interruptedCount, 0);
        assert.equal(game.snapshot().combat.boss.staggerWindow, 0);
        assert.ok(!w.defeated);
        const radius=w.effects.findLast(effect=>effect.kind==='burst').radius;
        for(const [offset,hp] of [[.05,30],[-.05,25]]){
          w.player.x=x+radius+offset;w.player.hp=30;
          w.time=state.hazardNextAt;emitSimStep(w,0);
          assert.equal(w.player.hp,hp);
        }
        return;
      }

      if (route === '异系共鸣' || route === '累计') {
        // 三阶段的下一次破招窗在阶段盾到期后单独打开。
        enterBossPhase(w, boss, .30);
        w.time = Math.max(boss.shieldUntil, boss.bossState.nextWindowAt) + .01;
        stepWorld(w, {}, 0, { locomotion: false });
        emitSimStep(w, 0);
        assert.equal(boss.shield, 0);
        assert.ok(boss.bossState.staggerWindowUntil > w.time);
        boss.hp = boss.maxHp * .65;
      }

      boss.windup = boss.rush = w.time + 3;
      if (route === '累计') {
        const threshold = boss.bossState.staggerBreakThreshold;
        damage(w, boss, threshold - 1, hero);
        assert.equal(boss.bossState.staggerBreakAccum, threshold - 1);
        assert.ok(!(boss.staggerUntil > w.time));
        damage(w, boss, 1, hero);
      } else if (route === '破盾') {
        damage(w, boss, boss.shield, hero);
        emitSimStep(w, 0);
      } else {
        const { x, y, z, surfaceId } = boss;
        Object.assign(w.player, { x, y, z, surfaceId, mana: 100 });
        const aimAtBoss = { x: 1, y: 0, targetId: bossId, targetX: x, targetY: y, targetZ: z, surfaceId };
        if (route === '过载') {
          w.skills = [spell('q', 'fire', [{ type: 'burst', x, y, z, surfaceId, radius: .5, damage: 1, element: 'fire' }])];
          assert.equal(cast(w, 'q', aimAtBoss, { overcharged: true }).overcharged, true);
        } else {
          w.skills = [spell('q', 'fire'), spell('e', 'ice')];
          cast(w, 'q', aimAtBoss);
          assert.ok(!game.snapshot().combat.boss.staggering);
          cast(w, 'e', aimAtBoss);
          assert.ok(w.effects.some(effect => effect.kind === 'resonance' && effect.pair === 'fire+ice'));
        }
        boss = w.enemies.find(enemy => enemy.id === bossId);
      }

      assert.equal(boss.bossState.interruptedCount, 1);
      assert.equal(boss.staggerUntil, w.time + 2.5);
      assert.equal(boss.windup, 0);
      assert.equal(boss.rush, 0);
      assert.equal(boss.shield, 0);
      const projected = game.snapshot().combat.boss;
      assert.equal(projected.staggerWindow, 0);
      assert.equal(projected.staggering, true);
      const hp = boss.hp;
      damage(w, boss, 10, hero);
      near(hp - boss.hp, 13.5);
    });
  }
});

test('SQLite 旧 Boss 档补齐阶段状态，回血后阶段不倒退', t => {
  isolatedSystems(t, registerAbyssSystem);
  const { game, reopen } = session(t, { persistent: true });
  const { boss } = abyssBoss(game);
  delete boss.bossState;
  delete boss.phase;
  delete boss.phaseTwoTriggered;
  boss.hp = boss.maxHp * .64;
  game.save();

  let resumed = reopen();
  let restored = resumed.runtime.enemies.find(enemy => enemy.id === boss.id);
  assert.equal(restored.phase, 2);
  assert.equal(restored.bossState.phaseEntered, 2);

  // 旧二阶段档只保存标记，且生命可能已回到阈值以上。
  delete restored.bossState;
  delete restored.phase;
  restored.phaseTwoTriggered = true;
  restored.hp = restored.maxHp * .90;
  resumed.save();
  resumed = reopen();
  restored = resumed.runtime.enemies.find(enemy => enemy.id === boss.id);
  assert.equal(restored.phase, 2);
  assert.equal(restored.bossState.phaseEntered, 2);
  assert.equal(restored.bossState.staggerWindowUntil, 0);

  enterBossPhase(resumed.runtime, restored, .30);
  delete restored.bossState;
  restored.hp = restored.maxHp * .90;
  resumed.save();
  resumed = reopen();
  assert.equal(resumed.snapshot().combat.boss.phase, 3);
  assert.equal(resumed.runtime.enemies.find(enemy => enemy.id === boss.id).bossState.phaseEntered, 3);
});

function loadout(school, count, requiredId) {
  const pool = RELIC_CATALOG.filter(relic => relic.school === school);
  const owned = requiredId
    ? [pool.find(relic => relic.id === requiredId), ...pool.filter(relic => relic.id !== requiredId)].slice(0, count)
    : pool.slice(0, count);
  return { owned, equipped: owned.map(relic => relic.id), pendingChoices: [] };
}

test('36 件圣物归属 6 大流派，2/4 件套叠加目录属性并夹逼极值', () => {
  assert.equal(RELIC_CATALOG.length, 36);
  assert.equal(new Set(RELIC_CATALOG.map(relic => relic.id)).size, 36);
  assert.deepEqual(Object.keys(RELIC_SCHOOLS).sort(), [...new Set(RELIC_CATALOG.map(relic => relic.school))].sort());
  assert.equal(Object.keys(RELIC_SCHOOLS).length, 6);

  for (const [school, definition] of Object.entries(RELIC_SCHOOLS)) {
    assert.equal(RELIC_CATALOG.filter(relic => relic.school === school).length, 6);
    const one = loadout(school, 1);
    const [inactive] = computeRelicSetBonuses([...one.equipped, ...one.equipped], RELIC_CATALOG);
    assert.deepEqual([inactive.count, inactive.activeTier], [1, 0]);

    for (const tier of [2, 4]) {
      const state = loadout(school, tier);
      const [set] = computeRelicSetBonuses(state, RELIC_CATALOG);
      assert.deepEqual([set.school, set.label, set.count, set.activeTier, set.tiers],
        [school, definition.name, tier, tier, [2, 4]]);
      assert.ok(set.summary);
      // 单件词缀作为基准，单独核对每个羁绊的净贡献。
      const affixesOnly = mergeRelicModifiers({
        ...state, owned: state.owned.map(relic => ({ ...relic, school: '' })),
      });
      const mods = mergeRelicModifiers(state);
      assert.deepEqual(mods.setBonuses, [set]);
      switch (school) {
        case 'blade-dash':
          near(mods.moveSpeedScale, affixesOnly.moveSpeedScale * 1.06);
          near(mods.setEffects.dashCooldownScale, .88);
          break;
        case 'dual-resonance':
          near(mods.areaScale, affixesOnly.areaScale * 1.08);
          near(mods.elementDamageMult.fire, affixesOnly.elementDamageMult.fire * (tier === 4 ? 1.12 : 1));
          break;
        case 'overcharge-brand':
          near(mods.cooldownScale, affixesOnly.cooldownScale);
          assert.equal(mods.setEffects.overchargeBonus, tier === 4 ? .25 : undefined);
          break;
        case 'companion-anchor':
          near(mods.setEffects.companionDamageMult, .85);
          assert.equal(mods.maxHpBonus - affixesOnly.maxHpBonus, tier === 4 ? 18 : 0);
          break;
        case 'highground-knock':
          near(mods.moveSpeedScale, affixesOnly.moveSpeedScale * 1.06);
          near(mods.areaScale, affixesOnly.areaScale * (tier === 4 ? 1.14 : 1));
          near(mods.setEffects.highgroundDamageBonus, .14);
          break;
        case 'bastion-counter':
          assert.equal(mods.maxHpBonus - affixesOnly.maxHpBonus, tier === 4 ? 24 : 0);
          assert.equal(mods.shieldCapBonus - affixesOnly.shieldCapBonus, tier === 4 ? 20 : 0);
          break;
      }

      const extremes = mergeRelicModifiers(state, {
        moveSpeedScale: 10, cooldownScale: .01, areaScale: 10, maxHpBonus: 1000,
        maxManaBonus: 1000, shieldCapBonus: 1000, elementDamageMult: { fire: 10 },
      });
      assert.deepEqual([extremes.moveSpeedScale, extremes.cooldownScale, extremes.areaScale,
        extremes.maxHpBonus, extremes.maxManaBonus, extremes.shieldCapBonus, extremes.elementDamageMult.fire],
      [1.65, .50, 1.85, 260, 240, 160, 2.5]);
    }
  }
});

/** 通过档案装配并核对快照，再把战斗目标放入无障碍的确定性测场。 */
function relicArena(t, school, tier = 4, requiredId) {
  const { game } = session(t);
  const state = loadout(school, tier, requiredId);
  game.profile.change('fixture', '发放目录圣物并解锁第四槽', profile => {
    profile.relics.owned = [...RELIC_CATALOG];
  });
  for (const id of state.equipped) game.equipRelic(id);
  game.startMission('ABYSS', { seed: 'v45-track-c-relics', adaptive: false });
  const snapshot = game.snapshot();
  assert.deepEqual(snapshot.relics.equipped, state.equipped);
  assert.deepEqual(snapshot.relics.setBonuses, computeRelicSetBonuses(state, RELIC_CATALOG));
  assert.equal(snapshot.relics.setBonuses[0].activeTier, tier);
  const w = game.runtime;
  Object.assign(w, { space: null, time: 1, enemies: [], props: [], companions: [] });
  w.grid.walls = [];
  Object.assign(w.player, { x: 6, y: 8, z: 0, surfaceId: 'terrain', mana: 80, shield: 0, invulnerable: 0 });
  return w;
}

function target(w, id = 'target', x = 7.3, y = 8, extra = {}) {
  const enemy = { id, kind: 'rusher', x, y, z: w.player.z, surfaceId: w.player.surfaceId,
    hp: 500, maxHp: 500, ...extra };
  w.enemies.push(enemy);
  return enemy;
}

function spell(slot, element, ops = []) {
  return {
    id: 'v45-test-' + slot, name: '测试术式', slot, element, manaCost: 20, cooldown: .5, duration: .8, spaceVersion: 2,
    source: 'function step(view,event,memory){return {memory,ops:' + JSON.stringify([...ops, { type: 'end' }]) + '}}',
  };
}

const aim = { x: 1, y: 0, targetX: 7.3, targetY: 8 };
const hero = { team: 'hero' };

test('剑舞四件让连击回魔风波，闪避后首剑额外增伤', t => {
  isolatedSystems(t, registerRelicEffectsSystem);
  for (const dash of [false, true]) {
    const control = relicArena(t, 'blade-dash', 2);
    const set = relicArena(t, 'blade-dash');
    for (const w of [control, set]) {
      target(w);
      if (dash) assert.equal(triggerDash(w, aim), true);
      else Object.assign(w.player, { comboStep: 2, comboUntil: 2 });
      swordAttack(w, aim);
    }
    const baseDamage = 500 - control.enemies[0].hp;
    assert.ok(baseDamage > 0);
    const bonusDamage = 12 * set.player.bonuses.elementDamageMult.wind;
    near(500 - set.enemies[0].hp, baseDamage * (dash ? 1.3 : 1) + bonusDamage);
    near(set.player.mana - control.player.mana, 8);
    assert.equal(set.effects.filter(effect => effect.kind === 'burst' && effect.element === 'wind').length, 1);
  }
});

test('万象二件交替返魔，四件追加共鸣震爆', t => {
  isolatedSystems(t, registerRelicEffectsSystem);
  const damageByTier = [];
  for (const tier of [2, 4]) {
    const w = relicArena(t, 'dual-resonance', tier);
    target(w);
    w.skills = [spell('q', 'fire'), spell('e', 'ice')];
    cast(w, 'q', aim);
    near(w.player.mana, 60);
    w.time += 3;
    cast(w, 'e', aim);
    near(w.player.mana, 43);
    damageByTier.push(500 - w.enemies[0].hp);
    assert.equal(w.effects.some(effect => effect.kind === 'burst' && effect.element === 'ice' && effect.radius === 3.5),
      tier === 4);
  }
  assert.ok(damageByTier[1] > damageByTier[0]);
});

test('过载噬印补充把控，四件爆轰传播灼烧与感电', t => {
  isolatedSystems(t, registerRelicEffectsSystem);
  for (const tier of [2, 4]) {
    const w = relicArena(t, 'overcharge-brand', tier, 'brand-detonator');
    const marked = target(w, 'marked', 7.3, 8, { burnUntil: 5 });
    const neighbor = target(w, 'neighbor', 9.8, 8);
    damage(w, marked, 10, hero);
    assert.equal(w.player.focusStacks, 1);
    assert.equal(neighbor.burnUntil > w.time, tier === 4);
    assert.equal(neighbor.shockUntil > w.time, tier === 4);
    w.time += 4;
    const unmarked = target(w, 'unmarked', 18, 8);
    damage(w, unmarked, 12, { ...hero, overcharged: true });
    near(500 - unmarked.hp, tier === 4 ? 15 : 12);
    w.skills = [spell('q', 'fire')];
    assert.equal(cast(w, 'q', aim, { overcharged: true }).overcharged, true);
    assert.equal(w.player.focusStacks, 2);
  }
});

test('机枢二件补盾回魔，四件令巡修员与图腾各自释放脉波', t => {
  isolatedSystems(t, registerRelicEffectsSystem);
  for (const tier of [2, 4]) {
    const w = relicArena(t, 'companion-anchor', tier);
    const partner = { id: 'partner', kind: 'companion', team: 'hero', hp: 90, x: 7.3, y: 8, z: 0, surfaceId: 'terrain' };
    w.companions.push(partner);
    w.props.push({ id: 'totem', kind: 'decoy', team: 'hero', hp: 90, x: 17, y: 8, z: 0, surfaceId: 'terrain', until: 15 });
    target(w, 'near-partner');
    target(w, 'near-totem', 17, 8);
    emitSimStep(w, 0);
    near(partner.damageTakenMult, .85);
    assert.equal(w.player.shield, 0);
    w.time += 4;
    emitSimStep(w, 0);
    assert.equal(w.player.shield, 4);
    assert.equal(w.player.mana, 83);
    w.skills = [spell('q', 'ice')];
    cast(w, 'q', aim);
    assert.ok(w.enemies.every(enemy => (enemy.hp < 500) === (tier === 4)));
    assert.deepEqual(w.effects.filter(effect => effect.kind === 'burst').map(effect => effect.element),
      tier === 4 ? ['lightning', 'plant'] : []);
  }
});

test('高台二件加伤，四件追加风压减速，平地无加成', t => {
  isolatedSystems(t, registerRelicEffectsSystem);
  for (const tier of [2, 4]) {
    const w = relicArena(t, 'highground-knock', tier);
    const flat = target(w, 'flat', 16, 8);
    damage(w, flat, 10, hero);
    near(flat.hp, 490);
    w.player.z = 3;
    const elevated = target(w, 'elevated');
    const nearby = target(w, 'nearby', 8.1, 8);
    damage(w, elevated, 10, hero);
    const pulseDamage = tier === 4 ? 16 * w.player.bonuses.elementDamageMult.wind : 0;
    near(500 - elevated.hp, 11.4 + pulseDamage);
    near(500 - nearby.hp, pulseDamage);
    assert.equal(nearby.chillUntil > w.time, tier === 4);
  }
});

test('铁壁持盾减伤并补魔，四件破盾时冰震冻结近敌', t => {
  isolatedSystems(t, registerRelicEffectsSystem);
  for (const tier of [2, 4]) {
    const w = relicArena(t, 'bastion-counter', tier);
    const nearby = target(w);
    Object.assign(w.player, { shield: 20, shieldUntil: 10 });
    const hp = w.player.hp;
    damage(w, w.player, 10, { team: 'enemy', scaledDamage: true });
    near(w.player.shield, 11);
    near(w.player.hp, hp);
    near(w.player.mana, 85);
    w.time += 2;
    damage(w, w.player, 20, { team: 'enemy', scaledDamage: true });
    near(w.player.shield, 0);
    near(w.player.hp, hp - 7);
    near(w.player.mana, 90);
    assert.equal(nearby.freezeUntil > w.time, tier === 4);
    assert.equal(nearby.hp < 500, tier === 4);
  }
});

/** 从种子选出能通过真实门进入目标事件的路线。 */
function raidEvent(game, kind) {
  game.setDifficulty('standard');
  let mission;
  let destination;
  for (let index = 0; index < 256 && !destination; index++) {
    mission = createGauntletMission('v45-c-raid-' + index, 'standard', { tier: 4 });
    destination = mission.rooms[0].rewardPreview.find(option =>
      option.eventKind && rollRogueEvent(mission.seed, option.layoutId, option.eventKind).kind === kind);
  }
  assert.ok(destination, '找得到 ' + kind + ' 的七房路线');
  game.store.createWorld('R', '区域行动', mission.seed, 'raid', GENERATOR_VERSION_V2);
  game.enter('R', { mission });
  assert.equal(game.snapshot().mission.pendingEvent, null);
  assert.equal(mission.totalRooms, 7);
  clearRoom(game);
  interact(game, portals(game).find(door => door.portalOption.layoutId === destination.layoutId));
  assert.equal(game.runtime.mission.roomIndex, 1);
  const event = game.snapshot().mission.pendingEvent;
  assert.equal(event?.kind, kind);
  assert.ok(event.title && event.subtitle);
  assert.ok(event.choices.some(choice => choice.id === 'skip'));
  assert.ok(event.choices.every(choice => choice.label && choice.costText && choice.rewardText && choice.riskText));
  return event;
}

test('七房事件通过抉择结算血契、锻炉、置换和跳过', async t => {
  isolatedSystems(t);
  for (const [kind, id] of [
    ['blood-pact', 'pact-crimson'], ['overload-forge', 'forge-temper'],
    ['salvage-broker', 'broker-relic'], ['blood-pact', 'skip'],
  ]) {
    await t.test(id, sub => {
      const { game, reopen } = session(sub, { persistent: id === 'pact-crimson' });
      const event = raidEvent(game, kind);
      game.profile.grant({ salvage: 40 }, 'fixture', '事件测试材料');
      const { player: p, time } = game.runtime;
      Object.assign(p, { hp: 40, mana: 0, shield: 0 });
      const { salvage, researchPoints, relics } = game.profile.state;
      const choices = relics.pendingChoices.length;
      assert.deepEqual(game.chooseMissionEvent(id), { ok: true, eventId: event.id, kind, choiceId: id });
      const profile = game.profile.state;
      assert.equal(game.snapshot().mission.pendingEvent, null);
      assert.deepEqual(game.runtime.mission.resolvedEvents, [event.id]);
      assert.equal(profile.researchPoints, researchPoints);

      if (id === 'pact-crimson') {
        assert.equal(p.hp, 30);
        assert.equal(p.mana, p.maxMana);
        assert.deepEqual(p.altarBoon, { element: 'fire', until: time + 45 });
        assert.equal(profile.salvage, salvage + 24);
        const resumed = reopen();
        assert.equal(resumed.snapshot().mission.pendingEvent, null);
        assert.deepEqual(resumed.runtime.mission.resolvedEvents, [event.id]);
        assert.equal(resumed.profile.state.salvage, salvage + 24);
      } else if (id === 'forge-temper') {
        assert.equal(p.hp, 70);
        assert.equal(p.forgedSwordUntil, time + 45);
        assert.equal(profile.salvage, salvage - 12);
      } else if (id === 'broker-relic') {
        assert.equal(profile.salvage, salvage - 20);
        assert.equal(profile.relics.pendingChoices.length, choices + 1);
        assert.ok(profile.relics.pendingChoices.at(-1).options.length > 0);
      } else {
        assert.equal(p.hp, 40);
        assert.equal(p.mana, 0);
        assert.equal(profile.salvage, salvage);
        assert.equal(profile.relics.pendingChoices.length, choices);
      }
    });
  }
});

test('悬赏封门，遭遇钩子在双精锐击破后发奖一次，步进开门，重开保持结算', t => {
  isolatedSystems(t, registerEncountersSystem);
  const { game, reopen } = session(t, { persistent: true });
  const event = raidEvent(game, 'bounty-trial');
  clearRoom(game);
  const w = game.runtime;
  const room = w.mission.rooms[w.mission.roomIndex];
  const beforeSalvage = game.profile.state.salvage;
  const beforeChoices = game.profile.state.relics.pendingChoices.length;
  const doors = portals(game);

  game.chooseMissionEvent('bounty-accept');
  assert.deepEqual(w.mission.resolvedEvents, [event.id]);
  assert.equal(game.snapshot().mission.pendingEvent, null);
  assert.equal(room.cleared, false);
  assert.ok(doors.every(door => !door.active));
  interact(game, doors[0]);
  assert.equal(w.mission.roomIndex, 1);
  const trial = room.bountyTrial;
  const elites = w.enemies.filter(enemy => trial.enemyIds.includes(enemy.id));
  assert.equal(trial.eventId, event.id);
  assert.equal(elites.length, 2);
  assert.ok(elites.every(enemy => enemy.elite && enemy.hp > 0 && enemy.bountyTrialId === event.id));

  damage(w, elites[0], 10_000, hero);
  game.tick(1 / 30);
  assert.equal(elites[0].hp, 0);
  assert.ok(elites[1].hp > 0);
  assert.equal(trial.claimed, false);
  assert.equal(game.profile.state.salvage, beforeSalvage);
  assert.ok(doors.every(door => !door.active));

  damage(w, elites[1], 10_000, hero);
  assert.equal(elites[1].hp, 0);
  assert.equal(trial.claimed, true, '最后一击触发遭遇结算');
  const claimId = w.mission.runId + ':' + event.id + ':bounty';
  assert.equal(game.profile.state.relics.pendingChoices.at(-1).choiceId, claimId);
  for (let i = 0; i < 3; i++) {
    emitSimStep(w, 1 / 30);
    game.tick(1 / 30);
  }
  assert.ok(doors.every(door => door.active));
  assert.equal(game.profile.state.salvage, beforeSalvage + 36);
  assert.equal(game.profile.state.relics.pendingChoices.length, beforeChoices + 1);
  assert.equal(game.profile.state.claimedChests.filter(id => id === claimId).length, 1);

  const resumed = reopen();
  const savedRoom = resumed.runtime.mission.rooms[resumed.runtime.mission.roomIndex];
  assert.equal(savedRoom.bountyTrial.claimed, true);
  assert.equal(resumed.snapshot().mission.pendingEvent, null);
  assert.deepEqual(resumed.runtime.mission.resolvedEvents, [event.id]);
  assert.ok(portals(resumed).every(door => door.active));
  assert.throws(() => resumed.chooseMissionEvent('bounty-accept'), /没有可处理/);
  emitSimStep(resumed.runtime, 1 / 30);
  resumed.tick(1 / 30);
  assert.equal(resumed.profile.state.salvage, beforeSalvage + 36);
  assert.equal(resumed.profile.state.relics.pendingChoices.length, beforeChoices + 1);
});

test('残骸不足时淬剑和换圣物均回滚完整检查点', async t => {
  isolatedSystems(t);
  for (const [kind, choiceId, cost] of [
    ['overload-forge', 'forge-temper', 12], ['salvage-broker', 'broker-relic', 20],
  ]) {
    await t.test(choiceId, sub => {
      const { game, reopen } = session(sub, { persistent: true });
      const event = raidEvent(game, kind);
      game.profile.change('fixture', '材料差一枚', profile => { profile.salvage = cost - 1; });
      Object.assign(game.runtime.player, { hp: 40, mana: 10 });
      game.save();
      const profile = structuredClone(game.profile.state);
      const mission = structuredClone(game.runtime.mission);
      const verify = current => {
        assert.deepEqual(current.snapshot().mission.pendingEvent, event);
        assert.deepEqual(current.runtime.mission, mission);
        assert.deepEqual(current.runtime.mission.resolvedEvents, []);
        assert.deepEqual(current.profile.state, profile);
        assert.equal(current.runtime.player.hp, 40);
        assert.equal(current.runtime.player.mana, 10);
        assert.equal(current.runtime.player.forgedSwordUntil, undefined);
      };
      assert.throws(() => game.chooseMissionEvent(choiceId), /残骸材料不足/);
      verify(game);
      const resumed = reopen();
      verify(resumed);
      resumed.profile.grant({ salvage: 1 }, 'fixture', '补足材料后重试');
      assert.equal(resumed.chooseMissionEvent(choiceId).ok, true);
      assert.equal(resumed.profile.state.salvage, 0);
      assert.deepEqual(resumed.runtime.mission.resolvedEvents, [event.id]);
    });
  }
});

test('七房行动走完整条路线，离开事件房时丢弃未决选项', t => {
  isolatedSystems(t);
  const { game } = session(t);
  const event = raidEvent(game, 'blood-pact');
  for (let roomIndex = 2; roomIndex < 7; roomIndex++) {
    clearRoom(game);
    const door = portals(game).find(candidate => !candidate.portalOption.eventKind);
    game.runtime.player.rootUntil=game.runtime.time+20;
    interact(game, door);
    assert.equal(game.runtime.player.rootUntil,0);
    assert.equal(game.runtime.mission.roomIndex, roomIndex);
    assert.equal(game.snapshot().mission.pendingEvent, null);
  }
  assert.ok(!game.runtime.mission.resolvedEvents.includes(event.id));
  assert.ok(game.snapshot().combat.boss, '第七房有首领');
});

test('深渊休息房与奇遇房自动挂出事件，传送会清掉上一层的未决卡', t => {
  isolatedSystems(t);
  const { game } = session(t);
  game.startMission('ABYSS', { seed: 'v45-track-c-rest-5', adaptive: false });
  const w = game.runtime;
  const visited = { rest: false, encounter: false, cleared: false };
  for (let floor = 2; floor <= 14 && !Object.values(visited).every(Boolean); floor++) {
    clearRoom(game);
    const oldEvent = game.snapshot().mission.pendingEvent;
    const doors = portals(game);
    const next = doors.find(door => door.portalOption.templateId === 'wager-altar') ?? doors[0];
    Object.assign(w.player,{rootUntil:w.time+20,snaredUntil:w.time+8,frostSlowUntil:w.time+3});
    interact(game, next);
    assert.deepEqual([w.player.rootUntil,w.player.snaredUntil,w.player.frostSlowUntil],[0,0,0]);
    assert.equal(w.mission.floor, floor);
    const room = w.mission.rooms[0];
    const event = game.snapshot().mission.pendingEvent;
    if (room.rest) {
      assert.ok(event?.id);
      visited.rest = true;
    } else if (room.eventKind === 'wager') {
      assert.equal(event?.kind, 'bounty-trial');
      visited.encounter = true;
    } else {
      assert.equal(event, null);
      if (oldEvent) visited.cleared = true;
    }
    if (oldEvent) {
      assert.notEqual(event?.id, oldEvent.id);
      assert.ok(!w.mission.resolvedEvents.includes(oldEvent.id));
    }
  }
  assert.deepEqual(visited, { rest: true, encounter: true, cleared: true });
});

/** 复用最小 DOM，捕捉属性、样式、节点结构和监听器的所有写入。 */
function mockDom({ nativeEvents = true, lookupBody = true, withWorldHud = true, withHead = true } = {}) {
  const stats = { writes: 0, layouts: 0 };
  const listeners = new Map();
  const layoutKeys = new Set(['getBoundingClientRect', 'getClientRects', 'offsetHeight', 'offsetWidth',
    'offsetTop', 'offsetLeft', 'clientHeight', 'clientWidth', 'scrollHeight', 'scrollWidth', 'getComputedStyle']);
  const mutations = new Set(['appendChild', 'append', 'insertBefore', 'remove', 'replaceChildren',
    'setAttribute', 'removeAttribute', 'toggle']);
  const traps = {
    get(node, key, receiver) {
      if (layoutKeys.has(key)) {
        stats.layouts++;
        assert.fail('HUD 读取了布局 API ' + key);
      }
      const value = Reflect.get(node, key, receiver);
      if (mutations.has(key) && typeof value === 'function') {
        return (...args) => {
          stats.writes++;
          return Reflect.apply(value, receiver, args);
        };
      }
      return value;
    },
    set(node, key, value, receiver) {
      stats.writes++;
      return Reflect.set(node, key, value, receiver);
    },
    deleteProperty(node, key) {
      stats.writes++;
      return Reflect.deleteProperty(node, key);
    },
    defineProperty(node, key, descriptor) {
      stats.writes++;
      return Reflect.defineProperty(node, key, descriptor);
    },
  };

  function createElement(tag) {
    stats.writes++;
    const node = new Element(tag);
    for (const key of ['style', 'dataset', 'classList', 'attributes', 'children']) {
      node[key] = new Proxy(node[key], traps);
    }
    const element = new Proxy(node, traps);
    if (nativeEvents && tag === 'button') {
      const types = new Map();
      listeners.set(element, types);
      node.addEventListener = (type, handler) => {
        stats.writes++;
        if (!types.has(type)) types.set(type, new Set());
        types.get(type).add(handler);
      };
      node.removeEventListener = (type, handler) => {
        stats.writes++;
        types.get(type)?.delete(handler);
      };
    }
    return element;
  }

  const html = createElement('html');
  const body = createElement('body');
  const head = withHead ? createElement('head') : undefined;
  if (head) html.append(head);
  html.append(body);
  const worldHud = withWorldHud ? createElement('div') : null;
  if (worldHud) {
    worldHud.id = 'worldHud';
    const frame = createElement('main');
    body.append(frame);
    frame.append(worldHud);
  }
  const doc = new Proxy({
    ...(lookupBody ? { body } : {}), head, createElement,
    getElementById: id => html.querySelector('#' + id),
    querySelector: selector => lookupBody || selector !== 'body' ? html.querySelector(selector) : null,
  }, traps);
  return {
    doc, html, body, head, worldHud, stats,
    click(node) {
      for (const handler of listeners.get(node)?.get('click') ?? []) handler();
      node.onclick?.();
    },
    listenerCount: () => [...listeners.values()].reduce((total, types) => total + (types.get('click')?.size ?? 0), 0),
  };
}

function hudSnapshot() {
  return {
    location: 'world',
    combat: { boss: {
      id: 'boss', name: '圣殿巨卫', phase: 2, maxPhases: 3, hp: 130, maxHp: 200, shield: 20, maxShield: 40,
      staggerWindow: 3.2, staggering: false, mechanicHint: '以过载打断蓄力', element: 'fire',
    } },
    relics: { setBonuses: [
      { school: 'blade-dash', label: '剑舞突袭', count: 2, activeTier: 2, summary: '移速提高' },
      { school: 'bastion-counter', label: '铁壁反制', count: 4, activeTier: 4, summary: '破盾冰震' },
      { school: 'dual-resonance', label: '万象共鸣', count: 1, activeTier: 0, summary: '二件返魔' },
    ] },
    mission: { runId: 'run-1', pendingEvent: {
      id: 'event-1', title: '血契祭坛', subtitle: '古木根须下的血契石板',
      choices: [{ id: 'pact-crimson', label: '献血换能', costText: '消耗生命', rewardText: '魔力回满', riskText: '保底留 1 HP' }],
    } },
  };
}

test('独立 HUD 按字段更新，静止及等值快照零 DOM 写入，布局查询始终为零', t => {
  const dom = mockDom();
  const picked = [];
  const closed = [];
  const hud = mountEndgameHud({
    rootDoc: dom.doc, onEventChoice: (...args) => picked.push(args), onClose: event => closed.push(event),
  });
  t.after(hud.dispose);
  const root = dom.doc.getElementById('v45EndgameHud');
  const style = dom.doc.getElementById('v45-endgame-style');
  assert.equal(root.parentElement, dom.worldHud);
  assert.equal(style.parentElement, dom.head);
  assert.equal(dom.html.querySelectorAll('#v45-endgame-style').length, 1);
  const get = suffix => root.querySelector('.v45-eg-' + suffix);
  const boss = get('boss'), event = get('event');
  assert.equal(get('relics'), null);
  assert.ok(boss.hidden && event.hidden);
  dom.stats.writes = 0;
  hud.sync({ location: 'camp' }, 0);
  assert.deepEqual(dom.stats, { writes: 0, layouts: 0 });

  const snapshot = hudSnapshot();
  hud.sync(snapshot, 1000);
  assert.ok(!boss.hidden && !event.hidden);
  assert.equal(root.querySelectorAll('.v45-eg-relic').length, 0);
  assert.equal(get('name').textContent, '圣殿巨卫');
  assert.equal(get('phase').textContent, '阶段 2/3');
  assert.equal(get('phase').dataset.element, 'fire');
  assert.equal(get('hp').textContent, '130 / 200');
  assert.equal(get('hp').querySelector('.v45-eg-fill').style.width, '65%');
  assert.equal(get('shield').textContent, '护盾 20 / 40');
  assert.equal(get('shield').querySelector('.v45-eg-fill').style.width, '50%');
  assert.ok(boss.classList.contains('is-stagger-window'));
  assert.equal(get('stagger').textContent, '破招 · 3.2 秒');
  assert.equal(get('hint').textContent, '以过载打断蓄力');

  assert.equal(get('event-title').textContent, '血契祭坛');
  assert.equal(get('event-subtitle').textContent, '古木根须下的血契石板');
  const choice = get('choice'), close = get('close');
  assert.equal(choice.querySelector('.v45-eg-choice-label').textContent, '献血换能');
  assert.deepEqual(choice.querySelectorAll('.v45-eg-choice-detail').map(node => node.textContent),
    ['消耗生命', '魔力回满', '保底留 1 HP']);
  assert.equal(close.textContent, '暂收');

  dom.stats.writes = 0;
  for (let i = 0; i < 6; i++) hud.sync(snapshot, 1016 + 16 * i);
  const equivalent = structuredClone(snapshot);
  hud.sync(equivalent, 1200);
  assert.deepEqual(dom.stats, { writes: 0, layouts: 0 });
  assert.equal(dom.doc.getElementById('v45-endgame-style'), style);
  dom.click(choice);
  assert.deepEqual(picked, [['pact-crimson', equivalent.mission.pendingEvent]]);
  assert.equal(picked[0][1], equivalent.mission.pendingEvent);

  const next = structuredClone(snapshot);
  next.combat.boss.staggerWindow = 2.5;
  hud.sync(next, 1208);
  assert.equal(get('stagger').textContent, '破招 · 2.5 秒');
  Object.assign(next.combat.boss, { hp: 60, phase: 3, shield: 0, staggerWindow: 0, staggering: true });
  hud.sync(next, 1216);
  assert.equal(get('phase').textContent, '阶段 3/3');
  assert.equal(get('hp').querySelector('.v45-eg-fill').style.width, '30%');
  assert.equal(get('shield').hidden, true);
  assert.ok(!boss.classList.contains('is-stagger-window') && boss.classList.contains('is-staggering'));
  assert.equal(get('stagger').textContent, '失衡易伤');
  assert.equal(get('choice'), choice);

  dom.click(close);
  assert.equal(event.hidden, true);
  assert.deepEqual(closed, [next.mission.pendingEvent]);
  dom.stats.writes = 0;
  hud.sync(next, 1232);
  dom.click(choice);
  dom.click(close);
  assert.equal(picked.length, 1);
  assert.equal(closed.length, 1);
  assert.deepEqual(dom.stats, { writes: 0, layouts: 0 });

  const third = structuredClone(next);
  third.mission.pendingEvent.id = 'event-2';
  third.relics.setBonuses[0].activeTier = third.relics.setBonuses[0].count = 4;
  hud.sync(third, 1248);
  assert.equal(event.hidden, false);
  assert.equal(root.querySelectorAll('.v45-eg-relic').length, 0);
  assert.notEqual(get('choice'), choice);
  dom.click(choice);
  assert.equal(picked.length, 1, '卸下的选项已注销');

  const newChoice = get('choice');
  third.mission.pendingEvent.choices[0].riskText = '失去护盾';
  hud.sync(third, 1264);
  assert.notEqual(get('choice'), newChoice);
  assert.ok(get('choice').textContent.includes('失去护盾'));
  hud.sync({ ...third, location: 'camp' }, 1280);
  assert.ok(boss.hidden && event.hidden);
  hud.sync(third, 1296);
  const finalChoice = get('choice');
  assert.equal(dom.listenerCount(), 2);
  hud.dispose();
  assert.equal(dom.doc.getElementById('v45EndgameHud'), null);
  assert.equal(dom.doc.getElementById('v45-endgame-style'), null);
  assert.equal(dom.listenerCount(), 0);
  dom.stats.writes = 0;
  dom.click(finalChoice);
  dom.click(close);
  hud.dispose();
  hud.sync(third, 1312);
  assert.deepEqual(dom.stats, { writes: 0, layouts: 0 });
  assert.equal(picked.length, 1);
  assert.equal(closed.length, 1);
});

test('HUD 重复挂载共用单个样式，最小 DOM 与 body 回退可用', t => {
  const dom = mockDom({ nativeEvents: false, lookupBody: false, withHead: false });
  const snapshot = hudSnapshot();
  const first = mountEndgameHud({ rootDoc: dom.doc });
  t.after(first.dispose);
  first.sync(snapshot, 0);
  const firstRoot = dom.doc.getElementById('v45EndgameHud');
  const staleButton = firstRoot.querySelector('.v45-eg-choice');
  const style = dom.doc.getElementById('v45-endgame-style');
  assert.equal(style.parentElement, dom.body);
  let picked = 0;
  let closed = 0;
  const second = mountEndgameHud({ rootDoc: dom.doc, onEventChoice: () => picked++, onClose: () => closed++ });
  t.after(second.dispose);
  assert.equal(firstRoot.parentElement, null);
  assert.equal(staleButton.onclick, null);
  assert.equal(dom.html.querySelectorAll('#v45-endgame-style').length, 1);
  assert.equal(dom.doc.getElementById('v45-endgame-style'), style);
  first.dispose();
  second.sync(snapshot, 0);
  const root = dom.doc.getElementById('v45EndgameHud');
  const choice = root.querySelector('.v45-eg-choice'), close = root.querySelector('.v45-eg-close');
  dom.click(choice);
  dom.click(close);
  assert.deepEqual([picked, closed], [1, 1]);
  second.dispose();
  assert.equal(choice.onclick, null);
  assert.equal(close.onclick, null);
  assert.equal(dom.doc.getElementById('v45-endgame-style'), null);
  assert.equal(dom.doc.getElementById('v45EndgameHud'), null);
  assert.equal(dom.stats.layouts, 0);

  const bodyOnly = mockDom({ withWorldHud: false });
  const suppliedStyle = bodyOnly.doc.createElement('style');
  suppliedStyle.id = 'v45-endgame-style';
  bodyOnly.head.append(suppliedStyle);
  const fallback = mountEndgameHud({ rootDoc: bodyOnly.doc });
  t.after(fallback.dispose);
  assert.equal(bodyOnly.doc.getElementById('v45EndgameHud').parentElement, bodyOnly.body);
  assert.equal(bodyOnly.html.querySelectorAll('#v45-endgame-style').length, 1);
  fallback.dispose();
  assert.equal(bodyOnly.doc.getElementById('v45-endgame-style'), suppliedStyle);
  assert.doesNotThrow(() => {
    const empty = mountEndgameHud({ rootDoc: {} });
    empty.sync(snapshot, 1);
    empty.dispose();
  });
});
