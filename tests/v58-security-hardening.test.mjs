import test from 'node:test';
import assert from 'node:assert/strict';
import { createConnection } from 'node:net';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startTestServer, stopTestChild } from './verify-process.mjs';
import { compileCheckAbility, evaluate } from '../ability.mjs';
import { resolveChromePath } from '../scripts/lib/chrome-path.mjs';

const ROOT = fileURLToPath(new URL('../', import.meta.url));

function rawHttp({ port, path, method = 'GET', rawHeaders = [], body = '' }) {
  return new Promise((resolve, reject) => {
    const lines = [`${method} ${path} HTTP/1.1`];
    for (const [k, v] of rawHeaders) lines.push(`${k}: ${v}`);
    if (body) lines.push(`Content-Length: ${Buffer.byteLength(body)}`);
    lines.push('Connection: close', '', body);
    const socket = createConnection(port, '127.0.0.1', () => socket.write(lines.join('\r\n')));
    const bufs = [];
    socket.on('data', d => bufs.push(d));
    socket.on('end', () => {
      const full = Buffer.concat(bufs).toString('utf8');
      const [head, rest = ''] = full.split('\r\n\r\n');
      const status = Number(head.match(/^HTTP\/1\.[01] (\d{3})/)?.[1] || 0);
      resolve({ status, text: rest });
    });
    socket.on('error', reject);
  });
}

test('server.mjs: POST Content-Type 415、Host 归一化与去重、/api/health 脱敏与畸形 URL 400', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'ashwood-sec-'));
  const { base, child } = await startTestServer(dir);
  t.after(async () => {
    await stopTestChild(child);
    try { rmSync(dir, { recursive: true, force: true }); } catch {}
  });
  const port = Number(new URL(base).port);

  // 1) POST /api/* 拒绝非 application/json 请求体（415）
  const plain = await fetch(`${base}/api/save`, {
    method: 'POST',
    headers: { 'Content-Type': 'text/plain' },
    body: '{}',
  });
  assert.equal(plain.status, 415);

  const missingCt = await fetch(`${base}/api/save`, { method: 'POST', body: '{}' });
  assert.equal(missingCt.status, 415);

  const okJson = await fetch(`${base}/api/save`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json; charset=utf-8' },
    body: '{}',
  });
  assert.equal(okJson.status, 200);

  // 2) Host 头大小写归一化通过，重复 Host 头被拒绝（403）
  const mixedHost = await rawHttp({
    port,
    path: '/api/health',
    rawHeaders: [['Host', `LOCALHOST:${port}`]],
  });
  assert.equal(mixedHost.status, 200);

  const dupHost = await rawHttp({
    port,
    path: '/api/health',
    rawHeaders: [['Host', `127.0.0.1:${port}`], ['Host', 'evil.example']],
  });
  assert.equal(dupHost.status, 403);

  // 3) /api/health 移除 saveDirectory 与 pid，仅保留布尔健康标识与摘要指纹
  const health = await (await fetch(`${base}/api/health`)).json();
  assert.equal(health.ok, true);
  assert.equal(health.app, 'greywood-layers');
  assert.equal('saveDirectory' in health, false);
  assert.equal('pid' in health, false);
  assert.match(health.saveFingerprint, /^[0-9a-f]{16}$/);

  // 4) 畸形百分号 URL 返回 400（不穿透到顶层错误处理）
  const badUrl = await rawHttp({
    port,
    path: '/%E0%A4%A',
    rawHeaders: [['Host', `127.0.0.1:${port}`]],
  });
  assert.equal(badUrl.status, 400);
});

test('ability.mjs: compileCheckAbility 长度硬上限与语法错误恢复后不污染共享上下文', () => {
  assert.throws(() => compileCheckAbility(''), /不能为空/);
  assert.throws(() => compileCheckAbility('/*'.padEnd(24001, 'a')), /24000/);
  assert.throws(() => compileCheckAbility('function step( { broken'));

  // 上下文恢复后正常编译与执行仍可用
  compileCheckAbility('function step(v,e,m){return {ops:[],memory:m};}');
  const out = evaluate('function step(v,e,m){return {ops:[],memory:{ok:true}};}', {}, { type: 'cast' }, {});
  assert.deepEqual(out, { ops: [], memory: { ok: true } });
});

test('deploy/Caddyfile 防点击劫持头、workshop-ui 安全 DOM、package.json 元数据与跨平台 Chrome 解析', () => {
  const caddy = readFileSync(join(ROOT, 'deploy/Caddyfile'), 'utf8');
  assert.match(caddy, /X-Frame-Options\s+"SAMEORIGIN"/);
  assert.match(caddy, /Content-Security-Policy\s+"frame-ancestors 'self'"/);

  const ui = readFileSync(join(ROOT, 'public/workshop-ui.mjs'), 'utf8');
  assert.equal(ui.includes('hallGrid.innerHTML = `<p class="hall-empty">秘典加载失败'), false);
  assert.match(ui, /msg\.textContent = `秘典加载失败：\$\{hallError\}`/);

  const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
  assert.match(pkg.version, /^\d+\.\d+\.\d+$/);
  assert.equal(pkg.engines?.node, '>=24.0.0');

  assert.equal(resolveChromePath({ env: { CHROME_PATH: '/custom/chrome' }, platform: 'linux', exists: () => false }), '/custom/chrome');
  assert.equal(resolveChromePath({ env: {}, platform: 'darwin', exists: p => p.includes('/Applications/Google Chrome.app') }), '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome');
  assert.equal(resolveChromePath({ env: {}, platform: 'linux', exists: p => p === '/usr/bin/chromium' }), '/usr/bin/chromium');
  assert.equal(resolveChromePath({ env: {}, platform: 'win32', exists: p => p.includes('Microsoft\\Edge') }), 'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe');
  assert.equal(resolveChromePath({ env: {}, platform: 'linux', exists: () => false }), undefined);
});
