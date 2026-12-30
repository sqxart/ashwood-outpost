import { resetRoomTelemetry } from './combat-telemetry.mjs';
import { randomUUID } from './crypto-compat.mjs';
import { controlDuration, damage, distance, exposed, fx, lineClear, note, resolveSkillElement } from '../world.mjs';
import { CHUNK_SIZE, chunkAt, chunkKey, seedNumber, hash } from './generator.mjs';
import { DIFFICULTIES, ECONOMY, scaleReward } from './economy.mjs';
import { MISSIONS, missionState } from './missions.mjs';
import { fireMonsterBolt, tuneMonster } from './monster-affixes.mjs';
import { equipDefector, inspectNemesisSpell } from './nemesis.mjs';
import { counterElementFor } from './evolution.mjs';
import { abyssAssembly, ABYSS_COMBAT_MODULES, ABYSS_ELITE_FORMATIONS, composeAbyssRoom } from './abyss-composer.mjs';
import { abyssScoutHint } from './encounter-director.mjs';
import { validateStructureReachability } from './pieces.mjs';
import { splitAmethystProjectile } from './biome-ecology.mjs';
import { stepBossPhases, onBossDamaged, onBossHit, onBossSpellOp } from './abyss-boss-phases.mjs';
import { gravityVulnerable } from './relic-effects.mjs';
import { registerSimSystem } from './sim-hooks.mjs';
import { bodyBlocked, inside, sameSurface, visionState } from './space.mjs';
import { RAID_ROOM_TEMPLATES, ABYSS_BOSS_TEMPLATES, ABYSS_OVERLORD_TEMPLATE, buildRoomFromTemplate, point, soldier } from './raid-rooms.mjs';
import { ensurePendingEvent, clearPendingEvent, settleBountyTrial } from './rogue-events.mjs';
import { MONSTER_CATALOG } from '../public/monster-catalog.mjs';

const allElements = multiplier => ({ fire: multiplier, wind: multiplier, lightning: multiplier, ice: multiplier,
  plant: multiplier, space: multiplier, shadow: multiplier });

export const ABYSS_BOONS = Object.freeze([
  ['boon-fire-core', '余烬灼核', '元素增伤', '火系伤害提高 25%，法术范围扩大 8%。', { elementDamageMult: { fire: 1.25 }, areaScale: 1.08 }],
  ['boon-wind-current', '扶摇风脉', '元素增伤', '风系伤害提高 25%，移动速度提高 10%。', { elementDamageMult: { wind: 1.25 }, moveSpeedScale: 1.1 }],
  ['boon-lightning-arc', '雷枢过载', '元素增伤', '雷系伤害提高 25%，法术冷却缩短 8%。', { elementDamageMult: { lightning: 1.25 }, cooldownScale: .92 }],
  ['boon-ice-prism', '极霜晶印', '元素增伤', '冰系伤害提高 25%，护盾上限增加 20 点。', { elementDamageMult: { ice: 1.25 }, shieldCapBonus: 20 }],
  ['boon-plant-sprout', '森罗缠枝', '元素增伤', '植物系伤害提高 25%，生命上限增加 25 点。', { elementDamageMult: { plant: 1.25 }, maxHpBonus: 25 }],
  ['boon-space-fold', '星穹折镜', '元素增伤', '空间系伤害提高 25%，魔力上限增加 24 点。', { elementDamageMult: { space: 1.25 }, maxManaBonus: 24 }],
  ['boon-shadow-edge', '暗蚀幽锋', '元素增伤', '暗影伤害提高 25%，魔力回复速度提高 18%。', { elementDamageMult: { shadow: 1.25 }, manaRegenScale: 1.18 }],
  ['boon-quick-chant', '疾流导引', '施法运转', '法术冷却缩短 15%。', { cooldownScale: .85 }],
  ['boon-wide-domain', '广域秘阵', '施法运转', '法术范围扩大 22%。', { areaScale: 1.22 }],
  ['boon-deep-well', '灵泉蓄池', '施法运转', '魔力上限增加 40 点，魔力回复速度提高 20%。', { maxManaBonus: 40, manaRegenScale: 1.2 }],
  ['boon-surge-tide', '汐涌回流', '施法运转', '魔力回复速度提高 40%。', { manaRegenScale: 1.4 }],
  ['boon-prismatic-harmony', '七曜调律', '施法运转', '七系伤害均提高 12%。', { elementDamageMult: allElements(1.12) }],
  ['boon-focus-surge', '凝神破限', '施法运转', '魔力回复速度提高 10%。命中敌人时回复 3 点魔力，每 0.6 秒至多触发一次。', { manaRegenScale: 1.1 }, 'focus-mana'],
  ['boon-blade-whet', '寒锋淬炼', '剑技协同', '剑击追加 5 点真实伤害，每 0.1 秒至多触发一次。', {}, 'sword-bonus'],
  ['boon-ember-hilt', '炽柄余焰', '剑技协同', '剑击追加 4 点火系伤害，并使敌人燃烧 1.5 秒，每 0.1 秒至多触发一次。', {}, 'sword-ember'],
  ['boon-parry-ward', '剑壁护心', '剑技协同', '护盾上限增加 12 点。剑击命中时回复 6 点护盾，每 1.2 秒至多触发一次。', { shieldCapBonus: 12 }, 'sword-shield'],
  ['boon-sword-echo', '剑气蓄势', '剑技协同', '剑气提升一级，最高二级。', { swordWaveDelta: 1 }],
  ['boon-finisher-mastery', '终结凌厉', '剑技协同', '习得剑技终结式，移动速度提高 6%。', { swordFinisherLevel: 1, moveSpeedScale: 1.06 }],
  ['boon-iron-vitality', '磐石体魄', '生存续航与协同', '生命上限增加 45 点，获得时回复 30 点生命。', { maxHpBonus: 45 }],
  ['boon-aegis-shell', '星壁护甲', '生存续航与协同', '护盾上限增加 32 点，进入下一层时获得 24 点护盾。', { shieldCapBonus: 32 }],
  ['boon-windrunner', '踏风疾步', '生存续航与协同', '移动速度提高 16%。', { moveSpeedScale: 1.16 }],
  ['boon-life-siphon', '渊脉汲生', '生存续航与协同', '击倒敌人时回复 8 点生命与 6 点魔力。', {}, 'kill-siphon'],
  ['boon-cleanse-dew', '净雾甘露', '生存续航与协同', '魔力回复速度提高 15%，蚀雾侵蚀每秒额外降低 12 点。', { manaRegenScale: 1.15 }],
  ['boon-companion-empower', '协同增幅', '生存续航与协同', '七系伤害均提高 10%，法术冷却缩短 6%。', { elementDamageMult: allElements(1.1), cooldownScale: .94 }],
  ['boon-longsword-cleave', '长锋斩风', '剑技协同', '制式长剑冲刺斩与满月挥砍范围扩大 20%，疾风剑气伤害提高 35%。', { swordMods: { longswordRangeMult: 1.2, longswordWaveDamageMult: 1.35 } }, null, { weaponTag: 'balanced' }],
  ['boon-longsword-pierce', '贯虹剑脉', '剑技协同', '制式长剑剑气额外穿透 1 名目标并提速 25%，剑气命中回复 2 点魔力。', { swordMods: { longswordWavePierce: 1, longswordWaveSpeedMult: 1.25, longswordWaveMana: 2 } }, null, { weaponTag: 'balanced' }],
  ['boon-longsword-flow', '流转回旋', '剑技协同', '制式长剑满月回旋斩命中敌军时，所有法术槽冷却额外缩短 0.5 秒。', { swordMods: { longswordMoonCooldown: .5 } }, null, { weaponTag: 'balanced' }],
  ['boon-greatsword-poise', '铁岳霸骨', '剑技协同', '灰林重剑霸体减伤额外提高 18%，铁山冲撞伤害提高 28%。', { swordMods: { greatswordPoiseReduction: .18, greatswordDashDamageMult: 1.28 } }, null, { weaponTag: 'greatsword' }],
  ['boon-greatsword-parry', '镜盾反震', '剑技协同', '灰林重剑偏转弹道回复 8 点护盾，并使下次剑击伤害提高 25%，持续 5 秒。', { swordMods: { greatswordParryShield: 8, greatswordParryDamageMult: 1.25 } }, null, { weaponTag: 'greatsword' }],
  ['boon-greatsword-shatter', '震地碎甲', '剑技协同', '灰林重剑对护甲伤害额外提高 35%，重击与裂地重砸延长失衡 0.35 秒。', { swordMods: { greatswordArmorDamageMult: 1.35, greatswordStagger: .35 } }, null, { weaponTag: 'greatsword' }],
  ['boon-rapier-crit', '锐影穿心', '剑技协同', '流光细剑弱点暴击倍率再提高 25%，连刺距离延长 15%。', { swordMods: { rapierWeakPointMult: 1.25, rapierRangeMult: 1.15 } }, null, { weaponTag: 'rapier' }],
  ['boon-rapier-star', '星芒连缀', '剑技协同', '流光细剑星爆半径扩大 25%、星爆伤害提高 35%。', { swordMods: { rapierStarRadiusMult: 1.25, rapierStarDamageMult: 1.35 } }, null, { weaponTag: 'rapier' }],
  ['boon-rapier-focus', '盈意循环', '剑技协同', '流光细剑满把控过载施法额外返还 15% 魔力，冲刺斩命中再回 3 点魔力。', { swordMods: { rapierFocusRefund: .15, rapierDashMana: 3 } }, null, { weaponTag: 'rapier' }],
  ['boon-abyss-overdrive', '深渊炽潮', '元素增伤', '七系元素伤害提高 22%，且每累计 2 层深渊增幅使法术范围再扩大 3%。', { elementDamageMult: allElements(1.22) }, null, { highTier: true }],
  ['boon-abyss-bastion', '千重壁垒', '生存续航与协同', '生命上限增加 80 点、护盾上限增加 45 点，进入下一层时额外获得 40 点护盾。', { maxHpBonus: 80, shieldCapBonus: 45 }, null, { highTier: true }],
  ['boon-abyss-conduit', '永动星核', '施法运转', '魔力上限增加 60 点、魔力回复速度提高 30%，法术冷却缩短 12%。', { maxManaBonus: 60, manaRegenScale: 1.3, cooldownScale: .88 }, null, { highTier: true }],
].map(([id, name, category, description, modifiers, effect, tags]) =>
  Object.freeze({ id, name, category, description, modifiers, ...(effect ? { effect } : {}), ...tags })));

export const ABYSS_MUTATIONS = Object.freeze([
  { id: 'mut-volatile-foes', name: '渊火沸血', description: '敌方生命提高 18%，攻击间隔缩短 10%。' },
  { id: 'mut-arcane-wards', name: '虚空重甲', description: '精锐和首领入场时获得 30 点护盾。' },
  { id: 'mut-dense-mist', name: '蚀骨紫瘴', description: '战斗房的每一层都会出现蚀雾。' },
  { id: 'mut-mana-surge', name: '紊乱地脉', description: '敌人攻击间隔缩短 15%，你的魔力回复速度提高 25%。' },
  { id: 'mut-gale-currents', name: '狂风逆流', description: '你的移速提高 10%，敌人追得更快。' },
  { id: 'mut-rich-spoils', name: '深渊富脉', description: '敌人伤害提高 15%，通层奖励增加 25%。' },
]);
export const ABYSS_DOMAIN_LAWS = Object.freeze([
  { id: 'law-frostfire', name: '霜火反律', description: '精锐的火系与冰系抗性提高 8%，最高 55%。' },
  { id: 'law-swift', name: '疾掠之律', description: '守军追击速度提高 4%，移速不突破深渊上限。' },
  { id: 'law-bulwark', name: '重盾壁律', description: '精锐和首领入场时额外获得 18 点护盾。' },
  { id: 'law-counterstar', name: '反制星律', description: '精锐和首领的模仿弹幕提速 10%。' },
  { id: 'law-turbulence', name: '紊流之律', description: '守军的攻击间隔缩短 4%。' },
  { id: 'law-aftershock', name: '破阵余波', description: '精锐和首领每次周期刷盾额外补充 12 点护盾。' },
]);
const mistLabel = ABYSS_MUTATIONS[2].name;
const boonById = new Map(ABYSS_BOONS.map(boon => [boon.id, boon]));
const mutationById = new Map(ABYSS_MUTATIONS.map(mutation => [mutation.id, mutation]));

export function abyssBoonCards(ids = []) {
  const counts = new Map();
  for (const id of ids ?? []) counts.set(id, (counts.get(id) ?? 0) + 1);
  return [...counts].filter(([id]) => boonById.has(id)).map(([id, stacks]) => {
    const { name, category, description } = boonById.get(id);
    return { id, name, category, description, ...(stacks > 1 ? { stacks } : {}) };
  });
}

const mutationGrowth = level => 1 + (level - 1) * .5;
const activeMutationGrowth = (ids, levels, id) => ids.includes(id) ? mutationGrowth(levels?.[id] ?? 1) : 0;
const volatileCooldown = growth => Math.max(.75, 1 - .1 * growth);
const manaSurgeCooldown = growth => Math.max(.7, 1 - .15 * growth);
const abyssRing = floor => Math.max(0, Math.floor((floor - 20) / 10));

function romanLevel(level) {
  let result = '';
  for (const [value, numeral] of [[1000,'M'],[900,'CM'],[500,'D'],[400,'CD'],[100,'C'],[90,'XC'],
    [50,'L'],[40,'XL'],[10,'X'],[9,'IX'],[5,'V'],[4,'IV'],[1,'I']]) {
    result += numeral.repeat(Math.floor(level / value));
    level %= value;
  }
  return result;
}

function mutationDescription(id, level) {
  const growth = mutationGrowth(level);
  const percent = fraction => +(fraction * 100).toFixed(2);
  switch (id) {
    case 'mut-volatile-foes': return `敌方生命提高 ${percent(.18 * growth)}%，攻击间隔缩短 ${percent(1 - volatileCooldown(growth))}%。`;
    case 'mut-arcane-wards': return `精锐和首领入场时获得 ${30 * growth} 点护盾。`;
    case 'mut-dense-mist': return `战斗房每层出现蚀雾，雾中自然净化降至 ${percent(1 / growth)}%。`;
    case 'mut-mana-surge': return `敌人攻击间隔缩短 ${percent(1 - manaSurgeCooldown(growth))}%，你的魔力回复速度提高 ${percent(.25 * growth)}%。`;
    case 'mut-gale-currents': return `你的基础移速提高 ${percent(.1 * growth)}%，敌人移速提高 ${percent(.08 * growth)}%，移速不突破深渊上限。`;
    case 'mut-rich-spoils': return `敌人伤害提高 ${percent(.15 * growth)}%，通层奖励增加 ${percent(.25 * growth)}%。`;
  }
}

export function abyssMutationCards(ids = [], { includeDescription = false, levels } = {}) {
  return (ids ?? []).map(id => mutationById.get(id)).filter(Boolean).map(({ id, name, description }) => {
    const level = levels?.[id] ?? 1;
    if (level > 1) name += ' ' + romanLevel(level);
    return includeDescription ? { id, name, description: level > 1 ? mutationDescription(id, level) : description } : { id, name };
  });
}
const boonState = w => (w.ext.abyss ??= { boons: [], cooldowns: {} });
/** 从展示与存档共用的增幅列表重建运行时计数。 */
export function restoreAbyssBoons(w) {
  const state = boonState(w);
  w.mission.chosenBoons ??= [...state.boons];
  state.boons = [...w.mission.chosenBoons];
  state.boonCounts = {};
  for (const id of state.boons) state.boonCounts[id] = (state.boonCounts[id] ?? 0) + 1;
  return state.boons;
}

/** 同步将新选或升阶的深渊增幅写入运行时列表与 O(1) 计数索引。 */
function appendAbyssBoon(w, id) {
  const state = boonState(w);
  state.boons ??= [];
  state.boons.push(id);
  state.boonCounts ??= {};
  state.boonCounts[id] = (state.boonCounts[id] ?? 0) + 1;
}

const countBoon = (w, id) => w.ext.abyss?.boonCounts?.[id] ?? 0;
const effectBoons = ABYSS_BOONS.filter(boon => boon.effect);
const roomCache = new WeakMap();
const restTemplates = ['spring-sanctuary', 'anvil-foundry'].map(id => RAID_ROOM_TEMPLATES.find(t => t.id === id));
const combatTemplates = RAID_ROOM_TEMPLATES.filter(t => !restTemplates.includes(t) && t.id !== 'twin-waves-arena');
const abyssSpecies = ['moss-burrower', 'root-warden', 'prism-eye', 'mycelia-broodmother', 'shadow-hound', 'echo-mimic'];

/** 无尽试炼四档难度平衡配置；standard 保持轻松成长，后三档按阶梯启动均衡重构。 */
export const ABYSS_DIFFICULTY_PROFILES = Object.freeze({
  standard: Object.freeze({
    id: 'standard',
    elementSoftStart: Infinity,
    elementSoftSpan: Infinity,
    areaSoftStart: 2.2,
    areaSoftSpan: .65,
    areaMax: Infinity,
    hpLin: 0,
    hpQuad: 0,
    hpExp: 0,
    dmgLateLin: 0,
    entryShieldPct: 0,
    refreshShieldPct: 0,
    breakThresholdPct: .16,
    usesScaledBreak: false,
    earlyEvolution: false,
  }),
  hazard: Object.freeze({
    id: 'hazard',
    elementSoftStart: 3.2,
    elementSoftSpan: 1.8,
    areaSoftStart: 1.95,
    areaSoftSpan: .45,
    areaMax: 2.65,
    hpLin: .03,
    hpQuad: .008,
    hpExp: .032,
    dmgLateLin: .008,
    entryShieldPct: .12,
    refreshShieldPct: .08,
    breakThresholdPct: .20,
    usesScaledBreak: true,
    earlyEvolution: false,
  }),
  cataclysm: Object.freeze({
    id: 'cataclysm',
    elementSoftStart: 2.5,
    elementSoftSpan: 1.2,
    areaSoftStart: 1.75,
    areaSoftSpan: .32,
    areaMax: 2.30,
    hpLin: .05,
    hpQuad: .015,
    hpExp: .052,
    dmgLateLin: .014,
    entryShieldPct: .18,
    refreshShieldPct: .12,
    breakThresholdPct: .24,
    usesScaledBreak: true,
    earlyEvolution: true,
  }),
  abyss: Object.freeze({
    id: 'abyss',
    elementSoftStart: 2.0,
    elementSoftSpan: .85,
    areaSoftStart: 1.55,
    areaSoftSpan: .24,
    areaMax: 1.95,
    hpLin: .07,
    hpQuad: .025,
    hpExp: .072,
    dmgLateLin: .02,
    entryShieldPct: .25,
    refreshShieldPct: .16,
    breakThresholdPct: .28,
    usesScaledBreak: true,
    earlyEvolution: true,
  }),
});

const difficultyProfile = difficulty =>
  ABYSS_DIFFICULTY_PROFILES[typeof difficulty === 'string' ? difficulty : difficulty?.id] ?? ABYSS_DIFFICULTY_PROFILES.standard;

/** 合并局内增幅，基础档案与圣物数据仍可供其他世界复用。 */
export function mergeAbyssBoons(boonIds = [], baseModifiers = {}, activeMutations = [], levels, difficulty = 'standard') {
  const prof = difficultyProfile(difficulty);
  const merged = { ...baseModifiers, elementDamageMult: { ...baseModifiers.elementDamageMult } };
  const elemLogs = {};
  for (const [element, mult] of Object.entries(merged.elementDamageMult)) {
    if (Number.isFinite(mult) && mult > 0) elemLogs[element] = Math.log(mult);
  }
  let swordMods, overdrive = 0, areaLog = Math.log(Math.max(1e-9, merged.areaScale ?? 1));
  for (const id of boonIds) {
    const mods = boonById.get(id)?.modifiers;
    if (!mods) continue;
    for (const key of ['moveSpeedScale', 'cooldownScale', 'manaRegenScale', 'areaScale'])
      if (mods[key]) merged[key] = (merged[key] ?? 1) * mods[key];
    for (const key of ['maxHpBonus', 'maxManaBonus', 'shieldCapBonus'])
      if (mods[key]) merged[key] = (merged[key] ?? 0) + mods[key];
    for (const [element, factor] of Object.entries(mods.elementDamageMult ?? {})) {
      const prev = merged.elementDamageMult[element] ?? 1;
      merged.elementDamageMult[element] = prev * factor;
      if (Number.isFinite(factor) && factor > 0)
        elemLogs[element] = (elemLogs[element] ?? Math.log(Math.max(1e-9, prev))) + Math.log(factor);
    }
    if (mods.areaScale) areaLog += Math.log(mods.areaScale);
    if (id === 'boon-abyss-overdrive') overdrive++;
    if (mods.swordWaveDelta) {
      if (merged.swordWaveLevel >= 2) {
        swordMods ??= {};
        swordMods.waveDamageMult = (swordMods.waveDamageMult ?? 1) * 1.22;
      }
      merged.swordWaveLevel = Math.min(2, (merged.swordWaveLevel ?? 0) + mods.swordWaveDelta);
    }
    if (mods.swordFinisherLevel) {
      if (merged.swordFinisherLevel >= 1) {
        swordMods ??= {};
        swordMods.finisherDamageMult = (swordMods.finisherDamageMult ?? 1) * 1.25;
      }
      merged.swordFinisherLevel = 1;
    }
    for (const [key, value] of Object.entries(mods.swordMods ?? {})) {
      swordMods ??= {};
      swordMods[key] = key.endsWith('Mult') ? (swordMods[key] ?? 1) * value : (swordMods[key] ?? 0) + value;
    }
  }
  const manaGrowth = activeMutationGrowth(activeMutations, levels, 'mut-mana-surge');
  const galeGrowth = activeMutationGrowth(activeMutations, levels, 'mut-gale-currents');
  if (manaGrowth) merged.manaRegenScale = (merged.manaRegenScale ?? 1) * (1 + .25 * manaGrowth);
  if (galeGrowth) merged.moveSpeedScale = (merged.moveSpeedScale ?? 1) * (1 + .1 * galeGrowth);
  const rawMove = merged.moveSpeedScale, rawCd = merged.cooldownScale;
  if (rawMove > 1.55) merged.moveSpeedScale = 1.55 + .55 * (1 - Math.exp(-(rawMove - 1.55) / .55));
  if (rawCd < .45) merged.cooldownScale = Math.max(.25, .25 + .20 * (rawCd / .45));
  if (overdrive) {
    const factor = 1 + .03 * Math.floor(boonIds.length / 2);
    merged.areaScale = (merged.areaScale ?? 1) * factor ** overdrive;
    areaLog += overdrive * Math.log(factor);
  }
  const rawArea = merged.areaScale;
  if (prof.id === 'standard') {
    if (rawArea > 2.2) merged.areaScale = 2.2 + .65 * (Number.isFinite(rawArea) ? Math.log1p(rawArea - 2.2) : areaLog);
  } else if (rawArea > prof.areaSoftStart || !Number.isFinite(rawArea)) {
    const soft = Number.isFinite(rawArea)
      ? prof.areaSoftStart + prof.areaSoftSpan * Math.log1p((rawArea - prof.areaSoftStart) / prof.areaSoftSpan)
      : prof.areaSoftStart + prof.areaSoftSpan * Math.max(0, areaLog - Math.log(prof.areaSoftSpan));
    merged.areaScale = prof.areaMax < Infinity ? Math.min(prof.areaMax, soft) : soft;
  }
  if (prof.elementSoftStart < Infinity) {
    for (const [element, raw] of Object.entries(merged.elementDamageMult)) {
      if (!(raw > prof.elementSoftStart) && Number.isFinite(raw)) continue;
      const logVal = elemLogs[element] ?? (Number.isFinite(raw) ? Math.log(Math.max(1e-9, raw)) : 0);
      merged.elementDamageMult[element] = Number.isFinite(raw)
        ? prof.elementSoftStart + prof.elementSoftSpan * Math.log1p((raw - prof.elementSoftStart) / prof.elementSoftSpan)
        : prof.elementSoftStart + prof.elementSoftSpan * Math.max(0, logVal - Math.log(prof.elementSoftSpan));
    }
  }
  if (swordMods) {
    // 弹速决定扫掠碰撞的子步数，重复选取增幅也须维持有限开销。
    if (swordMods.longswordWaveSpeedMult) swordMods.longswordWaveSpeedMult = Math.min(4, swordMods.longswordWaveSpeedMult);
    merged.swordMods = swordMods;
  }
  return merged;
}

export function abyssCombatTuning(baseDifficulty, floor, activeMutations = [], levels, domainLaws = []) {
  const base = typeof baseDifficulty === 'string' ? DIFFICULTIES[baseDifficulty] : baseDifficulty;
  const tuning = base ?? DIFFICULTIES.standard;
  const prof = difficultyProfile(tuning.id);
  const depth = floor - 1, growth = Math.log1p(depth / 5);
  const earlyDepth = Math.min(14, depth), lateGrowth = Math.log1p(Math.max(0, depth - 14) / 5);
  const ring = abyssRing(floor);
  const volatile = activeMutationGrowth(activeMutations, levels, 'mut-volatile-foes');
  const rich = activeMutationGrowth(activeMutations, levels, 'mut-rich-spoils');
  const gale = activeMutationGrowth(activeMutations, levels, 'mut-gale-currents');
  const mana = activeMutationGrowth(activeMutations, levels, 'mut-mana-surge');
  const hpDeepFactor = prof.id === 'standard' ? 1 : (
    (1 + prof.hpLin * depth + prof.hpQuad * Math.pow(Math.max(0, depth - 5), 1.35)) *
    Math.pow(1 + prof.hpExp, Math.min(200, Math.max(0, depth - 9))) *
    (1 + .25 * Math.max(0, depth - 209))
  );
  const dmgLateFactor = prof.id === 'standard' ? 1 : (1 + prof.dmgLateLin * Math.min(80, depth) + .002 * Math.max(0, depth - 80));
  return {
    ...tuning, id: 'abyss-' + tuning.id + '-' + floor,
    hpMult: tuning.hpMult * (1 + .45 * growth + .025 * earlyDepth + .11 * lateGrowth + .08 * ring) * (1 + .18 * volatile) * hpDeepFactor,
    dmgMult: tuning.dmgMult * (1 + .28 * growth + .012 * earlyDepth + .05 * lateGrowth + .18 * ring / (ring + 4)) * (1 + .15 * rich) * dmgLateFactor,
    speedMult: Math.min(1.45, tuning.speedMult * (1 + .13 * growth) * (1 + .08 * gale) * (domainLaws.includes('law-swift') ? 1.04 : 1)),
    cooldownMult: tuning.cooldownMult / (1 + .16 * growth) * volatileCooldown(volatile) * manaSurgeCooldown(mana) *
      (domainLaws.includes('law-turbulence') ? .96 : 1),
    affixBonusChance: Math.min(1, tuning.affixBonusChance + .22 * growth),
    ...(floor >= 10 ? { extraMinAffix: 2 } : {}),
    baseSpeedMult: 1, baseCooldownMult: .84,
  };
}

function templateOptions(seed, floor) {
  const boss = floor % 5 === 0, rest = !boss && floor % 3 === 0;
  if (boss) {
    const index = floor % 10 === 0 ? 3 : Math.floor(floor / 10) % ABYSS_BOSS_TEMPLATES.length;
    return Array(2).fill(ABYSS_BOSS_TEMPLATES[index]);
  }
  if (rest) return Array(2).fill(restTemplates[(floor / 3 - Math.floor(floor / 15) - 1) % restTemplates.length]);
  const start = Math.floor(hash(seedNumber(seed), floor, 0, 9) * combatTemplates.length);
  return [combatTemplates[start], combatTemplates[(start + 1) % combatTemplates.length]];
}

function optionsFor(seed, floor, difficulty, activeMutations, levels, endgame) {
  return templateOptions(seed, floor).map((template, index) => {
    const rewardType = endgame ? (index === 0 ? 'boon-upgrade' : 'abyss-temper') : (index === 0 ? 'research' : 'salvage');
    const currency = index === 0 ? 'rp' : 'salvage';
    const baseReward = index === 0 ? 10 : endgame ? 30 : 18;
    const reward = scaleReward({ [currency]: baseReward * rewardFactor(floor - 1, activeMutations, levels) }, difficulty);
    const bonusSummary = endgame
      ? (index === 0 ? '增幅升阶 · 强化一项已有增幅' : `深渊淬炼 · 残骸 +${reward.salvage} · 回复与淬剑`)
      : (index === 0 ? '研究点 +' : '残骸 +') + reward[currency];
    const assembled = floor % 3 !== 0 && floor % 5 !== 0 && template.id !== 'wager-altar';
    const assembly = assembled ? abyssAssembly(seed,floor,template.id) : null;
    const mod = assembly && ABYSS_COMBAT_MODULES.find(m => m.id === assembly.moduleId);
    const formation = assembly?.formationId && ABYSS_ELITE_FORMATIONS.find(f => f.id === assembly.formationId);
    const name = mod?.name ?? template.name;
    const isBoss = floor % 5 === 0, isRest = !isBoss && floor % 3 === 0, isWager = template.id === 'wager-altar';
    const scoutHint = abyssScoutHint({ assembly, boss: isBoss, rest: isRest, wager: isWager,
      bossName: template.name, formationName: formation?.name ?? '' });
    return {
      floor, templateId: template.id, name: template.name, width: template.width, depth: template.depth,
      encounterType: template.encounterType, goal: template.goal, theme: template.theme,
      ...(assembly ? {assembly,name,theme:assembly.theme,goal:'击败守军，开启北侧裂隙门。',
        width:mod.bounds[assembly.rotation % 180 ? 3 : 2],depth:mod.bounds[assembly.rotation % 180 ? 2 : 3],
        encounterType: formation ? '深渊守军 · ' + formation.name : '深渊守军' } : {}),
      label: '【第 ' + floor + ' 层 · ' + name + '】',
      scoutHint,
      bonusSummary,
      rewardType,
    };
  });
}

function buildAbyssRoomSpec(seed, floor, difficulty, mutations, { option, levels, endgame } = {}) {
  const boss = floor % 5 === 0, rest = !boss && floor % 3 === 0;
  option ??= optionsFor(seed, floor, difficulty, mutations, levels, endgame)[0];
  if (floor % 10 === 0 && option.templateId !== ABYSS_OVERLORD_TEMPLATE.id)
    option = optionsFor(seed, floor, difficulty, mutations, levels, endgame)[['salvage', 'abyss-temper'].includes(option.rewardType) ? 1 : 0];
  return {
    ...option, layoutId: 'abyss-floor-' + floor + '-' + option.templateId,
    floor, boss, ...(boss ? { bossFloor: floor } : {}), rest, cleared: false,
    eventKind: option.templateId === 'wager-altar' ? 'wager' : null,
    rewardMultiplier: floor % 10 === 0 ? 2 : 1,
    nextOptions: optionsFor(seed, floor + 1, difficulty, mutations, levels, endgame),
  };
}

export function createAbyssMission(seed, difficulty = 'standard', { adaptive = false, endgame = false } = {}) {
  const room = buildAbyssRoomSpec(seed, 1, difficulty, [], { endgame });
  const mission = {
    ...missionState('ABYSS', seed), abyss: true, endgame: Boolean(endgame), difficulty, floor: 1, clearedFloors: 0,
    activeMutations: [], activeMutationCards: [], mutationLevels: {}, pendingBoonChoice: null, pendingBoonCards: [],
    chosenBoons: [], unlockedHighTierBoons: 0, rooms: [room], goal: MISSIONS.ABYSS.goal, abyssEvolution: initialEvolution(adaptive === true),
    pendingEvent: null, resolvedEvents: [],
  };
  ensurePendingEvent(mission, room);
  return mission;
}

function composeReachableRoom(spec) {
  const structure = composeAbyssRoom(spec, 0);
  validateStructureReachability({
    ...structure, anchors: structure.anchors.map(a => ({ ...a, kind: 'beacon' })),
  });
  if (!structure.walls.some(w => w.id.startsWith(structure.id + ':variant-cover-'))) return structure;

  // 表面连通图不会区分同一平面上被墙隔开的区域，叠加掩体后补查地面通路。
  const [, , width, depth] = structure.bounds;
  const columns = width * 2 + 1;
  const cell = ({ x, y }) => Math.round(y * 2) * columns + Math.round(x * 2);
  const space = { structures: [structure], arenaBounds: structure.bounds };
  const start = cell(structure.spawn);
  const reached = new Set([start]), pending = [start];
  for (let i = 0; i < pending.length; i++) {
    const x = pending[i] % columns / 2, y = Math.floor(pending[i] / columns) / 2;
    for (const [nextX, nextY] of [[x-.5,y],[x+.5,y],[x,y-.5],[x,y+.5]]) {
      const p = { x: nextX, y: nextY, z: 0 }, key = cell(p);
      if (reached.has(key) || nextX <= 0 || nextY <= 0 || nextX >= width || nextY >= depth ||
          structure.terrainHoles.some(h => inside(p, h)) || bodyBlocked(space, p)) continue;
      reached.add(key);
      pending.push(key);
    }
  }
  const stairEnds = structure.links.filter(l => l.kind === 'stair').flatMap(l => [l.start,l.end]);
  if ([...structure.anchors, ...stairEnds].some(p => p.z === 0 && !reached.has(cell(p))))
    throw new Error('叠加掩体后地面通路不可达');
  return structure;
}

/** 每局只缓存当前房，所有房复用同一座标原点。 */
export function abyssStructure(mission) {
  const room = mission.rooms[0];
  if (roomCache.has(room)) return roomCache.get(room);
  const spec = { ...room, rewardPreview: room.nextOptions };
  let structure;
  if (room.assembly && !room.rest && !room.boss && room.eventKind !== 'wager') {
    try {
      structure = composeReachableRoom(spec);
    } catch {
      if (room.assembly.coverVariant && room.assembly.coverVariant !== 'none') {
        try {
          structure = composeReachableRoom({ ...spec, assembly: { ...room.assembly, coverVariant: 'none' } });
        } catch {
          // 基础骨架也无法使用时，沿用旧存档的模板恢复路径。
        }
      }
    }
  }
  const composed = Boolean(structure);
  if (!composed) {
    const template = room.assembly && !room.rest && !room.boss && room.eventKind !== 'wager'
      ? combatTemplates.find(t => t.id === room.templateId) : null;
    structure = buildRoomFromTemplate({ ...spec, ...template }, 0);
  }
  const id = suffix => structure.id + ':' + suffix;
  const anchor = (suffix, kind, name, x, y, extra) =>
    structure.anchors.push({ id: id(suffix), kind, name, ...point(x, y, 0, id('floor')), ...extra });
  structure.anchors = structure.anchors.filter(e => !e.raidCore);
  if (!composed && room.floor >= 2 && !room.rest && !room.boss && room.eventKind !== 'wager') {
    const guards = structure.anchors.filter(e => e.team === 'enemy' && !e.ward && ['rusher','ranger','elite'].includes(e.kind));
    const offset = Math.floor(hash(seedNumber(mission.seed), room.floor, 0, 115) * abyssSpecies.length);
    for (const [i, guard] of guards.slice(0, 2).entries()) {
      const archetype = abyssSpecies[(offset + i) % abyssSpecies.length];
      const {kind, name, hp} = MONSTER_CATALOG[archetype];
      Object.assign(guard, {kind, name, hp, maxHp: hp, archetype, elite: kind === 'elite'});
    }
  }
  if ((room.rest || room.boss && room.floor % 3 === 0) && !structure.anchors.some(e => e.raidSpring))
    anchor('spring', 'gale-rift', '微光清泉', 4, room.depth - 5, { raidSpring: true, radius: 2.8, active: false });
  if (room.rest && !structure.anchors.some(e => e.raidAnvil))
    anchor('anvil', 'beacon', '野战锻台', room.width - 5, room.depth - 5, { poiKind: 'field-anvil', raidAnvil: true, active: false });
  if (room.rest && !structure.anchors.some(e => e.challengeChest))
    anchor('stash', 'crate', '噬法挑战箱', room.width - 5, 4, { challengeChest: true, ward: 'magic', hp: 28, maxHp: 28 });
  if (!room.rest && mission.activeMutations.includes('mut-dense-mist')) {
    if (composed) structure.mistZones = [];
    for (const z of new Set(structure.surfaces.map(surface => surface.z)))
      structure.mistZones.push({ id: id('mist-' + z), label: mistLabel, rect: structure.bounds, z, corrosive: true });
  }
  roomCache.set(room, structure);
  return structure;
}

export function abyssChunk(mission, cx, cy, library, time) {
  const s = abyssStructure(mission), key = chunkKey(cx, cy), [x1, y1, x2, y2] = s.bounds;
  const overlaps = x1 < (cx + 1) * CHUNK_SIZE && x2 > cx * CHUNK_SIZE && y1 < (cy + 1) * CHUNK_SIZE && y2 > cy * CHUNK_SIZE;
  const entities = overlaps ? s.anchors.filter(a => {
    const tile = chunkAt(a.x, a.y);
    return tile.cx === cx && tile.cy === cy;
  }).map(a => ({ ...structuredClone(a), ownerChunk: key })) : [];
  for (const e of entities) {
    if (e.portal) e.active = mission.rooms[0].cleared;
    if (e.kind === 'defector') equipDefector(mission, e, library);
    if (e.elite || e.boss || e.kind === 'elite') applyEntryShield(mission, e);
    if (e.team === 'enemy') e.cooldown += time;
  }
  return { key, cx, cy, entities, structures: overlaps ? [s] : [], revision: 0 };
}

function scaledEntityMaxHp(w, e) {
  const mult = w?.combatTuning?.hpMult ?? 1;
  if (w?.combatTuning && e.tunedDifficulty !== w.combatTuning.id) {
    return Math.round((e.baseMaxHp ?? MONSTER_CATALOG[e.archetype]?.hp ?? e.maxHp ?? 0) * mult);
  }
  return e.maxHp || e.baseMaxHp || 0;
}

function entryShieldBase(m) {
  const growth = activeMutationGrowth(m.activeMutations, m.mutationLevels, 'mut-arcane-wards');
  return 30 * growth + (m.domainLaws?.includes('law-bulwark') ? 18 : 0);
}

function applyEntryShield(m, e) {
  const shield = entryShieldBase(m);
  if (shield) {
    e.shield = shield;
    e.shieldUntil = Number.MAX_SAFE_INTEGER;
  }
}

/** 后三档按缩放后的最大生命补齐入场百分比护盾，并用标志位防读档重复叠加。 */
function ensureScaledEntryShield(w, e) {
  const m = w?.mission;
  if (!m?.abyss || e.hp <= 0 || !(e.elite || e.boss || e.kind === 'elite')) return;
  const prof = difficultyProfile(m.difficulty);
  if (!(prof.entryShieldPct > 0) || e.abyssEntryShieldApplied) return;
  e.abyssEntryShieldApplied = true;
  const shield = entryShieldBase(m) + Math.round(scaledEntityMaxHp(w, e) * prof.entryShieldPct);
  if (shield > 0) {
    e.shield = Math.max(e.shield || 0, shield);
    e.shieldUntil = Number.MAX_SAFE_INTEGER;
  }
}

/** 悬赏精锐沿用本层敌人的入口护盾和演化属性。 */
export function prepareAbyssEventEnemy(w, enemy) {
  applyEntryShield(w.mission, enemy);
  ensureScaledEntryShield(w, enemy);
  armEnemy(w, enemy);
}

function restore(p, hp, mana) {
  if (p.hp <= 0) return;
  p.hp = Math.min(p.maxHp, p.hp + hp);
  p.mana = Math.min(p.maxMana, p.mana + mana);
}

export function grantShield(p, amount) {
  p.shield = Math.min(40 + (p.bonuses?.shieldCapBonus ?? 0), (p.shield ?? 0) + amount);
  p.shieldUntil = Number.MAX_SAFE_INTEGER;
}

function ready(w, effect, cooldown) {
  const { cooldowns } = boonState(w);
  if (cooldowns[effect] > w.time) return false;
  cooldowns[effect] = w.time + cooldown;
  return true;
}

/** 用权威伤害结算保留击倒与掉落，并绕过护盾及易伤倍率。 */
function dealTrueDamage(w, e, amount = 5) {
  const { shield, wardShield, shadowUntil, shieldBrokenUntil, staggerUntil, phase, phaseTwoTriggered } = e;
  const interruptions = e.bossState?.interruptedCount;
  Object.assign(e, { shield: 0, wardShield: 0, shadowUntil: 0, shieldBrokenUntil: 0, staggerUntil: 0 });
  try {
    damage(w, e, gravityVulnerable(w, e) ? amount / 1.2 : amount, {
      team: 'hero', kind: 'abyss-sword-bonus', evolutionBonus: true,
    });
  } finally {
    // 真伤临时绕盾，保留本次伤害触发的破招清盾或转阶段新盾。
    let restoredShield = shield;
    if (e.bossState && e.bossState.interruptedCount > (interruptions ?? 0)) restoredShield = 0;
    else if (e.phaseTwoTriggered && (!phaseTwoTriggered || e.phase > phase)) restoredShield = Math.max(shield ?? 0, e.shield);
    Object.assign(e, { shield: restoredShield,
      wardShield: e.wardShield || wardShield, shadowUntil, shieldBrokenUntil, staggerUntil: e.staggerUntil || staggerUntil });
  }
}

export const ABYSS_SYSTEM_ID = 'abyss-spiral';

const elementNames = { fire:'火',wind:'风',lightning:'雷',ice:'冰',plant:'植物',space:'空间',shadow:'暗影' };
const debuffNames = { burn:'燃烧',chill:'寒冷',freeze:'冻结',root:'定身',stun:'眩晕',shadow:'蚀痕' };
const elementOrgans = { fire:'crystal-spines',lightning:'crystal-spines',space:'crystal-spines',ice:'bone-shield',
  plant:'venom-sac',wind:'shadow-wings',shadow:'shadow-wings' };

const damageCountKeys = ['totalDamage', 'meleeDamage', 'rangedDamage'];
const emptyEvolutionStats = () => ({byElement:allElements(0),totalDamage:0,meleeDamage:0,rangedDamage:0,
  debuffs:Object.fromEntries(Object.keys(debuffNames).map(key => [key,0])),spellCounts:{}});

function initialEvolution(enabled) {
  return { enabled, floor:1,tier:0,ring:0,stats:emptyEvolutionStats(),floorHistory:[],
    profile:{dominantElement:null,counterElement:null,resistances:{},controlReduction:0,dominantDebuff:null,
      tacticalCounter:null,mimickedSpell:null,organs:[],ring:0,briefing:'',counterHint:''} };
}

function dominant(counts) {
  let best = null;
  for (const [key,n] of Object.entries(counts)) if (n > (counts[best] ?? 0)) best = key;
  return best;
}

function archiveEvolutionFloor(evo, floor) {
  if (!evo?.enabled) return;
  const stats = evo.stats, base = evo.floorStartStats ?? (floor === 1 ? emptyEvolutionStats() : stats);
  const delta = (counts, start) => Object.fromEntries(Object.entries(counts).map(([key, value]) => [key, value - (start[key] ?? 0)]));
  const spellCounts = Object.fromEntries(Object.entries(stats.spellCounts).flatMap(([id, spell]) => {
    const count = spell.count - (Object.hasOwn(base.spellCounts,id) ? base.spellCounts[id].count : 0);
    const damage = spell.damage - (Object.hasOwn(base.spellCounts,id) ? base.spellCounts[id].damage : 0);
    return count || damage ? [[id, { ...spell, count, damage }]] : [];
  }));
  const entry = { floor, byElement:delta(stats.byElement,base.byElement), debuffs:delta(stats.debuffs,base.debuffs),
    ...Object.fromEntries(damageCountKeys.map(key => [key, stats[key] - base[key]])), spellCounts };
  evo.floorHistory = [...(evo.floorHistory ?? []), entry].slice(-10);
  evo.floorStartStats = structuredClone(stats);
}

function sumEvolutionFloors(history) {
  const stats = emptyEvolutionStats();
  for (const row of history) {
    for (const field of ['byElement','debuffs'])
      for (const [key, value] of Object.entries(row[field])) stats[field][key] += value;
    for (const key of damageCountKeys) stats[key] += row[key];
    for (const [id, spell] of Object.entries(row.spellCounts)) {
      if (!Object.hasOwn(stats.spellCounts,id))
        Object.defineProperty(stats.spellCounts,id,{ value:{ ...spell, count:0, damage:0 }, enumerable:true });
      stats.spellCounts[id].count += spell.count;
      stats.spellCounts[id].damage += spell.damage;
    }
  }
  return stats;
}

export function syncAbyssDomainLaws(m) {
  const ring = abyssRing(m.floor);
  if (!ring) return;
  const seed = seedNumber(m.seed);
  const seedOffset = Math.floor(hash(seed, 1, 0, 73) * ABYSS_DOMAIN_LAWS.length);
  const start = (seedOffset + ring - 1) % ABYSS_DOMAIN_LAWS.length;
  const offset = 2 + Math.floor(hash(seed, ring, 1, 73) * (ABYSS_DOMAIN_LAWS.length - 3));
  m.domainLawCards = [ABYSS_DOMAIN_LAWS[start], ABYSS_DOMAIN_LAWS[(start + offset) % ABYSS_DOMAIN_LAWS.length]];
  m.domainLaws = m.domainLawCards.map(law => law.id);
}

// 锁定整层敌人适应画像，确保从 SQLite 读档恢复后仍保持一致。
function refreshEvolution(w) {
  const { floor, abyssEvolution: evo, difficulty } = w.mission;
  if (!evo?.enabled || evo.floor === floor && (floor < 10 || evo.ring != null)) return;
  const prof = difficultyProfile(difficulty);
  evo.floor = floor;
  const ring = evo.ring = abyssRing(floor);
  let tier;
  if (prof.id === 'abyss') tier = floor >= 20 ? 5 + ring : floor >= 6 ? 4 : floor >= 4 ? 3 : floor >= 2 ? 2 : 0;
  else if (prof.id === 'cataclysm') tier = floor >= 20 ? 5 + ring : floor >= 8 ? 4 : floor >= 5 ? 3 : floor >= 3 ? 2 : floor >= 2 ? 1 : 0;
  else tier = floor >= 20 ? 5 + ring : floor >= 10 ? 4 : floor >= 7 ? 3 : floor >= 5 ? 2 : floor >= 3 ? 1 : 0;
  evo.tier = tier;
  const p = evo.profile, history = evo.floorHistory ?? [];
  const stats = ring ? sumEvolutionFloors(history) : evo.stats;
  p.ring = ring;
  if (!tier) return;
  let element = dominant(stats.byElement);
  const nextElement = except => dominant(Object.fromEntries(Object.entries(stats.byElement).filter(([key]) => key !== except)));
  const canRotate = ring && element && history.length >= 3 && element === dominant(sumEvolutionFloors(history.slice(-3)).byElement)
    && hash(seedNumber(w.seed ?? w.mission.seed), floor, 73) < .3;
  const rotated = canRotate && nextElement(element);
  if (rotated) element = rotated;
  p.dominantElement = element;
  p.counterElement = element && counterElementFor(element);
  const resistScale = prof.earlyEvolution ? [0, .48, .52, .55] : [0, .45, .50, .55];
  const resist = resistScale[Math.min(tier, 3)];
  p.resistances = element ? {[element]:resist} : {};
  if (tier >= 4) {
    p.secondaryElement = nextElement(element);
    p.secondaryCounterElement = p.secondaryElement && counterElementFor(p.secondaryElement);
    if (p.secondaryElement) p.resistances[p.secondaryElement] = tier >= 6 ? .35 : tier >= 5 ? .30 : .25;
  }
  p.dominantDebuff = dominant(stats.debuffs);
  p.controlReduction = p.dominantDebuff ? [0,.4,.5,.6][Math.min(tier,3)] : 0;
  p.tacticalCounter = tier >= 2 && stats.totalDamage > 0
    ? stats.meleeDamage >= stats.rangedDamage ? 'thorns' : 'deflect-blink' : null;
  if (canRotate && !rotated && p.tacticalCounter)
    p.tacticalCounter = p.tacticalCounter === 'thorns' ? 'deflect-blink' : 'thorns';
  const top = tier >= 3 && Object.values(stats.spellCounts).reduce((best,s) =>
    !best || s.count > best.count || s.count === best.count && s.damage > best.damage ? s : best,null);
  p.mimickedSpell = top ? {id:top.id,skillId:top.id,name:top.name,element:top.element,isCustom:top.isCustom} : null;
  const tactic = p.tacticalCounter === 'thorns' ? 'bone-shield' : p.tacticalCounter && 'shadow-wings';
  const organs = [top && 'arcane-halo',tactic,elementOrgans[element],p.controlReduction && 'venom-sac'];
  p.organs = [...new Set(organs.filter(Boolean))].slice(0,tier >= 5 ? 3 : 2).map(id => 'organ-'+id);
  const report = [element && `${elementNames[element]}系抗性 ${Math.round(resist*100)}%${evo.tier >= 2 ? `（普通守军 ${prof.id === 'abyss' ? 40 : 35}%）` : ''}`,
    p.secondaryElement && `${elementNames[p.secondaryElement]}系抗性 ${Math.round(p.resistances[p.secondaryElement]*100)}%`,
    p.dominantDebuff && `${debuffNames[p.dominantDebuff]}等控制对首领与精锐缩短 ${Math.round(p.controlReduction*100)}%`,
    tactic && (p.tacticalCounter === 'thorns' ? '精锐长出反震棘甲' : '精锐受远击时展开偏转盾'),
    top && `精锐能模仿「${top.name}」`, ...(w.mission.domainLawCards ?? []).map(law => law.name)].filter(Boolean);
  p.briefing = `第 ${floor} 层 · ${ring ? `Tier ${tier} · 环 ${ring} · ` : ''}${report.join('，') || '守军尚未形成适应'}。`;
  const counters = [...new Set([p.counterElement,p.secondaryCounterElement].filter(Boolean))].map(key => elementNames[key] + '系');
  p.counterHint = element ? `用${counters.join('或')}命中或触发异系共鸣，可击破抗性并使敌人失衡 3 秒。`
    : '交替使用近战与远程攻击。';
  note(w,p.briefing+' '+p.counterHint,'combat');
}

function armEnemy(w,e) {
  ensureScaledEntryShield(w, e);
  const evo = w.mission.abyssEvolution;
  if (!evo?.enabled || !evo.tier || e.hp <= 0 ||
    e.abyssArmedFloor === evo.floor && (evo.tier < 4 || e.abyssArmedTier === evo.tier)) return;
  const p = evo.profile;
  const prof = difficultyProfile(w.mission?.difficulty);
  e.abyssArmedFloor = evo.floor;
  if (evo.tier >= 4) e.abyssArmedTier = evo.tier;
  e.abyssResistances = {...p.resistances};
  e.abyssCounterElement = p.counterElement;
  if (p.secondaryCounterElement) e.abyssSecondaryCounterElement = p.secondaryCounterElement;
  e.abyssControlReduction = p.controlReduction;
  const breakHp = prof.usesScaledBreak ? scaledEntityMaxHp(w, e) : (e.baseMaxHp || e.maxHp);
  e.abyssBreakThreshold = Math.max(18, Math.round(breakHp * prof.breakThresholdPct));
  if (p.dominantElement) e.adaptations = [...new Set([...(e.adaptations ?? []),'adapt-'+p.dominantElement])];
  const elite = e.elite || e.boss || e.kind === 'elite' || e.archetype === 'echo-mimic';
  if (elite && w.mission.domainLaws?.includes('law-frostfire'))
    for (const element of ['fire','ice']) e.abyssResistances[element] = Math.min(.55, (e.abyssResistances[element] ?? 0) + .08);
  const refreshTier = prof.id === 'abyss' ? 3 : prof.id === 'cataclysm' ? 4 : 5;
  if (elite && evo.tier >= refreshTier) e.abyssShieldRefreshAt ??= w.time + 9;
  if (elite || e.archetype === 'shieldbearer') e.abyssTacticalCounter = p.tacticalCounter;
  else if (evo.tier >= 2) {
    if (p.dominantElement) e.abyssResistances[p.dominantElement] = prof.id === 'abyss' ? .40 : .35;
    e.abyssControlReduction = 0;
  }
  if (elite && p.mimickedSpell) {
    e.mimickedSpell = {...p.mimickedSpell};
    e.abyssMimicAt = w.time+5.5;
  }
  e.abyssOrgans = elite ? [...p.organs] : p.dominantElement ? ['organ-'+elementOrgans[p.dominantElement]] : p.organs.slice(-1);
}

function heroSource(source) {
  return source.team !== 'enemy' && source.team !== 'environment' && (!source.casterKind || source.casterKind === 'hero');
}

function recordSpell(w,id,castId,amount=0) {
  if (!id) return;
  const stats = w.mission.abyssEvolution.stats;
  let rec = Object.hasOwn(stats.spellCounts,id) && stats.spellCounts[id];
  if (!rec) {
    const skill = w.skills.find(s => s.id === id) ?? w.player.borrowed?.skill;
    if (skill?.id !== id) return;
    rec = {id,name:skill.name,element:resolveSkillElement(skill),
      isCustom:skill.isCustom ?? Boolean(skill.generationId || !id.startsWith('seed-') && skill !== w.player.borrowed?.skill),
      eligible:inspectNemesisSpell(skill,{readyOnly:true})?.eligible ?? null,count:0,damage:0};
    Object.defineProperty(stats.spellCounts,id,{value:rec,writable:true,enumerable:true,configurable:true});
  }
  rec.damage += amount;
  if (!castId && amount===0) return rec;
  // 早期投射物或周期伤害可能在同法术下一轮施放后才命中，按施法序号去重。
  if (castId) {
    const serial = Number(String(castId).replace(/^a/, ''));
    if (Number.isSafeInteger(serial) && serial <= (rec.lastCastSerial ?? -1)) return rec;
    if (castId === rec.lastCastId) return rec;
    if (Number.isSafeInteger(serial)) rec.lastCastSerial = serial;
    rec.lastCastId = castId;
  }
  rec.count++;
  return rec;
}

function observeCast(w,active) {
  const rec=recordSpell(w,active.skillId,active.id);
  if (rec) rec.lastCastTime=Math.max(rec.lastCastTime??-1,active.start);
}

function observeDebuff(w,e,key,player) {
  const until = e[key+'Until'];
  if (!(until > w.time) || e.abyssSeenDebuffs?.[key] === until) return;
  (e.abyssSeenDebuffs ??= {})[key] = until;
  if (player) w.mission.abyssEvolution.stats.debuffs[key]++;
}

function adaptiveHit(w,e,amount,source) {
  if (source.evolutionBonus || !w.enemies.includes(e) || !(amount > 0)) return;
  const hero = heroSource(source);
  for (const key of ['chill','freeze','root','shadow','stun']) observeDebuff(w,e,key,hero);
  if (!hero) return;
  const stats = w.mission.abyssEvolution.stats;
  const melee = source.kind === 'melee' || source.kind === 'earth-shatter' ||
    (!source.abilityId && !source.periodic && !source.center && source.kind !== 'projectile' && distance(w.player,e) <= 3.5);
  stats.totalDamage += amount;
  stats[melee ? 'meleeDamage' : 'rangedDamage'] += amount;
  if (Object.hasOwn(stats.byElement,source.element)) stats.byElement[source.element] += amount;
  if (!source.periodic || source.castId) recordSpell(w,source.abilityId,source.castId,amount);
  if (e.hp <= 0 || e.abyssCounterReadyAt > w.time || e.abyssBreakUntil > w.time || e.staggerUntil > w.time) return;
  if (e.abyssTacticalCounter === 'thorns' && melee) {
    e.abyssCounterReadyAt = w.time+1.8;
    damage(w,w.player,Math.min(4,Math.max(0,w.player.hp-1)),{team:'enemy',scaledDamage:true});
    e.wardShield = Math.max(e.wardShield||0,3);
    e.wardShieldUntil = Math.max(e.wardShieldUntil||0,w.time+.6);
  } else if (e.abyssTacticalCounter === 'deflect-blink' && !melee) {
    e.abyssCounterReadyAt = w.time+5.5;
    e.wardShield = Math.max(e.wardShield||0,12);
    e.wardShieldUntil = Math.max(e.wardShieldUntil||0,w.time+1);
  }
}

function stepEvolution(w) {
  const { abyssEvolution: evo, domainLaws, difficulty } = w.mission;
  const prof = difficultyProfile(difficulty);
  for (const active of w.active) if (active.caster?.kind === 'hero') observeCast(w,active);
  const last = w.player.lastCast;
  if (last?.skillId) {
    const rec=recordSpell(w,last.skillId,null);
    // 短时无操作法术可能在首次步进前已离开活跃列表，需补充按 lastCast 计次。
    if (rec && last.time > (rec.lastCastTime ?? -1)) { rec.count++; rec.lastCastTime=last.time; }
  }
  for (const e of w.enemies) {
    armEnemy(w,e);
    observeDebuff(w,e,'burn',heroSource(e.burnContext ?? {}));
    if (e.hp > 0 && e.abyssShieldRefreshAt <= w.time && !exposed(w,e) && !(e.freezeUntil > w.time || e.stunUntil > w.time)) {
      const baseShield = 24 + evo.ring * 10;
      const pctShield = prof.refreshShieldPct > 0 ? Math.round((e.maxHp || 0) * prof.refreshShieldPct) : 0;
      const shield = Math.max(baseShield, pctShield) + (domainLaws?.includes('law-aftershock') ? 12 : 0);
      e.shield = Math.max(e.shield ?? 0, shield);
      e.shieldUntil = Number.MAX_SAFE_INTEGER;
      e.abyssShieldRefreshAt = w.time + 9;
    }
    if (!e.mimickedSpell || e.hp <= 0 || e.abyssMimicAt > w.time || e.staggerUntil > w.time ||
      e.freezeUntil > w.time || e.stunUntil > w.time || distance(e,w.player) > 12 || !lineClear(w,e,w.player)) continue;
    e.abyssMimicAt = w.time+5.5;
    // 仅提取法术元素与名称发射安全弹幕，绝不在敌方回合直接执行玩家程序。
    const angles = evo.tier >= 6 ? [-.22,0,.22] : evo.tier === 5 ? [-.14,.14] : [0];
    const speed = domainLaws?.includes('law-counterstar') ? 8.8 : 8;
    let castId;
    for (const angle of angles) {
      const bolt = fireMonsterBolt(w,e,w.player,{tag:'abyss-mimic',element:e.mimickedSpell.element,speed,damage:5,angle});
      castId ??= bolt.id;
      Object.assign(bolt,{castId,casterKind:'nemesis',heroDamageCapPerCast:22});
    }
  }
}

/** 深渊封锁房内持续卡死 18 秒且与玩家分隔在异面/远距的守卫，通过空间裂隙折跃回主接入点防卡关。 */
function recoverStuckAbyssGuards(w) {
  const m = w.mission, room = m?.rooms?.[0];
  if (m?.kind !== 'abyss' || !m.abyss || !room || room.cleared || !(w.player?.hp > 0)) return;
  let spawn = null;
  for (const e of w.enemies) {
    if (e.boss || !(e.hp > 0) || e.dead || e.team !== 'enemy') continue;
    const anchor = e.abyssAnchorPos;
    if (!anchor || Math.hypot(e.x - anchor.x, e.y - anchor.y) >= .8 || Math.abs((e.z ?? 0) - anchor.z) >= .5 ||
      (e.lastHitAt != null && e.lastHitAt >= (e.abyssIdleSince ?? 0))) {
      e.abyssAnchorPos = { x: e.x, y: e.y, z: e.z ?? 0 };
      e.abyssIdleSince = w.time;
      continue;
    }
    if (w.time - (e.abyssIdleSince ?? w.time) < 18) continue;
    if (sameSurface(e, w.player) && distance(e, w.player) <= 12) {
      e.abyssIdleSince = w.time;
      continue;
    }
    spawn ??= abyssStructure(m).spawn;
    Object.assign(e, spawn, {
      homeX: spawn.x, homeY: spawn.y, homeZ: spawn.z ?? 0, homeSurfaceId: spawn.surfaceId,
      nav: null, windup: 0, rush: 0, cooldown: Math.max(e.cooldown || 0, w.time + .8),
      abyssAnchorPos: { x: spawn.x, y: spawn.y, z: spawn.z ?? 0 }, abyssIdleSince: w.time,
    });
    fx(w, 'burst', spawn.x, spawn.y, { z: spawn.z ?? 0, surfaceId: spawn.surfaceId, element: 'space', radius: 1.4 });
  }
}

export function registerAbyssSystem() {
  const system = {
    id: ABYSS_SYSTEM_ID,
    priority: 50,
    selectTarget(w,e) {
      // 封锁房间内已接战的守卫保持追击同层玩家，避免因跨区拉扯而中途脱战回位。
      if (w?.mission?.kind === 'abyss' && w.mission.abyssEvolution?.enabled && e.abyssArmedFloor && e.lastHitAt != null &&
        distance(e,w.player)>15 && Math.abs((e.z??0)-(w.player.z??0))<1) return w.player;
      return null;
    },
    onEnter(w) {
      stepBossPhases(w, 0);
      if (w?.mission?.kind !== 'abyss') return;
      w.ext ??= {};
      restoreAbyssBoons(w);
      refreshEvolution(w);
      for (const e of w.enemies) {
        ensureScaledEntryShield(w, e);
        if (w.mission.abyssEvolution?.enabled) armEnemy(w, e);
      }
    },
    step(w, dt) {
      stepBossPhases(w, dt);
      if (w?.mission?.kind !== 'abyss') return;
      recoverStuckAbyssGuards(w);
      const p = w.player;
      if (w.mission.abyssEvolution?.enabled) stepEvolution(w);
      else if (difficultyProfile(w.mission?.difficulty).entryShieldPct > 0) {
        for (const e of w.enemies) ensureScaledEntryShield(w, e);
      }
      let reduction = 12 * dt * countBoon(w, 'boon-cleanse-dew');
      const { activeMutations, mutationLevels, rooms } = w.mission;
      const mistGrowth = activeMutationGrowth(activeMutations, mutationLevels, 'mut-dense-mist');
      if (mistGrowth && !rooms[0].rest) {
        const vision = visionState(w.space, p, [...w.enemies, ...w.props], w.seed, { time: w.time });
        if (vision.corrosiveMist && vision.mistLabel === mistLabel)
          reduction += 12 * dt * (p.enchant?.until > w.time ? .5 : 1) / mistGrowth;
      }
      if (reduction) p.mistCorrosion = Math.max(0, (p.mistCorrosion ?? 0) - reduction);
    },
    onSpellOp(w, active, op) {
      onBossSpellOp(w, active, op);
      if (w?.mission?.kind === 'abyss' && w.mission.abyssEvolution?.enabled && active.caster?.kind === 'hero') observeCast(w,active);
    },
    onDamage(w, target, amount, source = {}) {
      if (w?.mission?.kind !== 'abyss') {
        onBossDamaged(w, target, amount, source);
        return;
      }
      if (w.mission.abyssEvolution?.enabled) adaptiveHit(w,target,amount,source);
      onBossDamaged(w, target, amount, source);
      if (amount > 0 && target.hp <= 0 && w.enemies.includes(target) && !target.abyssSiphoned) {
        const stacks = countBoon(w, 'boon-life-siphon');
        if (!stacks) return;
        target.abyssSiphoned = true;
        restore(w.player, 8 * stacks, 6 * stacks);
      }
    },
    onHit(w, hit) {
      onBossHit(w, hit);
      if (w?.mission?.kind !== 'abyss') return;
      if (hit?.source === 'projectile' && hit?.targetKind === 'amethyst-column') {
        splitAmethystProjectile(w, hit);
        return;
      }
      const sword = hit.source === 'sword';
      if (w.mission.abyssEvolution?.enabled && (sword || hit.source === 'wind')) {
        const e = w.enemies.find(enemy => enemy.id === hit.targetId);
        if (e) observeDebuff(w,e,'stun',true);
      }
      if (hit.kind !== 'target' || (!sword && !(hit.damage > 0))) return;
      const target = w.enemies.find(e => e.id === hit.targetId);
      if (!target) return;
      for (const { id, effect } of effectBoons) {
        const stacks = countBoon(w, id);
        if (!stacks) continue;
        if (effect === 'focus-mana' && ready(w, effect, .6)) restore(w.player, 0, 3 * stacks);
        if (!sword) continue;
        if (effect === 'sword-bonus' && target.hp > 0 && ready(w, effect, .1)) dealTrueDamage(w, target, 5 * stacks);
        if (effect === 'sword-ember' && target.hp > 0 && ready(w, effect, .1)) {
          damage(w, target, 4 * stacks, { team: 'hero', element: 'fire', kind: 'abyss-sword-ember' });
          if (!(target.burnUntil > w.time)) {
            target.burnLastTick = w.time;
            target.burnHitTargetIds = [];
          }
          target.burnUntil = Math.max(target.burnUntil ?? 0, w.time + controlDuration(w,target,1.5 * stacks));
          target.burnSource = null;
          target.burnContext = { team: 'hero' };
        }
        if (effect === 'sword-shield' && ready(w, effect, 1.2)) grantShield(w.player, 6 * stacks);
      }
    },
    onCamp(w) {
      if (w?.mission?.kind !== 'abyss') return;
      delete w.ext.abyss;
    },
  };
  registerSimSystem(system);
  return system;
}

function rewardFactor(floor, mutations, levels) {
  return (floor % 10 === 0 ? 2 : 1) * (1 + .25 * activeMutationGrowth(mutations, levels, 'mut-rich-spoils'));
}

function grantFloorReward(game, reward, kind, note, claimId = null) {
  const m = game.runtime.mission;
  const factor = rewardFactor(m.floor, m.activeMutations, m.mutationLevels);
  return game.profile.grant({ rp: (reward.rp ?? 0) * factor, salvage: (reward.salvage ?? 0) * factor }, kind, note, claimId);
}

export function boonChoices(m, weapon = 'balanced', { exclude = [], salt = 41 } = {}) {
  const milestone = m.floor >= 10 && m.floor % 10 === 0;
  const unlocked = milestone || (m.unlockedHighTierBoons ?? 0) > 0;
  const owned = new Set(m.chosenBoons), seed = seedNumber(m.seed);
  const ordered = ABYSS_BOONS
    .map((boon, index) => ({ boon, roll: hash(seed, m.floor, index, salt) }))
    .filter(({ boon }) => unlocked || !boon.highTier)
    .sort((a, b) => a.roll - b.roll);
  const weightedRoll = ({ boon, roll }) => roll - (boon.weaponTag === weapon ? .06 : 0);
  const unowned = ordered.filter(({ boon }) => !owned.has(boon.id)).sort((a, b) => weightedRoll(a) - weightedRoll(b));
  const preferred = [...unowned, ...ordered.filter(({ boon }) => owned.has(boon.id))].map(({ boon }) => boon);
  const pool = [...preferred.filter(boon => !exclude.includes(boon.id)), ...preferred.filter(boon => exclude.includes(boon.id))];
  const choices = pool.slice(0, 3);
  if (milestone && !choices.some(boon => boon.highTier)) choices[2] = pool.find(boon => boon.highTier);
  return choices.map(boon => boon.id);
}

export function abyssRerollCost(profileState, rerollCount = 0) {
  const cfg = ECONOMY.abyssReroll;
  const discount = Math.max(cfg.minFactor, 1 - (profileState?.overclock?.rerollDiscount ?? 0) * cfg.discountPerLevel);
  return Math.max(cfg.minCost, Math.round((cfg.baseCost + rerollCount * cfg.stepCost) * discount));
}

export function rerollAbyssBoons(game) {
  const w = game.runtime, m = w?.mission;
  if (!m?.abyss || m.settled || w.defeated || !m.pendingBoonChoice?.length) throw new Error('当前无法重随深渊增幅');
  const rerollCount = m.boonRerollCount ?? 0;
  const cost = abyssRerollCost(game.profile.state, rerollCount);
  game.profile.checkSalvageCost(cost);
  return game.withRoomCheckpoint(() => {
    game.profile.spendSalvage(cost, 'abyss-reroll', `深渊第 ${m.floor} 层 · 重随增幅`);
    m.boonRerollCount = rerollCount + 1;
    m.pendingBoonChoice = boonChoices(m, w.player.weapon, { exclude: m.pendingBoonChoice, salt: 41 + m.boonRerollCount * 17 });
    m.pendingBoonCards = abyssBoonCards(m.pendingBoonChoice);
    game.epoch++;
    game.save();
    return { cost, boonRerollCount: m.boonRerollCount };
  });
}

function updateBossWard(w, room) {
  if (!room.boss || room.padTriggered || room.cleared) return false;
  const boss = w.enemies.find(e => e.boss && e.hp > 0);
  if (!boss) return false;
  let opened = false;
  if (room.templateId === 'boss-twin-spires' || room.templateId === ABYSS_OVERLORD_TEMPLATE.id) {
    const charged = room.chargedPrisms ??= [];
    const prisms = w.props.filter(e => e.kind === 'refract-prism');
    for (const beam of w.effects)
      if (beam.kind === 'refract-beam' && prisms.some(p => p.id === beam.prismId) && !charged.includes(beam.prismId))
        charged.push(beam.prismId);
    opened = charged.length === 2;
  } else {
    opened = w.props.some(e => e.kind === 'plant-pad' && w.ext.unlockedPads?.[e.id]);
  }
  if (!opened) return false;
  room.padTriggered = true;
  if (boss.ward) boss.staggerUntil = Math.max(boss.staggerUntil ?? 0, w.time + 3);
  boss.ward = null;
  boss.shield = 0;
  boss.stunUntil = Math.max(boss.stunUntil ?? 0, w.time + 3);
  return true;
}

export function stepAbyssSpiral(game) {
  const w = game.runtime, m = w?.mission;
  if (!m?.abyss || m.settled || w.defeated || w.paused) return;
  const room = m.rooms[0];
  if (room.cleared || w.enemies.some(e => e.hp > 0 && !e.dead)) {
    if (updateBossWard(w, room)) game.save();
    return;
  }
  game.withRoomCheckpoint(() => {
    room.cleared = true;
    settleBountyTrial(w, room, { profile: game.profile });
    if (m.clearedFloors < m.floor) {
      m.clearedFloors = m.floor;
      game.recordRetentionOnClear?.('abyss_floor_clear', `${m.id}-f${m.floor}`);
      m.pendingBoonChoice = boonChoices(m, w.player.weapon);
      m.pendingBoonCards = abyssBoonCards(m.pendingBoonChoice);
      grantFloorReward(game, { rp: 8, salvage: 14 }, 'abyss-floor', room.name);
      if (room.boss) {
        if (m.floor % 10 === 0) m.unlockedHighTierBoons = (m.unlockedHighTierBoons ?? 0) + 1;
        game.profile.offerRelicChoice(m.runId, 'abyss-boss-f' + m.floor, m.seed, m.floor);
        grantFloorReward(game, ECONOMY.rewards.raidFullRestore, 'abyss-boss', room.name);
        game.profile.raiseTier(MISSIONS.ABYSS.grantsTier, room.name);
        if (game.profile.state.tier >= ECONOMY.freeResearchTier && !m.endgame) {
          m.endgame = true;
          room.nextOptions = optionsFor(m.seed, m.floor + 1, m.difficulty, m.activeMutations, m.mutationLevels, true);
          const portals = w.props.filter(e => e.portal);
          portals.forEach((portal, index) => {
            const nextOption = room.nextOptions[index];
            if (!nextOption) return;
            portal.portalOption = nextOption;
            portal.name = nextOption.label;
          });
        }
        game.applyBonuses();
        game.syncEquippedSkills();
      }
    }
    if (room.wagerAccepted && !room.wagerClaimed) {
      room.wagerClaimed = true;
      const wagerKey = `${m.runId}:${room.layoutId}-wager`;
      const relics = game.profile.state.relics;
      const alreadyClaimed = relics?.pendingChoices?.some(c => c.choiceId === wagerKey)
        || relics?.owned?.some(r => r.sourceChoiceId === wagerKey)
        || game.profile.state.claimedRelicChoices?.includes(wagerKey)
        || game.profile.state.claimedChests?.includes(wagerKey);
      if (!alreadyClaimed) {
        grantFloorReward(game, { rp: 20 }, 'abyss-wager', '星界赌约', wagerKey);
        game.profile.offerRelicChoice(m.runId, room.layoutId + '-wager', m.seed, m.floor);
      }
    }
    for (const e of w.props) if (e.portal) e.active = true;
    m.goal = game.message = m.pendingBoonChoice
      ? '北侧裂隙门已开启。可挑选增幅，再进入下一层。'
      : '北侧裂隙门已开启，可进入下一层。';
    game.epoch++;
    game.save();
  });
}

function pickBoon(game, boonId) {
  const w = game.runtime, m = w.mission, p = w.player;
  if (!m.pendingBoonChoice?.includes(boonId)) throw new Error('请选择本层提供的瞬态增幅');
  const boon = boonById.get(boonId), previousHp = p.hp;
  m.chosenBoons.push(boonId);
  appendAbyssBoon(w, boonId);
  m.pendingBoonChoice = null;
  m.pendingBoonCards = [];
  m.boonRerollCount = 0;
  game.applyBonuses();
  if (boonId === 'boon-iron-vitality') p.hp = Math.min(p.maxHp, previousHp + 30);
  game.message = '获得增幅「' + boon.name + '」。';
  game.epoch++;
  return boon;
}

export function chooseAbyssBoon(game, boonId) {
  const w = game.runtime;
  if (!w?.mission?.abyss || w.mission.settled || w.defeated) throw new Error('当前无法选择深渊增幅');
  if (typeof boonId !== 'string' || !w.mission.pendingBoonChoice?.includes(boonId)) throw new Error('请选择本层提供的瞬态增幅');
  return game.withRoomCheckpoint(() => {
    const chosen = pickBoon(game, boonId);
    game.save();
    return chosen;
  });
}

export function abyssInteraction(e) {
  if (e.portal) return (e.active ? '进入' : '肃清后开启') + e.portalOption.label + ' ' + e.portalOption.bonusSummary;
  if (e.active) return null;
  if (e.raidSpring) return '饮用微光清泉，回复 40% 生命与 60% 魔力';
  if (e.raidAnvil) return '淬剑并修整，领取残骸';
  if (e.raidWager) return '接下赌约，迎战两名精锐';
  return null;
}

function enterNextFloor(game, option) {
  const w = game.runtime, m = w.mission, p = w.player;
  clearPendingEvent(m);
  archiveEvolutionFloor(m.abyssEvolution, m.floor);
  m.floor = option.floor;
  m.boonRerollCount = 0;
  if (m.floor % 10 === 0) {
    const levels = m.mutationLevels ??= {};
    for (const id of m.activeMutations) levels[id] = (levels[id] ?? 1) + 1;
    const offset = seedNumber(m.seed) % ABYSS_MUTATIONS.length;
    for (let index = 0; index < ABYSS_MUTATIONS.length; index++) {
      const { id } = ABYSS_MUTATIONS[(offset + m.floor / 10 - 1 + index) % ABYSS_MUTATIONS.length];
      if (m.activeMutations.includes(id)) continue;
      m.activeMutations.push(id);
      levels[id] = 1;
      break;
    }
    m.activeMutationCards = abyssMutationCards(m.activeMutations, { levels });
    syncAbyssDomainLaws(m);
  }
  const room = buildAbyssRoomSpec(m.seed, m.floor, m.difficulty, m.activeMutations,
    { option, levels: m.mutationLevels, endgame: m.endgame });
  m.rooms = [room];
  m.goal = room.boss ? '击败首领与护卫，开启北侧裂隙门。' : room.goal;

  const spawn = abyssStructure(m).spawn;
  for (const key of ['enemies', 'props', 'active', 'projectiles', 'fields', 'effects', 'drops', 'obstacles']) w[key] = [];
  delete w.stats.statusDamageByTarget;
  for (const key of ['volatilePulses', 'refractQueue', 'refractCounts', 'unlockedPads', 'parryCastStacks',
    'greatswordParryEmpoweredUntil', 'heroDamageByCast', 'dormantCastChunks', 'sharedResonance']) delete w.ext[key];
  if (w.ext.relicRuntime) for (const key of ['mirrorQueue', 'gravityFields', 'iceFields', 'meteorUntil']) delete w.ext.relicRuntime[key];
  Object.assign(p, spawn, { fall: null, lift: null, dashUntil: 0, lungeUntil: 0, rootUntil: 0, snaredUntil: 0, frostSlowUntil: 0, zone: null });
  for (const companion of w.companions) {
    Object.assign(companion, spawn, { x: spawn.x + 1.3, targetBeaconId: null, stuckAt: null, lastProgressPos: { ...spawn } });
    delete companion.nav;
  }
  game.movement = { epoch: randomUUID(), session: null, ack: 0, received: 0, queue: [], retired: new Set(),
    time: w.time, combatMoveUntil: p.combatMoveUntil };
  game.input = {};
  game.inputAt = -Infinity;
  game.pendingAttack = null;
  game.unloadedTotal += game.chunks.size;
  game.chunks.clear();
  game.center = null;
  game.store.clearAbyssRoom();
  resetRoomTelemetry(w);
  w.combatTuning = abyssCombatTuning(m.difficulty, m.floor, m.activeMutations, m.mutationLevels, m.domainLaws);
  game.applyBonuses();
  const entryShield = 24 * countBoon(w, 'boon-aegis-shell') + 40 * countBoon(w, 'boon-abyss-bastion') + (p.bonuses.openingShieldBonus ?? 0);
  if (entryShield) grantShield(p, entryShield);
  game.syncChunks();
  ensurePendingEvent(m, room);
  refreshEvolution(w);
  for (const e of w.enemies) {
    ensureScaledEntryShield(w, e);
    if (m.abyssEvolution?.enabled) armEnemy(w, e);
  }
  game.message = '第 ' + m.floor + ' 层 · ' + room.name + '。';
  if (room.rest) stepAbyssSpiral(game);
}

export function activateAbyss(game, e) {
  const w = game.runtime, m = w?.mission;
  if (!m?.abyss || !e || !abyssInteraction(e)) return false;
  if (m.settled || w.defeated || w.paused) return true;
  const p = w.player, room = m.rooms[0];
  if (e.portal) {
    const option = e.portalOption;
    if (!room.cleared || !e.active || option.floor !== m.floor + 1) {
      game.message = '传送门仍被封印，先肃清当前房间。';
      return true;
    }
    if (m.pendingBoonChoice) pickBoon(game, m.pendingBoonChoice[0]);
    let upgrade, temper;
    if (option.rewardType === 'boon-upgrade') {
      const { chosenBoons } = m;
      const index = Math.floor(hash(seedNumber(m.seed), m.floor, chosenBoons.length, 91) * chosenBoons.length);
      const id = chosenBoons[index] ?? boonChoices(m, p.weapon)[0];
      chosenBoons.push(id);
      appendAbyssBoon(w, id);
      upgrade = boonById.get(id);
    } else if (option.rewardType === 'abyss-temper') {
      temper = grantFloorReward(game, { salvage: 30 }, 'abyss-temper', room.name);
    } else {
      grantFloorReward(game, option.rewardType === 'research' ? { rp: 10 } : { salvage: 18 }, 'abyss-door', room.name);
    }
    enterNextFloor(game, option);
    if (upgrade) game.message += ` 增幅升阶「${upgrade.name}」。`;
    if (temper) {
      restore(p, p.maxHp * .35, 0);
      grantShield(p, 35);
      p.forgedSwordUntil = w.time + 45;
      game.message += ` 深渊淬炼：残骸 +${temper.salvage}，回复 35% 生命，获得 35 点护盾并淬剑 45 秒。`;
    }
  } else {
    e.active = true;
    if (e.raidSpring) {
      restore(p, p.maxHp * .4, p.maxMana * .6);
      game.message = '饮下微光泉水，回复 40% 生命与 60% 魔力。';
    } else if (e.raidAnvil) {
      e.claimed = true;
      p.forgedSwordUntil = w.time + 45;
      restore(p, 30, 0);
      const anvilReward = game.profile.grant({ salvage: 18 }, 'abyss-anvil', e.name);
      game.message = `淬剑完成，回复 30 生命${anvilReward?.salvage ? `，残骸 +${anvilReward.salvage}` : ''}，接下来 45 秒内剑伤提高 25%。`;
    } else if (e.raidWager) {
      if (room.wagerAccepted) return true;
      room.wagerAccepted = true;
      room.cleared = false;
      for (const door of w.props) if (door.portal) door.active = false;
      const s = abyssStructure(m);
      for (const x of [8, 16]) {
        const enemy = soldier(s.id + ':wager-' + x, 'elite', '星界赌约精卫', point(x, 13, 0, s.id + ':floor'), 120, { elite: true });
        enemy.cooldown += w.time;
        applyEntryShield(m, enemy);
        tuneMonster(w, enemy);
        ensureScaledEntryShield(w, enemy);
        armEnemy(w,enemy);
        w.enemies.push(enemy);
      }
      m.goal = game.message = '赌约已立，两名精卫倒下后北门将重新开启。';
    }
  }
  game.epoch++;
  game.save();
  return true;
}

