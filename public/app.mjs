import { signalTimeout } from './signal-compat.mjs';
import { checkToyInputSafety } from './toy-bridge.mjs';
import { detectTouchCapability, findSmartTarget } from './mobile-controls.mjs';
import { capTargetIntelChips, collapseTrialGuideIfOpen, computePortraitTargetInfoTop, isAnyModalVisible, resolveRestRefactorPill, buildDefeatSummary } from './hud-layout.mjs';
import { AFFIX_CATALOG, ARCHETYPES, MONSTER_CATALOG } from './monster-catalog.mjs';
import { createAudioSystem } from './audio.mjs';
import { drawAmbushDecoyPulse } from './hud-minimap.mjs';
import { syncLabels } from './hud-labels.mjs';
import { mergeSnapshot } from './snapshot.mjs';
import { createInput } from './input.mjs';
import { createConnection, post } from './connection.mjs';
import { ALL_SLOTS, WEAPONS, swordStrikeShape, unlockedSlots, canResearch, ECONOMY } from '/shared/economy.mjs';
import { createWorkshopUI, showWorkshopToast, latestBadge, createSpellCompass, getByokHeaders } from './workshop-ui.mjs';
import { LayerScene as WorldScene, FLOORS, floorOf, floorMeta, floorInfo } from './layer-scene.mjs';
import { CHUNK_SIZE, terrainAt, seedNumber, WORLD_TRAITS } from '/shared/generator.mjs';
import { chestLootText, siteDescription } from '/shared/field-sites.mjs';
import { MovementPrediction } from '/shared/movement.mjs';
const $=id=>document.getElementById(id),scene=new WorldScene($('worldCanvas'));
const toyMode = globalThis.window?.__ASHWOOD_TOY_MODE__ === true || globalThis.document?.documentElement?.dataset?.toyMode === '1';
const staticPagesMode = !toyMode && (globalThis.window?.__ASHWOOD_STATIC_PAGES__ === true || globalThis.document?.documentElement?.dataset?.staticPages === '1');
if (staticPagesMode && $('reviewLink')) $('reviewLink').hidden = true;
let workshopQuota = null, quotaHint = '';
const movement=new MovementPrediction(crypto.randomUUID());
const chargeKeys=new Map();
let localMeleeReadyAt=0, lastPerfectDodgeUntil=0;
let state=null,chunks=[],cardSignature='',selectedTags=new Set(),currentCreate='A',lastMessage='',messageAt=0,lastFrame=performance.now(),routeLabelSignature='',floorLabelSignature='',lastTargetText='';
let inspectEnabled=true, enemyBadgeSignature='';
try{inspectEnabled=localStorage.getItem('ashwood.inspectEnabled')!=='false';}catch{}
let worldWorkshopOpen = false;
let retrySceneModels;
const dialogs=[$('helpDialog'),$('createDialog'),$('deleteWorldDialog')];
const modal=()=>dialogs.some(d=>d.open)||(state?.location==='world'&&worldWorkshopOpen);
/** 同步宽幅工坊中的灵感、费用、魔法库与研究任务。 */
function syncWorkshopView(){if(typeof renderCompass==='function')renderCompass();renderInspirationTags();updateCostHint();renderMagicList();updateResearch();}
/** 据点分页和世界覆盖层共用同一套工坊 DOM。 */
function switchHubTab(tabKey){
  for(const b of document.querySelectorAll('[data-hub-tab]'))b.classList.toggle('active',b.dataset.hubTab===tabKey);
  for(const [key,id] of [['rift','hubRift'],['workshop','hubWorkshop'],['armory','hubArmory'],['codex','hubCodex']])$(id).hidden=key!==tabKey;
  if(tabKey==='workshop'&&state)syncWorkshopView();
}
function isWorkshopVisible(){return state?.location==='world'?worldWorkshopOpen:!($('hubWorkshop')?.hidden??true);}
function updateCampPanelVisibility(){
  const inWorld=state?.location==='world',overlay=inWorld&&worldWorkshopOpen;
  $('campPanel').hidden=inWorld&&!overlay;
  $('campPanel').classList.toggle('world-workshop-mode',overlay);
  const closeBtn=$('closeWorldWorkshop');
  closeBtn.hidden=!overlay;
  if(overlay)closeBtn.textContent=globalThis.document?.documentElement?.dataset?.touchMode==='1'?'返回探索':'返回探索 (Esc / R)';
}
function closeWorldWorkshop(){
  if(!worldWorkshopOpen)return;
  worldWorkshopOpen=false;
  const shouldResume=Boolean(globalThis.__ashwoodPausedByWorkshop)&&state?.location==='world'&&!state?.combat?.defeated&&Boolean(state?.world?.tacticalPaused||state?.world?.paused||state?.combat?.tacticalPaused);
  globalThis.__ashwoodPausedByWorkshop=false;
  updateCampPanelVisibility();
  if(typeof renderRetryAfterRefactorBanner==='function')renderRetryAfterRefactorBanner();
  if(typeof renderRestRefactorPill==='function')renderRestRefactorPill();
  if(typeof renderDefeatSettlementCard==='function')renderDefeatSettlementCard();
  if(shouldResume&&typeof run==='function'&&typeof post==='function')void run(()=>post('pause',{paused:false}));
  $('worldCanvas')?.focus?.({preventScroll:true});
}

function formatTouchEvent(text){
  if(!text||!isTouchMode())return text;
  return String(text)
    .replace(/按 Q 或点击 Q 槽/g,'点击右下技能键')
    .replace(/先用鼠标瞄准可见的地面或目标。/g,'拖动右下技能键瞄准目标。')
    .replace(/靠近核心按 F /g,'靠近核心点击「交互」')
    .replace(/后按 F /g,'后点击「交互」')
    .replace(/靠近按 F，/g,'靠近点击「交互」，')
    .replace(/靠近按 F /g,'靠近点击「交互」')
    .replace(/靠近按 F$/g,'靠近点击「交互」')
    .replace(/按 F /g,'点击「交互」')
    .replace(/按 F。/g,'点击「交互」。')
    .replace(/按 V /g,'点击「秘典」')
    .replace(/点击退出或按 M 返回据点/g,'点击上方「退出靶场」返回据点')
    .replace(/按 M 键/g,'点击「返营」')
    .replace(/按 M /g,'点击「返营」')
    .replace(/按 T 继续战斗/g,'点击继续战斗')
    .replace(/按 T 继续/g,'点击继续');
}
function event(text){$('event').textContent=formatTouchEvent(text);messageAt=performance.now();}
/** 执行业务请求并刷新快照，工坊内的错误也使用可见的面板提示。 */
async function run(fn){try{const out=await fn();await poll();return out;}catch(e){event(e.message);if(isWorkshopVisible())showWorkshopToast(e.message);}}
/** 成功装配后立即在面板显示反馈，轮询快照同步所有按钮和槽位栏。 */
function equipInWorkshop(action,skill,slot,jobId){
  return run(async()=>{await post(action,action==='equip'?{id:skill.id,slot}:{jobId,slot});showWorkshopToast(`✓ 已将「${skill.name}」装配至 ${slot.toUpperCase()} 槽`);});
}
function unequipSlot(slot) {
  return run(async () => {
    await post('unequip', { slot });
    if (isWorkshopVisible()) showWorkshopToast(`已从 ${slot.toUpperCase()} 槽卸下魔法。`);
  });
}
const workshop=createWorkshopUI({
  probeGateway:data=>post('byok-probe',data),
  onByokChange:()=>renderWorkshopQuota(),
  onUnequip:(_skill,slot)=>unequipSlot(slot),
  onEquip:(skill,slot)=>equipInWorkshop('equip',skill,slot),
  onEquipChip:(skill,slot)=>run(async()=>{
    const active=state?.profile?.chips?.[slot]===skill.id;
    await post('equip-chip',{slot,id:active?null:skill.id});
    showWorkshopToast(active?`已卸下${slot==='companion'?'巡修员':'哨戒锚点'}芯片`:`✓ 已为${slot==='companion'?'巡修员':'哨戒锚点'}灌注「${skill.name}」`);
  }),
  onDelete:skill=>run(async()=>{await post('delete-skill',{id:skill.id});showWorkshopToast('已删除「'+skill.name+'」');}),
  onRefactor:(baseId,operatorId,equipSlot)=>run(async()=>{
    const res=await post('spell-refactor',{baseId,operatorId,equipSlot});
    if(res?.entry?.id){
      if(state){
        const lib=Array.isArray(state.library)?state.library:[];
        if(!lib.some(s=>s?.id===res.entry.id))state.library=[...lib,res.entry];
        if(state.profile?.equipped&&Array.isArray(res.replacedSlots)){
          for(const slot of res.replacedSlots)state.profile.equipped[slot]=res.entry.id;
        }
      }
      showWorkshopToast(`✓ 已完成重构《${res.entry.name}》`);
      const sel=$('researchBase');
      if(sel){
        if(![...(sel.options||[])].some(o=>o.value===res.entry.id)&&typeof Option==='function'){
          const lbl=String(res.entry.name||'').replace(new RegExp('\\s+v'+(res.entry.version||1)+'$','i'),'');
          sel.add(new Option(`${lbl} (v${res.entry.version||1})`,res.entry.id));
        }
        sel.value=res.entry.id;
      }
      renderMagicList();
      if(!worldWorkshopOpen&&state?.location==='world')announceReadyForge(res.entry,{baseId});
      void connection.poll({force:true});
    }
    return res;
  }),
  onPruneLineage:rootId=>run(async()=>{
    const res=await post('prune-lineage',{rootId});
    if(state&&Array.isArray(res?.removedIds)&&res.removedIds.length){
      const removed=new Set(res.removedIds);
      state.library=(state.library||[]).filter(s=>!removed.has(s?.id));
      renderMagicList();
    }
    showWorkshopToast(res?.count?`已清理 ${res.count} 个未装备旧代法术`:'没有可清理的未装备旧代法术');
    void connection.poll({force:true});
    return res;
  }),
  onJumpToRefactor:(spellId,opts)=>jumpToRefactor(spellId,opts),
  onJob:(action,job,slot)=>action==='trial-spell'?post('trial-spell',job):action==='research-adopt'?equipInWorkshop(action,job.candidate,slot,job.id):run(()=>postWorkshopJob(action,{jobId:job.id,feedback:$('researchRequest').value})),
});
const isTouchMode=()=>document.documentElement?.dataset?.touchMode==='1';
const bootParams = new URLSearchParams(window.location.search);
let bootAudioReady = false;
const input=createInput({canvas:$('worldCanvas'),view:()=>({paused:modal()||document.hidden||(!isTouchMode()&&!document.hasFocus()),tacticalPaused:Boolean(state?.world?.tacticalPaused),inWorld:Boolean(state?.world),workshop:worldWorkshopOpen}),action:handleInputAction,changed:sendInput,intent:()=>movement.beginInput()});
const connection=createConnection({onPublicConfig:renderPublicConfig,getInput:()=>input.packet(state?.world,scene,movement),inWorld:()=>state?.location==='world'&&movement.canSendInput,inputResult:handleInputResult,receive:update,status:online=>{
  $('connectionBanner').hidden=online;
  if(!online){clearInput();$('saveStatus').textContent='等待重连';}
}});
const axes=()=>input.axes();
function sendInput(){connection.sendInput();}
function handleInputResult(result,packet){if(movement.receipt(result,packet)){clearInput();event('操控已转到另一个页面；在此页面移动或点击即可继续。');}}
async function postControlled(action,data){movement.beginInput();const packet=movement.packet();const result=await post(action,{...data,movement:packet});handleInputResult(result,packet);return result;}
function poll(){return connection.poll();}
/** 清除移动、攻击和未释放的法术充能，防止失焦后残留输入。 */
function clearInput(){for(const key of [...chargeKeys.keys()])cancelCharge(key);input.clear();}
function openHelp(){clearInput();$('helpDialog').showModal();}
const SEED_DEFAULTS={A:'greywood-21847',B:'miststone-90731',C:'ashhollow-54019'};
const randomSeed=()=>'greywood-'+crypto.randomUUID().slice(0,8);
function openCreate(id=''){
  currentCreate=id;
  const seed=SEED_DEFAULTS[id]||randomSeed();
  $('createTitle').textContent=id?'创建世界 '+id:'新建世界';
  $('worldNameInput').value=id?'灰林前哨 '+id:'灰林 '+seed.slice(-4);
  $('worldSeedInput').value=seed;
  if ($('worldBlueprintPrompt')) $('worldBlueprintPrompt').value='';
  $('worldTraitsBox').replaceChildren(...WORLD_TRAITS.map(trait=>{
    const button=document.createElement('button');
    button.type='button';button.dataset.trait=trait.id;button.setAttribute('aria-pressed','false');
    const description=document.createElement('small');description.textContent=trait.desc;
    button.append(trait.label,description);
    button.onclick=()=>button.setAttribute('aria-pressed',String(button.getAttribute('aria-pressed')!=='true'));
    return button;
  }));
  $('createDialog').showModal();$('worldNameInput').focus();
}
function openDelete(world){
  $('deleteWorldDialog').dataset.worldId=world.id;
  $('deleteWorldName').textContent=world.name;
  $('deleteWorldSeed').textContent='种子 '+world.seed;
  $('deleteWorldDialog').showModal();
}
/** 渲染据点长期档案、五阶试炼、区域行动、持久世界 A/B/C 及蓝图图鉴。 */
/** 仅用行内节点构建血蓝条，保留读屏与自动化使用的完整数值文本。 */
function renderVitals(w){
  const root=$('health'),corrosion=Math.max(0,Math.min(100,Math.round(w.mistCorrosion||0)));
  // 侵蚀归零时恢复原有两行；仅在结构变化或节点缺失时重建行内节点。
  const required=['.hp .vital-head','.hp .vital-track','.mana .vital-head','.mana .vital-track','.vital-row.hp .vital-value','.vital-fill.hp','.vital-fill.shield','.vital-shield','.vital-row.mana .vital-value','.vital-fill.mana','.hp .vital-label','.mana .vital-label'];
  if(corrosion>0)required.push('.corrosion .vital-label','.corrosion .vital-value','.corrosion .vital-track','.vital-fill.corrosion');
  if(Boolean(root.querySelector('.vital-row.corrosion'))!==(corrosion>0)||!required.every(s=>root.querySelector(s))){
    root.innerHTML='<span class="vital-row hp"><span class="vital-head"><span class="vital-label"></span><span class="vital-value"></span><span class="vital-shield"></span></span><span class="vital-track"><span class="vital-fill hp"></span><span class="vital-fill shield"></span></span></span><span class="vital-row mana"><span class="vital-head"><span class="vital-label"></span><span class="vital-value"></span></span><span class="vital-track"><span class="vital-fill mana"></span></span></span>'+(corrosion>0?'<span class="vital-row corrosion"><span class="vital-head"><span class="vital-label"></span><span class="vital-value"></span></span><span class="vital-track"><span class="vital-fill corrosion"></span></span></span>':'');
  }
  const hp=Math.max(0,Math.ceil(w.hp||0)),maxHp=Math.max(1,Math.round(w.maxHp||120)),shield=Math.max(0,Math.ceil(w.shield||0));
  const mana=Math.max(0,Math.floor(w.mana||0)),maxMana=Math.max(1,Math.round(w.maxMana||120));
  for(const [kind,label,value,max] of [['hp','生命 ',hp,maxHp],['mana','魔力 ',mana,maxMana]]){
    root.querySelector(`.${kind} .vital-label`).textContent=label;
    root.querySelector(`.${kind} .vital-value`).textContent=`${value} / ${max}`;
    root.querySelector(`.vital-fill.${kind}`).style.width=`${Math.min(100,value/max*100)}%`;
  }
  root.querySelector('.vital-fill.hp').classList.toggle('is-low',hp/maxHp<.35);
  const shieldText=root.querySelector('.vital-shield');shieldText.textContent=shield>0?` +${shield} 盾`:'';shieldText.hidden=shield===0;
  root.querySelector('.vital-fill.shield').style.width=`${Math.min(100,shield/maxHp*100)}%`;
  if(corrosion>0){root.querySelector('.corrosion .vital-label').textContent='侵蚀 ';root.querySelector('.corrosion .vital-value').textContent=`${corrosion}%`;root.querySelector('.vital-fill.corrosion').style.width=`${corrosion}%`;}
}
function updateBlueprintForgeStatus(){
  if(typeof toyMode !== 'undefined' && toyMode)return;
  const bf=state?.blueprintForge,statusEl=$('raidBlueprintStatus'),btn=$('forgeBlueprintBtn');
  if(!statusEl||!btn)return;
  if(!bf){statusEl.textContent='随机立体地牢已就绪（每次随机组合 24 种立体房间）。';btn.disabled=true;return;}
  if(bf.status==='forging'){
    statusEl.textContent=`AI 建筑师正在构思下局立体遗迹「${bf.prompt||'随机主题'}」…（期间可随时直接开局）`;
    btn.disabled=false;
  }else if(bf.nextBlueprint){
    statusEl.textContent=`AI 预制池 ${bf.readyCount}/${bf.maxPool} 就绪 · 下局《${bf.nextBlueprint.title}》：${bf.nextBlueprint.summary}`;
    btn.disabled=false;
  }else if(bf.lastError){
    statusEl.textContent=`随机立体地牢已就绪（上次 AI 锻造提示：${bf.lastError}）`;
    btn.disabled=false;
  }else{
    statusEl.textContent=`随机立体地牢已就绪 · 预制池 0/${bf.maxPool}（可填入词条让 AI 后台预锻造）`;
    btn.disabled=false;
  }
}
function renderHub(){
  const p=state.profile,hub=state.hub;if(!p||!hub)return;
  $('tierBadge').textContent=`Tier ${p.tier}`;$('tierTitle').textContent=p.title;$('tierBrief').textContent=p.tierBrief;
  $('researchPointsCount').textContent=p.researchFree?'∞ (免耗)':p.researchPoints;
  $('salvageCount').textContent=p.salvage;$('beaconCount').textContent=p.restoredBeacons??p.restored??0;
  updateBlueprintForgeStatus();
  const signature=JSON.stringify([state.worlds,p,hub,state.library]);
  if(signature===cardSignature)return;cardSignature=signature;

  const difficulties=p.difficulties??{};
  $('difficultySelector').replaceChildren(...Object.values(difficulties).map(d=>{
    const button=document.createElement('button'),mult=document.createElement('small');
    button.type='button';button.textContent=d.label;button.title=d.desc;
    button.setAttribute('aria-pressed',String(d.id===p.difficulty));
    mult.textContent='战利品 ×'+d.rewardMult;button.append(mult);
    button.onclick=()=>run(()=>post('difficulty',{key:d.id}));
    return button;
  }));
  $('difficultyDescription').textContent=difficulties[p.difficulty]?.desc??'';

  // 1. 五阶渐进试炼层
  renderCampExtras(p);
  const skipBtn=$('skipTrialsBtn');
  if(skipBtn){
    const needsUnlock=hub.trials.some(t=>!t.cleared)||!p.sparkAwakened||!p.windAwakened||(p.tier??0)<3;
    skipBtn.hidden=!needsUnlock;
    skipBtn.onclick=()=>{
      clearInput();
      run(async()=>{
        await post('skip-trials',{returnCamp:true});
        try{
          const raw=localStorage.getItem('ashwood.onboarding.v1');
          const rec=raw?JSON.parse(raw):{};
          localStorage.setItem('ashwood.onboarding.v1',JSON.stringify({...rec,step:'skipped'}));
        }catch{}
        event('已跳过教学试炼，开放全部玩法与魔法槽位。');
      });
    };
  }
  $('trialCards').replaceChildren(...hub.trials.map(t=>{
    const card=document.createElement('article');card.className='trial-card'+(t.locked?' is-locked':t.cleared?' is-cleared':'');
    const head=document.createElement('div');head.className='card-head';
    const tag=document.createElement('span');tag.className='card-code';tag.textContent=t.id;
    const status=document.createElement('span');status.className='card-status';
    status.textContent=t.locked?'未解锁':t.clears>0?`已通关 ×${t.clears}`:t.skipped?'已跳过':t.legacy?'旧档继承':'可挑战';
    head.append(tag,status);
    const title=document.createElement('h3');title.textContent=t.short;
    const teaches=document.createElement('p');teaches.className='card-teaches';teaches.textContent=t.teaches;
    const goal=document.createElement('p');goal.className='card-goal';goal.textContent=t.goal;
    const btn=document.createElement('button');btn.className='primary';btn.dataset.mission=t.id;btn.disabled=Boolean(t.locked);
    btn.textContent=t.locked||(!t.cleared||t.legacy?'开始试炼':'重玩练习');
    btn.onclick=()=>{clearInput();run(()=>post('enter',{id:t.id}));};
    card.append(head,title,teaches,goal,btn);return card;
  }));

  // 2. 随机区域行动
  const r=hub.raid,raidMeta=document.createElement('div'),raidStats=document.createElement('p'),raidBtn=document.createElement('button');
  raidMeta.innerHTML=`<h3>${r.name}</h3><p class="card-goal">穿过七层石庭，击败圣殿首领，点亮终极核心。</p>`;
  raidStats.className='row-stats';raidStats.textContent=`出击 ${r.runs} 次　/　完成 ${r.successes} 次　/　三节点全恢复 ${r.fullRestores} 次　/　最佳 ${r.bestNodes} 节点`;
  raidBtn.className='primary';raidBtn.dataset.mission='R';raidBtn.disabled=Boolean(r.locked);
  raidBtn.textContent=r.locked||'进入七层行动';
  raidBtn.onclick=()=>{clearInput();run(()=>post('enter',{id:'R'}));};
  $('raidCard').replaceChildren(raidMeta,raidStats,raidBtn);
  const legacy=$('enterRuinRaid');
  legacy.disabled=Boolean(r.locked);legacy.onclick=()=>{clearInput();run(()=>post('enter',{id:'R',gauntlet:false}));};

  // 3. 持久世界与快捷预设
  $('newWorldBtn').disabled=!hub.canCreatePersistent;
  $('worldCards').replaceChildren(...hub.persistent.map(slot=>{
    const id=slot.id,w=slot.world,row=document.createElement('article');row.className='world-row';row.dataset.world=id;
    const header=document.createElement('header'),badge=document.createElement('span');badge.className='world-letter';badge.textContent=slot.preset?id:'◇';header.append(badge);
    const info=document.createElement('div'),title=document.createElement('h3'),meta=document.createElement('p');
    title.textContent=w?.name??`灰林前哨 ${id}`;meta.textContent=w?`种子 ${w.seed}`:(slot.locked||'尚未踏足的世界');
    info.append(title,meta);header.append(info);row.append(header);
    if(w){
      const details=document.createElement('p');details.textContent=[w.version,w.created_at?.slice(0,10)].filter(Boolean).join(' · ');
      const tags=document.createElement('div');tags.className='world-tags';
      for(const trait of WORLD_TRAITS.filter(t=>w.worldModifiers?.traits.includes(t.id))){
        const tag=document.createElement('span');tag.textContent=trait.label;tags.append(tag);
      }
      const stats=document.createElement('div');stats.className='row-stats';stats.textContent=`已到访 ${w.visited} 区块　/　破坏 ${w.destroyed} 木箱　/　点亮 ${w.beacons} 信标`;
      row.append(details,tags,stats);
    }
    const button=document.createElement('button');button.className='primary';button.disabled=!w&&Boolean(slot.locked);
    button.textContent=w?'继续探索':(slot.locked?'需通过第五试炼层':`创建世界 ${id}`);
    button.onclick=()=>{
      clearInput();if(w)run(()=>post('enter',{id}));
      else openCreate(id);
    };
    row.append(button);
    if(w){
      const remove=document.createElement('span');remove.className='world-delete';remove.tabIndex=0;remove.setAttribute('role','button');
      remove.setAttribute('aria-label','删除世界「'+w.name+'」');remove.dataset.deleteWorld=id;remove.textContent='删除';
      remove.onclick=()=>openDelete(w);
      remove.onkeydown=e=>{if(e.key==='Enter'||e.key===' '){e.preventDefault();openDelete(w);}};
      row.append(remove);
    }
    return row;
  }));

  // 4. 共鸣网络图鉴与档案流水
  $('codexSpells').replaceChildren(...[...(state.library||[])].reverse().map((s,index)=>{
    const card=document.createElement('article');card.className='codex-card';
    const h=document.createElement('h3');h.textContent=s.name;if(index===0)h.append(' ',latestBadge());
    const meta=document.createElement('p');meta.className='codex-meta';meta.textContent=`Tier ${s.tier??1} · 魔力 ${s.manaCost} · 冷却 ${s.cooldown}s · 持续 ${s.duration}s`;
    const desc=document.createElement('p');desc.textContent=s.description;
    card.append(h,meta,desc);
    if(s.runtimeNote){const note=document.createElement('p');note.className='runtime-note';note.textContent=s.runtimeNote;card.append(note);}
    return card;
  }));
  if(state.library?.length===0){const empty=document.createElement('p');empty.className='library-empty';empty.textContent='魔法图鉴尚为空。通关 T1「断墙哨卡」取得火种，在工坊创造第一道专属魔法。';$('codexSpells').append(empty);}
  $('ledgerList').replaceChildren(...(p.ledger||[]).map(item=>{
    const li=document.createElement('li');
    const time=item.at?item.at.slice(11,19):'';
    const delta=[item.rp?`研究点 ${item.rp>0?'+':''}${item.rp}`:'',item.salvage?`残骸 ${item.salvage>0?'+':''}${item.salvage}`:''].filter(Boolean).join(' · ');
    li.innerHTML=`<span class="ledger-time">${time}</span><span class="ledger-note"></span><span class="ledger-delta">${delta||'—'}</span>`;
    li.querySelector('.ledger-note').textContent=item.note||item.kind;
    return li;
  }));

  // 5. 前哨整备处
  const b=p.bonuses||{maxHpBonus:0,maxManaBonus:0,shieldCapBonus:0,cooldownScale:1,areaScale:1};
  const statPairs=[
    ['当前生命上限',120+b.maxHpBonus],['当前魔力上限',120+b.maxManaBonus],['护盾上限',40+b.shieldCapBonus],
    ['槽位冷却倍率',`${Math.round(b.cooldownScale*100)}%`],['槽位范围倍率',`${Math.round(b.areaScale*100)}%`],
  ];
  $('armoryStats').replaceChildren(...statPairs.map(([k,v])=>{const d=document.createElement('div'),s=document.createElement('span'),st=document.createElement('strong');s.textContent=k;st.textContent=v;d.append(s,st);return d;}));
  $('weaponCards').replaceChildren(...Object.entries(WEAPONS).map(([weapon,cfg])=>{
    const card=document.createElement('button');card.type='button';card.className='weapon-card';card.classList.toggle('is-equipped',p.weapon===weapon);
    const styles={balanced:'均衡＋闪避顺劈 / 满月回旋斩',greatsword:'霸体每刀打断（无冲刺斩） / 裂地破盾重砸',rapier:'高频叠把控＋闪避穿刺 / 三连星芒刺'};
    card.setAttribute('aria-pressed',String(p.weapon===weapon));
    const title=document.createElement('strong'),stats=document.createElement('span');
    title.textContent=`${cfg.label} · ${styles[weapon]}`;
    stats.textContent=`扇面 ${cfg.arcDeg}° / 距离 ${cfg.range}m / 伤害 ${cfg.damage}`;
    card.append(title,stats);
    card.onclick=()=>run(()=>post('weapon',{weapon}));return card;
  }));
  $('armoryList').replaceChildren(...(p.upgradeList||[]).map(u=>{
    const item=document.createElement('article');item.className='armory-item';
    const info=document.createElement('div'),title=document.createElement('strong'),desc=document.createElement('p');
    title.textContent=`${u.label}（Lv.${u.level} / ${u.maxLevel}）`;
    const effectText=u.key==='swordFinisher'?'解锁三剑专属第三段奥义（长剑满月回旋斩 / 重剑裂地破盾重砸 / 细剑三连星芒刺）':u.key==='swordWave'?ECONOMY.upgrades.swordWave.description:u.key==='extraSlots'?'依次解锁 1 / 2 / 3 / 4 法术槽':u.key==='slotCooldown'?'使所有法术槽冷却缩减 10%':u.key==='slotArea'?'使标记/爆发/领域半径 +15%':`每次永久提升 +${u.step}`;
    desc.textContent=u.nextCost===null?`${effectText} · 已达最高等级`:`${effectText} · 消耗 ${u.nextCost} 残骸材料`;
    info.append(title,desc);
    const btn=document.createElement('button');btn.className='primary';btn.dataset.upgrade=u.key;
    btn.disabled=u.nextCost===null||p.salvage<u.nextCost;
    btn.textContent=u.nextCost===null?'已满级':`强化（${u.nextCost} 残骸）`;
    btn.onclick=()=>run(()=>post('upgrade',{key:u.key}));
    item.append(info,btn);return item;
  }));
}
function update(next){
  next=mergeSnapshot(state,next);
  if(next.movement?.epoch!==movement.epoch){localMeleeReadyAt=0;lastPerfectDodgeUntil=0;}
  const perfectUntil=next.world?.perfectDodgeUntil||0;
  const perfectDodge=perfectUntil>next.time&&perfectUntil>lastPerfectDodgeUntil;
  lastPerfectDodgeUntil=perfectUntil;
  const previousEpoch=movement.epoch,lostControl=movement.reconcile(next);
  if(lostControl||previousEpoch&&previousEpoch!==movement.epoch)clearInput();
  if(lostControl)event('操控已转到另一个页面；在此页面移动或点击即可继续。');
  const nextWorldKey=next.location==='world'?`${next.world?.id||''}:${next.mission?.runId||next.movement?.epoch||''}`:null;
  if(next.location!=='world'){worldWorkshopOpen=false;globalThis.__ashwoodPausedByWorkshop=false;clearReadyForgeOffer();pendingRetryPayload=null;}
  else if(lastWorldInstanceKey&&nextWorldKey!==lastWorldInstanceKey){globalThis.__ashwoodPausedByWorkshop=false;clearReadyForgeOffer();if(!next.combat?.defeated)pendingRetryPayload=null;}
  else if(next.location==='world'&&!next.combat?.defeated&&pendingRetryPayload)pendingRetryPayload=null;
  lastWorldInstanceKey=nextWorldKey;
  state=next;if(state.chunks)chunks=state.chunks;
  scene.update(state);const inWorld=state.location==='world';document.body.classList.toggle('in-world',inWorld);
  retrySceneModels?.();
  updateCampPanelVisibility();$('worldHud').hidden=!inWorld;$('campButton').disabled=!inWorld;
  const p=state.profile;$('headerTier').textContent=`Tier ${p.tier} · ${p.title}`;
  $('location').textContent=inWorld?(state.mission?`${state.mission.id==='R'?'区域行动':'试炼'} / 探索中`:`世界 ${state.world.id} / 探索中`):'前哨据点';
  $('saveStatus').textContent='自动保存';$('salvageCount').textContent=p.salvage;$('beaconCount').textContent=p.restoredBeacons??p.restored??0;
  if(inWorld){
    const paused=Boolean(state.world.tacticalPaused);
    $('pauseBanner').hidden=!paused;
    $('pauseButton').textContent=document.documentElement.dataset.touchMode==='1'?(paused?'▶ 继续':'⏸ 暂停'):(paused?'▶ 继续 [T]':'⏸ 暂停 [T]');
    $('pauseButton').disabled=Boolean(state.combat?.defeated);
    $('pauseButton').setAttribute('aria-pressed',String(paused));
    renderInspectToggle();
    const difficulty=state.profile?.difficulty??'standard',badge=$('difficultyBadge');
    badge.textContent=state.profile?.difficulties?.[difficulty]?.label??'标准探索';
    badge.classList.toggle('high',difficulty!=='standard');
    const w=state.world;$('worldId').textContent=w.id;$('worldName').textContent=w.name;$('position').textContent=`高度 ${w.z.toFixed(1)} m · ${w.x.toFixed(1)} / ${w.y.toFixed(1)}`;
    $('floorBadge').textContent=floorBadgeText(w);{const meta=floorMeta(floorOf(w.z));$('floorBadge').style.background=meta.css;$('floorBadge').style.color='#161616';}
    updateCombatStatus();updateFloorStack();$('placeName').textContent=w.place;renderVitals(w);
    renderDashHud();
    for(const slot of ALL_SLOTS){
      const locked=!unlockedSlots(p).includes(slot),btn=$(slot+'Skill'),skill=state.combat.skills.find(s=>s.slot===slot),remaining=Math.max(0,(w.cooldowns[slot]||0)-state.time);
      btn.disabled=locked||w.tacticalPaused;
      const skillMeta=skill?(state.library||[]).find(x=>x.id===skill.id)||skill:null;
      const lnSteps=Array.isArray(skillMeta?.lineage?.tweakHistory)&&skillMeta.lineage.tweakHistory.length?` · ${skillMeta.lineage.tweakHistory.join(' → ')}`:'';
      const lnVer=(skillMeta?.lineage?.version||skillMeta?.version||1)>1||lnSteps?`（v${skillMeta?.lineage?.version||skillMeta?.version||1}${lnSteps}）`:'';
      btn.title=skill?`右键从 ${slot.toUpperCase()} 槽卸下「${skill.name}」${lnVer}`:'';
      btn.textContent=locked?`${slot.toUpperCase()} · ${slot==='q'?'T1 解锁':slot==='e'?'地下觉醒':'整备扩展'}`:(skill?`${slot.toUpperCase()} · ${skill.name}${remaining>0?' '+remaining.toFixed(1)+'s':''}`:slot.toUpperCase());
    }
    if(state.mission){
      const m=state.mission,room=m.gauntlet?m.rooms[m.roomIndex]:null;
      $('missionBox').hidden=false;$('missionGoal').textContent=room?`[房间 ${m.roomIndex+1} / ${m.totalRooms}] · ${room.name} · ${m.goal}`:m.goal;
      const wps=w.ruinWaypoints||[];
      const dirArrow=(dx,dy)=>['→','↘','↓','↙','←','↖','↑','↗'][((Math.round(Math.atan2(dy,dx)/(Math.PI/4))+8)%8)];
      const nodes=room?room.rewardPreview.map(o=>({name:o.label+' '+o.bonusSummary,hint:o.scoutHint,restored:false})):m.nodeNames;
      $('missionNodes').replaceChildren(...nodes.map(n=>{const chip=document.createElement('span');chip.className='mission-node'+(n.restored?' done':'');const wp=!n.restored&&wps.find(x=>x.node===n.node&&!x.restored);const hint=wp?` · ${wp.name.slice(0,2)} ${dirArrow(wp.x-w.x,wp.y-w.y)}${Math.round(Math.hypot(wp.x-w.x,wp.y-w.y))}m`:'';chip.textContent=`${n.restored?'✓':'○'} ${n.name}${hint}`;if(n.hint)chip.title='侦察 · '+n.hint;return chip;}));
    }else $('missionBox').hidden=true;
    const routes=[...new Set((scene.labels||[]).filter(mark=>floorOf(mark.z)===floorOf(w.z)).map(mark=>mark.text))];
    $('routeHint').textContent=(routes.length?'本层通路：'+routes.join(' · ')+'。':'沿当前通道探索。')+'窗口与开放边缘允许跨层瞄准；Shift 疾跑。';
    $('sector').textContent=`区块 ${w.center.cx} / ${w.center.cy}`;$('distance').textContent=`行进 ${Math.floor(w.distance)} m`;
    const showNearby=Boolean(state.nearby);
    $('interaction').hidden=!showNearby;
    $('activateButton').hidden=!showNearby;
    if(showNearby)$('activateButton').replaceChildren(Object.assign(document.createElement('kbd'),{textContent:'F'}),' '+(state.nearby.label||'激活设备'));
    renderRestRefactorPill();
    renderDefeatSettlementCard();
    drawMap();
    syncCombatCues(state);
    renderReadyForgeHud();
  }
  else{
    $('interaction').hidden=true;
    renderRestRefactorPill();
    renderDefeatSettlementCard();
    renderReadyForgeHud();
    renderHub();
  }
  if(state.message!==lastMessage){lastMessage=state.message;event(lastMessage);}
  if(perfectDodge)event('极限闪避 · 魔力回复');
  if(isWorkshopVisible())renderMagicList();updateResearch();if(!$('diagnostics').hidden)updateDiagnostics();
  if ($('bootSplash')) finalizeBootSplash();
}
/** 战斗胶囊与后端状态共用时钟，满三层明确提示瞬发能力。 */
function updateCombatStatus(){
  const host=$('combatStatusHud'),p=state?.combat?.player;if(!host||!p)return;
  const names={fire:'炽焰',wind:'狂岚',lightning:'狂雷',ice:'玄冰',plant:'植物',space:'空间',shadow:'暗影'};
  const stacks=p.focusStacks||0,items=[['focus',`剑意 ${'◆'.repeat(stacks)}${'◇'.repeat(3-stacks)} ${stacks===3?'可瞬发过载':stacks>0?p.focusRemaining.toFixed(1)+'s':''}`]];
  if(p.parryBuffStacks>0&&p.parryBuffUntil>state.time)items.push(['focus',`断法蓄势 · 下击 +${15*p.parryBuffStacks}%`]);
  if(p.enchant)items.push(['enchant',`剑魔附魔 · ${names[p.enchant.element]} ${p.enchant.remaining.toFixed(1)}s`]);
  if(p.altarBoon?.until>state.time)items.push(['enchant',`${names[p.altarBoon.element]}祭坛 · 冷却 −25% / 源系伤害 +20% · ${Math.ceil(p.altarBoon.until-state.time)}s`]);
  if(p.forgedSwordUntil>state.time)items.push(['enchant',`淬炼 · 剑伤 +25% · ${Math.ceil(p.forgedSwordUntil-state.time)}s`]);
  if(p.spellStacks?.count>0)items.push(['hero-buff',`噬魂叠层 ${p.spellStacks.count}层 (+${Math.round(p.spellStacks.count*(p.spellStacks.bonusPerStack||0)*100)}%)`]);
  if(Array.isArray(p.activeBuffs)&&p.activeBuffs.length){
    for(const b of p.activeBuffs.slice(0,6)){
      const extra=b.kind==='absorb'&&b.stored>0?` 蓄${Math.round(b.stored)}`:'';
      items.push(['hero-buff',`${b.label}${extra} · ${Math.ceil(b.remaining)}s`]);
    }
  }
  if(p.lastCast)items.push(['last-cast',`星轨余韵 · ${names[p.lastCast.element]} ${p.lastCast.remaining.toFixed(1)}s`]);
  const vision=state.combat?.vision;
  if(vision&&(vision.inMist||vision.underground||vision.watchtowerVision))items.push(['vision',`${vision.watchtowerVision?'烽火瞭望':vision.enchantedBoost>0?'附魔破雾':vision.inMist?'浓雾受限':'地底微光'} · 视野 ${vision.radius.toFixed(1)}m`]);
  if((p.mistCorrosion||0)>=30)items.push(['corrosion',`迷雾侵蚀 ${p.mistCorrosion}% · ${p.mistCorrosion>=70?'回魔 -65%，挥剑间隔 +35%':'回魔 -35%，挥剑间隔 +20%'}`]);
  host.replaceChildren(...items.map(([key,text])=>{const badge=document.createElement('span');badge.className='combat-badge '+key+(key==='focus'&&stacks===3?' is-ready':'');badge.textContent=text;return badge;}));
}
function updateDiagnostics(){
  const d=scene.diagnostics(),rows=[['活跃区块',`${state.stats.activeChunks} / 9`],['场景区块',d.renderChunks],['活跃实体',state.stats.entities],['累计载入 / 卸载',`${state.stats.loaded} / ${state.stats.unloaded}`],['渲染对象',d.sceneObjects],['几何资源',d.geometries],['绘制批次',d.drawCalls],['帧间隔 P95',`${d.frameP95.toFixed(1)} ms`]];
  $('diagnostics').replaceChildren(...rows.flatMap(([a,b])=>{const dt=document.createElement('dt'),dd=document.createElement('dd');dt.textContent=a;dd.textContent=b;return[dt,dd];}));
}
/** 楼层徽标文字：楼梯上显示“1F → 2F”，否则显示当前层。 */
function floorBadgeText(w){const info=scene.info;if(info?.stair){const a=floorMeta(info.stair.from),b=floorMeta(info.stair.to);return `楼梯 ${a.code} ↕ ${b.code}`;}const m=floorMeta(floorOf(w.z));return `${m.code} ${m.name}`;}
/** 左侧楼层条：在建筑范围内或不在地面层时显示。 */
let floorStackSignature='';
function updateFloorStack(){
  const info=scene.info,host=$('floorStack');const show=Boolean(info&&(info.nearStructure||info.level!==0));host.hidden=!show;if(!show){floorStackSignature='';return;}
  const signature=JSON.stringify([info.level,info.stair,info.levels]);if(signature===floorStackSignature)return;floorStackSignature=signature;
  host.replaceChildren(...FLOORS.filter(f=>info.levels.includes(f.z)||f.z===0).map(f=>{const row=document.createElement('div');row.className='floor';row.style.setProperty('--floor',f.css);
    const onStair=info.stair&&(info.stair.from===f.z||info.stair.to===f.z);if(onStair)row.classList.add(f.z===info.level?'current':'passing');else if(f.z===info.level)row.classList.add('current');
    const code=document.createElement('b');code.textContent=f.code;const name=document.createElement('span');name.textContent=f.name;row.append(code,name);return row;}));
}
function enemyRank(e){
  if(e.boss||e.kind==='defector')return 'boss';
  if(!['rusher','ranger','elite','spore-nest','brood-sac'].includes(e.kind))return null;
  if(e.kind==='elite'||e.elite||(['rusher','ranger'].includes(e.kind)&&(e.baseMaxHp??e.maxHp)>=100))return 'elite';
  return 'normal';
}
function drawMap(){
  const cache=drawMap._cache??=(drawMap._cache={at:0,id:'',level:null,title:'',span:null});
  const p=state.world,level=floorOf(p.z),now=performance.now();
  if(p.id===cache.id&&level===cache.level&&now-cache.at<100)return;
  cache.at=now;cache.id=p.id;cache.level=level;
  const c=$('minimap'),ctx=c.getContext('2d'),meta=floorMeta(level);ctx.fillStyle=level===-4?'#2b3836':'#c9d2c2';ctx.fillRect(0,0,184,184);const scale=3.8,ox=p.x-92/scale,oy=p.y-92/scale,px=x=>(x-ox)*scale,py=y=>(y-oy)*scale;
  cache.span??=document.querySelector('.map-heading span');
  const nextTitle=document.documentElement?.dataset?.touchMode==='1'?`${meta.code} ${meta.name}`:`本层路线 · ${meta.code} ${meta.name}`;
  if(cache.span&&nextTitle!==cache.title){cache.title=nextTitle;cache.span.textContent=nextTitle;}
  const bounds=state.space?.arenaBounds;
  if(bounds){
    ctx.fillStyle='#516775';ctx.fillRect(0,0,184,184);
    ctx.fillStyle='#a5afaa';ctx.fillRect(px(bounds[0]),py(bounds[1]),(bounds[2]-bounds[0])*scale,(bounds[3]-bounds[1])*scale);
    ctx.strokeStyle='#374646';ctx.strokeRect(px(bounds[0]),py(bounds[1]),(bounds[2]-bounds[0])*scale,(bounds[3]-bounds[1])*scale);
  }
  ctx.strokeStyle=level===-4?'#3f504d':'#889781';ctx.lineWidth=1;for(let i=0;i<184;i+=19){ctx.beginPath();ctx.moveTo(i,0);ctx.lineTo(i,184);ctx.moveTo(0,i);ctx.lineTo(184,i);ctx.stroke();}
  for(const s of state.space?.structures||[])for(const f of s.surfaces){if(!f.walkable||f.zEnd===undefined&&Math.abs(f.z-level)>.1)continue;ctx.fillStyle=f.zEnd!==undefined?'#e0bf4a':meta.css;ctx.fillRect(px(f.rect[0]),py(f.rect[1]),(f.rect[2]-f.rect[0])*scale,(f.rect[3]-f.rect[1])*scale);ctx.strokeStyle='#26332b';ctx.strokeRect(px(f.rect[0]),py(f.rect[1]),(f.rect[2]-f.rect[0])*scale,(f.rect[3]-f.rect[1])*scale);}
  // 雾区与视野圈只标示环境和己方光源，不包含隐匿敌人的精确位置。
  for(const s of state.space?.structures||[])for(const mist of s.mistZones||[]){if(floorOf(mist.z)!==level)continue;ctx.fillStyle='rgba(120,105,153,.30)';ctx.fillRect(px(mist.rect[0]),py(mist.rect[1]),(mist.rect[2]-mist.rect[0])*scale,(mist.rect[3]-mist.rect[1])*scale);}
  const vision=state.combat?.vision||p.vision;
  if(vision){
    ctx.save();ctx.strokeStyle='rgba(50,66,65,.7)';ctx.lineWidth=1;ctx.setLineDash([4,3]);ctx.beginPath();ctx.arc(px(p.x),py(p.y),vision.radius*scale,0,Math.PI*2);ctx.stroke();ctx.setLineDash([]);
    for(const light of vision.lights||[]){if(floorOf(light.z)!==level)continue;ctx.fillStyle='rgba(246,224,140,.10)';ctx.strokeStyle='rgba(246,224,140,.7)';ctx.beginPath();ctx.arc(px(light.x),py(light.y),light.radius*scale,0,Math.PI*2);ctx.fill();ctx.stroke();}ctx.restore();
  }
  for(const e of state.entities||[]){
    if(floorOf(e.z??0)!==level||e.hp===0)continue;
    if(e.ambushDecoy){drawAmbushDecoyPulse(ctx,px(e.x),py(e.y),state.time??0);continue;}
    const enemy=enemyRank(e);
    if(enemy){
      const x=px(e.x),y=py(e.y);
      ctx.beginPath();
      if(enemy==='normal'){ctx.fillStyle='#c43e36';ctx.arc(x,y,2,0,2*Math.PI);ctx.fill();continue;}
      const boss=enemy==='boss',count=boss?10:4,r=boss?6+.8*Math.sin(state.time*5):4;
      for(let i=0;i<count;i++){
        const a=i*2*Math.PI/count-Math.PI/2,rad=boss&&i%2?r*.43:r;
        const dx=x+Math.cos(a)*rad,dy=y+Math.sin(a)*rad;
        if(i===0)ctx.moveTo(dx,dy);else ctx.lineTo(dx,dy);
      }
      ctx.closePath();ctx.fillStyle=boss?'#7734b0':'#e47523';ctx.fill();
      ctx.strokeStyle='#ffe399';ctx.lineWidth=1.4;ctx.stroke();continue;
    }
    if(!e.poiKind&&!e.raidSpring&&!['beacon','crate'].includes(e.kind))continue;
    ctx.fillStyle=e.portal?(e.active?'#ffcf47':'#853a51'):e.poiKind||e.raidSpring?'#377f91':e.active?'#dcaa0d':'#715d46';
    ctx.fillRect(px(e.x)-2,py(e.y)-2,4,4);
  }
  for(const wp of p.ruinWaypoints||[]){
    if(wp.restored&&wp.wpKind!=='watchtower')continue;
    const wx=px(wp.x),wy=py(wp.y),dist=Math.round(Math.hypot(wp.x-p.x,wp.y-p.y));
    const inView=wx>=10&&wx<=174&&wy>=10&&wy<=174;
    const k=inView?1:78/Math.max(1,Math.abs(wx-92),Math.abs(wy-92));
    const mx=inView?wx:92+(wx-92)*k,my=inView?wy:92+(wy-92)*k;
    ctx.save();ctx.fillStyle=wp.wpKind==='poi'?'#76dad1':wp.wpKind==='watchtower'&&!wp.restored?'#ddd9bf':'#ffda44';ctx.strokeStyle='#161616';ctx.lineWidth=1.5;
    ctx.beginPath();ctx.moveTo(mx,my-4.5);ctx.lineTo(mx+4.5,my);ctx.lineTo(mx,my+4.5);ctx.lineTo(mx-4.5,my);ctx.closePath();ctx.fill();ctx.stroke();
    ctx.font='bold 10px sans-serif';ctx.textAlign=mx>132?'right':mx<52?'left':'center';ctx.textBaseline=my>158?'bottom':'top';
    ctx.fillStyle='#161616';ctx.fillText(`${wp.wpKind==='watchtower'?'烽火塔':wp.name.slice(0,2)}${dist}m`,mx+(mx>132?-6:mx<52?6:0),my+(my>158?-6:6));
    ctx.restore();
  }
  ctx.fillStyle='#161616';ctx.beginPath();ctx.arc(px(p.x),py(p.y),4.5,0,Math.PI*2);ctx.fill();ctx.fillStyle='#fffa00';ctx.beginPath();ctx.arc(px(p.x),py(p.y),2.5,0,Math.PI*2);ctx.fill();}
/** 鼠标当前指向决定目标，长按释放时携带过载标志。 */
function castSlot(slot,overcharged=false,explicitTarget=null){
  if(!state?.world||state.world.paused||modal())return;
  let target=explicitTarget??input.getVirtualTarget?.()??(input.pointer?scene.ground(input.pointer.x,input.pointer.y):null);
  if(!target&&isTouchMode()){
    const p=movement.position||state.world,ax=p.aimX??1,ay=p.aimY??0,len=Math.hypot(ax,ay)||1;
    target={x:p.x+ax/len*5,y:p.y+ay/len*5,z:p.z??0,surfaceId:p.surfaceId??null};
  }
  if(!target){event('先用鼠标瞄准可见的地面或目标。');return;}
  run(()=>postControlled('cast',{slot,target,overcharged}));
}
const MODE_LABELS={create:'新建',revise:'修订',reforge:'重铸',fusion:'融合魔法'},STATUS_LABELS={running:'研发中',ready:'试演通过',failed:'失败',cancelled:'已取消',interrupted:'已中断'};
const COST_TABLE=ECONOMY.researchCost;

/** 汇总敌人的物种、小队定位、原生术式、窃取术式与词条；字段缺失时返回 null。 */
function enemyIntel(e){
  if(!e||e.id==null)return null;
  const species=MONSTER_CATALOG[e.archetype??e.species]||null;
  const ids=[...(e.spellAffixes||[]),...(Array.isArray(e.affixes)?e.affixes:[])].map(a=>typeof a==='string'?a:a?.id).filter(Boolean);
  const affixes=[...new Set(ids)].map(id=>AFFIX_CATALOG[id]).filter(Boolean);
  const spells=Array.isArray(e.sampledSpells)?e.sampledSpells.filter(s=>s?.name):[];
  const role=typeof e.squadRoleLabel==='string'?e.squadRoleLabel.trim():'';
  const primitive=e.nativePrimitive?.label?e.nativePrimitive:null;
  if(!species&&!affixes.length&&!spells.length&&!role&&!primitive)return null;
  return {species,affixes,spells,role,primitive};
}
const spellNames=(spells,max=2)=>spells.slice(0,max).map(s=>s.name).join('、')+(spells.length>max?` 等 ${spells.length} 个`:'');
function intelLine(intel){
  return [intel.role&&'定位 '+intel.role,intel.primitive&&'原生术式 '+intel.primitive.label,intel.spells.length&&'窃取 '+spellNames(intel.spells)].filter(Boolean).join(' · ');
}
const spellTipText=item=>String(item?.shortTip||item?.desc||'').trim();
function counterTip(intel){
  const base=spellTipText(intel?.species);
  if(base){
    const primShort=String(intel?.primitive?.shortTip||'').trim();
    const affixShort=String(intel?.affixes?.[0]?.shortTip||'').trim();
    const extra=primShort||affixShort;
    if(extra&&extra!==base&&!base.includes(extra)&&(base.length+extra.length+3)<=60)return `${base} · ${extra}`;
    return base;
  }
  const parts=[spellTipText(intel?.primitive),spellTipText(intel?.affixes?.[0])].filter(Boolean);
  return [...new Set(parts)].join(' · ');
}

// 锁定目标条：桌面只追加文字；触屏单行芯片上限 2 枚（+N 溢出），轻触展开单张两行对策卡。仅在键变化时重建 DOM。
const TARGET_CARD_AUTO_COLLAPSE_MS=6000;
const TOUCH_DODGE_SELECTOR='#mobileControlsRoot [data-layout-id], #mobilePauseBtn, #mobileAttackBtn, #mobileDashBtn, #mobileInteractBtn, #mobileBorrowedBtn, #mobileSkillWheel button';
let targetInfoKey='',targetCardOpen=false,targetCardId=null,targetIntelShown=null,lastTargetTopPx=0,targetCardTimer=null;
function isPortraitTouch(){return isTouchMode()&&innerWidth<=innerHeight;}
function clearTargetCardTimer(){
  if(targetCardTimer!=null){clearTimeout(targetCardTimer);targetCardTimer=null;}
}
function scheduleTargetCardCollapse(){
  clearTargetCardTimer();
  targetCardTimer=setTimeout(()=>{targetCardTimer=null;collapseTargetCard();},TARGET_CARD_AUTO_COLLAPSE_MS);
}
function targetCardTraits(intel){
  const parts=[
    intel?.role&&'定位 '+intel.role,
    intel?.primitive&&'术式 '+intel.primitive.label,
    ...(intel?.affixes||[]).map(a=>a?.name).filter(Boolean),
    intel?.spells?.length&&'窃取 '+intel.spells.slice(0,2).map(s=>s.name).join('、')+(intel.spells.length>2?` 等 ${intel.spells.length} 个`:''),
  ].filter(Boolean);
  return parts.join(' · ')||({rusher:'近战突进',ranger:'远程施法',elite:'精锐单位'})[intel?.species?.kind]||'常规单位';
}
function collectDodgeControlRects(hudTop,exclude){
  const root=$('mobileControlsRoot');
  if(root?.hidden)return[];
  const nodes=document.querySelectorAll?.(TOUCH_DODGE_SELECTOR);
  if(!nodes)return[];
  const out=[];
  for(const node of Array.from(nodes)){
    if(!node||node===exclude||node.hidden||node.closest?.('[hidden]'))continue;
    const rect=node.getBoundingClientRect?.();
    if(!rect||!(rect.width>1)||!(rect.height>1))continue;
    if(!Number.isFinite(rect.top)||!Number.isFinite(rect.bottom)||!Number.isFinite(rect.left)||!Number.isFinite(rect.right))continue;
    out.push({left:rect.left,right:rect.right,top:rect.top-hudTop,bottom:rect.bottom-hudTop,width:rect.width,height:rect.height});
  }
  return out;
}
function collectLeftColumnRects(rangeActive){
  const rects=[];
  const push=node=>{
    if(!node||node.hidden)return;
    const rect=node.getBoundingClientRect?.();
    if(rect&&rect.width>1&&rect.height>1)rects.push(rect);
  };
  for(const sel of ['.v4-quick-bar','.location-panel','.v4-combat-dock','#v4DebuffHud'])push(document.querySelector?.(sel));
  if(rangeActive){
    push($('v45RangeBanner'));
    push(document.querySelector?.('#worldHud .v4-world-top'));
    return rects;
  }
  // 常态战斗只贴合左侧同列节点（不参考右侧小地图与暂停键），并跳过全屏展开态指引浮层。
  const worldTop=document.querySelector?.('#worldHud .v4-world-top');
  if(worldTop?.children){
    for(const child of Array.from(worldTop.children)){
      if(!child||child.hidden)continue;
      if(child.id==='trialGuideBar'&&!child.classList?.contains?.('is-collapsed'))continue;
      push(child);
    }
  }
  return rects;
}
function positionTouchTargetInfo(el){
  const hud=$('worldHud');
  if(!el||!hud||!isPortraitTouch()||!el.textContent||typeof el.style?.setProperty!=='function')return;
  const rangeBanner=$('v45RangeBanner');
  const rangeActive=Boolean(rangeBanner&&!rangeBanner.hidden);
  if(rangeActive)el.dataset.rangeActive='1';else el.removeAttribute('data-range-active');
  const hudTop=hud.getBoundingClientRect?.().top??0;
  const elRect=el.getBoundingClientRect?.();
  const controlRects=collectDodgeControlRects(hudTop,el);
  const topPx=computePortraitTargetInfoTop({
    hudTop,
    rects:collectLeftColumnRects(rangeActive),
    gap:4,
    minTop:8,
    controlRects,
    panelLeft:elRect?.width>1?elRect.left:(rangeActive?8:6),
    panelWidth:elRect?.width>1?elRect.width:Math.min(280,Math.max(120,innerWidth-102)),
    panelHeight:elRect?.height>1?elRect.height:(targetCardOpen?76:24),
    dodgeGap:6,
    maxTop:Math.max(8,innerHeight-hudTop-8),
  });
  if(topPx!==lastTargetTopPx){lastTargetTopPx=topPx;el.style.setProperty('--target-info-top',topPx+'px');}
}
function collapseTargetCard(){
  clearTargetCardTimer();
  if(!targetCardOpen)return;
  targetCardOpen=false;targetCardId=null;targetInfoKey='';
  if(state?.world)syncTargetInfo(scene.aimed,lastTargetText);
}
function syncTargetInfo(t,text){
  const el=$('targetInfo');if(!el)return;
  const touch=isTouchMode();
  const blocked=isAnyModalVisible(document,modal());
  const nextTargetId=text&&t&&!(t.hp<=0)?String(t.id??''):'';
  const raw=nextTargetId?`${t.id}|${t.archetype??t.species??''}|${t.squadRoleLabel??''}|${t.nativePrimitive?.label??''}|${t.sampledSpells?.[0]?.name??''}:${t.sampledSpells?.length??0}|${t.spellAffixes?.length??0}|${Array.isArray(t.affixes)?t.affixes.length:0}`:'';
  if(targetCardOpen&&(!nextTargetId||nextTargetId!==targetCardId||blocked)){
    targetCardOpen=false;targetCardId=null;clearTargetCardTimer();
  }
  const key=`${text}|${raw}|${touch?1:0}|${targetCardOpen?1:0}|${blocked?1:0}`;
  if(key===targetInfoKey){positionTouchTargetInfo(el);return;}targetInfoKey=key;
  const intel=raw?enemyIntel(t):null;
  targetIntelShown=intel;
  if(!intel||blocked){targetCardOpen=false;targetCardId=null;clearTargetCardTimer();}
  if(!touch||!intel){
    const extra=intel?intelLine(intel):'';
    el.textContent=text+(extra?' · '+extra:'');
    el.removeAttribute('data-expanded');el.removeAttribute('role');el.removeAttribute('aria-expanded');el.removeAttribute('aria-label');
    positionTouchTargetInfo(el);
    return;
  }
  const shortMain=t?.name?`${t.name}${t.hp?' · '+Math.ceil(t.hp):''}`:text;
  const main=document.createElement('span');main.className='target-main';main.textContent=shortMain;
  const allChips=[];
  if(intel.role)allChips.push(['role',intel.role]);
  if(intel.primitive)allChips.push(['primitive',intel.primitive.label,intel.primitive.element]);
  for(const a of intel.affixes)allChips.push(['affix',a.name,a.element]);
  if(intel.spells.length)allChips.push(['spell',intel.spells.length>1?'窃取×'+intel.spells.length:'窃取 '+intel.spells[0].name,intel.spells[0].element]);
  const {visible:shownChips,overflow}=capTargetIntelChips(allChips,2);
  const row=document.createElement('span');row.className='target-chips';
  for(const [kind,label,element] of shownChips){
    const chip=document.createElement('span');chip.className='target-chip';chip.dataset.kind=kind;if(element)chip.dataset.element=element;chip.textContent=label;row.append(chip);
  }
  if(overflow>0){
    const more=document.createElement('span');more.className='target-chip';more.dataset.kind='overflow';more.textContent='+'+overflow;row.append(more);
  }
  const caret=document.createElement('span');caret.className='target-chip target-caret';caret.textContent=targetCardOpen?'▴':'▾';row.append(caret);
  const nodes=[main,row];
  if(targetCardOpen&&!blocked){
    const card=document.createElement('span');card.id='targetInfoCard';
    const line1=document.createElement('span'),line2=document.createElement('span');
    line1.className='target-card-line';line2.className='target-card-line target-card-tip';
    line1.textContent=targetCardTraits(intel);
    line2.textContent=counterTip(intel)||'暂无对策记录。';
    card.append(line1,line2);nodes.push(card);
  }
  el.replaceChildren(...nodes);
  el.setAttribute('role','button');el.setAttribute('aria-expanded',String(targetCardOpen));
  el.setAttribute('aria-label',targetCardOpen?'收起目标对策':'展开目标对策');
  if(targetCardOpen&&!blocked)el.dataset.expanded='1';else el.removeAttribute('data-expanded');
  positionTouchTargetInfo(el);
}
$('targetInfo')?.addEventListener('click',ev=>{
  if(!isTouchMode()||!targetIntelShown||isAnyModalVisible(document,modal()))return;
  ev.stopPropagation();
  const nextOpen=!targetCardOpen;
  targetCardOpen=nextOpen;
  targetCardId=nextOpen&&scene.aimed&&!(scene.aimed.hp<=0)?String(scene.aimed.id??''):null;
  if(nextOpen){
    if(isPortraitTouch())collapseTrialGuideIfOpen(document);
    scheduleTargetCardCollapse();
  }else{
    clearTargetCardTimer();
  }
  targetInfoKey='';
  if(state?.world)syncTargetInfo(scene.aimed,lastTargetText);
});
$('worldCanvas')?.addEventListener?.('pointerdown',()=>{collapseTargetCard();});
document.addEventListener?.('ashwood:touch-layout-changed',()=>{const el=$('targetInfo');if(el)positionTouchTargetInfo(el);});
document.addEventListener?.('click',ev=>{
  if(!isPortraitTouch()||!ev?.target?.closest?.('#trialGuideToggle'))return;
  if($('trialGuideToggle')?.getAttribute?.('aria-expanded')==='true')collapseTargetCard();
});

// 战斗音效提示：伏击横幅、屏外施法者重蓄力、弹反/打断。音频系统交给 v4-client-boot 初始化与解锁。
const cueAudio=createAudioSystem({terrainAtFn:terrainAt,seedNumberFn:seedNumber,doc:document});
const cueState={scope:null,ambushId:null,effectIds:new Set(),eventIds:new Set(),interrupts:new Map(),windups:new Map(),lastHumAt:-Infinity,lastShatterAt:-Infinity};
function syncCombatCues(snap){
  const combat=snap?.combat;
  if(!combat||snap.location!=='world'){cueState.scope=null;return;}
  const scope=`${snap.world?.id}|${snap.mission?.runId??''}|${snap.mission?.roomIndex??''}|${snap.mission?.floor??''}`;
  const fresh=cueState.scope!==scope;cueState.scope=scope;
  const ambushId=combat.ambushBanner?.id??null;
  if(!fresh&&ambushId!=null&&ambushId!==cueState.ambushId)cueAudio.playAmbushThunder?.();
  cueState.ambushId=ambushId;
  let shatter=false;
  const effectIds=new Set(),eventIds=new Set(),interrupts=new Map();
  for(const fx of combat.effects??[]){if(fx?.kind!=='parry'||fx.id==null)continue;effectIds.add(fx.id);if(!cueState.effectIds.has(fx.id))shatter=true;}
  for(const ev of combat.events??[]){if(ev?.id==null||!/parry|interrupt/.test(String(ev.type??ev.kind??'')))continue;eventIds.add(ev.id);if(!cueState.eventIds.has(ev.id))shatter=true;}
  const t=snap.time??0,nowMs=performance.now(),windups=new Map();
  const width=scene.canvasRect?.width||scene.canvas?.clientWidth||innerWidth,height=scene.canvasRect?.height||scene.canvas?.clientHeight||innerHeight;
  for(const e of combat.enemies??[]){
    if(e?.id==null)continue;
    const count=e.bossState?.interruptedCount;
    if(Number.isFinite(count)){interrupts.set(e.id,count);if(count>(cueState.interrupts.get(e.id)??count))shatter=true;}
    if(!(e.hp>0)||!((e.windup??0)>t)||!(e.nativePrimitive||e.sampledSpells?.length))continue;
    windups.set(e.id,e.windup);
    if(fresh||cueState.windups.get(e.id)===e.windup||nowMs-cueState.lastHumAt<1500)continue;
    const point=scene.project?.(e.x,e.y,(e.z??0)+1);
    if(!point||point.x>=0&&point.x<=width&&point.y>=0&&point.y<=height)continue;
    cueState.lastHumAt=nowMs;
    cueAudio.playCodexWindupHum?.(Math.max(-1,Math.min(1,point.x/width*2-1)));
  }
  if(!fresh&&shatter&&nowMs-cueState.lastShatterAt>300){cueState.lastShatterAt=nowMs;cueAudio.playParryShatter?.();}
  Object.assign(cueState,{effectIds,eventIds,interrupts,windups});
}

// 据点：轻松漫游存档的难度提示、难度说明与只读图鉴摘要。
const DIFFICULTY_TIP_KEY='ashwood.tip.hazardDefault.v1';
function difficultyTipDismissed(){try{return localStorage.getItem(DIFFICULTY_TIP_KEY)==='1';}catch{return false;}}
function renderCampExtras(p){
  const panel=document.querySelector('#hubRift .difficulty-panel');if(!panel)return;
  const diffMap=p.difficulties??{},hazard=diffMap.hazard;
  const show=p.difficulty==='standard'&&Boolean(hazard)&&!difficultyTipDismissed();
  let tip=$('difficultyTipBanner');
  if(show&&!tip){
    tip=document.createElement('div');tip.id='difficultyTipBanner';tip.className='camp-tip-banner';tip.setAttribute('role','note');
    const text=document.createElement('span');text.textContent='当前为轻松漫游。想要更有挑战，可切到「险境突变」';
    const go=document.createElement('button');go.type='button';go.className='primary';go.textContent='切到险境突变';
    go.onclick=()=>run(()=>post('difficulty',{key:'hazard'}));
    const close=document.createElement('button');close.type='button';close.className='camp-tip-close';close.textContent='×';close.setAttribute('aria-label','不再提示');
    close.onclick=()=>{try{localStorage.setItem(DIFFICULTY_TIP_KEY,'1');}catch{}tip.hidden=true;};
    tip.append(text,go,close);panel.before(tip);
  }
  if(tip)tip.hidden=!show;
  renderBestiary(p.bestiary,panel);
}
const BESTIARY_FIELDS=[
  ['已遇物种',['species','seen','encountered','speciesMask','seenMask']],
  ['已击败',['defeated','kills','slain','defeatedCount']],
  ['识破伏击',['ambush','ambushes','ambushMask','ambushCount']],
  ['缴获法术',['captured','capturedSpells','capturedCount']],
  ['首领',['bosses','bossMask','bossCount']],
];
function bestiaryCount(v,key=''){
  if(Array.isArray(v))return v.length;
  if(typeof v==='number'&&Number.isFinite(v)){
    if(/Count$|^kills$|^defeated$/i.test(key))return Math.max(0,Math.trunc(v));
    let n=0,x=Math.trunc(Math.abs(v));while(x>0){n+=x%2;x=Math.floor(x/2);}return n;
  }
  if(v&&typeof v==='object')return Object.values(v).filter(Boolean).length;
  return 0;
}
let bestiarySignature='';
function renderBestiary(bestiary,panel){
  let drawer=$('bestiaryDrawer');
  if(!bestiary||typeof bestiary!=='object'){if(drawer)drawer.hidden=true;return;}
  const sig=JSON.stringify(bestiary);
  if(drawer&&sig===bestiarySignature){drawer.hidden=false;return;}
  bestiarySignature=sig;
  if(!drawer){
    drawer=document.createElement('details');drawer.id='bestiaryDrawer';drawer.className='bestiary-drawer';
    drawer.append(document.createElement('summary'),Object.assign(document.createElement('div'),{className:'bestiary-body'}));
    panel.after(drawer);
  }
  drawer.hidden=false;
  const total=Object.keys(MONSTER_CATALOG).length,stats=[];
  let speciesCount=0,speciesIds=[];
  for(const [label,keys] of BESTIARY_FIELDS){
    const key=keys.find(k=>bestiary[k]!=null);if(!key)continue;
    const value=bestiary[key],count=bestiaryCount(value,key);
    if(label==='已遇物种'){speciesCount=count;speciesIds=Array.isArray(value)?value.map(v=>typeof v==='string'?v:v?.id):value&&typeof value==='object'?Object.keys(value).filter(k=>value[k]):[];}
    stats.push(label==='已遇物种'?`${label} ${count} / ${total}`:`${label} ${count}`);
  }
  drawer.firstElementChild.textContent=`图鉴 · ${speciesCount} / ${total}`;
  const body=drawer.lastElementChild,row=document.createElement('p'),names=speciesIds.map(id=>MONSTER_CATALOG[id]?.name).filter(Boolean);
  row.className='bestiary-stats';
  for(const text of stats.length?stats:['尚无记录'])row.append(Object.assign(document.createElement('span'),{textContent:text}));
  const list=document.createElement('p');list.className='bestiary-names';list.textContent=names.length?names.join('、'):'遇到新敌人后自动登记。';
  body.replaceChildren(row,list);
}
const compass=createSpellCompass();
function renderCompass(){compass.render();}
function renderInspirationTags(){
  const tags=state?.profile?.inspirationTags||[];
  $('inspirationTags').replaceChildren(...tags.map(t=>{
    const btn=document.createElement('button');btn.type='button';btn.className='tag-chip'+(selectedTags.has(t.id)?' active':'');
    btn.textContent=t.label;btn.title=t.prompt;
    btn.onclick=()=>{if(selectedTags.has(t.id))selectedTags.delete(t.id);else selectedTags.add(t.id);renderInspirationTags();};
    return btn;
  }));
}
function updateCostHint(){
  const p=state?.profile,mode=$('researchMode').value,tier=p?.tier??0;
  const fusion=mode==='fusion';
  if($('researchSecondaryLabel'))$('researchSecondaryLabel').hidden=!fusion;
  if($('researchSecondary'))$('researchSecondary').disabled=!fusion;
  globalThis.__ashwoodWorkshopForge?.syncModeUi?.();
  if(!p)return;
  if(typeof toyMode!=='undefined'&&toyMode){$('researchCostHint').textContent='';return;}
  if(!canResearch(p,mode)){$('researchCostHint').textContent='当前模式尚未解锁：进入断墙哨卡觉醒首次研究；首通后开放修改。';return;}
  if((mode==='reforge'||mode==='fusion')&&tier<2){$('researchCostHint').textContent='加强与双系融合需要 Tier 2 权限，请先通过第二试炼层。';return;}
  if(p.researchFree){$('researchCostHint').textContent='已解锁 Tier 4：本次研究不消耗研究点。';return;}
  if(mode==='revise'){$('researchCostHint').textContent='修改旧魔法与快捷重构全程不耗研究点与残骸、不限次数（脱战换槽立即可用，激战保留剩余冷却）。';return;}
  const cost=COST_TABLE[mode]??10;$('researchCostHint').textContent=`本次预计预留 ${cost} 研究点（当前可用 ${p.researchPoints} 点）；失败或取消全额退还。`;
}
let lastWorldInstanceKey = null;
const READY_FORGE_AUTO_DISMISS_MS = 10000;
let readyForgeOffer = null;
let readyForgeMounted = false;
let readyForgeSig = '';
let readyForgeTimer = null;
let seenReadyJobIds = new Set();
let pendingRetryPayload = null;
let restRefactorMounted = false;
let restRefactorSig = '';
let defeatCardMounted = false;
let defeatCardSig = '';
let retryBannerMounted = false;
let retryBannerSig = '';
function pickDefaultRefactorSpellId(preferredId){
  const lib=state?.library||[];
  if(preferredId&&lib.some(s=>s.id===preferredId))return preferredId;
  const equipped=state?.profile?.equipped||{};
  for(const slot of ALL_SLOTS){
    const id=equipped[slot];
    if(id&&lib.some(s=>s.id===id))return id;
  }
  return lib[0]?.id||'';
}
function openWorkshopTab(tabKey='create',{keepOpen=true}={}){
  clearInput();
  if(state?.location==='world'){
    if(!worldWorkshopOpen)openMagicWithOptions({keepOpen:true});
    else if(!keepOpen){closeWorldWorkshop();return;}
  }else{
    switchHubTab('workshop');
  }
  const tabId=tabKey==='telemetry'?'workshopTelemetryTab':tabKey==='library'?'workshopLibraryTab':tabKey==='hall'?'workshopHallTab':'workshopCreateTab';
  $(tabId)?.click?.();
}
function toggleTelemetryView(){
  if(state?.location==='world'&&worldWorkshopOpen&&$('hubWorkshop')?.dataset?.workshopView==='telemetry'){
    closeWorldWorkshop();
    return;
  }
  openWorkshopTab('telemetry',{keepOpen:true});
}
function jumpToRefactor(spellId=null,options={}){
  clearInput();
  if(options.retryAfterRefactor){
    const summary=buildDefeatSummary(state);
    pendingRetryPayload=summary?.retryPayload||pendingRetryPayload;
  }
  if(state?.location==='world'&&!worldWorkshopOpen){
    openMagicWithOptions({keepOpen:true});
  }else if(state?.location!=='world'){
    switchHubTab('workshop');
  }
  $('workshopCreateTab')?.click?.();
  const modeSelect=$('researchMode');
  if(modeSelect){
    modeSelect.value='revise';
    modeSelect.onchange?.();
    try{modeSelect.dispatchEvent?.(new Event('change'));}catch{}
  }
  globalThis.__ashwoodWorkshopForge?.syncModeUi?.();
  const resolvedId=pickDefaultRefactorSpellId(spellId);
  const baseSelect=$('researchBase');
  if(baseSelect&&resolvedId){
    const hasOpt=[...(baseSelect.options||[])].some(opt=>opt.value===resolvedId);
    if(!hasOpt&&typeof Option==='function'){
      const sk=(state?.library||[]).find(s=>s.id===resolvedId);
      if(sk){
        const lbl=String(sk.name||'').replace(new RegExp('\\s+v'+(sk.version||1)+'$','i'),'');
        baseSelect.add(new Option(`${lbl} (v${sk.version||1})`,sk.id));
      }
    }
    baseSelect.value=resolvedId;
    baseSelect.onchange?.();
    try{baseSelect.dispatchEvent?.(new Event('change'));}catch{}
  }
  globalThis.__ashwoodWorkshopForge?.renderRefactorPanel?.(state);
  updateCostHint();
  renderRetryAfterRefactorBanner();
  renderDefeatSettlementCard();
  if(options.retryAfterRefactor){
    const cp=$('campPanel');
    if(cp)cp.scrollTop=0;
  }else{
    const focusTarget=$('refactorQuickPanel')||$('researchRequest');
    focusTarget?.scrollIntoView?.({behavior:'smooth',block:'nearest'});
  }
  if(options.focusPrompt)$('researchRequest')?.focus?.();
}
function renderRetryAfterRefactorBanner(){
  if(!pendingRetryPayload&&!retryBannerMounted)return;
  const host=$('hubWorkshop');
  if(!host)return;
  let bar=$('refactorRetryBanner');
  const show=Boolean(pendingRetryPayload&&state?.location==='world'&&worldWorkshopOpen&&state?.combat?.defeated);
  if(!show){
    if(bar)bar.hidden=true;
    retryBannerMounted=false;
    retryBannerSig='';
    return;
  }
  const sig=JSON.stringify(pendingRetryPayload);
  if(bar&&!bar.hidden&&retryBannerSig===sig)return;
  retryBannerSig=sig;
  if(!bar){
    bar=document.createElement('div');
    bar.id='refactorRetryBanner';
    bar.className='refactor-retry-banner';
    bar.setAttribute('role','status');
    const txt=document.createElement('span');
    txt.textContent='重构完成后可立即重开当前战斗。';
    const btn=document.createElement('button');
    btn.id='refactorRetryNowBtn';
    btn.type='button';
    btn.className='primary';
    btn.textContent='⚔ 立即再战';
    btn.onclick=()=>{
      const payload=pendingRetryPayload;
      if(!payload)return;
      pendingRetryPayload=null;
      worldWorkshopOpen=false;
      globalThis.__ashwoodPausedByWorkshop=false;
      updateCampPanelVisibility();
      renderRetryAfterRefactorBanner();
      clearInput();
      run(async()=>{
        await post('camp');
        await post('enter',payload);
      });
    };
    bar.append(txt,btn);
    host.prepend(bar);
  }
  bar.hidden=false;
  retryBannerMounted=true;
}
function renderRestRefactorPill(){
  const pill=state?.location==='world'?resolveRestRefactorPill(state,{workshopOpen:worldWorkshopOpen}):null;
  if(!pill&&!restRefactorMounted)return;
  const hud=$('worldHud');
  if(!hud)return;
  let el=$('combatRestRefactorPill');
  if(!pill){
    if(el)el.hidden=true;
    restRefactorMounted=false;
    restRefactorSig='';
    return;
  }
  const sig=`${pill.kind}|${pill.text}`;
  if(el&&!el.hidden&&restRefactorSig===sig)return;
  restRefactorSig=sig;
  if(!el){
    el=document.createElement('div');
    el.id='combatRestRefactorPill';
    el.className='combat-rest-refactor-pill';
    el.setAttribute('role','status');
    const text=document.createElement('span');
    text.id='combatRestRefactorText';
    const btn=document.createElement('button');
    btn.type='button';
    btn.className='interaction-sidecar-btn';
    btn.textContent='重构';
    btn.onclick=()=>jumpToRefactor();
    el.append(text,btn);
    hud.appendChild(el);
  }
  const textEl=$('combatRestRefactorText');
  if(textEl)textEl.textContent=pill.text;
  el.hidden=false;
  restRefactorMounted=true;
}
function renderDefeatSettlementCard(){
  const show=state?.location==='world'&&Boolean(state?.combat?.defeated)&&!worldWorkshopOpen;
  if(!show&&!defeatCardMounted)return;
  const hud=$('worldHud');
  if(!hud)return;
  let card=$('defeatSettlementCard');
  if(!show){
    if(card)card.hidden=true;
    defeatCardMounted=false;
    defeatCardSig='';
    return;
  }
  const summary=buildDefeatSummary(state);
  if(!summary)return;
  const sig=JSON.stringify([summary.totalTaken,summary.melee,summary.projectile,summary.environment,summary.shieldBlocked,summary.topThreats,summary.retryPayload]);
  if(card&&!card.hidden&&defeatCardSig===sig)return;
  defeatCardSig=sig;
  if(!card){
    card=document.createElement('section');
    card.id='defeatSettlementCard';
    card.className='defeat-settlement-card';
    card.setAttribute('role','dialog');
    card.setAttribute('aria-label','阵亡结算与重构入口');
    hud.appendChild(card);
  }
  const title=document.createElement('h3');
  title.textContent='防线失守 · 战局复盘';
  const stats=document.createElement('p');
  stats.className='defeat-stats-line';
  stats.textContent=`本局累计承伤 ${summary.totalTaken}（近战 ${summary.melee} · 弹幕 ${summary.projectile} · 环境 ${summary.environment} · 护盾抵消 ${summary.shieldBlocked}）`;
  const threat=document.createElement('p');
  threat.className='defeat-threat-line';
  threat.textContent=summary.topThreats.length
    ?`主要威胁：${summary.topThreats.map(t=>`${t.name} ${t.damage} (${t.pct}%)`).join(' / ')}`
    :'主要威胁：暂无明确击杀来源记录';
  const actions=document.createElement('div');
  actions.className='defeat-settlement-actions';
  const dataBtn=document.createElement('button');
  dataBtn.type='button';
  dataBtn.textContent='查看实战数据';
  dataBtn.onclick=()=>openWorkshopTab('telemetry',{keepOpen:true});
  const refactorBtn=document.createElement('button');
  refactorBtn.type='button';
  refactorBtn.className='primary';
  refactorBtn.textContent='重构再战';
  refactorBtn.onclick=()=>jumpToRefactor(null,{retryAfterRefactor:true});
  const campBtn=document.createElement('button');
  campBtn.type='button';
  campBtn.textContent='返营休整';
  campBtn.onclick=()=>{clearInput();run(()=>post('camp'));};
  actions.append(dataBtn,refactorBtn,campBtn);
  card.replaceChildren(title,stats,threat,actions);
  card.hidden=false;
  defeatCardMounted=true;
}
function clearReadyForgeOffer(){
  if(readyForgeTimer!=null){clearTimeout(readyForgeTimer);readyForgeTimer=null;}
  readyForgeOffer=null;
  readyForgeMounted=false;
  readyForgeSig='';
  const strip=$('forgeReadyHudBar');
  if(strip)strip.hidden=true;
}
function buildReadyForgeDismissButton(startedAt){
  const closeBtn=document.createElement('button');
  closeBtn.type='button';
  closeBtn.className='forge-ready-dismiss';
  closeBtn.setAttribute('aria-label','收起热切提示');
  const svgNS='http://www.w3.org/2000/svg';
  const r=10.5,circ=2*Math.PI*r;
  const elapsed=Math.max(0,Math.min(READY_FORGE_AUTO_DISMISS_MS,performance.now()-(startedAt||performance.now())));
  const svg=document.createElementNS(svgNS,'svg');
  svg.setAttribute('class','forge-ready-ring');
  svg.setAttribute('viewBox','0 0 26 26');
  svg.setAttribute('aria-hidden','true');
  const track=document.createElementNS(svgNS,'circle');
  track.setAttribute('class','forge-ready-ring-track');
  track.setAttribute('cx','13');
  track.setAttribute('cy','13');
  track.setAttribute('r',String(r));
  const prog=document.createElementNS(svgNS,'circle');
  prog.setAttribute('class','forge-ready-ring-prog');
  prog.setAttribute('cx','13');
  prog.setAttribute('cy','13');
  prog.setAttribute('r',String(r));
  prog.setAttribute('transform','rotate(-90 13 13)');
  prog.style.strokeDasharray=`${circ.toFixed(4)}px`;
  prog.style.setProperty('--forge-ring-circ',`${circ.toFixed(4)}px`);
  prog.style.animationDuration=`${READY_FORGE_AUTO_DISMISS_MS}ms`;
  prog.style.animationDelay=`-${elapsed}ms`;
  const xMark=document.createElementNS(svgNS,'path');
  xMark.setAttribute('class','forge-ready-ring-x');
  xMark.setAttribute('d','M9.9 9.9L16.1 16.1M16.1 9.9L9.9 16.1');
  svg.append(track,prog,xMark);
  closeBtn.append(svg);
  closeBtn.onclick=()=>clearReadyForgeOffer();
  return closeBtn;
}
function renderReadyForgeHud(){
  if(!readyForgeOffer&&!readyForgeMounted)return;
  const hud=$('worldHud'),bar=$('magicBar');
  if(!hud||!bar)return;
  let strip=$('forgeReadyHudBar');
  const inWorld=state?.location==='world'&&!state?.combat?.defeated;
  if(!inWorld||!readyForgeOffer){
    if(readyForgeTimer!=null){clearTimeout(readyForgeTimer);readyForgeTimer=null;}
    if(strip)strip.hidden=true;
    readyForgeMounted=false;
    readyForgeSig='';
    return;
  }
  const slot=readyForgeOffer.slot||'q';
  const nextSig=`${readyForgeOffer.id||''}|${readyForgeOffer.name||''}|${slot}|${readyForgeOffer.jobId||''}|${readyForgeOffer.startedAt||0}`;
  if(strip&&!strip.hidden&&readyForgeSig===nextSig)return;
  readyForgeSig=nextSig;
  if(!strip){
    strip=document.createElement('div');
    strip.id='forgeReadyHudBar';
    strip.className='forge-ready-hud-bar';
    strip.setAttribute('role','status');
    bar.before(strip);
  }
  const label=document.createElement('span');
  label.textContent=`《${readyForgeOffer.name}》已就绪 · 点击热切至 [${slot.toUpperCase()}]`;
  const applyBtn=document.createElement('button');
  applyBtn.type='button';
  applyBtn.className='primary';
  applyBtn.textContent=`热切至 [${slot.toUpperCase()}]`;
  applyBtn.onclick=()=>{
    const offer=readyForgeOffer;
    clearReadyForgeOffer();
    if(offer?.jobId)void equipInWorkshop('research-adopt',{id:offer.id,name:offer.name},slot,offer.jobId);
    else if(offer?.id)void equipInWorkshop('equip',{id:offer.id,name:offer.name},slot);
  };
  const closeBtn=buildReadyForgeDismissButton(readyForgeOffer.startedAt);
  strip.hidden=false;
  readyForgeMounted=true;
  strip.replaceChildren(label,applyBtn,closeBtn);
}
function announceReadyForge(entry,opts={}){
  if(!entry?.name)return;
  const equipped=state?.profile?.equipped||{};
  const fallbackSlot=unlockedSlots(state?.profile||{})[0]||'q';
  const preferredSlot=opts.slot||ALL_SLOTS.find(s=>equipped[s]&&equipped[s]===opts.baseId)||ALL_SLOTS.find(s=>!equipped[s]&&unlockedSlots(state?.profile||{}).includes(s))||fallbackSlot;
  if(readyForgeTimer!=null){clearTimeout(readyForgeTimer);readyForgeTimer=null;}
  readyForgeOffer={id:entry.id,name:entry.name,slot:preferredSlot,jobId:opts.jobId||null,startedAt:performance.now()};
  readyForgeTimer=setTimeout(()=>{readyForgeTimer=null;clearReadyForgeOffer();},READY_FORGE_AUTO_DISMISS_MS);
  renderReadyForgeHud();
}
function openMagicWithOptions(options={}){
  clearInput();
  if(state?.location==='world'){
    if(worldWorkshopOpen&&!options?.keepOpen){closeWorldWorkshop();return;}
    if(!worldWorkshopOpen){
      const alreadyPaused=Boolean(state?.world?.tacticalPaused||state?.world?.paused||state?.combat?.tacticalPaused);
      worldWorkshopOpen=true;switchHubTab('workshop');updateCampPanelVisibility();
      renderRetryAfterRefactorBanner();
      renderRestRefactorPill();
      renderDefeatSettlementCard();
      if(!alreadyPaused){globalThis.__ashwoodPausedByWorkshop=true;if(typeof run==='function'&&typeof post==='function')void run(()=>post('pause',{paused:true}));}
      else globalThis.__ashwoodPausedByWorkshop=false;
    }else{
      switchHubTab('workshop');
    }
    $('closeWorldWorkshop')?.focus?.({preventScroll:true});
  }else switchHubTab('workshop');
}
globalThis.__ashwoodJumpToRefactor=jumpToRefactor;
globalThis.__ashwoodOpenWorkshopTab=openWorkshopTab;
globalThis.__ashwoodCloseWorldWorkshop=closeWorldWorkshop;
globalThis.__ashwoodAnnounceReadyForge=announceReadyForge;
globalThis.__ashwoodGetState=()=>state;
/** 委托工坊模块同步列表与当前装配栏。 */
function renderMagicList(){workshop.renderLibrary(state);}
/** 打开工坊并同步研究状态、修订对象与魔法库（世界内走 pausedByWorkshop 智能暂停）。 */
function openMagic(){
  clearInput();
  if(state?.location==='world'){
    if(worldWorkshopOpen){closeWorldWorkshop();return;}
    const alreadyPaused=Boolean(state?.world?.tacticalPaused||state?.world?.paused||state?.combat?.tacticalPaused);
    worldWorkshopOpen=true;switchHubTab('workshop');updateCampPanelVisibility();
    if(!alreadyPaused){globalThis.__ashwoodPausedByWorkshop=true;if(typeof run==='function'&&typeof post==='function')void run(()=>post('pause',{paused:true}));}
    else globalThis.__ashwoodPausedByWorkshop=false;
    $('closeWorldWorkshop')?.focus?.({preventScroll:true});
  }else switchHubTab('workshop');
}
$('newWorldBtn').onclick=()=>openCreate();
$('rollSeedBtn').onclick=()=>{$('worldSeedInput').value=randomSeed();};
$('createForm').addEventListener('submit',e=>{
  e.preventDefault();$('createSubmit').disabled=true;
  const traits=[...$('worldTraitsBox').querySelectorAll('[aria-pressed="true"]')].map(b=>b.dataset.trait);
  run(async()=>{try{
    const name=$('worldNameInput').value,seed=$('worldSeedInput').value,blueprintPrompt=$('worldBlueprintPrompt')?.value.trim() ?? '';
    await checkToyInputSafety([name,seed,blueprintPrompt].filter(Boolean).join(' '),{scene:'world_create'});
    await post('create',{id:currentCreate,name,seed,blueprintPrompt,worldModifiers:{traits}});
    $('createDialog').close();
  }finally{$('createSubmit').disabled=false;}});
});
$('cancelDeleteWorldBtn').onclick=()=>$('deleteWorldDialog').close();
$('confirmDeleteWorldBtn').onclick=()=>run(async()=>{
  const button=$('confirmDeleteWorldBtn'),dialog=$('deleteWorldDialog');
  button.disabled=true;
  try{await post('delete-world',{id:dialog.dataset.worldId});dialog.close();}
  finally{button.disabled=false;}
});
if($('forgeBlueprintBtn'))$('forgeBlueprintBtn').onclick=()=>run(async()=>{const prompt=$('raidBlueprintPrompt')?.value?.trim()||'';await post('forge-blueprint',{prompt});if($('raidBlueprintPrompt'))$('raidBlueprintPrompt').value='';});
/** 同步研究入口和进度胶囊，面板任务卡由工坊模块负责。 */
function updateResearch(){
  const j=state?.research,p=state?.profile,jobs=j?.jobs||[],runN=j?.runningCount||0,readyN=j?.readyCount||0,maxS=j?.maxSlots||3;
  // 后台造法新完成时在战斗 HUD 上方弹出一键热切条（关闭工坊不取消任务）
  for(const job of jobs){
    if(job?.status==='ready'&&job?.id&&!seenReadyJobIds.has(job.id)){
      seenReadyJobIds.add(job.id);
      if(state?.location==='world'&&!worldWorkshopOpen&&job.candidate?.name){
        announceReadyForge(job.candidate,{jobId:job.id,baseId:job.baseId||null});
      }
    }
  }
  // 顶部常驻研究进度胶囊
  const cap=$('researchCapsule');
  if(runN>0||readyN>0){
    cap.hidden=false;
    cap.textContent=[runN>0?`研发中 ${runN}/${maxS}`:'',readyN>0?`待装配 ${readyN}`:''].filter(Boolean).join(' · ');
  }else cap.hidden=true;

  if(isWorkshopVisible()&&p){
    $('workshopPoints').textContent=p.researchFree?'∞ (免耗)':p.researchPoints;
    $('workshopReserved').textContent=p.reservedPoints||0;
    $('workshopSlots').textContent=`${runN} / ${maxS}`;
    updateCostHint();
  }
  const latest=jobs.at(-1)||j;
  const activeJob=jobs.findLast(job=>['queued','running'].includes(job.status));
  const displayed=activeJob || latest;
  let statusText='';
  if(displayed && displayed.status!=='idle'){
    const name=displayed.status==='ready' && displayed.candidate ? displayed.candidate.name+'：' : '';
    statusText=name+(displayed.stage || '');
  }
  $('researchStatus').textContent=quotaHint && !activeJob && !runN ? quotaHint : statusText;
  const mode=$('researchMode').value,tier=p?.tier??0;
  const isPagesMode=typeof staticPagesMode!=='undefined'&&staticPagesMode;
  if((typeof toyMode!=='undefined'&&toyMode)||isPagesMode){
    $('researchStart').textContent=isPagesMode?'生成魔法':'AI 生成魔法';
    $('researchStart').disabled=false;
    $('researchCostHint').textContent='';
    /* TOY_STRIP_START */
    if(isPagesMode)$('researchCostHint').textContent='纯静态模式默认使用 0 Token 本地编译；若已启动本机 Ollama，可在下方探测连接后切换为本地模型造法。';
    /* TOY_STRIP_END */
    $('researchCancel').hidden=true;
    $('researchResume').hidden=true;
    if(isWorkshopVisible())workshop.renderJobs(state);
    return;
  }
  $('researchStart').disabled=!p||!canResearch(p,mode)||runN>=maxS;
  $('researchCancel').hidden=latest?.status!=='running';
  $('researchResume').hidden=!latest?.generationId||!['interrupted','failed','cancelled'].includes(latest.status);
  if(!isWorkshopVisible())return;
  workshop.renderJobs(state);
}

$('researchMode').onchange=()=>{
  const m=$('researchMode').value;
  if((m==='revise'||m==='reforge'||m==='fusion')&&!$('researchBase').value&&$('researchBase').options.length>1)$('researchBase').selectedIndex=1;
  if(m==='create'&&$('researchBase').value)$('researchBase').value='';
  updateCostHint();updateResearch();
};
$('researchBase').onchange=()=>{
  if($('researchBase').value&&$('researchMode').value==='create')$('researchMode').value='revise';
  if(!$('researchBase').value&&$('researchMode').value!=='create')$('researchMode').value='create';
  updateCostHint();updateResearch();
};
for (const button of document.querySelectorAll('#workshopGuide [data-example]')) {
  button.onclick = () => {
    $('researchRequest').value = button.dataset.example;
    $('researchRequest').focus();
  };
}
$('modelStats').ontoggle = async () => {
  if (toyMode || staticPagesMode || !$('modelStats').open) return;
  try {
    const response = await fetch('/api/model-stats');
    if (!response.ok) throw new Error('模型统计暂时不可用');
    const stats = await response.json();
    const chain = [], visited = new Set();
    let provider = stats.providers.find(item => item.id === stats.provider);
    while (provider && !visited.has(provider.id)) {
      visited.add(provider.id);
      chain.push(provider.name + (chain.length ? '' : ' · ' + stats.model));
      provider = stats.providers.find(item => item.id === provider.fallbackProvider);
    }
    $('modelRoute').textContent = chain.join(' → ');
    $('modelHistory').replaceChildren(...stats.statsByModel.map(item => {
      const row = document.createElement('p');
      row.textContent = `${item.provider} / ${item.model} · ${item.calls} 次 · 成功率 ${Math.round(item.successRate * 100)}% · 平均 ${Math.round(item.avgElapsedMs)} ms`;
      return row;
    }));
    if (!stats.statsByModel.length) $('modelHistory').textContent = '暂无调用记录';
  } catch {
    $('modelRoute').textContent = '模型统计暂时不可用';
    $('modelHistory').replaceChildren();
  }
};
$('applyTagsBtn').onclick=()=>{
  const tags=state?.profile?.inspirationTags||[],picked=tags.filter(t=>selectedTags.has(t.id));
  if(!compass.apply(picked))event('先选择源系、形态或战术灵感词条。');
};
async function postWorkshopJob(action,data){
  try { return await post(action,data,['research','research-resume'].includes(action)?getByokHeaders():undefined); }
  finally { if(workshopQuota)void refreshSessionStatus().catch(()=>{}); }
}
$('researchStart').onclick=()=>run(async()=>{
  if(typeof toyMode!=='undefined'&&toyMode){
    const btn=$('researchStart');
    btn.disabled=true;
    try{
      if(globalThis.__ashwoodWorkshopForge?.runToyAi){
        const lib=state?.library||[];
        const baseSpell=lib.find(s=>s.id===$('researchBase')?.value)||null;
        const secondarySpell=lib.find(s=>s.id===$('researchSecondary')?.value)||null;
        await globalThis.__ashwoodWorkshopForge.runToyAi($('researchRequest').value,{mode:$('researchMode').value,baseSpell,secondarySpell});
      }
    }finally{btn.disabled=false;}
    return;
  }
  if(staticPagesMode){
    const btn=$('researchStart');
    btn.disabled=true;
    try{
      if(globalThis.__ashwoodWorkshopForge?.runPagesForge)await globalThis.__ashwoodWorkshopForge.runPagesForge();
      else if(globalThis.__ashwoodWorkshopForge?.runOfflineTextCompile)await globalThis.__ashwoodWorkshopForge.runOfflineTextCompile();
    }finally{btn.disabled=false;}
    return;
  }
  await postWorkshopJob('research',{request:$('researchRequest').value,baseId:$('researchBase').value,secondaryId:$('researchSecondary')?.value,mode:$('researchMode').value,tags:[...selectedTags]});selectedTags.clear();renderInspirationTags();
});
$('researchCancel').onclick=()=>{const r=[...(state?.research?.jobs||[])].reverse().find(j=>j.status==='running');run(()=>post('research-cancel',{jobId:r?.id}));};
$('researchResume').onclick=()=>run(()=>postWorkshopJob('research-resume',{feedback:$('researchRequest').value}));
$('researchCapsule').onclick=openMagic;$('magicButton').onclick=openMagic;
$('closeWorldWorkshop').onclick=closeWorldWorkshop;
// 六槽按钮与键盘共用施法入口；触控也支持按住充能。
$('magicBar').replaceChildren(...ALL_SLOTS.map(slot=>{
  const btn=document.createElement('button');btn.type='button';btn.id=slot+'Skill';btn.textContent=slot.toUpperCase();
  btn.oncontextmenu=e=>{e.preventDefault();if(isTouchMode())return;if(state?.profile?.equipped?.[slot])unequipSlot(slot);};
  btn.onpointerdown=e=>{if(e.button!==0)return;e.preventDefault();btn.setPointerCapture(e.pointerId);beginCharge('button-'+slot,slot);};
  btn.onpointerup=e=>{if(e.button!==0)return;e.preventDefault();releaseCharge('button-'+slot);};
  btn.onpointercancel=()=>cancelCharge('button-'+slot);
  btn.onclick=e=>{if(e.detail===0)castSlot(slot);};return btn;
}));
for(const tab of document.querySelectorAll('[data-hub-tab]'))tab.onclick=()=>switchHubTab(tab.dataset.hubTab);
function renderInspectToggle(){
  const btn=$('inspectToggleButton');
  btn.textContent=inspectEnabled?'检视: 开 [G]':'检视: 关 [G]';
  btn.setAttribute('aria-pressed',String(inspectEnabled));
}
function toggleInspect(){
  inspectEnabled=!inspectEnabled;
  try{localStorage.setItem('ashwood.inspectEnabled',String(inspectEnabled));}catch{}
  if(!inspectEnabled)$('inspectTooltip').hidden=true;
  renderInspectToggle();
}
function togglePause(){
  if(!state?.world||state.combat?.defeated)return;
  clearInput();
  run(()=>post('pause',{paused:!state.world.tacticalPaused}));
}
$('inspectToggleButton').onclick=toggleInspect;
$('pauseButton').onclick=togglePause;
$('cancelCreate').onclick=()=>$('createDialog').close();$('helpButton').onclick=openHelp;
$('campButton').onclick=()=>{clearInput();run(()=>post('camp'));};$('activateButton').onclick=()=>run(()=>post('activate'));
$('saveButton').onclick=()=>run(async()=>{await post('save');event('已保存当前位置和世界修改。');});
$('diagnosticsButton').onclick=()=>{$('diagnostics').hidden=!$('diagnostics').hidden;$('diagnosticsButton').textContent=$('diagnostics').hidden?'展开运行信息':'收起运行信息';if(!$('diagnostics').hidden)updateDiagnostics();};
/** 长按先进入充能，再在过载阈值高亮；释放或取消清除两个定时器。 */
function beginCharge(key,slot){
  if(chargeKeys.has(key)||!state?.world||state.world.paused||modal()||!unlockedSlots(state.profile).includes(slot))return;
  movement.beginInput();
  const charge={slot,start:performance.now()};
  charge.timer=setTimeout(()=>{event('星图共鸣充能中…');$(slot+'Skill')?.classList.add('is-charging');},120);
  charge.readyTimer=setTimeout(()=>{event('✦ 星图共鸣充能完成！松开释放过载魔法');$(slot+'Skill')?.classList.remove('is-charging');$(slot+'Skill')?.classList.add('is-overcharged-ready');},550);
  chargeKeys.set(key,charge);
}
/** 取消单个充能，不产生施法。 */
function cancelCharge(key){
  const charge=chargeKeys.get(key);if(!charge)return;
  clearTimeout(charge.timer);clearTimeout(charge.readyTimer);chargeKeys.delete(key);
  const button=$(charge.slot+'Skill');button?.classList.remove('is-charging','is-overcharged-ready');
}
/** 根据实际按住时长选择瞬发或星图过载。 */
function releaseCharge(key){const charge=chargeKeys.get(key);if(!charge)return;cancelCharge(key);castSlot(charge.slot,performance.now()-charge.start>=550);}
function handleInputAction(action,data){
  switch(action){
    case 'toggle-pause':togglePause();break;
    case 'toggle-inspect':toggleInspect();break;
    case 'charge':beginCharge(data.key,data.slot);break;
    case 'release':releaseCharge(data.key);break;
    case 'cancel-charge':cancelCharge(data.key);break;
    case 'close-workshop':closeWorldWorkshop();break;
    case 'workshop':openMagic();break;
    case 'telemetry':toggleTelemetryView();break;
    case 'help':openHelp();break;
    case 'clear':clearInput();break;
    case 'activate':run(()=>post('activate'));break;
    case 'camp':clearInput();run(()=>post('camp'));break;
    case 'reset-camera':scene.zoom=1;scene.projection();break;
    case 'zoom':scene.changeZoom(data);break;
    case 'dash':if(typeof triggerLocalDash==='function')triggerLocalDash(data);break;
    case 'attack':{
      const point=data?.worldSpace?data:(data?scene.ground(data.x,data.y):null);
      if(point&&typeof triggerPredictedSlash==='function')triggerPredictedSlash(point);
      if(point&&Math.abs((point.z??0)-(state.world.z??0))>=2&&!state.combat?.player?.enchant&&(state.combat?.player?.comboStep||0)!==2)event(`目标位于${floorOf(point.z)>floorOf(state.world.z)?'二层高处 (2F ↑)':'地下低处 (B1 ↓)'}，普通平砍无法触及，请走楼梯或施放跨层术式`);
      if(point)run(()=>postControlled('attack',point));break;
    }
  }
}
window.addEventListener('pagehide', () => {
  const payload = JSON.stringify({ movement: movement.packet(), paused: true });
  navigator.sendBeacon?.('/api/input', typeof Blob === 'function' ? new Blob([payload], { type: 'application/json' }) : payload);
  sendSaveBeacon();
});
let lastSaveBeaconAt = -Infinity;
function sendSaveBeacon() {
  const now = Date.now();
  const body = typeof Blob === 'function' ? new Blob(['{}'], { type: 'application/json' }) : '{}';
  if (now - lastSaveBeaconAt >= 1000 && navigator.sendBeacon?.('/api/save', body)) lastSaveBeaconAt = now;
}
globalThis.document?.addEventListener?.('visibilitychange', () => {
  if (document.hidden && state?.location === 'world') sendSaveBeacon();
});
/** 渲染与本地移动预测主循环：按键后立即按同套空间碰撞步进，并避免无变化时重建浮标 DOM。 */
function frame(now){
  const dt=Math.min(.25,Math.max(0,(now-lastFrame)/1000));lastFrame=Math.max(now,lastFrame);
  if(connection.connected&&state?.location==='world'&&state.world&&state.space&&!state.world.paused&&!modal()&&!state.combat?.defeated){
    const a=axes();
    const sliding=movement.position.dashUntil>movement.time||movement.position.lungeUntil>movement.time;
    movement.advance(a,dt);
    renderDashHud();
    if(a.x||a.y||sliding){
      scene.info=floorInfo(state.space,state.world);
      const w=state.world,meta=floorMeta(floorOf(w.z));
      const posEl=$('position'),nextPos=`高度 ${w.z.toFixed(1)} m · ${w.x.toFixed(1)} / ${w.y.toFixed(1)}`;
      if(posEl.textContent!==nextPos)posEl.textContent=nextPos;
      const badgeEl=$('floorBadge'),nextBadge=floorBadgeText(w);
      if(badgeEl.textContent!==nextBadge)badgeEl.textContent=nextBadge;
      if(badgeEl.style.background!==meta.css)badgeEl.style.background=meta.css;
      updateFloorStack();
    }
  }
  const pointerOrTouchAim=isTouchMode()&&!input.pointer&&state?.world
    ?{touchAim:true,target:input.getVirtualTarget?.()??findSmartTarget(state,movement.position||state.world,{maxRange:9.5}),moveAxes:input.axes(),attacking:Boolean(input.attack)}
    :input.pointer;
  scene.render(now,pointerOrTouchAim);
  if(state?.world){
    const t=scene.aimed,b=scene.blockedAim,level=floorOf(state.world.z);
    const dz=(t?.z??0)-(state.world.z??0);
    const nextTargetText=t?.name?`${t.name} · ${floorMeta(floorOf(t.z??0)).code} ${floorMeta(floorOf(t.z??0)).name}${Math.abs(dz)>=2?`${dz>0?' ↑':' ↓'} (高差 ${dz>0?'+':''}${dz.toFixed(1)}m)`:''}${t.hp?` · ${Math.ceil(t.hp)} 生命`:''}`:!t&&b?`视线被${b.reason}阻挡`:'';
    if(nextTargetText!==lastTargetText)lastTargetText=nextTargetText;
    syncTargetInfo(t,lastTargetText);
    const enemyItems=[];
    const touchBadges=isTouchMode();
    for(const {g,e} of scene.dynamic.values()){
      if(!g.visible||!(e.hp>0)||floorOf(e.z??0)!==level)continue;
      const rank=enemyRank(e);
      const stolen=Array.isArray(e.sampledSpells)?e.sampledSpells.filter(s=>s?.name):[];
      if(!rank||rank==='normal'&&!e.ward&&!e.spellAffixes?.length&&!e.squadRoleLabel&&!e.nativePrimitive?.label&&!stolen.length)continue;
      const labels=[];
      if(rank==='boss')labels.push(e.kind==='defector'?'☠ 宿敌':'👑 首领');
      if(rank==='elite')labels.push('👑 精锐');
      if(e.ward)labels.push(({magic:'🛡 源能甲',overcharge:'🛡 过载甲','fall-or-resonance':'🛡 风旋甲'})[e.ward]);
      if(e.squadRoleLabel)labels.push(e.squadRoleLabel);
      if(e.nativePrimitive?.label)labels.push('◆ '+e.nativePrimitive.label);
      for(const id of e.spellAffixes||[])if(AFFIX_CATALOG[id])labels.push(AFFIX_CATALOG[id].name);
      if(stolen.length)labels.push('窃取 '+stolen[0].name+(stolen.length>1?' +'+(stolen.length-1):''));
      const rawLabels=labels.filter(Boolean);
      const badgeText=touchBadges?(()=>{const capped=capTargetIntelChips(rawLabels,2);return capped.visible.join(' · ')+(capped.overflow>0?` +${capped.overflow}`:'');})():rawLabels.join(' · ');
      const point=scene.project(e.x,e.y,(e.z??0)+2.35*g.scale.y);
      enemyItems.push({text:badgeText,x:Math.round(point.x),y:Math.round(point.y),css:rank==='boss'?'#e7b2ff':'#ffe19b'});
    }
    const badgeSig=JSON.stringify(enemyItems);
    if(badgeSig!==enemyBadgeSignature){syncLabels($('enemyBadges'),enemyItems);enemyBadgeSignature=badgeSig;}
    const routeItems=[];
    for(const mark of scene.labels){if(Math.abs(mark.z-level)>.1)continue;const xy=scene.project(mark.x,mark.y,mark.z+.1);routeItems.push({text:mark.text,x:Math.round(xy.x),y:Math.round(xy.y)});}
    const routeSig=JSON.stringify(routeItems);
    if(routeSig!==routeLabelSignature){
      routeLabelSignature=routeSig;
      syncLabels($('routeLabels'),routeItems);
    }
    // 其他楼层的可见目标挂 ↑/↓ 标记，颜色取目标所在楼层；仅签名变化时更新 DOM。
    const floorItems=scene.otherFloorTargets().map(o=>{const m=floorMeta(o.level);return{text:`${o.up?'↑':'↓'} ${m.code}`,css:m.css,x:Math.round(o.screen.x),y:Math.round(o.screen.y)};});
    const floorSig=JSON.stringify(floorItems);
    if(floorSig!==floorLabelSignature){
      floorLabelSignature=floorSig;
      syncLabels($('floorLabels'),floorItems);
    }
  }
  if(now-messageAt>7000)$('event').textContent='';
  requestAnimationFrame(frame);
}
requestAnimationFrame(frame);
await poll();setInterval(poll,55);setInterval(sendInput,50);
// Read-only diagnostics for acceptance measurements; no movement or world-mutation shortcuts.
window.layersDiagnostics=()=>({...scene.diagnostics(),stats:state?.stats,world:state?.world,profile:state?.profile});


// Batch A browser enhancements; keep the existing headless-test slices untouched.
void Promise.all([import('./models.mjs'),import('./model-loader.mjs')]).then(([{registerModelEnhancer},{createModelEnhancer}])=>{
  const enhance=createModelEnhancer({onHeroReady:(hero,cloneVisual)=>{if(hero===scene.hero)scene.rebuildHeroGhost(cloneVisual);}});
  registerModelEnhancer(enhance);
  let nextCheck=0;
  /** 收到快照后低频检查仍存活的实体，成功挂载的槽位由加载器直接跳过。 */
  retrySceneModels=()=>{
    const now=performance.now();
    if(now<nextCheck)return;
    nextCheck=now+2000;
    enhance(scene.hero,{kind:'hero',bodyRoot:scene.hero.userData.bodyRoot});
    for(const {g,e} of scene.dynamic.values())enhance(g,{kind:g.userData.visualSlot,entity:e,bodyRoot:g.userData.bodyRoot});
  };
  retrySceneModels();
}).catch(()=>{});

const sessionPanel=$('sessionPanel');
function renderPublicConfig(config){
  if(config.enableReview===false)$('reviewLink').hidden=true;
  if(config.siteNotice){
    const banner=$('siteNoticeBanner');
    banner.textContent=config.siteNotice;
    banner.hidden=false;
  }
  /* TOY_STRIP_START */
  for(const [number,url,isMps] of [[config.icpNumber,config.icpUrl,false],[config.mpsNumber,config.mpsUrl,true]]){
    if(!number || !/^https:\/\//i.test(url))continue;
    const link=document.createElement('a');
    link.href=url;link.textContent=number;link.target='_blank';link.rel='noopener noreferrer';
    if(isMps){
      link.className='footer-mps-link';
      const badge=document.createElement('img');
      badge.className='footer-mps-badge';
      badge.src='/assets/mps-beian-badge.png';
      badge.alt='';badge.width=14;badge.height=15;
      badge.setAttribute('aria-hidden','true');
      link.insertBefore(badge,link.firstChild);
    }
    document.querySelector('footer').append(link);
  }
  /* TOY_STRIP_END */
}
function renderWorkshopQuota(){
  if(!workshopQuota)return;
  const {vip,freeRemaining,freeAIQuota,dailyBudgetExhausted}=workshopQuota;
  const line=$('researchQuotaLine');
  line.hidden=false;
  if(vip)line.textContent='VIP 通行已启用';
  else if(dailyBudgetExhausted)line.textContent='今日全站免费算力池已耗尽';
  else line.textContent=freeRemaining==null?'本站免费造法次数不限':`本站免费造法余量：${freeRemaining} / ${freeAIQuota} 次`;
  const exhausted=!vip && !Object.keys(getByokHeaders()).length && (dailyBudgetExhausted || freeRemaining===0);
  $('researchQuotaGuide').hidden=!exhausted;
  quotaHint=exhausted?(dailyBudgetExhausted?'今日全站免费算力已用完':'你的免费造法次数已用尽')+'。可展开下方「自带模型网关 (BYOK)」继续造法，或导入法术口令直接体验。':'';
  updateResearch();
}
function focusWorkshopField(id){
  const field=$(id);
  field?.scrollIntoView({block:'center'});
  field?.focus({preventScroll:true});
}
$('quotaOpenByok').onclick=()=>{ $('byokPanel').open=true; focusWorkshopField('byokBaseUrl'); };
$('quotaOpenShare').onclick=()=>{ $('workshopLibraryTab')?.click(); focusWorkshopField('shareCodeInput'); };
let sessionBusy=false,sessionTokenCount=0;
function syncSessionControls(){
  for(const control of sessionPanel.querySelectorAll('button,input,select'))control.disabled=sessionBusy&&control.id!=='sessionExportCode';
  $('sessionRevoke').disabled=sessionBusy||!$('sessionExportCode').value;
  $('sessionRevokeAll').disabled=sessionBusy||sessionTokenCount===0;
  sessionPanel.setAttribute('aria-busy',String(sessionBusy));
}
async function refreshSessionStatus(){
  if(toyMode)return;
  const response=await fetch('/api/session/status',{cache:'no-store',signal:signalTimeout(2500)});
  if(response.status===404){sessionPanel.hidden=true;return;}
  if(!response.ok)throw new Error('会话状态暂不可用');
  const value=await response.json();
  if(value?.multiuser===false){sessionPanel.hidden=true;return;}
  sessionPanel.hidden=false;sessionTokenCount=value.exportTokens||0;
  if(Object.hasOwn(value,'freeRemaining')){workshopQuota=value;renderWorkshopQuota();}
  $('sessionStatus').textContent=`${value.ephemeral?'访客沙盒':'独立存档'} · ${value.vip?'VIP 已启用':`AI 配额 ${value.quotaUsed||0} / ${value.freeAIQuota??0}`} · 有效导出码 ${sessionTokenCount}`;
  syncSessionControls();
}
async function sessionAction(action){
  if(sessionBusy)return;
  sessionBusy=true;syncSessionControls();$('sessionFeedback').textContent='处理中…';
  try{await action();}
  catch(error){$('sessionFeedback').textContent=error.message||'请求未完成，请重试';}
  finally{sessionBusy=false;syncSessionControls();}
}
$('sessionExport').addEventListener('click',()=>sessionAction(async()=>{
  const {exportCode}=await post('session/export');
  $('sessionExportCode').value=exportCode;$('sessionExportResult').hidden=false;
  $('sessionFeedback').textContent='导出码已生成，请复制保存。';
  await refreshSessionStatus();
}));
$('sessionCopy').addEventListener('click',()=>sessionAction(async()=>{
  try{await navigator.clipboard.writeText($('sessionExportCode').value);$('sessionFeedback').textContent='已复制导出码。';}
  catch{$('sessionExportCode').focus();$('sessionExportCode').select();$('sessionFeedback').textContent='请手动复制已选中的导出码。';}
}));
async function revokeSessionCode(all){
  await post('session/revoke-export',all?{}:{exportCode:$('sessionExportCode').value});
  $('sessionExportCode').value='';$('sessionExportResult').hidden=true;
  $('sessionFeedback').textContent=all?'全部导出码已吊销。':'当前导出码已吊销。';
  await refreshSessionStatus();
}
$('sessionRevoke').addEventListener('click',()=>sessionAction(()=>revokeSessionCode(false)));
$('sessionRevokeAll').addEventListener('click',()=>sessionAction(()=>revokeSessionCode(true)));
$('sessionSwitchKind').addEventListener('change',()=>{
  $('sessionSwitchCode').minLength=$('sessionSwitchKind').value==='roomCode'?12:1;
  $('sessionSwitchCode').removeAttribute('aria-invalid');
});
$('sessionSwitchForm').addEventListener('submit',e=>{
  e.preventDefault();
  const kind=$('sessionSwitchKind').value,code=$('sessionSwitchCode').value.trim();
  if(!code||(kind==='roomCode'&&code.length<12)){
    $('sessionSwitchCode').setAttribute('aria-invalid','true');$('sessionSwitchCode').focus();
    $('sessionFeedback').textContent=kind==='roomCode'?'房间码至少需要 12 位。':'请输入导出码。';return;
  }
  void sessionAction(async()=>{
    clearInput();await post('session/switch',{[kind]:code});
    $('sessionExportCode').value='';$('sessionSwitchCode').value='';
    await refreshSessionStatus().catch(()=>{});
    // Reset connection epochs and predictions together for the newly selected save.
    window.location.reload();
  });
});
$('sessionVipForm').addEventListener('submit',e=>{
  e.preventDefault();const code=$('sessionVipCode').value.trim();if(!code)return;
  void sessionAction(async()=>{
    await post('session/vip',{code});$('sessionVipCode').value='';
    await refreshSessionStatus();$('sessionFeedback').textContent='VIP 通行码已生效。';
  });
});
void refreshSessionStatus().catch(()=>{});

// Optional snapshot fields can be supplied by the evolution and nemesis batches.
const batchUpdate=scene.update.bind(scene);
let batchNoticeTimer,batchNoticeWorld;
const seenBatchNotices=new Set();
async function revertStation(stationId){
  if(!stationId)return;
  await run(async()=>{
    await post('station-revert',{stationId});
    clearTimeout(batchNoticeTimer);
    $('batchNotice').hidden=true;
    event('已将维护站协议退回内置 v1。');
  });
}
scene.update=function(snapshot){
  const result=batchUpdate(snapshot),worldId=snapshot.world?.id;
  const panel=$('stationProtocols');
  if(worldId!==batchNoticeWorld){
    batchNoticeWorld=worldId;seenBatchNotices.clear();clearTimeout(batchNoticeTimer);$('batchNotice').hidden=true;
    if(panel){panel.hidden=true;panel.dataset.sig='';panel.replaceChildren();}
  }
  if(!worldId){
    if(panel){panel.hidden=true;}
    return result;
  }
  for(const [items,duration] of [[snapshot.evolution?.notifications,6000],[snapshot.nemesis?.intelCards,4500]]){
    if(!Array.isArray(items))continue;
    for(const notice of items){
      if(!notice?.id||typeof notice.text!=='string'||seenBatchNotices.has(notice.id))continue;
      seenBatchNotices.add(notice.id);
      const box=$('batchNotice'),textEl=document.createElement('div');
      textEl.className='batch-notice-text';textEl.textContent=notice.text;
      box.replaceChildren(textEl);
      if(notice.stationId&&notice.version===2){
        const btn=document.createElement('button');
        btn.type='button';btn.className='batch-notice-revert';btn.textContent='一键回退 v1';
        btn.onclick=()=>{btn.disabled=true;void revertStation(notice.stationId).finally(()=>{btn.disabled=false;});};
        box.append(btn);
      }
      box.hidden=false;
      clearTimeout(batchNoticeTimer);batchNoticeTimer=setTimeout(()=>{box.hidden=true;},duration);
    }
  }
  if(panel){
    const v2Stations=(snapshot.combat?.props||[]).filter(prop=>prop?.kind==='beacon'&&prop.active&&prop.stationEvolution?.version===2);
    const sig=v2Stations.map(s=>`${s.id}:${s.stationEvolution.version}`).join(',');
    if(!v2Stations.length||modal()){
      panel.hidden=true;
      if(!v2Stations.length&&panel.dataset.sig){panel.dataset.sig='';panel.replaceChildren();}
    }else{
      panel.hidden=false;
      if(panel.dataset.sig!==sig){
        panel.dataset.sig=sig;
        panel.replaceChildren(...v2Stations.map(station=>{
          const row=document.createElement('div');row.className='station-protocol-row';
          const label=document.createElement('span');label.textContent=`${station.name||'维护站'} · v2`;
          const btn=document.createElement('button');btn.type='button';btn.className='station-revert-btn';
          btn.dataset.stationRevert=station.id;btn.textContent='一键回退 v1';
          btn.onclick=()=>{btn.disabled=true;void revertStation(station.id).finally(()=>{btn.disabled=false;});};
          row.append(label,btn);return row;
        }));
      }
    }
  }
  return result;
};

const RELIC_RARITY_LABELS = { common: '普通', rare: '稀有', legendary: '传说', epic: '史诗' };
const RELIC_SCHOOL_LABELS = {};
let lastGallerySig = '';
const ELEMENT_MOD_LABELS = { fire: '炽焰', ice: '寒霜', lightning: '雷弧', wind: '疾风', plant: '森灵', space: '星隙', shadow: '暗影' };
const ENCOUNTER_KIND_LABELS = { hold: '微光充能协防', 'prism-seal': '机关破盾阵列', defector: '宿敌驻守拦截' };
let snoozedRelicChoiceId = null;
let lastRelicArmorySig = '';
let lastRelicDialogSig = '';
let lastEncounterHudSig = '';
const relicDialogEl = $('relicDialog');
if (relicDialogEl && !dialogs.includes(relicDialogEl)) dialogs.push(relicDialogEl);

function formatStaticModifierBrief(mods) {
  const parts = [];
  if (!mods) return parts.join(' · ');
  if (mods.maxHpBonus) parts.push(`生命上限 +${mods.maxHpBonus}`);
  if (mods.maxManaBonus) parts.push(`魔力上限 +${mods.maxManaBonus}`);
  if (mods.shieldCapBonus) parts.push(`护盾上限 +${mods.shieldCapBonus}`);
  if (mods.cooldownScale && mods.cooldownScale !== 1) parts.push(`冷却 ${Math.round(mods.cooldownScale * 100)}%`);
  if (mods.areaScale && mods.areaScale !== 1) parts.push(`范围 ${Math.round(mods.areaScale * 100)}%`);
  if (mods.manaRegenScale && mods.manaRegenScale !== 1) parts.push(`回蓝 ${Math.round(mods.manaRegenScale * 100)}%`);
  if (mods.moveSpeedScale && mods.moveSpeedScale !== 1) parts.push(`移速 ${Math.round(mods.moveSpeedScale * 100)}%`);
  for (const [el, mult] of Object.entries(mods.elementDamageMult || {})) {
    if (mult && mult !== 1) parts.push(`${ELEMENT_MOD_LABELS[el] || el}伤害 ${Math.round(mult * 100)}%`);
  }
  return parts.join(' · ');
}

function openPendingRelicModal(force = false) {
  const pending = state?.profile?.relics?.pendingChoices || [];
  if (!pending.length || !relicDialogEl) return;
  const choice = pending[0];
  if (!force && snoozedRelicChoiceId === choice.choiceId) return;
  if (force) snoozedRelicChoiceId = null;
  renderRelicDialogContent(choice, state?.profile?.relics?.owned || []);
  if (!relicDialogEl.open) {
    clearInput();
    relicDialogEl.showModal();
  }
}

function relicElement(tag, text, className) {
  const el = document.createElement(tag);
  el.textContent = text;
  if (className) el.className = className;
  return el;
}

function relicCard(relic, collected = true, equipped = false) {
  const card = document.createElement('article');
  card.className = 'relic-card' + (collected ? '' : ' uncollected') + (equipped ? ' equipped' : '');
  card.dataset.rarity = relic.rarity;
  card.dataset.school = relic.school;
  const top = document.createElement('div');
  top.className = 'relic-card-top';
  top.append(relicElement('strong', relic.name), relicElement('span', RELIC_RARITY_LABELS[relic.rarity], 'relic-rarity'));
  const school = RELIC_SCHOOL_LABELS[relic.school] ?? '';
  card.append(top, relicElement('small', school + (equipped ? ' · 当前已装配' : '')));
  card.append(relicElement('p', collected ? relic.description : '尚未收集 · 探索遗迹或开启挑战宝箱可获得。'));
  if (collected && relic.special) {
    const special = relicElement('div', '', 'relic-special');
    special.append(relicElement('strong', '传说特效 · ' + relic.special.label), relicElement('p', relic.special.summary));
    card.append(special);
  }
  return card;
}

function renderRelicDialogContent(choice, owned) {
  const sig = JSON.stringify([choice.choiceId, owned.map(r => r.id)]);
  if (lastRelicDialogSig === sig) return;
  lastRelicDialogSig = sig;
  $('relicDialogTitle').textContent = '战术圣物三选一';
  $('relicDialogSub').textContent = '选择一件圣物。有空槽时自动装配。';
  const ownedIds = new Set(owned.map(r => r.id));
  $('relicChoiceCards').replaceChildren(...choice.options.map(opt => {
    const card = relicCard(opt);
    card.classList.add('relic-choice-card');
    const duplicate = ownedIds.has(opt.id);
    const btn = relicElement('button', duplicate ? '重铸 · 研究点 +8，残骸 +14' : '收入圣物');
    btn.type = 'button';
    btn.onclick = () => {
      btn.disabled = true;
      run(async () => {
        const result = await post('relic-choose', { choiceId: choice.choiceId, relicId: opt.id, autoEquip: true });
        snoozedRelicChoiceId = null;
        relicDialogEl.close();
        if (result.duplicateCompensation) {
          const { rp, salvage } = result.duplicateCompensation;
          event(`已重铸「${opt.name}」，研究点 +${rp}，残骸 +${salvage}。`);
        }
      }).finally(() => { btn.disabled = false; });
    };
    card.append(btn);
    return card;
  }));
}

function renderRelicGallery(snapshot, milestone) {
  const catalog = snapshot.relicCatalog;
  if (!catalog) return;
  const { owned, equipped } = snapshot.profile.relics;
  const filter = $('codexRelicsFilter');
  if (!filter.options.length) {
    filter.add(new Option('全部圣物', 'all'));
    for (const [key, label] of Object.entries(RELIC_SCHOOL_LABELS)) filter.add(new Option(label, key));
    for (const key of Object.keys(catalog.rarities)) filter.add(new Option('仅看' + RELIC_RARITY_LABELS[key], key));
    filter.onchange = () => syncRelicArmory(state);
  }
  const sig = JSON.stringify([owned.map(r => r.id), equipped, filter.value]);
  if (sig === lastGallerySig) return;
  lastGallerySig = sig;
  const total = catalog.items.length;
  const progress = document.createElement('progress');
  progress.max = total; progress.value = owned.length;
  progress.setAttribute('aria-label', '圣物收集进度');
  $('codexRelicsProgress').replaceChildren(relicElement('strong', `已收集 ${owned.length} / ${total} 件`), progress, relicElement('small', milestone));
  const ownedIds = new Set(owned.map(r => r.id));
  $('codexRelics').replaceChildren(...catalog.items
    .filter(r => filter.value === 'all' || [r.school, r.rarity].includes(filter.value))
    .map(r => relicCard(r, ownedIds.has(r.id), equipped.includes(r.id))));
}

function syncRelicArmory(snapshot) {
  const profile = snapshot?.profile;
  if (!profile?.relics) return;
  const { owned, equipped, pendingChoices: pending } = profile.relics;
  const limit = profile.maxEquippedRelics ?? 3;
  const unlock = snapshot.relicCatalog?.unlockCount ?? 24;
  const total = profile.relicCatalogCount ?? 36;
  const milestone = limit >= 4 ? '第 4 圣物槽已解锁' : `再收集 ${unlock - owned.length} 件解锁第 4 槽`;
  if (snapshot.relicCatalog && !Object.keys(RELIC_SCHOOL_LABELS).length)
    for (const [key, school] of Object.entries(snapshot.relicCatalog.schools)) RELIC_SCHOOL_LABELS[key] = school.name;
  renderRelicGallery(snapshot, milestone);
  const capsule = $('relicChoiceCapsule'), openBtn = $('openPendingRelicBtn');
  capsule.hidden = openBtn.hidden = !pending.length;
  if (pending.length) capsule.textContent = openBtn.textContent = `待选圣物 (${pending.length})`;
  const mods = profile.staticModifiers;
  const sig = JSON.stringify([owned.map(r => r.id), equipped, mods, limit]);
  if (sig !== lastRelicArmorySig) {
    lastRelicArmorySig = sig;
    const brief = formatStaticModifierBrief(mods);
    $('relicEquippedHint').textContent = `已装配 ${equipped.length} / ${limit} 件 · 已收集 ${owned.length} / ${total} 件 · ${milestone}`;
    $('relicModifierBrief').textContent = brief;
    const cards = owned.map(r => {
      const active = equipped.includes(r.id);
      const card = relicCard(r, true, active);
      const btn = relicElement('button', active ? '卸下' : '装备', active ? 'quiet' : '');
      btn.type = 'button'; btn.disabled = !active && equipped.length >= limit;
      btn.onclick = () => {
        btn.disabled = true;
        run(() => post('relic-equip', { relicId: r.id, equip: !active })).finally(() => {
          btn.disabled = !active && (state?.profile?.relics.equipped.length ?? 0) >= limit;
        });
      };
      card.append(btn);
      return card;
    });
    $('relicGrid').replaceChildren(...(cards.length ? cards : [relicElement('p', '点亮遗迹核心或击破挑战宝箱，领取第一件战术圣物。', 'note')]));
  }
  const status = snapshot.combat?.player?.relicStatus;
  const charges = [];
  if (status?.instantOverchargeReady != null) charges.push(status.instantOverchargeReady ? '蓄核已充满' : '蓄核充能中');
  if (status?.aegisRemaining != null) charges.push(status.aegisRemaining > 0 ? `绝境锁血 · ${Math.ceil(status.aegisRemaining)} 秒` : '绝境锁血就绪');
  $('relicCombatHint').hidden = !charges.length;
  $('relicCombatHint').textContent = charges.join(' · ');
  if (!pending.length) {
    snoozedRelicChoiceId = null;
    lastRelicDialogSig = '';
    if (relicDialogEl?.open) relicDialogEl.close();
  } else {
    const activeChoice = pending[0];
    if (relicDialogEl?.open) renderRelicDialogContent(activeChoice, owned);
    else if (snapshot?.location === 'world' && snoozedRelicChoiceId !== activeChoice.choiceId && !modal()) {
      openPendingRelicModal(false);
    }
  }
}

function formatEncounterHudText(snapshot) {
  const w = snapshot?.world;
  if (snapshot?.location !== 'world' || !w) return '';
  const beacons = (snapshot.combat?.props || []).filter(p => p?.kind === 'beacon');
  const activeCore = beacons.find(b => !b.active && b.encounter?.state === 'active');
  if (activeCore?.encounter) {
    const enc = activeCore.encounter;
    if (enc.kind === 'hold') return `【${ENCOUNTER_KIND_LABELS.hold}】充能 ${Math.floor(enc.progress || 0)} / ${enc.duration || 30} 秒（保持在核心 7.5 米内）`;
    if (enc.kind === 'prism-seal') return `【${ENCOUNTER_KIND_LABELS['prism-seal']}】剩余 ${enc.remainingSeals ?? 2} 座符文封印晶柱未击破`;
    return formatTouchEvent(`【${ENCOUNTER_KIND_LABELS.defector}】击败「遗址流亡术士」后按 F 点亮核心`);
  }
  const nearLocked = beacons.find(b => !b.active && b.lockedBy && Math.hypot(b.x - w.x, b.y - w.y) <= 9 && Math.abs((b.z ?? 0) - (w.z ?? 0)) < 2.2
    && !(snapshot.combat?.props || []).some(p => p.id === b.lockedBy && p.active));
  if (nearLocked) return '遗迹核心已被封印：先在同遗迹「古木重力压板」施放植物图腾解封';
  const nearPending = beacons.find(b => !b.active && b.encounter?.state === 'pending' && Math.hypot(b.x - w.x, b.y - w.y) <= 8 && Math.abs((b.z ?? 0) - (w.z ?? 0)) < 2.2);
  if (nearPending) return formatTouchEvent(`靠近核心按 F 启动【${ENCOUNTER_KIND_LABELS[nearPending.encounter.kind] || '核心遭遇'}】`);
  return '';
}

function syncEncounterHud(snapshot) {
  const hud = $('encounterHud');
  if (!hud) return;
  const text = formatEncounterHudText(snapshot);
  if (text === lastEncounterHudSig) return;
  lastEncounterHudSig = text;
  if (!text) {
    hud.hidden = true;
    hud.textContent = '';
  } else {
    hud.hidden = false;
    hud.textContent = text;
  }
}

if ($('relicChoiceCapsule')) $('relicChoiceCapsule').onclick = () => openPendingRelicModal(true);
if ($('openPendingRelicBtn')) $('openPendingRelicBtn').onclick = () => openPendingRelicModal(true);
if ($('closeRelicDialog')) $('closeRelicDialog').onclick = () => {
  const first = state?.profile?.relics?.pendingChoices?.[0];
  if (first) snoozedRelicChoiceId = first.choiceId;
  relicDialogEl?.close();
};
relicDialogEl?.addEventListener('cancel', () => {
  const first = state?.profile?.relics?.pendingChoices?.[0];
  if (first) snoozedRelicChoiceId = first.choiceId;
});

const wave35BaseUpdate = scene.update.bind(scene);
scene.update = function wave35SceneUpdate(snapshot) {
  const result = wave35BaseUpdate(snapshot);
  syncRelicArmory(snapshot);
  syncEncounterHud(snapshot);
  return result;
};

function triggerLocalDash(axesDir){
  const p=movement.position;
  if(!connection.connected||!p||state?.world?.paused||modal()||state.combat?.defeated)return;
  if(p.fall||p.lift||movement.time+1e-9<(p.dashUntil||0)-0.04||
    (p.dashCharges===0&&p.dashRechargeAt>movement.combatTime))return;
  let dx=axesDir.x,dy=axesDir.y;
  if(!dx&&!dy){
    const target=input.getVirtualTarget?.()??(input.pointer&&scene.ground(input.pointer.x,input.pointer.y));
    dx=target?target.x-p.x:0;dy=target?target.y-p.y:0;
    if(!Math.hypot(dx,dy)){dx=p.aimX??1;dy=p.aimY??0;}
  }
  const length=Math.hypot(dx,dy)||1;dx/=length;dy/=length;
  movement.beginInput();
  const step=1/60;
  movement.advance({...axesDir,dash:{dx,dy}},step);
  // This input already advanced the shared pose by one tick. Bill that time once.
  lastFrame+=step*1000;
  if(!movement.pending.at(-1)?.dash)return;
  localMeleeReadyAt=0;
  renderDashHud();
  // A backlogged packet carries only its oldest 128 commands. The queued edge
  // will be delivered by /input when acknowledged commands leave that window.
  if(movement.pending.length>128)sendInput();
  else run(()=>postControlled('dash',{dx,dy}));
}

function triggerPredictedSlash(point){
  const p=state?.combat?.player,w=movement.position;
  if(!connection.connected||!p||!w||state?.world?.paused||modal()||state.combat.defeated)return;
  const now=performance.now(),time=state.time;
  const afterDash=w.dashStrikeUntil>0&&w.dashStrikeUntil>=movement.combatTime;
  const cooldownClock=afterDash?movement.combatTime:time;
  if(now<localMeleeReadyAt||cooldownClock<(w.cooldowns?.melee??p.cooldowns?.melee??0)-0.04)return;
  const weapon=p.weapon||'balanced',cfg=WEAPONS[weapon]||WEAPONS.balanced;
  const dx=point.x-w.x,dy=point.y-w.y;
  const angle=dx||dy?Math.atan2(dy,dx):Math.atan2(p.aimY||0,p.aimX??1);
  const dashStrike=afterDash;
  const combo=dashStrike&&weapon==='balanced'?2:p.comboUntil>time?(p.comboStep||0)%3+1:1;
  const finisher=!dashStrike&&combo===3&&(p.upgrades?.swordFinisher??p.bonuses?.swordFinisherLevel??0)>0;
  const shape=swordStrikeShape({...w,weapon,comboStep:combo},cfg,{x:Math.cos(angle),y:Math.sin(angle)},dashStrike,finisher);
  scene.triggerLocalSlash?.({...shape,x:w.x,y:w.y,z:w.z,angle,weapon,combo,
    element:p.enchant?.element??null,dashStrike});
  localMeleeReadyAt=now+(cfg.cooldown-0.04)*1000;
}

function renderDashHud(){
  const host=$('dashHud'),p=movement.position;
  if(!p||!host)return;
  const charges=p.dashCharges??2,time=movement.combatTime;
  const percent=Math.max(0,Math.min(99,Math.floor(100*(1-((p.dashRechargeAt??0)-time)/1.8))));
  const perfect=lastPerfectDodgeUntil>state.time;
  const signature=`${charges}/${charges<2?percent:100}/${perfect}`;
  if(host.dataset.chargeState===signature)return;
  host.dataset.chargeState=signature;
  if(!host.firstElementChild){
    host.innerHTML='<b>闪避</b><span class="dash-cell" aria-hidden="true"></span><span class="dash-cell" aria-hidden="true"></span><span class="dash-readout"></span>';
  }
  for(let i=0;i<2;i++){
    const cell=host.children[i+1],fill=i<charges?100:i===charges?percent:0;
    cell.style.setProperty('--fill',fill+'%');
    cell.classList.toggle('is-full',i<charges);
  }
  host.classList.toggle('is-perfect',perfect);
  host.lastElementChild.textContent=perfect?'极限闪避':charges===2?'2 / 2':percent+'%';
  host.setAttribute('aria-label',`闪避充能 ${charges} / 2${perfect?'，极限闪避':''}`);
}

const inspectNames={
  'gale-rift':'狂风裂隙 · 规则奇观','mana-cluster':'高能晶簇 · 规则奇观','brood-sac':'母体孢囊 · 敌对奇观',
  'wind-turbine':'感风叶轮 · 语义机关','refract-prism':'能量折射棱镜 · 语义机关','plant-pad':'古木重力压板 · 语义机关',
  companion:'灰林巡修员',defector:'灰林叛逃者 · 宿敌','spore-nest':'腐菌孢巢',beacon:'信标',
  crate:'补给木箱',barrel:'爆炸桶',rusher:'突袭兽',ranger:'棘刺哨兵',elite:'精锐裂岩守卫',decoy:'诱饵图腾',
};
const wardHints={magic:'用法术击碎源能护甲。','fall-or-resonance':'坠击、共鸣或持续法术攻击可破甲。',overcharge:'过载施法或共鸣可击碎护甲。'};
const inspectAffixes={carapace:'甲壳',volatile:'易爆',fire:'炽焰抗性',wind:'狂岚抗性',ice:'玄冰抗性',
  lightning:'狂雷抗性',space:'空间抗性',plant:'植物抗性',shadow:'暗影抗性'};

function inspectCard(e,snapshot){
  const fmt=typeof formatTouchEvent==='function'?formatTouchEvent:(x=>x);
  let title=e.name||inspectNames[e.kind]||e.kind;
  const lines=[];
  if(e.portal)return {title:'裂隙传送门 · '+e.portalOption.label,detail:fmt(e.portalOption.bonusSummary+(e.portalOption.scoutHint?'\n侦察 · '+e.portalOption.scoutHint:'')+'\n'+(e.active?'靠近按 F 进入':'肃清当前房间后开启'))};
  if(e.watchtowerBeacon)return {title:'远古瞭望烽火塔',detail:fmt(e.active?'烽火已点亮，周边 90 米内的未探索奇遇已标在地图上。':'登顶击退哨兵，按 F 点亮烽火，照亮周边 90 米。')};
  if(e.raidAnvil||e.raidWager){
    const m=snapshot.mission,room=m?.rooms?.[m.roomIndex],option=m?.rooms?.[m.roomIndex-1]?.rewardPreview?.find(o=>o.layoutId===room.layoutId);
    return {title,detail:fmt(e.active?'已使用':option?.bonusSummary||'靠近按 F 交互。')};
  }
  if(e.poiKind){
    const detail=siteDescription(e,snapshot.profile?.difficulty);
    if(!e.archetype && !e.spellAffixes?.length)return {title,detail};
    lines.push(detail);
  }
  if(e.raidSpring)return {title,detail:fmt(e.active?'泉水已饮用':'靠近按 F，回复 40% 生命与 60% 魔力。')};
  if(e.raidCore)return {title,detail:fmt(snapshot.mission?.completed?'核心已点亮':'击败首领和护卫后，按 F 点亮核心。')};
  switch(e.kind){
    case 'gale-rift':
      title=inspectNames[e.kind];lines.push(`踏入 ${e.radius??6} m 气旋内，移速 +35%，法术冷却缩减 15%。`);break;
    case 'mana-cluster':
      title=inspectNames[e.kind];lines.push(`${e.radius??5.5} m 灵脉内回魔 +80%，狂雷伤害 +25%，空间伤害 +20%。`);break;
    case 'brood-sac':
      title=inspectNames[e.kind];lines.push(`${e.radius??6} m 蚀雾内移速 −15%，回魔 −25%。击毁孢囊可驱散蚀雾。`);break;
    case 'wind-turbine':
      title=inspectNames[e.kind];lines.push(e.active?'已充能 · 上升气流':'待机','狂岚或推风术式命中后激活 8 秒。踏入气环可跃上高台。');break;
    case 'refract-prism':
      title=inspectNames[e.kind];lines.push('飞弹或光束命中后，向同层敌人连锁折射，最多 3 跳。核心所在平台累计两次有效折射可击破封印晶柱。');break;
    case 'plant-pad':
      title=inspectNames[e.kind];lines.push(e.active?'已激活 · 核心封印已解除':'等待踩压 · 在压板上召唤植物诱饵图腾，可永久解除核心封印。');break;
    case 'beacon': {
      lines.push(e.active?'已点亮':'未点亮');
      if(e.lockedBy&&!snapshot.combat?.props?.find(p=>p.id===e.lockedBy)?.active)lines.push('核心受古木压板封印。');
      if(e.encounter){
        const encounter=ENCOUNTER_KIND_LABELS[e.encounter.kind]||'核心遭遇';
        const status={pending:fmt('待启动，靠近按 F'),active:'进行中，核心锁定',cleared:'已解除封锁'};
        lines.push(`${encounter} · ${status[e.encounter.state]||'待启动'}`);
      }
      if(e.stationEvolution)lines.push(`守护协议 v${e.stationEvolution.version??1}`);
      break;
    }
    case 'companion': {
      title=inspectNames.companion;
      const chip=snapshot.library?.find(s=>s.id===e.equippedChip);
      lines.push(e.equippedChip?`共鸣芯片 · ${chip?.name||e.equippedChip}`:'尚未装配共鸣芯片');
      if(e.stasis)lines.push(fmt('微光休整中，靠近按 F 立即唤醒。'));
      break;
    }
    case 'defector':
      title=e.boss?e.name:inspectNames.defector;
      if(e.sampledSpells?.length)lines.push('已窃取术式 · '+e.sampledSpells.map(s=>s.name).join('、'));
      break;
    case 'crate':
      if(e.challengeChest){
        title='噬法挑战箱';lines.push(e.chestState==='claimed'?'奖励已领取':'用法术破甲开箱，获得'+chestLootText(snapshot.profile?.difficulty)+'与一次战术圣物选择。');
      }else if(e.sealCrystal){title='符文封印晶柱';lines.push('击破晶柱可解除核心封印。');}
      else lines.push(e.hp>0?'可击碎回收。':'已击碎。');
      break;
    case 'barrel':lines.push('击破后爆炸，留意周围目标。');break;
    case 'spore-nest':lines.push('孵化的敌人会继承孢巢变异。');break;
    default:
      if(e.kind==='elite'||e.elite||(['rusher','ranger'].includes(e.kind)&&(e.baseMaxHp??e.maxHp)>=100))lines.push('精英敌人');
  }
  if(Number.isFinite(e.hp)&&['companion','defector','rusher','ranger','elite','spore-nest','brood-sac','crate','barrel','decoy'].includes(e.kind))
    lines.unshift(`生命 ${Math.ceil(e.hp)}${Number.isFinite(e.maxHp)?' / '+e.maxHp:''}`);
  const intel=typeof enemyIntel==='function'?enemyIntel(e):null,role=intel?.species||(e.archetype&&ARCHETYPES[e.archetype]);
  if(role){title=role.name;lines.push(role.desc);}
  if(intel?.role)lines.push('小队定位 · '+intel.role);
  if(intel?.primitive)lines.push('原生术式 · '+intel.primitive.label+(intel.primitive.desc?' — '+intel.primitive.desc:''));
  if(intel?.spells.length&&e.kind!=='defector')lines.push('窃取术式 · '+intel.spells.map(s=>s.name).join('、'));
  if(e.wardShield>0)lines.push('奥术织盾 · '+Math.ceil(e.wardShield)+' 点');
  if(intel){for(const spell of intel.affixes)lines.push(spell.name+' · '+spell.desc);}
  else{for(const id of e.spellAffixes??[]){const spell=AFFIX_CATALOG[id];if(spell)lines.push(spell.name+' · '+spell.desc);}}
  if(wardHints[e.ward])lines.push(wardHints[e.ward]);
  if(e.adaptations?.length)lines.push('变异 · '+e.adaptations.map(a=>inspectAffixes[a.replace(/^adapt-/,'')]||a).join('、'));
  return {title,detail:lines.join('\n')};
}

function installInspectTooltip(){
  const tip=$('inspectTooltip'),heading=document.createElement('strong'),body=document.createElement('span');
  tip.append(heading,body);
  let hoverPointer=null,nextInspectAt=0;
  function stopInspect(){hoverPointer=null;tip.hidden=true;nextInspectAt=0;}
  scene.canvas.addEventListener('pointermove',e=>{
    if(e.pointerType==='touch'){stopInspect();return;}
    hoverPointer={x:e.clientX,y:e.clientY};
  });
  scene.canvas.addEventListener('pointerleave',stopInspect);
  scene.canvas.addEventListener('pointercancel',stopInspect);
  window.addEventListener('blur',stopInspect);
  const renderWorld=scene.render.bind(scene);
  scene.render=function(now,pointer){
    renderWorld(now,pointer);
    if(!inspectEnabled||!hoverPointer||!state?.world||modal()){tip.hidden=true;return;}
    if(now<nextInspectAt)return;
    nextInspectAt=now+65;
    if(document.querySelector('dialog[open]')){tip.hidden=true;return;}
    const {x,y}=hoverPointer,entity=scene.inspectAt(x,y);
    if(!entity){tip.hidden=true;return;}
    const {title,detail}=inspectCard(entity,state);
    if(heading.textContent!==title)heading.textContent=title;
    if(body.textContent!==detail)body.textContent=detail;
    tip.hidden=false;
    const width=tip.offsetWidth,height=tip.offsetHeight;
    tip.style.left=Math.max(8,x+14+width<=innerWidth-8?x+14:x-width-12)+'px';
    tip.style.top=Math.max(8,Math.min(y+16,innerHeight-height-8))+'px';
  };
  window.addEventListener('pagehide',event=>{if(!event.persisted)scene.dispose();});
}
if(scene.canvas)installInspectTooltip();

function finalizeBootSplash() {
  const splash = $('bootSplash');
  if (!splash || typeof splash.remove !== 'function' || typeof state === 'undefined' || !state) return;
  const touchActive = globalThis.document?.documentElement?.dataset?.touchMode === '1'
    || (typeof detectTouchCapability === 'function' && detectTouchCapability(globalThis.window));
  const autoBoot = typeof bootParams !== 'undefined' && bootParams.get('autoboot') === '1';
  if (!touchActive || autoBoot) {
    splash.remove();
  } else if (typeof bootAudioReady !== 'undefined' && bootAudioReady) {
    const enter = $('bootEnterBtn');
    if (!enter || !enter.hidden) return;
    $('bootSplashText').textContent = '前哨已就绪，轻点下方按钮进入并开启音效';
    enter.hidden = false;
    enter.onclick = () => {
      globalThis.window?.__ashwoodAudioUnlock?.();
      splash.remove();
    };
  }
}

if ((typeof toyMode === 'undefined' || !toyMode) && globalThis.document?.documentElement?.dataset?.toyMode !== '1' && !globalThis.window?.__ASHWOOD_TOY_MODE__ && !globalThis.window?.toy && typeof navigator !== 'undefined' && /BiliApp|MicroMessenger/i.test(navigator.userAgent || '')) {
  const notice = $('webviewNotice');
  if (notice) {
    const key = 'ashwood.webviewNotice.dismissed';
    let dismissed;
    try { dismissed = sessionStorage.getItem(key); } catch {}
    notice.hidden = Boolean(dismissed);
    const closeBtn = $('webviewNoticeClose');
    if (closeBtn) {
      closeBtn.onclick = () => {
        notice.hidden = true;
        try { sessionStorage.setItem(key, '1'); } catch {}
      };
    }
  }
}

void import('./v4-client-boot.mjs').then(({ mountV4Client }) => {
  mountV4Client({
    scene, getState: () => state,
    post, run, poll, clearInput,
    showEvent: event,
    isWorkshopVisible, isModalOpen: modal,
    terrainAtFn: terrainAt, seedNumberFn: seedNumber, weapons: WEAPONS, audio: cueAudio,
  });
}).catch(() => {}).finally(() => {
  bootAudioReady = true;
  finalizeBootSplash();
});

void import('./mobile-controls.mjs').then(({ mountMobileControls }) => {
  mountMobileControls({
    doc: document, win: window, canvas: $('worldCanvas'), input, scene, movement,
    getState: () => state, unlockedSlots, castSlot, beginCharge, releaseCharge, cancelCharge,
    isModalOpen: modal, showEvent: event,
  });
}).catch(() => {});
if (typeof window !== 'undefined' && ((typeof toyMode !== 'undefined' && toyMode) || window.toy)) {
  void Promise.all([import('./toy-bridge.mjs'), import('./v4-client-boot.mjs').catch(() => {})]).then(([{ mountToyBridge }]) => mountToyBridge({ win: window, doc: document,
    scene, getState: () => state, showEvent: event })).catch(() => {});
}
