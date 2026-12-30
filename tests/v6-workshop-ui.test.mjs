import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInput } from '../public/input.mjs';

const root = join(import.meta.dirname, '..');

test('V6 Wave 2 静态契约：修改旧魔法文案保留、4 切页、KeyK 绑定且保留 Tab、pausedByWorkshop 与 Esc 防穿透', () => {
  const html = readFileSync(join(root, 'public/index.html'), 'utf8');
  assert.match(html, /data-mode="revise"[^>]*>修改旧魔法</);
  assert.match(html, /<kbd>K<\/kbd>\s*实战数据/);
  assert.doesNotMatch(html, /战地淬法/);

  const hudLayout = readFileSync(join(root, 'public/hud-layout.mjs'), 'utf8');
  assert.match(hudLayout, /\['K',\s*'实战数据'\]/);
  assert.doesNotMatch(hudLayout, /resolveSpatialRefactorTrigger/);

  const cardSrc = readFileSync(join(root, 'public/spell-codex-card.mjs'), 'utf8');
  assert.match(cardSrc, /tweakHistory/);

  const workshopCheck = readFileSync(join(root, 'public/workshop-ui.mjs'), 'utf8');
  assert.doesNotMatch(workshopCheck, /修订\/融合缴获法术/);
  assert.match(workshopCheck, /pill\.title\s*=/);

  const boot = readFileSync(join(root, 'public/v4-client-boot.mjs'), 'utf8');
  assert.match(boot, /✦ 法术创造/);
  assert.match(boot, /workshopTelemetryTab/);
  assert.match(boot, /📊 实战数据/);
  assert.match(boot, /details\.magic-more-menu\[open\]/);
  assert.match(boot, /stopImmediatePropagation/);
  assert.match(boot, /event\.code === 'Tab'/);

  const app = readFileSync(join(root, 'public/app.mjs'), 'utf8');
  assert.match(app, /pausedByWorkshop/);
  assert.match(app, /forgeReadyHudBar/);
  assert.match(app, /READY_FORGE_AUTO_DISMISS_MS\s*=\s*10000/);
  assert.match(app, /readyForgeTimer/);
  assert.match(app, /forge-ready-ring-prog/);
  assert.match(app, /forge-ready-ring-x/);
  assert.match(app, /rotate\(-90 13 13\)/);
  assert.match(app, /function jumpToRefactor\(/);
  assert.match(app, /case 'telemetry':toggleTelemetryView\(\);break;/);
  assert.match(app, /ECONOMY\.researchCost/);

  const css = readFileSync(join(root, 'public/style.css'), 'utf8');
  assert.match(css, /@keyframes forgeReadyRingClockwise/);
  assert.match(css, /calc\(-1 \* var\(--forge-ring-circ, 65\.9734px\)\)/);

  const workshop = readFileSync(join(root, 'public/workshop-ui.mjs'), 'utf8');
  assert.match(workshop, /magic-more-menu/);
  assert.match(workshop, /lineage-history-drawer/);
  assert.match(workshop, /refactorQuickPanel/);
  assert.match(workshop, /ashwood\.workshop\.quickRefactorOpen/);
  assert.match(workshop, /refactorRollbackBar/);
  assert.match(workshop, /data-rollback-parent|rollbackParent/);
  assert.match(workshop, /workshopTelemetrySection/);
  assert.match(workshop, /本房\/本场/);
  assert.match(workshop, /本局累计/);
});

test('public/input.mjs：KeyK 触发 telemetry，且不干扰 Esc/KeyR 与 Tab', () => {
  const listeners = new Map();
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  const actions = [];
  let inWorkshop = false;
  let paused = false;
  globalThis.document = {
    hidden: false,
    documentElement: { dataset: {} },
    addEventListener(type, fn) { listeners.set(type, fn); },
    removeEventListener(type) { listeners.delete(type); },
  };
  globalThis.window = {
    addEventListener() {},
    removeEventListener() {},
  };
  try {
    const canvas = { addEventListener() {}, removeEventListener() {}, focus() {} };
    createInput({
      canvas,
      view: () => ({ paused, tacticalPaused: false, inWorld: true, workshop: inWorkshop }),
      action: (name, payload) => actions.push([name, payload]),
      changed: () => {},
    });
    const keydown = listeners.get('keydown');
    let prevented = false;
    keydown({ code: 'KeyK', target: { tagName: 'CANVAS' }, repeat: false, preventDefault() { prevented = true; } });
    assert.equal(prevented, true);
    assert.deepEqual(actions.at(-1), ['telemetry', undefined]);

    // 即使在世界工坊打开（paused=true）时按 KeyK 也支持切到实战数据
    inWorkshop = true;
    paused = true;
    keydown({ code: 'KeyK', target: { tagName: 'DIV' }, repeat: false, preventDefault() {} });
    assert.deepEqual(actions.at(-1), ['telemetry', undefined]);

    // Escape 仍发 close-workshop
    keydown({ code: 'Escape', target: { tagName: 'DIV' }, repeat: false, preventDefault() {} });
    assert.deepEqual(actions.at(-1), ['close-workshop', undefined]);

    // Tab 不被 input.mjs 吞掉（保留极简战斗视野）
    const beforeLen = actions.length;
    keydown({ code: 'Tab', target: { tagName: 'CANVAS' }, repeat: false, preventDefault() {} });
    assert.equal(actions.length, beforeLen);
  } finally {
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
  }
});

test('renderLibrary 保留既有 DOM 契约的同时按 rootId 折叠同谱系旧代并展示 lineage 副标', async () => {
  const { createWorkshopUI } = await import('../public/workshop-ui.mjs');
  class MiniEl {
    constructor(tag = 'div', id = '') {
      this.tag = tag;
      this.tagName = tag.toUpperCase();
      this.id = id;
      this.className = '';
      this.textContent = '';
      this.hidden = false;
      this.disabled = false;
      this.open = false;
      this.value = '';
      this.dataset = {};
      this.style = {};
      this.children = [];
      this.options = [];
      this.attrs = new Map();
      this.parentElement = null;
      this.parentNode = null;
    }
    append(...nodes) {
      for (const n of nodes) {
        if (!n) continue;
        n.parentElement = n.parentNode = this;
        this.children.push(n);
      }
    }
    replaceChildren(...nodes) { this.children = []; this.append(...nodes); }
    insertBefore(node, ref) {
      const idx = ref ? this.children.indexOf(ref) : -1;
      node.parentElement = node.parentNode = this;
      if (idx >= 0) this.children.splice(idx, 0, node);
      else this.children.push(node);
    }
    removeChild(node) { this.children = this.children.filter(c => c !== node); }
    remove() { this.parentElement?.removeChild?.(this); }
    add(opt) { this.options.push(opt); this.children.push(opt); }
    after(...nodes) { this.parentElement?.append?.(...nodes); }
    before(...nodes) { this.parentElement?.append?.(...nodes); }
    setAttribute(k, v) { this.attrs.set(k, String(v)); }
    getAttribute(k) { return this.attrs.get(k) ?? null; }
    addEventListener() {}
    querySelector() { return null; }
    querySelectorAll() { return []; }
    click() { this.onclick?.(); }
  }
  const nodes = new Map();
  for (const id of ['magicList', 'researchBase', 'researchSecondary', 'workshopSlotBar']) {
    nodes.set(id, new MiniEl(id.includes('research') ? 'select' : 'div', id));
  }
  const prevDoc = globalThis.document;
  const prevOpt = globalThis.Option;
  globalThis.document = {
    getElementById: id => nodes.get(id) ?? null,
    querySelector: () => null,
    createElement: tag => new MiniEl(tag),
  };
  globalThis.Option = class { constructor(text, value) { this.textContent = text; this.value = value; } };
  try {
    const pruned = [];
    const ui = createWorkshopUI({ onPruneLineage: rootId => pruned.push(rootId) });
    const s1 = {
      id: 'fire-v1', name: '焰矢', description: '基础火弹', element: 'fire', tier: 2,
      manaCost: 12, cooldown: 5, duration: 3, version: 1,
      source: 'function step(v,e,m){return{ops:[],memory:m};}',
      lineage: { rootId: 'fire-v1', rootName: '焰矢', version: 1, tweakHistory: [] },
    };
    const s2 = {
      ...s1, id: 'fire-v2', name: '焰矢 v2', version: 2, parentId: 'fire-v1', parentName: '焰矢',
      lineage: { rootId: 'fire-v1', rootName: '焰矢', version: 2, tweakHistory: ['+追踪制导'] },
    };
    ui.renderLibrary({ profile: { tier: 2, equipped: { q: 'fire-v2' }, chips: { companion: 'fire-v1' } }, library: [s1, s2] });
    const list = nodes.get('magicList');
    assert.equal(list.children.length, 1, '同谱系 2 代默认只平铺 1 张最新卡');
    const latestCard = list.children[0];
    assert.equal(latestCard.dataset.skillId, 'fire-v2');
    assert.ok(latestCard.children.some(c => c.className === 'magic-lineage-meta' && c.textContent.includes('+追踪制导')));
    const drawer = latestCard.children.find(c => c.className === 'lineage-history-drawer');
    assert.ok(drawer, '应存在历史版本抽屉');
    const body = drawer.children[1];
    const pruneBtn = body.children.find(c => c.className === 'lineage-prune-btn');
    assert.ok(pruneBtn);
    pruneBtn.click();
    assert.deepEqual(pruned, ['fire-v1']);
    const olderCard = body.children.find(c => c.dataset?.skillId === 'fire-v1');
    assert.ok(olderCard, '旧代完整卡片保留在折叠抽屉中');
  } finally {
    globalThis.document = prevDoc;
    globalThis.Option = prevOpt;
  }
});

test('refactorQuickPanel 默认收纳并持久化展开态，refactorRollbackBar 支持一键回退上一版', async () => {
  const { createWorkshopUI } = await import('../public/workshop-ui.mjs');
  class MiniEl {
    constructor(tag = 'div', id = '') {
      this.tag = tag;
      this.tagName = tag.toUpperCase();
      this.id = id;
      this.className = '';
      this.textContent = '';
      this.hidden = false;
      this.disabled = false;
      this.open = false;
      this.value = '';
      this.dataset = {};
      this.style = {};
      this.children = [];
      this.options = [];
      this.attrs = new Map();
      this.listeners = new Map();
      this.parentElement = null;
      this.parentNode = null;
      this.classList = { toggle() {}, add() {}, remove() {}, contains() { return false; } };
    }
    append(...nodes) {
      for (const n of nodes) {
        if (!n) continue;
        n.parentElement = n.parentNode = this;
        this.children.push(n);
      }
    }
    replaceChildren(...nodes) { this.children = []; this.append(...nodes); }
    insertBefore(node, ref) {
      const idx = ref ? this.children.indexOf(ref) : -1;
      node.parentElement = node.parentNode = this;
      if (idx >= 0) this.children.splice(idx, 0, node);
      else this.children.push(node);
    }
    removeChild(node) { this.children = this.children.filter(c => c !== node); }
    remove() { this.parentElement?.removeChild?.(this); }
    add(opt) { this.options.push(opt); this.children.push(opt); }
    after(...nodes) { this.parentElement?.append?.(...nodes); }
    before(...nodes) { this.parentElement?.append?.(...nodes); }
    setAttribute(k, v) { this.attrs.set(k, String(v)); }
    getAttribute(k) { return this.attrs.get(k) ?? null; }
    addEventListener(type, fn) {
      const arr = this.listeners.get(type) || [];
      arr.push(fn);
      this.listeners.set(type, arr);
    }
    dispatchEvent(evt) {
      for (const fn of this.listeners.get(evt?.type) || []) fn(evt);
    }
    querySelector(sel) {
      const walk = el => {
        for (const c of el.children || []) {
          if (sel.startsWith('.') && String(c.className || '').split(/\s+/).includes(sel.slice(1))) return c;
          if (sel.startsWith('#') && c.id === sel.slice(1)) return c;
          const hit = walk(c);
          if (hit) return hit;
        }
        return null;
      };
      return walk(this);
    }
    querySelectorAll() { return []; }
    click() { this.onclick?.(); }
  }
  const nodes = new Map();
  const researchPanel = new MiniEl('div');
  researchPanel.className = 'research-panel';
  const existingByok = new MiniEl('details', 'byokPanel');
  const existingRune = new MiniEl('div', 'runeBuilderPanel');
  const modeRow = new MiniEl('div');
  modeRow.className = 'workshop-row';
  const reqInput = new MiniEl('textarea', 'researchRequest');
  const statusNode = new MiniEl('p', 'researchStatus');
  const modeSelect = new MiniEl('select', 'researchMode');
  modeSelect.value = 'revise';
  const baseSelect = new MiniEl('select', 'researchBase');
  const secondarySelect = new MiniEl('select', 'researchSecondary');
  const hubWorkshop = new MiniEl('div', 'hubWorkshop');
  const magicList = new MiniEl('div', 'magicList');
  const slotBar = new MiniEl('div', 'workshopSlotBar');
  researchPanel.append(modeRow, reqInput, statusNode, modeSelect, baseSelect, secondarySelect);
  for (const el of [modeSelect, baseSelect, secondarySelect, reqInput, statusNode, hubWorkshop, magicList, slotBar, existingByok]) {
    nodes.set(el.id, el);
  }
  void existingRune;
  const store = new Map();
  const prevDoc = globalThis.document;
  const prevOpt = globalThis.Option;
  const prevLs = globalThis.localStorage;
  globalThis.localStorage = {
    getItem: k => store.get(k) ?? null,
    setItem: (k, v) => store.set(k, String(v)),
    removeItem: k => store.delete(k),
  };
  globalThis.document = {
    getElementById: id => nodes.get(id) ?? null,
    querySelector: sel => sel === '.research-panel' ? researchPanel : null,
    createElement: tag => {
      const el = new MiniEl(tag);
      return el;
    },
  };
  globalThis.Option = class { constructor(text, value) { this.textContent = text; this.value = value; } };
  try {
    const equippedCalls = [];
    const ui = createWorkshopUI({ onEquip: async (skill, slot) => { equippedCalls.push([skill.id, slot]); } });
    const v1 = {
      id: 'fire-v1', name: '焰矢', description: '基础火弹', element: 'fire', tier: 2,
      manaCost: 12, cooldown: 5, duration: 3, version: 1,
      source: 'function step(v,e,m){return{ops:[],memory:m};}',
      lineage: { rootId: 'fire-v1', rootName: '焰矢', version: 1, tweakHistory: [] },
    };
    const v2 = {
      ...v1, id: 'fire-v2', name: '焰矢 v2', version: 2, parentId: 'fire-v1', parentName: '焰矢',
      lineage: { rootId: 'fire-v1', rootName: '焰矢', version: 2, tweakHistory: ['+追踪制导'] },
    };
    ui.renderLibrary({ profile: { tier: 2, equipped: { q: 'fire-v2' } }, library: [v1, v2] });
    const panel = researchPanel.querySelector('#refactorQuickPanel');
    const rbBar = researchPanel.querySelector('#refactorRollbackBar');
    assert.ok(panel, '应挂载 #refactorQuickPanel');
    assert.equal(panel.tagName, 'DETAILS', '快捷定向重构应为可收纳 details 元素');
    assert.equal(panel.open, false, '默认处于收纳状态');
    // 选中 v2 并重渲染，触发回退条与快捷抽屉
    baseSelect.value = 'fire-v2';
    baseSelect.dispatchEvent({ type: 'change' });
    assert.equal(panel.hidden, false);
    assert.equal(panel.open, false);
    assert.ok(rbBar && rbBar.hidden === false, '有 parentId 时应显示回退条');
    const cueBefore = panel.querySelector('.refactor-quick-toggle-cue');
    assert.equal(cueBefore?.textContent, '展开 ▾');
    // 展开并验证持久化
    panel.open = true;
    panel.dispatchEvent({ type: 'toggle' });
    assert.equal(store.get('ashwood.workshop.quickRefactorOpen'), '1');
    assert.equal(panel.querySelector('.refactor-quick-toggle-cue')?.textContent, '收起 ▴');
    // 点击回退上一版按钮
    const rbBtn = rbBar.querySelector('.refactor-rollback-btn');
    assert.ok(rbBtn);
    await rbBtn.onclick();
    assert.deepEqual(equippedCalls, [['fire-v1', 'q']], '应将 Q 槽从 v2 换回 v1');
    assert.equal(baseSelect.value, 'fire-v1', '应将 #researchBase 切回 v1');
    assert.equal(rbBar.hidden, true, 'v1 无 parentId，回退条自动隐藏');
  } finally {
    globalThis.document = prevDoc;
    globalThis.Option = prevOpt;
    globalThis.localStorage = prevLs;
  }
});
