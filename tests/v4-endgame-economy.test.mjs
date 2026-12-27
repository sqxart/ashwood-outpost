import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WorldStore } from '../src/store.mjs';
import { StreamingWorld } from '../src/world.mjs';
import { ECONOMY } from '../src/economy.mjs';
import { clearSimSystems } from '../src/sim-hooks.mjs';
import { abyssRerollCost, activateAbyss, stepAbyssSpiral } from '../src/abyss-spiral.mjs';
import { computeStaticModifiers } from '../src/modifiers.mjs';
import { damage } from '../world.mjs';
import { createAudioSystem } from '../public/audio.mjs';
import { mountV4Client } from '../public/v4-client-boot.mjs';

function cleanSystems(t) {
  clearSimSystems();
  t.after(() => clearSimSystems());
}

test('Tier 4 研究点奖励 1:2 自动转残骸（含重复圣物），Tier 3 保持原发研究点', t => {
  cleanSystems(t);
  const store3 = new WorldStore(':memory:');
  const store4 = new WorldStore(':memory:');
  t.after(() => { store3.close(); store4.close(); });
  const game3 = new StreamingWorld(store3, { startTier: 3 });
  const game4 = new StreamingWorld(store4, { startTier: 4 });

  // 0 级超限精炼不向静态修饰器注入多余字段
  assert.deepEqual(Object.keys(game4.profile.bonuses()), [
    'swordWaveLevel', 'maxHpBonus', 'maxManaBonus', 'shieldCapBonus', 'cooldownScale', 'areaScale',
  ]);
  assert.deepEqual(computeStaticModifiers(game4.profile.state), computeStaticModifiers(game4.profile));

  const rp3 = game3.profile.state.researchPoints, sal3 = game3.profile.state.salvage;
  const g3 = game3.profile.grant({ rp: 10, salvage: 5 }, 'test', 'T3 测试');
  assert.deepEqual(g3, { rp: 13, salvage: 7 });
  assert.equal(game3.profile.state.researchPoints, rp3 + 13);
  assert.equal(game3.profile.state.salvage, sal3 + 7);

  const rp4 = game4.profile.state.researchPoints, sal4 = game4.profile.state.salvage;
  const g4 = game4.profile.grant({ rp: 10, salvage: 5 }, 'test', 'T4 测试');
  assert.deepEqual(g4, { rp: 0, salvage: 33, convertedRp: 13, convertedSalvage: 26 });
  assert.equal(game4.profile.state.researchPoints, rp4);
  assert.equal(game4.profile.state.salvage, sal4 + 33);
  assert.match(game4.profile.ledger(1)[0].note, /T4 研究点 1:2 折算 \+26 残骸/);

  // 重复圣物补偿在 Tier 4 同样折算
  const choice1 = game4.profile.offerRelicChoice('r1', 'n1', 'seed', 1);
  const relicId = choice1.options[0].id;
  game4.profile.chooseRelic(choice1.choiceId, relicId);
  const beforeDupSalvage = game4.profile.state.salvage;
  const beforeDupRp = game4.profile.state.researchPoints;
  game4.profile.state.relics.pendingChoices.push({
    choiceId: 'r2:n2', options: [choice1.options[0], choice1.options[1], choice1.options[2]],
  });
  const dup = game4.profile.chooseRelic('r2:n2', relicId);
  assert.equal(dup.duplicateCompensation.rp, 0);
  assert.equal(dup.duplicateCompensation.salvage, 30);
  assert.equal(game4.profile.state.researchPoints, beforeDupRp);
  assert.equal(game4.profile.state.salvage, beforeDupSalvage + 30);
});

test('T4 深渊北侧双门升级（增幅升阶门 vs 深渊淬炼门）及超限精炼实战生效', t => {
  cleanSystems(t);
  const dir = mkdtempSync(join(tmpdir(), 'ashwood-endgame-'));
  const file = join(dir, 'worlds.sqlite');
  let store = new WorldStore(file);
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  let game = new StreamingWorld(store, { startTier: 4, registerSystems: true, emptyLibrary: true });

  // 非 Tier 4 且整备未满时不可购买超限精炼
  const store3 = new WorldStore(':memory:');
  t.after(() => store3.close());
  const game3 = new StreamingWorld(store3, { startTier: 3 });
  assert.throws(() => game3.buyOverclock('openingShield'), /尚未解锁/);

  // 购满常规整备同样可解锁超限精炼
  game3.profile.grant({ salvage: 5000 }, 'test', '补足残骸');
  for (const [key, cfg] of Object.entries(ECONOMY.upgrades)) {
    for (let i = 0; i < cfg.costs.length; i++) game3.upgrade(key);
  }
  assert.equal(game3.profile.overclockUnlocked(), true);

  // T4 购买 4 项超限精炼（无上限）并持久化验证
  game.profile.grant({ salvage: 1000 }, 'test', '补足测试残骸');
  const ocResonance = game.buyOverclock('resonanceMastery');
  const ocBreak = game.buyOverclock('breakBonus');
  const ocShield = game.buyOverclock('openingShield');
  const ocReroll = game.buyOverclock('rerollDiscount');
  assert.equal(ocResonance.level, 1);
  assert.equal(ocBreak.level, 1);
  assert.equal(ocShield.level, 1);
  assert.equal(ocReroll.level, 1);
  assert.equal(abyssRerollCost(game.profile.state, 0), Math.round(15 * 0.88));

  // 重启读档保持超限精炼等级
  store.close();
  store = new WorldStore(file);
  game = new StreamingWorld(store, { startTier: 4, registerSystems: true, emptyLibrary: true });
  assert.equal(game.profile.state.overclock.openingShield, 1);
  assert.equal(game.profile.bonuses().breakDamageBonus, 0.06);

  // 进入 T4 深渊：检查开局护盾 + 破防追伤 + 共鸣全系伤害 + 双门升级
  game.startMission('ABYSS', { seed: 'endgame-doors-1' });
  const w = game.runtime;
  assert.equal(w.mission.endgame, true);
  assert.equal(w.player.shield, 10);

  const enemy = w.enemies[0];
  enemy.hp = 500;
  enemy.maxHp = 500;
  enemy.staggerUntil = w.time + 5;
  enemy.shieldBrokenUntil = 0;
  delete enemy.archetype;
  const beforeHp = enemy.hp;
  // 火系伤害：base 100 * 1.04(resonanceMastery) * 1.35(staggered) * 1.06(breakBonus)
  damage(w, enemy, 100, { team: 'hero', element: 'fire' });
  const dealt = beforeHp - enemy.hp;
  assert.ok(Math.abs(dealt - 100 * 1.04 * 1.35 * 1.06) < 1e-6, `actual dealt=${dealt}`);

  // 清房校验 T4 北侧双门：boon-upgrade vs abyss-temper
  for (const e of w.enemies) e.hp = 0;
  stepAbyssSpiral(game);
  const doors = w.props.filter(e => e.portal);
  assert.deepEqual(doors.map(d => d.portalOption.rewardType), ['boon-upgrade', 'abyss-temper']);
  const firstBoon = w.mission.pendingBoonChoice[0];
  game.chooseAbyssBoon(firstBoon);

  // 走左门（增幅升阶门）
  Object.assign(w.player, { x: doors[0].x, y: doors[0].y, z: doors[0].z, surfaceId: doors[0].surfaceId });
  game.activate();
  assert.equal(w.mission.floor, 2);
  assert.equal(w.mission.chosenBoons.length, 2);
  assert.deepEqual(w.mission.chosenBoons, [firstBoon, firstBoon]);
  assert.ok(w.player.shield >= 10);

  // 第 2 层清房走右门（深渊淬炼门）
  for (const e of w.enemies) e.hp = 0;
  stepAbyssSpiral(game);
  const secondDoors = w.props.filter(e => e.portal);
  w.player.hp = 40;
  w.player.shield = 0;
  const salvageBeforeTemper = game.profile.state.salvage;
  Object.assign(w.player, { x: secondDoors[1].x, y: secondDoors[1].y, z: secondDoors[1].z, surfaceId: secondDoors[1].surfaceId });
  game.activate();
  assert.equal(w.mission.floor, 3);
  assert.ok(game.profile.state.salvage > salvageBeforeTemper);
  assert.ok(w.player.hp > 40);
  assert.ok(w.player.shield >= 35);
  assert.ok(w.player.forgedSwordUntil > w.time);
});

test('前端薄挂载提供增幅重随按钮与前哨超限精炼面板并完整卸载清理', async t => {
  // 创建最小可交互 mock DOM
  const elements = [];
  class Node {
    constructor(tag, parent = null, id = '', className = '') {
      Object.assign(this, { tag, id, className, parentElement: null, children: [], dataset: {}, style: {}, attributes: {}, hidden: false, disabled: false, text: '' });
      this.classList = {
        contains: k => this.className.split(' ').includes(k),
        toggle: (k, v) => {
          const s = new Set(this.className.split(' ').filter(Boolean));
          if (v) s.add(k); else s.delete(k);
          this.className = [...s].join(' ');
        },
      };
      elements.push(this);
      parent?.append(this);
    }
    get textContent() { return [this.text, ...this.children.map(c => c.textContent)].join(''); }
    set textContent(v) { this.replaceChildren(); this.text = String(v); }
    append(...list) { for (const n of list) { n.remove(); this.children.push(n); n.parentElement = this; } }
    after(n) { const arr = this.parentElement.children; n.remove(); arr.splice(arr.indexOf(this) + 1, 0, n); n.parentElement = this.parentElement; }
    insertBefore(n, before) { n.remove(); const i = before ? this.children.indexOf(before) : this.children.length; this.children.splice(i, 0, n); n.parentElement = this; }
    remove() { if (!this.parentElement) return; const arr = this.parentElement.children; arr.splice(arr.indexOf(this), 1); this.parentElement = null; }
    replaceChildren(...list) { for (const c of [...this.children]) c.remove(); this.append(...list); }
    setAttribute(k, v) { this.attributes[k] = String(v); }
    getAttribute(k) { return this.attributes[k] ?? null; }
    querySelectorAll(sel) {
      const m = [];
      const visit = node => {
        for (const c of node.children) {
          if (sel === 'button' && c.tag === 'button') m.push(c);
          else if (sel.startsWith('#') && c.id === sel.slice(1)) m.push(c);
          else if (sel.startsWith('.') && c.classList.contains(sel.slice(1))) m.push(c);
          visit(c);
        }
      };
      visit(this);
      return m;
    }
    querySelector(sel) { return this.querySelectorAll(sel)[0] ?? null; }
  }
  const root = new Node('body');
  const doc = {
    createElement: tag => new Node(tag),
    createElementNS: (_ns, tag) => new Node(tag),
    getElementById: id => root.querySelector('#' + id),
    querySelector: sel => root.querySelector(sel),
    addEventListener() {},
    removeEventListener() {},
  };
  const playArea = new Node('main', root, 'playArea');
  new Node('canvas', playArea, 'worldCanvas');
  const hud = new Node('div', playArea, 'worldHud');
  const camp = new Node('div', root, 'campPanel');
  const armory = new Node('div', camp, 'hubArmory');
  new Node('div', armory, 'weaponCards');
  new Node('div', armory, 'armoryList');
  const posts = [];
  const audio = createAudioSystem({ fetchImpl: async () => ({ ok: false }) });
  const scene = { update() {}, render() {}, setSkyPhase() {} };
  const snap = {
    location: 'world', time: 1,
    world: { id: 'ABYSS', kind: 'abyss' },
    mission: {
      abyss: true, floor: 1, runId: 'r-1',
      pendingBoonChoice: ['boon-fire-core', 'boon-quick-chant', 'boon-iron-vitality'],
      boonRerollCost: 15,
    },
    profile: {
      tier: 4, salvage: 100, overclockUnlocked: true,
      overclockList: Object.entries(ECONOMY.overclock).map(([key, cfg]) => ({
        key, label: cfg.label, desc: cfg.desc, level: 0, maxLevel: null, nextCost: cfg.baseCost, effectSummary: '初始',
      })),
    },
  };
  const client = mountV4Client({
    doc, scene, audio, getState: () => snap,
    post: async (action, data) => { posts.push([action, data]); },
  });
  const overlay = doc.getElementById('abyssBoonOverlay');
  const reroll = doc.getElementById('abyssBoonReroll');
  assert.ok(reroll);
  assert.match(reroll.textContent, /重随增幅（消耗 15 残骸）/);
  // 确保重随按钮放在稍后再选按钮之前，兼容既有测试点击末尾按钮
  assert.equal(overlay.querySelectorAll('button').at(-1).textContent.includes('稍后再选'), true);
  await reroll.onclick();
  assert.deepEqual(posts[0], ['abyss-boon-reroll', {}]);

  const ocSection = doc.getElementById('overclockSection');
  assert.ok(ocSection);
  assert.match(ocSection.textContent, /1:2 折算为残骸材料/);
  const ocBtn = ocSection.querySelectorAll('button')[0];
  await ocBtn.onclick();
  assert.equal(posts[1][0], 'overclock');

  client.dispose();
  assert.equal(doc.getElementById('abyssBoonReroll'), null);
  assert.equal(doc.getElementById('overclockSection'), null);
  assert.equal(readFileSync(new URL('../public/index.html', import.meta.url)).includes('overclockSection'), false);
});

test('T4 重复圣物重铸播报不显示研究点 +0，rerollDiscount 第 7 级封顶拒绝继续扣残骸', t => {
  const store = new WorldStore(':memory:');
  t.after(() => store.close());
  const game = new StreamingWorld(store, { startTier: 4 });
  const c1 = game.profile.offerRelicChoice('run-1', 'n1', 'seed-recast', 1);
  const relicId = c1.options[0].id;
  game.chooseRelic(c1.choiceId, relicId);
  const salvageBeforeRecast = game.profile.state.salvage;
  const rpBeforeRecast = game.profile.state.researchPoints;
  // 清空已有待选并伪造同一圣物重铸情景
  game.profile.change('test-offer', '注入重复圣物候选', s => {
    s.relics.pendingChoices.push({ choiceId: 'run-2:n1', options: [c1.options[0]] });
  });
  game.chooseRelic('run-2:n1', relicId);
  assert.equal(game.profile.state.researchPoints, rpBeforeRecast);
  assert.equal(game.profile.state.salvage, salvageBeforeRecast + 30);
  assert.doesNotMatch(game.message, /研究点 \+0/);
  assert.match(game.message, /已重铸「.+」，残骸 \+30。/);

  game.profile.grant({ salvage: 5000 }, 'test', '补足精炼残骸');
  for (let lv = 1; lv <= 7; lv++) {
    const item = game.buyOverclock('rerollDiscount');
    assert.equal(item.level, lv);
    assert.equal(item.maxLevel, 7);
    if (lv < 7) assert.ok(Number.isInteger(item.nextCost));
    else assert.equal(item.nextCost, null);
  }
  const salvageAtCap = game.profile.state.salvage;
  assert.throws(() => game.buyOverclock('rerollDiscount'), /最高等级/);
  assert.equal(game.profile.state.salvage, salvageAtCap);
});
