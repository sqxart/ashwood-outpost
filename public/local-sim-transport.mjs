export const LOCAL_ACTIONS = new Set([
  'input', 'attack', 'dash', 'cast', 'activate', 'pause', 'camp', 'save', 'create', 'delete-world',
  'enter', 'upgrade', 'difficulty', 'weapon', 'companion-kind', 'equip', 'unequip', 'equip-chip',
  'delete-skill', 'adopt-manual', 'abyss-boon', 'abyss-boon-reroll', 'overclock', 'relic-choose',
  'relic-equip', 'relic-set', 'station-revert', 'spell-share', 'trial-spell', 'event-choice', 'trial-range', 'skip-trials',
  'range-options', 'claim-captured-spell', 'spell-refactor', 'prune-lineage',
]);

export const REMOTE_AI_SYNC_ACTIONS = new Set([
  'research', 'research-resume', 'research-cancel', 'research-adopt', 'research-dismiss', 'forge-blueprint',
]);

export function resolveSimMode({ simMode, search } = {}) {
  if (simMode === 'local' || simMode === 'server') return simMode;
  return new URLSearchParams(search ?? globalThis.location?.search ?? '').get('sim') === 'server' ? 'server' : 'local';
}

export function createLocalSimTransport({
  WorkerImpl = globalThis.Worker, workerUrl = '/local-sim-worker.mjs', namespace = 'default',
  startTier, startSalvage, emptyLibrary, initTimeoutMs = 45000, remoteMeta = null,
  onArchiveEvent = () => {}, onSnapshot = () => {}, onArchive = null, onFatal = () => {},
} = {}) {
  const pending = new Map();
  let worker, startPromise, stopPromise;
  let serial = 0, ready = false;

  function terminate(error) {
    const active = worker;
    worker = null;
    ready = false;
    active?.terminate?.();
    for (const waiter of pending.values()) waiter.finish(error);
  }

  function fail(error) {
    terminate(error);
    if (!stopPromise) onFatal(error);
  }

  function request(message, { signal, timeout } = {}) {
    const active = worker;
    return new Promise((resolve, reject) => {
      const requestId = ++serial;
      let timer;
      const abort = () => active.postMessage({ type: 'cancel', requestId });
      function finish(error, result) {
        pending.delete(requestId);
        clearTimeout(timer);
        signal?.removeEventListener('abort', abort);
        if (error) reject(error);
        else resolve(result);
      }
      if (signal?.aborted) return finish(new DOMException('本地模拟请求已取消', 'AbortError'));
      pending.set(requestId, { type: message.type, finish });
      signal?.addEventListener('abort', abort, { once: true });
      if (timeout != null) timer = setTimeout(() => {
        const error = new Error(message.type === 'init' ? '本地模拟启动超时' : '本地模拟停机超时');
        if (message.type === 'init') fail(error);
        else finish(error);
      }, timeout);
      try { active.postMessage({ ...message, requestId }); }
      catch (error) { finish(error); }
    });
  }

  function onMessage({ data }) {
    const waiter = pending.get(data.requestId);
    switch (data.type) {
      case 'ready':
        if (waiter?.type !== 'init') return;
        ready = true;
        waiter.finish(null, { state: data.state, generation: data.generation });
        break;
      case 'cancelled':
        waiter?.finish(new DOMException('本地模拟请求已取消', 'AbortError'));
        break;
      case 'response':
        if (!waiter) return;
        if (data.ok) waiter.finish(null, data.result);
        else waiter.finish(Object.assign(new Error(data.error), { status: data.status }));
        break;
      case 'archive-conflict':
      case 'archive-saved':
      case 'persistence-warning': onArchiveEvent(data); break;
      case 'snapshot': onSnapshot(data.frame); break;
      case 'archive': onArchive?.(data.snapshot); break;
      case 'error':
        if (data.fatal) fail(new Error(data.error));
        else waiter?.finish(new Error(data.error));
        break;
    }
  }

  async function launch(metadata) {
    try {
      if (typeof WorkerImpl !== 'function') throw new Error('当前环境不支持本地模拟 Worker');
      const active = new WorkerImpl(workerUrl, { type: 'module' });
      worker = active;
      active.onmessage = event => { if (worker === active) onMessage(event); };
      active.onerror = event => {
        if (worker !== active) return;
        event.preventDefault?.();
        fail(new Error(event.message || '本地模拟 Worker 运行失败'));
      };
      active.onmessageerror = () => {
        if (worker === active) fail(new Error('无法读取本地模拟 Worker 消息'));
      };
      return await request({
        type: 'init', namespace, emptyLibrary, remoteMeta,
        emitArchive: typeof onArchive === 'function', ...metadata,
        startTier: startTier ?? metadata?.startTier,
        startSalvage: startSalvage ?? metadata?.startSalvage,
      }, { timeout: initTimeoutMs });
    } catch (error) {
      // 已由消息或超时处理的错误只向启动调用者继续传递。
      if (worker || serial === 0) fail(error);
      throw error;
    }
  }

  function rpc(message, options) {
    if (!ready || stopPromise) return Promise.reject(new Error('本地模拟未运行'));
    return request(message, options);
  }

  return {
    start({ namespace: scope = namespace, sessionId, legacyFallbackNamespace, cloudUnavailable,
      startTier: presetTier, startSalvage: presetSalvage } = {}) {
      if (stopPromise) return Promise.reject(new Error('本地模拟已停止'));
      return startPromise ??= launch({
        namespace: scope, sessionId, legacyFallbackNamespace, cloudUnavailable,
        ...(presetTier !== undefined ? { startTier: presetTier } : {}),
        ...(presetSalvage !== undefined ? { startSalvage: presetSalvage } : {}),
      });
    },
    discard() { terminate(new Error('本地存档已在其他窗口更新')); },
    getState: cursor => rpc({ type: 'state', cursor }),
    action: (name, data, meta, { signal } = {}) => rpc({ type: 'action', action: name, data, meta }, { signal }),
    prepareResearch: data => rpc({ type: 'prepare-research', data }),
    reserveResearch: payload => rpc({ ...payload, type: 'reserve-research' }),
    syncRemote: payload => rpc({ ...payload, type: 'sync-remote' }),
    exportArchive: () => rpc({ type: 'export-archive' }),
    exportBackup: () => rpc({ type: 'export-backup' }),
    importBackup: bundle => rpc({ type: 'import-backup', bundle }),
    observeRevision: rev => rpc({ type: 'observe-revision', rev }),
    flushSave: () => rpc({ type: 'flush-save' }),
    stop() {
      return stopPromise ??= (async () => {
        try {
          if (worker) return await request({ type: 'stop' }, { timeout: 10000 });
          return { saved: false, persisted: false };
        } catch (error) {
          // 超时或失联时无法证明最后一次提交成功。
          return { saved: false, persisted: false, error: error.message };
        } finally {
          terminate(new Error('本地模拟已停止'));
        }
      })();
    },
  };
}
