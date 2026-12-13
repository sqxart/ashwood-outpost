import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createDebouncedSaver, createLocalIdbStore } from '../public/local-idb-store.mjs';

/** 模拟异步请求和事务提交，仅将成功事务写回共享数据库。 */
class FakeIndexedDB {
  databases = new Map();
  openFailure;
  throwOnOpen;
  blocked = false;
  writeFailure;

  open(name, version) {
    if (this.throwOnOpen) throw this.throwOnOpen;
    const request = {};
    queueMicrotask(() => {
      if (this.blocked) return request.onblocked();
      if (this.openFailure) {
        request.error = this.openFailure;
        return request.onerror();
      }
      let database = this.databases.get(name);
      const upgrade = !database;
      if (upgrade) {
        assert.equal(version, 1);
        database = { stores: new Map(), tail: Promise.resolve() };
        this.databases.set(name, database);
      }
      request.result = {
        objectStoreNames: { contains: store => database.stores.has(store) },
        createObjectStore: (store, { keyPath }) => {
          assert.equal(keyPath, 'storageKey');
          database.stores.set(store, new Map());
        },
        transaction: (names, mode) => {
          if (closed) throw new DOMException('连接已关闭', 'InvalidStateError');
          return this.transaction(database, names, mode);
        },
        close: () => { closed = true; },
      };
      let closed = false;
      if (upgrade) request.onupgradeneeded();
      request.onsuccess();
    });
    return request;
  }

  transaction(database, names, mode) {
    const operations = [];
    let stores;
    let done;
    let finished = false;
    const ready = database.tail;
    database.tail = new Promise(resolve => { done = resolve; });
    function enqueue(run, write = false) {
      const request = {};
      operations.push({ run, request, write });
      return request;
    }
    function finish() {
      finished = true;
      done();
    }
    const tx = {
      error: null,
      objectStore: name => ({
        get: key => enqueue(() => stores.get(name).get(key)),
        getAll: () => enqueue(() => [...stores.get(name).values()]),
        put: row => enqueue(() => stores.get(name).set(row.storageKey, row), true),
        delete: key => enqueue(() => stores.get(name).delete(key), true),
      }),
      abort: () => {
        finish();
        tx.onabort();
      },
    };
    ready.then(() => {
      stores = new Map(names.map(name => [name, new Map(database.stores.get(name))]));
      for (const { run, request, write } of operations) {
        if (finished) return;
        if (write) {
          assert.equal(mode, 'readwrite');
          if (this.writeFailure) {
            const { name, abortOnly } = this.writeFailure;
            this.writeFailure = null;
            tx.error = new DOMException('模拟写入故障', name);
            if (!abortOnly) tx.onerror({ target: { error: tx.error } });
            tx.abort();
            return;
          }
          run();
        } else {
          request.result = structuredClone(run());
        }
        request.onsuccess?.();
      }
      if (finished) return;
      if (mode === 'readwrite') {
        for (const [name, records] of stores) database.stores.set(name, structuredClone(records));
      }
      finish();
      tx.oncomplete();
    });
    return tx;
  }
}

test('档案、世界和元数据支持完整读写、排序与清理', async t => {
  const store = createLocalIdbStore({ indexedDBImpl: new FakeIndexedDB() });
  t.after(() => store.close());
  assert.deepEqual(await store.status(), { backend: 'idb', degradedReason: null });
  assert.equal(await store.getProfile(), null);
  assert.equal(await store.getWorld('a'), null);
  assert.equal(await store.deleteWorld('missing'), false);
  const profile = { player: { level: 1 } };
  const savedProfile = await store.saveProfile(profile);
  profile.player.level = 2;
  savedProfile.player.level = 3;
  assert.deepEqual(await store.getProfile(), { player: { level: 1 } });

  const now = t.mock.method(Date, 'now', () => 100);
  const snapshot = { tick: 1 };
  const first = await store.saveWorld('b', snapshot, {
    label: { name: '前哨' }, id: '覆盖', snapshot: null, updatedAt: 999, storageKey: '内部键', namespace: '其他',
  });
  assert.deepEqual(first, { id: 'b', snapshot: { tick: 1 }, rev: 1, updatedAt: 100, label: { name: '前哨' } });
  snapshot.tick = 2;
  first.label.name = '修改';
  assert.equal((await store.getWorld('b')).snapshot.tick, 1);
  assert.equal((await store.getWorld('b')).label.name, '前哨');
  now.mock.mockImplementation(() => 200);
  assert.deepEqual(await store.saveWorld('b', snapshot), { id: 'b', snapshot, rev: 2, updatedAt: 200 });
  assert.equal((await store.saveWorld('a', {}, { rev: 0 })).rev, 0);
  assert.equal((await store.saveWorld('a', {}, { rev: '99' })).rev, 1);
  now.mock.mockImplementation(() => 150);
  await store.saveWorld('z', {});
  assert.deepEqual((await store.listWorlds()).map(world => world.id), ['a', 'b', 'z']);
  assert.equal(await store.deleteWorld('b'), true);
  assert.equal(await store.getWorld('b'), null);

  for (const [key, value] of Object.entries({ flag: false, count: 0, label: '' })) {
    assert.equal(await store.setMeta(key, value), value);
    assert.equal(await store.getMeta(key), value);
  }
  const meta = { nested: { value: 1 } };
  const savedMeta = await store.setMeta('object', meta);
  savedMeta.nested.value = 2;
  meta.nested.value = 3;
  assert.deepEqual(await store.getMeta('object'), { nested: { value: 1 } });
  assert.equal(await store.getMeta('missing'), null);
  await store.clear();
  assert.equal(await store.getProfile(), null);
  assert.deepEqual(await store.listWorlds(), []);
  assert.deepEqual((await store.exportAll()).meta, {});
});

test('跨实例恢复，同世界的并发写入在事务内分配版本', async t => {
  const options = { dbName: 'reopen', namespace: 'slot', indexedDBImpl: new FakeIndexedDB() };
  const first = createLocalIdbStore(options);
  await first.saveProfile({ level: 2 });
  const saved = await first.saveWorld('a', { turn: 1 }, { rev: 7 });
  await first.setMeta('enabled', false);
  await first.close();

  const second = createLocalIdbStore(options);
  const third = createLocalIdbStore(options);
  t.after(async () => {
    await second.close();
    await third.close();
  });
  assert.equal((await second.status()).backend, 'idb');
  assert.deepEqual(await second.getProfile(), { level: 2 });
  assert.deepEqual(await second.getWorld('a'), saved);
  assert.equal(await second.getMeta('enabled'), false);
  const writes = await Promise.all([second.saveWorld('a', { turn: 2 }), third.saveWorld('a', { turn: 3 })]);
  assert.deepEqual(writes.map(world => world.rev).sort(), [8, 9]);
  assert.equal((await second.getWorld('a')).rev, 9);
});

test('备份还原保留版本时间和扩展字段，并在导入前拒绝无效备份', async t => {
  const indexedDBImpl = new FakeIndexedDB();
  const source = createLocalIdbStore({ indexedDBImpl, namespace: 'source' });
  const target = createLocalIdbStore({ indexedDBImpl, namespace: 'target' });
  t.after(async () => {
    await source.close();
    await target.close();
  });
  await source.saveProfile({ level: 4 });
  const world = await source.saveWorld('a', { step: 10 }, { rev: 12, label: '前哨' });
  await source.setMeta('flag', false);
  await source.setMeta('__proto__', { safe: true });
  await target.saveWorld('old', { step: 1 });
  await target.setMeta('old', true);
  const bundle = await source.exportAll();
  assert.equal(bundle.schemaVersion, 1);
  assert.equal(bundle.dbName, 'ashwood-local-sim');
  assert.equal(bundle.namespace, 'source');
  assert.ok(bundle.exportedAt >= world.updatedAt);
  assert.deepEqual(bundle.worlds, [world]);
  assert.deepEqual(bundle.meta, { flag: false, ['__proto__']: { safe: true } });
  await assert.rejects(target.importAll({ ...bundle, worlds: [world, world] }), TypeError);
  assert.equal(await target.getMeta('old'), true);
  await target.importAll(bundle, { clear: false });
  assert.equal(await target.getMeta('old'), true);
  await target.importAll(bundle);
  const restored = await target.exportAll();
  assert.deepEqual(restored.profile, bundle.profile);
  assert.deepEqual(restored.worlds, bundle.worlds);
  assert.deepEqual(restored.meta, bundle.meta);
  assert.equal(await target.getWorld('old'), null);
  assert.deepEqual(await source.getWorld('a'), world);
});

test('同库命名空间的同键记录及清空操作互相隔离', async t => {
  const indexedDBImpl = new FakeIndexedDB();
  const a = createLocalIdbStore({ indexedDBImpl, namespace: 'ns-a' });
  const b = createLocalIdbStore({ indexedDBImpl, namespace: 'ns-b' });
  t.after(async () => {
    await a.close();
    await b.close();
  });
  for (const [store, value] of [[a, 'a'], [b, 'b']]) {
    await store.saveWorld('same', { value });
    await store.saveProfile({ value });
    await store.setMeta('same', value);
  }
  assert.deepEqual((await a.listWorlds()).map(world => world.snapshot.value), ['a']);
  assert.deepEqual((await b.listWorlds()).map(world => world.snapshot.value), ['b']);
  await a.clear();
  assert.equal(await a.getWorld('same'), null);
  assert.equal(await a.getProfile(), null);
  assert.equal(await a.getMeta('same'), null);
  assert.deepEqual((await b.getWorld('same')).snapshot, { value: 'b' });
  assert.deepEqual(await b.getProfile(), { value: 'b' });
  assert.equal(await b.getMeta('same'), 'b');
  await a.saveProfile({ value: 'a2' });
  await b.clear();
  assert.deepEqual(await a.getProfile(), { value: 'a2' });
});

test('缺失、同步异常、异步拒绝和阻塞均可降级并继续读写', async () => {
  const securityError = new DOMException('模拟隐私模式', 'SecurityError');
  const blocked = new FakeIndexedDB();
  blocked.blocked = true;
  const denied = new FakeIndexedDB();
  denied.openFailure = securityError;
  const throws = new FakeIndexedDB();
  throws.throwOnOpen = securityError;
  for (const [indexedDBImpl, degradedReason] of [
    [undefined, 'indexedDB_unavailable'], [{}, 'indexedDB_unavailable'],
    [denied, 'SecurityError'], [throws, 'SecurityError'], [blocked, 'indexedDB_blocked'],
  ]) {
    const store = createLocalIdbStore({ indexedDBImpl });
    assert.deepEqual(await store.status(), { backend: 'memory', degradedReason });
    await store.saveProfile({ level: 2 });
    await store.saveWorld('local', { tick: 3 });
    await store.setMeta('flag', false);
    assert.deepEqual(await store.getProfile(), { level: 2 });
    assert.equal((await store.getWorld('local')).snapshot.tick, 3);
    assert.equal(await store.getMeta('flag'), false);
    await store.close();
  }
});

test('磁盘配额异常与事务中止保留原有记录及当次写入', async t => {
  for (const failure of [
    { name: 'QuotaExceededError' }, { name: 'UnknownError', abortOnly: true },
  ]) {
    const options = { indexedDBImpl: new FakeIndexedDB() };
    const source = createLocalIdbStore(options);
    t.after(() => source.close());
    await source.saveWorld('old', { tick: 1 });
    await source.saveProfile({ level: 5 });
    await source.setMeta('old', 0);
    await source.close();

    const store = createLocalIdbStore(options);
    t.after(() => store.close());
    assert.equal((await store.status()).backend, 'idb');
    options.indexedDBImpl.writeFailure = failure;
    assert.equal((await store.saveWorld('new', { tick: 2 })).rev, 1);
    assert.deepEqual(await store.status(), { backend: 'memory', degradedReason: failure.name });
    assert.deepEqual((await store.listWorlds()).map(world => world.id).sort(), ['new', 'old']);
    assert.deepEqual(await store.getProfile(), { level: 5 });
    assert.equal(await store.getMeta('old'), 0);
    assert.equal((await store.saveWorld('new', { tick: 3 })).rev, 2);
    assert.equal((await store.getWorld('new')).snapshot.tick, 3);
    assert.equal(await source.getWorld('new'), null);
  }
});

test('防抖只合并最新负载，并支持立即提交和取消', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const saved = [];
  const saver = createDebouncedSaver(value => saved.push(value), { delayMs: 100, maxWaitMs: 1000 });
  for (let value = 0; value < 5; value++) {
    saver.schedule(value);
    t.mock.timers.tick(20);
  }
  assert.deepEqual(saved, []);
  t.mock.timers.tick(80);
  await saver.flush();
  assert.deepEqual(saved, [4]);
  saver.schedule(5);
  await saver.flush();
  assert.deepEqual(saved, [4, 5]);
  saver.schedule(6);
  saver.cancel();
  t.mock.timers.tick(1000);
  await saver.flush();
  assert.deepEqual(saved, [4, 5]);
});

test('持续调度达到最大等待时间时强制提交', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const saved = [];
  const saver = createDebouncedSaver(value => saved.push(value), { delayMs: 100, maxWaitMs: 250 });
  for (let value = 0; value < 5; value++) {
    saver.schedule(value);
    t.mock.timers.tick(50);
  }
  await Promise.resolve();
  await Promise.resolve();
  assert.deepEqual(saved, [4]);
  saver.schedule(5);
  t.mock.timers.tick(100);
  await saver.flush();
  assert.deepEqual(saved, [4, 5]);
});

test('慢写入严格串行，失败后队列仍可继续提交', async () => {
  const events = [];
  const gate = Promise.withResolvers();
  const started = Promise.withResolvers();
  const saver = createDebouncedSaver(async value => {
    events.push('start ' + value);
    if (value === 1) {
      started.resolve();
      await gate.promise;
      events.push('fail 1');
      throw new Error('模拟存档失败');
    }
    events.push('end ' + value);
  });
  saver.schedule(1);
  const first = assert.rejects(saver.flush(), /模拟存档失败/);
  await started.promise;
  saver.schedule(2);
  const second = saver.flush();
  saver.schedule(3);
  const third = saver.flush();
  assert.deepEqual(events, ['start 1']);
  gate.resolve();
  await Promise.all([first, second, third]);
  assert.deepEqual(events, ['start 1', 'fail 1', 'start 2', 'end 2', 'start 3', 'end 3']);
});

test('显式刷新等待慢写入期间调度的最新负载', async () => {
  const gate = Promise.withResolvers();
  const started = Promise.withResolvers();
  const saved = [];
  const saver = createDebouncedSaver(async value => {
    if (value === 1) {
      started.resolve();
      await gate.promise;
    }
    saved.push(value);
  });
  saver.schedule(1);
  const flushed = saver.flush();
  await started.promise;
  saver.schedule(2);
  saver.schedule(3);
  gate.resolve();
  await flushed;
  assert.deepEqual(saved, [1, 3]);
});

test('旧裸档并发更新仅一方成功，过期写者也无法迁移或导入覆盖新档', async t => {
  const options = { indexedDBImpl: new FakeIndexedDB() };
  const a = createLocalIdbStore(options), b = createLocalIdbStore(options);
  t.after(() => Promise.all([a.close(), b.close()]));
  const key = 'memoryStoreSnapshot';
  await a.setMeta(key, { step: 0 });
  const backup = await a.exportAll();
  const [first, second] = await Promise.all([a, b].map((store, i) =>
    store.saveSnapshotChecked(key, { step: i + 1 }, { expectedRev: 0, writerId: '页' + i })));
  assert.equal(first.rev, 1);
  assert.equal(first.persisted, true);
  assert.deepEqual(second, { ok: false, conflict: true, currentRev: 1, currentWriterId: '页0',
    persisted: false, backend: 'idb', degradedReason: null });
  assert.equal((await b.importAll(backup, { snapshotKey: key, expectedRev: 0 })).conflict, true);
  assert.equal((await b.commitMigration({ snapshotKey: key, snapshotValue: {}, expectedRev: 0 })).conflict, true);
  assert.deepEqual((await b.exportAll()).meta, { [key]: { step: 1 } });
});

test('迁移的备份、主档和标记同事务提交，配额失败只改变内存镜像', async t => {
  const indexedDBImpl = new FakeIndexedDB();
  const store = createLocalIdbStore({ indexedDBImpl });
  const disk = createLocalIdbStore({ indexedDBImpl });
  t.after(() => Promise.all([store.close(), disk.close()]));
  const key = 'memoryStoreSnapshot';
  await store.setMeta(key, { step: 1 });
  await store.markMigrationPending();
  indexedDBImpl.writeFailure = { name: 'QuotaExceededError' };
  const values = { snapshotKey: key, snapshotValue: { step: 2 }, preMigrationValue: { step: 1 }, expectedRev: 0 };
  const result = await store.commitMigration(values);
  assert.equal(result.persisted, false);
  assert.equal(result.backend, 'memory');
  assert.equal(result.degradedReason, 'QuotaExceededError');
  assert.deepEqual((await disk.exportAll()).meta, { cloudMigrationPending: true, [key]: { step: 1 } });
  assert.equal((await disk.commitMigration(values)).persisted, true);
  assert.deepEqual((await disk.exportAll()).meta, { cloudMigrated: true, preMigrationSnapshot: { step: 1 }, [key]: { step: 2 } });
});

test('两个会话同时认领 default 只交付一次，源档保留原件', async t => {
  const indexedDBImpl = new FakeIndexedDB();
  const open = namespace => createLocalIdbStore({ indexedDBImpl, namespace });
  const source = open('default'), a = open('session:a'), b = open('session:b');
  t.after(() => Promise.all([source.close(), a.close(), b.close()]));
  const key = 'memoryStoreSnapshot';
  await source.setMeta(key, { step: 12 });
  await source.setMeta('blueprintPool', [{ id: 'old' }]);
  const claims = await Promise.all([a, b].map((store, i) =>
    store.tryClaimLegacyDefault({ sessionId: i ? 'b' : 'a', snapshotKey: key })));
  assert.deepEqual(claims, [true, false]);
  assert.deepEqual((await source.exportAll()).meta, (await a.exportAll()).meta);
  assert.deepEqual((await b.exportAll()).meta, {});
});
