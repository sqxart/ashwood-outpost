import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { MemoryStore } from '../src/memory-store.mjs';
import { Profile } from '../src/profile.mjs';
import { StreamingWorld } from '../src/world.mjs';
import { LOCAL_ACTIONS } from '../public/local-sim-transport.mjs';
import { Element } from './helpers/dom-element.mjs';
import { mountToyBridge } from '../public/toy-bridge.mjs';
import { createOnboardingState } from '../public/onboarding-tutorial.mjs';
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
});
