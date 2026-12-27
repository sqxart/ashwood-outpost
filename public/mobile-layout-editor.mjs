/**
 * 手机端触屏 UI 自定义布局模块（竖屏 / 横屏两套独立配置）。
 * 纯数据函数支持 Node 无头单测；DOM 控制器支持所见即所得拖拽、缩放、不透明度调节与一键恢复默认。
 */

export const TOUCH_LAYOUT_STORAGE_KEY = 'ashwood.touchLayout.v1';
export const TOUCH_CONTROL_IDS = Object.freeze(['joystick', 'attack', 'dash', 'wheel', 'aux', 'pause']);
export const TOUCH_CONTROL_LABELS = Object.freeze({
  joystick: '移动摇杆',
  attack: '挥剑',
  dash: '闪避',
  wheel: '法术轮盘',
  aux: '交互与秘典',
  pause: '暂停键',
});

const SCALE_MIN = 0.7;
const SCALE_MAX = 1.4;
const OPACITY_MIN = 0.35;
const OPACITY_MAX = 1.0;
const RADIUS_MIN = 0.8;
const RADIUS_MAX = 1.25;
const X_PCT_MIN = 6;
const X_PCT_MAX = 94;
const Y_PCT_MIN = 10;
const Y_PCT_MAX = 94;

const round2 = value => Math.round(value * 100) / 100;
const clamp = (value, min, max) => Math.min(max, Math.max(min, value));

export function createDefaultControlConfig(id = 'attack') {
  const base = { xPct: null, yPct: null, scale: 1, opacity: 1 };
  if (id === 'wheel') base.radiusScale = 1;
  return base;
}

export function createDefaultOrientationLayout() {
  const out = {};
  for (const id of TOUCH_CONTROL_IDS) out[id] = createDefaultControlConfig(id);
  return out;
}

export function createDefaultTouchLayout() {
  return {
    version: 1,
    portrait: createDefaultOrientationLayout(),
    landscape: createDefaultOrientationLayout(),
  };
}

export function clampTouchControl(raw, id = 'attack') {
  const src = raw && typeof raw === 'object' ? raw : {};
  const xPct = Number.isFinite(src.xPct) ? round2(clamp(src.xPct, X_PCT_MIN, X_PCT_MAX)) : null;
  const yPct = Number.isFinite(src.yPct) ? round2(clamp(src.yPct, Y_PCT_MIN, Y_PCT_MAX)) : null;
  const scale = Number.isFinite(src.scale) ? round2(clamp(src.scale, SCALE_MIN, SCALE_MAX)) : 1;
  const opacity = Number.isFinite(src.opacity) ? round2(clamp(src.opacity, OPACITY_MIN, OPACITY_MAX)) : 1;
  const cfg = { xPct, yPct, scale, opacity };
  if (id === 'wheel') {
    cfg.radiusScale = Number.isFinite(src.radiusScale) ? round2(clamp(src.radiusScale, RADIUS_MIN, RADIUS_MAX)) : 1;
  }
  return cfg;
}

export function normalizeTouchLayout(raw) {
  const out = createDefaultTouchLayout();
  if (!raw || typeof raw !== 'object') return out;
  for (const ori of ['portrait', 'landscape']) {
    const srcOri = raw[ori];
    if (!srcOri || typeof srcOri !== 'object') continue;
    for (const id of TOUCH_CONTROL_IDS) {
      out[ori][id] = clampTouchControl(srcOri[id], id);
    }
  }
  return out;
}

export function isControlCustomized(cfg) {
  if (!cfg || typeof cfg !== 'object') return false;
  return cfg.xPct != null
    || cfg.yPct != null
    || Math.abs((cfg.scale ?? 1) - 1) > 0.001
    || Math.abs((cfg.opacity ?? 1) - 1) > 0.001
    || Math.abs((cfg.radiusScale ?? 1) - 1) > 0.001;
}

export function hasCustomLayout(layout, orientation = 'portrait') {
  const ori = layout?.[orientation];
  if (!ori) return false;
  return TOUCH_CONTROL_IDS.some(id => isControlCustomized(ori[id]));
}

export function detectLayoutOrientation(win = globalThis.window) {
  const width = Number(win?.innerWidth) || 0;
  const height = Number(win?.innerHeight) || 0;
  if (width > 0 && height > 0) return width > height ? 'landscape' : 'portrait';
  return win?.matchMedia?.('(orientation: landscape)')?.matches ? 'landscape' : 'portrait';
}

export function computeControlPercentPosition(clientX, clientY, boxRect) {
  const width = Number(boxRect?.width) || 1;
  const height = Number(boxRect?.height) || 1;
  const left = Number(boxRect?.left) || 0;
  const top = Number(boxRect?.top) || 0;
  return {
    xPct: round2(clamp(((clientX - left) / width) * 100, X_PCT_MIN, X_PCT_MAX)),
    yPct: round2(clamp(((clientY - top) / height) * 100, Y_PCT_MIN, Y_PCT_MAX)),
  };
}

export function loadTouchLayout(storage) {
  let ref = storage;
  if (ref === undefined) {
    try { ref = globalThis.localStorage; } catch { return createDefaultTouchLayout(); }
  }
  try {
    const raw = ref?.getItem?.(TOUCH_LAYOUT_STORAGE_KEY);
    if (!raw) return createDefaultTouchLayout();
    return normalizeTouchLayout(JSON.parse(raw));
  } catch {
    return createDefaultTouchLayout();
  }
}

export function saveTouchLayout(layout, storage) {
  const normalized = normalizeTouchLayout(layout);
  let ref = storage;
  if (ref === undefined) {
    try { ref = globalThis.localStorage; } catch { return normalized; }
  }
  try {
    ref?.setItem?.(TOUCH_LAYOUT_STORAGE_KEY, JSON.stringify(normalized));
  } catch { /* 隐私模式禁用存储时仍返回规范化副本。 */ }
  return normalized;
}

export function resetOrientationLayout(layout, orientation = 'portrait') {
  const next = normalizeTouchLayout(layout);
  const key = orientation === 'landscape' ? 'landscape' : 'portrait';
  next[key] = createDefaultOrientationLayout();
  return next;
}

function setVar(el, key, value) {
  if (!el?.style) return;
  if (typeof el.style.setProperty === 'function') el.style.setProperty(key, value);
  else el.style[key] = value;
}

function clearVar(el, key) {
  if (!el?.style) return;
  if (typeof el.style.removeProperty === 'function') el.style.removeProperty(key);
  else delete el.style[key];
}

function clearControlStyles(el) {
  if (!el) return;
  el.classList?.toggle?.('is-custom-pos', false);
  el.classList?.toggle?.('is-custom-style', false);
  for (const key of ['--ctl-x', '--ctl-y', '--ctl-scale', '--ctl-opacity', '--wheel-radius-scale', '--ctl-aux-offset']) {
    clearVar(el, key);
  }
  if (el.dataset) delete el.dataset.lockDir;
}

/** 将某方向的触屏布局参数无副作用地应用到控件 DOM；未自定义项完全恢复原生 CSS。 */
export function applyTouchOrientationLayout(elements = {}, orientationLayout = {}, { viewportHeight = 800 } = {}) {
  const { zone, attack, dash, wheel, interact, borrowed, pause } = elements;
  const apply = (id, node, extra) => {
    if (!node) return;
    const cfg = clampTouchControl(orientationLayout?.[id], id);
    if (!isControlCustomized(cfg)) {
      clearControlStyles(node);
      extra?.(null);
      return;
    }
    const hasPos = cfg.xPct != null && cfg.yPct != null;
    node.classList?.toggle?.('is-custom-pos', hasPos);
    node.classList?.toggle?.('is-custom-style', true);
    if (hasPos) {
      setVar(node, '--ctl-x', `${cfg.xPct}%`);
      setVar(node, '--ctl-y', `${cfg.yPct}%`);
    } else {
      clearVar(node, '--ctl-x');
      clearVar(node, '--ctl-y');
    }
    setVar(node, '--ctl-scale', String(cfg.scale));
    setVar(node, '--ctl-opacity', String(cfg.opacity));
    extra?.(cfg);
  };

  apply('joystick', zone);
  apply('attack', attack, cfg => {
    if (!attack?.dataset) return;
    if (cfg?.yPct != null && cfg.yPct < 24) attack.dataset.lockDir = 'down';
    else delete attack.dataset.lockDir;
  });
  apply('dash', dash);
  apply('pause', pause);
  apply('wheel', wheel, cfg => {
    if (cfg) setVar(wheel, '--wheel-radius-scale', String(cfg.radiusScale ?? 1));
    else clearVar(wheel, '--wheel-radius-scale');
  });

  const auxCfg = clampTouchControl(orientationLayout?.aux, 'aux');
  const auxCustom = isControlCustomized(auxCfg);
  const auxHasPos = auxCfg.xPct != null && auxCfg.yPct != null;
  if (interact) {
    if (!auxCustom) clearControlStyles(interact);
    else {
      interact.classList?.toggle?.('is-custom-pos', auxHasPos);
      interact.classList?.toggle?.('is-custom-style', true);
      if (auxHasPos) {
        setVar(interact, '--ctl-x', `${auxCfg.xPct}%`);
        setVar(interact, '--ctl-y', `${auxCfg.yPct}%`);
      } else {
        clearVar(interact, '--ctl-x');
        clearVar(interact, '--ctl-y');
      }
      setVar(interact, '--ctl-scale', String(auxCfg.scale));
      setVar(interact, '--ctl-opacity', String(auxCfg.opacity));
    }
  }
  if (borrowed) {
    if (!auxCustom) clearControlStyles(borrowed);
    else {
      borrowed.classList?.toggle?.('is-custom-pos', auxHasPos);
      borrowed.classList?.toggle?.('is-custom-style', true);
      if (auxHasPos) {
        const stackDown = auxCfg.yPct < 20;
        const offsetPx = Math.round(48 * auxCfg.scale) * (stackDown ? 1 : -1);
        setVar(borrowed, '--ctl-x', `${auxCfg.xPct}%`);
        setVar(borrowed, '--ctl-y', `${auxCfg.yPct}%`);
        setVar(borrowed, '--ctl-aux-offset', `${offsetPx}px`);
      } else {
        clearVar(borrowed, '--ctl-x');
        clearVar(borrowed, '--ctl-y');
        clearVar(borrowed, '--ctl-aux-offset');
      }
      setVar(borrowed, '--ctl-scale', String(auxCfg.scale));
      setVar(borrowed, '--ctl-opacity', String(auxCfg.opacity));
    }
  }
  void viewportHeight;
}

/** 创建触屏布局编辑控制器，挂载所见即所得拖拽层与精简调参条。 */
export function createTouchLayoutController({ doc, win, root, elements, onEditModeChange, onToast }) {
  let savedLayout = loadTouchLayout();
  let draftLayout = null;
  let editing = false;
  let selectedId = 'attack';
  let overlay = null;
  let noticeSafeZone = null;
  let bar = null;
  let dragState = null;
  const handles = new Map();
  let oriEl, nameEl, scaleSlider, scaleVal, opacitySlider, opacityVal, radiusRow, radiusSlider, radiusVal;

  const getOrientation = () => detectLayoutOrientation(win);
  const activeLayout = () => (editing && draftLayout ? draftLayout : savedLayout);

  function applyCurrent() {
    const ori = getOrientation();
    applyTouchOrientationLayout(elements, activeLayout()[ori], {
      viewportHeight: win?.innerHeight || 800,
    });
  }

  function handleRectFor(id) {
    const vw = Math.max(1, win?.innerWidth || 400);
    const vh = Math.max(1, win?.innerHeight || 800);
    if (id === 'wheel' && elements.wheel) {
      const buttons = Array.from(elements.wheel.querySelectorAll?.('button') || []).filter(b => !b.hidden);
      if (buttons.length) {
        let left = Infinity, top = Infinity, right = -Infinity, bottom = -Infinity;
        for (const b of buttons) {
          const r = b.getBoundingClientRect?.();
          if (!r || !r.width || !r.height) continue;
          left = Math.min(left, r.left);
          top = Math.min(top, r.top);
          right = Math.max(right, r.right);
          bottom = Math.max(bottom, r.bottom);
        }
        if (Number.isFinite(left) && right > left && bottom > top) {
          return { left, top, width: right - left, height: bottom - top };
        }
      }
      const wr = elements.wheel.getBoundingClientRect?.();
      if (wr && wr.width > 0) return { left: wr.left - 80, top: wr.top - 80, width: 120, height: 120 };
      return { left: vw * 0.52, top: vh * 0.62, width: 110, height: 110 };
    }
    if (id === 'aux') {
      const r1 = elements.interact?.getBoundingClientRect?.();
      const r2 = elements.borrowed?.getBoundingClientRect?.();
      const rects = [r1, r2].filter(r => r && r.width > 0 && r.height > 0);
      if (rects.length) {
        const left = Math.min(...rects.map(r => r.left));
        const top = Math.min(...rects.map(r => r.top));
        const right = Math.max(...rects.map(r => r.right));
        const bottom = Math.max(...rects.map(r => r.bottom));
        return { left, top, width: right - left, height: bottom - top };
      }
      return { left: vw - 110, top: vh * 0.42, width: 96, height: 92 };
    }
    const target = id === 'joystick' ? elements.zone
      : id === 'attack' ? elements.attack
        : id === 'dash' ? elements.dash
          : elements.pause;
    const r = target?.getBoundingClientRect?.();
    if (r && r.width > 0 && r.height > 0) return r;
    return { left: vw * 0.5 - 32, top: vh * 0.5 - 32, width: 64, height: 64 };
  }

  function syncHandles() {
    if (!editing || !overlay) return;
    const ori = getOrientation();
    const cur = activeLayout()[ori];
    for (const id of TOUCH_CONTROL_IDS) {
      const h = handles.get(id);
      if (!h) continue;
      const r = handleRectFor(id);
      h.style.left = `${Math.round(r.left)}px`;
      h.style.top = `${Math.round(r.top)}px`;
      h.style.width = `${Math.max(44, Math.round(r.width))}px`;
      h.style.height = `${Math.max(44, Math.round(r.height))}px`;
      h.classList?.toggle?.('is-selected', id === selectedId);
      const badge = h.querySelector?.('span');
      if (badge) {
        const pct = Math.round((cur[id]?.scale ?? 1) * 100);
        badge.textContent = `${TOUCH_CONTROL_LABELS[id]} ${pct}%`;
      }
    }
  }

  function syncBarControls() {
    if (!editing || !bar) return;
    const ori = getOrientation();
    const cfg = activeLayout()[ori][selectedId];
    if (oriEl) oriEl.textContent = ori === 'landscape' ? '横屏方案' : '竖屏方案';
    if (nameEl) nameEl.textContent = TOUCH_CONTROL_LABELS[selectedId];
    const scalePct = Math.round((cfg?.scale ?? 1) * 100);
    const opPct = Math.round((cfg?.opacity ?? 1) * 100);
    if (scaleSlider) scaleSlider.value = String(scalePct);
    if (scaleVal) scaleVal.textContent = `${scalePct}%`;
    if (opacitySlider) opacitySlider.value = String(opPct);
    if (opacityVal) opacityVal.textContent = `${opPct}%`;
    const isWheel = selectedId === 'wheel';
    if (radiusRow) radiusRow.hidden = !isWheel;
    if (isWheel) {
      const rPct = Math.round((cfg?.radiusScale ?? 1) * 100);
      if (radiusSlider) radiusSlider.value = String(rPct);
      if (radiusVal) radiusVal.textContent = `${rPct}%`;
    }
  }

  function ensureOverlay() {
    if (overlay || !doc?.createElement || !doc?.body) return;
    overlay = doc.createElement('div');
    overlay.id = 'mobileLayoutEditorOverlay';
    overlay.className = 'mobile-layout-editor-overlay';
    overlay.hidden = true;

    const grid = doc.createElement('div');
    grid.className = 'mle-grid';
    overlay.append(grid);

    noticeSafeZone = doc.createElement('div');
    noticeSafeZone.className = 'mle-notice-safe-zone';
    noticeSafeZone.setAttribute('aria-hidden', 'true');
    noticeSafeZone.hidden = true;
    const safeLabel = doc.createElement('span');
    safeLabel.textContent = '提示安全区';
    noticeSafeZone.append(safeLabel);
    overlay.append(noticeSafeZone);

    for (const id of TOUCH_CONTROL_IDS) {
      const h = doc.createElement('div');
      h.className = 'mle-handle';
      h.dataset.ctlId = id;
      const lbl = doc.createElement('span');
      lbl.textContent = TOUCH_CONTROL_LABELS[id];
      h.append(lbl);
      h.addEventListener('pointerdown', e => {
        if (!editing || e.button !== 0) return;
        e.preventDefault();
        e.stopPropagation();
        selectedId = id;
        const r = handleRectFor(id);
        const anchorEl = id === 'joystick' ? elements.zone
          : id === 'attack' ? elements.attack
            : id === 'dash' ? elements.dash
              : id === 'wheel' ? elements.wheel
                : id === 'pause' ? elements.pause
                  : elements.interact;
        const ar = anchorEl?.getBoundingClientRect?.();
        const ax = ar && ar.width > 0 ? ar.left + ar.width / 2 : r.left + r.width / 2;
        const ay = ar && ar.height > 0 ? ar.top + ar.height / 2 : r.top + r.height / 2;
        dragState = {
          id,
          pointerId: e.pointerId,
          offsetX: e.clientX - ax,
          offsetY: e.clientY - ay,
        };
        try { h.setPointerCapture?.(e.pointerId); } catch {}
        syncBarControls();
        syncHandles();
      });
      h.addEventListener('pointermove', e => {
        if (!dragState || dragState.pointerId !== e.pointerId || dragState.id !== id) return;
        e.preventDefault();
        const box = { left: 0, top: 0, width: win?.innerWidth || 400, height: win?.innerHeight || 800 };
        const targetX = e.clientX - dragState.offsetX;
        const targetY = e.clientY - dragState.offsetY;
        const pos = computeControlPercentPosition(targetX, targetY, box);
        const ori = getOrientation();
        draftLayout[ori][id] = clampTouchControl({ ...draftLayout[ori][id], ...pos }, id);
        applyCurrent();
        syncHandles();
      });
      const stopDrag = e => {
        if (dragState?.pointerId === e.pointerId) dragState = null;
      };
      h.addEventListener('pointerup', stopDrag);
      h.addEventListener('pointercancel', stopDrag);
      h.addEventListener('lostpointercapture', stopDrag);
      handles.set(id, h);
      overlay.append(h);
    }

    bar = doc.createElement('div');
    bar.id = 'mobileLayoutEditorBar';
    bar.className = 'mobile-layout-editor-bar';
    const head = doc.createElement('div');
    head.className = 'mle-bar-head';
    oriEl = doc.createElement('span');
    oriEl.className = 'mle-ori-badge';
    nameEl = doc.createElement('strong');
    head.append(oriEl, nameEl);

    const makeRow = (labelText, min, max, step, onInput) => {
      const row = doc.createElement('label');
      row.className = 'mle-slider-row';
      const lbl = doc.createElement('span');
      lbl.textContent = labelText;
      const input = doc.createElement('input');
      input.type = 'range';
      input.min = String(min);
      input.max = String(max);
      input.step = String(step);
      const val = doc.createElement('b');
      input.addEventListener('input', () => onInput(Number(input.value), val));
      row.append(lbl, input, val);
      return { row, input, val };
    };

    const sRow = makeRow('大小', 70, 140, 5, (v, out) => {
      const ori = getOrientation();
      draftLayout[ori][selectedId] = clampTouchControl({ ...draftLayout[ori][selectedId], scale: v / 100 }, selectedId);
      out.textContent = `${v}%`;
      applyCurrent();
      syncHandles();
    });
    scaleSlider = sRow.input; scaleVal = sRow.val;

    const oRow = makeRow('透明', 35, 100, 5, (v, out) => {
      const ori = getOrientation();
      draftLayout[ori][selectedId] = clampTouchControl({ ...draftLayout[ori][selectedId], opacity: v / 100 }, selectedId);
      out.textContent = `${v}%`;
      applyCurrent();
    });
    opacitySlider = oRow.input; opacityVal = oRow.val;

    const rRow = makeRow('轮盘距', 80, 125, 5, (v, out) => {
      const ori = getOrientation();
      draftLayout[ori].wheel = clampTouchControl({ ...draftLayout[ori].wheel, radiusScale: v / 100 }, 'wheel');
      out.textContent = `${v}%`;
      applyCurrent();
      syncHandles();
    });
    radiusRow = rRow.row; radiusSlider = rRow.input; radiusVal = rRow.val;
    radiusRow.hidden = true;

    const actions = doc.createElement('div');
    actions.className = 'mle-actions';
    const resetBtn = doc.createElement('button');
    resetBtn.type = 'button';
    resetBtn.textContent = '重置默认';
    resetBtn.onclick = () => {
      const ori = getOrientation();
      draftLayout = resetOrientationLayout(draftLayout, ori);
      applyCurrent();
      syncBarControls();
      syncHandles();
    };
    const cancelBtn = doc.createElement('button');
    cancelBtn.type = 'button';
    cancelBtn.textContent = '取消';
    cancelBtn.onclick = () => close(false);
    const saveBtn = doc.createElement('button');
    saveBtn.type = 'button';
    saveBtn.className = 'primary mle-save-btn';
    saveBtn.textContent = '保存';
    saveBtn.onclick = () => close(true);
    actions.append(resetBtn, cancelBtn, saveBtn);

    bar.append(head, sRow.row, oRow.row, rRow.row, actions);
    overlay.append(bar);
    doc.body.append(overlay);
  }

  function open() {
    if (editing) return;
    ensureOverlay();
    editing = true;
    draftLayout = structuredClone(savedLayout);
    selectedId = 'attack';
    root?.classList?.toggle?.('is-layout-editing', true);
    if (noticeSafeZone) noticeSafeZone.hidden = false;
    if (overlay) overlay.hidden = false;
    onEditModeChange?.(true);
    applyCurrent();
    syncBarControls();
    if (typeof win?.requestAnimationFrame === 'function') {
      win.requestAnimationFrame(() => syncHandles());
    } else {
      syncHandles();
    }
  }

  function close(save = false) {
    if (!editing) return;
    if (save && draftLayout) {
      savedLayout = saveTouchLayout(draftLayout);
      const label = getOrientation() === 'landscape' ? '横屏' : '竖屏';
      onToast?.(`已保存${label}按键布局`);
    }
    editing = false;
    dragState = null;
    draftLayout = null;
    root?.classList?.toggle?.('is-layout-editing', false);
    if (noticeSafeZone) noticeSafeZone.hidden = true;
    if (overlay) overlay.hidden = true;
    applyCurrent();
    onEditModeChange?.(false);
    if (typeof win?.CustomEvent === 'function') {
      doc?.dispatchEvent?.(new win.CustomEvent('ashwood:touch-layout-changed'));
    } else if (typeof CustomEvent === 'function') {
      doc?.dispatchEvent?.(new CustomEvent('ashwood:touch-layout-changed'));
    }
  }

  function onResize() {
    applyCurrent();
    if (editing) {
      syncBarControls();
      syncHandles();
    }
  }

  win?.addEventListener?.('resize', onResize);
  win?.addEventListener?.('orientationchange', onResize);
  applyCurrent();

  return {
    open,
    close,
    isEditing: () => editing,
    apply: applyCurrent,
    getLayout: () => structuredClone(activeLayout()),
    getOrientation,
    dispose() {
      if (editing) close(false);
      win?.removeEventListener?.('resize', onResize);
      win?.removeEventListener?.('orientationchange', onResize);
      overlay?.remove?.();
      overlay = noticeSafeZone = bar = null;
      handles.clear();
    },
  };
}
