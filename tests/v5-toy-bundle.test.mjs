import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join, extname } from 'node:path';
import { tmpdir } from 'node:os';
import { createServer } from 'node:http';
import { setImmediate as settle } from 'node:timers/promises';
import { Element } from './helpers/dom-element.mjs';
import { buildToyBundle, buildToyProbe, listZipEntries, verifyToyBundle } from '../scripts/build-toy.mjs';
import { isStaticToyMode, normalizeToySafeArea, createToyCloudSync, mountToyBridge } from '../public/toy-bridge.mjs';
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
    { top: 11.4, right: 3, bottom: 0, left: 0, hudTop: 56, immersive: true, orientation: 'auto' });
  assert.equal(normalizeToySafeArea().hudTop, 52);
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
  assert.equal(root.style['--toy-hud-top'], '57px');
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

test('两种云存档签名、有效恢复、节流、内容去重和频控退避', async () => {
  for (const positional of [false, true]) {
    let time = 0, writes = 0, error, value, imported;
    const bundle = { schemaVersion: 1, meta: { memoryStoreSnapshot: { version: 1 } } };
    function set(key, data) { assert.equal(key, 'ashwood_save_v1'); writes++; if (error) throw error; value = data; }
    const toy = positional ? { setCloudStorage: set, getCloudStorage(key) { assert.equal(key, 'ashwood_save_v1'); return value; } }
      : { setCloudStorage({ key, value }) { set(key, value); }, getCloudStorage({ key }) { assert.equal(key, 'ashwood_save_v1'); return { data: { value } }; } };
    const sync = createToyCloudSync({ toy, getBackup: () => ({ ...bundle, exportedAt: time }),
      importBackup: data => { imported = data; }, now: () => time });
    assert.deepEqual(await sync.tryRestore(), { restored: false });
    assert.equal((await sync.requestSave()).saved, true);
    assert.equal((await sync.tryRestore()).restored, true);
    assert.equal(imported.meta.memoryStoreSnapshot.version, 1);
    time = 29999;
    assert.deepEqual(await sync.requestSave(), { skipped: 'throttled' });
    time++;
    assert.deepEqual(await sync.requestSave(), { skipped: 'unchanged' });
    assert.equal(writes, 1);
    bundle.meta.memoryStoreSnapshot.version++;
    for (const backoffMs of [60000, 120000, 240000, 300000, 300000]) {
      error = writes % 2 ? { code: 307044 } : Error('307044');
      assert.deepEqual(await sync.requestSave(), { saved: false, backoffMs });
      time += backoffMs - 1;
      assert.equal((await sync.requestSave()).skipped, 'throttled');
      time++;
    }
    error = null;
    assert.equal((await sync.requestSave()).saved, true);
    value = '{';
    assert.equal((await sync.tryRestore()).restored, false);
  }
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

test('静态工坊仅挂载靶场入口，屏蔽密钥和分享输入', t => {
  const { root, doc } = toyPage();
  const original = Object.getOwnPropertyDescriptor(globalThis, 'document');
  Object.defineProperty(globalThis, 'document', { configurable: true, value: doc });
  t.after(() => original ? Object.defineProperty(globalThis, 'document', original) : delete globalThis.document);
  const host = new Element('section', root, '', 'research-panel');
  createWorkshopUI().renderSlotBar({});
  assert.deepEqual(host.querySelectorAll('button').map(node => node.textContent), ['进靶场试手法']);
  assert.equal(doc.getElementById('byokPanel'), null);
  assert.equal(doc.getElementById('shareCodeInput'), null);
  assert.deepEqual(getByokHeaders(), {});
});

test('探针 ZIP 根目录、体积、WASM 运算及门禁拒绝违规资源', async t => {
  const { outDir, zipPath } = buildToyProbe({ outDir: temp(t) });
  assert.ok(verifyToyBundle(outDir, zipPath, { probe: true }));
  const zip = readFileSync(zipPath);
  assert.ok(zip.length < 15 * 1024);
  assert.deepEqual(listZipEntries(zip).sort(), ['index.html', 'probe-add.wasm', 'probe-mod.mjs', 'probe-worker.mjs']);
  const wasm = readFileSync(join(outDir, 'probe-add.wasm'));
  assert.equal(wasm.length, 41);
  assert.equal((await WebAssembly.instantiate(wasm)).instance.exports.add(20, 22), 42);
  for (const content of ['<iframe>', '"/assets/bad"', 'https://example.com/', 'https://s1.hdslb.com.example.com/']) {
    writeFileSync(join(outDir, 'invalid.html'), content);
    assert.throws(() => verifyToyBundle(outDir, null, { probe: true }));
  }
});

test('正式包通过预检，所有模型及模拟资源可从纯静态子路径读取', async t => {
  const { outDir, zipPath } = buildToyBundle({ outDir: temp(t) });
  assert.ok(verifyToyBundle(outDir, zipPath));
  assert.ok(statSync(zipPath).size <= 50 * 1024 * 1024);
  const entries = listZipEntries(readFileSync(zipPath));
  assert.ok(entries.includes('index.html'));
  assert.ok(statSync(join(outDir, 'index.html')).size <= 1048576);
  const read = file => readFileSync(join(outDir, file), 'utf8');
  const manifest = JSON.parse(read('assets/models/manifest.json'));
  const models = Object.values(manifest.slots).map(slot => slot.url).filter(Boolean);
  assert.equal(models.length, 94);
  assert.ok(models.every(url => url.startsWith('./assets/models/') && existsSync(join(outDir, url))));
  for (const name of entries.filter(name => name.startsWith('sim/vendor/quickjs/') && name.endsWith('.mjs'))) {
    assert.doesNotMatch(read(name), /['"]@jitl\//);
  }
  assert.match(read('shared/generator.mjs'), /from '\.\.\/monster-catalog\.mjs'/);
  const types = { '.html': 'text/html', '.css': 'text/css', '.js': 'text/javascript', '.mjs': 'text/javascript',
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
  for (const file of ['index.html', 'assets/outpost-theme.css', 'assets/fonts/Saira.ttf', 'mobile.css', 'app.mjs',
    'toy-bridge.mjs', 'vendor/three/three.module.js', 'local-sim-worker.mjs', 'sim/src/world.mjs', 'shared/generator.mjs',
    'sim/public/monster-catalog.mjs', 'sim/fixtures/trial-manuals.json', 'sim/vendor/quickjs/core/index.mjs',
    'sim/vendor/quickjs/release-sync/emscripten-module.wasm', 'assets/models/manifest.json', models[0]]) {
    const response = await fetch(new URL(file, base));
    assert.equal(response.status, 200, file);
    assert.equal(response.headers.get('content-type'), types[extname(file)]);
    await response.arrayBuffer();
  }
  assert.equal((await fetch(new URL('/api/state', base))).status, 404);
});
