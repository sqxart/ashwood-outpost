import { hash, seedNumber } from './generator.mjs';
import { addProp, floor, point, soldier, wall } from './raid-rooms.mjs';
import { placeStructure } from './structures.mjs';
import { MONSTER_CATALOG } from '../public/monster-catalog.mjs';

/** 在模块四边留出环绕通道，避免旋转后阻挡入口或机关路线。 */
function modulePlan(id, name, build) {
  const bounds = [0, 0, 32, 30], holes = [];
  const s = { id, name, bounds, holes, terrainHoles: [], walls: [], links: [],
    surfaces: [{ ...floor('floor', name, bounds, 0), holes }], spawnPad: point(16, 28),
    portalSlots: [point(13.75, 2.2), point(18.25, 2.2)],
    enemySlots: [point(6, 9), point(26, 21), point(26, 9), point(6, 21)],
    propSlots: [[3,4],[6,5],[3,8],[29,4],[26,5],[29,8]].map(([x,y]) => point(x,y)),
    decors: [point(3, 26), point(29, 26)] };
  function deck(key, rect, z) {
    s.surfaces.push(floor(key, name, rect, z));
  }
  function pit(key, rect, z) {
    holes.push(rect);
    s.terrainHoles.push(rect);
    deck(key, rect, z);
  }
  function stairs(from, to, x1, y1, x2, y2, width = 3) {
    const key = 'stair-' + s.links.length, axis = y1 === y2 ? 'x' : 'y';
    const at = (surface, x, y) => point(x, y, s.surfaces.find(f => f.id === surface).z, surface);
    const start = at(from, x1, y1), end = at(to, x2, y2);
    const dx = axis === 'y' ? width / 2 : 0, dy = axis === 'x' ? width / 2 : 0;
    const rect = [Math.min(x1,x2)-dx, Math.min(y1,y2)-dy, Math.max(x1,x2)+dx, Math.max(y1,y2)+dy];
    const [low, high] = start[axis] <= end[axis] ? [start,end] : [end,start];
    s.surfaces.push({ ...floor(key, '石阶', rect, low.z), axis, zEnd: high.z, layer: 'stairs' });
    s.links.push({ id: key, kind: 'stair', surface: key, from, to, start, end });
  }
  build({ deck, pit, stairs, cover: rect => s.walls.push(wall('cover-'+s.walls.length, rect, 1.4)) });
  for (const f of s.surfaces.filter(f => f.z !== 0 && f.zEnd === undefined)) {
    const [a,b,c,d] = f.rect;
    const slot = point((a+c)/2, (b+d)/2, f.z, f.id);
    if (!s.surfaces.some(r => r !== f && r.id !== 'floor' && contains(r.rect, slot)))
      s.enemySlots.unshift(slot);
  }
  return s;
}

const contains = ([a,b,c,d], p) => a <= p.x && p.x <= c && b <= p.y && p.y <= d;
export const ABYSS_COMBAT_MODULES = [
  modulePlan('tiered-court','双层叠庭',({deck,stairs}) => {
    deck('terrace',[9,8,23,13],2); stairs('floor','terrace',16,18,16,13,5);
  }),
  modulePlan('cloister-well','环廊天井',({pit,stairs}) => {
    pit('well',[10,9,22,21],-4);
    stairs('floor','well',12,8,12,15); stairs('floor','well',20,22,20,15);
  }),
  modulePlan('sunken-pit','沉陷斗池',({pit,stairs}) => {
    pit('arena',[9,10,23,20],-3);
    stairs('floor','arena',8,15,13,15,5); stairs('floor','arena',24,15,19,15,5);
  }),
  modulePlan('split-bridge','断桥裂谷',({pit,deck,stairs}) => {
    pit('ravine',[13,9,19,21],-3); stairs('floor','ravine',16,8,16,13);
    deck('west',[8,12,13,18],2); deck('east',[19,12,24,18],2);
    deck('bridge',[13,14,19,16],2);
    stairs('floor','west',10,22,10,18); stairs('floor','east',22,8,22,12);
  }),
  modulePlan('wind-tower','螺旋风塔',({deck,stairs}) => {
    deck('turn',[9,9,14,14],2); deck('tower',[19,9,24,15],4);
    stairs('floor','turn',11,20,11,14); stairs('turn','tower',14,11,19,11);
  }),
  modulePlan('ring-redoubt','回字压制台',({deck,stairs,cover}) => {
    deck('redoubt',[13,12,19,18],2); stairs('floor','redoubt',16,22,16,18);
    for (const rect of [[9,10,12,11],[20,10,23,11],[9,19,10,22],[22,19,23,22]]) cover(rect);
  }),
  modulePlan('twin-perches','对称双高台',({deck,stairs}) => {
    for (const x of [10,22]) {
      deck('perch-'+x,[x-2,8,x+2,13],4); stairs('floor','perch-'+x,x,21,x,13);
    }
  }),
  modulePlan('staggered-bastion','交错矮墙阵',({cover}) => {
    for (const r of [[8,9,16,10],[16,13,24,14],[9,17,16,18],[17,21,23,22]]) cover(r);
  }),
  modulePlan('stepped-prism','阶梯棱镜坛',({deck,stairs,cover}) => {
    deck('plinth',[10,11,22,18],2); deck('altar',[15,11,21,14],4);
    stairs('floor','plinth',12,22,12,18); stairs('plinth','altar',18,18,18,14);
    cover([9,8,13,9]); cover([17,8,23,9]);
  }),
  modulePlan('cross-channel','十字渠道庭',({pit,stairs}) => {
    for (const x of [11,21]) for (const y of [11,19]) {
      const id = 'channel-'+x+'-'+y;
      pit(id,[x-2,y-2,x+2,y+2],-2);
      const dir = x < 16 ? -1 : 1;
      stairs('floor',id,x+3*dir,y,x,y,2);
    }
  }),
  modulePlan('overwatch-bridge','悬桥狙击廊',({deck,stairs}) => {
    deck('gallery',[8,8,24,12],4);
    for (const x of [10,22]) stairs('floor','gallery',x,20,x,12);
  }),
  modulePlan('wing-galleries','双翼侧廊',({deck,stairs}) => {
    for (const x of [10,22]) {
      deck('wing-'+x,[x-2,9,x+2,17],2); stairs('floor','wing-'+x,x,21,x,17);
    }
  }),
  modulePlan('crescent-rampart', '弧月壁垒', ({ deck, stairs }) => {
    deck('west', [8.5,9,12.5,20.5], 2);
    deck('east', [19.5,9,23.5,20.5], 2);
    stairs('floor', 'west', 16,15,12.5,15,2.5);
    stairs('floor', 'east', 16,15,19.5,15,2.5);
  }),
  modulePlan('vaulted-cloister', '拱顶回廊', ({ pit, stairs, cover }) => {
    pit('court', [12,10,20,20], -2);
    stairs('floor', 'court', 16,8,16,13,2.5);
    stairs('floor', 'court', 16,22,16,17,2.5);
    for (const x of [9,22]) for (const y of [9,14,20]) cover([x,y,x+1,y+1]);
  }),
  modulePlan('sunken-crossway', '沉陷交道', ({ pit, stairs }) => {
    pit('crossway', [9,13,23,17], -2);
    pit('north-arm', [14,8,18,13], -2);
    pit('south-arm', [14,17,18,22], -2);
    stairs('floor', 'crossway', 8,15,12,15,2.5);
    stairs('floor', 'crossway', 24,15,20,15,2.5);
  }),
  modulePlan('tri-tier-citadel', '三阶堡垒', ({ deck, stairs }) => {
    deck('mid', [12,10,17,19], 2);
    deck('keep', [21,10,24,19], 4);
    stairs('floor', 'mid', 8,15,12,15,3);
    stairs('mid', 'keep', 17,15,21,15,3);
  }),
  modulePlan('mirror-wells', '双井映廊', ({ pit, stairs, cover }) => {
    pit('north-well', [9,8.5,15,13.5], -2);
    pit('south-well', [17,16.5,23,21.5], -2);
    stairs('floor', 'north-well', 8,11,11,11,2.5);
    stairs('floor', 'south-well', 24,19,21,19,2.5);
    cover([14,14.5,18,15.5]);
  }),
  modulePlan('bastion-gate', '瓮城闸道', ({ deck, stairs, cover }) => {
    deck('rampart', [9,8,23,12], 2);
    stairs('floor', 'rampart', 10.5,17,10.5,12,3);
    stairs('floor', 'rampart', 21.5,17,21.5,12,3);
    cover([13,17,14.5,19]);
    cover([17.5,17,19,19]);
  }),
];

export const ABYSS_THEMES = {
  T1: ['brazier','buttress'], T2: ['crystal','conduit'], T3: ['monolith','spire'],
  T4: ['ancient-tree','lantern'], T5: ['spire','crystal'], outpost: ['lantern','buttress'],
};
export const ABYSS_MECHANISM_SETS = {
  kegs: ['barrel','barrel','crate'], prism: ['refract-prism'], wind: ['wind-turbine','gale-rift'],
  cluster: ['mana-cluster'], brood: ['brood-sac'],
  'twin-prism': ['refract-prism','refract-prism'],
  'blast-chain': ['barrel','barrel','barrel'],
  'rift-cluster': ['gale-rift','mana-cluster'],
  'brood-kegs': ['brood-sac','barrel','crate'],
};
export const ABYSS_SPECIES_SQUADS = {
  sentries: ['rusher','ranger'], vanguard: ['shieldbearer','ranger'], spores: ['spore-bomber','moss-burrower'],
  casters: ['spell-weaver','prism-eye'], grove: ['root-warden','mycelia-broodmother'],
  pursuit: ['shadow-hound','echo-mimic'], veterans: ['elite','rusher'],
  'shadow-pack': ['shadow-hound','echo-mimic','elite'],
  'iron-phalanx': ['shieldbearer','shieldbearer','root-warden'],
  'arcane-volley': ['spell-weaver','prism-eye','root-warden'],
  'twin-elites': ['root-warden','mycelia-broodmother','ranger'],
};
export const ABYSS_ELITE_FORMATIONS = [
  { id: 'frost-thunder', name: '霜雷封锁阵', affixes: ['frost-nova','storm-chain'] },
  { id: 'gale-ember', name: '狂岚炽焰阵', affixes: ['gale-vortex','fire-wake'] },
  { id: 'void-umbral', name: '星影游击阵', affixes: ['void-blink','umbral-echo'] },
  { id: 'prism-meteor', name: '棱镜陨火阵', affixes: ['prism-mirror','meteor-ember'] },
  { id: 'briar-orb', name: '棘蔓悬雷阵', affixes: ['briar-snare','thunder-orb'] },
  { id: 'lance-haste', name: '极寒疾袭阵', affixes: ['glacial-lance','tailwind-haste'] },
];

// 掩体坐标相对于旋转后的房间中心，保留外圈通路。
export const ABYSS_COVER_VARIANTS = {
  none: [],
  'flank-pillars': [[-7,-3,-5.5,-1.5],[5.5,1.5,7,3]],
  'center-baffles': [[-5,-4,-1.5,-3],[1.5,3,5,4]],
  'diagonal-bulwarks': [[-7,4,-4,5],[4,-5,7,-4]],
  'corner-barricades': [[-7,-7,-4.5,-6],[4.5,-7,7,-6],[-7,6,-4.5,7],[4.5,6,7,7]],
  'gate-screens': [[2,-6,5,-5],[-5,5,-2,6]],
};

const rotations = [0,90,180,270];
const mechanismSets = Object.keys(ABYSS_MECHANISM_SETS);
const speciesSquads = Object.keys(ABYSS_SPECIES_SQUADS);
const hasDeck = mod => mod.surfaces.some(s => s.z > 0 && s.zEnd === undefined);

/** 将深渊模块顺时针旋转指定直角角度，并同步修正斜坡朝向与高度端点。 */
export function rotateAbyssModule(mod, deg) {
  if (!rotations.includes(deg)) throw new RangeError('无效的模块转角');
  const s = structuredClone(mod), [, , W, D] = mod.bounds;
  const xy = (x,y) => deg === 90 ? [D-y,x] : deg === 180 ? [W-x,D-y] : deg === 270 ? [y,W-x] : [x,y];
  function turn(p) {
    const [x,y] = xy(p.x,p.y);
    return { ...p,x,y };
  }
  function rect([a,b,c,d]) {
    const corners = [xy(a,b),xy(a,d),xy(c,b),xy(c,d)];
    const xs = corners.map(p => p[0]), ys = corners.map(p => p[1]);
    return [Math.min(...xs),Math.min(...ys),Math.max(...xs),Math.max(...ys)];
  }
  s.bounds = rect(s.bounds);
  for (const key of ['enemySlots','propSlots','decors']) s[key] = s[key].map(turn);
  // 房间旋转时，入口和出口继续沿世界南北轴排列。
  const [, , width, depth] = s.bounds;
  s.spawnPad.x += (width-W)/2;
  s.spawnPad.y += depth-D;
  for (const p of s.portalSlots) p.x += (width-W)/2;
  s.holes = s.holes.map(rect);
  s.terrainHoles = s.terrainHoles.map(rect);
  for (const l of s.links) {
    l.start = turn(l.start); l.end = turn(l.end);
    if (l.landing) l.landing = turn(l.landing);
  }
  for (const w of s.walls) w.rect = rect(w.rect);
  for (const f of s.surfaces) {
    f.rect = rect(f.rect); f.holes = f.holes.map(rect);
    if (f.zEnd === undefined) continue;
    if (deg % 180) f.axis = f.axis === 'x' ? 'y' : 'x';
    const { start,end } = s.links.find(l => l.surface === f.id);
    [f.z,f.zEnd] = start[f.axis] <= end[f.axis] ? [start.z,end.z] : [end.z,start.z];
  }
  return s;
}

function shuffle(items, seed, salt) {
  const result = [...items];
  for (let i = result.length-1; i > 0; i--) {
    const j = Math.floor(hash(seed,i,0,salt)*(i+1));
    [result[i],result[j]] = [result[j],result[i]];
  }
  return result;
}

/** 按种子与层数从骨架、主题、机关和物种四个维度生成确定性深渊房间拼装参数。 */
export function abyssAssembly(seed, floorNumber, templateId) {
  const seedSalt = seedNumber(JSON.stringify([seed,floorNumber,templateId]));
  const [theme] = shuffle(Object.keys(ABYSS_THEMES),seedSalt,2);
  const count = shuffle([1,2],seedSalt,4)[0];
  if (floorNumber >= 49) {
    const deckSeed = seedNumber(seed), offset = floorNumber - 49;
    // 每圈平移起点，避免固定间隔的整备层与首领层长期跳过同几张牌。
    const draw = (items, salt, stride, cycleShift = 1) => {
      const deck = shuffle(items, deckSeed, salt);
      const cycle = Math.floor(offset / deck.length);
      const start = (offset * stride + cycle * cycleShift) % deck.length;
      return [...deck.slice(start), ...deck.slice(0, start)];
    };
    const [mod] = draw(ABYSS_COMBAT_MODULES, 1, 5);
    return {
      moduleId: mod.id, rotation: draw(rotations, 6, 3, 2)[0], theme, seedSalt,
      mechanismIds: draw(mechanismSets, 3, 2).filter(id => id !== 'wind' || hasDeck(mod)).slice(0, count),
      squadId: draw(speciesSquads, 5, 3)[0],
      coverVariant: draw(Object.keys(ABYSS_COVER_VARIANTS).filter(id => id !== 'none'), 7, 2)[0],
      formationId: draw(ABYSS_ELITE_FORMATIONS, 8, 5, 4)[0].id,
    };
  }

  // 保持 49 层前的牌池与顺序，避免同种子旧局抽到不同房型或阵容。
  const [mod] = shuffle(ABYSS_COMBAT_MODULES.slice(0,12),seedSalt,1);
  const sets = shuffle(mechanismSets.slice(0,5).filter(id => id !== 'wind' || hasDeck(mod)),seedSalt,3);
  const mechanismIds = mod.id === 'wind-tower' ? ['wind',...sets.filter(id => id !== 'wind')].slice(0,count) : sets.slice(0,count);
  const squads = speciesSquads.slice(0,floorNumber === 1 ? 3 : 7);
  const [squadId] = shuffle(squads,seedNumber(JSON.stringify([seedSalt,theme])),5);
  return { moduleId: mod.id, rotation: shuffle(rotations,seedSalt,6)[0], theme, mechanismIds, squadId, seedSalt,
    coverVariant: 'none', formationId: null };
}

const devices = {
  barrel: ['易燃罐',{hp:9,maxHp:9}], crate: ['补给箱',{hp:18,maxHp:18}],
  'refract-prism': ['折射棱镜',{radius:.8}], 'wind-turbine': ['感风叶轮',{active:false}],
  'gale-rift': ['狂风裂隙',{radius:4}], 'mana-cluster': ['高能晶簇',{radius:4.5}],
  'brood-sac': ['母体孢囊',{radius:4,hp:48,maxHp:48,nextPulseAt:null}],
};
const basic = { rusher: ['突袭兽',32], ranger: ['哨兵',36], elite: ['深渊精卫',72] };

const overlaps = (a, b) => a[0] < b[2] && a[2] > b[0] && a[1] < b[3] && a[3] > b[1];
const distanceToRect = (p, [x1,y1,x2,y2]) =>
  Math.hypot(Math.max(x1-p.x, 0, p.x-x2), Math.max(y1-p.y, 0, p.y-y2));

function addCoverVariant(room, variant) {
  const [, , width, depth] = room.bounds;
  const floor = room.surfaces.find(f => f.id === 'floor');
  const occupied = [
    ...floor.holes,
    ...room.surfaces.filter(f => f !== floor).map(f => f.rect),
    ...room.walls.map(w => w.rect),
  ];
  const slots = [
    ...room.anchors, ...room.decors, ...room.enemySlots, ...room.propSlots, ...room.portalSlots,
    ...room.links.flatMap(l => [l.start,l.end]),
  ];
  for (const [i, [x1,y1,x2,y2]] of (ABYSS_COVER_VARIANTS[variant] ?? []).entries()) {
    const rect = [x1+width/2, y1+depth/2, x2+width/2, y2+depth/2];
    // 四向净空区都在外圈，保留整圈也能让玩家绕开掩体。
    if (rect[0] <= 7.5 || rect[1] <= 7.5 || rect[2] >= width-7.5 || rect[3] >= depth-7.5) continue;
    if (occupied.some(other => overlaps(rect, other)) || slots.some(p => distanceToRect(p, rect) < 1.4)) continue;
    room.walls.push(wall('variant-cover-'+i, rect, 1.4));
    occupied.push(rect);
  }
}

/** 根据房间拼装描述构建合规结构，并保证南侧出生区净空与北侧传送门可达。 */
export function composeAbyssRoom(room, index = 0) {
  const {moduleId,rotation,theme:requestedTheme,mechanismIds,squadId,seedSalt,coverVariant,formationId} = room.assembly;
  const theme = Object.hasOwn(ABYSS_THEMES, requestedTheme) ? requestedTheme : 'outpost';
  const mod = rotateAbyssModule(ABYSS_COMBAT_MODULES.find(m => m.id === moduleId),rotation);
  const [, , W,D] = mod.bounds;
  const s = { ...mod, spawn: mod.spawnPad, theme, anchors: [], mistZones: [], decors: mod.decors.map((p,i) =>
    ({ ...p,id:'decor-'+i,kind:ABYSS_THEMES[theme][i],height:2.5 })) };
  if (theme === 'T4' || theme === 'T5') s.mistZones.push({ id:'mist',rect:[8,8,W-8,D-8],z:0,label:'薄雾' });
  const roster = [...ABYSS_SPECIES_SQUADS[squadId]];
  if (room.floor >= 7 && !roster.some(id => id === 'elite' || MONSTER_CATALOG[id]?.kind === 'elite')) roster.push('elite');
  const slots = shuffle(mod.enemySlots,seedSalt,7);
  const formation = ABYSS_ELITE_FORMATIONS.find(f => f.id === formationId);
  const hasElite = roster.some(id => (MONSTER_CATALOG[id]?.kind ?? id) === 'elite');
  for (const [i,id] of roster.entries()) {
    const role = MONSTER_CATALOG[id], kind = role?.kind ?? id;
    const [name,hp] = role ? [role.name,role.hp] : basic[id];
    const elite = kind === 'elite';
    const inFormation = formation && (elite || !hasElite && i === 0);
    s.anchors.push(soldier('guard-'+i,kind,name,slots[i],hp,{
      elite, ...(role ? {archetype:id} : {}), ...(inFormation ? {spellAffixes:[...formation.affixes]} : {}),
    }));
  }
  const pads = shuffle(mod.propSlots,seedSalt,8);
  const activeSets = hasDeck(mod) ? mechanismIds : mechanismIds.filter(id => id !== 'wind');
  for (const set of activeSets) for (const kind of ABYSS_MECHANISM_SETS[set]) {
    const at = pads.pop(), [name,fields] = devices[kind], id = kind+'-'+pads.length;
    const extra = { ...fields };
    if (kind === 'wind-turbine') {
      const deck = mod.surfaces.filter(f => f.z > 0 && f.zEnd === undefined)
        .reduce((a,b) => a.z >= b.z ? a : b);
      const [x1,y1,x2,y2] = deck.rect, landing = point((x1+x2)/2,(y1+y2)/2,deck.z,deck.id);
      extra.updraft = { ...at,radius:1.8,landing };
      s.links.push({id:'lift',kind:'lift',from:at.surfaceId,to:deck.id,start:at,end:landing,landing});
    }
    addProp(s,id,kind,name,at,extra);
  }
  for (const [i,option] of (room.rewardPreview ?? room.nextOptions).entries())
    addProp(s,'portal-'+i,'beacon',option.label,mod.portalSlots[i] ?? point(W/2+(i-.5)*4.5,2.2),
      {active:false,portal:true,portalOption:option});
  if (coverVariant && coverVariant !== 'none') addCoverVariant(s, coverVariant);
  return placeStructure(s,{id:room.layoutId ?? 'abyss-room-'+index});
}
