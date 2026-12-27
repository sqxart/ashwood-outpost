import { outpostBlueprint, fieldCampBlueprint, placeStructure, validateStructure, watchtowerBlueprint, settlementBlueprint } from './structures.mjs';
import { validateStructureReachability, validateTrialReachability } from './pieces.mjs';
import { compileRuinBlueprint, generateProceduralRuin, generateFarBiomeRuin } from './ruin-dag.mjs';
import { ecologyDefaults } from './entity-kinds.mjs';
import { MONSTER_CATALOG, SPECIES_CATALOG } from '../public/monster-catalog.mjs';
import { applyMemberToEntity, composeEncounter, decorateRoomGuards } from './encounter-director.mjs';
// 浏览器只采样地形；试炼庭院由服务端生成并随快照发送。
const trialCourtyards = typeof process !== 'undefined' && process.versions?.node
  ? await import('./trial-courtyards.mjs') : null;
// Immutable generation contract. Persist the version with each world.
export const GENERATOR_VERSION = 'greywood-layers-1';
export const GENERATOR_VERSION_V2 = 'greywood-layers-2';
export const GENERATOR_VERSION_V3 = 'greywood-layers-3';
export const GENERATOR_VERSION_V4 = 'greywood-layers-4';
// V3 与 V4 共用持久世界规则，地表群系各自按版本采样。
export const isV3Plus = version => version === GENERATOR_VERSION_V3 || version === GENERATOR_VERSION_V4;
export const WORLD_TRAITS = Object.freeze([
  {id:'dense-ruins',label:'遗迹林立',desc:'大幅提升野外瞭望塔、微聚落与大型奇遇密度'},
  {id:'high-wind',label:'狂岚盛行',desc:'高频生成狂风裂隙与风道聚落，适合风系与高台机动'},
  {id:'rich-spores',label:'孢渊蔓延',desc:'瘴雾浓重、腐化方尖碑与晶化矿脉倍增，危机与回报并存'},
  {id:'starlit',label:'星辉灵脉',desc:'高能晶簇、源系祭坛与瞭望烽火塔密度提升'},
].map(Object.freeze));
export function normalizeWorldModifiers(value){
  if(!Array.isArray(value?.traits))return null;
  const traits=WORLD_TRAITS.map(t=>t.id).filter(id=>value.traits.includes(id));
  return traits.length?{traits}:null;
}
export const CHUNK_SIZE = 32;
export const LOAD_RADIUS = 1;
export const TILE_SIZE = 2;
export const chunkKey = (cx, cy) => `${cx},${cy}`;
export const chunkAt = (x, y) => ({ cx: Math.floor(x / CHUNK_SIZE), cy: Math.floor(y / CHUNK_SIZE) });
// The generator is the sole source of structure geometry for both simulation and rendering.
const round6 = n => Math.round(n * 1e6) / 1e6;
function shiftStructure(s, dx, dy) {
  const pt = p => ({ ...p, x: round6(p.x + dx), y: round6(p.y + dy) });
  const area = r => [round6(r[0] + dx), round6(r[1] + dy), round6(r[2] + dx), round6(r[3] + dy)];
  return {
    ...s, bounds: area(s.bounds),
    surfaces: s.surfaces.map(f => ({ ...f, rect: area(f.rect), holes: (f.holes || []).map(area) })),
    walls: s.walls.map(w => ({ ...w, rect: area(w.rect) })),
    links: s.links.map(l => ({ ...l, start: pt(l.start), end: pt(l.end), ...(l.landing ? { landing: pt(l.landing) } : {}) })),
    anchors: s.anchors.map(a => ({ ...pt(a), ...(a.homeX !== undefined ? { homeX: round6(a.homeX + dx), homeY: round6(a.homeY + dy) } : {}), ...(a.updraft ? { updraft: { ...pt(a.updraft), landing: pt(a.updraft.landing) } } : {}) })),
    decors: (s.decors || []).map(pt),
    mistZones: (s.mistZones || []).map(m => ({ ...m, rect: area(m.rect) })),
    terrainHoles: (s.terrainHoles || []).map(area),
    spawn: pt(s.spawn),
  };
}
const chunkSpan = b => [Math.floor(b[0] / CHUNK_SIZE), Math.floor(b[1] / CHUNK_SIZE), Math.floor(b[2] / CHUNK_SIZE), Math.floor(b[3] / CHUNK_SIZE)];
const chunksOverlap = (a, b) => {
  const ca = chunkSpan(a), cb = chunkSpan(b);
  return !(ca[2] < cb[0] || ca[0] > cb[2] || ca[3] < cb[1] || ca[1] > cb[3]);
};
const tooClose = (a, b, gap = 10) => !(a[2] + gap <= b[0] || a[0] >= b[2] + gap || a[3] + gap <= b[1] || a[1] >= b[3] + gap);
const conflicts = (box, placed, isRuin) => placed.some((b, idx) => tooClose(box, b, 10) || isRuin && idx > 0 && chunksOverlap(box, b));

/** 缓存只保存静态结构，模式隔离不得改变旧缓存键及其派生种子。 */
const structureCache = new Map();
const raidStructureCache = new Map();
/** 返回一次性行动缓存的当前占用，供长跑核验。 */
export function raidStructureCacheSize(){return raidStructureCache.size;}
const RUIN_SLOTS = ['ruin-skybridge', 'ruin-aqueduct', 'ruin-observatory'];

/** 递归冻结缓存几何，防止实体状态回写蓝图母版。 */
function freezeStructureTree(value) {
  if (value && typeof value === 'object') {
    for (const child of Object.values(value)) freezeStructureTree(child);
    Object.freeze(value);
  }
  return value;
}
function watchtowersFor(seed,traits){
  const slots=[['north',-1],['south',1]];
  if(traits?.includes('dense-ruins'))slots.push(['west',-1]);
  if(traits?.includes('starlit'))slots.push(['east',1]);
  return slots.map(([id,dy],i)=>{
    // 先保留斜向山脊上的塔址，后台遗迹蓝图更换后仍使用同一座塔。
    const side=hash(seed,0,dy,851)<.5?-1:1,dx=i<2?side:-side;
    const angle=.67+.22*hash(seed,i,dy,852),radius=112+35*hash(seed,i,dy,853);
    return watchtowerBlueprint('watchtower-'+id,Math.round(16+dx*radius*Math.cos(angle))-7,Math.round(29+dy*radius*Math.sin(angle))-7);
  });
}

/**
 * 按版本与世界模式生成结构；未指定模式时保留原缓存键和结构布局。
 * @param {string} seedText 世界种子。
 * @param {object} [options] 生成版本、模式与蓝图配置。
 * @returns {Array<object>} 世界结构列表，V2 结果递归冻结。
 */
export function structuresFor(seedText, options = {}) {
  const version = options.version ?? GENERATOR_VERSION;
  const worldKind = options.worldKind;
  if (worldKind !== undefined && !['persistent', 'trial', 'raid', 'abyss'].includes(worldKind)) throw new Error(`不支持的世界模式：${worldKind}`);
  if (version === GENERATOR_VERSION) return [placeStructure(outpostBlueprint({variant:/^trial-(T[1-5])$/.exec(String(seedText))?.[1]||'outpost'}))];
  if (![GENERATOR_VERSION_V2, GENERATOR_VERSION_V3, GENERATOR_VERSION_V4].includes(version)) throw new Error(`不支持的世界生成版本：${version}`);
  const blueprintRev = options.blueprintRev ?? 1, blueprint = options.blueprint ?? null;
  const specSig = blueprint?.ruinSpecs ? JSON.stringify(blueprint.ruinSpecs) : '';
  const keyParts = [String(seedText), version, blueprintRev, specSig];
  const persistentV3 = isV3Plus(version) && !['trial', 'raid', 'abyss'].includes(worldKind);
  const extendedPieces = persistentV3 && version === GENERATOR_VERSION_V4;
  const traits=persistentV3?normalizeWorldModifiers(options.worldModifiers)?.traits:null;
  // 持久世界复用旧键；试炼与行动追加模式，避免同种子缓存串扰。
  if (['trial', 'raid', 'abyss'].includes(worldKind)) keyParts.push(worldKind);
  const layoutSeed=JSON.stringify(keyParts);
  const key=traits?JSON.stringify([...keyParts,traits]):layoutSeed;
  const cache=worldKind==='raid'||worldKind==='abyss'||(worldKind==null&&/^(raid|abyss)-/.test(String(seedText)))?raidStructureCache:structureCache;
  if (cache.has(key)) {
    const hit=cache.get(key);
    cache.delete(key);cache.set(key,hit);
    return hit;
  }
  if (worldKind === 'trial') {
    const variant = /^trial-(T[1-5])$/.exec(String(seedText))?.[1];
    const courtyard = version === GENERATOR_VERSION_V4 && variant;
    const placed = placeStructure(courtyard ? trialCourtyards.trialCourtyardBlueprint(variant) : outpostBlueprint({ variant: variant || 'outpost' }), { id: 'outpost' });
    if (courtyard) validateTrialReachability(placed, trialCourtyards.trialValidationCapabilities(variant));
    else validateStructureReachability(placed);
    const structures = [placed];
    freezeStructureTree(structures);
    cache.set(key, structures);
    if(cache.size>16)cache.delete(cache.keys().next().value);
    return structures;
  }
  const seed = seedNumber(layoutSeed), structures = [worldKind === 'raid' || worldKind === 'abyss'
    ? placeStructure(fieldCampBlueprint(), { id: 'field-camp' })
    : placeStructure(outpostBlueprint())];
  if (persistentV3) {
    const home = structures[0];
    home.anchors = home.anchors.filter(e => !['rusher','ranger','elite','defector','spore-nest'].includes(e.kind));
    home.mistZones = home.mistZones.filter(m => m.rect[0] > home.bounds[2]);
  }
  const cardinals = [[0, -1], [1, 0], [-1, 0], [0, 1]];
  const corners = [[1, -1], [-1, -1], [1, 1], [-1, 1]];
  const dirs = [
    ...cardinals.map(([dx, dy], idx) => ({ dx, dy, order: hash(seed, dx + 2, dy + 2, 2001 + idx) })).sort((a, b) => a.order - b.order),
    ...corners.map(([dx, dy], idx) => ({ dx, dy, order: hash(seed, dx + 2, dy + 2, 2011 + idx) })).sort((a, b) => a.order - b.order),
  ];
  const towers=persistentV3?watchtowersFor(seedNumber(seedText),traits):[];
  const placedBoxes = [structures[0].bounds,...towers.map(t=>t.bounds)];
  for (const [i, slotId] of RUIN_SLOTS.entries()) {
    let base = null;
    const customSpec = Array.isArray(blueprint?.ruinSpecs) ? blueprint.ruinSpecs.find(r => r?.id === slotId) : blueprint?.ruinSpecs?.[slotId];
    if (customSpec) { try { base = compileRuinBlueprint(customSpec,{}, { legacyOnly: !extendedPieces }); } catch { base = null; } }
    base ??= generateProceduralRuin(slotId, `${seedText}:rev${blueprintRev}`, {}, { version: extendedPieces ? version : null });
    const w = base.bounds[2] - base.bounds[0], h = base.bounds[3] - base.bounds[1];
    let chosen = null;
    for (let dIdx = 0; dIdx < dirs.length && !chosen; dIdx++) {
      const { dx, dy } = dirs[(i + dIdx) % dirs.length];
      for (let push = 0; push < 4 && !chosen; push++) {
        // 贴在出生九宫格([-32..64))外缘 30~39m 分布，既不污染出生 9 格实休数又让探索一冲即达
        const extra = push * CHUNK_SIZE;
        let ox, oy;
        if (dx === 0 && dy < 0) {
          ox = round6(Math.max(-31, Math.min(62 - w, 20 - w / 2)) - base.bounds[0]);
          oy = round6(-34 - h - extra - base.bounds[1]);
        } else if (dx === 0 && dy > 0) {
          ox = round6(Math.max(-31, Math.min(62 - w, 20 - w / 2)) - base.bounds[0]);
          oy = round6(65 + extra - base.bounds[1]);
        } else if (dx > 0 && dy === 0) {
          ox = round6(65 + extra - base.bounds[0]);
          oy = round6(Math.max(-30, 13 - h / 2) - base.bounds[1]);
        } else if (dx < 0 && dy === 0) {
          ox = round6(-34 - w - extra - base.bounds[0]);
          oy = round6(Math.max(-30, 13 - h / 2) - base.bounds[1]);
        } else {
          ox = round6((dx > 0 ? 65 + extra : -34 - w - extra) - base.bounds[0]);
          oy = round6((dy > 0 ? 65 + extra : -34 - h - extra) - base.bounds[1]);
        }
        const box = [round6(base.bounds[0] + ox), round6(base.bounds[1] + oy), round6(base.bounds[2] + ox), round6(base.bounds[3] + oy)];
        if (conflicts(box, placedBoxes, true)) continue;
        chosen = shiftStructure(base, ox, oy);
        placedBoxes.push(chosen.bounds);
      }
    }
    if (!chosen) {
      const safeX = round6((Math.floor(Math.max(...placedBoxes.map(b => b[2])) / CHUNK_SIZE) + 2) * CHUNK_SIZE - base.bounds[0]);
      const fallback = shiftStructure(base, safeX, 0);
      placedBoxes.push(fallback.bounds);
      chosen = fallback;
    }
    structures.push(chosen);
  }
  structures.push(...towers);
  for (const structure of structures) { validateStructure(structure); validateStructureReachability(structure); }
  // 缓存只保存静态几何；区块实体另外复制，充能与信标状态不回写母版。
  freezeStructureTree(structures);
  cache.set(key, structures);
  if(cache.size>16)cache.delete(cache.keys().next().value);
  return structures;
}

export function seedNumber(seed) {
  let h = 2166136261;
  for (const c of String(seed)) h = Math.imul(h ^ c.charCodeAt(0), 16777619);
  return h >>> 0;
}
export function hash(seed, x, y, salt = 0) {
  let h = seed ^ Math.imul(x, 374761393) ^ Math.imul(y, 668265263) ^ Math.imul(salt, 1274126177);
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}
const smooth = t => t * t * (3 - 2 * t);
export const v3SpawnSafe = (x,y,r=0) => Math.hypot(x-16,y-29)<=8+r ||
  x>=5-r && x<=35+r && y>=-1-r && y<=27+r;

const fieldSites = [
  ['element-altar','beacon','源系祭坛'], ['field-anvil','beacon','野战铁砧'],
  ['glimmer-spring','gale-rift','微光清泉'], ['puzzle-stash','crate','机关藏宝坪'],
  ['hunt-circle','rusher','精锐狩猎圈'], ['corrupt-obelisk','spore-nest','腐化方尖碑'],
];

function fieldEncounter(seed,cx,cy,structures,traits) {
  if (hash(seed,cx,cy,810) >= (traits.includes('dense-ruins')?.52:.24)) return [];
  const x=cx*CHUNK_SIZE+8+hash(seed,cx,cy,811)*16, y=cy*CHUNK_SIZE+8+hash(seed,cx,cy,812)*16;
  // Reserve the whole site, including guards, outside the home and ruin footprints.
  if (Math.hypot(x-16,y-29)<=50 || structures.some(({bounds:b})=>
    x>b[0]-6 && y>b[1]-6 && x<b[2]+6 && y<b[3]+6)) return [];
  const sitePool=[...fieldSites];
  if(traits.includes('rich-spores'))sitePool.push(fieldSites[5],fieldSites[5]);
  if(traits.includes('starlit'))sitePool.push(fieldSites[0],fieldSites[0]);
  const [poiKind,kind,name]=sitePool[Math.floor(hash(seed,cx,cy,813)*sitePool.length)];
  const ownerChunk=chunkKey(cx,cy), id=ownerChunk+'/poi/'+poiKind;
  const ground={x,y,z:0,layer:'ground',surfaceId:'terrain',ownerChunk};
  const site={...ground,id,poiKind,kind,name};
  const guard=(suffix,kind,name,dx,dy,hp)=>({
    id:id+suffix,kind,name,x:x+dx,y:y+dy,z:0,layer:'ground',surfaceId:'terrain',ownerChunk,
    homeX:x+dx,homeY:y+dy,homeZ:0,homeSurfaceId:'terrain',hp,maxHp:hp,cooldown:0,windup:0,rush:0,stunUntil:0,burnUntil:0,
  });
  switch(poiKind) {
    case 'element-altar': return [{...site,active:false,element:['fire','wind','ice','plant','space','shadow','lightning'][Math.floor(hash(seed,cx,cy,814)*7)]}];
    case 'field-anvil': return [{...site,active:false}];
    case 'glimmer-spring': return [{...site,radius:4.5}];
    case 'corrupt-obelisk': return [{...site,radius:6,hp:95,maxHp:95,childIds:[],adaptations:[]}];
    case 'hunt-circle': return [{...guard('',kind,name,0,0,110),poiKind,elite:true},
      {...guard('/wing','ranger','灰林织法者',3,1,44),archetype:'spell-weaver'},
      {...guard('/flank','rusher','剧毒自爆孢虫',-3,1,30),archetype:'spore-bomber'}];
    default: return [{...site,hp:34,maxHp:34,challengeChest:true,ward:'magic'},
      {...guard('/west','rusher','裂岩重盾卫',-3,1,76),archetype:'shieldbearer'},
      {...guard('/east','ranger','灰林织法者',3,1,44),archetype:'spell-weaver'},
      {...ground,id:id+'/barrel',kind:'barrel',name:'易燃罐',x:x-2,y:y-2,hp:9,maxHp:9},
      {...ground,id:id+'/prism',kind:'refract-prism',name:'折射棱镜',x:x+3,y:y-2}];
  }
}

function crossesRoad(seed,[x1,y1,x2,y2]){
  // 两条古道的中心线各自在固定宽带内摆动，带外无需采样。
  if((x2< -10||x1>42)&&(y2<6||y1>58))return false;
  for(let y=y1-1;y<=y2+1;y++)for(let x=x1-1;x<=x2+1;x++){
    if(terrainAt(seed,x,y,{version:GENERATOR_VERSION_V3}).path)return true;
  }
  return false;
}

const settlements=['outpost-waystation','prism-ring','sunken-well','ruined-bastion'];
function fieldLandmarks(seed,cx,cy,structures,traits){
  const key=chunkKey(cx,cy),ox=cx*CHUNK_SIZE,oy=cy*CHUNK_SIZE;
  const result={settlement:null,entities:[]};
  if(Math.abs(cx)<=1&&Math.abs(cy)<=1){
    result.entities=fieldEncounter(seed,cx,cy,structures,[]);
    return result;
  }
  const dense=traits.includes('dense-ruins'),wind=traits.includes('high-wind');
  const spores=traits.includes('rich-spores'),stars=traits.includes('starlit');
  if(hash(seed,cx,cy,831)<(dense?.36:.12)+(wind?.09:0)){
    const x=ox+4+Math.floor(hash(seed,cx,cy,832)*14),y=oy+4+Math.floor(hash(seed,cx,cy,833)*14);
    const box=[x,y,x+10,y+10];
    if(!structures.some(s=>tooClose(box,s.bounds,3))&&!crossesRoad(seed,box)){
      const pool=wind?[...settlements,settlements[0],settlements[0]]:settlements;
      const theme=pool[Math.floor(hash(seed,cx,cy,834)*pool.length)];
      const settlement=settlementBlueprint(theme,key+'/'+theme,x,y);
      if(wind&&theme==='outpost-waystation')settlement.anchors.push({id:key+'/wind',name:'驿站风道',kind:'gale-rift',x:x+5,y:y+6,z:0,layer:'ground',surfaceId:settlement.id+':court',radius:5});
      validateStructureReachability(settlement);
      result.settlement=settlement;
    }
  }
  const reserved=result.settlement?[...structures,result.settlement]:structures;
  result.entities=fieldEncounter(seed,cx,cy,reserved,traits);
  const x=ox+4+hash(seed,cx,cy,837)*24,y=oy+4+hash(seed,cx,cy,838)*24;
  if(Math.hypot(x-16,y-29)>50&&!reserved.some(s=>tooClose([x,y,x,y],s.bounds,4))
    &&!result.entities.some(e=>Math.hypot(e.x-x,e.y-y)<4)){
    const roll=hash(seed,cx,cy,839);
    const gale=wind?.26:.035,crystal=.035+(spores?.07:0)+(stars?.2:0);
    if(roll<gale+crystal){
      const kind=roll<gale?'gale-rift':'mana-cluster';
      result.entities.push({id:key+'/'+kind,kind,name:roll<gale?'狂风裂隙':spores?'晶化矿脉':'高能晶簇',x,y,z:0,
        layer:'ground',surfaceId:'terrain',ownerChunk:key,radius:roll<gale?6:5.5});
    }
  }
  return result;
}

/** 只勘察塔周围的奇遇，不载入区块，也不写入到访记录。 */
export function surveyWatchtower(seedText,options,structures,beacon){
  const seed=seedNumber(seedText),points=[];
  const traits=options.worldModifiers?.traits??[];
  for(let cy=Math.floor((beacon.y-90)/CHUNK_SIZE);cy<=Math.floor((beacon.y+90)/CHUNK_SIZE);cy++){
    for(let cx=Math.floor((beacon.x-90)/CHUNK_SIZE);cx<=Math.floor((beacon.x+90)/CHUNK_SIZE);cx++){
      const {settlement,entities}=fieldLandmarks(seed,cx,cy,structures,traits);
      for(const e of entities.concat(settlement?.anchors??[])){
        if(!e.poiKind||Math.hypot(e.x-beacon.x,e.y-beacon.y)>90)continue;
        points.push({id:e.id,name:e.name,x:e.x,y:e.y,z:e.z,wpKind:'poi',poiKind:e.poiKind,chunkKey:chunkKey(cx,cy)});
      }
    }
  }
  return points;
}
export function noise(seed, x, y, scale, salt = 0) {
  const fx = x / scale, fy = y / scale, ix = Math.floor(fx), iy = Math.floor(fy);
  const tx = smooth(fx - ix), ty = smooth(fy - iy);
  const a = hash(seed, ix, iy, salt), b = hash(seed, ix + 1, iy, salt);
  const c = hash(seed, ix, iy + 1, salt), d = hash(seed, ix + 1, iy + 1, salt);
  return (a + (b - a) * tx) * (1 - ty) + (c + (d - c) * tx) * ty;
}

const biomeLutCache = new Map();
const MAX_BIOME_LUTS = 256;
const BIOME_LUT_WIDTH = CHUNK_SIZE / TILE_SIZE + 1;

/** 返回 V4 群系缓存的当前占用与容量。 */
export function biomeLutCacheStats() {
  return { size: biomeLutCache.size, max: MAX_BIOME_LUTS };
}

/** 以世界坐标采样区块网格，让相邻区块共用同一组边缘值。 */
function getV4BiomeLut(seed, cx, cy) {
  const key = `${seed}:${chunkKey(cx, cy)}`;
  const cached = biomeLutCache.get(key);
  if (cached) {
    biomeLutCache.delete(key);
    biomeLutCache.set(key, cached);
    return cached;
  }

  const length = BIOME_LUT_WIDTH ** 2;
  const moisture = new Float32Array(length), ether = new Float32Array(length);
  const ox = cx * CHUNK_SIZE, oy = cy * CHUNK_SIZE;
  for (let iy = 0; iy < BIOME_LUT_WIDTH; iy++) {
    for (let ix = 0; ix < BIOME_LUT_WIDTH; ix++) {
      const index = iy * BIOME_LUT_WIDTH + ix;
      const x = ox + ix * TILE_SIZE, y = oy + iy * TILE_SIZE;
      moisture[index] = noise(seed, x, y, 96, 804);
      ether[index] = noise(seed, x, y, 104, 805);
    }
  }
  const lut = { moisture, ether };
  biomeLutCache.set(key, lut);
  if (biomeLutCache.size > MAX_BIOME_LUTS) biomeLutCache.delete(biomeLutCache.keys().next().value);
  return lut;
}

/** 双线性插值后，将出生区内的双轴平滑收敛到灰林群系。 */
function sampleV4Axes(seed, x, y) {
  const { cx, cy } = chunkAt(x, y);
  const lut = getV4BiomeLut(seed, cx, cy);
  const tx = (x - cx * CHUNK_SIZE) / TILE_SIZE;
  const ty = (y - cy * CHUNK_SIZE) / TILE_SIZE;
  const ix = Math.min(BIOME_LUT_WIDTH - 2, Math.floor(tx));
  const iy = Math.min(BIOME_LUT_WIDTH - 2, Math.floor(ty));
  const fx = tx - ix, fy = ty - iy;
  const offset = iy * BIOME_LUT_WIDTH + ix;
  const interpolate = values => {
    const nextRow = offset + BIOME_LUT_WIDTH;
    const top = values[offset] + (values[offset + 1] - values[offset]) * fx;
    const bottom = values[nextRow] + (values[nextRow + 1] - values[nextRow]) * fx;
    return top + (bottom - top) * fy;
  };
  const moistureRaw = interpolate(lut.moisture), etherRaw = interpolate(lut.ether);
  const blend = smooth(Math.max(0, Math.min(1, (Math.hypot(x - 16, y - 29) - 40) / 32)));
  const moisture = 0.5 + (moistureRaw - 0.5) * blend;
  const ether = 0.4 + (etherRaw - 0.4) * blend;
  let biome = 'ashwood';
  if (ether >= 0.54) biome = moisture < 0.52 ? 'amethyst' : 'mycelia';
  else if (moisture < 0.48) biome = 'autumn';
  return { biome, moisture, ether, climate: moisture * 0.5 + (1 - ether) * 0.5 };
}
/**
 * 查询地形；V1 保留区块十字路，V2 使用跨区块连续的弯曲古道。
 * @param {number} seed 数值种子。
 * @param {number} x 世界横坐标。
 * @param {number} y 世界纵坐标。
 * @param {object} [options] 生成版本与世界模式。
 * @returns {object} 高度、道路、丰度、瘴雾及地表类型。
 */
export function terrainAt(seed, x, y, options = {}) {
  let path;
  const v3 = options?.version === GENERATOR_VERSION_V3;
  const v4 = options?.version === GENERATOR_VERSION_V4;
  if (options?.version === GENERATOR_VERSION_V2 || v3 || v4) {
    // 中心线只依赖全局坐标，不在区块接缝处重新取相位。
    const phaseX = hash(seed, 11, 0, 301) * Math.PI * 2;
    const phaseY = hash(seed, 0, 11, 302) * Math.PI * 2;
    const roadCenterY = 32 + Math.sin(x / 42 + phaseX) * 14 + (noise(seed, x, 0, 72, 311) - 0.5) * 18;
    const roadCenterX = 16 + Math.sin(y / 42 + phaseY) * 14 + (noise(seed, 0, y, 72, 312) - 0.5) * 18;
    path = Math.min(Math.abs(y - roadCenterY), Math.abs(x - roadCenterX)) < 2.15;
  } else {
    const { cx, cy } = chunkAt(x, y);
    const roadX = cx * CHUNK_SIZE + 16 + (hash(seed, cx, 0, 91) - .5) * 4 + Math.sin(y / 30 + seed % 99) * .9;
    const roadY = cy * CHUNK_SIZE + 16 + (hash(seed, 0, cy, 92) - .5) * 4 + Math.sin(x / 30 + seed % 99) * .9;
    path = Math.min(Math.abs(x - roadX), Math.abs(y - roadY)) < 2.1;
  }
  const richness = noise(seed, x, y, 48, 61);
  const height = 0;
  // 连续噪声生成天然瘴雾，避开道路、出生带和建筑主占地。
  const inStructureSafe = options?.version === GENERATOR_VERSION_V2 && options?.worldKind === 'raid'
    ? x >= 9 && x <= 23 && y >= 21 && y <= 31
    : x >= 5 && x <= 35 && y >= -1 && y <= 27;
  const mist = !path && Math.hypot(x-16,y-29)>=8 && !inStructureSafe && noise(seed,x,y,28,77)>.68;
  if (v3) {
    const blend = smooth(Math.max(0, Math.min(1, (Math.hypot(x-16,y-29)-40)/32)));
    const climate = .45 + (noise(seed,x,y,85,803)-.45)*blend;
    const biome = climate < .33 ? 'amethyst' : climate < .54 ? 'ashwood' : climate < .70 ? 'mycelia' : 'autumn';
    const sporeMist=options.worldKind!=='raid'&&options.worldKind!=='trial'&&options.worldModifiers?.traits?.includes('rich-spores')&&!path&&Math.hypot(x-16,y-29)>50&&noise(seed,x,y,28,77)>.50;
    return { height, path, richness, mist: !v3SpawnSafe(x,y) && (mist || biome==='amethyst' && !path && richness>.60 || Boolean(sporeMist)), biome, climate,
      type: path ? 'path' : richness > .62 ? 'shale' : richness < .35 ? 'moss' : 'grass' };
  }
  if (v4) {
    const { biome, moisture, ether, climate } = sampleV4Axes(seed, x, y);
    const sporeMist = options.worldKind !== 'raid' && options.worldKind !== 'trial' &&
      options.worldModifiers?.traits?.includes('rich-spores') && !path &&
      Math.hypot(x - 16, y - 29) > 50 && noise(seed, x, y, 28, 77) > .50;
    return { height: 0, path, richness, mist: !v3SpawnSafe(x, y) && (mist || biome === 'amethyst' && !path && richness > .60 || Boolean(sporeMist)),
      biome, moisture, ether, climate, type: path ? 'path' : richness > .62 ? 'shale' : richness < .35 ? 'moss' : 'grass' };
  }
  return { height, path, richness, mist, type: path ? 'path' : richness > .62 ? 'shale' : richness < .35 ? 'moss' : 'grass' };
}

const farRuinCache = new Map();
const macroSize = CHUNK_SIZE * 4;

function farRuinFor(seedText, seed, mcx, mcy, fixed) {
  const key = JSON.stringify([seedText,mcx,mcy]);
  const cached = farRuinCache.get(key);
  if (cached?.fixed === fixed) return cached.ruin;
  const ox = mcx * macroSize, oy = mcy * macroSize;
  const offset = Math.floor(hash(seed,mcx,mcy,901)*16);
  const plans = new Map();
  let ruin = null;
  // 每个候选占据不同网格。整座遗迹留在本超区块，边界两侧无需互查。
  for (let i = 0; i < 16; i++) {
    const cell = (offset + 7*i) % 16;
    const rx = ox + 28 + 24*(cell%4), ry = oy + 28 + 24*Math.floor(cell/4);
    if (Math.hypot(rx-16,ry-29) <= 120) continue;
    const { biome } = terrainAt(seed,rx,ry,{ version: GENERATOR_VERSION_V4 });
    let plan = plans.get(biome);
    if (!plan) {
      plan = generateFarBiomeRuin(`ruin-far-${mcx},${mcy}-${biome}`,seedText,{}, { biome, version: GENERATOR_VERSION_V4 });
      plans.set(biome,plan);
    }
    const width = plan.bounds[2]-plan.bounds[0], depth = plan.bounds[3]-plan.bounds[1];
    const box = [rx-width/2, ry-depth/2, rx+width/2, ry+depth/2];
    if (box[0]<ox+2 || box[1]<oy+2 || box[2]>ox+macroSize-2 || box[3]>oy+macroSize-2 ||
        fixed.some(s => tooClose(s.bounds,box,14))) continue;
    const onRoad = crossesRoad(seed,box);
    if (!onRoad || !ruin) ruin = shiftStructure(plan,box[0]-plan.bounds[0],box[1]-plan.bounds[1]);
    if (!onRoad) break;
  }
  freezeStructureTree(ruin);
  farRuinCache.set(key,{ fixed, ruin });
  if (farRuinCache.size > 64) farRuinCache.delete(farRuinCache.keys().next().value);
  return ruin;
}

const ecologyKinds = { autumn: ['autumn-slipstream','leaf-wall'], mycelia: ['bounce-cap','dew-orb'], amethyst: ['amethyst-column'] };
const biomeSpecies = {
  ashwood: ['shieldbearer', 'moss-burrower', 'echo-mimic'],
  autumn: ['root-warden', 'shieldbearer', 'spell-weaver'],
  mycelia: ['mycelia-broodmother', 'spore-bomber', 'moss-burrower'],
  amethyst: ['prism-eye', 'shadow-hound', 'spell-weaver'],
};

/**
 * 生成指定区块的结构引用与实体，试炼外围不放置实体。
 * @param {string} seedText 世界种子。
 * @param {number} cx 区块横坐标。
 * @param {number} cy 区块纵坐标。
 * @param {string} [version] 冻结的生成版本。
 * @param {object} [options] 世界模式与蓝图配置。
 * @returns {object} 区块内容。
 */
export function generateChunk(seedText, cx, cy, version = GENERATOR_VERSION, options = {}) {
  if (![GENERATOR_VERSION, GENERATOR_VERSION_V2, GENERATOR_VERSION_V3, GENERATOR_VERSION_V4].includes(version)) throw new Error(`不支持的世界生成版本：${version}`);
  if (!Number.isSafeInteger(cx) || !Number.isSafeInteger(cy)) throw new Error('区块坐标必须是安全整数');
  const seed = seedNumber(seedText), ox = cx * CHUNK_SIZE, oy = cy * CHUNK_SIZE;
  const key = chunkKey(cx, cy);
  const entities = [];
  const add = (kind, n, x, y, extra = {}) => entities.push({ id: `${key}/${kind}/${n}`, kind, x: ox + x, y: oy + y, ...extra });
  // 结构保持全局坐标；试炼的院外木箱也不得泄漏到外围区块。
  let structures = structuresFor(seedText, { ...options, version });
  const v3Plus = isV3Plus(version);
  const persistentV4 = version === GENERATOR_VERSION_V4 && (!options.worldKind || options.worldKind === 'persistent');
  if (persistentV4) {
    const far = farRuinFor(seedText,seed,Math.floor(cx/4),Math.floor(cy/4),structures);
    if (far && tooClose(far.bounds,[ox,oy,ox+CHUNK_SIZE,oy+CHUNK_SIZE],0)) structures = [...structures,far];
  }
  let field;
  if(v3Plus&&!['trial','raid','abyss'].includes(options.worldKind)){
    field=fieldLandmarks(seed,cx,cy,structures,options.worldModifiers?.traits??[]);
    if(field.settlement)structures=[...structures,field.settlement];
  }
  const trialOutside = options?.worldKind === 'trial' && (cx !== 0 || cy !== 0);
  if (!trialOutside) for (const structure of structures) for (const a of structure.anchors) if (chunkAt(a.x,a.y).cx===cx && chunkAt(a.x,a.y).cy===cy) {
    const copy = version===GENERATOR_VERSION ? {...a, ownerChunk:key} : {...structuredClone(a), ownerChunk:key};
    if (persistentV4 && copy.archetype && !copy.biome && Object.hasOwn(SPECIES_CATALOG, copy.archetype)) {
      const tb = terrainAt(seed, copy.x, copy.y, { version, worldKind: options?.worldKind }).biome;
      copy.biome = tb;
      if (SPECIES_CATALOG[copy.archetype].biome !== tb) {
        const localPool = biomeSpecies[tb] ?? biomeSpecies.ashwood;
        const alt = localPool[Math.floor(hash(seed, Math.round(copy.x), Math.round(copy.y), 869) * localPool.length)];
        const info = MONSTER_CATALOG[alt];
        Object.assign(copy, { archetype: alt, kind: info.kind, name: info.name, hp: info.hp, maxHp: info.hp, elite: info.kind === 'elite' });
      }
    }
    entities.push(copy);
  }
  if(field){
    if(persistentV4)decorateRoomGuards(field.entities,{seed:seedText,key:`${key}:field`,roleId:'balanced-triad',level:2});
    entities.push(...field.entities);
  }
  for (let i = 0; !trialOutside && options.worldKind !== 'abyss' && i < 23; i++) {
    const x = 2 + hash(seed, cx, cy, 100 + i * 3) * 28;
    const y = 2 + hash(seed, cx, cy, 101 + i * 3) * 28;
    // 旧调用继续使用 V1 道路避让，保证既有 V2 树石与 Trace 基线不变。
    const terrainOptions = !v3Plus && options?.worldKind === undefined ? undefined : { version, worldKind: options?.worldKind };
    if (options?.worldKind === 'raid') {
      if (Math.hypot(ox + x - 16, oy + y - 29) < 4.5 || ox+x >= 8 && ox+x <= 24 && oy+y >= 20 && oy+y <= 32) continue;
    } else if (ox+x > 2 && ox+x < 39 && oy+y > -5 && oy+y < 35) continue;
    if (terrainAt(seed, ox + x, oy + y, terrainOptions).path) continue;
    if (v3Plus && v3SpawnSafe(ox+x,oy+y,1)) continue;
    if (version !== GENERATOR_VERSION && structures.some(s => ox+x >= s.bounds[0]-1 && ox+x <= s.bounds[2]+1 && oy+y >= s.bounds[1]-1 && oy+y <= s.bounds[3]+1)) continue;
    if (entities.some(e => Math.hypot(e.x - ox - x, e.y - oy - y) < 2.1)) continue;
    if (persistentV4 && i % 6 === 1) {
      const biome = terrainAt(seed,ox+x,oy+y,terrainOptions).biome;
      const kinds = ecologyKinds[biome];
      if (kinds) {
        const kind = kinds[Math.floor(hash(seed,cx,cy,920+i)*kinds.length)];
        add(kind,i,x,y,{ ...ecologyDefaults[kind], z: 0, layer: 'ground', surfaceId: 'terrain', ownerChunk: key });
        continue;
      }
    }
    if(persistentV4 && (i===4||i===11||i===18) && hash(seed,cx,cy,i===4?861:861+i)<.32){
      const biome=terrainAt(seed,ox+x,oy+y,terrainOptions).biome;
      const squad=composeEncounter({seed:seedText,key:`${key}:patrol:${i}`,level:2,biome,size:2});
      const member=squad.members[i===11?1:0];
      // 保持群系原生生态一致性，同时为三处野外巡逻槽位挂载五轴导演角色、源系与秘典/原生魔法。
      const pool=biomeSpecies[biome]??biomeSpecies.ashwood;
      const archetype=pool[Math.floor(hash(seed,cx,cy,i===4?862:862+i)*pool.length)];
      const {kind,hp,name}=MONSTER_CATALOG[archetype];
      const patrol={archetype,biome,name,hp,maxHp:hp,elite:kind==='elite',homeX:ox+x,homeY:oy+y,homeZ:0,z:0,
        surfaceId:'terrain',layer:'ground',ownerChunk:key,cooldown:0,windup:0,rush:0};
      if(member)applyMemberToEntity(patrol,member,squad,{overrideSpecies:false});
      add(kind,i,x,y,patrol);
      continue;
    }
    if(v3Plus && (!options.worldKind||options.worldKind==='persistent') && i===4 && hash(seed,cx,cy,861)<.32){
      const role=Math.floor(hash(seed,cx,cy,862)*3);
      const [archetype,kind,hp,name]=[['shieldbearer','rusher',76,'裂岩重盾卫'],['spore-bomber','rusher',30,'剧毒自爆孢虫'],['spell-weaver','ranger',44,'灰林织法者']][role];
      add(kind,i,x,y,{archetype,name,hp,maxHp:hp,homeX:ox+x,homeY:oy+y,homeZ:0,z:0,surfaceId:'terrain',layer:'ground',ownerChunk:key,cooldown:0,windup:0,rush:0});
      continue;
    }
    add(i % 4 === 0 ? 'rock' : 'tree', i, x, y, { z:0, surfaceId:'terrain', layer:'ground', ownerChunk:key, variant: Math.floor(hash(seed, cx, cy, i + 400) * 3),
      ...(v3Plus?{biome:terrainAt(seed,ox+x,oy+y,terrainOptions).biome}:{}) });
  }
  return { key, cx, cy, entities, structures:structures.filter(s=>s.bounds[0]<ox+CHUNK_SIZE&&s.bounds[2]>ox&&s.bounds[1]<oy+CHUNK_SIZE&&s.bounds[3]>oy),revision: 0 };
}

export function applyDelta(chunk, deltas) {
  const byId = new Map(deltas.map(d => [d.id, d]));
  for (const entity of chunk.entities) {
    const delta = byId.get(entity.id);
    if (!delta) continue;
    if (entity.kind === 'crate' && Number.isInteger(delta.hp)) entity.hp = delta.hp;
    if (entity.kind === 'beacon' && typeof delta.active === 'boolean') entity.active = delta.active;
  }
  return chunk;
}

/**
 * 采样含区块边缘的地形顶点，并透传版本与模式以保持相邻区块接缝一致。
 * @param {string} seedText 世界种子。
 * @param {number} cx 区块横坐标。
 * @param {number} cy 区块纵坐标。
 * @param {object} [options] 生成版本与世界模式。
 * @returns {Array<object>} 地形顶点。
 */
export function terrainVertices(seedText, cx, cy, options = {}) {
  const seed = seedNumber(seedText), points = [];
  for (let y = 0; y <= CHUNK_SIZE; y += TILE_SIZE)
    for (let x = 0; x <= CHUNK_SIZE; x += TILE_SIZE)
      points.push({ x: cx * CHUNK_SIZE + x, y: cy * CHUNK_SIZE + y, ...terrainAt(seed, cx * CHUNK_SIZE + x, cy * CHUNK_SIZE + y, options) });
  return points;
}
