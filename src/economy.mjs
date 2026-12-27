/**
 * 灰林前哨 · 长期成长数值表（研究点 / 残骸材料 / 权限）。
 * 所有可调数值集中于此，其余模块只读取，不在别处硬编码。
 */

export const DIFFICULTIES = Object.freeze({
  standard: {id:'standard',label:'轻松漫游',desc:'均衡的灰林探索强度与标准战利品产出；深渊无尽沿用轻松成长节奏',hpMult:1,dmgMult:1,speedMult:1,cooldownMult:1,affixBonusChance:.28,extraMinAffix:0,rewardMult:1},
  hazard: {id:'hazard',label:'险境突变（默认）',desc:'敌军体魄 +35%、进攻加快，部分精锐携带双源系魔法组合；奖励 +30%。深渊开启轻度均衡重构、百分比护盾与首领锁血韧性',hpMult:1.35,dmgMult:1.25,speedMult:1.12,cooldownMult:.88,affixBonusChance:.48,extraMinAffix:0,rewardMult:1.3},
  cataclysm: {id:'cataclysm',label:'灰林灾变',desc:'敌军体魄 +75%、伤害 +50%，常规战斗密集涌现源系魔法组合；奖励 +65%。深渊强化增伤/范围软上限、深层指数成长与首领高压转阶段',hpMult:1.75,dmgMult:1.5,speedMult:1.2,cooldownMult:.78,affixBonusChance:.7,extraMinAffix:1,rewardMult:1.65},
  abyss: {id:'abyss',label:'深渊绝境',desc:'敌军体魄 +125%、伤害 +80%，几乎全员搭载双系复合魔法；奖励 ×2.1。深渊完全体难度：严格软上限、高额深层成长、高频再生盾与高韧性三阶段首领',hpMult:2.25,dmgMult:1.8,speedMult:1.28,cooldownMult:.68,affixBonusChance:1,extraMinAffix:2,rewardMult:2.1},
});

export function scaleReward(reward,key='standard'){
  if(key==='standard')return reward;
  const mult=(DIFFICULTIES[key]??DIFFICULTIES.standard).rewardMult;
  return Object.fromEntries(Object.entries(reward).map(([currency,amount])=>[currency,Math.round(amount*mult)]));
}

/** 四阶权限称号；Tier 0 为尚未取得火种的新来者。 */
export const TIERS = [
  { tier: 0, title: '灰林来客', brief: '进入断墙哨卡觉醒火种，开启 Q 槽与首次研究。' },
  { tier: 1, title: '术式学徒', brief: '法术工坊与 Q 槽开放，可以后台研究自己的魔法。' },
  { tier: 2, title: '复合学者', brief: '复合效果、修改旧魔法与双系融合开放。' },
  { tier: 3, title: '地区守护者', brief: '可进入第四、第五试炼层；通关后开放区域行动与持久世界。' },
  { tier: 4, title: '世界共创者', brief: '研究不再消耗研究点，研究点奖励自动按 1:2 折算为残骸，并开放前哨超限精炼。' },
];

/** Runtime v3 支持的七大源系与六个法术槽。 */
export const ELEMENTS = ['fire', 'wind', 'lightning', 'ice', 'plant', 'space', 'shadow'];
export const ALL_SLOTS = ['q', 'e', '1', '2', '3', '4'];

/** 三种剑的扇面、距离、伤害、击退与破障系数。 */
export const WEAPONS = {
  balanced: { label: '制式长剑', arcDeg: 105, range: 2.75, damage: 10, knockback: .45, cooldown: .32, crateMult: 1 },
  greatsword: { label: '灰林重剑', arcDeg: 165, range: 3.35, damage: 17, knockback: 1.15, cooldown: .58, crateMult: 2 },
  rapier: { label: '流光细剑', arcDeg: 34, range: 4.25, damage: 7.5, knockback: .18, cooldown: .19, crateMult: 1 },
};

/** 权威命中区和本地预测刀光共用同一套招式尺寸。 */
export function swordStrikeShape(p, weapon, dir, dashStrike, finisher) {
  const shape = { arc: weapon.arcDeg, radius: weapon.range, multiplier: p.comboStep === 3 ? 1.4 : 1 };
  if (dashStrike) {
    if (p.weapon === 'rapier') return { ...shape, arc: 30, radius: weapon.range + 2.15, length: weapon.range + 2.35, halfWidth: 1.15, multiplier: 1.85, dashImpactX: p.x + dir.x * 2.4, dashImpactY: p.y + dir.y * 2.4, dashImpactRadius: 1.9 };
    if (p.weapon === 'greatsword') return { ...shape, arc: 185, radius: weapon.range + 1.15, multiplier: 1.75, shoulderBash: true, dashImpactX: p.x + dir.x * 1.6, dashImpactY: p.y + dir.y * 1.6, dashImpactRadius: 2.6 };
    return { ...shape, arc: 190, radius: weapon.range + 1.05, multiplier: 1.65, dashImpactX: p.x + dir.x * 1.6, dashImpactY: p.y + dir.y * 1.6, dashImpactRadius: 2.1 };
  }
  if (!finisher) return shape;
  if (p.weapon === 'greatsword') return { ...shape, finisherKind: 'earth-shatter', impactX: p.x + dir.x * 1.8, impactY: p.y + dir.y * 1.8, impactRadius: 2.35, multiplier: 1.85 };
  if (p.weapon === 'rapier') return { ...shape, finisherKind: 'star-pierce', arc: 58, radius: weapon.range + .9, length: weapon.range + .9, halfWidth: 1.15, multiplier: 1.9 };
  return { ...shape, finisherKind: 'moon-cleave', arc: 270, radius: weapon.range + .55, multiplier: 1.7 };
}

/** 统一据点、实战和工坊的槽位权限；扩展等级依次开放数字槽。 */
export function unlockedSlots(profile = {}) {
  const hasQ=profile.tier>=1||Boolean(profile.sparkAwakened),hasE=profile.tier>=2||Boolean(profile.windAwakened);
  return ALL_SLOTS.filter((slot,i)=>i===0?hasQ:i===1?hasE:hasE&&i-1<=Math.min(4,profile.upgrades?.extraSlots||0));
}
export function slotLockMessage(slot){return slot==='q'?'尚未觉醒火种：进入第一试炼层开放 Q 槽':slot==='e'?'E 槽尚未解锁：进入第二试炼层地下唤醒风之共鸣':'法术槽尚未解锁：先开放 E 槽，再购买数字槽扩展';}

/** Runtime capability tier is distinct from permanent progression rank. */
export const spellTier = (profile={}) => Math.max(profile.tier??0, profile.sparkAwakened?1:0);
export const canResearch = (profile={}, mode='create') => (profile.tier>=1 || mode==='create'&&profile.sparkAwakened) && (!['reforge','fusion'].includes(mode)||profile.tier>=2);

export const ECONOMY = {
  /** 新档案的初始研究点；从旧存档迁移时给更多，保证老玩家直接能爽玩。 */
  initialResearchPoints: 40,
  legacyResearchPoints: 80,
  /** 研究预留：发起时预留，通过验收才结算，失败或取消全额退还（1b 接入）。 */
  researchCost: { create: 10, revise: 6, reforge: 12, fusion: 14 },
  /** Tier 4 起研究免费。 */
  freeResearchTier: 4,
  rpToSalvageRate: 2,
  abyssReroll: { baseCost: 15, stepCost: 10, discountPerLevel: 0.12, minFactor: 0.25, minCost: 4 },
  overclock: {
    resonanceMastery: { label: '全系共鸣精通', desc: '全七系法术与附魔伤害每级提高 4%', step: 0.04, baseCost: 30, stepCost: 20 },
    breakBonus: { label: '破防追伤', desc: '对失衡或破甲目标伤害每级额外提高 6%', step: 0.06, baseCost: 30, stepCost: 20 },
    openingShield: { label: '开局护盾', desc: '进入世界或切换深渊层时获得每级 10 点护盾，护盾上限额外 +6', shieldStep: 10, capStep: 6, baseCost: 25, stepCost: 15 },
    rerollDiscount: { label: '重随折扣', desc: '深渊增幅重随残骸消耗每级降低 12%（最低降至 25%）', step: 0.12, baseCost: 25, stepCost: 20, maxLevel: 7 },
  },
  /** 并行研究槽数量（1b 接入）。 */
  researchSlots: 3,
  rewards: {
    /** 试炼首通奖励；重玩只给少量练习奖励。 */
    trialFirstClear: { T1: { rp: 15, salvage: 5 }, T2: { rp: 20, salvage: 8 }, T3: { rp: 25, salvage: 12 }, T4: { rp: 30, salvage: 16 }, T5: { rp: 35, salvage: 20 } },
    trialReplay: { rp: 2, salvage: 2 },
    /** 区域行动：每恢复一个节点、完成两个节点、三节点全恢复。 */
    raidNode: { rp: 10, salvage: 5 },
    raidSuccess: { rp: 10, salvage: 15 },
    raidFullRestore: { rp: 10, salvage: 10 },
    /** 持久世界中首次点亮一个信标。 */
    beacon: { rp: 8, salvage: 3 },
    /** 击毁回收：任何场景都结算，同一实体只结算一次。 */
    kill: { crate: 1, barrel: 1, rusher: 2, ranger: 2 },
  },
  /** 整备强化（1b 接入）：每级加成与逐级价格。 */
  upgrades: {
    swordWave:{label:'剑气激发模块',description:'Lv.1 长剑第 3 段剑气 / 重剑偏转扩窗与爆炸 / 细剑星芒加速；Lv.2 附魔剑气与全连段偏转强化',step:1,costs:[15,30]},
    swordFinisher:{label:'剑式终结专精',step:1,costs:[20]},
    extraSlots: { label: '共鸣法术槽扩展', step: 1, costs: [15, 25, 40, 60] },
    maxHp: { label: '生命上限', step: 12, costs: [15, 25, 40, 60, 90] },
    maxMana: { label: '魔力上限', step: 12, costs: [15, 25, 40, 60, 90] },
    shieldCap: { label: '护盾容量', step: 8, costs: [20, 35, 55, 80] },
    slotCooldown: { label: '槽位冷却 -10%', step: .1, costs: [30] },
    slotArea: { label: '槽位范围 +15%', step: .15, costs: [30] },
  },
};

/** 取得某权限的称号信息。 */
export const tierInfo = tier => TIERS[Math.max(0, Math.min(4, tier | 0))];

/**
 * 计算左上角权限卡片动态说明（区分 Tier 3 阶段下的 T4/T5 通关进度与 Tier 4 晋升途径）。
 * @param {object} profile 玩家档案快照
 * @returns {string} 权限卡片简介文案
 */
export function tierBriefFor(profile = {}) {
  const tier = profile?.tier ?? 0;
  if (tier === 3) {
    const trials = profile?.trials || {};
    if (trials.T5?.cleared) {
      return '五阶试炼已全部通关，区域行动、深渊螺旋与持久世界已开放；通关随机区域行动（7 房）或击败深渊螺旋第 5 层首领可晋升 Tier 4（世界共创者）。';
    }
    if (trials.T4?.cleared) {
      return '第四试炼层已通关，可进入第五试炼层；通关后开放区域行动、深渊螺旋与持久世界（首通区域行动或深渊第 5 层首领晋升 Tier 4）。';
    }
    return '可进入第四、第五试炼层；通关 T5 后开放区域行动、深渊螺旋与持久世界，首通区域行动或击败深渊第 5 层首领可晋升 Tier 4。';
  }
  return tierInfo(tier).brief;
}

/** 法术工坊 2.0 战术灵感词条卡片（支持点选组合与自由描述混写）。 */
export const INSPIRATION_TAGS = [
  { id: 'pull', label: '聚怪牵引', prompt: '向目标位置生成旋风或牵引力场，将周围敌人向中心拉拢并打断蓄力。' },
  { id: 'spread', label: '印记传染', prompt: '给命中目标附加元素状态印记，并在存续期间引爆剩余伤害或向周围扩散。' },
  { id: 'counter', label: '破盾反击', prompt: '为自身展开护盾吸收伤害，受击或展开时向周围释放爆发震开近身敌人。' },
  { id: 'lob', label: '高台抛射', prompt: '向目标点发射带重力抛物线的火弹，落地命中地面时触发范围爆发。' },
  { id: 'decoy', label: '诱饵石像', prompt: '在目标位置召唤具生命值与实体阻挡的诱饵图腾，吸引周围敌人仇恨并从图腾锚点协同释放反击。' },
  { id: 'gust', label: '吹散孢雾', prompt: '发射高速贯穿风刃并伴随定向推风，清理路径上的障碍与敌群。' },
  { id: 'charm', label: '魅惑内斗', prompt: '对前方敌人施加魅惑咒印，使其短暂倒戈攻击同伴。' },
  { id: 'volatile', label: '尸爆传染', prompt: '对敌人施加亡语尸爆与瘟疫印记，倒下时炸伤并传染周围敌军。' },
  { id: 'buff-echo', label: '双重施法', prompt: '为自身施加双重施法增益，施放后自动触发延迟回响再次施法。' },
  { id: 'buff-chrono', label: '子弹时间', prompt: '为自身开启子弹时间增益，短暂放缓敌军行动与弹幕速度。' },
  { id: 'buff-stack', label: '击杀叠层', prompt: '为自身施加噬魂叠层增益，本局每次击杀敌人可逐步提升法术伤害。' },
  { id: 'buff-rewind', label: '时光回溯', prompt: '为自身记录时光锚点，到期或濒死时自动回溯位置并恢复状态。' },
  { id: 'buff-clone', label: '镜像残影', prompt: '为自身唤出镜像残影增益，施放进攻法术时残影同步协作发射。' },
  { id: 'buff-levitate', label: '浮空御风', prompt: '为自身施加浮空御风增益，短时间内免疫减速与定身并提升机动性。' },
];

/** 三步造法罗盘；hint 仅用于界面边界提示，prompt 用于填入输入框表达纯粹战术意图。 */
export const SPELL_COMPASS = {
  sources: ELEMENTS.map((id, i) => ({ id, label: ['炽焰', '狂岚', '狂雷', '玄冰', '植物', '空间', '暗影'][i] })),
  forms: [
    { id: 'projectile', label: '飞弹弹幕', hint: '发射可控元素弹体，支持贯穿、抛物线投射与落地触发后续效果。', prompt: '发射可控元素弹体，支持贯穿、重力抛射或命中触发后续效果。' },
    { id: 'beam', label: '线性光束', hint: '沿可见直线瞬间击中路径目标，实体墙体与楼板会截断光束。', prompt: '沿瞄准方向释放瞬发贯穿光束，击中路径上的敌人并附带冲击推力。' },
    { id: 'burst', label: '定点爆发', hint: '在可见落点或碰撞锚点触发范围爆发，可配冲击震退或聚拢。', prompt: '在落点引爆范围冲击，对周围敌人造成元素爆发与震退或聚拢效果。' },
    { id: 'field', label: '持续领域', hint: '展开持续伤害或牵引领域，可随战况牵引移动（二阶权限解锁）。', prompt: '在目标区域展开持续元素领域，周期伤害敌人并支持旋涡牵引与动态跟随。' },
    { id: 'decoy', label: '图腾造物', hint: '在落点立起可受击、可阻路的诱饵图腾，可作独立施法锚点（二阶权限解锁）。', prompt: '在战场落点立起可受击、可阻路的诱饵图腾，吸引敌军并从图腾位置中继施法。' },
    { id: 'shield-shift', label: '护身与闪现', hint: '展开吸收护盾或向同层可达支撑面瞬移/无敌冲刺（二阶权限解锁）。', prompt: '展开护盾保护自身，并向目标方向闪现或无敌冲刺调整站位。' },
  ],
  tags: INSPIRATION_TAGS,
  boundary: '法术威力随权限阶级与魔力预算而定，受射程与实心墙体、楼板阻挡；不支持无限召唤或永久改写地形。',
  examples: ['狂岚 × 持续领域 × 聚怪牵引', '炽焰 × 飞弹弹幕 × 高台抛射', '植物 × 图腾造物 × 诱饵石像'],
};
