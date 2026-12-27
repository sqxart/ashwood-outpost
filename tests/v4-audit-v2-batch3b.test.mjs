/** 批次 3B 回归使用独立的内存 SQLite 会话和真实 QuickJS 试演。 */
import test from 'node:test';
import workerThreads from 'node:worker_threads';
import { syncBuiltinESMExports } from 'node:module';
import assert from 'node:assert/strict';
import { setTimeout as delay, setImmediate as nextTurn } from 'node:timers/promises';
import { WorldStore, keyAt } from '../src/store.mjs';
import { StreamingWorld, registerWorldSystems } from '../src/world.mjs';
import { buildCasterContext, castAs, stepWorld } from '../world.mjs';
import { listSimSystems, registerSimSystem, unregisterSimSystem } from '../src/sim-hooks.mjs';
import { clearChipCache, hasChipInspection, inspectChipCompatibility, chipCacheSize, setChipCacheLimit } from '../src/caster.mjs';
import { clearNemesisCache, inspectNemesisSpell, sampleNemesisSpells, equipDefector, markNonBlockingNemesis, nemesisCacheSize,
  nemesisHashReferenceSize, setNemesisCacheLimit } from '../src/nemesis.mjs';
import { shutdownInspectionPool } from '../src/inspection-pool.mjs';

const burst = "{type:'burst',x:view.target.x,y:view.target.y,radius:.6,damage:18,element:'ice'}";
const field = "{type:'field',x:view.target.x,y:view.target.y,radius:1,damage:5,duration:4,element:'ice'}";
function spell(id, ops = burst) {
  return { id, name: id, description: '试演用术式', moduleHash: id, manaCost: 60, cooldown: 4, duration: .1, tier: 2,
    source: `function step(view,event,memory){return {ops:event.type==='cast'?[${ops}]:[],memory};}` };
}

function session(t, library = []) {
  const store = new WorldStore(':memory:');
  store.saveLibrary(library);
  const game = new StreamingWorld(store);
  t.after(() => { game.cancelInspections(); store.close(); });
  return game;
}

function openWorld(game) {
  game.store.createWorld('audit', '回归测试', 'batch3b');
  game.enter('audit');
  const w = game.runtime;
  Object.assign(w, { enemies: [], props: [], companions: [], camp: { x: -100, y: -100 } });
  return w;
}

/** 依赖世界公开的待检列表，避免用固定等待时间推测完成。 */
async function drained(game) {
  const end = Date.now() + 15000;
  while (game.inspectionTasks.length) {
    assert.ok(Date.now() < end, '在途预检应随回执收敛');
    await delay(3);
  }
}

function resetCaches() { clearChipCache(); clearNemesisCache(); }
test.afterEach(async () => { await shutdownInspectionPool(); resetCaches(); });

test('冷库在同一独立线程轮转预检，另一活跃会话继续以 30Hz 步进', async t => {
  const prior = new Set(listSimSystems().map(s => s.id));
  registerWorldSystems();
  t.after(() => { for (const s of listSimSystems()) if (!prior.has(s.id)) unregisterSimSystem(s.id); });
  const b = session(t), runtime = openWorld(b);
  for (let i = 0; i < 3; i++) { b.setInput({}); b.tick(1 / 30); }
  const workers = [], times = [];
  let workerReplies = 0, trialSteps = 0, gameSteps = 0;
  const observe = worker => {
    workers.push(worker);
    worker.on('message', () => workerReplies++);
  };
  process.on('worker', observe);
  t.after(() => process.off('worker', observe));
  registerSimSystem({ id: 'batch3b-thread', step(w) { if (w === runtime) gameSteps++; else trialSteps++; } });
  t.after(() => unregisterSimSystem('batch3b-thread'));
  const a = session(t, Array.from({ length: 12 }, (_, i) => spell('cold-' + i)));
  const initialEpoch = a.epoch;
  const end = Date.now() + 15000;
  while (a.inspectionTasks.length) {
    assert.ok(Date.now() < end);
    b.setInput({});
    const start = performance.now();
    b.tick(1 / 30);
    times.push(performance.now() - start);
    await delay(1000 / 30);
  }
  assert.equal(workers.length, 1);
  assert.equal(workerReplies, a.library.length * 3);
  assert.equal(trialSteps, 0);
  assert.equal(gameSteps, times.length);
  assert.ok(gameSteps >= 2);
  const p95 = times.toSorted((a, b) => a - b)[Math.ceil(times.length * .95) - 1];
  t.diagnostic(`会话 B 共 ${times.length} 步，P95 ${p95.toFixed(2)} ms，最大 ${Math.max(...times).toFixed(2)} ms`);
  assert.ok(p95 < 7, '背景试演期间轻载会话的单步 P95 应低于 7 ms');
  assert.equal(a.epoch, initialEpoch, '尚未发布预览时，预检完成不应更新快照版本');
  const reports = a.library.map(s => {
    for (const kind of ['companion', 'anchor']) assert.ok(hasChipInspection(s, kind));
    return [inspectChipCompatibility(s), inspectChipCompatibility(s, 'anchor'), inspectNemesisSpell(s, { readyOnly: true })];
  });
  resetCaches();
  for (const [i, s] of a.library.entries()) {
    assert.deepEqual(reports[i], [inspectChipCompatibility(s), inspectChipCompatibility(s, 'anchor'), inspectNemesisSpell(s)]);
  }
  await shutdownInspectionPool();
  assert.equal(workers[0].threadId, -1);
});

test('冷池入场直接使用火弹，静态阻断不投递芯片试演', async t => {
  const cold = spell('cold'), shield = spell('shield', "{type:'shield',amount:4,duration:1}");
  assert.equal(sampleNemesisSpells([cold], { readyOnly: true })[0].moduleHash, 'nemesis-fireball-v1');
  assert.equal(inspectNemesisSpell(cold, { readyOnly: true }), null);
  const game = session(t, [cold, shield]);
  const runtime = openWorld(game), mission = { seed: 'cold' };
  markNonBlockingNemesis(mission);
  for (const target of [runtime, mission]) {
    const enemy = { id: 'defector' };
    equipDefector(target, enemy, game.library);
    assert.ok(enemy.sampledSpells[0].id !== cold.id, '冷池入场不得同步试演未预热的玩家法术');
    assert.ok(enemy.sampledSpells.every(s => s.codex || s.id === 'nemesis-fireball'));
    assert.equal(inspectNemesisSpell(cold, { readyOnly: true }), null);
  }
  const preview = game.getInspectedLibrary({ nonBlocking: true }), epoch = game.epoch;
  assert.deepEqual(game.inspectionTasks.filter(task => task.skill.id === shield.id).map(task => task.kind), ['nemesis']);
  assert.equal(inspectChipCompatibility(shield, 'anchor').blocker, 'shield');
  await drained(game);
  assert.equal(game.epoch, epoch, '试演与已展示的预览一致时保持快照版本');
  assert.equal(game.inspectedLibrary, preview);
  assert.equal(sampleNemesisSpells(game.library, { readyOnly: true })[0].id, cold.id);
});

test('取消及中途修改指纹均丢弃在途回执，其他会话仍能完成', async t => {
  const cancelled = session(t, [spell('cancel')]);
  // 此回合已向新线程投递第一项，回执尚未到达。
  await nextTurn();
  assert.equal(cancelled.inspectionTasks.length, 3);
  cancelled.cancelInspections();
  const epoch = cancelled.epoch;
  const survivor = session(t, [spell('survivor')]);
  await drained(survivor);
  assert.equal(inspectNemesisSpell(survivor.library[0], { readyOnly: true }).eligible, true);
  for (const kind of ['companion', 'anchor']) assert.equal(hasChipInspection(cancelled.library[0], kind), false);
  assert.equal(inspectNemesisSpell(cancelled.library[0], { readyOnly: true }), null);
  const changed = session(t);
  const skill = spell('changed'), old = { ...skill };
  changed.library.push(skill);
  changed.warmLibrary([skill]);
  await nextTurn();
  skill.manaCost = 8;
  await drained(changed);
  for (const s of [old, skill]) {
    for (const kind of ['companion', 'anchor']) assert.equal(hasChipInspection(s, kind), false);
    assert.equal(inspectNemesisSpell(s, { readyOnly: true }), null);
  }
  assert.equal(cancelled.epoch, epoch);
  assert.equal(cancelled.inspectionTasks.length, 0);
  changed.warmLibrary([skill]);
  await drained(changed);
  assert.equal(inspectChipCompatibility(skill).compatible, false);
  assert.equal(inspectNemesisSpell(skill, { readyOnly: true }).eligible, false);
});

test('线程创建受限时每轮只试演一项，取消的分片不回填', async t => {
  const original = workerThreads.Worker;
  let attempts = 0;
  workerThreads.Worker = function () {
    attempts++;
    throw Object.assign(new Error('测试线程权限'), { code: 'EPERM' });
  };
  syncBuiltinESMExports();
  t.after(() => { workerThreads.Worker = original; syncBuiltinESMExports(); });
  const game = session(t, [spell('fallback')]), skill = game.library[0];
  await nextTurn();
  assert.equal(attempts, 1);
  assert.equal(game.inspectionTasks.length, 2);
  assert.ok(hasChipInspection(skill, 'companion'));
  assert.equal(hasChipInspection(skill, 'anchor'), false);
  game.cancelInspections();
  await nextTurn();
  assert.equal(inspectNemesisSpell(skill, { readyOnly: true }), null);
  game.warmLibrary([skill]);
  await drained(game);
  assert.equal(inspectNemesisSpell(skill, { readyOnly: true }).eligible, true);
});

function castAtHero(w, skill) {
  let caster = w.enemies.find(e => e.id === 'caster');
  if (!caster) {
    caster = { id: 'caster', kind: 'defector', x: w.player.x + 2, y: w.player.y, z: w.player.z,
      surfaceId: w.player.surfaceId, hp: 180, maxHp: 180, stunUntil: 1000 };
    w.enemies.push(caster);
  }
  return castAs(w, buildCasterContext('nemesis', caster), skill, { targetId: 'hero' }, { rethrow: true }).id;
}
function advance(w, frames) { for (let i = 0; i < frames; i++) stepWorld(w, {}, .1); }

test('逐次释放爆发、领域与灼烧状态，来源到期后只留最近一次施法', t => {
  const w = openWorld(session(t));
  for (let i = 0; i < 5; i++) {
    w.player.hp = w.player.maxHp;
    const id = castAtHero(w, spell('cast-' + i, i % 2 ? burst : burst + ',' + field));
    assert.ok(w.ext.heroDamageByCast[id] > 0);
    const source = { castId: id, team: 'enemy', heroDamageCapPerCast: 22, casterKind: 'nemesis' };
    w.player.burnContext = { ...source };
    Object.assign(w.player, { burnUntil: w.time + .6, burnLastTick: w.time });
    w.player.statuses = [{ ...source, key: 'heat', until: w.time + .9, lastTick: w.time, dps: 1 }];
    advance(w, 3);
    assert.ok(w.ext.heroDamageByCast[id] > 0 && !w.active.length);
    advance(w, 4);
    assert.equal(w.player.burnContext, undefined);
    assert.ok(w.player.statuses.length && w.ext.heroDamageByCast[id] > 0);
    advance(w, 4);
    if (!(i % 2)) {
      assert.ok(w.fields.some(f => f.castId === id) && w.ext.heroDamageByCast[id] > 0);
      advance(w, 30);
    }
    assert.deepEqual(Object.keys(w.ext.heroDamageByCast), [id]);
  }
});

for (const legacy of [false, true]) test((legacy ? '旧档' : '新档') + '休眠领域恢复后共享 22 点额度，结束后回收', t => {
  const game = session(t), w = openWorld(game);
  const home = { x: w.player.x, y: w.player.y }, key = keyAt(home);
  const before = w.stats.damageTaken;
  const id = castAtHero(w, spell('delayed', [burst, field, field].join(',')));
  advance(w, 3);
  const used = w.ext.heroDamageByCast[id];
  assert.ok(!w.active.length && used > 0 && used < 22 && w.fields.some(f => f.castId === id));
  w.player.x += 256;
  game.syncChunks();
  assert.deepEqual(game.store.world('audit').state.ext.dormantCastChunks[key], [id]);
  assert.ok(!w.fields.some(f => f.castId === id));
  advance(w, 4);
  assert.equal(w.ext.heroDamageByCast[id], used);
  game.save();
  if (legacy) {
    // 保留历史区块原文，仅去掉旧版本从未写过的世界级索引和版本。
    game.store.db.prepare("UPDATE worlds SET state=json_remove(state,'$.ext.dormantCastChunks','$.castLedgerVersion') WHERE id=?").run('audit');
    game.store.invalidateBaseline('audit');
  }
  const restored = new StreamingWorld(game.store);
  t.after(() => restored.cancelInspections());
  const r = restored.runtime;
  assert.deepEqual(r.ext.dormantCastChunks[key], [id]);
  Object.assign(r.player, home);
  restored.syncChunks();
  assert.equal(r.ext.dormantCastChunks, undefined);
  assert.ok(r.fields.some(f => f.castId === id));
  advance(r, 30);
  assert.equal(r.ext.heroDamageByCast[id], 22);
  advance(r, 15);
  assert.ok(Math.abs(r.stats.damageTaken - before - 22) < 1e-8);
  assert.deepEqual(r.ext.heroDamageByCast, { [id]: 22 });
});

test('多会话共享有界 LRU，热点和同哈希不同预算的报告分别处理', async t => {
  setChipCacheLimit(4); setNemesisCacheLimit(4);
  t.after(() => { setChipCacheLimit(); setNemesisCacheLimit(); });
  for (let i = 0; i < 7; i++) {
    await drained(session(t, [spell('session-' + i)]));
    assert.ok(chipCacheSize() <= 4 && nemesisCacheSize() <= 4 && nemesisHashReferenceSize() <= 4);
  }
  resetCaches();
  const skills = Array.from({ length: 5 }, (_, i) => spell('lru-' + i));
  const reports = skills.slice(0, 4).map(s => [inspectChipCompatibility(s), inspectNemesisSpell(s)]);
  assert.equal(inspectChipCompatibility(skills[0]), reports[0][0]);
  assert.equal(inspectNemesisSpell({ moduleHash: skills[0].moduleHash }), reports[0][1]);
  inspectChipCompatibility(skills[4]); inspectNemesisSpell(skills[4]);
  assert.ok(hasChipInspection(skills[0], 'companion'));
  assert.equal(hasChipInspection(skills[1], 'companion'), false);
  assert.equal(inspectNemesisSpell(skills[1], { readyOnly: true }), null);
  assert.equal(inspectNemesisSpell({ moduleHash: skills[1].moduleHash }, { readyOnly: true }), null);
  assert.deepEqual([inspectChipCompatibility(skills[1]), inspectNemesisSpell(skills[1])], reports[1]);
  const cheap = { ...skills[1], manaCost: 8 };
  assert.equal(inspectChipCompatibility(cheap).compatible, false);
  assert.equal(inspectNemesisSpell(cheap).eligible, false);
  assert.equal(inspectNemesisSpell({ moduleHash: cheap.moduleHash }, { readyOnly: true }), null);
  assert.equal(inspectNemesisSpell(skills[1]).eligible, true);
  assert.deepEqual([chipCacheSize(), nemesisCacheSize(), nemesisHashReferenceSize()], [4, 4, 3]);
});
