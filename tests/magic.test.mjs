import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdirSync,mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {trialAbility,runAbilitySuite} from '../trial.mjs';
const lib=JSON.parse(readFileSync(new URL('../fixtures/library.json',import.meta.url),'utf8'));
const old=JSON.parse(readFileSync(new URL('../fixtures/legacy-library.json',import.meta.url),'utf8'));
const results=[];
test('AI rain respects all ceilings and its original cost, cadence, radius and per-floor damage',()=>{
  const skill=lib.find(s=>s.name==='烬落火雨');assert.equal(skill.manaCost,35);assert.equal(skill.duration,4);assert.equal(skill.cooldown,10);
  const indoor=trialAbility(skill,2,{scene:'outpost',hero:{x:16,y:16,z:0},target:{x:16,y:10,z:0},enemies:[{id:'hall',x:16,y:10,z:0},{id:'up',x:16,y:10,z:4},{id:'down',x:16,y:10,z:-4}],duration:5,restoreAt:.5});
  assert.equal(indoor.passed,true,indoor.errors.join('\n'));assert.deepEqual(indoor.metrics.damageByTarget,{hall:0,up:0,down:0});assert.equal(indoor.metrics.totalSpawned,2);assert.equal(indoor.metrics.restoreMatches,true);assert.ok(indoor.events.filter(e=>e.type==='impact'&&e.kind==='ground').every(e=>e.z===8));
  const outdoor=trialAbility(skill,2,{scene:'outpost',hero:{x:17,y:23,z:4},target:{x:21,y:23,z:4},enemies:[{id:'open',x:21,y:23,z:4},{id:'under',x:21,y:23,z:0},{id:'far',x:14,y:23,z:4}],duration:5,restoreAt:.5});
  assert.equal(outdoor.passed,true,outdoor.errors.join('\n'));assert.equal(outdoor.metrics.damageByTarget.open,20);assert.equal(outdoor.metrics.damageByTarget.under,0);assert.equal(outdoor.metrics.damageByTarget.far,0);assert.equal(outdoor.metrics.manaSpent,35);
  const field=outdoor.trace.find(t=>t.fields.length)?.fields[0];assert.equal(field.radius,4.5);assert.equal(field.z,4);assert.equal(field.exposure,'sky');
  const bolts=outdoor.events.filter(e=>e.type==='projectile-spawn');assert.equal(bolts.length,2);assert.ok(Math.abs(bolts[0].time-.2)<.06);assert.ok(Math.abs(bolts[1].time-.9)<.06);results.push({name:'rain-roof',...indoor},{name:'rain-open',...outdoor});
});
test('AI blaze preserves original enter / leave / refresh damage and isolates vertically stacked actors',()=>{
  const skill=lib.find(s=>s.name==='灼焰领域'),legacy=old.find(s=>s.name==='灼焰领域');
  const scenario={scene:'outpost',hero:{x:16,y:16,z:0},target:{x:16,y:10,z:0},enemies:[{id:'reenter',x:16,y:10,z:0,path:[{time:0,x:16,y:10},{time:.4,x:19,y:10},{time:1.5,x:16,y:10},{time:1.8,x:19,y:10}]},{id:'hold',x:17,y:10,z:0},{id:'up',x:16,y:10,z:4},{id:'down',x:16,y:10,z:-4}],duration:6,restoreAt:.75};
  const a=trialAbility(skill,2,scenario),b=trialAbility(legacy,2,scenario);assert.equal(a.passed,true,a.errors.join('\n'));assert.equal(b.passed,true,b.errors.join('\n'));assert.deepEqual(a.metrics.damageByTarget,b.metrics.damageByTarget);assert.deepEqual(a.metrics.statusesRefreshedByTarget,b.metrics.statusesRefreshedByTarget);assert.ok(a.metrics.statusesRefreshedByTarget.reenter>0);assert.equal(a.metrics.damageByTarget.up,0);assert.equal(a.metrics.damageByTarget.down,0);assert.equal(a.metrics.manaSpent,50);assert.equal(a.metrics.restoreMatches,true);results.push({name:'blaze-original-behavior',...a});
});
test('every original AI program still runs its effect and save/restore suite',t=>{
  for(const skill of lib){const report=runAbilitySuite(skill,2);assert.equal(report.passed,true,skill.name+': '+report.errors.join('\n'));results.push({name:skill.name,kind:'suite',passed:report.passed,scenarios:report.scenarios.map(s=>({name:s.scenario.name,passed:s.passed,metrics:s.metrics}))});}
  const outDir=process.env.ASHWOOD_EVIDENCE_DIR||mkdtempSync(join(tmpdir(),'ashwood-magic-regression-'));
  if(!process.env.ASHWOOD_EVIDENCE_DIR)t.after(()=>rmSync(outDir,{recursive:true,force:true}));
  mkdirSync(outDir,{recursive:true});
  writeFileSync(join(outDir,'magic-regression.json'),JSON.stringify(results,null,2));
});
