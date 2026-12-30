import { hasRelic, echoFinisher, parryStars, steerStar, resonanceField, gravityVulnerable, instantCharge,
  afterCast, brandedHit, detonateBrand, meteorImpact, preventLethal, perfectDodgeField, projectileTimeScale } from './src/relic-effects.mjs';
import { applyShieldbearerBlock, legacyAdaptResistance, shieldFaces, monsterSpeed, monsterCooldown, stepArchetype, releaseSpeciesCast, steerMonsterBolt, disperseWeaverOrbs, tuneMonster } from './src/monster-affixes.mjs';
import { pullEnemyTargets, slowEnemyTarget } from './src/enemy-primitives.mjs';
import { markMilestone } from './src/progression.mjs';
import { cloneSpellState, commitSpellState } from './src/spell-state.mjs';
import { createSpellExecutor } from './src/spell-ops.mjs';
import { computeSpellPowerBudget, getBuffPower, getHeroBuffEntry, getHeroStacks, observedHeroBuffs, recordHeroKillStack, clearRunSpellStacks, stepHeroBuffs, triggerRewindBuff } from './src/hero-buffs.mjs';
import { recordEnemyDamage, recordHeroDamageTaken, recordSpellCast, recordCastBlocked, recordSpellHeal, recordSpellControl } from './src/combat-telemetry.mjs';
import { entityMeta } from './src/entity-kinds.mjs';
import { emitSimStep, emitSimDamage, emitSimHit, selectSimEnemyTarget } from './src/sim-hooks.mjs';
import * as space from './src/space.mjs';
import { mobilityDefaults, advanceMovement, advanceLift, startDash, stepDashState } from './src/movement.mjs';
import { ELEMENTS, ALL_SLOTS, WEAPONS, swordStrikeShape, unlockedSlots } from './src/economy.mjs';
export { ELEMENTS, ALL_SLOTS, WEAPONS, unlockedSlots };
import {evaluate,normalizeAbility,handlesAbilityEvent} from './ability.mjs';
const observedGeoCache = new WeakMap();

export const DT=0.05;
export const copy=value=>structuredClone(value);
const clamp=(n,min,max)=>Math.max(min,Math.min(max,n));
export const distance=(a,b)=>Math.hypot(a.x-b.x,a.y-b.y,(a.z??0)-(b.z??0));
const unit=(x,y)=>{const n=Math.hypot(x,y)||1;return {x:x/n,y:y/n};};
const finite=(...values)=>values.every(Number.isFinite);
/** 构建可随活跃程序保存与回滚的纯数据施法者上下文。 */
export function buildCasterContext(kind,entity,options={}){
  const tier=options.tier??entity?.tier??2;
  return {
    casterId:options.casterId||(kind==='hero'?'hero':`${kind}:${entity.id}`),kind,
    team:options.team||(kind==='nemesis'?'enemy':'hero'),
    entityRef:kind==='hero'?{array:'player',id:'hero'}:{array:options.array||(kind==='companion'?'companions':kind==='anchor'?'props':'enemies'),id:entity.id},
    abilityNs:options.abilityNs!==undefined?options.abilityNs:kind==='hero'?null:kind==='companion'?`chip:${options.casterId||entity.id}`:kind==='anchor'?`protocol:${entity.id}`:`nemesis:${entity.id}`,
    tier,range:options.range??(tier>=2?16:8),maxRadius:options.maxRadius??(tier>=2?6:3),
    areaScale:options.areaScale??entity?.bonuses?.areaScale??1,
    shieldCap:options.shieldCap??(40+(entity?.bonuses?.shieldCapBonus??0)),
    allowedOps:options.allowedOps??(kind==='nemesis'?['projectile','burst','beam','marker','field']:null),
    damageScale:options.damageScale??(kind==='nemesis'?.45:1),
    heroDamageCapPerCast:options.heroDamageCapPerCast??(kind==='nemesis'?22:null),
    preventHardControl:options.preventHardControl??(kind==='nemesis'),
  };
}
/** 按实体引用解析当前事务中的施法者；旧玩家程序保留默认入口。 */
export function resolveCasterEntity(w,caster){
  if(!caster||caster.entityRef?.array==='player')return w.player;
  return w[caster.entityRef?.array]?.find(e=>e?.id===caster.entityRef.id);
}
/** 返回阵营可命中的实体，环境作用同时覆盖双方与可破坏物。 */
export function targetsFor(w,team='hero'){
  const allies=()=>[w.player,...(w.companions||[]).filter(c=>c&&!c.stasis&&c.hp>0)];
  if(team==='enemy')return [...allies(),...w.props.filter(p=>p.kind==='decoy'&&p.team!=='enemy'&&p.hp>0&&p.until>w.time)];
  if(team==='environment')return [...allies(),...w.enemies,...w.props];
  return [...w.enemies,...w.props];
}
/** 保留延迟伤害的施法归属与限制，旧来源不引入不可序列化字段。 */
function spellDamageSource(source){
  return Object.fromEntries(['castId','casterKind','damageScale','heroDamageCapPerCast','preventHardControl'].filter(key=>source[key]!==undefined).map(key=>[key,source[key]]));
}
function id(w,prefix){return `${prefix}${w.nextId++}`;}
function rng(seed){let x=seed>>>0;return ()=>{x=(1664525*x+1013904223)>>>0;return x/4294967296;};}
export function note(w,text,kind='info'){w.journal.push({id:id(w,'n'),time:w.time,text,kind});w.journal=w.journal.slice(-60);}
export function fx(w,kind,x,y,extra={}){w.effects.push({id:id(w,'f'),kind,x,y,z:w.player.z??0,surfaceId:w.player.surfaceId??null,until:w.time+0.45,...extra});}
function eventRecord(w,type,details){(w.events??=[]).push({id:id(w,'event'),time:w.time,type,...details});w.events=w.events.slice(-256);}
/** 创建包含剑种、连招、把控与附魔的运行时世界。 */
export function makeWorld(seed=1111) {
  const random=rng(seed), walls=[];
  for(let x=0;x<30;x++)walls.push([x,0],[x,21]);
  for(let y=1;y<21;y++)walls.push([0,y],[29,y]);
  for(let y=2;y<20;y++)if(![5,6,12,13,17,18].includes(y))walls.push([15,y]);
  for(const p of [[7,7],[8,7],[9,7],[7,8],[19,3],[20,3],[21,3],[24,12],[25,12],[25,13],[6,18],[7,18],[11,3],[11,4],[23,18],[24,18]])walls.push(p);
  // Cover varies inside open areas; the three passages and progression sites stay reachable.
  for(const [x,y] of [[8,4],[18,16],[22,4],[10,18]])if(random()>.4)walls.push([x,y]);
  const w={version:3,seed,time:0,nextId:1,paused:true,started:false,defeated:false,won:false,
    grid:{width:30,height:22,walls},camp:{x:4,y:16},player:{id:'hero',x:4,y:16,hp:100,maxHp:100,mana:80,maxMana:80,shield:0,shieldUntil:0,invulnerable:0,...mobilityDefaults,aimX:1,aimY:0,cooldowns:{},tier:0,weapon:'balanced',comboStep:0,comboUntil:0,focusStacks:0,focusUntil:0,enchant:null,mistCorrosion:0,upgrades:{}},
    enemies:[],props:[],items:[{id:'ember',kind:'ember',name:'火种残片',x:12,y:12.5,collected:false},{id:'wind',kind:'wind',name:'风之残片',x:20,y:7,collected:false},{id:'beacon',kind:'beacon',name:'前哨信标',x:26,y:5,collected:false}],
    // 扩展状态与同伴只保存纯 JSON 数据；永不到期的计时器使用 null。
    skills:[],active:[],projectiles:[],fields:[],effects:[],events:[],drops:[],journal:[],explored:[],ext:{},companions:[],
    stats:{kills:0,shots:0,basicHits:0,createdHits:0,createdDamage:0,abilityCasts:0,damageTaken:0,deaths:0,explored:0,usedSkills:[]},mission:{ember:false,wind:false,beacon:false,returned:false}};
  const enemy=(kind,x,y,elite=false)=>({id:id(w,'e'),kind,name:elite?'裂岩守卫':kind==='rusher'?'突袭兽':'棘刺哨兵',x,y,homeX:x,homeY:y,hp:elite?95:kind==='rusher'?28:24,maxHp:elite?95:kind==='rusher'?28:24,elite,cooldown:0,windup:0,rush:0,attackX:0,attackY:0,burnUntil:0,stunUntil:0});
  w.enemies=[enemy('rusher',8,14),enemy('rusher',11,10),enemy('ranger',17.5,11),enemy('rusher',20,10),enemy('ranger',23,7),enemy('rusher',26,7,true),enemy('ranger',24,16)];
  for(const [x,y,kind] of [[9,12,'barrel'],[11,15,'crate'],[18,11,'barrel'],[22,8,'crate'],[25,8,'barrel'],[19,17,'crate']])w.props.push({id:id(w,'o'),kind,name:kind==='barrel'?'易燃罐':'木箱',x,y,hp:kind==='barrel'?9:18,maxHp:kind==='barrel'?9:18,burnUntil:0});
  note(w,'前哨失联了。沿着东侧小径，先调查废弃工坊的火种残片。');reveal(w);return w;
}
export function wall(w,x,y,r=.3,z=w.player.z??0){if(w.space)return space.bodyBlocked(w.space,{x,y,z},r);if(x<1||y<1||x>w.grid.width-1||y>w.grid.height-1)return true;return w.grid.walls.some(([a,b])=>Math.abs(x-(a+.5))<.5+r&&Math.abs(y-(b+.5))<.5+r);}
export function lineClear(w,a,b){if(w.space)return space.visible(w.space,a,b);const n=Math.ceil(distance(a,b)*5);for(let i=1;i<n;i++)if(wall(w,a.x+(b.x-a.x)*i/n,a.y+(b.y-a.y)*i/n,.02))return false;return true;}
/** 统一移动碰撞；平面场景中的图腾也按实体半径阻挡通行。 */
export function move(w,e,dx,dy,r=.3,forced=true){
  if(forced && e.archetype==='shieldbearer' && shieldFaces(w,e,-dx,-dy))return;
  if(e.fall)return;
  if(w.space){
    // 本次位移加上楼梯侧滑的最大偏移给出候选框；精确碰撞仍由移动器判断。
    const reachX=Math.abs(dx)+Math.abs(dy)*.5+r,reachY=Math.abs(dy)+Math.abs(dx)*.5+r;
    const obstacles=[];
    for(const group of [w.obstacles||[],w.props])for(const o of group){
      const radius=space.obstacleRadius(o);
      if(Math.abs(o.x-e.x)<=reachX+radius&&Math.abs(o.y-e.y)<=reachY+radius&&space.isSolidObstacle(o,w.time))obstacles.push(o);
    }
    if(forced&&e.hp>0&&w.enemies.includes(e)){
      const n=Math.max(1,Math.ceil(Math.hypot(dx,dy)/.1));
      for(let i=0;i<n;i++){
        const x=e.x+dx/n,y=e.y+dy/n;
        const landing=space.supports(w.space,x,y).filter(s=>s.height<e.z-.6).sort((a,b)=>b.height-a.height)[0];
        if(!space.stepPosition(w.space,e,x,y,r)&&landing&&!space.bodyBlocked(w.space,{x,y,z:e.z},r)&&!obstacles.some(o=>o.id!==e.id&&Math.abs((o.z??0)-e.z)<1.1&&Math.hypot(o.x-x,o.y-y)<r+(o.radius??.45))){
          e.fall={fromZ:e.z,targetZ:landing.height,surfaceId:landing.id,layer:landing.layer,velocity:0};e.x=x;e.y=y;e.windup=0;e.rush=0;
          eventRecord(w,'fall-start',{targetId:e.id,fromZ:e.z,toZ:landing.height});return;
        }
        space.moveOnSurfaces(w.space,e,dx/n,dy/n,r,obstacles);
      }
    }else space.moveOnSurfaces(w.space,e,dx,dy,r,obstacles);
    return;
  }
  const blocked=(x,y)=>wall(w,x,y,r)||w.props.some(o=>o.id!==e.id&&o.kind==='decoy'&&o.hp>0&&o.until>w.time&&Math.hypot(o.x-x,o.y-y)<r+(o.radius??.3));
  const steps=w.props.some(o=>o.kind==='decoy'&&o.hp>0&&o.until>w.time)?Math.max(1,Math.ceil(Math.hypot(dx,dy)/.12)):1;
  for(let i=0;i<steps;i++){if(!blocked(e.x+dx/steps,e.y))e.x+=dx/steps;if(!blocked(e.x,e.y+dy/steps))e.y+=dy/steps;}
}
// 整段推力共用一次撞墙判定，保留原来各原语的分步碰撞。
function pushTarget(w, e, dx, dy, steps=1) {
  const x=e.x,y=e.y,force=Math.hypot(dx,dy);
  for(let i=0;i<steps;i++)move(w,e,dx/steps,dy/steps,.3);
  if(force<1 || e.fall || !hasRelic(w,'gravity-meteor-crown') || !w.enemies.includes(e))return;
  const travel=((e.x-x)*dx+(e.y-y)*dy)/force;
  if(travel>=force-.08)return;
  const probe={...e,x:e.x+dx/force*.18,y:e.y+dy/force*.18};
  const obstacle=[...(w.obstacles??[]),...w.props].some(o=>o.id!==e.id&&space.isSolidObstacle(o,w.time)&&
    Math.abs((o.z??0)-(e.z??0))<1.1&&Math.hypot(o.x-probe.x,o.y-probe.y)<.3+space.obstacleRadius(o));
  if(obstacle||wall(w,probe.x,probe.y,.3,e.z)||wall(w,x+dx,y+dy,.3,e.z))meteorImpact(w,e,Math.max(2.2,force));
}
function reveal(w){if(w.space)return;const seen=new Set(w.explored),p=w.player;for(let y=Math.max(0,Math.floor(p.y-7));y<Math.min(w.grid.height,p.y+8);y++)for(let x=Math.max(0,Math.floor(p.x-7));x<Math.min(w.grid.width,p.x+8);x++)if(Math.hypot(x+.5-p.x,y+.5-p.y)<8)seen.add(`${x},${y}`);w.explored=[...seen];w.stats.explored=seen.size;}
export function objective(w){
  if(w.challenge){const c=w.challenge;return {title:`断墙演练 · ${c.wave} / 3`,text:c.phase==='ready'?'先整理 Q / E 搭配，再开始。三轮敌群依次考验贯穿、范围爆发与近身应对。':c.phase==='won'?'演练完成。换一组能力再试，比较用时与受伤。':c.phase==='lost'?'这次没守住。整理能力后可以立即再试。':c.nextWaveAt?'敌群已击退，补给已送达，下一轮即将开始。':CHALLENGE_WAVES[c.wave-1].hint,x:12,y:9};}
  if(w.won)return {title:'前哨重新亮起',text:'信标已经带回。你可以继续探索，试验和修订自己的能力。',x:4,y:16};
  if(!w.mission.ember)return {title:'调查废弃工坊',text:'沿东侧小径找到火种残片。WASD移动，鼠标瞄准并按住左键发射火弹。',x:12,y:12.5};
  if(!w.skills.length)return {title:'创造你的第一项能力',text:'按 R 打开创造。描述你希望怎样战斗，采用后按 Q 施放；也可以先继续探索。',x:12,y:12.5};
  if(!w.mission.wind)return {title:'穿过遗迹，寻找风之残片',text:'试试你的新能力。远程哨兵会提前瞄准，用冲刺避开；风之残片会开放更多组合。',x:20,y:7};
  if(!w.mission.beacon)return {title:'取回前哨信标',text:'前往东北侧平台。风术可打断冲锋，把敌人推离身边；信标旁有一只裂岩守卫。',x:26,y:5};
  return {title:'把信标带回营地',text:'已经取得信标。返回西南营地，靠近后按 F 完成这次探索。',x:4,y:16};
}
function scoped(w,active,e) {return !w.space||active.spaceVersion>=2||space.sameSurface(e,active.target||resolveCasterEntity(w,active.caster));}
const stepGeoActive=new WeakSet();
/** 从施法者本体生成观察，玩家沿用原有视野余量与字段；远距与跨层目标先裁剪再做射线判断。 */
export function observation(w,active,dt=DT){
  const p=resolveCasterEntity(w,active.caster);if(!p)throw new Error('施法者已不在当前世界');
  const tier=active.caster?.tier??p.tier??w.player.tier,range=active.caster?.range??(tier>=2?16:8),team=active.caster?.team??'hero';
  const targets=team==='hero'?null:targetsFor(w,team),enemies=team==='hero'?w.enemies:targets.filter(e=>!w.props.includes(e)),objects=team==='hero'?w.props:targets.filter(e=>w.props.includes(e));
  const enemyRange=range+(tier>=2?2:1),objectRange=range+(tier>=2?2:0);
  const inRange=(e,limit)=>e.hp>0&&Math.abs(e.x-p.x)<limit&&Math.abs(e.y-p.y)<limit&&scoped(w,active,e)&&distance(p,e)<limit&&lineClear(w,p,e);
  const exploredSet=w.explored?.length?new Set(w.explored):null;
  let geo=null;
  if(w.space){
    if(stepGeoActive.has(w)){
      let byCaster=observedGeoCache.get(w);
      if(!byCaster)observedGeoCache.set(w,byCaster=new Map());
      const cacheKey=`${active.caster?.casterId||'hero'}:${w.time}:${p.x}:${p.y}:${p.z??0}:${p.surfaceId??''}`;
      geo=byCaster.get(cacheKey);
      if(!geo){geo=space.observedGeometry(w.space,p);byCaster.set(cacheKey,geo);}
    }else geo=space.observedGeometry(w.space,p);
  }
  const heroBuffs=observedHeroBuffs(p,w.time),heroStacks=getHeroStacks(w);
  return {time:w.time-(active.timeOffset||0),dt,tier,hero:{x:p.x,y:p.y,z:p.z??0,surfaceId:p.surfaceId,layer:p.layer,hp:p.hp,maxHp:p.maxHp,mana:p.mana,shield:p.shield||0,...combatStatus(w,p),lastHit:p.lastHitAt>active.start?{time:+(p.lastHitAt-(active.timeOffset||0)).toFixed(3),amount:p.lastHitAmount||0}:null,...(heroBuffs?{buffs:heroBuffs}:{}),...(heroStacks?{stacks:heroStacks.count}:{})},aim:active.aim,target:active.target||{x:p.x+active.aim.x*6,y:p.y+active.aim.y*6,z:p.z??0,id:null},
  enemies:enemies.filter(e=>inRange(e,enemyRange)).map(e=>({id:e.id,kind:e.kind,x:e.x,y:e.y,z:e.z??0,surfaceId:e.surfaceId,layer:e.layer,hp:e.hp,windup:e.windup>w.time,statuses:observedStatuses(w,e)})),
  objects:objects.filter(e=>inRange(e,objectRange)).map(e=>({id:e.id,kind:e.kind,x:e.x,y:e.y,z:e.z??0,surfaceId:e.surfaceId,layer:e.layer,hp:e.hp,statuses:observedStatuses(w,e)})),
  bolts:w.projectiles.filter(e=>e.owner===active.id).map(({tag,x,y,z=.6,surfaceId,vx,vy,vz=0,gravity=0,hitIds})=>({tag,x,y,z,surfaceId,vx,vy,vz,gravity,hitIds:[...(hitIds||[])]})),remainingPower:active.power,
  space:w.space?{version:2,...geo,targetSkyVisible:space.skyVisible(w.space,active.target||p)}:null,
  knownWalls:exploredSet?w.grid.walls.filter(([x,y])=>exploredSet.has(`${x},${y}`)):[]};}

export function exposed(w,e){
  return e.abyssBreakUntil>w.time || e.adaptationBrokenUntil>w.time || e.staggerUntil>w.time;
}

export function controlDuration(w,target,duration){
  if(!target.abyssControlReduction || !w.mission?.abyss || !w.mission.abyssEvolution?.enabled || exposed(w,target))return duration;
  return duration*(1-clamp(target.abyssControlReduction,0,.6));
}

function breakAbyssArmor(w,e,amount,source){
  if(e.abyssBreakUntil>w.time || !e.abyssCounterElement || source.evolutionBonus
    || source.team==='enemy' || source.team==='environment' || source.casterKind && source.casterKind!=='hero')return 0;
  const resonance=source.isResonance || source.resonance || source.kind==='resonance';
  if(!resonance && source.element!==e.abyssCounterElement &&
    !(e.abyssSecondaryCounterElement && source.element===e.abyssSecondaryCounterElement))return 0;
  e.abyssBreakProgress=(e.abyssBreakProgress||0)+amount*(resonance?1.5:1);
  if(e.abyssBreakProgress<e.abyssBreakThreshold)return 0;
  e.abyssBreakProgress=0;
  e.abyssBreakUntil=e.adaptationBrokenUntil=w.time+3;
  e.staggerUntil=Math.max(e.staggerUntil||0,e.abyssBreakUntil);
  e.windup=e.rush=0;
  fx(w,'resonance',e.x,e.y,{z:e.z??0,surfaceId:e.surfaceId,element:source.element,radius:2});
  note(w,`${e.name}的适应甲壳已破，失衡 3 秒。`,'combat');
  return amount*.5;
}

const abyssSwordMods = w => w.mission?.kind==='abyss' ? w.player.bonuses?.swordMods : undefined;

const settledDeaths=new WeakSet();
/** 结算伤害、源系命中与击毁；弧光限制为一次，避免递归。 */
export function damage(w,target,amount,source={}){
  if(source.team==='enemy' && !source.scaledDamage)amount*=w.combatTuning?.dmgMult??1;
  if(source.team==='enemy' && source.damageMult!==undefined && Number.isFinite(source.damageMult))amount*=source.damageMult;
  if(Number.isFinite(source.damageScale)&&source.damageScale!==1)amount*=source.damageScale;
  const playerSource=!source.casterKind||source.casterKind==='hero';
  if(playerSource&&source.element&&target!==w.player&&!(w.companions||[]).includes(target)){
    const bonusElemMult=w.player?.bonuses?.elementDamageMult?.[source.element];
    const elemMult=w.player?.zone?.elementDamageMult?.[source.element];
    if(Number.isFinite(bonusElemMult)&&bonusElemMult!==1)amount*=bonusElemMult;
    if(Number.isFinite(elemMult)&&elemMult!==1)amount*=elemMult;
    if(source.team==='hero' && w.player.altarBoon?.until>w.time && w.player.altarBoon.element===source.element)amount*=1.2;
  }
  if(playerSource&&target!==w.player&&!(w.companions||[]).includes(target)&&source.team!=='enemy'&&source.team!=='environment'&&w.player?.buffs){
    const empower=getBuffPower(w.player,'empower',w.time);
    const bloodpact=getBuffPower(w.player,'bloodpact',w.time);
    const stealth=!source.periodic?getBuffPower(w.player,'stealth',w.time):0;
    if(empower>0)amount*=1+empower;
    if(bloodpact>0)amount*=1+bloodpact;
    if(stealth>0){amount*=1+stealth;delete w.player.buffs.stealth;}
  }
  if(playerSource&&target!==w.player&&!(w.companions||[]).includes(target)&&source.team!=='enemy'&&source.team!=='environment'&&w.ext?.spellStacks?.count>0){
    const st=w.ext.spellStacks;
    amount*=1+st.count*(st.bonusPerStack||0);
  }
  if(!target||target.hp<=0||amount<=0||target.burrowedUntil>w.time)return;
  settledDeaths.delete(target);
  const breakDamageBonus=w.player?.bonuses?.breakDamageBonus;
  if(breakDamageBonus>0&&playerSource&&source.team!=='enemy'&&source.team!=='environment'&&target!==w.player&&!(w.companions||[]).includes(target)&&
    (target.staggerUntil>w.time||target.abyssBreakUntil>w.time||target.adaptationBrokenUntil>w.time))amount*=1+breakDamageBonus;
  const parryCasts=w.ext?.parryCastStacks;
  if(source.castId && parryCasts?.[source.castId] && source.team==='hero' && w.enemies.includes(target)){
    amount*=1+.15*parryCasts[source.castId];
    delete parryCasts[source.castId];
  }
  if(target===w.player){
    if(w.time<w.player.invulnerable)return;
    if(target.poiseUntil>w.time)amount*=target.weapon==='greatsword'
      ? Math.max(.35,.65-(abyssSwordMods(w)?.greatswordPoiseReduction??0)) : .65;
    if(source.heroDamageCapPerCast>0&&source.castId){
      const ledger=((w.ext??={}).heroDamageByCast??={}),used=ledger[source.castId]||0;
      amount=Math.min(amount,Math.max(0,source.heroDamageCapPerCast-used));
      if(amount<=0)return;
      ledger[source.castId]=used+amount;
    }
    const ward=target.buffs?getBuffPower(target,'ward',w.time):0;
    if(ward>0)amount*=Math.max(0.08,1-Math.min(0.92,ward));
    const blocked=Math.min(target.shield,amount);target.shield-=blocked;amount-=blocked;
    const dealt=Math.min(amount,target.hp);
    if(blocked+amount>0){target.lastHitAt=w.time;target.lastHitAmount=+(blocked+amount).toFixed(2);}
    const ab=target.buffs&&!source.thorns?getHeroBuffEntry(target,'absorb',w.time):null;
    if(ab&&blocked+amount>0){
      const cap=ab.forbidden?400:120;
      ab.stored=Math.min(cap,+(((ab.stored||0)+(blocked+amount)*ab.amount).toFixed(2)));
    }
    if(amount>0){target.hp=Math.max(0,target.hp-amount);w.stats.damageTaken+=amount;if(!source.periodic)target.invulnerable=w.time+.18;target.feedbackDamage=(target.feedbackDamage||0)+amount;if(target.feedbackDamage>=1&&(w.time>=(target.feedbackAt||0)||amount>=1)){fx(w,'hurt',target.x,target.y,{amount:Math.round(target.feedbackDamage)});target.feedbackDamage=0;target.feedbackAt=w.time+.4;}}
    recordHeroDamageTaken(w,dealt,blocked,source);
    const thorns=!source.thorns&&target.buffs?getBuffPower(target,'thorns',w.time):0;
    if(thorns>0&&blocked+amount>0){
      const nearEnemy=w.enemies.filter(e=>e.hp>0&&distance(e,target)<=4.5&&(!w.space||space.sameSurface(e,target))).sort((a,b)=>distance(a,target)-distance(b,target))[0];
      if(nearEnemy){damage(w,nearEnemy,Math.max(1,(blocked+amount)*thorns),{team:'hero',element:getHeroBuffEntry(target,'thorns',w.time)?.element||'plant',thorns:true,scaledDamage:true});}
    }
    if(target.hp<=0&&target.buffs&&getHeroBuffEntry(target,'rewind',w.time)){
      if(triggerRewindBuff(w)){
        fx(w,'resonance',target.x,target.y,{z:target.z??0,radius:2.2,element:'space'});
        note(w,'时光回溯生效！已回到锚点并恢复生命与魔力。','combat');
      }
    }else if(target.hp<=0&&target.buffs&&getHeroBuffEntry(target,'undying',w.time)){
      target.hp=1;target.invulnerable=Math.max(target.invulnerable||0,w.time+1.2);
      delete target.buffs.undying;
      fx(w,'resonance',target.x,target.y,{z:target.z??0,radius:2.2,element:'space'});
      note(w,'名刀免死生效！锁血并获得短暂无敌。','combat');
    }else if(target.hp<=0)preventLethal(w);
    if(dealt>0)elementHit(w,target,dealt,source);
    emitSimDamage(w,target,dealt,source);
    return;
  }
  if(gravityVulnerable(w,target))amount*=1.2;
  const adaptive=w.mission?.abyss && w.mission.abyssEvolution?.enabled && target.abyssResistances && !source.evolutionBonus;
  const preMitigationAmount=amount;
  const staggered=target.staggerUntil>w.time;
  let breakBonus=adaptive ? breakAbyssArmor(w,target,preMitigationAmount,source) : 0;
  if(target.archetype==='shieldbearer')amount=applyShieldbearerBlock(w,target,amount,source);
  if(target.kind==='shadow-core'&&source.element!=='shadow'&&!(target.shadowUntil>w.time)){
    if(!(target.hintUntil>w.time)){note(w,'需用暗影裂隙箭穿透铁栅并施加蚀痕。','combat');target.hintUntil=w.time+2;}
    amount=0;
  }
  if(target.wardShieldUntil<=w.time)target.wardShield=0;
  if(target.wardShield>0){
    const absorbed=Math.min(target.wardShield,amount);target.wardShield-=absorbed;amount-=absorbed;
  }
  // 同伴与锚点的护盾同样承伤；同伴倒地只留待所属系统处理。
  if(target.shield>0){const blocked=Math.min(target.shield,amount);target.shield-=blocked;amount-=blocked;}
  if((w.companions||[]).includes(target)){
    amount*=target.damageTakenMult??1;
    const dealt=Math.min(amount,target.hp);target.hp-=dealt;
    if(dealt>0){target.lastHitAt=w.time;target.lastHitAmount=dealt;elementHit(w,target,dealt,source);fx(w,'hurt',target.x,target.y,{z:target.z??0,surfaceId:target.surfaceId??null,amount:Math.round(dealt)});}
    emitSimDamage(w,target,dealt,source);return;
  }
  if(amount<=0 && !breakBonus)return;
  // 破甲这一下沿用原伤害，易伤从后续命中开始结算。
  // 护甲按机制破除；连续法术伤害也能累积进度，避免单一术式无法推进试炼。
  if(target.ward){
    if(source.abilityId)target.wardBreakProgress=(target.wardBreakProgress||0)+amount;
    const shatter=source.kind==='earth-shatter';
    const broken=shatter||target.ward==='magic'&&(Boolean(source.abilityId)||Boolean(source.element))
      ||target.ward==='fall-or-resonance'&&(source.kind==='fall'||source.kind==='resonance'||Boolean(source.abilityId)&&target.wardBreakProgress>=15)
      ||target.ward==='overcharge'&&(source.overcharged===true||source.kind==='resonance'||source.element==='fire'&&!source.abilityId||Boolean(source.abilityId)&&target.wardBreakProgress>=35);
    if(broken){
      target.ward=null;if(!shatter&&!source.preventHardControl){target.stunUntil=Math.max(target.stunUntil||0,w.time+controlDuration(w,target,.8));if(source.abilityId)recordSpellControl(w,source.abilityId,1);}
      target.staggerUntil=Math.max(target.staggerUntil||0,w.time+3);
      fx(w,'resonance',target.x,target.y,{z:target.z??0,radius:1.4,element:source.element||'fire'});
      note(w,`${target.name}的源能护甲已被击碎！`,'combat');
    }
  }
  if(target.shadowUntil>w.time&&source.kind!=='fall')amount*=1.25;
  if(staggered&&source.kind!=='fall')amount*=1.35;
  const branded=brandedHit(w,target,source);
  if(adaptive && !exposed(w,target)){
    const resist=Math.max(target.abyssResistances[source.element]||0,legacyAdaptResistance(target,source.element));
    amount*=1-clamp(resist,0,.55);
  }
  const dealt=Math.min(amount,target.hp);target.hp-=dealt;
  breakBonus=Math.min(breakBonus,target.hp);
  target.hp-=breakBonus;target.feedbackDamage=(target.feedbackDamage||0)+dealt+breakBonus;
  if(dealt>0){
    target.lastHitAt=w.time;target.lastHitAmount=dealt;target.lastHitElement=source.element||'neutral';
    const origin=source.origin??source.center??w.player;
    if(finite(origin.x,origin.y)){
      const dir=unit(target.x-origin.x,target.y-origin.y);
      target.hitDirX=+dir.x.toFixed(4);target.hitDirY=+dir.y.toFixed(4);
    }
  }
  if(target.feedbackDamage>=1&&(w.time>=(target.feedbackAt||0)||dealt>=1)){fx(w,'hit',target.x,target.y,{z:target.z??0,surfaceId:target.surfaceId,amount:Math.round(target.feedbackDamage),element:source.element||'fire'});target.feedbackDamage=0;target.feedbackAt=w.time+.4;}
  if(source.abilityId&&playerSource){
    let firstHit=true;
    if(source.periodic&&source.hitTargetIds){firstHit=!source.hitTargetIds.includes(target.id);if(firstHit)source.hitTargetIds.push(target.id);}
    if(firstHit){w.stats.createdHits++;(w.stats.abilityHitsById??={})[source.abilityId]=(w.stats.abilityHitsById?.[source.abilityId]||0)+1;}
    w.stats.createdDamage+=dealt;(w.stats.abilityDamage??={})[source.abilityId]=(w.stats.abilityDamage?.[source.abilityId]||0)+dealt;if(!w.stats.usedSkills.includes(source.abilityId))w.stats.usedSkills.push(source.abilityId);
  }
  else if(!source.abilityId&&source.team==='hero'&&playerSource)w.stats.basicHits++;
  if(dealt>0&&w.enemies.includes(target))recordEnemyDamage(w,target,dealt,source);
  if(w.enemies.includes(target))elementHit(w,target,dealt,source);
  if(dealt>0&&!source.linkPropagated&&w.enemies.includes(target)&&target.statuses?.length){
    for(const st of target.statuses){
      if(st.effect==='link'&&st.until>w.time){
        for(const other of w.enemies){
          if(other.id===target.id||!(other.hp>0)||!other.statuses?.some(os=>os.effect==='link'&&os.until>w.time&&os.abilityId===st.abilityId&&os.key===st.key))continue;
          fx(w,'beam',(target.x+other.x)/2,(target.y+other.y)/2,{x1:target.x,y1:target.y,x2:other.x,y2:other.y,z:target.z??0,surfaceId:target.surfaceId,width:.2,length:Math.max(.2,distance(target,other)),angle:Math.atan2(other.y-target.y,other.x-target.x),element:st.element||'space',until:w.time+.25});
          damage(w,other,dealt*0.65,{team:'hero',element:st.element||'space',linkPropagated:true,scaledDamage:true});
        }
      }
    }
  }
  if(target.hp>0&&!source.executed&&w.enemies.includes(target)&&target.statuses?.length){
    const execSt=target.statuses.find(st=>st.effect==='execute'&&st.until>w.time);
    if(execSt){
      const rawTh=Number.isFinite(execSt.executeThreshold)?execSt.executeThreshold:0.2;
      const effTh=(target.boss||target.elite)?rawTh*0.5:rawTh;
      if(target.maxHp>0&&target.hp/target.maxHp<=effTh){
        fx(w,'burst',target.x,target.y,{z:target.z??0,surfaceId:target.surfaceId,radius:1.6,element:execSt.element||'shadow',until:w.time+.5});
        note(w,`${target.name}已被斩杀处决！`,'combat');
        damage(w,target,target.hp+1,{team:'hero',element:execSt.element||'shadow',executed:true,linkPropagated:true,scaledDamage:true});
      }
    }
  }
  if(playerSource&&dealt>0&&w.enemies.includes(target)&&w.player.hp>0&&w.player.buffs){
    const steal=getBuffPower(w.player,'lifesteal',w.time);
    if(steal>0&&w.player.hp<w.player.maxHp){
      const healed=Math.min(w.player.maxHp-w.player.hp,dealt*steal);
      w.player.hp+=healed;w.stats.heroHealed=(w.stats.heroHealed||0)+healed;
      if(source.abilityId)recordSpellHeal(w,source.abilityId,healed);
    }
  }
  emitSimDamage(w,target,dealt,adaptive ? {...source,_abyssMitigated:true} : source);
      if(breakBonus>0)emitSimDamage(w,target,breakBonus,{...source,evolutionBonus:true});
  if(breakBonus>0&&w.enemies.includes(target))recordEnemyDamage(w,target,breakBonus,{...source,evolutionBonus:true});
  if(target.hp<=0&&!settledDeaths.has(target)){
    // 内层致死伤害先结算，外层钩子返回后只复核最终生命。
    settledDeaths.add(target);
    if(w.enemies.includes(target)&&target.statuses?.length){
      const activeSt=target.statuses.filter(st=>st.until>w.time);
      const volDepth=source.volatileDepth||0;
      if(volDepth<4){
        const vol=activeSt.find(st=>st.effect==='volatile');
        if(vol){
          const boomDmg=Math.max(12,(target.maxHp||30)*0.35);
          fx(w,'burst',target.x,target.y,{z:target.z??0,surfaceId:target.surfaceId,radius:3.2,element:vol.element||'fire',until:w.time+.6});
          for(const other of w.enemies){
            if(other.id===target.id||!(other.hp>0)||distance(other,target)>3.2||(w.space&&!space.sameSurface(other,target)))continue;
            damage(w,other,boomDmg,{team:'hero',element:vol.element||'fire',volatileDepth:volDepth+1,scaledDamage:true});
          }
        }
      }
      const cont=activeSt.find(st=>st.effect==='contagion'&&(st.spreadGen||0)<3);
      if(cont){
        const nextGen=(cont.spreadGen||0)+1;
        const near=w.enemies.filter(other=>other.id!==target.id&&other.hp>0&&distance(other,target)<=4.5&&(!w.space||space.sameSurface(other,target))).sort((a,b)=>distance(a,target)-distance(b,target)).slice(0,4);
        for(const other of near){
          for(const st of activeSt){
            if(other.statuses?.some(os=>os.until>w.time&&os.abilityId===st.abilityId&&os.key===st.key))continue;
            const copySt={...st,id:id(w,'status'),startedAt:w.time,lastTick:w.time,until:Math.max(w.time+1,st.until),spreadGen:nextGen,hitTargetIds:[]};
            (other.statuses??=[]).push(copySt);
            if(copySt.effect==='charm')other.charmUntil=Math.max(other.charmUntil||0,copySt.until);
            if(copySt.effect==='stun')other.stunUntil=Math.max(other.stunUntil||0,copySt.until);
            if(copySt.effect==='weaken'){other.weakenUntil=Math.max(other.weakenUntil||0,copySt.until);other.weakenScale=Math.min(other.weakenScale??1,0.6);}
            statusEvent(w,'status-applied',other,copySt,{spread:true});
          }
        }
      }
    }
    const meta=entityMeta(target.kind),fortune=w.player?.buffs?getBuffPower(w.player,'fortune',w.time):0;
    if(meta?.salvage&&(target.kind==='rusher'||target.kind==='ranger')){
      w.stats.kills++;recordHeroKillStack(w,w.time);w.drops.push({id:id(w,'d'),x:target.x,y:target.y,z:target.z??0,surfaceId:target.surfaceId,kind:'supply'});if(fortune>0)w.drops.push({id:id(w,'d'),x:target.x+.35,y:target.y,z:target.z??0,surfaceId:target.surfaceId,kind:'supply'});fx(w,'defeat',target.x,target.y);note(w,`${target.name}已被击退。`,'combat');
    }else if(target.kind==='barrel'){
      markMilestone(w,'barrel');
      fx(w,'explosion',target.x,target.y,{radius:2.3,until:w.time+.65});
      for(const e of targetsFor(w,'environment'))if(e.id!==target.id&&e.hp>0&&distance(e,target)<2.3&&lineClear(w,target,e))damage(w,e,16,{...source,element:'fire'});
      w.fields.push({id:id(w,'g'),x:target.x,y:target.y,z:target.z??0,surfaceId:target.surfaceId,radius:1.5,dps:3,start:w.time,lastTick:w.time,hitTargetIds:[],until:w.time+3,team:'environment',element:'fire',abilityId:source.abilityId,...spellDamageSource(source)});
    // 保留旧版 elite 和未知类型的掉落兜底，友方实体倒地不生成补给。
    }else if(target.kind!=='decoy'&&meta?.team!=='hero'){w.drops.push({id:id(w,'d'),x:target.x,y:target.y,z:target.z??0,surfaceId:target.surfaceId,kind:'supply'});if(fortune>0)w.drops.push({id:id(w,'d'),x:target.x+.35,y:target.y,z:target.z??0,surfaceId:target.surfaceId,kind:'supply'});}
  }
  if(branded)detonateBrand(w,target);
}
function refreshElementTimer(w,target,key,duration){
  const until=w.time+controlDuration(w,target,duration);
  target[key]=hasRelic(w,'brand-detonator')?Math.max(target[key]??0,until):until;
}
/** 七系命中机制；火焰保留原弹体灼烧数值，空间仅响应范围中心。 */
function elementHit(w,target,amount,source){
  const element=source.element;
  if((target===w.player||source.preventHardControl)&&['wind','ice','plant','space'].includes(element))return;
  if(element==='wind'&&!source.periodic){
    const origin=source.center||w.player,dir=unit(target.x-origin.x,target.y-origin.y);
    move(w,target,dir.x*.12,dir.y*.12);target.windup=0;target.rush=0;
  }else if(element==='lightning'&&source.chain!==false){
    const next=targetsFor(w,source.team??'hero').filter(e=>e.id!==target.id&&e.hp>0&&distance(e,target)<=2.8&&space.sameSurface(e,target)&&lineClear(w,target,e)).sort((a,b)=>distance(a,target)-distance(b,target))[0];
    if(next){fx(w,'arc',next.x,next.y,{z:next.z??0,element});damage(w,next,amount*.3,{...source,damageScale:1,scaledDamage:true,chain:false});}
  }else if(element==='ice'){
    target.iceHits=target.chillUntil>w.time?(target.iceHits||0)+1:1;refreshElementTimer(w,target,'chillUntil',2.5);
    if(target.iceHits>=2){refreshElementTimer(w,target,'freezeUntil',.9);target.iceHits=0;target.windup=0;target.rush=0;}
  }else if(element==='plant'){
    refreshElementTimer(w,target,'rootUntil',1.5);target.windup=0;target.rush=0;
  }else if(element==='space'&&source.center){
    const d=Math.hypot(target.x-source.center.x,target.y-source.center.y),dir=unit(source.center.x-target.x,source.center.y-target.y);
    move(w,target,dir.x*Math.min(.35,d),dir.y*Math.min(.35,d));
  }else if(element==='shadow')refreshElementTimer(w,target,'shadowUntil',4);
}

/** 优先显式主元素，再按源码中有效元素出现顺序推断。 */
export function resolveSkillElement(skill){
  if(ELEMENTS.includes(skill.element))return skill.element;
  return String(skill.source||'').match(/\b(fire|wind|lightning|ice|plant|space|shadow)\b/)?.[1]||'fire';
}

/** 释放吸伤反爆积蓄能量并回复少量魔力。 */
function releaseAbsorb(w,element){
  const p=w.player,ab=p?.buffs?getHeroBuffEntry(p,'absorb',w.time):null;
  if(!ab||!(ab.stored>=1))return;
  const dmg=ab.stored,el=ab.element||element||'fire';
  ab.stored=0;
  p.mana=Math.min(p.maxMana,p.mana+Math.min(15,dmg*0.25));
  fx(w,'burst',p.x,p.y,{z:p.z??0,surfaceId:p.surfaceId,radius:3.8,element:el,until:w.time+.55});
  for(const e of w.enemies){
    if(e.hp>0&&distance(e,p)<=3.8&&(!w.space||space.sameSurface(e,p))){
      damage(w,e,dmg,{team:'hero',element:el,center:p,absorbRelease:true,scaledDamage:true});
    }
  }
}
/** 镜像残影在侧翼同步发射追踪元素影弹。 */
function spawnCloneBolt(w,direction,element){
  const p=w.player,cl=p?.buffs?getHeroBuffEntry(p,'clone',w.time):null;
  if(!cl||(cl.lastFireAt!==undefined&&w.time<cl.lastFireAt+0.25))return;
  cl.lastFireAt=w.time;
  const dir=unit(direction?.x??p.aimX,direction?.y??p.aimY);
  const ox=p.x-dir.y*0.85,oy=p.y+dir.x*0.85,el=cl.element||element||'shadow';
  w.projectiles.push({id:id(w,'b'),tag:'clone-bolt',x:ox,y:oy,...(w.space?{z:(p.z??0)+1,vz:0,surfaceId:p.surfaceId}:{}),vx:dir.x*11,vy:dir.y*11,damage:+(14*cl.amount).toFixed(2),radius:.24,life:1.8,until:w.time+1.8,team:'hero',element:el,turnRate:8,homingSpeed:11,pierce:false,hitIds:[]});
  fx(w,'cast',ox,oy,{z:p.z??0,radius:.7,element:el});
}
/** 结算跨槽余韵复合脉冲，并保存施法位置和四秒剑魔附魔。 */
function resonate(w,element,slot,target,skillId=null){
  const p=w.player,last=p.lastCast;
  const diffSlot=last&&(last.slot!==slot||slot==='borrowed'&&last.skillId&&skillId&&last.skillId!==skillId);
  let pair=null;
  if(last&&w.time-last.time<=2.5&&diffSlot&&last.element!==element){
    pair=[last.element,element].sort().join('+');
  }else if(p.buffs){
    const prism=getHeroBuffEntry(p,'prism',w.time);
    if(prism&&(prism.lastTriggerAt===undefined||w.time>=prism.lastTriggerAt+0.45)){
      const nextEl=ELEMENTS[(ELEMENTS.indexOf(element)+1)%ELEMENTS.length];
      prism.lastTriggerAt=w.time;
      pair=[nextEl,element].sort().join('+');
    }
  }
  if(pair){
    if(w.mission?.id==='T5')((w.ext??={}).resonanceFloors??={})[p.layer||'ground']=true;
    const names={'fire+wind':'爆燃聚拢爆破','ice+lightning':'超导碎冰暴','fire+plant':'焦木爆燃','lightning+shadow':'幽冥裁决'};
    const name=names[pair]||'异系共鸣脉冲';
    fx(w,'resonance',target.x,target.y,{...target,radius:3.5,element,pair,until:w.time+.8});
    eventRecord(w,'resonance',{...target,element,pair,slot,name});note(w,`星轨共鸣 · ${name}`,'combat');
    for(const e of w.enemies)if(e.hp>0&&distance(e,target)<=3.5&&space.sameSurface(e,target)&&lineClear(w,target,e)){
      if(pair==='fire+wind'){const dir=unit(target.x-e.x,target.y-e.y);move(w,e,dir.x*.7,dir.y*.7);}
      if(pair==='ice+lightning'){e.chillUntil=w.time+controlDuration(w,e,2.5);e.freezeUntil=w.time+controlDuration(w,e,.9);e.windup=0;e.rush=0;}
      if(pair==='fire+plant'){ignite(w,e,2,e.burnSource??null);e.rootUntil=w.time+controlDuration(w,e,1.5);}
      if(pair==='lightning+shadow')e.shadowUntil=w.time+controlDuration(w,e,4);
      damage(w,e,names[pair]?12:8,{team:'hero',element,center:target,...(w.mission?.abyssEvolution?.enabled?{isResonance:true}:{})});
    }
    resonanceField(w,target);
    if(!names[pair])p.mana=Math.min(p.maxMana,p.mana+8);
  }
  p.lastCast={element,slot,skillId,time:w.time,...target,z:target.z??0};p.enchant={element,until:w.time+4};
}

function observedStatuses(w,target){return (target.statuses||[]).filter(s=>s.until>w.time).map(({id,key,label,element,dps,until,abilityId,effect})=>({id,key,label,element,dps,remaining:until-w.time,abilityId,...(effect?{effect}:{})}));}
/** 向法术观察与玩家界面提供同一份有效状态和剩余秒数。 */
export function combatStatus(w,p=w.player){
  const focusRemaining=Math.max(0,(p.focusUntil||0)-w.time);
  const enchant=p.enchant?.until>w.time?{...p.enchant,remaining:p.enchant.until-w.time}:null;
  const remaining=p.lastCast?Math.max(0,2.5-(w.time-p.lastCast.time)):0;
  return {focusStacks:focusRemaining>0?p.focusStacks||0:0,focusRemaining,enchant,lastCast:remaining>0?{...p.lastCast,remaining}:null,mistCorrosion:Math.round(p.mistCorrosion||0),corrosionStage:(p.mistCorrosion||0)>=70?2:(p.mistCorrosion||0)>=30?1:0};
}

/** 敌人离开高台后按重力逐帧下落，仅在落地时结算一次伤害和眩晕。 */
function fallStep(w,e,dt){
  const f=e.fall;if(!f)return;
  e.z-=f.velocity*dt+9*dt*dt;f.velocity+=18*dt;
  if(e.z>f.targetZ)return;
  const drop=f.fromZ-f.targetZ;
  Object.assign(e,{z:f.targetZ,surfaceId:f.surfaceId,layer:f.layer,stunUntil:Math.max(e.stunUntil||0,w.time+1.2),windup:0,rush:0});delete e.fall;
  damage(w,e,4.5*drop,{team:'environment',kind:'fall'});
  if(f.fromZ>.5&&drop>=2.2)meteorImpact(w,e,drop);
  fx(w,'landing',e.x,e.y,{z:e.z,radius:1.2});eventRecord(w,'fall-land',{targetId:e.id,drop,damage:4.5*drop,stun:1.2});
  note(w,`${e.name}从高台坠落 ${drop.toFixed(1)} 米，受到 ${(4.5*drop).toFixed(1)} 点坠落伤害，眩晕 1.2 秒。`,'combat');
}
function statusEvent(w,type,target,status,extra={}){eventRecord(w,type,{targetId:target.id,statusId:status.id,key:status.key,label:status.label,element:status.element,dps:status.dps,until:status.until,overcharged:status.overcharged,abilityId:status.abilityId,...extra});}
/** 点燃目标并保留周期命中去重状态，刷新灼烧不会丢失尚未结算的区间。 */
function ignite(w,target,duration,abilityId=null,source={}){
  if(!(target.burnUntil>w.time)){target.burnLastTick=w.time;target.burnHitTargetIds=[];}
  refreshElementTimer(w,target,'burnUntil',duration);target.burnSource=abilityId;target.burnContext={team:source.team??'hero',...spellDamageSource(source)};(target.burnHitTargetIds??=[]);
}
/** 按实际存活区间结算灼烧，最后一帧不足一个步长也计入。 */
function burnStep(w,target,dt){
  if(!Number.isFinite(target.burnUntil))return;
  const end=Math.min(w.time,target.burnUntil),last=target.burnLastTick??w.time-dt,elapsed=Math.max(0,end-last);
  if(target.hp>0&&elapsed>0)damage(w,target,elapsed*2,{team:'hero',...target.burnContext,abilityId:target.burnSource,element:'fire',periodic:true,hitTargetIds:target.burnHitTargetIds??=[]});
  target.burnLastTick=end;
  if (end >= target.burnUntil) delete target.burnContext;
}
/** 状态附着于受击实体，跨阵营结算并保留原施法来源。 */
function statusStep(w){
  for(const target of [w.player,...(w.companions||[]),...w.enemies,...w.props]){
    if(!target.statuses?.length)continue;
    const remaining=[];
    for(const status of target.statuses){
      if(target.hp>0){
        const end=Math.min(w.time,status.until),elapsed=Math.max(0,end-status.lastTick);
        if(elapsed>0){const hp=target.hp;damage(w,target,status.dps*elapsed,{team:status.team??'hero',...spellDamageSource(status),overcharged:status.overcharged,abilityId:status.abilityId,element:status.element,periodic:true,hitTargetIds:(status.hitTargetIds??=[])});
          if(!status.casterKind||status.casterKind==='hero')(w.stats.statusDamageByTarget??={})[target.id]=(w.stats.statusDamageByTarget?.[target.id]||0)+hp-target.hp;status.lastTick=end;}
      }
      if(target.hp<=0||status.until<=w.time)statusEvent(w,'status-expired',target,status,{reason:target.hp<=0?'dead':'expiry'});
      else remaining.push(status);
    }
    target.statuses=remaining;
  }
}
function clearDeadStatuses(w) {
  for (const target of [w.player, ...(w.companions || []), ...w.enemies, ...w.props]) {
    if (!(target.hp <= 0)) continue;
    // 死亡的敌人不再经过灼烧步进，同时结束它的周期伤害和来源归属。
    if (target.burnContext?.castId) { target.burnUntil = 0; delete target.burnContext; }
    if (!target.statuses?.length) continue;
    for (const status of target.statuses) statusEvent(w, 'status-expired', target, status, { reason: 'dead' });
    target.statuses = [];
  }
}
/** 删除技能时清理所有命名空间；换装只清理玩家自身的旧版本。 */
export function clearAbilityStatuses(w,skillId=null,includeNamespaces=true){
  for(const target of [w.player,...(w.companions||[]),...w.enemies,...w.props])if(target.statuses?.length){target.statuses=target.statuses.filter(status=>{if(skillId!==null&&status.skillId!==skillId&&status.abilityId!==skillId&&!(includeNamespaces&&String(status.abilityId||'').endsWith(':'+skillId)))return true;statusEvent(w,'status-expired',target,status,{reason:'removed'});return false;});}
}
const applyOps=createSpellExecutor({damage,move,pushTarget,wall,lineClear,fx,eventRecord,statusEvent,id,scoped,buildCasterContext,resolveCasterEntity,targetsFor});
function invoke(w,active,event,{skipClone=false}={}){
  if(!handlesAbilityEvent(active.source,event.type)){
    if(event.type==='impact')active.pendingHits=[];
    return;
  }
  const output=evaluate(active.source,observation(w,active,event.dt??DT),event,active.memory);
  // 空操作仅更新程序自身的记忆和已消费碰撞，免去整个世界的事务拷贝。
  if(!output.ops.length){
    if(event.type==='impact')active.pendingHits=[];
    active.memory=output.memory;return;
  }
  // 施法首帧已由外层持有独立深度草稿，跳过重复深拷贝；持续帧和碰撞帧仍各自隔离执行。
  const trial=skipClone?w:cloneSpellState(w),candidate=skipClone?active:trial.active.find(a=>a.id===active.id);
  if(event.type==='impact')candidate.pendingHits=[];
  applyOps(trial,candidate,output.ops,event);candidate.memory=output.memory;
  if(!skipClone)commitSpellState(w,trial);
}
/** 捕获施法瞬间的目标位置，射程与可选单位来自施法者上下文。 */
function capturedTarget(w,aim,direction,caster){
  const p=resolveCasterEntity(w,caster),range=caster?.range??(p.tier>=2?16:8);
  const selected=targetsFor(w,caster?.team??'hero').find(e=>e.id===(aim.targetId??p.targetId)&&e.hp>0&&distance(p,e)<=range&&lineClear(w,p,e));
  // 锁定目标已通过三维射程与视线检查，保留实体的实际落点。
  if(selected){
    if(!w.space)return {x:clamp(selected.x,1,w.grid.width-1),y:clamp(selected.y,1,w.grid.height-1),id:selected.id};
    return {x:selected.x,y:selected.y,z:selected.z??p.z??0,surfaceId:selected.surfaceId,layer:selected.layer,id:selected.id};
  }
  let x=aim.targetX??p.targetX,y=aim.targetY??p.targetY;
  if(!finite(x,y)){x=p.x+direction.x*6;y=p.y+direction.y*6;}
  if(!w.space){
    x=clamp(x,1,w.grid.width-1);y=clamp(y,1,w.grid.height-1);
    const d=distance(p,{x,y});
    if(d>range){x=p.x+(x-p.x)*range/d;y=p.y+(y-p.y)*range/d;}
    return {x,y,id:null};
  }
  // 自由瞄准沿三维方向裁剪，再查询射程边缘实际承接法术的表面。
  let at=space.supportNear(w.space,x,y,aim.targetZ??p.z,aim.surfaceId);
  let z=at?.height??(Number.isFinite(aim.targetZ)?aim.targetZ:p.z??0);
  const d=distance(p,{x,y,z});
  if(d>range){
    x=p.x+(x-p.x)*range/d;y=p.y+(y-p.y)*range/d;
    z=(p.z??0)+(z-(p.z??0))*range/d;
    at=space.supportNear(w.space,x,y,z,aim.surfaceId);
  }
  return {x,y,z:at?.height??z,surfaceId:at?.id,layer:at?.layer,id:null};
}
/** 施法成功后结算过载、共鸣和附魔；任何失败均完整回滚。 */
export function cast(w,slot,aim={x:w.player.aimX,y:w.player.aimY},options={}){
  const borrowed=w.player.borrowed;
  const borrowedValid=slot==='borrowed'&&borrowed&&(borrowed.until==null||borrowed.until>w.time)&&borrowed.skill;
  const isEcho=options.isEcho===true;
  const skill=isEcho&&options.skillOverride?options.skillOverride:(slot==='borrowed'?borrowedValid:w.skills.find(s=>s.slot===slot&&s.id&&typeof s.source==='string'&&s.source.trim()));
  if(!skill)throw new Error(slot==='borrowed'?'先在试炼石碑按 F 借用临时秘典':'先创造并装备这项能力');
  const p=w.player,requiredSlot=isEcho||slot==='borrowed'?null:slot;
  const bloodpact=!isEcho&&p.buffs?getBuffPower(p,'bloodpact',w.time):0;
  const hpCost=bloodpact>0?Math.max(1,Math.round(skill.manaCost*0.2)):0;
  if(requiredSlot&&!unlockedSlots(p).includes(requiredSlot))throw new Error('法术槽尚未解锁');
  if(!isEcho&&!(bloodpact>0)&&p.mana<skill.manaCost){
    if(slot!=='borrowed')recordCastBlocked(w,{skill,slot,reason:'noMana'});
    throw new Error('魔力不足，稍等恢复或回营地休整');
  }
  const cdKey=slot==='borrowed'?'borrowed:'+skill.id:slot;
  if(!isEcho&&(p.cooldowns[cdKey]??(slot==='borrowed'?0:p.cooldowns[slot])??0)>w.time){
    if(slot!=='borrowed')recordCastBlocked(w,{skill,slot,reason:'cooldown'});
    throw new Error('能力还在恢复');
  }
  if(!isEcho&&w.active.some(a=>(a.abilityId??a.skillId)===skill.id&&!a.finished)){
    if(slot!=='borrowed')recordCastBlocked(w,{skill,slot,reason:'cooldown'});
    throw new Error('这项能力仍在维持');
  }
  const backupRefs={...w},draft=cloneSpellState(w),dp=draft.player,direction=finite(aim.x,aim.y)?unit(aim.x,aim.y):{x:dp.aimX,y:dp.aimY};
  const charged=!isEcho&&instantCharge(draft,slot);
  const focused=!isEcho&&dp.focusUntil>draft.time&&dp.focusStacks>=3,overcharged=options.overcharged===true||focused||charged;
  const heroCastTier=Math.max(
    dp.tier??2,
    Number.isInteger(skill.tier)?skill.tier:0,
    slot==='borrowed'||skill.budgetVersion>=2||skill.forbidden||draft.librarySkillIds?.includes(skill.id)?2:0,
  );
  const caster=buildCasterContext('hero',dp,{tier:heroCastTier});
  const active={id:id(draft,'a'),skillId:skill.id,abilityId:skill.id,caster,source:skill.source,spaceVersion:skill.spaceVersion??1,start:draft.time,until:draft.time+skill.duration,memory:{},pendingHits:[],aim:direction,target:capturedTarget(draft,aim,direction,caster),overcharged,power:computeSpellPowerBudget(skill,overcharged),operations:0,finished:false,
    ...(skill.budgetVersion>=2?{budgetVersion:2}:{}),
    ...(skill.forbidden?{forbidden:true}:{})};
  const zoneCd=dp.zone?.cooldownScale;
  const altarScale=dp.altarBoon?.until > draft.time ? .75 : 1;
  const rapid=dp.buffs?getBuffPower(dp,'rapid',draft.time):0;
  const rapidScale=rapid>0?Math.max(0.1,1-Math.min(0.9,rapid)):1;
  if(dp.weapon==='greatsword' && dp.parryBuffStacks>0 && dp.parryBuffUntil>draft.time){
    ((draft.ext??={}).parryCastStacks??={})[active.id]=dp.parryBuffStacks;
    dp.parryBuffStacks=0;
  }
  const nextCd=draft.time+skill.cooldown*(dp.bonuses?.cooldownScale||1)*(Number.isFinite(zoneCd)?zoneCd:1)*altarScale*rapidScale;
  draft.active.push(active);
  if(!isEcho){
    if(bloodpact>0)dp.hp=Math.max(1,dp.hp-hpCost);
    else dp.mana-=skill.manaCost;
    dp.cooldowns[cdKey]=nextCd;
    const echoPower=dp.buffs?getBuffPower(dp,'echo',draft.time):0;
    if(echoPower>0&&/\btype\s*:\s*['"](?:projectile|beam|burst|field|decoy|status|push|shift)['"]/.test(skill.source||'')){
      ((draft.ext??={}).echoQueue??=[]).push({at:draft.time+0.35,slot,skill:copy(skill),aim:{...aim,...direction}});
    }
  }
  try{invoke(draft,active,{type:'cast',elapsed:0,dt:DT},{skipClone:true});commitSpellState(w,draft);w.stats.abilityCasts++;if(skill.id)(w.stats.abilityCastsById??={})[skill.id]=(w.stats.abilityCastsById?.[skill.id]||0)+1;markMilestone(w,'cast');
    if(!isEcho&&slot!=='borrowed')recordSpellCast(w,{skill,slot,castId:active.id,manaSpent:bloodpact>0?0:skill.manaCost,overcharged});
    if(focused){
      w.player.focusStacks-=3;
      if(w.player.weapon==='rapier')w.player.mana=Math.min(w.player.maxMana,w.player.mana+Math.round(skill.manaCost*.2)
        +skill.manaCost*(abyssSwordMods(w)?.rapierFocusRefund??0));
    }
    const element=resolveSkillElement(skill);
    if(overcharged){markMilestone(w,'overcharge');w.stats.overchargeCasts=(w.stats.overchargeCasts||0)+1;eventRecord(w,'overcharge-cast',{slot,element});fx(w,'overcharge',w.player.x,w.player.y,{radius:2,element,until:w.time+.8});}
    if(['fire','wind'].includes(element)&&(w.player.mistCorrosion||0)>0)w.player.mistCorrosion=Math.max(0,w.player.mistCorrosion-35);
    if(element==='wind')disperseWeaverOrbs(w,w.player);
    resonate(w,element,slot,active.target,skill.id);fx(w,'cast',w.player.x,w.player.y,{radius:1,element});
    if(!isEcho&&!options.isClone){releaseAbsorb(w,element);spawnCloneBolt(w,direction,element);}
    afterCast(w,slot,skill,active.target,charged,focused);
    w.player.combatMoveUntil=w.time+.5;
    if(backupRefs.player&&backupRefs.player!==w.player){Object.assign(backupRefs.player,w.player);w.player=backupRefs.player;}
    return {overcharged,focused,message:`${focused?'把控满层瞬发过载':charged?'蓄核瞬发过载':overcharged?'长按共鸣过载':'已施放'} · ${skill.name}。`};}
  catch(error){commitSpellState(w,backupRefs);throw new Error('能力未施放，魔力未扣除：'+error.message);}
}
/** 非玩家施法错误只进入扩展日志，最多保留最近六十四条。 */
function logCasterError(w,caster,abilityId,error){
  const log=((w.ext??={}).casterLog??=[]);
  log.push({time:w.time,casterId:caster?.casterId??null,kind:caster?.kind??null,abilityId:abilityId??null,error:error.message});
  if(log.length>64)log.splice(0,log.length-64);
}
/** 独立施法入口：以命名空间隔离程序，并将整次失败原子回滚。 */
export function castAs(w,ctx,skill,aim={},options={}){
  const abilityId=ctx?.abilityNs?`${ctx.abilityNs}:${skill?.id}`:skill?.id,backupRefs={...w},draft=cloneSpellState(w);
  try{
    if(!['hero','companion','anchor','nemesis'].includes(ctx?.kind))throw new Error('施法者类型无效');
    if(typeof skill?.source!=='string'||!skill.source.trim())throw new Error('没有完整的能力程序');
    const p=resolveCasterEntity(draft,ctx);if(!p||p.hp<=0||p.stasis)throw new Error('施法者不在场或无法施法');
    if(!ctx.relicProjection&&draft.active.some(a=>(a.abilityId??a.skillId)===abilityId&&!a.finished))throw new Error('这项能力仍在维持');
    const direction=finite(aim.x,aim.y)?unit(aim.x,aim.y):unit((aim.targetX??p.x+1)-p.x,(aim.targetY??p.y)-p.y);
    const active={id:id(draft,'a'),skillId:skill.id,abilityId,caster:copy(ctx),source:skill.source,spaceVersion:skill.spaceVersion??1,start:draft.time,until:draft.time+skill.duration,memory:{},pendingHits:[],aim:direction,target:capturedTarget(draft,aim,direction,ctx),overcharged:false,power:skill.manaCost*2,operations:0,finished:false};
    draft.active.push(active);invoke(draft,active,{type:'cast',elapsed:0,dt:DT},{skipClone:true});
    commitSpellState(w,draft);
    return w.active.find(a=>a.id===active.id);
  }catch(error){
    commitSpellState(w,backupRefs);logCasterError(w,ctx,abilityId,error);
    if(options.rethrow)throw error;
    return null;
  }
}
/** 停止失败程序；玩家继续使用原提示，其他施法者只记录扩展日志。 */
function stopFailedCast(w,activeId,error){
  const failed=w.active.find(a=>a.id===activeId);if(!failed)return;
  failed.finished=true;
  if(failed.caster&&failed.caster.kind!=='hero')logCasterError(w,failed.caster,failed.abilityId??failed.skillId,error);
  else note(w,'能力已停止：'+error.message+'。可以在创造中修订。','failure');
}
/** 按统一权限装配能力，并移除旧版本持续效果。 */
export function equip(w,value,slot='q',provenance={}){
  if(w.player.tier<1)throw new Error('先取得火种残片，恢复创造能力');
  if(!unlockedSlots(w.player).includes(slot))throw new Error('风之共鸣尚未开放第二个能力槽');
  const normalized=normalizeAbility(value,w.player.tier),old=w.skills.find(s=>s.slot===slot);
  if(old){w.active=w.active.filter(a=>(a.abilityId??a.skillId)!==old.id);w.projectiles=w.projectiles.filter(b=>b.abilityId!==old.id);w.fields=w.fields.filter(f=>f.abilityId!==old.id);w.effects=w.effects.filter(f=>f.abilityId!==old.id);clearAbilityStatuses(w,old.id,false);}
  const skill={...normalized,...(ELEMENTS.includes(value.element)?{element:value.element}:{}),spaceVersion:value.spaceVersion??1,...provenance,id:old?.id||id(w,'s'),version:(old?.version||0)+1,slot};
  w.skills=w.skills.filter(s=>s.slot!==slot).concat(skill);w.player.cooldowns[slot]=0;
  note(w,`${skill.name}已装备。按 ${slot.toUpperCase()} 在实战中使用。`,'growth');return skill;
}
/** 发射独立节流的远程剑气，保留基础火弹数值。 */
function spawnBasic(w,aim){const p=w.player;if((p.cooldowns.shot||0)>w.time||p.mana<2)return;
  const dir=unit(aim.x,aim.y);p.aimX=dir.x;p.aimY=dir.y;p.mana-=2;p.cooldowns.shot=w.time+.38;w.stats.shots++;
  const target=w.space?capturedTarget(w,aim,dir):null;const horizontal=target?Math.max(.2,Math.hypot(target.x-p.x,target.y-p.y)):1;
  const startZ=(p.z??0)+1.2,targetZ=target?(target.z??p.z):startZ;
  const aimZ=target?(targetZ>p.z+.5?targetZ+1.15:target.id?targetZ+.85:targetZ+.55):startZ;
  w.projectiles.push({id:id(w,'b'),x:p.x+dir.x*(w.space?0:.3),y:p.y+dir.y*(w.space?0:.3),...(w.space?{z:startZ,vz:(aimZ-startZ)/horizontal*10,surfaceId:p.surfaceId}:{}),vx:dir.x*10,vy:dir.y*10,damage:7,radius:.18,until:w.time+1.1,team:'hero',element:'fire',pierce:0,hitIds:[]});fx(w,'muzzle',p.x,p.y);
}
function inStrike(p, target, dir, shape) {
  const dx = target.x - p.x, dy = target.y - p.y, forward = dx * dir.x + dy * dir.y;
  if (shape.impactRadius) return Math.hypot(target.x - shape.impactX, target.y - shape.impactY) <= shape.impactRadius;
  if (shape.halfWidth) return forward >= 0 && forward <= shape.length && Math.abs(dx * dir.y - dy * dir.x) <= shape.halfWidth;
  const d = Math.hypot(dx, dy);
  return d <= shape.radius && (d < .55 || forward >= d * Math.cos(shape.arc * Math.PI / 360));
}

function parryProjectiles(w, dir, shape, waveLevel) {
  const p=w.player, shatter=shape.finisherKind==='earth-shatter';
  const shield=abyssSwordMods(w)?.greatswordParryShield;
  const reach={...shape,radius:shape.radius+.28+(waveLevel>=1?.35:0)};
  if(shatter)reach.impactRadius+=.45;
  if(!(p.parryBuffUntil>w.time))p.parryBuffStacks=0;
  for(const b of w.projectiles){
    if(b.team!=='enemy'||b.until<=w.time||Math.abs((b.z??.6)-((p.z??0)+.9))>1.35||!inStrike(p,b,dir,reach))continue;
    const incoming=b.vx*(p.x-b.x)+b.vy*(p.y-b.y)>0;
    const perfect=shatter||waveLevel>=2||incoming&&distance(p,b)<=1.45;
    if(perfect){
      const speed=Math.max(12,Math.hypot(b.vx,b.vy)*1.4);
      Object.assign(b,{team:'hero',turnRate:0,vx:dir.x*speed,vy:dir.y*speed,vz:0,gravity:0,
        damage:(b.damage||9)*1.8,until:w.time+1.2,hitIds:[],parried:true,parrySplash:waveLevel>=1,collision:'targets'});
      // 原施法者也能被反击命中，且无法再操纵或响应已被偏转的飞弹。
      for(const key of ['owner','casterEntityId','castId','casterKind','abilityId','damageScale','preventHardControl','nativeDerivative'])delete b[key];
      p.focusStacks=Math.min(3,(p.focusStacks||0)+1);p.focusUntil=w.time+10;
      if(shield){
        p.shield=Math.min(40+(p.bonuses?.shieldCapBonus??0),(p.shield??0)+shield);
        p.shieldUntil=Number.MAX_SAFE_INTEGER;
        (w.ext??={}).greatswordParryEmpoweredUntil=w.time+5;
      }
      fx(w,'parry',b.x,b.y,{z:b.z??.6,radius:.9,element:b.element||'space'});
    }else{
      b.until=0;
      fx(w,'spark',b.x,b.y,{z:b.z??.6,element:b.element||'wind'});
    }
    parryStars(w,dir);
    p.mana=Math.min(p.maxMana,p.mana+(perfect?4:3));
    p.parryBuffStacks=Math.min(3,(p.parryBuffStacks||0)+1);p.parryBuffUntil=w.time+6;
  }
}

/** 按剑种与整备选择命中区域；位移由下一段移动输入连续推进。 */
export function swordAttack(w,aim={x:w.player.aimX,y:w.player.aimY}){
  const p=w.player,weapon=WEAPONS[p.weapon]||WEAPONS.balanced;
  const mods=abyssSwordMods(w);
  const longsword=p.weapon==='balanced'?mods:undefined;
  const greatsword=p.weapon==='greatsword'?mods:undefined;
  const rapier=p.weapon==='rapier'?mods:undefined;
  const waveLevel=Number(p.upgrades?.swordWave??p.bonuses?.swordWaveLevel??0);
  const tx=aim.targetX,ty=aim.targetY,dir=finite(tx,ty)?unit(tx-p.x,ty-p.y):unit(aim.x??p.aimX,aim.y??p.aimY);
  // 仅未解锁佩剑、旧平面输入或明确选中的远处实体触发付费火弹。
  const explicitFarTarget=Boolean(aim.targetId)&&(distance(p,{x:tx,y:ty,z:aim.targetZ??p.z})>weapon.range+.3||Math.abs((aim.targetZ??p.z??0)-(p.z??0))>1.2);
  if(!w.space&&(!finite(tx,ty)||p.tier===0||explicitFarTarget))spawnBasic(w,{...aim,...dir});
  if((p.cooldowns.melee||0)>w.time)return;
  const corrosionStage=(p.mistCorrosion||0)>=70?2:(p.mistCorrosion||0)>=30?1:0;
  const rapid=p.buffs?getBuffPower(p,'rapid',w.time):0;
  p.cooldowns.melee=w.time+weapon.cooldown*(corrosionStage===2?1.35:corrosionStage===1?1.2:1)*(rapid>0?Math.max(0.15,1-Math.min(0.85,rapid)):1);p.aimX=dir.x;p.aimY=dir.y;
  p.comboStep=p.comboUntil>w.time?(p.comboStep||0)%3+1:1;p.comboUntil=w.time+1.25;
  p.combatMoveUntil=w.time+(p.weapon==='rapier'?.18:.5);
  if(p.weapon==='greatsword')p.poiseUntil=w.time+.38;
  const rawDashStrike=p.dashStrikeUntil>0&&w.time<=p.dashStrikeUntil;
  p.dashStrikeUntil=0;
  const forwardHold=!aim.attackHold||((p.dashX||0)*dir.x+(p.dashY||0)*dir.y>=.2);
  const dashStrike=rawDashStrike&&forwardHold;
  if(dashStrike){
    p.dashUntil=0;p.lungeX=dir.x;p.lungeY=dir.y;
    if(p.weapon==='rapier'){p.lungeSpeed=24;p.lungeUntil=w.time+.16;}
    else if(p.weapon==='greatsword'){p.lungeSpeed=16;p.lungeUntil=w.time+.15;p.poiseUntil=Math.max(p.poiseUntil||0,w.time+.55);}
    else{p.lungeSpeed=16.5;p.lungeUntil=w.time+.16;p.comboStep=2;}
  }
  if(p.focusUntil<=w.time)p.focusStacks=0;
  const angle=Math.atan2(dir.y,dir.x),element=p.enchant?.until>w.time?p.enchant.element:null;
  if(!w.space&&p.comboStep===3)move(w,p,dir.x*.5,dir.y*.5);
  const finisher=!dashStrike&&p.comboStep===3&&Number(p.upgrades?.swordFinisher??p.bonuses?.swordFinisherLevel??0)>=1;
  const shape=swordStrikeShape(p,weapon,dir,dashStrike,finisher);
  const moon=shape.finisherKind==='moon-cleave',shatter=shape.finisherKind==='earth-shatter',star=shape.finisherKind==='star-pierce';
  if(longsword?.longswordRangeMult&&(dashStrike||moon)){
    shape.radius*=longsword.longswordRangeMult;
    if(dashStrike)shape.dashImpactRadius*=longsword.longswordRangeMult;
  }
  if(rapier?.rapierRangeMult){
    shape.radius*=rapier.rapierRangeMult;
    if(shape.length)shape.length*=rapier.rapierRangeMult;
  }
  if(dashStrike&&greatsword?.greatswordDashDamageMult)shape.multiplier*=greatsword.greatswordDashDamageMult;
  const parryStacks=p.weapon==='greatsword'&&p.parryBuffUntil>w.time?p.parryBuffStacks||0:0;
  let swordScale=(p.forgedSwordUntil>w.time?1.25:1)*(1+.15*parryStacks);
  if(finisher&&mods?.finisherDamageMult)swordScale*=mods.finisherDamageMult;
  if(greatsword?.greatswordParryDamageMult&&w.ext?.greatswordParryEmpoweredUntil>w.time){
    swordScale*=greatsword.greatswordParryDamageMult;
    delete w.ext.greatswordParryEmpoweredUntil;
  }
  const {arc,radius,finisherKind,impactX,impactY,impactRadius}=shape;
  fx(w,'slash',p.x,p.y,{angle,arc,radius,combo:p.comboStep,element,weapon:p.weapon,finisher,dashStrike,
    startedAt:w.time,until:w.time+(p.weapon==='greatsword'?.5:.45),
    ...(finisher?{finisherKind}:{}),...(Number.isFinite(impactX)?{impactX,impactY,impactRadius}:Number.isFinite(shape.dashImpactRadius)?{impactX:shape.dashImpactX,impactY:shape.dashImpactY,impactRadius:shape.dashImpactRadius}:{}),
    ...(shape.shoulderBash?{shoulderBash:true}:{}),...(shape.length?{length:shape.length,halfWidth:shape.halfWidth}:{})});
  // 附魔期、第三段连招或长/细剑冲刺斩免费发射穿透剑气，并按瞄准楼层调整竖直速度。
  if(p.weapon!=='greatsword'&&(dashStrike||moon||waveLevel>=1&&p.comboStep===3||waveLevel>=2&&Boolean(element))){
    const reach=w.space&&(p.comboStep===3||dashStrike)?.85:.35;
    const startZ=(p.z??0)+1;
    let sx=p.x+dir.x*reach,sy=p.y+dir.y*reach;
    if(w.space&&space.trace(w.space,{x:p.x,y:p.y,z:startZ},{x:sx,y:sy,z:startZ})){sx=p.x;sy=p.y;}
    const aimZ=finite(tx,ty)?(aim.targetZ??p.z??0)+.9:startZ,horiz=finite(tx,ty)?Math.max(1,Math.hypot(tx-sx,ty-sy)):1;
    const waveSpeed=(dashStrike?(p.weapon==='rapier'?22:15):p.weapon==='rapier'&&p.comboStep===3?18.5:11)*(longsword?.longswordWaveSpeedMult??1);
    const waveVz=w.space?clamp((aimZ-startZ)/horiz*waveSpeed,-10,10):0;
    const waveDamage=((element?6:5)+(dashStrike?2:0)+(moon&&waveLevel>=1?3:0))*swordScale*
      (mods?.waveDamageMult??1)*(longsword?.longswordWaveDamageMult??1);
    w.projectiles.push({id:id(w,'b'),tag:'sword-wave',weapon:p.weapon,fromCombo3:p.weapon==='balanced'&&p.comboStep===3,x:sx,y:sy,...(w.space?{z:startZ,vz:waveVz,surfaceId:p.surfaceId}:{}),vx:dir.x*waveSpeed,vy:dir.y*waveSpeed,damage:waveDamage,radius:dashStrike?.3:moon?(waveLevel>=1?.34:.3):.24,until:w.time+.65,team:'hero',element:element||'wind',pierce:dashStrike||moon?true:1+(longsword?.longswordWavePierce??0),hitIds:[],
      ...(longsword?.longswordWaveMana?{abyssWaveMana:longsword.longswordWaveMana}:{})});
  }
  const rapierDashBurst=!star&&dashStrike&&p.weapon==='rapier'&&Boolean(element);
  let starCenter=null,echoTarget=null,hitEnemy=false;
  for(const e of [...w.enemies,...w.props]){
    if(!(e.hp>0)||e.kind==='decoy'||!inStrike(p,e,dir,shape)||!w.space&&Math.abs((e.z??0)-(p.z??0))>1.2||w.space&&!space.sameSurface(p,e)||!lineClear(w,p,e))continue;
    const enemy=w.enemies.includes(e),hitDir=unit(e.x-p.x,e.y-p.y);
    if((star||rapierDashBurst)&&element&&enemy&&(!starCenter||e.id===aim.targetId||starCenter.id!==aim.targetId&&distance(p,e)<distance(p,starCenter)))
      starCenter={id:e.id,x:e.x,y:e.y,z:e.z??0,surfaceId:e.surfaceId};
    const armored=Boolean(e.ward)&&!element&&!shatter;
    if(armored&&!e.wardHintShown){e.wardHintShown=true;note(w,`${e.name}受源能护甲保护，近战伤害大幅衰减，请用法术或机关破甲！`,'combat');}
    const beforeHp=e.hp;
    let armorMult=armored?(dashStrike&&p.weapon==='greatsword'?.65:.25):1;
    if(greatsword?.greatswordArmorDamageMult&&(e.ward||e.shield>0||e.wardShield>0))
      armorMult*=greatsword.greatswordArmorDamageMult;
    const weakPoint=p.weapon==='rapier'&&enemy&&(e.windup>w.time||e.rush>w.time)
      ?(dashStrike?1.35:1.2)*(rapier?.rapierWeakPointMult??1):1;
    const heavyStagger=enemy&&greatsword?.greatswordStagger&&!dashStrike&&p.comboStep>=2?greatsword.greatswordStagger:0;
    damage(w,e,weapon.damage*swordScale*weakPoint*shape.multiplier*(e.kind==='crate'?weapon.crateMult:1)*armorMult,shatter?{team:'hero',kind:'earth-shatter'}:{team:'hero'});
    if(element){damage(w,e,4*swordScale*weakPoint,{team:'hero',element});if(element==='fire')ignite(w,e,1.5,null);}
    if(heavyStagger&&e.staggerUntil>w.time)e.staggerUntil+=heavyStagger;
    if(enemy && !dashStrike && p.comboStep===3 && !echoTarget && beforeHp>e.hp && hasRelic(w,'echo-blade-sigil'))
      echoTarget={id:e.id,x:e.x,y:e.y,z:e.z??0,surfaceId:e.surfaceId??null};
    if(enemy){hitEnemy=true;p.mana=Math.min(p.maxMana,p.mana+5);p.focusStacks=star?3:Math.min(3,(p.focusStacks||0)+(dashStrike&&p.weapon==='rapier'?2:1));p.focusUntil=w.time+10;}
    const knockback=shatter?1.4:dashStrike&&p.weapon==='greatsword'?1.65:dashStrike&&p.weapon==='balanced'?.95:p.weapon==='greatsword'&&p.comboStep===2?1.35:weapon.knockback;
    if(!e.ward&&enemy)pushTarget(w,e,hitDir.x*knockback,hitDir.y*knockback);
    const dashInterrupt=dashStrike&&p.weapon!=='rapier';
    if(enemy&&(!e.ward||p.weapon==='greatsword')&&!e.elite&&!e.boss&&!['elite','defector'].includes(e.kind)&&(p.weapon!=='rapier'||element)&&(dashInterrupt||p.comboStep===3||p.weapon==='greatsword'||element)){
      const baseStun=shatter?.65:dashStrike&&p.weapon==='greatsword'?.55:p.weapon==='greatsword'?.35:dashStrike&&p.weapon==='balanced'?.28:.2;
      e.windup=0;e.rush=0;e.stunUntil=Math.max(e.stunUntil||0,w.time+controlDuration(w,e,baseStun+heavyStagger));
    }
    emitSimHit(w,{source:'sword',kind:'target',targetId:e.id,targetKind:e.kind,x:e.x,y:e.y,z:e.z??0,surfaceId:e.surfaceId,element,damage:beforeHp-e.hp});
  }
  if(hitEnemy&&moon&&longsword?.longswordMoonCooldown)
    for(const slot of unlockedSlots(p))if(p.cooldowns[slot]>w.time)
      p.cooldowns[slot]=Math.max(w.time,p.cooldowns[slot]-longsword.longswordMoonCooldown);
  if(hitEnemy&&dashStrike)p.mana=Math.min(p.maxMana,p.mana+(p.weapon==='balanced'?5:6)+(rapier?.rapierDashMana??0));
  if(p.weapon==='greatsword'){
    if(hitEnemy&&parryStacks)p.parryBuffStacks=0;
    parryProjectiles(w,dir,shape,waveLevel);
  }
  if(starCenter){
    const starRadius=(star?1.8:1.6)*(rapier?.rapierStarRadiusMult??1),starDmg=(star?6:4)*swordScale*(rapier?.rapierStarDamageMult??1);
    fx(w,'burst',starCenter.x,starCenter.y,{z:starCenter.z,surfaceId:starCenter.surfaceId,radius:starRadius,element});
    for(const e of targetsFor(w,'hero')){
      if(!(e.hp>0)||e.kind==='decoy'||!space.sameSurface(starCenter,e)||distance(starCenter,e)>starRadius||!lineClear(w,starCenter,e))continue;
      damage(w,e,starDmg,{team:'hero',element,center:starCenter});
      if(element==='fire')ignite(w,e,1.5,null);
    }
  }
  if(hitEnemy){releaseAbsorb(w,element||'fire');}
  spawnCloneBolt(w,dir,element||'shadow');
  if(echoTarget)echoFinisher(w,echoTarget);
}

export function navigation(w,e,target){
  if(w.space){
    if(!e.nav||e.nav.until<w.time||distance(e.nav.target,target)>1){
      // 两张表按原序就地筛选；同帧受伤、替换或移动的障碍立即参与下一次寻路。
      e.nav={until:w.time+.8,target:{...target},dir:space.navigation(w.space,e,target,w.obstacles||undefined,w.props)};
    }
    return e.nav.dir;
  }
  if(lineClear(w,e,target))return unit(target.x-e.x,target.y-e.y);
  const sx=Math.floor(e.x),sy=Math.floor(e.y),tx=Math.floor(target.x),ty=Math.floor(target.y),queue=[{x:sx,y:sy,first:null}],seen=new Set([`${sx},${sy}`]);
  for(let i=0;i<queue.length&&i<650;i++){
    const n=queue[i];if(n.x===tx&&n.y===ty&&n.first)return unit(n.first.x+.5-e.x,n.first.y+.5-e.y);
    for(const [dx,dy]of [[1,0],[-1,0],[0,1],[0,-1]]){const x=n.x+dx,y=n.y+dy,key=`${x},${y}`;if(seen.has(key)||wall(w,x+.5,y+.5,.27))continue;seen.add(key);queue.push({x,y,first:n.first||{x,y}});}
  }return {x:0,y:0};
}
/** 敌方先询系统目标，再选六米内可见同伴或图腾，最后回退玩家。 */
function enemyStep(w,e,dt){
  if(e.hp<=0)return;
  if(e.passiveTarget){burnStep(w,e,dt);return;}
  if(e.prismTarget)return;
  if(e.waitForGate&&!w.props?.some(p=>p.id===e.waitForGate&&(p.unlocked||p.active)))return;
  const rawDt=dt;
  const chrono=w.player?.buffs?getBuffPower(w.player,'chrono',w.time):0;
  const chronoScale=chrono>0?Math.max(0.08,1-Math.min(0.92,chrono)):1;
  if(chronoScale<1){
    const pause=rawDt*(1-chronoScale);
    if(e.windup>w.time)e.windup+=pause;
    if(e.rush>w.time)e.rush+=pause;
    if(e.cooldown>w.time)e.cooldown+=pause;
    if(e.castReleaseAt>w.time)e.castReleaseAt+=pause;
    dt*=chronoScale;
  }
  if(e.archetype==='spore-bomber' && e.fuseUntil && e.fuseUntil<=w.time){stepArchetype(w,e,w.player,dt);return;}
  if(e.fall)return;
  if(releaseSpeciesCast(w,e)||e.burrowedUntil)return;
  if(e.wardShield>0 && e.wardShieldUntil<=w.time)e.wardShield=0;
  if(w.combatTuning)tuneMonster(w,e);
  burnStep(w,e,rawDt);
  const ai=entityMeta(e.kind)?.ai;
  if(ai&&ai!=='rusher'&&ai!=='ranger'&&ai!=='elite')return;
  if(e.hp<=0||e.stunUntil>w.time||e.freezeUntil>w.time||e.rootUntil>w.time)return;
  if(e.chillUntil>w.time)dt*=.62;
  const charmed=e.charmUntil>w.time;
  const charmTarget=charmed?w.enemies.filter(o=>o.id!==e.id&&o.hp>0&&(!w.space||space.sameSurface(e,o))&&distance(e,o)<=12).sort((a,b)=>distance(e,a)-distance(e,b))[0]:null;
  const decoy=charmed?charmTarget:(selectSimEnemyTarget(w,e)||[...(w.companions||[]).filter(c=>c&&!c.stasis&&c.hp>0&&c.team==='hero'),...w.props.filter(o=>o.kind==='decoy'&&o.hp>0&&o.until>w.time)].filter(o=>distance(e,o)<=6&&(!w.space||space.sameSurface(e,o))&&lineClear(w,e,o)).sort((a,b)=>distance(e,a)-distance(e,b))[0]);
  if(charmed&&!charmTarget){e.windup=0;e.rush=0;return;}
  if(!decoy&&w.player?.buffs&&getBuffPower(w.player,'stealth',w.time)>0){
    const home={x:e.homeX,y:e.homeY,z:e.homeZ??e.z,surfaceId:e.homeSurfaceId};
    e.windup=0;e.rush=0;if(distance(e,home)<=.3)return;
    const dir=navigation(w,e,home);move(w,e,dir.x*dt,dir.y*dt,.3,false);return;
  }
  const p=decoy||w.player,d=distance(e,p);
  // 封闭楼板另一侧的远处守卫保持脱战；已到归位点时不再启动寻路。
  const unseenFloor=!decoy&&!w.challenge&&w.space&&Math.abs((e.z??0)-(p.z??0))>2.2&&Math.hypot(e.x-p.x,e.y-p.y)>6.5&&!lineClear(w,e,p);
  if(e.archetype==='spore-bomber' && e.fuseUntil)return;
  if(!decoy&&!w.challenge&&(distance(p,w.camp)<3||d>(e.archetype?15:11)||unseenFloor)){
    const home={x:e.homeX,y:e.homeY,z:e.homeZ??e.z,surfaceId:e.homeSurfaceId};
    if(e.poiKind==='hunt-circle'){
      home.x+=2*Math.cos(w.time*.32);
      home.y+=2*Math.sin(w.time*.32);
    }
    e.windup=0;e.rush=0;if(distance(e,home)<=.3)return;
    const dir=navigation(w,e,home);move(w,e,dir.x*dt,dir.y*dt,.3,false);return;
  }
  if(e.archetype && stepArchetype(w,e,p,dt))return;
  const pace=monsterSpeed(w,e), interval=monsterCooldown(w,e)*(w.combatTuning?.baseCooldownMult??1);
  const weakenMult=e.weakenUntil>w.time?(e.weakenScale??0.6):1;
  const hitTeam=charmed?'hero':'enemy';
  if(e.rush>w.time){move(w,e,e.attackX*7*dt*pace,e.attackY*7*dt*pace,.35,false);if(distance(e,p)<.95){damage(w,p,(e.elite?16:10)*weakenMult,{team:hitTeam,damageMult:1,damageCategory:'melee',casterEntityId:e.id,sourceName:e.name,...(charmed?{charmed:true}:{})});e.rush=0;}return;}
  if(e.windup){
    if(e.windup>w.time)return;
    e.windup=0;e.cooldown=w.time+(e.kind==='ranger'?2.6:2.1)*interval;
    if(e.kind==='rusher')e.rush=w.time+.45;
    else w.projectiles.push({id:id(w,'b'),x:e.x+e.attackX*.3,y:e.y+e.attackY*.3,...(w.space?{z:e.z+1.2,vz:e.attackZ??0,surfaceId:e.surfaceId}:{}),vx:e.attackX*5,vy:e.attackY*5,damage:9*weakenMult,radius:.2,until:w.time+2.4,team:hitTeam,casterEntityId:e.id,sourceName:e.name,targetId:p.id,element:'thorn',hitIds:[],pierce:0,...(charmed?{charmed:true}:{})});
    return;
  }
  if(e.cooldown<=w.time&&d<(e.kind==='rusher'?3.2:8)&&lineClear(w,e,p)){
    const dir=unit(p.x-e.x,p.y-e.y);e.attackX=dir.x;e.attackY=dir.y;e.attackZ=((p.z??0)-(e.z??0))/Math.max(.1,Math.hypot(p.x-e.x,p.y-e.y))*5;e.windup=w.time+(e.kind==='rusher'?.65:.85)*(w.combatTuning?.baseCooldownMult??1);return;
  }
  const dir=navigation(w,e,p),speed=(w.combatTuning?(e.kind==='rusher'?2.25:1.65)*(w.combatTuning.baseSpeedMult??1.35):(e.kind==='rusher'?1.65:1.1))*pace;
  if(e.kind==='ranger'&&d<4){move(w,e,-dir.x*speed*dt,-dir.y*speed*dt,.3,false);}
  else if(e.kind==='rusher'?d>1.1:d>5.5)move(w,e,dir.x*speed*dt,dir.y*speed*dt,.3,false);
}
function projectileImpact(w,b,details){
  if(b.nativeDerivative==='pull' && details.kind!=='target'){
    const z=details.kind==='ground'?b.z:b.z-(w.space?.9:.6);
    pullEnemyTargets(w,{...b,z});
  }
  const hit={tag:b.tag,x:b.x,y:b.y,z:b.z??.6,surfaceId:b.surfaceId,...details};
  eventRecord(w,'impact',{...hit,projectileId:b.id,abilityId:b.abilityId});
  const owner=w.active.find(a=>a.id===b.owner&&!a.finished);
  if(owner)(owner.pendingHits??=[]).push(hit);
  emitSimHit(w,{source:'projectile',projectile:b,...hit});
}
function projectilesStep(w,dt){
  for(const b of w.projectiles){
    if(b.until<=w.time)continue;
    if(b.relicProjectile==='starlight-star')steerStar(w,b,dt);
    if(b.turnRate)steerMonsterBolt(w,b,dt);
    if(b.homingSpeed>0&&b.team==='hero'){
      const t=w.enemies.filter(e=>e.hp>0&&!b.hitIds.includes(e.id)&&(!w.space||space.sameSurface(e,b))).sort((a,c)=>distance(a,b)-distance(c,b))[0];
      if(t){const dx=t.x-b.x,dy=t.y-b.y,d=Math.hypot(dx,dy)||1;b.vx=dx/d*b.homingSpeed;b.vy=dy/d*b.homingSpeed;}
    }
    const chrono=w.player?.buffs?getBuffPower(w.player,'chrono',w.time):0;
    const chronoScale=b.team==='enemy'&&chrono>0?Math.max(0.08,1-Math.min(0.92,chrono)):1;
    if(chronoScale<1)b.until+=dt*(1-chronoScale);
    const subdivisions=Math.max(1,Math.ceil(Math.hypot(b.vx,b.vy,b.vz||0)*dt/.18));
    b.sx ??= b.x;b.sy ??= b.y;
    for(let i=0;i<subdivisions&&b.until>w.time;i++){
      const h=dt/subdivisions*projectileTimeScale(w,b)*chronoScale,previousZ=b.z??.6,previous={x:b.x,y:b.y,z:previousZ};
      b.x+=b.vx*h;b.y+=b.vy*h;
      if(b.team==='enemy'&&!b.reflected&&w.fields.length){
        const rf=w.fields.find(f=>f.reflect&&f.team!=='enemy'&&f.until>w.time&&distance(f,b)<=f.radius&&(!w.space||space.sameSurface(f,b)));
        if(rf){b.team='hero';b.reflected=true;b.turnRate=0;b.vx*=-1.4;b.vy*=-1.4;b.vz=-(b.vz||0);b.hitIds=[];fx(w,'shield',b.x,b.y,{radius:.9,element:rf.element||'space'});continue;}
      }
      if(b.z!==undefined){b.vz=(b.vz||0)-(b.gravity||0)*h;b.z=previousZ+b.vz*h;}
      const ignoreNearbyWalls=b.ignoreWalls&&Math.hypot(b.x-b.sx,b.y-b.sy)<=2.8;
      if(w.space){const hit=space.trace(w.space,previous,{x:b.x,y:b.y,z:b.z??.6},b.radius*.25,{ignoreWalls:ignoreNearbyWalls});if(hit){if(b.bounces>0&&hit.kind!=='surface'){b.bounces--;b.x=previous.x;b.y=previous.y;const hitX=space.trace(w.space,previous,{x:previous.x+b.vx*h,y:previous.y,z:previousZ},b.radius*.25);if(hitX)b.vx=-b.vx;else b.vy=-b.vy;fx(w,'spark',b.x,b.y);continue;}Object.assign(b,{x:hit.x,y:hit.y,z:hit.z,surfaceId:hit.surfaceId});b.until=0;projectileImpact(w,b,{kind:hit.kind==='surface'?'ground':'wall',damage:0,surfaceId:hit.surfaceId});fx(w,'landing',b.x,b.y,{z:b.z,radius:.35,element:b.element});break;}}
      if(!w.space&&!ignoreNearbyWalls&&wall(w,b.x,b.y,b.radius*.5)){if(b.bounces>0){b.bounces--;const wx=wall(w,previous.x+b.vx*h,previous.y,b.radius*.5);b.x=previous.x;b.y=previous.y;if(wx)b.vx=-b.vx;else b.vy=-b.vy;fx(w,'spark',b.x,b.y);continue;}b.until=0;projectileImpact(w,b,{kind:'wall',damage:0});fx(w,'spark',b.x,b.y);break;}
      if(!w.space&&b.z!==undefined&&b.z<=0&&(previousZ>0||b.vz<0)){
        b.z=0;b.until=0;projectileImpact(w,b,{kind:'ground',damage:0});fx(w,'landing',b.x,b.y,{radius:.35,element:b.element});break;
      }
      if((!w.space&&(b.z??.6)>1)||b.collision==='ground')continue;
      const targets=targetsFor(w,b.team||'hero');
      for(const e of targets){if(!(e.hp>0)||b.team==='hero'&&e.kind==='decoy'||b.casterEntityId&&e.id===b.casterEntityId||b.hitIds.includes(e.id)||(w.space&&(b.z<(e.z??0)-b.radius||b.z>(e.z??0)+1.4+b.radius))||Math.hypot(b.x-e.x,b.y-e.y)>(e.radius??(e.kind==='barrel'?.5:.4))+b.radius)continue;
        if(b.tag==='weaver-orb' && b.team==='enemy' && e===w.player && e.shield>0 && e.shieldUntil>w.time){
          b.team='hero';b.turnRate=0;b.vx*=-1;b.vy*=-1;b.vz*=-1;b.hitIds=[];
          fx(w,'shield',e.x,e.y,{radius:.8,element:'space'});break;
        }
        const enemy=w.enemies.includes(e);
        const splashCenter=b.parrySplash&&enemy?{x:e.x,y:e.y,z:e.z??0,surfaceId:e.surfaceId}:null;
        if(b.nativeDerivative==='slow')slowEnemyTarget(w,e);
        if(b.nativeDerivative==='pull')pullEnemyTargets(w,{...b,z:e.z??0,surfaceId:e.surfaceId??null});
        b.hitIds.push(e.id);damage(w,e,b.damage,{...(e.archetype==='shieldbearer'?{kind:'projectile',origin:{x:b.x-b.vx,y:b.y-b.vy,z:(b.z??0)-(b.vz??0)}}:{}),...(b.team==='enemy'?{kind:'projectile',damageCategory:'projectile',casterEntityId:b.casterEntityId,sourceName:b.sourceName}:{}),overcharged:b.overcharged,abilityId:b.abilityId,team:b.team,element:b.element,...spellDamageSource(b)});
        if(enemy&&b.abyssWaveMana)w.player.mana=Math.min(w.player.maxMana,w.player.mana+b.abyssWaveMana);
        if(enemy&&b.tag==='sword-wave'&&b.team==='hero'&&!b.abilityId&&!b.parried&&!b.manaReturned){
          b.manaReturned=true;
          w.player.mana=Math.min(w.player.maxMana,w.player.mana+3);
          if(b.fromCombo3&&!b.cdReduced){
            for(const slot of ALL_SLOTS)if(w.player.cooldowns[slot]>w.time)
              w.player.cooldowns[slot]=Math.max(w.time,w.player.cooldowns[slot]-.35);
            b.cdReduced=true;
          }
        }
        if(splashCenter){
          fx(w,'burst',splashCenter.x,splashCenter.y,{z:splashCenter.z,surfaceId:splashCenter.surfaceId,radius:1.8,element:b.element||'space'});
          for(const target of w.enemies)if(target.hp>0&&space.sameSurface(splashCenter,target)&&distance(splashCenter,target)<=1.8&&lineClear(w,splashCenter,target))
            damage(w,target,8,{team:'hero',center:splashCenter});
        }
        projectileImpact(w,b,{kind:'target',targetId:e.id,targetKind:e.kind,damage:b.damage});
        if(b.element==='fire'&&e.id!=='hero')ignite(w,e,1.5,b.abilityId,b);
        if(b.pierce===true)continue;
        if(b.pierce>0)b.pierce--;
        else if(b.bounces>0){
          b.bounces--;
          const next=w.enemies.filter(t=>t.hp>0&&t.id!==e.id&&!b.hitIds.includes(t.id)&&(!w.space||space.sameSurface(t,b))).sort((a,c)=>distance(a,b)-distance(c,b))[0];
          const spd=Math.hypot(b.vx,b.vy)||10;
          if(next){const dx=next.x-b.x,dy=next.y-b.y,d=Math.hypot(dx,dy)||1;b.vx=dx/d*spd;b.vy=dy/d*spd;}
          else{b.vx=-b.vx;b.vy=-b.vy;}
          break;
        }
        else b.until=0;
        if(b.until<=w.time)break;
      }
    }
  }
  w.projectiles=w.projectiles.filter(b=>b.until>w.time);
}
/** 状态和最后一段灼烧都可能在施法程序结束后继续结算。 */
export function* entityCastSources(entity) {
  for (const status of entity.statuses || []) if (status.castId) yield status;
  if (entity.burnContext?.castId) yield entity.burnContext;
}

/** 保留所有活跃及休眠额度，已结束的施法只留最后插入的一条供查询。 */
function pruneHeroDamageLedger(w) {
  const dormant = w.ext?.dormantCastChunks;
  if (dormant && !Object.keys(dormant).length) delete w.ext.dormantCastChunks;
  const ledger = w.ext?.heroDamageByCast;
  if (!ledger) return;
  const live = new Set(w.active.map(a => a.id));
  for (const bolt of w.projectiles) live.add(bolt.castId);
  for (const field of w.fields) live.add(field.castId);
  for (const entity of [w.player, ...(w.companions || []), ...w.enemies, ...w.props]) {
    for (const source of entityCastSources(entity)) live.add(source.castId);
  }
  for (const ids of Object.values(w.ext.dormantCastChunks || {})) {
    for (const id of ids) live.add(id);
  }
  let latestFinished;
  for (const id of Object.keys(ledger)) {
    if (live.has(id)) continue;
    if (latestFinished !== undefined) delete ledger[latestFinished];
    latestFinished = id;
  }
  if (!Object.keys(ledger).length) delete w.ext.heroDamageByCast;
}

/** 推进战斗、移动领域与牵引，并清除过期诱饵和把控。 */
export function stepWorld(w,input={},dt=DT,{locomotion=true}={}){
  if(w.paused||w.defeated)return w;
  const start=w.time;
  w.time+=dt;statusStep(w);stepHeroBuffs(w,dt,{onRewind(){fx(w,'resonance',w.player.x,w.player.y,{z:w.player.z??0,radius:2.2,element:'space'});note(w,'时光回溯结束，已返回锚点。','combat');}});
  if(w.ext?.echoQueue?.length){
    const due=[],wait=[];
    for(const item of w.ext.echoQueue)(item.at<=w.time?due:wait).push(item);
    if(wait.length)w.ext.echoQueue=wait;else delete w.ext.echoQueue;
    for(const item of due){
      try{cast(w,item.slot,item.aim,{isEcho:true,skillOverride:item.skill});}catch{}
    }
  }
  let p=w.player;
  const aim=finite(input.aimX,input.aimY)?unit(input.aimX,input.aimY):{x:p.aimX,y:p.aimY};p.aimX=aim.x;p.aimY=aim.y;
  if(finite(input.targetX,input.targetY)){p.targetX=input.targetX;p.targetY=input.targetY;p.targetId=typeof input.targetId==='string'?input.targetId:null;}
  if(p.lift)advanceLift(p,w.time);
  stepDashState(p,w.time);
  if(locomotion)advanceMovement(w.space,p,input,dt,[],{time:start,walkSpeed:w.space?7.5:3.5,move:(dx,dy)=>move(w,p,dx,dy)});
  const levitating=p.buffs?getBuffPower(p,'levitate',w.time)>0:false;
  if(w.space){
    const vision=space.visionState(w.space,p,[...w.enemies,...w.props],w.seed,{time:w.time,clearedMists:w.ext?.clearedMists});
    if(vision.corrosiveMist&&!levitating){let rate=vision.mistSeverity>=2?24:16;if(p.enchant?.until>w.time)rate*=.5;p.mistCorrosion=clamp((p.mistCorrosion||0)+rate*dt,0,100);}
    else p.mistCorrosion=Math.max(0,(p.mistCorrosion||0)-36*dt);
  }
  if(input.attack)swordAttack(w,{...aim,targetX:input.targetX,targetY:input.targetY,targetZ:input.targetZ,targetId:input.targetId,surfaceId:input.surfaceId,attackHold:Boolean(input.attackHold)});
  stepGeoActive.add(w);
  try{
    for(const activeId of w.active.map(a=>a.id)){
      const a=w.active.find(a=>a.id===activeId);if(!a||a.finished||a.until<w.time)continue;
      try{invoke(w,a,{type:'tick',elapsed:w.time-a.start,dt});}
      catch(error){stopFailedCast(w,activeId,error);}
    }
    p=w.player;
    const repelPower=p.buffs?getBuffPower(p,'auraRepel',w.time):0;
    if(repelPower>0){
      for(const b of w.projectiles){
        if(b.team==='enemy'&&!b.reflected&&b.until>w.time&&Math.hypot(b.x-p.x,b.y-p.y)<=2.8&&(!w.space||Math.abs((b.z??0.6)-((p.z??0)+0.9))<=1.6)){
          b.vx*=-1.4;b.vy*=-1.4;if(b.vz)b.vz=-b.vz;b.team='hero';b.reflected=true;b.hitIds=[];b.turnRate=0;
          fx(w,'parry',b.x,b.y,{z:b.z??0.6,radius:.7,element:'wind'});
        }
      }
      for(const e of w.enemies){
        if(e.hp>0&&distance(e,p)<=3.2&&(!w.space||space.sameSurface(e,p))){
          const dir=unit(e.x-p.x,e.y-p.y),pushDist=Math.min(4,2.6*repelPower)*dt;
          pushTarget(w,e,dir.x*pushDist,dir.y*pushDist);
        }
      }
    }
    for(const e of w.enemies){fallStep(w,e,dt);enemyStep(w,e,dt);}
    projectilesStep(w,dt);
    // Deliver real hits even if the projectile outlives control ticks or killed its target.
    for(const activeId of w.active.map(a=>a.id)){
      const a=w.active.find(a=>a.id===activeId);if(!a||a.finished||!a.pendingHits?.length)continue;
      try{invoke(w,a,{type:'impact',elapsed:w.time-a.start,dt,hits:copy(a.pendingHits)});}
      catch(error){stopFailedCast(w,activeId,error);}
    }
  }finally{
    stepGeoActive.delete(w);
    observedGeoCache.delete(w);
  }
  w.active=w.active.filter(a=>!a.finished&&(a.until>w.time||w.projectiles.some(b=>b.owner===a.id)));p=w.player;
  for(const field of w.fields){
    const end=Math.min(w.time,field.until),elapsed=Math.max(0,end-(field.lastTick??field.start??w.time-dt));
    if(elapsed<=0)continue;field.lastTick=end;
    if(field.vx||field.vy)move(w,field,(field.vx||0)*elapsed,(field.vy||0)*elapsed,.3);
    if(field.pulseDamage && !(field.pulseAt>w.time)){
      field.pulseAt=w.time+.8;
      fx(w,'burst',field.x,field.y,{z:field.z,radius:field.radius,element:field.element});
      for(const target of targetsFor(w,'enemy'))if(target.hp>0 && space.sameSurface(field,target) && distance(field,target)<=field.radius && lineClear(w,field,target))
        damage(w,target,field.pulseDamage,{team:'enemy',element:field.element,chain:false,preventHardControl:true});
    }
    const targets=targetsFor(w,field.team||'hero');
    for(const e of targets)if(e.hp>0&&distance(e,field)<=field.radius&&lineClear(w,field,e)&&(!w.space||space.sameSurface(field,e)&&(field.exposure!=='sky'||space.skyVisible(w.space,e)))){
      if(e===w.player&&levitating&&field.team==='enemy')continue;
      if(field.nativeSlow)slowEnemyTarget(w,e);
      if(field.nativeRoot && !(e.invulnerable>w.time))e.rootUntil=Math.max(e.rootUntil||0,w.time+controlDuration(w,e,1.1));
      damage(w,e,field.dps*elapsed,{abilityId:field.abilityId,overcharged:field.overcharged,team:field.team,element:field.element,periodic:true,center:field,hitTargetIds:(field.hitTargetIds??=[]),...spellDamageSource(field)});
      const d=Math.hypot(field.x-e.x,field.y-e.y);
      if(field.pull>0&&!(e===w.player&&(field.team!=='enemy'||field.preventHardControl))&&e.hp>0&&space.sameSurface(field,e)&&d>.35){const dir=unit(field.x-e.x,field.y-e.y),travel=Math.min(field.pull*elapsed,d-.35);move(w,e,dir.x*travel,dir.y*travel,.3);e.windup=0;e.rush=0;}
    }}
  for(const e of [w.player,...(w.companions||[]),...w.props])burnStep(w,e,dt);
  emitSimStep(w,dt);
  clearDeadStatuses(w);
  p=w.player;
  w.props=w.props.filter(e=>{
    if(e.kind!=='decoy'||e.hp>0&&e.until>w.time)return true;
    (w.removedEntityIds??=[]).push(e.id);
    return false;
  });
  if(p.focusUntil<=w.time)p.focusStacks=0;
  if(p.parryBuffUntil<=w.time)p.parryBuffStacks=0;
  if(w.ext?.parryCastStacks){
    for(const castId of Object.keys(w.ext.parryCastStacks)){
      const pending=w.active.some(a=>a.id===castId)||w.projectiles.some(b=>b.castId===castId)||w.fields.some(f=>f.castId===castId)
        ||w.enemies.some(e=>e.statuses?.some(s=>s.castId===castId));
      if(!pending)delete w.ext.parryCastStacks[castId];
    }
    if(!Object.keys(w.ext.parryCastStacks).length)delete w.ext.parryCastStacks;
  }
  w.fields=w.fields.filter(f=>f.until>w.time);w.effects=w.effects.filter(f=>f.until>w.time);
  pruneHeroDamageLedger(w);
  const pickupMult=p.buffs?Math.min(3,Math.max(1,getBuffPower(p,'fortune',w.time)||1)):1;
  for(const drop of w.drops)if(p.hp>0&&!drop.collected&&distance(p,drop)<1){drop.collected=true;p.mana=Math.min(p.maxMana,p.mana+12*pickupMult);p.hp=Math.min(p.maxHp,p.hp+5*pickupMult);fx(w,'supply',p.x,p.y);}
  w.drops=w.drops.filter(d=>!d.collected);
  const corrosion=p.mistCorrosion||0,bonusRegen=p.bonuses?.manaRegenScale,zoneRegen=p.zone?.manaRegenScale,regenScale=(corrosion>=70?.35:corrosion>=30?.65:1)*(Number.isFinite(bonusRegen)?bonusRegen:1)*(Number.isFinite(zoneRegen)?zoneRegen:1);
  p.mana=Math.min(p.maxMana,p.mana+dt*(!w.challenge&&distance(p,w.camp)<3?18:2.2)*regenScale);
  if(p.hp>0&&!w.challenge&&distance(p,w.camp)<3)p.hp=Math.min(p.maxHp,p.hp+dt*20);
  for(const e of [p,...(w.companions||[]),...w.enemies,...w.props])if(w.time>e.shieldUntil)e.shield=0;
  if(p.hp<=0){w.defeated=true;w.paused=true;w.stats.deaths++;note(w,w.challenge?'本次演练结束。可以换搭配后再试。':'暂时失去战斗能力。回营休整后，可以保留已学能力继续探索。','failure');}
  if(w.challenge)stepChallenge(w);
  reveal(w);return w;
}
export function nearby(w){const p=w.player;
  if(w.challenge)return null;
  const item=w.items.find(e=>!e.collected&&distance(p,e)<1.8);
  if(item)return {type:'item',id:item.id,label:`F · 取得${item.name}`};
  if(distance(p,w.camp)<2.5)return {type:'camp',label:w.mission?.beacon&&!w.won?'F · 交回前哨信标':'F · 营地休整'};
  return null;
}
export function triggerDash(w,dir,options={}){
  if(w.paused||w.defeated||w.player.hp<=0)return false;
  const p=w.player,previous=p.perfectDodgeCooldownUntil;
  if(!startDash(p,dir,w.time,w,options.motionTime??w.time))return false;
  const phaseDmg=p.buffs?getBuffPower(p,'phase',w.time):0;
  if(phaseDmg>0){
    p.dashRechargeAt=Math.max(w.time,p.dashRechargeAt-0.9);
    const phaseEl=getHeroBuffEntry(p,'phase',w.time)?.element||'wind';
    fx(w,'burst',p.x,p.y,{z:p.z??0,surfaceId:p.surfaceId,radius:2,element:phaseEl});
    for(const e of w.enemies)if(e.hp>0&&distance(e,p)<=2.4&&(!w.space||space.sameSurface(e,p)))damage(w,e,phaseDmg,{team:'hero',element:phaseEl,center:p});
  }
  fx(w,'dash',p.x,p.y,{dx:p.dashX,dy:p.dashY});
  if(previous!==p.perfectDodgeCooldownUntil){
    perfectDodgeField(w);
    fx(w,'perfect-dodge',p.x,p.y,{element:'wind',until:w.time+.55});
    note(w,'微光极限闪避！回复 18 魔力并凝练 1 层把控。','combat');
  }
  return true;
}
/** 分发动作，保留三维目标和过载选项。 */
export function action(w,a){
  const p=w.player;
  if(a.type==='pause'){w.paused=true;return;}
  if(a.type==='resume'){if(w.challenge&&['won','lost','retreated'].includes(w.challenge.phase))throw new Error('请从演练面板重新准备');if(w.defeated)throw new Error('先回营休整');if(w.challenge?.phase==='ready'){w.challenge.phase='fighting';w.challenge.startedAt=w.time;}w.paused=false;w.started=true;return;}
  if(a.type==='retry'){if(w.challenge)throw new Error('请从演练面板重新准备');if(!w.defeated)throw new Error('尚未失去战斗能力，请自行返回营地');w.defeated=false;w.paused=true;p.x=w.camp.x;p.y=w.camp.y;p.hp=p.maxHp;p.mana=p.maxMana;p.shield=0;w.active=[];w.projectiles=[];w.fields=[];clearAbilityStatuses(w);clearRunSpellStacks(w);note(w,'已回营休整。探索成果与能力已保留。');return;}
  if(w.paused||w.defeated)throw new Error('先继续探索');
  if(a.type==='interact'){
    const near=nearby(w);if(!near)throw new Error('靠近残片、信标或营地后再交互');
    if(near.type==='camp'){
      p.hp=p.maxHp;p.mana=p.maxMana;
      if(w.mission?.beacon){w.mission.returned=true;w.won=true;w.paused=true;note(w,'前哨信标已经带回，归途重新点亮。','victory');}else note(w,'已休整，生命与魔力恢复。');
    }else{
      const item=w.items.find(i=>i.id===near.id);item.collected=true;w.mission[item.kind]=true;
      if(item.kind==='ember'){p.tier=1;p.mana=p.maxMana;w.paused=true;note(w,'火种回应了你。现在可以创造自己的第一项能力，按 R 开始。','growth');}
      else if(item.kind==='wind'){p.tier=2;p.mana=p.maxMana;w.paused=true;note(w,'风之残片已共鸣。按 E 可使用基础风术；创造开放推动、护盾、持续区域和第二个槽位。','growth');}
      else note(w,'取得前哨信标。带着你的能力与探索成果返回营地。','growth');
      fx(w,'discover',item.x,item.y,{until:w.time+1});
    }return;
  }
  if(a.type==='cast'){cast(w,a.slot,{x:a.aimX??p.aimX,y:a.aimY??p.aimY,targetX:a.targetX??p.targetX,targetY:a.targetY??p.targetY,targetId:a.targetId??p.targetId,targetZ:a.targetZ,surfaceId:a.surfaceId},{overcharged:a.overcharged});return;}
  if(a.type==='dash')return triggerDash(w,a);
  if(a.type==='melee'){swordAttack(w,{x:a.aimX??p.aimX,y:a.aimY??p.aimY,targetX:a.targetX,targetY:a.targetY,targetZ:a.targetZ,targetId:a.targetId,surfaceId:a.surfaceId});return;}
  if(a.type==='wind'){
    if(p.tier<2)throw new Error('先取得风之残片');if((p.cooldowns.wind||0)>w.time||p.mana<5)return;
    disperseWeaverOrbs(w,p);
    p.mana-=5;p.cooldowns.wind=w.time+3;fx(w,'wind',p.x,p.y,{radius:3});
    for(const e of [...w.enemies,...w.props])if(e.hp>0&&distance(p,e)<3&&lineClear(w,p,e)){const dir=unit(e.x-p.x,e.y-p.y);pushTarget(w,e,dir.x*2,dir.y*2,10);e.stunUntil=Math.max(e.stunUntil||0,w.time+controlDuration(w,e,.8));e.windup=0;e.rush=0;emitSimHit(w,{source:'wind',kind:'target',targetId:e.id,targetKind:e.kind,x:e.x,y:e.y,z:e.z??0,surfaceId:e.surfaceId,element:'wind',damage:0});}return;
  }
  throw new Error('未知操作');
}
const CHALLENGE_WAVES=[
  {name:'长廊来袭',hint:'长廊中的敌人会排成一列。让贯穿风刃先削弱整队，再用爆裂火球收尾。',enemies:[['rusher',10,9],['rusher',12.5,9],['rusher',15,9]]},
  {name:'两侧合围',hint:'突袭兽成群靠近，哨兵从侧面射击。借掩体靠近，让范围爆炸覆盖聚集目标。',enemies:[['rusher',11,8.5],['rusher',12,9.5],['rusher',13,8.8],['ranger',17,5]]},
  {name:'守卫压阵',hint:'守卫正面施压，两侧哨兵持续射击。用冲刺避开蓄力，再选择先清哨兵或集中攻击守卫。',enemies:[['rusher',13,9,true],['ranger',17,5],['ranger',17,13]]}
];
function spawnChallengeWave(w){
  const wave=CHALLENGE_WAVES[w.challenge.wave-1];
  w.enemies=wave.enemies.map(([kind,x,y,elite])=>({id:id(w,'e'),kind,name:elite?'裂岩守卫':kind==='rusher'?'突袭兽':'棘刺哨兵',x,y,homeX:x,homeY:y,hp:elite?75:kind==='rusher'?28:24,maxHp:elite?75:kind==='rusher'?28:24,elite:Boolean(elite),cooldown:w.time+.6,windup:0,rush:0,attackX:0,attackY:0,burnUntil:0,stunUntil:0}));
  note(w,`第 ${w.challenge.wave} 轮 / ${wave.name}：${wave.hint}`,'combat');
}
export function makeChallenge(source,attempt=1,history=[]){
  const w=makeWorld(92012);w.nextId=source.nextId;w.grid={width:24,height:18,walls:[]};
  for(let x=0;x<24;x++)w.grid.walls.push([x,0],[x,17]);
  for(let y=1;y<17;y++)w.grid.walls.push([0,y],[23,y]);
  for(const x of [8,9,10,12,13,14])w.grid.walls.push([x,6],[x,11]);
  w.grid.walls.push([18,8],[18,9]);
  w.camp={x:4,y:9};w.player={...copy(source.player),...mobilityDefaults,x:5,y:9,hp:source.player.maxHp,mana:source.player.maxMana,shield:0,shieldUntil:0,invulnerable:0,cooldowns:{},aimX:1,aimY:0};
  w.skills=copy(source.skills);w.mission=copy(source.mission);w.items=[];w.props=[];w.journal=[];w.explored=[];w.started=true;
  w.challenge={attempt,phase:'ready',wave:1,startedAt:0,nextWaveAt:null,history:copy(history)};
  spawnChallengeWave(w);reveal(w);return w;
}
export function finishChallenge(w,phase){
  const c=w.challenge;if(!c||!['fighting','ready'].includes(c.phase))return;
  c.phase=phase;w.paused=true;
  c.result={attempt:c.attempt,outcome:phase,wave:c.wave,seconds:Math.round((w.time-c.startedAt)*10)/10,kills:w.stats.kills,damageTaken:Math.round(w.stats.damageTaken),createdDamage:Math.round(w.stats.createdDamage),skills:['q','e'].map(slot=>{const s=w.skills.find(s=>s.slot===slot);return {slot,name:s?.name||(slot==='e'?'基础推风术':'未装备'),generationId:s?.generationId||null,damage:Math.round(w.stats.abilityDamage?.[s?.id]||0)};})};
  c.history=[...c.history,c.result].slice(-8);
  if(phase==='won')note(w,'三轮敌群已击退。可以换搭配再试，或回到原来的探索。','victory');
}
function stepChallenge(w){
  const c=w.challenge;if(c.phase!=='fighting')return;
  if(w.defeated){finishChallenge(w,'lost');return;}
  if(w.enemies.some(e=>e.hp>0))return;
  if(c.wave===CHALLENGE_WAVES.length){finishChallenge(w,'won');return;}
  if(!c.nextWaveAt){c.nextWaveAt=w.time+2.5;w.player.hp=Math.min(w.player.maxHp,w.player.hp+20);w.player.mana=Math.min(w.player.maxMana,w.player.mana+30);note(w,'本轮已清场：恢复20生命、30魔力。下一轮即将开始。');}
  else if(w.time>=c.nextWaveAt){c.wave++;c.nextWaveAt=null;w.projectiles=[];w.fields=[];w.active=[];spawnChallengeWave(w);}
}
export function previewAbility(value,tier=1){
  const w=makeWorld(7331);w.player.tier=tier;w.player.x=10;w.player.y=14;w.player.hp=45;w.grid.walls=[];w.props=[];
  w.enemies=[{id:'trialEnemy',kind:'rusher',name:'试演目标',x:13,y:14,homeX:13,homeY:14,hp:250,maxHp:250,cooldown:0,windup:0,rush:0,attackX:0,attackY:0,burnUntil:0,stunUntil:0}];
  w.paused=false;const skill=equip(w,value,'q');cast(w,'q',{x:1,y:0});const manaAfter=w.player.mana;
  for(let i=0;i<Math.ceil((skill.duration+2)/DT);i++)stepWorld(w,{},DT);
  const failures=w.journal.filter(n=>n.kind==='failure');if(failures.length)throw new Error(failures[0].text);
  return {isolated:true,damage:Math.round(w.stats.createdDamage*10)/10,hits:w.stats.createdHits,manaCost:80-manaAfter,triggered:w.stats.createdHits>0,remainingProjectiles:w.projectiles.length,description:w.stats.createdHits?'试演中已产生实际命中；最终效果还取决于战场位置和时机。':'试演未命中目标；程序可运行，实际用途需要你在合适情境中观察。'};
}
