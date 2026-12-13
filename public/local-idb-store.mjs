const schemaVersion = 1;
const storeNames = ['profile', 'worlds', 'meta'];
const worldKeys = new Set(['id', 'snapshot', 'rev', 'updatedAt', 'storageKey', 'namespace']);
const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const isNonnegative = value => Number.isFinite(value) && value >= 0;

/** 筛除世界记录的保留字段，避免扩展元数据覆盖或暴露内部键。 */
function worldExtras(meta) {
  return Object.fromEntries(Object.entries(meta ?? {}).filter(([key]) => !worldKeys.has(key)));
}

/** 创建独立命名空间的存档，并在 IndexedDB 失效时继续使用内存镜像。 */
export function createLocalIdbStore({
  dbName = 'ashwood-local-sim',
  namespace = 'default',
  indexedDBImpl = globalThis.indexedDB,
} = {}) {
  const scope = JSON.stringify(namespace);
  const prefix = scope + ':';
  const profileKey = prefix;
  const mirror = Object.fromEntries(storeNames.map(name => [name, new Map()]));
  let db;
  let degradedReason = null;
  let queue = Promise.resolve();

  /** 串行维护连接与镜像，即使一次调用失败也继续处理后续调用。 */
  function enqueue(action) {
    const next = queue.then(action);
    queue = next.catch(() => {});
    return next;
  }

  /** 仅关闭本实例的连接，保留已读取和值已接收的记录。 */
  function degrade(error) {
    degradedReason = typeof error === 'string' ? error : error?.name || 'indexedDB_error';
    db?.close();
    db = null;
  }

  /** 首次使用时探活并读取整个命名空间，供后续事务失败时恢复。 */
  async function initialize() {
    if (db !== undefined) return;
    if (typeof indexedDBImpl?.open !== 'function') {
      degrade('indexedDB_unavailable');
      return;
    }
    try {
      db = await new Promise((resolve, reject) => {
        const request = indexedDBImpl.open(dbName, schemaVersion);
        let blocked = false;
        request.onblocked = () => {
          blocked = true;
          reject('indexedDB_blocked');
        };
        request.onerror = () => reject(request.error);
        request.onupgradeneeded = () => {
          if (blocked) {
            request.transaction.abort();
            return;
          }
          for (const name of storeNames) {
            if (!request.result.objectStoreNames.contains(name)) {
              request.result.createObjectStore(name, { keyPath: 'storageKey' });
            }
          }
        };
        request.onsuccess = () => {
          if (blocked) request.result.close();
          else resolve(request.result);
        };
      });
      db.onversionchange = () => degrade('indexedDB_versionchange');
      await transact(storeNames, 'readonly', null, () => []);
    } catch (error) {
      degrade(error);
    }
  }

  /** 在同一事务中读取并修改记录，所有写请求都在读取事件中同步提交。 */
  function transact(names, mode, key, apply) {
    return new Promise((resolve, reject) => {
      const tx = db.transaction(names, mode);
      tx.oncomplete = () => resolve();
      tx.onerror = event => reject(tx.error ?? event.target.error);
      tx.onabort = () => reject(tx.error);
      let pending = names.length;
      // 分号紧邻冒号，用半开区间查询当前命名空间的全部键。
      const range = key === null ? globalThis.IDBKeyRange?.bound(prefix, scope + ';', false, true) : undefined;
      for (const name of names) {
        const store = tx.objectStore(name);
        const request = key === null ? store.getAll(range) : store.get(key);
        request.onsuccess = () => {
          try {
            const records = mirror[name];
            if (key === null) {
              records.clear();
              for (const row of request.result) {
                if (row.storageKey.startsWith(prefix)) records.set(row.storageKey, row.value);
              }
            } else if (request.result === undefined) {
              records.delete(key);
            } else {
              records.set(key, request.result.value);
            }
            if (--pending !== 0) return;
            for (const { name, storageKey, row } of apply()) {
              const target = tx.objectStore(name);
              if (row) target.put(row);
              else target.delete(storageKey);
            }
          } catch (error) {
            reject(error);
            tx.abort();
          }
        };
      }
    });
  }

  /** 先应用到镜像，再提交事务。事务失败时保留同一次操作的结果。 */
  function run(names, mode, key, action, report = false) {
    return enqueue(async () => {
      await initialize();
      let applied = false;
      let result;
      function apply() {
        const changes = [];
        const put = (name, storageKey, value) => {
          mirror[name].set(storageKey, value);
          changes.push({ name, storageKey, row: { storageKey, value } });
        };
        const remove = (name, storageKey) => {
          const existed = mirror[name].delete(storageKey);
          if (existed) changes.push({ name, storageKey });
          return existed;
        };
        result = action(put, remove);
        applied = true;
        return changes;
      }
      if (db) {
        try {
          await transact(names, mode, key, apply);
        } catch (error) {
          degrade(error);
        }
      }
      if (!applied) apply();
      if (report) return { ...result, persisted: Boolean(db) && !result?.conflict, backend: db ? 'idb' : 'memory', degradedReason };
      return structuredClone(result);
    });
  }

  const read = (name, key) => run([name], 'readonly', key, () => mirror[name].get(key) ?? null);
  const write = (name, key, value, report = false) => run([name], 'readwrite', key, put => {
    put(name, key, value);
    return report ? { ok: true } : value;
  }, report);

  /** 裸快照属于旧格式，第一次校验写入从零号修订开始。 */
  function snapshotRecord(value) {
    if (isRecord(value) && Object.hasOwn(value, 'snapshot') && Number.isSafeInteger(value.rev)) return value;
    return { snapshot: value ?? null, rev: 0, writerId: null };
  }

  function checkRevision(key, expectedRev) {
    const existing = snapshotRecord(mirror.meta.get(prefix + key));
    if (expectedRev == null || expectedRev === existing.rev) return null;
    return { ok: false, conflict: true, currentRev: existing.rev, currentWriterId: existing.writerId ?? null };
  }

  /** 主快照与附属数据共用一次事务和修订校验。 */
  function putSnapshot(put, key, snapshot, writerId) {
    const rev = snapshotRecord(mirror.meta.get(prefix + key)).rev + 1;
    put('meta', prefix + key, { snapshot, rev, writerId, updatedAt: Date.now() });
    return { ok: true, rev, conflict: false };
  }

  /** 跨命名空间仅复制旧档。归属键独立于可导入、清空的玩家元数据。 */
  async function tryClaimLegacyDefault({ sessionId, snapshotKey, legacyFallbackNamespace = 'default' }) {
    if (!sessionId || namespace !== 'session:' + sessionId || legacyFallbackNamespace !== 'default') return false;
    return enqueue(async () => {
      await initialize();
      if (!db) return false;
      const legacy = JSON.stringify('default') + ':';
      const claimKey = 'legacy-default-owner';
      const fields = [snapshotKey, 'blueprintPool', 'pendingBlueprintWorlds', 'blueprintReceipts', 'preMigrationSnapshot', 'cloudArchiveBackup'];
      let claimed = false;
      try {
        await new Promise((resolve, reject) => {
          const tx = db.transaction(['meta'], 'readwrite');
          const store = tx.objectStore('meta');
          tx.oncomplete = resolve;
          tx.onabort = tx.onerror = () => reject(tx.error);
          const target = store.get(prefix + snapshotKey);
          const owner = store.get(claimKey);
          const sources = fields.map(key => store.get(legacy + key));
          sources.at(-1).onsuccess = () => {
            if (target.result || owner.result || !sources[0].result?.value) return;
            for (const [index, source] of sources.entries()) {
              if (source.result) store.put({ storageKey: prefix + fields[index], value: source.result.value });
            }
            store.put({ storageKey: claimKey, value: sessionId });
            claimed = true;
          };
        });
      } catch (error) {
        degrade(error);
        return false;
      }
      return claimed;
    });
  }

  function worldKey(id) {
    if (typeof id !== 'string') throw new TypeError('世界编号必须为字符串');
    return prefix + id;
  }

  function sortedWorlds() {
    return [...mirror.worlds.values()].sort((a, b) => b.updatedAt - a.updatedAt
      || (a.id < b.id ? -1 : Number(a.id > b.id)));
  }

  function clearNamespace(remove) {
    for (const name of storeNames) {
      for (const key of mirror[name].keys()) remove(name, key);
    }
  }

  return {
    async getProfile() { return read('profile', profileKey); },
    async saveProfile(profile) { return write('profile', profileKey, structuredClone(profile)); },
    async getWorld(id) { return read('worlds', worldKey(id)); },
    async saveWorld(id, snapshot, meta = {}) {
      const key = worldKey(id);
      const input = structuredClone({ snapshot, rev: meta?.rev, extras: worldExtras(meta) });
      return run(['worlds'], 'readwrite', key, put => {
        const rev = isNonnegative(input.rev) ? input.rev : (mirror.worlds.get(key)?.rev ?? 0) + 1;
        const world = { ...input.extras, id, snapshot: input.snapshot, rev, updatedAt: Date.now() };
        put('worlds', key, world);
        return world;
      });
    },
    async deleteWorld(id) {
      const key = worldKey(id);
      return run(['worlds'], 'readwrite', key, (_, remove) => remove('worlds', key));
    },
    async listWorlds() { return run(['worlds'], 'readonly', null, sortedWorlds); },
    async getMeta(key) {
      const value = await read('meta', prefix + key);
      return key === 'memoryStoreSnapshot' ? snapshotRecord(value).snapshot : value;
    },
    async getSnapshot(key) { return snapshotRecord(await read('meta', prefix + key)).snapshot; },
    async getSnapshotRecord(key) { return snapshotRecord(await read('meta', prefix + key)); },
    tryClaimLegacyDefault,
    async markMigrationPending() {
      return run(['meta'], 'readwrite', prefix + 'cloudMigrated', put => {
        if (!mirror.meta.get(prefix + 'cloudMigrated')) put('meta', prefix + 'cloudMigrationPending', true);
        return { ok: true };
      }, true);
    },
    async saveSnapshotChecked(key, value, { expectedRev = null, writerId = null, blueprintPool, pendingBlueprintWorlds, blueprintReceipts } = {}) {
      const snapshot = structuredClone(value);
      return run(['meta'], 'readwrite', prefix + key, put => {
        const conflict = checkRevision(key, expectedRev);
        if (conflict) return conflict;
        if (pendingBlueprintWorlds !== undefined) put('meta', prefix + 'pendingBlueprintWorlds', pendingBlueprintWorlds);
        if (blueprintReceipts !== undefined) put('meta', prefix + 'blueprintReceipts', blueprintReceipts);
        if (blueprintPool !== undefined) put('meta', prefix + 'blueprintPool', blueprintPool);
        return putSnapshot(put, key, snapshot, writerId);
      }, true);
    },
    async commitMigration({ preMigrationKey = 'preMigrationSnapshot', preMigrationValue, snapshotKey,
      snapshotValue, expectedRev = null, writerId = null, migratedKey = 'cloudMigrated', pendingKey = 'cloudMigrationPending' }) {
      return run(['meta'], 'readwrite', null, (put, remove) => {
        const conflict = checkRevision(snapshotKey, expectedRev);
        if (conflict) return conflict;
        if (preMigrationValue != null) put('meta', prefix + preMigrationKey, preMigrationValue);
        const result = putSnapshot(put, snapshotKey, snapshotValue, writerId);
        put('meta', prefix + migratedKey, true);
        remove('meta', prefix + pendingKey);
        return result;
      }, true);
    },
    async setMeta(key, value, { report = false } = {}) { return write('meta', prefix + key, structuredClone(value), report); },
    async exportAll() {
      return run(storeNames, 'readonly', null, () => ({
        schemaVersion,
        dbName,
        namespace,
        exportedAt: Date.now(),
        profile: mirror.profile.get(profileKey) ?? null,
        worlds: sortedWorlds(),
        meta: Object.fromEntries([...mirror.meta].map(([key, value]) =>
          [key.slice(prefix.length), key === prefix + 'memoryStoreSnapshot' ? snapshotRecord(value).snapshot : value])),
      }));
    },
    /** 先验证并复制整个备份，再原子恢复到当前命名空间。 */
    async importAll(bundle, { clear = true, snapshotKey, expectedRev, writerId } = {}) {
      if (!isRecord(bundle) || bundle.schemaVersion !== schemaVersion || !Object.hasOwn(bundle, 'profile')
          || !Array.isArray(bundle.worlds) || !isRecord(bundle.meta)) {
        throw new TypeError('本地存档备份格式无效');
      }
      const imported = structuredClone(bundle);
      const worlds = new Map();
      for (const world of imported.worlds) {
        if (!isRecord(world) || typeof world.id !== 'string' || worlds.has(world.id)
            || !Object.hasOwn(world, 'snapshot') || !isNonnegative(world.rev) || !isNonnegative(world.updatedAt)) {
          throw new TypeError('本地存档中的世界记录无效');
        }
        const { id, snapshot, rev, updatedAt } = world;
        worlds.set(id, { ...worldExtras(world), id, snapshot, rev, updatedAt });
      }
      return run(storeNames, 'readwrite', null, (put, remove) => {
        const conflict = snapshotKey && checkRevision(snapshotKey, expectedRev);
        if (conflict) return conflict;
        const rev = snapshotKey && snapshotRecord(mirror.meta.get(prefix + snapshotKey)).rev + 1;
        if (clear) clearNamespace(remove);
        if (imported.profile === null) remove('profile', profileKey);
        else put('profile', profileKey, imported.profile);
        for (const [id, world] of worlds) put('worlds', worldKey(id), world);
        for (const [key, value] of Object.entries(imported.meta)) put('meta', prefix + key, value);
        if (snapshotKey) {
          const snapshot = snapshotRecord(imported.meta[snapshotKey]).snapshot;
          put('meta', prefix + snapshotKey, { snapshot, rev, writerId, updatedAt: Date.now() });
          return { ok: true, rev };
        }
      }, Boolean(snapshotKey));
    },
    async clear() { return run(storeNames, 'readwrite', null, (_, remove) => clearNamespace(remove)); },
    async close() {
      return enqueue(() => {
        if (!db) return;
        db.close();
        db = undefined;
      });
    },
    async status() {
      return enqueue(async () => {
        await initialize();
        return { backend: db ? 'idb' : 'memory', degradedReason };
      });
    },
  };
}

/** 合并连续存档，按提交顺序执行，并允许单次失败后继续写入。 */
export function createDebouncedSaver(saveFn, { delayMs = 800, maxWaitMs = 4000 } = {}) {
  let payload;
  let pending = false;
  let delayTimer;
  let maxTimer;
  let queue = Promise.resolve();

  function clearTimers() {
    clearTimeout(delayTimer);
    clearTimeout(maxTimer);
    delayTimer = maxTimer = undefined;
  }

  function submit() {
    clearTimers();
    if (!pending) return queue;
    const current = payload;
    pending = false;
    payload = undefined;
    queue = queue.catch(() => {}).then(() => saveFn(current));
    return queue;
  }

  /** 显式刷新也等待写入期间新调度的负载，避免退出前遗留计时器。 */
  async function flush() {
    let batch;
    let result;
    do {
      batch = submit();
      result = await batch;
    } while (pending || batch !== queue);
    return result;
  }

  function onTimer() {
    // 定时触发没有调用方等待，显式处理拒绝以免产生未捕获异常。
    submit().catch(() => {});
  }

  return {
    schedule(value) {
      payload = value;
      pending = true;
      clearTimeout(delayTimer);
      delayTimer = setTimeout(onTimer, delayMs);
      if (maxTimer === undefined && maxWaitMs > 0) maxTimer = setTimeout(onTimer, maxWaitMs);
    },
    flush,
    cancel() {
      clearTimers();
      pending = false;
      payload = undefined;
    },
  };
}
