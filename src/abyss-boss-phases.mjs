import { distance, fx, note } from '../world.mjs';
import { BOSS_CATALOG } from '../public/monster-catalog.mjs';
import { enemyField } from './enemy-primitives.mjs';
import { sameSurface } from './space.mjs';

export const MAX_BOSS_PHASES = 3;
export const ABYSS_BOSS_THRESHOLDS = Object.freeze({ stage2: 0.65, stage3: 0.30 });

/** 按难度分档的深渊首领阶段盾、锁血护幕与爆发韧性配置。 */
export const BOSS_DIFFICULTY_PROFILES = Object.freeze({
  standard: Object.freeze({
    id: 'standard',
    shieldPct2: .16,
    shieldPct3: .12,
    phaseGuardSec: 0,
    burstThresholdPct: 0,
    burstRefundRatio: 0,
    stage3WindowShieldPct: 0,
    strictPhaseLock: false,
  }),
  hazard: Object.freeze({
    id: 'hazard',
    shieldPct2: .22,
    shieldPct3: .18,
    phaseGuardSec: .6,
    burstThresholdPct: .24,
    burstRefundRatio: .55,
    stage3WindowShieldPct: 0,
    strictPhaseLock: true,
  }),
  cataclysm: Object.freeze({
    id: 'cataclysm',
    shieldPct2: .28,
    shieldPct3: .24,
    phaseGuardSec: .85,
    burstThresholdPct: .18,
    burstRefundRatio: .70,
    stage3WindowShieldPct: 0,
    strictPhaseLock: true,
  }),
  abyss: Object.freeze({
    id: 'abyss',
    shieldPct2: .34,
    shieldPct3: .30,
    phaseGuardSec: 1.1,
    burstThresholdPct: .14,
    burstRefundRatio: .80,
    stage3WindowShieldPct: .14,
    strictPhaseLock: true,
  }),
});

const bossProfile = w =>
  BOSS_DIFFICULTY_PROFILES[w?.mission?.difficulty] ?? BOSS_DIFFICULTY_PROFILES.standard;

const hints = {
  'sanctum-warden': [
    '阶段一 · 荆棘守势：击碎源能护盾可触发失衡易伤',
    '阶段二 · 荆棘狂潮：破招弱点窗开启，以重击或过载打断蓄势',
    '阶段三 · 终局狂暴：高压脉波来袭，抓紧破招窗打断防线',
  ],
  'spire-oracle': [
    '阶段一 · 折光压制：激活双塔棱镜或元素过载可破甲',
    '阶段二 · 星穹矩阵：折射护盾展开，趁破招窗强攻打断',
    '阶段三 · 终局狂暴：高频脉冲覆盖，用重击或异系共鸣打断',
  ],
  'void-sovereign': [
    '阶段一 · 飓风壁垒：抢攻压低血线，准备应对破招弱点窗',
    '阶段二 · 裂隙涡流：护盾激活，在 5 秒破招窗内打断脉冲',
    '阶段三 · 终局狂暴：旋涡频发，击空护盾或过载打断蓄势',
  ],
  'eclipse-overlord': [
    '阶段一 · 星蚀结界：以过载或异系共鸣击碎护甲',
    '阶段二 · 湮灭矩域：护盾再生与 5 秒破招窗开启，连续施法打断',
    '阶段三 · 终局狂暴：全频段脉波压境，破招打断可抢出 3 秒输出窗',
  ],
};

// 旧档可能只记录了二阶段标记。
function savedPhase(e) {
  return Math.max(1, Number(e.phase) || (e.phaseTwoTriggered ? 2 : 1));
}

function stateFor(w, e) {
  // 已进入的阶段只补计时，不重发护盾或阶段提示。
  return e.bossState ??= {
    phaseEntered: savedPhase(e),
    maxShield: e.shield || 0, observedShield: e.shield || 0, staggerWindowUntil: 0, staggerBreakAccum: 0,
    staggerBreakThreshold: Math.max(32, Math.round((e.maxHp || 240) * .22)),
    hazardNextAt: w.time + (e.phase >= 3 ? 2.2 : 2.6), nextWindowAt: w.time + 11, interruptedCount: 0,
  };
}

// 跨过两道血线时依次触发，由深渊三阶段接管二阶段表现，避免 50% 重复触发旧版召唤。
function enterPhase(w, e, state, phase) {
  const enraged = phase === 3, hp = e.maxHp || 240;
  const cfg = BOSS_CATALOG[e.bossProfile] ?? BOSS_CATALOG['sanctum-warden'];
  const hazard = cfg?.hazard ?? 'fire';
  e.phase = Math.max(e.phase || 1, phase);
  e.phaseTwoTriggered = true;
  state.phaseEntered = Math.max(state.phaseEntered || 1, phase);
  if (enraged) {
    e.abyssEnraged = true;
    if (Number.isFinite(e.cooldown) && e.cooldown > w.time) e.cooldown = w.time + (e.cooldown - w.time) * .85;
    state.nextWindowAt = w.time + 11;
    enemyField(w, { x: e.x + 2.1, y: e.y, z: e.z ?? 0, surfaceId: e.surfaceId ?? null }, 2.2, 6, 5, hazard, { preventHardControl: true });
  } else {
    for (const [ox, oy] of [[2.4, 0], [-2.4, 0]]) {
      enemyField(w, { x: e.x + ox, y: e.y + oy, z: e.z ?? 0, surfaceId: e.surfaceId ?? null }, 2.2, 6, 5, hazard, { preventHardControl: true });
    }
  }
  const bossProf = bossProfile(w);
  const shield = enraged
    ? Math.max(24, Math.round(hp * bossProf.shieldPct3))
    : Math.max(35, Math.round(hp * bossProf.shieldPct2));
  e.shield = Math.max(e.shield || 0, shield);
  e.shieldUntil = Math.max(e.shieldUntil || 0, w.time + (enraged ? 10 : 12));
  state.maxShield = Math.max(state.maxShield, e.shield);
  state.observedShield = e.shield;
  state.hadShield = true;
  state.staggerWindowUntil = w.time + 5;
  state.staggerBreakAccum = 0;
  state.staggerBreakThreshold = Math.max(32, Math.round(hp * .22));
  state.hazardNextAt = w.time + (enraged ? 2.2 : 2.6);
  fx(w, 'burst', e.x, e.y, { z: e.z ?? 0, surfaceId: e.surfaceId, element: hazard, radius: 3 });
  note(w, e.name + (enraged ? '进入三阶段狂暴：攻势加速，抓住破招窗打断蓄势！' : '进入二阶段：护盾激活，5 秒破招弱点窗已开启！'), 'combat');
}

function checkPhase(w, e) {
  const state = stateFor(w, e), ratio = e.hp / Math.max(1, e.maxHp);
  state.phaseEntered = Math.max(state.phaseEntered || 1, savedPhase(e));
  e.phase = state.phaseEntered;
  if (e.phase >= 3) { e.phaseTwoTriggered = true; e.abyssEnraged = true; }
  state.maxShield = Math.max(state.maxShield || 0, e.shield || 0);
  if (ratio <= ABYSS_BOSS_THRESHOLDS.stage2 && state.phaseEntered < 2) enterPhase(w, e, state, 2);
  if (ratio <= ABYSS_BOSS_THRESHOLDS.stage3 && state.phaseEntered < 3) enterPhase(w, e, state, 3);
  return state;
}

// 取消当前蓄力，赋予 2.5 秒失衡易伤但不附加免费硬控，并推迟下次脉冲。
function interrupt(w, e, state) {
  e.staggerUntil = Math.max(e.staggerUntil || 0, w.time + 2.5);
  e.windup = 0;
  e.rush = 0;
  e.shield = 0;
  state.staggerWindowUntil = 0;
  state.staggerBreakAccum = 0;
  state.phaseGuardUntil = 0;
  state.burstWindowDamage = 0;
  state.interruptedCount++;
  state.observedShield = 0;
  state.hadShield = false;
  state.hazardNextAt = Math.max(state.hazardNextAt, w.time + 4.5);
  fx(w, 'resonance', e.x, e.y, { z: e.z ?? 0, surfaceId: e.surfaceId, element: BOSS_CATALOG[e.bossProfile]?.element ?? 'space', radius: 2.4 });
  const emitted = w.effects?.at(-1);
  if (emitted?.id) {
    (state.seenEffectIds ??= []).push(emitted.id);
    if (state.seenEffectIds.length > 16) state.seenEffectIds.splice(0, state.seenEffectIds.length - 16);
  }
  note(w, e.name + '破招打断成功，进入 2.5 秒失衡易伤！', 'combat');
}

const isAbyss = w => w?.mission?.kind === 'abyss' && Boolean(w.mission.abyss);

/** 按结算后的血量推进阶段，执行严格锁血、护幕减伤与非失衡爆发韧性。 */
export function onBossDamaged(w, target, amount, source = {}) {
  if (!isAbyss(w) || !target?.boss || target.dead) return;
  if (target.hp <= 0 && !(amount > 0)) return;
  const bossProf = bossProfile(w);
  const maxHp = Math.max(1, target.maxHp || 240);
  const preState = stateFor(w, target);
  const prevPhase = Math.max(savedPhase(target), preState.phaseEntered || 1);

  // 同帧溢出清零：跨阶段锁定的同一帧内拦截后续多段/衍生伤害，防止一帧跳段、秒杀或清空刚生成的阶段护盾。
  if (preState.phaseJustEnteredAt === w.time) {
    if (preState.phaseFloorHp > 0) target.hp = Math.max(target.hp, preState.phaseFloorHp);
    if (preState.phaseEntryShield > 0 && source.kind !== 'abyss-sword-bonus') {
      target.shield = Math.max(target.shield || 0, preState.phaseEntryShield);
      preState.observedShield = target.shield;
    }
    return;
  }

  const ratio = target.hp / maxHp;
  let enteredPhase = 0;
  if (prevPhase < 2 && ratio <= ABYSS_BOSS_THRESHOLDS.stage2) {
    enteredPhase = 2;
    enterPhase(w, target, preState, 2);
    if (bossProf.strictPhaseLock || ratio <= ABYSS_BOSS_THRESHOLDS.stage3 || target.hp <= 0) {
      target.hp = Math.max(target.hp, Math.max(1, Math.ceil(maxHp * ABYSS_BOSS_THRESHOLDS.stage2)));
    }
    preState.phaseFloorHp = target.hp;
  } else if (prevPhase === 2 && ratio <= ABYSS_BOSS_THRESHOLDS.stage3) {
    enteredPhase = 3;
    enterPhase(w, target, preState, 3);
    if (bossProf.strictPhaseLock || target.hp <= 0) {
      target.hp = Math.max(target.hp, Math.max(1, Math.ceil(maxHp * ABYSS_BOSS_THRESHOLDS.stage3)));
    }
    preState.phaseFloorHp = target.hp;
  }

  if (enteredPhase) {
    preState.phaseJustEnteredAt = w.time;
    preState.phaseEntryShield = target.shield || 0;
    if (bossProf.phaseGuardSec > 0) preState.phaseGuardUntil = w.time + bossProf.phaseGuardSec;
    return;
  }

  const state = checkPhase(w, target);
  if (state.phaseEntered !== prevPhase) {
    state.phaseJustEnteredAt = w.time;
    state.phaseEntryShield = target.shield || 0;
    if (bossProf.phaseGuardSec > 0) state.phaseGuardUntil = w.time + bossProf.phaseGuardSec;
    return;
  }
  if (!(target.hp > 0) && !(amount > 0)) return;

  // 单次攻击可能同时消耗护盾和生命；已记账的盾损不能再次计入。
  // 深渊剑击真伤结算时临时移走护盾，不能算作击破。
  const bypass = source.kind === 'abyss-sword-bonus';
  const shield = bypass ? state.observedShield : target.shield || 0;
  const absorbed = target.shieldUntil > w.time ? Math.max(0, (state.observedShield ?? shield) - shield) : 0;
  state.observedShield = shield;

  const isHeroHit = source.team !== 'enemy' && source.team !== 'environment';
  // 非失衡期转阶段护幕与 1 秒指数衰减爆发韧性；破招失衡期间解除韧性，阶段 3 斩杀线不返还。
  if (isHeroHit && amount > 0 && !(target.staggerUntil > w.time)) {
    if (state.phaseGuardUntil > w.time) {
      const floorRef = state.phaseFloorHp || maxHp * (prevPhase >= 3 ? ABYSS_BOSS_THRESHOLDS.stage3 : ABYSS_BOSS_THRESHOLDS.stage2);
      const guardFloor = Math.max(1, Math.ceil(floorRef * .92));
      target.hp = Math.min(maxHp, Math.max(guardFloor, target.hp + amount * .9));
    } else if (bossProf.burstThresholdPct > 0) {
      const preHp = target.hp + amount;
      const dt = Math.max(0, w.time - (state.burstWindowAt ?? w.time));
      const decayed = (state.burstWindowDamage || 0) * Math.exp(-dt);
      const isExecute = prevPhase >= 3 && preHp <= maxHp * .04;
      const threshold = maxHp * bossProf.burstThresholdPct;
      const after = decayed + amount;
      const excess = isExecute ? 0 : Math.max(0, after - threshold) - Math.max(0, decayed - threshold);
      const refund = excess * bossProf.burstRefundRatio;
      state.burstWindowAt = w.time;
      state.burstWindowDamage = Math.max(0, after - refund);
      if (refund > 0) target.hp = Math.min(maxHp, target.hp + refund);
    }
  }

  if (!(target.hp > 0) || !isHeroHit ||
      !(state.staggerWindowUntil > w.time) || target.staggerUntil > w.time) return;
  const weight = source.kind === 'earth-shatter' ? 1.8 : 1;
  state.staggerBreakAccum += (Math.max(0, amount) + absorbed) * weight;
  if ((!bypass && !(shield > 0) && state.hadShield) || source.overcharged === true ||
      source.kind === 'resonance' || source.resonance || source.isResonance ||
      state.staggerBreakAccum >= state.staggerBreakThreshold) interrupt(w, target, state);
}

/** 纯护盾命中没有扣血回调，在原攻击事件结束时补记盾损与攻击来源。 */
function observeBossShieldHit(w, e, source) {
  if (e?.bossState?.observedShield > (e.shield || 0) && e.shieldUntil > w.time)
    onBossDamaged(w, e, 0, source);
}

/** 由实际命中通知补记被护盾完全吸收的重击或过载弹体。 */
export function onBossHit(w, hit) {
  if (!isAbyss(w) || hit.kind !== 'target' || (hit.source !== 'sword' && hit.source !== 'projectile')) return;
  const boss = w.enemies.find(e => e.boss && e.id === hit.targetId);
  if (!boss?.bossState?.staggerWindowUntil) return;
  const slash = hit.source === 'sword' && w.effects.findLast(effect => effect.kind === 'slash' && effect.startedAt === w.time);
  observeBossShieldHit(w, boss, hit.projectile ?? { team: 'hero', kind: slash?.finisherKind });
}

/** 即时光束与爆发不会发出弹体命中事件，按已结算的盾损识别目标。 */
export function onBossSpellOp(w, active, op) {
  if (!isAbyss(w) || (op?.type !== 'beam' && op?.type !== 'burst')) return;
  for (const e of w.enemies) if (e.boss)
    observeBossShieldHit(w, e, { team: active.caster?.team, overcharged: active.overcharged });
}

/** 非致死机制脉冲：仅保留玩家最后 1 点生命，防止一击必杀。 */
function emitBossPulse(w, e, baseDamage) {
  const p = w.player, radius = 5.5;
  fx(w, 'burst', e.x, e.y, { z: e.z ?? 0, surfaceId: e.surfaceId, element: BOSS_CATALOG[e.bossProfile]?.hazard ?? 'fire', radius });
  if (p.hp > 0 && !(p.invulnerable > w.time) && sameSurface(e, p) && distance(e, p) <= radius) {
    const amount = Math.min(Math.max(0, p.hp - 1), baseDamage);
    if (amount > 0) {
      p.hp -= amount;
      p.lastHitAt = w.time;
      p.lastHitAmount = amount;
    }
  }
}

/** 使用世界时钟恢复破招窗口，并结算到期惩罚脉冲与狂暴加速。 */
export function stepBossPhases(w, dt) {
  if (!isAbyss(w)) return;
  for (const e of w.enemies) {
    if (!e.boss || !(e.hp > 0) || e.dead) continue;
    const state = checkPhase(w, e);
    // 领域和共鸣纯护盾命中可能只扣盾，没有单独的扣血事件。
    const shieldDropped = (state.observedShield ?? 0) > (e.shield || 0) && e.shieldUntil > w.time;
    let shieldSource;
    if (shieldDropped && state.staggerWindowUntil > w.time && !(e.staggerUntil > w.time)) {
      const seen = new Set(state.seenEffectIds ?? []);
      const resHit = w.effects?.find(effect => effect.kind === 'resonance' && effect.pair &&
        !seen.has(effect.id) && effect.until >= w.time && sameSurface(effect, e) &&
        distance(effect, e) <= (effect.radius ?? 3.5));
      if (resHit) {
        (state.seenEffectIds ??= []).push(resHit.id);
        if (state.seenEffectIds.length > 16) state.seenEffectIds.splice(0, state.seenEffectIds.length - 16);
        shieldSource = { team: 'hero', kind: 'resonance', resonance: true };
      } else {
        const ocField = w.fields?.find(field => field.overcharged === true && field.team !== 'enemy' &&
          field.until >= w.time && sameSurface(field, e) && distance(field, e) <= (field.radius ?? 3));
        if (ocField) shieldSource = { team: 'hero', overcharged: true };
      }
    }
    observeBossShieldHit(w, e, shieldSource);
    state.observedShield = e.shield || 0;
    state.hadShield = state.observedShield > 0;
    if (e.phase >= 3 && Number.isFinite(dt) && dt > 0 && Number.isFinite(e.cooldown) && e.cooldown > w.time) {
      e.cooldown = Math.max(w.time, e.cooldown - dt * .18);
    }
    if (state.staggerWindowUntil > 0 && w.time >= state.staggerWindowUntil) {
      state.staggerWindowUntil = 0;
      state.staggerBreakAccum = 0;
      if (!(e.staggerUntil > w.time) && !(e.stunUntil > w.time) && !(e.freezeUntil > w.time)) {
        emitBossPulse(w, e, e.phase >= 3 ? 9 : 7);
        note(w, e.name + '蓄势完成，引爆破招余波！', 'combat');
      }
    }
    if (e.phase >= 3 && state.staggerWindowUntil <= w.time && !(e.staggerUntil > w.time) && w.time >= state.nextWindowAt) {
      state.staggerWindowUntil = w.time + 5;
      state.staggerBreakAccum = 0;
      state.nextWindowAt = w.time + 11;
      const bossProf = bossProfile(w);
      if (bossProf.stage3WindowShieldPct > 0) {
        const regen = Math.max(24, Math.round((e.maxHp || 240) * bossProf.stage3WindowShieldPct));
        e.shield = Math.max(e.shield || 0, regen);
        e.shieldUntil = Math.max(e.shieldUntil || 0, w.time + 6);
        state.maxShield = Math.max(state.maxShield || 0, e.shield);
        state.observedShield = e.shield;
        state.hadShield = e.shield > 0;
      }
    }
    if (e.phase < 2 || w.time < state.hazardNextAt || e.staggerUntil > w.time || e.stunUntil > w.time || e.freezeUntil > w.time) continue;
    state.hazardNextAt = w.time + (e.phase >= 3 ? 4.2 : 5.5);
    emitBossPulse(w, e, e.phase >= 3 ? 7 : 5);
  }
}

/** 只读投影在场首领，普通首领沿用两阶段上限。 */
export function projectBossSnapshot(w) {
  const boss = w?.enemies?.find(e => e.boss && e.hp > 0 && !e.dead);
  if (!boss) return null;
  const time = w.time ?? 0, abyss = isAbyss(w), state = abyss ? boss.bossState : null;
  const maxPhases = abyss ? MAX_BOSS_PHASES : 2;
  const ratio = boss.hp / Math.max(1, boss.maxHp);
  const inferred = abyss && ratio <= ABYSS_BOSS_THRESHOLDS.stage3 ? 3 : abyss && ratio <= ABYSS_BOSS_THRESHOLDS.stage2 ? 2 : 1;
  const phase = Math.min(maxPhases, Math.max(inferred, savedPhase(boss), state?.phaseEntered || 1));
  const shield = boss.shieldUntil !== Number.MAX_SAFE_INTEGER && boss.shieldUntil <= time ? 0 : Math.max(0, boss.shield || 0);
  const remaining = (state?.staggerWindowUntil || 0) - time;
  const staggerWindow = remaining > 0 ? Math.max(.01, +remaining.toFixed(2)) : 0;
  const staggering = boss.staggerUntil > time, cfg = BOSS_CATALOG[boss.bossProfile];
  let mechanicHint = (hints[boss.bossProfile] ?? hints['sanctum-warden'])[phase - 1];
  if (!abyss && phase === 2) mechanicHint = (cfg?.phaseTwoTitle ?? '二阶段') + '：避开场地裂隙，先清理召来的护卫';
  if (staggerWindow) mechanicHint = '破招弱点窗：以重击、过载或异系共鸣打断蓄势';
  else if (staggering) mechanicHint = '首领失衡易伤，集中火力爆发';
  return { id: boss.id, name: boss.name, hp: Math.max(0, Math.round(boss.hp)),
    maxHp: Math.max(1, Math.round(boss.maxHp || boss.hp || 1)), phase, maxPhases, shield,
    maxShield: Math.max(shield, state?.maxShield || 0), staggerWindow, staggering, mechanicHint, element: cfg?.element ?? 'shadow' };
}
