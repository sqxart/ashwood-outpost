import { resolveElementProfile } from './vfx-palette.mjs';
import {
  createArcBoltShaderMaterial, createPrismShieldShaderMaterial,
  createResidueShaderMaterial, createVortexShaderMaterial,
} from './vfx-shaders.mjs';

const { supports } = await import(import.meta.url.startsWith('file:') ? '../../src/space.mjs' : '/shared/space.mjs');

const residueVariants = { fire: 0, ice: 1, lightning: 2, plant: 3, space: 4, shadow: 5, wind: 6 };
const beams = new Set(['beam', 'refract-beam']);
const impacts = new Set(['burst', 'arc', 'explosion', 'landing']);
const shieldKinds = new Set(['shield', 'titan-aegis', 'parry']);
const pulses = new Set([...impacts, ...shieldKinds]);
const turn = 2 * Math.PI;

/** 无附加表现时返回 null；fields 数组内的旧记录可以由上下文补齐种类。 */
export function classifySpellForm(item, context = {}) {
  if (!item) return null;
  const kind = item.renderKind ?? context.renderKind ?? item.kind ?? context.kind;
  const element = item.element ?? context.element;
  const tag = String(item.tag ?? '').toLowerCase();
  if (item.kind === 'decoy' || kind === 'decoy') return 'decoy-totem';
  if (shieldKinds.has(item.kind) || shieldKinds.has(kind) || item.shield > 0 || item.wardShield > 0
      || item.reflect > 0 || item.abyssTacticalCounter === 'thorns') return 'prism-shield';
  if (item.kind === 'arc' || kind === 'arc' || (element === 'lightning'
      && (beams.has(kind) || beams.has(item.kind) || item.arc || /arc|chain|pulse/.test(tag)))) return 'lightning-chain';
  if (/black[-_ ]?hole|void|singularity/.test(tag)
      || element === 'space' && (kind === 'field' || item.pull > 0)) return 'blackhole';
  if ((element === 'wind' && kind === 'field') || (item.pull > 0 && element !== 'space')
      || /vortex|cyclone|wind|pull/.test(tag)) return 'vortex';
  if (element === 'ice' && (['field', 'burst', 'marker', 'explosion'].includes(kind) || /freez|frost/.test(tag))) return 'ice-prison';
  if (beams.has(kind) || impacts.has(kind) || kind === 'field') return 'residue';
  return null;
}

function palette(THREE, factory, element, clippingPlanes) {
  const { baseHex, coreHex, hdrBoost } = resolveElementProfile(element);
  return factory(THREE, { baseColor: baseHex, coreColor: coreHex, hdrBoost, clippingPlanes });
}

/** 快照坐标为 (x,y,高度 z)。老光束用中点和朝向；仅有命中点的电弧从斜上方落下。 */
function beamEnds(e) {
  const z = e.z ?? 0;
  if ([e.x1, e.y1, e.x2, e.y2].every(Number.isFinite)) {
    return { x1: e.x1, y1: e.y1, z1: e.z1 ?? z, x2: e.x2, y2: e.y2, z2: e.z2 ?? z };
  }
  const x = e.x ?? 0, y = e.y ?? 0;
  const angle = e.angle ?? Math.atan2(e.vy || 0, e.vx || 0);
  const dx = Math.cos(angle) * (e.length || 1), dy = Math.sin(angle) * (e.length || 1);
  if (e.kind === 'arc') return { x1: x-dx, y1: y-dy, z1: z+1.15, x2: x, y2: y, z2: z };
  return { x1: x-dx/2, y1: y-dy/2, z1: z, x2: x+dx/2, y2: y+dy/2, z2: z };
}

const spellFormTextures = new Map();
function getSpellFormTexture(THREE, kind) {
  if (spellFormTextures.has(kind)) return spellFormTextures.get(kind);
  if (typeof document === 'undefined' || typeof document.createElement !== 'function' || !THREE?.CanvasTexture) return null;
  const canvas = document.createElement('canvas');
  if (kind === 'wind-blade') {
    canvas.width = 256; canvas.height = 64;
  } else {
    canvas.width = 256; canvas.height = 256;
  }
  const ctx = canvas.getContext?.('2d');
  if (!ctx) return null;
  if (kind === 'wind-blade') {
    const w = canvas.width, h = canvas.height;
    ctx.clearRect(0, 0, w, h);
    for (let x = 0; x < w; x += 2) {
      const u = x / w;
      const env = Math.pow(Math.sin(Math.PI * u), 0.72) * (0.28 + 0.72 * u);
      const yMid = h * (0.54 - 0.08 * Math.sin(u * Math.PI));
      const half = Math.max(1.5, h * 0.42 * env);
      const grad = ctx.createLinearGradient(0, yMid - half, 0, yMid + half);
      grad.addColorStop(0, 'rgba(255,255,255,0)');
      grad.addColorStop(0.32, `rgba(255,255,255,${(0.36 * env).toFixed(3)})`);
      grad.addColorStop(0.58, `rgba(255,255,255,${(0.95 * env).toFixed(3)})`);
      grad.addColorStop(0.80, `rgba(255,255,255,${(0.44 * env).toFixed(3)})`);
      grad.addColorStop(1, 'rgba(255,255,255,0)');
      ctx.fillStyle = grad;
      ctx.fillRect(x, yMid - half, 3, half * 2);
    }
    ctx.strokeStyle = 'rgba(255,255,255,0.88)';
    ctx.lineWidth = 2.4; ctx.lineCap = 'round';
    ctx.beginPath(); ctx.moveTo(w * 0.14, h * 0.56); ctx.lineTo(w * 0.94, h * 0.52); ctx.stroke();
    ctx.strokeStyle = 'rgba(255,255,255,0.45)';
    ctx.lineWidth = 1.4;
    ctx.beginPath(); ctx.moveTo(w * 0.08, h * 0.34); ctx.lineTo(w * 0.78, h * 0.30); ctx.stroke();
  } else if (kind === 'accretion-halo') {
    const size = canvas.width, c = size / 2, rMax = size * 0.49;
    const grad = ctx.createRadialGradient(c, c, rMax * 0.16, c, c, rMax);
    grad.addColorStop(0, 'rgba(12,6,24,0.82)');
    grad.addColorStop(0.30, 'rgba(34,14,72,0.52)');
    grad.addColorStop(0.56, 'rgba(182,128,255,0.92)');
    grad.addColorStop(0.72, 'rgba(128,74,232,0.46)');
    grad.addColorStop(0.90, 'rgba(72,34,158,0.14)');
    grad.addColorStop(1, 'rgba(12,6,24,0)');
    ctx.fillStyle = grad; ctx.fillRect(0, 0, size, size);
    for (let i = 0; i < 6; i++) {
      const a0 = i * (Math.PI / 3) + 0.1;
      ctx.strokeStyle = 'rgba(232,208,255,0.84)';
      ctx.lineWidth = 3.2; ctx.lineCap = 'round';
      ctx.beginPath(); ctx.arc(c, c, rMax * 0.62, a0, a0 + 0.72); ctx.stroke();
      ctx.strokeStyle = 'rgba(176,120,255,0.54)';
      ctx.lineWidth = 2.0;
      ctx.beginPath(); ctx.arc(c, c, rMax * 0.76, a0 + 0.25, a0 + 0.95); ctx.stroke();
    }
  } else if (kind === 'rune-halo') {
    const size = canvas.width, c = size / 2, rMax = size * 0.49;
    const wash = ctx.createRadialGradient(c, c, rMax * 0.24, c, c, rMax);
    wash.addColorStop(0, 'rgba(255,255,255,0)');
    wash.addColorStop(0.56, 'rgba(255,255,255,0.14)');
    wash.addColorStop(0.78, 'rgba(255,255,255,0.46)');
    wash.addColorStop(0.90, 'rgba(255,255,255,0.82)');
    wash.addColorStop(1, 'rgba(255,255,255,0)');
    ctx.fillStyle = wash; ctx.fillRect(0, 0, size, size);
    for (let i = 0; i < 3; i++) {
      const a0 = i * ((Math.PI * 2) / 3) + 0.18;
      ctx.strokeStyle = 'rgba(255,255,255,0.92)';
      ctx.lineWidth = 4.2; ctx.lineCap = 'round';
      ctx.beginPath(); ctx.arc(c, c, rMax * 0.85, a0, a0 + 1.66); ctx.stroke();
      ctx.strokeStyle = 'rgba(255,255,255,0.52)';
      ctx.lineWidth = 2.0;
      ctx.beginPath(); ctx.arc(c, c, rMax * 0.70, a0 + 0.3, a0 + 1.44); ctx.stroke();
    }
    for (let i = 0; i < 12; i++) {
      const a = i * (Math.PI / 6);
      ctx.strokeStyle = i % 3 === 0 ? 'rgba(255,255,255,0.96)' : 'rgba(255,255,255,0.55)';
      ctx.lineWidth = i % 3 === 0 ? 2.8 : 1.5;
      ctx.beginPath();
      ctx.moveTo(c + Math.cos(a) * rMax * 0.72, c + Math.sin(a) * rMax * 0.72);
      ctx.lineTo(c + Math.cos(a) * rMax * 0.82, c + Math.sin(a) * rMax * 0.82);
      ctx.stroke();
    }
    for (let i = 0; i < 4; i++) {
      const a = i * (Math.PI * 0.5), rx = c + Math.cos(a) * rMax * 0.85, ry = c + Math.sin(a) * rMax * 0.85;
      ctx.save(); ctx.translate(rx, ry); ctx.rotate(a + Math.PI * 0.25);
      ctx.fillStyle = 'rgba(255,255,255,0.96)'; ctx.fillRect(-3.8, -3.8, 7.6, 7.6); ctx.restore();
    }
  }
  const tex = new THREE.CanvasTexture(canvas);
  tex.needsUpdate = true;
  spellFormTextures.set(kind, tex);
  return tex;
}

function createWindRibbonGeometry(THREE, innerR = 0.76, outerR = 1.08, arc = Math.PI * 1.55, segments = 36) {
  const positions = new Float32Array((segments + 1) * 2 * 3);
  const uvs = new Float32Array((segments + 1) * 2 * 2);
  const indices = [];
  for (let i = 0; i <= segments; i++) {
    const u = i / segments;
    const a = u * arc;
    const ca = Math.cos(a), sa = Math.sin(a);
    const yLift = Math.sin(u * Math.PI) * 0.08;
    const taper = 0.35 + 0.65 * Math.sin(u * Math.PI);
    const rIn = innerR + (outerR - innerR) * (1 - taper) * 0.5;
    const rOut = outerR - (outerR - innerR) * (1 - taper) * 0.25;
    const vBase = i * 2;
    positions[vBase * 3] = ca * rIn;
    positions[vBase * 3 + 1] = yLift;
    positions[vBase * 3 + 2] = sa * rIn;
    uvs[vBase * 2] = u;
    uvs[vBase * 2 + 1] = 0;
    positions[(vBase + 1) * 3] = ca * rOut;
    positions[(vBase + 1) * 3 + 1] = yLift + 0.025;
    positions[(vBase + 1) * 3 + 2] = sa * rOut;
    uvs[(vBase + 1) * 2] = u;
    uvs[(vBase + 1) * 2 + 1] = 1;
    if (i < segments) {
      indices.push(vBase, vBase + 1, vBase + 2, vBase + 1, vBase + 3, vBase + 2);
    }
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  geo.setAttribute('uv', new THREE.BufferAttribute(uvs, 2));
  geo.setIndex(indices);
  geo.computeVertexNormals();
  return geo;
}

/** 共享几何和着色程序常驻；场景中的挂件只保存自己这一份动画状态。 */
export function createSpellFormsController({ THREE, scene, clippingPlanes = [], oneShotsFromHost = false }) {
  const geometry = {
    funnel: new THREE.CylinderGeometry(1, 0.16, 1, 32, 5, true).translate(0, 0.5, 0),
    disc: new THREE.RingGeometry(0.18, 1, 48, 4).rotateX(-Math.PI/2),
    ring: new THREE.TorusGeometry(1, 0.025, 5, 48).rotateX(-Math.PI/2),
    blade: createWindRibbonGeometry(THREE),
    spike: new THREE.ConeGeometry(0.17, 1, 5).translate(0, 0.5, 0),
    core: new THREE.SphereGeometry(1, 20, 12),
    prism: new THREE.IcosahedronGeometry(1, 0),
    pillar: new THREE.OctahedronGeometry(1),
    bolt: new THREE.PlaneGeometry(1, 0.76, 24, 1).rotateX(-Math.PI/2),
    ground: new THREE.PlaneGeometry(2, 2).rotateX(-Math.PI/2),
  };
  // 每种材质登记一个真实的预热几何，释放表与预热组分开持有。
  const samples = new Map();
  function sample(mat, geo) {
    samples.set(mat, geo);
    return mat;
  }
  function solid(color, geo, opacity = 1) {
    return sample(new THREE.MeshBasicMaterial({ color, opacity, transparent: opacity < 1,
      depthWrite: opacity === 1, clippingPlanes }), geo);
  }
  function crystal(color, geo) {
    return sample(new THREE.MeshPhongMaterial({ color, emissive: color, emissiveIntensity: 0.32,
      flatShading: true, shininess: 80, transparent: true, opacity: 0.88, depthWrite: false, clippingPlanes }), geo);
  }

  const windBladeTex = getSpellFormTexture(THREE, 'wind-blade');
  const accretionTex = getSpellFormTexture(THREE, 'accretion-halo');
  const runeHaloTex = getSpellFormTexture(THREE, 'rune-halo');
  const wind = sample(palette(THREE, createVortexShaderMaterial, 'wind', clippingPlanes), geometry.funnel);
  const space = sample(palette(THREE, createVortexShaderMaterial, 'space', clippingPlanes), geometry.disc);
  space.uniforms.uSingularity.value = 1;
  space.uniforms.uSwirlSpeed.value = 1.65;
  const arc = sample(palette(THREE, createArcBoltShaderMaterial, 'lightning', clippingPlanes), geometry.bolt);
  const shield = sample(palette(THREE, createPrismShieldShaderMaterial, 'space', clippingPlanes), geometry.prism);
  const ice = crystal(0x70d4f2, geometry.spike);
  const dark = solid(0x0c0618, geometry.core, 0.66);
  const rimGeo = accretionTex ? geometry.ground : geometry.ring;
  const rim = sample(new THREE.MeshBasicMaterial({
    ...(accretionTex ? { map: accretionTex, color: 0xffffff } : { color: 0xb292ff }),
    opacity: 0.9, transparent: true, depthWrite: false, side: THREE.DoubleSide, clippingPlanes,
  }), rimGeo);
  const mint = sample(new THREE.MeshBasicMaterial({
    ...(windBladeTex ? { map: windBladeTex } : {}),
    color: 0x9ff9e4, opacity: windBladeTex ? 0.92 : 0.8,
    transparent: true, depthWrite: false, side: THREE.DoubleSide, clippingPlanes,
  }), geometry.blade);
  const decoyMaterials = new Map();
  function getDecoyMaterials(element) {
    const profile = resolveElementProfile(element, 'plant');
    if (decoyMaterials.has(profile.key)) return decoyMaterials.get(profile.key);
    const pillarMat = crystal(profile.key === 'plant' ? 0x42d2ad : profile.baseHex, geometry.pillar);
    const haloGeo = runeHaloTex ? geometry.ground : geometry.ring;
    const haloMat = sample(new THREE.MeshBasicMaterial({
      ...(runeHaloTex ? { map: runeHaloTex } : {}),
      color: profile.baseHex, opacity: runeHaloTex ? 0.88 : 0.78,
      transparent: true, depthWrite: false, side: THREE.DoubleSide, clippingPlanes,
    }), haloGeo);
    const bladeMat = sample(new THREE.MeshBasicMaterial({
      ...(windBladeTex ? { map: windBladeTex } : {}),
      color: profile.coreHex, opacity: windBladeTex ? 0.9 : 0.8,
      transparent: true, depthWrite: false, side: THREE.DoubleSide, clippingPlanes,
    }), geometry.blade);
    const entry = { profile, pillarMat, haloGeo, haloMat, bladeMat };
    decoyMaterials.set(profile.key, entry);
    return entry;
  }
  const tracked = new Map(), flashes = new Set(), seen = new Set();
  let generation = 0, cursor = 0, serial = 0;

  function mesh(geo, mat) {
    const part = new THREE.Mesh(geo, mat);
    Object.assign(part.userData, { sharedResource: true, sharedGeometry: true, sharedMaterial: true });
    return part;
  }
  const residues = Array.from({ length: 24 }, () => {
    const material = sample(createResidueShaderMaterial(THREE, { clippingPlanes }), geometry.ground);
    const mark = mesh(geometry.ground, material);
    mark.name = 'residue';
    mark.visible = false;
    mark.renderOrder = 2;
    scene?.add(mark);
    return { mark, age: 0, duration: 0 };
  });

  function spawnResidue({ x = 0, y = 0, z = 0, element, radius = 1, duration = 1.25 }, delay = 0) {
    const slot = residues[cursor];
    cursor = (cursor + 1) % residues.length;
    const { mark } = slot, u = mark.material.uniforms, profile = resolveElementProfile(element);
    slot.age = -delay;
    slot.duration = Math.max(0.05, duration);
    mark.position.set(x, z + 0.045, y);
    mark.scale.setScalar(radius);
    mark.visible = !delay;
    u.uBaseColor.value.setHex(profile.baseHex);
    u.uCoreColor.value.setHex(profile.coreHex);
    u.uBoost.value = profile.hdrBoost;
    u.uVariant.value = residueVariants[profile.key] ?? 0;
    u.uProgress.value = 0;
  }

  function impact(e, kind, delay = 0) {
    if (beams.has(kind) || kind === 'arc') {
      const { x2, y2, z2 } = beamEnds(e);
      spawnResidue({ x: x2, y: y2, z: z2, element: e.element ?? (kind === 'arc' ? 'lightning' : 'space'),
        radius: e.radius ?? Math.max(0.55, (e.width ?? 0.25) * 2.5) }, delay);
    } else {
      spawnResidue({ x: e.x, y: e.y, z: e.z, element: e.element, radius: e.radius ?? (kind === 'field' ? 2 : 1.3) }, delay);
    }
  }

  function emitPull(e, type, particles) {
    if (type !== 'vortex' && type !== 'blackhole') return;
    const singular = type === 'blackhole';
    particles?.emitBurst({ x: e.x, y: e.y, z: (e.z ?? 0)+0.45, element: e.element ?? (singular ? 'space' : 'wind'),
      count: 6, life: 0.8, speed: 0.32, spread: (e.radius ?? 1.6)*1.5, upward: singular ? 0.8 : 2,
      inward: singular ? 9 : 4, swirl: singular ? 4 : 7 });
  }

  /** 同材质同帧可绘多次，每次上传当前挂件参数，不让相邻护盾或电弧串色串相位。 */
  function drawUniforms(rec, material) {
    const u = material.uniforms;
    u.uProgress.value = rec.progress;
    u.uTime.value = rec.seconds;
    u.uOpacity.value = rec.opacity;
    if (u.uSeed) u.uSeed.value = rec.seed;
    if (u.uPulse) u.uPulse.value = rec.pulse;
    if (u.uPull) {
      u.uPull.value = rec.item.pull || 0;
      u.uOvercharged.value = rec.item.overcharged ? 1 : 0;
    }
    material.uniformsNeedUpdate = true;
  }

  function updateBlackholeCore(core, item, age = 0) {
    const r = Math.max(0.8, item?.radius ?? 1.6);
    const yScale = Math.min(2.3, r);
    const worldR = Math.min(0.42, Math.max(0.26, 0.22 + r * 0.04)) * (1 + 0.04 * Math.sin(age * 5));
    core.scale.set(worldR / r, worldR / yScale, worldR / r);
    core.position.y = 0.54;
  }

  function build(type, item) {
    const root = new THREE.Group();
    const rec = { root, type, item, age: 0, seconds: 0, progress: 0, opacity: 1, pulse: 1, seed: ++serial,
      life: Infinity, anchor: null, nextEmission: 0 };
    root.name = type;
    function part(geo, mat) {
      const m = mesh(geo, mat);
      if (mat.isShaderMaterial) m.onBeforeRender = () => drawUniforms(rec, mat);
      root.add(m);
      return m;
    }
    switch (type) {
      case 'vortex': {
        part(geometry.funnel, wind);
        const inner = part(geometry.funnel, wind);
        inner.scale.set(0.69, 0.83, 0.69);
        inner.scale.x *= -1;
        const lip = part(geometry.blade, mint);
        lip.scale.setScalar(0.85);
        lip.rotation.z = 0.18;
        break;
      }
      case 'blackhole': {
        const core = part(geometry.core, dark);
        updateBlackholeCore(core, item, 0);
        const disc = part(geometry.disc, space);
        disc.rotation.z = 0.35;
        disc.position.y = 0.55;
        const halo = part(rimGeo, rim);
        halo.name = 'blackholeAccretionHalo';
        halo.position.y = 0.51;
        break;
      }
      case 'ice-prison':
        for (let i = 0; i < 8; i++) {
          const a = turn*i/8, spike = part(geometry.spike, ice);
          spike.position.set(0.69*Math.cos(a), 0, 0.69*Math.sin(a));
          spike.rotation.set(0, -a, 0.28 + 0.06*(i%3), 'YXZ');
          spike.scale.y = 0.6 + 0.19*(i%3);
        }
        break;
      case 'lightning-chain':
        part(geometry.bolt, arc);
        break;
      case 'prism-shield':
        part(geometry.prism, shield).position.y = 0.86;
        break;
      case 'decoy-totem': {
        const { profile, pillarMat, haloGeo, haloMat, bladeMat } = getDecoyMaterials(item?.element);
        root.userData.element = profile.key;
        const body = part(geometry.pillar, pillarMat);
        body.name = 'decoyPillar';
        body.scale.set(0.32, 0.8, 0.32);
        const runeHalo = part(haloGeo, haloMat);
        runeHalo.name = 'decoyRuneHalo';
        runeHalo.position.y = 0.045;
        if (runeHaloTex) runeHalo.scale.setScalar(0.86);
        const spiritBlade = part(geometry.blade, bladeMat);
        spiritBlade.name = 'decoySpiritBlade';
        spiritBlade.scale.setScalar(0.64);
        break;
      }
    }
    scene?.add(root);
    return rec;
  }

  function place(rec) {
    const { root, type, item: e } = rec;
    if (type === 'lightning-chain') {
      const { x1, y1, z1, x2, y2, z2 } = beamEnds(e);
      const dx = x2-x1, dy = y2-y1, dz = z2-z1;
      root.position.set((x1+x2)/2, (z1+z2)/2+0.74, (y1+y2)/2);
      root.rotation.set(0, -Math.atan2(dy,dx), Math.atan2(dz,Math.hypot(dx,dy)), 'YXZ');
      root.scale.set(Math.hypot(dx,dy,dz), 1, Math.max(0.36, (e.width ?? 0.25)*2));
    } else {
      root.position.set(e.x ?? 0, (e.z ?? 0)+0.055, e.y ?? 0);
      let radius = e.radius ?? 1.6;
      if (type === 'decoy-totem') radius = Math.max(0.55, (e.radius ?? 0.3)*2);
      if (type === 'prism-shield') radius = rec.anchor ? 1 : (e.radius ?? 1);
      root.scale.set(radius, type === 'prism-shield' || type === 'decoy-totem' ? 1 : Math.min(2.3, radius), radius);
    }
  }

  function animateForm(rec, dt, seconds) {
    const { root, type, age } = rec;
    const [first, second, third] = root.children;
    const progress = age / rec.life;
    rec.pulse = Math.max(0, rec.pulse - dt*1.9);
    rec.seconds = seconds;
    rec.progress = progress;
    rec.opacity = 1 - progress*progress;
    if (rec.anchor) {
      root.visible = rec.anchor.visible;
      if (rec.entity) root.position.copy(rec.anchor.position);
    }
    switch (type) {
      case 'vortex':
        first.rotation.y = age*1.8;
        second.rotation.y = -age*2.4;
        third.rotation.y = -age*2;
        third.position.y = 0.86 + 0.08*Math.sin(age*3);
        break;
      case 'blackhole': {
        const cycle = (age*0.85)%1;
        updateBlackholeCore(first, rec.item, age);
        second.rotation.y = age*0.85;
        third.scale.setScalar(1-cycle*0.75);
        third.rotation.z = -0.2;
        third.rotation.y = -age*1.45;
        break;
      }
      case 'ice-prison':
        root.rotation.y = age*0.16;
        root.scale.y = Math.min(2.3, rec.item.radius ?? 1.6) * Math.min(1, 0.06+age*6) * (1-progress**4);
        break;
      case 'prism-shield':
        first.rotation.y = age*0.32;
        first.scale.setScalar(1.04+rec.pulse*0.09);
        break;
      case 'decoy-totem':
        first.rotation.y = age*1.3;
        first.position.y = 1.05+0.09*Math.sin(age*3);
        second.rotation.y = age*0.55;
        third.position.y = 0.45+0.12*Math.sin(age*2.2);
        third.rotation.y = -age*2;
        break;
    }
  }

  /** 宿主已经为补帧与实时事件统一去重，独立预览则在同步快照时检测事件边沿。 */
  function triggerOneShot(e, particles, seconds = 0, time, space) {
    if (!pulses.has(e.kind)) return;
    const type = classifySpellForm(e);
    const life = Number.isFinite(e.until) && Number.isFinite(time)
      ? Math.max(0.05, e.until-time) : (e.duration ?? 0.45);
    if (type && type !== 'residue') {
      const rec = build(type, e);
      rec.life = Math.max(0.05, life);
      place(rec);
      animateForm(rec, 0, seconds);
      flashes.add(rec);
      emitPull(e, type, particles);
    }
    if (e.kind === 'landing') {
      // 只取撞击点下方紧邻的可行走支撑，楼板上表面允许浮点误差。
      const z = e.z ?? 0;
      let floor = null;
      for (const surface of (space && supports(space, e.x, e.y)) || []) {
        const gap = z - surface.height;
        if (gap >= -0.001 && gap <= 0.15 && (floor == null || surface.height > floor)) floor = surface.height;
      }
      if (floor != null) impact({ ...e, z: floor }, e.kind);
      return floor;
    }
    if (impacts.has(e.kind)) impact(e, e.kind, e.kind === 'burst' ? life : 0);
  }

  function track(key, e, kind, anchor, particles, seconds, entity = false) {
    const type = classifySpellForm(e, { renderKind: kind });
    let rec = tracked.get(key);
    if (!type) return;
    const decoyChanged = type === 'decoy-totem'
      && rec?.root?.userData?.element
      && rec.root.userData.element !== resolveElementProfile(e.element, 'plant').key;
    if (rec?.type !== type || decoyChanged) {
      rec?.root?.removeFromParent();
      // 普通领域与光束只记落点，消失时生成残痕。
      rec = type === 'residue' ? { type } : build(type, e);
      tracked.set(key, rec);
    }
    if (rec.entity && ((e.lastHitAt ?? 0) > (rec.item.lastHitAt ?? 0)
        || e.shield < rec.item.shield || e.wardShield < rec.item.wardShield)) rec.pulse = 1;
    Object.assign(rec, { item: e, kind, generation, anchor, entity });
    if (!rec.root) return;
    place(rec);
    animateForm(rec, 0, seconds);
    if ((type === 'vortex' || type === 'blackhole') && seconds >= rec.nextEmission && rec.root.visible) {
      emitPull(e, type, particles);
      rec.nextEmission = seconds+0.28;
    }
  }

  function syncFromSnapshot(host, state, particles, seconds = 0) {
    generation++;
    const combat = state.combat ?? state;
    for (const e of combat.fields ?? []) {
      track('field:'+e.id, e, 'field', host.spellMeshes?.get(e.id), particles, seconds);
    }
    for (const e of combat.effects ?? []) {
      const kind = e.renderKind ?? e.kind;
      if (pulses.has(kind)) {
        const id = e.id ?? e;
        if (oneShotsFromHost || seen.has(id)) continue;
        seen.add(id);
        if (seen.size > 600) seen.delete(seen.values().next().value);
        triggerOneShot(e, particles, seconds, state.time, state.space);
      } else if (beams.has(kind) || kind === 'field' || kind === 'marker') {
        track(kind+':'+e.id, e, kind, host.spellMeshes?.get(e.id), particles, seconds);
      }
    }
    for (const [id, { e, g }] of host.dynamic ?? []) {
      if (e && e.hp !== 0) track('entity:'+id, e, e.kind, g, particles, seconds, true);
    }
    if (host.hero && state.world) track('hero', state.world, 'hero', host.hero, particles, seconds, true);
    for (const [key, rec] of tracked) {
      if (rec.generation === generation) continue;
      if ((rec.kind === 'field' || beams.has(rec.kind)) && rec.anchor?.visible !== false) impact(rec.item, rec.kind);
      rec.root?.removeFromParent();
      tracked.delete(key);
    }
  }

  function update(dt, seconds) {
    for (const rec of tracked.values()) {
      if (!rec.root) continue;
      rec.age += dt;
      animateForm(rec, dt, seconds);
    }
    for (const rec of flashes) {
      rec.age += dt;
      if (rec.age >= rec.life) {
        rec.root.removeFromParent();
        flashes.delete(rec);
      } else animateForm(rec, dt, seconds);
    }
    for (const slot of residues) {
      if (!slot.duration) continue;
      slot.age += dt;
      slot.mark.visible = slot.age >= 0 && slot.age < slot.duration;
      if (slot.age >= slot.duration) slot.duration = 0;
      if (slot.mark.visible) slot.mark.material.uniforms.uProgress.value = slot.age/slot.duration;
    }
  }

  function clear() {
    for (const rec of tracked.values()) rec.root?.removeFromParent();
    for (const rec of flashes) rec.root.removeFromParent();
    tracked.clear();
    flashes.clear();
    seen.clear();
    for (const slot of residues) {
      slot.mark.visible = false;
      slot.duration = 0;
    }
    cursor = generation = serial = 0;
  }

  function syncAttachments() {
    for (const rec of tracked.values()) {
      if (!rec.root || !rec.entity || !rec.anchor) continue;
      rec.root.visible = rec.anchor.visible;
      rec.root.position.copy(rec.anchor.position);
    }
  }

  return {
    syncFromSnapshot, syncAttachments, update, triggerOneShot, spawnResidue, clear,
    collectWarmupTargets(group, warmupResources) {
      // 全部资源归控制器所有，预热组只借用引用。
      for (const [mat, geo] of samples) group.add(mesh(geo, mat));
    },
    getDiagnostics() {
      let activeForms = flashes.size;
      for (const rec of tracked.values()) if (rec.root) activeForms++;
      return { activeForms, activeResidues: residues.filter(slot => slot.mark.visible).length };
    },
    dispose() {
      clear();
      for (const slot of residues) slot.mark.removeFromParent();
      residues.length = 0;
      decoyMaterials.clear();
      for (const mat of samples.keys()) mat.dispose();
      samples.clear();
      for (const key of Object.keys(geometry)) {
        geometry[key].dispose();
        delete geometry[key];
      }
    },
  };
}
