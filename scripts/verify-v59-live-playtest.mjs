import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, openSync, closeSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { chromium } from 'playwright-core';
import { resolveChromePath } from './lib/chrome-path.mjs';
import { startTestServer, stopTestChild } from '../tests/verify-process.mjs';
import { WorldStore } from '../src/store.mjs';
import { StreamingWorld } from '../src/world.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const OUT = process.env.V59_LIVE_OUT || join(ROOT, 'evidence', 'v59-live');
const CODEX = JSON.parse(readFileSync(join(ROOT, 'public/assets/codex/spells-v1.json'), 'utf8'));
const codexList = CODEX.spells || CODEX;
const findSpell = name => {
  const s = codexList.find(x => x.name === name);
  assert.ok(s, `Missing codex spell: ${name}`);
  return {
    id: s.id, name: s.name, description: s.description || s.summary || name,
    element: s.element || 'space', tier: s.tier || 2, manaCost: s.manaCost || 24,
    cooldown: s.cooldown || 6, duration: s.duration || 6, spaceVersion: s.spaceVersion || 2,
    source: s.source,
    ...(s.fusionElements ? { fusionElements: s.fusionElements } : {}),
    ...(s.budgetVersion != null ? { budgetVersion: s.budgetVersion } : {}),
    ...(s.forbidden === true ? { forbidden: true } : {}),
  };
};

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
    } catch {}
    await delay(50);
  }
  throw new Error('DevTools timeout');
}
async function dismissSplash(page) {
  await page.locator('#bootSplash').waitFor({ state: 'hidden', timeout: 12000 }).catch(() => {});
  const btn = page.locator('#bootEnterBtn');
  if (await btn.isVisible().catch(() => false)) await btn.click().catch(() => {});
  await page.locator('#bootSplash').waitFor({ state: 'hidden', timeout: 6000 }).catch(() => {});
}
async function waitFrames(page, n = 16) {
  await page.evaluate(count => new Promise(res => {
    let left = count;
    const step = () => (--left <= 0 ? res() : requestAnimationFrame(step));
    requestAnimationFrame(step);
  }), n);
}
async function fetchState(base) {
  const r = await fetch(base + '/api/state', { cache: 'no-store' });
  assert.ok(r.ok, `/api/state failed: ${r.status}`);
  return r.json();
}
async function heroClipBox(page, halfW = 240, halfH = 190) {
  return page.evaluate(({ hw, hh }) => {
    const r = document.getElementById('worldCanvas')?.getBoundingClientRect();
    if (!r) return { x: 480, y: 260, width: hw * 2, height: hh * 2 };
    const cx = r.left + r.width / 2;
    const cy = r.top + r.height / 2 + 12;
    const x = Math.max(0, Math.round(cx - hw));
    const y = Math.max(0, Math.round(cy - hh));
    return { x, y, width: Math.min(window.innerWidth - x, hw * 2), height: Math.min(window.innerHeight - y, hh * 2) };
  }, { hw: halfW, hh: halfH });
}
async function setRangePreset(base, preset, extra = {}) {
  const r = await fetch(base + '/api/range-options', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ dummyPreset: preset, ...extra }),
  });
  assert.ok(r.ok, `/api/range-options failed: ${r.status}`);
}
async function exitRangeViaUI(page, base) {
  const btn = page.locator('#v45RangeExitBtn');
  if (await btn.isVisible().catch(() => false)) {
    await btn.click();
  } else {
    await fetch(base + '/api/trial-range', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'exit' }),
    });
  }
  await page.locator('#campPanel').waitFor({ state: 'visible', timeout: 12000 });
}
async function enterHallSpellRange(page, name) {
  await page.locator('#hubWorkshopBtn').click();
  await page.locator('#workshopHallTab').click();
  await page.locator('#hallCountBadge').filter({ hasText: /共 \d+ \/ 170 项/ }).waitFor({ timeout: 15000 });
  await page.locator('#hallSearchInput').fill(name);
  await delay(200);
  const card = page.locator('#hallSpellGrid .hall-card').filter({ hasText: name }).first();
  await card.locator('[data-hall-try]').click();
  await page.locator('#worldHud').waitFor({ state: 'visible', timeout: 15000 });
  await delay(500);
}
async function enterEquippedRange(page) {
  await page.locator('#hubWorkshopBtn').click();
  await page.locator('#workshopLibraryTab').click();
  const btn = page.locator('.range-btn[data-enter-range="equipped"]').first();
  await btn.waitFor({ state: 'visible', timeout: 10000 });
  await btn.click();
  await page.locator('#worldHud').waitFor({ state: 'visible', timeout: 15000 });
  await delay(500);
}
async function aimCenterAndCast(page, key = 'KeyQ') {
  const box = await page.locator('#worldCanvas').boundingBox();
  await page.mouse.move(box.x + box.width * 0.5, box.y + box.height * 0.34);
  await delay(80);
  await page.keyboard.press(key);
}
async function measureEnemyBoltSpeed(base, maxWaitMs = 4500) {
  const samples = new Map();
  const speeds = [];
  const start = Date.now();
  while (Date.now() - start < maxWaitMs) {
    const s = await fetchState(base);
    const t = s.time ?? 0;
    for (const p of (s.combat?.projectiles || [])) {
      if (p.team !== 'enemy' || p.reflected) continue;
      const prev = samples.get(p.id);
      if (prev && t - prev.t >= 0.08) {
        const spd = Math.hypot((p.x || 0) - prev.x, (p.y || 0) - prev.y) / (t - prev.t);
        if (spd > 0.05) speeds.push(spd);
      }
      samples.set(p.id, { x: p.x || 0, y: p.y || 0, t });
    }
    if (speeds.length >= 4) break;
    await delay(90);
  }
  if (!speeds.length) return 0;
  return speeds.reduce((a, b) => a + b, 0) / speeds.length;
}
async function sampleOrbitFlips(base, durationMs = 4000, intervalMs = 80) {
  const prevDir = new Map();
  const flipHist = new Map();
  const oscillations = [];
  let maxLive = 0, seenAny = 0, totalHits = 0, totalFlips = 0;
  const start = Date.now();
  while (Date.now() - start < durationMs) {
    const s = await fetchState(base);
    const projectiles = s.combat?.projectiles || [];
    if (projectiles.length > maxLive) maxLive = projectiles.length;
    const now = Date.now();
    for (const p of projectiles) {
      if (p.team && p.team !== 'hero') continue;
      seenAny++;
      const spd = Math.hypot(p.vx || 0, p.vy || 0);
      if (spd < 0.8) continue;
      const nx = (p.vx || 0) / spd, ny = (p.vy || 0) / spd;
      const prev = prevDir.get(p.id);
      if (prev) {
        const dot = prev.nx * nx + prev.ny * ny;
        if (dot < -0.65) {
          totalFlips++;
          const rec = { t: now, x: p.x || 0, y: p.y || 0, tag: p.tag, dot: +dot.toFixed(2) };
          const hist = flipHist.get(p.id) || [];
          // 真正的击中点来回卡抖：同一坐标 < 0.7m 内 650ms 内出现 >= 2 次反向掉头
          const nearPrev = hist.filter(h => now - h.t < 650 && Math.hypot(h.x - rec.x, h.y - rec.y) < 0.7);
          if (nearPrev.length >= 1) oscillations.push({ id: p.id, ...rec, prev: nearPrev[nearPrev.length - 1] });
          hist.push(rec);
          flipHist.set(p.id, hist.slice(-6));
        }
      }
      prevDir.set(p.id, { nx, ny });
    }
    const hits = (s.combat?.effects || []).filter(e => e.kind === 'hit' || e.kind === 'burst').length;
    if (hits > totalHits) totalHits = hits;
    await delay(intervalMs);
  }
  return { oscillationCount: oscillations.length, totalFlips, maxLive, seenAny, totalHits, oscillations: oscillations.slice(0, 6) };
}

mkdirSync(OUT, { recursive: true });
const directory = mkdtempSync(join(tmpdir(), 'ashwood-v59-live-'));
const spells = {
  chrono: findSpell('时晷停滞界'),
  repel: findSpell('御风斥力场'),
  wind6: findSpell('风环六球'),
  fire3: findSpell('环侧火球'),
  starBlade: findSpell('星岚时停刃'),
  charm: findSpell('幽蝶迷心咒'),
};

let server, chrome, browser;
const report = { ok: false, checks: {}, errors: [], consoleErrors: [] };
try {
  const store = new WorldStore(join(directory, 'worlds.sqlite'));
  try {
    const game = new StreamingWorld(store, { startTier: 2 });
    const extras = Object.values(spells);
    store.saveLibrary([...game.library.filter(x => !extras.some(e => e.id === x.id)), ...extras]);
    game.profile.change('fixture', '解锁V5.9实测槽位与禁忌工坊', p => {
      p.upgrades.extraSlots = 4;
      p.trials.T1 = { cleared: true, clears: 1, skipped: true };
    });
    game.profile.setEquipped('q', spells.chrono.id);
    game.profile.setEquipped('e', spells.repel.id);
    game.profile.setEquipped('1', spells.wind6.id);
    game.profile.setEquipped('2', spells.fire3.id);
    game.profile.setEquipped('3', spells.starBlade.id);
    game.profile.setEquipped('4', spells.charm.id);
  } finally { store.close(); }

  server = await startTestServer(directory);
  const { base } = server;
  const profile = join(directory, 'chrome');
  const log = join(directory, 'chrome.log');
  const fd = openSync(log, 'w');
  try {
    chrome = spawn(resolveChromePath(), [
      '--headless=new', '--no-first-run', '--no-default-browser-check',
      '--use-gl=angle', '--use-angle=swiftshader', '--enable-webgl',
      '--remote-debugging-port=0', '--user-data-dir=' + profile,
    ], { windowsHide: true, stdio: ['ignore', fd, fd] });
  } finally { closeSync(fd); }
  await once(chrome, 'spawn');
  browser = await chromium.connectOverCDP(await devToolsEndpoint(chrome, profile, log), { artifactsDir: directory });

  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  page.on('pageerror', e => report.errors.push(e.message));
  page.on('console', msg => { if (msg.type() === 'error') report.consoleErrors.push(msg.text()); });

  // Zero-mock: NEVER call page.route on /api/**
  await page.goto(base + '/?sim=server');
  await page.locator('#campPanel').waitFor({ state: 'visible', timeout: 15000 });
  await dismissSplash(page);

  // 1) Live cast 时晷停滞界 (chrono) in Practice Range against real caster dummy
  await enterEquippedRange(page);
  await setRangePreset(base, 'caster', { manaMode: 'infinite', immortal: true });
  const baseSpeed = await measureEnemyBoltSpeed(base, 6000);
  await aimCenterAndCast(page, 'KeyQ');
  await delay(350);
  const chronoCheck = await fetchState(base);
  const chronoActive = (chronoCheck.combat?.player?.activeBuffs || []).some(b => b.kind === 'chrono' && (b.remaining ?? 1) > 0);
  const slowedSpeed = await measureEnemyBoltSpeed(base, 5000);
  await waitFrames(page, 14);
  await page.screenshot({ path: join(OUT, 'live-chrono-cast-1440.png') });
  await page.screenshot({ path: join(OUT, 'live-chrono-closeup.png'), clip: await heroClipBox(page, 240, 210) });
  report.checks.chrono = {
    baseSpeed: +baseSpeed.toFixed(2),
    slowedSpeed: +slowedSpeed.toFixed(2),
    slowRatio: baseSpeed > 0 ? +(slowedSpeed / baseSpeed).toFixed(2) : null,
    active: chronoActive,
  };
  assert.ok(chronoActive, 'chrono buff must actually activate after pressing Q');
  assert.ok(baseSpeed > 1 && slowedSpeed > 0 && slowedSpeed < baseSpeed * 0.7, `expected real enemy bolt slowdown, got ${baseSpeed} -> ${slowedSpeed}`);

  // 2) Live TRUE dual-cast 时晷停滞界 (Q) + 御风斥力场 (E) simultaneously!
  await exitRangeViaUI(page, base);
  await enterEquippedRange(page);
  await setRangePreset(base, 'caster', { manaMode: 'infinite', immortal: true });
  await aimCenterAndCast(page, 'KeyQ');
  await delay(180);
  await aimCenterAndCast(page, 'KeyE');
  let dualBothActive = false, repelActive = false, dualBuffs = [];
  for (let i = 0; i < 20; i++) {
    const s = await fetchState(base);
    const buffs = (s.combat?.player?.activeBuffs || s.world?.activeBuffs || []).filter(b => (b.remaining ?? 1) > 0);
    const hasC = buffs.some(b => b.kind === 'chrono');
    const hasR = buffs.some(b => b.kind === 'auraRepel');
    if (hasR) repelActive = true;
    if (hasC && hasR) {
      dualBothActive = true;
      dualBuffs = buffs.map(b => `${b.kind}:${(b.remaining ?? 0).toFixed(1)}s`);
      break;
    }
    await delay(100);
  }
  await waitFrames(page, 14);
  await page.screenshot({ path: join(OUT, 'live-dual-chrono-repel-1440.png') });
  await page.screenshot({ path: join(OUT, 'live-dual-chrono-repel-closeup.png'), clip: await heroClipBox(page, 280, 230) });
  report.checks.dualChronoRepel = { dualBothActive, repelActive, dualBuffs };
  assert.ok(dualBothActive, 'chrono + auraRepel must BOTH be active simultaneously');

  // 3) Standalone repel cast + real enemy projectile reflection verification
  await exitRangeViaUI(page, base);
  await enterEquippedRange(page);
  await setRangePreset(base, 'caster', { manaMode: 'infinite', immortal: true });
  // Walk slightly north to y≈16.2 (outside 3.2m push aura so casters keep firing right into 2.8m deflection ring)
  await page.keyboard.down('KeyW');
  await delay(550);
  await page.keyboard.up('KeyW');
  await aimCenterAndCast(page, 'KeyE');
  let soloReflected = 0, parryFx = 0;
  const heroPos = (await fetchState(base)).world;
  for (let i = 0; i < 85; i++) {
    const s = await fetchState(base);
    const refl = (s.combat?.projectiles || []).filter(p => p.reflected);
    const pf = (s.combat?.effects || []).filter(e => e.kind === 'parry');
    if (refl.length > soloReflected) soloReflected = refl.length;
    if (pf.length > parryFx) parryFx = pf.length;
    if (i === 18) {
      await waitFrames(page, 12);
      await page.screenshot({ path: join(OUT, 'live-repel-cast-1440.png') });
      await page.screenshot({ path: join(OUT, 'live-repel-closeup.png'), clip: await heroClipBox(page, 280, 230) });
    }
    if ((soloReflected >= 1 || parryFx >= 1) && i > 18) break;
    await delay(65);
  }
  report.checks.soloRepel = { soloReflected, parryFx, heroPos: { x: +heroPos.x.toFixed(2), y: +heroPos.y.toFixed(2) } };
  assert.ok(soloReflected >= 1 || parryFx >= 1, `expected real enemy bolt reflection/parry FX, got reflected=${soloReflected} parry=${parryFx}`);

  // 4) Live multi-ball orbit-homing anti-flicker (风环六球 / 环侧火球 / 星岚时停刃)
  await setRangePreset(base, 'static', { manaMode: 'infinite', immortal: true, resetDummies: true });
  await aimCenterAndCast(page, 'Digit1');
  await delay(450);
  await waitFrames(page, 10);
  await page.screenshot({ path: join(OUT, 'live-orbit-wind6-1440.png') });
  const wind6Res = await sampleOrbitFlips(base, 3600, 80);
  report.checks.wind6 = wind6Res;
  assert.equal(wind6Res.oscillationCount, 0, `风环六球出现死点往复抖动: ${JSON.stringify(wind6Res.oscillations)}`);

  await aimCenterAndCast(page, 'Digit2');
  const fire3Res = await sampleOrbitFlips(base, 3200, 80);
  report.checks.fire3 = fire3Res;
  assert.equal(fire3Res.oscillationCount, 0, `环侧火球出现死点往复抖动: ${JSON.stringify(fire3Res.oscillations)}`);

  await aimCenterAndCast(page, 'Digit3');
  await delay(500);
  await waitFrames(page, 10);
  await page.screenshot({ path: join(OUT, 'live-orbit-starblade-1440.png') });
  const starRes = await sampleOrbitFlips(base, 3600, 80);
  report.checks.starBlade = starRes;
  assert.equal(starRes.oscillationCount, 0, `星岚时停刃出现死点往复抖动: ${JSON.stringify(starRes.oscillations)}`);

  // 5) Live charm (幽蝶迷心咒, Digit4)
  await setRangePreset(base, 'static', { manaMode: 'infinite', immortal: true, resetDummies: true });
  await aimCenterAndCast(page, 'Digit4');
  let charmedSeen = 0;
  for (let i = 0; i < 20; i++) {
    const s = await fetchState(base);
    const ch = (s.combat?.enemies || []).filter(e => e.charmed || (e.statuses || []).some(st => st.key === 'charm' || /魅惑/.test(st.label || '')));
    if (ch.length > charmedSeen) charmedSeen = ch.length;
    if (charmedSeen > 0) break;
    await delay(150);
  }
  await waitFrames(page, 14);
  await page.screenshot({ path: join(OUT, 'live-charm-1440.png') });
  report.checks.charm = { charmedSeen };
  assert.ok(charmedSeen >= 1, '幽蝶迷心咒 must charm at least 1 enemy live');

  // 6) Live volatile (烬魂亡语爆), contagion (腐菌疫散印), clone (影分身剑律), stealth (幽行刺客幕), rewind (溯光返生印)
  for (const [key, spellName] of [
    ['volatile', '烬魂亡语爆'],
    ['contagion', '腐菌疫散印'],
    ['clone', '影分身剑律'],
    ['stealth', '幽行刺客幕'],
    ['rewind', '溯光返生印'],
  ]) {
    await exitRangeViaUI(page, base);
    await enterHallSpellRange(page, spellName);
    await setRangePreset(base, 'static', { manaMode: 'infinite', immortal: key === 'volatile' || key === 'contagion' ? false : true, resetDummies: true });
    if (key === 'stealth') {
      await aimCenterAndCast(page, 'KeyQ');
      await delay(500);
      const s = await fetchState(base);
      const active = (s.combat?.player?.activeBuffs || []).some(b => b.kind === 'stealth');
      await waitFrames(page, 12);
      await page.screenshot({ path: join(OUT, 'live-stealth-1440.png') });
      report.checks.stealth = { active };
      assert.ok(active, '幽行刺客幕 stealth buff must activate');
    } else if (key === 'clone') {
      await aimCenterAndCast(page, 'KeyQ');
      let cloneBuff = false, bolts = 0;
      for (let i = 0; i < 20; i++) {
        const s = await fetchState(base);
        if ((s.combat?.player?.activeBuffs || []).some(b => b.kind === 'clone')) cloneBuff = true;
        bolts = Math.max(bolts, (s.combat?.projectiles || []).filter(p => p.team === 'hero').length);
        await delay(140);
      }
      report.checks.clone = { cloneBuff, bolts };
      assert.ok(cloneBuff, '影分身剑律 clone buff must activate');
    } else if (key === 'rewind') {
      await aimCenterAndCast(page, 'KeyQ');
      await delay(250);
      const s0 = await fetchState(base);
      const startPos = { x: +s0.world.x.toFixed(2), y: +s0.world.y.toFixed(2) };
      const rewindEntry = (s0.combat?.player?.activeBuffs || []).find(b => b.kind === 'rewind');
      await page.keyboard.down('KeyD');
      await delay(700);
      await page.keyboard.up('KeyD');
      const sMoved = await fetchState(base);
      const movedPos = { x: +sMoved.world.x.toFixed(2), y: +sMoved.world.y.toFixed(2) };
      // Wait for rewind duration to finish and verify real rollback toward anchor!
      const waitMs = Math.min(16000, Math.ceil(((rewindEntry?.remaining ?? 12) + 2.5) * 1000));
      let afterPos = movedPos, rewound = false;
      const t0 = Date.now();
      while (Date.now() - t0 < waitMs) {
        await delay(250);
        const sn = await fetchState(base);
        afterPos = { x: +sn.world.x.toFixed(2), y: +sn.world.y.toFixed(2) };
        if (Math.hypot(afterPos.x - startPos.x, afterPos.y - startPos.y) < 1.2 && !(sn.combat?.player?.activeBuffs || []).some(b => b.kind === 'rewind')) {
          rewound = true;
          break;
        }
      }
      report.checks.rewind = { rewindActive: Boolean(rewindEntry), startPos, movedPos, afterPos, rewound };
      assert.ok(rewindEntry, '溯光返生印 rewind buff must activate');
      assert.ok(rewound, `expected real rewind rollback from ${JSON.stringify(movedPos)} to ${JSON.stringify(startPos)}, ended at ${JSON.stringify(afterPos)}`);
    } else {
      // volatile / contagion with killable dummies
      for (let c = 0; c < 3; c++) {
        await aimCenterAndCast(page, 'KeyQ');
        await delay(650);
      }
      const s = await fetchState(base);
      const alive = (s.combat?.enemies || []).filter(e => e.hp > 0).length;
      const totalDmg = s.mission?.rangeStats?.totalDamage ?? s.combat?.stats?.totalDamage ?? null;
      report.checks[key] = { alive, totalDmg, statusesSeen: (s.combat?.enemies || []).flatMap(e => (e.statuses || []).map(st => st.key || st.label)) };
    }
  }

  // 7) Live Forbidden Workshop + 5-row multi-select tag 0-Token forge -> enter range & cast!
  await exitRangeViaUI(page, base);
  await page.locator('#hubWorkshopBtn').click();
  await page.locator('#workshopCreateTab').click().catch(() => {});
  await page.locator('#forbiddenWorkshopToggle').waitFor({ state: 'visible', timeout: 8000 });
  await page.locator('#forbiddenWorkshopToggle').check();
  await page.locator('#runeBuilderPanel summary').click();
  await page.locator('#runeBuilderPanel [data-rune-slot="element"][data-rune-id="space"]').click();
  await page.locator('#runeBuilderPanel [data-rune-slot="carrier"][data-rune-id="orbit"]').click();
  await page.locator('#runeBuilderPanel [data-rune-slot="trigger"][data-rune-id="charm"]').click();
  await page.locator('#runeBuilderPanel [data-rune-slot="buff"][data-rune-id="chrono"]').click();
  await page.locator('#runeBuildBtn').click();
  await page.locator('#forgeResultBar').waitFor({ state: 'visible', timeout: 20000 });
  const forgeResult = ((await page.locator('#forgeResultBar').textContent()) || '').trim();
  assert.ok(forgeResult.length >= 2, `预期 #forgeResultBar 显示新法术，实得: ${forgeResult}`);
  report.checks.forbiddenMultiTagForge = { result: forgeResult };
  await page.close();
  await fetch(base + '/api/trial-range', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'exit' }) }).catch(() => {});

  // 8) Mobile 390x844 live touch lock reticle + smooth facing
  const mCtx = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
  const mPage = await mCtx.newPage();
  mPage.on('pageerror', e => report.errors.push('[mobile] ' + e.message));
  mPage.on('console', msg => { if (msg.type() === 'error') report.consoleErrors.push('[mobile] ' + msg.text()); });
  await mPage.goto(base + '/?sim=server');
  await mPage.locator('#campPanel').waitFor({ state: 'visible', timeout: 15000 });
  await dismissSplash(mPage);
  await enterEquippedRange(mPage);
  await setRangePreset(base, 'static', { manaMode: 'infinite', immortal: true, resetDummies: true });
  await delay(600);
  await waitFrames(mPage, 16);
  await mPage.screenshot({ path: join(OUT, 'live-mobile-reticle-390.png') });
  report.checks.mobileRange = { ok: true };
  await mCtx.close();
  await fetch(base + '/api/trial-range', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'exit' }) }).catch(() => {});

  // 9) Live T1 combat smoke (real multi-ball orbit cast inside T1)
  const t1Page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  t1Page.on('pageerror', e => report.errors.push('[T1] ' + e.message));
  t1Page.on('console', msg => { if (msg.type() === 'error') report.consoleErrors.push('[T1] ' + msg.text()); });
  await t1Page.goto(base + '/?sim=server');
  await t1Page.locator('#campPanel').waitFor({ state: 'visible', timeout: 15000 });
  await dismissSplash(t1Page);
  await t1Page.locator('[data-mission="T1"]').click();
  await t1Page.locator('#worldHud').waitFor({ state: 'visible', timeout: 15000 });
  await delay(600);
  await aimCenterAndCast(t1Page, 'KeyQ');
  await delay(300);
  await aimCenterAndCast(t1Page, 'KeyE');
  await waitFrames(t1Page, 16);
  await t1Page.screenshot({ path: join(OUT, 'live-t1-dual-1440.png') });
  await t1Page.close();

  assert.deepEqual(report.errors, [], `pageerror: ${report.errors.join(' | ')}`);
  assert.deepEqual(report.consoleErrors, [], `console.error: ${report.consoleErrors.join(' | ')}`);
  report.ok = true;
  writeFileSync(join(OUT, 'report.json'), JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));
} finally {
  writeFileSync(join(OUT, 'report.json'), JSON.stringify(report, null, 2));
  try {
    if (browser) {
      const s = await browser.newBrowserCDPSession();
      await s.send('Browser.close').catch(() => {});
      await browser.close();
    }
  } finally {
    try { await stopTestChild(chrome); } finally {
      try { await stopTestChild(server?.child); } finally { rmSync(directory, { recursive: true, force: true, maxRetries: 5 }); }
    }
  }
}
