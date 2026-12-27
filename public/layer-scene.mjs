import { createBuildingView } from './layer-building.mjs';
import { createEffectsView } from './layer-effects.mjs';
import { createVisibilityView } from './layer-visibility.mjs';
import { createPickingView } from './layer-picking.mjs';
import * as THREE from './vendor/three/three.module.js';
import { WorldScene } from './scene.mjs';
import { THEME_PALETTES, themeTexture, buildEnemyModel, heroModel, companionModel } from './models.mjs';
import { inside,heightAt,surfaces,visible,trace,eye,supportNear } from '/shared/space.mjs';

/** 原地切换破防金环等敌人瞬态挂件，复用既有几何与材质以保持零重编及静态导入契约。 */
function toggleStaggerHalo(g,active,scene){
  const cur=g.getObjectByName('破防金环');
  if(active&&!cur){
    scene.geo??={};
    scene.geo.staggerHalo??=new THREE.TorusGeometry(1.18,.08,6,24);
    scene.materials??=new Map();
    let mat=scene.materials.get('staggerHalo');
    if(!mat){mat=new THREE.MeshBasicMaterial({color:0xffda75,transparent:true,opacity:.84,depthWrite:false});scene.materials.set('staggerHalo',mat);}
    const ring=new THREE.Mesh(scene.geo.staggerHalo,mat);
    ring.name='破防金环';ring.rotation.x=Math.PI/2;ring.position.y=.08;
    g.add(ring);
  }else if(!active&&cur){
    cur.removeFromParent();
  }
}

/** 最短有符号角差（限制在 [-π, π]），避免跨越 ±π 时反向绕圈。 */
export function shortestAngleDelta(from, to) {
  const diff = to - from;
  return Math.atan2(Math.sin(diff), Math.cos(diff));
}

/** 使用最短角差进行指数阻尼平滑转向，默认角速率 ~16 rad/s 并钳制 dt <= 0.1s。 */
export function lerpAngle(from, to, dt, rate = 16) {
  if (!Number.isFinite(to)) return Number.isFinite(from) ? from : 0;
  if (!Number.isFinite(from)) return to;
  const step = Math.max(0, Math.min(0.1, Number.isFinite(dt) ? dt : 0));
  if (step === 0) return from;
  return from + shortestAngleDelta(from, to) * (1 - Math.exp(-step * rate));
}

/** 将触控传入的锁定目标解析为当前状态中仍存活的敌人/互动物件实体。 */
export function resolveTouchTarget(state, pointerTarget) {
  if (!pointerTarget || typeof pointerTarget !== 'object') return null;
  const hasId = pointerTarget.id != null;
  const lists = [state?.combat?.enemies, state?.entities, state?.combat?.props];
  for (const list of lists) {
    if (!Array.isArray(list)) continue;
    for (const e of list) {
      if (!e || typeof e !== 'object') continue;
      if (e === pointerTarget || (hasId && e.id === pointerTarget.id)) {
        return e.hp === undefined || e.hp > 0 ? e : null;
      }
    }
  }
  return null;
}

/** 计算触控模式主角朝向优先级：攻击锁定目标 -> 摇杆移动方向 -> 8.5m 内锁定目标 -> 显式 aim 向量。 */
export function resolveHeroFacingAngle(p, pointer, aimed, maxLockRange = 8.5) {
  if (!p) return null;
  const hasAimed = aimed && Number.isFinite(aimed.x) && Number.isFinite(aimed.y);
  const aimedDist = hasAimed ? Math.hypot(aimed.x - p.x, aimed.y - p.y) : Infinity;
  if (pointer?.attacking && hasAimed && aimedDist > 1e-4) {
    return Math.atan2(aimed.x - p.x, aimed.y - p.y);
  }
  const mx = pointer?.moveAxes?.x, my = pointer?.moveAxes?.y;
  if (Number.isFinite(mx) && Number.isFinite(my) && Math.hypot(mx, my) > 0.08) {
    return Math.atan2(mx, my);
  }
  if (hasAimed && aimedDist <= maxLockRange && aimedDist > 1e-4) {
    return Math.atan2(aimed.x - p.x, aimed.y - p.y);
  }
  const ax = pointer?.aimX, ay = pointer?.aimY;
  if (Number.isFinite(ax) && Number.isFinite(ay) && Math.hypot(ax, ay) > 1e-4) {
    return Math.atan2(ax, ay);
  }
  return null;
}

const LOCK_ACQUIRE_DURATION = 0.28;
const LOCK_TWIST_RAD = (70 * Math.PI) / 180;
const LOCK_BASE_CHEVRON_COLOR = new THREE.Color(0xff2a3a);
const LOCK_FLASH_COLOR = new THREE.Color(0xfff0ec);

/** 按显式半径或体型/精英/首领档位解析锁定环基准半径，并温和融合网格缩放后钳制至 [0.68, 2.45]。 */
export function resolveLockReticleRadius(target, lockedEntry = null) {
  if (!target || typeof target !== 'object') return 0.98;
  let base;
  const explicitRadius = Number(target.radius);
  if (Number.isFinite(explicitRadius) && explicitRadius > 0) {
    base = explicitRadius * 1.48;
  } else {
    const tag = [
      target.kind,
      target.archetype,
      target.variant,
      target.species,
      target.role,
      target.name,
    ].filter(Boolean).join(' ').toLowerCase();
    const isBoss = Boolean(target.boss) || /boss|broodmother|abyss[-_ ]?(boss|lord|warden)|母虫|深渊/.test(tag);
    const isHeavy = Boolean(target.elite) || target.kind === 'elite' || /shieldbearer|heavy|warden|golem|brute|sentinel|juggernaut|titan|tank/.test(tag);
    const isSmall = /spore|critter|beetle|spider|hatchling|mite|slime|larva|wisp|rat|bat|imp/.test(tag);
    const isRanger = target.kind === 'ranger' || /ranger|caster|mage|archer|shaman|sniper|acolyte|witch/.test(tag);
    if (isBoss) {
      base = /broodmother|abyss|母虫|深渊/.test(tag) ? 2.22 : 2.02;
    } else if (isHeavy) {
      base = 1.38;
    } else if (isSmall) {
      base = 0.72;
    } else if (isRanger) {
      base = 0.86;
    } else {
      base = 0.98;
    }
  }
  const sc = lockedEntry?.g?.scale;
  if (sc && Number.isFinite(sc.x) && Number.isFinite(sc.z)) {
    const horizScale = Math.max(Math.abs(sc.x), Math.abs(sc.z));
    if (horizScale > 1.05) {
      base *= Math.min(1.45, 1 + (horizScale - 1) * 0.45);
    }
  }
  return Math.max(0.68, Math.min(2.45, base));
}

const lockReticleTextures = new Map();
export function getLockReticleTexture(THREE, kind) {
  const key = kind;
  if (lockReticleTextures.has(key)) return lockReticleTextures.get(key);
  if (typeof document === 'undefined' || typeof document.createElement !== 'function' || !THREE?.CanvasTexture) return null;
  const size = 256, canvas = document.createElement('canvas');
  canvas.width = size; canvas.height = size;
  const ctx = canvas.getContext?.('2d');
  if (!ctx) return null;
  const c = size / 2, rMax = size * 0.49;
  if (kind === 'pulse') {
    const wave = ctx.createRadialGradient(c, c, rMax * 0.50, c, c, rMax * 0.98);
    wave.addColorStop(0, 'rgba(255,36,54,0)');
    wave.addColorStop(0.46, 'rgba(255,52,66,0.16)');
    wave.addColorStop(0.68, 'rgba(255,216,204,0.92)');
    wave.addColorStop(0.79, 'rgba(255,36,54,0.82)');
    wave.addColorStop(0.94, 'rgba(255,36,54,0.18)');
    wave.addColorStop(1, 'rgba(255,36,54,0)');
    ctx.fillStyle = wave; ctx.fillRect(0, 0, size, size);
    ctx.strokeStyle = 'rgba(255,240,236,0.88)';
    ctx.lineWidth = 4.2;
    ctx.beginPath(); ctx.arc(c, c, rMax * 0.72, 0, Math.PI * 2); ctx.stroke();
  } else if (kind === 'outer') {
    // Dark crimson-black backing ring so the vivid scarlet lock ring pops on light grass, stone, and dark caves.
    ctx.strokeStyle = 'rgba(38,4,8,0.68)';
    ctx.lineWidth = 22;
    ctx.beginPath(); ctx.arc(c, c, rMax * 0.85, 0, Math.PI * 2); ctx.stroke();
    const wash = ctx.createRadialGradient(c, c, rMax * 0.60, c, c, rMax);
    wash.addColorStop(0, 'rgba(255,36,54,0)');
    wash.addColorStop(0.54, 'rgba(255,36,54,0.18)');
    wash.addColorStop(0.76, 'rgba(255,36,54,0.78)');
    wash.addColorStop(0.91, 'rgba(255,36,54,0.32)');
    wash.addColorStop(1, 'rgba(255,36,54,0)');
    ctx.fillStyle = wash; ctx.fillRect(0, 0, size, size);
    for (let i = 0; i < 4; i++) {
      const a0 = i * (Math.PI * 0.5) + 0.14;
      ctx.strokeStyle = 'rgba(38,4,8,0.68)';
      ctx.lineWidth = 10.5; ctx.lineCap = 'round';
      ctx.beginPath(); ctx.arc(c, c, rMax * 0.86, a0, a0 + Math.PI * 0.5 - 0.28); ctx.stroke();
      ctx.strokeStyle = '#ff2436';
      ctx.lineWidth = 5.8; ctx.lineCap = 'round';
      ctx.beginPath(); ctx.arc(c, c, rMax * 0.86, a0, a0 + Math.PI * 0.5 - 0.28); ctx.stroke();
    }
    ctx.strokeStyle = 'rgba(255,104,96,0.52)';
    ctx.lineWidth = 1.8;
    ctx.beginPath(); ctx.arc(c, c, rMax * 0.74, 0, Math.PI * 2); ctx.stroke();
    for (let i = 0; i < 16; i++) {
      const a = i * (Math.PI / 8);
      ctx.strokeStyle = i % 4 === 0 ? 'rgba(255,220,214,0.92)' : 'rgba(255,112,102,0.70)';
      ctx.lineWidth = i % 4 === 0 ? 3.4 : 1.8;
      ctx.beginPath();
      ctx.moveTo(c + Math.cos(a) * rMax * 0.75, c + Math.sin(a) * rMax * 0.75);
      ctx.lineTo(c + Math.cos(a) * rMax * 0.825, c + Math.sin(a) * rMax * 0.825);
      ctx.stroke();
    }
  } else {
    ctx.strokeStyle = 'rgba(38,4,8,0.68)';
    ctx.lineWidth = 16;
    ctx.beginPath(); ctx.arc(c, c, rMax * 0.71, 0, Math.PI * 2); ctx.stroke();
    const wash = ctx.createRadialGradient(c, c, rMax * 0.46, c, c, rMax * 0.90);
    wash.addColorStop(0, 'rgba(255,72,56,0)');
    wash.addColorStop(0.56, 'rgba(255,72,56,0.20)');
    wash.addColorStop(0.75, 'rgba(255,72,56,0.76)');
    wash.addColorStop(0.95, 'rgba(255,72,56,0)');
    ctx.fillStyle = wash; ctx.fillRect(0, 0, size, size);
    for (let i = 0; i < 8; i++) {
      const a0 = i * (Math.PI / 4) + 0.08;
      ctx.strokeStyle = 'rgba(38,4,8,0.68)';
      ctx.lineWidth = 7.4; ctx.lineCap = 'round';
      ctx.beginPath(); ctx.arc(c, c, rMax * 0.71, a0, a0 + 0.44); ctx.stroke();
      ctx.strokeStyle = '#ff4838';
      ctx.lineWidth = 3.9; ctx.lineCap = 'round';
      ctx.beginPath(); ctx.arc(c, c, rMax * 0.71, a0, a0 + 0.44); ctx.stroke();
      const ma = a0 + 0.22, mx = c + Math.cos(ma) * rMax * 0.61, my = c + Math.sin(ma) * rMax * 0.61;
      ctx.save(); ctx.translate(mx, my); ctx.rotate(ma + Math.PI * 0.25);
      ctx.fillStyle = 'rgba(255,220,214,0.92)'; ctx.fillRect(-2.7, -2.7, 5.4, 5.4); ctx.restore();
    }
  }
  const tex = new THREE.CanvasTexture(canvas);
  tex.needsUpdate = true;
  lockReticleTextures.set(key, tex);
  return tex;
}

const footRingTextures = new Map();
export function getFootRingTexture(THREE) {
  if (footRingTextures.has('hero')) return footRingTextures.get('hero');
  if (typeof document === 'undefined' || typeof document.createElement !== 'function' || !THREE?.CanvasTexture) return null;
  const size = 256, canvas = document.createElement('canvas');
  canvas.width = size; canvas.height = size;
  const ctx = canvas.getContext?.('2d');
  if (!ctx) return null;
  const c = size / 2, rMax = size * 0.49;
  // White-alpha mask so footRing.material.color.setHex(meta.color) tints the ring dynamically by floor level.
  const wash = ctx.createRadialGradient(c, c, rMax * 0.56, c, c, rMax * 0.90);
  wash.addColorStop(0, 'rgba(255,255,255,0)');
  wash.addColorStop(0.45, 'rgba(255,255,255,0.16)');
  wash.addColorStop(0.68, 'rgba(255,255,255,0.88)');
  wash.addColorStop(0.84, 'rgba(255,255,255,0.34)');
  wash.addColorStop(1, 'rgba(255,255,255,0)');
  ctx.fillStyle = wash; ctx.fillRect(0, 0, size, size);
  ctx.strokeStyle = 'rgba(255,255,255,0.94)';
  ctx.lineWidth = 5.2; ctx.lineCap = 'round';
  // Leave a subtle notch gap at +PI/2 (UV v=0 -> PlaneGeometry -Y -> rotated -PI/2 X -> local +Z hero forward).
  ctx.beginPath(); ctx.arc(c, c, rMax * 0.76, Math.PI * 0.5 + 0.20, Math.PI * 2.5 - 0.20); ctx.stroke();
  for (const a of [0, Math.PI, -Math.PI * 0.5]) {
    ctx.strokeStyle = 'rgba(255,255,255,0.72)'; ctx.lineWidth = 2.6;
    ctx.beginPath();
    ctx.moveTo(c + Math.cos(a) * rMax * 0.69, c + Math.sin(a) * rMax * 0.69);
    ctx.lineTo(c + Math.cos(a) * rMax * 0.83, c + Math.sin(a) * rMax * 0.83);
    ctx.stroke();
  }
  // Forward facing chevron aligned to +Z (bottom of canvas, a = +PI/2).
  ctx.fillStyle = 'rgba(255,255,255,0.98)';
  ctx.beginPath();
  ctx.moveTo(c, c + rMax * 0.99);
  ctx.lineTo(c + rMax * 0.14, c + rMax * 0.77);
  ctx.lineTo(c + rMax * 0.06, c + rMax * 0.74);
  ctx.lineTo(c, c + rMax * 0.86);
  ctx.lineTo(c - rMax * 0.06, c + rMax * 0.74);
  ctx.lineTo(c - rMax * 0.14, c + rMax * 0.77);
  ctx.closePath(); ctx.fill();
  const tex = new THREE.CanvasTexture(canvas);
  tex.needsUpdate = true;
  footRingTextures.set('hero', tex);
  return tex;
}

const dustBokehTextures = new Map();
export function getDustBokehTexture(THREE) {
  if (dustBokehTextures.has('bokeh')) return dustBokehTextures.get('bokeh');
  if (typeof document === 'undefined' || typeof document.createElement !== 'function' || !THREE?.CanvasTexture) return null;
  const size = 64, canvas = document.createElement('canvas');
  canvas.width = size; canvas.height = size;
  const ctx = canvas.getContext?.('2d');
  if (!ctx) return null;
  const c = size / 2;
  const grad = ctx.createRadialGradient(c, c, 0, c, c, c);
  grad.addColorStop(0, 'rgba(255,255,255,0.96)');
  grad.addColorStop(0.28, 'rgba(255,248,224,0.72)');
  grad.addColorStop(0.62, 'rgba(210,245,228,0.22)');
  grad.addColorStop(1, 'rgba(255,255,255,0)');
  ctx.fillStyle = grad; ctx.fillRect(0, 0, size, size);
  const tex = new THREE.CanvasTexture(canvas);
  tex.needsUpdate = true;
  dustBokehTextures.set('bokeh', tex);
  return tex;
}

const heroBuffAuraTextures = new Map();
/** 绘制无系统字体依赖的矢量衬线罗马数字（XII..XI），以原点为中心。 */
function drawVectorRoman(ctx, numeral, size = 22) {
  const h = size * 0.5, g = size * 0.40, gap = size * 0.31;
  const chars = [...numeral];
  const widths = chars.map(ch => (ch === 'I' ? size * 0.24 : size * 0.56));
  const total = widths.reduce((a, b) => a + b, 0) + Math.max(0, chars.length - 1) * (size * 0.14);
  let x = -total * 0.5;
  for (let i = 0; i < chars.length; i++) {
    const ch = chars[i], w = widths[i], cx = x + w * 0.5;
    if (ch === 'I') {
      ctx.moveTo(cx, -h); ctx.lineTo(cx, h);
      ctx.moveTo(cx - size * 0.13, -h); ctx.lineTo(cx + size * 0.13, -h);
      ctx.moveTo(cx - size * 0.13, h); ctx.lineTo(cx + size * 0.13, h);
    } else if (ch === 'V') {
      ctx.moveTo(cx - w * 0.42, -h); ctx.lineTo(cx, h); ctx.lineTo(cx + w * 0.42, -h);
      ctx.moveTo(cx - w * 0.52, -h); ctx.lineTo(cx - w * 0.26, -h);
      ctx.moveTo(cx + w * 0.26, -h); ctx.lineTo(cx + w * 0.52, -h);
    } else if (ch === 'X') {
      ctx.moveTo(cx - w * 0.44, -h); ctx.lineTo(cx + w * 0.44, h);
      ctx.moveTo(cx + w * 0.44, -h); ctx.lineTo(cx - w * 0.44, h);
      ctx.moveTo(cx - g * 0.72, -h); ctx.lineTo(cx - gap * 0.38, -h);
      ctx.moveTo(cx + gap * 0.38, -h); ctx.lineTo(cx + g * 0.72, -h);
      ctx.moveTo(cx - g * 0.72, h); ctx.lineTo(cx - gap * 0.38, h);
      ctx.moveTo(cx + gap * 0.38, h); ctx.lineTo(cx + g * 0.72, h);
    }
    x += w + size * 0.14;
  }
}

/** 绘制镂空机械齿轮（含梯形齿牙、辐臂与轴孔宝石），兼容最小 Canvas 2D 桩。 */
function drawSpokedGear(ctx, cx, cy, outerR, rootR, rimInnerR, teeth, spokes, {
  toothFill = '#c9983a', outline = '#24150c', hi = '#ffe89c', jewel = '#d93848',
} = {}) {
  const step = (Math.PI * 2) / teeth;
  ctx.beginPath();
  for (let i = 0; i < teeth; i++) {
    const a0 = i * step;
    const a1 = a0 + step * 0.16;
    const a2 = a0 + step * 0.32;
    const a3 = a0 + step * 0.62;
    const a4 = a0 + step * 0.78;
    const pts = [
      [cx + Math.cos(a0) * rootR, cy + Math.sin(a0) * rootR],
      [cx + Math.cos(a1) * rootR, cy + Math.sin(a1) * rootR],
      [cx + Math.cos(a2) * outerR, cy + Math.sin(a2) * outerR],
      [cx + Math.cos(a3) * outerR, cy + Math.sin(a3) * outerR],
      [cx + Math.cos(a4) * rootR, cy + Math.sin(a4) * rootR],
    ];
    if (i === 0) ctx.moveTo(pts[0][0], pts[0][1]);
    else ctx.lineTo(pts[0][0], pts[0][1]);
    for (let j = 1; j < pts.length; j++) ctx.lineTo(pts[j][0], pts[j][1]);
  }
  ctx.closePath();
  ctx.strokeStyle = outline;
  ctx.lineWidth = Math.max(2.5, (outerR - rootR) * 0.68);
  ctx.stroke();
  ctx.strokeStyle = toothFill;
  ctx.lineWidth = Math.max(1.8, (outerR - rootR) * 0.42);
  ctx.stroke();

  // 主轮缘圆环
  const bandR = (rootR + rimInnerR) * 0.5;
  const bandW = Math.max(3, rootR - rimInnerR);
  ctx.beginPath(); ctx.arc(cx, cy, bandR, 0, Math.PI * 2);
  ctx.strokeStyle = outline; ctx.lineWidth = bandW + 3.2; ctx.stroke();
  ctx.strokeStyle = toothFill; ctx.lineWidth = bandW; ctx.stroke();
  ctx.beginPath(); ctx.arc(cx, cy, bandR + bandW * 0.2, 0, Math.PI * 2);
  ctx.strokeStyle = hi; ctx.lineWidth = 1.6; ctx.stroke();

  // 镂空轮辐
  if (spokes > 0) {
    for (let s = 0; s < spokes; s++) {
      const a = (s / spokes) * Math.PI * 2;
      const sx = cx + Math.cos(a) * (rimInnerR * 0.16), sy = cy + Math.sin(a) * (rimInnerR * 0.16);
      const ex = cx + Math.cos(a) * (bandR - bandW * 0.25), ey = cy + Math.sin(a) * (bandR - bandW * 0.25);
      ctx.beginPath(); ctx.moveTo(sx, sy); ctx.lineTo(ex, ey);
      ctx.strokeStyle = outline; ctx.lineWidth = Math.max(5.2, bandW * 0.92); ctx.lineCap = 'round'; ctx.stroke();
      ctx.strokeStyle = toothFill; ctx.lineWidth = Math.max(3.0, bandW * 0.56); ctx.lineCap = 'round'; ctx.stroke();
      ctx.strokeStyle = hi; ctx.lineWidth = 1.3; ctx.stroke();
    }
  }
  // 中心轴套与宝石轴承
  const hubR = Math.max(5, rimInnerR * 0.24);
  ctx.beginPath(); ctx.arc(cx, cy, hubR, 0, Math.PI * 2);
  ctx.fillStyle = outline; ctx.fill();
  ctx.strokeStyle = toothFill; ctx.lineWidth = 2.6; ctx.stroke();
  ctx.beginPath(); ctx.arc(cx, cy, hubR * 0.56, 0, Math.PI * 2);
  ctx.fillStyle = jewel; ctx.fill();
  ctx.beginPath(); ctx.arc(cx - hubR * 0.16, cy - hubR * 0.16, Math.max(1.5, hubR * 0.2), 0, Math.PI * 2);
  ctx.fillStyle = 'rgba(255,244,228,0.88)'; ctx.fill();
}

/** 创建 3D 锥形破风缎带几何体（供八曜风障弹反阵外圈立体风带使用）。 */
function createHeroWindRibbonGeo(THREE, innerR = 1.76, outerR = 2.08, arc = Math.PI * 0.72, segments = 28) {
  if (!THREE?.BufferGeometry || !THREE?.BufferAttribute) return null;
  const positions = new Float32Array((segments + 1) * 2 * 3);
  const uvs = new Float32Array((segments + 1) * 2 * 2);
  const indices = [];
  for (let i = 0; i <= segments; i++) {
    const u = i / segments;
    const a = u * arc;
    const ca = Math.cos(a), sa = Math.sin(a);
    const taper = 0.25 + 0.75 * Math.sin(u * Math.PI);
    const yLift = Math.sin(u * Math.PI) * 0.16;
    const rIn = innerR + (outerR - innerR) * (1 - taper) * 0.45;
    const rOut = outerR - (outerR - innerR) * (1 - taper) * 0.22;
    const v = i * 2;
    positions[v * 3] = ca * rIn; positions[v * 3 + 1] = yLift; positions[v * 3 + 2] = sa * rIn;
    uvs[v * 2] = u; uvs[v * 2 + 1] = 0;
    positions[(v + 1) * 3] = ca * rOut; positions[(v + 1) * 3 + 1] = yLift + 0.055; positions[(v + 1) * 3 + 2] = sa * rOut;
    uvs[(v + 1) * 2] = u; uvs[(v + 1) * 2 + 1] = 1;
    if (i < segments) indices.push(v, v + 1, v + 2, v + 1, v + 3, v + 2);
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  geo.setAttribute('uv', new THREE.BufferAttribute(uvs, 2));
  geo.setIndex(indices);
  geo.computeVertexNormals();
  return geo;
}

/** 构造浅立面法阵光冠 ShaderMaterial（星晷金辉刻度 / 八曜棱镜风幕）。 */
function createAuraCrownMaterial(THREE, kind, clip) {
  if (!THREE?.ShaderMaterial) return null;
  const isChrono = kind === 'chrono';
  return new THREE.ShaderMaterial({
    customProgramCacheKey: () => isChrono ? 'ashwood-chrono-crown-v1' : 'ashwood-repel-crown-v1',
    transparent: true,
    depthWrite: false,
    toneMapped: false,
    side: THREE.DoubleSide,
    clipping: Boolean(clip),
    clippingPlanes: clip ? [clip] : [],
    uniforms: {
      uTime: { value: 0 },
      uOpacity: { value: 0 },
    },
    vertexShader: /* glsl */ `
      #include <clipping_planes_pars_vertex>
      varying vec2 vUv;
      void main() {
        vUv = uv;
        vec4 mvPosition = modelViewMatrix * vec4(position, 1.0);
        gl_Position = projectionMatrix * mvPosition;
        #include <clipping_planes_vertex>
      }
    `,
    fragmentShader: isChrono ? /* glsl */ `
      #include <clipping_planes_pars_fragment>
      varying vec2 vUv;
      uniform float uTime;
      uniform float uOpacity;
      void main() {
        #include <clipping_planes_fragment>
        float a = vUv.x * 6.2831853;
        float h = vUv.y;
        float baseRim = (1.0 - smoothstep(0.0, 0.22, h)) * 0.72;
        float spires = pow(max(0.0, cos(a * 12.0)), 14.0) * (1.0 - smoothstep(0.18, 0.96, h));
        float ticks = pow(max(0.0, cos(a * 60.0)), 12.0) * (1.0 - smoothstep(0.05, 0.42, h)) * 0.55;
        float sweep = 0.72 + 0.28 * sin(a * 3.0 - uTime * 2.2);
        float mask = (baseRim + spires * 0.92 + ticks) * smoothstep(0.0, 0.06, h) * sweep;
        float alpha = clamp(mask * uOpacity, 0.0, 0.88);
        if (alpha < 0.015) discard;
        vec3 col = mix(vec3(0.84, 0.62, 0.22), vec3(1.0, 0.94, 0.72), clamp(spires * 1.1 + baseRim * 0.45, 0.0, 1.0));
        gl_FragColor = vec4(col, alpha);
      }
    ` : /* glsl */ `
      #include <clipping_planes_pars_fragment>
      varying vec2 vUv;
      uniform float uTime;
      uniform float uOpacity;
      void main() {
        #include <clipping_planes_fragment>
        float a = vUv.x * 6.2831853;
        float h = vUv.y;
        float baseRim = (1.0 - smoothstep(0.0, 0.20, h)) * 0.65;
        float facets = pow(max(0.0, abs(sin(a * 8.0 - uTime * 0.85))), 10.0) * (1.0 - smoothstep(0.12, 0.90, h));
        float crestWave = exp(-pow((h - (0.34 + 0.16 * sin(a * 4.0 + uTime * 3.2))) / 0.10, 2.0)) * 0.78;
        float hexEdge = step(0.88, abs(sin(a * 16.0))) * (1.0 - smoothstep(0.05, 0.65, h)) * 0.35;
        float mask = (baseRim + facets * 0.62 + crestWave + hexEdge) * smoothstep(0.0, 0.05, h);
        float alpha = clamp(mask * uOpacity, 0.0, 0.82);
        if (alpha < 0.015) discard;
        vec3 col = mix(vec3(0.12, 0.76, 0.68), vec3(0.86, 1.0, 0.96), clamp(crestWave + facets * 0.6, 0.0, 1.0));
        gl_FragColor = vec4(col, alpha);
      }
    `,
  });
}

/** 生成并缓存星晷齿轮大钟阵、八曜风障弹反阵与魅惑背叛者光环高清贴图，兼容无 DOM 的 Node 测试环境。 */
export function getHeroBuffAuraTexture(THREE, kind) {
  if (heroBuffAuraTextures.has(kind)) return heroBuffAuraTextures.get(kind);
  if (typeof document === 'undefined' || typeof document.createElement !== 'function' || !THREE?.CanvasTexture) return null;
  const isRibbon = kind === 'repel-ribbon';
  const isLarge = kind === 'chrono' || kind === 'chrono-gears' || kind === 'chrono-hand-hour' || kind === 'chrono-hand-min' || kind === 'repel' || kind === 'repel-vortex';
  const size = isLarge ? 512 : 256;
  const canvas = document.createElement('canvas');
  canvas.width = isRibbon ? 256 : size;
  canvas.height = isRibbon ? 64 : size;
  const ctx = canvas.getContext?.('2d');
  if (!ctx) return null;
  const c = size / 2, rMax = size * 0.485;
  ctx.clearRect(0, 0, canvas.width, canvas.height);

  if (kind === 'chrono') {
    // 柔暗曜石外晕（仅衬在章环周围，中央保持半透明以便露出底部反向咬合黄铜齿轮）。
    const halo = ctx.createRadialGradient(c, c, rMax * 0.56, c, c, rMax);
    halo.addColorStop(0, 'rgba(18,12,18,0)');
    halo.addColorStop(0.28, 'rgba(20,12,16,0.34)');
    halo.addColorStop(0.76, 'rgba(14,10,16,0.72)');
    halo.addColorStop(0.92, 'rgba(218,166,64,0.28)');
    halo.addColorStop(1, 'rgba(218,166,64,0)');
    ctx.fillStyle = halo; ctx.fillRect(0, 0, size, size);

    // 罗马数字章环（0.675..0.885 * rMax 深黑曜石底环，中心完全通透）
    ctx.strokeStyle = 'rgba(16,11,18,0.82)';
    ctx.lineWidth = rMax * 0.21;
    ctx.beginPath(); ctx.arc(c, c, rMax * 0.78, 0, Math.PI * 2); ctx.stroke();

    // 内圈星轨弦线与十二角星辉
    for (let group = 0; group < 2; group++) {
      ctx.beginPath();
      for (let i = 0; i <= 6; i++) {
        const a = (i / 6) * Math.PI * 2 + group * (Math.PI / 6);
        const px = c + Math.cos(a) * rMax * 0.655, py = c + Math.sin(a) * rMax * 0.655;
        if (i === 0) ctx.moveTo(px, py); else ctx.lineTo(px, py);
      }
      ctx.strokeStyle = group === 0 ? 'rgba(245,198,92,0.52)' : 'rgba(205,78,86,0.44)';
      ctx.lineWidth = 2.0; ctx.stroke();
    }
    ctx.strokeStyle = 'rgba(212,162,60,0.48)';
    ctx.lineWidth = 1.6;
    ctx.beginPath(); ctx.arc(c, c, rMax * 0.56, 0, Math.PI * 2); ctx.stroke();
    ctx.strokeStyle = 'rgba(255,232,158,0.40)';
    ctx.lineWidth = 1.2;
    ctx.beginPath(); ctx.arc(c, c, rMax * 0.36, 0, Math.PI * 2); ctx.stroke();

    // 双层精细金环边框与凹槽阴影线
    const ringSpecs = [
      [0.945, 4.6, '#23160f'], [0.945, 2.2, '#f5c85c'],
      [0.910, 5.2, '#1d110c'], [0.910, 2.6, '#fff0b8'],
      [0.882, 4.2, '#24160e'], [0.882, 2.4, '#d4a23c'],
      [0.678, 5.0, '#1e120c'], [0.678, 2.6, '#f5c85c'],
      [0.648, 3.0, '#2a1812'], [0.648, 1.5, '#ffe59c'],
    ];
    for (const [rf, lw, col] of ringSpecs) {
      ctx.strokeStyle = col; ctx.lineWidth = lw;
      ctx.beginPath(); ctx.arc(c, c, rMax * rf, 0, Math.PI * 2); ctx.stroke();
    }

    // 60 格精密分秒游标刻度
    for (let i = 0; i < 60; i++) {
      const a = (i / 60) * Math.PI * 2 - Math.PI * 0.5;
      const major = i % 5 === 0;
      const r0 = rMax * (major ? 0.882 : 0.892), r1 = rMax * (major ? 0.944 : 0.922);
      ctx.strokeStyle = major ? '#fff0b8' : 'rgba(218,168,72,0.78)';
      ctx.lineWidth = major ? 2.6 : 1.1;
      ctx.beginPath();
      ctx.moveTo(c + Math.cos(a) * r0, c + Math.sin(a) * r0);
      ctx.lineTo(c + Math.cos(a) * r1, c + Math.sin(a) * r1);
      ctx.stroke();
    }

    // 12 处外圈哥特尖拱顶饰 + 4 主方位八芒星与红宝石眼
    for (let i = 0; i < 12; i++) {
      const a = (i / 12) * Math.PI * 2 - Math.PI * 0.5;
      const cardinal = i % 3 === 0;
      const px = c + Math.cos(a) * rMax * 0.955, py = c + Math.sin(a) * rMax * 0.955;
      ctx.save(); ctx.translate(px, py); ctx.rotate(a + Math.PI * 0.5);
      const s = cardinal ? 11.5 : 6.4;
      ctx.beginPath();
      ctx.moveTo(0, -s * 1.15); ctx.lineTo(s * 0.62, 0); ctx.lineTo(0, s * 0.72); ctx.lineTo(-s * 0.62, 0);
      ctx.closePath();
      ctx.fillStyle = cardinal ? '#fff4c4' : '#e0b04c'; ctx.fill();
      ctx.strokeStyle = '#24140c'; ctx.lineWidth = 1.6; ctx.stroke();
      if (cardinal) {
        ctx.beginPath(); ctx.moveTo(-s * 0.95, 0); ctx.lineTo(s * 0.95, 0);
        ctx.strokeStyle = '#ffe59c'; ctx.lineWidth = 1.8; ctx.stroke();
        ctx.beginPath(); ctx.arc(0, -s * 0.14, 3.2, 0, Math.PI * 2);
        ctx.fillStyle = '#d43646'; ctx.fill();
      }
      ctx.restore();
    }

    // 12 枚纯矢量衬线罗马数字 XII..XI（深曜石描边 + 熔金亮芯）
    const romans = ['XII', 'I', 'II', 'III', 'IV', 'V', 'VI', 'VII', 'VIII', 'IX', 'X', 'XI'];
    for (let i = 0; i < 12; i++) {
      const a = (i / 12) * Math.PI * 2 - Math.PI * 0.5;
      const rx = c + Math.cos(a) * rMax * 0.782, ry = c + Math.sin(a) * rMax * 0.782;
      ctx.save(); ctx.translate(rx, ry); ctx.rotate(a + Math.PI * 0.5);
      const numSize = i % 3 === 0 ? 31 : 25;
      ctx.beginPath(); drawVectorRoman(ctx, romans[i], numSize);
      ctx.lineCap = 'round';
      ctx.strokeStyle = 'rgba(10,6,12,0.94)'; ctx.lineWidth = 6.2; ctx.stroke();
      ctx.strokeStyle = i % 3 === 0 ? '#fff4c8' : '#f5c85c'; ctx.lineWidth = i % 3 === 0 ? 2.8 : 2.3; ctx.stroke();
      ctx.restore();
    }
  } else if (kind === 'chrono-gears') {
    // 镂空 32 齿外圈黄铜主齿轮
    drawSpokedGear(ctx, c, c, rMax * 0.97, rMax * 0.89, rMax * 0.79, 32, 0, {
      toothFill: '#c9983a', outline: '#23160d', hi: '#ffe494', jewel: '#d43646',
    });
    // 3 枚 120° 偏心行星小齿轮（五辐镂空 + 红宝石轴眼）
    for (let i = 0; i < 3; i++) {
      const a = i * ((Math.PI * 2) / 3) - Math.PI * 0.5;
      const gx = c + Math.cos(a) * rMax * 0.49, gy = c + Math.sin(a) * rMax * 0.49;
      drawSpokedGear(ctx, gx, gy, rMax * 0.29, rMax * 0.24, rMax * 0.19, 14, 5, {
        toothFill: '#dba845', outline: '#24150c', hi: '#fff0be', jewel: '#d93848',
      });
    }
    // 连接内齿圈的三根精雕表桥
    for (let i = 0; i < 3; i++) {
      const a = i * ((Math.PI * 2) / 3) + Math.PI / 6;
      ctx.beginPath();
      ctx.moveTo(c + Math.cos(a) * rMax * 0.26, c + Math.sin(a) * rMax * 0.26);
      ctx.lineTo(c + Math.cos(a) * rMax * 0.79, c + Math.sin(a) * rMax * 0.79);
      ctx.strokeStyle = '#24150c'; ctx.lineWidth = 7.2; ctx.lineCap = 'round'; ctx.stroke();
      ctx.strokeStyle = '#9c7128'; ctx.lineWidth = 3.6; ctx.stroke();
    }
    // 中心 16 齿擒纵星轮
    drawSpokedGear(ctx, c, c, rMax * 0.28, rMax * 0.21, rMax * 0.15, 16, 4, {
      toothFill: '#e8b954', outline: '#20120a', hi: '#fff4cc', jewel: '#e04250',
    });
  } else if (kind === 'chrono-hand-hour') {
    // 镂空哥特花纹时针（沿 -Y 轴为 12 点方向）
    ctx.save(); ctx.translate(c, c);
    // 配重尾翼
    ctx.beginPath();
    ctx.moveTo(0, rMax * 0.18); ctx.lineTo(-9, rMax * 0.10); ctx.lineTo(0, rMax * 0.03); ctx.lineTo(9, rMax * 0.10);
    ctx.closePath();
    ctx.strokeStyle = '#1b0f0c'; ctx.lineWidth = 4.2; ctx.stroke();
    ctx.fillStyle = '#d4a038'; ctx.fill();
    // 针身 + 菱形镂空剑尖
    ctx.beginPath();
    ctx.moveTo(0, -rMax * 0.56);
    ctx.lineTo(13, -rMax * 0.34); ctx.lineTo(6.5, -rMax * 0.26); ctx.lineTo(5.5, 0);
    ctx.lineTo(-5.5, 0); ctx.lineTo(-6.5, -rMax * 0.26); ctx.lineTo(-13, -rMax * 0.34);
    ctx.closePath();
    ctx.strokeStyle = '#1b0f0c'; ctx.lineWidth = 5.4; ctx.stroke();
    ctx.fillStyle = '#f2c152'; ctx.fill();
    ctx.beginPath();
    ctx.moveTo(0, -rMax * 0.45); ctx.lineTo(5.2, -rMax * 0.33); ctx.lineTo(0, -rMax * 0.24); ctx.lineTo(-5.2, -rMax * 0.33);
    ctx.closePath();
    ctx.fillStyle = '#1b0f0c'; ctx.fill();
    ctx.beginPath(); ctx.moveTo(0, -rMax * 0.54); ctx.lineTo(0, -rMax * 0.06);
    ctx.strokeStyle = '#fff5cf'; ctx.lineWidth = 1.9; ctx.stroke();
    ctx.beginPath(); ctx.arc(0, 0, 12, 0, Math.PI * 2);
    ctx.fillStyle = '#24140e'; ctx.fill();
    ctx.strokeStyle = '#f5c85c'; ctx.lineWidth = 2.8; ctx.stroke();
    ctx.restore();
  } else if (kind === 'chrono-hand-min') {
    // 宝玑细长镂空分秒针（带月牙镂眼与赤金剑尖）
    ctx.save(); ctx.translate(c, c);
    // 配重星环尾
    ctx.beginPath(); ctx.arc(0, rMax * 0.21, 10, 0, Math.PI * 2);
    ctx.strokeStyle = '#1b0f0c'; ctx.lineWidth = 5.2; ctx.stroke();
    ctx.strokeStyle = '#ffe59c'; ctx.lineWidth = 2.2; ctx.stroke();
    ctx.beginPath(); ctx.moveTo(0, rMax * 0.16); ctx.lineTo(0, -rMax * 0.85);
    ctx.strokeStyle = '#1b0f0c'; ctx.lineWidth = 7.4; ctx.lineCap = 'round'; ctx.stroke();
    ctx.strokeStyle = '#fff3c4'; ctx.lineWidth = 3.2; ctx.stroke();
    // 宝玑镂空圆眼
    ctx.beginPath(); ctx.arc(0, -rMax * 0.62, 11.5, 0, Math.PI * 2);
    ctx.strokeStyle = '#1b0f0c'; ctx.lineWidth = 5.6; ctx.stroke();
    ctx.strokeStyle = '#f5c85c'; ctx.lineWidth = 2.8; ctx.stroke();
    ctx.beginPath(); ctx.arc(0, -rMax * 0.62, 5.2, 0, Math.PI * 2);
    ctx.fillStyle = '#1b0f0c'; ctx.fill();
    // 针尖红宝石菱标
    ctx.beginPath();
    ctx.moveTo(0, -rMax * 0.89); ctx.lineTo(5.6, -rMax * 0.78); ctx.lineTo(0, -rMax * 0.72); ctx.lineTo(-5.6, -rMax * 0.78);
    ctx.closePath();
    ctx.fillStyle = '#e04250'; ctx.fill();
    ctx.strokeStyle = '#fff4c4'; ctx.lineWidth = 1.4; ctx.stroke();
    // 中心红宝石枢轴
    ctx.beginPath(); ctx.arc(0, 0, 7.5, 0, Math.PI * 2);
    ctx.fillStyle = '#d93848'; ctx.fill();
    ctx.strokeStyle = '#fff4c4'; ctx.lineWidth = 1.8; ctx.stroke();
    ctx.restore();
  } else if (kind === 'repel') {
    // 八曜风障弹反阵：0..0.70 * rMax 完全透明，双开时绝不遮挡内圈 3.48m 星晷表盘！
    const outerHalo = ctx.createRadialGradient(c, c, rMax * 0.69, c, c, rMax);
    outerHalo.addColorStop(0, 'rgba(4,28,30,0)');
    outerHalo.addColorStop(0.22, 'rgba(6,38,40,0.44)');
    outerHalo.addColorStop(0.68, 'rgba(45,212,191,0.28)');
    outerHalo.addColorStop(0.88, 'rgba(204,255,244,0.42)');
    outerHalo.addColorStop(1, 'rgba(45,212,191,0)');
    ctx.fillStyle = outerHalo; ctx.fillRect(0, 0, size, size);

    // 深碧玉结界底衬环（0.73..0.91 * rMax）
    ctx.strokeStyle = 'rgba(4,26,28,0.72)';
    ctx.lineWidth = rMax * 0.175;
    ctx.beginPath(); ctx.arc(c, c, rMax * 0.822, 0, Math.PI * 2); ctx.stroke();

    // 双层棱镜边线与精密风系符文刻度
    const repelRings = [
      [0.922, 4.4, '#051f22'], [0.922, 2.2, '#b8fff0'],
      [0.888, 3.6, '#051f22'], [0.888, 1.7, '#2dd4bf'],
      [0.752, 3.8, '#051f22'], [0.752, 1.8, '#5bf0d2'],
      [0.728, 4.0, '#051f22'], [0.728, 2.0, '#d4fff4'],
    ];
    for (const [rf, lw, col] of repelRings) {
      ctx.strokeStyle = col; ctx.lineWidth = lw;
      ctx.beginPath(); ctx.arc(c, c, rMax * rf, 0, Math.PI * 2); ctx.stroke();
    }
    for (let i = 0; i < 32; i++) {
      const a = (i / 32) * Math.PI * 2;
      const major = i % 4 === 0;
      const r0 = rMax * (major ? 0.74 : 0.76), r1 = rMax * (major ? 0.90 : 0.81);
      ctx.strokeStyle = major ? '#e4fff8' : 'rgba(91,240,210,0.72)';
      ctx.lineWidth = major ? 2.4 : 1.3;
      ctx.beginPath();
      ctx.moveTo(c + Math.cos(a) * r0, c + Math.sin(a) * r0);
      ctx.lineTo(c + Math.cos(a) * r1, c + Math.sin(a) * r1);
      ctx.stroke();
    }
    // 8 段双八角星弦弧与向外弹反双翼箭徽
    for (let i = 0; i < 8; i++) {
      const a = (i / 8) * Math.PI * 2;
      const aNext = ((i + 1) / 8) * Math.PI * 2;
      const x1 = c + Math.cos(a) * rMax * 0.895, y1 = c + Math.sin(a) * rMax * 0.895;
      const xm = c + Math.cos((a + aNext) * 0.5) * rMax * 0.752, ym = c + Math.sin((a + aNext) * 0.5) * rMax * 0.752;
      const x2 = c + Math.cos(aNext) * rMax * 0.895, y2 = c + Math.sin(aNext) * rMax * 0.895;
      ctx.beginPath(); ctx.moveTo(x1, y1); ctx.lineTo(xm, ym); ctx.lineTo(x2, y2);
      ctx.strokeStyle = 'rgba(5,28,30,0.72)'; ctx.lineWidth = 4.0; ctx.stroke();
      ctx.strokeStyle = '#6cf4da'; ctx.lineWidth = 1.9; ctx.stroke();

      // 朝外双翼弹反箭徽
      ctx.save();
      ctx.translate(c + Math.cos(a) * rMax * 0.842, c + Math.sin(a) * rMax * 0.842);
      ctx.rotate(a + Math.PI * 0.5);
      for (const [oy, sc, col] of [[-12, 1.0, '#e8fff9'], [1, 0.72, '#2dd4bf']]) {
        ctx.beginPath();
        ctx.moveTo(-14 * sc, oy + 11 * sc);
        ctx.lineTo(0, oy - 7 * sc);
        ctx.lineTo(14 * sc, oy + 11 * sc);
        ctx.strokeStyle = '#062426'; ctx.lineWidth = 4.8 * sc; ctx.lineCap = 'round'; ctx.stroke();
        ctx.strokeStyle = col; ctx.lineWidth = 2.4 * sc; ctx.stroke();
      }
      ctx.restore();
    }
    // 8 枚间隔棱镜菱晶
    for (let i = 0; i < 8; i++) {
      const a = (i / 8) * Math.PI * 2 + Math.PI / 8;
      ctx.save();
      ctx.translate(c + Math.cos(a) * rMax * 0.822, c + Math.sin(a) * rMax * 0.822);
      ctx.rotate(a + Math.PI * 0.25);
      ctx.fillStyle = '#062426'; ctx.fillRect(-6.2, -6.2, 12.4, 12.4);
      ctx.fillStyle = '#c8fff2'; ctx.fillRect(-3.6, -3.6, 7.2, 7.2);
      ctx.restore();
    }
  } else if (kind === 'repel-vortex') {
    // 反向旋转的 8 道 36 段余弦收尖风切镰刃（严格留在 0.74..0.98 * rMax）
    for (let arm = 0; arm < 8; arm++) {
      const base = (arm / 8) * Math.PI * 2;
      for (let s = 0; s < 36; s++) {
        const t0 = s / 36, t1 = (s + 1) / 36;
        const env = Math.sin(Math.PI * t0);
        if (env < 0.04) continue;
        const r0 = rMax * (0.75 + 0.21 * t0), r1 = rMax * (0.75 + 0.21 * t1);
        const a0 = base + t0 * 0.66, a1 = base + t1 * 0.66;
        ctx.beginPath();
        ctx.moveTo(c + Math.cos(a0) * r0, c + Math.sin(a0) * r0);
        ctx.lineTo(c + Math.cos(a1) * r1, c + Math.sin(a1) * r1);
        ctx.lineCap = 'round';
        ctx.strokeStyle = `rgba(6,36,38,${(0.46 * env).toFixed(3)})`;
        ctx.lineWidth = 2.0 + 7.2 * env; ctx.stroke();
        ctx.strokeStyle = t0 > 0.55
          ? `rgba(232,255,249,${(0.92 * env).toFixed(3)})`
          : `rgba(45,212,191,${(0.84 * env).toFixed(3)})`;
        ctx.lineWidth = 1.1 + 3.8 * env; ctx.stroke();
      }
    }
  } else if (kind === 'repel-ribbon') {
    const w = canvas.width, h = canvas.height;
    for (let x = 0; x < w; x += 2) {
      const u = x / w;
      const env = Math.pow(Math.sin(Math.PI * u), 0.72) * (0.3 + 0.7 * u);
      const yMid = h * (0.54 - 0.08 * Math.sin(u * Math.PI));
      const half = Math.max(1.5, h * 0.42 * env);
      const grad = ctx.createLinearGradient(0, yMid - half, 0, yMid + half);
      grad.addColorStop(0, 'rgba(20,184,166,0)');
      grad.addColorStop(0.35, `rgba(45,212,191,${(0.44 * env).toFixed(3)})`);
      grad.addColorStop(0.58, `rgba(232,255,249,${(0.96 * env).toFixed(3)})`);
      grad.addColorStop(0.82, `rgba(45,212,191,${(0.42 * env).toFixed(3)})`);
      grad.addColorStop(1, 'rgba(20,184,166,0)');
      ctx.fillStyle = grad; ctx.fillRect(x, yMid - half, 3, half * 2);
    }
    ctx.strokeStyle = 'rgba(240,255,252,0.92)'; ctx.lineWidth = 2.2; ctx.lineCap = 'round';
    ctx.beginPath(); ctx.moveTo(w * 0.14, h * 0.56); ctx.lineTo(w * 0.94, h * 0.50); ctx.stroke();
  } else if (kind === 'charm') {
    const wash = ctx.createRadialGradient(c, c, rMax * 0.44, c, c, rMax);
    wash.addColorStop(0, 'rgba(217,70,239,0)');
    wash.addColorStop(0.58, 'rgba(217,70,239,0.26)');
    wash.addColorStop(0.76, 'rgba(244,158,255,0.88)');
    wash.addColorStop(0.92, 'rgba(192,38,211,0.34)');
    wash.addColorStop(1, 'rgba(217,70,239,0)');
    ctx.fillStyle = wash; ctx.fillRect(0, 0, size, size);
    ctx.strokeStyle = '#d946ef';
    ctx.lineWidth = 6.2;
    ctx.beginPath(); ctx.arc(c, c, rMax * 0.76, 0, Math.PI * 2); ctx.stroke();
    for (let i = 0; i < 3; i++) {
      const a = i * (Math.PI * 2 / 3) - Math.PI * 0.5;
      const mx = c + Math.cos(a) * rMax * 0.76, my = c + Math.sin(a) * rMax * 0.76;
      ctx.save(); ctx.translate(mx, my); ctx.rotate(a + Math.PI * 0.25);
      ctx.fillStyle = 'rgba(253,220,255,0.96)';
      ctx.fillRect(-6, -6, 12, 12);
      ctx.restore();
    }
  } else {
    return null;
  }
  const tex = new THREE.CanvasTexture(canvas);
  if ('SRGBColorSpace' in THREE) tex.colorSpace = THREE.SRGBColorSpace;
  tex.needsUpdate = true;
  heroBuffAuraTextures.set(kind, tex);
  return tex;
}

/** 原地切换敌人魅惑背叛者光环，尊重剖切面、虚化透明度与独立材质释放。 */
function toggleCharmHalo(entry, active, scene, seconds = 0) {
  const g = entry?.g;
  if (!g) return;
  const cur = g.getObjectByName('charmTraitorHalo');
  if (active && !cur) {
    scene.geo ??= {};
    const tex = getHeroBuffAuraTexture(THREE, 'charm');
    const geo = tex
      ? (scene.geo.charmHaloPlane ??= new THREE.PlaneGeometry(1.52, 1.52))
      : (scene.geo.charmHaloTorus ??= new THREE.TorusGeometry(0.68, 0.055, 6, 28));
    const clips = scene.clip ? { clippingPlanes: [scene.clip] } : {};
    const mat = new THREE.MeshBasicMaterial({
      ...(tex ? { map: tex, color: 0xffffff } : { color: 0xd946ef }),
      transparent: true, opacity: 0.9, depthWrite: false, side: THREE.DoubleSide, ...clips,
    });
    const halo = new THREE.Mesh(geo, mat);
    halo.name = 'charmTraitorHalo';
    halo.rotation.x = -Math.PI / 2;
    const e = entry.e;
    const baseY = e?.boss ? 2.35 : (e?.elite || e?.archetype === 'shieldbearer' ? 1.85 : 1.48);
    halo.position.y = baseY;
    halo.renderOrder = 6;
    halo.userData.baseY = baseY;
    halo.userData.baseOpacity = 0.9;
    halo.userData.ownMaterial = mat;
    g.add(halo);
    if (entry.ghostOpacity != null) {
      mat.opacity = halo.userData.baseOpacity * entry.ghostOpacity;
    }
    return halo;
  }
  if (!active && cur) {
    const data = cur.userData ?? {};
    if (data.ghostMaterials) {
      for (const m of [data.ghostMaterials].flat()) m?.dispose?.();
      if (data.sharedMaterial) cur.material = data.sharedMaterial;
      delete data.ghostMaterials; delete data.sharedMaterial; delete data.ghostFaded;
    }
    const ownMat = data.ownMaterial ?? cur.material;
    ownMat?.dispose?.();
    delete data.ownMaterial;
    cur.removeFromParent();
    return null;
  }
  if (active && cur) {
    const data = cur.userData ?? {};
    const bodyY = g.userData?.bodyRoot?.position?.y ?? 0;
    const baseY = data.baseY ?? 1.48;
    cur.position.y = baseY + bodyY * 0.6 + Math.sin(seconds * 4.2) * 0.06;
    cur.rotation.z = seconds * 1.9;
    cur.scale.setScalar(1 + 0.07 * Math.sin(seconds * 5.0));
    if (!data.ghostFaded && cur.material) {
      const fade = entry.ghostOpacity ?? 1;
      cur.material.opacity = (data.baseOpacity ?? 0.9) * fade * (0.86 + 0.14 * Math.sin(seconds * 6.0));
    }
    return cur;
  }
  return null;
}

/** 构造暗红黑衬底、双反向旋转绯红环、四向呼吸尖角与切换冲击波环组成的移动端高对比锁定光环。 */
export function buildLockReticle(THREE, clipPlane) {
  const clips = clipPlane ? { clippingPlanes: [clipPlane] } : {};
  const group = new THREE.Group();
  group.name = 'touchLockReticle';
  group.visible = false;

  const outerTex = getLockReticleTexture(THREE, 'outer');
  const outerGeo = outerTex ? new THREE.PlaneGeometry(2.38, 2.38) : new THREE.RingGeometry(0.95, 1.13, 48);
  const outerMat = new THREE.MeshBasicMaterial({
    ...(outerTex ? { map: outerTex, color: 0xffffff } : { color: 0xff2436 }),
    transparent: true, opacity: 0.96, depthWrite: false, side: THREE.DoubleSide, ...clips,
  });
  const outerRing = new THREE.Mesh(outerGeo, outerMat);
  outerRing.name = 'lockReticleOuter';
  outerRing.rotation.x = -Math.PI / 2;
  outerRing.position.y = 0.005;
  outerRing.renderOrder = 6;
  outerRing.userData.baseOpacity = 0.96;

  const innerTex = getLockReticleTexture(THREE, 'inner');
  const innerGeo = innerTex ? new THREE.PlaneGeometry(1.88, 1.88) : new THREE.RingGeometry(0.67, 0.78, 36);
  const innerMat = new THREE.MeshBasicMaterial({
    ...(innerTex ? { map: innerTex, color: 0xffffff } : { color: 0xff4838 }),
    transparent: true, opacity: 0.9, depthWrite: false, side: THREE.DoubleSide, ...clips,
  });
  const innerRing = new THREE.Mesh(innerGeo, innerMat);
  innerRing.name = 'lockReticleInner';
  innerRing.rotation.x = -Math.PI / 2;
  innerRing.position.y = 0.008;
  innerRing.renderOrder = 6;
  innerRing.userData.baseOpacity = 0.9;

  const chevrons = new THREE.Group();
  chevrons.name = 'lockReticleChevrons';
  chevrons.position.y = 0.014;
  const backShape = new THREE.Shape();
  backShape.moveTo(0, 0.23);
  backShape.lineTo(0.19, -0.04);
  backShape.lineTo(0.095, -0.08);
  backShape.lineTo(0, 0.035);
  backShape.lineTo(-0.095, -0.08);
  backShape.lineTo(-0.19, -0.04);
  backShape.closePath();
  const chevronBackGeo = new THREE.ShapeGeometry(backShape);
  chevronBackGeo.rotateX(-Math.PI / 2);
  const chevronBackMat = new THREE.MeshBasicMaterial({
    color: 0x260408, transparent: true, opacity: 0.68, depthWrite: false, side: THREE.DoubleSide, ...clips,
  });
  chevronBackMat.userData.baseOpacity = 0.68;
  const shape = new THREE.Shape();
  shape.moveTo(0, 0.195);
  shape.lineTo(0.155, -0.02);
  shape.lineTo(0.08, -0.05);
  shape.lineTo(0, 0.06);
  shape.lineTo(-0.08, -0.05);
  shape.lineTo(-0.155, -0.02);
  shape.closePath();
  const chevronGeo = new THREE.ShapeGeometry(shape);
  chevronGeo.rotateX(-Math.PI / 2);
  const chevronMat = new THREE.MeshBasicMaterial({
    color: 0xff2a3a, transparent: true, opacity: 0.96, depthWrite: false, side: THREE.DoubleSide, ...clips,
  });
  for (let i = 0; i < 4; i++) {
    const angle = i * (Math.PI * 0.5) + Math.PI * 0.25;
    const dist = 1.02;
    const back = new THREE.Mesh(chevronBackGeo, chevronBackMat);
    back.position.set(Math.sin(angle) * dist, -0.002, Math.cos(angle) * dist);
    back.rotation.y = angle;
    back.renderOrder = 6;
    const arrow = new THREE.Mesh(chevronGeo, chevronMat);
    arrow.position.set(Math.sin(angle) * dist, 0, Math.cos(angle) * dist);
    arrow.rotation.y = angle;
    arrow.renderOrder = 7;
    chevrons.add(back, arrow);
  }
  const pulseTex = getLockReticleTexture(THREE, 'pulse');
  const pulseGeo = pulseTex ? new THREE.PlaneGeometry(2.5, 2.5) : new THREE.RingGeometry(0.88, 1.06, 48);
  const pulseMat = new THREE.MeshBasicMaterial({
    ...(pulseTex ? { map: pulseTex, color: 0xffffff } : { color: 0xff5a5e }),
    transparent: true, opacity: 0, depthWrite: false, side: THREE.DoubleSide, ...clips,
  });
  const pulseRing = new THREE.Mesh(pulseGeo, pulseMat);
  pulseRing.name = 'lockReticlePulse';
  pulseRing.rotation.x = -Math.PI / 2;
  pulseRing.position.y = 0.011;
  pulseRing.renderOrder = 8;
  pulseRing.visible = false;
  pulseRing.userData.baseOpacity = 0.92;

  chevrons.userData.baseOpacity = 0.96;
  group.add(outerRing, innerRing, pulseRing, chevrons);
  group.userData = { outerRing, innerRing, pulseRing, chevrons, chevronGeo, chevronMat, chevronBackGeo, chevronBackMat };
  return group;
}

/** 楼层表：高度、编号、名称与统一配色（楼板、脚下圈、HUD 共用）。 */
export const FLOORS=[
  {z:8,code:'3F',name:'三层',color:0xd9c58f,wall:0x8a7a52,css:'#c9a94f'},
  {z:4,code:'2F',name:'二层',color:0xd9c58f,wall:0x8a7a52,css:'#c9a94f'},
  {z:2,code:'1.5F',name:'中段',color:0xc7be97,wall:0x767862,css:'#aeb07a'},
  {z:0,code:'1F',name:'地面',color:0xb6bca8,wall:0x66776b,css:'#8d9a80'},
  {z:-4,code:'B1',name:'地下',color:0x6f9a9b,wall:0x4c6a6c,css:'#4f8a8d'}
];
/** 七大源系法术、刀光与共鸣共用光效色。 */
export const ELEMENT_COLORS={fire:0xff8a36,wind:0x79d9cf,lightning:0xccb5ff,ice:0x8edfff,plant:0x8ac85e,space:0x7692ff,shadow:0xab65c9};
/** 三阶试炼分别使用赤砂、幽青和墨金材质与雾色。 */
export const THEMES=THEME_PALETTES;
const STAIR_COLOR=0xe0bf4a, ROOF_COLOR=0x52695f, CLIP_ABOVE=3.3;
const gripEuler=new THREE.Euler(),gripQuaternion=new THREE.Quaternion();

/** 远端只播放已收到的模拟时间，断流时的外推年龄与播放游标分开累计。 */
function advanceRemoteClock(clock, dt) {
  if (clock.pending) {
    const extra = Math.min(.08, Math.max(0,clock.pending-1)/30 + Math.max(0,clock.quiet-.07));
    clock.delay += ((.06+extra)-clock.delay)*(extra ? .75 : .15);
    clock.quiet=0; clock.pending=0;
  }
  const lead=clock.latest-clock.play;
  const error=lead+clock.quiet-clock.delay;
  const rate=Math.max(.75,Math.min(1.6,1+error*3.8));
  const played=Math.min(lead,dt*rate);
  clock.play+=played;
  clock.coast=played>=lead ? Math.min(.38,clock.coast+Math.max(0,dt-played/rate)) : 0;
  clock.quiet+=dt;
}

function syncSwordSocket(sword,body,socket){
  const p=socket?.position;
  if(Array.isArray(p)&&p.length===3)sword.position.fromArray(p);
  else if(p?.x!=null&&p.y!=null&&p.z!=null)sword.position.copy(p);
  else sword.position.set(socket?.x??.34,socket?.y??.68,socket?.z??.22);
  sword.position.applyQuaternion(body.quaternion).add(body.position);
  sword.quaternion.copy(body.quaternion);
  const q=socket?.quaternion,r=socket?.rotation;
  if(q){
    if(Array.isArray(q))gripQuaternion.fromArray(q);
    else gripQuaternion.set(q.x,q.y,q.z,q.w);
    sword.quaternion.multiply(gripQuaternion);
  }else if(r||socket?.rx!==undefined||socket?.ry!==undefined||socket?.rz!==undefined){
    gripEuler.set(r?.x??r?.[0]??socket.rx??0,r?.y??r?.[1]??socket.ry??0,r?.z??r?.[2]??socket.rz??0,r?.order??'XYZ');
    sword.quaternion.multiply(gripQuaternion.setFromEuler(gripEuler));
  }
}

function trimDewBase(g){
  const data=g.userData;
  // 新版 prop-dew-bud.glb 已清除方形底板并居中接地，仅保留贴地呼吸光晕。
  const geometry=new THREE.RingGeometry(.10,.96,40,4);
  const positions=geometry.attributes.position,colors=[];
  for(let i=0;i<positions.count;i++){
    const radius=Math.hypot(positions.getX(i),positions.getY(i));
    const t=THREE.MathUtils.clamp((radius-.10)/.86,0,1);
    colors.push(1,1,1,Math.sin(Math.PI*t)**2);
  }
  geometry.setAttribute('color',new THREE.Float32BufferAttribute(colors,4));
  const halo=new THREE.Mesh(geometry,new THREE.MeshBasicMaterial({
    color:0x8af5e2,vertexColors:true,transparent:true,opacity:.28,depthWrite:false
  }));
  halo.rotation.x=-Math.PI/2;halo.position.y=.032;
  g.add(halo);data.dewGroundHalo=halo;
  data.dewBaseTrimmed=true;
}

/** 按高度取所在楼层；以楼梯中点切换，避免在楼梯上来回跳。 */
export const floorOf=(z=0)=>z<=-2?-4:z<=1?0:z<=3?2:z<=6?4:8;
export const floorMeta=level=>FLOORS.find(f=>f.z===level)||FLOORS.find(f=>f.z===0);
/** 按墙体底高归属楼层，防止门楣/窗楣（z1=level+2.5）被错分到上一层。 */
export const wallFloor=w=>w.z1<-.1?-4:w.z1<3.9?0:w.z1<7.9?4:8;

/**
 * 计算玩家的楼层状态，供渲染与 HUD 共用。
 * covered：头顶有楼板/屋顶/地层覆盖（即“在室内”），决定是否剖切。
 * nearStructure：是否在建筑外扩 1.5m 范围内，确保站在门口或露台时保持剖切激活。
 */
export function floorInfo(space,p){
  if(!space||!p)return null;
  const all=surfaces(space),hasMid=all.some(s=>s.zEnd===undefined&&Math.abs(s.z-2)<.4);
  const rawLevel=floorOf(p.z),level=!hasMid&&rawLevel===2?(p.z>=2?4:0):rawLevel;
  const stair=all.find(s=>s.zEnd!==undefined&&inside(p,s.rect)&&Math.abs(heightAt(s,p.x,p.y)-p.z)<.6);
  const overhead=all.some(s=>s.zEnd===undefined&&s.z>p.z+1&&inside(p,s.rect));
  const underTerrain=p.z<-1&&!space.structures.some(s=>s.terrainHoles.some(h=>inside(p,h)));
  const inOpenBasin=all.some(s=>s.zEnd===undefined&&visibilityView.isOpenBasinSurface(s)&&Math.abs(s.z-p.z)<1.2&&inside(p,s.rect));
  const nearStructure=space.structures.some(s=>inside(p,s.bounds,-5.0));
  const levels=[...new Set(space.structures.flatMap(s=>s.surfaces.filter(f=>f.walkable&&f.zEnd===undefined).map(f=>floorOf(f.z))))].sort((a,b)=>b-a);
  return {level,stair:stair?{from:floorOf(Math.min(stair.z,stair.zEnd)),to:floorOf(Math.max(stair.z,stair.zEnd))}:null,covered:overhead||underTerrain,underground:level===-4&&(overhead||underTerrain||!inOpenBasin),nearStructure,levels};
}

/** 仅从真实连接生成引导，端点坐标随建筑平移，不凭楼层猜测出口。 */
export function routeMarkers(structure){
  const labels={upstairs:['大厅 ↓','二层 ↑'],downstairs:['大厅 ↑','地下 ↓'],'exit-stairs':['野外 ↑','地下 ↓'],'terrace-door':['露台','观察室'],'tunnel-door':['出口 →','设备间 ←']};
  return (structure.links||[]).flatMap(link=>{
    const suffix=link.id.split(':').at(-1);
    let pair=labels[suffix];
    if(!pair&&(link.kind==='stair'||link.kind==='lift'||/(?:flight|outbound|return|descent|updraft)/.test(suffix))){
      pair=[link.start,link.end].map((p,i)=>{
        const goal=i?link.start:link.end;
        return floorMeta(floorOf(goal.z)).name+(goal.z>p.z?' ↑':' ↓');
      });
    }
    if(!pair)return [];
    return [link.start,link.end].map((p,i)=>({...p,text:pair[i]}));
  });
}

export class LayerScene extends WorldScene {
  constructor(canvas){
    super(canvas);
    if (this.renderer) {
      try {
        this.initializeLayers();
      } catch {
        this.dispose();
        this.enterTextMode();
      }
    }
    // 冻结入口等待首次连接后才挂载 HUD，暂存这段期间的模式与存盘通知。
    const win = canvas?.ownerDocument?.defaultView;
    this.motionPreference = win?.matchMedia?.('(prefers-reduced-motion: reduce)');
    if (win) {
      const pending = new Map();
      const events = ['ashwood:sim-mode','ashwood:persistence-warning','ashwood:archive-conflict','ashwood:archive-open'];
      const remember = event => {
        if (event.type === 'ashwood:sim-mode') pending.clear();
        pending.set(event.type, event);
      };
      for (const type of events) win.addEventListener(type, remember);
      this.takeStartupNotices = () => {
        for (const type of events) win.removeEventListener(type, remember);
        const notices = [...pending.values()];
        pending.clear();
        return notices;
      };
    }
  }
  initializeLayers(){
    this._budgetDriverToken = Symbol('LayerSceneBudget');
    void import('./model-budget-queue.mjs').then(mod => {
      if (this.disposed) return;
      this._modelBudget = mod;
      mod.setModelBudgetFrameDriver(this._budgetDriverToken, true, this.renderer, () => ({
        renderer: this.renderer,
        camera: this.camera,
        scene: this.scene,
        heroScene: this.heroScene,
        postTarget: this.postPipeline && this.postPipeline.quality !== 'low'
          ? this.postPipeline.composer?.renderTarget1 : null,
      }));
    }).catch(() => {});
    this.renderer.shadowMap.enabled=false;
    this.renderer.toneMapping=THREE.ACESFilmicToneMapping;this.renderer.toneMappingExposure=1.02;
    this.preferredQuality = this.readStoredQuality() ?? (this.softwareRenderer || this.lowEndGpu ? 'low' : this.renderProfile?.defaultQuality ?? 'high');
    if (this.renderProfile?.isMobile) this.setRenderQuality(this.preferredQuality, { persist: false });
    else {
      this.renderer.setPixelRatio((this.softwareRenderer || this.lowEndGpu) ? 1 : Math.min(globalThis.devicePixelRatio || 1, 1.25));
      this.resize();
    }
    this.structureGroup=new THREE.Group();this.scene.add(this.structureGroup);
    this.surfaceMeshes=[];this.wallMeshes=[];this.decorGroups=[];this.dynamic=new Map();this.spellMeshes=new Map();this.structureKey='';this.labels=[];
    this.geo.decorColumn=new THREE.CylinderGeometry(.5,.5,1,8);
    this.geo.decorRing=new THREE.TorusGeometry(.5,.04,4,24);
    this.camera.far=200;this.camera.updateProjectionMatrix();
    this.skyColor=new THREE.Color(0xcbd2c1);this.caveColor=new THREE.Color(0x1d2725);
    this.scene.fog=new THREE.Fog(0xcbd2c1,70,120);
    this.scene.traverse(o=>{
      if(o.isDirectionalLight&&!o.name){o.color.setHex(0xffddae);o.intensity=2.0;}
      if(o.name==='fillLight'){o.color.setHex(0xc0d5d4);o.intensity=.53;}
      if(o.name==='rimLight'){o.color.setHex(0x9bc5d0);o.intensity=.76;}
    });
    this.initSkyController?.();
    // 剖切平面：只保留 y ≤ constant 的建筑几何；只作用于建筑材质，不切树木和角色。
    this.renderer.localClippingEnabled=true;this.renderer.autoClear=false;
    this.clip=new THREE.Plane(new THREE.Vector3(0,-1,0),10.5);this.structureMaterials=new Map();
    this.viewLevel=0;this.clipValue=10.5;this.info=null;this.blockedAim=null;this.heroVisualOffset=new THREE.Vector3();
    this.cachedGround=null;this.cachedBlockedAim=null;this.cachedGroundKey='';this.cachedGroundAt=0;
    // 跨层瞄准线与视线受阻环。
    this.aimLineGeo=new THREE.BufferGeometry().setFromPoints([new THREE.Vector3(),new THREE.Vector3()]);
    this.aimLine=new THREE.Line(this.aimLineGeo,new THREE.LineBasicMaterial({color:0xfffa00,transparent:true,opacity:.8,depthWrite:false}));
    this.aimLine.frustumCulled=false;
    this.aimLine.visible=false;this.scene.add(this.aimLine);
    this.blockMark=new THREE.Mesh(this.geo.circle,new THREE.MeshBasicMaterial({color:0xe05a47,transparent:true,opacity:.9,side:THREE.DoubleSide,depthWrite:false}));
    this.blockMark.rotation.x=-Math.PI/2;this.blockMark.visible=false;this.scene.add(this.blockMark);
    this.lockReticle=buildLockReticle(THREE,this.clip);this._lockReticleAlpha=0;this._lastLockPos=null;this._lastLockedId=null;this._lockAcquireTimer=0;this.scene.add(this.lockReticle);
    // 压暗层：覆盖建筑主楼区域（20.4×20.4），仅在室内压暗下层房间与楼梯井，不影响建筑外露天草地。
    this.dimPlane=new THREE.Mesh(new THREE.PlaneGeometry(20.4,20.4),new THREE.MeshBasicMaterial({color:0x0f1716,transparent:true,opacity:0,depthWrite:false}));
    this.dimPlane.rotation.x=-Math.PI/2;this.dimPlane.renderOrder=5;this.scene.add(this.dimPlane);
    // 角色单独成景：先画世界，再画“被遮挡的剪影”，最后画角色本体。
    this.scene.remove(this.hero);this.heroScene=new THREE.Scene();this.heroScene.add(this.hero);
    this.lightScene(this.heroScene,1.95);
    const key=new THREE.DirectionalLight(0xfff7df,1.8);key.position.set(-15,28,15);this.heroScene.add(key);
    const footRingTex=getFootRingTexture(THREE);
    const footRingGeo=footRingTex?new THREE.PlaneGeometry(2.08,2.08):new THREE.RingGeometry(.62,.84,40);
    this.footRing=new THREE.Mesh(footRingGeo,new THREE.MeshBasicMaterial({...(footRingTex?{map:footRingTex}:{}),color:floorMeta(2).color,transparent:true,opacity:.74,side:THREE.DoubleSide,depthWrite:false}));
    this.footRing.name='footRing';
    this.footRing.userData.hasDirectionalNotch=Boolean(footRingTex);
    this.footRing.userData.baseOpacity=.74;
    this.footRing.rotation.x=-Math.PI/2;this.footRing.position.y=.05;this.hero.add(this.footRing);
    this._chronoAuraAlpha=0;this._repelAuraAlpha=0;this._heroStealthOpacity=1;this._heroLevitateOffset=0;this._heroLevitateAppliedY=0;
    this.ghostScene=new THREE.Scene();
    this.ghostMaterial=new THREE.MeshBasicMaterial({color:0xfffa00,transparent:true,opacity:.55,depthWrite:false,depthFunc:THREE.GreaterDepth});
    if(!this.softwareRenderer){
      this.contacts=this.createWoodlandContact?.();
      this.contacts?.attach(this.hero);
    }
    this.rebuildHeroGhost();
    if(typeof window!=='undefined'&&this.renderer){this.initDust();this._initPostPipeline();}
  }
  restoreLayerContext() {
    if (this.postPipeline && this._postModules) {
      const { quality } = this.postPipeline;
      this.postPipeline.dispose();
      this.postPipeline = null;
      this._buildPostPipeline(quality);
    }
    this._modelBudget?.invalidateRendererTextures?.(this.renderer);
    this._vfxWarmedModes?.clear();
    this._vfxWarmingModes?.clear();
    this._vfxShadersWarmed = false;
    this.__vfxEngine?.invalidateShaders?.();
    const collect = this._modelBudget?.collectObjectTextures;
    if (typeof collect === 'function') {
      const restoredTextures = [];
      for (const root of [this.scene, this.heroScene, this.ghostScene]) {
        if (root) restoredTextures.push(...collect(root));
      }
      if (restoredTextures.length) {
        this._modelBudget.enqueueTexturePrewarm?.(restoredTextures, { priority: 95, renderer: this.renderer });
      }
    }
    const mode = this.postPipeline && this.postPipeline.quality !== 'low' ? 'hdr' : 'direct';
    void this.warmupVfxShaders?.({ mode });
  }
  initDust(){
    if(typeof window==='undefined'||!this.renderer||this.dust)return;
    const count=this.renderProfile?.dustCount ?? 144;
    const positions=new Float32Array(count*3),seeds=new Float32Array(count*3),colors=new Float32Array(count*3);
    const palette=[[1.0,0.89,0.56],[1.0,0.95,0.77],[0.55,0.94,0.79]];
    for(let i=0;i<count;i++){
      seeds[i*3]=(i*.61803398875%1)*32;
      seeds[i*3+1]=(i*.41421356237%1)*5;
      seeds[i*3+2]=(i*.73205080757%1)*32;
      const tone=palette[i%palette.length];
      colors[i*3]=tone[0];colors[i*3+1]=tone[1];colors[i*3+2]=tone[2];
    }
    const geometry=new THREE.BufferGeometry();
    geometry.setAttribute('position',new THREE.BufferAttribute(positions,3));
    geometry.setAttribute('color',new THREE.BufferAttribute(colors,3));
    const bokehTex=getDustBokehTexture(THREE);
    const baseOpacity=bokehTex?.58:.28;
    const mat=new THREE.PointsMaterial({
      color:0xffffff,vertexColors:true,...(bokehTex?{map:bokehTex,alphaTest:.01}:{}),
      size:bokehTex?.24:.045,transparent:true,opacity:baseOpacity,depthWrite:false,sizeAttenuation:true,
    });
    this.dust=new THREE.Points(geometry,mat);
    this.dust.name='ambientDust';this.dust.userData.seeds=seeds;this.dust.userData.baseOpacity=baseOpacity;
    this.dust.frustumCulled=false;this.dust.visible=false;this.scene.add(this.dust);
  }
  animateDust(seconds){
    if(!this.dust)return;
    this.dust.visible=Boolean(this.state?.world);if(!this.dust.visible)return;
    const attribute=this.dust.geometry.attributes.position,seeds=this.dust.userData.seeds;
    for(let i=0;i<attribute.count;i++){
      const b=i*3,phase=seeds[b]*1.7+seeds[b+2]*1.3;
      const x=seeds[b]+seconds*.09+Math.sin(seconds*.48+phase)*.45;
      const z=seeds[b+2]+seconds*.055+Math.cos(seconds*.42+phase*1.15)*.42;
      const y=seeds[b+1]+seconds*.05+Math.sin(seconds*.85+phase)*.22;
      attribute.setXYZ(i,((x-this.follow.x)%32+32)%32-16,((y%5)+5)%5+.25,((z-this.follow.z)%32+32)%32-16);
    }
    if(this.dust.material){
      const base=this.dust.userData.baseOpacity??.58;
      this.dust.material.opacity=base*(0.82+0.18*Math.sin(seconds*1.15));
    }
    this.dust.position.copy(this.follow);attribute.needsUpdate=true;
  }
  createTelegraph(entry){
    const group=new THREE.Group();group.name='enemyTelegraph';group.visible=false;
    if(entry.e.kind==='ranger'){
      const line=new THREE.Mesh(new THREE.BoxGeometry(.045,.045,1),new THREE.MeshBasicMaterial({color:0xff5b32,transparent:true,opacity:.9,depthWrite:false}));
      line.name='rangerAim';line.position.y=.9;group.add(line);group.userData.line=line;
    }else{
      const corridor=new THREE.Mesh(new THREE.PlaneGeometry(.9,3.15),new THREE.MeshBasicMaterial({color:0xf03c32,transparent:true,opacity:.24,side:THREE.DoubleSide,depthWrite:false}));
      corridor.name='rushCorridor';corridor.rotation.x=-Math.PI/2;corridor.position.set(0,.06,3.15/2);group.add(corridor);
      const shape=new THREE.Shape();shape.moveTo(-.10,2.12);shape.lineTo(.10,2.12);shape.lineTo(.10,2.56);shape.lineTo(.34,2.56);shape.lineTo(0,3.1);shape.lineTo(-.34,2.56);shape.lineTo(-.10,2.56);shape.closePath();
      const arrow=new THREE.Mesh(new THREE.ShapeGeometry(shape),new THREE.MeshBasicMaterial({color:0xff513a,transparent:true,opacity:.88,side:THREE.DoubleSide,depthWrite:false}));
      arrow.name='rushArrow';arrow.rotation.x=Math.PI/2;arrow.position.y=.069;group.add(arrow);
    }
    entry.telegraphVisual=group;this.scene.add(group);
  }
  syncTelegraph(entry){
    const visual=entry.telegraphVisual;if(!visual)return;
    const {e,g}=entry,simTime=this.state?.time??0,winding=(e.windup??0)>simTime,length=Math.hypot(e.attackX||0,e.attackY||0);
    visual.visible=Boolean(this.state?.world&&g.visible&&e.hp!==0&&winding&&length);if(!visual.visible)return;
    const scale=entry.ghostOpacity??1;
    visual.traverse(o=>{
      if(!o.isMesh||!o.material)return;
      if(o.userData.baseOpacity===undefined)o.userData.baseOpacity=o.material.opacity;
      o.material.opacity=o.userData.baseOpacity*scale;
    });
    const dx=e.attackX/length,dy=e.attackY/length;
    visual.position.set(g.position?.x??e.x,g.position?.y??(e.z??0),g.position?.z??e.y);visual.rotation.y=Math.atan2(dx,dy);
    const line=visual.userData.line;
    if(line && (entry.aimSpace!==this.state?.space || entry.aimEntity!==e)){
      entry.aimSpace=this.state?.space;entry.aimEntity=e;
      const from={x:e.x,y:e.y,z:(e.z??0)+.9},to={x:e.x+dx*8,y:e.y+dy*8,z:from.z};
      const hit=this.state?.space?trace(this.state.space,from,to):null,distance=hit?8*hit.t:8;
      line.scale.z=distance;line.position.z=distance/2;
    }
  }
  removeTelegraph(entry){
    const visual=entry.telegraphVisual;if(!visual)return;
    this.scene.remove(visual);visual.traverse(o=>{if(o.isMesh){o.geometry.dispose();o.material.dispose();}});entry.telegraphVisual=null;
  }
  clearHeroGhost(){
    this.ghost?.removeFromParent();
    this.ghost?.traverse(node=>{if(node.isInstancedMesh)node.dispose();});
    for(const skeleton of this.ghostSkeletons??[])skeleton.dispose();
    this.ghostSkeletons?.clear();
    this.ghost=null;
    this.bodySword=this.ghostSword=null;
  }
  rebuildHeroGhost(cloneVisual=body=>body.clone(true)){
    if(!this.hero||!this.ghostScene)return;
    this.clearHeroGhost();
    this.ghostSkeletons=new Set();
    this.ghost=new THREE.Group();
    const body=this.hero.userData.bodyRoot;
    if(body){
      const visual=cloneVisual(body);
      this.bodySword=body.getObjectByName('hero_sword');
      this.ghostSword=visual.getObjectByName('hero_sword');
      const borrowed=new Set();
      body.traverse(node=>{if(node.isSkinnedMesh)borrowed.add(node.skeleton);});
      visual.traverse(node=>{
        if(node.isSkinnedMesh&&!borrowed.has(node.skeleton))this.ghostSkeletons.add(node.skeleton);
      });
      this.linkWoodlandGhostPose?.(body,visual);
      for(const name of ['footRing','vfxShieldDome','vfxFreezeCrystal']){
        const excluded=visual.getObjectByName(name);excluded?.parent?.remove(excluded);
      }
      visual.traverse(o=>{if(o.isMesh){o.material=this.ghostMaterial;o.castShadow=o.receiveShadow=false;}});
      this.ghost.add(visual);
    }
    this.ghost.scale.copy(this.hero.scale);this.ghostScene.add(this.ghost);
  }
  readStoredQuality() {
    try {
      const quality = globalThis.localStorage?.getItem('ashwood.graphics.quality');
      if (['low', 'medium', 'high'].includes(quality)) return quality;
    } catch {}
  }
  getRenderQuality() {
    return this.preferredQuality ?? this.renderProfile?.defaultQuality ?? 'high';
  }
  _transitionPostQuality(nextQuality) {
    const pipeline = this.postPipeline;
    if (!pipeline || this.disposed) return;
    const mode = nextQuality !== 'low' ? 'hdr' : 'direct';
    if (typeof pipeline.transitionQuality === 'function' && typeof this.renderer?.compile === 'function') {
      void pipeline.transitionQuality(nextQuality, {
        warmupExtra: !this.softwareRenderer && this.camera
          ? () => this.warmupVfxShaders?.({ mode })
          : undefined,
      }).catch(() => {});
    } else {
      pipeline.setQuality?.(nextQuality);
    }
  }
  setRenderQuality(nextQuality, { persist = true } = {}) {
    if (!['low', 'medium', 'high'].includes(nextQuality)) return;
    this.preferredQuality = nextQuality;
    if (this.renderer && this.renderProfile?.isMobile) {
      const cap = this.softwareRenderer ? 1 : Math.min(this.renderProfile?.pixelRatio ?? 2, this._mobilePixelRatioCap ?? 2);
      this.renderer.setPixelRatio(Math.min(globalThis.window?.devicePixelRatio || 1, cap));
      this.resize();
    }
    if (this._transitionPostQuality) this._transitionPostQuality(nextQuality);
    else this.postPipeline?.setQuality(nextQuality);
    if (persist) {
      try { globalThis.localStorage?.setItem('ashwood.graphics.quality', nextQuality); } catch {}
    }
  }
  _recordMobileFrameMs(frameMs) {
    if (this.softwareRenderer || !this.renderProfile?.isMobile || !this.renderer || !(frameMs > 0 && frameMs < 250)) return;
    const samples = (this._mobileFrameMsSamples ??= []);
    samples.push(frameMs);
    if (samples.length < 36) return;
    const sorted = [...samples].sort((a, b) => a - b);
    const p95 = sorted[Math.floor(sorted.length * 0.95)];
    samples.length = 0;
    if (p95 <= 42) return;
    const current = this._mobilePixelRatioCap ?? this.renderProfile?.pixelRatio ?? 2;
    const next = current > 1.55 ? 1.5 : current > 1.3 ? 1.25 : null;
    if (next == null) return;
    this._mobilePixelRatioCap = next;
    this.renderer.setPixelRatio(Math.min(globalThis.window?.devicePixelRatio || 1, next));
    this.resize();
  }
  _buildPostPipeline(quality) {
    const { LayeredPostPipeline, ...postModules } = this._postModules;
    this.postPipeline = new LayeredPostPipeline({ THREE, renderer: this.renderer, scene: this.scene,
      ghostScene: this.ghostScene, heroScene: this.heroScene, camera: this.camera, postModules, quality,
      bloom: { threshold: 1.75, strength: .28, radius: .26 }, autoDowngrade: true,
      onAutoDowngrade: nextQuality => this._transitionPostQuality(nextQuality) });
    const r = this.canvasRect;
    if (r) this.postPipeline.setSize(r.width, r.height);
  }
  async _initPostPipeline(){
    if(typeof window==='undefined'||!this.renderer)return;
    try{
      const [{LayeredPostPipeline},{EffectComposer},{RenderPass},{UnrealBloomPass},{OutputPass}]=await Promise.all([
        import('./vfx/vfx-post.mjs'),
        import('./vendor/three/addons/postprocessing/EffectComposer.js'),
        import('./vendor/three/addons/postprocessing/RenderPass.js'),
        import('./vendor/three/addons/postprocessing/UnrealBloomPass.js'),
        import('./vendor/three/addons/postprocessing/OutputPass.js')
      ]);
      if(this.disposed)return;
      this._postModules = { LayeredPostPipeline, EffectComposer, RenderPass, UnrealBloomPass, OutputPass };
      this._buildPostPipeline(this.getRenderQuality());
    }catch{this.postPipeline=null;}
    if(!this.disposed&&!this.softwareRenderer&&this.renderer&&this.camera){
      const mode=this.postPipeline&&this.postPipeline.quality!=='low'?'hdr':'direct';
      void this.warmupVfxShaders?.({mode});
    }
  }
  resize(){
    if(super.resize()===false)return false;
    const r=this.canvasRect;
    if(r)this.postPipeline?.setSize(r.width,r.height);
    return true;
  }
  /** 延迟建立图层资源，支持无画布、未运行构造函数的场景验证。 */
  initLayerResources(){
    this.scene??=new THREE.Scene();this.structureGroup??=new THREE.Group();
    if(!this.structureGroup.parent)this.scene.add(this.structureGroup);
    this.geo??={};this.geo.cube??=new THREE.BoxGeometry(1,1,1);this.geo.circle??=new THREE.RingGeometry(.37,.44,32);
    this.geo.crystal??=new THREE.OctahedronGeometry(.42);this.geo.decorColumn??=new THREE.CylinderGeometry(.5,.5,1,8);this.geo.decorRing??=new THREE.TorusGeometry(.5,.04,4,24);
    this.geo.mistPlane??=new THREE.PlaneGeometry(1,1);this.geo.unitRing??=new THREE.RingGeometry(.91,1,48);
    this.edgeGeo??=new THREE.EdgesGeometry(this.geo.cube);
    this.clip??=new THREE.Plane(new THREE.Vector3(0,-1,0),10.5);this.clipValue??=10.5;this.viewLevel??=0;this.heroVisualOffset??=new THREE.Vector3();
    this.wallLineMaterial??=new THREE.LineBasicMaterial({color:0x1b241f,transparent:true,opacity:.55,clippingPlanes:[this.clip]});
    this.skyColor??=new THREE.Color(0xcbd2c1);this.caveColor??=new THREE.Color(0x1d2725);
    this.materials??=new Map();this.chunks??=new Map();this.dynamic??=new Map();this.spellMeshes??=new Map();this.elevationRigs??=new Map();this.soundRipples??=new Map();
    this.surfaceMeshes??=[];this.wallMeshes??=[];this.decorGroups??=[];this.mistMeshes??=[];this.labels??=[];
  }
  /** 亮顶、厚墙基与柱肋独立于碰撞主墙；同步时复用全部几何。 */

  /** 剖切时封边始终贴住新顶面，墙基、柱肋和轮廓同步显隐。 */

  /** 叠加低透明雾片与柔和椭圆边界，共用剖切平面。 */

  /** 跨层目标用托盘、垂直光柱和玩家层落点共同标明真实高度。 */

  /** 目标同层、隐藏或移除时释放独占材质，缓存几何继续共用。 */

  /** 只克隆敌人材质；保留共享原件，恢复时不污染其他敌人与图腾。 */

  /** 删除模型时只释放虚化副本，不销毁模型系统的共享材质。 */

  /** 暗雾环以顶点透明度形成渐变，普通区域保持近乎通透。 */

  /** 仅同步后端回响，敌人显形或停止活动后自动移除提示。 */

  /** 建筑专用材质：带剖切平面，按颜色与双面属性缓存。 */


  terrain(chunk,seed,options=this.terrainOptions()){
    const mesh=super.terrain(chunk,seed,options),geometry=mesh.geometry;
    const structures=this.state?.space?.structures||[];
    const floors=structures.flatMap(s=>s.surfaces.filter(f=>f.z===0&&f.zEnd===undefined));
    const holes=[...structures.flatMap(s=>s.terrainHoles||[]),...floors.flatMap(f=>f.holes||[])];
    if(!floors.length&&!holes.length)return mesh;
    const offsetX=chunk.cx*32,offsetY=chunk.cy*32,eps=1e-4;
    const posAttr=geometry.attributes.position,colAttr=geometry.attributes.color;
    const pavAttr=geometry.attributes.paving,bwAttr=geometry.attributes.biomeWeight,bsAttr=geometry.attributes.biomeSurface;
    const normAttr=geometry.attributes.normal;
    const positions=Array.from(posAttr.array);
    const colors=colAttr?Array.from(colAttr.array):null;
    const paving=pavAttr?Array.from(pavAttr.array):null;
    const biomeWeight=bwAttr?Array.from(bwAttr.array):null;
    const biomeSurface=bsAttr?Array.from(bsAttr.array):null;
    const normals=normAttr?Array.from(normAttr.array):null;
    const index=geometry.index.array,keep=[];
    let vertexCount=posAttr.count;
    const points=Array.from({length:vertexCount},(_,i)=>({
      x:posAttr.getX(i)+offsetX,y:posAttr.getZ(i)+offsetY
    }));
    const mkVert=i=>({
      idx:i,x:points[i].x,y:points[i].y,
      px:positions[i*3],py:positions[i*3+1],pz:positions[i*3+2],
      c:colors?[colors[i*3],colors[i*3+1],colors[i*3+2]]:null,
      p:paving?paving[i]:0,
      w:biomeWeight?[biomeWeight[i*4],biomeWeight[i*4+1],biomeWeight[i*4+2],biomeWeight[i*4+3]]:null,
      s:biomeSurface?biomeSurface[i]:0,
      n:normals?[normals[i*3],normals[i*3+1],normals[i*3+2]]:null,
    });
    const lerpVert=(a,b,t)=>{
      const l=(u,v)=>u+(v-u)*t;
      return {
        idx:-1,x:l(a.x,b.x),y:l(a.y,b.y),
        px:l(a.px,b.px),py:l(a.py,b.py),pz:l(a.pz,b.pz),
        c:a.c?[l(a.c[0],b.c[0]),l(a.c[1],b.c[1]),l(a.c[2],b.c[2])]:null,
        p:l(a.p,b.p),
        w:a.w?[l(a.w[0],b.w[0]),l(a.w[1],b.w[1]),l(a.w[2],b.w[2]),l(a.w[3],b.w[3])]:null,
        s:l(a.s,b.s),
        n:a.n?[l(a.n[0],b.n[0]),l(a.n[1],b.n[1]),l(a.n[2],b.n[2])]:null,
      };
    };
    const commitVert=v=>{
      if(v.idx>=0)return v.idx;
      const idx=vertexCount++;
      positions.push(v.px,v.py,v.pz);
      if(colors)colors.push(...v.c);
      if(paving)paving.push(v.p);
      if(biomeWeight)biomeWeight.push(...v.w);
      if(biomeSurface)biomeSurface.push(v.s);
      if(normals){
        const len=Math.hypot(v.n[0],v.n[1],v.n[2])||1;
        normals.push(v.n[0]/len,v.n[1]/len,v.n[2]/len);
      }
      v.idx=idx;return idx;
    };
    const clipHalfPlane=(poly,keepFn,interT)=>{
      if(poly.length<3)return [];
      const out=[];
      for(let k=0;k<poly.length;k++){
        const a=poly[k],b=poly[(k+1)%poly.length];
        const ka=keepFn(a),kb=keepFn(b);
        if(ka)out.push(a);
        if(ka!==kb)out.push(lerpVert(a,b,interT(a,b)));
      }
      return out.length>=3?out:[];
    };
    const subtractHole=(poly,h)=>{
      let minX=Infinity,maxX=-Infinity,minY=Infinity,maxY=-Infinity;
      for(const v of poly){if(v.x<minX)minX=v.x;if(v.x>maxX)maxX=v.x;if(v.y<minY)minY=v.y;if(v.y>maxY)maxY=v.y;}
      if(minX>=h[2]-eps||maxX<=h[0]+eps||minY>=h[3]-eps||maxY<=h[1]+eps)return [poly];
      const pieces=[];
      let rem=poly;
      const split=(insideFn,outsideFn,tFn)=>{
        const out=clipHalfPlane(rem,outsideFn,tFn);
        if(out.length>=3)pieces.push(out);
        rem=clipHalfPlane(rem,insideFn,tFn);
      };
      split(v=>v.x>=h[0],v=>v.x<=h[0],(a,b)=>(h[0]-a.x)/(b.x-a.x));
      if(rem.length<3)return pieces;
      split(v=>v.x<=h[2],v=>v.x>=h[2],(a,b)=>(h[2]-a.x)/(b.x-a.x));
      if(rem.length<3)return pieces;
      split(v=>v.y>=h[1],v=>v.y<=h[1],(a,b)=>(h[1]-a.y)/(b.y-a.y));
      if(rem.length<3)return pieces;
      split(v=>v.y<=h[3],v=>v.y>=h[3],(a,b)=>(h[3]-a.y)/(b.y-a.y));
      return pieces;
    };
    const triArea=p=>{
      if(p.length<3)return 0;
      let area=0;
      for(let k=1;k<p.length-1;k++){
        area+=(p[k].x-p[0].x)*(p[k+1].y-p[0].y)-(p[k+1].x-p[0].x)*(p[k].y-p[0].y);
      }
      return Math.abs(area);
    };
    let appended=false;
    for(let i=0;i<index.length;i+=3){
      const i0=index[i],i1=index[i+1],i2=index[i+2];
      const v0=points[i0],v1=points[i1],v2=points[i2];
      const minX=Math.min(v0.x,v1.x,v2.x),maxX=Math.max(v0.x,v1.x,v2.x);
      const minY=Math.min(v0.y,v1.y,v2.y),maxY=Math.max(v0.y,v1.y,v2.y);
      const center={x:(v0.x+v1.x+v2.x)/3,y:(v0.y+v1.y+v2.y)/3};
      // 楼板完整覆盖三角形时挖空，保住外墙边缘的草地。
      if(floors.some(f=>inside(center,f.rect)&&inside(v0,f.rect)&&inside(v1,f.rect)&&inside(v2,f.rect)))continue;
      const hitHoles=holes.filter(h=>minX<h[2]-eps&&maxX>h[0]+eps&&minY<h[3]-eps&&maxY>h[1]+eps);
      if(!hitHoles.length){keep.push(i0,i1,i2);continue;}
      // 洞口边界改用 2D 多边形差集裁剪，避免奇数边界被 2m 格子多挖出 1m 白缝。
      if(hitHoles.some(h=>minX>=h[0]-eps&&maxX<=h[2]+eps&&minY>=h[1]-eps&&maxY<=h[3]+eps))continue;
      let polys=[[mkVert(i0),mkVert(i1),mkVert(i2)]];
      for(const h of hitHoles){
        polys=polys.flatMap(poly=>subtractHole(poly,h));
        if(!polys.length)break;
      }
      for(const poly of polys){
        if(triArea(poly)<1e-6)continue;
        for(let k=1;k<poly.length-1;k++){
          const a=poly[0],b=poly[k],c=poly[k+1];
          const area=(b.x-a.x)*(c.y-a.y)-(c.x-a.x)*(b.y-a.y);
          if(Math.abs(area)<1e-6)continue;
          const ia=commitVert(a),ib=commitVert(b),ic=commitVert(c);
          if(ia!==i0||ib!==i1||ic!==i2)appended=true;
          keep.push(ia,ib,ic);
        }
      }
    }
    if(appended){
      geometry.setAttribute('position',new THREE.Float32BufferAttribute(positions,3));
      if(colors)geometry.setAttribute('color',new THREE.Float32BufferAttribute(colors,3));
      if(paving)geometry.setAttribute('paving',new THREE.Float32BufferAttribute(paving,1));
      if(biomeWeight)geometry.setAttribute('biomeWeight',new THREE.Float32BufferAttribute(biomeWeight,4));
      if(biomeSurface)geometry.setAttribute('biomeSurface',new THREE.Float32BufferAttribute(biomeSurface,1));
      if(normals)geometry.setAttribute('normal',new THREE.Float32BufferAttribute(normals,3));
    }
    geometry.setIndex(keep);return mesh;
  }
  /** 互动物件由动态实体层统一渲染，避免区块内的旧模型与实时状态重叠。 */
  buildChunk(chunk,world){return super.buildChunk({...chunk,entities:chunk.entities.filter(e=>['tree','rock'].includes(e.kind))},world);}
  /** 根据关卡主题着色楼板，保留楼梯与屋顶识别色。 */


  /** 重建建筑时统一切换天光、地下雾与墙体材质。 */

  /** 装饰材质共用建筑剖切平面，完整保留服务端的可走几何。 */

  enemyModel(e){return buildEnemyModel(e,this.themeKey,this.state?.time??0);}
  /** 剑气以局部 +Z 为弧顶；先绕 Z 转 -90°，再绕 X 放平，原 +X 恰好映射到 +Z。 */

/** 同步实体与七系法术，刀光采用真实朝向扇环，共鸣采用扩散脉冲。 */
  update(state){
    this.initLayerResources();
    // 区域行动与深渊换层共用世界 ID，必须在新房间/新楼层的首帧比对弹体之前清场。
    const prevScope=this.vfxScopeKey,prevWorld=this.state?.world,nextWorld=state.world;
    const scope=this.combatScope(state);
    if(prevScope!==scope||!prevWorld||!nextWorld||nextWorld.paused||nextWorld.tacticalPaused||!this.renderer){
      this.heroVisualOffset.set(0,0,0);
      this.correctionPending=false;
    }else{
      // 一次渲染前抵达的所有权威帧共享同一个视觉锚点；残差始终从该点重新计算。
      const anchor=this.correctionAnchor??=new THREE.Vector3();
      if(!this.correctionPending)anchor.set(prevWorld.x,prevWorld.z??0,prevWorld.y).add(this.heroVisualOffset);
      this.correctionPending=true;
      this.heroVisualOffset.set(anchor.x-nextWorld.x,anchor.y-(nextWorld.z??0),anchor.z-nextWorld.y);
      if(this.heroVisualOffset.lengthSq()>3.5**2){this.heroVisualOffset.set(0,0,0);this.correctionPending=false;}
    }
    if(this.vfxScopeKey!=null&&this.vfxScopeKey!==scope)this.clearSpellEffectsState?.();
    if(this.vfxScopeKey!==scope){
      if(this.heroSlashAnim?.progress===1)this.animateHeroSlash(this.hero?.userData.bodyRoot);
      this.heroSlashAnim=null;this.animPausedAt=null;this.animPauseDuration=0;this._hitStopTimeOffset=0;}
    const realSeconds=performance.now()/1000;
    if(state.world?.tacticalPaused)this.animPausedAt??=realSeconds;
    else if(this.animPausedAt!=null){this.animPauseDuration+=realSeconds-this.animPausedAt;this.animPausedAt=null;}
    this.vfxScopeKey=scope;this.state=state;this.pickRevision=(this.pickRevision||0)+1;
    const worldScopeKey=JSON.stringify([state.world?.id,state.world?.version,state.world?.kind,state.mission?.runId,state.mission?.roomIndex,state.mission?.floor,state.space?.arenaBounds]);
    const key=JSON.stringify([state.world?.id,state.world?.version,state.world?.kind,state.mission?.runId,state.mission?.roomIndex,state.mission?.floor,state.space?.arenaBounds,state.space?.structures.map(s=>[s.id,s.theme])]);
    if(key!==this.structureKey){
      const nextStructures=state.space?.structures||[];
      const sameWorldScope=this.worldScopeKey===worldScopeKey&&this._builtStructures!=null;
      if(!sameWorldScope){
        for(const k of this.chunks.keys())this.removeChunk(k);
        for(const entry of this.dynamic.values())this.removeDynamic(entry);
        for(const id of this.elevationRigs.keys())this.removeElevation(id);
        this.dynamic.clear();
        this.postPipeline?.resetPerfWindow?.(10);
      }else{
        // 同世界内流式增减远端遗迹时，仅清理实际与变动建筑相交的边缘区块，避免全图重刷引发树种闪烁。
        const sig=s=>`${s.id}|${s.theme??''}|${s.bounds?.join(',')??''}`;
        const prevMap=new Map(this._builtStructures.map(s=>[sig(s),s.bounds]));
        const nextMap=new Map(nextStructures.map(s=>[sig(s),s.bounds]));
        const dirty=[];
        for(const [id,bounds] of prevMap)if(!nextMap.has(id)&&bounds)dirty.push(bounds);
        for(const [id,bounds] of nextMap)if(!prevMap.has(id)&&bounds)dirty.push(bounds);
        if(dirty.length){
          const margin=4;
          for(const chunkKey of [...this.chunks.keys()]){
            const [cx,cy]=chunkKey.split(',').map(Number);
            if(!Number.isFinite(cx)||!Number.isFinite(cy))continue;
            const x0=cx*32,y0=cy*32,x1=x0+32,y1=y0+32;
            if(dirty.some(b=>x0<b[2]+margin&&x1>b[0]-margin&&y0<b[3]+margin&&y1>b[1]-margin))this.removeChunk(chunkKey);
          }
          this.syncedChunks=null;
        }
      }
      this.worldScopeKey=worldScopeKey;
      this.structureKey=key;
      this._builtStructures=nextStructures.map(s=>({id:s.id,theme:s.theme,bounds:s.bounds?s.bounds.slice():null}));
      this.buildStructure(state.space);
      if(!state.chunks&&this.lastChunks)state.chunks=this.lastChunks;
    }
    if(state.chunks)this.lastChunks=state.chunks;
    if(this.camp&&this.hero&&this.aim&&this.follow)super.update(state);
    const weapon=state.world?.weapon??state.combat?.player?.weapon??'balanced';
    if(this.hero&&this.hero.userData.weapon!==weapon){
      this.hero.userData.setWeapon?.(weapon);
      this.hero.userData.weapon=weapon;
      this.syncWeaponModel?.(this.hero,weapon);
    }
    const enchantElement=state.world?.enchant?.element??state.combat?.player?.enchant?.element;
    if(this.hero&&this.hero.userData.enchantElement!==enchantElement){
      this.hero.userData.setWeaponEnchant?.(enchantElement);
      this.hero.userData.enchantElement=enchantElement;
    }
    this.structureGroup.visible=Boolean(state.world);if(this.beam)this.beam.visible=false;
    if(state.world&&typeof window!=='undefined'&&!this.softwareRenderer&&this.renderer&&this.camera&&!this.disposed){
      const mode=this.postPipeline&&this.postPipeline.quality!=='low'?'hdr':'direct';
      if(!this._vfxWarmedModes?.has(mode)){
        void this.warmupVfxShaders?.({mode});
      }
    }
    this.info=state.world?floorInfo(state.space,state.world):null;
    const time=state.time??0,desired=new Set();
    // 合并补帧只收集远端坐标，模型、视野和持久特效在本次 update 中只遍历一次。
    const clock=this.remoteClock;
    const align = prevScope!==scope || !prevWorld || !nextWorld || nextWorld.paused || nextWorld.tacticalPaused || !this.renderer || time<clock?.latest;
    const history = align ? [] : state._motionHistory || [];
    if (align || !clock) this.remoteClock={play:time,latest:time,delay:.06,coast:0,pending:0,quiet:0};
    else if (time>clock.latest) {clock.latest=time;clock.pending+=history.length+1;clock.coast=0;}
    const tracks = new Map();
    for (const frame of history) {
      for (const list of [frame.entities,frame.combat?.companions]) for (const actor of list || []) {
        const existing=this.dynamic.get(actor.id);
        if ((existing && !existing.motionSamples) || actor.kind==='tree' || actor.kind==='rock') continue;
        if (!tracks.has(actor.id)) tracks.set(actor.id,[]);
        tracks.get(actor.id).push({actor,time:frame.time});
      }
    }

    const obstacles=[...(state.combat?.props??[]),...(state.entities??[]).filter(e=>e.kind==='tree'||e.kind==='rock')];
    this.remoteObstacles=obstacles;
    for(const e of [...(state.entities||[]),...(state.combat?.companions||[])]){
      if(['tree','rock'].includes(e.kind)||(e.hp<=0&&this.isEnemyKind(e.kind)))continue;
      desired.add(e.id);
      const signature=[e.kind,e.poiKind,e.portalOption?.rewardType,Boolean(e.challengeChest),e.hp<=0,e.active,e.stasis,e.element,
        e.elite,(e.baseMaxHp??e.maxHp)>=100,e.archetype,e.variant,e.phase,e.phaseTwoTriggered,e.spellAffixes?.join(','),e.ward,
        (e.adaptations||[]).join(','),Boolean(e.boss),Boolean(e.wardShield>0),e.archetype==='shieldbearer'&&Boolean(e.shieldBrokenUntil>time),e.archetype==='spore-bomber'&&Boolean(e.fuseUntil>time),
        Boolean(e.unlocked),Boolean(e.shattered),Boolean(e.broken),Boolean(e.highlightHint),Boolean(e.burned),
        Boolean(e.cracked),['bounce-cap','dew-orb'].includes(e.kind)&&e.cooldownUntil>time,e.kind==='shadow-core'&&e.shadowUntil>time,this.themeKey].join(':');
      let entry=this.dynamic.get(e.id);
      if(!entry||entry.signature!==signature){
        if(entry?.ward&&!e.ward&&entry.g.visible){
          const element=entry.ward==='overcharge'?'glimmer':entry.ward==='fall-or-resonance'?'wind':'ice';
          this.__vfxEngine?.particles.emitBurst({x:e.x,y:e.y,z:(e.z??0)+1,element,count:18,speed:3.5,upward:2.6,life:.45,stretch:1.3});
        }
        const oldMesh=entry?.g;
        if(entry)this.removeDynamic(entry);
        const g=e.kind==='companion'?companionModel(e):['ranger','rusher','elite','defector'].includes(e.kind)?this.enemyModel(e):this.buildEntity(e,0);
        if(e.kind==='decoy'&&g.isMesh)g.material=this.mat(ELEMENT_COLORS[e.element]||ELEMENT_COLORS.plant);
        // 替换模型只交接显示资源，位置、速度采样和转向仍属于同一实体。
        if(oldMesh){g.position.copy(oldMesh.position);g.rotation.copy(oldMesh.rotation);}
        entry??={};
        Object.assign(entry,{g,signature,ward:e.ward,telegraphVisual:null,ghostOpacity:null});
        this.dynamic.set(e.id,entry);this.scene.add(g);
        if(g.userData.isEnemy||g.userData.isCompanion)this.contacts?.attach(g);
      }
      if(entry.g.userData.isEnemy||entry.g.userData.isCompanion){
        for (const sample of tracks.get(e.id) || []) this.syncActorMotion(entry,sample.actor,sample.time,false);
        this.syncActorMotion(entry,e,time,align);
      }else{
        entry.g.position.set(e.x,e.z??0,e.y);
        if(Number.isFinite(e.yaw))entry.g.rotation.y=e.yaw;
        else if(!['wind-turbine','refract-prism'].includes(e.kind))entry.g.rotation.y=0;
      }
      entry.e=e;entry.g.userData.entity=e;if(entry.g.userData.hp){entry.g.userData.hp.scale.x=Math.max(.01,(e.hp||0)/Math.max(1,e.maxHp||1));entry.g.userData.hp.visible=false;}
      if(entry.g.userData.isEnemy){
        toggleStaggerHalo(entry.g,Boolean(e.staggerUntil>time),this);
        toggleCharmHalo(entry,Boolean((e.charmUntil>time)||e.charmed),this,time);
      }
      if(entry.g.userData.isEnemy||entry.g.userData.releaseOrgans)this.syncOrganAttachments(entry.g,e.hp>0?e.abyssOrgans:null);
      if(entry.g.userData.dewClipPlane)entry.g.userData.dewClipPlane.constant=-(e.z??0)-.004;
      if(entry.g.userData.isEnemy&&!entry.telegraphVisual)this.createTelegraph(entry);
      // 图腾水平尺寸与物理碰撞半径同步，竖直高度保持不变。
      if(e.kind==='decoy'){const scale=(e.radius||.3)/.3;entry.g.scale.set(scale,1,scale);}
      const p=state.world,remains=['frost-jar','shadow-core','leaf-wall'].includes(e.kind);
      let baseVisible=Boolean(p&&(e.kind==='companion'||e.hp!==0||remains)&&(Math.abs((e.z??0)-p.z)<1.5||visible(state.space,p,e)));
      if(p&&e.kind==='crate'&&e.hp===0)baseVisible=Math.abs(e.z-p.z)<1.5;
      entry.baseVisible=baseVisible;
      entry.g.visible=baseVisible&&!visibilityView.isHiddenUndergroundSurface(e,p,this.info);
      this.syncElevation(entry,p);this.syncEnemyGhost(entry,p);
      this.syncTelegraph(entry);
    }
    for(const [id,entry]of this.dynamic)if(!desired.has(id)){this.removeDynamic(entry);this.removeElevation(id);this.dynamic.delete(id);}
    if(state.world)this.updateSpellEffects(state);
    if(!this.renderer)this.updateVision();
    this.updateMistEchoes();
    this.cachedGroundAt=0;
  }
  /** 其他楼层中当前可见、可交互的目标，供 HUD 挂 ↑/↓ 标记。 */

  /** 屏幕坐标拾取可见目标或可走表面，带同帧轻量缓存以减少重复射线计算。 */

  /** 根据楼层状态更新剖切高度、压暗层、地下模式、楼板与墙体显示。 */

  // MovementPrediction.reconcile binds its position to this same world object.
  get worldPosition(){return this.state?.world;}

  combatAnimationTime(now=performance.now()/1000){
    // 出招和渲染共用含微顿偏移的时钟，连续挥剑时各自从本次起手开始计时。
    return (this.animPausedAt??now)-(this.animPauseDuration||0)-(this._hitStopTimeOffset||0);
  }

  animateHeroSlash(body){
    if(!body)return;
    const anim=this.heroSlashAnim;
    if(!anim)return;
    const t=anim.progress,{weapon,combo,finisherKind}=anim.spec;
    const beat=Math.sin(Math.PI*t),side=combo===2?-1:1;
    body.position.x=body.position.y=body.position.z=0;
    body.rotation.x=body.rotation.y=body.rotation.z=0;
    if(t>=1){this.heroSlashAnim=null;return;}
    if(weapon==='rapier'){
      const star=finisherKind==='star-pierce';
      const pulse=Math.sin(Math.PI*t*(star?3:1))**2;
      body.position.z=.52*pulse;
      body.position.x=star?.13*pulse*Math.sin((t-.5)*Math.PI):0;
      body.rotation.x=.16*pulse;
    }else if(finisherKind==='earth-shatter'){
      const rise=Math.min(1,t/.74);
      const landing=t>.74?Math.sin(Math.PI*(t-.74)/.26):0;
      body.position.y=1.15*4*rise*(1-rise)-.12*landing;
      body.rotation.x=-.23*Math.sin(Math.PI*rise)+.34*landing;
    }else if(finisherKind==='moon-cleave'){
      body.rotation.y=2*Math.PI*t*t*(3-2*t);
    }else{
      const heavy=weapon==='greatsword';
      body.rotation.y=-side*(heavy?1.42:1.06)*Math.sin(2*Math.PI*t);
      body.rotation.z=side*(heavy?.30:.13)*beat;
      body.position.y=heavy?-.12*beat:0;
      body.rotation.x=(heavy?.22:.09)*beat*side;
    }
  }

  animateStride(body,moving,seconds,dt,phase=0,readiness=0){
    if(!body)return;
    const weight=1-Math.exp(-dt*16),beat=seconds*10+phase;
    const bob=moving ? .075*Math.abs(Math.sin(beat)) : 0;
    const tilt=moving ? .048*Math.cos(beat) : 0;
    body.position.y+=(bob-body.position.y)*weight;
    body.rotation.z+=(tilt-body.rotation.z)*weight;
    this.animateWoodlandEquipment?.(body,moving,seconds,dt,phase,readiness);
  }
  animateEntity({g,e,moving,ghostOpacity},seconds,dt){
    const data=g.userData,body=data.bodyRoot,simTime=this.state.time??0;
    if(e.kind==='dew-orb'&&!data.dewBaseTrimmed&&body?.userData.modelSlot==='prop-dew-bud'){trimDewBase(g);data.refreshGhost?.();}
    if(data.dewGroundHalo){
      const cooling=e.cooldownUntil>simTime,pulse=Math.sin(seconds*2.5);
      data.dewGroundHalo.scale.setScalar(cooling?.73:1+.045*pulse);
      const baseOpacity=cooling?.08:.28+.045*pulse;
      data.dewGroundHalo.material.opacity=ghostOpacity!=null?baseOpacity*ghostOpacity:baseOpacity;
    }
    if(data.sigils)data.sigils.rotation.y=seconds*.95;
    if(data.rankRings)data.rankRings.forEach((ring,i)=>{ring.rotation.y=seconds*(i?-.62:.48);});
    if(data.wardShell)data.wardShell.rotation.y=seconds*.55;
    if(data.isEnemy||data.isCompanion){
      let intent=0;
      if(e.stasis)intent=.45;
      else if((e.windup??0)>simTime)intent=.96;
      else if((e.rush??0)>simTime)intent=.72;
      this.animateStride(body,moving&&!e.stasis,seconds,dt,g.id*.7,intent);
      const organRoot=data._organState?.organRoot;
      if(organRoot&&body)organRoot.position.y=body.position.y;
      if(!data.isEnemy)return;
      toggleCharmHalo({g,e,ghostOpacity},Boolean((e.charmUntil>simTime)||e.charmed),this,seconds);
      const winding=(e.windup??0)>simTime,phase=seconds*2.4+e.x*.7+e.y*.3;
      if(data.body){
        const rushing=e.rush>simTime,active=moving||rushing||winding||Math.hypot(e.vx||0,e.vy||0)>.1;
        data.body.scale.y=1+Math.sin(phase)*.025;
        data.leftArm.rotation.x=active?Math.sin(seconds*(rushing?15:6)+e.x)*.22:Math.sin(phase)*.035;
        data.rightArm.rotation.x=-data.leftArm.rotation.x;data.core.rotation.y=seconds*.6;
      }
      if(data.sacs)data.sacs.scale.setScalar(e.fuseUntil>simTime?1.16+.22*Math.sin(seconds*26):1);
      if(data.brokenShield)data.brokenShield.visible=Math.sin(seconds*15)>-.42;
      if(data.wheels)data.wheels.forEach((wheel,i)=>{wheel.rotation.y=(i?1:-1)*seconds*.85;});
      data.windupRing.visible=winding;
      if(winding)data.windupRing.scale.setScalar(1.1*(1+Math.sin(seconds*10)*.16));

    }else if(data.steleRing){
      const wave=.5+.5*Math.sin(seconds*4);
      data.steleRing.scale.setScalar(.88*(1+.22*wave));
      data.steleOuterRing.scale.setScalar(1.13*(1+.22*(1-wave)));
    }else if(data.slipstreamWings){
      data.slipstreamWings.rotation.y=seconds*.9;
      data.slipstreamWings.position.y=.46+.12*Math.sin(seconds*2.4);
      data.slipstreamRing.rotation.z=-seconds*.48;
    }else if(data.dewCore){
      const cooling=e.cooldownUntil>simTime;
      data.dewCore.rotation.y=seconds*(cooling?.35:1.25);
      data.dewCore.position.y=.82+Math.sin(seconds*2.5)*(cooling?.035:.12);
    }else if(data.amethystRing){
      data.amethystRing.scale.setScalar(1.04+.2*(1+Math.sin(seconds*4)));
    }else if(data.vortex){
      data.vortex.rotation.z+=dt*(e.active?1.45:.18);
    }else if(e.kind==='wind-turbine'){
      const rotor=body?.userData.modelSlot?body:data.blades;
      if(rotor)rotor.rotation.y+=dt*(e.active?7.5:.8);
      if(data.windRing){data.windRing.position.y=e.active ? .12+.6*(.5+.5*Math.sin(seconds*4)) : .04;data.windRing.rotation.z=seconds*(e.active?1.6:.35);}
      if(data.updraftColumn)data.updraftColumn.rotation.y=seconds*2.1;
    }else if(e.kind==='refract-prism'){
      const prism=body?.userData.modelSlot?body:data.core;
      const elapsed=simTime-e.lastRefractAt;
      const flash=Number.isFinite(e.lastRefractAt)&&elapsed>=0?Math.max(0,1-elapsed/.45):0;
      if(prism){
        prism.rotation.y+=dt*(1.1+flash*9);
        prism.position.y=(prism===body ? .09 : 1.1)+.07*Math.sin(seconds*2.2);
      }
      if(data.prismRing){data.prismRing.scale.setScalar(.8+flash*.85);data.prismRing.rotation.z=seconds*.55;}
      if(data.refractFlash){data.refractFlash.visible=flash>0;data.refractFlash.scale.setScalar(1.8-flash);data.refractFlash.rotation.z=-seconds*1.8;}
    }else if(e.kind==='beacon'&&data.core){
      data.core.rotation.y+=dt*(e.active ? .95 : .35);data.core.position.y=1.4+Math.sin(seconds*1.8)*.06;
      if(data.orbit)data.orbit.rotation.z=seconds*.65;
      if(data.beaconBaseRing)data.beaconBaseRing.rotation.z=seconds*(e.active?.42:.14);
      if(data.beaconInnerRing)data.beaconInnerRing.rotation.z=-seconds*(e.active?.78:.28);
    }else if(data.featherRings){
      data.featherRings[0].rotation.y=seconds*.95;data.featherRings[1].rotation.y=-seconds*.72;
      if(data.zoneRing)data.zoneRing.rotation.z=seconds*.28;
      const phase=(seconds*.6)%1;data.risingRing.position.y=.18+1.6*phase;
      data.risingRing.scale.setScalar(.92+.48*phase);
    }else if(data.pulseRing){
      const wave=.5+.5*Math.sin(seconds*(e.kind==='brood-sac'?2.5:3.2));
      data.pulseRing.scale.setScalar(1.06+.52*wave);data.pulseRing.position.y=.12+.28*wave;
      data.pulseRing.rotation.z=seconds*(e.kind==='brood-sac'?-.32:.42);
      if(data.zoneRing)data.zoneRing.rotation.z=seconds*.14;
    }else if(data.springRing){
      data.springRing.rotation.z=seconds*.22;
    }else if(data.bounceRing&&!(e.cooldownUntil>simTime)){
      data.bounceRing.rotation.z=seconds*.38;
    }else if(data.zoneRing){
      data.zoneRing.rotation.z=seconds*.16;
    }
  }

  render(now,pointer){
    if(this.contextLost)return;
    this.flushPendingChunks?.(4.5,2);
    this._modelBudget?.flushModelBudgetFrame?.({ renderer: this.renderer, maxTasks: 2, maxTextures: 2, budgetMs: 4.5 });
    if(this.activeView&&this.activeView!=='world'){
      this.subViews?.get(this.activeView)?.(now,pointer,this.renderer);
      return;
    }
    // 无头实例仍可更新视野，实际绘制需要基础场景的相机与渲染器。
    if(!this.renderer||!this.camera){this.initLayerResources();this.applyFloorView(.1);this.updateVision(.1);return;}
    const frameMs=this.last==null?null:Math.max(0,now-this.last);
    const dt=Math.min(.1,frameMs/1000);
    if(frameMs!=null){
      this.frameTimes.push(frameMs);
      if(this.frameTimes.length>300)this.frameTimes.shift();
    }
    this.last=now;
    if(!this.state)return;
    const p=this.worldPosition;
    const vfxEntities=this.__vfxEngine?.entities;
    if (this.motionPreference && this.motionPreference.matches !== this._lastReducedMotion && vfxEntities) {
      this._lastReducedMotion = this.motionPreference.matches;
      vfxEntities.setReducedMotion(this._lastReducedMotion);
    }
    const visualDt=vfxEntities?.advanceVisualTime && !p?.tacticalPaused ? vfxEntities.advanceVisualTime(dt) : dt;
    if(dt>visualDt)this._hitStopTimeOffset=(this._hitStopTimeOffset||0)+(dt-visualDt);
    const seconds=this.combatAnimationTime(now*.001),motionDt=p?.tacticalPaused?0:visualDt;
    this.animateSpellEffects(seconds,motionDt);
    this.hero?.userData?.updateWeaponTrail?.({
      active: Boolean(this.heroSlashAnim && this.heroSlashAnim.progress < 1),
      progress: this.heroSlashAnim?.progress ?? 0,
    });
    if(p){
      this.correctionPending=false;
      this.heroVisualOffset??=new THREE.Vector3();
      if(motionDt>0&&(this.heroVisualOffset.x||this.heroVisualOffset.y||this.heroVisualOffset.z)){
        const distance=this.heroVisualOffset.length();
        const correction=Math.min(distance * -Math.expm1(-motionDt*18), 6*motionDt);
        this.heroVisualOffset.multiplyScalar(1-correction/distance);
        if(this.heroVisualOffset.lengthSq()<4e-6)this.heroVisualOffset.set(0,0,0);
      }
      const hx=p.x+this.heroVisualOffset.x,hy=(p.z??0)+this.heroVisualOffset.y,hz=p.y+this.heroVisualOffset.z;
      const jump=Math.hypot(hx-this.follow.x,hz-this.follow.z)>8||Math.abs(hy-this.follow.y)>3;
      const moving=!jump&&(Math.hypot(hx-this.follow.x,hz-this.follow.z)>.0008||p.dashUntil>(this.state.time??0));
      const attack=this.heroSlashAnim;
      const brace=attack?Math.sin(Math.PI*attack.progress)*.78:0;
      const body=this.hero.userData.bodyRoot;
      if(body&&this._heroLevitateAppliedY){body.position.y-=this._heroLevitateAppliedY;this._heroLevitateAppliedY=0;}
      this.animateStride(body,moving,seconds,motionDt,0,brace);
      this.hero.position.set(hx,hy,hz);this.follow.copy(this.hero.position);
      this.animateHeroSlash(body);
      this.syncHeroBuffVisuals(p,seconds,motionDt);
      const sword=this.hero.getObjectByName('heroSword');
      if(sword&&body){
        syncSwordSocket(sword,body,this.hero.userData.swordSocket);
        const glow=sword.getObjectByName('swordEnchantGlow');
        if(glow?.visible)glow.material.opacity=.35+.12*Math.sin(seconds*7);
      }
      if(jump&&this.info){this.viewLevel=this.info.level;this.clipValue=(this.info.covered||this.info.nearStructure||this.info.level!==0)?this.viewLevel+CLIP_ABOVE:(this.fullClipHeight||10.5);}
    }
    // 使用绝对时间驱动呼吸与预警，复用已有网格，不在动画中分配资源。
    this.animateDust(seconds);
    this.updateVision(dt);
    for(const m of this.soundRipples?.values()||[]){const phase=(seconds*(m.userData.echo.active?1.8:1)+m.position.x*.13)%1;m.scale.setScalar(.55+phase*1.85);m.material.opacity=Math.max(.28,(1-phase)*(m.userData.echo.active?.85:.5));}
    const remoteDt=p&&!p.paused&&!p.tacticalPaused?motionDt:0;
    if (remoteDt && this.remoteClock) advanceRemoteClock(this.remoteClock,remoteDt);
    for(const entry of this.dynamic.values()){
      if (remoteDt && entry.motionSamples) this.animateActorMotion(entry,this.remoteClock,remoteDt,this.state.space,this.remoteObstacles);
      this.syncTelegraph(entry);
      if(entry.g.visible)this.animateEntity(entry,seconds,motionDt);
    }
    this.camera.position.set(this.follow.x,this.follow.y+29,this.follow.z+24);this.camera.lookAt(this.follow.x,this.follow.y,this.follow.z);
    const shake=this.__vfxEngine?.entities?.cameraShakeOffset;
    if(shake?.lengthSq()>0)this.camera.position.add(shake);
    if(p){
      this.applyFloorView(dt);
      if(!this.softwareRenderer)this.syncOutpostArt?.();
      const isTouchAim=Boolean(pointer?.touchAim);
      const target=isTouchAim?resolveTouchTarget(this.state,pointer.target):(pointer?this.ground(pointer.x,pointer.y):null);
      this.aimLine.visible=false;this.blockMark.visible=false;
      if(isTouchAim){
        this.aim.visible=false;
        const desiredYaw=resolveHeroFacingAngle(p,pointer,target);
        if(!this.heroSlashAnim&&desiredYaw!=null){
          this.hero.rotation.y=lerpAngle(this.hero.rotation.y,desiredYaw,dt,16);
        }
        if(target&&floorOf(target.z??0)!==floorOf(p.z)){
          const pos=this.aimLineGeo.attributes.position;
          pos.setXYZ(0,p.x,(p.z??0)+.9,p.y);
          pos.setXYZ(1,target.x,(target.z??0)+(target.id?.65:.12),target.y);
          pos.needsUpdate=true;
          this.aimLine.material.color.setHex(0xffd65c);
          this.aimLine.visible=true;
        }
      }else{
        this.aim.visible=Boolean(target);
        if(target){
          const crossLayer=floorOf(target.z??0)!==floorOf(p.z);
          this.aim.material.color.setHex(crossLayer||target.id?0xfffa00:0xffffff);
          this.aim.scale.setScalar(crossLayer?1.25:1);
          this.aim.position.set(target.x,(target.z??0)+.08,target.y);
          this.hero.rotation.y=Math.atan2(target.x-p.x,target.y-p.y);
          if(crossLayer||target.id){
            const pos=this.aimLineGeo.attributes.position;
            pos.setXYZ(0,p.x,(p.z??0)+.9,p.y);
            pos.setXYZ(1,target.x,(target.z??0)+(target.id?.65:.12),target.y);
            pos.needsUpdate=true;
            this.aimLine.material.color.setHex(crossLayer?0xfffa00:0xffffff);
            this.aimLine.visible=true;
          }
        }else if(this.blockedAim){
          this.blockMark.position.set(this.blockedAim.x,this.blockedAim.z+.08,this.blockedAim.y);
          this.blockMark.visible=true;
        }
      }
      if(this.heroSlashAnim)this.hero.rotation.y=Math.PI/2-this.heroSlashAnim.angle;
      this.aimed=target;
      this.syncLockReticle(isTouchAim?target:null,p,seconds,dt);
    }else{this.clip.constant=10.5;this.dimPlane.visible=false;this.aimLine.visible=false;this.blockMark.visible=false;this.syncLockReticle(null,null,seconds,dt);this.scene.background.copy(this.skyColor);this.scene.fog.color.copy(this.skyColor);for(const c of this.chunks.values())c.group.visible=true;}
    if(!this.softwareRenderer){
      this.understory?.animate(seconds);
      if(!this.info?.underground)this.applySkyPhase?.(this.state.time??seconds,dt);
    }
    this.ghost.visible=this.hero.visible&&Boolean(p);this.ghost.position.copy(this.hero.position);this.ghost.rotation.copy(this.hero.rotation);this.ghost.scale.copy(this.hero.scale);
    if(this.ghostSword&&this.bodySword)this.ghostSword.visible=this.bodySword.visible;
    const silhouette=this.ghost.children[0],body=this.hero.userData.bodyRoot;
    if(silhouette&&body){silhouette.position.copy(body.position);silhouette.rotation.copy(body.rotation);}
    this.heroScene.fog=null;
    this.__vfxEngine?.syncAttachments?.();
    this.postPipeline?.updateImpact?.(dt);
    if(frameMs!=null)this._recordMobileFrameMs?.(frameMs);
    if(this.postPipeline){
      if(frameMs!=null)this.postPipeline.recordFrameMs(frameMs);
      const targetMode=this.postPipeline.quality!=='low'?'hdr':'direct';
      if(this._vfxRenderMode!==targetMode&&!this.softwareRenderer&&this.camera&&!this.disposed){
        this._vfxRenderMode=targetMode;
        void this.warmupVfxShaders?.({mode:targetMode});
      }
      this.postPipeline.render();
    }
    else{
      this.renderer.clear();this.renderer.render(this.scene,this.camera);
      this.renderer.render(this.ghostScene,this.camera);this.renderer.render(this.heroScene,this.camera);
    }
  }
  ensureHeroBuffAuras(wantChrono=true,wantRepel=true){
    if(!this.hero)return;
    const makeLayer=(name,geo,tex,color,baseOpacity,y,order)=>{
      const mat=new THREE.MeshBasicMaterial({
        ...(tex?{map:tex,color:0xffffff}:{color}),
        transparent:true,opacity:0,depthWrite:false,toneMapped:false,side:THREE.DoubleSide,
      });
      const mesh=new THREE.Mesh(geo,mat);
      mesh.name=name;
      mesh.rotation.x=-Math.PI/2;
      mesh.position.y=y;
      mesh.renderOrder=order;
      mesh.userData={baseOpacity,isHeroBuffAura:true};
      return mesh;
    };
    if(wantChrono&&!this.heroChronoAura){
      const group=new THREE.Group();
      group.name='heroChronoAura';
      group.visible=false;
      group.userData={baseOpacity:0.96,isHeroBuffAura:true};
      const dialTex=getHeroBuffAuraTexture(THREE,'chrono');
      const gearTex=getHeroBuffAuraTexture(THREE,'chrono-gears');
      const hourTex=getHeroBuffAuraTexture(THREE,'chrono-hand-hour');
      const minTex=getHeroBuffAuraTexture(THREE,'chrono-hand-min');
      const dial=makeLayer(
        'heroChronoDial',
        dialTex?new THREE.PlaneGeometry(3.48,3.48):new THREE.RingGeometry(1.18,1.56,48),
        dialTex,0xf5c85c,0.96,0.068,4,
      );
      const gears=makeLayer(
        'heroChronoGears',
        gearTex?new THREE.PlaneGeometry(2.42,2.42):new THREE.RingGeometry(0.68,1.02,32),
        gearTex,0xc9983a,0.92,0.056,3,
      );
      const handHour=makeLayer(
        'heroChronoHourHand',
        hourTex?new THREE.PlaneGeometry(3.26,3.26):new THREE.PlaneGeometry(0.08,1.0),
        hourTex,0xf5c85c,0.96,0.080,5,
      );
      const handMin=makeLayer(
        'heroChronoMinHand',
        minTex?new THREE.PlaneGeometry(3.26,3.26):new THREE.PlaneGeometry(0.05,1.45),
        minTex,0xfff3c4,0.98,0.086,5,
      );
      let crown=null;
      const crownMat=createAuraCrownMaterial(THREE,'chrono',this.clip);
      if(crownMat&&THREE?.CylinderGeometry){
        const crownGeo=new THREE.CylinderGeometry(1.68,1.60,0.28,64,1,true);
        crownGeo.translate(0,0.14,0);
        crown=new THREE.Mesh(crownGeo,crownMat);
        crown.name='heroChronoCrown';
        crown.position.y=0.06;
        crown.renderOrder=4;
        crown.userData={baseOpacity:0.86,isHeroBuffAura:true};
        group.add(crown);
      }
      group.add(gears,dial,handHour,handMin);
      group.userData={...group.userData,dial,gears,handHour,handMin,crown};
      this.heroChronoAura=group;
      this.hero.add(group);
    }
    if(wantRepel&&!this.heroRepelAura){
      const group=new THREE.Group();
      group.name='heroRepelAura';
      group.visible=false;
      group.userData={isHeroBuffAura:true};
      const repelTex=getHeroBuffAuraTexture(THREE,'repel');
      const vortexTex=getHeroBuffAuraTexture(THREE,'repel-vortex');
      const ribbonTex=getHeroBuffAuraTexture(THREE,'repel-ribbon');
      const ring=makeLayer(
        'heroRepelRing',
        repelTex?new THREE.PlaneGeometry(4.68,4.68):new THREE.RingGeometry(1.74,2.14,48),
        repelTex,0x5bf0d2,0.92,0.036,2,
      );
      const vortex=makeLayer(
        'heroRepelVortex',
        vortexTex?new THREE.PlaneGeometry(4.68,4.68):new THREE.RingGeometry(1.80,2.18,48),
        vortexTex,0x2dd4bf,0.86,0.044,3,
      );
      let crown=null;
      const crownMat=createAuraCrownMaterial(THREE,'repel',this.clip);
      if(crownMat&&THREE?.CylinderGeometry){
        const crownGeo=new THREE.CylinderGeometry(2.14,2.02,0.34,64,1,true);
        crownGeo.translate(0,0.17,0);
        crown=new THREE.Mesh(crownGeo,crownMat);
        crown.name='heroRepelCrown';
        crown.position.y=0.04;
        crown.renderOrder=3;
        crown.userData={baseOpacity:0.78,isHeroBuffAura:true};
        group.add(crown);
      }
      const ribbonsGroup=new THREE.Group();
      ribbonsGroup.name='heroRepelWindArc';
      ribbonsGroup.userData={isHeroBuffAura:true};
      const ribbonGeo=createHeroWindRibbonGeo(THREE,1.76,2.08,Math.PI*0.72,28);
      const ribbonMeshes=[];
      if(ribbonGeo){
        for(let i=0;i<3;i++){
          const rMat=new THREE.MeshBasicMaterial({
            ...(ribbonTex?{map:ribbonTex,color:0xffffff}:{color:0xa6ffeb}),
            transparent:true,opacity:0,depthWrite:false,toneMapped:false,side:THREE.DoubleSide,
          });
          const rm=new THREE.Mesh(ribbonGeo,rMat);
          rm.name=`heroRepelWindRibbon${i}`;
          rm.rotation.set((i%2===0?0.12:-0.10),i*((Math.PI*2)/3),0.06*(i-1));
          rm.position.y=0.44+i*0.18;
          rm.renderOrder=5;
          rm.userData={baseOpacity:0.78,isHeroBuffAura:true};
          ribbonsGroup.add(rm);
          ribbonMeshes.push(rm);
        }
      }
      group.add(ring,vortex,ribbonsGroup);
      group.userData={...group.userData,ring,vortex,crown,arc:ribbonsGroup,ribbons:ribbonMeshes};
      this.heroRepelAura=group;
      this.hero.add(group);
    }
  }
  syncHeroBuffVisuals(p,seconds,dt){
    if(!this.hero)return;
    const clampedDt=Math.max(0,Math.min(0.1,Number.isFinite(dt)?dt:0));
    const list=Array.isArray(p?.activeBuffs)
      ? p.activeBuffs
      : (Array.isArray(this.state?.combat?.player?.activeBuffs)?this.state.combat.player.activeBuffs:[]);
    let hasChrono=false,hasRepel=false,hasStealth=false,hasLevitate=false;
    for(const b of list){
      if(!b||!b.kind||(b.remaining!=null&&!(b.remaining>0)))continue;
      if(b.kind==='chrono')hasChrono=true;
      else if(b.kind==='auraRepel')hasRepel=true;
      else if(b.kind==='stealth')hasStealth=true;
      else if(b.kind==='levitate')hasLevitate=true;
    }
    if(hasChrono||hasRepel)this.ensureHeroBuffAuras(hasChrono,hasRepel);
    const chronoGoal=hasChrono?1:0;
    const nextChrono=(this._chronoAuraAlpha??0)+(chronoGoal-(this._chronoAuraAlpha??0))*(1-Math.exp(-clampedDt*(hasChrono?10:8)));
    this._chronoAuraAlpha=Math.abs(chronoGoal-nextChrono)<0.01?chronoGoal:nextChrono;
    if(this.heroChronoAura){
      const vis=this._chronoAuraAlpha>0.01;
      this.heroChronoAura.visible=vis;
      const {dial,gears,handHour,handMin,crown}=this.heroChronoAura.userData??{};
      const breath=1+0.02*Math.sin(seconds*2.8);
      if(vis){
        if(dial){dial.rotation.z=-seconds*0.16;dial.scale.setScalar(breath);dial.material.opacity=(dial.userData.baseOpacity??0.96)*this._chronoAuraAlpha;}
        if(gears){gears.rotation.z=seconds*0.44;gears.scale.setScalar(breath);gears.material.opacity=(gears.userData.baseOpacity??0.92)*this._chronoAuraAlpha;}
        if(handHour){handHour.rotation.z=-seconds*0.32;handHour.material.opacity=(handHour.userData.baseOpacity??0.96)*this._chronoAuraAlpha;}
        if(handMin){
          // 模拟机械擒纵 2Hz 微跳扫秒节奏
          const tick=Math.floor(seconds*2)+(1-Math.pow(1-(seconds*2%1),3))*0.28;
          handMin.rotation.z=-tick*0.26;
          handMin.material.opacity=(handMin.userData.baseOpacity??0.98)*this._chronoAuraAlpha;
        }
        if(crown?.material?.uniforms){
          crown.material.uniforms.uTime.value=seconds;
          crown.material.uniforms.uOpacity.value=(crown.userData.baseOpacity??0.86)*this._chronoAuraAlpha;
        }
      }else{
        for(const layer of [dial,gears,handHour,handMin]){if(layer?.material)layer.material.opacity=0;}
        if(crown?.material?.uniforms)crown.material.uniforms.uOpacity.value=0;
      }
    }
    const repelGoal=hasRepel?1:0;
    const nextRepel=(this._repelAuraAlpha??0)+(repelGoal-(this._repelAuraAlpha??0))*(1-Math.exp(-clampedDt*(hasRepel?12:8)));
    this._repelAuraAlpha=Math.abs(repelGoal-nextRepel)<0.01?repelGoal:nextRepel;
    if(this.heroRepelAura){
      const vis=this._repelAuraAlpha>0.01;
      this.heroRepelAura.visible=vis;
      const {ring,vortex,crown,arc,ribbons}=this.heroRepelAura.userData??{};
      if(vis){
        if(ring){
          ring.rotation.z=seconds*0.22;
          ring.scale.setScalar(1+0.018*Math.sin(seconds*3.6));
          ring.material.opacity=(ring.userData.baseOpacity??0.92)*this._repelAuraAlpha;
        }
        if(vortex){
          vortex.rotation.z=-seconds*1.85;
          vortex.scale.setScalar(1+0.025*Math.sin(seconds*4.2));
          vortex.material.opacity=(vortex.userData.baseOpacity??0.86)*this._repelAuraAlpha;
        }
        if(crown?.material?.uniforms){
          crown.material.uniforms.uTime.value=seconds;
          crown.material.uniforms.uOpacity.value=(crown.userData.baseOpacity??0.78)*this._repelAuraAlpha;
        }
        if(arc){arc.rotation.y=-seconds*2.15;}
        if(Array.isArray(ribbons)){
          for(let i=0;i<ribbons.length;i++){
            const rm=ribbons[i];
            rm.position.y=0.44+i*0.18+0.07*Math.sin(seconds*3.4+i*2.1);
            if(rm.material)rm.material.opacity=(rm.userData.baseOpacity??0.78)*this._repelAuraAlpha;
          }
        }
      }else{
        if(ring?.material)ring.material.opacity=0;
        if(vortex?.material)vortex.material.opacity=0;
        if(crown?.material?.uniforms)crown.material.uniforms.uOpacity.value=0;
        if(Array.isArray(ribbons))for(const rm of ribbons){if(rm.material)rm.material.opacity=0;}
      }
    }
    const body=this.hero.userData?.bodyRoot;
    const stealthGoal=hasStealth?0.38:1.0;
    const curStealth=this._heroStealthOpacity??1.0;
    const nextStealth=curStealth+(stealthGoal-curStealth)*(1-Math.exp(-clampedDt*12));
    this._heroStealthOpacity=Math.abs(stealthGoal-nextStealth)<0.01?stealthGoal:nextStealth;
    if(body){
      const applied=this._heroStealthMaterials??(this._heroStealthMaterials=new Map());
      if(this._heroStealthOpacity<0.999){
        const skipNames=new Set(['footRing','heroChronoAura','heroRepelAura','actorContact','swordEnchantGlow','swordEnchantEdge','swordTrail']);
        const swordNode=this.hero.getObjectByName?.('heroSword');
        const roots=swordNode&&swordNode!==body?[body,swordNode]:[body];
        for(const root of roots){
          root.traverse(o=>{
            if(!o.isMesh||!o.material)return;
            if(o.userData?.isHeroBuffAura||skipNames.has(o.name))return;
            const mats=Array.isArray(o.material)?o.material:[o.material];
            for(const m of mats){
              if(!m)continue;
              let orig=applied.get(m);
              if(!orig){
                orig={transparent:Boolean(m.transparent),opacity:m.opacity??1,depthWrite:Boolean(m.depthWrite)};
                applied.set(m,orig);
              }
              if(!m.transparent){m.transparent=true;m.needsUpdate=true;}
              m.opacity=orig.opacity*this._heroStealthOpacity;
              m.depthWrite=false;
            }
          });
        }
      }else if(applied.size){
        for(const [m,orig] of applied){
          if(Boolean(m.transparent)!==orig.transparent){m.transparent=orig.transparent;m.needsUpdate=true;}
          m.opacity=orig.opacity;
          m.depthWrite=orig.depthWrite;
        }
        applied.clear();
      }
      if(this._heroLevitateAppliedY){
        body.position.y-=this._heroLevitateAppliedY;
        this._heroLevitateAppliedY=0;
      }
      const levGoal=hasLevitate?0.28:0;
      const curLev=this._heroLevitateOffset??0;
      const nextLev=curLev+(levGoal-curLev)*(1-Math.exp(-clampedDt*10));
      this._heroLevitateOffset=Math.abs(levGoal-nextLev)<0.004?levGoal:nextLev;
      if(this._heroLevitateOffset>0.001){
        const bob=this._heroLevitateOffset+Math.sin(seconds*3.6)*0.04*(this._heroLevitateOffset/0.28);
        body.position.y+=bob;
        this._heroLevitateAppliedY=bob;
      }
    }
  }
  syncLockReticle(target,p,seconds,dt){
    if(!this.lockReticle&&this.scene)this.lockReticle=null;
    const reticle=this.lockReticle;
    if(!reticle)return;
    const clampedDt=Math.max(0,Math.min(0.1,Number.isFinite(dt)?dt:0));
    const lockedEntry=target?.id!=null?this.dynamic?.get?.(target.id):null;
    const targetZ=target?(lockedEntry?.g?.position?.y??target.z??0):0;
    const hiddenUnderground=Boolean(target&&p&&this.info?.underground&&!this.info.stair&&targetZ>-1.5&&targetZ>(p.z??0)+2);
    const active=Boolean(target&&Number.isFinite(target.x)&&Number.isFinite(target.y)&&!hiddenUnderground);
    const nextId=active?(target.id??'__anon__'):null;
    if(active&&nextId!==this._lastLockedId){
      this._lockAcquireTimer=LOCK_ACQUIRE_DURATION;
      this._lastLockedId=nextId;
    }else if(!active){
      this._lastLockedId=null;
      this._lockAcquireTimer=0;
    }else if((this._lockAcquireTimer??0)>0){
      this._lockAcquireTimer=Math.max(0,this._lockAcquireTimer-clampedDt);
    }
    const goal=active?1:0;
    const alpha=(this._lockReticleAlpha??0)+(goal-(this._lockReticleAlpha??0))*(1-Math.exp(-clampedDt*(active?16:12)));
    this._lockReticleAlpha=Math.abs(goal-alpha)<0.01?goal:alpha;
    if(active){
      const tx=lockedEntry?.g?.position?.x??target.x;
      const ty=lockedEntry?.g?.position?.z??target.y;
      const rad=resolveLockReticleRadius(target,lockedEntry);
      this._lastLockPos={x:tx,y:ty,z:targetZ,radius:rad,fade:lockedEntry?.ghostOpacity??1};
    }
    const {outerRing,innerRing,pulseRing,chevrons,chevronMat,chevronBackMat}=reticle.userData;
    if(this._lockReticleAlpha<=0.01||!this._lastLockPos){
      reticle.visible=false;
      if(pulseRing){pulseRing.visible=false;if(pulseRing.material)pulseRing.material.opacity=0;}
      return;
    }
    const acquireRemain=Math.max(0,this._lockAcquireTimer??0);
    const acquiring=active&&acquireRemain>0;
    const u=acquiring?Math.min(1,1-acquireRemain/LOCK_ACQUIRE_DURATION):1;
    const easeOut=1-(1-u)*(1-u);
    const remainEase=acquiring?1-easeOut:0;
    const snapScale=acquiring?1+0.68*remainEase:1;
    const twist=acquiring?LOCK_TWIST_RAD*remainEase:0;
    const {x,y,z,radius,fade}=this._lastLockPos;
    const layerOpacity=this._lockReticleAlpha*fade;
    reticle.visible=true;
    reticle.position.set(x,z+0.06,y);
    reticle.scale.setScalar(radius);
    if(outerRing){
      outerRing.rotation.z=seconds*0.92+twist;
      outerRing.scale.setScalar(snapScale*(1+0.02*Math.sin(seconds*3.4)));
      outerRing.material.opacity=outerRing.userData.baseOpacity*layerOpacity;
    }
    if(innerRing){
      innerRing.rotation.z=-seconds*1.48-twist;
      innerRing.scale.setScalar(snapScale);
      innerRing.material.opacity=innerRing.userData.baseOpacity*layerOpacity;
    }
    if(pulseRing){
      if(acquiring){
        pulseRing.visible=true;
        pulseRing.scale.setScalar(0.85+0.90*easeOut);
        pulseRing.material.opacity=(pulseRing.userData.baseOpacity??0.92)*(1-u)*layerOpacity;
      }else{
        pulseRing.visible=false;
        pulseRing.material.opacity=0;
      }
    }
    if(chevrons){
      const pulse=0.5+0.5*Math.sin(seconds*5.2);
      const chevronPulseAlpha=0.78+0.22*pulse;
      chevrons.rotation.y=seconds*0.34;
      chevrons.scale.setScalar(acquiring?1.02+0.40*remainEase:0.96+0.12*pulse);
      if(chevronMat){
        chevronMat.color.copy(LOCK_BASE_CHEVRON_COLOR).lerp(LOCK_FLASH_COLOR,acquiring?(1-u)*(1-u):0);
        chevronMat.opacity=chevrons.userData.baseOpacity*layerOpacity*chevronPulseAlpha;
      }
      if(chevronBackMat)chevronBackMat.opacity=(chevronBackMat.userData?.baseOpacity??0.68)*layerOpacity*chevronPulseAlpha;
    }
  }
  dispose(){
    if(this.disposed)return;this.disposed=true;
    if (this._modelBudget) {
      this._modelBudget.setModelBudgetFrameDriver(this._budgetDriverToken, false);
      // 多场景共用队列，最后一个场景退出时才清理全局状态。
      if (!this._modelBudget.getModelBudgetDiagnostics().activeDrivers) this._modelBudget.clearModelBudgetQueue();
      this._modelBudget = null;
    }
    this.contacts?.dispose?.();
    if(this.structureGroup)this.clearStructure(true);
    this.__vfxEngine?.dispose();
    for(const entry of this.dynamic?.values()??[])this.removeDynamic(entry);
    this.dynamic?.clear();
    for(const id of this.elevationRigs?.keys()??[])this.removeElevation(id);
    for(const ripple of this.soundRipples?.values()??[])ripple.material.dispose();
    this.soundRipples?.clear();
    this.takeStartupNotices?.();
    this.clearHeroGhost();
    this.postPipeline?.dispose();
    if(this._heroStealthMaterials?.size){
      for(const [m,orig] of this._heroStealthMaterials){m.transparent=orig.transparent;m.opacity=orig.opacity;m.depthWrite=orig.depthWrite;}
      this._heroStealthMaterials.clear();
    }
    for(const mesh of [this.aimLine,this.dimPlane,this.footRing,this.dust,this.visionShroud]){
      if(mesh){mesh.geometry?.dispose?.();mesh.material?.dispose?.();}
    }
    const disposeSubtree=root=>{
      if(!root)return;
      const geos=new Set(),mats=new Set();
      root.traverse?.(o=>{
        if(o.geometry)geos.add(o.geometry);
        if(o.material){for(const m of Array.isArray(o.material)?o.material:[o.material])if(m)mats.add(m);}
      });
      for(const g of geos)g.dispose?.();
      for(const m of mats)m.dispose?.();
      root.removeFromParent?.();
    };
    if(this.heroChronoAura){disposeSubtree(this.heroChronoAura);this.heroChronoAura=null;}
    if(this.heroRepelAura){disposeSubtree(this.heroRepelAura);this.heroRepelAura=null;}
    this.geo?.charmHaloPlane?.dispose?.();
    this.geo?.charmHaloTorus?.dispose?.();
    if(this.lockReticle){
      const {outerRing,innerRing,pulseRing,chevronGeo,chevronMat,chevronBackGeo,chevronBackMat}=this.lockReticle.userData??{};
      outerRing?.geometry?.dispose?.();outerRing?.material?.dispose?.();
      innerRing?.geometry?.dispose?.();innerRing?.material?.dispose?.();
      pulseRing?.geometry?.dispose?.();pulseRing?.material?.dispose?.();
      chevronGeo?.dispose?.();chevronMat?.dispose?.();
      chevronBackGeo?.dispose?.();chevronBackMat?.dispose?.();
      this.lockReticle.removeFromParent?.();this.lockReticle=null;
    }
    this.blockMark?.material.dispose();
    this.ghostMaterial?.dispose();
    this.edgeGeo?.dispose();
    this.wallLineMaterial?.dispose();
    this.edgeWarningMaterial?.dispose();
    this.stairMaterial?.dispose();
    for(const material of this.structureMaterials?.values()??[])material.dispose();
    this.structureMaterials?.clear();
    super.dispose();
  }
  diagnostics(){const value=super.diagnostics();let count=0;this.scene.traverse(()=>count++);const stats=this.postPipeline?.lastRenderStats;return{...value,...(stats?{drawCalls:stats.drawCalls,triangles:stats.triangles}:{}),postQuality:this.postPipeline?.quality||'low',vfx:this.getVfxDiagnostics?.(),sceneObjects:count,dynamic:this.dynamic.size,structures:this.surfaceMeshes.length,floor:this.info,clip:this.clipValue,target:this.aimed?{id:this.aimed.id,x:this.aimed.x,y:this.aimed.y,z:this.aimed.z,surfaceId:this.aimed.surfaceId}:null};}
}

const visibilityView=createVisibilityView({THREE,visible,floorOf,floorMeta,wallFloor,CLIP_ABOVE});
const removeDynamic=visibilityView.removeDynamic;
visibilityView.removeDynamic=function(entry){
  this._modelBudget?.cancelModelTasksByOwner?.(entry.g);
  const data=entry.g.userData;
  for(const material of data.dewClonedMaterials??[])material.dispose();
  if(data.dewGroundHalo){
    data.dewGroundHalo.removeFromParent();
    data.dewGroundHalo.traverse(o=>{
      if(!o.isMesh)return;
      o.geometry.dispose();
      (o.userData.sharedMaterial??o.material).dispose();
      for(const m of [o.userData.ghostMaterials??[]].flat())m.dispose();
      delete o.userData.sharedMaterial;
      delete o.userData.ghostMaterials;
    });
  }
  toggleCharmHalo(entry,false,this);
  this.removeTelegraph(entry);removeDynamic.call(this,entry);data.releaseOrgans?.();data.releaseModel?.();
};
Object.assign(LayerScene.prototype, createBuildingView({THREE,themeTexture,THEMES,inside,heightAt,surfaces,visible,supportNear,floorOf,floorMeta,routeMarkers,STAIR_COLOR,ROOF_COLOR}), createEffectsView({THREE,ELEMENT_COLORS,trace,eye,supportNear}), visibilityView, createPickingView({THREE,visible,trace,eye,supportNear,floorOf}));

const baseTriggerLocalHit = LayerScene.prototype.triggerLocalHit;
LayerScene.prototype.triggerLocalHit = function(spec) {
  const result = baseTriggerLocalHit.call(this, spec);
  const isCrit = Boolean(spec?.crit);
  const isShatter = Boolean(spec?.shatter || spec?.armored);
  const isResonance = Boolean(spec?.resonance);
  const entities = this.__vfxEngine?.entities;
  entities?.triggerHitStop?.({ durationMs: isCrit || isShatter || isResonance ? 36 : 26 });
  entities?.triggerImpactShake?.({ kind: 'hit', crit: isCrit, shatter: isShatter, resonance: isResonance });
  this.postPipeline?.pulseImpact?.(isCrit || isResonance ? 0.105 : isShatter ? 0.085 : 0.055);
  return result;
};
