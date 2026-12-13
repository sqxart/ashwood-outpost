export function isStaticToyMode(win = globalThis.window, doc = globalThis.document) {
  return win?.__ASHWOOD_TOY_MODE__ === true || doc?.documentElement?.dataset?.toyMode === '1';
}

export function normalizeToySafeArea(containerState) {
  const inset = side => {
    const value = Number(containerState?.safeArea?.[side]);
    return Number.isFinite(value) ? Math.max(0, value) : 0;
  };
  const top = inset('top'), immersive = Boolean(containerState?.immersive);
  return { top, right: inset('right'), bottom: inset('bottom'), left: inset('left'),
    hudTop: Math.max(52, Math.ceil(top) + (immersive ? 44 : 16)), immersive,
    orientation: containerState?.orientation || 'auto' };
}

const saveKey = 'ashwood_save_v1';

function backupSignature(bundle) {
  // 每次导出都会刷新时间戳，仅按实际存档内容去重。
  const { exportedAt, ...content } = bundle;
  const text = JSON.stringify(content);
  let hash = 0;
  for (let i = 0; i < text.length; i++) hash = (Math.imul(hash, 31) + text.charCodeAt(i)) | 0;
  return `${text.length}/${hash}`;
}

export function createToyCloudSync({ toy, getBackup, importBackup, minIntervalMs = 30000, now = Date.now }) {
  let nextWrite = -Infinity, backoffMs = 0, signature, writing = false;
  let positional = toy?.setCloudStorage?.length >= 2;

  async function call(method, args, usePositions) {
    const response = await (usePositions ? toy[method](...Object.values(args)) : toy[method](args));
    if (response?.code && Number(response.code) !== 0) throw response;
    return response;
  }

  async function storage(method, args) {
    try {
      const result = await call(method, args, positional);
      if (method !== 'getCloudStorage' || result != null) return result;
    } catch (error) {
      // 仅参数格式不兼容时改用另一种签名，避免在频控或网络故障时重复写入。
      if (String(error?.message).includes('307044') || error?.code || !(error instanceof TypeError)) throw error;
    }
    const alternate = await call(method, args, !positional);
    if (alternate != null || method === 'setCloudStorage') positional = !positional;
    return alternate;
  }

  async function tryRestore() {
    try {
      if (!toy?.getCloudStorage) return { restored: false };
      const response = await storage('getCloudStorage', { key: saveKey });
      const raw = response?.data?.value ?? response?.value ?? response?.data ?? response;
      const bundle = typeof raw === 'string' ? JSON.parse(raw) : raw;
      if (bundle?.schemaVersion !== 1 || !bundle.meta?.memoryStoreSnapshot) return { restored: false };
      await importBackup(bundle);
      signature = backupSignature(bundle);
      return { restored: true };
    } catch { return { restored: false }; }
  }

  async function requestSave(reason = 'auto') {
    if (!toy?.setCloudStorage) return { saved: false };
    if (writing || now() < nextWrite) return { skipped: 'throttled' };
    writing = true;
    try {
      const bundle = await getBackup();
      const nextSignature = backupSignature(bundle);
      if (signature === nextSignature) return { skipped: 'unchanged' };
      nextWrite = now() + minIntervalMs;
      await storage('setCloudStorage', { key: saveKey, value: JSON.stringify(bundle) });
      signature = nextSignature;
      backoffMs = 0;
      return { saved: true, reason };
    } catch {
      backoffMs = Math.min(300000, backoffMs ? backoffMs * 2 : 60000);
      nextWrite = now() + Math.max(backoffMs, minIntervalMs);
      return { saved: false, backoffMs };
    } finally { writing = false; }
  }
  return { tryRestore, requestSave };
}

export function mountToyBridge({ win = globalThis.window, doc = globalThis.document, scene, getState, showEvent } = {}) {
  const phaseA = isStaticToyMode(win, doc);
  if (!phaseA && !win?.toy) return { active: false, dispose() {} };
  const root = doc.documentElement, toy = win?.toy, buttons = [], timers = [], cleanup = [];
  const get = id => doc.getElementById?.(id);
  let disposed = false, immersive = false, switching = false, frame, stateRevision = 0;
  if (phaseA) {
    root.dataset.toyMode = '1';
    for (const id of ['reviewLink', 'sessionPanel', 'webviewNotice', 'researchCapsule', 'raidBlueprintPrompt',
      'forgeBlueprintBtn', 'worldBlueprintPrompt', 'byokPanel', 'modelStats']) {
      const node = get(id);
      if (node) node.hidden = true;
      const label = id === 'worldBlueprintPrompt' && node?.closest?.('label');
      if (label) label.hidden = true;
    }
    const status = get('raidBlueprintStatus'), description = doc.querySelector?.('#hubWorkshop .workshop-header-card .hub-desc');
    if (status) status.textContent = '本地立体遗迹生成器待命（每次随机组合 24 种立体房间）。';
    if (description) description.textContent = '浏览并装配前哨预置法术与试炼秘典，亦可进入靶场试手法。';
  }

  function syncButtons() {
    for (const button of buttons) {
      button.textContent = immersive ? '退出全屏' : '横屏全屏';
      button.disabled = switching;
    }
  }
  function clearScheduled() {
    if (frame != null) win.cancelAnimationFrame?.(frame);
    frame = undefined;
    for (const timer of timers.splice(0)) win.clearTimeout(timer);
  }
  function resize() {
    if (disposed) return;
    const style = scene?.canvas?.style;
    if (style) { style.width = ''; style.height = ''; }
    scene?.resize?.();
    scene?.cacheCanvasRect?.();
  }
  function scheduleResize(state) {
    if (disposed) return;
    if (state) {
      stateRevision++;
      const safe = normalizeToySafeArea(state);
      for (const side of ['top', 'right', 'bottom', 'left']) root.style.setProperty(`--toy-safe-${side}`, `${safe[side]}px`);
      root.style.setProperty('--toy-hud-top', `${safe.hudTop}px`);
      immersive = safe.immersive;
      root.dataset.toyImmersive = immersive ? '1' : '0';
      root.dataset.toyOrientation = safe.orientation;
      syncButtons();
    }
    clearScheduled();
    resize();
    frame = win.requestAnimationFrame?.(resize);
    for (const delay of [120, 350, 700]) timers.push(win.setTimeout(resize, delay));
  }
  function listen(target, name, handler) {
    target?.addEventListener?.(name, handler);
    cleanup.push(() => target?.removeEventListener?.(name, handler));
  }
  const viewportChanged = () => scheduleResize();
  listen(win, 'orientationchange', viewportChanged);
  listen(win, 'resize', viewportChanged);
  scheduleResize();
  const revision = stateRevision;
  try {
    const unsubscribe = toy?.onContainerChange?.(scheduleResize);
    if (typeof unsubscribe === 'function') cleanup.push(unsubscribe);
  } catch {}
  Promise.resolve().then(() => toy?.getContainerState?.()).then(state => {
    if (state && stateRevision === revision && !disposed) scheduleResize(state);
  }).catch(() => {});

  async function toggleFullscreen() {
    if (switching || disposed) return;
    const next = !immersive, revision = stateRevision;
    switching = true;
    syncButtons();
    try {
      const response = await toy.setContainerMode({ orientation: next ? 'landscape' : 'auto', immersive: next });
      if (response?.code && Number(response.code) !== 0) throw response;
      if (stateRevision === revision) immersive = next;
    } catch { if (!disposed) showEvent?.('当前容器暂时无法切换全屏'); }
    finally { switching = false; syncButtons(); scheduleResize(); }
  }
  if (typeof toy?.setContainerMode === 'function') {
    const mountButton = (host, id, className) => {
      if (!host || get(id)) return false;
      const button = doc.createElement('button');
      button.id = id;
      button.className = className;
      button.type = 'button';
      listen(button, 'click', toggleFullscreen);
      host.append(button);
      buttons.push(button);
      syncButtons();
      return true;
    };
    mountButton(doc.querySelector?.('.command nav'), 'toyFullscreenBtn', 'quiet');
    if (!mountButton(get('v4QuickBar'), 'toyQuickFullscreenBtn', 'v4-quick-btn v4-quick-secondary')
        && typeof win?.MutationObserver === 'function') {
      const target = get('worldHud') ?? doc.body ?? root;
      const observer = new win.MutationObserver(() => {
        if (disposed || mountButton(get('v4QuickBar'), 'toyQuickFullscreenBtn', 'v4-quick-btn v4-quick-secondary')) {
          observer.disconnect();
        }
      });
      observer.observe(target, { childList: true, subtree: true });
      cleanup.push(() => observer.disconnect());
    }
  }
  const cloud = createToyCloudSync({ toy, getBackup: () => win.__ashwoodLocalSim.exportBackup(),
    importBackup: bundle => win.__ashwoodLocalSim.importBackup(bundle) });
  const restored = cloud.tryRestore();
  const save = reason => restored.then(() => disposed ? undefined : cloud.requestSave(reason));
  listen(win, 'pagehide', () => save('pagehide'));
  listen(doc, 'visibilitychange', () => { if (doc.hidden || doc.visibilityState === 'hidden') void save('hidden'); });
  listen(get('saveButton'), 'click', () => save('manual'));
  return { active: true, dispose() {
    disposed = true;
    clearScheduled();
    for (const remove of cleanup.splice(0)) remove();
    for (const button of buttons.splice(0)) button.remove();
  } };
}
