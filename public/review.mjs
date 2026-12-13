import * as THREE from './vendor/three/three.module.js';
import { ELEMENT_PROFILES } from './vfx/vfx-palette.mjs';
import { createVfxEngine } from './vfx/vfx-manager.mjs';

// 纯导出格式化函数与服务端保持相同规则，静态预览不依赖后端模块。

const list = value => Array.isArray(value) ? value : [];
const pick = (value, keys) => Object.fromEntries(keys.filter(key => value?.[key] !== undefined).map(key => [key, value[key]]));
const number = value => Number.isFinite(Number(value)) ? Math.max(0, Number(value)) : 0;
const sensitive = key => /(?:exporttokens?|apikey|authorization|cookie|ashwoodsid|password|secret|credential|byok|headers?|promptrequest|environment|^env$|accessToken|refreshToken|outputroot|datadir|filename|filepath|directory|privatekey|^token$|sessiontoken|^sid$|^bearer$)/i.test(key.replace(/[^a-z0-9]/gi, ''));

/** 收集凭证值，避免它们以错误文本或源码注释的形式再次出现。 */
function findSecrets(value, secrets = new Set()) {
  if (!value || typeof value !== 'object') return secrets;
  const remember = item => {
    if (typeof item === 'string' && item) secrets.add(item);
    else if (Array.isArray(item)) item.forEach(remember);
    else if (item && typeof item === 'object') Object.values(item).forEach(remember);
  };
  for (const [key, item] of Object.entries(value)) {
    if (sensitive(key)) remember(item);
    else findSecrets(item, secrets);
  }
  return secrets;
}

/** 导出边界再次脱敏；不读取环境变量，也不向调用者返回文件系统错误。 */
function sanitize(value, secrets = findSecrets(value)) {
  if (typeof value === 'string') {
    let text = value;
    for (const secret of [...secrets].sort((a, b) => b.length - a.length)) text = text.split(secret).join('〔已隐去〕');
    return text
      .replace(/(?:exportTokens?|api[_-]?key|ashwood_sid|authorization|password|secret|access[_-]?token)\s*[=:]\s*(?:\[[^\]\r\n]*\]|"[^"\r\n]*"|'[^'\r\n]*'|[^\s,;]+)/gi, '〔凭证已隐去〕')
      .replace(/\bBearer\s+[\w.\-]+|\bsk-[\w-]+/gi, '〔凭证已隐去〕')
      .replace(/(?:[a-z]:[\\/]|\\\\)[^\s"'<>`]+|(?<![\w:])\/(?:[\p{L}\p{N}_.-]+\/)+[\p{L}\p{N}_.\/-]*/giu, '〔路径已隐去〕');
  }
  if (Array.isArray(value)) return value.map(item => sanitize(item, secrets));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value)
    .filter(([key]) => !sensitive(key) && !['__proto__', 'constructor', 'prototype'].includes(key))
    .map(([key, item]) => [sanitize(key, secrets), sanitize(item, secrets)]));
  return value;
}


function normalizeV4(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const label = (value, fallback) => typeof value === 'string' && value.trim() ? value.trim() : fallback;
  const count = value => Number.isFinite(value) ? Math.max(0, Math.trunc(value)) : 0;
  const companionKind = label(raw.companionKind, 'companion');
  const companionNames = { companion: '灰林巡修员', golem: '重装铁卫魔像', raven: '奥术星盘鸦' };
  const abyss = raw.abyss || {};
  const build = abyss.bestBuild;
  return {
    generatorVersion: label(raw.generatorVersion, 'greywood-layers-4'),
    worldKind: label(raw.worldKind, 'camp'),
    companionKind,
    companionName: label(raw.companionName, Object.hasOwn(companionNames, companionKind) ? companionNames[companionKind] : companionNames.companion),
    abyss: {
      runs: count(abyss.runs),
      bestFloor: count(abyss.bestFloor),
      totalFloorsCleared: count(abyss.totalFloorsCleared),
      bestBuild: build && typeof build === 'object' && !Array.isArray(build) ? {
        floor: count(build.floor),
        difficulty: label(build.difficulty, 'standard'),
        weapon: label(build.weapon, 'balanced'),
        boonCount: count(build.boonCount),
        relicCount: count(build.relicCount),
      } : null,
    },
  };
}

function sanitizeBundle(value, secrets) {
  const bundle = sanitize(value, secrets);
  if (bundle && Object.hasOwn(bundle, 'v4')) {
    const v4 = normalizeV4(bundle.v4);
    if (v4) bundle.v4 = v4;
    else delete bundle.v4;
  }
  return bundle;
}

export function exportReviewJson(bundle) { return JSON.stringify(sanitizeBundle(bundle), null, 2); }

const cell = value => (typeof value === 'object' ? JSON.stringify(value) : String(value ?? '—')).replace(/\|/g, '\\|').replace(/[\r\n]+/g, ' ');
const table = (headers, rows) => [headers, headers.map(() => '---'), ...rows].map(row => `| ${row.map(cell).join(' | ')} |`).join('\n');

function v4Rows({ generatorVersion, worldKind, companionName, companionKind, abyss }) {
  const { runs, bestFloor, totalFloorsCleared, bestBuild } = abyss;
  return [
    ['生成器版本 / 模式', `${generatorVersion} / ${worldKind}`],
    ['随行伙伴形态', `${companionName} (${companionKind})`],
    ['深渊探索次数 / 累计通层', `${runs} 次 / ${totalFloorsCleared} 层`],
    ['个人最高突破层数', `${bestFloor} 层`],
    ['最优构筑摘要', bestBuild ? `难度 ${bestBuild.difficulty} · 武器 ${bestBuild.weapon} · 增幅 ${bestBuild.boonCount} 项 · 圣物 ${bestBuild.relicCount} 件` : '—'],
  ];
}

/** 生成中文运行检视报告；源码只呈现证据，绝不执行。 */
export function exportReviewMarkdown(bundle) {
  const b = sanitizeBundle(bundle), s = b.summary || {}, u = b.usage || {};
  const rate = s.researchTotal ? `${(100 * number(s.researchReady) / s.researchTotal).toFixed(1)}%` : '0%';
  const lines = ['# 灰林前哨 · 运行检视报告', '', `生成时间：${b.generatedAt || '—'}`, '', '## 会话概览与 Token 汇总', '',
    table(['任务统计', '数值'], [['研发任务', s.researchTotal || 0], ['已通过 / 失败', `${s.researchReady || 0} / ${s.researchFailed || 0}`], ['研发通过率（全部任务）', rate],
      ['生成归档 / 演化战报', `${s.generatedCount || 0} / ${s.evolutionCount || 0}`], ['AI 配额已用', s.quotaUsed || 0], ['VIP', s.vip ? '是' : '否'],
      ['模型调用', u.totalCalls || 0], ['调用完成 / 失败', `${u.completedCalls || 0} / ${u.failedCalls || 0}`], ['输入 Token', s.inputTokens || 0], ['输出 Token', s.outputTokens || 0], ['总 Token', s.totalTokens || 0]]),
    '', '## 法术研发队列与校验摘要', '', table(['任务', '模式', '状态', '请求', '耗时 ms', '校验摘要'], list(b.researchJobs).map(j => [j.id, j.mode, j.status, j.request, j.elapsedMs, j.candidate?.inspector || j.verification])),
    '', '### 代表性法术源码', ''];
  const candidates = [...list(b.researchJobs).map(j => j.candidate), ...list(b.generated).map(g => g.candidate)].filter(c => c?.source);
  const seen = new Set();
  for (const candidate of candidates) {
    if (seen.has(candidate.source) || seen.size >= 3) continue;
    seen.add(candidate.source);
    const source = candidate.source.split('\n').slice(0, 60).join('\n');
    const fence = '`'.repeat(Math.max(3, ...[...source.matchAll(/`+/g)].map(m => m[0].length + 1)));
    lines.push(`#### ${cell(candidate.name)}`, '', `校验摘要：${cell(candidate.inspector)}`, '', `${fence}js`, source, fence, '');
  }
  if (!seen.size) lines.push('当前会话没有可展示的法术源码。', '');
  lines.push('## 维护站演化 v1 → v2 对比表', '', table(['维护站 stationId', '适应变化 adaptations', 'v1 → v2', '变化摘要 diffSummary', '试演结果'],
    list(b.evolutions).map(e => [e.stationId, e.adaptations, `${e.v1Name || '—'} → ${e.v2Candidate?.name || '—'}`, e.diffSummary, e.trialReport?.passed === true ? '通过' : e.trialReport?.passed === false ? '未通过' : '未记录'])),
  '', '## 模型分级路由与耗时统计', '', table(['厂商 / 模型', '调用', '输入 Token', '输出 Token', '总 Token', '平均耗时 ms'], Object.entries(u.byModel || {}).map(([name, row]) => [name, row.totalCalls, row.inputTokens, row.outputTokens, row.totalTokens, row.totalCalls ? Math.round(row.elapsedMs / row.totalCalls) : 0])),
  '', table(['任务类型', '调用', '总 Token'], Object.entries(u.byTaskKind || {}).map(([kind, row]) => [kind, row.totalCalls, row.totalTokens])),
  '', '### 最近模型调用', '', table(['调用', '任务', '厂商 / 模型', '状态', '耗时 ms', '总 Token', '开始时间'], list(u.recentCalls).map(c => [c.id, c.taskKind || 'ability', `${c.provider || '—'} / ${c.model || '—'}`, c.status, c.elapsedMs, c.usage?.total_tokens, c.startedAt])), '');
  if (b.v4 && typeof b.v4 === 'object') lines.push('## V4 生态、随行伙伴与深渊档案', '', table(['项目', '当前值'], v4Rows(b.v4)), '');
  return lines.join('\n');
}

/** 统计只依赖聚合数据，在 Node 中也可调用。 */
export function summarizeBundle(bundle = {}) {
  const jobs = list(bundle.researchJobs), usage = bundle.usage || {}, summary = bundle.summary || {};
  const researchReady = jobs.filter(j => j.status === 'ready').length;
  return { researchTotal: jobs.length, researchReady, researchFailed: jobs.filter(j => j.status === 'failed').length,
    successRate: jobs.length ? researchReady / jobs.length : 0, totalCalls: number(usage.totalCalls ?? summary.totalCalls),
    inputTokens: number(usage.inputTokens ?? summary.inputTokens), outputTokens: number(usage.outputTokens ?? summary.outputTokens),
    totalTokens: number(usage.totalTokens ?? summary.totalTokens), generatedCount: list(bundle.generated).length, evolutionCount: list(bundle.evolutions).length,
    quotaUsed: number(summary.quotaUsed), vip: summary.vip === true };
}

/** 展开自动试演套件及单场景包装，保留所有有录制帧的场景。 */
export function collectReplayTrials(value) {
  if (Array.isArray(value)) return value.flatMap(collectReplayTrials);
  if (!value || typeof value !== 'object') return [];
  if (value.report) return collectReplayTrials(value.report);
  return [...(Array.isArray(value.trace) && value.trace.length ? [value] : []), ...list(value.scenarios).flatMap(collectReplayTrials), ...list(value.reports).flatMap(collectReplayTrials)];
}

/** 从归档元数据或源码中的元素字面量读取主色，兼容旧录制。 */
export function replayElement(candidate) {
  if (!candidate) return 'neutral';
  const names = { fire: '火焰|火系', ice: '冰霜|冰系|寒霜', wind: '风系|旋风',
    lightning: '雷电|雷系|闪电', plant: '植物|藤蔓', shadow: '暗影', space: '空间' };
  const literal = /(?:\belement|["']element["'])\s*:\s*["']([a-z]+)["']/.exec(candidate.source)?.[1];
  for (const value of [candidate.element, candidate.fusionElements?.[0], literal]) {
    if (value === 'neutral' || Object.hasOwn(names, value)) return value;
  }
  return Object.keys(names).find(key => new RegExp(names[key]).test(candidate.description)) ?? 'neutral';
}

/** 将试演坐标转换为 VFX 快照；不执行候选源码，不改变报告结论。 */
export function buildReplayFramesFromTrial(trial, { element = 'neutral' } = {}) {
  const report = trial?.report || trial || {};
  const trace = Array.isArray(report) ? report : report.trace || collectReplayTrials(report)[0]?.trace || [];
  const fallbackElement = Object.hasOwn(ELEMENT_PROFILES, element) ? element : 'neutral';
  const finite = (value, fallback = 0) => Number.isFinite(Number(value)) ? Number(value) : fallback;
  const entity = (value, kind, index) => ({ ...pick(value, ['id', 'kind', 'tag', 'team', 'element', 'radius', 'until', 'startedAt', 'vx', 'vy', 'vz', 'hp', 'maxHp', 'shield', 'amount', 'angle', 'length', 'width', 'pull', 'overcharged', 'combo', 'lastHitAt', 'lastHitElement']),
    id: value?.id ?? `${kind}-${index}`, x: finite(value?.x), y: finite(value?.y), z: finite(value?.z, kind === 'projectile' ? .65 : 0), element: Object.hasOwn(ELEMENT_PROFILES, value?.element) ? value.element : fallbackElement });
  return list(trace).filter(f => f && Number.isFinite(Number(f.time))).map(frame => {
    const combat = frame.combat || frame;
    const effects = [...list(combat.effects).map((e, i) => entity(e, 'effect', i)), ...list(combat.markers).map((e, i) => ({ ...entity(e, 'marker', i), kind: e.kind || 'marker' }))];
    return { time: finite(frame.time), world: frame.hero || frame.world ? entity(frame.hero || frame.world, 'hero', 0) : null,
      entities: list(frame.enemies ?? frame.entities).map((e, i) => entity(e, 'enemy', i)),
      combat: { projectiles: list(combat.projectiles).map((e, i) => entity(e, 'projectile', i)), fields: list(combat.fields).map((e, i) => entity(e, 'field', i)), effects } };
  }).sort((a, b) => a.time - b.time);
}

/** 合成样例只用于验证展示链路，与真实战报分别标识。 */
export function buildSyntheticTrial(kind = 'combo') {
  const trace = Array.from({ length: 121 }, (_, i) => {
    const time = i / 30, impact = time >= 1.6 && time < 1.8;
    return { time, hero: { x: -3, y: 0, hp: 100, shield: 20 }, enemies: [{ id: 'target', x: 2, y: 0, hp: time < 1.6 ? 100 : 68 }],
      projectiles: kind === 'combo' && time >= .4 && time < 1.6 ? [{ id: 'demo-bolt', x: -3 + (time - .4) * 4.1, y: 0, z: .8, vx: 4.1, vy: 0, element: 'fire' }] : [],
      fields: kind === 'combo' && time >= 1.6 && time < 3.5 ? [{ id: 'demo-field', x: 2, y: 0, radius: 2, element: 'ice', until: 3.5 }] : [],
      effects: [...(time < 2 ? [{ id: 'demo-warning', kind: 'telegraph', x: 2, y: 0, radius: 2.5, startedAt: 0, until: 2, element: 'shadow' }] : []),
        ...(impact ? [{ id: 'demo-hit', kind: 'hit', x: 2, y: 0, amount: 32, element: 'fire' }] : []),
        ...(kind === 'combo' && time >= 1.6 && time < 2.3 ? [{ id: 'demo-resonance', kind: 'resonance', x: 2, y: 0, radius: 2.8, until: 2.4, element: 'lightning' }] : []),
        ...(kind === 'telegraph' && time >= 2 && time < 2.2 ? [{ id: 'demo-burst', kind: 'burst', x: 2, y: 0, radius: 2.5, element: 'shadow' }] : [])] };
  });
  return { description: '合成 VFX 预览', trace };
}

export function createDemoBundle() {
  const trial = buildSyntheticTrial();
  const candidate = { id: 'demo-spell', name: '元素连招（演示）', tier: 2, manaCost: 12, cooldown: 3, duration: 4,
    description: '演示火焰弹道、冰霜领域和元素共鸣。', fusionElements: ['fire', 'ice'],
    source: '// 演示源码；舞台播放预制帧，不运行此函数。\nfunction step(view, event, memory) {\n  return { ops: [], memory };\n}',
    inspector: { rounds: 3, revisions: 1, elapsedMs: 2400, passedTrials: 1 } };
  const usage = { totalCalls: 2, completedCalls: 2, failedCalls: 0, inputTokens: 1200, outputTokens: 400, totalTokens: 1600,
    byModel: { '演示厂商/基础模型': { totalCalls: 2, inputTokens: 1200, outputTokens: 400, totalTokens: 1600, elapsedMs: 2400 } },
    byTaskKind: { fusion: { totalCalls: 2, totalTokens: 1600 } }, recentCalls: [{ id: 'demo-call', provider: '演示厂商', model: '基础模型', taskKind: 'fusion', status: 'completed', elapsedMs: 1200, usage: { total_tokens: 800 } }] };
  const bundle = { schemaVersion: 1, generatedAt: new Date().toISOString(), sessionKey: null, ledgerJobs: [],
    v4: { generatorVersion: 'greywood-layers-4', worldKind: 'abyss', companionKind: 'raven', companionName: '奥术星盘鸦',
      abyss: { runs: 2, bestFloor: 10, totalFloorsCleared: 15,
        bestBuild: { floor: 10, difficulty: 'standard', weapon: 'rapier', boonCount: 7, relicCount: 3 } } },
    researchJobs: [{ id: 'demo-job', status: 'ready', request: '展示元素连招的回放效果', mode: 'fusion', candidate, elapsedMs: 2400 }],
    generated: [{ generationId: 'demo-generation', request: { request: '元素连招演示' }, candidate, traceSummary: { rounds: 3, revisions: 1 }, trialReports: [trial] }],
    evolutions: [{ id: 'demo-evolution', stationId: 'demo-station', worldId: 'demo-world', triggerSig: 'demo', adaptations: ['抵御火焰'], v1Name: '基础协议（演示）',
      v2Candidate: { ...candidate, name: '预警协议（演示）' }, diffSummary: '演示预警圈从蓄力到释放的可视变化。', trialReport: buildSyntheticTrial('telegraph'), createdAt: new Date().toISOString() }], usage };
  bundle.summary = summarizeBundle(bundle);
  return bundle;
}

/** 导入文件和在线响应使用同一脱敏边界。 */
export function prepareReviewBundle(value) {
  if (!value || typeof value !== 'object' || value.schemaVersion !== 1 || !Array.isArray(value.researchJobs) || !Array.isArray(value.generated) || !Array.isArray(value.evolutions)) throw new Error('请选择 schemaVersion 为 1 的运行检视 JSON。');
  const bundle = sanitizeBundle(value);
  bundle.summary = summarizeBundle(bundle);
  return bundle;
}

const escapeHtml = value => String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const show = value => typeof value === 'object' && value !== null ? JSON.stringify(value, null, 2) : String(value ?? '未记录');
function highlight(source) {
  const pattern = /(\/\/[^\n]*|\/\*[\s\S]*?\*\/)|("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')|\b(function|return|const|let|var|if|else|for|while|new|true|false|null)\b/g;
  let result = '', end = 0;
  for (const match of String(source).matchAll(pattern)) {
    result += escapeHtml(source.slice(end, match.index));
    result += `<span class="syntax-${match[1] ? 'comment' : match[2] ? 'string' : 'key'}">${escapeHtml(match[0])}</span>`;
    end = match.index + match[0].length;
  }
  return result + escapeHtml(source.slice(end));
}

function createStage(container, message, createRenderer) {
  const scene = new THREE.Scene();
  scene.background = new THREE.Color(0xdfe7df);
  const renderer = createRenderer();
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
  container.prepend(renderer.domElement);
  const camera = new THREE.OrthographicCamera(-8, 8, 6, -6, .1, 500);
  scene.add(new THREE.HemisphereLight(0xffffff, 0x66705e, 2));
  const light = new THREE.DirectionalLight(0xffffff, 2); light.position.set(6, 12, 4); scene.add(light);
  const floor = new THREE.Mesh(new THREE.PlaneGeometry(200, 200), new THREE.MeshStandardMaterial({ color: 0xd6dfd3, roughness: .95 }));
  floor.rotation.x = -Math.PI / 2; floor.position.y = -.05; scene.add(floor);
  const grid = new THREE.GridHelper(200, 100, 0x869486, 0xb9c5b9); scene.add(grid);
  const host = { scene, camera, spellMeshes: new Map(), dynamic: new Map(), hero: null };
  const vfx = createVfxEngine({ THREE, scene });
  const geo = new THREE.CapsuleGeometry(.3, .65, 3, 8);
  const units = new Set();
  const makeUnit = color => { const g = new THREE.Group(); const body = new THREE.Mesh(geo, new THREE.MeshStandardMaterial({ color })); body.position.y = .65; g.add(body); scene.add(g); units.add(g); return g; };
  let frames = [], index = -1, elapsed = 0, playing = false, previous = 0, raf = null, radius = 9, center = new THREE.Vector3();
  let disposed = false, suspended = false;
  function requestDraw() {
    if (!disposed && !suspended && raf === null) raf = requestAnimationFrame(tick);
  }
  const resize = () => {
    const width = container.clientWidth, height = container.clientHeight, aspect = width / Math.max(1, height);
    renderer.setSize(width, height, false); camera.left = -radius * aspect; camera.right = radius * aspect; camera.top = radius; camera.bottom = -radius; camera.updateProjectionMatrix();
    requestDraw();
  };
  const observer = new ResizeObserver(resize); observer.observe(container);
  const clearUnits = () => {
    for (const g of units) { scene.remove(g); g.traverse(o => o.material?.dispose()); }
    units.clear(); host.dynamic.clear(); host.hero = null;
  };
  const drawFrame = frame => {
    const ids = new Set();
    for (const e of frame.entities) {
      ids.add(e.id);
      let entry = host.dynamic.get(e.id);
      if (!entry) { entry = { e, g: makeUnit(0x6a7567) }; host.dynamic.set(e.id, entry); }
      entry.e = e; entry.g.position.set(e.x, e.z, e.y); entry.g.visible = e.hp === undefined || e.hp > 0;
    }
    for (const [id, entry] of host.dynamic) if (!ids.has(id)) entry.g.visible = false;
    if (frame.world) { host.hero ||= makeUnit(0x3e6662); host.hero.position.set(frame.world.x, frame.world.z, frame.world.y); host.hero.visible = true; }
    else if (host.hero) host.hero.visible = false;
    vfx.syncSnapshot(host, frame);
  };
  const notify = () => {
    document.getElementById('replay-time').textContent = `${elapsed.toFixed(2)} / ${((frames.at(-1)?.time || 0) - (frames[0]?.time || 0)).toFixed(2)} 秒`;
    document.getElementById('timeline').value = String(elapsed);
    document.getElementById('play').textContent = playing ? '暂停' : '播放';
  };
  function tick(now) {
    raf = null;
    const dt = previous ? Math.min(.1, (now - previous) / 1000) : 0; previous = now;
    if (playing && frames.length) {
      const end = frames.at(-1).time, duration = end - frames[0].time;
      elapsed = Math.min(elapsed + dt, duration);
      const target = elapsed === duration ? end : frames[0].time + elapsed;
      // 依次提交跨过的录制帧，避免低帧率漏掉瞬发事件。
      while (index + 1 < frames.length && frames[index + 1].time <= target) drawFrame(frames[++index]);
      vfx.animate(host, dt, target);
      if (index === frames.length - 1) playing = false;
      notify();
    }
    renderer.render(scene, camera);
    if (playing && frames.length) requestDraw();
  }
  /** 冻结渲染时钟，保留当前回放、播放位置与播放状态。 */
  function pause() {
    suspended = true;
    if (raf !== null) cancelAnimationFrame(raf);
    raf = null;
    previous = 0;
  }
  /** 恢复一条渲染循环。上下文已丢失时由页面重建舞台。 */
  function resume() {
    if (disposed || renderer.getContext().isContextLost()) return false;
    suspended = false;
    requestDraw();
    return true;
  }
  resume();
  function seek(seconds) {
    previous = 0;
    requestDraw();
    vfx.clearWorldState(host); clearUnits(); index = -1; elapsed = seconds;
    const target = (frames[0]?.time || 0) + seconds;
    while (index + 1 < frames.length && frames[index + 1].time <= target) {
      const next = frames[index + 1];
      const dt = index >= 0 ? next.time - frames[index].time : 0;
      drawFrame(frames[++index]); vfx.animate(host, dt, next.time);
    }
    notify();
  }
  return {
    load(trial, label, element) {
      frames = buildReplayFramesFromTrial(trial, { element });
      playing = frames.length > 1 && !window.matchMedia('(prefers-reduced-motion: reduce)').matches;
      const points = frames.flatMap(f => [...f.entities, ...(f.world ? [f.world] : []), ...f.combat.projectiles, ...f.combat.fields, ...f.combat.effects]);
      if (points.length) {
        const bounds = new THREE.Box3().setFromPoints(points.map(p => new THREE.Vector3(p.x, p.z, p.y))); bounds.getCenter(center);
        const size = bounds.getSize(new THREE.Vector3()); radius = Math.max(6, size.x * .6 + 3, size.z * .6 + 3, size.y + 3);
      }
      camera.position.copy(center).add(new THREE.Vector3(12, 16, 12)); camera.lookAt(center); resize(); seek(0);
      document.getElementById('replay-label').textContent = label;
      const timeline = document.getElementById('timeline'); timeline.max = String(Math.max(.01, (frames.at(-1)?.time || 0) - (frames[0]?.time || 0)));
      for (const id of ['play', 'restart', 'timeline']) document.getElementById(id).disabled = !frames.length;
      message.textContent = frames.length ? `${frames.length} 帧 / ${label}` : '该报告没有录制帧，可使用合成预览。'; notify();
    },
    toggle() {
      if (!frames.length) return;
      if (!playing && index === frames.length - 1) seek(0);
      playing = !playing;
      previous = 0;
      notify();
      requestDraw();
    },
    restart() { seek(0); playing = frames.length > 1; notify(); }, seek,
    pause, resume,
    /** 卸载舞台并移除旧画布，以便复用同一个容器。 */
    dispose() {
      if (disposed) return;
      disposed = true;
      pause(); observer.disconnect(); vfx.clearWorldState(host); clearUnits(); vfx.dispose();
      geo.dispose(); floor.geometry.dispose(); floor.material.dispose(); grid.geometry.dispose(); grid.material.dispose();
      renderer.dispose(); renderer.domElement.remove();
    },
  };
}

/** 初始化回放控件；页面从缓存恢复时优先续播保留的舞台。 */
export async function initializeReview(createRenderer = () => new THREE.WebGLRenderer({ antialias: true })) {
  const $ = id => document.getElementById(id);
  let current = null, options = [], stage = null;
  let selectedReplay = null;
  /** 记录当前录制条目或合成预览，供上下文丢失后重新载入。 */
  function loadReplay(trial, label, element) {
    selectedReplay = { trial, label, element };
    stage?.load(trial, label, element);
  }
  /** 新建舞台，并将当前页面展示的回放挂到新画布。 */
  function rebuildStage() {
    stage?.dispose();
    stage = null;
    try { stage = createStage($('stage'), $('stage-message'), createRenderer); }
    catch { $('stage-message').textContent = '当前浏览器未提供 WebGL。仍可审阅报告、源码并导出文件。'; }
    if (selectedReplay) stage?.load(selectedReplay.trial, selectedReplay.label, selectedReplay.element);
  }
  rebuildStage();
  const details = (title, value) => `<details><summary>${escapeHtml(title)}</summary><pre>${escapeHtml(show(value))}</pre></details>`;
  function registerReplay(trial, label, candidate) {
    const index = options.length; options.push({ trial, label, element: replayElement(candidate) });
    return `<button class="aw-btn" data-replay="${index}">在 3D VFX 舞台回放</button>`;
  }
  function showBundle(raw, origin) {
    current = prepareReviewBundle(raw); options = [];
    const s = current.summary;
    $('data-status').textContent = `${origin} / ${current.generatedAt || '生成时间未记录'}`;
    $('metrics').innerHTML = [[`${(s.successRate * 100).toFixed(1)}%`, '研发成功率（全部任务）'], [s.totalTokens.toLocaleString('zh-CN'), '总 Token 消耗'], [s.totalCalls, '模型调用次数'], [s.evolutionCount, '演化战报'], [s.generatedCount, '生成归档']].map(([n, label]) => `<div class="metric"><strong>${escapeHtml(n)}</strong><span>${label}</span></div>`).join('');
    $('queue-summary').textContent = `${s.researchTotal} 项任务 / ${s.researchReady} 项通过 / ${s.researchFailed} 项失败 / AI 配额已用 ${s.quotaUsed} / VIP：${s.vip ? '是' : '否'}`;
    const records = [...current.researchJobs.map(j => ({ ...j, label: `研发 ${j.id || ''}`, reports: j.verification?.reports })), ...current.generated.map(g => ({ ...g, label: `归档 ${g.generationId || ''}`, reports: g.trialReports }))];
    $('research-list').innerHTML = records.map(record => {
      const c = record.candidate || {}, trials = collectReplayTrials(record.reports);
      return `<article class="record"><div class="record-head"><h3>${escapeHtml(c.name || record.label)}</h3><span class="badge">${escapeHtml(({ ready: '已通过', failed: '失败', running: '研发中', queued: '排队中' })[record.status] || '归档')}</span></div>
        <p class="muted">${escapeHtml(record.label)} / ${escapeHtml(record.mode || record.request?.mode || '未记录模式')}</p><p>${escapeHtml(typeof record.request === 'string' ? record.request : record.request?.request || c.description || '未记录请求')}</p>
        ${details('inspector 校验指标', c.inspector || record.traceSummary || {})}${details('试演通过项与验证报告', record.verification || record.reports || [])}
        ${record.blocker?.reason || record.failure?.error || record.error ? details('研发阻碍与失败原因', record.blocker?.reason || record.failure?.error || record.error) : ''}
        <details><summary>源码审阅</summary><pre><code>${highlight(c.source || '当前记录未保存源码。')}</code></pre></details>
        <div class="toolbar">${trials.map((trial, i) => registerReplay(trial, `${c.name || record.label} / 场景 ${i + 1}`, c)).join('') || '<span class="muted">当前记录没有试演帧。</span>'}</div></article>`;
    }).join('') || '<p class="empty">当前会话还没有研发或生成归档。</p>';
    $('evolution-list').innerHTML = current.evolutions.map(e => `<article class="record"><h3>${escapeHtml(e.stationId || '维护站')} / ${escapeHtml(e.v1Name)} → ${escapeHtml(e.v2Candidate?.name || '未生成 v2')}</h3>
      <p>${escapeHtml(show(e.adaptations))}</p><p>${escapeHtml(show(e.diffSummary))}</p><p>试演结论：${e.trialReport?.passed === true ? '通过' : e.trialReport?.passed === false ? '未通过' : '未记录'}</p>
      ${details('试演检查项与指标', e.trialReport || {})}<div class="toolbar">${collectReplayTrials(e.trialReport).map((trial, i) => registerReplay(trial, `${e.stationId} / v2 / 场景 ${i + 1}`, e.v2Candidate)).join('') || '<span class="muted">战报没有录制帧，可使用宿敌预警圈合成预览。</span>'}</div></article>`).join('') || '<p class="empty">当前会话还没有维护站演化战报。</p>';
    const u = current.usage || {};
    const archivePanel = $('v4-archive-panel'), archiveList = $('v4-archive-list');
    if (archivePanel) archivePanel.hidden = !current.v4;
    if (archiveList) archiveList.innerHTML = current.v4
      ? `<div class="table-scroll"><table><thead><tr><th>项目</th><th>当前值</th></tr></thead><tbody>${v4Rows(current.v4).map(([label, value]) => `<tr><th scope="row">${escapeHtml(label)}</th><td>${escapeHtml(value)}</td></tr>`).join('')}</tbody></table></div>`
      : '';
    $('usage-list').innerHTML = `<div class="table-scroll"><table><thead><tr><th>厂商 / 模型</th><th>调用</th><th>输入 Token</th><th>输出 Token</th><th>总 Token</th><th>平均耗时 ms</th></tr></thead><tbody>${Object.entries(u.byModel || {}).map(([name, r]) => `<tr>${[name, r.totalCalls, r.inputTokens, r.outputTokens, r.totalTokens, r.totalCalls ? Math.round(number(r.elapsedMs) / r.totalCalls) : 0].map(v => `<td>${escapeHtml(v)}</td>`).join('')}</tr>`).join('')}</tbody></table></div>${details('按任务类型汇总', u.byTaskKind || {})}${details('最近调用与路由', u.recentCalls || [])}`;
    $('replay-select').innerHTML = options.length ? options.map((o, i) => `<option value="${i}">${escapeHtml(o.label)}</option>`).join('') : '<option value="">暂无录制帧</option>';
    $('export-json').disabled = false; $('export-md').disabled = false;
    if (options.length) choose(0);
    else loadReplay({}, '当前会话没有录制帧');
  }
  function choose(index) { const option = options[index]; if (option) { $('replay-select').value = String(index); loadReplay(option.trial, option.label, option.element); } }
  function download(text, type, name) { const url = URL.createObjectURL(new Blob([text], { type })); const a = document.createElement('a'); a.href = url; a.download = name; a.click(); setTimeout(() => URL.revokeObjectURL(url), 1000); }
  $('load-demo').addEventListener('click', () => showBundle(createDemoBundle(), '内置演示样例 / 全部数据与回放均为合成'));
  $('import-file').addEventListener('change', async event => { const file = event.target.files?.[0]; if (!file) return; try { showBundle(JSON.parse(await file.text()), '已导入本地检视文件'); } catch { $('data-status').textContent = '导入失败：请选择有效的运行检视 JSON 文件。'; } event.target.value = ''; });
  document.addEventListener('click', event => { const button = event.target.closest?.('[data-replay]'); if (button) { choose(Number(button.dataset.replay)); $('stage').scrollIntoView({ block: 'center' }); } });
  $('replay-select').addEventListener('change', event => { if (event.target.value !== '') choose(Number(event.target.value)); });
  $('play').addEventListener('click', () => stage?.toggle()); $('restart').addEventListener('click', () => stage?.restart());
  $('timeline').addEventListener('input', event => stage?.seek(Number(event.target.value)));
  $('combo-preview').addEventListener('click', () => loadReplay(buildSyntheticTrial(), '合成预览 / 元素连招与受击飘字'));
  $('telegraph-preview').addEventListener('click', () => loadReplay(buildSyntheticTrial('telegraph'), '合成预览 / 宿敌预警圈'));
  $('export-json').addEventListener('click', () => { if (current) download(exportReviewJson(current), 'application/json;charset=utf-8', '灰林前哨-运行检视.json'); });
  $('export-md').addEventListener('click', () => { if (current) download(exportReviewMarkdown(current), 'text/markdown;charset=utf-8', '灰林前哨-运行检视.md'); });
  window.addEventListener('pagehide', event => {
    if (event.persisted) stage?.pause();
    else { stage?.dispose(); stage = null; }
  });
  window.addEventListener('pageshow', event => {
    if (event.persisted && !stage?.resume()) rebuildStage();
  });
  const beforeRequest = current;
  try {
    const response = await fetch('/api/review');
    if (!response.ok) throw new Error('暂无在线检视数据');
    const data = await response.json();
    if (current === beforeRequest) showBundle(data, '当前会话在线证据');
  } catch {
    if (current === beforeRequest) { $('data-status').textContent = '在线检视尚未连接。可导入检视 .json 文件，或加载内置演示样例。'; $('research-list').innerHTML = '<p class="empty">导入会话证据后，将在这里显示研发记录与源码。</p>'; }
  }
}

if (typeof window !== 'undefined' && typeof document !== 'undefined') initializeReview();
