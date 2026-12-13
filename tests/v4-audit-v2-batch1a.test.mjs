import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { closeSync, existsSync, mkdtempSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { acquireDataDirLock, normalizeDataDir } from '../src/data-lock.mjs';
import { WorldStore } from '../src/store.mjs';
import { startTestServer, stopTestChild } from './verify-process.mjs';

const root=fileURLToPath(new URL('..',import.meta.url));
const lockName='.ashwood-server.lock';

/** 使用真实服务提交世界，再直接读库检查另一个进程是否改动了存档。 */
async function createWorld(base,seed){
  const result=await fetch(base+'/api/create',{method:'POST',headers:{'Content-Type':'application/json'},
    body:JSON.stringify({id:'A',name:seed,seed})});
  assert.equal(result.status,200,await result.text());
}

function readWorld(dir){
  const db=new DatabaseSync(join(dir,'worlds.sqlite'),{readOnly:true});
  try{return db.prepare('SELECT seed,state FROM worlds WHERE id=?').get('A');}
  finally{db.close();}
}

test('真实服务拒绝同目录第二写者，死亡 PID 可接管，不同目录可以同时游玩',async t=>{
  const dirs=[1,2].map(()=>mkdtempSync(join(tmpdir(),'ashwood-exclusive-')));
  let first,second,restarted;
  t.after(async()=>{
    for(const s of [first,second,restarted])await stopTestChild(s?.child);
    for(const dir of dirs)rmSync(dir,{recursive:true,force:true});
  });
  const options={ASHWOOD_START_TIER:'4'};
  first=await startTestServer(dirs[0],options);
  second=await startTestServer(dirs[1],options);
  await createWorld(first.base,'第一存档');
  await createWorld(second.base,'第二存档');
  const original=readWorld(dirs[0]);
  assert.equal(original.seed,'第一存档');
  assert.equal(readWorld(dirs[1]).seed,'第二存档');
  const lockPath=join(dirs[0],lockName),owner=JSON.parse(readFileSync(lockPath));
  assert.equal(owner.port,first.health.port);
  const log=join(dirs[0],'conflict.log'),fd=openSync(log,'w');
  try{
    const other=spawnSync(process.execPath,['server.mjs'],{cwd:root,windowsHide:true,timeout:5000,
      stdio:['ignore',fd,fd],env:{...process.env,LAYERS_DATA_DIR:dirs[0],LAYERS_PORT:'0',ASHWOOD_MULTIUSER:'1'}});
    assert.ifError(other.error);
    assert.equal(other.status,1);
  }finally{closeSync(fd);}
  const error=readFileSync(log,'utf8');
  for(const detail of ['存档目录已被占用',`pid=${owner.pid}`,`port=${owner.port}`,dirs[0]])assert.ok(error.includes(detail),detail);
  assert.deepEqual(readWorld(dirs[0]),original);
  assert.deepEqual(JSON.parse(readFileSync(lockPath)),owner);
  await stopTestChild(first.child);
  assert.ok(existsSync(lockPath));
  restarted=await startTestServer(dirs[0],options);
  assert.equal(JSON.parse(readFileSync(lockPath)).pid,restarted.child.pid);
  assert.equal(readWorld(dirs[0]).seed,original.seed);
});

test('损坏锁可恢复，同 PID 的替换文件不能由旧句柄更新或删除',t=>{
  const dir=mkdtempSync(join(tmpdir(),'ashwood-owner-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  assert.equal(normalizeDataDir(dir+sep),dir);
  writeFileSync(join(dir,lockName),'{');
  const lock=acquireDataDirLock(dir);
  lock.updatePort(123);
  assert.equal(JSON.parse(readFileSync(lock.path)).port,123);
  const replacement=lock.path+'.replacement';
  writeFileSync(replacement,readFileSync(lock.path));
  renameSync(replacement,lock.path);
  assert.throws(()=>lock.updatePort(124),/锁已更换/);
  lock.release();lock.release();
  assert.equal(JSON.parse(readFileSync(lock.path)).port,123);
  rmSync(lock.path);
  const own=acquireDataDirLock(dir);
  own.release();own.release();
  assert.ok(!existsSync(own.path));
});

test('旧库基线迁移保留原蓝图，区块引用的修订不能覆盖，重置清空历史',t=>{
  const dir=mkdtempSync(join(tmpdir(),'ashwood-old-blueprint-')),file=join(dir,'old.sqlite');
  const db=new DatabaseSync(file);
  db.exec('CREATE TABLE worlds(id TEXT PRIMARY KEY,name TEXT,seed TEXT,version TEXT,state TEXT,blueprint_json TEXT)');
  const baseline={title:'旧蓝图'},next={title:'新蓝图'};
  db.prepare("INSERT INTO worlds VALUES('A','A','旧种子','greywood-layers-4','{}',?)").run(JSON.stringify(baseline));
  db.close();
  const store=new WorldStore(file);
  t.after(()=>{store.close();rmSync(dir,{recursive:true,force:true});});
  assert.equal(store.world('A').blueprint_rev,1);
  assert.deepEqual(store.getWorldBlueprint('A',1),baseline);
  store.setChunkGen('A','1,2','greywood-layers-4',1);
  assert.equal(store.saveWorldBlueprintRevision('A',next),2);
  assert.throws(()=>store.saveWorldBlueprintRevision('A',next,1),/修订号/);
  assert.deepEqual(store.getWorldBlueprint('A',1),baseline);
  assert.deepEqual(store.getWorldBlueprint('A'),next);
  store.resetWorld('A');
  assert.equal(store.db.prepare('SELECT count(*) n FROM world_blueprints').get().n,0);
});

test('冷基线无变化后连续修改、回滚与失效重建均与数据库聚合一致',t=>{
  const dir=mkdtempSync(join(tmpdir(),'ashwood-cold-counts-')),file=join(dir,'worlds.sqlite');
  let store=new WorldStore(file);
  t.after(()=>{store.close();rmSync(dir,{recursive:true,force:true});});
  store.createWorld('A','A','计数核验');
  const world=store.world('A'),state=world.state,cs=new Map();
  const entities=[{id:'c',kind:'crate',hp:0},{id:'k',kind:'ranger',hp:0},{id:'b',kind:'beacon',active:true}]
    .map(e=>({...e,x:1,y:1}));
  const check=()=>store.checkpoint(world,state,entities,cs);
  const reopen=()=>{store.close();store=new WorldStore(file);};
  function verify(destroyed){
    const sql=store.db.prepare(`SELECT sum(state->>'kind'='crate' AND state->>'hp'=0) destroyed,
      sum(state->>'kind'='beacon' AND state->>'active'=1) beacons,
      sum(state->>'kind' IN ('ranger','rusher') AND state->>'hp'=0) kills FROM entities WHERE world_id='A'`).get();
    assert.deepEqual({...sql},{destroyed,beacons:1,kills:1});
    assert.deepEqual(store.counts('A'),{...sql});
  }
  check();reopen();
  store.transaction(()=>{
    assert.equal(check(),false);
    entities[0].x++;assert.equal(check(),true);
    entities[0].y++;assert.equal(check(),true);
  });
  verify(1);reopen();
  assert.throws(()=>store.transaction(()=>{
    assert.equal(check(),false);
    entities[0].hp=3;check();
    throw new Error('撤回');
  }),/撤回/);
  verify(1);entities[0].hp=0;
  store.transaction(()=>{
    assert.equal(check(),false);
    entities[0].hp=2;check();
    store.invalidateBaseline('A');
    assert.equal(check(),false);
    entities[0].hp=0;check();
    entities[0].hp=1;check();
    entities[0].hp=0;check();
  });
  verify(1);
});
