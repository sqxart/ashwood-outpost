/** 前后端共享的实体能力表；既有实体与阶段 4B / 4C 预登记实体使用同一模式。 */
export const ENTITY_KINDS = Object.freeze({
  rusher: { team: 'enemy', enemy: true, persist: true, solid: false, pickable: true, otherFloorTarget: true, ghostable: true, revealRule: 'vision', salvage: true, ai: 'rusher' },
  ranger: { team: 'enemy', enemy: true, persist: true, solid: false, pickable: true, otherFloorTarget: true, ghostable: true, revealRule: 'vision', salvage: true, ai: 'ranger' },
  elite: { team: 'enemy', enemy: true, persist: true, solid: false, pickable: true, otherFloorTarget: true, ghostable: true, revealRule: 'vision', salvage: false, ai: 'elite' },
  crate: { team: 'neutral', enemy: false, persist: true, solid: true, pickable: true, otherFloorTarget: true, ghostable: false, revealRule: 'always', salvage: true, ai: null },
  barrel: { team: 'neutral', enemy: false, persist: true, solid: true, pickable: true, otherFloorTarget: true, ghostable: false, revealRule: 'always', salvage: true, ai: null },
  beacon: { team: 'hero', enemy: false, persist: true, solid: true, pickable: false, otherFloorTarget: true, ghostable: false, revealRule: 'always', salvage: false, ai: null },
  decoy: { team: 'hero', enemy: false, persist: false, solid: true, pickable: false, otherFloorTarget: false, ghostable: false, revealRule: 'always', salvage: false, ai: null },
  tree: { team: 'neutral', enemy: false, persist: false, solid: true, pickable: false, otherFloorTarget: false, ghostable: false, revealRule: 'always', salvage: false, ai: null },
  rock: { team: 'neutral', enemy: false, persist: false, solid: true, pickable: false, otherFloorTarget: false, ghostable: false, revealRule: 'always', salvage: false, ai: null },
  companion: { team: 'hero', enemy: false, persist: false, solid: false, pickable: false, otherFloorTarget: false, ghostable: false, revealRule: 'always', salvage: false, ai: 'companion' },
  'spore-nest': { team: 'enemy', enemy: true, persist: true, solid: true, pickable: true, otherFloorTarget: true, ghostable: true, revealRule: 'vision', salvage: false, ai: 'nest' },
  defector: { team: 'enemy', enemy: true, persist: true, solid: false, pickable: true, otherFloorTarget: true, ghostable: true, revealRule: 'vision', salvage: false, ai: 'defector' },
  'plant-pad': { team: 'neutral', enemy: false, persist: true, solid: false, pickable: false, otherFloorTarget: false, ghostable: false, revealRule: 'always', salvage: false, ai: null },
  'wind-turbine': { team: 'neutral', enemy: false, persist: true, solid: false, pickable: false, otherFloorTarget: false, ghostable: false, revealRule: 'always', salvage: false, ai: null },
  'refract-prism': { team: 'neutral', enemy: false, persist: true, solid: false, pickable: false, otherFloorTarget: false, ghostable: false, revealRule: 'always', salvage: false, ai: null },
  'gale-rift': { team: 'neutral', enemy: false, persist: true, solid: false, pickable: false, otherFloorTarget: false, ghostable: false, revealRule: 'always', salvage: false, ai: null },
  'mana-cluster': { team: 'neutral', enemy: false, persist: true, solid: false, pickable: false, otherFloorTarget: false, ghostable: false, revealRule: 'always', salvage: false, ai: null },
  'trial-stele': { team: 'neutral', enemy: false, persist: true, solid: true, pickable: false, otherFloorTarget: false, ghostable: false, revealRule: 'always', salvage: false, ai: null },
  'bridge-gate': { team: 'neutral', enemy: false, persist: true, solid: true, pickable: false, otherFloorTarget: false, ghostable: false, revealRule: 'always', salvage: false, ai: null },
  'lightning-rod': { team: 'neutral', enemy: false, persist: true, solid: true, pickable: true, otherFloorTarget: true, ghostable: false, revealRule: 'always', salvage: false, ai: null },
  'frost-jar': { team: 'neutral', enemy: false, persist: true, solid: true, pickable: true, otherFloorTarget: true, ghostable: false, revealRule: 'always', salvage: false, ai: null },
  'shadow-core': { team: 'enemy', enemy: false, persist: true, solid: true, pickable: true, otherFloorTarget: true, ghostable: true, revealRule: 'vision', salvage: false, ai: null },
  'autumn-slipstream': { team: 'neutral', enemy: false, persist: true, solid: false, pickable: false, otherFloorTarget: false, ghostable: false, revealRule: 'always', salvage: false, ai: null },
  'leaf-wall': { team: 'neutral', enemy: false, persist: true, solid: true, pickable: true, otherFloorTarget: true, ghostable: false, revealRule: 'always', salvage: false, ai: null },
  'bounce-cap': { team: 'neutral', enemy: false, persist: true, solid: false, pickable: false, otherFloorTarget: false, ghostable: false, revealRule: 'always', salvage: false, ai: null },
  'dew-orb': { team: 'neutral', enemy: false, persist: true, solid: false, pickable: false, otherFloorTarget: false, ghostable: false, revealRule: 'always', salvage: false, ai: null },
  'amethyst-column': { team: 'neutral', enemy: false, persist: true, solid: true, pickable: true, otherFloorTarget: true, ghostable: false, revealRule: 'always', salvage: false, ai: null },
  // 母体孢囊可被跨层瞄准和揭露，但不加入敌方 AI；奇观默认不阻挡移动。
  'brood-sac': { team: 'enemy', enemy: false, persist: true, solid: false, pickable: true, otherFloorTarget: true, ghostable: true, revealRule: 'vision', salvage: false, ai: null },
});
for (const meta of Object.values(ENTITY_KINDS)) Object.freeze(meta);

// 遗迹锚点与野外机关共用初始属性。
export const ecologyDefaults = {
  'autumn-slipstream': { name: '秋林顺风带', radius: 4.5 },
  'leaf-wall': { name: '落叶墙', hp: 12, maxHp: 12 },
  'bounce-cap': { name: '弹跳巨伞菇', radius: 2 },
  'dew-orb': { name: '回魔露珠', radius: 1.8 },
  'amethyst-column': { name: '天然晶柱', radius: .75, hp: 60, maxHp: 60 },
};

/** 查询已登记类型；未知类型不继承对象原型上的属性。 */
export const entityMeta = kind => Object.hasOwn(ENTITY_KINDS, kind) ? ENTITY_KINDS[kind] : undefined;
/** 仅显式登记为敌人的类型加入敌方模拟。 */
export const isEnemyKind = kind => entityMeta(kind)?.enemy === true;
/** 敌人和持久实体由运行时及区块存档共同管理。 */
export const isDynamicKind = kind => { const meta = entityMeta(kind); return meta?.enemy === true || meta?.persist === true; };
/** 非持久化的中立实心实体构成静态障碍，排除友方诱饵。 */
export const isStaticObstacleKind = kind => { const meta = entityMeta(kind); return meta?.team === 'neutral' && meta.solid === true && meta.persist === false; };
/** 查询类型是否参与实体碰撞，存活与时效由调用处判断。 */
export const isSolidObstacleKind = kind => entityMeta(kind)?.solid === true;
/** 查询类型是否允许鼠标直接拾取。 */
export const isPickableKind = kind => entityMeta(kind)?.pickable === true;
/** 查询类型是否显示为跨层目标。 */
export const isOtherFloorTargetKind = kind => entityMeta(kind)?.otherFloorTarget === true;
/** 查询类型是否允许在高层剖切时显示半透明轮廓。 */
export const isGhostableKind = kind => entityMeta(kind)?.ghostable === true;
/** 查询类型是否受视线与迷雾感知半径限制。 */
export const isVisionHiddenKind = kind => entityMeta(kind)?.revealRule === 'vision';
