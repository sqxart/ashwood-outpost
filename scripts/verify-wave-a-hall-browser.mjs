import assert from 'node:assert/strict';
import { closeSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { resolveChromePath } from './lib/chrome-path.mjs';
import { startTestServer, stopTestChild } from '../tests/verify-process.mjs';
import { WorldStore } from '../src/store.mjs';
import { StreamingWorld } from '../src/world.mjs';
import { encodeSpellShareCode } from '../src/spell-share.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const directory = mkdtempSync(join(tmpdir(), 'ashwood-wave-a-'));
const evidence = join(ROOT, 'evidence', 'wave-a');
const delay = ms => new Promise(r => setTimeout(r, ms));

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

async function dismissTierPopups(page) {
  for (let i = 0; i < 4; i++) {
    const btn = page.locator('#tierUpgradeOverlay button:visible, .tier-upgrade-card button:visible').first();
    if (!(await btn.isVisible().catch(() => false))) break;
    await btn.click().catch(() => {});
    await delay(120);
  }
}

async function checkNoButtonOverlap(page, selector) {
  const overlaps = await page.evaluate(sel => {
    const els = [...document.querySelectorAll(sel)].filter(el => {
      const s = getComputedStyle(el);
      const r = el.getBoundingClientRect();
      return s.display !== 'none' && s.visibility !== 'hidden' && r.width > 0 && r.height > 0;
    });
    const hits = [];
    for (let i = 0; i < els.length; i++) {
      const a = els[i].getBoundingClientRect();
      for (let j = i + 1; j < els.length; j++) {
        const b = els[j].getBoundingClientRect();
        const ox = Math.min(a.right, b.right) - Math.max(a.left, b.left);
        const oy = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
        if (ox > 2 && oy > 2) hits.push(`${els[i].textContent.trim()} <-> ${els[j].textContent.trim()} (${ox.toFixed(0)}x${oy.toFixed(0)})`);
      }
    }
    return hits;
  }, selector);
  assert.deepEqual(overlaps, [], `按钮发生重叠碰撞 (${selector}): ${overlaps.join('; ')}`);
}

let server, browser, chrome;
try {
  mkdirSync(evidence, { recursive: true });
  const store = new WorldStore(join(directory, 'worlds.sqlite'));
  let initialQId = '';
  try {
    const game = new StreamingWorld(store, { startTier: 2 });
    initialQId = game.profile.state.equipped.q || '';
  } finally {
    store.close();
  }
  server = await startTestServer(directory);
  const { base } = server;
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

  // ================= PC 1920x1080 端到端验收 =================
  const pcPage = await browser.newPage({ viewport: { width: 1920, height: 1080 } });
  const pcErrors = [];
  pcPage.on('pageerror', e => pcErrors.push(`pageerror: ${e.message}`));
  pcPage.on('console', msg => { if (msg.type() === 'error') pcErrors.push(`console.error: ${msg.text()}`); });

  await pcPage.goto(base, { waitUntil: 'domcontentloaded' });
  await pcPage.locator('#campPanel').waitFor({ state: 'visible' });
  await pcPage.locator('#hubWorkshopBtn').click();
  await pcPage.locator('#workshopHallTab').click();
  await pcPage.locator('#hallCountBadge').filter({ hasText: '共 106 / 106 项' }).waitFor({ timeout: 10000 });

  // 确认零横向溢出与卡片按钮零碰撞
  assert.equal(await pcPage.evaluate(() => document.documentElement.scrollWidth > window.innerWidth), false, 'PC 殿堂页横向溢出');
  await checkNoButtonOverlap(pcPage, '#hallSpellGrid .hall-card:first-child button');

  // 多维筛选
  await pcPage.locator('#hallElementFilter').selectOption('ice');
  const iceCount = await pcPage.locator('#hallSpellGrid .hall-card').count();
  assert.ok(iceCount >= 13, `冰系筛选条数过少: ${iceCount}`);
  await pcPage.locator('#hallTierFilter').selectOption('5');
  assert.ok((await pcPage.locator('#hallSpellGrid .hall-card').count()) >= 1);
  await pcPage.locator('#hallTierFilter').selectOption('');
  await pcPage.locator('#hallElementFilter').selectOption('');
  await pcPage.locator('#hallTagFilter').selectOption('图腾');
  assert.ok((await pcPage.locator('#hallSpellGrid .hall-card').count()) >= 10);
  await pcPage.locator('#hallTagFilter').selectOption('');
  await pcPage.locator('#hallCreatorFilter').selectOption('早期试玩精选');
  assert.equal(await pcPage.locator('#hallSpellGrid .hall-card').count(), 9);
  await pcPage.locator('#hallCreatorFilter').selectOption('');
  await pcPage.locator('#hallSearchInput').fill('黑洞吞星域');
  assert.equal(await pcPage.locator('#hallSpellGrid .hall-card').count(), 1);
  await pcPage.locator('#hallSearchInput').fill('');
  await pcPage.locator('#hallCountBadge').filter({ hasText: '共 106 / 106 项' }).waitFor();

  // 偏好设置持久化
  await pcPage.locator('#hallPrefsPanel summary').click();
  await pcPage.locator('#plazaDefaultPolicy').selectOption('auto_public');
  await pcPage.locator('#plazaDefaultAnonymous').check();
  const prefs = await pcPage.evaluate(() => JSON.parse(localStorage.getItem('ashwood.plaza.prefs.v1') || '{}'));
  assert.equal(prefs.defaultSharePolicy, 'auto_public');
  assert.equal(prefs.defaultAnonymous, true);
  await pcPage.locator('#hallPrefsPanel summary').click();
  await dismissTierPopups(pcPage);

  await pcPage.screenshot({ path: join(evidence, 'pc-hall-1920.png') });

  // 免覆盖靶场试玩（未收藏法术「黑洞吞星域」）
  const beforeQText = await pcPage.locator('#workshopSlotBar [data-slot="q"] span').textContent();
  await pcPage.locator('#hallSearchInput').fill('黑洞吞星域');
  await pcPage.locator('#hallSpellGrid .hall-card').first().locator('[data-hall-try]').click();
  await pcPage.locator('#worldHud').waitFor({ state: 'visible', timeout: 10000 });
  await delay(500);
  await dismissTierPopups(pcPage);
  await pcPage.screenshot({ path: join(evidence, 'pc-range-trial.png') });
  // 退出靶场回据点
  const exitBtn = pcPage.locator('#v45RangeBanner button, [data-exit-range]');
  if (await exitBtn.count()) await exitBtn.first().click();
  else await pcPage.evaluate(() => fetch('/api/trial-range', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'exit' }) }));
  await pcPage.locator('#campPanel').waitFor({ state: 'visible', timeout: 10000 });
  await pcPage.locator('#hubWorkshopBtn').click();
  await pcPage.locator('#workshopHallTab').click();
  const afterQText = await pcPage.locator('#workshopSlotBar [data-slot="q"] span').textContent();
  assert.equal(afterQText, beforeQText, `靶场试玩不得覆盖原 Q 槽（前: ${beforeQText}, 后: ${afterQText}）`);

  // 收藏入库
  await pcPage.locator('#hallSearchInput').fill('黑洞吞星域');
  const collectBtn = pcPage.locator('#hallSpellGrid .hall-card').first().locator('[data-hall-collect]');
  await collectBtn.click();
  await pcPage.locator('#hallSpellGrid .hall-card').first().locator('[data-hall-collect].is-owned').waitFor({ timeout: 8000 });

  // 打开分享技能卡并测试 Mock window.toy 相册/分享回调
  await pcPage.evaluate(() => {
    window.__toyCardCalls = [];
    window.toy = {
      isSupport: name => name === 'saveImageToAlbum' || name === 'sharePicture',
      async saveImageToAlbum(p) { window.__toyCardCalls.push(['saveImageToAlbum', Boolean(p?.image?.startsWith('data:image/png'))]); },
      async sharePicture(p) { window.__toyCardCalls.push(['sharePicture', p?.title || '']); },
    };
  });
  await pcPage.locator('#hallSpellGrid .hall-card').first().locator('[data-hall-share]').click();
  await pcPage.locator('#spellShareCardDialog').waitFor({ state: 'visible' });
  const cardCode = await pcPage.locator('#spellShareCodeOutput').inputValue();
  assert.ok(cardCode.startsWith('AW1:'), '技能卡弹窗应输出 AW1 短码');
  const nonEmptyPixels = await pcPage.evaluate(() => {
    const c = document.getElementById('spellShareCanvas');
    const data = c.getContext('2d').getImageData(0, 0, c.width, c.height).data;
    let sum = 0;
    for (let i = 0; i < data.length; i += 400) sum += data[i] + data[i + 1] + data[i + 2];
    return sum;
  });
  assert.ok(nonEmptyPixels > 1000, '技能卡 Canvas 应有有效绘制像素');
  await pcPage.screenshot({ path: join(evidence, 'pc-share-card-1920.png') });
  await pcPage.locator('#spellShareCardDialog [data-card-action="save"]').click();
  await delay(150);
  await pcPage.locator('#spellShareCardDialog .close').click();

  // AW1 导入闭环（合法 + 篡改 + 运行时抛错）
  await pcPage.locator('#workshopLibraryTab').click();
  await pcPage.locator('#shareCodeInput').fill(cardCode);
  await pcPage.locator('[data-share-import]').click();
  await pcPage.locator('#shareCodeStatus').filter({ hasText: /已导入|已处理|校验通过/ }).waitFor({ timeout: 6000 });

  const tampered = cardCode.slice(0, -1) + (cardCode.endsWith('0') ? '1' : '0');
  await pcPage.locator('#shareCodeInput').fill(tampered);
  await pcPage.locator('[data-share-import]').click();
  await pcPage.locator('#shareCodeStatus').filter({ hasText: /校验失败|失败/ }).waitFor({ timeout: 6000 });

  const badRuntimeCode = encodeSpellShareCode({
    name: '坏光束验收',
    description: '光束长度超限验证沙箱拒收。',
    element: 'lightning',
    tier: 1,
    manaCost: 20,
    cooldown: 5,
    duration: 1.5,
    spaceVersion: 2,
    source: "function step(v,e,m){return {ops:e.type==='cast'?[{type:'beam',x2:v.hero.x+99,y2:v.hero.y,width:0.4,damage:10,element:'lightning'}]:[],memory:m};}",
  });
  await pcPage.locator('#shareCodeInput').fill(badRuntimeCode);
  await pcPage.locator('[data-share-import]').click();
  await pcPage.locator('#shareCodeStatus').filter({ hasText: /失败|沙箱/ }).waitFor({ timeout: 6000 });

  // 验证无运行时错误
  const filteredPcErrors = pcErrors.filter(e => !e.includes('/api/spell-share') && !e.includes('400 (Bad Request)'));
  assert.deepEqual(filteredPcErrors, [], `PC 端出现非预期错误: ${filteredPcErrors.join('\n')}`);
  await pcPage.close();

  // ================= 手机竖屏 390x844 验收 =================
  const mobileCtx = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
  const mPage = await mobileCtx.newPage();
  const mErrors = [];
  mPage.on('pageerror', e => mErrors.push(`pageerror: ${e.message}`));
  mPage.on('console', msg => { if (msg.type() === 'error') mErrors.push(`console.error: ${msg.text()}`); });

  await mPage.goto(base, { waitUntil: 'domcontentloaded' });
  await mPage.locator('#campPanel').waitFor({ state: 'visible' });
  await mPage.locator('#bootSplash').waitFor({ state: 'hidden', timeout: 15000 }).catch(() => {});
  const mobileEnter = mPage.locator('#bootSplash button');
  if (await mobileEnter.isVisible().catch(() => false)) await mobileEnter.click();
  await mPage.locator('#bootSplash').waitFor({ state: 'hidden', timeout: 10000 }).catch(() => {});
  await mPage.locator('#hubWorkshopBtn').click();
  await mPage.locator('#workshopHallTab').click();
  await mPage.locator('#hallCountBadge').filter({ hasText: '共 106 / 106 项' }).waitFor({ timeout: 10000 });
  await dismissTierPopups(mPage);
  await mPage.locator('#workshopHallSection').scrollIntoViewIfNeeded();
  await delay(250);
  assert.equal(await mPage.evaluate(() => document.documentElement.scrollWidth > window.innerWidth), false, '手机竖屏殿堂页横向溢出');
  await checkNoButtonOverlap(mPage, '#hallSpellGrid .hall-card:first-child button');
  await mPage.screenshot({ path: join(evidence, 'mobile-hall-390.png') });

  await mPage.locator('#hallSpellGrid .hall-card').first().locator('[data-hall-share]').click();
  await mPage.locator('#spellShareCardDialog').waitFor({ state: 'visible' });
  await delay(200);
  assert.equal(await mPage.evaluate(() => {
    const d = document.getElementById('spellShareCardDialog').getBoundingClientRect();
    return d.width <= window.innerWidth + 1;
  }), true, '手机端技能卡弹窗越出视口');
  await checkNoButtonOverlap(mPage, '#spellShareCardDialog .spell-share-ops button');
  await mPage.screenshot({ path: join(evidence, 'mobile-share-card-390.png') });

  assert.deepEqual(mErrors, [], `手机端出现报错: ${mErrors.join('\n')}`);
  await mobileCtx.close();

  console.log(JSON.stringify({
    ok: true,
    initialQId,
    evidenceDir: evidence,
    screenshots: ['pc-hall-1920.png', 'pc-range-trial.png', 'pc-share-card-1920.png', 'mobile-hall-390.png', 'mobile-share-card-390.png'],
    pcErrors: pcErrors.length,
    mobileErrors: mErrors.length,
  }, null, 2));
} finally {
  await browser?.close().catch(() => {});
  if (chrome) await stopTestChild(chrome).catch(() => {});
  if (server?.child) await stopTestChild(server.child).catch(() => {});
  rmSync(directory, { recursive: true, force: true });
}
