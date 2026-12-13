import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import * as THREE from '../public/vendor/three/three.module.js';
import { createVfxEngine } from '../public/vfx/vfx-manager.mjs';
import { StylizedParticlePool } from '../public/vfx/vfx-particles.mjs';
import {
  createArcBoltShaderMaterial,
  createBeamShaderMaterial,
  createFieldShaderMaterial,
  createGlowDiscMaterial,
  createPrismShieldShaderMaterial,
  createResidueShaderMaterial,
  createShieldShaderMaterial,
  createSlashShaderMaterial,
  createVortexShaderMaterial,
} from '../public/vfx/vfx-shaders.mjs';
import { classifySpellForm, createSpellFormsController } from '../public/vfx/vfx-spell-forms.mjs';
import { createWorkshopPreview } from '../public/workshop-preview.mjs';
import { createWorkshopUI, readByokConfig, saveByokConfig } from '../public/workshop-ui.mjs';
import {
  SPELL_SHARE_PREFIX,
  decodeSpellShareCode,
  encodeSpellShareCode,
  normalizeSharedSpell,
  validateSpellShareCode,
} from '../src/spell-share.mjs';
import { listSimSystems } from '../src/sim-hooks.mjs';
import { createRangeSandbox, runWorkshopRangeTrial } from '../trial.mjs';
import { checkBuiltinIntent, hasPositiveIntent } from '../coding-agent.mjs';
import { runSpellcraftBench } from '../scripts/bench-spellcraft-20.mjs';

function trackThreeLifecycle() {
  const live = new Map();
  const disposed = new WeakSet();
  let doubleDisposals = 0;
  const wrapped = { ...THREE };
  for (const [name, Base] of Object.entries(THREE)) {
    const proto = Base?.prototype;
    if (!proto) continue;
    const isGeo = Base === THREE.BufferGeometry || proto instanceof THREE.BufferGeometry;
    const isMat = Base === THREE.Material || proto instanceof THREE.Material;
    const isTex = Base === THREE.Texture || proto instanceof THREE.Texture;
    if (!isGeo && !isMat && !isTex) continue;
    const kind = isGeo ? 'geometries' : isMat ? 'materials' : 'textures';
    wrapped[name] = class extends Base {
      constructor(...args) {
        super(...args);
        live.set(this, kind);
        this.addEventListener('dispose', () => {
          if (!live.delete(this)) doubleDisposals++;
          disposed.add(this);
        });
      }
    };
  }
  return {
    THREE: wrapped,
    liveCount() {
      const counts = { geometries: 0, materials: 0, textures: 0 };
      for (const kind of live.values()) counts[kind]++;
      return counts;
    },
    isDisposed: resource => disposed.has(resource),
    get doubleDisposals() { return doubleDisposals; },
  };
}

function createMiniDom() {
  const listeners = new Map();
  class Element {
    constructor(tagName) {
      this.tagName = tagName.toUpperCase();
      this.id = '';
      this.className = '';
      this.children = [];
      this.parentNode = null;
      this.dataset = {};
      this.attributes = new Map();
      this.textContent = '';
      this.value = '';
      this.checked = false;
      this.disabled = false;
      this.hidden = false;
      this.title = '';
      this.type = '';
      this.isConnected = true;
    }
    get innerHTML() { return ''; }
    set innerHTML(_v) { this.children.length = 0; }
    setAttribute(k, v) { this.attributes.set(k, String(v)); }
    getAttribute(k) { return this.attributes.get(k) ?? null; }
    append(...nodes) {
      for (const node of nodes) {
        if (!node || typeof node === 'string') continue;
        node.parentNode = this;
        this.children.push(node);
      }
    }
    insertBefore(node, ref) {
      if (!node) return node;
      if (node.parentNode) node.parentNode.removeChild(node);
      node.parentNode = this;
      const idx = ref ? this.children.indexOf(ref) : -1;
      if (idx === -1) this.children.push(node);
      else this.children.splice(idx, 0, node);
      return node;
    }
    removeChild(node) {
      const idx = this.children.indexOf(node);
      if (idx !== -1) this.children.splice(idx, 1);
      node.parentNode = null;
      return node;
    }
    replaceChildren(...nodes) {
      this.children.length = 0;
      this.append(...nodes);
    }
    add(opt) { this.append(opt); }
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
    }
    dispatchEvent(evt) {
      for (const fn of listeners.get(evt.type) ?? []) fn(evt);
      return true;
    }
    querySelector(sel) {
      if (sel.startsWith('#')) return byId.get(sel.slice(1)) ?? null;
      if (sel === '[data-share-import]') return findFirst(this, n => Object.hasOwn(n.dataset, 'shareImport'));
      if (sel === '#hubWorkshop .library-section') return librarySection;
      if (sel === '.research-panel') return researchPanel;
      return null;
    }
  }
  function findFirst(root, pred) {
    if (pred(root)) return root;
    for (const c of root.children) {
      const hit = findFirst(c, pred);
      if (hit) return hit;
    }
    return null;
  }
  function collectById(node, out) {
    if (!node) return;
    if (node.id) out.set(node.id, node);
    for (const c of node.children ?? []) collectById(c, out);
  }
  const byId = new Map();
  const make = (tag, id, cls = '') => {
    const el = new Element(tag);
    el.id = id;
    el.className = cls;
    if (id) byId.set(id, el);
    return el;
  };
  const hub = make('section', 'hubWorkshop');
  const librarySection = make('section', '', 'library-section');
  const magicList = make('div', 'magicList');
  librarySection.append(magicList);
  const researchPanel = make('div', '', 'research-panel');
  const slotBar = make('div', 'workshopSlotBar');
  const toast = make('div', 'workshopToast');
  toast.hidden = true;
  const baseSelect = make('select', 'researchBase');
  const jobs = make('div', 'researchJobs');
  const byokPanel = make('details', 'byokPanel');
  hub.append(toast, slotBar, researchPanel, librarySection, jobs, baseSelect, byokPanel);

  const doc = {
    defaultView: null,
    createElement: tag => new Element(tag),
    getElementById: id => {
      collectById(hub, byId);
      return byId.get(id) ?? null;
    },
    querySelector: sel => {
      collectById(hub, byId);
      if (sel === '#hubWorkshop .library-section') return librarySection;
      if (sel === '.research-panel') return researchPanel;
      return hub.querySelector(sel);
    },
  };
  const win = {
    dispatchEvent: evt => hub.dispatchEvent(evt),
  };
  doc.defaultView = win;
  return { doc, win, hub, magicList, toast, findFirst };
}

test('Batch B-1: 7 类法术形态语义识别、稳定 CacheKey、预热 5 批保活与 dispose 零泄漏', async t => {
  assert.equal(classifySpellForm({ renderKind: 'field', element: 'wind', pull: 2 }), 'vortex');
  assert.equal(classifySpellForm({ renderKind: 'field', element: 'space', pull: 2 }), 'blackhole');
  assert.equal(classifySpellForm({ renderKind: 'field', element: 'ice' }), 'ice-prison');
  assert.equal(classifySpellForm({ renderKind: 'beam', element: 'lightning' }), 'lightning-chain');
  assert.equal(classifySpellForm({ kind: 'arc' }), 'lightning-chain');
  assert.equal(classifySpellForm({ kind: 'titan-aegis' }), 'prism-shield');
  assert.equal(classifySpellForm({ kind: 'decoy', element: 'plant' }), 'decoy-totem');
  assert.equal(classifySpellForm({ kind: 'burst', element: 'fire' }), 'residue');
  assert.equal(classifySpellForm({ kind: 'cast', element: 'fire' }), null);

  // 所有新老着色器工厂必须拥有稳定且一致的 customProgramCacheKey
  const factories = [
    createSlashShaderMaterial,
    createBeamShaderMaterial,
    createFieldShaderMaterial,
    createShieldShaderMaterial,
    createGlowDiscMaterial,
    createVortexShaderMaterial,
    createArcBoltShaderMaterial,
    createPrismShieldShaderMaterial,
    createResidueShaderMaterial,
  ];
  for (const factory of factories) {
    const m1 = factory(THREE, {});
    const m2 = factory(THREE, {});
    const key1 = m1.customProgramCacheKey?.();
    const key2 = m2.customProgramCacheKey?.();
    assert.equal(typeof key1, 'string');
    assert.ok(key1.length > 0 && key1 === key2, 'customProgramCacheKey 须稳定无随机');
    m1.dispose();
    m2.dispose();
  }

  // 粒子池 inward/swirl 推进及槽位复用清零
  const pScene = new THREE.Scene();
  const pool = new StylizedParticlePool({ THREE, scene: pScene, capacity: 2 });
  pool.emitBurst({ x: 4, y: 4, z: 0.5, count: 1, speed: 1, upward: 0, spread: 0.8, inward: 6, swirl: 4 });
  pool.update(0.05);
  assert.equal(pool.activeCount, 1);
  pool.emitBurst({ x: 1, y: 1, z: 0.5, count: 2, speed: 1, upward: 0, spread: 0 });
  for (const slot of pool._particles) {
    assert.equal(slot.inward, 0);
    assert.equal(slot.swirl, 0);
  }
  pool.dispose();

  // 全生命周期资源追踪：warmupShaders 保持 5 批且不提前 dispose，clearWorldState 清零活跃形态，dispose 后全归零
  const tracker = trackThreeLifecycle();
  const vScene = new tracker.THREE.Scene();
  const engine = createVfxEngine({ THREE: tracker.THREE, scene: vScene });
  const compiled = [];
  const mockRenderer = { async compileAsync(obj, cam, sc) { compiled.push({ obj, cam, sc }); } };
  const cam = new tracker.THREE.PerspectiveCamera();

  await engine.warmupShaders(mockRenderer, cam, vScene);
  assert.equal(compiled.length, 5, 'warmupShaders 须严格保持 5 批预热目标');
  assert.equal(compiled[0].obj.children.length, 0, '预热完毕应清空临时组');
  assert.equal(tracker.doubleDisposals, 0);

  const decoyGroup = new tracker.THREE.Group();
  const host = {
    scene: vScene,
    spellMeshes: new Map(),
    dynamic: new Map([['decoy-1', { e: { id: 'decoy-1', kind: 'decoy', x: 5, y: 5, z: 0, hp: 24, radius: 0.6 }, g: decoyGroup }]]),
  };
  engine.syncSnapshot(host, {
    time: 1.0,
    world: { x: 2, y: 2, z: 0, shield: 15 },
    combat: {
      fields: [
        { id: 'f-wind', x: 3, y: 3, z: 0, radius: 2.2, pull: 2, element: 'wind', until: 4 },
        { id: 'f-space', x: 6, y: 3, z: 0, radius: 5.0, pull: 3, element: 'space', until: 4 },
        { id: 'f-ice', x: 9, y: 3, z: 0, radius: 1.8, element: 'ice', until: 4 },
      ],
      effects: [
        { id: 'b-arc', kind: 'beam', x1: 2, y1: 2, x2: 8, y2: 2, width: 0.4, element: 'lightning', until: 1.3 },
        { id: 'burst-1', kind: 'burst', x: 4, y: 5, z: 0, radius: 1.5, element: 'fire', until: 1.45 },
        { id: 'aegis-1', kind: 'titan-aegis', x: 2, y: 2, z: 0, radius: 1.2, until: 1.5 },
      ],
      projectiles: [],
    },
  });
  engine.animate(host, 0.016, 1.016);
  const diagActive = engine.spellForms.getDiagnostics();
  assert.ok(diagActive.activeForms >= 6, `应同时挂载多类 3D 形态，实测 ${diagActive.activeForms}`);
  const blackholeGroup = vScene.children.find(n => n.name === 'blackhole');
  assert.ok(blackholeGroup, '空间引力场应生成 blackhole 形态组');
  const coreMesh = blackholeGroup.children[0];
  const worldRX = coreMesh.scale.x * blackholeGroup.scale.x;
  const worldRY = coreMesh.scale.y * blackholeGroup.scale.y;
  assert.ok(worldRX >= 0.24 && worldRX <= 0.45, `半径 5m 引力场下的奇点核心世界半径应夹逼 <=0.45m，实测 ${worldRX}`);
  assert.ok(Math.abs(worldRX - worldRY) < 1e-4, '奇点核心应保持正球体比例');
  assert.equal(coreMesh.material.transparent, true);
  assert.equal(coreMesh.material.depthWrite, false);
  assert.ok(coreMesh.material.opacity < 0.7);

  engine.animate(host, 0.6, 1.616);
  assert.ok(engine.spellForms.getDiagnostics().activeResidues >= 1, '爆发到期后应产生元素地面残痕');

  engine.clearWorldState(host);
  assert.deepEqual(engine.spellForms.getDiagnostics(), { activeForms: 0, activeResidues: 0 });

  engine.dispose();
  assert.equal(tracker.doubleDisposals, 0, '严禁任何资源重复 dispose');
  assert.deepEqual(tracker.liveCount(), { geometries: 0, materials: 0, textures: 0 }, '引擎释放后全部形态与残痕资源须归零');
});

test('Batch B-2: 短码编解码往返、安全白名单拒收、工坊靶场事件与隔离沙箱', async t => {
  const seeds = JSON.parse(readFileSync(new URL('../fixtures/seed-spells.json', import.meta.url), 'utf8'));
  for (const seed of seeds) {
    const code1 = encodeSpellShareCode(seed);
    const code2 = encodeSpellShareCode(seed);
    assert.ok(code1.startsWith(SPELL_SHARE_PREFIX));
    assert.equal(code1, code2, '短码编码须具备确定性');
    const decoded = decodeSpellShareCode(code1);
    assert.equal(decoded.name, seed.name);
    assert.equal(decoded.source, seed.source);
    assert.equal(decoded.manaCost, seed.manaCost);
  }

  // 篡改、超限、禁用关键字、未知原语、Tier 1 越阶、原型污染全拒收
  const sampleCode = encodeSpellShareCode(seeds[0]);
  const tampered = sampleCode.slice(0, -1) + (sampleCode.endsWith('0') ? '1' : '0');
  assert.throws(() => decodeSpellShareCode(tampered), /校验失败/);
  assert.throws(() => decodeSpellShareCode('BAD:' + sampleCode.slice(4)), /AW1:/);
  assert.throws(() => decodeSpellShareCode(SPELL_SHARE_PREFIX + 'a'.repeat(36001)), /上限/);
  assert.equal(validateSpellShareCode('broken').ok, false);

  const validSource = seeds[0].source;
  assert.throws(() => normalizeSharedSpell({ ...seeds[0], tier: 1, manaCost: 40 }), /魔力消耗/);
  assert.throws(() => normalizeSharedSpell({ ...seeds[0], tier: 1, source: "function step(){return {ops:[{type:'field',x:1,y:1,radius:1,damage:2,duration:2}],memory:{}};}" }), /二阶/);
  assert.throws(() => normalizeSharedSpell({ ...seeds[0], source: "function step(){eval('1');return {ops:[{type:'end'}],memory:{}};}" }), /禁用标识符/);
  assert.throws(() => normalizeSharedSpell({ ...seeds[0], source: "function step(){return {ops:[{type:'cheat',x:1}],memory:{}};}" }), /未知原语/);
  assert.throws(() => normalizeSharedSpell(JSON.parse('{"__proto__":{},"name":"x","description":"y","manaCost":16,"cooldown":4,"duration":2,"source":"function step(){return {ops:[{type:\\"end\\"}],memory:{}};}"}')));

  // 工坊 UI 回调、CustomEvent 与剪贴板降级、localStorage 异常兜底
  const { doc, win, hub, magicList, findFirst } = createMiniDom();
  const origDoc = Object.getOwnPropertyDescriptor(globalThis, 'document');
  const origWin = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const origNav = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  const origOpt = Object.getOwnPropertyDescriptor(globalThis, 'Option');
  const origLS = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  const defineGlobal = (key, value) => Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  const restoreGlobal = (key, desc) => {
    if (desc) Object.defineProperty(globalThis, key, desc);
    else delete globalThis[key];
  };
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    get() { throw new Error('blocked'); },
  });
  defineGlobal('document', doc);
  defineGlobal('window', win);
  defineGlobal('navigator', {});
  defineGlobal('Option', class MockOption { constructor(text = '', value = '') { this.textContent = text; this.value = value; this.children = []; } });
  t.after(() => {
    restoreGlobal('document', origDoc);
    restoreGlobal('window', origWin);
    restoreGlobal('navigator', origNav);
    restoreGlobal('Option', origOpt);
    restoreGlobal('localStorage', origLS);
  });

  // localStorage 抛异常时 BYOK 配置读写依然包 try/catch 不崩
  assert.equal(readByokConfig().enabled, false);
  const memSaved = saveByokConfig({ enabled: true, baseUrl: 'https://example.com/v1', apiKey: 'sk-test-123456789', model: 'gpt-6.2-sol' });
  assert.equal(memSaved.enabled, true);

  const calls = { range: [], imported: [], exported: [] };
  const events = [];
  for (const name of ['ashwood:workshop-enter-range', 'ashwood:workshop-export-share', 'ashwood:workshop-import-share']) {
    hub.addEventListener(name, evt => events.push({ name, detail: evt.detail }));
  }

  const ui = createWorkshopUI({
    onEnterRange: skill => calls.range.push(skill.id),
    onImportShareCode: spell => calls.imported.push(spell.name),
    onExportShareCode: (skill, code) => calls.exported.push({ id: skill.id, code }),
  });
  ui.renderLibrary({
    profile: { tier: 2, equipped: { q: seeds[0].id }, inspirationTags: [] },
    library: [seeds[0], seeds[1]],
  });

  const rangeBtn = findFirst(hub, n => n.dataset.enterRange === 'equipped');
  const perCardRange = findFirst(magicList, n => Object.hasOwn(n.dataset, 'enterRange'));
  const copyBtn = findFirst(magicList, n => n.dataset.copyShare === seeds[0].id);
  const firstRow = magicList.children[0];
  const chipIdx = firstRow.children.findIndex(n => n.className === 'chip-actions');
  const copyIdx = firstRow.children.findIndex(n => n.dataset.copyShare === seeds[1].id);
  assert.ok(rangeBtn, '魔法库顶部应渲染唯一一个全局进靶场试手法按钮');
  assert.equal(perCardRange, null, '每张魔法卡下方不再重复渲染进靶场按钮');
  assert.ok(copyBtn, '每张魔法卡应保留复制分享码按钮');
  assert.equal(copyIdx, chipIdx + 1, '复制分享码按钮须紧随 chip-actions 以便同行排布');

  await rangeBtn.onclick();
  assert.deepEqual(calls.range, [seeds[0].id]);

  await copyBtn.onclick();
  assert.equal(calls.exported.length, 1);
  const input = doc.getElementById('shareCodeInput');
  const importBtn = doc.querySelector('[data-share-import]');
  const status = doc.getElementById('shareCodeStatus');
  assert.equal(input.tagName, 'INPUT', '分享码输入框应为单行 input');
  assert.ok(input.value.startsWith(SPELL_SHARE_PREFIX), '无剪贴板环境应自动降级回填输入框');

  await importBtn.onclick();
  assert.deepEqual(calls.imported, [seeds[0].name]);
  assert.equal(events.length, 3);

  input.value = tampered;
  await importBtn.onclick();
  assert.match(status.textContent, /校验失败/);
  assert.equal(calls.imported.length, 1, '坏码不得触发导入回调');

  // workshop-preview 形态预演切换、无共享资源与 dispose 验证
  const preview = createWorkshopPreview({ scene: null, doc });
  assert.equal(typeof preview.sync, 'function');
  assert.equal(typeof preview.dispose, 'function');
  preview.sync({ library: seeds, profile: { equipped: { q: seeds[0].id } } }, true);
  preview.dispose();

  // trial.mjs 工坊靶场快捷试演与手动沙箱验证
  const rangeRes = runWorkshopRangeTrial(seeds[0], { tier: 2 });
  assert.equal(rangeRes.ok, true);
  assert.ok(rangeRes.summary.totalDamage > 0 && rangeRes.summary.uniqueTargetsHit >= 1);
  const badRange = runWorkshopRangeTrial({ name: 'bad', description: 'bad', manaCost: 999, cooldown: 1, duration: 1, source: 'x' }, { tier: 1 });
  assert.equal(badRange.ok, false);
  assert.ok(badRange.errors.length > 0);

  const sandbox = createRangeSandbox(seeds[1], { tier: 2 });
  const castResult = sandbox.cast();
  assert.match(castResult?.message || '', /已施放/);
  sandbox.step(25);
  const snap = sandbox.snapshot();
  assert.ok(snap.totalDamage > 0 && snap.elapsed > 1);
  sandbox.dispose();
  assert.throws(() => sandbox.step(1), /已关闭/);
});

test('Batch B-3: 20 组脑洞离线基准全过、契约增强与 coding-agent 意图核查无误杀', async () => {
  const beforeSystems = listSimSystems().length;
  const bench = await runSpellcraftBench({ offline: true });
  assert.equal(listSimSystems().length, beforeSystems, '压测后不能残留任何临时 Sim 系统');
  assert.equal(bench.total, 20);
  assert.equal(bench.passed, 20, `存在未通过用例: ${bench.details.filter(d => !d.passed).map(d => d.id + ':' + d.errors.join(',')).join(' | ')}`);
  assert.equal(bench.coverage.elements.length, 7);
  assert.equal(bench.coverage.vfxForms.length, 7);
  assert.ok(Object.values(bench.coverage.contractChecks).every(Boolean));

  // 否定意图放行 + 新增强意图检出
  assert.equal(hasPositiveIntent('发射高速冰锥不要冻结敌人也不要减速', /冻结|冰冻/), false);
  assert.deepEqual(checkBuiltinIntent('发射高速冰锥不要冻结敌人', { controlTargets: { frozen: 0, rooted: 0, vulnerable: 0 }, uniqueTargetsHit: 1 }, { tier: 2 }), []);

  const shieldGap = checkBuiltinIntent('套上护盾并在受击时反震', { heroShield: 0, controlTargets: {} }, { tier: 2, peakHeroShield: 0 });
  assert.ok(shieldGap.some(msg => /护盾/.test(msg)));
  assert.deepEqual(checkBuiltinIntent('套上护盾并在受击时反震', { heroShield: 0, controlTargets: {} }, { tier: 2, peakHeroShield: 18 }), []);

  const shiftGap = checkBuiltinIntent('向目标方向闪现突进并留下炸弹', { heroDistanceMoved: 0, controlTargets: {} }, { tier: 2 });
  assert.ok(shiftGap.some(msg => /位移/.test(msg)));
  assert.deepEqual(checkBuiltinIntent('向目标方向闪现突进并留下炸弹', { heroDistanceMoved: 4, controlTargets: {} }, { tier: 2 }), []);

  const pushGap = checkBuiltinIntent('用狂风击退敌群', { controlTargets: {} }, { tier: 2, displaced: false });
  assert.ok(pushGap.some(msg => /推拉/.test(msg)));

  // Tier 1 不误检 Tier 2 专属护盾/闪现原语
  assert.deepEqual(checkBuiltinIntent('套盾闪现攻击', { heroShield: 0, heroDistanceMoved: 0, controlTargets: {} }, { tier: 1 }), []);

  const contract = readFileSync(new URL('../CONTRACT.md', import.meta.url), 'utf8');
  assert.match(contract, /Tracking & Multi-Shot Budget/);
  assert.match(contract, /Counter-Hit Edge/);
  assert.match(contract, /Tier 1 Boundary/);
  assert.match(contract, /Dual-Hit Freeze vs Single-Hit Ice/);
});
