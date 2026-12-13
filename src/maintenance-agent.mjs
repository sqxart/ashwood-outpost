import { publicJobError } from './public-job-error.mjs';
import { agentTurn } from '../model.mjs';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, writeFileSync, renameSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { normalizeAbility } from '../ability.mjs';
import { trialMaintenanceProtocol } from '../trial.mjs';
import { DEFAULT_V1_PROTOCOL, ensureStationEvolution, syncStationEvolutionProp, castStationProtocol,
  clearStationProtocol, revertLocalStationProtocol } from './station-evolution.mjs';
import { setDefaultMaintenanceManager } from './evolution.mjs';

const runtimeRootDefault=fileURLToPath(new URL('..',import.meta.url));
const managerForWorld=new WeakMap();
const clone=value=>JSON.parse(JSON.stringify(value));

export { DEFAULT_V1_PROTOCOL, ensureStationEvolution };

/** 战报固定保存在数据目录下的 evolutions 子目录。 */
export const EVOLUTIONS_DIRECTORY='evolutions';
export function evolutionReportDirectory(dataDir=process.env.ASHWOOD_DATA_DIR||process.env.LAYERS_DATA_DIR||path.join(runtimeRootDefault,'data')){
  return path.join(dataDir,EVOLUTIONS_DIRECTORY);
}

/** 相同主导源系与词缀集合共享跨局缓存键。 */
export function evolutionTriggerSig(dominantElement,adaptations=[]){
  return createHash('sha256').update(JSON.stringify({dominantElement:dominantElement??null,adaptations:[...adaptations].sort()})).digest('hex').slice(0,16);
}

/** 一键退回内置哨戒协议，并作废尚在生成的回调。 */
export function revertStationProtocol(w,stationId){
  if(!w.ext?.stations?.[stationId]?.evolution)return {ok:false,stationId};
  managerForWorld.get(w)?.cancelJob(w,stationId,'已退回初版协议');
  return revertLocalStationProtocol(w,stationId);
}

/** 后台维护站调度器；缓存、任务与挂钟留在运行时外，不进入存档。 */
export class MaintenanceManager{
  constructor({runner,dataDir,outputRoot,runtimeRoot=runtimeRootDefault}={}){
    this.runner=runner??(async (payload,{signal,jobId,sessionKey})=>(await import('../coding-agent.mjs')).runCodingAgent({
      ...payload,signal,jobId,turn:args=>agentTurn({...args,options:{...args.options,sessionKey}}),
    }));
    this.explicitDataDir=Boolean(dataDir);
    this.explicitOutputRoot=Boolean(outputRoot);
    this.directory=evolutionReportDirectory(dataDir);
    this.outputRoot=outputRoot??path.join(this.directory,'generated');this.runtimeRoot=runtimeRoot;
    this.cache=new Map();this.caches=new Map();this.jobs=new Map();this.activeWorlds=new WeakMap();this.worldOwners=new WeakMap();
    this.worldDirs=new WeakMap();this.worldSessions=new WeakMap();
  }

  /** 按当前世界或会话解析独立的战报目录、输出目录与缓存桶，避免多用户及测试污染。 */
  pathsFor(w,explicitDir){
    if(this.explicitDataDir)return {directory:this.directory,outputRoot:this.outputRoot,cache:this.cache,persist:true};
    const resolved=explicitDir??this.worldDirs.get(w);
    if(resolved===':memory:'){
      let cache=this.caches.get(w);
      if(!cache){cache=new Map();this.caches.set(w,cache);}
      return {directory:null,outputRoot:this.outputRoot,cache,persist:false};
    }
    const directory=path.resolve(resolved?path.join(resolved,EVOLUTIONS_DIRECTORY):evolutionReportDirectory());
    const outputRoot=this.explicitOutputRoot?this.outputRoot:path.join(path.dirname(directory),'generated');
    let cache=this.caches.get(directory);
    if(!cache){cache=new Map();this.caches.set(directory,cache);}
    return {directory,outputRoot,cache,persist:true};
  }

  /** 每次进入产生新一代运行令牌，并对账重启中断的任务。 */
  onEnter(w,ctx={}){
    const owner=ctx.store??this;
    const previous=this.activeWorlds.get(owner);
    if(previous)this.releaseWorld(previous);
    this.activeWorlds.set(owner,w);this.worldOwners.set(w,owner);
    if(!this.explicitDataDir){
      const dir=ctx.dataDir||(ctx.store?.filename===':memory:'?':memory:':ctx.store?.filename?path.dirname(ctx.store.filename):null);
      if(dir)this.worldDirs.set(w,dir);
    }
    if(ctx.sessionKey)this.worldSessions.set(w,ctx.sessionKey);
    const ext=w.ext??={};
    ext.worldId=ctx.world?.id??w.worldId??w.mission?.id??'world';ext.runtimeGeneration=randomUUID();ext.stations??={};
    for(const [id,station] of Object.entries(ext.stations)){
      const evo=station.evolution;if(!evo)continue;
      if(evo.error)evo.error=publicJobError(evo.error);
      const interrupted='上次协议生成已中断，继续使用初版哨戒。';
      if(!evo.reverted&&(['queued','compiling'].includes(evo.state)||evo.state==='failed'&&evo.error===interrupted)){
        // 新档按本次点亮预留的战报编号对账，旧档沿用世界、站点和触发签名。
        const report=evo.triggerSig&&this.cached(evo.triggerSig,this.pathsFor(w),r=>r.worldId===ext.worldId
          &&r.stationId===id&&(evo.pendingReportId?r.id===evo.pendingReportId:r.id!==evo.evolutionId));
        if(report)this.deliver(w,id,report);
        else if(evo.state!=='failed')Object.assign(evo,{state:'failed',activeVersion:1,pendingSource:null,litToken:randomUUID(),queuedAt:null,error:interrupted});
      }
      syncStationEvolutionProp(w,id);
    }
    this.step(w);
  }

  /** 五字段令牌同时匹配，且任务尚未失败时才允许交付。 */
  matches(w,token){
    const evo=w.ext?.stations?.[token.stationId]?.evolution;
    const owner=this.worldOwners.get(w);
    return (!owner||this.activeWorlds.get(owner)===w)&&w.ext?.worldId===token.worldId&&w.ext?.runtimeGeneration===token.runtimeGeneration
      &&(w.mission?.runId??null)===token.missionRunId&&evo?.litToken===token.litToken
      &&['queued','compiling'].includes(evo.state);
  }

  /** 候选须经过规范化与真实锚点试演；缓存中的报告不能替代验证。 */
  verify(candidate,adaptations){
    const value={...normalizeAbility(candidate,3),id:candidate.id||`protocol-${createHash('sha256').update(candidate.source).digest('hex').slice(0,16)}`};
    const trialReport=trialMaintenanceProtocol(value,{adaptations});
    if(!trialReport.passed)throw new Error('维护协议未通过试演');
    return {candidate:value,trialReport};
  }

  /** 查找内存和磁盘中相同触发签名的已验证战报。 */
  cached(triggerSig,paths,matches=()=>true){
    const {directory,cache,persist}=paths??{directory:this.directory,cache:this.cache,persist:true};
    if(cache.has(triggerSig)&&matches(cache.get(triggerSig)))return clone(cache.get(triggerSig));
    if(!persist||!directory)return null;
    let names;
    try{names=readdirSync(directory).filter(name=>name.endsWith('.json'));}catch(error){if(error.code==='ENOENT')return null;throw error;}
    for(const name of names){
      let report;
      try{
        report=JSON.parse(readFileSync(path.join(directory,name),'utf8'));
        if(report.triggerSig!==triggerSig||!matches(report)||report.trialReport?.passed!==true||!Array.isArray(report.adaptations))continue;
        const verified=this.verify(report.v2Candidate,report.adaptations);
        report.v2Candidate=verified.candidate;report.trialReport=verified.trialReport;
        if(typeof report.id!=='string'||typeof report.diffSummary!=='string')continue;
      }catch{continue;}
      cache.set(triggerSig,clone(report));return report;
    }
    return null;
  }

  /** 已通过试演的候选在实体存在时立即切换，否则暂存到站点扩展状态。 */
  deliver(w,stationId,report){
    const evo=w.ext.stations[stationId].evolution;
    Object.assign(evo,{state:'ready',version:2,v2Candidate:clone(report.v2Candidate),evolutionId:report.id,queuedAt:null,error:null});
    delete evo.pendingReportId;
    const station=w.ext.stations[stationId];station.diffSummary=report.diffSummary;
    if(!w.props.some(p=>p.id===stationId)){evo.pendingSource=clone(report.v2Candidate);return;}
    this.mount(w,stationId);
  }

  /** 在首次执行前移除初版残留，再公开升版通知。 */
  mount(w,stationId){
    const station=w.ext.stations[stationId],evo=station.evolution;
    if(evo.reverted||!evo.v2Candidate)return;
    clearStationProtocol(w,stationId,1);
    Object.assign(evo,{activeVersion:2,pendingSource:null});station.nextProtocolCastAt=w.time;syncStationEvolutionProp(w,stationId);
    w.ext.maintenanceNotice={stationId,fromVersion:1,toVersion:2,evolutionId:evo.evolutionId,name:evo.v2Candidate.name,
      summary:station.diffSummary,createdAt:w.time,until:w.time+6};
  }

  /** 点亮后立即启用初版，后台入队；缓存命中同步挂载且不调用模型。 */
  enqueue(w,prop,{dominantElement=null,adaptations=[],request,dataDir,sessionKey,scheduler,ledger}={}){
    if(dataDir&&!this.explicitDataDir)this.worldDirs.set(w,dataDir);
    if(sessionKey)this.worldSessions.set(w,sessionKey);
    const paths=this.pathsFor(w,dataDir);
    const resolvedSession=sessionKey??this.worldSessions.get(w);
    const evo=ensureStationEvolution(w,prop);
    const triggerSig=evolutionTriggerSig(dominantElement,adaptations);
    if(evo.triggerSig===triggerSig&&['queued','compiling','ready'].includes(evo.state))return this.jobs.get(w)?.get(prop.id)?.promise??Promise.resolve(null);
    this.cancelJob(w,prop.id);
    w.ext.runtimeGeneration??=randomUUID();w.ext.worldId??=w.worldId??w.mission?.id??'world';
    clearStationProtocol(w,prop.id,2);
    Object.assign(evo,{state:'queued',activeVersion:1,triggerSig,litToken:randomUUID(),queuedAt:w.time,pendingSource:null,reverted:false,error:null});
    evo.pendingReportId=`evo-${evo.litToken}`;
    syncStationEvolutionProp(w,prop.id);this.castStation(w,prop);
    const token={worldId:w.ext.worldId,runtimeGeneration:w.ext.runtimeGeneration,missionRunId:w.mission?.runId??null,stationId:prop.id,litToken:evo.litToken};
    try{const cached=this.cached(triggerSig,paths);if(cached){this.deliver(w,prop.id,cached);return Promise.resolve(cached);}}catch(error){this.fail(w,token,error);return Promise.resolve(null);}
    const controller=new AbortController(),jobId=randomUUID();
    try{ledger?.begin('maintenance',{id:jobId,jobId});}
    catch(error){this.fail(w,token,error);return Promise.resolve(null);}
    const cancelled=Promise.withResolvers();
    const job={cancelWait:cancelled.resolve,startedAt:Date.now(),token,controller,ledger,jobId,promise:null,directory:paths.directory};
    managerForWorld.set(w,this);
    let jobs=this.jobs.get(w);if(!jobs){jobs=new Map();this.jobs.set(w,jobs);}jobs.set(prop.id,job);
    const timer=setTimeout(()=>this.cancelJob(w,prop.id,'维护协议生成超时'),60000);
    timer.unref();
    job.promise=Promise.resolve().then(async()=>{
      let result=null, status='cancelled';
      try{
        if(scheduler)await scheduler.acquire(jobId,controller.signal);
        if(controller.signal.aborted||!this.matches(w,token))return null;
        ledger?.update(jobId,{status:'running'});
        w.ext.stations[prop.id].evolution.state='compiling';syncStationEvolutionProp(w,prop.id);
        const context={signal:controller.signal,sessionKey:resolvedSession,jobId};
        const output=await Promise.race([cancelled.promise,this.runner({request:request??JSON.stringify({dominantElement,adaptations}),tier:3,previous:clone(DEFAULT_V1_PROTOCOL),
          taskKind:'maintenance-v2',outputRoot:paths.outputRoot,runtimeRoot:this.runtimeRoot,...context},context)]);
        if(controller.signal.aborted)return null;
        if(!this.matches(w,token)||this.expired(w,job))return null;
        const {candidate,trialReport}=this.verify(output?.candidate??output,adaptations);
        if(!this.matches(w,token)||this.expired(w,job))return null;
        const report={id:`evo-${token.litToken}`,stationId:prop.id,worldId:token.worldId,triggerSig,adaptations:[...adaptations],
          v1Name:DEFAULT_V1_PROTOCOL.name,v2Candidate:candidate,
          diffSummary:typeof output?.diffSummary==='string'?output.diffSummary:'根据当前伤害构成调整哨戒协议，采用相克源系应对孢巢适应。',trialReport,createdAt:new Date().toISOString()};
        if(paths.persist&&paths.directory){
          mkdirSync(paths.directory,{recursive:true});
          const file=path.join(paths.directory,`${report.id}.json`),temporary=`${file}.tmp`;
          writeFileSync(temporary,JSON.stringify(report,null,2),'utf8');renameSync(temporary,file);
        }
        paths.cache.set(triggerSig,clone(report));this.deliver(w,prop.id,report);result=candidate;status='ready';return report;
      }catch(error){status='failed';this.fail(w,token,error);return null;}
      finally{
        clearTimeout(timer);
        scheduler?.release(jobId);
        if(jobs.get(prop.id)===job)jobs.delete(prop.id);
        if(!jobs.size&&this.jobs.get(w)===jobs)this.jobs.delete(w);
        if(!controller.signal.aborted)ledger?.finish(jobId,{status,candidate:result});
      }
    });
    return job.promise;
  }

  cancelJob(w,stationId,reason='已取消维护协议生成'){
    const job=this.jobs.get(w)?.get(stationId);
    if(!job||job.controller.signal.aborted)return;
    this.fail(w,job.token,reason);
    job.controller.abort();
    job.cancelWait();
    job.ledger?.finish(job.jobId,{status:reason==='维护协议生成超时'?'failed':'cancelled'});
  }

  releaseWorld(w){
    for(const id of this.jobs.get(w)?.keys()??[])this.cancelJob(w,id);
    this.jobs.delete(w);
    this.caches.delete(w);
    const owner=this.worldOwners.get(w);
    if(owner&&this.activeWorlds.get(owner)===w)this.activeWorlds.delete(owner);
    this.worldOwners.delete(w);
    this.worldDirs.delete(w);
    this.worldSessions.delete(w);
    managerForWorld.delete(w);
  }

  releaseDirectory(directory){
    const root=path.resolve(directory);
    const inside=dir=>{
      if(!dir)return false;
      const relative=path.relative(root,path.resolve(dir));
      return relative!=='..'&&!relative.startsWith('..'+path.sep)&&!path.isAbsolute(relative);
    };
    for(const [w,jobs] of this.jobs){
      if(inside(this.worldDirs.get(w))||[...jobs.values()].some(job=>inside(job.directory)))this.releaseWorld(w);
    }
    const localWorld=this.activeWorlds.get(this);
    if(localWorld&&inside(this.explicitDataDir?this.directory:this.worldDirs.get(localWorld)))this.releaseWorld(localWorld);
    for(const dir of this.caches.keys())if(typeof dir==='string'&&inside(dir))this.caches.delete(dir);
    if(this.explicitDataDir&&inside(this.directory))this.cache.clear();
  }

  /** 同时检查模拟时钟和挂钟，超时立即废弃交付资格。 */
  expired(w,job){
    const evo=w.ext.stations[job.token.stationId]?.evolution;
    if((evo?.queuedAt!=null&&w.time-evo.queuedAt>60)||Date.now()-job.startedAt>60000){this.cancelJob(w,job.token.stationId,'维护协议生成超时');return true;}
    return false;
  }

  /** 失败仅回写仍有效的当前任务，旧局回调不能改变新局状态。 */
  fail(w,token,error){
    if(!this.matches(w,token))return;
    Object.assign(w.ext.stations[token.stationId].evolution,{state:'failed',activeVersion:1,queuedAt:null,pendingSource:null,error:publicJobError(error)});syncStationEvolutionProp(w,token.stationId);
  }

  /** 守护最近且可见的敌军，不消耗玩家魔力。 */
  castStation(w,prop){
    return castStationProtocol(w,prop);
  }

  /** 恢复休眠交付、执行超时对账并清理六秒通知。 */
  step(w){
    for(const [id,station] of Object.entries(w.ext?.stations||{})){
      const evo=station.evolution;if(!evo)continue;
      const job=this.jobs.get(w)?.get(id);
      if(['queued','compiling'].includes(evo.state)){
        if(job)this.expired(w,job);
        else if(evo.queuedAt!=null&&w.time-evo.queuedAt>60)Object.assign(evo,{state:'failed',activeVersion:1,queuedAt:null,error:'协议排队已超时。'});
      }
      const prop=w.props.find(p=>p.id===id);
      if(prop){if(evo.pendingSource&&!evo.reverted)this.mount(w,id);syncStationEvolutionProp(w,id);this.castStation(w,prop);}
    }
    if(w.ext?.maintenanceNotice&&w.ext.maintenanceNotice.until<=w.time)w.ext.maintenanceNotice=null;
  }
}

/** 默认调度器供主控胶水直接使用，也可注入独立调度器用于测试。 */
export const maintenanceManager=new MaintenanceManager();
setDefaultMaintenanceManager(maintenanceManager);
export function enqueueStationEvolution(w,stationProp,options={}){
  return (options.manager??maintenanceManager).enqueue(w,stationProp,options);
}
