import assert from 'node:assert/strict';
import { lstatSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { resolveChromePath } from './lib/chrome-path.mjs';
import { WorldStore } from '../src/store.mjs';
import { StreamingWorld } from '../src/world.mjs';
import { isSolidObstacle, moveOnSurfaces, sameSurface, visible } from '../src/space.mjs';
import { RELIC_CATALOG } from '../src/relics.mjs';
import { startTestServer, stopTestChild } from '../tests/verify-process.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const output = join(root, 'evidence', 'v4-showcase');
const viewport = { width: 1280, height: 720 };
const seed = 'greywood-21847';
const sections = [
  ['同种子画面对比：V2 基线与 V4 四相天色', {
    'cmp-v2-outpost.png': 'V2 程序化基线', 'cmp-v4-day.png': 'V4 晴昼',
    'cmp-v4-dusk.png': 'V4 暮金', 'cmp-v4-moon.png': 'V4 星蚀月夜',
    'v4-world-ecology.png': 'V4 古道、野外生态与小地图',
  }],
  ['据点微缩沙盘、伙伴切换与工坊演武', {
    'hub-diorama.png': '据点沙盘与个人深渊探索档案',
    'hub-companions.png': '切换石像与渡鸦', 'workshop-preview.png': '工坊施法预演与共享画布',
  }],
  ['五阶教学庭院实机展示（T1–T5 与秘典石碑）', {
    'trial-t1.png': 'T1 断墙哨卡', 'trial-t2.png': 'T2 沉降风井与叶轮',
    'trial-t3.png': 'T3 断崖与折跃', 'trial-t4.png': 'T4 古木压板与暗影铁栅',
    'trial-t5-stele.png': 'T5 石碑临时借用',
  }],
  ['七层行动首领战与深渊螺旋', {
    'raid-boss-phase2.png': '七层行动首领二阶段与破防',
    'abyss-boon-overlay.png': '第一层通关后的三选一', 'abyss-floor-2.png': '选取增幅并进入第二层',
  }],
  ['实机录像回放（1280×720 WebM）', {
    'clip-01-compare-hub.webm': 'V2 与 V4 对比、据点与工坊',
    'clip-02-trials-t1-t5.webm': '五阶教学庭院与石碑借用',
    'clip-03-raid-abyss.webm': '七层行动首领战与深渊螺旋',
  }],
];
const slots = {
  q: { key: 'KeyQ', mana: 26 },
  e: { key: 'KeyE', mana: 10 },
  1: { key: 'Digit1', mana: 34 },
};
const distance = (a, b) => Math.hypot(a.x - b.x, a.y - b.y, (a.z ?? 0) - (b.z ?? 0));
const compass = [[0, -1], [-1, 0], [0, 1], [1, 0], [-1, -1], [1, -1], [-1, 1], [1, 1]];

/** 仅在本次录像目录清理旧媒体及其索引。 */
function resetOutput() {
  const parent = join(root, 'evidence');
  for (const directory of [parent, output]) {
    mkdirSync(directory, { recursive: true });
    assert.ok(lstatSync(directory).isDirectory(), '录像输出必须位于普通目录');
  }
  for (const entry of readdirSync(output, { withFileTypes: true })) {
    if ((entry.isFile() || entry.isSymbolicLink())
      && (/\.(png|webm)$/i.test(entry.name) || ['manifest.json', 'index.html'].includes(entry.name))) {
      rmSync(join(output, entry.name));
    }
  }
}

/** 用游戏现有原语构造录像专用术式，强度受真实单次施法预算约束。 */
function combatSource(counter) {
  return `function step(v, e, m) {
    if (e.type !== 'cast') return { ops: [], memory: m };
    const t = v.target, p = v.hero;
    const dx = t.x - p.x, dy = t.y - p.y, d = Math.hypot(dx, dy);
    const counter = ${counter};
    const element = counter && t.id && t.id.indexOf('boss-sanctum-stepped') >= 0 ? 'lightning'
      : counter && t.id && t.id.indexOf('boss-twin-spires') >= 0 ? 'space' : 'shadow';
    const elements = counter ? [element, element, element] : ['fire', 'lightning', 'fire'];
    const beam = Math.abs((p.z || 0) - (t.z || 0)) < .45 && d >= .35 && d <= 9;
    const width = .25, radius = .8;
    const cost = beam ? 14 * (1 + Math.min(d + .22, 9.2) * .06 + width * .6) : 18 * (1 + radius * .6);
    const ops = [];
    let power = v.remainingPower;
    if (!counter && (p.shield || 0) < 15 && power >= 42) {
      ops.push({ type: 'shield', amount: 25, duration: 5.5 });
      power -= 20;
    }
    const count = Math.floor(power / cost);
    for (let i = 0; i < Math.min(elements.length, count); i++) {
      const el = elements[i];
      ops.push(beam ? { type: 'beam', x2: t.x + dx / d * .2, y2: t.y + dy / d * .2, width, damage: 14, element: el }
        : { type: 'burst', x: t.x, y: t.y, surfaceId: t.surfaceId, radius, damage: 18, element: el });
    }
    return { ops: ops.concat({ type: 'end' }), memory: m };
  }`;
}

/** 只向本次临时 SQLite 写入双存档、档案权限与演武术式。 */
function prepareSave(directory) {
  const store = new WorldStore(join(directory, 'worlds.sqlite'));
  try {
    const game = new StreamingWorld(store, { startTier: 4 });
    const skills = [
      { slot: 'q', id: 'showcase-beam', name: '演武校验光束', description: '炽焰与狂雷双系演武光束，兼顾驱散孢雾。',
        element: 'fire', fusionElements: ['fire', 'lightning'], source: combatSource(false) },
      { slot: 'e', id: 'showcase-fold', name: '演武折跃', description: '向可达支撑面折跃。',
        element: 'space', source: `function step(v,e,m) {
          if (e.type !== 'cast') return {ops:[],memory:m};
          const t=v.target,p=v.hero,d=Math.hypot(t.x-p.x,t.y-p.y);
          return {ops:d>=.5&&d<=6?[{type:'shift',x:t.x,y:t.y,surfaceId:t.surfaceId,mode:'blink'},{type:'end'}]:[{type:'end'}],memory:m};
        }` },
      { slot: '1', id: 'showcase-counter', name: '演武相克光束', description: '使用暗影及首领相克源系。',
        element: 'shadow', source: combatSource(true) },
    ];
    game.profile.change('showcase', '实机录像档案', profile => {
      profile.tier = 4;
      profile.sparkAwakened = true;
      profile.salvage = profile.researchPoints = 800;
      for (const id of ['T1', 'T2', 'T3', 'T4', 'T5']) profile.trials[id] = { cleared: true, clears: 1 };
      Object.assign(profile.upgrades, { maxHp: 5, maxMana: 5, shieldCap: 4, extraSlots: 1, slotCooldown: 3, swordWave: 2, swordFinisher: 1 });
      const equipped = ['titan-aegis-heart', 'leyline-flask', 'amber-conduit', 'echo-blade-sigil'];
      const owned = [...RELIC_CATALOG.filter(relic => equipped.includes(relic.id))];
      for (const relic of RELIC_CATALOG) {
        if (owned.length >= 24) break;
        if (!owned.some(item => item.id === relic.id)) owned.push(relic);
      }
      profile.relics.owned = structuredClone(owned);
      profile.relics.equipped = equipped;
      for (const { slot, id } of skills) profile.equipped[slot] = id;
    });
    store.saveLibrary([...game.library, ...skills.map(({ slot, ...skill }) => ({
      ...skill, tier: 2, spaceVersion: 2, manaCost: slots[slot].mana, cooldown: slot === 'e' ? .8 : .55, duration: .2,
    }))]);
    store.createWorld('A', 'V4 灰林新生态', seed, 'persistent', 'greywood-layers-4');
    store.createWorld('B', 'V2 程序化基线', seed, 'persistent', 'greywood-layers-2');
  } finally {
    store.close();
  }
}

/** 在录像会话内读取真实渲染器状态及投影，兼容公开诊断尚未导出的字段。 */
async function installRenderProbe(page) {
  await page.waitForFunction(() => typeof window.layersDiagnostics === 'function'
    && document.querySelector('#hubDioramaViewport'));
  return page.evaluate(async () => {
    const { LayerScene } = await import('/layer-scene.mjs');
    const diagnostics = window.layersDiagnostics;
    const original = LayerScene.prototype.diagnostics;
    let scene;
    LayerScene.prototype.diagnostics = function (...args) {
      scene = this;
      return original.apply(this, args);
    };
    try { diagnostics(); } finally { LayerScene.prototype.diagnostics = original; }
    if (!scene) throw Error('无法读取游戏场景');
    const renderer = scene.renderer;
    window.layersDiagnostics = () => ({
      ...diagnostics(), softwareRenderer: scene.softwareRenderer, viewHost: scene.activeView,
      sameRenderer: scene.renderer === renderer,
    });
    // 以游戏拾取结果核对鼠标落点，避免被 HUD 或剖切楼板挡住；严格限定同层拾取。
    window.showcaseAim = point => {
      const canvas = document.querySelector('#worldCanvas'), rect = canvas.getBoundingClientRect();
      const p = scene.project(point.x, point.y, point.z ?? 0);
      const offsets = [[0, 0], [-7, 0], [7, 0], [0, -7], [0, 7], [-14, 0], [14, 0], [0, -14], [0, 14]];
      for (const [dx, dy] of offsets) {
        const x = rect.left + p.x + dx, y = rect.top + p.y + dy;
        if (document.elementFromPoint(x, y) !== canvas) continue;
        const hit = scene.ground(x, y);
        if (hit && (point.id ? hit.id === point.id : !hit.id
          && Math.hypot(hit.x - point.x, hit.y - point.y, (hit.z ?? 0) - (point.z ?? 0)) < .45)) return { x, y };
      }
      return null;
    };
    // 在渲染调用内读少量像素，避免读取已被浏览器回收的后缓冲。
    window.showcaseSample = () => new Promise(resolve => {
      const render = scene.render;
      const timer = setTimeout(() => {
        if (scene.render === sample) scene.render = render;
        resolve(0);
      }, 1500);
      function sample(...args) {
        scene.render = render;
        render.apply(this, args);
        const gl = renderer.getContext(), pixel = new Uint8Array(4), colors = new Set();
        const readPoint = (u, v) => {
          gl.readPixels(Math.floor(gl.drawingBufferWidth * u), Math.floor(gl.drawingBufferHeight * v),
            1, 1, gl.RGBA, gl.UNSIGNED_BYTE, pixel);
          colors.add(pixel.slice(0, 3).join(','));
        };
        for (let y = 1; y <= 6; y++) for (let x = 1; x <= 10; x++) readPoint(x / 11, y / 7);
        // 在宽幅预览中心区域加密采样，确保能捕获位于正中的晶核与外环像素。
        for (let y = 26; y <= 74; y += 8) for (let x = 38; x <= 62; x += 3) readPoint(x / 100, y / 100);
        clearTimeout(timer);
        resolve(colors.size);
      }
      scene.render = sample;
    });
    const canvas = document.querySelector('#worldCanvas');
    const gl = canvas.getContext('webgl2') || canvas.getContext('webgl');
    if (!gl || gl !== renderer.getContext()) throw Error('无法读取游戏现有 WebGL 上下文');
    const info = gl.getExtension('WEBGL_debug_renderer_info');
    if (!info) throw Error('缺少 WEBGL_debug_renderer_info');
    return {
      gpuRenderer: gl.getParameter(info.UNMASKED_RENDERER_WEBGL),
      gpuVendor: gl.getParameter(info.UNMASKED_VENDOR_WEBGL),
      softwareRenderer: window.layersDiagnostics().softwareRenderer,
    };
  });
}

/** 截图附上捕获时间及同一帧附近的绘制统计。 */
async function capture(page, files, name, locator = null) {
  const metrics = await page.evaluate(() => {
    const { drawCalls, triangles, frameP95, renderChunks, viewHost } = window.layersDiagnostics();
    return { drawCalls, triangles, frameP95, renderChunks, viewHost };
  });
  const capturedAt = new Date().toISOString();
  await (locator ?? page).screenshot({ path: join(output, name) });
  files.set(name, { capturedAt, metrics });
}

/** 逐个会话读取权威状态，结构在同一场景版本内复用。 */
function stateReader(base) {
  let epoch, space;
  return async () => {
    const query = epoch === undefined ? '' : '?since=' + epoch;
    const response = await fetch(base + '/api/state' + query, { signal: AbortSignal.timeout(5000) });
    assert.equal(response.status, 200, '读取录像测试服状态失败');
    const state = await response.json();
    epoch = state.epoch;
    space = state.space ?? (state.world ? space : null);
    assert.ok(!state.combat?.defeated, `角色阵亡：${state.mission?.goal ?? state.world?.name}`);
    return { ...state, space };
  };
}

/** 按游戏中的水平移动键执行一小段输入，确保每个键都能释放。 */
async function moveKeys(page, [x, y], ms) {
  const keys = [x && (x > 0 ? 'KeyD' : 'KeyA'), y && (y > 0 ? 'KeyS' : 'KeyW')].filter(Boolean);
  try {
    for (const key of keys) await page.keyboard.down(key);
    await delay(ms);
  } finally {
    for (const key of keys) await page.keyboard.up(key);
  }
}

/** 使用二叉最小堆在快照几何上检索可行下一步，避免高频排序拖慢事件循环。 */
function nextMove(space, player, obstacles, goal, reached) {
  const step = .72;
  const mists = (space.structures ?? []).flatMap(s => s.mistZones ?? []).filter(m => m.corrosive && Array.isArray(m.rect));
  const inMist = at => mists.some(m => Math.abs((at.z ?? 0) - (m.z ?? 0)) < 1.5
    && at.x >= m.rect[0] && at.x <= m.rect[2] && at.y >= m.rect[1] && at.y <= m.rect[3]);
  const heap = [{ at: player, cost: 0, score: distance(player, goal), direction: null }];
  const pushHeap = item => {
    let i = heap.length;
    heap.push(item);
    while (i > 0) {
      const parent = (i - 1) >> 1;
      if (heap[parent].score <= item.score) break;
      heap[i] = heap[parent];
      i = parent;
    }
    heap[i] = item;
  };
  const popHeap = () => {
    const top = heap[0], last = heap.pop();
    if (heap.length) {
      let i = 0;
      while (true) {
        const l = i * 2 + 1, r = l + 1;
        let smallest = i;
        if (l < heap.length && heap[l].score < heap[smallest].score) smallest = l;
        if (r < heap.length && heap[r].score < heap[smallest].score) smallest = r;
        if (smallest === i) break;
        heap[i] = heap[smallest];
        i = smallest;
      }
      heap[i] = last;
    }
    return top;
  };
  const seen = new Map();
  for (let expanded = 0; heap.length && expanded < 12000; expanded++) {
    const node = popHeap();
    if (node.direction && reached(node.at)) return node.direction;
    for (const direction of compass) {
      const [x, y] = direction;
      const length = step / Math.hypot(x, y);
      const at = { ...node.at };
      moveOnSurfaces(space, at, x * length, y * length, .3, obstacles);
      if (at.fall || distance(at, node.at) < .32) continue;
      const key = [Math.round(at.x / .7), Math.round(at.y / .7), Math.round((at.z ?? 0) / .7), at.surfaceId].join('/');
      const cost = node.cost + step + (inMist(at) ? 5 : 0);
      if ((seen.get(key) ?? Infinity) <= cost) continue;
      seen.set(key, cost);
      pushHeap({ at, cost, score: cost + distance(at, goal) * 1.25, direction: node.direction ?? direction });
    }
  }
  return null;
}

/** 在等蓝空档尝试拾取同层掉落球，并背离近距离威胁进行安全风筝走位。 */
async function stepCombatWait(page, read, state, { allowDrops = true } = {}) {
  const player = state.world;
  if (allowDrops && state.space) {
    const nearDrop = (state.combat?.drops ?? [])
      .filter(drop => !drop.collected && Math.abs((drop.z ?? 0) - (player.z ?? 0)) < 1.2 && distance(player, drop) < 9)
      .sort((a, b) => distance(player, a) - distance(player, b))[0];
    if (nearDrop) {
      const obstacles = [...new Map([...state.entities, ...state.combat.props]
        .filter(e => isSolidObstacle(e, state.time)).map(e => [e.id, e])).values()];
      const step = nextMove(state.space, player, obstacles, nearDrop, at => distance(at, nearDrop) <= .7);
      if (step) {
        await moveKeys(page, step, 140);
        return read();
      }
    }
  }
  const threat = (state.combat?.enemies ?? [])
    .filter(e => e.hp > 0 && Math.abs((e.z ?? 0) - (player.z ?? 0)) < 1.6 && distance(player, e) < 5.2)
    .sort((a, b) => distance(player, a) - distance(player, b))[0];
  if (threat && state.space) {
    const dx = player.x - threat.x, dy = player.y - threat.y;
    const sx = Math.abs(dx) >= .35 ? Math.sign(dx) : 0, sy = Math.abs(dy) >= .35 ? Math.sign(dy) : 0;
    const dirs = [[sx, sy], [-sy, sx], [sy, -sx], [sx, 0], [0, sy]].filter(([x, y]) => x || y);
    const obstacles = [...new Map([...state.entities, ...state.combat.props]
      .filter(e => isSolidObstacle(e, state.time)).map(e => [e.id, e])).values()];
    const kite = dirs.find(([x, y]) => {
      const len = .6 / Math.hypot(x, y);
      const probe = { ...player };
      moveOnSurfaces(state.space, probe, x * len, y * len, .3, obstacles);
      return !probe.fall && distance(probe, player) >= .35;
    });
    if (kite) {
      await moveKeys(page, kite, 150);
      return read();
    }
  }
  await delay(160);
  return read();
}

/** 关闭战斗中自动弹出的圣物抉择对话框，并恢复画布聚焦避免页面被视作失焦暂停。 */
async function dismissRelicDialog(page) {
  if (await page.locator('#relicDialog[open]').count() > 0) {
    await page.locator('#closeRelicDialog').click();
    await page.locator('#relicDialog').waitFor({ state: 'hidden', timeout: 3000 });
    await page.locator('#worldCanvas').focus();
  }
}

/** 用实时坐标闭环走向目标；远距采用 A* 栅格搜索，接近后切换近距微步精确定位。 */
async function walkTo(page, read, goal, { radius = .85, interaction = false, combat = false, liveEnemy = false, maxSteps = 220 } = {}) {
  const reachedWith = r => (at, target = goal, space = null) => distance(at, target) <= r
    && (combat ? sameSurface(at, target) || Math.abs((at.z ?? 0) - (target.z ?? 0)) <= 2.2 : Math.abs((at.z ?? 0) - (target.z ?? 0)) < .75)
    && (!space || !interaction && !combat || visible(space, at, target));
  const reached = reachedWith(radius);
  const planRadius = Math.max(radius, .58);
  const nearGoal = reachedWith(planRadius);
  let windowAnchor = null, windowSteps = 0, unstuckPhase = 0;
  for (let i = 0; i < maxSteps; i++) {
    await dismissRelicDialog(page);
    const state = await read();
    const player = state.world;
    const target = combat ? state.combat.enemies.find(enemy => enemy.id === goal.id && enemy.hp > 0) ?? goal : goal;
    if (liveEnemy && goal.id && !state.combat.enemies.some(enemy => enemy.id === goal.id && enemy.hp > 0)) return state;
    if (interaction ? state.nearby?.id === goal.id : reached(player, target, state.space)) return state;
    if (!interaction && !combat && Math.abs((player.z ?? 0) - (target.z ?? 0)) < .75
      && distance(player, target) <= planRadius && (!state.space || visible(state.space, player, target))) {
      const stepX = Math.abs(target.x - player.x) > .12 ? Math.sign(target.x - player.x) : 0;
      const stepY = Math.abs(target.y - player.y) > .12 ? Math.sign(target.y - player.y) : 0;
      if (stepX || stepY) {
        await moveKeys(page, [stepX, stepY], 75);
        await delay(25);
        continue;
      }
    }
    const obstacles = [...new Map([...state.entities, ...state.combat.props]
      .filter(e => isSolidObstacle(e, state.time)).map(e => [e.id, e])).values()];
    const next = nextMove(state.space, player, obstacles, target, at => nearGoal(at, target, state.space));
    assert.ok(next, `找不到可步行路线：${target.id ?? [target.x, target.y]}`);
    if (!windowAnchor) {
      windowAnchor = { x: player.x, y: player.y, z: player.z ?? 0 };
      windowSteps = 0;
    } else {
      windowSteps++;
      if (windowSteps >= 6) {
        if (distance(windowAnchor, player) < .55) {
          const sign = unstuckPhase++ % 2 ? 1 : -1;
          await moveKeys(page, [-next[1] * sign, next[0] * sign], 210);
          await moveKeys(page, [-next[0], -next[1]], 110);
          windowAnchor = null;
          windowSteps = 0;
          continue;
        }
        windowAnchor = { x: player.x, y: player.y, z: player.z ?? 0 };
        windowSteps = 0;
      }
    }
    const ms = Math.max(95, Math.min(185, (distance(player, target) - radius + .75) * 125));
    await moveKeys(page, next, ms);
    await delay(30);
  }
  throw new Error(`走向 ${goal.id ?? [goal.x, goal.y]} 超时`);
}

/** 使用游戏相机瞄准当前目标并释放真实按键，等待施法请求完成。 */
async function castAt(page, read, slot, target, charged = true, { kite = true } = {}) {
  const { key, mana } = slots[slot];
  const deadline = Date.now() + 30000;
  await dismissRelicDialog(page);
  let state = await read();
  let ticks = 0;
  while (state.world.mana < mana || (state.world.cooldowns[slot] ?? 0) > state.time) {
    assert.ok(Date.now() < deadline, `等待 ${slot} 槽恢复超时`);
    await dismissRelicDialog(page);
    if (++ticks % 4 === 0) await page.locator('#worldCanvas').focus();
    if (kite) state = await stepCombatWait(page, read, state);
    else {
      await delay(160);
      state = await read();
    }
  }
  await dismissRelicDialog(page);
  await page.locator('#worldCanvas').focus();
  let releasing = false;
  await page.keyboard.down(key);
  try {
    if (charged) await delay(580);
    if (target.id) {
      state = await read();
      const enemy = state.combat.enemies.find(item => item.id === target.id && item.hp > 0);
      if (!enemy) return false;
      target = { ...enemy, z: (enemy.z ?? 0) + .65 };
    }
    const point = await page.evaluate(p => window.showcaseAim(p), target);
    if (!point && target.id) return false;
    assert.ok(point, '无法瞄准施法落点');
    await page.mouse.move(point.x, point.y);
    releasing = true;
    const [response] = await Promise.all([
      page.waitForResponse(r => new URL(r.url()).pathname === '/api/cast', { timeout: 5000 }),
      page.keyboard.up(key),
    ]);
    if (!response.ok()) throw new Error('演武施法失败：' + await response.text());
    return (await response.json()).inputAccepted === true;
  } finally {
    // 目标离开视线时取消本次蓄力并恢复画布聚焦，避免松键误放或失焦停表。
    if (!releasing) {
      await page.evaluate(() => window.dispatchEvent(new Event('blur')));
      await page.locator('#worldCanvas').focus();
    }
    await page.keyboard.up(key);
  }
}

/** 从可见敌人与房间锚点选目标，并用台阶和北门定位可能尚未入镜的援军。 */
async function clearRoom(page, read, cleared, label) {
  const visited = new Set();
  let wave;
  for (let action = 0; action < 220; action++) {
    await dismissRelicDialog(page);
    const state = await read();
    if (cleared(state)) return state;
    const nextWave = state.mission.rooms?.[state.mission.roomIndex ?? 0]?.wave;
    if (wave !== nextWave) {
      wave = nextWave;
      visited.clear();
    }
    const enemies = state.combat.enemies.filter(e => e.hp > 0)
      .sort((a, b) => distance(state.world, a) - distance(state.world, b));
    const enemy = enemies[0];
    if (enemy) {
      const qReady = (state.world.cooldowns?.q ?? 0) <= state.time && state.world.mana >= slots.q.mana;
      const altReady = (state.world.cooldowns?.['1'] ?? 0) <= state.time && state.world.mana >= slots[1].mana;
      // 两槽皆缺蓝或冷却时，对同层近敌改用零消耗剑击（命中回 +5 魔力并触发剑魄投影），杜绝干等风筝死磕。
      if (!qReady && !altReady && Math.abs((state.world.z ?? 0) - (enemy.z ?? 0)) < .9) {
        if (distance(state.world, enemy) > 2.6) {
          await walkTo(page, read, enemy, { radius: 2.3, combat: true, liveEnemy: true });
        }
        const current = await read();
        const live = current.combat.enemies.find(e => e.id === enemy.id && e.hp > 0);
        if (live) {
          const point = await page.evaluate(p => window.showcaseAim(p), { ...live, z: (live.z ?? 0) + .65 });
          if (point) {
            await page.mouse.move(point.x, point.y);
            await page.mouse.click(point.x, point.y);
            await delay(210);
            continue;
          }
        }
      }
      if (distance(state.world, enemy) > 7 || Math.abs(state.world.z - (enemy.z ?? 0)) > 2.2) {
        await walkTo(page, read, enemy, { radius: 6.5, combat: true, liveEnemy: true });
      }
      const slot = qReady || !altReady ? 'q' : '1';
      if (!await castAt(page, read, slot, enemy, false)) {
        const current = await read();
        if (current.combat.enemies.some(e => e.id === enemy.id && e.hp > 0)) {
          await walkTo(page, read, enemy, { radius: 3.2, combat: true, liveEnemy: true });
        }
      }
      continue;
    }
    const scout = state.space.structures.flatMap(s => s.anchors ?? [])
      .filter(e => (e.team === 'enemy' || e.portal) && !visited.has(e.id))
      .sort((a, b) => distance(state.world, a) - distance(state.world, b))[0];
    if (scout) {
      visited.add(scout.id);
      await walkTo(page, read, scout, { radius: 3.8, combat: true, liveEnemy: false });
    } else {
      visited.clear();
      await delay(240);
    }
  }
  const latest = await read();
  const room = latest.mission?.rooms?.[latest.mission?.roomIndex ?? 0];
  throw new Error(`${label}未能在规定操作次数内清场（template=${room?.templateId ?? 'abyss'}, enemies=${latest.combat?.enemies?.length ?? 0}, player=${latest.world.x.toFixed(1)},${latest.world.y.toFixed(1)},${latest.world.z}）`);
}

/** 点击当前大厅入口，等待世界 HUD 和客户端快照同步。 */
async function enter(page, selector, id) {
  await page.locator(selector).click();
  await page.locator('#worldHud').waitFor({ state: 'visible' });
  await page.waitForFunction(world => window.layersDiagnostics().world?.id === world, id);
  await page.locator('#worldCanvas').focus();
}

/** 返营后恢复裂隙大厅标签。 */
async function camp(page) {
  await page.locator('#campButton').click();
  await page.locator('#campPanel').waitFor({ state: 'visible' });
  await page.locator('[data-hub-tab="rift"]').click();
}

/** 核对同一渲染器迁移到指定宿主，并且子视图绘制出有颜色层次的画面。 */
async function checkHost(page, view, selector, sample = true) {
  await page.waitForFunction(({ view, selector }) => {
    const d = window.layersDiagnostics();
    return d.sameRenderer && d.viewHost === view && document.querySelector(selector);
  }, { view, selector });
  if (sample) assert.ok(await page.evaluate(() => window.showcaseSample()) > 3, '预览画面缺少有效绘制');
}

/** 录制同种子对比、四相天色及同一画布的据点和工坊宿主。 */
async function recordCompare(page, read, shot) {
  await enter(page, '#worldCards [data-world="B"] button.primary', 'B');
  await delay(1200);
  const v2 = (await read()).world;
  assert.equal(v2.version, 'greywood-layers-2');
  assert.equal(v2.seed, seed);
  await shot('cmp-v2-outpost.png');
  await camp(page);
  await enter(page, '#worldCards [data-world="A"] button.primary', 'A');
  const v4 = await read();
  assert.equal(v4.world.version, 'greywood-layers-4');
  assert.equal(v4.world.seed, seed);
  await delay(1200);
  await shot('cmp-v4-day.png');
  for (const [phase, file] of [['dusk', 'cmp-v4-dusk.png'], ['moon', 'cmp-v4-moon.png'], ['dawn', null]]) {
    await page.locator(`#v4EnvBar [data-sky-phase="${phase}"]`).click();
    await delay(1600);
    if (file) await shot(file);
  }
  await page.locator('#v4EnvBar [data-sky-phase="auto"]').click();
  await page.locator('#worldCanvas').focus();
  const before = (await read()).world;
  await moveKeys(page, [0, 1], 950);
  await moveKeys(page, [1, 1], 1550);
  assert.ok(distance(before, (await read()).world) > 6, 'V4 野外跑动距离不足');
  await shot('v4-world-ecology.png');

  await camp(page);
  const archive = page.locator('#abyssHubSection');
  await archive.scrollIntoViewIfNeeded();
  await checkHost(page, 'hub-diorama', '#hubDioramaViewport > #worldCanvas');
  await shot('hub-diorama.png', page.locator('#campPanel'));
  const armory = page.locator('[data-hub-tab="armory"]');
  await armory.click();
  for (const kind of ['raven', 'golem']) {
    const choice = page.locator(`#companionSelectorSection [data-kind="${kind}"]`);
    await choice.click();
    await page.waitForFunction(kind => window.layersDiagnostics().profile?.companionKind === kind, kind);
    await delay(450);
  }
  await page.locator('#companionSelectorSection').scrollIntoViewIfNeeded();
  await shot('hub-companions.png');

  for (const index of [1, 2]) {
    await armory.click();
    const sword = page.locator('#weaponCards button').nth(index);
    await sword.click();
    await page.waitForFunction(i => document.querySelectorAll('#weaponCards button')[i]?.getAttribute('aria-pressed') === 'true', index);
    // 剑种由据点沙盘与世界呈现，工坊子视图预览的是施法源系。
    await page.locator('#hubDioramaViewport').scrollIntoViewIfNeeded();
    await checkHost(page, 'hub-diorama', '#hubDioramaViewport > #worldCanvas');
    await delay(450);
    await page.locator('#hubWorkshopBtn').click();
    await page.locator('#spellCompass').getByRole('button', { name: index === 1 ? '狂雷' : '空间', exact: true }).click();
    await page.locator('#workshopPreviewViewport').scrollIntoViewIfNeeded();
    await checkHost(page, 'workshop-preview', '#workshopPreviewViewport > #worldCanvas');
    await delay(550);
  }
  await shot('workshop-preview.png');
  await page.locator('[data-hub-tab="rift"]').click();
  await checkHost(page, 'hub-diorama', '#hubDioramaViewport > #worldCanvas');
  await enter(page, '#worldCards [data-world="A"] button.primary', 'A');
  await checkHost(page, 'world', '#playArea > #worldCanvas', false);
  await camp(page);
}

/** 进入五阶试炼，沿前庭走到各导览画面和秘典石碑。 */
async function recordTrials(page, read, shot) {
  for (let level = 1; level <= 5; level++) {
    const id = 'T' + level;
    await enter(page, `[data-mission="${id}"]`, id);
    await page.locator('#trialGuideBar').waitFor();
    const start = await read();
    const props = start.combat.props;
    if (level === 5) {
      const stele = props.find(e => e.kind === 'trial-stele' && e.id.endsWith('t5-stele-ground'));
      assert.ok(stele, 'T5 地面石碑未加载');
      await walkTo(page, read, stele, { radius: 1.9, interaction: true });
      await delay(11000);
      await page.locator('#steleBorrowBanner.is-pulsing').waitFor();
      await delay(650);
      await page.keyboard.press('KeyF');
      await page.waitForFunction(() => /临时秘典生效中/.test(document.querySelector('#steleBorrowBanner')?.textContent));
      await shot('trial-t5-stele.png');
    } else {
      const stele = props.find(e => e.kind === 'trial-stele' && (e.z ?? 0) === 0);
      assert.ok(stele, id + ' 地面石碑未加载');
      await walkTo(page, read, stele, { radius: 2.1 });
      await delay(650);
      await shot(`trial-t${level}.png`);
      if (level === 3) {
        const gap = start.space.structures.flatMap(s => s.links ?? []).find(link => link.kind === 'gap' && link.id.endsWith(':rift'));
        assert.ok(gap, 'T3 断崖未加载');
        await walkTo(page, read, gap.start, { radius: .48 });
        assert.ok(await castAt(page, read, 'q', { x: 16, y: 15.5, z: 0 }, false, { kite: false }), 'T3 光束未获服务端确认');
        // 若北岸守卫走近豁口遮挡地面拾取，先用 Q 槽击退或清除再瞄准北岸空地折跃。
        for (let clear = 0; clear < 2; clear++) {
          const blocker = (await read()).combat.enemies
            .find(enemy => enemy.hp > 0 && Math.hypot(enemy.x - gap.end.x, enemy.y - gap.end.y) < 3.6);
          if (!blocker) break;
          await castAt(page, read, 'q', blocker, false, { kite: false });
        }
        // 等蓝冷却前维持处于断崖南缘 6m 折跃射程内。
        await walkTo(page, read, gap.start, { radius: .48 });
        const candidates = [
          { ...gap.end, id: null },
          { ...gap.end, x: gap.end.x - 1.0, y: gap.end.y - .15, id: null },
          { ...gap.end, x: gap.end.x + 1.0, y: gap.end.y - .15, id: null },
          { ...gap.end, y: gap.end.y - .25, id: null },
        ];
        let landing = candidates[0];
        for (const candidate of candidates) {
          if (await page.evaluate(point => Boolean(window.showcaseAim(point)), candidate)) {
            landing = candidate;
            break;
          }
        }
        assert.ok(await castAt(page, read, 'e', landing, false, { kite: false }), 'T3 折跃未获服务端确认');
        let landed = false;
        for (let tick = 0; tick < 10; tick++) {
          if (distance((await read()).world, gap.end) < 2.2) { landed = true; break; }
          await delay(60);
        }
        assert.ok(landed, 'T3 折跃未抵达断崖北岸');
        await delay(750);
      }
    }
    await camp(page);
  }
}

/** 通过北门推进，优先选取可回补生命魔力且无强蚀雾的房间分支。 */
async function advance(page, read, state, label, changed) {
  await dismissRelicDialog(page);
  // 进门前顺路拾取最多 3 颗同层可见掉落球，带较高魔力进入下一房（尤其是第 7 层首领战）。
  let current = state;
  for (let picked = 0; picked < 3 && current.space; picked++) {
    const drop = (current.combat?.drops ?? [])
      .filter(item => !item.collected && Math.abs((item.z ?? 0) - (current.world.z ?? 0)) < 1.0 && distance(current.world, item) < 10)
      .sort((a, b) => distance(current.world, a) - distance(current.world, b))[0];
    if (!drop) break;
    const beforeCount = (current.combat?.drops ?? []).length;
    for (let stepIdx = 0; stepIdx < 16; stepIdx++) {
      const player = current.world;
      const liveDrop = (current.combat?.drops ?? []).find(item => item.id === drop.id && !item.collected);
      if (!liveDrop || distance(player, liveDrop) <= .75) break;
      const obstacles = [...new Map([...current.entities, ...current.combat.props]
        .filter(e => isSolidObstacle(e, current.time)).map(e => [e.id, e])).values()];
      const dir = nextMove(current.space, player, obstacles, liveDrop, at => distance(at, liveDrop) <= .75);
      if (!dir) break;
      await moveKeys(page, dir, 130);
      current = await read();
    }
    if ((current.combat?.drops ?? []).length >= beforeCount && current.combat?.drops?.some(item => item.id === drop.id)) break;
  }
  const score = door => {
    const opt = door.portalOption || {};
    if (opt.templateId === 'blighted-basin') return -10;
    if (opt.eventKind === 'fountain') return 5;
    if (opt.rewardType === 'salvage') return 4;
    if (opt.eventKind === 'anvil') return 3;
    return 1;
  };
  const doors = current.combat.props.filter(e => e.portal && e.active)
    .sort((a, b) => score(b) - score(a) || distance(current.world, a) - distance(current.world, b));
  const door = doors[0];
  assert.ok(door, label + ' 没有已开启的北门');
  await walkTo(page, read, door, { radius: 1.75, interaction: true });
  await dismissRelicDialog(page);
  await page.keyboard.press('KeyF');
  for (let i = 0; i < 20; i++) {
    const next = await read();
    if (changed(next)) {
      await dismissRelicDialog(page);
      return next;
    }
    await delay(80);
  }
  throw new Error(label + ' 按 F 后未进入下一层');
}

/** 先以首领相克系破甲，再在三秒破防窗口内触发二阶段。 */
async function recordBoss(page, read, shot) {
  const bossIn = state => state.combat.enemies.find(e => e.boss && e.hp > 0);
  let state = await read();
  const boss = bossIn(state) ?? state.space.structures.flatMap(s => s.anchors ?? []).find(e => e.boss);
  assert.ok(boss, '第七层首领未加载');
  const deadline = Date.now() + 90000;
  let waitTicks = 0;
  while (state.world.mana < 96) {
    assert.ok(Date.now() < deadline, '等待首领战起手魔力超时');
    await dismissRelicDialog(page);
    if (++waitTicks % 4 === 0) await page.locator('#worldCanvas').focus();
    state = await stepCombatWait(page, read, state);
  }
  await walkTo(page, read, boss, { radius: 5.8, combat: true });
  await dismissRelicDialog(page);
  await page.locator('#bossBarHud').waitFor();
  for (const slot of ['1', 'q', '1', 'q', '1', 'q', '1', 'q']) {
    await dismissRelicDialog(page);
    const current = bossIn(await read());
    assert.ok(current, '二阶段与破防证据捕获前首领已消失');
    // 不蓄力快速交替双槽，使破甲后的 3 秒 stagger 窗口刚好覆盖半血二阶段转场。
    await castAt(page, read, slot, current, false);
    const now = await read(), target = bossIn(now);
    if (target?.phase === 2 && target.staggerUntil > now.time) {
      await page.locator('#bossBarHud.is-staggered').waitFor({ timeout: 1800 });
      await page.locator('#bossBarHud').getByText(/二阶段/).waitFor({ timeout: 1800 });
      await shot('raid-boss-phase2.png');
      return;
    }
  }
  throw new Error('首领二阶段与破防未在同一时间出现');
}

/** 录下七层行动推进、首领战，以及深渊通层后选择增幅的完整动线。 */
async function recordRaidAbyss(page, read, shot) {
  await enter(page, '[data-mission="R"]', 'R');
  for (let room = 0; room < 6; room++) {
    assert.equal((await read()).mission.roomIndex, room);
    let state = await clearRoom(page, read, s => s.mission.rooms[room].cleared, `行动第 ${room + 1} 层`);
    const utility = state.combat.props.find(e => !e.active && (e.raidSpring || e.raidAnvil));
    if (utility) {
      await walkTo(page, read, utility, { radius: 1.75, interaction: true });
      await dismissRelicDialog(page);
      await page.keyboard.press('KeyF');
      await delay(250);
      await dismissRelicDialog(page);
      state = await read();
    }
    await advance(page, read, state, `行动第 ${room + 1} 层`, s => s.mission.roomIndex === room + 1);
  }
  await recordBoss(page, read, shot);
  const settled = await clearRoom(page, read, s => s.mission.rooms[6].cleared, '行动第 7 层');
  const core = settled.combat.props.find(e => e.raidCore);
  assert.ok(core, '第七层终极核心未加载');
  await walkTo(page, read, core, { radius: 1.75, interaction: true });
  await page.keyboard.press('KeyF');
  await page.waitForFunction(async () => (await (await fetch('/api/state')).json()).mission?.completed === true,
    null, { polling: 250 });
  await camp(page);

  await enter(page, '[data-mission="ABYSS"]', 'ABYSS');
  assert.equal((await read()).mission.floor, 1);
  await clearRoom(page, read, s => s.mission.pendingBoonChoice?.length === 3, '深渊第 1 层');
  await dismissRelicDialog(page);
  const overlay = page.locator('#abyssBoonOverlay');
  await overlay.waitFor();
  assert.equal(await overlay.locator('[data-boon-id]').count(), 3);
  await shot('abyss-boon-overlay.png');
  await delay(1000);
  const first = overlay.locator('[data-boon-id]').first();
  const boon = await first.getAttribute('data-boon-id');
  await first.click();
  await overlay.waitFor({ state: 'hidden' });
  const chosen = await read();
  assert.ok(chosen.mission.chosenBoons.includes(boon), '选中的增幅未生效');
  await advance(page, read, chosen, '深渊第 1 层', s => s.mission.floor === 2);
  await page.locator('#abyssFloorTag').getByText('深渊第 2 层').waitFor();
  await shot('abyss-floor-2.png');
  await delay(900);
}

/** 启用单页录制并独立收集浏览器错误，关闭上下文后再取 WebM。 */
async function recordClip(browser, base, videoDir, filename, record, files, errors) {
  const context = await browser.newContext({ viewport, recordVideo: { dir: videoDir, size: viewport } });
  let page, video, gpu;
  try {
    page = await context.newPage();
    video = page.video();
    page.on('pageerror', error => errors.pageErrors.push(error.message));
    page.on('console', message => { if (message.type() === 'error') errors.consoleErrors.push(message.text()); });
    await page.goto(base);
    await page.bringToFront();
    await page.locator('#campPanel').waitFor();
    gpu = await installRenderProbe(page);
    assert.match(gpu.gpuRenderer, /RTX 5060/i);
    assert.equal(gpu.softwareRenderer, false);
    const read = stateReader(base);
    await record(page, read, (name, target) => capture(page, files, name, target));
    await page.close();
  } finally {
    await context.close();
  }
  await video.saveAs(join(output, filename));
  files.set(filename, {});
  return gpu;
}

/** 转义从渲染器读取的文本及 HTML 模板字段。 */
function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);
}

/** 生成可离线打开的纯静态验收页及全量证据清单。 */
function writeReport(gpu, errors, files) {
  const manifest = { generatedAt: new Date().toISOString(), ...gpu, ...errors, assets: [] };
  const title = '灰林前哨 · V4 夜班全栈验收对比页';
  const content = sections.map(([heading, assets]) => `<section><h2>${heading}</h2><div class="grid">${Object.entries(assets)
    .map(([name, description]) => {
      assert.ok(files.has(name), '缺少录像证据 ' + name);
      const bytes = statSync(join(output, name)).size;
      assert.ok(bytes > 0, '录像证据为空 ' + name);
      manifest.assets.push({ file: name, bytes, description, ...files.get(name) });
      const media = name.endsWith('.png') ? `<img src="${name}" alt="${escapeHtml(description)}" loading="lazy">`
        : `<video controls muted loop playsinline preload="metadata" src="${name}" aria-label="${escapeHtml(description)}"></video>`;
      return `<figure>${media}<figcaption>${escapeHtml(description)}</figcaption></figure>`;
    }).join('')}</div></section>`).join('\n');
  const html = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title}</title>
<style>
  :root { color-scheme: light; --paper:#f4f5f7; --card:#ffffff; --signal:#ffd200; --rule:#d7dbe2; --ink:#161616 }
  * { box-sizing:border-box }
  body { margin:0; background:var(--paper); color:var(--ink); font:16px/1.55 "Microsoft YaHei", "PingFang SC", sans-serif }
  main { max-width:1320px; margin:auto; padding:clamp(14px,3vw,36px) }
  header { border:1px solid var(--rule); background:var(--card); padding:clamp(16px,3vw,32px) }
  header::before { content:""; display:block; width:54px; height:8px; background:var(--signal); margin-bottom:14px }
  h1 { font-size:clamp(22px,4vw,39px); line-height:1.25 }
  h2 { font-size:clamp(18px,2.5vw,25px); margin:0 0 12px }
  h1,p { margin:0 }
  header p { margin-top:12px; overflow-wrap:anywhere }
  section { margin-top:30px }
  .grid { display:grid; grid-template-columns:repeat(2,minmax(0,1fr)); gap:12px }
  figure { margin:0; min-width:0; border:1px solid var(--rule); background:var(--card) }
  img,video { display:block; width:100%; background:var(--paper) }
  video { aspect-ratio:16/9 }
  figcaption { padding:8px 12px; border-top:1px solid var(--rule) }
  @media (max-width:680px) { .grid { grid-template-columns:1fr } }
</style>
</head>
<body><main>
<header><h1>${title}</h1><p>${escapeHtml(gpu.gpuRenderer)} ｜ 控制台错误 ${errors.consoleErrors.length} ｜ 页面异常 ${errors.pageErrors.length}</p></header>
${content}
</main></body>
</html>
`;
  writeFileSync(join(output, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
  writeFileSync(join(output, 'index.html'), html);
}

const directory = mkdtempSync(join(tmpdir(), 'ashwood-v4-showcase-'));
const errors = { pageErrors: [], consoleErrors: [] }, files = new Map();
let server, browser;
try {
  resetOutput();
  prepareSave(directory);
  server = await startTestServer(directory, { ASHWOOD_START_TIER: '4', ASHWOOD_ENABLE_ACCEPTANCE: '0' });
  browser = await chromium.launch({
    executablePath: resolveChromePath(),
    headless: true,
    args: ['--headless=new', '--no-first-run', '--no-default-browser-check', '--enable-webgl',
      '--ignore-gpu-blocklist', '--use-gl=angle', '--use-angle=d3d11'],
  });
  const scenes = [recordCompare, recordTrials, recordRaidAbyss];
  const clips = Object.keys(sections.at(-1)[1]);
  let gpu;
  for (const [index, record] of scenes.entries()) {
    console.log(`录制 ${clips[index]}`);
    const result = await recordClip(browser, server.base, join(directory, 'video'), clips[index], record, files, errors);
    if (gpu) assert.deepEqual(result, gpu);
    gpu = result;
  }
  assert.equal(errors.pageErrors.length, 0, errors.pageErrors.join('\n'));
  assert.equal(errors.consoleErrors.length, 0, errors.consoleErrors.join('\n'));
  writeReport(gpu, errors, files);
  console.log(join(output, 'index.html'));
} finally {
  try {
    await browser?.close();
  } finally {
    try { await stopTestChild(server?.child); } finally { rmSync(directory, { recursive: true, force: true }); }
  }
}
