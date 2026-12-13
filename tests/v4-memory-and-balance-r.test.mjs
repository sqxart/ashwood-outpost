import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { once } from 'node:events';
import { Worker } from 'node:worker_threads';
import test from 'node:test';
import { runV4BalanceSimulation } from '../scripts/sim-v4-balance.mjs';
import { abyssCombatTuning } from '../src/abyss-spiral.mjs';
import { DIFFICULTIES } from '../src/economy.mjs';

test('30 次换房与 20 次预览切换后资源进入平台，退出释放实例资源',async t=>{
  const worker=new Worker(new URL('./helpers/v4-memory-scene.mjs',import.meta.url));
  t.after(()=>worker.terminate());
  const [samples]=await once(worker,'message');
  t.diagnostic(JSON.stringify(samples));
  for(const [early,late] of [['room15','room30'],['preview10','preview20']]){
    for(const kind of ['geometries','textures','materials','instances']){
      assert.ok(samples[early][kind]>0);
      assert.ok(samples[late][kind]<=samples[early][kind],late+' '+kind);
    }
  }
  assert.deepEqual(samples.afterDispose,{geometries:0,textures:0,materials:0,instances:0});
});

test('主控保留薄挂载核心接口，伙伴说明使用共鸣芯片',()=>{
  const read=path=>readFileSync(new URL('../'+path,import.meta.url));
  const app=read('public/app.mjs');
  assert.match(app.toString(),/if\(scene\.canvas\)installInspectTooltip\(\);/);
  assert.match(app.toString(),/import\('\.\/v4-client-boot\.mjs'\)/);
  for(const dir of ['public','src']){
    for(const name of readdirSync(new URL('../'+dir+'/',import.meta.url)).filter(name=>name.endsWith('.mjs'))){
      assert.doesNotMatch(read(dir+'/'+name).toString(),/共振芯片/,name);
    }
  }
  for(const file of ['src/companions.mjs','public/hub-diorama.mjs'])assert.match(read(file).toString(),/共鸣芯片/);
});

test('百局实战覆盖深渊节点、六物种四群系、同种子伙伴和首领破防',async t=>{
  const report=await runV4BalanceSimulation();
  const {abyss,ecology,companions,bosses}=report;
  assert.deepEqual([report.runs,abyss.runs,ecology.runs,companions.runs,bosses.runs],[100,40,30,15,15]);
  assert.equal(report.oneShots,0);
  assert.equal(report.timeouts,0);
  assert.ok(abyss.maxSpeed>0&&abyss.maxSpeed<=1.45);
  for(const difficulty of Object.values(DIFFICULTIES)){
    for(const floor of [1,5,10,15,10000])assert.ok(abyssCombatTuning(difficulty,floor,['mut-gale-currents']).speedMult<=1.45);
  }
  assert.equal(abyss.passedByFloor.length,15);
  assert.ok(abyss.passedByFloor.every((n,i)=>n>0&&n<=(i?abyss.passedByFloor[i-1]:abyss.runs)));
  assert.equal(Object.keys(abyss.builds).length,4);
  const finisher=abyss.observations.find(row=>row.cleared===15);
  assert.deepEqual(finisher.bossFloors,[5,10,15]);
  assert.deepEqual(finisher.restFloors,[3,6,9,12]);
  assert.ok(finisher.mutations.length>0);
  assert.equal(finisher.boons.length,15);
  assert.equal(Object.keys(ecology.species).length,6);
  assert.ok(ecology.observations.every(row=>row.primitiveFired&&row.killSeconds>0));
  for(const group of Object.values(ecology.species)){
    assert.equal(group.runs,5);
    assert.equal(new Set(group.biomes).size,4);
    assert.ok(group.kills>0&&group.meanKillSeconds>0&&Number.isFinite(group.meanDamageTaken));
  }
  const paired=new Map();
  for(const row of companions.observations){
    if(!paired.has(row.seed))paired.set(row.seed,[]);
    paired.get(row.seed).push(row.variant);
  }
  assert.equal(paired.size,5);
  for(const variants of paired.values())assert.deepEqual(variants.sort(),['companion','golem','raven']);
  for(const variant of Object.values(companions.variants)){
    assert.ok(variant.survivalRate>=0&&variant.survivalRate<=1);
    assert.ok(variant.stasisRate>=0&&variant.stasisRate<=1);
    assert.ok(variant.averageCleared>0&&variant.averageCleared<=5);
  }
  assert.equal(Object.keys(bosses.profiles).length,4);
  for(const boss of Object.values(bosses.profiles)){
    assert.ok(boss.runs>0);
    assert.deepEqual([boss.phaseTwo,boss.windowSeconds,boss.damageMultiplier,boss.expiredMultiplier],[boss.runs,3,1.35,1]);
  }
  t.diagnostic(JSON.stringify({averageCleared:abyss.averageCleared,passedByFloor:abyss.passedByFloor,
    maxSpeed:abyss.maxSpeed,oneShots:report.oneShots,timeouts:report.timeouts,calibration:report.calibration}));
});
