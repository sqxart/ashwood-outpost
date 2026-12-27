import assert from 'node:assert/strict';
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { resolveChromePath } from './lib/chrome-path.mjs';
import { stopTestChild } from '../tests/verify-process.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const distDir = join(ROOT, 'dist-toy');
const directory = mkdtempSync(join(tmpdir(), 'ashwood-wave-b-'));
const evidence = join(ROOT, 'evidence', 'wave-b');
const delay = ms => new Promise(r => setTimeout(r, ms));

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.wasm': 'application/wasm',
  '.glb': 'model/gltf-binary',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ttf': 'font/ttf',
  '.woff2': 'font/woff2',
  '.ogg': 'audio/ogg',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.txt': 'text/plain; charset=utf-8',
};

async function devToolsEndpoint(chrome, profile, log) {
  const deadline = Date.now() + 10000;
  while (Date.now() < deadline) {
    if (chrome.exitCode !== null || chrome.signalCode !== null) {
      throw new Error(`测试 Chrome 提前退出（${chrome.exitCode ?? chrome.signalCode}）\n${readFileSync(log, 'utf8')}`);
    }
    try {
      const lines = readFileSync(join(profile, 'DevToolsActivePort'), 'utf8').trim().split(/\r?\n/);
      if (/^\d+$/.test(lines[0]) && /^\/devtools\/browser\/[\w-]+$/.test(lines[1])) {
        return 'ws://127.0.0.1:' + lines[0] + lines[1];
      }
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    await delay(25);
  }
  throw new Error('等待测试 Chrome 写入 DevToolsActivePort 超时');
}

function startStaticToyServer() {
  const server = createServer((req, res) => {
    const cleanUrl = (req.url || '/').split('?')[0];
    if (cleanUrl === '/api/state' || cleanUrl.startsWith('/api/')) {
      res.writeHead(404).end();
      return;
    }
    const rel = cleanUrl === '/' ? 'index.html' : cleanUrl.replace(/^\/+/, '');
    const file = resolve(distDir, rel);
    if (!file.startsWith(resolve(distDir)) || !existsSync(file) || !statSync(file).isFile()) {
      res.writeHead(404).end('Not found');
      return;
    }
    res.writeHead(200, { 'Content-Type': MIME[extname(file).toLowerCase()] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
    res.end(readFileSync(file));
  });
  return new Promise(r => server.listen(0, '127.0.0.1', () => r({ server, base: `http://127.0.0.1:${server.address().port}/` })));
}

function installMockToyInitScript() {
  window.__toyState = {
    mode: 'self-heal',
    llmCalls: 0,
    safetyCalls: 0,
    cloudWrites: 0,
    cloudKeys: {},
    maxChunkBytes: 0,
    cardCalls: [],
  };
  const validSpell = JSON.stringify({
    spaceVersion: 2,
    name: '星雷爆裂矢',
    description: '朝前方射出高能雷焰光束并在终点引发震爆。',
    element: 'lightning',
    manaCost: 26,
    cooldown: 5.5,
    duration: 2.0,
    source: "function step(v,e,m){const ops=[];if(e.type==='cast'){ops.push({type:'beam',x2:v.hero.x+v.aim.x*10,y2:v.hero.y+v.aim.y*10,width:0.5,damage:10,element:'lightning'});ops.push({type:'burst',x:v.target.x,y:v.target.y,radius:1.4,damage:7,element:'fire'});ops.push({type:'end'});}return {ops,memory:m};}",
  });
  const badSpell = '{invalid-json-round1';
  window.toy = {
    isSupport: name => ['checkInputSafety', 'llmChat', 'getCloudStorage', 'setCloudStorage', 'saveImageToAlbum', 'sharePicture', 'getContainerState', 'onContainerChange'].includes(name),
    getContainerState: async () => ({ safeArea: { top: 0, right: 0, bottom: 0, left: 0 }, immersive: false, orientation: 'auto' }),
    onContainerChange: () => () => {},
    async checkInputSafety() {
      window.__toyState.safetyCalls++;
      return { passed: true, status: 'passed' };
    },
    async llmChat({ messages, maxTokens }) {
      window.__toyState.llmCalls++;
      if (!Array.isArray(messages) || maxTokens > 2048) throw { code: 'invalid_request' };
      const totalChars = messages.reduce((s, m) => s + String(m.content || '').length, 0);
      if (totalChars > 20000) throw { code: 'invalid_request' };
      if (window.__toyState.mode === 'rate_limited') throw { code: 'rate_limited' };
      if (window.__toyState.mode === 'self-heal') {
        const content = window.__toyState.llmCalls % 2 === 1 ? badSpell : validSpell;
        return { code: 0, data: { content } };
      }
      return { code: 0, data: { content: validSpell } };
    },
    async getCloudStorage(keys) {
      const data = {};
      for (const k of keys) if (Object.hasOwn(window.__toyState.cloudKeys, k)) data[k] = window.__toyState.cloudKeys[k];
      return { code: 0, data };
    },
    async setCloudStorage(items) {
      window.__toyState.cloudWrites++;
      const enc = new TextEncoder();
      for (const [k, v] of Object.entries(items)) {
        const len = enc.encode(String(v)).byteLength;
        window.__toyState.maxChunkBytes = Math.max(window.__toyState.maxChunkBytes, len);
        if (len > 1024) return { code: 400, message: `chunk ${k} exceeds 1024B (${len})` };
        window.__toyState.cloudKeys[k] = v;
      }
      return { code: 0 };
    },
    async saveImageToAlbum(p) { window.__toyState.cardCalls.push(['save', Boolean(p?.image)]); },
    async sharePicture(p) { window.__toyState.cardCalls.push(['share', p?.title || '']); },
  };
}

let server, base, browser, chrome;
try {
  mkdirSync(evidence, { recursive: true });
  ({ server, base } = await startStaticToyServer());
  // 屏蔽外部 toy-sdk.js 请求避免无外网报错
  const profile = join(directory, 'chrome');
  const log = join(directory, 'chrome.log');
  const fd = openSync(log, 'w');
  try {
    chrome = spawn(
      resolveChromePath(),
      ['--headless=new', '--no-first-run', '--no-default-browser-check', '--use-gl=angle', '--use-angle=swiftshader', '--enable-webgl', '--remote-debugging-port=0', '--user-data-dir=' + profile],
      { windowsHide: true, stdio: ['ignore', fd, fd] }
    );
  } finally {
    closeSync(fd);
  }
  await once(chrome, 'spawn');
  browser = await chromium.connectOverCDP(await devToolsEndpoint(chrome, profile, log), { artifactsDir: directory });

  // ================= PC 1920x1080 Toy 全闭环验收 =================
  const pcCtx = await browser.newContext({ viewport: { width: 1920, height: 1080 } });
  await pcCtx.route('https://s1.hdslb.com/**', route => route.fulfill({ status: 200, contentType: 'text/javascript', body: '/* mock sdk */' }));
  await pcCtx.addInitScript(installMockToyInitScript);
  const pcPage = await pcCtx.newPage();
  const pcErrors = [];
  pcPage.on('pageerror', e => pcErrors.push(`pageerror: ${e.message}`));
  pcPage.on('console', msg => { if (msg.type() === 'error') pcErrors.push(`console.error: ${msg.text()}`); });

  await pcPage.goto(base, { waitUntil: 'domcontentloaded' });
  await pcPage.locator('#campPanel').waitFor({ state: 'visible', timeout: 25000 });
  await pcPage.locator('#bootSplash').waitFor({ state: 'hidden', timeout: 15000 }).catch(() => {});
  const pcEnter = pcPage.locator('#bootEnterBtn');
  if (await pcEnter.isVisible().catch(() => false)) await pcEnter.click();

  // 确认 Toy 模式下隐藏元素依然隐藏，且自由造法工坊已开放
  await pcPage.locator('#hubWorkshopBtn').click();
  await pcPage.locator('#researchRequest').waitFor({ state: 'visible', timeout: 10000 });
  await pcPage.locator('#offlineForgeBtn').waitFor({ state: 'visible', timeout: 10000 });
  await pcPage.locator('#runeBuilderPanel').waitFor({ state: 'visible', timeout: 10000 });
  const hiddenCheck = await pcPage.evaluate(() => ({
    reviewLink: Boolean(document.getElementById('reviewLink')),
    byokHidden: !document.getElementById('byokPanel') || document.getElementById('byokPanel').hidden,
    sessionHidden: !document.getElementById('sessionPanel') || getComputedStyle(document.getElementById('sessionPanel')).display === 'none',
    modelStatsHidden: !document.getElementById('modelStats') || getComputedStyle(document.getElementById('modelStats')).display === 'none',
    externalBridgeAbsent: !document.getElementById('externalAiBridgePanel'),
  }));
  assert.deepEqual(hiddenCheck, { reviewLink: false, byokHidden: true, sessionHidden: true, modelStatsHidden: true, externalBridgeAbsent: true }, JSON.stringify(hiddenCheck));

  // 1) AI 自由造法：Round 1 空操作失败 -> 自动 Round 2 修复成功入库
  await pcPage.locator('#researchRequest').fill('朝前方射出高能雷焰光束并引发爆裂');
  await pcPage.locator('#researchStart').click();
  await pcPage.locator('#forgeResultBar').waitFor({ state: 'visible', timeout: 20000 });
  await pcPage.locator('#forgeResultBar').filter({ hasText: '星雷爆裂矢' }).waitFor({ timeout: 5000 });
  const afterAi = await pcPage.evaluate(() => ({ llmCalls: window.__toyState.llmCalls, safetyCalls: window.__toyState.safetyCalls }));
  assert.equal(afterAi.llmCalls, 2, '应触发 1 次失败自修共 2 轮 llmChat');
  assert.equal(afterAi.safetyCalls, 1, '应执行 1 次 checkInputSafety');
  await pcPage.screenshot({ path: join(evidence, 'pc-toy-ai-forge-1920.png') });

  // 2) 限流触发 -> 中文提示 + 一键切入 0 Token 造法
  await pcPage.evaluate(() => { window.__toyState.mode = 'rate_limited'; });
  await pcPage.locator('#researchRequest').fill('三道追踪冰雷剑气，命中引爆并加护盾');
  await pcPage.locator('#researchStart').click();
  await pcPage.locator('#forgeFallbackBar').waitFor({ state: 'visible', timeout: 10000 });
  await pcPage.locator('#switchOfflineForgeBtn').click();
  await pcPage.locator('#forgeResultBar').filter({ hasText: /已生成「(?!星雷爆裂矢)/ }).waitFor({ timeout: 15000 });

  // 3) 多选标签拼接面板成术
  if (!await pcPage.locator('#runeBuilderPanel').evaluate(el => Boolean(el.open))) {
    await pcPage.locator('#runeBuilderPanel summary').click();
  }
  await pcPage.locator('[data-rune-slot="carrier"][data-rune-id="vortex"]').click();
  await pcPage.locator('[data-rune-slot="element"][data-rune-id="space"]').click();
  await pcPage.locator('[data-rune-slot="trigger"][data-rune-id="pull"]').click();
  await pcPage.locator('#runeBuildBtn').click();
  await pcPage.locator('#forgeResultBar').waitFor({ state: 'visible', timeout: 15000 });
  const runeResultText = (await pcPage.locator('#forgeResultBar').textContent()) || '';
  assert.ok(runeResultText.trim().length >= 2, `多选标签成术应展示结果条: ${runeResultText}`);
  await pcPage.screenshot({ path: join(evidence, 'pc-toy-rune-builder-1920.png') });

  // 4) 验证云存档分片写入 <= 1024B
  const campSave = pcPage.locator('#v4CampSaveBtn');
  if (await campSave.isVisible().catch(() => false)) await campSave.click();
  else await pcPage.locator('#saveButton').click();
  await delay(600);
  const cloudCheck = await pcPage.evaluate(() => ({
    writes: window.__toyState.cloudWrites,
    maxChunkBytes: window.__toyState.maxChunkBytes,
    hasMeta: Object.hasOwn(window.__toyState.cloudKeys, 'ashwood_save_v1_meta'),
    keyCount: Object.keys(window.__toyState.cloudKeys).length,
    snapshotKeys: Object.assign({}, window.__toyState.cloudKeys),
  }));
  assert.ok(cloudCheck.writes >= 1, '点击立即保存应触发云存档分片写入');
  assert.ok(cloudCheck.maxChunkBytes > 0 && cloudCheck.maxChunkBytes <= 1024, `单分片不得超过 1024B: ${cloudCheck.maxChunkBytes}`);
  assert.ok(cloudCheck.hasMeta && cloudCheck.keyCount <= 64, JSON.stringify({ ...cloudCheck, snapshotKeys: undefined }));

  // 4.5) 在全新无 IndexedDB 的页面上下文中验证分片云存档恢复并找回「星雷爆裂矢」
  const restoreCtx = await browser.newContext({ viewport: { width: 1280, height: 720 } });
  await restoreCtx.route('https://s1.hdslb.com/**', route => route.fulfill({ status: 200, contentType: 'text/javascript', body: '/* mock sdk */' }));
  await restoreCtx.addInitScript(installMockToyInitScript);
  await restoreCtx.addInitScript(savedKeys => {
    window.__toyState.cloudKeys = savedKeys;
  }, cloudCheck.snapshotKeys);
  const restorePage = await restoreCtx.newPage();
  const restoreErrors = [];
  restorePage.on('pageerror', e => restoreErrors.push(`pageerror: ${e.message}`));
  restorePage.on('console', msg => { if (msg.type() === 'error') restoreErrors.push(`console.error: ${msg.text()}`); });
  await restorePage.goto(base, { waitUntil: 'domcontentloaded' });
  await restorePage.locator('#campPanel').waitFor({ state: 'visible', timeout: 25000 });
  await restorePage.locator('#bootSplash').waitFor({ state: 'hidden', timeout: 15000 }).catch(() => {});
  if (await restorePage.locator('#bootEnterBtn').isVisible().catch(() => false)) await restorePage.locator('#bootEnterBtn').click();
  await restorePage.locator('#hubLibraryBtn').click();
  await restorePage.locator('#magicList').filter({ hasText: '星雷爆裂矢' }).waitFor({ timeout: 15000 });
  assert.deepEqual(restoreErrors, [], `分片云存档恢复页出现报错: ${restoreErrors.join('\n')}`);
  await restoreCtx.close();

  // 5) 殿堂按钮对齐打磨核验（PC）
  await pcPage.locator('#workshopHallTab').click();
  await pcPage.locator('#hallCountBadge').filter({ hasText: '共 170 / 170 项' }).waitFor({ timeout: 10000 });
  await delay(250);
  const cardAlignment = await pcPage.evaluate(() => {
    const cards = [...document.querySelectorAll('#hallSpellGrid .hall-card')].slice(0, 6);
    const wrapped = [];
    for (const c of cards) {
      for (const b of c.querySelectorAll('.hall-btn')) {
        if (b.getBoundingClientRect().height > 44) wrapped.push(`${b.textContent}:${b.getBoundingClientRect().height}`);
      }
    }
    const rows = new Map();
    for (const c of cards) {
      const r = c.getBoundingClientRect();
      const rowKey = Math.round(r.top);
      const list = rows.get(rowKey) || [];
      list.push(Math.round(r.bottom));
      rows.set(rowKey, list);
    }
    const rowMisaligned = [];
    for (const [top, bottoms] of rows) {
      const diff = Math.max(...bottoms) - Math.min(...bottoms);
      if (diff > 2) rowMisaligned.push({ top, bottoms, diff });
    }
    return { count: cards.length, wrapped, rowMisaligned, cardRects: cards.map(c => Math.round(c.getBoundingClientRect().height)) };
  });
  assert.deepEqual(cardAlignment.wrapped, [], `殿堂按钮发生换行增高: ${cardAlignment.wrapped.join(', ')}`);
  assert.deepEqual(cardAlignment.rowMisaligned, [], `同行殿堂卡片底边不齐: ${JSON.stringify(cardAlignment.rowMisaligned)}`);
  await pcPage.screenshot({ path: join(evidence, 'pc-toy-hall-1920.png') });

  // 6) 靶场试玩闭环
  await pcPage.locator('#hallSpellGrid .hall-card').first().locator('[data-hall-try]').click();
  await pcPage.locator('#worldHud').waitFor({ state: 'visible', timeout: 15000 });
  await delay(400);
  await pcPage.screenshot({ path: join(evidence, 'pc-toy-range-1920.png') });

  assert.deepEqual(pcErrors, [], `PC Toy 端出现报错: ${pcErrors.join('\n')}`);
  await pcCtx.close();

  // ================= 手机竖屏 390x844 Toy 验收 =================
  const mCtx = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
  await mCtx.route('https://s1.hdslb.com/**', route => route.fulfill({ status: 200, contentType: 'text/javascript', body: '/* mock sdk */' }));
  await mCtx.addInitScript(installMockToyInitScript);
  const mPage = await mCtx.newPage();
  const mErrors = [];
  mPage.on('pageerror', e => mErrors.push(`pageerror: ${e.message}`));
  mPage.on('console', msg => { if (msg.type() === 'error') mErrors.push(`console.error: ${msg.text()}`); });

  await mPage.goto(base, { waitUntil: 'domcontentloaded' });
  await mPage.locator('#campPanel').waitFor({ state: 'visible', timeout: 25000 });
  await mPage.locator('#bootSplash').waitFor({ state: 'hidden', timeout: 15000 }).catch(() => {});
  const mEnter = mPage.locator('#bootEnterBtn');
  if (await mEnter.isVisible().catch(() => false)) await mEnter.click();

  await mPage.locator('#hubWorkshopBtn').click();
  await mPage.locator('#runeBuilderPanel').waitFor({ state: 'visible', timeout: 10000 });
  assert.equal(await mPage.evaluate(() => document.documentElement.scrollWidth > window.innerWidth), false, '手机 Toy 工坊横向溢出');
  await mPage.screenshot({ path: join(evidence, 'mobile-toy-forge-390.png') });

  // 打开手机端技能卡弹窗，核验右上角 × 按钮完全避开黑色预览卡片右上边框
  await mPage.locator('#workshopHallTab').click();
  await mPage.locator('#hallCountBadge').filter({ hasText: '共 170 / 170 项' }).waitFor({ timeout: 10000 });
  await mPage.locator('#hallSpellGrid .hall-card').first().locator('[data-hall-share]').click();
  await mPage.locator('#spellShareCardDialog').waitFor({ state: 'visible', timeout: 10000 });
  await delay(250);
  const closeClearance = await mPage.evaluate(() => {
    const closeBtn = document.querySelector('#spellShareCardDialog .spell-share-head .close').getBoundingClientRect();
    const canvas = document.getElementById('spellShareCanvas').getBoundingClientRect();
    return { closeBottom: Math.round(closeBtn.bottom), canvasTop: Math.round(canvas.top), gap: Math.round(canvas.top - closeBtn.bottom) };
  });
  assert.ok(closeClearance.gap >= 4, `390px 技能卡 × 按钮与预览卡边框间距不足: ${JSON.stringify(closeClearance)}`);
  await mPage.screenshot({ path: join(evidence, 'mobile-share-card-390.png') });

  assert.deepEqual(mErrors, [], `手机 Toy 端出现报错: ${mErrors.join('\n')}`);
  await mCtx.close();

  console.log(JSON.stringify({
    ok: true,
    evidenceDir: evidence,
    afterAi,
    cloudCheck: { writes: cloudCheck.writes, maxChunkBytes: cloudCheck.maxChunkBytes, hasMeta: cloudCheck.hasMeta, keyCount: cloudCheck.keyCount, restoredInCleanContext: true },
    cardAlignment,
    closeClearance,
    screenshots: [
      'pc-toy-ai-forge-1920.png',
      'pc-toy-rune-builder-1920.png',
      'pc-toy-hall-1920.png',
      'pc-toy-range-1920.png',
      'mobile-toy-forge-390.png',
      'mobile-share-card-390.png',
    ],
  }, null, 2));
} finally {
  await browser?.close().catch(() => {});
  if (chrome) await stopTestChild(chrome).catch(() => {});
  await new Promise(r => server ? server.close(r) : r());
  rmSync(directory, { recursive: true, force: true });
}
