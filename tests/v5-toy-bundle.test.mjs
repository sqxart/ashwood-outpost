import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join, extname } from 'node:path';
import { tmpdir } from 'node:os';
import { createServer } from 'node:http';
import { setImmediate as settle } from 'node:timers/promises';
import { Element } from './helpers/dom-element.mjs';
import { buildToyBundle, buildToyProbe, createZipBuffer, listZipEntries, verifyToyBundle } from '../scripts/build-toy.mjs';
import { isStaticToyMode, normalizeToySafeArea, createToyCloudSync, checkToyInputSafety, mountToyBridge } from '../public/toy-bridge.mjs';
import { createConnection, post } from '../public/connection.mjs';
import { createWorkshopUI, getByokHeaders } from '../public/workshop-ui.mjs';

function temp(t) {
  const dir = mkdtempSync(join(tmpdir(), 'ashwood-toy-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, 'site');
}

function toyPage() {
  const win = new EventTarget(), doc = new EventTarget(), root = new Element('html');
  root.dataset.toyMode = '1';
  root.style.setProperty = (key, value) => { root.style[key] = value; };
  const create = tag => {
    const el = new Element(tag), events = new EventTarget();
    for (const method of ['addEventListener', 'removeEventListener', 'dispatchEvent']) el[method] = events[method].bind(events);
    return el;
  };
  Object.assign(doc, { documentElement: root, createElement: create, getElementById: id => root.querySelector('#' + id),
    querySelector: selector => root.querySelector(selector) });
  return { doc, win, root };
}

test('安全区避让、容器连续变化、全屏与卸载', async () => {
  assert.equal(mountToyBridge({ win: {}, doc: {} }).active, false);
  assert.equal(isStaticToyMode({ __ASHWOOD_TOY_MODE__: true }, {}), true);
  assert.deepEqual(normalizeToySafeArea({ safeArea: { top: 11.4, right: 3 }, immersive: true }),
    { top: 11.4, right: 3, bottom: 0, left: 0, hudTop: 48, immersive: true, orientation: 'auto' });
  assert.equal(normalizeToySafeArea({ immersive: true, safeArea: { top: 0 } }).hudTop, 48);
  assert.equal(normalizeToySafeArea({ immersive: true, safeArea: { top: 52 } }).hudTop, 60);
  assert.equal(normalizeToySafeArea({ safeArea: { top: 0 } }).hudTop, 16);
  assert.equal(normalizeToySafeArea({ safeArea: { top: 11.4 } }).hudTop, 24);
  const { win, doc, root } = toyPage(), timers = new Map(), calls = [], feedback = [];
  let nextId = 0, resized = 0, cached = 0, changed, unsubscribed = 0;
  win.setTimeout = (fn, delay) => { timers.set(++nextId, { fn, delay }); return nextId; };
  win.clearTimeout = id => timers.delete(id);
  win.requestAnimationFrame = fn => win.setTimeout(fn, 16);
  win.cancelAnimationFrame = win.clearTimeout;
  win.toy = { onContainerChange(fn) { changed = fn; return () => unsubscribed++; },
    getContainerState: async () => ({ safeArea: { left: 4 } }),
    setContainerMode: async mode => { calls.push(mode); } };
  new Element('nav', new Element('header', root, '', 'command'));
  new Element('div', root, 'v4QuickBar');
  const style = { width: '200px', height: '400px' };
  const bridge = mountToyBridge({ win, doc, scene: { canvas: { style }, resize() { resized++; },
    cacheCanvasRect() { cached++; } }, showEvent: message => feedback.push(message) });
  await settle();
  assert.equal(root.style['--toy-safe-left'], '4px');
  const before = resized;
  changed({ safeArea: { top: 12.2 }, orientation: 'landscape', immersive: true });
  win.dispatchEvent(new Event('orientationchange'));
  assert.equal(resized, before + 2);
  assert.deepEqual(style, { width: '', height: '' });
  assert.equal(root.style['--toy-hud-top'], '48px');
  assert.equal(root.dataset.toyOrientation, 'landscape');
  assert.equal(root.dataset.toyImmersive, '1');
  assert.deepEqual([...timers.values()].map(x => x.delay), [16, 120, 350, 700]);
  for (const [id, { fn }] of timers) { timers.delete(id); fn(); }
  assert.equal(resized, before + 6);
  assert.equal(cached, resized);
  const btn = doc.getElementById('toyFullscreenBtn');
  assert.equal(btn.textContent, '退出全屏');
  btn.dispatchEvent(new Event('click'));
  await settle();
  assert.equal(doc.getElementById('toyQuickFullscreenBtn').textContent, '横屏全屏');
  btn.dispatchEvent(new Event('click'));
  await settle();
  assert.deepEqual(calls, [{ orientation: 'auto', immersive: false }, { orientation: 'landscape', immersive: true }]);
  win.toy.setContainerMode = async () => { throw Error(); };
  btn.dispatchEvent(new Event('click'));
  await settle();
  assert.equal(feedback.length, 1);
  assert.equal(btn.textContent, '退出全屏');
  bridge.dispose();
  assert.equal(timers.size, 0);
  const after = resized;
  win.dispatchEvent(new Event('resize'));
  changed({});
  assert.equal(resized, after);
  assert.equal(unsubscribed, 1);
  assert.equal(doc.getElementById('toyFullscreenBtn'), null);
});

test('全屏按钮和容器状态接口遵循 isSupport，兼容未提供 isSupport 的容器', async () => {
  for (const supported of [false, true, undefined]) {
    const { doc, win, root } = toyPage(), calls = [], checked = [];
    new Element('nav', new Element('header', root, '', 'command'));
    new Element('div', root, 'v4QuickBar');
    Object.assign(win, { setTimeout, clearTimeout, toy: {
      onContainerChange() { calls.push('onContainerChange'); },
      getContainerState() { calls.push('getContainerState'); },
      setContainerMode() { calls.push('setContainerMode'); },
    } });
    if (supported !== undefined) win.toy.isSupport = name => { checked.push(name); return supported; };
    const bridge = mountToyBridge({ win, doc });
    try {
      await settle();
      assert.equal(Boolean(doc.getElementById('toyFullscreenBtn')), supported !== false);
      assert.equal(Boolean(doc.getElementById('toyQuickFullscreenBtn')), supported !== false);
      assert.deepEqual(checked.sort(), supported === undefined ? [] : ['getContainerState', 'onContainerChange', 'setContainerMode']);
      assert.deepEqual(calls, supported === false ? [] : ['onContainerChange', 'getContainerState']);
    } finally { bridge.dispose(); }
  }
});

test('云存档按 Toy SDK 分片协议恢复和写入，支持旧单键兼容、节流、去重与频控退避', async () => {
  const metaKey = 'ashwood_save_v1_meta';
  const legacyKey = 'ashwood_save_v1';
  for (const wrapped of [false, true]) {
    const reads = [], writes = [];
    const store = new Map();
    let time = 0, failure, readCode, imported;
    const bundle = { schemaVersion: 1, meta: { memoryStoreSnapshot: { version: 1 } } };
    const toy = {
      async getCloudStorage(keys) {
        reads.push(keys);
        const items = Object.fromEntries(keys.map(k => [k, store.get(k)]));
        return wrapped ? { code: readCode, data: items } : { ...items, code: readCode };
      },
      async setCloudStorage(items) {
        writes.push(items);
        if (failure instanceof Error) throw failure;
        if (failure) return failure;
        for (const [k, v] of Object.entries(items)) {
          assert.ok(Buffer.byteLength(String(v), 'utf8') <= 1024, `单 key ${k} 不得超 1024B`);
          store.set(k, v);
        }
      },
    };
    const sync = createToyCloudSync({ toy, getBackup: () => ({ ...bundle, exportedAt: time }),
      importBackup: data => { imported = data; }, now: () => time });
    assert.deepEqual(await sync.tryRestore(), { restored: false });
    const saving = sync.requestSave('manual');
    assert.deepEqual(await sync.requestSave(), { skipped: 'throttled' });
    const savedRes = await saving;
    assert.equal(savedRes.saved, true);
    assert.equal(savedRes.reason, 'manual');
    assert.ok(store.has(metaKey));
    assert.ok(store.has('ashwood_save_v1_c0'));
    readCode = 307044;
    assert.deepEqual(await sync.tryRestore(), { restored: false });
    assert.equal(imported, undefined);
    readCode = '0';
    const restoredRes = await sync.tryRestore();
    assert.equal(restoredRes.restored, true);
    assert.equal(restoredRes.sharded, true);
    assert.deepEqual(imported, { ...bundle, exportedAt: 0 });
    assert.deepEqual(reads[0], [metaKey, legacyKey]);
    time = 29999;
    assert.deepEqual(await sync.requestSave(), { skipped: 'throttled' });
    time++;
    assert.deepEqual(await sync.requestSave(), { skipped: 'unchanged' });
    assert.equal(writes.length, 1);
    bundle.meta.memoryStoreSnapshot.version++;
    for (const backoffMs of [60000, 120000, 240000, 300000, 300000]) {
      failure = writes.length % 2 ? { code: '307044' } : Error('307044');
      assert.deepEqual(await sync.requestSave(), { saved: false, backoffMs });
      time += backoffMs - 1;
      assert.equal((await sync.requestSave()).skipped, 'throttled');
      time++;
    }
    assert.equal(writes.length, 6);
    failure = null;
    assert.equal((await sync.requestSave()).saved, true);
    time += 30000;
    bundle.meta.memoryStoreSnapshot.version++;
    failure = { code: 307044 };
    assert.deepEqual(await sync.requestSave(), { saved: false, backoffMs: 60000 });
    store.set('ashwood_save_v1_c0', '{');
    assert.equal((await sync.tryRestore()).restored, false);
  }
});

test('玩家输入内容安全检测遵循 toy.checkInputSafety 协议', async () => {
  const calls = [];
  const passToy = {
    isSupport: async name => name === 'checkInputSafety',
    checkInputSafety: async payload => { calls.push(payload); return { passed: true, status: 'passed' }; },
  };
  assert.equal((await checkToyInputSafety('灰林新世界', { scene: 'world_create', toy: passToy, toyMode: true })).safe, true);
  assert.deepEqual(calls, [{ text: '灰林新世界', scene: 'world_create' }]);
  assert.equal((await checkToyInputSafety('   ', { toy: passToy, toyMode: true })).skipped, true);
  const blockToy = { checkInputSafety: async () => ({ passed: false, status: 'rejected' }) };
  await assert.rejects(() => checkToyInputSafety('敏感测试词', { toy: blockToy, toyMode: true }), /未通过安全检测/);
  const unavailableToy = { checkInputSafety: async () => ({ passed: false, status: 'unavailable' }) };
  await assert.rejects(() => checkToyInputSafety('服务异常测试', { toy: unavailableToy, toyMode: true }), /未通过安全检测|暂时无法完成/);
  const unknownToy = { checkInputSafety: async () => ({ status: 'unavailable' }) };
  await assert.rejects(() => checkToyInputSafety('未知返回测试', { toy: unknownToy, toyMode: true }), /暂时无法完成/);
  assert.equal((await checkToyInputSafety('普通本地模式', { toy: null, toyMode: false })).skipped, true);
});

test('静态连接使用本地命名空间，Worker 重启失败后仍保持零网络请求', async t => {
  const requests = [], statuses = [], changes = [], starts = [];
  t.mock.method(globalThis, 'fetch', async url => { requests.push(url); throw Error(); });
  let worker;
  class Worker {
    constructor() { worker = this; }
    postMessage(msg) {
      if (msg.type === 'init') {
        starts.push(msg);
        queueMicrotask(() => starts.length > 1 ? this.onerror({ message: '启动失败' }) :
          this.onmessage({ data: { type: 'ready', requestId: msg.requestId, generation: 'one', state: {
            epoch: 1, time: 0, location: 'camp', pendingReservationIds: ['pending'] } } }));
      }
    }
    terminate() {}
  }
  const api = createConnection({ staticToyMode: true, simMode: 'server', WorkerImpl: Worker, receive() {},
    status: value => statuses.push(value), onModeChange: (...args) => changes.push(args), inWorld: () => false });
  t.after(() => api.close());
  await api.poll();
  assert.equal(starts[0].namespace, 'toy');
  assert.equal(starts[0].cloudUnavailable, true);
  await assert.rejects(post('research'), /当前离线版仅支持预置法术库切换/);
  worker.onerror({ message: '运行中断' });
  await settle();
  await api.poll({ force: true });
  assert.equal(starts.length, 2);
  assert.equal(api.mode, 'local');
  assert.deepEqual(changes.map(([mode, detail]) => [mode, detail.staticToyMode]), [['local', true]]);
  assert.equal(statuses.at(-1), false);
  assert.deepEqual(requests, []);
});

test('静态工坊开放靶场与 AW1 分享导入，仍严格屏蔽密钥和 BYOK', t => {
  const { root, doc } = toyPage();
  const original = Object.getOwnPropertyDescriptor(globalThis, 'document');
  Object.defineProperty(globalThis, 'document', { configurable: true, value: doc });
  t.after(() => original ? Object.defineProperty(globalThis, 'document', original) : delete globalThis.document);
  const host = new Element('section', root, '', 'research-panel');
  createWorkshopUI().renderSlotBar({});
  assert.deepEqual(host.querySelectorAll('button').map(node => node.textContent), ['进靶场试手法', '导入法术口令']);
  assert.equal(doc.getElementById('byokPanel'), null);
  assert.ok(doc.getElementById('shareCodeInput'));
  assert.deepEqual(getByokHeaders(), {});
});

test('探针 ZIP 根目录、体积、WASM 运算及门禁拒绝违规资源', async t => {
  const dir = temp(t);
  mkdirSync(dir);
  const stale = join(dir, 'stale.mjs');
  writeFileSync(stale, '');
  const { outDir, zipPath } = buildToyProbe({ outDir: dir });
  assert.equal(existsSync(stale), false);
  assert.ok(verifyToyBundle(outDir, zipPath, { probe: true }));
  const zip = readFileSync(zipPath);
  assert.ok(zip.length < 15 * 1024);
  assert.deepEqual(listZipEntries(zip).sort(), ['index.html', 'probe-add.wasm', 'probe-mod.js', 'probe-worker.js']);
  const wasm = readFileSync(join(outDir, 'probe-add.wasm'));
  assert.equal(wasm.length, 41);
  assert.equal((await WebAssembly.instantiate(wasm)).instance.exports.add(20, 22), 42);
  for (const [name, content, error] of [
    ['bad.mjs', '', /不允许 \.mjs 文件 bad\.mjs/],
    ['LICENSE', '', /不允许无后缀文件 LICENSE/],
    ['bad.bin', '', /不支持扩展名 \.bin/],
    ['bad.js', 'import(`./old.mjs?v=1#module`)', /含本地 \.mjs 模块引用/],
    ['bad-subpath.js', "import('/foo-bar.js')", /含根绝对静态资源路径/],
  ]) {
    writeFileSync(zipPath, createZipBuffer([['index.html', '<html></html>'], [name, content]]));
    assert.throws(() => verifyToyBundle(outDir, zipPath, { probe: true }), error);
    const file = join(outDir, name);
    writeFileSync(file, content);
    assert.throws(() => verifyToyBundle(outDir, null, { probe: true }), error);
    rmSync(file);
  }
  for (const content of ['<iframe>', '"/assets/bad"', 'https://example.com/', 'https://s1.hdslb.com.example.com/']) {
    writeFileSync(join(outDir, 'invalid.html'), content);
    assert.throws(() => verifyToyBundle(outDir, null, { probe: true }));
  }
});

test('正式包通过预检，内容哈希确定且所有模型及模拟资源可从纯静态子路径读取', async t => {
  const { outDir, zipPath } = buildToyBundle({ outDir: temp(t) });
  const second = buildToyBundle({ outDir: temp(t), skipZip: true });
  assert.ok(verifyToyBundle(outDir, zipPath));
  assert.ok(statSync(zipPath).size <= 50 * 1024 * 1024);
  const entries = listZipEntries(readFileSync(zipPath));
  const findHashed = logical => {
    const ext = extname(logical);
    const dir = logical.includes('/') ? logical.slice(0, logical.lastIndexOf('/') + 1) : '';
    const stem = logical.slice(dir.length, -ext.length);
    const esc = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const re = new RegExp(`^${esc(dir)}${esc(stem)}\\.[0-9a-f]{8}${esc(ext)}$`);
    return entries.find(e => re.test(e)) || null;
  };
  assert.ok(entries.includes('index.html'));
  assert.deepEqual(entries.filter(name => !extname(name) || extname(name).toLowerCase() === '.mjs'), []);
  assert.ok(entries.includes('vendor/three/LICENSE.txt'));
  assert.equal(entries.includes('assets/mps-beian-badge.png'), false);
  assert.equal(entries.includes('assets/guide/t1-barrel.png'), false);
  assert.ok(statSync(join(outDir, 'index.html')).size <= 1048576);
  const read = file => readFileSync(join(outDir, file), 'utf8');
  const appJs = findHashed('app.js');
  assert.equal(read(appJs).includes('mps-beian-badge'), false);
  const styleCss = findHashed('style.css');
  const mobileCss = findHashed('mobile.css');
  const themeCss = findHashed('assets/outpost-theme.css');
  const transportJs = findHashed('local-sim-transport.js');
  const workerJs = findHashed('local-sim-worker.js');
  const worldJs = findHashed('sim/src/world.js');
  const generatorJs = findHashed('shared/generator.js');
  const workshopFile = findHashed('workshop-ui.js');
  const toyBridgeJs = findHashed('toy-bridge.js');
  const toyForgeJs = findHashed('toy-spell-forge.js');
  const plazaPrefsJs = findHashed('plaza-prefs.js');
  const spellCardJs = findHashed('spell-codex-card.js');
  const sceneJs = findHashed('scene.js');
  const layerSceneJs = findHashed('layer-scene.js');
  const understoryJs = findHashed('woodland-understory.js');
  const monsterCatalogJs = findHashed('sim/public/monster-catalog.js');
  for (const h of [appJs, styleCss, mobileCss, themeCss, transportJs, workerJs, worldJs, generatorJs,
    workshopFile, toyBridgeJs, toyForgeJs, plazaPrefsJs, spellCardJs, sceneJs, layerSceneJs, understoryJs, monsterCatalogJs]) {
    assert.ok(h, '缺少预期带内容哈希的资源');
  }
  // 验证两次构建哈希完全一致，且稳定资产不带哈希
  for (const logical of ['app.js', 'style.css', 'mobile.css', 'assets/outpost-theme.css', 'local-sim-worker.js', 'workshop-ui.js']) {
    const firstFile = findHashed(logical);
    assert.ok(existsSync(join(second.outDir, firstFile)), `二次构建哈希漂移: ${firstFile}`);
  }
  assert.ok(entries.includes('vendor/three/three.module.js'));
  assert.ok(entries.includes('assets/fonts/Saira.ttf'));
  assert.ok(entries.includes('sim/vendor/quickjs/core/index.js'));
  assert.ok(entries.includes('sim/vendor/quickjs/release-sync/emscripten-module.wasm'));
  assert.ok(entries.includes('assets/codex/spells-v1.json'));
  assert.ok(read('index.html').includes(`<script type="module" src="./${appJs}">`));
  assert.ok(read('index.html').includes(`href="./${styleCss}"`));
  assert.ok(read('index.html').includes(`href="./${mobileCss}"`));
  assert.ok(read('index.html').includes(`href="./${themeCss}"`));
  assert.ok(read(transportJs).includes(`workerUrl = './${workerJs}'`));
  assert.ok(read(workerJs).includes(`import('./${worldJs}')`));
  assert.match(read(findHashed('quickjs-browser-loader.js')), /import\(`\$\{resolvedBase\}\/core\/index\.js`\)/);
  const manifest = JSON.parse(read('assets/models/manifest.json'));
  const models = Object.values(manifest.slots).map(slot => slot.url).filter(Boolean);
  assert.equal(models.length, 94);
  assert.ok(models.every(url => url.startsWith('./assets/models/') && existsSync(join(outDir, url))));
  for (const name of entries.filter(name => name.startsWith('sim/vendor/quickjs/') && name.endsWith('.js'))) {
    assert.doesNotMatch(read(name), /['"]@jitl\//);
  }
  assert.match(read(generatorJs), /from '\.\.\/monster-catalog\.[0-9a-f]{8}\.js'/);
  const workshopJs = read(workshopFile);
  for (const spec of [toyForgeJs, plazaPrefsJs, spellCardJs]) {
    assert.ok(workshopJs.includes(`'./${spec}'`), `${workshopFile} 缺少哈希相对导入 ./${spec}`);
  }
  assert.doesNotMatch(workshopJs, /['"]\/(?:toy-spell-forge|plaza-prefs|spell-codex-card)\.js['"]/);
  const types = { '.html': 'text/html', '.css': 'text/css', '.js': 'text/javascript', '.txt': 'text/plain',
    '.json': 'application/json', '.wasm': 'application/wasm', '.glb': 'model/gltf-binary', '.ttf': 'font/ttf' };
  const prefix = '/toy-subpath/', available = new Set(entries);
  const server = createServer((req, res) => {
    const path = req.url.slice(prefix.length) || 'index.html';
    if (!req.url.startsWith(prefix) || !available.has(path)) return res.writeHead(404).end();
    res.writeHead(200, { 'content-type': types[extname(path)] ?? 'application/octet-stream' }).end(readFileSync(join(outDir, path)));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}${prefix}`;
  for (const file of ['index.html', themeCss, 'assets/fonts/Saira.ttf', mobileCss, appJs,
    toyBridgeJs, toyForgeJs, plazaPrefsJs, spellCardJs,
    'vendor/three/three.module.js', 'vendor/three/LICENSE.txt', workerJs, worldJs, generatorJs,
    sceneJs, layerSceneJs, understoryJs, monsterCatalogJs,
    'sim/fixtures/trial-manuals.json', 'sim/vendor/quickjs/core/index.js',
    'sim/vendor/quickjs/release-sync/emscripten-module.wasm', 'assets/models/manifest.json', models[0]]) {
    const response = await fetch(new URL(file, base));
    assert.equal(response.status, 200, file);
    assert.equal(response.headers.get('content-type'), types[extname(file)]);
    await response.arrayBuffer();
  }
  assert.equal((await fetch(new URL('/api/state', base))).status, 404);
});
