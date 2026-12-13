const names = { T1: '断墙哨卡', T2: '沉降风井', T3: '裂谷断桥站', T4: '古木幽影庭', T5: '深层星轨核心' };
const layer = z => z < 0 ? 'basement' : z > 0 ? 'upper' : 'ground';
const at = (x, y, z, surfaceId) => ({ x, y, z, surfaceId, layer: layer(z) });
const fullId = id => 'outpost:' + id;

export function trialValidationCapabilities(variant) {
  switch (variant) {
    case 'T1': return { tier: 1, abilities: ['lightning'] };
    case 'T2': return { tier: 1, abilities: ['wind'] };
    case 'T3': return { tier: 2, abilities: ['space'] };
    case 'T4': return { tier: 3, abilities: ['plant', 'shadow'] };
    case 'T5': return { tier: 3, abilities: ['resonance'] };
    default: throw new Error('未知试炼庭院：' + variant);
  }
}

const floorNames = { entry:'入口前庭',hall:'主厅',upper:'上层平台',terrace:'露台',basement:'地下室',upstairs:'上层坡道',downstairs:'地下坡道',
  'south-pier':'南区前庭','mid-safe':'安全前庭','mid-arena':'过载演武厅','prism-court':'折射演武庭','prism-pedestal':'断崖棱镜台','prism-isle':'对岸靶台','stair-bay':'终端室',
  'south-hall':'入口大厅','bridge-span':'吊桥','cellar-east':'东区走廊','cellar-entry':'地下前厅' };
const floor = (id, rect, z, holes = []) => ({ id, label: floorNames[id], rect, z, layer: layer(z), walkable: true, holes });
function wall(b, id, rect, z1 = 0, z2 = 4) {
  b.walls.push({ id, kind: 'wall', rect, z1, z2 });
}
function door(b, id, start, end, gateId) {
  b.links.push({ id, kind: 'door', from: start.surfaceId, to: end.surfaceId, start, end,
    ...(gateId ? { gateId: fullId(gateId) } : {}) });
}
function stair(b, id, rect, from, to, z, zEnd) {
  const x = (rect[0] + rect[2]) / 2;
  b.surfaces.push({ ...floor(id, rect, z), layer: 'stairs', axis: 'y', zEnd });
  b.links.push({ id, kind: 'stair', surface: id, from, to, start: at(x,rect[1],z,from), end: at(x,rect[3],zEnd,to) });
}
function prop(b, id, kind, name, point, extra = {}) {
  b.anchors.push({ id, kind, name, ...point, ...extra });
}
function guard(b, id, kind, name, point, hp, extra = {}) {
  prop(b,id,kind,name,point,{ hp, maxHp: hp, homeX: point.x, homeY: point.y, homeZ: point.z,
    homeSurfaceId: point.surfaceId, cooldown: 2, windup: 0, rush: 0, stunUntil: 0, burnUntil: 0, ...extra });
}
function device(b, node, extra = {}) {
  const [name, point] = { ground: ['大厅终端',at(12,5,0,'hall')], upper: ['露台中继器',at(24,23,4,'terrace')],
    basement: ['地下供能器',at(12,5,-4,'basement')] }[node];
  prop(b,'device-'+node,'beacon',name,point,{ active: false, ...extra });
}
function stele(b, id, point, manualIds, puzzle) {
  prop(b,id,'trial-stele','试炼石碑',point,{ manualIds, puzzleId: fullId(puzzle) });
}
function gate(b, id, point, radius, extra = {}) {
  prop(b,id,'bridge-gate','封锁闸门',point,{ radius, active: false, unlocked: false, ...extra });
}
function mist(b, id, rect, z, severity) {
  b.mistZones.push({ id, label: severity ? '沉降寒雾' : '断墙轻雾', rect, z, layer: layer(z), corrosive: severity > 0, severity });
}
function perimeter(b, basement) {
  const bottom = basement ? -4 : 0;
  wall(b,'north',[5.8,-.2,26.2,.2],bottom,4);
  wall(b,'west',[5.8,0,6.2,20],bottom,4);
  wall(b,'east',[25.8,0,26.2,20],bottom,4);
  wall(b,'south-west',[6,19.8,14,20.2],bottom,4);
  wall(b,'south-east',[18,19.8,26,20.2],bottom,4);
  if (basement) wall(b,'cellar-south',[14,19.8,18,20.2],-4,0);
}
function terrace(b) {
  b.surfaces.push(floor('terrace',[12,20,26,26],4));
}
function prism(b, point) {
  prop(b,'refract-prism','refract-prism','能量折射棱镜',point,{ radius: .65, lastRefractAt: null });
}

function checkpoint(b) {
  const down = [21,2,24,8];
  b.surfaces.push(floor('entry',[6,14,26,20],0),floor('hall',[6,0,26,13.5],0,[down]),
    floor('basement',[6,0,26,20],-4));
  stair(b,'downstairs',down,'basement','hall',-4,0);
  b.terrainHoles.push(down);
  wall(b,'arch-west',[6,13.5,15,14]);
  wall(b,'arch-east',[17,13.5,26,14]);
  gate(b,'t1-arch-gate',at(16,13.75,0,'terrain'),1);
  door(b,'arch',at(16,14.2,0,'entry'),at(16,13.2,0,'hall'),'t1-arch-gate');
  prop(b,'t1-rod','lightning-rod','导雷桩',at(18.5,15.5,0,'entry'),{ hp: 50, maxHp: 50, unlockGateId: fullId('t1-arch-gate') });
  stele(b,'t1-stele',at(14,18,0,'entry'),['manual-t1-lightning-beam','manual-t1-fire-lightning'],'t1-arch-gate');
  device(b,'ground',{ ...at(12,5,-4,'basement'), name: '地下终端' });
  guard(b,'guard-ground','ranger','赤砂持盾守卫',at(17,7,-4,'basement'),48,{ ward: 'magic' });
  return 'entry';
}

function windWell(b) {
  // 井口北沿留出终端检修踏板；东侧另设下井坡。
  const shaft = [[10,6,11.4,9],[12.6,6,14,9],[10,9,14,16]], ramp = [22,4,25,16];
  b.surfaces.push(floor('hall',[6,0,26,20],0,[...shaft,ramp]),floor('basement',[6,0,26,20],-4),floor('upper',[18,12,26,20],4));
  b.terrainHoles.push([10,6,14,16],ramp);
  stair(b,'downstairs',ramp,'basement','hall',-4,0);
  terrace(b);
  const start = at(16,14,0,'hall'), landing = at(20,19,4,'upper');
  b.links.push({ id:'updraft',kind:'lift',from:'hall',to:'upper',start,end:landing,landing,requiresMechanism:'wind' });
  prop(b,'wind-turbine','wind-turbine','感风叶轮',start,{ active:false,chargedUntil:null,
    updraft:{ ...start,radius:1.6,height:4,targetSurfaceId:'upper',landing } });
  const descentFrom = at(18.8,15.5,4,'upper'), descentTo = at(16,11,0,'hall');
  prop(b,'upper-return-draft','wind-turbine','下行缓风柱',descentFrom,{
    active:true,chargedUntil:null,descentLanding:descentTo,
  });
  stele(b,'t2-stele',at(15,18,0,'hall'),['manual-t2-wind-gale'],'wind-turbine');
  guard(b,'cellar-sentry','rusher','幽青冲锋兽',at(19,6,-4,'basement'),28);
  guard(b,'guard-basement','ranger','地下巡卫',at(15,5,-4,'basement'),32);
  guard(b,'guard-upper','ranger','重装露台哨兵',at(23.5,22.5,4,'terrace'),68,{ ward:'fall-or-resonance',fallOutKill:true });
  device(b,'upper'); device(b,'basement');
  mist(b,'cellar-east',[17,9,25,18],-4,1);
  return 'hall';
}

function rift(b) {
  // 拆分为三段教学区：① 南岸折跃入安全前庭 -> ② 开演武闸门攒把控/蓄力过载击倒被动靶卫开北闸 -> ③ 断崖居中棱镜折射击倒被动靶卫开终端室。
  b.surfaces.push(
    floor('south-pier',[6,16.4,26,20],0),
    floor('mid-safe',[6,7.5,14.6,12.6],0),
    floor('mid-arena',[14.6,7.5,26,12.6],0),
    floor('stair-bay',[6,0,12.2,7.5],0),
    floor('prism-court',[12.2,0,18.6,7.5],0),
    floor('prism-pedestal',[19.4,0.8,21.8,3.2],0),
    floor('prism-isle',[22.6,3.8,25.8,7.2],0)
  );
  b.terrainHoles.push([6,12.6,26,16.4],[18.6,0,26.0,7.5]);
  b.links.push({id:'rift',kind:'gap',surface:'south-pier',from:'south-pier',to:'mid-safe',requires:'space',minTier:2,
    start:at(12,16.5,0,'south-pier'),end:at(12,11.8,0,'mid-safe')});
  stele(b,'t3-stele',at(12,18.0,0,'south-pier'),['manual-t3-space-blink'],'rift');

  // 段 2：安全缓冲前厅 -> 东侧演武闸门 -> 攒把控与过载破甲教学
  wall(b,'mid-arena-south-shield',[14.4,12.4,26,12.8]);
  wall(b,'mid-split-north',[14.4,7.5,14.8,9.4]);
  wall(b,'mid-split-south',[14.4,11.0,14.8,12.6]);
  gate(b,'t3-arena-gate',at(14.6,10.2,0,'mid-safe'),1,{ yaw: Math.PI / 2, manualOpen: true, openLabel: '开启过载演武闸门' });
  door(b,'arena-pass',at(13.8,10.2,0,'mid-safe'),at(15.4,10.2,0,'mid-arena'),'t3-arena-gate');
  wall(b,'mid-west',[6,7.3,15.6,7.7]); wall(b,'mid-east',[17.6,7.3,26,7.7]);
  gate(b,'t3-overcharge-gate',at(16.6,7.5,0,'mid-arena'),1);
  door(b,'mid-pass',at(16.6,8.2,0,'mid-arena'),at(16.6,6.8,0,'prism-court'),'t3-overcharge-gate');
  stele(b,'t3-mid-stele',at(10.5,10.2,0,'mid-safe'),['manual-t1-lightning-beam','manual-t3-space-blink'],'t3-overcharge-gate');
  guard(b,'maintenance-elite','rusher','裂岩过载卫',at(21.2,10.2,0,'mid-arena'),105,{
    elite:true,ward:'overcharge',waitForGate:fullId('t3-arena-gate'),passiveTarget:true,unlockGateId:fullId('t3-overcharge-gate'),
  });

  // 段 3：断层居中棱镜折射击倒被动靶卫 -> 开启封锁栅门后点亮唯一通关终端
  wall(b,'prism-wall-north',[12.0,0,12.4,5.0]); wall(b,'prism-wall-south',[12.0,6.6,12.4,7.5]);
  wall(b,'prism-baffle',[22.0,4.0,22.4,7.4]);
  gate(b,'t3-prism-gate',at(12.2,5.8,0,'prism-court'),1,{ yaw: Math.PI / 2 });
  door(b,'prism-pass',at(12.8,5.8,0,'prism-court'),at(11.6,5.8,0,'stair-bay'),'t3-prism-gate');
  stele(b,'t3-prism-stele',at(14.8,4.4,0,'prism-court'),['manual-t1-lightning-beam'],'t3-prism-gate');
  prism(b,at(20.6,2.0,0,'prism-pedestal'));
  guard(b,'guard-ground','ranger','棱镜对岸守卫',at(24.2,5.6,0,'prism-isle'),6,{
    ward:'magic',prismTarget:true,passiveTarget:true,unlockGateId:fullId('t3-prism-gate'),
  });

  device(b,'ground',{ ...at(9.2,3.6,0,'stair-bay'), name: '维护终端' });
  return 'south-pier';
}

function shadowCourt(b) {
  const down = [22,2,25,8];
  b.surfaces.push(floor('south-hall',[6,13,26,20],0),floor('bridge-span',[10,10,14,13],0),floor('hall',[6,0,26,10],0,[down]));
  b.terrainHoles.push([6,10,26,13],down);
  wall(b,'bridge-west',[6,12.4,11,12.8]); wall(b,'bridge-east',[13,12.4,26,12.8]);
  gate(b,'t4-bridge-gate',at(12,12.6,0,'bridge-span'),1);
  door(b,'bridge-head',at(12,13.3,0,'south-hall'),at(12,12.6,0,'bridge-span'),'t4-bridge-gate');
  device(b,'ground',{ lockedBy:'t4-left-pad' });
  prop(b,'t4-left-pad','plant-pad','古木重力压板',at(14.5,14.5,0,'south-hall'),{ trigger:'plant-decoy',unlockGateId:fullId('t4-bridge-gate') });
  stele(b,'t4-plant-stele',at(15,16.5,0,'south-hall'),['manual-t4-plant-totem'],'t4-bridge-gate');
  // 暗影核心下移至封锁铁栅门 t4-shadow-gate (16,15) 正西前方，站于门前即可直接穿障击破。
  b.surfaces.push(floor('basement',[6,0,16,20],-4),floor('cellar-east',[16,0,26,20],-4));
  stair(b,'downstairs',down,'cellar-east','hall',-4,0);
  wall(b,'iron-grille',[15.8,0,16.2,14],-4,0); wall(b,'iron-grille-south',[15.8,16,16.2,20],-4,0);
  gate(b,'t4-shadow-gate',at(16,15,-4,'cellar-east'),1,{ yaw: Math.PI / 2 });
  door(b,'grille-door',at(16.6,15,-4,'cellar-east'),at(15.4,15,-4,'basement'),'t4-shadow-gate');
  prop(b,'shadow-core','shadow-core','暗影核心',at(14.4,15,-4,'basement'),{ hp:12,maxHp:12,unlockGateId:fullId('t4-shadow-gate') });
  stele(b,'t4-shadow-stele',at(18.5,13.4,-4,'cellar-east'),['manual-t4-shadow-pierce'],'t4-shadow-gate');
  device(b,'basement');
  return 'south-hall';
}

const sevenManuals = ['manual-t5-resonance-nova','manual-t2-wind-gale','manual-t2-ice-lance','manual-t1-lightning-beam',
  'manual-t3-space-blink','manual-t4-plant-totem','manual-t4-shadow-pierce'];
function starCore(b) {
  const up = [7,11,10,18], down = [22,11,25,18], shaft = [14,13,18,15];
  b.surfaces.push(floor('entry',[6,10,26,20],0,[down,shaft]),floor('hall',[6,0,26,10],0),
    floor('upper',[6,0,26,20],4,[up,shaft]),floor('cellar-entry',[6,10,26,20],-4),floor('basement',[6,0,26,10],-4));
  b.terrainHoles.push(shaft);
  terrace(b);
  stair(b,'upstairs',up,'upper','entry',4,0);
  stair(b,'downstairs',down,'cellar-entry','entry',-4,0);
  for (const [node,z,y,approach,room] of [['ground',0,10,'entry','hall'],['basement',-4,10,'cellar-entry','basement'],['upper',4,20,'upper','terrace']]) {
    const id = 't5-gate-'+node, direction = z===4 ? 1 : -1;
    wall(b,id+'-west',[6,y-.2,15,y+.2],z,z+4); wall(b,id+'-east',[17,y-.2,26,y+.2],z,z+4);
    gate(b,id,at(16,y,z,approach),1,{ requiresResonance:true });
    door(b,'pass-'+node,at(16,y-direction*.6,z,approach),at(16,y+direction*.6,z,room),id);
    stele(b,'t5-stele-'+node,at(19,y-direction*2,z,approach),[...sevenManuals],id);
    const point = z===4 ? at(21,23,z,room) : at(17,6,z,room);
    guard(b,'guard-'+node,'ranger','紫晶核心精卫',point,56,{ elite:true,ward:'magic' });
    device(b,node);
  }
  return 'entry';
}

const layouts = { T1:checkpoint,T2:windWell,T3:rift,T4:shadowCourt,T5:starCore };
export function trialCourtyardBlueprint(variant) {
  if (!Object.hasOwn(layouts,variant)) throw new Error('未知试炼庭院：'+variant);
  const b = { theme:variant,name:names[variant],bounds:[5,-1,27,27],spawn:at(16,29,0,'terrain'),
    surfaces:[],walls:[],links:[],anchors:[],terrainHoles:[],mistZones:[],decors:[] };
  perimeter(b,true);
  const entry = layouts[variant](b);
  door(b,'front-door',at(16,19.5,0,entry),at(16,20.6,0,'terrain'));
  return b;
}
