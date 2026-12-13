const clamp = (value, min, max) => Math.min(max, Math.max(min, value));
const OVERCHARGE_MS = 550;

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
    return includeMechanisms ? /rod|turbine|prism|canister|stele|obelisk|crate|barrel/.test(e.kind) || e.hp > 0
      : /crate|barrel/.test(e.kind);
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
  beginCharge, cancelCharge, isModalOpen }) {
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
  const wheel = element('div', cluster, 'mobileSkillWheel');
  const vector = element('div', root, 'mobileAimVector');
  const cancel = element('div', root, 'mobileSkillCancelZone', '取消施法');
  cancel.setAttribute('aria-label', '拖到此处取消施法');
  cancel.hidden = vector.hidden = true;

  const removers = [], fingers = new Map(), buttons = new Map();
  let touchMode = false, joystick = null, attacker = null, skill = null, interval;
  const now = () => win.performance.now();
  const origin = () => movement?.position ?? getState()?.world;
  const inWorld = state => Boolean(touchMode && state?.world && !doc.hidden && !isModalOpen() &&
    !doc.querySelector('dialog[open], #abyssBoonOverlay:not([hidden]), #tierUpgradeOverlay:not([hidden]), .v45-eg-event:not([hidden])'));
  const playable = () => {
    const state = getState();
    return inWorld(state) && !state.world.paused && !state.world.tacticalPaused && !state.combat?.defeated;
  };
  function on(node, event, handler, options) {
    node?.addEventListener(event, handler, options);
    removers.push(() => node?.removeEventListener(event, handler, options));
  }
  function capture(node, e) {
    e.preventDefault();
    node.setPointerCapture(e.pointerId);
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
  function endAttack() {
    if (attacker === null) return;
    attacker = null;
    input.setVirtualTarget(null);
    input.triggerAction('attack-end');
  }
  on(attack, 'pointerdown', e => {
    if (attacker !== null || !playable() || e.button !== 0) return;
    capture(attack, e); attacker = e.pointerId;
    input.triggerAction('attack-start', lockTarget());
  });
  on(dash, 'pointerdown', e => {
    if (!playable() || e.button !== 0) return;
    capture(dash, e); lockTarget(); input.triggerAction('dash');
    if (attacker === null) input.setVirtualTarget(null);
  });
  on(interact, 'click', () => { if (playable() && !get('interaction').hidden) get('activateButton').click(); });
  on(wheel, 'contextmenu', e => e.preventDefault());

  function aim(e) {
    const dx = e.clientX - skill.x, dy = e.clientY - skill.y;
    const aiming = Math.hypot(dx, dy) >= 16;
    cancel.hidden = vector.hidden = !aiming;
    const result = computeWheelAimTarget(origin(), dx, dy, { clientX: e.clientX, clientY: e.clientY,
      cancelRect: aiming ? cancel.getBoundingClientRect() : null });
    if (aiming) {
      vector.style.width = `${result.ratio * 72}px`;
      vector.style.transform = `rotate(${Math.atan2(dy, dx)}rad)`;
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
    cancel.hidden = vector.hidden = true;
    if (result && !result.cancelled) {
      const target = result.isAiming ? result.target : findSmartTarget(getState(), origin(), { maxRange: 15, includeMechanisms: true });
      castSlot(slot, now() - start >= OVERCHARGE_MS, target);
    }
  }
  on(wheel, 'pointerdown', e => {
    const button = e.target.closest('button');
    if (!button || button.disabled || skill || e.button !== 0 || !playable()) return;
    capture(button, e);
    const slot = button.dataset.slot, key = `mobile-${slot}`;
    skill = { slot, key, button, id: e.pointerId, x: e.clientX, y: e.clientY, start: now() };
    beginCharge(key, slot); button.classList.add('is-charging');
    skill.timer = win.setTimeout(() => button.classList.add('is-overcharged-ready'), OVERCHARGE_MS);
    const box = root.getBoundingClientRect();
    vector.style.left = `${e.clientX - box.left}px`; vector.style.top = `${e.clientY - box.top}px`;
  });
  on(wheel, 'pointermove', e => { if (skill?.id === e.pointerId && origin()) aim(e); });
  for (const name of ['pointerup', 'pointercancel', 'lostpointercapture']) {
    on(zone, name, e => { if (joystick?.id === e.pointerId) resetStick(); });
    on(attack, name, e => { if (attacker === e.pointerId) endAttack(); });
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

  function reset() { resetStick(); endAttack(); endSkill(); fingers.clear(); }
  function sync(state = getState()) {
    root.hidden = !inWorld(state);
    if (root.hidden || state.world.paused || state.world.tacticalPaused || state.combat?.defeated) reset();
    if (root.hidden) return;
    if (attacker !== null) lockTarget();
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
      const ring = outer ? 1.4 : 1;
      button.style.setProperty('--arc-x', `${Math.cos(arcAngle) * ring}`);
      button.style.setProperty('--arc-y', `${Math.sin(arcAngle) * ring}`);
      const spell = state.combat?.skills?.find(s => s.slot === slot);
      const remaining = Math.max(0, (state.world.cooldowns?.[slot] ?? 0) - state.time);
      button.dataset.element = spell?.element ?? '';
      button.children[1].textContent = spell?.name ?? '空槽';
      button.children[2].textContent = remaining > 0 ? remaining.toFixed(1) : '';
      button.children[2].hidden = remaining <= 0;
      button.disabled = !spell || remaining > 0 || state.world.paused || state.world.tacticalPaused;
    }
    if (skill && (skill.button.hidden || skill.button.disabled)) endSkill();
    const p = movement?.position ?? state.world, charges = p.dashCharges ?? 2;
    const fill = charges >= 2 ? 1 : clamp(1 - ((p.dashRechargeAt ?? 0) - (movement?.combatTime ?? state.time)) / 1.8, 0, 1);
    arc.style.strokeDashoffset = String(100 * (1 - fill)); count.textContent = String(charges);
    interact.hidden = !get('interaction') || get('interaction').hidden;
    if (!interact.hidden) interact.textContent = get('activateButton').textContent.trim();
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
  setTouchMode(detectTouchCapability(win));
  return { sync, setTouchMode,
    getDebugState: () => ({ touchMode, visible: !root.hidden, joystickId: joystick?.id ?? null,
      attackId: attacker, skillSlot: skill?.slot ?? null, pinchPointers: fingers.size }),
    dispose() {
      setTouchMode(false); for (const remove of removers) remove();
      root.remove(); delete html.dataset.touchMode;
    },
  };
}
