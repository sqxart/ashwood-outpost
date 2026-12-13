import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { registerWorldSystems } from '../src/world.mjs';
import { SessionHub } from '../src/session-hub.mjs';
import { clearSimSystems, listSimSystems } from '../src/sim-hooks.mjs';
import { trialAbility } from '../trial.mjs';

const library = JSON.parse(readFileSync(new URL('../fixtures/library.json', import.meta.url), 'utf8'));
const baseline = JSON.parse(readFileSync(new URL('../fixtures/trace-baseline.json', import.meta.url), 'utf8'));
const scenarios = [
  ['outpost-hall', { name: 'trace-hall', scene: 'outpost', hero: { x: 16, y: 16, z: 0 }, target: { x: 16, y: 10, z: 0 }, enemies: [{ id: 'same', x: 16, y: 10, z: 0 }, { id: 'up', x: 16, y: 10, z: 4 }, { id: 'down', x: 16, y: 10, z: -4 }], duration: 3, restoreAt: 0.5 }],
  ['outpost-terrace', { name: 'trace-terrace', scene: 'outpost', hero: { x: 17, y: 23, z: 4 }, target: { x: 23, y: 23, z: 4 }, enemies: [{ id: 'open', x: 23, y: 23, z: 4 }], duration: 3, restoreAt: 0.5 }],
  ['outpost-basement', { name: 'trace-basement', scene: 'outpost', hero: { x: 16, y: 16, z: -4 }, target: { x: 16, y: 10, z: -4 }, enemies: [{ id: 'below', x: 16, y: 10, z: -4 }], duration: 3, restoreAt: 0.5 }],
];
const stableJSON = value => JSON.stringify(value, (_k, item) => item && typeof item === 'object' && !Array.isArray(item)
  ? Object.fromEntries(Object.keys(item).sort().map(k => [k, item[k]])) : item);

test('registerWorldSystems 与 SessionHub 幂等注册、自动清理且不破坏 21 条 Trace 基线哈希', async t => {
  clearSimSystems();
  t.after(() => clearSimSystems());

  registerWorldSystems();
  registerWorldSystems();
  const ids = listSimSystems().map(s => s.id);
  assert.equal(ids.length, 10);
  assert.deepEqual(ids.sort(), ['abyss-spiral', 'biome-ecology', 'companions', 'encounters', 'evolution', 'mechanisms', 'modifiers', 'monster-affixes', 'nemesis', 'relic-effects']);

  // 全部系统在场时，21 条试演仍逐帧匹配基线。
  const records = new Map(baseline.records.map(r => [`${r.skillId}/${r.scenarioName}`, r]));
  for (const skill of library) for (const [scenarioName, scenario] of scenarios) {
    const expected = records.get(`${skill.id}/${scenarioName}`);
    const report = trialAbility(skill, Math.max(skill.tier || 2, 2), scenario);
    const hash = createHash('sha256').update(stableJSON({ passed: report.passed, trace: report.trace, events: report.events, metrics: report.metrics })).digest('hex');
    assert.equal(hash, expected.hash, `${skill.name} / ${scenarioName}`);
  }

  // SessionHub 自动补注册并在全部关闭后精准归还注册表，互不污染单测。
  clearSimSystems();
  const dir = mkdtempSync(join(tmpdir(), 'ashwood-glue-hub-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const hub1 = new SessionHub({ directory: dir });
  const hub2 = new SessionHub({ directory: dir });
  assert.equal(listSimSystems().length, 10);
  await hub1.shutdown();
  assert.equal(listSimSystems().length, 10);
  await hub2.shutdown();
  assert.deepEqual(listSimSystems(), []);
});
