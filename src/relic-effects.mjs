import { ALL_SLOTS } from './economy.mjs';
import { sameSurface } from './space.mjs';
import { hasSimSystem, registerSimSystem, unregisterSimSystem } from './sim-hooks.mjs';
import { buildCasterContext, castAs, damage, distance, fx, lineClear, move, resolveSkillElement } from '../world.mjs';

export const RELIC_EFFECTS_SYSTEM_ID = 'relic-effects';

/** 按当前装备与系统注册状态查询羁绊。 */
export function hasRelicSet(w, school, tier = 2) {
  return !!w.player?.bonuses?.setBonuses?.some(b => b.school === school && b.activeTier >= tier) && hasSimSystem(RELIC_EFFECTS_SYSTEM_ID);
}

function equippedRelic(w, id) {
  return w.player?.bonuses?.equippedRelicIds?.includes(id) && hasSimSystem(RELIC_EFFECTS_SYSTEM_ID);
}

export function hasRelic(w, id) {
  // 底层用王冠能力开关分发撞墙事件，结算时仍单独核对王冠归属。
  return equippedRelic(w, id) || (id === 'gravity-meteor-crown' && hasRelicSet(w, 'highground-knock', 4));
}

function runtime(w) {
  return (w.ext ??= {}).relicRuntime ??= {};
}

function ready(w, key, seconds) {
  const r = runtime(w);
  if (r[key] > w.time) return false;
  r[key] = w.time + seconds;
  return true;
}

function position(e) {
  return { x: e.x, y: e.y, z: e.z ?? 0, surfaceId: e.surfaceId ?? null };
}

function within(w, center, e, radius) {
  return sameSurface(center, e) && distance(center, e) <= radius && lineClear(w, center, e);
}

function nearest(w, origin) {
  let closest = null, best = Infinity;
  for (const e of w.enemies) {
    const d = distance(origin, e);
    if (e.hp > 0 && d < best && lineClear(w, origin, e)) { closest = e; best = d; }
  }
  return closest;
}

function projectile(w, origin, angle, tag, element, power) {
  const speed = 13;
  w.projectiles.push({ id: 'b' + w.nextId++, ...position(origin), z: (origin.z ?? 0) + .65,
    tag, relicProjectile: tag, team: 'hero', element, vx: speed * Math.cos(angle), vy: speed * Math.sin(angle),
    vz: 0, damage: power, radius: .2, hitIds: [], until: w.time + 1.6 });
}

function project(w, kind, entity, skill, target, scale, relicId) {
  const ctx = buildCasterContext(kind, entity, { damageScale: scale,
    tier: Math.max(w.player.tier ?? 2, Number.isInteger(skill?.tier) ? skill.tier : 0, 2),
    abilityNs: relicId, areaScale: w.player.bonuses?.areaScale ?? 1 });
  ctx.relicProjection = relicId;
  castAs(w, ctx, skill, { x: target.x - entity.x, y: target.y - entity.y,
    targetX: target.x, targetY: target.y, targetZ: target.z, surfaceId: target.surfaceId, targetId: target.id });
}

export function echoFinisher(w, target) {
  if (!hasRelic(w, 'echo-blade-sigil') || !ready(w, 'echoUntil', 4)) return;
  const p = w.player, skill = w.skills.find(s => s.slot === 'q');
  if (skill) project(w, 'hero', p, skill, target, .55, 'echo-blade-sigil');
  else projectile(w, p, Math.atan2(target.y - p.y, target.x - p.x), 'echo-slash', 'wind', 8);
}

export function parryStars(w, dir) {
  if (!hasRelic(w, 'starlight-deflect') || !ready(w, 'deflectUntil', 1.2)) return;
  const p = w.player, enemy = nearest(w, p);
  const angle = enemy ? Math.atan2(enemy.y - p.y, enemy.x - p.x) : Math.atan2(dir.y, dir.x);
  for (const offset of [-.38, 0, .38]) projectile(w, p, angle + offset, 'starlight-star', 'space', 8);
  p.dashCharges = Math.min(p.dashMaxCharges ?? 2, (p.dashCharges ?? 0) + 1);
  if (p.dashCharges === (p.dashMaxCharges ?? 2)) p.dashRechargeAt = 0;
}

export function steerStar(w, b, dt) {
  if (!hasRelic(w, 'starlight-deflect')) return;
  const enemy = nearest(w, b);
  if (!enemy) return;
  const dx = enemy.x - b.x, dy = enemy.y - b.y;
  const desired = Math.atan2(dy, dx), current = Math.atan2(b.vy, b.vx);
  const turn = Math.atan2(Math.sin(desired - current), Math.cos(desired - current));
  const angle = current + Math.sign(turn) * Math.min(Math.abs(turn), 9 * dt);
  b.vx = 13 * Math.cos(angle); b.vy = 13 * Math.sin(angle);
  b.vz = Math.max(-10, Math.min(10, ((enemy.z ?? 0) + .65 - b.z) * 13 / Math.max(.3, Math.hypot(dx, dy))));
}

function field(w, point, radius, element) {
  return { id: 'f' + w.nextId++, kind: 'field', ...position(point), radius, element, until: w.time + 1.5 };
}

export function resonanceField(w, point) {
  if (hasRelic(w, 'prism-singularity'))
    (runtime(w).gravityFields ??= []).push(field(w, point, 5, 'space'));
}

export function gravityVulnerable(w, target) {
  return hasRelic(w, 'prism-singularity') && !target.boss && w.enemies.includes(target) &&
    w.ext?.relicRuntime?.gravityFields?.some(a => a.until > w.time && within(w, a, target, a.radius));
}

export function instantCharge(w, slot) {
  if (!hasRelic(w, 'instant-overcharge-core') || !['q', 'e'].includes(slot)) return false;
  const r = w.ext?.relicRuntime;
  return r?.instantOverchargeReady !== false || w.time >= r.instantOverchargeAt;
}

export function afterCast(w, slot, skill, target, charged, focused) {
  if (hasRelic(w, 'instant-overcharge-core') && (charged || focused)) {
    const r = runtime(w);
    r.instantOverchargeReady = !!focused;
    r.instantOverchargeAt = focused ? w.time : w.time + 10;
  }
  castSetEffects(w, slot, skill, target, charged, focused);
  if (slot !== 'q' || !hasRelic(w, 'twin-mirror-core')) return;
  const c = w.companions.find(liveCompanion);
  if (!c || !ready(w, 'mirrorUntil', 4.5)) return;
  (runtime(w).mirrorQueue ??= []).push({ at: w.time + .35, casterId: c.id,
    skill: { id: skill.id, source: skill.source, duration: skill.duration, manaCost: skill.manaCost, spaceVersion: skill.spaceVersion ?? 1 },
    target: { ...position(target), id: target.id ?? null } });
}

function liveCompanion(c) { return c.kind === 'companion' && c.hp > 0 && !c.stasis; }

const statusTimers = ['burnUntil', 'chillUntil', 'freezeUntil', 'rootUntil', 'shadowUntil', 'shockUntil'];
export function brandedHit(w, target, source) {
  return hasRelic(w, 'brand-detonator') && source.team === 'hero' && !source.periodic && !source.relic && !source.relicSet && !source.evolutionBonus &&
    w.enemies.includes(target) && (statusTimers.some(k => target[k] > w.time) || target.statuses?.some(s => s.until > w.time));
}

export function detonateBrand(w, target) {
  if (!ready(w, 'brandUntil', 2)) return;
  for (const key of statusTimers) if (target[key] > w.time) target[key] += 1;
  for (const s of target.statuses ?? []) if (s.until > w.time) s.until += 1;
  const center = position(target);
  fx(w, 'burst', center.x, center.y, { ...center, element: 'fire', radius: 2 });
  for (const e of w.enemies) if (e.hp > 0 && within(w, center, e, 2))
    damage(w, e, 12, { team: 'hero', element: 'fire', center, relic: 'brand-detonator' });
}

export function meteorImpact(w, e, drop) {
  if (e.hp <= 0 || !w.enemies.includes(e)) return;
  if (hasRelicSet(w, 'highground-knock', 4)) windImpact(w, e);
  if (!equippedRelic(w, 'gravity-meteor-crown')) return;
  const timers = runtime(w).meteorUntil ??= {};
  if (timers[e.id] > w.time) return;
  timers[e.id] = w.time + 2.5;
  e.ward = null; e.wardShield = 0;
  fx(w, 'burst', e.x, e.y, { ...position(e), radius: 1.8, element: 'lightning' });
  damage(w, e, 4.5 * drop * 1.8, { team: 'hero', element: 'lightning', chain: false, relic: 'gravity-meteor-crown' });
}

export function preventLethal(w) {
  const r = runtime(w);
  if (!hasRelic(w, 'titan-aegis-heart') || r.aegisUntil > w.time) return;
  r.aegisPrevUntil = r.aegisUntil ?? 0;
  r.aegisTriggeredAt = w.time;
  r.aegisUntil = w.time + 45;
  const p = w.player;
  p.hp = 1;
  p.shield = buildCasterContext('hero', p).shieldCap;
  p.shieldUntil = Math.max(p.shieldUntil ?? 0, w.time + 6);
  for (const b of w.projectiles) if (b.team === 'enemy' && distance(p, b) <= 5) b.until = 0;
  w.projectiles = w.projectiles.filter(b => b.team !== 'enemy' || distance(p, b) > 5);
  fx(w, 'titan-aegis', p.x, p.y, { radius: 5, element: 'space' });
}

function freezeArea(w, area) {
  for (const e of w.enemies) if (e.hp > 0 && !area.frozen.includes(e.id) && within(w, area, e, area.radius)) {
    area.frozen.push(e.id); e.freezeUntil = Math.max(e.freezeUntil ?? 0, w.time + 1.2);
    e.rush = 0; e.windup = 0;
  }
}

export function perfectDodgeField(w) {
  if (hasRelicSet(w, 'bastion-counter', 4)) iceCounter(w);
  if (hasRelicSet(w, 'blade-dash', 4)) runtime(w).dodgeEmpoweredUntil = w.time + 2;
  if (!hasRelic(w, 'chrono-evade-ring')) return;
  const area = { ...field(w, w.player, 5, 'ice'), frozen: [] };
  (runtime(w).iceFields ??= []).push(area);
  freezeArea(w, area);
  const cooldowns = w.player.cooldowns;
  for (const slot of ALL_SLOTS) if (cooldowns[slot] > w.time) cooldowns[slot] = Math.max(w.time, cooldowns[slot] - 1.2);
}

export function projectileTimeScale(w, bolt) {
  if (bolt.team === 'enemy' && hasRelic(w, 'chrono-evade-ring') &&
      w.ext?.relicRuntime?.iceFields?.some(a => a.until > w.time && distance(a, bolt) <= a.radius)) return .3;
  return 1;
}

// 套装追加伤害保留结算与击杀归属，禁止反过来触发其他追加伤害。
function setPulse(w, center, radius, element, power, affect, extra) {
  const origin = position(center);
  fx(w, 'burst', origin.x, origin.y, { ...origin, radius, element });
  for (const e of w.enemies) if (e.hp > 0 && within(w, origin, e, radius)) {
    damage(w, e, power, { team: 'hero', relicSet: true, chain: false, element, center: origin, ...extra });
    if (e.hp > 0) affect?.(e);
  }
}

function restoreMana(p, amount) {
  p.mana = Math.min(p.maxMana, p.mana + amount);
}

// 施法与异常命中共用一份把控冷却。
function brandFocus(w) {
  const p = w.player;
  if (p.focusStacks >= 3 || !ready(w, 'brandFocusAt', 3)) return;
  p.focusStacks = Math.min(3, (p.focusStacks || 0) + 1);
  p.focusUntil = Math.max(p.focusUntil || 0, w.time + 10);
}

function castSetEffects(w, slot, skill, target, charged, focused) {
  if (hasRelicSet(w, 'dual-resonance')) {
    const r = runtime(w), element = resolveSkillElement(skill), previous = r.lastCastElement;
    r.lastCastElement = element;
    if (previous && previous !== element) {
      restoreMana(w.player, skill.manaCost * .15);
      if (hasRelicSet(w, 'dual-resonance', 4) && ready(w, 'resonancePulseAt', 2.5))
        setPulse(w, target, 3.5, element, 16, null, { kind: 'resonance' });
    }
  }
  if (hasRelicSet(w, 'overcharge-brand') && (charged || focused ||
      w.active?.some(a => a.skillId === skill.id && a.start === w.time && a.overcharged))) brandFocus(w);
  if ((slot !== 'q' && slot !== 'e') || !hasRelicSet(w, 'companion-anchor', 4)) return;
  const companions = (w.companions ?? []).filter(liveCompanion);
  const totems = w.props.filter(e => e.kind === 'decoy' && e.team !== 'enemy' && e.hp > 0 && !(e.until <= w.time));
  if (!(companions.length || totems.length) || !ready(w, 'anchorPulseAt', 3.5)) return;
  for (const c of companions) setPulse(w, c, 4, 'lightning', 14);
  for (const t of totems) setPulse(w, t, 4, 'plant', 14);
}

function windImpact(w, target) {
  if (ready(w, 'windImpactAt', 2.5)) setPulse(w, target, 3, 'wind', 16, e => {
    e.chillUntil = Math.max(e.chillUntil ?? 0, w.time + 1.5);
  });
}

function iceCounter(w) {
  if (ready(w, 'iceCounterAt', 4)) setPulse(w, w.player, 4, 'ice', 20, e => {
    e.freezeUntil = Math.max(e.freezeUntil ?? 0, w.time + 1.2);
    e.rush = 0;
    e.windup = 0;
  });
}

// 终段与闪避强化共用风波冷却；同一次闪避的强化只消耗一次。
function observeDash(w) {
  const r = runtime(w);
  const dash = w.effects.findLast(e => e.kind === 'dash' && e.until > w.time);
  if (dash && r.lastDashId !== dash.id) {
    r.lastDashId = dash.id;
    r.dodgeEmpoweredUntil = dash.until - .45 + 2;
  }
  return r;
}

function setHit(w, hit) {
  if (hit.source !== 'sword' || !hasRelicSet(w, 'blade-dash', 4)) return;
  const target = w.enemies.find(e => e.id === hit.targetId);
  if (!target) return;
  const r = observeDash(w), empowered = r.dodgeEmpoweredUntil > w.time;
  if (empowered) {
    r.dodgeEmpoweredUntil = 0;
    damage(w, target, hit.damage * .30, { team: 'hero', relicSet: true });
  }
  if ((empowered || w.player.comboStep === 3) && ready(w, 'bladePulseAt', 2.5)) {
    restoreMana(w.player, 8);
    setPulse(w, target, 3, 'wind', 12);
  }
}

// 扣血回调给出实际生命损失，受击显示值还包括护盾吸收量。
function bastionHit(w, dealt) {
  const p = w.player, r = runtime(w);
  const impact = p.lastHitAt === w.time ? p.lastHitAmount : dealt;
  const shieldCap = 40 + (p.bonuses.shieldCapBonus ?? 0);
  const prevShield = r.bastionShield ?? 0;
  const aegisNow = r.aegisTriggeredAt === w.time && p.lastHitAt === w.time;
  if (aegisNow) r.aegisTriggeredAt = -1;
  const excess = Math.max(0, impact - dealt);
  const absorbed = aegisNow || !(p.hp > 0) ? Math.min(prevShield, excess) : excess;
  if (impact > 0 && ready(w, 'bastionManaAt', 1.8)) restoreMana(p, 5);
  const hadShield = aegisNow ? prevShield > 0 : (p.shield > 0 || absorbed > .005);
  if (hadShield) {
    // 分别返还本次实际消耗的血和盾；若减伤后本可免于触死则退还 Aegis 冷却。
    const reduced = impact * .90;
    const shieldLeft = Math.max(0, absorbed - reduced);
    const netHpLoss = Math.max(0, reduced - absorbed);
    if (aegisNow) {
      if (dealt > netHpLoss) {
        r.aegisUntil = r.aegisPrevUntil ?? 0;
        p.hp = Math.min(p.maxHp, dealt - netHpLoss);
        p.shield = Math.min(shieldCap, shieldLeft);
        if (p.shield <= 0 && absorbed > .005 && hasRelicSet(w, 'bastion-counter', 4)) iceCounter(w);
      }
    } else {
      const hpRefund = Math.max(0, dealt - netHpLoss);
      p.hp = Math.min(p.maxHp, p.hp + hpRefund);
      const nextShield = Math.min(shieldCap, (p.shield || 0) + shieldLeft);
      const broken = nextShield <= 0 && absorbed > .005;
      p.shield = nextShield;
      if (broken && hasRelicSet(w, 'bastion-counter', 4)) iceCounter(w);
    }
  }
  r.bastionShield = p.shield || 0;
}

function setDamage(w, target, amount, source = {}) {
  if (source.relicSet || source.evolutionBonus || !w.player?.bonuses?.setBonuses?.length) return;
  if (target === w.player) {
    if (hasRelicSet(w, 'bastion-counter')) bastionHit(w, amount);
    return;
  }
  if (source.team === 'enemy' || source.team === 'environment' || (source.casterKind && source.casterKind !== 'hero') ||
      !(amount > 0) || !w.enemies.includes(target)) return;
  let bonus = 0;
  if (hasRelicSet(w, 'overcharge-brand')) {
    if (statusTimers.some(key => target[key] > w.time) || target.stunUntil > w.time ||
        target.statuses?.some(s => s.until > w.time)) brandFocus(w);
    if (hasRelicSet(w, 'overcharge-brand', 4) && (source.overcharged || source.relic === 'brand-detonator')) {
      bonus += .25;
      if (source.relic === 'brand-detonator' && ready(w, 'brandSpreadAt', 2.5)) {
        for (const e of w.enemies) if (e.hp > 0 && within(w, source.center ?? target, e, 3)) {
          if (!(e.burnUntil > w.time)) {
            e.burnLastTick = w.time;
            e.burnSource = null;
            e.burnContext = { team: 'hero', relicSet: true };
          }
          e.burnUntil = Math.max(e.burnUntil || 0, w.time + 2);
          e.shockUntil = Math.max(e.shockUntil || 0, w.time + 2);
        }
      }
    }
  }
  const z = w.player.z ?? 0;
  const highground = hasRelicSet(w, 'highground-knock') && (z > .5 || z > (target.z ?? 0) + .4);
  if (highground) bonus += .14;
  if (bonus) {
    // 外层 damage() 已结算过的倍率在嵌套追加前先归一化，避免二次叠乘。
    let nestedMult = 1;
    if (w.player?.bonuses?.breakDamageBonus > 0 &&
        (target.staggerUntil > w.time || target.abyssBreakUntil > w.time || target.adaptationBrokenUntil > w.time)) {
      nestedMult *= 1 + w.player.bonuses.breakDamageBonus;
    }
    if (gravityVulnerable(w, target)) nestedMult *= 1.2;
    if (target.shadowUntil > w.time) nestedMult *= 1.25;
    if (target.staggerUntil > w.time) nestedMult *= 1.35;
    damage(w, target, (amount * bonus) / nestedMult, { team: 'hero', relicSet: true });
  }
  if (highground && hasRelicSet(w, 'highground-knock', 4)) windImpact(w, target);
}

// 解除羁绊时恢复原承伤倍率，保留伙伴自身已有的减伤。
function stepSetEffects(w, dt) {
  const p = w.player;
  if (hasRelicSet(w, 'blade-dash')) {
    if (p.dashCharges < (p.dashMaxCharges ?? 2) && p.dashRechargeAt > w.time)
      p.dashRechargeAt = Math.max(w.time, p.dashRechargeAt - dt * .12);
    if (hasRelicSet(w, 'blade-dash', 4)) observeDash(w);
  }
  if (hasRelicSet(w, 'bastion-counter')) runtime(w).bastionShield = p.shieldUntil <= w.time ? 0 : p.shield || 0;
  const anchor = hasRelicSet(w, 'companion-anchor');
  let hasPartner = false;
  for (const c of w.companions ?? []) {
    if (anchor && liveCompanion(c)) {
      if ((c.damageTakenMult ?? 1) > .85) {
        c.beforeAnchorDamageMult = c.damageTakenMult ?? 1;
        c.damageTakenMult = .85;
      }
      hasPartner = true;
    } else if (c.beforeAnchorDamageMult != null) {
      if (c.damageTakenMult === .85) c.damageTakenMult = c.beforeAnchorDamageMult;
      delete c.beforeAnchorDamageMult;
    }
  }
  if (!hasPartner || !(p.hp > 0)) {
    if (w.ext?.relicRuntime) delete w.ext.relicRuntime.anchorSupplyAt;
    return;
  }
  const r = runtime(w);
  r.anchorSupplyAt ??= w.time - dt + 4;
  if (!ready(w, 'anchorSupplyAt', 4)) return;
  p.shield = Math.min(40 + (p.bonuses.shieldCapBonus ?? 0), (p.shield || 0) + 4);
  p.shieldUntil = Number.MAX_SAFE_INTEGER;
  restoreMana(p, 3);
}

function stepRelics(w, dt) {
  stepSetEffects(w, dt);
  if (!w.player?.bonuses?.equippedRelicIds?.length) return;
  const r = w.ext?.relicRuntime;
  if (hasRelic(w, 'totem-overclock-seal')) {
    for (const p of w.props) if (p.kind === 'decoy' && p.team !== 'enemy' && (p.hp <= 0 || p.until <= w.time)) {
      fx(w, 'burst', p.x, p.y, { ...position(p), radius: 3.5, element: 'lightning' });
      for (const e of w.enemies) if (e.hp > 0 && within(w, p, e, 3.5)) {
        damage(w, e, 18, { team: 'hero', element: 'lightning', chain: false, relic: 'totem-overclock-seal' });
        e.stunUntil = Math.max(e.stunUntil ?? 0, w.time + 1.2); e.windup = 0; e.rush = 0;
      }
    }
  }
  if (!r) return;
  if (hasRelic(w, 'instant-overcharge-core') && r.instantOverchargeReady === false && w.time >= r.instantOverchargeAt)
    r.instantOverchargeReady = true;
  if (hasRelic(w, 'prism-singularity') && r.gravityFields) {
    r.gravityFields = r.gravityFields.filter(a => a.until > w.time);
    for (const a of r.gravityFields) for (const e of w.enemies) if (!e.boss && e.hp > 0 && within(w, a, e, a.radius)) {
      const dx = a.x - e.x, dy = a.y - e.y, d = Math.hypot(dx, dy);
      const scale = d ? Math.min(1, 3 * dt / d) : 0;
      move(w, e, dx * scale, dy * scale);
    }
  }
  if (hasRelic(w, 'chrono-evade-ring') && r.iceFields) {
    r.iceFields = r.iceFields.filter(a => a.until > w.time);
    for (const a of r.iceFields) freezeArea(w, a);
  }
  if (equippedRelic(w, 'gravity-meteor-crown') && r.meteorUntil)
    for (const [id, until] of Object.entries(r.meteorUntil)) if (until <= w.time) delete r.meteorUntil[id];
  if (hasRelic(w, 'twin-mirror-core') && r.mirrorQueue?.length) {
    const due = r.mirrorQueue.filter(entry => entry.at <= w.time);
    r.mirrorQueue = r.mirrorQueue.filter(entry => entry.at > w.time);
    for (const item of due) {
      const c = w.companions.find(e => e.id === item.casterId && liveCompanion(e));
      if (c) project(w, 'companion', c, item.skill, item.target, .65, 'twin-mirror-core');
    }
  }
}

export function clearUnequippedFields(w, ids, sets = []) {
  const r = w.ext?.relicRuntime;
  if (!r) return;
  // 旧套装的连携与待消费强化只在对应件数持续生效期间有效。
  const tier = school => sets.find(set => set.school === school)?.activeTier ?? 0;
  if (tier('dual-resonance') < 2) delete r.lastCastElement;
  if (tier('companion-anchor') < 2) delete r.anchorSupplyAt;
  if (tier('bastion-counter') < 2) delete r.bastionShield;
  if (tier('blade-dash') < 4) {
    delete r.dodgeEmpoweredUntil;
    delete r.lastDashId;
  } else if (!hasRelicSet(w,'blade-dash',4)) {
    // 升至四件时不要把换装前的闪避当作新事件。
    r.lastDashId = w.effects?.findLast(effect => effect.kind === 'dash')?.id;
  }
  if (!ids.includes('prism-singularity')) delete r.gravityFields;
  if (!ids.includes('chrono-evade-ring')) delete r.iceFields;
  if (!ids.includes('twin-mirror-core')) delete r.mirrorQueue;
}

// 力场与世界时钟同步，从同一份存档状态投影，避免区块唤醒时重播。
export function relicFieldEffects(w) {
  const r = w.ext?.relicRuntime;
  if (!r?.gravityFields?.length && !r?.iceFields?.length) return w.effects;
  const effects = [...w.effects];
  for (const fields of [r.gravityFields, r.iceFields]) {
    for (const { frozen, ...effect } of fields ?? []) if (effect.until > w.time) effects.push(effect);
  }
  return effects;
}

export function relicChargeStatus(w) {
  const r = w.ext?.relicRuntime, status = {};
  if (hasRelic(w, 'instant-overcharge-core')) status.instantOverchargeReady = instantCharge(w, 'q');
  if (hasRelic(w, 'titan-aegis-heart')) status.aegisRemaining = Math.max(0, (r?.aegisUntil ?? 0) - w.time);
  return Object.keys(status).length ? { relicStatus: status } : {};
}

export function registerRelicEffectsSystem() {
  const system = { id: RELIC_EFFECTS_SYSTEM_ID, priority: 45, step: stepRelics, onDamage: setDamage, onHit: setHit };
  registerSimSystem(system);
  return system;
}
export function unregisterRelicEffectsSystem() {
  return unregisterSimSystem(RELIC_EFFECTS_SYSTEM_ID);
}
