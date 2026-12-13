// The same element and description drive inspection, model attachments and combat.
export const ARCHETYPES = Object.freeze({
  shieldbearer: {kind:'rusher', hp:76, name:'裂岩重盾卫', desc:'正面塔盾挡下七成远程伤害和击退。绕到背后，或用重剑震地、过载、折射或单次 26 点伤害击碎塔盾。'},
  'spore-bomber': {kind:'rusher', hp:30, name:'剧毒自爆孢虫', desc:'逼近后闪烁 0.75 秒，在 2.6 米内爆炸并留下蚀雾。提前击杀会引起小范围爆炸。'},
  'spell-weaver': {kind:'ranger', hp:44, name:'灰林织法者', desc:'在远处发射追踪球，可用风术吹偏或用护盾反弹。为附近友军织出 22 点护盾并加速，持续 3 秒。'},
});
export const AFFIX_CATALOG = Object.freeze({
  'fire-wake': {element:'fire', name:'炽焰尾迹', desc:'移动时在身后留下持续 1.8 秒的火痕，每秒造成 5 点伤害。'},
  'meteor-ember': {element:'fire', name:'炽焰陨落', desc:'脚下火环亮起 0.85 秒后，陨火击中环内目标。', interval:5.2},
  'frost-nova': {element:'ice', name:'霜环新星', desc:'释放冰环，对 4.5 米内的目标造成伤害和 1.5 秒冰缓。', interval:5.5},
  'glacial-lance': {element:'ice', name:'玄冰齐射', desc:'向前方同时射出三支高速冰枪。', interval:4.8},
  'storm-chain': {element:'lightning', name:'狂雷链弧', desc:'预警后电击目标，并连锁至周围 4.5 米内的友军。', interval:5},
  'thunder-orb': {element:'lightning', name:'悬雷法球', desc:'放出缓慢巡游的雷球，反复电击附近目标。', interval:6},
  'gale-vortex': {element:'wind', name:'狂岚牵引', desc:'在近身目标脚下生成风涡，向中心牵引 2.5 秒。', interval:5.8},
  'tailwind-haste': {element:'wind', name:'顺风狂躁', desc:'移动加快 28%，攻击间隔缩短 20%。'},
  'void-blink': {element:'space', name:'空间折跃', desc:'受击后折跃至目标侧翼，留下残影脉冲。每 5.5 秒可触发一次。'},
  'prism-mirror': {element:'space', name:'星界棱镜体', desc:'瞄准 0.7 秒后射出一道直线贯穿折光束。', interval:5.5},
  'briar-snare': {element:'plant', name:'荆棘束缚环', desc:'藤环亮起 0.9 秒后收紧，伤害并短暂减缓环内目标。', interval:6},
  'umbral-echo': {element:'shadow', name:'暗影幻影', desc:'生命首次低于一半或死亡时，召出一只可攻击的脆弱幻象，持续 6 秒。'},
});

export const SPECIES_CATALOG = Object.freeze({
  'moss-burrower': { kind: 'rusher', hp: 58, name: '苔岩潜地兽', biome: 'ashwood', desc: '潜地后，目标脚下出现预警。0.7 秒后破土，击退周围敌人。' },
  'root-warden': { kind: 'elite', hp: 105, name: '盘根古树卫', biome: 'autumn', desc: '在目标脚下铺开荆棘，缠住圈内目标 1.1 秒。' },
  'prism-eye': { kind: 'ranger', hp: 46, name: '浮游棱镜眼', biome: 'amethyst', desc: '瞄准后蓄力 0.65 秒，沿锁定的方向射出光束。' },
  'mycelia-broodmother': { kind: 'elite', hp: 96, name: '菌丝共生母虫', biome: 'mycelia', desc: '孵出最多两只幼体。靠近母虫时，它会吐出毒孢。' },
  'shadow-hound': { kind: 'rusher', hp: 52, name: '幽影猎犬', biome: 'amethyst', desc: '跃到目标身后扑咬，留下持续 2.5 秒的暗影蚀痕。' },
  'echo-mimic': { kind: 'ranger', hp: 64, name: '残响拟态魔偶', biome: 'ashwood', desc: '模仿你上次使用的源系，扇形射出三枚飞弹。' },
});

export const MONSTER_CATALOG = Object.freeze({ ...ARCHETYPES, ...SPECIES_CATALOG });

export const BOSS_CATALOG = Object.freeze({
  'sanctum-warden': { id: 'sanctum-warden', name: '古木圣殿巨卫', maxHp: 235, ward: 'magic', phaseTwoTitle: '棘甲狂潮', element: 'plant', hazard: 'plant' },
  'spire-oracle': { id: 'spire-oracle', name: '双塔折光先知', maxHp: 235, ward: 'magic', phaseTwoTitle: '星穹折光矩阵', element: 'space', hazard: 'lightning' },
  'void-sovereign': { id: 'void-sovereign', name: '渊环风暴主宰', maxHp: 245, ward: 'magic', phaseTwoTitle: '裂隙风暴涡流', element: 'wind', hazard: 'shadow' },
  'eclipse-overlord': { id: 'eclipse-overlord', name: '星蚀深渊统领', maxHp: 260, ward: 'overcharge', phaseTwoTitle: '星蚀紫晶湮灭域', element: 'shadow', hazard: 'space' },
});
