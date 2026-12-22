import assert from 'node:assert/strict';
import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { verifyCodexFile } from '../scripts/build-spell-codex.mjs';
import { ELEMENTS } from '../src/economy.mjs';
import { clearSimSystems } from '../src/sim-hooks.mjs';
import { decodeSpellShareCode, encodeSpellShareCode, normalizeSharedSpell } from '../src/spell-share.mjs';
import { MemoryStore } from '../src/memory-store.mjs';
import { StreamingWorld, registerWorldSystems, setWorldFixtures } from '../src/world.mjs';
import { initAbilityRuntime } from '../ability.mjs';
import { filterCodexSpells } from '../public/workshop-ui.mjs';
import { getSpellVisibility, readPlazaPrefs, savePlazaPrefs, setSpellVisibility } from '../public/plaza-prefs.mjs';
import { getToyCardCapabilities, renderSpellCardCanvas, resolveSpellElement, shareOrSaveSpellCard } from '../public/spell-codex-card.mjs';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const CODEX_PATH = join(ROOT, 'public/assets/codex/spells-v1.json');
const seedSpells = JSON.parse(readFileSync(join(ROOT, 'fixtures/seed-spells.json'), 'utf8'));

test('Wave A 静态秘典 100% 过 normalizeSharedSpell / content-guard / AW1 往返 / QuickJS 沙箱试演', () => {
  const bytes = statSync(CODEX_PATH).size;
  assert.ok(bytes > 0 && bytes <= 300 * 1024, `秘典体积须 <= 300 KB，实测 ${bytes} B`);
  const result = verifyCodexFile(CODEX_PATH, { minCount: 80, maxBytes: 300 * 1024 });
  const spells = result.payload.spells;
  assert.ok(spells.length >= 80, `秘典法术数量须 >= 80，实测 ${spells.length}`);

  const byElement = new Map();
  const byTier = new Map();
  const byCreator = new Map();
  for (const s of spells) {
    byElement.set(s.element, (byElement.get(s.element) || 0) + 1);
    byTier.set(s.tier, (byTier.get(s.tier) || 0) + 1);
    byCreator.set(s.creator.label, (byCreator.get(s.creator.label) || 0) + 1);
    assert.equal(s.visibility, 'public');
    assert.ok(s.stats && typeof s.stats.likes === 'number' && typeof s.stats.maxAbyssFloor === 'number');
  }
  for (const el of ELEMENTS) assert.ok((byElement.get(el) || 0) >= 10, `元素 ${el} 覆盖不足`);
  for (const t of [1, 2, 3, 4, 5]) assert.ok((byTier.get(t) || 0) >= 10, `阶位 T${t} 覆盖不足`);
  assert.equal(byCreator.get('前哨预置'), 13);
  assert.equal(byCreator.get('开发者精选'), 9);
  assert.equal(byCreator.get('早期试玩精选'), 9);
  assert.ok((byCreator.get('殿堂精选') || 0) >= 60);
});

test('StreamingWorld.importSharedSpell 沙箱拦截 T5 合法校验与运行时抛错码', t => {
  clearSimSystems();
  registerWorldSystems();
  t.after(clearSimSystems);
  setWorldFixtures({ library: seedSpells, seedSpells });
  initAbilityRuntime({ seedSpells });
  const store = new MemoryStore();
  const game = new StreamingWorld(store, { startTier: 2, warmInspections: false });
  t.after(() => { game.cancelInspections(); store.close?.(); });

  // T5 合法法术允许导入并往返编码
  const t5 = {
    ...seedSpells[0],
    name: '深渊星焰试炼',
    description: '用于验证 T5 阶位合法通过校验与沙箱。',
    tier: 5,
    manaCost: 48,
    cooldown: 9,
    duration: 4,
  };
  const norm = normalizeSharedSpell(t5);
  assert.equal(norm.tier, 5);
  const t5Code = encodeSpellShareCode(norm);
  assert.equal(decodeSpellShareCode(t5Code).tier, 5);
  assert.equal(game.importSharedSpell(t5Code).duplicate, false);

  // 语法合法但运行时触发「能力已停止」的恶意/损坏法术必须拒收
  const runtimeCrashSpell = {
    name: '坏光束测试',
    description: '光束长度超限以验证沙箱拦截。',
    element: 'lightning',
    tier: 1,
    manaCost: 20,
    cooldown: 5,
    duration: 1.5,
    spaceVersion: 2,
    source: "function step(v,e,m){return {ops:e.type==='cast'?[{type:'beam',x2:v.hero.x+99,y2:v.hero.y,width:0.4,damage:10,element:'lightning'}]:[],memory:m};}",
  };
  const crashCode = encodeSpellShareCode(runtimeCrashSpell);
  assert.throws(() => game.importSharedSpell(crashCode), /沙箱试演未通过|能力已停止|能力未施放/);

  assert.throws(() => normalizeSharedSpell({ ...t5, tier: 6 }), /1 至 5/);
  assert.throws(() => normalizeSharedSpell({ ...t5, tier: 0 }), /1 至 5/);
});

test('filterCodexSpells 支持关键词、元素、融合、阶位、标签与来源五维筛选', () => {
  const list = JSON.parse(readFileSync(CODEX_PATH, 'utf8')).spells;
  assert.equal(filterCodexSpells(list, {}).length, list.length);
  const ice = filterCodexSpells(list, { element: 'ice' });
  assert.ok(ice.length >= 13 && ice.every(s => s.element === 'ice' || (s.fusionElements || []).includes('ice')));
  const t5 = filterCodexSpells(list, { tier: 5 });
  assert.ok(t5.length >= 15 && t5.every(s => s.tier === 5));
  const totem = filterCodexSpells(list, { tag: '图腾' });
  assert.ok(totem.length >= 10 && totem.every(s => s.tags.includes('图腾')));
  const tokyo = filterCodexSpells(list, { creator: '早期试玩精选' });
  assert.equal(tokyo.length, 9);
  const kw = filterCodexSpells(list, { query: '黑洞' });
  assert.ok(kw.some(s => s.name === '黑洞吞星域'));
});

test('plaza-prefs 支持默认策略/匿名/单法术可见性读写及存储异常兜底', t => {
  const origLS = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  t.after(() => {
    if (origLS) Object.defineProperty(globalThis, 'localStorage', origLS);
    else delete globalThis.localStorage;
  });

  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    get() { throw new Error('storage blocked'); },
  });
  assert.equal(readPlazaPrefs().defaultSharePolicy, 'ask');
  const updated = savePlazaPrefs({ defaultSharePolicy: 'auto_public', defaultAnonymous: true });
  assert.equal(updated.defaultSharePolicy, 'auto_public');
  assert.equal(updated.defaultAnonymous, true);
  setSpellVisibility('codex-demo', 'private');
  assert.equal(getSpellVisibility('codex-demo'), 'private');
  assert.equal(getSpellVisibility('codex-other'), 'public');
  // 非法值忽略
  savePlazaPrefs({ defaultSharePolicy: 'invalid-policy' });
  assert.equal(readPlazaPrefs().defaultSharePolicy, 'ask');
});

test('spell-codex-card 渲染零外链技能卡并接入 Toy 相册/分享及下载兜底', async () => {
  const drawnText = [];
  const ctx = {
    save() {}, restore() {}, translate() {}, beginPath() {}, arc() {}, stroke() {}, moveTo() {}, lineTo() {},
    closePath() {}, fill() {}, fillRect() {}, strokeRect() {},
    measureText: s => ({ width: [...String(s)].length * 14 }),
    fillText: s => drawnText.push(String(s)),
  };
  const canvas = {
    width: 0, height: 0,
    getContext: () => ctx,
    toDataURL: () => 'data:image/png;base64,AA==',
  };
  const spell = JSON.parse(readFileSync(CODEX_PATH, 'utf8')).spells[0];
  const code = encodeSpellShareCode(spell);
  renderSpellCardCanvas(canvas, spell, { shareCode: code, anonymous: true });
  assert.equal(canvas.width, 720);
  assert.equal(canvas.height, 960);
  assert.ok(drawnText.some(t => t.includes(spell.name)));
  assert.ok(drawnText.some(t => t.includes('匿名构筑师')));
  assert.ok(drawnText.some(t => t.includes('AW1:')));
  assert.ok(drawnText.every(t => !/https?:\/\//i.test(t) && !/\.com\b/i.test(t)), '技能卡绝不允许含站外链接或域名');

  const calls = [];
  const toy = {
    isSupport: async name => name === 'saveImageToAlbum' || name === 'sharePicture',
    async saveImageToAlbum(payload) { calls.push(['save', payload.base64Data]); },
    async sharePicture(payload) { calls.push(['share', payload.base64Data]); },
  };
  assert.equal((await shareOrSaveSpellCard({ canvas, spell, mode: 'save', toy })).action, 'saveImageToAlbum');
  assert.equal((await shareOrSaveSpellCard({ canvas, spell, mode: 'share', toy })).action, 'sharePicture');
  assert.equal(calls.length, 2);
  assert.ok(calls[0][1]?.startsWith('data:image/png;base64,'));
  assert.ok(calls[1][1]?.startsWith('data:image/png;base64,'));

  let downloaded = '';
  const mockDoc = {
    body: { append() {} },
    createElement: () => ({ click() { downloaded = this.download; }, remove() {} }),
  };
  assert.equal((await shareOrSaveSpellCard({ canvas, spell, mode: 'auto', toy: null, doc: mockDoc })).action, 'download');
  assert.match(downloaded, /^ashwood-.*\.png$/);
});

test('resolveSpellElement 支持旧存档缺顶层 element 时回退融合项、源码与关键词', () => {
  assert.equal(resolveSpellElement({ element: 'ice', name: '烈火球' }), 'ice');
  assert.equal(resolveSpellElement({ fusionElements: ['space', 'wind'] }), 'space');
  assert.equal(resolveSpellElement({ source: "function step(){return {ops:[{type:'decoy',element:'plant'}],memory:{}};}" }), 'plant');
  assert.equal(resolveSpellElement({ name: '植物诱饵图腾' }), 'plant');
  assert.equal(resolveSpellElement({ name: '空间折跃护盾' }), 'space');
  assert.equal(resolveSpellElement({ name: '无名法术' }), 'fire');
});
