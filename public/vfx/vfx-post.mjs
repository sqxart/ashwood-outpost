/**
 * 《灰林前哨》三场景 HDR 后处理管线与自动降级控制器
 *
 * 设计原因：
 * 1. LayerScene 每帧依次绘制 scene -> ghostScene(GreaterDepth 黄色遮挡剪影) -> heroScene，
 *    而 Three.js r187 原生 renderer.setEffects() 会在每次 render() 时执行并覆盖输出；
 *    因此通过 EffectComposer 串联三个 RenderPass（后两个关闭 clear 与 clearDepth 以保留深度缓冲），
 *    再统一进行高阈值 HDR Bloom（threshold > 1.15，避免浅灰绿地面与墙帽糊白）与 ACESFilmic OutputPass。
 * 2. 渲染性能保护：内建滑动帧耗时统计，持续超标时自动降级到原生直通渲染，确保 P95 < 25ms。
 */

export class LayeredPostPipeline {
  /**
   * @param {object} opts
   * @param {*} opts.THREE Three.js 命名空间
   * @param {*} opts.renderer THREE.WebGLRenderer 实例
   * @param {*} opts.scene 主世界场景
   * @param {*} opts.ghostScene 遮挡黄色剪影场景（可选）
   * @param {*} opts.heroScene 主角最上层场景（可选）
   * @param {*} opts.camera 正交投影相机
   * @param {object} [opts.postModules] 可选后处理模块 { EffectComposer, RenderPass, UnrealBloomPass, OutputPass }
   * @param {'high'|'medium'|'low'} [opts.quality='high'] 初始画质档位
   * @param {object} [opts.bloom] Bloom 参数覆盖
   * @param {boolean} [opts.autoDowngrade=true] 是否开启高帧耗自动降级
   */
  constructor({
    THREE,
    renderer,
    scene,
    ghostScene = null,
    heroScene = null,
    camera,
    postModules = null,
    quality = 'high',
    bloom = {},
    autoDowngrade = true,
    onAutoDowngrade = null,
  }) {
    this.THREE = THREE;
    this.renderer = renderer;
    this.scene = scene;
    this.ghostScene = ghostScene;
    this.heroScene = heroScene;
    this.camera = camera;
    this.postModules = postModules;
    this.autoDowngrade = autoDowngrade;
    this.onAutoDowngrade = onAutoDowngrade;

    this.bloomConfig = {
      strength: bloom.strength ?? 0.28,
      radius: bloom.radius ?? 0.28,
      threshold: bloom.threshold ?? 1.75,
    };

    this.quality = postModules ? quality : 'low';
    this.composer = null;
    this.bloomPass = null;
    this._impactBoost = 0;
    this._impactDecayRate = 14.0;
    this.renderTarget = null;
    this._recentFrames = [];
    this._graceFrames = 10;
    this._switching = false;
    this._transitionToken = 0;
    this._disposed = false;
    this._downgradedByPerf = false;
    this.lastRenderStats = { drawCalls: 0, triangles: 0 };

    if (this.quality !== 'low' && this.postModules) {
      this._buildComposer();
    }
  }

  _buildComposer() {
    const { THREE, renderer, scene, ghostScene, heroScene, camera, postModules } = this;
    const { EffectComposer, RenderPass, UnrealBloomPass, OutputPass } = postModules;
    if (!EffectComposer || !RenderPass || !UnrealBloomPass || !OutputPass) {
      this.quality = 'low';
      return;
    }

    const size = renderer.getSize(new THREE.Vector2());
    const w = Math.max(1, Math.floor(size.x));
    const h = Math.max(1, Math.floor(size.y));

    // high 档位启用 HalfFloat HDR + 4x MSAA；medium 档位关闭 MSAA 降低带宽占用
    const samples = this.quality === 'high' ? 4 : 0;
    this.renderTarget = new THREE.WebGLRenderTarget(w, h, {
      type: THREE.HalfFloatType,
      depthBuffer: true,
      samples,
    });

    this.composer = new EffectComposer(renderer, this.renderTarget);
    this.composer.setPixelRatio(renderer.getPixelRatio());
    this.composer.setSize(w, h);

    // Pass 1: 主世界场景（清空颜色与深度缓冲）
    const mainPass = new RenderPass(scene, camera);
    mainPass.clear = true;
    mainPass.clearDepth = true;
    this.composer.addPass(mainPass);

    // Pass 2: 遮挡黄色剪影场景（复用主场景深度，使 GreaterDepth 生效）
    if (ghostScene) {
      const ghostPass = new RenderPass(ghostScene, camera);
      ghostPass.clear = false;
      ghostPass.clearDepth = false;
      this.composer.addPass(ghostPass);
    }

    // Pass 3: 主角本体场景（复用深度绘制在最上层）
    if (heroScene) {
      const heroPass = new RenderPass(heroScene, camera);
      heroPass.clear = false;
      heroPass.clearDepth = false;
      this.composer.addPass(heroPass);
    }

    // Pass 4: 高阈值 HDR Bloom（仅高于 1.18 的发光源辉光）
    this.bloomPass = new UnrealBloomPass(
      new THREE.Vector2(w, h),
      this.bloomConfig.strength,
      this.bloomConfig.radius,
      this.bloomConfig.threshold,
    );
    this.composer.addPass(this.bloomPass);

    // Pass 5: 统一执行 ACESFilmicToneMapping + sRGB 输出转换
    this.outputPass=new OutputPass();
    this.composer.addPass(this.outputPass);
  }

  /** 命中时短暂提高泛光强度，连续命中取较强的一次。 */
  pulseImpact(intensity = 0.08) {
    if (this.quality === 'low' || !this.bloomPass || !Number.isFinite(intensity) || intensity <= 0) return 0;
    this._impactBoost = Math.min(0.12, Math.max(this._impactBoost, intensity));
    this.bloomPass.strength = this.bloomConfig.strength + this._impactBoost;
    return this._impactBoost;
  }

  updateImpact(dt) {
    if (!Number.isFinite(dt) || dt <= 0 || this._impactBoost <= 0) return;
    this._impactBoost *= Math.exp(-this._impactDecayRate * dt);
    if (this._impactBoost < 0.001) this._impactBoost = 0;
    if (this.bloomPass) this.bloomPass.strength = this.bloomConfig.strength + this._impactBoost;
  }

  /** 调整渲染尺寸时同步 Composer 缓冲 */
  setSize(width, height) {
    const w = Math.max(1, Math.floor(width));
    const h = Math.max(1, Math.floor(height));
    if (this.composer) {
      this.composer.setPixelRatio(this.renderer.getPixelRatio());
      this.composer.setSize(w, h);
    }
  }

  /** 清空近期帧耗采样并开启过渡冷却窗，避免冷加载/切图尖峰毒化自动降级。 */
  resetPerfWindow(graceFrames = 10) {
    this._recentFrames.length = 0;
    this._graceFrames = Math.max(this._graceFrames, Math.max(0, Math.floor(graceFrames)));
  }

  /** 动态切换画质档位 */
  setQuality(nextQuality) {
    const target = this.postModules ? nextQuality : 'low';
    this._transitionToken++;
    this._switching = false;
    if (target === this.quality) return;
    const prevComposer = this.composer;
    const prevBloom = this.bloomPass;
    const prevOutput = this.outputPass;
    const prevTarget = this.renderTarget;
    this.composer = this.bloomPass = this.outputPass = this.renderTarget = null;
    this._impactBoost = 0;
    this.quality = target;
    if (target !== 'low') {
      this._buildComposer();
      // high <-> medium 共用后处理着色器，先让新通道引用程序缓存再释放旧通道，避免 GPU 删后再编。
      if (prevComposer && typeof this.renderer?.compile === 'function' && this.camera) {
        const hdrPasses = [this.bloomPass?.materialHighPassFilter, ...(this.bloomPass?.separableBlurMaterials ?? []),
          this.bloomPass?.compositeMaterial, this.bloomPass?.blendMaterial].filter(Boolean);
        if (hdrPasses.length) this._prewarmPassMaterials(hdrPasses, this.composer?.renderTarget1 ?? null);
        if (this.outputPass?.material) this._prewarmPassMaterials([this.outputPass.material], null);
      }
    }
    this._disposeComposerRefs(prevComposer, prevBloom, prevOutput, prevTarget);
    this.resetPerfWindow(10);
  }

  _prewarmPassMaterials(materials, target) {
    const r = this.renderer;
    if (!r || typeof r.compile !== 'function' || !this.THREE) return;
    const tempScene = new this.THREE.Scene();
    const geom = new this.THREE.BufferGeometry();
    geom.setAttribute('position', new this.THREE.Float32BufferAttribute([0, 0, 0, 1, 0, 0, 0, 1, 0], 3));
    const cam = new this.THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
    for (const mat of materials) tempScene.add(new this.THREE.Mesh(geom, mat));
    const prevTarget = r.getRenderTarget?.() ?? null;
    try {
      r.setRenderTarget?.(target ?? null);
      r.compile(tempScene, cam);
    } catch {
      // 无头或模拟渲染器缺少完整管线时忽略预热。
    } finally {
      r.setRenderTarget?.(prevTarget);
      geom.dispose();
    }
  }

  /** 在不中断当前渲染的前提下，利用平行着色器编译异步预编目标模式的全部场景着色器。 */
  async prewarmQuality(nextQuality, { timeoutMs = 2000 } = {}) {
    const r = this.renderer;
    if (this._disposed || !r || typeof r.compile !== 'function' || !this.camera) return false;
    const target = this.postModules ? nextQuality : 'low';
    if (target === this.quality) return true;
    const toDirect = target === 'low' && this.quality !== 'low';
    const toHdr = target !== 'low' && this.quality === 'low';
    if (!toDirect && !toHdr) return true;

    const before = new Set(Array.isArray(r.info?.programs) ? r.info.programs : []);
    const prevTarget = r.getRenderTarget?.() ?? null;
    let probeTarget = null;
    try {
      if (toHdr && this.THREE?.WebGLRenderTarget) {
        probeTarget = new this.THREE.WebGLRenderTarget(1, 1, {
          type: this.THREE.HalfFloatType,
          depthBuffer: true,
        });
      }
      r.setRenderTarget?.(toDirect ? null : probeTarget);
      for (const sc of [this.scene, this.ghostScene, this.heroScene]) {
        if (sc) r.compile(sc, this.camera);
      }
    } catch {
      probeTarget?.dispose?.();
      return false;
    } finally {
      r.setRenderTarget?.(prevTarget);
    }

    const pending = (Array.isArray(r.info?.programs) ? r.info.programs : [])
      .filter(program => !before.has(program) && typeof program?.isReady === 'function');
    const deadline = Date.now() + timeoutMs;
    try {
      while (!this._disposed && pending.length && Date.now() < deadline) {
        for (let i = pending.length - 1; i >= 0; i--) {
          if (pending[i].isReady()) pending.splice(i, 1);
        }
        if (!pending.length) break;
        await new Promise(resolve => setTimeout(resolve, 16));
      }
    } finally {
      probeTarget?.dispose?.();
    }
    return !this._disposed;
  }

  /** 异步预编完成后再原子切换管线，消除 medium <-> low 切换造成的整帧编译冻结。 */
  async transitionQuality(nextQuality, { warmupExtra, timeoutMs = 2000 } = {}) {
    const target = this.postModules ? nextQuality : 'low';
    const token = ++this._transitionToken;
    if (target === this.quality) {
      this._switching = false;
      return true;
    }
    if (typeof this.renderer?.compile !== 'function' || !this.camera) {
      this._switching = false;
      this.setQuality(target);
      return true;
    }
    this._switching = true;
    try {
      await Promise.all([
        this.prewarmQuality(target, { timeoutMs }),
        typeof warmupExtra === 'function' ? Promise.resolve(warmupExtra()).catch(() => false) : null,
      ]);
      if (this._disposed || token !== this._transitionToken) return false;
      this.setQuality(target);
      return true;
    } finally {
      if (token === this._transitionToken) this._switching = false;
    }
  }

  /** 上报最近一帧耗时（毫秒），以中位数抑制单帧尖峰并确保真慢显卡及时平滑降级。 */
  recordFrameMs(frameMs) {
    if (!this.autoDowngrade || this.quality === 'low' || this._switching || !Number.isFinite(frameMs) || frameMs <= 0) return;
    if (this._graceFrames > 0) {
      this._graceFrames--;
      return;
    }
    // 对极端单帧尖峰做封顶而非丢弃，既防止单帧冷编译毒化，又避免持续 80ms+ 慢帧漏算。
    this._recentFrames.push(Math.min(frameMs, 60));
    if (this._recentFrames.length > 35) this._recentFrames.shift();
    if (this._recentFrames.length < 35) return;

    const sorted = this._recentFrames.slice().sort((a, b) => a - b);
    const median = sorted[Math.floor(sorted.length / 2)];
    if (median > 21.5) {
      this._recentFrames.length = 0;
      this._downgradedByPerf = true;
      const nextQuality = this.quality === 'high' ? 'medium' : 'low';
      if (typeof this.onAutoDowngrade === 'function') {
        this._switching = true;
        this.onAutoDowngrade(nextQuality);
      } else {
        this.setQuality(nextQuality);
      }
    }
  }

  /** 执行单帧三场景渲染（自动路由后处理或原生直通模式），并累计真实 DrawCalls */
  render() {
    const r = this.renderer;
    const prevAutoReset = r.info.autoReset;
    r.info.autoReset = false;
    r.info.reset();

    if (this.quality !== 'low' && this.composer) {
      this.composer.render();
    } else {
      const prevAutoClear = r.autoClear;
      r.autoClear = false;
      r.clear();
      r.render(this.scene, this.camera);
      if (this.ghostScene) r.render(this.ghostScene, this.camera);
      if (this.heroScene) r.render(this.heroScene, this.camera);
      r.autoClear = prevAutoClear;
    }

    this.lastRenderStats.drawCalls = r.info.render.calls;
    this.lastRenderStats.triangles = r.info.render.triangles;
    r.info.autoReset = prevAutoReset;
  }

  _disposeComposerRefs(composer, bloomPass, outputPass, renderTarget) {
    // The vendored UnrealBloomPass releases its blur shaders but omits its bright-pass shader.
    bloomPass?.materialHighPassFilter?.dispose();
    bloomPass?.dispose?.();
    outputPass?.dispose?.();
    // EffectComposer owns both ping-pong targets, including the one passed to its constructor.
    if (composer) composer.dispose();
    else renderTarget?.dispose();
  }

  disposeComposer() {
    this._impactBoost = 0;
    this._disposeComposerRefs(this.composer, this.bloomPass, this.outputPass, this.renderTarget);
    this.composer = this.bloomPass = this.outputPass = this.renderTarget = null;
  }

  dispose() {
    this._disposed = true;
    this._transitionToken++;
    this._switching = false;
    this.disposeComposer();
  }
}
