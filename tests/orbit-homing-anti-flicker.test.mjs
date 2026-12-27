import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { makeWorld, cast, stepWorld, observation } from '../world.mjs';
import { initAbilityRuntime } from '../ability.mjs';
import { normalizeSharedSpell } from '../src/spell-share.mjs';
import { checkContentGuard } from '../src/content-guard.mjs';
import { ENEMY_STATUS_EFFECTS } from '../src/hero-buffs.mjs';

const ROOT = resolve(new URL('..', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));

test('observation exposes hitIds on view.bolts for orbit-homing deduplication', async () => {
  await initAbilityRuntime();
  const w = makeWorld({ startTier: 2 });
  const src = `function step(v,e,m){return e.type==='cast'?{ops:[{type:'projectile',tag:'p0',dx:0.6,dy:0,vx:4,vy:0,damage:4,life:3,radius:0.25,pierce:true,element:'fire'}],memory:m}:{ops:[],memory:m};}`;
  w.skills = [{ id: 'obs-hitids', name: '探针弹', slot: 'q', manaCost: 12, cooldown: 1, duration: 2, tier: 2, source: src }];
  w.player.tier = 2; w.player.mana = 100;
  cast(w, 'q', { x: 1, y: 0 });
  w.projectiles[0].hitIds.push('e-done');
  const obs = observation(w, w.active[0]);
  assert.deepEqual(obs.bolts[0].hitIds, ['e-done']);
});

test('homingSpeed piercing bolt skips already-hit enemies and does not reverse ±180°', () => {
  const w = makeWorld({ startTier: 2 });
  w.paused = false;
  w.enemies = [
    { id: 'hit-e', kind: 'rusher', x: 10, y: 12, homeX: 10, homeY: 12, hp: 200, maxHp: 200, radius: 0.4, cooldown: 999, windup: 0, rush: 0 },
    { id: 'fresh-e', kind: 'rusher', x: 16, y: 12, homeX: 16, homeY: 12, hp: 200, maxHp: 200, radius: 0.4, cooldown: 999, windup: 0, rush: 0 },
  ];
  w.projectiles.push({
    id: 'b-homing', tag: 'clone-bolt', owner: 'hero', team: 'hero',
    x: 11.2, y: 12, vx: 10, vy: 0, damage: 5, radius: 0.25,
    until: w.time + 2, pierce: true, homingSpeed: 11, hitIds: ['hit-e'], element: 'shadow',
  });
  stepWorld(w, { aimX: 1, aimY: 0 }, 0.05);
  const b = w.projectiles.find(p => p.id === 'b-homing');
  assert.ok(b, 'bolt stays alive');
  assert.ok(b.vx > 0, `expected forward redirect toward fresh-e, got vx=${b.vx}`);
});

test('handleSteer prevents piercing reversal into hit enemy and trips thrash breaker for non-piercing', async () => {
  await initAbilityRuntime();
  const w1 = makeWorld({ startTier: 2 });
  w1.paused = false;
  w1.player.tier = 2; w1.player.mana = 120; w1.player.x = 8; w1.player.y = 12;
  w1.enemies = [{ id: 'e1', kind: 'rusher', x: 11, y: 12, homeX: 11, homeY: 12, hp: 500, maxHp: 500, radius: 0.4, cooldown: 999, windup: 0, rush: 0 }];
  const pierceSrc = `function step(v,e,m){
    if(e.type==='cast') return {ops:[{type:'projectile',tag:'orb0',dx:0.5,dy:0,vx:10,vy:0,damage:4,life:3,radius:0.28,pierce:true,element:'wind'}],memory:m};
    if(e.type==='tick') return {ops:[{type:'steer',tag:'orb0',vx:-10,vy:0}],memory:m};
    return {ops:[],memory:m};
  }`;
  w1.skills = [{ id: 'pierce-guard', name: '穿刺防抖', slot: 'q', manaCost: 20, cooldown: 1, duration: 2.5, tier: 2, source: pierceSrc }];
  cast(w1, 'q', { x: 1, y: 0 });
  const b1 = w1.projectiles[0];
  b1.x = 11.7; b1.y = 12; b1.hitIds.push('e1');
  stepWorld(w1, { aimX: 1, aimY: 0 }, 0.05);
  assert.ok(b1.vx > 0, `piercing bolt must not reverse back into already-hit e1, got vx=${b1.vx}`);

  const w2 = makeWorld({ startTier: 2 });
  w2.paused = false;
  w2.player.tier = 2; w2.player.mana = 120; w2.player.x = 8; w2.player.y = 12;
  w2.enemies = [];
  const thrashSrc = `function step(v,e,m){
    if(e.type==='cast') return {ops:[{type:'projectile',tag:'tb',dx:1.0,dy:0,vx:10,vy:0,damage:6,life:4,radius:0.25,pierce:false,element:'fire'}],memory:{d:-1}};
    if(e.type==='tick') return {ops:[{type:'steer',tag:'tb',vx:10*m.d,vy:0}],memory:{d:-m.d}};
    return {ops:[],memory:m};
  }`;
  w2.skills = [{ id: 'thrash-break', name: '抖动熔断', slot: 'q', manaCost: 20, cooldown: 1, duration: 4, tier: 2, source: thrashSrc }];
  cast(w2, 'q', { x: 1, y: 0 });
  for (let i = 0; i < 4; i++) stepWorld(w2, { aimX: 1, aimY: 0 }, 0.03);
  assert.equal(w2.projectiles.length, 0, 'non-piercing thrashing fireball should expire cleanly instead of strobing');
});

test('multi-ball 风环六球 and 环侧火球 run smoothly against clustered enemies without dead-point thrashing or errors', async () => {
  await initAbilityRuntime();
  const lib = JSON.parse(readFileSync(resolve(ROOT, 'fixtures/library.json'), 'utf8'));
  for (const name of ['风环六球', '环侧火球']) {
    const skill = lib.find(s => s.name === name);
    assert.ok(skill, `missing ${name}`);
    const w = makeWorld({ startTier: 2 });
    w.paused = false;
    w.player.tier = 2; w.player.mana = 200; w.player.x = 12; w.player.y = 12;
    w.skills = [{ ...skill, slot: 'q' }];
    w.enemies = [
      { id: 'c1', kind: 'rusher', x: 16.2, y: 12, homeX: 16.2, homeY: 12, hp: 18, maxHp: 18, radius: 0.4, cooldown: 999, windup: 0, rush: 0 },
      { id: 'c2', kind: 'rusher', x: 16.5, y: 12.6, homeX: 16.5, homeY: 12.6, hp: 300, maxHp: 300, radius: 0.4, cooldown: 999, windup: 0, rush: 0 },
      { id: 'c3', kind: 'rusher', x: 15.9, y: 11.4, homeX: 15.9, homeY: 11.4, hp: 300, maxHp: 300, radius: 0.4, cooldown: 999, windup: 0, rush: 0 },
    ];
    cast(w, 'q', { x: 1, y: 0 });
    const prevVel = new Map();
    const rapidFlips = new Map();
    for (let i = 0; i < 60; i++) {
      stepWorld(w, { aimX: 1, aimY: 0 }, 0.05);
      for (const b of w.projectiles) {
        const pv = prevVel.get(b.id);
        if (pv) {
          const sp1 = Math.hypot(pv.vx, pv.vy), sp2 = Math.hypot(b.vx, b.vy);
          if (sp1 > 1 && sp2 > 1 && ((pv.vx * b.vx + pv.vy * b.vy) / (sp1 * sp2)) < -0.5 && Math.hypot(b.x - pv.x, b.y - pv.y) < 0.85) {
            if (pv.lastFlipAt !== null && (w.time - pv.lastFlipAt) <= 0.35) {
              rapidFlips.set(b.id, (rapidFlips.get(b.id) || 0) + 1);
            }
            prevVel.set(b.id, { vx: b.vx, vy: b.vy, x: b.x, y: b.y, lastFlipAt: w.time });
            continue;
          }
        }
        prevVel.set(b.id, { vx: b.vx, vy: b.vy, x: b.x, y: b.y, lastFlipAt: pv?.lastFlipAt ?? null });
      }
    }
    const maxFlips = Math.max(0, ...rapidFlips.values());
    assert.equal(maxFlips, 0, `${name} had rapid strobe flips within 0.35s: count=${maxFlips}`);
    assert.equal(w.active.some(a => a.error), false, `${name} must not throw budget or runtime errors`);
  }
});

test('static codex expanded to 170 valid spells covering all 7 V5.8 enemy effects and anti-flicker steer guards', () => {
  const codex = JSON.parse(readFileSync(resolve(ROOT, 'public/assets/codex/spells-v1.json'), 'utf8'));
  assert.equal(codex.spells.length, 170);
  const names = new Set(), ids = new Set();
  for (const s of codex.spells) {
    assert.ok(!names.has(s.name), `dup name ${s.name}`);
    assert.ok(!ids.has(s.id), `dup id ${s.id}`);
    names.add(s.name); ids.add(s.id);
    checkContentGuard(`${s.name} ${s.summary || ''} ${s.description || ''}`);
    normalizeSharedSpell(s);
  }
  for (const eff of ENEMY_STATUS_EFFECTS) {
    assert.ok(codex.spells.some(s => s.source.includes(`effect:'${eff}'`) || s.source.includes(`"effect":"${eff}"`)), `missing codex enemy effect ${eff}`);
  }
  const patchedOrbit = codex.spells.find(s => s.name === '赤阳绕身剑');
  assert.match(patchedOrbit.source, /hitIds/);
});
