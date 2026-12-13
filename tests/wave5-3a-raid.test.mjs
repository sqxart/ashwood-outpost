import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {WorldStore} from '../src/store.mjs';
import {StreamingWorld} from '../src/world.mjs';
import {GENERATOR_VERSION_V2} from '../src/generator.mjs';
import {buildRoomFromTemplate,createGauntletMission,stepGauntlet,RAID_ROOM_TEMPLATES,RAID_BOSS_TEMPLATES} from '../src/raid-gauntlet.mjs';
import {moveOnSurfaces,supports,bodyBlocked,visionState} from '../src/space.mjs';
import {queuePrismRefract,stepMechanisms} from '../src/mechanisms.mjs';

function start(t,mission) {
  const dir=mkdtempSync(join(tmpdir(),'ashwood-raid-'));
  const store=new WorldStore(join(dir,'worlds.sqlite'));
  t.after(()=>{store.close();rmSync(dir,{recursive:true,force:true});});
  const game=new StreamingWorld(store,{startTier:3,emptyLibrary:true});
  store.createWorld('R','区域行动',mission.seed,'raid',GENERATOR_VERSION_V2);
  game.enter('R',{mission});
  return game;
}
function interact(game,e) {
  Object.assign(game.runtime.player,{x:e.x,y:e.y+1,z:e.z,layer:e.layer,surfaceId:e.surfaceId});
  assert.equal(game.nearby()?.id,e.id);
  game.activate();
}
function clear(game) {
  for(const e of game.runtime.enemies)e.hp=0;
  stepGauntlet(game);
}
function seedMatching(match) {
  for(let i=0;i<256;i++){
    const mission=createGauntletMission('branch-'+i);
    if(match(mission))return mission;
  }
  assert.fail('测试种子范围内没有找到目标房间');
}
test('同种子可复现，中段总有事件路线，事件层位随种子移动',()=>{
  const masks=new Set(),common=new Set([2,3,4]),events=new Set(),bosses=new Set();
  for(let i=0;i<64;i++){
    const m=createGauntletMission('branch-'+i),indices=[];
    assert.equal(m.totalRooms,7);
    assert.deepEqual(m.rooms,createGauntletMission(m.seed).rooms);
    for(const current of m.rooms.slice(0,4)){
      const exits=current.rewardPreview;
      assert.equal(new Set(exits.map(o=>o.templateId)).size,exits.length);
      for(const o of exits){
        assert.ok(o.roomName&&o.encounterType&&o.goal&&o.label.includes(o.roomName)&&o.bonusSummary);
        if(o.eventKind){indices.push(o.roomIndex);events.add(o.eventKind);}
      }
    }
    assert.ok(indices.some(i=>i>=2&&i<=4));
    for(const j of common)if(!indices.includes(j))common.delete(j);
    masks.add(indices.join(','));bosses.add(m.rooms.at(-1).templateId);
  }
  assert.deepEqual([...common],[]);assert.ok(masks.size>=6);
  assert.deepEqual([...events].sort(),['altar','anvil','fountain','wager']);
  assert.equal(bosses.size,3);
});
test('同种子的两扇门通往不同的实体房间，名字、遭遇和目标与预示相符',t=>{
  const destinations=[];
  for(const branchIndex of [0,1]){
    const game=start(t,createGauntletMission('two-gates'));clear(game);
    const door=game.runtime.props.find(e=>e.portal&&e.portalOption.branchIndex===branchIndex);
    interact(game,door);
    const m=game.runtime.mission,room=m.rooms[m.roomIndex],s=game.runtime.space.structures[0];
    for(const k of ['templateId','roomName','goal','encounterType','layoutId','variantId'])assert.equal(room[k],door.portalOption[k]);
    assert.equal(s.id,room.layoutId);
    const resumed=new StreamingWorld(game.store);
    assert.deepEqual(resumed.runtime.mission.rooms[1],room);
    destinations.push([room,s]);
  }
  for(const k of ['templateId','roomName','goal','encounterType','layoutId','variantId'])assert.notEqual(destinations[0][0][k],destinations[1][0][k]);
  assert.notDeepEqual(destinations[0][1].surfaces.map(f=>f.rect),destinations[1][1].surfaces.map(f=>f.rect));
});
test('十二种房间和三座首领圣殿都有实心落点，实机可双向穿行每段楼梯',()=>{
  assert.equal(RAID_ROOM_TEMPLATES.length,12);assert.equal(RAID_BOSS_TEMPLATES.length,3);
  const visited=new Set(),shapes=new Set();
  for(let i=0;i<48;i++){
    const m=createGauntletMission('branch-'+i);
    for(const r of m.rooms)for(const o of [r,...r.rewardPreview]){
      if(visited.has(o.templateId))continue;
      visited.add(o.templateId);
      const s=buildRoomFromTemplate({...o,rewardPreview:m.rooms[o.roomIndex].rewardPreview},0),space={structures:[s],arenaBounds:s.bounds};
      if(o.templateId==='blighted-basin'){
        const rift=s.anchors.find(e=>e.kind==='gale-rift');
        assert.ok(visionState(space,{x:12,y:10,z:0},s.anchors).corrosiveMist);
        assert.ok(!visionState(space,rift,s.anchors).inMist);
      }
      shapes.add(JSON.stringify([s.surfaces.map(f=>[f.rect,f.z,f.zEnd]),s.walls.map(w=>w.rect)]));
      for(const a of s.anchors){
        assert.ok(supports(space,a.x,a.y).some(f=>f.id===a.surfaceId&&Math.abs(f.height-a.z)<.01),a.id);
        assert.ok(!bodyBlocked(space,a),a.id);
      }
      for(const flight of s.links.filter(l=>l.kind==='stair')){
        for(const [a,b] of [[flight.start,flight.end],[flight.end,flight.start]]){
          const dir=Math.sign(b.y-a.y),p={...a,y:a.y-dir*.8};
          moveOnSurfaces(space,p,0,b.y+dir*.8-p.y,.3,s.anchors);
          assert.equal(p.surfaceId,b.surfaceId,flight.id);assert.equal(p.z,b.z,flight.id);
        }
      }
    }
  }
  assert.equal(visited.size,15);assert.equal(shapes.size,15);
});
test('清泉、铁砧和献祭可各用一次，赌约可跳过，接战后须击破两名精卫',t=>{
  for(const [eventKind,skip] of [['fountain'],['anvil'],['altar'],['wager',true],['wager',false]]){
    const m=seedMatching(m=>m.rooms[0].rewardPreview.some(o=>o.eventKind===eventKind));
    const g=start(t,m);clear(g);
    interact(g,g.runtime.props.find(e=>e.portalOption?.eventKind===eventKind));
    const w=g.runtime,p=w.player,room=m.rooms[1];stepGauntlet(g);
    assert.ok(room.cleared);
    const doors=w.props.filter(e=>e.portal);assert.ok(doors.every(e=>e.active));
    if(skip){
      interact(g,doors[0]);assert.equal(m.roomIndex,2);continue;
    }
    const e=w.props.find(e=>e.raidAnvil||e.raidSpring||e.raidWager);
    p.hp=40;p.mana=0;
    const {researchPoints:rp,salvage}=g.profile.state,choices=g.profile.state.relics.pendingChoices.length;
    interact(g,e);assert.ok(e.active);
    if(eventKind==='fountain'){
      assert.equal(p.hp,40+p.maxHp*.4);assert.equal(p.mana,p.maxMana*.6);
      assert.ok(w.props.some(prop=>prop.challengeChest));
    }else if(eventKind==='anvil'){
      assert.equal(p.hp,70);assert.equal(p.forgedSwordUntil,w.time+45);
      assert.equal(g.profile.state.salvage,salvage+18);
    }else if(eventKind==='altar'){
      assert.equal(p.hp,30);assert.equal(p.mana,p.maxMana);assert.equal(p.altarBoon.element,'fire');
      assert.equal(g.profile.state.researchPoints,rp+24);
    }else{
      assert.equal(w.enemies.filter(e=>e.elite&&e.hp>0).length,2);assert.ok(!room.cleared);
      assert.ok(doors.every(e=>!e.active));interact(g,doors[0]);assert.equal(m.roomIndex,1);
      w.enemies[0].hp=0;stepGauntlet(g);assert.ok(!room.cleared);
      clear(g);assert.ok(doors.every(e=>e.active));
      assert.equal(g.profile.state.researchPoints,rp+20);assert.equal(g.profile.state.relics.pendingChoices.length,choices+2);
    }
    g.save();const resumed=new StreamingWorld(g.store);
    assert.ok(resumed.runtime.props.find(p=>p.id===e.id).active);
    assert.deepEqual(resumed.profile.state,g.profile.state);
  }
});
test('双塔须分别击出折射束才破盾，首领仍在时核心保持封印',t=>{
  const m=seedMatching(m=>m.rooms.at(-1).templateId==='boss-twin-spires');
  m.roomIndex=m.totalRooms-1;
  const g=start(t,m),w=g.runtime,boss=w.enemies.find(e=>e.boss);
  const prisms=w.props.filter(e=>e.kind==='refract-prism');assert.equal(prisms.length,2);
  for(const [i,prism] of prisms.entries()){
    assert.ok(queuePrismRefract(w,prism,w.player,{damage:4},{castId:'prism-'+i}));
    w.time+=.1;stepMechanisms(w,.1);stepGauntlet(g);
    assert.equal(Boolean(boss.ward),i===0);
  }
  assert.ok(boss.stunUntil>w.time);
  interact(g,w.props.find(e=>e.raidCore));assert.ok(!m.completed);
});
test('旧六房存档可继续双波战斗、选择原出口并在原核心完成结算',t=>{
  const m=createGauntletMission('legacy');
  m.totalRooms=6;m.roomIndex=4;
  const option={roomIndex:5,variantId:2,rewardType:'research',label:'研究裂隙',bonusSummary:'研究点 +10'};
  const room=(i,name,encounterType,width,depth,exits)=>({name,theme:'T3',encounterType,width,depth,
    variantId:0,layoutId:'raid-room-'+i+'-0',cleared:false,wave:1,goal:'击退守军',rewardPreview:exits});
  m.rooms=Array.from({length:6},(_,i)=>i<5?room(i,'深渊精锐双波房','elite-waves',30,24,[option]):room(i,'裂隙核心圣殿','boss',32,26,[]));
  const g=start(t,m);clear(g);g.save();
  const resumed=new StreamingWorld(g.store),w=resumed.runtime;
  assert.equal(w.mission.rooms[4].wave,2);assert.equal(w.space.structures[0].id,'raid-room-4-0');
  clear(resumed);interact(resumed,w.props.find(e=>e.portal));
  assert.equal(w.space.structures[0].id,'raid-room-5-2');
  clear(resumed);interact(resumed,w.props.find(e=>e.raidCore));
  assert.ok(w.mission.completed);assert.equal(resumed.profile.state.raid.successes,1);
});
