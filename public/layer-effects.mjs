import { combatScope } from './snapshot.mjs';
import { createUpgradedEffectsView } from './vfx/vfx-manager.mjs';
import { createContactShadow, animateWoodlandEquipment, linkGhostPose } from './woodland-actors.mjs';
import { createSkyController } from './sky-cycle.mjs';
import { scheduleWeaponMount } from './model-loader.mjs';

const weaponSlots={balanced:'sword-blade',greatsword:'sword-greatsword',rapier:'sword-rapier'};

const TELEGRAPH_STYLES = Object.freeze({
  enemy: Object.freeze({
    baseHex: 0xff4b1f,
    coreHex: 0xffb347,
    secondaryHex: 0xd9261c,
    ringHex: 0xff6229,
    ringOpacity: 0.96,
    fillOpacity: 0.2,
    fallbackFillOpacity: 0.32,
    chargeOpacity: 0.92,
    darkEdgeHex: 0x1a0906,
    darkEdgeOpacity: 0.88,
  }),
  player: Object.freeze({
    baseHex: 0x14b8a6,
    coreHex: 0x99f6e4,
    secondaryHex: 0x06b6d4,
    ringHex: 0x2dd4bf,
    ringOpacity: 0.94,
    fillOpacity: 0.16,
    fallbackFillOpacity: 0.26,
    chargeOpacity: 0.88,
  }),
});

const clamp01 = v => (v < 0 ? 0 : v > 1 ? 1 : v);

function telegraphTeamOf(effect) {
  if (
    effect?.team === 'hero' ||
    effect?.team === 'player' ||
    effect?.team === 'ally' ||
    effect?.isPlayer === true ||
    effect?.fromPlayer === true ||
    effect?.owner === 'player' ||
    effect?.caster === 'player'
  ) return 'player';
  return 'enemy';
}

function createTelegraphCanvasTexture(THREE, kind) {
  if (typeof document === 'undefined' || typeof document.createElement !== 'function' || !THREE?.CanvasTexture) return null;
  const size = 256;
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext?.('2d');
  if (!ctx) return null;
  const c = size / 2;
  const rMax = size * 0.49;

  if (kind === 'fill') {
    const grad = ctx.createRadialGradient(c, c, rMax * 0.05, c, c, rMax * 0.98);
    grad.addColorStop(0, 'rgba(255,255,255,0.68)');
    grad.addColorStop(0.58, 'rgba(255,255,255,0.46)');
    grad.addColorStop(0.86, 'rgba(255,255,255,0.28)');
    grad.addColorStop(0.95, 'rgba(255,255,255,0.08)');
    grad.addColorStop(1, 'rgba(255,255,255,0)');
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, size, size);
  } else if (kind === 'darkEdge') {
    const grad = ctx.createRadialGradient(c, c, rMax * 0.80, c, c, rMax);
    grad.addColorStop(0, 'rgba(255,255,255,0)');
    grad.addColorStop(0.45, 'rgba(255,255,255,0.88)');
    grad.addColorStop(0.75, 'rgba(255,255,255,0.92)');
    grad.addColorStop(1, 'rgba(255,255,255,0)');
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, size, size);
  } else if (kind === 'outer') {
    const glow = ctx.createRadialGradient(c, c, rMax * 0.80, c, c, rMax);
    glow.addColorStop(0, 'rgba(255,255,255,0)');
    glow.addColorStop(0.52, 'rgba(255,255,255,0.26)');
    glow.addColorStop(0.76, 'rgba(255,255,255,0.96)');
    glow.addColorStop(0.88, 'rgba(255,255,255,0.52)');
    glow.addColorStop(1, 'rgba(255,255,255,0)');
    ctx.fillStyle = glow;
    ctx.fillRect(0, 0, size, size);
    for (let i = 0; i < 8; i++) {
      const a0 = i * (Math.PI / 4) + 0.08;
      ctx.strokeStyle = 'rgba(255,255,255,0.95)';
      ctx.lineWidth = 4.2;
      ctx.lineCap = 'round';
      ctx.beginPath();
      ctx.arc(c, c, rMax * 0.915, a0, a0 + 0.56);
      ctx.stroke();
    }
    for (let i = 0; i < 4; i++) {
      const a = i * (Math.PI * 0.5);
      const px = c + Math.cos(a) * rMax * 0.915;
      const py = c + Math.sin(a) * rMax * 0.915;
      ctx.save();
      ctx.translate(px, py);
      ctx.rotate(a + Math.PI * 0.25);
      ctx.fillStyle = 'rgba(255,255,255,1)';
      ctx.fillRect(-4.2, -4.2, 8.4, 8.4);
      ctx.restore();
    }
  } else {
    // Expanding inner charge-progress ring with feathered trail and crisp glowing crest.
    const grad = ctx.createRadialGradient(c, c, rMax * 0.60, c, c, rMax);
    grad.addColorStop(0, 'rgba(255,255,255,0)');
    grad.addColorStop(0.56, 'rgba(255,255,255,0.22)');
    grad.addColorStop(0.80, 'rgba(255,255,255,0.98)');
    grad.addColorStop(0.90, 'rgba(255,255,255,0.45)');
    grad.addColorStop(1, 'rgba(255,255,255,0)');
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, size, size);
    ctx.strokeStyle = 'rgba(255,255,255,0.96)';
    ctx.lineWidth = 4.0;
    ctx.beginPath();
    ctx.arc(c, c, rMax * 0.92, 0, Math.PI * 2);
    ctx.stroke();
  }

  const tex = new THREE.CanvasTexture(canvas);
  tex.needsUpdate = true;
  return tex;
}

const telegraphTexCache = new Map();

function getTelegraphTextures(THREE) {
  if (!THREE?.CanvasTexture) return null;
  let entry = telegraphTexCache.get(THREE);
  if (!entry) {
    const fill = createTelegraphCanvasTexture(THREE, 'fill');
    const darkEdge = createTelegraphCanvasTexture(THREE, 'darkEdge');
    const outer = createTelegraphCanvasTexture(THREE, 'outer');
    const charge = createTelegraphCanvasTexture(THREE, 'charge');
    if (!fill || !outer || !charge) return null;
    entry = { fill, darkEdge, outer, charge };
    telegraphTexCache.set(THREE, entry);
  }
  return entry;
}

export function resolveTelegraphProgress(mesh, effect, simTime) {
  const start = effect?.startedAt ?? mesh?.userData?.telegraphStart ?? simTime ?? 0;
  if (mesh?.userData && mesh.userData.telegraphStart == null) mesh.userData.telegraphStart = start;
  const span = Math.max(0.1, (effect?.until ?? start + 1) - start);
  const raw = Number.isFinite(simTime)
    ? (simTime - start) / span
    : (mesh?.material?.uniforms?.uProgress?.value ?? 0);
  return clamp01(raw);
}

export function updateTelegraphProgress(mesh, progress, seconds = 0) {
  if (!mesh || !Array.isArray(mesh.children)) return;
  const p = clamp01(progress);
  const rawParentOpacity = mesh.material?.uniforms?.uOpacity?.value ?? mesh.material?.opacity ?? 1;
  const parentOpacity = clamp01(Number.isFinite(rawParentOpacity) ? rawParentOpacity : 1);
  const urgent = p >= 0.82 ? 0.5 + 0.5 * Math.sin(seconds * 28) : 0;
  for (const child of mesh.children) {
    if (!child?.userData?.isTelegraphRing) continue;
    const baseOp = child.userData.baseOpacity ?? 1;
    if (child.userData.isTelegraphChargeRing) {
      const s = 0.08 + 0.88 * p;
      child.scale.set(s, s, 1);
      if (child.material) child.material.opacity = clamp01(baseOp * (0.48 + 0.52 * p + urgent * 0.14) * parentOpacity);
    } else if (child.name === 'telegraphOutline') {
      child.rotation.z = seconds * 0.48;
      if (child.material) child.material.opacity = clamp01(baseOp * (0.9 + urgent * 0.1) * parentOpacity);
    } else if (child.material) {
      child.material.opacity = clamp01(baseOp * parentOpacity);
    }
  }
}

export function createEffectsView({ THREE, ELEMENT_COLORS, trace, eye, supportNear }) {
  const effects = createUpgradedEffectsView({ THREE, ELEMENT_COLORS, trace, eye, supportNear });
  let telegraphGeos = null;
  function getTelegraphGeos() {
    if (telegraphGeos || !THREE?.RingGeometry) return telegraphGeos;
    const makeRing = (inner, outer) => {
      const geo = new THREE.RingGeometry(inner, outer, 40);
      geo.rotateX(-Math.PI / 2);
      return geo;
    };
    const disc = THREE?.PlaneGeometry ? new THREE.PlaneGeometry(2, 2) : null;
    if (disc) disc.rotateX(-Math.PI / 2);
    const fillFallback = THREE?.CircleGeometry ? new THREE.CircleGeometry(0.95, 40) : null;
    if (fillFallback) fillFallback.rotateX(-Math.PI / 2);
    telegraphGeos = {
      disc,
      fillFallback,
      enemyInner: makeRing(0.895, 0.965),
      enemyEdge: makeRing(0.955, 1.06),
      playerInner: makeRing(0.915, 1.0),
      chargeFallback: makeRing(0.88, 0.98),
    };
    return telegraphGeos;
  }
  function styleTelegraphMesh(mesh, team, clipPlane) {
    if (!mesh || mesh.userData?.telegraphTeam === team) return;
    const style = TELEGRAPH_STYLES[team] || TELEGRAPH_STYLES.enemy;
    mesh.userData.telegraphTeam = team;
    const uniforms = mesh.material?.uniforms;
    uniforms?.uBaseColor?.value?.setHex?.(style.baseHex);
    uniforms?.uCoreColor?.value?.setHex?.(style.coreHex);
    uniforms?.uSecondaryColor?.value?.setHex?.(style.secondaryHex);
    if (Array.isArray(mesh.children)) {
      for (let i = mesh.children.length - 1; i >= 0; i--) {
        const child = mesh.children[i];
        if (!child?.userData?.isTelegraphRing) continue;
        mesh.remove(child);
        child.material?.dispose?.();
      }
    }
    const geos = getTelegraphGeos();
    if (!geos || !THREE?.Mesh || !THREE?.MeshBasicMaterial || typeof mesh.add !== 'function') return;
    const textures = getTelegraphTextures(THREE);
    const clips = Array.isArray(mesh.material?.clippingPlanes) && mesh.material.clippingPlanes.length
      ? mesh.material.clippingPlanes
      : (clipPlane ? [clipPlane] : []);
    const attachLayer = (name, geo, color, opacity, y, { map = null, order = 4, scale = 1, isCharge = false } = {}) => {
      if (!geo) return null;
      const mat = new THREE.MeshBasicMaterial({
        ...(map ? { map } : {}),
        color,
        transparent: true,
        opacity,
        depthWrite: false,
        side: THREE.DoubleSide,
        ...(clips.length ? { clippingPlanes: clips } : {}),
      });
      const layer = new THREE.Mesh(geo, mat);
      layer.name = name;
      layer.position.y = y;
      layer.renderOrder = order;
      if (scale !== 1) layer.scale.set(scale, scale, 1);
      layer.userData.ownGeometry = true;
      layer.userData.sharedGeometry = true;
      layer.userData.isTelegraphRing = true;
      layer.userData.baseOpacity = opacity;
      if (isCharge) layer.userData.isTelegraphChargeRing = true;
      mesh.add(layer);
      return layer;
    };
    const fillOpacity = mesh.material?.isShaderMaterial ? style.fillOpacity : style.fallbackFillOpacity;
    attachLayer('telegraphFill', textures ? geos.disc : geos.fillFallback, style.baseHex, fillOpacity, -0.002, {
      map: textures?.fill ?? null,
      order: 3,
    });
    if (team === 'enemy') {
      attachLayer('telegraphDarkEdge', textures ? geos.disc : geos.enemyEdge, style.darkEdgeHex, style.darkEdgeOpacity, -0.004, {
        map: textures?.darkEdge ?? null,
        order: 3,
        scale: textures ? 1.07 : 1,
      });
      attachLayer('telegraphOutline', textures ? geos.disc : geos.enemyInner, style.ringHex, style.ringOpacity, 0.004, {
        map: textures?.outer ?? null,
        order: 4,
      });
    } else {
      attachLayer('telegraphOutline', textures ? geos.disc : geos.playerInner, style.ringHex, style.ringOpacity, 0.004, {
        map: textures?.outer ?? null,
        order: 4,
      });
    }
    attachLayer('telegraphChargeRing', textures ? geos.disc : geos.chargeFallback, style.coreHex, style.chargeOpacity, 0.006, {
      map: textures?.charge ?? null,
      order: 5,
      isCharge: true,
    });
    updateTelegraphProgress(mesh, mesh.material?.uniforms?.uProgress?.value ?? 0, 0);
  }
  return {
    ...effects,
    combatScope,
    styleTelegraphMesh,
    updateTelegraphProgress,
    initSkyController() { this.skyController??=createSkyController(); },
    setSkyPhase(mode) { this.initSkyController();this.skyController.setPhase(mode); },
    getSkyState() { this.initSkyController();return this.skyController.resolve(this.state?.time); },
    applySkyPhase(seconds,dt) { this.skyController?.apply(this,seconds,dt); },
    async syncWeaponModel(hero,weapon) {
      this.weaponModelHero=hero;
      hero.userData.syncSwordVisibility?.();
      const slot=weaponSlots[weapon],sword=hero.getObjectByName('heroSword');
      if(!slot||!sword||typeof window==='undefined')return;
      const holder=sword.getObjectByName('glbHolder');
      if(!holder||holder.children.length)return;
      const request=Symbol(slot);holder.userData.request=request;
      const isStale=()=>holder.userData.request!==request||hero.userData.weapon!==weapon||hero.userData.modelDisposed;
      await scheduleWeaponMount(slot, {
        owner: hero,
        isStale,
        onMount(prototype) {
          if (holder.children.length) return;
          const {gltf,bounds,config}=prototype;
          const blade=sword.getObjectByName('剑刃');
          const height=bounds.max.y-bounds.min.y;
          if(height<=0)return;
          const instance=gltf.scene.clone(true);
          const factor=(blade.scale.y+.29)/height*(config.scale??1);
          instance.scale.multiplyScalar(factor);
          instance.rotation.y+=config.yaw??0;
          if(config.flipY){
            instance.rotation.z+=Math.PI;
            instance.position.y+=-.13+bounds.max.y*factor;
          }else{
            instance.position.y+=-.13-bounds.min.y*factor;
          }
          holder.add(instance);
          for(const name of ['剑刃','护手','剑柄'])sword.getObjectByName(name).visible=false;
        },
      });
    },
    triggerLocalSlash(spec) {
      this.initLayerResources?.();
      return effects.triggerLocalSlash.call(this, spec);
    },
    triggerLocalCast(spec) {
      this.initLayerResources?.();
      return effects.triggerLocalCast.call(this, spec);
    },
    triggerLocalDash(spec) {
      this.initLayerResources?.();
      return effects.triggerLocalDash.call(this, spec);
    },
    triggerLocalHit(spec) {
      this.initLayerResources?.();
      return effects.triggerLocalHit.call(this, spec);
    },
    triggerLocalInteract(spec) {
      this.initLayerResources?.();
      return effects.triggerLocalInteract.call(this, spec);
    },
    createWoodlandContact() { return createContactShadow(); },
    updateSpellEffects(state) {
      // The initial balanced weapon is already recorded before the first snapshot.
      if(this.hero && this.weaponModelHero!==this.hero)this.syncWeaponModel(this.hero,this.hero.userData.weapon);
      const out = effects.updateSpellEffects.call(this,state);
      const lists = [state?.combat?.effects, state?.effects];
      for (const list of lists) {
        if (!Array.isArray(list)) continue;
        for (const effect of list) {
          if (effect?.kind !== 'telegraph' || effect.id == null) continue;
          const mesh = this.spellMeshes?.get?.(effect.id);
          if (!mesh) continue;
          styleTelegraphMesh(mesh, telegraphTeamOf(effect), this.clip);
          updateTelegraphProgress(mesh, resolveTelegraphProgress(mesh, effect, state?.time), state?.time ?? 0);
        }
      }
      return out;
    },
    animateSpellEffects(seconds, dt) {
      const out = effects.animateSpellEffects.call(this, seconds, dt);
      if (this.spellMeshes?.values) {
        for (const mesh of this.spellMeshes.values()) {
          if (!mesh?.userData?.telegraphTeam) continue;
          updateTelegraphProgress(mesh, mesh.material?.uniforms?.uProgress?.value ?? 0, seconds ?? 0);
        }
      }
      return out;
    },
    animateWoodlandEquipment(body,moving,seconds,dt,phase,readiness) {
      if(this.hero && body===this.hero.userData.bodyRoot){
        const slashing=Boolean(this.heroSlashAnim && this.heroSlashAnim.progress<1);
        if(slashing!==this.hero.userData.slashing)this.hero.userData.syncSwordVisibility?.({slashing});
      }
      animateWoodlandEquipment(body,moving,seconds,dt,phase,readiness);
    },
    linkWoodlandGhostPose: linkGhostPose,
    warmupVfxShaders(options) {
      if (this.disposed) return false;
      const mode = options?.mode ?? (this.postPipeline && this.postPipeline.quality !== 'low' ? 'hdr' : 'direct');
      if (this._vfxWarmedModes?.has(mode)) return true;
      const warming = this._vfxWarmingModes ??= new Map();
      if (warming.has(mode)) return warming.get(mode);
      const prevTarget = this.renderer?.getRenderTarget?.() ?? null;
      let postTarget = mode === 'hdr' ? (this.postPipeline?.composer?.renderTarget1 ?? null) : null;
      let probeTarget = null;
      if (mode === 'hdr' && !postTarget && this.renderer && THREE?.WebGLRenderTarget) {
        probeTarget = new THREE.WebGLRenderTarget(1, 1, {
          type: THREE.HalfFloatType,
          depthBuffer: true,
        });
        postTarget = probeTarget;
      }
      // compileAsync 在返回 Promise 前捕获渲染目标，随后即可还原现场。
      let compile;
      try {
        this.renderer?.setRenderTarget?.(postTarget ?? null);
        compile = effects.warmupVfxShaders.call(this, { mode, heroScene: this.heroScene, clipPlane: this.clip });
      } catch (error) {
        probeTarget?.dispose?.();
        throw error;
      } finally {
        this.renderer?.setRenderTarget?.(prevTarget);
      }
      const pending = Promise.resolve(compile).then(ok => {
        if (warming.get(mode) !== pending || this.disposed || !ok) return false;
        (this._vfxWarmedModes ??= new Set()).add(mode);
        this._vfxShadersWarmed = true;
        return true;
      }).finally(() => {
        probeTarget?.dispose?.();
        if (warming.get(mode) === pending) warming.delete(mode);
      });
      warming.set(mode, pending);
      return pending;
    },
    clearSpellEffectsState() {
      // The pool expires dying trails; mark live projectiles before clearing a world.
      this.__vfxEngine?.trails.markMissing(new Set());
      return effects.clearSpellEffectsState.call(this);
    },
  };
}
