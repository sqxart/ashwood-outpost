import { ELEMENTS } from './economy.mjs';

export const HERO_BUFF_KINDS = Object.freeze([
  'empower', 'haste', 'rapid', 'manaRegen', 'area',
  'regen', 'lifesteal', 'ward', 'thorns', 'undying',
  'chrono', 'stealth', 'overdrive', 'echo', 'multishot',
  'homing', 'ricochet', 'bloodpact', 'phase', 'stack',
  'rewind', 'clone', 'absorb', 'prism', 'auraRepel',
  'levitate', 'fortune',
]);

const BUFF_KIND_SET = new Set(HERO_BUFF_KINDS);

/** 每种增益的常规 / 禁忌数值区间、默认值与基础预算系数。 */
export const HERO_BUFF_SPECS = Object.freeze({
  empower:   { label: '增伤',     min: 0.1,  max: 2.0,  fMax: 10,   def: 0.35, cost: 28 },
  haste:     { label: '迅捷',     min: 0.1,  max: 1.5,  fMax: 4,    def: 0.4,  cost: 16 },
  rapid:     { label: '极速',     min: 0.1,  max: 0.75, fMax: 0.9,  def: 0.35, cost: 26 },
  manaRegen: { label: '回魔潮汐', min: 0.5,  max: 12,   fMax: 50,   def: 4,    cost: 1.6 },
  area:      { label: '范围扩张', min: 0.15, max: 1.5,  fMax: 4,    def: 0.45, cost: 18 },
  regen:     { label: '生命再生', min: 0.5,  max: 8,    fMax: 40,   def: 2.5,  cost: 2.2 },
  lifesteal: { label: '嗜血吸血', min: 0.05, max: 0.5,  fMax: 1.5,  def: 0.18, cost: 40 },
  ward:      { label: '坚毅减伤', min: 0.1,  max: 0.7,  fMax: 0.92, def: 0.35, cost: 28 },
  thorns:    { label: '荆棘反伤', min: 0.2,  max: 2.0,  fMax: 10,   def: 0.8,  cost: 14 },
  undying:   { label: '名刀免死', min: 1,    max: 1,    fMax: 1,    def: 1,    cost: 20 },
  chrono:    { label: '子弹时间', min: 0.2,  max: 0.75, fMax: 0.9,  def: 0.45, cost: 26 },
  stealth:   { label: '幽灵隐身', min: 0.2,  max: 1.5,  fMax: 5,    def: 0.6,  cost: 18 },
  overdrive: { label: '剑意霸体', min: 1,    max: 3,    fMax: 3,    def: 2,    cost: 12 },
  echo:      { label: '双重施法', min: 0.3,  max: 1.0,  fMax: 2.0,  def: 0.6,  cost: 30 },
  multishot: { label: '弹幕分裂', min: 1,    max: 3,    fMax: 6,    def: 2,    cost: 16 },
  homing:    { label: '全弹制导', min: 6,    max: 12,   fMax: 24,   def: 10,   cost: 1.2 },
  ricochet:  { label: '弹壁反弹', min: 1,    max: 5,    fMax: 12,   def: 3,    cost: 6 },
  bloodpact: { label: '血祭狂战', min: 0.2,  max: 1.5,  fMax: 5,    def: 0.65, cost: 18 },
  phase:     { label: '闪避留痕', min: 4,    max: 18,   fMax: 60,   def: 8,    cost: 1.4 },
  stack:     { label: '噬魂叠层', min: 0.02, max: 0.25, fMax: 2,    def: 0.05, cost: 24 },
  rewind:    { label: '时光回溯', min: 1,    max: 1,    fMax: 1,    def: 1,    cost: 24 },
  clone:     { label: '镜像残影', min: 0.3,  max: 1.2,  fMax: 3,    def: 0.65, cost: 28 },
  absorb:    { label: '吸伤反爆', min: 0.4,  max: 1.5,  fMax: 4,    def: 0.9,  cost: 22 },
  prism:     { label: '万象共鸣', min: 1,    max: 1,    fMax: 1,    def: 1,    cost: 24 },
  auraRepel: { label: '斥力弹反', min: 0.5,  max: 2.0,  fMax: 4,    def: 1.0,  cost: 22 },
  levitate:  { label: '浮空御风', min: 1,    max: 1,    fMax: 1,    def: 1,    cost: 18 },
  fortune:   { label: '丰饶寻宝', min: 1.5,  max: 3.0,  fMax: 5,    def: 2.0,  cost: 14 },
});

export const FORBIDDEN_POWER_BUDGET = 999999;
export const REGULAR_STACK_CAP = 50;

/**
 * 统一计算单次施法功率预算：
 * - 未带 budgetVersion（或 1）且非禁忌：保持历史 `manaCost * 2`；
 * - budgetVersion >= 2（常规弹性）：`manaCost * 3.5 + max(0, cooldown - 6) * 8`；
 * - forbidden（禁忌工坊）：解除功率预算上限（999999）。
 */
export function computeSpellPowerBudget(skill, overcharged = false) {
  if (skill?.forbidden === true) return FORBIDDEN_POWER_BUDGET;
  const mana = Number(skill?.manaCost) || 0;
  const cd = Number(skill?.cooldown) || 0;
  const base = Number(skill?.budgetVersion) >= 2
    ? mana * 3.5 + Math.max(0, cd - 6) * 8
    : mana * 2;
  return base * (overcharged ? 1.35 : 1);
}

/** 校验并计算 buff 消耗（禁忌模式恒返回 0）。 */
export function resolveBuffSpec(op, { forbidden = false } = {}) {
  const kind = op?.kind;
  if (typeof kind !== 'string' || !BUFF_KIND_SET.has(kind)) {
    throw new Error(`未知自身增益类型：${String(kind)}`);
  }
  const spec = HERO_BUFF_SPECS[kind];
  const maxDur = forbidden ? 120 : 30;
  const duration = op.duration === undefined ? (forbidden ? 20 : 12) : Number(op.duration);
  if (!Number.isFinite(duration) || duration < 0.5 || duration > maxDur) {
    throw new Error(`增益持续时间超出范围0.5—${maxDur}`);
  }
  const maxAmt = forbidden ? spec.fMax : spec.max;
  const rawAmt = op.amount === undefined ? spec.def : Number(op.amount);
  if (!Number.isFinite(rawAmt) || rawAmt < spec.min || rawAmt > maxAmt) {
    throw new Error(`${spec.label}强度超出范围${spec.min}—${maxAmt}`);
  }
  const element = ELEMENTS.includes(op.element) ? op.element : null;
  const durFactor = 0.5 + Math.min(duration, 30) * 0.04;
  const cost = forbidden ? 0 : +(rawAmt * spec.cost * durFactor).toFixed(2);
  const stackCap = kind === 'stack'
    ? (forbidden ? null : Math.max(10, Math.min(REGULAR_STACK_CAP, Math.round(Number(op.maxStacks) || REGULAR_STACK_CAP))))
    : null;
  return { kind, label: spec.label, amount: rawAmt, duration, element, cost, stackCap };
}

/** 同类增益取较高强度并刷新持续时间，避免多槽乘区失控。 */
export function applyHeroBuff(player, time, spec, meta = {}) {
  const buffs = (player.buffs ??= {});
  const prev = buffs[spec.kind];
  const active = prev && prev.until > time;
  const amount = active ? Math.max(prev.amount, spec.amount) : spec.amount;
  const until = active ? Math.max(prev.until, time + spec.duration) : time + spec.duration;
  const entry = {
    kind: spec.kind,
    label: spec.label,
    amount,
    until,
    ...(spec.element ? { element: spec.element } : active && prev.element ? { element: prev.element } : {}),
    ...(meta.abilityId ? { abilityId: meta.abilityId } : {}),
    ...(meta.forbidden ? { forbidden: true } : {}),
    ...(spec.kind === 'stack' ? { stackCap: spec.stackCap ?? (meta.forbidden ? null : REGULAR_STACK_CAP) } : {}),
    ...(spec.kind === 'rewind' ? {
      anchor: active && prev.anchor ? prev.anchor : {
        x: player.x,
        y: player.y,
        z: player.z ?? 0,
        ...(player.surfaceId ? { surfaceId: player.surfaceId } : {}),
        ...(player.layer ? { layer: player.layer } : {}),
        hp: player.hp,
        mana: player.mana,
      },
    } : {}),
    ...(spec.kind === 'absorb' ? { stored: active && Number.isFinite(prev.stored) ? prev.stored : 0 } : {}),
  };
  buffs[spec.kind] = entry;
  if (spec.kind === 'overdrive') {
    player.poiseUntil = Math.max(player.poiseUntil || 0, until);
    player.focusStacks = Math.max(player.focusStacks || 0, Math.min(3, Math.round(amount)));
    player.focusUntil = Math.max(player.focusUntil || 0, until);
    if (spec.element) {
      player.enchant = { element: spec.element, until: Math.max(player.enchant?.until || 0, until) };
    }
  }
  return entry;
}

/** 读取当前活跃的单项自身增益强度，不存在或已过期返回 0。 */
export function getBuffPower(player, kind, time) {
  const b = player?.buffs?.[kind];
  return b && b.until > time ? b.amount : 0;
}

export function getHeroBuffEntry(player, kind, time) {
  const b = player?.buffs?.[kind];
  return b && b.until > time ? b : null;
}

/** 返回供观测量与快照展示的精简活跃增益列表（无活跃时返回 null 保持零开销）。 */
export function observedHeroBuffs(player, time) {
  const raw = player?.buffs;
  if (!raw) return null;
  const out = [];
  for (const b of Object.values(raw)) {
    if (!b || !(b.until > time)) continue;
    out.push({
      kind: b.kind,
      label: b.label,
      amount: b.amount,
      remaining: +(b.until - time).toFixed(2),
      ...(b.element ? { element: b.element } : {}),
      ...(b.kind === 'absorb' && b.stored > 0 ? { stored: +b.stored.toFixed(1) } : {}),
    });
  }
  return out.length ? out : null;
}

/** 触发时光回溯：将玩家拉回锚点并恢复不低于锚点的生命与魔力，返回锚点数据或 null。 */
export function triggerRewindBuff(w) {
  const p = w?.player;
  const entry = p?.buffs?.rewind;
  if (!entry || !entry.anchor) return null;
  const anchor = entry.anchor;
  p.x = anchor.x;
  p.y = anchor.y;
  if (Number.isFinite(anchor.z)) p.z = anchor.z;
  if (anchor.surfaceId !== undefined) p.surfaceId = anchor.surfaceId;
  if (anchor.layer !== undefined) p.layer = anchor.layer;
  p.hp = Math.min(p.maxHp, Math.max(1, p.hp, anchor.hp ?? 1));
  p.mana = Math.min(p.maxMana, Math.max(p.mana, anchor.mana ?? 0));
  p.invulnerable = Math.max(p.invulnerable || 0, (w.time || 0) + 0.6);
  delete p.buffs.rewind;
  if (!Object.keys(p.buffs).length) delete p.buffs;
  return anchor;
}

/** 读取本局击杀叠层状态（零分配）。 */
export function getHeroStacks(w) {
  const s = w?.ext?.spellStacks;
  return s && s.count > 0 ? s : null;
}

/** 击杀敌人时累加局内成长层数；无 `stack` 增益时零操作。 */
export function recordHeroKillStack(w, time) {
  const b = getHeroBuffEntry(w?.player, 'stack', time);
  if (!b) return null;
  const s = ((w.ext ??= {}).spellStacks ??= { count: 0, bonusPerStack: b.amount, cap: b.stackCap ?? REGULAR_STACK_CAP });
  if (b.forbidden || b.stackCap === null) s.cap = null;
  s.bonusPerStack = Math.max(s.bonusPerStack || 0, b.amount);
  if (s.cap === null || s.count < s.cap) s.count += 1;
  return s;
}

/** 回营/新局重开时清理局内叠层与延迟回响队列。 */
export function clearRunSpellStacks(w) {
  if (w?.ext) {
    delete w.ext.spellStacks;
    delete w.ext.echoQueue;
  }
  if (w?.player?.buffs) delete w.player.buffs;
}

/** 每帧推进持续型自身增益（再生/回魔/剑意/浮空/回溯），过期全清后删除 player.buffs 键。 */
export function stepHeroBuffs(w, dt, hooks) {
  const p = w?.player;
  const raw = p?.buffs;
  if (!raw) return;
  let alive = 0;
  for (const [kind, b] of Object.entries(raw)) {
    if (!b || !(b.until > w.time)) {
      if (kind === 'rewind' && b?.anchor && p.hp > 0) {
        const anchor = triggerRewindBuff(w);
        if (anchor) hooks?.onRewind?.(anchor);
      } else {
        delete raw[kind];
      }
      continue;
    }
    alive++;
    if (kind === 'regen' && p.hp > 0 && p.hp < p.maxHp) {
      const healed = Math.min(p.maxHp - p.hp, b.amount * dt);
      p.hp += healed;
      w.stats.heroHealed = (w.stats.heroHealed || 0) + healed;
    } else if (kind === 'manaRegen' && p.mana < p.maxMana) {
      p.mana = Math.min(p.maxMana, p.mana + b.amount * dt);
    } else if (kind === 'overdrive') {
      p.poiseUntil = Math.max(p.poiseUntil || 0, w.time + 0.15);
      if (b.amount >= 3 && (p.focusStacks || 0) < 3) {
        p.focusStacks = 3;
        p.focusUntil = Math.max(p.focusUntil || 0, w.time + 0.5);
      }
    } else if (kind === 'levitate') {
      if (p.rootUntil > w.time) p.rootUntil = 0;
      if (p.chillUntil > w.time) p.chillUntil = 0;
    }
  }
  if (alive === 0 && p.buffs) delete p.buffs;
}

export const ENEMY_STATUS_EFFECTS = Object.freeze([
  'charm', 'volatile', 'contagion', 'link', 'stun', 'execute', 'weaken',
]);
const ENEMY_EFFECT_SET = new Set(ENEMY_STATUS_EFFECTS);

export const ENEMY_EFFECT_LABELS = Object.freeze({
  charm: '魅惑',
  volatile: '尸爆',
  contagion: '瘟疫',
  link: '灵魂链接',
  stun: '眩晕',
  execute: '斩杀',
  weaken: '虚弱',
});

/** 校验并计算敌方 status.effect 附加成本与参数（禁忌模式恒返回 0 成本并放宽阈值）。 */
export function resolveStatusEffect(op, { forbidden = false } = {}) {
  const effect = op?.effect;
  if (effect === undefined || effect === null) return null;
  if (typeof effect !== 'string' || !ENEMY_EFFECT_SET.has(effect)) {
    throw new Error(`未知敌方状态效果：${String(effect)}`);
  }
  const baseCost = forbidden ? 0 : ({
    charm: 14, volatile: 10, contagion: 12, link: 10, stun: 10, execute: 12, weaken: 8,
  }[effect] ?? 8);
  const executeThreshold = effect === 'execute'
    ? Math.min(forbidden ? 0.5 : 0.3, Math.max(0.05, Number(op.executeThreshold ?? op.threshold ?? 0.2)))
    : null;
  const weakenMult = effect === 'weaken'
    ? (forbidden ? 0.25 : 0.6)
    : null;
  return { effect, label: ENEMY_EFFECT_LABELS[effect], cost: baseCost, executeThreshold, weakenMult };
}
