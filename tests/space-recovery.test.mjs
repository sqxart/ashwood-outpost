import test from 'node:test';
import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { makeWorld, stepWorld, swordAttack, action, equip, cast } from '../world.mjs';
import * as space from '../src/space.mjs';
import { outpostBlueprint, placeStructure } from '../src/structures.mjs';
import { StreamingWorld, layeredRuntime } from '../src/world.mjs';
import { WorldStore } from '../src/store.mjs';
import { unlockedSlots } from '../src/economy.mjs';
import { MISSIONS, hubEntries } from '../src/missions.mjs';

const folder=mkdtempSync(join(tmpdir(),'ashwood-engine-audit-'));
const stores=new Set();
test.after(()=>{try{for(const store of stores)if(store.db.isOpen)store.close();}finally{rmSync(folder,{recursive:true,force:true});}});
function openGame(name,options={}){const store=new WorldStore(join(folder,`${name}.sqlite`));stores.add(store);return new StreamingWorld(store,options);}
function arena(){
  const w=makeWorld(42);w.paused=false;w.grid.walls=[];w.enemies=[];w.props=[];w.items=[];w.camp={x:2,y:2};
  Object.assign(w.player,{x:10,y:10,z:0,tier:2,mana:120,maxMana:120});return w;
}
function openLayered(){
  const w=layeredRuntime();w.enemies=[];w.props=[];w.obstacles=[];Object.assign(w.player,{x:20,y:33,z:0,surfaceId:'terrain',layer:'ground'});return w;
}
function dummy(id,x,y,extra={}){return {id,kind:'rusher',name:'审计木桩',x,y,z:0,hp:500,maxHp:500,homeX:x,homeY:y,cooldown:999,windup:0,rush:0,stunUntil:999,burnUntil:0,...extra};}
function spell(ops){return {name:'审计术式',description:'本地行为审计',manaCost:60,cooldown:3,duration:4,spaceVersion:2,source:`function step(v,e,m){return {ops:e.type==='cast'?${JSON.stringify(ops)}:[],memory:m}}`};}
function advance(w,seconds,dt){for(let elapsed=0;elapsed<seconds-1e-9;elapsed+=dt)stepWorld(w,{},dt);}

test('geometry follows replaced chunk arrays and explicit authoring invalidation',()=>{
  const local={structures:[]},p={x:0,y:0,z:0,surfaceId:'terrain'};
  assert.equal(space.bodyBlocked(local,p),false);
  const wall={rect:[-.1,-.1,.1,.1],z1:0,z2:3};
  local.structures=[{id:'new-chunk',surfaces:[],walls:[wall]}];assert.equal(space.bodyBlocked(local,p),true);
  local.structures[0].walls=[];space.invalidateGeometry(local);assert.equal(space.bodyBlocked(local,p),false);
});

test('H2：重叠障碍允许脱嵌，位移不能落进固体内部',()=>{
  const local={structures:[]};
  for(const obstacle of [{id:'tree',kind:'tree',x:0,y:0,z:0},{id:'decoy',kind:'decoy',x:0,y:0,z:0,hp:24,radius:1.2,until:100}]){
    const actor={x:0,y:0,z:0,surfaceId:'terrain'};space.moveOnSurfaces(local,actor,1,0,.3,[obstacle]);assert.ok(actor.x>.9,JSON.stringify(actor));
  }
  const w=arena();w.props=[{id:'tree',kind:'tree',x:12,y:10,z:0}];equip(w,spell([{type:'shift',x:12,y:10}]));
  assert.throws(()=>cast(w,'q',{x:1,y:0,targetX:12,targetY:10}),/位移目标位置不可达/);assert.equal(w.player.x,10);
});

test('M1/A10：楼梯近战同层容差生效，中央下方封挡且入口不封死',()=>{
  const local={structures:[placeStructure(outpostBlueprint())]},a={x:8.5,y:10,z:2,surfaceId:'outpost:upstairs',layer:'stairs'},b=dummy('stairs',8.5,11.8,{z:1.4,surfaceId:'outpost:upstairs',layer:'stairs'});
  assert.equal(space.sameSurface(a,b),true);assert.equal(space.sameSurface(a,{...b,surfaceId:'outpost:hall',layer:'ground'}),true);
  const w=layeredRuntime();Object.assign(w.player,a);w.enemies=[b];w.props=[];swordAttack(w,{x:0,y:1,targetX:b.x,targetY:b.y,targetZ:b.z,targetId:b.id});assert.ok(b.hp<500);
  assert.equal(space.bodyBlocked(local,{x:8.5,y:14,z:0,surfaceId:'outpost:hall'},.3),true);
  assert.equal(space.bodyBlocked(local,{x:8.5,y:15.8,z:0,surfaceId:'outpost:hall'},.3),false);
});


test('M6/M7/L1：周期积分与步长无关，远墙不被玩家位置欺骗，眩晕不缩短',()=>{
  const totals=[];
  for(const dt of [.05,.1]){
    const w=arena();w.enemies=[dummy('field-target',12,10)];equip(w,spell([{type:'field',x:12,y:10,radius:1,damage:5,duration:2}]));cast(w,'q',{x:1,y:0,targetX:12,targetY:10});advance(w,2.2,dt);
    totals.push([w.enemies[0].hp,w.stats.createdDamage,w.stats.createdHits]);
  }
  assert.ok(Math.abs(totals[0][0]-totals[1][0])<1e-9);assert.ok(Math.abs(totals[0][1]-totals[1][1])<1e-9);assert.equal(totals[0][2],totals[1][2]);
  assert.ok(Math.abs(totals[0][0]-490)<1e-9);assert.ok(Math.abs(totals[0][1]-10)<1e-9);assert.equal(totals[0][2],1);

  for(const legacy of [false,true]){
  const walls=arena();walls.grid.walls=[[13,10],[16,10]];equip(walls,spell([{type:'projectile',tag:'origin-check',x:12.6,y:10,vx:10,vy:0,damage:5,life:2,ignoreWalls:true}]));cast(walls,'q',{x:1,y:0,targetX:12.6,targetY:10});
  if(legacy){delete walls.projectiles[0].sx;delete walls.projectiles[0].sy;}
  for(let i=0;i<30&&walls.projectiles.length;i++){Object.assign(walls.player,{x:walls.projectiles[0].x-.2,y:10});stepWorld(walls,{},.05);}
  assert.equal(walls.projectiles.length,0);assert.ok(walls.events.some(e=>e.type==='impact'&&e.tag==='origin-check'&&e.kind==='wall'&&e.x>15.8&&e.x<16.2));

  }
  const push=arena(),target=dummy('push-target',12,10,{stunUntil:10});push.enemies=[target];equip(push,spell([{type:'push',targetId:target.id,dx:1,dy:0,force:1}]));cast(push,'q',{x:1,y:0,targetX:12,targetY:10,targetId:target.id});assert.equal(push.enemies[0].stunUntil,10);
});

