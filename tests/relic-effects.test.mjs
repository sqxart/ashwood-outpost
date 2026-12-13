import test from 'node:test';
import assert from 'node:assert/strict';
import { makeWorld, cast, stepWorld, swordAttack, triggerDash, damage } from '../world.mjs';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { StreamingWorld } from '../src/world.mjs';
import { WorldStore } from '../src/store.mjs';
import { getRelicById } from '../src/relics.mjs';
import { structuresFor } from '../src/generator.mjs';
import { registerRelicEffectsSystem, unregisterRelicEffectsSystem } from '../src/relic-effects.mjs';

const near = (x, y) => assert.ok(Math.abs(x - y) < 1e-7, `${x} ≠ ${y}`);
const aim = { x: 1, y: 0, targetX: 8, targetY: 8 };
const missile = { type: 'projectile', tag: '原术', vx: 0, vy: 0, damage: 10, life: 2, element: 'ice' };

function enemy(x, y, extra = {}) {
  return { id: '守卫', kind: 'rusher', name: '守卫', x, y, z: 0, homeX: x, homeY: y, hp: 500, maxHp: 500,
    cooldown: 99, stunUntil: 99, ...extra };
}

function bolt(id, x, y, vx = 0) {
  return { id, x, y, z: .6, vx, vy: 0, until: 30, damage: 5, radius: .15, team: 'enemy', hitIds: [] };
}

function arena(t, id) {
  registerRelicEffectsSystem();
  t.after(unregisterRelicEffectsSystem);
  const w = makeWorld();
  Object.assign(w, { paused: false, enemies: [], props: [], time: 1 });
  w.grid.walls = [];
  Object.assign(w.player, { x: 6, y: 8, tier: 3, mana: 100, maxMana: 100, bonuses: { equippedRelicIds: [id] } });
  return w;
}

function spell(slot = 'q', element = 'ice', ops = []) {
  const source = `function step(view,event,memory){return {memory,ops:event.type==='cast'?${JSON.stringify([...ops, {type:'end'}])}:[]}}`;
  return { slot, spaceVersion: 2, id: '术' + slot, name: '术' + slot, source, element, manaCost: 20, cooldown: .5, duration: .8 };
}

function tick(w, n = 1) {
  for (let i = 0; i < n; i++) stepWorld(w, {}, .05, { locomotion: false });
}

test('剑魄回响在第三剑投射 Q 术，保留魔力与原槽冷却', t => {
  const w = arena(t, 'echo-blade-sigil');
  w.enemies = [enemy(7.3, 8)];
  w.skills = [spell('q', 'ice', [missile])];
  Object.assign(w.player, { comboStep: 2, comboUntil: 2, mana: 20 });
  w.player.upgrades.swordFinisher = 1;
  w.player.cooldowns.q = 9;
  swordAttack(w, aim);
  const shots = () => w.projectiles.filter(b => b.tag === '原术');
  assert.equal(shots().length, 1);
  near(shots()[0].damage * shots()[0].damageScale, 5.5);
  near(w.player.mana, 25); near(w.player.cooldowns.q, 9);
  Object.assign(w.player, { comboStep: 2, comboUntil: 4 });
  w.time = 2; swordAttack(w, aim);
  assert.equal(shots().length, 1);
});

test('重剑偏转生成三颗追敌飞星并回复闪避', t => {
  const w = arena(t, 'starlight-deflect');
  Object.assign(w.player, { weapon: 'greatsword', dashCharges: 0, dashRechargeAt: 15 });
  w.enemies = [enemy(12, 8)]; w.projectiles = [bolt('来弹', 7, 8, -5)];
  swordAttack(w, aim);
  const stars = () => w.projectiles.filter(b => b.team === 'hero' && b.id !== '来弹');
  assert.equal(stars().length, 3); assert.equal(w.player.dashCharges, 1);
  w.enemies[0].y = 10; tick(w, 3);
  assert.ok(stars().every(b => b.vy > 0));
  tick(w, 10);
  assert.ok(w.enemies[0].hp < 500);
});

test('异系共鸣牵引普通敌人，力场内受到的伤害提高两成', t => {
  const w = arena(t, 'prism-singularity');
  w.skills = [spell('q', 'ice'), spell('e', 'plant')];
  w.enemies = [enemy(12, 8), enemy(12, 9, { id:'首领', boss:true })];
  cast(w, 'q', aim); cast(w, 'e', aim); tick(w, 2);
  const [e, boss] = w.enemies;
  assert.ok(e.x < 12 && e.x > 8); near(boss.x, 12);
  const hp = e.hp;
  damage(w, e, 10, {team:'hero'}); near(hp - e.hp, 12);
  tick(w, 31);
  const after = e.hp;
  damage(w, e, 10, {team:'hero'}); near(after - e.hp, 10);
});

test('瞬发过载支持一层蓄能、把控回充和十秒回充', t => {
  const w = arena(t, 'instant-overcharge-core');
  w.skills = [spell('q'), spell('e')];
  const fire = slot => cast(w, slot, aim).overcharged;
  assert.equal(fire('q'), true); assert.equal(fire('e'), false);
  w.time += 1;
  Object.assign(w.player, { focusStacks: 3, focusUntil: 10 });
  assert.equal(fire('q'), true); assert.equal(w.player.focusStacks, 0);
  assert.equal(fire('e'), true);
  w.time += 11; w.player.mana = 100; tick(w);
  assert.equal(fire('q'), true);
});

test('噬印对先前带有异常的敌人追加伤害并延长一秒', t => {
  const w = arena(t, 'brand-detonator');
  w.enemies = [enemy(7.3, 8, { burnUntil: 9 })];
  const control = structuredClone(w);
  control.player.bonuses.equippedRelicIds = [];
  swordAttack(control, aim); swordAttack(w, aim);
  assert.ok(w.enemies[0].hp < control.enemies[0].hp);
  near(w.enemies[0].burnUntil, 10);
  w.time += .8; swordAttack(w, aim);
  near(w.enemies[0].burnUntil, 10);
});

test('噬印延长已有的长缠绕，连锁爆轰击杀只掉落一次', t => {
  const w = arena(t, 'brand-detonator');
  w.enemies = [enemy(8,8,{rootUntil:10})];
  damage(w, w.enemies[0], 2, {team:'hero', element:'plant'});
  near(w.enemies[0].rootUntil, 11);
  const chain = arena(t, 'brand-detonator');
  chain.enemies = [enemy(8,8,{hp:13,rootUntil:10}), enemy(9,8,{id:'副目标',rootUntil:10})];
  damage(chain, chain.enemies[0], 5, {team:'hero', element:'lightning'});
  near(chain.enemies[0].hp, 0);
  assert.equal(chain.stats.kills, 1); assert.equal(chain.drops.length, 1);
});

test('巡修员延时复刻同源法术，保留芯片冷却', t => {
  const w = arena(t, 'twin-mirror-core');
  w.companions = [{ id: 'companion-1', kind:'companion', team:'hero', x:6, y:9, hp:90, cooldownUntil:17 }];
  w.skills = [spell('q', 'ice', [missile])]; w.enemies = [enemy(10, 8)];
  cast(w, 'q', aim); tick(w, 4);
  assert.equal(w.projectiles.length, 1);
  w.ext = JSON.parse(JSON.stringify(w.ext)); tick(w, 7);
  const mirror = w.projectiles.find(b => b.casterKind === 'companion');
  assert.ok(mirror);
  near(mirror.sx, 6); near(mirror.sy, 9); near(mirror.damage * mirror.damageScale, 6.5);
  assert.equal(mirror.element, 'ice'); near(w.companions[0].cooldownUntil, 17);
});

test('己方图腾碎裂或到期时震伤并眩晕半径内敌人', t => {
  for (const broken of [true, false]) {
    const w = arena(t, 'totem-overclock-seal');
    w.enemies = [enemy(9, 8, {stunUntil: 0}), enemy(15, 8, {id:'外围', stunUntil:0})];
    w.skills = [spell('q', 'plant', [{type:'decoy', x:8, y:8, duration:2}])];
    cast(w, 'q', aim);
    const d = w.props.find(p => p.kind === 'decoy');
    assert.ok(d);
    if (broken) damage(w, d, 40, {team:'enemy'}); else w.time = d.until;
    tick(w);
    assert.ok(!w.props.some(p => p.id === d.id)); assert.ok(w.enemies[0].hp < 500);
    near(w.enemies[0].stunUntil, w.time + 1.2); near(w.enemies[1].hp, 500);
  }
});

test('高台坠地降雷，强推撞墙同样击碎护身罩', t => {
  const w = arena(t, 'gravity-meteor-crown');
  w.space = {version:2, structures:structuresFor('trial-T2')};
  Object.assign(w.player, {x:24, y:23, z:4, surfaceId:'outpost:terrace'});
  w.enemies = [enemy(25.55,23,{z:4,surfaceId:'outpost:terrace',layer:'upper',ward:'overcharge'})];
  w.skills = [spell('q', 'wind', [{type:'push',targetId:'守卫',dx:1,dy:0,force:2}])];
  cast(w, 'q', {x:1,y:0}); assert.ok(w.enemies[0].fall);
  tick(w, 24);
  const e = w.enemies[0]; near(e.z, 0);
  assert.equal(e.ward, null); near(500 - e.hp, 4.5 * 4 * (1 + 1.8));
  const flat = arena(t, 'gravity-meteor-crown');
  flat.grid.walls = [[9,8]]; flat.enemies = [enemy(8.4,8.5,{ward:'overcharge'})]; flat.skills = w.skills;
  cast(flat, 'q', aim);
  assert.equal(flat.enemies[0].ward, null); assert.ok(flat.enemies[0].hp < 500);
});

test('绝境补满护盾，只清除近处敌弹，冷却期间仍会战败', t => {
  const w = arena(t, 'titan-aegis-heart');
  w.player.bonuses.shieldCapBonus = 24;
  w.projectiles = [bolt('近',7,8), bolt('远',13,8), {...bolt('友',7,8),team:'hero'}];
  damage(w, w.player, 300, {team:'enemy'}); near(w.player.hp, 1); near(w.player.shield, 64);
  tick(w); assert.equal(w.defeated, false);
  assert.deepEqual(w.projectiles.map(b => b.id).sort(), ['友','远'].sort());
  assert.ok(w.effects.some(f => f.kind === 'titan-aegis'));
  w.time += 1; damage(w, w.player, 300, {team:'enemy'}); tick(w);
  assert.equal(w.defeated, true);
});

test('极限闪避冻住敌人，场内弹速三成，减免全部法术槽的当前冷却', t => {
  const w = arena(t, 'chrono-evade-ring');
  w.player.cooldowns = {q:8, e:7, '1':6};
  w.enemies = [enemy(8,8,{stunUntil:0,windup:1.3})];
  const b = bolt('近',7.5,9,2);
  w.player.surfaceId = b.surfaceId = 'terrain'; w.projectiles = [b];
  assert.equal(triggerDash(w, {x:0,y:1}), true);
  near(w.player.cooldowns.q,6.8); near(w.player.cooldowns.e,5.8); near(w.player.cooldowns['1'],4.8);
  tick(w); near(b.x,7.53); assert.ok(w.enemies[0].freezeUntil >= w.time + 1.14);
  w.time += 1.6; tick(w); near(b.x,7.63);
});

test('跨区块与 SQLite 重开保留蓄核充能和绝境冷却', t => {
  registerRelicEffectsSystem(); t.after(unregisterRelicEffectsSystem);
  const dir = mkdtempSync(join(tmpdir(),'ashwood-relic-runtime-'));
  const file = join(dir,'worlds.sqlite');
  let store = new WorldStore(file);
  t.after(() => { if (store.db.isOpen) store.close(); rmSync(dir,{recursive:true,force:true}); });
  let game = new StreamingWorld(store,{startTier:4});
  const ids = ['instant-overcharge-core','titan-aegis-heart'];
  game.profile.change('fixture','装备蓄核与壁垒',s => {
    s.relics.owned=ids.map(getRelicById); s.relics.equipped=ids;
  });
  game.create('A','圣物试场','relic-runtime');
  const w=game.runtime;
  w.skills=[spell('q')];
  cast(w,'q',{x:1,y:0}); damage(w,w.player,999,{team:'enemy'});
  const expected=structuredClone(w.ext.relicRuntime);
  assert.equal(expected.instantOverchargeReady,false);
  assert.equal(expected.aegisUntil,w.time+45);
  w.player.x+=128; game.syncChunks(); game.save();
  assert.deepEqual(w.ext.relicRuntime,expected);
  store.close(); store=new WorldStore(file); game=new StreamingWorld(store);
  assert.equal(game.world.id,'A');
  assert.deepEqual(game.runtime.ext.relicRuntime,expected);
  assert.deepEqual(game.snapshot().combat.player.relicStatus,{instantOverchargeReady:false,aegisRemaining:45});
  assert.equal(game.runtime.player.hp,1);
});
