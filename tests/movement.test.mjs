import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { startTestServer, stopTestChild } from './verify-process.mjs';
import { WorldStore } from '../src/store.mjs';
import { StreamingWorld } from '../src/world.mjs';
import { MovementPrediction,predictHeldMelee,enableHeldMelee } from '../src/movement.mjs';
import { createConnection } from '../public/connection.mjs';

for(const elapsed of [.10,.45])for(const action of ['attack','cast','dashStrike']){
  test(`跨海 ${elapsed*1000}ms 合包下 ${action} 只在输入边界生效一次`, t=>{
    const store=new WorldStore(':memory:');t.after(()=>store.close());
    const game=new StreamingWorld(store,{startTier:4});game.startMission('T1');
    const w=game.runtime;
    w.space={structures:[]};w.obstacles=[];w.props=[];w.enemies=[];
    const pred=new MovementPrediction('wan');pred.reconcile(game.snapshot());pred.beginInput();
    game.setInput({movement:pred.packet()});game.tick(1/30);
    const stale=structuredClone(game.snapshot());pred.reconcile(structuredClone(stale));
    pred.advance({x:1,sprint:true,...(action==='dashStrike'?{dash:{dx:1,dy:0}}:{})},.05);
    const packet=pred.packet(),target={x:pred.position.x+5,y:pred.position.y};
    packet.prepareAction(action==='cast'?'cast':'attack',action==='cast'?{slot:'q',target}:target);
    const request=JSON.parse(JSON.stringify(packet));
    for(let i=0;i<Math.round(elapsed*60);i++)pred.advance({x:1,sprint:true},1/60);
    const wanted=pred.position.x;
    pred.reconcile(stale);
    assert.ok(Math.abs(pred.position.x-wanted)<1e-8,'旧 SSE 不得取消本地施法或突刺的移动窗口');
    // 新心跳先于旧动作 POST 抵达，甚至先完成权威模拟。
    const newer=JSON.parse(JSON.stringify(pred.packet()));
    game.setInput({movement:newer,inputRevision:2,attack:true,attackHold:true});
    game.tick(1/30);
    const eventCount=game.combatEventSeq;
    const invoke=()=>action==='cast'?game.cast('q',target,{movement:request}):game.attack({...target,movement:request});
    assert.equal(invoke(),true);assert.equal(invoke(),true);
    assert.equal(game.combatEventSeq,eventCount);
    assert.equal(game.input.attackHold,true,'晚到的动作不能清除较新的按住状态');
    assert.ok(Math.abs(w.player.x-wanted)<1e-8,`${w.player.x} / ${wanted}`);
    pred.reconcile(game.snapshot());assert.ok(Math.abs(pred.position.x-wanted)<1e-8);
    assert.equal(pred.pending.length,0);assert.equal(pred.actions.length,0);
    if(action==='cast'){
      assert.equal(w.stats.abilityCasts,1);
      assert.equal(store.world(game.world.id).state.stats.abilityCasts,1);
    }else{
      const slashes=w.effects.filter(e=>e.kind==='slash');
      assert.equal(slashes.length,1);assert.equal(slashes[0].dashStrike,action==='dashStrike');
    }
  });
}

test('F 在同一请求先走进石碑范围，借阅立即可见且检查点记录正确位置',t=>{
  const store=new WorldStore(':memory:');t.after(()=>store.close());
  const game=new StreamingWorld(store,{startTier:4});game.startMission('T1');
  const w=game.runtime,p=w.player;
  w.space={structures:[]};w.enemies=[];w.obstacles=[];
  w.props=[{id:'test-stele',kind:'trial-stele',x:p.x+2.65,y:p.y,z:p.z,surfaceId:p.surfaceId}];
  const pred=new MovementPrediction('interact');pred.reconcile(game.snapshot());pred.advance({x:1},.05);
  assert.equal(game.nearby(),null);
  const seq=game.combatEventSeq;
  game.activate({movement:pred.packet()});
  assert.ok(p.borrowed);assert.ok(game.combatEventSeq>seq);
  assert.ok(Math.abs(store.world(game.world.id).state.player.x-pred.position.x)<1e-8);
  assert.equal(store.world(game.world.id).state.player.borrowed,undefined);
  const at=p.x;game.tick(1/30);assert.ok(Math.abs(w.player.x-at)<1e-8);
});

test('450ms 积压的细剑三连挥按真实冷却依次执行，逐帧回放持续向前',t=>{
  const store=new WorldStore(':memory:');t.after(()=>store.close());
  const game=new StreamingWorld(store,{startTier:4});game.startMission('T1');game.setWeapon('rapier');
  const w=game.runtime;w.enemies=[];w.props=[];w.obstacles=[];w.space={structures:[]};
  const pred=new MovementPrediction('held');pred.reconcile(game.snapshot());pred.beginInput();
  game.setInput({movement:pred.packet()});game.tick(1/30);pred.reconcile(game.snapshot());
  const target={x:w.player.x+6,y:w.player.y};
  pred.packet().prepareAction('attack',target);
  for(let i=1;i<=27;i++){
    pred.advance({x:1,sprint:true},1/60);
    if(i===12||i===24)predictHeldMelee(pred.position,target);
    if(i%2===0)game.tick(1/30);
  }
  const wanted=pred.position.x,events=[];
  game.setInput({movement:JSON.parse(JSON.stringify(pred.packet())),attack:true,attackHold:true});
  let previousCombo=0;
  for(let i=0;i<18;i++){
    game.tick(1/30);pred.reconcile(game.snapshot());
    if(w.player.comboStep!==previousCombo){previousCombo=w.player.comboStep;events.push(w.time);}
    assert.ok(Math.abs(pred.position.x-wanted)<1e-8,`第 ${i+1} 帧重放偏差 ${pred.position.x-wanted}`);
  }
  assert.equal(events.length,3);
  assert.ok(events[1]-events[0]>=.19&&events[2]-events[1]>=.19);
  assert.equal(pred.actions.length,0);assert.equal(game.movement.ack,27);
});

test('第 129 条以后的施法等待输入窗口，原请求在一次同步存档后成功',async t=>{
  const store=new WorldStore(':memory:');t.after(()=>store.close());
  const game=new StreamingWorld(store,{startTier:4});game.startMission('T1');
  const w=game.runtime;w.space={structures:[]};w.enemies=[];w.props=[];w.obstacles=[];
  const pred=new MovementPrediction('backlog');pred.reconcile(game.snapshot());
  for(let i=0;i<156;i++)pred.advance({x:1},.002);
  const packet=pred.packet(),target={x:pred.position.x+3,y:pred.position.y};
  const ready=packet.prepareAction('cast',{target,slot:'q'});
  assert.ok(ready instanceof Promise);assert.equal(packet.actionId,undefined);
  game.setInput({movement:pred.packet()});game.tick(1/30);pred.reconcile(game.snapshot());
  await ready;
  assert.equal(packet.seq,156);assert.equal(packet.commands[0].seq,129);
  assert.ok(Buffer.byteLength(JSON.stringify(packet))<=32768);
  assert.equal(game.cast('q',target,{movement:packet}),true);
  assert.equal(game.movement.ack,156);assert.equal(store.world(game.world.id).state.stats.abilityCasts,1);
});

test('等待跨包动作期间交接控制或网络中断，清理未提交的动作',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const snap={time:0,space:{structures:[]},movement:{epoch:'a',session:'self',time:0,ack:0},
    world:{x:0,y:0,z:0,cooldowns:{}}};
  for(const lost of [false,true]){
    const pred=new MovementPrediction('self');pred.reconcile(structuredClone(snap));
    for(let i=0;i<130;i++)pred.advance({x:1},.002);
    const waiting=pred.packet().prepareAction('attack',{x:5,y:0});
    assert.ok(waiting instanceof Promise);
    const rejected=assert.rejects(waiting,lost?/会话已结束/:/尚未确认/);
    if(lost)pred.reconcile({...snap,movement:{...snap.movement,session:'other'}});
    else t.mock.timers.tick(5000);
    await rejected;
    assert.equal(pred.actions.length,0);assert.equal(pred.windowWaiters.size,0);
  }
});

test('基础客户端未加载长按特效时仍由权威心跳连续挥剑',t=>{
  const store=new WorldStore(':memory:');t.after(()=>store.close());
  const game=new StreamingWorld(store,{startTier:4});game.startMission('T1');
  const w=game.runtime;w.enemies=[];const pred=new MovementPrediction('basic');
  pred.reconcile(game.snapshot());pred.beginInput();
  const target={x:w.player.x+4,y:w.player.y},packet=pred.packet();
  packet.prepareAction('attack',target);assert.equal(game.attack({...target,movement:packet}),true);
  game.setInput({movement:pred.packet(),attack:true,attackHold:true});
  for(let i=0;i<20;i++)game.tick(1/30);
  assert.ok(w.player.comboStep>=2);assert.equal(game.movement.sequencedMelee,false);
});

/** 首刀和长按续刀随同一次跨海突发抵达，后面的动作必须等待真实冷却。 */
function queuedAction(snapshot,type='cast'){
  const pred=new MovementPrediction('queued-spell');pred.reconcile(snapshot);pred.beginInput();
  enableHeldMelee(pred.position,true);
  const target={x:pred.position.x+4,y:pred.position.y};
  pred.packet().prepareAction('attack',target);
  for(let i=1;i<=15;i++){
    pred.advance({x:1,sprint:true},1/60);
    if(i===12)predictHeldMelee(pred.position,target);
  }
  const movement=pred.packet();movement.prepareAction(type,{slot:'q',target});
  return {slot:'q',target,movement:JSON.parse(JSON.stringify(movement))};
}

test('就绪冲刺和施法在原输入前缀立即结算，无需推进一次战斗 tick',async t=>{
  const store=new WorldStore(':memory:');t.after(()=>store.close());
  const game=new StreamingWorld(store,{startTier:4});game.startMission('T1');
  const pred=new MovementPrediction('ready-actions');
  pred.reconcile(game.snapshot());pred.advance({x:1},.035);pred.advance({dash:{dx:1,dy:0}},1/60);
  const dash={dx:1,dy:0,movement:pred.packet()},clock=game.runtime.time;
  const start=performance.now(),done=game.completeInputAction('dash',dash,()=>game.dash(dash));
  assert.equal(game.movement.ack,2);assert.equal(game.runtime.player.dashCharges,1);
  assert.equal(game.movementWaiters?.size??0,0);assert.equal(await done,true);
  const dashMs=performance.now()-start;
  pred.reconcile(game.snapshot());pred.advance({x:1},1/60);
  const target={x:pred.position.x+4,y:pred.position.y};
  const data={slot:'q',target,movement:pred.packet()};data.movement.prepareAction('cast',data);
  const castAt=performance.now();
  const cast=game.completeInputAction('cast',data,()=>game.cast('q',target,data));
  assert.equal(game.runtime.stats.abilityCasts,1);assert.equal(game.movement.ack,3);
  assert.equal(game.movementWaiters?.size??0,0);assert.equal(await cast,true);
  const castMs=performance.now()-castAt;
  assert.equal(store.world('T1').state.stats.abilityCasts,1);assert.equal(game.runtime.time,clock);
  t.diagnostic(`就绪冲刺 ${dashMs.toFixed(2)} ms，施法含内存 SQLite 检查点 ${castMs.toFixed(2)} ms`);
});

test('真实 HTTP 等待同包第二刀的冷却，再返回已持久化的施法和内联快照',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'ashwood-queued-cast-'));
  let server;
  t.after(async()=>{await stopTestChild(server?.child);rmSync(dir,{recursive:true,force:true});});
  const store=new WorldStore(join(dir,'worlds.sqlite'));
  try{
    const game=new StreamingWorld(store,{startTier:4});game.startMission('T1');game.setWeapon('rapier');game.save();
  }finally{store.close();}
  server=await startTestServer(dir,{ASHWOOD_START_TIER:'4'});
  const before=await (await fetch(server.base+'/api/state')).json(),data=queuedAction(before);
  const post=async()=>await (await fetch(server.base+'/api/cast',{method:'POST',signal:AbortSignal.timeout(4000),
    headers:{'Content-Type':'application/json','X-Ashwood-Inline-Snapshot':'1'},body:JSON.stringify(data)})).json();
  const first=await post();
  assert.equal(first.inputAccepted,true);assert.equal(first._snapshot.combat.stats.abilityCasts,before.combat.stats.abilityCasts+1);
  assert.equal(first.movement.ack,15);assert.equal(first._snapshot.movement.actionAck,3);
  const db=new DatabaseSync(join(dir,'worlds.sqlite'),{readOnly:true});
  try{
    const row=db.prepare('SELECT state FROM worlds WHERE id=?').get('T1');
    assert.equal(JSON.parse(row.state).stats.abilityCasts,first._snapshot.combat.stats.abilityCasts);
  }finally{db.close();}
  const retry=await post();assert.equal(retry.inputAccepted,true);
  assert.equal(retry._snapshot.combat.stats.abilityCasts,first._snapshot.combat.stats.abilityCasts);
});

test('后到的 F 请求在原输入边界借书一次，即使更新的心跳已经走远',t=>{
  const store=new WorldStore(':memory:');t.after(()=>store.close());
  const game=new StreamingWorld(store,{startTier:4});game.startMission('T1');
  const w=game.runtime,p=w.player;
  w.enemies=[];w.obstacles=[];w.space={structures:[]};
  w.props=[{id:'boundary-stele',kind:'trial-stele',x:p.x+2.6,y:p.y,z:p.z,surfaceId:p.surfaceId}];
  const pred=new MovementPrediction('f-edge');pred.reconcile(game.snapshot());pred.advance({x:1},.05);
  const first=pred.packet();first.prepareAction('activate',{});
  const payload={movement:JSON.parse(JSON.stringify(first))};
  for(let i=0;i<25;i++)pred.advance({x:-1},.04);
  game.setInput({movement:pred.packet()});game.tick(1/30);
  assert.ok(w.player.borrowed);assert.equal(game.nearby(),null);
  const events=game.combatEventSeq;
  assert.equal(game.activate(payload),true);assert.equal(game.combatEventSeq,events);
});

test('冷却后的施法等待遇暂停或超时会释放，后续 tick 不补发已取消的施法',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  for(const pause of [true,false]){
    const store=new WorldStore(':memory:');t.after(()=>store.close());
    const game=new StreamingWorld(store,{startTier:4});game.startMission('T1');game.setWeapon('rapier');
    const w=game.runtime;w.enemies=[];const data=queuedAction(game.snapshot());
    const done=game.completeInputAction('cast',data,()=>game.cast(data.slot,data.target,data));
    assert.equal(game.movementWaiters.size,1);
    if(pause)game.togglePause(true);else t.mock.timers.tick(5000);
    assert.equal(await done,false);assert.equal(game.movementWaiters.size,0);
    if(pause)game.togglePause(false);
    for(let i=0;i<20;i++)game.tick(1/30);
    assert.equal(w.stats.abilityCasts,0);
  }
});

test('排队激活等待超时会回执 false，后续 tick 不补执行',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const store=new WorldStore(':memory:');t.after(()=>store.close());
  const game=new StreamingWorld(store,{startTier:4});game.startMission('T1');game.setWeapon('rapier');
  const data=queuedAction(game.snapshot(),'activate');
  const done=game.completeInputAction('activate',data,()=>game.activate(data));
  assert.equal(game.movementWaiters.size,1);
  t.mock.timers.tick(5000);
  assert.equal(await done,false);
  const nearby=t.mock.method(game,'nearby');
  for(let i=0;i<20;i++)game.tick(1/30);
  assert.equal(nearby.mock.callCount(),0);
});

for (const failure of ['输入超时', '轮询断线']) {
  test(`${failure}会中止悬挂的 POST，恢复后仅串行续发未确认指令`, async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const requests = [], polls = [], receipts = [];
    let online = true, active = 0, peak = 0, lastSeq = 1, ack = 0, serverAck = 0;
    const response = value => ({ ok: true, json: async () => value });
    t.mock.method(globalThis, 'fetch', (url, { signal, body }) => {
      if (url.startsWith('/api/state?')) {
        polls.push(url);
        if (!online) return Promise.reject(Error('连接中断'));
        return Promise.resolve(response({ epoch: 7, researchVersion: 3, ack: serverAck }));
      }
      assert.equal(url, '/api/input');
      const { promise, resolve, reject } = Promise.withResolvers();
      // 首包一直悬挂，只有中止信号才能释放这个请求。
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      requests.push({ packet: JSON.parse(body).movement, signal, finish: () => resolve(response({})) });
      peak = Math.max(peak, ++active);
      return promise.finally(() => active--);
    });
    const conn = createConnection({
      getInput: () => ({ movement: { epoch: 7, commands: Array.from({ length: lastSeq - ack }, (_, i) => ({ seq: ack + i + 1 })) } }),
      inWorld: () => true, receive: state => { ack = state.ack; }, status: () => {},
      inputResult: (_, packet) => receipts.push(packet),
    });
    await conn.poll();
    const first = conn.sendInput();
    lastSeq = 2;
    if (failure === '输入超时') {
      t.mock.timers.tick(2499);
      assert.equal(requests[0].signal.aborted, false);
      t.mock.timers.tick(1);
      await first;
    } else {
      online = false;
      await conn.poll();
      await first;
      await conn.sendInput();
      assert.equal(requests.length, 1);
      assert.equal(conn.connected, false);
      // 首包可能已经由服务端接收，重连后先应用快照里的确认序号。
      serverAck = 1;
      online = true;
      await conn.poll();
      assert.equal(conn.connected, true);
      assert.match(polls.at(-1), /since=-1&researchVersion=-1/);
    }
    assert.equal(requests[0].signal.aborted, true);
    assert.equal(requests.length, 2);
    assert.deepEqual(requests[1].packet, { epoch: 7, commands: (ack ? [2] : [1, 2]).map(seq => ({ seq })) });
    lastSeq = 3;
    await conn.sendInput();
    await conn.sendInput();
    requests[1].finish();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(requests.length, 3);
    assert.equal(requests[2].packet.commands.at(-1).seq, 3);
    requests[2].finish();
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(receipts, requests.slice(1).map(r => r.packet));
    assert.equal(active, 0);
    assert.equal(peak, 1);
  });
}

test('an idle second page cannot steal movement and strand the active page prediction',()=>{
  const directory=mkdtempSync(join(tmpdir(),'ashwood-movement-pages-')),store=new WorldStore(join(directory,'worlds.sqlite'));
  try{
    const game=new StreamingWorld(store,{startTier:4});game.create('A','two pages','greywood-21847');
    const active=new MovementPrediction('active'),idle=new MovementPrediction('idle');
    active.reconcile(game.snapshot());active.advance({y:1},.05);
    game.setInput({y:1,movement:active.packet()});game.tick(.033);active.reconcile(game.snapshot());
    idle.reconcile(game.snapshot());idle.advance({},.05);
    game.setInput({movement:idle.packet()});game.tick(.033);
    active.reconcile(game.snapshot());active.advance({y:1},.1);
    const expected=active.position.y;
    game.setInput({y:1,movement:active.packet()});game.tick(.033);
    const confirmed=game.snapshot();active.reconcile(confirmed);
    assert.equal(confirmed.movement.session,'active','idle page must not replace the page receiving input');
    assert.ok(Math.abs(game.runtime.player.y-expected)<1e-8,'actual movement reaches authority');
    assert.equal(active.pending.length,0,'acknowledged input drains instead of accumulating and replaying forever');
  }finally{store.close();rmSync(directory,{recursive:true,force:true});}
});

test('control can pass between pages without replaying the losing page backlog or accepting its late requests',()=>{
  const directory=mkdtempSync(join(tmpdir(),'ashwood-movement-handoff-')),store=new WorldStore(join(directory,'worlds.sqlite'));
  try{
    const game=new StreamingWorld(store,{startTier:4});game.create('A','handoff','greywood-21847');
    const a=new MovementPrediction('page-a'),b=new MovementPrediction('page-b');
    a.reconcile(game.snapshot());a.advance({y:1},.05);game.setInput({y:1,movement:a.packet()});game.tick(.033);a.reconcile(game.snapshot());
    a.advance({y:1},.1);const late=a.packet();
    const delayed=new MovementPrediction('delayed-first-request');delayed.reconcile(game.snapshot());delayed.advance({y:1},.05);const staleClaim=delayed.packet();
    b.reconcile(game.snapshot());b.advance({y:1},.05);game.setInput({y:1,movement:b.packet()});game.tick(.033);
    assert.equal(game.setInput({y:1,movement:staleClaim}),false,'a delayed first claim cannot replace a newer owner');
    a.reconcile(game.snapshot());
    assert.equal(a.pending.length,0,'losing control discards speculative commands that the server will never accept');
    assert.equal(a.position.y,game.runtime.player.y,'observer follows the authoritative pose');
    a.advance({y:1},.05);assert.equal(a.pending.length,0,'a previously held key cannot reclaim control automatically');
    a.beginInput();a.advance({y:-1},.05);const expected=a.position.y;
    assert.equal(game.setInput({y:-1,movement:a.packet()}),true);game.tick(.033);a.reconcile(game.snapshot());
    assert.equal(a.pending.length,0);assert.equal(game.runtime.player.y,expected);
    assert.equal(a.receipt({inputAccepted:false,movement:game.movementState()},late),false,'old responses cannot reset a newly acquired stream');
    game.setInput({y:1,movement:late});game.tick(.033);assert.equal(game.runtime.player.y,expected,'late requests from the old stream stay retired');
  }finally{store.close();rmSync(directory,{recursive:true,force:true});}
});

test('30 Hz authority and 55 ms snapshots preserve every predicted walking frame and design speed',()=>{
  const directory=mkdtempSync(join(tmpdir(),'ashwood-movement-test-'));
  const store=new WorldStore(join(directory,'worlds.sqlite'));
  try{
    const game=new StreamingWorld(store,{startTier:4});
    game.create('A','movement regression','greywood-21847');
    const prediction=new MovementPrediction('walk-session');
    let snapshot=game.snapshot();
    prediction.reconcile(snapshot);
    const start=prediction.position.y;
    // Deliberately different render, network and authority phases; include a 70 ms
    // render interval to catch discarded wall time as well as old-snapshot pulls.
    const frameMs=[6,11,17,6,70,7,16,9,21,8,16,13];
    let elapsed=0,nextTick=33,nextSend=19,nextPoll=41,previous=start;
    while(elapsed<1200){
      const ms=Math.min(frameMs[Math.floor(elapsed)%frameMs.length],1200-elapsed);
      prediction.advance({x:0,y:-1},ms/1000);
      elapsed+=ms;
      if(elapsed>=nextSend){game.setInput({x:0,y:-1,movement:prediction.packet()});nextSend+=55;}
      while(elapsed>=nextTick){game.tick(.033);nextTick+=33;}
      if(elapsed>=nextPoll){snapshot=game.snapshot();prediction.reconcile(snapshot);nextPoll+=55;}
      assert.ok(prediction.position.y<=previous+1e-9,'a received snapshot must not pull a held movement backwards');
      assert.ok(Math.abs(prediction.position.y-(start-elapsed*.0075))<1e-8,'each frame retains the full elapsed walking distance');
      previous=prediction.position.y;
    }
    game.setInput({movement:prediction.packet()});game.tick(.033);
    assert.ok(Math.abs(game.snapshot().world.y-(start-9))<1e-8,'authority confirms exactly 9 m for 1.2 s of walking');
  }finally{store.close();rmSync(directory,{recursive:true,force:true});}
});

test('pausing confirms the last walking inputs without advancing combat or collecting rewards',()=>{
  const directory=mkdtempSync(join(tmpdir(),'ashwood-movement-pause-'));
  const store=new WorldStore(join(directory,'worlds.sqlite'));
  try{
    const game=new StreamingWorld(store,{startTier:4});game.create('A','pause regression','greywood-21847');
    const prediction=new MovementPrediction('pause-session'),before=game.snapshot();prediction.reconcile(before);
    prediction.advance({y:-1},.02);
    game.runtime.props.find(p=>p.kind==='crate').hp=0;
    game.setInput({paused:true,movement:prediction.packet()});game.tick(.033);
    const paused=game.snapshot();
    assert.ok(Math.abs(paused.world.y-28.85)<1e-9,'last pre-pause input is acknowledged');
    assert.equal(paused.movement.ack,1);
    assert.equal(paused.time,before.time);
    assert.equal(paused.profile.salvage,before.profile.salvage,'paused worlds retain pending rewards until resumed');
  }finally{store.close();rmSync(directory,{recursive:true,force:true});}
});

test('战术暂停丢弃未执行的移动、冲刺和挥剑，恢复首帧只走一个 30 Hz 步长', t => {
  const directory=mkdtempSync(join(tmpdir(),'ashwood-pause-queue-'));
  const store=new WorldStore(join(directory,'worlds.sqlite'));
  t.after(()=>{store.close();rmSync(directory,{recursive:true,force:true});});
  const game=new StreamingWorld(store,{startTier:4});
  game.create('A','战术暂停','greywood-21847');
  const w=game.runtime,p=w.player,prediction=new MovementPrediction('pause-owner');
  prediction.reconcile(game.snapshot());
  prediction.advance({y:-1,dash:{dx:0,dy:-1}},.05);
  const late=prediction.packet();
  assert.ok(game.setInput({movement:late}));
  assert.ok(game.attack({x:p.x+2,y:p.y}));
  assert.ok(game.pendingAttack);assert.equal(game.movement.queue.length,1);
  const pose=[p.x,p.y,p.comboStep,p.dashCharges];
  game.togglePause(true);
  assert.equal(store.world('A').state.tacticalPaused,true);
  const frozenTime=w.time;
  for(let i=0;i<100;i++)game.tick(1/30);
  assert.equal(w.time,frozenTime);assert.equal(game.movement.time,frozenTime);
  assert.equal(game.pendingAttack,null);assert.equal(game.movement.queue.length,0);
  assert.deepEqual([p.x,p.y,p.comboStep,p.dashCharges],pose);
  game.togglePause(false);
  assert.equal(store.world('A').state.tacticalPaused,false);
  assert.equal(game.setInput({movement:late}),false);
  game.tick(1/30);
  assert.equal(w.time,frozenTime+1/30);
  assert.deepEqual([p.x,p.y,p.comboStep,p.dashCharges],pose);
  prediction.reconcile(game.snapshot());prediction.advance({y:-1},.05);
  assert.ok(game.setInput({movement:prediction.packet()}));game.tick(1/30);
  assert.equal(game.movement.ack,1);assert.ok(p.y<pose[1]);
  game.togglePause(true);game.recover();
  assert.equal(w.tacticalPaused,false);assert.equal(w.paused,false);
  game.togglePause(true);game.camp();
  assert.equal(store.world('A').state.tacticalPaused,false);
  game.startMission('T1');
  assert.equal(game.snapshot().combat.tacticalPaused,false);assert.equal(game.runtime.paused,false);
});

test('真实暂停接口冻结敌人、弹体、巡修员、机关及剩余冷却；继续后各系统恢复', async t => {
  const directory=mkdtempSync(join(tmpdir(),'ashwood-pause-http-'));
  let server;
  t.after(async()=>{await stopTestChild(server?.child);rmSync(directory,{recursive:true,force:true});});
  // 通过正常检查点让子进程载入一场已经开战的战斗。
  const store=new WorldStore(join(directory,'worlds.sqlite'));
  try{
    const g=new StreamingWorld(store,{startTier:4});g.create('A','暂停实机','greywood-21847');
    const w=g.runtime;
    Object.assign(w.player,{x:40,y:40,hp:70,mana:30,cooldowns:{q:4}});
    g.syncChunks();
    const at=(id,x,y)=>({id,x,y,z:0,surfaceId:'terrain',layer:'ground'});
    w.enemies.push({...at('pause-rusher',43,40),kind:'rusher',hp:100,maxHp:100,homeX:43,homeY:40,cooldown:6},
      {...at('pause-ranger',43,42),kind:'ranger',hp:100,maxHp:100,homeX:43,homeY:42,windup:.01,attackX:-1,attackY:0});
    w.projectiles.push({...at('pause-bolt',39,41),z:1,team:'enemy',vx:1,vy:0,radius:.16,damage:4,until:10,hitIds:[]});
    w.companions.push({...at('pause-ally',35,40),kind:'companion',name:'巡修员',team:'hero',hp:90,maxHp:90,state:'follow',cooldownUntil:5});
    w.props.push({...at('pause-turbine',39,40),kind:'wind-turbine',active:true,chargedUntil:.01});
    g.save();
  }finally{store.close();}
  server=await startTestServer(directory,{ASHWOOD_START_TIER:'4'});
  const state=async()=>(await fetch(server.base+'/api/state')).json();
  async function post(action,data={}){
    const res=await fetch(server.base+'/api/'+action,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(data)});
    const body=await res.json();assert.equal(res.status,200,JSON.stringify(body));return body;
  }
  await post('pause',{paused:true});
  const paused=await state();
  assert.equal(paused.combat.paused,true);assert.equal(paused.combat.tacticalPaused,true);
  assert.equal(paused.world.paused,true);assert.equal(paused.world.tacticalPaused,true);
  assert.match(paused.message,/战术暂停中/);
  const find=(items,id)=>{const item=items.find(e=>e.id===id);assert.ok(item,id);return item;};
  const combat=s=>({
    time:s.time,rusher:find(s.combat.enemies,'pause-rusher'),ranger:find(s.combat.enemies,'pause-ranger'),
    bolt:find(s.combat.projectiles,'pause-bolt'),ally:find(s.combat.companions,'pause-ally'),
    turbine:find(s.combat.props,'pause-turbine'),cooldown:s.world.cooldowns.q-s.time,
    player:[s.world.x,s.world.y,s.world.hp,s.world.mana,s.world.comboStep,s.world.dashCharges],
  });
  const frozen=combat(paused);
  assert.equal(frozen.turbine.active,true);assert.ok(frozen.ranger.windup>0);
  for(const [action,payload] of [['input',{x:1,attack:true}],['attack',{x:42,y:40}],['dash',{dx:1,dy:0}],['cast',{slot:'q'}],['activate',{}]])
    assert.equal((await post(action,payload)).inputAccepted,false,action);
  await new Promise(resolve=>setTimeout(resolve,180));
  assert.deepEqual(combat(await state()),frozen);
  await post('pause');
  let resumed=await state();
  assert.equal(resumed.world.tacticalPaused,false);assert.equal(resumed.combat.paused,false);
  const deadline=AbortSignal.timeout(3000);
  while(resumed.time<=paused.time&&!deadline.aborted){await new Promise(resolve=>setTimeout(resolve,15));resumed=await state();}
  const live=combat(resumed);
  assert.ok(live.time>frozen.time);assert.ok(live.cooldown<frozen.cooldown);
  assert.notEqual(live.rusher.x,frozen.rusher.x);assert.equal(live.ranger.windup,0);
  assert.ok(live.bolt.x>frozen.bolt.x);assert.notEqual(live.ally.x,frozen.ally.x);
  assert.equal(live.turbine.active,false);
  await post('pause',{paused:true});await stopTestChild(server.child);
  server=await startTestServer(directory,{ASHWOOD_START_TIER:'4'});
  const restored=await state();assert.equal(restored.world.paused,false);assert.equal(restored.combat.tacticalPaused,false);
});

test('delayed acknowledgements stay within the HTTP body limit and retries drain without duplicate movement',()=>{
  const directory=mkdtempSync(join(tmpdir(),'ashwood-movement-retry-'));
  const store=new WorldStore(join(directory,'worlds.sqlite'));
  try{
    const game=new StreamingWorld(store,{startTier:4});game.create('A','retry regression','greywood-21847');
    const prediction=new MovementPrediction('retry-session');prediction.reconcile(game.snapshot());
    // Three seconds of high-refresh frames while the state response is delayed.
    for(let i=0;i<600;i++)prediction.advance({y:-1},1/180);
    const expected={x:prediction.position.x,y:prediction.position.y};
    for(let i=0;i<10&&game.snapshot().movement.ack<600;i++){
      const payload={movement:prediction.packet()};
      assert.ok(Buffer.byteLength(JSON.stringify(payload))<=32768,'valid input history must fit the real /api/input request limit');
      game.setInput(payload);game.setInput(payload);game.tick(.033);prediction.reconcile(game.snapshot());
    }
    const confirmed=game.snapshot();assert.equal(confirmed.movement.ack,600);
    assert.ok(Math.hypot(confirmed.world.x-expected.x,confirmed.world.y-expected.y)<1e-8);
    // A refresh has its own sequence range; old in-flight requests cannot reclaim it.
    const stale=prediction.packet(),refreshed=new MovementPrediction('refreshed-session');
    refreshed.reconcile(confirmed);refreshed.advance({y:1,sprint:true},.02);
    const wanted=refreshed.position.y;
    game.setInput({movement:refreshed.packet()});game.tick(.033);
    game.setInput({movement:stale});game.tick(.033);
    assert.equal(game.snapshot().movement.session,'refreshed-session');
    assert.ok(Math.abs(game.snapshot().world.y-wanted)<1e-8);
    game.camp();game.enter('A');
    const reentered=game.snapshot();game.setInput({movement:refreshed.packet()});game.tick(.033);
    assert.equal(game.snapshot().movement.ack,0,'a previous world visit cannot inject commands into a new visit');
    assert.equal(game.snapshot().world.y,reentered.world.y);
  }finally{store.close();rmSync(directory,{recursive:true,force:true});}
});

test('空槽施法保留移动控制，卸下后据点和重启的世界沿用空槽', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'ashwood-empty-slot-'));
  const options = { ASHWOOD_START_TIER: '4' };
  let server = await startTestServer(directory, options);
  t.after(async () => {
    await stopTestChild(server.child);
    rmSync(directory, { recursive: true, force: true });
  });
  const state = async () => (await fetch(server.base + '/api/state')).json();
  async function post(action, body) {
    const response = await fetch(server.base + '/api/' + action, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
    const result = await response.json();
    assert.equal(response.status, 200, JSON.stringify(result));
    return result;
  }
  await post('create', { id: 'A', name: '空槽测试', seed: 'greywood-21847' });
  const id = (await state()).library[0].id;
  await post('equip', { id, slot: 'q' });
  assert.equal((await state()).profile.equipped.q, id);
  await post('unequip', { slot: 'q' });
  const prediction = new MovementPrediction('empty-q');
  prediction.reconcile(await state());
  const startY = prediction.position.y;
  prediction.advance({ y: -1 }, .05);
  const packet = prediction.packet();
  const result = await post('cast', { slot: 'q', movement: packet });
  assert.equal(result.inputAccepted, true);
  assert.equal(prediction.receipt(result, packet), false);
  assert.equal(prediction.receipt({ ...result, inputAccepted: false }, packet), false);
  assert.equal(prediction.suspended, false);
  assert.ok(prediction.sequence > 0);
  assert.match((await state()).message, /Q 槽尚未装配魔法/);
  prediction.advance({ y: -1 }, .05);
  prediction.advance({ y: -1, dash: { dx: 0, dy: -1 } }, .05);
  assert.equal((await post('input', { movement: prediction.packet() })).inputAccepted, true);
  const deadline = AbortSignal.timeout(3000);
  let snapshot;
  do {
    snapshot = await state();
    if (snapshot.movement.ack >= prediction.sequence) break;
    await new Promise(resolve => setTimeout(resolve, 20));
  } while (!deadline.aborted);
  assert.equal(snapshot.movement.ack, prediction.sequence);
  assert.ok(snapshot.world.y < startY - 1);
  assert.ok(snapshot.world.dashCharges < snapshot.world.dashMaxCharges);
  assert.ok(!snapshot.combat.skills.some(s => s.slot === 'q'));
  await post('camp', {});
  assert.equal((await state()).profile.equipped.q, undefined);
  await stopTestChild(server.child);
  server = await startTestServer(directory, options);
  await post('enter', { id: 'A' });
  snapshot = await state();
  assert.equal(snapshot.profile.equipped.q, undefined);
  assert.ok(!snapshot.combat.skills.some(s => s.slot === 'q'));
});

test('MovementPrediction 单向长期未确认积压超时自动清空死队列并切新控制会话重同步', t => {
  let fakeNow = 1000;
  t.mock.method(Date, 'now', () => fakeNow);
  const store = new WorldStore(':memory:');
  t.after(() => store.close());
  const game = new StreamingWorld(store, { startTier: 4 });
  game.create('A', 'stale-heal', 'seed-heal');
  const pred = new MovementPrediction('stale-sess-1');
  pred.reconcile(game.snapshot());
  pred.beginInput();
  pred.advance({ x: 1, y: 0 }, .05);
  pred.advance({ x: 1, y: 0 }, .05);
  assert.equal(pred.pending.length, 2);

  // 服务端尚未 ack（仍是老 ack），前 2 秒内正常保留 pending
  pred.reconcile(game.snapshot());
  fakeNow += 2000;
  pred.reconcile(game.snapshot());
  assert.equal(pred.pending.length, 2);

  // 超过 3 秒持续无 ack 前进，自动自愈清空并分配新会话重同步
  fakeNow += 1500;
  pred.reconcile(game.snapshot());
  assert.equal(pred.pending.length, 0);
  assert.equal(pred.actions.length, 0);
  assert.equal(pred.sequence, 0);
  assert.notEqual(pred.session, 'stale-sess-1');
});
