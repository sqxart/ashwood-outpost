import { AFFIX_CATALOG, ARCHETYPES, BOSS_CATALOG, MONSTER_CATALOG, SPECIES_CATALOG, V58_AFFIX_IDS } from '../public/monster-catalog.mjs';
import { damage, distance, lineClear, move, navigation, note, targetsFor, wall } from '../world.mjs';
import { hash, seedNumber } from './generator.mjs';
import { sameSurface, supportNear, isSolidObstacle, obstacleRadius } from './space.mjs';
import { registerSimSystem, unregisterSimSystem } from './sim-hooks.mjs';
import { keyAt } from './chunk-key.mjs';
import { PRIMITIVE_ELEMENTS, NATIVE_TELEGRAPH_DELAY, synthesizeEnemyPrimitive, executeEnemyPrimitive,
  queueEnemyPrimitiveTelegraph, stepQueuedEnemyPrimitives, fireEnemyBeam,
  position, enemyEffect as effect, enemyField as field, enemyBeam as beam,
  enemyTargetsNear as near, enemyHit as hit, fireMonsterBolt } from './enemy-primitives.mjs';
import { maybeOfferCapturedSpell, noteHeavyHit, spawnManaRapidOrb, stepEncounterDirector } from './encounter-director.mjs';

const directorWorldOps = Object.freeze({ wall, lineClear, navigation, move, note });

export { AFFIX_CATALOG, ARCHETYPES, fireMonsterBolt };
export const MONSTER_AFFIXES_SYSTEM_ID = 'monster-affixes';
export const COUNTER_ELEMENT=Object.freeze({fire:'ice',ice:'fire',lightning:'plant',plant:'lightning',wind:'shadow',shadow:'wind',space:'space'});
export function adaptationCounter(target,element){
  return target.adaptations?.some(id => id.startsWith('adapt-') && id !== 'adapt-space'
    && Object.hasOwn(COUNTER_ELEMENT,id.slice(6)) && COUNTER_ELEMENT[id.slice(6)] === element);
}
export function legacyAdaptResistance(target,element){
  return (Object.hasOwn(COUNTER_ELEMENT,element) && target.adaptations?.includes('adapt-'+element) ? .35 : 0)
    + (target.adaptations?.includes('adapt-carapace') && !adaptationCounter(target,element) ? .2 : 0);
}
const ids = Object.keys(AFFIX_CATALOG);
const legacyIds = ids.filter(id => !V58_AFFIX_IDS.includes(id));
const ORGAN_BY_ELEMENT = Object.freeze({
  fire: 'organ-crystal-spines', lightning: 'organ-crystal-spines', space: 'organ-crystal-spines',
  ice: 'organ-bone-shield', plant: 'organ-venom-sac', wind: 'organ-shadow-wings', shadow: 'organ-shadow-wings',
});
const controlled = (w,e) => e.fall || e.stunUntil>w.time || e.freezeUntil>w.time || e.rootUntil>w.time;
const has = (e,id) => e.spellAffixes?.includes(id);

/** 为双词缀、适应演化或秘典精锐挂载最多 2 个深渊器官 GLB；保留深渊演化已分配的器官。 */
export function attachEliteOrgans(e) {
  if (!e || e.passiveTarget || (Array.isArray(e.abyssOrgans) && e.abyssOrgans.length > 0)) return e?.abyssOrgans;
  const organs = [];
  const add = id => { if (id && !organs.includes(id) && organs.length < 2) organs.push(id); };
  for (const ad of e.adaptations || []) {
    if (ad === 'adapt-carapace') add('organ-bone-shield');
    else if (ad === 'adapt-volatile') add('organ-venom-sac');
    else add(ORGAN_BY_ELEMENT[ad.slice(6)]);
  }
  for (const id of e.spellAffixes || []) add(ORGAN_BY_ELEMENT[AFFIX_CATALOG[id]?.element]);
  if (e.codexElite || e.nativePrimitive) add('organ-arcane-halo');
  for (const el of e.directorElements || []) add(ORGAN_BY_ELEMENT[el]);
  if (organs.length) e.abyssOrgans = organs;
  return e.abyssOrgans;
}

export function rollMonsterAffixes({seed,entityId,level=1,count,affixBonusChance=0,extraMinAffix=0,includeV58=true}={}) {
  const pool=includeV58?ids:legacyIds;
  const key=seedNumber(JSON.stringify([seed,entityId,level]));
  const pairChance=Math.max(.3,affixBonusChance);
  const n=Math.min(2,Math.max(1,extraMinAffix,count??(hash(key,0,0,1)<pairChance?2:1)));
  const first=pool[Math.floor(hash(key,0,0,2)*pool.length)];
  const others=pool.filter(id=>AFFIX_CATALOG[id].element!==AFFIX_CATALOG[first].element);
  return [first,others[Math.floor(hash(key,0,0,3)*others.length)]].slice(0,n);
}

export function tuneMonster(w,e) {
  if(e.passiveTarget){
    if(e.spellAffixes?.length)e.spellAffixes=[];
    delete e.nativePrimitive;
    return;
  }
  const tuning=w.combatTuning;
  if((tuning || w.ext?.evolutionEnabled || e.directorNative) && (e.elite || e.boss || e.directorNative) && !e.nativePrimitive){
    const telemetry=w.ext?.combatTelemetry;
    e.nativePrimitive=synthesizeEnemyPrimitive({seed:w.seed,entityId:e.id,telemetry:telemetry?.[keyAt(e)]||telemetry?.global,
      element:BOSS_CATALOG[e.bossProfile]?.element??e.directorElements?.[0],
      telegraph:e.directorNative?NATIVE_TELEGRAPH_DELAY:0});
  }
  if(!tuning || e.tunedDifficulty===tuning.id || e.echoUntil || !(e.maxHp>0))return;
  const tier=Number(w.mission?.id?.match(/^T([3-5])$/)?.[1])||0;
  if(!e.archetype && tier && /:guard-(ground|upper|basement)$/.test(e.id)){
    e.archetype=e.kind==='ranger'?'spell-weaver':tier===4?'spore-bomber':'shieldbearer';
  }
  const role=MONSTER_CATALOG[e.archetype], fraction=e.hp/e.maxHp;
  if(role){e.kind=role.kind;e.name=role.name;}
  e.baseMaxHp??=role?.hp??e.maxHp;
  e.maxHp=Math.round(e.baseMaxHp*(tuning.hpMult??1));
  e.hp=fraction*e.maxHp;
  const level=tier||w.mission?.floor||((w.mission?.roomIndex??0)+1);
  const guaranteed=e.elite||e.kind==='elite'||e.maxHp>=100||tier||w.mission?.roomIndex>=1||e.hatched;
  const eligible=guaranteed||tuning.extraMinAffix>0||hash(seedNumber(e.id),seedNumber(w.seed),level,9)<tuning.affixBonusChance;
  if(e.spellAffixes==null || e.tunedDifficulty && e.tunedDifficulty!==tuning.id)
    e.spellAffixes=eligible?rollMonsterAffixes({seed:w.seed,entityId:e.id,level,...tuning,includeV58:Boolean(e.squadId||e.ambushId)}):[];
  if(e.elite||e.boss||e.codexElite||e.adaptations?.length||(e.spellAffixes?.length>=2))attachEliteOrgans(e);
  e.tunedDifficulty=tuning.id;
}

export function monsterSpeed(w,e){
  const speed=(w.combatTuning?.speedMult??1)*(has(e,'tailwind-haste')?1.28:1)*(e.wardHasteUntil>w.time?1.25:1);
  return w.mission?.kind==='abyss'?Math.min(1.45,speed):speed;
}
export function monsterCooldown(w,e){
  return (w.combatTuning?.cooldownMult??1)*(has(e,'tailwind-haste')?.8:1);
}

export function disperseWeaverOrbs(w,origin){
  for(const b of w.projectiles){
    if(b.tag!=='weaver-orb'||b.team!=='enemy'||distance(origin,b)>3||!lineClear(w,origin,b))continue;
    const angle=Math.atan2(b.y-origin.y,b.x-origin.x);
    b.turnRate=0;b.vx=4*Math.cos(angle);b.vy=4*Math.sin(angle);
  }
}
export function steerMonsterBolt(w,b,dt){
  if(!b.turnRate || b.team!=='enemy')return;
  const target=targetsFor(w,'enemy').find(e=>(e.id??'hero')===b.targetId && e.hp>0);
  if(!target)return;
  const angle=Math.atan2(b.vy,b.vx), desired=Math.atan2(target.y-b.y,target.x-b.x);
  const delta=Math.atan2(Math.sin(desired-angle),Math.cos(desired-angle));
  const heading=angle+Math.max(-b.turnRate*dt,Math.min(b.turnRate*dt,delta)), speed=Math.hypot(b.vx,b.vy);
  b.vx=Math.cos(heading)*speed;b.vy=Math.sin(heading)*speed;
}
function burst(w,at,r,amount,element){
  effect(w,'burst',at,r,element);
  const targets=near(w,at,r);
  for(const t of targets)hit(w,t,amount,element,at);
  return targets;
}
export function shieldFaces(w,e,dx,dy,dz=0){
  if(e.archetype!=='shieldbearer'||e.shieldBrokenUntil>w.time)return false;
  const faceX=e.faceX??w.player.x-e.x, faceY=e.faceY??w.player.y-e.y;
  const lengths=Math.hypot(faceX,faceY)*Math.hypot(dx,dy,dz);
  return lengths>0 && (dx*faceX+dy*faceY)/lengths>.26;
}
export function applyShieldbearerBlock(w,e,amount,source={}){
  if(e.archetype!=='shieldbearer')return amount;
  if(e.shieldBrokenUntil>w.time)return amount*1.25;
  if(source.kind==='earth-shatter'||source.kind==='refract-beam'||source.overcharged||amount>=26){
    e.shieldBrokenUntil=w.time+3;
    note(w,'裂岩重盾卫的塔盾已碎，失衡 3 秒。','combat');
    effect(w,'burst',e,1.2,'fire',.5,{label:'碎盾'});
    return amount*1.25;
  }
  const origin=source.origin??source.center??w.player;
  const ranged=source.kind==='projectile'||source.kind==='beam'||Boolean(source.abilityId);
  return ranged && shieldFaces(w,e,origin.x-e.x,origin.y-e.y,(origin.z??0)-(e.z??0))?amount*.3:amount;
}

function explodeBomber(w,e,killed) {
  if(e.detonated)return;
  e.detonated=true;e.fuseUntil=0;
  burst(w,e,killed?1.8:2.6,killed?9:16,'plant');
  if(!killed){e.hp=0;field(w,e,2.6,4.5,3,'plant',{preventHardControl:true});}
}
function weaveWard(w,e){
  const allies=w.enemies.filter(t=>t!==e && t.hp>0 && (t.hp<t.maxHp||['rusher','elite'].includes(t.kind)) &&
    distance(t,e)<=9 && lineClear(w,e,t));
  allies.sort((a,b)=>a.hp/a.maxHp-b.hp/b.maxHp || distance(e,a)-distance(e,b));
  if(!allies.length)return;
  const first=allies[0];first.wardShield=22;first.wardHasteUntil=w.time+3;first.wardShieldUntil=w.time+3;
  beam(w,e,first,'ice');e.weaveUntil=w.time+5.5*monsterCooldown(w,e);
}
/** 到期召唤物直接消散；删除旧检查点中的实体行，避免回到区块后复活。 */
export function removeExpiredSummons(w,deadline,afterSalvage=false){
  const expired=e=>e.echoUntil!=null&&(e.hp>0?e.echoUntil<=deadline:afterSalvage);
  if(!w.enemies.some(expired))return;
  w.enemies=w.enemies.filter(e=>{
    if(!expired(e))return true;
    // 已持有该实体引用的系统也须立即看到它已退场。
    e.hp=0;
    (w.removedEntityIds??=[]).push(e.id);
    return false;
  });
}

// 返回 true 表示该物种已消费本次 AI 步进。
export function stepArchetype(w,e,target,dt) {
  if(e.echoUntil!=null&&e.echoUntil<=w.time)return true;
  const d=distance(e,target), speed=monsterSpeed(w,e);
  if(e.archetype==='shieldbearer'){
    const length=Math.hypot(target.x-e.x,target.y-e.y)||1;
    e.faceX=(target.x-e.x)/length;e.faceY=(target.y-e.y)/length;
    return false;
  }
  if(e.archetype==='spore-bomber'){
    if(e.fuseUntil){if(w.time>=e.fuseUntil)explodeBomber(w,e,false);}
    else if(d<=2 && sameSurface(e,target) && lineClear(w,e,target)){
      e.fuseUntil=w.time+.75;effect(w,'telegraph',e,2.6,'plant',.75,{label:'孢囊即将爆裂'});
    }else{
      const dir=navigation(w,e,target);move(w,e,dir.x*3.2*speed*dt,dir.y*3.2*speed*dt,.3,false);
    }
    return true;
  }
  if(e.archetype!=='spell-weaver')return stepSpecies(w,e,target,dt,d,speed);
  if(!(e.weaveUntil>w.time))weaveWard(w,e);
  const clear=lineClear(w,e,target);
  // 深渊守卫缩短后撤距离，避免一路退到首领房的楼梯背面。
  const retreatRange=e.abyssArmedFloor ? 4 : 7.5;
  stride(w,e,target,dt,2.2*speed,retreatRange,11.5,clear);
  if(clear && !(e.orbUntil>w.time)){
    fireMonsterBolt(w,e,target,{tag:'weaver-orb',speed:4,damage:8,element:'space',turnRate:.72,life:4});
    e.orbUntil=w.time+3.2*monsterCooldown(w,e);
  }
  return true;
}
function landing(w,e,anchor,angle,radius){
  const x=anchor.x+Math.cos(angle)*radius,y=anchor.y+Math.sin(angle)*radius,z=e.z??0;
  const support=w.space?supportNear(w.space,x,y,z,e.surfaceId):null;
  if(w.space && (!support||Math.abs(support.height-z)>.45) || wall(w,x,y,.35,z))return null;
  if([...(w.obstacles??[]),...w.props].some(o=>isSolidObstacle(o,w.time)&&Math.abs((o.z??0)-z)<1.4&&Math.hypot(o.x-x,o.y-y)<.35+obstacleRadius(o)))return null;
  return {x,y,z:support?.height??z,surfaceId:support?.id??e.surfaceId??null,layer:support?.layer??e.layer??'ground'};
}

function safeLanding(w,e,anchor,angle,radius){
  for(const offset of [0,Math.PI/2,-Math.PI/2,Math.PI]){
    const point=landing(w,e,anchor,angle+offset,radius);
    if(point)return point;
  }
  return null;
}

function stride(w,e,target,dt,speed,min,max,clear=lineClear(w,e,target)){
  const d=distance(e,target);
  const direction=!clear||d>max?1:d<min?-1:0;
  if(!direction)return;
  const dir=navigation(w,e,target);
  // 寻路窗无法一次绕过整座楼梯时，同层守卫经可见的直角拐点靠近玩家。
  if(e.abyssArmedFloor && direction===1 && !dir.x && !dir.y && e.surfaceId===target.surfaceId){
    for(const [x,y] of [[target.x,e.y],[e.x,target.y]]){
      const at={x,y,z:e.z,surfaceId:e.surfaceId};
      if(!wall(w,x,y,.35,e.z) && lineClear(w,e,at) && lineClear(w,at,target)){
        const length=Math.hypot(x-e.x,y-e.y);
        if(length>.5){dir.x=(x-e.x)/length;dir.y=(y-e.y)/length;break;}
      }
    }
  }
  move(w,e,dir.x*direction*speed*dt,dir.y*direction*speed*dt,.3,false);
}

function knockAway(w,target,center,travel){
  const dx=target.x-center.x,dy=target.y-center.y,length=Math.hypot(dx,dy);
  if(length>0)move(w,target,dx/length*travel,dy/length*travel,.3,true);
}

function spawnSpecies(w,at,archetype,lifetime,extra={}){
  const {kind,hp,name}=MONSTER_CATALOG[archetype];
  const e={...at,id:'monster-echo-'+w.nextId++,kind,archetype,name,team:'enemy',hp,maxHp:hp,
    homeX:at.x,homeY:at.y,homeZ:at.z,homeSurfaceId:at.surfaceId,
    cooldown:0,windup:0,rush:0};
  if(!extra.broodParentId)tuneMonster(w,e);
  Object.assign(e,extra,{echoUntil:w.time+lifetime});
  w.enemies.push(e);
}

export function releaseSpeciesCast(w,e){
  if(e.echoUntil!=null&&e.echoUntil<=w.time)return true;
  if(e.burrowedUntil && w.time>=e.burrowedUntil){
    const anchor=e.burrowTarget??w.player;
    delete e.burrowedUntil;delete e.burrowTarget;
    const point=safeLanding(w,e,anchor,0,1.1);
    if(point){Object.assign(e,point);delete e.nav;}
    const targets=near(w,e,2.1).filter(t=>!(t.invulnerable>w.time));
    burst(w,e,2.1,10,'plant');
    for(const t of targets)knockAway(w,t,e,.5);
    e.burrowAt=w.time+5.2*monsterCooldown(w,e);
    return true;
  }
  if(e.beamReleaseAt && w.time>=e.beamReleaseAt){
    delete e.beamReleaseAt;
    fireEnemyBeam(w,position(e),e.beamAngle,13,.55,11,'space');
    return true;
  }
  return false;
}

function stepSpecies(w,e,target,dt,d,speed){
  if(!Object.hasOwn(SPECIES_CATALOG,e.archetype))return false;
  if(releaseSpeciesCast(w,e))return true;
  const cool=monsterCooldown(w,e);
  const clear=sameSurface(e,target)&&lineClear(w,e,target);
  switch(e.archetype){
    case 'moss-burrower':
      if(e.burrowedUntil)return true;
      if(clear && d>=2.4 && d<=9.5 && !(e.burrowAt>w.time)){
        e.burrowedUntil=w.time+.7;e.invulnerable=e.burrowedUntil;e.burrowTarget=position(target);
        effect(w,'telegraph',e.burrowTarget,2.1,'plant',.7,{label:'苔岩潜地兽即将破土'});
        return true;
      }
      return false;
    case 'root-warden':
      if(clear && d<=6.5 && !(e.rootCastAt>w.time)){
        e.rootCastAt=w.time+5.8*cool;
        field(w,target,2.2,3,4,'plant',{preventHardControl:true,nativeRoot:true});
        for(const t of near(w,target,2.2))if(!(t.invulnerable>w.time))t.rootUntil=Math.max(t.rootUntil||0,w.time+1.1);
      }
      if(clear && d<=2.2 && !(e.rootStrikeAt>w.time)){
        e.rootStrikeAt=w.time+2.1*cool;
        hit(w,target,13,'plant',e);
      }
      stride(w,e,target,dt,.78*speed,0,2.2);
      return true;
    case 'prism-eye':
      if(e.beamReleaseAt)return true;
      if(clear && !(e.beamCastAt>w.time)){
        e.beamCastAt=w.time+4.2*cool;e.beamReleaseAt=w.time+.65;
        e.beamAngle=Math.atan2(target.y-e.y,target.x-e.x);
        effect(w,'telegraph',target,.55,'space',.65,{label:e.name,angle:e.beamAngle});
      } else stride(w,e,target,dt,2.2*speed,e.abyssArmedFloor ? 4 : 7.5,11.5);
      return true;
    case 'mycelia-broodmother': {
      if(!(e.hatchAt>w.time)){
        e.hatchAt=w.time+6.5*cool;
        if(w.enemies.filter(t=>t.broodParentId===e.id&&t.hp>0&&!(t.echoUntil<=w.time)).length<2){
          const at=safeLanding(w,e,e,0,1.8);
          if(at)spawnSpecies(w,at,'spore-bomber',14,{name:'菌丝幼体',hp:22,maxHp:22,broodParentId:e.id});
        }
      }
      if(clear && d<=5.5 && !(e.spitAt>w.time)){
        e.spitAt=w.time+3.8*cool;
        fireMonsterBolt(w,e,target,{tag:'brood-spit',speed:8.5,damage:8,element:'plant'});
      }
      stride(w,e,target,dt,2.2*speed,5.2,9);
      return true;
    }
    case 'shadow-hound': {
      if(clear && d>=4.2 && d<=9.5 && !(e.pounceAt>w.time)){
        const angle=Math.atan2(target.y-e.y,target.x-e.x);
        const point=safeLanding(w,e,target,angle,2.4);
        if(point){
          Object.assign(e,point);delete e.nav;
          effect(w,'burst',e,1.2,'shadow');
          const dodging=target.invulnerable>w.time, shadowUntil=target.shadowUntil||0;
          hit(w,target,9,'shadow',e);
          if(!dodging)target.shadowUntil=Math.max(shadowUntil,w.time+2.5);
          e.pounceAt=w.time+4.5*cool;
          return true;
        }
      }
      if(clear && d<=2.2 && !(e.biteAt>w.time)){
        e.biteAt=w.time+2.1*cool;
        hit(w,target,10,'shadow',e);
      }
      stride(w,e,target,dt,1.38*speed,0,2.2);
      return true;
    }
    case 'echo-mimic':
      if(clear && !(e.mimicAt>w.time)){
        const mimicEl=PRIMITIVE_ELEMENTS.includes(w.ext?.lastHeroElement)?w.ext.lastHeroElement:'space';
        e.mimicAt=w.time+3.6*cool;
        for(const angle of [-.18,0,.18])fireMonsterBolt(w,e,target,{tag:'mimic-bolt',speed:8.5,damage:6,element:mimicEl,angle});
      }
      stride(w,e,target,dt,2.2*speed,6,11);
      return true;
    default: return false;
  }
}

export function triggerBossPhaseTwo(w,e){
  if (w?.mission?.kind === 'abyss' && w.mission.abyss) return;
  if(!e.boss || !(e.hp>0 && e.hp<=e.maxHp*.5) || e.phaseTwoTriggered)return;
  e.phaseTwoTriggered=true;e.phase=2;
  const cfg=BOSS_CATALOG[e.bossProfile]??BOSS_CATALOG['sanctum-warden'];
  e.shield=Math.max(e.shield||0,35);e.shieldUntil=Math.max(e.shieldUntil||0,w.time+8);
  effect(w,'burst',e,3.2,cfg.hazard,.65,{label:cfg.phaseTwoTitle});
  const points=[];
  for(const radius of [3.2,2.4,1.7]){
    for(let i=0;i<8 && points.length<2;i++){
      const at=landing(w,e,e,i*Math.PI/4,radius);
      if(!at || points.some(p=>distance(p,at)<2.2))continue;
      points.push(at);
      field(w,at,2.2,7,5,cfg.hazard,{preventHardControl:true});
    }
    if(points.length===2)break;
  }
  const at=safeLanding(w,e,e,.8,2.4)??points[0];
  if(at){
    const guards=['shadow-hound','moss-burrower','prism-eye'];
    const archetype=guards[Math.floor(hash(seedNumber(w.seed),seedNumber(e.id),0,114)*guards.length)];
    spawnSpecies(w,at,archetype,22);
  }
  note(w,`${e.name}进入二阶段「${cfg.phaseTwoTitle}」，场地裂隙已激活！`,'combat');
}
function reaction(w,e){
  if(has(e,'umbral-echo') && !e.echoSpawned && e.hp<e.maxHp/2){
    e.echoSpawned=true;
    const at=landing(w,e,e,0,1)??position(e);
    w.enemies.push({...at,id:'umbral-echo-'+w.nextId++,kind:'rusher',name:'暗影幻象',team:'enemy',hp:8,maxHp:8,
      spellAffixes:[],salvaged:true,echoUntil:w.time+6,homeX:at.x,homeY:at.y,cooldown:0,windup:0,rush:0});
    effect(w,'burst',at,1,'shadow');
  }
}
function onDamage(w,e,amount,source={}){
  if(e===w.player){noteHeavyHit(w,amount,source);return;}
  if(!w.enemies.includes(e)||!(amount>0)||e.echoUntil!=null&&e.echoUntil<=w.time)return;
  if(e.archetype==='spore-bomber' && e.hp<=0)explodeBomber(w,e,true);
  if(has(e,'mana-leech') && e.hp<=0 && !e.leechBurstDone){
    e.leechBurstDone=true;
    spawnManaRapidOrb(w,e);
  }
  if(has(e,'vengeance-link') && !source.linkPropagated && !source.evolutionBonus){
    const ally=w.enemies.filter(o=>o!==e&&o.hp>0&&sameSurface(e,o)&&distance(e,o)<=7)
      .sort((a,b)=>(has(b,'vengeance-link')?1:0)-(has(a,'vengeance-link')?1:0)||distance(e,a)-distance(e,b))[0];
    if(ally){
      beam(w,e,ally,'lightning');
      const isAoe=Boolean(source.aoe||source.kind==='burst'||source.kind==='field'||(source.radius??0)>=1.5);
      if(isAoe){
        const resDmg=Math.max(2,Math.round(amount*.35));
        if(e.hp>0)damage(w,e,resDmg,{team:'hero',element:'lightning',linkPropagated:true,scaledDamage:true});
        damage(w,ally,resDmg,{team:'hero',element:'lightning',linkPropagated:true,scaledDamage:true});
        effect(w,'burst',ally,1.4,'lightning',.35,{label:'共命共振'});
      }else{
        damage(w,ally,Math.max(1,Math.round(amount*.45)),{team:'hero',element:source.element||'lightning',linkPropagated:true,scaledDamage:true});
      }
    }
  }
  if(has(e,'spell-thief') && e.hp>0 && source.team!=='enemy' && source.team!=='environment' &&
    PRIMITIVE_ELEMENTS.includes(source.element) && !(e.stolenEchoAt>w.time)){
    e.stolenEcho={element:source.element,warnAt:w.time+2.15,releaseAt:w.time+3,warned:false};
    e.stolenEchoAt=w.time+6.5;
    note(w,`${e.name}窃取了你的源系能量，3 秒后将释放回响！`,'combat');
  }
  if(e.hp<=0 && (e.codexElite||e.sampledSpells?.some(s=>s?.codex)) && !e.capturedDropRolled){
    e.capturedDropRolled=true;
    maybeOfferCapturedSpell(w,e,{worldOps:directorWorldOps});
  }
  triggerBossPhaseTwo(w,e);
  const spec=e.nativePrimitive;
  if(spec?.trigger==='onHit' && e.hp>0 && amount>=4 && !(e.nativePrimitiveAt>w.time)){
    e.nativePrimitiveAt=w.time+(spec.cooldown??spec.interval);
    if(spec.telegraph>0||e.directorNative)queueEnemyPrimitiveTelegraph(w,e,w.player,spec,spec.telegraph||NATIVE_TELEGRAPH_DELAY);
    else executeEnemyPrimitive(w,e,w.player,spec);
  }else if(spec?.trigger==='onDeath' && e.hp<=0 && !e.nativeDeathTriggered){
    const abyssBossProtected = w.mission?.kind === 'abyss' && w.mission.abyss && e.boss &&
      ((e.phase ?? 1) < 3 || (w.mission.difficulty !== 'standard' && !(e.staggerUntil > w.time) && amount > (e.maxHp || 240) * .04));
    if(!abyssBossProtected){
      e.nativeDeathTriggered=true;
      executeEnemyPrimitive(w,e,w.player,spec);
    }
  }
  reaction(w,e);
  if(e.hp<=0||controlled(w,e)||!has(e,'void-blink')||e.voidBlinkUntil>w.time||!sameSurface(e,w.player))return;
  const angle=Math.atan2(e.y-w.player.y,e.x-w.player.x);
  for(const offset of [Math.PI/2,-Math.PI/2,Math.PI]){
    const at=landing(w,e,w.player,angle+offset,3.5);
    if(!at || w.mission?.abyssEvolution?.enabled && !lineClear(w,w.player,at))continue;
    effect(w,'burst',e,1.2,'space');Object.assign(e,at);delete e.nav;e.voidBlinkUntil=w.time+5.5;break;
  }
}

function release(w,e,cast){
  const {id,at,from}=cast;
  if(id==='meteor-ember'){burst(w,at,1.8,11,'fire');return;}
  if(id==='briar-snare'){
    effect(w,'burst',at,1.8,'plant');
    for(const t of near(w,at,1.8)){const dodging=t.invulnerable>w.time;hit(w,t,7,'plant',at);if(!dodging)t.snaredUntil=w.time+1.1;}
    return;
  }
  if(id==='storm-chain'){
    const first=targetsFor(w,'enemy').find(t=>t.id===cast.targetId&&t.hp>0&&lineClear(w,e,t)&&sameSurface(e,t));
    if(!first)return;
    const targets=near(w,first,4.5);
    beam(w,e,first,'lightning');
    for(const t of targets){if(t!==first)beam(w,first,t,'lightning');hit(w,t,9,'lightning',e);}
    return;
  }
  const dx=at.x-from.x,dy=at.y-from.y,len=Math.hypot(dx,dy)||1,ux=dx/len,uy=dy/len;
  let reach=0;
  while(reach<15 && !wall(w,from.x+ux*(reach+.25),from.y+uy*(reach+.25),.05,from.z))reach+=.25;
  beam(w,from,{...from,x:from.x+ux*reach,y:from.y+uy*reach},'space');
  for(const t of near(w,from,reach)){
    const along=(t.x-from.x)*ux+(t.y-from.y)*uy;
    if(along>=0 && Math.abs((t.x-from.x)*uy-(t.y-from.y)*ux)<.62)hit(w,t,10,'space',from);
  }
}
const warnings={'meteor-ember':[.85,1.8],'storm-chain':[.65,1],'prism-mirror':[.7,.65],'briar-snare':[.9,1.8]};
function trigger(w,e,id,t){
  if(warnings[id]){
    const [delay,radius]=warnings[id];
    (e.affixCasts??=[]).push({id,at:position(t),from:position(e),targetId:t.id,releaseAt:w.time+delay});
    effect(w,'telegraph',t,radius,AFFIX_CATALOG[id].element,delay,{label:AFFIX_CATALOG[id].name});
  }else if(id==='glacial-lance'){
    for(const angle of [-.2,0,.2])fireMonsterBolt(w,e,t,{tag:id,element:'ice',speed:11,damage:6,angle});
  }else if(id==='thunder-orb'){
    const length=Math.hypot(t.x-e.x,t.y-e.y)||1;
    field(w,e,1.9,4,0,'lightning',{vx:(t.x-e.x)/length*1.5,vy:(t.y-e.y)/length*1.5,pulseAt:w.time+.5,pulseDamage:6});
  }else if(id==='frost-nova'){
    if(distance(e,t)>4.5)return false;
    effect(w,'burst',e,4.5,'ice');
    for(const ally of near(w,e,4.5)){const dodging=ally.invulnerable>w.time;hit(w,ally,8,'ice',e);if(!dodging)ally.frostSlowUntil=w.time+1.5;}
  }else if(id==='gale-vortex'){
    if(distance(e,t)>5)return false;
    field(w,t,2.5,2.5,0,'wind',{pull:1.25});
  }
  return true;
}
function stepAffixes(w,e) {
  reaction(w,e);
  if(e.hp<=0)return;
  if(e.affixCasts?.length){
    for(const cast of e.affixCasts)if(cast.releaseAt<=w.time)release(w,e,cast);
    e.affixCasts=e.affixCasts.filter(c=>c.releaseAt>w.time);
  }
  if(e.stolenEcho){
    if(!e.stolenEcho.warned && w.time>=e.stolenEcho.warnAt){
      e.stolenEcho.warned=true;
      e.stolenEcho.at=position(w.player);
      effect(w,'telegraph',e.stolenEcho.at,1.9,e.stolenEcho.element,Math.max(.2,e.stolenEcho.releaseAt-w.time),{label:'窃法回响'});
    }
    if(w.time>=e.stolenEcho.releaseAt){
      burst(w,e.stolenEcho.at??position(w.player),1.9,7,e.stolenEcho.element);
      delete e.stolenEcho;
    }
  }
  if(controlled(w,e))return;
  if(has(e,'fire-wake')){
    const previous=e.wakePosition;e.wakePosition=position(e);
    if(previous && Math.hypot(e.x-previous.x,e.y-previous.y)>.001 && !(e.fireWakeUntil>w.time)){
      field(w,previous,.75,1.8,5,'fire');e.fireWakeUntil=w.time+.6;
    }
  }
  const t=w.player;
  if(has(e,'mana-leech') && t.hp>0 && distance(e,t)<=6 && sameSurface(e,t) && lineClear(w,e,t) && !(e.leechTickAt>w.time)){
    t.mana=Math.max(0,(t.mana??0)-1);
    e.leechTickAt=w.time+.5;
  }
  if(t.hp<=0||distance(e,t)>14||!sameSurface(e,t)||!lineClear(w,e,t)||distance(t,w.camp)<3)return;
  for(const id of e.spellAffixes){
    const interval=AFFIX_CATALOG[id]?.interval;
    if(!interval)continue;
    // Each timer carries an At suffix so streaming sleep shifts it exactly once.
    const key=id+'At';
    const timers=e.affixTimers??={};
    if(timers[key]>w.time)continue;
    if(trigger(w,e,id,t))timers[key]=w.time+interval*monsterCooldown(w,e);
  }
}

function stepNative(w,e){
  stepQueuedEnemyPrimitives(w,e);
  const spec=e.nativePrimitive,t=w.player;
  if(e.hp<=0 || t.hp<=0)return;
  const delay=spec.telegraph>0?spec.telegraph:e.directorNative?NATIVE_TELEGRAPH_DELAY:0;
  if(spec.trigger==='halfHp' && !e.nativeHalfTriggered && e.hp<=e.maxHp*.5){
    e.nativeHalfTriggered=true;
    if(delay>0)queueEnemyPrimitiveTelegraph(w,e,t,spec,delay);
    else executeEnemyPrimitive(w,e,t,spec);
  }else if(spec.trigger==='timer' && !(e.nativePrimitiveAt>w.time) &&
    distance(e,t)<=14 && sameSurface(e,t) && lineClear(w,e,t)){
    e.nativePrimitiveAt=w.time+spec.interval*monsterCooldown(w,e);
    if(delay>0)queueEnemyPrimitiveTelegraph(w,e,t,spec,delay);
    else executeEnemyPrimitive(w,e,t,spec);
  }
}

export function registerMonsterAffixesSystem(){
  const system={id:MONSTER_AFFIXES_SYSTEM_ID,priority:45,onDamage,
    onEnter(w){for(const e of w.enemies)tuneMonster(w,e);},
    step(w,dt=.033){
      removeExpiredSummons(w,w.time);
      stepEncounterDirector(w,dt,{tune:tuneMonster,worldOps:directorWorldOps});
      for(const e of w.enemies){
        if(e.passiveTarget)continue;
        tuneMonster(w,e);
        triggerBossPhaseTwo(w,e);
        if(e.nativePrimitive?.trigger==='onDeath' && e.hp<=0 && !e.nativeDeathTriggered &&
          !(w.mission?.kind === 'abyss' && w.mission.abyss && e.boss && (e.phase ?? 1) < 3)){
          e.nativeDeathTriggered=true;
          executeEnemyPrimitive(w,e,w.player,e.nativePrimitive);
        }
        if(e.nativePrimitive)stepNative(w,e);
        if(e.spellAffixes?.length)stepAffixes(w,e);
      }
    }};
  registerSimSystem(system);return system;
}
export const unregisterMonsterAffixesSystem=()=>unregisterSimSystem(MONSTER_AFFIXES_SYSTEM_ID);
