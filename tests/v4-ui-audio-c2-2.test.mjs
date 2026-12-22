import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { setImmediate as settle } from 'node:timers/promises';
import { ABYSS_BOONS, ABYSS_MUTATIONS, abyssBoonCards, abyssMutationCards, stepAbyssSpiral } from '../src/abyss-spiral.mjs';
import { terrainAt, seedNumber } from '../src/generator.mjs';
import { WorldStore } from '../src/store.mjs';
import { StreamingWorld } from '../src/world.mjs';
import { borrowTrialManual, steleInteraction } from '../src/trial-manuals.mjs';
import { createAudioSystem } from '../public/audio.mjs';
import { createHubDiorama } from '../public/hub-diorama.mjs';
import { createHudLayout } from '../public/hud-layout.mjs';
import { createHpBarsOverlay } from '../public/hud-hp-bars.mjs';
import { createMinimapOverlay, sampleMinimapBiomeColor } from '../public/hud-minimap.mjs';
import { mergeSnapshot } from '../public/snapshot.mjs';
import { createTrialGuide } from '../public/trial-guide.mjs';
import { mountV4Client } from '../public/v4-client-boot.mjs';
import { Element } from './helpers/dom-element.mjs';
import { createWorkshopPreview } from '../public/workshop-preview.mjs';
import { createWorkshopUI, showWorkshopToast } from '../public/workshop-ui.mjs';

const read = file => readFileSync(new URL('../' + file, import.meta.url));
const world = { id: 'A', kind: 'persistent', version: 'greywood-layers-4', seed: 'night', x: 20, y: 25, z: 0 };

function page() {
  const root = new Element('body'), pixels = [], listeners = new Map();
  const doc = {
    createElement(tag) {
      const node = new Element(tag);
      if (tag === 'canvas') node.context = { fillRect(...box) { pixels.push([this.fillStyle, ...box]); } };
      return node;
    },
    createElementNS(_ns, tag) { return new Element(tag); },
    getElementById(id) { return root.querySelector('#' + id); },
    querySelector: selector => root.querySelector(selector),
    addEventListener(name, fn) { listeners.set(name, fn); },
    removeEventListener(name) { listeners.delete(name); },
  };
  const playArea = new Element('main', root, 'playArea');
  const canvas = new Element('canvas', playArea, 'worldCanvas');
  const hud = new Element('div', playArea, 'worldHud');
  const mapPanel = new Element('div', hud, '', 'map-panel');
  new Element('canvas', mapPanel, 'minimap');
  new Element('div', hud, 'missionBox');
  const camp = new Element('div', root, 'campPanel');
  new Element('aside', camp, '', 'camp-sidebar');
  const rift = new Element('div', camp, 'hubRift');
  const raid = new Element('section', rift, '', 'hub-section');
  new Element('div', raid, 'raidBlueprintBox');
  const armory = new Element('div', camp, 'hubArmory');
  new Element('div', armory, 'weaponCards');
  const workshop = new Element('div', camp, 'hubWorkshop');
  workshop.hidden = true;
  new Element('div', workshop, 'workshopSlotBar');
  const column = new Element('div', workshop, '', 'workshop-col-left');
  new Element('div', column, '', 'workshop-status');
  new Element('div', column, '', 'research-panel');
  new Element('div', column, '', 'jobs-section');
  const compass = new Element('div', column, 'spellCompass');
  const source = new Element('div', compass, '', 'compass-step');
  const form = new Element('div', compass, '', 'compass-step');
  for (const [group, label] of [[source, '空间'], [form, '护身与闪现']]) {
    const active = new Element('button', group);
    active.setAttribute('aria-pressed', 'true');
    active.textContent = label;
  }
  return { doc, pixels, canvas, playArea, workshop, hud, camp, listeners };
}

test('P0-7 薄挂载、主题样式引用及档案文案', () => {
  const app = read('public/app.mjs');
  assert.match(app.toString(), /if\(scene\.canvas\)installInspectTooltip\(\);/);
  const tail = "void import('./v4-client-boot.mjs')" + app.toString().split("void import('./v4-client-boot.mjs')").at(-1);
  assert.ok(tail.trimEnd().split('\n').length <= 25);
  assert.match(tail, /import\('\.\/v4-client-boot\.mjs'\)/);
  const html = read('public/index.html');
  assert.ok(html.toString().includes('/assets/outpost-theme.css'));
  assert.ok(html.toString().includes('id="worldCanvas"') && html.toString().includes('id="playArea"'));
  for (const file of [html, read('public/style.css'), read('public/v4-client-boot.mjs')]) {
    assert.doesNotMatch(file.toString(), /woodland-hud\.css|排行榜|天梯|Top 10|排名|全服/i);
  }
});

test('切换模拟模式、存盘风险和多窗口冲突显示在当前视图', t => {
  const dom = page(), { doc } = dom;
  doc.defaultView = new EventTarget();
  const scene = mockScene(dom, []);
  const snap = { location: 'camp', profile: { tier: 0 }, blueprintReceipts: [] };
  const client = mountV4Client({ doc, scene, getState: () => snap,
    audio: createAudioSystem({ fetchImpl: async () => ({ ok: false }) }) });
  t.after(client.dispose);
  const status = doc.getElementById('simModeStatus');
  const notify = (name, detail) => doc.defaultView.dispatchEvent(new CustomEvent('ashwood:' + name, { detail }));
  assert.match(status.textContent, /本地模式/);
  notify('persistence-warning', { degradedReason: 'QuotaExceededError' });
  assert.match(status.textContent, /空间不足.*内存/);
  notify('archive-open');
  assert.match(status.textContent, /空间不足/);
  notify('archive-conflict');
  assert.match(status.textContent, /其他窗口已更新/);
  notify('sim-mode', { mode: 'server', reason: 'worker-runtime' });
  assert.match(status.textContent, /服务器模式.*本地模拟中断/);
  scene.update({ ...snap, location: 'world', world });
  assert.ok(status.closest('#worldHud'));
});

test('借用按钮捕获单个指针，取消、失焦与按钮外松手都能撤销蓄力', t => {
  const { doc } = page();
  doc.defaultView = new EventTarget();
  const casts = [];
  const guide = createTrialGuide({ doc, onCastBorrowed: value => casts.push(value) });
  t.after(guide.dispose);
  guide.sync({ location: 'world', time: 1, combat: { player: { borrowed: { skill: { name: '雷' }, until: 15 } } } });
  const button = doc.getElementById('borrowedSkillButton');
  let captured;
  button.getBoundingClientRect = () => ({ left: 0, right: 40, top: 0, bottom: 40 });
  button.setPointerCapture = id => { captured = id; };
  button.hasPointerCapture = id => captured === id;
  button.releasePointerCapture = () => { captured = null; };
  const down = () => button.onpointerdown({ button: 0, pointerId: 1 });
  const up = (x = 10) => button.onpointerup({ button: 0, pointerId: 1, clientX: x, clientY: 10 });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const cancel of [
    () => button.onlostpointercapture({ pointerId: 1 }), () => button.onpointercancel({ pointerId: 1 }),
    () => doc.defaultView.dispatchEvent(new Event('blur')), () => up(45),
  ]) {
    down(); assert.equal(captured, 1);
    button.onpointerdown({ button: 0, pointerId: 2 });
    button.onpointerup({ button: 0, pointerId: 2 });
    t.mock.timers.tick(120);
    assert.equal(button.classList.contains('is-charging'), true);
    cancel(); t.mock.timers.tick(600); up();
    assert.equal(button.classList.contains('is-charging'), false);
    assert.equal(button.classList.contains('is-overcharged-ready'), false);
  }
  assert.deepEqual(casts, []);
  down(); up();
  assert.deepEqual(casts, [false]);
});

test('后台音量独立于静音偏好，系统挂起后重新解锁，冷解码只起播一次', async t => {
  const doc = new EventTarget();
  let starts = 0, resumes = 0, allowResume = false, finishDecode;
  const ctx = Object.assign(new EventTarget(), {
    state: 'running', currentTime: 0, destination: {}, sampleRate: 8000,
    async resume() { resumes++; if (allowResume) this.state = 'running'; },
    createBuffer: (_channels, n) => ({ getChannelData: () => new Float32Array(n) }),
    createGain: () => ({ gain: {}, connect() {}, disconnect() {} }),
    createBufferSource: () => ({ start() { starts++; }, stop() {}, connect() {}, disconnect() {} }),
    decodeAudioData: () => new Promise(resolve => { finishDecode = resolve; }),
  });
  const audio = createAudioSystem({ doc, createContext: () => ctx, fetchImpl: async () => ({
    ok: true, json: async () => ({}), arrayBuffer: async () => new ArrayBuffer(1),
  }) });
  t.after(audio.dispose);
  assert.ok(await audio.unlock());
  audio.setMuted(false); audio.setVolume(.4);
  const pending = audio.playSfx('sfx-hit-light');
  await settle();
  ctx.currentTime += .1;
  const another = audio.playSfx('sfx-hit-light');
  finishDecode({}); await Promise.all([pending, another]);
  assert.equal(starts, 1);
  ctx.currentTime += .1;
  await audio.playSfx('sfx-hit-light');
  assert.equal(starts, 2);
  doc.hidden = true; doc.dispatchEvent(new Event('visibilitychange'));
  assert.equal(audio.getDebugState().masterGain, 0);
  assert.equal(audio.isMuted(), false);
  await audio.playShieldBreakSfx();
  assert.equal(starts, 2);
  doc.hidden = false; doc.dispatchEvent(new Event('visibilitychange'));
  assert.equal(audio.getDebugState().masterGain, .4);
  ctx.state = 'suspended';
  assert.equal(await audio.unlock(), false);
  allowResume = true;
  doc.dispatchEvent(new Event('pointerdown')); await settle();
  assert.equal(resumes, 2);
  audio.setVolume(0); await audio.playShieldBreakSfx();
  audio.setMuted(true); audio.setVolume(.4);
  await audio.playShieldBreakSfx(); assert.equal(starts, 2);
  audio.setMuted(false);
  const breakSound = audio.playShieldBreakSfx();
  await settle(); finishDecode({}); await breakSound;
  assert.equal(starts, 3);
});

test('无头声学可承受 localStorage 禁用并持续解析目标声轨', async t => {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true, get() { throw new DOMException('Storage disabled', 'SecurityError'); },
  });
  t.after(() => {
    if (original) Object.defineProperty(globalThis, 'localStorage', original);
    else delete globalThis.localStorage;
  });
  const audio = createAudioSystem({ fetchImpl: async () => { throw Error('offline'); } });
  t.after(audio.dispose);
  audio.init();
  assert.equal(await audio.unlock(), false);
  const snap = { location: 'world', world, time: 5, combat: { enemies: [] } };
  audio.syncState({ location: 'camp' });
  assert.equal(audio.getDebugState().bgm, 'bgm-hub');
  assert.equal(audio.getDebugState().ambience, null);
  audio.syncState({ ...snap, world: { ...world, place: '秋枫林带' } });
  assert.equal(audio.getDebugState().bgm, 'bgm-explore');
  assert.equal(audio.getDebugState().ambience, 'amb-autumn');
  audio.syncState({ ...snap, combat: { enemies: [{ hp: 3, windup: 6 }] } });
  assert.equal(audio.getDebugState().bgm, 'bgm-combat');
  audio.syncState({ ...snap, world: { ...world, z: -4 }, combat: { enemies: [{ hp: 20, boss: true }] } });
  assert.equal(audio.getDebugState().bgm, 'bgm-boss');
  assert.equal(audio.getDebugState().ambience, 'amb-underground');
  assert.doesNotThrow(() => audio.setMuted(true));
  assert.equal(audio.isMuted(), true);
  assert.doesNotThrow(() => audio.setVolume(.22));
  assert.equal(audio.getVolume(), .22);
  audio.playUiTone('stele');
  await audio.playSfx('sfx-sword-1');
});

test('WebAudio 首次解锁、双格式回退、淡变、增量去重及静音', async t => {
  const loads = [], ramps = [], starts = [], stops = [], gains = [];
  const ctx = {
    currentTime: 3, sampleRate: 32000, destination: {}, state: 'suspended',
    async resume() { this.state = 'running'; },
    async close() { this.state = 'closed'; },
    createGain() {
      const gain = { gain: { value: 0, linearRampToValueAtTime: (...args) => ramps.push(args) }, connect() {}, disconnect() {} };
      gains.push(gain);
      return gain;
    },
    createBufferSource() {
      return { connect() {}, disconnect() {}, start() { starts.push(this.buffer); },
        stop(when) { stops.push(when); this.onended?.(); } };
    },
    createBuffer(_channels, length) { return { length, getChannelData: () => new Float32Array(length) }; },
    async decodeAudioData(path) {
      if (path.endsWith('.ogg')) throw Error('Vorbis unavailable');
      return path;
    },
  };
  const manifest = JSON.parse(read('public/assets/audio/audio-manifest.json'));
  const audio = createAudioSystem({
    createContext: () => ctx, terrainAtFn: () => ({ biome: 'mycelia' }), seedNumberFn: seedNumber,
    fetchImpl: async path => {
      loads.push(path);
      return { ok: true, json: async () => manifest, arrayBuffer: async () => path };
    },
  });
  t.after(audio.dispose);
  audio.init();
  audio.syncState({ location: 'camp' });
  await settle();
  assert.deepEqual(loads, ['/assets/audio/audio-manifest.json']);
  assert.equal(gains.length, 0);
  assert.equal(await audio.unlock(), true);
  await settle();
  assert.deepEqual(loads.slice(1), ['/assets/audio/bgm-hub.ogg', '/assets/audio/bgm-hub.webm']);
  assert.ok(ramps.some(([gain, at]) => gain > 0 && at === 3.85));
  const snapshot = { location: 'world', time: 4, world, combat: { player: { cooldowns: {} }, enemies: [], props: [] },
    profile: { relics: { owned: [{ id: 'initial' }] } } };
  audio.syncState(snapshot);
  audio.syncEvents(snapshot);
  await settle();
  assert.equal(audio.getDebugState().playingBgm, 'bgm-explore');
  assert.equal(audio.getDebugState().playingAmbience, 'amb-mycelia');
  assert.ok(stops.includes(3.85));
  const active = {
    ...snapshot, time: 4.1, profile: { relics: { owned: [{ id: 'initial' }, { id: 'new' }] } },
    combat: {
      swordEffect: { id: 'slash-1', combo: 2 }, player: { cooldowns: { 1: 6 } },
      skills: [{ slot: '1', element: 'ice' }], enemies: [{ id: 'boss', staggerUntil: 6 }],
      props: [{ id: 'stele', kind: 'trial-stele', highlightHint: true }, { id: 'chest', chestState: 'claimed' }],
    },
  };
  audio.syncEvents(active);
  await settle();
  for (const sound of ['sword-2', 'spell-frost', 'stagger-break', 'stele-chime', 'pickup-relic', 'ui-confirm']) {
    assert.ok(starts.includes('/assets/audio/sfx/sfx-' + sound + '.webm'));
  }
  const played = starts.length;
  ctx.currentTime++;
  audio.syncEvents(structuredClone(active));
  await settle();
  assert.equal(starts.length, played);
  await audio.playSfx('sfx-sword-3');
  await audio.playSfx('sfx-sword-3');
  assert.equal(starts.length, played + 1);
  audio.setMuted(true);
  assert.equal(gains[0].gain.value, 0);
  audio.setVolume(.31);
  audio.playUiTone('tab');
  assert.equal(starts.length, played + 1);
  audio.setMuted(false);
  assert.equal(gains[0].gain.value, .31);
  audio.playUiTone('tab');
  assert.equal(starts.length, played + 2);

  // 单独更新时间戳也能触发元素音，并叠加一次过载谐波。
  await settle();
  const castsStart = starts.length;
  const overchargeLength = Math.ceil(ctx.sampleRate * .11);
  const castFrame = {
    ...active, time: 4.5,
    combat: { ...active.combat, player: { cooldowns: { 1: 6 }, lastCast: { slot: 'q', time: 4.5, element: 'fire', overcharged: true } } },
  };
  audio.syncEvents(castFrame);
  await settle();
  assert.equal(starts.at(-2).length, overchargeLength);
  assert.equal(starts.at(-1), '/assets/audio/sfx/sfx-spell-fire.webm');
  assert.equal(starts.length, castsStart + 2);
  ctx.currentTime++;
  audio.syncEvents(structuredClone(castFrame));
  await settle();
  assert.equal(starts.length, castsStart + 2);

  // 世界冷却优先取较大值，且与近期施法共享同一个秘典冷却键。
  const borrowedFrame = {
    ...castFrame, time: 5, world: { ...world, cooldowns: { 'borrowed:trial-wind': 9 } },
    combat: { ...castFrame.combat, events: [{ id: 'overcharged-wind', type: 'overcharge-cast', slot: 'borrowed', time: 5 }],
      player: { cooldowns: { 1: 6, 'borrowed:trial-wind': 7 }, borrowed: { skillId: 'trial-wind', skill: {} },
        lastCast: { slot: 'borrowed', skillId: 'trial-wind', time: 5, element: 'wind' } } },
  };
  audio.syncEvents(borrowedFrame);
  await settle();
  assert.equal(starts.at(-2).length, overchargeLength);
  assert.equal(starts.at(-1), '/assets/audio/sfx/sfx-spell-wind.webm');
  assert.equal(starts.length, castsStart + 4);
  ctx.currentTime++;
  const cooldowns = { 'borrowed:trial-wind': 8 };
  audio.syncEvents({ ...borrowedFrame, world: { ...world, cooldowns } });
  await settle();
  assert.equal(starts.length, castsStart + 4);
  const cooldownFrame = {
    ...borrowedFrame, time: 5.5, world: { ...world, cooldowns: { ...cooldowns, e: 10 } },
    combat: { ...borrowedFrame.combat, skills: [{ slot: 'e', element: 'space' }] },
  };
  audio.syncEvents(cooldownFrame);
  await settle();
  assert.equal(starts.at(-1), '/assets/audio/sfx/sfx-spell-space.webm');
  assert.equal(starts.length, castsStart + 5);
});

test('小地图精确配色、古道采样与非地面隐藏，原画布独立', () => {
  const { doc, pixels } = page();
  const samples = [];
  const map = doc.getElementById('minimap');
  const overlay = createMinimapOverlay({
    doc, seedNumberFn: seedNumber,
    terrainAtFn(seed, x, y, options) {
      samples.push([seed, x, y, options]);
      return x < world.x ? { biome: 'mycelia', path: y < world.y } : { biome: 'amethyst' };
    },
  });
  const layer = doc.getElementById('minimapTerrain');
  assert.deepEqual(layer.parentElement.children, [map, layer]);
  assert.equal(layer.getAttribute('aria-hidden'), 'true');
  assert.equal(overlay.renderTerrain({ location: 'world', world }), true);
  assert.equal(layer.hidden, false);
  assert.deepEqual(samples[0].slice(0, 3), [seedNumber(world.seed), 20 - 92 / 3.8, 25 - 92 / 3.8]);
  assert.deepEqual(pixels[0], ['#deddcc', 0, 0, 93, 3]);
  assert.deepEqual(pixels.at(-1), ['#9678b6', 93, 183, 91, 1]);
  assert.equal(pixels.reduce((area, [,,, width, height]) => area + width * height, 0), 184 ** 2);
  assert.ok(pixels.some(([color]) => color === '#5da59f'));
  const count = pixels.length;
  assert.equal(overlay.renderTerrain({ world }), true);
  for (const snapshot of [
    { world: { ...world, version: 'greywood-layers-3' } },
    { world: { ...world, z: -4 } },
    { world, space: { arenaBounds: [-1, -1, 1, 1] } },
    { world, mission: { id: 'T1' } },
  ]) {
    assert.equal(overlay.renderTerrain(snapshot), false);
    assert.equal(layer.hidden, true);
  }
  assert.equal(pixels.length, count);
  const samplesAt = [[-500, 500], [500, -500], [500, 500], [-500, -500]];
  for (const [x, y] of samplesAt) {
    const info = terrainAt(seedNumber(world.seed), x, y, { version: world.version });
    assert.match(sampleMinimapBiomeColor(info).color, /^#[0-9a-f]{6}$/);
  }
  assert.deepEqual(['ashwood', 'autumn', 'mycelia', 'amethyst'].map(biome => sampleMinimapBiomeColor({ biome })), [
    { name: '灰林疏影', color: '#88a07a' }, { name: '秋枫林带', color: '#c99c6d' },
    { name: '荧光菌沼', color: '#5da59f' }, { name: '紫晶矿脉', color: '#9678b6' },
  ]);
  const draws = [];
  layer.context.drawImage = (...args) => draws.push(args.slice(1));
  const before = samples.length;
  overlay.renderTerrain({ world: { ...world, x: world.x + 3 / 3.8 } });
  assert.deepEqual(draws, [[-3, -0]]);
  assert.equal(samples.length - before, 62);
  assert.equal(pixels.slice(count).reduce((area, [,,, w, h]) => area + w*h, 0), 3 * 184);
  overlay.renderTerrain({ world: { ...world, seed: '新种子' } });
  assert.equal(samples.length - before, 62 + 62**2);
  overlay.dispose();
  assert.equal(map.parentElement.className, 'map-panel');
});

test('T1–T5 指引、石碑脉冲、借用时限和按先修开放刻录', async () => {
  const { doc } = page();
  const adopted = [], tones = [];
  const guide = createTrialGuide({ doc, onAdoptManual: id => adopted.push(id), onTone: kind => tones.push(kind) });
  const bar = doc.getElementById('trialGuideBar'), banner = doc.getElementById('steleBorrowBanner');
  const toggle = doc.getElementById('trialGuideToggle');
  assert.ok(toggle, '必须挂载顶部指引折叠按钮 #trialGuideToggle');
  assert.equal(toggle.getAttribute('aria-expanded'), 'true');
  const titles = ['破障与初试施法', '高低差与感风推进', '折跃、把控过载与棱镜折射', '植物压板与暗影穿障', '三层双系共鸣毕业考'];
  const details = ['迅雷贯甲束', '借用风法', '安全前庭', '过桥靠近大厅终端按 F 点亮', 'B1、1F、2F'];
  const labels = ['地下终端 [F]', '叶轮升台', '③ 折射开门点终端', '铁栅门前直线穿障', '2.5s 异系衔接'];
  const expectedThumbs = {
    T1: ['/assets/guide/t1-lightning-rod.png', '/assets/guide/t1-beacon.png'],
    T2: ['/assets/guide/t2-turbine.png', '/assets/guide/t2-shieldbearer.png'],
    T3: ['/assets/guide/t3-stele.png', '/assets/guide/t2-shieldbearer.png', '/assets/guide/t3-prism.png'],
    T4: ['/assets/guide/t4-plant-pad.png', '/assets/guide/t4-shadow-core.png'],
    T5: ['/assets/guide/t5-stele.png', '/assets/guide/t5-beacon.png'],
  };
  for (const [i, title] of titles.entries()) {
    const id = 'T' + (i + 1);
    guide.sync({ location: 'world', mission: { id } });
    assert.equal(bar.hidden, false);
    assert.equal(bar.querySelector('h2').textContent, id + ' · ' + title);
    assert.ok(bar.querySelector('p').textContent.includes(details[i]));
    assert.ok(bar.querySelector('svg').textContent.includes(labels[i]));
    assert.ok(bar.querySelector('svg').querySelector('path').getAttribute('d'));
    const card = bar.querySelector('.v4-guide-card');
    const media = card.querySelector('.v4-guide-media');
    const chips = media.querySelectorAll('.v4-guide-chip');
    assert.equal(chips.length, expectedThumbs[id].length);
    assert.deepEqual(chips.map(chip => chip.querySelector('img').src), expectedThumbs[id]);
    if (id === 'T4') {
      assert.deepEqual(chips.map(chip => chip.dataset.emphasis), ['plant', 'shadow']);
      assert.match(chips[0].textContent, /古木重力压板.*植物图腾开闸/);
      assert.match(chips[1].textContent, /紫晶暗影核心.*封锁铁栅门正前方/);
    }
    const firstChip = chips[0];
    const image = firstChip.querySelector('img');
    const badge = firstChip.querySelector('.v4-guide-chip-icon');
    assert.equal(firstChip.classList.contains('is-fallback'), true);
    image.onload();
    assert.equal(image.hidden, false);
    assert.equal(badge.hidden, true);
    assert.equal(firstChip.classList.contains('has-image'), true);
    assert.equal(firstChip.classList.contains('is-fallback'), false);
    image.onerror();
    assert.equal(image.hidden, true);
    assert.equal(badge.hidden, false);
    assert.equal(firstChip.classList.contains('has-image'), false);
    assert.equal(firstChip.classList.contains('is-fallback'), true);
    assert.equal(card.querySelector('svg'), bar.querySelector('svg'));
  }
  const snapshot = { location: 'world', time: 12, mission: { id: 'T5' },
    combat: { props: [{ kind: 'trial-stele', highlightHint: true }], player: {} } };
  guide.sync(snapshot);
  assert.equal(banner.hidden, false);
  assert.equal(banner.classList.contains('is-pulsing'), true);
  assert.equal(banner.textContent, '石碑已亮起。靠近按 F 借用制式秘典，离场后归还。');
  snapshot.combat.props[0].highlightHint = false;
  guide.sync(snapshot);
  assert.equal(banner.hidden, true);
  snapshot.combat.player.borrowed = { until: 16.2, slot: 'borrowed', slotHint: 'e', skill: { name: '空间折跃步' } };
  const borrowedBtn = doc.getElementById('borrowedSkillButton');
  guide.sync(snapshot);
  assert.equal(banner.textContent, '临时秘典：按 V 施放「空间折跃步」· 剩余 5 秒');
  assert.equal(borrowedBtn.hidden, false);
  assert.equal(borrowedBtn.textContent, 'V · [秘典] 空间折跃步');
  assert.deepEqual(tones, ['stele']);
  Object.assign(snapshot.combat.player.borrowed, { total: 1, position: 1 });
  guide.sync(snapshot);
  assert.equal(banner.textContent, '临时秘典：按 V 施放「空间折跃步」· 剩余 5 秒');
  assert.equal(borrowedBtn.textContent, 'V · [秘典] 空间折跃步');
  Object.assign(snapshot.combat.player.borrowed, { total: 3, position: 2 });
  guide.sync(snapshot);
  assert.match(banner.textContent, /剩余 5 秒（2\/3 · 石碑处按 F 切换）$/);
  assert.equal(borrowedBtn.textContent, 'V · [秘典] 空间折跃步（2/3 · 石碑处按 F 切换）');
  guide.sync({ ...snapshot, time: 16.2 });
  assert.equal(banner.hidden, true);
  assert.equal(borrowedBtn.hidden, true);
  toggle.onclick();
  assert.equal(bar.classList.contains('is-collapsed'), true);
  assert.equal(banner.classList.contains('is-collapsed'), true);
  assert.equal(toggle.getAttribute('aria-expanded'), 'false');
  assert.match(toggle.textContent, /展开/);
  guide.sync({ location: 'world', time: 18, mission: { id: 'T1' }, combat: { player: {} } });
  assert.equal(doc.getElementById('trialGuideToggle'), toggle);
  assert.equal(bar.classList.contains('is-collapsed'), true);
  toggle.onclick();
  assert.equal(bar.classList.contains('is-collapsed'), false);
  assert.equal(banner.classList.contains('is-collapsed'), false);
  assert.equal(toggle.getAttribute('aria-expanded'), 'true');
  assert.match(toggle.textContent, /收起/);
  const manuals = [
    { id: 'first', trial: 'T1', minTier: 1, name: '第一秘典' },
    { id: 'second', trial: 'T2', minTier: 1, name: '第二秘典' },
    { id: 'fifth', trial: 'T5', minTier: 3, name: '第五秘典' },
  ];
  const card = doc.getElementById('trialManualsPanel');
  guide.sync({ location: 'camp', profile: { tier: 3 }, trialManuals: manuals });
  assert.equal(card.querySelectorAll('button').length, 1);
  guide.sync({ location: 'camp', profile: { tier: 3, trials: { T1: { cleared: true } } }, trialManuals: manuals, library: [manuals[0]] });
  const [owned, unowned] = card.querySelectorAll('button');
  assert.equal(owned.disabled, true);
  assert.equal(owned.textContent, '✓ 已刻录');
  await owned.onclick();
  await unowned.onclick();
  assert.deepEqual(adopted, ['second']);
});

test('U-2 负面状态徽标按剩余时间更新，并同步状态行和战斗坞高度', t => {
  const { doc, hud, playArea } = page();
  const status = new Element('div', hud, 'combatStatusHud');
  const relic = new Element('div', hud, 'relicCombatHint');
  const dockProperties = new Map();
  playArea.style.setProperty = (key, value) => dockProperties.set(key, value);
  playArea.style.removeProperty = key => dockProperties.delete(key);
  const layout = createHudLayout({ doc });
  const row = doc.getElementById('v4CombatStatusRow');
  const debuffs = doc.getElementById('v4DebuffHud');
  t.after(() => {
    layout.dispose();
    assert.equal(doc.getElementById('v4DebuffHud'), null);
    assert.equal(debuffs.parentElement, null);
    assert.equal(status.parentElement, hud);
  });
  assert.deepEqual(row.children, [status, debuffs, relic]);
  assert.equal(debuffs.getAttribute('role'), 'status');
  assert.equal(debuffs.getAttribute('aria-label'), '环境与敌方负面状态');
  assert.equal(debuffs.hidden, true);
  const dock = doc.getElementById('v4CombatDock');
  dock.getBoundingClientRect = () => ({ height: row.hidden ? 80 : 100 });
  const snapshot = { location: 'world', time: 20, combat: { player: { debuffs: [
    { key: 'burn', label: '灼烧', element: 'fire', remaining: 3.2, until: 19, effect: '持续火系伤害' },
    { key: 'freeze', label: '冰缚', element: 'ice', until: 32.3 },
    { key: 'mark', element: 'shadow' },
    { key: 'expired', remaining: 0, until: 42 },
  ] } } };
  layout.sync(snapshot);
  assert.equal(row.hidden, false);
  assert.equal(dockProperties.get('--v4-dock-h'), '100px');
  assert.deepEqual(debuffs.children.map(badge => badge.textContent), ['灼烧 3.2s', '冰缚 12s', 'mark']);
  const badge = debuffs.firstChild;
  assert.deepEqual(badge.dataset, { key: 'burn', element: 'fire' });
  assert.equal(badge.title, '持续火系伤害');
  assert.equal(debuffs.children[1].title, '冰缚');
  layout.sync(snapshot);
  assert.equal(debuffs.firstChild, badge);
  snapshot.combat.player.debuffs = { invalid: true };
  layout.sync(snapshot);
  assert.equal(debuffs.hidden, true);
  assert.equal(row.hidden, true);
  assert.equal(dockProperties.get('--v4-dock-h'), '80px');
  snapshot.combat.player.debuffs = [{ key: 'mark', element: 'shadow' }];
  layout.sync(snapshot);
  layout.sync({ ...snapshot, location: 'camp' });
  assert.equal(debuffs.hidden, true);
  assert.equal(debuffs.children.length, 0);
  assert.equal(row.hidden, true);
  assert.equal(dockProperties.has('--v4-dock-h'), false);
});

test('U-2 深渊总览展示实时加成、增幅、异变和进化，卸载恢复旧案', async () => {
  const dom = page();
  const { doc } = dom;
  const get = id => doc.getElementById(id);
  const raid = get('raidBlueprintBox');
  const raidSection = raid.parentElement;
  const description = new Element('p', raidSection, '', 'hub-desc');
  description.textContent = '三遗迹旧案说明';
  const scene = mockScene(dom, []);
  const client = mountV4Client({ doc, scene,
    audio: createAudioSystem({ fetchImpl: async () => ({ ok: false }) }),
    getState: () => ({ location: 'camp' }),
  });
  try {
    assert.equal(raid.hidden, true);
    assert.equal(raid.parentElement, raidSection);
    assert.equal(description.textContent, '随机区域行动 · 七层深潜挑战，出口裂隙门通往不同战场与整备点；首次通关 7/7 房可晋升 Tier 4（世界共创者）。');
    const toggle = get('abyssBuffToggle');
    const overlay = get('abyssBuffOverlay');
    assert.equal(toggle.parentElement, get('v4QuickBar'));
    assert.equal(toggle.hidden, true);
    assert.equal(overlay.hidden, true);
    const mission = { abyss: true, floor: 4,
      chosenBoonCards: [{ id: 'custom', name: '自定义增幅', category: '施法运转', description: '强化秘阵' }],
      activeMutationCards: [{ id: 'mut-mana-surge', name: '地脉异动' }],
      abyssEvolution: { adaptiveResistances: { fire: '30%' }, dominantElement: 'fire',
        counterTactics: ['侧翼包抄', '回撤'], breakHint: '以玄冰破防' },
    };
    const snapshot = { location: 'world', time: 20, world, mission,
      combat: { player: {
        bonuses: { maxHpBonus: 25, maxManaBonus: 24, shieldCapBonus: 12, moveSpeedScale: 1.1, cooldownScale: 0.85,
          areaScale: 1.22, manaRegenScale: 1.4, swordWaveLevel: 2, swordFinisherLevel: 1, elementDamageMult: { fire: 1.25 } },
        forgedSwordUntil: 25, altarBoon: { element: 'ice', until: 23 }, enchant: { element: 'shadow', until: 24 },
      } },
      profile: { relics: { equipped: ['moss-heart'] } },
      relicCatalog: { items: [{ id: 'moss-heart', name: '古木心芽' }] },
    };
    scene.update(snapshot);
    assert.equal(toggle.hidden, false);
    assert.equal(toggle.textContent, 'Buff 总览 (2)');
    assert.equal(toggle.getAttribute('aria-controls'), overlay.id);
    toggle.onclick();
    assert.equal(overlay.hidden, false);
    assert.equal(toggle.getAttribute('aria-expanded'), 'true');
    const [bonuses, boons, mutations, evolution] = overlay.querySelectorAll('.v4-abyss-buff-group');
    assert.deepEqual(bonuses.querySelectorAll('li').map(item => item.textContent), [
      '生命上限 +25', '魔力上限 +24', '护盾上限 +12', '移动速度 ×1.1', '法术冷却 ×0.85',
      '法术范围 ×1.22', '魔力回复速度 ×1.4', '剑气 2 级', '终结式 1 级', '炽焰伤害 ×1.25',
      '淬剑', '元素祭坛 · 玄冰', '剑魔附魔 · 暗影', '圣物 · 古木心芽',
    ]);
    assert.match(boons.textContent, /自定义增幅施法运转强化秘阵/);
    assert.match(mutations.textContent, /地脉异动.*魔力回复速度提高 25%/);
    assert.match(evolution.textContent, /适应抗性 炽焰 30%.*主导源系 炽焰.*战术反制 侧翼包抄 · 回撤.*相克破防 以玄冰破防/);
    scene.update(snapshot);
    assert.equal(overlay.querySelector('.v4-abyss-buff-group'), bonuses);
    overlay.querySelector('button').onclick();
    assert.equal(overlay.hidden, true);
    assert.equal(toggle.getAttribute('aria-expanded'), 'false');
    assert.equal(toggle.focused, true);

    const oldSnapshot = { ...snapshot, time: 25, combat: {},
      mission: { abyss: true, floor: 2, chosenBoons: ['boon-fire-core'], activeMutations: ['mut-dense-mist'] } };
    scene.update(oldSnapshot);
    toggle.onclick();
    assert.match(overlay.textContent, /余烬灼核.*火系伤害提高 25%.*蚀骨紫瘴.*每一层都会出现蚀雾/);
    assert.match(overlay.textContent, /第 3 层起激活敌方自适应进化/);
    scene.update({ ...oldSnapshot, combat: { abyssEvolution: ['换位', '封锁走廊'] } });
    assert.match(overlay.textContent, /换位 · 封锁走廊/);
    scene.update({ ...oldSnapshot, evolution: { abyssEvolution: '护甲加厚' } });
    assert.match(overlay.textContent, /护甲加厚/);
    scene.update({ ...oldSnapshot, mission: { abyss: true, floor: 3 } });
    assert.match(overlay.textContent, /暂无明显自适应倾向/);
    scene.update({ ...oldSnapshot, mission: {
      abyss: true, floor: 2,
      abyssEvolution: {
        enabled: true, floor: 2, tier: 0,
        stats: { byElement: { fire: 120 }, totalDamage: 120 },
        profile: { dominantElement: null, organs: ['organ-crystal-spines'], briefing: '', counterHint: '' },
      },
    } });
    assert.match(overlay.textContent, /第 3 层起激活敌方自适应进化/);
    assert.doesNotMatch(overlay.textContent, /\b(enabled|floor|tier|stats|organs|byElement)\b/);
    scene.update({ ...oldSnapshot, mission: {
      abyss: true, floor: 3,
      abyssEvolution: {
        enabled: true, floor: 3, tier: 1,
        stats: { byElement: { fire: 240 }, totalDamage: 240 },
        profile: {
          dominantElement: 'fire', counterElement: 'ice', resistances: { fire: 0.45 },
          organs: ['organ-crystal-spines'],
          briefing: '第 3 层 · 火系抗性 45%。',
          counterHint: '用冰系命中或触发异系共鸣，可击破抗性并使敌人失衡 3 秒。',
        },
      },
    } });
    assert.match(overlay.textContent, /第 3 层 · 火系抗性 45%。 用冰系命中或触发异系共鸣，可击破抗性并使敌人失衡 3 秒。/);
    assert.doesNotMatch(overlay.textContent, /\b(enabled|floor|tier|stats|organs|byElement|briefing|counterHint)\b/);
    scene.update({ ...snapshot, mission: { id: 'T3' } });
    assert.equal(toggle.hidden, true);
    assert.equal(overlay.hidden, true);
    scene.update(snapshot);
    assert.equal(overlay.hidden, true);
    toggle.onclick();
    scene.update({ ...snapshot, location: 'camp' });
    assert.equal(toggle.hidden, true);
    assert.equal(overlay.hidden, true);
    assert.equal(toggle.getAttribute('aria-expanded'), 'false');
    await settle();
  } finally {
    client.dispose();
  }
  assert.equal(get('abyssBuffToggle'), null);
  assert.equal(get('abyssBuffOverlay'), null);
  assert.equal(get('raidBlueprintBox'), raid);
  assert.equal(raid.hidden, false);
  assert.equal(description.textContent, '三遗迹旧案说明');
});

test('石碑按独立 [V] 键直接借用和轮换全部本关秘典，单本沿用原提示', () => {
  const stele = { kind: 'trial-stele', id: 'T2-stele', manualIds: ['manual-t2-wind-gale', 'manual-t2-ice-lance'] };
  const singleStele = { kind: 'trial-stele', id: 'T2-single', manualIds: ['manual-t2-ice-lance'] };
  const mission = { kind: 'trial', id: 'T2' };
  const runtime = { mission, player: { tier: 1 }, time: 12 };
  assert.equal(steleInteraction({ mission: { kind: 'raid' } }, stele), null);
  assert.equal(steleInteraction(runtime, { kind: 'wind-turbine' }), null);
  assert.equal(steleInteraction({ mission }, stele), '借用/切换制式秘典（共 2 本 · 按 F 轮换）');
  assert.equal(steleInteraction({ mission, player: { tier: 0 } }, stele), '借用/切换制式秘典（共 2 本 · 按 F 轮换）');
  assert.equal(steleInteraction(runtime, singleStele), '借用制式秘典');
  assert.equal(borrowTrialManual(runtime, singleStele), '已借用「凝霜双矢」，按 V 施放，有效 180 秒。');
  assert.equal(steleInteraction(runtime, stele), '借用/切换制式秘典（共 2 本 · 按 F 轮换）');
  assert.match(borrowTrialManual(runtime, stele), /朔风推澜矢.*180 秒（1\/2 · 石碑处按 F 切换）。$/);
  assert.match(borrowTrialManual(runtime, stele), /凝霜双矢.*180 秒（2\/2 · 石碑处按 F 切换）。$/);
  assert.equal(runtime.player.borrowed.position, 2);
  assert.equal(runtime.player.borrowed.total, 2);
  assert.match(borrowTrialManual(runtime, stele), /朔风推澜矢.*180 秒（1\/2 · 石碑处按 F 切换）。$/);
});

function mockScene({ canvas, playArea }, calls) {
  return {
    canvas, activeView: 'world', softwareRenderer: false, contextLost: false, subViews: new Map(),
    setViewHost(host, id) { calls.push(['host', id]); this.activeView = id; host.appendChild(canvas); },
    restoreWorldHost() { calls.push(['restore']); this.activeView = 'world'; playArea.insertBefore(canvas, playArea.firstChild); },
    registerSubView(id, fn) { calls.push(['view', id]); this.subViews.set(id, fn); },
    setSkyPhase(mode) { calls.push(['sky', mode]); },
    update() { calls.push(['update']); },
    render() { calls.push(['render']); },
  };
}

test('据点和工坊借用唯一画布，隐藏或失去上下文后还给世界', () => {
  const dom = page(), calls = [], scene = mockScene(dom, calls);
  const { doc, workshop, canvas, playArea } = dom;
  const hub = createHubDiorama({ doc, scene }), preview = createWorkshopPreview({ doc, scene });
  const camp = { location: 'camp', profile: { tier: 3, weapon: 'greatsword', companionKind: 'raven' } };
  hub.sync(camp);
  assert.equal(canvas.parentElement.id, 'hubDioramaViewport');
  assert.deepEqual(calls, [['view', 'hub-diorama'], ['host', 'hub-diorama']]);
  const register = scene.subViews.get('hub-diorama');
  let rendered = 0;
  register(120, null, { clear() {}, render(view, camera) {
    assert.ok(view.isScene && camera.isPerspectiveCamera); rendered++;
  } });
  assert.equal(rendered, 1);
  workshop.hidden = false;
  hub.sync(camp);
  const trialManuals = [{ element: 'space', manaCost: 26 }];
  preview.sync({ ...camp, trialManuals });
  assert.equal(canvas.parentElement.id, 'workshopPreviewViewport');
  assert.deepEqual(calls.slice(2), [['restore'], ['view', 'workshop-preview'], ['host', 'workshop-preview']]);
  scene.contextLost = true;
  preview.sync({ ...camp, trialManuals });
  assert.equal(canvas.parentElement, playArea);
  const fallback = doc.getElementById('workshopPreviewViewport').querySelector('.v4-viewport-fallback');
  assert.equal(fallback.hidden, false);
  assert.match(fallback.textContent, /空间\s+形态 护身与闪现\s+预估魔耗功率预算 52/);
  scene.contextLost = false;
  workshop.hidden = true;
  preview.sync({ location: 'world' });
  scene.softwareRenderer = true;
  hub.sync(camp);
  assert.ok(doc.getElementById('hubDioramaViewport').textContent.includes('Tier 3 · 灰林重剑 · 奥术星盘鸦'));
  assert.equal(calls.filter(([method]) => method === 'host').length, 2);
  hub.dispose();
  preview.dispose();
});

test('真实深渊快照与薄挂载联动首领、增幅、档案、伙伴和天色', async t => {
  const store = new WorldStore(':memory:');
  t.after(() => store.close());
  const game = new StreamingWorld(store, { startTier: 4 });
  const { trialManuals, epoch } = game.snapshot();
  assert.ok(trialManuals.length > 0);
  assert.deepEqual(Object.keys(trialManuals[0]), ['id', 'trial', 'element', 'minTier', 'slotHint', 'name', 'description', 'manaCost', 'cooldown']);
  const next = game.snapshot(epoch);
  assert.equal(next.trialManuals, null);
  assert.equal(mergeSnapshot({ epoch, trialManuals }, next).trialManuals, trialManuals);
  game.startMission('ABYSS', { seed: 'c2-2' });
  game.runtime.enemies.forEach(enemy => { enemy.hp = 0; });
  stepAbyssSpiral(game);
  const snapshot = game.snapshot();
  assert.equal(snapshot.mission.pendingBoonChoice.length, 3);
  assert.deepEqual(snapshot.mission.pendingBoonCards, abyssBoonCards(snapshot.mission.pendingBoonChoice));
  assert.deepEqual(abyssMutationCards(ABYSS_MUTATIONS.map(mutation => mutation.id)), ABYSS_MUTATIONS.map(({ id, name }) => ({ id, name })));
  const dom = page(), { doc, workshop, canvas, playArea } = dom, calls = [], posts = [];
  const scene = mockScene(dom, calls);
  const audio = createAudioSystem({ fetchImpl: async () => ({ ok: false }) });
  const events = [];
  let blocked = false, failChoice = true;
  const get = id => doc.getElementById(id);
  const client = mountV4Client({
    doc, scene, audio, isModalOpen: () => blocked,
    getState: () => ({ location: 'camp', profile: snapshot.profile, hub: { abyss: { locked: '需要先通过第五试炼层' } } }),
    showEvent: message => events.push(message),
    post: async (action, data) => {
      posts.push(['/api/' + action, data]);
      if (action === 'abyss-boon') {
        if (failChoice) throw Error('请重试');
        game.chooseAbyssBoon(data.boonId);
      }
    },
  });
  t.after(client.dispose);
  const archive = get('abyssHubSection');
  const enter = archive.querySelector('button');
  assert.equal(enter.disabled, true);
  assert.equal(enter.textContent, '需要先通过第五试炼层');
  scene.update({ ...snapshot, location: 'camp', hub: { abyss: {
    locked: null, bestFloor: 5, totalFloorsCleared: 7, runs: 2,
    bestBuild: { difficulty: 'standard', weapon: 'rapier', relics: [], boons: ['boon-wide-domain'] },
    history: [{ floor: 5, difficulty: 'standard' }, { floor: 2, difficulty: 'standard' }],
  } } });
  scene.render(1);
  assert.equal(canvas.parentElement.id, 'hubDioramaViewport');
  assert.match(archive.textContent, /最高突破 5 层.*累计出击 2 次.*累计通层 7 层.*最优流派构筑.*最近五局/);
  await enter.onclick();
  workshop.hidden = false;
  scene.render(2);
  assert.equal(canvas.parentElement.id, 'workshopPreviewViewport');
  workshop.hidden = true;
  const mission = { ...snapshot.mission, floor: 10, activeMutationCards: abyssMutationCards(['mut-mana-surge']) };
  scene.update({ ...snapshot, time: 10, mission, combat: {
    ...snapshot.combat, enemies: [{ boss: true, hp: 120.5, maxHp: 260, bossProfile: 'eclipse-overlord', phase: 2,
      ward: 'overcharge', staggerUntil: 12.9 }],
  } });
  assert.equal(canvas.parentElement, playArea);
  const boss = get('bossBarHud');
  assert.match(boss.textContent, /星蚀深渊统领二阶段 · 星蚀紫晶湮灭域121 \/ 260/);
  assert.match(boss.textContent, /过载或共鸣破甲.*×1\.35 \(2\.9s\)/);
  assert.equal(boss.classList.contains('is-staggered'), true);
  assert.match(get('abyssFloorTag').textContent, /深渊第 10 层紊乱地脉/);
  const overlay = get('abyssBoonOverlay'), toggle = get('abyssBoonToggle');
  assert.equal(overlay.hidden, false);
  const cards = overlay.querySelectorAll('button').filter(item => item.dataset.boonId);
  assert.deepEqual(cards.map(card => card.dataset.boonId), mission.pendingBoonChoice);
  assert.ok(cards.every((card, index) => card.textContent.includes(mission.pendingBoonCards[index].description)));
  blocked = true;
  scene.render(3);
  assert.equal(overlay.hidden, true);
  blocked = false;
  scene.render(4);
  overlay.querySelectorAll('button').at(-1).onclick();
  assert.equal(overlay.hidden, true);
  assert.equal(toggle.hidden, false);
  toggle.onclick();
  assert.equal(overlay.hidden, false);
  await cards[1].onclick();
  assert.deepEqual(events, ['请重试']);
  assert.equal(cards.every(card => !card.disabled), true);
  failChoice = false;
  await Promise.all([cards[1].onclick(), cards[1].onclick()]);
  assert.equal(overlay.hidden, true);
  const picked = game.snapshot().mission;
  assert.equal(picked.pendingBoonChoice, null);
  assert.deepEqual(picked.pendingBoonCards, []);
  assert.equal(picked.chosenBoons[0], cards[1].dataset.boonId);
  await get('companionSelectorSection').querySelectorAll('button').find(item => item.dataset.kind === 'raven').onclick();
  const moon = get('v4EnvBar').querySelectorAll('button').find(item => item.dataset.skyPhase === 'moon');
  moon.onclick();
  assert.equal(moon.getAttribute('aria-pressed'), 'true');
  assert.ok(calls.some(([method, mode]) => method === 'sky' && mode === 'moon'));
  assert.deepEqual(posts, [
    ['/api/enter', { id: 'ABYSS' }],
    ['/api/abyss-boon', { boonId: cards[1].dataset.boonId }],
    ['/api/abyss-boon', { boonId: cards[1].dataset.boonId }],
    ['/api/companion-kind', { kind: 'raven' }],
  ]);
  for (let start = 0; start < ABYSS_BOONS.length; start += 3) {
    const group = ABYSS_BOONS.slice(start, start + 3);
    scene.update({ ...snapshot, mission: { ...mission, floor: 20 + start, pendingBoonCards: undefined,
      pendingBoonChoice: group.map(boon => boon.id) } });
    const fallback = overlay.querySelectorAll('button').filter(item => item.dataset.boonId);
    assert.deepEqual(fallback.map(button => button.textContent),
      group.map(boon => boon.category + boon.name + boon.description));
  }
  assert.equal(boss.hidden, true);
  // 选完增幅后，借用快捷键才交还给战斗。使用已选择的任务快照。
  scene.update({ ...snapshot, mission: picked, location: 'world', time: 11, combat: { ...snapshot.combat,
    player: { ...snapshot.combat.player, borrowed: { slot: 'borrowed', slotHint: 'q', skill: { name: '迅雷贯甲束' }, until: 90 } } } });
  const keydown = dom.listeners.get('keydown'), keyup = dom.listeners.get('keyup');
  keydown({ code: 'KeyV', preventDefault() {} });
  keyup({ code: 'KeyV' });
  assert.deepEqual(posts.at(-1), ['/api/cast', {
    slot: 'borrowed',
    target: { x: snapshot.world.x + (snapshot.world.aimX || 1) * 4, y: snapshot.world.y + (snapshot.world.aimY || 0) * 4, z: snapshot.world.z ?? 0, surfaceId: snapshot.world.surfaceId },
    overcharged: false,
  }]);
});

test('世界画布复归在真实 DOM 顺序和 appendChild mock 中都成立', () => {
  const source = read('public/scene.mjs').toString();
  const start = source.indexOf('  restoreWorldHost(){'), end = source.indexOf('  registerSubView(', start);
  const restore = new Function('return ({' + source.slice(start, end) + '}).restoreWorldHost')();
  const { playArea, canvas, hud } = page();
  const subHost = new Element('div');
  subHost.appendChild(canvas);
  const scene = { renderer: { domElement: canvas }, homeHost: playArea, activeView: 'workshop-preview', resize: () => 1 };
  assert.equal(restore.call(scene), 1);
  assert.equal(scene.activeView, 'world');
  assert.deepEqual(playArea.children, [canvas, hud]);
  const simpleHost = { children: [], appendChild(node) { this.children.push(node); node.parentElement = this; } };
  restore.call({ ...scene, homeHost: simpleHost });
  assert.deepEqual(simpleHost.children, [canvas]);
});

test('方案 C 战斗 HUD 重组、技能卡名展示、抽屉折叠、Tab 极简视野及 dispose 完整归位', async t => {
  const storage = new Map();
  const originalStorage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      getItem: k => (storage.has(k) ? storage.get(k) : null),
      setItem: (k, v) => storage.set(k, String(v)),
    },
  });
  t.after(() => {
    if (originalStorage) Object.defineProperty(globalThis, 'localStorage', originalStorage);
    else delete globalThis.localStorage;
  });

  const dom = page();
  const { doc, hud } = dom;
  const body = hud.parentElement.parentElement;
  const get = id => doc.getElementById(id);
  const event = new Element('div', dom.playArea, 'event', 'event');
  const areaProperties = new Map(), rootProperties = new Map();
  dom.playArea.style = { setProperty: areaProperties.set.bind(areaProperties), removeProperty: areaProperties.delete.bind(areaProperties) };
  doc.documentElement = { style: { setProperty: rootProperties.set.bind(rootProperties), removeProperty: rootProperties.delete.bind(rootProperties) } };
  const resizeObservers = new Map();
  const originalObserver = Object.getOwnPropertyDescriptor(globalThis, 'ResizeObserver');
  Object.defineProperty(globalThis, 'ResizeObserver', {
    configurable: true,
    value: class {
      constructor(notify) { this.notify = notify; }
      observe(node) {
        this.node = node;
        resizeObservers.set(node, this.notify);
      }
      disconnect() { resizeObservers.delete(this.node); }
    },
  });
  t.after(() => {
    if (originalObserver) Object.defineProperty(globalThis, 'ResizeObserver', originalObserver);
    else delete globalThis.ResizeObserver;
  });

  // 补充真实 index.html 中的静态 HUD 骨架，校验薄挂载接管与退场归位
  const header = new Element('header', null, '', 'command');
  body.insertBefore(header, dom.playArea);
  const nav = new Element('nav', header);
  const researchCapsule = new Element('button', nav, 'researchCapsule', 'research-capsule');
  const relicCapsule = new Element('button', nav, 'relicChoiceCapsule', 'relic-capsule');
  let magicOpened = 0, helpOpened = 0, camped = 0;
  const magicButton = new Element('button', nav, 'magicButton');
  magicButton.onclick = () => magicOpened++;
  const helpButton = new Element('button', nav, 'helpButton');
  helpButton.onclick = () => helpOpened++;
  const campButton = new Element('button', nav, 'campButton');
  campButton.onclick = () => camped++;
  const campKey = new Element('kbd', campButton);
  campKey.textContent = 'B';

  const pauseBanner = new Element('div', hud, 'pauseBanner');
  pauseBanner.textContent = '战术暂停中 · 按 T 继续战斗';
  const floorStack = new Element('div', hud, 'floorStack', 'floor-stack');

  const locationPanel = new Element('section', hud, '', 'location-panel');
  const floorLine = new Element('div', locationPanel, '', 'floor-line');
  new Element('b', floorLine, 'floorBadge');
  const health = new Element('p', locationPanel, 'health', 'vital-bars');
  const combatStatusHud = new Element('div', locationPanel, 'combatStatusHud', 'combat-status-hud');
  new Element('span', combatStatusHud, '', 'combat-badge');
  const relicCombatHint = new Element('small', locationPanel, 'relicCombatHint');
  const dashHud = new Element('div', locationPanel, 'dashHud', 'dash-hud');

  const mapPanel = doc.querySelector('.map-panel');
  const mapLegend = new Element('p', mapPanel);
  const tacticalControls = new Element('div', mapPanel, '', 'tactical-controls');
  const diagnosticsButton = new Element('button', mapPanel, 'diagnosticsButton');
  const diagnostics = new Element('dl', mapPanel, 'diagnostics');

  const magicBar = new Element('section', hud, 'magicBar', 'magic-bar');
  const slotBtns = ['q', 'e', '1', '2', '3', '4'].map(slot => new Element('button', magicBar, slot + 'Skill'));

  const helpDialog = new Element('dialog', body, 'helpDialog');
  const helpItem = new Element('li', new Element('ol', helpDialog));
  helpItem.textContent = '靠近设备按 F 激活。B 返营后可切换世界，重开网页继续探索。';
  const helpKeys = new Element('div', helpDialog, '', 'help-keys');
  const helpCampKey = new Element('kbd', new Element('p', helpKeys));
  helpCampKey.textContent = 'B';

  let modalOpen = false;
  const events = [];
  const scene = mockScene(dom, []);
  const audio = createAudioSystem({ fetchImpl: async () => ({ ok: false }) });
  const client = mountV4Client({
    doc, scene, audio,
    isModalOpen: () => modalOpen,
    showEvent: msg => events.push(msg),
    getState: () => ({ location: 'camp', profile: { tier: 0, upgrades: { extraSlots: 0 }, equipped: {} }, combat: { skills: [] } }),
    post: async () => {},
  });

  // 1. 底部一体化战斗坞与左右角面板重组就位
  const dock = get('v4CombatDock');
  assert.ok(dock, '应挂载底部一体化战斗坞 #v4CombatDock');
  assert.equal(health.parentElement.id, 'v4CombatVitalsRow');
  assert.equal(dashHud.parentElement.id, 'v4CombatVitalsRow');
  assert.equal(combatStatusHud.parentElement.id, 'v4CombatStatusRow');
  assert.equal(relicCombatHint.parentElement.id, 'v4CombatStatusRow');
  assert.equal(magicBar.parentElement.id, 'v4CombatActionRow');
  assert.equal(get('borrowedSkillButton').parentElement.id, 'v4CombatActionRow');
  assert.ok(resizeObservers.has(dock));
  assert.equal(event.parentElement, dom.playArea);
  assert.equal(mapPanel.firstChild, floorStack);
  assert.equal(pauseBanner.parentElement.className, 'v4-world-top');
  assert.deepEqual(pauseBanner.parentElement.children.slice(-3).map(node => node.id), ['trialGuideBar', 'steleBorrowBanner', 'pauseBanner']);
  assert.equal(pauseBanner.textContent, '// TACTICAL PAUSE · 战术暂停中 — 按 T 继续');

  // 2. 左上位置卡片默认紧凑，右上环境/图例默认折叠进抽屉
  assert.equal(locationPanel.classList.contains('is-compact'), true);
  const detailBtn = get('v4LocationDetailToggle');
  assert.ok(detailBtn);
  detailBtn.onclick();
  assert.equal(locationPanel.classList.contains('is-compact'), false);
  detailBtn.onclick();
  assert.equal(locationPanel.classList.contains('is-compact'), true);

  const mapDrawer = get('v4MapDrawer'), mapToolsBtn = get('v4MapToolsToggle');
  assert.equal(mapDrawer.hidden, true);
  assert.ok(get('v4EnvBar').parentElement === mapDrawer);
  assert.ok(mapLegend.parentElement === mapDrawer);
  assert.ok(diagnosticsButton.parentElement === mapDrawer);
  assert.ok(diagnostics.parentElement === mapDrawer);
  assert.ok(mapToolsBtn.parentElement === tacticalControls);
  mapToolsBtn.onclick();
  assert.equal(mapDrawer.hidden, false);

  // 3. 快捷胶囊按钮代理且随世界/据点状态迁移提示胶囊
  get('v4QuickWorkshop').onclick();
  get('v4QuickHelp').onclick();
  get('v4QuickCamp').onclick();
  assert.deepEqual([magicOpened, helpOpened, camped], [1, 1, 1]);
  assert.equal(get('v4QuickCamp').textContent, 'M 返营');
  assert.equal(get('v4QuickCamp').title, '返回前哨据点 [M]');
  assert.equal(campKey.textContent, 'M');
  assert.equal(helpCampKey.textContent, 'M');
  assert.equal(helpItem.textContent, '靠近设备按 F 激活。M 返营后可切换世界，重开网页继续探索。');
  assert.ok(get('v4HelpKeysExtra'));
  assert.equal(helpKeys.children.includes(get('v4HelpKeysExtra')), true);

  const worldSnapshot = {
    location: 'world',
    time: 10,
    world: { ...world, cooldowns: { q: 12.4, e: 0 } },
    profile: { tier: 2, sparkAwakened: true, windAwakened: true, upgrades: { extraSlots: 1 }, equipped: { q: 's1', '1': 's2' } },
    combat: {
      skills: [
        { slot: 'q', id: 's1', name: '炽焰裂空弹', element: 'fire', manaCost: 14, cooldown: 3 },
        { slot: '1', id: 's2', name: '寒冰折光阵', element: 'ice', manaCost: 18, cooldown: 5 },
      ],
      player: {},
    },
  };
  scene.update(worldSnapshot);
  assert.equal(areaProperties.get('--v4-dock-h'), '184px');
  assert.equal(rootProperties.get('--v4-dock-h'), '184px');
  dock.height = 96.25;
  resizeObservers.get(dock)();
  assert.equal(areaProperties.get('--v4-dock-h'), '97px');
  assert.equal(rootProperties.get('--v4-dock-h'), '97px');
  dock.height = 0;
  resizeObservers.get(dock)();
  assert.equal(areaProperties.has('--v4-dock-h'), false);
  assert.equal(rootProperties.has('--v4-dock-h'), false);
  dock.height = 96.25;
  assert.equal(researchCapsule.parentElement.id, 'v4QuickBar');
  assert.equal(relicCapsule.parentElement.id, 'v4QuickBar');

  // 模拟 app.mjs 在 update 后重写纯文本按钮内容，确认微任务 + 渲染阶段恢复两行可读结构
  slotBtns[0].textContent = 'Q · 炽焰裂空弹 2.4s';
  slotBtns[1].textContent = 'E';
  slotBtns[2].textContent = '1 · 寒冰折光阵';
  slotBtns[3].textContent = '2 · 整备扩展';
  await settle();
  assert.equal(slotBtns[0].dataset.slotState, 'equipped');
  assert.equal(slotBtns[0].dataset.element, 'fire');
  assert.equal(slotBtns[0].querySelector('.v4-slot-key').textContent, 'Q');
  assert.equal(slotBtns[0].querySelector('.v4-slot-name').textContent, '炽焰裂空弹');
  assert.equal(slotBtns[0].querySelector('.v4-slot-cd').textContent, '2.4s');
  assert.equal(slotBtns[1].dataset.slotState, 'empty');
  assert.equal(slotBtns[2].dataset.slotState, 'equipped');
  assert.equal(slotBtns[2].dataset.element, 'ice');
  assert.equal(slotBtns[2].querySelector('.v4-slot-name').textContent, '寒冰折光阵');
  assert.equal(slotBtns[3].dataset.slotState, 'locked');
  assert.equal(slotBtns[3].querySelector('.v4-slot-state').textContent, '扩展');

  // 校验 E 槽未解锁时统一显示「未解锁」；解锁空槽或异常残缺技能快照均渲染「空」且不露出「地下」
  scene.update({
    ...worldSnapshot,
    profile: { tier: 1, sparkAwakened: true, windAwakened: false, upgrades: { extraSlots: 0 }, equipped: { q: 's1' } },
    combat: { ...worldSnapshot.combat, skills: [worldSnapshot.combat.skills[0], { slot: 'e' }] },
  });
  await settle();
  assert.equal(slotBtns[1].dataset.slotState, 'locked');
  assert.equal(slotBtns[1].querySelector('.v4-slot-state').textContent, '未解锁');
  assert.equal(slotBtns[1].textContent.includes('地下'), false);
  scene.update({
    ...worldSnapshot,
    combat: { ...worldSnapshot.combat, skills: [...worldSnapshot.combat.skills, { slot: 'e' }] },
  });
  await settle();
  assert.equal(slotBtns[1].dataset.slotState, 'empty');
  assert.equal(slotBtns[1].querySelector('.v4-slot-state').textContent, '空');
  scene.update(worldSnapshot);
  await settle();

  // 4. Tab 键与极简按钮切换极简战斗视野并持久化（模态弹窗或非世界态不抢 Tab）
  const keydown = dom.listeners.get('keydown');
  let prevented = 0;
  keydown({ code: 'Tab', preventDefault() { prevented++; } });
  assert.equal(prevented, 1);
  assert.equal(body.classList.contains('v4-minimal-hud'), true);
  assert.equal(hud.classList.contains('is-minimal-hud'), true);
  assert.equal(storage.get('ashwood.minimalHud'), '1');
  assert.match(events.at(-1), /极简战斗视野/);

  modalOpen = true;
  keydown({ code: 'Tab', preventDefault() { prevented++; } });
  assert.equal(prevented, 1, '弹窗打开时不应拦截 Tab');
  modalOpen = false;
  get('v4MinimalToggle').onclick();
  assert.equal(body.classList.contains('v4-minimal-hud'), false);
  assert.equal(storage.get('ashwood.minimalHud'), '0');

  // 回到据点时，研究/圣物提示胶囊归回顶栏 nav
  const pausedSnapshot = { ...worldSnapshot, world: { ...worldSnapshot.world, tacticalPaused: true } };
  scene.update(pausedSnapshot);
  assert.equal(body.classList.contains('is-tactical-paused'), true);
  assert.equal(hud.classList.contains('is-tactical-paused'), true);
  scene.update(worldSnapshot);
  assert.equal(body.classList.contains('is-tactical-paused'), false);
  assert.equal(hud.classList.contains('is-tactical-paused'), false);
  scene.update({ ...pausedSnapshot, location: 'camp' });
  assert.ok(researchCapsule.parentElement === nav);
  assert.ok(relicCapsule.parentElement === nav);
  assert.equal(body.classList.contains('is-tactical-paused'), false);
  assert.equal(areaProperties.has('--v4-dock-h'), false);
  assert.equal(rootProperties.has('--v4-dock-h'), false);

  // 5. dispose 后全部被挪动的静态节点精准归位，新增容器清除干净
  scene.update({ ...worldSnapshot, combat: { ...worldSnapshot.combat, tacticalPaused: true } });
  assert.equal(body.classList.contains('is-tactical-paused'), true);
  client.dispose();
  assert.equal(get('v4CombatDock'), null);
  assert.equal(get('v4QuickBar'), null);
  assert.equal(get('v4MapDrawer'), null);
  assert.equal(get('v4HelpKeysExtra'), null);
  assert.ok(health.parentElement === locationPanel);
  assert.ok(dashHud.parentElement === locationPanel);
  assert.ok(combatStatusHud.parentElement === locationPanel);
  assert.ok(magicBar.parentElement === hud);
  assert.ok(diagnosticsButton.parentElement === mapPanel);
  assert.ok(diagnostics.parentElement === mapPanel);
  assert.ok(mapLegend.parentElement === mapPanel);
  assert.ok(researchCapsule.parentElement === nav);
  assert.ok(relicCapsule.parentElement === nav);
  assert.equal(body.classList.contains('v4-minimal-hud'), false);
  assert.equal(body.classList.contains('is-tactical-paused'), false);
  assert.equal(hud.classList.contains('is-tactical-paused'), false);
  assert.equal(event.parentElement, dom.playArea);
  assert.equal(resizeObservers.has(dock), false);
  assert.equal(areaProperties.has('--v4-dock-h'), false);
  assert.equal(rootProperties.has('--v4-dock-h'), false);
  assert.equal(floorStack.parentElement, hud);
  assert.equal(pauseBanner.parentElement, hud);
  assert.equal(hud.children[hud.children.indexOf(pauseBanner) + 1], floorStack);
  assert.equal(pauseBanner.textContent, '战术暂停中 · 按 T 继续战斗');
  assert.equal(campKey.textContent, 'B');
  assert.equal(helpCampKey.textContent, 'B');
  assert.equal(helpItem.textContent, '靠近设备按 F 激活。B 返营后可切换世界，重开网页继续探索。');
});

test('无尽面板统一 hub-section、工坊拆分与词条归位及制式秘典折叠持久化', t => {
  const storage = new Map();
  const originalStorage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      getItem: k => (storage.has(k) ? storage.get(k) : null),
      setItem: (k, v) => storage.set(k, String(v)),
    },
  });
  t.after(() => {
    if (originalStorage) Object.defineProperty(globalThis, 'localStorage', originalStorage);
    else delete globalThis.localStorage;
  });

  const dom = page(), { doc, camp, workshop } = dom;
  const get = id => doc.getElementById(id);
  const sidebar = camp.querySelector('.camp-sidebar');
  const hubNav = new Element('nav', sidebar, '', 'hub-nav');
  const workshopBtn = new Element('button', hubNav, 'hubWorkshopBtn', 'hub-tab');
  workshopBtn.dataset.hubTab = 'workshop';
  workshopBtn.textContent = '法术工坊 · 研究与装配';
  workshopBtn.onclick = () => {
    workshop.hidden = false;
    workshopBtn.classList.toggle('active', true);
  };
  const armoryBtn = new Element('button', hubNav, 'hubArmoryBtn', 'hub-tab');
  armoryBtn.dataset.hubTab = 'armory';
  armoryBtn.textContent = '前哨整备处';

  const headerCard = new Element('div', workshop, '', 'workshop-header-card');
  const slotBar = get('workshopSlotBar');
  headerCard.append(slotBar);
  const workbench = new Element('div', workshop, '', 'workshop-workbench');
  const colLeft = workshop.querySelector('.workshop-col-left');
  workbench.append(colLeft);
  const statusNode = colLeft.querySelector('.workshop-status');
  const researchPanel = colLeft.querySelector('.research-panel');
  const jobsSection = colLeft.querySelector('.jobs-section');
  const tagSection = new Element('div', researchPanel, '', 'tag-section');
  const tagHead = new Element('div', tagSection, '', 'tag-head');
  const tagLabel = new Element('span', tagHead);
  tagLabel.textContent = '3 · 战术灵感词条';
  const applyTagsBtn = new Element('button', tagHead, 'applyTagsBtn');
  applyTagsBtn.textContent = '组合填入描述框';
  new Element('div', tagSection, 'inspirationTags', 'tag-grid');
  new Element('div', workbench, '', 'workshop-col-right');

  const scene = mockScene(dom, []);
  const audio = createAudioSystem({ fetchImpl: async () => ({ ok: false }) });
  const manuals = [
    { id: 'm1', trial: 'T1', minTier: 1, name: '秘典一' },
    { id: 'm2', trial: 'T2', minTier: 2, name: '秘典二' },
  ];
  const client = mountV4Client({
    doc, scene, audio,
    getState: () => ({
      location: 'camp',
      profile: { tier: 2, trials: { T1: { cleared: true } } },
      trialManuals: manuals,
      library: [manuals[0]],
      hub: { abyss: { locked: null, bestFloor: 4, runs: 1, totalFloorsCleared: 4 } },
    }),
    post: async () => {},
  });

  // 1. 无尽试炼面板携带 hub-section 与白底主卡
  const abyssSection = get('abyssHubSection');
  assert.equal(abyssSection.classList.contains('hub-section'), true);
  assert.ok(abyssSection.querySelector('.v4-abyss-card'));

  // 2. 组合填入描述框按钮移至词条区底部独立尾栏
  assert.equal(applyTagsBtn.parentElement.id, 'v4TagFooter');
  assert.equal(tagSection.children.at(-1).id, 'v4TagFooter');

  // 3. 制式秘典默认未全刻录且 Tier 2 时展开；全刻录或 Tier 3 默认折叠，且支持用户记忆
  const manualsDetails = get('trialManualsDetails');
  assert.equal(manualsDetails.open, true);
  scene.update({
    location: 'camp',
    profile: { tier: 2, trials: { T1: { cleared: true } } },
    trialManuals: manuals,
    library: manuals,
  });
  assert.equal(manualsDetails.open, false);
  manualsDetails.open = true;
  manualsDetails.ontoggle();
  assert.equal(storage.get('ashwood.trialManualsCollapsed'), '0');
  scene.update({
    location: 'camp',
    profile: { tier: 4, trials: { T1: { cleared: true } } },
    trialManuals: manuals,
    library: manuals,
  });
  assert.equal(manualsDetails.open, true, '用户手动展开后即使在 Tier 4 也应保持记忆');

  // 4. 工坊拆分为双子视图与左侧直达入口
  assert.equal(workshopBtn.textContent, '法术创造 · 造法工坊');
  const libBtn = get('hubLibraryBtn');
  assert.ok(libBtn);
  assert.equal(hubNav.children.indexOf(libBtn), hubNav.children.indexOf(workshopBtn) + 1);
  assert.equal(workshop.dataset.workshopView, 'create');
  assert.equal(workshop.classList.contains('v4-workshop-create'), true);
  assert.equal(get('workshopPreviewCard').parentElement.className, 'v4-workshop-stage-side');
  assert.equal(statusNode.parentElement.className, 'v4-workshop-stage-main');
  assert.equal(jobsSection.parentElement.className, 'v4-workshop-stage-side');

  libBtn.onclick();
  assert.equal(workshop.hidden, false);
  assert.equal(workshop.dataset.workshopView, 'library');
  assert.equal(workshop.classList.contains('v4-workshop-library'), true);
  assert.equal(libBtn.classList.contains('active'), true);
  assert.equal(workshopBtn.classList.contains('active'), false);

  const click = dom.listeners.get('click');
  workshopBtn.onclick();
  click({ target: workshopBtn });
  assert.equal(workshop.dataset.workshopView, 'create');
  assert.equal(libBtn.classList.contains('active'), false);
  assert.equal(workshopBtn.classList.contains('active'), true);

  scene.softwareRenderer = true;
  scene.render(10);
  const previewText = get('workshopPreviewCard').querySelector('.v4-viewport-fallback');
  assert.equal(previewText.hidden, false);
  assert.match(previewText.textContent, /源系.*\n形态.*\n预估魔耗功率预算/);

  get('workshopLibraryTab').onclick();
  assert.equal(workshop.dataset.workshopView, 'library');
  click({ target: armoryBtn });
  assert.equal(libBtn.classList.contains('active'), false);

  // 5. dispose 后全部 DOM 状态归位
  client.dispose();
  assert.equal(get('hubLibraryBtn'), null);
  assert.equal(get('workshopViewTabs'), null);
  assert.equal(get('v4TagFooter'), null);
  assert.equal(workshopBtn.textContent, '法术工坊 · 研究与装配');
  assert.equal(applyTagsBtn.parentElement, tagHead);
  assert.equal(statusNode.parentElement, colLeft);
  assert.equal(researchPanel.parentElement, colLeft);
  assert.equal(jobsSection.parentElement, colLeft);
  assert.equal(workshop.classList.contains('v4-workshop-create'), false);
  assert.equal(workshop.classList.contains('v4-workshop-library'), false);
});

test('2D 屏幕水平血条与灰白受击缓降条、护盾条及卸载清理', () => {
  const dom = page();
  const { doc, hud } = dom;
  const enemyBadges = new Element('div', hud, 'enemyBadges');
  const scene = mockScene(dom, []);
  scene.project = (x, _y, z) => ({ x: 100 + x * 10, y: 200 - z * 10 });
  const enemyGroup = {
    visible: true,
    scale: { y: 1 },
    userData: { isEnemy: true, hp: { position: { y: 2.08 } } },
  };
  const allyGroup = {
    visible: true,
    scale: { y: 1 },
    userData: { isCompanion: true, hp: { position: { y: 1.6 } } },
  };
  const enemy = { id: 'e1', kind: 'elite', elite: true, x: 5, y: 3, z: 0, hp: 100, maxHp: 100, shield: 20 };
  const ally = { id: 'c1', kind: 'companion', x: 2, y: 1, z: 0, hp: 90, maxHp: 90 };
  scene.dynamic = new Map([['e1', { e: enemy, g: enemyGroup }], ['c1', { e: ally, g: allyGroup }]]);

  const audio = createAudioSystem({ fetchImpl: async () => ({ ok: false }) });
  const client = mountV4Client({
    doc, scene, audio,
    getState: () => ({ location: 'world', world, combat: { skills: [], enemies: [enemy], player: {} } }),
    post: async () => {},
  });

  const hpHost = doc.getElementById('v4HpBars');
  assert.ok(hpHost);
  assert.equal(hud.children.indexOf(hpHost), hud.children.indexOf(enemyBadges) - 1);

  scene.update({ location: 'world', time: 10, world, combat: { skills: [], enemies: [enemy], player: {} } });
  const nowOrig = performance.now;
  let clock = 1000;
  performance.now = () => clock;
  try {
    scene.render(1000);
    const barE = hpHost.children.find(n => n.dataset.entityId === 'e1');
    const barC = hpHost.children.find(n => n.dataset.entityId === 'c1');
    assert.ok(barE && barC);
    assert.equal(barE.style.left, '150px');
    enemyGroup.position = { x: 3, y: 1, z: 2 };
    scene.render(1000);
    assert.equal(barE.style.left, '130px');
    assert.equal(barE.style.top, '170px');
    scene.dynamic.get('e1').ghostOpacity = .32;
    scene.render(clock);
    assert.equal(barE.style.opacity, '0.32');
    scene.dynamic.get('e1').ghostOpacity = null;
    scene.render(clock);
    assert.equal(barE.style.opacity, '');
    assert.equal(barE.dataset.role, 'enemy');
    assert.equal(barE.dataset.rank, 'elite');
    assert.equal(barC.dataset.role, 'ally');
    assert.equal(barE.querySelector('.v4-hp-fill').style.width, '100.00%');
    assert.equal(barE.querySelector('.v4-hp-shield').hidden, false);

    // 掉血瞬间红条立刻变短到 60%，灰白缓降条仍停在 100%
    enemy.hp = 60;
    clock = 1050;
    scene.render(1050);
    assert.equal(barE.querySelector('.v4-hp-fill').style.width, '60.00%');
    assert.equal(barE.querySelector('.v4-hp-lag').style.width, '100.00%');

    // 过 140ms 停顿后开始平滑向 60% 收敛
    clock = 1250;
    scene.render(1250);
    clock = 1320;
    scene.render(1320);
    const lagPct = parseFloat(barE.querySelector('.v4-hp-lag').style.width);
    assert.ok(lagPct > 60 && lagPct < 100, `灰白条应平滑收缩，实际为 ${lagPct}%`);
  } finally {
    performance.now = nowOrig;
    client.dispose();
  }
  assert.equal(doc.getElementById('v4HpBars'), null);
});

test('重剑选项去掉（无冲刺斩），并挂载默认折叠的三剑特技及整备强化详单', async () => {
  const dom = page();
  const { doc } = dom;
  const armory = doc.getElementById('hubArmory');
  const weaponCards = doc.getElementById('weaponCards');
  const renderOldWeapons = (selected = 'greatsword') => {
    const items = [
      ['balanced', '制式长剑 · 均衡＋闪避顺劈 / 满月回旋斩'],
      ['greatsword', '灰林重剑 · 霸体每刀打断（无冲刺斩） / 裂地破盾重砸'],
      ['rapier', '流光细剑 · 高频叠把控＋闪避穿刺 / 三连星芒刺'],
    ];
    weaponCards.replaceChildren(...items.map(([w, txt]) => {
      const card = new Element('button', weaponCards);
      card.className = 'weapon-card' + (w === selected ? ' is-equipped' : '');
      const strong = new Element('strong', card);
      strong.textContent = txt;
      const span = new Element('span', card);
      span.textContent = '扇面 / 距离 / 伤害';
      return card;
    }));
  };
  renderOldWeapons();

  const scene = mockScene(dom, []);
  const audio = createAudioSystem({ fetchImpl: async () => ({ ok: false }) });
  const client = mountV4Client({
    doc, scene, audio,
    getState: () => ({ location: 'hub', profile: { weapon: 'greatsword', upgrades: {} }, hub: {} }),
    post: async () => {},
  });

  const guide = doc.getElementById('v4WeaponGuide');
  assert.ok(guide);
  assert.equal(guide.open, false);
  assert.equal(armory.children.indexOf(guide), armory.children.indexOf(weaponCards) + 1);
  assert.equal(weaponCards.children[1].children[0].textContent.includes('（无冲刺斩）'), false);
  assert.ok(weaponCards.children[1].children[0].textContent.includes('＋铁山冲撞'));

  const meta = guide.querySelector('.v4-weapon-guide-meta');
  assert.ok(meta.textContent.includes('奥义：未解锁') && meta.textContent.includes('Lv.0/2'));
  const gsCard = guide.children[1].children.find(c => c.dataset.weapon === 'greatsword');
  assert.equal(gsCard.classList.contains('is-equipped'), true);
  assert.ok(gsCard.textContent.includes('裂空铁山撞'));
  assert.equal(guide.textContent.includes('冲刺斩（默认解锁）'), false);
  const css = read('public/style.css').toString();
  assert.match(css, /\.camp-sidebar \.profile-note\s*\{[^}]*display:\s*none/i);

  // 模拟 app.mjs 在 scene.update 后同步重建 weaponCards + 购买整备升级
  scene.update({
    location: 'hub',
    profile: { weapon: 'rapier', upgrades: { swordFinisher: 1, swordWave: 2 } },
    hub: {},
  });
  renderOldWeapons('rapier');
  await Promise.resolve();

  assert.equal(weaponCards.children[1].children[0].textContent.includes('（无冲刺斩）'), false);
  assert.ok(weaponCards.children[1].children[0].textContent.includes('＋铁山冲撞'));
  assert.ok(meta.textContent.includes('奥义：已解锁') && meta.textContent.includes('Lv.2/2'));
  const rpCard = guide.children[1].children.find(c => c.dataset.weapon === 'rapier');
  assert.equal(rpCard.classList.contains('is-equipped'), true);
  assert.ok(rpCard.textContent.includes('流光穿云突'));

  client.dispose();
  assert.equal(doc.getElementById('v4WeaponGuide'), null);
});

test('Batch 2：运行时覆写冻结旧案文案、深渊顶栏、T4 重铸、满级精炼与 V4 机关悬停检视', async () => {
  const dom = page();
  const { doc, camp, workshop, hud, listeners } = dom;
  const root = camp.parentElement;

  const locationNode = new Element('span', root, 'location');
  locationNode.textContent = '试炼 / 探索中';
  const combatStatusHud = new Element('div', hud, 'combatStatusHud');
  combatStatusHud.setAttribute('aria-label', '剑意与元素状态');
  const inspectTip = new Element('aside', root, 'inspectTooltip');
  const tipTitle = new Element('strong', inspectTip);
  const tipBody = new Element('span', inspectTip);
  inspectTip.hidden = true;

  const raidCard = new Element('div', camp, 'raidCard');
  const raidStats = new Element('p', raidCard, '', 'row-stats');
  raidStats.textContent = '出击 2 次　/　完成 1 次　/　三节点全恢复 1 次　/　最佳 3 节点';

  const relicDialog = new Element('dialog', root, 'relicDialog');
  relicDialog.open = true;
  const recastBtn = new Element('button', relicDialog);
  recastBtn.textContent = '重铸 · 研究点 +8，残骸 +14';

  const workshopRuleP = new Element('p', workshop);
  const workshopPrefix = new Element('span', workshopRuleP);
  workshopPrefix.textContent = '功率上限 120；3 层剑意瞬发强化。';
  const workshopStrong = new Element('strong', workshopRuleP);
  workshopStrong.textContent = '不支持';
  const researchMode = new Element('select', workshop, 'researchMode');
  researchMode.value = 'revise';
  const researchCostHint = new Element('p', workshop, 'researchCostHint');
  researchCostHint.textContent = '当前模式尚未解锁：进入断墙哨卡觉醒首次研究；首通后开放修订。';

  const helpDialog = new Element('dialog', root, 'helpDialog');
  const helpH2 = new Element('h2', helpDialog);
  helpH2.textContent = '一座前哨，三层空间';
  const helpOl = new Element('ol', helpDialog);
  new Element('li', helpOl).textContent = '旧步骤';
  const helpNote = new Element('p', helpDialog);
  helpNote.textContent = '屋顶和挡住角色的上层会自动切开显示；';
  const helpKeys = new Element('div', helpDialog, '', 'help-keys');
  new Element('p', helpKeys).textContent = '旧键位';

  const workshopToast = new Element('div', workshop, 'workshopToast');
  new Element('div', workshop, 'byokPanel');
  new Element('div', workshop, 'magicList');
  new Element('div', workshop, 'researchJobs');
  const rBase = new Element('select', workshop, 'researchBase');
  rBase.add = () => {};
  const armoryList = new Element('div', doc.getElementById('hubArmory'), 'armoryList');
  assert.ok(armoryList);

  let currentInspectEntity = null;
  const scene = mockScene(dom, []);
  scene.inspectAt = () => currentInspectEntity;
  const origRender = scene.render;
  scene.render = function (...args) {
    origRender?.apply(this, args);
    if (currentInspectEntity && !inspectTip.hidden) {
      tipTitle.textContent = '旧标题';
      tipBody.textContent = '旧描述';
    }
  };

  const audio = createAudioSystem({ fetchImpl: async () => ({ ok: false }) });
  let snap = {
    location: 'world',
    time: 10,
    world: { id: 'ABYSS', kind: 'abyss', cooldowns: {} },
    mission: { id: 'ABYSS', abyss: true },
    hub: { raid: { runs: 2, successes: 1, fullRestores: 1 } },
    profile: {
      tier: 0, sparkAwakened: true, windAwakened: false, salvage: 500, difficulty: 'standard',
      overclockUnlocked: true,
      overclockList: [
        { key: 'rerollDiscount', label: '重随折扣', desc: '降低消耗', level: 7, maxLevel: 7, nextCost: null, effectSummary: '-75%' },
      ],
      upgrades: { extraSlots: 0 }, equipped: {},
    },
    combat: { skills: [], player: {} },
  };
  const client = mountV4Client({
    doc, scene, audio,
    getState: () => snap,
    post: async () => {},
  });

  // 1. V4 操作指南覆写、去「剑意」与超限精炼满级按钮
  assert.equal(helpH2.textContent, '灰林前哨 · 探索与战斗指南');
  // 5 条桌面说明（后 3 条标为 PC 专属）外加 3 条触屏专属说明，由 CSS 按触屏态切换显示。
  assert.equal(helpOl.children.length, 8);
  assert.equal(helpOl.children.filter(item => item.className === 'help-touch-only').length, 3);
  assert.equal(helpOl.children.filter(item => item.className === 'help-pc-only').length, 3);
  assert.match(helpOl.children[3].textContent, /1–4.*把控/);
  assert.match(helpKeys.textContent, /V.*M.*Tab/);
  assert.equal(combatStatusHud.getAttribute('aria-label'), '把控与元素状态');
  assert.match(workshopRuleP.textContent, /3 层把控/);
  assert.equal(workshopStrong.textContent, '不支持');
  assert.equal(doc.getElementById('overclockSection').textContent.includes('（无上限）'), false);
  const cappedBtn = doc.getElementById('overclockSection').querySelector('[data-overclock-key="rerollDiscount"]')
    ?? doc.getElementById('overclockSection').querySelectorAll('button')[0];
  assert.equal(cappedBtn.textContent, '已满级');
  assert.equal(cappedBtn.disabled, true);

  // 2. 深渊顶栏、三节点统计清理与未通 T1 修订提示
  assert.equal(locationNode.textContent, '深渊螺旋 / 探索中');
  assert.equal(raidStats.textContent.includes('三节点全恢复'), false);
  assert.match(raidStats.textContent, /全清 1 次/);
  assert.equal(researchCostHint.textContent, '修订术式需先通关第一试炼层（Tier 1）。');

  // 3. Tier 4 重复圣物重铸按钮覆写与悬停检视增强
  snap = {
    ...snap,
    mission: { id: 'T4' },
    profile: { ...snap.profile, tier: 4, companionKind: 'golem' },
  };
  scene.update(snap);
  assert.equal(recastBtn.textContent, '重铸 · 残骸 +30');

  const pointerMove = listeners.get('pointermove');
  pointerMove({ clientX: 50, clientY: 60 });
  inspectTip.hidden = false;
  for (const [entity, titleMatch, bodyMatch] of [
    [{ kind: 'wind-turbine', descentLanding: { z: 0 } }, /下行缓风柱/, /返回一层/],
    [{ kind: 'plant-pad', active: false }, /古木重力压板/, /打开吊桥闸门/],
    [{ kind: 'lightning-rod', hp: 50, maxHp: 50, active: false }, /导雷桩/, /雷系法术/],
    [{ kind: 'shadow-core', hp: 12, maxHp: 12 }, /紫晶暗影核心/, /暗影法术/],
    [{ poiKind: 'hunt-circle', kind: 'rusher', defeated: false }, /精锐狩猎领队/, /22 残骸材料/],
    [{ kind: 'companion', variant: 'golem', name: '重装铁卫魔像' }, /重装铁卫魔像/, /旧描述/],
  ]) {
    currentInspectEntity = entity;
    tipTitle.textContent = '旧';
    tipBody.textContent = '旧';
    scene.render(100);
    assert.match(tipTitle.textContent, titleMatch);
    assert.match(tipBody.textContent, bodyMatch);
  }

  // 4. 工坊芯片 toast 按当前伙伴形态替换「巡修员」
  const oldDoc = globalThis.document, oldOption = globalThis.Option;
  globalThis.document = doc;
  globalThis.Option = function (text, value) { const opt = new Element('option'); opt.text = text; opt.value = value; return opt; };
  try {
    const ui = createWorkshopUI({});
    ui.renderLibrary({ library: [], profile: { tier: 2, equipped: {}, companionKind: 'golem' } });
    showWorkshopToast('✓ 已为巡修员灌注「雷矢」');
    assert.equal(workshopToast.textContent, '✓ 已为铁卫魔像灌注「雷矢」');
  } finally {
    globalThis.document = oldDoc;
    globalThis.Option = oldOption;
  }

  client.dispose();
});

test('T1-T5 试炼通关常驻提示与 Tier 每次升级权限解锁弹窗', async () => {
  const dom = page();
  const { doc, listeners } = dom;
  const raidDesc = doc.createElement('p');
  raidDesc.className = 'hub-desc';
  doc.getElementById('raidBlueprintBox').parentElement.append(raidDesc);
  const scene = mockScene(dom, []);
  const audio = createAudioSystem({ fetchImpl: async () => ({ ok: false }) });
  const events = [], posts = [];
  let clearedInput = 0;

  let snap = {
    location: 'world',
    time: 5,
    world: { id: 'T1', kind: 'trial', cooldowns: {} },
    mission: { id: 'T1', kind: 'trial', runId: 'run-t1', completed: false, need: 1, restored: [] },
    profile: { tier: 0, sparkAwakened: false, windAwakened: false, salvage: 0, upgrades: { extraSlots: 0 }, equipped: {} },
    combat: { skills: [], props: [], player: {} },
  };
  const client = mountV4Client({
    doc, scene, audio,
    getState: () => snap,
    post: async (action, data) => { posts.push([action, data]); },
    clearInput: () => { clearedInput++; },
    showEvent: msg => { events.push(msg); },
  });

  const clearBanner = doc.getElementById('trialClearBanner');
  const clearReturnBtn = doc.getElementById('trialClearReturnBtn');
  const guideToggle = doc.getElementById('trialGuideToggle');
  const tierOverlay = doc.getElementById('tierUpgradeOverlay');
  const tierDismissBtn = doc.getElementById('tierUpgradeDismissBtn');
  const tierReturnBtn = doc.getElementById('tierUpgradeReturnBtn');
  assert.ok(clearBanner && clearReturnBtn && tierOverlay && tierDismissBtn && tierReturnBtn);

  // 首帧进入试炼：未通关且不误弹 Tier 升级窗
  assert.equal(clearBanner.hidden, true);
  assert.equal(tierOverlay.hidden, true);

  // T1 唤醒火种但尚未通关
  snap = {
    ...snap,
    profile: { ...snap.profile, sparkAwakened: true },
  };
  scene.update(snap);
  assert.ok(events.some(msg => msg.includes('初阶火种已觉醒') && msg.includes('法术工坊创造魔法')));
  assert.equal(tierOverlay.hidden, true);

  // T1 全部信标点亮通关 -> 即使折叠指引也保持显示通关横幅，并弹出 Tier 1 权限窗
  guideToggle.onclick();
  snap = {
    ...snap,
    mission: { id: 'T1', kind: 'trial', runId: 'run-t1', completed: true, need: 1, restored: ['b1'] },
    profile: { ...snap.profile, tier: 1 },
  };
  scene.update(snap);
  assert.equal(clearBanner.hidden, false);
  assert.match(clearBanner.textContent, /T1 · 破障与初试施法 已通关！全部信标已点亮，可按 M 键返回营地/);
  assert.equal(tierOverlay.hidden, false);
  assert.match(tierOverlay.textContent, /Tier 1 · 术式学徒/);
  assert.match(tierOverlay.textContent, /创造新魔法.*修订迭代/);
  assert.equal(tierReturnBtn.hidden, false);
  assert.equal(tierDismissBtn.textContent, '继续停留');

  // Esc 关闭弹窗，随后点击通关横幅返回营地
  listeners.get('keydown')({ code: 'Escape', target: {}, preventDefault() {} });
  assert.equal(tierOverlay.hidden, true);
  await clearReturnBtn.onclick();
  await settle();
  assert.deepEqual(posts, [['camp', undefined]]);
  assert.ok(clearedInput >= 2);

  // 依次晋升 Tier 2 -> Tier 3
  snap = {
    ...snap,
    location: 'world',
    mission: { id: 'T2', kind: 'trial', runId: 'run-t2', completed: true, need: 2, restored: ['b1', 'b2'] },
    profile: { ...snap.profile, tier: 2 },
  };
  scene.update(snap);
  assert.equal(tierOverlay.hidden, false);
  assert.match(tierOverlay.textContent, /Tier 2 · 复合学者/);
  assert.match(tierOverlay.textContent, /双系融合.*随行伙伴共鸣芯片槽/);
  tierDismissBtn.onclick();
  assert.equal(tierOverlay.hidden, true);

  snap = {
    ...snap,
    mission: { id: 'T3', kind: 'trial', runId: 'run-t3', completed: true, need: 1, restored: ['b3'] },
    profile: { ...snap.profile, tier: 3 },
  };
  scene.update(snap);
  assert.equal(tierOverlay.hidden, false);
  assert.match(tierOverlay.textContent, /Tier 3 · 地区守护者/);
  assert.match(tierOverlay.textContent, /哨戒锚点芯片槽.*深渊螺旋/);
  await tierReturnBtn.onclick();
  await settle();
  assert.equal(tierOverlay.hidden, true);
  assert.equal(posts.length, 2);

  // T5 首次通关（tier 仍保持 3，trials.T5.cleared 跃迁为 true）：弹出五阶试炼终章解锁与 Tier 4 晋升指引
  snap = {
    ...snap,
    location: 'world',
    mission: { id: 'T5', kind: 'trial', runId: 'run-t5', completed: true, need: 3, restored: ['g', 'u', 'b'] },
    profile: { ...snap.profile, tier: 3, trials: { T5: { cleared: true, clears: 1 } } },
  };
  scene.update(snap);
  assert.equal(clearBanner.hidden, false);
  assert.equal(tierOverlay.hidden, false);
  assert.match(tierOverlay.textContent, /五阶教学试炼全通关/);
  assert.match(tierOverlay.textContent, /Tier 3（地区守护者）.*Tier 4（世界共创者）/);
  assert.equal(tierReturnBtn.hidden, false);
  await tierReturnBtn.onclick();
  await settle();
  assert.equal(tierOverlay.hidden, true);
  assert.equal(posts.length, 3);

  // 区域行动与深渊螺旋卡片说明明确提示 Tier 4 晋升路径
  assert.match(raidDesc.textContent, /Tier 4（世界共创者）/);
  assert.match(doc.getElementById('abyssHubSection').textContent, /首次击败第 5 层首领可晋升 Tier 4/);

  // 在深渊瞬态增幅面板显示期间晋升 Tier 4：先排队，选完增幅后立刻弹出 Tier 4
  snap = {
    location: 'world',
    time: 20,
    world: { id: 'ABYSS', kind: 'abyss', cooldowns: {} },
    mission: {
      id: 'ABYSS', abyss: true, runId: 'abyss-1', floor: 10,
      pendingBoonChoice: ['boon-fire-core'],
      pendingBoonCards: [{ id: 'boon-fire-core', category: '元素增伤', name: '余烬灼核', description: '火伤提升' }],
    },
    profile: { ...snap.profile, tier: 4, salvage: 100 },
    combat: { skills: [], props: [], player: {} },
  };
  scene.update(snap);
  const boonOverlay = doc.getElementById('abyssBoonOverlay');
  assert.equal(clearBanner.hidden, true);
  assert.equal(boonOverlay.hidden, false);
  assert.equal(tierOverlay.hidden, true);

  await boonOverlay.querySelector('.v4-boon-option').onclick();
  await settle();
  assert.equal(boonOverlay.hidden, true);
  assert.equal(tierOverlay.hidden, false);
  assert.match(tierOverlay.textContent, /Tier 4 · 世界共创者/);
  assert.match(tierOverlay.textContent, /研究点消耗永久降为 0.*前哨超限精炼/);
  assert.equal(tierReturnBtn.hidden, true);
  assert.equal(tierDismissBtn.textContent, '知道了');

  // 后端 T1 通关文案包含“可按 M 键返回营地”
  const store = new WorldStore(':memory:');
  const game = new StreamingWorld(store, { emptyLibrary: true });
  game.startMission('T1');
  const beacon = game.runtime.props.find(p => p.kind === 'beacon');
  game.onBeaconLit({ ...beacon, active: true });
  assert.match(game.message, /已通关！.*可按 M 键返回营地/);

  client.dispose();
  assert.equal(doc.getElementById('trialClearBanner'), null);
  assert.equal(doc.getElementById('tierUpgradeOverlay'), null);
});

test('无限 AI 配额模式下自动隐藏 VIP 通行码表单，卸载后还原', async () => {
  const dom = page();
  const { doc } = dom;
  const sidebar = doc.querySelector('.camp-sidebar');
  const sessionStatus = new Element('p', sidebar, 'sessionStatus');
  sessionStatus.textContent = '访客沙盒 · AI 配额 0 / 10 · 有效导出码 0';
  const sessionVipForm = new Element('form', sidebar, 'sessionVipForm');
  sessionVipForm.hidden = false;

  const scene = mockScene(dom, []);
  const client = mountV4Client({
    doc,
    scene,
    audio: createAudioSystem({ fetchImpl: async () => ({ ok: false }) }),
    getState: () => ({ location: 'camp', profile: { tier: 0 }, world: null }),
  });

  // 有限配额时保持显示
  assert.equal(sessionVipForm.hidden, false);

  // 切为无限配额文本后随同步立即隐藏
  sessionStatus.textContent = '独立存档 · AI 配额 0 / 不限 · 有效导出码 0';
  scene.update({ location: 'camp', profile: { tier: 0 }, world: null });
  assert.equal(sessionVipForm.hidden, true);

  client.dispose();
  assert.equal(sessionVipForm.hidden, false);
});

test('v4-client-boot 持续按住左键连挥预测与 Q 槽施法 0ms 起手防双响', async t => {
  const dom = page();
  const { doc, canvas, listeners } = dom;
  const winListeners = new Map();
  const canvasListeners = new Map();
  doc.defaultView = {
    addEventListener(name, fn) { winListeners.set(name, fn); },
    removeEventListener(name) { winListeners.delete(name); },
  };
  canvas.addEventListener = (name, fn) => canvasListeners.set(name, fn);
  canvas.removeEventListener = name => canvasListeners.delete(name);

  let snap = {
    location: 'world', time: 10,
    world: { id: 'w1', x: 5, y: 5, z: 0, mana: 100, aimX: 1, aimY: 0, cooldowns: {}, dashUntil: 0, dashStrikeUntil: 0 },
    profile: { tier: 2, upgrades: {} },
    combat: {
      player: { weapon: 'rapier', mana: 100, cooldowns: {}, comboStep: 0, comboUntil: 0 },
      skills: [{ slot: 'q', id: 'fire-bolt', name: '赤焰弹', element: 'fire', manaCost: 15 }],
      enemies: [], props: [], effects: [],
    },
  };
  const slashes = [], casts = [];
  const audioLogs = [];
  const scene = mockScene(dom, []);
  scene.ground = () => null;
  scene.meleeAim = () => ({ x: 5, y: 9, z: 0, aimOnly: true });
  scene.triggerLocalSlash = spec => { slashes.push(spec); scene.heroSlashAnim = { isLocal: true, spec, progress: 0 }; };
  scene.triggerLocalCast = spec => casts.push(spec);

  const client = mountV4Client({
    doc, scene,
    getState: () => snap,
    audio: {
      init() {}, syncState() {}, syncEvents() {}, playUiTone() {}, dispose() {},
      isMuted: () => false, getVolume: () => 0.55,
      playLocalSlash: step => audioLogs.push(['slash', step]),
      playLocalCast: (el, over) => audioLogs.push(['cast', el, over]),
    },
  });
  t.after(() => client.dispose());

  // 按住左键：模拟 app.mjs 先触发第 1 刀，待流光细剑冷却(190ms)结束后由 render 自动续出第 2 刀
  scene.heroSlashAnim = { isLocal: true, spec: { combo: 1 }, progress: 0 };
  canvasListeners.get('pointerdown')?.({ button: 0, clientX: 60, clientY: 60 });
  await settle();
  assert.deepEqual(audioLogs[0], ['slash', 1]);
  assert.equal(snap.world.combatMoveUntil, undefined, '刀光渲染不能改写权威快照中的限速截止时间');

  await new Promise(resolve => setTimeout(resolve, 210));
  scene.render(220);
  assert.equal(slashes.length, 1, '细剑冷却后应本地预测出第 2 刀连挥');
  assert.equal(slashes[0].combo, 2);
  assert.equal(slashes[0].angle, Math.PI / 2);
  assert.deepEqual(audioLogs[1], ['slash', 2]);

  // 松手后不再追加第 3 刀
  winListeners.get('pointerup')?.();
  await new Promise(resolve => setTimeout(resolve, 220));
  scene.render(450);
  assert.equal(slashes.length, 1);

  // Q 槽按下松手：0ms 本地生成起手法阵与元素音效
  listeners.get('keydown')?.({ code: 'KeyQ', repeat: false });
  listeners.get('keyup')?.({ code: 'KeyQ' });
  assert.equal(casts.length, 1);
  assert.equal(casts[0].element, 'fire');
  assert.deepEqual(audioLogs.at(-1), ['cast', 'fire', false]);

  // audio 队列应消费同秒内随后到达的权威快照回声，避免双响
  const loaded = [];
  const ctx = {
    currentTime: 5, sampleRate: 32000, destination: {}, state: 'running',
    createGain: () => ({ gain: { value: 0 }, connect() {}, disconnect() {} }),
    createBufferSource: () => ({ connect() {}, disconnect() {}, start() { loaded.push(this.buffer); }, stop() {} }),
    createBuffer: (_c, l) => ({ length: l, getChannelData: () => new Float32Array(l) }),
    decodeAudioData: async p => p,
  };
  const realAudio = createAudioSystem({
    createContext: () => ctx,
    fetchImpl: async p => p.endsWith('audio-manifest.json')
      ? { ok: true, json: async () => ({ sfxGroups: { cast: ['sfx-spell-fire.ogg'] } }) }
      : { ok: p.endsWith('.ogg'), arrayBuffer: async () => p },
  });
  t.after(realAudio.dispose);
  realAudio.init();
  await realAudio.unlock();
  realAudio.syncEvents(snap);
  realAudio.playLocalCast('fire', false);
  await settle();
  const countAfterLocal = loaded.length;
  assert.equal(countAfterLocal, 1);
  realAudio.syncEvents({
    ...snap, time: 10.1,
    combat: { ...snap.combat, player: { ...snap.combat.player, cooldowns: { q: 14 }, lastCast: { slot: 'q', time: 10.1, element: 'fire' } } },
  });
  await settle();
  assert.equal(loaded.length, countAfterLocal, '本地提前发声后，权威快照确认不得重复播放同一元素音效');
});

test('hud-layout 存在 ResizeObserver 时稳态不重复测高或写样式，audio 同区稳态不重跑群系判定', async t => {
  const prevRO = globalThis.ResizeObserver;
  t.after(() => {
    if (prevRO === undefined) delete globalThis.ResizeObserver;
    else globalThis.ResizeObserver = prevRO;
  });
  const observed = [];
  globalThis.ResizeObserver = class {
    constructor(cb) { this.cb = cb; }
    observe(target) { observed.push(target); }
    disconnect() {}
  };

  const dom = page();
  const { doc, playArea } = dom;
  doc.documentElement = new Element('html');
  let styleSets = 0, rectCalls = 0;
  for (const hostNode of [playArea, doc.documentElement]) {
    hostNode.style.props = new Map();
    hostNode.style.setProperty = (k, v) => {
      if (hostNode === playArea) styleSets++;
      hostNode.style.props.set(k, v);
    };
    hostNode.style.removeProperty = k => hostNode.style.props.delete(k);
  }
  const layout = createHudLayout({ doc });
  t.after(() => layout.dispose());
  const dock = doc.getElementById('v4CombatDock');
  dock.getBoundingClientRect = () => { rectCalls++; return { height: 84 }; };

  const worldSnap = { location: 'world', world: {}, combat: { skills: [], status: [], debuffs: [] } };
  layout.sync(worldSnap);
  assert.equal(rectCalls, 1);
  assert.equal(styleSets, 1);
  assert.equal(playArea.style.props.get('--v4-dock-h'), '84px');
  assert.equal(observed[0], dock);

  for (let i = 0; i < 10; i++) layout.sync(worldSnap);
  assert.equal(rectCalls, 1, '存在 ResizeObserver 时稳态帧不得反复调用 getBoundingClientRect');
  assert.equal(styleSets, 1, '高度未变化时不得重复调用 setProperty');

  let terrainCalls = 0, manifestFetches = 0;
  const ctx = {
    currentTime: 5, sampleRate: 32000, destination: {}, state: 'running',
    createGain: () => ({ gain: { value: 0 }, connect() {}, disconnect() {} }),
    createBufferSource: () => ({ connect() {}, disconnect() {}, start() {}, stop() {} }),
    createBuffer: (_c, l) => ({ length: l, getChannelData: () => new Float32Array(l) }),
    decodeAudioData: async p => p,
  };
  const audio = createAudioSystem({
    createContext: () => ctx,
    terrainAtFn: () => { terrainCalls++; return { biome: 'ashwood' }; },
    seedNumberFn: s => s.length,
    fetchImpl: async url => {
      if (url.endsWith('audio-manifest.json')) {
        manifestFetches++;
        return { ok: true, json: async () => ({ bgm: {}, ambience: {} }) };
      }
      return { ok: false };
    },
  });
  t.after(() => audio.dispose());
  audio.init();
  await audio.unlock();
  const baseAudioSnap = { location: 'world', time: 10, world: { id: 'w1', seed: 's1', x: 20, y: 25, z: 0 }, combat: { enemies: [] } };
  for (let i = 0; i < 5; i++) {
    audio.syncState({ ...baseAudioSnap, world: { ...baseAudioSnap.world, x: 20 + i * 0.2, y: 25 + i * 0.2 } });
  }
  await settle();
  assert.equal(terrainCalls, 1, '同区域位移小于 1.5 时不得每帧重算 terrainAtFn');
  assert.equal(manifestFetches, 1, '音轨目标未变时不得每帧重拉/触发 reconcile');
  audio.syncState({ ...baseAudioSnap, world: { ...baseAudioSnap.world, x: 25, y: 25 } });
  assert.equal(terrainCalls, 2, '跨出缓存半径后应重新测定群系');
});

test('createHpBarsOverlay 静止敌怪连续渲染不重复写入 DOM 样式与类名', t => {
  const dom = page();
  const { doc, hud } = dom;
  new Element('div', hud, 'enemyBadges');
  const scene = mockScene(dom, []);
  scene.canvasRect = { width: 1280, height: 720 };
  scene.project = (x, _y, z) => ({ x: 100 + x * 10, y: 200 - z * 10 });
  const enemy = { id: 'e-idle', kind: 'rusher', x: 5, y: 3, z: 0, hp: 80, maxHp: 100 };
  scene.dynamic = new Map([['e-idle', {
    e: enemy,
    g: { visible: true, scale: { y: 1 }, userData: { isEnemy: true, hp: { position: { y: 2.0 } } } },
  }]]);

  const overlay = createHpBarsOverlay({ doc, scene });
  t.after(() => overlay.dispose());
  const state = { location: 'world', world, combat: { enemies: [enemy] } };
  overlay.sync(1000, state);

  const barRoot = doc.getElementById('v4HpBars').children[0];
  const barFill = barRoot.querySelector('.v4-hp-fill');
  let styleWrites = 0, toggleCalls = 0;
  for (const [obj, prop] of [[barRoot.style, 'left'], [barRoot.style, 'top'], [barFill.style, 'width']]) {
    let current = obj[prop];
    Object.defineProperty(obj, prop, {
      configurable: true,
      get: () => current,
      set: v => { styleWrites++; current = v; },
    });
  }
  const origToggle = barRoot.classList.toggle;
  barRoot.classList.toggle = (...args) => { toggleCalls++; return origToggle(...args); };

  for (let i = 1; i <= 10; i++) overlay.sync(1000 + i * 16, state);
  assert.equal(styleWrites, 0, '位置与血量完全不变时不得重复写入 style 属性');
  assert.equal(toggleCalls, 0, '状态标志未变时不得重复调用 classList.toggle');

  enemy.x = 7;
  enemy.hp = 40;
  overlay.sync(1300, state);
  assert.ok(styleWrites >= 2, '坐标与血量变更后应正常更新对应 style');
  assert.equal(barRoot.style.left, '170px');
  assert.equal(barFill.style.width, '40.00%');
});

test('晋级与深渊增幅交接时圈住焦点及战斗键，场次切换取消长按，销毁场景级联卸载', async t => {
  const dom = page(), { doc, canvas, hud } = dom;
  doc.defaultView = new EventTarget();
  const listeners = new Map(), pointerListeners = new Map(), canvasListeners = new Map();
  doc.addEventListener = (name, fn, capture = false) => {
    const key = name + ':' + capture;
    if (!listeners.has(key)) listeners.set(key, new Set());
    listeners.get(key).add(fn);
  };
  doc.removeEventListener = (name, fn, capture = false) => listeners.get(name + ':' + capture)?.delete(fn);
  canvas.addEventListener = (name, fn, capture = false) => canvasListeners.set(name + capture, fn);
  canvas.removeEventListener = (name, fn, capture = false) => canvasListeners.delete(name + capture);
  const bar = new Element('div', hud, 'magicBar');
  bar.addEventListener = (name, fn) => pointerListeners.set(name, fn);
  bar.removeEventListener = name => pointerListeners.delete(name);
  const q = new Element('button', bar, 'qSkill');
  q.closest = selector => selector === 'button[id$="Skill"]' ? q : Element.prototype.closest.call(q, selector);
  t.mock.method(Element.prototype, 'focus', function () { doc.activeElement = this; });
  const messages = [], actions = [], lifecycle = [];
  const scene = mockScene(dom, []);
  const origRender = scene.render;
  scene.dispose = function (value) {
    assert.equal(this, scene);
    assert.equal(this.render, origRender);
    lifecycle.push('scene');
    return value;
  };
  const audio = { init() {}, playUiTone() {}, syncState() {}, syncEvents() {}, dispose() { lifecycle.push('audio'); },
    isMuted: () => false, getVolume: () => .5 };
  const state = { location: 'world', world: { ...world }, profile: { tier: 0 },
    combat: { player: { borrowed: { skill: { name: '火' } } }, enemies: [] }, mission: { runId: 'a' }, time: 1 };
  const client = mountV4Client({ doc, scene, audio, getState: () => state, showEvent: msg => messages.push(msg),
    post: async (action, data) => { actions.push([action,data]); return { ok: true }; } });
  t.after(client.dispose);
  const key = (code, { up = false, shiftKey = false } = {}) => {
    const e = { code, shiftKey, target: doc.activeElement, preventDefault() {}, stopImmediatePropagation() { this.stopped = true; } };
    for (const capture of [true, false]) for (const fn of listeners.get((up ? 'keyup:' : 'keydown:') + capture) ?? []) {
      fn(e);
      if (e.stopped) return true;
    }
    return false;
  };
  const get = id => doc.getElementById(id);
  canvas.focus();
  const upgrade = { ...state, profile: { tier: 1 } };
  scene.update(upgrade);
  assert.equal(doc.activeElement, get('tierUpgradeDismissBtn'));
  assert.ok(key('Tab', { shiftKey: true }));
  assert.equal(doc.activeElement, get('tierUpgradeDismissBtn'));
  for (const code of ['KeyW','KeyQ','KeyT','KeyV']) assert.ok(key(code) && key(code, { up: true }));
  const abyss = { ...upgrade, mission: { ...state.mission, abyss: true, floor: 1, pendingBoonChoice: ['a','b'] } };
  scene.update(abyss);
  const enabled = get('abyssBoonOverlay').querySelectorAll('button').filter(b => !b.disabled && !b.hidden);
  assert.equal(doc.activeElement, enabled[0]);
  assert.ok(key('Tab', { shiftKey: true }));
  assert.equal(doc.activeElement, enabled.at(-1));
  assert.ok(key('Tab'));
  assert.equal(doc.activeElement, enabled[0]);
  assert.ok(key('KeyW') && key('KeyE') && key('KeyQ', { up: true }));
  scene.update(upgrade);
  assert.equal(doc.activeElement, get('tierUpgradeDismissBtn'));
  assert.ok(key('Escape'));
  assert.equal(doc.activeElement, canvas);

  const training = { ...upgrade, mission: { kind: 'range', runId: 'training' } };
  scene.update(training);
  const pointer = id => ({ pointerId: id, button: 0, target: q, preventDefault() {}, stopImmediatePropagation() {} });
  for (const type of ['pointerup', 'pointercancel']) {
    pointerListeners.get('pointerdown')(pointer(7));
    doc.defaultView.dispatchEvent(Object.assign(new Event(type), { pointerId: 7 }));
    pointerListeners.get('pointerup')(pointer(7));
  }
  assert.equal(actions.length, 0);
  pointerListeners.get('pointerdown')(pointer(8));
  doc.defaultView.dispatchEvent(Object.assign(new Event('pointercancel'), { pointerId: 9 }));
  pointerListeners.get('pointerup')(pointer(8));
  assert.equal(actions.length, 1);
  pointerListeners.get('pointerdown')(pointer(7));
  scene.update({ ...training, mission: { kind: 'range', runId: 'next' } });
  pointerListeners.get('pointerup')(pointer(7));
  assert.equal(actions.length, 1);

  const raf = new Map();
  for (const [name, fn] of [['requestAnimationFrame', cb => { raf.set(41, cb); return 41; }],
    ['cancelAnimationFrame', id => raf.delete(id)]]) {
    const old = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { value: fn, configurable: true });
    t.after(() => old ? Object.defineProperty(globalThis, name, old) : Reflect.deleteProperty(globalThis, name));
  }
  t.mock.timers.enable({ apis: ['setTimeout'] });
  canvasListeners.get('pointerdownfalse')({ button: 0, pointerId: 4, clientX: 20, clientY: 30 });
  assert.equal(raf.size, 1);
  key('KeyV');
  scene.update({ location: 'camp', profile: { tier: 1 } });
  t.mock.timers.tick(700);
  assert.equal(raf.size, 0);
  assert.ok(!messages.some(m => /充能中|过载就绪/.test(m)));
  scene.update(training);
  key('KeyV', { up: true });
  assert.equal(actions.length, 1);
  assert.equal(scene.dispose(42), 42);
  client.dispose();
  await settle();
  assert.deepEqual(lifecycle, ['audio','scene']);
  assert.equal(pointerListeners.size, 0);
  assert.equal(canvasListeners.size, 0);
  assert.ok([...listeners.values()].every(set => set.size === 0));
  assert.equal(get('v4EnvBar'), null);
});

test('靶场成功提示等待切换响应，失败及未执行的并发请求保持安静', async t => {
  const dom = page(), doc = dom.doc;
  const original = Object.getOwnPropertyDescriptor(globalThis, 'document');
  Object.defineProperty(globalThis, 'document', { configurable: true, value: doc });
  t.after(() => original ? Object.defineProperty(globalThis, 'document', original) : Reflect.deleteProperty(globalThis, 'document'));
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const toast = new Element('div', dom.camp, 'workshopToast');
  let ack, busy = false;
  const client = mountV4Client({ doc, scene: mockScene(dom, []), getState: () => ({ location: 'camp' }),
    audio: { init() {}, syncState() {}, syncEvents() {}, dispose() {}, playUiTone() {}, isMuted: () => false, getVolume: () => .5 },
    run: async send => { if (!busy) await send(); },
    post: () => new Promise(resolve => { ack = resolve; }) });
  t.after(client.dispose);
  const enter = () => dom.listeners.get('ashwood:workshop-enter-range')({ detail: { mode: 'equipped' } });
  enter();
  assert.equal(toast.textContent, '');
  ack({ ok: false });
  await settle();
  assert.equal(toast.textContent, '');
  busy = true;
  enter();
  await settle();
  assert.equal(toast.textContent, '');
  busy = false;
  enter();
  ack({ ok: true });
  await settle();
  assert.equal(toast.textContent, '已进入法术靶场');
});

test('窄屏的顶栏和 Boss 血条占连续的自适应网格行，事件层保持独立定位', () => {
  const css = read('public/style.css').toString();
  const narrow = css.slice(css.lastIndexOf('@media (max-width: 760px)'));
  assert.match(narrow, /#worldHud\s*\{[^}]*display:\s*grid;[^}]*grid-template-rows:\s*142px auto auto 1fr;/);
  assert.match(narrow, /\.v4-world-top\s*\{[^}]*grid-area:\s*2 \/ 1;/);
  assert.match(narrow, /#v45EndgameHud\s*\{\s*display:\s*contents/);
  assert.match(narrow, /\.v45-eg-stack\s*\{[^}]*grid-area:\s*3 \/ 1;/);
  const eventStyle = read('public/hud-endgame-v45.mjs').toString();
  assert.match(eventStyle, /\.v45-eg-event \{ position: absolute; top: 50%; left: 50%; transform: translate\(-50%, -50%\)/);
});
