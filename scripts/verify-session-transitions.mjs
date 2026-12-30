// Regression for reopening a game, changing maps, and a restored duplicate page.
// Reads poses/effects only; all game input goes through real keyboard/mouse/UI.
import assert from 'node:assert/strict';
import { startTestServer, stopTestChild } from '../tests/verify-process.mjs';
import { mkdtempSync,mkdirSync,readFileSync,writeFileSync,rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { resolveChromePath } from './lib/chrome-path.mjs';
import { WorldStore } from '../src/store.mjs';
import { StreamingWorld } from '../src/world.mjs';
const root=fileURLToPath(new URL('..',import.meta.url)),directory=mkdtempSync(join(tmpdir(),'ashwood-transitions-'));
const evidence=join(root,'evidence','sessions');
const delay=ms=>new Promise(resolve=>setTimeout(resolve,ms));
const report={directory,cases:[],errors:[]};let server,browser;
const state=async()=>{const response=await fetch(server.base+'/api/state');return response.json();};
const instrument=`
window.transitionProbe=()=>({session:movement.session,sequence:movement.sequence,pending:movement.pending.length,connected:connection.connected,
  world:state?.world,movement:state?.movement,chunks:[...scene.chunks.keys()],renderedChunks:[...scene.chunks].filter(([,c])=>c.group.visible).map(([key])=>key),effects:state?.combat?.effects.filter(e=>e.kind==='slash'),frameP95:scene.diagnostics().frameP95});
window.transitionPoint=(x,y,z)=>{const p=scene.project(x,y,z),r=scene.canvas.getBoundingClientRect();return{x:p.x+r.left,y:p.y+r.top};};
`;
async function launch(){return chromium.launch({executablePath:resolveChromePath(),headless:true,args:['--enable-webgl']});}
async function pageFor(){
  const page=await browser.newPage({viewport:{width:1280,height:720}});
  page.on('pageerror',error=>report.errors.push(error.message));
  await page.route('**/app.mjs',route=>route.fulfill({contentType:'text/javascript',body:readFileSync(join(root,'public/app.mjs'),'utf8')+instrument}));
  await page.goto(server.base+'/?sim=server');await page.waitForFunction(()=>window.transitionProbe?.().world);return page;
}
async function exercise(page,name){
  await page.bringToFront();
  const before=await page.evaluate(()=>window.transitionProbe());
  // From spawn this crosses the south chunk boundary without hitting the hall.
  await page.keyboard.down('KeyS');await delay(1100);await page.keyboard.up('KeyS');await delay(150);
  const moved=await page.evaluate(()=>window.transitionProbe());
  const serverMoved=await state();
  const target=await page.evaluate(()=>{const p=window.transitionProbe().world;return window.transitionPoint(p.x+2,p.y,p.z);});
  await page.mouse.move(target.x,target.y);await page.mouse.down();await delay(850);
  const attacking=await page.evaluate(()=>window.transitionProbe());await page.mouse.up();await delay(100);
  const authoritative=await state();
  const result={name,before,moved,serverMoved:{world:serverMoved.world,movement:serverMoved.movement},attacking,authoritative:{world:authoritative.world,movement:authoritative.movement,stats:authoritative.stats}};
  report.cases.push(result);console.log(JSON.stringify({name,client:[moved.world.x,moved.world.y],server:[authoritative.world.x,authoritative.world.y],clientSession:moved.session,serverSession:authoritative.movement.session,pending:attacking.pending,slash:attacking.effects?.at(-1)}));
  assert.ok(Math.hypot(moved.world.x-serverMoved.world.x,moved.world.y-serverMoved.world.y)<.03,`${name}: movement must reach authority, not just the predicted display`);
  assert.equal(authoritative.world.center.cy,Math.floor(moved.world.y/32),`${name}: streamed chunks must follow the displayed hero`);
  const cx=Math.floor(attacking.world.x/32),cy=Math.floor(attacking.world.y/32);
  for(let y=cy-1;y<=cy+1;y++)for(let x=cx-1;x<=cx+1;x++)assert.ok(attacking.renderedChunks.includes(`${x},${y}`),`${name}: rendered terrain covers the current hero on every side`);
  const slash=attacking.effects?.at(-1);assert.ok(slash,`${name}: held left button produces sword effects`);
  assert.ok(Math.hypot(slash.x-attacking.world.x,slash.y-attacking.world.y)<.6,`${name}: slash originates at the current hero, not map spawn`);
  assert.ok(attacking.pending<128,`${name}: acknowledged inputs must drain`);
}
async function attackOnly(page,name,during=async()=>{}){
  await page.bringToFront();const point=await page.evaluate(()=>{const p=window.transitionProbe().world;return window.transitionPoint(p.x+2,p.y,p.z);});
  await page.mouse.move(point.x,point.y);await page.mouse.down();await during();
  const slashes=new Map();
  for(let i=0;i<18;i++){await delay(50);const sample=await page.evaluate(()=>window.transitionProbe());for(const e of sample.effects||[])slashes.set(e.id,e);}
  await page.mouse.up();await delay(620);const sample=await page.evaluate(()=>window.transitionProbe()),server=await state();
  report.cases.push({name,sample,slashes:[...slashes.values()],server:{world:server.world,movement:server.movement}});
  assert.equal(server.movement.session,sample.session,`${name}: a sword click alone acquires control`);
  assert.ok(slashes.size>=2,`${name}: held sword keeps its normal cadence`);
  assert.ok([...slashes.values()].every(e=>Math.abs(e.angle)<.1&&Math.hypot(e.x-sample.world.x,e.y-sample.world.y)<1),`${name}: slashes follow current position and aim`);
  assert.equal(sample.pending,0,`${name}: input does not grow while standing`);
}
try{
  // 独立脚本进程内重定向临时目录，启动失败时也能回收 Playwright 配置与附件。
  process.env.TEMP=process.env.TMPDIR=directory;
  mkdirSync(evidence,{recursive:true});
  const store=new WorldStore(join(directory,'worlds.sqlite'));
  try{new StreamingWorld(store,{startTier:4}).startMission('T2');}finally{store.close();}
  server=await startTestServer(directory);
  Object.assign(report,{base:server.base,health:server.health});
  browser=await launch();let page=await pageFor();await page.close({runBeforeUnload:true});await browser.close();
  const clickCamp=async()=>{await page.locator('#worldHud').waitFor({state:'visible'});await page.locator('#v4QuickCamp:visible, #campButton:visible').first().click();};
  browser=await launch();page=await pageFor();
  await clickCamp();await page.locator('#campPanel').waitFor({state:'visible'});await page.locator('[data-mission="T3"]').click();await page.waitForFunction(()=>window.transitionProbe().world?.id==='T3');
  await exercise(page,'reopen then enter T3');
  await clickCamp();await page.locator('#campPanel').waitFor({state:'visible'});await page.locator('[data-mission="T3"]').click();await page.waitForFunction(()=>window.transitionProbe().world?.id==='T3');
  const restored=await pageFor();await delay(200);await exercise(page,'restored duplicate page then input in original page');
  await attackOnly(restored,'switch control using only a sword click');
  await exercise(page,'return control to the first page');
  await attackOnly(page,'closing the observer does not pause current sword input',()=>restored.close());
  await page.reload();await page.waitForFunction(()=>window.transitionProbe?.().world);await exercise(page,'reload after control handoffs');
  // Fixed clear route for this seed, then real left movement into the west chunk.
  await page.keyboard.down('KeyW');await delay(530);await page.keyboard.up('KeyW');
  await page.keyboard.down('KeyA');await delay(4300);await page.keyboard.up('KeyA');await delay(150);
  const west=await page.evaluate(()=>window.transitionProbe()),westServer=await state();
  report.cases.push({name:'left-side terrain after handoff and reload',sample:west,server:{world:westServer.world,movement:westServer.movement}});
  assert.ok(west.world.x<0,'real left movement crosses the west chunk boundary');
  assert.ok(Math.hypot(west.world.x-westServer.world.x,west.world.y-westServer.world.y)<.03);
  assert.ok(west.renderedChunks.includes('-2,1'),'incoming west terrain is actually rendered');
  await page.screenshot({path:join(evidence,'west-terrain.png')});
  assert.deepEqual(report.errors,[]);report.passed=true;
}catch(error){report.failure=error.stack;throw error;}
finally{
  try{
    if(server)report.serverLog=readFileSync(server.log,'utf8');
    writeFileSync(join(evidence,'transitions.json'),JSON.stringify(report,null,2));
  }finally{
    try{await browser?.close();}finally{
      try{await stopTestChild(server?.child);}finally{rmSync(directory,{recursive:true,force:true});}
    }
  }
}
