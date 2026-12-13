import assert from 'node:assert/strict';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { acquireDataDirLock } from '../src/data-lock.mjs';
import { JobLedger, pruneOutputs } from '../src/job-ledger.mjs';
import { MISSIONS, hubEntries } from '../src/missions.mjs';

function temporary(t){
  const dir=mkdtempSync(join(tmpdir(),'ashwood-engineering-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  return dir;
}

test('区域行动目录只暴露官方定义与有界进度',()=>{
  const raid=hubEntries({tier:0,trials:{},raid:{id:'custom',name:'别名',goal:'旧目标',locked:null,
    bestNodes:3,runs:'5',successes:-1,last:{nodes:2,success:true,at:'旧时间',name:'别名'}}},[]).raid;
  assert.equal(raid.id,MISSIONS.R.id);assert.equal(raid.name,MISSIONS.R.name);assert.equal(raid.goal,MISSIONS.R.goal);
  assert.ok(raid.locked);
  assert.equal(raid.runs,0);assert.equal(raid.successes,0);assert.equal(raid.bestNodes,3);
  assert.deepEqual(raid.last,{nodes:2,success:true,at:null});
});

test('公开用量归档保留进行中任务、累计次数与重启后的重复登记保护',t=>{
  const dir=temporary(t), filename=join(dir,'jobs.json');
  const session={key:'test',quotaUsed:0,vip:true,exportTokens:[]};
  const ledger=new JobLedger({session,filename});
  ledger.begin('maintenance',{id:'active'});
  for(let i=0;i<140;i++){
    const id=String(i);
    ledger.begin('research',{id});
    ledger.finish(id,{status:'ready',calls:2,candidate:{}});
  }
  const restored=new JobLedger({session,filename});
  assert.equal(restored.jobs.size,129);
  assert.equal(restored.runningOrQueuedJobs,1);
  assert.deepEqual(restored.archived,{jobs:12,settled:12,refunded:0,calls:24});
  assert.throws(()=>restored.begin('research',{id:'0'}),/已经登记/);
  assert.equal([...restored.jobs.values()].reduce((n,j)=>n+j.calls,restored.archived.calls),280);
});

test('蓝图叶目录和研究共用 50 项，旧活跃现场可跨过保留边界',t=>{
  const dir=temporary(t);
  mkdirSync(join(dir,'blueprints'));
  const paths=[];
  for(let i=0;i<55;i++){
    const folder=i%2?join(dir,'blueprints',String(i)):join(dir,String(i));
    paths.push(folder);mkdirSync(folder);
    if(i===1)writeFileSync(join(folder,'request.json'),JSON.stringify({jobId:'active'}));
    utimesSync(folder,i+1,i+1);
  }
  pruneOutputs(dir,new Set(['0']),new Set(['active']));
  assert.equal(paths.filter(existsSync).length,50);
  assert.deepEqual(paths.slice(0,8).map(existsSync),[true,true,false,false,false,false,false,true]);
});

test('锁按启动身份识别复用的存活 PID，并拒绝活跃的真实持有者',t=>{
  const dir=temporary(t), path=join(dir,'.ashwood-server.lock');
  const first=acquireDataDirLock(dir);
  try {
    const owner=JSON.parse(readFileSync(path,'utf8'));
    assert.ok(owner.processIdentity);
    assert.throws(()=>acquireDataDirLock(dir),/已被占用/);
    first.release();
    writeFileSync(path,JSON.stringify({...owner,processIdentity:'previous-instance'}));
    const next=acquireDataDirLock(dir);
    try{assert.equal(JSON.parse(readFileSync(path,'utf8')).processIdentity,owner.processIdentity);}
    finally{next.release();}
  } finally { first.release(); }
});

test('POSIX 取消测试守护进程后等待子孙收回监听端口',{skip:process.platform==='win32',timeout:12000},async t=>{
  const dir=temporary(t), ready=join(dir,'port');
  const script=`const net=require('node:net');const server=net.createServer();server.listen(0,'127.0.0.1',()=>require('node:fs').writeFileSync(${JSON.stringify(ready)},String(server.address().port)));`;
  const parent=`require('node:child_process').spawn(process.execPath,['-e',${JSON.stringify(script)}],{stdio:'inherit'});`;
  const child=spawn(process.execPath,['scripts/run-tests-guarded.mjs','-e',parent],{stdio:'ignore'});
  const exited=once(child,'exit');
  t.after(()=>{if(child.exitCode==null && child.signalCode==null)child.kill('SIGTERM');});
  for(let i=0;!existsSync(ready)&&i<250;i++)await delay(20);
  assert.ok(existsSync(ready));
  child.kill('SIGTERM');
  assert.equal((await exited)[0],143);
  const {createServer}=await import('node:net');
  const probe=createServer();
  probe.listen(Number(readFileSync(ready,'utf8')),'127.0.0.1');
  await once(probe,'listening');
  await new Promise(resolve=>probe.close(resolve));
});

test('多个进程同时接管遗留目录锁只产生一个持有者',{timeout:15000},async t=>{
  const dir=temporary(t), script=join(dir,'contender.mjs');
  writeFileSync(join(dir,'.ashwood-server.lock'),JSON.stringify({pid:0}));
  writeFileSync(script,`
    import {existsSync,writeFileSync} from 'node:fs';
    import {join} from 'node:path';
    import {setTimeout as delay} from 'node:timers/promises';
    import {acquireDataDirLock} from ${JSON.stringify(new URL('../src/data-lock.mjs',import.meta.url).href)};
    const [dir,id]=process.argv.slice(2);
    writeFileSync(join(dir,'ready-'+id),'');
    while(!existsSync(join(dir,'go')))await delay(10);
    let lock;
    try{lock=acquireDataDirLock(dir);}catch(error){if(!/占用|接管/.test(error.message))throw error;}
    writeFileSync(join(dir,'result-'+id),lock?'held':'busy');
    if(lock){while(!existsSync(join(dir,'release')))await delay(10);lock.release();}
  `);
  const ids=['one','two','three'];
  const children=ids.map(id=>spawn(process.execPath,[script,dir,id],{windowsHide:true,stdio:'ignore'}));
  const done=children.map(child=>once(child,'exit'));
  async function waitAll(prefix){
    for(let i=0;i<450;i++){
      if(ids.every(id=>existsSync(join(dir,prefix+id))))return;
      await delay(15);
    }
    assert.fail('等待锁竞争进程超时');
  }
  try{
    await waitAll('ready-');writeFileSync(join(dir,'go'),'');
    await waitAll('result-');
    assert.deepEqual(ids.map(id=>readFileSync(join(dir,'result-'+id),'utf8')).sort(),['busy','busy','held']);
    writeFileSync(join(dir,'release'),'');
    assert.deepEqual(await Promise.all(done),ids.map(()=>[0,null]));
    assert.equal(existsSync(join(dir,'.ashwood-server.lock')),false);
  }finally{
    for(const child of children)if(child.exitCode===null&&child.signalCode===null)child.kill();
    await Promise.allSettled(done);
  }
});
