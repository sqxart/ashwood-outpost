// Structure coordinates use x/y on the horizontal plane and absolute z for height.
// Geometry, locomotion, rays, generation and rendering consume this same description.
/** 按试炼主题生成建筑，保留三处设备的固定锚点。 */
export function outpostBlueprint({ variant = 'outpost', upper = true, basement = true, rearExit = true } = {}) {
  if(variant==='T1'){upper=true;basement=false;rearExit=false;}
  if(variant==='T2'){upper=true;basement=true;rearExit=false;}
  if(variant==='T3'){upper=true;basement=true;rearExit=true;}
  const theme=['T1','T2','T3','T4','T5'].includes(variant)?variant:'outpost';
  const surfaces = [], walls = [], links = [], anchors = [], decors = [], mistZones = [];
  const rect = (x1,y1,x2,y2) => [x1,y1,x2,y2];
  const floor = (id,label,layer,z,area,holes=[]) => surfaces.push({id,label,layer,z,rect:area,holes,walkable:true});
  const wall = (id,area,z1,z2,kind='wall') => walls.push({id,rect:area,z1,z2,kind});
  const stair = (id,label,area,z1,z2,from,to) => {
    surfaces.push({id,label,layer:'stairs',rect:area,z:z1,zEnd:z2,axis:'y',holes:[],walkable:true});
    links.push({id,from,to,surface:id,start:{x:(area[0]+area[2])/2,y:area[1],z:z1},end:{x:(area[0]+area[2])/2,y:area[3],z:z2}});
  };
  const upHole=rect(7,4,10,16), downHole=rect(22,4,25,16), exitHole=rect(30,8,34,20);
  floor('hall','前哨大厅','ground',0,rect(6,0,26,20),basement?[downHole]:[]);
  if(upper){
    floor('upper','二层观察室','upper',4,rect(6,0,26,20),[upHole]);
    floor('terrace','二层露台','upper',4,rect(12,20,26,26));
    stair('upstairs','西侧楼梯 · 大厅 ↔ 二层',upHole,4,0,'upper','hall');
    surfaces.push({id:'roof',label:'主楼屋顶',layer:'roof',z:8,rect:rect(6,0,26,20),holes:[],walkable:false});
    wall('terrace-west',rect(11.8,20,12.2,26),4,4.65,'rail');
    wall('terrace-east',rect(25.8,20,26.2,26),4,4.65,'rail');
    wall('terrace-south',rect(12,25.8,26,26.2),4,4.65,'rail');
  }else surfaces.push({id:'roof',label:'主楼屋顶',layer:'roof',z:4,rect:rect(6,0,26,20),holes:[],walkable:false});
  if(basement){
    floor('basement','地下设备间','basement',-4,rect(6,0,26,20));
    stair('downstairs','东侧楼梯 · 大厅 ↔ 地下',downHole,-4,0,'basement','hall');
    if(rearExit){
      floor('tunnel','地下出口走廊','basement',-4,rect(26,4,34,8));
      stair('exit-stairs','野外出口坡道',exitHole,-4,0,'tunnel','terrain');
      wall('tunnel-north',rect(26,3.8,34,4.2),-4,0);
      wall('tunnel-east',rect(33.8,4,34.2,8),-4,0);
      wall('tunnel-south',rect(26,7.8,30,8.2),-4,0);
      wall('exit-west',rect(29.8,8,30.2,20),-4,0);
      wall('exit-east',rect(33.8,8,34.2,20),-4,0);
    }
  }
  for(const [layer,z] of [['ground',0],...(upper?[['upper',4]]:[]),...(basement?[['basement',-4]]:[])]){
    wall(`${layer}-north`,rect(5.8,-.2,26.2,.2),z,z+3.95);
    wall(`${layer}-west`,rect(5.8,0,6.2,20),z,z+3.95);
    const door=layer==='upper'?[17,21]:[14,18];
    if(layer==='basement')wall(`${layer}-south`,rect(6,19.8,26,20.2),z,z+3.95);
    else {wall(`${layer}-south-left`,rect(6,19.8,door[0],20.2),z,z+3.95);wall(`${layer}-south-right`,rect(door[1],19.8,26,20.2),z,z+3.95);wall(`${layer}-lintel`,rect(door[0],19.8,door[1],20.2),z+2.5,z+3.95);}
    if(layer==='basement'&&rearExit){wall('basement-east-a',rect(25.8,0,26.2,4),z,0);wall('basement-east-b',rect(25.8,8,26.2,20),z,0);}
    else {
      wall(`${layer}-east-a`,rect(25.8,0,26.2,7),z,z+3.95);
      wall(`${layer}-east-b`,rect(25.8,12,26.2,20),z,z+3.95);
      wall(`${layer}-window-sill`,rect(25.8,7,26.2,12),z,z+.55);
      wall(`${layer}-window-top`,rect(25.8,7,26.2,12),z+2.5,z+3.95);
    }
    anchors.push({id:`crate-${layer}`,kind:'crate',name:'补给木箱',x:16,y:10,z,surfaceId:layer==='ground'?'hall':layer,layer,hp:18,maxHp:18});
    anchors.push({id:`device-${layer}`,kind:'beacon',name:layer==='basement'?'地下供能器':layer==='upper'?'露台中继器':'大厅终端',x:layer==='upper'?24:12,y:layer==='upper'?23:5,z,surfaceId:layer==='ground'?'hall':layer==='upper'?'terrace':layer,layer,active:false});
    anchors.push({id:`guard-${layer}`,kind:layer==='basement'?'rusher':'ranger',name:layer==='basement'?'地下巡卫':layer==='upper'?'露台哨兵':'大厅守卫',x:layer==='upper'?22:18,y:layer==='upper'?23:7,z,surfaceId:layer==='ground'?'hall':layer==='upper'?'terrace':layer,layer,hp:32,maxHp:32,homeX:layer==='upper'?22:18,homeY:layer==='upper'?23:7,homeZ:z,homeSurfaceId:layer==='ground'?'hall':layer==='upper'?'terrace':layer,cooldown:2,windup:0,rush:0,stunUntil:0,burnUntil:0});
  }
  links.push({id:'front-door',kind:'door',from:'hall',to:'terrain',start:{x:16,y:19.4,z:0},end:{x:16,y:20.6,z:0}});
  anchors.push({id:'crate-yard',kind:'crate',name:'露台下方木箱',x:19,y:33,z:0,surfaceId:'terrain',layer:'ground',hp:18,maxHp:18});
  if(upper)anchors.push({id:'crate-balcony',kind:'crate',name:'露台边缘木箱',x:20,y:25.4,z:4,surfaceId:'terrace',layer:'upper',hp:18,maxHp:18});
  if(upper)links.push({id:'terrace-door',kind:'door',from:'upper',to:'terrace',start:{x:19,y:19.4,z:4},end:{x:19,y:20.6,z:4}});
  if(basement&&rearExit)links.push({id:'tunnel-door',kind:'door',from:'basement',to:'tunnel',start:{x:25.4,y:6,z:-4},end:{x:26.6,y:6,z:-4}});
  // 隔墙保留两端通道，设备前方和楼梯出口始终可通行。
  if(theme==='T1'){
    Object.assign(anchors.find(a=>a.id==='guard-ground'),{name:'赤砂持盾守卫',hp:48,maxHp:48,ward:'magic'});
    anchors.find(a=>a.id==='device-ground').trialGate='T1';
    wall('sand-ruin-a',rect(10,11,14,11.5),0,1.6,'ruin');
    wall('sand-ruin-b',rect(18,13,21,13.5),0,1.1,'ruin');
    for(const [i,x,y,kind] of [[0,14,14,'crate'],[1,18,15,'crate'],[2,20,10,'barrel'],[3,12,9,'barrel']])anchors.push({id:`sand-${i}`,kind,name:kind==='crate'?'破障木箱':'赤砂易燃罐',x,y,z:0,surfaceId:'hall',layer:'ground',hp:kind==='crate'?18:9,maxHp:kind==='crate'?18:9});
  }else if(theme==='T2'){
    // 调整归位点使守卫停在开放边缘，同时保留中继器的固定坐标。
    Object.assign(anchors.find(a=>a.id==='guard-upper'),{name:'重装露台哨兵',hp:68,maxHp:68,ward:'fall-or-resonance',x:23.5,y:22.5,homeX:23.5,homeY:22.5});
    Object.assign(anchors.find(a=>a.id==='guard-basement'),{hp:52,maxHp:52,ward:'magic'});
    // 露台东、南侧开放推落；地下中央隔墙两端分别连通双走廊。
    for(let i=walls.length-1;i>=0;i--)if(['terrace-east','terrace-south'].includes(walls[i].id))walls.splice(i,1);
    wall('cellar-divider',rect(15,8,15.5,16),-4,-.1);
    for(const [i,x,y] of [[0,12,12],[1,19,14]])anchors.push({id:`cellar-barrel-${i}`,kind:'barrel',name:'地窖易燃罐',x,y,z:-4,surfaceId:'basement',layer:'basement',hp:9,maxHp:9});
    anchors.push({...anchors.find(a=>a.id==='guard-basement'),id:'cellar-sentry',kind:'ranger',name:'幽青哨兵',x:19,y:12,homeX:19,homeY:12});
  }else if(theme==='T3'){
    wall('maintenance-pillar',rect(11.5,12,13,13.5),0,7.5,'pillar');
    wall('maintenance-pillar-east',rect(19,12,20.5,13.5),0,7.5,'pillar');
    anchors.push({...anchors.find(a=>a.id==='guard-ground'),id:'maintenance-elite',kind:'rusher',name:'精锐裂岩守卫',elite:true,x:19,y:15,homeX:19,homeY:15,hp:125,maxHp:125,ward:'overcharge'});
    anchors.find(a=>a.id==='device-ground').trialGate='T3';
  }else if(theme==='T4'){
    // 古木庭保留外环通道，中庭天窗提供跨层瞄准与折射空间。
    surfaces.find(s=>s.id==='upper').holes.push(rect(14,7,21,15));
    surfaces.find(s=>s.id==='roof').holes.push(rect(11,5,23,17));
    wall('ancient-root-west',rect(10,8,11,11),0,2.2,'pillar');
    wall('ancient-root-east',rect(21,12,22,15),0,2.2,'pillar');
    for(const [layer,name] of [['ground','古木压板终端'],['upper','棱镜折射节点'],['basement','暗影根脉核心']])anchors.find(a=>a.id===`device-${layer}`).name=name;
    anchors.find(a=>a.id==='device-ground').trigger='plant-decoy';
    anchors.push({...anchors.find(a=>a.id==='guard-ground'),id:'prism-guard',name:'棱镜庭守卫',x:19,y:16,homeX:19,homeY:16,hp:90,maxHp:90,ward:'magic'});
  }else if(theme==='T5'){
    // 核心的双天桥围绕竖井布置；入口和两端交通始终保持连通。
    surfaces.find(s=>s.id==='upper').holes.push(rect(12,7,21,14));
    surfaces.find(s=>s.id==='hall').holes.push(rect(14,8,20,13));
    surfaces.find(s=>s.id==='roof').holes.push(rect(12,7,21,14));
    floor('core-bridge','核心跨井桥','ground',0,rect(14,10,20,11.5));
    for(const [i,x,y,z,surfaceId,layer] of [[0,20,16,0,'hall','ground'],[1,20,17,4,'upper','upper'],[2,18,12,-4,'basement','basement']])anchors.push({...anchors.find(a=>a.id==='guard-ground'),id:`core-elite-${i}`,name:'紫晶核心精卫',elite:true,x,y,z,surfaceId,layer,homeX:x,homeY:y,homeZ:z,homeSurfaceId:surfaceId,hp:145,maxHp:145,ward:'magic'});
    for(const a of anchors.filter(a=>a.kind==='beacon'))a.name={ground:'中层协同终端',upper:'高层防线中继',basement:'深层维护核心'}[a.layer];
  }
  // 雾区避开出生点和正门，各主题保留自己的战术盲区。
  // 普通雾只遮蔽视野，高危雾显式声明侵蚀强度。
  const mist=(id,label,area,z=0,extra={})=>mistZones.push({id,label,rect:area,z,layer:z<-2?'basement':z>2?'upper':'ground',corrosive:false,severity:0,...extra});
  if(theme==='T1'){mist('sand-west','断墙沙尘',rect(7,6,11,10));mist('sand-north','北墙扬沙',rect(13,1,21,4));}
  else if(theme==='T2')mist('cellar-east','沉降寒雾',rect(17,9,25,18),-4,{corrosive:true,severity:1});
  else if(theme==='T3'){mist('exhaust-west','维护站废气',rect(7,2,11,8),0,{corrosive:true,severity:1});mist('cellar-northwest','地下废气',rect(7,1,14,7),-4,{corrosive:true,severity:1});}
  else if(theme==='T4')mist('ancient-west','古木幽雾',rect(7,7,13,15),0,{corrosive:true,severity:1});
  else if(theme==='T5'){mist('abyss-vortex','紫晶深渊雾涡',rect(9,5,23,17),-4,{corrosive:true,severity:2});mist('core-mist','核心逸雾',rect(7,2,12,6),0,{corrosive:true,severity:2});}
  else{mist('woodland-east','林间低洼瘴雾',rect(36,10,44,19));if(basement)mist('cellar-northwest','地下瘴雾',rect(7,1,14,7),-4,{corrosive:true,severity:2});}
  // 纯视觉装饰不加入墙体和表面，门口、设备与楼梯路线保持原样。
  const decor=(kind,x,y,z,height=2)=>decors.push({id:`decor-${decors.length}`,kind,x,y,z,height});
  if(theme==='T1'){
    for(const x of [12.5,19.5])decor('brazier',x,22,0,2.4);
    for(const x of [5.4,26.6])for(const y of [1,19])decor('buttress',x,y,0,4.6);
    for(const [x,y,z] of [[11,11.25,1.6],[13,11.25,1.6],[19,13.25,1.1]])decor('rubble',x,y,z,.35);
  }else if(theme==='T2'){
    if(basement)for(const x of [7,25])for(const y of [2,18])decor('crystal',x,y,-4,2.2);
    if(upper)for(const x of [12.7,25.3])decor('crystal',x,25.4,4,1.5);
    for(const x of [13,19])decor('monolith',x,20.5,0,2.8);
  }else if(theme==='T3'){
    for(const x of [11.2,20.8])decor('conduit',x,12.7,0,7.5);
    for(const x of [5.5,26.5])for(const y of [4,16])decor('conduit',x,y,0,7.6);
    for(const x of [12.5,19.5])decor('spire',x,22,0,3.1);
    decor('spire',16,10,upper?8:4,4.2);
  }else if(theme==='T4'){
    for(const [x,y] of [[10.5,9.5],[21.5,13.5]])decor('ancient-tree',x,y,0,6.6);
    decor('pressure-plate',12,5,0,.16);
    for(const [x,y,z] of [[19,17,4],[11,15,-4],[22,5,0]])decor('prism',x,y,z,2.8);
  }else if(theme==='T5'){
    decor('core',17,9,-4,9);
    for(const x of [11,23])for(const y of [4,17])decor('conduit',x,y,-4,11);
    for(const [x,y,z] of [[19,24,4],[10,14,-4]])decor('spire',x,y,z,3.5);
  }else{
    for(const x of [12.5,19.5])decor('lantern',x,21.5,0,2.5);
    decor('lantern',16,10,upper?8:4,2.1);
  }
  return {theme,name:({T1:'断墙哨卡',T2:'沉降地窖',T3:'前哨维护站',T4:'古木棱镜庭',T5:'深层维护核心'})[theme]||'前哨主楼',bounds:[5,-1,35,27],surfaces,walls,links,anchors,decors,mistZones,terrainHoles:basement?[downHole,...(rearExit?[exitHole]:[])]:[],spawn:{x:16,y:29,z:0,surfaceId:'terrain',layer:'ground'}};
}

/**
 * 生成区域行动的低矮开放营地；南北通道连接野外，仅提供补给木箱。
 * @param {object} [options] 营地配置。
 * @param {string} [options.theme='outpost'] 营地主题。
 * @returns {object} 不含信标和敌兵的营地蓝图。
 */
export function fieldCampBlueprint({ theme = 'outpost' } = {}) {
  return {
    theme,
    name: '灰林前哨营地',
    bounds: [9, 21, 23, 31],
    surfaces: [
      { id: 'camp-pad', label: '灰林前哨营地', layer: 'ground', z: 0, rect: [10, 22, 22, 28], holes: [], walkable: true },
    ],
    // 南北围栏均留出四米宽的入口，不在出生点与营地之间设置阻挡。
    walls: [
      { id: 'camp-north-w', rect: [9.8, 21.8, 14, 22.2], z1: 0, z2: 1.25, kind: 'ruin' },
      { id: 'camp-north-e', rect: [18, 21.8, 22.2, 22.2], z1: 0, z2: 1.25, kind: 'ruin' },
      { id: 'camp-west', rect: [9.8, 22, 10.2, 26], z1: 0, z2: 1.25, kind: 'ruin' },
      { id: 'camp-east', rect: [21.8, 22, 22.2, 26], z1: 0, z2: 1.25, kind: 'ruin' },
      { id: 'camp-south-w', rect: [10, 27.8, 14, 28.2], z1: 0, z2: 0.65, kind: 'rail' },
      { id: 'camp-south-e', rect: [18, 27.8, 22, 28.2], z1: 0, z2: 0.65, kind: 'rail' },
    ],
    links: [
      { id: 'camp-south-door', kind: 'door', from: 'camp-pad', to: 'terrain', start: { x: 16, y: 27.4, z: 0 }, end: { x: 16, y: 28.6, z: 0 } },
      { id: 'camp-north-door', kind: 'door', from: 'camp-pad', to: 'terrain', start: { x: 16, y: 22.6, z: 0 }, end: { x: 16, y: 21.4, z: 0 } },
    ],
    anchors: [
      { id: 'camp-crate-west', kind: 'crate', name: '前哨补给箱', x: 12.2, y: 24.5, z: 0, surfaceId: 'camp-pad', layer: 'ground', hp: 18, maxHp: 18 },
      { id: 'camp-crate-east', kind: 'crate', name: '前哨补给箱', x: 19.8, y: 24.5, z: 0, surfaceId: 'camp-pad', layer: 'ground', hp: 18, maxHp: 18 },
    ],
    decors: [
      { id: 'decor-0', kind: 'brazier', x: 13.8, y: 27.2, z: 0, height: 2.2 },
      { id: 'decor-1', kind: 'brazier', x: 18.2, y: 27.2, z: 0, height: 2.2 },
      { id: 'decor-2', kind: 'lantern', x: 13.8, y: 22.4, z: 0, height: 2.5 },
      { id: 'decor-3', kind: 'lantern', x: 18.2, y: 22.4, z: 0, height: 2.5 },
      { id: 'decor-4', kind: 'monolith', x: 16, y: 24.5, z: 0, height: 2.4 },
    ],
    mistZones: [],
    terrainHoles: [],
    spawn: { x: 16, y: 29, z: 0, surfaceId: 'terrain', layer: 'ground' },
  };
}

const landmarkNames={
  watchtower:'远古瞭望烽火塔','outpost-waystation':'断桥石驿','prism-ring':'野生折射棱镜阵',
  'sunken-well':'沉陷古井庭院','ruined-bastion':'前哨残垣基座',
};

/** 地标使用局部坐标建造，平移时由 placeStructure 统一分配实体和表面编号。 */
function landmarkBlueprint(theme){
  const tower=theme==='watchtower',size=tower?14:10;
  const plan={theme,name:landmarkNames[theme],bounds:[0,0,size,size],surfaces:[],links:[],walls:[],anchors:[],
    terrainHoles:[],decors:[],spawn:{x:size/2,y:size+.8,z:0,surfaceId:'terrain',layer:'ground'}};
  const layer=z=>z<0?'basement':z>0?'upper':'ground';
  function floor(id,label,z,rect,holes=[]){plan.surfaces.push({id,label,z,rect,holes,layer:layer(z),walkable:true});}
  function stair(id,label,rect,z,zEnd,from,to){
    const x=(rect[0]+rect[2])/2;
    plan.surfaces.push({id,label,z,zEnd,rect,axis:'y',layer:'stairs',holes:[],walkable:true});
    plan.links.push({id,kind:'stair',surface:id,from,to,start:{x,y:rect[1],z},end:{x,y:rect[3],z:zEnd}});
  }
  function wall(rect,z1,z2,kind){plan.walls.push({id:'wall-'+plan.walls.length,rect,z1,z2,kind});}
  function prop(id,kind,name,x,y,z,surfaceId,extra={}){
    plan.anchors.push({id,kind,name,x,y,z,surfaceId,layer:layer(z),...extra});
  }
  function guard(id,x,y,z,surfaceId){
    prop(id,'ranger',tower?'塔楼哨兵':'前哨守卫',x,y,z,surfaceId,
      {hp:48,maxHp:48,homeX:x,homeY:y,homeZ:z,homeSurfaceId:surfaceId,cooldown:2,windup:0,rush:0});
  }
  function crate(x,y,z,surface){prop('crate','crate','补给木箱',x,y,z,surface,{hp:18,maxHp:18});}
  const well=theme==='sunken-well',opening=[2,2,8,8];
  floor('court',tower?'塔下前室':plan.name,0,[0,0,size,size],well?[opening]:[]);
  plan.links.push({id:'door',kind:'door',from:'court',to:'terrain',start:{x:size/2,y:size-.6,z:0},end:plan.spawn});
  if(tower){
    const west=[2,2,4.5,11],east=[9.5,2,12,11];
    floor('lookout','中层瞭望台',4,[0,0,14,14],[west]);
    floor('beacon-deck','顶层烽火台',8,[0,0,14,14],[east]);
    stair('west-stairs','前室石阶',west,4,0,'lookout','court');
    stair('east-stairs','烽火石阶',east,4,8,'lookout','beacon-deck');
    for(const r of [[0,0,.35,14],[13.65,0,14,14],[0,0,14,.35],[0,13.65,5,14],[9,13.65,14,14]])wall(r,0,3.85,'wall');
    wall([5,13.65,9,14],2.7,3.85,'wall');
    for(const z of [4,8])for(const r of [[0,0,.25,14],[13.75,0,14,14],[0,0,14,.25],[0,13.75,14,14]])wall(r,z,z+.58,'rail');
    prop('beacon','beacon',plan.name,7,6,8,'beacon-deck',{watchtowerBeacon:true,active:false});
    guard('west-sentry',2,7,8,'beacon-deck');guard('east-sentry',11,12.5,8,'beacon-deck');
    crate(4,3,8,'beacon-deck');
  }else if(theme==='outpost-waystation'){
    floor('perch','断桥望台',2,[1,0,9,4]);stair('stairs','驿站石阶',[2,4,4,9],2,0,'perch','court');
    wall([0,9.6,3.3,10],0,2.8,'ruin');wall([6.7,9.6,10,10],0,2.8,'ruin');wall([3.3,9.6,6.7,10],2.25,2.8,'wall');
    plan.decors.push({id:'brazier',kind:'brazier',x:8,y:6,z:0,height:1.6});
    crate(7,2,2,'perch');guard('sentry',5,5,0,'court');
  }else if(theme==='prism-ring'){
    for(const r of [[1,2,1.4,7],[8.6,3,9,8],[2,1,7,1.4],[2,8.6,4.2,9],[6.6,8.6,8,9]])wall(r,0,.85,'ruin');
    prop('prism','refract-prism','折射棱镜',5,5,0,'court');
    for(const x of [2.5,7.5])prop('barrel-'+x,'barrel','易燃罐',x,4,0,'court',{hp:9,maxHp:9});
    guard('sentry',6,7,0,'court');
  }else if(well){
    plan.terrainHoles.push(opening);
    floor('pool','井底清泉',-2.5,opening);
    stair('stairs','井沿石阶',[2.5,2.75,4.5,8],-2.5,0,'pool','court');
    prop('spring','gale-rift','井底微光清泉',6,4,-2.5,'pool',{poiKind:'glimmer-spring',radius:2.5});
  }else{
    for(const [x,y,h] of [[1,1,3],[8,1,1.6],[1,8,2.1],[8,8,3.6]])wall([x,y,x+1,y+1],0,h,'pillar');
    wall([1,3,1.5,7],0,1.45,'ruin');wall([4,1,8,1.5],0,1.75,'ruin');
    prop('anvil','beacon','野战铁砧',5,4,0,'court',{poiKind:'field-anvil',active:false});crate(7,7,0,'court');
  }
  return plan;
}
export function watchtowerBlueprint(id,x,y){return placeStructure(landmarkBlueprint('watchtower'),{id,x,y});}
export function settlementBlueprint(theme,id,x,y){return placeStructure(landmarkBlueprint(theme),{id,x,y});}

/** 放置蓝图，并同步平移表面、锚点和主题。 */
export function placeStructure(blueprint,{id='outpost',x=0,y=0,z=0}={}) {
  const round=n=>Math.round(n*1e6)/1e6;
  const key=s=>s==='terrain'?s:`${id}:${s}`;
  const point=p=>({...p,x:round(p.x+x),y:round(p.y+y),z:round((p.z??0)+z),surfaceId:p.surfaceId?key(p.surfaceId):undefined});
  const area=r=>[round(r[0]+x),round(r[1]+y),round(r[2]+x),round(r[3]+y)];
  const placed={id,theme:blueprint.theme,name:blueprint.name,bounds:area(blueprint.bounds),surfaces:blueprint.surfaces.map(s=>({...s,id:key(s.id),rect:area(s.rect),holes:(s.holes||[]).map(area),z:round(s.z+z),...(s.zEnd!==undefined?{zEnd:round(s.zEnd+z)}:{})})),walls:blueprint.walls.map(w=>({...w,id:key(w.id),rect:area(w.rect),z1:round(w.z1+z),z2:round(w.z2+z)})),links:blueprint.links.map(l=>({...l,id:key(l.id),from:key(l.from),to:key(l.to),surface:key(l.surface),start:point(l.start),end:point(l.end),...(l.landing?{landing:point(l.landing)}:{})})),anchors:blueprint.anchors.map(a=>({...point(a),id:key(a.id),homeX:a.homeX===undefined?undefined:round(a.homeX+x),homeY:a.homeY===undefined?undefined:round(a.homeY+y),homeZ:a.homeZ===undefined?undefined:round(a.homeZ+z),homeSurfaceId:a.homeSurfaceId?key(a.homeSurfaceId):undefined,...(a.targetNodeId?{targetNodeId:key(a.targetNodeId)}:{}),...(a.lockedBy?{lockedBy:key(a.lockedBy)}:{}),...(a.updraft?{updraft:{...point(a.updraft),targetSurfaceId:key(a.updraft.targetSurfaceId??a.updraft.landing.surfaceId),landing:point(a.updraft.landing)}}:{}),...(a.descentLanding?{descentLanding:point(a.descentLanding)}:{})})),terrainHoles:(blueprint.terrainHoles||[]).map(area),spawn:point(blueprint.spawn)};
  placed.decors=(blueprint.decors||[]).map(d=>({...point(d),id:key(d.id)}));
  placed.mistZones=(blueprint.mistZones||[]).map(m=>({...m,id:key(m.id),rect:area(m.rect),z:round(m.z+z)}));
  if(blueprint.ports)placed.ports=blueprint.ports.map(p=>({...point(p),id:key(p.id)}));
  validateStructure(placed);return placed;
}
export function validateStructure(s){
  const ids=new Set(s.surfaces.map(v=>v.id));ids.add('terrain');
  if(ids.size!==s.surfaces.length+1)throw new Error('重复的表面 ID');
  for(const f of s.surfaces){if(!f.rect.every(Number.isFinite)||f.rect[0]>=f.rect[2]||f.rect[1]>=f.rect[3]||!Number.isFinite(f.z)||f.zEnd!==undefined&&(!Number.isFinite(f.zEnd)||!['x','y'].includes(f.axis)))throw new Error('无效的结构表面');}
  for(const l of s.links){
    if(!ids.has(l.from)||!ids.has(l.to)||!['door','lift'].includes(l.kind)&&!ids.has(l.surface))throw new Error('连接引用了不存在的表面');
    if(l.kind==='lift'){
      const p=l.landing,f=s.surfaces.find(f=>f.id===p?.surfaceId);
      if(!p||!ids.has(p.surfaceId)||p.surfaceId!==l.to||![p.x,p.y,p.z,l.start?.x,l.start?.y,l.start?.z,l.end?.x,l.end?.y,l.end?.z].every(Number.isFinite))throw new Error('升降连接必须指定合法落点');
      const from=s.surfaces.find(f=>f.id===l.from),height=(f,p)=>f?f.z+(f.zEnd===undefined?0:(f.zEnd-f.z)*(f.axis==='x'?(p.x-f.rect[0])/(f.rect[2]-f.rect[0]):(p.y-f.rect[1])/(f.rect[3]-f.rect[1]))):0;
      const solid=(f,p)=>!f||f.walkable!==false&&p.x>=f.rect[0]&&p.x<=f.rect[2]&&p.y>=f.rect[1]&&p.y<=f.rect[3]&&!(f.holes||[]).some(h=>p.x>=h[0]&&p.x<=h[2]&&p.y>=h[1]&&p.y<=h[3]);
      if(!solid(from,l.start)||!solid(f,p)||Math.abs(height(from,l.start)-l.start.z)>.01||Math.abs(height(f,p)-p.z)>.01||Math.abs(p.z-l.end.z)>.01||p.z<=l.start.z)throw new Error('升降起点与实心落点高度不匹配');
      continue;
    }
    for(const [name,p] of [[l.from,l.start],[l.to,l.end]]){
      const f=s.surfaces.find(f=>f.id===name);
      if(f&&(Math.abs(f.z-p.z)>.01||p.x<f.rect[0]||p.x>f.rect[2]||p.y<f.rect[1]||p.y>f.rect[3]))throw new Error('楼梯端点必须接到同高的落脚表面');
      if(name==='terrain'&&Math.abs(p.z)>.01)throw new Error('野外出口必须与地面同高');
    }
  }
  return true;
}
