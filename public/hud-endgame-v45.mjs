const mountedHuds = new WeakMap();

const css = `
.v45-eg-root { position: absolute; inset: 0; z-index: 3; pointer-events: none; color: var(--aw-ink, #161616); font-family: var(--aw-font-ui, 'Saira Variable', 'Noto Sans SC', sans-serif); }
.v45-eg-root * { border-radius: 0; box-shadow: none; }
.v45-eg-root.v45-eg-viewport { position: fixed; }
.v45-eg-root [hidden] { display: none !important; }
.v45-eg-stack { position: absolute; inset: 12px 0 auto; width: min(420px, calc(100% - 24px)); margin-inline: auto; }
.v45-eg-boss-head, .v45-eg-event-head { display: flex; align-items: flex-start; justify-content: space-between; gap: 12px; }
.v45-eg-boss-head { align-items: center; }
.v45-eg-boss { background: rgba(244, 244, 242, 0.9); backdrop-filter: blur(4px); border: 1px solid var(--aw-rule, #d9d9d6); border-left: 4px solid var(--aw-signal, #fffa00); border-top: 2px solid var(--aw-ink, #161616); padding: 8px 12px; }
.v45-eg-name { color: var(--aw-ink, #161616); font-weight: 700; }
.v45-eg-phase { display: inline-block; background: var(--aw-ink, #161616); color: var(--aw-panel, #ffffff); font-stretch: var(--aw-wide, 112%); font-variant-numeric: tabular-nums; font-size: 11px; padding: 2px 9px 2px 7px; clip-path: polygon(0 0, 100% 0, 100% calc(100% - 5px), calc(100% - 5px) 100%, 0 100%); }
.v45-eg-meter { position: relative; margin-block: 5px 4px; padding-bottom: 7px; font-variant-numeric: tabular-nums; }
.v45-eg-meter::before { content: ""; position: absolute; inset: auto 0 0 0; height: 7px; background: var(--aw-chip, #e4e4e0); border: 1px solid var(--aw-rule, #d9d9d6); box-sizing: border-box; }
.v45-eg-fill { position: absolute; inset: auto auto 0 0; height: 7px; background: #b8323e; }
.v45-eg-shield .v45-eg-fill { background: #1f6b9a; }
.v45-eg-boss.is-staggering .v45-eg-fill { background: #6c3fa0; }
.v45-eg-meter-label { position: relative; display: block; text-align: right; font-size: 11px; font-weight: 700; color: var(--aw-ink, #161616); line-height: 1.3; margin-bottom: 3px; }
.v45-eg-stagger { display: inline-block; margin: 4px 0 0; padding: 1px 7px; background: var(--aw-signal, #fffa00); color: var(--aw-ink, #161616); font-size: 11px; font-weight: 700; font-variant-numeric: tabular-nums; }
.v45-eg-boss.is-stagger-window { border-color: var(--aw-ink, #161616); border-left-color: var(--aw-signal, #fffa00); background-image: linear-gradient(0deg, transparent, transparent), var(--aw-hatch, repeating-linear-gradient(-45deg, transparent 0 5px, rgba(22, 22, 22, 0.22) 5px 6.5px)); background-size: 100% 100%, 56px 12px; background-position: 0 0, right bottom; background-repeat: no-repeat; }
.v45-eg-boss.is-staggering { border-color: var(--aw-ink, #161616); border-left-color: var(--aw-signal, #fffa00); background-image: var(--aw-hatch, repeating-linear-gradient(-45deg, transparent 0 5px, rgba(22, 22, 22, 0.22) 5px 6.5px)); background-size: 100% 6px; background-position: top left; background-repeat: no-repeat; }
.v45-eg-hint { margin: 5px 0 0; padding-top: 5px; border-top: 1px solid var(--aw-rule, #d9d9d6); color: var(--aw-ink-2, #5c5c5c); font-size: 12px; }
.v45-eg-event { position: absolute; top: 50%; left: 50%; transform: translate(-50%, -50%); width: min(480px, calc(100% - 24px)); max-height: 78%; overflow: auto; pointer-events: auto; background: var(--aw-paper, #f4f4f2); color: var(--aw-ink, #161616); border: 1px solid var(--aw-ink, #161616); border-top: 4px solid var(--aw-signal, #fffa00); padding: 16px 18px; }
.v45-eg-event-head { border-bottom: 1px solid var(--aw-rule, #d9d9d6); padding-bottom: 10px; margin-bottom: 8px; }
.v45-eg-event-title { margin: 0; font-size: 1.12em; color: var(--aw-ink, #161616); }
.v45-eg-event-title::before { content: '// EVENT'; display: block; font-size: 10px; letter-spacing: .14em; font-stretch: var(--aw-wider, 125%); color: var(--aw-ink-2, #5c5c5c); margin-bottom: 2px; }
.v45-eg-event-subtitle { margin: 0 0 10px; color: var(--aw-ink-2, #5c5c5c); font-size: 13px; line-height: 1.55; }
.v45-eg-choices { display: grid; gap: 8px; margin-top: 8px; }
.v45-eg-close { background: var(--aw-chip, #e4e4e0); color: var(--aw-ink, #161616); border: 1px solid var(--aw-rule, #d9d9d6); min-height: 34px; padding: 5px 14px 5px 12px; font-weight: 700; cursor: pointer; flex-shrink: 0; clip-path: polygon(0 0, 100% 0, 100% calc(100% - 7px), calc(100% - 7px) 100%, 0 100%); transition: background .12s var(--aw-mech, cubic-bezier(0.7, 0, 0.2, 1)), border-color .12s var(--aw-mech, cubic-bezier(0.7, 0, 0.2, 1)); }
.v45-eg-choice { text-align: start; background: var(--aw-panel, #ffffff); color: var(--aw-ink, #161616); border: 1px solid var(--aw-rule, #d9d9d6); border-left: 3px solid var(--aw-ink, #161616); min-height: 44px; padding: 10px 18px 10px 12px; cursor: pointer; clip-path: polygon(0 0, 100% 0, 100% calc(100% - 10px), calc(100% - 10px) 100%, 0 100%); transition: background .12s var(--aw-mech, cubic-bezier(0.7, 0, 0.2, 1)), border-color .12s var(--aw-mech, cubic-bezier(0.7, 0, 0.2, 1)); }
.v45-eg-choice-label { display: block; color: var(--aw-ink, #161616); font-weight: 700; }
.v45-eg-choice-detail { display: block; font-weight: normal; color: var(--aw-ink-2, #5c5c5c); font-size: .85em; margin-top: 2px; }
.v45-eg-choice:hover:not(:disabled), .v45-eg-close:hover:not(:disabled) { color: var(--aw-ink, #161616); background: var(--aw-signal, #fffa00); border-color: var(--aw-ink, #161616); }
.v45-eg-choice:hover:not(:disabled) .v45-eg-choice-detail { color: var(--aw-ink, #161616); }
.v45-eg-choice:disabled, .v45-eg-close:disabled { opacity: .55; cursor: not-allowed; }
.v45-eg-choice:focus-visible, .v45-eg-close:focus-visible { outline: 2px solid var(--aw-ink, #161616); outline-offset: -4px; }
@media (prefers-reduced-motion: reduce) { .v45-eg-choice, .v45-eg-close { transition: none; } }
`;

function percent(value, max) {
  return max > 0 ? Math.min(100, Math.max(0, value / max * 100)) + '%' : '0%';
}

/** 挂载终局 HUD。倒计时以快照中的世界时间为准，渲染帧不推进它。 */
export function mountEndgameHud({ rootDoc = globalThis.document, onEventChoice, onClose, onEventOpen, onEventClose } = {}) {
  const worldHud = rootDoc?.getElementById?.('worldHud') ?? null;
  let body = rootDoc?.body ?? rootDoc?.querySelector?.('body') ?? null;
  for (let node = worldHud; !body && node; node = node.parentElement) {
    if (String(node.tagName ?? node.tag).toUpperCase() === 'BODY') body = node;
  }
  const host = worldHud ?? body;
  if (typeof rootDoc?.createElement !== 'function' || typeof host?.appendChild !== 'function') {
    return { sync() {}, dispose() {} };
  }

  function create(tag, className, parent) {
    const node = rootDoc.createElement(tag);
    node.className = className;
    parent?.appendChild(node);
    return node;
  }

  // 同一文档重复挂载时接管旧 HUD，并保留它注入的样式。
  const previous = mountedHuds.get(rootDoc);
  let styleNode = previous?.styleNode;
  previous?.unmount();
  if (!styleNode && !rootDoc.getElementById?.('v45-endgame-style')) {
    styleNode = rootDoc.createElement('style');
    styleNode.id = 'v45-endgame-style';
    styleNode.textContent = css;
    (rootDoc.head ?? body ?? host).appendChild(styleNode);
  }

  const root = create('div', worldHud ? 'v45-eg-root' : 'v45-eg-root v45-eg-viewport');
  root.id = 'v45EndgameHud';
  const stack = create('div', 'v45-eg-stack', root);
  const bossPanel = create('section', 'v45-eg-boss', stack);
  const bossHead = create('div', 'v45-eg-boss-head', bossPanel);
  const name = create('strong', 'v45-eg-name', bossHead);
  const phase = create('span', 'v45-eg-phase', bossHead);
  const hpBar = create('div', 'v45-eg-meter v45-eg-hp', bossPanel);
  const hpFill = create('div', 'v45-eg-fill', hpBar);
  const hpLabel = create('span', 'v45-eg-meter-label', hpBar);
  const shieldBar = create('div', 'v45-eg-meter v45-eg-shield', bossPanel);
  const shieldFill = create('div', 'v45-eg-fill', shieldBar);
  const shieldLabel = create('span', 'v45-eg-meter-label', shieldBar);
  const stagger = create('p', 'v45-eg-stagger', bossPanel);
  const hint = create('p', 'v45-eg-hint', bossPanel);
  const eventPanel = create('section', 'v45-eg-event', root);
  const eventHead = create('div', 'v45-eg-event-head', eventPanel);
  const title = create('h2', 'v45-eg-event-title', eventHead);
  const close = create('button', 'v45-eg-close', eventHead);
  close.type = 'button';
  close.textContent = '暂收';
  const subtitle = create('p', 'v45-eg-event-subtitle', eventPanel);
  const choices = create('div', 'v45-eg-choices', eventPanel);

  bossPanel.hidden = eventPanel.hidden = true;
  const displayed = { bossVisible: false, eventHidden: true };
  let eventKey = '';
  let eventContentKey = '';
  let currentEvent;
  let dismissedEventId;
  let busyEventId = null;
  let eventWasOpen = false;
  let runId;
  let disposed = false;
  const choiceDisposers = [];

  function changed(key, value) {
    if (displayed[key] === value) return false;
    displayed[key] = value;
    return true;
  }

  function write(key, node, property, value) {
    if (changed(key, value)) node[property] = value;
  }

  function syncBoss(boss) {
    const visible = Boolean(boss);
    if (changed('bossVisible', visible)) bossPanel.hidden = !visible;
    if (!boss) return;

    write('bossName', name, 'textContent', boss.name ?? '');
    const phaseText = '阶段 ' + boss.phase + '/' + boss.maxPhases;
    const element = boss.element ?? '';
    if (changed('bossPhaseKey', phaseText + '|' + element)) {
      write('bossPhaseText', phase, 'textContent', phaseText);
      write('bossElement', phase.dataset, 'element', element);
    }
    write('bossHpText', hpLabel, 'textContent', boss.hp + ' / ' + boss.maxHp);
    write('bossHpWidth', hpFill.style, 'width', percent(boss.hp, boss.maxHp));

    const shield = boss.shield ?? 0;
    write('bossShieldHidden', shieldBar, 'hidden', !(shield > 0));
    if (shield > 0) {
      const maxShield = boss.maxShield || shield;
      write('bossShieldWidth', shieldFill.style, 'width', percent(shield, maxShield));
      write('bossShieldText', shieldLabel, 'textContent', '护盾 ' + shield + ' / ' + maxShield);
    }

    const inWindow = boss.staggerWindow > 0;
    const staggering = Boolean(boss.staggering);
    if (changed('bossStaggerActive', inWindow)) bossPanel.classList?.toggle?.('is-stagger-window', inWindow);
    if (changed('bossStaggering', staggering)) bossPanel.classList?.toggle?.('is-staggering', staggering);
    const seconds = Math.ceil(boss.staggerWindow * 10) / 10;
    const staggerText = inWindow ? '破招 · ' + seconds.toFixed(1) + ' 秒' : staggering ? '失衡易伤' : '';
    write('bossStaggerText', stagger, 'textContent', staggerText);
    write('bossStaggerHidden', stagger, 'hidden', !staggerText);
    write('bossHint', hint, 'textContent', boss.mechanicHint ?? '');
  }

  function listen(button, handler) {
    if (typeof button.addEventListener === 'function') {
      button.addEventListener('click', handler);
      return () => button.removeEventListener?.('click', handler);
    }
    button.onclick = handler;
    return () => { button.onclick = null; };
  }

  function clearChoices() {
    for (const remove of choiceDisposers.splice(0)) remove();
    choices.replaceChildren();
  }

  function syncEvent(event) {
    currentEvent = event;
    if (busyEventId && busyEventId !== event?.id) busyEventId = null;
    const hidden = !event || dismissedEventId === event.id;
    const options = event?.choices ?? [];
    const contentKey = event ? JSON.stringify([event.id, event.kind ?? '', event.title, event.subtitle,
      options.map(({ id, label, costText, rewardText, riskText }) => [id, label, costText, rewardText, riskText])]) : '';
    const key = event ? JSON.stringify([contentKey, hidden]) : '';
    if (eventKey === key) return;
    eventKey = key;
    write('eventHidden', eventPanel, 'hidden', hidden);
    if (eventContentKey !== contentKey) {
      eventContentKey = contentKey;
      clearChoices();
      if (event) {
        write('eventTitle', title, 'textContent', event.title ?? '');
        write('eventSubtitle', subtitle, 'textContent', event.subtitle && event.subtitle !== '无' ? event.subtitle : '');
        for (const { id, label, costText, rewardText, riskText } of options) {
          const button = create('button', 'v45-eg-choice', choices);
          button.type = 'button';
          create('strong', 'v45-eg-choice-label', button).textContent = label;
          for (const detail of [costText, rewardText, riskText]) {
            if (detail && detail !== '无') create('span', 'v45-eg-choice-detail', button).textContent = detail;
          }
          choiceDisposers.push(listen(button, () => {
            if (!currentEvent || eventPanel.hidden || busyEventId === currentEvent.id) return;
            const submittedEvent = currentEvent;
            busyEventId = submittedEvent.id;
            const siblings = [...choices.children];
            for (const node of siblings) node.disabled = true;
            Promise.resolve(onEventChoice?.(id, submittedEvent)).catch(() => {}).finally(() => {
              if (busyEventId === submittedEvent.id) busyEventId = null;
              if (currentEvent?.id === submittedEvent.id) {
                for (const node of siblings) node.disabled = false;
              }
            });
          }));
        }
      }
    }
    const isOpen = Boolean(!hidden && event);
    if (isOpen !== eventWasOpen) {
      eventWasOpen = isOpen;
      if (isOpen) onEventOpen?.(event, eventPanel);
      else onEventClose?.();
    }
  }

  const removeClose = listen(close, () => {
    if (!currentEvent || eventPanel.hidden) return;
    const event = currentEvent;
    dismissedEventId = event.id;
    syncEvent(event);
    onClose?.(event);
  });

  function unmount() {
    disposed = true;
    currentEvent = undefined;
    removeClose();
    clearChoices();
    root.remove();
  }

  mountedHuds.set(rootDoc, { styleNode, unmount });
  host.appendChild(root);

  return {
    isEventOpen() {
      return Boolean(!disposed && currentEvent && !eventPanel.hidden);
    },
    sync(snapshot, _nowMs) {
      if (disposed) return;
      const inWorld = snapshot?.location === 'world';
      const mission = inWorld ? snapshot.mission : null;
      if (mission?.runId != null && runId !== mission.runId) {
        runId = mission.runId;
        dismissedEventId = undefined;
      }
      syncBoss(inWorld ? snapshot.combat?.boss : null);
      syncEvent(mission?.pendingEvent);
    },
    dispose() {
      if (disposed) return;
      mountedHuds.delete(rootDoc);
      unmount();
      styleNode?.remove();
    },
  };
}
