const ALL_SLOTS = ['q', 'e', '1', '2', '3', '4'];

/** 顶部临时战斗提示默认显示时长（秒）。 */
export const TOP_NOTICE_TTL = 4.5;

/** 裁定顶部单一临时提示槽位：优先级 capturedOffer > ambushBanner(4.5s) > heavyHitTip(4.5s)。 */
export function resolveTopNoticeSlot({
  inWorld = false,
  blocked = false,
  now = 0,
  ambushBanner = null,
  dismissedAmbushId = null,
  heavyHitTip = null,
  dismissedHeavyTipKey = '',
  capturedSpellOffer = null,
  dismissedOfferId = null,
  defeated = false,
} = {}) {
  const tipKey = heavyHitTip ? `${heavyHitTip.at ?? ''}:${heavyHitTip.attackerName ?? ''}:${heavyHitTip.spellName ?? ''}` : '';
  if (!inWorld || blocked) {
    return { slot: null, offerVisible: false, ambushVisible: false, tipVisible: false, tipKey };
  }
  const offerEligible = Boolean(capturedSpellOffer?.name) && capturedSpellOffer.id !== dismissedOfferId;
  const ambushEligible = Boolean(ambushBanner?.title) && ambushBanner.id !== dismissedAmbushId
    && (!Number.isFinite(ambushBanner.at) || now - ambushBanner.at <= TOP_NOTICE_TTL);
  const tipEligible = Boolean(heavyHitTip?.counterTip) && tipKey !== dismissedHeavyTipKey
    && (Boolean(defeated) || !Number.isFinite(heavyHitTip.at) || now - heavyHitTip.at <= TOP_NOTICE_TTL);
  if (offerEligible) {
    return { slot: 'capturedOffer', offerVisible: true, ambushVisible: false, tipVisible: false, tipKey };
  }
  if (ambushEligible) {
    return { slot: 'ambushBanner', offerVisible: false, ambushVisible: true, tipVisible: false, tipKey };
  }
  if (tipEligible) {
    return { slot: 'heavyHitTip', offerVisible: false, ambushVisible: false, tipVisible: true, tipKey };
  }
  return { slot: null, offerVisible: false, ambushVisible: false, tipVisible: false, tipKey };
}

/** 限制移动端目标条芯片数量并返回溢出数，确保单行不换行。 */
export function capTargetIntelChips(chips, maxVisible = 2) {
  const list = Array.isArray(chips) ? chips.filter(Boolean) : [];
  const cap = Math.max(0, Math.floor(Number(maxVisible) || 0));
  return { visible: list.slice(0, cap), overflow: Math.max(0, list.length - cap) };
}

/** 触屏交互控件实时矩形采集选择器，供提示条自动避让自定义按键布局。 */
export const TOUCH_CONTROL_HIT_SELECTOR = '#mobileControlsRoot [data-layout-id], #mobilePauseBtn, #mobileAttackBtn, #mobileDashBtn, #mobileInteractBtn, #mobileBorrowedBtn, #mobileSkillWheel button';

/** 采集当前可见的触屏控件包围盒（跳过隐藏节点及隐藏父容器）。 */
export function collectVisibleControlRects(doc = globalThis.document, { offsetTop = 0, exclude = null } = {}) {
  const root = doc?.getElementById?.('mobileControlsRoot');
  if (root?.hidden) return [];
  const nodes = doc?.querySelectorAll?.(TOUCH_CONTROL_HIT_SELECTOR);
  if (!nodes) return [];
  const out = [];
  for (const node of Array.from(nodes)) {
    if (!node || node === exclude || node.hidden || node.closest?.('[hidden]')) continue;
    const rect = node.getBoundingClientRect?.();
    if (!rect || !(rect.width > 1) || !(rect.height > 1)) continue;
    if (!Number.isFinite(rect.top) || !Number.isFinite(rect.bottom) || !Number.isFinite(rect.left) || !Number.isFinite(rect.right)) continue;
    out.push({
      left: rect.left,
      right: rect.right,
      top: rect.top - offsetTop,
      bottom: rect.bottom - offsetTop,
      width: rect.width,
      height: rect.height,
    });
  }
  return out;
}

/** 计算避开自定义触屏控件后的面板 top 值；仅在矩形发生重叠时向下顺移并夹紧至视口安全区内。 */
export function computeAutoDodgeTop({
  top = 0,
  left = 0,
  width = 220,
  height = 28,
  controlRects = [],
  gap = 6,
  minTop = 8,
  maxTop = null,
} = {}) {
  const safeLeft = Number.isFinite(left) ? left : 0;
  const safeRight = safeLeft + Math.max(0, Number(width) || 0);
  const safeHeight = Math.max(0, Number(height) || 0);
  let nextTop = Math.max(minTop, Math.ceil(Number(top) || 0));
  const rects = (Array.isArray(controlRects) ? controlRects : [])
    .filter(r => r && r.width > 1 && r.height > 1
      && Number.isFinite(r.left) && Number.isFinite(r.right)
      && Number.isFinite(r.top) && Number.isFinite(r.bottom))
    .sort((a, b) => a.top - b.top);
  for (let i = 0; i < rects.length; i += 1) {
    let shifted = false;
    const bottom = nextTop + safeHeight;
    for (const r of rects) {
      if (r.right > safeLeft && r.left < safeRight && r.bottom > nextTop && r.top < bottom) {
        const candidate = Math.ceil(r.bottom + gap);
        if (candidate > nextTop) {
          nextTop = candidate;
          shifted = true;
        }
      }
    }
    if (!shifted) break;
  }
  if (Number.isFinite(maxTop)) {
    nextTop = Math.min(nextTop, Math.max(minTop, Math.floor(maxTop - safeHeight)));
  }
  return nextTop;
}

/** 根据左侧同列可见锚点矩形计算竖屏 #targetInfo 顶部坐标；传入 controlRects 时自动避开自定义按键。 */
export function computePortraitTargetInfoTop({
  hudTop = 0,
  rects = [],
  gap = 4,
  minTop = 8,
  controlRects = [],
  panelLeft = 6,
  panelWidth = 240,
  panelHeight = 28,
  dodgeGap = 6,
  maxTop = null,
} = {}) {
  let bottom = 0;
  for (const rect of Array.isArray(rects) ? rects : []) {
    if (!rect || !(rect.width > 1) || !(rect.height > 1) || !Number.isFinite(rect.bottom)) continue;
    if (rect.bottom > bottom) bottom = rect.bottom;
  }
  const baseTop = Math.max(minTop, Math.ceil(bottom - hudTop + gap));
  if (!Array.isArray(controlRects) || !controlRects.length) return baseTop;
  return computeAutoDodgeTop({
    top: baseTop,
    left: panelLeft,
    width: panelWidth,
    height: panelHeight,
    controlRects,
    gap: dodgeGap,
    minTop,
    maxTop,
  });
}

/** 判断页面是否存在模态框、原生 dialog 或全屏覆盖层。 */
export function isAnyModalVisible(doc = globalThis.document, extraBlocked = false) {
  if (extraBlocked) return true;
  if (!doc) return false;
  const dialogs = typeof doc.getElementsByTagName === 'function' ? doc.getElementsByTagName('dialog') : null;
  if (dialogs) {
    for (let i = 0; i < dialogs.length; i += 1) {
      if (dialogs[i]?.open) return true;
    }
  } else if (doc.querySelector?.('dialog[open]')) {
    return true;
  }
  for (const id of ['abyssBoonOverlay', 'tierUpgradeOverlay', 'abyssBuffOverlay']) {
    const node = doc.getElementById?.(id);
    if (node && !node.hidden) return true;
  }
  const eventPanel = doc.getElementById?.('v45EndgameHud')?.querySelector?.('.v45-eg-event');
  return Boolean(eventPanel && !eventPanel.hidden);
}

/** 展开目标对策卡或进行触屏操作时，若试炼指引已展开则自动收起。 */
export function collapseTrialGuideIfOpen(doc = globalThis.document) {
  const guideBar = doc?.getElementById?.('trialGuideBar');
  if (!guideBar || guideBar.hidden || guideBar.classList?.contains?.('is-collapsed')) return false;
  const guideToggle = doc?.getElementById?.('trialGuideToggle');
  if (guideToggle?.getAttribute?.('aria-expanded') !== 'true') return false;
  if (typeof guideToggle.click === 'function') guideToggle.click();
  else guideToggle.onclick?.();
  return true;
}

/** 判定 Raid 清房胶囊与深渊每 3 层修整 / 每 5 层首领后间歇胶囊。 */
export function resolveRestRefactorPill(state, { workshopOpen = false } = {}) {
  if (!state || state.location !== 'world' || workshopOpen || state.combat?.defeated) return null;
  if ((state.profile?.tier ?? 0) < 1) return null;
  const mission = state.mission;
  if (!mission) return null;
  if (Array.isArray(mission.pendingBoonChoice) && mission.pendingBoonChoice.length > 0) return null;
  const hasLiveEnemy = (state.combat?.enemies || []).some(e => e && e.hp > 0 && !e.dead);
  if (mission.gauntlet) {
    const room = mission.rooms?.[mission.roomIndex];
    if (room?.cleared === true && !hasLiveEnemy) {
      return { show: true, kind: 'raid-clear', text: '本房已肃清 · 可重构法术' };
    }
    return null;
  }
  if (mission.abyss) {
    const room = mission.rooms?.[0];
    const floor = Number(mission.floor) || 1;
    const isBossIntermission = (Boolean(room?.boss) || floor % 5 === 0) && room?.cleared === true;
    if (isBossIntermission && !hasLiveEnemy) {
      return { show: true, kind: 'abyss-boss', text: '首领已击破 · 可重构法术' };
    }
    const isRestIntermission = Boolean(room?.rest) || (floor % 3 === 0 && room?.cleared === true);
    if (isRestIntermission && !hasLiveEnemy) {
      return { show: true, kind: 'abyss-rest', text: '深渊修整 · 可重构法术' };
    }
    return null;
  }
  return null;
}

/** 构造全模式阵亡结算摘要与重开入参。 */
export function buildDefeatSummary(state) {
  if (!state || state.location !== 'world' || !state.combat?.defeated) return null;
  const taken = state.combat?.telemetry?.run?.taken || {};
  const mission = state.mission;
  let retryPayload;
  if (mission?.kind === 'trial' && mission.id) {
    retryPayload = { id: mission.id };
  } else if (mission?.id === 'R') {
    retryPayload = mission.gauntlet === false ? { id: 'R', gauntlet: false } : { id: 'R' };
  } else if (mission?.abyss || mission?.kind === 'abyss') {
    retryPayload = { id: 'ABYSS' };
  } else if (mission?.kind === 'range') {
    retryPayload = { id: 'RANGE' };
  } else {
    retryPayload = { id: state.world?.id || 'A' };
  }
  const topThreats = Array.isArray(taken.topThreats) ? taken.topThreats.slice(0, 2) : [];
  return {
    totalTaken: Number(taken.total || 0),
    melee: Number(taken.melee || 0),
    projectile: Number(taken.projectile || 0),
    environment: Number(taken.environment || 0),
    shieldBlocked: Number(taken.shieldBlocked || 0),
    topThreats,
    retryPayload,
  };
}

/** 读取本地存储中的布尔偏好（无头或禁用存储环境安全回退）。 */
function readPref(key, fallback = false) {
  try {
    const value = globalThis.localStorage?.getItem(key);
    if (value === '1') return true;
    if (value === '0') return false;
  } catch {}
  return fallback;
}

/** 写入本地存储偏好。 */
function writePref(key, value) {
  try {
    globalThis.localStorage?.setItem(key, value ? '1' : '0');
  } catch {}
}

/** 根据档案字段判定指定法术槽是否已解锁（与 src/economy.mjs 保持一致）。 */
function unlockedSlotsFor(profile) {
  if (!profile) return null;
  const hasQ = (profile.tier ?? 0) >= 1 || Boolean(profile.sparkAwakened);
  const hasE = (profile.tier ?? 0) >= 2 || Boolean(profile.windAwakened);
  const extra = Math.min(4, profile.upgrades?.extraSlots || 0);
  return ALL_SLOTS.filter((slot, index) => (index === 0 ? hasQ : index === 1 ? hasE : hasE && index - 1 <= extra));
}

/** 构建薄挂载战斗 HUD 布局控制器：底部一体化战区、四角瘦身与 Tab 极简视野切换。 */
export function createHudLayout({ doc = globalThis.document, onTone, showEvent } = {}) {
  const get = id => doc?.getElementById?.(id) ?? null;
  const triggerClick = node => {
    if (!node) return;
    if (typeof node.click === 'function') node.click();
    else node.onclick?.();
  };
  const make = (tag, id, className, text = '') => {
    const node = doc.createElement(tag);
    if (id) node.id = id;
    if (className) node.className = className;
    if (text) node.textContent = text;
    return node;
  };
  const worldHud = get('worldHud');
  const playArea = get('playArea');
  let body = doc?.body ?? doc?.querySelector?.('body') ?? null;
  if (!body && worldHud) {
    let cursor = worldHud;
    while (cursor?.parentElement) cursor = cursor.parentElement;
    if ((cursor?.tagName || cursor?.tag || '').toUpperCase() === 'BODY') body = cursor;
  }

  // 记录被临时搬移的原有静态节点及其原始锚点，离开世界或 dispose 时精确归位。
  const relocations = new Map();
  const createdNodes = [];
  const originalText = new Map();

  /** 替换静态提示文字，并保留卸载时需要恢复的原文。 */
  function replaceText(node, text) {
    originalText.set(node, node.textContent);
    node.textContent = text;
  }
  function relocate(node, targetParent, beforeNode = null) {
    if (!node || !targetParent) return;
    if (!relocations.has(node)) {
      const parent = node.parentElement ?? null;
      let nextSibling = node.nextElementSibling ?? null;
      if (!nextSibling && parent?.children) {
        const list = Array.from(parent.children);
        const idx = list.indexOf(node);
        if (idx >= 0) nextSibling = list[idx + 1] ?? null;
      }
      relocations.set(node, { parent, nextSibling });
    }
    if (node.parentElement !== targetParent) {
      targetParent.insertBefore(node, beforeNode);
    }
  }
  function restoreNode(node) {
    const record = relocations.get(node);
    if (!record?.parent) return;
    const before = record.nextSibling && record.nextSibling.parentElement === record.parent ? record.nextSibling : null;
    record.parent.insertBefore(node, before);
  }
  function restoreAll() {
    for (const node of [...relocations.keys()].reverse()) restoreNode(node);
  }

  let minimal = readPref('ashwood.minimalHud', false);
  let locationDetailsOpen = false;
  let mapDrawerOpen = false;
  let mapCollapsed = false;
  let menuExpanded = false;
  let menuAutoCollapseTimer = null;
  const MENU_IDLE_MS = 6000;

  let combatDock, statusRow, vitalsRow, actionRow, debuffHud;
  let debuffSignature;
  let dockObserver;
  let inWorld = false;
  let lastDockHeight = null;
  let dockMeasured = false;
  let prevStatusHidden = null;
  let quickBar, menuToggleBtn, minimalBtn, quickWorkshopBtn, quickHelpBtn, quickLayoutBtn, quickCampBtn, quickSkipBtn, drawerSaveBtn, drawerLayoutBtn;
  let locationPanel, locationDetailBtn;
  let mapPanel, mapHeading, mapToolsBtn, mapDrawer;
  let helpKeyRow;
  let campSaveBtn;
  const cleanups = [];
  const win = doc?.defaultView ?? globalThis.window;

  const researchCapsule = get('researchCapsule');
  const relicChoiceCapsule = get('relicChoiceCapsule');

  /** 清除战斗坞实测高度，让提示回退到样式表的默认位置。 */
  function clearDockHeight() {
    if (lastDockHeight === '') return;
    lastDockHeight = '';
    playArea?.style?.removeProperty?.('--v4-dock-h');
    doc?.documentElement?.style?.removeProperty?.('--v4-dock-h');
  }

  /** 同步可见战斗坞的高度，供事件提示和增幅按钮定位；优先消费 ResizeObserver 已计算尺寸避免回流。 */
  function syncDockHeight(entries) {
    const entry = Array.isArray(entries) ? entries[0] : null;
    const observedHeight = entry
      ? (entry.borderBoxSize?.[0]?.blockSize ?? entry.borderBoxSize?.blockSize ?? entry.contentRect?.height)
      : null;
    const height = inWorld && combatDock && !combatDock.hidden
      ? (Number.isFinite(observedHeight) ? observedHeight
        : combatDock.getBoundingClientRect?.()?.height || combatDock.offsetHeight || 0)
      : 0;
    if (!(height > 0)) {
      clearDockHeight();
      return;
    }
    dockMeasured = true;
    const value = `${Math.ceil(height)}px`;
    if (lastDockHeight === value) return;
    lastDockHeight = value;
    playArea?.style?.setProperty?.('--v4-dock-h', value);
    doc?.documentElement?.style?.setProperty?.('--v4-dock-h', value);
  }

  function applyMinimalState(persist = false) {
    body?.classList?.toggle?.('v4-minimal-hud', minimal);
    worldHud?.classList?.toggle?.('is-minimal-hud', minimal);
    if (minimalBtn) {
      minimalBtn.setAttribute('aria-pressed', String(minimal));
      const touch = doc?.documentElement?.dataset?.touchMode === '1';
      minimalBtn.textContent = minimal ? (touch ? '面板' : 'Tab 面板') : (touch ? '极简' : 'Tab 极简');
      minimalBtn.title = minimal ? '恢复完整战术与探索面板 [Tab]' : '隐藏非战斗面板，释放最大视野 [Tab]';
    }
    if (persist) writePref('ashwood.minimalHud', minimal);
  }

  function clearMenuTimer() {
    if (menuAutoCollapseTimer != null) {
      (win?.clearTimeout ?? clearTimeout)(menuAutoCollapseTimer);
      menuAutoCollapseTimer = null;
    }
  }
  function scheduleMenuAutoCollapse() {
    clearMenuTimer();
    if (!menuExpanded) return;
    if (doc?.documentElement?.dataset?.touchMode !== '1') return;
    const setT = win?.setTimeout ?? setTimeout;
    menuAutoCollapseTimer = setT(() => {
      menuAutoCollapseTimer = null;
      if (menuExpanded && doc?.documentElement?.dataset?.touchMode === '1') {
        menuExpanded = false;
        applyMenuState();
      }
    }, MENU_IDLE_MS);
    menuAutoCollapseTimer?.unref?.();
  }
  function applyMenuState() {
    const touch = doc?.documentElement?.dataset?.touchMode === '1';
    const nextCollapsed = touch && !menuExpanded;
    const prevCollapsed = Boolean(quickBar?.classList?.contains?.('is-menu-collapsed'));
    const changed = nextCollapsed !== prevCollapsed || Boolean(quickBar?.classList?.contains?.('is-menu-expanded')) !== (touch && menuExpanded);
    if (quickBar) {
      quickBar.classList?.toggle?.('is-menu-collapsed', nextCollapsed);
      quickBar.classList?.toggle?.('is-menu-expanded', touch && menuExpanded);
    }
    if (menuToggleBtn) {
      menuToggleBtn.hidden = !touch;
      menuToggleBtn.setAttribute('aria-expanded', String(menuExpanded));
      menuToggleBtn.textContent = menuExpanded ? '收起' : '☰';
    }
    if (quickSkipBtn) {
      quickSkipBtn.hidden = !touch || !quickSkipBtn.dataset?.needed;
    }
    if (quickLayoutBtn) {
      quickLayoutBtn.hidden = !touch;
    }
    if (drawerLayoutBtn) {
      drawerLayoutBtn.hidden = !touch;
    }
    if (changed) {
      doc?.dispatchEvent?.(new CustomEvent('ashwood:hud-menu-toggle', { detail: { expanded: menuExpanded } }));
    }
  }
  function collapseTransientUi() {
    const touch = doc?.documentElement?.dataset?.touchMode === '1';
    if (!touch) return;
    let changed = false;
    if (menuExpanded) {
      menuExpanded = false;
      changed = true;
    }
    if (mapDrawerOpen) {
      mapDrawerOpen = false;
      applyMapDrawer();
    }
    if (changed) applyMenuState();
    clearMenuTimer();
    collapseTrialGuideIfOpen(doc);
  }
  function applyMapCollapsed() {
    if (!mapPanel) return;
    mapPanel.classList?.toggle?.('is-map-collapsed', mapCollapsed);
    if (mapHeading) mapHeading.setAttribute?.('aria-expanded', String(!mapCollapsed));
  }

  function applyLocationDetails() {
    if (!locationPanel || !locationDetailBtn) return;
    locationPanel.classList?.toggle?.('is-compact', !locationDetailsOpen);
    locationDetailBtn.setAttribute('aria-expanded', String(locationDetailsOpen));
    locationDetailBtn.textContent = locationDetailsOpen ? '收起 ▴' : '详情 ▾';
  }

  function applyMapDrawer() {
    if (!mapDrawer || !mapToolsBtn) return;
    mapDrawer.hidden = !mapDrawerOpen;
    mapToolsBtn.setAttribute('aria-expanded', String(mapDrawerOpen));
    mapToolsBtn.setAttribute('aria-pressed', String(mapDrawerOpen));
  }

  if (worldHud) {
    // 1. 底部一体化战斗坞（状态徽标 -> 血蓝/闪避 -> 六槽技能 + V 秘典）
    combatDock = make('section', 'v4CombatDock', 'v4-combat-dock');
    statusRow = make('div', 'v4CombatStatusRow', 'v4-combat-status-row');
    vitalsRow = make('div', 'v4CombatVitalsRow', 'v4-combat-vitals-row');
    actionRow = make('div', 'v4CombatActionRow', 'v4-combat-action-row');
    combatDock.append(statusRow, vitalsRow, actionRow);
    worldHud.append(combatDock);
    createdNodes.push(combatDock);
    if (typeof ResizeObserver === 'function') {
      dockObserver = new ResizeObserver(entries => syncDockHeight(entries));
      dockObserver.observe(combatDock);
    }

    relocate(get('combatStatusHud'), statusRow);
    debuffHud = make('div', 'v4DebuffHud', 'v4-debuff-hud');
    debuffHud.setAttribute('role', 'status');
    debuffHud.setAttribute('aria-label', '环境与敌方负面状态');
    debuffHud.hidden = true;
    statusRow.append(debuffHud);
    createdNodes.push(debuffHud);
    relocate(get('relicCombatHint'), statusRow);
    for (const id of ['health', 'dashHud']) relocate(get(id), vitalsRow);
    for (const id of ['magicBar', 'borrowedSkillButton']) relocate(get(id), actionRow);

    // 2. 左上角快捷胶囊栏（替代局内隐藏的页头导航）
    quickBar = make('div', 'v4QuickBar', 'v4-quick-bar');
    menuToggleBtn = make('button', 'v4MobileMenuToggle', 'v4-quick-btn v4-mobile-menu-toggle', '☰');
    menuToggleBtn.type = 'button';
    menuToggleBtn.setAttribute('aria-label', '展开或收起快捷菜单');
    menuToggleBtn.setAttribute('aria-expanded', 'false');
    menuToggleBtn.hidden = doc?.documentElement?.dataset?.touchMode !== '1';
    menuToggleBtn.onclick = () => {
      menuExpanded = !menuExpanded;
      applyMenuState();
      if (menuExpanded) scheduleMenuAutoCollapse();
      else clearMenuTimer();
      onTone?.('tab');
    };
    minimalBtn = make('button', 'v4MinimalToggle', 'v4-quick-btn', 'Tab 极简');
    minimalBtn.type = 'button';
    minimalBtn.onclick = () => {
      toggleMinimal();
      scheduleMenuAutoCollapse();
      onTone?.('tab');
    };
    quickWorkshopBtn = make('button', 'v4QuickWorkshop', 'v4-quick-btn v4-quick-secondary', 'R 工坊');
    quickWorkshopBtn.type = 'button';
    quickWorkshopBtn.title = '打开前哨法术工坊 [R]';
    quickWorkshopBtn.onclick = () => {
      menuExpanded = false;
      applyMenuState();
      clearMenuTimer();
      triggerClick(get('magicButton'));
    };

    quickHelpBtn = make('button', 'v4QuickHelp', 'v4-quick-btn v4-quick-secondary', 'H 键位');
    quickHelpBtn.type = 'button';
    quickHelpBtn.title = '查看键位与操作说明 [H]';
    quickHelpBtn.onclick = () => {
      menuExpanded = false;
      applyMenuState();
      clearMenuTimer();
      triggerClick(get('helpButton'));
    };

    quickLayoutBtn = make('button', 'v4QuickLayout', 'v4-quick-btn v4-quick-secondary', '布局');
    quickLayoutBtn.type = 'button';
    quickLayoutBtn.hidden = doc?.documentElement?.dataset?.touchMode !== '1';
    quickLayoutBtn.title = '自定义触屏按键位置、大小与透明度';
    quickLayoutBtn.onclick = () => {
      menuExpanded = false;
      applyMenuState();
      clearMenuTimer();
      doc?.dispatchEvent?.(new CustomEvent('ashwood:open-touch-layout'));
    };

    quickSkipBtn = make('button', 'v4QuickSkipTrials', 'v4-quick-btn v4-quick-secondary v4-quick-skip', '跳过教学');
    quickSkipBtn.type = 'button';
    quickSkipBtn.hidden = true;
    quickSkipBtn.title = '跳过五阶教学试炼，开放全部玩法';
    quickSkipBtn.onclick = () => {
      menuExpanded = false;
      applyMenuState();
      clearMenuTimer();
      doc?.dispatchEvent?.(new CustomEvent('ashwood:skip-trials-request'));
    };

    quickCampBtn = make('button', 'v4QuickCamp', 'v4-quick-btn v4-quick-primary', 'M 返营');
    quickCampBtn.type = 'button';
    quickCampBtn.title = '返回前哨据点 [M]';
    quickCampBtn.onclick = () => triggerClick(get('campButton'));

    quickBar.append(menuToggleBtn, minimalBtn, quickWorkshopBtn, quickHelpBtn, quickLayoutBtn, quickSkipBtn, quickCampBtn);
    worldHud.append(quickBar);
    createdNodes.push(quickBar);
    applyMenuState();
    const onTouchActivity = () => collapseTransientUi();
    doc?.addEventListener?.('ashwood:touch-action-activity', onTouchActivity);
    cleanups.push(() => doc?.removeEventListener?.('ashwood:touch-action-activity', onTouchActivity));

    // 3. 左上位置卡片默认折叠低频信息
    locationPanel = doc.querySelector('.location-panel');
    if (locationPanel) {
      locationDetailBtn = make('button', 'v4LocationDetailToggle', 'v4-panel-mini-btn', '详情 ▾');
      locationDetailBtn.type = 'button';
      locationDetailBtn.title = '展开或收起世界坐标、路线与环境详情';
      locationDetailBtn.onclick = () => {
        locationDetailsOpen = !locationDetailsOpen;
        applyLocationDetails();
        onTone?.('tab');
      };
      const floorLine = locationPanel.querySelector('.floor-line');
      if (floorLine) floorLine.append(locationDetailBtn);
      else locationPanel.append(locationDetailBtn);
      createdNodes.push(locationDetailBtn);
      applyLocationDetails();
    }

    // 4. 右上小地图面板瘦身：把天色/音量、图例与运行信息收进默认关闭的抽屉
    mapPanel = doc.querySelector('.map-panel');
    if (mapPanel) {
      mapHeading = mapPanel.querySelector?.('.map-heading') ?? null;
      if (mapHeading) {
        mapHeading.setAttribute?.('role', 'button');
        mapHeading.setAttribute?.('tabindex', '0');
        mapHeading.setAttribute?.('aria-expanded', 'true');
        mapHeading.title = '点击展开或收起小地图';
        const toggleMap = () => {
          mapCollapsed = !mapCollapsed;
          applyMapCollapsed();
          onTone?.('tab');
        };
        mapHeading.onclick = toggleMap;
        mapHeading.onkeydown = e => {
          if (e.key === 'Enter' || e.key === ' ') { e.preventDefault?.(); toggleMap(); }
        };
        cleanups.push(() => { mapHeading.onclick = null; mapHeading.onkeydown = null; });
      }
      relocate(get('floorStack'), mapPanel, mapPanel.firstChild ?? null);
      mapToolsBtn = make('button', 'v4MapToolsToggle', 'v4-panel-mini-btn', '⚙ 环境');
      mapToolsBtn.type = 'button';
      mapToolsBtn.title = '展开或收起天色、音量、图例与运行信息';
      mapToolsBtn.onclick = () => {
        mapDrawerOpen = !mapDrawerOpen;
        applyMapDrawer();
        onTone?.('tab');
      };
      const tacticalControls = mapPanel.querySelector('.tactical-controls');
      if (tacticalControls) tacticalControls.append(mapToolsBtn);
      else mapPanel.append(mapToolsBtn);
      createdNodes.push(mapToolsBtn);

      mapDrawer = make('div', 'v4MapDrawer', 'v4-map-drawer');
      const stationProtocols = get('stationProtocols');
      mapPanel.insertBefore(mapDrawer, stationProtocols && stationProtocols.parentElement === mapPanel ? stationProtocols : null);
      createdNodes.push(mapDrawer);

      const mapLegend = (mapPanel.children
        ? Array.from(mapPanel.children).find(node => (node.tagName || node.tag || '').toUpperCase() === 'P')
        : null) ?? mapPanel.querySelector?.('p');
      relocate(mapLegend, mapDrawer);
      relocate(get('v4EnvBar'), mapDrawer);
      relocate(get('diagnosticsButton'), mapDrawer);
      relocate(get('diagnostics'), mapDrawer);
      drawerLayoutBtn = make('button', 'v4DrawerLayoutBtn', 'small v4-drawer-save-btn v4-drawer-layout-btn', '自定义按键布局');
      drawerLayoutBtn.type = 'button';
      drawerLayoutBtn.hidden = doc?.documentElement?.dataset?.touchMode !== '1';
      drawerLayoutBtn.onclick = () => {
        mapDrawerOpen = false;
        applyMapDrawer();
        doc?.dispatchEvent?.(new CustomEvent('ashwood:open-touch-layout'));
      };
      drawerSaveBtn = make('button', 'v4DrawerSaveBtn', 'small v4-drawer-save-btn', '手动同步存档');
      drawerSaveBtn.type = 'button';
      drawerSaveBtn.onclick = () => triggerClick(get('saveButton'));
      mapDrawer.append(drawerLayoutBtn, drawerSaveBtn);
      applyMapDrawer();
    }
    const campSidebar = doc.querySelector?.('.camp-sidebar');
    if (campSidebar && !get('v4CampSaveBtn')) {
      campSaveBtn = make('button', 'v4CampSaveBtn', 'v4-camp-save-btn quiet', '↻ 同步');
      campSaveBtn.type = 'button';
      campSaveBtn.title = '手动同步存档';
      campSaveBtn.setAttribute?.('aria-label', '手动同步存档');
      campSaveBtn.onclick = () => triggerClick(get('saveButton'));
      const tierHead = campSidebar.querySelector?.('.tier-head');
      if (tierHead) tierHead.append(campSaveBtn);
      else campSidebar.append(campSaveBtn);
      createdNodes.push(campSaveBtn);
    }

    const pauseBanner = get('pauseBanner');
    if (pauseBanner) {
      relocate(pauseBanner, doc.querySelector?.('.v4-world-top'));
      replaceText(pauseBanner, doc.documentElement?.dataset?.touchMode === '1'
        ? '// TACTICAL PAUSE · 战术暂停中 — 点击继续' : '// TACTICAL PAUSE · 战术暂停中 — 按 T 继续');
      pauseBanner.onclick = () => get('pauseButton')?.click();
    }
  }

  // 更新冻结页面中的返营键位、旧词「剑意」与 V1 操作说明弹窗。
  const campKey = get('campButton')?.querySelector?.('kbd');
  if (campKey?.textContent === 'B') replaceText(campKey, 'M');
  const statusHud = get('combatStatusHud');
  if (statusHud?.getAttribute?.('aria-label')?.includes('剑意')) {
    statusHud.setAttribute('aria-label', '把控与元素状态');
  }
  const hubWorkshop = get('hubWorkshop');
  for (const pNode of hubWorkshop?.querySelectorAll?.('p') ?? []) {
    if (pNode.childNodes) {
      for (const child of Array.from(pNode.childNodes)) {
        if (child.nodeType === 3 && child.textContent?.includes('3 层剑意')) {
          replaceText(child, child.textContent.replaceAll('3 层剑意', '3 层把控'));
        }
      }
    } else if (pNode.textContent?.includes('3 层剑意')) {
      replaceText(pNode, pNode.textContent.replaceAll('3 层剑意', '3 层把控'));
    }
  }

  const helpDialog = get('helpDialog');
  let restoredHelp = null;
  const helpHeading = helpDialog?.querySelector?.('h2');
  if (helpHeading?.textContent === '一座前哨，三层空间') {
    replaceText(helpHeading, '灰林前哨 · 探索与战斗指南');
    const helpOl = helpDialog?.querySelector?.('ol');
    const savedOlChildren = helpOl ? Array.from(helpOl.children) : null;
    if (helpOl) {
      const steps = [
        '从前哨裂隙大厅出发，依次挑战五阶教学试炼、七房随机区域行动、无尽深渊螺旋或持久大世界。',
        '场景含 B1 地下、1F 地面、2F 高台与断崖；楼板和实墙会阻挡弹道，可通过门窗、楼梯或高台边缘跨层施法。',
        '鼠标瞄准后左键挥砍三段剑技（长剑 / 重剑 / 细剑各有冲刺斩与奥义）；Shift 疾跑，Space 双段闪避（极限闪避回魔并叠「把控」）。',
        'Q / E / 1–4 施放工坊装配法术，V 施放石碑借用的制式秘典；长按法术键 0.55 秒或攒满 3 层「把控」可触发强化过载。',
        '靠近终端、石碑或倒地伙伴按 F 交互；按 R 打开法术工坊，按 M 返回据点切换世界或整备强化。',
      ];
      const touchSteps = [
        '拖动左下摇杆移动，推满外圈自动疾跑；点右下「挥剑」自动锁敌连砍，按住上滑至锁槽可开启自动挥剑（无怪不减速，轻点取消）。',
        '点右侧技能键施放工坊装配的法术，拖动可精准瞄准，长按 0.55 秒或攒满 3 层「把控」触发强化过载，拖到取消区松手可撤回。',
        '靠近终端、石碑或倒地伙伴点「交互」；点左上「☰」可打开工坊、自定义竖/横屏按键布局或返营。',
      ];
      const items = steps.map((line, index) => make('li', '', index >= 2 ? 'help-pc-only' : '', line));
      items.push(...touchSteps.map(line => make('li', '', 'help-touch-only', line)));
      helpOl.replaceChildren(...items);
    }
    const helpNote = Array.from(helpDialog?.querySelectorAll?.('p') ?? []).find(node => node.textContent?.includes('屋顶和挡住角色的上层'));
    if (helpNote) {
      replaceText(helpNote, '屋顶与遮挡角色的上层建筑会自动切开视野；实体墙体、完整楼板与枯藤仍阻挡攻击。远处区块与暂离世界保留进度。');
    }
    const helpKeysEl = doc?.querySelector?.('#helpDialog .help-keys');
    const savedKeysChildren = helpKeysEl ? Array.from(helpKeysEl.children) : null;
    if (helpKeysEl) {
      const keyRows = [
        [['W A S D', '移动'], ['Shift', '常态疾跑'], ['Space', '双段闪避'], ['滚轮', '缩放'], ['C', '复位镜头']],
        [['左键', '三段剑技 / 冲刺斩'], ['Q E 1–4', '装配法术'], ['V', '借用秘典（长按过载）'], ['F', '交互 / 唤醒']],
        [['M', '返营'], ['R', '法术工坊'], ['K', '实战数据'], ['H', '操作指南'], ['T', '战术暂停'], ['G', '悬停检视'], ['Tab', '极简视野']],
      ].map(pairs => {
        const p = make('p', 'v4HelpKeysRow');
        pairs.forEach(([kbd, label], index) => {
          if (index > 0) p.append(make('span', '', '', '　'));
          p.append(make('kbd', '', '', kbd), make('span', '', '', ' ' + label));
        });
        return p;
      });
      helpKeysEl.replaceChildren(...keyRows);
    }
    restoredHelp = () => {
      if (helpOl && savedOlChildren) helpOl.replaceChildren(...savedOlChildren);
      if (helpKeysEl && savedKeysChildren) helpKeysEl.replaceChildren(...savedKeysChildren);
    };
  } else {
    for (const key of helpDialog?.querySelectorAll?.('kbd') ?? []) {
      if (key.textContent === 'B') replaceText(key, 'M');
    }
    for (const item of helpDialog?.querySelectorAll?.('li') ?? []) {
      const nodes = item.childNodes ? Array.from(item.childNodes).filter(node => node.nodeType === 3) : [item];
      for (const node of nodes) {
        if (node.textContent?.includes('B 返营')) replaceText(node, node.textContent.replaceAll('B 返营', 'M 返营'));
      }
    }
  }

  // 5. 对未被 V4 覆写的轻量旧说明节点补充 V / Tab 键位
  const helpKeys = doc?.querySelector?.('#helpDialog .help-keys');
  if (!restoredHelp && helpKeys && !get('v4HelpKeysExtra')) {
    helpKeyRow = make('p', 'v4HelpKeysExtra');
    helpKeyRow.append(
      make('kbd', '', '', 'V'),
      make('span', '', '', ' 借用秘典（长按过载）　'),
      make('kbd', '', '', 'K'),
      make('span', '', '', ' 实战数据　'),
      make('kbd', '', '', 'Tab'),
      make('span', '', '', ' 切换极简战斗视野'),
    );
    helpKeys.append(helpKeyRow);
    createdNodes.push(helpKeyRow);
  }

  applyMinimalState(false);

  const slotLabels = new Map();
  const slotCdStates = new Map();
  const CD_FLASH_MS = 520;
  const CD_CUT_FLASH_MS = 260;
  const CD_CUT_POP_MS = 560;
  const MANA_DENY_MS = 180;
  const clamp01 = v => Math.min(1, Math.max(0, v));
  const setCssVar = (el, key, value) => {
    if (!el?.style) return;
    if (typeof el.style.setProperty === 'function') el.style.setProperty(key, value);
    else el.style[key] = value;
  };
  const clearCssVar = (el, key) => {
    if (!el?.style) return;
    if (typeof el.style.removeProperty === 'function') el.style.removeProperty(key);
    else delete el.style[key];
  };
  const clearCdTimer = (state, key = 'flashTimer') => {
    if (state?.[key] != null) {
      clearTimeout(state[key]);
      state[key] = null;
    }
  };
  const clearCutPop = state => {
    clearCdTimer(state, 'popTimer');
    state?.cutPopEl?.remove?.();
    if (state) state.cutPopEl = null;
  };
  const clearCdVisual = btn => {
    const state = slotCdStates.get(btn);
    if (state) {
      clearCdTimer(state, 'flashTimer');
      clearCdTimer(state, 'cutTimer');
      clearCdTimer(state, 'denyTimer');
      clearCutPop(state);
      state.prevRemaining = 0;
      state.prevTime = null;
      state.peak = 0;
      state.soonPlayed = false;
      state.lastCssSig = '';
    }
    delete btn.dataset.cdState;
    delete btn.dataset.cdSoon;
    delete btn.dataset.manaLow;
    btn.classList?.toggle?.('is-cd-ready-flash', false);
    btn.classList?.toggle?.('is-cd-cut-flash', false);
    btn.classList?.toggle?.('is-mana-deny', false);
    clearCssVar(btn, '--cd-remain');
    clearCssVar(btn, '--cd-progress');
  };
  const spawnCutFeedback = (btn, st, drop) => {
    clearCdTimer(st, 'cutTimer');
    clearCutPop(st);
    btn.classList?.toggle?.('is-cd-cut-flash', false);
    void btn.offsetWidth;
    btn.classList?.toggle?.('is-cd-cut-flash', true);
    st.cutTimer = setTimeout(() => {
      st.cutTimer = null;
      btn.classList?.toggle?.('is-cd-cut-flash', false);
    }, CD_CUT_FLASH_MS);
    st.cutTimer?.unref?.();
    const pop = make('span', '', 'v4-cd-cut-pop', `-${drop.toFixed(1)}s`);
    pop.setAttribute?.('aria-hidden', 'true');
    btn.append?.(pop);
    st.cutPopEl = pop;
    st.popTimer = setTimeout(() => {
      st.popTimer = null;
      pop.remove?.();
      if (st.cutPopEl === pop) st.cutPopEl = null;
    }, CD_CUT_POP_MS);
    st.popTimer?.unref?.();
    onTone?.('cdCut');
  };
  const updateCdVisual = (btn, { slotState, remaining, expectedTotal, manaLow, time }) => {
    if (slotState !== 'equipped') {
      clearCdVisual(btn);
      return;
    }
    let st = slotCdStates.get(btn);
    if (!st) {
      st = { prevRemaining: 0, prevTime: null, peak: 0, soonPlayed: false, flashTimer: null, cutTimer: null, popTimer: null, denyTimer: null, cutPopEl: null, lastCssSig: '' };
      slotCdStates.set(btn, st);
    }
    if (remaining > 0) {
      if (st.prevRemaining <= 0 || remaining > st.peak) {
        st.peak = Math.max(remaining, expectedTotal, 0.2);
        st.soonPlayed = false;
      } else if (st.prevTime != null) {
        const expectedRemain = Math.max(0, st.prevRemaining - Math.max(0, time - st.prevTime));
        const drop = expectedRemain - remaining;
        if (drop >= 0.25) spawnCutFeedback(btn, st, drop);
      }
      if (st.flashTimer != null) {
        clearCdTimer(st, 'flashTimer');
        btn.classList?.toggle?.('is-cd-ready-flash', false);
      }
      const isSoon = remaining <= 0.5 && st.peak >= 1.5;
      if (isSoon) {
        btn.dataset.cdSoon = '1';
        if (!st.soonPlayed) {
          st.soonPlayed = true;
          onTone?.('cdCharge');
        }
      } else {
        delete btn.dataset.cdSoon;
      }
      const remainRatio = clamp01(remaining / Math.max(st.peak, 0.2));
      const progress = clamp01(1 - remainRatio);
      const cssSig = `cooling|${remainRatio.toFixed(4)}|0|${isSoon ? 1 : 0}`;
      if (st.lastCssSig !== cssSig) {
        st.lastCssSig = cssSig;
        btn.dataset.cdState = 'cooling';
        btn.dataset.manaLow = '0';
        setCssVar(btn, '--cd-remain', remainRatio.toFixed(4));
        setCssVar(btn, '--cd-progress', progress.toFixed(4));
      }
    } else {
      if (st.prevRemaining > 0) {
        clearCdTimer(st, 'flashTimer');
        btn.classList?.toggle?.('is-cd-ready-flash', false);
        void btn.offsetWidth;
        btn.classList?.toggle?.('is-cd-ready-flash', true);
        st.flashTimer = setTimeout(() => {
          st.flashTimer = null;
          btn.classList?.toggle?.('is-cd-ready-flash', false);
        }, CD_FLASH_MS);
        st.flashTimer?.unref?.();
      }
      st.peak = 0;
      st.soonPlayed = false;
      delete btn.dataset.cdSoon;
      const manaFlag = manaLow ? '1' : '0';
      const cssSig = `ready|0|${manaFlag}|0`;
      if (st.lastCssSig !== cssSig) {
        st.lastCssSig = cssSig;
        btn.dataset.cdState = 'ready';
        btn.dataset.manaLow = manaFlag;
        setCssVar(btn, '--cd-remain', '0');
        setCssVar(btn, '--cd-progress', '1');
      }
    }
    st.prevRemaining = remaining;
    st.prevTime = time;
  };
  function triggerManaDeny(slot) {
    const btn = get(`${slot}Skill`);
    if (!btn) return;
    let st = slotCdStates.get(btn);
    if (!st) {
      st = { prevRemaining: 0, prevTime: null, peak: 0, soonPlayed: false, flashTimer: null, cutTimer: null, popTimer: null, denyTimer: null, cutPopEl: null, lastCssSig: '' };
      slotCdStates.set(btn, st);
    }
    clearCdTimer(st, 'denyTimer');
    btn.classList?.toggle?.('is-mana-deny', false);
    void btn.offsetWidth;
    btn.classList?.toggle?.('is-mana-deny', true);
    st.denyTimer = setTimeout(() => {
      st.denyTimer = null;
      btn.classList?.toggle?.('is-mana-deny', false);
    }, MANA_DENY_MS);
    st.denyTimer?.unref?.();
  }

  /** 原按钮保留焦点、手势及选择器；旧 HUD 写入的整行文案用作无障碍名称。 */
  function retainSlotDisplay(btn) {
    if (slotLabels.has(btn)) return slotLabels.get(btn);
    const original = btn.getAttribute('aria-label');
    const view = { label: btn.textContent, title: btn.title };
    view.restore = () => {
      delete btn.textContent;
      btn.textContent = view.label;
      if (original != null) btn.setAttribute('aria-label', original);
      else btn.removeAttribute?.('aria-label');
    };
    slotLabels.set(btn, view);
    Object.defineProperty(btn, 'textContent', {
      configurable: true,
      get() { return Array.from(this.children, node => node.textContent).join(''); },
      set(value) {
        const label = view.label = String(value);
        if (this.title !== view.title) this.title = view.title;
        if (this.getAttribute('aria-label') !== label) this.setAttribute('aria-label', label);
      },
    });
    return view;
  }

  /** 刷新六槽技能卡：确保每个已装配槽清晰显示键位 + 技能名 + 冷却，空/未解锁槽极致收窄。 */
  function syncSlots(snapshot = {}) {
    if (snapshot.location !== 'world') return;
    const skills = snapshot.combat?.skills ?? [];
    const library = snapshot.library ?? [];
    const equippedMap = snapshot.profile?.equipped ?? {};
    const unlocked = unlockedSlotsFor(snapshot.profile);
    const cooldowns = snapshot.world?.cooldowns ?? {};
    const time = snapshot.time ?? 0;

    for (let i = 0; i < ALL_SLOTS.length; i++) {
      const slot = ALL_SLOTS[i];
      const btn = get(slot + 'Skill');
      if (!btn) continue;

      const skill = skills.find(item => item.slot === slot && item.id && item.name)
        ?? (equippedMap[slot] ? library.find(item => item.id === equippedMap[slot]) : null);
      const isLocked = unlocked ? !unlocked.includes(slot) : Boolean(btn.disabled && !snapshot.world?.tacticalPaused && !skill);
      const slotState = isLocked ? 'locked' : skill ? 'equipped' : 'empty';
      const remaining = skill ? Math.max(0, (cooldowns[slot] || 0) - time) : 0;
      const zoneCd = snapshot.world?.zone?.cooldownScale;
      const altarScale = (snapshot.combat?.player?.altarBoon?.until ?? 0) > time ? 0.75 : 1;
      const cdScale = (snapshot.profile?.bonuses?.cooldownScale || 1) * (Number.isFinite(zoneCd) ? zoneCd : 1) * altarScale;
      const expectedTotal = skill?.cooldown > 0 ? skill.cooldown * cdScale : 0;
      const mana = snapshot.world?.mana ?? snapshot.combat?.player?.mana;
      const manaLow = Boolean(skill && Number.isFinite(mana) && Number.isFinite(skill.manaCost) && mana < skill.manaCost);
      const cdText = remaining > 0 ? remaining.toFixed(1) + 's' : '';
      const lockLabel = slot === 'q' ? 'T1解锁' : slot === 'e' ? '未解锁' : '扩展';
      const lockTitle = slot === 'q' ? 'T1 解锁' : slot === 'e' ? '进入第二试炼层地下唤醒风之共鸣后解锁' : '整备扩展';
      const baseSig = `${slotState}|${skill?.name ?? ''}|${skill?.element ?? ''}|${lockLabel}`;
      const view = retainSlotDisplay(btn);
      if (view.signature === baseSig) {
        if (view.cooldown && view.cooldown.textContent !== cdText) {
          if (view.cooldownText) view.cooldownText.data = cdText;
          else view.cooldown.textContent = cdText;
          view.cooldown.hidden = !cdText;
        }
        updateCdVisual(btn, { slotState, remaining, expectedTotal, manaLow, time });
        continue;
      }
      view.signature = baseSig;
      view.cooldown = view.cooldownText = null;
      btn.dataset.slotState = slotState;
      btn.dataset.element = skill?.element ?? '';
      clearCdVisual(btn);

      if (slotState === 'equipped') {
        const topRow = make('span', '', 'v4-slot-top');
        const keyBadge = make('kbd', '', 'v4-slot-key', slot.toUpperCase());
        const cdBadge = make('span', '', 'v4-slot-cd', cdText);
        view.cooldown = cdBadge;
        view.cooldownText = doc.createTextNode?.(cdText);
        if (view.cooldownText) cdBadge.replaceChildren(view.cooldownText);
        cdBadge.hidden = !cdText;
        topRow.append(keyBadge, cdBadge);
        const nameNode = make('span', '', 'v4-slot-name', skill.name);
        btn.replaceChildren(topRow, nameNode);
        btn.title = `${slot.toUpperCase()} · ${skill.name}（点击/按键施放，长按 0.55s 过载，右键卸下）`;
      } else if (slotState === 'locked') {
        const keyBadge = make('kbd', '', 'v4-slot-key', slot.toUpperCase());
        const lockNode = make('span', '', 'v4-slot-state', lockLabel);
        btn.replaceChildren(keyBadge, lockNode);
        btn.title = `${slot.toUpperCase()} 槽未解锁（${lockTitle}）`;
      } else {
        const keyBadge = make('kbd', '', 'v4-slot-key', slot.toUpperCase());
        const emptyNode = make('span', '', 'v4-slot-state', '空');
        btn.replaceChildren(keyBadge, emptyNode);
        btn.title = `${slot.toUpperCase()} 槽尚未装配魔法（按 R 打开工坊装配）`;
      }
      view.title = btn.title;
      updateCdVisual(btn, { slotState, remaining, expectedTotal, manaLow, time });
    }
  }

  /** 刷新有效负面状态，仅在徽标内容变化时重建节点。 */
  function syncDebuffs(snapshot) {
    if (!debuffHud) return;
    const debuffs = inWorld ? snapshot.combat?.player?.debuffs ?? [] : [];
    const entries = [];
    for (const item of Array.isArray(debuffs) ? debuffs : []) {
      if (!item) continue;
      const remaining = Number.isFinite(item.remaining) ? item.remaining
        : Number.isFinite(item.until) ? item.until - (snapshot.time ?? 0) : null;
      if (Number.isFinite(remaining) && remaining <= 0) continue;
      const timeText = Number.isFinite(remaining) ? ` ${remaining.toFixed(remaining >= 10 ? 0 : 1)}s` : '';
      const label = item.label || item.key;
      entries.push([item.key ?? '', item.element ?? '', `${label}${timeText}`, item.effect || label]);
    }
    debuffHud.hidden = entries.length === 0;
    const signature = JSON.stringify(entries);
    if (signature === debuffSignature) return;
    debuffSignature = signature;
    debuffHud.replaceChildren(...entries.map(([key, element, label, title]) => {
      const badge = make('span', null, 'v4-debuff-badge', label);
      badge.title = title;
      Object.assign(badge.dataset, { key, element });
      return badge;
    }));
  }

  let rasterPrewarmed = false, rasterPrewarmHost = null, rasterPrewarmRaf = null;
  function cleanupRasterPrewarm() {
    if (rasterPrewarmRaf != null) {
      globalThis.cancelAnimationFrame?.(rasterPrewarmRaf);
      rasterPrewarmRaf = null;
    }
    rasterPrewarmHost?.remove?.();
    rasterPrewarmHost = null;
  }
  /** 首次进图时以极低不透明度预光栅化冷却槽、闪光、徽标与减益样式，避免首放技能触发 Skia GPU 管线同步编译冻结。 */
  function prewarmHudRaster() {
    if (rasterPrewarmed || !worldHud || typeof globalThis.requestAnimationFrame !== 'function') return;
    rasterPrewarmed = true;
    const host = make('div', '', 'v4-raster-prewarm');
    host.setAttribute?.('aria-hidden', 'true');
    if (host.style) {
      host.style.position = 'fixed';
      host.style.left = '0';
      host.style.bottom = '0';
      host.style.width = '360px';
      host.style.height = '64px';
      host.style.overflow = 'hidden';
      host.style.opacity = '0.002';
      host.style.pointerEvents = 'none';
      host.style.zIndex = '-1';
    }
    const row = make('div', '', 'v4-combat-action-row');
    const bar = make('div', '', 'magic-bar');
    const coolBtn = make('button', '', '', '');
    coolBtn.type = 'button';
    coolBtn.dataset.cdState = 'cooling';
    coolBtn.dataset.cdSoon = '1';
    coolBtn.dataset.element = 'fire';
    setCssVar(coolBtn, '--cd-progress', '0.5');
    const coolTop = make('span', '', 'v4-slot-top');
    coolTop.append(make('kbd', '', 'v4-slot-key', 'Q'), make('span', '', 'v4-slot-cd', '1.0s'));
    coolBtn.append(coolTop, make('span', '', 'v4-slot-name', '预热'));
    const readyBtn = make('button', '', 'is-cd-ready-flash', '');
    readyBtn.type = 'button';
    readyBtn.dataset.cdState = 'ready';
    readyBtn.dataset.element = 'ice';
    const cutBtn = make('button', '', 'is-cd-cut-flash', '');
    cutBtn.type = 'button';
    cutBtn.dataset.cdState = 'cooling';
    cutBtn.dataset.element = 'lightning';
    cutBtn.append(make('span', '', 'v4-cd-cut-pop', '-1.0s'));
    const denyBtn = make('button', '', 'is-mana-deny', '');
    denyBtn.type = 'button';
    denyBtn.dataset.cdState = 'ready';
    denyBtn.dataset.manaLow = '1';
    bar.append(coolBtn, readyBtn, cutBtn, denyBtn);
    row.append(bar);
    const sRow = make('div', '', 'v4-combat-status-row');
    const focusBadge = make('span', '', 'combat-badge focus is-ready', '把控 •••');
    const debuffBadge = make('span', '', 'v4-debuff-badge', '蚀');
    debuffBadge.dataset.element = 'shadow';
    sRow.append(focusBadge, debuffBadge);
    host.append(sRow, row);
    worldHud.append(host);
    rasterPrewarmHost = host;
    let left = 3;
    const step = () => {
      rasterPrewarmRaf = null;
      if (!rasterPrewarmHost) return;
      if (--left > 0) rasterPrewarmRaf = globalThis.requestAnimationFrame(step);
      else cleanupRasterPrewarm();
    };
    rasterPrewarmRaf = globalThis.requestAnimationFrame(step);
  }

  /** 同步暂停反馈、研究与圣物提示归属，以及战斗坞内容和高度。 */
  function sync(snapshot = {}) {
    const touch = doc.documentElement?.dataset?.touchMode === '1';
    if (quickWorkshopBtn) quickWorkshopBtn.textContent = touch ? '工坊' : 'R 工坊';
    if (quickHelpBtn) quickHelpBtn.textContent = touch ? '说明' : 'H 键位';
    if (quickCampBtn) quickCampBtn.textContent = touch ? '返营' : 'M 返营';
    if (minimalBtn) minimalBtn.textContent = minimal ? (touch ? '面板' : 'Tab 面板') : (touch ? '极简' : 'Tab 极简');
    if (quickSkipBtn) {
      const p = snapshot?.profile;
      const trials = snapshot?.hub?.trials;
      const needed = Boolean(p && ((p.tier ?? 0) < 3 || !p.sparkAwakened || !p.windAwakened
        || (Array.isArray(trials) ? trials.some(t => !t.cleared) : ['T1', 'T2', 'T3', 'T4', 'T5'].some(id => !p.trials?.[id]?.cleared))));
      quickSkipBtn.dataset.needed = needed ? '1' : '';
    }
    applyMenuState();
    const wasInWorld = inWorld;
    inWorld = snapshot.location === 'world';
    if (!inWorld) dockMeasured = false;
    const paused = inWorld && Boolean(snapshot.world?.tacticalPaused ?? snapshot.combat?.tacticalPaused);
    body?.classList?.toggle?.('is-tactical-paused', paused);
    worldHud?.classList?.toggle?.('is-tactical-paused', paused);
    if (quickBar) {
      if (inWorld) {
        const buffToggle = get('abyssBuffToggle');
        relocate(researchCapsule, quickBar, buffToggle);
        relocate(relicChoiceCapsule, quickBar, buffToggle);
      } else {
        restoreNode(researchCapsule);
        restoreNode(relicChoiceCapsule);
      }
    }
    const prevDebuffSig = debuffSignature;
    syncDebuffs(snapshot);
    if (statusRow && combatDock) {
      const hasStatus = Boolean(get('combatStatusHud')?.children?.length);
      const hasDebuffs = Boolean(debuffHud && !debuffHud.hidden && debuffHud.children?.length);
      const relicHint = get('relicCombatHint');
      const hasRelic = Boolean(relicHint && !relicHint.hidden && relicHint.textContent);
      statusRow.hidden = !hasStatus && !hasDebuffs && !hasRelic;
    }
    if (inWorld) {
      syncSlots(snapshot);
      prewarmHudRaster();
    }
    const statusHidden = statusRow ? statusRow.hidden : null;
    const needSyncCheck = !dockObserver
      ? (!dockMeasured || inWorld !== wasInWorld || prevStatusHidden !== statusHidden || prevDebuffSig !== debuffSignature)
      : (!dockMeasured || inWorld !== wasInWorld);
    prevStatusHidden = statusHidden;
    if (needSyncCheck) syncDockHeight();
  }

  function toggleMinimal(next) {
    minimal = typeof next === 'boolean' ? next : !minimal;
    applyMinimalState(true);
    const touch = doc.documentElement?.dataset?.touchMode === '1';
    showEvent?.(minimal ? (touch ? '已开启极简战斗视野（点击「面板」恢复）' : '已开启极简战斗视野（按 Tab 恢复面板）') : '已恢复完整战术面板');
    return minimal;
  }

  function handleKeyDown(event) {
    if (!event || event.code !== 'Tab' || event.repeat) return false;
    if (/INPUT|TEXTAREA|SELECT/.test(event.target?.tagName || '')) return false;
    event.preventDefault?.();
    toggleMinimal();
    onTone?.('tab');
    return true;
  }

  return {
    sync,
    syncSlots,
    triggerManaDeny,
    toggleMinimal,
    handleKeyDown,
    get isMinimal() { return minimal; },
    dispose() {
      inWorld = false;
      clearMenuTimer();
      for (const fn of cleanups.splice(0)) fn();
      cleanupRasterPrewarm();
      dockObserver?.disconnect();
      clearDockHeight();
      for (const view of slotLabels.values()) view.restore();
      slotLabels.clear();
      for (const btn of slotCdStates.keys()) clearCdVisual(btn);
      slotCdStates.clear();
      body?.classList?.toggle?.('is-tactical-paused', false);
      worldHud?.classList?.toggle?.('is-tactical-paused', false);
      body?.classList?.toggle?.('v4-minimal-hud', false);
      worldHud?.classList?.toggle?.('is-minimal-hud', false);
      locationPanel?.classList?.toggle?.('is-compact', false);
      for (const [node, text] of originalText) node.textContent = text;
      restoredHelp?.();
      restoreAll();
      for (const node of createdNodes.reverse()) node?.remove?.();
    },
  };
}
