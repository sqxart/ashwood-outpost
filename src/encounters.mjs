import { registerSimSystem, unregisterSimSystem } from './sim-hooks.mjs';
import { bodyBlocked } from './space.mjs';
import { chestRewardMessage, chestReward } from './field-sites.mjs';
import { scaleReward } from './economy.mjs';
import { tuneMonster } from './monster-affixes.mjs';
import { equipDefector } from './nemesis.mjs';
import { settleBountyTrial } from './rogue-events.mjs';
import { composeEncounter, applyMemberToEntity } from './encounter-director.mjs';

/** 遭遇系统的显式注册标识。 */
export const ENCOUNTER_SYSTEM_ID = 'encounters';
/** 遗迹核心使用的三种遭遇。 */
export const ENCOUNTER_KINDS = Object.freeze(['hold', 'prism-seal', 'defector']);
const contexts = new WeakMap();

/** 判断信标是否为遗迹核心，不影响普通世界与试炼信标。 */
function isCore(e) { return e?.id === 'device-core' || String(e?.id || '').endsWith(':device-core'); }

/** 仅在弱引用中保存宿主服务，不将档案或任务引用写进世界 JSON。 */
function rememberContext(w, ctx = {}) {
  const merged = { ...contexts.get(w), ...ctx };
  contexts.set(w, merged);
  return merged;
}

/** 从恢复上下文获取本次行动标识；持久世界使用世界 ID。 */
function runIdOf(w, ctx) { return ctx?.mission?.runId || w?.mission?.runId || w?.worldInstanceId || ctx?.world?.id || 'world'; }

/** 由世界种子和信标 ID 确定旧存档核心的遭遇类型。 */
function encounterKind(w, e) {
  let hash = 2166136261;
  for (const ch of `${w?.seed || 'ashwood'}:${e.id}`) hash = Math.imul(hash ^ ch.charCodeAt(0), 16777619);
  return ENCOUNTER_KINDS[(hash >>> 0) % ENCOUNTER_KINDS.length];
}

/** 在核心同一实心平面寻找落点，避开墙、洞、交通端点及已有实体。 */
function spawnPoints(w, e, count) {
  const structures = w.space?.structures ?? [];
  const structure = structures.find(s => s.surfaces.some(f => f.id === e.surfaceId));
  const surface = structure?.surfaces.find(f => f.id === e.surfaceId);
  const points = [];
  for (const radius of [3.2, 4.4, 2.2, 5.5]) for (let i = 0; i < 16; i++) {
    const angle = i * Math.PI / 8;
    const point = { x: Math.round((e.x + Math.cos(angle) * radius) * 1e6) / 1e6,
      y: Math.round((e.y + Math.sin(angle) * radius) * 1e6) / 1e6,
      z: e.z ?? 0, surfaceId: e.surfaceId ?? 'terrain', layer: e.layer ?? 'ground' };
    const inside = r => point.x >= r[0] - .7 && point.x <= r[2] + .7 && point.y >= r[1] - .7 && point.y <= r[3] + .7;
    if (surface && (surface.walkable === false || surface.zEnd !== undefined || point.x < surface.rect[0] + .8 || point.x > surface.rect[2] - .8
      || point.y < surface.rect[1] + .8 || point.y > surface.rect[3] - .8 || (surface.holes ?? []).some(inside))) continue;
    if (w.space && (!surface || bodyBlocked(w.space, point, .65))) continue;
    if ((structure?.links ?? []).some(l => [l.start, l.end].some(p => Math.abs((p.z ?? 0) - point.z) < 1.6 && Math.hypot(p.x - point.x, p.y - point.y) < 1.8))) continue;
    if (w.grid && ((!w.space && (point.x < 1 || point.y < 1 || point.x > w.grid.width - 1 || point.y > w.grid.height - 1))
      || (w.grid.walls ?? []).some(([x, y]) => Math.abs(point.x - x - .5) < 1.2 && Math.abs(point.y - y - .5) < 1.2))) continue;
    if ([...(w.props ?? []), ...(w.enemies ?? []), ...points].some(p => p !== e && (p.hp === undefined || p.hp > 0)
      && Math.abs((p.z ?? 0) - point.z) < 1.6 && Math.hypot(p.x - point.x, p.y - point.y) < 1.3)) continue;
    points.push(point);
    if (points.length === count) return points;
  }
  throw new Error(`核心 ${e.id} 周边缺少安全遭遇落点`);
}

/** 创建与现有敌方 AI 兼容的实体，时间字段仅使用有限数值。 */
function makeEnemy(w, e, point, id, kind, hp, name) {
  const enemy={ id, kind, name, ...point, hp, maxHp: hp, team: 'enemy', encounterBeaconId: e.id,
    homeX: point.x, homeY: point.y, homeZ: point.z, homeSurfaceId: point.surfaceId,
    cooldown: (w.time ?? 0) + 1.5, windup: 0, rush: 0, stunUntil: 0, burnUntil: 0 };
  tuneMonster(w,enemy);return enemy;
}

/** 每波最多补充两名敌兵；达到同场四名上限时等待空位。 */
function spawnHoldWave(w, e) {
  const enc = e.encounter;
  const alive = (w.enemies ?? []).filter(p => p.encounterBeaconId === e.id && p.hp > 0).length;
  const count = Math.min(2, 4 - alive);
  if (!count) return;
  const points = spawnPoints(w, e, count);
  const squad = composeEncounter({ seed: w.seed ?? 'ashwood', key: `${e.id}:wave-${enc.wave}`,
    level: Math.max(2, (enc.wave ?? 0) + 2), deck: w.ext?.encounterDirector?.deck ?? null, size: Math.max(2, count) });
  for (const [i, point] of points.entries()) {
    const kind = i === 0 ? 'rusher' : 'ranger';
    const enemy = makeEnemy(w, e, point, `${e.id}:wave-${enc.wave}-${i}`, kind, kind === 'rusher' ? 42 : 36, kind === 'rusher' ? '遗迹突袭者' : '遗迹哨兵');
    const member = squad.members[i];
    if (member) applyMemberToEntity(enemy, member, squad, { overrideSpecies: false });
    (w.enemies ??= []).push(enemy);
  }
  enc.wave++;
}

/** 首次触发时一次生成遭遇目标，后续 tick 不重复生成。 */
function startEncounter(w, e) {
  const enc = e.encounter;
  if (enc.kind === 'prism-seal') {
    const points = spawnPoints(w, e, 2);
    enc.sealIds = points.map((point, i) => `${e.id}:seal-${i}`);
    for (const [i, point] of points.entries()) (w.props ??= []).push({ id: enc.sealIds[i], kind: 'crate', name: '符文封印晶柱',
      sealCrystal: true, sealBeaconId: e.id, ward: 'magic', hp: 28, maxHp: 28, ...point });
    enc.refractProgress = 0;
  } else if (enc.kind === 'defector') {
    const [point] = spawnPoints(w, e, 1);
    enc.defectorId = `${e.id}:defector`;
    const defector = { ...makeEnemy(w, e, point, enc.defectorId, 'defector', 160, '遗址流亡术士'),
      elite: true, tacticalMode: true, cooldownUntil: (w.time ?? 0) + 1.5 };
    equipDefector(w, defector, contexts.get(w)?.library);
    (w.enemies ??= []).push(defector);
  } else {
    enc.wave = 0;
    spawnHoldWave(w, e);
  }
  enc.state = 'active';
  enc.startedAt = w.time ?? 0;
}

/** 统计仍存活或尚未载入的封印；缺失实体不能冒充已击破。 */
function remainingSeals(w, enc) {
  return (enc.sealIds ?? []).filter(id => { const seal = w.props?.find(p => p.id === id); return !seal || !(seal.hp <= 0); }).length;
}

/** 启动或查询遗迹核心门禁，返回拦截文案；完成和普通信标均放行。 */
export function checkBeaconGate(w, e, ctx = {}) {
  if (!e || e.kind !== 'beacon') return null;
  if (!e.encounter && !isCore(e)) return null;
  rememberContext(w, ctx);
  if (!e.encounter) {
    const kind = encounterKind(w, e);
    e.encounter = { kind, progress: 0, duration: kind === 'hold' ? 30 : 0, state: 'pending' };
  }
  const enc = e.encounter;
  if (enc.state === 'cleared') return null;
  if (enc.state === 'pending') {
    startEncounter(w, e);
    if (enc.kind === 'hold') return '【微光充能协防】核心阵列开始充能（0 / 30 秒），请留在核心 7.5 米内抵御袭扰。';
    if (enc.kind === 'prism-seal') return '【机关破盾阵列】核心被源能护盾封锁，请用法术或棱镜折射击碎周边 2 座符文封印晶柱。';
    return '【宿敌驻守】「遗址流亡术士」正在拦截共鸣，击败驻守宿敌后方可点亮核心。';
  }
  if (enc.kind === 'hold') return `【微光充能协防】充能进度 ${Math.floor(enc.progress)} / ${enc.duration} 秒，请留在核心附近完成协防。`;
  if (enc.kind === 'prism-seal') return `【机关破盾阵列】仍有 ${remainingSeals(w, enc)} 座符文封印晶柱未击破，击碎后方可点亮核心。`;
  return '【宿敌驻守】「遗址流亡术士」仍在场，击败驻守宿敌后方可点亮核心。';
}

/** 一次结算已击破挑战箱，标记回收以避免通用木箱奖励重复发放。 */
export function triggerChallengeChest(w, chest, ctx = {}) {
  if (chest?.kind !== 'crate' || !chest.challengeChest || !(chest.hp <= 0) || chest.chestState === 'claimed') return { claimed: false };
  const context = rememberContext(w, ctx);
  if (!context.profile) {
    chest.pendingChestClaim = true;
    return { claimed: false, pending: true };
  }
  const runId = runIdOf(w, context);
  context.profile.grant(chestReward, 'challenge-chest', `开启${chest.name}`, `${runId}:${chest.id}`);
  const choice = context.profile.offerRelicChoice(runId, chest.id, w.seed || 'ashwood', (w.mission?.roomIndex ?? 0) + 1);
  chest.chestState = 'claimed';
  chest.defeated = true;
  chest.salvaged = true;
  delete chest.pendingChestClaim;
  return { claimed:true, ...scaleReward(chestReward,context.profile.state?.difficulty), choice,
    message:chestRewardMessage(context.profile.state?.difficulty, context.profile.state?.tier) };
}

/** 悬赏沿用遭遇系统的受伤与步进钩子，仅检查当前房间。 */
function checkBountyTrial(w) {
  const m = w?.mission;
  if (!(m?.abyss || m?.gauntlet)) return;
  const room = m.abyss ? m.rooms?.[0] : m.rooms?.[m.roomIndex];
  if (room?.bountyTrial && !room.bountyTrial.claimed) settleBountyTrial(w, room, contexts.get(w));
}

/** 推进相对充能、目标击破和挑战箱结算；不按绝对世界时间跳过协防。 */
function step(w, dt) {
  checkBountyTrial(w);
  for (const e of w.props ?? []) {
    if (e.kind === 'crate' && e.challengeChest && e.hp <= 0) triggerChallengeChest(w, e);
    const enc = e.kind === 'beacon' ? e.encounter : null;
    if (enc?.state !== 'active') continue;
    if (enc.kind === 'hold') {
      if (w.player && Math.hypot(w.player.x - e.x, w.player.y - e.y) <= 7.5 && Math.abs((w.player.z ?? 0) - (e.z ?? 0)) < 1.6) {
        enc.progress = Math.min(enc.duration, enc.progress + (Number.isFinite(dt) ? Math.max(0, dt) : 0));
      }
      if (enc.wave < 3 && enc.progress >= enc.wave * 10) spawnHoldWave(w, e);
      if (enc.progress >= enc.duration) enc.state = 'cleared';
    } else if (enc.kind === 'prism-seal') {
      if (enc.refractProgress >= 2) for (const seal of w.props) if (enc.sealIds.includes(seal.id)) seal.hp = 0;
      if (enc.sealIds?.length === 2 && remainingSeals(w, enc) === 0) enc.state = 'cleared';
    } else if (enc.kind === 'defector' && enc.defectorId) {
      const enemy = w.enemies?.find(p => p.id === enc.defectorId);
      // In the standalone simulation an explicitly removed enemy is gone. In
      // a streaming world the same absence can mean its chunk is asleep.
      if (enemy?.defeated || enemy?.hp <= 0 || enc.defectorDefeated || !enemy&&!contexts.get(w)?.store) enc.state = 'cleared';
    }
  }
}

/** 只统计已实际命中的折射束，避免把被墙阻挡的折射尝试计入破盾。 */
function onHit(w, hit) {
  const source = hit?.source;
  if (source?.kind !== 'refract-beam') return;
  const prism = w.props?.find(p => p.kind === 'refract-prism' && p.id === source.prismId);
  if (!prism) return;
  for (const e of w.props) {
    const enc = e.encounter;
    if (e.kind !== 'beacon' || enc?.kind !== 'prism-seal' || enc.state !== 'active' || !(w.time > enc.startedAt)
      || !prism.surfaceId || prism.surfaceId !== e.surfaceId) continue;
    enc.refractProgress = (enc.refractProgress ?? 0) + 1;
  }
}

/** 受伤后立即结算挑战箱，其他目标仍由统一步进检查完成条件。 */
function onDamage(w, target) {
  checkBountyTrial(w);
  if(target?.kind==='defector' && target.hp<=0) {
    target.defeated=true;
    const core=w.props.find(e=>e.encounter?.defectorId===target.id);
    if(core) core.encounter.defectorDefeated=true;
  }
  if (target?.challengeChest) return triggerChallengeChest(w, target);
}

// A roaming guard may die while its core sleeps in a different chunk.
export function restoreEncounterGuards(w,store,worldId) {
  for(const core of w.props) {
    const enc=core.encounter;
    if(enc?.kind!=='defector'||enc.state!=='active')continue;
    const guard=w.enemies.find(e=>e.id===enc.defectorId)??store.entity(worldId,enc.defectorId);
    if(guard?.defeated||guard?.hp<=0)enc.state='cleared';
  }
}

/** 世界恢复时仅缓存服务上下文，实体上的遭遇状态继续沿用存档。 */
function onEnter(w, ctx = {}) { rememberContext(w, ctx); }

/** 核心或本次任务目标点亮后，按原始节点键创建幂等圣物抉择。 */
function onBeaconLit(w, e, ctx = {}) {
  if (e?.kind !== 'beacon') return;
  const context = rememberContext(w, ctx);
  const mission = context.mission ?? w.mission;
  const nodeKey = isCore(e) ? String(e.id).replace(/:device-core$/, '')
    : /device-(ground|upper|basement)$/.exec(String(e.id))?.[1] ?? (mission?.nodes?.includes(e.id) ? e.id : null);
  if (!isCore(e) && (!nodeKey || !mission?.nodes?.includes(nodeKey))) return;
  return context.profile?.offerRelicChoice?.(runIdOf(w, context), nodeKey, w.seed || 'ashwood', (mission?.roomIndex ?? 0) + 1) ?? null;
}

/** 显式、可重复注册；导入模块不改变全局模拟系统列表。 */
export function registerEncountersSystem() {
  const system = { id: ENCOUNTER_SYSTEM_ID, priority: 35, checkBeaconGate, step, onDamage, onHit, onEnter, onBeaconLit };
  registerSimSystem(system);
  return system;
}

/** 注销系统，供宿主切换或单测隔离清理。 */
export const unregisterEncountersSystem = () => unregisterSimSystem(ENCOUNTER_SYSTEM_ID);
