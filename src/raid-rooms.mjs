import { CHUNK_SIZE } from './generator.mjs';
import { placeStructure } from './structures.mjs';
import { layerOfZ, validateStructureReachability } from './pieces.mjs';
import { bodyBlocked, inside } from './space.mjs';
import { BOSS_CATALOG, MONSTER_CATALOG } from '../public/monster-catalog.mjs';
import { ecologyDefaults } from './entity-kinds.mjs';
import { decorateRoomGuards, raidRoomRole } from './encounter-director.mjs';
export const point = (x, y, z = 0, surfaceId = 'floor') => ({ x, y, z, surfaceId, layer: layerOfZ(z) });
export const floor = (id, label, rect, z) => ({ id, label, rect, z, layer: layerOfZ(z), holes: [], walkable: true });
export const wall = (id, rect, z2, kind = 'wall', z1 = 0) => ({ id, kind, rect, z1, z2 });
export function addStair(s, id, x, yLow, yHigh, from, to) {
  const lower = s.surfaces.find(f => f.id === from), upper = s.surfaces.find(f => f.id === to);
  s.surfaces.push({ ...floor(id, '石阶', [x - 1.5, yHigh, x + 1.5, yLow], upper.z),
    zEnd: lower.z, axis: 'y', layer: 'stairs' });
  s.links.push({ id, kind: 'stair', surface: id, from, to,
    start: point(x, yLow, lower.z, from), end: point(x, yHigh, upper.z, to) });
}

export function soldier(id, kind, name, at, hp, extra = {}) {
  return { id, kind, name, ...at, hp, maxHp: hp, team: 'enemy',
    homeX: at.x, homeY: at.y, homeZ: at.z, homeSurfaceId: at.surfaceId, homeLayer: at.layer,
    cooldown: 1.5, windup: 0, rush: 0, stunUntil: 0, burnUntil: 0, ...extra };
}
export function addProp(s, id, kind, name, at, extra = {}) {
  s.anchors.push({ id, kind, name, ...at, ...extra });
}

/** 从入口附近挑选悬赏落点，优先主平面并避开墙、坑和房间道具。 */
export function eventSpawnPoints(structure, count = 2) {
  if (!structure?.spawn || count <= 0) return [];
  const { spawn } = structure;
  const space = { structures: [structure], arenaBounds: structure.bounds };
  const surfaces = structure.surfaces.filter(s => s.walkable !== false && s.zEnd === undefined);
  const main = surfaces.find(s => s.id === 'floor' || s.id.endsWith(':floor')) ??
    surfaces.find(s => s.id === spawn.surfaceId);
  if (main) surfaces.splice(surfaces.indexOf(main), 1);

  const points = [];
  for (const surface of main ? [main, ...surfaces] : surfaces) {
    const [left, top, right, bottom] = surface.rect;
    const candidates = [];
    for (let y = Math.ceil(top + .8); y <= bottom - .8; y++) {
      for (let x = Math.ceil(left + .8); x <= right - .8; x++) {
        const distance = Math.hypot(x - spawn.x, y - spawn.y);
        if (distance >= 2.5) candidates.push({ distance, at: point(x, y, surface.z, surface.id) });
      }
    }
    const holes = [...(surface.holes ?? []), ...(surface.z === 0 ? structure.terrainHoles ?? [] : [])];
    const occupied = [...(structure.anchors ?? []), ...points];
    for (const { at } of candidates.sort((a, b) => a.distance - b.distance)) {
      if (holes.some(hole => inside(at, hole, -.65)) || bodyBlocked(space, at, .65)) continue;
      if (occupied.some(e => Math.abs(at.z - (e.z ?? 0)) < 1.35 && Math.hypot(at.x - e.x, at.y - e.y) < 1.8)) continue;
      points.push(at);
      if (points.length === count) return points;
      occupied.push(at);
    }
  }
  return points;
}


function columns(s, xs, ys, height = 2.8) {
  for (const x of xs) for (const y of ys) {
    s.walls.push(wall('column-' + x + '-' + y, [x - .5, y - .5, x + .5, y + .5], height, 'pillar'));
  }
}
function deck(s, id, label, rect, z) {
  s.surfaces.push(floor(id, label, rect, z));
}
function passage(s,id,start,end) {
  s.links.push({id,kind:'door',from:start.surfaceId,to:end.surfaceId,start,end});
}
function prop(s, id, kind, name, x, y, extra = {}, surface = 'floor') {
  addProp(s, id, kind, name, point(x, y, s.surfaces.find(f => f.id === surface).z, surface), extra);
}
function sentry(s, id, x, y, surface = 'floor') {
  const z = s.surfaces.find(f => f.id === surface).z;
  s.anchors.push(soldier(id, 'ranger', '灰林织法者', point(x, y, z, surface), 44, { archetype: 'spell-weaver' }));
}
function shield(s, x, y) {
  s.anchors.push(soldier('shield', 'rusher', '裂岩重盾卫', point(x, y), 76, { archetype: 'shieldbearer', ward: 'magic' }));
}
function keg(s, x, y, surface = 'floor') {
  prop(s, 'keg-' + x, 'barrel', '易燃罐', x, y, { hp: 9, maxHp: 9 }, surface);
}
function prism(s, x, y) {
  prop(s, 'prism-' + x, 'refract-prism', '能量折射棱镜', x, y, { radius: .8 });
}
function turbine(s, x, y, landing) {
  const at = point(x, y);
  addProp(s, 'turbine-' + x, 'wind-turbine', '感风叶轮', at, { active: false, updraft: { ...at, radius: 1.8, landing } });
}
function pit(s, rect, z) {
  s.surfaces[0].holes.push(rect);
  s.terrainHoles.push(rect);
  deck(s, 'basin', '沉池底部', rect, z);
}
// 下沉坡道占用洞口内的空间，两端分别接实心池底和外环。
function pitStairs(s, x, rimY, basinY) {
  const [a,b] = [rimY,basinY].sort((a,b) => a-b);
  const z = s.surfaces.find(f => f.id === 'basin').z, id = 'basin-stair-' + x;
  s.surfaces.push({ ...floor(id, '池畔石阶', [x-1.5,a,x+1.5,b], a === rimY ? 0 : z),
    zEnd: b === rimY ? 0 : z, axis: 'y', layer: 'stairs' });
  s.links.push({ id, kind:'stair', surface:id, from:'floor', to:'basin', start:point(x,rimY), end:point(x,basinY,z,'basin') });
}
function cluster(s,x,y,surface = 'floor') {
  prop(s,'cluster','mana-cluster','高能晶簇',x,y,{radius:4.5},surface);
}
function gale(s,x,y) {
  prop(s,'gale','gale-rift','狂风裂隙',x,y,{radius:4.5});
}
const layouts = {
  'courtyard-colonnade'(s) {
    columns(s,[8,16],[9,14,17]);
    for (const [id,x] of [['west',4],['east',20]]) {
      deck(s,id,'翼廊',[x-2.5,1,x+2.5,5],2);
      addStair(s,id+'-stair',x,10,5,'floor',id);
      keg(s,x,13);
    }
    sentry(s,'sentry',4,2.6,'west'); shield(s,19,10.8);
  },
  'split-terraces'(s) {
    for (const [id,x] of [['west',5],['east',23]]) {
      deck(s,id,'守望高台',[x-4,1,x+4,8],4);
      addStair(s,id+'-stair',x,16,8,'floor',id);
      turbine(s,x,19,point(x+1.5,4,4,id));
    }
    prism(s,14,12); sentry(s,'sentry',5,3,'west'); sentry(s,'sniper',23,4,'east'); shield(s,15,10);
  },
  'sunken-crucible'(s) {
    pit(s,[5,5,21,17],-4); pitStairs(s,9,17,9); pitStairs(s,17,5,13);
    keg(s,12,10,'basin'); keg(s,15,14,'basin');
    s.anchors.push(soldier('ambush','rusher','熔池伏兵',point(13,8,-4,'basin'),52));
    sentry(s,'sentry',3,9); shield(s,22,11);
  },
  'wind-spiral'(s) {
    deck(s,'turn','风井平台',[3,9,23,13],2); addStair(s,'west-turn',5,18,13,'floor','turn');
    deck(s,'crown','风井塔顶',[12,1,24,4],4); addStair(s,'east-turn',20,10,4,'turn','crown');
    turbine(s,8,19,point(15,3,4,'crown')); gale(s,14,15);
    sentry(s,'sentry',21,2.4,'crown'); shield(s,12,10);
  },
  'prism-gallery'(s) {
    for(const [id,x,y] of [['west',7,8],['east',17,13]])s.walls.push(wall(id,[x,y,x+7,y+.65],1.65,'ruin'));
    prism(s,5,12); prism(s,22,8); shield(s,14,11); sentry(s,'sentry',22,3);
  },
  'blighted-basin'(s) {
    // 东南角有一道风口，沿风道穿过蚀雾时可以消退侵蚀。
    for(const [id,rect] of [['west',[6,7,15,16]],['north',[15,7,23,10.5]]])
      s.mistZones.push({id:'spores-'+id,label:'孢巢蚀雾',rect,z:0,layer:'ground',corrosive:true,severity:2});
    deck(s,'roost','狙击台',[1,1,9,6],3); addStair(s,'roost-stair',5,13,6,'floor','roost');
    s.anchors.push(soldier('nest','spore-nest','腐菌孢巢',point(16,10),115,{childIds:[],adaptations:['adapt-carapace']}),
      soldier('mutant','rusher','剧毒自爆孢虫',point(20,12),30,{archetype:'spore-bomber'}));
    sentry(s,'sentry',4,3,'roost'); gale(s,19,14);
  },
  'bastion-bridge'(s) {
    pit(s,[2,6,26,15],-4); pitStairs(s,5,15,8); pitStairs(s,23,6,13);
    deck(s,'bridge','断桥',[12,5,16,16],0);
    passage(s,'bridge-south',point(14,16.4),point(14,15.6,0,'bridge'));
    passage(s,'bridge-north',point(14,4.6),point(14,5.4,0,'bridge'));
    deck(s,'redoubt','压制台',[1,1,10,5],4); addStair(s,'redoubt-stair',8,13,5,'basin','redoubt');
    sentry(s,'sentry',4,3,'redoubt'); shield(s,14,17);
    s.anchors.push(soldier('bridge-guard','elite','断桥重卫',point(14,9,0,'bridge'),92,{elite:true}));
  },
  'monolith-sanctum'(s) {
    columns(s,[9,17],[10],4);
    for(const x of [9,17])s.decors.push({id:'tree-'+x,kind:'ancient-tree',x,y:10,z:0,height:6});
    prism(s,6,7); prism(s,20,12); cluster(s,13,5);
    shield(s,9,16); sentry(s,'sentry',19,6);
  },
  'twin-waves-arena'(s) {
    deck(s,'gallery','北侧双阶长廊',[1,1,29,7],4);
    for(const x of [5,25])addStair(s,'flight-'+x,x,15,7,'floor','gallery');
    columns(s,[9,21],[12,17]);
    s.anchors.push(soldier('vanguard','elite','深渊先锋',point(15,11),102,{elite:true}),
      soldier('bomber','rusher','剧毒自爆孢虫',point(11,10),30,{archetype:'spore-bomber'}));
    sentry(s,'sentry',15,5.4,'gallery');
  },
  'spring-sanctuary'(s) {
    columns(s,[5,19],[7,14]); deck(s,'font','泉石台',[8,7,16,13],1);
    addStair(s,'font-stair',12,16,13,'floor','font');
    prop(s,'spring','gale-rift','微光清泉',12,9.5,{raidSpring:true,radius:2.8,active:false},'font');
    prop(s,'stash','crate','噬法挑战箱',19,4,{ward:'magic',hp:28,maxHp:28,challengeChest:true});
  },
  'anvil-foundry'(s) {
    deck(s,'forge','锻台',[6,6,18,12],2); addStair(s,'forge-stair',12,17,12,'floor','forge');
    prop(s,'anvil','beacon','野战铁砧',12,9,{poiKind:'field-anvil',raidAnvil:true,active:false},'forge');
    prop(s,'supply','crate','补给箱',19,11,{hp:18,maxHp:18});
    for(const x of [7,17])s.decors.push({id:'brazier-'+x,kind:'brazier',x,y:7,z:2,height:1.4});
  },
  'wager-altar'(s,room) {
    const wager=room.eventKind==='wager';
    columns(s,[6,18],[7,15],3.4);
    deck(s,'altar','星纹祭台',[9,7,15,12],2); addStair(s,'altar-stair',12,17,12,'floor','altar');
    prop(s,'offering','beacon',wager?'星界赌约祭坛':'余烬献祭坛',12,9,{raidWager:true,eventKind:room.eventKind,active:false},'altar');
  },
  'boss-sanctum-stepped'(s) {
    deck(s,'gallery','王座前庭',[2,1,30,10],2); addStair(s,'gallery-stair',6,16,10,'floor','gallery');
    deck(s,'sanctuary','王座',[6,1,26,4],4); addStair(s,'throne-stair',22,9,4,'gallery','sanctuary');
    prop(s,'pad','plant-pad','古木重力压板',24,17,{trigger:'plant-decoy',radius:1.4});
    addBoss(s,'sanctum-warden',point(16,13),point(16,2.6,4,'sanctuary'));
  },
  'boss-twin-spires'(s) {
    for(const [id,x] of [['west',6],['east',26]]){
      deck(s,id,'折射高塔',[x-4,2,x+4,8],4); addStair(s,id+'-stair',x,16,8,'floor',id);
    }
    deck(s,'skybridge','双塔横桥',[10,4,22,7],4);
    passage(s,'west-bridge',point(9.6,5.5,4,'west'),point(10.4,5.5,4,'skybridge'));
    passage(s,'east-bridge',point(22.4,5.5,4,'east'),point(21.6,5.5,4,'skybridge'));
    prism(s,10,12); prism(s,22,14);
    addBoss(s,'spire-oracle',point(16,13),point(16,5.6,4,'skybridge'));
  },
  'boss-void-ring'(s) {
    pit(s,[6,4,26,20],-3); pitStairs(s,8,20,13); pitStairs(s,24,4,11);
    deck(s,'island','渊环孤岛',[10,7,22,12],4);
    for(const x of [12,20])addStair(s,'island-stair-'+x,x,20,12,'floor','island');
    turbine(s,16,22,point(16,10,4,'island')); cluster(s,20,9,'island'); gale(s,4,13);
    addBoss(s,'void-sovereign',point(16,11,4,'island'),point(16,8,4,'island'));
  },
  'boss-abyss-observatory'(s) {
    for(const [id,x] of [['west',6],['east',26]]){
      deck(s,id,ABYSS_OVERLORD_TEMPLATE.name,[x-4,2,x+4,8],4);
      addStair(s,id+'-stair',x,16,8,'floor',id);
    }
    deck(s,'center',ABYSS_OVERLORD_TEMPLATE.name,[11,4,21,11],2);
    addStair(s,'center-stair',16,18,11,'floor','center');
    prism(s,8,12);prism(s,24,12);
    cluster(s,16,21);
    const {name,...column}=ecologyDefaults['amethyst-column'];
    for(const x of [10,22])prop(s,'amethyst-'+x,'amethyst-column',name,x,19,column);
    addBoss(s,'eclipse-overlord',point(16,8,2,'center'),point(16,5.5,2,'center'));
    for(const [archetype,x] of [['prism-eye',12],['shadow-hound',20]]){
      const {kind,name,hp}=MONSTER_CATALOG[archetype];
      s.anchors.push(soldier(archetype,kind,name,point(x,15),hp,{archetype}));
    }
  },
};
function addBoss(s, bossProfile, at, core) {
  const {name,maxHp,ward}=BOSS_CATALOG[bossProfile];
  s.anchors.push(soldier('boss','defector',name,at,maxHp,{elite:true,boss:true,tacticalMode:true,ward,bossProfile}));
  if(bossProfile!=='eclipse-overlord'){shield(s,24,22);sentry(s,'archer',5,20);}
  addProp(s,'core','beacon','终极核心信标',core,{raidCore:true,active:false});
}

const templates = [
  ['courtyard-colonnade','双翼立柱破阵庭','T1',24,20,'两翼哨兵','击破两翼守卫，易燃罐可引爆。'],
  ['split-terraces','对峙双高台悬廊','T2',28,24,'交叉狙击','借叶轮登上双台，用中央棱镜击破重盾卫。'],
  ['sunken-crucible','沉陷环池熔炉','T1',26,22,'池底伏击','沿石阶切入池底，引爆罐阵。'],
  ['wind-spiral','螺旋风井阶梯塔','T2',26,24,'高台截击','绕风井登顶，击退塔冠守卫。'],
  ['prism-gallery','棱镜折光回廊','T2',28,22,'棱镜守阵','绕过矮墙，借双棱镜破阵。'],
  ['blighted-basin','蚀雾孢巢凹谷','T4',28,22,'孢巢变异','穿过风道，铲除孢巢与狙击手。'],
  ['bastion-bridge','断桥重盾扼守阵','T3',28,24,'断桥重卫','突破石桥，击破压制台哨兵。'],
  ['monolith-sanctum','古木双柱秘庭','T4',26,22,'古木守军','以古木为掩体，引动两座棱镜。'],
  ['twin-waves-arena','双阶竞技祭坛','T5',30,24,'双波精锐突袭','守住北侧长廊，击退两波精锐。'],
  ['spring-sanctuary','微光清泉静庭','outpost',24,20,'清泉整备','饮用清泉，也可击破噬法挑战箱。'],
  ['anvil-foundry','野战铁砧秘坊','outpost',24,20,'野外淬炼','登上锻台淬剑，补给箱在东侧。'],
  ['wager-altar','星界赌约密室','T3',24,22,'奇遇事件','按 F 接下赌约，也可从北门直接通行。'],
  ['boss-sanctum-stepped','三阶王座圣殿','T3',32,26,'古木破盾','以植物图腾触动压板，击败首领后登顶点亮核心。'],
  ['boss-twin-spires','双塔折射圣坛','T3',32,26,'双棱镜破盾','分别引动两座棱镜击中守军，击败首领后登桥点亮核心。'],
  ['boss-void-ring','渊环风暴角斗庭','T5',32,26,'风暴孤岛','沿对称双梯或借叶轮登上孤岛，击败首领并点亮核心。'],
].map(([id,name,theme,width,depth,encounterType,goal]) => Object.freeze({id,name,theme,width,depth,encounterType,goal}));
export const RAID_ROOM_TEMPLATES = Object.freeze(templates.filter(t => !t.id.startsWith('boss-')));
export const RAID_BOSS_TEMPLATES = Object.freeze(templates.filter(t => t.id.startsWith('boss-')));
export const ABYSS_OVERLORD_TEMPLATE = Object.freeze({
  id: 'boss-abyss-observatory', name: '星蚀紫晶观象台', theme: 'T5', width: 32, depth: 26,
  encounterType: '双星晶簇与虚空破盾',
  goal: '以星蚀棱镜和超载攻击击碎统领护盾，击败星蚀深渊统领开启裂隙门。',
});
export const ABYSS_BOSS_TEMPLATES = Object.freeze([...RAID_BOSS_TEMPLATES, ABYSS_OVERLORD_TEMPLATE]);

export function buildRoomFromTemplate(room, index = room.roomIndex) {
  const {width:W,depth:D} = room;
  const s={name:room.name,theme:room.theme,bounds:[0,0,W,D],surfaces:[floor('floor',room.name,[0,0,W,D],0)],
    links:[],anchors:[],mistZones:[],terrainHoles:[],decors:[],spawn:point(W/2,D-2),
    walls:[wall('north',[0,0,W,.35],2.2),wall('south',[0,D-.35,W,D],1.15),
      wall('west',[0,0,.35,D],1.6),wall('east',[W-.35,0,W,D],1.6)]};
  layouts[room.templateId](s,room);
  const roleId = raidRoomRole(room.templateId, room.variantId ?? index);
  if (roleId) {
    decorateRoomGuards(s.anchors, { seed: room.layoutId || room.templateId,
      key: `${room.templateId}:${room.variantId ?? index}`, roleId, level: Math.max(1, (room.roomIndex ?? index ?? 0) + 1), props: s.anchors });
  }
  const portalSurface = room.doubleWave ? s.surfaces.find(f => f.id === 'gallery')
    : room.templateId === 'boss-sanctum-stepped' ? s.surfaces.find(f => f.id === 'sanctuary')
    : room.templateId === 'wind-spiral' ? s.surfaces.find(f => f.id === 'crown')
    : null;
  const portalCenterX = portalSurface ? (portalSurface.rect[0] + portalSurface.rect[2]) / 2 : W / 2;
  const portalSpacing = portalSurface && portalSurface.rect[2] - portalSurface.rect[0] <= 12 ? 3.5 : 4.5;
  const portalZ = portalSurface ? portalSurface.z : 0;
  const portalSurfaceId = portalSurface ? portalSurface.id : 'floor';
  room.rewardPreview.forEach((option,i) => {
    const x=portalCenterX+(i-(room.rewardPreview.length-1)/2)*portalSpacing;
    addProp(s,'portal-'+i,'beacon',option.label,point(x,2.2,portalZ,portalSurfaceId),
      {active:false,portal:true,portalOption:option});
  });
  const placed=placeStructure(s,{id:room.layoutId,x:index*CHUNK_SIZE*4});
  validateStructureReachability(placed);
  return placed;
}
