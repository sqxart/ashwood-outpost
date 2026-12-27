// The same element and description drive inspection, model attachments and combat.
export const ARCHETYPES = Object.freeze({
  shieldbearer: {kind:'rusher', hp:76, name:'裂岩重盾卫', desc:'正面塔盾挡下七成远程伤害和击退。绕到背后，或用重剑震地、过载、折射或单次 26 点伤害击碎塔盾。', shortTip:'正面塔盾挡七成远程；绕后或重击26点破盾。'},
  'spore-bomber': {kind:'rusher', hp:30, name:'剧毒自爆孢虫', desc:'逼近后闪烁 0.75 秒，在 2.6 米内爆炸并留下蚀雾。提前击杀会引起小范围爆炸。', shortTip:'贴脸闪烁0.75秒自爆留毒；远程点杀避雾。'},
  'spell-weaver': {kind:'ranger', hp:44, name:'灰林织法者', desc:'在远处发射追踪球，可用风术吹偏或用护盾反弹。为附近友军织出 22 点护盾并加速，持续 3 秒。', shortTip:'发追踪球并给友军套盾加速；吹偏或集火。'},
});
export const AFFIX_CATALOG = Object.freeze({
  'fire-wake': {element:'fire', name:'炽焰尾迹', desc:'移动时在身后留下持续 1.8 秒的火痕，每秒造成 5 点伤害。', shortTip:'移动留1.8秒灼烧火痕；避开它走过的路径。'},
  'meteor-ember': {element:'fire', name:'炽焰陨落', desc:'脚下火环亮起 0.85 秒后，陨火击中环内目标。', interval:5.2, shortTip:'脚下火环0.85秒后坠火；亮圈时马上移出。'},
  'frost-nova': {element:'ice', name:'霜环新星', desc:'释放冰环，对 4.5 米内的目标造成伤害和 1.5 秒冰缓。', interval:5.5, shortTip:'放4.5米冰环伤害并冰缓；见起手拉开距离。'},
  'glacial-lance': {element:'ice', name:'玄冰齐射', desc:'向前方同时射出三支高速冰枪。', interval:4.8, shortTip:'向前齐射三支高速冰枪；横向走位躲开弹道。'},
  'storm-chain': {element:'lightning', name:'狂雷链弧', desc:'预警后电击目标，并连锁至周围 4.5 米内的友军。', interval:5, shortTip:'预警电击并连锁4.5米目标；分散站位避开。'},
  'thunder-orb': {element:'lightning', name:'悬雷法球', desc:'放出缓慢巡游的雷球，反复电击附近目标。', interval:6, shortTip:'放慢速巡游雷球持续电击；远离球体移动路线。'},
  'gale-vortex': {element:'wind', name:'狂岚牵引', desc:'在近身目标脚下生成风涡，向中心牵引 2.5 秒。', interval:5.8, shortTip:'脚下生风涡牵引2.5秒；反向冲刺脱离中心。'},
  'tailwind-haste': {element:'wind', name:'顺风狂躁', desc:'移动加快 28%，攻击间隔缩短 20%。', shortTip:'移速加快且攻击更密；用冰缓定身或拉距控。'},
  'void-blink': {element:'space', name:'空间折跃', desc:'受击后折跃至目标侧翼，留下残影脉冲。每 5.5 秒可触发一次。', shortTip:'受击折跃侧翼留脉冲；盯准侧方跟进输出。'},
  'prism-mirror': {element:'space', name:'星界棱镜体', desc:'瞄准 0.7 秒后射出一道直线贯穿折光束。', interval:5.5, shortTip:'瞄准0.7秒射贯穿光束；侧移躲开直线。'},
  'briar-snare': {element:'plant', name:'荆棘束缚环', desc:'藤环亮起 0.9 秒后收紧，伤害并短暂减缓环内目标。', interval:6, shortTip:'藤环0.9秒后收紧减速；亮起时迅速走出圈。'},
  'umbral-echo': {element:'shadow', name:'暗影幻影', desc:'生命首次低于一半或死亡时，召出一只可攻击的脆弱幻象，持续 6 秒。', shortTip:'半血或死后召脆弱幻象；留心补刀或范围清。'},
  'mana-leech': {element:'space', name:'噬魔虹吸', desc:'6 米内每秒吸走你 2 点魔力。击杀后炸出魔力与极速光球，靠近即可回魔并缩短施法冷却。', shortTip:'6米内吸魔；击杀掉回魔加速球，尽快拾取。'},
  'vengeance-link': {element:'lightning', name:'共命法链', desc:'与附近一名同伴共担单体伤害，各承受一部分。范围法术会引发共鸣，链上目标额外受伤。', shortTip:'与同伴分摊单体伤；用范围法术炸共鸣增伤。'},
  'spell-thief': {element:'shadow', name:'窃法回响', desc:'被法术击中时窃取该源系，3 秒后在你当时的位置回放一次较弱的同系爆发，预警圈亮起时离开即可。', shortTip:'窃源系3秒后原地回放；亮预警圈时立即挪开。'},
});
/** V5.8 新词缀不进入旧版随机词缀牌池，避免已有种子抽到不同组合；由遭遇导演按阵型单独发放。 */
export const V58_AFFIX_IDS = Object.freeze(['mana-leech', 'vengeance-link', 'spell-thief']);

export const SPECIES_CATALOG = Object.freeze({
  'moss-burrower': { kind: 'rusher', hp: 58, name: '苔岩潜地兽', biome: 'ashwood', desc: '潜地后，目标脚下出现预警。0.7 秒后破土，击退周围敌人。', shortTip: '潜地0.7秒后破土击退；见预警圈立刻侧移。' },
  'root-warden': { kind: 'elite', hp: 105, name: '盘根古树卫', biome: 'autumn', desc: '在目标脚下铺开荆棘，缠住圈内目标 1.1 秒。', shortTip: '脚下生荆棘定身1.1秒；蓄圈时提前撤出。' },
  'prism-eye': { kind: 'ranger', hp: 46, name: '浮游棱镜眼', biome: 'amethyst', desc: '瞄准后蓄力 0.65 秒，沿锁定的方向射出光束。', shortTip: '蓄力0.65秒射锁定光束；横移绕开准星。' },
  'mycelia-broodmother': { kind: 'elite', hp: 96, name: '菌丝共生母虫', biome: 'mycelia', desc: '孵出最多两只幼体。靠近母虫时，它会吐出毒孢。', shortTip: '孵两只幼体且近身吐毒孢；拉距远程优先打。' },
  'shadow-hound': { kind: 'rusher', hp: 52, name: '幽影猎犬', biome: 'amethyst', desc: '跃到目标身后扑咬，留下持续 2.5 秒的暗影蚀痕。', shortTip: '跃至身后扑咬留2.5秒蚀痕；防背袭快移。' },
  'echo-mimic': { kind: 'ranger', hp: 64, name: '残响拟态魔偶', biome: 'ashwood', desc: '模仿你上次使用的源系，扇形射出三枚飞弹。', shortTip: '仿上次元素射三枚扇形弹；换系或拉开躲缝。' },
});

export const MONSTER_CATALOG = Object.freeze({ ...ARCHETYPES, ...SPECIES_CATALOG });

export const BOSS_CATALOG = Object.freeze({
  'sanctum-warden': { id: 'sanctum-warden', name: '古木圣殿巨卫', maxHp: 235, ward: 'magic', phaseTwoTitle: '棘甲狂潮', element: 'plant', hazard: 'plant' },
  'spire-oracle': { id: 'spire-oracle', name: '双塔折光先知', maxHp: 235, ward: 'magic', phaseTwoTitle: '星穹折光矩阵', element: 'space', hazard: 'lightning' },
  'void-sovereign': { id: 'void-sovereign', name: '渊环风暴主宰', maxHp: 245, ward: 'magic', phaseTwoTitle: '裂隙风暴涡流', element: 'wind', hazard: 'shadow' },
  'eclipse-overlord': { id: 'eclipse-overlord', name: '星蚀深渊统领', maxHp: 260, ward: 'overcharge', phaseTwoTitle: '星蚀紫晶湮灭域', element: 'shadow', hazard: 'space' },
});
