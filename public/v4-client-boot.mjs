import { resolveSimMode } from './local-sim-transport.mjs';
import { combatScope } from './snapshot.mjs';
import { createAudioSystem } from './audio.mjs';
import { collectVisibleControlRects, computeAutoDodgeTop, createHudLayout, isAnyModalVisible, resolveTopNoticeSlot } from './hud-layout.mjs';
import { createHpBarsOverlay } from './hud-hp-bars.mjs';
import { createMinimapOverlay } from './hud-minimap.mjs';
import { createTrialGuide } from './trial-guide.mjs';
import { mountOnboardingTutorial } from './onboarding-tutorial.mjs';
import { createHubDiorama, companionVariants } from './hub-diorama.mjs';
import { createWorkshopPreview } from './workshop-preview.mjs';
import { showWorkshopToast } from './workshop-ui.mjs';
import { BOSS_CATALOG } from './monster-catalog.mjs';
import { mountEndgameHud } from './hud-endgame-v45.mjs';
import { findSmartTarget } from './mobile-controls.mjs';
const { swordStrikeShape, WEAPONS: SHARED_WEAPONS } = await import(import.meta.url.startsWith('file:') ? '../src/economy.mjs' : '/shared/economy.mjs');
const { predictHeldMelee, enableHeldMelee } = await import(import.meta.url.startsWith('file:') ? '../src/movement.mjs' : '/shared/movement.mjs');
const { sameSurface, trace } = await import(import.meta.url.startsWith('file:') ? '../src/space.mjs' : '/shared/space.mjs');
const SLOT_KEY_CODES = { KeyQ: 'q', KeyE: 'e', Digit1: '1', Digit2: '2', Digit3: '3', Digit4: '4' };

/** 用挥剑形状和同层视线预测本地近战命中。 */
export function predictMeleeHits(snapshot, { x, y, z, angle, radius, arc, impactX, impactY, impactRadius, length, halfWidth }) {
  const enemies = snapshot?.combat?.enemies ?? [];
  const props = snapshot?.combat?.props ?? snapshot?.entities ?? [];
  const dirX = Math.cos(angle), dirY = Math.sin(angle);
  const space = snapshot?.space;
  const origin = { x, y, z: (z ?? 0) + 1 };
  return [...enemies, ...props.filter(e => e.kind === 'crate')].filter(e => {
    if (!(e.hp > 0) || e.kind === 'decoy') return false;
    const dx = e.x - x, dy = e.y - y, d = Math.hypot(dx, dy);
    const forward = dx * dirX + dy * dirY, lateral = dx * dirY - dy * dirX;
    const inStrike = impactRadius ? Math.hypot(e.x - impactX, e.y - impactY) <= impactRadius
      : halfWidth ? forward >= 0 && forward <= length && Math.abs(lateral) <= halfWidth
      : d <= radius && (d < 0.55 || forward >= d * Math.cos(arc * Math.PI / 360));
    if (!inStrike) return false;
    if (!space?.structures) return Math.abs((e.z ?? 0) - (z ?? 0)) <= 1.25;
    return sameSurface({ x, y, z }, e) && !trace(space, origin, { x: e.x, y: e.y, z: (e.z ?? 0) + 1 });
  });
}

// Older snapshots only carry the IDs. Keep the display data available offline.
const boonCatalog = new Map([
  ["boon-fire-core","余烬灼核","元素增伤","火系伤害提高 25%，法术范围扩大 8%。"],
  ["boon-wind-current","扶摇风脉","元素增伤","风系伤害提高 25%，移动速度提高 10%。"],
  ["boon-lightning-arc","雷枢过载","元素增伤","雷系伤害提高 25%，法术冷却缩短 8%。"],
  ["boon-ice-prism","极霜晶印","元素增伤","冰系伤害提高 25%，护盾上限增加 20 点。"],
  ["boon-plant-sprout","森罗缠枝","元素增伤","植物系伤害提高 25%，生命上限增加 25 点。"],
  ["boon-space-fold","星穹折镜","元素增伤","空间系伤害提高 25%，魔力上限增加 24 点。"],
  ["boon-shadow-edge","暗蚀幽锋","元素增伤","暗影伤害提高 25%，魔力回复速度提高 18%。"],
  ["boon-quick-chant","疾流导引","施法运转","法术冷却缩短 15%。"],
  ["boon-wide-domain","广域秘阵","施法运转","法术范围扩大 22%。"],
  ["boon-deep-well","灵泉蓄池","施法运转","魔力上限增加 40 点，魔力回复速度提高 20%。"],
  ["boon-surge-tide","汐涌回流","施法运转","魔力回复速度提高 40%。"],
  ["boon-prismatic-harmony","七曜调律","施法运转","七系伤害均提高 12%。"],
  ["boon-focus-surge","凝神破限","施法运转","魔力回复速度提高 10%。命中敌人时回复 3 点魔力，每 0.6 秒至多触发一次。"],
  ["boon-blade-whet","寒锋淬炼","剑技协同","剑击追加 5 点真实伤害，每 0.1 秒至多触发一次。"],
  ["boon-ember-hilt","炽柄余焰","剑技协同","剑击追加 4 点火系伤害，并使敌人燃烧 1.5 秒，每 0.1 秒至多触发一次。"],
  ["boon-parry-ward","剑壁护心","剑技协同","护盾上限增加 12 点。剑击命中时回复 6 点护盾，每 1.2 秒至多触发一次。"],
  ["boon-sword-echo","剑气蓄势","剑技协同","剑气提升一级，最高二级。"],
  ["boon-finisher-mastery","终结凌厉","剑技协同","习得剑技终结式，移动速度提高 6%。"],
  ["boon-iron-vitality","磐石体魄","生存续航与协同","生命上限增加 45 点，获得时回复 30 点生命。"],
  ["boon-aegis-shell","星壁护甲","生存续航与协同","护盾上限增加 32 点，进入下一层时获得 24 点护盾。"],
  ["boon-windrunner","踏风疾步","生存续航与协同","移动速度提高 16%。"],
  ["boon-life-siphon","渊脉汲生","生存续航与协同","击倒敌人时回复 8 点生命与 6 点魔力。"],
  ["boon-cleanse-dew","净雾甘露","生存续航与协同","魔力回复速度提高 15%，蚀雾侵蚀每秒额外降低 12 点。"],
  ["boon-companion-empower","协同增幅","生存续航与协同","七系伤害均提高 10%，法术冷却缩短 6%。"],
  ["boon-longsword-cleave","长锋斩风","剑技协同","制式长剑冲刺斩与满月挥砍范围扩大 20%，疾风剑气伤害提高 35%。"],
  ["boon-longsword-pierce","贯虹剑脉","剑技协同","制式长剑剑气额外穿透 1 名目标并提速 25%，剑气命中回复 2 点魔力。"],
  ["boon-longsword-flow","流转回旋","剑技协同","制式长剑满月回旋斩命中敌军时，所有法术槽冷却额外缩短 0.5 秒。"],
  ["boon-greatsword-poise","铁岳霸骨","剑技协同","灰林重剑霸体减伤额外提高 18%，铁山冲撞伤害提高 28%。"],
  ["boon-greatsword-parry","镜盾反震","剑技协同","灰林重剑偏转弹道回复 8 点护盾，并使下次剑击伤害提高 25%，持续 5 秒。"],
  ["boon-greatsword-shatter","震地碎甲","剑技协同","灰林重剑对护甲伤害额外提高 35%，重击与裂地重砸延长失衡 0.35 秒。"],
  ["boon-rapier-crit","锐影穿心","剑技协同","流光细剑弱点暴击倍率再提高 25%，连刺距离延长 15%。"],
  ["boon-rapier-star","星芒连缀","剑技协同","流光细剑星爆半径扩大 25%、星爆伤害提高 35%。"],
  ["boon-rapier-focus","盈意循环","剑技协同","流光细剑满把控过载施法额外返还 15% 魔力，冲刺斩命中再回 3 点魔力。"],
  ["boon-abyss-overdrive","深渊炽潮","元素增伤","七系元素伤害提高 22%，且每累计 2 层深渊增幅使法术范围再扩大 3%。"],
  ["boon-abyss-bastion","千重壁垒","生存续航与协同","生命上限增加 80 点、护盾上限增加 45 点，进入下一层时额外获得 40 点护盾。"],
  ["boon-abyss-conduit","永动星核","施法运转","魔力上限增加 60 点、魔力回复速度提高 30%，法术冷却缩短 12%。"],
].map(([id, name, category, description]) => [id, { id, name, category, description }]));
const mutationCatalog = new Map([
  ["mut-volatile-foes","渊火沸血","敌方生命提高 18%，攻击间隔缩短 10%。"],
  ["mut-arcane-wards","虚空重甲","精锐和首领入场时获得 30 点护盾。"],
  ["mut-dense-mist","蚀骨紫瘴","战斗房的每一层都会出现蚀雾。"],
  ["mut-mana-surge","紊乱地脉","敌人攻击间隔缩短 15%，你的魔力回复速度提高 25%。"],
  ["mut-gale-currents","狂风逆流","你的移速提高 10%，敌人追得更快。"],
  ["mut-rich-spoils","深渊富脉","敌人伤害提高 15%，通层奖励增加 25%。"],
].map(([id, name, description]) => [id, { id, name, description }]));

const skyModes = { auto: '昼夜流转', dawn: '晨霭', day: '晴昼', dusk: '暮金', moon: '星蚀月夜' };
const wardHints = { overcharge: '过载或共鸣破甲', 'fall-or-resonance': '击落或共鸣破甲', magic: '法术命中即可破甲' };
const TIER_UPGRADE_GUIDES = {
  1: {
    title: '术式学徒',
    brief: '已掌握基础魔导回路，完整造法权限与首个常驻法术槽正式解锁。',
    unlocks: [
      '法术工坊完整开放：解锁「创造新魔法」与对已有魔法进行「修订迭代」（不再受限）',
      '常驻法术槽 [Q] 开放，可在工坊装配自创魔法或刻录前哨制式秘典（T1 雷法）',
      '解锁第二试炼层「沉降风井（T2）」与「前哨制式秘典」面板',
    ],
  },
  2: {
    title: '复合学者',
    brief: '高阶复合魔导回路解锁，法术重铸、双系融合与伙伴协防全面开启。',
    unlocks: [
      '法术工坊开放「修改旧魔法」与「双系融合」，支持多段联动、状态印记与复合原语',
      '常驻法术槽 [E] 开放，可在整备室扩展共鸣数字法术槽位（[1]~[4]）',
      '随行伙伴共鸣芯片槽开放（适配巡修员 / 铁卫魔像 / 星盘鸦），解锁第三试炼层（T3）',
    ],
  },
  3: {
    title: '地区守护者',
    brief: '前哨最高区域防线权限开放，高难试炼、深渊与新世界探索开启。',
    unlocks: [
      '法术工坊开放「哨戒锚点芯片槽」，可将魔法灌注给地图维护站协同防卫',
      '第四试炼层（T4）与第五试炼层（T5）正式开放',
      '通关 T5 后将开放「区域行动（七房连战）」、「深渊螺旋」与「持久大世界」；首通区域行动或击败深渊第 5 层首领可晋升 Tier 4',
    ],
  },
  4: {
    title: '世界共创者',
    brief: '已突破灰林极限权限，研究与资源循环全面跃迁至终局形态。',
    unlocks: [
      '法术创造、修订、重铸与融法研究点消耗永久降为 0',
      '所有研究点奖励自动按 1:2 折算为「残骸材料」，助力高阶强化与重随',
      '整备室「前哨超限精炼」全项强化正式开放',
    ],
  },
  T5: {
    kicker: '// 试炼终章 · 权限拓展',
    heading: '五阶教学试炼全通关 · 终局入口已开放',
    title: '五阶试炼全通',
    brief: '已通过全部五阶试炼，前哨全部高级挑战与持久世界探索权现已解锁。',
    unlocks: [
      '已开放「随机区域行动（七房连战）」、「无尽试炼·深渊螺旋」与「创建新的持久扩展大世界（A/B/C 等）」',
      '权限等级仍为 Tier 3（地区守护者）：首通一次区域行动（7/7 房）或击败深渊螺旋第 5 层首领即可晋升 Tier 4（世界共创者）',
      '晋升 Tier 4 后造法永久 0 消耗，研究点按 1:2 折算为残骸材料，并开放前哨超限精炼',
    ],
  },
};
const put = (node, value) => { if (node.textContent !== value) node.textContent = value; };
const elementLabels = { fire: '炽焰', wind: '狂岚', lightning: '狂雷', ice: '玄冰', plant: '植物', space: '空间', shadow: '暗影' };
const bonusLabels = {
  maxHpBonus: '生命上限', maxManaBonus: '魔力上限', shieldCapBonus: '护盾上限',
  moveSpeedScale: '移动速度', cooldownScale: '法术冷却', areaScale: '法术范围', manaRegenScale: '魔力回复速度',
  swordWaveLevel: '剑气', swordFinisherLevel: '终结式',
};
const evolutionLabels = {
  adaptiveResistance: '适应抗性', adaptiveResistances: '适应抗性', resistances: '适应抗性', adaptations: '适应抗性',
  dominantElement: '主导源系', dominantSource: '主导源系',
  counterElement: '相克源系', counterTactic: '战术反制', counterTactics: '战术反制', tactics: '战术反制',
  breakHint: '相克破防', counterHint: '相克破防', weakness: '相克破防',
};
const ignoredEvolutionKeys = new Set(['enabled', 'floor', 'tier', 'ring', 'stats', 'floorStartStats', 'floorHistory', 'organs', 'briefing', 'mimickedSpell']);

/** 将不同版本的敌方进化简报转换为可读文案。 */
function describeEvolution(value) {
  if (typeof value === 'string') return elementLabels[value] ?? value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (Array.isArray(value)) return value.map(describeEvolution).filter(Boolean).join(' · ');
  if (!value || typeof value !== 'object') return '';
  if (value.profile && typeof value.profile === 'object') {
    const { briefing, counterHint } = value.profile;
    if (typeof briefing === 'string' && briefing) {
      return [briefing, typeof counterHint === 'string' ? counterHint : ''].filter(Boolean).join(' ');
    }
    if (value.enabled !== undefined && !value.tier) return '';
    return describeEvolution(value.profile);
  }
  if (typeof value.briefing === 'string' && value.briefing) {
    return [value.briefing, typeof value.counterHint === 'string' ? value.counterHint : ''].filter(Boolean).join(' ');
  }
  return Object.entries(value).map(([key, detail]) => {
    if (ignoredEvolutionKeys.has(key)) return '';
    const text = describeEvolution(detail);
    return text ? `${evolutionLabels[key] ?? elementLabels[key] ?? key} ${text}` : '';
  }).filter(Boolean).join(' · ');
}

function mountModelControls({ modelStats, modelRoute, make, fetchImpl, showEvent, audio }) {
  const controls = make('div');
  controls.id = 'v4ModelControls';
  const model = make('select');
  model.id = 'v4ModelSelect';
  const effort = make('select');
  effort.id = 'v4EffortSelect';
  const effortLabels = { low: '低', medium: '中', high: '高' };
  const modelLabel = make('label', null, '默认模型');
  const effortLabel = make('label', null, '默认思考强度');
  modelLabel.append(model);
  effortLabel.append(effort);
  const hint = make('p', 'v4-model-note', '复杂融法、维护站演化、区域蓝图及第 6 轮起自动切换强模型高思考。');
  const status = make('p', 'v4-model-note');
  status.setAttribute('role', 'status');
  status.hidden = true;
  controls.append(modelLabel, effortLabel, hint, status);
  if (modelRoute?.parentElement === modelStats) modelRoute.after(controls);
  else modelStats.append(controls);

  let state, pending = false, disposed = false;
  function fill(select, values, selected, labels = {}) {
    select.replaceChildren(...values.map(value => {
      const option = make('option', null, labels[value] ?? value);
      option.value = value;
      return option;
    }));
    select.value = selected;
  }
  function setDisabled() {
    model.disabled = effort.disabled = pending || !state || state.canConfigureModel === false;
  }
  function render() {
    fill(model, state.allowedModels, state.model);
    fill(effort, state.allowedReasoningEfforts.filter(value => Object.hasOwn(effortLabels, value)), state.reasoningEffort, effortLabels);
    status.hidden = state.canConfigureModel !== false;
    status.textContent = status.hidden ? '' : '多人网页模式下不支持修改全局默认模型';
  }
  fill(effort, Object.keys(effortLabels), 'medium', effortLabels);
  setDisabled();

  async function load() {
    if (!fetchImpl || disposed || pending || state) return;
    pending = true;
    try {
      const response = await fetchImpl('/api/model-stats');
      if (!response.ok) return;
      const stats = await response.json();
      if (disposed) return;
      state = stats;
      render();
    } catch {
      state = undefined;
    } finally {
      pending = false;
      if (!disposed) setDisabled();
    }
  }
  async function save() {
    if (disposed || model.disabled) return;
    pending = true;
    setDisabled();
    try {
      const response = await fetchImpl('/api/model-settings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: model.value, reasoningEffort: effort.value }),
      });
      const saved = await response.json();
      if (disposed) return;
      if (!response.ok) throw new Error(saved.error || '模型设置保存失败');
      state = { ...state, ...saved };
      if (modelRoute) {
        const chain = [], visited = new Set();
        let provider = state.providers.find(item => item.id === state.provider);
        while (provider && !visited.has(provider.id)) {
          visited.add(provider.id);
          chain.push(chain.length ? provider.name : `${provider.name} · ${state.model}`);
          provider = state.providers.find(item => item.id === provider.fallbackProvider);
        }
        put(modelRoute, chain.join(' → ') || state.model);
      }
      showEvent?.('模型设置已保存');
      audio.playUiTone('tab');
    } catch (error) {
      if (!disposed) showEvent?.(error.message);
    } finally {
      pending = false;
      if (!disposed) {
        render();
        setDisabled();
      }
    }
  }
  const onToggle = () => { if (modelStats.open) void load(); };
  model.onchange = effort.onchange = save;
  modelStats.addEventListener?.('toggle', onToggle);
  void load();
  return () => {
    disposed = true;
    model.onchange = effort.onchange = null;
    modelStats.removeEventListener?.('toggle', onToggle);
    controls.remove();
  };
}

/** 将连接模式与存盘告警挂到当前可见的营地或战斗界面。 */
function mountSimulationStatus(doc, win, scene) {
  const modeStatus = doc.createElement('span');
  modeStatus.id = 'simModeStatus';
  modeStatus.setAttribute('role', 'status');
  modeStatus.hidden = true;
  const campStatusHost = doc.getElementById('saveStatus')?.parentElement;
  const worldStatusHost = doc.querySelector('.location-panel') ?? doc.getElementById('worldHud');
  const compactStatus = win?.matchMedia?.('(max-width: 760px)');
  const sidebar = doc.querySelector('.camp-sidebar');
  function placeStatus(inWorld) {
    const host = inWorld ? worldStatusHost : (compactStatus?.matches ? sidebar : campStatusHost ?? sidebar);
    if (host && modeStatus.parentElement !== host) host.append(modeStatus);
  }
  const archiveMessages = {
    'ashwood:persistence-warning': '本地保存失败，进度仅存于内存。请保持页面打开并导出备份。',
    'ashwood:archive-conflict': '其他窗口已更新存档，请刷新后继续。',
    'ashwood:archive-open': '另一个窗口已打开此存档。',
  };
  let modeLabel = '', archiveLabel = '';
  const updateModeLabel = () => {
    const label = [modeLabel, archiveLabel].filter(Boolean).join(' · ');
    if (modeStatus.textContent !== label) modeStatus.textContent = label;
    modeStatus.hidden = !modeStatus.textContent;
  };
  function onSimMode({ detail }) {
    if (detail?.mode === 'local') modeLabel = '已切为本地模式';
    else if (detail?.mode === 'server') {
      const reason = { 'worker-init': '本地模拟启动失败', 'worker-runtime': '本地模拟中断' }[detail.reason];
      modeLabel = '已切为服务器模式' + (detail.reason ? '（' + (reason ?? detail.reason) + '）' : '');
    } else return;
    archiveLabel = '';
    updateModeLabel();
  }
  function onArchiveNotice(event) {
    if (event.type === 'ashwood:archive-open' && archiveLabel) return;
    archiveLabel = event.type === 'ashwood:persistence-warning' && event.detail?.degradedReason === 'QuotaExceededError'
      ? '本地空间不足，进度仅存于内存。请保持页面打开并导出备份。' : archiveMessages[event.type];
    updateModeLabel();
  }
  win?.addEventListener?.('ashwood:sim-mode', onSimMode);
  for (const type of Object.keys(archiveMessages)) win?.addEventListener?.(type, onArchiveNotice);
  for (const event of scene.takeStartupNotices?.() ?? []) {
    if (event.type === 'ashwood:sim-mode') onSimMode(event);
    else onArchiveNotice(event);
  }
  return {
    sync(snapshot) {
      if (!snapshot) return;
      if (!modeLabel) {
        if (Array.isArray(snapshot.blueprintReceipts) || (win?.Worker && resolveSimMode() === 'local')) {
          modeLabel = '已切为本地模式';
        } else if (win?.location) {
          modeLabel = resolveSimMode() === 'local' ? '已切为服务器模式（浏览器不支持本地模拟）' : '服务器模式';
        }
        updateModeLabel();
      }
      placeStatus(snapshot.location === 'world');
    },
    dispose() {
      win?.removeEventListener?.('ashwood:sim-mode', onSimMode);
      for (const type of Object.keys(archiveMessages)) win?.removeEventListener?.(type, onArchiveNotice);
      modeStatus.remove();
    },
  };
}

export function mountV4Client({
  doc = globalThis.document, scene, getState, post, run, poll, clearInput, showEvent,
  isWorkshopVisible, isModalOpen, terrainAtFn, seedNumberFn, weapons, audio: suppliedAudio,
  fetchImpl = typeof globalThis.fetch === 'function' ? globalThis.fetch.bind(globalThis) : undefined,
} = {}) {
  if (!doc || !scene) return;
  const get = id => doc.getElementById(id);
  if (get('v4EnvBar')) return;
  const dialogCollection = typeof doc.getElementsByTagName === 'function' ? doc.getElementsByTagName('dialog') : null;
  /** 用实时 dialog 集合 O(dialog数) 检查模态打开状态，避免战斗帧全树 querySelector('dialog[open]')。 */
  function hasOpenDialog() {
    if (dialogCollection) {
      for (let i = 0; i < dialogCollection.length; i += 1) {
        if (dialogCollection[i]?.open) return true;
      }
      return false;
    }
    return Boolean(doc.querySelector?.('dialog[open]'));
  }
  const make = (tag, className, text) => {
    const node = doc.createElement(tag);
    if (className) node.className = className;
    if (text) node.textContent = text;
    return node;
  };
  const button = (label, click) => {
    const node = make('button', null, label);
    node.type = 'button';
    node.onclick = click;
    return node;
  };
  const panel = (id, parent, className = '') => {
    const node = make('section', `v4-panel ${className}`);
    node.id = id;
    parent?.append(node);
    return node;
  };

  const audio = suppliedAudio ?? createAudioSystem({ terrainAtFn, seedNumberFn, doc });
  const win = doc?.defaultView ?? globalThis.window ?? null;
  const toyMode = win?.__ASHWOOD_TOY_MODE__ === true || doc?.documentElement?.dataset?.toyMode === '1';
  const staticPagesMode = win?.__ASHWOOD_STATIC_PAGES__ === true || doc?.documentElement?.dataset?.staticPages === '1';
  const modelStats = get('modelStats');
  const disposeModelControls = !toyMode && !staticPagesMode && modelStats ? mountModelControls({
    modelStats, modelRoute: get('modelRoute'), make, fetchImpl, showEvent, audio,
  }) : undefined;
  const minimap = createMinimapOverlay({ doc, terrainAtFn, seedNumberFn });
  async function perform(action, data) {
    let succeeded = false;
    const send = async () => {
      const result = await post(action, data);
      succeeded = action !== 'trial-range' || result?.ok === true;
    };
    try {
      if (run) await run(send);
      else {
        await send();
        await poll?.();
      }
    } catch (error) {
      showEvent?.(error.message);
    }
    return succeeded;
  }

  let disposed = false;
  let currentSnapshot = getState?.();
  let inputScope = combatScope(currentSnapshot);
  let pointerPos = null, vHold = null;
  const unlockAudio = () => audio.unlock?.();
  const previousShieldBreak = scene.onShieldBreak;
  scene.onShieldBreak = () => audio.playShieldBreakSfx?.();
  const simulationStatus = mountSimulationStatus(doc, win, scene);
  const weaponCatalog = weapons || SHARED_WEAPONS;
  const slotKeyStarts = new Map();
  const buttonChargeStarts = new Map();
  const lastLocalCastBySlot = new Map();
  let meleePointerId;
  let meleeHold = false, meleeDashPaused = false, meleeDashUntilMs = 0;
  let mobileTargetResolver = null;
  let meleeNextReadyAt = 0, meleeLastTriggeredMs = -Infinity, meleeComboStep = 0, meleeComboUntilMs = 0;
  let meleeRafId = 0, handledFirstSlashAnim = null;
  let lastLocalHitMs = -Infinity, lastLocalDashMs = -Infinity, lastLocalInteractMs = -Infinity;
  let lastPredictedDashUntil;
  let endgameHud = null;
  const isEventModalOpen = () => Boolean(endgameHud?.isEventOpen?.());

  const isChoiceModalOpen = () => !overlay.hidden || !tierUpgradeOverlay.hidden;
  const blocksCombat = () => isEventModalOpen() || isChoiceModalOpen() || isModalOpen?.();

  function meleeCooldownMs(snap) {
    const p = snap?.combat?.player;
    const weapon = p?.weapon || snap?.world?.weapon || 'balanced';
    const cfg = weaponCatalog?.[weapon] || weaponCatalog?.balanced || { cooldown: 0.32 };
    const corr = p?.mistCorrosion ?? snap?.world?.mistCorrosion ?? 0;
    const corrScale = corr >= 70 ? 1.35 : corr >= 30 ? 1.2 : 1;
    return cfg.cooldown * corrScale * 1000;
  }

  function resolveWorldAimTarget(snap, pick = scene.ground) {
    let target = pointerPos ? pick?.call(scene, pointerPos.x, pointerPos.y) : null;
    if (!target) {
      const rect = get('worldCanvas')?.getBoundingClientRect?.();
      if (rect && rect.width > 0) target = pick?.call(scene, rect.left + rect.width / 2, rect.top + rect.height / 2);
    }
    if (!target && snap?.world) {
      target = {
        x: snap.world.x + (snap.world.aimX ?? 1) * 4,
        y: snap.world.y + (snap.world.aimY ?? 0) * 4,
        z: snap.world.z ?? 0,
        surfaceId: snap.world.surfaceId,
      };
    }
    return target;
  }

  function triggerLocalMeleeHits(snap, spec) {
    if (!spec) return;
    const hits = predictMeleeHits(snap, spec);
    const enchant = snap?.combat?.player?.enchant?.element;
    const dirX = Math.cos(spec.angle), dirY = Math.sin(spec.angle);
    let allArmored = true;
    for (const e of hits) {
      const armored = Boolean(e.ward && !enchant);
      allArmored &&= armored;
      scene.triggerLocalHit?.({ targetId: e.id, x: e.x, y: e.y, z: e.z ?? 0, element: enchant || 'neutral',
        crit: Boolean(spec.dashStrike || spec.combo === 3), armored, dirX, dirY });
    }
    const now = performance.now();
    if (hits.length && now - lastLocalHitMs >= 30) {
      lastLocalHitMs = now;
      audio.playLocalHit?.(allArmored);
    }
  }

  function tryPredictLocalDash(snap) {
    const w = snap?.world;
    if (snap?.location !== 'world' || !w || w.paused || w.tacticalPaused || blocksCombat() || snap.combat?.defeated || w.fall || w.lift) return;
    const now = performance.now(), time = snap.time ?? 0;
    // 原输入监听先推进移动预测，此时最后一段冲刺可能已扣完充能。
    const dashJustBumped = Number.isFinite(w.dashUntil) && w.dashUntil !== lastPredictedDashUntil && w.dashUntil > time + 0.04;
    const canStartHere = (w.dashCharges ?? 2) > 0 && time >= (w.dashUntil || 0) - 0.04 && now - lastLocalDashMs >= 120;
    if (!dashJustBumped && !canStartHere) return;
    lastPredictedDashUntil = w.dashUntil;
    lastLocalDashMs = now;
    const axes = worldCanvas?.readMovementAxes?.();
    let dx = axes?.x ?? 0, dy = axes?.y ?? 0;
    if (!Math.hypot(dx, dy)) {
      const target = resolveWorldAimTarget(snap);
      dx = target ? target.x - w.x : 0;
      dy = target ? target.y - w.y : 0;
      if (!Math.hypot(dx, dy)) { dx = w.aimX ?? 1; dy = w.aimY ?? 0; }
    }
    const length = Math.hypot(dx, dy) || 1;
    scene.triggerLocalDash?.({ x: w.x, y: w.y, z: w.z ?? 0, dx: dx / length, dy: dy / length });
    audio.playLocalDash?.();
  }

  function tryPredictLocalInteract(snap) {
    const w = snap?.world;
    if (snap?.location !== 'world' || !w || w.paused || w.tacticalPaused || blocksCombat() || snap.combat?.defeated) return;
    const now = performance.now();
    if (now - lastLocalInteractMs < 180) return;
    const nearby = snap.nearby;
    const props = snap.combat?.props ?? snap.entities ?? [];
    const candidates = [...props, ...(snap.combat?.enemies?.filter(e => e.poiKind) ?? [])];
    let target = nearby?.id != null ? candidates.find(e => e.id === nearby.id) : null;
    if (!target && Number.isFinite(nearby?.x) && Number.isFinite(nearby?.y)) target = nearby;
    if (!target) {
      let nearest = 2.4;
      for (const e of candidates) {
        const interactive = e.poiKind || e.active === false || e.kind === 'beacon' || e.kind === 'trial-stele'
          || e.manualOpen || e.descentLanding || e.portal || e.raidSpring || e.raidAnvil || e.raidWager || e.raidCore;
        if (!interactive || e.active || e.claimed || e.defeated || e.hp <= 0 || e.chestState === 'claimed') continue;
        const distance = Math.hypot(e.x - w.x, e.y - w.y, (e.z ?? 0) - (w.z ?? 0));
        if (distance < nearest) { target = e; nearest = distance; }
      }
    }
    if (!target && !nearby) return;
    lastLocalInteractMs = now;
    const kind = target?.kind || nearby?.kind;
    scene.triggerLocalInteract?.({ x: target?.x ?? w.x, y: target?.y ?? w.y, z: (target ?? w).z ?? 0,
      kind, element: kind === 'trial-stele' ? 'space' : 'glimmer' });
    audio.playLocalInteract?.(kind);
  }

  const lastManaDenyBySlot = new Map();
  function tryPredictLocalCast(slot, overcharged = false) {
    const snap = currentSnapshot ?? getState?.();
    if (!snap || snap.location !== 'world' || !snap.world || snap.world.paused || snap.world.tacticalPaused || blocksCombat() || snap.combat?.defeated) return;
    const p = snap.combat?.player, time = snap.time ?? 0;
    const skill = slot === 'borrowed'
      ? (p?.borrowed?.skill && (p.borrowed.until == null || p.borrowed.until > time) ? p.borrowed.skill : null)
      : snap.combat?.skills?.find(s => s.slot === slot);
    if (!skill) return;
    const cdKey = slot === 'borrowed' ? 'borrowed:' + skill.id : slot;
    const readyAt = snap.world.cooldowns?.[cdKey] ?? p?.cooldowns?.[cdKey] ?? (slot === 'borrowed' ? 0 : p?.cooldowns?.[slot]) ?? 0;
    if (readyAt > time) return;
    const now = performance.now();
    const mana = snap.world.mana ?? p?.mana ?? 0;
    if (mana < (skill.manaCost ?? 0)) {
      if (now - (lastManaDenyBySlot.get(slot) ?? -Infinity) >= 240) {
        lastManaDenyBySlot.set(slot, now);
        if (slot === 'borrowed') guide?.triggerManaDeny?.();
        else hudLayout?.triggerManaDeny?.(slot);
        audio.playUiTone?.('manaDeny');
      }
      return;
    }
    if (now - (lastLocalCastBySlot.get(slot) ?? -Infinity) < 250) return;
    lastLocalCastBySlot.set(slot, now);
    const element = skill.element || 'fire';
    const focused = (p?.focusUntil ?? 0) > time && (p?.focusStacks ?? 0) >= 3;
    const isOvercharged = Boolean(overcharged || focused);
    scene.triggerLocalCast?.({ x: snap.world.x, y: snap.world.y, z: snap.world.z ?? 0, element, overcharged: isOvercharged, radius: 1 });
    audio.playLocalCast?.(element, isOvercharged);
  }

  function stepPredictedHoldAttack() {
    if (!meleeHold) return;
    const snap = currentSnapshot ?? getState?.();
    if (!snap || snap.location !== 'world' || !snap.world || snap.world.paused || snap.world.tacticalPaused || blocksCombat() || snap.combat?.defeated) return;
    const now = performance.now(), w = snap.world, p = snap.combat?.player, time = snap.time ?? 0;
    if (meleeDashPaused) {
      if (now < meleeDashUntilMs && (w.dashUntil ?? 0) > time) return;
      meleeDashPaused = false;
    }
    if (now < meleeNextReadyAt) return;
    const afterDash = (w.dashStrikeUntil ?? 0) > 0 && w.dashStrikeUntil >= time;
    const srvCd = w.cooldowns?.melee ?? p?.cooldowns?.melee ?? 0;
    if (!afterDash && now - meleeLastTriggeredMs > 900 && srvCd > time + 0.04) return;
    const target = mobileTargetResolver ? mobileTargetResolver() : resolveWorldAimTarget(snap, scene.meleeAim);
    if (!target) return;
    const weapon = p?.weapon || w.weapon || 'balanced';
    const cfg = weaponCatalog?.[weapon] || weaponCatalog?.balanced || { arcDeg: 105, range: 2.75, cooldown: 0.32 };
    const dx = target.x - w.x, dy = target.y - w.y;
    const angle = dx || dy ? Math.atan2(dy, dx) : Math.atan2(p?.aimY ?? w.aimY ?? 0, p?.aimX ?? w.aimX ?? 1);
    const forwardHold = ((w.dashX || 0) * Math.cos(angle) + (w.dashY || 0) * Math.sin(angle)) >= 0.2;
    const dashStrike = Boolean(afterDash && forwardHold);
    const prevCombo = now <= meleeComboUntilMs ? meleeComboStep : (p?.comboUntil > time ? (p.comboStep || 0) : 0);
    const combo = dashStrike && weapon === 'balanced' ? 2 : (prevCombo % 3) + 1;
    const finisher = !dashStrike && combo === 3 && (p?.upgrades?.swordFinisher ?? p?.bonuses?.swordFinisherLevel ?? 0) > 0;
    const shape = swordStrikeShape({ ...w, weapon, comboStep: combo }, cfg, { x: Math.cos(angle), y: Math.sin(angle) }, dashStrike, finisher);
    const spec = { ...shape, x: w.x, y: w.y, z: w.z, angle, weapon, combo, element: p?.enchant?.element ?? null, dashStrike };
    scene.triggerLocalSlash?.(spec);
    if (scene.heroSlashAnim) handledFirstSlashAnim = scene.heroSlashAnim;
    audio.playLocalSlash?.(combo);
    triggerLocalMeleeHits(snap, spec);
    meleeLastTriggeredMs = now;
    meleeComboStep = combo;
    meleeComboUntilMs = now + 1250;
    meleeNextReadyAt = now + meleeCooldownMs(snap);
    predictHeldMelee(w,target);
    if (mobileTargetResolver) {
      try { doc?.dispatchEvent?.(new Event('ashwood:mobile-strike-pulse')); } catch {}
    }
  }

  function scheduleMeleeHoldTick() {
    if (meleeRafId || !meleeHold || typeof globalThis.requestAnimationFrame !== 'function') return;
    const loop = () => {
      meleeRafId = 0;
      if (!meleeHold) return;
      stepPredictedHoldAttack();
      if (meleeHold) meleeRafId = globalThis.requestAnimationFrame(loop);
    };
    meleeRafId = globalThis.requestAnimationFrame(loop);
  }

  function stopMeleeHold() {
    meleePointerId = undefined;
    meleeHold = false;
    meleeDashPaused = false;
    mobileTargetResolver = null;
    if (meleeRafId && typeof globalThis.cancelAnimationFrame === 'function') {
      globalThis.cancelAnimationFrame(meleeRafId);
      meleeRafId = 0;
    }
  }

  function castBorrowed(overcharged = false, { fromButton = false } = {}) {
    const snap = currentSnapshot ?? getState?.();
    if (!snap || snap.location !== 'world' || !snap.world || snap.world.paused || snap.world.tacticalPaused || blocksCombat() || snap.combat?.defeated) return;
    const borrowed = snap.combat?.player?.borrowed;
    if (!borrowed?.skill || !(borrowed.until == null || borrowed.until > (snap.time ?? 0))) {
      showEvent?.(doc?.documentElement?.dataset?.touchMode === '1'
        ? '尚未借用制式秘典，请先靠近试炼石碑点击「交互」借用。'
        : '尚未借用制式秘典，请先靠近试炼石碑按 F 借用。');
      return;
    }
    const overHud = pointerPos && doc?.elementFromPoint?.(pointerPos.x, pointerPos.y)
      ?.closest?.('#borrowedSkillButton, #magicBar, #steleBorrowBanner, #trialGuideBar');
    const target = fromButton || overHud
      ? findSmartTarget(snap, snap.world, { maxRange: 15, includeMechanisms: true })
      : resolveWorldAimTarget(snap);
    tryPredictLocalCast('borrowed', overcharged);
    void perform('cast', { slot: 'borrowed', target, overcharged });
  }

  const guide = createTrialGuide({
    doc, onAdoptManual: id => perform('adopt-manual', { manualId: id }),
    onTone: kind => audio.playUiTone(kind),
    onCastBorrowed: overcharged => castBorrowed(overcharged, { fromButton: true }),
    onReturnHub: () => { clearInput?.(); void perform('camp'); },
    onTrialCleared: msg => showEvent?.(msg),
  });
  const diorama = createHubDiorama({ scene, doc });
  const workshop = createWorkshopPreview({ scene, doc });
  audio.init();

  const worldHud = get('worldHud');
  const top = make('div', 'v4-world-top');
  worldHud?.append(top);
  const clearBannerNode = get('trialClearBanner');
  if (clearBannerNode) top.append(clearBannerNode);
  const bossBar = panel('bossBarHud', top);
  bossBar.hidden = true;
  const bossHeading = make('div', 'v4-boss-heading');
  const bossName = make('strong'), bossPhase = make('span', 'v4-signal'), bossHp = make('span', 'v4-number');
  bossHeading.append(bossName, bossPhase, bossHp);
  const meter = make('div', 'v4-boss-meter'), meterFill = make('i');
  meter.setAttribute('role', 'progressbar');
  meter.append(meterFill);
  const ward = make('span', 'v4-ward'), stagger = make('strong', 'v4-stagger');
  bossBar.append(bossHeading, meter, ward, stagger);
  const rangeBanner = panel('v45RangeBanner', top);
  rangeBanner.hidden = true;
  const rangeHead = make('div', 'v4-range-head');
  const rangeBannerText = make('span', 'v4-range-banner-text');
  const rangeDps = make('span', 'v4-range-dps', '单次 0 · 总计 0 · 0/秒');
  rangeDps.id = 'v45RangeDps';
  rangeDps.setAttribute('aria-live', 'polite');
  const rangeResetBtn = button('清零', () => {
    void perform('range-options', { resetStats: true });
  });
  rangeResetBtn.id = 'v45RangeResetBtn';
  rangeResetBtn.className = 'v4-range-pill';
  const rangeExitBtn = button('退出靶场返回据点 [M]', () => {
    clearInput?.();
    void perform('trial-range', { action: 'exit' });
  });
  rangeExitBtn.id = 'v45RangeExitBtn';
  rangeExitBtn.className = 'v4-primary';
  rangeHead.append(rangeBannerText, rangeDps, rangeResetBtn, rangeExitBtn);

  const rangeControls = make('div', 'v4-range-controls');
  const rangeManaBtn = button('无限魔力·0.5s', () => {
    const cur = currentSnapshot?.mission?.rangeOptions?.manaMode === 'real' ? 'real' : 'infinite';
    void perform('range-options', { manaMode: cur === 'infinite' ? 'real' : 'infinite' });
  });
  rangeManaBtn.id = 'v45RangeManaBtn';
  rangeManaBtn.className = 'v4-range-pill is-mana';
  const rangeImmortalBtn = button('锁血不死', () => {
    const cur = currentSnapshot?.mission?.rangeOptions?.immortal !== false;
    void perform('range-options', { immortal: !cur });
  });
  rangeImmortalBtn.id = 'v45RangeImmortalBtn';
  rangeImmortalBtn.className = 'v4-range-pill';
  rangeImmortalBtn.setAttribute('aria-pressed', 'true');
  const RANGE_PRESET_ITEMS = [
    ['static', '标准桩', '标准'],
    ['caster', '弹幕施法桩', '弹幕'],
    ['shield', '塔盾折光桩', '塔盾'],
    ['blink', '闪现风筝桩', '闪现'],
  ];
  const rangePresetBtns = RANGE_PRESET_ITEMS.map(([preset, fullLabel, shortLabel]) => {
    const btn = button(fullLabel, () => {
      void perform('range-options', { dummyPreset: preset });
    });
    btn.className = 'v4-range-pill';
    btn.dataset.rangePreset = preset;
    btn.dataset.fullLabel = fullLabel;
    btn.dataset.shortLabel = shortLabel;
    return btn;
  });
  const rangeResetDummiesBtn = button('复位', () => {
    void perform('range-options', { resetDummies: true });
  });
  rangeResetDummiesBtn.id = 'v45RangeResetDummiesBtn';
  rangeResetDummiesBtn.className = 'v4-range-pill';
  rangeControls.append(rangeManaBtn, rangeImmortalBtn, ...rangePresetBtns, rangeResetDummiesBtn);
  rangeBanner.append(rangeHead, rangeControls);

  const ambushBanner = panel('v45AmbushBanner', top, 'v4-ambush-banner');
  ambushBanner.hidden = true;
  ambushBanner.setAttribute('role', 'alert');
  const ambushBody = make('div', 'v4-notice-body');
  const ambushTitle = make('strong', 'v4-ambush-title');
  const ambushSubtitle = make('span', 'v4-ambush-sub');
  ambushBody.append(ambushTitle, ambushSubtitle);
  let dismissedAmbushId = null;
  const ambushCloseBtn = button('×', () => {
    dismissedAmbushId = currentSnapshot?.combat?.ambushBanner?.id ?? '__closed__';
    encounterNoticeKey = '';
    if (currentSnapshot) syncEncounterNotices(currentSnapshot);
    else ambushBanner.hidden = true;
  });
  ambushCloseBtn.className = 'v4-notice-close';
  ambushCloseBtn.setAttribute('aria-label', '关闭奇袭提示');
  ambushBanner.append(ambushBody, ambushCloseBtn);

  const heavyHitTip = panel('v45HeavyHitTip', top, 'v4-heavy-tip');
  heavyHitTip.hidden = true;
  const heavyTipBody = make('div', 'v4-notice-body');
  const heavyTipHead = make('strong', 'v4-heavy-title');
  const heavyTipText = make('span', 'v4-heavy-sub');
  heavyTipBody.append(heavyTipHead, heavyTipText);
  let dismissedHeavyTipKey = '';
  const heavyTipCloseBtn = button('×', () => {
    const tip = currentSnapshot?.combat?.heavyHitTip;
    dismissedHeavyTipKey = tip ? `${tip.at ?? ''}:${tip.attackerName ?? ''}:${tip.spellName ?? ''}` : '__closed__';
    encounterNoticeKey = '';
    if (currentSnapshot) syncEncounterNotices(currentSnapshot);
    else heavyHitTip.hidden = true;
  });
  heavyTipCloseBtn.className = 'v4-notice-close';
  heavyTipCloseBtn.setAttribute('aria-label', '关闭反制提示');
  heavyHitTip.append(heavyTipBody, heavyTipCloseBtn);

  const capturedOfferBar = panel('v45CapturedSpellOffer', top, 'v4-captured-offer');
  capturedOfferBar.hidden = true;
  const capturedBody = make('div', 'v4-notice-body');
  const capturedTitle = make('strong', 'v4-captured-title');
  const capturedSub = make('span', 'v4-captured-sub');
  capturedBody.append(capturedTitle, capturedSub);
  let dismissedOfferId = null;
  let claimingOfferId = null;
  const capturedClaimBtn = button('一键收录', () => {
    const offer = currentSnapshot?.combat?.capturedSpellOffer;
    if (!offer || offer.claimable === false || claimingOfferId === offer.id) return;
    claimingOfferId = offer.id;
    capturedClaimBtn.disabled = true;
    void perform('claim-captured-spell', { id: offer.id }).then(ok => {
      if (ok) {
        dismissedOfferId = offer.id;
        encounterNoticeKey = '';
        if (currentSnapshot) syncEncounterNotices(currentSnapshot);
        else capturedOfferBar.hidden = true;
        showWorkshopToast?.(`已收录缴获法术「${offer.name}」，可前往工坊重构或装配`, 'ok');
      }
    }).finally(() => {
      claimingOfferId = null;
      capturedClaimBtn.disabled = false;
    });
  });
  capturedClaimBtn.id = 'v45ClaimCapturedBtn';
  capturedClaimBtn.className = 'v4-primary';
  const capturedCloseBtn = button('×', () => {
    dismissedOfferId = currentSnapshot?.combat?.capturedSpellOffer?.id ?? '__closed__';
    encounterNoticeKey = '';
    if (currentSnapshot) syncEncounterNotices(currentSnapshot);
    else capturedOfferBar.hidden = true;
  });
  capturedCloseBtn.className = 'v4-notice-close';
  capturedCloseBtn.setAttribute('aria-label', '忽略缴获法术');
  capturedOfferBar.append(capturedBody, capturedClaimBtn, capturedCloseBtn);

  for (const id of ['trialGuideBar', 'steleBorrowBanner']) {
    const node = get(id);
    if (node) top.append(node);
  }
  let rangeBannerKey = '';
  let encounterNoticeKey = '';
  let lastCapturedDodgePx = 0;
  function positionTouchCapturedOffer() {
    if (typeof capturedOfferBar.style?.setProperty !== 'function') return;
    const vw = win?.innerWidth ?? 0;
    const vh = win?.innerHeight ?? 0;
    const portraitTouch = doc?.documentElement?.dataset?.touchMode === '1' && vw > 0 && vw <= vh;
    if (capturedOfferBar.hidden || !portraitTouch) {
      if (lastCapturedDodgePx !== 0) {
        lastCapturedDodgePx = 0;
        capturedOfferBar.style.setProperty('--captured-offer-dodge', '0px');
      }
      return;
    }
    const rect = capturedOfferBar.getBoundingClientRect?.();
    if (!rect || !(rect.width > 1) || !(rect.height > 1)) return;
    const controlRects = collectVisibleControlRects(doc, { exclude: capturedOfferBar });
    const baseTop = Math.max(8, rect.top - lastCapturedDodgePx);
    const nextTop = computeAutoDodgeTop({
      top: baseTop,
      left: rect.left,
      width: rect.width,
      height: rect.height,
      controlRects,
      gap: 6,
      minTop: 8,
      maxTop: vh - 8,
    });
    const shift = Math.max(0, Math.round(nextTop - baseTop));
    if (shift !== lastCapturedDodgePx) {
      lastCapturedDodgePx = shift;
      capturedOfferBar.style.setProperty('--captured-offer-dodge', `${shift}px`);
    }
  }
  function syncRangeBanner(snapshot) {
    const active = snapshot.location === 'world' && snapshot.mission?.kind === 'range';
    const mode = snapshot.mission?.trialRangeMode || 'single';
    const spellName = String(snapshot.mission?.trialSpellName || '');
    const touchHint = doc?.documentElement?.dataset?.touchMode === '1';
    const manaMode = snapshot.mission?.rangeOptions?.manaMode === 'real' ? 'real' : 'infinite';
    const immortal = snapshot.mission?.rangeOptions?.immortal !== false;
    const dummyPreset = snapshot.mission?.rangeOptions?.dummyPreset || 'static';
    const rs = snapshot.mission?.rangeStats;
    const lastDmg = Math.round(Number(rs?.lastCastDmg) || 0);
    const totalDmg = Math.round(Number(rs?.totalDmg) || 0);
    const dps = Math.round(Number(rs?.dps) || 0);
    const key = active ? `${mode}:${spellName}:${touchHint ? 1 : 0}:${manaMode}:${immortal ? 1 : 0}:${dummyPreset}:${lastDmg}:${totalDmg}:${dps}` : '';
    if (key === rangeBannerKey && rangeBanner.hidden === !active) return;
    rangeBannerKey = key;
    rangeBanner.hidden = !active;
    if (active) {
      rangeExitBtn.textContent = touchHint ? '退出' : '退出靶场 [M]';
      const hintText = mode === 'equipped' && (snapshot.mission?.trialSpellCount || 0) > 1
        ? (touchHint ? `试法 · ${spellName || '配装'}` : `试法庭院 · ${spellName || '当前配装'}`)
        : (touchHint ? `试法「${spellName || '法术'}」` : `试法庭院 · [Q]「${spellName || '法术'}」`);
      put(rangeBannerText, hintText);
      put(rangeDps, touchHint ? `${lastDmg}/${totalDmg} · ${dps}/s` : `单次 ${lastDmg} · 总计 ${totalDmg} · ${dps}/秒`);
      put(rangeManaBtn, manaMode === 'infinite' ? (touchHint ? '无限·0.5s' : '无限魔力·0.5s') : '真实魔力');
      rangeManaBtn.setAttribute('aria-pressed', String(manaMode === 'infinite'));
      rangeManaBtn.classList?.toggle?.('is-active', manaMode === 'infinite');
      put(rangeImmortalBtn, immortal ? (touchHint ? '锁血' : '锁血不死') : (touchHint ? '可杀' : '可击杀'));
      rangeImmortalBtn.setAttribute('aria-pressed', String(immortal));
      rangeImmortalBtn.classList?.toggle?.('is-active', immortal);
      for (const btn of rangePresetBtns) {
        const isCurrent = btn.dataset.rangePreset === dummyPreset;
        put(btn, touchHint ? btn.dataset.shortLabel : btn.dataset.fullLabel);
        btn.setAttribute('aria-pressed', String(isCurrent));
        btn.classList?.toggle?.('is-active', isCurrent);
      }
    }
  }
  function isNoticeBlocked() {
    return isAnyModalVisible(doc, Boolean(
      isModalOpen?.() || hasOpenDialog() || isEventModalOpen()
      || !overlay.hidden || !tierUpgradeOverlay.hidden || !buffOverlay.hidden,
    ));
  }
  function syncEncounterNotices(snapshot) {
    if (!snapshot) return;
    const inWorld = snapshot.location === 'world';
    const now = Number.isFinite(snapshot.time) ? snapshot.time : 0;
    const banner = inWorld ? snapshot.combat?.ambushBanner : null;
    const tip = inWorld ? snapshot.combat?.heavyHitTip : null;
    const offer = inWorld ? snapshot.combat?.capturedSpellOffer : null;
    const decision = resolveTopNoticeSlot({
      inWorld,
      blocked: isNoticeBlocked(),
      now,
      ambushBanner: banner,
      dismissedAmbushId,
      heavyHitTip: tip,
      dismissedHeavyTipKey,
      capturedSpellOffer: offer,
      dismissedOfferId,
      defeated: Boolean(snapshot.combat?.defeated),
    });
    const { offerVisible: showOffer, ambushVisible: showAmbush, tipVisible: showTip, tipKey } = decision;
    const key = [
      decision.slot ?? '',
      showAmbush ? `${banner.id}:${banner.title}:${banner.subtitle}` : '',
      showTip ? `${tipKey}:${tip.element}:${tip.counterTip}` : '',
      showOffer ? `${offer.id}:${offer.name}:${offer.element}:${offer.sourceName}:${offer.claimable !== false ? 1 : 0}` : '',
    ].join('|');
    if (key === encounterNoticeKey) return;
    encounterNoticeKey = key;
    ambushBanner.hidden = !showAmbush;
    if (showAmbush) {
      put(ambushTitle, String(banner.title));
      put(ambushSubtitle, String(banner.subtitle || ''));
    }
    heavyHitTip.hidden = !showTip;
    if (showTip) {
      const elemLabel = tip.element ? (elementLabels[tip.element] ?? tip.element) : '';
      const heading = [tip.attackerName, tip.spellName, elemLabel].filter(Boolean).join(' · ');
      put(heavyTipHead, heading ? `重击复盘 · ${heading}` : '重击复盘');
      put(heavyTipText, String(tip.counterTip));
    }
    capturedOfferBar.hidden = !showOffer;
    if (showOffer) {
      const elemLabel = offer.element ? (elementLabels[offer.element] ?? offer.element) : '';
      put(capturedTitle, `缴获法术「${offer.name}」`);
      put(capturedSub, [elemLabel, offer.sourceName ? `来源：${offer.sourceName}` : ''].filter(Boolean).join(' · '));
      const claimable = offer.claimable !== false;
      capturedClaimBtn.disabled = !claimable || claimingOfferId === offer.id;
      put(capturedClaimBtn, claimable ? '一键收录' : '暂不可收录');
    }
    positionTouchCapturedOffer();
  }

  endgameHud = mountEndgameHud({
    rootDoc: doc,
    onEventChoice: (choiceId, evt) => {
      if (!choiceId) return Promise.resolve(false);
      const runId = currentSnapshot?.mission?.runId;
      return perform('event-choice', { choiceId, eventId: evt?.id, runId }).then(ok => {
        if (ok) audio.playUiTone('confirm');
        if (!blocksCombat()) get('worldCanvas')?.focus?.({ preventScroll: true });
        return ok;
      });
    },
    onEventOpen: (_evt, eventPanel) => {
      clearPhysicalHolds();
      clearInput?.();
      const firstChoice = [...(eventPanel?.querySelectorAll?.('.v45-eg-choice') ?? [])].find(b => !b.disabled)
        ?? eventPanel?.querySelector?.('.v45-eg-choice')
        ?? eventPanel?.querySelector?.('.v45-eg-close');
      firstChoice?.focus?.({ preventScroll: true });
    },
    onEventClose: () => {
      if (!blocksCombat() && currentSnapshot?.location === 'world') {
        get('worldCanvas')?.focus?.({ preventScroll: true });
      }
    },
    onClose: () => {
      audio.playUiTone('tab');
      get('worldCanvas')?.focus?.({ preventScroll: true });
    },
  });

  let lastEndgameEventDeferred = false;
  /** 当原生 dialog、旧模态层或深渊增幅/升级/Buff 浮层打开时暂缓事件弹窗，避免双弹窗叠压并误抢焦点。 */
  function isEndgameEventDeferred(snapshot = currentSnapshot) {
    return Boolean(snapshot?.combat?.defeated || isModalOpen?.() || hasOpenDialog() || !overlay.hidden || !tierUpgradeOverlay.hidden || !buffOverlay.hidden);
  }
  function syncEndgameHud(snapshot) {
    if (!snapshot) return;
    lastEndgameEventDeferred = isEndgameEventDeferred(snapshot);
    const pendingEvent = lastEndgameEventDeferred ? null : snapshot.mission?.pendingEvent;
    const syncedSnapshot = snapshot.mission && snapshot.mission.pendingEvent !== pendingEvent
      ? { ...snapshot, mission: { ...snapshot.mission, pendingEvent } }
      : snapshot;
    endgameHud.sync(syncedSnapshot, performance.now());
  }

  let legacyBossSig = null;
  function syncBoss(snapshot) {
    if (snapshot.location === 'world' && snapshot.combat?.boss) {
      if (legacyBossSig !== '') { legacyBossSig = ''; bossBar.hidden = true; }
      return;
    }
    const boss = snapshot.location === 'world' && snapshot.combat?.enemies?.find(enemy => enemy.boss && enemy.hp > 0);
    if (!boss) {
      if (legacyBossSig !== '') { legacyBossSig = ''; bossBar.hidden = true; }
      return;
    }
    const catalog = BOSS_CATALOG[boss.bossProfile ?? boss.bossId ?? boss.kind];
    const name = boss.name ?? catalog?.name ?? '';
    const phaseTitle = catalog?.phaseTwoTitle ?? boss.phaseTwoTitle;
    const phaseTwo = boss.phase === 2 || boss.phaseTwoTriggered;
    const hp = Math.ceil(boss.hp), maxHp = Math.ceil(boss.maxHp ?? catalog?.maxHp ?? boss.hp);
    const broken = Number.isFinite(boss.staggerUntil) && boss.staggerUntil > snapshot.time;
    const staggerRem = broken ? (boss.staggerUntil - snapshot.time).toFixed(1) : '';
    const sig = JSON.stringify([name, phaseTwo, phaseTitle ?? '', hp, maxHp, boss.ward ?? '', broken, staggerRem]);
    if (sig === legacyBossSig) return;
    legacyBossSig = sig;
    bossBar.hidden = false;
    put(bossName, name);
    bossPhase.hidden = !phaseTwo;
    put(bossPhase, phaseTitle ? `二阶段 · ${phaseTitle}` : '二阶段');
    put(bossHp, `${hp} / ${maxHp}`);
    meter.setAttribute('aria-label', name);
    meter.setAttribute('aria-valuemin', '0');
    meter.setAttribute('aria-valuemax', String(maxHp));
    meter.setAttribute('aria-valuenow', String(hp));
    meterFill.style.transform = `scaleX(${Math.min(1, hp / (maxHp || 1))})`;
    ward.hidden = !boss.ward;
    put(ward, wardHints[boss.ward] ?? '源能护甲');
    bossBar.classList?.toggle?.('is-staggered', broken);
    stagger.hidden = !broken;
    if (broken) put(stagger, `破防 · 攻击伤害 ×1.35 (${staggerRem}s)`);
  }

  const rift = get('hubRift'), raidBox = get('raidBlueprintBox');
  const raidSection = raidBox?.closest?.('.hub-section');
  const raidDescription = raidSection?.querySelector?.('.hub-desc');
  // 保留旧案节点及原有状态，卸载时恢复。
  const raidWasHidden = raidBox?.hidden;
  const originalRaidDescription = raidDescription?.textContent;
  const sessionStatus = get('sessionStatus'), sessionVipForm = get('sessionVipForm');
  const vipFormWasHidden = sessionVipForm?.hidden;
  function syncSessionVipVisibility() {
    if (!sessionVipForm) return;
    const unlimited = String(sessionStatus?.textContent || '').includes('/ 不限');
    sessionVipForm.hidden = unlimited ? true : Boolean(vipFormWasHidden);
  }
  const sessionObserver = typeof MutationObserver === 'function' && sessionStatus
    ? new MutationObserver(syncSessionVipVisibility)
    : null;
  sessionObserver?.observe(sessionStatus, { childList: true, characterData: true, subtree: true });
  if (raidBox) raidBox.hidden = true;
  if (raidDescription) raidDescription.textContent = '随机区域行动 · 七层深潜挑战，出口裂隙门通往不同战场与整备点；首次通关 7/7 房可晋升 Tier 4（世界共创者）。';
  const archive = panel('abyssHubSection', rift, 'hub-section');
  if (raidSection?.parentElement === rift) raidSection.after(archive);
  archive.hidden = true;
  const archiveStats = make('div', 'v4-abyss-stats');
  const buildInfo = make('section', 'v4-abyss-build');
  const recent = make('section', 'v4-abyss-history');
  let entering = false, abyssLocked = true, archiveSignature;
  const enter = button('深入深渊螺旋', async () => {
    if (enter.disabled) return;
    entering = enter.disabled = true;
    clearInput?.();
    if (await perform('enter', { id: 'ABYSS' })) audio.playUiTone('confirm');
    entering = false;
    enter.disabled = abyssLocked;
  });
  enter.dataset.mission = 'ABYSS';
  enter.className = 'primary v4-primary';
  const abyssCard = make('div', 'v4-abyss-card');
  abyssCard.append(
    make('h3', null, '无尽试炼 · 深渊螺旋'),
    make('p', 'hub-desc', '每通一层，从三项增幅中选一项，本局有效。每 3 层可修整，每 5 层迎战首领（首次击败第 5 层首领可晋升 Tier 4·世界共创者），每 10 层新增一项异变。据点记录你的最高层数和构筑。'),
    enter,
    make('h4', 'v4-abyss-archive-title', '个人深渊探索档案'),
    archiveStats,
    buildInfo,
    recent,
  );
  archive.append(
    make('small', null, '// ENDLESS SPIRAL · DEEP ARCHIVE'),
    make('h2', null, '无尽试炼'),
    make('p', 'hub-desc', '深入无限递进的深渊螺旋，以本局随机增幅与随层递进的异变检验构筑上限，出击战绩长期归档。'),
    abyssCard,
  );

  function syncArchive(snapshot) {
    const access = snapshot.hub?.abyss;
    const abyss = { ...snapshot.profile?.abyss, ...access };
    archive.hidden = !access && !snapshot.profile?.abyss;
    abyssLocked = !access || Boolean(access.locked);
    enter.disabled = entering || abyssLocked;
    put(enter, access?.locked || '深入深渊螺旋');
    const build = abyss.bestBuild, history = (abyss.history ?? []).slice(0, 5);
    const catalog = snapshot.relicCatalog?.items ?? [];
    const profile = snapshot.profile;
    const difficulty = id => profile?.difficulties?.[id]?.label ?? id;
    const weapon = id => (profile?.weapons ?? weapons)?.[id]?.label ?? id;
    const relics = (build?.relics ?? []).map(id => catalog.find(relic => relic.id === id)?.name ?? id);
    const summary = [abyss.bestFloor ?? 0, abyss.runs ?? 0, abyss.totalFloorsCleared ?? 0];
    const signature = JSON.stringify([summary, build, history, relics]);
    if (signature === archiveSignature) return;
    archiveSignature = signature;
    archiveStats.replaceChildren(...[
      `最高突破 ${summary[0]} 层`, `累计出击 ${summary[1]} 次`, `累计通层 ${summary[2]} 层`,
    ].map(text => make('strong', 'v4-item', text)));
    buildInfo.hidden = !build;
    if (build) buildInfo.replaceChildren(make('h4', null, '最优流派构筑'),
      make('p', null, [difficulty(build.difficulty), weapon(build.weapon), `增幅 ${build.boons?.length ?? 0} 项`].filter(Boolean).join(' · ')),
      make('p', null, `圣物 ${relics.join(' · ') || '—'}`));
    recent.hidden = !history.length;
    if (history.length) {
      const list = make('ol');
      list.append(...history.map(({ floor, difficulty: id }) =>
        make('li', null, [`${floor} 层`, difficulty(id)].filter(Boolean).join(' · '))));
      recent.replaceChildren(make('h4', null, '最近五局'), list);
    }
  }

  const floorTag = panel('abyssFloorTag', get('missionBox') ?? top);
  floorTag.hidden = true;
  let floorSignature;
  function syncAbyssFloor(snapshot) {
    const { mission } = snapshot;
    floorTag.hidden = snapshot.location !== 'world' || !mission?.abyss;
    if (floorTag.hidden) return;
    const cards = mission.activeMutationCards ??
      (mission.activeMutations ?? []).map(id => mutationCatalog.get(id)).filter(Boolean);
    const evolution = mission.abyssEvolution;
    const ring = evolution?.ring ?? evolution?.profile?.ring;
    const title = `深渊第 ${mission.floor} 层${ring ? ` · Tier ${evolution.tier} · 环 ${ring}` : ''}`;
    const signature = JSON.stringify([title, cards]);
    if (signature === floorSignature) return;
    floorSignature = signature;
    floorTag.replaceChildren(make('strong', null, title),
      ...cards.map(card => {
        const chip = make('span', 'v4-signal', card.name);
        chip.title = card.description ?? mutationCatalog.get(card.id)?.description ?? '';
        return chip;
      }));
  }

  const overlay = panel('abyssBoonOverlay', worldHud);
  const boonTitle = make('h2', null, '瞬态增幅');
  boonTitle.id = 'abyssBoonTitle';
  overlay.setAttribute('role', 'dialog');
  overlay.setAttribute('aria-modal', 'true');
  overlay.setAttribute('aria-labelledby', boonTitle.id);
  const boonCards = make('div', 'v4-cards');
  let choiceKey, currentCards, boonButtons = [], deferred = false, choosing = false, chosenKey;
  const rerollBtn = button('重随增幅', async () => {
    if (choosing || overlay.hidden || rerollBtn.disabled) return;
    choosing = true;
    syncBoonControls(currentSnapshot);
    await perform('abyss-boon-reroll', {});
    choosing = false;
    syncBoonControls(currentSnapshot);
  });
  rerollBtn.id = 'abyssBoonReroll';
  rerollBtn.className = 'v4-boon-reroll';
  const defer = button('稍后再选（进门时默认选第一项）', () => {
    deferred = true;
    syncChoiceVisibility();
  });
  const toggle = button('选择瞬态增幅', () => {
    deferred = false;
    syncChoiceVisibility();
  });
  toggle.id = 'abyssBoonToggle';
  toggle.className = 'v4-primary';
  toggle.setAttribute('aria-controls', overlay.id);
  overlay.append(boonTitle, boonCards, rerollBtn, defer);
  worldHud?.append(toggle);
  overlay.hidden = toggle.hidden = true;

  const tierOverlayHost = doc.body ?? get('playArea')?.parentElement ?? worldHud?.parentElement ?? get('campPanel')?.parentElement ?? doc.documentElement;
  const tierUpgradeOverlay = panel('tierUpgradeOverlay', tierOverlayHost);
  tierUpgradeOverlay.setAttribute('role', 'dialog');
  tierUpgradeOverlay.setAttribute('aria-modal', 'true');
  tierUpgradeOverlay.hidden = true;
  const tierKicker = make('small', 'v4-tier-kicker');
  const tierHeading = make('h2');
  tierHeading.id = 'tierUpgradeTitle';
  tierUpgradeOverlay.setAttribute('aria-labelledby', tierHeading.id);
  const tierBrief = make('p', 'v4-tier-brief');
  const tierList = make('ul', 'v4-tier-list');
  const tierActions = make('div', 'v4-tier-actions');
  let lastObservedTier = null, lastObservedSpark = null, lastObservedT5Cleared = null, activeTierPopup = null;
  const pendingTierPopups = [];
  const isClearedTrialNow = snap => {
    const m = snap?.location === 'world' ? snap.mission : null;
    return Boolean(m?.kind === 'trial' && (m.completed || ((m.need ?? 0) > 0 && (m.restored?.length ?? 0) >= m.need)));
  };
  function renderTierPopup() {
    if (activeTierPopup == null || !TIER_UPGRADE_GUIDES[activeTierPopup]) {
      tierUpgradeOverlay.hidden = true;
      return;
    }
    const info = TIER_UPGRADE_GUIDES[activeTierPopup];
    put(tierKicker, info.kicker || `// 权限跃迁 · TIER ${activeTierPopup}`);
    put(tierHeading, info.heading || `恭喜晋升 Tier ${activeTierPopup} · ${info.title}`);
    put(tierBrief, info.brief);
    tierList.replaceChildren(...info.unlocks.map(item => make('li', null, item)));
    const canQuickReturn = isClearedTrialNow(currentSnapshot);
    tierReturnBtn.hidden = !canQuickReturn;
    put(tierDismissBtn, pendingTierPopups.length ? '下一项解锁' : (canQuickReturn ? '继续停留' : '知道了'));
    tierDismissBtn.className = canQuickReturn ? '' : 'v4-primary';
    tierUpgradeOverlay.hidden = false;
  }
  let focusedChoicePanel = null, previousChoiceFocus = null;
  /** 弹层交接时保留最初的焦点，直到最后一层关闭。 */
  function syncChoiceFocus() {
    const panel = !overlay.hidden ? overlay : !tierUpgradeOverlay.hidden ? tierUpgradeOverlay : null;
    if (panel === focusedChoicePanel) return;
    if (!focusedChoicePanel && panel) previousChoiceFocus = doc.activeElement;
    focusedChoicePanel = panel;
    if (panel) {
      clearPhysicalHolds();
      clearInput?.();
      const first = panel === overlay ? boonButtons.find(btn => !btn.disabled)
        : tierReturnBtn.hidden ? tierDismissBtn : tierReturnBtn;
      first?.focus?.({ preventScroll: true });
    } else {
      const prev = previousChoiceFocus;
      previousChoiceFocus = null;
      if (hasOpenDialog() || isModalOpen?.()) return;
      const usable = prev && prev !== doc.body && prev.isConnected !== false && !prev.disabled && !prev.closest?.('[hidden]');
      if (usable) prev.focus?.({ preventScroll: true });
      if (!usable || doc.activeElement !== prev) get('worldCanvas')?.focus?.({ preventScroll: true });
    }
  }
  function syncTierUpgradeVisibility() {
    if (!overlay.hidden) {
      tierUpgradeOverlay.hidden = true;
      syncChoiceFocus();
      return;
    }
    if (activeTierPopup == null && pendingTierPopups.length > 0) {
      activeTierPopup = pendingTierPopups.shift();
      audio.playUiTone('confirm');
    }
    renderTierPopup();
    syncChoiceFocus();
  }
  function dismissTierPopup() {
    activeTierPopup = null;
    syncTierUpgradeVisibility();
  }
  const tierReturnBtn = button(doc?.documentElement?.dataset?.touchMode === '1' ? '返回营地' : '返回营地 [M]', () => {
    dismissTierPopup();
    clearInput?.();
    void perform('camp');
  });
  tierReturnBtn.id = 'tierUpgradeReturnBtn';
  tierReturnBtn.className = 'v4-primary';
  tierReturnBtn.hidden = true;
  const tierDismissBtn = button('知道了', dismissTierPopup);
  tierDismissBtn.id = 'tierUpgradeDismissBtn';
  tierActions.append(tierReturnBtn, tierDismissBtn);
  tierUpgradeOverlay.append(tierKicker, tierHeading, tierBrief, tierList, tierActions);

  function trackTierProgression(snapshot) {
    if (snapshot?.mission?.kind === 'range') return;
    const profile = snapshot?.profile;
    if (!profile) return;
    const tier = profile.tier ?? 0;
    const spark = Boolean(profile.sparkAwakened);
    const t5Cleared = Boolean(profile.trials?.T5?.cleared);
    if (lastObservedTier === null) {
      lastObservedTier = tier;
      lastObservedSpark = spark;
      lastObservedT5Cleared = t5Cleared;
      return;
    }
    if (spark && !lastObservedSpark) {
      lastObservedSpark = true;
      if (tier === 0) showEvent?.('初阶火种已觉醒！Q 槽已开放，可返回营地法术工坊创造魔法。');
    }
    let changed = false;
    if (tier > lastObservedTier) {
      for (let level = lastObservedTier + 1; level <= tier; level++) {
        if (TIER_UPGRADE_GUIDES[level] && activeTierPopup !== level && !pendingTierPopups.includes(level)) {
          pendingTierPopups.push(level);
          changed = true;
        }
      }
      lastObservedTier = tier;
    }
    // T5 不直接改变 Tier 数字，首次通关且尚未升至 Tier 4 时弹出终章指引。
    if (t5Cleared && !lastObservedT5Cleared) {
      lastObservedT5Cleared = true;
      if (tier < 4 && TIER_UPGRADE_GUIDES.T5 && activeTierPopup !== 'T5' && !pendingTierPopups.includes('T5')) {
        pendingTierPopups.push('T5');
        changed = true;
      }
    }
    if (changed || activeTierPopup != null) {
      syncTierUpgradeVisibility();
    }
  }

  let lastChoiceVisKey = '';
  function syncChoiceVisibility() {
    const available = Boolean(choiceKey && chosenKey !== choiceKey && !isModalOpen?.() && !hasOpenDialog());
    const nextOverlayHidden = !available || deferred;
    const nextToggleHidden = !available || !deferred;
    const nextExpanded = String(available && !deferred);
    const visKey = `${nextOverlayHidden}:${nextToggleHidden}:${nextExpanded}`;
    if (visKey !== lastChoiceVisKey) {
      lastChoiceVisKey = visKey;
      overlay.hidden = nextOverlayHidden;
      toggle.hidden = nextToggleHidden;
      toggle.setAttribute('aria-expanded', nextExpanded);
    }
    syncTierUpgradeVisibility();
  }

  function syncBoonControls(snapshot) {
    const cost = snapshot.mission?.boonRerollCost;
    rerollBtn.hidden = !choiceKey || cost == null;
    if (!rerollBtn.hidden) put(rerollBtn, `重随增幅（消耗 ${cost} 残骸）`);
    rerollBtn.disabled = choosing || rerollBtn.hidden || (snapshot.profile?.salvage ?? 0) < cost;
    boonButtons.forEach(node => { node.disabled = choosing; });
  }

  function syncBoons(snapshot) {
    const { mission } = snapshot;
    const ids = snapshot.location === 'world' && mission?.abyss && Array.isArray(mission.pendingBoonChoice)
      ? mission.pendingBoonChoice : [];
    const key = ids.length ? JSON.stringify([mission.runId, mission.floor, ids]) : null;
    if (key !== choiceKey) { choiceKey = key; deferred = false; }
    const metadata = new Map((mission?.pendingBoonCards ?? []).map(card => [card.id, card]));
    const cards = ids.map(id => metadata.get(id) ?? boonCatalog.get(id) ?? { id, name: id });
    const signature = JSON.stringify([key, cards]);
    if (signature !== currentCards) {
      currentCards = signature;
      boonButtons = cards.map(card => {
        const select = button(null, async () => {
          if (choosing || choiceKey !== key || overlay.hidden) return;
          choosing = true;
          syncBoonControls(currentSnapshot);
          if (await perform('abyss-boon', { boonId: card.id })) {
            chosenKey = key;
            audio.playUiTone('boon');
          }
          choosing = false;
          syncBoonControls(currentSnapshot);
          syncChoiceVisibility();
        });
        select.className = 'v4-item v4-boon-option';
        select.dataset.boonId = card.id;
        select.append(make('small', null, card.category), make('strong', null, card.name), make('span', null, card.description));
        return select;
      });
      boonCards.replaceChildren(...boonButtons);
      if (!overlay.hidden && !deferred) boonButtons[0]?.focus?.({ preventScroll: true });
    }
    syncBoonControls(snapshot);
    syncChoiceVisibility();
  }

  const overclockSection = panel('overclockSection');
  const armoryList = get('armoryList');
  if (armoryList?.after) armoryList.after(overclockSection);
  else get('hubArmory')?.append?.(overclockSection);
  const tierFourNotice = make('p', 'v4-signal', '世界共创者（Tier 4）：造法 0 消耗，所有研究点奖励自动按 1:2 折算为残骸材料。');
  const overclockLocked = make('p', null, '达到 Tier 4 或升满全部整备强化后解锁。');
  const overclockCards = make('div', 'v4-cards');
  overclockSection.append(tierFourNotice, make('h3', null, '前哨超限精炼'), overclockLocked, overclockCards);
  let overclockSignature, buyingOverclock = false, overclockButtons = [];
  function syncOverclock(profile) {
    overclockSection.hidden = !profile?.overclockList;
    if (overclockSection.hidden) return;
    tierFourNotice.hidden = profile.tier < 4;
    overclockLocked.hidden = Boolean(profile.overclockUnlocked);
    overclockCards.hidden = !profile.overclockUnlocked;
    if (overclockCards.hidden) return;
    const signature = JSON.stringify(profile.overclockList);
    if (signature !== overclockSignature) {
      overclockSignature = signature;
      overclockButtons = profile.overclockList.map(({ key, label, desc, level, maxLevel, nextCost, effectSummary }) => {
        const capped = nextCost == null || (maxLevel != null && level >= maxLevel);
        const buy = button(capped ? '已满级' : `精炼（${nextCost} 残骸）`, async () => {
          if (buy.disabled || buyingOverclock) return;
          buyingOverclock = true;
          syncOverclock(currentSnapshot?.profile);
          await perform('overclock', { key });
          buyingOverclock = false;
          syncOverclock(currentSnapshot?.profile);
        });
        buy.dataset.overclockKey = key;
        const card = make('article', 'v4-item');
        card.append(make('strong', null, `${label} · Lv.${level}`), make('p', null, desc), make('span', null, effectSummary), buy);
        return buy;
      });
      overclockCards.replaceChildren(...overclockButtons.map(buy => buy.parentElement));
    }
    overclockButtons.forEach((buy, index) => {
      const item = profile.overclockList[index];
      const capped = item.nextCost == null || (item.maxLevel != null && item.level >= item.maxLevel);
      buy.disabled = buyingOverclock || capped || (profile.salvage ?? 0) < item.nextCost;
    });
  }

  const weaponDetails = [
    {
      key: 'balanced',
      label: '制式长剑',
      tagline: '攻守均衡 · 顺劈接满月 / 穿透剑气',
      basic: '扇面 105° / 距离 2.75m / 伤害 10 / 冷却 0.32s；第 3 段与附魔可打断普通敌人，命中回魔 5 点。',
      dashStrike: '疾风顺劈：突进 2.64m（190° / 3.8m / 1.65×），自带 15m/s 穿透剑气与 0.28s 打断，命中额外 +5 魔力，接续第 2 段直连满月。',
      finisher: '满月回旋斩：270° 环周 3.3m 清场（1.7×）并必发剑气，首次击中敌军回魔并缩短六槽冷却。',
      wave: 'Lv.1 满月剑气伤害 +3、宽升至 0.34m；Lv.2 附魔期间每次挥砍均发射免费穿透剑气。',
    },
    {
      key: 'greatsword',
      label: '灰林重剑',
      tagline: '狂暴破阵 · 霸体压制 / 铁山冲撞 / 弹反法弹',
      basic: '扇面 165° / 距离 3.35m / 伤害 17 / 冷却 0.58s；全段 0.38s 霸体（减伤 35%）+ 打断，第 2 段强击退，破箱倍率 ×2。',
      dashStrike: '裂空铁山撞：突进 2.40m（185° / 4.5m / 1.75×），0.55s 霸体，对源能护甲保留 65% 伤害，强击退 + 0.55s 眩晕 + 额外 +6 魔力。',
      finisher: '裂地破盾重砸：前方 2.35m 落点冲击（1.85×），直接击碎非首领源能护甲并施加 0.65s 眩晕。',
      wave: '专精弹反（不射剑气）：可斩碎或完美偏转敌方弹道反击并蓄势；Lv.1 扩窗 + 反弹爆裂；Lv.2 任意弹道必触发完美偏转。',
    },
    {
      key: 'rapier',
      label: '流光细剑',
      tagline: '高速刺击 · 把控过载 / 穿云突 / 星爆追伤',
      basic: '扇面 34° / 距离 4.25m / 伤害 7.5 / 冷却 0.19s；命中前摇/冲锋敌军 1.2× 弱点增伤并快速叠加「把控」。',
      dashStrike: '流光穿云突：高速突进 3.84m（贯穿廊道 6.6m × 1.15m / 1.85×），弱点暴击提至 1.35×，自带 22m/s 穿透剑气、+2 层把控与额外 +6 魔力，附魔触发 1.6m 微星爆。',
      finisher: '三连星芒刺：5.15m 连刺（1.9×）瞬叠 3 层把控，附魔命中主目标引发 1.8m 星爆；满把控施法可过载并返还 20% 魔力。',
      wave: 'Lv.1 第 3 段稳定射出高速星芒穿透剑气（18.5m/s）；Lv.2 附魔期间全连段稳定射出星芒剑气。',
    },
  ];
  const weaponCards = get('weaponCards');
  const weaponGuide = make('details', 'v4-weapon-guide');
  weaponGuide.id = 'v4WeaponGuide';
  let initialWeaponGuideOpen = false;
  try {
    initialWeaponGuideOpen = globalThis.localStorage?.getItem?.('ashwood.v4.weaponGuideOpen') === '1';
  } catch { /* localStorage disabled */ }
  weaponGuide.open = initialWeaponGuideOpen;
  weaponGuide.ontoggle = () => {
    try {
      globalThis.localStorage?.setItem?.('ashwood.v4.weaponGuideOpen', weaponGuide.open ? '1' : '0');
    } catch { /* ignore storage errors */ }
  };
  const weaponGuideSummary = make('summary', 'v4-weapon-guide-summary');
  const weaponGuideTitle = make('strong', null, '三剑特技与整备强化说明');
  const weaponGuideMeta = make('span', 'v4-weapon-guide-meta');
  weaponGuideSummary.append(weaponGuideTitle, weaponGuideMeta);
  const weaponGuideGrid = make('div', 'v4-weapon-guide-grid');
  weaponGuide.append(weaponGuideSummary, weaponGuideGrid);

  function patchWeaponCardLabels() {
    const cards = weaponCards?.children;
    if (!cards?.length) return;
    for (const card of cards) {
      const title = card.querySelector?.('strong') ?? card.children?.[0];
      if (title?.textContent?.includes?.('（无冲刺斩）')) {
        title.textContent = title.textContent.replace('（无冲刺斩）', '＋铁山冲撞');
      }
    }
  }
  patchWeaponCardLabels();

  let weaponGuideSignature;
  function syncWeaponDetails(snapshot) {
    patchWeaponCardLabels();
    queueMicrotask(patchWeaponCardLabels);
    const profile = snapshot.profile;
    if (!profile) return;
    const equipped = profile.weapon || 'balanced';
    const finisherUnlocked = Number(profile.upgrades?.swordFinisher ?? profile.bonuses?.swordFinisherLevel ?? 0) >= 1;
    const waveLevel = Math.min(2, Number(profile.upgrades?.swordWave ?? profile.bonuses?.swordWaveLevel ?? 0));
    const dashHint = doc?.documentElement?.dataset?.touchMode === '1'
      ? '点「闪避」接「挥剑」或按住前突自动触发冲刺斩'
      : '闪避(Space) 接攻或按住前突自动触发冲刺斩';
    put(
      weaponGuideMeta,
      `奥义：${finisherUnlocked ? '已解锁' : '未解锁'} · 剑气模块：Lv.${waveLevel}/2 · ${dashHint}`
    );
    const sig = JSON.stringify([equipped, finisherUnlocked, waveLevel]);
    if (sig === weaponGuideSignature) return;
    weaponGuideSignature = sig;
    weaponGuideGrid.replaceChildren(...weaponDetails.map(w => {
      const card = make('article', 'v4-weapon-guide-card' + (w.key === equipped ? ' is-equipped' : ''));
      card.dataset.weapon = w.key;
      const head = make('header', 'v4-weapon-guide-head');
      head.append(
        make('strong', null, w.key === equipped ? `${w.label} · 已装备` : w.label),
        make('small', null, w.tagline),
      );
      const rows = [
        ['基础特技', w.basic, true],
        ['冲刺斩', w.dashStrike, true],
        [`三段奥义 · ${finisherUnlocked ? '已解锁' : '整备解锁'}`, w.finisher, finisherUnlocked],
        [`剑气激发模块 · Lv.${waveLevel}/2`, w.wave, waveLevel > 0],
      ];
      const list = make('ul', 'v4-weapon-guide-rows');
      for (const [label, desc, active] of rows) {
        const li = make('li');
        const tag = make('span', 'v4-weapon-tag' + (active ? ' is-unlocked' : ''), label);
        li.append(tag, make('p', null, desc));
        list.append(li);
      }
      card.append(head, list);
      return card;
    }));
  }

  const companionPanel = panel('companionSelectorSection', weaponCards?.parentElement);
  weaponCards?.after(weaponGuide);
  const roster = make('div', 'v4-cards');
  companionPanel.append(make('h3', null, '随行伙伴'), roster);
  let rosterSignature, selecting = false, companionButtons = [];
  function syncCompanions(snapshot) {
    const profile = snapshot.profile;
    const variants = { ...companionVariants, ...profile?.companionVariants };
    const selected = profile?.companionKind ?? 'companion';
    const signature = JSON.stringify([variants, selected]);
    if (rosterSignature === signature) return;
    rosterSignature = signature;
    companionButtons = Object.entries(variants).map(([kind, variant]) => {
      const select = button(null, async () => {
        if (select.disabled || selecting) return;
        selecting = true;
        companionButtons.forEach(node => { node.disabled = true; });
        if (await perform('companion-kind', { kind })) audio.playUiTone('confirm');
        selecting = false;
        companionButtons.forEach(node => { node.disabled = node.getAttribute('aria-pressed') === 'true'; });
      });
      select.dataset.kind = kind;
      select.className = 'v4-item' + (kind === selected ? ' is-equipped' : '');
      select.setAttribute('aria-pressed', String(kind === selected));
      select.disabled = selecting || kind === selected;
      select.append(make('strong', null, variant.name),
        make('span', 'v4-number', `HP ${variant.maxHp} · 移速 ${variant.moveSpeed}`),
        make('span', null, variant.desc));
      return select;
    });
    roster.replaceChildren(...companionButtons);
  }

  const environment = panel('v4EnvBar', doc.querySelector('.map-panel') ?? doc.querySelector('.command'));
  const skies = make('div', 'v4-skies');
  skies.setAttribute('role', 'group');
  skies.setAttribute('aria-label', '天色');
  let sky = 'auto';
  const skyButtons = Object.entries(skyModes).map(([mode, name]) => {
    const control = button(name, () => {
      scene.setSkyPhase?.(mode);
      sky = mode;
      syncEnvironment();
      audio.playUiTone('tab');
    });
    control.dataset.skyPhase = mode;
    return control;
  });
  skies.append(...skyButtons);
  const sound = make('div', 'v4-sound');
  const mute = button(null, () => {
    audio.setMuted(!audio.isMuted());
    syncEnvironment();
    audio.playUiTone('tab');
  });
  const volume = make('input');
  volume.type = 'range';
  volume.min = '0';
  volume.max = '1';
  volume.step = '.01';
  volume.setAttribute('aria-label', '音量');
  volume.oninput = () => audio.setVolume(volume.value);
  sound.append(mute, volume);
  const graphics = make('div', 'v4-skies');
  graphics.setAttribute('role', 'group');
  graphics.setAttribute('aria-label', '画质');
  const qualityButtons = [['low', '低'], ['medium', '中'], ['high', '高']].map(([quality, label]) => {
    const control = button(label, () => {
      scene.setRenderQuality?.(quality);
      syncEnvironment();
      audio.playUiTone('tab');
    });
    control.dataset.renderQuality = quality;
    return control;
  });
  graphics.append(...qualityButtons);
  environment.append(skies, graphics, sound);
  function syncEnvironment() {
    for (const control of skyButtons) control.setAttribute('aria-pressed', String(control.dataset.skyPhase === sky));
    const quality = scene.getRenderQuality?.();
    for (const control of qualityButtons) control.setAttribute('aria-pressed', String(control.dataset.renderQuality === quality));
    mute.setAttribute('aria-pressed', String(audio.isMuted()));
    put(mute, audio.isMuted() ? '静音' : '声音: 开');
    volume.value = String(audio.getVolume());
  }
  syncEnvironment();
  const workshopPane = get('hubWorkshop');
  const workshopHeader = workshopPane?.querySelector?.('.workshop-header-card');
  const workshopWorkbench = workshopPane?.querySelector?.('.workshop-workbench');
  const workshopColLeft = workshopPane?.querySelector?.('.workshop-col-left');
  const workshopColRight = workshopPane?.querySelector?.('.workshop-col-right');
  const applyTagsBtn = get('applyTagsBtn');
  const tagSection = applyTagsBtn?.closest?.('.tag-section') ?? get('inspirationTags')?.parentElement;
  const applyTagsOrigin = applyTagsBtn?.parentElement
    ? { parent: applyTagsBtn.parentElement, nextSibling: applyTagsBtn.nextElementSibling ?? null }
    : null;
  let v4TagFooter = null;
  if (applyTagsBtn && tagSection && tagSection !== workshopPane) {
    v4TagFooter = make('div', 'v4-tag-footer');
    v4TagFooter.id = 'v4TagFooter';
    v4TagFooter.append(applyTagsBtn);
    tagSection.append(v4TagFooter);
  }

  let workshopView = 'create', switchingToLibrary = false;
  let tutorial;
  let workshopTabs = null, createViewTab = null, libraryViewTab = null, hallViewTab = null, telemetryViewTab = null;
  let createMainCol = null, createSideCol = null;
  const workshopNodeOrigins = [];
  const hubWorkshopBtn = get('hubWorkshopBtn');
  const originalWorkshopBtnText = hubWorkshopBtn?.textContent;
  let hubLibraryBtn = null;

  if (workshopColLeft && workshopColRight && workshopWorkbench) {
    const moveToCol = (node, container) => {
      if (!node || !container) return;
      workshopNodeOrigins.push({
        node,
        parent: node.parentElement,
        nextSibling: node.nextElementSibling ?? null,
      });
      container.append(node);
    };
    createMainCol = make('div', 'v4-workshop-stage-main');
    createSideCol = make('div', 'v4-workshop-stage-side');
    const previewNode = get('workshopPreviewCard');
    const statusNode = workshopColLeft.querySelector('.workshop-status');
    const researchNode = workshopColLeft.querySelector('.research-panel');
    const jobsNode = workshopColLeft.querySelector('.jobs-section');
    const manualsNode = get('trialManualsPanel');
    moveToCol(previewNode, createSideCol);
    moveToCol(statusNode, createMainCol);
    moveToCol(researchNode, createMainCol);
    if (toyMode && manualsNode) {
      const list = get('magicList');
      moveToCol(manualsNode, list?.parentElement ?? workshopColRight);
      if (list?.parentElement) list.parentElement.insertBefore(manualsNode, list);
    } else moveToCol(manualsNode, createSideCol);
    moveToCol(jobsNode, createSideCol);
    workshopColLeft.replaceChildren(createMainCol, createSideCol);
  }

  if (workshopPane && (workshopHeader || workshopWorkbench)) {
    workshopTabs = make('div', 'v4-workshop-tabs');
    workshopTabs.id = 'workshopViewTabs';
    workshopTabs.setAttribute('role', 'tablist');
    workshopTabs.setAttribute('aria-label', '法术工坊视图切换');
    createViewTab = button('✦ 法术创造', () => {
      setWorkshopView('create');
      audio.playUiTone('tab');
      previewDirty = true;
    });
    createViewTab.id = 'workshopCreateTab';
    createViewTab.className = 'v4-workshop-tab';
    createViewTab.dataset.workshopTab = 'create';
    createViewTab.setAttribute('role', 'tab');
    libraryViewTab = button('▣ 魔法库', () => {
      setWorkshopView('library');
      audio.playUiTone('tab');
      previewDirty = true;
    });
    libraryViewTab.id = 'workshopLibraryTab';
    libraryViewTab.className = 'v4-workshop-tab';
    libraryViewTab.dataset.workshopTab = 'library';
    libraryViewTab.setAttribute('role', 'tab');
    hallViewTab = button('❖ 法术殿堂', () => {
      setWorkshopView('hall');
      audio.playUiTone('tab');
      previewDirty = true;
    });
    hallViewTab.id = 'workshopHallTab';
    hallViewTab.className = 'v4-workshop-tab';
    hallViewTab.dataset.workshopTab = 'hall';
    hallViewTab.setAttribute('role', 'tab');
    telemetryViewTab = button('📊 实战数据', () => {
      setWorkshopView('telemetry');
      audio.playUiTone('tab');
      previewDirty = true;
    });
    telemetryViewTab.id = 'workshopTelemetryTab';
    telemetryViewTab.className = 'v4-workshop-tab';
    telemetryViewTab.dataset.workshopTab = 'telemetry';
    telemetryViewTab.setAttribute('role', 'tab');
    workshopTabs.append(createViewTab, libraryViewTab, hallViewTab, telemetryViewTab);
    if (workshopHeader) workshopHeader.append(workshopTabs);
    else workshopPane.insertBefore(workshopTabs, workshopWorkbench);
  }

  if (hubWorkshopBtn) {
    hubWorkshopBtn.textContent = '法术创造 · 造法工坊';
    hubLibraryBtn = button('魔法库 · 术式装配', () => {
      switchingToLibrary = true;
      try {
        if (typeof hubWorkshopBtn.click === 'function') hubWorkshopBtn.click();
        else hubWorkshopBtn.onclick?.();
      } finally {
        switchingToLibrary = false;
      }
      setWorkshopView('library');
      audio.playUiTone('tab');
      previewDirty = true;
    });
    hubLibraryBtn.id = 'hubLibraryBtn';
    hubLibraryBtn.className = 'hub-tab v4-hub-library-btn';
    hubWorkshopBtn.after(hubLibraryBtn);
  }

  /** 切换工坊「法术创造」「魔法库与装配」「法术殿堂」「实战数据」四子视图并同步导航状态。 */
  function setWorkshopView(nextView, { syncSidebar = true } = {}) {
    if (nextView === 'hall') workshopView = 'hall';
    else if (nextView === 'telemetry') workshopView = 'telemetry';
    else workshopView = nextView === 'library' ? 'library' : 'create';
    if (workshopPane) {
      workshopPane.dataset.workshopView = workshopView;
      workshopPane.classList?.toggle?.('v4-workshop-create', workshopView === 'create');
      workshopPane.classList?.toggle?.('v4-workshop-library', workshopView === 'library');
      workshopPane.classList?.toggle?.('v4-workshop-hall', workshopView === 'hall');
      workshopPane.classList?.toggle?.('v4-workshop-telemetry', workshopView === 'telemetry');
    }
    const isCreate = workshopView === 'create';
    const isLibrary = workshopView === 'library';
    const isHall = workshopView === 'hall';
    const isTelemetry = workshopView === 'telemetry';
    createViewTab?.classList?.toggle?.('is-active', isCreate);
    createViewTab?.setAttribute('aria-selected', String(isCreate));
    createViewTab?.setAttribute('aria-pressed', String(isCreate));
    libraryViewTab?.classList?.toggle?.('is-active', isLibrary);
    libraryViewTab?.setAttribute('aria-selected', String(isLibrary));
    libraryViewTab?.setAttribute('aria-pressed', String(isLibrary));
    hallViewTab?.classList?.toggle?.('is-active', isHall);
    hallViewTab?.setAttribute('aria-selected', String(isHall));
    hallViewTab?.setAttribute('aria-pressed', String(isHall));
    telemetryViewTab?.classList?.toggle?.('is-active', isTelemetry);
    telemetryViewTab?.setAttribute('aria-selected', String(isTelemetry));
    telemetryViewTab?.setAttribute('aria-pressed', String(isTelemetry));
    if (syncSidebar && hubWorkshopBtn && hubLibraryBtn) {
      const workshopTabVisible = workshopPane ? workshopPane.hidden === false : true;
      if (workshopTabVisible) {
        hubWorkshopBtn.classList?.toggle?.('active', isCreate);
        hubLibraryBtn.classList?.toggle?.('active', !isCreate);
      } else {
        hubLibraryBtn.classList?.toggle?.('active', false);
      }
    }
    if (isHall) {
      if (typeof CustomEvent === 'function') {
        workshopPane?.dispatchEvent?.(new CustomEvent('ashwood:workshop-hall-open', { bubbles: true }));
      }
    }
    if (isTelemetry) {
      globalThis.__ashwoodWorkshopForge?.renderTelemetryView?.(currentSnapshot ?? getState?.());
      if (typeof CustomEvent === 'function') {
        workshopPane?.dispatchEvent?.(new CustomEvent('ashwood:workshop-telemetry-open', { bubbles: true }));
      }
    }
    tutorial?.refresh?.();
  }
  setWorkshopView('create', { syncSidebar: false });

  function restoreWorkshopLayout() {
    if (applyTagsBtn && applyTagsOrigin?.parent) {
      const { parent, nextSibling } = applyTagsOrigin;
      const before = nextSibling && nextSibling.parentElement === parent ? nextSibling : null;
      parent.insertBefore(applyTagsBtn, before);
    }
    v4TagFooter?.remove();
    if (workshopColLeft && workshopNodeOrigins.length) {
      for (const item of workshopNodeOrigins) {
        if (item.parent) workshopColLeft.append(item.node);
      }
    }
    createMainCol?.remove();
    createSideCol?.remove();
    workshopTabs?.remove();
    hubLibraryBtn?.remove();
    if (hubWorkshopBtn && originalWorkshopBtnText != null) hubWorkshopBtn.textContent = originalWorkshopBtnText;
    if (workshopPane) {
      workshopPane.classList?.toggle?.('v4-workshop-create', false);
      workshopPane.classList?.toggle?.('v4-workshop-library', false);
      workshopPane.classList?.toggle?.('v4-workshop-hall', false);
      workshopPane.classList?.toggle?.('v4-workshop-telemetry', false);
      delete workshopPane.dataset?.workshopView;
    }
  }

  const hudLayout = createHudLayout({
    doc,
    onTone: kind => audio.playUiTone(kind),
    showEvent,
  });
  const hpBars = createHpBarsOverlay({ doc, scene });

  const quickBar = get('v4QuickBar');
  const buffToggle = button('Buff 总览 (0)', () => setBuffExpanded(buffOverlay.hidden));
  buffToggle.id = 'abyssBuffToggle';
  buffToggle.className = 'v4-quick-btn v4-abyss-buff-btn';
  buffToggle.hidden = true;
  (quickBar ?? worldHud)?.append(buffToggle);
  const buffOverlay = panel('abyssBuffOverlay', worldHud, 'v4-abyss-buff-overlay');
  buffOverlay.hidden = true;
  buffToggle.setAttribute('aria-expanded', 'false');
  buffToggle.setAttribute('aria-controls', buffOverlay.id);
  const buffHeading = make('header', 'v4-abyss-buff-heading');
  const buffTitle = make('h2', null, 'Buff 总览');
  buffTitle.id = 'abyssBuffTitle';
  buffOverlay.setAttribute('aria-labelledby', buffTitle.id);
  const closeBuff = button('×', () => {
    setBuffExpanded(false);
    buffToggle.focus?.({ preventScroll: true });
  });
  closeBuff.className = 'v4-abyss-buff-close';
  closeBuff.setAttribute('aria-label', '收起 Buff 总览');
  buffHeading.append(buffTitle, closeBuff);
  const buffContent = make('div', 'v4-abyss-buff-content');
  buffOverlay.append(buffHeading, buffContent);
  let buffSignature;

  /** 快捷栏换行时，将浮层移到实际栏底。 */
  function positionBuffOverlay() {
    if (!buffOverlay.hidden && quickBar?.offsetHeight > 0) {
      buffOverlay.style.setProperty('--v4-buff-top', `${quickBar.offsetTop + quickBar.offsetHeight + 6}px`);
    }
  }
  const buffResize = quickBar && typeof ResizeObserver === 'function' ? new ResizeObserver(positionBuffOverlay) : null;
  buffResize?.observe(quickBar);

  /** 同步面板显隐与快捷按钮的展开状态。 */
  function setBuffExpanded(expanded) {
    const visible = expanded && !buffToggle.hidden;
    buffOverlay.hidden = !visible;
    buffToggle.setAttribute('aria-expanded', String(visible));
    if (visible) positionBuffOverlay();
  }

  /** 汇总玩家属性和当前生效的临时强化及装备。 */
  function abyssBonusLines(snapshot) {
    const player = snapshot.combat?.player;
    const bonuses = player?.bonuses ?? {};
    const lines = [];
    for (const [key, label] of Object.entries(bonusLabels)) {
      const value = bonuses[key];
      const scale = key.endsWith('Scale');
      if (!Number.isFinite(value) || value === (scale ? 1 : 0)) continue;
      const text = scale ? `×${Number(value.toFixed(3))}` : key.endsWith('Level') ? `${value} 级` : value > 0 ? `+${value}` : value;
      lines.push(`${label} ${text}`);
    }
    for (const [element, factor] of Object.entries(bonuses.elementDamageMult ?? {})) {
      if (Number.isFinite(factor) && factor !== 1) {
        lines.push(`${elementLabels[element] ?? element}伤害 ×${Number(factor.toFixed(3))}`);
      }
    }
    const time = snapshot.time ?? 0;
    if (player?.forgedSwordUntil > time) lines.push('淬剑');
    const altar = player?.altarBoon;
    if (altar?.until > time) lines.push(`元素祭坛 · ${elementLabels[altar.element] ?? altar.element ?? '生效中'}`);
    const enchant = player?.enchant;
    if (enchant && (enchant.until == null || enchant.until > time)) {
      lines.push(`剑魔附魔 · ${elementLabels[enchant.element] ?? enchant.element ?? '生效中'}`);
    }
    const equipped = snapshot.profile?.relics?.equipped ?? [];
    const catalog = snapshot.relicCatalog?.items ?? [];
    if (equipped.length) {
      lines.push(`圣物 · ${equipped.map(id => catalog.find(relic => relic.id === id)?.name ?? id).join(' · ')}`);
    }
    return lines;
  }

  /** 同步深渊总览，兼容只携带增幅和异变 ID 的快照。 */
  function syncAbyssBuffs(snapshot) {
    const { mission } = snapshot;
    buffToggle.hidden = snapshot.location !== 'world' || !mission?.abyss;
    if (buffToggle.hidden) {
      setBuffExpanded(false);
      return;
    }
    const boonCounts = new Map();
    if (!mission.chosenBoonCards)
      for (const id of mission.chosenBoons ?? []) boonCounts.set(id, (boonCounts.get(id) ?? 0) + 1);
    const boons = mission.chosenBoonCards ?? [...boonCounts].map(([id, stacks]) => ({
      ...(boonCatalog.get(id) ?? { id, name: id, category: '深渊增幅', description: '' }),
      ...(stacks > 1 ? { stacks } : {}),
    }));
    const mutations = (mission.activeMutationCards ?? (mission.activeMutations ?? []).map(id =>
      mutationCatalog.get(id) ?? { id, name: id })).map(card => ({
      id: card.id,
      name: card.name ?? mutationCatalog.get(card.id)?.name ?? card.id,
      description: card.description || mutationCatalog.get(card.id)?.description || '',
    })).concat(mission.domainLawCards ?? []);
    const bonuses = abyssBonusLines(snapshot);
    const evolution = mission.abyssEvolution ?? snapshot.combat?.abyssEvolution ?? snapshot.evolution?.abyssEvolution;
    const report = describeEvolution(evolution) ||
      ((mission.floor ?? 1) < 3 ? '第 3 层起激活敌方自适应进化' : '暂无明显自适应倾向');
    const ring = evolution?.ring ?? evolution?.profile?.ring;
    const tierLabel = ring ? `Tier ${evolution.tier} · 环 ${ring}` : '';
    const briefing = tierLabel && !report.includes(tierLabel) ? `${tierLabel} · ${report}` : report;
    put(buffToggle, `Buff 总览 (${boons.length + mutations.length})`);
    const signature = JSON.stringify([bonuses, boons, mutations, briefing]);
    if (signature === buffSignature) return;
    buffSignature = signature;

    const groups = [
      ['实时属性加成', bonuses, '暂无加成'],
      ['已获深渊增幅', boons, '暂无增幅'],
      ['当前深渊异变', mutations, '暂无异变'],
      ['深渊敌方进化简报', [briefing], ''],
    ];
    buffContent.replaceChildren(...groups.map(([heading, items, empty]) => {
      const group = make('section', 'v4-abyss-buff-group');
      group.append(make('h3', null, heading));
      const list = make('ul');
      list.append(...(items.length ? items : [empty]).map(item => {
        if (typeof item === 'string') return make('li', null, item);
        const row = make('li');
        const name = item.name ?? item.id;
        row.append(make('strong', null, item.stacks > 1 ? `${name} ×${item.stacks}` : name));
        if (item.category) row.append(make('small', null, item.category));
        if (item.description) row.append(make('p', null, item.description));
        return row;
      }));
      group.append(list);
      return group;
    }));
  }

  let previewState, previewDirty = true, terrainDirty = false;
  function syncPreviews() {
    if (!currentSnapshot) return;
    const inWorkshop = isWorkshopVisible ? isWorkshopVisible() : get('hubWorkshop')?.hidden === false;
    const lost = Boolean(scene.contextLost), software = Boolean(scene.softwareRenderer);
    const previous = previewState;
    if (!previewDirty && previous?.inWorkshop === inWorkshop && previous.lost === lost && previous.software === software) return;
    previewState = { inWorkshop, lost, software };
    previewDirty = false;
    if (inWorkshop) {
      diorama.sync(currentSnapshot, false);
      workshop.sync(currentSnapshot, true);
    } else {
      workshop.sync(currentSnapshot, false);
      const inWorld = currentSnapshot.location === 'world';
      diorama.sync(currentSnapshot, !inWorld);
      if (inWorld && previous?.inWorkshop && !blocksCombat()) scene.canvas?.focus?.({ preventScroll: true });
    }
  }

  /** 运行时统一将冻结状态栏中的旧词“剑意”显示为“把控”。 */
  function syncFocusBadge() {
    const hud = get('combatStatusHud');
    if (!hud?.children) return;
    for (const node of hud.children) {
      if (typeof node?.textContent === 'string' && node.textContent.startsWith('剑意')) {
        node.textContent = node.textContent.replace(/^剑意/, '把控');
      }
    }
  }

  /** 按当前难度与 T4 折算规则计算实际显示奖励（与后端 scaleReward + rewardCredit 一致）。 */
  function scaledInspectLoot(base, profile = {}) {
    const diff = profile?.difficulty ?? 'standard';
    const mult = profile?.difficulties?.[diff]?.rewardMult
      ?? ({ standard: 1, hazard: 1.3, cataclysm: 1.65, abyss: 2.1 })[diff]
      ?? 1;
    const rp = Math.round((base.rp ?? 0) * mult);
    const salvage = Math.round((base.salvage ?? 0) * mult);
    if ((profile?.tier ?? 0) >= 4) {
      return { rp: 0, salvage: salvage + rp * 2 };
    }
    return { rp, salvage };
  }

  /** 对冻结 app.mjs 输出的旧案静态/硬编码 DOM 文本做运行时纠偏。 */
  function patchLegacyAppCopy(snapshot) {
    if (!snapshot) return;
    const tier = snapshot.profile?.tier ?? 0;
    if (snapshot.location === 'world' && snapshot.mission?.id === 'ABYSS') {
      const loc = get('location');
      if (loc && loc.textContent !== '深渊螺旋 / 探索中') loc.textContent = '深渊螺旋 / 探索中';
    }
    const raidStats = get('raidCard')?.querySelector?.('.row-stats');
    if (raidStats?.textContent?.includes?.('三节点全恢复')) {
      const r = snapshot.hub?.raid || {};
      raidStats.textContent = `出击 ${r.runs ?? 0} 次　/　完成 ${r.successes ?? 0} 次　/　全清 ${r.fullRestores ?? 0} 次`;
    }
    const relicDialog = get('relicDialog');
    if (tier >= 4 && relicDialog?.open) {
      for (const btn of relicDialog.querySelectorAll?.('button') ?? []) {
        if (btn.textContent?.includes?.('重铸 · 研究点 +8，残骸 +14')) {
          btn.textContent = '重铸 · 残骸 +30';
        }
      }
    }
    const modeSelect = get('researchMode');
    const costHint = get('researchCostHint');
    if (costHint && modeSelect?.value === 'revise' && snapshot.profile?.sparkAwakened && tier < 1) {
      costHint.textContent = '修订术式需先通关第一试炼层（Tier 1）。';
    }
  }

  /** 为冻结 app.mjs 的 inspectCard 覆写过时机关文案与补全 V4 机关/生态检视。 */
  function overrideInspectCard(entity, snapshot, currentTitle, currentDetail) {
    if (!entity) return null;
    const profile = snapshot?.profile ?? {};
    const tier = profile.tier ?? 0;
    const missionId = snapshot?.mission?.id;
    const isAbyss = Boolean(snapshot?.mission?.abyss);
    const touch = doc?.documentElement?.dataset?.touchMode === '1';
    if (entity.kind === 'wind-turbine' && entity.descentLanding) {
      return { title: '下行缓风柱 · 语义机关', detail: touch ? '常驻缓降气流，靠近点击「交互」乘风返回一层。' : '常驻缓降气流，靠近按 F 乘风返回一层。' };
    }
    if (entity.kind === 'plant-pad') {
      const detail = entity.active
        ? (isAbyss ? '已激活 · 巨卫护甲已破除' : missionId === 'T4' ? '已激活 · 吊桥闸门已开启' : '已激活 · 核心封印已解除')
        : (isAbyss ? '等待踩压 · 放置植物图腾可击碎巨卫护甲' : missionId === 'T4' ? '等待踩压 · 放置植物图腾可打开吊桥闸门' : '等待踩压 · 在压板上召唤植物诱饵图腾，可永久解除核心封印');
      return { title: '古木重力压板 · 语义机关', detail };
    }
    if (entity.kind === 'companion') {
      const name = entity.name || companionVariants[entity.variant]?.name || '灰林巡修员';
      return { title: name, detail: currentDetail ?? '' };
    }
    if (entity.poiKind === 'hunt-circle') {
      const r = scaledInspectLoot({ rp: 5, salvage: 12 }, profile);
      const loot = r.rp > 0 ? `${r.rp} 研究点、${r.salvage} 残骸材料` : `${r.salvage} 残骸材料`;
      const detail = `击败领队可额外获得 ${loot}。孢虫与织法者随行。${entity.defeated ? ' · 已完成' : ''}`;
      return { title: '精锐狩猎领队', detail };
    }
    if (entity.poiKind === 'corrupt-obelisk' && tier >= 4) {
      const r = scaledInspectLoot({ rp: 6 }, profile);
      return { title: currentTitle ?? entity.name ?? '腐化方尖碑', detail: `方尖碑释放蚀雾，周期孵化守卫。击毁后净化周围 6 米，并获得 ${r.salvage} 残骸材料。${entity.defeated ? ' · 已完成' : ''}` };
    }
    if (entity.poiKind === 'puzzle-stash' && tier >= 4) {
      const r = scaledInspectLoot({ rp: 8, salvage: 12 }, profile);
      return { title: currentTitle ?? entity.name ?? '机关藏宝坪', detail: `重盾卫与织法者看守着噬法挑战箱。借助棱镜或法术破甲开箱，可获${r.salvage} 残骸材料及圣物抉择。${entity.claimed ? ' · 已完成' : ''}` };
    }
    if (entity.kind === 'crate' && entity.challengeChest && tier >= 4 && entity.chestState !== 'claimed') {
      const r = scaledInspectLoot({ rp: 8, salvage: 12 }, profile);
      return { title: '噬法挑战箱', detail: `用法术破甲开箱，获得${r.salvage} 残骸材料与一次战术圣物选择。` };
    }
    const hpPrefix = Number.isFinite(entity.hp) && Number.isFinite(entity.maxHp) ? `生命 ${Math.ceil(entity.hp)} / ${entity.maxHp}\n` : '';
    switch (entity.kind) {
      case 'lightning-rod':
        return { title: '导雷桩 · 语义机关', detail: entity.active ? '已充能激活 · 闸门已开启' : `${hpPrefix}用雷系法术击中带蓝紫尖端的桩柱，开启对应闸门。` };
      case 'shadow-core':
        return { title: '紫晶暗影核心 · 机关目标', detail: entity.hp <= 0 ? '核心已击破 · 铁栅已开启' : `${hpPrefix}立于封锁铁栅门前，用暗影法术穿障击破核心即可开门。` };
      case 'trial-stele':
        return { title: '试炼石碑 · 秘典供给', detail: touch ? '靠近点击「交互」借用或切换当前试炼制式秘典（点击「秘典」施放，离场自动归还）。' : '靠近按 F 借用或切换当前试炼制式秘典（按 V 施放，离场自动归还）。' };
      case 'bridge-gate':
        return { title: entity.name || '封锁闸门', detail: entity.unlocked || entity.active ? '闸门已开启' : entity.manualOpen ? (touch ? '靠近点击「交互」手动开启闸门。' : '靠近按 F 手动开启闸门。') : '满足所在区域的机关条件后自动开启。' };
      case 'amethyst-column':
        return { title: '天然紫晶柱 · 生态奇观', detail: `${hpPrefix}友方直线飞弹命中后可折射分裂为两束弹体；承受过多冲击后会碎裂。` };
      case 'leaf-wall':
        return { title: '枯藤叶障 · 生态路障', detail: entity.hp <= 0 ? '叶障已焚毁' : `${hpPrefix}阻挡前路与视野；用炽焰法术可引燃并烧穿整片叶障。` };
      case 'bounce-cap':
        return { title: '弹跳菌盖 · 生态奇观', detail: entity.cooldownUntil > (snapshot?.time ?? 0) ? '充能冷却中…' : '踏上菌盖可弹起并获得 12 点护盾。' };
      case 'dew-orb':
        return { title: '净雾露珠 · 生态奇观', detail: entity.cooldownUntil > (snapshot?.time ?? 0) ? '露珠凝结中…' : '靠近汲取可回复 20 魔力并降低 25 点蚀雾侵蚀。' };
      case 'autumn-slipstream':
        return { title: '顺风秋流 · 生态奇观', detail: '踏入顺风流带后移动速度提升，并加快闪避充能恢复。' };
      default:
        return null;
    }
  }

  let lastPatchedTipTitle = null, lastPatchedTipDetail = null, nextInspectPatchAt = 0;
  function patchInspectTooltip(now = 0) {
    const tip = get('inspectTooltip');
    if (!tip || tip.hidden || !currentSnapshot?.world || !scene.inspectAt) return;
    const ptr = pointerPos;
    if (!ptr) return;
    const heading = tip.children?.[0], body = tip.children?.[1];
    if (!heading || !body) return;
    const rawChanged = heading.textContent !== lastPatchedTipTitle || body.textContent !== lastPatchedTipDetail;
    if (!rawChanged && now > 0 && now < nextInspectPatchAt) return;
    nextInspectPatchAt = now + 65;
    const entity = scene.inspectAt(ptr.x, ptr.y);
    const patched = overrideInspectCard(entity, currentSnapshot, heading.textContent, body.textContent);
    if (patched) {
      if (heading.textContent !== patched.title) heading.textContent = patched.title;
      if (body.textContent !== patched.detail) body.textContent = patched.detail;
    }
    lastPatchedTipTitle = heading.textContent;
    lastPatchedTipDetail = body.textContent;
  }

  function sync(snapshot) {
    if (disposed) return;
    simulationStatus.sync(snapshot);
    if (!snapshot) return;
    const nextScope = combatScope(snapshot);
    if (inputScope !== nextScope || currentSnapshot?.movement?.epoch !== snapshot.movement?.epoch) {
      inputScope = nextScope;
      clearPhysicalHolds();
      clearInput?.();
      meleeNextReadyAt = meleeComboUntilMs = meleeComboStep = 0;
      meleeLastTriggeredMs = -Infinity;
      handledFirstSlashAnim = null;
      lastLocalCastBySlot.clear();
      lastPredictedDashUntil = snapshot.world?.dashUntil;
      lastLocalDashMs = lastLocalHitMs = lastLocalInteractMs = -Infinity;
    }
    currentSnapshot = snapshot;
    enableHeldMelee(snapshot.world,true);
    syncBoss(snapshot);
    syncRangeBanner(snapshot);
    syncEncounterNotices(snapshot);
    syncArchive(snapshot);
    syncAbyssFloor(snapshot);
    syncBoons(snapshot);
    syncOverclock(snapshot.profile);
    syncWeaponDetails(snapshot);
    syncCompanions(snapshot);
    guide.sync(snapshot);
    hudLayout.sync(snapshot);
    syncFocusBadge();
    patchLegacyAppCopy(snapshot);
    syncSessionVipVisibility();
    syncAbyssBuffs(snapshot);
    trackTierProgression(snapshot);
    syncEndgameHud(snapshot);
    tutorial.sync(snapshot);
    if (snapshot.location === 'world') {
      queueMicrotask(() => {
        if (disposed) return;
        guide.syncSlots?.(currentSnapshot);
        hudLayout.syncSlots?.(currentSnapshot);
        syncFocusBadge();
        patchLegacyAppCopy(currentSnapshot);
        tutorial?.refresh?.();
      });
    } else {
      queueMicrotask(() => {
        if (disposed) return;
        patchLegacyAppCopy(currentSnapshot);
        tutorial?.refresh?.();
      });
    }
    audio.syncState(snapshot);
    audio.syncEvents(snapshot);
    previewDirty = terrainDirty = true;
    // app.update finishes its HUD visibility and original minimap after scene.update.
    if (snapshot.location === 'world') syncPreviews();
  }

  function handleClick(event) {
    const target = event.target;
    if (target?.closest?.('#activateButton') || target?.id === 'activateButton') {
      tryPredictLocalInteract(currentSnapshot ?? getState?.());
    }
    const tab = target?.closest?.('[data-hub-tab]') ?? (target?.dataset?.hubTab ? target : null);
    if (tab) {
      audio.playUiTone('tab');
      if (tab.dataset?.hubTab === 'workshop' && !switchingToLibrary) setWorkshopView('create');
      else if (tab.dataset?.hubTab && tab.dataset.hubTab !== 'workshop') hubLibraryBtn?.classList?.toggle?.('active', false);
    }
    const compass = get('spellCompass');
    if (event.composedPath?.().includes(compass) || target?.closest?.('#spellCompass')) previewDirty = true;
    queueMicrotask(() => {
      if (disposed) return;
      if (currentSnapshot) patchLegacyAppCopy(currentSnapshot);
      tutorial?.refresh?.();
    });
  }
  function handleResearchInput() {
    tutorial?.refresh?.();
  }
  function handleChange(event) {
    if (event.target?.id === 'researchBase') previewDirty = true;
    if (event.target?.id === 'researchMode') queueMicrotask(() => currentSnapshot && patchLegacyAppCopy(currentSnapshot));
  }
  let activeHold = null;
  function clearBorrowedHold() {
    if (!activeHold) return;
    clearTimeout(activeHold.timer);
    clearTimeout(activeHold.readyTimer);
    activeHold = null;
    const btn = get('borrowedSkillButton');
    btn?.classList?.toggle?.('is-charging', false);
    btn?.classList?.toggle?.('is-overcharged-ready', false);
  }
  function handlePointerMove(event) {
    pointerPos = { x: event.clientX, y: event.clientY };
  }
  function absorbFirstLocalSlash(snap) {
    const anim = scene.heroSlashAnim;
    if (!anim || !anim.isLocal || anim === handledFirstSlashAnim) return;
    handledFirstSlashAnim = anim;
    const now = performance.now();
    meleeLastTriggeredMs = now;
    meleeComboStep = anim.spec?.combo || 1;
    meleeComboUntilMs = now + 1250;
    meleeNextReadyAt = now + meleeCooldownMs(snap);
    audio.playLocalSlash?.(meleeComboStep);
    triggerLocalMeleeHits(snap, anim.spec);
  }
  function handleCanvasCapturePointerDown(event) {
    if (!isEventModalOpen() && !isChoiceModalOpen()) return;
    event.preventDefault?.();
    event.stopImmediatePropagation?.();
  }
  function handleCanvasPointerDown(event) {
    const snap = currentSnapshot ?? getState?.();
    if (event.button !== 0 || !snap || snap.location !== 'world' || !snap.world || snap.world.paused || snap.world.tacticalPaused || blocksCombat() || snap.combat?.defeated) return;
    pointerPos = { x: event.clientX, y: event.clientY };
    meleePointerId = event.pointerId;
    meleeHold = true;
    meleeDashPaused = false;
    absorbFirstLocalSlash(snap);
    queueMicrotask(() => { if (meleeHold && currentSnapshot === snap) absorbFirstLocalSlash(snap); });
    scheduleMeleeHoldTick();
  }
  function handleVisibilityChange() {
    if (doc?.hidden) clearPhysicalHolds();
  }
  function clearPhysicalHolds(){
    stopMeleeHold();slotKeyStarts.clear();buttonChargeStarts.clear();clearBorrowedHold();guide.cancelHold?.();
  }
  function castInRange(overcharged = false) {
    const snap = currentSnapshot ?? getState?.();
    if (!snap || snap.location !== 'world' || snap.mission?.kind !== 'range'
        || !snap.world || snap.world.paused || snap.world.tacticalPaused || blocksCombat()) return;
    tryPredictLocalCast('q', overcharged);
    const target = (pointerPos && scene.ground?.(pointerPos.x, pointerPos.y))
      || { x: 16, y: 13, z: 0, surfaceId: 'terrain' };
    void perform('cast', { slot: 'q', target, overcharged });
  }
  function handleMagicPointerDown(event) {
    if (isEventModalOpen() || isChoiceModalOpen()) {
      event.preventDefault?.();
      event.stopImmediatePropagation?.();
      return;
    }
    const btn = event.target?.closest?.('button[id$="Skill"]');
    if (!btn || event.button !== 0) return;
    const slot = btn.id.replace(/Skill$/, '');
    const range = slot === 'q' && currentSnapshot?.mission?.kind === 'range';
    buttonChargeStarts.set(event.pointerId, { slot, range, start: performance.now() });
    if (range) {
      event.preventDefault?.();
      event.stopImmediatePropagation?.();
    }
  }
  function handleMagicPointerUp(event) {
    const hold = buttonChargeStarts.get(event.pointerId);
    buttonChargeStarts.delete(event.pointerId);
    const slot = event.target?.closest?.('button[id$="Skill"]')?.id?.replace(/Skill$/, '');
    const range = slot === 'q' && currentSnapshot?.mission?.kind === 'range';
    if (range || isEventModalOpen() || isChoiceModalOpen()) {
      event.preventDefault?.();
      event.stopImmediatePropagation?.();
    }
    if (!hold || hold.slot !== slot || event.button !== 0 || blocksCombat() || currentSnapshot?.world?.tacticalPaused) return;
    const overcharged = performance.now() - hold.start >= 550;
    if (hold.range && range) castInRange(overcharged);
    else if (!hold.range) tryPredictLocalCast(slot, overcharged);
  }
  /** 按钮外释放或取消只丢弃该指针的起点，其他手指仍可独立蓄力。 */
  function releasePointer(event) {
    buttonChargeStarts.delete(event?.pointerId);
    if (event?.pointerId === meleePointerId) stopMeleeHold();
  }
  function handleMagicClick(event) {
    if (isEventModalOpen() || isChoiceModalOpen()) {
      event.preventDefault?.();
      event.stopImmediatePropagation?.();
      return;
    }
    const slot = event.target?.closest?.('button[id$="Skill"]')?.id?.replace(/Skill$/, '');
    if (slot === 'q' && currentSnapshot?.location === 'world' && currentSnapshot?.mission?.kind === 'range') {
      event.preventDefault?.();
      event.stopImmediatePropagation?.();
      if (event.detail === 0 && !currentSnapshot?.world?.tacticalPaused) castInRange(false);
      return;
    }
    if (event.detail !== 0) return;
    if (slot && !currentSnapshot?.world?.tacticalPaused) {
      tryPredictLocalCast(slot, false);
    }
  }
  function handleImportShare(event) {
    const { code, spell } = event?.detail || {};
    const rawCode = typeof code === 'string' && code.trim() ? code.trim() : null;
    const payload = rawCode ? { code: rawCode } : (spell ? { spell } : null);
    if (!payload) return;
    const status = get('shareCodeStatus');
    const bytes = new TextEncoder().encode(JSON.stringify(payload)).length;
    if (bytes > 32768) {
      if (status) status.textContent = '分享码内容超过 32768 字节上限';
      showWorkshopToast('⚠ 分享码内容过长');
      return;
    }
    void perform('spell-share', payload).then(ok => {
      if (!ok) {
        if (status) status.textContent = '分享码导入失败，请检查内容后重试';
        return;
      }
      audio.playUiTone('confirm');
      const name = spell?.name || '分享法术';
      if (status) status.textContent = `已导入「${name}」至魔法库`;
      showWorkshopToast(`✓ 已导入「${name}」至魔法库`);
    });
  }
  function handleExportShare() {
    audio.playUiTone('tab');
  }
  function handleEnterRange(event) {
    const detail = event?.detail || {};
    const mode = detail.mode === 'equipped' ? 'equipped' : null;
    const isCodexInline = detail.mode === 'codex' || detail.inline === true;
    const skill = detail.spell || detail.skill;
    if (!mode && !skill?.id && !skill?.source) return;
    if (currentSnapshot?.location === 'world' && currentSnapshot?.mission?.kind !== 'range') {
      showWorkshopToast('请先返回据点后再进入法术靶场');
      return;
    }
    const closeOverlayBtn = get('closeWorldWorkshop');
    if (closeOverlayBtn && !closeOverlayBtn.hidden) closeOverlayBtn.click?.();
    clearInput?.();
    const payload = mode === 'equipped'
      ? { mode: 'equipped' }
      : (isCodexInline && skill.source ? { spell: skill } : (skill.id ? { skillId: skill.id } : { spell: skill }));
    void perform('trial-range', payload).then(ok => {
      if (ok && !disposed) {
        showWorkshopToast(isCodexInline ? `正在靶场试玩「${skill.name}」（未覆盖装备槽）` : '已进入法术靶场');
        audio.playUiTone('confirm');
        get('worldCanvas')?.focus?.({ preventScroll: true });
      }
    });
  }
  function handleCollectCodex(event) {
    const { spell, equipSlot } = event?.detail || {};
    if (!spell?.source) return;
    void perform('spell-share', { spell }).then(async ok => {
      if (!ok || disposed) return;
      audio.playUiTone('confirm');
      const targetId = currentSnapshot?.library?.find(s => s.source === spell.source && s.name === spell.name)?.id;
      if (equipSlot && targetId) {
        await perform('equip', { id: targetId, slot: equipSlot });
        showWorkshopToast(`✓ 已收藏并装配「${spell.name}」至 ${equipSlot.toUpperCase()} 槽`);
      } else {
        showWorkshopToast(`✓ 已收藏「${spell.name}」至本地法术库`);
      }
    });
  }
  function keyboardModal() {
    if (hasOpenDialog()) return null;
    if (!overlay.hidden) return overlay;
    if (!tierUpgradeOverlay.hidden) return tierUpgradeOverlay;
    if (!isModalOpen?.() && isEventModalOpen() && buffOverlay.hidden) return get('v45EndgameHud')?.querySelector?.('.v45-eg-event');
    return null;
  }
  function handleCaptureKeyDown(event) {
    // V6 Esc 严格单层消费防穿透：工坊内子浮层 -> 关闭世界工坊(结算 pausedByWorkshop) -> 下层弹窗。
    const campPanel = get('campPanel');
    const inWorldWorkshop = Boolean(campPanel && !campPanel.hidden && campPanel.classList?.contains?.('world-workshop-mode'));
    if (event.code === 'Escape' && !event.repeat && inWorldWorkshop) {
      if (hasOpenDialog()) return;
      const openSubOverlay = doc.querySelector?.('#spellCardDialog[open], #feedbackDialog[open], .share-card-modal:not([hidden]), .feedback-modal:not([hidden])');
      if (openSubOverlay) {
        event.preventDefault?.();
        event.stopImmediatePropagation?.();
        const closeBtn = openSubOverlay.querySelector?.('button[aria-label*="关"], .close-btn, [data-close]');
        if (closeBtn?.click) closeBtn.click();
        else if (typeof openSubOverlay.close === 'function') openSubOverlay.close();
        else openSubOverlay.hidden = true;
        return;
      }
      const openDetails = [...(get('hubWorkshop')?.querySelectorAll?.('details.magic-more-menu[open], details.lineage-history-drawer[open], #workshopGuide[open]') || [])];
      if (openDetails.length) {
        event.preventDefault?.();
        event.stopImmediatePropagation?.();
        openDetails.at(-1).open = false;
        return;
      }
      event.preventDefault?.();
      event.stopImmediatePropagation?.();
      if (typeof globalThis.__ashwoodCloseWorldWorkshop === 'function') globalThis.__ashwoodCloseWorldWorkshop();
      else get('closeWorldWorkshop')?.click?.();
      return;
    }
    const topModal = keyboardModal();
    if (!topModal && /INPUT|TEXTAREA|SELECT/.test(event.target?.tagName || '')) return;
    if (topModal && event.code === 'Escape' && !event.repeat) {
      if (!overlay.hidden) {
        event.preventDefault?.();
        event.stopImmediatePropagation?.();
        defer?.click?.();
        return;
      }
      if (!tierUpgradeOverlay.hidden) {
        event.preventDefault?.();
        event.stopImmediatePropagation?.();
        dismissTierPopup();
        return;
      }
      if (isEventModalOpen()) {
        event.preventDefault?.();
        event.stopImmediatePropagation?.();
        get('v45EndgameHud')?.querySelector?.('.v45-eg-event')?.querySelector?.('.v45-eg-close')?.click?.();
        return;
      }
    }
    if (topModal) {
      if (event.code === 'Tab' || event.code === 'Space' || event.code === 'Enter') {
        event.preventDefault?.();
        event.stopImmediatePropagation?.();
        const buttons = [...(topModal.querySelectorAll?.('button') ?? [])].filter(btn => !btn.disabled && !btn.hidden);
        const index = buttons.indexOf(doc.activeElement);
        if (event.code === 'Tab') {
          const next = index < 0 ? 0 : (index + (event.shiftKey ? -1 : 1) + buttons.length) % buttons.length;
          buttons[next]?.focus?.({ preventScroll: true });
        } else if (!event.repeat && index >= 0) buttons[index].click?.();
        return;
      }
      if (/^(?:Key[WASDQEVFMTGRHC]|Arrow(?:Up|Down|Left|Right)|Digit[1-4]|Shift(?:Left|Right)|Escape)$/.test(event.code)) event.preventDefault?.();
      event.stopImmediatePropagation?.();
      return;
    }
    if ((event.code === 'KeyQ' || (event.code === 'Space' && event.target?.id === 'qSkill'))
        && currentSnapshot?.location === 'world' && currentSnapshot?.mission?.kind === 'range') {
      if (currentSnapshot?.world?.paused || currentSnapshot?.world?.tacticalPaused || isModalOpen?.()) return;
      event.preventDefault?.();
      event.stopImmediatePropagation?.();
      if (event.code === 'Space') {
        if (!event.repeat) castInRange(false);
        return;
      }
      if (!event.repeat) slotKeyStarts.set('range-KeyQ', performance.now());
      return;
    }
  }
  function handleCaptureKeyUp(event) {
    if (keyboardModal()) {
      event.stopImmediatePropagation?.();
      return;
    }
    if (event.code !== 'KeyQ' || !slotKeyStarts.has('range-KeyQ')) return;
    event.preventDefault?.();
    event.stopImmediatePropagation?.();
    const started = slotKeyStarts.get('range-KeyQ');
    slotKeyStarts.delete('range-KeyQ');
    if (currentSnapshot?.location === 'world' && currentSnapshot?.mission?.kind === 'range'
        && !currentSnapshot?.world?.paused && !currentSnapshot?.world?.tacticalPaused
        && !isEventModalOpen() && !isModalOpen?.()) {
      castInRange(performance.now() - started >= 550);
    }
  }
  function handleKeyDown(event) {
    if (event.repeat || /INPUT|TEXTAREA|SELECT/.test(event.target?.tagName || '')) return;
    if (event.code === 'Escape') {
      if (!overlay.hidden) { event.preventDefault?.(); defer?.click?.(); return; }
      if (!tierUpgradeOverlay.hidden) { event.preventDefault?.(); dismissTierPopup(); return; }
      if (isEventModalOpen()) {
        event.preventDefault?.();
        get('v45EndgameHud')?.querySelector?.('.v45-eg-event')?.querySelector?.('.v45-eg-close')?.click?.();
        return;
      }
    }
    const snap = currentSnapshot ?? getState?.();
    if (event.code === 'Tab' && snap?.location === 'world' && !isEventModalOpen() && !isModalOpen?.() && hudLayout.handleKeyDown(event)) return;
    if (!snap || snap.location !== 'world' || !snap.world || snap.world.paused || snap.world.tacticalPaused || blocksCombat()) return;
    if (event.code === 'Space') {
      tryPredictLocalDash(snap);
      if (meleeHold) {
        meleeDashPaused = true;
        meleeDashUntilMs = performance.now() + 190;
      }
      meleeNextReadyAt = 0;
      meleeComboUntilMs = Math.max(meleeComboUntilMs, performance.now() + 1450);
      return;
    }
    if (event.code === 'KeyF' && !event.target?.isContentEditable) {
      tryPredictLocalInteract(snap);
      return;
    }
    if (SLOT_KEY_CODES[event.code]) {
      slotKeyStarts.set(event.code, performance.now());
      return;
    }
    if (event.code !== 'KeyV') return;
    const borrowed = snap.combat?.player?.borrowed;
    if (!borrowed?.skill || !(borrowed.until == null || borrowed.until > (snap.time ?? 0))) return;
    event.preventDefault?.();
    clearBorrowedHold();
    const btn = get('borrowedSkillButton');
    activeHold = {
      start: performance.now(),
      timer: setTimeout(() => { showEvent?.('星图共鸣充能中…'); btn?.classList?.toggle?.('is-charging', true); }, 120),
      readyTimer: setTimeout(() => {
        showEvent?.('✦ 借用秘典过载就绪！松开 V 施放');
        btn?.classList?.toggle?.('is-charging', false);
        btn?.classList?.toggle?.('is-overcharged-ready', true);
      }, 550),
    };
  }
  function handleKeyUp(event) {
    if (SLOT_KEY_CODES[event.code] && slotKeyStarts.has(event.code)) {
      const started = slotKeyStarts.get(event.code);
      slotKeyStarts.delete(event.code);
      if (!currentSnapshot?.world?.tacticalPaused) {
        tryPredictLocalCast(SLOT_KEY_CODES[event.code], performance.now() - started >= 550);
      }
      return;
    }
    if (event.code !== 'KeyV' || !activeHold) return;
    const overcharged = performance.now() - activeHold.start >= 550;
    clearBorrowedHold();
    if (!currentSnapshot?.world?.tacticalPaused) castBorrowed(overcharged);
  }
  const worldCanvas = get('worldCanvas');
  const researchRequest = get('researchRequest');
  const handleMobileAttackHold = event => {
    const detail = event?.detail;
    if (!detail?.active) {
      if (mobileTargetResolver) stopMeleeHold();
      return;
    }
    const snap = currentSnapshot ?? getState?.();
    if (!snap || snap.location !== 'world' || !snap.world || snap.world.paused || snap.world.tacticalPaused || blocksCombat() || snap.combat?.defeated) return;
    mobileTargetResolver = typeof detail.resolveTarget === 'function' ? detail.resolveTarget : null;
    meleeHold = true;
    meleeDashPaused = false;
    const now = performance.now();
    meleeLastTriggeredMs = now;
    meleeComboStep = ((snap.combat?.player?.comboUntil ?? 0) > (snap.time ?? 0) ? (snap.combat?.player?.comboStep || 0) : 0) % 3 + 1;
    meleeComboUntilMs = now + 1250;
    meleeNextReadyAt = now + meleeCooldownMs(snap);
    scheduleMeleeHoldTick();
  };
  const handleMobileDash = event => {
    if (!event?.detail?.holding && !meleeHold) return;
    meleeDashPaused = true;
    meleeDashUntilMs = performance.now() + 190;
    meleeNextReadyAt = 0;
    meleeComboUntilMs = Math.max(meleeComboUntilMs, performance.now() + 1450);
  };
  const handleSkipTrialsRequest = () => {
    const snap = currentSnapshot ?? getState?.();
    const needsUnlock = !snap?.profile || (snap.profile.tier ?? 0) < 3 || !snap.profile.sparkAwakened || !snap.profile.windAwakened
      || ['T1', 'T2', 'T3', 'T4', 'T5'].some(id => !snap.profile.trials?.[id]?.cleared);
    if (!needsUnlock) {
      tutorial?.skip?.();
      showEvent?.('当前已解锁全部教学与玩法。');
      return;
    }
    openSkipTrialsModal({
      completeSkip: () => tutorial?.skip?.(),
      dismissOnly: () => tutorial?.skip?.(),
    }, false);
  };
  let skipDialog = null;
  function openSkipTrialsModal(callbacks, showDismissOption = true) {
    if (!doc?.body || typeof doc.createElement !== 'function') {
      callbacks?.dismissOnly?.();
      return;
    }
    if (!skipDialog) {
      skipDialog = doc.createElement('dialog');
      skipDialog.id = 'skipTrialsDialog';
      skipDialog.className = 'v4-skip-dialog';
      const title = doc.createElement('h3');
      title.textContent = '跳过教学 · 解锁全部玩法';
      const body = doc.createElement('p');
      body.textContent = '一键完成 T1–T5 试炼，立刻开放法术工坊全模式、Q/E 法术槽、随机区域行动、深渊螺旋与持久世界。';
      const actions = doc.createElement('div');
      actions.className = 'v4-skip-actions';
      const confirmBtn = doc.createElement('button');
      confirmBtn.type = 'button';
      confirmBtn.id = 'skipTrialsConfirmBtn';
      confirmBtn.className = 'primary';
      confirmBtn.textContent = '一键解锁全部玩法';
      const dismissBtn = doc.createElement('button');
      dismissBtn.type = 'button';
      dismissBtn.id = 'skipTrialsDismissBtn';
      dismissBtn.textContent = '仅隐藏引导';
      const cancelBtn = doc.createElement('button');
      cancelBtn.type = 'button';
      cancelBtn.id = 'skipTrialsCancelBtn';
      cancelBtn.textContent = '取消';
      actions.append(confirmBtn, dismissBtn, cancelBtn);
      skipDialog.append(title, body, actions);
      doc.body.append(skipDialog);
      cancelBtn.onclick = () => skipDialog.close?.();
      confirmBtn.onclick = () => {
        skipDialog.close?.();
        skipDialog._cb?.completeSkip?.();
        void perform('skip-trials', { returnCamp: true }).then(() => {
          showEvent?.('已跳过教学试炼，开放全部玩法与魔法槽位。');
        });
      };
      dismissBtn.onclick = () => {
        skipDialog.close?.();
        skipDialog._cb?.dismissOnly?.();
      };
    }
    skipDialog._cb = callbacks;
    const dismissBtn = skipDialog.querySelector?.('#skipTrialsDismissBtn');
    if (dismissBtn) dismissBtn.hidden = !showDismissOption;
    if (typeof skipDialog.showModal === 'function') skipDialog.showModal();
    else skipDialog.setAttribute?.('open', '');
  }
  tutorial = mountOnboardingTutorial({
    doc, worldTop: top, isWorkshopVisible, showWorkshopToast,
    onSkipRequest: callbacks => openSkipTrialsModal(callbacks, true),
    // 原 HUD 会在本次更新末尾刷新战斗消息，教学收尾提示随后显示。
    showEvent: message => queueMicrotask(() => showEvent?.(message)),
    readAxes: () => worldCanvas?.readMovementAxes?.(),
    isBlocked: () => !tierUpgradeOverlay.hidden || !overlay.hidden || !buffOverlay.hidden
      || Boolean(currentSnapshot?.location === 'world' && currentSnapshot?.mission?.kind === 'range')
      || Boolean((isModalOpen?.() && !isWorkshopVisible?.()) || hasOpenDialog()),
  });
  const handleTouchNoticeDodge = () => positionTouchCapturedOffer();
  const magicBar = get('magicBar');
  doc.addEventListener?.('click', handleClick);
  doc.addEventListener?.('change', handleChange);
  doc.addEventListener?.('ashwood:touch-layout-changed', handleTouchNoticeDodge);
  win?.addEventListener?.('resize', handleTouchNoticeDodge);
  win?.addEventListener?.('orientationchange', handleTouchNoticeDodge);
  researchRequest?.addEventListener?.('input', handleResearchInput);
  doc.addEventListener?.('pointermove', handlePointerMove);
  doc.addEventListener?.('keydown', handleCaptureKeyDown, true);
  doc.addEventListener?.('keyup', handleCaptureKeyUp, true);
  doc.addEventListener?.('keydown', handleKeyDown);
  doc.addEventListener?.('ashwood:workshop-import-share', handleImportShare);
  doc.addEventListener?.('ashwood:workshop-export-share', handleExportShare);
  doc.addEventListener?.('ashwood:workshop-enter-range', handleEnterRange);
  doc.addEventListener?.('ashwood:workshop-collect-codex', handleCollectCodex);
  doc.addEventListener?.('ashwood:mobile-attack-hold', handleMobileAttackHold);
  doc.addEventListener?.('ashwood:mobile-dash', handleMobileDash);
  doc.addEventListener?.('ashwood:skip-trials-request', handleSkipTrialsRequest);
  doc.addEventListener?.('keyup', handleKeyUp);
  doc.addEventListener?.('visibilitychange', handleVisibilityChange);
  worldCanvas?.addEventListener?.('pointerdown', handleCanvasCapturePointerDown, true);
  worldCanvas?.addEventListener?.('pointerdown', handleCanvasPointerDown);
  win?.addEventListener?.('pointerup', releasePointer);
  win?.addEventListener?.('pointercancel', releasePointer);
  win?.addEventListener?.('blur', clearPhysicalHolds);
  magicBar?.addEventListener?.('pointerdown', handleMagicPointerDown, true);
  magicBar?.addEventListener?.('pointerup', handleMagicPointerUp, true);
  magicBar?.addEventListener?.('click', handleMagicClick, true);
  const resize = typeof ResizeObserver === 'function' ? new ResizeObserver(() => { previewDirty = true; }) : null;
  for (const id of ['hubDioramaViewport', 'workshopPreviewViewport']) {
    const node = get(id);
    if (node) resize?.observe(node);
  }

  const originalUpdate = scene.update, originalRender = scene.render, originalDispose = scene.dispose;
  function disposeScene(...args) {
    let result;
    try { client.dispose(); }
    finally { result = originalDispose?.apply(this, args); }
    return result;
  }
  const update = function (snapshot, ...args) {
    const result = originalUpdate?.call(this, snapshot, ...args);
    sync(snapshot);
    return result;
  };
  const render = function (...args) {
    stepPredictedHoldAttack();
    syncPreviews();
    if (currentSnapshot?.location === 'world') {
      guide.syncSlots?.(currentSnapshot);
      hudLayout.syncSlots?.(currentSnapshot);
      syncEncounterNotices(currentSnapshot);
      syncFocusBadge();
    }
    if (choiceKey) syncChoiceVisibility();
    if (currentSnapshot?.location === 'world' && currentSnapshot?.mission?.pendingEvent
        && isEndgameEventDeferred() !== lastEndgameEventDeferred) {
      syncEndgameHud(currentSnapshot);
    }
    tutorial.visibility();
    if (terrainDirty) {
      terrainDirty = false;
      minimap.renderTerrain(currentSnapshot);
    }
    const result = originalRender?.apply(this, args);
    if (currentSnapshot?.location === 'world') {
      hpBars.sync(performance.now(), currentSnapshot);
      patchInspectTooltip(Number.isFinite(args[0]) ? args[0] : 0);
    } else hpBars.clear();
    return result;
  };
  scene.update = update;
  scene.render = render;
  sync(getState?.());
  syncSessionVipVisibility();
  syncPreviews();

  const client = {
    sync,
    dispose() {
      if (disposed) return;
      disposed = true;
      if (win?.__ashwoodAudioUnlock === unlockAudio) delete win.__ashwoodAudioUnlock;
      if (win?.__ashwoodBootAudioUnlock === unlockAudio) delete win.__ashwoodBootAudioUnlock;
      if (scene.dispose === disposeScene) scene.dispose = originalDispose;
      scene.onShieldBreak = previousShieldBreak;
      simulationStatus.dispose();
      enableHeldMelee(currentSnapshot?.world,false);
      if (scene.update === update) scene.update = originalUpdate;
      if (scene.render === render) scene.render = originalRender;
      doc.removeEventListener('click', handleClick);
      doc.removeEventListener('change', handleChange);
      researchRequest?.removeEventListener?.('input', handleResearchInput);
      doc.removeEventListener?.('pointermove', handlePointerMove);
      doc.removeEventListener?.('keydown', handleCaptureKeyDown, true);
      doc.removeEventListener?.('keyup', handleCaptureKeyUp, true);
      doc.removeEventListener?.('keydown', handleKeyDown);
      doc.removeEventListener?.('ashwood:workshop-import-share', handleImportShare);
      doc.removeEventListener?.('ashwood:workshop-export-share', handleExportShare);
      doc.removeEventListener?.('ashwood:workshop-enter-range', handleEnterRange);
      doc.removeEventListener?.('ashwood:workshop-collect-codex', handleCollectCodex);
  doc.removeEventListener?.('ashwood:mobile-attack-hold', handleMobileAttackHold);
  doc.removeEventListener?.('ashwood:mobile-dash', handleMobileDash);
  doc.removeEventListener?.('ashwood:skip-trials-request', handleSkipTrialsRequest);
  skipDialog?.remove?.();
      doc.removeEventListener?.('keyup', handleKeyUp);
      doc.removeEventListener?.('visibilitychange', handleVisibilityChange);
      doc.removeEventListener?.('ashwood:touch-layout-changed', handleTouchNoticeDodge);
      win?.removeEventListener?.('resize', handleTouchNoticeDodge);
      win?.removeEventListener?.('orientationchange', handleTouchNoticeDodge);
      worldCanvas?.removeEventListener?.('pointerdown', handleCanvasCapturePointerDown, true);
      worldCanvas?.removeEventListener?.('pointerdown', handleCanvasPointerDown);
      win?.removeEventListener?.('pointerup', releasePointer);
      win?.removeEventListener?.('pointercancel', releasePointer);
      win?.removeEventListener?.('blur', clearPhysicalHolds);
      magicBar?.removeEventListener?.('pointerdown', handleMagicPointerDown, true);
      magicBar?.removeEventListener?.('pointerup', handleMagicPointerUp, true);
      magicBar?.removeEventListener?.('click', handleMagicClick, true);
      clearPhysicalHolds();
      resize?.disconnect();
      buffResize?.disconnect();
      buffToggle.remove();
      buffOverlay.remove();
      restoreWorkshopLayout();
      endgameHud.dispose();
      disposeModelControls?.();
      hpBars.dispose();
      hudLayout.dispose();
      audio.dispose();
      minimap.dispose();
      guide.dispose();
      tutorial.dispose();
      workshop.dispose();
      diorama.dispose();
      if (raidBox) raidBox.hidden = raidWasHidden;
      if (raidDescription) raidDescription.textContent = originalRaidDescription;
      sessionObserver?.disconnect();
      if (sessionVipForm) sessionVipForm.hidden = vipFormWasHidden;
      for (const node of [top, rangeBanner, ambushBanner, heavyHitTip, capturedOfferBar, archive, floorTag, tierFourNotice, overclockSection, rerollBtn, overlay, toggle, tierUpgradeOverlay, weaponGuide, companionPanel, environment]) node.remove();
    },
  };
  scene.dispose = disposeScene;
  if (win) {
    win.__ashwoodAudioUnlock = unlockAudio;
    win.__ashwoodBootAudioUnlock = unlockAudio;
  }
  return client;
}
