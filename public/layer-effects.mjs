import { combatScope } from './snapshot.mjs';
import { createUpgradedEffectsView } from './vfx/vfx-manager.mjs';
import { createContactShadow, animateWoodlandEquipment, linkGhostPose } from './woodland-actors.mjs';
import { createSkyController } from './sky-cycle.mjs';
import { scheduleWeaponMount } from './model-loader.mjs';

const weaponSlots={balanced:'sword-blade',greatsword:'sword-greatsword',rapier:'sword-rapier'};

export function createEffectsView({ THREE, ELEMENT_COLORS, trace, eye, supportNear }) {
  const effects = createUpgradedEffectsView({ THREE, ELEMENT_COLORS, trace, eye, supportNear });
  return {
    ...effects,
    combatScope,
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
      return effects.updateSpellEffects.call(this,state);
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
