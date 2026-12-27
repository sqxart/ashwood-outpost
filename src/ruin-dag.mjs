import { placeStructure, validateStructure } from './structures.mjs';
import { ecologyDefaults } from './entity-kinds.mjs';
import { layerOfZ, round6, validateStructureReachability } from './pieces.mjs';
import { MONSTER_CATALOG } from '../public/monster-catalog.mjs';
import { decorateRoomGuards, ruinGuardSpecies } from './encounter-director.mjs';

const SIDES = ['north', 'east', 'south', 'west'];
const OPPOSITE = { north: 'south', south: 'north', east: 'west', west: 'east' };
const ROTATED_SIDE = { north: 'east', east: 'south', south: 'west', west: 'north' };
const DIR_NORMAL = { north: [0, -1], south: [0, 1], west: [-1, 0], east: [1, 0] };

function hashStr(text) {
  let h = 2166136261;
  for (const ch of String(text)) h = Math.imul(h ^ ch.charCodeAt(0), 16777619);
  return h >>> 0;
}

function makeRng(seed) {
  let s = hashStr(seed) || 1;
  return () => {
    s ^= s << 13; s ^= s >>> 17; s ^= s << 5;
    return (s >>> 0) / 4294967296;
  };
}

/** 顺时针旋转局部构件 90 度（以 bounds 宽高为锚），保持梯面 axis 与高度端点严格对齐。 */
function rotateOnce90(p) {
  const [bx1, by1, bx2, by2] = p.bounds;
  const W = bx2 - bx1, D = by2 - by1;
  const pt = (x, y) => [round6(bx1 + D - (y - by1)), round6(by1 + (x - bx1))];
  const rect = r => {
    const [nx1, ny1] = pt(r[0], r[3]);
    const [nx2, ny2] = pt(r[2], r[1]);
    return [Math.min(nx1, nx2), Math.min(ny1, ny2), Math.max(nx1, nx2), Math.max(ny1, ny2)];
  };
  const visit = v => {
    if (Array.isArray(v)) return v.map(visit);
    if (!v || typeof v !== 'object') return typeof v === 'number' ? round6(v) : v;
    const out = {};
    for (const [k, val] of Object.entries(v)) {
      if (k === 'rect' || k === 'bounds') out[k] = rect(val);
      else if (k === 'holes' || k === 'terrainHoles') out[k] = val.map(rect);
      else if (k === 'side') out[k] = ROTATED_SIDE[val] ?? val;
      else if (k === 'axis') out[k] = val === 'x' ? 'y' : 'x';
      else out[k] = visit(val);
    }
    if (typeof v.side === 'string' && typeof v.id === 'string' && ROTATED_SIDE[v.id]) {
      out.id = ROTATED_SIDE[v.id];
    }
    if (typeof v.x === 'number' && typeof v.y === 'number') {
      const [nx, ny] = pt(v.x, v.y);
      out.x = nx; out.y = ny;
    }
    if (typeof v.homeX === 'number' && typeof v.homeY === 'number') {
      const [hx, hy] = pt(v.homeX, v.homeY);
      out.homeX = hx; out.homeY = hy;
    }
    if (v.zEnd !== undefined && v.axis !== 'x') {
      out.z = round6(v.zEnd);
      out.zEnd = round6(v.z);
    }
    return out;
  };
  return visit(p);
}

/** 支持 0°/90°/180°/270° 四向旋转并保持局部基准一致。 */
export function rotatePiece4(piece, deg = 0) {
  if (![0, 90, 180, 270].includes(deg)) throw new Error(`仅支持 0°/90°/180°/270° 旋转，收到 ${deg}`);
  let current = structuredClone(piece);
  for (let i = 0; i < deg / 90; i++) current = rotateOnce90(current);
  return current;
}

const at = (x, y, z, surfaceId) => ({ x, y, z, surfaceId, layer: layerOfZ(z) });
const port = (id, side, x, y, z, surfaceId) => ({ id, side, x, y, z, surfaceId });

/** 在矩形边界内嵌 0.4m 生成四壁，并自动为开口留下 4m 门洞与门楣或窗台。 */
function addWallSpan(walls, id, horiz, fixedLo, fixedHi, a, b, z1, z2, opening) {
  const mk = (suffix, s1, s2, loZ = z1, hiZ = z2, kind = 'wall') => {
    if (s2 - s1 < .05 || hiZ - loZ < .05) return;
    walls.push({ id: `${id}-${suffix}`, kind, rect: horiz ? [s1, fixedLo, s2, fixedHi] : [fixedLo, s1, fixedHi, s2], z1: loZ, z2: hiZ });
  };
  if (!opening) { mk('full', a, b); return; }
  const { start, end, kind = 'door' } = opening;
  if (kind === 'open') return;
  if (kind === 'rail') { mk('rail', a, b, z1, z1 + .65, 'rail'); return; }
  if (kind === 'ruin') { mk('l', a, start); mk('r', end, b); mk('low', start, end, z1, z1 + 1.25, 'ruin'); return; }
  mk('l', a, start); mk('r', end, b);
  if (kind === 'door') mk('lintel', start, end, z1 + 2.6, z2);
  else if (kind === 'window') { mk('sill', start, end, z1, z1 + .65); mk('top', start, end, z1 + 2.5, z2); }
}

function buildRoomWalls(w, d, z1, z2, sides = {}) {
  const walls = [], t = .4;
  addWallSpan(walls, 'w-north', true, 0, t, 0, w, z1, z2, sides.north);
  addWallSpan(walls, 'w-south', true, d - t, d, 0, w, z1, z2, sides.south);
  addWallSpan(walls, 'w-west', false, 0, t, t, d - t, z1, z2, sides.west);
  addWallSpan(walls, 'w-east', false, w - t, w, t, d - t, z1, z2, sides.east);
  return walls;
}

function room({ id, category, w, d, z = 0, roof = true, openings = {}, ports = [], extraWalls = [], extraSurfaces = [], links = [], anchors = [], decors = [], mistZones = [], terrainHoles = [], spawns = [] }) {
  const surfaces = [
    { id: 'floor', rect: [0, 0, w, d], z, layer: layerOfZ(z), holes: [], walkable: true },
    ...extraSurfaces,
  ];
  if (roof) surfaces.push({ id: 'roof', rect: [0, 0, w, d], z: z + 3.8, layer: 'roof', holes: [], walkable: false });
  const walls = [...buildRoomWalls(w, d, z, z + 3.8, openings), ...extraWalls];
  if (z <= -2 && !terrainHoles.length) terrainHoles = [[0, 0, w, d]];
  const spawnPort = ports[0] || { x: w / 2, y: d / 2, z, surfaceId: 'floor' };
  return {
    id, category, bounds: [0, 0, w, d], ports, surfaces, walls, links, anchors, decors, mistZones, terrainHoles, spawns,
    spawn: at(spawnPort.x, spawnPort.y, spawnPort.z, spawnPort.surfaceId),
  };
}

/** 24 个富细节立体房间构件（6 类 × 4 件）：自带围墙、门洞窗台、装饰、浓雾、机关与刷怪槽。 */
export const RICH_PIECE_CATALOG = {
  // === A. 前庭入口类（4 件） ===
  'entry-gatehouse': room({
    id: 'entry-gatehouse', category: 'entry', w: 12, d: 10, z: 0, roof: false,
    openings: { south: { start: 4, end: 8, kind: 'door' }, north: { start: 4, end: 8, kind: 'door' }, west: { start: 3, end: 7, kind: 'window' }, east: { start: 3, end: 7, kind: 'window' } },
    ports: [port('south', 'south', 6, 10, 0, 'floor'), port('north', 'north', 6, 0, 0, 'floor')],
    decors: [{ id: 'd1', kind: 'brazier', x: 2.2, y: 8.6, z: 0, height: 2.4 }, { id: 'd2', kind: 'brazier', x: 9.8, y: 8.6, z: 0, height: 2.4 }],
    spawns: [{ kind: 'crate', x: 2.2, y: 2.5, z: 0, surfaceId: 'floor' }, { kind: 'crate', x: 9.8, y: 2.5, z: 0, surfaceId: 'floor' }],
  }),
  'entry-courtyard': room({
    id: 'entry-courtyard', category: 'entry', w: 14, d: 12, z: 0, roof: false,
    openings: { south: { start: 5, end: 9, kind: 'door' }, north: { start: 5, end: 9, kind: 'door' }, east: { start: 4, end: 8, kind: 'door' }, west: { start: 3, end: 9, kind: 'ruin' } },
    ports: [port('south', 'south', 7, 12, 0, 'floor'), port('north', 'north', 7, 0, 0, 'floor'), port('east', 'east', 14, 6, 0, 'floor')],
    extraWalls: [{ id: 'cover-a', kind: 'ruin', rect: [3.4, 5.2, 5.6, 5.9], z1: 0, z2: 1.4 }],
    decors: [{ id: 'd1', kind: 'buttress', x: 1.4, y: 1.5, z: 0, height: 3.4 }, { id: 'd2', kind: 'rubble', x: 4.5, y: 5.55, z: 1.4, height: .4 }],
    spawns: [{ kind: 'rusher', x: 9.8, y: 6, z: 0, surfaceId: 'floor' }, { kind: 'barrel', x: 4.2, y: 7.2, z: 0, surfaceId: 'floor' }],
  }),
  'entry-bastion': room({
    id: 'entry-bastion', category: 'entry', w: 12, d: 12, z: 0,
    openings: { south: { start: 4, end: 8, kind: 'door' }, north: { start: 4, end: 8, kind: 'door' }, west: { start: 4, end: 8, kind: 'door' }, east: { start: 3, end: 9, kind: 'window' } },
    ports: [port('south', 'south', 6, 12, 0, 'floor'), port('north', 'north', 6, 0, 0, 'floor'), port('west', 'west', 0, 6, 0, 'floor')],
    decors: [{ id: 'd1', kind: 'monolith', x: 2.2, y: 2.2, z: 0, height: 2.8 }, { id: 'd2', kind: 'lantern', x: 9.8, y: 2.2, z: 0, height: 2.5 }],
    spawns: [{ kind: 'ranger', x: 9, y: 4, z: 0, surfaceId: 'floor' }, { kind: 'crate', x: 2.5, y: 9.5, z: 0, surfaceId: 'floor' }],
  }),
  'entry-colonnade': room({
    id: 'entry-colonnade', category: 'entry', w: 12, d: 14, z: 0, roof: false,
    openings: { south: { start: 4, end: 8, kind: 'door' }, north: { start: 4, end: 8, kind: 'door' }, west: { start: 2, end: 12, kind: 'ruin' }, east: { start: 2, end: 12, kind: 'ruin' } },
    ports: [port('south', 'south', 6, 14, 0, 'floor'), port('north', 'north', 6, 0, 0, 'floor')],
    extraWalls: [{ id: 'col-w', kind: 'pillar', rect: [2.4, 6.2, 3.4, 7.2], z1: 0, z2: 3.8 }, { id: 'col-e', kind: 'pillar', rect: [8.6, 6.2, 9.6, 7.2], z1: 0, z2: 3.8 }],
    decors: [{ id: 'd1', kind: 'spire', x: 2.9, y: 6.7, z: 3.8, height: 2.1 }, { id: 'd2', kind: 'spire', x: 9.1, y: 6.7, z: 3.8, height: 2.1 }],
    mistZones: [{ id: 'm1', label: '廊道微瘴', rect: [1, 3.5, 11, 10.5], z: 0, layer: 'ground', corrosive: false, severity: 0 }],
    spawns: [{ kind: 'rusher', x: 6, y: 6.5, z: 0, surfaceId: 'floor' }],
  }),

  // === B. 1F 主战厅类（4 件） ===
  'hall-pillared': room({
    id: 'hall-pillared', category: 'hall', w: 16, d: 14, z: 0,
    openings: { south: { start: 6, end: 10, kind: 'door' }, north: { start: 6, end: 10, kind: 'door' }, west: { start: 5, end: 9, kind: 'door' }, east: { start: 5, end: 9, kind: 'door' } },
    ports: [port('south', 'south', 8, 14, 0, 'floor'), port('north', 'north', 8, 0, 0, 'floor'), port('west', 'west', 0, 7, 0, 'floor'), port('east', 'east', 16, 7, 0, 'floor')],
    extraWalls: [
      { id: 'p1', kind: 'pillar', rect: [3.2, 3.2, 4.4, 4.4], z1: 0, z2: 3.8 },
      { id: 'p2', kind: 'pillar', rect: [11.6, 3.2, 12.8, 4.4], z1: 0, z2: 3.8 },
      { id: 'p3', kind: 'pillar', rect: [3.2, 9.6, 4.4, 10.8], z1: 0, z2: 3.8 },
      { id: 'p4', kind: 'pillar', rect: [11.6, 9.6, 12.8, 10.8], z1: 0, z2: 3.8 },
    ],
    decors: [{ id: 'd1', kind: 'conduit', x: 3.8, y: 3.8, z: 0, height: 3.8 }, { id: 'd2', kind: 'conduit', x: 12.2, y: 10.2, z: 0, height: 3.8 }],
    mistZones: [{ id: 'm1', label: '战厅残雾', rect: [4.5, 4.5, 11.5, 9.5], z: 0, layer: 'ground', corrosive: false, severity: 0 }],
    spawns: [
      { kind: 'rusher', x: 6, y: 5.5, z: 0, surfaceId: 'floor' },
      { kind: 'ranger', x: 10.5, y: 5.5, z: 0, surfaceId: 'floor' },
      { kind: 'barrel', x: 8, y: 7, z: 0, surfaceId: 'floor' },
      { kind: 'crate', x: 2, y: 2, z: 0, surfaceId: 'floor' },
    ],
  }),
  'hall-split': room({
    id: 'hall-split', category: 'hall', w: 16, d: 14, z: 0,
    openings: { south: { start: 6, end: 10, kind: 'door' }, north: { start: 6, end: 10, kind: 'door' }, east: { start: 5, end: 9, kind: 'door' }, west: { start: 3, end: 11, kind: 'window' } },
    ports: [port('south', 'south', 8, 14, 0, 'floor'), port('north', 'north', 8, 0, 0, 'floor'), port('east', 'east', 16, 7, 0, 'floor')],
    extraWalls: [{ id: 'mid-div', kind: 'ruin', rect: [4.5, 6.7, 11.5, 7.3], z1: 0, z2: 1.5 }],
    decors: [{ id: 'd1', kind: 'brazier', x: 3.2, y: 7, z: 0, height: 2.3 }, { id: 'd2', kind: 'brazier', x: 12.8, y: 7, z: 0, height: 2.3 }],
    spawns: [
      { kind: 'ranger', x: 6.5, y: 4, z: 0, surfaceId: 'floor' },
      { kind: 'rusher', x: 11, y: 9, z: 0, surfaceId: 'floor' },
      { kind: 'crate', x: 13.5, y: 2.2, z: 0, surfaceId: 'floor' },
    ],
  }),
  'hall-atrium': room({
    id: 'hall-atrium', category: 'hall', w: 16, d: 16, z: 0, roof: false,
    openings: { south: { start: 6, end: 10, kind: 'door' }, north: { start: 6, end: 10, kind: 'door' }, west: { start: 6, end: 10, kind: 'door' }, east: { start: 6, end: 10, kind: 'door' } },
    ports: [port('south', 'south', 8, 16, 0, 'floor'), port('north', 'north', 8, 0, 0, 'floor'), port('west', 'west', 0, 8, 0, 'floor'), port('east', 'east', 16, 8, 0, 'floor')],
    extraWalls: [{ id: 'pedestal', kind: 'ruin', rect: [7, 7, 9, 9], z1: 0, z2: 1.2 }],
    decors: [{ id: 'd1', kind: 'crystal', x: 8, y: 8, z: 1.2, height: 2.4 }, { id: 'd2', kind: 'monolith', x: 2.4, y: 2.4, z: 0, height: 3 }],
    spawns: [
      { kind: 'elite', x: 8, y: 4.5, z: 0, surfaceId: 'floor', hp: 95, ward: 'magic', name: '中庭重甲守卫' },
      { kind: 'barrel', x: 5, y: 8, z: 0, surfaceId: 'floor' },
    ],
  }),
  'hall-crossroads': room({
    id: 'hall-crossroads', category: 'hall', w: 14, d: 14, z: 0,
    openings: { south: { start: 5, end: 9, kind: 'door' }, north: { start: 5, end: 9, kind: 'door' }, west: { start: 5, end: 9, kind: 'door' }, east: { start: 5, end: 9, kind: 'door' } },
    ports: [port('south', 'south', 7, 14, 0, 'floor'), port('north', 'north', 7, 0, 0, 'floor'), port('west', 'west', 0, 7, 0, 'floor'), port('east', 'east', 14, 7, 0, 'floor')],
    extraWalls: [{ id: 'c1', kind: 'pillar', rect: [2.6, 2.6, 3.6, 3.6], z1: 0, z2: 3.8 }, { id: 'c2', kind: 'pillar', rect: [10.4, 10.4, 11.4, 11.4], z1: 0, z2: 3.8 }],
    decors: [{ id: 'd1', kind: 'lantern', x: 11, y: 2.5, z: 0, height: 2.4 }, { id: 'd2', kind: 'rubble', x: 3, y: 11, z: 0, height: .6 }],
    spawns: [{ kind: 'rusher', x: 5.5, y: 5.5, z: 0, surfaceId: 'floor' }, { kind: 'ranger', x: 9.5, y: 9.5, z: 0, surfaceId: 'floor' }],
  }),

  // === C. 垂直连接与升降核类（4 件） ===
  'vert-grand-stair': (() => {
    const walls = [
      ...buildRoomWalls(12, 16, 0, 7.8, { south: { start: 4, end: 8, kind: 'door' }, north: { start: 4, end: 8, kind: 'open' } }),
      { id: 'n-l', kind: 'wall', rect: [0, 0, 4, .4], z1: 4, z2: 7.8 },
      { id: 'n-r', kind: 'wall', rect: [8, 0, 12, .4], z1: 4, z2: 7.8 },
      { id: 'n-top', kind: 'wall', rect: [4, 0, 8, .4], z1: 6.6, z2: 7.8 },
      { id: 'rail-w', kind: 'rail', rect: [3.2, 4, 3.5, 12], z1: 0, z2: 4.5 },
      { id: 'rail-e', kind: 'rail', rect: [8.5, 4, 8.8, 12], z1: 0, z2: 4.5 },
    ];
    return {
      id: 'vert-grand-stair', category: 'vertical', bounds: [0, 0, 12, 16],
      ports: [port('south', 'south', 6, 16, 0, 'foot'), port('north', 'north', 6, 0, 4, 'head')],
      surfaces: [
        { id: 'foot', rect: [0, 12, 12, 16], z: 0, layer: 'ground', holes: [], walkable: true },
        { id: 'flight', rect: [3.5, 4, 8.5, 12], z: 4, zEnd: 0, axis: 'y', layer: 'stairs', holes: [], walkable: true },
        { id: 'head', rect: [0, 0, 12, 4], z: 4, layer: 'upper', holes: [], walkable: true },
      ],
      walls,
      links: [{ id: 'flight', kind: 'stair', surface: 'flight', from: 'foot', to: 'head', start: at(6, 12, 0, 'foot'), end: at(6, 4, 4, 'head') }],
      anchors: [],
      decors: [{ id: 'd1', kind: 'monolith', x: 2.2, y: 14, z: 0, height: 2.8 }, { id: 'd2', kind: 'lantern', x: 9.8, y: 2, z: 4, height: 2.4 }],
      mistZones: [], terrainHoles: [],
      spawns: [{ kind: 'ranger', x: 2.4, y: 2.2, z: 4, surfaceId: 'head' }, { kind: 'crate', x: 10, y: 14, z: 0, surfaceId: 'foot' }],
      spawn: at(6, 14, 0, 'foot'),
    };
  })(),

  'vert-switchback': (() => {
    const walls = [
      ...buildRoomWalls(14, 16, 0, 7.8, { south: { start: 1.5, end: 5.5, kind: 'door' }, east: { start: 12, end: 15.6, kind: 'open' }, north: { start: 4, end: 10, kind: 'window' } }),
      { id: 'e-bot-top', kind: 'wall', rect: [13.6, 12, 14, 15.6], z1: 6.6, z2: 7.8 },
      { id: 'e-under', kind: 'wall', rect: [13.6, 12, 14, 15.6], z1: 0, z2: 3.9 },
      { id: 'center-sep', kind: 'wall', rect: [6.8, 4.2, 7.2, 15.6], z1: 0, z2: 7.8 },
    ];
    return {
      id: 'vert-switchback', category: 'vertical', bounds: [0, 0, 14, 16],
      ports: [port('south', 'south', 3.5, 16, 0, 'foot'), port('east', 'east', 14, 14, 4, 'head')],
      surfaces: [
        { id: 'foot', rect: [0, 12, 7, 16], z: 0, layer: 'ground', holes: [], walkable: true },
        { id: 'outbound', rect: [1, 4, 6, 12], z: 2, zEnd: 0, axis: 'y', layer: 'stairs', holes: [], walkable: true },
        { id: 'mid', rect: [0, 0, 14, 4], z: 2, layer: 'mid', holes: [], walkable: true },
        { id: 'return', rect: [8, 4, 13, 12], z: 2, zEnd: 4, axis: 'y', layer: 'stairs', holes: [], walkable: true },
        { id: 'head', rect: [7, 12, 14, 16], z: 4, layer: 'upper', holes: [], walkable: true },
      ],
      walls,
      links: [
        { id: 'outbound', kind: 'stair', surface: 'outbound', from: 'foot', to: 'mid', start: at(3.5, 12, 0, 'foot'), end: at(3.5, 4, 2, 'mid') },
        { id: 'return', kind: 'stair', surface: 'return', from: 'mid', to: 'head', start: at(10.5, 4, 2, 'mid'), end: at(10.5, 12, 4, 'head') },
      ],
      anchors: [],
      decors: [{ id: 'd1', kind: 'spire', x: 7, y: 2, z: 2, height: 3.1 }, { id: 'd2', kind: 'brazier', x: 1.8, y: 2, z: 2, height: 2.2 }],
      mistZones: [], terrainHoles: [],
      spawns: [{ kind: 'rusher', x: 12, y: 2, z: 2, surfaceId: 'mid' }, { kind: 'crate', x: 8.5, y: 14, z: 4, surfaceId: 'head' }],
      spawn: at(3.5, 14, 0, 'foot'),
    };
  })(),

  'vert-wind-shaft': (() => {
    const landing = at(4.5, 3, 4, 'head');
    const walls = [
      ...buildRoomWalls(12, 16, 0, 7.8, { south: { start: 3, end: 7, kind: 'door' }, north: { start: 4, end: 8, kind: 'open' } }),
      { id: 'n-l', kind: 'wall', rect: [0, 0, 4, .4], z1: 4, z2: 7.8 },
      { id: 'n-r', kind: 'wall', rect: [8, 0, 12, .4], z1: 4, z2: 7.8 },
      { id: 'n-top', kind: 'wall', rect: [4, 0, 8, .4], z1: 6.6, z2: 7.8 },
      { id: 'wind-gate', kind: 'wall', rect: [.4, 6.2, 8.3, 6.6], z1: 0, z2: 3.9 },
      { id: 'stair-div', kind: 'wall', rect: [8.2, 6.2, 8.5, 13.5], z1: 0, z2: 5.4 },
    ];
    return {
      id: 'vert-wind-shaft', category: 'vertical', bounds: [0, 0, 12, 16],
      ports: [port('south', 'south', 5, 16, 0, 'foot'), port('north', 'north', 6, 0, 4, 'head')],
      surfaces: [
        { id: 'foot', rect: [0, 6.6, 8.5, 16], z: 0, layer: 'ground', holes: [], walkable: true },
        { id: 'ledge', rect: [8.5, 13.5, 12, 16], z: 0, layer: 'ground', holes: [], walkable: true },
        { id: 'side-stair', rect: [8.5, 6, 11.5, 13.5], z: 4, zEnd: 0, axis: 'y', layer: 'stairs', holes: [], walkable: true },
        { id: 'head', rect: [0, 0, 12, 6], z: 4, layer: 'upper', holes: [], walkable: true },
      ],
      walls,
      links: [
        { id: 'side-stair', kind: 'stair', surface: 'side-stair', from: 'ledge', to: 'head', start: at(10, 13.5, 0, 'ledge'), end: at(10, 6, 4, 'head') },
        { id: 'updraft', kind: 'lift', from: 'foot', to: 'head', start: at(4.5, 11.5, 0, 'foot'), end: { ...landing }, landing },
      ],
      anchors: [{
        id: 'wind-turbine', kind: 'wind-turbine', name: '感风叶轮', ...at(4.5, 11.5, 0, 'foot'), active: false, chargedUntil: null,
        updraft: { ...at(4.5, 11.5, 0, 'foot'), radius: 1.7, height: 4, targetSurfaceId: 'head', landing: { ...landing } },
      }],
      decors: [{ id: 'd1', kind: 'conduit', x: 1.5, y: 11.5, z: 0, height: 5.5 }, { id: 'd2', kind: 'spire', x: 1.8, y: 3, z: 4, height: 2.8 }],
      mistZones: [], terrainHoles: [],
      spawns: [{ kind: 'rusher', x: 6, y: 14, z: 0, surfaceId: 'foot' }, { kind: 'ranger', x: 7.5, y: 3.5, z: 4, surfaceId: 'head' }, { kind: 'barrel', x: 2.5, y: 9, z: 0, surfaceId: 'foot' }],
      spawn: at(5, 14.5, 0, 'foot'),
    };
  })(),

  'vert-sunken-stair': (() => {
    const walls = [
      { id: 'w-side', kind: 'wall', rect: [0, 0, .4, 18], z1: -4, z2: 3.6 },
      { id: 'e-side', kind: 'wall', rect: [11.6, 0, 12, 18], z1: -4, z2: 3.6 },
      { id: 's-l', kind: 'wall', rect: [0, 17.6, 4, 18], z1: 0, z2: 3.6 },
      { id: 's-r', kind: 'wall', rect: [8, 17.6, 12, 18], z1: 0, z2: 3.6 },
      { id: 's-top', kind: 'wall', rect: [4, 17.6, 8, 18], z1: 2.6, z2: 3.6 },
      { id: 'n-l', kind: 'wall', rect: [0, 0, 4, .4], z1: -4, z2: 0 },
      { id: 'n-r', kind: 'wall', rect: [8, 0, 12, .4], z1: -4, z2: 0 },
      { id: 'n-top', kind: 'wall', rect: [4, 0, 8, .4], z1: -1.4, z2: 0 },
    ];
    return {
      id: 'vert-sunken-stair', category: 'vertical', bounds: [0, 0, 12, 18],
      ports: [port('south', 'south', 6, 18, 0, 'entry'), port('north', 'north', 6, 0, -4, 'landing')],
      surfaces: [
        { id: 'entry', rect: [0, 14, 12, 18], z: 0, layer: 'ground', holes: [], walkable: true },
        { id: 'descent', rect: [3.5, 4, 8.5, 14], z: -4, zEnd: 0, axis: 'y', layer: 'stairs', holes: [], walkable: true },
        { id: 'landing', rect: [0, 0, 12, 4], z: -4, layer: 'basement', holes: [], walkable: true },
      ],
      walls,
      links: [{ id: 'descent', kind: 'stair', surface: 'descent', from: 'entry', to: 'landing', start: at(6, 14, 0, 'entry'), end: at(6, 4, -4, 'landing') }],
      anchors: [],
      decors: [{ id: 'd1', kind: 'monolith', x: 2, y: 15.8, z: 0, height: 2.8 }, { id: 'd2', kind: 'crystal', x: 10, y: 2, z: -4, height: 2.2 }],
      mistZones: [{ id: 'm1', label: '沉阶寒雾', rect: [1, 1, 11, 7], z: -4, layer: 'basement', corrosive: false, severity: 0 }],
      terrainHoles: [[0, 0, 12, 14]],
      spawns: [{ kind: 'rusher', x: 2.5, y: 2, z: -4, surfaceId: 'landing' }, { kind: 'crate', x: 9.8, y: 15.8, z: 0, surfaceId: 'entry' }],
      spawn: at(6, 16, 0, 'entry'),
    };
  })(),

  // === D. 二层高台与支路类（4 件，z = 4） ===
  'upper-broken-bridge': room({
    id: 'upper-broken-bridge', category: 'upper', w: 12, d: 20, z: 4, roof: false,
    openings: { south: { start: 4, end: 8, kind: 'door' }, north: { start: 4, end: 8, kind: 'door' }, west: { start: 0, end: 20, kind: 'open' }, east: { start: 0, end: 20, kind: 'open' } },
    ports: [port('south', 'south', 6, 20, 4, 'floor'), port('north', 'north', 6, 0, 4, 'floor')],
    extraWalls: [
      { id: 'rw1', kind: 'rail', rect: [0, 1, .3, 5], z1: 4, z2: 4.65 },
      { id: 're1', kind: 'rail', rect: [11.7, 15, 12, 19], z1: 4, z2: 4.65 },
      { id: 'pil-1', kind: 'pillar', rect: [1.2, 4.5, 2.2, 5.5], z1: 0, z2: 7.4 },
      { id: 'pil-2', kind: 'pillar', rect: [9.8, 14.5, 10.8, 15.5], z1: 0, z2: 7.4 },
    ],
    anchors: [{ id: 'gale-rift', kind: 'gale-rift', name: '狂风裂隙', ...at(6, 10, 4, 'floor'), radius: 6, nextPulseAt: null }],
    decors: [{ id: 'd1', kind: 'spire', x: 1.7, y: 5, z: 4, height: 3 }, { id: 'd2', kind: 'spire', x: 10.3, y: 15, z: 4, height: 3 }],
    spawns: [
      { kind: 'elite', x: 9.2, y: 9.5, z: 4, surfaceId: 'floor', hp: 85, ward: 'fall-or-resonance', name: '断桥护卫' },
      { kind: 'ranger', x: 3, y: 6, z: 4, surfaceId: 'floor' },
      { kind: 'barrel', x: 6, y: 14.5, z: 4, surfaceId: 'floor' },
    ],
  }),
  'upper-prism-gallery': room({
    id: 'upper-prism-gallery', category: 'upper', w: 16, d: 14, z: 4, roof: false,
    openings: { south: { start: 6, end: 10, kind: 'door' }, north: { start: 6, end: 10, kind: 'door' }, east: { start: 5, end: 9, kind: 'door' }, west: { start: 3, end: 11, kind: 'window' } },
    ports: [port('south', 'south', 8, 14, 4, 'floor'), port('north', 'north', 8, 0, 4, 'floor'), port('east', 'east', 16, 7, 4, 'floor')],
    extraWalls: [{ id: 'prism-baffle', kind: 'wall', rect: [1.8, 6.8, 11.4, 7.3], z1: 4, z2: 6.1 }],
    anchors: [{ id: 'refract-prism', kind: 'refract-prism', name: '能量折射棱镜', ...at(13.8, 7, 4, 'floor'), radius: .65, lastRefractAt: null }],
    decors: [{ id: 'd1', kind: 'prism', x: 2.5, y: 2.5, z: 4, height: 2.6 }, { id: 'd2', kind: 'conduit', x: 13.8, y: 2.5, z: 4, height: 3.4 }],
    spawns: [
      { kind: 'elite', x: 6.5, y: 4.2, z: 4, surfaceId: 'floor', hp: 110, ward: 'magic', name: '折射壁垒卫士' },
      { kind: 'ranger', x: 4, y: 10.5, z: 4, surfaceId: 'floor' },
      { kind: 'crate', x: 13.5, y: 11.5, z: 4, surfaceId: 'floor' },
    ],
  }),
  'upper-battlement': room({
    id: 'upper-battlement', category: 'upper', w: 14, d: 14, z: 4, roof: false,
    openings: { south: { start: 5, end: 9, kind: 'door' }, north: { start: 5, end: 9, kind: 'door' }, east: { start: 5, end: 9, kind: 'door' }, west: { start: 2, end: 12, kind: 'rail' } },
    ports: [port('south', 'south', 7, 14, 4, 'floor'), port('north', 'north', 7, 0, 4, 'floor'), port('east', 'east', 14, 7, 4, 'floor')],
    extraWalls: [{ id: 'crenel-1', kind: 'ruin', rect: [4.5, 4.5, 6.5, 5], z1: 4, z2: 5.2 }],
    decors: [{ id: 'd1', kind: 'lantern', x: 2.2, y: 11.8, z: 4, height: 2.4 }, { id: 'd2', kind: 'buttress', x: 11.8, y: 2.2, z: 4, height: 3.2 }],
    spawns: [{ kind: 'ranger', x: 3.5, y: 6.5, z: 4, surfaceId: 'floor' }, { kind: 'rusher', x: 10.5, y: 9, z: 4, surfaceId: 'floor' }, { kind: 'barrel', x: 6, y: 6, z: 4, surfaceId: 'floor' }],
  }),
  'upper-observatory-deck': room({
    id: 'upper-observatory-deck', category: 'upper', w: 16, d: 14, z: 4, roof: false,
    openings: { south: { start: 6, end: 10, kind: 'door' }, north: { start: 6, end: 10, kind: 'door' }, west: { start: 5, end: 9, kind: 'door' }, east: { start: 3, end: 11, kind: 'rail' } },
    ports: [port('south', 'south', 8, 14, 4, 'floor'), port('north', 'north', 8, 0, 4, 'floor'), port('west', 'west', 0, 7, 4, 'floor')],
    anchors: [{ id: 'mana-cluster', kind: 'mana-cluster', name: '高能晶簇', ...at(4.5, 7, 4, 'floor'), radius: 5.5, nextPulseAt: null }],
    decors: [{ id: 'd1', kind: 'core', x: 4.5, y: 7, z: 4, height: 3.4 }, { id: 'd2', kind: 'monolith', x: 12.8, y: 2.4, z: 4, height: 2.8 }],
    spawns: [{ kind: 'ranger', x: 12, y: 6.5, z: 4, surfaceId: 'floor' }, { kind: 'rusher', x: 8, y: 4, z: 4, surfaceId: 'floor' }, { kind: 'crate', x: 12.8, y: 11.5, z: 4, surfaceId: 'floor' }],
  }),

  // === E. 地下暗渠与密室类（4 件，z = -4） ===
  'base-aqueduct-canal': room({
    id: 'base-aqueduct-canal', category: 'basement', w: 14, d: 16, z: -4, roof: false,
    openings: { south: { start: 5, end: 9, kind: 'door' }, north: { start: 5, end: 9, kind: 'door' }, west: { start: 6, end: 10, kind: 'door' }, east: { start: 6, end: 10, kind: 'door' } },
    ports: [port('south', 'south', 7, 16, -4, 'floor'), port('north', 'north', 7, 0, -4, 'floor'), port('west', 'west', 0, 8, -4, 'floor'), port('east', 'east', 14, 8, -4, 'floor')],
    extraWalls: [{ id: 'pier-w', kind: 'pillar', rect: [3.2, 7.2, 4.4, 8.8], z1: -4, z2: 0 }, { id: 'pier-e', kind: 'pillar', rect: [9.6, 7.2, 10.8, 8.8], z1: -4, z2: 0 }],
    decors: [{ id: 'd1', kind: 'crystal', x: 2.5, y: 2.5, z: -4, height: 2.4 }, { id: 'd2', kind: 'monolith', x: 11.5, y: 13.5, z: -4, height: 2.8 }],
    mistZones: [{ id: 'm1', label: '暗渠深瘴', rect: [2, 4, 12, 12], z: -4, layer: 'basement', corrosive: true, severity: 1 }],
    spawns: [{ kind: 'rusher', x: 7, y: 6.5, z: -4, surfaceId: 'floor' }, { kind: 'barrel', x: 5.5, y: 11, z: -4, surfaceId: 'floor' }],
  }),
  'base-brood-chamber': room({
    id: 'base-brood-chamber', category: 'basement', w: 16, d: 14, z: -4, roof: false,
    openings: { south: { start: 6, end: 10, kind: 'door' }, north: { start: 6, end: 10, kind: 'door' }, west: { start: 5, end: 9, kind: 'door' } },
    ports: [port('south', 'south', 8, 14, -4, 'floor'), port('north', 'north', 8, 0, -4, 'floor'), port('west', 'west', 0, 7, -4, 'floor')],
    anchors: [{ id: 'brood-sac', kind: 'brood-sac', name: '母体孢囊', ...at(8, 7, -4, 'floor'), radius: 6, hp: 80, maxHp: 80, nextPulseAt: null }],
    decors: [{ id: 'd1', kind: 'crystal', x: 3, y: 3, z: -4, height: 2.6 }, { id: 'd2', kind: 'crystal', x: 13, y: 11, z: -4, height: 2.6 }],
    mistZones: [{ id: 'm1', label: '孢巢浓雾', rect: [3, 2.5, 13, 11.5], z: -4, layer: 'basement', corrosive: true, severity: 1 }],
    spawns: [{ kind: 'rusher', x: 4.5, y: 9.5, z: -4, surfaceId: 'floor' }, { kind: 'ranger', x: 11.5, y: 4.5, z: -4, surfaceId: 'floor' }, { kind: 'barrel', x: 10.5, y: 9, z: -4, surfaceId: 'floor' }],
  }),
  'base-ancient-sanctum': room({
    id: 'base-ancient-sanctum', category: 'basement', w: 14, d: 14, z: -4, roof: false,
    openings: { south: { start: 5, end: 9, kind: 'door' }, west: { start: 5, end: 9, kind: 'door' }, east: { start: 5, end: 9, kind: 'door' } },
    ports: [port('south', 'south', 7, 14, -4, 'floor'), port('west', 'west', 0, 7, -4, 'floor'), port('east', 'east', 14, 7, -4, 'floor')],
    anchors: [{ id: 'plant-pad', kind: 'plant-pad', name: '古木重力压板', ...at(7, 7, -4, 'floor'), trigger: 'plant-decoy', active: false, radius: 1.7 }],
    decors: [{ id: 'd1', kind: 'ancient-tree', x: 3.2, y: 3.2, z: -4, height: 5.2 }, { id: 'd2', kind: 'pressure-plate', x: 7, y: 7, z: -4, height: .2 }],
    spawns: [{ kind: 'rusher', x: 10.5, y: 4.5, z: -4, surfaceId: 'floor' }, { kind: 'crate', x: 3, y: 11, z: -4, surfaceId: 'floor' }],
  }),
  'base-crypt-pillars': room({
    id: 'base-crypt-pillars', category: 'basement', w: 14, d: 14, z: -4, roof: false,
    openings: { south: { start: 5, end: 9, kind: 'door' }, north: { start: 5, end: 9, kind: 'door' }, east: { start: 5, end: 9, kind: 'door' } },
    ports: [port('south', 'south', 7, 14, -4, 'floor'), port('north', 'north', 7, 0, -4, 'floor'), port('east', 'east', 14, 7, -4, 'floor')],
    extraWalls: [{ id: 'p1', kind: 'pillar', rect: [3.2, 3.2, 4.2, 4.2], z1: -4, z2: 0 }, { id: 'p2', kind: 'pillar', rect: [9.8, 9.8, 10.8, 10.8], z1: -4, z2: 0 }],
    decors: [{ id: 'd1', kind: 'conduit', x: 3.7, y: 3.7, z: -4, height: 4 }, { id: 'd2', kind: 'crystal', x: 10.3, y: 3.5, z: -4, height: 2.3 }],
    spawns: [{ kind: 'elite', x: 7, y: 7, z: -4, surfaceId: 'floor', hp: 100, ward: 'overcharge', name: '地窖护甲守卫' }, { kind: 'crate', x: 11, y: 11, z: -4, surfaceId: 'floor' }],
  }),

  // === F. 遗迹核心决战室类（4 件） ===
  'core-sky-altar': room({
    id: 'core-sky-altar', category: 'core', w: 14, d: 14, z: 4, roof: false,
    openings: { south: { start: 5, end: 9, kind: 'door' }, north: { start: 3, end: 11, kind: 'rail' }, west: { start: 3, end: 11, kind: 'rail' }, east: { start: 3, end: 11, kind: 'rail' } },
    ports: [port('south', 'south', 7, 14, 4, 'floor')],
    anchors: [{ id: 'device-core', kind: 'beacon', name: '断桥风廊核心', ...at(7, 5, 4, 'floor'), active: false }],
    decors: [{ id: 'd1', kind: 'spire', x: 3, y: 3, z: 4, height: 4 }, { id: 'd2', kind: 'spire', x: 11, y: 3, z: 4, height: 4 }, { id: 'd3', kind: 'core', x: 7, y: 5, z: 4, height: 3.6 }],
    spawns: [{ kind: 'elite', x: 7, y: 8, z: 4, surfaceId: 'floor', hp: 120, ward: 'fall-or-resonance', name: '风廊守核哨卫' }, { kind: 'barrel', x: 3.5, y: 9.5, z: 4, surfaceId: 'floor' }],
  }),
  'core-root-shrine': room({
    id: 'core-root-shrine', category: 'core', w: 14, d: 14, z: -4, roof: false,
    openings: { south: { start: 5, end: 9, kind: 'door' } },
    ports: [port('south', 'south', 7, 14, -4, 'floor')],
    anchors: [{ id: 'device-core', kind: 'beacon', name: '沉渠古庭核心', ...at(7, 5, -4, 'floor'), active: false }],
    decors: [{ id: 'd1', kind: 'ancient-tree', x: 3, y: 3.5, z: -4, height: 5.5 }, { id: 'd2', kind: 'ancient-tree', x: 11, y: 3.5, z: -4, height: 5.5 }],
    mistZones: [{ id: 'm1', label: '根脉深雾', rect: [2, 2, 12, 11], z: -4, layer: 'basement', corrosive: false, severity: 0 }],
    spawns: [{ kind: 'elite', x: 7, y: 8.5, z: -4, surfaceId: 'floor', hp: 115, ward: 'magic', name: '古庭守核巡卫' }, { kind: 'crate', x: 11, y: 11, z: -4, surfaceId: 'floor' }],
  }),
  'core-star-nexus': room({
    id: 'core-star-nexus', category: 'core', w: 14, d: 14, z: 4, roof: false,
    openings: { south: { start: 5, end: 9, kind: 'door' }, north: { start: 3, end: 11, kind: 'window' }, west: { start: 4, end: 10, kind: 'rail' }, east: { start: 4, end: 10, kind: 'rail' } },
    ports: [port('south', 'south', 7, 14, 4, 'floor')],
    anchors: [
      { id: 'refract-prism', kind: 'refract-prism', name: '观测辅助棱镜', ...at(11, 8.5, 4, 'floor'), radius: .65, lastRefractAt: null },
      { id: 'device-core', kind: 'beacon', name: '棱镜观测台核心', ...at(7, 5, 4, 'floor'), active: false },
    ],
    decors: [{ id: 'd1', kind: 'prism', x: 3, y: 4, z: 4, height: 3.2 }, { id: 'd2', kind: 'conduit', x: 11, y: 4, z: 4, height: 3.8 }],
    spawns: [{ kind: 'elite', x: 6.5, y: 8, z: 4, surfaceId: 'floor', hp: 120, ward: 'magic', name: '星象重甲哨卫' }, { kind: 'ranger', x: 3.5, y: 9.5, z: 4, surfaceId: 'floor' }],
  }),
  'core-citadel-vault': room({
    id: 'core-citadel-vault', category: 'core', w: 14, d: 14, z: 0,
    openings: { south: { start: 5, end: 9, kind: 'door' }, east: { start: 4, end: 10, kind: 'window' }, west: { start: 4, end: 10, kind: 'window' } },
    ports: [port('south', 'south', 7, 14, 0, 'floor')],
    anchors: [{ id: 'device-core', kind: 'beacon', name: '前哨支庭核心', ...at(7, 5, 0, 'floor'), active: false }],
    decors: [{ id: 'd1', kind: 'brazier', x: 3, y: 3, z: 0, height: 2.5 }, { id: 'd2', kind: 'monolith', x: 11, y: 3, z: 0, height: 3 }],
    spawns: [{ kind: 'elite', x: 7, y: 8.5, z: 0, surfaceId: 'floor', hp: 105, ward: 'overcharge', name: '堡垒重甲卫士' }, { kind: 'crate', x: 3, y: 11, z: 0, surfaceId: 'floor' }],
  }),
};

// 依次铺设平台与实心梯段，转角处的平台同时承接两段楼梯。
function steppedTower(id, w, d, top, route, exit, ornament) {
  const surfaces = [], links = [];
  const landings = route.map(([x, y], i) => {
    const z = round6(top * i / (route.length - 1));
    const point = at(x, y, z, 'landing-' + i);
    surfaces.push({ id: point.surfaceId, rect: [x-2, y-2, x+2, y+2], z, layer: point.layer, holes: [], walkable: true });
    return point;
  });
  for (let i = 1; i < landings.length; i++) {
    const a = landings[i-1], b = landings[i];
    const dx = Math.sign(b.x-a.x), dy = Math.sign(b.y-a.y);
    const start = { ...a, x: a.x+2*dx, y: a.y+2*dy };
    const end = { ...b, x: b.x-2*dx, y: b.y-2*dy };
    const rect = [Math.min(start.x,end.x)-2*Math.abs(dy), Math.min(start.y,end.y)-2*Math.abs(dx),
      Math.max(start.x,end.x)+2*Math.abs(dy), Math.max(start.y,end.y)+2*Math.abs(dx)];
    const flight = 'flight-' + i, forward = dx+dy > 0;
    surfaces.push({ id: flight, rect, axis: dx ? 'x' : 'y', z: forward ? a.z : b.z,
      zEnd: forward ? b.z : a.z, layer: 'stairs', holes: [], walkable: true });
    links.push({ id: flight, kind: 'stair', from: a.surfaceId, to: b.surfaceId, surface: flight, start, end });
  }
  const first = landings[0], last = landings.at(-1);
  const ports = [['south', first], [exit, last]].map(([side, p]) => {
    const [dx, dy] = DIR_NORMAL[side];
    return port(side, side, p.x+2*dx, p.y+2*dy, p.z, p.surfaceId);
  });
  const openings = Object.fromEntries(ports.map(p => {
    const center = ['east','west'].includes(p.side) ? p.y : p.x;
    return [p.side, { start: center-2, end: center+2, kind: 'gap' }];
  }));
  return { id, category: 'vertical', bounds: [0,0,w,d], ports, surfaces, links,
    walls: buildRoomWalls(w,d,Math.min(0,top),Math.max(0,top)+3.8,openings),
    decors: [first,last].map((p,i) => ({ id: 'decor-'+i, kind: ornament, x: p.x+1.4, y: p.y+1.4, z: p.z, height: 2 })),
    terrainHoles: top < 0 ? [[0,0,w,d]] : [], anchors: [], mistZones: [], spawns: [], spawn: first };
}

const biomeHalls = {
  ashwood: ['biome-ash-cloister','biome-ash-watch','biome-ash-crypt'],
  autumn: ['biome-autumn-pavilion','biome-autumn-terrace','biome-autumn-vault'],
  mycelia: ['biome-mycelia-grove','biome-mycelia-canopy','biome-mycelia-burrow'],
  amethyst: ['biome-amethyst-spire','biome-amethyst-observatory','biome-amethyst-rift'],
};

function gallery(id, category, w, d, decor, flank, kinds = []) {
  const z = category === 'upper' ? 4 : category === 'basement' ? -4 : 0;
  const doors = ['south','north',flank], openings = {}, ports = [];
  for (const side of doors) {
    const [dx,dy] = DIR_NORMAL[side], center = dx ? d/2 : w/2;
    openings[side] = { start: center-2, end: center+2, kind: 'door' };
    ports.push(port(side,side,w/2*(1+dx),d/2*(1+dy),z,'floor'));
  }
  return room({ id, category, w, d, z, roof: category !== 'upper', openings, ports,
    extraWalls: [ { id: 'cover', kind: 'ruin', rect: [2,d*.3,4,d*.3+.7], z1: z, z2: z+1.2 } ],
    decors: [{ id: 'west', kind: decor, x: 2, y: 2, z, height: 2.8 },
      { id: 'east', kind: decor, x: w-2, y: d-2, z, height: 2.1 }],
    anchors: kinds.map((kind,i) => ({ id: kind, kind, ...at(i ? w-3 : 3,d*.65,z,'floor'),
      ...(ecologyDefaults[kind] ?? { name: '狂风裂隙', radius: 4.5 }) })),
    spawns: [{ kind: 'ranger', x: w-3, y: 3, z, surfaceId: 'floor' },
      { kind: 'rusher', x: 3, y: d-2, z, surfaceId: 'floor' }] });
}

const towers = [
  ['vert-spiral-stair',18,20,4,[[4,18],[4,5],[16,5],[16,14]],'east','monolith'],
  ['vert-twin-flights',16,20,4,[[3,18],[3,3],[14,3],[14,16]],'east','brazier'],
  ['vert-arch-ramp',12,18,4,[[6,16],[6,2]],'north','buttress'],
  ['vert-cellar-spiral',22,18,-4,[[3,16],[3,3],[13,3],[13,12],[20,12]],'east','lantern'],
  ['vert-mine-chute',12,22,-4,[[8,20],[8,2]],'north','conduit'],
  ['vert-gale-tower',20,22,4,[[4,20],[4,11],[15,11],[15,2]],'north','spire'],
  ['vert-split-level',20,16,4,[[5,14],[5,6],[18,6]],'east','lantern'],
  ['vert-deep-well',18,22,-4,[[5,20],[5,11],[14,11],[14,2]],'north','crystal'],
].map(args => steppedTower(...args));
const galleries = [
  ['entry-watch-porch','entry',12,10,'brazier','east'], ['entry-cloister','entry',10,16,'lantern','west'],
  ['hall-bastion-nave','hall',14,18,'buttress','west'], ['hall-refract-court','hall',16,14,'prism','east'],
  ['upper-sky-walk','upper',10,18,'spire','west'], ['upper-sniper-loft','upper',14,10,'monolith','east'],
  ['base-vault-corridor','basement',10,18,'conduit','east'], ['base-cistern-walk','basement',14,12,'rubble','west'],
].map(args => gallery(...args));
const motifs = [
  ['ashwood','ancient-tree',['gale-rift']], ['autumn','lantern',['autumn-slipstream','leaf-wall']],
  ['mycelia','spore',['bounce-cap','dew-orb']], ['amethyst','crystal',['amethyst-column']],
].flatMap(([biome,decor,kinds], b) => biomeHalls[biome].map((id,i) =>
  gallery(id,['hall','upper','basement'][i],12+2*b,12+2*i,decor,i === 1 ? 'west' : 'east',kinds)));
const legacyPieceIds = new Set(Object.keys(RICH_PIECE_CATALOG));
for (const piece of [...towers,...galleries,...motifs]) RICH_PIECE_CATALOG[piece.id] = piece;

function instantiateSpawn(spawn, prefix, idx, themeName) {
  const base = { x: spawn.x, y: spawn.y, z: spawn.z, surfaceId: spawn.surfaceId, layer: layerOfZ(spawn.z) };
  if (spawn.kind === 'crate') return { id: `${prefix}:crate-${idx}`, kind: 'crate', name: '遗迹补给箱', ...base, hp: 18, maxHp: 18 };
  if (spawn.kind === 'barrel') return { id: `${prefix}:barrel-${idx}`, kind: 'barrel', name: '易燃燃料罐', ...base, hp: 9, maxHp: 9 };
  const elite = spawn.kind === 'elite';
  const hp = spawn.hp ?? (elite ? 110 : spawn.kind === 'ranger' ? 36 : 42);
  return {
    id: `${prefix}:guard-${idx}`, kind: elite ? 'rusher' : spawn.kind, elite,
    name: spawn.name || (elite ? `${themeName}精锐` : spawn.kind === 'ranger' ? '遗迹哨兵' : '遗迹突袭者'),
    ...base, hp, maxHp: hp, ...(spawn.ward ? { ward: spawn.ward } : {}),
    homeX: base.x, homeY: base.y, homeZ: base.z, homeSurfaceId: base.surfaceId,
    cooldown: 2, windup: 0, rush: 0, stunUntil: 0, burnUntil: 0,
  };
}

/** 校验两矩形是否存在实质内部重叠（允许边界相切）。 */
const boxesOverlap = (a, b) => Math.min(a[2], b[2]) - Math.max(a[0], b[0]) > .05 && Math.min(a[3], b[3]) - Math.max(a[1], b[1]) > .05;

/** 计算入口端口外侧延伸 3m、横向宽 4m 的出生净空框。 */
function entryApronBox(ox, oy, port) {
  const wx = round6(ox + port.x), wy = round6(oy + port.y);
  const [nx, ny] = DIR_NORMAL[port.side];
  if (nx) {
    const x1 = round6(nx > 0 ? wx : wx - 3), x2 = round6(nx > 0 ? wx + 3 : wx);
    return [x1, round6(wy - 2), x2, round6(wy + 2)];
  }
  const y1 = round6(ny > 0 ? wy : wy - 3), y2 = round6(ny > 0 ? wy + 3 : wy);
  return [round6(wx - 2), y1, round6(wx + 2), y2];
}

/** 在核心同一平面的实心安全位置放置挑战箱，避开墙体、洞口和交通端点。 */
function addChallengeChest(blueprint) {
  const core = blueprint.anchors.find(a => a.id === 'device-core');
  if (!core) return;
  const surface = blueprint.surfaces.find(s => s.id === core.surfaceId);
  if (!surface || surface.walkable === false || surface.zEnd !== undefined) throw new Error('遗迹核心缺少可通行平面');
  for (let i = 0; i < 16; i++) {
    const x = round6(core.x + Math.cos(i * Math.PI / 8) * 2.2);
    const y = round6(core.y + Math.sin(i * Math.PI / 8) * 2.2);
    const near = (r, margin) => x >= r[0] - margin && x <= r[2] + margin && y >= r[1] - margin && y <= r[3] + margin;
    if (!near(surface.rect, -.8) || (surface.holes ?? []).some(r => near(r, .8))) continue;
    if (blueprint.walls.some(w => core.z + 1.35 > w.z1 && core.z < w.z2 && near(w.rect, .8))) continue;
    if (blueprint.links.some(l => [l.start, l.end].some(p => Math.abs(p.z - core.z) < 1.6 && Math.hypot(p.x - x, p.y - y) < 2))) continue;
    if (blueprint.anchors.some(a => Math.abs(a.z - core.z) < 1.6 && Math.hypot(a.x - x, a.y - y) < 1.3)) continue;
    blueprint.anchors.push({ id: 'challenge-chest', kind: 'crate', name: '噬法挑战宝箱', challengeChest: true,
      chestState: 'sealed', ward: 'magic', ...at(x, y, core.z, core.surfaceId), hp: 36, maxHp: 36 });
    return;
  }
  throw new Error('遗迹核心周边缺少安全宝箱落点');
}

/**
 * 同构 DAG 蓝图编译器：接收节点与连接边的纯 JSON 描述，完成端口对齐、防碰撞检测、
 * 未用端口封墙、刷怪槽实例化以及纯步行可达性检验。供本地随机与 AI 建筑师共用。
 * @param {object} spec `{ id, name, theme, nodes: [{ id, piece, rotation?, attachTo?, fromPort?, toPort? }], lockCoreToPadNode?, encounterKind? }`
 * @param {object} placement `{ x?, y?, rotation? }`
 */
export function compileRuinBlueprint(spec, placement = {}, { legacyOnly = false } = {}) {
  const placedNodes = new Map();
  const occupiedBounds = [];
  const usedPorts = new Set();
  const blueprint = {
    id: spec.id, name: spec.name, theme: spec.theme || spec.id, bounds: [Infinity, Infinity, -Infinity, -Infinity],
    surfaces: [], walls: [], links: [], anchors: [], decors: [], mistZones: [], terrainHoles: [], ports: [],
  };

  for (const node of spec.nodes) {
    const raw = RICH_PIECE_CATALOG[node.piece];
    if (!raw || legacyOnly && !legacyPieceIds.has(node.piece)) throw new Error(`未知构件：${node.piece}`);
    const rotated = rotatePiece4(raw, node.rotation ?? 0);
    let ox = 0, oy = 0;
    let doorLink = null;
    if (node.attachTo) {
      const parent = placedNodes.get(node.attachTo);
      if (!parent) throw new Error(`前置节点不存在：${node.attachTo}`);
      const pPort = parent.piece.ports.find(p => p.id === node.fromPort);
      const cPort = rotated.ports.find(p => p.id === node.toPort);
      if (!pPort || !cPort) throw new Error(`端口不存在：${node.attachTo}.${node.fromPort} -> ${node.id}.${node.toPort}`);
      if (OPPOSITE[pPort.side] !== cPort.side) throw new Error(`端口朝向不互补：${pPort.side} vs ${cPort.side}`);
      if (Math.abs(pPort.z - cPort.z) > 1e-6) throw new Error(`端口高度不匹配：${pPort.z} vs ${cPort.z}`);
      ox = round6(parent.ox + pPort.x - cPort.x);
      oy = round6(parent.oy + pPort.y - cPort.y);
      const wx = round6(parent.ox + pPort.x), wy = round6(parent.oy + pPort.y);
      const [nx, ny] = DIR_NORMAL[pPort.side];
      doorLink = {
        id: `${node.attachTo}-to-${node.id}`, kind: 'door',
        from: `${node.attachTo}:${pPort.surfaceId}`, to: `${node.id}:${cPort.surfaceId}`,
        start: at(round6(wx - nx * .45), round6(wy - ny * .45), pPort.z, `${node.attachTo}:${pPort.surfaceId}`),
        end: at(round6(wx + nx * .45), round6(wy + ny * .45), cPort.z, `${node.id}:${cPort.surfaceId}`),
      };
      usedPorts.add(`${node.attachTo}:${pPort.id}`);
      usedPorts.add(`${node.id}:${cPort.id}`);
    }
    const worldBounds = [round6(rotated.bounds[0] + ox), round6(rotated.bounds[1] + oy), round6(rotated.bounds[2] + ox), round6(rotated.bounds[3] + oy)];
    if (occupiedBounds.some(b => boxesOverlap(b, worldBounds))) {
      throw new Error(`节点 ${node.id} (${node.piece}) 发生空间重叠`);
    }
    occupiedBounds.push(worldBounds);
    placedNodes.set(node.id, { node, piece: rotated, ox, oy, bounds: worldBounds });
    if (doorLink) blueprint.links.push(doorLink);
  }

  // 合并几何与实体，核心信标固定 ID 为 device-core 供任务节点识别
  let entryPort = null;
  for (const [nodeId, { node, piece, ox, oy, bounds }] of placedNodes) {
    const shifted = placeStructure(piece, { id: nodeId, x: ox, y: oy });
    blueprint.bounds[0] = Math.min(blueprint.bounds[0], bounds[0]);
    blueprint.bounds[1] = Math.min(blueprint.bounds[1], bounds[1]);
    blueprint.bounds[2] = Math.max(blueprint.bounds[2], bounds[2]);
    blueprint.bounds[3] = Math.max(blueprint.bounds[3], bounds[3]);
    blueprint.surfaces.push(...shifted.surfaces);
    blueprint.walls.push(...shifted.walls);
    blueprint.links.push(...shifted.links);
    blueprint.decors.push(...shifted.decors);
    blueprint.mistZones.push(...shifted.mistZones);
    blueprint.terrainHoles.push(...shifted.terrainHoles);

    if (!entryPort && piece.category === 'entry') {
      const otherBounds = [...placedNodes.entries()].filter(([id]) => id !== nodeId).map(([, v]) => v.bounds);
      const freeEntry = piece.ports.find(p => !usedPorts.has(`${nodeId}:${p.id}`) && !otherBounds.some(b => boxesOverlap(b, entryApronBox(ox, oy, p))))
        || piece.ports.find(p => !usedPorts.has(`${nodeId}:${p.id}`))
        || piece.ports[0];
      entryPort = { nodeId, port: freeEntry, ox, oy };
      usedPorts.add(`${nodeId}:${freeEntry.id}`);
    }

    // 为未连接到任何邻居的死端口自动封一堵透视矮墙，避免通往虚空或掉出房间外
    for (const p of piece.ports) {
      if (usedPorts.has(`${nodeId}:${p.id}`)) continue;
      const wx = round6(ox + p.x), wy = round6(oy + p.y);
      const horiz = p.side === 'north' || p.side === 'south';
      const rect = horiz
        ? [round6(wx - 2), round6(p.side === 'north' ? wy : wy - .4), round6(wx + 2), round6(p.side === 'north' ? wy + .4 : wy)]
        : [round6(p.side === 'west' ? wx : wx - .4), round6(wy - 2), round6(p.side === 'west' ? wx + .4 : wx), round6(wy + 2)];
      blueprint.walls.push({ id: `${nodeId}:seal-${p.id}`, kind: 'ruin', rect, z1: p.z, z2: round6(p.z + 1.35) });
    }

    for (const a of shifted.anchors) {
      if (a.kind === 'beacon' && a.id.endsWith(':device-core')) {
        a.id = 'device-core';
        a.name = spec.coreName || a.name;
        if (spec.encounterKind) a.encounter = { kind: spec.encounterKind, progress: 0, duration: spec.encounterKind === 'hold' ? 30 : 0, state: 'pending' };
        if (spec.lockCoreToPadNode) a.lockedBy = `${spec.lockCoreToPadNode}:plant-pad`;
      }
      blueprint.anchors.push(a);
    }
    for (const [idx, sp] of (piece.spawns || []).entries()) {
      const instantiated = instantiateSpawn({ ...sp, x: round6(sp.x + ox), y: round6(sp.y + oy), surfaceId: `${nodeId}:${sp.surfaceId}` }, nodeId, idx, spec.name);
      blueprint.anchors.push(instantiated);
    }
  }

  addChallengeChest(blueprint);
  if (!entryPort) throw new Error('遗迹蓝图缺少入口节点');
  const [nx, ny] = DIR_NORMAL[entryPort.port.side];
  const ex = round6(entryPort.ox + entryPort.port.x), ey = round6(entryPort.oy + entryPort.port.y);
  const entrySurface = `${entryPort.nodeId}:${entryPort.port.surfaceId}`;
  blueprint.spawn = at(round6(ex + nx * 2), round6(ey + ny * 2), 0, 'terrain');
  blueprint.links.push({
    id: 'entry-door', kind: 'door', from: entrySurface, to: 'terrain',
    start: at(round6(ex - nx * .45), round6(ey - ny * .45), 0, entrySurface),
    end: at(round6(ex + nx * .45), round6(ey + ny * .45), 0, 'terrain'),
  });

  // 平移至本地原点再按需旋转放置，确保 bounds 紧凑
  const norm = placeStructure(blueprint, { id: 'local', x: round6(-blueprint.bounds[0]), y: round6(-blueprint.bounds[1]) });
  // 去掉 placeStructure 加上的 'local:' 前缀但保留节点前缀与 device-core
  const stripLocal = s => typeof s === 'string' && s.startsWith('local:') ? s.slice(6) : s;
  const normalized = {
    ...norm, id: spec.id, theme: spec.theme || spec.id,
    surfaces: norm.surfaces.map(s => ({ ...s, id: stripLocal(s.id) })),
    walls: norm.walls.map(w => ({ ...w, id: stripLocal(w.id) })),
    links: norm.links.map(l => ({ ...l, id: stripLocal(l.id), from: stripLocal(l.from), to: stripLocal(l.to), surface: stripLocal(l.surface), start: { ...l.start, surfaceId: stripLocal(l.start.surfaceId) }, end: { ...l.end, surfaceId: stripLocal(l.end.surfaceId) }, ...(l.landing ? { landing: { ...l.landing, surfaceId: stripLocal(l.landing.surfaceId) } } : {}) })),
    anchors: norm.anchors.map(a => ({ ...a, id: stripLocal(a.id), surfaceId: stripLocal(a.surfaceId), ...(a.homeSurfaceId ? { homeSurfaceId: stripLocal(a.homeSurfaceId) } : {}), ...(a.targetNodeId ? { targetNodeId: stripLocal(a.targetNodeId) } : {}), ...(a.lockedBy ? { lockedBy: stripLocal(a.lockedBy) } : {}), ...(a.updraft ? { updraft: { ...a.updraft, surfaceId: stripLocal(a.updraft.surfaceId), targetSurfaceId: stripLocal(a.updraft.targetSurfaceId), landing: { ...a.updraft.landing, surfaceId: stripLocal(a.updraft.landing.surfaceId) } } } : {}) })),
    decors: norm.decors.map(d => ({ ...d, id: stripLocal(d.id) })),
    mistZones: norm.mistZones.map(m => ({ ...m, id: stripLocal(m.id) })),
  };
  const { rotation = 0, ...offset } = placement;
  const result = placeStructure(rotatePiece4(normalized, rotation), { id: spec.id, ...offset });
  // 通用放置器会补充空的敌方归位字段；挑战箱只保留实际存在的 JSON 字段。
  for (const anchor of result.anchors) if (anchor.challengeChest) {
    for (const key of Object.keys(anchor)) if (anchor[key] === undefined) delete anchor[key];
  }
  validateStructureReachability(result);
  return result;
}

const pick = (rng, list) => list[Math.floor(rng() * list.length)];
const findMatchingPort = (pieceId, deg, inSide, z) => rotatePiece4(RICH_PIECE_CATALOG[pieceId], deg).ports.find(p => p.side === OPPOSITE[inSide] && Math.abs(p.z - z) < 1e-6);

/** 在允许朝向中带随机回溯地附加下一个房间节点，保证绝不自交重叠。 */
function attachChain(spec, rng, chain, { guardEntryApron = false } = {}) {
  function dfs(index, parentId, outPort) {
    if (index >= chain.length) return true;
    const step = chain[index];
    const candidates = [...step.pieces].sort(() => rng() - .5);
    const rotations = [...(step.rotations || [0, 90, 180, 270])].sort(() => rng() - .5);
    for (const pieceId of candidates) {
      for (const deg of rotations) {
        const rotated = rotatePiece4(RICH_PIECE_CATALOG[pieceId], deg);
        const toPort = outPort ? rotated.ports.find(p => p.side === OPPOSITE[outPort.side] && Math.abs(p.z - outPort.z) < 1e-6) : rotated.ports[0];
        if (!toPort) continue;
        const remainingOut = rotated.ports.filter(p => p.id !== toPort.id);
        if (step.needOutZ !== undefined && !remainingOut.some(p => Math.abs(p.z - step.needOutZ) < 1e-6)) continue;
        const node = { id: step.id, piece: pieceId, rotation: deg, ...(parentId ? { attachTo: parentId, fromPort: outPort.id, toPort: toPort.id } : {}) };
        spec.nodes.push(node);
        try {
          // 如果有支路挂点或需要继续往下接，验证局部已放节点无碰撞
          compilePrefixCheck(spec, { guardEntryApron });
          if (index === chain.length - 1) return true;
          const nextOuts = remainingOut.filter(p => step.needOutZ === undefined || Math.abs(p.z - step.needOutZ) < 1e-6).sort(() => rng() - .5);
          for (const nextPort of nextOuts) {
            if (dfs(index + 1, step.id, nextPort)) return true;
          }
        } catch {}
        spec.nodes.pop();
      }
    }
    return false;
  }
  return dfs(0, null, null);
}

function compilePrefixCheck(spec, { guardEntryApron = false } = {}) {
  const placed = new Map(), occupied = [], used = new Set();
  for (const n of spec.nodes) {
    const rot = rotatePiece4(RICH_PIECE_CATALOG[n.piece], n.rotation ?? 0);
    let ox = 0, oy = 0;
    if (n.attachTo) {
      const par = placed.get(n.attachTo);
      const pp = par.piece.ports.find(p => p.id === n.fromPort), cp = rot.ports.find(p => p.id === n.toPort);
      ox = round6(par.ox + pp.x - cp.x); oy = round6(par.oy + pp.y - cp.y);
      used.add(`${n.attachTo}:${n.fromPort}`);
      used.add(`${n.id}:${n.toPort}`);
    }
    const b = [round6(rot.bounds[0] + ox), round6(rot.bounds[1] + oy), round6(rot.bounds[2] + ox), round6(rot.bounds[3] + oy)];
    if (occupied.some(o => boxesOverlap(o, b))) throw new Error('overlap');
    occupied.push(b); placed.set(n.id, { piece: rot, ox, oy, bounds: b });
  }
  if (guardEntryApron && spec.nodes.length >= 2) {
    const entryNode = spec.nodes[0], entry = placed.get(entryNode.id);
    if (entry?.piece.category === 'entry') {
      const otherBounds = [...placed.entries()].filter(([id]) => id !== entryNode.id).map(([, v]) => v.bounds);
      const hasOpenApron = entry.piece.ports.some(p => !used.has(`${entryNode.id}:${p.id}`)
        && !otherBounds.some(b => boxesOverlap(b, entryApronBox(entry.ox, entry.oy, p))));
      if (!hasOpenApron) throw new Error('entry blocked');
    }
  }
}

/** 尝试在已有主链节点空闲端口挂载一个支路房间（如压板密室或额外观察哨）。 */
function attachBranch(spec, rng, { id, piecePool, needZ, parentIds }, { guardEntryApron = false } = {}) {
  const used = new Set(spec.nodes.flatMap(n => n.attachTo ? [`${n.attachTo}:${n.fromPort}`, `${n.id}:${n.toPort}`] : []));
  const candidates = spec.nodes.filter(n => parentIds.includes(n.id)).sort(() => rng() - .5);
  for (const par of candidates) {
    const rotPar = rotatePiece4(RICH_PIECE_CATALOG[par.piece], par.rotation ?? 0);
    const freePorts = rotPar.ports.filter(p => !used.has(`${par.id}:${p.id}`) && Math.abs(p.z - needZ) < 1e-6).sort(() => rng() - .5);
    for (const pp of freePorts) {
      for (const pieceId of [...piecePool].sort(() => rng() - .5)) {
        for (const deg of [0, 90, 180, 270].sort(() => rng() - .5)) {
          const rot = rotatePiece4(RICH_PIECE_CATALOG[pieceId], deg);
          const cp = rot.ports.find(p => p.side === OPPOSITE[pp.side] && Math.abs(p.z - pp.z) < 1e-6);
          if (!cp) continue;
          const node = { id, piece: pieceId, rotation: deg, attachTo: par.id, fromPort: pp.id, toPort: cp.id };
          spec.nodes.push(node);
          try { compilePrefixCheck(spec, { guardEntryApron }); return true; } catch { spec.nodes.pop(); }
        }
      }
    }
  }
  return false;
}

// 旧版本的随机池与遍历顺序参与存档哈希。
const LEGACY_ENTRY_POOL = Object.freeze(['entry-gatehouse', 'entry-courtyard', 'entry-bastion', 'entry-colonnade']);
const LEGACY_HALL_POOL = Object.freeze(['hall-pillared', 'hall-split', 'hall-atrium', 'hall-crossroads']);

/**
 * 按流派槽位与随机种子拼装确定性的肉鸽立体遗迹（5～6 房间 + 机关闭环 + 守卫）。
 * 不同种子会产生不同的房间组合、折弯走向与旋转朝向。
 */
export function generateProceduralRuin(slotId, seedText, placement = {}, options = {}) {
  if (options.version === 'greywood-layers-4') {
    try { return generateSlot(slotId, seedText, placement, options); }
    catch (error) {
      if (!['ruin-skybridge','ruin-aqueduct','ruin-observatory'].includes(slotId)) throw error;
      // 扩展支路相撞时重走同种子的原槽位保底流程。
    }
  }
  return generateSlot(slotId, seedText, placement);
}

function generateSlot(slotId, seedText, placement, options) {
  const expanded = (old, category) => options ? [...old, ...galleries.filter(p => p.category === category).map(p => p.id),
    ...motifs.filter(p => p.category === category && (!options.biome || biomeHalls[options.biome]?.includes(p.id))).map(p => p.id)] : old;
  const entryPool = expanded(LEGACY_ENTRY_POOL,'entry'), hallPool = expanded(LEGACY_HALL_POOL,'hall');
  const guardEntryApron = options?.version === 'greywood-layers-4';
  const rng = makeRng(`${seedText}:${slotId}`);
  const encounterKind = ['hold', 'prism-seal', 'defector'][hashStr(`${seedText}:${slotId}`) % 3];
  /** 在所有随机与回退拓扑中使用同一确定性遭遇定义。 */
  const compile = spec => {
    const built = compileRuinBlueprint({ ...spec, encounterKind }, placement);
    if (options?.version === 'greywood-layers-4') {
      const biome = options.biome || 'ashwood';
      for (const [i, a] of built.anchors.entries()) {
        if (!a.boss && !a.archetype && a.team !== 'hero' && (a.kind === 'rusher' || a.kind === 'ranger')) {
          const picked = ruinGuardSpecies(biome, a.z ?? 0, ((hashStr(`${seedText}:${slotId}:${i}`) >>> 0) % 1000) / 1000, { restrictBiome: true });
          const info = MONSTER_CATALOG[picked.archetype];
          if (info) Object.assign(a, { archetype: picked.archetype, kind: info.kind, name: info.name, hp: info.hp, maxHp: info.hp, ...(info.kind === 'elite' ? { elite: true } : {}) });
        }
      }
      decorateRoomGuards(built.anchors, { seed: `${seedText}:${slotId}`, key: `${slotId}:${biome}`, roleId: 'balanced-triad', level: 2 });
    }
    return built;
  };

  if (slotId === 'ruin-skybridge') {
    const spec = { id: slotId, name: '断桥风廊', theme: 'skybridge', coreName: '断桥风廊核心', nodes: [] };
    const chain = [
      { id: 'entry', pieces: entryPool, needOutZ: 0 },
      { id: 'hall', pieces: hallPool, needOutZ: 0 },
      { id: 'lift', pieces: ['vert-wind-shaft'], needOutZ: 4 },
      { id: 'bridge', pieces: ['upper-broken-bridge'], needOutZ: 4 },
      { id: 'core', pieces: ['core-sky-altar'] },
    ];
    attachChain(spec, rng, chain, { guardEntryApron });
    if (rng() < .75) attachBranch(spec, rng, { id: 'wing', piecePool: expanded(['upper-battlement', 'upper-observatory-deck'],'upper'), needZ: 4, parentIds: ['lift', 'bridge'] }, { guardEntryApron });
    return compile(spec);
  }

  if (slotId === 'ruin-aqueduct') {
    const spec = { id: slotId, name: '沉渠古庭', theme: 'aqueduct', coreName: '沉渠古庭核心', lockCoreToPadNode: 'sanctum', nodes: [] };
    const midBasement = rng() < .5 ? ['base-brood-chamber', 'base-aqueduct-canal'] : ['base-aqueduct-canal', 'base-brood-chamber'];
    const chain = [
      { id: 'entry', pieces: entryPool, needOutZ: 0 },
      { id: 'hall', pieces: hallPool, needOutZ: 0 },
      { id: 'stair', pieces: options ? ['vert-sunken-stair', ...towerPool(-4)] : ['vert-sunken-stair'], needOutZ: -4 },
      ...midBasement.map((piece,i) => ({ id: i ? 'brood' : 'canal',
        pieces: piece === 'base-aqueduct-canal' ? expanded([piece],'basement') : [piece], needOutZ: -4 })),
      { id: 'core', pieces: ['core-root-shrine'] },
    ];
    attachChain(spec, rng, chain, { guardEntryApron });
    // 确保必有一座古木压板密室挂接在地下支路节点上，否则降级替换或挂在主线
    if (!attachBranch(spec, rng, { id: 'sanctum', piecePool: ['base-ancient-sanctum'], needZ: -4, parentIds: ['canal', 'brood', 'stair'] }, { guardEntryApron })) {
      const fixed = {
        id: slotId, name: '沉渠古庭', theme: 'aqueduct', coreName: '沉渠古庭核心', lockCoreToPadNode: 'sanctum',
        nodes: [
          { id: 'entry', piece: 'entry-gatehouse', rotation: 0 },
          { id: 'hall', piece: 'hall-pillared', rotation: 0, attachTo: 'entry', fromPort: 'north', toPort: 'south' },
          { id: 'stair', piece: 'vert-sunken-stair', rotation: 0, attachTo: 'hall', fromPort: 'north', toPort: 'south' },
          { id: 'brood', piece: 'base-brood-chamber', rotation: 0, attachTo: 'stair', fromPort: 'north', toPort: 'south' },
          { id: 'sanctum', piece: 'base-ancient-sanctum', rotation: 0, attachTo: 'brood', fromPort: 'west', toPort: 'east' },
          { id: 'core', piece: 'core-root-shrine', rotation: 0, attachTo: 'brood', fromPort: 'north', toPort: 'south' },
        ],
      };
      return compile(fixed);
    }
    return compile(spec);
  }

  if (slotId === 'ruin-observatory') {
    const spec = { id: slotId, name: '棱镜观测台', theme: 'observatory', coreName: '棱镜观测台核心', nodes: [] };
    const upperOrder = rng() < .5 ? ['upper-observatory-deck', 'upper-prism-gallery'] : ['upper-prism-gallery', 'upper-observatory-deck'];
    const chain = [
      { id: 'entry', pieces: entryPool, needOutZ: 0 },
      { id: 'hall', pieces: hallPool, needOutZ: 0 },
      { id: 'stair', pieces: rng() < .55 ? ['vert-switchback', 'vert-grand-stair'] : ['vert-grand-stair', 'vert-switchback'], needOutZ: 4 },
      { id: 'deck', pieces: [upperOrder[0]], needOutZ: 4 },
      { id: 'prism', pieces: [upperOrder[1]], needOutZ: 4 },
      { id: 'core', pieces: ['core-star-nexus'] },
    ];
    attachChain(spec, rng, chain, { guardEntryApron });
    return compile(spec);
  }

  throw new Error(`未知肉鸽遗迹槽位：${slotId}`);
}

function towerPool(z) {
  return towers.filter(p => p.ports.some(port => port.z === z)).map(p => p.id);
}

export function generateFarBiomeRuin(slotId, seedText, placement = {}, { biome, version } = {}) {
  if (version !== 'greywood-layers-4' || !slotId.startsWith('ruin-far-') || !Object.hasOwn(biomeHalls,biome))
    throw new Error('远方遗迹需要 V4 群系与独立槽位');
  const rng = makeRng(`${seedText}:${slotId}`);
  const z = rng() < .5 ? 4 : -4;
  const [hall,upper,basement] = biomeHalls[biome];
  const name = { ashwood: '灰林', autumn: '秋林', mycelia: '菌林', amethyst: '紫晶' }[biome] + '遗迹';
  const spec = { id: slotId, name, theme: biome, coreName: name + '核心', nodes: [] };
  const chain = [
    { id: 'entry', pieces: ['entry-cloister','entry-watch-porch'], needOutZ: 0 },
    { id: 'hall', pieces: [hall], needOutZ: 0 },
    { id: 'stair', pieces: towerPool(z), needOutZ: z },
    { id: 'wing', pieces: [z > 0 ? upper : basement], needOutZ: z },
    { id: 'core', pieces: [z > 0 ? 'core-sky-altar' : 'core-root-shrine'] },
  ];
  if (!attachChain(spec,rng,chain,{ guardEntryApron: true })) throw new Error('远方遗迹无法拼接');
  const built = compileRuinBlueprint(spec,placement);
  for (const [i, a] of built.anchors.entries()) {
    if (!a.boss && !a.archetype && a.team !== 'hero' && (a.kind === 'rusher' || a.kind === 'ranger')) {
      const picked = ruinGuardSpecies(biome, a.z ?? 0, ((hashStr(`${seedText}:${slotId}:${i}`) >>> 0) % 1000) / 1000, { restrictBiome: true });
      const info = MONSTER_CATALOG[picked.archetype];
      if (info) Object.assign(a, { archetype: picked.archetype, kind: info.kind, name: info.name, hp: info.hp, maxHp: info.hp, ...(info.kind === 'elite' ? { elite: true } : {}) });
    }
  }
  decorateRoomGuards(built.anchors, { seed: `${seedText}:${slotId}`, key: `${slotId}:${biome}`, roleId: z >= 2 ? 'anti-melee' : z <= -2 ? 'stealth-pack' : 'balanced-triad', level: 3 });
  return built;
}
