import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { chromium } from 'playwright-core';
import { startTestServer, stopTestChild } from '../tests/verify-process.mjs';
import { structuresFor } from '../src/generator.mjs';
import { resolveChromePath } from './lib/chrome-path.mjs';

const args = process.argv.slice(2);
const outArg = args.includes('--out') ? args[args.indexOf('--out') + 1] : null;
const stairOutArg = args.includes('--stair-out') ? args[args.indexOf('--stair-out') + 1] : null;
const surfaceOutArg = args.includes('--surface-out') ? args[args.indexOf('--surface-out') + 1] : null;
const outPath = resolve(outArg || 'evidence/verify-underground-opacity.png');
mkdirSync(dirname(outPath), { recursive: true });
if (stairOutArg) mkdirSync(dirname(resolve(stairOutArg)), { recursive: true });
if (surfaceOutArg) mkdirSync(dirname(resolve(surfaceOutArg)), { recursive: true });

const dataDir = mkdtempSync(join(tmpdir(), 'ashwood-underground-opacity-'));
const sleep = ms => new Promise(r => setTimeout(r, ms));
let server, browser;

try {
  process.env.TEMP = process.env.TMPDIR = dataDir;
  server = await startTestServer(dataDir, { ASHWOOD_START_TIER: '4' });
  const space = {
    structures: structuresFor('greywood-21847', { version: 'greywood-layers-4', worldKind: 'persistent' }),
  };

  browser = await chromium.launch({
    executablePath: resolveChromePath(),
    headless: true,
    args: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-webgl'],
  });
  const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });
  const consoleErrors = [];
  page.on('console', msg => { if (msg.type() === 'error') consoleErrors.push(msg.text()); });
  page.on('pageerror', err => consoleErrors.push(err.message));

  await page.route(server.base + '/__verify-underground', route =>
    route.fulfill({
      contentType: 'text/html; charset=utf-8',
      body: '<!doctype html><html><head><meta charset="utf-8"><script type="importmap">{"imports":{"three":"/vendor/three/three.module.js","three/addons/":"/vendor/three/addons/"}}</script></head><body></body></html>',
    })
  );
  await page.goto(server.base + '/__verify-underground', { waitUntil: 'domcontentloaded' });
  await page.evaluate(async ({ spaceJson }) => {
    document.body.innerHTML = '';
    document.body.style.cssText = 'margin:0;padding:0;overflow:hidden;background:#111;';
    const canvas = document.createElement('canvas');
    canvas.id = 'verifyCanvas';
    canvas.style.cssText = 'width:1280px;height:720px;display:block;';
    canvas.width = 1280;
    canvas.height = 720;
    document.body.appendChild(canvas);

    const hud = document.createElement('div');
    hud.id = 'verifyHud';
    hud.style.cssText = 'position:fixed;top:14px;left:16px;padding:8px 14px;border-radius:8px;background:rgba(15,23,22,0.82);color:#e6f2ee;font:600 14px/1.4 "Microsoft YaHei",sans-serif;border:1px solid rgba(111,154,155,0.45);z-index:10;';
    document.body.appendChild(hud);

    const [{ LayerScene, floorInfo }, { registerModelEnhancer }, { createModelEnhancer }] = await Promise.all([
      import('/layer-scene.mjs'),
      import('/models.mjs'),
      import('/model-loader.mjs'),
    ]);
    const scene = new LayerScene(canvas);
    registerModelEnhancer(createModelEnhancer({
      onHeroReady: () => scene.rebuildHeroGhost(),
    }));
    window.__verify = { scene, floorInfo, space: spaceJson, hud };
    const stepFrames = (count = 20) => {
      const start = performance.now();
      for (let i = 0; i < count; i++) scene.render(start + i * 33, null);
    };
    window.__verify.stepFrames = stepFrames;

    const makeState = (heroPos, entities) => ({
      time: 10,
      world: { id: 'hero', ...heroPos, hp: 120, maxHp: 120, mana: 120, maxMana: 120 },
      space: spaceJson,
      entities,
      combat: { companions: [], props: [], projectiles: [], effects: [], vision: { inMist: false, underground: heroPos.z < -2, radius: heroPos.z < -2 ? 11 : 18.5, lights: [] } },
    });
    window.__verify.makeState = makeState;

    // Initial surface preview so GLB models load immediately on the visible floor.
    const entities = [
      { id: 'surf-wind', kind: 'autumn-slipstream', x: -77, y: -2, z: 0, radius: 4.5, surfaceId: 'terrain' },
      { id: 'surf-leaf', kind: 'leaf-wall', x: -74.2, y: -1.6, z: 0, hp: 12, maxHp: 12, surfaceId: 'terrain' },
      { id: 'indoor-wind', kind: 'autumn-slipstream', x: -72, y: -5.2, z: 0, radius: 4.2, surfaceId: 'ruin-aqueduct:hall:floor' },
      { id: 'indoor-leaf', kind: 'leaf-wall', x: -78.8, y: 0.4, z: 0, hp: 12, maxHp: 12, surfaceId: 'ruin-aqueduct:hall:floor' },
      { id: 'indoor-dew', kind: 'dew-orb', x: -73.4, y: -0.2, z: 0, cooldownUntil: 0, surfaceId: 'ruin-aqueduct:hall:floor' },
      { id: 'indoor-ranger', kind: 'ranger', x: -78.8, y: -3.2, z: 0, hp: 32, maxHp: 32, surfaceId: 'ruin-aqueduct:hall:floor' },
      { id: 'cave-wind', kind: 'autumn-slipstream', x: -71.5, y: 1.5, z: -4, radius: 3.0, surfaceId: 'ruin-aqueduct:canal:floor' },
      { id: 'cave-leaf', kind: 'leaf-wall', x: -79.2, y: -5.2, z: -4, hp: 12, maxHp: 12, surfaceId: 'ruin-aqueduct:canal:floor' },
    ];
    window.__verify.entities = entities;
    scene.update(makeState({ x: -76, y: -2, z: 0 }, entities));
    // SwiftShader disables automatic contact shadows; attach the real contact shadow on ranger to verify hiding.
    const contactShadow = scene.createWoodlandContact?.();
    const rangerEntry = scene.dynamic.get('indoor-ranger');
    if (contactShadow && rangerEntry && !rangerEntry.g.getObjectByName('actorContact')) contactShadow.attach(rangerEntry.g);
    const targetIds = ['surf-leaf', 'indoor-leaf', 'cave-leaf', 'indoor-dew', 'indoor-ranger'];
    for (let i = 0; i < 200; i++) {
      stepFrames(2);
      const ready = targetIds.every(id => Boolean(scene.dynamic.get(id)?.g?.userData?.bodyRoot?.userData?.modelSlot));
      const hasHalo = Boolean(scene.dynamic.get('indoor-dew')?.g?.userData?.dewGroundHalo);
      if (ready && hasHalo) break;
      await new Promise(r => setTimeout(r, 100));
    }
    hud.textContent = '1F 地表参考（秋林顺风带 + 落叶堆 + 净雾露珠 + 棘刺哨兵）';
    stepFrames(24);
  }, { spaceJson: space });

  if (surfaceOutArg) {
    await page.screenshot({ path: resolve(surfaceOutArg), type: 'png' });
  }

  // Switch hero to underground ruin-aqueduct B1 (-76, -2, -4) where raw ray visibility leaks through terrainHoles.
  const b1Report = await page.evaluate(() => {
    const { scene, makeState, entities, stepFrames, hud, floorInfo, space } = window.__verify;
    scene.update(makeState({ x: -76, y: -2, z: -4 }, entities));
    stepFrames(35);
    const info = floorInfo(space, scene.state.world);
    hud.textContent = 'B1 地下实景（z=-4）· 地表风圈与落叶堆已隐藏，仅保留地下同层生态';
    const summarize = id => {
      const e = scene.dynamic.get(id);
      if (!e) return null;
      let ghostCount = 0, meshCount = 0, maxOpacity = 0, contactVis = null, haloOpacity = null;
      e.g.traverse(o => {
        if (o.name === 'actorContact') { contactVis = o.visible; return; }
        if (o === e.g.userData.dewGroundHalo) { haloOpacity = o.material.opacity; }
        if (o.isMesh || o.isLine || o.isPoints || o.isSprite) {
          meshCount++;
          if (o.userData.ghostFaded) ghostCount++;
          const mats = Array.isArray(o.material) ? o.material : [o.material];
          for (const m of mats) maxOpacity = Math.max(maxOpacity, m?.opacity ?? 1);
        }
      });
      return { visible: e.g.visible, ghostOpacity: e.ghostOpacity, meshCount, ghostCount, maxOpacity, contactVis, haloOpacity, modelSlot: e.g.userData.bodyRoot?.userData?.modelSlot };
    };
    return {
      info,
      clip: scene.clipValue,
      entities: Object.fromEntries(entities.map(e => [e.id, summarize(e.id)])),
    };
  });

  await sleep(150);
  await page.screenshot({ path: outPath, type: 'png' });

  // Verify underground assertions.
  assert.equal(b1Report.info.underground, true);
  assert.equal(b1Report.entities['surf-leaf'].modelSlot, 'prop-fallen-leafpile', 'real leafpile GLB must load');
  assert.equal(b1Report.entities['cave-leaf'].modelSlot, 'prop-fallen-leafpile', 'real cave leafpile GLB must load');
  assert.equal(b1Report.entities['indoor-dew'].modelSlot, 'prop-dew-bud', 'real dew-bud GLB must load');
  assert.equal(b1Report.entities['surf-wind'].visible, false, 'surface wind ring must be hidden underground');
  assert.equal(b1Report.entities['surf-leaf'].visible, false, 'surface leaf pile must be hidden underground');
  assert.equal(b1Report.entities['indoor-wind'].visible, false, 'indoor upper wind ring must be hidden underground');
  assert.equal(b1Report.entities['indoor-leaf'].visible, false, 'indoor upper leaf pile must be hidden underground');
  assert.equal(b1Report.entities['indoor-dew'].visible, false, 'indoor upper dew orb must be hidden underground');
  assert.equal(b1Report.entities['indoor-ranger'].visible, false, 'indoor upper ranger must be hidden underground');
  assert.equal(b1Report.entities['cave-wind'].visible, true, 'B1 wind ring must remain visible');
  assert.equal(b1Report.entities['cave-wind'].ghostOpacity, null, 'B1 wind ring must stay opaque');
  assert.equal(b1Report.entities['cave-leaf'].visible, true, 'B1 leaf pile must remain visible');
  assert.equal(b1Report.entities['cave-leaf'].ghostOpacity, null, 'B1 leaf pile must stay opaque');

  // Verify stair-to-surface ghosting immediately during clipValue transition.
  const stairReport = await page.evaluate(() => {
    const { scene, makeState, entities, stepFrames, hud } = window.__verify;
    scene.clipValue = 3.3; // simulate mid-descent transition before clip plane finishes easing
    scene.info = { level: -4, underground: true, stair: { from: -4, to: 0 }, covered: true, nearStructure: true, levels: [0, -4] };
    scene.update(makeState({ x: -76, y: -2, z: -4 }, entities));
    scene.info = { level: -4, underground: true, stair: { from: -4, to: 0 }, covered: true, nearStructure: true, levels: [0, -4] };
    scene.applyFloorView(0.016);
    stepFrames(1);
    scene.info = { level: -4, underground: true, stair: { from: -4, to: 0 }, covered: true, nearStructure: true, levels: [0, -4] };
    scene.applyFloorView(0.016);
    hud.textContent = 'B1 楼梯口（过渡帧）· 野外地表已隐藏，室内上层风圈/落叶堆/露珠晕圈立即半透明虚化且隐藏黑影';
    const summarize = id => {
      const e = scene.dynamic.get(id);
      let ghostCount = 0, meshCount = 0, maxOpacity = 0, contactVis = null, haloOpacity = null;
      e.g.traverse(o => {
        if (o.name === 'actorContact') { contactVis = o.visible; return; }
        if (o === e.g.userData.dewGroundHalo) { haloOpacity = o.material.opacity; }
        if (o.isMesh || o.isLine || o.isPoints || o.isSprite) {
          meshCount++;
          if (o.userData.ghostFaded) ghostCount++;
          const mats = Array.isArray(o.material) ? o.material : [o.material];
          for (const m of mats) maxOpacity = Math.max(maxOpacity, m?.opacity ?? 1);
        }
      });
      return { visible: e.g.visible, ghostOpacity: e.ghostOpacity, meshCount, ghostCount, maxOpacity, contactVis, haloOpacity };
    };
    return {
      clip: scene.clipValue,
      entities: Object.fromEntries(entities.map(e => [e.id, summarize(e.id)])),
    };
  });

  if (stairOutArg) {
    await sleep(100);
    await page.screenshot({ path: resolve(stairOutArg), type: 'png' });
  }

  assert.equal(stairReport.entities['surf-wind'].visible, false, 'outdoor terrain wind ring stays hidden on stair');
  assert.equal(stairReport.entities['surf-leaf'].visible, false, 'outdoor terrain leaf pile stays hidden on stair');
  assert.equal(stairReport.entities['indoor-wind'].ghostOpacity, 0.25);
  assert.ok(stairReport.entities['indoor-wind'].maxOpacity <= 0.25 + 1e-6);
  assert.equal(stairReport.entities['indoor-leaf'].ghostOpacity, 0.25);
  assert.ok(stairReport.entities['indoor-leaf'].maxOpacity <= 0.25 + 1e-6);
  assert.ok(stairReport.entities['indoor-dew'].haloOpacity !== null && stairReport.entities['indoor-dew'].haloOpacity <= 0.1 + 1e-6, `halo leaked: ${stairReport.entities['indoor-dew'].haloOpacity}`);
  assert.equal(stairReport.entities['indoor-ranger'].contactVis, false, 'upper ranger contact shadow must be hidden');
  assert.deepEqual(consoleErrors, [], `console errors: ${JSON.stringify(consoleErrors)}`);

  console.log(JSON.stringify({ ok: true, outPath, b1Report, stairReport }, null, 2));
} finally {
  try { await browser?.close(); }
  finally {
    try { await stopTestChild(server?.child); }
    finally { rmSync(dataDir, { recursive: true, force: true }); }
  }
}
