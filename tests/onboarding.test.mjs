import test from 'node:test';
import assert from 'node:assert/strict';
import { closeSync, mkdtempSync, openSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { WorldStore } from '../src/store.mjs';
import { StreamingWorld } from '../src/world.mjs';
import { unlockedSlots } from '../src/economy.mjs';

test('新档进入 T1 即觉醒初阶 Q，觉醒不赠送法术，重启保留',()=>{
  const dir=mkdtempSync(join(tmpdir(),'ashwood-awakening-'));let store;
  try{
    store=new WorldStore(join(dir,'worlds.sqlite'));const game=new StreamingWorld(store,{emptyLibrary:true});
    assert.deepEqual(unlockedSlots(game.profile.state),[]);game.startMission('T1');
    assert.equal(game.profile.state.tier,0);assert.equal(game.profile.state.sparkAwakened,true);
    assert.deepEqual(unlockedSlots(game.profile.state),['q']);assert.deepEqual(game.library,[]);assert.deepEqual(game.runtime.skills,[]);
    assert.equal(game.runtime.player.tier,1);assert.equal(game.profile.reserveResearch('create'),10);
    store.close();store=new WorldStore(join(dir,'worlds.sqlite'));
    assert.deepEqual(unlockedSlots(new StreamingWorld(store).profile.state),['q']);
  }finally{if(store?.db.isOpen)store.close();rmSync(dir,{recursive:true,force:true});}
});

test('T1 固定模型响应经过真实 HTTP/Worker/试演/入库/装配/施法，越级研究失败退款',{timeout:20000},async()=>{
  const dir=mkdtempSync(join(tmpdir(),'ashwood-onboarding-')),log=join(dir,'server.log');
  const fd=openSync(log,'w');
  let child,base;
  const delay=()=>new Promise(r=>setTimeout(r,25));
  const state=async()=>{const r=await fetch(base+'/api/state');return r.json();};
  const post=async(action,data={})=>{const r=await fetch(base+'/api/'+action,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(data)}),value=await r.json();assert.equal(r.status,200,JSON.stringify(value));return value;};
  try{
    try{
      child=spawn(process.execPath,['--import','./tests/fixtures/offline-model.mjs','server.mjs'],{cwd:new URL('..',import.meta.url),windowsHide:true,env:{...process.env,LAYERS_PORT:'0',LAYERS_DATA_DIR:dir,ASHWOOD_START_TIER:'0',ASHWOOD_EMPTY_LIBRARY:'1',ASHWOOD_USAGE_DIR:dir,ASHWOOD_OFFLINE_DELAY_MS:'100',ASHWOOD_GENERATED_DIR:join(dir,'generated')},stdio:['ignore',fd,fd]});
    }finally{closeSync(fd);}
    await once(child,'spawn');
    for(let i=0;i<100&&!base;i++){
      const logs=readFileSync(log,'utf8');base=logs.match(/Layers ready: (http:\/\/[^/\s]+)/)?.[1];
      if(child.exitCode!==null)throw Error(logs);
      if(!base)await delay();
    }
    const health=await (await fetch(base+'/api/health')).json();
    assert.equal(health.ok,true);
    assert.equal(health.app,'greywood-layers');
    assert.equal('saveDirectory' in health,false);
    assert.equal('pid' in health,false);
    await post('enter',{id:'T1'});assert.deepEqual((await state()).library,[]);
    const waitJob=async()=>{for(let i=0;i<500;i++){const s=await state();if(s.research.jobs.at(-1)?.status!=='running')return s;await delay();}throw Error('Worker did not finish: '+readFileSync(log,'utf8'));};
    await post('research',{request:'在目标位置造成小范围火焰伤害',mode:'create'});
    const ready=await waitJob(),job=ready.research.jobs.at(-1);
    assert.equal(job.status,'ready',JSON.stringify(job));assert.equal(job.candidate.tier,1);assert.equal(ready.profile.reservedPoints,0);
    await post('research-adopt',{jobId:job.id,slot:'q'});
    const before=await state();await post('cast',{slot:'q',target:{x:before.world.x,y:before.world.y,z:before.world.z}});
    const after=await state();assert.equal(after.combat.stats.abilityCasts,1);assert.equal(after.world.mana,before.world.mana-16);
    await post('research',{request:'越级研究：在初阶创建护盾',mode:'create'});
    const denied=await waitJob();assert.equal(denied.research.jobs.at(-1).status,'failed');assert.equal(denied.profile.researchPoints,30);assert.equal(denied.profile.reservedPoints,0);
    await Promise.all([1,2,3].map(i=>post('research',{request:'并行初阶火焰测试 '+i,mode:'create'})));
    assert.equal((await state()).research.runningCount,3);
    for(let i=0;i<200&&(await state()).research.runningCount;i++)await delay();
    const parallel=await state();assert.equal(parallel.research.runningCount,0);assert.equal(parallel.research.readyCount,3);assert.equal(parallel.profile.reservedPoints,0);
    const tiers=readFileSync(join(dir,'model-tiers.jsonl'),'utf8').trim().split('\n').map(JSON.parse);assert.ok(tiers.length>=4);assert.ok(tiers.every(r=>r.tier===1));
  }finally{if(child?.pid&&child.exitCode===null){const exited=once(child,'exit');child.kill();await exited;}rmSync(dir,{recursive:true,force:true});}
});
