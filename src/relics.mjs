import { computeRelicSetBonuses, applyRelicSetModifiers } from './relic-sets.mjs';

/** 同时生效的战术圣物数量上限。 */
export const MAX_EQUIPPED_RELICS = 3;

export const EXPANDED_EQUIPPED_RELICS = 4;
export const FOURTH_SLOT_UNLOCK_COUNT = 24;

export const RELIC_RARITIES = Object.freeze({ common: 50, rare: 35, legendary: 15 });
export const RELIC_SCHOOLS = freezeDefinition({
  'blade-dash': { name: '剑舞突袭', summary: '以剑击和闪避抢占先手。' },
  'dual-resonance': { name: '万象共鸣', summary: '交替释放不同源系的法术。' },
  'overcharge-brand': { name: '过载噬印', summary: '用过载和持续异常引发爆轰。' },
  'companion-anchor': { name: '机枢巡礼', summary: '与巡修员、图腾协同作战。' },
  'highground-knock': { name: '高台游击', summary: '借高差和击退破敌。' },
  'bastion-counter': { name: '铁壁反制', summary: '靠护盾迎击，抓住反击时机。' },
});

function relicIds(entries) {
  return entries.map(entry => typeof entry === 'string' ? entry : entry?.id).filter(Boolean);
}

export function maxRelicSlots(relicsOrCount) {
  const count = Array.isArray(relicsOrCount) ? new Set(relicIds(relicsOrCount)).size : relicsOrCount;
  return count >= FOURTH_SLOT_UNLOCK_COUNT ? EXPANDED_EQUIPPED_RELICS : MAX_EQUIPPED_RELICS;
}

/** 递归冻结目录及其词缀、属性，避免调用方改写共享定义。 */
function freezeDefinition(value) {
  for (const child of Object.values(value)) if (child && typeof child === 'object') freezeDefinition(child);
  return Object.freeze(value);
}

/** 将固定目录行转换为带中文词缀的圣物定义。 */
function defineRelic([id, name, tier, kind, description, modifiers, rarity, school, label, summary]) {
  const labels = description.split('，');
  const stats = Object.keys(modifiers);
  const elementLabels = labels.length - stats.length + 1;
  const affixes = stats.map(stat => ({ stat, label: labels.splice(0, stat === 'elementDamageMult' ? elementLabels : 1).join('，') }));
  return freezeDefinition({ id, name, tier, kind, description,
    affixes, modifiers, rarity, school, special: label ? { id, label, summary } : null });
}

/** 固定圣物目录；所有嵌套定义均为只读纯 JSON。 */
export const RELIC_CATALOG = Object.freeze([
  ['amber-conduit', '琥珀导流核', 1, 'tempo', '槽位冷却 -8%，魔力回复 +15%', { cooldownScale: .92, manaRegenScale: 1.15 }, 'common', 'overcharge-brand'],
  ['gale-feather', '风隼羽徽', 1, 'elemental', '移动速度 +10%，风系伤害 +18%', { moveSpeedScale: 1.1, elementDamageMult: { wind: 1.18 } }, 'common', 'blade-dash'],
  ['cinder-prism', '烬火棱芯', 1, 'elemental', '火系伤害 +20%，法术范围 +10%', { elementDamageMult: { fire: 1.2 }, areaScale: 1.1 }, 'common', 'dual-resonance'],
  ['frost-seal', '霜纹护印', 1, 'bulwark', '护盾上限 +16，冰系伤害 +18%', { shieldCapBonus: 16, elementDamageMult: { ice: 1.18 } }, 'common', 'bastion-counter'],
  ['moss-heart', '古木心芽', 2, 'bulwark', '生命上限 +24，植物系伤害 +18%', { maxHpBonus: 24, elementDamageMult: { plant: 1.18 } }, 'common', 'companion-anchor'],
  ['storm-coil', '雷鸣线圈', 2, 'elemental', '雷系伤害 +20%，槽位冷却 -6%', { elementDamageMult: { lightning: 1.2 }, cooldownScale: .94 }, 'common', 'overcharge-brand'],
  ['void-lens', '折跃星镜', 2, 'elemental', '空间系伤害 +20%，法术范围 +12%', { elementDamageMult: { space: 1.2 }, areaScale: 1.12 }, 'rare', 'dual-resonance'],
  ['umbra-edge', '影蚀刻刃', 2, 'elemental', '暗影系伤害 +20%，魔力上限 +24', { elementDamageMult: { shadow: 1.2 }, maxManaBonus: 24 }, 'rare', 'blade-dash'],
  ['outpost-bastion', '前哨壁垒纹章', 2, 'bulwark', '生命上限 +20，护盾上限 +12', { maxHpBonus: 20, shieldCapBonus: 12 }, 'common', 'bastion-counter'],
  ['leyline-flask', '地脉蓄能瓶', 3, 'tempo', '魔力上限 +30，魔力回复 +20%', { maxManaBonus: 30, manaRegenScale: 1.2 }, 'rare', 'overcharge-brand'],
  ['resonance-chime', '共鸣风铃', 3, 'tempo', '法术范围 +14%，槽位冷却 -8%', { areaScale: 1.14, cooldownScale: .92 }, 'rare', 'dual-resonance'],
  ['warden-crest', '守望者徽记', 3, 'bulwark', '移动速度 +8%，生命上限 +18，魔力回复 +12%', { moveSpeedScale: 1.08, maxHpBonus: 18, manaRegenScale: 1.12 }, 'rare', 'bastion-counter'],
  ['quicksilver-spur', '水银距刺', 1, 'tempo', '移动速度 +7%，槽位冷却 -4%', { moveSpeedScale: 1.07, cooldownScale: .96 }, 'common', 'blade-dash'],
  ['razor-pendulum', '锐锋摆锤', 2, 'tempo', '风系伤害 +16%，槽位冷却 -6%，移动速度 +5%', { elementDamageMult: { wind: 1.16 }, cooldownScale: .94, moveSpeedScale: 1.05 }, 'rare', 'blade-dash'],
  ['twilight-tuning-fork', '双音调叉', 1, 'elemental', '火系伤害 +12%，冰系伤害 +12%，法术范围 +6%', { elementDamageMult: { fire: 1.12, ice: 1.12 }, areaScale: 1.06 }, 'common', 'dual-resonance'],
  ['elemental-astrolabe', '七芒星盘', 2, 'elemental', '火/雷/风/空间伤害 +10%，法术范围 +10%', { elementDamageMult: { fire: 1.1, lightning: 1.1, wind: 1.1, space: 1.1 }, areaScale: 1.1 }, 'rare', 'dual-resonance'],
  ['crimson-capacitor', '赤晶电容器', 2, 'elemental', '雷系伤害 +15%，暗影伤害 +15%，魔力上限 +22', { elementDamageMult: { lightning: 1.15, shadow: 1.15 }, maxManaBonus: 22 }, 'rare', 'overcharge-brand'],
  ['brass-cog', '黄铜发条轮', 1, 'tempo', '植物系伤害 +14%，魔力回复 +12%', { elementDamageMult: { plant: 1.14 }, manaRegenScale: 1.12 }, 'common', 'companion-anchor'],
  ['relay-antenna', '微频中继针', 2, 'tempo', '法术范围 +8%，魔力上限 +18', { areaScale: 1.08, maxManaBonus: 18 }, 'rare', 'companion-anchor'],
  ['turret-governor', '自律调速器', 2, 'tempo', '植物系伤害 +14%，雷系伤害 +14%，槽位冷却 -7%', { elementDamageMult: { plant: 1.14, lightning: 1.14 }, cooldownScale: .93 }, 'rare', 'companion-anchor'],
  ['slate-crampon', '岩脊铁爪靴', 1, 'tempo', '移动速度 +8%，生命上限 +14', { moveSpeedScale: 1.08, maxHpBonus: 14 }, 'common', 'highground-knock'],
  ['gale-sling', '疾风投石索', 1, 'elemental', '风系伤害 +14%，法术范围 +8%', { elementDamageMult: { wind: 1.14 }, areaScale: 1.08 }, 'common', 'highground-knock'],
  ['falcon-compass', '隼翼测风仪', 2, 'elemental', '风系伤害 +15%，空间伤害 +15%，移动速度 +7%', { elementDamageMult: { wind: 1.15, space: 1.15 }, moveSpeedScale: 1.07 }, 'rare', 'highground-knock'],
  ['kinetic-anchor', '动量压阵钉', 2, 'bulwark', '冰系伤害 +14%，风系伤害 +14%，护盾上限 +16', { elementDamageMult: { ice: 1.14, wind: 1.14 }, shieldCapBonus: 16 }, 'rare', 'highground-knock'],
  ['skyline-monocle', '天际单筒镜', 2, 'elemental', '空间伤害 +18%，魔力回复 +14%', { elementDamageMult: { space: 1.18 }, manaRegenScale: 1.14 }, 'rare', 'highground-knock'],
  ['glacier-plate', '冰川棘甲', 2, 'bulwark', '冰系伤害 +16%，护盾上限 +22，生命上限 +16', { elementDamageMult: { ice: 1.16 }, shieldCapBonus: 22, maxHpBonus: 16 }, 'rare', 'bastion-counter'],
  ['echo-blade-sigil', '剑魄回响印', 3, 'tempo', '风/雷伤害 +15%，移动速度 +6%', { elementDamageMult: { wind: 1.15, lightning: 1.15 }, moveSpeedScale: 1.06 }, 'legendary', 'blade-dash',
    '剑魄回响', '第三段剑击命中时，追加一次威力为 55% 的 Q 槽投影，免耗魔。冷却 4 秒。'],
  ['starlight-deflect', '星辉断法甲', 3, 'bulwark', '护盾上限 +18，空间伤害 +14%', { shieldCapBonus: 18, elementDamageMult: { space: 1.14 } }, 'legendary', 'blade-dash',
    '飞星反击', '重剑斩落或偏转弹幕时，射出 3 枚追敌飞星，回复 1 次闪避。冷却 1.2 秒。'],
  ['prism-singularity', '万象折跃核', 3, 'elemental', '空间伤害 +16%，火系伤害 +12%，法术范围 +12%', { elementDamageMult: { space: 1.16, fire: 1.12 }, areaScale: 1.12 }, 'legendary', 'dual-resonance',
    '引力坍缩', '异系共鸣留下 1.5 秒引力场，牵引 5 米内的非首领敌人，使其受到的伤害提高 20%。'],
  ['instant-overcharge-core', '赤晶零秒蓄核', 3, 'tempo', '魔力上限 +26，魔力回复 +14%', { maxManaBonus: 26, manaRegenScale: 1.14 }, 'legendary', 'overcharge-brand',
    '瞬发过载', '蓄满时轻按 Q 或 E 即可过载。每 10 秒恢复 1 层，消耗 3 层把控也可充满。最多储存 1 层。'],
  ['brand-detonator', '噬印炼金徽记', 3, 'elemental', '火/暗影伤害 +14%，法术范围 +8%', { elementDamageMult: { fire: 1.14, shadow: 1.14 }, areaScale: 1.08 }, 'legendary', 'overcharge-brand',
    '炼金爆轰', '击中带有元素异常的敌人时引发爆轰，现有异常延长 1 秒。冷却 2 秒。'],
  ['twin-mirror-core', '巡修镜像晶核', 3, 'tempo', '生命上限 +18，魔力回复 +15%', { maxHpBonus: 18, manaRegenScale: 1.15 }, 'legendary', 'companion-anchor',
    '巡修镜像', '施放 Q 槽法术后，在场巡修员朝同一目标复刻一次 65% 威力的投影。冷却 4.5 秒。'],
  ['totem-overclock-seal', '机枢过载符', 3, 'elemental', '植物系伤害 +16%，护盾上限 +14，法术范围 +10%', { elementDamageMult: { plant: 1.16 }, shieldCapBonus: 14, areaScale: 1.1 }, 'legendary', 'companion-anchor',
    '图腾震荡', '己方诱饵破碎或到期时释放雷植震荡，对 3.5 米内的敌人造成伤害并晕眩 1.2 秒。'],
  ['gravity-meteor-crown', '天穹坠落冠', 3, 'elemental', '空间伤害 +15%，雷系伤害 +12%，移动速度 +6%', { elementDamageMult: { space: 1.15, lightning: 1.12 }, moveSpeedScale: 1.06 }, 'legendary', 'highground-knock',
    '落差雷暴', '敌人从高台坠地或被强推撞墙时，雷暴击碎护身罩并造成落差伤害。同一敌人每 2.5 秒可触发一次。'],
  ['titan-aegis-heart', '不灭壁垒心', 3, 'bulwark', '生命上限 +32，护盾上限 +24', { maxHpBonus: 32, shieldCapBonus: 24 }, 'legendary', 'bastion-counter',
    '绝境锁血', '致命伤害到来时保留 1 点生命，补满护盾并清除 5 米内的敌方弹幕。冷却 45 秒。'],
  ['chrono-evade-ring', '时停幻影戒', 3, 'tempo', '移动速度 +6%，槽位冷却 -7%', { moveSpeedScale: 1.06, cooldownScale: .93 }, 'legendary', 'bastion-counter',
    '寒冰时停', '极限闪避留下 1.5 秒寒冰力场，敌弹减速 70%，敌人冻结 1.2 秒。所有法术槽当前冷却缩短 1.2 秒。'],
].map(defineRelic));

/** 获取独立定义副本，未知 ID 返回空值。 */
export function getRelicById(id) {
  const relic = RELIC_CATALOG.find(entry => entry.id === id);
  return relic ? structuredClone(relic) : null;
}

/** 从目录恢复合法条目，并保留领取来源和时间。 */
function normalizeEntry(raw) {
  const relic = getRelicById(raw?.id);
  if (!relic) return null;
  for (const key of ['sourceChoiceId', 'obtainedAt']) if (typeof raw[key] === 'string') relic[key] = raw[key];
  return relic;
}

/** 补齐存档结构，过滤无效条目并限制已拥有圣物的装备数量。 */
export function normalizeRelics(raw) {
  const owned = [...new Map((Array.isArray(raw?.owned) ? raw.owned : []).map(normalizeEntry).filter(Boolean).map(r => [r.id, r])).values()];
  const ownedIds = new Set(owned.map(r => r.id));
  const equipped = [...new Set(Array.isArray(raw?.equipped) ? raw.equipped : [])].filter(id => ownedIds.has(id)).slice(0, maxRelicSlots(owned));
  const pendingChoices = [...new Map((Array.isArray(raw?.pendingChoices) ? raw.pendingChoices : [])
    .filter(c => typeof c?.choiceId === 'string' && c.choiceId && typeof c.sourceNode === 'string' && c.sourceNode)
    .map(c => ({ choiceId: c.choiceId, sourceNode: c.sourceNode,
      options: [...new Map((Array.isArray(c.options) ? c.options : []).map(normalizeEntry).filter(Boolean).map(r => [r.id, r])).values()] }))
    .filter(c => c.options.length).map(c => [c.choiceId, c])).values()];
  return { owned, equipped, pendingChoices };
}

/** 对完整种子做确定性散列，返回无符号整数。 */
function hashSeed(text) {
  let hash = 2166136261;
  for (const ch of text) hash = Math.imul(hash ^ ch.charCodeAt(0), 16777619);
  return hash >>> 0;
}

/** 确定性无放回抽取候选，未收集且未待选的圣物优先。 */
export function rollRelicChoices({ runId, node, seed = 'ashwood', owned = [], pending = [], pendingChoices = [],
  excludeIds = [], rng, difficulty = 'standard', wave = 1, count = 3 } = {}) {
  if ((runId !== undefined || node !== undefined) && (!String(runId ?? '').trim() || !String(node ?? '').trim()))
    throw new Error('圣物抉择需要有效的行动与节点');
  const choiceId = runId === undefined ? null : `${runId}:${node}`;
  let state = hashSeed(`${seed}:${choiceId}`) || 1;
  const random = rng ?? (choiceId == null ? Math.random : () => {
    state ^= state << 13; state ^= state >>> 17; state ^= state << 5;
    return (state >>> 0) / 4294967296;
  });
  const ownedIds = new Set(relicIds(owned));
  const excluded = new Set(relicIds(excludeIds));
  const reserved = new Set(relicIds([...pending, ...pendingChoices].flatMap(c => c?.options ?? c)));
  const pool = RELIC_CATALOG.filter(r => !excluded.has(r.id));
  const boost = ({ hazard: 1, cataclysm: 2, abyss: 3 }[difficulty] ?? 0) + Math.min(3, Math.max(0, (wave - 1) / 3));
  const weights = { ...RELIC_RARITIES, rare: 35 + boost * 2, legendary: 15 + boost * 2 };
  const size = Number.isFinite(count) ? Math.max(0, Math.floor(count)) : 3;
  const options = [];
  let legends = 0;
  while (options.length < size && pool.length) {
    const eligible = pool.filter(r => r.rarity !== 'legendary' || legends < 2);
    if (!eligible.length) break;
    const fresh = eligible.filter(r => !reserved.has(r.id));
    const available = fresh.length ? fresh : eligible;
    const missing = available.filter(r => !ownedIds.has(r.id));
    const candidates = missing.length ? missing : available;
    const rarities = Object.keys(weights).filter(r => candidates.some(c => c.rarity === r));
    let ticket = random() * rarities.reduce((sum, r) => sum + weights[r], 0);
    const rarity = rarities.find(r => (ticket -= weights[r]) < 0) ?? rarities.at(-1);
    const group = candidates.filter(r => r.rarity === rarity);
    const pick = group[Math.min(group.length - 1, Math.floor(random() * group.length))];
    options.push(structuredClone(pick));
    pool.splice(pool.indexOf(pick), 1);
    if (rarity === 'legendary') legends++;
  }
  return { choiceId, sourceNode: node ?? null, options };
}

/** 按宿主规则合并装备属性：倍率相乘、上限相加、元素倍率逐项相乘。 */
export function mergeRelicModifiers(relicsState, baseModifiers = {}) {
  const result = { moveSpeedScale: 1, cooldownScale: 1, manaRegenScale: 1, areaScale: 1,
    swordWaveLevel: 0, maxHpBonus: 0, maxManaBonus: 0, shieldCapBonus: 0, ...baseModifiers,
    equippedRelicIds: [], equippedSpecials: [], elementDamageMult: { ...baseModifiers.elementDamageMult } };
  for (const id of relicsState?.equipped ?? []) {
    const relic = relicsState.owned?.find(r => r.id === id);
    const mods = relic?.modifiers;
    if (!mods) continue;
    result.equippedRelicIds.push(id);
    if (relic.special) result.equippedSpecials.push(relic.special.id);
    for (const key of ['moveSpeedScale', 'cooldownScale', 'manaRegenScale', 'areaScale']) if (Number.isFinite(mods[key])) result[key] = (result[key] ?? 1) * mods[key];
    for (const key of ['maxHpBonus', 'maxManaBonus', 'shieldCapBonus']) if (Number.isFinite(mods[key])) result[key] = (result[key] ?? 0) + mods[key];
    for (const [element, multiplier] of Object.entries(mods.elementDamageMult ?? {})) if (Number.isFinite(multiplier)) result.elementDamageMult[element] = (result.elementDamageMult[element] ?? 1) * multiplier;
  }
  return applyRelicSetModifiers(result, computeRelicSetBonuses(relicsState, RELIC_CATALOG));
}
