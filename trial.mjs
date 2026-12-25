import { layeredRuntime } from './src/world.mjs';
import { supportNear,moveOnSurfaces,invalidateGeometry } from './src/space.mjs';
// Generic, isolated game simulation used by the in-game coding agent.
// This module contains scenarios and measurements, never player ability implementations.
import { sha256Hex } from './src/crypto-compat.mjs';
import {makeWorld,equip,cast,castAs,buildCasterContext,resolveCasterEntity,stepWorld,wall,DT,ELEMENTS} from './world.mjs';
import {evaluate,normalizeAbility} from './ability.mjs';
import {registerSimSystem,unregisterSimSystem,listSimSystems} from './src/sim-hooks.mjs';
import {applyAdaptationDamage} from './src/evolution.mjs';

/** 在固定锚点执行维护站防守试演，要求实际造成伤害。 */
export function trialMaintenanceProtocol(candidate,options={}){
  // 分词时保留字符串边界，避免注释与说明文字误报；动态动作仍由锚点权限检查。
  const tokens=(String(candidate?.source||'').match(/\/\/[^\r\n]*|\/\*[\s\S]*?\*\/|"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'|`(?:\\[\s\S]|[^`\\])*`|[A-Za-z_$][\w$]*|[^\s]/g)||[])
    .filter(token=>!token.startsWith('//')&&!token.startsWith('/*'));
  const literal=token=>/^(["'`])([\s\S]*)\1$/.exec(token||'')?.[2];
  const errors=[];
  for(let i=0;i<tokens.length;i++){
    const action=(tokens[i]==='type'||literal(tokens[i])==='type')&&tokens[i+1]===':'?literal(tokens[i+2])
      :tokens[i+1]==='('&&tokens[i-1]!=='.'&&tokens[i-1]!=='function'?tokens[i]:null;
    if(['shift','shield'].includes(action))errors.push(`维护站锚点禁止使用 ${action}`);
  }
  const adaptations=[...(options.adaptations||[])];
  const scenario={name:'维护站防守试演',scene:options.scene??'outpost',duration:options.duration??Math.min(24,Math.max(5,(candidate?.duration??0)+3)),
    hero:{x:16,y:16,z:0},target:{id:'incoming-a',x:16,y:12,z:0},aim:{x:0,y:-1},
    enemies:[{id:'incoming-a',x:16,y:12,z:0,attacking:true},{id:'incoming-b',x:17,y:12,z:0,attacking:true},{id:'incoming-c',x:16,y:10,z:0,attacking:true}]};
  // 仅在未挂载演化系统时临时提供同一套词缀结算，结束即清理。
  const systemId='maintenance-trial-adaptations';
  const temporary=adaptations.length>0&&!listSimSystems().some(s=>s.id==='evolution');
  let report=null;
  try{
    if(temporary)registerSimSystem({id:systemId,priority:30,onDamage:applyAdaptationDamage});
    if(!errors.length)report=trialAbility(candidate,Math.max(candidate?.tier??3,2),scenario,{casterKind:'anchor',adaptations,maintenance:true});
  }finally{if(temporary)unregisterSimSystem(systemId);}
  if(report?.errors?.length)errors.push(...report.errors);
  if(report&&(!(report.metrics.totalDamage>0)||!(report.metrics.uniqueTargetsHit>0)))errors.push('维护站协议未造成有效伤害');
  const passed=!!report?.passed&&!errors.length;
  return {passed,errors,metrics:report?.metrics??{},description:passed?'固定维护站已命中来袭敌军。':'维护站防守试演未通过。',scenario:{...(report?.scenario??scenario),adaptations}};
}

const clone=value=>structuredClone(value);
const rounded=n=>Math.round(n*10000)/10000;
function numeric(value,fallback,min,max,label){
  const n=value??fallback;
  if(!Number.isFinite(n)||n<min||n>max)throw new Error(`${label} must be between ${min} and ${max}`);
  return n;
}
function point(value,fallback,label){return {x:numeric(value?.x,fallback.x,-200,200,label+'.x'),y:numeric(value?.y,fallback.y,-200,200,label+'.y'),z:numeric(value?.z,0,-12,24,label+'.z'),surfaceId:value?.surfaceId};}
function movementPath(value){
  if(value===undefined)return null;
  if(!Array.isArray(value)||value.length<1||value.length>8)throw new Error('enemy.path requires 1..8 timed positions');
  let last=-1;
  return value.map((p,i)=>{const time=numeric(p?.time,undefined,0,24,`enemy.path[${i}].time`);if(time<=last)throw new Error('enemy.path times must strictly increase');last=time;return {time,...point(p,{x:undefined,y:undefined},`enemy.path[${i}]`)};});
}
function pathPosition(path,time){
  if(time<=path[0].time)return path[0];
  for(let i=1;i<path.length;i++)if(time<=path[i].time){const a=path[i-1],b=path[i],t=(time-a.time)/(b.time-a.time);return {x:a.x+(b.x-a.x)*t,y:a.y+(b.y-a.y)*t};}
  return path.at(-1);
}
function placePathTargets(world,specs,time){
  for(const spec of specs){
    if(!spec.path)continue;const e=world.enemies.find(e=>e.id===spec.id&&e.hp>0);if(!e)continue;
    const p=pathPosition(spec.path,time),dx=p.x-e.x,dy=p.y-e.y,n=Math.max(1,Math.ceil(Math.hypot(dx,dy)/.15));
    // Script the fixture's movement without tunnelling through the same world walls.
    if(world.space)moveOnSurfaces(world.space,e,dx,dy);else for(let i=0;i<n;i++){if(wall(world,e.x+dx/n,e.y+dy/n,.3))break;e.x+=dx/n;e.y+=dy/n;}
  }
}
function makeScenario(candidate,scenario){
  if(!scenario||typeof scenario!=='object'||Array.isArray(scenario))throw new Error('scenario must be an object');
  const duration=numeric(scenario.duration,Math.min(24,Math.max(5,(candidate.duration||0)+3)),.1,24,'duration');
  const hero=point(scenario.hero,{x:10,y:12},'hero');hero.hp=numeric(scenario.hero?.hp,100,1,100,'hero.hp');
  const target={...point(scenario.target,{x:15,y:12},'target'),id:typeof scenario.target?.id==='string'?scenario.target.id:null};
  const aim={x:numeric(scenario.aim?.x,1,-1,1,'aim.x'),y:numeric(scenario.aim?.y,0,-1,1,'aim.y')};
  const motion={x:numeric(scenario.motion?.x,0,-1,1,'motion.x'),y:numeric(scenario.motion?.y,0,-1,1,'motion.y')};
  const motionUntil=numeric(scenario.motionUntil,duration,0,duration,'motionUntil');
  const spawnAt=numeric(scenario.spawnAt,0,0,24,'spawnAt');
  const inputs=scenario.enemies??[{id:'near',x:14,y:12},{id:'far',x:17,y:12},{id:'side',x:15,y:14}];
  if(!Array.isArray(inputs)||inputs.length>16)throw new Error('enemies must contain at most 16 targets');
  const ids=new Set();
  const enemies=inputs.map((value,i)=>{
    const id=typeof value.id==='string'?value.id:`target-${i}`;
    if(id==='hero'||ids.has(id)||id.length>48)throw new Error('target ids must be unique, non-hero strings under 49 characters');ids.add(id);
    const path=movementPath(value.path);
    return {id,...point(value,{x:14+i,y:12},'enemy'),hp:numeric(value.hp,200,1,10000,'enemy.hp'),kind:value.kind==='ranger'?'ranger':'rusher',moving:!path&&value.moving===true,attacking:!path&&value.attacking===true,spawnAt:numeric(value.spawnAt,spawnAt,0,24,'enemy.spawnAt'),path};
  });
  const walls=scenario.walls??[],maxWallY=scenario.scene==='outpost'?26:22;
  if(!Array.isArray(walls)||walls.length>120)throw new Error('walls must contain at most 120 cells');
  for(const p of walls)if(!Array.isArray(p)||p.length!==2||!p.every(Number.isInteger)||p[0]<0||p[0]>=30||p[1]<0||p[1]>=maxWallY)throw new Error(`walls require integer cells inside the 30 by ${maxWallY} ${maxWallY===26?'outpost':'arena'}`);
  const restoreAt=scenario.restoreAt===undefined?null:numeric(scenario.restoreAt,0,0,duration,'restoreAt');
  let extraCasts;
  if(scenario.extraCasts!==undefined){
    if(!Array.isArray(scenario.extraCasts)||scenario.extraCasts.length>4)throw new Error('extraCasts must contain at most 4 casts');
    let lastCast=0;
    extraCasts=scenario.extraCasts.map((item,i)=>{
      if(!item||typeof item!=='object'||Array.isArray(item))throw new Error(`extraCasts[${i}] must be an object`);
      const time=numeric(item.time,undefined,.1,24,`extraCasts[${i}].time`);
      if(time<=lastCast)throw new Error('extraCasts times must strictly increase');
      lastCast=time;
      const itemTarget=item.target===undefined||item.target===null?null:(item.target.x!==undefined||item.target.y!==undefined?{...point(item.target,target,`extraCasts[${i}].target`),id:typeof item.target.id==='string'?item.target.id:null}:{id:typeof item.target.id==='string'?item.target.id:null,surfaceId:item.target.surfaceId});
      const itemAim=item.aim?{x:numeric(item.aim.x,aim.x,-1,1,`extraCasts[${i}].aim.x`),y:numeric(item.aim.y,aim.y,-1,1,`extraCasts[${i}].aim.y`)}:null;
      return {time,target:itemTarget,aim:itemAim};
    });
  }
  return {scene:scenario.scene||'flat',name:String(scenario.name||'custom').slice(0,100),duration,hero,target,aim,motion,motionUntil,enemies,walls:clone(walls),restoreAt,...(extraCasts?.length?{extraCasts}:{})};
}
function enemyState(spec){return {id:spec.id,kind:spec.kind,name:'试演目标',x:spec.x,y:spec.y,z:spec.z??0,surfaceId:spec.surfaceId,homeX:spec.x,homeY:spec.y,homeZ:spec.z??0,hp:spec.hp,maxHp:spec.hp,elite:false,cooldown:spec.attacking?0:999,windup:0,rush:0,attackX:0,attackY:0,burnUntil:0,stunUntil:spec.moving||spec.attacking?0:999};}
function statusFrame(entity,time){return (entity.statuses||[]).filter(s=>s.until>time).map(s=>({id:s.id,key:s.key,label:s.label,element:s.element,dps:s.dps,remaining:rounded(s.until-time),abilityId:s.abilityId}));}
/** 按施法阵营采样弹体；默认玩家帧结构保持不变。 */
function frame(w,team='hero'){
  return {time:rounded(w.time),hero:{x:rounded(w.player.x),y:rounded(w.player.y),z:w.player.z??0,surfaceId:w.player.surfaceId,hp:rounded(w.player.hp),shield:rounded(w.player.shield)},
    enemies:w.enemies.map(e=>({id:e.id,x:rounded(e.x),y:rounded(e.y),z:e.z??0,surfaceId:e.surfaceId,hp:rounded(e.hp),statuses:statusFrame(e,w.time)})),
    projectiles:w.projectiles.filter(b=>b.team===team).map(b=>({id:b.id,tag:b.tag,x:rounded(b.x),y:rounded(b.y),z:rounded(b.z??.6),vx:rounded(b.vx),vy:rounded(b.vy),vz:rounded(b.vz??0)})),
    fields:w.fields.map(f=>({x:rounded(f.x),y:rounded(f.y),z:f.z??0,surfaceId:f.surfaceId,exposure:f.exposure,radius:f.radius,until:rounded(f.until)})),
    markers:w.effects.filter(m=>m.kind==='marker').map(m=>({x:rounded(m.x),y:rounded(m.y),radius:m.radius,until:rounded(m.until)}))};
}
function metricValue(metrics,path){
  if(typeof path!=='string'||path.length>120)throw new Error('check.metric requires a metric path');
  let value=metrics;for(const key of path.split('.')){if(['__proto__','prototype','constructor'].includes(key)||!value||!Object.hasOwn(value,key))throw new Error('unknown metric '+path);value=value[key];}
  if(typeof value!=='number'&&typeof value!=='boolean')throw new Error('metric is not numeric or boolean: '+path);return value;
}
function runChecks(report,scenario){
  const checks=[];
  if(scenario.checks!==undefined){
    if(!Array.isArray(scenario.checks)||scenario.checks.length>24)throw new Error('checks must contain at most 24 assertions');
    for(const check of scenario.checks){
      const actual=metricValue(report.metrics,check.metric),expected=check.value;
      if(typeof expected!=='number'&&typeof expected!=='boolean')throw new Error('check.value must be numeric or boolean');
      const comparisons={eq:(a,b)=>a===b,gte:(a,b)=>a>=b,lte:(a,b)=>a<=b};
      if(typeof check.op!=='string'||!Object.hasOwn(comparisons,check.op))throw new Error('check.op must be eq, gte or lte');
      checks.push({name:String(check.name||check.metric).slice(0,120),passed:comparisons[check.op](actual,expected)===true,detail:`${check.metric}: ${actual} ${check.op} ${expected}`});
    }
  }
  if(scenario.assertions!==undefined){
    if(typeof scenario.assertions!=='string'||scenario.assertions.length>10000)throw new Error('assertions must define function check(report) or a body returning assertion rows, at most 10000 characters');
    // A returned body result takes precedence; a full declaration falls through to check(report).
    const source=`function step(view,event,memory){var rows=(function(report){const view=report;\n${scenario.assertions}\nif(typeof check!=='function')throw Error('Define function check(report), or return assertion rows');return check(report);})(view);if(!Array.isArray(rows)||rows.length<1||rows.length>24)throw Error('check must return 1..24 assertion rows');return {ops:[],memory:{checks:rows}}}`;
    const rows=evaluate(source,report,{type:'check'},{}).memory.checks;
    for(const row of rows){if(typeof row?.name!=='string'||typeof row.passed!=='boolean')throw new Error('assertion row requires name and boolean passed');checks.push({name:row.name.slice(0,120),passed:row.passed,detail:String(row.detail||'').slice(0,300)});}
  }
  return checks;
}

/** 从当前立体空间结构数据动态生成合法可行走坐标及楼梯洞口提示，不依赖写死坐标。 */
function describeWalkableGuidance(space){
  if(!space?.structures?.length)return '';
  const walkables=[],holes=[];
  for(const st of space.structures){
    for(const s of st.surfaces||[]){
      if(!s.walkable)continue;
      const zText=s.zEnd===undefined?`z=${s.z}`:`z=${s.z}->${s.zEnd}`;
      walkables.push(`${s.id}(x:${s.rect[0]}..${s.rect[2]},y:${s.rect[1]}..${s.rect[3]},${zText})`);
      for(const h of s.holes||[])holes.push(`[x:${h[0]}..${h[2]},y:${h[1]}..${h[3]},z=${s.z}]`);
    }
    for(const h of st.terrainHoles||[])holes.push(`[x:${h[0]}..${h[2]},y:${h[1]}..${h[3]},z=0]`);
  }
  return ` Walkable: ${walkables.slice(0,8).join('; ')}.${holes.length?` Avoid holes: ${holes.slice(0,6).join(', ')}.`:''}`;
}
/** 将试演方格墙体注入立体空间英雄所在楼层，并校验不得与单位、楼梯或洞口重叠。 */
function injectOutpostTrialWalls(w,spec){
  if(!w.space||!spec.walls.length)return;
  const floorZ=w.player.z??0,z1=floorZ-.2,z2=floorZ+3.8;
  const overlap=(a,b)=>a[0]<b[2]&&a[2]>b[0]&&a[1]<b[3]&&a[3]>b[1];
  const units=[w.player,...spec.enemies].filter(u=>Math.abs((u.z??0)-floorZ)<3.6).map(u=>[u.x-.3,u.y-.3,u.x+.3,u.y+.3]);
  const blockedZones=[];
  for(const st of w.space.structures){
    for(const s of st.surfaces||[]){
      if(s.zEnd!==undefined&&Math.max(s.z,s.zEnd)>z1&&Math.min(s.z,s.zEnd)<z2)blockedZones.push(s.rect);
      if(Math.abs((s.z??0)-floorZ)<1.2)for(const h of s.holes||[])blockedZones.push(h);
    }
    if(Math.abs(floorZ)<1.2)for(const h of st.terrainHoles||[])blockedZones.push(h);
  }
  const builtWalls=spec.walls.map(([gx,gy],i)=>{
    const rect=[gx,gy,gx+1,gy+1];
    if(units.some(u=>overlap(rect,u))||blockedZones.some(z=>overlap(rect,z))){
      throw new Error(`Trial wall cell [${gx},${gy}] at z=${floorZ} overlaps a unit, stair, or floor hole`);
    }
    return {id:`trial-wall-${i}`,rect,z1,z2,kind:'wall'};
  });
  w.space={...w.space,structures:[...w.space.structures,{id:'trial-walls',bounds:[0,0,30,26],surfaces:[],links:[],terrainHoles:[],mistZones:[],anchors:[],walls:builtWalls}]};
  invalidateGeometry(w.space);
}
/** 执行原始候选程序，按施法者种类装配隔离世界并返回实测结果。 */
export function trialAbility(candidate,tier=2,scenario={},options={}){
  const casterKind=options.casterKind??scenario.casterKind??'hero';
  const trackControls=Boolean(options.trackControls);
  const trackPeakShield=Boolean(options.trackPeakShield);
  const trackBuffs=Boolean(options.trackBuffs);
  let peakHeroShield=0;
  const buffSet=trackBuffs?new Set():null;
  const controlSets=trackControls?{frozen:new Set(),chilled:new Set(),rooted:new Set(),vulnerable:new Set()}:null;
  const report={passed:false,sourceHash:sha256Hex(String(candidate?.source||'')),scenario:null,errors:[],checks:[],metrics:{},trace:[],events:[]};
  // Measure actual HP changes every simulation step, independently of agent-written checks.
  const healthChanges=new Map();
  try{
    const spec=makeScenario(candidate,scenario);report.scenario=spec;
    const w=spec.scene==='outpost'?layeredRuntime():makeWorld(7331);w.grid.walls=clone(spec.walls);w.props=[];w.items=[];w.enemies=[];w.journal=[];
    Object.assign(w.player,{...spec.hero,tier});if(w.space){const s=supportNear(w.space,w.player.x,w.player.y,w.player.z,w.player.surfaceId);if(!s||Math.abs(s.height-w.player.z)>.1)throw new Error('Hero requires a walkable surface at this height.'+describeWalkableGuidance(w.space));w.player.surfaceId=s.id;for(const e of spec.enemies){const f=supportNear(w.space,e.x,e.y,e.z,e.surfaceId);if(!f||Math.abs(f.height-e.z)>.1)throw new Error('Enemy requires a walkable surface at this height.'+describeWalkableGuidance(w.space));e.surfaceId=f.id;}injectOutpostTrialWalls(w,spec);}w.paused=false;w.camp={x:2,y:2};
    let ctx=buildCasterContext('hero',w.player,{tier});
    if(casterKind!=='hero'){
      if(!['companion','anchor','nemesis'].includes(casterKind))throw new Error('试演施法者类型无效');
      const position=casterKind==='nemesis'?spec.target:w.player,hp=casterKind==='nemesis'?180:90;
      const entity={id:`trial-${casterKind}`,kind:casterKind==='anchor'?'beacon':casterKind==='nemesis'?'defector':'companion',team:casterKind==='nemesis'?'enemy':'hero',x:position.x,y:position.y,z:position.z??0,surfaceId:position.surfaceId??null,...(casterKind==='anchor'?{}:{hp,maxHp:hp}),tier,shield:0,shieldUntil:0,cooldown:999,stunUntil:999};
      if(w.space){const support=supportNear(w.space,entity.x,entity.y,entity.z,entity.surfaceId);if(!support||Math.abs(support.height-entity.z)>.1)throw new Error('试演施法者需要位于可行走表面');entity.surfaceId=support.id;entity.layer=support.layer;}
      if(casterKind==='companion')w.companions.push(entity);
      else if(casterKind==='anchor'){entity.active=true;w.props.push(entity);}
      else w.enemies.push(entity);
      ctx=buildCasterContext(casterKind,entity,{tier,...(options.maintenance?{allowedOps:['projectile','steer','despawn','marker','burst','beam','field','status','push','decoy','end']}:{})});
    }
    const spawned=new Set(),seenBolts=new Set(),seenEvents=new Set(),seenFx=new Set();
    const initialHealth=Object.fromEntries(spec.enemies.map(e=>[e.id,e.hp]));
    const previousHealth=new Map(spec.enemies.map(e=>[e.id,e.hp]));
    for(const e of spec.enemies)healthChanges.set(e.id,{id:e.id,ticks:0,firstAt:null,lastAt:null,first:[],recent:[]});
    const trialEnemyState=spec=>({...enemyState(spec),...(options.adaptations?.length?{adaptations:[...options.adaptations]}:{})});
    function addTargets(world){for(const e of spec.enemies)if(!spawned.has(e.id)&&world.time+1e-7>=e.spawnAt){world.enemies.push(trialEnemyState(e));spawned.add(e.id);}}
    function sample(world,includeFrame=false){
      if(controlSets){
        const nowTime=world.time;
        for(const enemy of world.enemies){
          if(enemy.freezeUntil>nowTime)controlSets.frozen.add(enemy.id);
          if(enemy.chillUntil>nowTime)controlSets.chilled.add(enemy.id);
          if(enemy.rootUntil>nowTime)controlSets.rooted.add(enemy.id);
          if(enemy.shadowUntil>nowTime)controlSets.vulnerable.add(enemy.id);
        }
      }
      for(const enemy of world.enemies){
        const before=previousHealth.get(enemy.id),change=healthChanges.get(enemy.id);
        if(change&&Number.isFinite(before)&&before-enemy.hp>1e-7){
          const drop={time:rounded(world.time),hpBefore:rounded(before),hpAfter:rounded(enemy.hp),damage:rounded(before-enemy.hp)};
          change.ticks++;change.firstAt??=world.time;change.lastAt=world.time;
          if(change.first.length<3)change.first.push(drop);else{change.recent.push(drop);if(change.recent.length>3)change.recent.shift();}
        }
        previousHealth.set(enemy.id,enemy.hp);
      }
      const bolts=world.projectiles.filter(b=>b.team===ctx.team);
      for(const b of bolts){seenBolts.add(b.id);report.metrics.maxHeight=Math.max(report.metrics.maxHeight,b.z??.6);}
      report.metrics.maxLiveProjectiles=Math.max(report.metrics.maxLiveProjectiles,bolts.length);
      if(trackPeakShield)peakHeroShield=Math.max(peakHeroShield,world.player.shield||0);
      for(const ev of world.events||[]){if(seenEvents.has(ev.id))continue;seenEvents.add(ev.id);if(ev.type==='projectile-spawn')seenBolts.add(ev.projectileId||ev.id);if(ev.type==='hero-buff'&&buffSet)buffSet.add(ev.kind);if(ev.abilityId)report.events.push(clone(ev));if(ev.z!==undefined)report.metrics.maxHeight=Math.max(report.metrics.maxHeight,ev.z);}
      for(const fx of world.effects){if(seenFx.has(fx.id))continue;seenFx.add(fx.id);if(fx.kind==='burst')report.events.push({id:fx.id,time:rounded(world.time),type:'burst',x:fx.x,y:fx.y,radius:fx.radius,element:fx.element});}
      if(includeFrame)report.trace.push(frame(world,ctx.team));
    }
    addTargets(w);placePathTargets(w,spec.enemies,w.time);
    if(casterKind==='hero')equip(w,clone(candidate),'q');
    // 仅在显式配置多轮 extraCasts 时补充试演初始魔力，确保单次试演与 21 条 Trace 基线完全不变。
    if(spec.extraCasts?.length){
      const neededMana=(candidate.manaCost||60)*(spec.extraCasts.length+2);
      w.player.maxMana=Math.max(w.player.maxMana||0,neededMana);
      w.player.mana=Math.max(w.player.mana||0,neededMana);
    }
    const manaBefore=w.player.mana;
    const aim={...spec.aim,targetX:spec.target.x,targetY:spec.target.y,targetZ:spec.target.z,surfaceId:spec.target.surfaceId,targetId:spec.target.id};
    const normalizedCasterSkill=casterKind==='hero'?null:{...normalizeAbility(clone(candidate),tier),id:candidate.id||'trial-skill'};
    if(casterKind==='hero')cast(w,'q',aim);
    else{
      if(casterKind==='nemesis')Object.assign(aim,{x:w.player.x-spec.target.x,y:w.player.y-spec.target.y,targetX:w.player.x,targetY:w.player.y,targetZ:w.player.z,surfaceId:w.player.surfaceId,targetId:'hero'});
      castAs(w,ctx,normalizedCasterSkill,aim,{rethrow:true});
    }
    report.metrics={manaSpent:manaBefore-w.player.mana,maxLiveProjectiles:0,maxHeight:0};
    if(trackPeakShield)peakHeroShield=Math.max(peakHeroShield,w.player.shield||0);
    sample(w,true);
    function triggerExtraCast(world,ec,trackMana){
      let tgt=spec.target;
      if(ec.target){
        if(ec.target.x!==undefined&&ec.target.y!==undefined)tgt=ec.target;
        else if(ec.target.id){
          const live=world.enemies.find(e=>e.id===ec.target.id&&e.hp>0);
          tgt=live?{x:live.x,y:live.y,z:live.z??0,surfaceId:live.surfaceId,id:live.id}:spec.target;
        }
      }
      if(casterKind==='nemesis'&&!ec.target)tgt={x:world.player.x,y:world.player.y,z:world.player.z??0,surfaceId:world.player.surfaceId,id:'hero'};
      const casterPos=casterKind==='hero'?world.player:resolveCasterEntity(world,ctx);
      const dx=ec.aim?ec.aim.x:tgt.x-(casterPos?.x??world.player.x);
      const dy=ec.aim?ec.aim.y:tgt.y-(casterPos?.y??world.player.y);
      const extraAim={x:dx,y:dy,targetX:tgt.x,targetY:tgt.y,targetZ:tgt.z,surfaceId:tgt.surfaceId,targetId:tgt.id};
      const before=world.player.mana;
      if(casterKind==='hero')cast(world,'q',extraAim);
      else castAs(world,ctx,normalizedCasterSkill,extraAim,{rethrow:true});
      if(trackMana)report.metrics.manaSpent=rounded(report.metrics.manaSpent+Math.max(0,before-world.player.mana));
    }
    let restored=null,restoredSpawned=null,nextExtra=0,restoredNextExtra=0;
    const extraList=spec.extraCasts||[];
    const steps=Math.ceil(spec.duration/DT);
    for(let i=0;i<steps;i++){
      if(spec.restoreAt!==null&&restored===null&&w.time+1e-7>=spec.restoreAt){restored=JSON.parse(JSON.stringify(w));restoredSpawned=new Set(spawned);restoredNextExtra=nextExtra;}
      const nextTime=w.time+DT;
      for(const e of spec.enemies)if(!spawned.has(e.id)&&nextTime+1e-7>=e.spawnAt){w.enemies.push(trialEnemyState(e));spawned.add(e.id);}
      placePathTargets(w,spec.enemies,nextTime);
      const moving=w.time<spec.motionUntil;const input={x:moving?spec.motion.x:0,y:moving?spec.motion.y:0,aimX:spec.aim.x,aimY:spec.aim.y};
      stepWorld(w,input,DT);
      while(nextExtra<extraList.length&&w.time+1e-7>=extraList[nextExtra].time)triggerExtraCast(w,extraList[nextExtra++],true);
      if(restored){
        for(const e of spec.enemies)if(!restoredSpawned.has(e.id)&&nextTime+1e-7>=e.spawnAt){restored.enemies.push(trialEnemyState(e));restoredSpawned.add(e.id);}
        placePathTargets(restored,spec.enemies,nextTime);
        stepWorld(restored,input,DT);
        while(restoredNextExtra<extraList.length&&restored.time+1e-7>=extraList[restoredNextExtra].time)triggerExtraCast(restored,extraList[restoredNextExtra++],false);
      }
      sample(w,(i+1)%5===0||i===steps-1);
      if(w.defeated)break;
    }
    const damageByTarget=Object.fromEntries(spec.enemies.map(e=>[e.id,rounded(initialHealth[e.id]-(w.enemies.find(actual=>actual.id===e.id)?.hp??initialHealth[e.id]))]));
    const failures=w.journal.filter(n=>n.kind==='failure'&&n.text.startsWith('能力已停止'));
    report.errors.push(...failures.map(f=>f.text));
    if(casterKind!=='hero')report.errors.push(...(w.ext.casterLog||[]).map(f=>f.error));
    const restoreMatches=restored===null?null:JSON.stringify(w)===JSON.stringify(restored);
    if(restoreMatches===false)report.errors.push('Saved active program does not reproduce the same continuation after JSON restore');
    const damageTicksByTarget=Object.fromEntries([...healthChanges.values()].map(c=>[c.id,c.ticks]));
    // Duration is the span from first to last damaging step; a single impact has duration zero.
    const damageDurationByTarget=Object.fromEntries([...healthChanges.values()].map(c=>[c.id,c.firstAt===null?0:rounded(c.lastAt-c.firstAt)]));
    const statusCount=type=>Object.fromEntries(spec.enemies.map(e=>[e.id,report.events.filter(ev=>ev.type===type&&ev.targetId===e.id).length]));
    const statusDamageByTarget=Object.fromEntries(spec.enemies.map(e=>[e.id,rounded(w.stats.statusDamageByTarget?.[e.id]||0)]));
    Object.assign(report.metrics,{totalDamage:rounded(w.stats.createdDamage),damageByTarget,damageTicksByTarget,damageDurationByTarget,statusDamageByTarget,statusesAppliedByTarget:statusCount('status-applied'),statusesRefreshedByTarget:statusCount('status-refreshed'),statusExpirationsByTarget:statusCount('status-expired'),hits:w.stats.createdHits,uniqueTargetsHit:Object.values(damageByTarget).filter(d=>d>0).length,totalSpawned:seenBolts.size,remainingProjectiles:w.projectiles.filter(b=>b.team===ctx.team).length,remainingActive:w.active.length,remainingFields:w.fields.length,burstCount:report.events.filter(e=>e.type==='burst').length,groundImpacts:report.events.filter(e=>e.type==='impact'&&e.kind==='ground').length,heroDistanceMoved:rounded(Math.hypot(w.player.x-spec.hero.x,w.player.y-spec.hero.y)),heroHp:rounded(w.player.hp),heroShield:rounded(w.player.shield),defeated:w.defeated,elapsed:rounded(w.time),restoreMatches,...(controlSets?{controlTargets:{frozen:controlSets.frozen.size,chilled:controlSets.chilled.size,rooted:controlSets.rooted.size,vulnerable:controlSets.vulnerable.size}}:{}),...(trackPeakShield?{maxHeroShield:rounded(peakHeroShield)}:{}),...(buffSet?{heroBuffsApplied:buffSet.size,heroHealed:rounded(w.stats.heroHealed||0)}:{})});
    if(casterKind!=='hero'){
      report.metrics.heroDamageTaken=rounded(w.stats.damageTaken);
      report.metrics.totalDamage=rounded(Object.values(damageByTarget).reduce((sum,value)=>sum+value,0)+w.stats.damageTaken);
      report.metrics.hits=Object.values(damageTicksByTarget).reduce((sum,value)=>sum+value,0);
    }
    report.checks=runChecks(report,scenario);
    report.errors.push(...report.checks.filter(c=>c.passed!==true).map(c=>`Assertion failed: ${c.name}${c.detail?' — '+c.detail:''}`));
    report.passed=report.errors.length===0;
    report.description=report.passed?`已试演${report.metrics.elapsed}秒：实际消耗${report.metrics.manaSpent}魔力，${report.metrics.uniqueTargetsHit}个目标受到伤害，总伤害${report.metrics.totalDamage}。${report.checks.length?`${report.checks.length}项效果检查通过。`:''}`:`试演发现问题：${report.errors[0]}`;
  }catch(error){report.errors.push(error.message);}
  if(!report.passed&&healthChanges.size)report.diagnostics={
    healthChangeMeaning:'A damage tick is one simulation step with hpAfter < hpBefore (including cast-time damage). Duration spans first to last damaging step; it does not imply damage at every intervening step. Sparse trace frames are not used to count these metrics.',
    healthChanges:[...healthChanges.values()].filter(c=>c.ticks>0).slice(0,8).map(c=>({targetId:c.id,damageTicks:c.ticks,damageDuration:rounded(c.lastAt-c.firstAt),firstDamageAt:rounded(c.firstAt),lastDamageAt:rounded(c.lastAt),timeline:[...c.first,...c.recent],omittedDamagingSteps:Math.max(0,c.ticks-c.first.length-c.recent.length)}))
  };
  report.description??=`试演发现问题：${report.errors[0]||'未完成'}`;
  return report;
}

/** Execution and persistence checks are independent of the agent's intent-specific assertions. */
export function runAbilitySuite(candidate,tier=2){
  const duration=Math.min(24,Math.max(5,(candidate.duration||0)+3));
  const scenarios=[
    {name:'empty-and-moving-hero',duration,enemies:[],motion:{x:0,y:.2},motionUntil:2,restoreAt:.5},
    {name:'stationary-group',duration,restoreAt:.5},
    {name:'moving-targets',duration,enemies:[{id:'approach-a',x:15,y:12,moving:true},{id:'approach-b',x:17,y:13,moving:true}],restoreAt:.5},
    {name:'wall-obstruction',duration,enemies:[{id:'behind-wall',x:15,y:12}],walls:[[12,11],[12,12],[12,13]],restoreAt:.5}
  ];
  if(candidate.spaceVersion>=2)scenarios.splice(0,scenarios.length,
    {name:'outpost-hall',scene:'outpost',hero:{x:16,y:16,z:0},target:{x:16,y:10,z:0},enemies:[{id:'same',x:16,y:10,z:0},{id:'up',x:16,y:10,z:4},{id:'down',x:16,y:10,z:-4}],duration,restoreAt:.5},
    {name:'outpost-terrace',scene:'outpost',hero:{x:17,y:23,z:4},target:{x:23,y:23,z:4},enemies:[{id:'open',x:23,y:23,z:4}],duration,restoreAt:.5},
    {name:'outpost-basement',scene:'outpost',hero:{x:16,y:16,z:-4},target:{x:16,y:10,z:-4},enemies:[{id:'below',x:16,y:10,z:-4}],duration,restoreAt:.5});
  const results=scenarios.map(scenario=>trialAbility(candidate,tier,scenario));
  const passed=results.every(r=>r.passed);
  return {passed,sourceHash:results[0]?.sourceHash,errors:results.flatMap(r=>r.errors.map(e=>`${r.scenario?.name||'scenario'}: ${e}`)),scenarios:results,description:passed?'空场、静止目标、移动目标与障碍场景运行通过，施放中的程序可保存并恢复。':'通用试演发现问题，需修复后再采用。'};
}

/** 工坊批量试演与逐帧靶场使用相同的起点和靶卫。 */
function workshopRangeScenario(candidate, options) {
  return {
    scene: options.scene ?? 'outpost',
    hero: { x: 16, y: 16, z: 0, ...options.hero },
    target: { x: 16, y: 12, z: 0, ...(options.target ?? { id: 'range-a' }) },
    aim: { x: 0, y: -1, ...options.aim },
    enemies: options.enemies ?? [
      { id: 'range-a', x: 16, y: 12, z: 0, hp: 300 },
      { id: 'range-b', x: 17.5, y: 11.5, z: 0, hp: 300 },
      { id: 'range-c', x: 14.5, y: 11.5, z: 0, hp: 300 },
    ],
    duration: options.duration ?? Math.min(18, Math.max(3, (candidate?.duration || 2) + 2)),
    extraCasts: options.extraCasts,
  };
}

export function runWorkshopRangeTrial(candidate, options = {}) {
  let report;
  try {
    const tier = Math.max(1, Number(options.tier ?? candidate?.tier ?? 2));
    const normalized = {
      ...normalizeAbility(clone(candidate), tier),
      ...(ELEMENTS.includes(candidate?.element) ? { element: candidate.element } : {}),
    };
    report = trialAbility(normalized, tier, workshopRangeScenario(candidate, options), { trackControls: true, trackPeakShield: true, trackBuffs: true });
  } catch (error) {
    report = { passed: false, errors: [error.message], description: `试演发现问题：${error.message}`,
      metrics: {}, trace: [], events: [] };
  }
  const { passed, errors, description, metrics, trace, events } = report;
  const { manaSpent = 0, totalDamage = 0, uniqueTargetsHit = 0, hits = 0, heroShield = 0,
    heroDistanceMoved = 0, elapsed = 0, damageByTarget = {}, heroBuffsApplied = 0, heroHealed = 0,
    controlTargets = { frozen: 0, chilled: 0, rooted: 0, vulnerable: 0 } } = metrics;
  return { ok: passed, passed, errors, description,
    summary: { manaSpent, totalDamage, uniqueTargetsHit, hits, heroShield, heroDistanceMoved, elapsed,
      damageByTarget, controlTargets, heroBuffsApplied, heroHealed }, metrics, trace, events };
}

export function createRangeSandbox(candidate, options = {}) {
  const tier = Math.max(1, Number(options.tier ?? candidate?.tier ?? 2));
  const normalized = {
    ...normalizeAbility(clone(candidate), tier),
    ...(ELEMENTS.includes(candidate?.element) ? { element: candidate.element } : {}),
  };
  const spec = makeScenario(normalized, workshopRangeScenario(candidate, options));
  let world = spec.scene === 'outpost' ? layeredRuntime([]) : makeWorld(7331);
  Object.assign(world, { paused: false, started: true, props: [], items: [], journal: [], camp: { x: 2, y: 2 } });
  world.grid.walls = spec.walls;
  Object.assign(world.player, spec.hero, { tier, aimX: spec.aim.x, aimY: spec.aim.y });
  world.enemies = spec.enemies.map(enemyState);
  if (world.space) {
    for (const entity of [world.player, ...world.enemies]) {
      const support = supportNear(world.space, entity.x, entity.y, entity.z, entity.surfaceId);
      if (!support || Math.abs(support.height - entity.z) > .1) throw new Error('靶场角色必须位于可行走表面');
      entity.surfaceId = support.id;
      entity.layer = support.layer;
    }
  }
  equip(world, normalized, 'q');

  function activeWorld() {
    if (!world) throw new Error('靶场已关闭');
    return world;
  }

  return {
    get world() { return world; },
    cast({ target, aim } = {}) {
      const state = activeWorld();
      const id = target ? target.id : spec.target.id;
      const live = state.enemies.find(enemy => enemy.id === id && enemy.hp > 0);
      const position = { ...spec.target, ...live, ...target, id };
      const direction = aim ?? (target ? { x: position.x - state.player.x, y: position.y - state.player.y } : spec.aim);
      return cast(state, 'q', { ...direction, targetX: position.x, targetY: position.y,
        targetZ: position.z, surfaceId: position.surfaceId, targetId: position.id });
    },
    step(steps = 1, input = {}) {
      const state = activeWorld();
      if (!Number.isSafeInteger(steps) || steps < 0) throw new Error('靶场步数必须是非负整数');
      for (let i = 0; i < steps; i++) stepWorld(state, input, DT);
    },
    snapshot() {
      const state = activeWorld();
      return { ...frame(state), elapsed: rounded(state.time), totalDamage: rounded(state.stats.createdDamage),
        hits: state.stats.createdHits };
    },
    dispose() { world = null; },
  };
}
