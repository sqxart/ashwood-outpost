import { createShieldShaderMaterial } from './vfx-shaders.mjs';
import { resolveElementProfile } from './vfx-palette.mjs';

const flashExclusions = new Set(['actorContact', 'footRing', '生命条', 'vfxShieldDome',
  'vfxFreezeCrystal', 'swordEnchantGlow', 'swordEnchantEdge', 'weaponTrailRibbon']);

function removeShell(shell) {
  if (!shell) return;
  shell.visible = false;
  for (const material of [shell.userData.ghostMaterials ?? []].flat()) material.dispose();
  shell.removeFromParent();
}

/** 为实例独占的标准材质预先挂载受击边缘高光，避免战斗首次命中才触发 PBR Shader 重编。 */
export function ensureHitFresnelMaterial(mat, THREE) {
  if (mat?.userData?.instanceOwned !== true || !THREE) return;
  if (mat.userData._hitFresnelUniform) return mat.userData._hitFresnelUniform;
  const uniform = { value: 0 };
  // Material.clone copies enumerable userData but drops shader hooks.
  Object.defineProperty(mat.userData, '_hitFresnelUniform', { value: uniform });
  const compile = mat.onBeforeCompile;
  const defaults = THREE.Material?.prototype || {};
  const suffix = 'ashwood-hit-fresnel-v1';
  const priorKey = mat.customProgramCacheKey;
  const compileKey = compile === defaults.onBeforeCompile ? suffix : compile.toString() + ':' + suffix;
  mat.customProgramCacheKey = priorKey === defaults.customProgramCacheKey
    ? () => compileKey : () => priorKey.call(mat) + ':' + suffix;
  mat.onBeforeCompile = function(shader, renderer) {
    compile.call(this, shader, renderer);
    shader.uniforms.uHitFlash = uniform;
    shader.fragmentShader = 'uniform float uHitFlash;\n' + shader.fragmentShader.replace(
      '#include <emissivemap_fragment>', `#include <emissivemap_fragment>
        #ifdef FLAT_SHADED
          vec3 hitNormal = normal;
        #else
          vec3 hitNormal = normalize(vNormal);
        #endif
        float hitEdge = pow(1.0 - clamp(abs(dot(hitNormal, normalize(vViewPosition))), 0.0, 1.0), 2.4);
        totalEmissiveRadiance += hitEdge * uHitFlash * vec3(1.0, 0.91, 0.76) * 0.42;`);
  };
  mat.needsUpdate = true;
  return uniform;
}

/** 实例材质原地提亮，共享材质临时替换。 */
export class EntityVfxController {
  constructor({ THREE, clippingPlanes = null, reducedMotion = false } = {}) {
    this.THREE = THREE;
    this.clippingPlanes = clippingPlanes || [];
    this._entries = new Map(); // id -> { lastHitAt, flashUntil, squashTimer, dirX, dirZ, baseScale, shieldMesh, freezeShell }
    this._removedShields = new Map();
    this._warmWhite = new THREE.Color(0xffe8c4);

    // 共享 HDR 受击闪白材质：压低漫反射底色并采用暖白自发光，
    // 不挂建筑剖切面，避免 1F 玩家命中 2F 露台敌人时闪白被切空
    this.hitFlashMaterial = new THREE.MeshStandardMaterial({
      color: 0xb8b8b8,
      emissive: 0xffe4b5,
      emissiveIntensity: 0.48,
      roughness: 0.42,
      metalness: 0.05,
      flatShading: true,
    });

    // 共享冰冻半透结晶外壳材质
    this.freezeMaterial = new THREE.MeshStandardMaterial({
      color: 0x9de6ff,
      emissive: 0x3ba8e6,
      emissiveIntensity: 1.2,
      roughness: 0.15,
      metalness: 0.1,
      transparent: true,
      opacity: 0.42,
      depthWrite: false,
      flatShading: true,
    });
    this._freezeGeo = new THREE.OctahedronGeometry(0.78, 0);
    this._shieldGeo = new THREE.SphereGeometry(0.92, 18, 14);
    this._shieldMat = createShieldShaderMaterial(THREE, { baseColor: 0x7692ff, coreColor: 0xe4ecff, hdrBoost: 2.0 });

    // 镜头阻尼微震状态
    this._shakeStrength = 0;
    this._shakeOffset = new THREE.Vector3();
    this._hitStopRemaining = 0;
    this._hitStopScale = 0.14;
    this._hitStopCooldownUntil = 0;
    this._visualClockSec = 0;
    this.reducedMotion = Boolean(reducedMotion);
  }

  setReducedMotion(enabled) {
    this.reducedMotion = Boolean(enabled);
    if (this.reducedMotion) {
      this._hitStopRemaining = 0;
      this._shakeStrength = Math.min(0.06, this._shakeStrength);
    }
  }

  /** 合并同一轮命中的微顿，仅缩放客户端动画步长。 */
  triggerHitStop({ durationMs = 32, timeScale = 0.14, force = false } = {}) {
    if (this.reducedMotion || (!force && this._visualClockSec < this._hitStopCooldownUntil)) return false;
    const durationSec = Math.max(0.025, Math.min(0.042, (Number(durationMs) || 32) / 1000));
    this._hitStopRemaining = Math.max(this._hitStopRemaining, durationSec);
    this._hitStopScale = Math.max(0.05, Math.min(0.4, Number(timeScale) || 0.14));
    this._hitStopCooldownUntil = this._visualClockSec + 0.18;
    return true;
  }

  advanceVisualTime(dt) {
    if (!Number.isFinite(dt) || dt <= 0) return 0;
    this._visualClockSec += dt;
    if (this._hitStopRemaining <= 0) return dt;
    const frozenDt = Math.min(dt, this._hitStopRemaining);
    this._hitStopRemaining -= frozenDt;
    return frozenDt * this._hitStopScale + (dt - frozenDt);
  }

  get hitStopActive() {
    return this._hitStopRemaining > 0;
  }

  /** 向镜头微震队列注入一次冲击强度（单位：世界米） */
  addCameraShake(amount) {
    if (!Number.isFinite(amount) || amount <= 0) return;
    const cap = this.reducedMotion ? 0.06 : 0.24;
    this._shakeStrength = Math.min(cap, Math.max(this._shakeStrength, this.reducedMotion ? amount * 0.25 : amount));
  }

  triggerImpactShake({ kind = 'hit', crit = false, shatter = false, resonance = false } = {}) {
    const strength = resonance ? 0.115 : shatter ? 0.095 : crit ? 0.068 : 0.032;
    this.addCameraShake(strength);
  }

  /**
   * 同步实体快照状态（由 update() 或场景轮询调用）：
   * 监测 lastHitAt 跳变、护盾、冰冻、灼烧状态。
   */
  syncEntity(entity, group, worldTime, particles = null, effectsCtx = null) {
    if (!entity || !group) return;
    const id = entity.id || group.uuid;
    let rec = this._entries.get(id);
    if (!rec) {
      const recentHit = Number.isFinite(entity.lastHitAt) && entity.lastHitAt > 0 &&
        entity.lastHitAt <= worldTime && worldTime - entity.lastHitAt <= 0.25;
      // LayerScene replaces the group when wardShield crosses zero, within this snapshot.
      const previous = this._removedShields.get(id);
      this._removedShields.delete(id);
      rec = {
        group,
        lastHitAt: previous?.lastHitAt ?? (recentHit ? entity.lastHitAt - 0.001 : entity.lastHitAt ?? -1),
        lastHp: previous?.lastHp ?? entity.hp,
        lastShield: previous?.lastShield ?? entity.shield ?? 0,
        lastWardShield: previous?.lastWardShield ?? entity.wardShield ?? 0,
        flashUntil: -1,
        squashTime: -1,
        knockX: 0,
        knockZ: 0,
        baseScale: group.scale.clone(),
        flashing: false,
        shieldMesh: null,
        freezeMesh: null,
        lastBurnParticleAt: 0,
      };
      this._entries.set(id, rec);
    }

    // 在非受击形变期同步外部可能改写的基线缩放（例如精英 1.35 或图腾动态半径）
    if (rec.squashTime < 0) {
      rec.baseScale.copy(group.scale);
    }

    // 1. 检测到受击时间戳前进，立即触发 85ms 瞬白 + 弹簧挤压
    const newHit = Number.isFinite(entity.lastHitAt) && entity.lastHitAt > 0 && entity.lastHitAt > rec.lastHitAt;
    const lostHp = Number.isFinite(entity.hp) && entity.hp < rec.lastHp - 1e-6;
    if (Number.isFinite(entity.hp)) rec.lastHp = entity.hp;
    if (newHit || lostHp) {
      if (newHit) rec.lastHitAt = entity.lastHitAt;
      this.triggerHit(id, group, entity.hitDirX ?? 0, entity.hitDirY ?? 0);
      if (entity.lastHitCrit != null || entity.lastHitShatter != null || entity.lastHitResonance != null) {
        this.triggerImpactShake({ crit: entity.lastHitCrit, shatter: entity.lastHitShatter, resonance: entity.lastHitResonance });
      }
      if (particles) {
        particles.emitBurst({
          x: entity.x,
          y: entity.y,
          z: (entity.z ?? 0) + 0.75,
          element: entity.lastHitElement || 'fire',
          count: 8,
          speed: 3.6,
          upward: 2.2,
          life: 0.34,
        });
      }
    }

    const shield = entity.shield ?? 0, ward = entity.wardShield ?? 0;
    const shieldEnded = rec.lastShield > 0 && shield <= 0;
    const wardEnded = rec.lastWardShield > 0 && ward <= 0;
    rec.lastShield = shield;
    rec.lastWardShield = ward;
    const hasShield = shield > 0 || ward > 0;
    if (!hasShield && rec.shieldMesh) {
      removeShell(rec.shieldMesh);
      rec.shieldMesh = null;
    }
    if (shieldEnded || wardEnded) {
      for (const kind of ['shield', 'wardShield']) {
        const isWard = kind === 'wardShield';
        if (!(isWard ? wardEnded : shieldEnded)) continue;
        const until = isWard ? entity.wardShieldUntil : entity.shieldUntil;
        const expired = Number.isFinite(until) && until <= worldTime && !newHit && !lostHp;
        const { x, y, z = 0 } = entity;
        const element = isWard ? 'ice' : 'space';
        effectsCtx?.rings?.spawn({ x, y, z: z + 0.15, element, mode: 2, startRadius: 0.45,
          endRadius: expired ? 1.1 : 1.9, duration: 0.36, opacity: expired ? 0.35 : 0.95 });
        if (expired) continue;
        effectsCtx?.shards?.emitBreak({ x, y, z: z + 0.85, color: isWard ? 0x9ce7ff : 0x7692ff, count: 16 });
        particles?.emitBurst({ x, y, z: z + 0.85, element, count: 7, speed: 3.6, life: 0.34 });
        const hero = effectsCtx?.hero;
        if (id === 'hero' || (hero && Math.hypot(x - hero.x, y - hero.y) <= 4)) this.addCameraShake(0.08);
        // 护盾自然到期已在上方跳过，实际破盾才通知宿主播放反馈。
        effectsCtx?.onShieldBreak?.({ entity, id, kind });
      }
    }
    if (hasShield && !rec.shieldMesh) {
      const m = new this.THREE.Mesh(this._shieldGeo, this._shieldMat);
      m.name = 'vfxShieldDome';
      m.position.y = 0.85;
      group.add(m);
      rec.shieldMesh = m;
    }
    if (rec.shieldMesh) rec.shieldMesh.visible = hasShield;

    // 3. 冰冻晶体外壳（freezeUntil > worldTime）
    const frozen = Number.isFinite(entity.freezeUntil) && entity.freezeUntil > worldTime;
    if (frozen && !rec.freezeMesh) {
      const f = new this.THREE.Mesh(this._freezeGeo, this.freezeMaterial);
      f.name = 'vfxFreezeCrystal';
      f.position.y = 0.82;
      f.scale.set(0.95, 1.35, 0.95);
      group.add(f);
      rec.freezeMesh = f;
    }
    if (rec.freezeMesh) rec.freezeMesh.visible = frozen;

    // 4. 灼烧持续飘火星（burnUntil > worldTime）
    if (particles && Number.isFinite(entity.burnUntil) && entity.burnUntil > worldTime) {
      if (worldTime - rec.lastBurnParticleAt > 0.14) {
        rec.lastBurnParticleAt = worldTime;
        const prof = resolveElementProfile('fire');
        particles.emitBurst({
          x: entity.x,
          y: entity.y,
          z: (entity.z ?? 0) + 0.75,
          element: 'fire',
          count: 2,
          speed: 1.1,
          upward: 1.6,
          life: 0.45,
          size: prof.particleScale * 0.85,
        });
      }
    }
  }

  /** 手动或事件边沿直接触发受击闪白与弹性挤压 */
  triggerHit(id, group, dirX = 0, dirZ = 0) {
    let rec = this._entries.get(id);
    if (!rec && group) {
      rec = {
        group,
        lastHitAt: 0,
        flashUntil: -1,
        squashTime: -1,
        knockX: 0,
        knockZ: 0,
        baseScale: group.scale.clone(),
        flashing: false,
        shieldMesh: null,
        freezeMesh: null,
        lastBurnParticleAt: 0,
      };
      this._entries.set(id, rec);
    }
    if (!rec) return;
    rec.flashUntil = 0.088; // 88ms 受击瞬白
    rec.squashTime = 0.0;
    const len = Math.hypot(dirX, dirZ) || 1;
    rec.knockX = dirX / len;
    rec.knockZ = dirZ / len;
  }

  /** 每帧 60fps 更新闪烁恢复、弹簧挤压形变、护盾时间与相机微震 */
  update(dt, seconds, groupLookup) {
    this._shieldMat.uniforms.uTime.value = seconds;

    for (const [id, rec] of this._entries) {
      const group = groupLookup(id);
      if (!group) continue;

      // 闪白期切换材质
      const firstFrame = rec.flashUntil > 0 && !rec.flashing;
      if (rec.flashUntil > 0) rec.flashUntil -= dt;
      if (firstFrame) {
        this._applyFlash(group, true);
        rec.flashing = true;
      } else if (rec.flashing && rec.flashUntil <= 0) {
        this._applyFlash(group, false);
        rec.flashing = false;
      }

      // 受击弹簧挤压：前 40ms 压扁增宽，随后 110ms 阻尼回弹至 baseScale
      if (rec.squashTime >= 0) {
        rec.squashTime += dt;
        const dur = 0.15;
        if (rec.squashTime >= dur) {
          group.scale.copy(rec.baseScale);
          rec.squashTime = -1;
        } else {
          const p = rec.squashTime / dur;
          const wave = Math.sin(p * Math.PI) * (1.0 - p);
          group.scale.set(
            rec.baseScale.x * (1.0 + wave * 0.22),
            rec.baseScale.y * (1.0 - wave * 0.18),
            rec.baseScale.z * (1.0 + wave * 0.22),
          );
        }
      }
    }

    // 相机微震指数衰减
    if (this._shakeStrength > 0.002) {
      const angle = seconds * 95.0;
      this._shakeOffset.set(
        Math.cos(angle) * this._shakeStrength,
        Math.sin(angle * 1.37) * this._shakeStrength * 0.35,
        Math.sin(angle * 0.83) * this._shakeStrength,
      );
      this._shakeStrength *= Math.exp(-dt * 24.0);
    } else {
      this._shakeStrength = 0;
      this._shakeOffset.set(0, 0, 0);
    }
  }

  get cameraShakeOffset() {
    return this._shakeOffset;
  }

  _flashMaterial(mat, enable) {
    if (mat?.userData?.instanceOwned !== true) return enable ? this.hitFlashMaterial : mat;
    const saved = mat.userData._vfxSavedEmissive;
    if (enable && !saved) {
      mat.userData._vfxSavedEmissive = { hex: mat.emissive.getHex(), intensity: mat.emissiveIntensity };
      mat.emissive.lerp(this._warmWhite, 0.55);
      mat.emissiveIntensity = Math.max(mat.emissiveIntensity, 0) + 0.38;
      if (mat.userData._hitFresnelUniform) mat.userData._hitFresnelUniform.value = 1;
    } else if (!enable && saved) {
      mat.emissive.setHex(saved.hex);
      mat.emissiveIntensity = saved.intensity;
      delete mat.userData._vfxSavedEmissive;
      if (mat.userData._hitFresnelUniform) mat.userData._hitFresnelUniform.value = 0;
    }
    return mat;
  }

  /** 更新受击闪光，同时尊重跨层显示在闪光期间登记的恢复目标。 */
  _applyFlash(group, enable) {
    if (enable) group.userData.refreshHitFlash ??= on => this._applyFlash(group, on);
    else delete group.userData.refreshHitFlash;
    const root = group.userData.bodyRoot || group;
    const flash = mat => this._flashMaterial(mat, enable);
    root.traverse(o => {
      if (!o.isMesh || flashExclusions.has(o.name) || o.name.includes('环')) return;
      if (o.userData.ghostFaded) {
        // 闪光开始后才跨层时，先撤销原材质提亮，再显示准备好的虚化副本。
        if (!enable && o.userData.vfxFlashing) {
          for (const mat of [o.userData.sharedMaterial].flat()) flash(mat);
          o.material = o.userData.vfxOrigMaterial;
          delete o.userData.vfxOrigMaterial;
          delete o.userData.vfxFlashing;
        }
        return;
      }
      if (!enable && o.userData.vfxOrigMaterial) {
        o.material = o.userData.vfxOrigMaterial;
        delete o.userData.vfxOrigMaterial;
      }
      const original = o.userData.vfxOrigMaterial || o.material;
      if (Array.isArray(original)) {
        // Keep the array itself when every slot is instance-owned.
        if (enable && original.some(mat => !mat?.userData?.instanceOwned)) {
          o.userData.vfxOrigMaterial = original;
          o.material = original.some(mat => mat?.userData?.instanceOwned)
            ? original.map(flash) : this.hitFlashMaterial;
        } else original.forEach(flash);
      } else {
        const material = flash(original);
        if (enable && material !== original) {
          o.userData.vfxOrigMaterial = original;
          o.material = material;
        }
      }
      if (enable) o.userData.vfxFlashing = true;
      else delete o.userData.vfxFlashing;
    });
  }

  /** 切图或返营时立即恢复所有实体的原始材质并清零残余微震与状态壳。 */
  clear(groupLookup = null) {
    for (const id of [...this._entries.keys()]) {
      this.remove(id, typeof groupLookup === 'function' ? groupLookup(id) : null);
    }
    this._shakeStrength = 0;
    this._shakeOffset.set(0, 0, 0);
    this._hitStopRemaining = 0;
    this._hitStopCooldownUntil = 0;
    this.finishSnapshot();
  }

  finishSnapshot() {
    this._removedShields.clear();
  }

  remove(id, group = null) {
    const rec = this._entries.get(id);
    if (!rec) return;
    group ??= rec.group;
    if (group && rec.flashing) this._applyFlash(group, false);
    if (group && rec.squashTime >= 0) group.scale.copy(rec.baseScale);
    if (rec.lastShield > 0 || rec.lastWardShield > 0) {
      const { lastShield, lastWardShield, lastHp, lastHitAt } = rec;
      this._removedShields.set(id, { lastShield, lastWardShield, lastHp, lastHitAt });
    }
    removeShell(rec.shieldMesh);
    removeShell(rec.freezeMesh);
    this._entries.delete(id);
  }

  dispose() {
    this.clear();
    this.hitFlashMaterial.dispose();
    this.freezeMaterial.dispose();
    this._freezeGeo.dispose();
    this._shieldGeo.dispose();
    this._shieldMat.dispose();
  }
}

export function createHitReactController(options) {
  return new EntityVfxController(options);
}
