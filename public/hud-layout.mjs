const ALL_SLOTS = ['q', 'e', '1', '2', '3', '4'];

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

  let combatDock, statusRow, vitalsRow, actionRow, debuffHud;
  let debuffSignature;
  let dockObserver;
  let inWorld = false;
  let lastDockHeight = null;
  let dockMeasured = false;
  let prevStatusHidden = null;
  let quickBar, minimalBtn, quickWorkshopBtn, quickHelpBtn, quickCampBtn;
  let locationPanel, locationDetailBtn;
  let mapPanel, mapToolsBtn, mapDrawer;
  let helpKeyRow;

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
      minimalBtn.textContent = minimal ? 'Tab 面板' : 'Tab 极简';
      minimalBtn.title = minimal ? '恢复完整战术与探索面板 [Tab]' : '隐藏非战斗面板，释放最大视野 [Tab]';
    }
    if (persist) writePref('ashwood.minimalHud', minimal);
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
    minimalBtn = make('button', 'v4MinimalToggle', 'v4-quick-btn', 'Tab 极简');
    minimalBtn.type = 'button';
    minimalBtn.onclick = () => {
      toggleMinimal();
      onTone?.('tab');
    };
    quickWorkshopBtn = make('button', 'v4QuickWorkshop', 'v4-quick-btn v4-quick-secondary', 'R 工坊');
    quickWorkshopBtn.type = 'button';
    quickWorkshopBtn.title = '打开前哨法术工坊 [R]';
    quickWorkshopBtn.onclick = () => triggerClick(get('magicButton'));

    quickHelpBtn = make('button', 'v4QuickHelp', 'v4-quick-btn v4-quick-secondary', 'H 键位');
    quickHelpBtn.type = 'button';
    quickHelpBtn.title = '查看键位与操作说明 [H]';
    quickHelpBtn.onclick = () => triggerClick(get('helpButton'));

    quickCampBtn = make('button', 'v4QuickCamp', 'v4-quick-btn v4-quick-primary', 'M 返营');
    quickCampBtn.type = 'button';
    quickCampBtn.title = '返回前哨据点 [M]';
    quickCampBtn.onclick = () => triggerClick(get('campButton'));

    quickBar.append(minimalBtn, quickWorkshopBtn, quickHelpBtn, quickCampBtn);
    worldHud.append(quickBar);
    createdNodes.push(quickBar);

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
      applyMapDrawer();
    }

    const pauseBanner = get('pauseBanner');
    if (pauseBanner) {
      relocate(pauseBanner, doc.querySelector?.('.v4-world-top'));
      replaceText(pauseBanner, '// TACTICAL PAUSE · 战术暂停中 — 按 T 继续');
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
      helpOl.replaceChildren(...steps.map(line => make('li', '', '', line)));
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
        [['M', '返营'], ['R', '法术工坊'], ['H', '操作指南'], ['T', '战术暂停'], ['G', '悬停检视'], ['Tab', '极简视野']],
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
      make('kbd', '', '', 'Tab'),
      make('span', '', '', ' 切换极简战斗视野'),
    );
    helpKeys.append(helpKeyRow);
    createdNodes.push(helpKeyRow);
  }

  applyMinimalState(false);

  const slotLabels = new Map();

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
        continue;
      }
      view.signature = baseSig;
      view.cooldown = view.cooldownText = null;
      btn.dataset.slotState = slotState;
      btn.dataset.element = skill?.element ?? '';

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

  /** 同步暂停反馈、研究与圣物提示归属，以及战斗坞内容和高度。 */
  function sync(snapshot = {}) {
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
    if (inWorld) syncSlots(snapshot);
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
    showEvent?.(minimal ? '已开启极简战斗视野（按 Tab 恢复面板）' : '已恢复完整战术面板');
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
    toggleMinimal,
    handleKeyDown,
    get isMinimal() { return minimal; },
    dispose() {
      inWorld = false;
      dockObserver?.disconnect();
      clearDockHeight();
      for (const view of slotLabels.values()) view.restore();
      slotLabels.clear();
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
