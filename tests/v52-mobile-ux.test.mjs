import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { MemoryStore } from '../src/memory-store.mjs';
import { Profile } from '../src/profile.mjs';
import { StreamingWorld } from '../src/world.mjs';
import { LOCAL_ACTIONS } from '../public/local-sim-transport.mjs';
import { Element } from './helpers/dom-element.mjs';
import { mountToyBridge } from '../public/toy-bridge.mjs';
import { mountOnboardingTutorial, createOnboardingState } from '../public/onboarding-tutorial.mjs';
import { hubEntries } from '../src/missions.mjs';

test('createOnboardingState 对已跳过教学的档案自动跳过且不再重弹引导，hubEntries 透传 skipped', () => {
  const machine = createOnboardingState({});
  const state = machine.update({
    location: 'camp',
    profile: { tier: 3, sparkAwakened: true, windAwakened: true, trials: { T1: { cleared: true, skipped: true }, T5: { cleared: true, skipped: true } } },
    world: null, combat: null, library: [], mission: null,
  });
  assert.equal(state.step, 'skipped');
  const entries = hubEntries({ tier: 3, trials: { T1: { cleared: true, skipped: true } } }, []);
  assert.equal(entries.trials[0].skipped, true);
  assert.equal(entries.trials[1].skipped, false);
});

test('Profile.skipTrials 幂等解锁 T1–T5、唤醒火种与风共鸣并仅补发未通关奖励', () => {
  const store = new MemoryStore();
  const profile = new Profile(store, { startTier: 0 });
  const initialRp = profile.state.researchPoints;
  const initialSalvage = profile.state.salvage;

  profile.clearTrial('T1', 'run-1');
  const afterT1Rp = profile.state.researchPoints;
  const afterT1Salvage = profile.state.salvage;

  const firstSkip = profile.skipTrials();
  assert.equal(firstSkip.alreadyUnlocked, false);
  assert.deepEqual(firstSkip.skipped, ['T2', 'T3', 'T4', 'T5']);
  assert.equal(profile.state.tier, 3);
  assert.equal(profile.state.sparkAwakened, true);
  assert.equal(profile.state.windAwakened, true);
  assert.equal(profile.state.trials.T1.skipped, undefined);
  for (const id of ['T2', 'T3', 'T4', 'T5']) {
    assert.equal(profile.state.trials[id].cleared, true);
    assert.equal(profile.state.trials[id].skipped, true);
  }
  // T2(20+8) + T3(25+12) + T4(30+16) + T5(35+20) = 110 rp / 56 salvage
  assert.equal(profile.state.researchPoints - afterT1Rp, 110);
  assert.equal(profile.state.salvage - afterT1Salvage, 56);
  assert.ok(profile.state.researchPoints > initialRp && profile.state.salvage > initialSalvage);

  const secondSkip = profile.skipTrials();
  assert.equal(secondSkip.alreadyUnlocked, true);
  assert.deepEqual(secondSkip.skipped, []);
  assert.equal(profile.state.researchPoints - afterT1Rp, 110);
  assert.equal(profile.state.salvage - afterT1Salvage, 56);
});

test('StreamingWorld.skipTrials 补齐空槽并退出试炼局，且在 LOCAL_ACTIONS 白名单内', () => {
  assert.ok(LOCAL_ACTIONS.has('skip-trials'));
  const store = new MemoryStore();
  const game = new StreamingWorld(store, { startTier: 0 });
  game.library = [
    { id: 'spell-q', name: '焰矢', source: 'return {}', element: 'fire', tier: 1 },
    { id: 'spell-e', name: '风刃', source: 'return {}', element: 'wind', tier: 1 },
  ];
  store.saveLibrary(game.library);
  const res = game.skipTrials({ returnCamp: true });
  assert.equal(res.alreadyUnlocked, false);
  assert.equal(game.profile.state.tier, 3);
  assert.ok(game.profile.state.equipped.q && game.profile.state.equipped.e);
  const hub = game.snapshot().hub;
  assert.equal(hub.raid.locked, null);
  assert.equal(hub.abyss.locked, null);
  assert.equal(hub.canCreatePersistent, true);
});

test('mountToyBridge 正确区分外部浏览器(web)与 B 站客户端(app)宿主标记', () => {
  const mk = ua => {
    const win = new EventTarget();
    win.__ASHWOOD_TOY_MODE__ = true;
    win.navigator = { userAgent: ua };
    win.setTimeout = setTimeout;
    win.clearTimeout = clearTimeout;
    const doc = new EventTarget();
    const root = new Element('html');
    root.style.setProperty = (k, v) => { root.style[k] = v; };
    doc.documentElement = root;
    doc.createElement = tag => new Element(tag);
    doc.getElementById = () => null;
    doc.querySelector = () => null;
    const bridge = mountToyBridge({ win, doc });
    const host = root.dataset.toyHost;
    bridge.dispose();
    return host;
  };
  assert.equal(mk('Mozilla/5.0 (Linux; Android 14) Chrome/126.0 Mobile'), 'web');
  assert.equal(mk('Mozilla/5.0 BiliApp/8.20.0'), 'app');
});

test('移动端关键样式守门：外部浏览器无顶栏黑区、隐藏常驻底栏、指引图前置、按键动效齐备', () => {
  const css = readFileSync(new URL('../public/mobile.css', import.meta.url), 'utf8');
  assert.match(css, /html\[data-toy-mode="1"\]\[data-toy-host="web"\][\s\S]*?--toy-hud-top:\s*max\(4px/);
  assert.match(css, /html:is\(\[data-touch-mode="1"\], \[data-toy-mode="1"\]\) footer\s*\{\s*display:\s*none\s*!important;/);
  assert.match(css, /#trialGuideBar \.v4-guide-card\s*\{\s*order:\s*1;/);
  assert.match(css, /html\[data-touch-mode="1"\] #trialGuideBar svg\s*\{\s*display:\s*none\s*!important;\s*\}/);
  assert.match(css, /\.command :is\(button, \.nav-link\)\s*\{[\s\S]*?min-block-size:\s*30px\s*!important;/);
  assert.match(css, /html\[data-toy-mode="1"\]\[data-toy-host="app"\]\[data-touch-mode="1"\] #worldHud\s*\{\s*--hud-map-top:\s*44px;\s*\}/);
  assert.match(css, /#mobileAttackBtn\.is-holding/);
  assert.match(css, /aw-attack-ripple/);
  assert.match(css, /aw-dash-ripple/);
  assert.match(css, /aw-cast-ripple/);
  assert.match(css, /is-menu-collapsed/);
  assert.match(css, /:is\(#mobileControlsRoot, #v4HpBars, #enemyBadges, #routeLabels, #floorLabels\)/);
  assert.match(css, /html\[data-touch-mode="1"\] \.onboarding-spotlight/);
});

test('触屏模式新手指引随快捷菜单开合动态切换高亮目标与文案', () => {
  const listeners = new Map();
  const root = new Element('html');
  root.dataset.touchMode = '1';
  const playArea = new Element('div', root, 'playArea');
  const worldTop = new Element('div', playArea, 'worldTop');
  const quickBar = new Element('div', playArea, 'v4QuickBar');
  quickBar.classList.toggle('is-menu-collapsed', true);
  const toggleBtn = new Element('button', quickBar, 'v4MobileMenuToggle');
  const workshopBtn = new Element('button', quickBar, 'v4QuickWorkshop');
  const doc = {
    documentElement: root,
    createElement: tag => new Element(tag),
    getElementById: id => root.querySelector(`#${id}`),
    querySelector: sel => root.querySelector(sel),
    addEventListener: (name, fn) => listeners.set(name, fn),
    removeEventListener: (name, fn) => { if (listeners.get(name) === fn) listeners.delete(name); },
    dispatchEvent: ev => listeners.get(ev.type)?.(ev),
  };
  const ui = mountOnboardingTutorial({ doc, worldTop, isWorkshopVisible: () => false, isBlocked: () => false });
  try {
    const profile = { tier: 1, sparkAwakened: true, trials: { T1: { cleared: true } } };
    ui.sync({ location: 'camp', time: 0, profile, world: null, combat: null, library: [], mission: null });
    ui.sync({
      location: 'world',
      time: 1,
      world: { id: 'T1', distance: 0 },
      mission: { id: 'T1', runId: 'r1' },
      profile,
      combat: { effects: [] },
      library: [],
    });
    const card = doc.getElementById('onboardingTutorial');
    assert.ok(card, 'onboardingTutorial 应已挂载');
    assert.match(card.textContent, /☰.*工坊/);
    assert.equal(toggleBtn.classList.contains('onboarding-spotlight'), true);
    assert.equal(workshopBtn.classList.contains('onboarding-spotlight'), false);

    quickBar.classList.toggle('is-menu-collapsed', false);
    doc.dispatchEvent({ type: 'ashwood:hud-menu-toggle' });
    assert.equal(toggleBtn.classList.contains('onboarding-spotlight'), false);
    assert.equal(workshopBtn.classList.contains('onboarding-spotlight'), true);
    assert.match(card.textContent, /点高亮的\s*工坊/);
  } finally {
    ui.dispose();
  }
});

test('V5.3B 样式守门：触屏无全局粘黄 hover、按钮留白收紧、Toy 隐藏后台队列、竖屏三等分标签', () => {
  const styleCss = readFileSync(new URL('../public/style.css', import.meta.url), 'utf8');
  const mobileCss = readFileSync(new URL('../public/mobile.css', import.meta.url), 'utf8');
  assert.match(styleCss, /@media\(hover:hover\) and \(pointer:fine\)\{button:hover\{background:var\(--aw-signal\)\}/);
  assert.match(styleCss, /html\[data-toy-mode="1"\] #hubWorkshop \.jobs-section\s*\{\s*display:\s*none\s*!important;\s*\}/);
  assert.doesNotMatch(mobileCss, /html:is\(\[data-touch-mode="1"\], \[data-toy-mode="1"\]\) \.v4-quick-btn:is\(:hover/);
  assert.doesNotMatch(mobileCss, /html\[data-touch-mode="1"\] :is\(button, \[role="button"\], a\[href\]\)/);
  assert.match(mobileCss, /\.rune-chip\s*\{[\s\S]*?min-block-size:\s*28px\s*!important;/);
  assert.match(mobileCss, /\.v4-workshop-tabs\s*\{[\s\S]*?grid-template-columns:\s*repeat\(3,\s*minmax\(0,\s*1fr\)\);/);
  assert.match(mobileCss, /body:not\(\.in-world\) #event\s*\{[\s\S]*?position:\s*fixed;/);
  assert.match(mobileCss, /html\[data-touch-mode="1"\]:not\(\[data-toy-mode="1"\]\) body:not\(\.in-world\):has\(> footer a, > footer #siteNoticeBanner:not\(\[hidden\]\)\) #event\s*\{[\s\S]*?bottom:\s*calc\(var\(--screen-bottom, 0px\) \+ 36px\);/);
});

test('PC Toy 模式新手指引直指造法工坊 AI/本地生成，不再误导至旧 Phase A 刻录入库', () => {
  const root = new Element('html');
  root.dataset.toyMode = '1';
  const playArea = new Element('div', root, 'playArea');
  const worldTop = new Element('div', playArea, 'worldTop');
  const hubWorkshop = new Element('div', playArea, 'hubWorkshop');
  hubWorkshop.dataset.workshopView = 'create';
  const req = new Element('textarea', hubWorkshop, 'researchRequest');
  const start = new Element('button', hubWorkshop, 'researchStart');
  const off = new Element('button', hubWorkshop, 'offlineForgeBtn');
  const doc = {
    documentElement: root,
    createElement: tag => new Element(tag),
    getElementById: id => root.querySelector(`#${id}`),
    querySelector: sel => root.querySelector(sel),
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent() {},
  };
  let inWorkshop = false;
  const ui = mountOnboardingTutorial({ doc, worldTop, isWorkshopVisible: () => inWorkshop, isBlocked: () => false });
  try {
    const profile = { tier: 1, sparkAwakened: true, trials: { T1: { cleared: true } } };
    ui.sync({ location: 'camp', time: 0, profile, world: null, combat: null, library: [], mission: null });
    const card = doc.getElementById('onboardingTutorial');
    assert.ok(card);
    assert.match(card.textContent, /造法工坊/);
    assert.doesNotMatch(card.textContent, /刻录入库/);

    inWorkshop = true;
    ui.visibility();
    assert.match(card.textContent, /AI 生成魔法.*快速本地生成/);
    assert.equal(req.classList.contains('onboarding-spotlight'), true);
    assert.equal(start.classList.contains('onboarding-spotlight'), true);
    req.value = '射出三道追踪冰刃';
    ui.refresh();
    assert.equal(off.classList.contains('onboarding-spotlight'), true);
  } finally {
    ui.dispose();
  }
});
