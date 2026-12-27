import { sha256Hex } from './crypto-compat.mjs';
import { keyAt } from './chunk-key.mjs';
import { inspectionKey } from './caster.mjs';
import { normalizeAbility, handlesAbilityEvent } from '../ability.mjs';
import { trialAbility } from '../trial.mjs';
import { buildCasterContext, castAs, damage, distance, lineClear, move, navigation, wall } from '../world.mjs';
import { fireMonsterBolt, monsterSpeed, monsterCooldown } from './monster-affixes.mjs';
import { seedNumber, isV3Plus, v3SpawnSafe } from './generator.mjs';
import { isMission } from './missions.mjs';
import * as space from './space.mjs';
import { registerSimSystem, unregisterSimSystem } from './sim-hooks.mjs';
import { CODEX_ENEMY_SPELLS, codexEnemySpell } from './codex-enemy-pool.mjs';
import { CODEX_ELITE_CAST, DEFECTOR_CAST, canStartEnemyProgram, drainDiscoveries, recordEnemyCast, releaseAttackToken, requestAttackToken } from './encounter-director.mjs';

export const NEMESIS_SYSTEM_ID = 'nemesis';
const cache = new Map();
const MAX_NEMESIS_CACHE = 256;
let cacheLimit = MAX_NEMESIS_CACHE;
const hashKeys = new Map();
const hashReferences = new Map();
const profiles = new WeakMap();
const libraries = new WeakMap();
const nonBlockingWorlds = new WeakSet();
const allowedOps = ['projectile', 'burst', 'beam', 'marker', 'field'];
const fallback = {
  id: 'nemesis-fireball', name: '叛逃者火弹术', description: '向预警落点发射火弹。',
  tier: 2, manaCost: 24, cooldown: 5, duration: 2.5, element: 'fire', previewRadius: 2.2,
  source: `function step(view,event,memory){
    if(event.type!=='cast')return {ops:[],memory};
    return {ops:[{type:'projectile',tag:'fireball',vx:view.aim.x*8,vy:view.aim.y*8,radius:.22,damage:12,life:2,element:'fire'}],memory};
  }`,
};

/** 完整定义和仅哈希查询共用同一套最近使用顺序。 */
function cachedNemesis(key) {
  const result = cache.get(key);
  if (result) {
    cache.delete(key);
    cache.set(key, result);
  }
  return result;
}

/** 一个哈希只在唯一热定义仍存在时才能直接引用报告。 */
function updateHashReference(moduleHash, keys) {
  if (!keys.size) {
    hashKeys.delete(moduleHash);
    hashReferences.delete(moduleHash);
  } else {
    hashReferences.set(moduleHash, keys.size === 1 ? cache.get(keys.values().next().value) : null);
  }
}

function trimNemesisCache() {
  while (cache.size > cacheLimit) {
    const [key, result] = cache.entries().next().value;
    cache.delete(key);
    const keys = hashKeys.get(result.moduleHash);
    keys.delete(key);
    updateHashReference(result.moduleHash, keys);
  }
}

/** 调整容量时同步修剪主缓存、反向索引及哈希引用。 */
export function setNemesisCacheLimit(limit = MAX_NEMESIS_CACHE) {
  if (!Number.isSafeInteger(limit) || limit < 1) throw new RangeError('宿敌缓存容量必须是正整数');
  cacheLimit = limit;
  trimNemesisCache();
}
export const nemesisCacheSize = () => cache.size;
export const nemesisHashReferenceSize = () => hashReferences.size;

/** 回填同一完整指纹的结果不会制造额外的哈希歧义。 */
export function recordNemesisInspection(key, moduleHash, result) {
  const existing = cachedNemesis(key);
  if (existing) return existing;
  Object.freeze(result.errors);
  Object.freeze(result.metrics);
  cache.set(key, Object.freeze(result));
  const keys = hashKeys.get(moduleHash) ?? new Set();
  keys.add(key);
  hashKeys.set(moduleHash, keys);
  updateHashReference(moduleHash, keys);
  trimNemesisCache();
  return result;
}

/** 只运行真实宿敌试演，不向调用线程的缓存发布结果。 */
export function computeNemesisInspection(skill) {
  const moduleHash = skill.moduleHash || sha256Hex(String(skill.source || ''));
  const report = trialAbility(skill, Math.max(skill.tier || 2, 2), {
    scene: 'outpost', hero: { x: 16, y: 16, z: 0 }, target: { x: 20, y: 16, z: 0 },
    enemies: [{ id: 'hero-proxy', x: 20, y: 16, z: 0, hp: 100 }], duration: 2.5,
  }, { casterKind: 'nemesis' });
  const m = report.metrics;
  const interaction = m.heroDamageTaken > 0 || m.totalSpawned > 0 || m.remainingFields > 0 || m.burstCount > 0
    || report.trace.some(frame => frame.fields.length || frame.markers.length);
  return { moduleHash, eligible: report.passed === true && !report.errors?.length && Boolean(interaction),
    errors: [...report.errors], metrics: { ...m } };
}

/** 旧调用方可以仅凭公开哈希读取唯一报告，无需访问源码。 */
export function inspectNemesisSpell(skill, { readyOnly = false } = {}) {
  const sourceDescriptor = Object.getOwnPropertyDescriptor(skill, 'source');
  if (skill.moduleHash && !Object.hasOwn(skill, 'manaCost') && (!sourceDescriptor || sourceDescriptor.get)
      && Object.keys(skill).every(k => k === 'moduleHash' || k === 'source') && hashReferences.get(skill.moduleHash))
    return cachedNemesis(hashKeys.get(skill.moduleHash).values().next().value);
  const key = inspectionKey(skill, 'nemesis');
  const cached = cachedNemesis(key);
  if (cached || readyOnly) return cached ?? null;
  const result = computeNemesisInspection(skill);
  return recordNemesisInspection(key, result.moduleHash, result);
}

export function clearNemesisCache() { cache.clear(); hashKeys.clear(); hashReferences.clear(); }

/** 仅保存执行所需的 JSON 字段，避免把库中的检查器和临时对象带进存档。 */
function spellDefinition(skill, moduleHash) {
  const withDesc = skill?.description ? skill : { ...skill, description: skill?.summary || skill?.name || '秘典法术' };
  return { ...normalizeAbility(withDesc, Math.max(skill.tier || 2, 2)), id: String(skill.id || moduleHash), moduleHash,
    element: skill.element || 'fire', previewRadius: Number.isFinite(skill.previewRadius) && skill.previewRadius > 0 ? skill.previewRadius : 2.2 };
}

/** 先稳定排序再按种子无放回抽样；空池始终提供一项本地保底。includeCodex=true 时混入已烘焙秘典池。 */
export function sampleNemesisSpells(library, { seed = 0, count = 2, readyOnly = false, includeCodex = false } = {}) {
  const pool = new Map();
  for (const skill of library || []) {
    const result = inspectNemesisSpell(skill,{readyOnly});
    if(result?.eligible){
      const key=inspectionKey(skill,'nemesis');
      if(!pool.has(key))pool.set(key,spellDefinition(skill,result.moduleHash));
    }
  }
  const candidates = [...pool].sort(([a,x],[b,y])=>x.moduleHash<y.moduleHash?-1:x.moduleHash>y.moduleHash?1:a<b?-1:a>b?1:0).map(([,skill])=>skill);
  const amount = Math.max(1, Math.min(3, Number.isFinite(count) ? Math.trunc(count) : 2));
  let random = seedNumber(seed);
  const nextRand = () => {
    random = (Math.imul(random, 1664525) + 1013904223) >>> 0;
    return random;
  };
  if (includeCodex) {
    const sampled = [];
    const seenIds = new Set();
    // 玩家合格法术优先入选首槽，确保既有测试与玩家复刻体验不被稀释。
    const playerPool = [...candidates];
    const playerQuota = Math.min(playerPool.length, amount === 1 ? 1 : Math.max(1, amount - 1));
    while (sampled.length < playerQuota && playerPool.length) {
      const picked = playerPool.splice(nextRand() % playerPool.length, 1)[0];
      sampled.push(picked);
      seenIds.add(picked.id);
    }
    const codexPool = CODEX_ENEMY_SPELLS.filter(spell => !seenIds.has(spell.id));
    while (sampled.length < amount && codexPool.length) {
      const baked = codexPool.splice(nextRand() % codexPool.length, 1)[0];
      sampled.push({ ...spellDefinition(baked, baked.moduleHash), codex: true });
      seenIds.add(baked.id);
    }
    return sampled.length ? sampled : [spellDefinition(fallback, 'nemesis-fireball-v1')];
  }
  if (!candidates.length) return [spellDefinition(fallback, 'nemesis-fireball-v1')];
  const take = Math.min(candidates.length, amount);
  const sampled = [];
  while (sampled.length < take) {
    sampled.push(candidates.splice(nextRand() % candidates.length, 1)[0]);
  }
  return sampled;
}

function state(w) {
  w.ext ||= {};
  return w.ext.nemesis ||= { spawned: [], revealedInRun: [], intelCards: [] };
}
const isDefector = e => e.kind === 'defector';
const controlled = (w, e) => e.stunUntil > w.time || e.freezeUntil > w.time || e.rootUntil > w.time;
const horizontal = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
const solids = w => [...(w.obstacles || []), ...(w.props || [])].filter(o => space.isSolidObstacle(o, w.time));

export function overlay(missionId, seed, flags) {
  if (flags?.disableNemesis === true || isMission(missionId) && missionId !== 'R') return [];
  return [{ system: NEMESIS_SYSTEM_ID, kind: 'defector', id: `defector-${seedNumber(seed)}` }];
}

/** 在出生点外围寻找有支撑且不与障碍重叠的生成点（V3 大世界避开 13m 出生前庭带）。 */
function spawnPoint(w, spec) {
  const p = w.player, obstacles = solids(w), start = seedNumber(spec.id) % 16;
  const isV3 = isV3Plus(w.space?.terrainOptions?.version);
  const points = [];
  if (Number.isFinite(spec.x) && Number.isFinite(spec.y)) points.push({ x: spec.x, y: spec.y, z: spec.z ?? p.z ?? 0, surfaceId: spec.surfaceId ?? null });
  for (const radius of (isV3 ? [22, 18, 15] : [16, 12, 9])) for (let i = 0; i < 16; i++) {
    const angle = (start + i) * Math.PI / 8;
    points.push({ x: p.x + Math.cos(angle) * radius, y: p.y + Math.sin(angle) * radius, z: p.z ?? 0, surfaceId: null });
  }
  for (const point of points) {
    if (isV3 && v3SpawnSafe(point.x,point.y,1)) continue;
    if (horizontal(p, point) < (isV3 ? 13 : 8)) continue;
    if (w.space) {
      const support = space.supportNear(w.space, point.x, point.y, point.z, point.surfaceId);
      if (!support || Math.abs(support.height - point.z) > .45) continue;
      Object.assign(point, { z: support.height, surfaceId: support.id, layer: support.layer });
    } else point.layer = 'ground';
    if (wall(w, point.x, point.y, .35, point.z)) continue;
    if (obstacles.some(o => Math.abs((o.z ?? 0) - point.z) < 1.4 && horizontal(o, point) < .35 + space.obstacleRadius(o))) continue;
    return point;
  }
  return null;
}

/** 流式世界及其任务只取已预热报告，标记不进入存档。 */
export function markNonBlockingNemesis(target) {
  if (target) nonBlockingWorlds.add(target);
}

export function equipDefector(w, e, library) {
  const useCodex = Boolean(e.boss || e.useCodexPool || w?.combatTuning);
  const count = e.boss ? 3 : 2;
  if (!e.sampledSpells?.length) e.sampledSpells = sampleNemesisSpells(library, {
    seed: `${w.seed}:${e.id}`, count, readyOnly: nonBlockingWorlds.has(w), includeCodex: useCodex,
  });
  e.telegraphUntil ??= null;
  e.telegraphTarget ??= null;
  e.pendingCast ??= null;
  e.cooldownUntil ??= 0;
  e.spellIndex ??= 0;
  e.adaptations ??= [];
}

const isCodexElite = e => !isDefector(e) && Boolean(e.codexElite && (e.codexSpellId || e.sampledSpells?.some(s => s?.codex)));

function resolveCodexEliteSpell(e) {
  const id = e.codexSpellId ?? e.sampledSpells?.find(s => s?.codex)?.id;
  const baked = id ? codexEnemySpell(id) : null;
  if (!baked) return null;
  return { ...spellDefinition(baked, baked.moduleHash), codex: true };
}

function stepCodexElites(w) {
  for (const id of w.enemies.filter(isCodexElite).map(e => e.id)) {
    const e = w.enemies.find(item => item.id === id);
    if (!e) continue;
    if (e.hp <= 0 || controlled(w, e) || e.fall) {
      cancelTelegraph(w, e);
      continue;
    }
    const target = selectTarget(w, e);
    if (e.pendingCast) {
      if (w.time < e.telegraphUntil) continue;
      const pending = e.pendingCast, skill = resolveCodexEliteSpell(e);
      cancelTelegraph(w, e);
      if (!skill || !target) continue;
      if (!canStartEnemyProgram(w)) {
        fireMonsterBolt(w, e, target, { tag: 'codex-fallback', speed: 8.5, damage: 7, element: skill.element || 'space' });
        const current = w.enemies.find(item => item.id === id);
        if (current) current.cooldownUntil = w.time + CODEX_ELITE_CAST.cooldown * monsterCooldown(w, current);
        continue;
      }
      const ctx = buildCasterContext('nemesis', e, {
        allowedOps: [...allowedOps], damageScale: CODEX_ELITE_CAST.damageScale,
        heroDamageCapPerCast: CODEX_ELITE_CAST.heroDamageCapPerCast, preventHardControl: true,
      });
      const aim = { ...pending.aim, targetId: '' };
      const active = castAs(w, ctx, skill, aim);
      if (active?.id) recordEnemyCast(w, active.id, { attackerName: e.name, spellName: skill.name, element: skill.element });
      const current = w.enemies.find(item => item.id === id);
      if (current) current.cooldownUntil = w.time + Math.max(CODEX_ELITE_CAST.cooldown, skill.cooldown || CODEX_ELITE_CAST.cooldown) * monsterCooldown(w, current);
      continue;
    }
    if (!target || e.cooldownUntil > w.time || distance(e, target) > 13 || !lineClear(w, e, target)) continue;
    const skill = resolveCodexEliteSpell(e);
    if (!skill) continue;
    if (!requestAttackToken(w, e, CODEX_ELITE_CAST.windup)) continue;
    const x = target.x, y = target.y, z = target.z ?? 0, surfaceId = target.surfaceId ?? null;
    const radius = skill.previewRadius || 2.2, element = skill.element || 'space', telegraphId = `codex-telegraph-${w.nextId++}`;
    e.telegraphUntil = w.time + CODEX_ELITE_CAST.windup;
    e.telegraphTarget = { x, y, z, radius, label: skill.name };
    e.pendingCast = { skillId: skill.id, skillName: skill.name, element,
      aim: { x: x - e.x, y: y - e.y, targetX: x, targetY: y, targetZ: z, surfaceId, targetId: target.id || 'hero' }, telegraphId };
    w.effects.push({ id: telegraphId, kind: 'telegraph', x, y, z, surfaceId, radius, label: skill.name, element, startedAt: w.time, until: e.telegraphUntil });
  }
}

export function onEnter(w, ctx = {}) {
  if (ctx.profile) profiles.set(w, ctx.profile);
  if (ctx.library) libraries.set(w, ctx.library);
  for (const e of w.enemies.filter(isDefector)) {
    e.tacticalMode = true;
    equipDefector(w, e, libraries.get(w));
  }
  for (const spec of ctx.overlays || []) {
    if (spec.system !== NEMESIS_SYSTEM_ID || spec.kind !== 'defector') continue;
    const s = state(w);
    if (s.spawned.includes(spec.id) || w.enemies.some(e => e.id === spec.id)) continue;
    const point = spawnPoint(w, spec);
    if (!point) continue;
    const e = { id: spec.id, kind: 'defector', name: '灰林叛逃者', elite: true, team: 'enemy', tacticalMode: true, hp: 180, maxHp: 180,
      ...point, homeX: point.x, homeY: point.y, homeZ: point.z, homeSurfaceId: point.surfaceId, homeLayer: point.layer };
    equipDefector(w, e, libraries.get(w));
    w.enemies.push(e);
    s.spawned.push(e.id);
  }
}

/** 区块层已平移计时器；这里只补齐旧实体并处理休眠期间失效的预警。 */
export function onChunkLoad(w) {
  for (const e of w.enemies.filter(isDefector)) {
    e.tacticalMode = true;
    if (e.sampledSpells?.length || libraries.has(w)) equipDefector(w, e, libraries.get(w));
    if (e.hp <= 0 || controlled(w, e)) cancelTelegraph(w, e);
  }
}

function finishPrograms(w,e){
  for(const [index,active] of (w.active??[]).entries()){
    if(active.finished||active.impactOnly||active.caster?.kind!=='nemesis'||active.caster.entityRef?.id!==e.id)continue;
    active.finished=true;
    // 延用原施法编号、剩余预算与记忆，仅交付在途弹体的真实碰撞事件。
    if((active.pendingHits?.length||w.projectiles?.some(b=>b.owner===active.id))&&handlesAbilityEvent(active.source,'impact')){
      w.active[index]={...active,impactOnly:true,finished:false,until:w.time-1};
    }
  }
}

function cancelTelegraph(w, e) {
  releaseAttackToken(w, e);
  if(e.hp<=0)finishPrograms(w,e);
  if (e.pendingCast) w.effects = w.effects.filter(fx => fx.id !== e.pendingCast.telegraphId);
  e.pendingCast = null;
  e.telegraphUntil = null;
  e.telegraphTarget = null;
}

export function onDamage(w, target) {
  if ((isDefector(target) || isCodexElite(target)) && (target.hp <= 0 || controlled(w, target))) {
    cancelTelegraph(w, target);
    if (target.tacticalMode === true) target.windup = 0;
  }
}

/** 显式绑定档案也可用于 JSON 恢复后的首帧；弱引用不进入世界状态。 */
export function flushNemesisCodex(w, profile = profiles.get(w)) {
  if (profile) profiles.set(w, profile);
  if (profile?.recordBestiaryDiscovery) {
    for (const [kind, id] of drainDiscoveries(w)) profile.recordBestiaryDiscovery(kind, id);
  }
  if (profile?.state.codex.includes('defector') && w.ext?.nemesis?.revealedInRun?.includes('defector')) return;
  const defectors = w.enemies.filter(e => isDefector(e) && e.hp > 0);
  if (!defectors.length) return;
  const vision = w.space ? space.visionState(w.space, w.player, [...w.enemies, ...w.props], w.seed, { time: w.time }) : null;
  for (const e of defectors) {
    const revealed = w.space ? space.isEntityRevealed(w.space, w.player, e, vision)
      : horizontal(w.player, e) <= 14 && lineClear(w, w.player, e);
    if (!revealed) continue;
    const s = state(w), known = Boolean(profile?.state.codex.includes('defector'));
    if (profile && !known) profile.recordCodex('defector', { title: '灰林叛逃者', subtitle: '前哨流亡术士',
      spells: e.sampledSpells || [], firstSeenAt: new Date().toISOString() });
    if (!known && !s.revealedInRun.includes('defector')) s.intelCards.push({
      id: 'codex-defector-' + e.id, kind: 'defector', title: '发现宿敌 · 灰林叛逃者',
      summary: '已从魔法库抽样复刻：' + (e.sampledSpells || []).map(spell => spell.name).join('、'),
      spells: e.sampledSpells || [], duration: 4.5, startedAt: w.time, until: w.time + 4.5,
    });
    if (!s.revealedInRun.includes('defector')) s.revealedInRun.push('defector');
  }
}

/** 读取独立于活跃程序寿命的全局单次施法伤害账本。 */
export function getNemesisCastDamage(w, castId) { return w.ext?.heroDamageByCast?.[castId] ?? 0; }

function moveToward(w, e, target, dt) {
  const d = horizontal(e, target);
  if (d < .2) return;
  const travel = Math.min(d, 2.5 * Math.max(0, Math.min(.1, dt)));
  if (w.space) {
    if (!e.nav || e.nav.until < w.time || (e.nav.target.surfaceId ?? null) !== (target.surfaceId ?? null) || horizontal(e.nav.target, target) > 3.5) {
      const localObstacles = solids(w).filter(o => Math.abs(o.x - e.x) <= 24 && Math.abs(o.y - e.y) <= 24);
      e.nav = { until: w.time + .8, target: { x: target.x, y: target.y, z: target.z ?? 0, surfaceId: target.surfaceId ?? null }, dir: space.navigation(w.space, e, target, localObstacles) };
    }
    const dir = e.nav.dir;
    const localObstacles = solids(w).filter(o => Math.abs(o.x - e.x) <= 3 && Math.abs(o.y - e.y) <= 3);
    space.moveOnSurfaces(w.space, e, dir.x * travel, dir.y * travel, .35, localObstacles);
  } else {
    const dx = (target.x - e.x) / d * travel, dy = (target.y - e.y) / d * travel;
    if (!wall(w, e.x + dx, e.y, .35, e.z)) e.x += dx;
    if (!wall(w, e.x, e.y + dy, .35, e.z)) e.y += dy;
  }
}

function selectTarget(w, e) {
  return [w.player, ...(w.companions || []).filter(c => !c.stasis)]
    .filter(t => t.hp > 0 && distance(e, t) <= 24)
    .sort((a, b) => distance(e, a) - distance(e, b))[0];
}

function targetVelocity(w, e, target) {
  const prev = e._prevTargetPos, id = target.id || 'hero';
  const delta = prev && prev.id === id ? w.time - prev.seenAt : 0;
  e._prevTargetPos = { id, x: target.x, y: target.y, seenAt: w.time };
  if (delta <= 0 || delta > .35) return { x: 0, y: 0 };
  return { x: (target.x - prev.x) / delta, y: (target.y - prev.y) / delta };
}

function standingPoint(w, origin, x, y) {
  const point = { x, y, z: origin.z ?? 0, surfaceId: origin.surfaceId ?? null, layer: origin.layer ?? 'ground' };
  if (w.space) {
    const floor = space.supportNear(w.space, x, y, point.z, point.surfaceId);
    if (!floor || Math.abs(floor.height - point.z) > .45) return null;
    Object.assign(point, { z: floor.height, surfaceId: floor.id, layer: floor.layer ?? 'ground' });
    if (space.bodyBlocked(w.space, point, .35)) return null;
  } else if (wall(w, x, y, .35, point.z)) return null;
  if (!lineClear(w, origin, point) || solids(w).some(o => Math.abs((o.z ?? 0) - point.z) < 1.4 &&
      horizontal(o, point) < .35 + space.obstacleRadius(o))) return null;
  return point;
}

function predictTarget(w, target, velocity, lead) {
  if (Math.hypot(velocity.x, velocity.y) <= .35) return target;
  const offset = v => Math.max(-2.6, Math.min(2.6, v * lead));
  return standingPoint(w, target, target.x + offset(velocity.x), target.y + offset(velocity.y)) || target;
}

function blinkAway(w, e) {
  const p = w.player, d = horizontal(e, p);
  if (p.hp <= 0 || d >= 3.2 || e.blinkUntil > w.time || !space.sameSurface(e, p) || !lineClear(w, e, p)) return false;
  const away = Math.atan2(e.y - p.y, e.x - p.x);
  for (const offset of [0, .52, -.52, 1.05, -1.05, Math.PI / 2, -Math.PI / 2]) {
    const angle = away + offset;
    const point = standingPoint(w, e, e.x + 4.5 * Math.cos(angle), e.y + 4.5 * Math.sin(angle));
    if (!point || [...w.enemies, ...(w.companions || [])].some(o => o !== e && o.hp > 0 &&
      space.sameSurface(o, point) && horizontal(o, point) < .8)) continue;
    w.effects.push({ id: 'blink-' + w.nextId++, kind: 'burst', element: 'shadow', x: e.x, y: e.y,
      z: e.z ?? 0, surfaceId: e.surfaceId ?? null, radius: 2.2, until: w.time + .45 });
    Object.assign(e, point, { blinkUntil: w.time + 6.5, windup: 0 });
    delete e.nav;
    if (d <= 2.2 && !(p.invulnerable > w.time)) {
      damage(w, p, 8, { team: 'enemy', element: 'space', casterEntityId: e.id });
      if (!(p.blinkPushUntil > w.time) && !(p.poiseUntil > w.time) && !p.lift && !p.fall) {
        move(w, p, -1.4 * Math.cos(away), -1.4 * Math.sin(away), .36, false);
        p.blinkPushUntil = w.time + 6.5;
      }
    }
    return true;
  }
  return false;
}

function maneuver(w, e, target, dt, clear) {
  const step = Math.min(.1, Math.max(0, dt)) * monsterSpeed(w,e);
  if (!step) return;
  const d = horizontal(e, target), dx = (target.x - e.x) / (d || 1), dy = (target.y - e.y) / (d || 1);
  if (!clear || distance(e, target) > 9.5) {
    const dir = navigation(w, e, target);
    move(w, e, dir.x * 3.4 * step, dir.y * 3.4 * step, .35, false);
  } else if (d < 4.5) {
    move(w, e, -dx * 2.8 * step, -dy * 2.8 * step, .35, false);
  } else {
    if (!e.strafeDirection || w.time >= e.strafeUntil) {
      e.strafeDirection = -(e.strafeDirection || -1);
      e.strafeUntil = w.time + 2.4;
    }
    const travel = 2.8 * step, x = e.x, y = e.y;
    move(w, e, -dy * e.strafeDirection * travel, dx * e.strafeDirection * travel, .35, false);
    if (Math.hypot(e.x - x, e.y - y) < travel * .85) {
      e.strafeDirection *= -1;
      e.strafeUntil = w.time + 2.4;
    }
  }
}

function tacticalAction(w, e, target, velocity, dt) {
  if (blinkAway(w, e)) return true;
  const clear = lineClear(w, e, target), d = distance(e, target);
  maneuver(w, e, target, dt, clear);
  if (e.pendingCast) return false;
  if (!clear || d > 12.5) { e.windup = 0; return true; }
  if (e.windup > 0) {
    if (e.windup > w.time) return true;
    const aim = predictTarget(w, target, velocity, .12);
    for (const angle of [-.18, 0, .18]) fireMonsterBolt(w, e, aim, {
      tag: 'arc', speed: 9.5, damage: 5, element: e.sampledSpells[0]?.element || 'shadow', angle,
    });
    e.windup = 0;
    e.boltCooldownUntil = w.time + 2.2 * monsterCooldown(w,e);
    return true;
  }
  if (e.cooldownUntil > w.time) {
    if (!(e.boltCooldownUntil > w.time)) {
      const length = horizontal(e, target) || 1;
      e.attackX = (target.x - e.x) / length; e.attackY = (target.y - e.y) / length;
      e.windup = w.time + .38;
    }
    return true;
  }
  return d > 9.5;
}

export function step(w, dt, { profile } = {}) {
  if (profile?.recordBestiaryDiscovery || profiles.get(w)?.recordBestiaryDiscovery) {
    const activeProfile = profile || profiles.get(w);
    for (const [kind, id] of drainDiscoveries(w)) activeProfile.recordBestiaryDiscovery(kind, id);
  }
  if (w.enemies.some(isCodexElite)) stepCodexElites(w);
  if (!w.enemies.some(isDefector) && !w.ext?.nemesis) return;
  if (w.ext?.nemesis) w.ext.nemesis.intelCards = w.ext.nemesis.intelCards.filter(card => card.until > w.time);
  flushNemesisCodex(w, profile);
  // 每次施法都会替换实体数组，因此只保留 ID 并在轮到时重新解析。
  for (const id of w.enemies.filter(isDefector).map(e => e.id)) {
    const e = w.enemies.find(e => e.id === id);
    if (e.hp <= 0 || controlled(w, e) || e.tacticalMode === true && e.fall) {
      cancelTelegraph(w, e);
      if (e.tacticalMode === true) e.windup = 0;
      continue;
    }
    equipDefector(w, e, libraries.get(w));
    const tactical = e.tacticalMode === true;
    const target = selectTarget(w, e);
    let velocity;
    if (tactical && target) {
      velocity = targetVelocity(w, e, target);
      if (tacticalAction(w, e, target, velocity, dt)) continue;
    }
    if (e.pendingCast) {
      if (w.time < e.telegraphUntil) continue;
      const pending = e.pendingCast, skill = e.sampledSpells.find(s => s.id === pending.skillId);
      cancelTelegraph(w, e);
      if (!skill) continue;
      if (!canStartEnemyProgram(w) && target) {
        fireMonsterBolt(w, e, target, { tag: 'nemesis-fallback', speed: 9, damage: 8, element: skill.element || 'fire' });
        const current = w.enemies.find(e => e.id === id);
        if (current) current.cooldownUntil = w.time + Math.max(4, skill.cooldown || 5) * (tactical ? monsterCooldown(w,current) : 1);
        continue;
      }
      const ctx = buildCasterContext('nemesis', e, { allowedOps: [...allowedOps], damageScale: DEFECTOR_CAST.damageScale, heroDamageCapPerCast: DEFECTOR_CAST.heroDamageCapPerCast, preventHardControl: true });
      // 空 ID 禁止引擎重新追踪单位，保持预警时已经锁定的落点。
      const aim = { ...pending.aim, targetId: '' };
      if (tactical) Object.assign(aim, { x: aim.targetX - e.x, y: aim.targetY - e.y });
      const active = castAs(w, ctx, skill, aim);
      if (active?.id) recordEnemyCast(w, active.id, { attackerName: e.name, spellName: skill.name, element: skill.element });
      const current = w.enemies.find(e => e.id === id);
      current.cooldownUntil = w.time + Math.max(4, skill.cooldown || 5) * (tactical ? monsterCooldown(w,current) : 1);
      continue;
    }
    if (!target) {
      if (tactical) { e.windup = 0; delete e._prevTargetPos; }
      moveToward(w, e, { x: e.homeX ?? e.x, y: e.homeY ?? e.y, z: e.homeZ ?? e.z ?? 0, surfaceId: e.homeSurfaceId ?? null }, dt);
      continue;
    }
    if (!tactical && (distance(e, target) > 10 || !lineClear(w, e, target))) { moveToward(w, e, target, dt); continue; }
    if (e.cooldownUntil > w.time) continue;
    if (w.combatTuning && !requestAttackToken(w, e, DEFECTOR_CAST.windup)) continue;
    const skill = e.sampledSpells[e.spellIndex % e.sampledSpells.length];
    e.spellIndex++;
    const point = tactical ? predictTarget(w, target, velocity, .45) : target;
    const x = point.x, y = point.y, z = point.z ?? 0, surfaceId = point.surfaceId ?? null;
    const radius = skill.previewRadius || 2.2, element = skill.element || 'fire', telegraphId = `nemesis-telegraph-${w.nextId++}`;
    e.telegraphUntil = w.time + DEFECTOR_CAST.windup;
    e.telegraphTarget = { x, y, z, radius, label: skill.name };
    e.pendingCast = { skillId: skill.id, skillName: skill.name, element,
      aim: { x: x - e.x, y: y - e.y, targetX: x, targetY: y, targetZ: z, surfaceId, targetId: target.id || 'hero' }, telegraphId };
    w.effects.push({ id: telegraphId, kind: 'telegraph', x, y, z, surfaceId, radius, label: skill.name, element, startedAt: w.time, until: w.time + DEFECTOR_CAST.windup });
  }
}

export function registerNemesisSystem() {
  const system = { id: NEMESIS_SYSTEM_ID, priority: 40, overlay, onEnter, step, onChunkLoad, onDamage,
    onChunkUnload(w,key){
      // 区块卸载前停止未完成控制；活体休眠预警保留至重载平移，仅死亡或受控时清除。
      for(const e of w.enemies)if(isDefector(e)&&keyAt(e)===key){
        finishPrograms(w,e);
        if(e.hp<=0||controlled(w,e))cancelTelegraph(w,e);
      }
    } };
  registerSimSystem(system);
  return system;
}
export const unregisterNemesisSystem = () => unregisterSimSystem(NEMESIS_SYSTEM_ID);
