// Reusable deterministic workload. No external models or player save files.
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { navigation } from '../src/space.mjs';
import { execFileSync } from 'node:child_process';
import { WorldStore } from '../src/store.mjs';
import { StreamingWorld } from '../src/world.mjs';

const root = new URL('..', import.meta.url), directory = mkdtempSync(join(tmpdir(), 'ashwood-recovery-'));
const label = process.env.RECOVERY_LABEL || 'latest';
const store = new WorldStore(join(directory, 'worlds.sqlite'));
const game = new StreamingWorld(store, { startTier: 4 });
const measure = fn => { const at = performance.now(); const value = fn(); return { ms: performance.now() - at, value }; };
const summary = values => { const s = values.toSorted((a,b)=>a-b); return { median:s[Math.floor(s.length*.5)],p95:s[Math.floor(s.length*.95)],max:s.at(-1) }; };
const report = { sourceHashes:Object.fromEntries(['src/space.mjs','src/world.mjs','src/store.mjs','src/spell-ops.mjs','world.mjs'].map(file=>[file,createHash('sha256').update(readFileSync(new URL(file,root))).digest('hex')])), commit:execFileSync('git',['rev-parse','HEAD'],{cwd:root,encoding:'utf8'}).trim(),label,seed:'greywood-21847',step:1/30,cases:[] };
try {
  // Preexisting world uses the same seed even after new-world progression gates change.
  store.createWorld('A','Measurement','greywood-21847');game.enter('A');
  for(const name of ['idle','dense-spells','cross-chunks','sustained']) {
    const ticks=[],snapshots=[],serialization=[],bytes=[],saves=[];
    const frames=name==='sustained'?3600:300;
    for(let i=0;i<frames;i++) {
      const w=game.runtime,p=w.player;
      if(name==='dense-spells'&&i%60===0){p.mana=p.maxMana;p.cooldowns={};const slot=i%120?'q':'e',skill=w.skills.find(s=>s.slot===slot);if(skill&&!w.active.some(a=>a.skillId===skill.id&&!a.finished))game.cast(slot,{x:p.x,y:p.y,z:p.z});}
      game.setInput({x:name==='cross-chunks'?1:0,y:0});
      ticks.push(measure(()=>game.tick(1/30)).ms);
      if(i%2===0){
        const shot=measure(()=>game.snapshot(game.epoch));snapshots.push(shot.ms);
        // Three concurrent research progress records model snapshot serialization only.
        shot.value.research={jobs:Array.from({length:3},(_,j)=>({id:String(j),status:'running',stage:'本地确定性测量',trace:[]}))};
        const json=measure(()=>JSON.stringify(shot.value));serialization.push(json.ms);bytes.push(Buffer.byteLength(json.value));
      }
      if(i%75===0)saves.push(measure(()=>game.save()).ms);
    }
    report.cases.push({name,frames,tickMs:summary(ticks),snapshotMs:summary(snapshots),serializeMs:summary(serialization),responseBytes:summary(bytes),saveMs:summary(saves),stats:game.snapshot(game.epoch).stats});
  }
  const corridor={structures:[{id:'corridor',surfaces:[{id:'floor',rect:[0,0,20,2],z:0,holes:[],walkable:true}],walls:[{rect:[0,-.2,20,.2],z1:0,z2:3},{rect:[0,1.8,20,2.2],z1:0,z2:3},{rect:[-.2,0,.2,2],z1:0,z2:3},{rect:[19.8,0,20.2,2],z1:0,z2:3}],links:[],terrainHoles:[]}]};
  const actor={x:8.45,y:1,z:0,surfaceId:'floor'},target={x:19,y:1,z:0,surfaceId:'floor'},totem={id:'blocked',kind:'decoy',x:10,y:1,z:0,hp:24,radius:1.2};
  const routes=Array.from({length:30},()=>measure(()=>navigation(corridor,actor,target,[totem])).ms);report.blockedRouteMs=summary(routes);
  mkdirSync(new URL('evidence/recovery/',root),{recursive:true});
  writeFileSync(new URL(`evidence/recovery/${label}.json`,root),JSON.stringify(report,null,2));
  console.log(JSON.stringify(report,null,2));
} finally { store.close();rmSync(directory,{recursive:true,force:true}); }
