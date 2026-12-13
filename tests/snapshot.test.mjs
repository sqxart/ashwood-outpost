import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync,rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { WorldStore } from '../src/store.mjs';
import { StreamingWorld } from '../src/world.mjs';
import { MovementPrediction } from '../src/movement.mjs';
import { mergeSnapshot, applySnapshotChanges } from '../public/snapshot.mjs';
import { cloneJsonFrame, encodeSnapshot } from '../src/snapshot-encoder.mjs';
import { handlesAbilityEvent } from '../ability.mjs';
import { readFileSync } from 'node:fs';
function fixture(t){const dir=mkdtempSync(join(tmpdir(),'ashwood-snapshot-'));const store=new WorldStore(join(dir,'worlds.sqlite'));t.after(()=>{store.close();rmSync(dir,{recursive:true,force:true});});return {store,game:new StreamingWorld(store,{startTier:4})};}

test('SQL aggregation and batch reads preserve zero, false and string semantics',t=>{
  const {store,game}=fixture(t);game.create('A','counts','seed');
  const cases=[{id:'dead-crate',kind:'crate',hp:0},{id:'string-zero',kind:'crate',hp:'0'},{id:'false-zero',kind:'crate',hp:false},{id:'active',kind:'beacon',active:true},{id:'inactive',kind:'beacon',active:0},{id:'text',kind:'beacon',active:'0'},{id:'kill',kind:'rusher',hp:0}].map(e=>({...e,x:16,y:29}));
  store.checkpoint(game.world,game.durableState(),cases,new Map());
  assert.deepEqual(store.counts('A'),{destroyed:1,beacons:2,kills:1});
  const ids=Array.from({length:405},(_,i)=>i%2?'dead-crate':'kill');const found=store.entitiesByIds('A',ids);
  assert.equal(found.size,2);assert.equal(found.get('dead-crate').hp,0);assert.equal(store.worlds()[0].destroyed,1);
  assert.equal(store.db.prepare('PRAGMA synchronous').get().synchronous,2);
});

test('unchanged snapshots omit static fields and invalidate on library, damage and world transitions',t=>{
  const {game}=fixture(t);game.create('A','snapshot','seed');
  const full=game.snapshot(),delta=game.snapshot(full.epoch);
  for(const key of ['chunks','space','worlds','library'])assert.equal(delta[key],null,key);
  assert.ok(delta.profile);assert.ok(delta.movement);assert.equal(delta.movement.ack,0);
  assert.ok(Buffer.byteLength(JSON.stringify(delta))<Buffer.byteLength(JSON.stringify(full))*.5);
  game.recordSkill({id:'new-static',name:'static',source:'function step(v,e,m){return{ops:[],memory:m}}',inspector:{source:'function step(v,e,m){return{ops:[],memory:m}}'}});game.equip('new-static','q');
  const library=game.snapshot(full.epoch);assert.ok(library.library.some(s=>s.id==='new-static'));
  assert.equal(JSON.stringify(game.snapshot(library.epoch).combat.skills).includes('function step'),false,'dynamic summaries must not repeat nested static source');
  const crate=game.runtime.props.find(e=>e.kind==='crate');crate.hp=0;game.collectSalvage();
  const destroyed=game.snapshot(library.epoch);assert.ok(destroyed.worlds[0].destroyed>0);
  game.camp();const camp=game.snapshot(destroyed.epoch);assert.equal(camp.space,null);assert.equal(camp.world,null);
  game.enter('A');assert.ok(game.snapshot(camp.epoch).space);
});

test('public profile cache cannot mutate internal state and refreshes after changes and ledger writes',t=>{
  const {game}=fixture(t),p=game.profile,first=p.public();assert.strictEqual(p.public(),first);
  assert.throws(()=>{first.upgrades.maxHp=99;},TypeError);assert.equal(p.state.upgrades.maxHp,undefined);
  p.grant({rp:1},'test','grant');assert.notStrictEqual(p.public(),first);
  p.log('test',0,0,'ledger updated');assert.equal(p.public().ledger[0].note,'ledger updated');
});

test('static deltas merge before prediction replay and retain fresh acknowledgements and profile',t=>{
  const {game}=fixture(t);game.create('A','merge','seed');
  const prediction=new MovementPrediction('merge-session'),full=game.snapshot();prediction.reconcile(full);
  prediction.advance({x:0,y:-1},.1);const predicted=full.world.y;
  game.profile.grant({rp:1},'test','fresh dynamic profile');
  const merged=mergeSnapshot(full,game.snapshot(full.epoch));prediction.reconcile(merged);
  assert.equal(merged.world.y,predicted);assert.ok(merged.space.structures.length);assert.equal(merged.profile.salvage,full.profile.salvage+2);
  game.setInput({movement:prediction.packet()});game.tick(.1);
  const ack=mergeSnapshot(merged,game.snapshot(merged.epoch));prediction.reconcile(ack);
  assert.equal(prediction.pending.length,0);assert.equal(ack.world.y,predicted);assert.equal(ack.movement.ack,2);
});

test('传入相同 profileVersion 时省略静态档案与技能表并在变更后自动刷新', t => {
  const { game } = fixture(t);
  game.startMission('T1');
  const full = game.snapshot();
  assert.equal(typeof full.profileVersion, 'number');
  assert.ok(full.profile && full.hub && full.combat?.skills);

  const slim = game.snapshot(full.epoch, { profileVersion: full.profileVersion });
  assert.equal(slim.profile, null);
  assert.equal(slim.hub, null);
  assert.equal(slim.combat.skills, null);
  assert.ok(Buffer.byteLength(JSON.stringify(slim)) < Buffer.byteLength(JSON.stringify(full.profile)) + 2000);

  const merged = mergeSnapshot(full, slim);
  assert.strictEqual(merged.profile, full.profile);
  assert.strictEqual(merged.hub, full.hub);
  assert.strictEqual(merged.combat.skills, full.combat.skills);

  // 档案发生变动（profile.version 递增）后，传旧 profileVersion 自动重新下发
  game.profile.grant({ rp: 1 }, 'test', 'refresh profileVersion');
  const refreshed = game.snapshot(full.epoch, { profileVersion: full.profileVersion });
  assert.notEqual(refreshed.profileVersion, full.profileVersion);
  assert.ok(refreshed.profile && refreshed.hub && refreshed.combat.skills);
});

test('encodeSnapshot 与 cloneJsonFrame 隔离原地修改、跳过仅 savedAt 变更心跳并保证增量还原一致', t => {
  const { game } = fixture(t);
  game.create('A', 'enc', 'enc-seed');
  const payload = {
    ...game.snapshot(),
    savedAt: '2026-11-21T00:00:00.000Z',
    badNum: NaN,
    dropUndef: undefined,
    toJsonObj: { toJSON: () => ({ v: 1 }) },
    ['__proto__']: { safe: true },
  };
  const first = encodeSnapshot(game, payload, null, { needWire: true, force: true, delta: true });
  assert.ok(first.wire && first.next.frame.badNum === null);
  assert.equal(Object.hasOwn(first.next.frame, 'dropUndef'), false);
  assert.deepEqual(first.next.frame.toJsonObj, { v: 1 });
  assert.deepEqual(Object.getOwnPropertyDescriptor(first.next.frame, '__proto__').value, { safe: true });

  // 原地修改原对象后不得污染已存储的 previous 基线
  payload.world.x = 9999;
  assert.notEqual(first.next.frame.world.x, 9999);

  // 仅 savedAt 变化且 force=false 时短路返回 null（心跳路径零序列化）
  const sameExceptSavedAt = {
    ...first.next.frame,
    savedAt: '2026-11-21T00:00:05.000Z',
  };
  assert.equal(encodeSnapshot(game, sameExceptSavedAt, first.next, { needWire: true, force: false, delta: true }), null);

  // 局部字段变化产生最小 _delta 且 applySnapshotChanges 与完整 JSON 等价
  const moved = {
    ...first.next.frame,
    world: { ...first.next.frame.world, x: first.next.frame.world.x + 2 },
  };
  const deltaOut = encodeSnapshot(game, moved, first.next, { needWire: true, force: false, delta: true });
  assert.ok(deltaOut?.wire);
  const parsedWire = JSON.parse(deltaOut.wire);
  assert.ok(Array.isArray(parsedWire._delta));
  const restored = applySnapshotChanges(first.next.frame, parsedWire._delta);
  assert.equal(restored.world.x, moved.world.x);
});

test('handlesAbilityEvent 精确识别种子法术静态事件且不改变未知/需 tick 源码语义', () => {
  const seeds = JSON.parse(readFileSync(new URL('../fixtures/seed-spells.json', import.meta.url), 'utf8'));
  const byId = Object.fromEntries(seeds.map(s => [s.id, s.source]));
  assert.equal(handlesAbilityEvent(byId['seed-wind'], 'cast'), true);
  assert.equal(handlesAbilityEvent(byId['seed-wind'], 'tick'), false);
  assert.equal(handlesAbilityEvent(byId['seed-fire'], 'tick'), false);
  assert.equal(handlesAbilityEvent(byId['seed-fire'], 'impact'), true);
  assert.equal(handlesAbilityEvent(byId['seed-ice'], 'tick'), true);
  assert.equal(handlesAbilityEvent('function step(v,e,m){return{ops:[],memory:m};}', 'tick'), true);
});
