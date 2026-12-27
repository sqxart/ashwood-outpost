import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import {
  TOUCH_CONTROL_HIT_SELECTOR,
  capTargetIntelChips,
  collapseTrialGuideIfOpen,
  collectVisibleControlRects,
  computeAutoDodgeTop,
  computePortraitTargetInfoTop,
  isAnyModalVisible,
} from '../public/hud-layout.mjs';
import { createTouchLayoutController } from '../public/mobile-layout-editor.mjs';

const readPublic = name => readFileSync(new URL(`../public/${name}`, import.meta.url), 'utf8');

class MockEl {
  constructor(tag = 'div', id = '', className = '') {
    this.tagName = tag.toUpperCase();
    this.id = id;
    this.hidden = false;
    this.open = false;
    this.children = [];
    this.dataset = {};
    this.attrs = new Map();
    this.listeners = new Map();
    this.styles = new Map();
    this._text = '';
    this.rect = { top: 0, left: 0, bottom: 0, right: 0, width: 0, height: 0 };
    const classes = new Set(String(className).split(/\s+/).filter(Boolean));
    this._classes = classes;
    this.classList = {
      contains: c => classes.has(c),
      toggle: (c, force) => {
        const next = force === undefined ? !classes.has(c) : Boolean(force);
        if (next) classes.add(c);
        else classes.delete(c);
        return next;
      },
    };
    this.style = {
      setProperty: (k, v) => this.styles.set(k, String(v)),
      removeProperty: k => this.styles.delete(k),
      getPropertyValue: k => this.styles.get(k) ?? '',
    };
  }
  get className() { return [...this._classes].join(' '); }
  set className(v) {
    this._classes.clear();
    for (const c of String(v ?? '').split(/\s+/).filter(Boolean)) this._classes.add(c);
  }
  get textContent() { return this.children.length ? this.children.map(c => c.textContent).join('') : this._text; }
  set textContent(v) { this.children = []; this._text = String(v ?? ''); }
  append(...nodes) {
    for (const n of nodes) {
      if (n && typeof n === 'object') {
        n.parentElement = this;
        this.children.push(n);
      }
    }
  }
  replaceChildren(...nodes) { this.children = []; this._text = ''; this.append(...nodes); }
  remove() {
    if (this.parentElement?.children) {
      const idx = this.parentElement.children.indexOf(this);
      if (idx >= 0) this.parentElement.children.splice(idx, 1);
    }
    this.parentElement = null;
  }
  setAttribute(k, v) { this.attrs.set(k, String(v)); }
  getAttribute(k) { return this.attrs.get(k) ?? null; }
  removeAttribute(k) { this.attrs.delete(k); }
  getBoundingClientRect() { return this.rect; }
  addEventListener(type, fn) {
    if (!this.listeners.has(type)) this.listeners.set(type, []);
    this.listeners.get(type).push(fn);
  }
  removeEventListener(type, fn) {
    const list = this.listeners.get(type);
    if (!list) return;
    const idx = list.indexOf(fn);
    if (idx >= 0) list.splice(idx, 1);
  }
  dispatchEvent(ev = {}) {
    const event = { target: this, stopPropagation() {}, preventDefault() {}, ...ev };
    for (const fn of this.listeners.get(ev.type) ?? []) fn(event);
  }
  click() {
    this.onclick?.({ target: this, stopPropagation() {} });
    this.dispatchEvent({ type: 'click', target: this });
  }
  closest(sel) {
    let cur = this;
    while (cur) {
      if (sel === '[hidden]' && cur.hidden) return cur;
      if (sel.startsWith('#') && cur.id === sel.slice(1)) return cur;
      cur = cur.parentElement;
    }
    return null;
  }
  querySelector(sel) {
    if (sel.startsWith('#') && this.id === sel.slice(1)) return this;
    if (sel.startsWith('.') && this.classList.contains(sel.slice(1))) return this;
    for (const child of this.children) {
      const hit = child.querySelector(sel);
      if (hit) return hit;
    }
    return null;
  }
  querySelectorAll(sel) {
    const parts = sel.split(',').map(s => s.trim()).filter(Boolean);
    const matches = node => parts.some(part => {
      if (part === '#mobileControlsRoot [data-layout-id]') return Boolean(node.dataset?.layoutId);
      if (part === '#mobileSkillWheel button') return node.parentElement?.id === 'mobileSkillWheel' && node.tagName === 'BUTTON';
      if (part.startsWith('#')) return node.id === part.slice(1);
      if (part.startsWith('.')) return node.classList.contains(part.slice(1));
      return false;
    });
    const out = [];
    const walk = node => {
      for (const child of node.children) {
        if (matches(child)) out.push(child);
        walk(child);
      }
    };
    walk(this);
    return out;
  }
}

function createFakeTimers() {
  let seq = 1;
  const timers = new Map();
  return {
    timers,
    setTimeout: (fn, ms) => {
      const id = seq++;
      timers.set(id, { fn, ms });
      return id;
    },
    clearTimeout: id => {
      timers.delete(id);
    },
    runAll() {
      const pending = [...timers.values()];
      timers.clear();
      for (const t of pending) t.fn();
    },
  };
}

function createAppCardHarness({ touch = true, width = 390, height = 844 } = {}) {
  const appSrc = readPublic('app.mjs');
  const fnStart = appSrc.indexOf('const spellTipText=');
  const fnEnd = appSrc.indexOf('// 战斗音效提示：');
  assert.ok(fnStart > 0 && fnEnd > fnStart, '应能定位 app.mjs 中 counterTip + targetInfo 代码块');
  const slice = appSrc.slice(fnStart, fnEnd);

  const byId = new Map();
  const rootBody = new MockEl('body');
  const make = (tag, id = '', cls = '', parent = rootBody) => {
    const el = new MockEl(tag, id, cls);
    if (id) byId.set(id, el);
    parent.append(el);
    return el;
  };
  const worldHud = make('div', 'worldHud', 'world-hud');
  worldHud.rect = { top: 0, left: 0, bottom: height, right: width, width, height };
  const targetInfo = make('div', 'targetInfo', '', worldHud);
  targetInfo.rect = { top: 100, left: 6, bottom: 124, right: 260, width: 254, height: 24 };
  const worldCanvas = make('canvas', 'worldCanvas');
  const quickBar = make('div', 'v4QuickBar', 'v4-quick-bar', worldHud);
  quickBar.rect = { top: 0, left: 6, bottom: 28, right: 140, width: 134, height: 28 };
  const locationPanel = make('section', '', 'location-panel', worldHud);
  locationPanel.rect = { top: 34, left: 6, bottom: 54, right: 180, width: 174, height: 20 };
  const combatDock = make('section', 'v4CombatDock', 'v4-combat-dock', worldHud);
  combatDock.rect = { top: 56, left: 6, bottom: 96, right: 250, width: 244, height: 40 };
  const debuffHud = make('div', 'v4DebuffHud', 'v4-debuff-hud', worldHud);
  debuffHud.hidden = true;
  const worldTop = make('div', '', 'v4-world-top', worldHud);
  const rangeBanner = make('section', 'v45RangeBanner', '', worldTop);
  rangeBanner.hidden = true;
  const controlsRoot = make('div', 'mobileControlsRoot', '', worldHud);
  const customPause = make('button', 'mobilePauseBtn', '', controlsRoot);
  customPause.dataset.layoutId = 'pause';
  customPause.hidden = true;

  const docListeners = new Map();
  const doc = {
    documentElement: { dataset: { touchMode: touch ? '1' : '0' } },
    createElement: tag => new MockEl(tag),
    getElementById: id => byId.get(id) ?? null,
    getElementsByTagName: () => [],
    querySelector: sel => {
      if (sel === '#worldHud .v4-world-top') return worldTop;
      return rootBody.querySelector(sel);
    },
    querySelectorAll: sel => rootBody.querySelectorAll(sel),
    addEventListener: (type, fn) => {
      if (!docListeners.has(type)) docListeners.set(type, []);
      docListeners.get(type).push(fn);
    },
    dispatchEvent: ev => {
      for (const fn of docListeners.get(ev.type) ?? []) fn(ev);
    },
  };
  const fakeTimers = createFakeTimers();
  const modalBox = { value: false };
  const state = { world: { z: 0 } };
  const scene = { aimed: null };
  const enemyIntel = e => e ? ({
    species: e.speciesObj ?? { kind: 'ranger', name: e.name, desc: '长版物种说明：先侧移避开直线弹幕，再贴近打断施法节奏。', shortTip: e.speciesShortTip },
    role: e.squadRoleLabel || '',
    primitive: e.nativePrimitive || null,
    affixes: (e.affixObjs || []).filter(Boolean),
    spells: e.sampledSpells || [],
  }) : null;
  const intelLine = intel => [intel.role && '定位 ' + intel.role, intel.primitive && '原生术式 ' + intel.primitive.label].filter(Boolean).join(' · ');

  const api = new Function(
    'document', '$', 'isTouchMode', 'innerWidth', 'innerHeight',
    'capTargetIntelChips', 'collapseTrialGuideIfOpen', 'computePortraitTargetInfoTop', 'isAnyModalVisible',
    'enemyIntel', 'intelLine', 'modal', 'state', 'scene', 'lastTargetText', 'setTimeout', 'clearTimeout',
    `${slice}\nreturn { syncTargetInfo, counterTip, targetCardTraits, getOpen: () => targetCardOpen, setTargetText: v => { lastTargetText = v; } };`,
  )(
    doc, id => byId.get(id) ?? null, () => touch, width, height,
    capTargetIntelChips, collapseTrialGuideIfOpen, computePortraitTargetInfoTop, isAnyModalVisible,
    enemyIntel, intelLine, () => modalBox.value, state, scene, '', fakeTimers.setTimeout, fakeTimers.clearTimeout,
  );
  return { api, doc, fakeTimers, modalBox, scene, targetInfo, worldCanvas, controlsRoot, customPause, rangeBanner };
}

test('(a) 试法庭院移除 .v4-range-zones 与 #0f766e 青绿色覆写，激活按钮统一黑底黄字', () => {
  const styleCss = readPublic('style.css');
  const mobileCss = readPublic('mobile.css');
  const bootSrc = readPublic('v4-client-boot.mjs');
  assert.doesNotMatch(bootSrc, /v4-range-zones|rangeZones/);
  assert.doesNotMatch(styleCss, /\.v4-range-zones/);
  assert.doesNotMatch(mobileCss, /\.v4-range-zones/);
  assert.doesNotMatch(styleCss, /0f766e/i);
  assert.doesNotMatch(styleCss, /\.v4-range-pill\.is-mana\.is-active/);
  assert.match(styleCss, /#v45RangeBanner\s+\.v4-range-pill\.is-active\s*\{\s*background:\s*#161616;\s*color:\s*var\(--aw-yellow\);/);
});

test('(b) 靶场文案改为标准桩、接入 锁血不死/复位 开关，并在靶场内隐藏 #onboardingTutorial', () => {
  const bootSrc = readPublic('v4-client-boot.mjs');
  assert.doesNotMatch(bootSrc, /静止桩/);
  assert.match(bootSrc, /\['static',\s*'标准桩',\s*'标准'\]/);
  assert.match(bootSrc, /v45RangeImmortalBtn/);
  assert.match(bootSrc, /锁血不死/);
  assert.match(bootSrc, /immortal:\s*!cur/);
  assert.match(bootSrc, /v45RangeResetDummiesBtn/);
  assert.match(bootSrc, /resetDummies:\s*true/);
  assert.match(bootSrc, /currentSnapshot\?\.location\s*===\s*'world'\s*&&\s*currentSnapshot\?\.mission\?\.kind\s*===\s*'range'/);
});

test('(c) 移动端 #targetInfoCard 自然换行无 ellipsis、优先 shortTip、不重复怪名，且支持 6s 自动收起', () => {
  const mobileCss = readPublic('mobile.css');
  const expandedRule = mobileCss.match(/#worldHud #targetInfo\[data-expanded="1"\]\s*\{([^}]*)\}/);
  const cardRule = mobileCss.match(/#worldHud #targetInfoCard\s*\{([^}]*)\}/);
  const lineRule = mobileCss.match(/#worldHud #targetInfoCard \.target-card-line\s*\{([^}]*)\}/);
  assert.ok(expandedRule && cardRule && lineRule);
  assert.match(expandedRule[1], /max-height:\s*120px;/);
  assert.doesNotMatch(cardRule[1], /max-height:\s*36px/);
  assert.match(lineRule[1], /white-space:\s*normal;/);
  assert.match(lineRule[1], /overflow-wrap:\s*anywhere;/);
  assert.match(lineRule[1], /line-height:\s*1\.35;/);
  assert.doesNotMatch(lineRule[1], /nowrap|ellipsis|overflow:\s*hidden/);
  // 折叠态维持单行 24px
  assert.match(mobileCss, /#worldHud #targetInfo:not\(:empty\)\s*\{[\s\S]*?height:\s*24px;/);

  const h = createAppCardHarness();
  const enemy = {
    id: 'e1',
    name: '灰林织法者',
    hp: 90,
    speciesShortTip: '风吹偏追踪球，近身打断护盾咏唱',
    squadRoleLabel: '远程',
    nativePrimitive: { label: '炽焰弹', element: 'fire' },
    affixObjs: [{ name: '狂雷链弧', shortTip: '预警后散开避连锁' }],
    sampledSpells: [{ name: '冰棱刺', element: 'ice' }],
  };
  h.scene.aimed = enemy;
  h.api.setTargetText('灰林织法者 · 90 生命');
  h.api.syncTargetInfo(enemy, '灰林织法者 · 90 生命');

  // 点击展开 -> 6s 定时器注册，第 1 行不重复怪名，第 2 行优先 shortTip 并合并词条 shortTip
  h.targetInfo.click();
  assert.equal(h.api.getOpen(), true);
  assert.equal(h.fakeTimers.timers.size, 1);
  assert.equal([...h.fakeTimers.timers.values()][0].ms, 6000);
  const lines = h.targetInfo.querySelectorAll('.target-card-line');
  assert.equal(lines.length, 2);
  assert.doesNotMatch(lines[0].textContent, /灰林织法者/);
  assert.match(lines[0].textContent, /定位 远程/);
  assert.match(lines[0].textContent, /狂雷链弧/);
  assert.equal(lines[1].textContent, '风吹偏追踪球，近身打断护盾咏唱 · 预警后散开避连锁');

  // 没有 shortTip 时回退 species.desc
  const fallbackEnemy = { ...enemy, id: 'e2', speciesShortTip: undefined, affixObjs: [{ name: '韧皮' }] };
  assert.equal(
    h.api.counterTip({ species: { desc: '回退长说明' }, affixes: [{ name: '韧皮' }] }),
    '回退长说明',
  );
  // 切换目标清理旧定时器
  h.scene.aimed = fallbackEnemy;
  h.api.syncTargetInfo(fallbackEnemy, '灰林织法者 · 90 生命');
  assert.equal(h.api.getOpen(), false);
  assert.equal(h.fakeTimers.timers.size, 0);

  // 展开后满 6s 自动收起
  h.targetInfo.click();
  assert.equal(h.api.getOpen(), true);
  h.fakeTimers.runAll();
  assert.equal(h.api.getOpen(), false);
  assert.equal(h.fakeTimers.timers.size, 0);

  // 手动收起、点击画布、模态打开、目标死亡均清理定时器
  h.targetInfo.click();
  assert.equal(h.fakeTimers.timers.size, 1);
  h.targetInfo.click();
  assert.equal(h.fakeTimers.timers.size, 0);

  h.targetInfo.click();
  assert.equal(h.fakeTimers.timers.size, 1);
  h.worldCanvas.dispatchEvent({ type: 'pointerdown' });
  assert.equal(h.fakeTimers.timers.size, 0);

  h.targetInfo.click();
  assert.equal(h.fakeTimers.timers.size, 1);
  h.modalBox.value = true;
  h.api.syncTargetInfo(fallbackEnemy, '灰林织法者 · 90 生命');
  assert.equal(h.fakeTimers.timers.size, 0);

  h.modalBox.value = false;
  h.api.syncTargetInfo(fallbackEnemy, '灰林织法者 · 90 生命');
  h.targetInfo.click();
  assert.equal(h.fakeTimers.timers.size, 1);
  h.api.syncTargetInfo({ ...fallbackEnemy, hp: 0 }, '灰林织法者');
  assert.equal(h.fakeTimers.timers.size, 0);
});

test('(d) 触屏头顶 #enemyBadges 上限 2 标签 + +N 溢出，桌面保留完整标签', () => {
  const appSrc = readPublic('app.mjs');
  const badgeBlock = appSrc.slice(appSrc.indexOf('const touchBadges=isTouchMode();'), appSrc.indexOf('const badgeSig=JSON.stringify'));
  assert.match(badgeBlock, /capTargetIntelChips\(rawLabels,2\)/);
  assert.match(badgeBlock, /capped\.overflow>0\?` \+\$\{capped\.overflow\}`:''/);
  const format = (rawLabels, touch) => (touch
    ? (() => {
      const capped = capTargetIntelChips(rawLabels, 2);
      return capped.visible.join(' · ') + (capped.overflow > 0 ? ` +${capped.overflow}` : '');
    })()
    : rawLabels.join(' · '));
  const tags = ['👑 精锐', '远程', '◆ 炽焰弹', '炽焰尾迹'];
  assert.equal(format(tags, true), '👑 精锐 · 远程 +2');
  assert.equal(format(tags.slice(0, 2), true), '👑 精锐 · 远程');
  assert.equal(format(tags, false), '👑 精锐 · 远程 · ◆ 炽焰弹 · 炽焰尾迹');
});

test('(e) 三层优先级、纯提示点击穿透、矩形避让与布局编辑器安全区提示清理', () => {
  const mobileCss = readPublic('mobile.css');
  const styleCss = readPublic('style.css');
  const rootRule = mobileCss.match(/#mobileControlsRoot\s*\{([^}]*)\}/);
  assert.ok(rootRule);
  assert.match(rootRule[1], /z-index:\s*16;/);
  // 高于提示条 (v4-world-top:2, targetInfo:6/12)，低于弹窗/编辑层 (tierUpgradeOverlay:20, abyssBoonOverlay:22, layoutEditor:60)
  assert.match(styleCss, /\.v4-world-top\s*\{[^}]*z-index:\s*2;/);
  assert.match(styleCss, /#tierUpgradeOverlay\s*\{[^}]*z-index:\s*20;/);
  assert.match(styleCss, /\.camp-panel\.world-workshop-mode\s*\{[^}]*z-index:\s*25;/);
  assert.match(mobileCss, /#abyssBuffOverlay\s*\{\s*z-index:\s*21;\s*\}/);
  assert.match(mobileCss, /#abyssBoonOverlay\s*\{\s*z-index:\s*22;\s*\}/);
  assert.match(mobileCss, /#v45EndgameHud:has\(\.v45-eg-event:not\(\[hidden\]\)\),[\s\S]*?#worldHud #v45EndgameHud \.v45-eg-event\s*\{\s*z-index:\s*23;\s*\}/);
  assert.match(mobileCss, /\.mobile-layout-editor-overlay\s*\{[^}]*z-index:\s*60;/);
  // 纯阅读提示 pointer-events: none
  assert.match(mobileCss, /#v45AmbushBanner,\s*html\[data-touch-mode="1"\]\s+#v45HeavyHitTip,\s*html\[data-touch-mode="1"\]\s+#event[\s\S]*?pointer-events:\s*none;/);
  // 选择器覆盖全部自定义控件
  assert.equal(
    TOUCH_CONTROL_HIT_SELECTOR,
    '#mobileControlsRoot [data-layout-id], #mobilePauseBtn, #mobileAttackBtn, #mobileDashBtn, #mobileInteractBtn, #mobileBorrowedBtn, #mobileSkillWheel button',
  );

  // 重叠避让与连锁避让
  assert.equal(
    computeAutoDodgeTop({
      top: 100,
      left: 6,
      width: 240,
      height: 24,
      controlRects: [{ left: 80, right: 160, top: 96, bottom: 140, width: 80, height: 44 }],
      gap: 6,
      minTop: 8,
      maxTop: 800,
    }),
    146,
  );
  // 非重叠不移动
  assert.equal(
    computeAutoDodgeTop({
      top: 100,
      left: 6,
      width: 240,
      height: 24,
      controlRects: [{ left: 300, right: 368, top: 96, bottom: 140, width: 68, height: 44 }],
      gap: 6,
      minTop: 8,
      maxTop: 800,
    }),
    100,
  );
  // app.mjs 实时联动自定义按键避让
  const h = createAppCardHarness();
  h.customPause.hidden = false;
  h.customPause.rect = { left: 40, right: 120, top: 98, bottom: 142, width: 80, height: 44 };
  const rects = collectVisibleControlRects(h.doc);
  assert.equal(rects.length, 1);
  const enemy = { id: 'e1', name: '棘刺哨兵', hp: 50, speciesShortTip: '侧移绕背打击' };
  h.scene.aimed = enemy;
  h.api.setTargetText('棘刺哨兵 · 50 生命');
  h.api.syncTargetInfo(enemy, '棘刺哨兵 · 50 生命');
  assert.equal(h.targetInfo.style.getPropertyValue('--target-info-top'), '148px', '自定义暂停键遮挡左侧 100px 位置时应下移至 142+6=148px');

  // 布局编辑器安全区提示框开启可见、关闭隐藏、销毁移除
  const body = new MockEl('body');
  const root = new MockEl('div', 'mobileControlsRoot');
  const doc = {
    body,
    createElement: tag => new MockEl(tag),
    dispatchEvent: () => {},
  };
  const win = { innerWidth: 390, innerHeight: 844, addEventListener() {}, removeEventListener() {} };
  const ctrl = createTouchLayoutController({ doc, win, root, elements: {} });
  ctrl.open();
  const safeZone = body.querySelector('.mle-notice-safe-zone');
  assert.ok(safeZone && !safeZone.hidden, '编辑态应显示提示安全区虚线框');
  ctrl.close(false);
  assert.equal(safeZone.hidden, true, '关闭编辑态应隐藏安全区提示');
  assert.equal(body.querySelector('#mobileLayoutEditorOverlay').hidden, true);
  ctrl.dispose();
  assert.equal(body.querySelector('.mle-notice-safe-zone'), null, '销毁后应移除安全区 DOM');

  // v4-client-boot 接入 capturedOffer 自动避让
  const bootSrc = readPublic('v4-client-boot.mjs');
  assert.match(bootSrc, /positionTouchCapturedOffer/);
  assert.match(bootSrc, /--captured-offer-dodge/);
});

test('(f) 靶场移除 cluster/6群聚 预设，触屏模式向 scene.render 传入 touchAim 且不改动桌面 pointer', () => {
  const bootSrc = readPublic('v4-client-boot.mjs');
  const appSrc = readPublic('app.mjs');
  assert.doesNotMatch(bootSrc, /'cluster'|6怪群聚靶|6群聚/);
  assert.match(appSrc, /import\s*\{[^}]*\bfindSmartTarget\b[^}]*\}\s*from\s*'\.\/mobile-controls\.mjs'/);
  const renderCall = appSrc.slice(appSrc.indexOf('const pointerOrTouchAim='), appSrc.indexOf('if(state?.world){', appSrc.indexOf('const pointerOrTouchAim=')));
  assert.match(renderCall, /isTouchMode\(\)&&!input\.pointer&&state\?\.world/);
  assert.match(renderCall, /touchAim:true/);
  assert.match(renderCall, /input\.getVirtualTarget\?\.\(\)\?\?findSmartTarget\(state,movement\.position\|\|state\.world,\{maxRange:9\.5\}\)/);
  assert.match(renderCall, /moveAxes:input\.axes\(\)/);
  assert.match(renderCall, /attacking:Boolean\(input\.attack\)/);
  assert.match(renderCall, /:input\.pointer;/);
  assert.match(renderCall, /scene\.render\(now,pointerOrTouchAim\);/);
});
