// 浏览器走同源共享入口，Node 文件导入走实际模块；内存副本仍可替换共享地址。
const { ALL_SLOTS, unlockedSlots, SPELL_COMPASS } = await import(import.meta.url.startsWith('file:') ? '../src/economy.mjs' : '/shared/economy.mjs');
const ELEMENT_THEMES = Object.freeze({
  fire: { label: '炽焰', color: '#c2410c', tint: '#fff1eb', accent: '#ffb703' },
  wind: { label: '狂岚', color: '#0e7490', tint: '#ecf9fb', accent: '#7ce0d3' },
  lightning: { label: '狂雷', color: '#926200', tint: '#fffbe6', accent: '#fffa00' },
  ice: { label: '玄冰', color: '#2b7de9', tint: '#edf5ff', accent: '#8ecae6' },
  plant: { label: '植物', color: '#2f855a', tint: '#eefaf2', accent: '#81c784' },
  space: { label: '空间', color: '#6b21a8', tint: '#f6effd', accent: '#00d4ff' },
  shadow: { label: '暗影', color: '#3b3248', tint: '#f1eef5', accent: '#a855f7' },
});
const PLAZA_PREFS_KEY = 'ashwood.plaza.prefs.v1';
const PLAZA_POLICIES = new Set(['ask', 'auto_public', 'private']);
const CREATOR_SOURCES = new Set(['', 'custom', 'bilibili']);
let plazaPrefsMem = { defaultSharePolicy: 'ask', defaultAnonymous: false, creatorLabel: '', creatorSource: '', spellVisibility: {} };
let plazaPrefsModulePromise = null;
let spellCardModulePromise = null;
let contentGuardModulePromise = null;
let toyBridgeModulePromise = null;
function cleanCreatorLabel(raw) {
  return String(raw ?? '').replace(/\p{Cc}/gu, '').trim().slice(0, 16);
}
function readLocalPlazaPrefsSync() {
  try {
    const raw = JSON.parse(globalThis.localStorage?.getItem(PLAZA_PREFS_KEY) || 'null');
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
      const creatorLabel = cleanCreatorLabel(raw.creatorLabel);
      const creatorSource = CREATOR_SOURCES.has(raw.creatorSource)
        ? (creatorLabel ? raw.creatorSource : '')
        : (creatorLabel ? 'custom' : '');
      plazaPrefsMem = {
        defaultSharePolicy: PLAZA_POLICIES.has(raw.defaultSharePolicy) ? raw.defaultSharePolicy : 'ask',
        defaultAnonymous: Boolean(raw.defaultAnonymous),
        creatorLabel,
        creatorSource,
        spellVisibility: raw.spellVisibility && typeof raw.spellVisibility === 'object' ? { ...raw.spellVisibility } : {},
      };
    }
  } catch { /* 存储受限时保留内存副本。 */ }
  return plazaPrefsMem;
}
function getLocalSpellVisibility(id) {
  return readLocalPlazaPrefsSync().spellVisibility?.[id] === 'private' ? 'private' : 'public';
}
async function loadPlazaPrefs() {
  plazaPrefsModulePromise ??= import('./plaza-prefs.mjs');
  return plazaPrefsModulePromise;
}
async function loadSpellCardModule() {
  spellCardModulePromise ??= import('./spell-codex-card.mjs');
  return spellCardModulePromise;
}
async function loadContentGuard() {
  contentGuardModulePromise ??= import(import.meta.url.startsWith('file:') ? '../src/content-guard.mjs' : '/shared/content-guard.mjs');
  return contentGuardModulePromise;
}
async function loadToyBridgeModule() {
  toyBridgeModulePromise ??= import('./toy-bridge.mjs');
  return toyBridgeModulePromise;
}
const PRESET_CREATOR_TITLES = ['前哨构筑师', '灰林行者', '星火术士', '裂隙秘术师', '秘境游侠', '深渊织法者'];
function resolveCardCreatorLabel(spell, prefs = readLocalPlazaPrefsSync()) {
  const inherent = cleanCreatorLabel(spell?.creator?.label);
  if (inherent && inherent !== '前哨构筑师') return inherent;
  const saved = cleanCreatorLabel(prefs?.creatorLabel);
  if (prefs?.creatorSource === 'bilibili' && saved) return saved;
  return PRESET_CREATOR_TITLES.includes(saved) ? saved : '前哨构筑师';
}
function writeLocalPlazaPrefsFallback(patch = {}) {
  const cur = readLocalPlazaPrefsSync();
  const creatorLabel = patch.creatorLabel === undefined ? cur.creatorLabel : cleanCreatorLabel(patch.creatorLabel);
  const nextSource = patch.creatorSource === undefined ? cur.creatorSource : (CREATOR_SOURCES.has(patch.creatorSource) ? patch.creatorSource : 'custom');
  plazaPrefsMem = {
    defaultSharePolicy: PLAZA_POLICIES.has(patch.defaultSharePolicy) ? patch.defaultSharePolicy : cur.defaultSharePolicy,
    defaultAnonymous: patch.defaultAnonymous === undefined ? cur.defaultAnonymous : Boolean(patch.defaultAnonymous),
    creatorLabel,
    creatorSource: creatorLabel ? (nextSource || 'custom') : '',
    spellVisibility: { ...cur.spellVisibility, ...(patch.spellVisibility || {}) },
  };
  try { globalThis.localStorage?.setItem(PLAZA_PREFS_KEY, JSON.stringify(plazaPrefsMem)); } catch {}
  return plazaPrefsMem;
}
function getCardCapsFallback() {
  const toy = globalThis.window?.toy;
  const sup = name => {
    if (typeof toy?.[name] !== 'function') return false;
    if (typeof toy?.isSupport !== 'function') return true;
    const res = toy.isSupport(name);
    // 真 SDK 的 isSupport 返回 Promise，同步兜底路径不能把 Promise 当 true。
    return res === true;
  };
  return { canSaveAlbum: sup('saveImageToAlbum'), canSharePicture: sup('sharePicture') };
}

const HALL_TAGS = Object.freeze(['爆发', '聚怪', '控制', '图腾', '位移', '辅助', '剑阵', '引爆', '剧毒', '圣光', '双系融合']);
const HALL_CREATORS = Object.freeze(['前哨预置', '开发者精选', '早期试玩精选', '殿堂精选']);

/** 纯函数筛选静态秘典法术（关键词、元素、玩法标签、T1–T5 阶位、来源）。 */
export function filterCodexSpells(list = [], filters = {}) {
  const query = String(filters?.query || '').trim().toLowerCase();
  const element = filters?.element || '';
  const tag = filters?.tag || '';
  const tier = filters?.tier ? Number(filters.tier) : 0;
  const creator = filters?.creator || '';
  return list.filter(item => {
    if (!item || typeof item !== 'object') return false;
    if (element && item.element !== element && !(Array.isArray(item.fusionElements) && item.fusionElements.includes(element))) return false;
    if (tier && Number(item.tier) !== tier) return false;
    if (creator && item.creator?.label !== creator) return false;
    if (tag && !(Array.isArray(item.tags) && item.tags.includes(tag))) return false;
    if (query) {
      const hay = `${item.name || ''} ${item.summary || ''} ${item.description || ''} ${(item.tags || []).join(' ')} ${item.creator?.label || ''}`.toLowerCase();
      if (!hay.includes(query)) return false;
    }
    return true;
  });
}
const offlineCompilerPromiseMap = { mod: null };
async function loadOfflineCompiler() {
  offlineCompilerPromiseMap.mod ??= import(import.meta.url.startsWith('file:') ? '../src/offline-spell-compiler.mjs' : '/shared/offline-spell-compiler.mjs');
  return offlineCompilerPromiseMap.mod;
}
let toyPromptModulePromise = null;
async function loadToyPromptModule() {
  toyPromptModulePromise ??= import(import.meta.url.startsWith('file:') ? '../src/toy-spell-prompt.mjs' : '/shared/toy-spell-prompt.mjs');
  return toyPromptModulePromise;
}
let toyForgeModulePromise = null;
async function loadToyForgeModule() {
  toyForgeModulePromise ??= import('./toy-spell-forge.mjs');
  return toyForgeModulePromise;
}
/* TOY_STRIP_START */
let ollamaBridgeModulePromise = null;
async function loadLocalOllamaBridge() {
  // 仅非 Toy 开源/自部署版按需动态加载，避免 Toy 包静态出现本地探测模块。
  if (isToyPhaseA()) throw new Error('当前环境不支持本机模型探测');
  const spec = './local-' + 'ollama-bridge.mjs';
  ollamaBridgeModulePromise ??= import(import.meta.url.startsWith('file:') ? spec : '/local-' + 'ollama-bridge.mjs');
  return ollamaBridgeModulePromise;
}
/* TOY_STRIP_END */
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
const MODE_LABELS={create:'新建',revise:'修改',reforge:'加强',fusion:'双系融合'},STATUS_LABELS={running:'研发中',ready:'已通过',failed:'失败',cancelled:'已取消',interrupted:'已中断'};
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
    if (!doc?.createElement || $('shareCodeInput')) return;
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

    const shareInline = doc.createElement('div');
    shareInline.className = 'v45-share-inline';
    const input = doc.createElement('input');
    const button = doc.createElement('button');
    const status = doc.createElement('span');
    input.id = 'shareCodeInput';
    input.type = 'text';
    input.placeholder = '粘贴法术口令…';
    input.spellcheck = false;
    input.setAttribute?.('aria-label', '法术口令');
    button.type = 'button';
    (button.dataset ??= {}).shareImport = '';
    button.textContent = '导入法术口令';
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
        status.textContent = onImportShareCode ? `已导入「${spell.name}」的法术口令` : `「${spell.name}」的法术口令校验通过`;
      } catch (error) {
        status.textContent = error.message;
      }
    };
  }

  let hallSpells = null;
  let hallLoading = false;
  let hallError = '';
  let lastState = null;
  const hallFilters = { query: '', element: '', tag: '', tier: 0, creator: '' };
  let hallGrid = null;
  let hallCountNode = null;
  let hallMounted = false;
  let shareDialogState = { dialog: null, canvas: null, codeInput: null, status: null, spell: null, shareCode: '' };

  async function ensureShareCardDialog(skill) {
    const doc = globalThis.document;
    if (!doc?.createElement) return;
    let code = '';
    let cardMod = null;
    try {
      const [{ encodeSpellShareCode }, loadedCard] = await Promise.all([loadSpellShare(), loadSpellCardModule()]);
      cardMod = loadedCard;
      code = encodeSpellShareCode(skill);
    } catch (error) {
      showWorkshopToast(error.message);
      return;
    }
    if (!shareDialogState.dialog) {
      const dialog = doc.createElement('dialog');
      dialog.id = 'spellShareCardDialog';
      dialog.className = 'spell-share-dialog';
      const head = doc.createElement('div');
      head.className = 'spell-share-head';
      const title = doc.createElement('h3');
      title.textContent = '分享法术技能卡';
      const closeBtn = doc.createElement('button');
      closeBtn.type = 'button';
      closeBtn.className = 'close';
      closeBtn.setAttribute('aria-label', '关闭分享卡');
      closeBtn.textContent = '×';
      closeBtn.onclick = () => dialog.close?.();
      head.append(title, closeBtn);

      const canvas = doc.createElement('canvas');
      canvas.id = 'spellShareCanvas';
      canvas.className = 'spell-share-canvas';

      const authorRow = doc.createElement('div');
      authorRow.className = 'spell-share-author-row';
      const authorLabel = doc.createElement('label');
      authorLabel.className = 'spell-share-author-label';
      authorLabel.setAttribute('for', 'spellShareTitleSelect');
      authorLabel.textContent = '署名';
      const titleSelect = doc.createElement('select');
      titleSelect.id = 'spellShareTitleSelect';
      titleSelect.className = 'spell-share-title-select';
      const syncBiliBtn = doc.createElement('button');
      syncBiliBtn.id = 'spellShareSyncBiliBtn';
      syncBiliBtn.type = 'button';
      syncBiliBtn.className = 'small-btn';
      syncBiliBtn.textContent = '同步 B 站昵称';
      syncBiliBtn.hidden = true;
      const anonWrap = doc.createElement('label');
      anonWrap.className = 'spell-share-anon-wrap';
      const anonCheck = doc.createElement('input');
      anonCheck.id = 'spellShareAnonCheck';
      anonCheck.type = 'checkbox';
      const anonText = doc.createElement('span');
      anonText.textContent = '匿名';
      anonWrap.append(anonCheck, anonText);
      authorRow.append(authorLabel, titleSelect, syncBiliBtn, anonWrap);

      const codeWrap = doc.createElement('label');
      codeWrap.className = 'spell-share-code-wrap';
      codeWrap.textContent = '法术口令（粘贴到工坊即可导入）';
      const codeInput = doc.createElement('input');
      codeInput.id = 'spellShareCodeOutput';
      codeInput.type = 'text';
      codeInput.readOnly = true;
      codeWrap.append(codeInput);

      const ops = doc.createElement('div');
      ops.className = 'spell-share-ops';
      const copyBtn = doc.createElement('button');
      copyBtn.type = 'button';
      copyBtn.className = 'primary';
      copyBtn.textContent = '复制法术口令';
      copyBtn.onclick = async () => {
        try {
          if (typeof globalThis.navigator?.clipboard?.writeText === 'function') {
            await globalThis.navigator.clipboard.writeText(shareDialogState.shareCode);
            shareDialogState.status.textContent = '已复制法术口令，粘贴到工坊即可导入';
          } else {
            codeInput.select?.();
            shareDialogState.status.textContent = '已选中口令，请手动复制';
          }
          dispatchWorkshopEvent('ashwood:workshop-export-share', { skill: shareDialogState.spell, code: shareDialogState.shareCode });
        } catch {
          codeInput.select?.();
          shareDialogState.status.textContent = '已选中口令，请手动复制';
        }
      };

      const saveBtn = doc.createElement('button');
      saveBtn.type = 'button';
      saveBtn.dataset.cardAction = 'save';
      ops.append(copyBtn, saveBtn);

      const shareBtn = doc.createElement('button');
      shareBtn.type = 'button';
      shareBtn.dataset.cardAction = 'share';
      shareBtn.textContent = '分享图片';
      ops.append(shareBtn);

      const status = doc.createElement('p');
      status.id = 'spellShareCardStatus';
      status.setAttribute('role', 'status');
      const note = doc.createElement('p');
      note.className = 'spell-share-note';
      note.textContent = '支持图片保存与法术口令复制，不含站外链接。';

      dialog.append(head, canvas, authorRow, codeWrap, ops, status, note);
      (doc.body ?? doc.getElementById('hubWorkshop'))?.append?.(dialog);
      shareDialogState = { dialog, canvas, authorRow, titleSelect, syncBiliBtn, anonCheck, codeInput, status, saveBtn, shareBtn, spell: null, shareCode: '' };
    }
    const syncTitleSelectOptions = (activePrefs = readLocalPlazaPrefsSync()) => {
      const sel = shareDialogState.titleSelect;
      if (!sel) return;
      const options = [];
      const savedLabel = cleanCreatorLabel(activePrefs?.creatorLabel);
      const isBili = activePrefs?.creatorSource === 'bilibili' && Boolean(savedLabel);
      if (isBili) {
        options.push({ value: `bili:${savedLabel}`, text: `B站昵称：${savedLabel}` });
      }
      for (const title of PRESET_CREATOR_TITLES) {
        options.push({ value: `preset:${title}`, text: title });
      }
      sel.replaceChildren(...options.map(item => {
        const opt = doc.createElement('option');
        opt.value = item.value;
        opt.textContent = item.text;
        return opt;
      }));
      sel.value = isBili
        ? `bili:${savedLabel}`
        : `preset:${PRESET_CREATOR_TITLES.includes(savedLabel) ? savedLabel : '前哨构筑师'}`;
    };
    const redrawShareCard = (overridePrefs = null) => {
      const activePrefs = overridePrefs ?? readLocalPlazaPrefsSync();
      cardMod?.renderSpellCardCanvas?.(shareDialogState.canvas, shareDialogState.spell, {
        shareCode: shareDialogState.shareCode,
        anonymous: activePrefs.defaultAnonymous,
        creatorLabel: resolveCardCreatorLabel(shareDialogState.spell, activePrefs),
      });
    };
    const commitAuthorLabel = async (rawValue, source = 'custom') => {
      const cleaned = cleanCreatorLabel(rawValue);
      if (cleaned && source === 'bilibili') {
        try {
          const { checkContentGuard } = await loadContentGuard();
          const guard = checkContentGuard(cleaned, { field: '作者署名' });
          if (!guard.ok) {
            shareDialogState.status.textContent = guard.message;
            return false;
          }
        } catch { /* 无共享模块时保留基本清洗。 */ }
        if (isToyPhaseA()) {
          try {
            const { checkToyInputSafety } = await loadToyBridgeModule();
            await checkToyInputSafety(cleaned, { scene: 'share_author' });
          } catch (error) {
            shareDialogState.status.textContent = error?.message || '署名未通过安全检测，请更换后再试。';
            return false;
          }
        }
      }
      const resolvedLabel = source === 'bilibili'
        ? cleaned
        : (PRESET_CREATOR_TITLES.includes(cleaned) ? cleaned : '前哨构筑师');
      const next = writeLocalPlazaPrefsFallback({ creatorLabel: resolvedLabel, creatorSource: resolvedLabel ? source : '' });
      void loadPlazaPrefs().then(m => m.savePlazaPrefs({ creatorLabel: next.creatorLabel, creatorSource: next.creatorSource })).catch(() => {});
      syncTitleSelectOptions(next);
      const hallAnon = $('plazaPrefAnon');
      if (hallAnon) hallAnon.checked = next.defaultAnonymous;
      redrawShareCard(next);
      shareDialogState.status.textContent = resolvedLabel
        ? (source === 'bilibili' ? `已同步 B 站昵称「${resolvedLabel}」` : `已切换署名为「${resolvedLabel}」`)
        : '已恢复默认署名「前哨构筑师」';
      return true;
    };
    const inherentAuthor = cleanCreatorLabel(skill?.creator?.label);
    const lockPresetAuthor = Boolean(inherentAuthor && inherentAuthor !== '前哨构筑师');
    if (shareDialogState.authorRow) shareDialogState.authorRow.hidden = lockPresetAuthor;
    if (shareDialogState.titleSelect) {
      syncTitleSelectOptions(readLocalPlazaPrefsSync());
      shareDialogState.titleSelect.onchange = () => {
        const val = String(shareDialogState.titleSelect.value || '');
        if (val.startsWith('bili:')) void commitAuthorLabel(val.slice(5), 'bilibili');
        else if (val.startsWith('preset:')) void commitAuthorLabel(val.slice(7), 'custom');
      };
    }
    if (shareDialogState.anonCheck) {
      shareDialogState.anonCheck.checked = readLocalPlazaPrefsSync().defaultAnonymous;
      shareDialogState.anonCheck.onchange = () => {
        const next = writeLocalPlazaPrefsFallback({ defaultAnonymous: shareDialogState.anonCheck.checked });
        void loadPlazaPrefs().then(m => m.savePlazaPrefs({ defaultAnonymous: next.defaultAnonymous })).catch(() => {});
        const hallAnon = $('plazaPrefAnon');
        if (hallAnon) hallAnon.checked = next.defaultAnonymous;
        redrawShareCard(next);
      };
    }
    let canSyncBili = false;
    if (!lockPresetAuthor) {
      const toy = globalThis.window?.toy;
      if (typeof toy?.getUserProfile === 'function') {
        if (typeof toy?.isSupport !== 'function') canSyncBili = true;
        else {
          try { canSyncBili = Boolean(await toy.isSupport('getUserProfile')); } catch { canSyncBili = false; }
        }
      }
    }
    if (shareDialogState.syncBiliBtn) {
      shareDialogState.syncBiliBtn.hidden = !canSyncBili;
      shareDialogState.syncBiliBtn.disabled = false;
      shareDialogState.syncBiliBtn.onclick = async () => {
        try {
          shareDialogState.syncBiliBtn.disabled = true;
          shareDialogState.status.textContent = '正在获取 B 站昵称…';
          const { fetchToyUserNickname } = await loadToyBridgeModule();
          const result = await fetchToyUserNickname();
          if (!result.ok) {
            shareDialogState.status.textContent = result.message;
            return;
          }
          await commitAuthorLabel(result.nickname, 'bilibili');
        } finally {
          shareDialogState.syncBiliBtn.disabled = false;
        }
      };
    }
    const caps = cardMod?.resolveToyCardCapabilities
      ? await cardMod.resolveToyCardCapabilities()
      : getCardCapsFallback();
    if (shareDialogState.saveBtn) {
      shareDialogState.saveBtn.textContent = caps.canSaveAlbum ? '保存到相册' : '下载图片';
      shareDialogState.saveBtn.onclick = async () => {
        try {
          const loaded = cardMod ?? await loadSpellCardModule();
          const res = await loaded.shareOrSaveSpellCard({
            canvas: shareDialogState.canvas,
            spell: shareDialogState.spell,
            mode: caps.canSaveAlbum ? 'save' : 'auto',
          });
          shareDialogState.status.textContent = res.action === 'saveImageToAlbum' ? '已保存到相册' : '已下载图片';
        } catch (error) {
          shareDialogState.status.textContent = error.message || '保存失败';
        }
      };
    }
    if (shareDialogState.shareBtn) {
      shareDialogState.shareBtn.hidden = !caps.canSharePicture;
      shareDialogState.shareBtn.onclick = async () => {
        try {
          const loaded = cardMod ?? await loadSpellCardModule();
          await loaded.shareOrSaveSpellCard({
            canvas: shareDialogState.canvas,
            spell: shareDialogState.spell,
            mode: 'share',
          });
          shareDialogState.status.textContent = '已调起图片分享';
        } catch (error) {
          shareDialogState.status.textContent = error.message || '分享失败';
        }
      };
    }
    const prefs = readLocalPlazaPrefsSync();
    shareDialogState.spell = skill;
    shareDialogState.shareCode = code;
    shareDialogState.codeInput.value = code;
    shareDialogState.status.textContent = '';
    redrawShareCard(prefs);
    if (typeof shareDialogState.dialog.showModal === 'function') shareDialogState.dialog.showModal();
    else shareDialogState.dialog.hidden = false;
  }

  function isSpellInLibrary(spell, library = []) {
    return library.some(s => s?.source === spell.source && s?.name === spell.name);
  }

  function renderHallCards() {
    const doc = globalThis.document;
    if (!doc?.createElement || !hallGrid) return;
    if (hallLoading) {
      hallGrid.innerHTML = '<p class="hall-empty">正在载入法术殿堂秘典…</p>';
      if (hallCountNode) hallCountNode.textContent = '加载中';
      return;
    }
    if (hallError) {
      const msg = doc.createElement('p');
      msg.className = 'hall-empty';
      msg.textContent = `秘典加载失败：${hallError}`;
      hallGrid.replaceChildren(msg);
      if (hallCountNode) hallCountNode.textContent = '加载失败';
      return;
    }
    const sourceList = hallSpells || [];
    const filtered = filterCodexSpells(sourceList, hallFilters);
    const lib = lastState?.library || [];
    const p = lastState?.profile || {};
    const unlocked = unlockedSlots(p);
    const inDurableWorld = lastState?.location === 'world' && lastState?.mission?.kind !== 'range';
    if (hallCountNode) hallCountNode.textContent = `共 ${filtered.length} / ${sourceList.length} 项`;
    if (!filtered.length) {
      hallGrid.innerHTML = '<p class="hall-empty">未筛选出匹配法术，请调整筛选条件。</p>';
      return;
    }
    const cards = filtered.map(spell => {
      const theme = ELEMENT_THEMES[spell.element] || ELEMENT_THEMES.fire;
      const card = doc.createElement('article');
      card.className = 'hall-card';
      card.dataset.element = spell.element;
      card.style.setProperty('--el-color', theme.color);
      card.style.setProperty('--el-tint', theme.tint);

      const head = doc.createElement('div');
      head.className = 'hall-card-head';
      const tierBadge = doc.createElement('span');
      tierBadge.className = 'hall-tier-badge';
      tierBadge.textContent = `T${spell.tier}`;
      const elBadge = doc.createElement('span');
      elBadge.className = 'hall-el-badge';
      elBadge.textContent = theme.label;
      const title = doc.createElement('h4');
      title.textContent = spell.name;
      const srcBadge = doc.createElement('span');
      srcBadge.className = 'hall-creator-badge';
      srcBadge.textContent = spell.creator?.label || '殿堂精选';
      head.append(tierBadge, elBadge, title, srcBadge);

      const summary = doc.createElement('p');
      summary.className = 'hall-card-summary';
      summary.textContent = spell.summary || spell.description || '';

      const meta = doc.createElement('p');
      meta.className = 'hall-card-meta';
      meta.textContent = `魔力 ${spell.manaCost} · 冷却 ${spell.cooldown}s · 持续 ${spell.duration}s`;

      const tagRow = doc.createElement('div');
      tagRow.className = 'hall-tag-row';
      for (const t of (spell.tags || []).slice(0, 5)) {
        const chip = doc.createElement('span');
        chip.className = 'mini-tag';
        chip.textContent = t;
        tagRow.append(chip);
      }

      const actions = doc.createElement('div');
      actions.className = 'hall-card-actions';

      const tryBtn = doc.createElement('button');
      tryBtn.type = 'button';
      tryBtn.className = 'hall-btn hall-btn-try';
      tryBtn.dataset.hallTry = spell.id;
      tryBtn.textContent = '靶场试玩';
      tryBtn.disabled = inDurableWorld;
      tryBtn.title = inDurableWorld ? '请先返回据点后再进靶场试玩' : '免覆盖当前装备槽，直入靶场试手';
      tryBtn.onclick = () => {
        if (tryBtn.disabled) return;
        dispatchWorkshopEvent('ashwood:workshop-enter-range', { mode: 'codex', inline: true, spell });
      };

      const owned = isSpellInLibrary(spell, lib);
      const collectBtn = doc.createElement('button');
      collectBtn.type = 'button';
      collectBtn.className = owned ? 'hall-btn hall-btn-collect is-owned' : 'hall-btn hall-btn-collect';
      collectBtn.dataset.hallCollect = spell.id;
      collectBtn.textContent = owned ? '✓ 已收藏' : '收藏入库';
      collectBtn.disabled = owned;
      collectBtn.onclick = () => {
        if (owned) return;
        dispatchWorkshopEvent('ashwood:workshop-collect-codex', { spell });
      };

      const shareBtn = doc.createElement('button');
      shareBtn.type = 'button';
      shareBtn.className = 'hall-btn hall-btn-share';
      shareBtn.dataset.hallShare = spell.id;
      shareBtn.textContent = '分享此术';
      shareBtn.onclick = () => void ensureShareCardDialog(spell);

      actions.append(tryBtn, collectBtn, shareBtn);

      if (unlocked.length) {
        const equipQ = doc.createElement('button');
        equipQ.type = 'button';
        equipQ.className = 'hall-btn hall-btn-equip';
        const firstSlot = unlocked[0];
        equipQ.dataset.hallEquip = firstSlot;
        equipQ.textContent = owned ? `装入 ${firstSlot.toUpperCase()}` : `收藏装 ${firstSlot.toUpperCase()}`;
        equipQ.onclick = () => {
          if (owned) {
            const localSkill = lib.find(s => s?.source === spell.source && s?.name === spell.name);
            if (localSkill) onEquip?.(localSkill, firstSlot);
          } else {
            dispatchWorkshopEvent('ashwood:workshop-collect-codex', { spell, equipSlot: firstSlot });
          }
        };
        actions.append(equipQ);
      }

      card.append(head, summary, meta, tagRow, actions);
      return card;
    });
    syncChildren(hallGrid, cards);
  }

  async function loadHallCodex() {
    if (hallSpells || hallLoading) return;
    hallLoading = true;
    hallError = '';
    renderHallCards();
    try {
      const url = new URL('./assets/codex/spells-v1.json', import.meta.url);
      const res = await globalThis.fetch(url);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      hallSpells = Array.isArray(data) ? data : (data?.spells || []);
    } catch (error) {
      hallError = error?.message || '无法读取秘典';
    } finally {
      hallLoading = false;
      renderHallCards();
    }
  }

  function mountHallSection() {
    const doc = globalThis.document;
    const hub = doc?.getElementById?.('hubWorkshop');
    if (hallMounted || !doc?.createElement || !hub || $('workshopHallSection')) return;
    const section = doc.createElement('section');
    if (typeof section?.append !== 'function') return;
    // 无完整 DOM（如精简测试桩）时跳过殿堂挂载，避免影响既有单测。
    if (!hub.querySelector?.('.workshop-workbench')) return;
    hallMounted = true;
    section.id = 'workshopHallSection';
    section.className = 'hub-section workshop-hall-section';

    const header = doc.createElement('div');
    header.className = 'hall-header';
    const titleWrap = doc.createElement('div');
    titleWrap.innerHTML = '<small>// SPELL HALL</small><h3>法术殿堂 · 精选秘典与分享</h3><p class="hub-desc">免覆盖当前装备槽即可进靶场试玩，满意后一键收藏或生成技能卡口令分享。</p>';
    hallCountNode = doc.createElement('span');
    hallCountNode.id = 'hallCountBadge';
    hallCountNode.className = 'hall-count-badge';
    hallCountNode.textContent = '待加载';
    header.append(titleWrap, hallCountNode);

    const filterBar = doc.createElement('div');
    filterBar.className = 'hall-filter-bar';
    const search = doc.createElement('input');
    search.id = 'hallSearchInput';
    search.type = 'search';
    search.placeholder = '搜索法术名、效果或标签…';
    search.setAttribute('aria-label', '搜索法术');
    search.oninput = () => { hallFilters.query = search.value; renderHallCards(); };

    const makeSelect = (id, labelText, options, onChange) => {
      const sel = doc.createElement('select');
      sel.id = id;
      sel.setAttribute('aria-label', labelText);
      for (const [val, text] of options) {
        const opt = doc.createElement('option');
        opt.value = val;
        opt.textContent = text;
        sel.append(opt);
      }
      sel.onchange = () => { onChange(sel.value); renderHallCards(); };
      return sel;
    };

    const elSel = makeSelect('hallElementFilter', '按元素筛选', [
      ['', '全部元素'],
      ...Object.entries(ELEMENT_THEMES).map(([k, v]) => [k, v.label]),
    ], v => { hallFilters.element = v; });

    const tierSel = makeSelect('hallTierFilter', '按阶位筛选', [
      ['', '全部阶位'], ['1', 'T1 初阶'], ['2', 'T2 复合'], ['3', 'T3 进阶'], ['4', 'T4 宗师'], ['5', 'T5 深渊'],
    ], v => { hallFilters.tier = Number(v) || 0; });

    const tagSel = makeSelect('hallTagFilter', '按标签筛选', [
      ['', '全部标签'], ...HALL_TAGS.map(t => [t, t]),
    ], v => { hallFilters.tag = v; });

    const srcSel = makeSelect('hallCreatorFilter', '按来源筛选', [
      ['', '全部来源'], ...HALL_CREATORS.map(c => [c, c]),
    ], v => { hallFilters.creator = v; });

    filterBar.append(search, elSel, tierSel, tagSel, srcSel);

    // 预埋与 Wave D 一致的本地广场隐私/分享偏好
    const prefsWrap = doc.createElement('details');
    prefsWrap.id = 'hallPrefsPanel';
    prefsWrap.className = 'hall-prefs-panel';
    const prefsSummary = doc.createElement('summary');
    prefsSummary.textContent = '分享与隐私偏好（本地保存）';
    const prefsBody = doc.createElement('div');
    prefsBody.className = 'hall-prefs-body';
    const prefs = readLocalPlazaPrefsSync();

    const policyLabel = doc.createElement('label');
    policyLabel.textContent = '默认分享策略 ';
    const policySel = doc.createElement('select');
    policySel.id = 'plazaDefaultPolicy';
    for (const [val, text] of [['ask', '每次询问'], ['auto_public', '自动公开'], ['private', '仅自己可见']]) {
      const opt = doc.createElement('option');
      opt.value = val;
      opt.textContent = text;
      policySel.append(opt);
    }
    policySel.value = prefs.defaultSharePolicy;
    policySel.onchange = () => {
      writeLocalPlazaPrefsFallback({ defaultSharePolicy: policySel.value });
      void loadPlazaPrefs().then(m => m.savePlazaPrefs({ defaultSharePolicy: policySel.value })).catch(() => {});
    };
    policyLabel.append(policySel);

    const anonLabel = doc.createElement('label');
    anonLabel.className = 'hall-prefs-check';
    const anonBox = doc.createElement('input');
    anonBox.id = 'plazaDefaultAnonymous';
    anonBox.type = 'checkbox';
    anonBox.checked = prefs.defaultAnonymous;
    anonBox.onchange = () => {
      writeLocalPlazaPrefsFallback({ defaultAnonymous: anonBox.checked });
      void loadPlazaPrefs().then(m => m.savePlazaPrefs({ defaultAnonymous: anonBox.checked })).catch(() => {});
    };
    anonLabel.append(anonBox, '默认匿名分享');

    const prefsHint = doc.createElement('p');
    prefsHint.className = 'hall-prefs-hint';
    prefsHint.textContent = '当前支持秘典试玩与技能卡/口令本地分享，在线广场开放后将自动沿用此偏好。';
    prefsBody.append(policyLabel, anonLabel, prefsHint);
    prefsWrap.append(prefsSummary, prefsBody);

    hallGrid = doc.createElement('div');
    hallGrid.id = 'hallSpellGrid';
    hallGrid.className = 'hall-spell-grid';
    section.append(header, filterBar, prefsWrap, hallGrid);
    hub.append(section);

    hub.addEventListener?.('ashwood:workshop-hall-open', () => {
      void loadHallCodex();
      renderHallCards();
    });
    if (hub.dataset?.workshopView === 'hall') void loadHallCodex();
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

  function mountWaveBForgeControls() {
    const doc = globalThis.document;
    const researchPanel = doc?.querySelector?.('.research-panel');
    if (!doc?.createElement || !researchPanel || $('runeBuilderPanel')) return;
    // 兼容精简测试桩（仅挂载 .research-panel 而无完整 #hubWorkshop）
    if (!doc.getElementById?.('hubWorkshop')) return;
    const reqInput = $('researchRequest');
    const actionsRow = researchPanel.querySelector?.('.research-actions');
    const statusNode = $('researchStatus');
    const toyMode = isToyPhaseA();
    const resolveTier = () => Math.max(2, Number(lastState?.profile?.tier) || 2);
    const runTrialSpell = async (spell, options = {}) => {
      if (typeof onJob === 'function') {
        return await onJob('trial-spell', { spell, ...options });
      }
      throw new Error('缺少试演入库通道');
    };

    const resultBar = doc.createElement('div');
    resultBar.id = 'forgeResultBar';
    resultBar.className = 'forge-result-bar';
    resultBar.hidden = true;
    const fallbackBar = doc.createElement('div');
    fallbackBar.id = 'forgeFallbackBar';
    fallbackBar.className = 'forge-fallback-bar';
    fallbackBar.hidden = true;

    const showResult = entry => {
      if (!entry) return;
      fallbackBar.hidden = true;
      resultBar.hidden = false;
      const msg = doc.createElement('span');
      msg.textContent = `已生成「${entry.name}」`;
      const tryBtn = doc.createElement('button');
      tryBtn.type = 'button';
      tryBtn.textContent = '靶场试玩';
      tryBtn.onclick = () => {
        dispatchWorkshopEvent('ashwood:workshop-enter-range', { mode: 'codex', inline: true, spell: entry });
      };
      const equipBtn = doc.createElement('button');
      equipBtn.type = 'button';
      equipBtn.textContent = '装入 Q';
      equipBtn.onclick = () => onEquip?.(entry, 'q');
      const cardBtn = doc.createElement('button');
      cardBtn.type = 'button';
      cardBtn.textContent = '分享卡';
      cardBtn.onclick = () => void ensureShareCardDialog(entry);
      resultBar.replaceChildren(msg, tryBtn, equipBtn, cardBtn);
    };

    const SPELL_IDEAS_T1 = [
      '朝前方射出三道追踪冰刃，命中后原地爆炸',
      '向周围甩出一圈旋转火球，碰到敌人就炸开',
      '射出一道贯穿直线的冰霜激光，减速路径上的所有敌人',
      '朝前方抛出一枚高爆火弹，落地引发火焰冲击',
      '放出四把环绕身边的风刃飞剑，自动切割靠近的敌人',
      '在目标脚下召唤雷霆轰炸，把敌人往中心聚拢',
    ];
    const SPELL_IDEAS_T2 = [
      '朝前方射出三道追踪冰刃，命中后原地爆炸',
      '向周围甩出一圈旋转火球，碰到敌人就炸开',
      '在前方放一个拉扯敌人的雷电旋涡，顺便给自己套个护盾',
      '射出一道贯穿直线的冰霜激光，减速路径上的所有敌人',
      '往前闪现一段距离，在原地留下一团暗影爆炸',
      '立一个植物图腾吸引怪物，自动发射追踪雷弹',
      '在目标脚下召唤范围轰炸，把敌人往中心聚拢并燃烧',
      '放出四把环绕身边的风刃飞剑，自动切割靠近的敌人',
      '展开护盾吸收伤害，挨打时向周围释放暗影反震并挂易伤',
    ];
    let lastIdeaIndex = -1;
    const rollIdeaBtn = $('rollIdeaBtn');
    if (rollIdeaBtn) {
      rollIdeaBtn.onclick = () => {
        const pool = resolveTier() >= 2 ? SPELL_IDEAS_T2 : SPELL_IDEAS_T1;
        let idx = Math.floor(Math.random() * pool.length);
        if (idx === lastIdeaIndex) idx = (idx + 1) % pool.length;
        lastIdeaIndex = idx;
        if (reqInput) {
          reqInput.value = pool[idx];
          reqInput.focus?.();
        }
        fallbackBar.hidden = true;
        if (statusNode) statusNode.textContent = '';
      };
    }

    // 绑定三选一模式胶囊 ↔ 底层 #researchMode select
    const modePills = $('researchModePills');
    const modeSelect = $('researchMode');
    const modeRow = researchPanel.querySelector?.('.workshop-row');
    const modeDesc = $('researchModeDesc');
    const baseLabel = $('researchBaseLabel');
    const syncModeUi = () => {
      const raw = modeSelect?.value || 'create';
      const activeMode = raw === 'reforge' ? 'revise' : raw;
      if (modePills) {
        for (const btn of modePills.querySelectorAll?.('button[data-mode]') || []) {
          const on = btn.dataset.mode === activeMode;
          btn.classList?.toggle?.('is-active', on);
          btn.setAttribute?.('aria-selected', String(on));
        }
      }
      if (modeRow) modeRow.hidden = activeMode === 'create';
      if (baseLabel) baseLabel.textContent = activeMode === 'fusion' ? '主魔法 A' : '要修改的魔法';
      if (modeDesc) {
        if (activeMode === 'create') {
          modeDesc.hidden = true;
          modeDesc.textContent = '';
        } else if (activeMode === 'revise') {
          modeDesc.hidden = false;
          modeDesc.textContent = '选 1 个已有魔法，写出想怎么改或怎么加强。';
        } else {
          modeDesc.hidden = false;
          modeDesc.textContent = '选 2 个不同元素的魔法，融合成 1 个同时具备双系效果的新魔法。';
        }
      }
    };
    if (modePills && modeSelect) {
      for (const btn of modePills.querySelectorAll?.('button[data-mode]') || []) {
        btn.onclick = () => {
          const next = btn.dataset.mode;
          if (modeSelect.value !== next) {
            modeSelect.value = next;
            modeSelect.onchange?.();
          }
          syncModeUi();
        };
      }
      modeSelect.addEventListener?.('change', syncModeUi);
      syncModeUi();
    }

    const isForbiddenUnlocked = (state = lastState) => {
      const p = state?.profile;
      if ((p?.tier ?? 0) >= 1) return true;
      const trials = p?.trials || {};
      if (trials.T1?.cleared || trials.T1?.skipped || trials.T5?.skipped) return true;
      try {
        const raw = globalThis.localStorage?.getItem('ashwood.onboarding.v1');
        if (raw) {
          const parsed = JSON.parse(raw);
          if (parsed?.step === 'complete' || parsed?.step === 'skipped') return true;
        }
      } catch {}
      return false;
    };

    const forbiddenWrap = doc.createElement('label');
    forbiddenWrap.id = 'forbiddenWorkshopWrap';
    forbiddenWrap.className = 'forbidden-workshop-toggle';
    const forbiddenCheck = doc.createElement('input');
    forbiddenCheck.id = 'forbiddenWorkshopToggle';
    forbiddenCheck.type = 'checkbox';
    forbiddenCheck.checked = false;
    if (forbiddenCheck.style) forbiddenCheck.style.cssText = 'width:15px;height:15px;margin:0;padding:0;flex:0 0 auto;';
    const forbiddenText = doc.createElement('span');
    forbiddenText.textContent = '禁忌工坊（解除强度合理性限制）';
    forbiddenWrap.append(forbiddenCheck, forbiddenText);
    const syncForbiddenUi = (state = lastState) => {
      const unlocked = isForbiddenUnlocked(state);
      forbiddenWrap.hidden = !unlocked;
      if (!unlocked) forbiddenCheck.checked = false;
    };
    const isForbiddenActive = () => !forbiddenWrap.hidden && forbiddenCheck.checked === true;

    const runOfflineTextCompile = async () => {
      const text = reqInput?.value?.trim() || '';
      if (!text) {
        fallbackBar.hidden = true;
        if (statusNode) statusNode.textContent = '先写一句话描述魔法，或展开下方「选标签拼魔法」。';
        reqInput?.focus?.();
        return;
      }
      try {
        fallbackBar.hidden = true;
        const forbidden = isForbiddenActive();
        const { detectUnsupportedSpellMechanic } = await loadToyPromptModule();
        const capability = detectUnsupportedSpellMechanic(text, { forbidden });
        if (!capability.supported) {
          if (statusNode) statusNode.textContent = '';
          showFallbackGuide(`${capability.message}${capability.suggestion}`, 'unsupported_mechanic', '', { canFallbackOffline: false });
          return;
        }
        if (statusNode) statusNode.textContent = '正在快速生成并自动校验…';
        const { compileOfflineSpellFromText } = await loadOfflineCompiler();
        const candidate = compileOfflineSpellFromText(text, { tier: resolveTier(), forbidden });
        const res = await runTrialSpell(candidate, { tier: resolveTier(), commit: true });
        if (res?.ok && res.entry) {
          if (statusNode) statusNode.textContent = '';
          showWorkshopToast(`已生成「${res.entry.name}」`);
          showResult(res.entry);
        } else {
          if (statusNode) statusNode.textContent = `生成未通过：${res?.errorSummary || res?.error || '请换种描述再试'}`;
        }
      } catch (error) {
        if (statusNode) statusNode.textContent = error.message || '本地生成失败';
      }
    };

    const showFallbackGuide = (errMsg, errCode, reasonHint = '', options = {}) => {
      const allowOffline = errCode !== 'unsupported_mechanic' && options.canFallbackOffline !== false;
      resultBar.hidden = true;
      fallbackBar.hidden = false;
      const tip = doc.createElement('span');
      const suffix = reasonHint
        ? `（${reasonHint}）`
        : (errCode && errCode !== 'empty' && errCode !== 'invalid_output' && errCode !== 'unsupported_mechanic' ? `（${errCode}）` : '');
      tip.textContent = `${errMsg}${suffix}`;
      if (!allowOffline) {
        const ideaBtn = doc.createElement('button');
        ideaBtn.type = 'button';
        ideaBtn.id = 'switchIdeaForgeBtn';
        ideaBtn.textContent = '换个灵感';
        ideaBtn.onclick = () => {
          fallbackBar.hidden = true;
          rollIdeaBtn?.click?.();
        };
        const runeBtn = doc.createElement('button');
        runeBtn.type = 'button';
        runeBtn.id = 'switchOfflineForgeBtn';
        runeBtn.textContent = '展开选标签拼魔法';
        runeBtn.onclick = () => {
          fallbackBar.hidden = true;
          const panel = $('runeBuilderPanel');
          if (panel) { panel.open = true; panel.scrollIntoView?.({ behavior: 'smooth', block: 'nearest' }); }
          if (statusNode) statusNode.textContent = '';
        };
        fallbackBar.replaceChildren(tip, ideaBtn, runeBtn);
        return;
      }
      const btn = doc.createElement('button');
      btn.type = 'button';
      btn.id = 'switchOfflineForgeBtn';
      btn.textContent = reqInput?.value?.trim() ? '用这句话快速生成' : '展开选标签拼魔法';
      btn.onclick = () => {
        if (reqInput?.value?.trim()) void runOfflineTextCompile();
        else {
          fallbackBar.hidden = true;
          const panel = $('runeBuilderPanel');
          if (panel) { panel.open = true; panel.scrollIntoView?.({ behavior: 'smooth', block: 'nearest' }); }
          if (statusNode) statusNode.textContent = '';
        }
      };
      fallbackBar.replaceChildren(tip, btn);
    };

    if (reqInput?.after && !$('forbiddenWorkshopWrap')) {
      reqInput.after(forbiddenWrap);
    } else if (actionsRow?.before && !$('forbiddenWorkshopWrap')) {
      actionsRow.before(forbiddenWrap);
    }
    syncForbiddenUi(lastState);

    if (actionsRow && !$('offlineForgeBtn')) {
      const offBtn = doc.createElement('button');
      offBtn.id = 'offlineForgeBtn';
      offBtn.type = 'button';
      offBtn.className = 'offline-forge-btn';
      offBtn.textContent = '⚡ 快速本地生成';
      offBtn.onclick = () => void runOfflineTextCompile();
      actionsRow.append(offBtn);
    }

    if (actionsRow?.after) actionsRow.after(fallbackBar, resultBar);
    else researchPanel.append(fallbackBar, resultBar);

    globalThis.__ashwoodWorkshopForge = {
      syncModeUi,
      syncForbiddenUi,
      isForbiddenActive,
      async runToyAi(requestText, opts = {}) {
        const cleaned = String(requestText ?? '').trim();
        if (cleaned.length < 2) {
          fallbackBar.hidden = true;
          if (statusNode) statusNode.textContent = '先写 2 个字以上，或点右上「换个灵感」。';
          reqInput?.focus?.();
          return { ok: false, errorCode: 'empty', errorMessage: '请先输入 2 字以上的魔法描述。', canFallbackOffline: true, rounds: 0 };
        }
        try {
          fallbackBar.hidden = true;
          const tier = resolveTier();
          const forbidden = Boolean(opts.forbidden ?? isForbiddenActive());
          const { forgeToyAiSpell } = await loadToyForgeModule();
          const res = await forgeToyAiSpell({
            request: cleaned,
            tier,
            mode: opts.mode || 'create',
            baseSpell: opts.baseSpell || null,
            secondarySpell: opts.secondarySpell || null,
            forbidden,
            trialSpell: runTrialSpell,
            onProgress: msg => { if (statusNode) statusNode.textContent = msg; },
          });
          if (res.ok && res.entry) {
            if (statusNode) {
              statusNode.textContent = res.budgetHealed
                ? '已自动微调魔耗并通过校验。'
                : res.autoHealed
                  ? '已自动修正细微参数并通过校验。'
                  : '';
            }
            showWorkshopToast(`已生成「${res.entry.name}」`);
            showResult(res.entry);
          } else {
            if (statusNode) statusNode.textContent = '';
            showFallbackGuide(res.errorMessage, res.errorCode, res.reasonHint || '', { canFallbackOffline: res.canFallbackOffline });
          }
          return res;
        } catch (error) {
          const msg = `AI 生成异常：${error?.message || '未知错误'}；可先点「快速本地生成」。`;
          if (statusNode) statusNode.textContent = '';
          showFallbackGuide(msg, 'unknown');
          return { ok: false, errorCode: 'unknown', errorMessage: msg, canFallbackOffline: true };
        }
      },
      runOfflineTextCompile,
      showResult,
      showFallbackGuide,
    };

    const runePanel = doc.createElement('details');
    runePanel.id = 'runeBuilderPanel';
    runePanel.className = 'rune-builder-panel';
    runePanel.open = false;
    const runeSummary = doc.createElement('summary');
    runeSummary.textContent = '没思路？选标签拼魔法（可选）';
    runePanel.append(runeSummary);
    const runeBody = doc.createElement('div');
    runeBody.id = 'runeBuilderBody';
    runePanel.append(runeBody);
    researchPanel.append(runePanel);

    const PLAIN_LABELS = {
      projectile: '飞弹', beam: '激光', orbit: '环绕飞剑', meteor: '范围轰炸',
      vortex: '旋涡', totem: '图腾', shield: '护盾', dash: '闪现',
      fire: '火', ice: '冰', lightning: '雷', wind: '风', plant: '植物', space: '空间', shadow: '暗影',
      burst: '命中爆炸', homing: '自动追踪', dot: '持续掉血', pull: '聚怪拉扯', shieldTrig: '附带护盾', pierce: '穿透击退',
      fast: '低耗快CD', balanced: '均衡', heavy: '高伤大招',
    };
    const labelOf = (groupKey, item) => {
      if (groupKey === 'trigger' && item.id === 'shield') return PLAIN_LABELS.shieldTrig;
      return PLAIN_LABELS[item.id] || item.label;
    };

    const selected = { carrier: 'projectile', element: 'fire', trigger: 'burst', pacing: 'balanced' };
    void loadOfflineCompiler().then(({ OFFLINE_RUNE_SLOTS, compileOfflineSpellFromBlocks }) => {
      const renderSlots = () => {
        const groups = [
          ['element', '元素', OFFLINE_RUNE_SLOTS.elements],
          ['carrier', '形态', OFFLINE_RUNE_SLOTS.carriers],
          ['trigger', '效果', OFFLINE_RUNE_SLOTS.triggers],
          ['pacing', '手感', OFFLINE_RUNE_SLOTS.pacings],
        ];
        const nodes = groups.map(([key, title, items]) => {
          const wrap = doc.createElement('div');
          wrap.className = 'rune-slot-group';
          const lbl = doc.createElement('strong');
          lbl.textContent = title;
          wrap.append(lbl);
          for (const item of items) {
            const btn = doc.createElement('button');
            btn.type = 'button';
            btn.className = 'rune-chip' + (selected[key] === item.id ? ' is-active' : '');
            btn.dataset.runeSlot = key;
            btn.dataset.runeId = item.id;
            btn.textContent = labelOf(key, item);
            btn.title = item.hint || labelOf(key, item);
            btn.onclick = () => { selected[key] = item.id; renderSlots(); };
            wrap.append(btn);
          }
          return wrap;
        });
        const ops = doc.createElement('div');
        ops.className = 'rune-builder-ops';
        const nameInput = doc.createElement('input');
        nameInput.id = 'runeCustomName';
        nameInput.type = 'text';
        nameInput.maxLength = 18;
        nameInput.placeholder = '可选：给魔法起个名字';
        const fillBtn = doc.createElement('button');
        fillBtn.id = 'runeFillPromptBtn';
        fillBtn.type = 'button';
        fillBtn.className = 'rune-fill-btn';
        fillBtn.textContent = '填入输入框交给 AI';
        fillBtn.onclick = () => {
          const find = (arr, id) => arr.find(x => x.id === id);
          const elItem = find(OFFLINE_RUNE_SLOTS.elements, selected.element);
          const carItem = find(OFFLINE_RUNE_SLOTS.carriers, selected.carrier);
          const triItem = find(OFFLINE_RUNE_SLOTS.triggers, selected.trigger);
          const pacItem = find(OFFLINE_RUNE_SLOTS.pacings, selected.pacing);
          const sentence = `创造一个${labelOf('pacing', pacItem)}的${labelOf('element', elItem)}系${labelOf('carrier', carItem)}魔法，带有${labelOf('trigger', triItem)}效果。`;
          if (reqInput) {
            reqInput.value = sentence;
            reqInput.scrollIntoView?.({ behavior: 'smooth', block: 'nearest' });
            reqInput.focus?.();
          }
          if (statusNode) statusNode.textContent = '已填入描述，可直接修改后点「AI 生成魔法」。';
        };
        const buildBtn = doc.createElement('button');
        buildBtn.id = 'runeBuildBtn';
        buildBtn.type = 'button';
        buildBtn.className = 'offline-forge-btn';
        buildBtn.textContent = '直接本地拼出魔法';
        buildBtn.onclick = async () => {
          try {
            buildBtn.disabled = true;
            if (statusNode) statusNode.textContent = '正在拼出并自动校验…';
            const candidate = compileOfflineSpellFromBlocks({
              ...selected,
              tier: resolveTier(),
              customName: nameInput.value.trim(),
            });
            const res = await runTrialSpell(candidate, { tier: resolveTier(), commit: true });
            if (res?.ok && res.entry) {
              if (statusNode) statusNode.textContent = '';
              showWorkshopToast(`已生成「${res.entry.name}」`);
              showResult(res.entry);
            } else if (statusNode) {
              statusNode.textContent = `校验未通过：${res?.errorSummary || res?.error || '未知错误'}`;
            }
          } catch (error) {
            if (statusNode) statusNode.textContent = error.message || '本地生成失败';
          } finally {
            buildBtn.disabled = false;
          }
        };
        ops.append(nameInput, fillBtn, buildBtn);
        runeBody.replaceChildren(...nodes, ops);
      };
      renderSlots();
    }).catch(() => {});

    /* TOY_STRIP_START */
    // 仅非 Toy 开源/自部署版挂载：本机 Ollama 一键探测 + 外置免费网页 AI 咒语桥
    if (!toyMode) {
      const bridge = doc.createElement('details');
      bridge.id = 'externalAiBridgePanel';
      bridge.className = 'external-ai-bridge';
      const bSum = doc.createElement('summary');
      bSum.textContent = '本机模型 / 外置免费网页 AI 咒语桥';
      const bRow1 = doc.createElement('div');
      bRow1.className = 'bridge-row';
      const ollamaInput = doc.createElement('input');
      ollamaInput.id = 'ollamaBaseInput';
      ollamaInput.type = 'text';
      ollamaInput.value = '';
      ollamaInput.placeholder = '留空默认探测本机 11434 端口 Ollama 服务';
      const probeBtn = doc.createElement('button');
      probeBtn.id = 'ollamaProbeBtn';
      probeBtn.type = 'button';
      probeBtn.textContent = '探测本机 Ollama';
      const modelSel = doc.createElement('select');
      modelSel.id = 'ollamaModelSelect';
      modelSel.hidden = true;
      const ollamaGenBtn = doc.createElement('button');
      ollamaGenBtn.id = 'ollamaGenerateBtn';
      ollamaGenBtn.type = 'button';
      ollamaGenBtn.hidden = true;
      ollamaGenBtn.textContent = '用本机模型造法';
      const bStatus = doc.createElement('p');
      bStatus.id = 'externalBridgeStatus';
      bStatus.className = 'cost-hint';
      bRow1.append(ollamaInput, probeBtn, modelSel, ollamaGenBtn);

      probeBtn.onclick = async () => {
        try {
          probeBtn.disabled = true;
          bStatus.textContent = '正在探测本机 Ollama 模型…';
          const mod = await loadLocalOllamaBridge();
          const res = await mod.probeLocalOllama({ baseUrl: ollamaInput.value.trim() || undefined });
          if (!res.models.length) {
            bStatus.textContent = '已连上 Ollama，但未检测到已拉取的模型（请先 ollama pull）。';
            modelSel.hidden = true; ollamaGenBtn.hidden = true;
            return;
          }
          modelSel.replaceChildren(...res.models.map(id => new Option(id, id)));
          modelSel.hidden = false;
          ollamaGenBtn.hidden = false;
          bStatus.textContent = `已发现 ${res.models.length} 个本机模型，可直接一键造法。`;
        } catch (error) {
          bStatus.textContent = error.message || '探测本机 Ollama 失败';
        } finally {
          probeBtn.disabled = false;
        }
      };

      ollamaGenBtn.onclick = async () => {
        const text = reqInput?.value?.trim() || '';
        if (!text) { bStatus.textContent = '请先在上方输入框填写法术构思。'; return; }
        try {
          ollamaGenBtn.disabled = true;
          const mod = await loadLocalOllamaBridge();
          const res = await mod.forgeWithLocalOllama({
            baseUrl: ollamaInput.value.trim() || undefined,
            model: modelSel.value,
            request: text,
            tier: resolveTier(),
            trialSpell: runTrialSpell,
            onProgress: msg => { bStatus.textContent = msg; },
          });
          if (res.ok && res.entry) {
            bStatus.textContent = `本机模型造法成功：「${res.entry.name}」已入库。`;
            showResult(res.entry);
          } else bStatus.textContent = res.errorMessage || '本机模型造法失败';
        } catch (error) {
          bStatus.textContent = error.message || '本机模型调用失败';
        } finally {
          ollamaGenBtn.disabled = false;
        }
      };

      const bRow2 = doc.createElement('div');
      bRow2.className = 'bridge-row';
      const copyPromptBtn = doc.createElement('button');
      copyPromptBtn.id = 'copyExternalPromptBtn';
      copyPromptBtn.type = 'button';
      copyPromptBtn.textContent = '复制外置 AI 咒语提示词';
      const pasteArea = doc.createElement('textarea');
      pasteArea.id = 'externalSpellJsonInput';
      pasteArea.rows = 3;
      pasteArea.placeholder = '将任意免费网页 AI 返回的 JSON 粘贴于此，点击校验试演入库…';
      const importJsonBtn = doc.createElement('button');
      importJsonBtn.id = 'importExternalJsonBtn';
      importJsonBtn.type = 'button';
      importJsonBtn.textContent = '校验并试演入库';
      bRow2.append(copyPromptBtn, pasteArea, importJsonBtn);

      copyPromptBtn.onclick = async () => {
        const { buildExternalWebAiPrompt } = await loadToyPromptModule();
        const prompt = buildExternalWebAiPrompt({ request: reqInput?.value?.trim(), tier: resolveTier() });
        try {
          await globalThis.navigator?.clipboard?.writeText(prompt);
          bStatus.textContent = '已复制极简造法提示词！粘贴到任意网页 AI 后把返回 JSON 粘回下方即可。';
        } catch {
          pasteArea.value = prompt;
          bStatus.textContent = '剪贴板受限，已将提示词填入文本框供手动复制。';
        }
      };
      importJsonBtn.onclick = async () => {
        try {
          const { extractSpellJson } = await loadToyPromptModule();
          const candidate = extractSpellJson(pasteArea.value, { defaultTier: resolveTier() });
          const res = await runTrialSpell(candidate, { tier: resolveTier(), commit: true });
          if (res?.ok && res.entry) {
            bStatus.textContent = `外置咒语导入成功：「${res.entry.name}」已入库。`;
            showResult(res.entry);
          } else bStatus.textContent = `试演未通过：${res?.errorSummary || res?.error || '格式或数值不合规'}`;
        } catch (error) {
          bStatus.textContent = error.message || 'JSON 解析失败';
        }
      };

      bridge.append(bSum, bRow1, bRow2, bStatus);
      researchPanel.append(bridge);
    }
    /* TOY_STRIP_END */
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
    lastState = state;
    mountSharePanel();mountByokPanel();mountWaveBForgeControls();mountHallSection();if(!$('workshopSlotBar'))return;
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
  lastState = state;
  mountSharePanel();mountByokPanel();mountWaveBForgeControls();mountHallSection();
  globalThis.__ashwoodWorkshopForge?.syncForbiddenUi?.(state);
  if (hallSpells) renderHallCards();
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
  $('researchBase').replaceChildren(new Option('请选择要修改的魔法',''));
  for(const skill of [...(state?.library||[])].reverse())$('researchBase').add(new Option(`${skill.name} (v${skill.version||1})`,skill.id));
  $('researchBase').value=(state?.library||[]).some(s=>s.id===selected)?selected:'';
  const secondary=$('researchSecondary');
  if(secondary){const current=secondary.value;secondary.replaceChildren(new Option('选择副魔法 B',''));for(const skill of [...(state?.library||[])].reverse())secondary.add(new Option(`${skill.name} (v${skill.version||1})`,skill.id));secondary.value=(state?.library||[]).some(s=>s.id===current)?current:'';}
  const rows=[],desired=new Set();
  if(state?.library?.length===0){
    const empty=document.createElement('article');empty.className='library-empty';
    empty.textContent='还没有自创魔法。通过「断墙哨卡」后，在造法工坊写一句话或选标签拼魔法即可创造。';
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
    if(skill.forbidden){const fb=document.createElement('span');fb.className='fusion-badge forbidden-badge';fb.textContent='禁忌';head.append(fb);}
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
    const copyShare = document.createElement('button');
    copyShare.type = 'button';
    copyShare.className = 'share-copy-btn';
    copyShare.dataset.copyShare = skill.id;
    copyShare.textContent = '复制分享码';
    copyShare.onclick = () => copyShareCode(skill);
    const cardShare = document.createElement('button');
    cardShare.type = 'button';
    cardShare.className = 'share-card-btn';
    cardShare.dataset.shareCard = skill.id;
    cardShare.textContent = '技能卡';
    cardShare.onclick = () => void ensureShareCardDialog(skill);
    const visBtn = document.createElement('button');
    visBtn.type = 'button';
    visBtn.className = 'visibility-toggle-btn';
    const syncVisBtn = () => {
      const vis = getLocalSpellVisibility(skill.id);
      visBtn.dataset.visibility = vis;
      visBtn.textContent = vis === 'private' ? '仅自己' : '公开分享';
      visBtn.title = '切换此法术的分享可见性（本地偏好，在线广场启用后生效）';
    };
    syncVisBtn();
    visBtn.onclick = () => {
      const next = getLocalSpellVisibility(skill.id) === 'private' ? 'public' : 'private';
      writeLocalPlazaPrefsFallback({ spellVisibility: { [skill.id]: next } });
      void loadPlazaPrefs().then(m => m.setSpellVisibility(skill.id, next)).catch(() => {});
      syncVisBtn();
      showWorkshopToast(next === 'private' ? `已将「${skill.name}」设为仅自己可见` : `已将「${skill.name}」设为允许公开分享`);
    };
    row.append(copyShare, cardShare, visBtn);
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
  if(!jobs.length){$('researchJobs').innerHTML='<p class="jobs-empty">当前没有研究任务。输入魔法描述或展开选标签，即可在后台并行研发最多 3 项术式。</p>';return;}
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
