import { resolveElementProfile } from './vfx-palette.mjs';

/**
 * 《灰林前哨》高性能 3D 飘字伤害 / 暴击 / 治疗 / 状态数字系统
 *
 * 工程特点：
 * 1. 单张共享高清描边字形图集（CanvasTexture）+ 单 InstancedMesh（1 Draw Call 渲染全屏所有字符），
 *    杜绝逐字创建 CanvasTexture 导致的纹理上传卡顿与 GC 抖动。
 * 2. 自带 2.5px 深墨描边，在 S1 浅灰绿地面（0xcbd2c1）及 HDR Bloom 环境下依然字字清晰锐利。
 * 3. 无 DOM / 无头 Node 测试环境自动安全降级，不报错不阻塞。
 */

const GLYPHS = ['0', '1', '2', '3', '4', '5', '6', '7', '8', '9', '+', '-', '!', '.', '×'];
const TAGS = {
  // 双格词条（cols=2）必须从整行内不会跨越第 8 列边界的槽位起排（row 2 从 slot 16 起）
  CRIT: { text: '暴击', slot: 16, cols: 2 },
  BREAK: { text: '破甲', slot: 18, cols: 2 },
  RESONANCE: { text: '共鸣', slot: 20, cols: 2 },
};

const ATLAS_COLS = 8;
const ATLAS_ROWS = 4;
const CELL_PX = 96;

/** 在浏览器中一次性构建带粗墨描边的矢量数字与战术词条图集 */
function createGlyphAtlasTexture(THREE) {
  if (typeof document === 'undefined') return null;
  const canvas = document.createElement('canvas');
  canvas.width = ATLAS_COLS * CELL_PX;
  canvas.height = ATLAS_ROWS * CELL_PX;
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;

  ctx.clearRect(0, 0, canvas.width, canvas.height);
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.lineJoin = 'round';

  const drawCell = (slot, text, fontPx, isWide = false) => {
    const col = slot % ATLAS_COLS;
    const row = Math.floor(slot / ATLAS_COLS);
    const w = isWide ? CELL_PX * 2 : CELL_PX;
    const cx = col * CELL_PX + w * 0.5;
    const cy = row * CELL_PX + CELL_PX * 0.52;

    ctx.font = `900 ${fontPx}px "Saira", "Microsoft YaHei", "PingFang SC", sans-serif`;
    // 深墨炭黑硬描边保证在任何浅色地面/法阵之上都拥有极高识别度
    ctx.strokeStyle = 'rgba(18, 25, 22, 0.96)';
    ctx.lineWidth = Math.round(fontPx * 0.18);
    ctx.strokeText(text, cx, cy);

    // 微弱内亮边缘 + 纯白主体，渲染时按元素色相着色
    ctx.fillStyle = '#ffffff';
    ctx.fillText(text, cx, cy);
  };

  for (let i = 0; i < GLYPHS.length; i++) {
    drawCell(i, GLYPHS[i], 64, false);
  }
  drawCell(TAGS.CRIT.slot, TAGS.CRIT.text, 44, true);
  drawCell(TAGS.BREAK.slot, TAGS.BREAK.text, 44, true);
  drawCell(TAGS.RESONANCE.slot, TAGS.RESONANCE.text, 44, true);

  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.generateMipmaps = true;
  tex.needsUpdate = true;
  return tex;
}

export class FloatingNumberPool {
  constructor({ THREE, scene, maxGlyphs = 256, clippingPlanes = null } = {}) {
    this.THREE = THREE;
    this.scene = scene;
    this.maxGlyphs = maxGlyphs;
    this.clippingPlanes = clippingPlanes || [];

    this._atlas = createGlyphAtlasTexture(THREE);
    this._dummy = new THREE.Object3D();
    this._color = new THREE.Color();
    this._mixColor = new THREE.Color();

    this._uvRects = new Float32Array(maxGlyphs * 4);
    this._colorAlphas = new Float32Array(maxGlyphs * 4);

    this.geometry = new THREE.PlaneGeometry(1, 1);
    this._uvAttr = new THREE.InstancedBufferAttribute(this._uvRects, 4);
    this._uvAttr.setUsage(THREE.DynamicDrawUsage);
    this._colAttr = new THREE.InstancedBufferAttribute(this._colorAlphas, 4);
    this._colAttr.setUsage(THREE.DynamicDrawUsage);

    this.geometry.setAttribute('aUvRect', this._uvAttr);
    this.geometry.setAttribute('aColorAlpha', this._colAttr);
    this._outlineAttr = new THREE.InstancedBufferAttribute(new Float32Array(maxGlyphs), 1);
    this._outlineAttr.setUsage(THREE.DynamicDrawUsage);
    this.geometry.setAttribute('aOutlinePulse', this._outlineAttr);

    this.material = new THREE.ShaderMaterial({
      transparent: true,
      depthWrite: false,
      depthTest: false, // 伤害飘字始终显示在角色与法阵之上，不被建筑边缘或模型遮半截
      clipping: false,
      uniforms: {
        uMap: { value: this._atlas },
        uHasMap: { value: this._atlas ? 1.0 : 0.0 },
      },
      vertexShader: /* glsl */ `
        attribute vec4 aUvRect;
        attribute vec4 aColorAlpha;
        attribute float aOutlinePulse;
        varying vec2 vUv;
        varying vec4 vColorAlpha;
        varying float vOutlinePulse;
        void main() {
          // CanvasTexture 默认 flipY = true，Canvas 顶部行对应 V = 1
          vUv = vec2(
            aUvRect.x + uv.x * aUvRect.z,
            aUvRect.y + uv.y * aUvRect.w
          );
          vColorAlpha = aColorAlpha;
          vOutlinePulse = aOutlinePulse;
          vec4 mvPosition = modelViewMatrix * instanceMatrix * vec4(position, 1.0);
          gl_Position = projectionMatrix * mvPosition;
        }
      `,
      fragmentShader: /* glsl */ `
        uniform sampler2D uMap;
        uniform float uHasMap;
        varying vec2 vUv;
        varying vec4 vColorAlpha;
        varying float vOutlinePulse;
        void main() {
          if (uHasMap < 0.5) discard;
          vec4 tex = texture2D(uMap, vUv);
          float alpha = tex.a * vColorAlpha.a;
          if (alpha < 0.02) discard;
          // 按图集亮度区分字面与墨边，破甲顿点仅提亮墨边。
          float face = smoothstep(0.05, 0.85, tex.g);
          vec3 ink = vec3(0.012, 0.018, 0.016) + vOutlinePulse * vec3(0.06, 0.085, 0.075);
          vec3 tinted = mix(ink, vColorAlpha.rgb, face);
          gl_FragColor = vec4(tinted, alpha);
        }
      `,
    });
    this.material.customProgramCacheKey = () => 'ashwood-floating-numbers-v2';

    this.mesh = new THREE.InstancedMesh(this.geometry, this.material, maxGlyphs);
    this.mesh.name = 'vfxFloatingNumbers';
    this.mesh.frustumCulled = false;
    this.mesh.renderOrder = 20;
    this.mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    this.mesh.count = 0;

    this.scene?.add?.(this.mesh);
    this._numbers = [];
    this._glyphLookup = new Map(GLYPHS.map((ch, idx) => [ch, idx]));
  }

  /**
   * 生成一次 3D 飘字（支持伤害、暴击、治疗、受击、破甲、共鸣词条）。
   * 坐标沿用游戏世界 (x, y, z=高度)。
   */
  spawn({
    x = 0,
    y = 0,
    z = 1.2,
    amount = 0,
    text = null,
    element = 'fire',
    isCrit = false,
    isHurt = false,
    isHeal = false,
    tag = null,
    crit = false,
    resonance = false,
    shatter = false,
  }) {
    const resolvedCrit = Boolean(isCrit || crit);
    const resolvedTag = tag ?? (shatter ? 'BREAK' : resonance ? 'RESONANCE' : resolvedCrit ? 'CRIT' : null);
    const resolvedStyle = shatter || resolvedTag === 'BREAK' ? 'shatter'
      : resonance || resolvedTag === 'RESONANCE' ? 'resonance'
      : resolvedCrit ? 'crit' : isHurt ? 'hurt' : isHeal ? 'heal' : 'normal';
    const rawStr = text != null ? String(text) : String(Math.max(1, Math.round(amount)));
    const display = (isHeal ? '+' : '') + rawStr + (resolvedCrit ? '!' : '');
    const tokens = [];

    if (resolvedTag && TAGS[resolvedTag]) {
      tokens.push({ slot: TAGS[resolvedTag].slot, cols: TAGS[resolvedTag].cols, width: 0.88 });
    }
    for (const ch of display) {
      const slot = this._glyphLookup.get(ch);
      if (slot !== undefined) {
        tokens.push({ slot, cols: 1, width: ch === '!' || ch === '.' ? 0.3 : 0.42 });
      }
    }
    if (!tokens.length) return;

    // 根据类型决定高对比色相（S1 浅地面下避免过于刺眼泛白，暴击保留适度 HDR 金亮）
    let vz = 2.5, duration = 0.72, baseScale = 0.56;
    if (resolvedStyle === 'shatter') {
      this._color.setHex(0xffe57f).lerp(this._mixColor.setHex(0x8ef2ff), 0.25).multiplyScalar(1.55);
      vz = 3.2;
      duration = 0.96;
      baseScale = 0.76;
    } else if (resolvedStyle === 'crit') {
      this._color.setHex(0xffd23f).multiplyScalar(1.65);
      vz = 3.65;
      duration = 0.92;
      baseScale = 0.80;
    } else if (resolvedStyle === 'hurt') {
      this._color.setHex(0xff3d5a).multiplyScalar(1.35);
      baseScale = 0.64;
    } else if (resolvedStyle === 'heal') {
      this._color.setHex(0x4be37a).multiplyScalar(1.2);
    } else {
      const prof = resolveElementProfile(element);
      const isResonance = resolvedStyle === 'resonance';
      this._color.setHex(prof.baseHex).lerp(this._mixColor.setHex(prof.coreHex), isResonance ? 0.6 : 0.35)
        .multiplyScalar(isResonance ? 1.65 : 1.3);
      if (isResonance) {
        duration = 0.98;
        baseScale = 0.82;
      }
    }

    const jitterAngle = isHurt ? 0.9 : isHeal ? -0.9 : (Math.random() - 0.5) * 1.3;
    const speed = resolvedCrit ? 1.4 : 1.05;
    this._numbers.push({
      x: x + (isHurt ? 0.42 : isHeal ? -0.42 : (Math.random() - 0.5) * 0.3),
      y: y + (Math.random() - 0.5) * 0.22,
      z: z + 0.35,
      vx: Math.sin(jitterAngle) * speed,
      vy: (Math.random() - 0.5) * 0.3,
      vz,
      age: 0,
      duration,
      baseScale,
      style: resolvedStyle,
      r: this._color.r,
      g: this._color.g,
      b: this._color.b,
      tokens,
    });

    if (this._numbers.length > 48) {
      this._numbers.shift();
    }
  }

  /** 每帧以客户端 dt 推演弹出曲线、排布字符并在摄像机朝向下合批上传实例数据 */
  update(dt, camera = null) {
    if (dt <= 0) return;
    let instanceCount = 0;

    const camRight = new this.THREE.Vector3(1, 0, 0);
    const camUp = new this.THREE.Vector3(0, 1, 0);
    const camQuat = new this.THREE.Quaternion();
    if (camera?.quaternion) {
      camQuat.copy(camera.quaternion);
      camRight.applyQuaternion(camQuat);
      camUp.applyQuaternion(camQuat);
    }

    const dummy = this._dummy;

    for (let n = this._numbers.length - 1; n >= 0; n--) {
      const num = this._numbers[n];
      num.age += dt;
      if (num.age >= num.duration) {
        this._numbers.splice(n, 1);
        continue;
      }

      const t = num.age / num.duration;
      let travelDt = dt, outlinePulse = 0;
      if (num.style === 'shatter') {
        // 跨过顿点边界的一帧仅缩短落入窗口的位移，飘字寿命照常推进。
        const overlap = Math.min(num.age, 0.25 * num.duration) - Math.max(num.age - dt, 0.15 * num.duration);
        travelDt -= 0.75 * Math.max(0, overlap);
        if (t > 0.15 && t < 0.25) outlinePulse = Math.sin((t - 0.15) * Math.PI / 0.1);
      }
      num.x += num.vx * travelDt;
      num.y += num.vy * travelDt;
      num.z += num.vz * travelDt;
      num.vz -= 5.8 * travelDt;
      num.vx *= Math.exp(-3.5 * travelDt);

      // 0..15% 弹性放大超调，15%..70% 稳定，70%..100% 微缩淡出
      let pop = t < 0.15
        ? 0.55 + Math.sin((t / 0.15) * Math.PI * 0.65) * 0.85
        : t > 0.72
          ? 1.0 - (t - 0.72) / 0.28 * 0.22
          : 1.0;
      if (num.style === 'crit' && t < 0.72) {
        pop = t < 0.14 ? 1 + 0.58 * Math.sin(t / 0.14 * Math.PI) : 1;
      } else if (num.style === 'resonance') {
        pop *= 1 + Math.sin(t * Math.PI * 3) * 0.14 * (1 - t);
      }
      const scale = num.baseScale * pop;
      const alpha = t < 0.65 ? 1.0 : Math.max(0, 1.0 - (t - 0.65) / 0.35);

      let totalWidth = 0;
      for (const tok of num.tokens) totalWidth += tok.width;
      let cursorX = -totalWidth * 0.5;

      for (const tok of num.tokens) {
        if (instanceCount >= this.maxGlyphs) break;
        const centerOffset = (cursorX + tok.width * 0.5) * scale;
        cursorX += tok.width;

        dummy.position.set(
          num.x + camRight.x * centerOffset,
          num.z + camRight.y * centerOffset,
          num.y + camRight.z * centerOffset,
        );
        dummy.quaternion.copy(camQuat);
        const aspect = tok.cols;
        dummy.scale.set(scale * aspect * 0.82, scale * 0.82, 1);
        dummy.updateMatrix();
        this.mesh.setMatrixAt(instanceCount, dummy.matrix);

        const col = tok.slot % ATLAS_COLS;
        const row = Math.floor(tok.slot / ATLAS_COLS);
        const u0 = col / ATLAS_COLS;
        const uScale = tok.cols / ATLAS_COLS;
        // Canvas row=0 对应 WebGL flipY 后纹理顶部 V = 1 - (row+1)/ATLAS_ROWS
        const v0 = 1.0 - (row + 1) / ATLAS_ROWS;
        const vScale = 1.0 / ATLAS_ROWS;

        const base4 = instanceCount * 4;
        this._uvRects[base4] = u0;
        this._uvRects[base4 + 1] = v0;
        this._uvRects[base4 + 2] = uScale;
        this._uvRects[base4 + 3] = vScale;

        this._colorAlphas[base4] = num.r;
        this._colorAlphas[base4 + 1] = num.g;
        this._colorAlphas[base4 + 2] = num.b;
        this._colorAlphas[base4 + 3] = alpha;
        this._outlineAttr.setX(instanceCount, outlinePulse);

        instanceCount++;
      }
    }

    this.mesh.count = instanceCount;
    if (instanceCount > 0) {
      this.mesh.instanceMatrix.needsUpdate = true;
      this._uvAttr.needsUpdate = true;
      this._colAttr.needsUpdate = true;
      this._outlineAttr.needsUpdate = true;
    }
  }

  get activeNumberCount() {
    return this._numbers.length;
  }

  get activeGlyphCount() {
    return this.mesh.count;
  }

  dispose() {
    this.scene?.remove?.(this.mesh);
    this.mesh.count=0;
    this.mesh.dispose?.();
    this.geometry.dispose();
    this.material.dispose();
    this._atlas?.dispose?.();
    this._numbers.length = 0;
  }
}
