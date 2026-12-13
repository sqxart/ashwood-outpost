import { damage, fx, note } from '../world.mjs';

export const TRIAL_MANUALS = [];

/** 替换制式试炼秘典数据并保持导出数组引用不变，便于浏览器端数据注入与节点端复用。 */
export function setTrialManuals(manuals) {
  if (!Array.isArray(manuals)) throw new TypeError('trial-manuals 数据必须是数组');
  TRIAL_MANUALS.splice(0, TRIAL_MANUALS.length, ...manuals);
  return TRIAL_MANUALS;
}

/** 获取当前生效的试炼秘典列表。 */
export function getTrialManuals() {
  return TRIAL_MANUALS;
}

if (typeof process !== 'undefined' && Boolean(process.versions?.node)) {
  const fsSpec = 'node:' + 'fs';
  const { readFileSync } = await import(fsSpec);
  setTrialManuals(JSON.parse(readFileSync(new URL('../fixtures/trial-manuals.json', import.meta.url), 'utf8')));
}

export function trialManualsFor(missionId, stele = {}) {
  if (!/^T[1-5]$/.test(missionId)) return [];
  const available = TRIAL_MANUALS.filter(m => m.trial <= missionId);
  if (Array.isArray(stele.manualIds)) {
    return stele.manualIds.map(id => available.find(m => m.id === id)).filter(m => m && (!stele.element || m.element === stele.element));
  }
  return available.filter(m => stele.element ? m.element === stele.element : m.trial === missionId);
}

/** 根据当前石碑配置的秘典数量生成交互提示（按 [V] 键独立施放，不依赖永久法术槽解锁）。 */
export function steleInteraction(w, stele) {
  if (w?.mission?.kind !== 'trial' || stele?.kind !== 'trial-stele') return null;
  const manuals = trialManualsFor(w.mission.id, stele);
  if (!manuals.length) return null;
  return manuals.length > 1 ? `借用/切换制式秘典（共 ${manuals.length} 本 · 按 F 轮换）` : '借用制式秘典';
}

/** 试炼高台上的常驻缓降气流交互，防止玩家升台后无法返回下层。 */
export function descentInteraction(w, prop) {
  if (!w || prop?.kind !== 'wind-turbine' || !prop.descentLanding) return null;
  if (Math.abs((w.player?.z ?? 0) - (prop.z ?? 0)) >= 1.2) return null;
  return '乘风返回一层';
}

export function manualGateInteraction(w, prop) {
  if (w?.mission?.kind !== 'trial' || prop?.kind !== 'bridge-gate' || !prop.manualOpen || prop.unlocked || prop.active) return null;
  return prop.openLabel || '开启闸门';
}

export function openManualGate(w, gate) {
  if (!manualGateInteraction(w, gate)) return null;
  const target = w.props?.find(p => p.id === gate.id);
  if (!target || target.unlocked && target.active) return null;
  target.unlocked = true;
  target.active = true;
  return `${target.name || '闸门'}已开启。`;
}

export function activateDescentDraft(w, prop) {
  if (!descentInteraction(w, prop) || w.player?.lift) return null;
  const landing = prop.descentLanding;
  w.player.lift = {
    fromZ: w.player.z ?? prop.z ?? 0,
    toZ: landing.z ?? 0,
    landing: { ...landing },
    startedAt: w.time,
    duration: .55,
  };
  return '借缓降气流返回一层大厅。';
}

/** 从石碑循环借用当前试炼关卡配置的秘典（走独立 [V] 键，不占 Q/E 槽）。 */
export function borrowTrialManual(w, stele) {
  if (w?.mission?.kind !== 'trial' || stele?.kind !== 'trial-stele') return null;
  const manuals = trialManualsFor(w.mission.id, stele);
  if (!manuals.length) return '石碑上没有可借用的秘典。';
  const total = manuals.length;
  const previous = w.player.borrowed;
  const start = previous?.steleId === stele.id && previous.until > w.time ? previous.index + 1 : 0;
  const index = start % total, manual = manuals[index];
  const position = index + 1;
  w.player.borrowed = { slot: 'borrowed', slotHint: manual.slotHint, skillId: manual.id, skill: structuredClone(manual),
    steleId: stele.id, until: w.time + 180, index, total, position };
  const suffix = total > 1 ? `（${position}/${total} · 石碑处按 F 切换）` : '';
  return `已借用「${manual.name}」，按 V 施放，有效 180 秒${suffix}。`;
}

const nearby = (a, b, radius) => Math.abs((a.z ?? 0) - (b.z ?? 0)) < 1.8 && Math.hypot(a.x - b.x, a.y - b.y) <= radius;

function unlockGate(w, id, onUnlockGate) {
  const gate = w.props.find(p => p.kind === 'bridge-gate' && p.id === id);
  if (!gate || gate.unlocked && gate.active) return;
  gate.unlocked = true;
  gate.active = true;
  onUnlockGate?.(gate);
}

function chargeRod(w, rod, onUnlockGate) {
  if (rod.active) return;
  rod.active = true;
  unlockGate(w, rod.unlockGateId, onUnlockGate);
  for (const e of w.enemies) if (e.hp > 0 && nearby(e, rod, 3.2))
    damage(w, e, 14, { team: 'environment', element: 'lightning', chain: false, center: rod });
}

const terraceGuard = e => e.fallOutKill || e.id?.split(':').at(-1) === 'guard-upper';

/** 扣血通知也在法术事务副本上执行，解锁随命中一起提交。 */
export function onTrialDamage(w, target, amount, source = {}) {
  if (w?.mission?.kind !== 'trial' || !(amount > 0)) return;
  if (target.kind === 'lightning-rod' && source.element === 'lightning') chargeRod(w, target);
  if (target.kind === 'shadow-core' && !target.broken && source.element === 'shadow') {
    target.shadowUntil = Math.max(target.shadowUntil || 0, w.time + 4);
  }
  if (w.mission.id === 'T3' && target.prismTarget && source.kind === 'refract-beam') {
    (w.mission.progress ??= {}).refract = true;
    if (target.ward === 'magic') target.ward = null;
    target.hp = Math.max(0, target.hp - Math.max(15, amount));
  }
  if (w.mission.id === 'T2' && source.kind === 'fall' && terraceGuard(target) && w.enemies.includes(target)) target.hp = 0;
}

function stepStele(w, stele, dt) {
  const puzzleId = stele.puzzleId ?? stele.gateId ?? stele.unlockGateId ?? stele.mechanismId ?? stele.lockedBy;
  const puzzle = puzzleId && w.props.find(p => p.id === puzzleId);
  const solved = puzzle?.active || puzzle?.unlocked || puzzle?.broken || puzzle?.shattered || w.ext?.unlockedPads?.[puzzleId];
  const lockPoint = Number.isFinite(stele.puzzleX) && Number.isFinite(stele.puzzleY)
    ? { x: stele.puzzleX, y: stele.puzzleY, z: stele.puzzleZ ?? puzzle?.z ?? stele.z } : puzzle;
  if (solved || !(nearby(w.player, stele, 9) || lockPoint && nearby(w.player, lockPoint, 9))) {
    stele.dwellSec = 0;
    stele.highlightHint = false;
    return;
  }
  stele.dwellSec = (stele.dwellSec || 0) + dt;
  // 30Hz 累加的十秒可能比整数少几个浮点尾数。
  if (stele.dwellSec >= 10 - 1e-9) stele.highlightHint = true;
}

export function stepTrialFeatures(w, dt, { onUnlockGate } = {}) {
  if (w?.mission?.kind !== 'trial' || w.paused || w.defeated) return;
  if (w.player.borrowed?.until <= w.time) delete w.player.borrowed;
  if (w.mission.id === 'T2') for (const e of w.enemies) {
    if (e.fallOutKill && e.z <= -3.5) e.hp = 0;
  }
  for (const p of w.props) {
    if (p.kind === 'frost-jar' && p.hp <= 0 && !p.shattered) {
      p.shattered = true;
      for (const e of w.enemies) if (e.hp > 0 && nearby(e, p, 2.8)) {
        e.freezeUntil = Math.max(e.freezeUntil || 0, w.time + 2);
        e.windup = 0; e.rush = 0;
      }
      fx(w, 'burst', p.x, p.y, { z: p.z ?? 0, surfaceId: p.surfaceId, element: 'ice', radius: 2.8 });
    } else if (p.kind === 'lightning-rod' && p.lastHitElement === 'lightning') chargeRod(w, p, onUnlockGate);
    else if (p.kind === 'beacon' && p.active && p.unlockGateId) unlockGate(w, p.unlockGateId, onUnlockGate);
    else if (p.kind === 'shadow-core' && p.hp <= 0 && !p.broken) {
      p.broken = true;
      unlockGate(w, p.unlockGateId, onUnlockGate);
    } else if (p.kind === 'plant-pad' && w.ext?.unlockedPads?.[p.id]) unlockGate(w, p.unlockGateId, onUnlockGate);
    else if (w.mission.id === 'T5' && p.kind === 'bridge-gate' && p.requiresResonance && w.ext?.resonanceFloors?.[p.layer])
      unlockGate(w, p.id, onUnlockGate);
  }
  if (w.mission.id === 'T3') {
    for (const e of w.enemies ?? []) {
      if (e.unlockGateId && e.hp <= 0 && (!e.prismTarget || w.mission.progress?.refract))
        unlockGate(w, e.unlockGateId, onUnlockGate);
    }
  }
  for (const p of w.props) if (p.kind === 'trial-stele') stepStele(w, p, dt);
}
