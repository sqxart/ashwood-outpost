import { applyShieldbearerBlock } from './monster-affixes.mjs';
import { registerSimSystem, emitSimDamage, emitSimHit } from './sim-hooks.mjs';
import { fx, lineClear, note, resolveCasterEntity } from '../world.mjs';
import { layerOfZ } from './pieces.mjs';

const isDevice = p => p.kind === 'wind-turbine' || p.kind === 'refract-prism';
function hasDevices(w) {
  for (let i = 0; i < (w.props?.length ?? 0); i++) if (isDevice(w.props[i])) return true;
  return false;
}
export function hasMistZones(w) {
  return Boolean(w?.space?.structures?.some(s => s.mistZones?.length));
}
const hasMechanismsOrMist = w => hasDevices(w) || hasMistZones(w);
const visible = (w, a, b) => !w.space && !w.grid || lineClear(w, a, b);
const sameLayer = (a, b) => Math.abs((a.z ?? 0) - (b.z ?? 0)) < 1.2 && (!a.layer || !b.layer || a.layer === b.layer);
const windSource = source => source === 'wind' || source?.element === 'wind' || source?.type === 'push' || source?.kind === 'push';
const distance = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
function rectTouchesCircle(rect, x, y, radius) {
  const cx = Math.max(rect[0], Math.min(rect[2], x)), cy = Math.max(rect[1], Math.min(rect[3], y));
  return Math.hypot(x - cx, y - cy) <= radius;
}

/** 风系法术命中或经过同层雾区时吹散该区域浓雾并缓解侵蚀。 */
export function dispelMistAt(w, point, radius = 2.6) {
  if (!hasMistZones(w) || !point || !Number.isFinite(point.x) || !Number.isFinite(point.y)) return 0;
  let cleared = 0;
  const z = point.z ?? 0;
  const clearedMists = ((w.ext ??= {}).clearedMists ??= {});
  for (const s of w.space.structures) {
    for (const mist of s.mistZones || []) {
      if (!mist?.id || Math.abs((mist.z ?? 0) - z) > 2.2 || !rectTouchesCircle(mist.rect, point.x, point.y, radius)) continue;
      const fresh = !(clearedMists[mist.id] > w.time);
      clearedMists[mist.id] = Math.max(clearedMists[mist.id] ?? -Infinity, w.time + 15);
      if (fresh) {
        cleared++;
        if (w.mission || w.space?.terrainOptions) {
          const cx = Math.max(mist.rect[0], Math.min(mist.rect[2], point.x));
          const cy = Math.max(mist.rect[1], Math.min(mist.rect[3], point.y));
          fx(w, 'burst', cx, cy, { z: mist.z ?? 0, radius: Math.max(2.4, radius), element: 'wind' });
        }
      }
    }
  }
  if (cleared > 0) {
    if ((w.player?.mistCorrosion || 0) > 0) w.player.mistCorrosion = Math.max(0, w.player.mistCorrosion - 45);
    if (w.mission || w.space?.terrainOptions) note(w, '疾风吹散了浓雾！', 'combat');
  }
  return cleared;
}

function dispelMistAlongSegment(w, a, b, radius = 1.8) {
  if (!hasMistZones(w) || !a || !b || ![a.x, a.y, b.x, b.y].every(Number.isFinite)) return 0;
  const steps = Math.max(1, Math.min(20, Math.ceil(Math.hypot(b.x - a.x, b.y - a.y) / 1.2)));
  let total = 0;
  for (let i = 0; i <= steps; i++) {
    const t = i / steps;
    total += dispelMistAt(w, {
      x: a.x + (b.x - a.x) * t,
      y: a.y + (b.y - a.y) * t,
      z: (a.z ?? 0) + ((b.z ?? a.z ?? 0) - (a.z ?? 0)) * t,
    }, radius);
  }
  return total;
}

/** 显式语义触发入口；调用方负责识别风与推力来源。 */
export function triggerWindTurbine(w, turbine, source) {
  if (turbine?.kind !== 'wind-turbine' || !w.props?.includes(turbine)) return false;
  if (turbine.descentLanding) return false;
  turbine.active = true;
  turbine.chargedUntil = w.time + 8;
  return true;
}

/** 队列只保存可序列化值，不持有法术事务或实体引用。 */
export function queuePrismRefract(w, prism, origin, hit, source) {
  if (prism?.kind !== 'refract-prism' || !w.props?.includes(prism)) return false;
  const rootCastId = source?.castId || source?.activeId || source?.projectileId || 'refract';
  const amount = source?.baseDamage ?? hit?.damage ?? source?.damage;
  if (!(amount > 0) || !Number.isFinite(amount)) return false;
  const counts = w.ext?.refractCounts, queued = w.ext?.refractQueue;
  const count = counts && Object.hasOwn(counts, rootCastId) ? counts[rootCastId] : 0;
  let reserved = 0;
  if (queued) for (const entry of queued) {
    if (entry.rootCastId !== rootCastId) continue;
    reserved++;
    if (entry.prismId === prism.id && entry.queuedAt === w.time) return false;
  }
  if (count + reserved >= 3) return false;
  const depth = Math.max((source?.depth ?? 0) + 1, count + reserved + 1);
  if (depth > 3) return false;
  const baseDamage = source?.baseDamage ?? amount / (.85 ** (source?.depth ?? 0));
  w.ext ??= {};
  w.ext.refractCounts ??= {};
  w.ext.refractQueue ??= [];
  w.ext.refractQueue.push({ prismId: prism.id, rootCastId, depth, baseDamage, element: source?.element ?? hit?.element ?? 'space',
    owner: null, queuedAt: w.time, origin: { x: origin?.x ?? prism.x, y: origin?.y ?? prism.y, z: origin?.z ?? prism.z ?? 0 }, blockedTargetIds: [] });
  return true;
}

function onHit(w, hit) {
  if (!hasMechanismsOrMist(w)) return;
  const projectile = hit.projectile;
  const source = projectile ? { ...projectile, castId: projectile.rootCastId ?? projectile.castId ?? projectile.owner, projectileId: projectile.id }
    : { ...(typeof hit.source === 'object' ? hit.source : {}), element: hit.element ?? hit.source?.element, type: hit.source, castId: hit.castId ?? hit.source?.castId, activeId: hit.activeId ?? hit.source?.activeId, damage: hit.damage };
  if (windSource(source) && hasMistZones(w)) {
    dispelMistAt(w, { x: hit.x ?? projectile?.x ?? w.player?.x, y: hit.y ?? projectile?.y ?? w.player?.y, z: hit.z ?? projectile?.z ?? w.player?.z ?? 0 }, 2.6);
  }
  if (!hasDevices(w)) return;
  for (const prop of w.props) {
    if (!isDevice(prop)) continue;
    if (hit.targetId !== prop.id && !(Number.isFinite(hit.x) && Number.isFinite(hit.y) && Math.abs((hit.z ?? 0) - (prop.z ?? 0)) < 1.6 && distance(prop, hit) <= (prop.radius ?? .65))) continue;
    if (prop.kind === 'wind-turbine' && (windSource(source) || hit.source === 'wind')) triggerWindTurbine(w, prop, source);
    if (prop.kind === 'refract-prism') queuePrismRefract(w, prop, projectile ?? w.player, hit, source);
  }
}

function segmentTouches(prop, a, b, width) {
  const dx = b.x - a.x, dy = b.y - a.y, length2 = dx * dx + dy * dy;
  const t = length2 ? Math.max(0, Math.min(1, ((prop.x - a.x) * dx + (prop.y - a.y) * dy) / length2)) : 0;
  const z = (a.z ?? 0) + ((b.z ?? 0) - (a.z ?? 0)) * t;
  return Math.abs(z - (prop.z ?? 0)) < 1.6 && Math.hypot(prop.x - a.x - dx * t, prop.y - a.y - dy * t) <= width + (prop.radius ?? .65);
}

function affect(w, prop, origin, hit, source) {
  if (prop.kind === 'wind-turbine') { if (windSource(source)) triggerWindTurbine(w, prop, source); }
  else if (prop.kind === 'refract-prism') queuePrismRefract(w, prop, origin, hit, source);
}

function onSpellOp(w, active, op, result) {
  if (!hasMechanismsOrMist(w) || result?.applied === false) return;
  if (!['push', 'burst', 'beam', 'field', 'projectile'].includes(op.type)) return;
  const caster = resolveCasterEntity(w, active.caster) ?? w.player;
  if (!caster) return;
  const source = { castId: active.id, element: op.element, type: op.type, damage: op.damage };
  if (op.type === 'push') {
    const turbine = w.props.find(p => p.id === op.targetId && p.kind === 'wind-turbine');
    if (turbine) triggerWindTurbine(w, turbine, source);
    if (hasMistZones(w)) dispelMistAt(w, w.props.find(p => p.id === op.targetId) ?? w.enemies?.find(e => e.id === op.targetId) ?? caster, 2.6);
    return;
  }
  if (op.type === 'projectile') {
    if (windSource(source) && hasMistZones(w)) dispelMistAt(w, { x: op.x ?? caster.x, y: op.y ?? caster.y, z: caster.z ?? 0 }, 2.0);
    return;
  }
  // 使用执行器已经裁剪到墙面的光束，以及已解析高度、范围的爆发/领域。
  const resolved = op.type === 'field' ? w.fields?.findLast(f => f.owner === active.id && (!op.tag || f.tag === op.tag))
    : w.effects?.findLast(f => f.kind === op.type && f.abilityId === (result?.abilityId ?? active.abilityId ?? active.skillId));
  const origin = resolved ?? { x: op.x ?? caster.x, y: op.y ?? caster.y, z: active.target?.z ?? caster.z ?? 0, radius: op.radius };
  const a = { x: resolved?.x1 ?? op.x1 ?? caster.x, y: resolved?.y1 ?? op.y1 ?? caster.y, z: resolved?.z ?? caster.z ?? 0 };
  const b = { x: resolved?.x2 ?? op.x2, y: resolved?.y2 ?? op.y2, z: a.z };
  if (windSource(source) && hasMistZones(w)) {
    if (op.type === 'beam') dispelMistAlongSegment(w, a, b, Math.max(2.0, resolved?.width ?? op.width ?? 1.8));
    else dispelMistAt(w, origin, Math.max(2.6, origin.radius ?? op.radius ?? 2.4));
  }
  if (!hasDevices(w)) return;
  for (const prop of w.props) {
    if (!isDevice(prop)) continue;
    const touches = op.type === 'beam' ? segmentTouches(prop, a, b, resolved?.width ?? op.width ?? .25)
      : sameLayer(prop, origin) && distance(prop, origin) <= (origin.radius ?? op.radius ?? 0);
    if (touches && visible(w, op.type === 'beam' ? a : origin, prop)) affect(w, prop, origin, { damage: op.damage }, source);
  }
}

/** 已有执行器不把无生命值机关当作受伤单位，持续效果按实际几何补充语义接触。 */
function stepContacts(w, dt) {
  if (hasMistZones(w)) {
    for (const projectile of w.projectiles ?? []) {
      if (projectile.until <= w.time || projectile.element !== 'wind') continue;
      const previous = { x: projectile.x - (projectile.vx ?? 0) * dt, y: projectile.y - (projectile.vy ?? 0) * dt, z: (projectile.z ?? .6) - (projectile.vz ?? 0) * dt };
      dispelMistAlongSegment(w, previous, projectile, 1.8);
    }
    for (const field of w.fields ?? []) {
      if (field.until > w.time && field.element === 'wind') dispelMistAt(w, field, Math.max(2.4, field.radius ?? 2.2));
    }
    for (const effect of w.effects ?? []) {
      if (effect.until <= w.time || !(effect.element === 'wind' || effect.kind === 'wind')) continue;
      if (Number.isFinite(effect.x1)) dispelMistAlongSegment(w, { x: effect.x1, y: effect.y1, z: effect.z }, { x: effect.x2, y: effect.y2, z: effect.z2 ?? effect.z }, 1.8);
      else dispelMistAt(w, effect, Math.max(2.4, effect.radius ?? 2.2));
    }
  }
  if (!hasDevices(w)) return;
  for (const prop of w.props) {
    if (!isDevice(prop)) continue;
    for (const projectile of w.projectiles ?? []) {
      if (projectile.until <= w.time) continue;
      const previous = { x: projectile.x - (projectile.vx ?? 0) * dt, y: projectile.y - (projectile.vy ?? 0) * dt, z: (projectile.z ?? .6) - (projectile.vz ?? 0) * dt };
      if (segmentTouches(prop, previous, projectile, projectile.radius ?? .17) && visible(w, previous, prop)) affect(w, prop, previous, { damage: projectile.damage },
        { ...projectile, castId: projectile.rootCastId ?? projectile.castId ?? projectile.owner, projectileId: projectile.id });
    }
    for (const field of w.fields ?? []) if (field.until > w.time && sameLayer(prop, field) && distance(prop, field) <= field.radius && visible(w, field, prop)) {
      affect(w, prop, field, { damage: field.dps * dt }, { ...field, castId: field.castId ?? field.owner, activeId: field.id });
    }
    // 基础风术与附魔剑气有宿主效果，即便未命中可扣血单位也能驱动叶轮。
    if (prop.kind === 'wind-turbine') for (const effect of w.effects ?? []) {
      if (effect.until <= w.time || !(effect.element === 'wind' || effect.kind === 'wind') || !sameLayer(prop, effect)) continue;
      const touches = Number.isFinite(effect.x1) ? segmentTouches(prop, { x: effect.x1, y: effect.y1, z: effect.z }, { x: effect.x2, y: effect.y2, z: effect.z2 ?? effect.z }, effect.width ?? .25)
        : distance(prop, effect) <= (effect.radius ?? 0);
      if (touches && visible(w, effect, prop)) triggerWindTurbine(w, prop, effect);
    }
  }
}

export function plantTotemOnPad(w, pad) {
  const radius = Math.max(2.4, (pad.radius || .5) + 1.5);
  return w.props.some(decoy => decoy.kind === 'decoy' && decoy.element === 'plant'
    && decoy.hp > 0 && decoy.until > w.time && sameLayer(pad, decoy) && distance(pad, decoy) <= radius);
}

function stepPlantPads(w) {
  for (let i = 0; i < (w.props?.length ?? 0); i++) {
    const pad = w.props[i];
    if (pad.kind !== 'plant-pad' || pad.trigger !== 'plant-decoy') continue;
    pad.active = plantTotemOnPad(w, pad);
  }
}

function solidLanding(w, landing) {
  if (!landing || ![landing.x, landing.y, landing.z].every(Number.isFinite) || !landing.surfaceId) return false;
  if (!w.space) return true;
  if (landing.surfaceId === 'terrain') {
    if (Math.abs(landing.z) > 1e-6) return false;
    const b=w.space.arenaBounds;
    if(b&&(landing.x<b[0]+.3||landing.x>b[2]-.3||landing.y<b[1]+.3||landing.y>b[3]-.3))return false;
    for (const s of w.space.structures ?? []) for (const hole of s.terrainHoles ?? []) if (landing.x >= hole[0] && landing.x <= hole[2] && landing.y >= hole[1] && landing.y <= hole[3]) return false;
    return true;
  }
  for (const structure of w.space.structures ?? []) for (const surface of structure.surfaces ?? []) if (surface.id === landing.surfaceId) {
    const r = surface.rect;
    return surface.walkable !== false && surface.zEnd === undefined && Math.abs(surface.z - landing.z) < 1e-6 && landing.x >= r[0] && landing.x <= r[2] && landing.y >= r[1] && landing.y <= r[3]
      && !(surface.holes ?? []).some(h => landing.x >= h[0] && landing.x <= h[2] && landing.y >= h[1] && landing.y <= h[3]);
  }
  return false;
}

function stepLift(w) {
  const p = w.player;
  if (!p) return;
  if (p.lift != null) {
    const lift = p.lift;
    if (w.time >= lift.startedAt + lift.duration) {
      if (solidLanding(w, lift.landing)) Object.assign(p, lift.landing, { layer: lift.landing.layer ?? layerOfZ(lift.landing.z) });
      else p.z = lift.fromZ;
      p.lift = null;
    }
    return;
  }
  for (const turbine of w.props) {
    if (turbine.kind !== 'wind-turbine' || !turbine.active) continue;
    const updraft = turbine.updraft;
    if (!updraft || distance(p, updraft) > (updraft.radius || 1.6) || Math.abs((p.z ?? 0) - (updraft.z ?? turbine.z ?? 0)) >= 1.2 || !solidLanding(w, updraft.landing)) continue;
    p.lift = { fromZ: p.z ?? 0, toZ: updraft.landing.z, landing: { ...updraft.landing }, startedAt: w.time, duration: .65 };
    break;
  }
}

function stepRefracts(w) {
  if (!w.ext?.refractQueue?.length) return;
  const queue = w.ext.refractQueue;
  w.ext.refractQueue = [];
  for (const entry of queue) {
    const prism = w.props.find(p => p.kind === 'refract-prism' && p.id === entry.prismId);
    if (!prism) continue;
    if (entry.queuedAt >= w.time || prism.lastRefractAt === w.time) { w.ext.refractQueue.push(entry); continue; }
    const counts = w.ext.refractCounts;
    const count = Object.hasOwn(counts, entry.rootCastId) ? counts[entry.rootCastId] : 0;
    if (count >= 3) continue;
    let target = null;
    for (const enemy of w.enemies ?? []) {
      if (!(enemy.hp > 0) || enemy.team === 'hero' || !sameLayer(prism, enemy) || distance(prism, enemy) > 16 || entry.blockedTargetIds.includes(enemy.id)) continue;
      if (!target || Boolean(enemy.ward) > Boolean(target.ward) || Boolean(enemy.ward) === Boolean(target.ward) && distance(prism, enemy) < distance(prism, target)) target = enemy;
    }
    if (!target) continue;
    prism.lastRefractAt = w.time;
    // 本 tick 的一次视线预算用尽后，遮挡候选的回退留到下一 tick。
    if (!visible(w, prism, target)) { entry.blockedTargetIds.push(target.id); w.ext.refractQueue.push(entry); continue; }
    Object.defineProperty(counts, entry.rootCastId, { value: count + 1, enumerable: true, writable: true, configurable: true });
    const damage = entry.baseDamage * .85 ** entry.depth;
    const beam = { id: `refract:${prism.id}:${w.time}:${count + 1}`, kind: 'refract-beam', x: prism.x, y: prism.y, z: prism.z ?? 0,
      x1: prism.x, y1: prism.y, x2: target.x, y2: target.y, z2: target.z ?? 0, length: distance(prism, target), width: .25,
      angle: Math.atan2(target.y - prism.y, target.x - prism.x), element: entry.element, prismId: prism.id, depth: entry.depth, until: w.time + .24,
      owner: null, rootCastId: entry.rootCastId, baseDamage: entry.baseDamage, damage };
    (w.effects ??= []).push(beam);
    const impact = applyShieldbearerBlock(w,target,damage,beam);
    if(target.wardShieldUntil<=w.time)target.wardShield=0;
    const wardAbsorbed = Math.min(target.wardShield || 0, impact);
    if(wardAbsorbed)target.wardShield-=wardAbsorbed;
    const blocked = Math.min(target.shield ?? 0, impact-wardAbsorbed);
    if (blocked > 0) target.shield -= blocked;
    const dealt = Math.min(target.hp, impact - wardAbsorbed - blocked);
    target.hp -= dealt;
    const source = { ...beam, castId: entry.rootCastId, team: 'hero', casterKind: 'anchor' };
    target.refractHits = (target.refractHits || 0) + 1;
    if (w.mission?.kind === 'trial') (w.mission.progress ??= {}).refract = true;
    emitSimDamage(w, target, dealt, source);
    emitSimHit(w, { source, kind: 'target', targetId: target.id, targetKind: target.kind, x: target.x, y: target.y, z: target.z ?? 0, element: entry.element, damage: dealt });
  }
}

export function stepMechanisms(w, dt) {
  stepPlantPads(w);
  if (!hasMechanismsOrMist(w)) return;
  stepContacts(w, dt);
  if (!hasDevices(w)) return;
  for (const turbine of w.props) if (turbine.kind === 'wind-turbine' && turbine.active && turbine.chargedUntil != null && w.time >= turbine.chargedUntil) {
    turbine.active = false;
    turbine.chargedUntil = null;
  }
  stepLift(w);
  stepRefracts(w);
}

export function registerMechanismsSystem() {
  const system = { id: 'mechanisms', priority: 30, onHit, onSpellOp, step: stepMechanisms };
  registerSimSystem(system);
  return system;
}
