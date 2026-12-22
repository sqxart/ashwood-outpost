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
    hudTop: immersive ? Math.max(48, Math.ceil(top) + 8) : Math.max(16, Math.ceil(top) + 12), immersive,
    orientation: containerState?.orientation || 'auto' };
}

const saveKey = 'ashwood_save_v1';
const saveMetaKey = 'ashwood_save_v1_meta';
const saveChunkPrefix = 'ashwood_save_v1_c';
const MAX_CHUNK_BYTES = 900;
const MAX_CLOUD_KEYS = 64;
const MAX_CHUNK_COUNT = MAX_CLOUD_KEYS - 1;
const utf8Encoder = new TextEncoder();
const utf8ByteLength = value => utf8Encoder.encode(value).byteLength;

function fnvHash(text) {
  let hash = 2166136261;
  for (let i = 0; i < text.length; i++) hash = Math.imul(hash ^ text.charCodeAt(i), 16777619);
  return (hash >>> 0).toString(16).padStart(8, '0');
}

/** 按 UTF-8 安全字节上限切分字符串，避免截断多字节字符或代理对。 */
function chunkByUtf8Bytes(text, maxBytes = MAX_CHUNK_BYTES) {
  const chunks = [];
  let buf = '', bytes = 0;
  for (const ch of text) {
    const chBytes = utf8ByteLength(ch);
    if (buf && bytes + chBytes > maxBytes) {
      chunks.push(buf);
      buf = ch;
      bytes = chBytes;
    } else {
      buf += ch;
      bytes += chBytes;
    }
  }
  if (buf) chunks.push(buf);
  return chunks;
}

/** 精简可同步备份；若全量超容则降级保留核心档案、装备与自定义法术摘要，本地 IDB 仍存全量。 */
function buildCompactCloudPayload(bundle) {
  const full = JSON.stringify(bundle);
  if (chunkByUtf8Bytes(full).length <= MAX_CHUNK_COUNT) {
    return { text: full, degraded: false };
  }
  const snap = bundle?.meta?.memoryStoreSnapshot;
  let coreSnap = snap;
  if (snap && typeof snap === 'object') {
    const meta = Array.isArray(snap.metadata) ? snap.metadata : [];
    const compactMeta = meta.map(([k, v]) => {
      if (k !== 'library' || typeof v !== 'string') return [k, v];
      try {
        const list = JSON.parse(v);
        if (!Array.isArray(list)) return [k, v];
        // 超容时优先保留非共享自创法术与最近 20 条收藏，避免丢失玩家进度
        const custom = list.filter(s => s && !s.shared && !String(s.id || '').startsWith('shared-'));
        const shared = list.filter(s => s && (s.shared || String(s.id || '').startsWith('shared-'))).slice(-20);
        return [k, JSON.stringify([...custom, ...shared])];
      } catch {
        return [k, v];
      }
    });
    coreSnap = {
      ...snap,
      chunks: [],
      chunkGens: [],
      ledger: Array.isArray(snap.ledger) ? snap.ledger.slice(-30) : [],
      entities: [],
      metadata: compactMeta,
    };
  }
  const degradedBundle = {
    schemaVersion: bundle?.schemaVersion ?? 1,
    exportedAt: bundle?.exportedAt ?? Date.now(),
    degradedCloudSync: true,
    meta: {
      memoryStoreSnapshot: coreSnap,
      pendingBlueprintWorlds: [],
      blueprintReceipts: [],
    },
  };
  let text = JSON.stringify(degradedBundle);
  if (chunkByUtf8Bytes(text).length > MAX_CHUNK_COUNT && coreSnap?.metadata) {
    // 极限超容保活：仅保留 profileState 与世界索引，法术库留在本地 IDB
    degradedBundle.meta.memoryStoreSnapshot = {
      ...coreSnap,
      metadata: coreSnap.metadata.filter(([k]) => k !== 'library'),
      worlds: Array.isArray(coreSnap.worlds) ? coreSnap.worlds.slice(-8) : [],
      visits: Array.isArray(coreSnap.visits) ? coreSnap.visits.slice(-16) : [],
    };
    text = JSON.stringify(degradedBundle);
  }
  return { text, degraded: true };
}

function readCloudValue(response, key) {
  if (response && typeof response === 'object') {
    if (Object.hasOwn(response, key)) return response[key];
    if (response.data && typeof response.data === 'object' && Object.hasOwn(response.data, key)) return response.data[key];
  }
  return undefined;
}

/** 在 bilibili Toy 环境内校验玩家输入的文本内容，严格遵循官方 checkInputSafety 返回协议（status: 'ok' 或旧版 passed: true）。 */
export async function checkToyInputSafety(text, { scene = 'world_create', toy = globalThis.window?.toy,
  toyMode = isStaticToyMode() } = {}) {
  const cleaned = String(text ?? '').trim();
  if (!cleaned) return { safe: true, skipped: true };
  if (!toyMode && !toy) return { safe: true, skipped: true };
  if (typeof toy?.checkInputSafety !== 'function') return { safe: true, skipped: true };
  if (typeof toy?.isSupport === 'function' && !(await toy.isSupport('checkInputSafety'))) {
    return { safe: true, skipped: true };
  }
  let result;
  try {
    result = await toy.checkInputSafety({ text: cleaned, scene });
  } catch (error) {
    const codeText = String(error?.code ?? error?.errCode ?? error?.status ?? error?.message ?? '');
    if (codeText.includes('307044') || /rate.?limit/i.test(codeText)) {
      throw Object.assign(new Error('安全检测请求过于频繁，请稍后重试。'), { code: 'rate_limited' });
    }
    throw Object.assign(new Error('当前暂时无法完成输入安全检测，请稍后重试。'), { code: 'safety_unavailable' });
  }
  if (result?.code !== undefined && Number(result.code) === 307044) {
    throw Object.assign(new Error('安全检测请求过于频繁，请稍后重试。'), { code: 'rate_limited' });
  }
  const status = typeof result?.status === 'string' ? result.status.trim().toLowerCase() : '';
  if (status === 'rejected' || result?.safe === false || (result?.passed === false && status !== 'unavailable')) {
    throw Object.assign(new Error('输入内容未通过安全检测，请调整用词后重试。'), { code: 'content_rejected' });
  }
  if ((status === 'ok' || status === 'passed' || result?.passed === true) && status !== 'unavailable') {
    return { safe: true, result };
  }
  throw Object.assign(new Error('当前暂时无法完成输入安全检测，请稍后重试。'), { code: 'safety_unavailable' });
}

/** 仅在玩家主动点击时读取 B 站昵称；启动阶段绝不自动调用。 */
export async function fetchToyUserNickname({ toy = globalThis.window?.toy } = {}) {
  if (!toy || typeof toy.getUserProfile !== 'function') {
    return { ok: false, code: 'unsupported', message: '当前环境不支持同步 B 站昵称，可直接输入自定义署名。' };
  }
  if (typeof toy.isSupport === 'function') {
    try {
      const supported = await toy.isSupport('getUserProfile');
      if (!supported) {
        return { ok: false, code: 'unsupported', message: '当前环境不支持同步 B 站昵称，可直接输入自定义署名。' };
      }
    } catch {
      return { ok: false, code: 'unsupported', message: '当前环境暂无法读取 B 站昵称，可直接输入自定义署名。' };
    }
  }
  try {
    const profile = await toy.getUserProfile();
    const rawName = profile?.nickname ?? profile?.uname ?? profile?.data?.nickname ?? profile?.data?.uname ?? '';
    const nickname = String(rawName).replace(/\p{Cc}/gu, '').trim().slice(0, 16);
    if (!nickname) {
      return { ok: false, code: 'empty', message: '未获取到可用 B 站昵称，可直接输入自定义署名。' };
    }
    return { ok: true, nickname };
  } catch (error) {
    const code = String(error?.code ?? error?.errCode ?? error?.status ?? error?.message ?? '').toLowerCase();
    if (code.includes('not_log') || code.includes('unauth') || code.includes('login')) {
      return { ok: false, code: 'not_logged_in', message: '请先登录 B 站账号后再同步昵称，或直接自定义署名。' };
    }
    if (code.includes('denied') || code.includes('reject') || code.includes('cancel')) {
      return { ok: false, code: 'user_denied', message: '已取消 B 站昵称授权，可直接输入自定义署名。' };
    }
    if (code.includes('unsupport')) {
      return { ok: false, code: 'unsupported', message: '当前浏览器不支持同步 B 站昵称，可直接输入自定义署名。' };
    }
    return { ok: false, code: 'failed', message: '暂时无法获取 B 站昵称，可直接输入自定义署名。' };
  }
}

function backupSignature(bundle) {
  // 每次导出都会刷新时间戳，仅按实际存档内容去重。
  const { exportedAt, ...content } = bundle;
  const text = JSON.stringify(content);
  return `${text.length}/${fnvHash(text)}`;
}

export function createToyCloudSync({ toy, getBackup, importBackup, minIntervalMs = 30000, now = Date.now }) {
  let nextWrite = -Infinity, backoffMs = 0, signature, writing = false;

  async function tryRestore() {
    try {
      if (typeof toy?.getCloudStorage !== 'function') return { restored: false };
      const metaResp = await toy.getCloudStorage([saveMetaKey, saveKey]);
      if (metaResp?.code !== undefined && Number(metaResp.code) !== 0) throw metaResp;
      const metaRaw = readCloudValue(metaResp, saveMetaKey);
      if (typeof metaRaw === 'string' && metaRaw) {
        const meta = JSON.parse(metaRaw);
        const count = Number(meta?.chunks);
        if (meta?.v === 2 && Number.isInteger(count) && count >= 1 && count <= MAX_CHUNK_COUNT) {
          const keys = Array.from({ length: count }, (_, i) => `${saveChunkPrefix}${i}`);
          const chunkResp = await toy.getCloudStorage(keys);
          if (chunkResp?.code !== undefined && Number(chunkResp.code) !== 0) throw chunkResp;
          const parts = keys.map(k => readCloudValue(chunkResp, k));
          if (parts.some(p => typeof p !== 'string')) return { restored: false, reason: 'missing_chunk' };
          const joined = parts.join('');
          if (meta.hash && fnvHash(joined) !== meta.hash) return { restored: false, reason: 'hash_mismatch' };
          const bundle = JSON.parse(joined);
          if (bundle?.schemaVersion !== 1 || !bundle.meta?.memoryStoreSnapshot) return { restored: false };
          await importBackup(bundle);
          signature = backupSignature(bundle);
          return { restored: true, sharded: true, chunks: count, degraded: Boolean(meta.degraded) };
        }
      }
      // 向下兼容旧版单 key 存档读取
      const raw = readCloudValue(metaResp, saveKey) ?? metaResp?.data?.value ?? metaResp?.value;
      if (raw === undefined) return { restored: false };
      const bundle = typeof raw === 'string' ? JSON.parse(raw) : raw;
      if (bundle?.schemaVersion !== 1 || !bundle.meta?.memoryStoreSnapshot) return { restored: false };
      await importBackup(bundle);
      signature = backupSignature(bundle);
      return { restored: true, legacy: true };
    } catch { return { restored: false }; }
  }

  async function requestSave(reason = 'auto') {
    if (typeof toy?.setCloudStorage !== 'function') return { saved: false };
    if (writing || now() < nextWrite) return { skipped: 'throttled' };
    writing = true;
    try {
      const bundle = await getBackup();
      const nextSignature = backupSignature(bundle);
      if (signature === nextSignature) return { skipped: 'unchanged' };
      nextWrite = now() + minIntervalMs;
      const { text, degraded } = buildCompactCloudPayload(bundle);
      const parts = chunkByUtf8Bytes(text, MAX_CHUNK_BYTES);
      if (parts.length > MAX_CHUNK_COUNT) {
        return { saved: false, reason: 'cloud_quota_exceeded', degraded: true };
      }
      const metaObj = { v: 2, chunks: parts.length, hash: fnvHash(text), bytes: utf8ByteLength(text), degraded };
      const payload = { [saveMetaKey]: JSON.stringify(metaObj) };
      for (let i = 0; i < parts.length; i++) payload[`${saveChunkPrefix}${i}`] = parts[i];
      const response = await toy.setCloudStorage(payload);
      if (response?.code !== undefined && Number(response.code) !== 0) throw response;
      signature = nextSignature;
      backoffMs = 0;
      return { saved: true, reason, chunks: parts.length, degraded, keys: parts.length + 1 };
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
  const supports = async name => {
    if (typeof toy?.[name] !== 'function') return false;
    if (typeof toy?.isSupport !== 'function') return true;
    try { return Boolean(await toy.isSupport(name)); } catch { return false; }
  };
  let disposed = false, immersive = false, switching = false, frame, stateRevision = 0;
  if (phaseA) {
    root.dataset.toyMode = '1';
    root.dataset.toyHost = /BiliApp/i.test(win?.navigator?.userAgent || '') ? 'app' : 'web';
    for (const id of ['reviewLink', 'sessionPanel', 'webviewNotice', 'researchCapsule', 'raidBlueprintPrompt',
      'forgeBlueprintBtn', 'worldBlueprintPrompt', 'byokPanel', 'modelStats']) {
      const node = get(id);
      if (node) node.hidden = true;
      const label = id === 'worldBlueprintPrompt' && node?.closest?.('label');
      if (label) label.hidden = true;
    }
    const status = get('raidBlueprintStatus'), description = doc.querySelector?.('#hubWorkshop .workshop-header-card .hub-desc');
    if (status) status.textContent = '本地立体遗迹生成器待命（每次随机组合 24 种立体房间）。';
    if (description) description.textContent = '写下想造的魔法直接生成，也可在下方魔法库或法术殿堂挑选试玩。';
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
      // B 站 App 的 safeArea.top 已含状态栏与顶部胶囊高度，避免额外 +12px 叠加造成大片留空；沉浸或小顶栏仍留胶囊安全高度。
      const hudTop = root.dataset.toyHost === 'web' && !safe.immersive
        ? Math.max(4, Math.ceil(safe.top))
        : (safe.immersive ? Math.max(48, Math.ceil(safe.top)) : Math.max(44, Math.ceil(safe.top)));
      root.style.setProperty('--toy-hud-top', `${hudTop}px`);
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
  Promise.resolve().then(async () => {
    if (disposed) return;
    try {
      if (await supports('onContainerChange')) {
        const unsubscribe = toy.onContainerChange(scheduleResize);
        if (typeof unsubscribe === 'function') cleanup.push(unsubscribe);
      }
    } catch {}
    try {
      const state = (await supports('getContainerState')) ? await toy.getContainerState() : undefined;
      if (state && stateRevision === revision && !disposed) scheduleResize(state);
    } catch {}
  });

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
  void supports('setContainerMode').then(ok => {
    if (!ok || disposed) return;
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
  });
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
