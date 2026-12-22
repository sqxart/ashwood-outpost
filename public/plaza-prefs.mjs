/**
 * 本地广场与分享偏好存储（与 Wave D 实时全站广场保持相同字段结构）。
 * Wave A/B 阶段仅保存在本地；启用后端后可直接迁移至账户配置。
 */
export const PLAZA_PREFS_STORAGE_KEY = 'ashwood.plaza.prefs.v1';

export const PLAZA_SHARE_POLICIES = Object.freeze(['ask', 'auto_public', 'private']);

const DEFAULT_PREFS = () => ({
  defaultSharePolicy: 'ask',
  defaultAnonymous: false,
  creatorLabel: '',
  creatorSource: '',
  spellVisibility: {},
});

const CREATOR_SOURCES = new Set(['', 'custom', 'bilibili']);
export function sanitizeCreatorLabel(raw) {
  return String(raw ?? '').replace(/\p{Cc}/gu, '').trim().slice(0, 16);
}

let memState = { storageRef: undefined, value: DEFAULT_PREFS() };

function safeStorage() {
  let ref;
  try {
    ref = globalThis.localStorage;
  } catch {
    ref = undefined;
  }
  if (ref !== memState.storageRef) {
    memState = { storageRef: ref, value: DEFAULT_PREFS() };
  }
  return ref;
}

function normalizeVisibility(raw) {
  const out = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const [k, v] of Object.entries(raw)) {
    if (k && k.length <= 96 && (v === 'public' || v === 'private')) {
      out[k] = v;
    }
  }
  return out;
}

export function normalizePlazaPrefs(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return DEFAULT_PREFS();
  const defaultSharePolicy = PLAZA_SHARE_POLICIES.includes(raw.defaultSharePolicy)
    ? raw.defaultSharePolicy
    : 'ask';
  const creatorLabel = sanitizeCreatorLabel(raw.creatorLabel);
  const creatorSource = CREATOR_SOURCES.has(raw.creatorSource)
    ? (creatorLabel ? raw.creatorSource : '')
    : (creatorLabel ? 'custom' : '');
  return {
    defaultSharePolicy,
    defaultAnonymous: Boolean(raw.defaultAnonymous),
    creatorLabel,
    creatorSource,
    spellVisibility: normalizeVisibility(raw.spellVisibility),
  };
}

export function readPlazaPrefs() {
  const storage = safeStorage();
  if (!storage) return normalizePlazaPrefs(memState.value);
  try {
    const raw = JSON.parse(storage.getItem(PLAZA_PREFS_STORAGE_KEY) || 'null');
    if (!raw) return normalizePlazaPrefs(memState.value);
    const normalized = normalizePlazaPrefs(raw);
    memState.value = normalized;
    return normalizePlazaPrefs(normalized);
  } catch {
    return normalizePlazaPrefs(memState.value);
  }
}

export function savePlazaPrefs(patch = {}) {
  const current = readPlazaPrefs();
  const merged = normalizePlazaPrefs({
    ...current,
    ...patch,
    spellVisibility: {
      ...current.spellVisibility,
      ...(patch.spellVisibility && typeof patch.spellVisibility === 'object' ? patch.spellVisibility : {}),
    },
  });
  memState.value = merged;
  const storage = safeStorage();
  if (storage) {
    try {
      storage.setItem(PLAZA_PREFS_STORAGE_KEY, JSON.stringify(merged));
    } catch {
      /* 存储受限时保留内存状态。 */
    }
  }
  return normalizePlazaPrefs(merged);
}

export function getSpellVisibility(spellId, prefs = readPlazaPrefs()) {
  if (!spellId) return 'public';
  return prefs?.spellVisibility?.[spellId] === 'private' ? 'private' : 'public';
}

export function setSpellVisibility(spellId, visibility) {
  if (!spellId || (visibility !== 'public' && visibility !== 'private')) return readPlazaPrefs();
  return savePlazaPrefs({ spellVisibility: { [spellId]: visibility } });
}
