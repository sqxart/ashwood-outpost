import { loadBrowserQuickJS } from './quickjs-browser-loader.mjs';
import { createLocalIdbStore, createDebouncedSaver } from './local-idb-store.mjs';
import { createLocalSimEngine, createArchivePersistence } from './local-sim-core.mjs';
const tickMs = 1000 / 30;
const snapshotMetaKey = 'memoryStoreSnapshot';
const LEGACY_FIXTURE_SPELL_IDS = new Set([
  'generated-6177fa70-d119-495b-b5ec-3d8203675fea',
  'legacy-1a129fef-670e-4d75-8529-c96b1b41d663',
  'generated-e670d814-49e8-4f19-bd31-f6dee890a526',
  'legacy-d3914144-6803-42e4-90f7-116676568589',
  'legacy-b08fe7ab-be0f-431d-81a6-34aa66f17477',
  'legacy-b1a5ea26-0e8e-466b-989a-1907ac0767d4',
  'legacy-368047cf-2a6d-4be2-82d8-d0c861cc08f2',
]);
const immediateActions = new Set([
  'save', 'camp', 'upgrade', 'difficulty', 'weapon', 'companion-kind', 'equip', 'unequip', 'equip-chip',
  'delete-skill', 'adopt-manual', 'abyss-boon', 'abyss-boon-reroll', 'overclock', 'relic-choose',
  'relic-equip', 'relic-set', 'station-revert', 'create', 'delete-world', 'enter',
  'spell-share', 'spell-refactor', 'prune-lineage', 'trial-spell', 'event-choice', 'skip-trials', 'claim-captured-spell',
]);
let simDepsPromise;
let archiveTouched = false;
let hasStoredSnapshot = false;
let hasPendingSave = false;
let poolRevision = 0, savedPoolRevision = 0;
let pendingBlueprintWorlds = [], blueprintReceipts = [];
let engine, idbStore, persistence, options, remoteMeta;
let timer = null, nextTickAt, nextArchiveAt, emitArchive = false;
let requests = Promise.resolve(), stopping = false;
const queued = new Set();

const errorMessage = error => error?.message ?? String(error);

function loadSimDeps() {
  return simDepsPromise ??= (async () => {
    if (typeof globalThis.__ashwoodSimDepsLoader === 'function') {
      return await globalThis.__ashwoodSimDepsLoader();
    }

    // 生成器首次求值时读取 Node 标记，以加载 V4 试炼庭院。
    let generator;
    const shimmed = typeof globalThis.process === 'undefined';
    if (shimmed) globalThis.process = { versions: { node: 'browser-sim' } };
    try {
      generator = await import('/sim/src/generator.mjs');
    } finally {
      if (shimmed) delete globalThis.process;
    }

    // 其余模块在原有浏览器环境中求值。
    const [ability, trialMod, spellShareMod, manuals, world, store, snapshots, missions, evolution, economy, rootWorld] = await Promise.all([
      import('/sim/ability.mjs'),
      import('/sim/trial.mjs'),
      import('/sim/src/spell-share.mjs'),
      import('/sim/src/trial-manuals.mjs'),
      import('/sim/src/world.mjs'),
      import('/sim/src/memory-store.mjs'),
      import('/sim/src/snapshot-encoder.mjs'),
      import('/sim/src/missions.mjs'),
      import('/sim/src/station-evolution.mjs'),
      import('/sim/src/economy.mjs'),
      import('/sim/world.mjs'),
    ]);
    return {
      registerWorldSystems: world.registerWorldSystems,
      StreamingWorld: world.StreamingWorld,
      MemoryStore: store.MemoryStore,
      encodeSnapshot: snapshots.encodeSnapshot,
      findSnapshot: snapshots.findSnapshot,
      snapshotGeneration: snapshots.snapshotGeneration,
      initAbilityRuntime: ability.initAbilityRuntime,
      prepareAbilityRuntime: ability.prepareAbilityRuntime,
      compileCheckAbility: ability.compileCheckAbility,
      runWorkshopRangeTrial: trialMod.runWorkshopRangeTrial,
      trialAbility: trialMod.trialAbility,
      normalizeSharedSpell: spellShareMod.normalizeSharedSpell,
      setWorldFixtures: world.setWorldFixtures,
      setTrialManuals: manuals.setTrialManuals,
      isMission: missions.isMission,
      GENERATOR_VERSION_V4: generator.GENERATOR_VERSION_V4,
      revertLocalStationProtocol: evolution.revertLocalStationProtocol,
      canResearch: economy.canResearch,
      spellTier: economy.spellTier,
      resolveSkillElement: rootWorld.resolveSkillElement,
    };
  })();
}

async function loadFixture(name) {
  const response = await fetch(`/sim/fixtures/${name}.json`);
  if (!response.ok) throw new Error(`读取模拟夹具 ${name} 失败（${response.status}）`);
  return response.json();
}

/** 防抖期间只标脏，真正提交时再取同一时刻的存档、目标映射和蓝图池。 */
function scheduleArchive(poolChanged = false) {
  if (persistence.lastSaveStatus()?.conflict) return;
  if (poolChanged) poolRevision++;
  archiveTouched = true;
  hasPendingSave = true;
  persistence.schedule(() => {
    const revision = poolRevision, snapshot = engine.exportArchive();
    return { snapshot,
      blueprintPool: revision !== savedPoolRevision ? engine.exportBlueprintPool() : undefined,
      deliveryMeta: { pendingBlueprintWorlds: [...pendingBlueprintWorlds], blueprintReceipts: [...blueprintReceipts] },
      saved() {
        hasPendingSave = false;
        savedPoolRevision = revision;
        if (emitArchive) self.postMessage({ type: 'archive', snapshot });
      },
    };
  });
  nextArchiveAt = performance.now() + 5000;
}

function syncStatus() {
  return { pendingReservationIds: engine.pendingReservationIds(), pendingBlueprintWorlds, blueprintReceipts,
    lastResearchVersion: engine.lastResearchVersion };
}

function stopTicks() {
  clearTimeout(timer);
  timer = null;
}

function runTicks() {
  const now = performance.now();
  try {
    for (let step = 0; step < 3 && nextTickAt <= now; step++) {
      const frame = engine.tick();
      if (frame) self.postMessage({ type: 'snapshot', frame });
      nextTickAt += tickMs;
    }
    // 追赶达到上限时跳过积压时隙，保持之后的截止时刻在同一节拍上。
    if (nextTickAt <= now) nextTickAt += (Math.floor((now - nextTickAt) / tickMs) + 1) * tickMs;
    if (engine.inDurableWorld && now >= nextArchiveAt) scheduleArchive();
    timer = setTimeout(runTicks, Math.max(0, nextTickAt - performance.now()));
  } catch (error) {
    stopTicks();
    self.postMessage({ type: 'error', fatal: true, error: errorMessage(error) });
  }
}

function startTicks() {
  if (stopping) return;
  const now = performance.now();
  nextTickAt = now + tickMs;
  nextArchiveAt = now + 5000;
  timer = setTimeout(runTicks, tickMs);
}

function inspectSnapshotForMigration(snapshot, seedSpells) {
  if (!snapshot) return { played: false, canCleanLibrary: false };
  const meta = new Map(Array.isArray(snapshot.metadata) ? snapshot.metadata : []);
  let library = null;
  try { library = JSON.parse(meta.get('library') ?? 'null'); } catch {}
  let profile = null;
  try { profile = JSON.parse(snapshot.profileState ?? 'null'); } catch {}
  const hasLegacyFixtures = Array.isArray(library) && library.some(skill => LEGACY_FIXTURE_SPELL_IDS.has(skill?.id));
  const seedIds = new Set(seedSpells.map(skill => skill.id));
  const hasCustomNonLegacySpell = Array.isArray(library)
    && library.some(skill => skill?.id && !LEGACY_FIXTURE_SPELL_IDS.has(skill.id) && !seedIds.has(skill.id));
  const played = hasCustomNonLegacySpell || profile?.tier > 0 || profile?.sparkAwakened
    || Object.values(profile?.trials ?? {}).some(trial => trial?.cleared)
    || snapshot.worlds?.length > 0 || snapshot.visits?.length > 0
    || snapshot.ledger?.some(row => row.kind !== 'create')
    || (profile?.weapon && profile.weapon !== 'balanced')
    || (profile?.difficulty && profile.difficulty !== 'standard' && profile.difficulty !== 'hazard');
  return { played, canCleanLibrary: hasLegacyFixtures && !played };
}

function cleanLegacySeedLibrary(snapshot, seedSpells) {
  const cleaned = { ...snapshot };
  const meta = new Map(Array.isArray(cleaned.metadata) ? cleaned.metadata : []);
  meta.set('library', JSON.stringify(seedSpells));
  cleaned.metadata = [...meta];
  if (cleaned.profileState) {
    try {
      const profile = JSON.parse(cleaned.profileState);
      const defaults = { q: seedSpells[0]?.id ?? null, e: seedSpells[1]?.id ?? null };
      if (profile.equipped == null) profile.equipped = defaults;
      else for (const [slot, id] of Object.entries(profile.equipped)) {
        if (LEGACY_FIXTURE_SPELL_IDS.has(id)) profile.equipped[slot] = defaults[slot] ?? null;
      }
      cleaned.profileState = JSON.stringify(profile);
    } catch {}
  }
  return cleaned;
}

/** 迁移请求有独立截止时间，网络故障留给下次启动重试。 */
async function fetchCloudArchive(expectedSessionId) {
  let timer;
  try {
    let signal;
    if (globalThis.AbortSignal?.timeout) signal = AbortSignal.timeout(4000);
    else {
      const controller = new AbortController();
      signal = controller.signal;
      timer = setTimeout(() => controller.abort(), 4000);
    }
    const query = expectedSessionId ? '?expectedSessionId=' + encodeURIComponent(expectedSessionId) : '';
    const response = await fetch('/api/session/archive' + query, { cache: 'no-store', signal });
    if (!response?.ok) return null;
    const data = await response.json();
    if (expectedSessionId && data?.sessionId !== expectedSessionId) return null;
    return data?.hasArchive === false || (data?.hasArchive === true && data.snapshot) ? data : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/** 云端和备份共用真实快照格式，空对象不能触发新建档案。 */
function requireSnapshot(value) {
  const lists = ['worlds', 'metadata', 'ledger', 'entities', 'chunks', 'chunkGens', 'blueprints', 'visits', 'skillRemovals'];
  if (value?.version !== 1 || !lists.every(key => Array.isArray(value[key]))
      || !Number.isSafeInteger(value.nextLedgerSeq) || value.nextLedgerSeq < 1
      || !(value.profileState === null || typeof value.profileState === 'string')) {
    throw new Error('本地存档快照格式无效');
  }
  if (value.profileState !== null) {
    const profile = JSON.parse(value.profileState);
    if (!profile || typeof profile !== 'object' || Array.isArray(profile)) throw new Error('本地存档的角色档案无效');
  }
  return value;
}

function reportSave(status) {
  if (status.conflict) {
    stopTicks();
    self.postMessage({ type: 'archive-conflict', ...status });
  }
  else if (!status.persisted) self.postMessage({ type: 'persistence-warning', ...status });
  else {
    hasStoredSnapshot = true;
    self.postMessage({ type: 'archive-saved', rev: status.rev });
  }
}

/** 在请求队列内验证并提交云档。玩家已经开始操作时只保留云档副本。 */
async function finishMigration(local, archive, snapshot, initOptions, simDeps) {
  if (stopping || engine !== local || persistence.lastSaveStatus()?.conflict) return;
  if (!archive) {
    await idbStore.markMigrationPending();
    return;
  }
  const info = inspectSnapshotForMigration(snapshot, initOptions.fixtures.seedSpells);
  const preserve = archiveTouched || local.sceneChanged || info.played;
  const candidate = archive.hasArchive ? archive.snapshot
    : info.canCleanLibrary && !preserve ? cleanLegacySeedLibrary(snapshot, initOptions.fixtures.seedSpells) : null;
  let probe, frame;
  stopTicks();
  try {
    if (candidate) {
      probe = createLocalSimEngine(simDeps, options);
      probe.init({ ...initOptions, remoteMeta, snapshot: requireSnapshot(candidate) });
      frame = probe.buildStreamFrame({ force: true });
      if (!frame) throw new Error('迁移存档未生成有效画面');
    }
    if (!(await persistence.flushSafe())) return;
    const replace = candidate && !preserve;
    const status = await persistence.commitMigration({
      snapshotValue: replace ? candidate : local.exportArchive(),
      preMigrationKey: preserve && archive.hasArchive ? 'cloudArchiveBackup' : 'preMigrationSnapshot',
      preMigrationValue: preserve && archive.hasArchive ? candidate : replace ? snapshot : null,
    });
    if (status.ok && replace) {
      local.dispose();
      engine = probe;
      probe = null;
      self.postMessage({ type: 'snapshot', frame });
    }
  } catch {
    await idbStore.markMigrationPending();
  } finally {
    probe?.dispose();
    if (!persistence.lastSaveStatus()?.conflict) startTicks();
  }
}

async function initialize(msg) {
  if (engine) throw new Error('本地模拟已初始化');
  emitArchive = msg.emitArchive === true;
  idbStore = createLocalIdbStore({ namespace: msg.namespace || 'default' });
  persistence = createArchivePersistence(idbStore, { createDebouncedSaver, snapshotMetaKey, onSave: reportSave });
  const localData = async () => {
    if (msg.legacyFallbackNamespace && msg.snapshot === undefined) {
      await idbStore.tryClaimLegacyDefault({ sessionId: msg.sessionId, snapshotKey: snapshotMetaKey,
        legacyFallbackNamespace: msg.legacyFallbackNamespace });
    }
    return Promise.all([persistence.load(), idbStore.getMeta('blueprintPool'), idbStore.getMeta('cloudMigrated'),
      idbStore.getMeta('pendingBlueprintWorlds'), idbStore.getMeta('blueprintReceipts')]);
  };
  const [simDeps, quickjs, seedSpells, trialManuals, [stored, blueprintPool, migrated, targets, receipts]] = await Promise.all([
    loadSimDeps(), loadBrowserQuickJS({ baseUrl: '/sim/vendor/quickjs' }),
    loadFixture('seed-spells'), loadFixture('trial-manuals'), localData(),
  ]);
  options = { startTier: msg.startTier, startSalvage: msg.startSalvage, emptyLibrary: msg.emptyLibrary };
  remoteMeta = msg.remoteMeta ?? {};
  const local = createLocalSimEngine(simDeps, options);
  const snapshot = msg.snapshot === undefined ? stored : msg.snapshot;
  hasStoredSnapshot = stored !== null;
  const initOptions = { fixtures: { library: seedSpells, seedSpells, trialManuals }, quickjs, remoteMeta, blueprintPool };
  try {
    local.init({ ...initOptions, snapshot });
    const state = local.getState().data;
    engine = local;
    pendingBlueprintWorlds = targets ?? [];
    blueprintReceipts = receipts ?? [];
    Object.assign(state, syncStatus());
    startTicks();
    self.postMessage({ ...syncStatus(), type: 'ready', requestId: msg.requestId, state, generation: simDeps.snapshotGeneration });
    if (!migrated && msg.snapshot === undefined) {
      const cloud = msg.cloudUnavailable ? Promise.resolve(null) : fetchCloudArchive(msg.sessionId);
      void cloud.then(archive => {
        requests = requests.then(() => finishMigration(local, archive, snapshot, initOptions, simDeps));
      });
    }
    const backend = await idbStore.status();
    if (backend.backend === 'memory') reportSave({ ...backend, persisted: false });
  } catch (error) {
    stopTicks();
    local.dispose();
    engine = null;
    await idbStore.close();
    throw error;
  }
}

/** 旧目标按词条交付，较新目标还携带世界实例编号。先验证再改动原档。 */
function backupDeliveryMeta(meta) {
  const list = key => Object.hasOwn(meta, key) ? meta[key] : [];
  const text = value => typeof value === 'string' && value.trim().length > 0;
  const targets = list('pendingBlueprintWorlds'), receipts = list('blueprintReceipts');
  if (!Array.isArray(targets) || !Array.isArray(receipts)
      || !Array.from(targets).every(item => item && text(item.worldId) && text(item.prompt)
        && (!Object.hasOwn(item, 'targetId') || text(item.targetId)))
      || !Array.from(receipts).every(text)) throw new Error('备份的蓝图交付记录无效');
  if (Object.hasOwn(meta,'blueprintPool') && (!Array.isArray(meta.blueprintPool)
      || !Array.from(meta.blueprintPool).every(item => item && text(item.id)))) throw new Error('备份的蓝图池无效');
  return { pendingBlueprintWorlds: targets, blueprintReceipts: receipts };
}

async function importBackup(bundle) {
  const snapshot = requireSnapshot(bundle?.meta?.[snapshotMetaKey]);
  bundle = { ...bundle, meta: { ...bundle.meta, ...backupDeliveryMeta(bundle.meta) } };
  const replacement = createLocalSimEngine(await loadSimDeps(), options);
  const wasRunning = timer !== null;
  stopTicks();
  let frame;
  try {
    // 先验证模拟存档能恢复，再替换命名空间中的持久数据。
    replacement.init({
      snapshot,
      blueprintPool: Array.isArray(bundle?.meta?.blueprintPool) ? bundle.meta.blueprintPool : [],
      remoteMeta,
    });
    frame = replacement.buildStreamFrame({ force: true });
    if (!frame) throw new Error('备份存档未生成有效画面');
    await flushArchive();
    await persistence.importBackup(bundle);
  } catch (error) {
    replacement.dispose();
    if (wasRunning && !persistence.lastSaveStatus()?.conflict) startTicks();
    throw error;
  }
  engine.dispose();
  engine = replacement;
  archiveTouched = false;
  hasPendingSave = false;
  if (persistence.lastSaveStatus()?.persisted) hasStoredSnapshot = true;
  pendingBlueprintWorlds = bundle.meta.pendingBlueprintWorlds ?? [];
  blueprintReceipts = bundle.meta.blueprintReceipts ?? [];
  savedPoolRevision = poolRevision;
  self.postMessage({ type: 'snapshot', frame });
  startTicks();
  return { state: frame, ...persistence.lastSaveStatus() };
}

async function flushArchive({ returnConflict = false } = {}) {
  const ok = await persistence.flushSafe();
  const status = persistence.lastSaveStatus() ?? { ok, ...(await idbStore.status()) };
  if (status.conflict && returnConflict) return status;
  if (status.conflict) throw Object.assign(new Error('本地存档已在其他窗口更新'), { status: 409 });
  if (!ok) throw Object.assign(new Error('本地存档写入失败'), { status: 503 });
  return status;
}

/** 离页和停机均以同一份最终检查点和持久后端的提交结果为准。 */
async function flushCheckpoint() {
  const inRange = engine.inWorld && !engine.inDurableWorld;
  const { archiveDirty } = await engine.handleAction('save');
  if (archiveDirty || (!inRange && (archiveTouched || !persistence.lastSaveStatus()))) scheduleArchive();
  const status = await flushArchive({ returnConflict: true });
  const persisted = status.persisted ?? (status.backend === 'idb' && hasStoredSnapshot);
  return { ...status, persisted, saved: persisted };
}

async function syncRemote(msg) {
  const meta = msg.remoteMeta ?? msg;
  const fields = {};
  for (const key of ['research', 'researchVersion', 'blueprintForge']) {
    if (Object.hasOwn(meta, key)) fields[key] = meta[key];
  }
  const stale = Number.isSafeInteger(fields.researchVersion) && fields.researchVersion < engine.lastResearchVersion;
  if (stale) { delete fields.research; delete fields.researchVersion; }
  engine.setRemoteMeta(fields);
  Object.assign(remoteMeta, fields);
  let dirty = engine.reconcileRemoteResearch(fields.research, fields.researchVersion,
    { full: msg.researchFull === true, eligibleIds: msg.eligibleIds });
  let poolChanged = false;
  const result = {};
  if (msg.refundReservationId) dirty = engine.refundLocalResearch(msg.refundReservationId, '云端拒绝研究申请') || dirty;
  if (msg.removeBlueprintWorld) {
    pendingBlueprintWorlds = pendingBlueprintWorlds.filter(item => item.targetId !== msg.removeBlueprintWorld);
    dirty = true;
  }
  if (msg.ackedDeliveryId) {
    blueprintReceipts = blueprintReceipts.filter(id => id !== msg.ackedDeliveryId);
    dirty = true;
  }
  try {
    if (msg.candidate && !stale) {
      dirty = true;
      result.entry = engine.recordRemoteSkill(msg.candidate, msg.slot, false).entry;
      if (msg.reservationId) engine.settleLocalResearch({ reservationId: msg.reservationId, candidate: msg.candidate });
    }
    if (msg.delivery) {
      const { blueprint, deliveryId } = msg.delivery;
      if (!deliveryId || !blueprintReceipts.includes(deliveryId)) {
        // 新建世界按实例定位；早期保存的目标映射只有词条。
        const index = pendingBlueprintWorlds.findIndex(item => blueprint.blueprintTargetId
          ? item.targetId === blueprint.blueprintTargetId
          : (!Object.hasOwn(blueprint, 'blueprintTargetId') || !item.targetId) && item.prompt === blueprint.prompt);
        if (index >= 0) {
          result.blueprintRev = engine.applyRemoteBlueprint(pendingBlueprintWorlds[index].worldId, blueprint);
          if (!result.blueprintRev) throw new Error('蓝图目标世界不存在');
          pendingBlueprintWorlds.splice(index, 1);
        } else poolChanged = engine.queueBlueprint(blueprint);
        if (deliveryId) blueprintReceipts.push(deliveryId);
      }
      dirty = true;
    } else if (msg.blueprint !== undefined) {
      result.blueprintRev = engine.applyRemoteBlueprint(msg.worldId, msg.blueprint);
      dirty = true;
    } else if (msg.queuedBlueprint !== undefined) {
      poolChanged = result.queued = engine.queueBlueprint(msg.queuedBlueprint);
    }
  } finally {
    if (dirty || poolChanged) scheduleArchive(poolChanged);
  }
  if (dirty || poolChanged) Object.assign(result, await flushArchive());
  Object.assign(result, syncStatus());
  const frame = engine.buildStreamFrame({ force: true });
  if (frame) self.postMessage({ type: 'snapshot', frame });
  return result;
}

async function handleRequest(msg) {
  if (!engine) throw Object.assign(new Error('本地模拟尚未初始化'), { status: 409 });
  if (persistence.lastSaveStatus()?.conflict && ['action', 'reserve-research', 'sync-remote', 'import-backup'].includes(msg.type)) {
    throw Object.assign(new Error('本地存档已在其他窗口更新'), { status: 409 });
  }
  switch (msg.type) {
    case 'observe-revision':
      persistence.observeRevision(msg.rev);
      return {};
    case 'state': return engine.getState(msg.cursor).data;
    case 'prepare-research': return engine.prepareResearch(msg.data);
    case 'reserve-research': {
      const wasReserved = engine.pendingReservationIds().includes(msg.reservationId);
      const reserved = engine.reserveLocalResearch(msg);
      scheduleArchive();
      try {
        if (!(await flushArchive()).persisted) throw new Error('研究预留尚未写入本地存档');
      } catch (error) {
        if (!wasReserved) engine.refundLocalResearch(msg.reservationId, '预留写入失败');
        scheduleArchive();
        throw error;
      }
      const frame = engine.buildStreamFrame({ force: true });
      if (frame) self.postMessage({ type: 'snapshot', frame });
      return { reserved };
    }
    case 'action': {
      const libSnap = msg.action === 'spell-share' || msg.action === 'trial-spell' ? engine.captureLibraryState?.() : null;
      const { body, archiveDirty, blueprintPoolDirty } = await engine.handleAction(msg.action, msg.data, msg.meta);
      if (!body.ok && msg.action !== 'trial-spell') throw Object.assign(new Error(body.error), { status: 404 });
      const prompt = msg.action === 'create' && typeof msg.data?.blueprintPrompt === 'string' && msg.data.blueprintPrompt.trim();
      if (msg.action === 'create' && prompt && body.worldId) {
        pendingBlueprintWorlds.push({ worldId: body.worldId, prompt, targetId: body.blueprintTargetId });
      }
      if (msg.action === 'delete-world') pendingBlueprintWorlds = pendingBlueprintWorlds.filter(item => item.worldId !== msg.data.id);
      const shouldPersist = archiveDirty || blueprintPoolDirty;
      if (shouldPersist) scheduleArchive(blueprintPoolDirty);
      if (immediateActions.has(msg.action) && (shouldPersist || hasPendingSave)) {
        try {
          const status = await flushArchive();
          Object.assign(body, status);
          if (msg.action === 'save') {
            body.saved = status.persisted;
            if (!status.persisted && engine.inDurableWorld) throw Object.assign(new Error('当前位置尚未写入本地存档'), {status:503});
          }
        } catch (error) {
          if (libSnap) engine.restoreLibraryState?.(libSnap);
          throw error;
        }
      }
      if (!msg.meta?.inline && msg.action !== 'input') {
        const frame = engine.buildStreamFrame({ force: false });
        if (frame) self.postMessage({ type: 'snapshot', frame });
      }
      return body;
    }
    case 'sync-remote': return syncRemote(msg);
    case 'export-archive':
    case 'export-backup': {
      if (engine.inDurableWorld) {
        await engine.handleAction('save');
        scheduleArchive();
      } else if (msg.type === 'export-archive') return engine.exportArchive();
      else if (!persistence.lastSaveStatus()) scheduleArchive();
      await flushArchive();
      const backup = await persistence.exportBackup();
      return msg.type === 'export-backup' ? backup : backup.meta[snapshotMetaKey];
    }
    case 'import-backup': return importBackup(msg.bundle);
    case 'flush-save': return flushCheckpoint();
    case 'stop': {
      stopTicks();
      try { return await flushCheckpoint(); }
      finally {
        persistence.cancel();
        hasPendingSave = false;
        engine.dispose();
        engine = null;
        await idbStore.close();
      }
    }
    default: throw Object.assign(new Error('本地模拟请求不存在'), { status: 404 });
  }
}

async function respond(msg) {
  const { type, requestId } = msg;
  try {
    if (type === 'init') {
      await initialize(msg);
      return;
    }
    const result = await handleRequest(msg);
    self.postMessage({ type: 'response', requestId, ok: true, result });
  } catch (error) {
    if (type === 'init') self.postMessage({ type: 'error', requestId, fatal: true, error: errorMessage(error) });
    else self.postMessage({ type: 'response', requestId, ok: false, error: errorMessage(error), status: error?.status ?? 400 });
  }
}

self.onmessage = ({ data: msg }) => {
  // 只有仍在队列中的请求可以取消；已开始的请求由原回包确认最终结果。
  if (msg.type === 'cancel') {
    if (queued.delete(msg.requestId)) self.postMessage({ type: 'cancelled', requestId: msg.requestId });
    return;
  }
  if (stopping) {
    self.postMessage({ type: 'response', requestId: msg.requestId, ok: false, status: 503, error: '本地模拟正在停机' });
    return;
  }
  if (msg.type === 'stop') {
    stopping = true;
    stopTicks();
    engine?.stopInput();
    for (const requestId of queued) self.postMessage({ type: 'response', requestId, ok: false, status: 503, error: '本地模拟正在停机' });
    queued.clear();
  }
  if (msg.type === 'action' && msg.action === 'input' && timer !== null) void respond(msg);
  else {
    queued.add(msg.requestId);
    requests = requests.then(() => queued.delete(msg.requestId) && respond(msg));
  }
};
