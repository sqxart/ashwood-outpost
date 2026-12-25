import { WorldStore } from '../src/store.mjs';
import { StreamingWorld } from '../src/world.mjs';
import assert from 'node:assert/strict';
import { startTestServer, stopTestChild } from '../tests/verify-process.mjs';
import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { resolveChromePath } from './lib/chrome-path.mjs';

const root=fileURLToPath(new URL('..',import.meta.url));
const directory=mkdtempSync(join(tmpdir(),'ashwood-movement-'));
const evidence=join(root,'evidence','movement');
const label=process.env.MOVEMENT_LABEL||'latest';
const delay=ms=>new Promise(resolve=>setTimeout(resolve,ms));
let server,browser;
const report={label,directory,files:{},cases:[],errors:[],traffic:[]};

// Observational instrumentation only: the production input, HTTP, physics and rendering
// paths run unchanged. Samples are copied at the end of each real animation frame.
const observation=`
const probe={server:null,updates:[],frames:[]};
function update(next){
  probe.server={at:performance.now(),time:next.time,world:next.world?{...next.world}:null,movement:next.movement};
  const start=performance.now();applyUpdate(next);
  probe.updates.push({at:start,ms:performance.now()-start});
}
window.captureMovement=duration=>new Promise(resolve=>{
  const frames=[],start=performance.now(),updateStart=probe.updates.length;
  function sample(now){
    const p=scene.hero.position,f=scene.follow,s=p.clone().project(scene.camera),w=state?.world;
    frames.push({at:now,world:w?{x:w.x,y:w.y,z:w.z,surfaceId:w.surfaceId}:null,
      hero:{x:p.x,y:p.z,z:p.y},follow:{x:f.x,y:f.z,z:f.y},screen:{x:s.x,y:s.y},
      server:probe.server,combo:state?.combat?.player?.comboStep,projectiles:state?.combat?.projectiles?.length||0,fields:state?.combat?.fields?.length||0,time:state?.time});
    if(now-start<duration)requestAnimationFrame(sample);
    else resolve({frames,updates:probe.updates.slice(updateStart)});
  }
  requestAnimationFrame(sample);
});
window.movementScreenPoint=(x,y,z)=>{const p=scene.project(x,y,z),r=scene.canvas.getBoundingClientRect();return{x:p.x+r.left,y:p.y+r.top};};
`;

function summarise(samples,speed){
  const frames=samples.frames.filter(f=>f.at>=samples.frames[0].at+250);
  assert.ok(frames.length>=20,'need enough real animation frames to measure movement');
  const first=frames[0],last=frames.at(-1),seconds=(last.at-first.at)/1000;
  const result={frames:frames.length,seconds,expectedSpeed:speed};
  for(const field of ['world','hero','follow']){
    const steps=frames.slice(1).map((f,i)=>({at:f.at,delta:frames[i][field].y-f[field].y,dt:f.at-frames[i].at}));
    const reverse=steps.filter(s=>s.delta<-1e-6);
    result[field]={speed:(first[field].y-last[field].y)/seconds,reverseFrames:reverse.length,
      reverseHz:reverse.length/seconds,worstReverse:Math.min(0,...steps.map(s=>s.delta)),
      minFrameSpeed:Math.min(...steps.map(s=>s.delta/(s.dt/1000)))};
  }
  const sorted=frames.slice(1).map((f,i)=>f.at-frames[i].at).sort((a,b)=>a-b);
  result.frameMs={p50:sorted[Math.floor(sorted.length*.5)],p95:sorted[Math.floor(sorted.length*.95)],max:sorted.at(-1)};
  const updates=samples.updates.map(u=>u.ms).sort((a,b)=>a-b);
  result.updateMs={p95:updates[Math.floor(updates.length*.95)],max:updates.at(-1)};
  result.screenDrift=Math.max(...frames.map(f=>Math.hypot(f.screen.x-first.screen.x,f.screen.y-first.screen.y)));
  return result;
}

try{
  // 独立脚本进程内重定向临时目录，启动失败时也能回收 Playwright 配置与附件。
  process.env.TEMP=process.env.TMPDIR=directory;
  mkdirSync(evidence,{recursive:true});
  for(const file of ['public/app.mjs','public/layer-scene.mjs','server.mjs','src/world.mjs','src/movement.mjs','world.mjs','public/connection.mjs','public/snapshot.mjs','public/layer-effects.mjs','public/layer-building.mjs','public/layer-visibility.mjs','public/layer-picking.mjs']){
    report.files[file]=createHash('sha256').update(readFileSync(join(root,file))).digest('hex');
  }
  if(process.env.MOVEMENT_EXTENDED==='1'){
    // Capacity fixture for rendering/simulation load, not a research outcome.
    const store=new WorldStore(join(directory,'worlds.sqlite'));
    try{
      const game=new StreamingWorld(store,{startTier:4});
      game.profile.change('fixture','six-slot load',p=>{p.upgrades.extraSlots=4;});
      const source="function step(v,e,m){return {ops:e.type==='cast'?[...Array.from({length:8},(_,i)=>({type:'projectile',tag:'load-'+i,dx:1,dy:1,z:2,vx:0,vy:0,damage:1,life:4,element:'ice'})),{type:'field',x:v.hero.x,y:v.hero.y,radius:1,damage:1,duration:4,element:'wind'}]:[],memory:m}}";
      for(let i=0;i<6;i++)game.recordSkill({id:'capacity-'+i,name:'压力夹具 '+i,description:'六槽负载，非模型研发成果',tier:2,spaceVersion:2,manaCost:16,cooldown:3,duration:4,source});
    }finally{store.close();}
    report.loadFixture={skills:6,projectilesPerCast:8,fieldsPerCast:1,externalModel:false};
  }
  server=await startTestServer(directory,{ASHWOOD_START_TIER:'4'});
  const {base,health}=server;
  Object.assign(report,{base,health});
  browser=await chromium.launch({executablePath:resolveChromePath(),headless:true,args:['--enable-webgl']});
  const page=await browser.newPage({viewport:{width:1280,height:720}});
  page.on('response',async response=>{if(!response.url().includes('/api/'))return;try{await response.finished();const sizes=await response.request().sizes();report.traffic.push({path:new URL(response.url()).pathname,...sizes,timing:response.request().timing()});}catch{}});
  page.on('pageerror',error=>report.errors.push(error.message));
  page.on('console',msg=>{if(msg.type()==='error')report.errors.push(msg.text());});
  const source=readFileSync(join(root,'public','app.mjs'),'utf8');
  assert.ok(source.includes('function update(next){'),'snapshot observation seam exists');
  await page.route('**/app.mjs',route=>route.fulfill({contentType:'text/javascript',body:observation+source.replace('function update(next){','function applyUpdate(next){')}));
  await page.goto(base);
  for(const [index,scenario] of [
    {name:'walk',speed:7.5,duration:1600},
    {name:'sprint',speed:11.5,duration:1100},
    {name:'walk-sword-combo',speed:7.5,duration:1600,attack:true},
  ].entries()){
    if(index){
      const campBtn=page.locator('#v4QuickCamp');
      await (await campBtn.isVisible()?campBtn:page.locator('#campButton')).click();
      await page.locator('#campPanel').waitFor({state:'visible'});
    }
    await page.locator(`[data-world="${['A','B','C'][index]}"] button`).click();
    await page.locator('#worldSeedInput').fill('greywood-21847');
    await page.locator('#createSubmit').click();
    await page.locator('#worldHud').waitFor({state:'visible'});
    await page.waitForFunction(()=>Boolean(window.captureMovement));
    await delay(900);
    if(scenario.attack){
      const point=await page.evaluate(()=>{const w=window.layersDiagnostics().world;return window.movementScreenPoint(w.x,w.y-2,w.z);});
      await page.mouse.move(point.x,point.y);await delay(100);await page.mouse.down();
    }
    if(scenario.speed===11.5)await page.keyboard.down('ShiftLeft');
    await page.keyboard.down('KeyW');
    const samples=await page.evaluate(ms=>window.captureMovement(ms),scenario.duration);
    await page.keyboard.up('KeyW');
    if(scenario.speed===11.5)await page.keyboard.up('ShiftLeft');
    if(scenario.attack)await page.mouse.up();
    const stopped=await page.evaluate(()=>window.captureMovement(300));
    const summary=summarise(samples,scenario.speed);
    report.cases.push({name:scenario.name,summary,...samples,stopped});
    console.log(JSON.stringify({name:scenario.name,...summary},null,2));
    writeFileSync(join(evidence,label+'.json'),JSON.stringify(report,null,2));
    for(const field of ['world','hero','follow']){
      assert.equal(summary[field].reverseFrames,0,`${scenario.name}: ${field} must not move backwards`);
      assert.ok(summary[field].minFrameSpeed>scenario.speed*.9,`${scenario.name}: ${field} must not periodically lose speed`);
    }
    assert.ok(summary.hero.speed>=scenario.speed*.95,`${scenario.name}: effective speed must reach design speed`);
    if(!scenario.attack)assert.ok(summary.hero.speed<=scenario.speed*1.05,`${scenario.name}: must not double-simulate movement`);
    else assert.ok(samples.frames.some(f=>f.combo===3),'held sword attack must exercise the third-strike lunge');
    assert.ok(summary.screenDrift<.001,`${scenario.name}: hero and camera must share one render pose`);
    assert.ok(summary.frameMs.p95<25,`${scenario.name}: periodic long frames must not spoil normal render cadence`);
    const last=stopped.frames.at(-1),first=stopped.frames[0];
    assert.ok(Math.abs(last.world.y-first.world.y)<.03,`${scenario.name}: releasing movement must not snap back`);
    assert.ok(Math.hypot(last.world.x-last.server.world.x,last.world.y-last.server.world.y)<1e-6,`${scenario.name}: stopped client and authority agree`);
  }
  // A new page starts a fresh input stream against the same live world.
  const beforeReload=await page.evaluate(()=>window.layersDiagnostics().world);
  await page.reload();await page.waitForFunction(()=>Boolean(window.captureMovement));await delay(900);
  const afterReload=await page.evaluate(()=>window.layersDiagnostics().world);
  assert.ok(Math.hypot(afterReload.x-beforeReload.x,afterReload.y-beforeReload.y)<.03,'refresh preserves the authoritative position');
  // 回退一段腾出北向无障碍空间，避免续走时在大厅提前顶墙
  await page.keyboard.down('KeyS');await delay(450);await page.keyboard.up('KeyS');await delay(100);
  await page.keyboard.down('KeyW');const refreshed=await page.evaluate(()=>window.captureMovement(700));await page.keyboard.up('KeyW');
  const summary=summarise(refreshed,7.5);report.cases.push({name:'after-reload',summary,...refreshed});
  assert.equal(summary.hero.reverseFrames,0);assert.ok(Math.abs(summary.hero.speed-7.5)<.375);
  if(process.env.MOVEMENT_EXTENDED==='1'){
    const point=await page.evaluate(()=>{const w=window.layersDiagnostics().world;return window.movementScreenPoint(w.x,w.y+8,w.z);});
    const workshopBtn=page.locator('#v4QuickWorkshop');
    await (await workshopBtn.isVisible()?workshopBtn:page.locator('#magicButton')).click();
    for(const [i,slot] of ['q','e','1','2','3','4'].entries())await page.locator('.magic-row').filter({has:page.getByRole('heading',{name:'压力夹具 '+i,exact:true})}).locator(`[data-slot="${slot}"]`).click();
    await page.locator('#closeWorldWorkshop').click();
    await page.mouse.move(point.x,point.y);await delay(80);
    for(const key of ['KeyQ','KeyE','Digit1','Digit2','Digit3','Digit4'])await page.keyboard.press(key);
    const pendingDense=page.evaluate(()=>window.captureMovement(6000));await delay(1200);
    await page.screenshot({path:join(evidence,label+'-dense.png')});
    const dense=await pendingDense,denseSummary=summarise(dense,0);
    assert.ok(dense.frames.some(f=>f.projectiles>=48)&&dense.frames.some(f=>f.fields>=6),'six-slot fixture actually creates at least 48 projectiles and 6 fields');
    report.cases.push({name:'dense-spells',summary:denseSummary,...dense,diagnostics:await page.evaluate(()=>window.layersDiagnostics())});
    assert.ok(denseSummary.frameMs.p95<25,'dense spell frames preserve the existing P95 limit');
    assert.ok(denseSummary.screenDrift<.001,'dense spells keep camera and hero together');
  }
  assert.deepEqual(report.errors,[]);
  report.passed=true;
  console.log('PASS: real-browser movement has no reverse frames and reaches design speed.');
}finally{
  try{
    writeFileSync(join(evidence,label+'.json'),JSON.stringify(report,null,2));
  }finally{
    try{await browser?.close();}finally{
      try{await stopTestChild(server?.child);}finally{rmSync(directory,{recursive:true,force:true});}
    }
  }
}
