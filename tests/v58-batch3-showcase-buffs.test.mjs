import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeWorld, equip, cast, stepWorld, damage, swordAttack, DT } from '../world.mjs';
import { HERO_BUFF_KINDS, applyHeroBuff, resolveBuffSpec, observedHeroBuffs } from '../src/hero-buffs.mjs';
import { StreamingWorld } from '../src/world.mjs';
import { WorldStore } from '../src/store.mjs';
import { runWorkshopRangeTrial } from '../trial.mjs';
import { compileOfflineSpellFromText } from '../src/offline-spell-compiler.mjs';
import { TOY_SPELL_SYSTEM_PROMPT, TOY_PROMPT_MAX_CHARS } from '../src/toy-spell-prompt.mjs';
import { healSpellCandidate, wrapStepWithSafeClamps } from '../public/toy-spell-forge.mjs';
import { normalizeSharedSpell } from '../src/spell-share.mjs';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const BATCH3_KINDS = ['rewind', 'clone', 'absorb', 'prism', 'auraRepel', 'levitate', 'fortune'];

function makeArena() {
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
  w.player.mana = 120;
  w.player.maxMana = 120;
  w.enemies = [
    { id: 'e1', kind: 'rusher', name: '甲', x: 12.2, y: 10, homeX: 12.2, homeY: 10, hp: 100, maxHp: 100, cooldown: 99, windup: 0, rush: 0, attackX: 0, attackY: 0, burnUntil: 0, stunUntil: 0 },
    { id: 'e2', kind: 'rusher', name: '乙', x: 13.0, y: 10, homeX: 13.0, homeY: 10, hp: 100, maxHp: 100, cooldown: 99, windup: 0, rush: 0, attackX: 0, attackY: 0, burnUntil: 0, stunUntil: 0 },
  ];
  return w;
}

const buffSpell = (kind, extra = {}) => ({
  spaceVersion: 2,
  tier: 2,
  name: `增益-${kind}`,
  description: `施加 ${kind} 自身增益`,
  element: 'space',
  manaCost: 24,
  cooldown: 4,
  duration: 2,
  budgetVersion: 2,
  source: `function step(v,e,m){return e.type==='cast'?{ops:[{type:'buff',kind:${JSON.stringify(kind)},duration:${extra.buffDur ?? 10},element:${JSON.stringify(extra.element || 'space')}},{type:'end'}],memory:m}:{ops:[],memory:m};}`,
  ...extra,
});

test('Batch 3: 7 种炫技 Buff 全部注册、通过靶场试演，提示词/编译器/UI 约束达标', () => {
  assert.equal(HERO_BUFF_KINDS.length, 27);
  for (const kind of BATCH3_KINDS) {
    assert.ok(HERO_BUFF_KINDS.includes(kind), `缺少 ${kind}`);
    const report = runWorkshopRangeTrial(buffSpell(kind));
    assert.equal(report.passed, true, `${kind} 未通过靶场试演: ${JSON.stringify(report)}`);
  }
  assert.ok(TOY_SPELL_SYSTEM_PROMPT.length <= TOY_PROMPT_MAX_CHARS, `系统提示词超限: ${TOY_SPELL_SYSTEM_PROMPT.length}`);
  const compilerBytes = statSync(join(ROOT, 'src/offline-spell-compiler.mjs')).size;
  assert.ok(compilerBytes < 30 * 1024, `offline-spell-compiler.mjs 超 30KB: ${compilerBytes}`);

  const workshopUi = readFileSync(join(ROOT, 'public/workshop-ui.mjs'), 'utf8');
  assert.equal(workshopUi.includes('researchCapabilityHint'), false, 'workshop-ui.mjs 应已移除 researchCapabilityHint');
  const indexHtml = readFileSync(join(ROOT, 'public/index.html'), 'utf8');
  assert.match(indexHtml, /<h4>支持效果<\/h4>/);
  assert.match(indexHtml, /时光回溯/);
  assert.match(indexHtml, /双倍掉落/);
});

test('Batch 3: 离线编译器可识别全部 7 个新 Buff 关键词', () => {
  const cases = [
    ['时光回溯保命', 'rewind'],
    ['镜像残影协同攻击', 'clone'],
    ['吸伤反爆增益', 'absorb'],
    ['万象共鸣增幅', 'prism'],
    ['随身斥力弹反', 'auraRepel'],
    ['浮空御风免地形', 'levitate'],
    ['丰饶双倍掉落', 'fortune'],
  ];
  for (const [text, expected] of cases) {
    const spell = compileOfflineSpellFromText(text, { tier: 2 });
    assert.match(spell.source, new RegExp(`kind:'${expected}'`), `${text} 未编译为 ${expected}`);
  }
});

test('rewind：到期自动回溯与致命伤害优先回溯（先于名刀）', () => {
  const w = makeArena();
  w.player.x = 6; w.player.y = 7; w.player.hp = 90; w.player.mana = 70;
  applyHeroBuff(w.player, w.time, resolveBuffSpec({ kind: 'rewind', duration: 0.6 }));
  w.player.x = 15; w.player.y = 14; w.player.hp = 40; w.player.mana = 20;
  for (let i = 0; i < 14; i++) stepWorld(w, {}, DT);
  assert.equal(w.player.x, 6);
  assert.equal(w.player.y, 7);
  assert.ok(w.player.hp >= 90);
  assert.ok(w.player.mana >= 70);
  assert.equal(w.player.buffs, undefined);

  const w2 = makeArena();
  w2.player.x = 5; w2.player.y = 6; w2.player.hp = 85; w2.player.mana = 65;
  applyHeroBuff(w2.player, w2.time, resolveBuffSpec({ kind: 'rewind', duration: 10 }));
  applyHeroBuff(w2.player, w2.time, resolveBuffSpec({ kind: 'undying', duration: 10 }));
  w2.player.x = 18; w2.player.y = 12; w2.player.hp = 10; w2.player.mana = 10;
  damage(w2, w2.player, 999, { team: 'enemy' });
  assert.equal(w2.player.x, 5);
  assert.equal(w2.player.y, 6);
  assert.ok(w2.player.hp >= 85);
  assert.ok(w2.player.buffs?.undying, 'rewind 应先于 undying 触发');
});

test('absorb：承伤蓄能并在下次施法/近战命中时范围反爆与回魔', () => {
  const w = makeArena();
  applyHeroBuff(w.player, w.time, resolveBuffSpec({ kind: 'absorb', duration: 15, amount: 1.0, element: 'lightning' }));
  w.player.shield = 20; w.player.shieldUntil = w.time + 10;
  w.player.mana = 50;
  damage(w, w.player, 40, { team: 'enemy' });
  const obs = observedHeroBuffs(w.player, w.time);
  assert.ok(obs[0].stored >= 40, `期望蓄能>=40，实得 ${obs[0].stored}`);

  const beforeHp = w.enemies[0].hp;
  const beforeMana = w.player.mana;
  swordAttack(w, { x: 1, y: 0, targetX: 12.2, targetY: 10, targetId: 'e1' });
  assert.ok(w.enemies[0].hp <= beforeHp - 40, '吸伤反爆未造成足额范围伤害');
  assert.ok(w.player.mana > beforeMana, '吸伤反爆未返还魔力');
  assert.equal(w.player.buffs.absorb.stored, 0);
});

test('clone：施法与挥剑同步生成侧翼追踪影弹（带节流）', () => {
  const w = makeArena();
  applyHeroBuff(w.player, w.time, resolveBuffSpec({ kind: 'clone', duration: 12, amount: 0.8, element: 'shadow' }));
  equip(w, buffSpell('haste'), 'q');
  cast(w, 'q', { x: 1, y: 0 });
  const cloneBolts = w.projectiles.filter(b => b.tag === 'clone-bolt');
  assert.equal(cloneBolts.length, 1);
  assert.equal(cloneBolts[0].turnRate, 8);
  assert.ok(cloneBolts[0].damage >= 11);
  swordAttack(w, { x: 1, y: 0, targetX: 12, targetY: 10 });
  assert.equal(w.projectiles.filter(b => b.tag === 'clone-bolt').length, 1, '0.25s 节流内不应重复发射');
});

test('prism：单槽连发也可触发元素共鸣', () => {
  const w = makeArena();
  applyHeroBuff(w.player, w.time, resolveBuffSpec({ kind: 'prism', duration: 12 }));
  equip(w, buffSpell('haste', { element: 'fire' }), 'q');
  const before = w.enemies[0].hp;
  cast(w, 'q', { x: 1, y: 0, targetX: 12.2, targetY: 10 });
  assert.ok(w.events.some(ev => ev.type === 'resonance'), 'prism 应触发元素共鸣');
  assert.ok(w.enemies[0].hp < before, '共鸣脉冲应击中范围内敌人');
});

test('auraRepel：弹反敌方飞弹并推开近身敌人', () => {
  const w = makeArena();
  w.enemies[0].y = 11.4;
  w.enemies[1].y = 11.6;
  applyHeroBuff(w.player, w.time, resolveBuffSpec({ kind: 'auraRepel', duration: 10, amount: 1.5 }));
  w.projectiles.push({
    id: 'eb1', x: 11.5, y: 10, vx: -6, vy: 0, damage: 10, radius: 0.2,
    until: w.time + 2, team: 'enemy', element: 'fire', pierce: false, hitIds: [],
  });
  const startX = w.enemies[0].x;
  stepWorld(w, {}, DT);
  const bolt = w.projectiles.find(b => b.id === 'eb1');
  assert.equal(bolt.team, 'hero');
  assert.equal(bolt.reflected, true);
  assert.ok(bolt.vx > 0, '飞弹方向应被反转');
  assert.ok(w.enemies[0].x > startX, '近身敌人应被斥力推开');
});

test('levitate：免疫敌方地面领域伤害与定身/冰缓', () => {
  const w = makeArena();
  applyHeroBuff(w.player, w.time, resolveBuffSpec({ kind: 'levitate', duration: 10 }));
  w.player.rootUntil = w.time + 5;
  w.player.chillUntil = w.time + 5;
  w.fields.push({
    id: 'ef1', x: 10, y: 10, radius: 3, dps: 25, pull: 2,
    start: w.time, lastTick: w.time, until: w.time + 3, team: 'enemy', element: 'plant', hitTargetIds: [],
  });
  stepWorld(w, {}, DT);
  assert.equal(w.player.hp, 100, '浮空应免疫敌方地面领域伤害');
  assert.equal(w.player.rootUntil, 0);
  assert.equal(w.player.chillUntil, 0);
});

test('fortune：击杀双倍掉落、拾取增益与 StreamingWorld 残骸回收翻倍 + 快照 activeBuffs', () => {
  const w = makeArena();
  applyHeroBuff(w.player, w.time, resolveBuffSpec({ kind: 'fortune', duration: 15, amount: 2 }));
  damage(w, w.enemies[0], 999, { team: 'hero' });
  assert.equal(w.drops.length, 2, '击杀应掉落 2 份补给');
  w.player.hp = 50; w.player.mana = 20;
  w.drops[0].x = w.player.x; w.drops[0].y = w.player.y;
  stepWorld(w, {}, DT);
  assert.ok(w.player.hp >= 60, '拾取补给生命回复应翻倍');
  assert.ok(w.player.mana >= 44, '拾取补给魔力回复应翻倍');

  const store = new WorldStore(':memory:');
  const sw = new StreamingWorld(store, { startTier: 4, emptyLibrary: true });
  try {
    sw.startMission('ABYSS', { seed: 'b3-fortune' });
    applyHeroBuff(sw.runtime.player, sw.runtime.time, resolveBuffSpec({ kind: 'fortune', duration: 20, amount: 2 }));
    const snap = sw.snapshot();
    assert.ok(Array.isArray(snap.combat.player.activeBuffs));
    assert.equal(snap.combat.player.activeBuffs[0].kind, 'fortune');
    const beforeSalvage = sw.profile.state.salvage || 0;
    const victim = sw.runtime.enemies.find(e => e.kind === 'rusher');
    if (victim) {
      victim.hp = 0;
      sw.collectSalvage();
      const gained = (sw.profile.state.salvage || 0) - beforeSalvage;
      assert.ok(gained > 0 && gained % 2 === 0, `期望双倍残骸回收，实得 +${gained}`);
    }
  } finally {
    store.close();
  }
});

test('0 Token 自愈：buff.amount 越界（absorb:30 / auraRepel:3）自动收敛并安全规整壳保留 buff', () => {
  const absorbRaw = normalizeSharedSpell(buffSpell('absorb', {
    manaCost: 40,
    cooldown: 18,
    source: "function step(v,e,m){return e.type==='cast'?{ops:[{type:'buff',kind:'absorb',amount:30,duration:15,element:'shadow'},{type:'buff',kind:'clone',duration:15,element:'shadow'}],memory:m}:{ops:[],memory:m};}",
  }));
  const absorbErr = runWorkshopRangeTrial(absorbRaw, { tier: 2 });
  assert.equal(absorbErr.ok, false);
  const absorbHeal = healSpellCandidate(absorbRaw, absorbErr.errors.join('；'), 2);
  assert.equal(absorbHeal?.kind, 'numeric_clamp');
  assert.match(absorbHeal.candidate.source, /amount:1\.5/);
  assert.equal(runWorkshopRangeTrial(normalizeSharedSpell(absorbHeal.candidate), { tier: 2 }).ok, true);

  const repelRaw = normalizeSharedSpell(buffSpell('auraRepel', {
    manaCost: 45,
    cooldown: 18,
    source: "function step(v,e,m){return e.type==='cast'?{ops:[{type:'buff',kind:'levitate',duration:12,element:'wind'},{type:'buff',kind:'auraRepel',amount:3,duration:12,element:'wind'},{type:'buff',kind:'fortune',duration:12,element:'wind'}],memory:m}:{ops:[],memory:m};}",
  }));
  const repelErr = runWorkshopRangeTrial(repelRaw, { tier: 2 });
  assert.equal(repelErr.ok, false);
  const repelHeal = healSpellCandidate(repelRaw, repelErr.errors.join('；'), 2);
  assert.equal(repelHeal?.kind, 'numeric_clamp');
  assert.match(repelHeal.candidate.source, /amount:2\b/);
  assert.equal(runWorkshopRangeTrial(normalizeSharedSpell(repelHeal.candidate), { tier: 2 }).ok, true);

  const wrappedSrc = wrapStepWithSafeClamps(absorbRaw.source, { tier: 2 });
  assert.ok(wrappedSrc, 'wrapStepWithSafeClamps 应生成包装源码');
  const wrappedSpell = normalizeSharedSpell({ ...absorbRaw, source: wrappedSrc });
  const wrappedTrial = runWorkshopRangeTrial(wrappedSpell, { tier: 2 });
  assert.equal(wrappedTrial.ok, true, JSON.stringify(wrappedTrial.errors));
  assert.ok((wrappedTrial.summary.heroBuffsApplied || 0) >= 2, '安全规整壳应保留并生效 buff 原语');
});
