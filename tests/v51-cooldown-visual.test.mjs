import test from 'node:test';
import assert from 'node:assert/strict';
import { Element } from './helpers/dom-element.mjs';
import { createHudLayout } from '../public/hud-layout.mjs';
import { createTrialGuide } from '../public/trial-guide.mjs';
import { mountMobileControls } from '../public/mobile-controls.mjs';

function makeDoc() {
  const root = new Element('html');
  root.style.setProperty = (k, v) => { root.style[k] = v; };
  root.style.removeProperty = k => { delete root.style[k]; };
  const body = new Element('body', root);
  const worldHud = new Element('div', body, 'worldHud');
  const listeners = new Map();
  const make = tag => {
    const el = new Element(tag);
    el.addEventListener = (type, fn) => { listeners.set(el, [...(listeners.get(el) || []), [type, fn]]); };
    el.removeEventListener = () => {};
    el.style.setProperty = (k, v) => { el.style[k] = v; };
    el.style.removeProperty = k => { delete el.style[k]; };
    return el;
  };
  return {
    root, body, worldHud,
    doc: {
      documentElement: root,
      body,
      hidden: false,
      activeElement: null,
      createElement: make,
      createElementNS: (_ns, tag) => Object.assign(make(tag), { namespaceURI: _ns }),
      createTextNode: text => ({
        data: String(text),
        get textContent() { return this.data; },
        set textContent(v) { this.data = String(v); },
        matches: () => false,
        querySelectorAll: () => [],
        remove() {},
      }),
      getElementById: id => root.querySelector('#' + id),
      querySelector: sel => root.querySelector(sel),
      querySelectorAll: sel => root.querySelectorAll(sel),
      addEventListener() {},
      removeEventListener() {},
    },
  };
}

test('PC 六槽冷却扇形比例、减CD跳进、完成闪光、缺蓝解耦与清理', async () => {
  const { doc, worldHud } = makeDoc();
  const qBtn = new Element('button', worldHud, 'qSkill');
  const eBtn = new Element('button', worldHud, 'eSkill');
  const tones = [];
  const hud = createHudLayout({ doc, onTone: kind => tones.push(kind) });

  const baseSnap = (time, cooldownQ, mana = 100, altarBoon = null) => ({
    location: 'world',
    time,
    profile: { tier: 2, sparkAwakened: true, windAwakened: true, upgrades: { extraSlots: 0 }, bonuses: { cooldownScale: 1 }, equipped: { q: 's1', e: 's2' } },
    world: { mana, cooldowns: { q: cooldownQ, e: 0 }, zone: {} },
    combat: {
      player: { mana, altarBoon },
      skills: [
        { slot: 'q', id: 's1', name: '焰弧爆弹', element: 'fire', cooldown: 6, manaCost: 20 },
        { slot: 'e', id: 's2', name: '雷冰星涡', element: 'lightning', cooldown: 8, manaCost: 40 },
      ],
    },
  });

  // 刚施放（冷却 6s）
  hud.syncSlots(baseSnap(10, 16, 100));
  assert.equal(qBtn.dataset.cdState, 'cooling');
  assert.equal(qBtn.dataset.manaLow, '0');
  assert.equal(Number(qBtn.style['--cd-remain']), 1);
  assert.equal(Number(qBtn.style['--cd-progress']), 0);
  assert.equal(qBtn.querySelector('.v4-slot-cd').textContent, '6.0s');

  // 冷却中减 CD（满月砍到剩 1.5s，较自然衰减 5.0s 额外减少 3.5s）
  hud.syncSlots(baseSnap(11, 12.5, 100));
  assert.ok(Math.abs(Number(qBtn.style['--cd-remain']) - 0.25) < 1e-3);
  assert.ok(Math.abs(Number(qBtn.style['--cd-progress']) - 0.75) < 1e-3);
  assert.equal(qBtn.classList.contains('is-cd-cut-flash'), true);
  assert.equal(qBtn.querySelector('.v4-cd-cut-pop')?.textContent, '-3.5s');
  assert.equal(tones.includes('cdCut'), true);

  // 进入最后 0.5s 触发一次预热标记与 cdCharge 音，重复同步不重响
  hud.syncSlots(baseSnap(12.1, 12.5, 100));
  assert.equal(qBtn.dataset.cdSoon, '1');
  assert.equal(tones.filter(t => t === 'cdCharge').length, 1);
  hud.syncSlots(baseSnap(12.3, 12.5, 100));
  assert.equal(tones.filter(t => t === 'cdCharge').length, 1);

  // E 槽未冷却但蓝量不足（mana=25 < manaCost=40），应显示缺蓝而非冷却
  hud.syncSlots(baseSnap(12.3, 12.5, 25));
  assert.equal(eBtn.dataset.cdState, 'ready');
  assert.equal(eBtn.dataset.manaLow, '1');
  assert.equal(qBtn.dataset.cdState, 'cooling');
  assert.equal(qBtn.dataset.manaLow, '0');
  hud.triggerManaDeny('e');
  assert.equal(eBtn.classList.contains('is-mana-deny'), true);

  // Q 槽冷却归零：触发一次性 is-cd-ready-flash
  hud.syncSlots(baseSnap(12.6, 12.5, 100));
  assert.equal(qBtn.dataset.cdState, 'ready');
  assert.equal(qBtn.dataset.cdSoon, undefined);
  assert.equal(qBtn.dataset.manaLow, '0');
  assert.equal(qBtn.classList.contains('is-cd-ready-flash'), true);
  assert.equal(eBtn.dataset.manaLow, '0');

  // 等 220ms 缺蓝轻晃清除；等 580ms 完成闪光与飘字全部清除
  await new Promise(resolve => setTimeout(resolve, 220));
  assert.equal(eBtn.classList.contains('is-mana-deny'), false);
  await new Promise(resolve => setTimeout(resolve, 400));
  assert.equal(qBtn.classList.contains('is-cd-ready-flash'), false);
  assert.equal(qBtn.classList.contains('is-cd-cut-flash'), false);
  assert.equal(qBtn.querySelector('.v4-cd-cut-pop'), null);

  // 短 CD (<1.5s) 进入最后 0.5s 不应触发 cdCharge 预热音
  const prevChargeCount = tones.filter(t => t === 'cdCharge').length;
  hud.syncSlots({
    ...baseSnap(20, 20.4, 100),
    combat: {
      player: { mana: 100 },
      skills: [{ slot: 'q', id: 's1', name: '疾射', element: 'wind', cooldown: 1.0, manaCost: 10 }],
    },
  });
  assert.equal(tones.filter(t => t === 'cdCharge').length, prevChargeCount);

  // 再次进入冷却并在未结束前 dispose，确保状态和定时器干净回收
  hud.syncSlots(baseSnap(30, 34, 100));
  assert.equal(qBtn.dataset.cdState, 'cooling');
  hud.dispose();
  assert.equal(qBtn.dataset.cdState, undefined);
  assert.equal(qBtn.style['--cd-remain'], undefined);
});

test('PC 借用秘典 [V] 按钮与手机技能轮盘均支持扇形比例、缺蓝态与完成闪光', () => {
  const { doc, worldHud } = makeDoc();
  const guide = createTrialGuide({ doc });
  const btn = doc.getElementById('borrowedSkillButton');
  assert.ok(btn);
  const bSnap = (time, cdEnd, mana = 100) => ({
    location: 'world',
    time,
    profile: { bonuses: { cooldownScale: 1 } },
    world: { mana, cooldowns: { 'borrowed:b1': cdEnd } },
    combat: { player: { mana, borrowed: { skillId: 'b1', skill: { id: 'b1', name: '迅雷贯甲束', element: 'lightning', cooldown: 5, manaCost: 20 } } } },
  });
  guide.syncSlots(bSnap(10, 12.5, 100));
  assert.equal(btn.dataset.cdState, 'cooling');
  assert.equal(btn.dataset.element, 'lightning');
  assert.ok(Math.abs(Number(btn.style['--cd-remain']) - 0.5) < 1e-3);
  guide.syncSlots(bSnap(13, 12.5, 5));
  assert.equal(btn.dataset.cdState, 'ready');
  assert.equal(btn.dataset.manaLow, '1');
  assert.equal(btn.classList.contains('is-cd-ready-flash'), true);
  guide.dispose();

  // 手机技能轮盘与借用按钮
  const m = makeDoc();
  new Element('div', m.worldHud, 'interaction');
  new Element('button', m.worldHud, 'activateButton');
  const timers = new Map();
  let tid = 0;
  const win = {
    location: { search: '?touch=1' },
    innerHeight: 844,
    performance: { now: () => 0 },
    matchMedia: () => ({ matches: true }),
    navigator: { maxTouchPoints: 5, userAgent: 'Mobile' },
    setTimeout: (fn) => { const id = ++tid; timers.set(id, fn); return id; },
    clearTimeout: id => timers.delete(id),
    setInterval: () => 1,
    clearInterval: () => {},
    addEventListener() {},
    removeEventListener() {},
    queueMicrotask,
  };
  const state = {
    location: 'world',
    time: 10,
    profile: { tier: 2, sparkAwakened: true, windAwakened: true, bonuses: { cooldownScale: 1 } },
    world: { mana: 10, cooldowns: { q: 14, 'borrowed:b1': 12.5 }, dashCharges: 2 },
    combat: {
      player: { mana: 10, borrowed: { skill: { id: 'b1', name: '疾风推掌', element: 'wind', cooldown: 5, manaCost: 15 } } },
      skills: [{ slot: 'q', id: 's1', name: '焰弧爆弹', element: 'fire', cooldown: 8, manaCost: 25 }],
    },
  };
  const controls = mountMobileControls({
    doc: m.doc, win, canvas: m.doc.createElement('canvas'),
    input: { triggerAction() {} }, movement: null, getState: () => state,
    unlockedSlots: () => ['q'], castSlot() {}, beginCharge() {}, cancelCharge() {}, isModalOpen: () => false,
  });
  controls.sync();
  const qMobile = m.doc.getElementById('mobileSkillWheel').firstChild;
  const bMobile = m.doc.getElementById('mobileBorrowedBtn');
  assert.equal(qMobile.dataset.cdState, 'cooling');
  assert.ok(Math.abs(Number(qMobile.style['--cd-remain']) - 0.5) < 1e-3);
  assert.equal(bMobile.dataset.cdState, 'cooling');
  assert.ok(Math.abs(Number(bMobile.style['--cd-remain']) - 0.5) < 1e-3);

  state.time = 15;
  controls.sync();
  assert.equal(qMobile.dataset.cdState, 'ready');
  assert.equal(qMobile.dataset.manaLow, '1');
  assert.equal(qMobile.classList.contains('is-cd-ready-flash'), true);
  assert.equal(bMobile.classList.contains('is-cd-ready-flash'), true);
  assert.equal(timers.size, 2);
  controls.dispose();
  assert.equal(timers.size, 0);
});
