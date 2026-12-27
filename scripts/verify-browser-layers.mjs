import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startTestServer, stopTestChild } from '../tests/verify-process.mjs';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';
import { resolveChromePath } from './lib/chrome-path.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const evidenceDir = root + 'evidence/';
mkdirSync(evidenceDir, { recursive: true });
const dataDir = mkdtempSync(join(tmpdir(), 'ashwood-browser-verify-'));
const sleep = ms => new Promise(r => setTimeout(r, ms));

let server, browser;

async function moveTo(page, tx, ty, { tol = 0.65, maxMs = 14000, sprint = true } = {}) {
  const start = Date.now();
  if (sprint) await page.keyboard.down('ShiftLeft');
  let held = [];
  const syncKeys = async (next) => {
    for (const k of held) if (!next.includes(k)) await page.keyboard.up(k);
    for (const k of next) if (!held.includes(k)) await page.keyboard.down(k);
    held = next;
  };
  try {
    while (Date.now() - start < maxMs) {
      const w = await page.evaluate(() => window.layersDiagnostics()?.world);
      if (!w) { await sleep(50); continue; }
      const dx = tx - w.x, dy = ty - w.y;
      if (Math.hypot(dx, dy) <= tol) {
        await syncKeys([]);
        return w;
      }
      const next = [];
      if (dx > 0.25) next.push('KeyD');
      else if (dx < -0.25) next.push('KeyA');
      if (dy > 0.25) next.push('KeyS');
      else if (dy < -0.25) next.push('KeyW');
      await syncKeys(next);
      await sleep(70);
    }
    const finalW = await page.evaluate(() => window.layersDiagnostics()?.world);
    throw new Error(`Timeout moving to (${tx}, ${ty}), ended at (${finalW?.x?.toFixed(2)}, ${finalW?.y?.toFixed(2)}, z=${finalW?.z?.toFixed(2)})`);
  } finally {
    await syncKeys([]);
    if (sprint) await page.keyboard.up('ShiftLeft');
  }
}

async function screenOf(page, wx, wy, wz) {
  return page.evaluate(({ wx, wy, wz }) => {
    // 借用页面画布和投影或直接按镜头正交估计：最稳妥是读取 DOM 或在 page 里测点。
    // 由于 scene 未直接挂 window，用二分/探测或从 canvas 中心偏移计算。
    // Wait: 在 app.mjs 中没有把 scene 暴露到 window，我们可以用正交相机已知公式：
    // camera.position = (follow.x, follow.y+29, follow.z+24) lookAt (follow.x, follow.y, follow.z)
    const d = window.layersDiagnostics();
    const w = d.world;
    const c = document.getElementById('worldCanvas');
    const r = c.getBoundingClientRect();
    // 已知 zoom=1 时 height=24, width = Math.min(58, 24 * aspect)
    // 近似返回中心附近偏移，再用 pointermove 验证 layersDiagnostics().target
    return { cx: r.left + r.width / 2, cy: r.top + r.height / 2, w };
  }, { wx, wy, wz });
}

try {
  // 独立脚本进程内重定向临时目录，启动失败时也能回收 Playwright 配置与附件。
  process.env.TEMP=process.env.TMPDIR=dataDir;
  server = await startTestServer(dataDir, { ASHWOOD_START_TIER: '4' });
  const { base } = server;
  browser = await chromium.launch({
    executablePath: resolveChromePath(),
    headless: true,
    args: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-webgl']
  });
  const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });
  const consoleErrors = [];
  page.on('console', msg => { if (msg.type() === 'error') consoleErrors.push(msg.text()); });
  page.on('pageerror', err => consoleErrors.push(err.message));
  page.on('response', res => { if (res.status() >= 400) consoleErrors.push(`HTTP ${res.status()} ${res.url()}`); });

  await page.goto(base + '/?sim=server', { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('[data-world="A"] button', { timeout: 10000 });
  await page.locator('[data-world="A"] button').click();
  await page.locator('#createSubmit').click();
  await page.waitForSelector('#worldHud:not([hidden])');
  await sleep(400);

  // 1. 走到门口附近并进入一楼大厅
  await moveTo(page, 16, 21.5);
  await moveTo(page, 16, 17);
  await sleep(350);
  const hallDiag = await page.evaluate(() => ({
    diag: window.layersDiagnostics(),
    badge: document.getElementById('floorBadge').textContent,
    stackVisible: !document.getElementById('floorStack').hidden,
    stackActive: document.querySelector('#floorStack .floor.current')?.textContent
  }));
  assert.equal(hallDiag.stackVisible, true);
  assert.match(hallDiag.badge, /1F/);
  await page.screenshot({ path: evidenceDir + 'verify-1f-hall.jpg', type: 'jpeg', quality: 88 });

  // 2. 沿西侧楼梯上二楼观察室
  await moveTo(page, 8.5, 17);
  await moveTo(page, 8.5, 3.2, { sprint: false });
  await moveTo(page, 13, 4);
  await sleep(350);
  const upperDiag = await page.evaluate(() => ({
    diag: window.layersDiagnostics(),
    badge: document.getElementById('floorBadge').textContent,
    stackActive: document.querySelector('#floorStack .floor.current')?.textContent
  }));
  assert.match(upperDiag.badge, /2F/);
  assert.ok(upperDiag.diag.world.z > 3.7, `expected upper z>3.7, got ${upperDiag.diag.world.z}`);
  await page.screenshot({ path: evidenceDir + 'verify-2f-upper.jpg', type: 'jpeg', quality: 88 });

  // 3. 走到二楼露台并检查剖切与跨层瞄准
  await moveTo(page, 19, 17);
  await moveTo(page, 19, 25.1);
  await sleep(350);
  const terraceDiag = await page.evaluate(() => ({
    diag: window.layersDiagnostics(),
    badge: document.getElementById('floorBadge').textContent
  }));
  assert.equal(terraceDiag.diag.floor.nearStructure, true);
  assert.ok(terraceDiag.diag.clip < 10, `terrace should keep building clipped, got ${terraceDiag.diag.clip}`);
  await page.screenshot({ path: evidenceDir + 'verify-2f-terrace.jpg', type: 'jpeg', quality: 88 });

  // 优先基于 #floorLabels 标牌位置，再配合区域扫描寻找地面木箱 (x=19, y=33, z=0) 并跨层射击
  let aimedYard = null;
  const labelBoxes = await page.evaluate(() => [...document.querySelectorAll('#floorLabels span')].map(el => {
    const r = el.getBoundingClientRect();
    return { text: el.textContent, x: r.left + r.width / 2, y: r.top + r.height / 2 };
  }));
  const tryAim = async (sx, sy) => {
    await page.mouse.move(sx, sy);
    await sleep(20);
    const t = await page.evaluate(() => ({
      target: window.layersDiagnostics()?.target,
      info: document.getElementById('targetInfo').textContent
    }));
    if (t.target?.id === 'outpost:crate-yard') aimedYard = { sx, sy, ...t };
  };
  for (const box of labelBoxes) {
    for (let dy = 8; dy <= 48 && !aimedYard; dy += 8) {
      for (let dx = -16; dx <= 16 && !aimedYard; dx += 8) {
        await tryAim(box.x + dx, box.y + dy);
      }
    }
  }
  for (let sy = 380; sy <= 565 && !aimedYard; sy += 10) {
    for (let sx = 500; sx <= 780 && !aimedYard; sx += 12) {
      await tryAim(sx, sy);
    }
  }
  assert.ok(aimedYard, 'should be able to aim at ground crate from 2F terrace');
  await page.screenshot({ path: evidenceDir + 'verify-2f-terrace-aim.jpg', type: 'jpeg', quality: 88 });
  await page.keyboard.press('KeyQ');
  await sleep(900);
  const afterShotState = await (await fetch(base + '/api/state')).json();
  const yardCrate = afterShotState.combat.props.find(e => e.id === 'outpost:crate-yard');
  assert.ok(yardCrate.hp < 18, `cross-floor Q spell from terrace should damage crate, hp=${yardCrate.hp}`);

  // 4. 下回一楼，走东侧楼梯下地下室并穿过通道出野外
  await moveTo(page, 19, 18);
  await moveTo(page, 8.5, 3.2);
  await moveTo(page, 8.5, 17, { sprint: false });
  await moveTo(page, 23.5, 17);
  await moveTo(page, 23.5, 3.2, { sprint: false });
  await sleep(350);
  const basementDiag = await page.evaluate(() => ({
    diag: window.layersDiagnostics(),
    badge: document.getElementById('floorBadge').textContent,
    stackActive: document.querySelector('#floorStack .floor.current')?.textContent
  }));
  assert.match(basementDiag.badge, /B1/);
  assert.equal(basementDiag.diag.floor.underground, true);
  await page.screenshot({ path: evidenceDir + 'verify-b1-basement.jpg', type: 'jpeg', quality: 88 });

  // 验证从地下室绕过东侧通道进入走廊并沿出口坡道回到野外
  await moveTo(page, 25.4, 3.2);
  await moveTo(page, 25.4, 6);
  await moveTo(page, 32, 6);
  await moveTo(page, 32, 22, { sprint: false });
  await sleep(400);
  const exitDiag = await page.evaluate(() => ({
    diag: window.layersDiagnostics(),
    badge: document.getElementById('floorBadge').textContent
  }));
  assert.match(exitDiag.badge, /1F/);
  assert.ok(Math.abs(exitDiag.diag.world.z) < 0.2, `should exit to z=0, got ${exitDiag.diag.world.z}`);
  await page.screenshot({ path: evidenceDir + 'verify-outside-exit.jpg', type: 'jpeg', quality: 88 });

  assert.deepEqual(consoleErrors, [], `Console/Page errors occurred: ${JSON.stringify(consoleErrors)}`);
  writeFileSync(evidenceDir + 'browser-layers-acceptance.json', JSON.stringify({
    passed: true,
    consoleErrors,
    hallDiag,
    upperDiag,
    terraceDiag,
    aimedYard,
    yardCrateHpAfterShot: yardCrate.hp,
    basementDiag,
    exitDiag
  }, null, 2));
  console.log('PASS: Browser walkthrough & layer readability verification succeeded.');
} finally {
  try {
    await browser?.close();
  } finally {
    try {
      await stopTestChild(server?.child);
    } finally { rmSync(dataDir,{recursive:true,force:true}); }
  }
}
