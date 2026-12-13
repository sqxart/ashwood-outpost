import { CHUNK_SIZE } from './generator.mjs';
import { placeStructure } from './structures.mjs';
import { RICH_PIECE_CATALOG } from './ruin-dag.mjs';
import { addProp, addStair, floor, point, soldier, wall } from './raid-rooms.mjs';

// 旧档按原台面与实体编号复原，保证仍能走完已选的路线。
export function buildSavedRoom(room, index) {
  const { width: W, depth: D, variantId } = room, mid = W / 2;
  const xSide = variantId % 2 ? W - 5 : 5, xOther = W - xSide;
  const s = { name: room.name, theme: room.theme, bounds: [0, 0, W, D],
    surfaces: [floor('floor', room.name, [0, 0, W, D], 0)], links: [], anchors: [], mistZones: [], terrainHoles: [],
    walls: [wall('north', [0, 0, W, .35], 2.2), wall('south', [0, D - .35, W, D], 1.15),
      wall('west', [0, 0, .35, D], 1.6), wall('east', [W - .35, 0, W, D], 1.6)],
    decors: [], spawn: point(mid, D - 2) };
  const doorsUp = index === 1 || index === 4, boss = index === 5;
  const deckZ = doorsUp ? 4 : 2;
  const deckEnd = boss ? 9 : doorsUp ? 7 : 6;
  const deckRect = boss || doorsUp ? [1, 1, W - 1, deckEnd] : [xSide - 3, 1, xSide + 3, deckEnd];
  s.surfaces.push(floor('gallery', boss ? '圣殿中庭' : '守望露台', deckRect, deckZ));
  addStair(s, 'gallery-flight', xSide, deckEnd + (deckZ === 4 ? 8 : 5), deckEnd, 'floor', 'gallery');
  if (index === 4) addStair(s, 'return-flight', xOther, 15, deckEnd, 'floor', 'gallery');
  if (boss) {
    s.surfaces.push(floor('sanctuary', '终极核心圣坛', [1, 1, W - 1, 4], 4));
    addStair(s, 'sanctuary-flight', xOther, 9, 4, 'gallery', 'sanctuary');
  }

  // 双侧柱廊之间留出正中通路。
  const columns = RICH_PIECE_CATALOG['hall-pillared'].walls.filter(w => w.kind === 'pillar');
  columns.forEach((column, i) => {
    const x = i % 2 ? W - 8.5 : 8.5, y = i < 2 ? D - 6 - (variantId >> 1) : D - 2;
    s.walls.push({ ...column, id: `portico-${i}`, rect: [x - .45, y - .45, x + .45, y + .45] });
    if (i < 2) s.decors.push({ id: `lamp-${i}`, kind: index === 3 ? 'crystal' : 'brazier', x, y, z: column.z2, height: 1 });
  });
  if (index === 0) {
    s.anchors.push(soldier('west-sentry', 'ranger', '廊庭哨兵', point(xSide, 3, 2, 'gallery'), 38),
      soldier('east-sentry', 'rusher', '破阵巡卫', point(xOther, 8), 46));
    addProp(s, 'keg', 'barrel', '易燃罐', point(xOther, 10), { hp: 9, maxHp: 9 });
    addProp(s, 'barricade', 'crate', '破障箱', point(mid + 2, 10), { hp: 18, maxHp: 18 });
  } else if (index === 1) {
    s.anchors.push(soldier('upper-guard', 'ranger', '露台重装哨兵', point(mid, 5, 4, 'gallery'), 58, { ward: 'fall-or-resonance' }),
      soldier('ground-guard', 'rusher', '裂岩重盾卫', point(xOther, 11), 76, { archetype: 'shieldbearer', ward: 'magic' }));
    const draft = point(xOther, 14);
    addProp(s, 'turbine', 'wind-turbine', '感风叶轮', draft, { active: false,
      updraft: { ...draft, radius: 1.8, landing: point(xOther, 5.5, 4, 'gallery') } });
    addProp(s, 'prism', 'refract-prism', '能量折射棱镜', point(mid, 12), { radius: .9 });
  } else if (index === 2) {
    addProp(s, 'spring', 'gale-rift', '微光回血魔泉', point(mid, 12), { raidSpring: true, radius: 3, active: false });
    addProp(s, 'stash', 'crate', '噬法挑战箱', point(xSide, 3.5, 2, 'gallery'),
      { ward: 'magic', hp: 28, maxHp: 28, challengeChest: true });
  } else if (index === 3) {
    s.mistZones.push({ id: 'blight', label: '孢巢蚀雾', rect: [mid - 4, 7, mid + 4, 14], z: 0, layer: 'ground', corrosive: true, severity: 1 });
    s.anchors.push(soldier('nest', 'spore-nest', '腐菌孢巢', point(mid, 9), 115, { adaptations: ['adapt-carapace'], childIds: [] }),
      soldier('mutant', 'rusher', '剧毒自爆孢虫', point(xOther, 10), 30, { archetype: 'spore-bomber', adaptations: ['adapt-carapace'] }),
      soldier('archer', 'ranger', '灰林织法者', point(xSide, 4, 2, 'gallery'), 44,
        { archetype: 'spell-weaver', adaptations: [variantId % 2 ? 'adapt-volatile' : 'adapt-wind'] }));
    addProp(s, 'gale', 'gale-rift', '裂谷高风场', point(xOther, 14), { radius: 5 });
  } else if (index === 4) {
    s.anchors.push(soldier('vanguard', 'elite', '深渊先锋', point(mid, 11), 102, { elite: true }),
      soldier('archer', 'ranger', '灰林织法者', point(mid, 5.4, 4, 'gallery'), 44, { archetype: 'spell-weaver' }));
  } else {
    s.anchors.push(soldier('boss', 'defector', '裂隙灰林叛逃者', point(mid, 11), 235, { elite: true, boss: true, tacticalMode: true, ward: 'magic' }),
      soldier('guard', 'rusher', '裂岩重盾卫', point(xOther, 13), 76, { archetype: 'shieldbearer' }),
      soldier('ranger', 'ranger', '圣殿弩卫', point(mid, 7, 2, 'gallery'), 54));
    addProp(s, 'pad', 'plant-pad', '古木重力压板', point(xOther, 16), { trigger: 'plant-decoy', radius: 1.4 });
    addProp(s, 'prism', 'refract-prism', '圣殿折射棱镜', point(mid + 2, 13), { radius: .85 });
    addProp(s, 'core', 'beacon', '终极核心信标', point(mid, 2.3, 4, 'sanctuary'), { raidCore: true, active: false });
  }
  room.rewardPreview.forEach((option, i) => {
    const x = mid + (i - (room.rewardPreview.length - 1) / 2) * 4.5;
    const at = doorsUp ? point(x, 2.1, 4, 'gallery') : point(x, 2.1);
    addProp(s, `portal-${i}`, 'beacon', option.label, at, { active: false, portal: true, portalOption: option });
  });
  return placeStructure(s, { id: room.layoutId, x: index * CHUNK_SIZE * 4 });
}
