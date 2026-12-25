import test from 'node:test';
import assert from 'node:assert/strict';
import { statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeWorld, equip, cast, stepWorld, damage, triggerDash, swordAttack, DT } from '../world.mjs';
import { computeSpellPowerBudget, HERO_BUFF_KINDS, clearRunSpellStacks } from '../src/hero-buffs.mjs';
import { normalizeSharedSpell, encodeSpellShareCode, decodeSpellShareCode } from '../src/spell-share.mjs';
import { runWorkshopRangeTrial } from '../trial.mjs';
import { compileOfflineSpellFromText } from '../src/offline-spell-compiler.mjs';
import { TOY_SPELL_SYSTEM_PROMPT, TOY_PROMPT_MAX_CHARS } from '../src/toy-spell-prompt.mjs';
import { playerSpeedScale } from '../src/movement.mjs';

const ROOT = fileURLToPath(new URL('../', import.meta.url));

function flatWorld() {
  const w = makeWorld(42);
  w.grid.walls = [];
  w.props = [];
  w.items = [];
  w.drops = [];
  w.paused = false;
  w.started = true;
  w.player.tier = 2;
  w.player.x = 10;
  w.player.y = 10;
  w.player.hp = 100;
  w.player.maxHp = 100;
  w.player.mana = 100;
  w.player.maxMana = 100;
  w.enemies = [{ id: 'e1', kind: 'rusher', name: '木桩', x: 13, y: 10, homeX: 13, homeY: 10, hp: 500, maxHp: 500, cooldown: 99, windup: 0, rush: 0, attackX: 0, attackY: 0, burnUntil: 0, stunUntil: 0 }];
  return w;
}

const buffSpell = (ops, extra = {}) => ({
  spaceVersion: 2,
  tier: 2,
  name: '测试增益',
  description: '用于验证自身增益效果',
  element: 'space',
  manaCost: 24,
  cooldown: 6,
  duration: 2,
  budgetVersion: 2,
  source: `function step(v,e,m){return e.type==='cast'?{ops:${JSON.stringify(ops)},memory:m}:{ops:[],memory:m};}`,
  ...extra,
});

test('双轨功率预算：legacy 保持 mana*2，v2 弹性放宽，forbidden 无上限', () => {
  assert.equal(computeSpellPowerBudget({ manaCost: 20, cooldown: 6 }), 40);
  assert.equal(computeSpellPowerBudget({ manaCost: 20, cooldown: 16 }), 40);
  assert.equal(computeSpellPowerBudget({ manaCost: 20, cooldown: 6, budgetVersion: 2 }), 70);
  assert.equal(computeSpellPowerBudget({ manaCost: 20, cooldown: 16, budgetVersion: 2 }), 150);
  assert.equal(computeSpellPowerBudget({ manaCost: 10, cooldown: 1, forbidden: true }), 999999);
});

test('20+ 种主力自身增益原语全部合法，AW1 分享码兼容 bv/fb，纯 Buff 可通过靶场试演', () => {
  assert.ok(HERO_BUFF_KINDS.length >= 20);
  for (const kind of HERO_BUFF_KINDS) {
    const raw = normalizeSharedSpell(buffSpell([{ type: 'buff', kind, duration: 10 }]));
    const range = runWorkshopRangeTrial(raw, { tier: 2 });
    assert.equal(range.ok, true, `${kind} 试演失败: ${range.errors.join(';')}`);
    assert.ok((range.summary.heroBuffsApplied || 0) >= 1, `${kind} 应被统计为有效自身增益`);
  }

  const fbSpell = buffSpell([{ type: 'buff', kind: 'stack', amount: 1.5, duration: 60 }], { forbidden: true, manaCost: 2, cooldown: 1, duration: 45 });
  const code = encodeSpellShareCode(fbSpell);
  const decoded = decodeSpellShareCode(code);
  assert.equal(decoded.budgetVersion, 2);
  assert.equal(decoded.forbidden, true);
  assert.equal(decoded.manaCost, 2);
  assert.equal(decoded.duration, 45);
});

test('关键 Buff 物理效果：回魔、再生、吸血、增伤、移速、极速减CD、减伤、反伤、名刀免死、隐身、子弹时间', () => {
  // regen + manaRegen + haste + rapid + empower + ward + thorns + undying
  const w = flatWorld();
  w.player.hp = 50;
  w.player.mana = 50;
  equip(w, buffSpell([
    { type: 'buff', kind: 'regen', amount: 10, duration: 10 },
    { type: 'buff', kind: 'manaRegen', amount: 20, duration: 10 },
    { type: 'buff', kind: 'haste', amount: 0.5, duration: 10 },
    { type: 'buff', kind: 'rapid', amount: 0.5, duration: 10 },
    { type: 'buff', kind: 'empower', amount: 1.0, duration: 10 },
    { type: 'buff', kind: 'ward', amount: 0.5, duration: 10 },
    { type: 'buff', kind: 'thorns', amount: 1.0, duration: 10 },
    { type: 'buff', kind: 'undying', duration: 10 },
  ], { forbidden: true, manaCost: 10, cooldown: 10 }), 'q');
  cast(w, 'q', { x: 1, y: 0 });
  equip(w, buffSpell([{ type: 'buff', kind: 'haste', amount: 0.2, duration: 5 }], { cooldown: 10, manaCost: 10, forbidden: true }), 'e');
  cast(w, 'e', { x: 1, y: 0 });
  assert.ok(Math.abs((w.player.cooldowns.e - w.time) - 5) < 0.05, 'rapid 应将后续法术 10s CD 减半至 5s');
  assert.ok(playerSpeedScale(w.player, { time: w.time }) > 1.45, 'haste 应提高移速倍率');

  for (let i = 0; i < 20; i++) stepWorld(w, {}, DT); // 1s (Q+E 消耗 20 蓝 -> 30，1s 回魔 20 + 基础 2.2 = 52.2)
  assert.ok(w.player.hp > 58, `regen 应明显回血，实际=${w.player.hp}`);
  assert.ok(w.player.mana > 50, `manaRegen 应明显回魔，实际=${w.player.mana}`);

  // 增伤 empower（100% 加成）
  const beforeEnemy = w.enemies[0].hp;
  damage(w, w.enemies[0], 10, { team: 'hero' });
  assert.equal(Math.round(beforeEnemy - w.enemies[0].hp), 20);

  // 减伤 ward + 荆棘 thorns
  const hpBeforeHit = w.player.hp;
  const eBeforeThorns = w.enemies[0].hp;
  damage(w, w.player, 20, { team: 'enemy' });
  assert.equal(Math.round(hpBeforeHit - w.player.hp), 10);
  assert.ok(w.enemies[0].hp < eBeforeThorns, 'thorns 应反伤近身敌人');

  // 名刀免死 undying
  w.player.invulnerable = 0;
  damage(w, w.player, 500, { team: 'enemy' });
  assert.equal(w.player.hp, 1, 'undying 应锁血 1 点');
  assert.equal(w.player.buffs?.undying, undefined, '触发后消耗 undying');

  // 吸血 lifesteal + 隐身 stealth 破隐暴击
  const w2 = flatWorld();
  w2.player.hp = 40;
  equip(w2, buffSpell([
    { type: 'buff', kind: 'lifesteal', amount: 0.5, duration: 10 },
    { type: 'buff', kind: 'stealth', amount: 1.0, duration: 10 },
  ], { forbidden: true, manaCost: 10 }), 'q');
  cast(w2, 'q', { x: 1, y: 0 });
  damage(w2, w2.enemies[0], 20, { team: 'hero' });
  assert.equal(w2.player.hp, 60, 'stealth 翻倍 40 伤 * 0.5 吸血 = +20 HP');
  assert.equal(w2.player.buffs?.stealth, undefined, '攻击后破除 stealth');

  // 子弹时间 chrono
  const w3 = flatWorld();
  w3.projectiles.push({ id: 'eb1', x: 18, y: 10, vx: -10, vy: 0, damage: 5, radius: 0.2, until: 5, team: 'enemy', hitIds: [] });
  equip(w3, buffSpell([{ type: 'buff', kind: 'chrono', amount: 0.5, duration: 10 }], { forbidden: true, manaCost: 5 }), 'q');
  cast(w3, 'q', { x: 1, y: 0 });
  stepWorld(w3, {}, 0.1);
  assert.ok(w3.projectiles[0].x > 17.4, `chrono 应减速敌方弹体，实际 x=${w3.projectiles[0].x}`);
});

test('弹幕分裂/制导/反弹、双重施法、血祭、闪避留痕与局内击杀叠层（杀人书）', () => {
  const w = flatWorld();
  equip(w, buffSpell([
    { type: 'buff', kind: 'multishot', amount: 2, duration: 15 },
    { type: 'buff', kind: 'homing', amount: 10, duration: 15 },
    { type: 'buff', kind: 'ricochet', amount: 3, duration: 15 },
    { type: 'buff', kind: 'echo', amount: 1, duration: 15 },
    { type: 'buff', kind: 'bloodpact', amount: 1, duration: 15 },
    { type: 'buff', kind: 'phase', amount: 12, duration: 15 },
    { type: 'buff', kind: 'stack', amount: 0.5, duration: 30 },
  ], { forbidden: true, manaCost: 10, cooldown: 1 }), 'q');
  cast(w, 'q', { x: 1, y: 0 });

  // 装备攻击技能到 E 槽：bloodpact 扣血不扣蓝，multishot 1->3 弹，homing/ricochet 挂载，echo 排队
  w.player.tier = 2;
  equip(w, {
    spaceVersion: 2, tier: 2, name: '单发测试弹', description: '射出一发火弹', element: 'fire',
    manaCost: 20, cooldown: 2, duration: 2, budgetVersion: 2,
    source: "function step(v,e,m){return e.type==='cast'?{ops:[{type:'projectile',tag:'p1',vx:8,vy:0,damage:10,life:3,element:'fire'}],memory:m}:{ops:[],memory:m};}",
  }, 'e');
  const manaBefore = w.player.mana;
  const hpBefore = w.player.hp;
  cast(w, 'e', { x: 1, y: 0 });
  assert.ok(w.player.mana >= manaBefore, `bloodpact 施法不扣蓝（含跨系共鸣回蓝，实测 ${w.player.mana} >= ${manaBefore}）`);
  assert.ok(w.player.hp < hpBefore, 'bloodpact 施法改扣少量生命');
  assert.equal(w.projectiles.length, 3, 'multishot 2 应分裂出 3 发弹体');
  assert.equal(w.projectiles[0].homingSpeed, 10);
  assert.equal(w.projectiles[0].bounces, 3);
  assert.equal(w.ext.echoQueue?.length, 1, 'echo 应排队一次免费回响');

  // 推进 0.4s 触发 echo
  for (let i = 0; i < 8; i++) stepWorld(w, {}, DT);
  assert.ok(w.stats.createdDamage > 0, '回响与弹体应命中敌人');

  // 击杀叠层：击杀 1 只怪叠加 1 层，后续伤害明显提升；回营清零
  const victim = { id: 'v1', kind: 'rusher', name: '小怪', x: 11, y: 10, homeX: 11, homeY: 10, hp: 5, maxHp: 5, cooldown: 99, windup: 0, rush: 0, attackX: 0, attackY: 0, burnUntil: 0, stunUntil: 0 };
  w.enemies.push(victim);
  damage(w, victim, 100, { team: 'hero' });
  assert.equal(w.ext?.spellStacks?.count, 1, '击杀敌人应累加 1 层 spellStacks');
  assert.equal(w.ext?.spellStacks?.cap, null, '禁忌叠层应为无上限');
  clearRunSpellStacks(w);
  assert.equal(w.ext?.spellStacks, undefined, '回营/重开后叠层应清零');

  // 闪避留痕
  const w4 = flatWorld();
  w4.enemies[0].x = 10.8;
  equip(w4, buffSpell([{ type: 'buff', kind: 'phase', amount: 15, duration: 10 }], { forbidden: true, manaCost: 5 }), 'q');
  cast(w4, 'q', { x: 1, y: 0 });
  const beforePhase = w4.enemies[0].hp;
  triggerDash(w4, { x: 1, y: 0 });
  assert.ok(w4.enemies[0].hp < beforePhase, 'phase 闪避应在原地爆伤附近敌人');

  // 挥剑 rapid 正常生效
  swordAttack(w4, { x: 1, y: 0 });
  assert.ok(w4.player.cooldowns.melee > w4.time);
});

test('离线编译器体积 < 30KB，且支持杀人书/回魔/吸血/子弹时间确定性编译', () => {
  const bytes = statSync(join(ROOT, 'src/offline-spell-compiler.mjs')).size;
  assert.ok(bytes < 30 * 1024, `offline-spell-compiler.mjs 须 < 30KB，实测 ${bytes} B`);
  assert.ok(TOY_SPELL_SYSTEM_PROMPT.length <= TOY_PROMPT_MAX_CHARS, `系统提示词超限：${TOY_SPELL_SYSTEM_PROMPT.length}`);
  for (const text of ['杀人书击杀叠层', '回魔潮汐', '嗜血吸血', '子弹时间时停']) {
    const raw = normalizeSharedSpell(compileOfflineSpellFromText(text, { tier: 2, forbidden: true }));
    assert.equal(raw.forbidden, true);
    const res = runWorkshopRangeTrial(raw, { tier: 2 });
    assert.equal(res.ok, true, `${text} 失败: ${res.errors.join(';')}`);
    assert.ok((res.summary.heroBuffsApplied || 0) >= 1, `${text} 应生成有效自身增益`);
  }
});
