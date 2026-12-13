import test from 'node:test';
import assert from 'node:assert/strict';
import dns from 'node:dns';
import { once, getEventListeners } from 'node:events';
import { spawn } from 'node:child_process';
import { closeSync, existsSync, mkdtempSync, openSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { resolveAndValidatePublicAddress, validateByokGatewayHeaders, BYOK_HEADERS } from '../src/llm-safety.mjs';
import { SessionHub } from '../src/session-hub.mjs';
import { StreamingWorld } from '../src/world.mjs';
import { WorldStore } from '../src/store.mjs';
import { applySnapshotChanges } from '../public/snapshot.mjs';

const headers = {
  [BYOK_HEADERS.baseUrl]: 'https://offline.example', [BYOK_HEADERS.apiKey]: 'offline-test-key', [BYOK_HEADERS.model]: 'offline',
};
const publicRecords = [{address:'1.1.1.1',family:4}];
const cookieOf = response => response.headers.get('set-cookie').split(';')[0];

/** 使用系统空闲端口与独立临时库，在真实服务进程内观察引用、计费及编码。 */
async function runHttpCase(t, name) {
  const dir = mkdtempSync(join(tmpdir(), 'ashwood-batch3a-'));
  const log = join(dir,'server.log'), fd = openSync(log,'w');
  let child, exited;
  t.after(async () => {
    if (child?.exitCode === null && child.signalCode === null) child.kill();
    try { await exited; } finally { rmSync(dir, {recursive:true,force:true}); }
  });
  try {
    child = spawn(process.execPath, [fileURLToPath(import.meta.url), name], {
      windowsHide:true, stdio:['ignore',fd,fd],
      env:{...process.env, LAYERS_DATA_DIR:dir, ASHWOOD_USAGE_DIR:dir, LAYERS_PORT:'0', ASHWOOD_BIND:'127.0.0.1',
        ASHWOOD_MULTIUSER:'1', ASHWOOD_MAX_ACTIVE:'1', ASHWOOD_START_TIER:name==='dns'?'1':'4'},
    });
    exited = once(child, 'exit');
  } finally { closeSync(fd); }
  const [code] = await exited;
  assert.equal(code, 0, readFileSync(log,'utf8'));
}

/** 等待真实套接字的关闭事件到达，避免依赖固定延时。 */
async function waitUntil(predicate) {
  const until = Date.now() + 2000;
  while (!predicate()) {
    assert.ok(Date.now() < until, '等待断连释放会话引用超时');
    await delay(5);
  }
}

/** 在 DNS 返回前关闭请求，再让解析成功；逐项核对临时和持久句柄。 */
async function dnsCase({get,post,context}) {
  const cookie = cookieOf(await get('/api/state'));
  const h = context.handle, hub = context.hub;
  for (const route of ['/api/research','/api/research','/api/research-resume']) {
    const before = structuredClone([...hub.limiter.buckets]);
    const points = h.game.profile?.state.researchPoints;
    const started = Promise.withResolvers(), pending = Promise.withResolvers();
    dns.promises.lookup = () => { started.resolve(); return pending.promise; };
    const client = new AbortController();
    const response = post(route, cookie, {request:'离线预检断开测试',jobId:'test-job'}, headers, client.signal);
    const rejected = assert.rejects(response, {name:'AbortError'});
    await started.promise;
    assert.equal(h.refs, 1);
    client.abort();
    await rejected;
    await waitUntil(() => h.refs === 0);
    pending.resolve(publicRecords);
    await delay(0);
    assert.deepEqual([...hub.limiter.buckets], before);
    assert.equal(h.game.profile?.state.researchPoints, points);
    assert.equal(h.game.profile?.state.reservedPoints ?? 0, 0);
    assert.equal(h.research.jobs.length, 0);
    assert.equal(h.ledger.jobs.size, 0);
    assert.equal(h.quotaUsed, 0);
    if (h.ephemeral) {
      assert.equal(existsSync(join(h.dir,'worlds.sqlite')), false);
      assert.equal((await post('/api/session/export',cookie)).status, 200);
      // 保留一个可续作目标，使两条路由都必须依赖预检结果。
      h.research.findJob = () => ({id:'test-job'});
      h.research.resume = () => assert.fail('断连后不能续作');
      h.research.start = () => assert.fail('断连后不能启动');
    }
  }
  // 已正常读完正文仍应返回业务结果；持有连接的超时请求应收到安全的 504。
  dns.promises.lookup = () => new Promise(() => {});
  const timed = await post('/api/research',cookie,{request:'超时测试请求'},headers);
  assert.equal(timed.status,504);
  assert.match((await timed.json()).error,/超时/);
  assert.equal(h.refs,0);
  dns.promises.lookup = async () => publicRecords;
  const valid = await post('/api/research',cookie,{request:'短'},headers);
  assert.match((await valid.json()).error,/4—4000/);
}

/** 校验离页保存、进图后落盘和切档指纹的真实 HTTP 行为。 */
async function saveCase({get,post,context}) {
  const anonymous = await post('/api/save');
  assert.equal(anonymous.status,200);
  assert.deepEqual(await anonymous.json(),{ok:true});
  const first = await get('/api/state'), cookie = cookieOf(first);
  const {sessionId} = await first.json(), beacon = '/api/save?sessionId=' + sessionId;
  const h = context.handle, hub = context.hub;
  assert.equal((await post(beacon,cookie)).status,200);
  assert.equal(existsSync(hub.players),false);
  assert.ok(![...hub.limiter.buckets.keys()].some(k => k.startsWith('create:')));
  assert.equal((await post('/api/create',cookie,{id:'A',seed:'save-case'})).status,200);
  h.game.runtime.player.mana = 7;
  assert.equal((await post(beacon,cookie)).status,200);
  assert.equal(h.store.world('A').state.player.mana,7);
  // 冷打开已有存档时，即使首个请求是信标也必须进入真实存档。
  assert.ok(hub.evict(h.key));
  assert.equal((await post(beacon,cookie)).status,200);
  assert.equal(context.handle.ephemeral,false);
  assert.equal(context.handle.store.world('A').state.player.mana,7);
  assert.equal((await post('/api/camp',cookie)).status,200);
  const switched = await post('/api/session/switch',cookie,{roomCode:'another-save-3a'});
  assert.equal(switched.status,200);
  assert.equal((await post(beacon,cookieOf(switched))).status,409);
}

/** 占满容量后静态 GET、HEAD 与公开统计均不触发会话识别。 */
async function staticCase({get,post,context}) {
  const cookie = cookieOf(await get('/api/state'));
  assert.equal((await post('/api/create',cookie,{id:'A',seed:'static-case'})).status,200);
  const h = context.handle, calls = context.identifications;
  for (const path of ['/','/review','/review/','/style.css','/shared/movement.mjs','/public/monster-catalog.mjs','/assets/outpost-theme.css','/api/model-stats']) {
    const res = await get(path);
    assert.equal(res.status,200,path);
    assert.equal(res.headers.has('set-cookie'),false);
    assert.ok((await res.text()).length > 0);
  }
  const head = await get('/style.css', {method:'HEAD'});
  assert.equal(head.status,200);
  assert.equal(await head.text(),'');
  assert.equal((await get('/missing-batch3a.css')).status,404);
  assert.equal((await get('/..%2foutside.css')).status,403);
  assert.equal(context.identifications,calls);
  assert.equal((await (await get('/api/health')).json()).activeSessions,1);
  assert.equal((await get('/api/state')).status,503);
  assert.equal(context.hub.handles.get(h.key),h);
  assert.equal((await (await get('/api/state',{headers:{cookie}})).json()).world.seed,'static-case');
}

/** 分别记录候选全量、增量与动作封套的编码次数，并从客户端基线还原。 */
async function wireCase({get,post,context}) {
  const cookie = cookieOf(await get('/api/state'));
  assert.equal((await post('/api/session/export',cookie)).status,200);
  const h = context.handle, stringify = JSON.stringify;
  const records = [];
  JSON.stringify = function(value,...args) {
    const wire = stringify(value,...args);
    if (value?._order || value?._snapshot) records.push([value._snapshot?'封套':value._delta?'增量':'全量',wire.length]);
    return wire;
  };
  try {
    for (const inline of [false,true]) for (const shape of ['短增量','长增量','转全量']) {
      const width = shape === '短增量' ? 4 : 120;
      const state = {location:'world',padding:shape === '转全量'?'':'垫'.repeat(16000),
        changing:{entries:Array.from({length:96},()=>({label:'原'.repeat(width)}))}};
      h.game.snapshot = () => state;
      const initial = await (await get('/api/state?delta=1',{headers:{cookie}})).json();
      const {_order:base,_generation,...previous} = initial;
      for (const row of state.changing.entries) row.label = '新'.repeat(width);
      const expected = await (await get('/api/state',{headers:{cookie}})).json();
      records.length = 0;
      const response = inline
        ? await post('/api/pause',cookie,{}, {'x-ashwood-inline-snapshot':'1','x-ashwood-base':String(base)})
        : await get('/api/state?delta=1&base='+base,{headers:{cookie}});
      assert.equal(response.status,200);
      assert.match(response.headers.get('content-type'),/^application\/json/);
      assert.equal(response.headers.get('cache-control'),'no-store');
      const result = JSON.parse(await response.text());
      const {_delta,_base,_order:order,_generation:generation,...full} = inline ? result._snapshot : result;
      if (inline) {
        assert.equal(result.ok,true);
        assert.equal(result.research,null);
      }
      assert.ok(order>base);
      assert.deepEqual(records.map(([type])=>type),shape==='短增量'?['增量']:['增量','全量']);
      if (shape !== '短增量') assert.ok(records[0][1]>8192);
      if (shape==='转全量') {
        assert.ok(records[1][1]<=records[0][1]);
        assert.equal(generation,_generation);
        assert.equal(_delta,undefined);
        assert.deepEqual(full,expected);
      } else {
        if (shape==='长增量') assert.ok(records[0][1]<records[1][1]);
        assert.equal(_base,base);
        assert.equal(_delta.length,96);
        assert.deepEqual(applySnapshotChanges(previous,_delta),expected);
      }
    }
  } finally { JSON.stringify = stringify; }
}

/** 在独立服务进程保存真实句柄的引用，测试结束时走正常停服流程。 */
async function serveCase(scenario) {
  const context = {identifications:0};
  const identify = SessionHub.prototype.identify;
  SessionHub.prototype.identify = async function(...args) {
    context.hub = this;
    context.identifications++;
    const result = await identify.apply(this,args);
    context.handle = result.handle;
    return result;
  };
  const {server,stop} = await import('../server.mjs');
  if (!server.listening) await once(server,'listening');
  const base = 'http://127.0.0.1:'+server.address().port;
  const get = (path,options) => fetch(base+path, options);
  const post = (path,cookie,data={},headers={},signal) => get(path,{method:'POST',signal,
    headers:{origin:base,'content-type':'application/json',...(cookie?{cookie}:{}),...headers},body:JSON.stringify(data)});
  let code = 0;
  try { await scenario({get,post,context}); }
  catch (error) { console.error(error); code = 1; }
  finally { await stop(code); }
}

const cases = {dns:dnsCase,save:saveCase,static:staticCase,wire:wireCase};
if (Object.hasOwn(cases,process.argv[2])) {
  await serveCase(cases[process.argv[2]]);
} else {
  test('P2-12 解析取消、超时均移除监听，离线占位域名保持可用',async () => {
    const controller = new AbortController(), pending = Promise.withResolvers();
    const resolving = resolveAndValidatePublicAddress('offline.example',{lookup:()=>pending.promise,signal:controller.signal,timeoutMs:2000});
    controller.abort('私密取消原因');
    await assert.rejects(resolving,{status:499,publicMessage:'自定义网关域名解析已取消'});
    pending.reject(new Error('迟到的解析失败'));
    assert.equal(getEventListeners(controller.signal,'abort').length,0);
    await assert.rejects(resolveAndValidatePublicAddress('1.1.1.1',{signal:controller.signal}),{status:499});
    const signal = new AbortController().signal;
    await assert.rejects(resolveAndValidatePublicAddress('offline.example',{lookup:()=>new Promise(()=>{}),signal,timeoutMs:5}),
      {status:504,publicMessage:'自定义网关域名解析超时'});
    assert.equal(getEventListeners(signal,'abort').length,0);
    const offline = await validateByokGatewayHeaders(headers,{lookup:async()=>{throw Object.assign(new Error(),{code:'ENOTFOUND'});}});
    assert.equal(offline.baseUrl,headers[BYOK_HEADERS.baseUrl]);
    await assert.rejects(validateByokGatewayHeaders({...headers,[BYOK_HEADERS.baseUrl]:'https://gateway.local'},
      {lookup:()=>assert.fail('本地域名不应进入解析器')}),{status:400});
  });

  for (const [name,title] of Object.entries({dns:'P2-12 研究预检断连与超时',save:'P2-13 离页信标免建档',
    static:'P2-14 静态资源独立于会话容量',wire:'P2-22 HTTP 快照编码次数与客户端还原'})) {
    test(title,{timeout:30000},t=>runHttpCase(t,name));
  }

  test('P2-15 跨越十二个加载区并折返，实体与区块增量和 SQL 聚合一致',t=>{
    const directory = mkdtempSync(join(tmpdir(),'ashwood-prune-'));
    const store = new WorldStore(join(directory,'worlds.sqlite'));
    t.after(()=>{store.close();rmSync(directory,{recursive:true,force:true});});
    const game = new StreamingWorld(store,{startTier:4});
    game.create('A','检查点重访','batch3a');
    const home = game.runtime.player.x;
    const crate = game.runtime.props.find(e=>e.kind==='crate'&&e.hp>0);
    const enemy = game.runtime.enemies.find(e=>['ranger','rusher'].includes(e.kind)&&e.hp>0);
    assert.ok(crate&&enemy);
    // 先保存一个已计数实体，检查冷行回填不会重复增加贡献。
    crate.hp = 0;
    game.save();
    const verify = () => {
      const base = store.baselines.get('A');
      const resident = new Set([...game.runtime.enemies,...game.runtime.props].map(e=>e.id));
      assert.ok([...base.entities.keys()].every(id=>resident.has(id)));
      assert.deepEqual(new Set(base.entities.keys()),new Set(base.counters.keys()));
      assert.ok([...base.chunks.keys()].every(k=>game.chunks.has(k)));
      assert.ok(base.entities.size<=512 && base.chunks.size<=64);
      assert.deepEqual(store.counts('A'),{...store.countsStmt.get('A')});
    };
    for (let step=1;step<=12;step++) {
      game.runtime.player.x = home + step*160;
      game.syncChunks();
      verify();
      assert.equal(store.baselines.get('A').entities.has(crate.id),false);
      game.save();
      verify();
    }
    game.runtime.player.x = home;
    game.syncChunks();
    verify();
    const oldCrate = game.runtime.props.find(e=>e.id===crate.id);
    const oldEnemy = game.runtime.enemies.find(e=>e.id===enemy.id);
    assert.equal(oldCrate.hp,0);
    const before = store.counts('A');
    oldEnemy.hp = 0;
    oldCrate.revisited = true;
    game.runtime.time += 1;
    store.transaction(()=>game.save());
    verify();
    assert.deepEqual(store.counts('A'),{...before,kills:before.kills+1});
    assert.equal(store.entitiesByIds('A',[crate.id]).get(crate.id).revisited,true);
    assert.equal(store.entitiesByIds('A',[enemy.id]).get(enemy.id).hp,0);
    assert.equal(store.chunk('A',[...game.chunks.keys()][0]).time,game.runtime.time);
    assert.equal(game.save(),false);
    const base = store.baselines.get('A'), counts = base.counts, state = base.worldStateJson;
    const newest = [...base.entities.keys()].slice(-2);
    store.transaction(()=>store.pruneBaseline('A',[],[]));
    assert.ok(base.entities.size>2);
    store.pruneBaseline('A',null,null,{maxEntities:2,maxChunks:1});
    assert.deepEqual([...base.entities.keys()],newest);
    assert.deepEqual(new Set(base.counters.keys()),new Set(newest));
    assert.equal(base.chunks.size,1);
    assert.equal(base.counts,counts);
    assert.equal(base.worldStateJson,state);
  });
}
