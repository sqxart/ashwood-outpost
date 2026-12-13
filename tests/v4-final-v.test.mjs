import test from 'node:test';
import assert from 'node:assert/strict';
import { get } from 'node:http';
import { lstatSync, mkdtempSync, mkdirSync, writeFileSync, rmdirSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { GENERATOR_VERSION_V2, GENERATOR_VERSION_V3, GENERATOR_VERSION_V4 } from '../src/generator.mjs';
import { EVOLUTION_SYSTEM_ID, nextWorldRandom, registerEvolutionSystem } from '../src/evolution.mjs';
import { listSimSystems, registerSimSystem, unregisterSimSystem } from '../src/sim-hooks.mjs';
import { startTestServer, stopTestChild } from './verify-process.mjs';

/** 让各版本在同一空地上的首个候选点一致，以便直接比较放置结果。 */
function tryNest(system, version, worldKind, x, y) {
  // 该种子让 (6, 33.2) 的采样起点紧邻出生点，后续候选也都落在 24m 内。
  const rng = 5677;
  const probe = { ext: { rng } };
  const angle = nextWorldRandom(probe) * Math.PI * 2;
  const radius = 9 + nextWorldRandom(probe) * 9;
  const world = {
    player: { x: x - Math.cos(angle) * radius, y: y - Math.sin(angle) * radius, z: 0 },
    space: { structures: [], terrainOptions: { version, worldKind } },
    ext: { rng }, props: [], enemies: [], time: 0, nextId: 1,
  };
  system.onEnter(world, { overlays: [{ system: EVOLUTION_SYSTEM_ID, spawnSporeNest: true }] });
  return world.enemies.find(enemy => enemy.id.startsWith('evolution-nest-'));
}

test('仅 V4 持久世界拒绝南院 24m 内及边界上的孢巢', t => {
  const previous = listSimSystems().find(system => system.id === EVOLUTION_SYSTEM_ID);
  const system = registerEvolutionSystem({ manager: { onEnter() {} } });
  t.after(() => {
    unregisterSimSystem(EVOLUTION_SYSTEM_ID);
    if (previous) registerSimSystem(previous);
  });

  assert.equal(tryNest(system, GENERATOR_VERSION_V4, 'persistent', 6, 33.2), undefined);
  const boundary = tryNest(system, GENERATOR_VERSION_V4, 'persistent', 16, 53);
  assert.ok(!boundary || Math.hypot(boundary.x - 16, boundary.y - 29) > 24);
  const outside = tryNest(system, GENERATOR_VERSION_V4, 'persistent', 16, 53.1);
  assert.ok(Math.hypot(outside.x - 16, outside.y - 53.1) < 1e-9);

  for (const [version, kind] of [
    [GENERATOR_VERSION_V2, 'persistent'], [GENERATOR_VERSION_V3, 'persistent'],
    [GENERATOR_VERSION_V4, 'trial'], [GENERATOR_VERSION_V4, 'raid'],
  ]) {
    const nest = tryNest(system, version, kind, 6, 33.2);
    assert.ok(Math.hypot(nest.x - 6, nest.y - 33.2) < 1e-9, version + ' / ' + kind);
  }

  const legacy = tryNest(system, GENERATOR_VERSION_V3, 'persistent', 16, 36);
  assert.ok(!legacy || Math.hypot(legacy.x - 16, legacy.y - 29) > 9);
  const v2 = tryNest(system, GENERATOR_VERSION_V2, 'persistent', 16, 36);
  assert.ok(Math.hypot(v2.x - 16, v2.y - 36) < 1e-9);

  // V4 持久世界首次未落巢时，重启再次 onEnter 不应重复消耗随机种子
  const reloadWorld = {
    player: { x: 16, y: 29, z: 0 },
    space: { structures: [], terrainOptions: { version: GENERATOR_VERSION_V4, worldKind: 'persistent' } },
    ext: { rng: 5677 }, props: [], enemies: [], time: 0, nextId: 1,
  };
  const overlayCtx = { overlays: [{ system: EVOLUTION_SYSTEM_ID, spawnSporeNest: true }] };
  system.onEnter(reloadWorld, overlayCtx);
  const rngAfterFirstEnter = reloadWorld.ext.rng;
  assert.equal(reloadWorld.ext.sporeNestSettled, true);
  system.onEnter(reloadWorld, overlayCtx);
  assert.equal(reloadWorld.ext.rng, rngAfterFirstEnter);
});

/** 保留原始请求路径，避免 fetch 在客户端先折叠点路径。 */
function requestPath(base, path) {
  return new Promise((done, reject) => {
    const url = new URL(base);
    const request = get({ hostname: url.hostname, port: url.port, path, timeout: 3000 }, response => {
      const chunks = [];
      response.on('data', chunk => chunks.push(chunk));
      response.on('error', reject);
      response.on('end', () => done({
        status: response.statusCode, headers: response.headers, body: Buffer.concat(chunks).toString('utf8'),
      }));
    });
    request.on('timeout', () => request.destroy(new Error('等待验收路由响应超时')));
    request.on('error', reject);
  });
}

test('验收路由默认关闭，开启后只读提供文件并拒绝穿越和目录链接', async t => {
  const data = mkdtempSync(join(tmpdir(), 'ashwood-final-v-'));
  const evidence = fileURLToPath(new URL('../evidence', import.meta.url));
  const acceptance = join(evidence, 'v4-showcase');
  const created = [];
  let fixture, isolated, server;
  t.after(async () => {
    try {
      await stopTestChild(server?.child);
    } finally {
      if (fixture) rmSync(fixture, { recursive: true, force: true });
      if (isolated) rmSync(isolated, { recursive: true, force: true });
      for (const directory of created.reverse()) {
        try { rmdirSync(directory); } catch (error) {
          if (error.code !== 'ENOTEMPTY' && error.code !== 'EEXIST') throw error;
        }
      }
      rmSync(data, { recursive: true, force: true });
    }
  });

  server = await startTestServer(data, { ASHWOOD_ENABLE_ACCEPTANCE: '' });
  assert.equal((await requestPath(server.base, '/acceptance/')).status, 404);
  await stopTestChild(server.child);
  server = await startTestServer(data, { ASHWOOD_ENABLE_ACCEPTANCE: '1' });

  for (const path of ['/acceptance/../package.json', '/acceptance/%2e%2e/server.mjs',
    '/acceptance/%2E%2e%2fserver.mjs', '/acceptance/%5cserver.mjs', '/acceptance/%00index.html',
    '/acceptance/%2Findex.html', '/acceptance/%2e/index.html', '/acceptance/%']) {
    const response = await requestPath(server.base, path);
    assert.equal(response.status, 403, path);
    assert.deepEqual(JSON.parse(response.body), { error: '路径不在验收目录中' });
  }

  // 只创建独占测试子目录，保留已有的录像、截图及验收首页。
  for (const directory of [evidence, acceptance]) {
    try { mkdirSync(directory); created.push(directory); } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      assert.equal(lstatSync(directory).isDirectory(), true, directory);
    }
  }
  fixture = mkdtempSync(join(acceptance, 'test-final-v-'));
  isolated = mkdtempSync(join(data, 'outside-'));
  const prefix = '/acceptance/' + basename(fixture);
  const types = {
    'index.html': 'text/html; charset=utf-8',
    'frame.png': 'image/png',
    'clip.webm': 'video/webm',
    'manifest.json': 'application/json; charset=utf-8',
    'style.css': 'text/css; charset=utf-8',
    'script.js': 'text/javascript; charset=utf-8',
    'module.mjs': 'text/javascript; charset=utf-8',
  };
  for (const [file, type] of Object.entries(types)) {
    writeFileSync(join(fixture, file), file, { flag: 'wx' });
    const response = await requestPath(server.base, prefix + '/' + file);
    assert.equal(response.status, 200);
    assert.equal(response.headers['content-type'], type);
    assert.equal(response.headers['cache-control'], 'no-cache');
    assert.equal(response.body, file);
  }
  assert.equal((await requestPath(server.base, prefix)).status, 403);
  assert.equal((await requestPath(server.base, prefix + '/missing')).status, 404);
  assert.equal((await fetch(server.base + prefix + '/index.html', { method: 'POST' })).status, 404);

  writeFileSync(join(isolated, 'outside.html'), 'outside');
  const linked = join(fixture, 'link');
  symlinkSync(isolated, linked, process.platform === 'win32' ? 'junction' : 'dir');
  try {
    assert.equal((await requestPath(server.base, prefix + '/link/outside.html')).status, 403);
  } finally {
    rmSync(linked);
  }
});
