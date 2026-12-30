import { ALL_SLOTS } from './economy.mjs';

export const TELEMETRY_SCOPES = Object.freeze(['room', 'run']);

const MAX_THREAT_SOURCES = 24;
const MAX_HIT_CASTS_PER_SKILL = 200;

function round1(n) {
  return Math.round((Number(n) || 0) * 10) / 10;
}

function round2(n) {
  return Math.round((Number(n) || 0) * 100) / 100;
}

function pct(part, total) {
  if (!(total > 0) || !(part > 0)) return 0;
  return Math.round((part / total) * 1000) / 10;
}

function createBucket() {
  return {
    swordDmg: 0,
    dotDmg: 0,
    companionDmg: 0,
    anchorDmg: 0,
    spellDmgTotal: 0,
    slotDmg: {},
    skills: {},
    taken: {
      melee: 0,
      projectile: 0,
      environment: 0,
      shieldBlocked: 0,
      sources: {},
    },
  };
}

function ensureSkillEntry(bucket, abilityId, meta = {}) {
  const key = String(abilityId);
  let entry = bucket.skills[key];
  if (!entry) {
    entry = {
      id: key,
      name: meta.name || key,
      slot: ALL_SLOTS.includes(meta.slot) ? meta.slot : null,
      element: meta.element || null,
      casts: 0,
      hitCasts: 0,
      hitCastIds: [],
      damage: 0,
      manaSpent: 0,
      shield: 0,
      heal: 0,
      cc: 0,
      noManaTries: 0,
      cdMashTries: 0,
      overchargeCasts: 0,
    };
    bucket.skills[key] = entry;
  } else {
    if (meta.name && (!entry.name || entry.name === key)) entry.name = meta.name;
    if (ALL_SLOTS.includes(meta.slot)) entry.slot = meta.slot;
    if (meta.element && !entry.element) entry.element = meta.element;
  }
  return entry;
}

const enabledWorlds = new WeakSet();

/** 标记实时世界启用细粒度遥测，不向空 w.ext 预写字段以免污染初始存档断言。 */
export function enableCombatTelemetry(w) {
  if (w && typeof w === 'object') enabledWorlds.add(w);
}

/** 仅在实时世界（非沙箱试演）上启用细粒度遥测，存放于 w.stats.telemetry 避免污染 w.ext，保障 21 条 Trace 基线哈希零漂移。 */
function activeTelemetry(w) {
  if (!w || typeof w !== 'object') return null;
  if (w.stats?.telemetry && typeof w.stats.telemetry === 'object') {
    enabledWorlds.add(w);
    if (!w.stats.telemetry.room) w.stats.telemetry.room = createBucket();
    if (!w.stats.telemetry.run) w.stats.telemetry.run = createBucket();
    return w.stats.telemetry;
  }
  if (!enabledWorlds.has(w)) return null;
  w.stats ??= {};
  w.stats.telemetry = { room: createBucket(), run: createBucket() };
  return w.stats.telemetry;
}

function eachBucket(w, fn) {
  const t = activeTelemetry(w);
  if (!t) return;
  fn(t.room);
  fn(t.run);
  t.rev = (t.rev || 0) + 1;
}

/** 开启实时遥测并清空 room 与 run 双口径统计。 */
export function resetCombatTelemetry(w) {
  if (!w || typeof w !== 'object') return;
  enabledWorlds.add(w);
  w.stats ??= {};
  w.stats.telemetry = { rev: 1, room: createBucket(), run: createBucket() };
}

/** 切换房间/楼层时仅重置 room 口径，保留 run 本局累计。 */
export function resetRoomTelemetry(w) {
  if (!w || typeof w !== 'object') return;
  if (!w.stats?.telemetry) {
    enableCombatTelemetry(w);
    return;
  }
  w.stats.telemetry.room = createBucket();
  w.stats.telemetry.rev = (w.stats.telemetry.rev || 0) + 1;
}

/** 记录一次法术成功施放及其魔力消耗、过载与槽位归属。 */
export function recordSpellCast(w, { skill, slot, castId, manaSpent = 0, overcharged = false } = {}) {
  if (!skill?.id) return;
  const resolvedSlot = ALL_SLOTS.includes(slot) ? slot : null;
  const meta = { name: skill.name, slot: resolvedSlot, element: skill.element || null };
  eachBucket(w, bucket => {
    const entry = ensureSkillEntry(bucket, skill.id, meta);
    entry.casts++;
    if (manaSpent > 0) entry.manaSpent = round2(entry.manaSpent + manaSpent);
    if (overcharged) entry.overchargeCasts++;
    if (castId && entry.hitCastIds.length > MAX_HIT_CASTS_PER_SKILL) {
      entry.hitCastIds = entry.hitCastIds.slice(-MAX_HIT_CASTS_PER_SKILL);
    }
  });
}

/** 记录缺魔空按或冷却/维持连按意图。 */
export function recordCastBlocked(w, { skill, slot, reason } = {}) {
  if (!skill?.id) return;
  if (reason !== 'noMana' && reason !== 'cooldown') return;
  const resolvedSlot = ALL_SLOTS.includes(slot) ? slot : null;
  const meta = { name: skill.name, slot: resolvedSlot, element: skill.element || null };
  eachBucket(w, bucket => {
    const entry = ensureSkillEntry(bucket, skill.id, meta);
    if (reason === 'noMana') entry.noManaTries++;
    else entry.cdMashTries++;
  });
}

function findSlotForAbility(w, abilityId) {
  if (!abilityId || !Array.isArray(w?.skills)) return null;
  const skill = w.skills.find(s => s?.id === abilityId);
  return skill && ALL_SLOTS.includes(skill.slot) ? skill.slot : null;
}

/** 记录对敌伤害（近战剑击/剑气、法术直伤、DoT 状态、伙伴/哨戒锚点）。 */
export function recordEnemyDamage(w, target, dealt, source = {}) {
  if (!(dealt > 0) || !target || source.team === 'enemy' || source.team === 'environment') return;
  const isTelemetry = activeTelemetry(w);
  if (!isTelemetry) return;

  const casterKind = source.casterKind || 'hero';
  const isDot = source.periodic === true;
  const abilityId = source.abilityId || null;
  const castId = source.castId || null;

  eachBucket(w, bucket => {
    if (casterKind === 'companion') {
      bucket.companionDmg = round2(bucket.companionDmg + dealt);
      return;
    }
    if (casterKind === 'anchor') {
      bucket.anchorDmg = round2(bucket.anchorDmg + dealt);
      return;
    }
    if (abilityId) {
      const slot = findSlotForAbility(w, abilityId);
      const skillMeta = w.skills?.find(s => s?.id === abilityId);
      const entry = ensureSkillEntry(bucket, abilityId, {
        name: skillMeta?.name,
        slot,
        element: skillMeta?.element || source.element || null,
      });
      entry.damage = round2(entry.damage + dealt);
      if (castId && !entry.hitCastIds.includes(castId)) {
        entry.hitCasts++;
        entry.hitCastIds.push(castId);
        if (entry.hitCastIds.length > MAX_HIT_CASTS_PER_SKILL) {
          entry.hitCastIds.shift();
        }
      } else if (!castId && !isDot) {
        // 无 castId 的直接法术伤害兜底计入（正常 cast() 路径均带 castId）。
        entry.hitCasts = Math.min(entry.casts || entry.hitCasts + 1, entry.hitCasts + 1);
      }
      if (isDot) {
        bucket.dotDmg = round2(bucket.dotDmg + dealt);
      } else {
        bucket.spellDmgTotal = round2(bucket.spellDmgTotal + dealt);
        if (slot) bucket.slotDmg[slot] = round2((bucket.slotDmg[slot] || 0) + dealt);
      }
      return;
    }
    if (isDot) {
      bucket.dotDmg = round2(bucket.dotDmg + dealt);
    } else if (source.team === 'hero') {
      bucket.swordDmg = round2(bucket.swordDmg + dealt);
    }
  });
}

/** 记录法术提供的护盾吸收量。 */
export function recordSpellShield(w, abilityId, amount) {
  if (!(amount > 0) || !abilityId) return;
  if (!activeTelemetry(w)) return;
  const skillMeta = w.skills?.find(s => s?.id === abilityId);
  eachBucket(w, bucket => {
    const entry = ensureSkillEntry(bucket, abilityId, {
      name: skillMeta?.name,
      slot: skillMeta?.slot || null,
      element: skillMeta?.element || null,
    });
    entry.shield = round2(entry.shield + amount);
  });
}

/** 记录法术或吸血效果提供的治疗量。 */
export function recordSpellHeal(w, abilityId, amount) {
  if (!(amount > 0) || !abilityId) return;
  if (!activeTelemetry(w)) return;
  const skillMeta = w.skills?.find(s => s?.id === abilityId);
  eachBucket(w, bucket => {
    const entry = ensureSkillEntry(bucket, abilityId, {
      name: skillMeta?.name,
      slot: skillMeta?.slot || null,
      element: skillMeta?.element || null,
    });
    entry.heal = round2(entry.heal + amount);
  });
}

/** 记录法术触发的控制效果次数（眩晕、冰冻、定身、牵引、击退、魅惑等）。 */
export function recordSpellControl(w, abilityId, count = 1) {
  if (!(count > 0) || !abilityId) return;
  if (!activeTelemetry(w)) return;
  const skillMeta = w.skills?.find(s => s?.id === abilityId);
  eachBucket(w, bucket => {
    const entry = ensureSkillEntry(bucket, abilityId, {
      name: skillMeta?.name,
      slot: skillMeta?.slot || null,
      element: skillMeta?.element || null,
    });
    entry.cc += count;
  });
}

/** 归一化敌方伤害来源分类与展示名，用于承伤分析与 Top 2 威胁怪。 */
function classifyDamageTaken(source = {}) {
  if (source.damageCategory === 'melee' || source.damageCategory === 'projectile' || source.damageCategory === 'environment') {
    return source.damageCategory;
  }
  if (source.team === 'environment' || source.periodic === true || source.kind === 'fall') {
    return 'environment';
  }
  if (source.kind === 'projectile' || source.kind === 'beam') {
    return 'projectile';
  }
  return 'melee';
}

function resolveThreatLabel(w, source = {}) {
  if (typeof source.sourceName === 'string' && source.sourceName.trim()) {
    return source.sourceName.trim().slice(0, 32);
  }
  if (source.casterEntityId && Array.isArray(w?.enemies)) {
    const foe = w.enemies.find(e => e?.id === source.casterEntityId);
    if (foe?.name) return foe.name;
  }
  if (source.team === 'environment') return '环境危害';
  if (source.periodic) return '持续蚀伤';
  return source.kind === 'projectile' ? '远程弹幕' : '未知敌军';
}

/** 记录玩家承伤分类、护盾抵消总量与伤害来源怪累计。 */
export function recordHeroDamageTaken(w, dealt, blocked, source = {}) {
  if (!(dealt > 0) && !(blocked > 0)) return;
  if (!activeTelemetry(w)) return;
  const category = classifyDamageTaken(source);
  const label = resolveThreatLabel(w, source);
  eachBucket(w, bucket => {
    if (blocked > 0) bucket.taken.shieldBlocked = round2(bucket.taken.shieldBlocked + blocked);
    if (dealt > 0) {
      bucket.taken[category] = round2((bucket.taken[category] || 0) + dealt);
      if (label) {
        const cur = bucket.taken.sources[label] || 0;
        if (cur > 0 || Object.keys(bucket.taken.sources).length < MAX_THREAT_SOURCES) {
          bucket.taken.sources[label] = round2(cur + dealt);
        }
      }
    }
  });
}

function projectBucket(bucket, currentSkills = []) {
  const safe = bucket || createBucket();
  const slotById = new Map();
  for (const s of currentSkills || []) {
    if (s?.id && ALL_SLOTS.includes(s.slot)) slotById.set(s.id, s);
  }
  const slotTotal = Object.values(safe.slotDmg || {}).reduce((sum, v) => sum + (Number(v) || 0), 0);
  const totalDamage = (safe.swordDmg || 0) + slotTotal + (safe.dotDmg || 0) + (safe.companionDmg || 0) + (safe.anchorDmg || 0);
  const unslottedDirectSpell = Math.max(0, (safe.spellDmgTotal || 0) - slotTotal);
  const grandTotal = totalDamage + unslottedDirectSpell;

  const breakdown = {
    totalDamage: round1(grandTotal),
    sword: { damage: round1(safe.swordDmg), pct: pct(safe.swordDmg, grandTotal) },
    dot: { damage: round1(safe.dotDmg), pct: pct(safe.dotDmg, grandTotal) },
    companion: { damage: round1(safe.companionDmg), pct: pct(safe.companionDmg, grandTotal) },
    anchor: { damage: round1(safe.anchorDmg), pct: pct(safe.anchorDmg, grandTotal) },
    slots: Object.fromEntries(ALL_SLOTS.map(slot => {
      const dmg = Number(safe.slotDmg?.[slot] || 0);
      return [slot, { damage: round1(dmg), pct: pct(dmg, grandTotal) }];
    })),
    ...(unslottedDirectSpell > 0 ? { otherSpell: { damage: round1(unslottedDirectSpell), pct: pct(unslottedDirectSpell, grandTotal) } } : {}),
  };

  let totalCasts = 0;
  let totalOvercharges = 0;
  let noManaTries = 0;
  let cdMashTries = 0;

  const skills = Object.values(safe.skills || {}).map(entry => {
    const live = slotById.get(entry.id);
    const casts = entry.casts || 0;
    const hitCasts = Math.min(casts || entry.hitCasts || 0, entry.hitCasts || 0);
    const damage = Number(entry.damage || 0);
    const manaSpent = Number(entry.manaSpent || 0);
    const overchargeCasts = entry.overchargeCasts || 0;
    totalCasts += casts;
    totalOvercharges += overchargeCasts;
    noManaTries += entry.noManaTries || 0;
    cdMashTries += entry.cdMashTries || 0;
    return {
      id: entry.id,
      name: live?.name || entry.name || entry.id,
      slot: live?.slot ?? entry.slot ?? null,
      element: live?.element || entry.element || null,
      casts,
      hitCasts,
      hitRate: casts > 0 ? Math.round((hitCasts / casts) * 1000) / 10 : null,
      damage: round1(damage),
      dpc: casts > 0 ? round1(damage / casts) : 0,
      manaSpent: round1(manaSpent),
      dpm: manaSpent > 0 ? Math.round((damage / manaSpent) * 100) / 100 : 0,
      shield: round1(entry.shield),
      heal: round1(entry.heal),
      cc: entry.cc || 0,
      noManaTries: entry.noManaTries || 0,
      cdMashTries: entry.cdMashTries || 0,
      overchargeCasts,
      overchargeRate: casts > 0 ? Math.round((overchargeCasts / casts) * 1000) / 10 : 0,
    };
  }).sort((a, b) => {
    if (b.damage !== a.damage) return b.damage - a.damage;
    return b.casts - a.casts;
  });

  const taken = safe.taken || { melee: 0, projectile: 0, environment: 0, shieldBlocked: 0, sources: {} };
  const totalTaken = (taken.melee || 0) + (taken.projectile || 0) + (taken.environment || 0);
  const topThreats = Object.entries(taken.sources || {})
    .filter(([, dmg]) => dmg > 0)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 2)
    .map(([name, dmg]) => ({ name, damage: round1(dmg), pct: pct(dmg, totalTaken) }));

  return {
    breakdown,
    skills,
    diagnostics: {
      totalCasts,
      noManaTries,
      cdMashTries,
      overchargeCasts: totalOvercharges,
      overchargeRate: totalCasts > 0 ? Math.round((totalOvercharges / totalCasts) * 1000) / 10 : 0,
    },
    taken: {
      total: round1(totalTaken),
      melee: round1(taken.melee),
      projectile: round1(taken.projectile),
      environment: round1(taken.environment),
      shieldBlocked: round1(taken.shieldBlocked),
      topThreats,
    },
  };
}

function deepFreeze(obj) {
  if (obj && typeof obj === 'object' && !Object.isFrozen(obj)) {
    Object.freeze(obj);
    for (const val of Object.values(obj)) deepFreeze(val);
  }
  return obj;
}

const EMPTY_BUCKET_VIEW = deepFreeze(projectBucket(null, []));
const EMPTY_TELEMETRY_VIEW = Object.freeze({ room: EMPTY_BUCKET_VIEW, run: EMPTY_BUCKET_VIEW });
const telemetryProjectCache = new WeakMap();

/** 生成供前端快照渲染的双口径实战数据视图（纯数据，不含内部去重数组，带 WeakMap 缓存避免 30Hz 重复分配）。 */
export function projectCombatTelemetry(w) {
  const t = w?.stats?.telemetry;
  if (!t) return EMPTY_TELEMETRY_VIEW;
  const rev = t.rev || 0;
  const skills = w?.skills;
  let skillsSig = '';
  if (Array.isArray(skills)) {
    for (let i = 0; i < skills.length; i++) {
      const s = skills[i];
      if (!s) continue;
      if (skillsSig) skillsSig += '|';
      skillsSig += `${s.id ?? ''}:${s.slot ?? ''}:${s.name ?? ''}:${s.element ?? ''}`;
    }
  }
  const cached = telemetryProjectCache.get(t);
  if (cached && cached.rev === rev && cached.roomRef === t.room && cached.runRef === t.run && cached.skillsSig === skillsSig) {
    return cached.value;
  }
  const value = {
    room: projectBucket(t.room, skills),
    run: projectBucket(t.run, skills),
  };
  telemetryProjectCache.set(t, { rev, roomRef: t.room, runRef: t.run, skillsSig, value });
  return value;
}
