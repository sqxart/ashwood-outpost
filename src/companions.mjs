import { buildCasterContext, castAs, resolveCasterEntity, damage, distance, lineClear, move, wall } from '../world.mjs';
import * as space from './space.mjs';
import { registerSimSystem } from './sim-hooks.mjs';

export const COMPANION_VARIANTS = Object.freeze({
  companion: { id: 'companion', name: '灰林巡修员', maxHp: 90, reviveHp: 54, moveSpeed: 4.8, engageRange: 14, preferredMinDist: 4, cooldownMult: 1.0, damageTakenMult: 1.0, tauntRadius: 6, desc: '前往信标附近警戒协防。敌人贴近时会后撤。' },
  golem: { id: 'golem', name: '重装铁卫魔像', maxHp: 155, reviveHp: 85, moveSpeed: 3.6, engageRange: 11, preferredMinDist: 1.6, cooldownMult: 1.15, damageTakenMult: 0.72, tauntRadius: 7.5, desc: '上前吸引敌人，受到的伤害减少 28%。' },
  raven: { id: 'raven', name: '奥术星盘鸦', maxHp: 72, reviveHp: 46, moveSpeed: 5.8, engageRange: 18, preferredMinDist: 6.5, cooldownMult: 0.8, damageTakenMult: 1.0, tauntRadius: 5, desc: '从远处发射星尘弹，共鸣芯片冷却缩短 20%。' },
});

export function applyCompanionVariant(companion, variantKey) {
  const cfg = Object.hasOwn(COMPANION_VARIANTS, variantKey) ? COMPANION_VARIANTS[variantKey] : COMPANION_VARIANTS.companion;
  const hp = companion.maxHp === cfg.maxHp ? companion.hp
    : companion.maxHp > 0 ? (companion.hp / companion.maxHp) * cfg.maxHp : cfg.maxHp;
  Object.assign(companion, { variant: cfg.id, name: cfg.name, maxHp: cfg.maxHp, hp, damageTakenMult: cfg.damageTakenMult });
}

const position = e => ({ x: e.x, y: e.y, z: e.z ?? 0 });
const horizontalDistance = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
const sameVisible = (w, a, b) => space.sameSurface(a, b) && lineClear(w, a, b);
const repairableBeacon = b => b.kind === 'beacon' && !b.portal && !b.poiKind;
const activeBeacons = w => (w.props || []).filter(b => repairableBeacon(b) && b.active === true);
const isCompanionEntity = c => c?.kind === 'companion' && Number.isFinite(c.x) && Number.isFinite(c.y);
const enabled = w => Boolean(w.companions?.some(isCompanionEntity) || w.ext?.chips?.anchor && activeBeacons(w).length);
const obstacles = w => [...(w.obstacles || []), ...(w.props || [])].filter(o => space.isSolidObstacle(o, w.time));

/** 第二参数为巡修员实体或技能 ID；上下文可注入 skills/library/chipSkills 数组或 ID 字典。 */
export function resolveCompanionSkill(w, companion, ctx = {}) {
  const id = typeof companion === 'string' ? companion : companion?.equippedChip;
  if (!id) return null;
  for (const collection of [ctx.chipSkills, ctx.skills, ctx.library, w.ext?.chipSkills, w.skills]) {
    const skill = Array.isArray(collection) ? collection.find(s => s.id === id) : collection?.[id];
    if (skill) return skill;
  }
  return null;
}

/** 生成与脱困共用落点检查，包含楼板支撑、墙体与实体碰撞。 */
function landingNearPlayer(w) {
  const p = w.player, solid = obstacles(w);
  for (const [dx, dy] of [[-1, 0], [1, 0], [0, -1], [0, 1], [-1.2, -1.2], [1.2, -1.2], [-1.2, 1.2], [1.2, 1.2], [0, 0]]) {
    const point = { x: p.x + dx, y: p.y + dy, z: p.z ?? 0, surfaceId: p.surfaceId ?? null, layer: p.layer ?? 'ground' };
    if (w.space) {
      const support = space.supportNear(w.space, point.x, point.y, point.z, p.surfaceId);
      if (!support || Math.abs(support.height - point.z) > .45) continue;
      Object.assign(point, { z: support.height, surfaceId: support.id, layer: support.layer });
    }
    if (wall(w, point.x, point.y, .3, point.z)) continue;
    if (solid.some(o => Math.abs((o.z ?? 0) - point.z) < 1.1 && horizontalDistance(o, point) < .3 + space.obstacleRadius(o))) continue;
    return point;
  }
  return null;
}

/** 无芯片入场不创建任何扩展字段；已绑定定义以纯 JSON 随世界存档。 */
export function syncCompanionsOnEnter(w, ctx = {}) {
  ctx ??= {};
  const profile = ctx.profile?.state, chips = profile?.chips || w.ext?.chips || {};
  const mission = ctx.mission;
  const canSpawn = chips.companion && (!mission || mission.kind === 'raid' || mission.kind === 'abyss' || ['T3', 'T4', 'T5', 'R', 'ABYSS'].includes(mission.id));
  const hasAnchor = chips.anchor && activeBeacons(w).length;
  let companion = w.companions?.find(c => c.id === 'companion-1');
  if (!canSpawn && !companion && !hasAnchor) return;
  const variantKey = profile?.companionKind ?? w.ext?.companionKind ?? 'companion';
  w.ext ||= {};
  w.ext.companionKind = Object.hasOwn(COMPANION_VARIANTS, variantKey) ? variantKey : 'companion';
  if (canSpawn && !companion) {
    const point = landingNearPlayer(w);
    if (point) {
      companion = {
        id: 'companion-1', kind: 'companion', team: 'hero', ...point,
        shield: 0, shieldUntil: 0, state: 'follow', stasis: false, stasisUntil: null,
        equippedChip: chips.companion, targetBeaconId: null, cooldownUntil: 0, stuckAt: null, lastProgressPos: position(point),
      };
      (w.companions ||= []).push(companion);
    }
  }
  if (!w.companions?.some(isCompanionEntity) && !hasAnchor) return;
  if (companion) {
    applyCompanionVariant(companion, w.ext.companionKind);
    companion.equippedChip = canSpawn ? chips.companion : null;
  }
  const context = { ...ctx, skills: ctx.skills || ctx.library || ctx.store?.library?.() };
  const cached = Array.isArray(w.ext?.chipSkills) ? Object.fromEntries(w.ext.chipSkills.map(s => [s.id, s])) : { ...w.ext?.chipSkills };
  for (const id of [chips.companion, chips.anchor]) {
    const skill = resolveCompanionSkill(w, id, context);
    if (skill) cached[id] = JSON.parse(JSON.stringify(skill));
  }
  w.ext.chips = { companion: chips.companion || null, anchor: chips.anchor || null };
  w.ext.chipSkills = cached;
  w.ext.chipTier = profile?.tier ?? w.player.tier ?? 2;
}

function enterStasis(w, c) {
  if (c.stasis || c.hp > 0) return;
  c.hp = 0; c.stasis = true; c.stasisUntil = w.time + 12; c.state = 'stasis'; c.emergencyAt = w.time;
}

function wake(c) {
  c.stasis = false; c.stasisUntil = null; c.hp = COMPANION_VARIANTS[c.variant]?.reviveHp ?? 54; c.state = 'follow';
  c.stuckAt = null; c.lastProgressPos = position(c);
}

/** F 交互与直接调用共享距离及视线限制。 */
export function reviveCompanion(w, id) {
  const c = w.companions?.find(c => c.id === id);
  if (!c?.stasis || distance(c, w.player) > 2.4 || !sameVisible(w, w.player, c)) return false;
  wake(c);
  return true;
}

function nearestEnemy(w, caster, range = 14) {
  let nearest = null, best = range;
  for (const enemy of w.enemies || []) {
    const d = distance(caster, enemy);
    if (enemy.hp > 0 && d <= best && sameVisible(w, caster, enemy)) { nearest = enemy; best = d; }
  }
  return nearest;
}

function moveToward(w, c, target, dt, speed, stop = 0) {
  if (c.rootUntil > w.time) return;
  const d = horizontalDistance(c, target);
  if (d <= stop && space.sameSurface(c, target)) return;
  const solid = obstacles(w);
  const direction = w.space ? space.navigation(w.space, c, target, solid) : { x: (target.x - c.x) / (d || 1), y: (target.y - c.y) / (d || 1) };
  const travel = Math.min(speed * dt, space.sameSurface(c, target) ? Math.max(0, d - stop) : speed * dt);
  const dx = direction.x * travel, dy = direction.y * travel;
  if (w.space) { space.moveOnSurfaces(w.space, c, dx, dy, .3, solid); return; }
  const blocked = (x, y) => wall(w, x, y, .3, c.z ?? 0) || solid.some(o => o.id !== c.id && Math.abs((o.z ?? 0) - (c.z ?? 0)) < 1.1 && Math.hypot(o.x - x, o.y - y) < .3 + space.obstacleRadius(o));
  const count = Math.max(1, Math.ceil(Math.hypot(dx, dy) / .12));
  for (let i = 0; i < count; i++) {
    if (!blocked(c.x + dx / count, c.y)) c.x += dx / count;
    if (!blocked(c.x, c.y + dy / count)) c.y += dy / count;
  }
}

function recoverStuckCompanion(w, c) {
  if (Math.abs((c.z ?? 0) - (w.player.z ?? 0)) <= 2 && horizontalDistance(c, w.player) <= 12) {
    c.stuckAt = null; c.lastProgressPos = position(c); return;
  }
  if (c.stuckAt == null || !c.lastProgressPos || distance(c.lastProgressPos, w.player) - distance(c, w.player) >= .25) {
    c.stuckAt = w.time; c.lastProgressPos = position(c); return;
  }
  if (w.time - c.stuckAt < 3) return;
  const point = landingNearPlayer(w);
  if (!point) return;
  Object.assign(c, point, { stuckAt: null, state: 'follow', targetBeaconId: null, lastProgressPos: position(point) });
}

function castChip(w, caster, kind, skill, cooldown, range) {
  const target = nearestEnemy(w, caster, range);
  if (!target) return;
  const ctx = buildCasterContext(kind, caster, { tier: Math.max(2, w.ext?.chipTier ?? w.player.tier ?? skill.tier ?? 2) });
  castAs(w, ctx, skill, {
    x: target.x - caster.x, y: target.y - caster.y, targetX: target.x, targetY: target.y,
    targetZ: target.z ?? 0, surfaceId: target.surfaceId ?? null, targetId: target.id,
  });
  // 施法事务会替换 companions/props，包括报错回滚；必须重新解析实体。
  const current = resolveCasterEntity(w, ctx);
  if (current) current[kind === 'companion' ? 'cooldownUntil' : 'nextChipCastAt'] = w.time + cooldown;
}

function guardPulse(w, c) {
  if (c.guardPulseAt > w.time) return;
  const targets = w.enemies.filter(e => e.hp > 0 && distance(c, e) <= 2.2 && sameVisible(w, c, e));
  if (!targets.length) return;
  c.guardPulseAt = w.time + 3.5;
  for (const e of targets) {
    const dx = e.x - c.x, dy = e.y - c.y, d = Math.hypot(dx, dy) || 1;
    move(w, e, dx / d * .4, dy / d * .4);
    damage(w, e, 4, { team: 'hero', casterKind: 'companion', element: 'fire', origin: c });
  }
}

function launchStardust(w, c, target) {
  c.pebbleAt = w.time + 4;
  const dx = target.x - c.x, dy = target.y - c.y, d = Math.hypot(dx, dy) || 1;
  w.projectiles.push({ id: 'stardust-' + w.nextId++, tag: 'stardust', ...position(c), z: (c.z ?? 0) + .9,
    surfaceId: c.surfaceId ?? null, vx: dx / d * 12, vy: dy / d * 12,
    team: 'hero', casterKind: 'companion', element: 'space', damage: 5, radius: .22,
    until: w.time + 2, hitIds: [], pierce: 0, preventHardControl: true });
}

export function stepCompanions(w, dt) {
  if (!enabled(w)) return;
  for (const id of (w.companions || []).filter(isCompanionEntity).map(c => c.id)) {
    const c = w.companions.find(c => c.id === id);
    enterStasis(w, c);
    if (c.stasis) {
      if (c.stasisUntil !== null && w.time >= c.stasisUntil) wake(c);
      // 唤醒这一帧保持 follow；下一帧再恢复自主行动。
      continue;
    }
    const cfg = COMPANION_VARIANTS[c.variant] ?? COMPANION_VARIANTS.companion;
    const far = Math.abs((c.z ?? 0) - (w.player.z ?? 0)) > 2 || horizontalDistance(c, w.player) > 12;
    const beacon = !far && (w.props || []).filter(b => repairableBeacon(b) && !b.active && distance(c, b) <= 14 && sameVisible(w, c, b))
      .sort((a, b) => distance(c, a) - distance(c, b))[0];
    const enemy = nearestEnemy(w, c, cfg.engageRange);
    c.targetBeaconId = beacon?.id ?? null;
    if (!far && enemy && cfg.id === 'golem') {
      c.state = 'guard';
      c.targetBeaconId = null;
      moveToward(w, c, enemy, dt, cfg.moveSpeed, cfg.preferredMinDist);
      guardPulse(w, c);
    } else if (beacon) {
      c.state = 'repair';
      moveToward(w, c, beacon, dt, cfg.moveSpeed, 1.2);
    } else if (!far && enemy && distance(c, enemy) < cfg.preferredMinDist) {
      c.state = 'kite';
      const dx = c.x - enemy.x, dy = c.y - enemy.y, d = Math.hypot(dx, dy) || 1;
      moveToward(w, c, { ...c, x: c.x + (dx || (!dy ? 1 : 0)) / d * cfg.preferredMinDist, y: c.y + dy / d * cfg.preferredMinDist }, dt, cfg.moveSpeed);
    } else { c.state = !far && enemy ? 'kite' : 'follow'; moveToward(w, c, w.player, dt, cfg.moveSpeed, 2); }
    recoverStuckCompanion(w, c);
    const skill = resolveCompanionSkill(w, c);
    if (skill && w.time >= (c.cooldownUntil || 0)) {
      castChip(w, c, 'companion', skill, Math.max(4.5, (skill.cooldown || 3) * 1.15) * cfg.cooldownMult, cfg.engageRange);
    } else if (cfg.id === 'raven' && c.cooldownUntil > w.time && !(c.pebbleAt > w.time)) {
      const target = nearestEnemy(w, c, cfg.engageRange);
      if (target) launchStardust(w, c, target);
    }
  }
  const skill = resolveCompanionSkill(w, w.ext?.chips?.anchor);
  if (!skill) return;
  for (const id of activeBeacons(w).map(b => b.id)) {
    const beacon = w.props.find(b => b.id === id);
    if (w.time >= (beacon.nextChipCastAt || 0)) castChip(w, beacon, 'anchor', skill, Math.max(5.5, (skill.cooldown || 3) * 1.25));
  }
}

export function selectCompanionTarget(w, enemy) {
  if (!w.companions?.length) return null;
  let selected = null, best = distance(enemy, w.player);
  for (const c of w.companions) {
    const d = distance(enemy, c);
    const radius = Math.max(6, COMPANION_VARIANTS[c.variant]?.tauntRadius ?? 6);
    if (!c.stasis && c.hp > 0 && d <= radius && d <= best && sameVisible(w, enemy, c)) { selected = c; best = d; }
  }
  return selected;
}

export function companionInteractPriority(w) {
  const c = w.companions?.filter(c => c.stasis && distance(c, w.player) <= 2.4 && sameVisible(w, w.player, c))
    .sort((a, b) => distance(a, w.player) - distance(b, w.player))[0];
  if (!c) return null;
  const shortName = !c.variant || c.variant === 'companion' ? '巡修员' : (c.name || '随行伙伴');
  return { kind: 'revive-companion', id: c.id, priority: 10, label: `唤醒${shortName}` };
}

export function onCompanionDamage(w, target, amount, source = {}) {
  if (!enabled(w)) return;
  if (w.companions?.includes(target)) { enterStasis(w, target); return; }
  source ??= {};
  if (!(amount > 0) || !w.enemies?.includes(target) || source.resonance) return;
  if (['companion', 'anchor'].includes(source.casterKind)) {
    if (source.element) (w.ext ||= {}).sharedResonance = { element: source.element, casterKind: source.casterKind, targetId: target.id, until: w.time + 2.5 };
    return;
  }
  const shared = w.ext?.sharedResonance;
  if (source.casterKind && source.casterKind !== 'hero' || !shared || w.time > shared.until || !source.element || source.element === shared.element) return;
  const previous = w.enemies.find(e => e.id === shared.targetId);
  // 附近目标沿用引擎已有共鸣的 3.5m 半径与同层视线规则。
  if (target.id !== shared.targetId && (!previous || distance(previous, target) > 3.5 || !sameVisible(w, previous, target))) return;
  w.ext.sharedResonance = null;
  target.hp = Math.max(0, target.hp - 12);
  w.player.mana = Math.min(w.player.maxMana, w.player.mana + 8);
  w.effects.push({ id: `f${w.nextId++}`, kind: 'resonance', x: target.x, y: target.y, z: target.z ?? 0, surfaceId: target.surfaceId ?? null, until: w.time + .6 });
}

/** 显式注册；仅导入模块不改变模拟系统列表。 */
export function registerCompanionsSystem() {
  const system = {
    id: 'companions', priority: 20, onEnter: syncCompanionsOnEnter, step: stepCompanions,
    onDamage: onCompanionDamage, selectTarget: selectCompanionTarget, interactPriority: companionInteractPriority,
    onBeaconLit: (w, _beacon, ctx) => syncCompanionsOnEnter(w, ctx),
  };
  registerSimSystem(system);
  return system;
}
