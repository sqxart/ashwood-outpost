import assert from 'node:assert/strict';
import { startTestServer, stopTestChild } from './verify-process.mjs';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import * as THREE from '../public/vendor/three/three.module.js';
import { initAbilityRuntime } from '../ability.mjs';
import { createLocalSimEngine } from '../public/local-sim-core.mjs';
import { LOCAL_ACTIONS, createLocalSimTransport } from '../public/local-sim-transport.mjs';
import { createVfxEngine } from '../public/vfx/vfx-manager.mjs';
import { createEffectsView } from '../public/layer-effects.mjs';
import { createModelBudgetQueue } from '../public/model-budget-queue.mjs';
import { createPreviewCard } from '../public/hub-diorama.mjs';
import { mountV4Client } from '../public/v4-client-boot.mjs';
import { canResearch, spellTier } from '../src/economy.mjs';
import { GENERATOR_VERSION_V4 } from '../src/generator.mjs';
import { MemoryStore } from '../src/memory-store.mjs';
import { isMission } from '../src/missions.mjs';
import { registerAbyssSystem } from '../src/abyss-spiral.mjs';
import { registerRelicEffectsSystem } from '../src/relic-effects.mjs';
import { clearSimSystems, listSimSystems } from '../src/sim-hooks.mjs';
import { encodeSnapshot, findSnapshot, snapshotGeneration } from '../src/snapshot-encoder.mjs';
import { encodeSpellShareCode, normalizeSharedSpell } from '../src/spell-share.mjs';
import { checkBuiltinIntent } from '../coding-agent.mjs';
import { revertLocalStationProtocol } from '../src/station-evolution.mjs';
import { setTrialManuals } from '../src/trial-manuals.mjs';
import { StreamingWorld, registerWorldSystems, setWorldFixtures } from '../src/world.mjs';
import { damage, resolveSkillElement, stepWorld } from '../world.mjs';

const seedSpells = JSON.parse(readFileSync(new URL('../fixtures/seed-spells.json', import.meta.url), 'utf8'));
const trialManuals = JSON.parse(readFileSync(new URL('../fixtures/trial-manuals.json', import.meta.url), 'utf8'));

function createSimpleGame(t, options = {}) {
  clearSimSystems();
  registerWorldSystems();
  t.after(clearSimSystems);
  setWorldFixtures({ library: seedSpells, seedSpells });
  setTrialManuals(trialManuals);
  initAbilityRuntime({ seedSpells });
  const store = new MemoryStore();
  const game = new StreamingWorld(store, { startTier: 0, warmInspections: false, ...options });
  t.after(() => {
    game.cancelInspections();
    store.close?.();
  });
  return { store, game };
}

test('分享码导入入库去重，新号靶场试放零污染存档与档案', async t => {
  const { store, game } = createSimpleGame(t);
  const sampleSpell = {
    ...seedSpells[0],
    name: '胶水测试飞矢',
    description: '用于集成校验的测试法术',
  };
  const code = encodeSpellShareCode(sampleSpell);
  const first = game.importSharedSpell(code);
  assert.equal(first.duplicate, false);
  assert.equal(first.entry.name, '胶水测试飞矢');
  const second = game.importSharedSpell(code);
  assert.equal(second.duplicate, true);
  assert.equal(second.entry.id, first.entry.id);
  assert.equal(store.library().filter(s => s.name === '胶水测试飞矢').length, 1);

  assert.throws(() => game.importSharedSpell('AW1:broken.00000000'), /格式错误|校验失败/);

  // 新号（Tier 0、未觉醒）进靶场应可在 Q 槽施放且完全不修改真实存档与 profile
  assert.equal(game.profile.state.tier, 0);
  assert.equal(Boolean(game.profile.state.sparkAwakened), false);
  const worldsBefore = store.worlds().map(w => w.id);
  const rangeInfo = game.enterTrialRange(first.entry.id);
  assert.equal(rangeInfo.trialSpellId, first.entry.id);
  assert.equal(game.save(), false, '瞬态靶场不得写入 store');
  assert.deepEqual(store.worlds().map(w => w.id), worldsBefore, '靶场不得新建持久世界行');

  const snap = game.snapshot();
  assert.equal(snap.location, 'world');
  assert.equal(snap.mission?.kind, 'range');
  assert.equal(snap.profile?.sparkAwakened, true, '靶场快照副本应放行 Q 槽');
  assert.equal(Boolean(game.profile.state.sparkAwakened), false, '真实 profile 不得被靶场改写');
  assert.equal(snap.combat?.skills?.some(s => s.slot === 'q' && s.id === first.entry.id), true);

  // 施放一次试用法术并步进，验证击中木桩及不产生战利品
  const salvageBefore = game.profile.state.salvage;
  const castOk = game.cast('q', { x: 16, y: 13, z: 0 });
  assert.equal(castOk, true);
  for (let i = 0; i < 30; i++) game.tick(1 / 30);
  const midSnap = game.snapshot();
  assert.ok(midSnap.combat.enemies.some(e => e.rangeDummy && e.hp < e.maxHp), '靶场木桩应真实承受试放法术伤害');
  assert.equal(game.profile.state.salvage, salvageBefore, '靶场不得刷出残骸奖励');

  // 击倒主木桩后自动复活
  const dummyA = game.runtime.enemies.find(e => e.id === 'range-dummy-a');
  dummyA.hp = 0;
  for (let i = 0; i < 45; i++) game.tick(1 / 30);
  const respawned = game.runtime.enemies.find(e => e.id === 'range-dummy-a');
  assert.ok(respawned && respawned.hp === respawned.maxHp, '被击倒的靶场木桩应自动满血复活');

  // 退出靶场返回据点，状态干净还原
  game.camp();
  const backSnap = game.snapshot();
  assert.equal(backSnap.location, 'camp');
  assert.equal(Boolean(backSnap.profile?.sparkAwakened), false);
  assert.deepEqual(store.worlds().map(w => w.id), worldsBefore);
});

test('local-sim-core、worker 静态导入顺序与 transport 契约保持完整', async t => {
  clearSimSystems();
  t.after(clearSimSystems);
  for (const action of ['spell-share', 'event-choice', 'trial-range']) {
    assert.ok(LOCAL_ACTIONS.has(action), `LOCAL_ACTIONS 缺少 ${action}`);
  }
  const workerSrc = readFileSync(new URL('../public/local-sim-worker.mjs', import.meta.url), 'utf8');
  const lines = workerSrc.split(/\r?\n/);
  assert.match(lines[0], /^import\s+/);
  assert.match(lines[1], /^import\s+/);
  assert.match(lines[2], /^import\s+/);
  assert.doesNotMatch(lines[3], /^import\s+/);

  const engine = createLocalSimEngine({
    registerWorldSystems, StreamingWorld, MemoryStore, encodeSnapshot, findSnapshot,
    snapshotGeneration, initAbilityRuntime, setWorldFixtures, setTrialManuals, isMission,
    GENERATOR_VERSION_V4, revertLocalStationProtocol, canResearch, spellTier, resolveSkillElement,
  }, { startTier: 3 });
  t.after(() => engine.dispose());
  engine.init({ fixtures: { library: seedSpells, seedSpells, trialManuals } });

  const shareCode = encodeSpellShareCode({ ...seedSpells[0], name: '本地核心导入法术' });
  const shareRes = await engine.handleAction('spell-share', { code: shareCode });
  assert.equal(shareRes.archiveDirty, true);
  assert.equal(shareRes.body.ok, true);
  assert.equal(shareRes.body.entry.name, '本地核心导入法术');

  const enterRange = await engine.handleAction('trial-range', { skillId: shareRes.body.entry.id });
  assert.equal(enterRange.archiveDirty, false, '进靶场不得标脏本地存档');
  assert.equal(enterRange.body.location, 'world');

  const exitRange = await engine.handleAction('trial-range', { action: 'exit' });
  assert.equal(exitRange.archiveDirty, false, '退靶场不得标脏本地存档');
  assert.equal(exitRange.body.location, 'camp');

  await engine.handleAction('equip', { id: seedSpells[0].id, slot: 'q' });
  await engine.handleAction('equip', { id: shareRes.body.entry.id, slot: 'e' });
  const enterEquipped = await engine.handleAction('trial-range', { mode: 'equipped' });
  assert.equal(enterEquipped.archiveDirty, false);
  assert.equal(enterEquipped.body.mode, 'equipped');
  assert.equal(enterEquipped.body.trialSpellCount, 2);
  const rangeSnap = engine.snapshotPayload();
  assert.equal(rangeSnap.mission?.trialRangeMode, 'equipped');
  assert.deepEqual(rangeSnap.combat?.skills?.map(s => s.slot), ['q', 'e']);
  await engine.handleAction('trial-range', { action: 'exit' });

  // transport 默认不配置 onArchive
  let sawArchive = false;
  class StubWorker {
    postMessage(msg) {
      if (msg.type === 'init') queueMicrotask(() => this.onmessage?.({ data: { type: 'ready', requestId: msg.requestId, state: {}, generation: 1 } }));
    }
    terminate() {}
  }
  const transport = createLocalSimTransport({ WorkerImpl: StubWorker });
  await transport.start();
  transport.stop();
  assert.equal(sawArchive, false);
});

test('vfx-manager 对齐 Track A 飘字参数并完成 5 批预热与零泄漏释放', async () => {
  const scene = new THREE.Scene();
  const engine = createVfxEngine({ THREE, scene });
  const compiled = [];
  const mockRenderer = { async compileAsync(obj) { compiled.push(obj); } };
  const cam = new THREE.PerspectiveCamera();

  await engine.warmupShaders(mockRenderer, cam, scene);
  assert.equal(compiled.length, 5);
  assert.equal(compiled[0].children.length, 0);

  engine.update || engine.syncSnapshot({ scene, spellMeshes: new Map(), dynamic: new Map() }, {
    time: 1.0,
    world: { x: 0, y: 0, z: 0 },
    combat: {
      effects: [
        { id: 'hit-break', kind: 'hit', x: 1, y: 1, z: 0, amount: 42, element: 'ice', shatter: true, wardBroken: true },
        { id: 'res-boss', kind: 'resonance', x: 2, y: 2, z: 0, element: 'space', until: 1.5 },
      ],
    },
  });
  assert.ok(engine.floatingNumbers.activeNumberCount >= 2);
  engine.dispose();
  assert.equal(engine.floatingNumbers.activeNumberCount, 0);
});

test('v4-client-boot 薄挂载 Boss 互斥、工坊事件桥接、ESC 捕获与完整卸载', async () => {
  const docListeners = new Map();
  const elements = new Map();
  class MiniNode {
    constructor(tag) {
      this.tagName = tag.toUpperCase();
      this.id = '';
      this.className = '';
      this.children = [];
      this.parentElement = null;
      this.parentNode = null;
      this.dataset = {};
      this.style = { setProperty() {} };
      this.attributes = new Map();
      this.classList = {
        _set: new Set(),
        toggle: (k, force) => {
          const on = force === undefined ? !this.classList._set.has(k) : Boolean(force);
          if (on) this.classList._set.add(k); else this.classList._set.delete(k);
        },
      };
      this.listeners = new Map();
      this.hidden = false;
      this.textContent = '';
    }
    setAttribute(k, v) { this.attributes.set(k, String(v)); }
    getAttribute(k) { return this.attributes.get(k) ?? null; }
    append(...nodes) {
      for (const n of nodes) {
        if (!n || typeof n === 'string') continue;
        n.parentElement = n.parentNode = this;
        this.children.push(n);
        if (n.id) elements.set(n.id, n);
      }
    }
    appendChild(n) { this.append(n); return n; }
    replaceChildren(...nodes) { this.children.length = 0; this.append(...nodes); }
    insertBefore(n) { this.append(n); return n; }
    remove() {
      if (this.parentElement) {
        const i = this.parentElement.children.indexOf(this);
        if (i >= 0) this.parentElement.children.splice(i, 1);
      }
    }
    closest() { return null; }
    querySelector(sel) {
      if (sel.startsWith('.')) {
        const cls = sel.slice(1);
        return findNode(this, n => String(n.className).split(/\s+/).includes(cls));
      }
      return null;
    }
    querySelectorAll() { return []; }
    addEventListener(type, fn, opts) {
      if (!this.listeners.has(type)) this.listeners.set(type, []);
      this.listeners.get(type).push({ fn, capture: Boolean(opts) });
    }
    removeEventListener(type, fn, opts) {
      const list = this.listeners.get(type);
      if (!list) return;
      const cap = Boolean(opts);
      this.listeners.set(type, list.filter(x => !(x.fn === fn && x.capture === cap)));
    }
    click() {
      this.onclick?.();
      for (const item of this.listeners.get('click') ?? []) item.fn({ target: this });
    }
    focus() {}
  }
  function findNode(root, pred) {
    if (pred(root)) return root;
    for (const c of root.children) {
      const hit = findNode(c, pred);
      if (hit) return hit;
    }
    return null;
  }
  const body = new MiniNode('body');
  const worldHud = new MiniNode('div'); worldHud.id = 'worldHud';
  const worldCanvas = new MiniNode('canvas'); worldCanvas.id = 'worldCanvas';
  const shareStatus = new MiniNode('p'); shareStatus.id = 'shareCodeStatus';
  body.append(worldHud, worldCanvas, shareStatus);
  elements.set('worldHud', worldHud);
  elements.set('worldCanvas', worldCanvas);
  elements.set('shareCodeStatus', shareStatus);

  const doc = {
    body,
    head: body,
    documentElement: body,
    createElement: tag => new MiniNode(tag),
    getElementById: id => findNode(body, n => n.id === id) ?? null,
    querySelector: sel => sel.startsWith('#') ? doc.getElementById(sel.slice(1)) : body.querySelector(sel),
    querySelectorAll: () => [],
    addEventListener: (type, fn, opts) => {
      if (!docListeners.has(type)) docListeners.set(type, []);
      docListeners.get(type).push({ fn, capture: Boolean(opts) });
    },
    removeEventListener: (type, fn, opts) => {
      const list = docListeners.get(type);
      if (!list) return;
      const cap = Boolean(opts);
      docListeners.set(type, list.filter(x => !(x.fn === fn && x.capture === cap)));
    },
  };

  const posted = [];
  let bubbleEscapeHits = 0;
  doc.addEventListener('keydown', e => { if (e.code === 'Escape') bubbleEscapeHits++; }, false);

  const client = mountV4Client({
    doc,
    scene: { update() {}, render() {}, ground: () => null },
    getState: () => null,
    post: async (action, data) => { posted.push({ action, data }); return { ok: true }; },
    clearInput: () => {},
    showEvent: () => {},
    isWorkshopVisible: () => true,
    isModalOpen: () => false,
    audio: {
      init() {}, playUiTone() {}, syncState() {}, syncEvents() {}, dispose() {},
      isMuted: () => false, setMuted() {}, getVolume: () => 1, setVolume() {},
    },
  });

  // 1. Boss 存在时旧 bossBar 必须隐藏，Track C endgameHud 展示阶段条与事件弹窗
  client.sync({
    location: 'world',
    time: 12,
    world: { x: 10, y: 10, z: 0, hp: 100, maxHp: 100 },
    mission: {
      id: 'ABYSS', kind: 'abyss', runId: 'r1',
      pendingEvent: {
        id: 'ev-1', title: '血契祭坛', subtitle: '选择代价',
        choices: [{ id: 'c1', label: '献祭生命' }],
      },
    },
    relics: { setBonuses: [{ school: 'blade-dance', label: '剑舞', count: 2, activeTier: 2 }] },
    combat: {
      boss: { id: 'b1', name: '深渊巨卫', hp: 180, maxHp: 300, phase: 2, maxPhases: 3, shield: 40, maxShield: 40, staggerWindow: 4.5 },
      enemies: [{ id: 'b1', boss: true, name: '深渊巨卫', hp: 180, maxHp: 300 }],
      player: {},
    },
  });

  assert.equal(doc.getElementById('bossBarHud').hidden, true, '新 Boss 顶栏生效时旧 bossBar 须隐藏');
  const eventPanel = doc.getElementById('v45EndgameHud').querySelector('.v45-eg-event');
  assert.equal(eventPanel.hidden, false);

  // 2. ESC 捕获阶段应直接暂收事件弹窗并阻止冒泡打开 helpDialog
  let stopped = false, prevented = false;
  for (const item of docListeners.get('keydown') ?? []) {
    if (item.capture) item.fn({
      code: 'Escape', repeat: false, target: body,
      preventDefault() { prevented = true; },
      stopImmediatePropagation() { stopped = true; },
    });
  }
  assert.equal(prevented, true);
  assert.equal(stopped, true);
  assert.equal(eventPanel.hidden, true);
  assert.equal(bubbleEscapeHits, 0);

  // 3. 工坊导入分享码与进靶场事件触发后端请求（战斗世界拦截，据点放行）
  for (const item of docListeners.get('ashwood:workshop-enter-range') ?? []) {
    item.fn({ detail: { skill: { id: 'seed-fire' } } });
  }
  await new Promise(r => setTimeout(r, 10));
  assert.equal(posted.some(p => p.action === 'trial-range'), false, '非靶场探索世界中应阻止进入靶场');
  client.sync({ location: 'camp', mission: null, profile: {}, combat: { enemies: [], player: {} } });
  for (const item of docListeners.get('ashwood:workshop-import-share') ?? []) {
    item.fn({ detail: { code: 'AW1:test', spell: { name: '试炼火球' } } });
  }
  for (const item of docListeners.get('ashwood:workshop-enter-range') ?? []) {
    item.fn({ detail: { skill: { id: 'seed-fire' } } });
  }
  await new Promise(r => setTimeout(r, 15));
  assert.ok(posted.some(p => p.action === 'spell-share'));
  assert.ok(posted.some(p => p.action === 'trial-range' && p.data.skillId === 'seed-fire'));

  client.dispose();
  assert.equal(docListeners.get('ashwood:workshop-import-share').length, 0);
  assert.equal(docListeners.get('ashwood:workshop-enter-range').length, 0);
  assert.equal(doc.getElementById('v45EndgameHud'), null);
});

test('server.mjs 补齐 /shared/spell-share.mjs、/sim 白名单及 spell-share / trial-range / event-choice 接口', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'ashwood-v45-glue-'));
  const { child, base } = await startTestServer(dir, { ASHWOOD_START_TIER: '0' });
  t.after(async () => {
    await stopTestChild(child);
    rmSync(dir, { recursive: true, force: true });
  });

  for (const path of ['/shared/spell-share.mjs', '/sim/src/spell-share.mjs', '/sim/src/abyss-boss-phases.mjs', '/sim/src/relic-sets.mjs', '/sim/src/rogue-events.mjs']) {
    const r = await fetch(base + path);
    assert.equal(r.status, 200, `${path} 应可正常拉取`);
  }

  const shareCode = encodeSpellShareCode({ ...seedSpells[0], name: '服务联调火弹' });
  const imported = await fetch(base + '/api/spell-share', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ code: shareCode }),
  });
  assert.equal(imported.status, 200);
  const importedJson = await imported.json();
  assert.equal(importedJson.ok, true);
  assert.equal(importedJson.entry.name, '服务联调火弹');

  const entered = await fetch(base + '/api/trial-range', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ skillId: importedJson.entry.id }),
  });
  assert.equal(entered.status, 200);
  const stateSnap = await (await fetch(base + '/api/state')).json();
  assert.equal(stateSnap.location, 'world');
  assert.equal(stateSnap.mission?.kind, 'range');
  assert.equal(stateSnap.profile?.sparkAwakened, true);

  const exited = await fetch(base + '/api/trial-range', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'exit' }),
  });
  assert.equal(exited.status, 200);
  const campSnap = await (await fetch(base + '/api/state')).json();
  assert.equal(campSnap.location, 'camp');
  assert.equal(Boolean(campSnap.profile?.sparkAwakened), false);

  const badEvent = await fetch(base + '/api/event-choice', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ choiceId: 'none' }),
  });
  assert.equal(badEvent.status, 400);
});

test('P1 回归：recordSkill 落盘失败回滚、靶场零脏写、分享语法/空间版本去重', async t => {
  const { store, game } = createSimpleGame(t, { emptyLibrary: true });
  const origSave = store.saveLibrary.bind(store);
  store.saveLibrary = () => { throw new Error('mock disk full'); };
  assert.throws(() => game.recordSkill({ ...seedSpells[0], id: 'fail-spell' }), /mock disk full/);
  assert.equal(game.library.some(s => s.id === 'fail-spell'), false, 'saveLibrary 失败后不得残留内存条目');
  store.saveLibrary = origSave;

  // 语法错分享码必须被 QuickJS 编译检验拒收，且不同 spaceVersion 不互去重
  const brokenCode = encodeSpellShareCode({ ...seedSpells[0], source: 'function step(v,e,m){ return {ops:[{type:"marker",tag:"x"} }; }' });
  assert.throws(() => game.importSharedSpell(brokenCode));
  const v1Code = encodeSpellShareCode({ ...seedSpells[0], name: '版本分化炎弹', spaceVersion: 1 });
  const v2Code = encodeSpellShareCode({ ...seedSpells[0], name: '版本分化炎弹', spaceVersion: 2 });
  const r1 = game.importSharedSpell(v1Code);
  const r2 = game.importSharedSpell(v2Code);
  assert.equal(r1.duplicate, false);
  assert.equal(r2.duplicate, false);
  assert.notEqual(r1.entry.id, r2.entry.id);

  // Worker 核心：靶场时 inDurableWorld 为 false，且退出靶场 camp/save 不标脏
  const engine = createLocalSimEngine({
    registerWorldSystems, StreamingWorld, MemoryStore, encodeSnapshot, findSnapshot,
    snapshotGeneration, initAbilityRuntime, setWorldFixtures, setTrialManuals, isMission,
    GENERATOR_VERSION_V4, revertLocalStationProtocol, canResearch, spellTier, resolveSkillElement,
  }, { startTier: 0 });
  t.after(() => engine.dispose());
  engine.init({ fixtures: { library: seedSpells, seedSpells, trialManuals } });
  await engine.handleAction('trial-range', { skillId: seedSpells[0].id });
  assert.equal(engine.inWorld, true);
  assert.equal(engine.inDurableWorld, false);
  assert.equal((await engine.handleAction('cast', { slot: 'q', target: { x: 16, y: 13, z: 0 } })).archiveDirty, false);
  assert.equal((await engine.handleAction('save')).archiveDirty, false);
  assert.equal((await engine.handleAction('camp')).archiveDirty, false);
  assert.equal(engine.inWorld, false);
});

test('P1 回归：深渊 Boss 切阶段不误耗新破招窗、纯盾共鸣打断；铁壁免烧 Aegis 与高台防二次叠乘', t => {
  clearSimSystems();
  registerAbyssSystem();
  registerRelicEffectsSystem();
  t.after(clearSimSystems);

  const store = new MemoryStore();
  const game = new StreamingWorld(store, { startTier: 4, warmInspections: false });
  game.setDifficulty('standard');
  t.after(() => { game.cancelInspections(); store.close?.(); });
  game.startMission('ABYSS', { seed: 'p1-boss-shield-fix', adaptive: false });
  for (let floor = 2; floor <= 5; floor++) {
    for (const enemy of game.runtime.enemies) enemy.hp = 0;
    game.tick(1 / 30);
    const door = game.runtime.props.find(p => p.portal);
    Object.assign(game.runtime.player, { x: door.x, y: door.y + 1, z: door.z, surfaceId: door.surfaceId, layer: door.layer });
    game.activate();
  }
  const w = game.runtime;
  const boss = w.enemies.find(e => e.boss);
  assert.ok(boss);
  // 模拟一记过载攻击把 Boss 从满血打跨 65% 进入二阶段：不得当场秒破刚开的二阶段护盾与破招窗
  damage(w, boss, boss.maxHp * 0.40, { team: 'hero', overcharged: true });
  assert.equal(boss.phase, 2);
  assert.ok(boss.shield > 0, '二阶段新护盾应在场');
  assert.ok(boss.bossState.staggerWindowUntil > w.time, '二阶段 5 秒破招窗不应被跨阶段击杀伤顺带耗尽');
  assert.equal(boss.bossState.interruptedCount, 0);

  // 纯护盾吸收的异系共鸣脉冲步进应能识别并破招
  boss.shield = Math.max(boss.shield, 200);
  boss.shieldUntil = w.time + 10;
  boss.bossState.observedShield = boss.shield;
  w.effects.push({
    id: 'fx-res-p1', kind: 'resonance', x: boss.x, y: boss.y, z: boss.z ?? 0,
    surfaceId: boss.surfaceId, radius: 3.5, pair: 'fire+ice', until: w.time + 0.8,
  });
  boss.shield -= 12;
  stepWorld(w, { paused: false }, 1 / 30);
  assert.equal(boss.bossState.interruptedCount, 1, '护盾未击穿时的共鸣扣盾也应打断破招窗');

  // 铁壁四件 + Titan Aegis：10% 减伤后玩家本应存活，不退化也不浪费 Aegis 45s 冷却
  const p = w.player;
  p.bonuses = {
    ...(p.bonuses || {}),
    shieldCapBonus: 0,
    equippedRelicIds: ['titan-aegis-heart'],
    setBonuses: [{ school: 'bastion-counter', activeTier: 4 }],
  };
  p.hp = 8;
  p.shield = 20;
  p.shieldUntil = w.time + 20;
  p.invulnerable = 0;
  stepWorld(w, { paused: false }, 1 / 30);
  damage(w, p, 29, { team: 'enemy', scaledDamage: true }); // 29*0.9=26.1 -> 扣完20盾剩6.1 < 8 HP -> 幸存 HP≈1.9，且不消耗 Aegis
  assert.ok(p.hp > 1.5 && p.hp < 2.5, '铁壁 10% 减伤应正确挽救玩家到约 1.9 HP');
  assert.equal(w.ext.relicRuntime.aegisUntil || 0, 0, '减伤已保命时不得误烧泰坦圣盾冷却');

  // 高台 14% 增伤对失衡目标（1.35x）不再二次乘以 1.35x
  p.bonuses.setBonuses = [{ school: 'highground-knock', activeTier: 2 }];
  p.z = 3;
  const dummy = { id: 'hg-test', kind: 'rusher', x: p.x + 1, y: p.y, z: 0, surfaceId: p.surfaceId, hp: 500, maxHp: 500, staggerUntil: w.time + 5 };
  w.enemies.push(dummy);
  damage(w, dummy, 10, { team: 'hero' });
  // 外层伤害 10 * 1.35 = 13.5，高台 14% 追加净值应为 13.5 * 0.14 = 1.89，总扣血 15.39
  assert.ok(Math.abs((500 - dummy.hp) - 15.39) < 1e-6, `期望总伤 15.39，实际 ${500 - dummy.hp}`);
});

test('P1 回归：model-budget-queue 按渲染器隔离、hub-diorama 零热回流、HDR 预热与事件/靶场按键门禁', async t => {
  // 1. model-budget-queue WeakMap 按 renderer 隔离 + invalidateRendererTextures
  const warmed = [];
  const rA = { initTexture(tex) { warmed.push(['A', tex]); } };
  const rB = { initTexture(tex) { warmed.push(['B', tex]); } };
  const tex1 = { isTexture: true };
  const queue = createModelBudgetQueue({ framePaced: true });
  queue.registerDriver(Symbol('rA'), rA);
  const waitA = queue.prewarmTextureBatch([tex1], { renderer: rA });
  queue.flushFrame({ renderer: rA });
  await waitA;
  assert.equal(warmed.length, 1);
  // 同一贴图切换到 rB 必须重新上传一次，而不因全局变量被跳过
  const waitB = queue.prewarmTextureBatch([tex1], { renderer: rB });
  queue.flushFrame({ renderer: rB });
  await waitB;
  assert.equal(warmed.length, 2);
  queue.invalidateRendererTextures(rA);
  assert.equal(queue.enqueueTextures([tex1], { renderer: rA }), 1);

  // 2. hub-diorama 使用 ResizeObserver 缓存尺寸，render() 与热 sync() 不触发 getBoundingClientRect()
  let rectCalls = 0;
  let roCallback = null;
  const prevRo = globalThis.ResizeObserver;
  globalThis.ResizeObserver = class {
    constructor(cb) { roCallback = cb; }
    observe() {}
    disconnect() {}
  };
  t.after(() => { globalThis.ResizeObserver = prevRo; });
  const parent = {
    children: [],
    insertBefore(n) { this.children.push(n); },
  };
  const node = () => ({
    style: {},
    classList: { toggle() {} },
    setAttribute() {},
    closest: () => null,
    checkVisibility: () => true,
    append() {},
    remove() {},
    getBoundingClientRect() { rectCalls++; return { width: 240, height: 180 }; },
  });
  const dioramaCard = createPreviewCard({
    doc: { createElement: node },
    scene: { setViewHost() {}, registerSubView(_id, fn) { this._renderFn = fn; }, restoreWorldHost() {} },
    parent,
    id: 'hub-diorama',
    title: 'TEST',
    buildScene() { return { scene: { traverse() {} }, camera: { aspect: 1, updateProjectionMatrix() {} }, select() {}, animate() {} }; },
  });
  roCallback?.([{ contentRect: { width: 240, height: 180 } }]);
  dioramaCard.sync(true, 'T1', 'balanced');
  dioramaCard.sync(true, 'T1', 'balanced');
  assert.equal(rectCalls, 0, 'ResizeObserver 生效后 sync() 与 render() 不得调用 getBoundingClientRect()');
  dioramaCard.dispose();

  // 3. layer-effects warmupVfxShaders 在非 low 画质同步切到 composer.renderTarget1 后还原
  const rtLog = [];
  const mainTarget = { name: 'hdr1' };
  const fakeRenderer = {
    currentTarget: null,
    getRenderTarget() { return this.currentTarget; },
    setRenderTarget(rt) { this.currentTarget = rt; rtLog.push(rt); },
    async compileAsync() { rtLog.push({ compiledOn: this.currentTarget }); },
  };
  const view = createEffectsView({ THREE });
  const fakeScene = {
    ...view,
    renderer: fakeRenderer,
    camera: new THREE.PerspectiveCamera(),
    scene: new THREE.Scene(),
    postPipeline: { quality: 'high', composer: { renderTarget1: mainTarget } },
    initLayerResources() {},
  };
  await fakeScene.warmupVfxShaders();
  assert.equal(rtLog[0], mainTarget);
  assert.equal(fakeRenderer.currentTarget, null, '预热启动后须立即还原原 renderTarget');
  assert.ok(rtLog.some(item => item?.compiledOn === mainTarget));
  fakeScene.__vfxEngine?.dispose();

  // 4. v4-client-boot 靶场单入口 Q（#qSkill + KeyQ 不双发）& 事件卡阻断 WASD
  const docListeners = new Map(), magicListeners = new Map();
  class Node {
    constructor(tag, id = '') {
      this.tagName = tag.toUpperCase(); this.id = id; this.className = ''; this.children = [];
      this.dataset = {}; this.style = { setProperty() {} }; this.attributes = new Map();
      this.hidden = false; this.disabled = false; this.textContent = '';
      this.classList = { toggle() {} };
    }
    setAttribute(k, v) { this.attributes.set(k, String(v)); }
    getAttribute(k) { return this.attributes.get(k) ?? null; }
    append(...ns) { for (const n of ns) if (n && typeof n !== 'string') { n.parentElement = n.parentNode = this; this.children.push(n); } }
    appendChild(n) { this.append(n); return n; }
    replaceChildren(...ns) { this.children.length = 0; this.append(...ns); }
    insertBefore(n) { this.append(n); return n; }
    remove() { const i = this.parentElement?.children.indexOf(this) ?? -1; if (i >= 0) this.parentElement.children.splice(i, 1); }
    closest(sel) {
      let cur = this;
      while (cur) {
        if (sel.startsWith('#') && cur.id === sel.slice(1)) return cur;
        if (sel.startsWith('.') && String(cur.className).split(/\s+/).includes(sel.slice(1))) return cur;
        if (sel === 'button[id$="Skill"]' && cur.tagName === 'BUTTON' && cur.id.endsWith('Skill')) return cur;
        cur = cur.parentElement;
      }
      return null;
    }
    querySelector(sel) {
      const q = [this];
      while (q.length) {
        const n = q.shift();
        if (sel.startsWith('.') && String(n.className).split(/\s+/).includes(sel.slice(1))) return n;
        if (sel.startsWith('#') && n.id === sel.slice(1)) return n;
        q.push(...n.children);
      }
      return null;
    }
    querySelectorAll(sel) {
      const out = [], q = [this];
      while (q.length) {
        const n = q.shift();
        if ((sel === 'button' && n.tagName === 'BUTTON') || (sel.startsWith('.') && String(n.className).split(/\s+/).includes(sel.slice(1)))) out.push(n);
        q.push(...n.children);
      }
      return out;
    }
    addEventListener(t, fn, o) {
      const map = this.id === 'magicBar' ? magicListeners : docListeners;
      if (!map.has(t)) map.set(t, []);
      map.get(t).push({ fn, capture: Boolean(o) });
    }
    removeEventListener(t, fn, o) {
      const map = this.id === 'magicBar' ? magicListeners : docListeners;
      if (!map.has(t)) return;
      map.set(t, map.get(t).filter(x => !(x.fn === fn && x.capture === Boolean(o))));
    }
    click() { this.onclick?.(); for (const x of (this.listeners?.get?.('click') ?? [])) x.fn({ target: this }); }
    focus() {}
  }
  const bodyNode = new Node('body');
  const worldHudNode = new Node('div', 'worldHud');
  const magicBarNode = new Node('div', 'magicBar');
  const qSkillNode = new Node('button', 'qSkill');
  magicBarNode.append(qSkillNode);
  bodyNode.append(worldHudNode, magicBarNode, new Node('canvas', 'worldCanvas'));
  const miniDoc = {
    body: bodyNode, head: bodyNode, documentElement: bodyNode, activeElement: null,
    createElement: tag => new Node(tag),
    getElementById: id => bodyNode.querySelector('#' + id),
    querySelector: s => bodyNode.querySelector(s),
    querySelectorAll: () => [],
    addEventListener: (t, fn, o) => { if (!docListeners.has(t)) docListeners.set(t, []); docListeners.get(t).push({ fn, capture: Boolean(o) }); },
    removeEventListener: (t, fn, o) => { if (!docListeners.has(t)) return; docListeners.set(t, docListeners.get(t).filter(x => !(x.fn === fn && x.capture === Boolean(o)))); },
  };
  let appLegacyCasts = 0;
  const posted = [];
  const client = mountV4Client({
    doc: miniDoc,
    scene: { update() {}, render() {}, ground: () => ({ x: 16, y: 13, z: 0 }) },
    getState: () => null,
    post: async (action, data) => { posted.push({ action, data }); return { ok: true }; },
    clearInput: () => {},
    showEvent: () => {},
    isWorkshopVisible: () => false,
    isModalOpen: () => false,
    audio: { init() {}, playUiTone() {}, playLocalCast() {}, syncState() {}, syncEvents() {}, dispose() {}, isMuted: () => false, setMuted() {}, getVolume: () => 1, setVolume() {} },
  });
  client.sync({
    location: 'world', time: 1,
    world: { x: 16, y: 20, z: 0, hp: 100, maxHp: 100, mana: 80, maxMana: 80 },
    mission: { id: 'RANGE', kind: 'range', trialSpellName: '试火' },
    combat: { skills: [{ id: 'seed-fire', slot: 'q', manaCost: 10, element: 'fire' }], enemies: [], player: { cooldowns: {} } },
  });
  // 模拟旧 app.mjs 的 KeyQ / #qSkill 气泡处理器，验证捕获拦截后不会触发第二次施法
  const dispatchCaptured = (list, event) => {
    for (const item of list) {
      if (item.capture) {
        item.fn(event);
        if (event.stopped) return;
      }
    }
    appLegacyCasts++;
  };
  const mkEvt = extra => ({ button: 0, detail: 1, target: qSkillNode, stopped: false, preventDefault() {}, stopImmediatePropagation() { this.stopped = true; }, ...extra });
  dispatchCaptured(magicListeners.get('pointerdown') ?? [], mkEvt({}));
  dispatchCaptured(magicListeners.get('pointerup') ?? [], mkEvt({}));
  dispatchCaptured(docListeners.get('keydown') ?? [], mkEvt({ code: 'KeyQ', target: bodyNode }));
  dispatchCaptured(docListeners.get('keyup') ?? [], mkEvt({ code: 'KeyQ', target: bodyNode }));
  assert.equal(posted.filter(p => p.action === 'cast').length, 2, '各触发 1 次（共 2 次），严禁双发');
  assert.equal(appLegacyCasts, 0, '捕获层应阻止到达旧 app.mjs 造成重复施法');

  // 打开事件卡后 KeyW 移动键与 KeyQ 须被拦截
  client.sync({
    location: 'world', time: 2,
    world: { x: 10, y: 10, z: 0, hp: 100, maxHp: 100 },
    mission: { id: 'ABYSS', kind: 'abyss', runId: 'r2', pendingEvent: { id: 'ev-block', title: '事件', subtitle: 's', choices: [{ id: 'c1', label: 'A' }] } },
    combat: { enemies: [], player: {} },
  });
  const wasdEvt = mkEvt({ code: 'KeyW', target: bodyNode });
  dispatchCaptured(docListeners.get('keydown') ?? [], wasdEvt);
  assert.equal(wasdEvt.stopped, true, '事件弹窗打开时 WASD 移动按键必须被捕获阻止');

  // 事件弹窗打开时点击 #magicBar 技能按钮必须被捕获层阻止
  const castBeforeModal = posted.filter(p => p.action === 'cast').length;
  const barEvt = mkEvt({ target: qSkillNode });
  dispatchCaptured(magicListeners.get('pointerdown') ?? [], barEvt);
  assert.equal(barEvt.stopped, true, '事件弹窗激活期须阻断 #magicBar pointerdown');
  assert.equal(posted.filter(p => p.action === 'cast').length, castBeforeModal);

  // 关闭事件卡并回到靶场后，焦点在 #qSkill 按 Space 应直接施放 1 次且阻止冒泡至冲刺
  client.sync({
    location: 'world', time: 3,
    world: { x: 16, y: 20, z: 0, hp: 100, maxHp: 100, mana: 80, maxMana: 80 },
    mission: { id: 'RANGE', kind: 'range', trialSpellName: '试火' },
    combat: { skills: [{ id: 'seed-fire', slot: 'q', manaCost: 10, element: 'fire' }], enemies: [], player: { cooldowns: {} } },
  });
  const spaceEvt = mkEvt({ code: 'Space', target: qSkillNode });
  dispatchCaptured(docListeners.get('keydown') ?? [], spaceEvt);
  assert.equal(spaceEvt.stopped, true, '靶场焦点在 #qSkill 时按 Space 应拦截阻止冲刺');
  assert.equal(posted.filter(p => p.action === 'cast').length, castBeforeModal + 1);
  client.dispose();
});

test('R2 终轮定点清零：词法防绕过、造法护盾意图、贴图队列、HDR/direct 双预热与同击/赌约保护', async t => {
  // 1. obj.in / obj?.return 后跟 /.../ 必须视为除法而不能掩盖 forbidden 标识符
  assert.throws(() => normalizeSharedSpell({
    name: '成员属性绕过', description: '词法校验测试', element: 'fire', manaCost: 10, cooldown: 3, duration: 1,
    source: 'function step(){ return obj.in/document/2; }',
  }), /禁用标识符 document/);
  assert.throws(() => normalizeSharedSpell({
    name: '可选链绕过', description: '词法校验测试', element: 'fire', manaCost: 10, cooldown: 3, duration: 1,
    source: 'function step(){ return obj?.return/eval("1")/2; }',
  }), /禁用标识符 eval/);

  // 2. 「穿透敌人并给自己护盾」零护盾时须检出护盾意图缺口
  const shieldGaps = checkBuiltinIntent('穿透敌人并给自己护盾', { heroShield: 0 }, { tier: 2 });
  assert.ok(shieldGaps.some(g => g.includes('护盾')), `期望检出护盾缺口，实际 ${JSON.stringify(shieldGaps)}`);

  // 3. prewarmTextureBatch([tex, tex]) 去重且取消首个 owner 时不放行存活等待者
  const warmed = [];
  const r1 = { initTexture(tex) { warmed.push(tex); } };
  const texDup = { isTexture: true }, texShared = { isTexture: true };
  const ownerA = { name: 'A' }, ownerB = { name: 'B' };
  const q = createModelBudgetQueue({ framePaced: true });
  q.registerDriver(Symbol('r1'), r1);
  const dupPromise = q.prewarmTextureBatch([texDup, texDup], { renderer: r1, owner: ownerA });
  q.flushFrame({ renderer: r1 });
  assert.equal(await dupPromise, 1);
  assert.equal(warmed.length, 1);

  let resolvedB = false;
  const waitA = q.prewarmTextureBatch([texShared], { renderer: r1, owner: ownerA });
  const waitB = q.prewarmTextureBatch([texShared], { renderer: r1, owner: ownerB }).then(n => { resolvedB = true; return n; });
  assert.equal(q.cancelByOwner(ownerA), 1);
  await waitA;
  assert.equal(resolvedB, false, '取消 ownerA 后，同 renderer 下存活的 ownerB 绝不可在未上传前被提前放行');
  q.flushFrame({ renderer: r1 });
  assert.equal(await waitB, 1);
  assert.equal(resolvedB, true);

  // 4. vfx-manager 区分 direct 与 hdr 模式，存在独立 heroScene 时在无雾 heroScene 编译拖尾，invalidateShaders 清零重暖
  const scene = new THREE.Scene(), heroScene = new THREE.Scene(), cam = new THREE.PerspectiveCamera();
  const compiled = [];
  const mockRenderer = {
    compileAsync(obj, _cam, sc) { compiled.push({ obj, sc }); return Promise.resolve(); },
  };
  const vfx = createVfxEngine({ THREE, scene });
  await vfx.warmupShaders(mockRenderer, cam, scene, { mode: 'direct', heroScene });
  assert.equal(compiled.length, 6, '传入不同 heroScene 时应补充无雾场景拖尾预热');
  assert.equal(compiled.filter(x => x.sc === heroScene).length, 1);
  await vfx.warmupShaders(mockRenderer, cam, scene, { mode: 'direct', heroScene });
  assert.equal(compiled.length, 6, '同 mode 幂等不重复编译');
  await vfx.warmupShaders(mockRenderer, cam, scene, { mode: 'hdr', heroScene });
  assert.equal(compiled.length, 12, 'hdr 模式应与 direct 模式各自完成独立预热');
  vfx.invalidateShaders();
  await vfx.warmupShaders(mockRenderer, cam, scene, { mode: 'hdr' });
  assert.equal(compiled.length, 17, '无独立 heroScene 时严格保持 5 批预热');
  vfx.dispose();

  // 5. 高台 2 件 + 过载一击跨 65% Boss 血线：嵌套追加伤害先转阶段时，外层过载不可当场打穿新开启的破招窗
  clearSimSystems();
  registerWorldSystems();
  registerRelicEffectsSystem();
  registerAbyssSystem();
  t.after(clearSimSystems);
  setWorldFixtures({ library: seedSpells, seedSpells });
  setTrialManuals(trialManuals);
  initAbilityRuntime({ seedSpells });
  const store = new MemoryStore();
  const game = new StreamingWorld(store, { startTier: 4, warmInspections: false });
  game.setDifficulty('standard');
  t.after(() => { game.cancelInspections(); store.close?.(); });
  game.startMission('ABYSS', { seed: 'r2-highground-boss' });
  for (let floor = 2; floor <= 5; floor++) {
    for (const enemy of game.runtime.enemies) enemy.hp = 0;
    game.tick(1 / 30);
    const door = game.runtime.props.find(p => p.portal);
    Object.assign(game.runtime.player, { x: door.x, y: door.y + 1, z: door.z, surfaceId: door.surfaceId, layer: door.layer });
    game.activate();
  }
  const w = game.runtime;
  const boss = w.enemies.find(e => e.boss);
  boss.hp = boss.maxHp = 100;
  boss.ward = null;
  boss.wardShield = 0;
  w.player.z = (boss.z ?? 0) + 3;
  w.player.bonuses = { ...(w.player.bonuses || {}), setBonuses: [{ school: 'highground-knock', activeTier: 2 }] };
  damage(w, boss, 40, { team: 'hero', overcharged: true });
  assert.equal(boss.phase, 2);
  assert.ok(boss.shield > 0, '同击高台追加 + 过载跨阶段后新护盾必须保留');
  assert.ok(boss.bossState.staggerWindowUntil > w.time, '同击不可消费刚开启的 5 秒破招窗');
  assert.equal(boss.bossState.interruptedCount, 0);

  // 6. 旧档仅带 wagerAccepted=true 缺 wagerClaimed 但已领凭据，再次清房不可重复发赌约货币
  const m = w.mission;
  m.clearedFloors = m.floor;
  const room = m.rooms[0];
  room.cleared = false;
  room.wagerAccepted = true;
  delete room.wagerClaimed;
  const wagerKey = `${m.runId}:${room.layoutId}-wager`;
  game.profile.state.claimedChests = [...(game.profile.state.claimedChests ?? []), wagerKey];
  const rpBefore = game.profile.state.researchPoints;
  const salvBefore = game.profile.state.salvage;
  for (const e of w.enemies) e.hp = 0;
  game.tick(1 / 30);
  assert.equal(room.wagerClaimed, true);
  assert.equal(game.profile.state.researchPoints, rpBefore, '旧档已有赌约凭据时不可重领研究点');
  assert.equal(game.profile.state.salvage, salvBefore, '旧档已有赌约凭据时不可重领残骸');
});

test('GLB 离屏 prewarmObjectShaders 在挂载前切入 HDR 目标异步编连并立即还原默认目标', async () => {
  const q = createModelBudgetQueue({ framePaced: true });
  const events = [];
  const mainScene = new THREE.Scene(), heroScene = new THREE.Scene(), cam = new THREE.PerspectiveCamera();
  const postTarget = { isHdrTarget: true };
  let activeTarget = null;
  const mockRenderer = {
    initTexture() {},
    getRenderTarget: () => activeTarget,
    setRenderTarget(target) { activeTarget = target; events.push(['target', target === postTarget ? 'hdr' : 'default']); },
    compileAsync(obj, c, sc) {
      events.push(['compile', obj, c === cam, sc === heroScene ? 'heroScene' : 'scene', activeTarget === postTarget ? 'hdr' : 'default']);
      return Promise.resolve(obj);
    },
  };
  const meshObj = new THREE.Mesh();
  // 未注册上下文前安全回退 false，不阻断无头运行
  assert.equal(await q.prewarmObjectShaders(meshObj), false);
  const tok = Symbol('layer');
  q.registerDriver(tok, mockRenderer, () => ({ renderer: mockRenderer, camera: cam, scene: mainScene, heroScene, postTarget }));
  assert.equal(await q.prewarmObjectShaders(meshObj), true);
  assert.equal(await q.prewarmObjectShaders(meshObj, { hero: true }), true);
  assert.equal(activeTarget, null, '离屏编连返回后必须立即还原原渲染目标');
  assert.deepEqual(events.map(e => `${e[0]}:${e[e.length - 1]}`), [
    'target:hdr', 'compile:hdr', 'target:default',
    'target:hdr', 'compile:hdr', 'target:default',
  ]);
  q.unregisterDriver(tok);
  assert.equal(await q.prewarmObjectShaders(meshObj), false);
});

test('原生模态打开时事件弹窗礼让隐藏、关闭后自动弹出聚焦，且 CSS 避让顶部引导横幅', () => {
  const css = readFileSync(new URL('../public/style.css', import.meta.url), 'utf8');
  assert.match(css, /#worldHud:has\(\.v4-world-top > :not\(\[hidden\]\):not\(#bossBarHud\):not\(#v45RangeBanner\)\) #v45EndgameHud \.v45-eg-stack/);

  let focusedNode = null;
  class LocalNode {
    constructor(tag) {
      this.tagName = tag.toUpperCase();
      this.children = [];
      this.style = { setProperty() {} };
      this.dataset = {};
      this.className = '';
      this.textContent = '';
      this.hidden = false;
      this.open = false;
      this.disabled = false;
      this.attributes = new Map();
      this.classList = { toggle: (c, f) => {
        const set = new Set(String(this.className).split(/\s+/).filter(Boolean));
        if (f ?? !set.has(c)) set.add(c); else set.delete(c);
        this.className = [...set].join(' ');
      } };
    }
    setAttribute(k, v) { this.attributes.set(k, String(v)); }
    getAttribute(k) { return this.attributes.get(k) ?? null; }
    append(...nodes) {
      for (const n of nodes) {
        if (!n || typeof n === 'string') continue;
        n.parentElement = n.parentNode = this;
        this.children.push(n);
      }
    }
    appendChild(n) { this.append(n); return n; }
    replaceChildren(...nodes) { this.children.length = 0; this.append(...nodes); }
    insertBefore(n) { this.append(n); return n; }
    remove() {
      if (this.parentElement) {
        const i = this.parentElement.children.indexOf(this);
        if (i >= 0) this.parentElement.children.splice(i, 1);
      }
    }
    addEventListener() {}
    removeEventListener() {}
    focus() { focusedNode = this; }
    querySelector(sel) {
      return this.querySelectorAll(sel)[0] ?? null;
    }
    querySelectorAll(sel) {
      const cls = sel.startsWith('.') ? sel.slice(1) : null;
      const out = [];
      const walk = node => {
        if (cls && String(node.className).split(/\s+/).includes(cls)) out.push(node);
        for (const c of node.children) walk(c);
      };
      walk(this);
      return out;
    }
  }
  const findById = (root, id) => {
    if (root.id === id) return root;
    for (const c of root.children) {
      const hit = findById(c, id);
      if (hit) return hit;
    }
    return null;
  };
  const body = new LocalNode('body');
  const worldHud = new LocalNode('div'); worldHud.id = 'worldHud';
  const worldCanvas = new LocalNode('canvas'); worldCanvas.id = 'worldCanvas';
  const relicDialog = new LocalNode('dialog'); relicDialog.id = 'relicDialog'; relicDialog.open = true;
  body.append(worldHud, worldCanvas, relicDialog);
  const doc = {
    body,
    head: body,
    documentElement: body,
    createElement: tag => new LocalNode(tag),
    getElementById: id => findById(body, id),
    getElementsByTagName: tag => (tag === 'dialog' ? [relicDialog] : []),
    querySelector: sel => (sel.startsWith('#') ? findById(body, sel.slice(1)) : body.querySelector(sel)),
    querySelectorAll: sel => body.querySelectorAll(sel),
    addEventListener() {},
    removeEventListener() {},
  };

  const scene = { update() {}, render() {}, ground: () => null };
  const client = mountV4Client({
    doc,
    scene,
    getState: () => null,
    post: async () => ({ ok: true }),
    clearInput: () => {},
    showEvent: () => {},
    isWorkshopVisible: () => false,
    isModalOpen: () => false,
    audio: {
      init() {}, playUiTone() {}, syncState() {}, syncEvents() {}, dispose() {},
      isMuted: () => false, setMuted() {}, getVolume: () => 1, setVolume() {},
    },
  });
  const snapWithEvent = {
    location: 'world',
    time: 5,
    world: { x: 10, y: 10, z: 0, hp: 100, maxHp: 100 },
    mission: {
      id: 'ABYSS', kind: 'abyss', runId: 'r-defer',
      pendingEvent: { id: 'ev-defer', title: '锻炉抉择', subtitle: 's', choices: [{ id: 'c1', label: '淬剑' }] },
    },
    combat: { enemies: [], player: {} },
  };

  client.sync(snapWithEvent);
  const eventPanel = doc.getElementById('v45EndgameHud').querySelector('.v45-eg-event');
  assert.equal(eventPanel.hidden, true, '原生 dialog 打开时事件弹窗必须礼让隐藏');
  assert.equal(focusedNode, null, '隐藏期间不得抢占焦点');

  relicDialog.open = false;
  scene.render(16);
  assert.equal(eventPanel.hidden, false, '原生 dialog 关闭后下一 render 应立即呈现事件弹窗');
  assert.ok(focusedNode?.className?.includes('v45-eg-choice'), '事件弹窗显现后应自动聚焦选项按钮');

  // 若同时存在深渊瞬态增幅三选一（#abyssBoonOverlay），事件弹窗须礼让隐藏；增幅关闭后恢复呈现与聚焦
  focusedNode = null;
  client.sync({
    ...snapWithEvent,
    time: 6,
    mission: {
      ...snapWithEvent.mission,
      abyss: true,
      floor: 3,
      pendingBoonChoice: ['boon-fire-core', 'boon-wind-current', 'boon-lightning-arc'],
    },
  });
  const boonOverlay = doc.getElementById('abyssBoonOverlay');
  assert.equal(boonOverlay.hidden, false, '存在 pendingBoonChoice 时应打开瞬态增幅浮层');
  assert.equal(eventPanel.hidden, true, '瞬态增幅浮层展开时事件弹窗须礼让隐藏避免居中叠压');

  boonOverlay.hidden = true;
  focusedNode = null;
  scene.render(32);
  assert.equal(eventPanel.hidden, false, '增幅浮层关闭后下一 render 应恢复事件弹窗显现');
  assert.ok(focusedNode?.className?.includes('v45-eg-choice'), '恢复显现后应重新聚焦事件选项');
  client.dispose();
});


