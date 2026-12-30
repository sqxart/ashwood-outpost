export const LOCAL_INLINE_ACTIONS = new Set(['activate', 'attack', 'dash', 'cast', 'pause', 'camp']);
const MAX_BLUEPRINT_POOL = 3;
const COMPACT_SKILL_KEYS = ['id', 'name', 'description', 'element', 'fusionElements', 'manaCost', 'cooldown', 'duration', 'spaceVersion', 'source', 'version', 'tier'];

function compactSkill(skill) {
  if (!skill || typeof skill !== 'object') return null;
  const out = {};
  for (const key of COMPACT_SKILL_KEYS) {
    if (skill[key] !== undefined) out[key] = skill[key];
  }
  return out;
}

function researchDeniedReason(state = {}, mode = 'create') {
  if (mode === 'fusion') return '融合魔法需要复合学者（Tier 2）权限';
  if (mode === 'reforge') return '加强旧魔法需要复合学者（Tier 2）权限';
  return state.sparkAwakened ? '先通关第一试炼层，解锁术式修订' : '先进入第一试炼层觉醒火种，解锁法术工坊';
}

/** 将本地运行态接到服务端共用的动作和快照协议。 */
export function createLocalSimEngine(deps, options = {}) {
  const {
    registerWorldSystems, StreamingWorld, MemoryStore, encodeSnapshot, findSnapshot,
    snapshotGeneration, initAbilityRuntime, prepareAbilityRuntime, compileCheckAbility, runWorkshopRangeTrial,
    trialAbility, normalizeSharedSpell, setWorldFixtures, setTrialManuals, isMission,
    GENERATOR_VERSION_V4, revertLocalStationProtocol,
    canResearch, spellTier, resolveSkillElement,
  } = deps;
  let store, game, streamPrevious, streamCursor;
  let sceneChanged = false, pausedRevision = 0;
  let research = null, researchVersion = 0, blueprintForge = null;
  let lastResearchVersion = -1;
  let blueprintPool = [];
  const localBlueprintForge = {
    consumeForRaid: () => blueprintPool.shift() || null,
  };

  function localSpellTier(state = {}) {
    return typeof spellTier === 'function' ? spellTier(state) : Math.max(state.tier ?? 0, state.sparkAwakened ? 1 : 0);
  }

  function localCanResearch(state = {}, mode = 'create') {
    if (typeof canResearch === 'function') return canResearch(state, mode);
    return (state.tier >= 1 || mode === 'create' && state.sparkAwakened) && (!['reforge', 'fusion'].includes(mode) || state.tier >= 2);
  }

  function publicBlueprintForge() {
    // 云端已生成但尚未交付的蓝图仍不可用于本地开局。
    if (!blueprintPool.length) return blueprintForge?.readyCount
      ? { ...blueprintForge, readyCount: 0, nextBlueprint: null } : blueprintForge;
    const next = blueprintPool[0];
    const base = blueprintForge || { status: 'idle', prompt: '', maxPool: MAX_BLUEPRINT_POOL, lastError: null };
    return {
      ...base,
      readyCount: blueprintPool.length,
      maxPool: base.maxPool ?? MAX_BLUEPRINT_POOL,
      nextBlueprint: { id: next.id, title: next.title, summary: next.summary, prompt: next.prompt, createdAt: next.createdAt },
    };
  }

  function setRemoteMeta(meta = {}) {
    if (Number.isSafeInteger(meta.researchVersion) && meta.researchVersion < lastResearchVersion) {
      meta = { ...meta };
      delete meta.researchVersion;
      delete meta.research;
    }
    if (Object.hasOwn(meta, 'research')) research = structuredClone(meta.research ?? null);
    if (meta.researchVersion != null) researchVersion = meta.researchVersion;
    if (Object.hasOwn(meta, 'blueprintForge')) blueprintForge = structuredClone(meta.blueprintForge ?? null);
  }

  function dispose() {
    game?.cancelInspections?.();
    store?.close?.();
    game = store = streamPrevious = streamCursor = null;
  }

  function init({ snapshot = null, fixtures = null, quickjs = null, seedSpells = null,
    startTier = options.startTier, startSalvage = options.startSalvage, emptyLibrary = options.emptyLibrary,
    remoteMeta = null, blueprintPool: savedPool = [] } = {}) {
    if (fixtures?.library || fixtures?.seedSpells) setWorldFixtures(fixtures);
    if (fixtures?.trialManuals) setTrialManuals(fixtures.trialManuals);
    const seeds = seedSpells ?? fixtures?.seedSpells;
    if (quickjs || seeds) initAbilityRuntime({ quickjs: quickjs ?? undefined, seedSpells: seeds });
    if (quickjs) prepareAbilityRuntime?.();
    registerWorldSystems();
    const nextStore = snapshot ? MemoryStore.fromSnapshot(snapshot) : new MemoryStore();
    const nextPool = Array.isArray(savedPool) ? structuredClone(savedPool.slice(-MAX_BLUEPRINT_POOL)) : [];
    const savedBeforePool = blueprintPool;
    blueprintPool = nextPool;
    let nextGame;
    try {
      nextGame = new StreamingWorld(nextStore, { startTier, startSalvage, emptyLibrary, blueprintForge: localBlueprintForge });
    } catch (error) {
      blueprintPool = savedBeforePool;
      nextStore.close?.();
      throw error;
    }
    dispose();
    store = nextStore;
    game = nextGame;
    blueprintPool = nextPool;
    sceneChanged = false;
    pausedRevision = 0;
    research = blueprintForge = null;
    lastResearchVersion = Number(store.getMetadata('lastResearchVersion') ?? -1);
    researchVersion = 0;
    if (remoteMeta) setRemoteMeta(remoteMeta);
  }

  function captureLibraryState() {
    if (!game) return null;
    return {
      library: game.library,
      inspectedLibrary: game.inspectedLibrary,
      epoch: game.epoch,
      message: game.message,
      storedLibrary: store?.getMetadata('library'),
    };
  }

  function restoreLibraryState(saved) {
    if (!game || !saved) return;
    game.library = saved.library;
    game.inspectedLibrary = saved.inspectedLibrary;
    game.epoch = saved.epoch;
    game.message = saved.message;
    if (store) {
      if (saved.storedLibrary === undefined) store.saveLibrary(saved.library);
      else store.setMetadata('library', saved.storedLibrary);
    }
  }

  function currentCursor(cursor) {
    return cursor?.generation != null && Number(cursor.generation) !== snapshotGeneration ? null : cursor;
  }

  function snapshotPayload(cursor = null) {
    cursor = currentCursor(cursor);
    const snap = game.snapshot(cursor?.since, { profileVersion: cursor?.profileVersion });
    const version = cursor?.researchVersion;
    const sameResearch = version != null && version !== '' && Number(version) === researchVersion;
    return { ...snap, researchVersion, research: sameResearch ? null : research, blueprintForge: publicBlueprintForge() };
  }

  function getState(cursor = null) {
    cursor = currentCursor(cursor);
    const payload = snapshotPayload(cursor);
    const base = findSnapshot(game, cursor?.base);
    return encodeSnapshot(game, payload, base);
  }

  function buildStreamFrame({ force = false, delta = true } = {}) {
    if (streamCursor && streamCursor.delta !== delta) streamPrevious = streamCursor = null;
    const poolHeadId = blueprintPool[0]?.id ?? null;
    const paused = Boolean(game.runtime?.paused);
    const changed = !streamCursor || streamCursor.paused !== paused || streamCursor.pausedRevision !== pausedRevision
      || streamCursor.maintenanceNotice !== game.runtime?.ext?.maintenanceNotice
      || streamCursor.movementEpoch !== game.movement?.epoch || streamCursor.inputSession !== game.movement?.session
      || streamCursor.movementTime !== game.movement?.time || streamCursor.combatEventSeq !== game.combatEventSeq
      || streamCursor.ack !== game.movement?.ack || streamCursor.actionAck !== game.movement?.actionAck || streamCursor.epoch !== game.epoch
      || streamCursor.profileVersion !== game.profile.version
      || streamCursor.researchVersion !== researchVersion || streamCursor.research !== research
      || streamCursor.blueprintForge !== blueprintForge
      || streamCursor.blueprintPoolLength !== blueprintPool.length
      || streamCursor.blueprintHeadId !== poolHeadId
      || streamCursor.message !== game.message
      || streamCursor.inWorld !== Boolean(game.runtime);
    if (!force && (!game.runtime || paused) && !changed) return null;
    const payload = snapshotPayload({
      since: streamCursor?.epoch,
      profileVersion: streamCursor?.profileVersion,
      researchVersion: streamCursor && streamCursor.research === research ? streamCursor.researchVersion : null,
    });
    const encoded = encodeSnapshot(game, payload, streamPrevious, { force, delta });
    // 等值异步元数据也要推进比较游标，避免暂停后逐帧重复编码。
    if (encoded) streamPrevious = encoded.next;
    streamCursor = {
      epoch: payload.epoch, profileVersion: payload.profileVersion, researchVersion,
      research, blueprintForge, blueprintPoolLength: blueprintPool.length, blueprintHeadId: poolHeadId,
      paused, pausedRevision, maintenanceNotice: game.runtime?.ext?.maintenanceNotice,
      movementEpoch: game.movement?.epoch, inputSession: game.movement?.session,
      movementTime: game.movement?.time, combatEventSeq: game.combatEventSeq,
      ack: game.movement?.ack, actionAck: game.movement?.actionAck,
      message: payload.message, inWorld: Boolean(game.runtime), delta,
    };
    return encoded?.data ?? null;
  }

  function tick(dt = 1 / 30) {
    game.tick(dt);
    return buildStreamFrame();
  }

  async function handleAction(action, data = {}, meta = {}) {
    const poolSize = blueprintPool.length;
    const previousWorld = game.world;
    const wasTransient = Boolean(previousWorld?.transient);
    let body, inputAccepted;
    let archiveDirty = true;
    const inline = meta.inline && LOCAL_INLINE_ACTIONS.has(action);
    switch (action) {
      case 'create':
        game.create(data.id, data.name, data.seed, null, {
          version: data.version || GENERATOR_VERSION_V4, worldModifiers: data.worldModifiers,
        });
        break;
      case 'delete-world': game.deleteWorld(data.id); break;
      case 'enter':
        if (isMission(data.id) && !(data.id === 'ABYSS' && store.world(data.id)?.kind === 'persistent')) {
          game.startMission(data.id, { gauntlet: data.id === 'R' && data.gauntlet !== false, seed: data.seed });
        } else game.enter(data.id);
        break;
      case 'pause': {
        const epoch = game.epoch;
        game.togglePause(data.paused);
        archiveDirty = !wasTransient && !game?.world?.transient && game.epoch !== epoch;
        break;
      }
      case 'camp':
        game.camp();
        if (wasTransient) archiveDirty = false;
        break;
      case 'input':
        inputAccepted = game.setInput(data);
        return { body: { ok: true, inputAccepted, movement: game.movementState() }, archiveDirty: false, blueprintPoolDirty: false };
      case 'attack':
      case 'dash':
      case 'cast': {
        const perform = () => action === 'cast'
          ? game.cast(data.slot, data.target, { overcharged: data.overcharged === true, movement: data.movement })
          : game[action](data);
        inputAccepted = await game.completeInputAction(action, data, perform);
        if (wasTransient || game?.world?.transient) archiveDirty = false;
        body = { ok: true, inputAccepted, movement: game.movementState() };
        break;
      }
      case 'activate':
        inputAccepted = await game.completeInputAction(action, data, () => game.activate(data));
        if (wasTransient || game?.world?.transient) archiveDirty = false;
        break;
      case 'save':
        // 显式保存确认的是持久后端提交；内存检查点相同也需要刷新正式世界。
        archiveDirty = game.save() !== false || Boolean(game.world && !wasTransient);
        break;
      case 'upgrade': game.upgrade(data.key); break;
      case 'difficulty': game.setDifficulty(data.key || data.difficulty); break;
      case 'weapon': game.setWeapon(data.weapon); break;
      case 'companion-kind': game.setCompanionKind(data?.kind ?? data?.companionKind); break;
      case 'equip': game.equip(data.id, data.slot); break;
      case 'unequip': game.unequip(data.slot); break;
      case 'equip-chip': game.equipChip(data.slot, data.id ?? data.skillId ?? null); break;
      case 'delete-skill': game.deleteSkill(data.id); break;
      case 'adopt-manual': game.adoptTrialManual(data.manualId); break;
      case 'skip-trials': {
        const result = game.skipTrials({ returnCamp: data?.returnCamp !== false });
        body = { ok: true, ...result, research };
        break;
      }
      case 'abyss-boon': {
        const chosen = game.chooseAbyssBoon(data?.boonId);
        body = { ok: true, chosen, mission: game.snapshot().mission, research };
        break;
      }
      case 'abyss-boon-reroll': {
        const result = game.rerollAbyssBoons();
        body = { ok: true, ...result, mission: game.snapshot().mission, profile: game.profile.public(), research };
        break;
      }
      case 'overclock': {
        const item = game.buyOverclock(data?.key);
        body = { ok: true, item, profile: game.profile.public(), research };
        break;
      }
      case 'relic-choose': {
        if (typeof data?.choiceId !== 'string' || !data.choiceId.trim()
            || typeof data.relicId !== 'string' || !data.relicId.trim()) {
          throw new Error('请指定圣物抉择与圣物编号');
        }
        const picked = game.chooseRelic(data.choiceId.trim(), data.relicId.trim(), { autoEquip: data.autoEquip !== false });
        body = relicResponse({ ok: true, picked, duplicateCompensation: picked.duplicateCompensation });
        break;
      }
      case 'relic-equip':
        if (Array.isArray(data?.ids)) body = relicResponse(game.setEquippedRelics(data.ids));
        else {
          if (typeof data?.relicId !== 'string' || !data.relicId.trim()) throw new Error('请指定要调整的战术圣物');
          body = relicResponse(game.equipRelic(data.relicId.trim(), data.equip !== false));
        }
        break;
      case 'relic-set': body = relicResponse(game.setEquippedRelics(data?.ids)); break;
      case 'spell-share': {
        const result = game.importSharedSpell(data?.code ?? data?.spell);
        body = { ok: true, ...result, research };
        break;
      }
      case 'spell-refactor': {
        const result = game.refactorSkill({ baseId: data?.baseId, operatorId: data?.operatorId, equipSlot: data?.equipSlot });
        body = { ok: true, ...result, research };
        break;
      }
      case 'prune-lineage': {
        const result = game.pruneLineageSkills({ rootId: data?.rootId });
        body = { ok: true, ...result, research };
        break;
      }
      case 'trial-spell': {
        let spell;
        try {
          spell = typeof normalizeSharedSpell === 'function' ? normalizeSharedSpell(data?.spell) : data?.spell;
          if (!spell || typeof spell !== 'object' || !spell.source) throw new Error('法术定义缺少有效源码');
          const tier = Math.max(1, Number(data?.tier ?? spell.tier ?? 2));
          compileCheckAbility?.(spell.source);
          const range = runWorkshopRangeTrial
            ? runWorkshopRangeTrial(spell, { tier })
            : { ok: true, passed: true, errors: [], summary: { totalDamage: 1, heroShield: 0, heroDistanceMoved: 0 }, metrics: { totalSpawned: 1 } };
          const restore = range.ok && trialAbility
            ? trialAbility({ ...spell, tier }, tier, {
              scene: 'outpost',
              hero: { x: 16, y: 16, z: 0 },
              target: { id: 'restore-a', x: 16, y: 12, z: 0 },
              aim: { x: 0, y: -1 },
              enemies: [{ id: 'restore-a', x: 16, y: 12, z: 0, hp: 300 }],
              duration: Math.min(8, Math.max(2.5, (spell.duration || 2) + 1)),
              restoreAt: 0.5,
            })
            : { passed: range.ok, errors: range.errors || [] };
          const sum = {
            ...(range.summary || {}),
            maxHeroShield: range.metrics?.maxHeroShield ?? 0,
            heroBuffsApplied: range.metrics?.heroBuffsApplied ?? range.summary?.heroBuffsApplied ?? 0,
            heroHealed: range.metrics?.heroHealed ?? range.summary?.heroHealed ?? 0,
            totalSpawned: range.metrics?.totalSpawned ?? 0,
            groundImpacts: range.metrics?.groundImpacts ?? 0,
          };
          const hasWorldConstruct = /\btype\s*:\s*['"](?:decoy|field|buff|status)['"]/.test(spell.source || '');
          const hasBuffEffect = (sum.heroBuffsApplied || 0) > 0 || (sum.heroHealed || 0) > 0;
          const aimMissed = (sum.totalSpawned || 0) > 0 && (sum.totalDamage || 0) <= 0 && (sum.groundImpacts || 0) === 0
            && (sum.heroShield || 0) <= 0 && (sum.maxHeroShield || 0) <= 0 && (sum.heroDistanceMoved || 0) <= 0.2
            && !hasBuffEffect && !hasWorldConstruct;
          const hasEffect = (sum.totalDamage || 0) > 0 || (sum.heroShield || 0) > 0
            || (sum.maxHeroShield || 0) > 0 || (sum.heroDistanceMoved || 0) > 0.2
            || (sum.groundImpacts || 0) > 0 || hasBuffEffect || hasWorldConstruct;
          const errors = [...new Set([
            ...(range.errors || []),
            ...(restore.errors || []),
            ...(aimMissed && range.ok ? ['发射的弹体未命中前方目标（总伤害 0）'] : []),
            ...(!hasEffect && !aimMissed && range.ok ? ['法术试演未产生有效伤害、增益、护盾、位移或构筑'] : []),
          ])];
          const ok = Boolean(range.ok && restore.passed && hasEffect && !errors.length);
          const errorSummary = errors.join('；').slice(0, 600);
          let entry = null;
          let duplicate = false;
          if (ok && data?.commit === true) {
            const imported = game.importSharedSpell({ ...spell, tier });
            entry = imported.entry;
            duplicate = imported.duplicate;
            if (data?.equipSlot && entry?.id) game.equip(entry.id, data.equipSlot);
          } else {
            archiveDirty = false;
          }
          body = { ok, passed: ok, errors, error: errorSummary, errorSummary, summary: sum, entry, duplicate, research };
        } catch (error) {
          const msg = String(error?.message || error).slice(0, 600);
          archiveDirty = false;
          body = { ok: false, passed: false, errors: [msg], error: msg, errorSummary: msg, research };
        }
        break;
      }
      case 'event-choice': {
        const result = game.chooseMissionEvent(data?.choiceId, { eventId: data?.eventId, runId: data?.runId });
        body = { ok: true, result, mission: game.snapshot().mission, research };
        break;
      }
      case 'trial-range': {
        if (data?.action === 'exit') {
          const exited = game.exitTrialRange();
          if (!exited && game.world && !game.world.transient) throw new Error('当前不在法术靶场中');
          body = { ok: true, exited, location: game.world ? 'world' : 'camp', research };
        } else {
          const skillId = typeof data?.skillId === 'string' && data.skillId.trim() ? data.skillId.trim() : null;
          const target = data?.mode === 'equipped' ? { mode: 'equipped' } : (skillId ?? data?.spell);
          const result = game.enterTrialRange(target);
          body = { ok: true, ...result, location: 'world', research };
        }
        archiveDirty = false;
        break;
      }
      case 'range-options': {
        const result = game.setRangeOptions(data);
        body = { ok: true, ...result, research };
        archiveDirty = false;
        break;
      }
      case 'claim-captured-spell': {
        const result = game.claimCapturedSpell(data);
        body = { ok: true, ...result, research };
        break;
      }
      case 'station-revert': {
        if (!game.runtime) throw new Error('尚未进入世界');
        const stationId = typeof data?.stationId === 'string' ? data.stationId.trim() : '';
        if (!stationId) throw new Error('请指定维护站编号');
        const result = revertLocalStationProtocol(game.runtime, stationId);
        if (!result.ok) {
          body = { ...result, error: '未找到对应维护站的演化协议' };
          break;
        }
        game.message = '已将维护站协议退回内置 v1。';
        game.save();
        body = { ...result, research };
        break;
      }
      default: throw Object.assign(new Error('操作不存在'), { status: 404 });
    }

    if (game.world !== previousWorld) sceneChanged = true;
    if (game.runtime?.paused && archiveDirty && action !== 'save') pausedRevision++;
    body ??= {
      ok: true,
      ...(action === 'create' && game.world?.id ? { worldId: game.world.id,
        ...(data.blueprintPrompt ? { blueprintTargetId: game.runtime.worldInstanceId } : {}) } : {}),
      ...(inputAccepted !== undefined ? { inputAccepted } : {}),
      research: inline && meta.baseOrder ? null : research,
    };
    if (inline) {
      // 动作回包与推流各自使用自己的基线，互不改写。
      const cursor = currentCursor({ ...meta, since: meta.since ?? meta.epoch });
      const payload = snapshotPayload(cursor);
      const base = payload.location === 'world' && findSnapshot(game, cursor?.baseOrder);
      body._snapshot = encodeSnapshot(game, payload, base).data;
    }
    return { body, blueprintPoolDirty: poolSize !== blueprintPool.length, archiveDirty: archiveDirty && inputAccepted !== false && body.ok !== false };
  }

  function relicResponse(result) {
    const { relics, staticModifiers } = game.profile.public();
    return { ...result, relics, staticModifiers, research };
  }

  const exportArchive = () => store.exportSnapshot();

  function recordRemoteSkill(candidate, slot = null, includeArchive = true) {
    const entry = game.recordSkill(structuredClone(candidate));
    if (entry && slot) game.equip(entry.id, slot);
    return includeArchive ? { entry, archive: exportArchive() } : { entry };
  }

  function applyRemoteBlueprint(worldId, blueprint) {
    return game.applyPersistentBlueprint(worldId, blueprint);
  }

  function queueBlueprint(blueprint) {
    if (!blueprint || typeof blueprint !== 'object') return false;
    if (blueprintPool.some(item => item.id && item.id === blueprint.id)) return false;
    blueprintPool.push(structuredClone(blueprint));
    if (blueprintPool.length > MAX_BLUEPRINT_POOL) blueprintPool.shift();
    return true;
  }

  function prepareResearch(data = {}) {
    const state = game.profile.state;
    const isResume = data.action === 'research-resume';
    const mode = data.mode || (data.baseId ? 'revise' : 'create');
    if (!['create', 'revise', 'reforge', 'fusion'].includes(mode)) throw new Error('未知研究模式');
    if (!isResume && !localCanResearch(state, mode)) throw new Error(researchDeniedReason(state, mode));
    if (isResume && localSpellTier(state) < 1) throw new Error('尚未觉醒初阶法术权限');
    const cost = game.profile.researchCost(mode);
    if (isResume) {
      const active = data.reservationId && state.researchReservations?.[data.reservationId]?.status === 'reserved';
      if (!data.verified && !active && state.researchPoints < cost) {
        throw new Error(`研究点不足（需 ${cost} 点，当前 ${state.researchPoints} 点）`);
      }
      return { tier: localSpellTier(state), mode, label: String(data.label || '').trim().slice(0, 24), cost, needReserve: !data.verified && !active };
    }
    const previous = data.baseId ? game.library.find(skill => skill.id === data.baseId) : null;
    const secondary = data.secondaryId ? game.library.find(skill => skill.id === data.secondaryId) : null;
    if ((mode === 'revise' || mode === 'reforge') && !previous) throw new Error('请选择要修订或重铸的已有魔法');
    if (mode === 'fusion') {
      if (state.tier < 2) throw new Error('融合魔法需要复合学者（Tier 2）权限');
      if (!previous?.id || !previous.source || !secondary?.id || !secondary.source || previous.id === secondary.id) {
        throw new Error('请选择两个不同且有效的已有魔法');
      }
      if (typeof resolveSkillElement === 'function' && resolveSkillElement(previous) === resolveSkillElement(secondary)) {
        throw new Error('双系融合需要两个不同元素的魔法');
      }
    }
    if (typeof data.request !== 'string' || data.request.trim().length < 4 || data.request.length > 4000) {
      throw new Error('请用 4—4000 字描述想法');
    }
    if (!state.researchReservations?.[data.reservationId] && state.researchPoints < cost) {
      throw new Error(`研究点不足（需 ${cost} 点，当前 ${state.researchPoints} 点）`);
    }
    return {
      tier: localSpellTier(state),
      mode,
      label: data.request.trim().slice(0, 24),
      cost,
      previous: compactSkill(previous),
      secondary: compactSkill(secondary),
      needReserve: true,
    };
  }

  function reserveLocalResearch({ mode = 'create', label = '', reservationId = null } = {}) {
    const previous = game.profile.state.researchReservations?.[reservationId];
    if (previous?.status === 'reserved') return 0;
    if (previous) throw new Error('此研究预留已结清');
    const cost = game.profile.reserveResearch(mode, label, reservationId);
    game.researchSubmitted?.();
    return cost;
  }

  function settleLocalResearch({ reservationId = null, candidate = null } = {}) {
    if (!reservationId) return 0;
    if (game.profile.state.researchReservations?.[reservationId]?.status !== 'reserved') return 0;
    return game.profile.settleResearch(0, candidate?.name || '', reservationId);
  }

  function pendingReservationIds() {
    return Object.entries(game.profile.state.researchReservations ?? {})
      .filter(([, entry]) => entry.status === 'reserved').map(([id]) => id);
  }

  function refundLocalResearch(id, reason) {
    const entry = game.profile.state.researchReservations?.[id];
    if (entry?.status !== 'reserved') return false;
    if (entry.amount > 0) game.profile.refundResearch(entry.amount, reason, id);
    else game.profile.change('refund', reason, state => { state.researchReservations[id].status = 'refunded'; });
    return true;
  }

  /** 只有更新的全量快照可以按缺项退款，且仅处理读取开始前已提交的编号。 */
  function reconcileRemoteResearch(remoteResearch, version, { full = false, eligibleIds } = {}) {
    if (!Array.isArray(remoteResearch?.jobs)) return false;
    const versioned = Number.isSafeInteger(version);
    if ((versioned ? version : -1) < lastResearchVersion) return false;
    const advanced = versioned && version > lastResearchVersion;
    const reservations = game.profile.state.researchReservations ?? {};
    const jobsByKey = new Map();
    for (const job of remoteResearch.jobs) {
      const key = job?.clientReservationId || job?.reservationId || job?.id;
      if (key) jobsByKey.set(key, job);
    }
    let dirty = false;
    for (const [resId, entry] of Object.entries(reservations)) {
      if (entry?.status !== 'reserved') continue;
      const job = jobsByKey.get(resId);
      if (!job) {
        if (full && advanced && (!eligibleIds || eligibleIds.includes(resId))) {
          dirty = refundLocalResearch(resId, '研究任务已结束退还') || dirty;
        }
        continue;
      }
      if (job.status === 'ready') {
        if (job.candidate) {
          game.recordSkill(structuredClone(job.candidate));
          if (job.candidate.name) game.message = `研究完成：新魔法《${job.candidate.name}》构筑完成，已收入魔法库。`;
        }
        game.profile.settleResearch(0, job.candidate?.name || '', resId);
        dirty = true;
      } else if (job.status === 'failed' || job.status === 'cancelled' || job.status === 'interrupted') {
        refundLocalResearch(resId, job.error || '研究未完成退还');
        if (entry.amount > 0) game.message = `研究未完成，已全额退还 ${entry.amount} 研究点。`;
        dirty = true;
      }
    }
    if (advanced) {
      lastResearchVersion = version;
      store.setMetadata('lastResearchVersion', version);
    }
    return dirty || advanced;
  }

  return { init, snapshotPayload, getState, buildStreamFrame, tick, handleAction,
    exportArchive, exportBlueprintPool: () => structuredClone(blueprintPool),
    recordRemoteSkill, setRemoteMeta, applyRemoteBlueprint, queueBlueprint,
    pendingReservationIds, refundLocalResearch, get lastResearchVersion() { return lastResearchVersion; },
    prepareResearch, reserveLocalResearch, settleLocalResearch, reconcileRemoteResearch, dispose,
    captureLibraryState, restoreLibraryState,
    get sceneChanged() { return sceneChanged; },
    stopInput: () => game?.stopInput(),
    get inWorld() { return Boolean(game?.runtime); },
    get inDurableWorld() { return Boolean(game?.runtime && !game?.world?.transient); },
  };
}

/** 通过已有防抖保存器持久化完整的本地存档。 */
export function createArchivePersistence(idbStore, {
  createDebouncedSaver, delayMs = 800, maxWaitMs = 4000, snapshotMetaKey = 'memoryStoreSnapshot',
  writerId = globalThis.crypto?.randomUUID?.() ?? Math.random().toString(36).slice(2), onSave = () => {},
} = {}) {
  let knownRev = 0, lastStatus = null;
  async function load() {
    const record = await idbStore.getSnapshotRecord(snapshotMetaKey);
    knownRev = record.rev;
    return record.snapshot;
  }
  function accept(status) {
    if (status.ok) knownRev = status.rev;
    lastStatus = status;
    onSave(status);
    return status;
  }
  async function saveNow(snapshot, blueprintPool, deliveryMeta) {
    if (lastStatus?.conflict) return lastStatus;
    return accept(await idbStore.saveSnapshotChecked(snapshotMetaKey, snapshot, { expectedRev: knownRev, writerId, blueprintPool, ...deliveryMeta }));
  }
  const saver = createDebouncedSaver(async pending => {
    const batch = typeof pending === 'function' ? pending() : pending;
    const status = await saveNow(batch.snapshot, batch.blueprintPool, batch.deliveryMeta);
    if (status.ok) batch.saved?.(status);
  }, { delayMs, maxWaitMs });
  return {
    load, saveNow,
    lastSaveStatus: () => lastStatus,
    observeRevision(rev) {
      if (rev > knownRev && !lastStatus?.conflict) {
        saver.cancel();
        accept({ ok: false, persisted: false, backend: 'idb', degradedReason: null, conflict: true, currentRev: rev });
      }
    },
    schedule(snapshot, blueprintPool) {
      if (!lastStatus?.conflict) saver.schedule(typeof snapshot === 'function' ? snapshot : { snapshot, blueprintPool });
    },
    async flushSafe() {
      try {
        await saver.flush();
        return lastStatus?.ok !== false;
      } catch (error) {
        accept({ ok: false, persisted: false, ...(await idbStore.status()), degradedReason: error.message });
        return false;
      }
    },
    cancel: () => saver.cancel(),
    exportBackup: () => idbStore.exportAll(),
    async commitMigration(values) {
      return accept(await idbStore.commitMigration({ ...values, snapshotKey: snapshotMetaKey, expectedRev: knownRev, writerId }));
    },
    async importBackup(bundle) {
      const status = accept(await idbStore.importAll(bundle, { snapshotKey: snapshotMetaKey, expectedRev: knownRev, writerId }));
      if (!status.ok) throw new Error('本地存档已在其他窗口更新');
      return bundle.meta[snapshotMetaKey];
    },
  };
}
