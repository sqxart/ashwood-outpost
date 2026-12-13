import { keyAt } from './chunk-key.mjs';
import { randomUUID } from './crypto-compat.mjs';
import { GENERATOR_VERSION, GENERATOR_VERSION_V2, GENERATOR_VERSION_V3, GENERATOR_VERSION_V4 } from './generator.mjs';

const GENERATOR_VERSIONS = [GENERATOR_VERSION, GENERATOR_VERSION_V2, GENERATOR_VERSION_V3, GENERATOR_VERSION_V4];
const WORLD_COLLECTIONS = ['entities', 'chunks', 'chunkGens', 'blueprints', 'visits', 'skillRemovals'];
const emptyCounts = () => ({ destroyed: 0, beacons: 0, kills: 0 });
const compareKeys = (a, b) => a < b ? -1 : a > b ? 1 : 0;

function entityCounter(entity) {
  if (entity.kind === 'crate' && entity.hp === 0) return 'destroyed';
  if (entity.kind === 'beacon' && entity.active) return 'beacons';
  if ((entity.kind === 'rusher' || entity.kind === 'ranger') && entity.hp === 0) return 'kills';
  return null;
}

function parseModifiers(raw) {
  if (!raw) return null;
  const value = JSON.parse(raw);
  return Array.isArray(value?.traits) ? { traits: value.traits.filter(trait => typeof trait === 'string') } : null;
}

function selectJson(rows, keys, read) {
  const result = new Map();
  for (const key of keys ?? []) if (rows?.has(key)) result.set(key, read(rows.get(key)));
  return result;
}

/** 账本对外只暴露有限金额和文本，历史备份走同一转换。 */
function ledgerRow(row) {
  const amount = value => {
    const number = typeof value === 'number' || typeof value === 'string' ? Number(value) : 0;
    return Number.isFinite(number) ? number : 0;
  };
  const string = value => {
    try { return String(value ?? ''); } catch { return ''; }
  };
  return { seq: Number.isSafeInteger(row?.seq) ? row.seq : 0, at: string(row?.at), kind: string(row?.kind), rp: amount(row?.rp),
    salvage: amount(row?.salvage), note: string(row?.note) };
}

/** 将存档行保留为 JSON 文本，与 SQLite 的读写和变更检测一致。 */
export class MemoryStore {
  filename = ':memory:';
  db = null;
  committed = null;
  txBaselines = null;
  txInvalidated = null;
  baselines = new Map();
  savedLocation = null;

  #open = true;
  #state = {
    worlds: new Map(),
    entities: new Map(),
    chunks: new Map(),
    chunkGens: new Map(),
    blueprints: new Map(),
    visits: new Map(),
    skillRemovals: new Map(),
    metadata: new Map(),
    sessionWorldId: null,
    profileState: null,
    ledger: [],
    nextLedgerSeq: 1,
  };

  get isOpen() { return this.#open; }
  get isTransaction() { return this.committed !== null; }

  #undo = null;

  #set(map, key, value) {
    if (this.#undo) {
      const existed = map.has(key), previous = map.get(key);
      this.#undo.push(() => existed ? map.set(key, previous) : map.delete(key));
    }
    map.set(key, value);
  }

  #delete(map, key) {
    if (!map?.has(key)) return;
    if (this.#undo) {
      const value = map.get(key);
      // 保留后继位置，回滚删除时恢复备份的原始迭代顺序。
      const keys = map.keys();
      for (const current of keys) if (current === key) break;
      const next = keys.next();
      this.#undo.push(() => {
        map.set(key, value);
        if (next.done) return;
        const tail = map.keys();
        for (const current of tail) if (current === next.value) break;
        const reorder = [next.value, ...tail];
        for (const after of reorder) {
          if (after === key) break;
          const item = map.get(after);
          map.delete(after);
          map.set(after, item);
        }
      });
    }
    map.delete(key);
  }

  #assign(object, key, value) {
    if (this.#undo) {
      const existed = Object.hasOwn(object, key), previous = object[key];
      this.#undo.push(() => {
        if (existed) object[key] = previous;
        else delete object[key];
      });
    }
    object[key] = value;
  }

  #worldRows(collection, worldId, create = false) {
    const worlds = this.#state[collection];
    if (create && !worlds.has(worldId)) this.#set(worlds, worldId, new Map());
    return worlds.get(worldId);
  }

  transaction(fn) {
    if (this.isTransaction) return fn();
    const undo = this.#undo = [];
    const baselines = this.baselines, savedLocation = this.savedLocation;
    const publish = this.committed = [];
    this.txBaselines = new Map();
    this.txInvalidated = new Set();
    let result;
    try {
      result = fn();
    } catch (error) {
      for (let i = undo.length - 1; i >= 0; i--) undo[i]();
      this.baselines = baselines;
      this.savedLocation = savedLocation;
      throw error;
    } finally {
      this.#undo = null;
      this.committed = null;
      this.txBaselines = null;
      this.txInvalidated = null;
    }
    for (const apply of publish) apply();
    return result;
  }

  createWorld(id, name, seed, kind = 'persistent', version = GENERATOR_VERSION, worldModifiers = null) {
    if (kind === 'persistent' && (typeof id !== 'string' || !/^[A-Za-z0-9_-]{1,32}$/.test(id) || /^(T[1-5]|R|ABYSS)$/.test(id))) {
      throw new Error('世界编号须为 1 至 32 位字母、数字、下划线或短横线，试炼和行动编号已保留');
    }
    if (this.#state.worlds.has(id)) throw new Error(`世界 ${id} 已存在`);
    if (!String(seed || '').trim()) throw new Error('请输入种子');
    if (!GENERATOR_VERSIONS.includes(version)) throw new Error(`不支持的世界生成版本：${version}`);
    const now = new Date().toISOString();
    this.#set(this.#state.worlds, id, {
      id, name: String(name || id).slice(0, 30), seed: String(seed).slice(0, 64), version,
      state: kind === 'persistent' ? JSON.stringify({ worldInstanceId: randomUUID() }) : '{}',
      kind, blueprint_json: null, blueprint_rev: 1, created_at: now, updated_at: now,
      world_modifiers: worldModifiers ? JSON.stringify(worldModifiers) : null,
    });
  }

  resetWorld(id) {
    this.transaction(() => {
      for (const collection of WORLD_COLLECTIONS) this.#delete(this.#state[collection], id);
      this.#delete(this.#state.worlds, id);
      if (this.session() === id) {
        this.#assign(this.#state, 'sessionWorldId', null);
        this.committed.push(() => { this.savedLocation = null; });
      }
      this.invalidateBaseline(id);
    });
  }

  clearAbyssRoom() {
    for (const collection of ['entities', 'chunks', 'visits', 'chunkGens']) this.#delete(this.#state[collection], 'ABYSS');
    this.invalidateBaseline('ABYSS');
  }

  world(id) {
    const row = this.#state.worlds.get(id);
    return row ? { ...row, state: JSON.parse(row.state), worldModifiers: parseModifiers(row.world_modifiers) } : null;
  }

  worlds() {
    return [...this.#state.worlds.values()]
      .filter(row => row.kind === 'persistent')
      .sort((a, b) => compareKeys(a.created_at ?? '', b.created_at ?? '') || compareKeys(a.id, b.id))
      .map(({ id, name, seed, version, created_at, updated_at, world_modifiers }) => ({
        id, name, seed, version, created_at, updated_at, world_modifiers,
        visited: this.#worldRows('visits', id)?.size ?? 0,
        worldModifiers: parseModifiers(world_modifiers), ...this.counts(id),
      }));
  }

  #countEntities(id) {
    const counts = emptyCounts();
    for (const row of this.#worldRows('entities', id)?.values() ?? []) {
      const key = entityCounter(JSON.parse(row.state));
      if (key) counts[key]++;
    }
    return counts;
  }

  counts(id) {
    const baseline = !this.isTransaction && this.baselines.get(id);
    return baseline ? { ...baseline.counts } : this.#countEntities(id);
  }

  session() { return this.#state.sessionWorldId; }
  getMetadata(key) { return this.#state.metadata.get(key); }
  setMetadata(key, value) { this.#set(this.#state.metadata, key, value); }
  library() { return JSON.parse(this.#state.metadata.get('library') ?? 'null'); }
  saveLibrary(library) { this.#set(this.#state.metadata, 'library', JSON.stringify(library)); }

  entity(worldId, id) {
    const row = this.#worldRows('entities', worldId)?.get(id);
    return row ? JSON.parse(row.state) : null;
  }

  entityJsonByIds(worldId, ids) {
    return selectJson(this.#worldRows('entities', worldId), ids, row => row.state);
  }

  chunkJsonByKeys(worldId, keys) {
    return selectJson(this.#worldRows('chunks', worldId), keys, state => state);
  }

  entitiesByIds(worldId, ids) {
    const entities = this.entityJsonByIds(worldId, ids);
    for (const [id, state] of entities) entities.set(id, JSON.parse(state));
    return entities;
  }

  entities(worldId, key) {
    const matches = [];
    for (const row of this.#worldRows('entities', worldId)?.values() ?? []) {
      if (row.key === key) matches.push(JSON.parse(row.state));
    }
    return matches;
  }

  chunk(worldId, key) {
    return JSON.parse(this.#worldRows('chunks', worldId)?.get(key) ?? 'null');
  }

  getChunkGen(worldId, key) {
    const row = this.#worldRows('chunkGens', worldId)?.get(key);
    return row ? { ...row } : null;
  }

  /** 已有区块继续使用首次绑定的生成器和蓝图修订。 */
  setChunkGen(worldId, key, generatorVersion, blueprintRev) {
    const rows = this.#worldRows('chunkGens', worldId, true);
    if (!rows.has(key)) this.#set(rows, key, { generator_version: generatorVersion, blueprint_rev: blueprintRev });
    return this.getChunkGen(worldId, key);
  }

  listChunkGens(worldId) {
    return [...(this.#worldRows('chunkGens', worldId) ?? [])]
      .sort(([a], [b]) => compareKeys(a, b)).map(([key, row]) => ({ key, ...row }));
  }

  getWorldBlueprint(worldId, rev = null) {
    const world = this.#state.worlds.get(worldId);
    if (!world) return null;
    const wanted = rev ?? world.blueprint_rev;
    const rows = this.#worldRows('blueprints', worldId);
    const raw = rows?.has(wanted) ? rows.get(wanted) : wanted === 1 && world.blueprint_rev === 1 ? world.blueprint_json : null;
    return raw === null ? null : JSON.parse(raw);
  }

  setWorldBlueprint(worldId, jsonOrRev, maybeRev) {
    return typeof jsonOrRev === 'number'
      ? this.saveWorldBlueprintRevision(worldId, maybeRev, jsonOrRev)
      : this.saveWorldBlueprintRevision(worldId, jsonOrRev, maybeRev);
  }

  saveWorldBlueprintRevision(worldId, blueprint, targetRev = null) {
    const value = typeof blueprint === 'string' ? JSON.parse(blueprint) : blueprint;
    const json = value == null ? null : JSON.stringify(value);
    return this.transaction(() => {
      const world = this.#state.worlds.get(worldId);
      if (!world) throw new Error('世界尚未创建');
      const chunks = this.#worldRows('chunkGens', worldId);
      const saved = this.#worldRows('blueprints', worldId, true);
      let latest = Math.max(1, world.blueprint_rev);
      for (const row of chunks?.values() ?? []) latest = Math.max(latest, row.blueprint_rev ?? 1);
      for (const rev of saved.keys()) latest = Math.max(latest, rev);
      const next = targetRev ?? latest + 1;
      const fresh = next === 1 && world.blueprint_rev === 1 && !saved.size && !chunks?.size;
      if (!Number.isSafeInteger(next) || (!fresh && next <= latest)) throw new Error(`蓝图修订号已占用或无效：${next}`);
      if (!fresh && !saved.has(1)) this.#set(saved, 1, world.blueprint_rev === 1 ? world.blueprint_json : null);
      this.#set(saved, next, json);
      this.#assign(world, 'blueprint_rev', next);
      this.#assign(world, 'blueprint_json', json);
      return next;
    });
  }

  visit(id, key) {
    const visits = this.#worldRows('visits', id, true);
    if (visits.has(key)) return false;
    this.#set(visits, key, true);
    return true;
  }

  invalidateBaseline(id) {
    this.txBaselines?.delete(id);
    this.txInvalidated?.add(id);
    if (this.committed) this.committed.push(() => this.baselines.delete(id));
    else this.baselines.delete(id);
  }

  liveCounts(id, entities, counts) {
    const baseline = !this.isTransaction && this.baselines.get(id);
    const saved = this.#worldRows('entities', id);
    for (const entity of entities) {
      const { id: entityId } = entity;
      const raw = saved?.get(entityId)?.state ?? null;
      const before = baseline?.counters.has(entityId)
        ? baseline.counters.get(entityId) : raw && entityCounter(JSON.parse(raw));
      if (baseline && !baseline.entities.has(entityId)) {
        baseline.entities.set(entityId, raw);
        baseline.counters.set(entityId, before);
      }
      const after = entityCounter(entity);
      if (before) counts[before]--;
      if (after) counts[after]++;
    }
    if (baseline?.entities.size > 512) this.pruneBaseline(id);
  }

  markSkillRemoval(id) {
    for (const worldId of this.#state.worlds.keys()) this.#set(this.#worldRows('skillRemovals', worldId, true), id, true);
  }

  pendingSkillRemovals(worldId) {
    return [...(this.#worldRows('skillRemovals', worldId)?.keys() ?? [])].sort(compareKeys);
  }

  finishSkillRemoval(worldId, id) {
    this.#delete(this.#worldRows('skillRemovals', worldId), id);
  }

  cleanSkillRows(id, worldId, clean) {
    this.transaction(() => {
      const searched = JSON.stringify(id).slice(1, -1);
      const world = this.#state.worlds.get(worldId);
      const chunks = this.#worldRows('chunks', worldId);
      const entities = this.#worldRows('entities', worldId);
      const update = (key, raw, isEntity, save) => {
        if (!raw.includes(searched)) return;
        const value = clean(JSON.parse(raw), isEntity);
        const json = JSON.stringify(value);
        if (json === raw) return;
        if (value === null) this.#delete(entities, key);
        else save(json);
        this.invalidateBaseline(worldId);
      };
      if (world) update(worldId, world.state, false, json => this.#assign(world, 'state', json));
      for (const [key, state] of chunks ?? []) update(key, state, false, json => this.#set(chunks, key, json));
      for (const [key, row] of entities ?? []) update(key, row.state, true, json => this.#assign(row, 'state', json));
    });
  }

  checkpointBaseline(id) {
    return {
      worldStateJson: this.#state.worlds.get(id)?.state,
      entities: new Map(), chunks: new Map(),
      counts: this.#countEntities(id), counters: new Map(),
    };
  }

  pruneBaseline(worldId, residentEntityIds = null, residentChunkKeys = null, { maxEntities = 512, maxChunks = 64 } = {}) {
    if (this.isTransaction) return;
    const baseline = this.baselines.get(worldId);
    if (!baseline) return;
    const prune = (rows, resident, limit, counters) => {
      const keep = resident === null || resident instanceof Set ? resident : new Set(resident);
      for (const key of rows.keys()) {
        if (keep && !keep.has(key)) {
          rows.delete(key);
          counters?.delete(key);
        }
      }
      for (const key of rows.keys()) {
        if (rows.size <= limit) break;
        rows.delete(key);
        counters?.delete(key);
      }
    };
    prune(baseline.entities, residentEntityIds, maxEntities, baseline.counters);
    prune(baseline.chunks, residentChunkKeys, maxChunks);
  }

  checkpoint(world, state, entities, chunks, location = world?.id ?? null, deletedEntityIds = []) {
    const locationChanged = location !== this.session();
    if (!world) {
      if (!locationChanged) return false;
      this.transaction(() => {
        this.#assign(this.#state, 'sessionWorldId', location);
        this.committed.push(() => { this.savedLocation = location; });
      });
      return true;
    }

    const id = world.id, row = this.#state.worlds.get(id);
    const json = JSON.stringify(state), worldChanged = json !== row?.state;
    const savedEntities = this.#worldRows('entities', id);
    const savedChunks = this.#worldRows('chunks', id);
    const entityStates = new Map(), chunkStates = new Map();
    const entityChanges = new Map(), chunkChanges = new Map();
    for (const entity of entities) {
      const { nav, ...durable } = entity;
      const entityId = entity.id;
      const raw = JSON.stringify(durable);
      entityStates.set(entityId, { raw, counter: entityCounter(entity) });
      if (savedEntities?.get(entityId)?.state !== raw) entityChanges.set(entityId, { key: keyAt(entity), state: raw });
      else entityChanges.delete(entityId);
    }
    for (const entityId of deletedEntityIds ?? []) {
      if (!entityStates.has(entityId) && savedEntities?.has(entityId)) entityChanges.set(entityId, null);
    }
    for (const [key, chunk] of chunks) {
      const raw = JSON.stringify(chunk);
      chunkStates.set(key, raw);
      if (savedChunks?.get(key) !== raw) chunkChanges.set(key, raw);
    }

    // 事务内直接读取暂存行，基线和会话位置在最外层提交后更新。
    const baseline = this.txBaselines?.get(id) ?? (!this.txInvalidated?.has(id) ? this.baselines.get(id) : null)
      ?? this.checkpointBaseline(id);
    this.txBaselines?.set(id, baseline);
    const changed = Boolean(worldChanged || entityChanges.size || chunkChanges.size || locationChanged);
    const publish = () => {
      baseline.worldStateJson = json;
      for (const [entityId, { raw, counter }] of entityStates) {
        if (entityChanges.has(entityId)) baseline.entities.delete(entityId);
        baseline.entities.set(entityId, raw);
        baseline.counters.set(entityId, counter);
      }
      for (const [entityId, row] of entityChanges) {
        if (row === null) {
          baseline.entities.delete(entityId);
          baseline.counters.delete(entityId);
        }
      }
      for (const [key, raw] of chunkStates) {
        if (chunkChanges.has(key)) baseline.chunks.delete(key);
        baseline.chunks.set(key, raw);
      }
      this.baselines.set(id, baseline);
      this.pruneBaseline(id, entityStates.keys(), chunkStates.keys());
      this.savedLocation = location;
    };
    if (!changed) {
      if (!this.isTransaction) publish();
      return false;
    }

    this.transaction(() => {
      if (row) {
        this.#assign(row, 'updated_at', new Date().toISOString());
        if (worldChanged) this.#assign(row, 'state', json);
      }
      const countsDelta = emptyCounts();
      for (const [entityId, row] of entityChanges) {
        const previous = savedEntities?.get(entityId);
        const before = previous && entityCounter(JSON.parse(previous.state));
        if (before) countsDelta[before]--;
        if (row === null) this.#delete(savedEntities, entityId);
        else {
          const after = entityStates.get(entityId).counter;
          if (after) countsDelta[after]++;
          this.#set(this.#worldRows('entities', id, true), entityId, row);
        }
      }
      for (const [key, raw] of chunkChanges) this.#set(this.#worldRows('chunks', id, true), key, raw);
      if (locationChanged) this.#assign(this.#state, 'sessionWorldId', location);
      this.committed.push(() => {
        for (const key of Object.keys(countsDelta)) baseline.counts[key] += countsDelta[key];
        publish();
      });
    });
    return true;
  }

  close() { this.#open = false; }
  ensureProfileStorage() { /* 档案集合随内存存储实例初始化。 */ }
  getProfileState() { return JSON.parse(this.#state.profileState); }
  saveProfileState(state) { this.#assign(this.#state, 'profileState', JSON.stringify(state)); }
  worldCount() { return this.#state.worlds.size; }

  appendLedger({ at, kind, rp, salvage, note }) {
    const state = this.#state, seq = state.nextLedgerSeq;
    const row = ledgerRow({ seq, at, kind, rp, salvage, note });
    this.#undo?.push(() => { state.ledger.pop(); state.nextLedgerSeq = seq; });
    state.ledger.push(row);
    state.nextLedgerSeq++;
  }

  listLedger(limit = 20) {
    const rows = this.#state.ledger;
    const start = limit < 0 ? 0 : Math.max(0, rows.length - limit);
    return rows.slice(start).reverse().map(ledgerRow);
  }

  listDormantCastRows(worldId) {
    const rows = [];
    const chunks = this.#worldRows('chunks', worldId);
    for (const key of [...(chunks?.keys() ?? [])].sort(compareKeys)) {
      const state = chunks.get(key);
      if (state.includes('"castId":') || state.includes('"caster":')) rows.push({ key, state, entity: 0 });
    }
    const entities = [...(this.#worldRows('entities', worldId)?.values() ?? [])];
    for (const { key, state } of entities.sort((a, b) => compareKeys(a.key, b.key))) {
      if (state.includes('"castId":')) rows.push({ key, state, entity: 1 });
    }
    return rows;
  }

  /** 快照只包含持久状态，行缓存可在载入后由实际数据重建。 */
  exportSnapshot() {
    const { worlds, metadata, sessionWorldId, profileState, ledger, nextLedgerSeq } = this.#state;
    const snapshot = { version: 1, worlds: [...worlds], metadata: [...metadata], sessionWorldId, profileState, ledger, nextLedgerSeq };
    for (const collection of WORLD_COLLECTIONS) {
      snapshot[collection] = [...this.#state[collection]].map(([id, rows]) => [id, [...rows]]);
    }
    return structuredClone(snapshot);
  }

  importSnapshot(snapshot) {
    if (snapshot?.version !== 1) throw new Error('不支持的内存存档版本');
    const data = structuredClone(snapshot);
    const { sessionWorldId, profileState, ledger, nextLedgerSeq } = data;
    const state = { worlds: new Map(data.worlds), metadata: new Map(data.metadata), sessionWorldId, profileState, ledger: ledger.map(ledgerRow), nextLedgerSeq };
    for (const collection of WORLD_COLLECTIONS) {
      state[collection] = new Map(data[collection].map(([id, rows]) => [id, new Map(rows)]));
    }
    const previous = this.#state;
    this.#undo?.push(() => { this.#state = previous; });
    this.#state = state;
    const reset = () => {
      this.baselines = new Map();
      this.savedLocation = sessionWorldId;
    };
    if (this.committed) {
      this.txBaselines.clear();
      this.txInvalidated = new Set(this.baselines.keys());
      this.committed.push(reset);
    } else reset();
  }

  static fromSnapshot(snapshot) {
    const store = new MemoryStore();
    store.importSnapshot(snapshot);
    return store;
  }
}
