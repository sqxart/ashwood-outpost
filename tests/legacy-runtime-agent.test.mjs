import test from 'node:test';
import assert from 'node:assert/strict';
import {makeWorld,equip,cast,action,stepWorld,copy,DT} from '../world.mjs';

const ability=source=>({name:'通用运行时测试',description:'仅供运行时接口测试',manaCost:30,cooldown:4,duration:2,source});
function arena(){const w=makeWorld();w.player.tier=2;w.player.x=10;w.player.y=10;w.grid.walls=[];w.props=[];w.enemies=w.enemies.slice(0,1);Object.assign(w.enemies[0],{x:14,y:10,homeX:14,homeY:10,hp:100,maxHp:100,stunUntil:999});w.paused=false;return w;}
function advance(w,seconds,input={}){for(let i=0;i<Math.round(seconds/DT);i++)stepWorld(w,input);}

test('target is captured from cursor/observed entity, clamped, and remains fixed after movement',()=>{
  const w=arena();equip(w,ability(`function step(v,e,m){if(e.type==='cast')m.target=v.target;return {ops:[],memory:m}}`));
  action(w,{type:'cast',slot:'q',aimX:1,aimY:0,targetX:18,targetY:10,targetId:w.enemies[0].id});
  assert.deepEqual(w.active[0].target,{x:14,y:10,id:w.enemies[0].id});
  w.enemies[0].x=15;advance(w,.2,{x:-1,targetX:20,targetY:20});assert.equal(w.active[0].target.x,14);assert.equal(w.player.targetX,20);
  const clamped=arena();equip(clamped,ability(`function step(v,e,m){return {ops:[],memory:m}}`));cast(clamped,'q',{x:1,y:0,targetX:100,targetY:10});assert.deepEqual(clamped.active[0].target,{x:26,y:10,id:null});
});

test('height prevents premature target damage; landing invokes once even after control duration and restore',()=>{
  const w=arena();equip(w,{...ability(`function step(v,e,m){if(e.type==='cast')return {ops:[{type:'projectile',tag:'falling',x:v.target.x,y:v.target.y,z:6,vz:-6,gravity:0,collision:'ground',damage:1,life:3,element:'wind'}],memory:m};if(e.type==='impact'){m.landings=(m.landings||0)+e.hits.length;return {ops:e.hits.map(h=>({type:'burst',x:h.x,y:h.y,radius:1.5,damage:5,element:'wind'})),memory:m}}return {ops:[],memory:m}}`),duration:.1});
  cast(w,'q',{x:1,y:0,targetX:14,targetY:10});advance(w,.5);assert.equal(w.enemies[0].hp,100);assert.ok(w.projectiles[0].z>2.5);
  const restored=copy(w);advance(w,1);advance(restored,1);assert.deepEqual(restored,w);assert.equal(w.enemies[0].hp,95);
  const landings=w.events.filter(e=>e.type==='impact'&&e.kind==='ground');assert.equal(landings.length,1);assert.equal(landings[0].z,0);assert.equal(w.events.filter(e=>e.type==='impact'&&e.kind==='target').length,0);assert.equal(w.projectiles.length,0);
});

test('own-tag control cannot steer or delete projectiles belonging to another cast',()=>{
  const w=arena();w.projectiles.push({id:'foreign',owner:'someone-else',tag:'shared',x:12,y:12,vx:3,vy:0,until:9,team:'hero',damage:2,radius:.1,hitIds:[]});
  equip(w,ability(`function step(v,e,m){return {ops:e.type==='cast'?[{type:'steer',tag:'shared',vx:0,vy:0},{type:'despawn',tag:'shared'}]:[],memory:m}}`));
  cast(w,'q');assert.equal(w.projectiles.length,1);assert.equal(w.projectiles[0].vx,3);
});

test('wider tier-two areas remain budgeted and marker updates stay harmless',()=>{
  const w=arena();equip(w,{...ability(`function step(v,e,m){return {ops:e.type==='cast'?[{type:'marker',tag:'zone',x:v.target.x,y:v.target.y,radius:6,duration:2},{type:'burst',x:v.target.x,y:v.target.y,radius:6,damage:10,element:'wind'}]:[{type:'marker',tag:'zone',x:v.target.x,y:v.target.y,radius:5,duration:1}],memory:m}}`),manaCost:60,duration:16});cast(w,'q',{x:1,y:0,targetX:14,targetY:10});assert.equal(w.enemies[0].hp,90);advance(w,.2);assert.equal(w.enemies[0].hp,90);assert.equal(w.effects.filter(e=>e.kind==='marker').length,1);
  const tierOne=arena();tierOne.player.tier=1;assert.throws(()=>equip(tierOne,{...ability('function step(v,e,m){return {ops:[],memory:m}}'),manaCost:60}),/manaCost/);
});

test('invalid height rolls back the cast while a wall blocks absolute spawn normally',()=>{
  const w=arena();equip(w,ability(`function step(v,e,m){return {ops:[{type:'projectile',tag:'x',x:14,y:10,z:99,damage:1,life:2}],memory:m}}`));assert.throws(()=>cast(w,'q'),/高度/);assert.equal(w.player.mana,80);assert.equal(w.events.length,0);
  const blocked=arena();blocked.grid.walls=[[12,10]];equip(blocked,ability(`function step(v,e,m){return {ops:e.type==='cast'?[{type:'projectile',tag:'x',x:14,y:10,z:6,vz:-6,damage:1,life:2}]:[],memory:m}}`));cast(blocked,'q');assert.equal(blocked.projectiles.length,0);
});
