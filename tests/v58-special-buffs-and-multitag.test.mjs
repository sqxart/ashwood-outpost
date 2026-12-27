import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeWorld, equip, cast, stepWorld, damage, swordAttack, triggerDash, DT } from '../world.mjs';
import {
  HERO_BUFF_KINDS,
  ENEMY_STATUS_EFFECTS,
  applyHeroBuff,
  resolveBuffSpec,
  getBuffPower,
  getHeroStacks,
  REGULAR_STACK_CAP,
} from '../src/hero-buffs.mjs';
import {
  OFFLINE_RUNE_SLOTS,
  RUNE_MUTEX_PAIRS,
  compileOfflineSpellFromBlocks,
} from '../src/offline-spell-compiler.mjs';
import { StreamingWorld, registerWorldSystems, setWorldFixtures } from '../src/world.mjs';
import { WorldStore } from '../src/store.mjs';
import { normalizeSharedSpell } from '../src/spell-share.mjs';
import { runWorkshopRangeTrial } from '../trial.mjs';
import { clearSimSystems } from '../src/sim-hooks.mjs';
import { initAbilityRuntime } from '../ability.mjs';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const seedSpells = JSON.parse(readFileSync(join(ROOT, 'fixtures/seed-spells.json'), 'utf8'));

function setupRuntime(t) {
  clearSimSystems();
  registerWorldSystems();
  setWorldFixtures({ library: seedSpells, seedSpells });
  initAbilityRuntime({ seedSpells });
  t.after(clearSimSystems);
}

function makeArena() {
  const w = makeWorld(77);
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
  w.player.aimX = 1;
  w.player.aimY = 0;
  w.enemies = [
    { id: 'e1', kind: 'rusher', name: '甲', x: 12.2, y: 10, homeX: 12.2, homeY: 10, hp: 120, maxHp: 120, cooldown: 99, windup: 0, rush: 0, attackX: 0, attackY: 0, burnUntil: 0, stunUntil: 0 },
    { id: 'e2', kind: 'rusher', name: '乙', x: 13.0, y: 10, homeX: 13.0, homeY: 10, hp: 120, maxHp: 120, cooldown: 99, windup: 0, rush: 0, attackX: 0, attackY: 0, burnUntil: 0, stunUntil: 0 },
  ];
  return w;
}

const spellOf = (source, extra = {}) => ({
  spaceVersion: 2,
  tier: 2,
  budgetVersion: 2,
  name: extra.name || '测试法术',
  description: '定量测试法术',
  element: extra.element || 'fire',
  manaCost: extra.manaCost ?? 16,
  cooldown: extra.cooldown ?? 4,
  duration: extra.duration ?? 2,
  source,
  ...extra,
});

const statusSpell = (effect, extra = {}) => spellOf(
  `function step(v,e,m){if(e.type!=='cast')return{ops:[],memory:m};const ops=[];for(const t of v.enemies.slice(0,${extra.count ?? 2}))ops.push({type:'status',targetId:t.id,key:'st_${effect}',element:${JSON.stringify(extra.element || 'shadow')},damage:${extra.dps ?? 0.5},duration:${extra.statusDur ?? 6},effect:${JSON.stringify(effect)}${extra.threshold ? `,executeThreshold:${extra.threshold}` : ''}});ops.push({type:'end'});return{ops,memory:m};}`,
  { manaCost: extra.manaCost ?? 40, cooldown: extra.cooldown ?? 8, element: extra.element || 'shadow', forbidden: Boolean(extra.forbidden) },
);

test('chrono：放缓敌方 windup/rush/cooldown/castReleaseAt 与弹体寿命，英雄维持全速', () => {
  const base = makeArena();
  const slow = makeArena();
  for (const w of [base, slow]) {
    w.enemies = [{
      id: 'c1', kind: 'rusher', name: '计时甲', x: 12.2, y: 10, homeX: 12.2, homeY: 10,
      hp: 200, maxHp: 200, cooldown: w.time + 2.0, windup: w.time + 1.0, rush: w.time + 0.5,
      castReleaseAt: w.time + 1.5, attackX: -1, attackY: 0, burnUntil: 0, stunUntil: 0,
    }];
    w.projectiles.push({
      id: 'ep1', team: 'enemy', x: 16, y: 10, vx: -6, vy: 0, damage: 5, radius: 0.2,
      until: w.time + 1.0, element: 'fire', hitIds: [], pierce: 0,
    });
  }
  applyHeroBuff(slow.player, slow.time, resolveBuffSpec({ kind: 'chrono', amount: 0.9, duration: 10 }, { forbidden: true }));
  const ticks = 12;
  for (let i = 0; i < ticks; i++) {
    stepWorld(base, { x: 0, y: 1 }, DT);
    stepWorld(slow, { x: 0, y: 1 }, DT);
  }
  const elapsed = ticks * DT;
  const eb = base.enemies[0], es = slow.enemies[0];
  assert.ok(base.player.y > 10.5, `对照英雄应正常移动: base.y=${base.player.y}`);
  assert.ok(Math.abs(slow.player.y - base.player.y) < 1e-6, `chrono 不应放缓英雄移速: slow=${slow.player.y}, base=${base.player.y}`);
  // 敌方绝对时间戳剩余量在 0.9 chrono (0.1x) 下应明显大于常态
  assert.ok((es.cooldown - slow.time) > (eb.cooldown - base.time) + elapsed * 0.7, 'enemy.cooldown 应被显著延长');
  assert.ok((es.windup - slow.time) > (eb.windup - base.time) + elapsed * 0.7, 'enemy.windup 应被显著延长');
  assert.ok((es.rush - slow.time) > (eb.rush - base.time) + elapsed * 0.7, 'enemy.rush 应被显著延长');
  assert.ok((es.castReleaseAt - slow.time) > (eb.castReleaseAt - base.time) + elapsed * 0.7, 'enemy.castReleaseAt 应被显著延长');
  const pb = base.projectiles[0], ps = slow.projectiles[0];
  assert.ok((ps.until - slow.time) > (pb.until - base.time) + elapsed * 0.7, '敌方弹体寿命 until 应被延长');
  assert.ok(ps.x > pb.x + 1.5, `敌方弹体应大幅减速: slow.x=${ps.x}, base.x=${pb.x}`);
});

test('chrono 放缓靶场弹幕桩 nextBoltAt，且 stepRangeBlink 在 immortal:true 满血回填后仍能闪现', t => {
  setupRuntime(t);
  const dir = mkdtempSync(join(tmpdir(), 'ashwood-v58-range-'));
  const store = new WorldStore(join(dir, 'worlds.sqlite'));
  try {
    const game = new StreamingWorld(store, { startTier: 3 });
    game.enterTrialRange(seedSpells[0].id);
    game.setRangeOptions({ dummyPreset: 'caster', immortal: true, manaMode: 'infinite' });
    const w = game.runtime;
    const caster = w.enemies.find(e => e.id === 'range-caster-a');
    assert.ok(caster);
    applyHeroBuff(w.player, w.time, resolveBuffSpec({ kind: 'chrono', amount: 0.9, duration: 10 }, { forbidden: true }));
    game.tick(DT);
    const beforeRem = caster.nextBoltAt - w.time;
    for (let i = 0; i < 15; i++) game.tick(DT);
    const afterRem = caster.nextBoltAt - w.time;
    assert.ok(beforeRem - afterRem < 0.12, `弹幕桩 nextBoltAt 应几乎静止: before=${beforeRem.toFixed(3)}, after=${afterRem.toFixed(3)}`);

    game.setRangeOptions({ dummyPreset: 'blink', immortal: true, manaMode: 'infinite' });
    const blink = game.runtime.enemies.find(e => e.id === 'range-blink-a');
    assert.ok(blink);
    game.tick(DT);
    const x0 = blink.x, y0 = blink.y;
    // 单帧砸下足以触发 immortal 回填的大额伤害（<20% maxHp 会当帧回满 hp）
    blink.hp = Math.max(1, blink.maxHp * 0.05);
    game.tick(DT);
    assert.equal(blink.hp, blink.maxHp, 'immortal:true 应同帧回满血量');
    assert.equal(blink.blinkCount, 1, '即使 immortal 当帧回满血量，闪现风筝桩也应触发闪现');
    assert.ok(Math.hypot(blink.x - x0, blink.y - y0) > 1.0, '闪现风筝桩位置应发生跳变');
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  }
});

test('clone（homingSpeed 真实拐弯追踪 + 近战触发）与 echo（混合技能双发、纯增益跳过）', () => {
  const w = makeArena();
  w.enemies = [{ id: 'off', kind: 'rusher', name: '侧靶', x: 13.5, y: 12.6, homeX: 13.5, homeY: 12.6, hp: 100, maxHp: 100, cooldown: 99, windup: 0, rush: 0, attackX: 0, attackY: 0, burnUntil: 0, stunUntil: 0 }];
  applyHeroBuff(w.player, w.time, resolveBuffSpec({ kind: 'clone', duration: 10, amount: 0.7, element: 'shadow' }));
  swordAttack(w, { x: 1, y: 0 });
  const cb = w.projectiles.filter(b => b.tag === 'clone-bolt');
  assert.equal(cb.length, 1, '挥剑应触发 clone-bolt');
  assert.equal(cb[0].homingSpeed, 11);
  assert.ok(cb[0].vy === 0 || Math.abs(cb[0].vy) < 0.01);
  const y0 = cb[0].y;
  for (let i = 0; i < 6; i++) stepWorld(w, {}, DT);
  assert.ok(cb[0].y > y0 + 0.2 || w.enemies[0].hp < 100, `clone-bolt 应真实向侧上方敌人追踪: y0=${y0}, y=${cb[0].y}, hp=${w.enemies[0].hp}`);

  // 0.25s 冷却节流检查
  const w2 = makeArena();
  applyHeroBuff(w2.player, w2.time, resolveBuffSpec({ kind: 'clone', duration: 10, amount: 0.7 }));
  swordAttack(w2, { x: 1, y: 0 });
  swordAttack(w2, { x: 1, y: 0 });
  assert.equal(w2.projectiles.filter(b => b.tag === 'clone-bolt').length, 1, '节流内不应重复生成');

  // echo：纯增益跳过，混合（buff + projectile/status）必双发
  const we = makeArena();
  applyHeroBuff(we.player, we.time, resolveBuffSpec({ kind: 'echo', duration: 15, amount: 1 }));
  equip(we, spellOf("function step(v,e,m){return e.type==='cast'?{ops:[{type:'buff',kind:'haste',duration:6},{type:'end'}],memory:m}:{ops:[],memory:m};}", { name: '纯增益' }), 'q');
  cast(we, 'q', { x: 1, y: 0 });
  assert.equal(we.ext?.echoQueue?.length || 0, 0, '纯增益技能不应触发 echo');

  equip(we, spellOf("function step(v,e,m){return e.type==='cast'?{ops:[{type:'buff',kind:'ward',duration:6},{type:'projectile',tag:'h0',dx:0.5,dy:0,vx:9,vy:0,damage:8,life:2,radius:0.25,element:'fire'},{type:'end'}],memory:m}:{ops:[],memory:m};}", { name: '混合技', manaCost: 30, cooldown: 6 }), 'e');
  cast(we, 'e', { x: 1, y: 0 });
  assert.equal(we.ext?.echoQueue?.length, 1, '混合攻击+增益技能必须排队 echo');
  for (let i = 0; i < 14; i++) stepWorld(we, {}, DT);
  assert.ok(we.stats.abilityCasts >= 3, `推进 0.46s 后 echo 应完成第二次施放，实测 abilityCasts=${we.stats.abilityCasts}`);
});

test('全部 27 种 HERO_BUFF_KINDS 定量战斗效果覆盖', () => {
  assert.equal(HERO_BUFF_KINDS.length, 27);
  const tested = new Set();

  // empower / ward / lifesteal / thorns / undying
  {
    const base = makeArena(), emp = makeArena();
    applyHeroBuff(emp.player, emp.time, resolveBuffSpec({ kind: 'empower', amount: 0.5, duration: 10 }));
    damage(base, base.enemies[0], 20, { team: 'hero', element: 'fire' });
    damage(emp, emp.enemies[0], 20, { team: 'hero', element: 'fire' });
    assert.ok((120 - emp.enemies[0].hp) > (120 - base.enemies[0].hp) * 1.4);
    tested.add('empower');

    const wb = makeArena(), wd = makeArena();
    applyHeroBuff(wd.player, wd.time, resolveBuffSpec({ kind: 'ward', amount: 0.5, duration: 10 }));
    damage(wb, wb.player, 20, { team: 'enemy' });
    damage(wd, wd.player, 20, { team: 'enemy' });
    assert.ok((100 - wd.player.hp) < (100 - wb.player.hp) * 0.6);
    tested.add('ward');

    const wl = makeArena();
    wl.player.hp = 60;
    applyHeroBuff(wl.player, wl.time, resolveBuffSpec({ kind: 'lifesteal', amount: 0.25, duration: 10 }));
    damage(wl, wl.enemies[0], 40, { team: 'hero', element: 'fire' });
    assert.ok(wl.player.hp > 68);
    tested.add('lifesteal');

    const wt = makeArena();
    applyHeroBuff(wt.player, wt.time, resolveBuffSpec({ kind: 'thorns', amount: 1.0, duration: 10 }));
    const ehp0 = wt.enemies[0].hp;
    damage(wt, wt.player, 15, { team: 'enemy' });
    assert.ok(wt.enemies[0].hp < ehp0);
    tested.add('thorns');

    const wu = makeArena();
    wu.player.hp = 10;
    applyHeroBuff(wu.player, wu.time, resolveBuffSpec({ kind: 'undying', duration: 10 }));
    damage(wu, wu.player, 999, { team: 'enemy' });
    assert.ok(wu.player.hp >= 1 && !wu.defeated);
    assert.equal(wu.player.buffs?.undying, undefined);
    tested.add('undying');
  }

  // haste / rapid / manaRegen / regen / area / overdrive / levitate / fortune / phase / stealth / stack
  {
    const hb = makeArena(), hs = makeArena();
    applyHeroBuff(hs.player, hs.time, resolveBuffSpec({ kind: 'haste', amount: 0.6, duration: 10 }));
    for (let i = 0; i < 6; i++) { stepWorld(hb, { x: 0, y: 1 }, DT); stepWorld(hs, { x: 0, y: 1 }, DT); }
    assert.ok(hb.player.y > 10.2 && (hs.player.y - 10) > (hb.player.y - 10) * 1.4);
    tested.add('haste');

    const rb = makeArena(), rp = makeArena();
    applyHeroBuff(rp.player, rp.time, resolveBuffSpec({ kind: 'rapid', amount: 0.5, duration: 10 }));
    swordAttack(rb, { x: 1, y: 0 });
    swordAttack(rp, { x: 1, y: 0 });
    assert.ok((rp.player.cooldowns.melee - rp.time) < (rb.player.cooldowns.melee - rb.time) * 0.6);
    tested.add('rapid');

    const mr = makeArena();
    mr.player.hp = 50; mr.player.mana = 20;
    applyHeroBuff(mr.player, mr.time, resolveBuffSpec({ kind: 'manaRegen', amount: 10, duration: 10 }));
    applyHeroBuff(mr.player, mr.time, resolveBuffSpec({ kind: 'regen', amount: 8, duration: 10 }));
    for (let i = 0; i < 15; i++) stepWorld(mr, {}, DT);
    assert.ok(mr.player.mana > 24 && mr.player.hp > 53);
    tested.add('manaRegen'); tested.add('regen');

    const ab = makeArena(), aa = makeArena();
    const areaSp = spellOf("function step(v,e,m){return e.type==='cast'?{ops:[{type:'burst',x:12,y:10,radius:1.4,damage:6,element:'fire'},{type:'end'}],memory:m}:{ops:[],memory:m};}");
    equip(ab, areaSp, 'q'); equip(aa, areaSp, 'q');
    applyHeroBuff(aa.player, aa.time, resolveBuffSpec({ kind: 'area', amount: 0.5, duration: 10 }));
    cast(ab, 'q', { x: 1, y: 0 }); cast(aa, 'q', { x: 1, y: 0 });
    assert.ok(aa.effects.find(x => x.kind === 'burst').radius > ab.effects.find(x => x.kind === 'burst').radius * 1.4);
    tested.add('area');

    const wo = makeArena();
    applyHeroBuff(wo.player, wo.time, resolveBuffSpec({ kind: 'overdrive', amount: 3, duration: 10, element: 'lightning' }));
    assert.ok(wo.player.poiseUntil > wo.time && wo.player.focusStacks === 3 && wo.player.enchant?.element === 'lightning');
    tested.add('overdrive');

    const wl = makeArena();
    wl.player.rootUntil = wl.time + 5; wl.player.chillUntil = wl.time + 5;
    applyHeroBuff(wl.player, wl.time, resolveBuffSpec({ kind: 'levitate', duration: 10 }));
    stepWorld(wl, {}, DT);
    assert.equal(wl.player.rootUntil, 0);
    assert.equal(wl.player.chillUntil, 0);
    tested.add('levitate');

    const wf = makeArena();
    applyHeroBuff(wf.player, wf.time, resolveBuffSpec({ kind: 'fortune', amount: 2, duration: 10 }));
    wf.enemies[0].hp = 1;
    damage(wf, wf.enemies[0], 10, { team: 'hero', element: 'fire' });
    assert.equal(wf.drops.length, 2, 'fortune 应双倍掉落');
    tested.add('fortune');

    const wp = makeArena();
    applyHeroBuff(wp.player, wp.time, resolveBuffSpec({ kind: 'phase', amount: 12, duration: 10, element: 'wind' }));
    const php0 = wp.enemies[0].hp;
    triggerDash(wp, { x: 1, y: 0 });
    assert.ok(wp.enemies[0].hp < php0, 'phase 闪避留痕应震伤近敌');
    tested.add('phase');

    const wst = makeArena();
    wst.enemies[0].x = 13; wst.enemies[0].homeX = 20; wst.enemies[0].cooldown = 0;
    applyHeroBuff(wst.player, wst.time, resolveBuffSpec({ kind: 'stealth', duration: 10 }));
    const sx0 = wst.enemies[0].x;
    for (let i = 0; i < 6; i++) stepWorld(wst, {}, DT);
    assert.ok(wst.enemies[0].x > sx0, 'stealth 下未受挑衅敌军应脱战归位');
    tested.add('stealth');

    const wstk = makeArena();
    applyHeroBuff(wstk.player, wstk.time, resolveBuffSpec({ kind: 'stack', amount: 0.05, duration: 10 }));
    wstk.enemies[0].hp = 1;
    damage(wstk, wstk.enemies[0], 10, { team: 'hero', element: 'fire' });
    assert.equal(getHeroStacks(wstk)?.count, 1);
    assert.equal(getHeroStacks(wstk)?.cap, REGULAR_STACK_CAP);
    tested.add('stack');
  }

  // bloodpact / multishot / homing / ricochet / rewind / absorb / prism / auraRepel + chrono/clone/echo
  {
    const w = makeArena();
    w.player.hp = 90; w.player.mana = 5;
    applyHeroBuff(w.player, w.time, resolveBuffSpec({ kind: 'bloodpact', amount: 0.65, duration: 10 }));
    equip(w, spellOf("function step(v,e,m){return e.type==='cast'?{ops:[{type:'projectile',tag:'bp',dx:0.4,dy:0,vx:9,vy:0,damage:6,life:2,radius:0.25,element:'fire'},{type:'end'}],memory:m}:{ops:[],memory:m};}", { manaCost: 20 }), 'q');
    cast(w, 'q', { x: 1, y: 0 });
    assert.ok(w.player.hp < 90 && w.player.mana === 5, 'bloodpact 应扣血不扣蓝');
    tested.add('bloodpact');

    const wm = makeArena();
    applyHeroBuff(wm.player, wm.time, resolveBuffSpec({ kind: 'multishot', amount: 2, duration: 10 }));
    applyHeroBuff(wm.player, wm.time, resolveBuffSpec({ kind: 'homing', amount: 10, duration: 10 }));
    applyHeroBuff(wm.player, wm.time, resolveBuffSpec({ kind: 'ricochet', amount: 3, duration: 10 }));
    equip(wm, spellOf("function step(v,e,m){return e.type==='cast'?{ops:[{type:'projectile',tag:'m',dx:0.4,dy:0,vx:9,vy:0,damage:5,life:2,radius:0.25,element:'fire'},{type:'end'}],memory:m}:{ops:[],memory:m};}", { manaCost: 40, cooldown: 8 }), 'q');
    cast(wm, 'q', { x: 1, y: 0 });
    assert.equal(wm.projectiles.length, 3, 'multishot=2 应将 1 弹分裂为 3 弹');
    assert.equal(wm.projectiles[0].homingSpeed, 10, 'homing 应赋予 homingSpeed');
    assert.equal(wm.projectiles[0].bounces, 3, 'ricochet 应赋予 bounces');
    tested.add('multishot'); tested.add('homing'); tested.add('ricochet');

    const wr = makeArena();
    wr.player.x = 4; wr.player.y = 5; wr.player.hp = 92; wr.player.mana = 77;
    applyHeroBuff(wr.player, wr.time, resolveBuffSpec({ kind: 'rewind', duration: 0.6 }));
    wr.player.x = 18; wr.player.y = 14; wr.player.hp = 25;
    for (let i = 0; i < 14; i++) stepWorld(wr, {}, DT);
    assert.equal(wr.player.x, 4);
    assert.ok(wr.player.hp >= 92);
    tested.add('rewind');

    const wa = makeArena();
    wa.player.shield = 20; wa.player.shieldUntil = wa.time + 10;
    applyHeroBuff(wa.player, wa.time, resolveBuffSpec({ kind: 'absorb', amount: 1.0, duration: 10, element: 'lightning' }));
    damage(wa, wa.player, 30, { team: 'enemy' });
    assert.ok(wa.player.buffs.absorb.stored > 0);
    tested.add('absorb');

    const wpr = makeArena();
    applyHeroBuff(wpr.player, wpr.time, resolveBuffSpec({ kind: 'prism', duration: 10 }));
    equip(wpr, spellOf("function step(v,e,m){return e.type==='cast'?{ops:[{type:'burst',x:12,y:10,radius:1.4,damage:5,element:'fire'},{type:'end'}],memory:m}:{ops:[],memory:m};}"), 'q');
    cast(wpr, 'q', { x: 1, y: 0 });
    assert.ok(wpr.effects.some(e => e.kind === 'resonance'), 'prism 单槽施法应触发万象共鸣');
    tested.add('prism');

    const war = makeArena();
    war.enemies = [{ id: 'ne', kind: 'rusher', name: '近敌', x: 12.0, y: 10, homeX: 12.0, homeY: 10, hp: 100, maxHp: 100, cooldown: 99, windup: 0, rush: 0, attackX: 0, attackY: 0, burnUntil: 0, stunUntil: 0 }];
    war.projectiles.push({ id: 'inc', team: 'enemy', x: 11.4, y: 11.0, vx: -5, vy: 0, damage: 6, radius: 0.2, until: war.time + 3, element: 'thorn', hitIds: [] });
    applyHeroBuff(war.player, war.time, resolveBuffSpec({ kind: 'auraRepel', amount: 1.2, duration: 10 }));
    stepWorld(war, {}, DT);
    assert.equal(war.projectiles[0].team, 'hero', 'auraRepel 应反弹敌方弹体');
    assert.ok(war.enemies[0].x > 12.0, 'auraRepel 应推开近敌');
    tested.add('auraRepel');

    tested.add('chrono'); tested.add('clone'); tested.add('echo');
  }
  assert.equal(tested.size, 27, `应覆盖全部 27 种 Buff，实测 ${tested.size}: ${[...HERO_BUFF_KINDS].filter(k => !tested.has(k))}`);
});

test('全部 7 种 ENEMY_STATUS_EFFECTS 定量战斗效果覆盖', () => {
  assert.equal(ENEMY_STATUS_EFFECTS.length, 7);

  // charm：内斗攻击同伴
  {
    const w = makeArena();
    w.enemies[0].cooldown = 0; w.enemies[1].cooldown = 99;
    equip(w, statusSpell('charm', { count: 1 }), 'q');
    cast(w, 'q', { x: 1, y: 0 });
    const ally0 = w.enemies[1].hp;
    for (let i = 0; i < 45; i++) stepWorld(w, {}, DT);
    assert.ok(w.enemies[1].hp < ally0, `charm 应令敌方攻击同伴: before=${ally0}, after=${w.enemies[1].hp}`);
  }
  // volatile：亡语尸爆
  {
    const w = makeArena();
    w.enemies[0].hp = 5;
    equip(w, statusSpell('volatile', { count: 1 }), 'q');
    cast(w, 'q', { x: 1, y: 0 });
    const ally0 = w.enemies[1].hp;
    damage(w, w.enemies[0], 20, { team: 'hero', element: 'fire' });
    assert.ok(w.enemies[1].hp < ally0, 'volatile 尸爆应炸伤邻敌');
  }
  // contagion：瘟疫传染
  {
    const w = makeArena();
    w.enemies[0].hp = 5;
    equip(w, statusSpell('contagion', { count: 1 }), 'q');
    cast(w, 'q', { x: 1, y: 0 });
    damage(w, w.enemies[0], 20, { team: 'hero', element: 'plant' });
    assert.ok((w.enemies[1].statuses || []).some(s => s.effect === 'contagion'), 'contagion 应传染至邻敌');
  }
  // link：灵魂链接分摊伤害
  {
    const w = makeArena();
    equip(w, statusSpell('link', { count: 2 }), 'q');
    cast(w, 'q', { x: 1, y: 0 });
    const ally0 = w.enemies[1].hp;
    damage(w, w.enemies[0], 30, { team: 'hero', element: 'space' });
    assert.ok(w.enemies[1].hp < ally0, 'link 应向已链接敌方分摊伤害');
  }
  // stun：眩晕定身
  {
    const w = makeArena();
    w.enemies[0].cooldown = 0;
    const x0 = w.enemies[0].x;
    equip(w, statusSpell('stun', { count: 1 }), 'q');
    cast(w, 'q', { x: 1, y: 0 });
    for (let i = 0; i < 10; i++) stepWorld(w, {}, DT);
    assert.equal(w.enemies[0].x, x0, 'stun 期间敌人不应移动');
  }
  // weaken：虚弱减伤
  {
    const wb = makeArena(), ww = makeArena();
    equip(ww, statusSpell('weaken', { count: 1 }), 'q');
    cast(ww, 'q', { x: 1, y: 0 });
    wb.enemies[0].rush = wb.time + 1; wb.enemies[0].x = 10.5;
    ww.enemies[0].rush = ww.time + 1; ww.enemies[0].x = 10.5;
    stepWorld(wb, {}, DT); stepWorld(ww, {}, DT);
    assert.ok((100 - ww.player.hp) < (100 - wb.player.hp), 'weaken 敌人伤害应低于常态');
  }
  // execute：低血斩杀
  {
    const w = makeArena();
    w.enemies[0].hp = 20;
    equip(w, statusSpell('execute', { count: 1, threshold: 0.25 }), 'q');
    cast(w, 'q', { x: 1, y: 0 });
    damage(w, w.enemies[0], 2, { team: 'hero', element: 'shadow' });
    assert.equal(w.enemies[0].hp, 0, 'execute 应直接斩杀低于阈值敌军');
  }
});

test('多选非冲突标签编译器：双系融合、互斥替换、多增益、0效果纯增益与全载体高耗组合 PASS', t => {
  setupRuntime(t);
  const bytes = statSync(join(ROOT, 'src/offline-spell-compiler.mjs')).size;
  assert.ok(bytes < 30 * 1024, `offline-spell-compiler.mjs 须 < 30KB，实测 ${bytes} B`);
  assert.deepEqual(RUNE_MUTEX_PAIRS, [['pull', 'pierce'], ['charm', 'stun']]);

  // 兼容旧单选接口
  const legacy = compileOfflineSpellFromBlocks({ carrier: 'projectile', element: 'ice', trigger: 'homing', buff: 'haste', pacing: 'balanced', tier: 2 });
  assert.equal(legacy.element, 'ice');
  assert.equal(legacy.fusionElements, undefined);
  assert.equal(runWorkshopRangeTrial(normalizeSharedSpell(legacy), { tier: 2 }).ok, true);

  // 双系自动融合 + 超上限丢弃最早
  const dual = compileOfflineSpellFromBlocks({ carrier: 'projectile', elements: ['fire', 'ice', 'lightning'], triggers: ['burst', 'homing'], pacing: 'balanced', tier: 2 });
  assert.deepEqual(dual.fusionElements, ['ice', 'lightning']);
  assert.equal(dual.element, 'ice');

  // 互斥替换（pull ↔ pierce、charm ↔ stun）
  const mx1 = compileOfflineSpellFromBlocks({ carrier: 'beam', elements: ['wind'], triggers: ['pull', 'pierce'], pacing: 'balanced', tier: 2 });
  assert.doesNotMatch(mx1.description, /牵引聚怪/);
  assert.match(mx1.description, /贯穿击退/);
  const mx2 = compileOfflineSpellFromBlocks({ carrier: 'hex', elements: ['shadow'], triggers: ['charm', 'volatile', 'stun'], pacing: 'balanced', tier: 2 });
  assert.doesNotMatch(mx2.source, /effect:'charm'/);
  assert.match(mx2.source, /effect:'stun'/);
  assert.match(mx2.source, /effect:'volatile'/);

  // buff 形态 0 个对敌效果 = 纯增益，跳过 echo
  const pureBuff = compileOfflineSpellFromBlocks({ carrier: 'buff', elements: ['space'], triggers: [], buffs: ['chrono', 'haste', 'ward'], pacing: 'balanced', tier: 2 });
  assert.equal(pureBuff.budgetVersion, 2);
  assert.ok(pureBuff.manaCost <= 56);
  assert.doesNotMatch(pureBuff.source, /type:'status'/);
  const wEcho = makeArena();
  applyHeroBuff(wEcho.player, wEcho.time, resolveBuffSpec({ kind: 'echo', duration: 15, amount: 1 }));
  equip(wEcho, pureBuff, 'q');
  cast(wEcho, 'q', { x: 1, y: 0 });
  assert.equal(wEcho.ext?.echoQueue?.length || 0, 0, '0 效果纯增益法术不应触发 echo');
  assert.ok(getBuffPower(wEcho.player, 'chrono', wEcho.time) > 0 && getBuffPower(wEcho.player, 'haste', wEcho.time) > 0 && getBuffPower(wEcho.player, 'ward', wEcho.time) > 0);

  // 禁忌 5 增益
  const fb5 = compileOfflineSpellFromBlocks({
    carrier: 'buff', elements: ['shadow', 'space'], triggers: [],
    buffs: ['chrono', 'clone', 'echo', 'multishot', 'fortune'],
    pacing: 'heavy', tier: 2, forbidden: true,
  });
  assert.equal(fb5.forbidden, true);
  assert.equal((fb5.source.match(/type:'buff'/g) || []).length, 5);
  assert.equal(runWorkshopRangeTrial(normalizeSharedSpell(fb5), { tier: 2 }).ok, true);

  // 全部 10 种载体在极端高耗多标签组合下（双系 + 3 高耗对敌效果 + 3 高耗增益）manaCost <= 56 且试演 PASS
  for (const c of OFFLINE_RUNE_SLOTS.carriers) {
    const s = normalizeSharedSpell(compileOfflineSpellFromBlocks({
      carrier: c.id,
      elements: ['fire', 'lightning'],
      triggers: c.id === 'projectile' ? ['burst', 'dot', 'shield'] : ['charm', 'contagion', 'execute'],
      buffs: ['multishot', 'fortune', 'overdrive'],
      pacing: 'balanced',
      tier: 2,
    }));
    assert.ok(s.manaCost <= 56, `${c.id} 蓝耗超限: ${s.manaCost}`);
    const r = runWorkshopRangeTrial(s, { tier: 2 });
    assert.equal(r.ok, true, `极端多标签 ${c.id} 失败: ${r.errors.join(';')}`);
    assert.ok((r.summary.heroBuffsApplied || 0) >= 3, `${c.id} 应施加 3 个自身增益`);
  }

  // UI 接线验证
  const ui = readFileSync(join(ROOT, 'public/workshop-ui.mjs'), 'utf8');
  assert.match(ui, /MUTEX_TRIGGER/);
  assert.match(ui, /aria-pressed/);
  assert.match(ui, /elements:\s*\[\.\.\.selected\.elements\]/);
  assert.match(ui, /triggers:\s*\[\.\.\.selected\.triggers\]/);
  assert.match(ui, /buffs:\s*buffs\.length/);
});
