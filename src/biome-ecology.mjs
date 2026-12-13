import { damage, fx } from '../world.mjs';
import { GENERATOR_VERSION_V4, terrainAt } from './generator.mjs';
import { sameSurface } from './space.mjs';
import { registerSimSystem } from './sim-hooks.mjs';

export const BIOME_ECOLOGY_SYSTEM_ID = 'biome-ecology';

const within = (a,b,radius) => Math.hypot(a.x-b.x,a.y-b.y) <= radius && sameSurface(a,b);

function step(w, dt) {
  if (w.space?.terrainOptions?.version !== GENERATOR_VERSION_V4 || w.space?.terrainOptions?.worldKind !== 'persistent') return;
  if (w.paused || w.defeated) return;
  const p = w.player, terrain = w.space.terrainOptions;
  if (Number.isFinite(terrain.seedNum) && terrainAt(terrain.seedNum,p.x,p.y,terrain).biome === 'amethyst') {
    const corrosion = p.mistCorrosion ?? 0;
    const scale = corrosion >= 70 ? .35 : corrosion >= 30 ? .65 : 1;
    p.mana = Math.min(p.maxMana,p.mana + 2.2*.35*dt*scale);
  }
  let downstream = false;
  for (const prop of w.props) {
    if (prop.kind === 'autumn-slipstream' && within(p,prop,prop.radius ?? 4.5)) downstream = true;
    if (prop.cooldownUntil > w.time) continue;
    if (prop.kind === 'bounce-cap' && within(p,prop,1.6)) {
      p.bounceUntil = w.time + .5;
      p.shield = (p.shield ?? 0) + 12;
      p.shieldUntil = Math.max(p.shieldUntil ?? 0,w.time + 4);
      prop.cooldownUntil = w.time + 4;
      fx(w,'burst',prop.x,prop.y,{ z: prop.z, surfaceId: prop.surfaceId, element: 'plant', radius: 1.6 });
    }
    if (prop.kind === 'dew-orb' && within(p,prop,1.6)) {
      p.mana = Math.min(p.maxMana,p.mana + 20);
      p.mistCorrosion = Math.max(0,(p.mistCorrosion ?? 0)-25);
      prop.cooldownUntil = w.time + 12;
    }
  }
  if (downstream) {
    p.slipstreamUntil = w.time + .5;
    if (p.dashRechargeAt > w.time) p.dashRechargeAt = Math.max(w.time,p.dashRechargeAt-dt*.15);
  }
}

function onDamage(w, target, amount, source) {
  if (w.space?.terrainOptions?.version !== GENERATOR_VERSION_V4 || w.space?.terrainOptions?.worldKind !== 'persistent') return;
  if (target.kind !== 'leaf-wall' || source?.element !== 'fire' || amount <= 0) return;
  // 先烧穿相连的墙段，同一片火只结算一次敌方灼伤。
  const burning = [target], scorched = new Set();
  target.hp = 0;
  for (const wall of burning) {
    fx(w,'burst',wall.x,wall.y,{ z: wall.z, surfaceId: wall.surfaceId, radius: 2.8, element: 'fire' });
    for (const next of w.props) {
      if (next.kind !== 'leaf-wall' || !(next.hp > 0) || !within(wall,next,2.8)) continue;
      next.hp = 0;
      burning.push(next);
    }
    for (const enemy of w.enemies) {
      if (enemy.hp <= 0 || scorched.has(enemy) || !within(wall,enemy,2.8)) continue;
      scorched.add(enemy);
      damage(w,enemy,12,{ team: 'environment', casterKind: 'environment', element: 'fire', origin: wall });
    }
  }
}

/** 对友方非曲线弹体命中紫晶柱执行一次双股分裂（供 V4 大世界生态与深渊观象台共用）。 */
export function splitAmethystProjectile(w, hit) {
  const b = hit?.projectile;
  if (hit?.source !== 'projectile' || hit?.targetKind !== 'amethyst-column' || b?.team !== 'hero' ||
      b.crystalSplit || b.gravity || b.turnRate || b.relicProjectile === 'starlight-star') return false;
  b.crystalSplit = true;
  for (const degrees of [-25, 25]) {
    const angle = degrees * Math.PI / 180, cos = Math.cos(angle), sin = Math.sin(angle);
    w.projectiles.push({ id: b.id + '/crystal/' + degrees, x: b.x, y: b.y, z: b.z, surfaceId: b.surfaceId,
      team: 'hero', element: b.element, abilityId: b.abilityId, casterKind: b.casterKind, castId: b.castId,
      vx: b.vx * cos - b.vy * sin, vy: b.vx * sin + b.vy * cos, vz: b.vz ?? 0, radius: .14,
      damage: Math.max(4, Math.round(b.damage * .55)), crystalSplit: true, life: 1, until: w.time + 1,
      pierce: 0, hitIds: [hit.targetId] });
  }
  fx(w, 'crystal', b.x, b.y, { z: b.z, surfaceId: b.surfaceId, radius: .75 });
  return true;
}

function onHit(w, hit) {
  if (w.space?.terrainOptions?.version !== GENERATOR_VERSION_V4 || w.space?.terrainOptions?.worldKind !== 'persistent') return;
  splitAmethystProjectile(w, hit);
}

export function registerBiomeEcologySystem() {
  registerSimSystem({ id: BIOME_ECOLOGY_SYSTEM_ID, priority: 35, step, onDamage, onHit });
}
