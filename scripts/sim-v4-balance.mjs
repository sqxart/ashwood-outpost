import assert from 'node:assert/strict';
import { readFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { cast, damage, distance, navigation, stepWorld } from '../world.mjs';
import { WorldStore } from '../src/store.mjs';
import { StreamingWorld, layeredRuntime, registerWorldSystems } from '../src/world.mjs';
import { ABYSS_BOONS, abyssStructure, activateAbyss, stepAbyssSpiral } from '../src/abyss-spiral.mjs';
import { COMPANION_VARIANTS, syncCompanionsOnEnter } from '../src/companions.mjs';
import { synthesizeEnemyPrimitive } from '../src/enemy-primitives.mjs';
import { monsterSpeed, tuneMonster } from '../src/monster-affixes.mjs';
import { ABYSS_BOSS_TEMPLATES, buildRoomFromTemplate, point, soldier } from '../src/raid-rooms.mjs';
import { SPECIES_CATALOG, BOSS_CATALOG } from '../public/monster-catalog.mjs';
import { visible, sameSurface } from '../src/space.mjs';
import { DIFFICULTIES } from '../src/economy.mjs';
import { seedNumber, terrainAt, GENERATOR_VERSION_V4 } from '../src/generator.mjs';
import { listSimSystems, registerSimSystem, unregisterSimSystem } from '../src/sim-hooks.mjs';

const species = Object.keys(SPECIES_CATALOG);
const biomes = [...new Set(Object.values(SPECIES_CATALOG).map(e => e.biome))];
const variants = Object.keys(COMPANION_VARIANTS);
const builds = [...new Set(ABYSS_BOONS.map(b => b.category))];
const difficulties = Object.keys(DIFFICULTIES);
const spells = JSON.parse(readFileSync(new URL('../fixtures/seed-spells.json', import.meta.url), 'utf8'));
const beam = spells.find(s => s.id === 'seed-lightning');
const dt = .1;
const round = n => Math.round(n * 1000) / 1000;
const mean = xs => xs.length ? round(xs.reduce((a, b) => a + b, 0) / xs.length) : null;
const total = xs => xs.reduce((a, b) => a + b, 0);

function newArena(seed) {
  const w = layeredRuntime([], { seed, deferStructures: true });
  w.seed = seed;
  w.camp = { x: -10000, y: -10000, z: 0 };
  Object.assign(w.player, point(12, 12, 0, 'terrain'), { tier: 3, weapon: 'greatsword', upgrades: { swordFinisher: 1 } });
  w.skills = [{ ...beam, slot: 'q' }];
  return w;
}

function addCompanion(w, variant) {
  const profile = { state: { companionKind: variant, tier: 3, chips: { companion: beam.id } } };
  // ABYSS has no companion spawn on entry. Seed that requested comparison explicitly.
  syncCompanionsOnEnter(w, { profile, library: [beam] });
  assert.equal(w.companions[0]?.variant, variant);
}

function spawnSpecies(w, archetype, index, wave = null) {
  const { kind, name, hp } = SPECIES_CATALOG[archetype];
  const at = point(w.player.x + 2 + index, w.player.y + index * .8, 0, 'terrain');
  const id = w.seed + '-' + wave + '-' + index + '-' + archetype;
  const e = soldier(id, kind, name, at, hp, { archetype, elite: kind === 'elite', cooldown: w.time + .8 });
  if (wave === null) e.nativePrimitive = synthesizeEnemyPrimitive({ seed: w.seed, entityId: id });
  tuneMonster(w, e);
  w.enemies.push(e);
  return e;
}

function fight(w, observer, onFrame = () => {}) {
  const start = w.time;
  for (let frame = 0; frame < 750; frame++) {
    const p = w.player;
    const alive = w.enemies.filter(e => e.hp > 0 && !e.dead);
    if (w.defeated || !alive.length) return w.defeated ? 'defeat' : 'cleared';
    const target = alive.reduce((a, b) => distance(p, a) <= distance(p, b) ? a : b);
    const dx = target.x - p.x, dy = target.y - p.y, d = Math.hypot(dx, dy) || 1;
    const aim = { x: dx / d, y: dy / d, targetId: target.id, targetX: target.x, targetY: target.y, targetZ: target.z, surfaceId: target.surfaceId };
    const sameFloor = sameSurface(p, target);
    if (d <= 9 && sameFloor && visible(w.space, p, target) && p.mana >= beam.manaCost && !(p.cooldowns.q > w.time)) cast(w, 'q', aim);
    const differentSurface = p.surfaceId !== target.surfaceId;
    const walking = d > 1.2 || differentSurface;
    const dir = walking && w.space.structures.length ? navigation(w, p, target) : aim;
    stepWorld(w, { ...aim, x: walking ? dir.x : 0, y: walking ? dir.y : 0, aimX: aim.x, aimY: aim.y, attack: d < 2.4 }, dt);
    const c = w.companions[0];
    if (c?.stasis) observer.stasis = true;
    for (const e of [w.player, ...w.companions, ...w.enemies]) {
      assert.ok([e.hp, e.maxHp, e.x, e.y, e.z ?? 0].every(Number.isFinite), 'non-finite combat state: ' + e.id);
      if (w.mission?.abyss && e.team === 'enemy') observer.maxSpeed = Math.max(observer.maxSpeed, monsterSpeed(w, e));
    }
    onFrame(w.time - start);
  }
  const position = e => ({ id: e.id, hp: e.hp, x: e.x, y: e.y, z: e.z, surfaceId: e.surfaceId });
  observer.stuck = { player: position(w.player), foes: w.enemies.filter(e => e.hp > 0).map(position) };
  return 'timeout';
}

function recordCombat(w, result) {
  result.swordAndBasicHits = w.stats.basicHits;
  result.heroCasts = w.stats.abilityCasts;
  result.playerDamageTaken = round(w.stats.damageTaken);
  const errors = w.ext.casterLog?.filter(e => /interrupt|deadline|timeout|超时/i.test(e.error)) ?? [];
  assert.equal(errors.length, 0, 'QuickJS timeout: ' + w.seed);
  assert.ok(w.stats.basicHits + w.stats.createdHits > 0, 'no hero hit: ' + w.seed);
  assert.ok(Number.isFinite(result.playerDamageTaken) && Number.isFinite(w.player.mana));
  return result;
}

// Stage the room's roster at its entry to measure combat separately from balcony traversal.
function stageRoom(w) {
  const spawn = abyssStructure(w.mission).spawn;
  w.enemies.forEach((e, i) => {
    const at = { ...spawn, x: spawn.x + i % 3 - 1, y: spawn.y - 2 - Math.floor(i / 3) };
    Object.assign(e, at, { homeX: at.x, homeY: at.y, homeZ: at.z, homeSurfaceId: at.surfaceId });
  });
}

function runAbyss(i, tracked) {
  const seed = 'balance-abyss-' + i, difficulty = difficulties[i % difficulties.length];
  const variant = variants[i % variants.length], build = builds[(i + Math.floor(i / builds.length)) % builds.length];
  const store = new WorldStore(':memory:');
  try {
    store.saveLibrary([beam]);
    const game = new StreamingWorld(store, { startTier: 4 });
    game.cancelInspections();
    Object.assign(game.profile.state, { difficulty, weapon: 'greatsword', equipped: { q: beam.id },
      upgrades: { maxHp: 5, swordFinisher: 1, swordWave: 2 } });
    game.startMission('ABYSS', { seed });
    const w = game.runtime;
    addCompanion(w, variant);
    const result = { seed, difficulty, variant, build, maxSpeed: 0, stasis: false, oneShots: 0, cleared: 0,
      status: 'cleared', restFloors: [], bossFloors: [], mutations: [], boons: [] };
    tracked.set(w, result);
    for (let floor = 1; floor <= 15; floor++) {
      assert.equal(w.mission.floor, floor);
      const room = w.mission.rooms[0];
      if (room.boss) result.bossFloors.push(floor);
      result.maxSpeed = Math.max(result.maxSpeed, w.combatTuning.speedMult);
      if (floor % 10 === 0) result.mutations.push(...w.mission.activeMutations);
      const spring = w.props.find(e => e.raidSpring);
      if (room.rest) result.restFloors.push(floor);
      if (spring) activateAbyss(game, spring);
      const anvil = w.props.find(e => e.raidAnvil);
      if (anvil) activateAbyss(game, anvil);
      stageRoom(w);
      result.status = fight(w, result);
      if (result.status !== 'cleared') break;
      stepAbyssSpiral(game);
      assert.equal(w.mission.clearedFloors, floor);
      const cards = w.mission.pendingBoonChoice;
      assert.equal(new Set(cards).size, 3);
      const choice = cards.find(id => ABYSS_BOONS.find(b => b.id === id)?.category === build) ?? cards[0];
      game.chooseAbyssBoon(choice);
      result.cleared = floor;
      result.boons.push(choice);
      if (floor < 15) {
        const doors = w.props.filter(p => p.portal && p.active);
        assert.ok(doors.length);
        activateAbyss(game, doors[(i + floor) % doors.length]);
      }
    }
    return recordCombat(w, result);
  } finally { store.close(); }
}

function biomeArena(seed, biome) {
  const w = newArena(seed);
  const opts = { version: GENERATOR_VERSION_V4, worldKind: 'persistent', seedNum: seedNumber(seed) };
  w.space.terrainOptions = opts;
  for (let i = 0; i < 1024; i++) {
    const x = 200 + i % 32 * 31, y = Math.floor(i / 32) * 31;
    if (terrainAt(opts.seedNum, x, y, opts).biome === biome) {
      Object.assign(w.player, { x, y });
      return w;
    }
  }
  throw new Error('No V4 sample for biome ' + biome);
}

function runEcology(i, tracked) {
  const primary = species[i % species.length];
  const biome = biomes[(Math.floor(i / species.length) + i % species.length) % biomes.length];
  const w = biomeArena('balance-ecology-' + i, biome);
  w.combatTuning = DIFFICULTIES.standard;
  const target = spawnSpecies(w, primary, 0);
  spawnSpecies(w, species[(i + 1 + Math.floor(i / species.length)) % species.length], 1);
  const record = { seed: w.seed, primary, biome, primitive: target.nativePrimitive.key, primitiveFired: false,
    killSeconds: null, oneShots: 0, rootSeconds: 0, maxHit: 0 };
  tracked.set(w, record);
  record.status = fight(w, record, elapsed => {
    const foe = w.enemies.find(e => e.id === target.id);
    if (record.killSeconds === null && !(foe?.hp > 0)) record.killSeconds = round(elapsed);
    if (foe?.nativeDeathTriggered || foe?.nativeHalfTriggered || foe?.nativePrimitiveAt > 0) record.primitiveFired = true;
    if (w.player.rootUntil > w.time) record.rootSeconds = round(record.rootSeconds + dt);
  });
  record.damageTaken = round(w.stats.damageTaken);
  return recordCombat(w, record);
}

function runCompanion(i, tracked) {
  const variant = variants[i % variants.length], seedIndex = Math.floor(i / variants.length);
  const w = newArena('balance-companion-' + seedIndex);
  w.combatTuning = DIFFICULTIES.hazard;
  addCompanion(w, variant);
  const result = { variant, seed: w.seed, cleared: 0, stasis: false, oneShots: 0, status: 'cleared' };
  tracked.set(w, result);
  for (let wave = 0; wave < 5; wave++) {
    const primary = (seedIndex + wave) % species.length;
    spawnSpecies(w, species[primary], 0, wave);
    spawnSpecies(w, species[(primary + 2) % species.length], 1, wave);
    result.status = fight(w, result);
    if (result.status !== 'cleared') break;
    result.cleared++;
  }
  result.survived = !w.companions[0].stasis && w.companions[0].hp > 0;
  result.elapsed = round(w.time);
  return recordCombat(w, result);
}

function runBoss(i) {
  const t = ABYSS_BOSS_TEMPLATES[i % ABYSS_BOSS_TEMPLATES.length];
  const room = buildRoomFromTemplate({ ...t, templateId: t.id, layoutId: 'pressure-' + i, rewardPreview: [] }, 0);
  const w = newArena('balance-boss-' + i);
  let boss = room.anchors.find(e => e.boss);
  w.space.structures = [room];
  w.props = room.anchors.filter(e => e.team !== 'enemy');
  w.enemies = [boss];
  Object.assign(w.player, room.spawn);
  const { ward } = BOSS_CATALOG[boss.bossProfile];
  assert.equal(boss.ward, ward);
  damage(w, boss, 8, { team: 'hero', element: 'lightning', overcharged: ward === 'overcharge' });
  assert.equal(boss.ward, null);
  const window = boss.staggerUntil - w.time;
  const packet = 7 + i % 4;
  damage(w, boss, packet, { team: 'hero' });
  const inside = boss.lastHitAmount / packet;
  while (w.time < window) stepWorld(w, {}, Math.min(dt, window - w.time));
  boss = w.enemies.find(e => e.boss);
  damage(w, boss, packet, { team: 'hero' });
  const expired = boss.lastHitAmount / packet;
  while (boss.hp > boss.maxHp / 2) damage(w, boss, packet, { team: 'hero' });
  assert.equal(boss.phase, 2);
  assert.equal(boss.shield, 35);
  const hazards = w.fields.filter(f => f.element === BOSS_CATALOG[boss.bossProfile].hazard && f.preventHardControl).length;
  assert.ok(hazards >= 1 && hazards <= 2);
  assert.ok(w.enemies.some(e => e !== boss && e.echoUntil > w.time));
  assert.equal(window, 3);
  assert.equal(round(inside), 1.35);
  assert.equal(round(expired), 1);
  return { boss: boss.bossProfile, phase: boss.phase, window, inside: round(inside), expired: round(expired) };
}

function groups(rows, key, keys, collect) {
  return Object.fromEntries(keys.map(k => {
    const subset = rows.filter(row => row[key] === k);
    return [k, { runs: subset.length, ...collect(subset) }];
  }));
}

export async function runV4BalanceSimulation({ runs = 100 } = {}) {
  if (!Number.isSafeInteger(runs) || runs < 1) throw new RangeError('runs must be a positive integer');
  const previous = listSimSystems();
  const abyss = [], ecology = [], partners = [], bosses = [], tracked = new WeakMap();
  try {
    for (const system of previous) unregisterSimSystem(system.id);
    registerWorldSystems();
    registerSimSystem({ id: 'v4-balance-observer', priority: 100, onDamage(w, target, dealt, source) {
      const record = tracked.get(w);
      if (!record) return;
      if (source?.casterKind === 'companion' && dealt > 0 && w.enemies.includes(target))
        record.companionHits = (record.companionHits ?? 0) + 1;
      if (target !== w.player) return;
      if (dealt >= w.player.maxHp && w.player.hp <= 0) record.oneShots++;
      record.maxHit = Math.max(record.maxHit ?? 0, target.lastHitAmount ?? 0);
    } });
    for (let i = 0; i < runs; i++) {
      const slot = i % 20;
      if (slot < 8) abyss.push(runAbyss(abyss.length, tracked));
      else if (slot < 14) ecology.push(runEcology(ecology.length, tracked));
      else if (slot < 17) partners.push(runCompanion(partners.length, tracked));
      else bosses.push(runBoss(bosses.length));
    }
  } finally {
    for (const system of listSimSystems()) unregisterSimSystem(system.id);
    for (const system of previous) registerSimSystem(system);
  }
  const rows = [...abyss, ...ecology, ...partners];
  const result = {
    runs, protocol: { dt, roomLimitSeconds: 75, abyssMaxFloor: 15, damagePolicy: 'greatsword and seed-lightning; pursue nearest living target',
      abyssSetup: 'Tier 4, five vitality upgrades and both sword upgrades. Group the roster near the entry of the actual room to isolate combat from traversal; carry HP, boons, cooldowns and companion across floors. Explicitly attach partner for abyss comparison.',
      ecologyThreat: 'damage taken from the primary species and its wingman combined', companionSetup: 'five paired seeds; same hazard waves, build and beam chip for each variant, no healing between waves except earned supplies' },
    abyss: { runs: abyss.length, averageCleared: mean(abyss.map(r => r.cleared)), maxSpeed: Math.max(0, ...abyss.map(r => r.maxSpeed)),
      passedByFloor: Array.from({ length: 15 }, (_, i) => abyss.filter(r => r.cleared > i).length),
      builds: groups(abyss, 'build', builds, rs => ({ finished: rs.filter(r => r.cleared === 15).length, averageCleared: mean(rs.map(r => r.cleared)) })), observations: abyss },
    ecology: { runs: ecology.length, species: groups(ecology, 'primary', species, rs => ({
      kills: rs.filter(r => r.killSeconds !== null).length, meanKillSeconds: mean(rs.flatMap(r => r.killSeconds ?? [])),
      meanDamageTaken: mean(rs.map(r => r.damageTaken)), meanRootSeconds: mean(rs.map(r => r.rootSeconds)),
      biomes: [...new Set(rs.map(r => r.biome))] })), observations: ecology },
    companions: { runs: partners.length, variants: groups(partners, 'variant', variants, rs => ({
      survivalRate: mean(rs.map(r => Number(r.survived))), stasisRate: mean(rs.map(r => Number(r.stasis))),
      averageCleared: mean(rs.map(r => r.cleared)), meanSeconds: mean(rs.map(r => r.elapsed)) })), observations: partners },
    bosses: { runs: bosses.length, profiles: groups(bosses, 'boss', Object.keys(BOSS_CATALOG), rs => ({
      phaseTwo: rs.filter(r => r.phase === 2).length, windowSeconds: mean(rs.map(r => r.window)),
      damageMultiplier: mean(rs.map(r => r.inside)), expiredMultiplier: mean(rs.map(r => r.expired)) })) },
    oneShots: total(rows.map(r => r.oneShots)), timeouts: rows.filter(r => r.status === 'timeout').length,
    calibration: { changes: [], interpretation: 'The field maintainer enters stasis more often in the paired hazard encounters. Compare team clears as well as individual survival. The original maintainer parameters predate V4.' }
  };
  assert.ok(result.abyss.maxSpeed <= 1.45);
  return result;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const report = await runV4BalanceSimulation();
  const dir = new URL('../evidence/', import.meta.url);
  mkdirSync(dir, { recursive: true });
  writeFileSync(new URL('v4-balance-report.json', dir), JSON.stringify(report, null, 2) + '\n');
  console.log(JSON.stringify({ runs: report.runs, averageCleared: report.abyss.averageCleared,
    maxSpeed: report.abyss.maxSpeed, passedByFloor: report.abyss.passedByFloor, oneShots: report.oneShots, timeouts: report.timeouts }));
}
