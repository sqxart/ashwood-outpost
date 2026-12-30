import { frozenCopy } from './public-state.mjs';
import { ECONOMY, DIFFICULTIES, scaleReward, INSPIRATION_TAGS, tierInfo, tierBriefFor, WEAPONS, ALL_SLOTS, unlockedSlots, canResearch } from './economy.mjs';
import { MISSIONS } from './missions.mjs';
import { RELIC_CATALOG, maxRelicSlots, normalizeRelics, rollRelicChoices, mergeRelicModifiers } from './relics.mjs';
import { COMPANION_VARIANTS } from './companions.mjs';
import { applyOverclockModifiers } from './modifiers.mjs';
import { MONSTER_CATALOG, BOSS_CATALOG, V58_AFFIX_IDS } from '../public/monster-catalog.mjs';
import { CODEX_ENEMY_SPELLS } from './codex-enemy-pool.mjs';

const BESTIARY_SPECIES_IDS = Object.freeze([...Object.keys(MONSTER_CATALOG), ...Object.keys(BOSS_CATALOG), 'defector']);
const BESTIARY_FLAG_IDS = Object.freeze([
  ...['four-element-coven', 'startle-pod', 'forbidden-hunters'].map(id => 'ambush:' + id),
  ...V58_AFFIX_IDS.map(id => 'affix:' + id),
  ...['anti-ranged', 'anti-melee', 'mage-coven', 'balanced-triad', 'stealth-pack'].map(id => 'role:' + id),
]);
const BESTIARY_CODEX_IDS = Object.freeze(CODEX_ENEMY_SPELLS.map(spell => spell.id));
const BESTIARY_REWARD_RP = 3;
const safeMask = value => Number.isSafeInteger(value) && value >= 0 ? value : 0;
const hasMaskBit = (mask, index) => index >= 0 && index <= 52 && Math.floor(mask / (2 ** index)) % 2 === 1;
const setMaskBit = (mask, index) => hasMaskBit(mask, index) ? mask : mask + 2 ** index;
const normalizeBestiary = raw => ({
  s: safeMask(raw?.s),
  a: safeMask(raw?.a),
  c: safeMask(raw?.c),
});

/**
 * 长期档案 profile：跨所有世界存档与短局永久共享的成长数据。
 * 与世界存档共用同一个存储实例，包含 JSON 状态与追加式流水账。
 */
export class Profile {
  /**
   * @param {import('./store.mjs').WorldStore | import('./memory-store.mjs').MemoryStore} store 世界存储
   * @param {{startTier?:number,startSalvage?:number}} options startTier/startSalvage 仅在首次创建档案时生效，供验收、便携评审与开发环境直接跳级
   */
  constructor(store, { startTier, startSalvage } = {}) {
    this.store = store; this.db = store.db ?? null;this.version=0;this.publicVersion=-1;this.publicCache=null;
    this.store.ensureProfileStorage();
    const saved = this.store.getProfileState();
    this.state = saved ? Profile.normalize(saved) : this.migrate({ startTier, startSalvage });
  }

  /** 补齐旧版本档案缺失字段，保证结构稳定。 */
  static normalize(s) {
    return {
      version: 1, tier: 0, researchPoints: 0, reservedPoints: 0, salvage: 0, trials: {}, restoredBeacons: 0, upgrades: {}, legacy: false, weapon: 'balanced',
      ...s,
      overclock: { resonanceMastery: 0, breakBonus: 0, openingShield: 0, rerollDiscount: 0, ...(s?.overclock || {}) },
      difficulty: Object.hasOwn(DIFFICULTIES,s?.difficulty)?s.difficulty:'hazard',
      sparkAwakened:Boolean(s?.sparkAwakened),
      windAwakened:Boolean(s?.windAwakened||(s?.tier??0)>=2),
      equipped: s?.equipped == null ? null : { ...s.equipped },
      chips: { companion: null, anchor: null, ...(s?.chips || {}) },
      companionKind: Object.hasOwn(COMPANION_VARIANTS, s?.companionKind) ? s.companionKind : 'companion',
      codex: Array.isArray(s?.codex) ? [...s.codex] : [],
      bestiary: normalizeBestiary(s?.bestiary),
      relics: normalizeRelics(s?.relics),
      codexDetails: s?.codexDetails && typeof s.codexDetails === 'object' ? { ...s.codexDetails } : {},
      abyss: { runs: 0, bestFloor: 0, totalFloorsCleared: 0, last: null, bestBuild: null, history: [], ...(s?.abyss || {}) },
      raid: { runs: 0, successes: 0, fullRestores: 0, bestNodes: 0, last: null, ...(s?.raid || {}) },
    };
  }

  /** 首次建档：已有世界存档的视为老玩家，直接给到复合学者并保留进入旧世界的权利。 */
  migrate(options = {}) {
    const { startTier, startSalvage } = typeof options === 'number' || options == null
      ? { startTier: options, startSalvage: 0 }
      : options;
    const legacy = this.store.worldCount() > 0;
    const start = Number.isInteger(startTier) ? Math.max(0, Math.min(4, startTier)) : 0;
    const initialSalvage = !legacy && Number.isInteger(startSalvage) && startSalvage > 0 ? startSalvage : 0;
    const state = Profile.normalize({
      tier: legacy ? Math.max(2, start) : start,
      researchPoints: legacy ? ECONOMY.legacyResearchPoints : ECONOMY.initialResearchPoints,
      salvage: initialSalvage,
      ...(legacy
        ? { trials: { T1: { cleared: true, clears: 0, legacy: true }, T2: { cleared: true, clears: 0, legacy: true } } }
        : start === 4
          ? {
            sparkAwakened: true,
            windAwakened: true,
            trials: Object.fromEntries(['T1', 'T2', 'T3', 'T4', 'T5'].map(id => [id, { cleared: true, clears: 0 }])),
          }
          : {}),
      legacy, createdAt: new Date().toISOString(),
    });
    const note = legacy
      ? '由旧存档迁移建档，授予复合学者'
      : initialSalvage > 0
        ? `新建档案（${tierInfo(state.tier).title}，初始残骸 +${initialSalvage}）`
        : `新建档案（${tierInfo(state.tier).title}）`;
    // 档案与首条流水共同提交，失败时可完整重试首次建档。
    this.store.transaction(() => {
      this.store.saveProfileState(state);
      this.store.appendLedger({ at: state.createdAt, kind: 'create', rp: 0, salvage: initialSalvage, note });
    });
    this.version += 2;
    return state;
  }

  persist() { this.store.saveProfileState(this.state); this.version++; }
  log(kind, rp, salvage, note) { this.store.appendLedger({ at: new Date().toISOString(), kind, rp, salvage, note }); this.version++; }

  /** 在单个事务中修改档案并写一条流水。 */
  change(kind, note, fn, rp = 0, salvage = 0, claimId = null) {
    if (claimId && this.state.claimedChests?.includes(claimId)) return;
    const draft = structuredClone(this.state);
    const result = fn(draft);
    // 凭据和余额写入同一份档案，重放时也不会重复计数。
    if (claimId) (draft.claimedChests ??= []).push(claimId);
    this.store.transaction(() => {
      this.store.saveProfileState(draft);
      this.log(kind, rp, salvage, note);
    });
    this.state = draft;this.version++;
    return result;
  }

  rewardCredit({ rp = 0, salvage = 0 }, note) {
    if (this.state.tier < ECONOMY.freeResearchTier) return { reward: { rp, salvage }, note };
    const convertedRp = rp > 0 ? rp : 0;
    const convertedSalvage = convertedRp * ECONOMY.rpToSalvageRate;
    return {
      reward: { rp: rp - convertedRp, salvage: salvage + convertedSalvage, convertedRp, convertedSalvage },
      note: convertedRp ? `${note}（T4 研究点 1:2 折算 +${convertedSalvage} 残骸）` : note,
    };
  }

  /** 发放研究点与残骸材料。 */
  grant(baseReward = {}, kind, note, claimId = null) {
    const credit = this.rewardCredit(scaleReward(baseReward, this.state.difficulty), note);
    const { rp, salvage } = credit.reward;
    if (!rp && !salvage) return;
    return this.change(kind, credit.note, s => {
      s.researchPoints += rp; s.salvage += salvage;
      return credit.reward;
    }, rp, salvage, claimId);
  }

  /** 为节点创建一次圣物抉择，已待选或已领取时不写流水。 */
  offerRelicChoice(runId, node, seed = 'ashwood', wave = 1) {
    const choiceId = `${runId}:${node}`;
    const relics = this.state.relics;
    if (relics.pendingChoices.some(c => c.choiceId === choiceId) || relics.owned.some(r => r.sourceChoiceId === choiceId)
      || this.state.claimedRelicChoices?.includes(choiceId)) return null;
    const choice = rollRelicChoices({ runId, node, seed, wave, difficulty: this.state.difficulty, owned: relics.owned, pendingChoices: relics.pendingChoices });
    this.change('relic-offer', `发现圣物抉择（${node}）`, s => { s.relics.pendingChoices.push(structuredClone(choice)); });
    return choice;
  }

  /** 原子领取候选圣物，保留来源凭据并在有空位时自动装备。 */
  chooseRelic(choiceId, relicId, { autoEquip = true } = {}) {
    const choice = this.state.relics.pendingChoices.find(c => c.choiceId === choiceId);
    if (!choice) throw new Error('圣物抉择已过期或不存在');
    const option = choice.options.find(r => r.id === relicId);
    if (!option) throw new Error('所选圣物不在候选列表内');
    const picked = { ...structuredClone(option), sourceChoiceId: choiceId, obtainedAt: new Date().toISOString() };
    const duplicate = this.state.relics.owned.some(r => r.id === relicId);
    const note = `${duplicate ? '重铸' : '获得'}战术圣物：${picked.name}`;
    const credit = duplicate ? this.rewardCredit({ rp: 8, salvage: 14 }, note) : null;
    const compensation = credit?.reward ?? null;
    this.change('relic-claim', credit?.note ?? note, s => {
      s.relics.pendingChoices = s.relics.pendingChoices.filter(c => c.choiceId !== choiceId);
      const previous = s.relics.owned.findIndex(r => r.id === relicId);
      // 收集池耗尽后允许重复候选；保留被替换来源，防止旧节点再次领取。
      const oldSource = previous >= 0 ? s.relics.owned[previous].sourceChoiceId : null;
      if (oldSource) s.claimedRelicChoices = [...new Set([...(s.claimedRelicChoices ?? []), oldSource])];
      if (previous >= 0) s.relics.owned[previous] = structuredClone(picked);
      else s.relics.owned.push(structuredClone(picked));
      if (compensation) { s.researchPoints += compensation.rp; s.salvage += compensation.salvage; }
      if (autoEquip && s.relics.equipped.length < maxRelicSlots(s.relics.owned) && !s.relics.equipped.includes(relicId)) s.relics.equipped.push(relicId);
    }, compensation?.rp ?? 0, compensation?.salvage ?? 0);
    return { ...picked, duplicateCompensation: compensation };
  }

  /** 原子装备或卸下已拥有的圣物，并检查已解锁的槽位。 */
  equipRelic(relicId, equip = true) {
    const relic = this.state.relics.owned.find(r => r.id === relicId);
    if (!relic) throw new Error('尚未拥有该战术圣物');
    const limit = maxRelicSlots(this.state.relics.owned);
    if (equip && !this.state.relics.equipped.includes(relicId) && this.state.relics.equipped.length >= limit) throw new Error(`最多同时装备 ${limit} 件战术圣物`);
    this.change('relic-equip', `${equip ? '装备' : '卸下'}战术圣物：${relic.name}`, s => {
      if (equip) { if (!s.relics.equipped.includes(relicId)) s.relics.equipped.push(relicId); }
      else s.relics.equipped = s.relics.equipped.filter(id => id !== relicId);
    });
  }

  /** 校验完整装备列表后一次替换，失败时不改变状态或流水。 */
  setEquippedRelics(ids) {
    if (!Array.isArray(ids)) throw new Error('战术圣物装备列表必须是数组');
    const equipped = [...new Set(ids)];
    const limit = maxRelicSlots(this.state.relics.owned);
    if (equipped.length > limit) throw new Error(`最多同时装备 ${limit} 件战术圣物`);
    if (equipped.some(id => !this.state.relics.owned.some(r => r.id === id))) throw new Error('尚未拥有该战术圣物');
    this.change('relic-equip', '调整战术圣物装备', s => { s.relics.equipped = [...equipped]; });
  }

  /** 权限只升不降；返回是否发生了跃迁。 */
  raiseTier(tier, note) {
    if (tier <= this.state.tier) return false;
    this.change('tier', note || `权限跃迁：${tierInfo(tier).title}`, s => { s.tier = tier; });
    return true;
  }

  awakenSpark(){
    if(this.state.sparkAwakened)return false;
    this.change('spark','唤醒初阶火种：开放 Q 槽与首次研究',s=>{s.sparkAwakened=true;});return true;
  }

  awakenWind(){if(this.state.windAwakened)return false;this.change('wind','唤醒风之共鸣：开放 E 槽',s=>{s.windAwakened=true;});return true;}

  /** 记录试炼通关并结算奖励，返回 {first,reward,tierUp}。 */
  clearTrial(id, runId=null) {
    const m = MISSIONS[id], record = this.state.trials[id] || {};
    if(runId&&record.lastRunId===runId)return {first:false,reward:this.rewardCredit({}, '').reward,tierUp:false};
    const tierUp=m.grantsTier>this.state.tier;
    const first = !record.cleared || record.legacy && !record.clears;
    const { reward, note } = this.rewardCredit(scaleReward(first ? ECONOMY.rewards.trialFirstClear[id] : ECONOMY.rewards.trialReplay, this.state.difficulty),
      `${m.short}${first ? '首次通关' : '练习通关'}`);
    this.change('trial', note, s => {
      s.trials[id] = { ...record, lastRunId:runId, cleared: true, clears: (record.clears || 0) + 1, firstClearAt: record.firstClearAt || new Date().toISOString() };
      s.researchPoints += reward.rp; s.salvage += reward.salvage; s.tier=Math.max(s.tier,m.grantsTier);
    }, reward.rp, reward.salvage);
    return { first, reward, tierUp };
  }

  /** 一键跳过五阶教学试炼：幂等标记 T1–T5 完成、唤醒火种与风共鸣并晋升 Tier 3，仅补发未通关层首通基础奖励。 */
  skipTrials() {
    const ids = ['T1', 'T2', 'T3', 'T4', 'T5'];
    const pending = ids.filter(id => !this.state.trials?.[id]?.cleared);
    const needAwaken = !this.state.sparkAwakened || !this.state.windAwakened || this.state.tier < 3;
    if (!pending.length && !needAwaken) {
      return { skipped: [], alreadyUnlocked: true, reward: { rp: 0, salvage: 0 } };
    }
    const base = pending.reduce((sum, id) => {
      const r = ECONOMY.rewards.trialFirstClear[id] || {};
      sum.rp += r.rp || 0;
      sum.salvage += r.salvage || 0;
      return sum;
    }, { rp: 0, salvage: 0 });
    const { reward } = this.rewardCredit(base, '一键跳过教学');
    const note = pending.length
      ? `一键跳过教学试炼（${pending.join('、')}），开放全部玩法`
      : '一键补齐教学权限，开放全部玩法';
    const nowIso = new Date().toISOString();
    this.change('skip-trials', note, s => {
      s.sparkAwakened = true;
      s.windAwakened = true;
      s.tier = Math.max(s.tier ?? 0, 3);
      s.trials ??= {};
      for (const id of pending) {
        const record = s.trials[id] || {};
        s.trials[id] = {
          ...record,
          cleared: true,
          clears: record.clears || 0,
          skipped: true,
          firstClearAt: record.firstClearAt || nowIso,
        };
      }
      s.researchPoints += reward.rp;
      s.salvage += reward.salvage;
    }, reward.rp, reward.salvage);
    return { skipped: pending, alreadyUnlocked: false, reward };
  }

  /** 记录一次区域行动的结果（完成或中途撤离）。 */
  recordRaid({ nodes, success, full }) {
    this.change('raid', `区域行动${success ? '完成' : '撤离'}：恢复 ${nodes} 个节点`, s => {
      s.raid.runs++; if (success) s.raid.successes++; if (full) s.raid.fullRestores++;
      s.raid.bestNodes = Math.max(s.raid.bestNodes, nodes); s.raid.last = { nodes, success, at: new Date().toISOString() };
    });
    return success ? this.raiseTier(MISSIONS.R.grantsTier) : false;
  }

  /** 结算个人探索，保留最深层的构筑与最近五局。 */
  recordAbyssRun({ runId, clearedFloors, difficulty, weapon, skills, relics, boons }) {
    if(this.state.abyss.history.some(run=>run.runId===runId))return;
    const at=new Date().toISOString();
    this.change('abyss','深渊螺旋突破 '+clearedFloors+' 层',s=>{
      const abyss=s.abyss;
      abyss.runs++;
      abyss.totalFloorsCleared+=clearedFloors;
      abyss.last={runId,floor:clearedFloors,difficulty,at};
      abyss.history=[abyss.last,...abyss.history].slice(0,5);
      if(clearedFloors>=abyss.bestFloor&&(clearedFloors>0||!abyss.bestBuild)){
        abyss.bestFloor=clearedFloors;
        abyss.bestBuild={floor:clearedFloors,difficulty,weapon,skills:[...skills],relics:[...relics],boons:[...boons],at};
      }
    });
  }

  /** 计算指定研究模式当前所需研究点（Tier 4 起免费）。 */
  researchCost(mode = 'create') {
    if (this.state.tier >= ECONOMY.freeResearchTier) return 0;
    return ECONOMY.researchCost[mode] ?? ECONOMY.researchCost.create;
  }

  /** 发起研究时预留研究点，通过沙箱试演再结算，失败或取消全额退还。 */
  reserveResearch(mode = 'create', label = '', reservationId = null) {
    if(reservationId && this.state.researchReservations?.[reservationId])throw new Error('研究预留已存在');
    if (!Object.hasOwn(ECONOMY.researchCost, mode)) throw new Error('未知研究模式');
    if (!canResearch(this.state,mode)) throw new Error(mode==='fusion'?'融合魔法需要复合学者（Tier 2）权限':mode==='reforge'?'加强旧魔法需要复合学者（Tier 2）权限':this.state.sparkAwakened?'先通关第一试炼层，解锁术式修订':'先进入第一试炼层觉醒火种，解锁法术工坊');
    if (mode === 'reforge' && this.state.tier < 2) throw new Error('加强旧魔法需要复合学者（Tier 2）权限');
    if (mode === 'fusion' && this.state.tier < 2) throw new Error('融合魔法需要复合学者（Tier 2）权限');
    const cost = this.researchCost(mode);
    if (this.state.researchPoints < cost) throw new Error(`研究点不足（需 ${cost} 点，当前 ${this.state.researchPoints} 点）`);
    this.change('reserve', `预留研究点（${mode}${label ? ' · ' + label : ''}）`, s => {
      s.researchPoints -= cost; s.reservedPoints += cost;
      if(reservationId)(s.researchReservations ||= {})[reservationId]={amount:cost,status:'reserved'};
    }, -cost, 0);
    return cost;
  }

  /** 试演通过入库后核销已预留的研究点。 */
  settleResearch(reserved = 0, label = '', reservationId = null) {
    const reservation=reservationId && this.state.researchReservations?.[reservationId];
    if(reservation && reservation.status!=='reserved')return 0;
    const actual = Math.min(this.state.reservedPoints, Math.max(0, reservation?.amount ?? reserved));
    this.change('settle', `研究通过核销${label ? ' · ' + label : ''}（已消耗预留 ${actual} 点）`, s => {
      s.reservedPoints -= actual;
      if(reservationId)(s.researchReservations ||= {})[reservationId]={amount:actual,status:'settled'};
    }, 0, 0);
    return actual;
  }

  /** 研究失败、中断放弃或取消时全额退还预留的研究点（0 消耗预留也需结清状态）。 */
  refundResearch(reserved = 0, reason = '', reservationId = null) {
    const reservation=reservationId && this.state.researchReservations?.[reservationId];
    if(reservation && reservation.status!=='reserved')return 0;
    const actual = Math.min(this.state.reservedPoints, Math.max(0, reservation?.amount ?? reserved));
    if (!actual) {
      if (reservation) {
        this.change('refund', `结清 0 消耗预留${reason ? ' · ' + reason : ''}`, s => {
          s.researchReservations[reservationId] = { amount: 0, status: 'refunded' };
        }, 0, 0);
      }
      return 0;
    }
    this.change('refund', `退还研究点${reason ? ' · ' + reason : ''}`, s => {
      s.reservedPoints -= actual; s.researchPoints += actual;
      if(reservationId)(s.researchReservations ||= {})[reservationId]={amount:actual,status:'refunded'};
    }, actual, 0);
    return actual;
  }

  /** 保存据点或世界内的默认槽位装配。 */
  setEquipped(slot, skillId) {
    if (!ALL_SLOTS.includes(slot)) return;
    if (!unlockedSlots(this.state).includes(slot)) throw new Error('法术槽尚未解锁');
    this.change('equip', `装配 ${slot.toUpperCase()} 槽`, s => {
      (s.equipped ??= {})[slot] = skillId;
    });
  }

  unequipSlot(slot) {
    if (!ALL_SLOTS.includes(slot)) throw new Error('请选择有效法术槽位');
    this.change('unequip', `卸下 ${slot.toUpperCase()} 槽`, s => { s.equipped ??= {}; delete s.equipped[slot]; });
  }

  /** 删除魔法时移除全部引用槽位，并持久化档案。 */
  unequipSkill(skillId) {
    this.change('unequip', '卸下已删除魔法', s => {
      for (const [slot, id] of Object.entries(s.equipped ?? {})) if (id === skillId) delete s.equipped[slot];
      if (s.chips?.companion === skillId) s.chips.companion = null;
      if (s.chips?.anchor === skillId) s.chips.anchor = null;
    });
  }

  setChip(slot, skillId) {
    if (!['companion', 'anchor'].includes(slot)) throw new Error('无效的共鸣芯片槽位');
    if (slot === 'companion' && this.state.tier < 2) throw new Error('达到复合学者（Tier 2）后开放巡修员共鸣芯片槽');
    if (slot === 'anchor' && this.state.tier < 3) throw new Error('达到地区守护者（Tier 3）后开放哨戒锚点芯片槽');
    this.change('chip', slot === 'companion' ? '巡修员芯片' : '哨戒锚点芯片', s => { s.chips[slot] = skillId || null; });
  }

  recordCodex(entryId, detail = null) {
    const first = !this.hasCodex(entryId);
    if (!first && (detail === null || Object.hasOwn(this.state.codexDetails, entryId))) return false;
    this.change('codex', entryId, s => {
      if (first) s.codex.push(entryId);
      if (detail !== null) Object.defineProperty(s.codexDetails, entryId, {
        value: structuredClone(detail), enumerable: true, configurable: true, writable: true,
      });
    });
    return first;
  }

  /** 返回图鉴的独立只读副本，保留旧版 ID 数组结构。 */
  hasCodex(entryId) { return this.state.codex.includes(entryId); }
  getCodexEntries() { return frozenCopy(this.state.codex); }

  /** 记录精简位图图鉴发现（物种/伏击/新词缀/阵型/秘典法术）；首次发现奖励 +3 研究点。 */
  recordBestiaryDiscovery(kind, id) {
    if (typeof id !== 'string' || !id) return { first: false };
    let bucket, index, label;
    if (kind === 'species') {
      bucket = 's'; index = BESTIARY_SPECIES_IDS.indexOf(id); label = '图鉴·发现物种';
    } else if (kind === 'ambush' || kind === 'affix' || kind === 'role') {
      bucket = 'a'; index = BESTIARY_FLAG_IDS.indexOf(`${kind}:${id}`); label = '图鉴·记录异变';
    } else if (kind === 'codex' || kind === 'spell') {
      bucket = 'c'; index = BESTIARY_CODEX_IDS.indexOf(id); label = '图鉴·收录秘典';
    } else return { first: false };
    if (index < 0 || index > 52) return { first: false };
    const current = normalizeBestiary(this.state.bestiary);
    if (hasMaskBit(current[bucket], index)) return { first: false };
    const credit = this.rewardCredit({ rp: BESTIARY_REWARD_RP }, `${label}：${id}`);
    const { rp, salvage } = credit.reward;
    this.change('bestiary', credit.note, s => {
      const next = normalizeBestiary(s.bestiary);
      next[bucket] = setMaskBit(next[bucket], index);
      s.bestiary = next;
      s.researchPoints += rp;
      s.salvage += salvage;
    }, rp, salvage);
    return { first: true, reward: credit.reward };
  }

  /** 持久化切换当前剑种。 */
  setDifficulty(key) {
    if(typeof key!=='string'||!Object.hasOwn(DIFFICULTIES,key))throw new Error('未知灾变难度');
    if(this.state.difficulty!==key)this.change('difficulty','切换难度：'+DIFFICULTIES[key].label,s=>{s.difficulty=key;});
  }

  setWeapon(weapon) {
    if (!Object.hasOwn(WEAPONS, weapon)) throw new Error('未知剑种');
    this.change('weapon', `切换剑种：${WEAPONS[weapon].label}`, s => { s.weapon = weapon; });
  }

  setCompanionKind(kind) {
    if (typeof kind !== 'string' || !Object.hasOwn(COMPANION_VARIANTS, kind)) throw new Error('未知伙伴形态');
    const cfg = COMPANION_VARIANTS[kind];
    if (this.state.companionKind !== kind) this.change('companion-kind', cfg.name, s => { s.companionKind = kind; });
    return cfg;
  }

  /** 计算整备强化对角色的当前加成（宿主属性修饰，不改写生成代码）。 */
  bonuses() {
    const u = this.state.upgrades || {};
    return applyOverclockModifiers({
      swordWaveLevel:u.swordWave||0,
      ...(u.swordFinisher ? {swordFinisherLevel:u.swordFinisher} : {}),
      maxHpBonus: (u.maxHp || 0) * ECONOMY.upgrades.maxHp.step,
      maxManaBonus: (u.maxMana || 0) * ECONOMY.upgrades.maxMana.step,
      shieldCapBonus: (u.shieldCap || 0) * ECONOMY.upgrades.shieldCap.step,
      cooldownScale: +(1 - (u.slotCooldown || 0) * ECONOMY.upgrades.slotCooldown.step).toFixed(4),
      areaScale: +(1 + (u.slotArea || 0) * ECONOMY.upgrades.slotArea.step).toFixed(4),
    }, this.state.overclock);
  }

  checkSalvageCost(cost) {
    if (!Number.isInteger(cost) || cost <= 0) throw new Error('残骸消耗必须为正整数');
    if (this.state.salvage < cost) throw new Error(`残骸材料不足（需 ${cost}，当前 ${this.state.salvage}）`);
  }

  spendSalvage(cost, kind, note) {
    this.checkSalvageCost(cost);
    this.change(kind, note, s => { s.salvage -= cost; }, 0, -cost);
  }

  overclockUnlocked() {
    return this.state.tier >= ECONOMY.freeResearchTier || Object.entries(ECONOMY.upgrades)
      .every(([key, cfg]) => (this.state.upgrades[key] ?? 0) >= cfg.costs.length);
  }

  overclockStatus() {
    const levels = this.state.overclock, cfg = ECONOMY.overclock;
    const percent = (level, step) => Math.round(level * step * 100);
    const effects = {
      resonanceMastery: `全七系伤害 +${percent(levels.resonanceMastery, cfg.resonanceMastery.step)}%`,
      breakBonus: `破防伤害 +${percent(levels.breakBonus, cfg.breakBonus.step)}%`,
      openingShield: `开局护盾 +${levels.openingShield * cfg.openingShield.shieldStep} · 上限 +${levels.openingShield * cfg.openingShield.capStep}`,
      rerollDiscount: `重随消耗 −${Math.min(Math.round((1 - ECONOMY.abyssReroll.minFactor) * 100), percent(levels.rerollDiscount, cfg.rerollDiscount.step))}%`,
    };
    return Object.entries(cfg).map(([key, { label, desc, baseCost, stepCost, maxLevel = null }]) => {
      const level = levels[key];
      const capped = maxLevel != null && level >= maxLevel;
      return { key, label, desc, level, maxLevel, nextCost: capped ? null : baseCost + level * stepCost, effectSummary: effects[key] };
    });
  }

  buyOverclock(key) {
    if (!this.overclockUnlocked()) throw new Error('超限精炼尚未解锁');
    if (typeof key !== 'string' || !Object.hasOwn(ECONOMY.overclock, key)) throw new Error('未知超限精炼项目');
    const cfg = ECONOMY.overclock[key], level = this.state.overclock[key];
    if (cfg.maxLevel != null && level >= cfg.maxLevel) throw new Error('该项超限精炼已达最高等级');
    const cost = cfg.baseCost + level * cfg.stepCost;
    this.checkSalvageCost(cost);
    this.change('overclock', `超限精炼：${cfg.label} Lv.${level + 1}`, s => {
      s.salvage -= cost;
      s.overclock[key] = level + 1;
    }, 0, -cost);
    return this.overclockStatus().find(item => item.key === key);
  }

  /** 列出全部 5 项整备强化的当前等级与下一级消耗。 */
  upgradeStatus() {
    return Object.entries(ECONOMY.upgrades).map(([key, cfg]) => {
      const level = this.state.upgrades[key] || 0;
      const maxLevel = cfg.costs.length;
      const nextCost = level < maxLevel ? cfg.costs[level] : null;
      return { key, label: cfg.label, step: cfg.step, level, maxLevel, nextCost };
    });
  }

  /** 在前哨整备处消耗残骸材料购买一级属性修饰。 */
  buyUpgrade(key) {
    const cfg = ECONOMY.upgrades[key];
    if (!cfg) throw new Error('未知强化项目');
    const level = this.state.upgrades[key] || 0;
    if (level >= cfg.costs.length) throw new Error('该项强化已达最高等级');
    const cost = cfg.costs[level];
    if (this.state.salvage < cost) throw new Error(`残骸材料不足（需 ${cost}，当前 ${this.state.salvage}）`);
    this.change('upgrade', `整备强化：${cfg.label} Lv.${level + 1}`, s => {
      s.salvage -= cost; s.upgrades[key] = level + 1;
    }, 0, -cost);
    return this.upgradeStatus().find(x => x.key === key);
  }

  /** 最近的流水记录，新的在前。 */
  ledger(limit = 20) { return this.store.listLedger(limit); }

  /** 供界面展示的档案快照。 */
  public() {
    if(this.publicVersion===this.version)return this.publicCache;
    const info = tierInfo(this.state.tier);
    this.publicCache=frozenCopy({
      ...this.state,
      companionVariants: COMPANION_VARIANTS,
      difficulties: DIFFICULTIES,
      title: info.title,
      tierBrief: tierBriefFor(this.state),
      researchFree: this.state.tier >= ECONOMY.freeResearchTier,
      rpToSalvageRate: ECONOMY.rpToSalvageRate,
      overclockUnlocked: this.overclockUnlocked(),
      overclockList: this.overclockStatus(),
      bonuses: this.bonuses(),
      maxEquippedRelics: maxRelicSlots(this.state.relics.owned),
      relicCatalogCount: RELIC_CATALOG.length,
      staticModifiers: mergeRelicModifiers(this.state.relics, this.bonuses()),
      unlockedSlots: unlockedSlots(this.state),
      weapons: WEAPONS,
      upgradeList: this.upgradeStatus(),
      inspirationTags: INSPIRATION_TAGS,
      ledger: this.ledger(12),
    });
    this.publicVersion=this.version;return this.publicCache;
  }
}
