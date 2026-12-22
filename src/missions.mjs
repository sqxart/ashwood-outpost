import { RUIN_TEMPLATES } from './pieces.mjs';
import { seedNumber, GENERATOR_VERSION, GENERATOR_VERSION_V2 } from './generator.mjs';

/**
 * 场景与任务定义：据点出发的所有入口（五阶试炼、随机区域行动、持久世界 A/B/C）。
 * 1a 阶段试炼层与区域行动沿用前哨主楼灰盒，以信标作为目标节点；第二、三批替换为正式关卡。
 */

/** 持久世界存档位。 */
export const PERSISTENT_SLOTS = ['A', 'B', 'C'];
export const DEFAULT_WORLD_PRESETS = Object.freeze([...PERSISTENT_SLOTS]);

/** 世界模式枚举，供生成选项与后续世界胶水共用。 */
export const WORLD_KINDS = Object.freeze({ TRIAL: 'trial', RAID: 'raid', ABYSS: 'abyss', PERSISTENT: 'persistent' });

/**
 * 优先使用世界对象的有效模式，否则根据任务或实例 ID 推导模式。
 * @param {object|string} worldOrId 世界对象或世界 ID。
 * @returns {'trial'|'raid'|'abyss'|'persistent'} 世界模式。
 */
export function worldKindFor(worldOrId) {
  if (worldOrId && typeof worldOrId === 'object' && Object.values(WORLD_KINDS).includes(worldOrId.kind)) return worldOrId.kind;
  const id = typeof worldOrId === 'string' ? worldOrId : worldOrId?.id;
  if (MISSIONS[id]?.kind === 'trial' || /^trial-/.test(id)) return WORLD_KINDS.TRIAL;
  if (MISSIONS[id]?.kind === 'raid' || /^raid-/.test(id)) return WORLD_KINDS.RAID;
  if (MISSIONS[id]?.kind === 'abyss' || /^abyss-/.test(id)) return WORLD_KINDS.ABYSS;
  return WORLD_KINDS.PERSISTENT;
}

/**
 * 从世界记录提取区块生成选项，兼容没有版本及蓝图修订号的旧记录。
 * @param {object} world 世界记录。
 * @returns {object} 生成版本、世界模式与蓝图修订号。
 */
export function chunkOptionsForWorld(world) {
  return { version: world?.version || GENERATOR_VERSION, worldKind: worldKindFor(world), blueprintRev: world?.blueprint_rev ?? 1,
    ...(world?.worldModifiers ? {worldModifiers:world.worldModifiers} : {}) };
}

/** 信标锚点 ID 以楼层结尾或对应遗迹核心：device-ground/upper/basement 或 ruin-*:device-core。 */
const NODE = {
  ground: '大厅终端',
  upper: '露台中继器',
  basement: '地下供能器',
  'ruin-skybridge': '断桥风廊核心',
  'ruin-aqueduct': '沉渠古庭核心',
  'ruin-observatory': '棱镜观测台核心',
};
export const RUIN_NODE_ALIAS = Object.freeze({
  'ruin-skybridge': 'upper',
  'ruin-aqueduct': 'basement',
  'ruin-observatory': 'ground',
});
export const resolveRaidNode = rawNode => RUIN_NODE_ALIAS[rawNode] || rawNode;

export const MISSIONS = {
  T1: {
    id: 'T1', kind: 'trial', order: 1, grantsTier: 1, requiresTier: 0,
    name: '第一试炼层 · 断墙哨卡', short: '断墙哨卡',
    goal: '入口石碑借雷法击中导雷桩开门，下至地下层击败守卫后点亮地下终端。',
    teaches: '借用秘典 · 导雷桩破障 · B1 终端激活',
    nodes: ['ground'], need: 1,
  },
  T2: {
    id: 'T2', kind: 'trial', order: 2, grantsTier: 2, requiresTier: 1,
    name: '第二试炼层 · 沉降风井', short: '沉降风井',
    goal: '点亮露台中继器与地下供能器，取得风之共鸣。',
    teaches: 'E 槽 · 风法驱雾 · 感风叶轮升台 · 推落地形杀',
    nodes: ['upper', 'basement'], need: 2,
  },
  T3: {
    id: 'T3', kind: 'trial', order: 3, grantsTier: 3, requiresTier: 2,
    name: '第三试炼层 · 裂谷断桥站', short: '裂谷断桥站',
    goal: '折跃入安全前庭，演武过载破甲并借棱镜折射开闸，点亮门后维护终端。',
    teaches: '空间折跃 · 把控过载破甲 · 棱镜折射',
    nodes: ['ground'], need: 1,
  },
  T4: {
    id: 'T4', kind: 'trial', order: 4, grantsTier: 3, requiresTier: 3,
    name: '第四试炼层 · 古木幽影庭', short: '古木幽影庭',
    goal: '在古木压板部署图腾点亮大厅终端，并在地下贴栅击破暗影核心点亮地下供能器。',
    teaches: '植物图腾压板 · 暗影穿障',
    nodes: ['ground', 'basement'], need: 2,
  },
  T5: {
    id: 'T5', kind: 'trial', order: 5, grantsTier: 3, requiresTier: 3, requiresTrial: 'T4',
    affixes: ['abyss-corrosion', 'warded-elites'],
    name: '第五试炼层 · 深层星轨核心', short: '深层星轨核心',
    goal: '突破深渊紫晶防线，协同恢复三层核心节点。',
    teaches: '多节点立体防线 · 附魔连招 · 跨槽共鸣协同',
    nodes: ['ground', 'upper', 'basement'], need: 3,
  },
  R: {
    id: 'R', kind: 'raid', order: 6, grantsTier: 4, requiresTier: 3, requiresTrial: 'T5',
    name: '随机区域行动 · 恢复灰林前哨网络', short: '随机区域行动',
    goal: '突破七层裂隙连战，按需抉择战场与整备路线并击败深层首领。',
    teaches: '七房裂隙连战 · 多路线构筑',
    nodes: ['ground', 'upper', 'basement'], need: 2,
  },
  ABYSS: {
    id: 'ABYSS', kind: 'abyss', order: 7, grantsTier: 4, requiresTier: 3, requiresTrial: 'T5',
    name: '无尽试炼 · 深渊螺旋', short: '深渊螺旋',
    goal: '逐层深入无尽立体试炼，每层抉择瞬态增幅，每 3 层整备、每 5 层战首领、每 10 层迎异变。',
    teaches: '无尽递进 · 瞬态构筑 · 个人深度纪录',
    nodes: ['ground'], need: 1,
  },
};

/** 判断世界 ID 是否为一次性任务实例（试炼或区域行动）。 */
export const isMission = id => Object.hasOwn(MISSIONS, id);

/** 由信标实体 ID 解析楼层节点键；不是信标返回 null。 */
export function nodeOf(entityId) {
  const id = String(entityId || '');
  const m = /device-(ground|upper|basement)$/.exec(id);
  if (m) return m[1];
  return /^(ruin-[a-z0-9-]+):device-core$/.exec(id)?.[1] ?? (id === 'device-core' ? 'device-core' : null);
}
export const nodeName = node => NODE[node] || node;

/** raid-* 种子选择主题；旧任务定义与节点数组继续由调用方显式迁移。 */
export function raidTemplateFor(seed) {
  const ids = Object.keys(RUIN_TEMPLATES), id = ids[seedNumber(String(seed)) % ids.length];
  return { id, templateId: id, name: RUIN_TEMPLATES[id].name };
}

/** 供恢复入口使用的纯判定；返营与一次性结算仍由世界宿主负责。 */
export function shouldForceCampLegacyRaid(world, mission = world?.state?.mission) {
  if (!world || mission?.id !== 'R' || mission.completed || mission.settled || mission.failed) return false;
  if (world.version === GENERATOR_VERSION_V2) return false;
  return world.version === GENERATOR_VERSION || world.version == null && mission.nodes?.some(node => Object.hasOwn(NODE, node)) === true;
}

/** 新建任务运行状态，保存在世界的可持久化状态中。 */
export function missionState(id, seed) {
  const m = MISSIONS[id];
  return { id, runId:crypto.randomUUID(), progress:{}, kind: m.kind, seed, nodes: [...m.nodes], need: m.need, restored: [], completed: false, settled: false, failed: false };
}

/**
 * 计算据点各入口的开放状态，供界面与服务端校验共用。
 * @param {object} profile 长期档案
 * @param {Array} worlds 已存在的持久世界
 */
export function hubEntries(profile, worlds) {
  const tier = profile.tier;
  const trials = ['T1', 'T2', 'T3', 'T4', 'T5'].map(id => {
    const m = MISSIONS[id], record = profile.trials[id] || {};
    const locked = tier < m.requiresTier ? `需要先通过${MISSIONS['T' + (m.order - 1)].short}` : m.requiresTrial && !profile.trials[m.requiresTrial]?.cleared ? `需要先通过${MISSIONS[m.requiresTrial].short}` : null;
    return { id, name: m.name, short: m.short, goal: m.goal, teaches: m.teaches, grantsTier: m.grantsTier, cleared: Boolean(record.cleared), skipped: Boolean(record.skipped), clears: record.clears || 0, legacy: Boolean(record.legacy), locked };
  });
  const progress = profile.raid ?? {};
  const count = value => Number.isSafeInteger(value) && value >= 0 ? value : 0;
  const previous = progress.last;
  const last = previous && typeof previous === 'object' ? {
    nodes: count(previous.nodes), success: previous.success === true,
    at: typeof previous.at === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(previous.at) ? previous.at : null,
  } : null;
  const raid = { id: MISSIONS.R.id, name: MISSIONS.R.name, goal: MISSIONS.R.goal, locked: tier < 3 ? '需要先通过第三试炼层，成为地区守护者' : !profile.trials?.T5?.cleared ? '需要先通过第五试炼层 · 深层星轨核心' : null, runs: count(progress.runs), successes: count(progress.successes), fullRestores: count(progress.fullRestores), bestNodes: count(progress.bestNodes), last };
  const abyss = { id: 'ABYSS', name: MISSIONS.ABYSS.name, goal: MISSIONS.ABYSS.goal,
    locked: tier < 3 ? '需要先通过第三试炼层，成为地区守护者' : !profile.trials?.T5?.cleared ? '需要先通过第五试炼层 · 深层星轨核心' : null,
    runs: 0, bestFloor: 0, totalFloorsCleared: 0, last: null, bestBuild: null, history: [], ...(profile.abyss || {}) };
  const canCreatePersistent=Boolean(tier>=3&&profile.trials?.T5?.cleared);
  if(worlds===null)return {trials,raid,persistent:null,canCreatePersistent,abyss};
  const byId=new Map(worlds.map(w=>[w.id,w]));
  const persistent=DEFAULT_WORLD_PRESETS.map(id=>({
    id,world:byId.get(id)||null,preset:true,
    locked:!byId.has(id)&&!canCreatePersistent?'通过第五试炼层后可创建新的持久世界':null,
  }));
  const custom=worlds.filter(w=>!DEFAULT_WORLD_PRESETS.includes(w.id))
    .sort((a,b)=>String(a.created_at??'').localeCompare(String(b.created_at??'')));
  for(const w of custom)persistent.push({id:w.id,world:w,preset:false,locked:null});
  return { trials, raid, persistent, canCreatePersistent, abyss };
}
