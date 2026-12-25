import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, openSync, closeSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { DatabaseSync } from 'node:sqlite';
import { normalizeDataDir } from '../src/data-lock.mjs';
import assert from 'node:assert/strict';

const root=fileURLToPath(new URL('..',import.meta.url));

/** 只终止本次创建且仍在运行的子进程，并等待句柄释放。 */
export async function stopTestChild(child) {
  if (!child?.pid || child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, 'exit');
  child.kill('SIGKILL');
  await exited;
}

/** 从独立服务的就绪日志取得实际地址，校验健康接口的 PID 后交给调用方。 */
export async function startTestServer(directory, options = {}) {
  const log = join(directory, 'server.log');
  const fd = openSync(log, 'w');
  let child;
  try {
    child = spawn(process.execPath, ['server.mjs'], {
      cwd: root, windowsHide: true, stdio: ['ignore', fd, fd],
      env: { ...process.env, ASHWOOD_MULTIUSER: '0', ...options, ASHWOOD_BIND: '127.0.0.1', ASHWOOD_PORT:'0', ASHWOOD_DATA_DIR:directory,
        LAYERS_PORT: '0', LAYERS_DATA_DIR: directory, ASHWOOD_USAGE_DIR: directory }
    });
  } finally { closeSync(fd); }

  try {
    await once(child, 'spawn');
    const deadline = Date.now() + 10000;
    while (Date.now() < deadline) {
      const output = readFileSync(log, 'utf8');
      if (child.exitCode !== null || child.signalCode !== null) throw Error('测试服务提前退出\n' + output);
      const base = output.match(/^Layers ready: (http:\/\/127\.0\.0\.1:\d+)\//m)?.[1];
      if (base) {
        const response = await fetch(base + '/api/health', { signal: AbortSignal.timeout(3000) });
        assert.equal(response.status, 200);
        const health = await response.json();
        if (options.ASHWOOD_MULTIUSER === '1') {
          assert.equal(health.multiuser, true);
          assert.equal(health.ok, true);
        } else {
          const expectedFp = createHash('sha256').update(normalizeDataDir(directory).toLowerCase()).digest('hex').slice(0, 16);
          assert.equal(health.ok, true, '健康接口应返回 ok=true');
          assert.equal(health.saveFingerprint, expectedFp, '健康接口存档指纹与测试目录不符');
        }
        return { child, base, health, log };
      }
      await delay(25);
    }
    throw Error('等待测试服务就绪超时\n' + readFileSync(log, 'utf8'));
  } catch (error) {
    await stopTestChild(child);
    throw error;
  }
}

/** 读取持久化证据，查询失败时也释放只读数据库句柄。 */
function durable(directory){const db=new DatabaseSync(directory+'/worlds.sqlite',{readOnly:true});try{return {world:JSON.parse(db.prepare('SELECT state FROM worlds WHERE id=?').get('A').state),chunks:db.prepare('SELECT key,state FROM chunks WHERE world_id=? ORDER BY key').all('A').map(r=>({key:r.key,state:JSON.parse(r.state)})),entities:db.prepare('SELECT id,state FROM entities WHERE world_id=? ORDER BY id').all('A').map(r=>({id:r.id,state:JSON.parse(r.state)}))};}finally{db.close();}}

/** 让真实服务持续推进，直到目标火球出现，再暂停并保存该提交点。 */
async function pauseAtBolt(get, post, tag) {
  const signal = AbortSignal.timeout(10000);
  while (!signal.aborted) {
    await post('input', {}, signal);
    const state = await get(signal);
    if (state.combat.projectiles.some(p => p.tag === tag) &&
        state.combat.props.some(p => p.id === 'outpost:crate-yard' && p.hp < 18)) {
      await post('input', { paused: true }, signal);
      await post('save', {}, signal);
      return;
    }
    await delay(25);
  }
  throw Error('等待火球及木箱受损超时：' + tag);
}

/** 强制终止服务后从同一临时存档重启，核对持续法术与删除结果。 */
async function verifyRestart(){
  const directory=mkdtempSync(join(tmpdir(),'ashwood-process-'));
  const options={ASHWOOD_START_TIER:'4'};
  let server;
  /** 读取当前服务快照，可与轮询共用截止时间。 */
  const get=async signal=>{
    const response=await fetch(server.base+'/api/state',{signal});
    assert.equal(response.status,200);
    return response.json();
  };
  /** 提交操作并校验响应，失败时保留服务端错误。 */
  const post=async(action,data={},signal)=>{
    const response=await fetch(server.base+'/api/'+action,{
      method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(data),signal
    });
    const body=await response.json();
    assert.equal(response.status,200,JSON.stringify(body));
    return body;
  };
  try{
    server=await startTestServer(directory,options);
    const first=server.health;
    await post('create',{id:'A',name:'process proof',seed:'restart'});
    await post('input',{});await post('cast',{slot:'q',target:{x:19,y:33,z:0,surfaceId:'terrain'}});
    await pauseAtBolt(get,post,'rain1');
    const before=durable(directory),publicBefore=await get();
    assert.equal(publicBefore.combat.active.length,1);assert.ok(publicBefore.combat.props.find(e=>e.id==='outpost:crate-yard').hp<18);assert.equal(before.chunks.flatMap(c=>c.state.active)[0].memory.spawned,1);
    await stopTestChild(server.child);server=await startTestServer(directory,options);
    const second=server.health,after=durable(directory),publicAfter=await get();
    assert.notEqual(first.pid,second.pid);assert.deepEqual(after,before);assert.equal(publicAfter.world.z,0);assert.equal(publicAfter.combat.active.length,1);
    await pauseAtBolt(get,post,'rain2');
    const continued=durable(directory);assert.equal(continued.chunks.flatMap(c=>c.state.active)[0].memory.spawned,2);
    const program=continued.chunks.flatMap(c=>c.state.active)[0];assert.equal(program.skillId,publicBefore.combat.skills.find(s=>s.slot==='q').id);assert.equal(new Set(continued.entities.map(e=>e.id)).size,continued.entities.length);
    mkdirSync(join(root,'evidence'),{recursive:true});
    writeFileSync(root+'evidence/process-restart.json',JSON.stringify({passed:true,firstPid:first.pid,secondPid:second.pid,directory,programId:program.id,sourceHash:publicBefore.combat.skills.find(s=>s.slot==='q').sourceHash,exactDatabaseRestore:true,spawnsBefore:1,spawnsAfterContinuation:2,playerPosition:publicAfter.world,entities:continued.entities},null,2));console.log('PASS: actual forced restart preserves active source/memory, fields, damage, position and once-only continuation.');
    // 在真实服务上删除正在维持的魔法，验证路由、清槽及再次重启后的持久状态。
    const removedId=program.skillId;await post('delete-skill',{id:removedId});const deleted=await get();
    assert.equal(deleted.library.some(s=>s.id===removedId),false);assert.equal(Object.values(deleted.profile.equipped).includes(removedId),false);
    for(const key of ['active','projectiles','fields','effects'])assert.equal(deleted.combat[key].some(a=>a.skillId===removedId||a.abilityId===removedId),false);
    await stopTestChild(server.child);server=await startTestServer(directory,options);const restoredDeletion=await get();assert.equal(restoredDeletion.library.some(s=>s.id===removedId),false);assert.equal(restoredDeletion.combat.active.some(a=>a.skillId===removedId),false);
    console.log('PASS: delete-skill API clears equipped slots and live effects, and remains deleted after a real restart.');
  }finally{
    try{await stopTestChild(server?.child);}finally{rmSync(directory,{recursive:true,force:true});}
  }
}

if (import.meta.main) await verifyRestart();
