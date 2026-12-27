import { fieldFringe } from './woodland-fringe.mjs';
import { createSpellFormsController } from './vfx-spell-forms.mjs';
import { createBoltGeometryCache } from './woodland-bolts.mjs';
import {
  COMPAT_ELEMENT_COLORS,
  EFFECT_KIND_SPECS,
  resolveElementProfile,
} from './vfx-palette.mjs';
import {
  createBeamShaderMaterial,
  createFieldShaderMaterial,
  createGlowDiscMaterial,
  createSlashShaderMaterial,
} from './vfx-shaders.mjs';
import {
  OneShotRingPool,
  RibbonTrailPool,
  ShieldShardPool,
  StylizedParticlePool,
} from './vfx-particles.mjs';
import { EntityVfxController, ensureHitFresnelMaterial } from './vfx-hit-react.mjs';
import { useWorldMap } from '../woodland-ground.mjs';
import { EnemyOcclusionGhostPool } from './vfx-occlusion-ghost.mjs';
import { FloatingNumberPool } from './vfx-floating-text.mjs';

/** 支持随世界或回放位置一起重置的飘字池。 */
class WorldFloatingNumberPool extends FloatingNumberPool {
  /** 同步清空待绘制的数字与已提交的字形实例，复用原有图集。 */
  clear() {
    this._numbers.length = 0;
    this.mesh.count = 0;
  }
}

/**
 * 构建可复用的《灰林前哨》VFX 引擎实例（可挂载于 LayerScene 或独立预览画布）。
 */
export function createVfxEngine({
  THREE,
  scene,
  clippingPlanes = null,
  particleCapacity = 640,
  ringCapacity = 48,
  trailCapacity = 64,
} = {}) {
  const clips = clippingPlanes || [];
  const spellForms = createSpellFormsController({ THREE, scene, clippingPlanes: clips, oneShotsFromHost: true });
  const particles = new StylizedParticlePool({
    THREE,
    scene,
    capacity: particleCapacity,
    clippingPlanes: clips,
  });
  const rings = new OneShotRingPool({
    THREE,
    scene,
    createFieldMaterial: createFieldShaderMaterial,
    capacity: ringCapacity,
    clippingPlanes: clips,
  });
  const trails = new RibbonTrailPool({
    THREE,
    scene,
    maxTrails: trailCapacity,
    pointsPerTrail: 10,
    clippingPlanes: clips,
  });
  const entities = new EntityVfxController({ THREE, clippingPlanes: clips });
  const shards = new ShieldShardPool({ THREE, scene, capacity: 96, clippingPlanes: clips });
  const occlusionGhosts = new EnemyOcclusionGhostPool({ THREE, scene });
  const floatingNumbers = new WorldFloatingNumberPool({ THREE, scene, maxGlyphs: 256 });

  let activeHost = null;
  const boltGeometry = createBoltGeometryCache(THREE);

  const seenOneShots = new Set();
  const prevProjectiles = new Map(); // id -> { x, y, z, element, vx, vy }
  const fieldEmissionTimers = new Map(); // id -> lastEmitTime
  const pendingSlashes = new Set();
  const recentExpiredLocalSlashes = [];
  const consumedDelayedSlashIds = new Set();
  const localDashes = [], localHits = [];
  const localHitEchoes = new Set();
  let lastSeconds = 0;
  let lastLocalDashBurst = null;
  let lastLocalCastRune = null;
  const warmedShaderModes = new Set();
  const warming = new Map();
  let engineDisposed = false;
  const warmupBatches = new Set();
  function releaseBatch(resources) {
    if (!warmupBatches.delete(resources)) return;
    for (const geo of resources.geometries) geo.dispose();
    for (const mat of resources.materials) mat.dispose();
    for (const tex of resources.textures ?? []) tex.dispose();
  }
  function disposeWarmupResources() {
    warming.clear();
    for (const resources of warmupBatches) releaseBatch(resources);
  }

  /** 首次看到事件时返回真，按到达顺序只保留最近的 600 个不同 ID。 */
  function rememberOneShot(id) {
    if (seenOneShots.has(id)) return false;
    seenOneShots.add(id);
    if (seenOneShots.size > 600) seenOneShots.delete(seenOneShots.values().next().value);
    return true;
  }

  /**
   * 同步挥砍刀光 & 剑气组：
   * 严格保持 sword-wave=4 子网格、slash=3/4 子网格、+Z 弧顶外径 0.92 与 ownGeometry=true 的测试契约，
   * 同时全部替换为极坐标扫掠 + 噪声溶解 Shader 材质，实现质的飞跃。
   */
  function buildSwordGroup(e, g = new THREE.Group()) {
    const wave = e.renderKind === 'bolt';
    g.name = wave ? 'swordWave' : 'swordSlash';

    const elKey = !e.element || e.element === 'wind' ? 'neutral' : e.element;
    const prof = resolveElementProfile(elKey, 'neutral');
    const arc = wave ? Math.PI * 0.76 : ((e.arc || 95) * Math.PI) / 180;
    const weaponStyle = wave ? 0 : e.weapon === 'greatsword' ? 1 : e.weapon === 'rapier' ? 2 : 0;

    const ringGeo = (inner, outer, segments) => {
      const geo = new THREE.RingGeometry(
        inner,
        outer,
        segments,
        1,
        -arc / 2,
        arc,
      );
      geo.rotateZ(-Math.PI / 2);
      geo.rotateX(-Math.PI / 2);
      return geo;
    };

    const addShaderPart = (name, geo, mat, opacity, y = 0) => {
      mat.opacity = opacity;
      mat.uniforms.uOpacity.value = opacity;
      const m = new THREE.Mesh(geo, mat);
      m.name = name;
      m.position.y = y;
      m.userData.ownGeometry = true;
      m.userData.baseOpacity = opacity;
      m.userData.isVfxShader = true;
      g.add(m);
      return m;
    };

    /** 沿前锋/后缘成对折线构造宽实楔形刀浪网格（uv.x=翼展0..1, uv.y=后缘0..前锋1）。 */
    const addChevronBladeGeo = (frontPts, backPts) => {
      const count = frontPts.length;
      const positions = new Float32Array(count * 2 * 3);
      const uvs = new Float32Array(count * 2 * 2);
      const indices = [];
      for (let i = 0; i < count; i++) {
        const f = frontPts[i];
        const b = backPts[i];
        const t = count > 1 ? i / (count - 1) : 0;
        const vi = i * 6;
        positions[vi] = b[0];
        positions[vi + 1] = 0;
        positions[vi + 2] = b[1];
        positions[vi + 3] = f[0];
        positions[vi + 4] = 0;
        positions[vi + 5] = f[1];
        const ui = i * 4;
        uvs[ui] = t; uvs[ui + 1] = 0;
        uvs[ui + 2] = t; uvs[ui + 3] = 1;
        if (i < count - 1) {
          const base = i * 2;
          indices.push(base, base + 1, base + 2, base + 1, base + 3, base + 2);
        }
      }
      const geo = new THREE.BufferGeometry();
      geo.setAttribute('position', new THREE.BufferAttribute(positions, 3));
      geo.setAttribute('uv', new THREE.BufferAttribute(uvs, 2));
      geo.setIndex(indices);
      return geo;
    };

    const addBand = (name, inner, outer, segments, baseColor, coreColor, hdrBoost, opacity, y = 0) => {
      const material = createSlashShaderMaterial(THREE, {
        baseColor, coreColor, hdrBoost, arcRad: arc,
        innerRadius: inner, outerRadius: outer, maxRadius: outer > 1 ? 1.24 : 1.04,
        isWave: wave, isCombo3: e.combo === 3, weaponStyle, sweepDir: e.combo === 2 ? -1 : 1,
        pierce: e.dashStrike || e.finisherKind === 'star-pierce', clippingPlanes: clips,
      });
      addShaderPart(name, ringGeo(inner, outer, segments), material, opacity, y);
    };
    if (wave && e.weapon === 'rapier') {
      const outerFront = [[-0.86, -0.42], [-0.54, 0.16], [-0.26, 0.36], [0, 0.92], [0.26, 0.36], [0.54, 0.16], [0.86, -0.42]];
      const outerBack = [[-0.68, -0.64], [-0.36, -0.18], [-0.15, 0.02], [0, 0.30], [0.15, 0.02], [0.36, -0.18], [0.68, -0.64]];
      const coreFront = [[-0.78, -0.34], [-0.50, 0.17], [-0.24, 0.36], [0, 0.91], [0.24, 0.36], [0.50, 0.17], [0.78, -0.34]];
      const coreBack = [[-0.70, -0.46], [-0.43, 0.04], [-0.19, 0.21], [0, 0.72], [0.19, 0.21], [0.43, 0.04], [0.70, -0.46]];
      addShaderPart('剑气外缘', addChevronBladeGeo(outerFront, outerBack), createSlashShaderMaterial(THREE, {
        baseColor: prof.baseHex, coreColor: prof.coreHex, rimColor: prof.rimHex,
        hdrBoost: prof.hdrBoost, arcRad: arc, zigzag: true, weaponStyle: 2, isWave: true, clippingPlanes: clips,
      }), 0.94, 0);
      addShaderPart('剑气白芯', addChevronBladeGeo(coreFront, coreBack), createSlashShaderMaterial(THREE, {
        baseColor: prof.coreHex, coreColor: 0xffffff, rimColor: prof.baseHex,
        hdrBoost: prof.hdrBoost * 1.25, arcRad: arc, zigzag: true, weaponStyle: 2, isWave: true, clippingPlanes: clips,
      }), 1, 0.016);
      for (const side of [-1, 1]) {
        const wingFront = [[side * 0.28, 0.16], [side * 0.48, -0.12], [side * 0.68, -0.38], [side * 0.84, -0.44]];
        const wingBack = [[side * 0.14, -0.35], [side * 0.30, -0.62], [side * 0.46, -0.86], [side * 0.62, -0.95]];
        addShaderPart('剑意尾迹', addChevronBladeGeo(wingFront, wingBack), createSlashShaderMaterial(THREE, {
          baseColor: prof.baseHex, coreColor: prof.coreHex, rimColor: prof.rimHex,
          hdrBoost: prof.hdrBoost * 0.92, arcRad: arc, zigzag: true, weaponStyle: 2, isWave: true, clippingPlanes: clips,
        }), 0.68, -0.008);
      }
    } else if (wave) {
      addBand('剑气外缘', 0.42, 0.92, 24, prof.baseHex, prof.coreHex, prof.hdrBoost, 0.92);
      addBand('剑气白芯', 0.74, 0.91, 24, prof.coreHex, 0xffffff, prof.hdrBoost * 1.15, 1, 0.015);
      for (const side of [-1, 1]) {
        const geo = new THREE.PlaneGeometry(0.18, 1.15);
        geo.rotateX(-Math.PI / 2);
        const tailMat = createGlowDiscMaterial(THREE, {
          color: prof.baseHex,
          hdrBoost: prof.hdrBoost * 0.85,
          additive: false,
        });
        const tail = addShaderPart('剑意尾迹', geo, tailMat, 0.45, -0.01);
        tail.position.set(side * 0.62, -0.01, -0.32);
        tail.rotation.y = side * -0.32;
      }
    } else if (weaponStyle === 2) {
      const star = e.finisherKind === 'star-pierce';
      const specs = star
        ? [
          { name: '前刺星芒', width: 0.48, rotY: -0.14, posX: -0.055, pulseStart: 0, accent: false, opacity: 1, y: 0, scaleZ: 0.96 },
          { name: '前刺星芒', width: 0.52, rotY: 0, posX: 0, pulseStart: 0.25, accent: false, opacity: 1, y: 0.014, scaleZ: 1.06 },
          { name: '前刺星芒', width: 0.48, rotY: 0.14, posX: 0.055, pulseStart: 0.5, accent: false, opacity: 1, y: 0.028, scaleZ: 1.0 },
          { name: '星芒白芯', width: 0.42, rotY: 0.06, posX: 0.025, pulseStart: 0.14, accent: true, opacity: 0.92, y: 0.038, scaleZ: 1.12 },
        ]
        : e.dashStrike
          ? [
            { name: '前刺星芒', width: 0.58, rotY: 0, posX: 0, pulseStart: 0, accent: false, opacity: 1, y: 0, scaleZ: 1.15 },
            { name: '星芒白芯', width: 0.44, rotY: 0, posX: 0, pulseStart: 0.02, accent: true, opacity: 0.92, y: 0.015, scaleZ: 1.2 },
            { name: '破风星芒', width: 0.42, rotY: 0.06, posX: 0.02, pulseStart: 0.08, accent: false, opacity: 0.82, y: 0.028, scaleZ: 1.05 },
          ]
        : [
          { name: '前刺星芒', width: 0.48, rotY: 0, posX: 0, pulseStart: 0, accent: false, opacity: 1, y: 0, scaleZ: 1.0 },
          { name: '星芒白芯', width: 0.38, rotY: 0, posX: 0, pulseStart: 0.04, accent: true, opacity: 0.78, y: 0.015, scaleZ: 1.04 },
        ];
      for (const spec of specs) {
        const geo = new THREE.PlaneGeometry(spec.width, 1);
        geo.rotateX(-Math.PI / 2);
        geo.translate(0, 0, 0.5);
        const mat = createSlashShaderMaterial(THREE, {
          baseColor: spec.accent ? 0xffffff : prof.baseHex,
          coreColor: spec.accent ? 0xffffff : prof.coreHex,
          rimColor: spec.accent ? prof.coreHex : prof.rimHex,
          hdrBoost: spec.accent ? prof.hdrBoost * 1.15 : prof.hdrBoost,
          arcRad: arc, weaponStyle, thrust: true,
          isCombo3: star, pierce: e.dashStrike || star, pulseStart: spec.pulseStart,
          clippingPlanes: clips,
        });
        const ray = addShaderPart(spec.name, geo, mat, spec.opacity, spec.y);
        ray.rotation.y = spec.rotY;
        if (spec.posX) ray.position.x = spec.posX;
        if (spec.scaleZ !== 1) ray.scale.set(spec.accent ? 0.9 : 0.94, 1, spec.scaleZ);
      }
    } else {
      addBand('刀浪主面', weaponStyle === 1 ? 0.32 : 0.42, 0.94, 32, prof.baseHex, prof.coreHex, prof.hdrBoost, 0.78);
      addBand('锋刃亮芯', 0.82, 1.0, 32, prof.coreHex, 0xffffff, prof.hdrBoost * 1.2, 1, 0.016);
      addBand('斩痕残影', 0.26, weaponStyle === 1 ? 0.59 : 0.46, 24, prof.rimHex, prof.baseHex, 1.2, 0.42, 0.008);
      if (e.combo === 3) {
        addBand('重击破风', 1.02, 1.18, 32, prof.coreHex, 0xffffff, prof.hdrBoost * 1.3, 0.85, 0.022);
      }
      if (e.dashStrike) {
        addBand('冲刺破风', 0.96, 1.24, 32, prof.coreHex, 0xffffff, prof.hdrBoost * 1.45, 0.95, 0.026);
      }
    }
    return g;
  }

  /** 拖尾跟随可见弹芯，剑气的采样点稍落后于刀锋。 */
  function trackBolt(mesh, flight) {
    const p = mesh.position;
    trails.track(flight.id, p.x - flight.tailX, p.z - flight.tailY, p.y, flight.element, flight.width);
  }

  /** 按权威速度与重力求游戏坐标，射线与弹芯共用这条轨迹。 */
  function boltPoint(b, t) {
    return { x:b.x + b.vx*t, y:b.y + b.vy*t, z:b.z + b.vz*t - .5*b.gravity*t*t };
  }

  function flightHorizon(b, e, state, trace, previous = null) {
    if (b.paused) return { horizon: 0, hitHorizon: false };
    const canTrace = typeof trace === 'function' && Array.isArray(state.space?.structures);
    // 老回放缺少寿命或空间数据时保留其短窗口；线上弹体带绝对到期时刻。
    const limit = Math.max(0, Math.min(canTrace && Number.isFinite(e.until) ? .42 : .16,
      (e.until ?? Infinity) - state.time));
    if (!canTrace || !limit || !(b.vx || b.vy || b.vz || b.gravity)) return { horizon: limit, hitHorizon: false };
    const radius = (e.radius || 0)*.25;
    const apex = b.gravity ? b.vz/b.gravity : 0;
    // 小段覆盖抛物线两侧；到达近身穿墙半径后恢复普通墙碰撞。
    const step = b.gravity || e.ignoreWalls ? 1/30 : limit;
    let start = 0, a = boltPoint(b, 0);
    if (previous && !previous.paused && previous.trace === trace && previous.space === state.space
        && previous.structures === state.space.structures && previous.vx === b.vx && previous.vy === b.vy
        && previous.gravity === b.gravity && previous.team === b.team
        && previous.radius === radius && previous.ignoreWalls === Boolean(e.ignoreWalls)
        && (!previous.ignoreWalls || (previous.sx === e.sx && previous.sy === e.sy))) {
      const dt = state.time - previous.time;
      const expectedVz = previous.vz - previous.gravity * dt;
      if (dt >= 0 && Number.isFinite(previous.horizon) && Math.abs(expectedVz - b.vz) <= .25) {
        const expected = boltPoint(previous, dt);
        if (Math.hypot(expected.x - b.x, expected.y - b.y, expected.z - b.z) <= .08) {
          const remaining = previous.horizon - dt;
          if (previous.hitHorizon && remaining >= 0) return { horizon: Math.min(limit, remaining), hitHorizon: true };
          if (!previous.hitHorizon && remaining > 0) {
            start = Math.min(limit, remaining);
            if (start >= limit) return { horizon: limit, hitHorizon: false };
            a = boltPoint(b, start);
          }
        }
      }
    }
    while (start < limit) {
      let end = Math.min(limit, start + step);
      if (apex > start && apex < end) end = apex;
      const dest = boltPoint(b, end);
      const ignoreWalls = e.ignoreWalls && Math.hypot(dest.x-e.sx, dest.y-e.sy) <= 2.8;
      const hit = trace(state.space, a, dest, radius, {ignoreWalls});
      if (hit) {
        if (!b.gravity) return { horizon: start + hit.t*(end-start), hitHorizon: true };
        // 上抛碰顶时弦低于曲线，二分回到碰撞前最后一个安全时刻。
        while (end-start > .00002) {
          const mid = (start+end)*.5, point = boltPoint(b, mid);
          if (trace(state.space, a, point, radius, {ignoreWalls})) end = mid;
          else { start = mid; a = point; }
        }
        return { horizon: start, hitHorizon: true };
      }
      start = end; a = dest;
    }
    return { horizon: limit, hitHorizon: false };
  }

  function boltDiscontinuity(previous, e, time) {
    if (!previous) return false;
    const expected = boltPoint(previous, Math.max(0, time - previous.time));
    const dot = previous.vx*(e.vx || 0) + previous.vy*(e.vy || 0);
    return previous.team !== e.team || dot < -.65*Math.hypot(previous.vx,previous.vy)*Math.hypot(e.vx || 0,e.vy || 0) ||
      Math.hypot(expected.x-e.x, expected.y-e.y, expected.z-(e.z ?? 0)) >= 2.8;
  }

  /** 同一渲染周期内的包只替换权威基线；显示锚点一直保留到下一次绘制。 */
  function syncBolt(mesh, e, seconds, host, state, trace, resetTrail) {
    const previous = mesh.userData.flight;
    const vx = e.vx || 0, vy = e.vy || 0, vz = e.vz || 0, gravity = e.gravity || 0, z = e.z ?? 0;
    const paused = Boolean(state.world?.paused || state.world?.tacticalPaused);
    if (previous && !resetTrail && previous.time === state.time && previous.paused === paused &&
        previous.x === e.x && previous.y === e.y && previous.z === z && previous.vx === vx &&
        previous.vy === vy && previous.vz === vz && previous.gravity === gravity &&
        previous.until === e.until && previous.team === e.team) return;
    const speed = Math.hypot(vx, vy);
    const wave = mesh.name === 'swordWave', rapier = e.weapon === 'rapier';
    const tail = wave && speed ? (rapier ? .15 : .05) / speed : 0;
    const flight = mesh.userData.flight = {
      id:e.id, x:e.x, y:e.y, z, vx, vy, vz, gravity, time:state.time, until:e.until,
      team:e.team, sampledAt:seconds, paused, trace, space:state.space, structures:state.space?.structures,
      radius:(e.radius || 0)*.25, ignoreWalls:Boolean(e.ignoreWalls), sx:e.sx, sy:e.sy,
      element: wave && (!e.element || e.element === 'wind') ? 'neutral' : e.element || 'fire',
      width: wave ? (rapier ? .52 : .42) : .22, tailX:vx*tail, tailY:vy*tail,
      ox:0, oy:0, oz:0, yaw:speed ? Math.atan2(vx,vy) : mesh.rotation.y,
    };
    const tracked = host.renderer ? flightHorizon(flight, e, state, trace, previous) : { horizon: 0, hitHorizon: false };
    flight.horizon = tracked.horizon;
    flight.hitHorizon = tracked.hitHorizon;
    const p = mesh.position;
    const jump = resetTrail || boltDiscontinuity(previous, e, state.time);
    if (jump) trails.trails.delete(e.id);
    if (previous && host.renderer && !paused && !jump) {
      flight.ox = p.x-e.x; flight.oy = p.y-z; flight.oz = p.z-e.y;
    } else {
      p.set(e.x, z, e.y);
      mesh.rotation.y = flight.yaw;
      trackBolt(mesh, flight);
    }
    prevProjectiles.set(e.id, {x:e.x, y:e.y, z, element:flight.element, until:e.until});
  }

  /** 只在安全弹道窗口中外推，100ms 三次平滑消尽显示偏差。 */
  function animateBolt(mesh, flight, seconds, dt) {
    if (flight.paused) return;
    const age = Math.max(0, seconds - flight.sampledAt), t = Math.min(age, flight.horizon);
    const left = Math.max(0, 1 - age / .1);
    let blend = left * left * (3 - 2 * left);
    const p = boltPoint(flight,t);
    if (blend && (flight.ox || flight.oy || flight.oz) && flight.trace && flight.space?.structures) {
      // 纠偏路径也必须位于实体弹道可见的一侧，避免残差把弹芯推出墙面。
      const end = {x:p.x+flight.ox*blend, y:p.y+flight.oz*blend, z:p.z+flight.oy*blend};
      const hit = flight.trace(flight.space,p,end,flight.radius);
      if (hit) blend *= hit.t;
    }
    mesh.position.set(p.x + flight.ox*blend, p.z + flight.oy*blend, p.y + flight.oz*blend);
    const turn = flight.yaw - mesh.rotation.y;
    mesh.rotation.y += Math.atan2(Math.sin(turn), Math.cos(turn)) * (1 - Math.exp(-dt*28));
    for (const part of mesh.userData.rollingParts) part.rotation.z = seconds * 3.2;
    trackBolt(mesh, flight);
  }

  /** 计时统一来自同一渲染时钟，快照之间保持光束、扩散半径与透明度同步。 */
  function effectProgress(mesh, seconds) {
    const clock = mesh.userData.effectClock;
    const value = Math.max(0, Math.min(1, clock.base + (seconds-clock.at)/clock.duration));
    for (const uniform of mesh.userData.progressUniforms) uniform.value = value;
    if (clock.radius) {
      const size = clock.radius * (.45 + value*.55);
      mesh.scale.set(size, 1, size);
      mesh.material.uniforms.uOpacity.value = mesh.material.opacity = .92 * (1-value);
    }
  }

  function setEffectClock(mesh, base, duration, at, radius = 0) {
    mesh.userData.effectClock = {base, duration, at, radius};
    effectProgress(mesh, at);
  }

  function disposeEffect(mesh) {
    // 姿态与拖尾持有该网格自己的动画对象，退场只完成这一刀。
    if (mesh.userData.slash) mesh.userData.slash.progress = 1;
    mesh.traverse(o => {
      if (o.userData.sharedResource) return;
      if (o.userData.ownGeometry && !o.userData.sharedGeometry) o.geometry?.dispose();
      if (o.material && !o.userData.sharedMaterial) {
        for (const mat of Array.isArray(o.material) ? o.material : [o.material]) mat.dispose();
      }
    });
    mesh.removeFromParent();
  }

  function placeSlash(mesh, e) {
    mesh.position.set(e.x, (e.z ?? 0) + 0.92, e.y);
    mesh.rotation.y = Math.PI / 2 - (e.angle || 0);
    mesh.scale.setScalar(e.radius || 2.6);
  }

  function setSlashProgress(mesh, progress) {
    const animation = mesh.userData.slash;
    animation.progress = Math.min(1, Math.max(animation.progress, progress));
    for (const blade of mesh.children) {
      const opacity = blade.userData.baseOpacity * (1 - animation.progress);
      blade.material.opacity = blade.material.uniforms.uOpacity.value = opacity;
      blade.material.uniforms.uProgress.value = animation.progress;
      if (!blade.material.uniforms.uThrust.value) blade.scale.setScalar(1 + 0.14 * animation.progress);
    }
  }

  function slashDuration(e) {
    if (e.weapon === 'greatsword') return 0.50;
    if (e.weapon === 'rapier' && !e.dashStrike) return e.finisherKind === 'star-pierce' ? 0.32 : 0.24;
    return 0.34;
  }

  function emitDashStrikeImpact(e, seconds, isLocal) {
    if (!e?.dashStrike) return;
    if (e.id && !rememberOneShot('dash-impact:' + e.id)) return;
    const weapon = e.weapon || 'balanced';
    if (!isLocal && lastLocalDashBurst && lastLocalDashBurst.weapon === weapon
      && Math.abs(seconds - lastLocalDashBurst.time) < 0.35
      && Math.hypot((e.x || 0) - lastLocalDashBurst.x, (e.y || 0) - lastLocalDashBurst.y) < 1.8) {
      lastLocalDashBurst = null;
      return;
    }
    if (isLocal) lastLocalDashBurst = { time: seconds, x: e.x || 0, y: e.y || 0, weapon };
    const element = e.element || 'neutral';
    const baseZ = e.z ?? 0;
    const dx = Math.cos(e.angle || 0), dy = Math.sin(e.angle || 0);
    const ix = Number.isFinite(e.impactX) ? e.impactX : Number.isFinite(e.dashImpactX) ? e.dashImpactX : (e.x || 0) + dx * 1.6;
    const iy = Number.isFinite(e.impactY) ? e.impactY : Number.isFinite(e.dashImpactY) ? e.dashImpactY : (e.y || 0) + dy * 1.6;
    particles.emitBurst({
      x: ix,
      y: iy,
      z: baseZ + 0.72,
      element,
      count: 22,
      speed: 5.8,
      upward: 2.2,
      life: 0.38,
    });
    rings.spawn({
      x: e.x || 0,
      y: e.y || 0,
      z: baseZ + 0.14,
      element,
      mode: 2,
      startRadius: 0.32,
      endRadius: 1.55,
      duration: 0.24,
    });
    rings.spawn({
      x: ix,
      y: iy,
      z: baseZ + 0.1,
      element,
      mode: 2,
      startRadius: 0.45,
      endRadius: Math.max(1.8, e.impactRadius || e.dashImpactRadius || 2.1),
      duration: 0.34,
    });
  }

  function startSlash(e, seconds, isLocal, progress = 0) {
    const mesh = buildSwordGroup(e);
    const duration = slashDuration(e);
    let dashImpactEmitted = false;
    if (e.dashStrike && progress < 0.25) {
      emitDashStrikeImpact(e, seconds, isLocal);
      dashImpactEmitted = true;
    }
    mesh.userData.slash = {
      startedAtSeconds: seconds - duration * progress, duration, progress: 0, spec: e,
      serverId: isLocal ? null : e.id, angle: e.angle || 0, isLocal,
      predicted: isLocal ? e : null, dashImpactEmitted,
    };
    placeSlash(mesh, e);
    setSlashProgress(mesh, progress);
    return mesh;
  }

  function expirePending(seconds) {
    while (recentExpiredLocalSlashes.length && seconds - recentExpiredLocalSlashes[0].expiredAt > 0.6) {
      recentExpiredLocalSlashes.shift();
    }
    for (const mesh of pendingSlashes) {
      const slash = mesh.userData.slash;
      if (seconds - slash.startedAtSeconds < Math.max(0.45, slash.duration)) continue;
      recentExpiredLocalSlashes.push({
        angle: slash.angle || 0,
        weapon: slash.spec?.weapon || 'balanced',
        expiredAt: seconds,
      });
      if (recentExpiredLocalSlashes.length > 16) recentExpiredLocalSlashes.shift();
      pendingSlashes.delete(mesh);
      disposeEffect(mesh);
    }
  }

  function consumeExpiredLocalSlash(e, seconds) {
    const idx = recentExpiredLocalSlashes.findIndex(item =>
      seconds - item.expiredAt <= 0.55
      && item.weapon === (e.weapon || 'balanced')
      && Math.cos(item.angle - (e.angle || 0)) >= Math.cos(Math.PI / 6));
    if (idx === -1) return false;
    recentExpiredLocalSlashes.splice(idx, 1);
    return true;
  }

  function claimSlash(e) {
    for (const mesh of pendingSlashes) {
      const animation = mesh.userData.slash;
      if (Math.cos(animation.angle - (e.angle || 0)) < Math.cos(Math.PI / 6)) continue;
      pendingSlashes.delete(mesh);
      const predicted = animation.predicted;
      if (['combo', 'arc', 'weapon', 'element', 'dashStrike', 'finisherKind'].some(key => (predicted[key] ?? null) !== (e[key] ?? null))) {
        for (const child of [...mesh.children]) disposeEffect(child);
        buildSwordGroup(e, mesh);
      }
      if (!animation.dashImpactEmitted && e.dashStrike) {
        emitDashStrikeImpact(e, lastSeconds, false);
        animation.dashImpactEmitted = true;
      }
      if (animation.dashImpactEmitted) lastLocalDashBurst = null;
      const duration = slashDuration(e);
      animation.startedAtSeconds += animation.progress * (animation.duration - duration);
      animation.duration = duration;
      animation.spec = e;
      animation.serverId = e.id;
      animation.angle = e.angle || 0;
      animation.predicted = null;
      return mesh;
    }
    return null;
  }

  function animateSlash(mesh, seconds, dt) {
    const animation = mesh.userData.slash;
    // Replays pass recorded timestamps. Only predicted blades use the browser clock.
    const progress = animation.isLocal ? (seconds - animation.startedAtSeconds) / animation.duration
      : animation.progress + dt / animation.duration;
    setSlashProgress(mesh, progress);
    for (const blade of mesh.children) blade.material.uniforms.uTime.value = seconds;
  }

  /** 构建通用元素弹体（晶核 + HDR 内芯 + 地面/中心软光晕） */
  function buildOrbBolt(e) {
    const g = new THREE.Group();
    g.name = 'vfxElementBolt';
    const prof = resolveElementProfile(e.element || 'fire');

    const coreGeo = boltGeometry.get(prof.key, .45);
    const coreMat = new THREE.MeshBasicMaterial({
      vertexColors: true,
      color: new THREE.Color(prof.coreHex).multiplyScalar(prof.hdrBoost),
      toneMapped: false,
      clippingPlanes: clips,
    });
    const core = new THREE.Mesh(coreGeo, coreMat);
    core.name = '弹道亮芯';
    g.add(core);

    const shellGeo = boltGeometry.get(prof.key, .68);
    const shellMat = new THREE.MeshBasicMaterial({
      vertexColors: true,
      color: prof.baseHex,
      transparent: true,
      opacity: 0.48,
      depthWrite: false,
      clippingPlanes: clips,
    });
    const shell = new THREE.Mesh(shellGeo, shellMat);
    shell.name = '弹道外壳';
    g.add(shell);

    const haloGeo = boltGeometry.get('halo', 2.1);
    const haloMat = createGlowDiscMaterial(THREE, {
      color: prof.baseHex,
      hdrBoost: prof.hdrBoost,
      additive: false,
    });
    const halo = new THREE.Mesh(haloGeo, haloMat);
    halo.name = '弹道光晕';
    g.add(halo);

    return g;
  }

  /** 构建光束：外层严格保留 BoxGeometry(1, .08, 1) 测试锚点，内嵌高能流动光束 Shader */
  function buildBeam(e, isRefract) {
    const prof = resolveElementProfile(e.element || 'space');
    const anchorGeo = new THREE.BoxGeometry(1, 0.08, 1);
    const anchorMat = new THREE.MeshBasicMaterial({
      color: prof.baseHex,
      transparent: true,
      opacity: 0.22,
      depthWrite: false,
      clippingPlanes: clips,
    });
    const m = new THREE.Mesh(anchorGeo, anchorMat);
    m.name = isRefract ? 'vfxRefractBeam' : 'vfxBeam';
    m.userData.ownGeometry = true;

    const beamGeo = new THREE.PlaneGeometry(1, 1.6);
    beamGeo.rotateX(-Math.PI / 2);
    const beamMat = createBeamShaderMaterial(THREE, {
      baseColor: prof.baseHex,
      coreColor: prof.coreHex,
      hdrBoost: prof.hdrBoost * (isRefract ? 1.15 : 1.0),
      isRefract,
      clippingPlanes: clips,
    });
    const coreStrip = new THREE.Mesh(beamGeo, beamMat);
    coreStrip.name = '光束脉冲核';
    coreStrip.position.y = 0.05;
    coreStrip.userData.ownGeometry = true;
    coreStrip.userData.isVfxShader = true;
    m.add(coreStrip);

    // 起点与终点星芒节点
    for (const endX of [-0.48, 0.48]) {
      const capGeo = new THREE.PlaneGeometry(0.18, 1.5);
      capGeo.rotateX(-Math.PI / 2);
      const capMat = createGlowDiscMaterial(THREE, {
        color: prof.coreHex,
        hdrBoost: prof.hdrBoost,
        additive: false,
      });
      const cap = new THREE.Mesh(capGeo, capMat);
      cap.position.set(endX, 0.06, 0);
      cap.userData.ownGeometry = true;
      m.add(cap);
    }

    return m;
  }

  /** 构建 SDF 地面投影圆盘（field / telegraph / resonance / overcharge / marker） */
  function buildGroundShaderDisc(e, mode) {
    const prof = resolveElementProfile(e.element || 'fire');
    let secondaryHex = null;
    if (typeof e.pair === 'string' && e.pair.includes('+')) {
      const [a, b] = e.pair.split('+');
      const other = a === e.element ? b : a;
      secondaryHex = resolveElementProfile(other).baseHex;
    }

    const geo = new THREE.PlaneGeometry(2, 2);
    geo.rotateX(-Math.PI / 2);
    const mat = createFieldShaderMaterial(THREE, {
      baseColor: prof.baseHex,
      coreColor: prof.coreHex,
      secondaryColor: secondaryHex,
      hdrBoost: prof.hdrBoost,
      mode,
      variant: prof.fieldVariant,
      clippingPlanes: clips,
    });
    const m = new THREE.Mesh(geo, mat);
    m.name = mode === 0 ? 'arcaneField' : mode === 1 ? 'telegraphCircle' : 'shockwaveDisc';
    m.userData.ownGeometry = true;
    m.userData.isVfxShader = true;
    m.renderOrder = 3;
    if (mode === 0) m.add(fieldFringe(THREE, mat, clips));
    return m;
  }

  /** 仅当玩家受击、爆炸或爆发发生在主角近身 4m 内时触发微震，避免远方战斗晃屏。 */
  function shouldShakeCamera(e, worldPos) {
    if (e.kind === 'hurt' || e.kind === 'explosion' || !worldPos || !Number.isFinite(worldPos.x)) return true;
    return Math.hypot((e.x ?? worldPos.x) - worldPos.x, (e.y ?? worldPos.y) - worldPos.y) <= 4.0;
  }

  /** 边沿触发本地一次性视觉特效（粒子 + 冲击波 + 微震 + 3D 飘字） */
  function triggerOneShot(e, spec, worldPos = null, seconds = lastSeconds, time, space) {
    const floor = spellForms.triggerOneShot(e, particles, seconds, time, space);
    const el = spec.elementOverride || e.element || 'fire';
    if (e.kind === 'cast' && spec.renderer === 'castRune' && lastLocalCastRune
      && Math.abs(seconds - lastLocalCastRune.time) <= 0.65
      && lastLocalCastRune.element === el
      && Math.hypot((e.x ?? 0) - lastLocalCastRune.x, (e.y ?? 0) - lastLocalCastRune.y) < 3.2) {
      lastLocalCastRune = null;
      return;
    }
    if (e.kind === 'dash') {
      while (localDashes.length && seconds - localDashes[0].time > 1.6) localDashes.shift();
      const index = localDashes.findIndex(item => Math.abs(seconds - item.time) <= 1.6
        && Math.hypot((e.x ?? 0) - item.x, (e.y ?? 0) - item.y) <= 2.6);
      if (index !== -1) {
        localDashes.splice(index, 1);
        return;
      }
    }
    const z = (e.z ?? 0) + 0.12;

    const shake = spec.shake ?? (e.kind === 'hit' ? EFFECT_KIND_SPECS.burst.shake : 0);
    if (shake && shouldShakeCamera(e, worldPos)) entities.addCameraShake(shake);

    if (e.kind === 'hit' && (e.amount ?? 0) > 0) {
      const isCrit = Boolean(e.crit || e.overcharged || e.amount >= 15);
      const isShatter = Boolean(e.wardBroken || e.shatter);
      const isResonance = Boolean(e.resonance);
      floatingNumbers.spawn({
        x: e.x,
        y: e.y,
        z: (e.z ?? 0) + 1.45,
        amount: e.amount,
        element: el,
        isCrit,
        crit: isCrit,
        shatter: isShatter,
        resonance: isResonance,
        tag: isShatter ? 'BREAK' : isResonance ? 'RESONANCE' : isCrit ? 'CRIT' : null,
      });
    } else if (e.kind === 'hurt' && (e.amount ?? 0) > 0) {
      floatingNumbers.spawn({
        x: e.x,
        y: e.y,
        z: (e.z ?? 0) + 1.5,
        text: `-${Math.max(1, Math.round(e.amount))}`,
        isHurt: true,
      });
    } else if (e.kind === 'supply') {
      floatingNumbers.spawn({
        x: e.x,
        y: e.y,
        z: (e.z ?? 0) + 1.35,
        amount: e.amount || 12,
        isHeal: true,
      });
    }

    if (e.kind === 'hit') {
      while (localHits.length && seconds - localHits[0].time > 1.4) localHits.shift();
      const index = localHits.findIndex(item => Math.abs(seconds - item.time) <= 1.4
        && ((e.targetId && item.id === e.targetId) || Math.hypot((e.x ?? 0) - item.x, (e.y ?? 0) - item.y) <= 1.6));
      if (index !== -1) {
        const [hit] = localHits.splice(index, 1);
        if (hit.id && (!e.targetId || hit.id === e.targetId)) localHitEchoes.add(hit.id);
        return;
      }
    }

    if (spec.burstParticles) {
      particles.emitBurst({
        x: e.x,
        y: e.y,
        z: e.kind === 'landing' ? (e.z ?? 0) : z + 0.35,
        element: el,
        count: spec.burstParticles,
        speed: spec.renderer === 'explosionBlast' ? 6.5 : spec.renderer === 'defeatBurst' ? 5.2 : 4.0,
        upward: spec.renderer === 'explosionBlast' ? 5.0 : 3.0,
        life: spec.renderer === 'explosionBlast' ? 0.55 : 0.4,
        spread: e.radius ? Math.min(0.8, e.radius * 0.4) : 0.25,
      });
    }

    if (e.kind === 'landing' && floor == null) return;
    if (spec.renderer === 'shockwave' || spec.renderer === 'explosionBlast' || spec.renderer === 'defeatBurst') {
      const endR = e.radius ? e.radius : spec.renderer === 'explosionBlast' ? 2.6 : 1.45;
      rings.spawn({
        x: e.x,
        y: e.y,
        z: e.kind === 'landing' ? floor + 0.045 : z,
        element: el,
        mode: 2,
        startRadius: Math.max(0.35, endR * 0.25),
        endRadius: endR,
        duration: spec.renderer === 'explosionBlast' ? 0.55 : 0.42,
      });
    } else if (spec.renderer === 'castRune') {
      rings.spawn({
        x: e.x,
        y: e.y,
        z,
        element: el,
        mode: 3,
        startRadius: (e.radius || 0.9) * 0.75,
        endRadius: (e.radius || 0.9) * 1.25,
        duration: 0.48,
      });
    } else if (spec.renderer === 'impactSpark' || spec.renderer === 'muzzleFlash' || spec.renderer === 'arcStrike') {
      rings.spawn({
        x: e.x,
        y: e.y,
        z: z + 0.3,
        element: el,
        mode: 2,
        startRadius: 0.2,
        endRadius: spec.renderer === 'arcStrike' ? 1.15 : 0.78,
        duration: 0.26,
      });
    } else if (spec.renderer === 'windPulse' || spec.renderer === 'shieldPulse' || spec.renderer === 'supplyAbsorb' || spec.renderer === 'dashAfterimage') {
      rings.spawn({
        x: e.x,
        y: e.y,
        z,
        element: el,
        mode: 2,
        startRadius: 0.35,
        endRadius: e.radius || 1.35,
        duration: 0.38,
      });
    }
  }

  return {
    particles,
    spellForms,
    shards,
    occlusionGhosts,
    rings,
    trails,
    entities,
    floatingNumbers,
    COMPAT_ELEMENT_COLORS,

    buildSwordGroup,

    triggerLocalSlash(spec, seconds = performance.now() / 1000) {
      const mesh = startSlash(spec, seconds, true);
      scene.add(mesh);
      pendingSlashes.add(mesh);
      return mesh;
    },

    triggerLocalCast({ x = 0, y = 0, z = 0, element = 'fire', overcharged = false, radius = 1 } = {}, seconds = performance.now() / 1000) {
      const el = element || 'fire';
      rings.spawn({
        x, y, z: (z ?? 0) + 0.12, element: el, mode: 3,
        startRadius: (radius || 1) * 0.75, endRadius: (radius || 1) * (overcharged ? 1.55 : 1.25), duration: 0.48,
      });
      particles.emitBurst({
        x, y, z: (z ?? 0) + 0.47, element: el, count: overcharged ? 14 : 8,
        speed: overcharged ? 4.8 : 4.0, upward: overcharged ? 3.5 : 3.0, life: 0.4, spread: 0.25,
      });
      lastLocalCastRune = { time: seconds, x, y, element: el };
    },

    triggerLocalDash({ x = 0, y = 0, z = 0, dx = 0, dy = 0, perfectDodge = false } = {}, seconds = performance.now() / 1000) {
      rings.spawn({ x, y, z: (z ?? 0) + 0.12, element: 'wind', mode: 2,
        startRadius: 0.35, endRadius: perfectDodge ? 1.75 : 1.35, duration: 0.38 });
      particles.emitBurst({ x, y, z: (z ?? 0) + 0.47, element: 'wind', count: 10, speed: 4.0,
        upward: 3.0, life: 0.4, spread: 0.25, dirX: -(dx || 0), dirY: -(dy || 0), dirBias: 1.5 });
      localDashes.push({ time: seconds, x, y });
      if (localDashes.length > 6) localDashes.shift();
    },

    triggerLocalHit({ targetId = null, x = 0, y = 0, z = 0, element = 'neutral', crit = false, armored = false, shatter = false, resonance = false, dirX = 0, dirY = 0 } = {}, seconds = performance.now() / 1000) {
      const group = targetId && activeHost?.dynamic?.get?.(targetId)?.g;
      if (group) entities.triggerHit(targetId, group, dirX, dirY);
      const el = armored || shatter ? 'neutral' : (element || 'fire');
      particles.emitBurst({ x, y, z: (z ?? 0) + 0.78, element: el, count: crit || resonance ? 14 : 10,
        speed: armored ? 3.2 : 4.2, upward: 2.6, life: 0.34, spread: 0.25 });
      rings.spawn({ x, y, z: (z ?? 0) + 0.42, element: el, mode: 2,
        startRadius: 0.2, endRadius: crit || resonance || shatter ? 0.96 : 0.78, duration: 0.26 });
      localHits.push({ id: targetId, time: seconds, x, y });
      if (localHits.length > 16) localHits.shift();
    },

    triggerLocalInteract({ x = 0, y = 0, z = 0, element = 'glimmer' } = {}) {
      const el = element || 'glimmer';
      rings.spawn({ x, y, z: (z ?? 0) + 0.14, element: el, mode: 2,
        startRadius: 0.3, endRadius: 1.55, duration: 0.36 });
      particles.emitBurst({ x, y, z: (z ?? 0) + 0.55, element: el, count: 10,
        speed: 3.4, upward: 3.2, life: 0.42, spread: 0.3 });
    },

    /** 兼容 LayerEffects.swordEffect(e) */
    swordEffect(e) {
      return buildSwordGroup(e);
    },

    /**
     * 同步服务端快照中的所有法术、弹道、领域、预警圈与一次性事件。
     * @param {*} host LayerScene 实例（含 spellMeshes, scene, dynamic, hero）
     * @param {*} state Snapshot 对象
     * @param {*} helpers { trace, eye }
     */
    syncSnapshot(host, state, { trace, eye, supportNear } = {}) {
      activeHost = host;
      localHitEchoes.clear();
      if (!host.spellMeshes) host.spellMeshes = new Map();
      const seconds = host.combatAnimationTime?.() ?? performance.now() / 1000;
      expirePending(seconds);
      const combat = state.combat || {};
      const projectiles = combat.projectiles || [];
      const fields = combat.fields || [];
      const rawEffects = combat.effects || [];

      // 同一绘制周期补到的瞬时命中及晚到 SSE 透传特效均只发射一次；持久网格只同步末态。
      const resetTrails = new Set();
      for (const sample of state._motionHistory || []) {
        for (const effect of sample.combat?.effects || []) {
          const spec = EFFECT_KIND_SPECS[effect.kind];
          if (spec?.category === 'oneshot' && rememberOneShot(effect.id))
            triggerOneShot(effect, spec, sample.world, seconds, state.time, state.space);
        }
        for (const bolt of sample.combat?.projectiles || []) {
          const flight = host.spellMeshes.get(bolt.id)?.userData.flight;
          if (boltDiscontinuity(flight, bolt, sample.time)) resetTrails.add(bolt.id);
        }
      }
      for (const sample of state._lateEffects || []) {
        for (const effect of sample.combat?.effects || []) {
          const spec = EFFECT_KIND_SPECS[effect.kind];
          if (spec?.category === 'oneshot' && rememberOneShot(effect.id))
            triggerOneShot(effect, spec, sample.world ?? state.world, seconds, state.time, state.space);
        }
      }

      const persistentList = [
        ...projectiles.map(b => ({ ...b, renderKind: 'bolt' })),
        ...fields.map(f => ({ ...f, renderKind: 'field' })),
      ];

      // 分类处理 effects：持久网格同步 vs 边沿一次性触发
      for (const e of rawEffects) {
        const spec = EFFECT_KIND_SPECS[e.kind];
        if (!spec) continue;
        const rk = e.kind === 'refract-beam' ? 'beam' : e.kind;
        if (spec.category === 'persistent') {
          persistentList.push({ ...e, renderKind: rk, _spec: spec });
        } else if (rememberOneShot(e.id)) {
          triggerOneShot(e, spec, state?.world, seconds, state.time, state.space);
        }
      }

      // 追踪弹体轨迹并侦测上一帧刚消失的弹体（自然寿命结束温和消散，命中/撞墙才触发爆散与冲击波）
      const activeBoltIds = new Set(projectiles.map(b => b.id));
      for (const [oldId, info] of prevProjectiles) {
        if (!activeBoltIds.has(oldId)) {
          prevProjectiles.delete(oldId);
          // 权威地形命中自带 landing 火花，不能再在上一帧的飞行位置补一圈。
          if (combat.events?.some(event => event.type === 'impact' && event.projectileId === oldId
              && (event.kind === 'wall' || event.kind === 'ground'))) continue;
          const expiredNaturally = Number.isFinite(info.until) && (state.time ?? 0) >= info.until - 0.04;
          if (expiredNaturally) {
            particles.emitBurst({
              x: info.x,
              y: info.y,
              z: info.z,
              element: info.element,
              count: 3,
              speed: 1.4,
              upward: 0.9,
              life: 0.25,
            });
          } else {
            particles.emitBurst({
              x: info.x,
              y: info.y,
              z: info.z,
              element: info.element,
              count: 9,
              speed: 3.8,
              upward: 2.0,
              life: 0.32,
            });
            rings.spawn({
              x: info.x,
              y: info.y,
              z: info.z,
              element: info.element,
              mode: 2,
              startRadius: 0.22,
              endRadius: 0.85,
              duration: 0.24,
            });
          }
        }
      }
      trails.markMissing(activeBoltIds);

      // 同步持久态网格
      const fxIds = new Set();
      for (const e of persistentList) {
        fxIds.add(e.id);
        let m = host.spellMeshes.get(e.id);
        const rk = e.renderKind;
        const slash = rk === 'slash';
        const snapshotProgress = slash && Number.isFinite(e.until)
          ? Math.min(1, Math.max(0, (state.time - (e.startedAt ?? e.until - 0.45)) / slashDuration(e))) : 0;
        const wave = rk === 'bolt' && (e.tag === 'sword-wave' || e.relicProjectile === 'echo-slash' || (e.team === 'hero' && e.radius === 0.18 && e.damage === 7));
        const pulse = rk === 'resonance' || rk === 'overcharge';
        const isTelegraph = rk === 'telegraph';
        const isBeam = rk === 'beam';
        const isField = rk === 'field';

        if (slash && consumedDelayedSlashIds.has(e.id)) continue;
        if (!m) {
          if (slash) {
            m = claimSlash(e);
            if (!m) {
              if (consumeExpiredLocalSlash(e, seconds)) {
                consumedDelayedSlashIds.add(e.id);
                if (consumedDelayedSlashIds.size > 64) {
                  consumedDelayedSlashIds.delete(consumedDelayedSlashIds.values().next().value);
                }
                if (e.dashStrike) emitDashStrikeImpact(e, seconds, false);
                continue;
              }
              m = startSlash(e, seconds, false, snapshotProgress);
            }
            if (!m.userData.slash.isLocal) host.heroSlashAnim = m.userData.slash;
            particles.emitBurst({
              x: e.x,
              y: e.y,
              z: (e.z ?? 0) + 0.85,
              element: e.element || 'neutral',
              count: e.combo === 3 ? 14 : 7,
              speed: 4.5,
              upward: 1.5,
              life: 0.3,
            });
            if (e.finisherKind === 'earth-shatter' && Number.isFinite(e.impactX) && Number.isFinite(e.impactY)) {
              const floor = state.space && supportNear?.(state.space, e.impactX, e.impactY, e.z, e.surfaceId);
              const impact = { x: e.impactX, y: e.impactY, z: (floor?.height ?? e.z ?? 0) + 0.08, element: e.element || 'neutral' };
              rings.spawn({ ...impact, mode: 2, startRadius: 0.38, endRadius: e.impactRadius || 2.2, duration: 0.42 });
              particles.emitBurst({ ...impact, count: 24, speed: 5.2, upward: 3.6, life: 0.42 });
            }
          } else if (wave) {
            m = buildSwordGroup(e);
          } else if (isBeam) {
            m = buildBeam(e, e.kind === 'refract-beam');
          } else if (isField) {
            m = buildGroundShaderDisc(e, 0);
          } else if (isTelegraph) {
            m = buildGroundShaderDisc(e, 1);
          } else if (pulse) {
            m = buildGroundShaderDisc(e, 2);
            if (rememberOneShot(e.id)) {
              particles.emitBurst({
                x: e.x,
                y: e.y,
                z: (e.z ?? 0) + 0.35,
                element: e.element || 'fire',
                count: rk === 'resonance' ? 22 : 16,
                speed: 5.5,
                upward: 3.4,
                life: 0.48,
              });
              if (rk === 'resonance') {
                floatingNumbers.spawn({
                  x: e.x,
                  y: e.y,
                  z: (e.z ?? 0) + 1.55,
                  text: '',
                  element: e.element || 'fire',
                  isCrit: true,
                  resonance: true,
                  tag: 'RESONANCE',
                });
              }
              if (shouldShakeCamera(e, state?.world)) entities.addCameraShake(rk === 'resonance' ? 0.1 : 0.07);
            }
          } else if (rk === 'marker') {
            m = buildGroundShaderDisc(e, 3);
          } else if (rk === 'bolt') {
            m = buildOrbBolt(e);
          } else {
            m = buildGroundShaderDisc(e, 3);
          }
          m.userData.timeUniforms = [];
          m.userData.progressUniforms = [];
          m.userData.rollingParts = [];
          m.traverse(part => {
            const uniforms = part.material?.uniforms;
            if (uniforms?.uTime) m.userData.timeUniforms.push(uniforms.uTime);
            if (uniforms?.uProgress) m.userData.progressUniforms.push(uniforms.uProgress);
            if (part.name === '弹道亮芯' || part.name === '弹道外壳') m.userData.rollingParts.push(part);
          });
          if (!m.parent) host.scene?.add?.(m);
          host.spellMeshes.set(e.id, m);
        }

        // 更新坐标、缩放与 Shader Uniform 进度
        if (slash) placeSlash(m, e);
        else if (rk === 'bolt') syncBolt(m, e, seconds, host, state, trace, resetTrails.has(e.id));
        else m.position.set(e.x, (e.z ?? 0) + (isBeam ? 0.65 : 0.08), e.y);

        if (isBeam) {
          const endpoints=Number.isFinite(e.x1)&&Number.isFinite(e.y1)&&Number.isFinite(e.x2)&&Number.isFinite(e.y2);
          let length=e.length||1,yaw=e.angle||0,pitch=0;
          if(endpoints){
            const z1=e.z??0,z2=e.z2??z1,dx=e.x2-e.x1,dy=e.y2-e.y1;
            m.position.set((e.x1+e.x2)*.5,(z1+z2)*.5+.72,(e.y1+e.y2)*.5);
            length=Math.hypot(dx,dy,z2-z1);
            yaw=e.angle??Math.atan2(dy,dx);
            pitch=Math.atan2(z2-z1,Math.hypot(dx,dy));
          }
          m.scale.set(length,1,(e.width||.25)*2);
          m.rotation.set(0,-yaw,pitch,'YXZ');
          setEffectClock(m, Number.isFinite(e.until) ? 1-(e.until-state.time)/.24 : .3, .24, seconds);
        } else if (isTelegraph) {
          const r = e.radius || 2.0;
          m.scale.set(r, 1, r);
          const start = e.startedAt ?? m.userData.telegraphStart ?? state.time;
          m.userData.telegraphStart = start;
          const span = Math.max(.1, (e.until ?? start+1) - start);
          setEffectClock(m, (state.time-start)/span, span, seconds);
        } else if (isField) {
          const r = e.radius || 2.0;
          m.scale.set(r, 1, r);
          m.material.uniforms.uPull.value = e.pull || 0;
          m.material.uniforms.uOvercharged.value = e.overcharged ? 1.0 : 0.0;

          // 持续领域每 0.14s 升腾少许元素微粒
          const lastEmit = fieldEmissionTimers.get(e.id) || 0;
          if (state.time - lastEmit > 0.14) {
            fieldEmissionTimers.set(e.id, state.time);
            particles.emitBurst({
              x: e.x,
              y: e.y,
              z: (e.z ?? 0) + 0.15,
              element: e.element || 'fire',
              count: 2,
              speed: e.pull > 0 ? -1.4 : 1.1,
              upward: 2.2,
              life: 0.55,
              spread: r * 1.15,
            });
          }
        } else if (pulse) {
          setEffectClock(m, Number.isFinite(e.until) ? 1-(e.until-state.time)/.8 : 0, .8, seconds, e.radius || 2);
        } else if (slash) {
          setSlashProgress(m, m.userData.slash.isLocal ? m.userData.slash.progress : snapshotProgress);
        } else if (m.isGroup) {
          const size = rk === 'bolt' ? (m.name === 'swordWave' ? 1.15 : Math.max(0.4, (e.radius || 0.25) * 1.9)) : 1;
          m.scale.set(size, size, size);

          const totalLife = 0.65;
          const remaining = Number.isFinite(e.until) ? Math.max(0, Math.min(1, (e.until - state.time) / totalLife)) : 1;
          const progress = 1 - remaining;
          if (Number.isFinite(e.until)) setEffectClock(m, 1-(e.until-state.time)/totalLife, totalLife, seconds);

          m.traverse(o => {
            if (!o.isMesh) return;
            if (o.userData.baseOpacity !== undefined) {
              const op = o.userData.baseOpacity * remaining;
              o.material.opacity = op;
              if (o.material.uniforms?.uOpacity) o.material.uniforms.uOpacity.value = op;
            }
            if (o.userData.isVfxShader && o.material.uniforms?.uProgress) {
              o.material.uniforms.uProgress.value = progress;
            }
            if (m.name === 'swordWave') {
              o.scale.setScalar(1 + progress * 0.06);
            } else if (o.name === '弹道亮芯' || o.name === '弹道外壳') {
              o.rotation.z = lastSeconds * 3.2;
            }
          });
        } else {
          const r = e.radius ?? 0.7;
          m.scale.set(r, 1, r);
          if (m.material?.uniforms?.uProgress && Number.isFinite(e.until)) {
            setEffectClock(m, 1-(e.until-state.time)/.5, .5, seconds);
          }
        }

        // 立体视野遮挡判断（保留 LayerScene 原生规则；地下模式非楼梯通道时隐藏地表特效）
        const p = state.world;
        const hideUnderground = Boolean(p && host?.info?.underground && !host.info.stair && (e.z ?? 0) > -1.5 && (e.z ?? 0) > (p.z ?? 0) + 2);
        if (hideUnderground) {
          m.visible = false;
        } else if (p && typeof trace === 'function' && typeof eye === 'function') {
          m.visible = Math.abs((e.z ?? 0) - p.z) < 1.5 || !trace(state.space, eye(p), { x: e.x, y: e.y, z: (e.z ?? 0) + 0.15 });
        } else {
          m.visible = Boolean(p);
        }
      }

      // 清理失效持久网格并彻底释放独占资源
      for (const [id, m] of host.spellMeshes) {
        if (!fxIds.has(id)) {
          disposeEffect(m);
          host.spellMeshes.delete(id);
          fieldEmissionTimers.delete(id);
        }
      }

      // 同步受击闪白、护盾与状态视觉
      const effectsCtx = { rings, shards, hero: state.world, onShieldBreak: host.onShieldBreak };
      if (host.dynamic) {
        for (const entry of host.dynamic.values()) {
          // 这次命中已在本地闪白。推进实体受击基线，护盾和状态仍按权威快照同步。
          const id = entry.e?.id;
          if (localHitEchoes.has(id)) {
            const record = entities._entries.get(id) ?? entities._removedShields.get(id);
            if (record) {
              if (Number.isFinite(entry.e.hp)) record.lastHp = entry.e.hp;
              if (Number.isFinite(entry.e.lastHitAt)) record.lastHitAt = Math.max(record.lastHitAt, entry.e.lastHitAt);
            }
          }
          entities.syncEntity(entry.e, entry.g, state.time ?? 0, particles, effectsCtx);
        }
      }
      if (state.world && host.hero) {
        entities.syncEntity({ ...state.world, id: 'hero' }, host.hero, state.time ?? 0, particles, effectsCtx);
      }
      entities.finishSnapshot();
      spellForms.syncFromSnapshot(host, state, particles, seconds);
      occlusionGhosts.sync(host, state);
    },

    /** 每帧 60fps 本地平滑步进（驱动 Shader 时间、粒子池、冲击波池、拖尾、受击弹簧与 3D 飘字） */
    animate(host, dt, seconds) {
      lastSeconds = seconds;
      spellForms.update(dt, seconds);
      particles.update(dt);
      shards.update(dt);
      rings.update(dt, seconds);
      floatingNumbers.update(dt, host?.camera || null);
      expirePending(seconds);
      for (const mesh of pendingSlashes) animateSlash(mesh, seconds, dt);

      if (host?.spellMeshes) {
        for (const m of host.spellMeshes.values()) {
          if (m.userData.slash) {
            animateSlash(m, seconds, dt);
            continue;
          }
          for (const uniform of m.userData.timeUniforms) uniform.value = seconds;
          if (host.renderer && dt > 0) {
            if (m.userData.flight) animateBolt(m, m.userData.flight, seconds, dt);
            if (m.userData.effectClock) effectProgress(m, seconds);
          }
        }
      }

      trails.update(dt);
      entities.update(dt, seconds, id => {
        if (id === 'hero') return host?.hero || null;
        return host?.dynamic?.get?.(id)?.g || null;
      });
      occlusionGhosts.update(host, dt);
    },

    /** 切世界或返营时立即清空残余弹道追踪、对象池瞬态与实体闪白。 */
    clearWorldState(host = activeHost) {
      spellForms.clear();
      seenOneShots.clear();
      prevProjectiles.clear();
      fieldEmissionTimers.clear();
      lastLocalDashBurst = null;
      lastLocalCastRune = null;
      localDashes.length = 0;
      localHits.length = 0;
      localHitEchoes.clear();
      recentExpiredLocalSlashes.length = 0;
      consumedDelayedSlashIds.clear();
      for (const mesh of pendingSlashes) disposeEffect(mesh);
      pendingSlashes.clear();
      if (host?.spellMeshes) {
        for (const m of host.spellMeshes.values()) disposeEffect(m);
        host.spellMeshes.clear();
      }
      entities.clear(id => {
        if (id === 'hero') return host?.hero || null;
        return host?.dynamic?.get?.(id)?.g || null;
      });
      particles.clear();
      shards.clear();
      occlusionGhosts.clear();
      rings.clear();
      trails.clear();
      floatingNumbers.clear();
      activeHost = null;
    },

    /** 异步预热战斗阶段首次出现的自定义着色器，避免首刀/首发魔法同步编连阻塞主线程。 */
    async warmupShaders(renderer, camera, targetScene = scene, { mode = 'direct', heroScene = null, clipPlane = null } = {}) {
      const warmMode = mode === 'hdr' ? 'hdr' : 'direct';
      if (engineDisposed || !renderer || !camera || !targetScene) return false;
      if (warmedShaderModes.has(warmMode)) return true;
      if (warming.has(warmMode)) return warming.get(warmMode);
      const compile = typeof renderer.compileAsync === 'function'
        ? (obj, cam, sc) => renderer.compileAsync(obj, cam, sc)
        : typeof renderer.compile === 'function'
          ? (obj, cam, sc) => Promise.resolve(renderer.compile(obj, cam, sc))
          : null;
      if (!compile) return false;
      const warmupResources = { geometries: [], materials: [], textures: [] };
      warmupBatches.add(warmupResources);
      const group = new THREE.Group();
      let trailGroup = null;
      const addWarmupMat = (geo, mat, ownGeo = false, ownMat = true) => {
        if (ownGeo) warmupResources.geometries.push(geo);
        if (ownMat) warmupResources.materials.push(mat);
        group.add(new THREE.Mesh(geo, mat));
      };
      const makeUnitTex = () => {
        const tex = new THREE.DataTexture(new Uint8Array([255, 255, 255, 255]), 1, 1);
        tex.needsUpdate = true;
        warmupResources.textures.push(tex);
        return tex;
      };
      const makeFresnelMat = (opts) => {
        const mat = new THREE.MeshStandardMaterial({ roughness: 0.78, metalness: 0.1, ...opts });
        mat.userData.instanceOwned = true;
        ensureHitFresnelMaterial(mat, THREE);
        return mat;
      };
      try {
        const planeGeo = new THREE.PlaneGeometry(1, 1);
        const boxGeo = new THREE.BoxGeometry(1, 0.08, 1);
        const sphereGeo = new THREE.SphereGeometry(0.6, 8, 6);
        const rapierGeo = new THREE.PlaneGeometry(1, 1);
        rapierGeo.deleteAttribute('normal');
        warmupResources.geometries.push(planeGeo, boxGeo, sphereGeo, rapierGeo);

        addWarmupMat(planeGeo, createSlashShaderMaterial(THREE, { baseColor: 0x79d9cf, coreColor: 0xffffff, clippingPlanes: clips }));
        // 细剑剑气折线几何不含 normal 属性，补充无 normal + zigzag 变体避免首击重编。
        addWarmupMat(rapierGeo, createSlashShaderMaterial(THREE, {
          baseColor: 0x79d9cf, coreColor: 0xffffff, rimColor: 0xaef2e0,
          zigzag: true, weaponStyle: 2, isWave: true, clippingPlanes: clips,
        }));
        addWarmupMat(planeGeo, createBeamShaderMaterial(THREE, { baseColor: 0x7692ff, coreColor: 0xe4ecff, clippingPlanes: clips }));
        const fieldWarmupMat = createFieldShaderMaterial(THREE, { baseColor: 0xff8a36, coreColor: 0xffffff, clippingPlanes: clips });
        addWarmupMat(planeGeo, fieldWarmupMat);
        // 同步预热领域边缘波纹与 Boss 阶段/破招脉冲共用冲击波材质并保活至 engine.dispose()。
        const fringeWarmupMesh = fieldFringe(THREE, fieldWarmupMat, clips);
        warmupResources.geometries.push(fringeWarmupMesh.geometry);
        warmupResources.materials.push(fringeWarmupMesh.material);
        group.add(fringeWarmupMesh);
        addWarmupMat(planeGeo, createFieldShaderMaterial(THREE, { baseColor: 0x5274ff, coreColor: 0xb0c6ff, mode: 2, clippingPlanes: clips }));
        if (rings._items?.[0]?.mat) addWarmupMat(planeGeo, rings._items[0].mat, false, false);
        addWarmupMat(planeGeo, createGlowDiscMaterial(THREE, { color: 0xff8a36, additive: false }));
        addWarmupMat(planeGeo, createGlowDiscMaterial(THREE, { color: 0xffffff, additive: true }));
        addWarmupMat(boxGeo, new THREE.MeshBasicMaterial({ color: 0x7692ff, transparent: true, opacity: 0.22, depthWrite: false, clippingPlanes: clips }));
        // 覆盖 LineBasicMaterial（aimLine）与 BackSide/FLIP_SIDED 基础材质变体，避免战中首次编连。
        const lineGeo = new THREE.BufferGeometry().setFromPoints([new THREE.Vector3(), new THREE.Vector3(0, 1, 0)]);
        const lineMat = new THREE.LineBasicMaterial({ color: 0xfffa00, transparent: true, opacity: 0.8, depthWrite: false });
        warmupResources.geometries.push(lineGeo);
        warmupResources.materials.push(lineMat);
        group.add(new THREE.Line(lineGeo, lineMat));
        addWarmupMat(boxGeo, new THREE.MeshBasicMaterial({ color: 0xffffff, side: THREE.BackSide, transparent: true, depthWrite: false }));
        // 预热武器挥砍拖尾使用的双面加色 MeshBasicMaterial；多场景存在无雾 heroScene 时按真实目标场景编译。
        const trailWarmupMat = new THREE.MeshBasicMaterial({ color: 0xaef2e0, transparent: true, opacity: 0.4, depthWrite: false, blending: THREE.AdditiveBlending, side: THREE.DoubleSide });
        if (heroScene && heroScene !== targetScene) {
          warmupResources.materials.push(trailWarmupMat);
          trailGroup = new THREE.Group();
          trailGroup.add(new THREE.Mesh(boxGeo, trailWarmupMat));
        } else {
          addWarmupMat(boxGeo, trailWarmupMat);
        }

        const boltGeo = boltGeometry.get('fire', 0.45);
        addWarmupMat(boltGeo, new THREE.MeshBasicMaterial({ vertexColors: true, color: 0xffffff, toneMapped: false, clippingPlanes: clips }));
        addWarmupMat(boltGeo, new THREE.MeshBasicMaterial({ vertexColors: true, color: 0xff8a36, transparent: true, opacity: 0.48, depthWrite: false, clippingPlanes: clips }));

        if (entities.hitFlashMaterial) addWarmupMat(boxGeo, entities.hitFlashMaterial, false, false);
        if (entities.freezeMaterial) addWarmupMat(boxGeo, entities.freezeMaterial, false, false);
        if (entities._shieldMat) addWarmupMat(sphereGeo, entities._shieldMat, false, false);
        const morphGeo = new THREE.PlaneGeometry(1, 1);
        warmupResources.geometries.push(morphGeo);
        morphGeo.morphTargetsRelative = true;
        morphGeo.morphAttributes.position = Array.from({ length: 3 }, () =>
          new THREE.Float32BufferAttribute(new Float32Array(morphGeo.attributes.position.count * 3), 3));
        const ghostMat = occlusionGhosts.materials.normal;
        addWarmupMat(boxGeo, ghostMat, false, false);
        addWarmupMat(morphGeo, ghostMat.clone());
        // 每个变体保留独立材质，使 compileAsync 等待该变体自己的 Program。
        if (trailGroup) {
          for (const [geo, source] of [[boxGeo, entities.hitFlashMaterial],
            [morphGeo, entities.hitFlashMaterial], [entities._freezeGeo, entities.freezeMaterial]]) {
            const mat = source.clone();
            warmupResources.materials.push(mat);
            trailGroup.add(new THREE.Mesh(geo, mat));
          }
        }

        // 预热与保活运行期易触发 cache-miss 或 releaseProgram 删后重编的基础/PBR/剖切着色器变体。
        const unitTex = makeUnitTex();
        addWarmupMat(boxGeo, new THREE.MeshBasicMaterial({ color: 0xffffff, side: THREE.DoubleSide }));
        addWarmupMat(boxGeo, new THREE.MeshStandardMaterial({ color: 0xffffff, transparent: true, opacity: 0.5, side: THREE.BackSide, depthWrite: false }));
        addWarmupMat(boxGeo, new THREE.MeshStandardMaterial({ color: 0xffffff, transparent: true, opacity: 0.5, side: THREE.FrontSide, depthWrite: false }));
        addWarmupMat(boxGeo, new THREE.MeshStandardMaterial({ map: unitTex, roughnessMap: unitTex }));
        addWarmupMat(boxGeo, makeFresnelMat({ map: unitTex, emissiveMap: unitTex }));
        addWarmupMat(boxGeo, makeFresnelMat({ map: unitTex, emissiveMap: unitTex, vertexColors: true, side: THREE.DoubleSide }));
        addWarmupMat(boxGeo, makeFresnelMat({ vertexColors: true, side: THREE.DoubleSide }));
        addWarmupMat(boxGeo, makeFresnelMat({ map: unitTex, roughnessMap: unitTex, emissiveMap: unitTex }));
        if (clipPlane) {
          addWarmupMat(boxGeo, new THREE.MeshStandardMaterial({ color: 0x8a7d65, clippingPlanes: [clipPlane] }));
          for (const vertexColors of [true, false]) {
            const stairMat = useWorldMap(new THREE.MeshStandardMaterial({
              color: 0xffffff, map: unitTex, vertexColors, roughness: 0.93, clippingPlanes: [clipPlane],
            }));
            const stairInst = new THREE.InstancedMesh(boxGeo, stairMat, 1);
            if (vertexColors) stairInst.setColorAt(0, new THREE.Color(0xffffff));
            warmupResources.geometries.push(stairInst);
            warmupResources.materials.push(stairMat);
            group.add(stairInst);
          }
        }

        spellForms.collectWarmupTargets(group, warmupResources);
        const targets = [group, particles.mesh, shards.mesh, trails.mesh, floatingNumbers.mesh];
        const compilations = targets.map(target => compile(target, camera, targetScene));
        if (trailGroup) compilations.push(compile(trailGroup, camera, heroScene));
        const pending = Promise.all(compilations).then(() => warmupBatches.has(warmupResources), () => false);
        warming.set(warmMode, pending);
        const ok = await pending;
        if (warming.get(warmMode) === pending) warming.delete(warmMode);
        if (ok) warmedShaderModes.add(warmMode);
        else releaseBatch(warmupResources);
        return ok;
      } catch {
        releaseBatch(warmupResources);
        return false;
      } finally {
        group.clear();
        trailGroup?.clear();
      }
    },

    syncAttachments() {
      spellForms.syncAttachments?.();
    },

    invalidateShaders() {
      warmedShaderModes.clear();
      disposeWarmupResources();
    },

    dispose() {
      engineDisposed = true;
      warmedShaderModes.clear();
      this.clearWorldState();
      spellForms.dispose();
      disposeWarmupResources();
      particles.dispose();
      shards.dispose();
      occlusionGhosts.dispose();
      boltGeometry.dispose();
      rings.dispose();
      trails.dispose();
      entities.dispose();
      floatingNumbers.dispose();
    },
  };
}

/**
 * 提供与 public/layer-effects.mjs 完全一致的适配器工厂，
 * 以便 work/visuals 仅需极少改动即可无缝接管 LayerScene 的法术与受击渲染。
 */
export function createUpgradedEffectsView({ THREE, ELEMENT_COLORS, trace, eye, supportNear }) {
  const ensureEngine = host => {
    if (!host.__vfxEngine) {
      host.__vfxEngine = createVfxEngine({
        THREE,
        scene: host.scene,
        clippingPlanes: [],
      });
    }
    return host.__vfxEngine;
  };

  return {
    triggerLocalSlash(spec) {
      this.initLayerResources?.();
      const mesh = ensureEngine(this).triggerLocalSlash(spec, this.combatAnimationTime?.());
      this.heroSlashAnim = mesh.userData.slash;
      return mesh;
    },
    triggerLocalCast(spec) {
      this.initLayerResources?.();
      return ensureEngine(this).triggerLocalCast(spec, this.combatAnimationTime?.());
    },
    triggerLocalDash(spec) {
      this.initLayerResources?.();
      return ensureEngine(this).triggerLocalDash(spec, this.combatAnimationTime?.());
    },
    triggerLocalHit(spec) {
      this.initLayerResources?.();
      return ensureEngine(this).triggerLocalHit(spec, this.combatAnimationTime?.());
    },
    triggerLocalInteract(spec) {
      this.initLayerResources?.();
      return ensureEngine(this).triggerLocalInteract(spec);
    },
    swordEffect(e) {
      return ensureEngine(this).swordEffect(e);
    },
    updateSpellEffects(state) {
      return ensureEngine(this).syncSnapshot(this, state, { trace, eye, supportNear });
    },
    animateSpellEffects(seconds, dt = 1 / 60) {
      return ensureEngine(this).animate(this, dt, seconds);
    },
    clearSpellEffectsState() {
      return this.__vfxEngine?.clearWorldState(this);
    },
    warmupVfxShaders(options) {
      if (this.disposed || this.softwareRenderer || !this.renderer || !this.camera || !this.scene) return false;
      this.initLayerResources?.();
      return ensureEngine(this).warmupShaders(this.renderer, this.camera, this.scene, options);
    },
    getVfxDiagnostics() {
      const eng = this.__vfxEngine;
      if (!eng) return null;
      const transient = {
        ...eng.spellForms.getDiagnostics(),
        particles: eng.particles.activeCount,
        rings: eng.rings.activeCount,
        trails: eng.trails.trails.size,
        floatingNumbers: eng.floatingNumbers.activeNumberCount,
        floatingGlyphs: eng.floatingNumbers.activeGlyphCount,
      };
      // Existing callers enumerate transient effects. Occlusion is persistent scene state.
      const occlusionGhosts = eng.occlusionGhosts.activeCount;
      return Object.defineProperties(transient, {
        occlusionGhosts: { value: occlusionGhosts },
        toJSON: { value: () => ({ ...transient, occlusionGhosts }) },
      });
    },
  };
}
