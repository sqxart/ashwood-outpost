const { spellTier } = await import(import.meta.url.startsWith('file:') ? '../src/economy.mjs' : '/shared/economy.mjs');

const guides = {
  T1: {
    title: 'T1 · 破障与初试施法',
    cards: [
      { icon: '⚡', title: '导雷桩（雷法开门）', hint: '入口石碑按 F 借用迅雷贯甲束，或用自创雷法击中导雷桩开启石门。', emphasis: 'lightning', thumb: '/assets/guide/t1-lightning-rod.png' },
      { icon: 'F', title: '地下终端 [F]', hint: '进门后沿东侧楼梯下到 B1，击败守卫后靠近终端按 F 点亮。', thumb: '/assets/guide/t1-beacon.png' },
    ],
    text: '入口石碑按 F 借用「迅雷贯甲束」，用雷系法术击中带蓝紫尖端的导雷桩即可开门；随后沿主厅东侧楼梯下至 B1，击败守卫后点亮地下终端。',
    labels: ['导雷桩 [雷法开门]', '下楼入 B1', '地下终端 [F]'],
    paths: ['M50 11v28m7-28v28m7-28v28', 'M152 15h14v10h14v10h14', 'M285 13h28v22h-28zm14 22v6m-9 0h18', 'M85 26h42l-7-5m7 5-7 5m100-5h42l-7-5m7 5-7 5'],
  },
  T2: {
    title: 'T2 · 高低差与感风推进',
    cards: [
      { icon: '↟', title: '感风叶轮', hint: '在入口石碑按 F 借用风法，按 V 驱动叶轮升台。', emphasis: 'wind', thumb: '/assets/guide/t2-turbine.png' },
      { icon: '↓', title: '重装哨兵', hint: '按 V 施放风法将露台重装哨兵推落崖边。', thumb: '/assets/guide/t2-shieldbearer.png' },
    ],
    text: '在入口石碑按 F 借用风法（按 V 施放）。沿坡道下至 B1 唤醒风之共鸣、用风法驱散寒雾，再返回 1F 驱动叶轮升台，将重装哨兵推落崖边。',
    labels: ['下井驱雾', '叶轮升台', '风推落崖'],
    paths: ['M21 14h19l25 25h25m-17-18h17m-22 6h19', 'M147 37h54m-27 0V12l-5 6m5-6 5 6m-17 8 12-5 12 5', 'M263 21h35v19h37m-46-26h25l-6 6m6-6-6-5m10 11v14l-5-5m5 5 5-5'],
  },
  T3: {
    title: 'T3 · 折跃、把控过载与棱镜折射',
    cards: [
      { icon: 'V', title: '① 南岸折跃步 [V]', hint: '入口石碑按 F 借用折跃步，越过 3.8 米断崖落入安全前庭。', emphasis: 'space', thumb: '/assets/guide/t3-stele.png' },
      { icon: '✦', title: '② 演武过载破甲 [F]', hint: '按 F 打开演武闸门，挥剑对静止靶卫攒满 3 层把控后按法术键瞬发过载或长按 0.55s，击败后开启北闸。', thumb: '/assets/guide/t2-shieldbearer.png' },
      { icon: '◇', title: '③ 居中棱镜折射', hint: '用光束法术射击断层中央的折射棱镜击倒墙后守卫，开门后点亮终端通关。', thumb: '/assets/guide/t3-prism.png' },
    ],
    text: '① 借用折跃步跳过断崖进入安全前庭；② 按 F 开启演武闸门，对靶卫攒满 3 层「把控」后过载破甲并击败靶卫开北闸；③ 射击断层中央的折射棱镜击倒墙后守卫，开启封锁栅门并点亮维护终端。',
    labels: ['① 折跃入前庭', '② 过载破甲开北闸', '③ 折射开门点终端'],
    paths: ['M18 31h32v12m44 0V31h32M45 23q26-26 54 0l-9-3m9 3-2-9', 'M146 28h56m-36-9 8 9-8 9m14-14h12v10h-12z', 'M222 32h54V12m0 0-5 6m5-6 5 6m-10 14 5-5 5 5-5 5zm24-12v20h34'],
  },
  T4: {
    title: 'T4 · 植物压板与暗影穿障',
    cards: [
      { icon: '♣', title: '古木重力压板', hint: '在压板放置植物图腾开闸，过桥按 F 点亮大厅终端。', emphasis: 'plant', thumb: '/assets/guide/t4-plant-pad.png' },
      { icon: '◆', title: '紫晶暗影核心', hint: '立于封锁铁栅门正前方，贴栅按 V 直击核心开门点亮地下供能器。', emphasis: 'shadow', thumb: '/assets/guide/t4-shadow-core.png' },
    ],
    text: '左翼在古木压板放置植物图腾打开吊桥闸门后，过桥靠近大厅终端按 F 点亮。右翼下入地下东侧走廊，站于封锁铁栅门正前方按 V（或自创暗影法术）击破核心开门并点亮地下供能器。',
    labels: ['压板开闸→终端 [F]', '铁栅门前直线穿障'],
    paths: ['M38 35h62m-48-6h29m-14 0V13m-9 6 9-8 9 8m34 15h30V15m-23 19V21m8 13V21m8 13V21', 'M207 26h105l-7-6m7 6-7 6m-46-19v27m8-27v27m8-27v27'],
  },
  T5: {
    title: 'T5 · 三层双系共鸣毕业考',
    cards: [
      { icon: 'F/V', title: '多秘典石碑 [F] / [V]', hint: '按 F 借用或切换秘典，按 V 施放。', thumb: '/assets/guide/t5-stele.png' },
      { icon: '≡', title: '三层共鸣终端', hint: '在 B1、1F、2F 各触发一次异系共鸣。', thumb: '/assets/guide/t5-beacon.png' },
    ],
    text: '在 B1、1F、2F 各触发一次异系共鸣。两个槽位轮流施放不同源系的法术，也可借用石碑秘典，或接上巡修员的共鸣芯片。',
    labels: ['2.5s 异系衔接', '三层核心联动'],
    paths: ['M38 24h23m-12-11v22m41-11h48l-6-6m6 6-6 6m-38-16-9 10 9 10 9-10z', 'M220 13h96m-96 11h96m-96 11h96m-48 5V8m-5 5 5-5 5 5'],
  },
};

const steleHint = '石碑已亮起。靠近按 F 借用制式秘典，离场后归还。';
const svgNs = 'http://www.w3.org/2000/svg';
const ALL_SLOTS = ['q', 'e', '1', '2', '3', '4'];

/** 多本秘典可借时，显示当前位序和切换键。 */
function borrowedRotationSuffix(borrowed) {
  return (borrowed?.total ?? 1) > 1 && borrowed?.position ? `（${borrowed.position}/${borrowed.total} · 石碑处按 F 切换）` : '';
}

function createDiagram(doc, { labels, paths }) {
  const diagram = doc.createElementNS(svgNs, 'svg');
  diagram.setAttribute('viewBox', '0 0 350 65');
  diagram.setAttribute('role', 'img');
  diagram.setAttribute('aria-label', labels.join(' → '));
  for (const d of paths) {
    const path = doc.createElementNS(svgNs, 'path');
    path.setAttribute('d', d);
    path.setAttribute('fill', 'none');
    diagram.append(path);
  }
  labels.forEach((label, i) => {
    const text = doc.createElementNS(svgNs, 'text');
    text.setAttribute('x', (i + .5) * 350 / labels.length);
    text.setAttribute('y', '59');
    text.setAttribute('text-anchor', 'middle');
    text.textContent = label;
    diagram.append(text);
  });
  return diagram;
}

/** 创建带实景 3D 透明缩略图与文字徽标降级的引导卡片，并保留箭头标签示意图。 */
function createGuideCard(doc, guide) {
  const element = (tag, className, text) => {
    const node = doc.createElement(tag);
    node.className = className;
    if (text) node.textContent = text;
    return node;
  };
  const card = element('div', 'v4-guide-card');
  const media = element('div', 'v4-guide-media is-fallback');
  const fallback = element('div', 'v4-guide-fallback');
  fallback.append(...guide.cards.map(({ icon, title, hint, emphasis = '', thumb }) => {
    const chip = element('div', 'v4-guide-chip is-fallback');
    chip.dataset.emphasis = emphasis;
    const visual = element('div', 'v4-guide-chip-visual');
    const badge = element('span', 'v4-guide-chip-icon', icon);
    badge.setAttribute('aria-hidden', 'true');
    const image = element('img', 'v4-guide-thumb');
    image.hidden = true;
    const showImage = loaded => {
      chip.classList?.toggle?.('has-image', loaded);
      chip.classList?.toggle?.('is-fallback', !loaded);
      image.hidden = !loaded;
      badge.hidden = loaded;
    };
    image.onload = () => showImage(true);
    image.onerror = () => showImage(false);
    image.alt = title;
    if (thumb) image.src = thumb;
    visual.append(image, badge);
    chip.append(visual, element('strong', 'v4-guide-chip-title', title),
      element('span', 'v4-guide-chip-hint', hint));
    return chip;
  }));
  media.append(fallback);
  card.append(media, createDiagram(doc, guide));
  return card;
}

export function createTrialGuide({ doc = globalThis.document, onAdoptManual, onTone, onCastBorrowed, onReturnHub, onTrialCleared } = {}) {
  const element = (tag, id, className, text = '') => {
    const node = doc.createElement(tag);
    if (id) node.id = id;
    if (className) node.className = className;
    if (text) node.textContent = text;
    return node;
  };
  const hud = doc?.getElementById('worldHud');
  const column = doc?.querySelector('#hubWorkshop .workshop-col-left');
  let bar, head, title, toggle, description, clearBanner, clearText, clearReturnBtn, banner, borrowedButton, manuals, manualDetails, manualMeta, manualList;
  let currentId, borrowedId, clearedSignature = null, manualSignature, chargeTimer, readyTimer, chargeStart = null;
  const win = doc?.defaultView ?? globalThis.window;
  let activePointer;
  let applyingManualOpen = false;
  let collapsed = (() => {
    try {
      return globalThis.localStorage?.getItem('ashwood.trialGuideCollapsed') === '1';
    } catch {
      return false;
    }
  })();
  let manualsCollapsedPref = (() => {
    try {
      const value = globalThis.localStorage?.getItem('ashwood.trialManualsCollapsed');
      return value === '1' ? true : value === '0' ? false : null;
    } catch {
      return null;
    }
  })();
  const adopting = new Set();

  /** 同步试炼指引栏与提示条的折叠状态（仅使用 classList.toggle 以兼容轻量 DOM mock）。 */
  function applyCollapsed(persist = false) {
    if (!bar || !toggle) return;
    bar.classList?.toggle?.('is-collapsed', collapsed);
    banner?.classList?.toggle?.('is-collapsed', collapsed);
    toggle.setAttribute('aria-expanded', String(!collapsed));
    toggle.textContent = collapsed ? '展开指引 ▾' : '收起 ▴';
    if (persist) {
      try {
        globalThis.localStorage?.setItem('ashwood.trialGuideCollapsed', collapsed ? '1' : '0');
      } catch {}
    }
  }

  /** 取消秘典长按计时并清除充能状态。 */
  function cancelHold() {
    clearTimeout(chargeTimer);
    clearTimeout(readyTimer);
    chargeStart = null;
    const id = activePointer;
    activePointer = undefined;
    if (id != null && borrowedButton?.hasPointerCapture?.(id)) borrowedButton.releasePointerCapture(id);
    borrowedButton?.classList?.toggle?.('is-charging', false);
    borrowedButton?.classList?.toggle?.('is-overcharged-ready', false);
  }

  if (hud) {
    bar = element('section', 'trialGuideBar', 'v4-panel');
    bar.hidden = true;
    head = element('div', null, 'v4-trial-head');
    title = element('h2', null, 'v4-trial-title');
    toggle = element('button', 'trialGuideToggle', 'v4-guide-toggle', '收起 ▴');
    toggle.type = 'button';
    toggle.setAttribute('aria-expanded', 'true');
    toggle.title = '折叠或展开顶部任务引导与提示面板';
    toggle.onclick = () => {
      collapsed = !collapsed;
      applyCollapsed(true);
    };
    head.append(title, toggle);
    description = element('p');
    bar.append(head, description);
    clearBanner = element('div', 'trialClearBanner', 'v4-panel v4-trial-clear');
    clearBanner.hidden = true;
    clearBanner.setAttribute('role', 'status');
    clearText = element('strong', null, 'v4-trial-clear-text');
    clearReturnBtn = element('button', 'trialClearReturnBtn', 'v4-primary', '返回营地 [M]');
    clearReturnBtn.type = 'button';
    clearReturnBtn.onclick = () => onReturnHub?.();
    clearBanner.append(clearText, clearReturnBtn);
    banner = element('div', 'steleBorrowBanner', 'v4-panel');
    banner.hidden = true;
    banner.setAttribute('role', 'status');
    applyCollapsed(false);
    borrowedButton = element('button', 'borrowedSkillButton');
    borrowedButton.type = 'button';
    borrowedButton.hidden = true;
    borrowedButton.title = '借用秘典键 [V]：按 V 施放，长按 0.55 秒释放过载';
    borrowedButton.onpointerdown = e => {
      if (e.button !== 0 || borrowedButton.disabled || chargeStart != null) return;
      e.preventDefault?.();
      activePointer = e.pointerId;
      if (activePointer != null) borrowedButton.setPointerCapture?.(activePointer);
      chargeStart = performance.now();
      chargeTimer = setTimeout(() => borrowedButton.classList?.toggle?.('is-charging', true), 120);
      readyTimer = setTimeout(() => {
        borrowedButton.classList?.toggle?.('is-charging', false);
        borrowedButton.classList?.toggle?.('is-overcharged-ready', true);
      }, 550);
    };
    borrowedButton.onpointerup = e => {
      if (e.pointerId !== activePointer || chargeStart == null) return;
      e.preventDefault?.();
      const overcharged = performance.now() - chargeStart >= 550;
      cancelHold();
      const rect = borrowedButton.getBoundingClientRect();
      if (e.clientX < rect.left || e.clientX > rect.right || e.clientY < rect.top || e.clientY > rect.bottom) return;
      onCastBorrowed?.(overcharged);
    };
    borrowedButton.onpointercancel = borrowedButton.onlostpointercapture = e => {
      if (e.pointerId === activePointer) cancelHold();
    };
    win?.addEventListener?.('blur', cancelHold);
    borrowedButton.onclick = e => { if (e?.detail === 0) onCastBorrowed?.(false); };
    hud.append(bar, clearBanner, banner, borrowedButton);
  }
  if (column) {
    manuals = element('section', 'trialManualsPanel', 'v4-panel');
    manuals.hidden = true;
    manualDetails = element('details', 'trialManualsDetails', 'v4-manuals-details');
    const manualSummary = element('summary', null, 'v4-manuals-summary');
    manualMeta = element('span', 'trialManualsMeta', 'v4-manuals-meta');
    manualSummary.append(element('strong', null, null, '前哨制式秘典'), manualMeta);
    manualList = element('div', null, 'v4-cards');
    manualDetails.append(manualSummary, manualList);
    manualDetails.ontoggle = () => {
      if (applyingManualOpen) return;
      manualsCollapsedPref = !manualDetails.open;
      try {
        globalThis.localStorage?.setItem('ashwood.trialManualsCollapsed', manualsCollapsedPref ? '1' : '0');
      } catch {}
    };
    manuals.append(manualDetails);
    column.insertBefore(manuals, column.querySelector('.jobs-section'));
  }

  function renderManuals(snapshot) {
    if (!manuals) return;
    const tier = spellTier(snapshot.profile ?? {});
    const recorded = new Set((snapshot.library ?? []).map(skill => skill.id));
    const available = (snapshot.trialManuals ?? []).filter(manual => {
      const prior = Number(manual.trial?.slice(1)) - 1;
      const trials = snapshot.hub?.trials;
      const trial = trials?.find(entry => entry.id === manual.trial);
      const priorClear = snapshot.profile?.trials?.['T' + prior]?.cleared ??
        trials?.find(entry => entry.id === 'T' + prior)?.cleared;
      return manual.minTier <= tier && !trial?.locked && (!(prior > 0) || priorClear);
    });
    manuals.hidden = !available.length;
    const recordedCount = available.filter(manual => recorded.has(manual.id)).length;
    const shouldCollapse = manualsCollapsedPref ?? (available.length > 0 && (recordedCount === available.length || tier >= 3));
    if (manualDetails && manualDetails.open !== !shouldCollapse) {
      applyingManualOpen = true;
      manualDetails.open = !shouldCollapse;
      applyingManualOpen = false;
    }
    if (manualMeta) {
      const nextMeta = `${recordedCount} / ${available.length} 已刻录`;
      if (manualMeta.textContent !== nextMeta) manualMeta.textContent = nextMeta;
    }
    const signature = JSON.stringify(available.map(manual => [manual, recorded.has(manual.id)]));
    if (signature === manualSignature) return;
    manualSignature = signature;
    manualList.replaceChildren(...available.map(manual => {
      const card = element('article', null, 'v4-item');
      const owned = recorded.has(manual.id);
      const button = element('button', null, null, owned ? '✓ 已刻录' : '刻录入库');
      button.type = 'button';
      button.disabled = owned || adopting.has(manual.id);
      button.onclick = async () => {
        if (button.disabled) return;
        adopting.add(manual.id);
        button.disabled = true;
        try {
          if (await onAdoptManual?.(manual.id) !== false) onTone?.('confirm');
        } finally {
          adopting.delete(manual.id);
          button.disabled = false;
          manualSignature = undefined;
        }
      };
      card.append(element('strong', null, null, manual.name),
        element('p', null, null, manual.description), button);
      return card;
    }));
  }

  /** 同步试炼指引、石碑提示和借用秘典状态。 */
  function sync(snapshot = {}) {
    renderManuals(snapshot);
    if (!bar) return;
    const inWorld = snapshot.location === 'world';
    const id = inWorld ? snapshot.mission?.id : null;
    const guide = Object.hasOwn(guides, id) ? guides[id] : null;
    bar.hidden = !guide;
    if (guide && currentId !== id) {
      title.textContent = guide.title;
      description.textContent = guide.text;
      bar.replaceChildren(head, description, createGuideCard(doc, guide));
    }
    applyCollapsed(false);
    currentId = id;
    if (clearBanner) {
      const m = snapshot.mission;
      const cleared = Boolean(inWorld && guide && (m?.completed || ((m?.need ?? 0) > 0 && (m?.restored?.length ?? 0) >= m.need)));
      clearBanner.hidden = !cleared;
      if (cleared) {
        const clearMsg = `✓ ${guide.title} 已通关！全部信标已点亮，可按 M 键返回营地。`;
        if (clearText.textContent !== clearMsg) clearText.textContent = clearMsg;
        const nextClearKey = `${id}:${m?.runId ?? ''}`;
        if (clearedSignature !== nextClearKey) {
          clearedSignature = nextClearKey;
          onTone?.('confirm');
          onTrialCleared?.(clearMsg);
        }
      } else {
        clearedSignature = null;
      }
    }
    const borrowed = snapshot.combat?.player?.borrowed;
    const remaining = Math.ceil(borrowed?.until - snapshot.time);
    const active = inWorld && remaining > 0;
    const highlighted = inWorld && (snapshot.combat?.props ?? snapshot.entities ?? [])
      .some(prop => prop.kind === 'trial-stele' && prop.highlightHint === true);
    banner.hidden = !active && !highlighted;
    banner.classList?.toggle?.('is-pulsing', highlighted && !active);
    const message = active
      ? `临时秘典：按 V 施放「${borrowed.skill?.name || '制式秘典'}」· 剩余 ${remaining} 秒${borrowedRotationSuffix(borrowed)}`
      : highlighted ? steleHint : '';
    if (banner.textContent !== message) banner.textContent = message;
    const nextBorrowed = active ? `${borrowed.steleId}|${borrowed.slotHint ?? borrowed.slot}|${borrowed.skillId}|${borrowed.until}` : null;
    if (nextBorrowed && borrowedId !== nextBorrowed) onTone?.('stele');
    borrowedId = nextBorrowed;
    syncBorrowedControl(snapshot);
  }

  /** 刷新独立借用秘典触发按钮（[V] 键）文本与冷却，不触碰原有六槽。 */
  function syncBorrowedControl(snapshot = {}) {
    if (!borrowedButton) return;
    const inWorld = snapshot.location === 'world';
    const borrowed = inWorld ? snapshot.combat?.player?.borrowed : null;
    const active = Boolean(inWorld && borrowed?.skill && (borrowed.until == null || borrowed.until > (snapshot.time ?? 0)));
    borrowedButton.hidden = !active;
    if (!active) {
      if (chargeStart != null) cancelHold();
      return;
    }
    const cd = Math.max(0, (snapshot.world?.cooldowns?.['borrowed:' + (borrowed.skillId || borrowed.skill?.id)] || 0) - (snapshot.time ?? 0));
    borrowedButton.disabled = Boolean(snapshot.world?.tacticalPaused);
    const label = `V · [秘典] ${borrowed.skill.name}${cd > 0 ? ' ' + cd.toFixed(1) + 's' : ''}${borrowedRotationSuffix(borrowed)}`;
    if (borrowedButton.textContent !== label) borrowedButton.textContent = label;
  }

  return {
    sync,
    syncSlots: syncBorrowedControl,
    cancelHold,
    dispose() { win?.removeEventListener?.('blur', cancelHold); cancelHold(); bar?.remove(); clearBanner?.remove(); banner?.remove(); borrowedButton?.remove(); manuals?.remove(); },
  };
}
