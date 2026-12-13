import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdirSync,mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {trialAbility} from '../trial.mjs';
test('unchanged legacy magic casts on upper and basement surfaces without damaging stacked targets',t=>{
  const library=JSON.parse(readFileSync(new URL('../fixtures/library.json',import.meta.url),'utf8')),results=[];
  for(const skill of library.filter(s=>s.spaceVersion===1))for(const z of [-4,4]){
    const report=trialAbility(skill,2,{scene:'outpost',name:skill.name+'@'+z,hero:{x:16,y:16,z},target:{x:19,y:16,z},aim:{x:1,y:0},enemies:[{id:'local',x:19,y:16,z,hp:200},{id:'stacked',x:19,y:16,z:0,hp:200}],duration:Math.min(20,skill.duration+4),restoreAt:.5});
    assert.equal(report.passed,true,skill.name+': '+report.errors.join('\n'));assert.ok(report.metrics.damageByTarget.local>0,skill.name+' did not affect its local target');assert.equal(report.metrics.damageByTarget.stacked,0,skill.name+' leaked through a floor');assert.equal(report.metrics.restoreMatches,true);results.push({name:skill.name,z,metrics:report.metrics,passed:report.passed});
  }
  const outDir=process.env.ASHWOOD_EVIDENCE_DIR||mkdtempSync(join(tmpdir(),'ashwood-legacy-layers-'));
  if(!process.env.ASHWOOD_EVIDENCE_DIR)t.after(()=>rmSync(outDir,{recursive:true,force:true}));
  mkdirSync(outDir,{recursive:true});
  writeFileSync(join(outDir,'legacy-layers.json'),JSON.stringify(results,null,2));
});
