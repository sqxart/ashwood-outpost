import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { getQuickJS } from 'quickjs-emscripten';
import { evaluate, handlesAbilityEvent, hasQuickJSInstance, initAbilityRuntime, setQuickJSInstance, setSeedSpells } from '../ability.mjs';
import { inspectionKey } from '../src/caster.mjs';
import { createInlineInspectionRunner } from '../src/inspection-adapter.mjs';
import { GENERATOR_VERSION, GENERATOR_VERSION_V4 } from '../src/generator.mjs';
import { MemoryStore } from '../src/memory-store.mjs';
import { listSimSystems, unregisterSimSystem } from '../src/sim-hooks.mjs';
import { getWorldFixtures, layeredRuntime, setWorldFixtures, StreamingWorld } from '../src/world.mjs';

const cloneJson = value => JSON.parse(JSON.stringify(value));

// 用模块解析器识别静态边，源码字符串和注释不会被当成导入。
async function checkBrowserModules(root) {
  const files = ['src/world.mjs', 'src/snapshot-encoder.mjs', 'src/memory-store.mjs', 'ability.mjs'];
  const forbidden = /^(?:node:|quickjs-emscripten(?:\/|$))|(?:^|\/)(?:store|maintenance-agent|inspection-pool|model|providers)\.mjs$/;
  const context = vm.createContext({ URL, TextEncoder, TextDecoder, structuredClone, setTimeout, clearTimeout, crypto: globalThis.crypto });
  const modules = new Map();
  function scan(url) {
    if (modules.has(url.href)) return;
    const module = new vm.SourceTextModule(readFileSync(url, 'utf8'), {
      context, identifier: url.href, initializeImportMeta: meta => { meta.url = url.href; },
    });
    modules.set(url.href, module);
    for (const { specifier } of module.moduleRequests) {
      assert.doesNotMatch(specifier, forbidden, url.href);
      assert.match(specifier, /^\.{1,2}\//, url.href);
      scan(new URL(specifier, url));
    }
  }
  for (const file of files) scan(new URL(file, root));
  const entry = new vm.SourceTextModule(files.map(file => 'import "./' + file + '";').join('\n'), {
    context, identifier: root.href,
  });
  await entry.link((specifier, importer) => modules.get(new URL(specifier, importer.identifier).href));
  await entry.evaluate();
  assert.equal(modules.get(new URL('ability.mjs', root).href).namespace.hasQuickJSInstance(), false);
  const world = modules.get(new URL('src/world.mjs', root).href).namespace;
  assert.deepEqual(world.getWorldFixtures(), { library: [], seedSpells: [] });
}

test('浏览器入口的静态依赖闭包可以在没有 Node 全局对象时装载', async () => {
  const root = new URL('../', import.meta.url);
  if (vm.SourceTextModule) return checkBrowserModules(root);
  const run = spawnSync(process.execPath, ['--experimental-vm-modules', '--input-type=module', '-', root.href], {
    encoding: 'utf8',
    input: `import assert from 'node:assert/strict';
      import { readFileSync } from 'node:fs';
      import vm from 'node:vm';
      await (${checkBrowserModules})(new URL(process.argv[2]));`,
  });
  assert.ifError(run.error);
  assert.equal(run.status, 0, run.stderr);
});

test('可替换 QuickJS 和种子事件映射，清空时仍保留哨戒协议 v1', async t => {
  const quickjs = await getQuickJS();
  const { seedSpells } = getWorldFixtures();
  t.after(() => initAbilityRuntime({ quickjs, seedSpells }));

  const source = 'function step(view,event,memory){return {ops:[],memory:{type:event.type}};}';
  const sentry = "function step(view,event,memory){return {memory:memory,ops:event.type==='cast'?[{type:'beam',x2:view.hero.x+view.aim.x*10,y2:view.hero.y+view.aim.y*10,width:0.6,damage:12,element:'lightning'}]:[]};}";
  const fire = seedSpells.find(skill => skill.id === 'seed-fire');
  assert.equal(hasQuickJSInstance(), true);
  assert.equal(handlesAbilityEvent(fire.source, 'tick'), false);
  assert.deepEqual(evaluate(source, {}, { type: 'cast' }), { ops: [], memory: { type: 'cast' } });

  setSeedSpells([{ id: 'seed-fire', source }, { id: 'seed-fire', source: sentry }]);
  assert.equal(handlesAbilityEvent(fire.source, 'tick'), true);
  assert.equal(handlesAbilityEvent(source, 'cast'), true);
  assert.equal(handlesAbilityEvent(source, 'impact'), true);
  assert.equal(handlesAbilityEvent(source, 'tick'), false);
  assert.throws(() => setSeedSpells(null), TypeError);
  setSeedSpells();
  assert.equal(handlesAbilityEvent(source, 'tick'), true);
  assert.equal(handlesAbilityEvent(sentry, 'cast'), true);
  assert.equal(handlesAbilityEvent(sentry, 'impact'), false);

  setQuickJSInstance(null);
  assert.equal(hasQuickJSInstance(), false);
  assert.throws(() => evaluate(source, {}, { type: 'cast' }), /QuickJS 运行时尚未初始化，请先调用 setQuickJSInstance 或 initAbilityRuntime/);
  initAbilityRuntime({ quickjs });
  assert.deepEqual(evaluate(source, {}, { type: 'impact' }), { ops: [], memory: { type: 'impact' } });
});

test('默认法术夹具支持部分注入，并隔离输入、读取结果与新建法术库', t => {
  const original = getWorldFixtures();
  t.after(() => setWorldFixtures(original));
  const library = [{ ...original.library[0], details: { value: 1 } }];
  setWorldFixtures({ library });
  library[0].details.value = 2;
  const injected = getWorldFixtures();
  injected.library[0].details.value = 3;
  assert.equal(getWorldFixtures().library[0].details.value, 1);
  assert.deepEqual(injected.seedSpells, original.seedSpells);
  assert.equal(layeredRuntime().skills[0].details.value, 1);
});

test('浏览器预检按会话轮转，并检查关闭状态、法术指纹和取消', async () => {
  const runner = createInlineInspectionRunner();
  const kind = 'companion';
  const skill = { source: "function step(){return {ops:[{type:'shift'}],memory:{}};}" };
  const owners = [new MemoryStore(), new MemoryStore(), new MemoryStore()].map(store => ({ store }));
  owners[2].store.close();
  const calls = [];
  function submit(owner, label, key = inspectionKey(skill, kind)) {
    return new Promise(resolve => runner.runInspectionTask({ owner, skill, kind, key }, reply => {
      calls.push(label);
      resolve(reply);
    }));
  }
  const replies = [submit(owners[0], '甲一'), submit(owners[0], '甲二', '过期指纹'),
    submit(owners[1], '乙'), submit(owners[2], '已关闭')];
  const cancelled = { store: new MemoryStore() };
  runner.runInspectionTask({ owner: cancelled, skill, kind, key: inspectionKey(skill, kind) }, () => assert.fail('已取消的任务仍收到回执'));
  runner.cancelOwnerInspections(cancelled);
  assert.deepEqual(calls, []);
  const [first, stale, second, closed] = await Promise.all(replies);
  assert.deepEqual(calls, ['甲一', '乙', '已关闭', '甲二']);
  assert.equal(first.result.blocker, 'shift');
  assert.equal(second.result.blocker, 'shift');
  assert.match(stale.error, /法术定义已变更/);
  assert.match(closed.error, /会话已关闭/);
});

test('内存存储保持检查点、蓝图修订、休眠行和事务回滚契约', t => {
  const store = new MemoryStore();
  t.after(() => store.close());
  assert.equal(store.filename, ':memory:');
  assert.equal(store.db, null);
  assert.throws(() => store.createWorld('ABYSS', null, 'seed'), /编号/);
  assert.throws(() => store.createWorld('empty', null, ''), /种子/);
  assert.throws(() => store.createWorld('bad', null, 'seed', 'persistent', 'v99'), /生成版本/);
  store.createWorld('grove', '林地', 'seed', 'persistent', GENERATOR_VERSION, { traits: ['wet', false] });
  store.createWorld('ABYSS', '深渊', 'seed', 'abyss');
  const world = store.world('grove');
  assert.deepEqual(world.worldModifiers, { traits: ['wet'] });
  assert.equal(store.worldCount(), 2);
  assert.equal(store.visit(world.id, '0,0'), true);
  assert.equal(store.visit(world.id, '0,0'), false);
  assert.deepEqual(store.worlds().map(row => [row.id, row.visited]), [['grove', 1]]);

  const removedSkill = '旧术式"一';
  const state = { ...world.state, time: 1, equipped: removedSkill };
  const entities = [
    { id: 'crate', kind: 'crate', x: 1, y: 1, hp: 0 },
    { id: 'beacon', kind: 'beacon', x: 2, y: 1, active: [] },
    { id: 'rusher', kind: 'rusher', x: 33, y: 1, hp: 0, nav: {}, statuses: [{ castId: 'cast-1', abilityId: removedSkill }] },
    { id: 'ranger', kind: 'ranger', x: 33, y: 2, hp: '0' },
    { id: 'decoy', kind: 'decoy', x: 2, y: 3, skillId: removedSkill },
  ];
  const chunks = new Map([['0,0', { time: 1, active: [{ caster: 'hero', skillId: removedSkill }] }], ['1,0', { time: 1 }]]);
  assert.equal(store.checkpoint(world, state, entities, chunks), true);
  assert.equal(store.checkpoint(world, state, entities, chunks), false);
  assert.equal(store.session(), 'grove');
  assert.equal(store.entity(world.id, 'rusher').nav, undefined);
  assert.deepEqual(store.entities(world.id, '1,0').map(entity => entity.id), ['rusher', 'ranger']);
  assert.equal(store.entitiesByIds(world.id, ['rusher', 'rusher', 'missing']).size, 1);
  assert.equal(store.chunkJsonByKeys(world.id, ['0,0']).get('0,0'), JSON.stringify(chunks.get('0,0')));
  assert.deepEqual(store.counts(world.id), { destroyed: 1, beacons: 1, kills: 1 });
  const live = store.counts(world.id);
  store.liveCounts(world.id, [{ ...entities[1], active: false }, { ...entities[3], hp: 0 }], live);
  assert.deepEqual(live, { destroyed: 1, beacons: 0, kills: 2 });
  assert.deepEqual(store.listDormantCastRows(world.id).map(row => [row.key, row.entity]), [['0,0', 0], ['1,0', 1]]);

  assert.equal(store.setWorldBlueprint(world.id, 1, { shape: 'base' }), 1);
  const gen = store.setChunkGen(world.id, '0,0', GENERATOR_VERSION, 3);
  assert.deepEqual(store.setChunkGen(world.id, '0,0', GENERATOR_VERSION_V4, 1), gen);
  assert.equal(store.saveWorldBlueprintRevision(world.id, '{"shape":"next"}'), 4);
  assert.deepEqual(store.getWorldBlueprint(world.id), { shape: 'next' });
  assert.deepEqual(store.getWorldBlueprint(world.id, 1), { shape: 'base' });
  assert.throws(() => store.saveWorldBlueprintRevision(world.id, null, 3), /修订号/);

  store.saveLibrary([{ id: removedSkill }]);
  store.saveProfileState({ tier: 3 });
  const ledgerEntry = { at: '2026-01-01', kind: 'upgrade', rp: 1, salvage: 2, note: '测试' };
  store.appendLedger(ledgerEntry);
  store.markSkillRemoval(removedSkill);
  const before = store.exportSnapshot();
  assert.throws(() => store.transaction(() => {
    store.createWorld('rollback', '回滚', 'seed');
    store.checkpoint(world, { time: 9 }, [{ ...entities[0], hp: 8 }], new Map([['0,0', { time: 9 }]]), null, ['rusher']);
    store.setChunkGen(world.id, '1,0', GENERATOR_VERSION_V4, 4);
    store.saveWorldBlueprintRevision(world.id, { shape: 'rollback' });
    store.visit(world.id, '1,0');
    store.finishSkillRemoval(world.id, removedSkill);
    store.saveLibrary([]);
    store.saveProfileState({ tier: 4 });
    store.appendLedger(ledgerEntry);
    assert.equal(store.isTransaction, true);
    assert.equal(store.session(), null);
    assert.equal(store.savedLocation, 'grove');
    assert.deepEqual(store.counts(world.id), { destroyed: 0, beacons: 1, kills: 0 });
    store.committed.push(() => assert.fail('回滚后发布了回调'));
    throw new Error('回滚检查');
  }), /回滚检查/);
  assert.deepEqual(store.exportSnapshot(), before);
  assert.equal(store.isTransaction, false);
  store.transaction(() => {
    store.appendLedger(ledgerEntry);
    store.committed.push(() => {
      assert.equal(store.isTransaction, false);
      assert.equal(store.listLedger(1)[0].seq, 2);
    });
  });

  store.cleanSkillRows(removedSkill, world.id, (value, isEntity) => {
    if (isEntity && value.kind === 'decoy') return null;
    if (isEntity) delete value.statuses;
    else if (value.active) value.active = [];
    else delete value.equipped;
    return value;
  });
  assert.equal(store.world(world.id).state.equipped, undefined);
  assert.deepEqual(store.chunk(world.id, '0,0').active, []);
  assert.equal(store.entity(world.id, 'decoy'), null);
  assert.deepEqual(store.listDormantCastRows(world.id), []);
  assert.deepEqual(store.pendingSkillRemovals(world.id), [removedSkill]);
  assert.deepEqual(store.counts(world.id), { destroyed: 1, beacons: 1, kills: 1 });
});

test('StreamingWorld 在内存中移动、挥剑、真实施法并从 JSON 继续模拟', t => {
  const existing = new Set(listSimSystems().map(system => system.id));
  t.after(() => {
    for (const system of listSimSystems()) if (!existing.has(system.id)) unregisterSimSystem(system.id);
  });
  const store = new MemoryStore();
  const game = new StreamingWorld(store, { registerSystems: true, startTier: 3 });
  t.after(() => { game.cancelInspections(); store.close(); });
  game.profile.change('trial', '完成第五试炼层', profile => { profile.trials.T5 = { cleared: true, clears: 1 }; });
  game.create('batch-two', '内存前哨', 'batch-two');
  assert.equal(store.session(), 'batch-two');

  const w = game.runtime, p = w.player, dt = 1 / 30;
  const startY = p.y;
  const movement = {
    epoch: game.movement.epoch, session: 'batch-two-movement', baseSession: null, claim: true,
    commands: Array.from({ length: 10 }, (_, index) => ({ seq: index + 1, x: 0, y: -1, dt })),
  };
  assert.equal(game.setInput({ movement }), true);
  for (const command of movement.commands) game.tick(command.dt);
  assert.equal(game.movement.ack, 10);
  assert.ok(p.y < startY - 1);
  const target = { x: p.x, y: p.y - 3, z: p.z };
  assert.equal(game.attack(target), true);
  game.tick(dt);
  assert.ok(w.effects.some(effect => effect.kind === 'slash'));

  const mana = p.mana;
  assert.equal(game.cast('q', target), true);
  assert.ok(w.player.mana < mana);
  assert.ok(w.fields.some(field => field.castId === w.active[0]?.id));
  const beforeTick = w.time;
  game.tick(dt);
  assert.ok(w.time > beforeTick);

  game.profile.grant({ salvage: 20 }, 'test-reward', '取得强化材料');
  const maxHp = w.player.maxHp;
  assert.equal(game.upgrade('maxHp').level, 1);
  assert.ok(w.player.maxHp > maxHp);
  w.props.find(entity => entity.kind === 'beacon').active = true;
  w.enemies.find(entity => entity.kind === 'rusher').hp = 0;
  game.save();
  const checkpoint = store.world(game.world.id).state;
  const counts = store.counts(game.world.id);
  assert.deepEqual(counts, { destroyed: 0, beacons: 1, kills: 1 });

  const snapshot = cloneJson(store.exportSnapshot());
  assert.equal(snapshot.version, 1);
  const restoredStore = MemoryStore.fromSnapshot(snapshot);
  assert.deepEqual(restoredStore.exportSnapshot(), snapshot);
  assert.equal(restoredStore.savedLocation, game.world.id);
  assert.equal(restoredStore.baselines.size, 0);
  assert.deepEqual(restoredStore.worlds(), store.worlds());
  const restored = new StreamingWorld(restoredStore, { registerSystems: true });
  t.after(() => { restored.cancelInspections(); restoredStore.close(); });

  assert.equal(restored.world.id, game.world.id);
  assert.deepEqual(cloneJson(restored.runtime.player), checkpoint.player);
  assert.equal(restored.runtime.time, checkpoint.time);
  assert.deepEqual(restored.library, game.library);
  assert.deepEqual(restored.profile.state, game.profile.state);
  assert.deepEqual(restored.profile.ledger(), game.profile.ledger());
  const worldList = worlds => worlds.map(({ updated_at, ...row }) => row);
  assert.deepEqual(worldList(restoredStore.worlds()), worldList(store.worlds()));
  assert.deepEqual(restoredStore.counts(game.world.id), counts);

  const resumed = restored.runtime;
  const readyAt = resumed.player.cooldowns.q;
  const stepsToReady = Math.ceil((readyAt - resumed.time) / dt) + 2;
  for (let step = 0; step < stepsToReady && resumed.time < readyAt; step++) {
    restored.setInput({});
    restored.tick(dt);
  }
  assert.ok(resumed.time >= readyAt && resumed.time > checkpoint.time);
  const { x, y, z, mana: resumedMana } = resumed.player;
  assert.equal(restored.cast('q', { x, y: y - 3, z }), true);
  assert.ok(resumed.player.mana < resumedMana);
  assert.ok(resumed.fields.some(field => field.castId === resumed.active.at(-1)?.id));
});
