import assert from 'node:assert/strict';
import { mkdtempSync,rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright-core';
import { startTestServer,stopTestChild } from '../tests/verify-process.mjs';

const directory=mkdtempSync(join(tmpdir(),'ashwood-world-management-'));
let server,browser;
try{
  process.env.TEMP=process.env.TMP=process.env.TMPDIR=directory;
  server=await startTestServer(directory,{ASHWOOD_START_TIER:'4'});
  browser=await chromium.launch({
    executablePath:process.env.CHROME_PATH||'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    args:['--use-gl=angle','--use-angle=swiftshader','--enable-webgl'],headless:true,
  });
  const page=await browser.newPage({viewport:{width:1280,height:800}});
  const errors=[];
  page.on('pageerror',e=>errors.push(e.message));
  await page.goto(server.base);
  const preset=page.locator('.world-row[data-world="A"] button');
  await preset.click();
  assert.equal(await page.locator('#worldSeedInput').inputValue(),'greywood-21847');
  await page.locator('#cancelCreate').click();
  await page.locator('#newWorldBtn').click();
  const seed=page.locator('#worldSeedInput'),first=await seed.inputValue();
  await page.locator('#rollSeedBtn').click();assert.notEqual(await seed.inputValue(),first);
  await page.locator('#worldNameInput').fill('薄雾石林');
  await seed.fill('thin-mist');
  await page.locator('[data-trait="starlit"]').click();
  await page.locator('#createSubmit').click();
  await page.locator('#createDialog').waitFor({state:'hidden'});
  const state=async()=>(await page.request.get(server.base+'/api/state')).json();
  const current=(await state()).world;
  assert.match(current.id,/^w-[0-9a-f]{8}$/);assert.equal(current.name,'薄雾石林');
  assert.deepEqual(current.worldModifiers,{traits:['starlit']});
  assert.equal(current.ruinWaypoints.filter(p=>p.wpKind==='watchtower').length,3);
  const clickCamp=async()=>{await page.locator('#worldHud').waitFor({state:'visible'});await page.locator('#v4QuickCamp:visible, #campButton:visible').first().click();};
  await clickCamp();
  const card=page.locator(`.world-row[data-world="${current.id}"]`);
  const remove=card.locator('[data-delete-world]');
  await remove.waitFor();
  assert.equal(await card.locator('button').count(),1);
  assert.match(await card.innerText(),/星辉灵脉/);
  await card.locator('button').click();
  await clickCamp();
  await remove.focus();await remove.press('Space');
  await page.locator('#deleteWorldDialog').waitFor();
  assert.equal(await page.locator('#deleteWorldName').textContent(),'薄雾石林');
  assert.equal(await page.locator('#deleteWorldSeed').textContent(),'种子 thin-mist');
  await page.locator('#cancelDeleteWorldBtn').click();
  assert.ok((await state()).worlds.some(w=>w.id===current.id));
  await remove.focus();await remove.press('Enter');
  await page.locator('#confirmDeleteWorldBtn').click();
  await card.waitFor({state:'detached'});
  assert.equal(await preset.count(),1);
  assert.ok(!(await state()).worlds.some(w=>w.id===current.id));
  assert.deepEqual(errors,[]);
  console.log('预设、新建、随机种子、风味、续玩、键盘取消和确认删除均通过');
}finally{
  try{await browser?.close();}finally{
    try{await stopTestChild(server?.child);}finally{rmSync(directory,{recursive:true,force:true});}
  }
}
