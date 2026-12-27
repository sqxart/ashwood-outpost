import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { initAbilityRuntime } from '../ability.mjs';
import { MemoryStore } from '../src/memory-store.mjs';
import { clearSimSystems } from '../src/sim-hooks.mjs';
import { setTrialManuals } from '../src/trial-manuals.mjs';
import { DIFFICULTIES } from '../src/economy.mjs';
import { LOCAL_ACTIONS } from '../public/local-sim-transport.mjs';
import { StreamingWorld, registerWorldSystems, setWorldFixtures, firstSparkCushion,
  RANGE_DUMMY_PRESETS, RANGE_MANA_MODES, RANGE_RAPID_COOLDOWN } from '../src/world.mjs';

const seedSpells = JSON.parse(readFileSync(new URL('../fixtures/seed-spells.json', import.meta.url), 'utf8'));
const trialManuals = JSON.parse(readFileSync(new URL('../fixtures/trial-manuals.json', import.meta.url), 'utf8'));

function createGame(t, options = {}) {
  clearSimSystems();
  registerWorldSystems();
  t.after(clearSimSystems);
  setWorldFixtures({ library: seedSpells, seedSpells });
  setTrialManuals(trialManuals);
  initAbilityRuntime({ seedSpells });
  const store = new MemoryStore();
  const game = new StreamingWorld(store, { startTier: 0, warmInspections: false, ...options });
  t.after(() => { game.cancelInspections(); store.close?.(); });
  return { store, game };
}

const tick = (game, n) => { for (let i = 0; i < n; i++) game.tick(1 / 30); };
const enterRange = game => {
  const spell = game.library.find(s => typeof s.source === 'string' && s.source.trim());
  assert.ok(spell, '需要一个可试放的种子法术');
  game.enterTrialRange(spell.id);
  return spell;
};

test('T1 首火缓冲：未通关 T1 时固定 1.0x 标准强度且零额外词缀', async t => {
  assert.equal(firstSparkCushion({ trials: {}, tier: 0, difficulty: 'cataclysm' }, 'T1'), true);
  assert.equal(firstSparkCushion({ trials: {}, tier: 0, sparkAwakened: true }, 'T1'), true, '续玩 T1 检查点仍保持缓冲');
  assert.equal(firstSparkCushion({ trials: { T1: { cleared: true } }, tier: 1 }, 'T1'), false);
  assert.equal(firstSparkCushion({ trials: {}, tier: 0 }, 'T2'), false);
  assert.equal(firstSparkCushion({ trials: { T1: { skipped: true } }, tier: 0 }, 'T1'), false);

  const { game } = createGame(t);
  game.setDifficulty('cataclysm');
  game.startMission('T1');
  const tuning = game.runtime.combatTuning;
  assert.equal(tuning.firstSparkCushion, true);
  assert.equal(tuning.hpMult, DIFFICULTIES.standard.hpMult);
  assert.equal(tuning.dmgMult, DIFFICULTIES.standard.dmgMult);
  assert.equal(tuning.affixBonusChance, 0);
  assert.equal(tuning.extraMinAffix, 0);
  game.camp();
});

test('试法庭院：四区布局、高台坡道与上升气流、出生点与中心通道留空', async t => {
  const { game } = createGame(t);
  enterRange(game);
  const w = game.runtime;
  assert.equal(w.mission.kind, 'range');
  assert.equal(w.mission.name, '前哨全能试法庭院');
  assert.deepEqual(w.mission.rangeOptions, { manaMode: 'infinite', dummyPreset: 'static', immortal: true });
  const structure = w.space.structures[0];
  assert.ok(structure, '庭院结构应挂入空间');
  const terrace = structure.surfaces.find(s => s.id === 'range:terrace');
  assert.equal(terrace.z, 4, '北侧高台高度为 4');
  assert.ok(structure.links.some(l => l.kind === 'stair' && l.from === 'range:terrace' && l.to === 'terrain'), '高台需要坡道');
  assert.ok(structure.links.some(l => l.kind === 'lift' && l.to === 'range:terrace'), '高台需要上升气流');
  const kinds = new Set(w.props.map(p => p.kind));
  for (const kind of ['refract-prism', 'barrel', 'plant-pad', 'mana-cluster', 'autumn-slipstream', 'wind-turbine'])
    assert.ok(kinds.has(kind), `缺少道具 ${kind}`);
  assert.ok(w.props.some(p => p.poiKind === 'glimmer-spring'), '东区需要微光清泉');
  assert.ok(structure.mistZones.some(m => m.corrosive), '东区需要蚀雾测试圈');
  const west = w.props.filter(p => ['refract-prism', 'barrel', 'plant-pad'].includes(p.kind));
  const east = w.props.filter(p => ['mana-cluster', 'autumn-slipstream'].includes(p.kind) || p.poiKind === 'glimmer-spring');
  assert.ok(west.every(p => p.x < 9), '西区机关应在 x<9');
  assert.ok(east.every(p => p.x > 23), '东区生态应在 x>23');
  for (const e of [...w.props, ...w.enemies]) {
    assert.ok(Math.hypot(e.x - 16, e.y - 24) > 4, `${e.id} 不应堵在出生点附近`);
    assert.ok(!(Math.abs(e.x - 16) < 2.5 && e.y > 16 && e.y < 23), `${e.id} 不应挡住中心通道`);
  }
  const snap = game.snapshot();
  assert.ok(snap.chunks[0].structures.length === 1, '快照区块应带出庭院结构供前端渲染');
  assert.ok(snap.combat.props.some(p => p.kind === 'refract-prism'));
});

test('试法庭院：默认无限魔力 + 0.5 秒冷却，可切回真实魔力与冷却', async t => {
  const { game } = createGame(t);
  enterRange(game);
  const w = game.runtime, p = w.player;
  assert.ok(RANGE_MANA_MODES.includes('real'));
  const q = w.skills.find(s => s.slot === 'q');
  q.cooldown = 6;
  q.manaCost = Math.min(p.maxMana, 30);
  w.active = [];
  game.cast('q', { x: 16, y: 13, z: 0 });
  assert.equal(p.mana, p.maxMana, '无限魔力模式施放后魔力保持全满');
  assert.ok(p.cooldowns.q - w.time <= RANGE_RAPID_COOLDOWN + 1e-9, '无限模式冷却不超过 0.5 秒');

  game.setRangeOptions({ manaMode: 'real' });
  assert.equal(w.mission.rangeOptions.manaMode, 'real');
  tick(game, 40);
  const live = game.runtime.player;
  const liveQ = game.runtime.skills.find(s => s.slot === 'q');
  liveQ.cooldown = 6;
  liveQ.manaCost = Math.min(live.maxMana, 30);
  game.runtime.active = [];
  live.cooldowns.q = 0;
  const before = live.mana;
  game.cast('q', { x: 16, y: 13, z: 0 });
  assert.ok(game.runtime.player.mana < before, '真实模式施放应扣除魔力');
  assert.ok(game.runtime.player.cooldowns.q - game.runtime.time > 2, '真实模式恢复原有冷却');
  tick(game, 3);
  assert.ok(game.runtime.player.mana < game.runtime.player.maxMana, '真实模式不再每帧补满魔力');
  assert.throws(() => game.setRangeOptions({ manaMode: 'god' }), /未知的魔力模式/);
});

test('试法庭院：四种木桩预设可切换，标准桩为 6 只，施法桩发射可格挡飞弹', async t => {
  const { game } = createGame(t);
  enterRange(game);
  const w = game.runtime;
  assert.deepEqual([...RANGE_DUMMY_PRESETS], ['static', 'caster', 'shield', 'blink']);
  const center = () => w.enemies.filter(e => e.rangeDummy && !['range-terrace', 'range-prism-target'].includes(e.id));
  assert.equal(center().length, 6);
  assert.ok(w.enemies.some(e => e.id === 'range-terrace' && e.z === 4), '高台靶常驻 z=4');

  game.setRangeOptions({ dummyPreset: 'caster' });
  assert.ok(center().every(e => e.rangeRole === 'caster'));
  tick(game, 120);
  const bolts = w.projectiles.filter(b => b.tag === 'range-caster');
  assert.ok(bolts.length >= 1, '弹幕施法桩应向玩家发射飞弹');
  assert.ok(bolts.every(b => b.team === 'enemy' && b.preventHardControl), '飞弹需可格挡且不硬控');
  assert.equal(w.player.hp, w.player.maxHp, '靶场内生命保持全满');

  game.setRangeOptions({ dummyPreset: 'shield' });
  const shield = center()[0];
  assert.equal(shield.archetype, 'shieldbearer');
  assert.equal(w.projectiles.filter(b => b.tag === 'range-caster').length, 0, '切换预设清掉旧弹幕');

  game.setRangeOptions({ dummyPreset: 'blink' });
  const blinker = center()[0];
  const x0 = blinker.x, y0 = blinker.y;
  tick(game, 1);
  blinker.hp -= 20;
  tick(game, 1);
  assert.ok(Math.hypot(blinker.x - x0, blinker.y - y0) > 1, '闪现桩受击后应闪现');
  const xb = blinker.x, yb = blinker.y;
  tick(game, 90);
  assert.ok(Math.hypot(blinker.x - xb, blinker.y - yb) < .1, '闪现桩自由停留不再自动归位');

  assert.throws(() => game.setRangeOptions({ dummyPreset: 'cluster' }), /未知的木桩预设/);
  assert.throws(() => game.setRangeOptions({ dummyPreset: 'boss' }), /未知的木桩预设/);
  assert.equal(game.save(), false, '设置切换不得写入存档');
});

test('试法庭院：单次施法伤害、总伤害与 DPS 统计及一键清零', async t => {
  const { game } = createGame(t);
  enterRange(game);
  const w = game.runtime;
  const stats = () => w.mission.rangeStats;
  assert.deepEqual({ lastCastDmg: stats().lastCastDmg, totalDmg: stats().totalDmg, dps: stats().dps }, { lastCastDmg: 0, totalDmg: 0, dps: 0 });
  game.cast('q', { x: 16, y: 13, z: 0 });
  tick(game, 30);
  const dummy = w.enemies.find(e => e.id === 'range-dummy-a');
  dummy.hp -= 25;
  tick(game, 1);
  assert.ok(stats().totalDmg >= 25, '总伤害应累计木桩掉血');
  assert.ok(stats().lastCastDmg >= 25, '单次施法伤害归到最近一次施放');
  assert.ok(stats().dps > 0);
  const snap = game.snapshot();
  assert.equal(snap.mission.rangeStats.totalDmg, stats().totalDmg, '统计随快照下发');
  assert.ok(!JSON.stringify(snap.mission.rangeStats).includes('Infinity'));
  game.setRangeOptions({ resetStats: true });
  assert.equal(stats().totalDmg, 0);
  assert.equal(stats().dps, 0);
});

test('试法庭院：爆炸桶复位、植物压板演示与常驻上升气流', async t => {
  const { game } = createGame(t);
  enterRange(game);
  const w = game.runtime;
  const barrel = w.props.find(p => p.kind === 'barrel');
  barrel.hp = 0;
  tick(game, 100);
  const fresh = w.props.find(p => p.kind === 'barrel');
  assert.ok(fresh && fresh.hp > 0, '爆炸桶 3 秒后复位');
  const turbine = w.props.find(p => p.kind === 'wind-turbine');
  assert.equal(turbine.active, true, '上升气流常驻');
  Object.assign(w.player, { x: turbine.x, y: turbine.y, z: 0 });
  tick(game, 30);
  assert.ok(w.player.z > 3.5, '站进上升气流应被送上 z=4 高台');
});

test('缴获法术：快照只投影元信息，收录后写入魔法库并清空邀约', async t => {
  const { game } = createGame(t);
  enterRange(game);
  const w = game.runtime;
  const template = game.library.find(s => typeof s.source === 'string' && s.source.trim());
  w.lastAmbushBanner = { id: 'amb-1', title: '四象法师团奇袭', subtitle: '先打断咏唱者', at: w.time };
  w.lastHeavyHitTip = { attackerName: '灰林织法者', spellName: '炽焰陨落', element: 'fire', counterTip: '看到火环立刻侧移', at: w.time };
  w.capturedSpellOffer = { id: 'cap-1', spellId: 'codex-x', name: '缴获 · 测试火球', element: template.element || 'fire', sourceName: '灰林织法者', at: w.time,
    spell: { ...template, name: '缴获 · 测试火球' } };
  const snap = game.snapshot();
  assert.equal(snap.combat.ambushBanner.title, '四象法师团奇袭');
  assert.equal(snap.combat.heavyHitTip.counterTip, '看到火环立刻侧移');
  assert.equal(snap.combat.capturedSpellOffer.claimable, true);
  assert.ok(!JSON.stringify(snap.combat.capturedSpellOffer).includes('source"'), '缴获邀约不得外发源码');
  const result = game.claimCapturedSpell({ id: 'cap-1' });
  assert.equal(result.entry.captured, true);
  assert.ok(game.library.some(s => s.id === result.entry.id));
  assert.equal(w.capturedSpellOffer, undefined);
  assert.throws(() => game.claimCapturedSpell({}), /没有可收录/);
  assert.ok(LOCAL_ACTIONS.has('claim-captured-spell') && LOCAL_ACTIONS.has('range-options'), '本地模拟需放行新动作');
});

test('前端静态契约：怪物图鉴九种、移动端锁定条与靶场控制条接线', () => {
  const app = readFileSync(new URL('../public/app.mjs', import.meta.url), 'utf8');
  const boot = readFileSync(new URL('../public/v4-client-boot.mjs', import.meta.url), 'utf8');
  const server = readFileSync(new URL('../server.mjs', import.meta.url), 'utf8');
  const core = readFileSync(new URL('../public/local-sim-core.mjs', import.meta.url), 'utf8');
  assert.match(app, /MONSTER_CATALOG/, 'app.mjs 应导入 MONSTER_CATALOG 覆盖九种怪物');
  assert.match(app, /targetInfoCard/, '移动端锁定条需要展开反制卡');
  assert.match(boot, /range-options/, '靶场控制条需要调用 range-options');
  assert.match(boot, /claim-captured-spell/, '需要一键收录缴获法术按钮');
  assert.match(server, /'\/api\/range-options'/);
  assert.match(server, /'\/api\/claim-captured-spell'/);
  assert.match(core, /case 'range-options'/);
  assert.match(core, /case 'claim-captured-spell'/);
});
