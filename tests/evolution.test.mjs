import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { listSimSystems, unregisterSimSystem } from '../src/sim-hooks.mjs';

const beforeImport=listSimSystems();
const evolution=await import('../src/evolution.mjs');
const afterImport=listSimSystems();
const {EVOLUTION_SYSTEM_ID,registerEvolutionSystem,COUNTER_ELEMENT,counterElementFor,ADAPT_AFFIXES,
  nextWorldRandom,recordCombatTelemetry,summarizeTelemetry,computeAdaptations,missionOverlays}=evolution;
const {MaintenanceManager,DEFAULT_V1_PROTOCOL,ensureStationEvolution,revertStationProtocol,evolutionTriggerSig,evolutionReportDirectory}=await import('../src/maintenance-agent.mjs');
const {trialMaintenanceProtocol}=await import('../trial.mjs');
const {makeWorld,buildCasterContext,castAs,stepWorld,damage}=await import('../world.mjs');
const clone=value=>JSON.parse(JSON.stringify(value));

/** 独立平面世界用于真实施法与存档续跑，不接触玩家存档。 */
function world(){
  const w=makeWorld(1234);w.grid.walls=[];w.props=[];w.enemies=[];w.items=[];w.journal=[];
  Object.assign(w.player,{x:10,y:10,z:0,surfaceId:'terrain',tier:3});w.camp={x:2,y:2};w.paused=false;w.started=true;
  w.mission={id:'T3',runId:'试演局一'};return w;
}

/** 配置静止敌军，所有字段保持纯 JSON。 */
function enemy(id='敌军',extra={}){
  return {id,kind:'rusher',name:'来袭敌军',x:14,y:10,z:0,surfaceId:'terrain',homeX:14,homeY:10,homeZ:0,hp:200,maxHp:200,
    elite:false,cooldown:999,windup:0,rush:0,attackX:0,attackY:0,burnUntil:0,stunUntil:999,...extra};
}

/** 使用真实光束原语构造测试候选，不绕过沙箱。 */
function protocol(element='ice',damage=10){
  return {...DEFAULT_V1_PROTOCOL,id:'station-v2-test',name:'相克哨戒协议 v2',description:'用相克源系命中来袭敌军。',
    source:`function step(view,event,memory){return {memory:memory,ops:event.type==='cast'?[{type:'beam',x2:view.target.x,y2:view.target.y,width:0.6,damage:${damage},element:'${element}'}]:[]};}`};
}

/** 所有战报和模型产物都放入系统分配的独立临时目录。 */
function managerFor(t,options={}){
  const dataDir=mkdtempSync(path.join(tmpdir(),'ashwood-evolution-'));
  t.after(()=>rmSync(dataDir,{recursive:true,force:true}));
  return {manager:new MaintenanceManager({dataDir,...options}),dataDir};
}

/** 每项显式注册均绑定测试结束后的卸载。 */
function systemFor(t,manager){
  const system=registerEvolutionSystem({manager});
  t.after(()=>unregisterSimSystem(EVOLUTION_SYSTEM_ID));return system;
}

/** 创建已点亮维护站及最近敌军。 */
function stationWorld(manager){
  const w=world();const prop={id:'device-ground',kind:'beacon',name:'维护站',x:10,y:10,z:0,surfaceId:'terrain',active:true};
  w.props.push(prop);w.enemies.push(enemy());manager.onEnter(w,{world:{id:'T3'}});return {w,prop};
}

/** 检查扩展数据在 JSON 编码时没有被静默丢弃或改值。 */
function assertJson(value){assert.deepEqual(clone(value),value);}

/** 可手动控制异步生成完成时刻。 */
function deferred(){let resolve;const promise=new Promise(done=>{resolve=done;});return {promise,resolve};}
const trigger={dominantElement:'fire',adaptations:['adapt-fire','adapt-carapace']};

test('同系适应与甲壳均不能在致命命中后回血，临死爆裂仍然生效',t=>{
  systemFor(t,managerFor(t).manager);
  for(const affix of ['adapt-fire','adapt-carapace']){
    const w=world(),target=enemy('守卫',{adaptations:[affix,'adapt-volatile']});
    w.enemies.push(target);
    damage(w,target,1000,{team:'hero',element:'fire'});
    assert.equal(target.hp,0);
    assert.equal(target.adaptationFeedbackUntil,undefined);
    assert.equal(w.ext.volatilePulses.length,1);
  }
});

test('导入不注册系统，显式注册具备全部钩子且可清理',t=>{
  assert.deepEqual(afterImport,beforeImport);
  const {manager}=managerFor(t),system=systemFor(t,manager);
  assert.equal(listSimSystems().filter(s=>s.id===EVOLUTION_SYSTEM_ID).length,1);
  assert.equal(system.priority,30);
  for(const hook of ['overlay','onEnter','step','onDamage','onBeaconLit','onChunkLoad','onChunkUnload'])assert.equal(typeof system[hook],'function');
});

test('七系相克对称且空间中立，所有词缀可枚举',()=>{
  for(const [a,b] of [['fire','ice'],['lightning','plant'],['wind','shadow'],['space','space']]){
    assert.equal(COUNTER_ELEMENT[a],b);assert.equal(counterElementFor(b),a);
  }
  assert.equal(counterElementFor('未知'),'ice');
  for(const name of ['fire','ice','lightning','plant','wind','shadow','carapace','volatile'])assert.ok(ADAPT_AFFIXES.includes('adapt-'+name));
});

test('整数 PRNG 经过 JSON 恢复后随机数与连续孵化完全一致',t=>{
  const {manager}=managerFor(t),system=systemFor(t,manager),w=world();
  w.enemies=[enemy('孢巢',{kind:'spore-nest',x:12,y:10,hatchAt:0,childIds:[],adaptations:[]})];
  recordCombatTelemetry(w,'0,0',{element:'fire',damage:100,distance:6});
  for(let i=0;i<7;i++){nextWorldRandom(w);assert.ok(Number.isInteger(w.ext.rng));assert.ok(w.ext.rng>=0&&w.ext.rng<=0xffffffff);}
  const restored=clone(w);
  for(let i=0;i<10;i++)assert.equal(nextWorldRandom(w),nextWorldRandom(restored));
  for(const time of [8,18,28,38]){
    w.time=restored.time=time;system.step(w,.05);system.step(restored,.05);
    assert.deepEqual(w.enemies,restored.enemies);assert.equal(w.ext.rng,restored.ext.rng);
  }
  assert.equal(w.enemies[0].childIds.length,3);assertJson(w.ext);assertJson(w.enemies);
});

test('六十秒遥测按指数衰减，区块与全局只各计一次',()=>{
  const w=world();recordCombatTelemetry(w,'遗迹',{element:'fire',damage:90,distance:2,isMelee:true});
  recordCombatTelemetry(w,'遗迹',{element:'ice',damage:10,distance:8});
  let rec=summarizeTelemetry(w,'遗迹');assert.equal(rec.dominantElement,'fire');assert.equal(rec.elementShares.fire,.9);
  assert.deepEqual(computeAdaptations(rec),['adapt-fire','adapt-carapace']);
  w.time=60;rec=summarizeTelemetry(w,'遗迹');assert.ok(Math.abs(rec.total-100/Math.E)<1e-9);assert.ok(Math.abs(rec.meleeTotal-90/Math.E)<1e-9);
  assert.equal(summarizeTelemetry(w).total,rec.total);assert.deepEqual(computeAdaptations(rec,1),['adapt-fire']);
  recordCombatTelemetry(w,'global',{element:'wind',damage:10,distance:10});assert.ok(Math.abs(summarizeTelemetry(w).total-(100/Math.E+10))<1e-9);
  assert.deepEqual(computeAdaptations({total:0}),[]);assertJson(w.ext);
});

test('火系遥测驱动孵化，真实施法同系减伤、相克追伤且不递归',t=>{
  const {manager}=managerFor(t),system=systemFor(t,manager),w=world();
  w.enemies=[enemy('孢巢',{kind:'spore-nest',x:12,y:10,hatchAt:0,childIds:[]})];
  for(let i=0;i<4;i++)recordCombatTelemetry(w,'0,0',{element:'fire',damage:25,distance:7});system.step(w,.05);
  const child=w.enemies[1];assert.ok(child.adaptations.includes('adapt-fire'));
  function dealt(element){
    const arena=world();arena.enemies=[enemy('适应者',{adaptations:['adapt-fire']})];
    const result=castAs(arena,buildCasterContext('hero',arena.player,{tier:3}),protocol(element),{x:1,y:0,targetId:'适应者'},{rethrow:true});
    assert.ok(result);return {amount:200-arena.enemies[0].hp,arena};
  }
  assert.equal(dealt('fire').amount,6.5);const ice=dealt('ice');assert.equal(ice.amount,15);
  assert.equal(summarizeTelemetry(ice.arena).total,10);
});

test('甲壳多次受击后剥离，易爆只触发一次延迟提示',t=>{
  const {manager}=managerFor(t),system=systemFor(t,manager),w=world(),target=enemy('甲壳',{adaptations:['adapt-carapace','adapt-volatile']});
  w.enemies=[target];
  for(let i=0;i<3;i++){target.hp-=14;system.onDamage(w,target,14,{team:'hero'});}
  assert.ok(!target.adaptations.includes('adapt-carapace'));assert.equal(w.effects.filter(f=>f.kind==='marker').length,1);
  assert.equal(w.ext.volatilePulses.length,1);w.time=1;system.step(w,.05);assert.equal(w.effects.filter(f=>f.kind==='burst').length,1);
  system.step(w,.05);assert.equal(w.effects.filter(f=>f.kind==='burst').length,1);
});

test('叠加按开关与任务选择，布巢确定且避开出生点并且不重复',t=>{
  const {manager}=managerFor(t),system=systemFor(t,manager);
  for(const id of ['T1','T2','T3','T4','T5'])assert.deepEqual(missionOverlays(id,1,{}),[]);
  for(const id of ['R','玩家世界'])assert.equal(missionOverlays(id,1,{}).length,1);
  assert.deepEqual(missionOverlays('T3',1,{disableEvolution:true}),[]);
  assert.deepEqual(missionOverlays('R',1,{enableEvolution:false}),[]);
  const a=world(),b=world(),ctx={world:{id:'玩家世界'},overlays:missionOverlays('玩家世界',1234,{})};
  system.onEnter(a,ctx);system.onEnter(b,ctx);assert.deepEqual(a.enemies,b.enemies);assert.equal(a.enemies.length,1);
  assert.ok(Math.hypot(a.enemies[0].x-a.player.x,a.enemies[0].y-a.player.y)>=9);
  system.onEnter(a,ctx);assert.equal(a.enemies.length,1);
});

test('维护站锚点攻击与控场通过，位移、护盾和无伤害候选被拒绝',()=>{
  for(const candidate of [DEFAULT_V1_PROTOCOL,protocol('ice')]){
    const report=trialMaintenanceProtocol(candidate,{adaptations:['adapt-fire'],duration:2});
    assert.equal(report.passed,true,JSON.stringify(report.errors));assert.ok(report.metrics.totalDamage>0);assert.ok(report.metrics.uniqueTargetsHit>0);
    assert.equal(report.metrics.manaSpent,0);assert.deepEqual(report.scenario.adaptations,['adapt-fire']);
  }
  for(const type of ['shift','shield']){
    const candidate={...protocol(),source:`function step(view,event,memory){return {memory:memory,ops:[{type:'${type}',amount:10,duration:1,x:16,y:16}]};}`};
    assert.equal(trialMaintenanceProtocol(candidate).passed,false);
    candidate.source=`function step(view,event,memory){return {memory:memory,ops:[{type:['${type.slice(0,2)}','${type.slice(2)}'].join(''),amount:10,duration:1,x:16,y:16}]};}`;
    assert.equal(trialMaintenanceProtocol(candidate).passed,false);
  }
  const empty={...protocol(),source:'function step(view,event,memory){return {memory:memory,ops:[]};}'};
  assert.equal(trialMaintenanceProtocol(empty).passed,false);
  const queue={...protocol(),source:protocol().source.replace("return {memory:memory,ops:event.type==='cast'?[", "var actions=[").replace("]:[]};}","];return {memory:memory,ops:event.type==='cast'?[actions.shift()]:[]};}")};
  assert.equal(trialMaintenanceProtocol(queue).passed,true);
});

test('点亮立即执行 v1，后台试演后热替换并原子保存战报',async t=>{
  const task=deferred();let calls=0,received;
  const {manager,dataDir}=managerFor(t,{runner:options=>{calls++;received=options;return task.promise;}});
  const system=systemFor(t,manager),{w,prop}=stationWorld(manager),mana=w.player.mana;
  system.onBeaconLit(w,prop);assert.ok(w.enemies[0].hp<200);assert.equal(w.player.mana,mana);
  assert.ok(w.active.some(a=>a.caster.abilityNs==='protocol:device-ground:v1'));
  const pending=manager.enqueue(w,prop,{dominantElement:null,adaptations:[]});
  await Promise.resolve();assert.equal(calls,1);assert.equal(received.taskKind,'maintenance-v2');assert.equal(received.tier,3);
  task.resolve({candidate:protocol(),diffSummary:'冰系协议应对火系适应。'});const report=await pending;
  assert.equal(w.ext.stations[prop.id].evolution.activeVersion,2);assert.equal(w.props[0].stationEvolution.version,2);
  const files=readdirSync(evolutionReportDirectory(dataDir));assert.equal(files.filter(f=>f.endsWith('.tmp')).length,0);
  const persisted=JSON.parse(readFileSync(path.join(evolutionReportDirectory(dataDir),report.id+'.json'),'utf8'));
  assert.deepEqual(Object.keys(persisted).sort(),['id','stationId','worldId','triggerSig','adaptations','v1Name','v2Candidate','diffSummary','trialReport','createdAt'].sort());
  assert.equal(persisted.worldId,'T3');assert.equal(persisted.trialReport.passed,true);assert.ok(persisted.trialReport.metrics.totalDamage>0);
  assert.equal(typeof persisted.v2Candidate.source,'string');assert.ok(Number.isFinite(Date.parse(persisted.createdAt)));
  assert.equal(w.ext.maintenanceNotice.until,w.time+6);assert.equal(w.ext.maintenanceNotice.name,protocol().name);
  system.step(w,.05);assert.ok(w.active.some(a=>a.caster.abilityNs==='protocol:device-ground:v2'));
  assert.ok(!w.active.some(a=>a.caster.abilityNs==='protocol:device-ground:v1'));assertJson(w.ext);
  w.time=5.99;system.step(w,.05);assert.ok(w.ext.maintenanceNotice);w.time=6;system.step(w,.05);assert.equal(w.ext.maintenanceNotice,null);
});

test('五项令牌中任意一项失效均丢弃旧回调，切换运行时也不能交付',async t=>{
  const mutations=[w=>{w.ext.worldId='新世界';},w=>{w.ext.runtimeGeneration='新一代';},w=>{w.mission.runId='新一局';},
    w=>{w.ext.stations['device-ground'].evolution.litToken='新点亮令牌';},w=>{w.ext.stations['新维护站']=w.ext.stations['device-ground'];delete w.ext.stations['device-ground'];}];
  for(const mutate of mutations){
    const task=deferred(),{manager}=managerFor(t,{runner:()=>task.promise}),{w,prop}=stationWorld(manager);
    const pending=manager.enqueue(w,prop,trigger);await Promise.resolve();mutate(w);task.resolve({candidate:protocol()});
    assert.equal(await pending,null);assert.equal(w.ext.maintenanceNotice,undefined);
  }
  const task=deferred(),{manager}=managerFor(t,{runner:()=>task.promise}),{w,prop}=stationWorld(manager);
  const pending=manager.enqueue(w,prop,trigger);await Promise.resolve();stationWorld(manager);task.resolve({candidate:protocol()});
  assert.equal(await pending,null);assert.equal(w.ext.stations[prop.id].evolution.version,1);
});

test('卸载区块期间交付暂存，重载后首次执行前挂载并可一键回退',async t=>{
  const task=deferred(),{manager}=managerFor(t,{runner:()=>task.promise}),system=systemFor(t,manager),{w,prop}=stationWorld(manager);
  const pending=manager.enqueue(w,prop,trigger);await Promise.resolve();w.props=[];system.onChunkUnload(w,'0,0',{});
  task.resolve({candidate:protocol()});await pending;
  let evo=w.ext.stations[prop.id].evolution;assert.equal(evo.activeVersion,1);assert.ok(evo.pendingSource);assert.equal(w.ext.maintenanceNotice,undefined);
  w.props=[clone(prop)];system.onChunkLoad(w,'0,0',{},0);evo=w.ext.stations[prop.id].evolution;
  assert.equal(evo.activeVersion,2);assert.equal(evo.pendingSource,null);assert.equal(w.props[0].stationEvolution.version,2);
  const prefix='protocol:device-ground:v2:';
  w.fields.push({abilityId:prefix+'持续领域'});w.projectiles.push({abilityId:prefix+'弹体'});w.enemies[0].statuses=[{abilityId:prefix+'状态',until:8},{abilityId:'玩家能力',until:8}];
  assert.deepEqual(revertStationProtocol(w,prop.id),{ok:true,stationId:prop.id,version:1});
  assert.equal(w.props[0].stationEvolution.version,1);assert.equal(evo.reverted,true);assert.equal(evo.version,2);
  for(const key of ['active','fields','projectiles'])assert.ok(!w[key].some(v=>v.abilityId?.startsWith(prefix)));
  assert.deepEqual(w.enemies[0].statuses.map(v=>v.abilityId),['玩家能力']);assert.equal(revertStationProtocol(w,'不存在').ok,false);
  manager.step(w);assert.equal(w.ext.stations[prop.id].evolution.activeVersion,1);
});

test('相同签名跨局命中内存和磁盘缓存，不重复调用模型',async t=>{
  let calls=0;const runner=async()=>{calls++;return {candidate:protocol()};};
  const {manager,dataDir}=managerFor(t,{runner});let {w,prop}=stationWorld(manager);
  await manager.enqueue(w,prop,trigger);assert.equal(calls,1);
  ({w,prop}=stationWorld(manager));const hit=manager.enqueue(w,prop,{...trigger,adaptations:[...trigger.adaptations].reverse()});
  assert.equal(w.ext.stations[prop.id].evolution.activeVersion,2);await hit;assert.equal(calls,1);
  const restoredManager=new MaintenanceManager({dataDir,runner});({w,prop}=stationWorld(restoredManager));
  const diskHit=restoredManager.enqueue(w,prop,trigger);assert.equal(w.ext.stations[prop.id].evolution.activeVersion,2);await diskHit;assert.equal(calls,1);
  assert.equal(evolutionTriggerSig('fire',trigger.adaptations),evolutionTriggerSig('fire',[...trigger.adaptations].reverse()));
});

test('失败候选与伪造缓存均须经过试演，不能挂载或写成功战报',async t=>{
  const empty={...protocol(),source:'function step(view,event,memory){return {memory:memory,ops:[]};}'};
  const {manager,dataDir}=managerFor(t,{runner:async()=>({candidate:empty})});const directory=evolutionReportDirectory(dataDir);mkdirSync(directory,{recursive:true});
  writeFileSync(path.join(directory,'伪造.json'),JSON.stringify({id:'伪造',triggerSig:evolutionTriggerSig('fire',trigger.adaptations),adaptations:trigger.adaptations,trialReport:{passed:true},v2Candidate:empty,diffSummary:'伪造'}));
  const {w,prop}=stationWorld(manager);assert.equal(await manager.enqueue(w,prop,trigger),null);
  assert.equal(w.ext.stations[prop.id].evolution.state,'failed');assert.equal(w.ext.stations[prop.id].evolution.activeVersion,1);
  assert.equal(readdirSync(directory).length,1);
});

test('重启对账与排队超时保持 v1，可继续防守且迟到交付无效',async t=>{
  for(const state of ['queued','compiling']){
    const {manager}=managerFor(t),{w,prop}=stationWorld(manager),evo=ensureStationEvolution(w,prop);
    Object.assign(evo,{state,activeVersion:2,queuedAt:1});manager.onEnter(w,{world:{id:'T3'}});
    assert.equal(w.ext.stations[prop.id].evolution.state,'failed');assert.equal(w.props[0].stationEvolution.version,1);
  }
  const task=deferred(),{manager}=managerFor(t,{runner:()=>task.promise}),{w,prop}=stationWorld(manager);
  const pending=manager.enqueue(w,prop,trigger);await Promise.resolve();w.time=61;manager.step(w);
  assert.equal(w.ext.stations[prop.id].evolution.state,'failed');assert.equal(w.props[0].stationEvolution.version,1);
  task.resolve({candidate:protocol()});assert.equal(await pending,null);assert.equal(w.ext.maintenanceNotice,undefined);
});

test('持续协议经过真实世界步进不消耗玩家魔力，也不污染玩家技能统计',t=>{
  const {manager}=managerFor(t),{w,prop}=stationWorld(manager);ensureStationEvolution(w,prop);
  const mana=w.player.mana;manager.step(w);for(let i=0;i<15;i++)stepWorld(w,{},.05);
  assert.equal(w.player.mana,mana);assert.equal(w.stats.createdDamage,0);assert.equal(w.stats.abilityCasts,0);
  assert.ok(w.enemies[0].hp<200);assert.equal(w.ext.stations[prop.id].evolution.activeVersion,1);
});

test('恢复已有点亮维护站立即提供 v1，纯近战遥测不虚构主导源系',t=>{
  const {manager}=managerFor(t),system=systemFor(t,manager),w=world();
  w.props=[{id:'restored-station',kind:'beacon',active:true,x:10,y:10,z:0}];w.enemies=[enemy()];
  system.onEnter(w,{world:{id:'玩家世界'},overlays:missionOverlays('玩家世界',w.seed,{})});
  assert.equal(w.ext.stations['restored-station'].evolution.activeVersion,1);
  assert.ok(w.enemies[0].hp<200);assert.ok(w.active.some(a=>a.caster.abilityNs==='protocol:restored-station:v1'));
  recordCombatTelemetry(w,'近战区',{damage:10,distance:1,isMelee:true});assert.equal(summarizeTelemetry(w,'近战区').dominantElement,null);
});

test('蓝图与维护站共享调度，强制逐出中止在途维护并清空目录缓存',async t=>{
  const {SessionHub}=await import('../src/session-hub.mjs');
  const {JobScheduler,GlobalDailyBudget}=await import('../src/job-ledger.mjs');
  const {maintenanceManager}=await import('../src/maintenance-agent.mjs');
  const directory=mkdtempSync(path.join(tmpdir(),'ashwood-maint-hub-'));
  const scheduler=new JobScheduler({maxConcurrentJobs:1});
  const hub=new SessionHub({directory,scheduler,budget:new GlobalDailyBudget({usageFile:path.join(directory,'usage.jsonl')})});
  t.after(async()=>{try{await hub.shutdown();}finally{rmSync(directory,{recursive:true,force:true});}});
  const h=await hub.open('shared-forge-session',{write:true});
  const forgeStarted=deferred(),maintenanceStarted=deferred();
  h.blueprintForge.turn=args=>{forgeStarted.resolve(args);return new Promise(()=>{});};
  const forge=h.blueprintForge.forge();
  const turn=await forgeStarted.promise;
  assert.equal(turn.options.sessionKey,h.key);
  assert.equal(h.ledger.jobs.get(turn.jobId).status,'running');
  const {w,prop}=stationWorld(maintenanceManager);
  t.mock.method(maintenanceManager,'runner',(_payload,options)=>{maintenanceStarted.resolve(options);return new Promise(()=>{});});
  const pending=maintenanceManager.enqueue(w,prop,{...trigger,dataDir:h.dir,sessionKey:h.game.sessionKey,scheduler:h.game.scheduler,ledger:h.game.ledger});
  await Promise.resolve();
  assert.equal(h.ledger.runningOrQueuedJobs,2);
  assert.equal(scheduler.running.size,1);
  assert.equal(scheduler.queue.length,1);
  assert.equal(hub.evict(h.key),false);
  h.blueprintForge.cancel();
  assert.equal(turn.signal.aborted,true);
  assert.equal(await forge,null);
  const run=await maintenanceStarted.promise;
  assert.equal(run.sessionKey,h.key);
  assert.equal(h.ledger.jobs.get(run.jobId).status,'running');
  assert.equal(h.ledger.jobs.get(turn.jobId).status,'cancelled');
  assert.ok(maintenanceManager.caches.has(evolutionReportDirectory(h.dir)));
  assert.equal(hub.evict(h.key,true),true);
  assert.equal(run.signal.aborted,true);
  assert.equal(h.ledger.jobs.get(run.jobId).status,'cancelled');
  assert.equal(maintenanceManager.caches.has(evolutionReportDirectory(h.dir)),false);
  assert.equal(maintenanceManager.jobs.has(w),false);
  assert.equal(await pending,null);
  assert.equal(scheduler.running.size,0);
});

test('维护站超时与回退立即触发取消，失败存档保留安全提示',async t=>{
  for(const reason of ['timeout','revert','failure']){
    const started=deferred();
    const {manager}=managerFor(t,{runner:(_payload,options)=>{
      started.resolve(options);
      if(reason==='failure')throw new Error('Error at /opt/private/client https://gateway.invalid/raw');
      return new Promise(()=>{});
    }});
    const {w,prop}=stationWorld(manager);
    const pending=manager.enqueue(w,prop,trigger);
    const {signal}=await started.promise;
    if(reason==='timeout'){w.time=61;manager.step(w);}
    if(reason==='revert')revertStationProtocol(w,prop.id);
    assert.equal(await pending,null);
    const error=w.ext.stations[prop.id].evolution.error;
    assert.doesNotMatch(error,/private|gateway|raw|Error/);
    if(reason!=='failure'){
      assert.equal(signal.aborted,true);
      assert.equal(error,reason==='timeout'?'维护协议生成超时':'已退回初版协议');
    }
  }
});
