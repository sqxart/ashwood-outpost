import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createConnection, post } from '../public/connection.mjs';
import { applySnapshotChanges, mergeSnapshot, snapshotChanges } from '../public/snapshot.mjs';
import { MovementPrediction } from '../src/movement.mjs';
import { startTestServer, stopTestChild } from './verify-process.mjs';

test('六个动作协商内联快照，只有挥剑、施法和交互准备动作边界',async t=>{
  const calls=[],prepared=[];
  const movement={commands:[],prepareAction(action){prepared.push(action);}};
  const state={epoch:3,profileVersion:4,researchVersion:2,_order:7,world:{x:0}};
  t.mock.method(globalThis,'fetch',async(url,options)=>{
    if(url.startsWith('/api/state'))return Response.json(state);
    calls.push([url,options.headers,JSON.parse(options.body)]);
    return Response.json({ok:true});
  });
  const c=createConnection({getInput:()=>({movement}),inWorld:()=>true,receive(){},status(){}});
  t.after(()=>c.close());
  await c.poll();
  await post('attack',{x:1,y:0,movement});await post('dash',{movement});
  for(const action of ['cast','activate','pause','camp'])await post(action);
  assert.deepEqual(prepared,['attack','cast','activate']);
  assert.equal(calls.length,6);
  for(const [,headers] of calls){
    assert.equal(headers['X-Ashwood-Inline-Snapshot'],'1');
    assert.equal(headers['X-Ashwood-Base'],'7');
  }
  for(const [,,body] of calls.slice(0,4))assert.deepEqual(body.movement,{commands:[]});
  for(const [,,body] of calls.slice(4))assert.equal(body.movement,undefined);
});

test('断线保留版本和增量基线，按短退避重连，心跳复位，坏增量触发完整重同步',async t=>{
  let now=1000;
  t.mock.method(Date,'now',()=>now);
  const streams=[], polls=[];
  class Stream {
    constructor(url){this.url=url;streams.push(this);}
    addEventListener(type,fn){this[type]=fn;}
    close(){}
  }
  const seed={epoch:8,profileVersion:4,researchVersion:2,world:{x:2},_order:10,_generation:5};
  t.mock.method(globalThis,'fetch',async url=>{polls.push(url);return Response.json(seed);});
  const c=createConnection({EventSourceImpl:Stream,getInput:()=>({}),inWorld:()=>true,receive(){},status(){}});
  t.after(()=>c.close());await c.poll();
  for(const delay of [350,750,1500,3000,3000]){
    const count=streams.length;
    streams.at(-1).onerror();now+=delay-1;await c.poll();assert.equal(streams.length,count);
    now++;await c.poll();assert.equal(streams.length,count+1);
    assert.match(streams.at(-1).url,/since=8&researchVersion=2&profileVersion=4.*base=10/);
  }
  streams.at(-1).heartbeat();streams.at(-1).onerror();now+=350;await c.poll();
  assert.equal(streams.length,7);assert.match(polls.at(-1),/base=10/);
  streams.at(-1).onmessage({data:JSON.stringify({_order:12,_base:9,_delta:[]})});
  await c.poll();assert.match(polls.at(-1),/since=-1&researchVersion=-1&profileVersion=-1/);
  assert.ok(!polls.at(-1).includes('base='));
});

test('旧标签的普通 POST 带页面指纹，409 关闭旧流并请求重载', async t=>{
  let stream,reloads=0;
  const seen=[],requests=[];
  class Stream {constructor(url){this.url=url;stream=this;}close(){this.closed=true;}}
  const previous=globalThis.location;
  const oldWindow=globalThis.window,beacons=[];
  globalThis.window={navigator:{sendBeacon:(...args)=>{beacons.push(args);return true;}}};
  t.after(()=>{if(oldWindow===undefined)delete globalThis.window;else globalThis.window=oldWindow;});
  globalThis.location={reload(){reloads++;}};
  t.after(()=>{if(previous===undefined)delete globalThis.location;else globalThis.location=previous;});
  t.mock.method(globalThis,'fetch',async(url,options)=>{
    requests.push({url,options});
    if(url.startsWith('/api/state'))return Response.json({location:'camp',epoch:1,sessionId:'save-a',_order:1});
    return Response.json({error:'存档已切换'},{status:409});
  });
  const c=createConnection({getInput:()=>({}),inWorld:()=>false,receive:s=>seen.push(s),status(){},EventSourceImpl:Stream});
  t.after(()=>c.close());await c.poll();
  assert.match(stream.url,/sessionId=save-a/);
  await assert.rejects(post('delete-world',{id:'B'}),/存档已切换/);
  assert.equal(requests[1].options.headers['X-Ashwood-Session'],'save-a');
  assert.equal(stream.closed,true);assert.equal(reloads,1);
  window.navigator.sendBeacon('/api/save','{}');
  window.navigator.sendBeacon('/api/input','{}');
  assert.deepEqual(beacons,[['/api/save?sessionId=save-a','{}'],['/api/input?sessionId=save-a','{}']]);
  stream.onmessage({data:JSON.stringify({sessionId:'save-a',_order:2})});
  assert.equal(seen.length,1);
});

test('切档广播立即核验 Cookie；健康 SSE 也会发现未广播的切档',async t=>{
  let channel,serverId='save-a',now=1000,reloads=0;
  const broadcasts=[],polls=[];
  class Channel {
    constructor(name){assert.equal(name,'ashwood.session');channel=this;}
    postMessage(id){broadcasts.push(id);}
    close(){}
  }
  class Stream {addEventListener(name,fn){this[name]=fn;}close(){}}
  const previousWindow=globalThis.window,previousLocation=globalThis.location;
  globalThis.window={BroadcastChannel:Channel};globalThis.location={reload(){reloads++;}};
  t.after(()=>{
    if(previousWindow===undefined)delete globalThis.window;else globalThis.window=previousWindow;
    if(previousLocation===undefined)delete globalThis.location;else globalThis.location=previousLocation;
  });
  t.mock.method(Date,'now',()=>now);
  t.mock.method(globalThis,'fetch',async url=>{
    if(url==='/api/session/switch')return Response.json({ok:true,sessionId:'save-b'});
    polls.push(url);
    const stale=url.includes('sessionId=save-a')&&serverId==='save-b';
    return stale?Response.json({}, {status:409}):Response.json({epoch:1,sessionId:serverId});
  });
  for(const notify of [true,false]){
    serverId='save-a';
    let stream;
    const c=createConnection({getInput:()=>({}),inWorld:()=>false,receive(){},status(){},
      EventSourceImpl:class extends Stream {constructor(){super();stream=this;}}});
    try{
      await c.poll();
      serverId='save-b';
      if(notify){
        await post('session/switch');
        assert.deepEqual(broadcasts,['save-b']);
        channel.onmessage({data:broadcasts[0]});
        await new Promise(resolve=>setImmediate(resolve));
      }else{
        now+=5001;stream.heartbeat();await c.poll();
      }
      assert.match(polls.at(-1),/sessionId=save-a/);
      assert.equal(c.connected,false);
    }finally{c.close();}
  }
  assert.equal(reloads,2);
});

test('同屏十条 SSE 增量逐条解码，HUD 只更新一次且轨迹包含中间转折',async t=>{
  const seen=[],first={epoch:3,location:'world',time:0,world:{id:'T1'},entities:[{id:'m',x:0}]};
  let stream,frameCallback;
  class Stream {constructor(){stream=this;} close(){}}
  const saved=Object.getOwnPropertyDescriptor(globalThis,'requestAnimationFrame');
  Object.defineProperty(globalThis,'requestAnimationFrame',{configurable:true,value:fn=>{frameCallback=fn;return 1;}});
  t.after(()=>{if(saved)Object.defineProperty(globalThis,'requestAnimationFrame',saved);else delete globalThis.requestAnimationFrame;});
  t.mock.method(globalThis,'fetch',async()=>Response.json({...first,_order:1}));
  const c=createConnection({EventSourceImpl:Stream,getInput:()=>({}),inWorld:()=>true,receive:s=>seen.push(s),status(){}});
  t.after(()=>c.close());await c.poll();
  const path=[1,2,3,4,5,4,3,2,1,0];
  for(const [i,x] of path.entries()){
    stream.onmessage({data:JSON.stringify({_base:i+1,_order:i+2,_delta:[[['time'],(i+1)/30],[['entities',0,'x'],x]]})});
  }
  assert.equal(seen.length,1);frameCallback();assert.equal(seen.length,2);
  const last=seen.at(-1);assert.deepEqual([...last._motionHistory,last].map(f=>f.entities[0].x),path);
});

test('同会话被另一窗口接管后保持低频旁观，空闲时接回 SSE',async t=>{
  let now=2000,available=false;
  t.mock.method(Date,'now',()=>now);
  const streams=[],requests=[];
  class Stream {
    constructor(){streams.push(this);}
    addEventListener(event,fn){this[event]=fn;}
    close(){}
  }
  t.mock.method(globalThis,'fetch',async url=>{
    requests.push(url);
    return Response.json({epoch:9,profileVersion:1,_order:requests.length},{
      headers:available?{'X-Ashwood-Stream-Available':'1'}:{},
    });
  });
  const c=createConnection({EventSourceImpl:Stream,getInput:()=>({}),inWorld:()=>false,receive(){},status(){}});
  t.after(()=>c.close());await c.poll();streams[0].superseded();
  for(let i=0;i<16;i++){now+=50;await c.poll();}
  assert.equal(streams.length,1);assert.equal(requests.length,5);
  assert.match(requests.at(-1),/standby=1/);
  available=true;now+=200;await c.poll();assert.equal(streams.length,2);
});

test('动作先于旧 SSE 到达，同一模拟时刻的旧消息也不能覆盖新状态',async t=>{
  const received=[],requests=[],movement={commands:[],session:'owner'};
  const initial={epoch:8,profileVersion:2,researchVersion:1,time:10,world:{x:4},message:'移动中',profile:{tier:2}};
  let stream;
  class Stream {
    constructor(){stream=this;}
    send(data){this.onmessage({data:JSON.stringify(data)});}
    close(){}
  }
  t.mock.method(globalThis,'fetch',async(url,options)=>{
    requests.push({url,options});
    if(url.startsWith('/api/state'))return Response.json({...initial,_order:10});
    return Response.json({ok:true,_snapshot:{...initial,world:{x:6},message:'已开门',profile:null,_order:13}});
  });
  const c=createConnection({getInput:()=>({movement}),inWorld:()=>true,EventSourceImpl:Stream,
    status(){},receive(s){received.push([s.world.x,s.message,s.profile?.tier]);s.world.x=100;}});
  t.after(()=>c.close());
  await c.poll();
  const result=await post('activate');assert.deepEqual(result,{ok:true});
  assert.deepEqual(JSON.parse(requests[1].options.body).movement,movement);
  assert.equal(requests[1].options.headers['X-Ashwood-Epoch'],'8');
  assert.equal(requests[1].options.headers['X-Ashwood-Inline-Snapshot'],'1');
  assert.deepEqual(received.at(-1),[6,'已开门',2]);
  const raw={...initial,profile:null};
  stream.send({...raw,_order:11});
  const updated={...raw,world:{x:5},message:'门前'};
  stream.send({_order:12,_base:11,_delta:snapshotChanges(raw,updated)});
  assert.equal(received.length,2);
  const latest={...updated,world:{x:7},time:10.033,message:'已开门'};
  stream.send({_order:14,_base:12,_delta:snapshotChanges(updated,latest)});
  assert.deepEqual(received.at(-1),[7,'已开门',2]);
  await c.poll();assert.equal(requests.length,2,'健康的推流不必额外轮询');
});

test('实体换序、移除、空值和嵌套状态变化在增量还原后逐项一致',()=>{
  const a={world:{x:1,ward:'ice',zone:{k:1}},entities:[{id:'a',hp:8},{id:'b',hp:7}],combat:{effects:[]}};
  const b={world:{x:1,zone:null},entities:[{id:'b',hp:6},{id:'a',hp:8}],combat:{effects:[{id:'hit'}]}};
  const saved=structuredClone(a);
  assert.deepEqual(applySnapshotChanges(a,snapshotChanges(a,b)),b);
  assert.deepEqual(a,saved);
});

test('真实 F 请求即刻消费未确认位移、借用秘典；SSE 按模拟步发送可独立还原的小帧',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'ashwood-wan-'));
  const {base,child}=await startTestServer(dir,{ASHWOOD_START_TIER:'4'});
  const controller=new AbortController();
  t.after(async()=>{controller.abort();await stopTestChild(child);rmSync(dir,{recursive:true,force:true});});
  const send=async(action,data={},headers={})=>{
    const r=await fetch(base+'/api/'+action,{method:'POST',headers:{'Content-Type':'application/json',...headers},body:JSON.stringify(data)});
    assert.equal(r.status,200);return r.json();
  };
  const before=await send('enter',{id:'T1'});
  assert.deepEqual(Object.keys(before).sort(),['ok','research']);
  const initial=await (await fetch(base+'/api/state?delta=1')).json();
  const p=new MovementPrediction('wan-f');p.reconcile(structuredClone(initial));
  for(let i=0;i<27;i++)p.advance({y:-1},.05);
  const headers={'X-Ashwood-Inline-Snapshot':'1','X-Ashwood-Epoch':String(initial.epoch),
    'X-Ashwood-Profile-Version':String(initial.profileVersion),'X-Ashwood-Research-Version':String(initial.researchVersion)};
  const result=await send('activate',{movement:p.packet()},headers);
  assert.equal(result.inputAccepted,true);
  const snap=result._snapshot;
  assert.equal(snap.movement.ack,27);assert.ok(Math.abs(snap.world.y-p.position.y)<1e-8);
  assert.ok(snap.world.borrowed.skillId);assert.match(snap.message,/已借用/);
  assert.ok(snap._order>initial._order);
  const response=await fetch(base+'/api/stream?delta=1&since='+snap.epoch+'&profileVersion='+snap.profileVersion+'&researchVersion='+snap.researchVersion,
    {signal:AbortSignal.any([controller.signal,AbortSignal.timeout(8000)]),headers:{'Accept-Encoding':'gzip'}});
  assert.equal(response.headers.get('content-encoding'),'gzip');
  const reader=response.body.pipeThrough(new TextDecoderStream()).getReader();
  let buf='',wire=null,order=null,state=mergeSnapshot(initial,snap);
  const times=[],sizes=[];
  while(times.length<15){
    const {value,done}=await reader.read();assert.equal(done,false);buf+=value;
    let split;
    while((split=buf.indexOf('\n\n'))>=0){
      const block=buf.slice(0,split);buf=buf.slice(split+2);
      if(!block.startsWith('data: '))continue;
      const line=block.slice(6),{_order,_delta,_base,...full}=JSON.parse(line);
      if(_delta){assert.equal(_base,order);wire=applySnapshotChanges(wire,_delta);sizes.push(Buffer.byteLength(line));}
      else wire=full;
      order=_order;state=mergeSnapshot(state,wire);
      assert.equal(state.world.borrowed.skillId,snap.world.borrowed.skillId);
      assert.ok(state.combat.props.some(e=>e.id==='outpost:t1-stele'));
      times.push(state.time);
    }
  }
  controller.abort();
  assert.ok(sizes.length>=13);
  const gaps=times.slice(1).map((v,i)=>v-times[i]).sort((a,b)=>a-b);
  assert.ok(gaps[0]>0);
  assert.ok(gaps[Math.floor(gaps.length*.75)]<.055,'常态间隔应是一个模拟步，消除独立 50ms 定时器的双步拍频');
  const mean=sizes.reduce((a,b)=>a+b,0)/sizes.length;
  assert.ok(mean<2048,`实际增量平均 ${mean} 字节`);
  t.diagnostic(`推流 ${times.length} 帧，增量均值 ${Math.round(mean)} 字节，模拟间隔中位数 ${(gaps[Math.floor(gaps.length/2)]*1000).toFixed(2)} ms`);
});

test('旁观页单点激活按钮携带接管凭据，由服务端确认新控制者', async t=>{
  const dir=mkdtempSync(join(tmpdir(),'ashwood-observer-'));
  const {base,child}=await startTestServer(dir,{ASHWOOD_START_TIER:'4'});
  t.after(async()=>{await stopTestChild(child);rmSync(dir,{recursive:true,force:true});});
  const fetchApi=globalThis.fetch;
  const send=async(action,data)=>(await fetchApi(base+'/api/'+action,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(data)})).json();
  await send('enter',{id:'T1'});
  const initial=await (await fetchApi(base+'/api/state')).json();
  const owner=new MovementPrediction('owner');
  owner.reconcile(initial);owner.beginInput();
  for(let i=0;i<27;i++)owner.advance({y:-1},.05);
  assert.equal((await send('input',{movement:owner.packet()})).inputAccepted,true);
  const observer=new MovementPrediction('observer');
  let sent,latest;
  t.mock.method(globalThis,'fetch',(url,options)=>{
    if(url==='/api/activate')sent=JSON.parse(options.body);
    return fetchApi(base+url,options);
  });
  const c=createConnection({getInput:()=>({movement:observer.packet()}),inWorld:()=>observer.canSendInput,
    receive:s=>{latest=s;observer.reconcile(s);},status(){}});
  t.after(()=>c.close());
  await c.poll();
  assert.equal(observer.canSendInput,false);
  // 先等原控制页的位置到达秘典旁，再点旁观页上的按钮。
  const deadline=Date.now()+3000;
  while(latest.movement.ack<27&&Date.now()<deadline){await new Promise(resolve=>setTimeout(resolve,30));await c.poll();}
  assert.equal(latest.movement.ack,27);
  const result=await post('activate');
  assert.equal(result.inputAccepted,true);
  assert.equal(sent.movement.claim,true);
  assert.equal(sent.movement.baseSession,'owner');
  assert.equal(sent.movement.actions[0].type,'activate');
  assert.equal(latest.movement.session,'observer');
  assert.ok(latest.world.borrowed?.skillId);
});

test('真实冲刺返回已消费的边沿，已协商的施法快照和 SSE 可分别从同一基线续传',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'ashwood-inline-'));
  const {base,child}=await startTestServer(dir,{ASHWOOD_START_TIER:'4'});
  const controller=new AbortController();
  t.after(async()=>{controller.abort();await stopTestChild(child);rmSync(dir,{recursive:true,force:true});});
  async function send(action,data,headers={}){
    const r=await fetch(base+'/api/'+action,{method:'POST',headers:{'Content-Type':'application/json',...headers},body:JSON.stringify(data)});
    assert.equal(r.status,200);
    const wire=await r.text();
    assert.equal(r.headers.get('content-length'),String(Buffer.byteLength(wire)));
    assert.equal(r.headers.get('transfer-encoding'),null);
    return JSON.parse(wire);
  }
  await send('enter',{id:'T1'});
  const initial=await (await fetch(base+'/api/state?delta=1')).json();
  const {_order,_generation,...state}=initial;
  const pred=new MovementPrediction('inline-delta');pred.reconcile(structuredClone(state));
  pred.advance({dash:{dx:1,dy:0}},1/60);
  const dashAt=performance.now(),dash=await send('dash',{movement:pred.packet()});
  const dashMs=performance.now()-dashAt;
  assert.deepEqual(Object.keys(dash).sort(),['inputAccepted','movement','ok']);
  assert.equal(dash.inputAccepted,true);assert.equal(dash.movement.ack,1);
  const query=new URLSearchParams({since:state.epoch,profileVersion:state.profileVersion,researchVersion:state.researchVersion,
    base:_order,generation:_generation,delta:1});
  const stream=await fetch(base+'/api/stream?'+query,{signal:AbortSignal.any([controller.signal,AbortSignal.timeout(6000)])});
  const reader=stream.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffered='',streamOrder=_order,wire=state;
  async function nextFrame(){
    for(;;){
      const boundary=buffered.indexOf('\n\n');
      if(boundary<0){const {value,done}=await reader.read();assert.equal(done,false);buffered+=value;continue;}
      const event=buffered.slice(0,boundary);buffered=buffered.slice(boundary+2);
      if(!event.startsWith('data: '))continue;
      const {_order:next,_delta,_base,_generation:gen,...full}=JSON.parse(event.slice(6));
      if(_delta){assert.equal(_base,streamOrder);wire=applySnapshotChanges(wire,_delta);}
      else wire=mergeSnapshot(wire,full);
      streamOrder=next;return;
    }
  }
  await nextFrame();
  const pinnedOrder=streamOrder,pinned=wire;
  const headers={'X-Ashwood-Inline-Snapshot':'1','X-Ashwood-Base':String(pinnedOrder),
    'X-Ashwood-Epoch':String(pinned.epoch),'X-Ashwood-Profile-Version':String(pinned.profileVersion),
    'X-Ashwood-Research-Version':String(pinned.researchVersion),'X-Ashwood-Generation':String(_generation)};
  pred.reconcile(structuredClone(pinned));
  const data={slot:'q',target:{x:pred.position.x+4,y:pred.position.y},movement:pred.packet()};
  data.movement.prepareAction('cast',data);
  const cast=await send('cast',data,headers),snap=cast._snapshot;
  assert.equal(snap._base,pinnedOrder);
  const restored=applySnapshotChanges(pinned,snap._delta);
  assert.equal(restored.combat.stats.abilityCasts,1);assert.equal(restored.movement.actionAck,1);
  assert.ok(restored.profile && restored.space && restored.message);
  while(streamOrder<=snap._order)await nextFrame();
  assert.equal(wire.combat.stats.abilityCasts,1);
  const stale=new URLSearchParams(query);stale.set('generation','0');stale.delete('base');
  const reset=await (await fetch(base+'/api/state?'+stale)).json();
  assert.ok(reset.profile && reset.library && reset.chunks && reset.research);
  // 两个窗口替换同一条 gzip 流时，让位事件须能在响应结束前完整解压。
  await fetch(base+'/api/stream?'+query,{signal:controller.signal});
  while(!buffered.includes('event: superseded')){
    const {value,done}=await reader.read();assert.equal(done,false);buffered+=value;
  }
  t.diagnostic(`本机冲刺 HTTP ${dashMs.toFixed(1)} ms，回包 ${Buffer.byteLength(JSON.stringify(dash))} B；施法内联增量 ${Buffer.byteLength(JSON.stringify(snap))} B`);
});

test('新服务代次低序号全量帧即时接管并淘汰旧代次；同作用域晚到 SSE 透传未消费一次性特效', async t => {
  const streams = [], received = [];
  class Stream {
    constructor(url) { this.url = url; streams.push(this); }
    addEventListener(type, fn) { this[type] = fn; }
    close() {}
  }
  let state = { epoch: 5, profileVersion: 2, researchVersion: 1, location: 'world', time: 10, world: { id: 'A', x: 1, y: 1 }, mission: { runId: 'r1', roomIndex: 0, floor: 1 }, _order: 100, _generation: 111 };
  t.mock.method(globalThis, 'fetch', async () => Response.json(state));
  const c = createConnection({ EventSourceImpl: Stream, getInput: () => ({}), inWorld: () => true, receive: s => received.push(s), status() {} });
  t.after(() => c.close());
  await c.poll();
  assert.equal(received.at(-1)._order, undefined);
  assert.equal(received.at(-1).world.x, 1);

  // 高序号先到，随后同作用域低序号携带未消费 hit 特效到达：只透传 _lateEffects 不回退坐标
  streams[0].onmessage({ data: JSON.stringify({ _order: 105, _base: 100, _delta: [[['world', 'x'], 5], [['time'], 10.2]] }) });
  assert.equal(received.at(-1).world.x, 5);
  streams[0].onmessage({ data: JSON.stringify({ _order: 102, _generation: 111, epoch: 5, profileVersion: 2, researchVersion: 1, location: 'world', time: 10.1, world: { id: 'A', x: 2, y: 1 }, mission: { runId: 'r1', roomIndex: 0, floor: 1 }, combat: { effects: [{ id: 'late-hit', kind: 'hit', x: 2, y: 1, amount: 9 }] } }) });
  assert.equal(received.at(-1).world.x, 5);
  assert.equal(received.at(-1)._lateEffects?.[0]?.combat?.effects?.[0]?.id, 'late-hit');

  // 服务重启切换新代次 _generation=222 且 _order 归零从 1 起步：应接收新代次，后续旧代次 111 高序号丢弃
  streams[0].onmessage({ data: JSON.stringify({ _order: 1, _generation: 222, epoch: 5, profileVersion: 2, researchVersion: 1, location: 'world', time: 11, world: { id: 'A', x: 9, y: 2 }, mission: { runId: 'r1', roomIndex: 0, floor: 1 } }) });
  assert.equal(received.at(-1).world.x, 9);
  streams[0].onmessage({ data: JSON.stringify({ _order: 999, _generation: 111, epoch: 5, profileVersion: 2, researchVersion: 1, location: 'world', time: 12, world: { id: 'A', x: 99, y: 2 } }) });
  assert.equal(received.at(-1).world.x, 9);
});

test('sendInput 连续 3 次发送失败触发积压预测自愈清队', async t => {
  let recovered = 0;
  class Stream { constructor() {} addEventListener() {} close() {} }
  const packet = { epoch: 3, session: 's1', commands: [{ seq: 1, dt: .05, x: 1, y: 0 }] };
  Object.defineProperty(packet, 'recover', { value: () => { recovered++; return true; } });
  t.mock.method(globalThis, 'fetch', async url => url.startsWith('/api/state')
    ? Response.json({ epoch: 3, profileVersion: 1, researchVersion: 1, _order: 1, _generation: 7, location: 'world', world: { id: 'A', x: 0, y: 0 } })
    : Promise.reject(new Error('upload failed')));
  const c = createConnection({ EventSourceImpl: Stream, getInput: () => ({ movement: packet }), inWorld: () => true, receive() {}, status() {} });
  t.after(() => c.close());
  await c.poll();
  await c.sendInput();
  await c.sendInput();
  assert.equal(recovered, 0);
  await c.sendInput();
  assert.equal(recovered, 1);
});
