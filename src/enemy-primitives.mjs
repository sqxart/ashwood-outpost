import { damage, distance, lineClear, move, wall, targetsFor } from '../world.mjs';
import { hash, seedNumber } from './generator.mjs';
import { sameSurface } from './space.mjs';

export const PRIMITIVE_TRIGGERS = Object.freeze(['timer', 'onHit', 'halfHp', 'onDeath']);
export const PRIMITIVE_FORMS = Object.freeze(['bolt', 'burst', 'beam', 'field']);
export const PRIMITIVE_ELEMENTS = Object.freeze(['fire', 'wind', 'lightning', 'ice', 'plant', 'space', 'shadow']);
export const PRIMITIVE_DERIVATIVES = Object.freeze(['none', 'split', 'pull', 'slow', 'shield']);

const counters = { fire: 'ice', ice: 'fire', lightning: 'plant', plant: 'lightning', wind: 'shadow', shadow: 'wind', space: 'space' };
const elements = { fire: '烈焰', wind: '狂风', lightning: '雷霆', ice: '寒霜', plant: '荆棘', space: '虚空', shadow: '暗影' };
const forms = { bolt: '弹丸', burst: '爆发', beam: '束流', field: '领域' };
const triggerLabels = { timer: '周期释放', onHit: '受击反制', halfHp: '半血触发', onDeath: '亡语释放' };
const derivativeLabels = { none: '', split: '（分裂）', pull: '（牵引）', slow: '（冰缓）', shield: '（护盾）' };
export const NATIVE_TELEGRAPH_DELAY = .65;

export function synthesizeEnemyPrimitive({ seed, entityId, telemetry, element, telegraph = 0 } = {}) {
  const roll = salt => hash(seedNumber(seed), seedNumber(entityId), 0, salt);
  const pick = (values, salt) => values[Math.floor(roll(salt) * values.length)];
  const dominant = PRIMITIVE_ELEMENTS.reduce((best, candidate) =>
    (telemetry?.byElement?.[candidate] ?? 0) > (telemetry?.byElement?.[best] ?? 0) ? candidate : best, null);
  const trigger = pick(PRIMITIVE_TRIGGERS, 101);
  const form = pick(PRIMITIVE_FORMS, 102);
  const derivative = pick(PRIMITIVE_DERIVATIVES, 104);
  const affinity = PRIMITIVE_ELEMENTS.includes(element) ? element : counters[dominant] ?? pick(PRIMITIVE_ELEMENTS, 103);
  const key = `${trigger}:${form}:${affinity}:${derivative}`;
  const label = elements[affinity] + forms[form];
  const desc = `${triggerLabels[trigger]}${label}${derivativeLabels[derivative]}`;
  return {
    id: `native-${seedNumber(JSON.stringify([seed, entityId, key]))}`, key,
    label, desc,
    trigger, form, element: affinity, derivative,
    interval: (45 + Math.floor(roll(105) * 16)) / 10,
    damage: 7 + Math.floor(roll(106) * 5),
    radius: (19 + Math.floor(roll(107) * 8)) / 10,
    ...(telegraph > 0 ? { telegraph } : {}),
  };
}

export const position = e => ({ x: e.x, y: e.y, z: e.z ?? 0, surfaceId: e.surfaceId ?? null });

export function enemyEffect(w, kind, at, radius, element, life = .45, extra = {}) {
  const effect = { id: 'monster-fx-' + w.nextId++, kind, ...position(at), radius, element, startedAt: w.time, until: w.time + life, ...extra };
  w.effects.push(effect);
  return effect;
}

export function enemyField(w, at, radius, duration, dps, element, extra = {}) {
  w.fields.push({ id: 'monster-field-' + w.nextId++, ...position(at), radius, team: 'enemy', element, dps,
    start: w.time, lastTick: w.time, until: w.time + duration, ...extra });
}

export function enemyBeam(w, a, b, element, extra = {}) {
  enemyEffect(w, 'beam', a, .2, element, .32, { x1:a.x, y1:a.y, x2:b.x, y2:b.y, z2:b.z??0, width:.24,
    angle:Math.atan2(b.y-a.y,b.x-a.x), length:distance(a,b), ...extra });
}

export function fireMonsterBolt(w, e, target, { tag, speed, damage: amount, element, angle = 0, turnRate = 0, radius = .22, life = 2.6 }) {
  const dx=target.x-e.x,dy=target.y-e.y,a=Math.atan2(dy,dx)+angle;
  const bolt={id:'monster-bolt-'+w.nextId++,tag,team:'enemy',element,...position(e),
    z:(e.z??0)+(w.space ? .9 : .6),vx:Math.cos(a)*speed,vy:Math.sin(a)*speed,
    vz:w.space?((target.z??0)-(e.z??0))*speed/Math.max(.1,Math.hypot(dx,dy)):0,
    damage:amount,radius,until:w.time+life,hitIds:[],pierce:0,targetId:target.id??'hero',turnRate,preventHardControl:true};
  w.projectiles.push(bolt);
  return bolt;
}

export function enemyTargetsNear(w, at, radius) {
  return targetsFor(w, 'enemy').filter(t => t.hp > 0 && sameSurface(at, t) && distance(at, t) <= radius && lineClear(w, at, t));
}

export function enemyHit(w, target, amount, element, at) {
  damage(w, target, amount, { team: 'enemy', element, origin: position(at), chain: false, preventHardControl: true });
}

export function pullEnemyTargets(w, at) {
  for (const target of enemyTargetsNear(w, at, 3.8)) {
    const dx = at.x - target.x, dy = at.y - target.y, distance = Math.hypot(dx, dy);
    if (distance === 0 || target.invulnerable > w.time) continue;
    const travel = Math.min(.65, distance);
    move(w, target, dx / distance * travel, dy / distance * travel, .3, true);
  }
}

export function slowEnemyTarget(w, target) {
  if (!(target.invulnerable > w.time)) target.frostSlowUntil = Math.max(target.frostSlowUntil || 0, w.time + 1.4);
}

export function fireEnemyBeam(w, from, angle, reachLimit, width, amount, element, { label, slow, pull } = {}) {
  const ux = Math.cos(angle), uy = Math.sin(angle);
  let reach = 0;
  while (reach < reachLimit && !wall(w, from.x + ux * (reach + .25), from.y + uy * (reach + .25), .05, from.z)) reach += .25;
  const end = { ...from, x: from.x + ux * reach, y: from.y + uy * reach };
  enemyBeam(w, from, end, element, { width, ...(label ? { label } : {}) });
  if (pull) pullEnemyTargets(w, end);
  for (const target of enemyTargetsNear(w, from, Math.hypot(reach, width))) {
    const dx = target.x - from.x, dy = target.y - from.y, along = dx * ux + dy * uy;
    if (along < 0 || along > reach || Math.abs(dx * uy - dy * ux) >= width) continue;
    if (slow) slowEnemyTarget(w, target);
    enemyHit(w, target, amount, element, from);
  }
}

// Launched slow and pull effects resolve at contact in the simulation.
export function executeEnemyPrimitive(w, e, target, spec) {
  const { form, element, derivative, damage: amount, radius } = spec;
  const label = elements[element] + forms[form];
  const at = position(target);
  if (form === 'bolt') {
    const bolt = fireMonsterBolt(w, e, target, { tag: spec.key, speed: 8.5, damage: amount, element, turnRate: .66 });
    bolt.label = label;
    if (derivative === 'pull' || derivative === 'slow') bolt.nativeDerivative = derivative;
  } else if (form === 'burst') {
    enemyEffect(w, 'burst', at, radius, element, .45, { label });
    // Resolve the pull before damage introduces new invulnerability.
    if (derivative === 'pull') pullEnemyTargets(w, at);
    for (const t of enemyTargetsNear(w, at, radius)) {
      if (derivative === 'slow') slowEnemyTarget(w, t);
      enemyHit(w, t, amount, element, at);
    }
  } else if (form === 'beam') {
    fireEnemyBeam(w, position(e), Math.atan2(target.y - e.y, target.x - e.x), 15, .62, amount, element,
      { label, slow: derivative === 'slow', pull: derivative === 'pull' });
  } else if (form === 'field') {
    enemyField(w, at, radius, 3, amount / 3, element, { label, preventHardControl: true, ...(derivative === 'slow' ? { nativeSlow: true } : {}) });
  }
  if (derivative === 'split') {
    for (const angle of [-.42, .42]) fireMonsterBolt(w, e, target,
      { tag: spec.key, speed: 8.5, damage: Math.max(4, Math.round(amount * .55)), element, angle }).label = label;
  } else if (derivative === 'pull' && form === 'field') {
    pullEnemyTargets(w, at);
  } else if (derivative === 'shield') {
    const [ally = e] = w.enemies.filter(t => t.hp > 0 && sameSurface(e, t) && distance(e, t) <= 6)
      .sort((a, b) => a.hp - b.hp || distance(e, a) - distance(e, b));
    ally.wardShield = Math.max(ally.wardShield || 0, 14);
    ally.wardShieldUntil = w.time + 3;
  }
}

/** 为遭遇导演签发的原生魔法先铺设 0.65 秒预警圈，到点再沿锁定位置结算。 */
export function queueEnemyPrimitiveTelegraph(w, e, target, spec, delay = NATIVE_TELEGRAPH_DELAY) {
  const at = position(target);
  const label = spec.label || (elements[spec.element] + forms[spec.form]);
  const wait = Number.isFinite(delay) && delay > 0 ? delay : NATIVE_TELEGRAPH_DELAY;
  enemyEffect(w, 'telegraph', spec.form === 'beam' ? position(e) : at, spec.radius || 2, spec.element, wait, {
    label,
    ...(spec.form === 'beam' ? { angle: Math.atan2(at.y - e.y, at.x - e.x) } : {}),
  });
  (e.primitiveCasts ??= []).push({ at, spec, releaseAt: w.time + wait });
}

/** 结算已到期的原生魔法预警；实体死亡时丢弃未释放的读条。 */
export function stepQueuedEnemyPrimitives(w, e) {
  if (!e.primitiveCasts?.length) return;
  if (e.hp <= 0) { e.primitiveCasts = []; return; }
  const remaining = [];
  for (const cast of e.primitiveCasts) {
    if (w.time >= cast.releaseAt) executeEnemyPrimitive(w, e, cast.at, cast.spec);
    else remaining.push(cast);
  }
  if (remaining.length) e.primitiveCasts = remaining;
  else delete e.primitiveCasts;
}
