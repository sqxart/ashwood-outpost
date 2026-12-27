import { navigation } from '../src/space.mjs';
// Fixed routes and deterministic input replay; no AI player or external model.
import assert from 'node:assert/strict';
import { spawn,execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync,mkdirSync,readFileSync,writeFileSync,rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { resolveChromePath } from './lib/chrome-path.mjs';
const root=fileURLToPath(new URL('..',import.meta.url)),directory=mkdtempSync(join(tmpdir(),'ashwood-replay-'));
const evidence=join(root,'evidence','recovery');mkdirSync(evidence,{recursive:true});
const soakOnly=process.env.RECOVERY_SOAK_ONLY==='1',reportFile=soakOnly?'soak.json':'playthrough.json';
const base='http://127.0.0.1:63950',delay=ms=>new Promise(r=>setTimeout(r,ms));
const report={commit:execFileSync('git',['rev-parse','HEAD'],{cwd:root,encoding:'utf8'}).trim(),startedAt:new Date().toISOString(),mode:soakOnly?'pre-unlocked fixture, real keyboard/mouse, repeated spells and chunk visits':'fixed model responses, real Worker and keyboard/mouse, no runtime mutation',steps:[],errors:[]};
let child,browser,page,logs='',held=[];
const save=()=>writeFileSync(join(evidence,reportFile),JSON.stringify(report,null,2));
const state=async()=>{const r=await fetch(base+'/api/state');return r.json();};
async function keys(next){for(const k of held)if(!next.includes(k))await page.keyboard.up(k);for(const k of next)if(!held.includes(k))await page.keyboard.down(k);held=next;}
async function record(name){const s=await state();report.steps.push({name,at:new Date().toISOString(),world:s.world,mission:s.mission,profile:s.profile,diagnostics:await page.evaluate(()=>window.layersDiagnostics())});save();console.log(name,s.world?`${s.world.x.toFixed(1)},${s.world.y.toFixed(1)},${s.world.z.toFixed(1)} hp=${Math.ceil(s.world.hp)}`:'camp');}
async function moveTo(x,y,tolerance=.14){
  const until=Date.now()+20000;let lastPosition=null,stuckAt=Date.now(),detour=false;
  while(Date.now()<until){const s=await state(),p=await page.evaluate(()=>window.layersDiagnostics().world);assert.ok(!s.combat?.defeated,'replay player defeated');const dx=x-p.x,dy=y-p.y;if(Math.hypot(dx,dy)<=tolerance){await keys([]);return;}
    if(lastPosition&&Math.hypot(p.x-lastPosition.x,p.y-lastPosition.y)>.06)stuckAt=Date.now();
    if(Date.now()-stuckAt>300)detour=true;lastPosition={x:p.x,y:p.y};
    if(detour){
      const obstacles=[...s.entities.filter(e=>['tree','rock'].includes(e.kind)),...s.combat.props];
      const dir=navigation(s.space,p,{x,y,z:p.z,surfaceId:p.surfaceId},obstacles);
      await keys([...(Math.abs(dir.x)>.1?[dir.x>0?'KeyD':'KeyA']:[]),...(Math.abs(dir.y)>.1?[dir.y>0?'KeyS':'KeyW']:[])]);await delay(35);continue;
    }
    const horizontal=Math.abs(dx)>Math.abs(dy),distance=horizontal?Math.abs(dx):Math.abs(dy),sprint=distance>1.5;
    await keys([horizontal?(dx>0?'KeyD':'KeyA'):(dy>0?'KeyS':'KeyW'),...(sprint?['ShiftLeft']:[])]);await delay(Math.max(10,Math.min(50,distance/(sprint?11.5:7.5)*1000)));
  }
  await keys([]);await record(`blocked route to ${x},${y}`);throw Error(`route blocked at ${x},${y}`);
}
async function aim(x,y,z){const point=await page.evaluate(p=>window.replayPoint(p.x,p.y,p.z),{x,y,z});await page.mouse.move(point.x,point.y);await delay(45);}
async function clickPreferred(primary,fallback){const btn=page.locator(primary);await (await btn.isVisible()?btn:page.locator(fallback)).click();}
async function research(request,slot){
  await clickPreferred('#v4QuickWorkshop','#magicButton');await page.locator('#researchModePills [data-mode="create"]').click();await page.locator('#researchRequest').fill(request);await page.locator('#researchStart').click();
  await page.locator('.job-ready').last().waitFor({timeout:12000});await page.locator('.job-ready').last().locator(`[data-slot="${slot}"]`).click();await page.locator('#closeWorldWorkshop').click();
  await record('researched '+request+' -> '+slot);
}
// Fight only the visible occupants of the authored room. Tracking and key timing
// are fixed algorithms; no model decides inputs or inspects screenshots.
async function clearRoom(overcharge=false){
  await keys([]);let charged=false;
  for(let i=0;i<280;i++){
    const s=await state(),p=s.world;assert.ok(!s.combat.defeated,'replay player defeated');
    const target=s.combat.enemies.filter(e=>e.hp>0&&Math.abs((e.z??0)-p.z)<1.5&&Math.hypot(e.x-p.x,e.y-p.y)<9).sort((a,b)=>a.id.localeCompare(b.id))[0];
    if(!target){await keys([]);await page.mouse.up();return;}
    await aim(target.x,target.y,(target.z??0)+.8);
    if(p.mana>=35&&(p.cooldowns.q||0)<=s.time){
      await keys([]);if(overcharge&&!charged){await page.keyboard.down('KeyQ');await delay(590);await page.keyboard.up('KeyQ');charged=true;}else await page.keyboard.press('KeyQ');
    }
    const dx=target.x-p.x,dy=target.y-p.y,d=Math.hypot(dx,dy);
    await keys(d>2.3?[...(Math.abs(dx)>.4?[dx>0?'KeyD':'KeyA']:[]),...(Math.abs(dy)>.4?[dy>0?'KeyS':'KeyW']:[])]:[]);
    await page.mouse.down();await delay(110);
  }
  await keys([]);await page.mouse.up();await record('combat timeout');throw Error('room did not clear');
}
async function activate(node){
  const points={ground:[12,6.2],upper:[24,21.7],basement:[12,3.8]};
  for(let attempt=0;attempt<3;attempt++){
    await moveTo(...points[node]);const before=await state();await clearRoom(before.mission.id==='T3');await moveTo(...points[node]);
    await page.keyboard.press('KeyF');await delay(180);
    const s=await state();if(s.mission.restored.includes(node)){await record('activated '+node);return;}
    if(!s.message.includes('战备封锁'))throw Error(`${s.world.id}/${node}: ${s.message}`);
  }
  throw Error('node guards not cleared: '+node);
}
async function enter(id){await page.locator(`[data-mission="${id}"]`).click();await page.locator('#worldHud').waitFor({state:'visible'});await delay(200);await record('entered '+id);}
async function camp(){await keys([]);await page.mouse.up();await clickPreferred('#v4QuickCamp','#campButton');await page.locator('#campPanel').waitFor({state:'visible'});await page.locator('[data-hub-tab="rift"]').click();}
async function groundRoom(id){await moveTo(16,18);await moveTo(id==='T5'?10.5:16,16.5);await clearRoom(id==='T3');if(id==='T5'){await moveTo(10.5,16.5);await moveTo(10.5,7);await clearRoom();}else{await moveTo(17.0,14);await moveTo(17.0,7);await clearRoom(id==='T3');}}
async function upperRoom(id){await moveTo(id==='T5'?10.5:17.0,7);await moveTo(id==='T5'?10.5:17.0,17.5);await moveTo(8.5,17.5);await moveTo(8.5,3);await moveTo(id!=='T2'?23:19,3);await moveTo(id!=='T2'?23:19,18);await moveTo(19,18);await moveTo(19,23);await clearRoom();}
async function basementRoom(id){await moveTo(19,23);await moveTo(19,18);await moveTo(id!=='T2'?23:19,18);await moveTo(id!=='T2'?23:19,3);await moveTo(8.5,3);await moveTo(8.5,17.5);await moveTo(23.5,17.5);await moveTo(23.5,3);await moveTo(20,3);await clearRoom();if(id==='T2'){await moveTo(13,3);await moveTo(12,3.8);}else await moveTo(18,7);await clearRoom();}
try{
  child=spawn(process.execPath,['--import','./tests/fixtures/offline-model.mjs','server.mjs'],{cwd:root,windowsHide:true,env:{...process.env,LAYERS_PORT:'63950',LAYERS_DATA_DIR:directory,ASHWOOD_START_TIER:soakOnly?'4':'0',ASHWOOD_EMPTY_LIBRARY:soakOnly?'0':'1',ASHWOOD_USAGE_DIR:directory,ASHWOOD_GENERATED_DIR:join(directory,'generated')},stdio:['ignore','pipe','pipe']});child.stderr.on('data',b=>logs+=b);child.stdout.on('data',b=>logs+=b);await once(child,'spawn');
  for(let i=0;i<100;i++){try{const h=await(await fetch(base+'/api/health')).json();if(h.ok&&h.app==='greywood-layers'){report.health=h;break;}}catch{}await delay(50);}assert.ok(report.health,logs);
  browser=await chromium.launch({executablePath:resolveChromePath(),headless:true,args:['--enable-webgl']});page=await browser.newPage({viewport:{width:1280,height:720}});page.on('pageerror',e=>report.errors.push(e.message));
  const source=readFileSync(join(root,'public/app.mjs'),'utf8');await page.route('**/app.mjs',route=>route.fulfill({contentType:'text/javascript',body:source+"\nwindow.replayPoint=(x,y,z)=>{const p=scene.project(x,y,z),r=scene.canvasRect;return{x:p.x+r.left,y:p.y+r.top}};"}));
  await page.goto(base);await page.locator('[data-hub-tab="armory"]').click();await page.locator('.weapon-card').getByText('灰林重剑',{exact:false}).click();await page.locator('[data-hub-tab="rift"]').click();
  for(const id of (soakOnly?[]:['T1','T2','T3','T4','T5'])){
    await enter(id);
    if(id==='T1')await research('回放：在目标位置释放强力火焰爆发','q');
    if(id==='T4')await research('植物图腾并在目标位置爆发','e');
    await groundRoom(id);
    if(id!=='T2'){
      if(id==='T4'){await moveTo(12,6.2);await aim(12.85,5.2,0);await page.keyboard.press('KeyE');await delay(250);assert.ok((await state()).mission.restored.includes('ground'),'plant totem activates plate');}
      else await activate('ground');
    }
    if(id!=='T1'){await upperRoom(id);await activate('upper');await basementRoom(id);if(id==='T2')assert.ok((await state()).profile.windAwakened);await activate('basement');}
    const completed=await state();assert.equal(completed.mission.completed,true,id);await record('completed '+id);await page.screenshot({path:join(evidence,'replay-'+id+'.png')});await camp();
  }
  if(!soakOnly){await enter('R');await groundRoom('R');await activate('ground');await upperRoom('R');await activate('upper');assert.equal((await state()).profile.tier,4);await record('completed R');await camp();}
  await page.locator('[data-world="A"] button').click();await page.locator('#worldSeedInput').fill('greywood-21847');await page.locator('#createSubmit').click();await page.locator('#worldHud').waitFor({state:'visible'});await record('created persistent A');
  const resources=[];
  for(let lap=0;lap<(soakOnly?48:6);lap++){
    if(soakOnly){await aim(19,33,0);await page.keyboard.press('KeyQ');await page.keyboard.press('KeyE');if(lap===0){await delay(600);await page.screenshot({path:join(evidence,'soak-spells.png')});}}
    // Authored outdoor circuit crosses chunk boundaries; no teleport or fixture mutation.
    for(const point of [[16,37.5],[48,37.5],[48,65],[16,65],[16,29]])await moveTo(...point);
    await page.keyboard.press('KeyH');await delay(150);await page.keyboard.press('Escape');
    await camp();await page.locator('[data-world="A"] button').click();await page.locator('#worldHud').waitFor({state:'visible'});await delay(200);
    resources.push(await page.evaluate(()=>window.layersDiagnostics()));await record('persistent lap '+lap);
  }
  report.resources=resources;
  assert.ok(resources.every(r=>r.frameP95<25),'sustained replay retains the existing P95 limit');assert.ok(resources.at(-1).geometries<=resources[1].geometries+12,'repeated visits must release obsolete geometry');
  const before=(await state()).world;await page.reload();await page.waitForFunction(()=>window.layersDiagnostics()?.world);const after=(await state()).world;assert.ok(Math.hypot(after.x-before.x,after.y-before.y)<.03);await record('persistent refresh');
  assert.deepEqual(report.errors,[]);report.finishedAt=new Date().toISOString();report.passed=true;console.log('PASS: deterministic T1–T5/R/persistent browser replay');
}catch(error){report.failure=error.stack;report.serverLog=logs;try{report.finalState=await state();await page?.screenshot({path:join(evidence,soakOnly?'soak-failure.png':'replay-failure.png')});}catch{}throw error;}
finally{
  try{save();}
  finally{
    try{await browser?.close();}
    finally{
      try{if(child?.pid&&child.exitCode===null&&child.signalCode===null){const exited=once(child,'exit');child.kill();await exited;}}
      finally{rmSync(directory,{recursive:true,force:true});}
    }
  }
}
