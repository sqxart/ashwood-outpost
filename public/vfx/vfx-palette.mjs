/**
 * 《灰林前哨》可复用 3D 特效语义调色与配置表
 * 与服务端 ELEMENT_COLORS、Snapshot v3（telegraph / refract-beam / resonance）及七大源系严格对齐。
 */

/** 七大源系与特殊实体光效的标准化配置（供 Shader、粒子与后处理共用） */
export const ELEMENT_PROFILES = Object.freeze({
  fire: {
    key: 'fire',
    label: '炽焰',
    baseHex: 0xff6b24,
    coreHex: 0xffca6b,
    rimHex: 0x7a1e0b,
    hdrBoost: 2.05,
    fieldVariant: 0,
    particleGravity: -2.4, // 负重力形成火星上升浮力
    particleDrag: 1.6,
    particleScale: 0.11,
  },
  wind: {
    key: 'wind',
    label: '狂岚',
    baseHex: 0x38cbbd,
    coreHex: 0x9efcf0,
    rimHex: 0x1b5954,
    hdrBoost: 1.85,
    fieldVariant: 1,
    particleGravity: -1.1,
    particleDrag: 0.9,
    particleScale: 0.1,
  },
  lightning: {
    key: 'lightning',
    label: '狂雷',
    baseHex: 0x9b6eff,
    coreHex: 0xdfc7ff,
    rimHex: 0x3b1e8c,
    hdrBoost: 2.35,
    fieldVariant: 2,
    particleGravity: 3.5,
    particleDrag: 2.2,
    particleScale: 0.09,
  },
  ice: {
    key: 'ice',
    label: '玄冰',
    baseHex: 0x45bfff,
    coreHex: 0xbaf0ff,
    rimHex: 0x194d70,
    hdrBoost: 1.9,
    fieldVariant: 3,
    particleGravity: 4.8,
    particleDrag: 1.2,
    particleScale: 0.12,
  },
  plant: {
    key: 'plant',
    label: '植物',
    baseHex: 0x62b83b,
    coreHex: 0xc2f593,
    rimHex: 0x224a1b,
    hdrBoost: 1.75,
    fieldVariant: 4,
    particleGravity: -0.9,
    particleDrag: 1.8,
    particleScale: 0.105,
  },
  space: {
    key: 'space',
    label: '空间',
    baseHex: 0x5274ff,
    coreHex: 0xb0c6ff,
    rimHex: 0x1c2873,
    hdrBoost: 2.25,
    fieldVariant: 5,
    particleGravity: -0.3,
    particleDrag: 1.5,
    particleScale: 0.11,
  },
  shadow: {
    key: 'shadow',
    label: '暗影',
    baseHex: 0x9442bd,
    coreHex: 0xe3a8ff,
    rimHex: 0x2a103d,
    hdrBoost: 2.0,
    fieldVariant: 6,
    particleGravity: -0.6,
    particleDrag: 1.4,
    particleScale: 0.115,
  },
  thorn: {
    key: 'thorn',
    label: '棘刺',
    baseHex: 0xf24674,
    coreHex: 0xffadc4,
    rimHex: 0x63132b,
    hdrBoost: 1.95,
    fieldVariant: 4,
    particleGravity: 3.8,
    particleDrag: 1.4,
    particleScale: 0.1,
  },
  glimmer: {
    key: 'glimmer',
    label: '微光',
    baseHex: 0xf0d800,
    coreHex: 0xfff899,
    rimHex: 0x80630b,
    hdrBoost: 1.9,
    fieldVariant: 5,
    particleGravity: -1.4,
    particleDrag: 1.7,
    particleScale: 0.095,
  },
  neutral: {
    key: 'neutral',
    label: '无属性',
    baseHex: 0x74d4e6,
    coreHex: 0xdcfaff,
    rimHex: 0x254d59,
    hdrBoost: 1.85,
    fieldVariant: 5,
    particleGravity: 2.0,
    particleDrag: 1.5,
    particleScale: 0.09,
  },
});

/** 从任意效果/法术节点解析规范化的源系视觉档案 */
export function resolveElementProfile(element, fallback = 'fire') {
  if (element && Object.hasOwn(ELEMENT_PROFILES, element)) {
    return ELEMENT_PROFILES[element];
  }
  return ELEMENT_PROFILES[fallback] || ELEMENT_PROFILES.fire;
}

/** 兼顾旧版 ELEMENT_COLORS 十六进制字典导出 */
export const COMPAT_ELEMENT_COLORS = Object.freeze({
  fire: ELEMENT_PROFILES.fire.baseHex,
  wind: ELEMENT_PROFILES.wind.baseHex,
  lightning: ELEMENT_PROFILES.lightning.baseHex,
  ice: ELEMENT_PROFILES.ice.baseHex,
  plant: ELEMENT_PROFILES.plant.baseHex,
  space: ELEMENT_PROFILES.space.baseHex,
  shadow: ELEMENT_PROFILES.shadow.baseHex,
});

/**
 * 声明式效果路由规范：
 * 将服务端所有 21 种 combat.effects 统一映射为持续网格或本地边沿脉冲预设，
 * 未来新增技能或圣物事件仅需扩展此映射表，无需修改底层渲染器。
 */
export const EFFECT_KIND_SPECS = Object.freeze({
  // 持久态 / 实体同步类（对应 spellMeshes 生命周期）
  bolt: { category: 'persistent', renderer: 'projectile' },
  field: { category: 'persistent', renderer: 'field' },
  beam: { category: 'persistent', renderer: 'beam' },
  'refract-beam': { category: 'persistent', renderer: 'beam', isRefract: true },
  telegraph: { category: 'persistent', renderer: 'telegraph' },
  marker: { category: 'persistent', renderer: 'marker' },
  slash: { category: 'persistent', renderer: 'slash' },
  resonance: { category: 'persistent', renderer: 'shockwave', dualRing: true, shake: 0.09 },
  overcharge: { category: 'persistent', renderer: 'shockwave', burstParticles: 18, shake: 0.07 },

  // 瞬发态 / 边沿一次触发类（进入即播，自带平滑拖尾与粒子爆散）
  burst: { category: 'oneshot', renderer: 'shockwave', burstParticles: 16, shake: 0.05 },
  parry: { category: 'oneshot', renderer: 'shockwave', elementOverride: 'glimmer', burstParticles: 20 },
  landing: { category: 'oneshot', renderer: 'shockwave', burstParticles: 10, dust: true },
  cast: { category: 'oneshot', renderer: 'castRune', burstParticles: 8 },
  arc: { category: 'oneshot', renderer: 'arcStrike', burstParticles: 10 },
  hit: { category: 'oneshot', renderer: 'impactSpark', burstParticles: 10 },
  hurt: { category: 'oneshot', renderer: 'impactSpark', elementOverride: 'thorn', burstParticles: 12, shake: 0.11 },
  wind: { category: 'oneshot', renderer: 'windPulse', elementOverride: 'wind', burstParticles: 12 },
  defeat: { category: 'oneshot', renderer: 'defeatBurst', burstParticles: 24, shake: 0.08 },
  explosion: { category: 'oneshot', renderer: 'explosionBlast', elementOverride: 'fire', burstParticles: 30, shake: 0.16 },
  'titan-aegis': { category: 'oneshot', renderer: 'shieldPulse', elementOverride: 'glimmer', burstParticles: 20 },
  shield: { category: 'oneshot', renderer: 'shieldPulse', elementOverride: 'space', burstParticles: 8 },
  muzzle: { category: 'oneshot', renderer: 'muzzleFlash', burstParticles: 5 },
  spark: { category: 'oneshot', renderer: 'impactSpark', elementOverride: 'fire', burstParticles: 8 },
  dash: { category: 'oneshot', renderer: 'dashAfterimage', elementOverride: 'wind', burstParticles: 10 },
  supply: { category: 'oneshot', renderer: 'supplyAbsorb', elementOverride: 'plant', burstParticles: 8 },
});
