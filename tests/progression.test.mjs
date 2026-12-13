import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync,rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { WorldStore } from '../src/store.mjs';
import { StreamingWorld } from '../src/world.mjs';
import { unlockedSlots, tierBriefFor } from '../src/economy.mjs';
function fixture(t,tier=2){const directory=mkdtempSync(join(tmpdir(),'ashwood-progress-')),file=join(directory,'worlds.sqlite'),stores=[];t.after(()=>{for(const s of stores)if(s.db.isOpen)s.close();rmSync(directory,{recursive:true,force:true});});return()=>{const store=new WorldStore(file);stores.push(store);return new StreamingWorld(store,{startTier:tier,emptyLibrary:true});};}
const candidate={id:'teaching-spell',name:'测试火弹',description:'确定性教学用例',manaCost:8,cooldown:3,duration:.1,spaceVersion:2,source:"function step(v,e,m){return {ops:e.type==='cast'?[{type:'projectile',tag:'p',vx:0,vy:0,damage:1,life:.2}]:[],memory:m}}"};

test('T3 过载教学不会被256条事件裁剪或重启遗忘，重复激活不重发奖励',t=>{
  const open=fixture(t);let game=open();game.startMission('T3');
  for(const e of game.runtime.enemies)e.hp=0;const beacon=game.runtime.props.find(e=>e.kind==='beacon');Object.assign(game.runtime.player,{x:beacon.x,y:beacon.y+1,z:beacon.z,surfaceId:beacon.surfaceId});
  game.activate();assert.equal(beacon.active,false);assert.match(game.message,/过载/);
  game.recordSkill(candidate);game.equip(candidate.id,'q');game.cast('q',{x:beacon.x,y:beacon.y,z:beacon.z},{overcharged:true});
  for(let i=0;i<270;i++){const w=game.runtime;w.time+=3;w.active=[];w.projectiles=[];w.player.mana=120;game.cast('q',{x:w.player.x,y:w.player.y,z:w.player.z});}
  assert.equal(game.runtime.events.length,256);assert.equal(game.runtime.events.some(e=>e.type==='overcharge-cast'),false);
  game.save();game.store.close();game=open();assert.equal(game.runtime.mission.progress.overcharge,true);
  for(const b of game.runtime.props.filter(p=>p.kind==='beacon')){Object.assign(game.runtime.player,{x:b.x,y:b.y+1,z:b.z,surfaceId:b.surfaceId});game.activate();}
  assert.equal(game.runtime.mission.completed,true);const rp=game.profile.state.researchPoints;game.activate();assert.equal(game.profile.state.researchPoints,rp);
});

test('先地下 E 再数字槽；R/新建持久世界等T5，已有旧世界仍可进入',t=>{
  const open=fixture(t,1),game=open();game.profile.change('fixture','expanded',p=>{p.upgrades.extraSlots=4;});
  assert.deepEqual(unlockedSlots(game.profile.state),['q']);game.startMission('T2');Object.assign(game.runtime.player,{x:16,y:10,z:-4,surfaceId:'outpost:basement',layer:'basement'});game.setInput({});game.tick(.01);
  assert.deepEqual(unlockedSlots(game.profile.state),['q','e','1','2','3','4']);game.camp();game.profile.raiseTier(3);
  assert.match(game.profile.public().tierBrief, /进入第四、第五试炼层/);
  assert.throws(()=>game.startMission('R'),/第五|深层/);assert.throws(()=>game.create('A','new','seed'),/第五/);
  game.store.createWorld('A','old','seed');game.enter('A');game.camp();
  game.profile.clearTrial('T4');
  assert.match(game.profile.public().tierBrief, /第四试炼层已通关.*进入第五试炼层/);
  game.profile.clearTrial('T5');
  assert.match(game.profile.public().tierBrief, /五阶试炼已全部通关.*晋升 Tier 4/);
  assert.equal(tierBriefFor({ tier: 3, trials: { T5: { cleared: true } } }), game.profile.public().tierBrief);
  game.create('B','new','seed');game.camp();game.startMission('R');assert.equal(game.runtime.mission.id,'R');
  game.profile.raiseTier(4);
  assert.match(game.profile.public().tierBrief, /研究不再消耗研究点/);
});
