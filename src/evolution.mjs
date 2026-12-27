import { registerSimSystem, unregisterSimSystem, emitSimDamage } from './sim-hooks.mjs';
import { dirnameCompat } from './crypto-compat.mjs';
import { seedNumber, isV3Plus, v3SpawnSafe, GENERATOR_VERSION_V4 } from './generator.mjs';
import { keyAt } from './chunk-key.mjs';
import { isMission } from './missions.mjs';
import { sameSurface, supportNear, surfaces, inside, isSolidObstacle } from './space.mjs';
import { wall, distance, damage, targetsFor, note } from '../world.mjs';
import { ensureStationEvolution, createLocalMaintenanceManager } from './station-evolution.mjs';
import { adaptationCounter, attachEliteOrgans, COUNTER_ELEMENT } from './monster-affixes.mjs';

export const EVOLUTION_SYSTEM_ID='evolution';
export { COUNTER_ELEMENT };
export const ADAPT_AFFIXES=Object.freeze(['adapt-fire','adapt-ice','adapt-lightning','adapt-plant','adapt-wind','adapt-shadow','adapt-space','adapt-carapace','adapt-volatile']);
const elements=['fire','wind','lightning','ice','plant','space','shadow'];

let defaultMaintenanceManager = createLocalMaintenanceManager();
export function setDefaultMaintenanceManager(manager) {
  defaultMaintenanceManager = manager || createLocalMaintenanceManager();
  return defaultMaintenanceManager;
}

export function getDefaultMaintenanceManager() {
  return defaultMaintenanceManager;
}

/** 未知源系使用冰系作为相克回退。 */
export function counterElementFor(element){return COUNTER_ELEMENT[element]??'ice';}

/** 存档中仅保存无符号整数种子，恢复后继续相同随机序列。 */
export function nextWorldRandom(w){
  w.ext??={};
  const previous=Number.isInteger(w.ext.rng)?w.ext.rng>>>0:(seedNumber(w.seed)||1111)>>>0;
  const seed=(Math.imul(1664525,previous)+1013904223)>>>0;w.ext.rng=seed;return seed/4294967296;
}

/** 新建并按六十秒指数窗口衰减累计遥测。 */
function decayTelemetry(w,zoneKey){
  const records=(w.ext??={}).combatTelemetry??={};
  const rec=records[zoneKey]??={updatedAt:w.time,total:0,byElement:Object.fromEntries(elements.map(el=>[el,0])),meleeTotal:0,rangedTotal:0,distanceWeightedSum:0};
  const decay=Math.exp(-Math.max(0,w.time-rec.updatedAt)/60);
  for(const key of ['total','meleeTotal','rangedTotal','distanceWeightedSum'])rec[key]*=decay;
  for(const el of elements)rec.byElement[el]*=decay;
  rec.updatedAt=w.time;return rec;
}

/** 每笔伤害同时写入当前区块和全局聚合，忽略非有限输入。 */
export function recordCombatTelemetry(w,zoneKey,{element,damage,distance:range=0,isMelee=false}){
  if(!Number.isFinite(damage)||damage<=0)return;
  for(const key of new Set([zoneKey||'global','global'])){
    const rec=decayTelemetry(w,key);rec.total+=damage;
    if(elements.includes(element))rec.byElement[element]+=damage;
    rec[isMelee?'meleeTotal':'rangedTotal']+=damage;
    rec.distanceWeightedSum+=damage*(Number.isFinite(range)?Math.max(0,range):0);
  }
}

/** 返回衰减后的累计值、源系占比与伤害加权距离。 */
export function summarizeTelemetry(w,zoneKey='global'){
  let rec=decayTelemetry(w,zoneKey);
  if(rec.total<=0 && zoneKey!=='global'){
    const neighbors=[];
    if(/^-?\d+,-?\d+$/.test(zoneKey)){
      const [cx,cy]=zoneKey.split(',').map(Number);
      for(let dy=-1;dy<=1;dy++)for(let dx=-1;dx<=1;dx++){
        const key=(cx+dx)+','+(cy+dy);
        if((dx||dy) && w.ext.combatTelemetry[key])neighbors.push(decayTelemetry(w,key));
      }
    }
    rec={...rec,byElement:{...rec.byElement}};
    for(const neighbor of neighbors){
      for(const key of ['total','meleeTotal','rangedTotal','distanceWeightedSum'])rec[key]+=neighbor[key];
      for(const el of elements)rec.byElement[el]+=neighbor.byElement[el];
    }
    if(rec.total<=0)rec=decayTelemetry(w,'global');
  }
  const dominant=elements.reduce((best,el)=>rec.byElement[el]>rec.byElement[best]?el:best,elements[0]);
  const dominantElement=rec.total>0&&rec.byElement[dominant]>0?dominant:null;
  return {...rec,byElement:{...rec.byElement},dominantElement,
    elementShares:Object.fromEntries(elements.map(el=>[el,rec.total>0?rec.byElement[el]/rec.total:0])),
    meleeRatio:rec.total>0?rec.meleeTotal/rec.total:0,rangedRatio:rec.total>0?rec.rangedTotal/rec.total:0,
    averageDistance:rec.total>0?rec.distanceWeightedSum/rec.total:0};
}

/** 根据主导源系及近远程伤害构成生成最多两项适应。 */
export function computeAdaptations(telemetry,maxCount=2){
  if(!(telemetry?.total>0))return [];
  const dominant=elements.reduce((best,el)=>(telemetry.byElement?.[el]||0)>(telemetry.byElement?.[best]||0)?el:best,elements[0]);
  const result=[];
  if(telemetry.byElement?.[dominant]>0)result.push(`adapt-${dominant}`);
  const melee=telemetry.meleeTotal/telemetry.total,range=telemetry.distanceWeightedSum/telemetry.total;
  if(melee>=.55||range<=3)result.push('adapt-carapace');
  else if(telemetry.rangedTotal/telemetry.total>=.65||telemetry.total>=120)result.push('adapt-volatile');
  return result.slice(0,Math.max(0,maxCount));
}

/** 区块归属优先使用实体持久键。 */
const zoneFor=entity=>entity.ownerChunk||(Number.isFinite(entity.x)&&Number.isFinite(entity.y)?keyAt(entity):'global');

/** 统一校验同层支撑、墙体、楼梯洞口和实体碰撞。 */
function placement(w,x,y,z=0,surfaceId=null){
  if(isV3Plus(w.space?.terrainOptions?.version) && v3SpawnSafe(x,y,1))return null;
  // 仅在 V4 持久世界将前哨南院的孢巢安全半径扩至 24m，保护挂机和初入世界的玩家免遭门前孵化怪击杀，保持 V1/V2/V3 行为不变。
  if (w.space?.terrainOptions?.version === GENERATOR_VERSION_V4
    && w.space?.terrainOptions?.worldKind === 'persistent'
    && Math.hypot(x - 16, y - 29) <= 24) return null;
  let at={x,y,z,surfaceId,layer:'ground'};
  if(w.space){
    const support=supportNear(w.space,x,y,z,surfaceId);
    if(!support||Math.abs(support.height-z)>.45||support.zEnd!==undefined)return null;
    if(surfaces(w.space).some(s=>(s.zEnd!==undefined||s.holes?.length)&&(
      s.zEnd!==undefined?inside(at,s.rect,-.7):s.holes.some(h=>inside(at,h,-.7)))))return null;
    at={x,y,z:support.height,surfaceId:support.id,layer:support.layer??'ground'};
  }
  if(wall(w,x,y,.4,at.z))return null;
  if([...(w.obstacles||[]),...w.props,...w.enemies].some(e=>e.hp!==0&&(isSolidObstacle(e,w.time)||w.enemies.includes(e))&&distance(e,at)<1.1))return null;
  return at;
}

/** 在巢穴周边按种子选择合法孵化位置。 */
function hatch(w,nest){
  for(let attempt=0;attempt<16;attempt++){
    const angle=nextWorldRandom(w)*Math.PI*2,radius=1.4+nextWorldRandom(w)*1.4;
    const at=placement(w,nest.x+Math.cos(angle)*radius,nest.y+Math.sin(angle)*radius,nest.z??0,nest.surfaceId??null);
    if(!at)continue;
    const kind=nextWorldRandom(w)<.5?'rusher':'ranger',hp=kind==='rusher'?28:24;
    const child={id:`evolution-child-${w.nextId++}`,kind,name:kind==='rusher'?'适应突袭兽':'适应哨兵',...at,ownerChunk:zoneFor(nest),
      homeX:at.x,homeY:at.y,homeZ:at.z,hp,maxHp:hp,elite:false,cooldown:0,windup:0,rush:0,attackX:0,attackY:0,burnUntil:0,stunUntil:0,
      hatched:true,adaptations:[...nest.adaptations]};
    if(child.adaptations.length)attachEliteOrgans(child);
    w.enemies.push(child);nest.childIds.push(child.id);return true;
  }
  return false;
}

/** 在扣血后的钩子中反馈抗性、剥离甲壳并结算一次相克追伤。 */
export function applyAdaptationDamage(w,target,amount,source={}){
  if(source.evolutionBonus||!target.adaptations?.length||!(amount>0))return;
  const counter=adaptationCounter(target,source.element);
  let refund=elements.includes(source.element) && target.adaptations.includes('adapt-'+source.element) ? amount*.35 : 0;
  if(target.adaptations.includes('adapt-carapace')){
    target.carapaceHits??=0;target.carapaceHits+=counter?3:1;
    if(!counter)refund+=amount*.2;
    if(target.carapaceHits>=3)target.adaptations=target.adaptations.filter(a=>a!=='adapt-carapace');
  }
  if(target.adaptations.length&&(target.elite||target.boss||target.archetype))attachEliteOrgans(target);
  if(target.hp<=0 || source._abyssMitigated || target.abyssBreakUntil>w.time)refund=0;
  if(target.hp>0 && refund>0){target.hp=Math.min(target.maxHp??target.hp+amount,target.hp+refund);target.adaptationFeedbackUntil=w.time+.5;}
  if(counter && target.hp>0 && !source._abyssMitigated){
    target.adaptationBrokenUntil=w.time+2;
    if(target.boss || target.elite || target.archetype){
      target.staggerUntil=Math.max(target.staggerUntil||0,w.time+3);
      if(!source.preventHardControl)target.stunUntil=Math.max(target.stunUntil||0,w.time+1.2);
      note(w,`${target.name}被相克击破，陷入 3 秒易伤失衡！`,'combat');
    }
    const extra=Math.min(target.hp,amount*.5);target.hp=Math.max(0,target.hp-extra);
    if(extra>0)emitSimDamage(w,target,extra,{...source,evolutionBonus:true});
  }
  if(target.adaptations.includes('adapt-volatile')&&!target.volatileTriggered&&(target.hp<=0||amount>=12)){
    target.volatileTriggered=true;target.volatilePulseAt=w.time+.8;
    w.effects.push({id:`evolution-warning-${w.nextId++}`,kind:'marker',x:target.x,y:target.y,z:target.z??0,surfaceId:target.surfaceId??null,radius:2,element:'fire',until:target.volatilePulseAt});
    (w.ext.volatilePulses??=[]).push({x:target.x,y:target.y,z:target.z??0,surfaceId:target.surfaceId??null,pulseAt:target.volatilePulseAt});
  }
}

/** 扣血后只记录玩家对敌军的伤害，追伤不重复纳入遥测。 */
function onDamage(w,target,amount,source={}){
  if(source.evolutionBonus)return;
  if(w.enemies.includes(target)&&source.team!=='enemy'&&source.team!=='environment'&&(!source.casterKind||source.casterKind==='hero')){
    if(source.element)(w.ext??={}).lastHeroElement=source.element;
    const origin=source.center??w.player,range=distance(origin,target);
    recordCombatTelemetry(w,zoneFor(target),{element:source.element,damage:amount,distance:range,isMelee:!source.abilityId&&!source.element||source.kind==='melee'});
  }
  applyAdaptationDamage(w,target,amount,source);
}

/** 保持蓝图不变，只为指定行动与持久世界返回演化叠加描述。 */
export function missionOverlays(missionId,seed,flags){
  if(flags?.disableEvolution===true||flags?.enableEvolution===false)return [];
  return missionId==='R'||!isMission(missionId)?[{system:EVOLUTION_SYSTEM_ID,missionId,spawnSporeNest:true,enableMaintenance:true}]:[];
}

/** 显式注册演化系统；导入模块不会污染全局模拟注册表。 */
export function registerEvolutionSystem({manager}={}){
  const system={id:EVOLUTION_SYSTEM_ID,priority:30,overlay:missionOverlays,onDamage,
    onEnter(w,ctx={}){
      w.ext??={};w.ext.evolutionEnabled=(ctx.overlays||[]).some(o=>o.system===EVOLUTION_SYSTEM_ID);
      if((ctx.overlays||[]).some(o=>o.system===EVOLUTION_SYSTEM_ID&&o.enableMaintenance)){
        for(const prop of w.props)if(prop.kind==='beacon'&&prop.active)ensureStationEvolution(w,prop);
      }
      const activeManager = manager ?? getDefaultMaintenanceManager();
      activeManager?.onEnter?.(w, ctx);
      const overlay=(ctx.overlays||[]).find(o=>o.system===EVOLUTION_SYSTEM_ID&&o.spawnSporeNest);
      if(!overlay||w.ext?.sporeNestSettled||w.enemies.some(e=>e.kind==='spore-nest'))return;
      for(let attempt=0;attempt<48;attempt++){
        const angle=nextWorldRandom(w)*Math.PI*2,radius=9+nextWorldRandom(w)*9;
        const at=placement(w,w.player.x+Math.cos(angle)*radius,w.player.y+Math.sin(angle)*radius,w.player.z??0,w.player.surfaceId??null);
        if(!at||distance(at,w.camp??w.player)<6)continue;
        w.enemies.push({id:`evolution-nest-${w.nextId++}`,kind:'spore-nest',name:'孢巢',...at,ownerChunk:zoneFor(at),hp:100,maxHp:100,
          hatchAt:w.time+8,childIds:[],adaptations:[],burnUntil:0,stunUntil:0});break;
      }
      w.ext.sporeNestSettled=true;
    },
    step(w,dt){
      for(const nest of w.enemies.filter(e=>e.kind==='spore-nest'&&e.hp>0)){
        nest.hatchAt??=w.time+8;nest.childIds??=[];nest.adaptations??=[];
        nest.childIds=nest.childIds.filter(id=>w.enemies.some(e=>e.id===id&&e.hp>0));
        if(distance(w.player,nest)>22||w.time<nest.hatchAt||nest.childIds.length>=3)continue;
        nest.adaptations=computeAdaptations(summarizeTelemetry(w,zoneFor(nest)));
        if(nest.adaptations.length)attachEliteOrgans(nest);
        if(hatch(w,nest))nest.hatchAt=w.time+10;
      }
      const pulses=w.ext?.volatilePulses||[];
      for(const pulse of pulses)if(w.time>=pulse.pulseAt){
        for(const target of targetsFor(w,'enemy'))if(sameSurface(pulse,target) && distance(pulse,target)<=2)damage(w,target,12,{team:'enemy',element:'fire'});
        w.effects.push({id:`evolution-pulse-${w.nextId++}`,kind:'burst',x:pulse.x,y:pulse.y,z:pulse.z,surfaceId:pulse.surfaceId,radius:2,element:'fire',until:w.time+.45});
      }
      if(pulses.length)w.ext.volatilePulses=pulses.filter(p=>p.pulseAt>w.time);
      const activeManager = manager ?? getDefaultMaintenanceManager();
      activeManager?.step?.(w, dt);
    },
    onBeaconLit(w,prop,ctx={}){
      if(w.ext?.evolutionEnabled===false||prop.kind!=='beacon')return;
      ensureStationEvolution(w,prop);
      const telemetry=summarizeTelemetry(w,zoneFor(prop));
      const dataDir=ctx.dataDir||(ctx.store?.filename&&ctx.store.filename!==':memory:'?dirnameCompat(ctx.store.filename):undefined);
      const activeManager = manager ?? getDefaultMaintenanceManager();
      activeManager?.enqueue?.(w,prop,{dominantElement:telemetry.dominantElement,adaptations:computeAdaptations(telemetry),dataDir,sessionKey:ctx.sessionKey,scheduler:ctx.scheduler,ledger:ctx.ledger});
    },
    onChunkLoad(w){
      const activeManager = manager ?? getDefaultMaintenanceManager();
      activeManager?.step?.(w);
    },
    onChunkUnload(){/* 站点协议已保存在扩展状态中，卸载实体无需迁移函数或闭包。 */}
  };
  registerSimSystem(system);return system;
}

export const unregisterEvolutionSystem=()=>unregisterSimSystem(EVOLUTION_SYSTEM_ID);
