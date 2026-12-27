import { createTouchLayoutController } from './mobile-layout-editor.mjs';

const clamp = (value, min, max) => Math.min(max, Math.max(min, value));
const OVERCHARGE_MS = 550;
const AUTO_LOCK_REVEAL_MS = 120;
const AUTO_LOCK_SLIDE_PX = 12;
const WEAPON_RANGES = Object.freeze({ balanced: 2.75, greatsword: 3.35, rapier: 4.25 });

export function detectTouchCapability(win = globalThis.window) {
  const flag = new URLSearchParams(win?.location?.search).get('touch');
  if (flag === '1') return true;
  if (flag === '0') return false;
  if (win?.matchMedia?.('(pointer: coarse)')?.matches) return true;
  if (/Android|iPhone|iPad|iPod|Mobile|BiliApp|MicroMessenger/i.test(win?.navigator?.userAgent || '')) return true;
  return Boolean(win?.navigator?.maxTouchPoints > 0 && !win?.matchMedia?.('(pointer: fine)')?.matches);
}

export function computeJoystickAxes(dx, dy, { radius = 54, deadzone = 0.12, sprintThreshold = 0.85 } = {}) {
  const distance = Math.hypot(dx, dy);
  const magnitude = Math.min(1, distance / radius);
  if (magnitude <= deadzone) return { x: 0, y: 0, magnitude: 0, sprint: false, clampedX: 0, clampedY: 0 };
  const x = dx / distance * magnitude, y = dy / distance * magnitude;
  return { x, y, magnitude, sprint: magnitude >= sprintThreshold, clampedX: x * radius, clampedY: y * radius };
}

export function findSmartTarget(state, origin, { maxRange = 8.5, includeMechanisms = false } = {}) {
  function closest(entities, eligible) {
    let best = null, limit = maxRange;
    for (const entity of entities ?? []) {
      if (!eligible(entity) || Math.abs((entity.z ?? 0) - (origin.z ?? 0)) > 1.25) continue;
      const distance = Math.hypot(entity.x - origin.x, entity.y - origin.y);
      if (distance <= limit && (!best || distance < limit)) { best = entity; limit = distance; }
    }
    return best;
  }
  const enemy = closest(state?.combat?.enemies, e => e.hp > 0 && e.kind !== 'decoy');
  const chosen = enemy ?? closest(state?.combat?.props, e => {
    if (e.hp != null && e.hp <= 0) return false;
    if (!includeMechanisms) return /crate|barrel/.test(e.kind);
    if (e.kind === 'trial-stele' || e.descentLanding) return false;
    if ((e.kind === 'lightning-rod' || e.kind === 'wind-turbine') && e.active) return false;
    return /rod|turbine|prism|canister|obelisk|crate|barrel/.test(e.kind) || e.hp > 0;
  });
  if (chosen) return { id: chosen.id, x: chosen.x, y: chosen.y, z: chosen.z ?? 0, surfaceId: chosen.surfaceId ?? null, worldSpace: true };
  let dx = origin.aimX ?? 1, dy = origin.aimY ?? 0;
  if (!dx && !dy) dx = 1;
  const length = Math.hypot(dx, dy);
  return { x: origin.x + 3.5 * dx / length, y: origin.y + 3.5 * dy / length,
    z: origin.z ?? 0, surfaceId: origin.surfaceId ?? null, worldSpace: true };
}

export function isInsideCancelZone(x, y, rect) {
  return Boolean(rect && x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom);
}

/** 智能自动挥剑索敌：仅匹配当前武器近战有效圈内的存活敌人或可破坏桶箱，无目标返回 null（避免空挥触发减速）。 */
export function findAutoMeleeTarget(state, origin, { weaponRange } = {}) {
  if (!origin) return null;
  const weaponKey = state?.combat?.player?.weapon || state?.world?.weapon || 'balanced';
  const baseRange = Number.isFinite(weaponRange) ? weaponRange : (WEAPON_RANGES[weaponKey] ?? WEAPON_RANGES.balanced);
  const maxRange = baseRange + 1.4;
  function closest(entities, eligible) {
    let best = null, limit = maxRange;
    for (const entity of entities ?? []) {
      if (!eligible(entity) || Math.abs((entity.z ?? 0) - (origin.z ?? 0)) > 1.25) continue;
      const distance = Math.hypot(entity.x - origin.x, entity.y - origin.y);
      if (distance <= limit && (!best || distance < limit)) { best = entity; limit = distance; }
    }
    return best;
  }
  const enemy = closest(state?.combat?.enemies, e => e.hp > 0 && e.kind !== 'decoy');
  const chosen = enemy ?? closest(state?.combat?.props, e => (e.hp == null || e.hp > 0) && /crate|barrel/.test(e.kind));
  if (!chosen) return null;
  return { id: chosen.id, x: chosen.x, y: chosen.y, z: chosen.z ?? 0, surfaceId: chosen.surfaceId ?? null, worldSpace: true };
}

/** 判断手指是否滑入挥剑自动锁定槽（附带 12px 触控容错垫）。 */
export function isInsideAutoLockZone(x, y, rect, pad = 12) {
  if (!rect || !(rect.width > 0) || !(rect.height > 0)) return false;
  const right = Number.isFinite(rect.right) ? rect.right : rect.left + rect.width;
  const bottom = Number.isFinite(rect.bottom) ? rect.bottom : rect.top + rect.height;
  return x >= rect.left - pad && x <= right + pad && y >= rect.top - pad && y <= bottom + pad;
}

export function computeWheelAimTarget(origin, dx, dy, { radius = 72, maxRange = 15, cancelDistance = 98,
  cancelAngleMin = -135, cancelAngleMax = -45, clientX, clientY, cancelRect } = {}) {
  const dist = Math.hypot(dx, dy), ratio = Math.min(1, dist / radius);
  const angle = Math.atan2(dy, dx) * 180 / Math.PI;
  const scale = maxRange * ratio / (dist || 1);
  const target = { x: origin.x + dx * scale, y: origin.y + dy * scale,
    z: origin.z ?? 0, surfaceId: origin.surfaceId ?? null, worldSpace: true };
  const cancelled = cancelRect ? isInsideCancelZone(clientX, clientY, cancelRect)
    : dist >= cancelDistance && angle >= cancelAngleMin && angle <= cancelAngleMax;
  return { target, ratio, isAiming: dist >= 16, cancelled };
}

export function mountMobileControls({ doc, win, canvas, input, movement, getState, unlockedSlots, castSlot,
  beginCharge, cancelCharge, isModalOpen, onTone, showEvent }) {
  const get = id => doc.getElementById(id);
  function element(tag, parent, id, text) {
    const node = doc.createElement(tag);
    if (id) node.id = id;
    if (text) node.textContent = text;
    if (tag === 'button') node.type = 'button';
    parent.append(node);
    return node;
  }
  const root = element('div', get('worldHud'), 'mobileControlsRoot');
  root.hidden = true;
  const zone = element('div', root, 'mobileJoystickZone');
  const base = element('div', zone, 'mobileJoystickBase');
  const stick = element('div', base, 'mobileJoystickStick');
  const cluster = element('div', root, 'mobileActionCluster');
  const attack = element('button', cluster, 'mobileAttackBtn', '挥剑');
  attack.setAttribute('aria-label', '近战挥剑');
  const dash = element('button', cluster, 'mobileDashBtn', '闪避');
  dash.setAttribute('aria-label', '双段闪避');
  const svg = doc.createElementNS('http://www.w3.org/2000/svg', 'svg');
  const arc = doc.createElementNS(svg.namespaceURI, 'circle');
  svg.setAttribute('viewBox', '0 0 56 56'); svg.setAttribute('aria-hidden', 'true');
  for (const [key, value] of Object.entries({ cx: 28, cy: 28, r: 25, pathLength: 100 })) arc.setAttribute(key, value);
  svg.append(arc); dash.append(svg);
  const count = element('b', dash);
  const interact = element('button', cluster, 'mobileInteractBtn');
  interact.setAttribute('aria-label', '激活交互');
  const borrowedButton = element('button', cluster, 'mobileBorrowedBtn');
  borrowedButton.setAttribute('aria-label', '\u65bd\u653e\u501f\u7528\u79d8\u5178');
  borrowedButton.hidden = true;
  const borrowedName = element('span', borrowedButton, null, '\u79d8\u5178');
  const borrowedCooldown = element('small', borrowedButton);
  const wheel = element('div', cluster, 'mobileSkillWheel');
  const vector = element('div', root, 'mobileAimVector');
  const cancel = element('div', root, 'mobileSkillCancelZone', '取消施法');
  cancel.setAttribute('aria-label', '拖到此处取消施法');
  cancel.hidden = vector.hidden = true;
  const lockZone = element('div', root, 'mobileAttackLockZone', '🔒 上滑锁定');
  lockZone.setAttribute('aria-hidden', 'true');
  lockZone.hidden = true;
  const pauseBtn = element('button', root, 'mobilePauseBtn', '⏸ 暂停');
  pauseBtn.setAttribute('aria-label', '战术暂停或继续');
  pauseBtn.setAttribute('aria-pressed', 'false');

  const removers = [], fingers = new Map(), buttons = new Map(), cdStates = new Map();
  let touchMode = false, joystick = null, attacker = null, attackerStart = null, lockRevealTimer = null, lockArmed = false;
  let autoAttackLocked = false, autoSwinging = false, skill = null, interval, pausedByEditor = false;
  let layoutCtrl = null;
  const CD_FLASH_MS = 520;
  const CD_CUT_FLASH_MS = 260;
  const CD_CUT_POP_MS = 560;
  const MANA_DENY_MS = 180;
  const PRESS_PULSE_MS = 260;
  const pulseTimers = new WeakMap();
  const haptic = (ms = 10) => {
    try { win?.navigator?.vibrate?.(ms); } catch {}
  };
  const triggerBtnPulse = (btn, cls = 'is-touch-pulse', ms = PRESS_PULSE_MS) => {
    if (!btn?.classList) return;
    const prev = pulseTimers.get(btn);
    if (prev != null) stopTimer(prev);
    btn.classList.toggle(cls, false);
    void btn.offsetWidth;
    btn.classList.toggle(cls, true);
    const id = getTimerFn()(() => {
      pulseTimers.delete(btn);
      btn.classList.toggle(cls, false);
    }, ms);
    id?.unref?.();
    pulseTimers.set(btn, id);
  };
  const emitDoc = (type, detail) => {
    try {
      const EventCtor = win?.CustomEvent ?? globalThis.CustomEvent;
      if (typeof EventCtor === 'function') doc?.dispatchEvent?.(new EventCtor(type, { detail }));
    } catch {}
  };
  const getTimerFn = () => (typeof win.setTimeout === 'function' ? win.setTimeout.bind(win) : setTimeout);
  const stopTimer = id => { if (id != null) (win.clearTimeout?.(id) ?? clearTimeout(id)); };
  const setCss = (el, key, value) => {
    if (!el?.style) return;
    if (typeof el.style.setProperty === 'function') el.style.setProperty(key, value);
    else el.style[key] = value;
  };
  const clearCss = (el, key) => {
    if (!el?.style) return;
    if (typeof el.style.removeProperty === 'function') el.style.removeProperty(key);
    else delete el.style[key];
  };
  const clearCutPop = st => {
    stopTimer(st?.popTimer);
    if (st) st.popTimer = null;
    st?.cutPopEl?.remove?.();
    if (st) st.cutPopEl = null;
  };
  const clearCdState = btn => {
    const st = cdStates.get(btn);
    if (st) {
      stopTimer(st.timer);
      stopTimer(st.cutTimer);
      stopTimer(st.denyTimer);
      clearCutPop(st);
    }
    cdStates.delete(btn);
    if (!btn) return;
    delete btn.dataset.cdState;
    delete btn.dataset.cdSoon;
    delete btn.dataset.manaLow;
    btn.classList?.toggle?.('is-cd-ready-flash', false);
    btn.classList?.toggle?.('is-cd-cut-flash', false);
    btn.classList?.toggle?.('is-mana-deny', false);
    clearCss(btn, '--cd-remain');
    clearCss(btn, '--cd-progress');
  };
  const triggerMobileManaDeny = btn => {
    if (!btn) return;
    let st = cdStates.get(btn);
    if (!st) {
      st = { prev: 0, prevTime: null, peak: 0, soonPlayed: false, timer: null, cutTimer: null, popTimer: null, denyTimer: null, cutPopEl: null, sig: '', spellId: '' };
      cdStates.set(btn, st);
    }
    stopTimer(st.denyTimer);
    btn.classList?.toggle?.('is-mana-deny', false);
    void btn.offsetWidth;
    btn.classList?.toggle?.('is-mana-deny', true);
    st.denyTimer = getTimerFn()(() => { st.denyTimer = null; btn.classList?.toggle?.('is-mana-deny', false); }, MANA_DENY_MS);
    st.denyTimer?.unref?.();
    onTone?.('manaDeny');
  };
  const updateMobileCd = (btn, { spell, remaining, expectedTotal, manaLow, time }) => {
    if (!spell) { clearCdState(btn); return; }
    let st = cdStates.get(btn);
    if (!st) {
      st = { prev: 0, prevTime: null, peak: 0, soonPlayed: false, timer: null, cutTimer: null, popTimer: null, denyTimer: null, cutPopEl: null, sig: '', spellId: spell.id ?? '' };
      cdStates.set(btn, st);
    }
    if ((spell.id ?? '') !== st.spellId) {
      stopTimer(st.timer); stopTimer(st.cutTimer); clearCutPop(st);
      st.prev = 0; st.prevTime = null; st.peak = 0; st.soonPlayed = false; st.timer = null; st.cutTimer = null; st.sig = ''; st.spellId = spell.id ?? '';
      btn.classList?.toggle?.('is-cd-ready-flash', false);
      btn.classList?.toggle?.('is-cd-cut-flash', false);
    }
    if (remaining > 0) {
      if (st.prev <= 0 || remaining > st.peak) {
        st.peak = Math.max(remaining, expectedTotal, 0.2);
        st.soonPlayed = false;
      } else if (st.prevTime != null) {
        const expectedRemain = Math.max(0, st.prev - Math.max(0, time - st.prevTime));
        const drop = expectedRemain - remaining;
        if (drop >= 0.25) {
          stopTimer(st.cutTimer);
          clearCutPop(st);
          btn.classList?.toggle?.('is-cd-cut-flash', false);
          void btn.offsetWidth;
          btn.classList?.toggle?.('is-cd-cut-flash', true);
          st.cutTimer = getTimerFn()(() => { st.cutTimer = null; btn.classList?.toggle?.('is-cd-cut-flash', false); }, CD_CUT_FLASH_MS);
          st.cutTimer?.unref?.();
          const pop = doc.createElement?.('em');
          if (pop) {
            pop.className = 'v4-cd-cut-pop';
            pop.textContent = `-${drop.toFixed(1)}s`;
            pop.setAttribute?.('aria-hidden', 'true');
            btn.append?.(pop);
            st.cutPopEl = pop;
            st.popTimer = getTimerFn()(() => { st.popTimer = null; pop.remove?.(); if (st.cutPopEl === pop) st.cutPopEl = null; }, CD_CUT_POP_MS);
            st.popTimer?.unref?.();
          }
          onTone?.('cdCut');
        }
      }
      if (st.timer != null) { stopTimer(st.timer); st.timer = null; btn.classList?.toggle?.('is-cd-ready-flash', false); }
      const isSoon = remaining <= 0.5 && st.peak >= 1.5;
      if (isSoon) {
        btn.dataset.cdSoon = '1';
        if (!st.soonPlayed) { st.soonPlayed = true; onTone?.('cdCharge'); }
      } else {
        delete btn.dataset.cdSoon;
      }
      const remainRatio = clamp(remaining / Math.max(st.peak, 0.2), 0, 1);
      const sig = `cooling|${remainRatio.toFixed(4)}|0|${isSoon ? 1 : 0}`;
      if (st.sig !== sig) {
        st.sig = sig;
        btn.dataset.cdState = 'cooling';
        btn.dataset.manaLow = '0';
        setCss(btn, '--cd-remain', remainRatio.toFixed(4));
        setCss(btn, '--cd-progress', (1 - remainRatio).toFixed(4));
      }
    } else {
      if (st.prev > 0) {
        stopTimer(st.timer);
        btn.classList?.toggle?.('is-cd-ready-flash', false);
        void btn.offsetWidth;
        btn.classList?.toggle?.('is-cd-ready-flash', true);
        st.timer = getTimerFn()(() => { st.timer = null; btn.classList?.toggle?.('is-cd-ready-flash', false); }, CD_FLASH_MS);
        st.timer?.unref?.();
      }
      st.peak = 0;
      st.soonPlayed = false;
      delete btn.dataset.cdSoon;
      const manaFlag = manaLow ? '1' : '0';
      const sig = `ready|0|${manaFlag}|0`;
      if (st.sig !== sig) {
        st.sig = sig;
        btn.dataset.cdState = 'ready';
        btn.dataset.manaLow = manaFlag;
        setCss(btn, '--cd-remain', '0');
        setCss(btn, '--cd-progress', '1');
      }
    }
    st.prev = remaining;
    st.prevTime = time;
  };
  const now = () => win.performance.now();
  const origin = () => movement?.position ?? getState()?.world;
  const inWorld = state => Boolean(touchMode && state?.world && !doc.hidden && !isModalOpen() &&
    !doc.querySelector('dialog[open], #abyssBoonOverlay:not([hidden]), #tierUpgradeOverlay:not([hidden]), .v45-eg-event:not([hidden])'));
  const playable = () => {
    const state = getState();
    return inWorld(state) && !layoutCtrl?.isEditing() && !state.world.paused && !state.world.tacticalPaused && !state.combat?.defeated;
  };
  function on(node, event, handler, options) {
    node?.addEventListener(event, handler, options);
    removers.push(() => node?.removeEventListener(event, handler, options));
  }
  function capture(node, e) {
    e.preventDefault();
    try { node.setPointerCapture?.(e.pointerId); } catch {}
  }
  function resetStick() {
    if (!joystick) return;
    joystick = null;
    base.classList.remove('is-sprinting', 'is-active');
    stick.style.transform = '';
    input.setVirtualAxes({ x: 0, y: 0, sprint: false });
  }
  on(zone, 'pointerdown', e => {
    if (joystick || !playable() || e.button !== 0) return;
    capture(zone, e);
    const box = zone.getBoundingClientRect();
    joystick = { id: e.pointerId, x: e.clientX, y: e.clientY };
    const half = base.offsetWidth / 2;
    base.style.left = `${clamp(e.clientX - box.left, half, box.width - half)}px`;
    base.style.top = `${clamp(e.clientY - box.top, half, box.height - half)}px`;
    base.classList.add('is-active');
    emitDoc('ashwood:touch-action-activity', { source: 'joystick' });
  });
  on(zone, 'pointermove', e => {
    if (joystick?.id !== e.pointerId) return;
    const axes = computeJoystickAxes(e.clientX - joystick.x, e.clientY - joystick.y);
    input.setVirtualAxes(axes);
    stick.style.transform = `translate(${axes.clampedX}px,${axes.clampedY}px)`;
    base.classList.toggle('is-sprinting', axes.sprint);
  });
  function lockTarget() {
    const target = findSmartTarget(getState(), origin());
    input.setVirtualTarget(target);
    return target;
  }
  function resolveAutoLockDir() {
    if (attack.dataset?.lockDir === 'down') return 'down';
    const ar = attack.getBoundingClientRect?.();
    return ar && ar.height > 0 && ar.top > 0 && ar.top < 110 ? 'down' : 'up';
  }
  function hideAutoLockSlot() {
    stopTimer(lockRevealTimer);
    lockRevealTimer = null;
    lockArmed = false;
    lockZone.hidden = true;
    lockZone.classList?.toggle?.('is-hover-lock', false);
    attack.classList?.toggle?.('is-lock-armed', false);
  }
  function showAutoLockSlot() {
    if (attacker === null || autoAttackLocked || !playable()) return;
    const dir = attackerStart?.dir || resolveAutoLockDir();
    const rootRect = root.getBoundingClientRect?.() ?? { left: 0, top: 0, width: 400, height: 800 };
    const ar = attack.getBoundingClientRect?.();
    if (ar && ar.width > 0 && ar.height > 0) {
      const cx = ar.left + ar.width / 2 - rootRect.left;
      const top = dir === 'down'
        ? ar.bottom - rootRect.top + 14
        : ar.top - rootRect.top - 50;
      lockZone.style.left = `${Math.round(clamp(cx, 54, Math.max(54, rootRect.width - 54)))}px`;
      lockZone.style.top = `${Math.round(clamp(top, 8, Math.max(8, rootRect.height - 46)))}px`;
    }
    lockZone.dataset.lockDir = dir;
    lockZone.textContent = lockArmed ? '松手锁定' : (dir === 'down' ? '🔒 下滑锁定' : '🔒 上滑锁定');
    lockZone.hidden = false;
  }
  function stopAutoSwing() {
    if (!autoSwinging) return;
    autoSwinging = false;
    attack.classList?.remove?.('is-holding', 'is-auto-fighting');
    input.setVirtualTarget(null);
    input.triggerAction('attack-end');
    emitDoc('ashwood:mobile-attack-hold', { active: false });
  }
  function setAutoAttack(enabled, { notify = true } = {}) {
    const next = Boolean(enabled);
    if (next === autoAttackLocked) return;
    autoAttackLocked = next;
    hideAutoLockSlot();
    if (autoAttackLocked) {
      attack.classList?.add?.('is-auto-locked');
      attack.classList?.toggle?.('is-auto-standby', true);
      attack.dataset.autoState = 'standby';
      attack.textContent = '待敌 🔒';
      haptic(16);
      if (notify) showEvent?.('已锁定自动挥剑（近敌自动连斩，无怪照常疾跑；轻点取消）');
      syncAutoAttack();
    } else {
      stopAutoSwing();
      attack.classList?.remove?.('is-auto-locked', 'is-auto-fighting', 'is-auto-standby');
      delete attack.dataset.autoState;
      attack.textContent = '挥剑';
      if (notify) showEvent?.('已关闭自动挥剑');
    }
  }
  function syncAutoAttack() {
    if (!autoAttackLocked) return;
    if (!playable()) {
      setAutoAttack(false, { notify: false });
      return;
    }
    if (skill !== null) {
      stopAutoSwing();
      attack.classList?.add?.('is-auto-standby');
      attack.dataset.autoState = 'standby';
      attack.textContent = '施法中 🔒';
      return;
    }
    const resolveAuto = () => findAutoMeleeTarget(getState(), origin());
    const target = resolveAuto();
    if (target) {
      input.setVirtualTarget(target);
      attack.classList?.remove?.('is-auto-standby');
      attack.classList?.add?.('is-auto-fighting', 'is-holding');
      attack.dataset.autoState = 'fighting';
      attack.textContent = '连斩 🔒';
      if (!autoSwinging) {
        autoSwinging = true;
        input.triggerAction('attack-start', target);
        emitDoc('ashwood:mobile-attack-hold', { active: true, resolveTarget: resolveAuto });
      }
    } else {
      stopAutoSwing();
      attack.classList?.add?.('is-auto-standby');
      attack.dataset.autoState = 'standby';
      attack.textContent = '待敌 🔒';
    }
  }
  function endAttack() {
    hideAutoLockSlot();
    attackerStart = null;
    if (attacker === null) return;
    attacker = null;
    attack.classList?.remove?.('is-holding');
    input.setVirtualTarget(null);
    input.triggerAction('attack-end');
    emitDoc('ashwood:mobile-attack-hold', { active: false });
  }
  on(attack, 'pointerdown', e => {
    if (layoutCtrl?.isEditing() || !playable() || e.button !== 0) return;
    if (autoAttackLocked) {
      capture(attack, e);
      haptic(8);
      setAutoAttack(false);
      return;
    }
    if (attacker !== null) return;
    capture(attack, e);
    attacker = e.pointerId;
    attackerStart = { x: e.clientX, y: e.clientY, startMs: now(), dir: resolveAutoLockDir() };
    lockArmed = false;
    stopTimer(lockRevealTimer);
    lockRevealTimer = getTimerFn()(() => {
      lockRevealTimer = null;
      showAutoLockSlot();
    }, AUTO_LOCK_REVEAL_MS);
    lockRevealTimer?.unref?.();
    const target = lockTarget();
    attack.classList?.add?.('is-holding');
    triggerBtnPulse(attack, 'is-strike-pulse', 240);
    haptic(10);
    input.triggerAction('attack-start', target);
    emitDoc('ashwood:touch-action-activity', { source: 'attack' });
    emitDoc('ashwood:mobile-attack-hold', { active: true, resolveTarget: lockTarget });
  });
  on(attack, 'pointermove', e => {
    if (attacker !== e.pointerId || !attackerStart || autoAttackLocked) return;
    const dx = e.clientX - attackerStart.x;
    const dy = e.clientY - attackerStart.y;
    const dir = attackerStart.dir;
    const toward = dir === 'down' ? dy : -dy;
    if (toward >= AUTO_LOCK_SLIDE_PX && lockZone.hidden) showAutoLockSlot();
    if (!lockZone.hidden) {
      const rect = lockZone.getBoundingClientRect?.();
      const hasRealRect = Boolean(rect && rect.width > 0 && rect.height > 0 && (rect.left !== 0 || rect.top !== 0 || rect.width < 200));
      const inside = hasRealRect
        ? isInsideAutoLockZone(e.clientX, e.clientY, rect, 12)
        : toward >= 40 && Math.abs(dx) <= 44;
      lockArmed = inside;
      lockZone.classList?.toggle?.('is-hover-lock', inside);
      attack.classList?.toggle?.('is-lock-armed', inside);
      lockZone.textContent = inside ? '松手锁定' : (dir === 'down' ? '🔒 下滑锁定' : '🔒 上滑锁定');
    }
  });
  on(dash, 'pointerdown', e => {
    if (!playable() || e.button !== 0) return;
    capture(dash, e);
    const state = getState(), p = movement?.position ?? state?.world;
    if ((p?.dashCharges ?? 2) <= 0 && (p?.dashRechargeAt ?? 0) > (movement?.combatTime ?? state?.time ?? 0)) {
      triggerBtnPulse(dash, 'is-dash-empty', 220);
      haptic(18);
      return;
    }
    const holdingAny = attacker !== null || autoSwinging;
    lockTarget();
    triggerBtnPulse(dash, 'is-touch-pulse', 260);
    haptic(12);
    input.triggerAction('dash');
    emitDoc('ashwood:touch-action-activity', { source: 'dash' });
    emitDoc('ashwood:mobile-dash', { holding: holdingAny });
    if (!holdingAny) input.setVirtualTarget(null);
  });
  on(pauseBtn, 'click', e => {
    e?.stopPropagation?.();
    if (layoutCtrl?.isEditing()) return;
    const st = getState();
    if (st?.combat?.defeated) return;
    get('pauseButton')?.click?.();
    onTone?.('tab');
    sync();
  });
  on(interact, 'click', () => {
    if (playable() && !get('interaction').hidden) {
      triggerBtnPulse(interact, 'is-touch-pulse', 240);
      haptic(10);
      emitDoc('ashwood:touch-action-activity', { source: 'interact' });
      get('activateButton').click();
    }
  });
  on(wheel, 'contextmenu', e => e.preventDefault());
  on(borrowedButton, 'pointerdown', e => {
    if (!playable() || borrowedButton.disabled || e.button !== 0) return;
    if (borrowedButton.dataset.manaLow === '1' && borrowedButton.dataset.cdState !== 'cooling') {
      e.preventDefault();
      triggerMobileManaDeny(borrowedButton);
      return;
    }
    e.preventDefault(); capture(borrowedButton, e);
    triggerBtnPulse(borrowedButton, 'is-cast-pulse', 280);
    haptic(12);
    emitDoc('ashwood:touch-action-activity', { source: 'borrowed' });
    const target = findSmartTarget(getState(), origin(), { maxRange: 15, includeMechanisms: true });
    castSlot('borrowed', false, target);
  });

  function aim(e) {
    const dx = e.clientX - skill.x, dy = e.clientY - skill.y;
    const aiming = Math.hypot(dx, dy) >= 16;
    cancel.hidden = vector.hidden = !aiming;
    const result = computeWheelAimTarget(origin(), dx, dy, { clientX: e.clientX, clientY: e.clientY,
      cancelRect: aiming ? cancel.getBoundingClientRect() : null });
    if (aiming) {
      vector.style.width = `${result.ratio * 72}px`;
      vector.style.transform = `rotate(${Math.atan2(dy, dx)}rad)`;
      vector.classList.toggle('is-cancelling', result.cancelled);
      cancel.classList.toggle('is-selected', result.cancelled);
    }
    return result;
  }
  function endSkill(e, release = false) {
    if (!skill) return;
    const { slot, button, start, key, timer } = skill;
    const result = release && playable() && !button.hidden && !button.disabled ? aim(e) : null;
    skill = null;
    win.clearTimeout(timer); cancelCharge(key);
    button.classList.remove('is-charging', 'is-overcharged-ready');
    vector.classList.remove('is-cancelling');
    cancel.classList.remove('is-selected');
    cancel.hidden = vector.hidden = true;
    if (result && !result.cancelled) {
      const target = result.isAiming ? result.target : findSmartTarget(getState(), origin(), { maxRange: 15, includeMechanisms: true });
      triggerBtnPulse(button, 'is-cast-pulse', 280);
      haptic(12);
      castSlot(slot, now() - start >= OVERCHARGE_MS, target);
    }
    if (autoAttackLocked) syncAutoAttack();
  }
  on(wheel, 'pointerdown', e => {
    const button = e.target.closest('button');
    if (!button || button.disabled || skill || e.button !== 0 || !playable()) return;
    if (button.dataset.manaLow === '1' && button.dataset.cdState !== 'cooling') {
      e.preventDefault();
      triggerMobileManaDeny(button);
      return;
    }
    capture(button, e);
    emitDoc('ashwood:touch-action-activity', { source: 'skill' });
    const slot = button.dataset.slot, key = `mobile-${slot}`;
    skill = { slot, key, button, id: e.pointerId, x: e.clientX, y: e.clientY, start: now() };
    if (autoAttackLocked) syncAutoAttack();
    beginCharge(key, slot); button.classList.add('is-charging');
    skill.timer = win.setTimeout(() => { button.classList.add('is-overcharged-ready'); haptic(16); }, OVERCHARGE_MS);
    const box = root.getBoundingClientRect();
    vector.style.left = `${e.clientX - box.left}px`; vector.style.top = `${e.clientY - box.top}px`;
  });
  on(wheel, 'pointermove', e => { if (skill?.id === e.pointerId && origin()) aim(e); });
  for (const name of ['pointerup', 'pointercancel', 'lostpointercapture']) {
    on(zone, name, e => { if (joystick?.id === e.pointerId) resetStick(); });
    on(attack, name, e => {
      if (attacker !== e.pointerId) return;
      if (name === 'pointerup' && lockArmed && playable()) {
        endAttack();
        setAutoAttack(true);
      } else {
        endAttack();
      }
    });
    on(wheel, name, e => { if (skill?.id === e.pointerId) endSkill(e, name === 'pointerup'); });
    on(canvas, name, e => fingers.delete(e.pointerId));
  }
  // Capture before the canvas's desktop melee-prediction listener.
  on(canvas, 'pointerdown', e => {
    if (e.pointerType !== 'touch' || !inWorld(getState())) return;
    e.stopImmediatePropagation();
    if (fingers.size === 2) return;
    capture(canvas, e); fingers.set(e.pointerId, { x: e.clientX, y: e.clientY });
  }, true);
  on(canvas, 'pointermove', e => {
    const finger = fingers.get(e.pointerId);
    if (!finger) return;
    const other = [...fingers.values()].find(p => p !== finger);
    if (other) {
      const before = Math.hypot(finger.x - other.x, finger.y - other.y);
      const after = Math.hypot(e.clientX - other.x, e.clientY - other.y);
      if (before && after) input.triggerAction('zoom', 1000 * Math.log(before / after));
    }
    finger.x = e.clientX; finger.y = e.clientY;
  });

  function reset() {
    resetStick();
    endAttack();
    if (autoAttackLocked) setAutoAttack(false, { notify: false });
    endSkill();
    fingers.clear();
  }
  function sync(state = getState()) {
    const editing = Boolean(layoutCtrl?.isEditing());
    root.hidden = !inWorld(state);
    if (root.hidden || (!editing && (state.world.paused || state.world.tacticalPaused || state.combat?.defeated))) reset();
    if (root.hidden) return;
    if (editing) {
      layoutCtrl?.apply();
    } else if (autoAttackLocked) {
      syncAutoAttack();
    } else if (attacker !== null) {
      lockTarget();
    }
    const slots = unlockedSlots(state.profile);
    for (const [slot, button] of buttons) button.hidden = !slots.includes(slot);
    for (const [index, slot] of slots.entries()) {
      let button = buttons.get(slot);
      if (!button) {
        button = element('button', wheel); button.dataset.slot = slot;
        element('b', button, null, slot.toUpperCase()); element('span', button); element('small', button);
        buttons.set(slot, button);
      }
      const outer = slots.length > 4 && index >= 4;
      const arcAngle = outer
        ? (slots.length === 5 ? 0.78 : (index === 4 ? 0.48 : 1.12))
        : (Math.min(slots.length, 4) === 1 ? Math.PI / 4 : index * Math.PI / (2 * (Math.min(slots.length, 4) - 1)));
      const ring = outer ? 1.55 : 1;
      button.style.setProperty('--arc-x', `${Math.cos(arcAngle) * ring}`);
      button.style.setProperty('--arc-y', `${Math.sin(arcAngle) * ring}`);
      if (outer) {
        const shortAngle = index === 4 ? 0.12 : 0.56;
        button.style.setProperty('--short-arc-x', `${Math.cos(shortAngle) * ring}`);
        button.style.setProperty('--short-arc-y', `${Math.sin(shortAngle) * ring}`);
      } else {
        button.style.removeProperty('--short-arc-x');
        button.style.removeProperty('--short-arc-y');
      }
      const spell = state.combat?.skills?.find(s => s.slot === slot);
      const remaining = Math.max(0, (state.world.cooldowns?.[slot] ?? 0) - state.time);
      const zoneCd = state.world?.zone?.cooldownScale;
      const altarScale = (state.combat?.player?.altarBoon?.until ?? 0) > state.time ? 0.75 : 1;
      const cdScale = (state.profile?.bonuses?.cooldownScale || 1) * (Number.isFinite(zoneCd) ? zoneCd : 1) * altarScale;
      const expectedTotal = spell?.cooldown > 0 ? spell.cooldown * cdScale : 0;
      const mana = state.world?.mana ?? state.combat?.player?.mana;
      const manaLow = Boolean(spell && Number.isFinite(mana) && Number.isFinite(spell.manaCost) && mana < spell.manaCost);
      button.dataset.element = spell?.element ?? '';
      button.children[1].textContent = spell?.name ?? '空槽';
      button.children[2].textContent = remaining > 0 ? remaining.toFixed(1) : '';
      button.children[2].hidden = remaining <= 0;
      button.disabled = !spell || remaining > 0 || state.world.paused || state.world.tacticalPaused;
      updateMobileCd(button, { spell, remaining, expectedTotal, manaLow, time: state.time ?? 0 });
    }
    if (skill && (skill.button.hidden || skill.button.disabled)) endSkill();
    const p = movement?.position ?? state.world, charges = p.dashCharges ?? 2;
    const fill = charges >= 2 ? 1 : clamp(1 - ((p.dashRechargeAt ?? 0) - (movement?.combatTime ?? state.time)) / 1.8, 0, 1);
    arc.style.strokeDashoffset = String(100 * (1 - fill)); count.textContent = String(charges);
    interact.hidden = !get('interaction') || get('interaction').hidden;
    if (!interact.hidden) interact.textContent = get('activateButton').textContent.trim();
    const paused = Boolean(state.world?.tacticalPaused);
    pauseBtn.textContent = paused ? '▶ 继续' : '⏸ 暂停';
    pauseBtn.classList?.toggle?.('is-paused', paused);
    pauseBtn.setAttribute('aria-pressed', String(paused));
    pauseBtn.disabled = Boolean(state.combat?.defeated);
    const borrowed = state.combat?.player?.borrowed;
    const hasBorrowed = Boolean(borrowed?.skill && (borrowed.until == null || borrowed.until > state.time));
    borrowedButton.hidden = !hasBorrowed;
    if (hasBorrowed) {
      const key = 'borrowed:' + borrowed.skill.id;
      const remaining = Math.max(0, (state.world.cooldowns?.[key] ?? 0) - state.time);
      const zoneCd = state.world?.zone?.cooldownScale;
      const altarScale = (state.combat?.player?.altarBoon?.until ?? 0) > state.time ? 0.75 : 1;
      const cdScale = (state.profile?.bonuses?.cooldownScale || 1) * (Number.isFinite(zoneCd) ? zoneCd : 1) * altarScale;
      const expectedTotal = borrowed.skill?.cooldown > 0 ? borrowed.skill.cooldown * cdScale : 0;
      const mana = state.world?.mana ?? state.combat?.player?.mana;
      const manaLow = Boolean(Number.isFinite(mana) && Number.isFinite(borrowed.skill?.manaCost) && mana < borrowed.skill.manaCost);
      borrowedButton.dataset.element = borrowed.skill?.element ?? '';
      borrowedName.textContent = borrowed.skill.name || '\u79d8\u5178';
      borrowedCooldown.textContent = remaining > 0 ? remaining.toFixed(1) : '';
      borrowedCooldown.hidden = remaining <= 0;
      borrowedButton.disabled = remaining > 0 || state.world.paused || state.world.tacticalPaused;
      updateMobileCd(borrowedButton, { spell: borrowed.skill, remaining, expectedTotal, manaLow, time: state.time ?? 0 });
    } else {
      clearCdState(borrowedButton);
    }
  }

  const html = doc.documentElement, viewport = win.visualViewport;
  function viewportChanged() {
    if (!touchMode) return;
    const height = viewport?.height ?? win.innerHeight, focus = doc.activeElement;
    const editing = /^(INPUT|TEXTAREA)$/.test(focus?.tagName) && focus.closest('.camp-panel, dialog[open]');
    const offset = editing ? Math.max(0, win.innerHeight - height - (viewport?.offsetTop ?? 0)) : 0;
    html.style.setProperty('--aw-vvh', `${height}px`);
    html.style.setProperty('--aw-kb-offset', `${offset}px`);
    if (offset > 0) focus.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  }
  function clearViewport() {
    html.style.removeProperty('--aw-vvh'); html.style.removeProperty('--aw-kb-offset');
  }
  on(viewport, 'resize', viewportChanged); on(viewport, 'scroll', viewportChanged);
  on(doc, 'focusin', viewportChanged); on(doc, 'focusout', () => win.queueMicrotask(viewportChanged));
  on(win, 'blur', reset); on(doc, 'visibilitychange', () => sync());
  function setTouchMode(enabled) {
    touchMode = Boolean(enabled); html.dataset.touchMode = touchMode ? '1' : '0';
    win.clearInterval(interval);
    if (touchMode) { viewportChanged(); interval = win.setInterval(sync, 120); }
    else clearViewport();
    sync();
  }
  on(doc, 'pointerdown', e => {
    if (e.pointerType === 'touch' && !touchMode) setTouchMode(true);
  }, { capture: true, passive: true });
  layoutCtrl = createTouchLayoutController({
    doc,
    win,
    root,
    elements: { zone, attack, dash, wheel, interact, borrowed: borrowedButton, pause: pauseBtn },
    onEditModeChange(editing) {
      if (editing) {
        reset();
        const st = getState();
        if (st?.world && !st.world.tacticalPaused && !st.world.paused) {
          pausedByEditor = true;
          get('pauseButton')?.click?.();
        } else {
          pausedByEditor = false;
        }
      } else if (pausedByEditor) {
        pausedByEditor = false;
        const st = getState();
        if (st?.world?.tacticalPaused) get('pauseButton')?.click?.();
      }
      sync();
    },
    onToast: msg => showEvent?.(msg),
  });
  on(doc, 'ashwood:open-touch-layout', () => {
    if (touchMode && inWorld(getState())) layoutCtrl?.open();
  });
  on(doc, 'ashwood:mobile-strike-pulse', () => {
    triggerBtnPulse(attack, 'is-strike-pulse', 220);
  });
  setTouchMode(detectTouchCapability(win));
  return {
    sync,
    setTouchMode,
    openLayoutEditor: () => layoutCtrl?.open(),
    isAutoAttackLocked: () => autoAttackLocked,
    getDebugState: () => ({
      touchMode,
      visible: !root.hidden,
      joystickId: joystick?.id ?? null,
      attackId: attacker,
      autoAttackLocked,
      autoSwinging,
      layoutEditing: Boolean(layoutCtrl?.isEditing()),
      skillSlot: skill?.slot ?? null,
      pinchPointers: fingers.size,
    }),
    dispose() {
      layoutCtrl?.dispose();
      layoutCtrl = null;
      setTouchMode(false);
      for (const remove of removers) remove();
      for (const btn of [...cdStates.keys()]) clearCdState(btn);
      root.remove();
      delete html.dataset.touchMode;
    },
  };
}
