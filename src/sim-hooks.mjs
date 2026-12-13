/** 系统按优先级升序执行，同优先级保留注册顺序；注册表不进入世界存档。 */
const systems = [];
const emptyOverlays = Object.freeze([]);

/** 注册系统或替换同名系统，替换后重新按优先级排列。 */
export function registerSimSystem(system) {
  if (typeof system?.id !== 'string' || !system.id.trim()) throw new TypeError('模拟系统必须包含非空字符串 id');
  if (system.priority !== undefined && !Number.isFinite(system.priority)) throw new TypeError('模拟系统优先级必须是有限数字');
  const index = systems.findIndex(entry => entry.id === system.id);
  if (index < 0) systems.push(system);
  else systems[index] = system;
  systems.sort((a, b) => (a.priority ?? 0) - (b.priority ?? 0));
}

/** 注销指定系统，返回是否找到该系统。 */
export function unregisterSimSystem(id) {
  const index = systems.findIndex(system => system.id === id);
  if (index < 0) return false;
  systems.splice(index, 1);
  return true;
}

/** 查询系统是否已注册，热路径无需复制注册表。 */
export function hasSimSystem(id) { return systems.some(s => s.id === id); }

/** 返回有序列表副本。 */
export function listSimSystems() { return systems.slice(); }

/** 清空注册表，供测试在结束时恢复隔离状态。 */
export function clearSimSystems() { systems.length = 0; }

/** 分发战斗步进；空注册表不构造参数数组或临时对象。 */
export function emitSimStep(w, dt) {
  if (!systems.length) return;
  for (const system of systems) system.step?.(w, dt);
}

/** 分发扣血后的实际伤害及原始来源。 */
export function emitSimDamage(w, target, amount, source) {
  if (!systems.length) return;
  for (const system of systems) system.onDamage?.(w, target, amount, source);
}

/** 分发实际碰撞或命中的上下文。 */
export function emitSimHit(w, hit) {
  if (!systems.length) return;
  for (const system of systems) system.onHit?.(w, hit);
}

/** 预留法术原语结算通知，由后续执行器接入。 */
export function emitSimSpellOp(w, active, op, result) {
  if (!systems.length) return;
  for (const system of systems) system.onSpellOp?.(w, active, op, result);
}

/** 选择首个存活且坐标有限的目标；没有有效目标时交还原有寻敌逻辑。 */
export function selectSimEnemyTarget(w, enemy) {
  if (!systems.length) return null;
  for (const system of systems) {
    const target = system.selectTarget?.(w, enemy);
    if (target && target.hp > 0 && Number.isFinite(target.x) && Number.isFinite(target.y) && Number.isFinite(target.z ?? 0)) return target;
  }
  return null;
}

/** 通知系统世界已恢复，叠加数据随上下文提供。 */
export function emitWorldEnter(w, ctx) {
  if (!systems.length) return;
  for (const system of systems) system.onEnter?.(w, ctx);
}

/** 在返营恢复与保存前通知系统。 */
export function emitWorldCamp(w, ctx) {
  if (!systems.length) return;
  for (const system of systems) system.onCamp?.(w, ctx);
}

/** 通知区块已装载，实体及持续效果已完成休眠时间平移。 */
export function emitChunkLoad(w, key, chunk, dt) {
  if (!systems.length) return;
  for (const system of systems) system.onChunkLoad?.(w, key, chunk, dt);
}

/** 在区块保存与移除前通知系统。 */
export function emitChunkUnload(w, key, chunk) {
  if (!systems.length) return;
  for (const system of systems) system.onChunkUnload?.(w, key, chunk);
}

/** 通知信标点亮，保持原实体和成长上下文的引用。 */
export function emitBeaconLit(w, e, ctx) {
  if (!systems.length) return;
  for (const system of systems) system.onBeaconLit?.(w, e, ctx);
}

/** 检查遗迹核心或特殊信标的遭遇门禁；首个返回拦截提示的系统生效。 */
export function checkBeaconGate(w, e, ctx) {
  if (!systems.length) return null;
  for (const system of systems) {
    const blocked = system.checkBeaconGate?.(w, e, ctx);
    if (blocked) return blocked;
  }
  return null;
}

/** `checkBeaconGate` 的显式调用别名，便于主控胶水区分普通校验与钩子分发。 */
export const runCheckBeaconGate = checkBeaconGate;

/** 比较所有交互候选；默认优先级为零，同分保留已有候选及实体引用。 */
export function resolveInteractPriority(w, defaultNearby) {
  if (!systems.length) return defaultNearby;
  let selected = defaultNearby;
  let priority = selected ? (selected.priority ?? 0) : -Infinity;
  for (const system of systems) {
    const candidate = system.interactPriority?.(w);
    if (!candidate) continue;
    const nextPriority = candidate.priority ?? 0;
    if (nextPriority > priority) { selected = candidate; priority = nextPriority; }
  }
  return selected;
}

/** 按系统顺序合并任务叠加数组；空注册表复用只读空数组。 */
export function collectMissionOverlays(missionId, seed, flags) {
  if (!systems.length) return emptyOverlays;
  const overlays = [];
  for (const system of systems) {
    const additions = system.overlay?.(missionId, seed, flags);
    if (Array.isArray(additions)) overlays.push(...additions);
  }
  return overlays;
}
