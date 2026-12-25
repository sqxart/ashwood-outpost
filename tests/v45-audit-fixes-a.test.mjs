import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { MemoryStore } from '../src/memory-store.mjs';
import { WorldStore } from '../src/store.mjs';
import { registerHooks } from 'node:module';
import { once, EventEmitter } from 'node:events';
import http from 'node:http';
import https from 'node:https';
import { completeTurn } from '../providers.mjs';
import { clearUnequippedFields } from '../src/relic-effects.mjs';
import { mergeAbyssBoons } from '../src/abyss-spiral.mjs';
import { Profile } from '../src/profile.mjs';
import { Research } from '../src/research.mjs';
import { StreamingWorld } from '../src/world.mjs';
import { digest } from '../src/job-ledger.mjs';
import { SessionHub } from '../src/session-hub.mjs';
import { encodeSpellShareCode } from '../src/spell-share.mjs';
import { trialAbility } from '../trial.mjs';
import { castAs, stepWorld, buildCasterContext, resolveCasterEntity } from '../world.mjs';
import { createSpellExecutor } from '../src/spell-ops.mjs';
import { onDamage } from '../src/nemesis.mjs';
import { startTestServer, stopTestChild } from './verify-process.mjs';

const seeds = JSON.parse(readFileSync(new URL('../fixtures/seed-spells.json',import.meta.url)));
function temporary(t) {
  const dir = mkdtempSync(join(tmpdir(),'ashwood-audit-a-'));
  t.after(() => rmSync(dir,{recursive:true,force:true}));
  return dir;
}
function gameFor(t) {
  const store = new MemoryStore();
  store.saveLibrary(seeds);
  const game = new StreamingWorld(store,{startTier:4,warmInspections:false});
  t.after(() => { game.cancelInspections(); store.close(); });
  return game;
}

test('同包第一步后施法击碎木箱，其余步可穿过原碰撞体', t => {
  const game = gameFor(t);
  const spell = {...seeds[0], id:'audit-crate', name:'破箱', source:"function step(view,event,memory){return {memory,ops:event.type==='cast'?[{type:'burst',x:view.hero.x+1,y:view.hero.y,radius:1,damage:5}]:[]}}"};
  game.enterTrialRange(spell);
  const w = game.runtime, {x,y} = w.player;
  const crate = {id:'crate-a',kind:'crate',x:x+1,y,z:0,hp:1,maxHp:1};
  w.props.push(crate);
  const commands = Array.from({length:8},(_,i)=>({seq:i+1,dt:.05,x:i===0?0:1,y:0}));
  assert.ok(game.setInput({movement:{epoch:game.movement.epoch,session:'test',baseSession:null,claim:true,commands,
    actions:[{id:1,seq:1,type:'cast',slot:'q',target:{x:x+1,y}}]}}));
  game.consumeMovement();
  assert.equal(w.props.find(e=>e.id===crate.id).hp,0,game.message);
  assert.equal(crate.hp,1,'施法事务替换了障碍对象');
  assert.ok(w.player.x>x+1,`玩家停在 ${w.player.x}`);
});

test('宿敌死亡撤销预警及控制，非玩家停机抑制 tick 并保留 impact 分发', () => {
  const e = {id:'def',kind:'defector',hp:0,pendingCast:{telegraphId:'warn'}};
  const ctx = buildCasterContext('nemesis',e), active = {caster:ctx,id:'cast',finished:false};
  const other = {caster:buildCasterContext('nemesis',{id:'other'}),finished:false};
  const w = {time:2,enemies:[e],effects:[{id:'warn'}],active:[active,other]};
  onDamage(w,e);
  assert.equal(active.finished,true);
  assert.equal(other.finished,false);
  assert.deepEqual(w.effects,[]);
  const dispatch = createSpellExecutor({resolveCasterEntity});
  for (const [hp,stasis] of [[0,false],[10,true]]) {
    Object.assign(e,{hp,stasis});
    active.finished=false;
    dispatch(w,active,[{type:'end'}],{type:'tick'});
    assert.equal(active.finished,false);
    dispatch(w,active,[{type:'end'}],{type:'impact'});
    assert.equal(active.finished,true);
  }
});

test('幼体在自爆截止步先消散，检查点清除旧行，正式敌人保留死亡记录', t => {
  const game=gameFor(t);
  game.startMission('T1');
  const w=game.runtime, {x,y,z}=w.player;
  const larva={id:'audit-larva',name:'幼体',kind:'rusher',archetype:'spore-bomber',hp:22,maxHp:22,
    x,y,z,homeX:x,homeY:y,echoUntil:w.time+1/30,fuseUntil:w.time+1/30};
  w.enemies.push(larva,{...larva,id:'audit-guard',archetype:null,echoUntil:undefined,hp:0,salvaged:true});
  game.save();
  assert.ok(game.store.entitiesByIds('T1',[larva.id]).has(larva.id));
  const hp=w.player.hp,salvage=game.profile.state.salvage;
  game.setInput({}); game.tick(1/30); game.save();
  assert.equal(w.player.hp,hp);
  assert.equal(game.profile.state.salvage,salvage);
  assert.equal(w.fields.some(f=>f.element==='plant'),false);
  assert.equal(w.enemies.some(e=>e.id===larva.id),false);
  assert.equal(game.snapshot().combat.enemies.some(e=>e.id===larva.id),false);
  const rows=game.store.entitiesByIds('T1',[larva.id,'audit-guard']);
  assert.equal(rows.has(larva.id),false);
  assert.equal(rows.get('audit-guard').hp,0);
});

test('正常升降可读档续乘，死亡返营落盘后强制位移清零', t => {
  const game=gameFor(t);
  game.startMission('T1');
  const w=game.runtime;
  Object.assign(w.player,{lift:{to:{x:75,y:80,z:5}},dashUntil:99,lungeUntil:100,fall:{speed:3}});
  game.save();
  const resumed=new StreamingWorld(game.store,{warmInspections:false});
  assert.deepEqual(resumed.runtime.player.lift,w.player.lift);
  w.defeated=w.paused=true;game.camp();game.enter('T1');
  const p=game.runtime.player;
  assert.deepEqual([p.x,p.y,p.lift,p.fall,p.dashUntil,p.lungeUntil],[16,29,null,null,0,0]);
});

test('靶场原地重开切换 runId，消耗本场瞬态删除记录', t => {
  const game=gameFor(t);game.enterTrialRange(seeds[0]);
  const first=game.snapshot().mission.runId;
  game.runtime.removedEntityIds=['decoy-1'];game.stepTrialRange(1/30);
  assert.equal(game.runtime.removedEntityIds,undefined);
  game.enterTrialRange(seeds[0]);assert.ok(first);assert.notEqual(game.snapshot().mission.runId,first);
});

test('研究线程连续写盘失败也能退款、更新账本、释放调度槽并保留完整文件', {timeout:5000}, async t => {
  const dir=temporary(t),file=join(dir,'worker.mjs'),calls=[];
  writeFileSync(file,"import {parentPort} from 'node:worker_threads';setTimeout(()=>{},6000);parentPort.postMessage({type:'progress',progress:{stage:'测试进度'}});");
  const r=new Research(dir,{workerURL:pathToFileURL(file),scheduler:{acquire:()=>calls.push('acquire'),release:()=>calls.push('release')},
    onRefund:()=>{calls.push('refund');return 3;},onFinish:()=>calls.push('finish')});
  const job=r.start('向前发射一个小火球',null,{reserved:3});
  const done=r.workers.get(job.id).done;
  const before=readFileSync(r.file);
  r.writeJobsFile=()=>{throw Error('测试写入失败');};
  await done;
  assert.equal(job.status,'failed');assert.equal(job.refunded,true);assert.equal(r.workers.size,0);
  assert.deepEqual(calls,['acquire','refund','finish','release']);assert.deepEqual(readFileSync(r.file),before);
});

test('内存与 SQLite 的建档和迁移流水失败均完整回滚，可重试', t => {
  for(const legacy of [false,true])for (const store of [new MemoryStore(),new WorldStore(':memory:')]) {
    t.after(()=>store.close());
    if(legacy)store.createWorld('old','已有世界','seed');
    const append=store.appendLedger.bind(store);
    store.appendLedger=()=>{throw Error('创建流水失败');};
    assert.throws(()=>new Profile(store),/创建流水失败/);
    assert.ok(!store.getProfileState());assert.equal(store.listLedger(10).length,0);
    store.appendLedger=append;
    assert.equal(new Profile(store).state.legacy,legacy);assert.equal(store.listLedger(10).length,1);
  }
});

test('AW1 极限按 UTF-8 JSON 请求体计量，超出载体预算的短码不签发', () => {
  const sample={...seeds[0]};
  // 每个汉字为三个 UTF-8 字节；逐步逼近上限，构造码本身仍小于 32 KiB 的反例。
  const make=n=>({...sample,source:sample.source+'/*'+'灰'.repeat(n)+'*/'});
  const base=encodeSpellShareCode(make(0));
  const count=Math.floor((32768-Buffer.byteLength(JSON.stringify({code:base})))/4);
  const good=encodeSpellShareCode(make(count));
  assert.ok(Buffer.byteLength(JSON.stringify({code:good}))<=32768);
  assert.ok(good.length+4<=32768);
  assert.throws(()=>encodeSpellShareCode(make(count+1)),/32768/);
});

test('试演拒绝未知或继承来的比较器，自有布尔比较仍有效', () => {
  for (const op of ['toString','constructor','valueOf','gte']) {
    const report=trialAbility(seeds[0],2,{duration:.5,checks:[{metric:'elapsed',op,value:0}]});
    if(op==='gte')assert.ok(report.passed,report.errors.join());
    else {assert.equal(report.passed,false);assert.match(report.errors.join(),/check.op/);}
  }
});

test('非法首次写入不会挤走现有访客；切档别名过期后原存档仍可访问', async t => {
  const dir=temporary(t);let now=100;
  const hub=new SessionHub({directory:dir,maxActive:1,now:()=>now});
  try {
    const room='audit-room-012345678901',h=await hub.open(room);
    await assert.rejects(hub.identify(null,{write:true,action:true,validateFirstWrite(){throw Error('业务预检失败');}}),/业务预检失败/);
    assert.deepEqual([...hub.handles.keys()],[h.key]);
    const alias=await hub.switchSession({roomCode:room});
    assert.equal(hub.knownKey(alias.sessionCode),h.key);
    now+=30*86400000;
    assert.equal(hub.knownKey(alias.sessionCode),null);
    assert.equal((await hub.open(room)).key,h.key);
    hub.persistIndex();assert.deepEqual(JSON.parse(readFileSync(hub.indexFile)).cookies,{});
  }finally{await hub.shutdown();}
});

test('单机靶场按活动续期，SSE 在线及短断保留，超过五分钟确实退出',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'ashwood-range-idle-'));
  const clock=join(dir,'clock.mjs'),offsetFile=join(dir,'offset');
  // 仅平移测试子进程的挂钟，30 Hz 仿真仍按真实单调时钟调度。
  writeFileSync(offsetFile,'0');
  writeFileSync(clock,`import {readFileSync} from 'node:fs';const real=Date.now;
    Date.now=()=>real()+Number(readFileSync(${JSON.stringify(offsetFile)},'utf8'));`);
  let server;const stream=new AbortController();
  try{
    server=await startTestServer(dir,{NODE_OPTIONS:'--import='+pathToFileURL(clock).href});
    const api=async(path,data)=>{const res=await fetch(server.base+'/api/'+path,data?{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(data)}:{});assert.equal(res.status,200);return res.json();};
    await api('trial-range',{mode:'equipped'});
    const id=(await api('state')).mission.runId;
    writeFileSync(offsetFile,'240000');assert.equal((await api('state')).mission.runId,id);
    writeFileSync(offsetFile,'480000');await delay(80);assert.equal((await api('state')).mission.runId,id);
    const response=await fetch(server.base+'/api/stream',{signal:stream.signal});assert.equal(response.status,200);
    writeFileSync(offsetFile,'900000');await delay(100);
    assert.equal((await api('state')).mission.runId,id);stream.abort();
    writeFileSync(offsetFile,'940000');await delay(100);assert.equal((await api('state')).mission.runId,id);
    writeFileSync(offsetFile,'1250000');await delay(120);
    assert.equal((await api('state')).location,'camp');
  }finally{stream.abort();await stopTestChild(server?.child);rmSync(dir,{recursive:true,force:true});}
});

test('宿敌死亡后，已发出的弹体仍触发原 impact，失活控制不产生 tick 爆发',t=>{
  const game=gameFor(t);game.enterTrialRange(seeds[0]);
  const w=game.runtime,{x,y,z,surfaceId}=w.player;
  w.enemies=[{id:'def',kind:'defector',hp:8,maxHp:8,x:x-1,y,z,surfaceId}];
  const ctx=buildCasterContext('nemesis',w.enemies[0]);
  const skill={...seeds[0],id:'audit-impact',manaCost:30,duration:3,source:`function step(v,e,m){
    var ops=[];
    if(e.type==='cast')ops.push({type:'projectile',tag:'sent',vx:6,vy:0,damage:1,life:2});
    if(e.type==='tick')ops.push({type:'burst',x:v.hero.x,y:v.hero.y,radius:1,damage:1,element:'fire'});
    if(e.type==='impact')ops.push({type:'burst',x:e.hits[0].x,y:e.hits[0].y,radius:1,damage:1,element:'ice'});
    return {ops:ops,memory:m};
  }`};
  const active=castAs(w,ctx,skill,{x:1,y:0,targetX:x,targetY:y});
  assert.ok(active);assert.equal(w.projectiles.length,1);
  w.enemies[0].hp=0;onDamage(w,w.enemies[0]);assert.equal(active.finished,true);
  for(let i=0;i<10;i++)stepWorld(w,{},1/30);
  assert.deepEqual(w.effects.filter(e=>e.abilityId===active.abilityId&&e.kind==='burst').map(e=>e.element),['ice']);
});

test('拆除羁绊清除专属连携，长剑弹速在无限叠层前封顶',()=>{
  const r={lastCastElement:'fire',dodgeEmpoweredUntil:10,lastDashId:'old'};
  const w={player:{},ext:{relicRuntime:r},effects:[]};
  clearUnequippedFields(w,[],[{school:'dual-resonance',activeTier:2},{school:'blade-dash',activeTier:2}]);
  assert.equal(r.lastCastElement,'fire');assert.equal(r.dodgeEmpoweredUntil,undefined);
  clearUnequippedFields(w,[],[]);assert.equal(r.lastCastElement,undefined);
  const speed=n=>mergeAbyssBoons(Array(n).fill('boon-longsword-pierce')).swordMods.longswordWaveSpeedMult;
  assert.equal(speed(1),1.25);assert.equal(speed(4000),4);
});

test('直连和 CONNECT 代理在读到过量字节时停止，原始响应不会进入日志',async t=>{
  const savedKey=process.env.OPENAI_API_KEY,savedProxy=process.env.OPENAI_PROXY_URL;
  process.env.OPENAI_API_KEY='offline-fixture';
  t.after(()=>{for(const [key,value] of [['OPENAI_API_KEY',savedKey],['OPENAI_PROXY_URL',savedProxy]]){
    if(value===undefined)delete process.env[key];else process.env[key]=value;
  }});
  const run=()=>completeTurn({provider:'openai',model:'fixture',messages:[],tools:[],onRaw:()=>assert.fail('过量响应不应落盘')});
  const chunk=new Uint8Array(1024*1024);
  let cancelled=false;
  const mock=t.mock.method(globalThis,'fetch',async()=>new Response(new ReadableStream({
    pull(controller){controller.enqueue(chunk);},cancel(){cancelled=true;},
  })));
  await assert.rejects(run(),{code:'MODEL_RESPONSE_TOO_LARGE'});assert.equal(cancelled,true);
  mock.mock.restore();
  // 代理测试只模拟 CONNECT 与分块响应事件，不打开网络连接。
  process.env.OPENAI_PROXY_URL='http://localhost:80';
  const socket={destroy(){}};
  t.mock.method(http,'request',()=>{
    const tunnel=new EventEmitter();tunnel.destroy=()=>{};
    tunnel.end=()=>queueMicrotask(()=>tunnel.emit('connect',{statusCode:200},socket,Buffer.alloc(0)));
    return tunnel;
  });
  let destroyed=false;
  t.mock.method(https,'request',(_url,_options,receive)=>{
    const upstream=new EventEmitter();upstream.destroy=()=>{};
    upstream.end=()=>queueMicrotask(()=>{
      const res=new EventEmitter();res.statusCode=200;res.destroy=()=>{destroyed=true;};
      receive(res);for(let i=0;i<3;i++)res.emit('data',chunk);
    });
    return upstream;
  });
  await assert.rejects(run(),{code:'MODEL_RESPONSE_TOO_LARGE'});assert.equal(destroyed,true);
});

test('真实单机停服先取消在途研究、退还预留并保存，再释放目录锁',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'ashwood-stop-order-'));
  const fixture=join(dir,'preload.mjs'),stopFlag=join(dir,'stop');
  // 使用独立离线 runner，保留正常的 HTTP、任务取消、SQLite 与服务器停机路径。
  writeFileSync(fixture,`import {existsSync} from 'node:fs';
    import {Research} from ${JSON.stringify(new URL('../src/research.mjs',import.meta.url).href)};
    const launch=Research.prototype.launch;
    Research.prototype.launch=function(...args){this.runner=()=>new Promise(()=>{});return launch.apply(this,args);};
    const timer=setInterval(async()=>{if(existsSync(${JSON.stringify(stopFlag)})){clearInterval(timer);const {stop}=await import(${JSON.stringify(new URL('../server.mjs',import.meta.url).href)});await stop();}},20);
  `);
  let server,store;
  try{
    server=await startTestServer(dir,{ASHWOOD_START_TIER:'1',NODE_OPTIONS:'--import='+pathToFileURL(fixture).href});
    const result=await fetch(server.base+'/api/research',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({request:'施放一枚火球'})});
    const body=await result.json();assert.equal(result.status,200,JSON.stringify(body));
    const exited=once(server.child,'exit');writeFileSync(stopFlag,'1');
    assert.equal((await exited)[0],0,readFileSync(server.log,'utf8'));
    store=new WorldStore(join(dir,'worlds.sqlite'));
    assert.equal(store.db.prepare('PRAGMA journal_mode').get().journal_mode,'wal');
    assert.equal(store.db.prepare('PRAGMA synchronous').get().synchronous,2);
    const state=store.getProfileState();assert.equal(state.reservedPoints,0);
    const reservation=state.researchReservations[body.jobId];assert.equal(reservation.status,'refunded');
    assert.match(readFileSync(join(dir,'research.json'),'utf8'),/"cancelled"/);
  }finally{store?.close();await stopTestChild(server?.child);rmSync(dir,{recursive:true,force:true});}
});

test('字符串 Cookie 索引迁移一次，重启不会延长有效期',async t=>{
  const dir=temporary(t),index=join(dir,'sessions.json'),code='legacy'.padEnd(22,'x'),key='a'.repeat(32);
  writeFileSync(index,JSON.stringify({cookies:{[digest(code)]:key},exports:{}}));
  let now=100,hub;
  try{
    hub=new SessionHub({directory:dir,now:()=>now});assert.equal(hub.knownKey(code),key);
    const deadline=JSON.parse(readFileSync(index)).cookies[digest(code)].expiresAt;
    assert.equal(deadline,now+30*86400000);
    await hub.shutdown();now=deadline-1;
    hub=new SessionHub({directory:dir,now:()=>now});assert.equal(hub.knownKey(code),key);
    now=deadline;hub.persistIndex();assert.deepEqual(JSON.parse(readFileSync(index)).cookies,{});
    assert.equal(hub.knownKey(code),null);
  }finally{await hub?.shutdown();}
});

test('回放报告写失败仍逐一清理资源，空间修订失败仍运行第二项并返回失败码',async t=>{
  const verify=new URL('../scripts/verify-recovery-browser.mjs',import.meta.url).href;
  const revise=new URL('../scripts/revise-spatial.mjs',import.meta.url).href;
  const calls=[],child=new EventEmitter();
  Object.assign(child,{pid:1,exitCode:null,signalCode:null,stdout:new EventEmitter(),stderr:new EventEmitter(),
    kill(){calls.push('kill');queueMicrotask(()=>child.emit('exit'));}});
  const fsMock={mkdtempSync:()=>'test-temp',mkdirSync(){},rmSync:()=>calls.push('remove'),
    writeFileSync(){throw Error('无法写报告');},readFileSync:()=>''};
  const originalCode=process.exitCode;
  // 运行实际脚本入口，只替换外部浏览器、进程、文件及模型服务。
  const hooks=registerHooks({resolve(specifier,ctx,next){
    const sources=ctx.parentURL===verify?{
      'node:fs':"export const {mkdtempSync,mkdirSync,readFileSync,writeFileSync,rmSync}=globalThis.auditScripts.fsMock",
      'node:child_process':"export const execFileSync=()=>'',spawn=globalThis.auditScripts.spawn",
      'playwright-core':"export const chromium=globalThis.auditScripts.chromium",
    }:ctx.parentURL===revise?{
      'node:fs':"export default globalThis.auditScripts.revisionFs",
      '../coding-agent.mjs':"export const runCodingAgent=globalThis.auditScripts.revision",
    }:{};
    return Object.hasOwn(sources,specifier)?{url:'data:text/javascript,'+encodeURIComponent(sources[specifier]),shortCircuit:true}:next(specifier,ctx);
  }});
  const jobs=[];
  globalThis.auditScripts={fsMock,spawn(){queueMicrotask(()=>child.emit('spawn'));return child;},
    chromium:{launch:async()=>({newPage(){throw Error('浏览器测试中断');},close(){calls.push('close');}})},
    revisionFs:{readFileSync:()=>JSON.stringify([{name:'烬落火雨'},{name:'灼焰领域'}]),writeFileSync(){}},
    async revision({previous}){jobs.push(previous.name);if(jobs.length===1)throw Error('模拟失败');return {};},
  };
  t.mock.method(globalThis,'fetch',async()=>Response.json({ok:true,app:'greywood-layers'}));
  try{
    await assert.rejects(import(verify),/无法写报告/);
    assert.deepEqual(calls,['close','kill','remove']);
    await import(revise);
    assert.deepEqual(jobs,['烬落火雨','灼焰领域']);assert.equal(process.exitCode,1);
  }finally{hooks.deregister();delete globalThis.auditScripts;process.exitCode=originalCode;}
});
