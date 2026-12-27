import { signalTimeout, signalAny } from './signal-compat.mjs';
import { mergeSnapshot, applySnapshotChanges, combatScope } from './snapshot.mjs';
import { createLocalSimTransport, LOCAL_ACTIONS, REMOTE_AI_SYNC_ACTIONS, resolveSimMode } from './local-sim-transport.mjs';

const inlineActions = new Set(['activate','attack','dash','cast','pause','camp']);
// app 从模块导入 post；请求发起时绑定本页连接，迟到响应仍归原连接。
let actionConnection = null;
const requestTimeoutMs = 2500;
const aiRequestTimeoutMs = 10000;
const AI_LONG_ACTIONS = new Set(['research','research-resume','research-resume-check','forge-blueprint','session/switch','byok-probe']);

export function formatNetworkError(error, { refunded = false, callerAborted = false } = {}) {
  if (callerAborted) return error;
  if (error?.name === 'TimeoutError' || error?.name === 'AbortError' || /timeout|timed out|aborted/i.test(error?.message || '')) {
    return new Error(refunded ? '请求超时，预留研究点已自动退还，请稍后重试。' : '请求超时或服务繁忙，请稍后重试。');
  }
  if (error instanceof TypeError || /failed to fetch|networkerror|load failed/i.test(error?.message || '')) {
    return new Error(refunded ? '网络连接中断，未完成扣费的研究点将自动退还，请稍后重试。' : '网络连接中断，请检查网络后重试。');
  }
  return error;
}

async function postJson(action, data, headers, signal) {
  const timeout = signalTimeout(AI_LONG_ACTIONS.has(action) ? aiRequestTimeoutMs : requestTimeoutMs);
  try {
    const response = await fetch(`/api/${action}`, { method: 'POST', headers: {'Content-Type':'application/json', ...headers},
      body: JSON.stringify(data), signal: signalAny([signal, timeout]) });
    return { response, body: await response.json() };
  } catch (error) {
    throw formatNetworkError(error, { refunded: Boolean(data.reservationId && !data.charged), callerAborted: signal?.aborted });
  }
}

/** 移动预测会就地重放指令，每次投递都给显示层独立的玩家坐标。 */
function toDisplaySnapshot(state, extra){
  return {...state,world:state.world?{...state.world}:state.world,...extra};
}

/** 发送业务请求，允许输入通道单独中止请求及其响应体读取。 */
export async function post(action,data={},extraHeaders={}, {signal}={}){
  const inline=inlineActions.has(action);
  const page=actionConnection;
  if(page?.mode()==='local')return page.postLocal(action,data,extraHeaders,signal);
  const sessionId=page?.sessionId();
  const connection = inline ? page : null;
  let base;
  if (connection) {
    if (['activate','cast'].includes(action) && !Object.hasOwn(data,'movement')) {
      const movement = connection.movement(action);
      if (movement) data = {...data,movement};
    }
    if (['activate','attack','cast'].includes(action)) {
      const ready=data.movement?.prepareAction?.(action,data);
      if(ready)await ready;
    }
    if(inline){
      base=connection.baseline();
      extraHeaders = {...connection.headers(base),...extraHeaders};
    }
  }
  const {response:r,body:j}=await postJson(action,data,{...extraHeaders,...(sessionId?{'X-Ashwood-Session':sessionId}:{})},signal);
  if(!r.ok){
    if(r.status===409&&sessionId)page.sessionChanged();
    throw new Error(j.error);
  }
  if(action==='session/switch'&&j.sessionId)page?.broadcastSwitch(j.sessionId);
  if (j._snapshot && connection) { connection.apply(j._snapshot,base); delete j._snapshot; }
  return j;
}

/** 快照与输入分别单飞；前台优先通过 SSE 实时推帧，断线或后台自动回落 HTTP 轮询。 */
export function createConnection({getInput,inWorld,receive,status,inputResult=()=>{},EventSourceImpl,
  staticToyMode=globalThis.window?.__ASHWOOD_TOY_MODE__ === true || globalThis.document?.documentElement?.dataset?.toyMode === '1' || globalThis.window?.__ASHWOOD_STATIC_PAGES__ === true || globalThis.document?.documentElement?.dataset?.staticPages === '1',
  simMode,allowServerSim,onPublicConfig,WorkerImpl,workerUrl,namespace,startTier,startSalvage,emptyLibrary,initTimeoutMs,remotePollMs=1500,onModeChange=()=>{}}){
  let epoch=-1,researchVersion=-1,profileVersion=-1,connected=false,networkBusy=false,inputDirty=false;
  let inputController=null,stream=null,closed=false;
  let current=null,lastOrder=-1,lastGeneration=null,retiredGenerations=new Set(),failures=0,inputFailures=0,standby=false;
  let pending=[],lateEffects=[],animationFrame=null;
  let sessionId=null,channel=null,restoreBeacons;
  const preferLocal = staticToyMode || resolveSimMode({simMode}) === 'local';
  const LocalWorker = WorkerImpl ?? globalThis.Worker;
  let serverSimDisabled = allowServerSim === false;
  let mode = staticToyMode || serverSimDisabled || (preferLocal && typeof LocalWorker === 'function') ? 'local' : 'server';
  let configRead;
  const needsConfig = !staticToyMode && (onPublicConfig || (!simMode && !preferLocal && allowServerSim === undefined));
  let configSettled = !needsConfig;
  function readPublicConfig() {
    return configRead ??= (async () => {
      try {
        const response = await fetch('/api/public-config', {cache:'no-store',signal:signalTimeout(requestTimeoutMs)});
        if (!response.ok || closed) return;
        const config = await response.json();
        if (closed) return;
        if (allowServerSim === undefined) serverSimDisabled = config.allowServerSim === false;
        onPublicConfig?.(config);
      } catch { /* 旧部署没有公开配置。 */ }
      finally { configSettled = true; }
    })();
  }
  let localTransport,localStart,localBaseline,removeLocalHooks,fallbackPoll;
  let localIdentity, identityRead, archiveChannel, archiveNotice, archiveLocked=false, switching=false, restartUsed=false;
  let remoteSessionId=null,remoteTimer=null,remoteRead,remoteRevision=0;
  // 据点可在离线时显示锻造入口。首个云端任务发起后再同步实际锻造池。
  const idleForge={status:'idle',readyCount:0,maxPool:3,nextBlueprint:null};
  let remoteMeta={blueprintForge:idleForge};
  const syncedCandidateIds=new Set(),dismissingJobs=new Set(),submitting=new Set(),researchRequests=new Map();
  let pendingReservations=[],blueprintReceipts=[],lastRemoteResearchVersion=-1;
  let blueprintConsumeLoop=null,blueprintRetry=false;
  const retryReservations=new Map();

  function acceptReservations(ids){
    pendingReservations=ids;
    for(const [key,id] of retryReservations){
      if(!submitting.has(id)&&!ids.includes(id))retryReservations.delete(key);
    }
  }
  /** 无代次增量继承发起请求时的基线，只有全量帧可以接管已有代次。 */
  function acceptGeneration(data, fromDelta=false, base=null){
    if(base?.generation!=null&&retiredGenerations.has(base.generation))return false;
    const gen=data?._generation??data?.generation??base?.generation;
    if(gen==null)return true;
    if(retiredGenerations.has(gen))return false;
    if(fromDelta&&lastGeneration!=null&&gen!==lastGeneration)return false;
    if(!fromDelta&&lastGeneration!=null&&gen!==lastGeneration){
      retiredGenerations.add(lastGeneration);
      lastGeneration=gen;
      lastOrder=-1;
      return true;
    }
    if(lastGeneration==null)lastGeneration=gen;
    return true;
  }
  const binding = {
    mode:()=>mode,
    postLocal,
    sessionId:()=>sessionId,
    sessionChanged,
    broadcastSwitch:id=>channel?.postMessage(id),
    movement: () => (inWorld() || current?.state.world) ? getInput()?.movement : null,
    baseline: () => current,
    headers: base => ({'X-Ashwood-Inline-Snapshot':'1','X-Ashwood-Epoch':String(epoch),
      ...(base?.generation!=null?{'X-Ashwood-Generation':String(base.generation)}:{}),
      ...(base?.order!=null?{'X-Ashwood-Base':String(base.order)}:{}),
      'X-Ashwood-Profile-Version':String(profileVersion),'X-Ashwood-Research-Version':String(researchVersion)}),
    apply: (data,base) => {
      if(closed || actionConnection!==binding || !acceptGeneration(data,Boolean(data?._delta),base) || changedSnapshot(data) || data._order<=lastOrder)return;
      applyHttpSnapshot(data,base);
    },
  };
  actionConnection=binding;
  let lastRequestAt=-Infinity,lastStreamAt=-Infinity,streamRetryAt=-Infinity;
  let nextFallbackAt=-Infinity;
  // 两个可见窗口共用同一条服务端流。让位的窗口只在重新操作或流空闲后接回。
  function reclaimStream(){standby=false;}
  const claimEvents=['focus','pointerdown','keydown'];
  for(const event of claimEvents)globalThis.addEventListener?.(event,reclaimStream);

  function closeStream(){
    if(!stream)return;
    const active=stream;stream=null;
    try{active.close();}catch{}
  }

  function sessionChanged(){
    if(closed)return;
    // 切档时一起丢弃旧流、延迟绘制和移动预测，再由页面拉取完整快照。
    closed=true;connected=false;closeStream();pending=[];lateEffects=[];flush();invalidateBaseline();
    if(mode==='local') { localTransport.discard(); void stopLocal({ leavingPage:true }); }
    inputController?.abort();channel?.close();status(false);
    globalThis.location?.reload();
  }

  function changedSnapshot(data){
    if(!sessionId||!data.sessionId||data.sessionId===sessionId)return false;
    sessionChanged();return true;
  }

  function bindSession(id){
    sessionId=id;
    if(globalThis.window?.BroadcastChannel){
      channel=new window.BroadcastChannel('ashwood.session');
      channel.onmessage=({data})=>{if(data!==sessionId)void api.poll({force:true});};
    }
    // 冻结的页面在卸载时直接发这两个 Beacon；Beacon 只能通过 URL 携带指纹。
    const nav=globalThis.window?.navigator, original=nav?.sendBeacon;
    if(original){
      const bound=(url,body)=>original.call(nav,
        url==='/api/save'||url==='/api/input'?url+'?sessionId='+encodeURIComponent(id):url,body);
      nav.sendBeacon=bound;
      restoreBeacons=()=>{if(nav.sendBeacon===bound)nav.sendBeacon=original;};
    }
  }

  function cursor(base){
    return `since=${epoch}&researchVersion=${researchVersion}&profileVersion=${profileVersion}&delta=1`
      +(base?.order!=null?'&base='+base.order:'')+(base?.generation!=null?'&generation='+base.generation:'')
      +(sessionId?'&sessionId='+encodeURIComponent(sessionId):'');
  }

  /** 同时保留帧和解码基线的代次，供各通道共用的投递入口核验。 */
  function decode(data,base){
    const {_order:order,_base,_delta,_generation,...raw}=data;
    if(_delta && (!base || _base!==base.order))throw Error('快照增量不连续');
    const frame=_delta?applySnapshotChanges(base.frame,_delta):raw;
    const generation=_generation??data.generation??base?.generation;
    const state=mergeSnapshot(generation===base?.generation?base?.state:null,frame);
    return {frame,state,order,generation,baseGeneration:base?.generation??null,
      fromDelta:Boolean(_delta),hasGeneration:_generation!=null||data.generation!=null};
  }

  function invalidateBaseline(){
    current=null;
    lateEffects=[];
    epoch=researchVersion=profileVersion=-1;
    nextFallbackAt=-Infinity;
  }

  function applyHttpSnapshot(data,base){
    let next;
    try{next=decode(data,base);}
    catch{
      // 动作可能已经落盘。只重取状态，避免重发动作。
      closeStream();invalidateBaseline();return;
    }
    applySnapshot(next);
  }

  /** 合并待绘帧；单独补发迟到特效时也从权威状态创建显示副本。 */
  function flush(){
    if(animationFrame!==null)globalThis.cancelAnimationFrame?.(animationFrame);
    animationFrame=null;
    if(!pending.length){
      if(lateEffects.length&&current?.state)receive(toDisplaySnapshot(current.state,{_lateEffects:lateEffects.splice(0)}));
      return;
    }
    const latest=pending.pop(), history=pending, late=lateEffects.length?lateEffects.splice(0):null;
    pending=[];
    // 预测器只改显示副本。中间帧留给远端轨迹和一次性特效，HUD 每帧只绘制末态。
    receive(toDisplaySnapshot(latest,{...(history.length?{_motionHistory:history}:{}),...(late?{_lateEffects:late}:{})}));
  }

  function sameVfxScope(a,b){
    return a?.location==='world'&&b?.location==='world'&&combatScope(a)===combatScope(b)&&!a.world?.paused&&!b.world?.paused;
  }

  /** 在比较序号或补发特效前丢弃退役帧；全量接管不依赖旧基线。 */
  function applySnapshot(next,fromStream=false){
    if (closed) return;
    if((next.hasGeneration||next.fromDelta)&&!acceptGeneration(next,next.fromDelta,
      next.fromDelta?{generation:next.baseGeneration}:null))return;
    const prev=current?.state, state=next.state;
    if(changedSnapshot(state))return;
    if(mode==='server'&&state.sessionId&&!sessionId)bindSession(state.sessionId);
    if (Number.isFinite(next.order)) {
      if (next.order<=lastOrder) {
        if(fromStream&&prev&&next.generation===current?.generation&&sameVfxScope(prev,state)&&state.combat?.effects?.length){
          lateEffects.push({time:state.time,world:state.world,combat:{effects:state.combat.effects}});
          if(lateEffects.length>24)lateEffects.shift();
          if(!pending.length){
            if(!globalThis.document?.hidden&&typeof globalThis.requestAnimationFrame==='function')animationFrame??=globalThis.requestAnimationFrame(flush);
            else flush();
          }
        }
        return;
      }
      lastOrder=next.order;
    } else if (prev && (state.epoch<epoch || state.epoch===epoch && state.time<prev.time)) return;
    const recovering=!connected;
    const boundary=!prev || prev.location!==state.location || prev.world?.id!==state.world?.id ||
      prev.mission?.runId!==state.mission?.runId || prev.mission?.roomIndex!==state.mission?.roomIndex ||
      prev.mission?.floor!==state.mission?.floor || prev.world?.paused!==state.world?.paused ||
      prev.movement?.epoch!==state.movement?.epoch || prev.movement?.session!==state.movement?.session || state.time<prev.time;
    if(boundary){lateEffects=[];flush();}
    current=next;
    epoch=state.epoch;researchVersion=state.researchVersion??-1;profileVersion=state.profileVersion??-1;
    connected=true;
    if(recovering)status(true);
    pending.push(state);
    if(fromStream && state.world && !boundary && !state.world.paused && !globalThis.document?.hidden &&
        typeof globalThis.requestAnimationFrame==='function'){
      animationFrame??=globalThis.requestAnimationFrame(flush);
    }else flush();
    if(recovering&&inputDirty&&!inputController)void sendInput();
  }

  function onLocalSnapshot(frame){
    if(closed||mode!=='local')return;
    // Worker 推帧与动作回包各自跟踪基线，可独立按序解码。
    localBaseline=decode(frame,localBaseline);
    applySnapshot(localBaseline,true);
  }

  /** 仅从单机便携评审状态安全提取开局预设，公网多用户会话绝不自动跳级。 */
  function extractStartPreset(status) {
    if (!status || status.multiuser !== false || status.portableReview !== true || (typeof status.sessionId === 'string' && status.sessionId)) {
      return {};
    }
    const preset = status.startPreset;
    if (!preset || typeof preset !== 'object') return {};
    const out = {};
    if (Number.isInteger(preset.startTier) && preset.startTier >= 0 && preset.startTier <= 4) {
      out.startTier = preset.startTier;
    }
    if (Number.isInteger(preset.startSalvage) && preset.startSalvage >= 0) {
      out.startSalvage = preset.startSalvage;
    }
    return out;
  }

  /** 命名空间仅在首次启动时选定，故障重启沿用同一归属。 */
  async function resolveLocalIdentity() {
    if(staticToyMode)return {namespace:namespace ?? 'toy',cloudUnavailable:true};
    if(namespace != null) return { namespace };
    try {
      const response=await fetch('/api/session/status',{cache:'no-store',signal:signalTimeout(requestTimeoutMs)});
      if(response.ok) {
        const body=await response.json();
        const id=body?.sessionId;
        if(typeof id==='string' && id) {
          remoteSessionId=id;
          return { namespace:'session:'+id, sessionId:id, legacyFallbackNamespace:'default' };
        }
        return { namespace:'default', ...extractStartPreset(body) };
      } else if(response.status!==404) throw new Error('会话服务暂不可用');
      return { namespace:'default' };
    } catch {
      return { namespace:'default', cloudUnavailable:true };
    }
  }

  function windowEvent(name,detail) {
    const win=globalThis.window, Event=win?.CustomEvent??globalThis.CustomEvent;
    if(Event && win?.dispatchEvent) win.dispatchEvent(new Event(name,{detail}));
  }

  function showArchiveNotice(type,message,detail) {
    const changed=archiveNotice!==message;
    archiveNotice=message;
    if(changed && current) receive(toDisplaySnapshot(current.state,{message}));
    windowEvent('ashwood:'+type,detail);
  }

  function onArchiveEvent(event) {
    if(closed || mode!=='local')return;
    if(event.type==='archive-saved') {
      archiveChannel?.postMessage({type:'saved',namespace:localIdentity.namespace,rev:event.rev});
    } else if(event.type==='archive-conflict') {
      archiveLocked=true;
      showArchiveNotice(event.type,'本地存档已在其他窗口更新，请刷新页面后继续。',event);
    } else {
      showArchiveNotice(event.type,'当前进度仅保存在内存中，关闭页面后会丢失。',event);
    }
  }

  function openArchiveChannel() {
    const Channel=globalThis.window?.BroadcastChannel;
    if(!Channel || archiveChannel)return;
    // 部分隐私环境禁止广播，仍由 IndexedDB 事务校验并发写入。
    try { archiveChannel=new Channel('ashwood.local-archive'); }
    catch { return; }
    if(localIdentity.sessionId){
      channel=new Channel('ashwood.session');
      channel.onmessage=({data})=>{if(data!==localIdentity.sessionId)sessionChanged();};
    }
    archiveChannel.onmessage=({data})=>{
      if(closed || mode!=='local')return;
      if(data?.type==='switch' && data.sessionId!==localIdentity.sessionId) {
        sessionChanged();
        return;
      }
      if(data?.namespace!==localIdentity.namespace || !connected)return;
      if(data.type==='saved')void localTransport.observeRevision(data.rev).catch(()=>{});
      if(data.type==='open' && !archiveLocked){
        if(current)receive(toDisplaySnapshot(current.state,{message:'另一个窗口已打开此存档。'}));
        windowEvent('ashwood:archive-open',data);
      }
    };
  }

  function startLocal(){
    const transport=localTransport;
    return localStart??=(async()=>{
      localIdentity=await (identityRead??=resolveLocalIdentity());
      if(closed||mode!=='local'||transport!==localTransport)return;
      openArchiveChannel();
      const {state,generation}=await transport.start(localIdentity);
      if(closed||mode!=='local'||transport!==localTransport)return;
      pendingReservations=state.pendingReservationIds??[];
      blueprintReceipts=state.blueprintReceipts??[];
      lastRemoteResearchVersion=state.lastResearchVersion??-1;
      const next=decode({...state,_generation:state._generation??generation},null);
      localBaseline??=next;
      applySnapshot(next);
      if(archiveNotice)receive(toDisplaySnapshot(next.state,{message:archiveNotice}));
      archiveChannel?.postMessage({type:'open',namespace:localIdentity.namespace});
      if(pendingReservations.length||blueprintReceipts.length||state.pendingBlueprintWorlds?.length){
        void refreshRemote().catch(()=>{});
      }
    })();
  }

  async function pollLocal(options){
    if(connected&&!options?.force)return;
    const started=Boolean(localStart);
    try{await startLocal();}
    catch{return fallbackPoll;}
    if(!started||!options?.force||closed||mode!=='local')return;
    const base=current;
    try{
      const state=await localTransport.getState({since:epoch,profileVersion,researchVersion,
        base:base?.order,generation:base?.generation});
      binding.apply(state,base);
    }catch{
      // fatal 由传输层接管，单次拉取失败则继续接收 Worker 推帧。
      return fallbackPoll;
    }
  }

  function remoteBusy(){
    const {research,blueprintForge}=remoteMeta;
    const active=status=>status==='running'||status==='queued';
    const researching=research?.jobs?research.jobs.some(job=>active(job.status)):active(research?.status);
    return researching||pendingReservations.some(id=>!submitting.has(id))||blueprintReceipts.length>0
      ||blueprintForge?.readyCount>0||blueprintForge?.leasedCount>0||
      active(blueprintForge?.status)||blueprintForge?.status==='forging';
  }

  function updateRemotePolling(){
    if(staticToyMode||closed||mode!=='local'||!remoteBusy()){
      clearTimeout(remoteTimer);remoteTimer=null;
    }else if(remoteTimer===null&&!remoteRead){
      remoteTimer=setTimeout(()=>{
        remoteTimer=null;
        void refreshRemote().catch(()=>{});
      },remotePollMs);
    }
  }

  function drainRemoteBlueprints(){
    if(staticToyMode)return Promise.resolve();
    if(blueprintConsumeLoop)return blueprintConsumeLoop;
    const loop=(async()=>{
      while(!closed&&mode==='local'&&(blueprintReceipts.length||(remoteMeta.blueprintForge?.readyCount??0)>0)){
        const id=remoteSessionId,ackDeliveryId=blueprintReceipts[0];
        const response=await fetch('/api/blueprint-consume',{method:'POST',headers:{'Content-Type':'application/json',
          ...(id?{'X-Ashwood-Session':id}:{})},body:JSON.stringify(ackDeliveryId?{ackDeliveryId}:{lease:true}),
          signal:signalTimeout(requestTimeoutMs)});
        if(response.status===409){
          if(localIdentity?.sessionId){sessionChanged();break;}
          if(id===remoteSessionId)remoteSessionId=null;
          if(!blueprintRetry){
            blueprintRetry=true;
            invalidateRemoteRead();
            blueprintConsumeLoop=null;
            void refreshRemote().catch(()=>{});
          }
          break;
        }
        if(!response.ok)break;
        blueprintRetry=false;
        const body=await response.json();
        if(closed||mode!=='local')break;
        if(localIdentity?.sessionId&&body.sessionId&&body.sessionId!==localIdentity.sessionId){sessionChanged();break;}
        remoteSessionId=body.sessionId??remoteSessionId;
        if(Object.hasOwn(body,'blueprintForge'))remoteMeta.blueprintForge=body.blueprintForge??idleForge;
        if(!ackDeliveryId&&!body.blueprint)break;
        const change=ackDeliveryId?{ackedDeliveryId:ackDeliveryId}:{delivery:{deliveryId:body.deliveryId,blueprint:body.blueprint}};
        const saved=await localTransport.syncRemote({...change,remoteMeta:{blueprintForge:remoteMeta.blueprintForge}});
        if(!saved.persisted)throw new Error('蓝图交付尚未写入本地存档');
        blueprintReceipts=saved.blueprintReceipts;
      }
    })().finally(()=>{
      if(blueprintConsumeLoop===loop)blueprintConsumeLoop=null;
      updateRemotePolling();
    });
    blueprintConsumeLoop=loop;
    return loop;
  }

  async function syncRemoteState(response,adoption,{full=false,eligibleIds}={}){
    const updates={};
    const stale=(Number.isSafeInteger(response.researchVersion)?response.researchVersion:-1)<lastRemoteResearchVersion;
    if(!stale){
      if(response.research)updates.research=response.research;
      if(Number.isSafeInteger(response.researchVersion)){
        lastRemoteResearchVersion=response.researchVersion;
        updates.researchVersion=response.researchVersion;
      }
    }
    if(Object.hasOwn(response,'blueprintForge'))updates.blueprintForge=response.blueprintForge??idleForge;
    Object.assign(remoteMeta,updates);
    if(Object.keys(updates).length||(adoption?.candidate&&!stale)){
      const result=await localTransport.syncRemote({remoteMeta:updates,researchFull:full,eligibleIds,
        ...(!stale&&adoption?.candidate?adoption:{})});
      acceptReservations(result.pendingReservationIds);
      if(!stale&&adoption?.candidate?.id)syncedCandidateIds.add(adoption.candidate.id);
    }
    updateRemotePolling();
    if(closed||mode!=='local')return;
    for(const job of updates.research?.jobs??[]){
      const {candidate}=job;
      if(job.status!=='ready'||!candidate?.source||!candidate.id||syncedCandidateIds.has(candidate.id))continue;
      syncedCandidateIds.add(candidate.id);
      const reservationId=job.clientReservationId||job.reservationId||job.id;
      try{await localTransport.syncRemote({candidate,reservationId,remoteMeta:{researchVersion:updates.researchVersion}});}
      catch(error){syncedCandidateIds.delete(candidate.id);throw error;}
      if(closed||mode!=='local')return;
    }
    if(blueprintReceipts.length||(remoteMeta.blueprintForge?.readyCount??0)>0)await drainRemoteBlueprints();
  }

  function invalidateRemoteRead(){
    remoteRevision++;
    const read=remoteRead;remoteRead=null;
    read?.controller.abort();
  }

  function refreshRemote(){
    if(staticToyMode)return Promise.resolve();
    if(remoteRead)return remoteRead.promise;
    const controller=new AbortController(),revision=remoteRevision;
    const read={controller};remoteRead=read;
    const active=()=>!closed&&mode==='local'&&revision===remoteRevision;
    const eligibleIds=pendingReservations.filter(id=>!submitting.has(id));
    const request=id=>fetch('/api/state',{cache:'no-store',signal:signalAny([controller.signal,signalTimeout(requestTimeoutMs)]),
      headers:{'X-Ashwood-Local-Sim':'1',...(id?{'X-Ashwood-Session':id}:{})}});
    read.promise=(async()=>{
      let response=await request(remoteSessionId);
      if(!active())return;
      if(response.status===409 && localIdentity?.sessionId){sessionChanged();return;}
      if(response.status===409&&remoteSessionId){
        remoteSessionId=null;
        response=await request(null);
      }
      if(!response.ok)throw new Error('云端状态暂不可用');
      const body=await response.json();
      if(!active())return;
      remoteSessionId=body.sessionId??remoteSessionId;
      if(localIdentity?.sessionId && remoteSessionId!==localIdentity.sessionId){sessionChanged();return;}
      await syncRemoteState(body,null,{full:body.researchFull===true,eligibleIds});
    })().finally(()=>{
      if(remoteRead===read){remoteRead=null;updateRemotePolling();}
    });
    return read.promise;
  }

  async function postRemote(action,data,extraHeaders,signal,retryKey){
    if(staticToyMode)throw new Error('当前离线版仅支持预置法术库切换');
    if(action==='session/switch'){
      switching=true;
      try {
        const result=await localTransport.flushSave();
        if(!result.persisted)throw new Error('当前存档尚未落盘，无法安全切换');
        const {response,body}=await postJson(action,data,{...extraHeaders,...(remoteSessionId?{'X-Ashwood-Session':remoteSessionId}:{})},signal);
        if(!response.ok || !body.sessionId)throw new Error(body.error || '切换存档失败');
        archiveChannel?.postMessage({type:'switch',sessionId:body.sessionId});
        const Channel=globalThis.window?.BroadcastChannel;
        if(channel)channel.postMessage(body.sessionId);
        else if(Channel){
          const sessions=new Channel('ashwood.session');
          sessions.postMessage(body.sessionId);
          sessions.close();
        }
        sessionChanged();
        return body;
      } finally {switching=false;}
    }
    let payload=data,requestHeaders=extraHeaders,reservationId;
    if(action==='research'||action==='research-resume'){
      const retryId=data.reservationId??retryReservations.get(retryKey);
      let prepData={...data,action,reservationId:retryId};
      if(action==='research-resume'){
        const jobs=remoteMeta.research?.jobs??[];
        const target=data.jobId?jobs.find(job=>job.id===data.jobId):jobs.findLast(job=>job.generationId&&job.status!=='ready');
        // 服务端独占磁盘上已验证的试演成果，只有它能确认免费续作。
        const {response:check,body:info}=await postJson('research-resume-check',{...data,localSim:{tier:current?.state.profile?.tier??0}},
          {...extraHeaders,...(remoteSessionId?{'X-Ashwood-Session':remoteSessionId}:{})},signal);
        if(!check.ok)throw new Error(info.error);
        prepData={...prepData,mode:info.mode??target?.mode,verified:info.verified,label:target?.request??data.feedback};
        payload={...data,jobId:info.jobId,verifiedOnly:info.verified};
      }
      const prep=await localTransport.prepareResearch(prepData);
      payload={...payload,localSim:{tier:prep.tier,...(prep.previous?{previous:prep.previous}:{}),
        ...(prep.secondary?{secondary:prep.secondary}:{})}};
      if(prep.needReserve||(!prepData.verified&&retryId)){
        reservationId=retryId??crypto.randomUUID();
        submitting.add(reservationId);
        try{await localTransport.reserveResearch({mode:prep.mode,label:prep.label,reservationId});}
        catch(error){submitting.delete(reservationId);throw error;}
        retryReservations.set(retryKey,reservationId);
        payload.reservationId=reservationId;
        if(!pendingReservations.includes(reservationId))pendingReservations.push(reservationId);
      }
    }else if(REMOTE_AI_SYNC_ACTIONS.has(action)){
      requestHeaders={'X-Ashwood-Local-Sim':'1',...extraHeaders};
    }
    // 远端采纳可能从响应的任务列表中移除候选项，先保留请求发出时的候选法术。
    const targetJob=action==='research-adopt'?remoteMeta.research?.jobs?.find(job=>job.id===data.jobId):null;
    const id=remoteSessionId;
    let response,body;
    try{
      ({response,body}=await postJson(action,payload,{...requestHeaders,...(id?{'X-Ashwood-Session':id}:{})},signal));
      if(reservationId&&response.status>=400&&response.status<500&&response.status!==408){
        retryReservations.delete(retryKey);
        const result=await localTransport.syncRemote({refundReservationId:reservationId});
        acceptReservations(result.pendingReservationIds);
      }
    }finally{
      if(reservationId){submitting.delete(reservationId);updateRemotePolling();}
    }
    if(response.status===409&&!closed&&mode==='local'){
      if(localIdentity?.sessionId)sessionChanged();
      else if(id===remoteSessionId&&id){remoteSessionId=null;invalidateRemoteRead();}
      if(!closed)await refreshRemote().catch(()=>{});
    }
    if(!response.ok)throw Object.assign(new Error(body.error),{status:response.status});
    if(reservationId)retryReservations.delete(retryKey);
    if(closed||mode!=='local')return body;
    if(localIdentity?.sessionId && body.sessionId && body.sessionId!==localIdentity.sessionId){sessionChanged();throw new Error('当前页面所属存档已切换');}
    remoteSessionId=body.sessionId??remoteSessionId;
    if(REMOTE_AI_SYNC_ACTIONS.has(action)){
      invalidateRemoteRead();
      const adoptedJob=body.research?.jobs?.find(job=>job.id===data.jobId)??targetJob;
      const candidate=action==='research-adopt'?(body.candidate??adoptedJob?.candidate):null;
      // 锻造 POST 的旧协议只返回研究状态，补取一帧以启动锻造进度轮询。
      const needsForgeState=action==='forge-blueprint'&&!Object.hasOwn(body,'blueprintForge');
      const responseMeta=needsForgeState?{...body,blueprintForge:{...remoteMeta.blueprintForge,status:'forging',prompt:data.prompt}}:body;
      await syncRemoteState(responseMeta,{candidate,slot:data.slot,reservationId:adoptedJob?.clientReservationId||adoptedJob?.reservationId||adoptedJob?.id||data.jobId});
      if(needsForgeState&&!closed&&mode==='local'){
        await refreshRemote().catch(()=>{});
      }
    }
    return body;
  }

  async function postLocal(action,data,extraHeaders,signal){
    if(staticToyMode&&!LOCAL_ACTIONS.has(action))return postRemote(action,data,extraHeaders,signal);
    if(!localStart||!connected)await startLocal();
    if(closed||mode!=='local')throw new Error('本地模拟未运行');
    if(archiveLocked)throw new Error('本地存档已在其他窗口更新，请刷新页面后继续');
    if(switching)throw new Error('正在切换存档');
    if(localIdentity?.cloudUnavailable && !LOCAL_ACTIONS.has(action)){
      const identity=await resolveLocalIdentity();
      if(identity.sessionId){sessionChanged();throw new Error('已恢复云端会话，请刷新页面后继续');}
      if(identity.cloudUnavailable)throw new Error('云端会话暂不可用');
      localIdentity=identity;
    }
    if(action==='research'||action==='research-resume'){
      // 同一页面的重复点击共享正在提交的预留及响应。
      const key=JSON.stringify([action,data]);
      if(researchRequests.has(key))return researchRequests.get(key);
      const request=postRemote(action,data,extraHeaders,signal,key).finally(()=>researchRequests.delete(key));
      researchRequests.set(key,request);
      return request;
    }
    if(!LOCAL_ACTIONS.has(action))return postRemote(action,data,extraHeaders,signal);
    signal?.throwIfAborted();
    if((action==='activate'||action==='cast')&&!Object.hasOwn(data,'movement')){
      const movement=binding.movement();
      if(movement)data={...data,movement};
    }
    if(['activate','attack','cast'].includes(action)){
      const ready=data.movement?.prepareAction?.(action,data);
      if(ready)await ready;
    }
    const base=binding.baseline();
    const meta=inlineActions.has(action)?{inline:true,epoch,baseOrder:base?.order,generation:base?.generation,profileVersion,researchVersion}:undefined;
    const body=await localTransport.action(action,data,meta,{signal});
    if(body._snapshot){binding.apply(body._snapshot,base);delete body._snapshot;}
    if(action==='create'&&body.ok&&body.worldId&&!closed&&mode==='local'){
      const prompt=typeof data?.blueprintPrompt==='string'?data.blueprintPrompt.trim():'';
      if(prompt){
        if(!body.persisted)return body;
        void postRemote('forge-blueprint',{prompt,blueprintTargetId:body.blueprintTargetId}).catch(async error=>{
          if(error.status>=400&&error.status<500&&error.status!==408){
            await localTransport.syncRemote({removeBlueprintWorld:body.blueprintTargetId});
          }
        }).catch(()=>{});
      }
    }
    if(action==='equip'&&body.ok&&!closed&&mode==='local'){
      const job=remoteMeta.research?.jobs?.find(job=>job.status==='ready'&&job.candidate?.id===data.id);
      if(job&&!dismissingJobs.has(job.id)){
        dismissingJobs.add(job.id);
        void postRemote('research-dismiss',{jobId:job.id}).catch(()=>{}).finally(()=>dismissingJobs.delete(job.id));
      }
    }
    return body;
  }

  function installLocalHooks(){
    const win=globalThis.window,nav=win?.navigator??globalThis.navigator;
    const original=nav?.sendBeacon;
    const useTransport=async run=>{
      if(closed||mode!=='local')throw new Error('本地模拟未运行');
      if(!connected)await startLocal();
      if(closed||mode!=='local')throw new Error('本地模拟未运行');
      return run(localTransport);
    };
    const debug={get mode(){return mode;},
      exportArchive:()=>useTransport(transport=>transport.exportArchive()),
      exportBackup:()=>useTransport(transport=>transport.exportBackup()),
      importBackup:bundle=>useTransport(transport=>transport.importBackup(bundle)),
      flushSave:()=>useTransport(transport=>transport.flushSave()),
    };
    if(win)win.__ashwoodLocalSim=debug;
    let suspendSave;
    const flushOnSuspend=()=>{
      if (!connected || archiveLocked || suspendSave) return;
      suspendSave=localTransport.flushSave().catch(()=>{}).finally(()=>{suspendSave=null;});
    };
    const beacon=(url,body)=>{
      if(url==='/api/save'){flushOnSuspend();return true;}
      if(url==='/api/input'){
        void (async()=>{
          const text=typeof body?.text==='function'?await body.text():String(body??'{}');
          await postLocal('input',JSON.parse(text));
        })().catch(()=>{});
        return true;
      }
      return original.call(nav,url,body);
    };
    if(typeof original==='function')nav.sendBeacon=beacon;
    const doc=globalThis.document;
    const onHidden=()=>{
      if(doc.hidden || doc.visibilityState==='hidden')flushOnSuspend();
    };
    const onPageHide=()=>flushOnSuspend();
    doc?.addEventListener?.('visibilitychange',onHidden);
    win?.addEventListener?.('pagehide',onPageHide);
    removeLocalHooks=({leavingPage=false}={})=>{
      doc?.removeEventListener?.('visibilitychange',onHidden);
      win?.removeEventListener?.('pagehide',onPageHide);
      archiveChannel?.close();archiveChannel=null;
      channel?.close();channel=null;
      if(win?.__ashwoodLocalSim===debug)delete win.__ashwoodLocalSim;
      // 切档重载期间拦住旧页面的离页信标，避免新 Cookie 收到旧输入。
      if(!leavingPage && nav?.sendBeacon===beacon)nav.sendBeacon=original;
    };
  }

  function stopLocal(options){
    clearTimeout(remoteTimer);remoteTimer=null;invalidateRemoteRead();
    removeLocalHooks?.(options);
    localBaseline=null;remoteSessionId=null;
    return localTransport.stop();
  }

  /** 运行中断后用已提交的本地档重建一次，重启失败才切到服务端。 */
  function workerFailed(error){
    if(mode!=='local'||closed)return;
    if(!configSettled){
      fallbackPoll=readPublicConfig().then(()=>workerFailed(error));
      return;
    }
    const runtime=connected || restartUsed;
    const retry=connected && !restartUsed && !archiveLocked;
    connected=false;
    inputController?.abort();inputController=null;inputDirty=false;
    pending=[];lateEffects=[];flush();invalidateBaseline();
    localBaseline=null;lastOrder=-1;lastGeneration=null;retiredGenerations.clear();
    if(retry){
      restartUsed=true;
      localStart=null;
      localTransport=makeTransport();
      void startLocal().catch(()=>{});
      return;
    }
    const reason=runtime?'worker-runtime':'worker-init';
    if(staticToyMode || serverSimDisabled){
      status(false);
      onModeChange('local',{reason,error,staticToyMode});
      return;
    }
    mode='server';
    void stopLocal();
    if(localIdentity?.sessionId && !sessionId)bindSession(localIdentity.sessionId);
    windowEvent('ashwood:sim-mode',{mode,reason});
    try{onModeChange(mode,{reason,error});}
    finally{fallbackPoll=api.poll({force:true});}
    return fallbackPoll;
  }

  function makeTransport(){
    return createLocalSimTransport({WorkerImpl:LocalWorker,workerUrl,namespace,startTier,startSalvage,emptyLibrary,
      initTimeoutMs,remoteMeta,onSnapshot:onLocalSnapshot,onArchiveEvent,onFatal:workerFailed});
  }

  function openStream(){
    const EventSrc=EventSourceImpl??globalThis.EventSource;
    if(typeof EventSrc!=='function'||stream||standby||Date.now()<streamRetryAt)return;
    if(typeof document!=='undefined'&&document.hidden)return;
    let baseline=current;
    const es=new EventSrc('/api/stream?'+cursor(baseline));
    stream=es;
    lastStreamAt=Date.now();
    es.addEventListener?.('heartbeat',()=>{if(stream===es){lastStreamAt=Date.now();failures=0;}});
    es.addEventListener?.('superseded',()=>{
      if(stream!==es)return;
      closeStream();standby=true;failures=0;nextFallbackAt=-Infinity;
    });
    es.onmessage=ev=>{
      if(stream!==es)return;
      lastStreamAt=Date.now();
      try {
        // 即使 POST 已先到，SSE 仍须按流内顺序解码每包。
        const data=JSON.parse(ev.data);
        // 已退役基线无需重同步，也不能让异代增量挤掉本流可用的解码基线。
        if(data._delta&&!acceptGeneration(data,true,baseline))return;
        baseline=decode(data,baseline);
      } catch {
        invalidateBaseline();
        es.onerror();
        return;
      }
      failures=0;
      applySnapshot(baseline,true);
    };
    es.onerror=()=>{
      if(stream!==es)return;
      closeStream();
      lastStreamAt=-Infinity;
      nextFallbackAt=-Infinity;
      streamRetryAt=Date.now()+[350,750,1500,3000][Math.min(failures++,3)];
    };
  }

  /** 合并飞行期间的变化，每次发送都从预测器重新读取尚未确认的指令。 */
  async function sendInput(){
    if(closed||!connected||!inWorld())return;
    if(inputController){inputDirty=true;return;}
    const controller=new AbortController();
    inputController=controller;
    inputDirty=false;
    const timer=setTimeout(()=>controller.abort(),requestTimeoutMs);
    let payload=null;
    try{
      payload=getInput();
      const result=await (mode==='local'?postLocal('input',payload,{},controller.signal):post('input',payload,{}, {signal:controller.signal}));
      if(!controller.signal.aborted){inputFailures=0;inputResult(result,payload.movement);}
    }catch{
      // 连续单向发送失败并积压未确认移动指令时重置操控流，防止长期积压弹回。
      if(++inputFailures>=3&&payload?.movement?.recover?.())inputFailures=0;
    }finally{
      clearTimeout(timer);
      if(inputController===controller){
        // 即使没有新按键，被中止的请求也要用最新确认状态重新组包。
        if(controller.signal.aborted)inputDirty=true;
        inputController=null;
        if(inputDirty)void sendInput();
      }
    }
  }

  const api = {
    get connected(){return connected;},
    get mode(){return mode;},
    get activeTransport(){return mode==='local'&&!closed?localTransport:null;},
    sendInput,
    close(){
      closed=true;if(actionConnection===binding)actionConnection=null;
      for(const event of claimEvents)globalThis.removeEventListener?.(event,reclaimStream);
      closeStream();pending=[];flush();inputController?.abort();channel?.close();restoreBeacons?.();
      if(mode==='local')return stopLocal();
    },
    async poll(options={}){
      if(closed)return;
      if(!configSettled && mode==='server'){
        await readPublicConfig();
        if(closed)return;
        if(serverSimDisabled && mode==='server'){
          mode='local';
          localTransport=makeTransport();
          installLocalHooks();
        }
      }else if(needsConfig && !configRead)void readPublicConfig();
      if(mode==='local')return pollLocal(options);
      const hidden=typeof document!=='undefined'&&document.hidden;
      if(hidden){
        closeStream();
        if(!options?.force&&Date.now()-lastRequestAt<1000)return;
      }else if(stream&&!options?.force&&Date.now()-lastStreamAt<2500&&(!sessionId||Date.now()-lastRequestAt<5000)){
        return;
      }else if(stream&&Date.now()-lastStreamAt>=2500){
        stream.onerror();
      }else if(!stream&&current&&connected&&Date.now()>=streamRetryAt){
        openStream();
        if(stream&&!options?.force)return;
      }
      // 退避期间至多每 200ms 取一次增量，重连截止时间独立于 HTTP 的节流。
      if(!stream&&(failures||standby)&&!options?.force&&Date.now()<nextFallbackAt)return;
      if(networkBusy)return;networkBusy=true;
      if(!stream&&(failures||standby))nextFallbackAt=Date.now()+200;
      const orderAtRequest=lastOrder;
      lastRequestAt=Date.now();
      try{
        const base=current;
        const r=await fetch('/api/state?'+cursor(base)+(standby?'&standby=1':''),{cache:'no-store',signal:signalTimeout(requestTimeoutMs)});
        if(r.status===409&&sessionId){sessionChanged();return;}
        if(!r.ok)throw new Error('服务暂不可用');
        const next=await r.json();
        // 飞行中的轮询可能跨过服务重启，必须按请求发出时的基线判定。
        if(!acceptGeneration(next,Boolean(next?._delta),base)||changedSnapshot(next))return;
        if(standby&&r.headers?.get('X-Ashwood-Stream-Available')==='1')standby=false;
        if(!Number.isFinite(next._order)||next._order>lastOrder)applyHttpSnapshot(next,base);
        if(!closed&&!hidden&&current)openStream();
      }catch(e){
        if(closed||lastOrder>orderAtRequest)return;
        closeStream();
        connected=false;
        // 老服务器没有可验证的序号；现代通道在普通断线后继续使用已确认的游标。
        if(current?.order==null)invalidateBaseline();
        inputDirty=true;
        inputController?.abort();
        status(false);
      }
      finally{lastRequestAt=Date.now();networkBusy=false;}
    }
  };
  if(mode==='local'){
    localTransport=makeTransport();
    installLocalHooks();
  }
  return api;
}
