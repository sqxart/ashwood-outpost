export const MODEL_PRIORITIES = Object.freeze({
  hero: 100, weapon: 90, boss: 75, elite: 70, enemy: 50, companion: 50,
  prop: 30, organ: 25, decor: 20, understory: 10,
});

const enemySlots = new Set([
  'rusher', 'ranger', 'defector', 'spore-nest', 'brood-sac', 'shieldbearer',
  'spore-bomber', 'spell-weaver', 'moss-burrower', 'root-warden', 'prism-eye',
  'mycelia-broodmother', 'shadow-hound', 'echo-mimic',
]);

export function resolveSlotPriority(slotName, kind) {
  // 同一种道具也可能按区块成批种植，此时让位给近身实体。
  if (kind === 'understory') return MODEL_PRIORITIES.understory;
  for (const name of [slotName, kind]) {
    if (!name) continue;
    if (Object.hasOwn(MODEL_PRIORITIES, name)) return MODEL_PRIORITIES[name];
    if (/^sword-/.test(name)) return MODEL_PRIORITIES.weapon;
    if (/^boss-/.test(name)) return MODEL_PRIORITIES.boss;
    if (/^elite-/.test(name)) return MODEL_PRIORITIES.elite;
    if (name === 'golem' || name === 'raven') return MODEL_PRIORITIES.companion;
    if (enemySlots.has(name)) return MODEL_PRIORITIES.enemy;
    if (/^organ-/.test(name)) return MODEL_PRIORITIES.organ;
    if (/^(tree|rock|shrub|groves)-/.test(name)) return MODEL_PRIORITIES.understory;
    if (/^(decor|pillar|brazier)-/.test(name) || name === 'road-lantern') return MODEL_PRIORITIES.decor;
  }
  return MODEL_PRIORITIES.prop;
}

export function collectObjectTextures(root) {
  const textures = new Set();
  root.traverse(node => {
    if (!node.isMesh) return;
    for (const material of [node.material].flat()) {
      if (!material) continue;
      for (const value of Object.values(material)) {
        if (value?.isTexture) textures.add(value);
      }
    }
  });
  return [...textures];
}

// 低优先级在前，同级新项在前；每帧从尾部取出，无需重复排序。
function insertByPriority(queue, item) {
  let lo = 0, hi = queue.length;
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    if (queue[mid].priority < item.priority) lo = mid + 1;
    else hi = mid;
  }
  queue.splice(lo, 0, item);
}

export function createModelBudgetQueue({
  defaultMaxTasks = 2, defaultMaxTextures = 2, defaultBudgetMs = 4.5,
  framePaced = null, now = () => performance.now(),
} = {}) {
  const tasks = [], textureTasks = [], drivers = new Set(), driverRenderers = new Map(), driverContexts = new Map();
  const DEFAULT_RENDERER_KEY = { __defaultRenderer: true };
  let warmedByRenderer = new WeakMap();
  let activeRenderer = null;
  let queuedByRenderer = new WeakMap();
  let waitersByRenderer = new WeakMap();
  let seq = 0, totalFlushedTasks = 0, totalFlushedTextures = 0;

  function resolveActiveRenderer() {
    if (typeof activeRenderer?.initTexture === 'function') return activeRenderer;
    for (const r of driverRenderers.values()) {
      if (typeof r?.initTexture === 'function') return (activeRenderer = r);
    }
    return null;
  }

  function rendererQueuedSet(rKey) {
    let set = queuedByRenderer.get(rKey);
    if (!set) {
      set = new WeakSet();
      queuedByRenderer.set(rKey, set);
    }
    return set;
  }

  function rendererWaitersMap(rKey) {
    let map = waitersByRenderer.get(rKey);
    if (!map) {
      map = new WeakMap();
      waitersByRenderer.set(rKey, map);
    }
    return map;
  }

  function findTextureTask(rKey, tex) {
    return textureTasks.find(item => item.renderer === rKey && item.tex === tex) ?? null;
  }

  function isTextureWarmed(renderer, tex) {
    return Boolean(renderer && tex?.isTexture && warmedByRenderer.get(renderer)?.has(tex));
  }

  function settleTextureWaiters(rKey, tex) {
    const map = waitersByRenderer.get(rKey);
    const waiters = map?.get(tex);
    if (!waiters?.size) return;
    map.delete(tex);
    const warmed = isTextureWarmed(rKey, tex);
    for (const entry of waiters) entry.fn(warmed);
  }

  function settleOwnerWaiters(rKey, tex, owner) {
    if (owner == null) return;
    const map = waitersByRenderer.get(rKey);
    const waiters = map?.get(tex);
    if (!waiters?.size) return;
    for (const entry of [...waiters]) {
      if (entry.owner !== owner) continue;
      waiters.delete(entry);
      entry.fn();
    }
    if (!waiters.size) map.delete(tex);
  }

  function claimDefaultBucket(texRenderer) {
    if (!texRenderer || !textureTasks.some(item => item.renderer === DEFAULT_RENDERER_KEY)) return;
    const defaultQueued = queuedByRenderer.get(DEFAULT_RENDERER_KEY);
    const defaultWaiters = waitersByRenderer.get(DEFAULT_RENDERER_KEY);
    const targetQueued = rendererQueuedSet(texRenderer);
    const targetWaiters = rendererWaitersMap(texRenderer);
    for (let i = textureTasks.length - 1; i >= 0; i--) {
      const item = textureTasks[i];
      if (item.renderer !== DEFAULT_RENDERER_KEY) continue;
      defaultQueued?.delete(item.tex);
      const pendingWaiters = defaultWaiters?.get(item.tex);
      if (pendingWaiters?.size) {
        defaultWaiters.delete(item.tex);
        let merged = targetWaiters.get(item.tex);
        if (!merged) {
          merged = new Set();
          targetWaiters.set(item.tex, merged);
        }
        for (const entry of pendingWaiters) merged.add(entry);
      }
      const existing = findTextureTask(texRenderer, item.tex);
      if (existing) {
        for (const o of item.owners) existing.owners.add(o);
        textureTasks.splice(i, 1);
      } else {
        item.renderer = texRenderer;
        targetQueued.add(item.tex);
      }
    }
  }

  function invalidateRendererTextures(renderer) {
    if (renderer && typeof renderer === 'object') warmedByRenderer.delete(renderer);
  }

  function isFramePaced() {
    return framePaced ?? (drivers.size > 0 && typeof globalThis.requestAnimationFrame === 'function');
  }

  function detach(task) {
    task.signal?.removeEventListener('abort', task.onAbort);
  }

  function cancelTask(task) {
    task.aborted = true;
    detach(task);
    task.resolve(null);
  }

  function enqueueTask({ priority = 50, owner = null, signal = null, run } = {}) {
    if (signal?.aborted) return Promise.resolve(null);
    if (!isFramePaced()) {
      try { return Promise.resolve(run()); }
      catch (err) { return Promise.reject(err); }
    }
    return new Promise((resolve, reject) => {
      const id = ++seq;
      const task = { id, priority, seq: id, owner, signal, aborted: false, run, resolve, reject };
      if (signal) {
        task.onAbort = () => {
          const index = tasks.indexOf(task);
          if (index < 0) return;
          tasks.splice(index, 1);
          cancelTask(task);
        };
        signal.addEventListener('abort', task.onAbort);
      }
      insertByPriority(tasks, task);
    });
  }

  function warmTexture(renderer, tex) {
    if (!renderer || typeof renderer.initTexture !== 'function' || !tex?.isTexture) return false;
    try {
      renderer.initTexture(tex);
      let warmed = warmedByRenderer.get(renderer);
      if (!warmed) {
        warmed = new WeakSet();
        warmedByRenderer.set(renderer, warmed);
      }
      warmed.add(tex);
      return true;
    } catch {
      // 预热失败仍允许材质在正常绘制时上传。
      return false;
    }
  }

  function enqueueTextures(textures, { priority = 40, owner = null, renderer = null } = {}) {
    const targetRenderer = renderer ?? resolveActiveRenderer();
    const paced = isFramePaced();
    if (!paced && typeof targetRenderer?.initTexture !== 'function') return 0;
    const rKey = targetRenderer ?? DEFAULT_RENDERER_KEY;
    const qSet = rendererQueuedSet(rKey);
    const ownerKey = owner ?? Symbol('anon');
    let count = 0;
    for (const tex of textures) {
      if (!tex?.isTexture || isTextureWarmed(targetRenderer, tex)) continue;
      if (paced) {
        if (qSet.has(tex)) {
          findTextureTask(rKey, tex)?.owners.add(ownerKey);
          continue;
        }
        qSet.add(tex);
        insertByPriority(textureTasks, { tex, renderer: rKey, priority, owners: new Set([ownerKey]), seq: ++seq });
        count++;
      } else if (warmTexture(targetRenderer, tex)) count++;
    }
    return count;
  }

  function prewarmTextureBatch(textures, { priority = 40, owner = null, renderer = null } = {}) {
    const targetRenderer = renderer ?? resolveActiveRenderer();
    if (!Array.isArray(textures) || !textures.length || typeof targetRenderer?.initTexture !== 'function') {
      return Promise.resolve(0);
    }
    if (!isFramePaced()) {
      return Promise.resolve(enqueueTextures(textures, { priority, owner, renderer: targetRenderer }));
    }
    const rKey = targetRenderer;
    const qSet = rendererQueuedSet(rKey);
    const ownerKey = owner ?? Symbol('anon');
    const seenInput = new Set(), pending = [];
    for (const tex of textures) {
      if (!tex?.isTexture || seenInput.has(tex) || isTextureWarmed(targetRenderer, tex)) continue;
      seenInput.add(tex);
      pending.push(tex);
      if (qSet.has(tex)) {
        findTextureTask(rKey, tex)?.owners.add(ownerKey);
      } else {
        qSet.add(tex);
        insertByPriority(textureTasks, { tex, renderer: rKey, priority, owners: new Set([ownerKey]), seq: ++seq });
      }
    }
    if (!pending.length) return Promise.resolve(0);
    const waitersMap = rendererWaitersMap(rKey);
    return new Promise(resolve => {
      let remaining = pending.length, uploaded = 0;
      const done = warmed => {
        if (warmed) uploaded++;
        if (--remaining === 0) resolve(uploaded);
      };
      const entry = { owner: owner ?? null, fn: done };
      for (const tex of pending) {
        let waiters = waitersMap.get(tex);
        if (!waiters) {
          waiters = new Set();
          waitersMap.set(tex, waiters);
        }
        waiters.add(entry);
      }
    });
  }

  function flushFrame({
    renderer = null, maxTasks = defaultMaxTasks, maxTextures = defaultMaxTextures, budgetMs = defaultBudgetMs,
  } = {}) {
    if (typeof renderer?.initTexture === 'function') activeRenderer = renderer;
    const startMs = now();
    let processedTasks = 0, processedTextures = 0;
    while (tasks.length && processedTasks < maxTasks) {
      if (processedTasks && now() - startMs >= budgetMs) break;
      const task = tasks.pop();
      detach(task);
      try { task.resolve(task.run()); }
      catch (err) { task.reject(err); }
      processedTasks++;
    }
    const texRenderer = typeof renderer?.initTexture === 'function' ? renderer : null;
    if (texRenderer) {
      claimDefaultBucket(texRenderer);
      const qSet = queuedByRenderer.get(texRenderer);
      while (processedTextures < maxTextures) {
        // 两阶段共用同一计时起点，耗尽预算时贴图顺延到下一帧。
        if ((processedTasks || processedTextures) && now() - startMs >= budgetMs) break;
        let idx = -1;
        for (let i = textureTasks.length - 1; i >= 0; i--) {
          if (textureTasks[i].renderer === texRenderer) { idx = i; break; }
        }
        if (idx < 0) break;
        const { tex } = textureTasks.splice(idx, 1)[0];
        qSet?.delete(tex);
        if (!isTextureWarmed(texRenderer, tex)) warmTexture(texRenderer, tex);
        settleTextureWaiters(texRenderer, tex);
        processedTextures++;
      }
    } else {
      for (const item of textureTasks) {
        queuedByRenderer.get(item.renderer)?.delete(item.tex);
        settleTextureWaiters(item.renderer, item.tex);
      }
      textureTasks.length = 0;
    }
    totalFlushedTasks += processedTasks;
    totalFlushedTextures += processedTextures;
    return { processedTasks, processedTextures, remainingTasks: tasks.length,
      remainingTextures: textureTasks.length, elapsedMs: now() - startMs };
  }

  function cancelByOwner(owner) {
    let count = 0;
    for (let i = tasks.length - 1; i >= 0; i--) {
      if (tasks[i].owner !== owner) continue;
      cancelTask(tasks.splice(i, 1)[0]);
      count++;
    }
    for (let i = textureTasks.length - 1; i >= 0; i--) {
      const item = textureTasks[i];
      if (!item.owners.has(owner)) continue;
      item.owners.delete(owner);
      settleOwnerWaiters(item.renderer, item.tex, owner);
      count++;
      if (item.owners.size === 0) {
        textureTasks.splice(i, 1);
        queuedByRenderer.get(item.renderer)?.delete(item.tex);
        settleTextureWaiters(item.renderer, item.tex);
      }
    }
    return count;
  }

  function clear() {
    for (const task of tasks) cancelTask(task);
    for (const item of textureTasks) {
      queuedByRenderer.get(item.renderer)?.delete(item.tex);
      settleTextureWaiters(item.renderer, item.tex);
    }
    tasks.length = textureTasks.length = 0;
    drivers.clear();
    driverRenderers.clear();
    driverContexts.clear();
    activeRenderer = null;
    queuedByRenderer = new WeakMap();
    waitersByRenderer = new WeakMap();
    warmedByRenderer = new WeakMap();
  }

  function resolveShaderContext() {
    for (const [token, getCtx] of driverContexts) {
      if (!drivers.has(token) || typeof getCtx !== 'function') continue;
      const ctx = getCtx();
      if (ctx?.renderer && ctx?.camera && ctx?.scene) return ctx;
    }
    return null;
  }

  /** 在实体或树木离屏构建阶段通过 compileAsync 异步编连着色程序，避免挂入活场景首帧卡顿。 */
  async function prewarmObjectShaders(object, { hero = false } = {}) {
    const ctx = resolveShaderContext();
    const renderer = ctx?.renderer;
    const camera = ctx?.camera;
    const targetScene = hero ? (ctx?.heroScene ?? ctx?.scene) : ctx?.scene;
    if (!object || !renderer || typeof renderer.compileAsync !== 'function' || !camera || !targetScene) {
      return false;
    }
    const prevTarget = typeof renderer.getRenderTarget === 'function' ? renderer.getRenderTarget() : null;
    const postTarget = ctx?.postTarget ?? null;
    let pending;
    try {
      if (typeof renderer.setRenderTarget === 'function') renderer.setRenderTarget(postTarget);
      pending = renderer.compileAsync(object, camera, targetScene);
    } finally {
      if (typeof renderer.setRenderTarget === 'function') renderer.setRenderTarget(prevTarget);
    }
    await pending;
    return true;
  }

  function unregisterDriver(token) {
    const removedRenderer = driverRenderers.get(token);
    driverRenderers.delete(token);
    driverContexts.delete(token);
    if (removedRenderer && ![...driverRenderers.values()].includes(removedRenderer)) {
      // 最后一个同渲染器驱动离开后，其纹理不会再被帧循环取走。
      for (let i = textureTasks.length - 1; i >= 0; i--) {
        if (textureTasks[i].renderer !== removedRenderer) continue;
        const { tex } = textureTasks.splice(i, 1)[0];
        queuedByRenderer.get(removedRenderer)?.delete(tex);
        settleTextureWaiters(removedRenderer, tex);
      }
    }
    if (removedRenderer && activeRenderer === removedRenderer) {
      activeRenderer = null;
      resolveActiveRenderer();
    }
    if (drivers.delete(token) && !drivers.size && framePaced !== true) clear();
  }

  function getDiagnostics() {
    return { pendingTasks: tasks.length, pendingTextures: textureTasks.length, activeDrivers: drivers.size,
      framePaced: isFramePaced(), totalFlushedTasks, totalFlushedTextures };
  }

  return { isFramePaced,
    registerDriver(token, renderer = null, getContext = null) {
      drivers.add(token);
      if (typeof renderer?.initTexture === 'function') {
        driverRenderers.set(token, renderer);
        activeRenderer = renderer;
      }
      if (typeof getContext === 'function') driverContexts.set(token, getContext);
    },
    unregisterDriver, invalidateRendererTextures, prewarmObjectShaders,
    enqueueTask, enqueueTextures, prewarmTextureBatch, flushFrame, cancelByOwner, clear, getDiagnostics };
}

export const defaultModelBudgetQueue = createModelBudgetQueue();
export const enqueueModelTask = opts => defaultModelBudgetQueue.enqueueTask(opts);
export const enqueueTexturePrewarm = (textures, opts) => defaultModelBudgetQueue.enqueueTextures(textures, opts);
export const prewarmTextureBatch = (textures, opts) => defaultModelBudgetQueue.prewarmTextureBatch(textures, opts);
export const prewarmObjectShaders = (object, opts) => defaultModelBudgetQueue.prewarmObjectShaders(object, opts);
export const flushModelBudgetFrame = opts => defaultModelBudgetQueue.flushFrame(opts);
export const cancelModelTasksByOwner = owner => defaultModelBudgetQueue.cancelByOwner(owner);
export const clearModelBudgetQueue = () => defaultModelBudgetQueue.clear();
export const invalidateRendererTextures = renderer => defaultModelBudgetQueue.invalidateRendererTextures(renderer);
export const setModelBudgetFrameDriver = (token, active = true, renderer = null, getContext = null) => {
  if (active) defaultModelBudgetQueue.registerDriver(token, renderer, getContext);
  else defaultModelBudgetQueue.unregisterDriver(token);
};
export const getModelBudgetDiagnostics = () => defaultModelBudgetQueue.getDiagnostics();
