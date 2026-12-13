import { channel } from 'node:diagnostics_channel';
import { Readable } from 'node:stream';
import { spawn } from 'node:child_process';
import { createConnection, createServer } from 'node:net';
import { fileURLToPath } from 'node:url';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { GENERATOR_VERSION_V2, GENERATOR_VERSION_V3, GENERATOR_VERSION_V4 } from '../src/generator.mjs';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, openSync, closeSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { SessionHub } from '../src/session-hub.mjs';
import { GlobalDailyBudget } from '../src/job-ledger.mjs';
import { applySnapshotChanges, mergeSnapshot } from '../public/snapshot.mjs';

const args = import.meta.main ? process.argv.slice(2) : [];
/** 解析正整数压测参数。 */
function option(name, fallback) {
  const i = args.indexOf(name), value = i < 0 ? fallback : Number(args[i + 1]);
  assert.ok(Number.isInteger(value) && value > 0, `${name} requires a positive integer`);
  return value;
}
const dualSpells=args.includes('--dual-spells'),sse=args.includes('--sse');
const durationMs = option('--duration-ms', 600000), sessions = option('--sessions', 10);

/** 按正式 SSE 行协议解码，分别保存线上的增量基线和补齐静态字段后的状态。 */
export function createSseDecoder(startAt = performance.now()) {
  let event = '', baseFrame = null;
  const client = {
    lastOrder: null, state: null, lastSimTime: null, simTimeAdvance: 0,
    decodedFrames: 0, decodeErrors: 0, lastFrameAt: startAt, maxGapMs: 0,
    /** 控制事件和注释不推进序号，也不刷新有效帧到达时间。 */
    readLine(line, at = performance.now()) {
      if (!line) { event = ''; return; }
      if (line.startsWith('event:')) { event = line.slice(6).trim(); return; }
      if (!line.startsWith('data:') || (event && event !== 'message')) return;
      const json = line.slice(5).trim();
      if (!json) return;
      try {
        const {_order, _base, _delta, _generation, ...full} = JSON.parse(json);
        const delta = _delta !== undefined;
        if (delta && (!baseFrame || _base !== client.lastOrder)) {
          throw Error(`SSE 增量基线失配：收到 ${_base}，期望 ${client.lastOrder}`);
        }
        if (!Number.isSafeInteger(_order) || _order < 0 || (client.lastOrder !== null && _order <= client.lastOrder)) {
          throw Error(`SSE 帧序号无效：${_order}，上一帧 ${client.lastOrder}`);
        }
        if (delta && !Array.isArray(_delta)) throw Error('SSE 增量格式无效');
        const frame = delta ? applySnapshotChanges(baseFrame, _delta) : full;
        const state = mergeSnapshot(client.state, frame);
        if (!Number.isFinite(state.time)) throw Error('SSE 快照缺少模拟时间');
        // 返营或重进世界时模拟时钟可回退，只累计实际正向推进量。
        if (client.lastSimTime !== null) client.simTimeAdvance += Math.max(0, state.time - client.lastSimTime);
        client.maxGapMs = Math.max(client.maxGapMs, at - client.lastFrameAt);
        client.lastFrameAt = at;
        client.lastSimTime = state.time;
        client.lastOrder = _order;
        client.decodedFrames++;
        client.state = state;
        baseFrame = frame;
      } catch (error) {
        client.decodeErrors++;
        throw error;
      }
    },
  };
  return client;
}

/** 所有客户端用同一测量终点结算，即使读流提前结束也会计入尾段空窗。 */
export function evaluateSseMetrics(client, {endAt, durationMs, minFrames = durationMs >= 1000 ? 3 : 2,
  maxStreamGapMs = Math.max(800, Math.min(2000, durationMs * .6))}) {
  client.maxGapMs = Math.max(client.maxGapMs, endAt - client.lastFrameAt);
  if (client.streamError) throw client.streamError;
  assert.equal(client.decodeErrors, 0, 'SSE 解码出错');
  assert.ok(client.maxGapMs <= maxStreamGapMs, `SSE 停流空窗 ${client.maxGapMs} ms 超过 ${maxStreamGapMs} ms`);
  assert.ok(client.decodedFrames >= minFrames, `SSE 有效帧不足：${client.decodedFrames}/${minFrames}`);
  assert.ok(client.simTimeAdvance > 0, 'SSE 模拟时间未推进');
}

/** 到达间隔包含两拍之间的阻塞，单次回调耗时继续沿用原验收门槛。 */
export function evaluateServerTickMetrics({tickInterval}, {maxIntervalMs = 350, p95IntervalMs = 100} = {}) {
  assert.ok(tickInterval.samples > 0, 'tickInterval 缺少相邻两拍');
  assert.ok(tickInterval.max <= maxIntervalMs, `tickInterval.max ${tickInterval.max} ms 超过 ${maxIntervalMs} ms`);
  assert.ok(tickInterval.p95 <= p95IntervalMs, `tickInterval.p95 ${tickInterval.p95} ms 超过 ${p95IntervalMs} ms`);
}
/** 统一使用最近秩百分位；样本包括完整请求体传输与解析时间。 */
function latency(samples){
  assert.ok(samples.length);
  const sorted=[...samples].sort((a,b)=>a-b);
  const quantile=p=>+sorted[Math.ceil(sorted.length*p)-1].toFixed(3);
  return {samples:sorted.length,p50:quantile(.5),p95:quantile(.95),max:quantile(1)};
}
/** 记录压测进程的常驻内存，单位 MiB。 */
function rss(){return +(process.memoryUsage.rss()/1048576).toFixed(2);}

/** 按真实经过时间取分段样本，捕获热身扩容与后半程变化。 */
function memorySummary(memory){
  const first=memory[0],last=memory.at(-1),elapsed=last.at-first.at;
  const atFraction=f=>memory.find(sample=>sample.at>=first.at+elapsed*f)?.value??last.value;
  return {start:first.value,quarter:atFraction(.25),middle:atFraction(.5),threeQuarters:atFraction(.75),
    peak:memory.reduce((peak,s)=>Math.max(peak,s.value),first.value),end:last.value};
}

/** 独立进程使用正式 HTTP 服务；控制连接仅传递就绪信号和测试指标。 */
async function serve(){
  let measurement=null;
  const tickAll=SessionHub.prototype.tickAll;
  SessionHub.prototype.tickAll=function(dt){
    const before=performance.now();
    tickAll.call(this,dt);
    if(measurement){
      if(!sse)measurement.ticks.push(performance.now()-before);
      measurement.memory.push({at:performance.now(),value:rss()});
      if([...this.handles.values()].some(h=>h.faultCount||h.frozen))measurement.fault=true;
    }
  };
  channel('ashwood.runTick').subscribe(frame=>{
    if(!measurement)return;
    const at=performance.now();
    if(measurement.lastTickAt!==null)measurement.tickIntervals.push(at-measurement.lastTickAt);
    measurement.lastTickAt=at;
    if(!sse)return;
    measurement.ticks.push(frame.tick);
    measurement.sim.push(frame.simTick);
    measurement.push.push(frame.pushTick);
    measurement.minStreams=Math.min(measurement.minStreams,frame.streams);
  });
  const {server,stop}=await import('../server.mjs');
  if(!server.listening)await once(server,'listening');
  const socket=createConnection(option('--control',0),'127.0.0.1');
  await once(socket,'connect');
  socket.once('close',()=>void stop());
  const reply=value=>socket.write(JSON.stringify(value)+'\n');
  reply(server.address().port);
  createInterface({input:socket}).on('line',command=>{
    if(command==='stop'){socket.end();void stop();}
    if(command==='begin'){measurement={ticks:[],tickIntervals:[],lastTickAt:null,sim:[],push:[],minStreams:Infinity,memory:[{at:performance.now(),value:rss()}],fault:false};reply('started');}
    if(command==='end'){
      const {ticks,tickIntervals,sim,push,minStreams,memory,fault}=measurement;measurement=null;
      reply({tick:latency(ticks),tickInterval:tickIntervals.length?latency(tickIntervals):{samples:0},
        ...(sse?{simTick:latency(sim),pushTick:latency(push),minStreams}:{}),fault,rssMiB:memorySummary(memory)});
    }
  });
}

/** 在系统分配的回环端口并发执行浏览器轮询和输入，每个访客独立持有会话与版本号。 */
async function httpSoak(directory,version){
  mkdirSync(directory,{recursive:true});
  const control=createServer();
  control.listen(0,'127.0.0.1');await once(control,'listening');
  const connected=once(control,'connection',{signal:AbortSignal.timeout(15000)});
  const fd=openSync(join(directory,'server.log'),'w');
  let child,socket,exited;
  const controller=new AbortController(),streams=[];
  try{
    child=spawn(process.execPath,[fileURLToPath(import.meta.url),'--serve',...(sse?['--sse']:[]),'--control',String(control.address().port)],{
      windowsHide:true,stdio:['ignore',fd,fd],env:{...process.env,LAYERS_DATA_DIR:directory,ASHWOOD_USAGE_DIR:directory,LAYERS_PORT:'0',ASHWOOD_BIND:'127.0.0.1',
        ASHWOOD_MULTIUSER:'1',ASHWOOD_START_TIER:'4',ASHWOOD_MAX_ACTIVE:String(sessions),ASHWOOD_TRUST_PROXY:'1'}});
    exited=once(child,'exit');
    [socket]=await Promise.race([connected,exited.then(()=>{throw Error('isolated server exited before startup');})]);
    const replies=createInterface({input:socket})[Symbol.asyncIterator]();
    const receive=async()=>{
      const row=await replies.next();assert.ok(!row.done,'isolated server disconnected');return JSON.parse(row.value);
    };
    const base=`http://127.0.0.1:${await receive()}`;
    const clients=[],poll=[],input=[];
    for(let i=0;i<sessions;i++){
      const headers={origin:base,'content-type':'application/json','x-forwarded-for':`127.1.${i>>8}.${(i%250)+1}`};
      const status=await fetch(base+'/api/session/status',{headers});
      assert.equal(status.status,200);headers.cookie=status.headers.get('set-cookie').split(';')[0];await status.json();
      const request=async(path,data,timings)=>{
        const before=performance.now();
        const response=await fetch(base+'/api/'+path,{headers,method:data?'POST':'GET',body:data?JSON.stringify(data):undefined,signal:AbortSignal.timeout(10000)});
        const json=await response.json();assert.equal(response.status,200,JSON.stringify(json.error));
        if(timings)timings.push(performance.now()-before);
        return json;
      };
      await request('create',{id:'A',name:'soak',seed:`soak-${i}`,version});
      const initial=await request('state');
      assert.equal(initial.world.version,version);
      clients.push({headers,request,casts:[0,0],profileVersion:initial.profileVersion,skills:initial.combat.skills,epoch:initial.epoch,researchVersion:initial.researchVersion,movementEpoch:initial.movement.epoch,ack:0,seq:0,tabGen:0,respawns:0,recoverPromise:null});
    }
    // 持久世界长期压测期间访客可能阵亡暂停，按真实玩家返营重进流程恢复继续承压
    const recoverClient=client=>{
      client.recoverPromise ??= (async()=>{
        try{
          await client.request('camp',{});
          await client.request('enter',{id:'A'});
          const fresh=await client.request('state');
          client.epoch=fresh.epoch;
          client.researchVersion=fresh.researchVersion;
          client.movementEpoch=fresh.movement.epoch;
          client.tabGen++;
          client.seq=0;
          client.ack=0;
          client.respawns++;
        }finally{
          client.recoverPromise=null;
        }
      })();
      return client.recoverPromise;
    };
    if(sse)await Promise.all(clients.map(async client=>{
      client.decoder=createSseDecoder();
      const response=await fetch(base+'/api/stream?delta=1',{headers:client.headers,signal:controller.signal});
      assert.equal(response.status,200);
      const lines=createInterface({input:Readable.fromWeb(response.body)});
      streams.push(finished(lines,client.decoder));
    }));
    /** 保留后台读流的首个错误，在统一验收时报告原始原因。 */
    async function finished(lines,client){
      try{
        for await(const line of lines)client.readLine(line);
      }catch(error){if(!controller.signal.aborted)client.streamError=error;}
    }
    socket.write('begin\n');assert.equal(await receive(),'started');
    const start=performance.now(),end=start+durationMs;
    await Promise.all(clients.flatMap((client,i)=>{
      const {request}=client;
      return [
      (async()=>{
        await pause(i*55/sessions);
        for(let next=performance.now();performance.now()<end;){
          if(client.recoverPromise)await client.recoverPromise;
          const profile=sse||dualSpells?'&profileVersion='+client.profileVersion:'';
          const state=await request(`state?since=${client.epoch}&researchVersion=${client.researchVersion}${profile}`,null,poll);
          client.epoch=state.epoch;client.researchVersion=state.researchVersion;client.ack=state.movement?.ack??client.ack;
          if(state.combat?.defeated||state.world?.paused)await recoverClient(client);
          else if(dualSpells){
            client.profileVersion=state.profileVersion;
            const index=(client.casts[0]+client.casts[1])%2,slot=['q','e'][index],p=state.world;
            const skill=client.skills.find(skill=>skill.slot===slot);
            if(state.time>=(p.cooldowns[slot]||0)&&p.mana>=skill.manaCost){
              const cast=await request('cast',{slot,target:{x:p.x,y:p.y-4,z:p.z,surfaceId:p.surfaceId}});
              assert.equal(cast.inputAccepted,true);
              client.casts[index]++;
            }
          }
          next=Math.max(next+(sse?250:55),performance.now());await pause(Math.max(0,next-performance.now()));
        }
      })(),
      (async()=>{
        await pause((i+.5)*50/sessions);
        for(let next=performance.now();performance.now()<end;){
          if(client.recoverPromise)await client.recoverPromise;
          const tabGen=client.tabGen,movementEpoch=client.movementEpoch,seq=++client.seq,x=.5*Math.sin((performance.now()-start)/600+i);
          const movement={epoch:movementEpoch,session:`soak-tab-${i}-${tabGen}`,baseSession:null,claim:seq===1,commands:[{seq,dt:.05,x,y:0}]};
          const response=await request('input',{movement},input);
          if(!response.inputAccepted){
            if(!client.recoverPromise&&client.movementEpoch===movementEpoch){
              const latest=await request('state');
              if(latest.combat?.defeated||latest.world?.paused)await recoverClient(client);
              else assert.equal(response.inputAccepted,true);
            }else if(client.recoverPromise){
              await client.recoverPromise;
            }
          }
          next=Math.max(next+50,performance.now());await pause(Math.max(0,next-performance.now()));
        }
      })()
    ];}));
    if(durationMs>=200)assert.ok(clients.every(c=>(c.ack>0&&c.ack<=c.seq)||c.respawns>0));
    socket.write('end\n');const metrics=await receive();
    assert.equal(metrics.fault,false);
    if(sse){
      assert.equal(metrics.minStreams,sessions);
      const endAt=performance.now(),maxStreamGapMs=option('--max-stream-gap-ms',Math.max(800,Math.min(2000,Math.ceil(durationMs*.6))));
      for(const {decoder} of clients)evaluateSseMetrics(decoder,{durationMs,endAt,maxStreamGapMs});
      metrics.streamFrames=clients.reduce((sum,c)=>sum+c.decoder.decodedFrames,0);
      metrics.maxStreamGapMs=Math.max(...clients.map(c=>c.decoder.maxGapMs));
    }
    if(dualSpells){
      metrics.casts=Object.fromEntries(['q','e'].map((slot,i)=>[slot,clients.reduce((sum,c)=>sum+c.casts[i],0)]));
      if(durationMs>=1000)assert.ok(clients.every(c=>c.casts.every(Boolean)));
    }
    const respawns=clients.reduce((sum,c)=>sum+c.respawns,0);
    return {...metrics,respawns,http:{...latency([...poll,...input]),poll:latency(poll),input:latency(input)}};
  }finally{
    controller.abort();
    await Promise.allSettled(streams);
    if(child&&child.exitCode===null&&child.signalCode===null){
      if(socket&&!socket.destroyed)socket.write('stop\n');else child.kill();
      const timeout=setTimeout(()=>child.kill(),5000);try{await exited;}finally{clearTimeout(timeout);}
    }
    socket?.destroy();control.close();closeSync(fd);
  }
}
// 只有直接执行脚本才启动压测或独立服务，单测可直接复用协议判定。
if(import.meta.main){
  if(args.includes('--serve'))await serve();
  else await run();
}

/** 驱动权威模拟压测，保留施法、强制逐出重开及原有耗时门槛。 */
async function run(){
  const version=args.includes('--v4')?GENERATOR_VERSION_V4:args.includes('--v2')?GENERATOR_VERSION_V2:GENERATOR_VERSION_V3;
  const directory = mkdtempSync(join(tmpdir(), 'ashwood-soak-'));
  const hub = new SessionHub({ directory, maxActive: sessions, startTier: 4, budget: new GlobalDailyBudget({ usageFile: join(directory, 'usage.jsonl') }) });
  const codes = Array.from({ length: sessions }, (_, i) => `soak-session-${i}`);
  const handles = [];
  const ticks = [];
  const spellTurns=codes.map(()=>0);
  let evictions = 0, casts = 0, inputs = 0;
  try {
    for (const [i, code] of codes.entries()) {
      const handle = await hub.open(code, { write: true, ip: `127.0.1.${i + 1}` });
      hub.withSession(handle.key, h => { h.game.create('A', 'soak', `soak-${i}`,'',{version}); hub.touch(h, 'create'); });
      handles.push(handle);
    }
    const started = performance.now(),memory=[{at:started,value:rss()}];
    let last = started, nextEvict = started + 500, nextCast = started;
    while (performance.now() - started < durationMs) {
      const now = performance.now(), dt = Math.min(.1, (now - last) / 1000);
      for (const [i, h] of handles.entries()) hub.withSession(h.key, handle => {
        hub.touch(handle, 'input');
        handle.game.setInput({ x: Math.sin((now - started) / 600 + i) * .5, y: 0 }); inputs++;
        if (handle.game.runtime.defeated) { handle.game.camp(); handle.game.enter('A'); }
        const runtime = handle.game.runtime;
        const index=dualSpells?spellTurns[i]%2:0,slot=index?'e':'q';
        if (now >= nextCast && runtime.time >= (runtime.player.cooldowns[slot] || 0) && runtime.player.mana >= handle.game.library[index].manaCost) {
          hub.touch(handle, 'cast');
          const p = handle.game.runtime.player;
          handle.game.cast(slot, { x: p.x, y: p.y - 4, z: p.z, surfaceId: p.surfaceId }); casts++;spellTurns[i]++;
        }
      });
      if (now >= nextCast) nextCast = now + 1000;
      const before = performance.now();
      hub.tickAll(dt);
      ticks.push(performance.now() - before);
      memory.push({at:performance.now(),value:rss()});
      for (const handle of handles) assert.ok(!handle.frozen && handle.faultCount === 0, 'session tick fault');
      if (now >= nextEvict) {
        const index = evictions % sessions, handle = handles[index];
        hub.withSession(handle.key, h => h.game.camp());
        assert.equal(hub.evict(handle.key), true);
        handles[index] = await hub.open(codes[index]);
        hub.withSession(handles[index].key, h => { h.game.enter('A'); hub.touch(h, 'enter'); });
        evictions++; nextEvict = now + 500;
      }
      last = now;
      await pause(Math.max(0, 1000 / 30 - (performance.now() - now)));
    }
    const tick=latency(ticks);
    const result={sessions,durationMs,version,...tick,tick,rssMiB:memorySummary(memory),inputs,casts,evictions};
    console.log(JSON.stringify(result));
    await hub.shutdown();
    const measured=await httpSoak(join(directory,'http'),version);
    console.log(JSON.stringify(measured));
    evaluateServerTickMetrics(measured);
    if(sse||dualSpells){
      assert.ok(measured.tick.p95<1000/30,`server tick p95 ${measured.tick.p95} ms exceeds frame budget`);
    }else{
    assert.ok(tick.p95<=20,`tick p95 ${tick.p95} ms exceeds 20 ms`);
    assert.ok(measured.tick.p95<=20,`HTTP server tick p95 ${measured.tick.p95} ms exceeds 20 ms`);
    for(const sample of [measured.http,measured.http.poll,measured.http.input])
      assert.ok(sample.p95<=25,`HTTP p95 ${sample.p95} ms exceeds 25 ms`);
    }
    assert.ok(inputs > 0 && casts > 0);
    if (durationMs >= 1000) assert.ok(evictions > 0);
  } finally {
    await hub.shutdown();
    rmSync(directory, { recursive: true, force: true });
  }
}
