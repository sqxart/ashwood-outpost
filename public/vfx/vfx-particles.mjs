import { resolveElementProfile } from './vfx-palette.mjs';

/**
 * 《灰林前哨》风格化几何粒子池 & 地面脉冲池 & 弹道丝带拖尾
 * - 零外部包依赖，单 InstancedMesh Draw Call 渲染全屏所有粒子
 * - 原生挂载 clippingPlanes 支持多层立体建筑剖切
 * - 预分配固定池，战斗高频爆发零 GC 抖动
 */

/** 风格化菱形双锥几何体（作为火花、冰晶、孢子、碎片的基础粒子网格） */
function createDiamondParticleGeometry(THREE) {
  const geo = new THREE.OctahedronGeometry(0.5, 0);
  // 沿局部 +Y 轴拉长成锐利菱晶，便于按速度方向拉长飞溅
  geo.scale(0.55, 1.45, 0.55);
  return geo;
}

/**
 * 基于 THREE.InstancedMesh 的高性能风格化粒子池。
 */
export class StylizedParticlePool {
  /**
   * @param {object} opts
   * @param {*} opts.THREE Three.js 模块命名空间
   * @param {*} opts.scene 目标场景（或可挂节点）
   * @param {number} [opts.capacity=512] 最大活跃粒子数
   * @param {Array} [opts.clippingPlanes] LayerScene 剖切平面数组
   */
  constructor({ THREE, scene, capacity = 512, clippingPlanes = null }) {
    this.THREE = THREE;
    this.scene = scene;
    this.capacity = capacity;
    this.clippingPlanes = clippingPlanes || [];

    this._dummy = new THREE.Object3D();
    this._up = new THREE.Vector3(0, 1, 0);
    this._velDir = new THREE.Vector3();
    this._quat = new THREE.Quaternion();
    this._color = new THREE.Color();

    this.geometry = createDiamondParticleGeometry(THREE);
    // 禁用 toneMapped，允许实例颜色乘上 hdrBoost 直接超过 Bloom 阈值（>1.15）发光，同时保留高饱和色底
    this.material = new THREE.MeshBasicMaterial({
      color: 0xffffff,
      toneMapped: false,
      transparent: true,
      opacity: 0.94,
      depthWrite: false,
      clippingPlanes: this.clippingPlanes,
    });

    this.mesh = new THREE.InstancedMesh(this.geometry, this.material, capacity);
    this.mesh.name = 'vfxStylizedParticles';
    this.mesh.frustumCulled = false;
    this.mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    this.mesh.count = 0;

    // 为每个粒子预分配纯数值槽位，运行期零对象创建
    this._particles = Array.from({ length: capacity }, () => ({
      active: false,
      age: 0,
      life: 0.4,
      x: 0, y: 0, z: 0,
      vx: 0, vy: 0, vz: 0,
      ox: 0, oy: 0, inward: 0, swirl: 0,
      gravity: 2.0,
      drag: 1.5,
      size: 0.1,
      stretch: 1.0,
      spin: 0,
      r: 1, g: 1, b: 1,
    }));
    this._cursor = 0;

    // 先初始化一条白色实例色缓冲区，确保 instanceColor 立即就绪
    this.mesh.setColorAt(0, new THREE.Color(1, 1, 1));
    if (this.mesh.instanceColor) {
      this.mesh.instanceColor.setUsage(THREE.DynamicDrawUsage);
    }
    this.scene?.add?.(this.mesh);
  }

  /**
   * 在指定世界坐标爆发一组风格化粒子。
   * 注意：外部调用沿用游戏世界坐标系 (x, y, z=高度)，内部自动映射到 Three.js (x, z, y)。
   */
  emitBurst({
    x = 0,
    y = 0,
    z = 0.5,
    element = 'fire',
    count = 10,
    speed = 4.2,
    upward = 2.6,
    life = 0.42,
    spread = 0.25,
    size = null,
    stretch = 2.2,
    dirX = 0,
    dirY = 0,
    dirBias = 0,
    inward = 0,
    swirl = 0,
  }) {
    const profile = resolveElementProfile(element);
    const baseSize = size ?? profile.particleScale;
    // 在浅底环境下把中心核色与主色混合后再按 hdrBoost 提亮，既有颜色识别度又能精准激起 Bloom
    this._color.setHex(profile.baseHex).lerp(new this.THREE.Color(profile.coreHex), 0.38).multiplyScalar(profile.hdrBoost);

    for (let i = 0; i < count; i++) {
      const slot = this._allocSlot();
      const angle = Math.random() * Math.PI * 2;
      const radialSpeed = (0.35 + Math.random() * 0.85) * speed;
      const bias = dirBias > 0 ? dirBias : 0;

      slot.active = true;
      slot.ox = x;
      slot.oy = y;
      slot.inward = inward;
      slot.swirl = swirl;
      slot.age = 0;
      slot.life = life * (0.72 + Math.random() * 0.56);
      slot.x = x + (Math.random() - 0.5) * spread;
      slot.y = y + (Math.random() - 0.5) * spread;
      slot.z = z + (Math.random() - 0.5) * spread * 0.6;
      slot.vx = Math.cos(angle) * radialSpeed + dirX * bias;
      slot.vy = Math.sin(angle) * radialSpeed + dirY * bias;
      slot.vz = upward * (0.4 + Math.random() * 0.9);
      slot.gravity = profile.particleGravity;
      slot.drag = profile.particleDrag;
      slot.size = baseSize * (0.75 + Math.random() * 0.65);
      slot.stretch = stretch;
      slot.spin = (Math.random() - 0.5) * 8.0;
      slot.r = this._color.r;
      slot.g = this._color.g;
      slot.b = this._color.b;
    }
  }

  _allocSlot() {
    for (let i = 0; i < this.capacity; i++) {
      const idx = (this._cursor + i) % this.capacity;
      if (!this._particles[idx].active) {
        this._cursor = (idx + 1) % this.capacity;
        return this._particles[idx];
      }
    }
    // 满池时覆盖最老游标槽位，保证高烈度混战绝不崩溃也不扩容 GC
    const slot = this._particles[this._cursor];
    this._cursor = (this._cursor + 1) % this.capacity;
    return slot;
  }

  /** 每帧以客户端 dt 推进所有粒子并打包上传实例矩阵 */
  update(dt) {
    if (dt <= 0) return;
    let aliveCount = 0;
    const dummy = this._dummy;
    const velDir = this._velDir;

    for (let i = 0; i < this.capacity; i++) {
      const p = this._particles[i];
      if (!p.active) continue;

      p.age += dt;
      if (p.age >= p.life) {
        p.active = false;
        continue;
      }

      const dragFactor = Math.exp(-p.drag * dt);
      // 游戏水平面是 XY；按当前半径转动切线，近中心时平滑减弱牵引。
      if (p.inward !== 0 || p.swirl !== 0) {
        const dx = p.x - p.ox, dy = p.y - p.oy;
        const step = dt / Math.max(0.25, Math.hypot(dx, dy));
        p.vx += (-dx * p.inward - dy * p.swirl) * step;
        p.vy += (-dy * p.inward + dx * p.swirl) * step;
      }
      p.vx *= dragFactor;
      p.vy *= dragFactor;
      p.vz = p.vz * dragFactor - p.gravity * dt;

      p.x += p.vx * dt;
      p.y += p.vy * dt;
      p.z += p.vz * dt;

      // 防止下落粒子穿进地板下方太多
      if (p.z < -4.2) p.z = -4.2;

      const t = p.age / p.life;
      const scaleCurve = Math.sin(Math.min(1, t * 4.5) * Math.PI * 0.5) * (1.0 - Math.pow(t, 1.8));
      const s = Math.max(0.001, p.size * scaleCurve);

      dummy.position.set(p.x, p.z, p.y);
      velDir.set(p.vx, p.vz, p.vy);
      const speedLen = velDir.length();
      if (speedLen > 0.05) {
        velDir.divideScalar(speedLen);
        this._quat.setFromUnitVectors(this._up, velDir);
        dummy.quaternion.copy(this._quat);
        const stretchLen = Math.min(3.5, 1.0 + speedLen * 0.14 * p.stretch);
        dummy.scale.set(s, s * stretchLen, s);
      } else {
        dummy.rotation.set(p.age * p.spin, p.age * p.spin * 0.7, 0);
        dummy.scale.set(s, s, s);
      }

      dummy.updateMatrix();
      this.mesh.setMatrixAt(aliveCount, dummy.matrix);

      // 末尾半程渐暗亮度，配合关闭 alpha 混合的 HDR 闪灭效果很干净
      const fade = 1.0 - Math.pow(t, 2.2);
      this._color.setRGB(p.r * fade, p.g * fade, p.b * fade);
      this.mesh.setColorAt(aliveCount, this._color);
      aliveCount++;
    }

    this.mesh.count = aliveCount;
    if (aliveCount > 0) {
      this.mesh.instanceMatrix.needsUpdate = true;
      if (this.mesh.instanceColor) this.mesh.instanceColor.needsUpdate = true;
    }
  }

  get activeCount() {
    return this.mesh.count;
  }

  /** 退界时释放活动槽位，并立即停止绘制上一帧的粒子实例。 */
  clear() {
    for (const particle of this._particles) particle.active = false;
    this._cursor = 0;
    this.mesh.count = 0;
  }

  dispose() {
    this.scene?.remove?.(this.mesh);
    this.mesh.count=0;
    this.mesh.dispose?.();
    this.geometry.dispose();
    this.material.dispose();
  }
}

/** 护盾碎壳使用游戏坐标发射，在写入实例矩阵时转换到 Y 向上。 */
export class ShieldShardPool {
  constructor({ THREE, scene, capacity = 96, clippingPlanes = [] }) {
    this.geometry = new THREE.OctahedronGeometry(0.5, 0).scale(0.75, 1.45, 0.16);
    this.material = new THREE.MeshBasicMaterial({ color: 0xffffff, transparent: true, opacity: 0.92,
      depthWrite: false, side: THREE.DoubleSide, toneMapped: false, clippingPlanes });
    this.mesh = new THREE.InstancedMesh(this.geometry, this.material, capacity);
    this.mesh.name = 'vfxShieldShards';
    this.mesh.frustumCulled = false;
    this.mesh.count = 0;
    this.transform = new THREE.Object3D();
    this.tint = new THREE.Color();
    this.core = new THREE.Color();
    this.mesh.setColorAt(0, this.tint);
    this.mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    this.mesh.instanceColor.setUsage(THREE.DynamicDrawUsage);
    this.slots = Array.from({ length: capacity }, () => ({ active: false, tint: new THREE.Color() }));
    this.cursor = 0;
    scene?.add(this.mesh);
  }

  emitBreak({ x, y, z = 0.85, color = 0x8cc8ff, coreColor = 0xe8f6ff, count = 14,
    radius = 0.72, speed = 4.6, life = 0.52 }) {
    const turn = Math.PI * (3 - Math.sqrt(5)), phase = Math.random() * 2 * Math.PI;
    this.core.setHex(coreColor);
    for (let i = 0; i < count; i++) {
      const p = this.slots[this.cursor];
      this.cursor = (this.cursor + 1) % this.slots.length;
      const nz = 1 - 2 * (i + 0.25 + Math.random() * 0.5) / count;
      const angle = phase + turn * i + (Math.random() - 0.5) * 0.25;
      const radial = Math.sqrt(1 - nz * nz), nx = radial * Math.cos(angle), ny = radial * Math.sin(angle);
      const v = speed * (0.8 + Math.random() * 0.4);
      p.active = true;
      p.age = 0;
      p.life = life;
      p.floor = z - 0.85;
      p.x = x + nx * radius; p.y = y + ny * radius; p.z = z + nz * radius;
      p.vx = nx * v; p.vy = ny * v; p.vz = nz * v + 1;
      p.ax = Math.random() * 6.28; p.ay = Math.random() * 6.28; p.az = Math.random() * 6.28;
      p.rx = (Math.random() - 0.5) * 16; p.ry = (Math.random() - 0.5) * 16; p.rz = (Math.random() - 0.5) * 16;
      p.size = 0.16 + Math.random() * 0.16;
      p.tint.setHex(color).lerp(this.core, Math.random()).multiplyScalar(1.35);
    }
  }

  update(dt) {
    let count = 0;
    const drag = Math.exp(-1.5 * dt), transform = this.transform;
    for (const p of this.slots) {
      if (!p.active) continue;
      p.age += dt;
      if (p.age >= p.life) { p.active = false; continue; }
      if (p.z > p.floor || p.vz > 0) {
        p.vx *= drag; p.vy *= drag; p.vz = p.vz * drag - 7.5 * dt;
        p.x += p.vx * dt; p.y += p.vy * dt; p.z = Math.max(p.floor, p.z + p.vz * dt);
        p.ax += p.rx * dt; p.ay += p.ry * dt; p.az += p.rz * dt;
      }
      const fade = 1 - Math.pow(p.age / p.life, 2.2);
      transform.position.set(p.x, p.z, p.y);
      transform.rotation.set(p.ax, p.ay, p.az);
      transform.scale.setScalar(p.size * fade);
      transform.updateMatrix();
      this.mesh.setMatrixAt(count, transform.matrix);
      this.mesh.setColorAt(count++, this.tint.copy(p.tint).multiplyScalar(fade));
    }
    this.mesh.count = count;
    if (count) {
      this.mesh.instanceColor.needsUpdate = true;
      this.mesh.instanceMatrix.needsUpdate = true;
    }
  }

  get activeCount() { return this.mesh.count; }

  clear() {
    for (const p of this.slots) p.active = false;
    this.mesh.count = this.cursor = 0;
  }

  dispose() {
    this.clear();
    this.mesh.removeFromParent();
    this.mesh.dispose();
    this.geometry.dispose();
    this.material.dispose();
  }
}

/**
 * 轻量地面瞬发投影池（用于爆发冲击波、施法脚底星轨阵、落地波纹、击杀脉冲）。
 * 复用 PlaneGeometry，只为少量同时存在的瞬发效果分配预置材质槽位。
 */
export class OneShotRingPool {
  constructor({ THREE, scene, createFieldMaterial, capacity = 48, clippingPlanes = null }) {
    this.THREE = THREE;
    this.scene = scene;
    this.createFieldMaterial = createFieldMaterial;
    this.clippingPlanes = clippingPlanes || [];
    this.sharedPlane = new THREE.PlaneGeometry(2, 2);
    this.sharedPlane.rotateX(-Math.PI / 2);

    this._items = Array.from({ length: capacity }, () => {
      const mat = createFieldMaterial(THREE, { mode: 2, clippingPlanes: this.clippingPlanes });
      const mesh = new THREE.Mesh(this.sharedPlane, mat);
      mesh.visible = false;
      mesh.renderOrder = 3;
      this.scene?.add?.(mesh);
      return { active: false, mesh, mat, age: 0, duration: 0.45, startRadius: 0.5, endRadius: 2.0 };
    });
    this._cursor = 0;
  }

  spawn({
    x = 0,
    y = 0,
    z = 0.08,
    element = 'fire',
    secondaryElement = null,
    mode = 2,
    startRadius = 0.6,
    endRadius = 2.0,
    duration = 0.45,
    opacity = 0.95,
  }) {
    let slot = this._items.find(it => !it.active);
    if (!slot) {
      slot = this._items[this._cursor];
      this._cursor = (this._cursor + 1) % this._items.length;
    }
    const primary = resolveElementProfile(element);
    const secondary = secondaryElement ? resolveElementProfile(secondaryElement) : primary;

    slot.active = true;
    slot.age = 0;
    slot.duration = Math.max(0.12, duration);
    slot.startRadius = startRadius;
    slot.endRadius = endRadius;

    slot.mesh.position.set(x, z, y);
    slot.mesh.scale.setScalar(startRadius);
    slot.mesh.visible = true;

    const u = slot.mat.uniforms;
    u.uMode.value = mode;
    u.uVariant.value = primary.fieldVariant;
    u.uBaseColor.value.setHex(primary.baseHex);
    u.uCoreColor.value.setHex(primary.coreHex);
    u.uSecondaryColor.value.setHex(secondary.baseHex);
    u.uBoost.value = primary.hdrBoost;
    u.uProgress.value = 0;
    u.uOpacity.value = opacity;
  }

  update(dt, seconds) {
    for (const slot of this._items) {
      if (!slot.active) continue;
      slot.age += dt;
      const p = slot.age / slot.duration;
      if (p >= 1) {
        slot.active = false;
        slot.mesh.visible = false;
        continue;
      }
      const radius = slot.startRadius + (slot.endRadius - slot.startRadius) * Math.pow(p, 0.7);
      slot.mesh.scale.setScalar(radius);
      slot.mat.uniforms.uProgress.value = p;
      slot.mat.uniforms.uTime.value = seconds;
    }
  }

  get activeCount() {
    let n = 0;
    for (const s of this._items) if (s.active) n++;
    return n;
  }

  /** 撤下当前房间的扩散环，保留槽位供下一帧使用。 */
  clear() {
    for (const slot of this._items) {
      slot.active = false;
      slot.mesh.visible = false;
    }
    this._cursor = 0;
  }

  dispose() {
    for (const slot of this._items) {
      this.scene?.remove?.(slot.mesh);
      slot.mat.dispose();
    }
    this._items.length=0;
    this.sharedPlane.dispose();
  }
}

/**
 * 弹道动态条带拖尾池：
 * 使用单组共用的动态 TriangleStrip Buffer（仅 1 个 Draw Call 渲染全部存活和消散中弹道拖尾），
 * 解决弹道离开或命中时拖尾突然消失的割裂感。
 */
export class RibbonTrailPool {
  constructor({ THREE, scene, maxTrails = 64, pointsPerTrail = 10, clippingPlanes = null }) {
    this.THREE = THREE;
    this.scene = scene;
    this.maxTrails = maxTrails;
    this.pointsPerTrail = pointsPerTrail;
    this.trails = new Map(); // id -> { points, color, width, life, dying, age }

    const vertsPerTrail = pointsPerTrail * 2;
    const totalVerts = maxTrails * vertsPerTrail;
    this.positions = new Float32Array(totalVerts * 3);
    this.colors = new Float32Array(totalVerts * 4);
    const indices = [];
    for (let t = 0; t < maxTrails; t++) {
      const base = t * vertsPerTrail;
      for (let s = 0; s < pointsPerTrail - 1; s++) {
        const a = base + s * 2;
        const b = a + 1;
        const c = a + 2;
        const d = a + 3;
        indices.push(a, b, c, b, d, c);
      }
    }

    this.geometry = new THREE.BufferGeometry();
    const posAttr = new THREE.BufferAttribute(this.positions, 3);
    posAttr.setUsage(THREE.DynamicDrawUsage);
    const colAttr = new THREE.BufferAttribute(this.colors, 4);
    colAttr.setUsage(THREE.DynamicDrawUsage);
    this.geometry.setAttribute('position', posAttr);
    this.geometry.setAttribute('color', colAttr);
    this.geometry.setIndex(indices);
    this.geometry.setDrawRange(0, 0);

    this.material = new THREE.MeshBasicMaterial({
      vertexColors: true,
      transparent: true,
      depthWrite: false,
      side: THREE.DoubleSide,
      toneMapped: false,
      clippingPlanes: clippingPlanes || [],
    });

    this.mesh = new THREE.Mesh(this.geometry, this.material);
    this.mesh.name = 'vfxProjectileTrails';
    this.mesh.frustumCulled = false;
    this.mesh.renderOrder = 4;
    this.scene?.add?.(this.mesh);
    this._tmpColor = new THREE.Color();
  }

  /** 记录某弹体当前帧的位置，自动去重距离过短的点 */
  track(id, x, y, z, element = 'fire', width = 0.22) {
    let entry = this.trails.get(id);
    if (!entry) {
      if (this.trails.size >= this.maxTrails) {
        const oldestKey = this.trails.keys().next().value;
        this.trails.delete(oldestKey);
      }
      const profile = resolveElementProfile(element);
      this._tmpColor.setHex(profile.baseHex).lerp(new this.THREE.Color(profile.coreHex), 0.35).multiplyScalar(profile.hdrBoost * 0.78);
      entry = {
        points: [],
        r: this._tmpColor.r,
        g: this._tmpColor.g,
        b: this._tmpColor.b,
        width,
        dying: false,
        fade: 1.0,
      };
      this.trails.set(id, entry);
    }
    entry.dying = false;
    entry.fade = 1.0;
    const pts = entry.points;
    const head = pts[0];
    // 首点连续移动，第二个点固定。按累计距离采样，低速弹也能留下完整拖尾。
    const anchor = pts[1];
    const moved = head && Math.hypot(head.x-x, head.z-y, head.y-z) > 1e-5;
    if (!head || moved && (!anchor || Math.hypot(head.x-anchor.x, head.y-anchor.y, head.z-anchor.z) >= .14)) {
      pts.unshift({ x, y: z, z: y });
      if (pts.length > this.pointsPerTrail) pts.pop();
    } else {
      head.x = x; head.y = z; head.z = y;
    }
  }

  /** 弹体从快照消失时将其标记为衰减态，平滑收缩并淡出 */
  markMissing(activeIds) {
    for (const [id, entry] of this.trails) {
      if (!activeIds.has(id) && !entry.dying) {
        entry.dying = true;
      }
    }
  }

  update(dt) {
    let trailIndex = 0;
    const vertsPerTrail = this.pointsPerTrail * 2;
    const pos = this.positions;
    const col = this.colors;

    for (const [id, entry] of this.trails) {
      if (entry.dying) {
        entry.fade -= dt * 4.2;
        if (entry.points.length > 2 && entry.fade < 0.7) entry.points.pop();
        if (entry.fade <= 0 || entry.points.length < 2) {
          this.trails.delete(id);
          continue;
        }
      }
      if (entry.points.length < 2) continue;
      if (trailIndex >= this.maxTrails) break;

      const baseVert = trailIndex * vertsPerTrail;
      const pts = entry.points;
      const count = pts.length;

      for (let i = 0; i < this.pointsPerTrail; i++) {
        const pIdx = Math.min(i, count - 1);
        const curr = pts[pIdx];
        const prev = pts[Math.max(0, pIdx - 1)];
        const next = pts[Math.min(count - 1, pIdx + 1)];

        // 切线在 XZ 水平面求垂直侧向向量，兼顾正交俯视角的最大可视宽度
        let tx = next.x - prev.x;
        let tz = next.z - prev.z;
        const len = Math.hypot(tx, tz) || 1;
        tx /= len; tz /= len;
        const nx = -tz;
        const nz = tx;

        const t = i / Math.max(1, count - 1);
        const halfW = entry.width * (1.0 - t) * 0.5 * entry.fade;
        const alpha = (1.0 - t) * 0.85 * entry.fade;

        const v0 = (baseVert + i * 2) * 3;
        const v1 = (baseVert + i * 2 + 1) * 3;
        pos[v0] = curr.x + nx * halfW;
        pos[v0 + 1] = curr.y;
        pos[v0 + 2] = curr.z + nz * halfW;

        pos[v1] = curr.x - nx * halfW;
        pos[v1 + 1] = curr.y;
        pos[v1 + 2] = curr.z - nz * halfW;

        const c0 = (baseVert + i * 2) * 4;
        const c1 = (baseVert + i * 2 + 1) * 4;
        col[c0] = entry.r; col[c0 + 1] = entry.g; col[c0 + 2] = entry.b; col[c0 + 3] = alpha;
        col[c1] = entry.r; col[c1 + 1] = entry.g; col[c1 + 2] = entry.b; col[c1 + 3] = alpha;
      }
      trailIndex++;
    }

    const indexCount = trailIndex * (this.pointsPerTrail - 1) * 6;
    this.geometry.setDrawRange(0, indexCount);
    if (indexCount > 0) {
      this.geometry.attributes.position.needsUpdate = true;
      this.geometry.attributes.color.needsUpdate = true;
    }
  }

  /** 清除活动与消散中的尾迹，同时撤下已提交的条带索引。 */
  clear() {
    this.trails.clear();
    this.geometry.setDrawRange(0, 0);
  }

  dispose() {
    this.clear();
    this.scene?.remove?.(this.mesh);
    this.geometry.dispose();
    this.material.dispose();
  }
}
