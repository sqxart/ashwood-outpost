// Test-only fixture programs. No player skill implementation is supplied by the runtime.
import test from 'node:test';
import assert from 'node:assert/strict';
import {makeWorld,equip,cast,stepWorld,copy,observation,clearAbilityStatuses,action,DT} from '../world.mjs';

const ability=source=>({name:'持续状态接口测试',description:'仅供通用接口验证',manaCost:30,cooldown:3,duration:1,source});
function arena(){const w=makeWorld();w.player.tier=2;w.player.x=10;w.player.y=10;w.grid.walls=[];w.props=[];w.enemies=w.enemies.slice(0,1);Object.assign(w.enemies[0],{x:13,y:10,homeX:13,homeY:10,hp:100,maxHp:100,stunUntil:999});w.paused=false;return w;}
function advance(w,seconds){for(let t=0;t<Math.round(seconds/DT);t++)stepWorld(w);}
const status=(extra='')=>`{type:'status',targetId:v.enemies[0].id,key:'periodic',label:'状态',element:'fire',damage:2,duration:1${extra}}`;
const once=`function step(v,e,m){return {ops:e.type==='cast'?[${status()}]:[],memory:m}}`;
function close(actual,expected){assert.ok(Math.abs(actual-expected)<1e-7,`${actual} != ${expected}`);}

test('status remains on a departing target after program ends, ignores later occlusion, and expires exactly',()=>{
  const w=arena();equip(w,{...ability(`function step(v,e,m){return {ops:e.type==='cast'?[${status()}, {type:'end'}]:[],memory:m}}`),duration:.1});cast(w,'q');
  assert.equal(w.enemies[0].hp,100);assert.equal(w.enemies[0].statuses.length,1);
  w.enemies[0].x=27;w.grid.walls=[[20,10]];w.player.x=2;advance(w,.5);close(w.enemies[0].hp,99);assert.equal(w.active.length,0);
  advance(w,1);close(w.enemies[0].hp,98);assert.equal(w.enemies[0].statuses.length,0);close(w.stats.statusDamageByTarget[w.enemies[0].id],2);
  assert.equal(w.events.filter(e=>e.type==='status-applied').length,1);assert.equal(w.events.filter(e=>e.type==='status-expired').length,1);
});

test('partial final status tick is settled once and serialized continuation is identical',()=>{
  const w=arena();equip(w,ability(once.replace('duration:1}', 'duration:.125}')));cast(w,'q');stepWorld(w);const restored=JSON.parse(JSON.stringify(w));
  advance(w,.5);advance(restored,.5);assert.deepEqual(restored,w);close(w.enemies[0].hp,99.75);close(w.stats.statusDamageByTarget[w.enemies[0].id],.25);
});

test('refresh extends the same key at incremental cost and never stacks same-key DPS',()=>{
  const w=arena();equip(w,ability(`function step(v,e,m){return {ops:e.elapsed<=.5?[${status()},${status()}]:[],memory:m}}`));cast(w,'q');close(w.active[0].power,58);
  advance(w,.5);assert.equal(w.enemies[0].statuses.length,1);close(w.active[0].power,57);close(w.enemies[0].hp,99);
  const visible=observation(w,w.active[0]).enemies[0].statuses;assert.equal(visible.length,1);assert.equal(visible[0].dps,2);close(visible[0].remaining,1);
  advance(w,1.5);close(w.enemies[0].hp,97);assert.equal(w.enemies[0].statuses.length,0);
});

test('a live key upgrades DPS/element smoothly via incremental budget while invalid later operations roll back the entire cast',()=>{
  const up=arena();equip(up,ability(`function step(v,e,m){return {ops:[${status()},${status().replace('damage:2','damage:4')}],memory:m}}`));cast(up,'q');
  assert.equal(up.enemies[0].statuses.length,1);assert.equal(up.enemies[0].statuses[0].dps,4);close(up.active[0].power,56);
  const swap=arena();equip(swap,ability(`function step(v,e,m){return {ops:[${status()},${status().replace("element:'fire'","element:'wind'")}],memory:m}}`));cast(swap,'q');
  assert.equal(swap.enemies[0].statuses.length,1);assert.equal(swap.enemies[0].statuses[0].element,'wind');close(swap.active[0].power,58);
  assert.ok(swap.events.some(e=>e.type==='status-refreshed'&&e.element==='wind'));
  const w=arena();equip(w,ability(`function step(v,e,m){return {ops:[${status()}, {type:'grantMana'}],memory:m}}`));assert.throws(()=>cast(w,'q'),/尚不支持/);assert.equal(w.enemies[0].statuses,undefined);assert.equal(w.player.mana,80);
});

test('different keys stack with real cost, all observed targets can be selected, hidden targets cannot be affected',()=>{
  const w=arena();w.enemies.push({...copy(w.enemies[0]),id:'second',x:14});w.props=[{id:'object',kind:'crate',x:13,y:11,hp:100,maxHp:100,burnUntil:0}];
  equip(w,ability(`function step(v,e,m){return {ops:e.type==='cast'?[...v.enemies,...v.objects].map(t=>({type:'status',targetId:t.id,key:'a',damage:2,duration:1,element:'wind'})).concat([{type:'status',targetId:v.enemies[0].id,key:'b',damage:1,duration:1,element:'fire'}]):[],memory:m}}`));cast(w,'q');close(w.active[0].power,53);advance(w,1.5);close(w.enemies[0].hp,97);close(w.enemies[1].hp,98);close(w.props[0].hp,98);
  const hidden=arena();hidden.grid.walls=[[12,10]];const id=hidden.enemies[0].id;equip(hidden,ability(`function step(v,e,m){return {ops:[{type:'status',targetId:'${id}',key:'a',damage:2,duration:1}],memory:m}}`));cast(hidden,'q');assert.equal(hidden.enemies[0].statuses,undefined);close(hidden.active[0].power,60);
});

test('same equipped ability across casts refreshes one status; independent skills stack and cleanup is scoped',()=>{
  const w=arena();const source=once.replace('duration:1}', 'duration:5}');const q=equip(w,{...ability(source),duration:.1,manaCost:20},'q');const e=equip(w,{...ability(source),duration:.1,manaCost:20},'e');
  cast(w,'q');cast(w,'e');assert.equal(w.enemies[0].statuses.length,2);advance(w,3.05);const refreshedAt=w.time;cast(w,'q');assert.equal(w.enemies[0].statuses.length,2);close(w.active.find(a=>a.skillId===q.id).power,40-2*refreshedAt);
  clearAbilityStatuses(w,q.id);assert.equal(w.enemies[0].statuses.length,1);assert.equal(w.enemies[0].statuses[0].abilityId,e.id);
  equip(w,ability('function step(v,e,m){return {ops:[],memory:m}}'),'e');assert.equal(w.enemies[0].statuses.length,0);
});

test('status authority, bounded stacking, death and recovery obey existing runtime guarantees',()=>{
  const tierOne=arena();tierOne.player.tier=1;equip(tierOne,ability(once));assert.throws(()=>cast(tierOne,'q'),/尚不支持/);assert.equal(tierOne.player.mana,80);
  const crowded=arena();equip(crowded,ability(`function step(v,e,m){return {ops:Array.from({length:17},(_,i)=>({type:'status',targetId:v.enemies[0].id,key:'s'+i,damage:.1,duration:.1})),memory:m}}`));assert.throws(()=>cast(crowded,'q'),/16项/);assert.equal(crowded.enemies[0].statuses,undefined);
  const dying=arena();dying.enemies[0].hp=.1;equip(dying,ability(once));cast(dying,'q');advance(dying,.5);assert.equal(dying.enemies[0].hp,0);assert.equal(dying.enemies[0].statuses.length,0);close(dying.stats.statusDamageByTarget[dying.enemies[0].id],.1);
  const retry=arena();equip(retry,ability(once));cast(retry,'q');retry.defeated=true;action(retry,{type:'retry'});assert.equal(retry.enemies[0].statuses.length,0);
});
