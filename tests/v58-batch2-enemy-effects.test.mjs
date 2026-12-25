import test from 'node:test';
import assert from 'node:assert/strict';
import { statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeWorld, equip, cast, stepWorld, damage, DT } from '../world.mjs';
import { ENEMY_STATUS_EFFECTS } from '../src/hero-buffs.mjs';
import { normalizeSharedSpell } from '../src/spell-share.mjs';
import { runWorkshopRangeTrial } from '../trial.mjs';
import { compileOfflineSpellFromText } from '../src/offline-spell-compiler.mjs';
import { TOY_SPELL_SYSTEM_PROMPT, TOY_PROMPT_MAX_CHARS } from '../src/toy-spell-prompt.mjs';

const ROOT = fileURLToPath(new URL('../', import.meta.url));

function makeArena() {
  const w = makeWorld(99);
  w.grid.walls = [];
  w.props = [];
  w.items = [];
  w.drops = [];
  w.paused = false;
  w.started = true;
  w.player.tier = 2;
  w.player.x = 10;
  w.player.y = 10;
  w.player.hp = 100;
  w.player.maxHp = 100;
  w.player.mana = 120;
  w.player.maxMana = 120;
  w.enemies = [
    { id: 'e1', kind: 'rusher', name: '甲', x: 13, y: 10, homeX: 13, homeY: 10, hp: 100, maxHp: 100, cooldown: 0, windup: 0, rush: 0, attackX: 0, attackY: 0, burnUntil: 0, stunUntil: 0 },
    { id: 'e2', kind: 'rusher', name: '乙', x: 14.5, y: 10, homeX: 14.5, homeY: 10, hp: 100, maxHp: 100, cooldown: 99, windup: 0, rush: 0, attackX: 0, attackY: 0, burnUntil: 0, stunUntil: 0 },
  ];
  return w;
}

const statusSpell = (ops, extra = {}) => ({
  spaceVersion: 2,
  tier: 2,
  name: '敌方咒印',
  description: '施加 Batch 2 敌方趣味状态',
  element: 'shadow',
  manaCost: 24,
  cooldown: 4,
  duration: 2,
  budgetVersion: 2,
  source: `function step(v,e,m){return e.type==='cast'?{ops:${JSON.stringify(ops)},memory:m}:{ops:[],memory:m};}`,
  ...extra,
});

test('7 种敌方 status.effect 与 field.reflect 全部通过靶场试演且提示词/编译器不超限', () => {
  assert.equal(ENEMY_STATUS_EFFECTS.length, 7);
  assert.ok(TOY_SPELL_SYSTEM_PROMPT.length <= TOY_PROMPT_MAX_CHARS, `系统提示词超限：${TOY_SPELL_SYSTEM_PROMPT.length}`);
  const bytes = statSync(join(ROOT, 'src/offline-spell-compiler.mjs')).size;
  assert.ok(bytes < 30 * 1024, `offline-spell-compiler.mjs 须 < 30KB，实测 ${bytes} B`);

  for (const eff of ENEMY_STATUS_EFFECTS) {
    const raw = normalizeSharedSpell(statusSpell([
      { type: 'status', targetId: 'range-a', key: `k_${eff}`, element: 'shadow', damage: 0, duration: 5, effect: eff },
    ]));
    const range = runWorkshopRangeTrial(raw, { tier: 2 });
    assert.equal(range.ok, true, `${eff} 靶场试演失败: ${range.errors.join(';')}`);
  }

  const refl = normalizeSharedSpell(statusSpell([
    { type: 'field', x: 16, y: 14, radius: 3, damage: 1, duration: 3, reflect: true, element: 'space' },
  ]));
  assert.equal(runWorkshopRangeTrial(refl, { tier: 2 }).ok, true);
});

test('charm 魅惑内斗、stun 强眩晕、weaken 虚弱减攻实测', () => {
  // charm
  const w = makeArena();
  equip(w, statusSpell([{ type: 'status', targetId: 'e1', key: 'cm', element: 'shadow', damage: 0, duration: 6, effect: 'charm' }]), 'q');
  cast(w, 'q', { x: 1, y: 0, targetId: 'e1' });
  assert.ok(w.enemies[0].charmUntil > w.time);
  for (let i = 0; i < 40; i++) stepWorld(w, {}, DT);
  assert.ok(w.enemies[1].hp < 100, `被魅惑的甲应攻击乙，乙当前 HP=${w.enemies[1].hp}`);

  // stun
  const w2 = makeArena();
  w2.enemies[0].windup = 2;
  equip(w2, statusSpell([{ type: 'status', targetId: 'e1', key: 'st', element: 'lightning', damage: 0, duration: 3, effect: 'stun' }]), 'q');
  cast(w2, 'q', { x: 1, y: 0, targetId: 'e1' });
  assert.ok(w2.enemies[0].stunUntil > w2.time + 2.5);
  assert.equal(w2.enemies[0].windup, 0);

  // weaken
  const w3 = makeArena();
  w3.enemies[0].x = 10.6;
  w3.enemies[0].rush = 5;
  w3.enemies[0].attackX = -1;
  w3.enemies[0].attackY = 0;
  equip(w3, statusSpell([{ type: 'status', targetId: 'e1', key: 'wk', element: 'shadow', damage: 0, duration: 5, effect: 'weaken' }]), 'q');
  cast(w3, 'q', { x: 1, y: 0, targetId: 'e1' });
  stepWorld(w3, {}, DT);
  assert.equal(Math.round(100 - w3.player.hp), 6, 'weaken 应将 10 伤害削减为 6');
});

test('volatile 亡语尸爆、contagion 瘟疫传染、link 灵魂链接、execute 低血斩杀实测', () => {
  // link
  const w = makeArena();
  equip(w, statusSpell([
    { type: 'status', targetId: 'e1', key: 'lk', element: 'space', damage: 0, duration: 6, effect: 'link' },
    { type: 'status', targetId: 'e2', key: 'lk', element: 'space', damage: 0, duration: 6, effect: 'link' },
  ]), 'q');
  cast(w, 'q', { x: 1, y: 0 });
  damage(w, w.enemies[0], 20, { team: 'hero' });
  assert.equal(w.enemies[0].hp, 80);
  assert.equal(w.enemies[1].hp, 87, '灵魂链接应同步传导 65% = 13 伤');

  // execute
  const w2 = makeArena();
  equip(w2, statusSpell([
    { type: 'status', targetId: 'e1', key: 'ex', element: 'shadow', damage: 0, duration: 6, effect: 'execute', executeThreshold: 0.25 },
  ]), 'q');
  cast(w2, 'q', { x: 1, y: 0 });
  damage(w2, w2.enemies[0], 78, { team: 'hero' }); // 100 -> 22 <= 25% -> executed!
  assert.equal(w2.enemies[0].hp, 0, '低于斩杀线应直接处决');

  // volatile + contagion
  const w3 = makeArena();
  w3.enemies[0].hp = 10;
  equip(w3, statusSpell([
    { type: 'status', targetId: 'e1', key: 'vl', element: 'fire', damage: 0, duration: 6, effect: 'volatile' },
    { type: 'status', targetId: 'e1', key: 'cg', element: 'plant', damage: 1, duration: 6, effect: 'contagion' },
  ]), 'q');
  cast(w3, 'q', { x: 1, y: 0 });
  damage(w3, w3.enemies[0], 50, { team: 'hero' });
  assert.ok(w3.enemies[1].hp <= 65, `volatile 尸爆应对乙造成 >=35 伤，乙剩余 HP=${w3.enemies[1].hp}`);
  assert.ok(w3.enemies[1].statuses?.some(s => s.effect === 'contagion'), 'contagion 应将状态传染给乙');
});

test('field.reflect 弹幕反射场 + 离线编译器 hex 词条识别', () => {
  const w = makeArena();
  equip(w, statusSpell([
    { type: 'field', x: 12, y: 10, radius: 2.5, damage: 1, duration: 4, reflect: true, element: 'space' },
  ]), 'q');
  cast(w, 'q', { x: 1, y: 0 });
  w.projectiles.push({ id: 'eb', x: 12.2, y: 10, vx: -5, vy: 0, damage: 10, radius: 0.2, until: 5, team: 'enemy', hitIds: [] });
  stepWorld(w, {}, DT);
  const bolt = w.projectiles.find(b => b.id === 'eb');
  assert.ok(bolt, '反射弹体应保持存活');
  assert.equal(bolt.team, 'hero', '反射场应将敌弹转为 hero 阵营');
  assert.ok(bolt.vx > 0 && Math.abs(bolt.vx - 7) < 0.1, `vx 应反转为 +7，实际=${bolt.vx}`);

  for (const prompt of ['魅惑敌军内斗', '亡语尸爆', '瘟疫传染', '灵魂链接', '斩杀处决']) {
    const raw = normalizeSharedSpell(compileOfflineSpellFromText(prompt, { tier: 2 }));
    const res = runWorkshopRangeTrial(raw, { tier: 2 });
    assert.equal(res.ok, true, `${prompt} 编译或试演失败: ${res.errors.join(';')}`);
  }
});
