import { startTestServer, stopTestChild } from './verify-process.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { buildPieceCatalogSummary, runBlueprintAgent, BlueprintForge } from '../src/world-blueprint.mjs';
import { JobLedger } from '../src/job-ledger.mjs';
import { WorldStore } from '../src/store.mjs';
import { StreamingWorld } from '../src/world.mjs';
import { CHUNK_SIZE, GENERATOR_VERSION_V2, GENERATOR_VERSION_V4, structuresFor } from '../src/generator.mjs';

/** 独立列举包围盒覆盖的区块，用于比较重载前后的整座遗迹。 */
function footprint({bounds:[left,top,right,bottom]}) {
  const keys=[];
  for(let x=Math.floor(left/CHUNK_SIZE);x<Math.ceil(right/CHUNK_SIZE);x++)
    for(let y=Math.floor(top/CHUNK_SIZE);y<Math.ceil(bottom/CHUNK_SIZE);y++)keys.push([x,y]);
  return keys;
}

test('延迟交付 V4 蓝图后，同一座遗迹跨块重载与进程重建保持几何、核心和领奖记录', async t=>{
  const dir=mkdtempSync(join(tmpdir(),'ashwood-revision-')),file=join(dir,'worlds.sqlite');
  let store=new WorldStore(file),deliver;
  t.after(()=>{store.close();rmSync(dir,{recursive:true,force:true});});
  const blueprintForge={forge:({onComplete})=>new Promise(resolve=>{deliver=bp=>{onComplete(bp);resolve(bp);};})};
  let game=new StreamingWorld(store,{startTier:4,emptyLibrary:true,blueprintForge});
  const id='A',seed='audit-ashwood',options={worldKind:'persistent',version:GENERATOR_VERSION_V4};
  game.profile.state.trials.T5={cleared:true};
  game.create(id,'修订核验',seed,'重建外围遗迹',{version:options.version});
  const initial=structuresFor(seed,{...options,blueprintRev:1}).filter(s=>s.id.startsWith('ruin-'));
  const old=initial.find(s=>s.id==='ruin-skybridge');
  const coreOf=s=>s.anchors.find(e=>e.id.endsWith(':device-core'));
  const core=coreOf(old);
  function move(x,y){
    Object.assign(game.runtime.player,{x,y});
    game.syncChunks();
  }
  const keys=footprint(old),[edgeX,edgeY]=keys[0];
  move((edgeX-.5)*CHUNK_SIZE,(edgeY-.5)*CHUNK_SIZE);
  assert.ok(keys.some(key=>!game.chunks.has(key.join(','))),'刚触及边缘时，部分遗迹仍在加载半径以外');
  for(const key of keys)assert.equal(store.getChunkGen(id,key.join(',')).blueprint_rev,1);
  move(core.x,core.y);
  const live=()=>game.runtime.props.find(e=>e.id===core.id);
  game.lightBeacon(live());
  game.save();
  const claim=game.runtime.worldInstanceId+':beacon:'+core.id;
  const claims=()=>game.profile.state.claimedChests.filter(c=>c===claim);
  assert.deepEqual(claims(),[claim]);
  const bp={title:'折转遗迹',ruinSpecs:validRuinSpecs()};
  await Promise.resolve().then(()=>deliver(bp));
  bp.ruinSpecs[0].name='交付对象后续修改';
  const latest=store.world(id).blueprint_rev;
  assert.ok(latest>1);
  assert.equal(store.getWorldBlueprint(id,1),null);
  const snapshot=store.getWorldBlueprint(id,latest);
  assert.equal(snapshot.lockedRuins[old.id].rev,1);
  const candidates=structuresFor(seed,{...options,blueprint:snapshot,blueprintRev:latest}).filter(s=>s.id.startsWith('ruin-'));
  const displaced=coreOf(candidates.find(s=>s.id===old.id));
  assert.notDeepEqual([displaced.x,displaced.y,displaced.z],[core.x,core.y,core.z]);
  const expected=candidates.map(s=>s.id===old.id?old:s);
  for(const s of expected.filter(s=>s!==old))assert.equal(s.name,bp.ruinSpecs.find(r=>r.id===s.id).name);
  function verifyLoaded(){
    const s=game.runtime.space.structures.find(s=>s.id===old.id);
    assert.deepEqual(s.walls,old.walls);
    assert.deepEqual(s.surfaces,old.surfaces);
    assert.deepEqual([live().x,live().y,live().z,live().active],[core.x,core.y,core.z,true]);
    assert.deepEqual(claims(),[claim]);
  }
  move(16,29);
  const waypoints=game.snapshot().world.ruinWaypoints;
  for(const s of expected){
    const point=waypoints.find(p=>p.id===s.id),anchor=coreOf(s);
    assert.deepEqual([point.x,point.y,point.z,point.restored],[anchor.x,anchor.y,anchor.z,s===old]);
  }
  move(core.x,core.y);verifyLoaded();
  game.camp();game.enter(id);verifyLoaded();
  game.save();store.close();store=new WorldStore(file);
  game=new StreamingWorld(store,{emptyLibrary:true});verifyLoaded();
  // 遍历旧、新及被过滤候选的全部核心所在区块，核对实际加载的建筑与实体。
  const relevant=new Set([...initial,...candidates].flatMap(s=>footprint(s).map(k=>k.join(','))));
  const found=new Map();
  for(const key of relevant){
    const [cx,cy]=key.split(',').map(Number);
    move((cx+.5)*CHUNK_SIZE,(cy+.5)*CHUNK_SIZE);
    for(const s of game.chunks.get(key).structures.filter(s=>expected.some(r=>r.id===s.id))){
      assert.deepEqual(s,expected.find(r=>r.id===s.id));
    }
    for(const e of game.runtime.props.filter(e=>e.ownerChunk===key&&expected.some(s=>coreOf(s).id===e.id))){
      assert.ok(!found.has(e.id),'每个核心只能出现在一个区块');
      found.set(e.id,[e.x,e.y,e.z]);
    }
  }
  assert.deepEqual(found,new Map(expected.map(s=>{const a=coreOf(s);return [a.id,[a.x,a.y,a.z]];})));
});


function validRuinSpecs() {
  return [
    {
      id: 'ruin-skybridge', name: '风廊九折塔', theme: 'skybridge', coreName: '风廊九折核心',
      nodes: [
        { id: 'entry', piece: 'entry-gatehouse', rotation: 0 },
        { id: 'hall', piece: 'hall-pillared', rotation: 0, attachTo: 'entry', fromPort: 'north', toPort: 'south' },
        { id: 'shaft', piece: 'vert-wind-shaft', rotation: 90, attachTo: 'hall', fromPort: 'east', toPort: 'west' },
        { id: 'bridge', piece: 'upper-broken-bridge', rotation: 90, attachTo: 'shaft', fromPort: 'east', toPort: 'west' },
        { id: 'core', piece: 'core-sky-altar', rotation: 90, attachTo: 'bridge', fromPort: 'east', toPort: 'west' },
      ],
    },
    {
      id: 'ruin-aqueduct', name: '深渊古木渠', theme: 'aqueduct', coreName: '古木渠心', lockCoreToPadNode: 'sanctum',
      nodes: [
        { id: 'entry', piece: 'entry-courtyard', rotation: 0 },
        { id: 'hall', piece: 'hall-crossroads', rotation: 0, attachTo: 'entry', fromPort: 'north', toPort: 'south' },
        { id: 'stair', piece: 'vert-sunken-stair', rotation: 0, attachTo: 'hall', fromPort: 'north', toPort: 'south' },
        { id: 'brood', piece: 'base-brood-chamber', rotation: 0, attachTo: 'stair', fromPort: 'north', toPort: 'south' },
        { id: 'sanctum', piece: 'base-ancient-sanctum', rotation: 0, attachTo: 'brood', fromPort: 'west', toPort: 'east' },
        { id: 'core', piece: 'core-root-shrine', rotation: 0, attachTo: 'brood', fromPort: 'north', toPort: 'south' },
      ],
    },
    {
      id: 'ruin-observatory', name: '星象折射回廊', theme: 'observatory', coreName: '星象核心',
      nodes: [
        { id: 'entry', piece: 'entry-bastion', rotation: 0 },
        { id: 'hall', piece: 'hall-crossroads', rotation: 0, attachTo: 'entry', fromPort: 'north', toPort: 'south' },
        { id: 'stair', piece: 'vert-grand-stair', rotation: 270, attachTo: 'hall', fromPort: 'west', toPort: 'east' },
        { id: 'deck', piece: 'upper-observatory-deck', rotation: 270, attachTo: 'stair', fromPort: 'west', toPort: 'east' },
        { id: 'prism', piece: 'upper-prism-gallery', rotation: 270, attachTo: 'deck', fromPort: 'west', toPort: 'east' },
        { id: 'core', piece: 'core-star-nexus', rotation: 270, attachTo: 'prism', fromPort: 'west', toPort: 'east' },
      ],
    },
  ];
}

test('AI 蓝图建筑师：目录自描述完整，能自愈端口错误并在验证通过后提交入库', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'ashwood-bp-agent-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const summary = buildPieceCatalogSummary();
  assert.equal(summary.length, 52);
  assert.ok(summary.some(p => p.id === 'vert-wind-shaft' && p.mechanisms.includes('wind-turbine')));

  const toolResults = [];
  let step = 0;
  const mockTurn = async ({ messages }) => {
    for (const m of messages) if (m.role === 'tool') toolResults.push(JSON.parse(m.content));
    step++;
    if (step === 1) {
      // 首轮先故意提前 submit 被拦截 + 给出错误端口朝向的 preview
      return {
        message: {
          role: 'assistant',
          content: null,
          tool_calls: [
            { id: 'c0', type: 'function', function: { name: 'submit_blueprint', arguments: '{}' } },
            {
              id: 'c1', type: 'function', function: {
                name: 'preview_blueprint',
                arguments: JSON.stringify({
                  title: '错误拓扑', summary: '故意造错测试纠错',
                  ruinSpecs: validRuinSpecs().map(s => s.id === 'ruin-skybridge'
                    ? { ...s, nodes: s.nodes.map(n => n.id === 'shaft' ? { ...n, rotation: 0 } : n) }
                    : s),
                }),
              },
            },
          ],
        },
      };
    }
    if (step === 2) {
      return {
        message: {
          role: 'assistant',
          content: null,
          tool_calls: [{
            id: 'c2', type: 'function', function: {
              name: 'preview_blueprint',
              arguments: JSON.stringify({ title: '东翼风廊星阵', summary: '东折风廊配沉渠压板密室与西向折射回廊', ruinSpecs: validRuinSpecs() }),
            },
          }],
        },
      };
    }
    return {
      message: {
        role: 'assistant',
        content: null,
        tool_calls: [{ id: 'c3', type: 'function', function: { name: 'submit_blueprint', arguments: '{}' } }],
      },
    };
  };

  const result = await runBlueprintAgent({ prompt: '东折风廊与折射星阵', seed: 'bp-seed-1', turn: mockTurn, outputRoot: dir });
  assert.equal(result.title, '东翼风廊星阵');
  assert.equal(result.ruinSpecs.length, 3);
  assert.ok(toolResults.some(r => r.ok === false && /preview_blueprint/.test(r.error)));
  assert.ok(toolResults.some(r => r.verified === false && /端口/.test(r.error)));
  assert.ok(existsSync(join(dir, 'blueprints', result.id, 'result.json')));
  const saved = JSON.parse(readFileSync(join(dir, 'blueprints', result.id, 'result.json'), 'utf8'));
  assert.equal(saved.result.id, result.id);
});

test('BlueprintForge 预制池持久化、0ms R 局消费、持久世界词条共创与无库存随机回退', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'ashwood-bp-forge-'));
  const storeFile = join(dir, 'worlds.sqlite');
  let store = new WorldStore(storeFile);
  t.after(() => { if (store.db.isOpen) store.close(); rmSync(dir, { recursive: true, force: true }); });

  let calls = 0;
  const mockTurn = async () => {
    calls++;
    if (calls % 2 === 1) {
      return {
        message: {
          role: 'assistant', content: null,
          tool_calls: [{
            id: `p-${calls}`, type: 'function', function: {
              name: 'preview_blueprint',
              arguments: JSON.stringify({ title: `AI秘境#${Math.ceil(calls / 2)}`, summary: '由 AI 建筑师预锻造的三重立体遗迹', ruinSpecs: validRuinSpecs() }),
            },
          }],
        },
      };
    }
    return {
      message: {
        role: 'assistant', content: null,
        tool_calls: [{ id: `s-${calls}`, type: 'function', function: { name: 'submit_blueprint', arguments: '{}' } }],
      },
    };
  };

  const ledger = new JobLedger({ session: { key: 'forge-test', quotaUsed: 0, vip: true } });
  let forge = new BlueprintForge(dir, { turn: mockTurn, autoRefill: false, ledger });
  const forged = await forge.forge({ prompt: '折返星阵与风桥' });
  assert.equal(forged.title, 'AI秘境#1');
  assert.equal(ledger.runningOrQueuedJobs, 0);
  assert.equal([...ledger.jobs.values()][0].status, 'ready');
  assert.equal(forge.activeJobId, null);
  assert.equal(forge.public().readyCount, 1);

  // 模拟进程重启后池内蓝图依然保留
  forge = new BlueprintForge(dir, { turn: mockTurn, autoRefill: false });
  assert.equal(forge.public().readyCount, 1);
  assert.equal(forge.public().nextBlueprint.title, 'AI秘境#1');

  const game = new StreamingWorld(store, { startTier: 3, blueprintForge: forge });
  Object.assign(game.profile.state.trials, { T1: { cleared: true }, T2: { cleared: true }, T3: { cleared: true }, T4: { cleared: true }, T5: { cleared: true } });

  // 第一局 R 局：0ms 弹出并注入 AI 蓝图
  game.startMission('R');
  assert.match(game.message, /AI 蓝图 · AI秘境#1/);
  assert.equal(forge.public().readyCount, 0);
  const storedBp = store.getWorldBlueprint('R');
  assert.equal(storedBp.title, 'AI秘境#1');
  const structs = structuresFor(game.world.seed, { version: GENERATOR_VERSION_V2, blueprint: storedBp });
  assert.ok(structs.find(s => s.id === 'ruin-skybridge').surfaces.some(s => s.id.includes(':shaft:side-stair')));
  assert.ok(structs.find(s => s.id === 'ruin-skybridge').surfaces.some(s => s.axis === 'x'), '90°旋转后的风井侧梯应为 axis=x');
  game.camp();

  // 第二局 R 局：池空时无缝回退本地随机肉鸽 DAG
  game.startMission('R');
  assert.equal(store.getWorldBlueprint('R'), null);
  assert.equal(game.runtime.space.structures.length >= 1, true);
  game.camp();

  // 持久世界填词条后台共创
  game.create('A', '共创前哨', 'custom-seed', '风桥与深渠');
  await forge.activePromise;
  assert.equal(store.getWorldBlueprint('A').title, 'AI秘境#2');
});

test('HTTP /api/state 暴露 blueprintForge 状态，POST /api/forge-blueprint 校验词条长度与启动锻造', { timeout: 25000 }, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'ashwood-bp-http-'));
  const { child, base } = await startTestServer(dir, { ASHWOOD_START_TIER: '4', ASHWOOD_EMPTY_LIBRARY: '0' });
  t.after(async () => {
    try { await stopTestChild(child); } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  const s0 = await (await fetch(`${base}/api/state`)).json();
  assert.ok(s0.blueprintForge && typeof s0.blueprintForge.readyCount === 'number');

  const tooLong = await fetch(`${base}/api/forge-blueprint`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ prompt: 'a'.repeat(201) }),
  });
  assert.equal(tooLong.status, 400);

  const okRes = await fetch(`${base}/api/forge-blueprint`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ prompt: '断桥风廊加迷雾孢巢' }),
  });
  assert.equal(okRes.status, 200);
});

test('蓝图失败与预算拒绝安全投影，拒绝时不排队',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'ashwood-forge-errors-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  let acquisitions=0;
  const scheduler={acquire(){acquisitions++;},release(){}};
  const turn=async()=>{throw new Error('at C:/secrets/forging.mjs https://gateway.invalid/raw');};
  const forge=new BlueprintForge(dir,{scheduler,turn,autoRefill:false});
  assert.equal(await forge.forge(),null);
  assert.equal(acquisitions,1);
  assert.doesNotMatch(forge.public().lastError,/secrets|gateway|raw/);
  assert.equal(new BlueprintForge(dir).public().lastError,forge.public().lastError);
  forge.ledger={begin(){throw new Error('预算不足 /opt/private');}};
  assert.equal(await forge.forge(),null);
  assert.equal(acquisitions,1);
  assert.equal(forge.activeJobId,null);
  assert.doesNotMatch(forge.public().lastError,/private/);
});

test('BlueprintForge 状态版本号变化驱动据点 SSE 立即推送而非静默心跳', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'ashwood-bp-sse-'));
  const { child, base } = await startTestServer(dir, {
    ASHWOOD_START_TIER: '4', ASHWOOD_EMPTY_LIBRARY: '0', ASHWOOD_PROVIDER: 'volcengine',
    OPENAI_API_KEY: '', VOLCENGINE_ARK_KEYS: '', VOLCENGINE_AGENT_KEYS: '', DEEPSEEK_API_KEY: '',
    GEMINI_API_KEY: '', DASHSCOPE_API_KEY: '', QIANWEN_TOKEN_PLAN_KEY: '', ZHIPU_API_KEY: '', MIMO_API_KEY: '',
  });
  const ac = new AbortController();
  t.after(async () => {
    ac.abort();
    try { await stopTestChild(child); } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  const resp = await fetch(`${base}/api/stream?since=-1&researchVersion=-1&profileVersion=-1`, { signal: ac.signal });
  assert.equal(resp.status, 200);
  const reader = resp.body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  const frames = [];
  const loop = (async () => {
    try {
      while (!ac.signal.aborted) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        for (let sep = buf.indexOf('\n\n'); sep >= 0; sep = buf.indexOf('\n\n')) {
          const blk = buf.slice(0, sep);
          buf = buf.slice(sep + 2);
          const dl = blk.split('\n').find(l => l.startsWith('data: '));
          if (dl && !blk.includes('event: heartbeat')) frames.push(JSON.parse(dl.slice(6)));
        }
      }
    } catch {}
  })();

  const deadline = Date.now() + 5000;
  while (frames.length < 1 && Date.now() < deadline) await new Promise(r => setTimeout(r, 20));
  assert.ok(frames.length >= 1);
  const beforeCount = frames.length;

  const forgeRes = await fetch(`${base}/api/forge-blueprint`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ prompt: '星辉石阶试测' }),
  });
  assert.equal(forgeRes.status, 200);

  // 未配置公网密钥环境下锻造将很快失败并递增 BlueprintForge.version，应推送含 lastError 的新帧而非发空心跳
  let settled = null;
  const dl2 = Date.now() + 8000;
  while (Date.now() < dl2) {
    settled = frames.slice(beforeCount).find(f => f.blueprintForge?.status === 'idle' && f.blueprintForge?.lastError);
    if (settled) break;
    await new Promise(r => setTimeout(r, 30));
  }
  assert.ok(settled, '据点锻造失败收敛后 SSE 应即时推送更新帧');
  ac.abort();
  await loop;
});

test('未确认的蓝图租约跨重启保留，超时归还池首，重复确认不消耗后继蓝图', t => {
  const dir = mkdtempSync(join(tmpdir(), 'ashwood-lease-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  let forge = new BlueprintForge(dir, { autoRefill: false });
  forge.readyPool = [{ id: 'first' }, { id: 'second' }];
  const lease = forge.leaseForRaid();
  assert.equal(lease.blueprint.id, 'first');
  forge = new BlueprintForge(dir, { autoRefill: false });
  assert.equal(forge.public().readyCount, 1);
  now += 60000;
  assert.equal(forge.public().readyCount, 2);
  const replay = forge.leaseForRaid();
  assert.deepEqual(replay, lease);
  forge.ackDelivery(lease.deliveryId);
  forge.ackDelivery(lease.deliveryId);
  forge = new BlueprintForge(dir, { autoRefill: false });
  assert.equal(forge.consumeForRaid().id, 'second');
  assert.equal(forge.consumeForRaid(), null);
});
