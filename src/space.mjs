import { terrainAt,seedNumber } from './generator.mjs';
import { isSolidObstacleKind, isVisionHiddenKind } from './entity-kinds.mjs';

export const inside=(p,r,margin=0)=>p.x>=r[0]+margin&&p.x<=r[2]-margin&&p.y>=r[1]+margin&&p.y<=r[3]-margin;
export const heightAt=(s,x,y)=>s.zEnd===undefined?s.z:s.z+(s.zEnd-s.z)*(s.axis==='x'?(x-s.rect[0])/(s.rect[2]-s.rect[0]):(y-s.rect[1])/(s.rect[3]-s.rect[1]));
// 区块更换结构数组后自动重建；原地编辑结构须显式使缓存失效。
const geometryCache=new WeakMap();
const CELL=4;
// 半米坐标和四米网格均使用整数对；超出双 16 位范围时保留完整坐标。
function gridKey(x,y){
  return x>=-32768&&x<=32767&&y>=-32768&&y<=32767
    ? (x+32768)*65536+(y+32768) : `${x},${y}`;
}
/** 将水平矩形转换为包含两端边界的网格范围。 */
function cellRange(x1,y1,x2,y2){return [Math.floor(x1/CELL),Math.floor(y1/CELL),Math.floor(x2/CELL),Math.floor(y2/CELL)];}
/** 按原表索引写入所有相交网格，保留同格元素的原有顺序。 */
function indexRect(buckets,rect,entry){
  const [x1,y1,x2,y2]=cellRange(...rect);
  for(let x=x1;x<=x2;x++)for(let y=y1;y<=y2;y++){
    const key=gridKey(x,y);
    if(!buckets.has(key))buckets.set(key,[]);
    buckets.get(key).push(entry);
  }
}
/** 跨格候选去重后按原表排序，保持支撑面顺序和等距碰撞的优先级。 */
function candidates(items,buckets,[x1,y1,x2,y2]){
  if(x1===x2&&y1===y2)return (buckets.get(gridKey(x1,y1))||[]).map(index=>items[index]);
  const indices=new Set();
  for(let x=x1;x<=x2;x++)for(let y=y1;y<=y2;y++)for(const index of buckets.get(gridKey(x,y))||[])indices.add(index);
  return [...indices].sort((a,b)=>a-b).map(index=>items[index]);
}
/** 碰撞只取真假值，可命中即停，无须去重、排序或构造候选数组。 */
function anyInCells(items,buckets,[x1,y1,x2,y2],test){
  for(let x=x1;x<=x2;x++)for(let y=y1;y<=y2;y++){
    const indices=buckets.get(gridKey(x,y));
    if(indices)for(const index of indices)if(test(items[index]))return true;
  }
  return false;
}
/** 以结构数组引用缓存完整几何及四米网格索引。 */
function geometry(space){
  const structures=space.structures;let value=geometryCache.get(structures);
  if(!value){
    value={surfaces:[],walls:[],links:[],stairs:[],terrainHoles:[],surfaceBuckets:new Map(),wallBuckets:new Map(),groundBuckets:new Map(),terrainHoleBuckets:new Map()};
    for(const s of structures){
      value.links.push(...(s.links||[]));
      for(const f of s.surfaces||[]){
        const index=value.surfaces.length;value.surfaces.push(f);
        indexRect(value.surfaceBuckets,f.rect,index);
        if(f.walkable&&f.z===0&&f.zEnd===undefined)indexRect(value.groundBuckets,f.rect,index);
        if(f.zEnd!==undefined)value.stairs.push(f);
      }
      for(const w of s.walls||[]){indexRect(value.wallBuckets,w.rect,value.walls.length);value.walls.push(w);}
      for(const h of s.terrainHoles||[]){indexRect(value.terrainHoleBuckets,h,value.terrainHoles.length);value.terrainHoles.push(h);}
    }
    geometryCache.set(structures,value);
  }
  return value;
}
export function invalidateGeometry(space){geometryCache.delete(space.structures);}
export const surfaces=space=>geometry(space).surfaces;
export const walls=space=>geometry(space).walls;
/** 只向本次施法的二十米观察窗投影几何，跨窗的长墙和通道按包围盒保留。 */
export function observedGeometry(space,p){
  const g=geometry(space),x1=p.x-20,x2=p.x+20,y1=p.y-20,y2=p.y+20;
  const intersects=r=>r[0]<=x2&&r[2]>=x1&&r[1]<=y2&&r[3]>=y1;
  return {surfaces:g.surfaces.filter(s=>s.rect[0]<x2&&s.rect[2]>x1&&s.rect[1]<y2&&s.rect[3]>y1),
    walls:g.walls.filter(w=>intersects(w.rect)),links:g.links.filter(({start:a,end:b,landing:c=b})=>
      !a||!b||Math.min(a.x,b.x,c.x)<=x2&&Math.max(a.x,b.x,c.x)>=x1&&Math.min(a.y,b.y,c.y)<=y2&&Math.max(a.y,b.y,c.y)>=y1)};
}
export const obstacleRadius=o=>o.radius??(o.kind==='tree'?.65:o.kind==='rock'?.75:.45);
/** 判断实体当前是否作为固体障碍阻挡通行，保持双端清单一致。 */
export const isSolidObstacle=(o,time=-Infinity)=>isSolidObstacleKind(o?.kind)&&!(o.kind==='bridge-gate'&&(o.unlocked===true||o.active===true))&&(o.hp===undefined||o.hp>0)&&(o.kind!=='decoy'||!(Number.isFinite(o.until)&&o.until<=time));
export function surfaceAt(space,x,y,id){const g=geometry(space);return candidates(g.surfaces,g.surfaceBuckets,cellRange(x,y,x,y)).find(s=>s.id===id&&inside({x,y},s.rect)&&!s.holes.some(h=>inside({x,y},h)));}
const terrainFloor={id:'terrain',layer:'ground',z:0,walkable:true};
function supportSurfaces(space,x,y,g,cell){
  const p={x,y},list=[];
  for(const i of g.surfaceBuckets.get(cell)||[]){
    const s=g.surfaces[i];
    if(s.walkable&&inside(p,s.rect)&&!s.holes.some(h=>inside(p,h)))list.push(s);
  }
  const covered=g.groundBuckets.get(cell)?.some(i=>inside(p,g.surfaces[i].rect));
  const hole=g.terrainHoleBuckets.get(cell)?.some(i=>inside(p,g.terrainHoles[i]));
  if(!covered&&!hole&&(!space.arenaBounds||inside(p,space.arenaBounds)))list.push(terrainFloor);
  return list;
}
function describeSupport(space,s,x,y){
  return s===terrainFloor
    ? {id:'terrain',label:space.arenaLabel||'前哨野外',layer:'ground',z:0,height:0,walkable:true}
    : {...s,height:heightAt(s,x,y)};
}
export function supports(space,x,y){
  const cell=gridKey(Math.floor(x/CELL),Math.floor(y/CELL));
  return supportSurfaces(space,x,y,geometry(space),cell).map(s=>describeSupport(space,s,x,y));
}
export function supportNear(space,x,y,z=0,id){
  const cell=gridKey(Math.floor(x/CELL),Math.floor(y/CELL));
  const list=supportSurfaces(space,x,y,geometry(space),cell);
  let best=null,distance=Infinity;
  for(const s of list){
    if(s.id===id)return describeSupport(space,s,x,y);
    const d=Math.abs(heightAt(s,x,y)-z);
    if(!best||d<distance){best=s;distance=d;}
  }
  return best&&describeSupport(space,best,x,y);
}
export const feet=e=>({x:e.x,y:e.y,z:e.z??0});
export const eye=e=>({x:e.x,y:e.y,z:(e.z??0)+1.2});
export function bodyBlocked(space,p,r=.3,height=1.35){
  if(space.arenaBounds && !inside(p,space.arenaBounds,r) && !surfaceAt(space,p.x,p.y,p.surfaceId)?.walkable)return true;
  const z=p.z??0,g=geometry(space),padding=r+1e-6,range=cellRange(p.x-padding,p.y-padding,p.x+padding,p.y+padding);
  if(anyInCells(g.walls,g.wallBuckets,range,w=>z+height>w.z1+.025&&z<w.z2-.025&&p.x+r>w.rect[0]&&p.x-r<w.rect[2]&&p.y+r>w.rect[1]&&p.y-r<w.rect[3]))return true;
  // 楼梯正端入口仍可进入，但其他表面不能钻进净高不足的斜坡底板。
  return anyInCells(g.surfaces,g.surfaceBuckets,range,s=>{
    if(s.zEnd===undefined)return false;
    if(p.surfaceId===s.id||!(p.x+r>s.rect[0]&&p.x-r<s.rect[2]&&p.y+r>s.rect[1]&&p.y-r<s.rect[3]))return false;
    if(s.axis==='x'){
      if(Math.abs(p.y-s.rect[1])<r||Math.abs(p.y-s.rect[3])<r)return false;
      const x1=Math.max(s.rect[0],Math.min(s.rect[2],p.x-r)),x2=Math.max(s.rect[0],Math.min(s.rect[2],p.x+r));
      const sz=Math.min(heightAt(s,x1,p.y),heightAt(s,x2,p.y));
      return sz>z+.48&&z+height>sz-.12;
    }
    // 侧缘是地下室与隧道的既有贴边通道，不按楼梯中央净空封死。
    if(Math.abs(p.x-s.rect[0])<r||Math.abs(p.x-s.rect[2])<r)return false;
    const y1=Math.max(s.rect[1],Math.min(s.rect[3],p.y-r)),y2=Math.max(s.rect[1],Math.min(s.rect[3],p.y+r));
    const sz=Math.min(heightAt(s,p.x,y1),heightAt(s,p.x,y2));
    return sz>z+.48&&z+height>sz-.12;
  });
}
export function stepPosition(space,e,x,y,r=.3){
  // 远离建筑的完整网格只有默认地面，保留原支撑面切换高度和场界条件。
  const g=geometry(space),cx=Math.floor(x/CELL),cy=Math.floor(y/CELL),cell=gridKey(cx,cy);
  if(Math.abs(e.z??0)<.48 && !g.surfaceBuckets.has(cell)&&!g.wallBuckets.has(cell)&&!g.terrainHoleBuckets.has(cell)
    && x-r>cx*CELL&&x+r<(cx+1)*CELL&&y-r>cy*CELL&&y+r<(cy+1)*CELL
    && (!space.arenaBounds||inside({x,y},space.arenaBounds,r)))return {x,y,z:0,surfaceId:'terrain',layer:'ground'};
  const list=supportSurfaces(space,x,y,g,cell),current=list.find(s=>s.id===e.surfaceId);
  let chosen=current;
  if(!current||current.zEnd===undefined){
    let first,preferred,exit;
    chosen=null;
    for(const s of list){
      const dz=Math.abs(heightAt(s,x,y)-(e.z??0));
      if(s.zEnd===undefined){
        if(dz<.48)exit??=s;
        if(dz<.42){first??=s;if(s.id===e.surfaceId)preferred??=s;}
      }else if(dz<.42){
        // 楼梯优先于平地；从平地进入时，只接受端口中央。
        const axis=s.axis==='x'?0:1,along=axis===0?x:y,across=axis===0?y:x;
        const atEnd=Math.min(Math.abs(along-s.rect[axis]),Math.abs(along-s.rect[axis+2]))<.65;
        if(s.id===e.surfaceId||atEnd&&(!current||across>=s.rect[1-axis]+.22&&across<=s.rect[3-axis]-.22)){
          chosen=s;break;
        }
      }
    }
    chosen??=preferred||first||exit;
  }
  if(!chosen)return null;
  const p={x,y,z:heightAt(chosen,x,y),surfaceId:chosen.id,layer:chosen.layer};
  if(bodyBlocked(space,p,r))return null;return p;
}
function takeStep(e,p){
  e.x=p.x;e.y=p.y;e.z=p.z;e.surfaceId=p.surfaceId;e.layer=p.layer;
}
export function moveOnSurfaces(space,e,dx,dy,r=.3,obstacles=[],position=stepPosition,apply=position===stepPosition?takeStep:Object.assign){
  const count=Math.max(1,Math.ceil(Math.hypot(dx,dy)/.12));
  const tryStep=(x,y)=>{
    const p=position(space,e,x,y,r);
    if(!p)return;
    for(const o of obstacles){
      if(!o)continue;
      const radius=r+obstacleRadius(o);
      if(Math.abs(o.x-p.x)>=radius||Math.abs(o.y-p.y)>=radius)continue;
      if(o.id===e.id||Math.abs((o.z??0)-p.z)>=1.1||!isSolidObstacle(o))continue;
      const next=Math.hypot(o.x-p.x,o.y-p.y);
      if(next<radius){
        const previous=Math.hypot(o.x-e.x,o.y-e.y);
        if(!(previous<radius&&next>previous+1e-6))return;
      }
    }
    apply(e,p);
  };
  const stepX=dx/count,stepY=dy/count,stairs=geometry(space).stairs;
  for(let i=0;i<count;i++){
    const bx=e.x;
    tryStep(e.x+stepX,e.y);
    if(Math.abs(stepX)>1e-6&&Math.abs(e.x-bx)<1e-6&&Math.abs(dx)>Math.abs(dy)){
      const stair=stairs.find(s=>s.id===e.surfaceId);
      if(stair&&stair.axis!=='x'){
        const endY=Math.abs((e.z??0)-stair.z)<Math.abs((e.z??0)-stair.zEnd)?stair.rect[1]:stair.rect[3];
        if(Math.abs(e.y-endY)<2.5){const slide=Math.sign(endY-e.y)*Math.abs(stepX)*.5;tryStep(e.x,e.y+slide);}
      }else if(!stair){
        const nearStair=stairs.find(s=>{
          if(s.axis!=='x')return false;
          const startD=Math.abs(e.x-s.rect[0]),endD=Math.abs(e.x-s.rect[2]);
          const endZ=startD<endD?s.z:s.zEnd,endX=startD<endD?s.rect[0]:s.rect[2];
          return Math.abs(endZ-(e.z??0))<.48&&Math.abs(e.x-endX)<.9&&Math.abs(e.y-(s.rect[1]+s.rect[3])/2)<(s.rect[3]-s.rect[1])/2+.9;
        });
        if(nearStair){const cy=(nearStair.rect[1]+nearStair.rect[3])/2;if(Math.abs(cy-e.y)>.05){const slide=Math.sign(cy-e.y)*Math.abs(stepX)*.5;tryStep(e.x,e.y+slide);}}
      }
    }
    const by=e.y;
    tryStep(e.x,e.y+stepY);
    if(Math.abs(stepY)>1e-6&&Math.abs(e.y-by)<1e-6&&Math.abs(dy)>Math.abs(dx)){
      const stair=stairs.find(s=>s.id===e.surfaceId);
      if(stair&&stair.axis==='x'){
        const endX=Math.abs((e.z??0)-stair.z)<Math.abs((e.z??0)-stair.zEnd)?stair.rect[0]:stair.rect[2];
        if(Math.abs(e.x-endX)<2.5){const slide=Math.sign(endX-e.x)*Math.abs(stepY)*.5;tryStep(e.x+slide,e.y);}
      }else if(!stair){
        const nearStair=stairs.find(s=>{
          if(s.axis==='x')return false;
          const startD=Math.abs(e.y-s.rect[1]),endD=Math.abs(e.y-s.rect[3]);
          const endZ=startD<endD?s.z:s.zEnd,endY=startD<endD?s.rect[1]:s.rect[3];
          return Math.abs(endZ-(e.z??0))<.48&&Math.abs(e.y-endY)<.9&&Math.abs(e.x-(s.rect[0]+s.rect[2])/2)<(s.rect[2]-s.rect[0])/2+.9;
        });
        if(nearStair){const cx=(nearStair.rect[0]+nearStair.rect[2])/2;if(Math.abs(cx-e.x)>.05){const slide=Math.sign(cx-e.x)*Math.abs(stepY)*.5;tryStep(e.x+slide,e.y);}}
      }
    }
  }
  return e;
}
function boxHit(a,b,rect,z1,z2,r=0){
  let lo=0,hi=1;for(const [v,d,min,max] of [[a.x,b.x-a.x,rect[0]-r,rect[2]+r],[a.y,b.y-a.y,rect[1]-r,rect[3]+r],[a.z,b.z-a.z,z1-r,z2+r]]){
    if(Math.abs(d)<1e-9){if(v<min||v>max)return null;continue;}
    let t1=(min-v)/d,t2=(max-v)/d;if(t1>t2)[t1,t2]=[t2,t1];lo=Math.max(lo,t1);hi=Math.min(hi,t2);if(lo>hi)return null;
  }return lo;
}
/** 追踪最近碰撞；忽略墙体时仍独立检测楼板，防止穿墙选项穿透地面。 */
export function trace(space,a,b,r=0,{ignoreWalls=false}={}){
  let nearest=null;
  const g=geometry(space),range=cellRange(Math.min(a.x,b.x)-r,Math.min(a.y,b.y)-r,Math.max(a.x,b.x)+r,Math.max(a.y,b.y)+r);
  // 短射线只查覆盖网格；超过十六格时回退全表，避免长线段漏检。
  const fullScan=(range[2]-range[0]+1)*(range[3]-range[1]+1)>16;
  const wallList=ignoreWalls?[]:fullScan?g.walls:candidates(g.walls,g.wallBuckets,range);
  const surfaceList=fullScan?g.surfaces:candidates(g.surfaces,g.surfaceBuckets,range);
  const holeList=fullScan?g.terrainHoles:candidates(g.terrainHoles,g.terrainHoleBuckets,range);
  const add=(t,kind,surfaceId=null)=>{if(t===null||t<0||t<1e-6&&r===0||t>1)return;if(!nearest||t<nearest.t)nearest={t,kind,surfaceId,x:a.x+(b.x-a.x)*t,y:a.y+(b.y-a.y)*t,z:a.z+(b.z-a.z)*t};};
  if(space.arenaBounds && !inside(b,space.arenaBounds,r)){
    const bounds=space.arenaBounds;
    for(const [axis,min,max] of [['x',bounds[0]+r,bounds[2]-r],['y',bounds[1]+r,bounds[3]-r]]){
      const delta=b[axis]-a[axis];
      if(delta>0 && b[axis]>max || delta<0 && b[axis]<min)add(Math.max(0,((delta>0?max:min)-a[axis])/delta),'wall');
    }
  }
  for(const w of wallList)if(w.kind!=='rail')add(boxHit(a,b,w.rect,w.z1,w.z2,r),'wall');
  for(const s of surfaceList){
    const axisX=s.axis==='x';
    const slope=s.zEnd===undefined?0:(s.zEnd-s.z)/(axisX?s.rect[2]-s.rect[0]:s.rect[3]-s.rect[1]);
    const delta=b.z-a.z-slope*(axisX?b.x-a.x:b.y-a.y);if(Math.abs(delta)<1e-9)continue;
    const t=(heightAt(s,a.x,a.y)-a.z)/delta;
    if(Math.abs(t)<1e-6&&delta>0)continue;
    const p={x:a.x+(b.x-a.x)*t,y:a.y+(b.y-a.y)*t};
    if(inside(p,s.rect)&&!s.holes.some(h=>inside(p,h)))add(t,'surface',s.id);
  }
  if(a.z*b.z<=0&&a.z!==b.z){const t=-a.z/(b.z-a.z),p={x:a.x+(b.x-a.x)*t,y:a.y+(b.y-a.y)*t};if(!(Math.abs(t)<1e-6&&b.z>a.z)&&!holeList.some(h=>inside(p,h)))add(t,'surface','terrain');}
  return nearest;
}
export const visible=(space,a,b)=>!trace(space,eye(a),eye(b));
/** 汇总当前楼层雾区、地下微光、附魔破雾和场内照明。 */
export function visionState(space,player,entities=[],seed='',extra={}){
  const z=player.z??0,underground=z<-2,now=extra.time??0,cleared=extra.clearedMists;
  const zones=space.structures.flatMap(s=>s.mistZones||[]);
  const clearedMistIds=cleared?zones.filter(m=>cleared[m.id]>now).map(m=>m.id):[];
  const zone=zones.find(m=>!(cleared?.[m.id]>now)&&Math.abs(z-(m.z??0))<=1.8&&inside(player,m.rect));
  const outdoors=Math.abs(z)<1.8&&!space.structures.some(s=>inside(player,s.bounds));
  const natural=outdoors&&(extra.terrainMist??terrainAt(seedNumber(seed),player.x,player.y,extra.terrainOptions??space?.terrainOptions).mist);
  const obelisk=entities.find(e=>e.poiKind==='corrupt-obelisk'&&Math.abs((e.z??0)-z)<1.8&&Math.hypot(e.x-player.x,e.y-player.y)<=e.radius);
  const inMist=Boolean(zone||natural||obelisk?.hp>0)&&!(obelisk?.hp<=0);
  const lookout=z>=7&&space.structures.some(s=>s.theme==='watchtower'&&inside(player,s.bounds));
  const beaconLight=!underground&&entities.some(e=>e.watchtowerBeacon&&e.active&&Math.hypot(e.x-player.x,e.y-player.y)<=18.5&&visible(space,player,e));
  const baseRadius=lookout||beaconLight?18.5*1.45:inMist?7.5:underground?11:18.5;
  const enchant=player.enchant;
  const effective=enchant&&(!Number.isFinite(enchant.until)||enchant.until>(extra.time??0)||enchant.remaining>0);
  const enchantedBoost=effective&&['fire','lightning'].includes(enchant.element)?3:0;
  const lights=entities.filter(e=>e.kind==='beacon'&&e.active||e.kind==='decoy'&&(e.hp===undefined||e.hp>0)&&(e.until===undefined||e.until>(extra.time??0))).map(e=>({id:e.id,x:e.x,y:e.y,z:e.z??0,radius:e.kind==='beacon'?8.5:6.5}));
  // 安全光源只净化同层近身范围；野外深处和区域行动的自然雾具有侵蚀性。
  const purified=obelisk?.hp<=0||lights.some(l=>Math.abs(z-l.z)<2.2&&Math.hypot(player.x-l.x,player.y-l.y)<=5.5);
  const deepOutdoorsMist=natural&&(Math.hypot(player.x-16,player.y-29)>42||/^raid-/.test(String(seed)));
  const corrosiveMist=Boolean(inMist&&!purified&&(zone?.corrosive||deepOutdoorsMist||obelisk?.hp>0));
  const mistSeverity=corrosiveMist?(zone?.severity||1):0;
  const penalty=(player.mistCorrosion||0)>=70?1.5:0,radius=Math.max(5.0,baseRadius+enchantedBoost-penalty);
  return {inMist,mistLabel:inMist?(zone?.label||(obelisk?'方尖碑蚀雾':'野外低洼瘴雾')):'',underground,baseRadius,enchantedBoost,radius,lights,corrosiveMist,mistSeverity,purified,
    ...(lookout||beaconLight?{watchtowerVision:true}:{}),...(clearedMistIds.length?{clearedMistIds}:{})};
}
/** 存活敌人同时受实体遮挡与感知半径限制，交互物始终保留。 */
export function isEntityRevealed(space,player,entity,vision,seed='',extra={}){
  if(!isVisionHiddenKind(entity.kind)||!(entity.hp>0))return true;
  return (Math.hypot(entity.x-player.x,entity.y-player.y)<=vision.radius||vision.lights.some(light=>Math.abs((entity.z??0)-(light.z??0))<2.5&&Math.hypot(entity.x-light.x,entity.y-light.y)<=light.radius))&&visible(space,player,entity);
}
export const skyVisible=(space,p)=>!trace(space,{x:p.x,y:p.y,z:(p.z??0)+.08},{x:p.x,y:p.y,z:40});
export function sameSurface(a,b){
  if(a?.surfaceId&&a.surfaceId===b?.surfaceId)return true;
  const hd=Math.hypot((a?.x||0)-(b?.x||0),(a?.y||0)-(b?.y||0));
  const stair=[a,b].some(e=>e?.layer==='stairs'||/stairs/.test(String(e?.surfaceId||'')));
  return Math.abs((a?.z??0)-(b?.z??0))<(stair?.55+Math.min(2.2,hd*.38):.45);
}
function routeWaypoint(space,e,target){
  if(!e.surfaceId||!target.surfaceId||e.surfaceId===target.surfaceId)return target;
  const graph=new Map(),add=(from,to,point)=>{if(!graph.has(from))graph.set(from,[]);graph.get(from).push({to,point});};
  for(const l of space.structures.flatMap(s=>s.links||[])){
    if(l.kind==='lift'||l.kind==='gap')continue;
    if(l.kind==='door'){add(l.from,l.to,l.end);add(l.to,l.from,l.start);continue;}
    if(Math.abs(l.end.x-l.start.x)>Math.abs(l.end.y-l.start.y)){
      const dir=Math.sign(l.end.x-l.start.x),offset=.22;
      add(l.from,l.surface,{...l.start,x:l.start.x+dir*offset});add(l.to,l.surface,{...l.end,x:l.end.x-dir*offset});
      add(l.surface,l.from,{...l.start,x:l.start.x-dir*.5});add(l.surface,l.to,{...l.end,x:l.end.x+dir*.5});
    }else{
      const dir=Math.sign(l.end.y-l.start.y),offset=.22;
      add(l.from,l.surface,{...l.start,y:l.start.y+dir*offset});add(l.to,l.surface,{...l.end,y:l.end.y-dir*offset});
      add(l.surface,l.from,{...l.start,y:l.start.y-dir*.5});add(l.surface,l.to,{...l.end,y:l.end.y+dir*.5});
    }
  }
  const queue=[{id:e.surfaceId,first:null}],seen=new Set([e.surfaceId]);
  for(const n of queue){if(n.id===target.surfaceId)return n.first||target;for(const edge of graph.get(n.id)||[]){if(seen.has(edge.to))continue;seen.add(edge.to);queue.push({id:edge.to,first:n.first||edge.point});}}
  return target;
}
const navigationDirections=[[.5,0],[-.5,0],[0,.5],[0,-.5]];
const noObstacles=[];
const precedes=(a,b)=>a.f<b.f||(a.f===b.f&&a.seq<b.seq);
function pushOpen(open,node){
  let i=open.length;
  open.push(node);
  while(i>0){
    const parent=(i-1)>>1;
    if(!precedes(node,open[parent]))break;
    open[i]=open[parent];i=parent;
  }
  open[i]=node;
}
function popOpen(open){
  const best=open[0],last=open.pop();
  if(open.length){
    let i=0,child=1;
    while(child<open.length){
      if(child+1<open.length&&precedes(open[child+1],open[child]))child++;
      if(!precedes(open[child],last))break;
      open[i]=open[child];i=child;child=2*i+1;
    }
    open[i]=last;
  }
  return best;
}

// 半米边会共用小步落点。仅在本次搜索内按原始双精度坐标缓存，包含无法通行的 null。
function navigationProbe(){
  const surfaces=new Map();
  let lastSurface,lastZ,columns;
  return (space,actor,x,y,r)=>{
    if(!columns||actor.surfaceId!==lastSurface||actor.z!==lastZ){
      lastSurface=actor.surfaceId;lastZ=actor.z;
      let heights=surfaces.get(lastSurface);
      if(!heights)surfaces.set(lastSurface,heights=new Map());
      columns=heights.get(lastZ);
      if(!columns)heights.set(lastZ,columns=new Map());
    }
    let rows=columns.get(x);
    if(!rows)columns.set(x,rows=new Map());
    let p=rows.get(y);
    if(p===undefined){p=stepPosition(space,actor,x,y,r);rows.set(y,p);}
    return p;
  };
}

function obstacleBuckets(obstacles){
  // 半米寻路步的两轴位移（含楼梯滑移）不超一米。
  const buckets=new Map();
  for(const o of obstacles){
    const reach=obstacleRadius(o)+.28+1;
    indexRect(buckets,[o.x-reach,o.y-reach,o.x+reach,o.y+reach],o);
  }
  return buckets;
}
// 停在墙边的实体会以相同起点反复搜索。只留上一轮最多 240 个展开点的边，
// 目标、代价、seen 和出队顺序每次重算。实体或结构缓存释放时，边也随之释放。
function navigationSearch(space,e,obstacles){
  const geom=geometry(space);
  // 可编辑结构仍逐次探测。只跨调用复用不可变地形，原地增删后的 invalidateGeometry 也会丢弃整张表。
  const immutable=geom.immutableNavigation??=geom.surfaces.every(s=>Object.isFrozen(s)&&Object.isFrozen(s.rect)
    &&Object.isFrozen(s.holes)&&s.holes?.every(Object.isFrozen))
    &&geom.walls.every(w=>Object.isFrozen(w)&&Object.isFrozen(w.rect))&&geom.terrainHoles.every(Object.isFrozen);
  if(!immutable)return {previous:null,next:null,buckets:obstacleBuckets(obstacles)};
  const byActor=geom.navigationEdges??=new WeakMap();
  const last=byActor.get(e),bounds=space.arenaBounds;
  const same=last&&last.id===e.id&&last.x===e.x&&last.y===e.y&&last.z===e.z&&last.surface===e.surfaceId
    &&Boolean(bounds)===Boolean(last.bounds)&&(!bounds||bounds.length===last.bounds.length&&bounds.every((v,i)=>v===last.bounds[i]))
    &&last.obstacles.length===obstacles.length&&obstacles.every((o,i)=>{
      const old=last.obstacles[i];
      return old.source===o&&old.id===o.id&&old.x===o.x&&old.y===o.y&&old.z===(o.z??0)&&old.radius===obstacleRadius(o);
    });
  const next=new Map(),buckets=same?last.buckets:obstacleBuckets(obstacles);
  byActor.set(e,{id:e.id,x:e.x,y:e.y,z:e.z,surface:e.surfaceId,bounds:bounds?.slice(),
    obstacles:same?last.obstacles:obstacles.map(o=>({source:o,id:o.id,x:o.x,y:o.y,z:o.z??0,radius:obstacleRadius(o)})),edges:next,buckets});
  return {previous:same?last.edges:null,next,buckets};
}
export function navigation(space,e,requested,obstacles=noObstacles,props=noObstacles){
  const target=routeWaypoint(space,e,requested);
  const d=Math.hypot(target.x-e.x,target.y-e.y),unit=p=>{const n=Math.hypot(p.x-e.x,p.y-e.y)||1;return{x:(p.x-e.x)/n,y:(p.y-e.y)/n};};
  const minX=Math.min(e.x,target.x)-20,maxX=Math.max(e.x,target.x)+20,minY=Math.min(e.y,target.y)-20,maxY=Math.max(e.y,target.y)+20;
  const localObstacles=[];
  for(const list of [obstacles,props])for(const o of list){
    if(o&&o.x>=minX&&o.x<=maxX&&o.y>=minY&&o.y<=maxY&&isSolidObstacle(o))localObstacles.push(o);
  }
  const p={id:e.id,x:e.x,y:e.y,z:e.z,surfaceId:e.surfaceId,layer:e.layer};
  if(visible(space,e,target)){
    moveOnSurfaces(space,p,(target.x-e.x)*Math.min(1,.6/(d||1)),(target.y-e.y)*Math.min(1,.6/(d||1)),.3,localObstacles);
    if(Math.hypot(p.x-e.x,p.y-e.y)>.1&&Math.abs(p.z-(e.z??0))<.4)return unit(target);
  }
  // 相同 f 按入队顺序取出，与线性扫描选取第一个最小值一致。
  const open=[{x:e.x,y:e.y,z:e.z,surfaceId:e.surfaceId,g:0,f:d,seq:0,first:null}],seen=new Map();
  let seq=0,best=null;
  const probe=navigationProbe(),{previous,next,buckets}=navigationSearch(space,e,localObstacles);
  for(let i=0;open.length&&i<240;i++){
    const n=popOpen(open);
    if(Math.hypot(n.x-target.x,n.y-target.y)<.8&&Math.abs(n.z-target.z)<.5)return unit(n.first||target);
    if(n.first){const h=n.f-n.g;if(!best||h<best.h)best={h,first:n.first};}
    const cell=gridKey(Math.floor(n.x/CELL),Math.floor(n.y/CELL)),nearby=buckets.get(cell)||noObstacles;
    const origin=gridKey(Math.round(n.x*2),Math.round(n.y*2)),old=previous?.get(origin);
    // 格键只用于定位，精确起点及楼层相同的边才可复用（包括楼梯侧滑）。
    const hit=old&&Object.is(n.x,old.x)&&Object.is(n.y,old.y)&&Object.is(n.z,old.z)&&n.surfaceId===old.surfaceId;
    const edges=hit?old.ends:next&&[];
    next?.set(origin,hit?old:{x:n.x,y:n.y,z:n.z,surfaceId:n.surfaceId,ends:edges});
    for(let dir=0;dir<navigationDirections.length;dir++){
      const slot=dir*4;
      if(hit){
        if(edges[slot]===undefined)continue;
        p.x=edges[slot];p.y=edges[slot+1];p.z=edges[slot+2];p.surfaceId=edges[slot+3];
      }else{
        const [dx,dy]=navigationDirections[dir];
        p.x=n.x;p.y=n.y;p.z=n.z;p.surfaceId=n.surfaceId;
        moveOnSurfaces(space,p,dx,dy,.28,nearby,probe,takeStep);
        if(Math.hypot(p.x-n.x,p.y-n.y)<.45)continue;
        if(edges){edges[slot]=p.x;edges[slot+1]=p.y;edges[slot+2]=p.z;edges[slot+3]=p.surfaceId;}
      }
      let costs=seen.get(p.surfaceId);
      if(!costs)seen.set(p.surfaceId,costs=new Map());
      const key=gridKey(Math.round(p.x*2),Math.round(p.y*2)),g=n.g+.5;
      if((costs.get(key)??Infinity)<=g)continue;
      costs.set(key,g);
      const f=g+Math.hypot(p.x-target.x,p.y-target.y)+Math.abs(p.z-target.z)*2;
      const first=n.first||{x:p.x,y:p.y};
      pushOpen(open,{x:p.x,y:p.y,z:p.z,surfaceId:p.surfaceId,g,f,seq:++seq,first});
    }
  }return open.length&&best&&e.surfaceId===target.surfaceId&&best.h<d?unit(best.first):{x:0,y:0};
}
