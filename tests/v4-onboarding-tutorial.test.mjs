import assert from 'node:assert/strict';
import test from 'node:test';
import { Element } from './helpers/dom-element.mjs';
import { createOnboardingState, mountOnboardingTutorial } from '../public/onboarding-tutorial.mjs';

const camp = { location: 'camp', profile: { sparkAwakened: true }, library: [] };
const trial = { location: 'world', mission: { id: 'T1', restored: [] }, time: 0,
  world: { id: 'T1', distance: 0, cooldowns: {} }, combat: { player: {}, effects: [], events: [] }, profile: camp.profile };
const cleared = { ...camp, profile: { ...camp.profile, trials: { T1: { cleared: true } } } };
const slash = id => ({ id, kind: 'slash' });

test('首次进入 T1 后按顺序推进八步，只计有效移动和新出现的战斗信号', () => {
  const m = createOnboardingState();
  let snap = structuredClone(trial);
  function tick(expected, changes = {}, axes) {
    snap = { ...snap, ...changes };
    assert.equal(m.update(snap, { axes }).step, expected);
  }
  const walking = { x: 1, y: 0 }, running = { ...walking, sprint: true };
  assert.equal(m.update(camp).step, 'waiting');
  assert.equal(m.update({ ...trial, mission: { id: 'T2' } }).step, 'waiting');
  tick('move');
  tick('move', { combat: { effects: [{ id: 'early', kind: 'dash' }] } });
  tick('move', { world: { ...snap.world, distance: 6 } });
  const move = (step, time, distance, axes) => tick(step, { time, world: { ...snap.world, distance } }, axes);
  move('move', 1, 7, walking);
  move('sprint', 2, 8, walking);
  move('sprint', 2.8, 11, running);
  move('sprint', 3.2, 11, running);
  move('sprint', 3.7, 13, running);
  move('sprint', 3.75, 13, running);
  move('sword', 4.2, 15, running);
  const effects = (step, items) => tick(step, { combat: { effects: items } });
  effects('sword', [slash('a')]);
  effects('sword', [slash('a')]);
  assert.equal(m.result().progress, 1);
  effects('dash', [slash('a'), slash('b'), slash('c')]);
  effects('dash', [{ ...slash('too-soon'), dashStrike: true }]);
  effects('dashStrike', [{ id: 'd', kind: 'dash' }, { ...slash('too-soon'), dashStrike: true }]);
  effects('dashStrike', [slash('ordinary')]);
  effects('borrow', [{ ...slash('e'), dashStrike: true }]);
  tick('borrow');
  tick('borrowedCast', { combat: { player: { borrowed: { skillId: 'bolt', until: 20 } } } });
  tick('borrowedCast', { world: { ...snap.world, cooldowns: { q: 8 } } });
  tick('borrowedCast', { world: { ...snap.world, cooldowns: { 'borrowed:bolt': 8 } } });
  tick('beacon', { combat: { props: [{ id: 'outpost:t1-rod', active: true }] } });
  tick('beacon', { mission: { ...snap.mission, progress: { cast: true } } });
  tick('return', { mission: { ...snap.mission, restored: ['ground'] } });
  assert.equal(m.update({ ...camp, profile: {} }).step, 'return');
  assert.equal(m.update(camp).step, 'craft');
});

test('提前返营保留进度，重新进场忽略旧特效；已通关的档案可直接接续工坊', () => {
  const m = createOnboardingState({ step: 'sword', progress: 1 });
  m.update(trial);
  assert.equal(m.update(camp).step, 'sword');
  const other = { ...trial, mission: { id: 'T2' }, combat: { effects: [slash('a'), slash('b')] } };
  m.update(other);
  m.update({ ...other, time: 5 });
  assert.equal(m.result().progress, 1);
  const back = { ...trial, combat: { effects: [slash('old')] } };
  m.update(back);
  assert.equal(m.update(back).progress, 1);
  assert.equal(m.update({ ...back, combat: { effects: [slash('c'), slash('d')] } }).step, 'dash');
  assert.equal(m.update(cleared).step, 'craft');
  assert.equal(createOnboardingState().update({ ...trial, profile: cleared.profile }).step, 'waiting');
  assert.equal(createOnboardingState().update(cleared).step, 'craft');
});

test('工坊成功入库、有效 Q 装配、Q 冷却与新 Q 过载依次完成第二阶段', () => {
  const m = createOnboardingState();
  const old = { ...cleared, library: [{ id: 'old' }] };
  assert.equal(m.update(old, { workshop: true }).step, 'craft');
  assert.equal(m.update(old, { workshop: true }).step, 'craft');
  const crafted = { ...old, library: [...old.library, { id: 'bolt' }] };
  assert.equal(m.update(crafted).step, 'equip');
  assert.equal(m.update({ ...crafted, profile: { equipped: { q: 'old' } } }).step, 'equip');
  assert.equal(m.update({ ...crafted, profile: { equipped: { q: 'missing' } } }).step, 'equip');
  assert.equal(m.update({ ...crafted, profile: { equipped: { q: 'bolt' } } }).step, 'cast');
  const other = { ...trial, mission: null, world: { id: 'A', cooldowns: { q: 10 } } };
  assert.equal(m.update(other).step, 'cast');
  assert.equal(m.update(other).step, 'cast');
  const oldEvent = { id: 'old', type: 'overcharge-cast', slot: 'q' };
  const cast = { ...other, world: { ...other.world, cooldowns: { q: 20 } }, combat: { events: [oldEvent] } };
  assert.equal(m.update(cast).step, 'overcharge');
  assert.equal(m.update(cast).step, 'overcharge');
  assert.equal(m.update({ ...cast, combat: { events: [{ ...oldEvent, id: 'other', slot: 'borrowed' }] } }).step, 'overcharge');
  const done = m.update({ ...cast, combat: { events: [{ ...oldEvent, id: 'new' }] } });
  assert.equal(done.completed, true);
  assert.equal(createOnboardingState(done).update(trial).step, 'complete');
});

test('跳过后不再自动开始，重玩覆盖旧档通关标记并从移动开始', () => {
  const m = createOnboardingState();
  m.update(trial);
  const again = createOnboardingState(m.skip());
  assert.equal(again.update(trial).step, 'skipped');
  again.reset();
  assert.equal(again.update(cleared).step, 'waiting');
  assert.equal(again.update({ ...trial, profile: cleared.profile }).step, 'move');
  assert.equal(again.update(cleared).step, 'move');
});

function tutorialPage(id) {
  const root = new Element('main', null, id);
  const doc = {
    createElement: tag => new Element(tag),
    getElementById: id => root.querySelector('#' + id),
  };
  return { doc, root, hud: new Element('div', root), camp: new Element('aside', root) };
}

test('基础教学卡复用按键样式，弹层隐藏，据点重玩与完成记录跨挂载生效', () => {
  const { doc, hud, camp } = tutorialPage();
  const nav = new Element('nav', camp);
  new Element('button', nav, 'hubWorkshopBtn');
  const top = new Element('div', hud);
  const records = new Map(), events = [];
  const storage = { getItem: key => records.get(key), setItem: (key, value) => records.set(key, value) };
  let blocked = false, workshop = false;
  const mount = () => mountOnboardingTutorial({ doc, worldTop: top, storage,
    isBlocked: () => blocked, isWorkshopVisible: () => workshop, showEvent: s => events.push(s) });
  const t1 = { location: 'world', world: { id: 'T1' }, mission: { id: 'T1' } };
  const hub = { location: 'camp', profile: { sparkAwakened: true, trials: { T1: { cleared: true } } } };
  const card = () => doc.getElementById('onboardingTutorial');
  let ui = mount();
  ui.sync(t1);
  assert.equal(top.firstChild, card());
  assert.equal(card().querySelector('kbd').textContent, 'W A S D');
  assert.match(card().textContent, /第 1 \/ 12 步/);
  assert.equal(card().hidden, false);
  blocked = true; ui.visibility(); assert.equal(card().hidden, true);
  blocked = false; workshop = true; ui.visibility(); assert.equal(card().hidden, true);
  workshop = false; ui.sync({ ...t1, world: { tacticalPaused: true } }); assert.equal(card().hidden, true);
  ui.sync(t1); assert.equal(card().hidden, false);
  card().querySelector('button').onclick();
  assert.equal(JSON.parse(records.get('ashwood.onboarding.v1')).step, 'skipped');
  ui.dispose();
  assert.equal(card(), null);
  ui = mount(); ui.sync(t1); assert.equal(card(), null);
  ui.sync(hub);
  const replay = doc.getElementById('onboardingReplay');
  assert.equal(replay.classList.contains('hub-tab'), true);
  assert.equal(replay.classList.contains('v4-onboarding-replay'), true);
  replay.onclick();
  assert.equal(events.at(-1), '进入第一试炼层后开始');
  ui.sync({ ...t1, profile: hub.profile }); assert.equal(card().hidden, false);
  assert.match(card().textContent, /第 1 \/ 12 步/);
  ui.dispose();

  storage.setItem('ashwood.onboarding.v1', JSON.stringify({ step: 'overcharge' }));
  ui = mount(); ui.sync(t1);
  ui.sync({ ...t1, combat: { events: [{ id: 'cast', type: 'overcharge-cast', slot: 'q' }] } });
  assert.equal(JSON.parse(records.get('ashwood.onboarding.v1')).step, 'complete');
  assert.equal(events.at(-1), 'H 查看全部操作，T 暂停。');
  ui.dispose();
  ui = mount(); ui.sync(t1); assert.equal(card(), null);
  ui.dispose();
});

function workshopPage() {
  const { doc, root, hud, camp } = tutorialPage('playArea');
  const top = new Element('div', hud);
  const nav = new Element('nav', camp);
  const riftTab = new Element('button', nav);
  riftTab.dataset.hubTab = 'rift';
  const workshopBtn = new Element('button', nav, 'hubWorkshopBtn');
  const libraryBtn = new Element('button', nav, 'hubLibraryBtn');
  const rift = new Element('section', camp, 'hubRift');
  const trials = new Element('div', rift, 'trialCards');
  new Element('button', trials, '', 'primary').disabled = true;
  const sortie = new Element('button', trials, '', 'primary');
  const pane = new Element('section', camp, 'hubWorkshop');
  const createTab = new Element('button', pane, 'workshopCreateTab');
  const libraryTab = new Element('button', pane, 'workshopLibraryTab');
  const compass = new Element('div', pane, 'spellCompass');
  const source = new Element('button', compass);
  const apply = new Element('button', pane, 'applyTagsBtn');
  const request = new Element('textarea', pane, 'researchRequest');
  const start = new Element('button', pane, 'researchStart');
  const jobs = new Element('div', pane, 'researchJobs');
  const manuals = new Element('section', pane, 'trialManualsPanel');
  const manual = new Element('button', manuals);
  new Element('button', manuals).disabled = true;
  const list = new Element('div', pane, 'magicList');
  const equipQ = container => {
    const btn = new Element('button', container);
    btn.dataset.slot = 'q';
    return btn;
  };
  equipQ(new Element('article', jobs, '', 'job-failed'));
  const readyJob = new Element('article', null, '', 'job-ready');
  const readyQ = equipQ(readyJob);
  readyQ.disabled = true;
  equipQ(list).disabled = true;
  equipQ(list).setAttribute('aria-pressed', 'true');
  const libraryQ = equipQ(list);
  const magic = new Element('button', hud, 'magicButton');
  const close = new Element('button', pane, 'closeWorldWorkshop');
  const flags = { workshop: false, blocked: false };
  const ui = mountOnboardingTutorial({ doc, worldTop: top, isWorkshopVisible: () => flags.workshop, isBlocked: () => flags.blocked });
  return { ui, root, top, flags, card: () => doc.getElementById('onboardingTutorial'),
    riftTab, workshopBtn, libraryBtn, rift, sortie, pane, createTab, libraryTab, compass, source, apply,
    request, start, jobs, manual, equipQ, list, readyJob, readyQ, libraryQ, magic, close };
}

function expectSpotlights(root, ...targets) {
  const actual = root.querySelectorAll('.onboarding-spotlight');
  assert.equal(actual.length, targets.length, actual.map(el => el.id || el.tag).join(', '));
  for (const target of targets) assert.ok(actual.includes(target), target.id || target.tag);
}

test('据点至施法逐步指引跟随罗盘、描述、研发、魔法库与大厅，跳过时清除高亮', () => {
  const p = workshopPage();
  const { ui, root, flags, card, pane } = p;
  const crafted = { ...cleared, library: [{ id: 'bolt' }] };
  ui.sync(cleared);
  assert.equal(card().parentElement, root);
  assert.equal(card().classList.contains('is-floating'), true);
  assert.equal(card().hidden, false);
  assert.match(card().textContent, /第 9 \/ 12 步.*点击左侧高亮的【法术创造/);
  expectSpotlights(root, p.workshopBtn);

  p.rift.hidden = true;
  flags.workshop = true;
  ui.visibility();
  assert.equal(card().hidden, false);
  assert.match(card().textContent, /①.*点选源系.*②.*组合填入描述框.*③.*发起后台研究/);
  expectSpotlights(root, p.compass, p.apply);
  p.source.setAttribute('aria-pressed', 'true');
  ui.refresh();
  expectSpotlights(root, p.apply);
  p.request.value = '狂岚斩';
  ui.refresh();
  assert.match(card().textContent, /构思已填入.*发起后台研究/);
  expectSpotlights(root, p.start, p.manual);
  pane.dataset.workshopView = 'library';
  ui.refresh();
  assert.match(card().textContent, /你正在魔法库页.*先点顶部高亮/);
  expectSpotlights(root, p.createTab);

  pane.dataset.workshopView = 'create';
  ui.sync({ ...cleared, research: { jobs: [{ status: 'running' }] } });
  assert.match(card().textContent, /正在后台研发.*刻录入库/);
  expectSpotlights(root, p.jobs, p.manual);
  ui.sync({ ...cleared, research: { jobs: [{ status: 'ready', candidate: { id: 'bolt' } }] } });
  expectSpotlights(root, p.jobs, p.manual);

  ui.sync(crafted);
  p.jobs.append(p.readyJob);
  ui.refresh();
  assert.equal(card().hidden, false);
  assert.match(card().textContent, /第 10 \/ 12 步.*点击上方.*魔法库/);
  expectSpotlights(root, p.libraryTab);
  p.readyQ.disabled = false;
  ui.refresh();
  assert.match(card().textContent, /完成卡上的【Q】/);
  expectSpotlights(root, p.libraryTab, p.readyQ);
  pane.dataset.workshopView = 'library';
  ui.refresh();
  assert.match(card().textContent, /魔法库卡片底部操作栏.*高亮的【Q】/);
  expectSpotlights(root, p.libraryQ);
  const replacementQ = p.equipQ(p.list);
  p.libraryQ.remove();
  ui.refresh();
  assert.equal(p.libraryQ.classList.contains('onboarding-spotlight'), false);
  expectSpotlights(root, replacementQ);

  flags.blocked = true;
  ui.visibility();
  assert.equal(card().hidden, true);
  expectSpotlights(root);
  flags.blocked = false;
  ui.visibility();
  expectSpotlights(root, replacementQ);
  flags.workshop = false;
  ui.visibility();
  assert.match(card().textContent, /点击左侧高亮的【魔法库/);
  expectSpotlights(root, p.libraryBtn);

  flags.workshop = true;
  ui.sync({ ...crafted, profile: { ...cleared.profile, equipped: { q: 'bolt' } } });
  assert.equal(card().hidden, false);
  assert.equal(card().classList.contains('is-floating'), true);
  assert.match(card().textContent, /第 11 \/ 12 步.*裂隙大厅/);
  expectSpotlights(root, p.riftTab);
  flags.workshop = false;
  p.rift.hidden = false;
  ui.refresh();
  assert.match(card().textContent, /重玩练习.*瞄准后按 Q 施法/);
  expectSpotlights(root, p.sortie);
  card().querySelector('button').onclick();
  assert.equal(card().hidden, true);
  expectSpotlights(root);
  ui.dispose();
});

test('世界内工坊浮层可引导造法及装配，返回探索后恢复顶部布局并清空高亮', () => {
  const p = workshopPage();
  const { ui, root, top, flags, card } = p;
  const world = { ...trial, profile: cleared.profile, library: [] };
  ui.sync(cleared);
  ui.sync(world);
  assert.equal(top.firstChild, card());
  assert.equal(card().classList.contains('is-floating'), false);
  assert.match(card().textContent, /打开法术工坊.*准备造法/);
  expectSpotlights(root, p.magic);

  flags.workshop = true;
  const paused = { ...world, world: { ...world.world, paused: true } };
  ui.sync(paused);
  assert.equal(card().hidden, false);
  assert.equal(card().parentElement, root);
  assert.equal(card().classList.contains('is-floating'), true);
  expectSpotlights(root, p.compass, p.apply);
  const crafted = { ...paused, library: [{ id: 'bolt' }] };
  ui.sync(crafted);
  assert.match(card().textContent, /第 10 \/ 12 步/);
  assert.equal(card().hidden, false);
  expectSpotlights(root, p.libraryTab);

  const equipped = { ...crafted, profile: { ...cleared.profile, equipped: { q: 'bolt' } } };
  ui.sync(equipped);
  assert.match(card().textContent, /返回探索 \(Esc \/ R\)/);
  assert.equal(card().hidden, false);
  expectSpotlights(root, p.close);
  flags.workshop = false;
  ui.sync({ ...equipped, world: world.world });
  assert.equal(top.firstChild, card());
  assert.equal(card().classList.contains('is-floating'), false);
  expectSpotlights(root);
  const cast = { ...equipped, world: { ...world.world, cooldowns: { q: 5 } } };
  ui.sync(cast);
  assert.match(card().textContent, /第 12 \/ 12 步/);
  ui.sync({ ...cast, combat: { events: [{ id: 'overcharge', type: 'overcharge-cast', slot: 'q' }] } });
  assert.equal(card().hidden, true);
  expectSpotlights(root);
  ui.dispose();
});

test('销毁时清除当前高亮，延迟刷新不会重新挂载教学卡', () => {
  const { ui, root, card, workshopBtn } = workshopPage();
  ui.sync(cleared);
  expectSpotlights(root, workshopBtn);
  ui.dispose();
  expectSpotlights(root);
  ui.refresh();
  assert.equal(card(), null);
  expectSpotlights(root);
});

test('基础教学在 localStorage 属性访问被禁用时仍能开始和跳过', t => {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, get() { throw Error('禁用'); } });
  t.after(() => { if (original) Object.defineProperty(globalThis, 'localStorage', original); else delete globalThis.localStorage; });
  const { doc, hud } = tutorialPage();
  const ui = mountOnboardingTutorial({ doc, worldTop: hud });
  ui.sync({ location: 'world', world: {}, mission: { id: 'T1' } });
  const card = doc.getElementById('onboardingTutorial');
  card.querySelector('button').onclick();
  assert.equal(card.hidden, true);
  ui.dispose();
});
