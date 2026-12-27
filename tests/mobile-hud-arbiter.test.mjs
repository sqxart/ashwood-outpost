import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import {
  TOP_NOTICE_TTL,
  capTargetIntelChips,
  collapseTrialGuideIfOpen,
  computePortraitTargetInfoTop,
  isAnyModalVisible,
  resolveTopNoticeSlot,
} from '../public/hud-layout.mjs';

const readPublic = name => readFileSync(new URL(`../public/${name}`, import.meta.url), 'utf8');

class MockElement {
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
      setProperty: (k, v) => this.styles.set(k, v),
      getPropertyValue: k => this.styles.get(k) ?? '',
    };
  }
  get className() {
    return [...this._classes].join(' ');
  }
  set className(v) {
    this._classes.clear();
    for (const c of String(v ?? '').split(/\s+/).filter(Boolean)) this._classes.add(c);
  }
  get textContent() {
    if (this.children.length) return this.children.map(c => c.textContent).join('');
    return this._text;
  }
  set textContent(v) {
    this.children = [];
    this._text = String(v ?? '');
  }
  append(...nodes) {
    for (const n of nodes) {
      if (n && typeof n === 'object') {
        n.parentElement = this;
        this.children.push(n);
      }
    }
  }
  replaceChildren(...nodes) {
    this.children = [];
    this._text = '';
    this.append(...nodes);
  }
  setAttribute(k, v) { this.attrs.set(k, String(v)); }
  getAttribute(k) { return this.attrs.get(k) ?? null; }
  removeAttribute(k) { this.attrs.delete(k); }
  getBoundingClientRect() { return this.rect; }
  addEventListener(type, fn) {
    if (!this.listeners.has(type)) this.listeners.set(type, []);
    this.listeners.get(type).push(fn);
  }
  dispatchEvent(ev = {}) {
    const event = { target: this, stopPropagation() {}, ...ev };
    for (const fn of this.listeners.get(ev.type) ?? []) fn(event);
  }
  click() {
    this.onclick?.({ target: this, stopPropagation() {} });
    this.dispatchEvent({ type: 'click', target: this });
  }
  closest(sel) {
    let cur = this;
    while (cur) {
      if (sel.startsWith('#') && cur.id === sel.slice(1)) return cur;
      cur = cur.parentElement;
    }
    return null;
  }
  querySelector(sel) {
    if (sel.startsWith('#')) {
      const id = sel.slice(1);
      if (this.id === id) return this;
    } else if (sel.startsWith('.') && this.classList.contains(sel.slice(1))) {
      return this;
    }
    for (const child of this.children) {
      const hit = child.querySelector(sel);
      if (hit) return hit;
    }
    return null;
  }
  querySelectorAll(sel) {
    const out = [];
    const match = node => {
      if (sel.startsWith('#')) return node.id === sel.slice(1);
      if (sel.startsWith('.')) return node.classList.contains(sel.slice(1));
      return false;
    };
    const walk = node => {
      for (const child of node.children) {
        if (match(child)) out.push(child);
        walk(child);
      }
    };
    walk(this);
    return out;
  }
}

function createTargetHarness({ touch = true, width = 390, height = 844 } = {}) {
  const appSrc = readPublic('app.mjs');
  const start = appSrc.indexOf('// 锁定目标条：');
  const end = appSrc.indexOf('// 战斗音效提示：');
  assert.ok(start > 0 && end > start, '应能定位 app.mjs 中 targetInfo 控制块');
  const slice = appSrc.slice(start, end);

  const byId = new Map();
  const bySel = new Map();
  const make = (tag, id = '', cls = '') => {
    const el = new MockElement(tag, id, cls);
    if (id) byId.set(id, el);
    return el;
  };
  const worldHud = make('div', 'worldHud', 'world-hud');
  worldHud.rect = { top: 0, left: 0, bottom: 844, right: width, width, height };
  const targetInfo = make('div', 'targetInfo');
  const worldCanvas = make('canvas', 'worldCanvas');
  const quickBar = make('div', 'v4QuickBar', 'v4-quick-bar');
  quickBar.rect = { top: 0, left: 6, bottom: 28, right: 140, width: 134, height: 28 };
  const locationPanel = make('section', '', 'location-panel');
  locationPanel.rect = { top: 34, left: 6, bottom: 54, right: 180, width: 174, height: 20 };
  const combatDock = make('section', 'v4CombatDock', 'v4-combat-dock');
  combatDock.rect = { top: 56, left: 6, bottom: 96, right: 250, width: 244, height: 40 };
  const debuffHud = make('div', 'v4DebuffHud', 'v4-debuff-hud');
  debuffHud.hidden = true;
  const worldTop = make('div', '', 'v4-world-top');
  const rangeBanner = make('section', 'v45RangeBanner');
  rangeBanner.hidden = true;
  rangeBanner.rect = { top: 138, left: 8, bottom: 196, right: 382, width: 374, height: 58 };
  const guideBar = make('section', 'trialGuideBar');
  guideBar.hidden = true;
  guideBar.classList.toggle('is-collapsed', true);
  guideBar.rect = { top: 102, left: 6, bottom: 130, right: 160, width: 154, height: 28 };
  const guideToggle = make('button', 'trialGuideToggle');
  guideToggle.setAttribute('aria-expanded', 'false');
  guideToggle.onclick = () => {
    const nextCollapsed = !guideBar.classList.contains('is-collapsed');
    guideBar.classList.toggle('is-collapsed', nextCollapsed);
    guideToggle.setAttribute('aria-expanded', String(!nextCollapsed));
    guideBar.rect = nextCollapsed
      ? { top: 102, left: 6, bottom: 130, right: 160, width: 154, height: 28 }
      : { top: 36, left: 8, bottom: 320, right: 382, width: 374, height: 284 };
  };
  guideBar.append(guideToggle);
  worldTop.append(rangeBanner, guideBar);
  const mapPanel = make('aside', '', 'map-panel');
  mapPanel.rect = { top: 4, left: 300, bottom: 120, right: 382, width: 82, height: 116 };
  const pauseBtn = make('button', 'mobilePauseBtn');
  pauseBtn.rect = { top: 160, left: 314, bottom: 190, right: 382, width: 68, height: 30 };

  bySel.set('.v4-quick-bar', quickBar);
  bySel.set('.location-panel', locationPanel);
  bySel.set('.v4-combat-dock', combatDock);
  bySel.set('#v4DebuffHud', debuffHud);
  bySel.set('#worldHud .v4-world-top', worldTop);
  bySel.set('.map-panel', mapPanel);
  bySel.set('#mobilePauseBtn', pauseBtn);

  const docListeners = new Map();
  const dialogs = [];
  const doc = {
    documentElement: { dataset: { touchMode: touch ? '1' : '0' } },
    createElement: tag => new MockElement(tag),
    getElementById: id => byId.get(id) ?? null,
    getElementsByTagName: tag => (tag === 'dialog' ? dialogs : []),
    querySelector: sel => bySel.get(sel) ?? null,
    addEventListener: (type, fn) => {
      if (!docListeners.has(type)) docListeners.set(type, []);
      docListeners.get(type).push(fn);
    },
    dispatchEvent: ev => {
      for (const fn of docListeners.get(ev.type) ?? []) fn(ev);
    },
  };
  const modalBox = { value: false };
  const state = { world: { z: 0 } };
  const scene = { aimed: null };
  const enemyIntel = e => e ? ({
    species: { name: e.name, desc: '先侧移避开直线弹幕，再近身打断施法。' },
    role: e.squadRoleLabel || '',
    primitive: e.nativePrimitive || null,
    affixes: (e.spellAffixes || []).map(id => ({ id, name: id, element: 'fire', desc: '词条说明' })),
    spells: e.sampledSpells || [],
  }) : null;
  const intelLine = intel => [intel.role && '定位 ' + intel.role, intel.primitive && '原生术式 ' + intel.primitive.label, intel.spells.length && '窃取 ' + intel.spells[0].name].filter(Boolean).join(' · ');
  const counterTip = intel => intel.species?.desc || '';
  const api = new Function(
    'document', '$', 'isTouchMode', 'innerWidth', 'innerHeight',
    'capTargetIntelChips', 'collapseTrialGuideIfOpen', 'computePortraitTargetInfoTop', 'isAnyModalVisible',
    'enemyIntel', 'intelLine', 'counterTip', 'modal', 'state', 'scene', 'lastTargetText',
    `${slice}\nreturn { syncTargetInfo, getOpen: () => targetCardOpen, setTargetText: v => { lastTargetText = v; } };`,
  )(
    doc, id => byId.get(id) ?? null, () => touch, width, height,
    capTargetIntelChips, collapseTrialGuideIfOpen, computePortraitTargetInfoTop, isAnyModalVisible,
    enemyIntel, intelLine, counterTip, () => modalBox.value, state, scene, '',
  );
  return { api, doc, dialogs, modalBox, scene, targetInfo, worldCanvas, rangeBanner, guideBar, guideToggle, mapPanel, pauseBtn, debuffHud, worldTop };
}

test('移动端 CSS：极简键外置并排为 ☰ · 返营 · 极简，且移除 #event 中部跳动规则', () => {
  const mobileCss = readPublic('mobile.css');
  const hudSrc = readPublic('hud-layout.mjs');
  const collapsedRule = mobileCss.match(/#v4QuickBar\.is-menu-collapsed\s*>\s*:is\(([^)]+)\)/);
  assert.ok(collapsedRule, '应保留折叠菜单隐藏规则');
  assert.doesNotMatch(collapsedRule[1], /#v4MinimalToggle/, '极简键不得在折叠态被隐藏');
  assert.match(mobileCss, /#v4QuickBar\s*>\s*#v4MobileMenuToggle\s*\{\s*order:\s*0;\s*\}/);
  assert.match(mobileCss, /#v4QuickBar\s*>\s*#v4QuickCamp\s*\{\s*order:\s*1;\s*\}/);
  assert.match(mobileCss, /#v4QuickBar\s*>\s*#v4MinimalToggle\s*\{\s*order:\s*2;\s*\}/);
  assert.match(mobileCss, /#v4QuickBar\s*>\s*:not\(#v4MobileMenuToggle\):not\(#v4QuickCamp\):not\(#v4MinimalToggle\)\s*\{\s*order:\s*3;\s*\}/);
  // 桌面 DOM 顺序保持不变（menuToggleBtn -> minimalBtn -> ... -> quickCampBtn）
  assert.match(hudSrc, /quickBar\.append\(menuToggleBtn,\s*minimalBtn,\s*quickWorkshopBtn,\s*quickHelpBtn,\s*quickLayoutBtn,\s*quickSkipBtn,\s*quickCampBtn\)/);
  // #targetInfo 单行收敛、左侧锚定与移除 #event 跳动规则
  assert.match(mobileCss, /#worldHud #targetInfo:not\(:empty\)\s*\{[\s\S]*?flex-wrap:\s*nowrap;[\s\S]*?max-height:\s*28px;/);
  assert.match(mobileCss, /#worldHud #targetInfo\[data-expanded="1"\]\s*\{[\s\S]*?max-height:\s*120px;/);
  assert.match(mobileCss, /left:\s*6px;[\s\S]*?max-width:\s*calc\(100% - var\(--hud-map-width, 86px\) - 16px\);/);
  assert.doesNotMatch(mobileCss, /body\.in-world:has\(#targetInfo:not\(:empty\)\)\s*#event/);
});

test('chip 上限与左侧同列定位：常态忽略右侧小地图与暂停键，靶场才推到横幅下', () => {
  assert.deepEqual(capTargetIntelChips([], 2), { visible: [], overflow: 0 });
  assert.deepEqual(capTargetIntelChips(['a', 'b'], 2), { visible: ['a', 'b'], overflow: 0 });
  assert.deepEqual(capTargetIntelChips(['a', 'b', 'c', 'd'], 2), { visible: ['a', 'b'], overflow: 2 });
  assert.equal(computePortraitTargetInfoTop({
    hudTop: 0,
    rects: [{ width: 100, height: 20, bottom: 54 }, { width: 0, height: 200, bottom: 200 }],
    gap: 4,
  }), 58);

  const h = createTargetHarness();
  const enemy = {
    id: 'e1', name: '灰林织法者', hp: 84, squadRoleLabel: '远程',
    nativePrimitive: { label: '炽焰弹', element: 'fire' },
    spellAffixes: ['炽焰', '疾速'],
    sampledSpells: [{ name: '冰棱刺', element: 'ice' }],
  };
  h.scene.aimed = enemy;
  h.api.setTargetText('灰林织法者 · 1F 一层 · 84 生命');
  h.api.syncTargetInfo(enemy, '灰林织法者 · 1F 一层 · 84 生命');

  assert.equal(h.targetInfo.style.getPropertyValue('--target-info-top'), '100px', '应锚定左侧列底部(96+4)，不被 mapPanel(120) 或 mobilePauseBtn(190) 推下');
  assert.equal(h.targetInfo.dataset.rangeActive, undefined);
  assert.equal(h.targetInfo.querySelector('.target-main').textContent, '灰林织法者 · 84');
  const chips = h.targetInfo.querySelectorAll('.target-chip');
  const regularChips = chips.filter(c => c.dataset.kind !== 'overflow' && !c.classList.contains('target-caret'));
  const overflowChip = chips.find(c => c.dataset.kind === 'overflow');
  assert.equal(regularChips.length, 2, '折叠态最多显示 2 枚词条芯片');
  assert.equal(overflowChip?.textContent, '+3', '其余 3 枚词条汇总为 +3');
  assert.equal(h.targetInfo.querySelector('#targetInfoCard'), null);

  // 开启试法庭院横幅时推到横幅之下
  h.rangeBanner.hidden = false;
  h.worldTop.rect = { top: 138, left: 8, bottom: 196, right: 382, width: 374, height: 58 };
  h.api.syncTargetInfo(enemy, '灰林织法者 · 1F 一层 · 84 生命');
  assert.equal(h.targetInfo.dataset.rangeActive, '1');
  assert.equal(h.targetInfo.style.getPropertyValue('--target-info-top'), '200px');
});

test('targetInfoCard 展开单卡、自动收起与 #trialGuideBar 互斥', () => {
  const h = createTargetHarness();
  const enemy = {
    id: 'e1', name: '棘刺哨兵', hp: 50, squadRoleLabel: '近战',
    nativePrimitive: { label: '冲锋', element: 'wind' },
    spellAffixes: ['韧皮'],
  };
  const other = { ...enemy, id: 'e2', name: '孢雾医师' };
  h.guideBar.hidden = false;
  h.guideBar.classList.toggle('is-collapsed', false);
  h.guideToggle.setAttribute('aria-expanded', 'true');
  h.guideBar.rect = { top: 36, left: 8, bottom: 320, right: 382, width: 374, height: 284 };

  h.scene.aimed = enemy;
  h.api.setTargetText('棘刺哨兵 · 50 生命');
  h.api.syncTargetInfo(enemy, '棘刺哨兵 · 50 生命');

  // 点击展开 #targetInfoCard -> 自动收起 #trialGuideBar，且严格只有 1 张两行卡片
  h.targetInfo.click();
  assert.equal(h.api.getOpen(), true);
  assert.equal(h.targetInfo.querySelectorAll('#targetInfoCard').length, 1);
  assert.equal(h.targetInfo.querySelectorAll('.target-card-line').length, 2);
  assert.equal(h.guideBar.classList.contains('is-collapsed'), true, '展开目标卡应自动收起试炼指引');
  assert.equal(h.guideToggle.getAttribute('aria-expanded'), 'false');

  // 展开 #trialGuideBar -> 自动收起 #targetInfoCard
  h.guideToggle.click();
  h.doc.dispatchEvent({ type: 'click', target: h.guideToggle });
  assert.equal(h.guideBar.classList.contains('is-collapsed'), false);
  assert.equal(h.api.getOpen(), false, '展开试炼指引应自动收起目标卡');

  // 再次展开后切换目标 -> 自动收起
  h.targetInfo.click();
  assert.equal(h.api.getOpen(), true);
  h.scene.aimed = other;
  h.api.syncTargetInfo(other, '孢雾医师 · 50 生命');
  assert.equal(h.api.getOpen(), false, '切换锁定目标应自动收起');

  // 目标死亡 -> 自动收起
  h.targetInfo.click();
  assert.equal(h.api.getOpen(), true);
  h.api.syncTargetInfo({ ...other, hp: 0 }, '孢雾医师');
  assert.equal(h.api.getOpen(), false, '目标死亡应自动收起');

  // 目标清空 -> 自动收起
  h.scene.aimed = enemy;
  h.api.syncTargetInfo(enemy, '棘刺哨兵 · 50 生命');
  h.targetInfo.click();
  assert.equal(h.api.getOpen(), true);
  h.api.syncTargetInfo(null, '');
  assert.equal(h.api.getOpen(), false, '目标清空应自动收起');

  // 点击画布 -> 自动收起
  h.scene.aimed = enemy;
  h.api.syncTargetInfo(enemy, '棘刺哨兵 · 50 生命');
  h.targetInfo.click();
  assert.equal(h.api.getOpen(), true);
  h.worldCanvas.dispatchEvent({ type: 'pointerdown' });
  assert.equal(h.api.getOpen(), false, '点击画布应自动收起');

  // 打开模态框 -> 自动收起
  h.targetInfo.click();
  assert.equal(h.api.getOpen(), true);
  h.modalBox.value = true;
  h.api.syncTargetInfo(enemy, '棘刺哨兵 · 50 生命');
  assert.equal(h.api.getOpen(), false, '模态打开时应隐藏目标对策卡');
});

test('顶部单一提示槽裁定：优先级 capturedOffer > ambushBanner(4.5s) > heavyHitTip(4.5s) 及模态隐藏', () => {
  assert.equal(TOP_NOTICE_TTL, 4.5);
  const ambushBanner = { id: 'a1', title: '伏击', at: 10 };
  const heavyHitTip = { attackerName: '织法者', spellName: '火球', counterTip: '侧移', at: 10 };
  const capturedSpellOffer = { id: 'c1', name: '缴获火球' };

  const allThree = resolveTopNoticeSlot({ inWorld: true, now: 11, ambushBanner, heavyHitTip, capturedSpellOffer });
  assert.equal(allThree.slot, 'capturedOffer');
  assert.deepEqual([allThree.offerVisible, allThree.ambushVisible, allThree.tipVisible], [true, false, false]);

  const ambushOnly = resolveTopNoticeSlot({ inWorld: true, now: 14.5, ambushBanner, heavyHitTip, capturedSpellOffer, dismissedOfferId: 'c1' });
  assert.equal(ambushOnly.slot, 'ambushBanner', '4.5s 边界内仍显示伏击横幅');
  assert.deepEqual([ambushOnly.offerVisible, ambushOnly.ambushVisible, ambushOnly.tipVisible], [false, true, false]);

  const ambushExpired = resolveTopNoticeSlot({ inWorld: true, now: 14.6, ambushBanner, heavyHitTip: { ...heavyHitTip, at: 12 }, capturedSpellOffer: null });
  assert.equal(ambushExpired.slot, 'heavyHitTip', '伏击超过 4.5s 后让位给仍在 TTL 内的重击提示');

  const allExpired = resolveTopNoticeSlot({ inWorld: true, now: 14.6, ambushBanner, heavyHitTip });
  assert.equal(allExpired.slot, null, '超过 4.5s 且未阵亡时全部收起');

  const defeatedTip = resolveTopNoticeSlot({ inWorld: true, now: 99, ambushBanner, heavyHitTip, defeated: true });
  assert.equal(defeatedTip.slot, 'heavyHitTip', '阵亡后保留重击复盘提示');

  const blocked = resolveTopNoticeSlot({ inWorld: true, blocked: true, now: 10, ambushBanner, heavyHitTip, capturedSpellOffer });
  assert.equal(blocked.slot, null, '模态打开时隐藏全部临时横幅');

  const inCamp = resolveTopNoticeSlot({ inWorld: false, now: 10, ambushBanner, heavyHitTip, capturedSpellOffer });
  assert.equal(inCamp.slot, null);

  // 验证 isAnyModalVisible 覆盖 dialog 与覆盖层
  const dialog = { open: false };
  const buff = { hidden: true };
  const mockDoc = {
    getElementsByTagName: () => [dialog],
    getElementById: id => (id === 'abyssBuffOverlay' ? buff : null),
  };
  assert.equal(isAnyModalVisible(mockDoc, false), false);
  dialog.open = true;
  assert.equal(isAnyModalVisible(mockDoc, false), true);
  dialog.open = false;
  buff.hidden = false;
  assert.equal(isAnyModalVisible(mockDoc, false), true);
  buff.hidden = true;
  assert.equal(isAnyModalVisible(mockDoc, true), true);

  // 验证 collapseTrialGuideIfOpen 边界与幂等
  const bar = new MockElement('section', 'trialGuideBar');
  const btn = new MockElement('button', 'trialGuideToggle');
  btn.setAttribute('aria-expanded', 'true');
  let clicked = 0;
  btn.onclick = () => { clicked++; btn.setAttribute('aria-expanded', 'false'); bar.classList.toggle('is-collapsed', true); };
  const guideDoc = { getElementById: id => (id === 'trialGuideBar' ? bar : id === 'trialGuideToggle' ? btn : null) };
  assert.equal(collapseTrialGuideIfOpen(guideDoc), true);
  assert.equal(clicked, 1);
  assert.equal(collapseTrialGuideIfOpen(guideDoc), false);
  assert.equal(clicked, 1);

  // 确认 v4-client-boot 接入单一槽裁定与模态遮挡检查，且未误藏 #bossBarHud
  const bootSrc = readPublic('v4-client-boot.mjs');
  assert.match(bootSrc, /resolveTopNoticeSlot\(/);
  assert.match(bootSrc, /isAnyModalVisible\(/);
  assert.match(bootSrc, /syncBoss\(snapshot\);/);
});
