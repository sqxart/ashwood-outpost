import { RELIC_CATALOG } from '../src/relics.mjs';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, openSync, closeSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { startTestServer, stopTestChild } from '../tests/verify-process.mjs';
import { chromium } from 'playwright-core';
import { resolveChromePath } from './lib/chrome-path.mjs';
import { WorldStore } from '../src/store.mjs';
import { StreamingWorld } from '../src/world.mjs';
import { structuresFor } from '../src/generator.mjs';
import { visionState, isEntityRevealed } from '../src/space.mjs';

const root=fileURLToPath(new URL('..',import.meta.url)),directory=mkdtempSync(join(tmpdir(),'ashwood-4a-browser-'));
const evidence=join(root,'evidence','phase4a');
const source="function step(v,e,m){return {ops:e.type==='cast'?[{type:'burst',x:v.target.x,y:v.target.y,radius:1,damage:2,element:'fire'},{type:'burst',x:v.target.x,y:v.target.y,radius:1,damage:2,element:'wind'}]:[],memory:m}}";
const skill={id:'browser-fusion',name:'焰岚双系试演',description:'同一槽位释放炽焰与狂岚。',tier:2,manaCost:16,cooldown:1,duration:1,spaceVersion:2,source,fusionElements:['fire','wind']};
const delay=ms=>new Promise(r=>setTimeout(r,ms));

/** 从本次独占的 Chrome 配置目录读取完整的浏览器调试端点。 */
async function devToolsEndpoint(chrome, profile, log) {
  const deadline = Date.now() + 10000;
  while (Date.now() < deadline) {
    if (chrome.exitCode !== null || chrome.signalCode !== null) throw Error('测试 Chrome 提前退出（'+(chrome.exitCode ?? chrome.signalCode)+'）\n'+readFileSync(log,'utf8'));
    try {
      const lines = readFileSync(join(profile, 'DevToolsActivePort'), 'utf8').trim().split(/\r?\n/);
      if (/^\d+$/.test(lines[0]) && /^\/devtools\/browser\/[\w-]+$/.test(lines[1])) {
        return 'ws://127.0.0.1:' + lines[0] + lines[1];
      }
    } catch (error) { if (error.code !== 'ENOENT') throw error; }
    await delay(25);
  }
  throw Error('等待测试 Chrome 写入 DevToolsActivePort 超时');
}

let server,browser,chrome;
try{
  mkdirSync(evidence,{recursive:true});
  const store=new WorldStore(join(directory,'worlds.sqlite'));
  let game;
  try{
    game=new StreamingWorld(store,{startTier:3});
    game.profile.state.upgrades.extraSlots=4;game.profile.state.trials.T4={cleared:true,clears:1};
    game.profile.change('fixture','整备圣物',p=>{
      p.relics.owned=structuredClone(RELIC_CATALOG.slice(0,23));
      p.relics.equipped=p.relics.owned.slice(0,3).map(r=>r.id);
      p.relics.pendingChoices=[{choiceId:'陈列馆',sourceNode:'遗迹核心',options:structuredClone([
        RELIC_CATALOG.find(r=>r.id==='titan-aegis-heart'),RELIC_CATALOG[23],RELIC_CATALOG[24]])}];
    });
    game.profile.setEquipped('q',skill.id);game.profile.setEquipped('e',game.library[1].id);store.saveLibrary([...game.library,skill]);
  }finally{store.close();}
  writeFileSync(join(directory,'research.json'),JSON.stringify([{id:'browser-job',status:'ready',mode:'fusion',settled:true,result:{candidate:skill}}]));
  server=await startTestServer(directory);
  const {base}=server,profile=join(directory,'chrome');
  const log=join(directory,'chrome.log'),fd=openSync(log,'w');
  try{
    chrome=spawn(resolveChromePath(),['--headless=new','--no-first-run','--no-default-browser-check','--use-gl=angle','--use-angle=swiftshader','--enable-webgl','--remote-debugging-port=0','--user-data-dir='+profile],{windowsHide:true,stdio:['ignore',fd,fd]});
  }finally{closeSync(fd);}
  await once(chrome,'spawn');
  browser=await chromium.connectOverCDP(await devToolsEndpoint(chrome, profile, log),{artifactsDir:directory});
  const page=await browser.newPage({viewport:{width:1440,height:1000}}),errors=[];
  page.on('pageerror',e=>errors.push(e.message));
  page.on('console',msg=>{if(msg.type()==='error')errors.push(msg.text());});
  await page.goto(base+'/?sim=server');await page.locator('#campPanel').waitFor({state:'visible'});
  assert.equal(await page.locator('[data-mission^="T"]').count(),5);
  await page.locator('[data-hub-tab="armory"]').click();
  await page.locator('#relicEquippedHint').filter({hasText:'再收集 1 件解锁第 4 槽'}).waitFor();
  assert.ok(await page.locator('#relicGrid .relic-card:not(.equipped) button').first().isDisabled());
  await page.locator('#openPendingRelicBtn').click();
  const choice=page.locator('#relicDialog [data-rarity="legendary"][data-school="bastion-counter"]');
  assert.match(await choice.textContent(),/绝境锁血/);
  await choice.getByRole('button').click();
  await page.locator('#relicEquippedHint').filter({hasText:'已装配 4 / 4 件 · 已收集 24 / 36 件'}).waitFor();
  await page.locator('[data-hub-tab="codex"]').click();
  assert.equal(await page.locator('#codexRelics article').count(),36);
  assert.equal(await page.locator('#codexRelics .uncollected').count(),12);
  assert.match(await page.locator('#codexRelicsProgress').textContent(),/第 4 圣物槽已解锁/);
  await page.locator('#codexRelicsFilter').selectOption('highground-knock');
  assert.equal(await page.locator('#codexRelics [data-school="highground-knock"]').count(),6);
  await page.locator('#codexRelicsFilter').selectOption('legendary');
  assert.equal(await page.locator('#codexRelics article').count(),10);
  assert.equal(await page.locator('#codexRelics .uncollected .relic-special').count(),0);
  assert.match(await page.locator('#codexRelics .equipped').textContent(),/当前已装配.*传说特效/s);
  await page.locator('#codexRelicsProgress').scrollIntoViewIfNeeded();
  await page.screenshot({path:join(evidence,'relic-gallery-1440.png')});
  await page.locator('[data-hub-tab="armory"]').click();
  for(let n=4;n>0;n--){
    await page.locator('#relicGrid .equipped button').first().click();
    await page.locator('#relicEquippedHint').filter({hasText:`已装配 ${n-1} / 4 件`}).waitFor();
  }
  await page.locator('#hubWorkshopBtn').click();await page.locator('#researchModePills [data-mode="fusion"]').click();
  await page.locator('#researchSecondary').waitFor({state:'visible'});assert.equal(await page.locator('#researchSecondary').isEnabled(),true);
  await page.locator('#workshopGuide summary').click();
  await page.locator('#workshopGuide .workshop-guide-body').waitFor({state:'visible'});
  await page.locator('#workshopGuide summary').click();
  await page.locator('#rollIdeaBtn').click();
  assert.ok((await page.locator('#researchRequest').inputValue()).trim().length>=6,'换个灵感应填入至少 6 字构思');
  await page.locator('#modelStats summary').click();
  await page.locator('#modelRoute').filter({hasText:/\S{3,}/}).waitFor();
  await page.locator('#modelStats summary').click();
  await page.locator('#researchBase').selectOption(skill.id);await page.locator('#researchSecondary').selectOption(game.library[1].id);
  await page.locator('#runeBuilderPanel summary').click();
  await page.locator('#runeBuilderPanel [data-rune-slot="element"][data-rune-id="space"]').click();
  await page.locator('#runeBuilderPanel [data-rune-slot="element"][data-rune-id="fire"]').click();
  await page.locator('#runeBuilderPanel [data-rune-slot="carrier"][data-rune-id="dash"]').click();
  await page.locator('#runeBuilderPanel [data-rune-slot="trigger"][data-rune-id="pull"]').click();
  await page.locator('#runeFillPromptBtn').click();
  assert.match(await page.locator('#researchRequest').inputValue(),/空间系闪现魔法.*聚怪拉扯/);
  assert.equal(await page.locator('.job-ready .job-ops button').count(),7);assert.equal(await page.locator('.job-ready .fusion-badge').textContent(),'✦ 融合 · 双系');
  await page.screenshot({path:join(evidence,'workshop-1440.png')});
  const jobQ = page.locator('.job-ready [data-slot="q"]');
  assert.equal(await jobQ.textContent(), '✓ Q');
  await jobQ.click();
  await page.waitForFunction(() => document.querySelector('.job-ready [data-slot="q"]')?.textContent === 'Q');
  await jobQ.click();await page.locator('.job-ready').waitFor({state:'detached'});assert.equal(await page.locator('#researchCapsule').isVisible(),false);
  await page.setViewportSize({width:960,height:900});await page.screenshot({path:join(evidence,'workshop-960.png')});
  assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth),false);
  await page.setViewportSize({width:1440,height:1000});await page.locator('[data-hub-tab="rift"]').click();
  for(const id of ['T4','T5','T1']){
    await page.locator(`[data-mission="${id}"]`).click();await page.locator('#worldHud').waitFor({state:'visible'});
    await page.waitForFunction(id=>window.layersDiagnostics()?.world?.id===id,id);
    await delay(180);assert.match(await page.locator('#combatStatusHud').textContent(),/把控 ◇◇◇/);
    if(id==='T4'){
      const canvas=await page.locator('#worldCanvas').boundingBox();await page.mouse.move(canvas.x+canvas.width/2,canvas.y+canvas.height/2);
      await page.waitForFunction(()=>Boolean(window.layersDiagnostics()?.target));
      await page.keyboard.down('KeyQ');await page.locator('#qSkill.is-charging').waitFor({timeout:1500});
      await page.locator('#qSkill.is-overcharged-ready').waitFor({timeout:1500});await page.keyboard.up('KeyQ');
      await page.waitForFunction(()=>document.getElementById('combatStatusHud').textContent.includes('剑魔附魔'));
      assert.match(await page.locator('#event').textContent(),/长按共鸣过载/);
    }
    if(id==='T1'){const rl=await page.locator('#routeLabels').textContent();const rh=await page.locator('#routeHint').textContent();assert.ok(rl.includes('地下 ↓'),'expected V4 T1 downstairs route label, got: '+rl);assert.equal(rh.includes('旧'),false);}
    await page.screenshot({path:join(evidence,id+'-1440.png')});{const btn=page.locator('#v4QuickCamp');await (await btn.isVisible()?btn:page.locator('#campButton')).click();}await page.locator('#campPanel').waitFor({state:'visible'});
  }
  // 保留前述真实业务流程；受控快照额外覆盖跨层与雾区的可复现视觉验收。
  await fetch(base+'/api/enter',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({id:'T1'})});
  let preview=await(await fetch(base+'/api/state')).json();
  preview.space={structures:structuresFor('outpost')};preview.message='跨层与迷雾验收';
  Object.assign(preview.world,{x:22,y:28.2,z:0,surfaceId:'terrain'});Object.assign(preview.combat.player,{...preview.world,enchant:null,comboStep:0});
  preview.entities=[{id:'preview-upper',kind:'ranger',name:'露台哨兵',x:22,y:25.8,z:4,hp:32,maxHp:32}];
  preview.combat.enemies=preview.entities;preview.combat.effects=[];preview.combat.projectiles=[];preview.combat.fields=[];preview.combat.mistEchoes=[];
  preview.combat.vision=preview.world.vision=visionState(preview.space,preview.world,preview.entities,'outpost',{time:preview.time});
  let mockOrder=Math.max(preview._order||0,100000);
  await page.route('**/api/**',route=>{
    const url=route.request().url();
    if(url.includes('/api/stream'))return route.fulfill({status:200,contentType:'text/event-stream',headers:{'Cache-Control':'no-cache'},body:'event: superseded\ndata: {}\n\n'});
    if(url.includes('/api/public-config'))return route.fulfill({status:200,contentType:'application/json',body:JSON.stringify({allowServerSim:true})});
    return route.fulfill({status:200,contentType:'application/json',body:JSON.stringify({...preview,_delta:false,_order:++mockOrder})});
  });
  await page.goto(base+'/?sim=server');
  await page.waitForFunction(()=>window.layersDiagnostics?.()?.world?.y===28.2);await delay(1200);
  const targetScreen=await page.evaluate(async()=>{
    const THREE=await import('/vendor/three/three.module.js'),r=document.getElementById('worldCanvas').getBoundingClientRect(),aspect=r.width/r.height,width=Math.min(58,24*aspect);
    const camera=new THREE.OrthographicCamera(-width/2,width/2,width/aspect/2,-width/aspect/2,.1,200);camera.position.set(22,29,52.2);camera.lookAt(22,0,28.2);camera.updateMatrixWorld();
    const point=new THREE.Vector3(22,4.8,25.8).project(camera);return {x:r.left+(point.x+1)*r.width/2,y:r.top+(1-point.y)*r.height/2};
  });
  await page.mouse.move(targetScreen.x,targetScreen.y);await page.waitForFunction(()=>document.getElementById('targetInfo').textContent.includes('高差 +4.0m'));
  await page.mouse.click(targetScreen.x,targetScreen.y);await page.waitForFunction(()=>document.getElementById('event').textContent.includes('普通平砍无法触及'));
  await page.screenshot({path:join(evidence,'plus-cross-floor-1440.png')});
  const geometry=await page.evaluate(async snapshot=>{
    const {LayerScene}=await import('/layer-scene.mjs'),canvas=document.createElement('canvas');canvas.style.cssText='position:fixed;width:800px;height:600px;left:-1000px';document.body.append(canvas);
    const scene=new LayerScene(canvas);scene.update(snapshot);scene.applyFloorView(1);
    const rig=scene.elevationRigs.get('preview-upper'),body=scene.dynamic.get('preview-upper').g,materials=[];body.traverse(o=>{if(o.isMesh&&o.visible&&o.name!=='actorContact')materials.push(o.material.opacity);});
    const result={rig:Boolean(rig?.elevatedPlinth&&rig?.dropColumn&&rig?.groundRing),ghost:materials.length>0&&materials.every(opacity=>opacity===.32),walls:scene.wallMeshes.filter(m=>m.userData.wall).every(m=>m.userData.wallDecor?.cap.name==='wallCap'&&m.userData.wallDecor?.plinth.name==='wallPlinth'&&m.userData.wallDecor.edges.every(e=>e.geometry.type==='EdgesGeometry'))};
    scene.renderer.dispose();canvas.remove();return result;
  },preview);assert.deepEqual(geometry,{rig:true,ghost:true,walls:true});
  Object.assign(preview.world,{x:10,y:4,z:-4,surfaceId:'outpost:basement'});Object.assign(preview.combat.player,{...preview.world,enchant:null});
  const hidden={id:'mist-hidden',kind:'rusher',x:21,y:4,z:-4,hp:32,maxHp:32};
  preview.combat.vision=preview.world.vision=visionState(preview.space,preview.world,[],'outpost',{time:preview.time});
  assert.equal(isEntityRevealed(preview.space,preview.world,hidden,preview.combat.vision),false);
  preview.entities=[];preview.combat.enemies=[];preview.combat.mistEchoes=[{id:hidden.id,x:15.5,y:5.5,z:-4,active:true}];
  await page.waitForFunction(()=>document.querySelector('.combat-badge.vision')?.textContent==='浓雾受限 · 视野 7.5m'&&window.layersDiagnostics()?.clip<0);await delay(650);
  assert.equal((await page.evaluate(()=>window.layersDiagnostics())).dynamic,0);await page.screenshot({path:join(evidence,'plus-mist-1440.png')});
  preview.world.mistCorrosion=75;preview.combat.player.mistCorrosion=75;
  await page.waitForFunction(()=>document.querySelector('.vital-row.corrosion')?.textContent.includes('75%'));
  await page.screenshot({path:join(evidence,'plus-corrosion-1440.png')});
  preview.world.mistCorrosion=0;preview.combat.player.mistCorrosion=0;
  preview.combat.player.enchant={element:'fire',until:preview.time+4,remaining:4};preview.world.enchant=preview.combat.player.enchant;
  preview.combat.vision=preview.world.vision=visionState(preview.space,preview.world,[],'outpost',{time:preview.time});
  await page.waitForFunction(()=>document.querySelector('.combat-badge.vision')?.textContent==='附魔破雾 · 视野 10.5m');await delay(650);
  await page.screenshot({path:join(evidence,'plus-enchanted-mist-1440.png')});
  Object.assign(preview.world,{x:20,y:17,z:-4,enchant:null});Object.assign(preview.combat.player,{...preview.world,enchant:null});preview.combat.vision=preview.world.vision=visionState(preview.space,preview.world,[],'outpost',{time:preview.time});
  await page.waitForFunction(()=>document.querySelector('.combat-badge.vision')?.textContent==='地底微光 · 视野 11.0m');await delay(650);
  await page.screenshot({path:join(evidence,'plus-underground-1440.png')});
  preview.research={jobs:[{id:'focus-case',status:'running',stage:'进度一',request:'固定进度刷新',reserved:10}],runningCount:1,readyCount:0,maxSlots:3};
  {const btn=page.locator('#v4QuickWorkshop');await (await btn.isVisible()?btn:page.locator('#magicButton')).click();}await page.locator('.job-running button').waitFor();
  await page.locator('.job-running button').focus();await page.evaluate(()=>window.acceptanceFocusedButton=document.activeElement);
  preview.research.jobs[0].stage='进度二';
  await page.waitForFunction(()=>document.querySelector('.job-stage')?.textContent==='进度二');
  assert.equal(await page.evaluate(()=>document.activeElement===window.acceptanceFocusedButton),true,'progress refresh preserves focus and pointer target');
  preview.research={jobs:[],runningCount:0,readyCount:0,maxSlots:3};await page.locator('#closeWorldWorkshop').click();
  assert.deepEqual(errors,[]);writeFileSync(join(evidence,'browser-results.json'),JSON.stringify({passed:true,viewports:[[1440,1000],[960,900]],scenes:['T4','T5','T1'],checks:['圣物领取与解锁','陈列馆剪影与筛选','传说特效卡','构思范本','模型路由','卸下与重装','罗盘组合','双系选择','融合铭牌','装配移出','两段蓄力','附魔HUD','真实路线','跨层高差与平砍提示','托盘投影与敌人虚化','三段墙体','浓雾暗角与回响','附魔破雾','地下视野','侵蚀HUD','进度刷新保留焦点'],geometry,errors},null,2));
  console.log('PASS: phase4A browser workshop, charge, HUD, T4/T5 themes and T1 routes.');
}finally{
  try{
    if(browser){
      try{
        const session=await browser.newBrowserCDPSession();
        await session.send('Browser.close').catch(error=>{if(browser.isConnected())throw error;});
      }finally{await browser.close();}
    }
  }finally{
    try{await stopTestChild(chrome);}finally{
      try{await stopTestChild(server?.child);}finally{rmSync(directory,{recursive:true,force:true,maxRetries:5});}
    }
  }
}
