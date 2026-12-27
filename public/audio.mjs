import { combatScope } from './snapshot.mjs';

const fadeSeconds = .85;
const muteKey = 'ashwood.audio.muted';
const volumeKey = 'ashwood.audio.volume';
const unlockEvents = ['pointerdown', 'touchend', 'click', 'keydown'];
const biomeByPlace = { 灰林疏影: 'ashwood', 秋枫林带: 'autumn', 荧光菌沼: 'mycelia', 紫晶矿脉: 'amethyst' };
const spellElements = ['fire', 'ice', 'lightning', 'wind', 'plant', 'shadow', 'space'];
const spellSlots = ['q', 'e', '1', '2', '3', '4'];
const tones = {
  confirm: [523, .12, .08], stele: [660, .27, .12], boon: [587, .23, .22],
  enchant: [440, .18, .16], tab: [392, .085, .05], overcharge: [784, .11, .18],
  dash: [320, .09, .35],
  cdCharge: [740, .075, .28], cdCut: [880, .065, .22], manaDeny: [175, .11, -.22],
};

function readSetting(key) {
  try { return globalThis.localStorage?.getItem(key); } catch { return null; }
}

function writeSetting(key, value) {
  try { globalThis.localStorage?.setItem(key, String(value)); } catch {}
}

// Soft synth voice with an attack, a falling envelope and a limited harmonic.
function synthUiTone(context, kind) {
  const [frequency, duration, sweep] = tones[kind] ?? tones.confirm;
  const rate = context.sampleRate;
  const buffer = context.createBuffer(1, Math.ceil(rate * duration), rate);
  const samples = buffer.getChannelData(0);
  let phase = 0;
  for (let i = 0; i < samples.length; i++) {
    const t = i / rate;
    const progress = t / duration;
    const attack = Math.min(1, t / .012);
    const release = (1 - progress) ** 2;
    phase += 2 * Math.PI * frequency * (1 + sweep * progress) / rate;
    const wave = Math.sin(phase) + .13 * Math.sin(phase * 2);
    samples[i] = wave * attack * release * .13;
  }
  return buffer;
}

// Deterministic pseudo-noise generator so procedural cues stay repeatable across browsers/tests.
function makeCueRng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return (s / 4294967296) * 2 - 1;
  };
}

export function synthAmbushThunderBuffer(context) {
  const duration = 0.85;
  const rate = context.sampleRate || 44100;
  const length = Math.ceil(rate * duration);
  const buffer = context.createBuffer(1, length, rate);
  const samples = buffer.getChannelData(0);
  const rng = makeCueRng(0x51a7b3);
  let phase = 0, lp = 0;
  for (let i = 0; i < length; i++) {
    const t = i / rate;
    const progress = t / duration;
    const attack = Math.min(1, t / 0.008);
    const freq = 92 - 58 * Math.pow(progress, 0.55);
    phase += 2 * Math.PI * freq / rate;
    const rumble = (Math.sin(phase) + 0.35 * Math.sin(phase * 1.5)) * Math.pow(1 - progress, 1.85);
    const raw = rng();
    lp += (raw - lp) * (progress < 0.16 ? 0.36 : 0.12);
    const crack = lp * Math.pow(1 - progress, 2.7) * 0.72;
    samples[i] = Math.max(-0.55, Math.min(0.55, (rumble * 0.36 + crack * 0.42) * attack));
  }
  return buffer;
}

export function synthCodexWindupHumBuffer(context) {
  const duration = 0.58;
  const rate = context.sampleRate || 44100;
  const length = Math.ceil(rate * duration);
  const buffer = context.createBuffer(1, length, rate);
  const samples = buffer.getChannelData(0);
  let p1 = 0, p2 = 0, p3 = 0;
  for (let i = 0; i < length; i++) {
    const t = i / rate;
    const progress = t / duration;
    const env = Math.min(1, t / 0.14) * Math.pow(1 - progress, 1.35);
    const sweep = 1 + 0.18 * progress;
    p1 += 2 * Math.PI * 108 * sweep / rate;
    p2 += 2 * Math.PI * 162 * sweep / rate;
    p3 += 2 * Math.PI * 221 * sweep / rate;
    const lfo = 0.78 + 0.22 * Math.sin(2 * Math.PI * 9 * t);
    const wave = Math.sin(p1) * 0.52 + Math.sin(p2) * 0.32 + Math.sin(p3) * 0.16;
    samples[i] = wave * env * lfo * 0.24;
  }
  return buffer;
}

export function synthParryShatterBuffer(context) {
  const duration = 0.34;
  const rate = context.sampleRate || 44100;
  const length = Math.ceil(rate * duration);
  const buffer = context.createBuffer(1, length, rate);
  const samples = buffer.getChannelData(0);
  const rng = makeCueRng(0x9c3d11);
  let p1 = 0, p2 = 0, p3 = 0;
  for (let i = 0; i < length; i++) {
    const t = i / rate;
    const progress = t / duration;
    const attack = Math.min(1, t / 0.002);
    p1 += 2 * Math.PI * 1180 / rate;
    p2 += 2 * Math.PI * 1740 / rate;
    p3 += 2 * Math.PI * 2630 / rate;
    const ring = (Math.sin(p1) * 0.5 + Math.sin(p2) * 0.32 + Math.sin(p3) * 0.18) * Math.pow(1 - progress, 2.4);
    const spark = rng() * Math.pow(1 - progress, 4.2) * 0.45;
    samples[i] = Math.max(-0.5, Math.min(0.5, (ring * 0.34 + spark * 0.36) * attack));
  }
  return buffer;
}

export function resolveAudioFormats(doc = globalThis.document, nav = globalThis.navigator) {
  if (typeof doc?.createElement !== 'function') return ['ogg', 'webm'];
  const audio = doc.createElement('audio');
  const canOgg = audio.canPlayType?.('audio/ogg; codecs="vorbis"') !== '';
  const canMp4 = Boolean(audio.canPlayType?.('audio/mp4; codecs="mp4a.40.2"') || audio.canPlayType?.('audio/mp4'));
  const ua = String(nav?.userAgent || '');
  const isWebKit = /iPhone|iPad|iPod/i.test(ua) ||
    (/AppleWebKit/i.test(ua) && !/Chrome|Chromium|CriOS|Edg|OPR|Android|Firefox/i.test(ua));
  if (canMp4 && (!canOgg || isWebKit)) return ['m4a', 'webm', 'ogg'];
  return canOgg ? ['ogg', 'webm'] : ['webm', 'ogg'];
}

export function createAudioSystem({
  baseUrl = '/assets/audio/', fetchImpl = globalThis.fetch, createContext, terrainAtFn, seedNumberFn, doc = globalThis.document,
} = {}) {
  const base = baseUrl.endsWith('/') ? baseUrl : baseUrl + '/';
  const storedVolume = readSetting(volumeKey);
  let volume = storedVolume != null && Number.isFinite(Number(storedVolume))
    ? Math.max(0, Math.min(1, Number(storedVolume))) : .55;
  let muted = readSetting(muteKey) === 'true';
  let context, masterGain, unlocking, unlocked = false, disposed = false, initialized = false;
  let cachedBiomeSample = null;
  let lastReconciledKey = null;
  let manifestData, manifestInFlight, manifestRetryAt = 0, manifestBackoff = 1000;
  let previousEvents, scope = null;
  let playbackToken = new Set();
  const buffers = new Map(), lastSfx = new Map(), sources = new Set();
  const pendingBuffers = new Map(), failedBuffers = new Map();
  const localSlashAt = [], localCastAt = [], localOverchargeAt = [];
  const localHitAt = [], localSteleAt = [];
  const layers = { bgm: {}, ambience: {} };
  const formats = resolveAudioFormats(doc, doc?.defaultView?.navigator);

  /** 清单仅在成功解析后常驻，同一时刻的加载共享一个请求。 */
  function loadManifest() {
    if (manifestData || disposed || Date.now() < manifestRetryAt) return manifestData;
    manifestInFlight ??= Promise.resolve().then(async () => {
      const response = await fetchImpl?.(base + 'audio-manifest.json');
      const catalog = response?.ok && await response.json();
      if (!catalog || typeof catalog !== 'object' || Array.isArray(catalog)) throw Error('无效音频清单');
      manifestData = catalog;
      return catalog;
    }).catch(() => {
      manifestRetryAt = Date.now() + manifestBackoff;
      manifestBackoff = Math.min(30000, manifestBackoff * 2);
      return null;
    }).finally(() => { manifestInFlight = null; });
    return manifestInFlight;
  }

  /** 预取清单并监听首次手势，重复初始化不会重复注册。 */
  function init() {
    if (disposed || initialized) return;
    initialized = true;
    void loadManifest();
    doc?.addEventListener('visibilitychange', onVisibility);
    listenForGesture();
  }

  function listenForGesture() {
    for (const type of unlockEvents) doc?.addEventListener(type, onUnlockGesture, true);
  }

  function removeUnlockListeners() {
    for (const type of unlockEvents) doc?.removeEventListener(type, onUnlockGesture, true);
  }

  function onUnlockGesture(event) {
    // 触屏手势在 touchend 激活，避免 pointerdown 发起尚不能完成的 resume。
    if (event?.type === 'pointerdown' && event.pointerType === 'touch') return;
    return unlock();
  }

  function updateGain() {
    if (masterGain) masterGain.gain.value = muted || doc?.hidden ? 0 : volume;
  }

  function onVisibility() {
    updateGain();
    if (!doc?.hidden && !muted && context) void unlock();
  }

  function onContextState() {
    if (!disposed && context.state !== 'running') {
      unlocked = false;
      listenForGesture();
    }
  }

  function unlock() {
    if (disposed || doc?.hidden) return Promise.resolve(false);
    if (unlocked && context?.state === 'running') return Promise.resolve(true);
    if (unlocking) return unlocking;
    init();
    unlocking = (async () => {
      if (!context) {
        const Context = globalThis.AudioContext ?? globalThis.webkitAudioContext;
        const created = createContext ? createContext() : Context ? new Context() : null;
        if (typeof created?.then === 'function') {
          context = await created;
          if (disposed) {
            await context?.close?.();
            return false;
          }
        } else context = created;
      }
      if (!context) return false;
      // 调用 resume 必须发生在触发 unlock 的手势栈内。
      if (context.state !== 'running') await context.resume?.();
      if (disposed || context.state !== 'running') return false;
      if (!masterGain) {
        masterGain = context.createGain();
        masterGain.connect(context.destination);
        context.addEventListener?.('statechange', onContextState);
      }
      updateGain();
      unlocked = true;
      removeUnlockListeners();
      reconcileLayers();
      return true;
    })().catch(() => false).then(ok => {
      unlocked = ok;
      if (!ok && !disposed) listenForGesture();
      return ok;
    }).finally(() => { unlocking = null; });
    return unlocking;
  }

  /** 解码成功才缓存音轨，临时错误按曲名退避，同一曲目的格式共用一次尝试。 */
  function loadBuffer(name, layer) {
    const key = layer + '/' + name;
    if (buffers.has(key)) return buffers.get(key);
    if (pendingBuffers.has(key)) return pendingBuffers.get(key);
    const failure = failedBuffers.get(key);
    if (failure && Date.now() < failure.at + failure.backoffMs) return null;
    const pending = (async () => {
      const catalog = await loadManifest();
      if (disposed) return null;
      const list = layer === 'sfx' ? Object.values(catalog?.sfxGroups ?? {}).flat() : catalog?.[layer] ?? [];
      const file = Array.isArray(list) && list.find(item => typeof item === 'string' && item.replace(/\.(ogg|webm|m4a)$/, '') === name);
      if (!file && layer !== 'sfx') return null;
      const stem = (file ?? name).replace(/\.(ogg|webm|m4a)$/, '');
      for (const format of formats) {
        if (disposed) break;
        try {
          const response = await fetchImpl?.(base + (layer === 'sfx' ? 'sfx/' : '') + stem + '.' + format);
          if (response?.ok) return await context.decodeAudioData(await response.arrayBuffer());
        } catch {}
      }
      return null;
    })().then(buffer => {
      if (disposed) return null;
      if (buffer) {
        buffers.set(key, buffer);
        failedBuffers.delete(key);
      } else if (manifestData || layer === 'sfx') {
        // 清单本身失败已有独立的退避窗口，无须为每首背景曲重复计时。
        failedBuffers.set(key, { at: Date.now(), backoffMs: Math.min(15000, (failure?.backoffMs ?? 250) * 2),
          attempts: (failure?.attempts ?? 0) + 1 });
      }
      return buffer;
    }).finally(() => { pendingBuffers.delete(key); });
    pendingBuffers.set(key, pending);
    return pending;
  }

  /** 循环音源可预约在旧曲淡出结束时起播，避免同层音源重叠。 */
  function startSource(buffer, level, loop = false, startAt = context.currentTime, pan = null) {
    const source = context.createBufferSource(), gain = context.createGain();
    source.buffer = buffer;
    source.loop = loop;
    gain.gain.value = loop ? 0 : level;
    source.connect(gain);
    let panner = null;
    if (pan != null && Number.isFinite(Number(pan)) && typeof context.createStereoPanner === 'function') {
      try {
        panner = context.createStereoPanner();
        panner.pan.value = Math.max(-1, Math.min(1, Number(pan)));
        gain.connect(panner);
        panner.connect(masterGain);
      } catch {
        panner = null;
        gain.connect(masterGain);
      }
    } else {
      gain.connect(masterGain);
    }
    sources.add(source);
    source.onended = () => {
      sources.delete(source);
      source.disconnect();
      gain.disconnect();
      panner?.disconnect?.();
    };
    source.start(startAt);
    if (loop) {
      gain.gain.setValueAtTime?.(0, startAt);
      gain.gain.linearRampToValueAtTime(level, startAt + fadeSeconds);
    }
    return { source, gain, startAt };
  }

  /** 正在播放的循环淡出，尚未到起播时刻的循环可直接取消。 */
  function fadeOut(layer) {
    if (!layer.playing) return;
    const { source, gain } = layer.playing;
    const now = context.currentTime;
    if (layer.playing.startAt > now) {
      source.stop(now);
      layer.playing = null;
      return;
    }
    const control = gain.gain;
    if (control.cancelAndHoldAtTime) control.cancelAndHoldAtTime(now);
    else {
      control.cancelScheduledValues?.(now);
      control.setValueAtTime?.(control.value, now);
    }
    control.linearRampToValueAtTime(0, now + fadeSeconds);
    layer.silentAt = now + fadeSeconds;
    source.stop(layer.silentAt);
    layer.playing = null;
  }

  /** 只让仍生效的请求切歌，加载期间或失败时保留正在播放的曲目。 */
  async function reconcileLayer(kind, level) {
    const layer = layers[kind];
    const target = muted ? null : layer.target;
    if (!target) {
      layer.request = null;
      fadeOut(layer);
      return;
    }
    if (layer.playing?.name === target) {
      layer.request = null;
      return;
    }
    if (layer.request?.target === target) return;
    const request = { target };
    layer.request = request;
    const buffer = await loadBuffer(target, kind);
    if (disposed || muted || layer.request !== request) return;
    layer.request = null;
    if (!buffer) return;
    fadeOut(layer);
    const startAt = Math.max(context.currentTime, layer.silentAt ?? 0);
    layer.playing = { ...startSource(buffer, level, true, startAt), name: target };
  }

  function reconcileLayers() {
    if (!unlocked || disposed) return;
    void reconcileLayer('bgm', .42).catch(() => {});
    void reconcileLayer('ambience', .33).catch(() => {});
  }

  /** 场景切换允许立即重试目标曲目，普通快照仍遵守退避窗口。 */
  function setLayerTarget(kind, target) {
    const layer = layers[kind];
    if (target && layer.target !== target) {
      manifestRetryAt = 0;
      failedBuffers.delete(kind + '/' + target);
    }
    layer.target = target;
  }

  /** 仅当清单失败或当前目标音轨自身退避窗口到期时，才在稳态快照中放行一次重试。 */
  function hasDueRetry() {
    const now = Date.now();
    if (!manifestData && !manifestInFlight && now >= manifestRetryAt) return true;
    for (const kind of ['bgm', 'ambience']) {
      const target = layers[kind]?.target;
      if (!target) continue;
      const key = `${kind}/${target}`;
      if (pendingBuffers.has(key)) continue;
      const failure = failedBuffers.get(key);
      if (failure && now >= failure.at + failure.backoffMs) return true;
    }
    return false;
  }

  /** 新场次可复用解码缓存，旧场次的一次性声音到此失效。 */
  function syncPlaybackScope(snapshot) {
    const next = combatScope(snapshot);
    if (next === scope) return;
    scope = next;
    playbackToken = new Set();
    previousEvents = undefined;
    lastSfx.clear();
    for (const queue of [localSlashAt, localCastAt, localOverchargeAt, localHitAt, localSteleAt]) queue.length = 0;
  }

  /** 根据世界快照同步配乐与环境音。 */
  function syncState(snapshot) {
    syncPlaybackScope(snapshot);
    const world = snapshot?.world;
    const player = snapshot?.combat?.player ?? world;
    const time = snapshot?.time ?? 0;
    const enemies = snapshot?.combat?.enemies ?? [];
    let bgm = 'bgm-hub', ambience = null;
    if (snapshot?.location === 'world') {
      const alive = enemies.filter(enemy => enemy.hp > 0);
      const combat = alive.some(enemy => enemy.windup === true || enemy.rush === true ||
        enemy.windup > time || enemy.rush > time ||
        (Math.abs((enemy.z ?? 0) - (player?.z ?? 0)) < 2 &&
          Math.hypot(enemy.x - player?.x, enemy.y - player?.y) < 8));
      bgm = alive.some(enemy => enemy.boss) ? 'bgm-boss' : combat ? 'bgm-combat' : 'bgm-explore';
      const underground = (player?.z ?? 0) < -.5;
      const worldKey = `${world?.id ?? ''}:${world?.seed ?? ''}:${world?.version ?? ''}:${world?.kind ?? ''}:${world?.biome ?? ''}:${player?.biome ?? ''}`;
      const place = world?.place ?? '';
      const px = player?.x ?? 0, py = player?.y ?? 0;
      if (cachedBiomeSample && cachedBiomeSample.worldKey === worldKey && cachedBiomeSample.place === place
        && cachedBiomeSample.underground === underground
        && Math.hypot(px - cachedBiomeSample.x, py - cachedBiomeSample.y) < 1.5) {
        ambience = cachedBiomeSample.ambience;
      } else {
        const biome = world?.biome ?? player?.biome ?? (world?.seed != null && player
          ? terrainAtFn?.(seedNumberFn?.(world.seed) ?? world.seed, player.x, player.y, {
            version: world.version, worldKind: world.kind, worldModifiers: world.worldModifiers,
          })?.biome : null);
        const placeBiome = Object.entries(biomeByPlace).find(([name, id]) =>
          world?.place?.includes(name) || world?.place?.includes(id))?.[1];
        ambience = underground ? 'amb-underground'
          : 'amb-' + (Object.values(biomeByPlace).includes(biome) ? biome : placeBiome ?? 'ashwood');
        cachedBiomeSample = { worldKey, place, underground, x: px, y: py, ambience };
      }
    }
    const targetKey = `${bgm}|${ambience ?? ''}`;
    setLayerTarget('bgm', bgm);
    setLayerTarget('ambience', ambience);
    if (unlocked && !disposed && (targetKey !== lastReconciledKey || hasDueRetry())) {
      lastReconciledKey = targetKey;
      reconcileLayers();
    }
  }

  function audible() {
    return !disposed && !muted && !doc?.hidden && volume > 0 && unlocked && context?.state === 'running';
  }

  function playUiTone(kind = 'confirm') {
    if (!audible()) return;
    try { startSource(synthUiTone(context, kind), 1); } catch {}
  }

  function playCueBuffer(name, builder, level = 0.9, pan = null) {
    if (!audible()) return false;
    const now = context.currentTime;
    if (now - (lastSfx.get(name) ?? -Infinity) < .06) return false;
    lastSfx.set(name, now);
    try {
      startSource(builder(context), level, false, now, pan);
      return true;
    } catch {
      return false;
    }
  }

  function playAmbushThunder() {
    return playCueBuffer('cue-ambush-thunder', synthAmbushThunderBuffer, 0.92);
  }

  function playCodexWindupHum(pan = 0) {
    const clamped = Number.isFinite(Number(pan)) ? Math.max(-1, Math.min(1, Number(pan))) : 0;
    return playCueBuffer('cue-codex-windup', synthCodexWindupHumBuffer, 0.78, clamped);
  }

  function playParryShatter() {
    return playCueBuffer('cue-parry-shatter', synthParryShatterBuffer, 0.88);
  }

  async function playSfx(name, fallbackTone, { immediate = false } = {}) {
    if (!audible() || !/^sfx-[a-z0-9-]+$/.test(name)) return;
    const now = context.currentTime;
    if (now - (lastSfx.get(name) ?? -Infinity) < .06) return;
    lastSfx.set(name, now);
    if (immediate && !buffers.has('sfx/' + name)) {
      // 首次交互先给合成反馈，同时为下次加载采样。
      playUiTone(fallbackTone);
      await loadBuffer(name, 'sfx');
      return;
    }
    const token = playbackToken;
    if (token.has(name)) return;
    token.add(name);
    try {
      const buffer = buffers.get('sfx/' + name) ?? await loadBuffer(name, 'sfx');
      if (token !== playbackToken || !audible()) return;
      if (buffer) startSource(buffer, .65);
      else if (fallbackTone) playUiTone(fallbackTone);
    } catch {
      if (token === playbackToken && fallbackTone) playUiTone(fallbackTone);
    } finally {
      token.delete(name);
    }
  }

  function consumeLocalEcho(queue, nowMs, windowMs = 650) {
    while (queue.length && nowMs - queue[0] >= windowMs) queue.shift();
    if (!queue.length) return false;
    queue.shift();
    return true;
  }

  function playLocalSlash(step = 1) {
    if (!unlocked || muted || disposed) return;
    localSlashAt.push(performance.now());
    if (localSlashAt.length > 8) localSlashAt.shift();
    const n = [1, 2, 3].includes(step) ? step : 1;
    void playSfx('sfx-sword-' + n);
  }

  function playLocalCast(element, overcharged = false) {
    if (!unlocked || muted || disposed || !spellElements.includes(element)) return;
    const nowMs = performance.now();
    localCastAt.push(nowMs);
    if (localCastAt.length > 8) localCastAt.shift();
    void playSfx('sfx-spell-' + (element === 'ice' ? 'frost' : element));
    if (overcharged) {
      localOverchargeAt.push(nowMs);
      if (localOverchargeAt.length > 8) localOverchargeAt.shift();
      playUiTone('overcharge');
    }
  }

  function playLocalDash() {
    playUiTone('dash');
  }

  function playLocalHit(armored = false) {
    if (!unlocked || muted || disposed) return;
    localHitAt.push(performance.now());
    if (localHitAt.length > 16) localHitAt.shift();
    void playSfx(armored ? 'sfx-hit-armor' : 'sfx-hit-light', 'confirm', { immediate: true });
  }

  function playLocalInteract(kind = '') {
    if (!unlocked || muted || disposed) return;
    const stele = kind === 'trial-stele';
    if (stele) {
      localSteleAt.push(performance.now());
      if (localSteleAt.length > 8) localSteleAt.shift();
    }
    void playSfx(stele ? 'sfx-stele-chime' : 'sfx-ui-confirm', stele ? 'stele' : 'confirm', { immediate: true });
  }

  /** 从快照增量识别战斗事件，同一次施法只触发一次元素音效。 */
  function syncEvents(snapshot) {
    syncPlaybackScope(snapshot);
    if (snapshot?.location !== 'world') {
      previousEvents = undefined;
      localSteleAt.length = 0;
      return;
    }
    const { combat, mission, time = 0 } = snapshot;
    const player = combat?.player;
    const lastCast = player?.lastCast;
    const borrowed = player?.borrowed;
    const lastCastSlot = lastCast?.slot === 'borrowed'
      ? 'borrowed:' + (lastCast.skillId ?? borrowed?.skillId ?? borrowed?.skill?.id ?? '')
      : lastCast?.slot;
    const cooldowns = { ...snapshot.world?.cooldowns };
    for (const [slot, until] of Object.entries(player?.cooldowns ?? {})) {
      cooldowns[slot] = Math.max(until ?? 0, cooldowns[slot] ?? 0);
    }
    const props = combat?.props ?? snapshot.entities ?? [];
    const sword = combat?.swordEffect ?? snapshot.swordEffect ?? player?.swordEffect;
    const slashes = (combat?.effects ?? []).filter(effect => effect.kind === 'slash');
    if (sword) slashes.push(sword);
    const frame = {
      world: snapshot.world?.id, run: mission?.runId, floor: mission?.floor, time,
      slashes: new Set(slashes.map(effect => effect.id ?? effect.until ?? effect)),
      cooldowns,
      lastCastTime: lastCast?.time ?? null,
      stagger: new Set((combat?.enemies ?? []).filter(enemy => enemy.staggerUntil > time).map(enemy => enemy.id)),
      steles: new Set(props.filter(prop => prop.kind === 'trial-stele' && prop.highlightHint).map(prop => prop.id)),
      chests: new Set(props.filter(prop => prop.chestState === 'claimed' ||
        (prop.challengeChest || /chest/.test(prop.kind ?? '')) && prop.active).map(prop => prop.id)),
      boon: mission?.pendingBoonChoice?.join('|'),
      relics: new Set((snapshot.profile?.relics?.owned ?? []).map(relic => relic.id ?? relic)),
      resonances: new Set((combat?.events ?? []).filter(event => event.type === 'resonance').map(event => event.id)),
      overcharges: new Set((combat?.events ?? []).filter(event => event.type === 'overcharge-cast').map(event => event.id)),
      enchant: player?.enchant?.element,
    };
    const previous = previousEvents;
    previousEvents = frame;
    if (!previous || previous.world !== frame.world || previous.run !== frame.run ||
        previous.floor !== frame.floor || previous.time > time) return;
    const nowMs = performance.now();
    const added = (now, before) => [...now].some(id => !before.has(id));
    if (added(frame.slashes, previous.slashes)) {
      if (!consumeLocalEcho(localSlashAt, nowMs)) {
        const latest = slashes.at(-1);
        const step = latest?.dashStrike ? 3 : (latest?.combo ?? player?.comboStep);
        void playSfx('sfx-sword-' + ([1, 2, 3].includes(step) ? step : 1));
      }
    }
    /** 从普通槽或独立秘典槽获取当前装配的元素。 */
    function equippedElement(slot) {
      if (slot.startsWith('borrowed:')) {
        return (borrowed?.skillId ?? borrowed?.skill?.id) === slot.slice(9) ? borrowed?.skill?.element : null;
      }
      return combat?.skills?.find(skill => skill.slot === slot)?.element;
    }

    const triggeredSlots = new Set();
    /** 记录成功识别的施法槽，供时间戳路径去重。 */
    function playSpell(slot, element) {
      if (!spellElements.includes(element)) return;
      triggeredSlots.add(slot);
      if (!consumeLocalEcho(localCastAt, nowMs)) {
        void playSfx('sfx-spell-' + (element === 'ice' ? 'frost' : element));
      }
    }

    for (const [slot, until] of Object.entries(frame.cooldowns)) {
      if (!(spellSlots.includes(slot) || slot.startsWith('borrowed:')) || until <= Math.max(time, previous.cooldowns[slot] ?? 0)) continue;
      playSpell(slot, equippedElement(slot) ?? (slot === lastCastSlot ? lastCast.element : null));
    }
    const newCast = Number.isFinite(lastCast?.time) && lastCast.time !== previous.lastCastTime;
    if (newCast && !triggeredSlots.has(lastCastSlot)) {
      playSpell(lastCastSlot, lastCast.element ?? equippedElement(lastCastSlot ?? ''));
    }
    // 当前服务端也会独立记录过载事件，兼容近期施法数据未携带过载标记的快照。
    if (((newCast && lastCast.overcharged === true) || added(frame.overcharges, previous.overcharges))
      && !consumeLocalEcho(localOverchargeAt, nowMs)) {
      playUiTone('overcharge');
    }
    if (added(frame.stagger, previous.stagger)) void playSfx('sfx-stagger-break');
    if (added(frame.resonances, previous.resonances)) void playSfx('sfx-resonance');
    if (added(frame.steles, previous.steles) && !consumeLocalEcho(localSteleAt, nowMs, 1600)) {
      void playSfx('sfx-stele-chime', 'stele');
    }
    if (frame.boon && frame.boon !== previous.boon) playUiTone('boon');
    if (added(frame.relics, previous.relics)) void playSfx('sfx-pickup-relic', 'confirm');
    if (added(frame.chests, previous.chests)) void playSfx('sfx-ui-confirm', 'confirm');
    if (frame.enchant && frame.enchant !== previous.enchant) playUiTone('enchant');
  }

  function setMuted(value) {
    muted = Boolean(value);
    writeSetting(muteKey, muted);
    updateGain();
    reconcileLayers();
  }

  function setVolume(value) {
    const next = Number(value);
    if (!Number.isFinite(next)) return;
    volume = Math.max(0, Math.min(1, next));
    writeSetting(volumeKey, volume);
    updateGain();
  }

  /** 释放音源和缓冲，晚到的解码结果由释放标志拦截。 */
  function dispose() {
    if (disposed) return;
    disposed = true;
    cachedBiomeSample = null;
    lastReconciledKey = null;
    doc?.removeEventListener('visibilitychange', onVisibility);
    context?.removeEventListener?.('statechange', onContextState);
    removeUnlockListeners();
    for (const source of sources) {
      try { source.stop(); } catch {}
    }
    sources.clear();
    for (const layer of [layers.bgm, layers.ambience]) {
      layer.playing = null;
      layer.target = null;
    }
    buffers.clear();
    pendingBuffers.clear();
    failedBuffers.clear();
    lastSfx.clear();
    localSlashAt.length = 0;
    localCastAt.length = 0;
    localOverchargeAt.length = 0;
    localHitAt.length = 0;
    localSteleAt.length = 0;
    try { void context?.close?.()?.catch(() => {}); } catch {}
  }

  return {
    init, unlock, syncState, syncEvents, playSfx, playUiTone, playLocalSlash, playLocalCast,
    playAmbushThunder, playCodexWindupHum, playParryShatter,
    playShieldBreakSfx: () => playSfx('sfx-stagger-break', 'confirm', { immediate: true }),
    playLocalDash, playLocalHit, playLocalInteract, setMuted, isMuted: () => muted,
    setVolume, getVolume: () => volume, dispose,
    getDebugState: () => ({
      bgm: layers.bgm.target, ambience: layers.ambience.target, unlocked, muted, volume,
      masterGain: masterGain?.gain.value ?? null,
      playingBgm: layers.bgm.playing?.name ?? null,
      playingAmbience: layers.ambience.playing?.name ?? null,
    }),
  };
}
