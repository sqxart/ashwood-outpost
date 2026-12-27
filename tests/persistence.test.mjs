import { DatabaseSync } from 'node:sqlite';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { stopTestChild } from './verify-process.mjs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync,rmSync,writeFileSync } from 'node:fs';
import { WorldStore } from '../src/store.mjs';
import { Research } from '../src/research.mjs';
import { Profile } from '../src/profile.mjs';
import { raidStructureCacheSize, structuresFor, GENERATOR_VERSION_V2 } from '../src/generator.mjs';
import { trialAbility } from '../trial.mjs';
import { StreamingWorld } from '../src/world.mjs';
import { stepWorld } from '../world.mjs';
import { moveOnSurfaces,navigation } from '../src/space.mjs';
const folder=mkdtempSync(join(tmpdir(),'ashwood-persistence-'));
const stores=new Set();
/** 跟踪测试连接，确保断言失败时仍能在目录回收前关闭数据库。 */
function openStore(...args){const store=new WorldStore(...args);stores.add(store);return store;}
test.after(()=>{try{for(const store of stores)if(store.db.isOpen)store.close();}finally{rmSync(folder,{recursive:true,force:true});}});
test('all floor entities, program memory and vertical position survive unload / camp / world switch / database reopen',()=>{
  const file=folder+'/worlds.sqlite',version={version:GENERATOR_VERSION_V2};let store=openStore(file),game=new StreamingWorld(store,{startTier:4});game.setDifficulty('standard');game.create('A','A','same','',version);
  const w=game.runtime;Object.assign(w.player,{x:16,y:16,z:-4,surfaceId:'outpost:basement',layer:'basement'});
  for(const e of w.enemies){e.hp-=7;e.stunUntil=1000;}Object.assign(w.enemies.find(e=>e.z===-4),{x:16,y:10});
  for(const e of w.props)if(e.kind==='crate')e.hp=0;else if(e.kind==='beacon')e.active=true;
  game.cast('e',{x:16,y:10,z:-4,surfaceId:'outpost:basement'});for(let i=0;i<4;i++){game.setInput({});game.tick(.05);}
  const memory=JSON.stringify(w.active[0].memory),enemyHp=w.enemies.map(e=>[e.id,e.hp]);game.save();game.camp();game.create('B','B','same','',version);
  assert.ok(game.runtime.props.filter(e=>e.kind==='crate').every(e=>e.hp===18));assert.ok(game.runtime.props.filter(e=>e.kind==='beacon').every(e=>!e.active));
  game.runtime.props.find(e=>e.kind==='crate').hp=9;game.save();game.camp();game.enter('A');
  assert.equal(game.runtime.player.z,-4);assert.equal(game.runtime.player.surfaceId,'outpost:basement');assert.equal(JSON.stringify(game.runtime.active[0].memory),memory);assert.deepEqual(game.runtime.enemies.map(e=>[e.id,e.hp]),enemyHp);
  Object.assign(game.runtime.player,{x:160,y:29,z:0,surfaceId:'terrain'});game.syncChunks();assert.equal(game.runtime.active.length,0);assert.equal(game.runtime.enemies.length,0);for(let i=0;i<100;i++){game.setInput({});game.tick(.05);}
  Object.assign(game.runtime.player,{x:16,y:16,z:-4,surfaceId:'outpost:basement'});game.syncChunks();assert.equal(game.runtime.active.length,1);assert.equal(JSON.stringify(game.runtime.active[0].memory),memory);assert.ok(game.runtime.active[0].until>game.runtime.time);game.save();store.close();
  store=openStore(file);game=new StreamingWorld(store,{startTier:4});assert.equal(game.runtime.player.z,-4);assert.equal(JSON.stringify(game.runtime.active[0].memory),memory);assert.ok(game.runtime.props.filter(e=>e.kind==='crate').every(e=>e.hp===0));assert.ok(game.runtime.props.filter(e=>e.kind==='beacon').every(e=>e.active));
  for(let i=0;i<110;i++){game.setInput({});game.tick(.05);}assert.ok(Math.abs(game.runtime.enemies.find(e=>e.z===-4).hp-20)<.15);
  game.camp();game.enter('B');assert.equal(game.runtime.props.filter(e=>e.kind==='crate'&&e.hp===9).length,1);store.close();
});
test('streaming distant chunks keeps active content bounded, modified returning entities do not duplicate',()=>{
  const store=openStore(folder+'/streaming.sqlite'),game=new StreamingWorld(store,{startTier:4});game.create('A','A','stream','',{version:GENERATOR_VERSION_V2});let peak=0;
  for(let i=0;i<40;i++){Object.assign(game.runtime.player,{x:16+i*32,y:29});game.syncChunks();peak=Math.max(peak,game.entities().length);assert.equal(game.chunks.size,9);}
  Object.assign(game.runtime.player,{x:16,y:29});game.syncChunks();assert.equal(new Set(game.entities().map(e=>e.id)).size,game.entities().length);assert.equal(game.runtime.enemies.length,3);assert.ok(peak<220);writeFileSync(folder+'/streaming.json',JSON.stringify({centers:40,peak,loaded:game.loadedTotal,unloaded:game.unloadedTotal}));store.close();
});
test('enemy navigation walks stairs to a target on a different floor',()=>{
  const store=openStore(folder+'/navigation.sqlite'),game=new StreamingWorld(store,{startTier:4});game.create('A','A','nav');const space=game.runtime.space,e={x:8.5,y:17,z:0,surfaceId:'outpost:hall'},target={x:8.5,y:3,z:4,surfaceId:'outpost:upper'};const started=performance.now();
  for(let i=0;i<110&&Math.hypot(e.x-target.x,e.y-target.y,e.z-target.z)>.5;i++){const dir=navigation(space,e,target);moveOnSurfaces(space,e,dir.x*.2,dir.y*.2);}
  assert.ok(e.z>3.9,JSON.stringify(e));assert.ok(Math.abs(e.y-3)<.6,JSON.stringify(e));writeFileSync(folder+'/navigation.json',JSON.stringify({end:e,elapsedMs:performance.now()-started}));store.close();
});

test('WAL 检查点失败时告警并释放数据库连接', t => {
  const store = openStore(join(folder, 'checkpoint-failure.sqlite'));
  const warning = t.mock.method(console, 'warn', () => {});
  store.db.exec('BEGIN IMMEDIATE');
  store.close();
  assert.equal(warning.mock.callCount(), 1);
  assert.match(warning.mock.calls[0].arguments[0], /WAL/);
  assert.ok(warning.mock.calls[0].arguments.at(-1) instanceof Error);
  assert.equal(store.db.isOpen, false);
});

test('持续写入期间 SQLite 在线热备保留最近提交的存档，并可独立续玩', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'ashwood 热备 测试 '));
  let primary, copy, cli;
  try {
    primary = new WorldStore(join(directory, 'live world.sqlite'));
    assert.equal(primary.db.prepare('PRAGMA journal_mode').get().journal_mode, 'wal');
    assert.equal(primary.db.prepare('PRAGMA synchronous').get().synchronous, 2);
    const game = new StreamingWorld(primary, { startTier: 4 });
    game.create('A', '热备存档', 'online-backup');
    const crate = game.runtime.props.find(p => p.id === 'outpost:crate-yard');
    crate.hp = 11;
    game.runtime.player.x = 17;
    game.setInput({}); game.tick(.05); game.save();
    const committed = primary.world('A');
    const savedCrate = primary.entity('A', crate.id), savedChunk = primary.chunk('A', '0,0');
    assert.equal(primary.session(), 'A');
    assert.equal(savedCrate.hp, 11);

    // 保持下一笔写事务打开，让 CLI 复制期间的更新与最后一次提交可明确区分。
    primary.db.exec('BEGIN IMMEDIATE');
    crate.hp = 7;
    game.save();
    // 由操作系统传递含中文的工作目录，点命令单独引用含空格的相对文件名。
    cli = spawn('sqlite3', ['-batch', 'live world.sqlite', ".backup 'restored world.sqlite'"], {
      cwd: directory, windowsHide: true, stdio: 'inherit', timeout: 10000
    });
    const finished = once(cli, 'exit');
    let exit;
    do {
      game.tick(.05); game.save();
      exit = await Promise.race([finished, delay(5)]);
    } while (!exit);
    assert.deepEqual(exit, [0, null], 'sqlite3 .backup 退出状态');
    primary.db.exec('COMMIT');
    const later = primary.world('A').state.time;
    assert.ok(later > committed.state.time);
    assert.equal(primary.entity('A', crate.id).hp, 7);

    const backupPath = join(directory, 'restored world.sqlite');
    const check = new DatabaseSync(backupPath, { readOnly: true });
    try {
      assert.deepEqual(check.prepare('PRAGMA integrity_check').all().map(r => r.integrity_check), ['ok']);
    } finally { check.close(); }
    copy = new WorldStore(backupPath);
    assert.equal(copy.session(), 'A');
    assert.deepEqual(copy.world('A'), committed);
    assert.deepEqual(copy.entity('A', crate.id), savedCrate);
    assert.deepEqual(copy.chunk('A', '0,0'), savedChunk);
    const resumed = new StreamingWorld(copy);
    assert.equal(resumed.world.id, 'A');
    assert.equal(resumed.runtime.time, committed.state.time);
    assert.equal(resumed.runtime.player.x, committed.state.player.x);
    const restoredCrate = resumed.runtime.props.find(p => p.id === crate.id);
    assert.equal(restoredCrate.hp, savedCrate.hp);
    restoredCrate.hp = 3;
    resumed.setInput({}); resumed.tick(.05); resumed.save();
    assert.ok(copy.world('A').state.time > committed.state.time);
    assert.equal(copy.entity('A', crate.id).hp, 3);
    assert.equal(primary.entity('A', crate.id).hp, 7);
    assert.equal(primary.world('A').state.time, later);
  } finally {
    try { await stopTestChild(cli); }
    finally {
      try { copy?.close(); }
      finally {
        try { primary?.close(); }
        finally { rmSync(directory, { recursive: true, force: true }); }
      }
    }
  }
});

test('暂停仍在 2.5 秒内保存，重复检查点零写入并保留摘要引用',()=>{
  const store=openStore(':memory:'),game=new StreamingWorld(store,{startTier:4});
  game.create('A','A','idle');
  const changes=()=>store.db.prepare('SELECT total_changes() n').get().n;
  const cached=game.getWorlds(),n=changes();
  assert.equal(game.save(),false);assert.equal(changes(),n);assert.equal(game.cachedWorlds,cached);
  const crate=game.runtime.props.find(e=>e.kind==='crate');
  crate.hp--;
  game.setInput({paused:true});
  for(let i=0;i<25;i++)game.tick(.1);
  assert.equal(store.entity('A',crate.id).hp,crate.hp);
  assert.equal(changes()-n,2); // 木箱状态和世界更新时间各写一行。
  const at=changes();game.save();assert.equal(changes(),at);
  // 外层故障发生在 checkpoint 成功返回后，重试仍应提交该行。
  const committed=crate.hp;crate.hp--;
  assert.throws(()=>store.transaction(()=>{game.save();throw Error('rollback');}),/rollback/);
  assert.equal(store.entity('A',crate.id).hp,committed);
  game.save();assert.equal(store.entity('A',crate.id).hp,crate.hp);
  store.close();
});

test('返营删除后清除旧存档槽位、芯片和休眠实体，保留非库试演与草案',()=>{
  const dir=mkdtempSync(join(folder,'draft-')),store=openStore(join(dir,'worlds.sqlite'));
  const game=new StreamingWorld(store,{startTier:4});game.create('A','A','remove');
  const q=game.runtime.skills.find(s=>s.slot==='q'),w=game.runtime;
  const external={...q,id:'workshop-external',slot:'4'};
  const research=new Research(dir),draft={...q,id:'research-draft'};
  research.jobs.push({id:'draft-job',status:'ready',settled:true,result:{candidate:draft}});
  research.persist();const original=structuredClone(research.jobs);
  w.skills.push(external);
  w.ext.chips={companion:q.id,anchor:q.id};w.ext.chipSkills={[q.id]:q};
  w.companions=[{id:'companion-1',equippedChip:q.id,x:16,y:29}];
  w.fields.push({x:16,y:29,abilityId:q.id},{x:16,y:29,abilityId:external.id});
  w.player.statuses=[{skillId:q.id},{skillId:external.id}];
  w.props.push({id:'deleted-decoy',kind:'decoy',x:16,y:29,hp:3,abilityId:'chip:c:'+q.id});
  game.camp();game.deleteSkill(q.id);
  assert.ok(store.world('A').state.skills.some(s=>s.id===q.id));
  game.enter('A');
  assert.ok(!game.library.some(s=>s.id===q.id));assert.ok(!game.runtime.skills.some(s=>s.slot==='q'));
  assert.equal(game.cast('q'),true);assert.match(game.message,/Q 槽尚未装配魔法/);assert.equal(game.runtime.ext.chips.anchor,null);
  assert.ok(!game.runtime.ext.chipSkills[q.id]);assert.equal(game.runtime.companions.length,0);
  assert.equal(store.entity('A','deleted-decoy'),null);
  assert.deepEqual(game.runtime.fields.map(s=>s.abilityId),[external.id]);
  assert.deepEqual(game.runtime.player.statuses,[{skillId:external.id}]);
  assert.ok(game.runtime.skills.some(s=>s.id===external.id));
  assert.deepEqual(new Research(dir).jobs,original);
  assert.equal(trialAbility(research.jobs[0].result.candidate,2).passed,true);
  assert.deepEqual(research.jobs,original);
  game.camp();game.profile.unequipSkill(game.profile.state.equipped.e);
  assert.deepEqual(new Profile(store).state.equipped,{});
  game.enter('A');assert.ok(!game.runtime.skills.some(s=>s.slot==='e'));store.close();
});

test('撤离检查点失败后档案与计局流水同步回滚，重试只记一次',()=>{
  const store=openStore(':memory:'),game=new StreamingWorld(store,{startTier:4});
  game.startMission('R',{gauntlet:true});
  const before=game.profile.public(),version=game.profile.version,message=game.message;
  const count=()=>store.db.prepare("SELECT COUNT(*) n FROM ledger WHERE kind='raid'").get().n;
  store.db.exec("CREATE TRIGGER fail_camp BEFORE UPDATE ON session WHEN NEW.world_id IS NULL BEGIN SELECT RAISE(ABORT,'camp fault'); END");
  assert.throws(()=>game.camp(),/camp fault/);
  assert.equal(game.profile.public(),before);assert.equal(game.profile.version,version);assert.equal(game.message,message);
  assert.equal(game.runtime.mission.settled,false);assert.equal(store.session(),'R');
  assert.equal(new Profile(store).state.raid.runs,0);assert.equal(count(),0);
  store.db.exec('DROP TRIGGER fail_camp');game.camp();game.camp();
  assert.equal(store.session(),null);assert.equal(store.world('R').state.mission.settled,true);
  assert.equal(new Profile(store).state.raid.runs,1);assert.equal(count(),1);store.close();
});

test('32 局随机行动保持结构缓存有界，七层行动不生成外围遗迹',()=>{
  const store=openStore(':memory:'),game=new StreamingWorld(store,{startTier:4});
  const persistent=structuresFor('cache-anchor',{version:GENERATOR_VERSION_V2,worldKind:'persistent'});
  const seeds=new Set();
  for(let i=0;i<32;i++){
    game.startMission('R');seeds.add(game.world.seed);game.camp();
    assert.ok(raidStructureCacheSize()<=16);
  }
  assert.equal(seeds.size,32);
  assert.equal(structuresFor('cache-anchor',{version:GENERATOR_VERSION_V2,worldKind:'persistent'}),persistent);
  const before=raidStructureCacheSize();
  game.startMission('R',{gauntlet:true});game.snapshot();
  assert.equal(raidStructureCacheSize(),before);store.close();
});
