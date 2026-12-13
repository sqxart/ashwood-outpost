import { ELEMENTS } from './economy.mjs';

// 目录、阶位及其属性都作为只读定义共享。
function freezeTree(value) {
  for (const child of Object.values(value)) if (child && typeof child === 'object') freezeTree(child);
  return Object.freeze(value);
}

export const RELIC_SET_DEFINITIONS = freezeTree({
  'blade-dash': { label: '剑舞突袭', tiers: {
    2: { name: '疾风连段', summary: '2件 疾风连段：移速 +6%，闪避恢复提速 12%', modifiers: { moveSpeedScale: 1.06 }, effects: { dashCooldownScale: .88 } },
    4: { name: '残影剑潮', summary: '4件 残影剑潮：三段剑击回魔并引爆风波，闪避后剑击增伤 30%' },
  } },
  'dual-resonance': { label: '万象共鸣', tiers: {
    2: { name: '双系流转', summary: '2件 双系流转：范围 +8%，交替施放异系法术返还 15% 魔力', modifiers: { areaScale: 1.08 } },
    4: { name: '万象聚能', summary: '4件 万象聚能：全源系伤害 +12%，异系连携引发共鸣震爆', modifiers: { allElements: 1.12 } },
  } },
  'overcharge-brand': { label: '过载噬印', tiers: {
    2: { name: '蓄印激荡', summary: '2件 蓄印激荡：命中异常敌人或过载时额外回复 1 层把控' },
    4: { name: '炽印终爆', summary: '4件 炽印终爆：异常爆轰与过载伤害 +25%，爆轰附带灼烧与感电', effects: { overchargeBonus: .25 } },
  } },
  'companion-anchor': { label: '机枢巡礼', tiers: {
    2: { name: '协同共护', summary: '2件 协同共护：同伴每 4 秒回护盾与魔力，巡修员承伤降低 15%', effects: { companionDamageMult: .85 } },
    4: { name: '锚点共振', summary: '4件 锚点共振：生命上限 +18，施法触发同伴与图腾共振脉波', modifiers: { maxHpBonus: 18 } },
  } },
  'highground-knock': { label: '高台游击', tiers: {
    2: { name: '居高制敌', summary: '2件 居高制敌：移速 +6%，处于高处攻击伤害提高 14%', modifiers: { moveSpeedScale: 1.06 }, effects: { highgroundDamageBonus: .14 } },
    4: { name: '风压坠击', summary: '4件 风压坠击：范围 +14%，高处攻击与击退附带风压缓速冲击', modifiers: { areaScale: 1.14 } },
  } },
  'bastion-counter': { label: '铁壁反制', tiers: {
    2: { name: '壁垒蓄反', summary: '2件 壁垒蓄反：持盾受击减伤 10%，每次受击回复 5 点魔力' },
    4: { name: '圣盾反震', summary: '4件 圣盾反震：生命 +24 护盾 +20，破盾或闪避反震冻结敌人', modifiers: { maxHpBonus: 24, shieldCapBonus: 20 } },
  } },
});

/** 装备按唯一圣物计数，旧档缺失流派时查固定目录。 */
export function computeRelicSetBonuses(relicsState, catalog) {
  const counts = new Map();
  const equipped = Array.isArray(relicsState) ? relicsState : relicsState?.equipped ?? [];
  for (const id of new Set(equipped)) {
    const school = relicsState?.owned?.find(r => r.id === id)?.school ?? catalog?.find(r => r.id === id)?.school;
    if (school) counts.set(school, (counts.get(school) ?? 0) + 1);
  }
  const bonuses = [];
  for (const [school, { label, tiers }] of Object.entries(RELIC_SET_DEFINITIONS)) {
    const count = counts.get(school);
    if (!count) continue;
    const activeTier = count >= 4 ? 4 : count >= 2 ? 2 : 0;
    bonuses.push({ school, label, count, tiers: [2, 4], activeTier, summary: tiers[activeTier || 2].summary });
  }
  return bonuses.sort((a, b) => b.activeTier - a.activeTier || b.count - a.count);
}

const bounds = {
  moveSpeedScale: [.5, 1.65], cooldownScale: [.5, 2], manaRegenScale: [.2, 2.2], areaScale: [.5, 1.85],
  maxHpBonus: [0, 260], maxManaBonus: [0, 240], shieldCapBonus: [0, 160],
};

function clampStat(value, min, max, neutral) {
  return Math.min(max, Math.max(min, typeof value === 'number' && !Number.isNaN(value) ? value : neutral));
}

/** 四件套同时保留两件效果，所有倍率在叠加完毕后统一夹逼。 */
export function applyRelicSetModifiers(modifiers, setBonuses) {
  const result = { ...modifiers, elementDamageMult: { ...modifiers.elementDamageMult }, setBonuses, setEffects: {} };
  for (const { school, activeTier } of setBonuses) {
    for (const tier of [2, 4]) {
      if (tier > activeTier) break;
      const definition = RELIC_SET_DEFINITIONS[school].tiers[tier];
      Object.assign(result.setEffects, definition.effects);
      for (const [key, value] of Object.entries(definition.modifiers ?? {})) {
        if (key === 'allElements') {
          for (const el of ELEMENTS) result.elementDamageMult[el] = (result.elementDamageMult[el] ?? 1) * value;
        } else if (key.endsWith('Bonus')) result[key] = (result[key] ?? 0) + value;
        else result[key] = (result[key] ?? 1) * value;
      }
    }
  }
  for (const [key, [min, max]] of Object.entries(bounds))
    if (key in result) result[key] = clampStat(result[key], min, max, min === 0 ? 0 : 1);
  for (const [el, value] of Object.entries(result.elementDamageMult))
    result.elementDamageMult[el] = clampStat(value, .5, 2.5, 1);
  return result;
}
