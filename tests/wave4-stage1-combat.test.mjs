import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { WorldStore } from '../src/store.mjs';
import { StreamingWorld, layeredRuntime } from '../src/world.mjs';
import { ENCOUNTER_SYSTEM_ID, registerEncountersSystem } from '../src/encounters.mjs';
import { registerSimSystem, unregisterSimSystem } from '../src/sim-hooks.mjs';
import { MovementPrediction, playerSpeedScale, mobilityDefaults } from '../src/movement.mjs';
import { evaluateZoneModifiers, computeStaticModifiers } from '../src/modifiers.mjs';
import { cast, stepWorld, swordAttack, triggerDash, makeChallenge, WEAPONS } from '../world.mjs';

const fixture = name => JSON.parse(readFileSync(new URL('../fixtures/' + name, import.meta.url), 'utf8'));
const seeds = fixture('seed-spells.json');
const lightning = seeds.find(s => s.id === 'seed-lightning');
const near = (actual, expected) => assert.ok(Math.abs(actual - expected) < 1e-8, `${actual} ≠ ${expected}`);

function database(t) {
  const dir = mkdtempSync(join(tmpdir(), 'ashwood-stage1-'));
  const file = join(dir, 'worlds.sqlite');
  const stores = [];
  t.after(() => {
    for (const s of stores) if (s.db.isOpen) s.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return () => {
    const store = new WorldStore(file);
    stores.push(store);
    return store;
  };
}

function arena(weapon = 'balanced') {
  const w = layeredRuntime([]);
  w.space = { structures: [] };
  Object.assign(w.player, { x: 40, y: 40, weapon });
  return w;
}
function target(id, dx, dy = 0, extra = {}) {
  return { id, kind: 'rusher', name: id, x: 40 + dx, y: 40 + dy, z: 0, surfaceId: 'terrain',
    hp: 100, maxHp: 100, homeX: 40 + dx, homeY: 40 + dy, ...extra };
}
const aim = { targetX: 46, targetY: 40, targetZ: 0 };
function finisher(w) {
  w.player.comboStep = 2; w.player.comboUntil = w.time + 1; w.player.upgrades.swordFinisher = 1;
  swordAttack(w, aim);
  return w.effects.findLast(e => e.kind === 'slash');
}

test('法术事务只挂起挑战箱，真实档案在恢复、领取与旧检查点重放后各发奖一次', t => {
  registerEncountersSystem();
  t.after(() => unregisterSimSystem(ENCOUNTER_SYSTEM_ID));
  const open = database(t);
  let g = new StreamingWorld(open(), { startTier: 4 });
  g.setDifficulty('standard');
  g.startMission('T1');
  const p = g.runtime.player, chest = { id: 'reward-crate', name: '挑战箱', kind: 'crate', challengeChest: true,
    chestState: 'sealed', hp: 12, maxHp: 36, ward: 'magic', x: p.x, y: p.y - 2, z: p.z, surfaceId: p.surfaceId };
  g.runtime.enemies = []; g.runtime.props = [chest];
  g.recordSkill(lightning); g.equip(lightning.id, 'q');
  const before = structuredClone(g.profile.state);
  g.cast('q', chest);
  const broken = g.runtime.props.find(e => e.id === chest.id);
  assert.equal(broken.hp, 0); assert.equal(broken.pendingChestClaim, true);
  assert.equal(broken.chestState, 'sealed'); assert.ok(!broken.salvaged);
  assert.equal(g.profile.state.researchPoints, before.researchPoints);
  // cast() has checkpointed the committed spell, before the next host tick.
  g.store.close(); g = new StreamingWorld(open());
  g.setInput({}); g.tick(.033);
  const claimed = g.runtime.props.find(e => e.id === chest.id);
  assert.equal(claimed.chestState, 'claimed'); assert.equal(claimed.salvaged, true);
  assert.ok(!Object.hasOwn(claimed, 'pendingChestClaim'));
  const [choice] = g.profile.state.relics.pendingChoices;
  assert.equal(choice.options.length, 3);
  g.chooseRelic(choice.choiceId, choice.options[0].id);
  // Simulate a world checkpoint older than the persisted profile.
  Object.assign(claimed, { chestState: 'sealed', salvaged: false, pendingChestClaim: true });
  g.save(); g.store.close(); g = new StreamingWorld(open());
  g.setInput({}); g.tick(.033); g.tick(.033);
  assert.equal(g.profile.state.researchPoints, before.researchPoints);
  assert.equal(g.profile.state.salvage, before.salvage + 28);
  assert.equal(g.profile.state.relics.pendingChoices.length, 0);
  assert.equal(g.profile.ledger().filter(e => e.kind === 'relic-offer').length, 1);
  assert.equal(g.profile.ledger().filter(e => e.kind === 'challenge-chest').length, 1);
});

test('默认库保留原七项顺序，老库 T4 获赠并实际施放植物图腾，居中压板永久开锁', t => {
  const open = database(t), original = fixture('library.json');
  let g = new StreamingWorld(open(), { startTier: 4 });
  assert.deepEqual(g.library.slice(0, -1), original); assert.equal(g.library.at(-1).id, 'seed-plant');
  g.store.saveLibrary(original); g.store.close(); g = new StreamingWorld(open());
  g.startMission('T4');
  assert.match(g.message, /获赠.*植物图腾/);
  g.equip('seed-plant', 'q');
  const w = g.runtime, p = w.player;
  const pad = { id: 'central-pad', kind: 'plant-pad', trigger: 'plant-decoy', radius: 1, x: p.x, y: p.y-1.6, z: p.z, surfaceId: p.surfaceId };
  w.props = [pad]; w.enemies = [];
  g.cast('q', pad); g.setInput({}); g.tick(.033);
  const plate = w.props.find(e => e.id === pad.id), totem = w.props.find(e => e.kind === 'decoy');
  near(totem.x, plate.x); near(totem.y, plate.y);
  assert.equal(plate.active, true); assert.equal(w.ext.unlockedPads[pad.id], true);
  w.props = [plate]; w.active = []; g.tick(.033);
  assert.equal(plate.active, false); assert.equal(w.ext.unlockedPads[pad.id], true);
  g.camp(); g.startMission('T4'); assert.doesNotMatch(g.message, /获赠/);
  assert.equal(g.store.library().filter(s => s.id === 'seed-plant').length, 1);
  g.camp();
  const plant = seeds.find(skill => skill.id === 'seed-plant');
  g.store.saveLibrary([{ ...plant, source:plant.source.replace("element:'plant'", "element:'fire'") }]);
  g.store.close(); g = new StreamingWorld(open()); g.startMission('T4');
  assert.match(g.message, /获赠/); assert.equal(g.library.length, 2);
  assert.equal(g.library[1].source, plant.source); assert.notEqual(g.library[0].id, g.library[1].id);
});

test('同 tick 按下、松开、改变指针仍只向按下点挥剑一次', t => {
  const g = new StreamingWorld(database(t)(), { startTier: 4 }); g.startMission('T1');
  const w = g.runtime, { x, y } = w.player;
  g.attack({ x: x - 2, y }); g.setInput({ attack: false, aimX: 1, aimY: 0 });
  g.tick(.033); assert.equal(w.player.comboStep, 1);
  near(Math.cos(w.effects.find(e => e.kind === 'slash').angle), -1);
  for (let i = 0; i < 12; i++) g.tick(.033);
  assert.equal(w.player.comboStep, 1); assert.equal(g.pendingAttack, null);
});

test('挥剑和真实施法后疾跑限速半秒，区外圣物与区内奇观相乘', () => {
  for (const perform of [w => swordAttack(w, aim), w => {
    w.skills = [{ ...lightning, slot: 'q' }]; cast(w, 'q', aim);
  }]) {
    const w = arena();
    stepWorld(w, { x: 1, sprint: true }, .1); near(w.player.x, 41.15);
    perform(w); near(w.player.combatMoveUntil, w.time + .5);
    for (let i = 0; i < 5; i++) stepWorld(w, { x: 1, sprint: true }, .1);
    near(w.player.x, 44.90);
    stepWorld(w, { x: 1, sprint: true }, .1); near(w.player.x, 46.05);
  }
  const w = arena(), p = w.player;
  p.bonuses = computeStaticModifiers({ relics: { equipped: ['boots'], owned: [{ id: 'boots', modifiers: { moveSpeedScale: 1.1 } }] } });
  w.props = [{ kind: 'gale-rift', x: 70, y: 40 }];
  p.zone = evaluateZoneModifiers(w);
  near(p.zone.moveSpeedScale, 1);
  stepWorld(w, { x: 1 }, .1); near(p.x, 40 + .75 * 1.1);
  w.props[0].x = p.x; p.zone = evaluateZoneModifiers(w);
  near(playerSpeedScale(p), 1.1 * 1.35); near(playerSpeedScale(p, { speedScale: 2 }), 2);
});

test('双闪分段滑行、第三次耗尽、每格 1.8 秒回充，无输入也走完 3.33 米', () => {
  const w = arena(), p = w.player;
  p.cooldowns.melee = 2;
  assert.ok(triggerDash(w, { dx: 9, dy: 0 })); assert.equal(p.x, 40); assert.equal(p.cooldowns.melee, 0);
  assert.equal(p.invulnerable, .26); assert.equal(p.dashCharges, 1);
  stepWorld(w, {}, .09); near(p.x, 40 + 18.5 * .09);
  assert.equal(triggerDash(w, { dx: 0, dy: 1 }), false);
  stepWorld(w, {}, .1); near(p.x, 43.33);
  assert.ok(triggerDash(w, { dx: 0, dy: 1 })); near(p.dashRechargeAt, 1.8);
  stepWorld(w, {}, .09); stepWorld(w, {}, .1); near(p.y, 43.33);
  assert.equal(triggerDash(w, { x: 1, y: 0 }), false);
  w.time = 1.79; stepWorld(w, {}, .02); assert.equal(p.dashCharges, 1); near(p.dashRechargeAt, 3.6);
  w.time = 3.59; stepWorld(w, {}, .02); assert.equal(p.dashCharges, 2); assert.equal(p.dashRechargeAt, 0);
  const challenge = makeChallenge(w);
  for (const [key, value] of Object.entries(mobilityDefaults)) assert.equal(challenge.player[key], value);
});

test('预测与 30Hz 权威在二连闪、重复包及未确认回放中逐帧重合', t => {
  const g = new StreamingWorld(database(t)(), { startTier: 4 }); g.startMission('T1');
  const w = g.runtime, pred = new MovementPrediction('stage1-dash');
  w.enemies = []; w.props = []; w.obstacles = []; w.space = { structures: [] };
  const sx = w.player.x, sy = w.player.y;
  pred.reconcile(g.snapshot());
  const samePose = (a, b) => { near(a.x, b.x); near(a.y, b.y); };
  let firstAck = 0;
  for (let frame = 0; frame < 27; frame++) {
    const dash = frame === 0 ? { dx: 1, dy: 0 } : frame === 11 || frame === 24 ? { dx: 0, dy: 1 } : null;
    pred.advance({ dash }, .017);
    if (frame % 4 === 2) {
      const packet = pred.packet();
      assert.ok(g.setInput({ movement: packet })); assert.ok(g.setInput({ movement: packet }));
      g.tick(.033);
      samePose(pred.position, w.player);
      assert.ok(g.movement.ack > firstAck); firstAck = g.movement.ack;
    }
    if (frame % 2 === 1) {
      const before = { ...pred.position };
      pred.reconcile(g.snapshot()); samePose(pred.position, before);
    }
  }
  g.setInput({ movement: pred.packet() }); g.tick(.033); pred.reconcile(g.snapshot());
  samePose(pred.position, w.player); near(w.player.x - sx, 3.33); near(w.player.y - sy, 3.33);
  assert.equal(w.player.dashCharges, 0); assert.equal(pred.pending.length, 0);
  assert.equal(w.effects.filter(e => e.kind === 'dash').length, 2);
});

test('同层前摇、冲锋、敌弹或临近预警触发极限闪避，跨层与过期威胁排除', () => {
  const threats = [
    ['enemies', target('windup', 4.8, 0, { windup: 2.5 })],
    ['enemies', target('rush', 3, 0, { rush: 2.8 })],
    ['projectiles', { x: 42.7, y: 40, team: 'enemy', until: 3 }],
    ['effects', { kind: 'telegraph', x: 42, y: 40, radius: 1.5, until: 2.5 }],
  ];
  for (const [list, threat] of threats) {
    const w = arena(), p = w.player; w.time = 2; p.mana = 20; w[list] = [threat];
    assert.ok(triggerDash(w, { x: 1, y: 0 })); near(p.mana, 38); assert.equal(p.focusStacks, 1);
    near(p.dashRechargeAt, 2.9); near(p.perfectDodgeUntil, 2.6); near(p.perfectDodgeCooldownUntil, 2.55);
    assert.ok(w.effects.some(e => e.kind === 'perfect-dodge')); assert.match(w.journal.at(-1).text, /回复 18 魔力/);
    w.time = 2.15; assert.ok(triggerDash(w, { x: 0, y: 1 })); near(p.mana, 38);
  }
  const w = arena(); w.time = 2; w.player.mana = 20;
  w.enemies = [target('upper', 0, 0, { z: 4, surfaceId: 'upper', rush: 4 }), target('early', 2, 0, { windup: 2.6 })];
  w.effects = [{ kind: 'telegraph', x: 40, y: 40, radius: 2, until: 1.9 }];
  assert.ok(triggerDash(w, aim)); assert.equal(w.player.mana, 20);
});

test('跨充能时刻的合包保留按下沿直到权威到账，回放全程不回拉', t => {
  const g = new StreamingWorld(database(t)(), { startTier: 4 }); g.startMission('T1');
  const w = g.runtime, p = w.player, pred = new MovementPrediction('recharge-edge');
  w.enemies = []; w.props = []; w.obstacles = []; w.space = { structures: [] }; w.time = 1.74;
  Object.assign(p, {dashCharges:0,dashRechargeAt:1.8});
  pred.reconcile(g.snapshot()); pred.beginInput();
  pred.advance({}, .075); pred.advance({dash:{dx:1,dy:0}}, .02);
  const wanted = pred.position.x; near(wanted, p.x + .37);
  g.setInput({ movement:pred.packet() });
  for (let i=0; i<4; i++) {
    g.tick(.033); pred.reconcile(g.snapshot()); near(pred.position.x,wanted);
  }
  near(p.x,wanted); assert.equal(pred.pending.length,0); assert.equal(p.dashCharges,0);
});

test('独立闪避请求能在没有移动命令时走完，并拒绝旧会话', t => {
  const g = new StreamingWorld(database(t)(), { startTier: 4 }); g.startMission('T1');
  const w = g.runtime, p = w.player, pred = new MovementPrediction('direct-dash');
  w.enemies = []; w.props = []; w.obstacles = []; w.space = {structures:[]};
  pred.reconcile(g.snapshot()); pred.beginInput();
  assert.equal(g.dash({dx:1,dy:0,movement:pred.packet()}),true);
  const x=p.x;
  for(let i=0;i<8;i++)g.tick(.033);
  near(p.x,x+3.33); assert.equal(p.dashCharges,1);
  const stale={...pred.packet(),epoch:'retired'};
  assert.equal(g.dash({dx:1,dy:0,movement:stale}),false); assert.equal(p.dashCharges,1);
});

test('带有突刺状态的快照重放未确认命令，客户端与权威共享完整突刺距离', t => {
  const g = new StreamingWorld(database(t)(), { startTier: 4 }); g.startMission('T1'); g.setWeapon('rapier');
  const w=g.runtime, p=w.player, pred=new MovementPrediction('lunge');
  w.enemies=[]; w.props=[]; w.obstacles=[]; w.space={structures:[]};
  pred.reconcile(g.snapshot()); pred.advance({dash:{dx:0,dy:1}},.02);
  g.setInput({movement:pred.packet()}); g.attack({x:p.x+5,y:pred.position.y}); g.setInput({attack:false});
  g.tick(.033); assert.equal(p.lungeSpeed,24); assert.equal(p.dashUntil,0);
  const start=p.x;
  pred.advance({},.07);
  pred.reconcile(g.snapshot()); near(pred.position.x,start+24*.07);
  g.setInput({movement:pred.packet()}); g.tick(.033); near(p.x,pred.position.x);
  pred.reconcile(g.snapshot()); pred.advance({},.09);
  g.setInput({movement:pred.packet()}); g.tick(.033); near(p.x,start+3.84); near(pred.position.x,p.x);
});

test('三剑未专精的第三段保留 1.4 倍与原扇面，整备购买、应用、重载一致', t => {
  for (const [id, weapon] of Object.entries(WEAPONS)) {
    const w = arena(id); w.player.comboStep = 2; w.player.comboUntil = 1;
    const e = target('front', 2); w.enemies = [e];
    swordAttack(w, aim);
    const slash = w.effects.find(f => f.kind === 'slash');
    assert.equal(w.player.x, 40); near(100 - e.hp, weapon.damage * 1.4);
    assert.equal(slash.arc, weapon.arcDeg); assert.equal(slash.radius, weapon.range);
    assert.equal(slash.weapon, id); assert.equal(slash.combo, 3); assert.equal(slash.finisher, false);
    assert.equal(slash.dashStrike, false); assert.equal(w.projectiles.length, 0);
    near(e.lastHitAmount, weapon.damage * 1.4); assert.equal(e.lastHitAt, w.time); assert.equal(e.lastHitElement, 'neutral');
  }
  const open = database(t); let g = new StreamingWorld(open(), { startTier: 4 });
  g.setDifficulty('standard');
  g.startMission('T1'); g.profile.grant({ salvage: 20 }, 'test', '整备');
  assert.equal(g.upgrade('swordFinisher').level, 1); assert.equal(g.profile.state.salvage, 0);
  assert.equal(g.runtime.player.bonuses.swordFinisherLevel, 1); assert.throws(() => g.upgrade('swordFinisher'), /最高/);
  g.store.close(); g = new StreamingWorld(open()); assert.equal(g.runtime.player.upgrades.swordFinisher, 1);
});

test('长剑踏步顺劈连续位移后衔接满月，冲刺斩与满月均带穿透剑气', () => {
  const w = arena(), p = w.player; p.upgrades.swordFinisher = 1; w.time = 1; p.mana = 0;
  triggerDash(w, { dx: 0, dy: 1 });
  const flank = target('flank', 1, 2, { windup: 1.5 }); w.enemies = [flank];
  swordAttack(w, aim);
  let slash = w.effects.find(e => e.kind === 'slash');
  assert.equal(slash.dashStrike, true); assert.equal(slash.arc, 190); assert.equal(slash.combo, 2);
  near(flank.hp, 100 - 10 * 1.65); near(p.x, 40); near(p.lungeUntil, 1.16); near(p.mana, 10);
  assert.equal(flank.windup, 0); assert.ok(flank.stunUntil > 1.2);
  const dashWave = w.projectiles[0];
  assert.equal(dashWave.tag, 'sword-wave'); assert.equal(dashWave.pierce, true); near(dashWave.vx, 15); near(dashWave.damage, 7);
  stepWorld(w, {}, .05); near(p.x, 40.825);
  stepWorld(w, {}, .12); near(p.x, 42.64); near(p.y, 40);
  const side = target('side', 2.4, 2); w.enemies = [side]; w.time = 1.4;
  swordAttack(w, aim); slash = w.effects.findLast(e => e.kind === 'slash');
  assert.equal(slash.finisherKind, 'moon-cleave'); assert.equal(slash.arc, 270);
  near(slash.radius, 3.3); near(side.hp, 100 - 10 * 1.7);
  const wave = w.projectiles.at(-1); assert.equal(wave.tag, 'sword-wave'); assert.ok(wave.pierce); assert.ok(wave.radius > .24);
  const upgraded = arena(); upgraded.player.upgrades.swordWave = 1; finisher(upgraded);
  near(upgraded.projectiles[0].damage, wave.damage + 3); near(upgraded.projectiles[0].radius, .34);
});

test('重剑每段打断、二段击退、霸体减伤及落点破盾；闪后衔接强力铁山靠与高额穿甲', () => {
  for (let previous = 0; previous <= 2; previous++) {
    const w = arena('greatsword'), p = w.player; w.time = 1; p.mana = 0;
    p.comboStep = previous; p.comboUntil = 2; p.dashStrikeUntil = 1.65;
    const e = target('charge', 2, 0, { windup: 1.4, rush: 1.3 });
    const guarded = target('guarded', 2.4, 0, { ward: 'magic' });
    w.enemies = [e, guarded]; swordAttack(w, aim);
    const slash = w.effects.find(f => f.kind === 'slash');
    assert.equal(slash.dashStrike, true); assert.equal(slash.shoulderBash, true);
    assert.equal(slash.arc, 185); near(slash.radius, 4.5);
    near(e.hp, 100 - 17 * 1.75); near(guarded.hp, 100 - 17 * 1.75 * .65);
    near(e.x, 42 + 1.65); assert.equal(p.dashStrikeUntil, 0); near(p.lungeUntil, 1.15); near(p.lungeSpeed, 16);
    assert.equal(e.windup, 0); assert.equal(e.rush, 0); near(e.stunUntil, 1.55); near(p.poiseUntil, 1.55);
    assert.ok(p.mana >= 11);
    w.enemies = []; w.projectiles.push({ id: 'poise-shot', x: p.x, y: p.y, z: 1, vx: 0, vy: 0,
      damage: 10, radius: .2, until: 2, team: 'enemy', hitIds: [] });
    const hp = p.hp; stepWorld(w, {}, .03); near(p.hp, hp - 6.5);
  }
  const w = arena('greatsword');
  const heavy = target('ward', 1.6, 2.1, { ward: 'overcharge', windup: 1 });
  const elite = target('elite', 2, 0, { elite: true, ward: 'magic', windup: 1 });
  const away = target('outside', 0, 2.1), upper = target('upper', 1.6, 0, { z: 4, surfaceId: 'upper' });
  w.enemies = [heavy, elite, away, upper];
  const slash = finisher(w);
  assert.equal(slash.finisherKind, 'earth-shatter'); near(slash.impactX, 41.8); near(slash.impactY, 40); near(slash.impactRadius, 2.35);
  near(heavy.hp, 100 - 17 * 1.85); assert.equal(heavy.ward, null); near(heavy.stunUntil, .65);
  near(Math.hypot(heavy.x-41.6, heavy.y-42.1), 1.4);
  assert.equal(elite.ward, null); assert.equal(elite.windup, 1); assert.ok(!elite.stunUntil);
  assert.equal(away.hp, 100); assert.equal(upper.hp, 100);
});

test('细剑无附魔不打断；闪后远距贯穿带剑气，终结三层把控并在主目标处仅星爆一次', () => {
  const w = arena('rapier'), p = w.player;
  const e = target('charge', 2, 0, { windup: 1, rush: 1 }); w.enemies = [e];
  p.comboStep = 2; p.comboUntil = 1; swordAttack(w, aim);
  assert.equal(e.windup, 1); assert.equal(e.rush, 1); near(e.hp,100-7.5*1.4*1.2); near(p.combatMoveUntil,.18);
  w.time = 1; triggerDash(w, { dx: 0, dy: -1 });
  const front = target('front', 2, .8), back = target('back', 5.4, .8);
  const outside = target('wide', 3, 1.25), behind = target('behind', -.4);
  w.enemies = [front, outside, behind]; p.focusStacks = 0; p.mana = 0;
  swordAttack(w, aim); const slash = w.effects.findLast(f => f.kind === 'slash');
  assert.equal(slash.dashStrike, true); assert.equal(slash.arc, 30); assert.equal(p.focusStacks, 2);
  near(front.hp, 100 - 7.5 * 1.85); near(outside.hp, 100); near(behind.hp, 100); near(p.x, 40); near(p.mana, 11);
  stepWorld(w, {}, .06); near(p.x, 41.44); stepWorld(w, {}, .11); near(p.x, 43.84); near(p.y, 40);
  const piercing = arena('rapier'); piercing.enemies = [target('near', 1), back]; piercing.player.mana = 0;
  triggerDash(piercing, { dx: 1, dy: 0 }); swordAttack(piercing, aim);
  near(back.hp, 100 - 7.5 * 1.85); assert.equal(piercing.player.focusStacks, 3); near(piercing.player.mana, 16);
  const rWave = piercing.projectiles.find(b => b.tag === 'sword-wave');
  assert.ok(rWave && rWave.pierce === true && rWave.weapon === 'rapier'); near(rWave.vx, 22); near(rWave.damage, 7);
  const star = arena('rapier'); star.player.enchant = { element: 'ice', until: 2 };
  const primary = target('primary', 1.5), along = target('along', 4.3, .6), splash = target('splash', 1.5, 1.5);
  star.enemies = [along, primary, splash];
  assert.equal(finisher(star).finisherKind, 'star-pierce');
  near(primary.hp, 100 - 7.5 * 1.9 - 4 - 6); near(along.hp, 100 - 7.5 * 1.9 - 4); near(splash.hp, 94);
  assert.equal(splash.lastHitElement, 'ice'); near(splash.chillUntil, 2.5);
  assert.equal(star.player.focusStacks, 3); assert.equal(star.effects.filter(f => f.kind === 'burst').length, 1);
});

test('步进钩子替换法术事务后，当帧拾取、回蓝与阵亡使用提交后的玩家', t => {
  const w = arena(); w.player.mana = 20; w.player.hp = 40;
  const sys = 'stage1-transaction';
  registerSimSystem({ id: sys, step(world) { world.player = structuredClone(world.player); } });
  t.after(() => unregisterSimSystem(sys));
  w.drops.push({ id: 'supply', x: 40, y: 40, z: 0 });
  stepWorld(w, {}, .1); near(w.player.hp, 45); near(w.player.mana, 32.22);
  registerSimSystem({ id: sys, step(world) { world.player = { ...world.player, hp: 0 }; } });
  w.drops.push({ id: 'late-supply', x: 40, y: 40 }); w.camp = { x: 40, y: 40 };
  stepWorld(w, {}, .1); assert.equal(w.defeated, true); assert.equal(w.player.hp, 0);
});

test('三剑面板与强化分支：附魔与裂地在任何强化等级均不发射重剑剑气', () => {
  const panels = Object.values(WEAPONS).map(w=>[w.arcDeg,w.range,w.damage,w.knockback,w.cooldown,w.crateMult]);
  assert.deepEqual(panels,[[105,2.75,10,.45,.32,1],[165,3.35,17,1.15,.58,2],[34,4.25,7.5,.18,.19,1]]);
  for(const swordWave of [0,1,2])for(const swordFinisher of [0,1])for(const comboStep of [0,1,2]){
    const w=arena('greatsword');
    Object.assign(w.player,{comboStep,comboUntil:1,upgrades:{swordWave,swordFinisher},enchant:{element:'ice',until:2}});
    swordAttack(w,aim);
    assert.ok(!w.projectiles.some(b=>b.tag==='sword-wave'));
  }
});

function hostileBolt(id,dx,extra={}){
  return {id,x:40+dx,y:40,z:.6,vx:-7,vy:0,radius:.15,damage:10,team:'enemy',hitIds:[],until:5,...extra};
}

test('重剑可斩碎或完美偏转：各自回魔、扩窗、同击不自耗蓄势、反击原施法者并爆裂', () => {
  const w=arena('greatsword'),p=w.player;
  p.mana=10;p.upgrades.swordWave=1;
  const far=hostileBolt('far',3.9), high=hostileBolt('upper',1,{z:4});
  const nearBolt=hostileBolt('near',1,{casterEntityId:'ranger',turnRate:4,owner:'enemy-spell',damageScale:.45});
  w.projectiles=[far,high,nearBolt];swordAttack(w,aim);
  assert.equal(far.until,0);assert.equal(high.team,'enemy');assert.equal(nearBolt.team,'hero');
  near(nearBolt.vx,12);near(nearBolt.damage,18);assert.equal(nearBolt.turnRate,0);assert.equal(nearBolt.parried,true);
  near(p.mana,17);assert.equal(p.focusStacks,1);near(p.focusUntil,10);assert.equal(p.parryBuffStacks,2);near(p.parryBuffUntil,6);
  assert.ok(w.effects.some(f=>f.kind==='spark'));assert.ok(w.effects.some(f=>f.kind==='parry'));
  const direct=target('ranger',2,0,{stunUntil:10}), splash=target('second',2,1.5,{stunUntil:10});
  w.enemies=[direct,splash];stepWorld(w,{},.1);near(direct.hp,74);near(splash.hp,92);
  w.time=.6;
  const hit=target('hit',2),side=target('side',1,.8);
  w.enemies=[hit,side];w.projectiles=[hostileBolt('new',3)];
  swordAttack(w,aim);
  near(hit.hp,100-17*1.3);near(side.hp,hit.hp);assert.equal(p.parryBuffStacks,1);
  assert.equal(p.focusStacks,3);
  w.time=8;swordAttack(w,aim);assert.equal(p.parryBuffStacks,0);
});

test('裂地及满级重剑可偏转远离玩家的飞弹；低级普通斩需近身迎弹', () => {
  for(const [wave,shatter,perfect] of [[0,false,false],[0,true,true],[2,false,true]]){
    const w=arena('greatsword');w.player.upgrades.swordWave=wave;
    const b=hostileBolt('outgoing',2.8,{vx:7});w.projectiles=[b];
    if(shatter)finisher(w);else swordAttack(w,aim);
    assert.equal(Boolean(b.parried),perfect);
    assert.equal(b.until===0,!perfect);assert.equal(w.player.focusStacks,perfect?1:0);
  }
});

test('断法蓄势留给下刀或下次法术首段，法术失败时恢复蓄势', () => {
  const w=arena('greatsword'),p=w.player;p.mana=60;
  w.projectiles=[hostileBolt('first',2.4),hostileBolt('second',3)];
  swordAttack(w,aim);assert.equal(p.parryBuffStacks,2);
  w.time=.6;swordAttack(w,aim);assert.equal(p.parryBuffStacks,2);
  const source=ops=>'function step(v,e,m){return {ops:e.type==="cast"?'+JSON.stringify(ops)+':[],memory:m}}';
  w.skills=[{...lightning,slot:'q',source:source([{type:'unknown'}])}];
  assert.throws(()=>cast(w,'q',aim));assert.equal(w.player.parryBuffStacks,2);
  const beam={type:'beam',x1:40,y1:40,x2:44,y2:40,width:.35,damage:4,element:'ice'};
  w.skills[0].source=source([beam,beam]);w.enemies=[target('first',1.5),target('second',3)];
  cast(w,'q',aim);assert.equal(w.player.parryBuffStacks,0);
  near(w.enemies[0].hp,100-4*1.3-4);near(w.enemies[1].hp,92);
});

test('三连星芒比普通刺更长更宽，满把控过载返还两成法术魔力', () => {
  const w=arena('rapier');
  w.enemies=[target('flank',1.8,1.05),target('far',5.12,1.1),target('too-wide',3,1.18),target('too-far',5.2)];
  swordAttack(w,aim);assert.ok(w.enemies.every(e=>e.hp===100));
  w.time=.3;w.player.upgrades.swordWave=1;const slash=finisher(w);
  near(slash.length,5.15);near(slash.halfWidth,1.15);near(slash.arc,58);near(w.projectiles[0].vx,18.5);
  for(const e of w.enemies.slice(0,2))near(e.hp,100-7.5*1.9);
  assert.ok(w.enemies.slice(2).every(e=>e.hp===100));assert.equal(w.player.focusStacks,3);
  w.skills=[{...lightning,slot:'q'}];const mana=w.player.mana;
  const result=cast(w,'q',aim);assert.equal(result.focused,true);assert.equal(w.player.focusStacks,0);
  near(w.player.mana,mana-lightning.manaCost+Math.round(lightning.manaCost*.2));
});

test('长剑满月贯穿多敌仅首次回魔和缩减六槽冷却，箱子不触发', () => {
  const w=arena(),p=w.player;
  w.props=[{...target('box',1.1),kind:'crate'}];
  w.enemies=[target('one',4.3,0,{stunUntil:5}),target('two',5.6,0,{stunUntil:5})];
  const slots=['q','e','1','2','3','4'];
  for(const slot of slots)p.cooldowns[slot]=2;
  p.mana=20;finisher(w);
  const wave=w.projectiles[0];assert.equal(wave.fromCombo3,true);
  stepWorld(w,{},.05);near(p.mana,20+.05*2.2);near(p.cooldowns.q,2);
  for(let i=0;i<5;i++)stepWorld(w,{},.1);
  assert.ok(w.enemies.every(e=>e.hp<100));near(p.mana,20+.55*2.2+3);
  assert.equal(wave.cdReduced,true);for(const slot of slots)near(p.cooldowns[slot],1.65);
  near(p.cooldowns.melee,.32);
});
