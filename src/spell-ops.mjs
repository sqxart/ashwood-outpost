import { recordSpellShield, recordSpellControl } from './combat-telemetry.mjs';
import * as space from './space.mjs';
import { ELEMENTS } from './economy.mjs';
import { emitSimSpellOp } from './sim-hooks.mjs';
import { applyHeroBuff, getBuffPower, resolveBuffSpec, resolveStatusEffect } from './hero-buffs.mjs';
const clamp=(n,min,max)=>Math.max(min,Math.min(max,n));
const distance=(a,b)=>Math.hypot(a.x-b.x,a.y-b.y,(a.z??0)-(b.z??0));
const unit=(x,y)=>{const n=Math.hypot(x,y)||1;return{x:x/n,y:y/n};};
const obstacles=w=>[...(w.obstacles||[]),...w.props].filter(o=>space.isSolidObstacle(o,w.time));
const finite=(...values)=>values.every(Number.isFinite);
/** 按立体空间支撑面解析原语锚点，未指定时继承施法者或捕获目标坐标。 */
function anchorPoint(w,active,op,p) {
  if(!w.space)return {x:op.x,y:op.y,z:0};
  const origin=active.target||p;
  const chosen=space.supportNear(w.space,op.x??origin.x,op.y??origin.y,origin.z??p.z,op.surfaceId||origin.surfaceId);
  return {x:op.x??origin.x,y:op.y??origin.y,z:chosen?.height??origin.z,surfaceId:chosen?.id,layer:chosen?.layer};
}
/** 创建隔离事务内的法术原语执行器；所有坐标、目标与权限以 active.caster 为准。 */
export function createSpellExecutor({damage,move,pushTarget,wall,lineClear,fx,eventRecord,statusEvent,id,scoped,buildCasterContext,resolveCasterEntity,targetsFor}){
/** 真实碰撞点和存活的己方图腾可以独立充当原语发射锚点。 */
function specialOrigin(w,active,event,x,y){
  if(event?.type==='impact'){const hit=event.hits?.find(h=>Math.hypot(h.x-x,h.y-y)<.15);if(hit)return {kind:'impact',point:hit};}
  const expectedCasterId=active.caster?.casterId??'hero';
  const decoy=w.props.find(d=>d.kind==='decoy'&&(d.casterId??(d.team==='enemy'?null:'hero'))===expectedCasterId&&d.hp>0&&d.until>w.time&&Math.hypot(d.x-x,d.y-y)<.5&&lineClear(w,d,{x,y,z:d.z??0}));
  return decoy?{kind:'decoy',point:decoy}:null;
}
/** 返回二维点到线段的距离以及夹紧后的投影比例。 */
function segmentDistance(px,py,x1,y1,x2,y2){
  const dx=x2-x1,dy=y2-y1,len2=dx*dx+dy*dy,t=len2?clamp(((px-x1)*dx+(py-y1)*dy)/len2,0,1):0;
  return {distance:Math.hypot(px-x1-dx*t,py-y1-dy*t),t};
}
function spend(active,cost){if(active.forbidden)return;if(!finite(cost)||cost<0)throw new Error('能力消耗无效');if(active.power+.0001<cost)throw new Error('本次能力的总作用超过已约定的魔力预算');active.power-=cost;}
function bounded(n,min,max,name){if(!Number.isFinite(n)||n<min||n>max)throw new Error(`${name}超出范围${min}—${max}`);return n;}
function handleProjectile(w,active,op,event,{p,caster,range,maxRadius,areaScale,shieldCap,abilityId,source}){
      const isForbidden=Boolean(active.forbidden),isV2=Number(active.budgetVersion)>=2;
      const maxSpeed=isForbidden?22:12,maxDmg=isForbidden?100:(isV2?32:14),maxLife=isForbidden?20:(caster.tier>=2?12:8);
      const maxRad=isForbidden?1.0:0.4,maxBolts=caster.tier>=2?(isForbidden?64:32):12;
      if(typeof op.tag!=='string'||op.tag.length>32||w.projectiles.some(b=>b.owner===active.id&&b.tag===op.tag))throw new Error('同次施放的火弹标记必须唯一');
      const dx=op.dx??0,dy=op.dy??0,vx=op.vx??0,vy=op.vy??0,absolute=op.x!==undefined||op.y!==undefined;
      const x=absolute?op.x:p.x+dx,y=absolute?op.y:p.y+dy;
      const origin=absolute?specialOrigin(w,active,event,x,y):null;
      const at=!absolute?{x,y,z:p.z??0,surfaceId:p.surfaceId}:origin?{x,y,z:origin.point.z??0,surfaceId:origin.point.surfaceId}:finite(x,y)?anchorPoint(w,active,op,p):null;
      if(!finite(dx,dy,x,y,vx,vy)||(!absolute&&Math.hypot(dx,dy)>2.5)||(!origin&&distance(p,at)>range)||Math.hypot(vx,vy)>maxSpeed)throw new Error(`弹体起点须在身边${range}格内（相对偏移不超过2.5），速度不超过${maxSpeed}`);
      const dmg=bounded(op.damage,1,maxDmg,'弹体伤害'),ttl=bounded(op.life,.2,maxLife,'弹体持续'),radius=bounded(op.radius??.17,.1,maxRad,'弹体大小');
      if(w.space?.arenaBounds&&!space.inside({x,y},w.space.arenaBounds,radius*.25))return false;
      const base=w.space?(absolute?at.z:p.z??0):0;
      const z=op.worldZ!==undefined?bounded(op.worldZ,-20,32,'世界高度'):base+bounded(op.z??.6,0,12,'弹体高度'),vz=bounded(op.vz??0,-12,12,'垂直速度'),gravity=bounded(op.gravity??0,0,20,'重力');
      if(op.collision!==undefined&&!['targets','ground'].includes(op.collision))throw new Error('弹体碰撞模式无效');
      const liveOwned=w.projectiles.filter(b=>b.owner===active.id).length;
      if(liveOwned>=maxBolts)throw new Error('同时维持的弹体数量超过当前权限');
      spend(active,dmg*(op.pierce?1.6:1));
      // 碰撞回调点可能恰好处在墙面内，允许生成后由飞行方向决定下一次碰撞。
      const ignoreNearbyWalls=op.ignoreWalls===true&&Math.hypot(x-p.x,y-p.y)<=2.8;
      if(w.space){if(!origin&&!ignoreNearbyWalls&&space.bodyBlocked(w.space,{x,y,z},.06,.1)||absolute&&!origin&&!lineClear(w,p,at))return false; if(!absolute&&!ignoreNearbyWalls&&space.trace(w.space,space.eye(p),{x,y,z}))return false;}else if(!origin&&!ignoreNearbyWalls&&wall(w,x,y,.06)||absolute&&!origin&&!lineClear(w,p,{x,y}))return false;
      const homingSpeed=caster.kind==='hero'?getBuffPower(p,'homing',w.time):0;
      const ricochetCount=caster.kind==='hero'?Math.round(getBuffPower(p,'ricochet',w.time)):0;
      const bolt={id:id(w,'b'),owner:active.id,tag:op.tag,x,y,z,sx:x,sy:y,surfaceId:(absolute?at.surfaceId:p.surfaceId)??null,vx,vy,vz,gravity,ignoreWalls:op.ignoreWalls===true,collision:op.collision||'targets',damage:dmg,radius,until:w.time+ttl,...source,element:ELEMENTS.includes(op.element)?op.element:'fire',pierce:op.pierce===true,hitIds:[],overcharged:active.overcharged,abilityId:abilityId,
        ...(homingSpeed>0?{homingSpeed}:{}),
        ...(ricochetCount>0?{bounces:ricochetCount}:{})};
      w.projectiles.push(bolt);eventRecord(w,'projectile-spawn',{projectileId:bolt.id,tag:bolt.tag,x,y,z,vx,vy,vz,overcharged:active.overcharged,abilityId:abilityId});
      // 弹幕分裂增益：自动从主弹体角度对称派生额外副弹（不占主技能功率预算）。
      if(caster.kind==='hero'&&op.collision!=='ground'){
        const extra=Math.round(getBuffPower(p,'multishot',w.time));
        let curCount=liveOwned+1;
        for(let i=1;i<=extra&&curCount<maxBolts;i++){
          const side=i%2===1?1:-1,step=Math.ceil(i/2),ang=side*step*0.18,ca=Math.cos(ang),sa=Math.sin(ang);
          const svx=vx*ca-vy*sa,svy=vx*sa+vy*ca,subTag=`${op.tag}_m${i}`;
          if(w.projectiles.some(b=>b.owner===active.id&&b.tag===subTag))continue;
          const subBolt={...bolt,id:id(w,'b'),tag:subTag,vx:svx,vy:svy,hitIds:[],damage:Math.max(1,+(dmg*0.85).toFixed(2))};
          w.projectiles.push(subBolt);eventRecord(w,'projectile-spawn',{projectileId:subBolt.id,tag:subBolt.tag,x,y,z,vx:svx,vy:svy,vz,overcharged:active.overcharged,abilityId});
          curCount++;
        }
      }

  return true;
}
function handleSteer(w,active,op,event,{p,caster,range,maxRadius,areaScale,shieldCap,abilityId,source}){
      const maxSpeed=active.forbidden?22:12;
      if(!finite(op.vx,op.vy)||Math.hypot(op.vx,op.vy)>maxSpeed)throw new Error(`火弹速度不超过${maxSpeed}`);
      if(op.vz!==undefined)bounded(op.vz,-12,12,'垂直速度');
      const bolt=w.projectiles.find(b=>b.owner===active.id&&b.tag===op.tag);if(!bolt)return false;
      let nvx=op.vx,nvy=op.vy;
      const oldSpd=Math.hypot(bolt.vx,bolt.vy),reqSpd=Math.hypot(nvx,nvy);
      const isReversing=oldSpd>0.1&&reqSpd>0.1&&(bolt.vx*nvx+bolt.vy*nvy)<0;
      if(bolt._noFlipUntil&&w.time<bolt._noFlipUntil&&isReversing)return true;
      const foes=targetsFor(w,caster.team||'hero').filter(e=>e.hp>0&&(!w.space||space.sameSurface(e,bolt)));
      const isPiercing=bolt.pierce===true||bolt.pierce>0;
      if(isPiercing&&bolt.hitIds?.length&&reqSpd>0.1){
        const hitNear=foes.find(e=>bolt.hitIds.includes(e.id)&&Math.hypot(e.x-bolt.x,e.y-bolt.y)<=1.45&&((e.x-bolt.x)*nvx+(e.y-bolt.y)*nvy)>0);
        if(hitNear){
          const next=foes.filter(e=>!bolt.hitIds.includes(e.id)&&Math.hypot(e.x-bolt.x,e.y-bolt.y)<=8.5)
            .sort((a,b)=>Math.hypot(a.x-bolt.x,a.y-bolt.y)-Math.hypot(b.x-bolt.x,b.y-bolt.y))[0];
          if(next){const dx=next.x-bolt.x,dy=next.y-bolt.y,d=Math.hypot(dx,dy)||1;nvx=dx/d*reqSpd;nvy=dy/d*reqSpd;}
          else if(isReversing)return true;
        }
      }
      const nextSpd=Math.hypot(nvx,nvy);
      if(oldSpd>0.2&&nextSpd>0.2&&((bolt.vx*nvx+bolt.vy*nvy)/(oldSpd*nextSpd))<-0.5){
        const prev=bolt._lastFlip;
        if(prev&&Math.hypot(bolt.x-prev.x,bolt.y-prev.y)<0.85){
          prev.count=(prev.count||1)+1;prev.x=bolt.x;prev.y=bolt.y;
          if(prev.count>=2){
            if(!isPiercing){bolt.until=0;return true;}
            bolt._noFlipUntil=w.time+0.28;prev.count=0;return true;
          }
        }else{bolt._lastFlip={x:bolt.x,y:bolt.y,count:1};}
      }
      bolt.vx=nvx;bolt.vy=nvy;
      if(op.vz!==undefined)bolt.vz=op.vz;
      else if(w.space&&!bolt.gravity&&nextSpd>0.1){
        const aimE=foes.find(e=>!bolt.hitIds?.includes(e.id)&&Math.hypot(e.x-bolt.x,e.y-bolt.y)<4.5&&Math.hypot(e.x-bolt.x,e.y-bolt.y)>0.1&&(((e.x-bolt.x)*nvx+(e.y-bolt.y)*nvy)/(Math.hypot(e.x-bolt.x,e.y-bolt.y)*nextSpd))>=0.88);
        if(aimE){
          const d2=Math.hypot(aimE.x-bolt.x,aimE.y-bolt.y),dz=((aimE.z??0)+0.7)-(bolt.z??0.6);
          if(Math.abs(dz)>=0.25&&Math.abs(dz)<=2.6)bolt.vz=clamp(dz*nextSpd/Math.max(0.6,d2),-8,8);
        }
      }

  return true;
}
function handleDespawn(w,active,op,event,{p,caster,range,maxRadius,areaScale,shieldCap,abilityId,source}){
      if(typeof op.tag!=='string')throw new Error('需要弹体标记');
      if(!w.projectiles.some(b=>b.owner===active.id&&b.tag===op.tag))return false;
      w.projectiles=w.projectiles.filter(b=>b.owner!==active.id||b.tag!==op.tag);

  return true;
}
function handleMarker(w,active,op,event,{p,caster,range,maxRadius,areaScale,shieldCap,abilityId,source}){
      const {x,y}=op,radius=bounded(op.radius??.5,.1,maxRadius,'标记半径'),duration=bounded(op.duration??.5,.05,16,'标记持续'),effRadius=+(radius*areaScale).toFixed(3);
      if(typeof op.tag!=='string'||op.tag.length>32||!finite(x,y))throw new Error('标记位置或标记名无效');
      const at=anchorPoint(w,active,op,p);
      if(distance(p,at)>range)throw new Error('标记位置或标记名无效');
      if(!lineClear(w,p,at))return false;
      const existing=w.effects.find(e=>e.kind==='marker'&&e.owner===active.id&&e.tag===op.tag);
      const values={...at,...source,abilityId,radius:effRadius,until:w.time+duration,element:ELEMENTS.includes(op.element)?op.element:'fire'};
      if(existing)Object.assign(existing,values);
      else{if(w.effects.filter(e=>e.kind==='marker'&&e.owner===active.id).length>=12)throw new Error('同时最多维持12个标记');fx(w,'marker',x,y,{...values,owner:active.id,tag:op.tag,overcharged:active.overcharged,abilityId:abilityId});}

  return true;
}
function handleBurstField(w,active,op,event,{p,caster,range,maxRadius,areaScale,shieldCap,abilityId,source}){
      const tagged=op.type==='field'&&typeof op.tag==='string'&&op.tag.length>0&&op.tag.length<=32;
      const existing=tagged&&w.fields.find(f=>f.owner===active.id&&f.tag===op.tag&&f.until>w.time);
      if(existing){
        // 同标记更新仅改变运动和位置，不重建领域、不延寿、不重复计费。
        if(op.vx!==undefined||op.vy!==undefined){const vx=op.vx===undefined?existing.vx:op.vx,vy=op.vy===undefined?existing.vy:op.vy;if(!finite(vx,vy)||Math.hypot(vx,vy)>10)throw new Error('领域速度无效或超过10');Object.assign(existing,{vx,vy});}
        if(op.pull!==undefined)existing.pull=bounded(op.pull,0,4,'牵引速度');
        if(op.x!==undefined||op.y!==undefined){const x=op.x===undefined?existing.x:op.x,y=op.y===undefined?existing.y:op.y,origin=specialOrigin(w,active,event,x,y),at=origin?{x,y,z:origin.point.z??0,surfaceId:origin.point.surfaceId}:anchorPoint(w,active,{x,y,surfaceId:op.surfaceId},p);
          if(!finite(x,y)||!origin&&distance(p,at)>range)throw new Error('领域位置超出范围');if(!origin&&!lineClear(w,p,at))return false;Object.assign(existing,at);}
        return true;
      }
      const isForbidden=Boolean(active.forbidden),isV2=Number(active.budgetVersion)>=2;
      const maxFieldDur=isForbidden?20:(isV2?10:4);
      const x=op.x,y=op.y,r=bounded(op.radius,.3,isForbidden?Math.max(maxRadius,14):maxRadius,'作用半径'),effR=+(r*areaScale*(active.overcharged?1.25:1)).toFixed(3);
      const origin=specialOrigin(w,active,event,x,y),at=origin?{x,y,z:origin.point.z??0,surfaceId:origin.point.surfaceId}:anchorPoint(w,active,op,p);
      if(!finite(x,y)||(!origin&&distance(p,at)>range))throw new Error(`作用中心须在身边${range}格内，或位于本次真实命中点`);
      if(!origin&&!lineClear(w,p,at))return false;
      if(op.type==='burst'){
        const dmg=bounded(op.damage,1,isForbidden?160:(isV2?40:18),'爆发伤害'),impulse=op.impulse===undefined?0:bounded(op.impulse,isForbidden?-6:-3,isForbidden?6:3,'爆发冲量');spend(active,dmg*(1+r*.6)+Math.abs(impulse)*(1+r*.4)*2.5);
        fx(w,'burst',x,y,{...at,...source,abilityId,radius:effR,element:ELEMENTS.includes(op.element)?op.element:'fire',until:w.time+.55});
        for(const e of targetsFor(w,caster.team))if(e.hp>0&&distance(e,at)<effR&&lineClear(w,at,e)){
          damage(w,e,dmg*(active.overcharged?1.35:1),{overcharged:active.overcharged,abilityId:abilityId,...source,element:ELEMENTS.includes(op.element)?op.element:'fire',center:at});
          if(impulse!==0&&e.hp>0&&!(e===w.player&&caster.preventHardControl)&&(w.enemies.includes(e)||e===w.player||(w.companions||[]).includes(e))){const d=Math.hypot(e.x-x,e.y-y),dir=d>1e-6?unit(e.x-x,e.y-y):active.aim,travel=impulse>0?impulse:-Math.min(Math.abs(impulse),Math.max(0,d-.35));
            pushTarget(w,e,dir.x*travel,dir.y*travel,8);e.windup=0;e.rush=0;e.stunUntil=Math.max(e.stunUntil||0,w.time+.35);if(caster.kind==='hero'&&w.enemies.includes(e)&&abilityId)recordSpellControl(w,abilityId,1);}
        }
      }else{
        const dps=bounded(op.damage,1,isForbidden?40:(isV2?12:5),'区域每秒伤害'),duration=bounded(op.duration,.5,maxFieldDur,'区域持续');
        if((op.vx!==undefined||op.vy!==undefined)&&(!finite(op.vx===undefined?0:op.vx,op.vy===undefined?0:op.vy)||Math.hypot(op.vx??0,op.vy??0)>(isForbidden?18:10)))throw new Error('领域速度无效或超过10');
        if(op.pull!==undefined)bounded(op.pull,0,isForbidden?10:4,'牵引速度');
        const reflect=op.reflect===true;
        spend(active,dps*duration*(1+r*.5)*(1+(op.pull||0)*.25)+(reflect&&!isForbidden?12:0));
        w.fields.push({id:id(w,'g'),owner:active.id,...(tagged?{tag:op.tag}:{}),...at,exposure:op.exposure==='sky'?'sky':'surface',radius:effR,dps:dps*(active.overcharged?1.35:1),vx:op.vx??0,vy:op.vy??0,pull:op.pull??0,start:w.time,lastTick:w.time,hitTargetIds:[],until:w.time+duration,...source,element:ELEMENTS.includes(op.element)?op.element:'fire',overcharged:active.overcharged,abilityId:abilityId,...(reflect?{reflect:true}:{})});
      }

  return true;
}
function handleBeam(w,active,op,event,{p,caster,range,maxRadius,areaScale,shieldCap,abilityId,source}){
      const x1=op.x1??p.x,y1=op.y1??p.y,x2=op.x2,y2=op.y2;
      if(!finite(x1,y1,x2,y2))throw new Error('光束坐标无效');
      // 光束还可从本次施法的存活弹体发出，沿用弹体实际高度。
      let origin=specialOrigin(w,active,event,x1,y1);
      if(!origin){const bolt=w.projectiles.find(b=>b.owner===active.id&&b.until>w.time&&Math.hypot(b.x-x1,b.y-y1)<=.5);if(bolt)origin={kind:'projectile',point:bolt};}
      if((op.x1!==undefined||op.y1!==undefined)&&!origin&&Math.hypot(x1-p.x,y1-p.y)>2.5)throw new Error('光束起点超出范围');
      const isForbidden=Boolean(active.forbidden),isV2=Number(active.budgetVersion)>=2;
      const rawLen=bounded(Math.hypot(x2-x1,y2-y1),.2,range,'光束长度'),width=bounded(op.width??.25,.15,isForbidden?2.0:.8,'光束宽度'),dmg=bounded(op.damage,1,isForbidden?120:(isV2?32:14),'光束伤害'),push=op.push===undefined?0:bounded(op.push,isForbidden?-5:-2,isForbidden?5:2,'光束推力'),element=ELEMENTS.includes(op.element)?op.element:'fire';
      const startZ=origin?.point?.z??(p.z??0),startSurfaceId=origin?.point?.surfaceId??p.surfaceId,startAt={x:x1,y:y1,z:startZ,surfaceId:startSurfaceId};
      if(!origin&&!lineClear(w,p,startAt))return false;
      let actualEnd={x:x2,y:y2};
      if(w.space){const hit=space.trace(w.space,{x:x1,y:y1,z:startZ+.8},{x:x2,y:y2,z:startZ+.8});if(hit?.kind==='wall')actualEnd={x:hit.x,y:hit.y};}
      else for(let d=0;d<=rawLen;d+=.2){const t=Math.min(rawLen,d+.2)/rawLen,x=x1+(x2-x1)*t,y=y1+(y2-y1)*t;if(wall(w,x,y,.02)){actualEnd={x,y};break;}}
      spend(active,dmg*(1+rawLen*.06+width*.6)+Math.abs(push)*1.5);
      const dir=unit(x2-x1,y2-y1);
      for(const e of targetsFor(w,caster.team))if(e.hp>0&&(!w.space||space.sameSurface(startAt,e))&&segmentDistance(e.x,e.y,x1,y1,actualEnd.x,actualEnd.y).distance<=width*areaScale*(active.overcharged?1.25:1)+.35&&lineClear(w,startAt,e)){
        damage(w,e,dmg*(active.overcharged?1.35:1),{overcharged:active.overcharged,abilityId:abilityId,...source,element,center:startAt});
        if(push!==0&&e.hp>0&&!(e===w.player&&caster.preventHardControl)){pushTarget(w,e,dir.x*push,dir.y*push,8);e.windup=0;e.rush=0;e.stunUntil=Math.max(e.stunUntil||0,w.time+.35);if(caster.kind==='hero'&&w.enemies.includes(e)&&abilityId)recordSpellControl(w,abilityId,1);}
      }
      fx(w,'beam',(x1+actualEnd.x)/2,(y1+actualEnd.y)/2,{...source,x1,y1,x2:actualEnd.x,y2:actualEnd.y,z:startZ,surfaceId:startSurfaceId,width:width*areaScale,length:Math.max(.2,Math.hypot(actualEnd.x-x1,actualEnd.y-y1)),angle:Math.atan2(actualEnd.y-y1,actualEnd.x-x1),element,until:w.time+.24,overcharged:active.overcharged,abilityId});

  return true;
}
function handleShift(w,active,op,event,{p,caster,range,maxRadius,areaScale,shieldCap,abilityId,source}){
      if(caster.relicProjection==='twin-mirror-core')return false;
      if((active.caster?.kind??'hero')!=='hero')throw new Error('仅玩家施法者可使用位移');
      if(!finite(op.x,op.y))throw new Error('位移坐标无效');
      const d=bounded(Math.hypot(op.x-p.x,op.y-p.y),.5,6,'位移距离');active.shifts=(active.shifts||0)+1;if(active.shifts>2)throw new Error('单次施法最多位移2次');
      const obs=obstacles(w);
      const canLand=cand=>{
        if(wall(w,cand.x,cand.y,.3,cand.z))return false;
        if(!lineClear(w,p,cand))return false;
        if(w.space&&(!space.sameSurface(p,cand)||!space.supportNear(w.space,cand.x,cand.y,p.z??0,cand.surfaceId)))return false;
        return !obs.some(o=>Math.abs((o.z??0)-(cand.z??0))<1.1&&Math.hypot(o.x-cand.x,o.y-cand.y)<.3+space.obstacleRadius(o));
      };
      let at=anchorPoint(w,active,{x:op.x,y:op.y,surfaceId:op.surfaceId||p.surfaceId},p),usedDist=d;
      if(!canLand(at)){
        // 目标落点同层有支撑、未深嵌固体障碍核心且非隔墙穿墙时，沿视线回退吸附至最近合法落点。
        const sameLayer=!w.space||(space.sameSurface(p,at)&&space.supportNear(w.space,at.x,at.y,p.z??0,at.surfaceId));
        const deepInObstacle=obs.some(o=>Math.abs((o.z??0)-(at.z??0))<1.1&&Math.hypot(o.x-at.x,o.y-at.y)<space.obstacleRadius(o)-.15);
        let clearOrWallEdge=lineClear(w,p,at);
        if(!clearOrWallEdge&&sameLayer&&!deepInObstacle){
          if(w.space){
            const hit=space.trace(w.space,space.eye(p),space.eye(at));
            clearOrWallEdge=Boolean(hit&&hit.kind==='wall'&&Math.hypot(at.x-hit.x,at.y-hit.y)<=.45);
          }else{
            const steps=Math.max(1,Math.ceil(Math.hypot(at.x-p.x,at.y-p.y)/.05));
            let firstHit=null;
            for(let i=1;i<=steps;i++){const sx=p.x+(at.x-p.x)*i/steps,sy=p.y+(at.y-p.y)*i/steps;if(wall(w,sx,sy,.02)){firstHit={x:sx,y:sy};break;}}
            clearOrWallEdge=Boolean(firstHit&&Math.hypot(at.x-firstHit.x,at.y-firstHit.y)<=.45);
          }
        }
        let snapped=null;
        if(sameLayer&&!deepInObstacle&&clearOrWallEdge){
          const backDir=unit(p.x-at.x,p.y-at.y);
          for(let back=.05;back<=.800001;back+=.05){
            const cx=at.x+backDir.x*back,cy=at.y+backDir.y*back,dist=Math.hypot(cx-p.x,cy-p.y);
            if(dist<.5)break;
            const cand=w.space?anchorPoint(w,active,{x:cx,y:cy,surfaceId:op.surfaceId||p.surfaceId},p):{x:cx,y:cy,z:0};
            if(canLand(cand)){snapped=cand;usedDist=dist;break;}
          }
        }
        if(!snapped){
          if(op.mode==='dash'){active.shifts--;return false;}
          throw new Error('位移目标位置不可达');
        }
        at=snapped;
      }
      if(op.mode==='dash'){
        const probe={...p},dx=(at.x-p.x)/12,dy=(at.y-p.y)/12;
        for(let i=0;i<12;i++)move(w,probe,dx,dy,.3);
        if(Math.hypot(probe.x-at.x,probe.y-at.y)>.35){active.shifts--;return false;}
      }
      spend(active,4+usedDist*.8);fx(w,'cast',p.x,p.y,{...source,abilityId,radius:.8,element:'space',z:p.z??0,surfaceId:p.surfaceId});
      if(op.mode==='dash'){const dx=(at.x-p.x)/12,dy=(at.y-p.y)/12;for(let i=0;i<12;i++)move(w,p,dx,dy,.3);p.invulnerable=Math.max(p.invulnerable||0,w.time+.25);}
      else{
        Object.assign(p,{x:at.x,y:at.y,...(w.space?{z:at.z,surfaceId:at.surfaceId,layer:at.layer}:{})});
        if(w.space&&w.companions?.length){
          for(const c of w.companions){
            if(!(c.hp>0)||c.surfaceId===p.surfaceId)continue;
            for(const [dx,dy] of [[-.8,0],[.8,0],[0,-.8],[0,.8],[0,0]]){
              const dest={x:p.x+dx,y:p.y+dy,z:p.z,surfaceId:p.surfaceId,layer:p.layer};
              const support=space.supportNear(w.space,dest.x,dest.y,p.z,p.surfaceId);
              if(support?.id!==p.surfaceId||Math.abs(support.height-p.z)>.05||!canLand(dest))continue;
              Object.assign(c,dest);delete c.nav;break;
            }
          }
        }
        fx(w,'cast',p.x,p.y,{...source,abilityId,radius:.8,element:'space',z:p.z??0,surfaceId:p.surfaceId});}

  return true;
}
function handleStatus(w,active,op,event,{p,caster,range,maxRadius,areaScale,shieldCap,abilityId,source}){
      if(typeof op.key!=='string'||!op.key.trim()||op.key.length>32)throw new Error('状态标记须为1—32字');
      if(op.label!==undefined&&(typeof op.label!=='string'||!op.label.trim()||op.label.length>32))throw new Error('状态名称须为1—32字');
      if(op.element!==undefined&&!ELEMENTS.includes(op.element))throw new Error('状态元素无效');
      const target=targetsFor(w,caster.team).find(e=>e.id===op.targetId&&e.hp>0);
      if(!target||distance(p,target)>=range+(caster.tier>=2?2:1)||!lineClear(w,p,target)||!scoped(w,active,target))return false;
      if(w.space&&op.surfaceId){const at=anchorPoint(w,active,{x:target.x,y:target.y,surfaceId:op.surfaceId},p);if(!space.sameSurface(at,target))return false;}
      const element=op.element||'fire',label=op.label||op.key;
      const previous=(target.statuses||[]).find(s=>s.abilityId===abilityId&&s.key===op.key&&s.until>w.time);
      if(op.consume===true){
        if(!previous)return false;
        spend(active,1);const rem=Math.max(0,previous.until-w.time);target.statuses=target.statuses.filter(s=>s!==previous);statusEvent(w,'status-expired',target,previous,{reason:'consumed'});
        damage(w,target,rem*previous.dps*1.25*(active.overcharged?1.35:1),{overcharged:active.overcharged,abilityId:abilityId,...source,element:previous.element,center:target});
        fx(w,'burst',target.x,target.y,{...source,abilityId,z:target.z??0,surfaceId:target.surfaceId,radius:.9,element:previous.element,until:w.time+.4});return true;
      }
      const isForbidden=Boolean(active.forbidden),isV2=Number(active.budgetVersion)>=2;
      const effSpec=resolveStatusEffect(op,{forbidden:isForbidden});
      const minDps=effSpec?0:0.1;
      const dps=bounded(op.damage===undefined&&effSpec?0:op.damage,minDps,isForbidden?40:(isV2?12:5),'状态每秒伤害'),duration=bounded(op.duration,.1,isForbidden?30:(isV2?16:8),'状态持续');
      const applyEffectTimers=()=>{
        if(!effSpec||target===w.player&&caster.preventHardControl)return;
        const until=w.time+duration;
        if(effSpec.effect==='charm'){target.charmUntil=Math.max(target.charmUntil||0,until);target.windup=0;target.rush=0;if(caster.kind==='hero'&&w.enemies.includes(target)&&abilityId)recordSpellControl(w,abilityId,1);}
        else if(effSpec.effect==='stun'){target.stunUntil=Math.max(target.stunUntil||0,until);target.windup=0;target.rush=0;if(caster.kind==='hero'&&w.enemies.includes(target)&&abilityId)recordSpellControl(w,abilityId,1);}
        else if(effSpec.effect==='weaken'){target.weakenUntil=Math.max(target.weakenUntil||0,until);target.weakenScale=Math.min(target.weakenScale??1,effSpec.weakenMult);if(caster.kind==='hero'&&w.enemies.includes(target)&&abilityId)recordSpellControl(w,abilityId,1);}
      };
      if(previous){
        const nextDps=Math.max(previous.dps,dps),until=Math.max(previous.until,w.time+duration),extension=until-previous.until;
        const elementChanged=element!==previous.element,dpsUpgraded=nextDps>previous.dps+1e-9,effectChanged=Boolean(effSpec&&previous.effect!==effSpec.effect);
        if(!dpsUpgraded&&extension<=1e-9&&!elementChanged&&!effectChanged)return false;
        const oldRemaining=Math.max(0,previous.until-w.time),newRemaining=Math.max(0,until-w.time);
        const cost=(dpsUpgraded?Math.max(0,nextDps*newRemaining-previous.dps*oldRemaining):(extension>1e-9?previous.dps*extension:0))+(effectChanged?effSpec.cost:0);
        if(cost>0)spend(active,cost);
        Object.assign(previous,{dps:nextDps,until,element,...(op.label?{label}:{}),...(effSpec?{effect:effSpec.effect,...(effSpec.executeThreshold!==null?{executeThreshold:effSpec.executeThreshold}:{})}:{})});
        applyEffectTimers();
        statusEvent(w,'status-refreshed',target,previous,{extension:Math.max(0,extension),cost});
      }else{
        if((target.statuses||[]).filter(s=>s.until>w.time).length>=16)throw new Error('同一目标同时最多维持16项状态');
        const totalCost=dps*duration+(effSpec?effSpec.cost:0);
        spend(active,totalCost);
        const status={id:id(w,'status'),...source,key:op.key,label:op.label||effSpec?.label||label,element,dps,startedAt:w.time,lastTick:w.time,until:w.time+duration,overcharged:active.overcharged,abilityId,...(effSpec?{effect:effSpec.effect,spreadGen:0,...(effSpec.executeThreshold!==null?{executeThreshold:effSpec.executeThreshold}:{})}:{})};
        (target.statuses??=[]).push(status);applyEffectTimers();statusEvent(w,'status-applied',target,status,{cost:totalCost});
      }

  return true;
}
function handlePush(w,active,op,event,{p,caster,range,maxRadius,areaScale,shieldCap,abilityId,source}){
      const force=bounded(op.force,.2,3,'推动距离');
      if(op.dx===undefined&&op.dy===undefined)throw new Error('推动方向无效');
      const e=targetsFor(w,caster.team).find(e=>e.id===op.targetId&&e.hp>0);
      if(!e||e===w.player&&caster.preventHardControl||distance(p,e)>range||!lineClear(w,p,e)||!scoped(w,active,e))return false;
      let rdx=op.dx,rdy=op.dy;
      if(!finite(rdx,rdy)||Math.hypot(rdx,rdy)<.01){
        const ex=e.x-p.x,ey=e.y-p.y;
        if(finite(ex,ey)&&Math.hypot(ex,ey)>.01){rdx=ex;rdy=ey;}
        else{rdx=active.aim?.x||1;rdy=active.aim?.y||0;}
      }
      const dir=unit(rdx,rdy);
      spend(active,force<=.6?force*.8:force*2);pushTarget(w,e,dir.x*force,dir.y*force,10);
      e.stunUntil=Math.max(e.stunUntil||0,w.time+.45);e.windup=0;e.rush=0;if(caster.kind==='hero'&&w.enemies.includes(e)&&abilityId)recordSpellControl(w,abilityId,1);fx(w,'wind',e.x,e.y,{...source,abilityId,z:e.z??0,surfaceId:e.surfaceId??null,radius:1});

  return true;
}
function handleDecoy(w,active,op,event,{p,caster,range,maxRadius,areaScale,shieldCap,abilityId,source}){
      const duration=bounded(op.duration,2,8,'诱饵持续');
      let at=anchorPoint(w,active,op,p);
      if(op.element!==undefined&&!ELEMENTS.includes(op.element))throw new Error('诱饵元素无效');
      const radius=bounded(op.radius??.3,.3,1.2,'诱饵半径');
      if(!finite(op.x,op.y)||distance(p,at)>range)throw new Error('诱饵位置超出范围');
      const obs=obstacles(w);
      const canPlace=cand=>{
        if(!finite(cand.x,cand.y)||distance(p,cand)>range)return false;
        if(!lineClear(w,p,cand)||w.space&&!space.sameSurface(p,cand)||wall(w,cand.x,cand.y,.3,cand.z))return false;
        if(w.space){const support=space.supportNear(w.space,cand.x,cand.y,cand.z??0,cand.surfaceId);if(!support||Math.abs(support.height-(cand.z??0))>=.55)return false;}
        return !obs.some(o=>Math.abs((o.z??0)-(cand.z??0))<1.1&&Math.hypot(o.x-cand.x,o.y-cand.y)<radius+space.obstacleRadius(o));
      };
      const plate=obs.find(o=>o.trigger==='plant-decoy'&&Math.abs((o.z??0)-(at.z??0))<1.1&&Math.hypot(o.x-at.x,o.y-at.y)<radius+space.obstacleRadius(o));
      if(plate){
        const baseAngle=Math.hypot(p.x-plate.x,p.y-plate.y)>.05?Math.atan2(p.y-plate.y,p.x-plate.x):Math.PI/2;
        const stepDist=radius+space.obstacleRadius(plate)+.08;
        // 点选古木压板本体时优先向施法者侧及周边 8 方向顺移至最近可落点，避免碰撞校验静默吞掉图腾。
        for(let i=0;i<8;i++){
          const angle=baseAngle+i*Math.PI/4;
          const next=anchorPoint(w,active,{...op,x:plate.x+Math.cos(angle)*stepDist,y:plate.y+Math.sin(angle)*stepDist},p);
          if(canPlace(next)){at=next;break;}
        }
      }
      if(!canPlace(at))return false;
      const expectedCasterId=active.caster?.casterId??'hero';
      spend(active,6+Math.max(0,radius-.3)*6);w.props.push({id:id(w,'decoy'),kind:'decoy',name:'元素图腾',...at,hp:24,maxHp:24,until:w.time+duration,radius,element:op.element||'plant',owner:active.id,...source,casterId:expectedCasterId,overcharged:active.overcharged,abilityId});

  return true;
}
function handleShield(w,active,op,event,{p,caster,range,maxRadius,areaScale,shieldCap,abilityId,source}){
      const isForbidden=Boolean(active.forbidden),isV2=Number(active.budgetVersion)>=2;
      const cap=isForbidden?Math.max(shieldCap,300):shieldCap;
      const amount=bounded(op.amount,1,isForbidden?200:(isV2?60:30),'护盾'),duration=bounded(op.duration,.5,isForbidden?30:(isV2?12:6),'护盾持续');spend(active,amount*.8);
      const beforeShield=p.shield??0;
      p.shield=Math.min(cap,beforeShield+amount);p.shieldUntil=Math.max(p.shieldUntil??0,w.time+duration);
      if(caster.kind==='hero'&&abilityId&&p.shield>beforeShield)recordSpellShield(w,abilityId,p.shield-beforeShield);
      fx(w,'shield',p.x,p.y,{...source,abilityId,z:p.z??0,surfaceId:p.surfaceId??null,radius:1.1});

  return true;
}
function handleBuff(w,active,op,event,{p,caster,range,maxRadius,areaScale,shieldCap,abilityId,source}){
      if((active.caster?.kind??'hero')!=='hero')throw new Error('仅玩家施法者可使用自身增益');
      const spec=resolveBuffSpec(op,{forbidden:Boolean(active.forbidden)});
      spend(active,spec.cost);
      applyHeroBuff(p,w.time,spec,{abilityId,forbidden:Boolean(active.forbidden)});
      fx(w,'shield',p.x,p.y,{...source,abilityId,z:p.z??0,surfaceId:p.surfaceId??null,radius:1.25,element:spec.element||'space'});
      eventRecord(w,'hero-buff',{kind:spec.kind,label:spec.label,amount:spec.amount,duration:spec.duration,element:spec.element,abilityId});
      return true;
}
const OP_HANDLERS={projectile:handleProjectile,steer:handleSteer,despawn:handleDespawn,marker:handleMarker,burst:handleBurstField,field:handleBurstField,beam:handleBeam,shift:handleShift,status:handleStatus,push:handlePush,decoy:handleDecoy,shield:handleShield,buff:handleBuff};
return function applyOps(w,active,ops,event){
  const p=resolveCasterEntity(w,active.caster);
  // 停机期间禁止持续控制，已经发出的弹体仍按 impact 契约结算。
  if(event.type==='tick'&&active.caster&&active.caster.kind!=='hero'){
    // 不可破坏的旧维护站没有生命字段，以点亮状态表示在役。
    const liveBeacon=active.caster.kind==='anchor'&&p?.kind==='beacon'&&p.active&&p.hp===undefined;
    if(!p||p.stasis||!(p.hp>0||liveBeacon))return;
  }
  if(!p)throw new Error('施法者已不在当前世界');
  const caster=active.caster??buildCasterContext('hero',p),{range,maxRadius,shieldCap}=caster,abilityId=active.abilityId??active.skillId;
  const heroAreaBonus=caster.kind==='hero'?getBuffPower(p,'area',w.time):0;
  const areaScale=caster.areaScale*(1+heroAreaBonus);
  const source={castId:active.id,team:caster.team,casterKind:caster.kind,...(caster.kind!=='hero'&&p.id?{casterEntityId:p.id}:{}),damageScale:caster.damageScale,heroDamageCapPerCast:caster.heroDamageCapPerCast,preventHardControl:caster.preventHardControl};
  for(const op of ops){
    if(!op||typeof op.type!=='string')throw new Error('能力动作不完整');
    const available=caster.tier>=2?['projectile','steer','despawn','marker','burst','beam','shift','field','status','push','shield','decoy','buff','end']:['projectile','steer','despawn','marker','burst','beam','end'];
    if(op.type==='end'){active.finished=true;emitSimSpellOp(w,active,op,{applied:true,abilityId});continue;}
    if(!available.includes(op.type)||caster.allowedOps&&!caster.allowedOps.includes(op.type))throw new Error('当前成长阶段尚不支持这个作用：'+op.type);
    if(!Object.hasOwn(OP_HANDLERS,op.type))throw new Error('未知能力动作：'+op.type);
    if(OP_HANDLERS[op.type](w,active,op,event,{p,caster,range,maxRadius,areaScale,shieldCap,abilityId,source})){
      active.operations++;emitSimSpellOp(w,active,op,{applied:true,abilityId});
    }
  }
};
}
