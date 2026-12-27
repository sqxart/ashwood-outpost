import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { initAbilityRuntime } from '../ability.mjs';
import { damage, move } from '../world.mjs';
import { MemoryStore } from '../src/memory-store.mjs';
import { clearSimSystems } from '../src/sim-hooks.mjs';
import { setTrialManuals } from '../src/trial-manuals.mjs';
import { StreamingWorld, registerWorldSystems, setWorldFixtures, RANGE_DUMMY_PRESETS } from '../src/world.mjs';
import { ARCHETYPES, SPECIES_CATALOG, MONSTER_CATALOG, AFFIX_CATALOG } from '../public/monster-catalog.mjs';

const seedSpells = JSON.parse(readFileSync(new URL('../fixtures/seed-spells.json', import.meta.url), 'utf8'));
const trialManuals = JSON.parse(readFileSync(new URL('../fixtures/trial-manuals.json', import.meta.url), 'utf8'));

function createGame(t) {
  clearSimSystems();
  registerWorldSystems();
  t.after(clearSimSystems);
  setWorldFixtures({ library: seedSpells, seedSpells });
  setTrialManuals(trialManuals);
  initAbilityRuntime({ seedSpells });
  const store = new MemoryStore();
  const game = new StreamingWorld(store, { startTier: 0, warmInspections: false });
  t.after(() => { game.cancelInspections(); store.close?.(); });
  return game;
}

const tick = (game, n) => { for (let i = 0; i < n; i++) game.tick(1 / 30); };
const enterRange = game => {
  const spell = game.library.find(s => typeof s.source === 'string' && s.source.trim());
  assert.ok(spell, '需要可试放的种子法术');
  game.enterTrialRange(spell.id);
  return game.runtime;
};

test('靶场标准桩：默认双排 6 靶、自由受推拉且超过 3 秒不归位，已移除 cluster 预设', t => {
  const game = createGame(t);
  const w = enterRange(game);
  assert.ok(!RANGE_DUMMY_PRESETS.includes('cluster'), '应已移除 cluster 预设');
  assert.throws(() => game.setRangeOptions({ dummyPreset: 'cluster' }), /未知的木桩预设/);

  const centerIds = ['range-dummy-a', 'range-dummy-b', 'range-dummy-c', 'range-dummy-d', 'range-dummy-e', 'range-dummy-f'];
  const center = centerIds.map(id => w.enemies.find(e => e.id === id));
  assert.ok(center.every(Boolean), '默认标准桩应生成 range-dummy-a..f 共 6 靶');
  assert.ok(center.every(e => e.maxHp >= 3000 && e.maxHp <= 3600), '标准桩血量应为 3000–3600');
  const dummyA = center[0];
  const dummyC = center[2];
  const dummyF = center[5];
  const prism = w.enemies.find(e => e.id === 'range-prism-target');
  const terrace = w.enemies.find(e => e.id === 'range-terrace');
  assert.equal(dummyA.maxHp, 3000);
  assert.equal(dummyC.maxHp, 3600);
  assert.equal(prism.maxHp, 2400);
  assert.equal(terrace.maxHp, 3000);
  assert.equal(terrace.x, 15.2);
  assert.equal(terrace.y, 5.15);
  assert.equal(terrace.z, 4);

  const frontRow = center.filter(e => e.y >= 12);
  const backRow = center.filter(e => e.y < 12);
  assert.equal(frontRow.length, 3, '前排应为 3 靶');
  assert.equal(backRow.length, 3, '后排应为 3 靶');

  move(w, dummyA, 2.5, -1.2, 0.3, true);
  move(w, dummyF, 1.5, 0.8, 0.3, true);
  const movedAX = dummyA.x, movedAY = dummyA.y;
  const movedFX = dummyF.x, movedFY = dummyF.y;
  assert.ok(Math.hypot(movedAX - 15.6, movedAY - 13.2) > 2, '前排主靶应能被推/拉离原位');
  assert.ok(Math.hypot(movedFX - 18.2, movedFY - 13.0) > 1.2, '前右假人应能被推/拉离原位');
  tick(game, 100);
  assert.ok(Math.abs(dummyA.x - movedAX) < 1e-6 && Math.abs(dummyA.y - movedAY) < 1e-6, '3.3 秒后主靶不应自动归位');
  assert.ok(Math.abs(dummyF.x - movedFX) < 1e-6 && Math.abs(dummyF.y - movedFY) < 1e-6, '3.3 秒后前右靶不应自动归位');
});

test('靶场越界救援：x < 1 时立即送回出生位', t => {
  const game = createGame(t);
  const w = enterRange(game);
  const dummyA = w.enemies.find(e => e.id === 'range-dummy-a');
  dummyA.x = 0.5; dummyA.y = 13; dummyA.z = 0;
  tick(game, 1);
  assert.equal(dummyA.x, 15.6);
  assert.equal(dummyA.y, 13.2);
  assert.equal(dummyA.z, 0);
  assert.equal(dummyA.surfaceId, 'terrain');
});

test('锁血不死（默认 true）：大额伤害不死不消失且持续准确累加总伤与 DPS', t => {
  const game = createGame(t);
  const w = enterRange(game);
  assert.equal(w.mission.rangeOptions.immortal, true);
  const dummy = w.enemies.find(e => e.id === 'range-dummy-a');

  dummy.hp -= 500;
  tick(game, 1);
  assert.equal(dummy.hp, 2500, '中额受击时血量应真实下降');
  assert.equal(w.mission.rangeStats.totalDmg, 500);

  // 连续大额击打触发回血阈值与致死级扣血，假人仍存活且伤害继续累计。
  dummy.hp -= 2400;
  tick(game, 15);
  assert.ok(w.enemies.includes(dummy), '锁血假人不应消失');
  assert.equal(dummy.hp, dummy.maxHp, '低于 20% 血量后应在记录伤害后补满以便继续测 DPS');
  assert.equal(w.mission.rangeStats.totalDmg, 2900);

  dummy.hp -= 5000;
  tick(game, 30);
  assert.ok(w.enemies.includes(dummy), '单次超额伤害后仍留在场上');
  assert.equal(dummy.hp, dummy.maxHp);
  assert.equal(w.mission.rangeStats.totalDmg, 5900, '应按实际可扣血池（3000）累计，不再冻结为 0');
  assert.ok(w.mission.rangeStats.dps > 0, 'DPS 应大于 0');

  dummy.hp -= 400;
  tick(game, 15);
  assert.equal(w.mission.rangeStats.totalDmg, 6300, '回满后后续伤害仍准确累加');
  assert.equal(game.rangePrefs.immortal, true);
  assert.deepEqual(Object.keys(game.rangePrefs).sort(), ['dummyPreset', 'immortal', 'manaMode']);
});

test('锁血不死：真实 damage() 多段爆发不触发击杀、保留状态，切回可击杀后仍可正常触发亡语与传染', t => {
  const game = createGame(t);
  const w = enterRange(game);
  const dummyA = w.enemies.find(e => e.id === 'range-dummy-a');
  const dummyB = w.enemies.find(e => e.id === 'range-dummy-b');
  // 紧邻放置确保亡语爆燃与传染命中同伴。
  dummyB.x = dummyA.x + 1.0;
  dummyB.y = dummyA.y;
  dummyB.z = dummyA.z;
  dummyB.surfaceId = dummyA.surfaceId;
  dummyA.statuses = [
    { id: 'st-vol', key: 'vol-test', effect: 'volatile', element: 'fire', abilityId: 'test-ab', dps: 0, startedAt: w.time, lastTick: w.time, until: w.time + 10 },
    { id: 'st-cont', key: 'cont-test', effect: 'contagion', element: 'shadow', abilityId: 'test-ab', dps: 0, startedAt: w.time, lastTick: w.time, until: w.time + 10, spreadGen: 0 },
  ];

  // 同帧两段 2200 伤（单只 3000 HP）：锁血模式下必须在 emitSimDamage 立即回满并完整计伤。
  damage(w, dummyA, 2200, { team: 'hero', element: 'fire' });
  damage(w, dummyA, 2200, { team: 'hero', element: 'fire' });
  assert.equal(dummyA.hp, 3000, '多段爆发后锁血假人应立即补满');
  assert.equal(w.stats.kills, 0, '锁血模式不应计入击杀');
  tick(game, 1);
  assert.ok(w.enemies.includes(dummyA), '锁血假人不应被移除');
  assert.equal(w.mission.rangeStats.totalDmg, 4400, '同帧多段爆发应完整累加 4400 伤害');
  assert.equal(dummyA.statuses.length, 2, '锁血假人持续状态不应被 clearDeadStatuses 清掉');

  // 切回可击杀模式后，settledDeaths 未被污染，同对象仍可触发击杀计数、volatile 与 contagion。
  game.setRangeOptions({ immortal: false });
  const dummyBHpBefore = dummyB.hp;
  damage(w, dummyA, 4000, { team: 'hero', element: 'fire' });
  assert.equal(w.stats.kills, 1, '切回可击杀后应正常计入击杀');
  assert.ok(dummyB.hp < dummyBHpBefore, 'volatile 亡语爆炸应伤害相邻 dummyB');
  assert.ok(dummyB.statuses?.some(st => st.effect === 'contagion' && st.spreadGen === 1), 'contagion 应正常传染给 dummyB');
  tick(game, 1);
  assert.ok(!w.enemies.includes(dummyA), '可击杀模式击杀后应移除');
  tick(game, 40);
  const reborn = w.enemies.find(e => e.id === 'range-dummy-a');
  assert.ok(reborn && reborn.hp === reborn.maxHp, '1.2 秒后应满血重生');
});

test('可击杀模式（immortal: false）：击杀后移除并在 1.2 秒后满血重生', t => {
  const game = createGame(t);
  const w = enterRange(game);
  game.setRangeOptions({ immortal: false });
  assert.equal(w.mission.rangeOptions.immortal, false);
  assert.equal(game.rangePrefs.immortal, false);

  const dummy = w.enemies.find(e => e.id === 'range-dummy-a');
  dummy.hp = 0;
  tick(game, 1);
  assert.ok(!w.enemies.some(e => e.id === 'range-dummy-a'), '击杀后应从场上移除');

  tick(game, 25);
  assert.ok(!w.enemies.some(e => e.id === 'range-dummy-a'), '1.2 秒前尚未重生');

  tick(game, 15);
  const reborn = w.enemies.find(e => e.id === 'range-dummy-a');
  assert.ok(reborn && reborn.hp === reborn.maxHp, '1.2 秒后应满血重生');
});

test('高台靶击落与假人复位：可推落至 z=0 且自由移动，resetDummies 立即归位并恢复护盾与满血', t => {
  const game = createGame(t);
  const w = enterRange(game);
  const terrace = w.enemies.find(e => e.id === 'range-terrace');
  const shieldDummy = w.enemies.find(e => e.id === 'range-dummy-c');

  for (let i = 0; i < 10 && !terrace.fall; i++) move(w, terrace, 0, 0.15, 0.3, true);
  assert.ok(terrace.fall, '高台靶向南推出崖边后应开始坠落');
  tick(game, 40);
  assert.equal(terrace.z, 0, '高台靶应落到 z=0');
  assert.equal(terrace.surfaceId, 'terrain');
  assert.equal(terrace.layer, 'ground');
  const landY = terrace.y;
  move(w, terrace, 0, 1.0, 0.3, true);
  assert.ok(terrace.y > landY + 0.5, '落地后不应卡在南侧崖壁内，应能继续受推移动');

  shieldDummy.hp = 1200;
  shieldDummy.shield = 0;
  shieldDummy.x = 20.5;
  const dummyF = w.enemies.find(e => e.id === 'range-dummy-f');
  dummyF.x = 21; dummyF.y = 14;
  tick(game, 1);

  game.setRangeOptions({ resetDummies: true });
  assert.equal(game.message, '靶场假人已复位。');
  assert.equal(w.enemies.filter(e => e.id.startsWith('range-dummy-')).length, 6, '复位后应保留双排 6 靶');
  const resetTerrace = w.enemies.find(e => e.id === 'range-terrace');
  assert.equal(resetTerrace.x, 15.2);
  assert.equal(resetTerrace.y, 5.15);
  assert.equal(resetTerrace.z, 4);
  assert.equal(resetTerrace.surfaceId, 'range:terrace');
  assert.equal(resetTerrace.layer, 'upper');
  assert.equal(resetTerrace.hp, 3000);
  assert.equal(resetTerrace.fall, undefined);

  const resetShield = w.enemies.find(e => e.id === 'range-dummy-c');
  assert.equal(resetShield.x, 18.8);
  assert.equal(resetShield.y, 10.6);
  assert.equal(resetShield.hp, 3600);
  assert.equal(resetShield.shield, 60);
  const resetF = w.enemies.find(e => e.id === 'range-dummy-f');
  assert.equal(resetF.x, 18.2);
  assert.equal(resetF.y, 13.0);
  assert.equal(resetF.hp, 3000);
});

test('图鉴精简提示：9 种怪物与 15 条词缀均含 shortTip（<=30 字）且保留原 desc', () => {
  assert.equal(Object.keys(ARCHETYPES).length, 3);
  assert.equal(Object.keys(SPECIES_CATALOG).length, 6);
  assert.equal(Object.keys(MONSTER_CATALOG).length, 9);
  assert.equal(Object.keys(AFFIX_CATALOG).length, 15);
  for (const [id, entry] of Object.entries(MONSTER_CATALOG)) {
    assert.equal(typeof entry.shortTip, 'string', `${id} 缺少 shortTip`);
    assert.ok(entry.shortTip.length >= 10 && entry.shortTip.length <= 30, `${id}.shortTip 长度超标: ${entry.shortTip.length}`);
    assert.ok(typeof entry.desc === 'string' && entry.desc.length > 0, `${id} 缺少 desc`);
  }
  for (const [id, entry] of Object.entries(AFFIX_CATALOG)) {
    assert.equal(typeof entry.shortTip, 'string', `${id} 缺少 shortTip`);
    assert.ok(entry.shortTip.length >= 10 && entry.shortTip.length <= 30, `${id}.shortTip 长度超标: ${entry.shortTip.length}`);
    assert.ok(typeof entry.desc === 'string' && entry.desc.length > 0, `${id} 缺少 desc`);
  }
  assert.equal(MONSTER_CATALOG.shieldbearer.desc, '正面塔盾挡下七成远程伤害和击退。绕到背后，或用重剑震地、过载、折射或单次 26 点伤害击碎塔盾。');
  assert.equal(AFFIX_CATALOG['mana-leech'].desc, '6 米内每秒吸走你 2 点魔力。击杀后炸出魔力与极速光球，靠近即可回魔并缩短施法冷却。');
});
