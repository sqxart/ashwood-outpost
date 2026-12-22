import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { Element } from './helpers/dom-element.mjs';
import { unlockedSlots } from '../src/economy.mjs';
import { createInput } from '../public/input.mjs';
import { findAutoMeleeTarget, isInsideAutoLockZone, mountMobileControls } from '../public/mobile-controls.mjs';
import {
  TOUCH_LAYOUT_STORAGE_KEY,
  createDefaultTouchLayout,
  clampTouchControl,
  normalizeTouchLayout,
  isControlCustomized,
  hasCustomLayout,
  computeControlPercentPosition,
  loadTouchLayout,
  saveTouchLayout,
  resetOrientationLayout,
  applyTouchOrientationLayout,
} from '../public/mobile-layout-editor.mjs';

class TouchElement extends Element {
  constructor(tag) {
    super(tag);
    this.events = new EventTarget();
    this.classList.add = (...keys) => keys.forEach(key => this.classList.toggle(key, true));
    this.classList.remove = (...keys) => keys.forEach(key => this.classList.toggle(key, false));
    this.style.setProperty = (key, value) => { this.style[key] = value; };
    this.style.removeProperty = key => { delete this.style[key]; };
  }
  addEventListener(...args) { this.events.addEventListener(...args); }
  removeEventListener(...args) { this.events.removeEventListener(...args); }
  emit(name, props = {}) {
    const { target = this, ...rest } = props;
    const e = Object.assign(new Event(name, { cancelable: true }), { pointerType: 'touch', pointerId: 1, button: 0, clientX: 330, clientY: 700 }, rest);
    Object.defineProperty(e, 'target', { value: target });
    this.events.dispatchEvent(e);
    return e;
  }
  setPointerCapture(id) { this.capture = id; }
  getBoundingClientRect() { return this.rect ?? { left: 294, top: 664, width: 72, height: 72, right: 366, bottom: 736 }; }
}

function makeMemoryStorage() {
  const data = new Map();
  return {
    getItem: k => data.get(k) ?? null,
    setItem: (k, v) => data.set(k, String(v)),
    removeItem: k => data.delete(k),
    dump: () => Object.fromEntries(data),
  };
}

function mountFixture(t) {
  const doc = new TouchElement('document');
  const win = new TouchElement('window');
  const html = doc.documentElement = new TouchElement('html');
  const body = new TouchElement('body');
  doc.body = body;
  doc.append(html);
  html.append(body);
  doc.createElement = tag => new TouchElement(tag);
  doc.createElementNS = (ns, tag) => Object.assign(new TouchElement(tag), { namespaceURI: ns });
  const get = doc.getElementById = id => html.querySelector('#' + id);
  for (const id of ['worldHud', 'worldCanvas', 'interaction', 'activateButton', 'pauseButton']) {
    body.append(Object.assign(new TouchElement('div'), { id }));
  }
  win.location = { search: '?touch=1' };
  win.innerWidth = 390;
  win.innerHeight = 844;
  win.visualViewport = Object.assign(new TouchElement('viewport'), { height: 844, offsetTop: 0 });
  let time = 0, modal = false;
  const timers = new Map(), intervals = new Set(), events = [], calls = [], casts = [];
  win.performance = { now: () => time };
  win.setTimeout = (fn, delay) => { timers.set(fn, time + delay); return fn; };
  win.clearTimeout = id => timers.delete(id);
  win.setInterval = fn => { intervals.add(fn); return fn; };
  win.clearInterval = id => intervals.delete(id);
  const advance = ms => {
    time += ms;
    for (const [fn, at] of [...timers]) {
      if (at <= time) { timers.delete(fn); fn(); }
    }
  };
  const storage = makeMemoryStorage();
  const state = {
    world: { x: 10, y: 10, z: 0, aimX: 1, aimY: 0, surfaceId: 's0', weapon: 'balanced', cooldowns: {}, tacticalPaused: false, paused: false },
    time: 1,
    profile: { tier: 2 },
    combat: {
      player: { weapon: 'balanced' },
      enemies: [],
      props: [],
      skills: [{ slot: 'q', name: '焰矢', element: 'fire' }],
    },
  };
  get('pauseButton').click = () => { state.world.tacticalPaused = !state.world.tacticalPaused; };
  const movement = { position: { ...state.world, dashCharges: 2, dashRechargeAt: 0 }, time: 1, combatTime: 1, packet: () => [] };
  for (const [key, value] of Object.entries({ window: win, document: doc, localStorage: storage })) {
    const prev = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { configurable: true, value });
    t.after(() => { if (prev) Object.defineProperty(globalThis, key, prev); else delete globalThis[key]; });
  }
  const canvas = get('worldCanvas');
  const input = createInput({
    canvas,
    view: () => ({ inWorld: Boolean(state.world), paused: modal, tacticalPaused: state.world?.tacticalPaused }),
    action: (...args) => calls.push(args),
    changed: () => {},
    intent: () => {},
  });
  const controls = mountMobileControls({
    doc, win, canvas, input, movement,
    getState: () => state,
    unlockedSlots,
    castSlot: (...args) => casts.push(args),
    beginCharge: () => {},
    cancelCharge: () => {},
    isModalOpen: () => modal,
    showEvent: msg => events.push(msg),
  });
  t.after(() => controls.dispose());
  return { doc, win, get, controls, input, state, calls, casts, events, advance, storage, setModal: v => { modal = v; } };
}

test('触屏自定义布局：横竖屏独立存储、边界钳位、重置单方向与 DOM 无污染恢复', () => {
  const storage = makeMemoryStorage();
  const base = createDefaultTouchLayout();
  assert.equal(hasCustomLayout(base, 'portrait'), false);
  assert.equal(isControlCustomized(base.portrait.attack), false);

  const clamped = clampTouchControl({ xPct: 2, yPct: 99, scale: 2.2, opacity: 0.1, radiusScale: 0.5 }, 'wheel');
  assert.deepEqual(clamped, { xPct: 6, yPct: 94, scale: 1.4, opacity: 0.35, radiusScale: 0.8 });

  const pos = computeControlPercentPosition(-30, 999, { left: 0, top: 0, width: 390, height: 844 });
  assert.deepEqual(pos, { xPct: 6, yPct: 94 });

  const custom = normalizeTouchLayout({
    portrait: { attack: { xPct: 78, yPct: 18, scale: 1.2, opacity: 0.8 } },
    landscape: { joystick: { xPct: 18, yPct: 76, scale: 0.9, opacity: 0.7 } },
  });
  saveTouchLayout(custom, storage);
  assert.ok(storage.dump()[TOUCH_LAYOUT_STORAGE_KEY]);
  const loaded = loadTouchLayout(storage);
  assert.equal(loaded.portrait.attack.xPct, 78);
  assert.equal(loaded.portrait.joystick.xPct, null);
  assert.equal(loaded.landscape.joystick.xPct, 18);

  const resetP = resetOrientationLayout(loaded, 'portrait');
  assert.equal(hasCustomLayout(resetP, 'portrait'), false);
  assert.equal(hasCustomLayout(resetP, 'landscape'), true);

  // DOM 应用：attack 靠顶部时自动标记 lockDir="down"；恢复默认后完全清除内联属性
  const els = {
    zone: new TouchElement('div'),
    attack: new TouchElement('button'),
    dash: new TouchElement('button'),
    wheel: new TouchElement('div'),
    interact: new TouchElement('button'),
    borrowed: new TouchElement('button'),
  };
  applyTouchOrientationLayout(els, loaded.portrait);
  assert.equal(els.attack.classList.contains('is-custom-pos'), true);
  assert.equal(els.attack.dataset.lockDir, 'down');
  assert.equal(els.attack.style['--ctl-x'], '78%');
  assert.equal(els.dash.classList.contains('is-custom-pos'), false);

  applyTouchOrientationLayout(els, resetP.portrait);
  assert.equal(els.attack.classList.contains('is-custom-pos'), false);
  assert.equal(els.attack.dataset.lockDir, undefined);
  assert.equal(els.attack.style['--ctl-x'], undefined);
});

test('findAutoMeleeTarget：无近敌返回 null（保障满速疾跑），区分武器射程、楼层与诱饵', () => {
  const origin = { x: 10, y: 10, z: 0 };
  const state = {
    combat: {
      player: { weapon: 'balanced' },
      enemies: [
        { id: 'decoy', kind: 'decoy', x: 11, y: 10, z: 0, hp: 20 },
        { id: 'dead', kind: 'rusher', x: 11, y: 10, z: 0, hp: 0 },
        { id: 'high', kind: 'rusher', x: 11, y: 10, z: 1.5, hp: 20 },
        { id: 'far', kind: 'rusher', x: 14.5, y: 10, z: 0, hp: 20 }, // 4.5m > 2.75+1.4=4.15m
      ],
      props: [],
    },
  };
  assert.equal(findAutoMeleeTarget(state, origin), null);

  // 细剑射程 4.25 + 1.4 = 5.65m 可直接索敌 4.5m 的目标
  state.combat.player.weapon = 'rapier';
  assert.equal(findAutoMeleeTarget(state, origin)?.id, 'far');

  // 桶箱在近身圈内也支持自动击碎
  state.combat.player.weapon = 'balanced';
  state.combat.enemies = [];
  state.combat.props = [{ id: 'crate-1', kind: 'crate', x: 12.2, y: 10, z: 0, hp: 1 }];
  assert.equal(findAutoMeleeTarget(state, origin)?.id, 'crate-1');

  assert.equal(isInsideAutoLockZone(100, 100, { left: 90, top: 90, width: 80, height: 36 }), true);
  assert.equal(isInsideAutoLockZone(10, 10, { left: 90, top: 90, width: 80, height: 36 }), false);
});

test('自动挥剑全状态机：上滑推锁、无怪待机、近敌连斩、施法暂让行、轻点秒解与布局编辑暂停恢复', t => {
  const { get, controls, input, state, advance } = mountFixture(t);
  const attack = get('mobileAttackBtn');
  const lockZone = get('mobileAttackLockZone');
  const wheel = get('mobileSkillWheel');
  attack.rect = { left: 294, top: 664, width: 72, height: 72, right: 366, bottom: 736 };
  lockZone.rect = { left: 286, top: 614, width: 88, height: 36, right: 374, bottom: 650 };

  // 1. 按住 120ms 露出锁定槽，上滑入槽松手进入锁定态（无怪则停刀待机不空挥）
  attack.emit('pointerdown', { pointerId: 1, clientX: 330, clientY: 700 });
  assert.equal(lockZone.hidden, true);
  advance(125);
  assert.equal(lockZone.hidden, false);
  attack.emit('pointermove', { pointerId: 1, clientX: 330, clientY: 632 });
  assert.equal(lockZone.classList.contains('is-hover-lock'), true);
  attack.emit('pointerup', { pointerId: 1, clientX: 330, clientY: 632 });

  assert.equal(controls.isAutoAttackLocked(), true);
  assert.equal(attack.dataset.autoState, 'standby');
  assert.match(attack.textContent, /待敌/);
  assert.equal(input.attack, false);

  // 2. 敌人进入近身圈 -> 自动切换连斩；拖动技能暂时让行；释放后恢复连斩
  state.combat.enemies = [{ id: 'e1', kind: 'rusher', x: 12.1, y: 10, z: 0, hp: 50 }];
  controls.sync();
  assert.equal(attack.dataset.autoState, 'fighting');
  assert.match(attack.textContent, /连斩/);
  assert.equal(input.attack, true);

  wheel.emit('pointerdown', { target: wheel.firstChild, pointerId: 5, clientX: 250, clientY: 600 });
  assert.equal(attack.dataset.autoState, 'standby');
  assert.match(attack.textContent, /施法中/);
  wheel.emit('pointerup', { pointerId: 5, clientX: 250, clientY: 600 });
  assert.equal(attack.dataset.autoState, 'fighting');

  // 3. 轻点挥剑键立刻解锁且不误触发空挥
  attack.emit('pointerdown', { pointerId: 6, clientX: 330, clientY: 700 });
  assert.equal(controls.isAutoAttackLocked(), false);
  assert.equal(attack.textContent, '挥剑');
  assert.equal(input.attack, false);

  // 4. 打开自定义布局编辑器自动暂停世界，关闭后恢复原非暂停状态
  assert.equal(state.world.tacticalPaused, false);
  controls.openLayoutEditor();
  assert.equal(controls.getDebugState().layoutEditing, true);
  assert.equal(state.world.tacticalPaused, true);
  get('mobileLayoutEditorOverlay')?.querySelector?.('.mle-actions')?.children?.[1]?.onclick?.();
  assert.equal(controls.getDebugState().layoutEditing, false);
  assert.equal(state.world.tacticalPaused, false);
});

test('V5.4 样式守门：新手指引黑边强脉冲、无 position:relative 破坏定位、布局编辑与锁槽样式齐备', () => {
  const styleCss = readFileSync(new URL('../public/style.css', import.meta.url), 'utf8');
  const mobileCss = readFileSync(new URL('../public/mobile.css', import.meta.url), 'utf8');
  assert.match(styleCss, /0 0 0 2px #161616/);
  assert.match(styleCss, /brightness\(1\.15\)/);
  assert.doesNotMatch(styleCss, /\.onboarding-spotlight\s*\{[^}]*position:\s*relative/);
  assert.doesNotMatch(mobileCss, /html\[data-touch-mode="1"\] \.onboarding-spotlight\s*\{[^}]*position:\s*relative/);
  assert.match(mobileCss, /#mobileAttackLockZone/);
  assert.match(mobileCss, /\.mobile-layout-editor-overlay/);
  assert.match(mobileCss, /#v4QuickLayout/);
  assert.match(mobileCss, /#mobilePauseBtn/);
});

test('V5.5 触屏暂停键支持独立切换与自定义布局、木毒清零、B站昵称仅按需拉取与环境抽屉防闪关', async t => {
  const { get, controls, state } = mountFixture(t);
  const pauseBtn = get('mobilePauseBtn');
  assert.ok(pauseBtn, '应挂载独立触屏暂停键');
  assert.equal(pauseBtn.textContent, '⏸ 暂停');
  pauseBtn.emit('click', { stopPropagation() {} });
  assert.equal(state.world.tacticalPaused, true);
  assert.equal(pauseBtn.textContent, '▶ 继续');
  pauseBtn.emit('click', { stopPropagation() {} });
  assert.equal(state.world.tacticalPaused, false);
  assert.equal(pauseBtn.textContent, '⏸ 暂停');

  // 自定义布局包含暂停键并支持独立定位与重置
  const { TOUCH_CONTROL_IDS, applyTouchOrientationLayout, createDefaultTouchLayout } = await import('../public/mobile-layout-editor.mjs');
  assert.ok(TOUCH_CONTROL_IDS.includes('pause'));
  const layout = createDefaultTouchLayout();
  layout.portrait.pause = { xPct: 82, yPct: 30, scale: 1.1, opacity: 0.8 };
  applyTouchOrientationLayout({ pause: pauseBtn }, layout.portrait);
  assert.equal(pauseBtn.classList.contains('is-custom-pos'), true);
  assert.equal(pauseBtn.style['--ctl-x'], '82%');
  applyTouchOrientationLayout({ pause: pauseBtn }, createDefaultTouchLayout().portrait);
  assert.equal(pauseBtn.classList.contains('is-custom-pos'), false);

  // 清除「木毒」误写，统一显示「植物」
  const workshopSrc = readFileSync(new URL('../public/workshop-ui.mjs', import.meta.url), 'utf8');
  const indexHtml = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
  assert.doesNotMatch(workshopSrc, /plant:\s*'木毒'/);
  assert.match(workshopSrc, /plant:\s*'植物'/);
  assert.doesNotMatch(indexHtml, /木毒（缠绕定身）/);
  assert.match(indexHtml, /植物（缠绕定身）/);

  // 分享偏好支持自定义作者署名与来源持久化
  const { savePlazaPrefs, readPlazaPrefs, sanitizeCreatorLabel } = await import('../public/plaza-prefs.mjs');
  const origDesc = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  const mem = new Map();
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: { getItem: k => mem.get(k) ?? null, setItem: (k, v) => mem.set(k, v) },
  });
  t.after(() => {
    if (origDesc) Object.defineProperty(globalThis, 'localStorage', origDesc);
    else delete globalThis.localStorage;
  });
  assert.equal(sanitizeCreatorLabel('  测试作者\u0007\u001b123456789012345  '), '测试作者123456789012');
  savePlazaPrefs({ creatorLabel: '灰林旅人', creatorSource: 'custom' });
  const prefs = readPlazaPrefs();
  assert.equal(prefs.creatorLabel, '灰林旅人');
  assert.equal(prefs.creatorSource, 'custom');

  // fetchToyUserNickname：支持同步昵称及异常降级中文提示
  const { fetchToyUserNickname } = await import('../public/toy-bridge.mjs');
  const okNick = await fetchToyUserNickname({
    toy: { isSupport: async () => true, getUserProfile: async () => ({ nickname: '星尘UP主' }) },
  });
  assert.deepEqual(okNick, { ok: true, nickname: '星尘UP主' });
  const noSup = await fetchToyUserNickname({
    toy: { isSupport: async () => false, getUserProfile: async () => ({ nickname: 'x' }) },
  });
  assert.equal(noSup.ok, false);
  const denied = await fetchToyUserNickname({
    toy: { isSupport: async () => true, getUserProfile: async () => { throw { code: 'user_denied' }; } },
  });
  assert.equal(denied.ok, false);
  assert.match(denied.message, /授权/);

  // hud-layout 源码守门：applyMenuState 不再在 menuExpanded=false 时强行关闭 mapDrawerOpen
  const hudSrc = readFileSync(new URL('../public/hud-layout.mjs', import.meta.url), 'utf8');
  assert.doesNotMatch(hudSrc, /if\s*\(!menuExpanded\s*&&\s*touch\s*&&\s*mapDrawerOpen\)\s*\{\s*mapDrawerOpen\s*=\s*false/);
});
