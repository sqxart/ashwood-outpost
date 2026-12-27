import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync,rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WorldStore } from '../src/store.mjs';
import { StreamingWorld } from '../src/world.mjs';
import { chunkOptionsForWorld,hubEntries } from '../src/missions.mjs';
import { GENERATOR_VERSION_V3 as v3,generateChunk,structuresFor,seedNumber,terrainAt,chunkAt } from '../src/generator.mjs';
import { validateStructureReachability } from '../src/pieces.mjs';
import { moveOnSurfaces,visionState } from '../src/space.mjs';
import { useFieldSite } from '../src/field-sites.mjs';
import { mergeSnapshot } from '../public/snapshot.mjs';
import { startTestServer,stopTestChild } from './verify-process.mjs';

function temporaryDatabase(t){
  const dir=mkdtempSync(join(tmpdir(),'ashwood-worlds-'));
  const stores=[];
  t.after(()=>{try{for(const store of stores)store.close();}finally{rmSync(dir,{recursive:true,force:true});}});
  const file=join(dir,'worlds.sqlite');
  return {file,open(){const store=new WorldStore(file);stores.push(store);return store;}};
}

test('旧库回填建世日期，预设排在自定义世界之前，损坏的词条可读档',t=>{
  const database=temporaryDatabase(t),old=new DatabaseSync(database.file);
  old.exec("CREATE TABLE worlds(id TEXT PRIMARY KEY,name TEXT,seed TEXT,version TEXT,state TEXT); INSERT INTO worlds VALUES('B','旧前哨','seed','greywood-layers-1','{}')");
  old.close();
  const store=database.open();
  const legacy=store.world('B');
  assert.ok(legacy.created_at&&legacy.updated_at);
  assert.equal(legacy.worldModifiers,null);
  for(const id of ['w-z','w-a'])store.createWorld(id,id,'测试种子');
  store.db.prepare("UPDATE worlds SET created_at='2026-01-01', world_modifiers='{' WHERE id='w-z'").run();
  assert.equal(store.worlds().find(w=>w.id==='w-z').worldModifiers,null);
  const hub=hubEntries({tier:0,trials:{},raid:{}},store.worlds());
  assert.equal(hub.canCreatePersistent,false);
  assert.deepEqual(hub.persistent.map(p=>p.id),['A','B','C','w-z','w-a']);
  assert.ok(hub.persistent[0].locked);
  assert.equal(hub.persistent[1].locked,null);
  assert.equal(hub.persistent[3].preset,false);
  for(const id of ['T1','T2','T3','T4','T5','R','bad/id','x'.repeat(33),42])assert.throws(()=>store.createWorld(id,'新世界','s'),/编号/);
  assert.throws(()=>store.createWorld('B','重复','s'),/已存在/);
  assert.throws(()=>store.createWorld('D','空种子',' '),/请输入种子/);
  store.checkpoint(legacy,{saved:true},[],new Map(),'B');
  store.resetWorld('B');
  assert.equal(store.session(),null);
  assert.equal(store.savedLocation,null);
});

test('自定义世界创建、存档重开和删除；晚到的蓝图不能写进同编号新世界',t=>{
  const database=temporaryDatabase(t),store=database.open();
  let finish;
  let game=new StreamingWorld(store,{startTier:4,blueprintForge:{forge({onComplete}){finish=onComplete;}}});
  game.setDifficulty('standard');
  game.create(' ','松烟谷','pine','风桥',{worldModifiers:{traits:['rich-spores','unknown','rich-spores'],other:true}});
  const id=game.world.id;
  assert.match(id,/^w-[0-9a-f]{8}$/);
  assert.equal(game.world.version,v3);
  assert.deepEqual(chunkOptionsForWorld(game.world).worldModifiers,{traits:['rich-spores']});
  const full=game.snapshot(),delta=game.snapshot(full.epoch);
  assert.equal(delta.hub.persistent,null);
  assert.deepEqual(mergeSnapshot(full,delta).hub.persistent,full.hub.persistent);
  const useAnvil=()=>useFieldSite(game,{id:'same-anvil',name:'野战铁砧',poiKind:'field-anvil'});
  useAnvil();const firstSalvage=game.profile.state.salvage;
  assert.throws(()=>game.deleteWorld(id),/先返营/);
  game.camp();
  game.create(undefined,'雾林','pine');const other=game.world.id;
  assert.notEqual(id,other);game.camp();
  game.enter(id);game.save();game.camp();
  store.markSkillRemoval('old');
  const tables=['entities','chunks','visits','chunk_gen','skill_removals'];
  for(const table of tables)assert.ok(store.db.prepare(`SELECT 1 FROM ${table} WHERE world_id=?`).get(id),table);
  assert.deepEqual(game.deleteWorld(id),{ok:true,id});
  for(const table of tables)assert.equal(store.db.prepare(`SELECT 1 FROM ${table} WHERE world_id=?`).get(id),undefined,table);
  assert.equal(store.world(id),null);assert.ok(store.world(other));
  assert.ok(!game.snapshot().hub.persistent.some(s=>s.id===id));
  game.create(id,'新松烟谷','new');
  useAnvil();assert.equal(game.profile.state.salvage,firstSalvage+10);
  finish({title:'已删除的世界'});
  assert.equal(store.getWorldBlueprint(id),null);
  game.camp();store.createWorld('T1','试炼','trial','trial');
  assert.throws(()=>game.deleteWorld('T1'),/只能删除/);
  game.create('A','预设','a');game.camp();game.deleteWorld('A');
  assert.deepEqual(game.snapshot().hub.persistent[0],{id:'A',world:null,preset:true,locked:null});
  store.close();
  game=new StreamingWorld(database.open());game.enter(id);
  assert.equal(game.world.seed,'new');assert.equal(game.world.worldModifiers,null);
});

test('从门洞走上两段石阶点烽火，九区块之外的奇遇在 90 米内显现并随探索消失',t=>{
  const store=temporaryDatabase(t).open(),game=new StreamingWorld(store,{startTier:4});
  game.create('A','烽火岭','ridge','',{worldModifiers:{traits:['dense-ruins']}});
  const options=chunkOptionsForWorld(game.world),seed=game.world.seed;
  const start=game.snapshot().world.ruinWaypoints;
  assert.ok(start.filter(p=>p.wpKind==='watchtower').length>=2);
  assert.ok(!start.some(p=>p.wpKind==='poi'));
  const tower=structuresFor(seed,options).find(s=>s.id==='watchtower-north');
  const revised=structuresFor(seed,{...options,blueprintRev:2,blueprint:{ruinSpecs:[]}}).find(s=>s.id===tower.id);
  assert.deepEqual(revised,tower);
  assert.equal(validateStructureReachability(tower),true);
  const [x,y]=tower.bounds,p=game.runtime.player;
  Object.assign(p,tower.spawn);game.syncChunks();
  const walk=(tx,ty)=>{
    moveOnSurfaces(game.runtime.space,p,x+tx-p.x,y+ty-p.y,.3,game.runtime.props);
    assert.ok(Math.hypot(p.x-x-tx,p.y-y-ty)<.02,JSON.stringify(p));
  };
  walk(7,12);walk(3.25,12);walk(3.25,1.1);
  assert.equal(p.z,4);walk(10.75,1.1);walk(10.75,12.2);
  assert.equal(p.z,8);walk(7,12.2);walk(7,7.2);
  const beacon=game.runtime.props.find(e=>e.watchtowerBeacon);
  assert.equal(game.nearby().id,beacon.id);
  assert.equal(game.snapshot().world.vision.baseRadius,18.5*1.45);
  game.activate();
  assert.match(game.message,/战备封锁/);
  const sentries=game.runtime.enemies.filter(e=>e.homeSurfaceId===beacon.surfaceId);
  assert.equal(sentries.length,2);
  for(const guard of sentries)guard.hp=0;
  game.activate();
  assert.equal(beacon.active,true);
  const visited=()=>store.db.prepare('SELECT COUNT(*) AS count FROM visits WHERE world_id=?').get('A').count;
  const before=visited(),points=game.snapshot().world.ruinWaypoints.filter(w=>w.wpKind==='poi');
  assert.equal(visited(),before);
  assert.ok(points.some(p=>!game.chunks.has(p.chunkKey)));
  for(const point of points){
    assert.ok(Math.hypot(point.x-beacon.x,point.y-beacon.y)<=90);
    const {cx,cy}=chunkAt(point.x,point.y);
    assert.ok(generateChunk(seed,cx,cy,v3,options).entities.some(e=>e.id===point.id&&e.poiKind===point.poiKind));
  }
  const flat={structures:[]},observer={x:beacon.x+10,y:beacon.y,z:0};
  assert.equal(visionState(flat,observer,[beacon],seed,{terrainMist:true}).baseRadius,18.5*1.45);
  game.camp();game.enter('A');
  assert.deepEqual(game.snapshot().world.ruinWaypoints.filter(w=>w.wpKind==='poi'),points);
  Object.assign(game.runtime.player,{x:points[0].x,y:points[0].y,z:points[0].z});game.syncChunks();
  assert.ok(!game.snapshot().world.ruinWaypoints.some(w=>w.id===points[0].id));
});

test('临时 HTTP 服务支持省略编号建世、拒删当前世界、返营确认后删除',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'ashwood-create-http-'));
  let server;
  try{
    server=await startTestServer(dir,{ASHWOOD_START_TIER:'4'});
    const post=(action,body)=>fetch(server.base+'/api/'+action,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
    const state=async()=>(await fetch(server.base+'/api/state')).json();
    assert.equal((await post('create',{name:'风道',seed:'wind',worldModifiers:{traits:['high-wind']}})).status,200);
    const snapshot=await state(),id=snapshot.world.id;
    assert.match(id,/^w-[0-9a-f]{8}$/);
    assert.deepEqual(snapshot.world.worldModifiers,{traits:['high-wind']});
    const rejected=await post('delete-world',{id});
    assert.equal(rejected.status,400);assert.match((await rejected.json()).error,/先返营/);
    assert.equal((await post('camp',{})).status,200);
    assert.equal((await post('delete-world',{id})).status,200);
    assert.deepEqual((await state()).hub.persistent.map(s=>s.id),['A','B','C']);
  }finally{try{await stopTestChild(server?.child);}finally{rmSync(dir,{recursive:true,force:true});}}
});

test('四类微聚落可达且避让道路及固定建筑；四种风味改变各自地标的密度',()=>{
  const seed='batch3-landmarks',numeric=seedNumber(seed);
  function sample(traits){
    const o={version:v3,worldKind:'persistent',worldModifiers:{traits}},global=structuresFor(seed,o);
    const counts={settlement:0,poi:0,wind:0,crystal:0,obelisk:0,altar:0,waystation:0,towers:global.filter(s=>s.theme==='watchtower').length},themes=new Set();
    for(let cy=-8;cy<=8;cy++)for(let cx=-8;cx<=8;cx++){
      const chunk=generateChunk(seed,cx,cy,v3,o);
      for(const s of chunk.structures.filter(s=>!global.includes(s))){
        counts.settlement++;themes.add(s.theme);
        assert.equal(validateStructureReachability(s),true);
        const [l,t,r,b]=s.bounds;
        assert.ok(global.every(g=>g.bounds[2]<l||r<g.bounds[0]||g.bounds[3]<t||b<g.bounds[1]));
        for(let y=t;y<=b;y++)for(let x=l;x<=r;x++)assert.equal(terrainAt(numeric,x,y,o).path,false);
        if(s.theme==='outpost-waystation')counts.waystation++;
      }
      for(const e of chunk.entities){
        if(e.poiKind)counts.poi++;
        if(e.kind==='gale-rift'&&!e.poiKind)counts.wind++;
        if(e.kind==='mana-cluster')counts.crystal++;
        if(e.poiKind==='corrupt-obelisk')counts.obelisk++;
        if(e.poiKind==='element-altar')counts.altar++;
      }
    }
    assert.equal(themes.size,4);return counts;
  }
  const base=sample([]),dense=sample(['dense-ruins']),wind=sample(['high-wind']),spores=sample(['rich-spores']),stars=sample(['starlit']);
  assert.equal(base.towers,2);assert.ok(dense.towers>base.towers&&stars.towers>base.towers);
  assert.ok(dense.settlement>base.settlement&&dense.poi>base.poi);
  assert.ok(wind.wind>base.wind&&wind.waystation>base.waystation);
  assert.ok(spores.crystal>base.crystal&&spores.obelisk>base.obelisk);
  assert.ok(stars.crystal>base.crystal&&stars.altar>base.altar);
});
