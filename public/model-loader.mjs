import { collectObjectTextures, enqueueModelTask, enqueueTexturePrewarm, prewarmObjectShaders, prewarmTextureBatch, cancelModelTasksByOwner, clearModelBudgetQueue, resolveSlotPriority } from './model-budget-queue.mjs';
import { prepareWoodlandPose, bindWoodlandPose } from './woodland-actors.mjs';
import { ensureHitFresnelMaterial } from './vfx/vfx-hit-react.mjs';

// Optional browser enhancement. Procedural models are always returned synchronously.
const manifests = new Map(), prototypes = new Map();
const resolvedPrototypes = new Map(), protectedSlots = new Set(['hero']), protectedUrls = new Set();
let prototypeRefs = new Map();
let prototypeCacheLimit = detectMobileCacheLimit();
const urlFailures = new Map();
let loaderModules;
const allySlots = new Set(['hero', 'companion', 'golem', 'raven']);
const livingSlots = new Set([
  'hero', 'companion', 'golem', 'raven', 'rusher', 'ranger', 'elite', 'defector',
  'spore-nest', 'brood-sac', 'shieldbearer', 'spore-bomber', 'spell-weaver', 'moss-burrower',
  'root-warden', 'prism-eye', 'mycelia-broodmother', 'shadow-hound', 'echo-mimic',
  'boss-skybridge', 'boss-aqueduct', 'boss-observatory', 'boss-abyss',
]);
export const PROP_SLOT_ALIASES=Object.freeze({
  'bounce-cap':'prop-bounce-mushroom','dew-orb':'prop-dew-bud',
  'amethyst-column':'prop-amethyst-resonant','leaf-wall':'prop-fallen-leafpile',
});
export const ORGAN_SLOTS=Object.freeze([
  'organ-crystal-spines','organ-arcane-halo','organ-bone-shield','organ-venom-sac','organ-shadow-wings',
]);
export const BOSS_MODEL_SLOTS=Object.freeze({
  'sanctum-warden':'boss-aqueduct',
  'spire-oracle':'boss-skybridge',
  'void-sovereign':'boss-observatory',
  'eclipse-overlord':'boss-abyss',
});
export const DECOR_SLOTS=Object.freeze([
  'pillar-carved-ruin','brazier-hanging','road-lantern','decor-rubble-pile',
]);

/** 按宝箱、首领原型、敌怪原型和清单变体的优先级选择槽位。 */
export function resolveSlotName(kind, entity, slots) {
  if (kind === 'crate' && entity?.challengeChest) return 'cursed-chest';
  if (typeof entity?.bossProfile === 'string' && Object.hasOwn(BOSS_MODEL_SLOTS, entity.bossProfile)) {
    const bossSlot = BOSS_MODEL_SLOTS[entity.bossProfile];
    if (!slots || Object.hasOwn(slots, bossSlot)) return bossSlot;
  }
  if (typeof entity?.archetype === 'string' && entity.archetype) return entity.archetype;
  if (typeof entity?.variant === 'string' && slots?.[entity.variant]) return entity.variant;
  if(slots&&!Object.hasOwn(slots,kind)&&Object.hasOwn(PROP_SLOT_ALIASES,kind)&&slots[PROP_SLOT_ALIASES[kind]])return PROP_SLOT_ALIASES[kind];
  return kind;
}

function detectMobileCacheLimit() {
  const win = globalThis.window;
  const params = new URLSearchParams(win?.location?.search);
  return params.get('mobile') === '1' || params.get('touch') === '1' ||
    win?.matchMedia?.('(pointer: coarse)').matches || /Android|iPhone|iPad|iPod|Mobile|BiliApp|MicroMessenger/i.test(win?.navigator?.userAgent || '')
    ? 32 : Infinity;
}

export function setPrototypeCacheLimit(limit) {
  if (limit !== Infinity && (!Number.isInteger(limit) || limit < 0)) return;
  prototypeCacheLimit = limit;
  evictPrototypeLru();
}

export function getPrototypeCacheStats() {
  return { size: prototypes.size, limit: prototypeCacheLimit, activeUrls: [...prototypeRefs.keys()] };
}

function touchPrototype(url) {
  const request = prototypes.get(url);
  prototypes.delete(url);
  prototypes.set(url, request);
  return request;
}

function retainPrototype(url) {
  const refs = prototypeRefs;
  refs.set(url, (refs.get(url) ?? 0) + 1);
  let released = false;
  return () => {
    if (released || refs !== prototypeRefs) return;
    released = true;
    const count = refs.get(url);
    if (count === 1) refs.delete(url);
    else refs.set(url, count - 1);
    evictPrototypeLru();
  };
}

function evictPrototypeLru(protectedUrl) {
  if (prototypes.size <= prototypeCacheLimit) return;
  for (const url of prototypes.keys()) {
    const entry = resolvedPrototypes.get(url);
    if (url === protectedUrl || !entry || protectedUrls.has(url) || /(?:^|\/)hero\.glb(?:[?#]|$)/i.test(url) || prototypeRefs.has(url)) continue;
    prototypes.delete(url);
    resolvedPrototypes.delete(url);
    disposeOwnedPrototype(entry.gltf.scene);
    if (prototypes.size <= prototypeCacheLimit) break;
  }
}

/** 清理清单、模型母版和 URL 失败记录，供测试隔离。 */
export function resetModelLoaderCache() {
  clearModelBudgetQueue();
  manifests.clear();
  prototypes.clear();
  resolvedPrototypes.clear();
  protectedUrls.clear();
  prototypeRefs = new Map();
  prototypeCacheLimit = detectMobileCacheLimit();
  urlFailures.clear();
}

async function withRetry(load){
  try{return await load();}
  catch{
    await new Promise(resolve=>setTimeout(resolve,300));
    return load().catch(()=>null);
  }
}

function cachedLoad(cache,key,load){
  if(!cache.has(key)){
    const request = withRetry(load).then(result=>{
      if(!result && cache.get(key) === request)cache.delete(key);
      return result;
    });
    cache.set(key, request);
  }
  return cache.get(key);
}

export function loadManifest(manifestUrl = '/assets/models/manifest.json?v=4.1') {
  if (typeof window === 'undefined') return Promise.resolve(null);
  return cachedLoad(manifests,manifestUrl,async()=>{
    const response = await fetch(manifestUrl, { cache: 'no-cache' });
    if (!response.ok) throw new Error('Model manifest HTTP '+response.status);
    const manifest = await response.json();
    return manifest?.version === 1 && manifest.slots ? manifest : null;
  });
}

function getLoader() {
  return loaderModules ||= Promise.all([
    import('./vendor/three/three.module.js'),
    import('./vendor/three/addons/loaders/GLTFLoader.js'),
    import('./vendor/three/addons/libs/meshopt_decoder.module.js'),
    import('./vendor/three/addons/utils/SkeletonUtils.js'),
  ]).then(([THREE, { GLTFLoader }, { MeshoptDecoder }, { clone }]) => {
    const loader = new GLTFLoader();loader.setMeshoptDecoder(MeshoptDecoder);
    return { THREE, loader, cloneSkeleton: clone };
  }).catch(error=>{loaderModules=undefined;throw error;});
}

// Shared prototypes may be disposed once all borrowing instances have released them.
export function disposeOwnedPrototype(scene){
  const resources=new Set();
  scene.traverse(node=>{
    if(node.geometry)resources.add(node.geometry);
    if(node.isInstancedMesh)resources.add(node);
    if(node.skeleton)resources.add(node.skeleton);
    for(const material of [node.material??[]].flat()){
      resources.add(material);
      for(const value of Object.values(material))if(value?.isTexture)resources.add(value);
    }
  });
  for(const resource of resources)resource.dispose();
}

async function loadGltfPrototype(url) {
  const { THREE, loader } = await getLoader();
  const gltf = await loader.loadAsync(url);
  if (!gltf?.scene) return null;
  const bounds = new THREE.Box3().setFromObject(gltf.scene);
  if (bounds.isEmpty() || !Number.isFinite(bounds.min.y) || !Number.isFinite(bounds.max.y)){
    disposeOwnedPrototype(gltf.scene);
    return null;
  }
  return { gltf, bounds, baseMinY: bounds.min.y };
}

/** 预加载与实体增强共用请求和退避，冷却期间直接保留程序化模型。 */
async function loadPrototype(url, now, loadProto, slot) {
  if (protectedSlots.has(slot)) protectedUrls.add(url);
  const failure = urlFailures.get(url);
  if (now() < (failure?.failedUntil ?? 0)) return null;
  if (prototypes.has(url)) return touchPrototype(url);

  const request = Promise.resolve().then(() => loadProto(url)).catch(() => null).then(result => {
    if (prototypes.get(url) !== request) return result;
    if (result) {
      urlFailures.delete(url);
      resolvedPrototypes.set(url, result);
      evictPrototypeLru(url);
    } else {
      prototypes.delete(url);
      const count = (failure?.count ?? 0) + 1;
      const backoff = Math.min(60000, 2000 * Math.pow(2, count - 1));
      urlFailures.set(url, { count, failedUntil: now() + backoff });
    }
    return result;
  });
  prototypes.set(url, request);
  return request;
}

const readyUrl = config => config?.status === 'pending' ? null : config?.url;
const wallClock = () => Date.now();
const legacyClock = () => performance.timeOrigin + performance.now();

export async function loadSlotPrototype(slotName,manifestUrl,{ retain = false } = {}){
  const config=(await loadManifest(manifestUrl))?.slots[slotName],url=readyUrl(config);
  if(!url)return null;
  const release = retain ? retainPrototype(url) : undefined;
  const prototype=await loadPrototype(url,wallClock,loadGltfPrototype,slotName);
  if (prototype) return {...prototype,config,release};
  release?.();
  return null;
}

/** Mount one cached static prefab. The caller owns the returned release function. */
export async function attachSlotPrefab(parent,slotName,{
  manifestUrl,scale=1,position,rotation,name=slotName,receiveShadow=true,castShadow=true,onReady,signal,owner,
}={}){
  if(parent.userData.modelDisposed||signal?.aborted)return null;
  const proto=await loadSlotPrototype(slotName,manifestUrl,{ retain: true });
  if(!proto)return null;
  let mounted = false;
  const batches = [];
  try {
    if (parent.userData.modelDisposed || signal?.aborted) return null;
    const taskOwner = owner ?? parent;
    const priority = resolveSlotPriority(slotName);
    const protoTextures = proto.gltf?.scene ? collectObjectTextures(proto.gltf.scene) : [];
    if (protoTextures.length) await prewarmTextureBatch(protoTextures, { priority, owner: taskOwner });
    if (parent.userData.modelDisposed || signal?.aborted) return null;
    const instance = proto.gltf.scene.clone(true);
    instance.name = name;
    const assetScale = Number.isFinite(proto.config.scale) ? proto.config.scale : 1;
    instance.scale.multiplyScalar(assetScale * (Number.isFinite(scale) ? scale : 1));
    if (position) {
      if (Array.isArray(position)) instance.position.fromArray(position);
      else instance.position.copy(position);
    }
    if (rotation) {
      if (Array.isArray(rotation)) instance.rotation.fromArray(rotation);
      else instance.rotation.set(rotation.x, rotation.y, rotation.z, rotation.order);
    }
    instance.rotation.y += proto.config.yaw ?? 0;
    instance.traverse(node => {
      if (node.isInstancedMesh) batches.push(node);
      if (node.isMesh) { node.receiveShadow = receiveShadow; node.castShadow = castShadow; }
    });
    await prewarmObjectShaders(instance).catch(() => false);
    if (parent.userData.modelDisposed || signal?.aborted) return null;
    return await enqueueModelTask({ priority, owner: taskOwner, signal, run: () => {
      if (parent.userData.modelDisposed || signal?.aborted) return null;
      let released = false;
      function release() {
        if (released) return;
        released = true;
        cancelModelTasksByOwner(taskOwner);
        instance.removeFromParent();
        for (const batch of batches) batch.dispose();
        proto.release();
      }
      mounted = true;
      parent.add(instance);
      enqueueTexturePrewarm(collectObjectTextures(instance), { priority, owner: taskOwner });
      try { onReady?.(instance); }
      catch (error) { release(); throw error; }
      return release;
    } });
  } finally {
    if (!mounted) {
      for (const batch of batches) batch.dispose();
      proto.release();
    }
  }
}

export async function mountOrganAttachment(parent,slot,options){
  return ORGAN_SLOTS.includes(slot)?attachSlotPrefab(parent,slot,options):null;
}

const organPlacement=Object.freeze({
  'organ-crystal-spines':Object.freeze({position:[0,1.18,-.26],rotation:[-.22,0,0],scale:.42}),
  'organ-arcane-halo':Object.freeze({position:[0,1.88,-.08],rotation:[0,0,0],scale:.46}),
  'organ-bone-shield':Object.freeze({position:[-.38,.96,.24],rotation:[0,-.25,0],scale:.46}),
  'organ-venom-sac':Object.freeze({position:[.34,1.05,-.24],rotation:[.1,0,0],scale:.4}),
  'organ-shadow-wings':Object.freeze({position:[0,1.24,-.22],rotation:[0,0,0],scale:.56}),
});

/** 将敌方自适应进化器官挂接到独立于 bodyRoot 的 organRoot 上，并在签名变化或销毁时释放实例资源。 */
export function syncOrganAttachments(group,organSlots,{manifestUrl}={}){
  if(!group||group.userData.modelDisposed)return false;
  const wanted=[];
  for(const slot of Array.isArray(organSlots)?organSlots:[]){
    if(ORGAN_SLOTS.includes(slot)&&!wanted.includes(slot))wanted.push(slot);
  }
  const signature=wanted.join(',');
  const current=group.userData._organState;
  if(!signature&&!current)return false;
  if(current?.signature===signature)return false;
  group.userData.releaseOrgans?.();
  if(!wanted.length)return true;
  const existingRoot=group.getObjectByName?.('organRoot');
  const organRoot=existingRoot??new group.constructor();
  organRoot.name='organRoot';
  if(organRoot.parent!==group)group.add(organRoot);
  const controller=new AbortController(),releases=new Set(),owners=new Set();
  function releaseOrgans(){
    controller.abort();
    for(const owner of owners)cancelModelTasksByOwner(owner);
    owners.clear();
    for(const release of releases)release();
    releases.clear();
    organRoot.clear();
    organRoot.removeFromParent();
    if(group.userData._organState?.controller===controller)delete group.userData._organState;
    if(group.userData.releaseOrgans===releaseOrgans)delete group.userData.releaseOrgans;
  }
  group.userData.releaseOrgans=releaseOrgans;
  group.userData._organState={signature,controller,organRoot,releases,owners};
  for(const slot of wanted){
    const placement=organPlacement[slot];
    const owner=Symbol(slot);
    owners.add(owner);
    void mountOrganAttachment(organRoot,slot,{
      manifestUrl,
      ...placement,
      name:slot,
      // 同一根节点上每个器官独立释放，避免撤销兄弟挂件。
      owner,
      signal:controller.signal,
    }).then(release=>{
      if(!release)return;
      if(controller.signal.aborted||group.userData.modelDisposed){
        release();
        return;
      }
      releases.add(release);
      group.userData.refreshGhost?.();
    }).catch(()=>{});
  }
  return true;
}

export async function scheduleWeaponMount(slotName, { owner, isStale, onMount } = {}) {
  const proto = await loadSlotPrototype(slotName, undefined, { retain: true }).catch(() => null);
  if (!proto) return false;
  let mounted = false;
  try {
    if (isStale?.()) return false;
    const priority = resolveSlotPriority(slotName);
    const protoTextures = collectObjectTextures(proto.gltf.scene);
    if (protoTextures.length) await prewarmTextureBatch(protoTextures, { priority, owner });
    if (isStale?.()) return false;
    await prewarmObjectShaders(proto.gltf.scene, { hero: true }).catch(() => false);
    if (isStale?.()) return false;
    await enqueueModelTask({ priority, owner, run: () => {
      if (isStale?.()) return false;
      const holder = owner?.getObjectByName?.('glbHolder');
      const previousCount = holder?.children.length;
      const result = onMount?.(proto) ?? true;
      const instance = holder?.children[previousCount];
      if (instance) {
        instance.addEventListener('removed', proto.release);
        mounted = true;
      }
      return result;
    } });
    return true;
  } finally {
    if (!mounted) proto.release();
  }
}

export async function mountDecorSlot(parent,slot,options){
  return DECOR_SLOTS.includes(slot)?attachSlotPrefab(parent,slot,options):null;
}

function prepareInstance(instance,slot,THREE){
  const materials=new Map(),skeletons=new Set(),batches=[];
  const adjust=source=>{
    if(!source.isMeshStandardMaterial)return source;
    if(materials.has(source))return materials.get(source);
    const mat=source.clone();
    mat.onBeforeCompile=source.onBeforeCompile;
    mat.customProgramCacheKey=source.customProgramCacheKey;
    mat.metalness=Math.min(mat.metalness??0,.15);
    mat.roughness=Math.max(mat.roughness??.8,.72);
    mat.emissiveMap=source.emissiveMap||mat.map||null;
    const friendly=allySlots.has(slot),fieldKit=source.name==='Woodland equipment';
    mat.color.multiply(new THREE.Color(friendly?0xffe8cb:0xffffff));
    mat.emissive=new THREE.Color(friendly?(fieldKit?0x161c16:0xb49370):0x96ad9a);
    mat.emissiveIntensity=friendly?.30:.22;
    mat.userData.instanceOwned=true;
    mat.userData.baseEmissiveHex=mat.emissive.getHex();
    mat.userData.baseEmissiveIntensity=mat.emissiveIntensity;
    ensureHitFresnelMaterial(mat,THREE);
    materials.set(source,mat);return mat;
  };
  instance.traverse(o=>{
    if(!o.isMesh)return;
    if(o.isInstancedMesh)batches.push(o);
    if(o.isSkinnedMesh)skeletons.add(o.skeleton);
    o.castShadow=true;o.receiveShadow=!livingSlots.has(slot);
    if(!o.receiveShadow)o.material=Array.isArray(o.material)?o.material.map(adjust):adjust(o.material);
  });
  return ()=>{
    for(const mesh of batches)mesh.dispose();
    for(const mat of materials.values())mat.dispose();
    for(const skeleton of skeletons)skeleton.dispose();
  };
}

export function createModelEnhancer({
  manifestUrl = '/assets/models/manifest.json?v=4.1', onHeroReady, onModelReady,
  now = wallClock, loadProto = loadGltfPrototype,
} = {}) {
  if (typeof window === 'undefined') return () => {};
  const pending = new WeakSet();
  const retryAfter = new WeakMap();
  // 旧清单沿用短间隔重试；有状态的槽位首次失败即进入 URL 退避。
  const requestPrototype = (config, url, slot) => {
    if (config.status === undefined && loadProto === loadGltfPrototype) {
      return loadPrototype(url, now === wallClock ? legacyClock : now, key => withRetry(() => loadProto(key)), slot);
    }
    return loadPrototype(url, now, loadProto, slot);
  };
  // 在据点界面阶段预加载高频基础资产，避免进入首张地图时并发解码与编译引发输入卡顿。
  void loadManifest(manifestUrl).then(async manifest => {
    if (!manifest?.slots) return;
    for (const slot of ['hero', 'beacon', 'crate', 'barrel', 'rusher', 'ranger']) {
      const config = manifest.slots[slot], url = readyUrl(config);
      if (url) await requestPrototype(config, url, slot);
    }
  }).catch(() => {});
  /** 每个实体同时只增强一次，模型请求按 URL 统一退避。 */
  return async function enhance(g, { kind, entity, bodyRoot = g.userData.bodyRoot } = {}) {
    if (!bodyRoot?.userData.isVisualBody || g.userData.procedural || g.userData.modelDisposed || pending.has(g)) return;
    if (performance.now() < (retryAfter.get(g) ?? 0)) return;
    pending.add(g);
    let releasePending;
    try {
      const rootScale = g.scale.x || 1;
      const manifest = await loadManifest(manifestUrl);
      if (!manifest) {
        retryAfter.set(g, performance.now() + 2000);
        return;
      }
      const targetEntity = g.userData.entity || entity;
      const slot = resolveSlotName(kind, targetEntity, manifest.slots);
      if (bodyRoot.userData.modelSlot === slot) return;
      if ((kind === 'crate' || slot === 'cursed-chest') && !(targetEntity?.hp > 0)) return;
      const config = manifest.slots[slot];
      const url = readyUrl(config);
      if (!url) return;
      const releasePrototype = releasePending = retainPrototype(url);
      const proto=await requestPrototype(config, url, slot);
      if(!proto)return;
      const { THREE,cloneSkeleton }=await getLoader();
      if (g.userData.modelDisposed || bodyRoot.parent !== g) return;
      const priority = resolveSlotPriority(slot, kind);
      const protoTextures = proto.gltf?.scene ? collectObjectTextures(proto.gltf.scene) : [];
      if (protoTextures.length) await prewarmTextureBatch(protoTextures, { priority, owner: g });
      if (g.userData.modelDisposed || bodyRoot.parent !== g) return;
      prepareWoodlandPose(proto.gltf.scene, slot);
      const instance = cloneSkeleton(proto.gltf.scene);
      const factor = (Number.isFinite(config.scale) ? config.scale : 1) / rootScale;
      instance.scale.multiplyScalar(factor);
      instance.rotation.y += Number.isFinite(config.yaw) ? config.yaw : 0;
      instance.position.y -= proto.baseMinY * factor;
      const disposeInstance = prepareInstance(instance, slot, THREE);
      let released = false;
      const releaseModel = () => {
        if (released) return;
        released = true;
        disposeInstance();
        releasePrototype();
      };
      let mounted = false;
      try {
        await prewarmObjectShaders(instance, { hero: slot === 'hero' }).catch(() => false);
        if (g.userData.modelDisposed || bodyRoot.parent !== g) return;
        await enqueueModelTask({ priority, owner: g, run: () => {
          if (g.userData.modelDisposed || bodyRoot.parent !== g) return;
          const liveEntity = g.userData.entity || entity;
          if (resolveSlotName(kind, liveEntity, manifest.slots) !== slot) return;
          if ((kind === 'crate' || slot === 'cursed-chest') && !(liveEntity?.hp > 0)) return;
          // 将视觉体内声明的挂件移回实体根组，保留位置与节点身份。
          for (const name of g.userData.attachments ?? []) {
            const attachment = bodyRoot.getObjectByName(name);
            if (attachment && attachment !== bodyRoot) g.attach(attachment);
          }
          const retired=new Set();
          bodyRoot.traverse(o => {
            if(!o.isMesh&&!o.isLine&&!o.isPoints&&!o.isSprite)return;
            for(const m of [o.userData.ghostMaterials||[]].flat())retired.add(m);
          });
          const refreshFlash=g.userData.refreshHitFlash;
          refreshFlash?.(false);
          const releasePrevious=g.userData.releaseModel;
          g.userData.releaseModel = releaseModel;
          mounted = true;
          releasePending = undefined;
          bodyRoot.clear();bodyRoot.add(instance);bodyRoot.userData.modelSlot = slot;
          enqueueTexturePrewarm(collectObjectTextures(instance), { priority, owner: g });
          refreshFlash?.(true);
          g.userData.refreshGhost?.();
          bindWoodlandPose(bodyRoot,instance,slot);
          for(const key of ['body','leftArm','rightArm','head','core','blades']){
            if(g.userData[key]&&!g.getObjectById(g.userData[key].id))delete g.userData[key];
          }
          if (g.userData.hp && Number.isFinite(config.hpBarY)) g.userData.hp.position.y = config.hpBarY;
          retryAfter.delete(g);
          try {
            onModelReady?.(g, instance, { slot, cloneSkeleton });
            g.userData.onModelReady?.(instance, { slot, cloneSkeleton });
            if (slot === 'hero') {
              g.userData.syncSwordVisibility?.();
              onHeroReady?.(g, cloneSkeleton);
            }
          }
          finally{
            // 主角剪影在就绪回调前仍借用旧几何体，此处再释放。
            releasePrevious?.();
            for(const resource of retired)resource.dispose();
          }
        } });
      } finally {
        if (!mounted) releaseModel();
      }
    } catch {
      // 加载或解码失败时继续显示现有模型。
      retryAfter.set(g, performance.now() + 2000);
    } finally {
      releasePending?.();
      pending.delete(g);
    }
  };
}
