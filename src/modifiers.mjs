import { mergeRelicModifiers } from './relics.mjs';
import { ECONOMY, ELEMENTS } from './economy.mjs';
import { registerSimSystem } from './sim-hooks.mjs';

const isAnomaly = kind => kind === 'gale-rift' || kind === 'mana-cluster' || kind === 'brood-sac';
const neutral = () => ({ moveSpeedScale: 1, cooldownScale: 1, manaRegenScale: 1, elementDamageMult: {} });

export function applyOverclockModifiers(base, {
  resonanceMastery = 0, breakBonus = 0, openingShield = 0, rerollDiscount = 0,
} = {}) {
  const cfg = ECONOMY.overclock, bonuses = { ...base };
  if (resonanceMastery > 0) {
    bonuses.elementDamageMult = { ...base.elementDamageMult };
    for (const element of ELEMENTS) {
      bonuses.elementDamageMult[element] = (base.elementDamageMult?.[element] ?? 1) * (1 + resonanceMastery * cfg.resonanceMastery.step);
    }
  }
  if (breakBonus > 0) bonuses.breakDamageBonus = +(breakBonus * cfg.breakBonus.step).toFixed(4);
  if (openingShield > 0) {
    bonuses.shieldCapBonus = (base.shieldCapBonus ?? 0) + openingShield * cfg.openingShield.capStep;
    bonuses.openingShieldBonus = openingShield * cfg.openingShield.shieldStep;
  }
  if (rerollDiscount > 0) bonuses.rerollDiscountLevel = rerollDiscount;
  return bonuses;
}

/** 常驻加成只在档案变化时由宿主重算，不将区域效果写回档案。 */
export function computeStaticModifiers(profile = {}) {
  const state = profile.state ?? profile, u = state.upgrades ?? {};
  const base = typeof profile.bonuses === 'function' ? profile.bonuses() : profile.bonuses ?? {
    swordWaveLevel: u.swordWave || 0,
    ...(u.swordFinisher ? {swordFinisherLevel:u.swordFinisher} : {}),
    maxHpBonus: (u.maxHp || 0) * ECONOMY.upgrades.maxHp.step,
    maxManaBonus: (u.maxMana || 0) * ECONOMY.upgrades.maxMana.step,
    shieldCapBonus: (u.shieldCap || 0) * ECONOMY.upgrades.shieldCap.step,
    cooldownScale: +(1 - (u.slotCooldown || 0) * ECONOMY.upgrades.slotCooldown.step).toFixed(4),
    areaScale: +(1 + (u.slotArea || 0) * ECONOMY.upgrades.slotArea.step).toFixed(4),
  };
  return mergeRelicModifiers(state.relics, typeof profile.bonuses === 'function' ? base : applyOverclockModifiers(base, state.overclock));
}

/** 无奇观时直接返回 null，不分配修饰器或改变世界。 */
export function evaluateZoneModifiers(w) {
  let result = null;
  if (!w.player) return result;
  for (let i = 0; i < (w.props?.length ?? 0); i++) {
    const anomaly = w.props[i];
    if (!isAnomaly(anomaly.kind) || anomaly.poiKind==='glimmer-spring' || anomaly.raidSpring) continue;
    result ??= { ...neutral(), activeAnomalies: [] };
    if (anomaly.kind === 'brood-sac' && !(anomaly.hp > 0)) continue;
    const radius = anomaly.radius ?? (anomaly.kind === 'mana-cluster' ? 5.5 : 6), p = w.player;
    if (Math.abs((p.z ?? 0) - (anomaly.z ?? 0)) >= 1.2 || p.layer && anomaly.layer && p.layer !== anomaly.layer || Math.hypot(p.x - anomaly.x, p.y - anomaly.y) > radius) continue;
    if (anomaly.kind === 'gale-rift') { result.moveSpeedScale *= 1.35; result.cooldownScale *= .85; }
    else if (anomaly.kind === 'mana-cluster') { result.manaRegenScale *= 1.8; result.elementDamageMult.lightning = 1.25; result.elementDamageMult.space = 1.2; }
    else { result.moveSpeedScale *= .85; result.manaRegenScale *= .75; }
    result.activeAnomalies.push({ id: anomaly.id, kind: anomaly.kind, x: anomaly.x, y: anomaly.y, z: anomaly.z ?? 0, radius, label: anomaly.name ?? anomaly.kind });
  }
  return result;
}

export function registerModifiersSystem() {
  const system = { id: 'modifiers', priority: 10, step(w) {
    const zone = evaluateZoneModifiers(w);
    if (w.player && (zone !== null || w.player.zone != null)) w.player.zone = zone;
  } };
  registerSimSystem(system);
  return system;
}
