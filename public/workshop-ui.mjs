// 浏览器走同源共享入口，Node 文件导入走实际模块；内存副本仍可替换共享地址。
const { ALL_SLOTS, unlockedSlots, SPELL_COMPASS } = await import(import.meta.url.startsWith('file:') ? '../src/economy.mjs' : '/shared/economy.mjs');
/** 在玩家使用分享功能时加载同构模块，保留旧部署上的工坊入口。 */
async function loadSpellShare() {
  try {
    return await import(import.meta.url.startsWith('file:') ? '../src/spell-share.mjs' : '/shared/spell-share.mjs');
  } catch {
    throw new Error('当前服务暂未提供法术分享模块');
  }
}
/** 在无 DOM 的纯函数测试环境中安全查询控件。 */
const $=id=>globalThis.document?.getElementById(id)??null;
const MODE_LABELS={create:'新建',revise:'修订',reforge:'重铸',fusion:'融合魔法'},STATUS_LABELS={running:'研发中',ready:'试演通过',failed:'失败',cancelled:'已取消',interrupted:'已中断'};
const COMPANION_CHIP_NAMES=Object.freeze({companion:'巡修员',golem:'铁卫魔像',raven:'星盘鸦'});
let toastTimer,lastCompanionKind='companion';

export const BYOK_STORAGE_KEY = 'ashwood.byok.v1';
/** 每次返回独立的默认对象，避免调用方互相污染。 */
const defaultByok = () => ({ enabled: false, baseUrl: '', apiKey: '', model: '' });
let memoryFallback = { storageRef: undefined, config: null, storageFailed: false };

/** 存储对象可能被替换，也可能在访问属性时抛错；本页凭据只绑定当前实例。 */
function byokStorage() {
  let storageRef;
  try { storageRef = globalThis.localStorage; } catch { /* 浏览器禁止访问存储。 */ }
  if (storageRef !== memoryFallback.storageRef) {
    memoryFallback = { storageRef, config: null, storageFailed: false };
  }
  return storageRef;
}

/** 校验并规范化浏览器本地配置，错误提示不回显凭据。 */
export function validateClientByok({ enabled = false, baseUrl = '', apiKey = '', model = '', fallbackModels = [] } = {}) {
  const config = { enabled: enabled === true, baseUrl: typeof baseUrl === 'string' ? baseUrl.trim() : '', apiKey: typeof apiKey === 'string' ? apiKey.trim() : '', model: typeof model === 'string' ? model.trim() : '' };
  let url;
  try { url = new URL(config.baseUrl); } catch { /* 下方返回统一地址错误。 */ }
  if (!config.baseUrl.startsWith('https://') || !url || url.protocol !== 'https:' || (url.port && url.port !== '443') || url.username || url.password || config.baseUrl.includes('#')) return { ok: false, error: '仅支持 https:// 默认 443 端口的 OpenAI 兼容网关地址', config: null };
  if (config.apiKey.length < 12 || /[\x00-\x1f\x7f]/.test(apiKey)) return { ok: false, error: 'API Key 长度至少需要 12 个字符', config: null };
  if (!config.model || config.model.length > 128 || /[\x00-\x1f\x7f]/.test(model)) return { ok: false, error: '请填写模型名称', config: null };
  if (!Array.isArray(fallbackModels) || fallbackModels.some(id => typeof id !== 'string' || !id.trim() || id.trim().length > 128 || /[\x00-\x1f\x7f,]/.test(id))) {
    return { ok: false, error: '备用模型名称无效', config: null };
  }
  const fallback = [...new Set(fallbackModels.map(id => id.trim()))].filter(id => id !== config.model).slice(0, 8);
  if (fallback.length) config.fallbackModels = fallback;
  config.baseUrl = url.href.replace(/\/+$/, '');
  return { ok: true, error: '', config };
}

/** 读取本地配置；禁用存储、损坏 JSON 或缺少存储时回退默认值。 */
export function readByokConfig() {
  const storage = byokStorage();
  if (memoryFallback.storageFailed) return structuredClone(memoryFallback.config);
  try {
    const raw = JSON.parse(storage?.getItem(BYOK_STORAGE_KEY) || 'null');
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return defaultByok();
    return { enabled: raw.enabled === true, baseUrl: typeof raw.baseUrl === 'string' ? raw.baseUrl : '', apiKey: typeof raw.apiKey === 'string' ? raw.apiKey : '', model: typeof raw.model === 'string' ? raw.model : '', ...(Array.isArray(raw.fallbackModels) && raw.fallbackModels.length ? { fallbackModels: raw.fallbackModels } : {}) };
  } catch { return defaultByok(); }
}
/** 保存规范化配置；浏览器限制存储时仍安全返回当前配置。 */
export function saveByokConfig(cfg) {
  const result = validateClientByok(cfg);
  if (!result.ok) throw new Error(result.error);
  const storageRef = byokStorage();
  try {
    storageRef.setItem(BYOK_STORAGE_KEY, JSON.stringify(result.config));
    memoryFallback = { storageRef, config: null, storageFailed: false };
  } catch {
    memoryFallback = { storageRef, config: structuredClone(result.config), storageFailed: true };
  }
  return result.config;
}
/** 清除本地凭据并返回未启用状态。 */
export function clearByokConfig() {
  const storageRef = byokStorage();
  try {
    storageRef.removeItem(BYOK_STORAGE_KEY);
    memoryFallback = { storageRef, config: null, storageFailed: false };
  } catch {
    // 即使磁盘仍留有旧凭据，清除后本页的所有请求立即改用公共算力。
    memoryFallback = { storageRef, config: defaultByok(), storageFailed: true, cleared: true };
  }
  return defaultByok();
}
/** 仅在已启用且校验通过时提供完整请求头。 */
const isToyPhaseA = () => globalThis.window?.__ASHWOOD_TOY_MODE__ === true || globalThis.document?.documentElement?.dataset?.toyMode === '1';

export function getByokHeaders() {
  if (isToyPhaseA()) return {};
  const cfg = readByokConfig(), result = validateClientByok(cfg);
  if (!cfg.enabled || !result.ok) return {};
  const config = result.config;
  return { 'X-Ashwood-Byok-Base-Url': config.baseUrl, 'X-Ashwood-Byok-Api-Key': config.apiKey, 'X-Ashwood-Byok-Model': config.model, ...(config.fallbackModels ? { 'X-Ashwood-Byok-Fallback-Models': config.fallbackModels.join(',') } : {}) };
}

/** 在工坊顶层显示反馈，重复操作时重新计算展示时长。 */
export function showWorkshopToast(text){
  const toast=$('workshopToast');
  if(!toast)return;
  const companionName=COMPANION_CHIP_NAMES[lastCompanionKind]||'巡修员';
  const normalized=typeof text==='string'&&companionName!=='巡修员'?text.replaceAll('巡修员',companionName):text;
  clearTimeout(toastTimer);toast.textContent=normalized;toast.hidden=false;
  toastTimer=setTimeout(()=>{toast.hidden=true;},3200);
}

function dispatchWorkshopEvent(name, detail) {
  if (typeof CustomEvent !== 'function') return;
  const doc = globalThis.document, win = globalThis.window;
  const hub = doc?.getElementById('hubWorkshop');
  const target = hub?.dispatchEvent && hub.isConnected !== false ? hub : doc;
  const makeEvent = () => new CustomEvent(name, { bubbles: true, detail });
  target?.dispatchEvent?.(makeEvent());
  // 正常页面的事件从工坊冒泡到 window，独立环境才直接派发。
  if (!target?.dispatchEvent || doc?.defaultView !== win) win?.dispatchEvent?.(makeEvent());
}

/** 创建表示最新入库顺序的醒目标记。 */
export function latestBadge(){
  if(!globalThis.document)return null;
  const badge=document.createElement('span');badge.className='badge-latest';badge.textContent='最新';return badge;
}

/** 融合法术铭牌放在名称区域，不占用装配操作按钮。 */
function fusionBadge(skill){
  if(!skill?.fusionElements?.length)return null;
  const badge=document.createElement('span');badge.className='fusion-badge';badge.textContent='✦ 融合 · 双系';return badge;
}

/** 源系、形态单选与战术词条组合，保留玩家已有描述。 */
export function createSpellCompass({onTag=()=>{}}={}){
  const selected={source:null,form:null};
  function render(){
    const host=$('spellCompass');if(!host)return;
    host.replaceChildren(...[['source','1 · 源系方向',SPELL_COMPASS.sources],['form','2 · 施法形态',SPELL_COMPASS.forms]].map(([key,title,items])=>{
      const group=document.createElement('div'),label=document.createElement('strong');label.textContent=title;group.className='compass-step';group.append(label);
      for(const item of items){const btn=document.createElement('button');btn.type='button';btn.className='tag-chip'+(selected[key]===item.id?' active':'');btn.textContent=item.label;btn.title=item.hint||item.label;btn.dataset.compassKey=key;btn.dataset.compassId=item.id;btn.setAttribute('aria-pressed',String(selected[key]===item.id));btn.onclick=()=>{selected[key]=selected[key]===item.id?null:item.id;render();};group.append(btn);}
      return group;
    }));

  }
  function apply(tags=[]){
    const source=SPELL_COMPASS.sources.find(s=>s.id===selected.source),form=SPELL_COMPASS.forms.find(s=>s.id===selected.form);
    const formPrompt=form?(form.prompt||''):'';
    const text=[source&&form?`创造${source.label}系${form.label}。${formPrompt}`:source?`以${source.label}为源系。`:form?`${form.label}：${formPrompt}`:'',...tags.map(t=>t.prompt)].filter(Boolean).join(' ').trim();
    if(!text)return false;
    const input=$('researchRequest');if(!input)return false;const cur=input.value.trim();if(!cur.includes(text))input.value=(cur?cur+'\n':'')+text;
    onTag();return true;
  }
  return {render,apply};
}

/** 统一魔法库与就绪任务的槽位状态，装配后由新快照更新。 */
function equipButton(skill,slot,profile,onClick,onUnequip){
  const button=document.createElement('button');button.type='button';button.dataset.slot=slot;
  syncEquipButton(button,skill,slot,profile);button.onclick=()=>button.className==='is-equipped'?onUnequip?.(skill,slot):onClick();return button;
}
/** 槽位状态就地更新，保留焦点与正在进行的指针操作。 */
function syncEquipButton(button,skill,slot,profile){
  const locked=!unlockedSlots(profile).includes(slot),active=Boolean(skill?.id&&profile?.equipped?.[slot]===skill.id);
  button.className=active?'is-equipped':'';button.setAttribute('aria-pressed',String(active));button.disabled=locked;
  const label=slot.toUpperCase();
  button.textContent=active?`✓ ${label}`:label;
  button.title=locked?`${label} 槽尚未解锁`:active?`再次点击从 ${label} 槽卸下`:`将「${skill.name}」装配到 ${label} 槽`;
  button.setAttribute('aria-label',button.title);
}
/** 只增删发生变化的卡片；未变化的节点始终留在原位置。 */
function syncChildren(host,nodes){
  const current=[...host.children];if(current.length===nodes.length&&current.every((node,i)=>node===nodes[i]))return;
  if(typeof host.insertBefore!=='function'){host.replaceChildren(...nodes);return;}
  const desired=new Set(nodes);for(const node of current)if(!desired.has(node))host.removeChild(node);
  nodes.forEach((node,i)=>{if(host.children[i]!==node)host.insertBefore(node,host.children[i]||null);});
}

/** 创建工坊视图，将网络操作交给主界面提供的回调。 */
export function createWorkshopUI({onEquip,onUnequip,onDelete,onJob,onEquipChip,onEnterRange,onImportShareCode,onExportShareCode,probeGateway,onByokChange}={}){
  let magicListSig='',researchSig='',slotSignature='';
  let previousSlots=null;
  const libraryRows=new Map(),jobCards=new Map();
  const rangeState = { btn: null, inDurableWorld: false, skill: null };
  function pickRangeSkill(state) {
    const library = state?.library || [];
    const equipped = state?.profile?.equipped || {};
    for (const slot of ALL_SLOTS) {
      const hit = equipped[slot] ? library.find(s => s.id === equipped[slot]) : null;
      if (hit) return hit;
    }
    return library.at(-1) ?? library[0] ?? null;
  }
  function syncRangeButton() {
    const btn = rangeState.btn;
    if (!btn) return;
    if (rangeState.inDurableWorld) {
      btn.disabled = true;
      btn.title = '请先返回据点后再进入法术靶场';
    } else if (!rangeState.skill) {
      btn.disabled = true;
      btn.title = '魔法库暂无可试放的法术';
    } else {
      btn.disabled = false;
      btn.title = '带入当前已装配法术进入法术靶场试手法';
    }
  }
  function mountSharePanel() {
    const doc = globalThis.document;
    if (!doc?.createElement || $('shareCodeInput') || (isToyPhaseA() && rangeState.btn)) return;
    const library = doc.querySelector?.('#hubWorkshop .library-section');
    const list = library?.querySelector?.('#magicList');
    const host = list?.parentNode ?? doc.querySelector?.('.research-panel');
    if (!host) return;
    const panel = doc.createElement('div');
    if (typeof panel?.append !== 'function') return;
    panel.className = 'v45-library-toolbar';
    const rangeBtn = doc.createElement('button');
    rangeBtn.type = 'button';
    rangeBtn.className = 'range-btn';
    (rangeBtn.dataset ??= {}).enterRange = 'equipped';
    rangeBtn.textContent = '进靶场试手法';
    rangeBtn.onclick = async () => {
      if (rangeBtn.disabled) return;
      const skill = rangeState.skill;
      if (!skill) {
        showWorkshopToast('请先创造或保留至少一项法术');
        return;
      }
      try {
        const pending = onEnterRange?.(skill, { mode: 'equipped' });
        dispatchWorkshopEvent('ashwood:workshop-enter-range', { mode: 'equipped', skill });
        if ((await pending)?.ok === true) showWorkshopToast('已进入法术靶场');
      } catch (error) {
        showWorkshopToast(error.message);
      }
    };
    rangeState.btn = rangeBtn;
    syncRangeButton();

    if (isToyPhaseA()) {
      panel.append(rangeBtn);
      if (list) host.insertBefore(panel, list);
      else host.append(panel);
      return;
    }
    const shareInline = doc.createElement('div');
    shareInline.className = 'v45-share-inline';
    const input = doc.createElement('input');
    const button = doc.createElement('button');
    const status = doc.createElement('span');
    input.id = 'shareCodeInput';
    input.type = 'text';
    input.placeholder = '粘贴法术分享码 AW1:...';
    input.spellcheck = false;
    input.setAttribute?.('aria-label', '法术分享码');
    button.type = 'button';
    (button.dataset ??= {}).shareImport = '';
    button.textContent = '导入分享码';
    status.id = 'shareCodeStatus';
    status.setAttribute?.('role', 'status');
    shareInline.append(input, button);
    panel.append(rangeBtn, shareInline, status);
    if (list) host.insertBefore(panel, list);
    else host.append(panel);
    button.onclick = async () => {
      const raw = input.value;
      try {
        const { decodeSpellShareCode } = await loadSpellShare();
        const spell = decodeSpellShareCode(raw);
        const pending = onImportShareCode?.(spell, raw);
        dispatchWorkshopEvent('ashwood:workshop-import-share', { spell, code: raw });
        await pending;
        status.textContent = onImportShareCode ? `已处理「${spell.name}」的分享码` : `「${spell.name}」的分享码校验通过`;
      } catch (error) {
        status.textContent = error.message;
      }
    };
  }

  async function copyShareCode(skill) {
    try {
      const { encodeSpellShareCode } = await loadSpellShare();
      const code = encodeSpellShareCode(skill);
      let message = '分享码已复制';
      try {
        const clipboard = globalThis.navigator?.clipboard;
        if (typeof clipboard?.writeText !== 'function') throw new Error();
        await clipboard.writeText(code);
      } catch {
        mountSharePanel();
        const input = $('shareCodeInput');
        if (input) input.value = code;
        message = '分享码已填入输入框，可手动复制';
      }
      const pending = onExportShareCode?.(skill, code);
      dispatchWorkshopEvent('ashwood:workshop-export-share', { skill, code });
      showWorkshopToast(message);
      await pending;
    } catch (error) {
      showWorkshopToast(error.message);
    }
  }

  /** 惰性追加一次配置面板，控件不参与原有任务卡与槽位同步。 */
  function mountByokPanel(){
    if (isToyPhaseA()) return;
    const doc=globalThis.document,host=doc?.querySelector?.('.research-panel');
    if(!host||doc.getElementById('byokPanel'))return;
    const panel=doc.createElement('details');panel.id='byokPanel';panel.className='byok-panel';
    panel.innerHTML=`<summary>自带模型网关（BYOK · 跳过站内额度限制）</summary>
      <p>填写自有 OpenAI 兼容接口后，请求仅经当前浏览器无状态透传，密钥只保存在本地 localStorage，不写入服务器存档与日志。</p>
      <label><input id="byokEnabled" type="checkbox">启用自带 API Key</label>
      <label for="byokBaseUrl">Base URL（仅限 HTTPS，默认 443 端口）</label><input id="byokBaseUrl" type="text" placeholder="例如 兼容 OpenAI 的 https 网关地址">
      <label for="byokApiKey">API Key（至少 12 位）</label><input id="byokApiKey" type="password" autocomplete="off">
      <label for="byokModel">模型名称</label><input id="byokModel" type="text" placeholder="例如 deepseek-v4.1-flash">
      <button type="button" data-byok-probe>探测可用模型</button>
      <div id="byokModelList"></div>
      <button type="button" data-byok-save>保存网关配置</button><button type="button" data-byok-clear>清除本地配置</button>
      <p id="byokStatus" role="status" aria-live="polite"></p>`;
    host.append(panel);
    /** 只更新本面板的输入与状态，不回显密码到提示文本。 */
    let fallbackModels = [], selection = [], version = 0;
    const modelList = $('byokModelList');
    const probe = panel.querySelector('[data-byok-probe]');
    // 面板和请求头从同一生效配置回读，写入或清除受限时说明有效期限。
    const fill=()=>{
      const cfg=readByokConfig();
      fallbackModels = cfg.fallbackModels || [];
      selection = [cfg.model, ...fallbackModels].filter(Boolean);
      modelList?.replaceChildren?.();
      version++;
      $('byokEnabled').checked=cfg.enabled;$('byokBaseUrl').value=cfg.baseUrl;$('byokApiKey').value=cfg.apiKey;$('byokModel').value=cfg.model;
      $('byokStatus').textContent=cfg.enabled?'已启用本地 BYOK 网关':'未启用（使用前哨公共算力）';
      if(memoryFallback.storageFailed){
        $('byokStatus').textContent=cfg.enabled?'已启用本页 BYOK 网关（存储受限，仅当前页面生效）':
          memoryFallback.cleared?'已在本页停用 BYOK（本地存储清理受限，刷新前使用公共算力）':'已在本页停用 BYOK（存储受限，仅当前页面生效）';
      }
    };
    fill();
    const resetResults = () => {
      version++;
      modelList?.replaceChildren();
      fallbackModels = [];
      selection = [$('byokModel').value.trim()].filter(Boolean);
    };
    for (const field of ['byokApiKey','byokBaseUrl','byokModel']) $(field).oninput = resetResults;
    if (probe && modelList) probe.onclick = async () => {
      const current = ++version;
      const candidateModels = [$('byokModel').value.trim(), ...fallbackModels].filter(Boolean);
      const checked = validateClientByok({ baseUrl: $('byokBaseUrl').value, apiKey: $('byokApiKey').value, model: candidateModels[0] || 'probe' });
      if (!checked.ok) { $('byokStatus').textContent = checked.error; return; }
      probe.disabled = true;
      modelList.replaceChildren();
      $('byokStatus').textContent = '正在探测模型…';
      try {
        const { baseUrl, apiKey } = checked.config;
        const payload = { baseUrl, apiKey, candidateModels };
        let result;
        if (probeGateway) result = await probeGateway(payload);
        else {
          const response = await fetch('/api/byok-probe', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
          result = await response.json();
          if (!response.ok) throw new Error(result.error || '探测失败');
        }
        if (current !== version) return;
        selection = candidateModels.filter(id => result.models.some(m => m.id === id && m.chatOk));
        const summary = () => selection.length ? '主模型与兜底顺序：' + selection.join(' → ') : '按勾选顺序设置主模型与备用模型';
        $('byokStatus').textContent = result.models.length ? summary() : '没有可探测的模型，请填写模型名称后再试。';
        for (const model of result.models) {
          const label = doc.createElement('label'), box = doc.createElement('input');
          box.type = 'checkbox';
          box.checked = selection.includes(model.id);
          box.disabled = !model.chatOk;
          label.append(box, model.id + ' · ' + model.note + ' · ' + model.latencyMs + ' ms');
          box.onchange = () => {
            selection = selection.filter(id => id !== model.id);
            if (box.checked) selection.push(model.id);
            $('byokModel').value = selection[0] || '';
            fallbackModels = selection.slice(1);
            $('byokStatus').textContent = summary();
          };
          modelList.append(label);
        }
      } catch (error) {
        if (current === version) $('byokStatus').textContent = error.message;
      } finally { probe.disabled = false; }
    };
    panel.querySelector('[data-byok-save]').onclick=()=>{
      try{saveByokConfig({enabled:$('byokEnabled').checked,baseUrl:$('byokBaseUrl').value,apiKey:$('byokApiKey').value,model:$('byokModel').value,fallbackModels});fill();onByokChange?.();}
      catch(error){$('byokStatus').textContent=error.message;}
    };
    panel.querySelector('[data-byok-clear]').onclick=()=>{clearByokConfig();fill();onByokChange?.();};
  }
  /** 常驻展示槽位名称与版本，仅在装配变化时播放一次短脉冲。 */
  function renderSlotBar(state){
    mountSharePanel();mountByokPanel();if(!$('workshopSlotBar'))return;
    const p=state?.profile,slots=p?.equipped||{},library=state?.library||[];
    const sig=JSON.stringify([slots,unlockedSlots(p),library.map(s=>[s.id,s.name,s.version])]);
    if(sig===slotSignature)return;slotSignature=sig;
    $('workshopSlotBar').replaceChildren(...ALL_SLOTS.map(slot=>{
      const skill=library.find(s=>s.id===slots[slot]),locked=!unlockedSlots(p).includes(slot);
      const pill=document.createElement('div'),label=document.createElement('b'),name=document.createElement('span');pill.className='slot-pill';pill.dataset.slot=slot;
      label.textContent=`${slot.toUpperCase()} 槽`;name.textContent=locked?'尚未解锁':skill?`${skill.name} / v${skill.version||1}`:'尚未装配';
      if(previousSlots&&previousSlots[slot]!==slots[slot]){pill.classList.add('is-updated');pill.addEventListener('animationend',()=>pill.classList.remove('is-updated'),{once:true});}
      pill.append(label,name);return pill;
    }));
    previousSlots={...slots};
  }
/** 更新魔法库、修订对象和常驻槽位；数据未变化时保留现有节点。 */
  function renderLibrary(state){
  mountSharePanel();mountByokPanel();
  const p=state?.profile,equipped=p?.equipped||{},tier=p?.tier??0,tagLabels=new Map((p?.inspirationTags||[]).map(t=>[t.id,t.label]));
  const inDurableWorld = state?.location === 'world' && state?.mission?.kind !== 'range';
  rangeState.inDurableWorld = inDurableWorld;
  rangeState.skill = pickRangeSkill(state);
  syncRangeButton();
  if(!$('magicList'))return;
  if(p?.companionKind)lastCompanionKind=p.companionKind;
  const sig=JSON.stringify([state?.library,equipped,unlockedSlots(p),p?.inspirationTags,p?.chips,p?.companionKind??null,tier,inDurableWorld]);
  if(sig===magicListSig)return;magicListSig=sig;
  renderSlotBar(state);
  const selected=$('researchBase').value;
  $('researchBase').replaceChildren(new Option('从零构思新术式',''));
  for(const skill of [...(state?.library||[])].reverse())$('researchBase').add(new Option(`${skill.name} (v${skill.version||1})`,skill.id));
  $('researchBase').value=(state?.library||[]).some(s=>s.id===selected)?selected:'';
  const secondary=$('researchSecondary');
  if(secondary){const current=secondary.value;secondary.replaceChildren(new Option('选择副法术 B',''));for(const skill of [...(state?.library||[])].reverse())secondary.add(new Option(`${skill.name} (v${skill.version||1})`,skill.id));secondary.value=(state?.library||[]).some(s=>s.id===current)?current:'';}
  const rows=[],desired=new Set();
  if(state?.library?.length===0){
    const empty=document.createElement('article');empty.className='library-empty';
    empty.textContent='尚未创造魔法。进入 T1「断墙哨卡」觉醒火种后，在左侧「三步造法方向罗盘」从零创造第一道专属魔法。';
    rows.push(empty);
  }
  for(const [index,skill] of [...(state?.library||[])].reverse().entries()){
    desired.add(skill.id);
    const rowSig=JSON.stringify([skill,index===0,[...tagLabels],p?.chips,p?.companionKind??null,tier,skill.chipCompatibility]);let entry=libraryRows.get(skill.id);
    if(entry?.signature===rowSig){
      ALL_SLOTS.forEach((slot,i)=>syncEquipButton(entry.buttons[i],skill,slot,p));
      entry.remove.disabled=(state?.library||[]).length<=1;entry.remove.title=entry.remove.disabled?'至少保留一项基础魔法':'';
      rows.push(entry.row);continue;
    }
    const row=document.createElement('article');row.className='magic-row';
    const head=document.createElement('div');head.className='magic-row-head';
    const title=document.createElement('h3');title.textContent=skill.name;
    const ver=document.createElement('span');ver.className='version-badge';ver.textContent=`v${skill.version||1}`;
    head.append(title,ver);
    const fusion=fusionBadge(skill);if(fusion)head.append(fusion);
    if(index===0)head.append(latestBadge());
    if(skill.parentName){const parent=document.createElement('span');parent.className='parent-badge';parent.textContent=`衍生自 ${skill.parentName}`;head.append(parent);}
    for(const tid of skill.tags||[]){const chip=document.createElement('span');chip.className='mini-tag';chip.textContent=tagLabels.get(tid)||tid;head.append(chip);}
    row.append(head);
    const meta=document.createElement('p');meta.className='codex-meta';meta.textContent=`Tier ${skill.tier??1} · 魔力 ${skill.manaCost} · 冷却 ${skill.cooldown}s · 持续 ${skill.duration}s`;
    const text=document.createElement('p');text.textContent=skill.description;row.append(meta,text);
    if(skill.runtimeNote){const note=document.createElement('p');note.textContent=skill.runtimeNote;note.className='runtime-note';row.append(note);}
    const actions=document.createElement('div');actions.className='magic-actions';
    for(const slot of ALL_SLOTS)actions.append(equipButton(skill,slot,p,()=>onEquip(skill,slot),onUnequip));
    const remove=document.createElement('button');remove.type='button';remove.className='danger-btn';remove.dataset.deleteSkill=skill.id;remove.textContent='删除';
    remove.disabled=(state?.library||[]).length<=1;if(remove.disabled)remove.title='至少保留一项基础魔法';remove.onclick=()=>onDelete?.(skill);actions.append(remove);
    const chipActions=document.createElement('div');chipActions.className='chip-actions';
    const companionLabel=COMPANION_CHIP_NAMES[p?.companionKind];
    const companionIdle=companionLabel?`伙伴芯片 · ${companionLabel}`:'伙伴共鸣芯片';
    const companionActive=companionLabel?`✓ 已灌注 · ${companionLabel}`:'✓ 已灌注伙伴';
    for(const [slot,label,activeLabel,requiredTier,lockedReason] of [
      ['companion',companionIdle,companionActive,2,'达到复合学者（Tier 2）后开放随行伙伴共鸣芯片槽（适配巡修员 / 铁卫魔像 / 星盘鸦）'],
      ['anchor','哨戒锚点芯片','✓ 已灌注锚点',3,'达到地区守护者（Tier 3）后开放哨戒锚点芯片槽'],
    ]){
      const button=document.createElement('button'),active=p?.chips?.[slot]===skill.id,compatibility=skill.chipCompatibility?.[slot];
      button.type='button';button.dataset.chipSlot=slot;button.textContent=active?activeLabel:label;
      button.setAttribute('aria-pressed',String(active));button.disabled=tier<requiredTier||compatibility?.compatible===false;
      button.title=tier<requiredTier?lockedReason:compatibility?.compatible===false?compatibility.reason:'';
      button.onclick=()=>onEquipChip?.(skill,slot);chipActions.append(button);
    }
    row.append(actions,chipActions);
    if (!isToyPhaseA()) {
      const copyShare = document.createElement('button');
      copyShare.type = 'button';
      copyShare.className = 'share-copy-btn';
      copyShare.dataset.copyShare = skill.id;
      copyShare.textContent = '复制分享码';
      copyShare.onclick = () => copyShareCode(skill);
      row.append(copyShare);
    }
    libraryRows.set(skill.id,{signature:rowSig,row,buttons:[...actions.children].slice(0,ALL_SLOTS.length),remove});rows.push(row);
  }
  for(const id of libraryRows.keys())if(!desired.has(id))libraryRows.delete(id);
  syncChildren($('magicList'),rows);
}
  /** 根据任务、槽位权限与装配变化更新任务卡。 */
  function renderJobs(state){
    mountSharePanel();mountByokPanel();if(!$('researchJobs'))return;
    const jobs=state?.research?.jobs||[],p=state?.profile,tier=p?.tier??0;
    const sig=JSON.stringify([jobs,unlockedSlots(p),p?.equipped]);
    if(sig===researchSig)return;researchSig=sig;
  const desired=new Set(jobs.map(job=>job.id));for(const id of jobCards.keys())if(!desired.has(id))jobCards.delete(id);
  if(!jobs.length){$('researchJobs').innerHTML='<p class="jobs-empty">当前没有研究任务。选择灵感词条或输入描述，即可在后台并行研发最多 3 项术式。</p>';return;}
  const cards=[...jobs].reverse().map(job=>{
    const cardSig=JSON.stringify([job.status,job.mode,job.candidate,job.baseName,job.request,job.reserved,job.settled,job.refunded,job.generationId]);
    let entry=jobCards.get(job.id);
    if(entry?.signature===cardSig){
      entry.job=job;if(entry.stage.textContent!==(job.stage||''))entry.stage.textContent=job.stage||'';
      if(job.status==='ready')ALL_SLOTS.forEach((slot,i)=>syncEquipButton(entry.ops.children[i],job.candidate,slot,p));
      return entry.card;
    }
    entry={signature:cardSig,job};
    const card=document.createElement('article');card.className=`job-card job-${job.status}`;
    const top=document.createElement('div');top.className='job-top';
    const badges=document.createElement('div');badges.className='job-badges';
    const mBadge=document.createElement('span');mBadge.className='job-mode';mBadge.textContent=MODE_LABELS[job.mode]||'新建';
    const sBadge=document.createElement('span');sBadge.className='job-state';sBadge.textContent=STATUS_LABELS[job.status]||job.status;
    const rBadge=document.createElement('span');rBadge.className='job-cost';
    rBadge.textContent=job.reserved>0?(job.settled?`已耗 ${job.reserved} 点`:job.refunded?`已退 ${job.reserved} 点`:`预留 ${job.reserved} 点`):'免耗';
    badges.append(mBadge,sBadge,rBadge);top.append(badges);
    const title=document.createElement('strong');title.textContent=job.candidate?.name||(job.baseName?`基于「${job.baseName}」`:'新术式构思');
    top.append(title);
    const fusion=fusionBadge(job.candidate);if(fusion)top.append(fusion);
    const req=document.createElement('p');req.className='job-req';req.textContent=job.request;
    const stage=document.createElement('p');stage.className='job-stage';stage.textContent=job.stage||'';
    const ops=document.createElement('div');ops.className='job-ops';
    if(job.status==='running'){
      const c=document.createElement('button');c.textContent='取消并退点';c.onclick=()=>onJob('research-cancel',entry.job);ops.append(c);
    }else if(job.status==='ready'){
      for(const slot of ALL_SLOTS)ops.append(equipButton(job.candidate,slot,p,()=>onJob('research-adopt',entry.job,slot),onUnequip));
      const rm=document.createElement('button');rm.textContent='移出列表';rm.onclick=()=>onJob('research-dismiss',entry.job);ops.append(rm);
    }else{
      if(job.generationId){const res=document.createElement('button');res.textContent='继续调试';res.onclick=()=>onJob('research-resume',entry.job);ops.append(res);}
      const rm=document.createElement('button');rm.textContent='清理';rm.onclick=()=>onJob('research-dismiss',entry.job);ops.append(rm);
    }
    card.append(top,req,stage,ops);
    Object.assign(entry,{card,stage,ops});jobCards.set(job.id,entry);return card;
  });
  syncChildren($('researchJobs'),cards);
}
  return {renderLibrary,renderJobs,renderSlotBar};
}
