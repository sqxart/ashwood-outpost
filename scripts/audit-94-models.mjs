import { existsSync } from 'node:fs';
import { mkdir, readFile, realpath, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { isAbsolute, extname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { resolveChromePath } from './lib/chrome-path.mjs';

const expectedSlots = 94;
const slotsPerPage = 24;
const publicDir = fileURLToPath(new URL('../public/', import.meta.url));
const evidenceDir = fileURLToPath(new URL('../evidence/v45-model-audit/', import.meta.url));
const manifestPath = '/assets/models/manifest.json';
const chromePath = resolveChromePath();
const coreViews = new Set([
  'hero', 'rusher', 'ranger', 'elite', 'companion', 'defector',
  'boss-skybridge', 'boss-aqueduct', 'boss-observatory', 'boss-abyss',
  'sword-blade', 'sword-greatsword', 'sword-rapier', 'crate', 'barrel',
  'beacon', 'abyss-portal', 'shadow-core', 'prop-dew-bud', 'road-lantern', 'waystone-signpost',
]);
const mimeTypes = new Map([
  ['.html', 'text/html; charset=utf-8'],
  ['.mjs', 'text/javascript; charset=utf-8'],
  ['.js', 'text/javascript; charset=utf-8'],
  ['.json', 'application/json; charset=utf-8'],
  ['.glb', 'model/gltf-binary'],
  ['.webp', 'image/webp'],
  ['.png', 'image/png'],
  ['.css', 'text/css; charset=utf-8'],
]);

function makeAuditPage() {
  return [
    '<!doctype html>',
    '<html lang="zh-CN"><meta charset="utf-8"><title>灰林前哨模型巡检</title>',
    '<link rel="icon" href="data:,">',
    '<script type="importmap">{"imports":{"three":"/vendor/three/three.module.js"}}</script>',
    '<script type="module">',
    "import * as THREE from '/vendor/three/three.module.js';",
    "import { GLTFLoader } from '/vendor/three/addons/loaders/GLTFLoader.js';",
    "import { MeshoptDecoder } from '/vendor/three/addons/libs/meshopt_decoder.module.js';",
    "import { clone } from '/vendor/three/addons/utils/SkeletonUtils.js';",
    "import { heroModel } from '/models.mjs';",
    "import { createEffectsView } from '/layer-effects.mjs';",
    "import { disposeOwnedPrototype } from '/model-loader.mjs';",
    "await MeshoptDecoder.ready;",
    'const loader = new GLTFLoader().setMeshoptDecoder(MeshoptDecoder);',
    'window.modelAudit = (' + createAudit.toString() + ')({',
    '  THREE, loader, clone, heroModel, createEffectsView, disposeOwnedPrototype,',
    '});',
    '</script></html>',
  ].join('\n');
}

function isInside(root, file) {
  const path = relative(root, file);
  return path !== '..' && !path.startsWith('..' + sep) && !isAbsolute(path);
}

function createStaticServer(root) {
  const auditPage = Buffer.from(makeAuditPage());
  return createServer(async (request, response) => {
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      response.writeHead(405, { Allow: 'GET, HEAD' }).end();
      return;
    }
    try {
      const pathname = decodeURIComponent(new URL(request.url, 'http://127.0.0.1').pathname);
      if (/[\0\\:]/.test(pathname) || pathname.split('/').includes('..')) {
        response.writeHead(400).end();
        return;
      }
      if (pathname === '/__audit.html') {
        response.writeHead(200, {
          'Content-Type': mimeTypes.get('.html'),
          'Content-Length': auditPage.length,
          'Content-Security-Policy': [
            "default-src 'none'",
            "script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval'",
            "connect-src 'self' data: blob:",
            "img-src 'self' data: blob:",
          ].join('; '),
        }).end(request.method === 'HEAD' ? undefined : auditPage);
        return;
      }
      const candidate = resolve(root, '.' + pathname);
      if (!isInside(root, candidate)) {
        response.writeHead(403).end();
        return;
      }
      // 校验实际路径，避免通过符号链接或联接点读出静态目录。
      const file = await realpath(candidate);
      if (!isInside(root, file)) {
        response.writeHead(403).end();
        return;
      }
      const info = await stat(file);
      if (!info.isFile()) {
        response.writeHead(404).end();
        return;
      }
      const content = request.method === 'HEAD' ? undefined : await readFile(file);
      const headers = {
        'Content-Type': mimeTypes.get(extname(candidate).toLowerCase()) ?? 'application/octet-stream',
        'Content-Length': content?.length ?? info.size,
      };
      if (pathname === manifestPath) headers['Cache-Control'] = 'no-cache';
      response.writeHead(200, headers).end(content);
    } catch (error) {
      if (error instanceof URIError || error instanceof TypeError) response.writeHead(400).end();
      else if (['ENOENT', 'ENOTDIR'].includes(error.code)) response.writeHead(404).end();
      else response.writeHead(500).end();
    }
  });
}

// 此函数由内联模块在 Chromium 中执行。
function createAudit({ THREE, loader, clone, heroModel, createEffectsView, disposeOwnedPrototype }) {
  const { Box3, Group, Vector3, Matrix4 } = THREE;
  const bg = '#cbd2c1';
  const ink = '#22332c';
  const paper = '#edf0e8';
  const red = '#a52728';
  const font = '"Microsoft YaHei", Arial, sans-serif';
  const overviewWidth = 320;
  const overviewPhoto = 216;
  const overviewHeight = 294;
  const scene = new THREE.Scene();
  scene.background = new THREE.Color(bg);
  scene.add(new THREE.HemisphereLight(0xfffcf3, 0xb5bdad, 1.7));
  for (const [color, intensity, x, y, z] of [
    [0xfff4df, 2.2, 3, 6, 5],
    [0xe8f1ff, 1.5, -4, 4, -5],
  ]) {
    const light = new THREE.DirectionalLight(color, intensity);
    light.position.set(x, y, z);
    scene.add(light);
  }
  const renderer = new THREE.WebGLRenderer({ antialias: true });
  const webgl = renderer.getContext();
  const debugRenderer = webgl.getExtension('WEBGL_debug_renderer_info');
  const webglInfo = {
    version: webgl.getParameter(webgl.VERSION),
    renderer: webgl.getParameter(debugRenderer?.UNMASKED_RENDERER_WEBGL ?? webgl.RENDERER),
  };
  const grid = new THREE.GridHelper(24, 24, 0xa5ad9c, 0xa5ad9c);
  grid.position.y = -0.002;
  scene.add(grid);
  addLines(scene, 0xaf3436, [[-12, 0, 0], [12, 0, 0]]);
  addLines(scene, 0x355ea2, [[0, 0, -12], [0, 0, 12]]);
  const ruler = new Group();
  addLines(ruler, 0x26372e, [[0, 0, 0], [0, 2, 0]]);
  for (const y of [0, 1, 2]) {
    addLines(ruler, 0x26372e, [[-0.11, y, 0], [0.11, y, 0], [0, y, -0.11], [0, y, 0.11]]);
  }
  scene.add(ruler);
  let overview;
  let heroBody;

  function addLines(parent, color, points) {
    const geometry = new THREE.BufferGeometry().setFromPoints(points.map(p => new Vector3(...p)));
    parent.add(new THREE.LineSegments(geometry, new THREE.LineBasicMaterial({ color })));
  }

  function boundsOf(object, precise = false) {
    object.updateWorldMatrix(true, true);
    const box = new Box3().setFromObject(object, precise);
    if (box.isEmpty() || ![...box.min.toArray(), ...box.max.toArray()].every(Number.isFinite)) {
      throw new Error('包围盒为空或包含非有限坐标');
    }
    return box;
  }

  function measureRaw(model, box) {
    let meshCount = 0;
    const nodeNames = [];
    model.traverse(node => {
      if (node.isMesh) meshCount++;
      if (node.name && nodeNames.length < 16) nodeNames.push(node.name);
    });
    return {
      rawMin: box.min.toArray(),
      rawMax: box.max.toArray(),
      rawSize: box.getSize(new Vector3()).toArray(),
      rawCenter: box.getCenter(new Vector3()).toArray(),
      meshCount,
      nodeNames,
    };
  }

  function place(model, config, rawBounds) {
    const root = new Group();
    root.add(model);
    const scale = config.scale ?? 1;
    const flip = config.type === 'attachment' && config.flipY ? Math.PI : 0;
    root.rotation.set(config.pitch || 0, config.yaw || 0, (config.roll || 0) + flip, 'YXZ');
    root.scale.setScalar(scale);
    if (config.type === 'entity' || config.type === 'prefab') {
      // 游戏使用原始包围盒的最低点计算实体的基础抬升。
      root.position.y = -rawBounds.min.y * scale;
    } else if (config.type === 'instanced') {
      const box = boundsOf(root, true);
      const center = box.getCenter(new Vector3());
      root.position.set(-center.x, -box.min.y, -center.z);
    }
    if (config.offset) root.position.add(new Vector3().fromArray(config.offset));
    return root;
  }

  function measurePlaced(box) {
    const placedSize = box.getSize(new Vector3()).toArray();
    return {
      placedMinY: box.min.y,
      placedMaxY: box.max.y,
      placedSize,
      placedCenter: box.getCenter(new Vector3()).toArray(),
      aspectRatio: Math.max(...placedSize) / Math.max(1e-4, Math.min(...placedSize)),
    };
  }

  function measureOrientation(root, placedSize) {
    const point = new Vector3();
    const matrix = new Matrix4();
    const instance = new Matrix4();
    const makeHalf = () => ({ vertexCount: 0, vertexSum: new Vector3(), meshCount: 0, meshSum: new Vector3() });
    const front = makeHalf();
    const rear = makeHalf();
    const halfFor = z => z >= 0 ? front : rear;
    root.traverse(mesh => {
      const positions = mesh.isMesh && mesh.geometry.getAttribute('position');
      if (!positions?.count) return;
      const meshBounds = new Box3();
      for (let i = 0; i < (mesh.isInstancedMesh ? mesh.count : 1); i++) {
        matrix.copy(mesh.matrixWorld);
        if (mesh.isInstancedMesh) {
          mesh.getMatrixAt(i, instance);
          matrix.multiply(instance);
        }
        meshBounds.makeEmpty();
        for (let vertex = 0; vertex < positions.count; vertex++) {
          mesh.getVertexPosition(vertex, point).applyMatrix4(matrix);
          const half = halfFor(point.z);
          half.vertexCount++;
          half.vertexSum.add(point);
          meshBounds.expandByPoint(point);
        }
        meshBounds.getCenter(point);
        const half = halfFor(point.z);
        half.meshCount++;
        half.meshSum.add(point);
      }
    });
    const summarize = half => ({
      vertexCount: half.vertexCount,
      vertexCenterOffset: half.vertexCount ? half.vertexSum.divideScalar(half.vertexCount).toArray() : null,
      meshCount: half.meshCount,
      meshCenterOffset: half.meshCount ? half.meshSum.divideScalar(half.meshCount).toArray() : null,
    });
    // 在放置后的原点把顶点分成前后两半，中心偏移也以该原点为参考。
    return { splitZ: 0, axisSpans: placedSize, front: summarize(front), rear: summarize(rear) };
  }

  function flagSlot(slot, config, raw, placed, hpBarDelta) {
    const flags = [];
    const [w, h, d] = placed.placedSize;
    const [rawX, , rawZ] = raw.rawCenter;
    const [cx, , cz] = placed.placedCenter;
    const width = Math.max(w, d);
    const attachment = config.type === 'attachment';
    if (!attachment && Math.abs(placed.placedMinY) > 0.04) flags.push('floating-or-sunk');
    if (Math.abs(raw.rawMin[1]) > 0.15 || Math.hypot(rawX, rawZ) > 0.45) flags.push('raw-origin-offset');
    if (!attachment && (h < 0.25 || h > 8.5 || width > 9)) flags.push('extreme-size');
    const uprightKinds = ['entity', 'boss', 'enemy', 'prop', 'tree'];
    const checkUpright = uprightKinds.includes(config.type) || uprightKinds.includes(config.category) ||
      /^(boss|enemy|prop|tree)-/.test(slot);
    const lowGroundAsset = /(?:^|-)(leafpile|rubble|pad|pit|tile|pool)(?:-|$)/.test(slot);
    if (checkUpright && !lowGroundAsset && h < width * 0.42) flags.push('flat-or-tipped');
    if (hpBarDelta != null && (hpBarDelta < 0.05 || hpBarDelta > 1.4)) flags.push('hpbar-misaligned');
    if (!attachment && Math.hypot(cx, cz) > width * 0.35) flags.push('off-center');
    return flags;
  }

  function corners(box) {
    const points = [];
    for (const x of [box.min.x, box.max.x]) {
      for (const y of [box.min.y, box.max.y]) {
        for (const z of [box.min.z, box.max.z]) points.push(new Vector3(x, y, z));
      }
    }
    return points;
  }

  function fitCamera(points, direction, aspect) {
    const camera = new THREE.OrthographicCamera();
    const center = new Box3().setFromPoints(points).getCenter(new Vector3());
    const distance = Math.max(4, ...points.map(point => point.distanceTo(center) * 3));
    if (direction[1] === 1) camera.up.set(0, 0, 1);
    camera.position.copy(new Vector3(...direction).normalize().multiplyScalar(distance).add(center));
    camera.lookAt(center);
    camera.updateMatrixWorld();
    const projected = new Box3().setFromPoints(points.map(point => point.clone().applyMatrix4(camera.matrixWorldInverse)));
    const mid = projected.getCenter(new Vector3());
    const size = projected.getSize(new Vector3());
    const halfHeight = Math.max(size.y, size.x / aspect, 0.2) * 0.58;
    camera.left = mid.x - halfHeight * aspect;
    camera.right = mid.x + halfHeight * aspect;
    camera.top = mid.y + halfHeight;
    camera.bottom = mid.y - halfHeight;
    camera.near = 0.01;
    camera.far = distance * 3 + 24;
    camera.updateProjectionMatrix();
    return camera;
  }

  function canvas(width, height) {
    const image = document.createElement('canvas');
    image.width = width;
    image.height = height;
    const ctx = image.getContext('2d');
    ctx.fillStyle = paper;
    ctx.fillRect(0, 0, width, height);
    return ctx;
  }

  function drawText(ctx, value, x, y, size, color = ink, weight = 500) {
    ctx.font = weight + ' ' + size + 'px ' + font;
    ctx.fillStyle = color;
    ctx.fillText(value, x, y);
  }

  function drawScale(ctx, camera, x, y, width, height) {
    const pixelsPerMeter = height / (camera.top - camera.bottom);
    const meters = pixelsPerMeter > width * 0.3 ? 0.25 : 1;
    const length = pixelsPerMeter * meters;
    const left = x + width - length - 13;
    const base = y + height - 12;
    ctx.fillStyle = paper;
    ctx.fillRect(left - 6, base - 25, Math.max(length + 12, 46), 33);
    ctx.strokeStyle = ink;
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.moveTo(left, base - 5);
    ctx.lineTo(left, base + 2);
    ctx.lineTo(left, base - 1);
    ctx.lineTo(left + length, base - 1);
    ctx.lineTo(left + length, base - 5);
    ctx.lineTo(left + length, base + 2);
    ctx.stroke();
    drawText(ctx, meters + ' m', left, base - 9, 11);
  }

  function drawModel(ctx, root, box, direction, x, y, width, height, closeup = false) {
    const points = corners(box);
    const center = box.getCenter(new Vector3());
    // 保留模型脚下的网格和高度刻度，特写沿用实际米制比例。
    ruler.position.set(box.min.x - 0.27, 0, box.max.z + 0.27);
    ruler.visible = !closeup && direction[1] !== 1;
    if (!closeup) {
      points.push(new Vector3(box.min.x - 0.25, 0, box.min.z - 0.25));
      points.push(new Vector3(box.max.x + 0.25, 0, box.max.z + 0.25));
      points.push(new Vector3(center.x, 0, center.z));
      if (ruler.visible) {
        points.push(ruler.position.clone());
        points.push(ruler.position.clone().setY(2));
      }
    }
    const camera = fitCamera(points, direction, width / height);
    renderer.setSize(width, height, false);
    scene.add(root);
    try {
      renderer.render(scene, camera);
      if (webgl.isContextLost()) throw new Error('WebGL 上下文已丢失');
      ctx.drawImage(renderer.domElement, x, y);
    } finally {
      root.removeFromParent();
    }
    if (ruler.visible) {
      for (const tick of [1, 2]) {
        const projected = ruler.position.clone().setY(tick).project(camera);
        const px = x + (projected.x + 1) * width / 2;
        const py = y + (1 - projected.y) * height / 2;
        drawText(ctx, tick + ' m', px + 5, py - 3, 11);
      }
    }
    drawScale(ctx, camera, x, y, width, height);
  }

  function drawMissing(ctx, x, y, w, h, label) {
    ctx.fillStyle = bg;
    ctx.fillRect(x, y, w, h);
    drawText(ctx, label, x + 14, y + h / 2, 17, red, 600);
  }

  function writeFlags(ctx, flags, x, y, width) {
    let line = '';
    for (const flag of flags) {
      const next = line ? line + ' · ' + flag : flag;
      if (line && ctx.measureText(next).width > width) {
        drawText(ctx, line, x, y, 12, red, 600);
        y += 15;
        line = flag;
      } else {
        line = next;
      }
    }
    if (line) drawText(ctx, line, x, y, 12, red, 600);
  }

  function addOverview(index, slot, metrics, root, box) {
    const x = (index % 6) * overviewWidth;
    const y = Math.floor(index / 6) * overviewHeight;
    if (root) drawModel(overview, root, box, [0.72, 0.53, 1], x + 1, y + 1, overviewWidth - 2, overviewPhoto);
    else drawMissing(overview, x + 1, y + 1, overviewWidth - 2, overviewPhoto, '模型加载失败');
    drawText(overview, slot, x + 11, y + overviewPhoto + 22, 16, ink, 700);
    const height = metrics.placedBox?.placedSize[1];
    if (height != null) {
      overview.textAlign = 'right';
      drawText(overview, height.toFixed(2) + ' m', x + overviewWidth - 11, y + overviewPhoto + 22, 14);
      overview.textAlign = 'left';
    }
    overview.font = '600 12px ' + font;
    writeFlags(overview, metrics.flags, x + 11, y + overviewPhoto + 42, overviewWidth - 22);
  }

  function fourViews(slot, metrics, root, box) {
    const w = 540;
    const h = 356;
    const ctx = canvas(w * 2, 60 + (h + 32) * 2);
    const dims = metrics.placedBox?.placedSize.map(value => value.toFixed(3)).join(' × ');
    drawText(ctx, slot + (dims ? '   ' + dims + ' m（宽 × 高 × 深）' : ''), 14, 26, 19, ink, 700);
    if (metrics.flags.length) drawText(ctx, metrics.flags.join(' · '), 14, 48, 14, red, 600);
    const views = [
      ['正视 +Z', [0, 0, 1]],
      ['侧视 +X', [1, 0, 0]],
      ['背视 −Z', [0, 0, -1]],
      ['俯视 +Y', [0, 1, 0]],
    ];
    views.forEach(([label, direction], i) => {
      const x = (i % 2) * w;
      const y = 60 + Math.floor(i / 2) * (h + 32);
      drawText(ctx, label, x + 13, y + 21, 15, ink, 600);
      if (root) drawModel(ctx, root, box, direction, x + 1, y + 31, w - 2, h);
      else drawMissing(ctx, x + 1, y + 31, w - 2, h, '模型加载失败');
    });
    return ctx.canvas.toDataURL('image/png');
  }

  async function inspect(slot, config, index, coreView) {
    let model;
    let placedRoot;
    let placedBounds;
    const metrics = {
      type: config?.type ?? null,
      url: config?.url ?? null,
      rawBox: null,
      placedBox: null,
      hpBarY: config?.hpBarY ?? null,
      hpBarDelta: null,
      orientation: null,
      flags: [],
    };
    try {
      try {
        const url = new URL(config.url, location.href);
        if (url.origin !== location.origin || !url.pathname.toLowerCase().endsWith('.glb')) {
          throw new Error('模型地址须为同源 GLB 文件');
        }
        ({ scene: model } = await loader.loadAsync(url.href));
        const raw = boundsOf(model);
        metrics.rawBox = measureRaw(model, raw);
        placedRoot = place(model, config, raw);
        placedBounds = boundsOf(placedRoot, true);
        const placed = measurePlaced(placedBounds);
        for (const value of [...placed.placedSize, placed.aspectRatio]) {
          if (!Number.isFinite(value)) throw new Error('包围盒尺寸超出可度量范围');
        }
        metrics.placedBox = placed;
        metrics.hpBarDelta = metrics.hpBarY != null
          ? +(metrics.hpBarY - placed.placedMaxY).toFixed(3)
          : null;
        metrics.orientation = measureOrientation(placedRoot, placed.placedSize);
        metrics.flags = flagSlot(slot, config, metrics.rawBox, placed, metrics.hpBarDelta);
      } catch (error) {
        metrics.flags = ['load-error'];
        metrics.error = error.message;
        placedRoot = null;
      }
      addOverview(index, slot, metrics, placedRoot, placedBounds);
      const view = coreView || metrics.flags.length ? fourViews(slot, metrics, placedRoot, placedBounds) : null;
      if (slot === 'hero' && placedRoot) heroBody = placedRoot;
      return { metrics, view };
    } finally {
      if (model && (!heroBody || heroBody !== placedRoot)) disposeOwnedPrototype(model);
    }
  }

  async function heroWeapons(slots) {
    const states = [
      { label: 'hero（内置银剑）', slot: 'hero', weapon: 'balanced' },
      { label: 'hero + sword-blade', slot: 'sword-blade', weapon: 'balanced' },
      { label: 'hero + sword-greatsword', slot: 'sword-greatsword', weapon: 'greatsword' },
      { label: 'hero + sword-rapier', slot: 'sword-rapier', weapon: 'rapier' },
    ];
    const w = 380;
    const h = 350;
    const ctx = canvas(w * states.length, 56 + (h + 32) * 2);
    const overall = new Box3();
    const detail = new Box3();
    const effects = createEffectsView({ THREE });
    try {
      for (const state of states) {
        if (!heroBody || !slots[state.slot] || slots[state.slot].flags.includes('load-error')) continue;
        const hero = heroModel(state.weapon);
        state.hero = hero;
        const body = hero.userData.bodyRoot;
        body.clear();
        hero.userData.releaseModel();
        body.add(clone(heroBody));
        body.userData.modelSlot = 'hero';
        const sword = hero.getObjectByName('heroSword');
        const socket = hero.userData.swordSocket;
        sword.position.fromArray(socket.position);
        sword.rotation.fromArray(socket.rotation);
        let grip;
        if (state.slot === 'hero') {
          hero.userData.syncSwordVisibility();
          grip = body.getObjectByName('hero_sword');
        } else {
          // 平衡剑进入挥击状态时，游戏用挂载模型替换内置银剑。
          hero.userData.syncSwordVisibility({ slashing: true });
          await effects.syncWeaponModel(hero, state.weapon);
          const holder = sword.getObjectByName('glbHolder');
          if (holder.children.length) grip = holder;
        }
        if (!grip) throw new Error('握持模型缺失：' + state.slot);
        const builtIn = body.getObjectByName('hero_sword');
        if (state.slot !== 'hero') builtIn?.removeFromParent();
        sword.getObjectByName('swordEnchantGlow').removeFromParent();
        sword.getObjectByName('swordEnchantEdge').removeFromParent();
        for (const node of [...sword.children]) if (!node.visible) node.removeFromParent();
        if (!sword.visible) sword.removeFromParent();
        overall.union(boundsOf(hero, true));
        detail.union(boundsOf(grip, true)).expandByPoint(sword.position);
        state.ready = true;
      }
      drawText(ctx, '主角武器握持对照', 14, 31, 23, ink, 700);
      states.forEach((state, i) => {
        const x = i * w;
        drawText(ctx, state.label + '  ·  正面斜视', x + 12, 77, 16, ink, 700);
        drawText(ctx, '右手侧特写 −X', x + 12, 77 + h + 32, 16, ink, 700);
        for (const [y, box, direction, closeup] of [
          [87, overall, [-0.64, 0.32, 1], false],
          [87 + h + 32, detail, [-1, 0.06, 0.22], true],
        ]) {
          if (state.ready) drawModel(ctx, state.hero, box, direction, x + 1, y, w - 2, h, closeup);
          else drawMissing(ctx, x + 1, y, w - 2, h, '握持模型加载失败');
        }
      });
      return ctx.canvas.toDataURL('image/png');
    } finally {
      if (heroBody) disposeOwnedPrototype(heroBody);
      for (const state of states) state.hero?.userData.releaseWeapon();
      renderer.dispose();
    }
  }

  return {
    webglInfo,
    inspect,
    heroWeapons,
    startOverview() { overview = canvas(overviewWidth * 6, overviewHeight * 4); },
    finishOverview() { return overview.canvas.toDataURL('image/png'); },
  };
}

async function savePng(fileName, dataUrl) {
  const prefix = 'data:image/png;base64,';
  if (!dataUrl.startsWith(prefix)) throw new Error('无法导出 PNG：' + fileName);
  await writeFile(join(evidenceDir, fileName), Buffer.from(dataUrl.slice(prefix.length), 'base64'));
}

function buildReport(slots, webglInfo) {
  const names = Object.keys(slots);
  const flaggedSlots = names.filter(slot => slots[slot].flags.length);
  const errorCount = flaggedSlots.filter(slot => slots[slot].flags.includes('load-error')).length;
  return {
    totalSlots: names.length,
    loadedCount: names.length - errorCount,
    errorCount,
    flaggedCount: flaggedSlots.length,
    flaggedSlots,
    webglInfo,
    slots,
  };
}

async function run() {
  const server = createStaticServer(await realpath(publicDir));
  let browser;
  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    const origin = 'http://127.0.0.1:' + server.address().port;
    browser = await chromium.launch({
      ...(existsSync(chromePath) ? { executablePath: chromePath } : {}),
      headless: true,
      args: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-webgl'],
    });
    const page = await browser.newPage();
    page.on('pageerror', error => console.error(error.message));
    await page.goto(origin + '/__audit.html');
    await page.waitForFunction(() => window.modelAudit);
    const { webglInfo, entries } = await page.evaluate(async (url) => {
      const response = await fetch(url, { cache: 'no-cache' });
      if (!response.ok) throw new Error('读取清单失败：HTTP ' + response.status);
      const manifest = await response.json();
      return { webglInfo: window.modelAudit.webglInfo, entries: Object.entries(manifest.slots) };
    }, manifestPath);
    console.log(webglInfo.version + ' · ' + webglInfo.renderer);
    await mkdir(join(evidenceDir, 'views'), { recursive: true });
    const slots = Object.create(null);
    for (let i = 0; i < entries.length; i++) {
      const [slot, config] = entries[i];
      const index = i % slotsPerPage;
      if (index === 0) await page.evaluate(() => window.modelAudit.startOverview());
      const { metrics, view } = await page.evaluate(
        args => window.modelAudit.inspect(...args), [slot, config, index, coreViews.has(slot)],
      );
      slots[slot] = metrics;
      if (metrics.error) console.error(slot + '：' + metrics.error);
      if (view) {
        if (!/^[a-z0-9-]+$/.test(slot)) throw new Error('无效的截图槽名：' + slot);
        await savePng('views/' + slot + '.png', view);
      }
      if (index === slotsPerPage - 1 || i === entries.length - 1) {
        const png = await page.evaluate(() => window.modelAudit.finishOverview());
        await savePng('overview-page-' + (Math.floor(i / slotsPerPage) + 1) + '.png', png);
        console.log('已巡检 ' + (i + 1) + '/' + entries.length + ' 槽');
      }
    }
    const report = buildReport(slots, webglInfo);
    await writeFile(join(evidenceDir, 'report.json'), JSON.stringify(report, null, 2) + '\n');
    await savePng('hero-weapons.png', await page.evaluate(
      slotMetrics => window.modelAudit.heroWeapons(slotMetrics), slots,
    ));
    console.log('成功加载 ' + report.loadedCount + '/' + report.totalSlots + ' 槽，' +
      '加载失败 ' + report.errorCount + ' 槽，需复核 ' + report.flaggedCount + ' 槽。');
    if (report.totalSlots !== expectedSlots || report.errorCount) process.exitCode = 1;
  } finally {
    try {
      await browser?.close();
    } finally {
      if (server.listening) await new Promise(resolve => server.close(resolve));
    }
  }
}

try {
  await run();
} catch (error) {
  console.error(error);
  process.exitCode = 1;
}

