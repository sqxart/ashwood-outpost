import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { loadBrowserQuickJS, resetBrowserQuickJSCache } from '../public/quickjs-browser-loader.mjs';
import { startTestServer, stopTestChild } from './verify-process.mjs';

const vendorPrefix = '/sim/vendor/quickjs/';
const wasm = 'release-sync/emscripten-module.wasm';
const vendorModules = [
  'ffi-types/index.mjs',
  'core/index.mjs',
  'core/chunk-V2S4ZYJR.mjs',
  'core/chunk-TAV5CUKK.mjs',
  'core/module-ES6BEMUI.mjs',
  'core/module-asyncify-2EFITU5U.mjs',
  'release-sync/emscripten-module.browser.mjs',
  'release-sync/ffi.mjs',
  'release-sync/index.mjs',
];
const jsType = 'text/javascript; charset=utf-8';
const jsonType = 'application/json; charset=utf-8';

/** 直接发送请求目标，用服务端来处理点段和百分号编码。 */
function getRaw(base, path, method = 'GET', headers = {}) {
  return new Promise((resolve, reject) => {
    const req = request(base, { path, method, headers }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('error', reject);
      res.on('end', () => resolve({
        status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks),
      }));
    });
    req.on('error', reject);
    req.setTimeout(5000, () => req.destroy(new Error('静态资源请求超时')));
    req.end();
  });
}

/** 检查打包产物中的静态导入、再导出和动态字符串导入。 */
function checkModule(bytes, path) {
  const source = bytes.toString('utf8');
  const imports = /(?:\bimport\s*(?:\(\s*)?|\bfrom\s*)(["'])([^"'\r\n]+)\1/g;
  for (const [, , specifier] of source.matchAll(imports)) {
    assert.match(specifier, /^\.\.?\//, path + ' ' + specifier);
  }
  assert.doesNotMatch(source, /["']node:/, path);
  return source;
}

test('路线 A 模拟资源分发与 QuickJS 浏览器运行时', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'ashwood-routeA-static-'));
  let server;
  t.after(async () => {
    try {
      await stopTestChild(server?.child);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
  server = await startTestServer(dir);
  const { base } = server;

  async function resource(path, type) {
    const response = await getRaw(base, path);
    assert.equal(response.status, 200, path);
    assert.equal(response.headers['content-type'], type, path);
    assert.ok(response.body.length > 0, path);
    return response;
  }

  await t.test('白名单资源及旧静态路由返回正确内容和类型', async () => {
    const scripts = [
      ['/sim/world.mjs', '/sim/ability.mjs', '/sim/trial.mjs'],
      ['space', 'economy', 'generator', 'ruin-dag', 'snapshot-encoder'].map(file => '/sim/src/' + file + '.mjs'),
      ['/sim/public/monster-catalog.mjs', '/sim/public/snapshot.mjs'],
      ['/shared/space.mjs', '/public/monster-catalog.mjs', '/quickjs-browser-loader.mjs', '/local-idb-store.mjs'],
    ].flat();
    for (const path of scripts) {
      const { body } = await resource(path, jsType);
      assert.match(body.toString('utf8'), /\bexport\b/, path);
    }
    const space = await resource('/sim/src/space.mjs', jsType);
    assert.deepEqual(space.body, (await resource('/shared/space.mjs', jsType)).body);
    const catalog = await resource('/sim/public/monster-catalog.mjs', jsType);
    assert.deepEqual(catalog.body, (await resource('/public/monster-catalog.mjs', jsType)).body);
    for (const file of ['seed-spells.json', 'trial-manuals.json']) {
      const { body } = await resource('/sim/fixtures/' + file, jsonType);
      assert.ok(JSON.parse(body.toString('utf8')));
    }
    const { body } = await resource('/', 'text/html; charset=utf-8');
    assert.match(body.toString('utf8'), /<!doctype html>/i);
    const path = vendorPrefix + wasm;
    const binary = await resource(path, 'application/wasm');
    assert.deepEqual(binary.body.subarray(0, 4), Buffer.from('\0asm'));
    const head = await getRaw(base, path, 'HEAD');
    assert.equal(head.status, binary.status);
    const { date: headDate, ...headHeaders } = head.headers;
    const { date: getDate, ...getHeaders } = binary.headers;
    assert.deepEqual(headHeaders, getHeaders);
    assert.equal(head.body.length, 0);
  });

  await t.test('强标签覆盖最终资源字节，弱标签列表与 HEAD 条件请求返回空体', async () => {
    for (const path of ['/', '/sim/src/space.mjs', vendorPrefix + 'core/index.mjs', vendorPrefix + wasm]) {
      const { headers, body } = await getRaw(base, path);
      const etag = '"' + createHash('sha256').update(body).digest('hex').slice(0, 16) + '"';
      assert.equal(headers.etag, etag);
      assert.equal(headers['cache-control'], path.startsWith(vendorPrefix) ? 'public, max-age=604800, immutable' : 'no-cache');
      for (const method of ['GET', 'HEAD']) {
        const hit = await getRaw(base, path, method, { 'If-None-Match': '"miss", W/' + etag });
        assert.equal(hit.status, 304);
        assert.equal(hit.headers.etag, etag);
        assert.equal(hit.headers['cache-control'], headers['cache-control']);
        assert.equal(hit.body.length, 0);
      }
      assert.equal((await getRaw(base, path, 'GET', { 'If-None-Match': '"miss"' })).status, 200);
    }
  });

  await t.test('路径异常、非白名单和折叠后命中其他路由的请求均被拒绝', async () => {
    const paths = [
      '/sim', '/sim/', '/sim/src/../server.mjs', '/sim/../server.mjs', '/sim/../public/index.html',
      '/sim/../index.html', '/sim/../api/health', '/sim/../favicon.ico', '/foo/../sim/world.mjs',
      '/sim/src/%2e%2e/providers.mjs', '/sim/src/%2E%2E%2fserver.mjs', '/sim/src/%5cstore.mjs',
      '/sim/src/%00space.mjs', '/sim/src/%zz', '/sim/src//space.mjs', '/sim/src/\\space.mjs',
      '/sim/src/x:space.mjs', '/sim/src/nested/space.mjs', '/sim/src/%73pace.mjs',
      ...['store', 'session-hub', 'inspection-pool', 'inspection-worker', 'maintenance-agent', 'llm-safety',
        'blueprint-forge', 'research-ledger', 'research', 'research-worker', 'review-export', 'coding-agent',
        'data-lock', 'job-ledger', 'byok-probe', 'sse-stream', 'world-blueprint', 'unknown-module']
        .map(name => '/sim/src/' + name + '.mjs'),
      '/sim/server.mjs', '/sim/model.mjs', '/sim/providers.mjs', '/sim/.env', '/sim/data/worlds.sqlite',
      vendorPrefix + 'release-sync/emscripten-module.mjs',
    ];
    for (const path of paths) {
      const response = await getRaw(base, path);
      assert.equal(response.status, 403, path);
      assert.deepEqual(JSON.parse(response.body), { error: '禁止访问该模拟资源路径' }, path);
    }
    assert.equal((await getRaw(base, '/sim/world.mjs?cache=1')).status, 200);
    const head = await getRaw(base, '/sim/src/store.mjs', 'HEAD');
    assert.equal(head.status, 403);
    assert.equal(head.body.length, 0);
  });

  await t.test('HTTP 下载的 ESM 产物能加载同源 WASM 并执行 QuickJS 字节码', async t => {
    const vendorDir = join(dir, 'quickjs');
    let coreEntry;
    for (const path of [...vendorModules, wasm]) {
      const { body } = await resource(vendorPrefix + path, path === wasm ? 'application/wasm' : jsType);
      if (path !== wasm) checkModule(body, path);
      const target = join(vendorDir, path);
      await mkdir(dirname(target), { recursive: true });
      if (path === 'core/index.mjs') coreEntry = body;
      else await writeFile(target, body);
    }
    const loader = await resource('/quickjs-browser-loader.mjs', jsType);
    const loaderSource = checkModule(loader.body, 'quickjs-browser-loader.mjs');
    assert.doesNotMatch(loaderSource, /\bimport\s*\(\s*["'](?!\.\.?(?:\/))/);

    // 在 Node 中用文件 URL 导入下载的 ESM，把 WASM 请求交给真实 HTTP 服务。
    const baseUrl = pathToFileURL(vendorDir).href;
    const fetchFromNode = globalThis.fetch;
    let wasmRequests = 0;
    t.mock.method(globalThis, 'fetch', (input, options) => {
      assert.equal(String(input), baseUrl + '/' + wasm);
      wasmRequests++;
      return fetchFromNode(base + vendorPrefix + wasm, options);
    });
    const originalWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
    globalThis.window = {};
    t.after(() => {
      if (originalWindow) Object.defineProperty(globalThis, 'window', originalWindow);
      else delete globalThis.window;
      resetBrowserQuickJSCache();
    });
    // 先不给入口文件，随后补齐同一资源根并重试。
    await assert.rejects(loadBrowserQuickJS({ baseUrl }), { code: 'ERR_MODULE_NOT_FOUND' });
    await writeFile(join(vendorDir, 'core', 'index.mjs'), coreEntry);
    const [quickjs, same] = await Promise.all([
      loadBrowserQuickJS({ baseUrl }),
      loadBrowserQuickJS({ baseUrl: baseUrl + '///' }),
    ]);
    assert.equal(quickjs, same);
    assert.equal(await loadBrowserQuickJS({ baseUrl }), quickjs);
    assert.equal(wasmRequests, 1);
    const context = quickjs.newContext();
    try {
      const result = context.unwrapResult(context.evalCode('1 + 2'));
      try {
        assert.equal(context.getNumber(result), 3);
      } finally {
        result.dispose();
      }
    } finally {
      context.dispose();
    }
  });
});
