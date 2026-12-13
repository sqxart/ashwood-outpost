import { placeStructure, validateStructure as validateBaseStructure } from './structures.mjs';

export const round6 = n => Math.round(n * 1e6) / 1e6;
export const layerOfZ = z => z <= -2 ? 'basement' : z <= 1 ? 'ground' : z <= 3 ? 'mid' : 'upper';
const floor = (id, rect, z) => ({ id, rect, z, layer: layerOfZ(z), holes: [], walkable: true });
const port = (id, side, x, y, z, surfaceId) => ({ id, side, x, y, z, surfaceId });
const at = (x, y, z, surfaceId) => ({ x, y, z, surfaceId, layer: layerOfZ(z) });
const piece = (id, bounds, surfaces, ports, extra = {}) => ({
  id, name: id, bounds, ports, surfaces, walls: [], links: [], anchors: [], decors: [], mistZones: [], terrainHoles: [],
  spawn: at((surfaces[0].rect[0] + surfaces[0].rect[2]) / 2, (surfaces[0].rect[1] + surfaces[0].rect[3]) / 2, surfaces[0].z, surfaces[0].id),
  ...extra,
});
function stair(p, id, rect, z, zEnd, from, to) {
  p.surfaces.push({ ...floor(id, rect, z), layer: 'stairs', zEnd, axis: 'y' });
  p.links.push({ id, kind: 'stair', surface: id, from, to,
    start: at((rect[0] + rect[2]) / 2, rect[1], z, from), end: at((rect[0] + rect[2]) / 2, rect[3], zEnd, to) });
  return p;
}

const straight = stair(piece('stair-straight', [0, 0, 4, 16], [floor('foot', [0, 0, 4, 2], 0), floor('head', [0, 14, 4, 16], 4)],
  [port('foot', 'north', 2, 0, 0, 'foot'), port('head', 'south', 2, 16, 4, 'head')]), 'flight', [0, 2, 4, 14], 0, 4, 'foot', 'head');
const switchback = piece('ramp-switchback', [0, 0, 8, 16],
  [floor('foot', [0, 0, 4, 2], 0), floor('turn', [0, 14, 8, 16], 2), floor('head', [4, 0, 8, 2], 4)],
  [port('foot', 'north', 2, 0, 0, 'foot'), port('head', 'north', 6, 0, 4, 'head')]);
stair(switchback, 'outbound', [0, 2, 4, 14], 0, 2, 'foot', 'turn');
stair(switchback, 'return', [4, 2, 8, 14], 4, 2, 'head', 'turn');
const terrace = piece('terrace-steps', [0, 0, 8, 18],
  [floor('foot', [0, 0, 8, 2], 0), floor('mid', [0, 8, 8, 10], 2), floor('head', [0, 16, 8, 18], 4)],
  [port('foot', 'north', 4, 0, 0, 'foot'), port('head', 'south', 4, 18, 4, 'head')]);
stair(terrace, 'lower-flight', [0, 2, 8, 8], 0, 2, 'foot', 'mid');
stair(terrace, 'upper-flight', [0, 10, 8, 16], 2, 4, 'mid', 'head');
const aqueduct = stair(piece('sunken-aqueduct', [0, 0, 12, 20],
  [floor('entry', [0, 0, 12, 2], 0), floor('basin', [0, 14, 12, 20], -4), floor('channel', [4, 2, 12, 14], -4)],
  [port('entry', 'north', 6, 0, 0, 'entry'), port('basin', 'south', 6, 20, -4, 'basin')],
  { terrainHoles: [[0, 2, 12, 20]] }), 'descent', [0, 2, 4, 14], 0, -4, 'entry', 'basin');
const windShaft = piece('wind-shaft', [0, 0, 8, 8], [floor('foot', [0, 0, 8, 8], 0), floor('head', [0, 0, 8, 8], 4)],
  [port('foot', 'north', 4, 0, 0, 'foot'), port('head', 'south', 4, 8, 4, 'head')]);
const landing = at(6, 6, 4, 'head');
windShaft.links.push({ id: 'updraft', kind: 'lift', from: 'foot', to: 'head', start: at(4, 4, 0, 'foot'), end: { ...landing }, landing });
windShaft.anchors.push({ id: 'wind-turbine', kind: 'wind-turbine', name: '感风叶轮', ...at(4, 4, 0, 'foot'), active: false, chargedUntil: null,
  updraft: { ...at(4, 4, 0, 'foot'), radius: 1.6, height: 4, targetSurfaceId: 'head', landing: { ...landing } } });

export const PIECE_CATALOG = {
  'hall-entry': piece('hall-entry', [0, 0, 12, 8], [floor('hall', [0, 0, 12, 8], 0)],
    [port('north', 'north', 6, 0, 0, 'hall'), port('south', 'south', 6, 8, 0, 'hall')]),
  'stair-straight': straight,
  'ramp-switchback': switchback,
  'skybridge-span': piece('skybridge-span', [0, 0, 8, 20], [floor('span', [0, 0, 8, 20], 4)],
    [port('north', 'north', 4, 0, 4, 'span'), port('south', 'south', 4, 20, 4, 'span')]),
  'terrace-steps': terrace,
  'sunken-aqueduct': aqueduct,
  'observatory-deck': piece('observatory-deck', [0, 0, 12, 12], [floor('deck', [0, 0, 12, 12], 4)],
    [port('north', 'north', 6, 0, 4, 'deck'), port('east', 'east', 12, 6, 4, 'deck')]),
  'wind-shaft': windShaft,
  'prism-gallery': piece('prism-gallery', [0, 0, 8, 12], [floor('gallery', [0, 0, 8, 12], 4)],
    [port('west', 'west', 0, 6, 4, 'gallery'), port('east', 'east', 8, 6, 4, 'gallery')],
    { anchors: [{ id: 'refract-prism', kind: 'refract-prism', name: '能量折射棱镜', ...at(4, 6, 4, 'gallery'), radius: .65, lastRefractAt: null }] }),
};

/** 只旋转水平坐标；坡面仍按排序后的 y 边界插值，故需交换两端高度。 */
export function rotatePiece(p, deg = 0) {
  if (deg !== 0 && deg !== 180) throw new Error('首版仅支持 0°/180° 旋转');
  const cx2 = p.bounds[0] + p.bounds[2], cy2 = p.bounds[1] + p.bounds[3];
  const sides = { north: 'south', south: 'north', east: 'west', west: 'east' };
  const rect = r => deg === 180 ? [cx2 - r[2], cy2 - r[3], cx2 - r[0], cy2 - r[1]].map(round6) : r.map(round6);
  const visit = value => {
    if (Array.isArray(value)) return value.map(visit);
    if (!value || typeof value !== 'object') return typeof value === 'number' ? round6(value) : value;
    const result = {};
    for (const [key, v] of Object.entries(value)) {
      if (key === 'rect' || key === 'bounds') result[key] = rect(v);
      else if (key === 'holes' || key === 'terrainHoles') result[key] = v.map(rect);
      else if (deg === 180 && typeof v === 'number' && (key === 'x' || key === 'homeX')) result[key] = round6(cx2 - v);
      else if (deg === 180 && typeof v === 'number' && (key === 'y' || key === 'homeY')) result[key] = round6(cy2 - v);
      else if (deg === 180 && key === 'side') result[key] = sides[v];
      else result[key] = visit(v);
    }
    if (deg === 180 && value.zEnd !== undefined) { result.z = round6(value.zEnd); result.zEnd = round6(value.z); result.axis = 'y'; }
    return result;
  };
  return visit(p);
}

export const RUIN_TEMPLATES = {
  'ruin-skybridge': { id: 'ruin-skybridge', name: '断桥风廊', pieces: [
    ['entry', 'hall-entry', 0, 0], ['stairs', 'stair-straight', 0, 8], ['wind', 'wind-shaft', 4, 16],
    ['bridge', 'skybridge-span', 0, 24], ['deck', 'observatory-deck', 0, 44],
  ] },
  'ruin-aqueduct': { id: 'ruin-aqueduct', name: '沉渠古庭', pieces: [
    ['entry', 'hall-entry', 0, 0], ['channel', 'sunken-aqueduct', 0, 8],
  ] },
  'ruin-observatory': { id: 'ruin-observatory', name: '棱镜观测台', pieces: [
    ['entry', 'hall-entry', 0, 0], ['steps', 'terrace-steps', 0, 8], ['deck', 'observatory-deck', 0, 26], ['prism', 'prism-gallery', 12, 26],
  ] },
};

/** 同一母版既供生成器也供独立试演使用，实体 ID 不依赖随机放置位置。 */
export function buildRuinStructure(templateId, placement = {}) {
  const template = RUIN_TEMPLATES[templateId];
  if (!template) throw new Error(`未知遗迹母版：${templateId}`);
  const blueprint = { id: templateId, name: template.name, theme: templateId, bounds: [0, 0, 0, 0],
    surfaces: [], walls: [], links: [], anchors: [], decors: [], mistZones: [], terrainHoles: [], ports: [], spawn: at(6, 4, 0, 'entry:hall') };
  for (const [id, pieceId, x, y, rotation = 0] of template.pieces) {
    const placed = placeStructure(rotatePiece(PIECE_CATALOG[pieceId], rotation), { id, x, y });
    for (const key of ['surfaces', 'walls', 'links', 'anchors', 'decors', 'mistZones', 'terrainHoles', 'ports']) blueprint[key].push(...placed[key]);
    blueprint.bounds[2] = Math.max(blueprint.bounds[2], placed.bounds[2]);
    blueprint.bounds[3] = Math.max(blueprint.bounds[3], placed.bounds[3]);
  }
  let core;
  if (templateId === 'ruin-skybridge') {
    blueprint.surfaces.push(floor('walkway', [4, 8, 12, 16], 0));
    for (const [id, y] of [['north-pillar', 25], ['south-pillar', 42]]) blueprint.walls.push({ id, kind: 'pillar', rect: [8.5, y, 9.5, y + 1], z1: 0, z2: 7 });
    blueprint.anchors.push({ id: 'gale-rift', kind: 'gale-rift', name: '狂风裂隙', ...at(4, 34, 4, 'bridge:span'), radius: 6, nextPulseAt: null });
    core = at(6, 50, 4, 'deck:deck');
  } else if (templateId === 'ruin-aqueduct') {
    blueprint.anchors.push({ id: 'plant-pad', kind: 'plant-pad', name: '古木重力压板终端', ...at(6, 25, -4, 'channel:basin'), trigger: 'plant-decoy', active: false, targetNodeId: 'device-core' });
    blueprint.anchors.push({ id: 'brood-sac', kind: 'brood-sac', name: '母体孢囊', ...at(8, 16, -4, 'channel:channel'), radius: 6, hp: 80, maxHp: 80, nextPulseAt: null });
    core = at(10, 26, -4, 'channel:basin');
  } else {
    blueprint.anchors.push({ id: 'mana-cluster', kind: 'mana-cluster', name: '高能晶簇', ...at(4, 32, 4, 'deck:deck'), radius: 5.5, nextPulseAt: null });
    core = at(6, 36, 4, 'deck:deck');
  }
  blueprint.anchors.push({ id: 'device-core', kind: 'beacon', name: template.name, ...core, active: false });
  // 入口与地形的显式门连接供现有寻路器消费，步行校验本身从入口台面开始。
  blueprint.links.push({ id: 'entry-door', kind: 'door', from: 'entry:hall', to: 'terrain', start: at(6, 0, 0, 'entry:hall'), end: at(6, -1, 0, 'terrain') });
  const { rotation = 0, ...offset } = placement;
  const result = placeStructure(rotatePiece(blueprint, rotation), { id: templateId, ...offset });
  validateStructureReachability(result);
  return result;
}

const epsilon = 1e-6;
const heightAt = (s, p) => s.z + (s.zEnd === undefined ? 0 : (s.zEnd - s.z) * (s.axis === 'x' ? (p.x - s.rect[0]) / (s.rect[2] - s.rect[0]) : (p.y - s.rect[1]) / (s.rect[3] - s.rect[1])));
function onSurface(s, p) {
  return s.walkable !== false && p.x >= s.rect[0] - epsilon && p.x <= s.rect[2] + epsilon && p.y >= s.rect[1] - epsilon && p.y <= s.rect[3] + epsilon
    && Math.abs(heightAt(s, p) - (p.z ?? 0)) <= epsilon
    && !(s.holes || []).some(h => p.x > h[0] + epsilon && p.x < h[2] - epsilon && p.y > h[1] + epsilon && p.y < h[3] - epsilon);
}

/** 检查重叠区域或公共边是否含实心等高接触，洞口不能伪造邻接关系。 */
function adjacent(a, b) {
  if (a.zEnd !== undefined || b.zEnd !== undefined || Math.abs(a.z - b.z) > epsilon) return false;
  const r = [Math.max(a.rect[0], b.rect[0]), Math.max(a.rect[1], b.rect[1]), Math.min(a.rect[2], b.rect[2]), Math.min(a.rect[3], b.rect[3])];
  if (r[0] > r[2] + epsilon || r[1] > r[3] + epsilon || r[2] - r[0] < epsilon && r[3] - r[1] < epsilon) return false;
  const cuts = (lo, hi, axis) => {
    const edges = [lo, hi];
    for (const h of [...(a.holes || []), ...(b.holes || [])]) for (const n of [h[axis], h[axis + 2]]) if (n > lo && n < hi) edges.push(n);
    edges.sort((x, y) => x - y);
    return edges.length === 2 && lo === hi ? [lo] : edges.slice(1).map((n, i) => (n + edges[i]) / 2);
  };
  for (const x of cuts(r[0], r[2], 0)) for (const y of cuts(r[1], r[3], 1)) {
    const p = { x, y, z: a.z };
    if (onSurface(a, p) && onSurface(b, p)) return true;
  }
  return false;
}

/** 只依赖实心台面、门与楼梯；升降及机关控制的连接不参与通关证明。 */
export function validateStructureReachability(structure) {
  validateStructure(structure);
  const surfaces = structure.surfaces.filter(s => s.walkable !== false), graph = new Map(surfaces.map(s => [s.id, new Set()]));
  graph.set('terrain', new Set());
  const connect = (a, b) => { if (graph.has(a) && graph.has(b)) { graph.get(a).add(b); graph.get(b).add(a); } };
  for (let i = 0; i < surfaces.length; i++) for (let j = i + 1; j < surfaces.length; j++) if (adjacent(surfaces[i], surfaces[j])) connect(surfaces[i].id, surfaces[j].id);
  for (const l of structure.links) {
    if (l.kind === 'lift' || l.active === false || l.mechanismId || l.requiresMechanism) continue;
    if (l.kind !== 'door' && l.kind !== 'stair' && !(l.kind === undefined && graph.has(l.surface))) continue;
    if (!graph.has(l.from) || !graph.has(l.to) || l.kind !== 'door' && !graph.has(l.surface)) continue;
    connect(l.from, l.to);
    if (graph.has(l.surface)) { connect(l.from, l.surface); connect(l.to, l.surface); }
  }
  const resolve = p => {
    if (!p) return null;
    if (p.surfaceId === 'terrain') return Math.abs(p.z ?? 0) <= epsilon && !(structure.terrainHoles || []).some(h => p.x > h[0] && p.x < h[2] && p.y > h[1] && p.y < h[3]) ? 'terrain' : null;
    return surfaces.find(s => (!p.surfaceId || s.id === p.surfaceId) && onSurface(s, p))?.id ?? null;
  };
  const start = resolve(structure.spawn);
  if (!start) throw new Error('出生点不在可行走表面上');
  const reached = new Set([start]), pending = [start];
  for (let i = 0; i < pending.length; i++) for (const id of graph.get(pending[i])) if (!reached.has(id)) { reached.add(id); pending.push(id); }
  for (const beacon of structure.anchors.filter(a => a.kind === 'beacon')) if (!reached.has(resolve(beacon))) throw new Error(`信标 ${beacon.id} 没有纯步行可达路径`);
  return true;
}

/** 断崖只验证两端支撑，不要求中间存在楼梯面。 */
export function validateStructure(structure) {
  if (!structure.links.some(l => l.kind === 'gap' || l.kind === 'adjacent')) return validateBaseStructure(structure);
  const links = structure.links.map(l => {
    if (l.kind !== 'gap' && l.kind !== 'adjacent') return l;
    for (const [id, p] of [[l.from, l.start], [l.to, l.end]]) {
      if (![p?.x, p?.y, p?.z].every(Number.isFinite) ||
          p.surfaceId && p.surfaceId !== id || trialSurface(structure, { ...p, surfaceId: id }) !== id)
        throw new Error(`连接 ${l.id} 的端点不在可行走表面上`);
    }
    return { ...l, kind: 'door' };
  });
  return validateBaseStructure({ ...structure, links });
}

function trialSurface(structure, point) {
  if (!point) return null;
  if (point.surfaceId === 'terrain') {
    const inHole = (structure.terrainHoles || []).some(([x1,y1,x2,y2]) => point.x > x1 && point.x < x2 && point.y > y1 && point.y < y2);
    return Math.abs(point.z ?? 0) <= epsilon && !inHole ? 'terrain' : null;
  }
  return structure.surfaces.find(s => (!point.surfaceId || s.id === point.surfaceId) && onSurface(s, point))?.id ?? null;
}

export function validateTrialReachability(structure, { tier = 1, abilities = [] } = {}) {
  validateStructure(structure);
  const start = trialSurface(structure, structure.spawn);
  if (!start) throw new Error('出生点不在可行走表面上');
  const floors = structure.surfaces.filter(s => s.walkable !== false);
  const floorIds = new Set(['terrain', ...floors.map(s => s.id)]);
  const anchors = structure.anchors;
  const links = [...structure.links];
  // 两面之间有显式门或断崖时，公共边不能绕过通行条件。
  for (let i = 0; i < floors.length; i++) for (const b of floors.slice(i + 1)) {
    const a = floors[i];
    if (adjacent(a,b) && !structure.links.some(l => l.from === a.id && l.to === b.id || l.to === a.id && l.from === b.id))
      links.push({ kind: 'adjacent', from: a.id, to: b.id });
  }
  const has = ability => abilities.includes(ability);
  const locks = l => {
    const refs = [l.gateId, l.mechanismId].filter(Boolean);
    if (l.requiresMechanism && (l.requiresMechanism !== true || !refs.length)) refs.push(l.requiresMechanism);
    return refs;
  };
  const walkable = l => ['door','stair','adjacent'].includes(l.kind ?? 'stair') && !locks(l).length && l.active !== false;
  const walkReached = new Set([start]);

  function expand(reached, allowed) {
    let size;
    do {
      size = reached.size;
      for (const l of links) {
        if (!floorIds.has(l.from) || !floorIds.has(l.to)) continue;
        const stair = (l.kind ?? 'stair') === 'stair' && floorIds.has(l.surface);
        if (!reached.has(l.from) && !reached.has(l.to) && !(stair && reached.has(l.surface))) continue;
        if (!allowed(l)) continue;
        reached.add(l.from); reached.add(l.to);
        if (stair) reached.add(l.surface);
      }
    } while (size !== reached.size);
  }
  expand(walkReached, walkable);
  const abilityReached = new Set(walkReached);
  const reachable = a => abilityReached.has(trialSurface(structure, a));
  function canTrigger(a) {
    if (a.prismTarget) {
      return anchors.some(p => p.kind === 'refract-prism' && floors.some(f => f.id !== a.surfaceId && abilityReached.has(f.id)
        && Math.abs(f.z - (p.z ?? 0)) < 1.5 && Math.hypot((f.rect[0] + f.rect[2]) / 2 - p.x, (f.rect[1] + f.rect[3]) / 2 - p.y) < 12));
    }
    if (a.kind === 'shadow-core') {
      if (!(tier >= 3 && has('shadow'))) return false;
      if (reachable(a)) return true;
      return floors.some(f => abilityReached.has(f.id) && Math.abs(f.z - (a.z ?? 0)) < 1.5
        && Math.hypot(Math.max(f.rect[0] - a.x, 0, a.x - f.rect[2]), Math.max(f.rect[1] - a.y, 0, a.y - f.rect[3])) <= 3);
    }
    if (!reachable(a)) return false;
    if (a.kind === 'plant-pad') return tier >= 3 && has('plant');
    if (a.kind === 'lightning-rod') return has('lightning');
    return true;
  }
  function openLock(ref, l) {
    const gate = anchors.find(a => a.kind === 'bridge-gate' && a.id === ref);
    if (gate) {
      if (gate.active || gate.unlocked || gate.manualOpen) return true;
      if (gate.requiresResonance) return has('resonance') && (reachable(gate) ||
        floors.some(s => (s.layer ?? layerOfZ(s.z)) === (gate.layer ?? layerOfZ(gate.z ?? 0)) && abilityReached.has(s.id)));
      return anchors.some(a => a.unlockGateId === gate.id && canTrigger(a));
    }
    const mechanism = anchors.find(a => a.id === ref);
    if (mechanism) return canTrigger(mechanism);
    if (ref === true) return anchors.some(a => a.unlockGateId === l.id && canTrigger(a));
    if (ref === 'resonance' || ref === 'wind') return has(ref);
    return anchors.some(a => a.kind === ref && canTrigger(a));
  }
  expand(abilityReached, l => {
    if (walkable(l)) return true;
    const refs = locks(l);
    if (l.kind === 'lift' && has('wind') && !l.gateId) return true;
    if (!refs.every(ref => openLock(ref, l))) return false;
    if (l.kind === 'gap') return tier >= (l.minTier ?? 1) && (!l.requires || has(l.requires));
    if (l.kind === 'lift') return has('wind') || refs.length > 0 || anchors.some(a =>
      a.kind === 'wind-turbine' && a.surfaceId === l.from && reachable(a) &&
      (a.updraft?.targetSurfaceId === l.to || !a.updraft?.targetSurfaceId && Math.hypot(a.x-l.start.x, a.y-l.start.y) <= 2.4));
    return refs.length > 0 && ['door','stair','adjacent'].includes(l.kind ?? 'stair');
  });
  for (const beacon of anchors.filter(a => a.kind === 'beacon'))
    if (!abilityReached.has(trialSurface(structure, beacon))) throw new Error(`信标 ${beacon.id} 在当前能力下不可达`);
  return { ok: true, walkReached, abilityReached };
}
