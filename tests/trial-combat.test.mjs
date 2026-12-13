import assert from 'node:assert/strict';
import test from 'node:test';
import { registerSimSystem, unregisterSimSystem } from '../src/sim-hooks.mjs';
import { trialAbility } from '../trial.mjs';
import { damage, DT, makeWorld, stepWorld } from '../world.mjs';

test('延迟目标在主轨和恢复轨保留初始目标的抗性', t => {
  const observed = new Map();
  registerSimSystem({ id: 'trial-adaptation-observer', step(world) {
    for (const enemy of world.enemies) {
      const list = observed.get(enemy.id) ?? [];
      list.push(enemy.adaptations);
      observed.set(enemy.id, list);
    }
  } });
  t.after(() => unregisterSimSystem('trial-adaptation-observer'));
  const skill = { id: 'timing', name: '试演', description: '测量延迟目标', tier: 2,
    manaCost: 8, cooldown: 3, duration: 1, source: 'function step(){return {ops:[],memory:{}}}' };
  const report = trialAbility(skill, 2, { duration: .6, restoreAt: .1, enemies: [
    { id: 'initial' }, { id: 'delayed', spawnAt: .3 },
  ] }, { adaptations: ['adapt-fire'] });
  assert.deepEqual(report.errors, []);
  for (const id of ['initial', 'delayed']) {
    assert.ok(observed.get(id)?.length > 1);
    for (const traits of observed.get(id)) assert.deepEqual(traits, ['adapt-fire']);
  }
});

test('过载卫破甲后与普通怪每帧各结算一次灼烧', t => {
  const w = makeWorld(), [guard, regular] = w.enemies;
  w.paused = false;
  Object.assign(guard, { passiveTarget: true, ward: 'overcharge' });
  damage(w, guard, 1, { team: 'hero', overcharged: true, element: 'fire' });
  assert.equal(guard.ward, null);
  const ticks = [];
  registerSimSystem({ id: 'trial-burn-observer', onDamage(world, target, amount, source) {
    if (source.periodic) ticks.push(target.id);
  } });
  t.after(() => unregisterSimSystem('trial-burn-observer'));
  const initial = [guard.hp, regular.hp];
  for (const target of [guard, regular]) Object.assign(target, { burnUntil: 1, burnLastTick: 0 });
  for (let i = 0; i < 3; i++) stepWorld(w, {}, DT);
  assert.deepEqual(ticks, Array.from({ length: 3 }, () => [guard.id, regular.id]).flat());
  assert.ok(guard.hp < initial[0]);
  assert.ok(Math.abs(initial[1] - regular.hp - 6 * DT) < 1e-8);
});
