import { hash, seedNumber } from './generator.mjs';
import { tuneMonster } from './monster-affixes.mjs';
import { eventSpawnPoints, soldier } from './raid-rooms.mjs';
import { applyMemberToEntity, composeEncounter, maybeOfferCapturedSpell } from './encounter-director.mjs';

export const ROGUE_EVENT_KINDS = Object.freeze(['blood-pact', 'overload-forge', 'bounty-trial', 'salvage-broker', 'codex-gambit']);

/** 冻结事件卡及其各项选项，抽取时再复制。 */
function eventCard(title, subtitle, choices) {
  return Object.freeze({ title, subtitle, choices: Object.freeze(choices.map(choice => Object.freeze(choice))) });
}

export const ROGUE_EVENTS = Object.freeze({
  'blood-pact': eventCard('血契祭坛', '古木根须下封存着未冷却的血契石板。', [
    { id: 'pact-crimson', label: '献血换能', costText: '消耗 25% 当前生命', rewardText: '魔力回满，获得 45 秒炽焰祝福与 24 残骸', riskText: '生命值压低（保底留 1 点）' },
    { id: 'pact-ward', label: '以血凝盾', costText: '消耗 15% 当前生命', rewardText: '获得 40 点护盾与 1 次战术圣物抉择', riskText: '当前生命略微下降' },
    { id: 'skip', label: '收剑离开', costText: '无', rewardText: '保留当前状态直接通行', riskText: '无' },
  ]),
  'overload-forge': eventCard('过载法术锻炉', '仍在鸣响的前哨残炉，炉芯尚留一丝过载余温。', [
    { id: 'forge-temper', label: '残骸淬剑', costText: '消耗 12 残骸', rewardText: '回复 30 生命，45 秒内剑伤提高 25%', riskText: '消耗少量残骸材料' },
    { id: 'forge-focus', label: '聚能引流', costText: '无', rewardText: '立即集满 3 层「把控」并回复 45 点魔力', riskText: '无' },
    { id: 'skip', label: '暂不动炉', costText: '无', rewardText: '留存材料直接离开', riskText: '无' },
  ]),
  'bounty-trial': eventCard('悬赏试炼碑', '碑文刻着裂隙精锐的通缉印记，迎战可取重赏。', [
    { id: 'bounty-accept', label: '接下悬赏', costText: '封闭北门并迎战 2 名裂隙精锐', rewardText: '击破悬赏目标后获 1 次圣物抉择与 36 残骸', riskText: '未击败前无法开启传送门' },
    { id: 'skip', label: '绕道通行', costText: '无', rewardText: '保持通路畅通', riskText: '放弃悬赏战利品' },
  ]),
  'salvage-broker': eventCard('残骸置换商', '游荡在遗迹缝隙中的前哨拾荒人，只收实打实的材料。', [
    { id: 'broker-relic', label: '残骸换圣物', costText: '消耗 20 残骸', rewardText: '立即获得 1 次战术圣物抉择', riskText: '消耗较多残骸材料' },
    { id: 'broker-supply', label: '废料换补给', costText: '无', rewardText: '回收废料获得 18 残骸，回复 30% 生命与 40% 魔力', riskText: '无' },
    { id: 'skip', label: '谢绝交易', costText: '无', rewardText: '保留材料直接离开', riskText: '无' },
  ]),
  'codex-gambit': eventCard('秘典破阵赌局', '残破的秘典封阵仍在脉动，破除咏唱团即可缴获其法术。', [
    { id: 'gambit-accept', label: '破阵赌局', costText: '封闭北门并迎战秘典咏唱团', rewardText: '必得一次缴获法术认领、1 次圣物抉择与 32 残骸', riskText: '敌方施法频率较高，需留意预警圈' },
    { id: 'skip', label: '绕过法阵', costText: '无', rewardText: '保持通路畅通', riskText: '放弃秘典战利品' },
  ]),
});

const preferredEvents = new Map([
  ['altar', 'blood-pact'], ['anvil', 'overload-forge'], ['wager', 'bounty-trial'],
]);

/** 房间键与行动种子共同锁定事件，返回可写入存档的独立副本。 */
export function rollRogueEvent(seed, key, roomEventKind = null) {
  const kind = preferredEvents.get(roomEventKind) ??
    ROGUE_EVENT_KINDS[Math.floor(hash(seedNumber(seed), seedNumber(key), 0, 131) * ROGUE_EVENT_KINDS.length)];
  return { id: `rogue:${key}:${kind}`, kind, ...structuredClone(ROGUE_EVENTS[kind]) };
}

/** 只为当前休息房或事件房挂出选项，恢复旧档时补齐已结算记录。 */
export function ensurePendingEvent(mission, room) {
  if (!mission || !(room?.rest || room?.eventKind)) {
    clearPendingEvent(mission);
    return null;
  }
  const key = room.layoutId || `f${mission.floor ?? room.roomIndex ?? 0}`;
  if (!Array.isArray(mission.resolvedEvents)) mission.resolvedEvents = [];
  if (mission.pendingEvent?.roomKey === key) return mission.pendingEvent;

  const event = rollRogueEvent(mission.seed, key, room.eventKind);
  if (mission.resolvedEvents.includes(event.id) || room.bountyTrial?.eventId === event.id) {
    clearPendingEvent(mission);
    return null;
  }
  return mission.pendingEvent = { ...event, roomKey: key };
}

/** 离开当前房间时清空未选择的事件。 */
export function clearPendingEvent(mission) {
  if (mission) mission.pendingEvent = null;
}

/** 快照只发布客户端展示和提交选项所需的字段。 */
export function projectPendingEvent(mission) {
  if (!mission?.pendingEvent) return null;
  const { id, kind, title, subtitle, choices } = mission.pendingEvent;
  return { id, kind, title, subtitle, choices: choices.map(({ id, label, costText, rewardText, riskText }) =>
    ({ id, label, costText, rewardText, riskText })) };
}

/** 生成全部悬赏目标后才封门，原有房间道具可继续使用。 */
function startBountyTrial(game, event, { structure, onSpawnEnemy }) {
  const w = game.runtime, m = w.mission;
  const room = m.abyss ? m.rooms[0] : m.rooms[m.roomIndex];
  const points = eventSpawnPoints(structure ?? w.space?.structures?.[0], 2);
  if (points.length !== 2) throw new Error('当前房间没有足够的悬赏落点');
  const squad = composeEncounter({ seed: m.seed || w.seed, key: event.id,
    level: Math.max(2, m.floor ?? ((m.roomIndex ?? 0) + 1)), deck: w.ext?.encounterDirector?.deck ?? null, size: 2, eliteChance: 1 });
  const spawned = points.map((at, index) => {
    const enemy = soldier(`${event.id}:elite-${index + 1}`, 'elite', '裂隙精锐', at, 115,
      { bountyTrialId: event.id, elite: true, cooldown: w.time + 1.5 });
    const member = squad.members[index];
    if (member) applyMemberToEntity(enemy, { ...member, elite: true }, squad, { overrideSpecies: false });
    tuneMonster(w, enemy);
    onSpawnEnemy?.(w, enemy);
    return enemy;
  });
  w.enemies.push(...spawned);
  room.bountyTrial = { eventId: event.id, enemyIds: spawned.map(e => e.id), claimed: false };
  room.cleared = false;
  for (const door of w.props) if (door.portal) door.active = false;
  m.goal = game.message = '悬赏已立，击败两名裂隙精锐后开启传送门并领取赏金。';
}

/** 秘典破阵赌局：召出四象咏唱团，击败后保底掉落一件秘典法术并结算赏金。 */
function startCodexGambit(game, event, { structure, onSpawnEnemy }) {
  const w = game.runtime, m = w.mission;
  const room = m.abyss ? m.rooms[0] : m.rooms[m.roomIndex];
  const points = eventSpawnPoints(structure ?? w.space?.structures?.[0], 2);
  if (points.length !== 2) throw new Error('当前房间没有足够的赌局落点');
  const squad = composeEncounter({ seed: m.seed || w.seed, key: event.id,
    level: Math.max(3, m.floor ?? ((m.roomIndex ?? 0) + 1)), deck: w.ext?.encounterDirector?.deck ?? null, roleId: 'mage-coven', size: 2 });
  const spawned = points.map((at, index) => {
    const member = squad.members[index];
    const enemy = soldier(`${event.id}:coven-${index + 1}`, member.kind, member.name, at, member.hp,
      { bountyTrialId: event.id, codexGambit: true, elite: index === 0 || member.elite, cooldown: w.time + 1.5 });
    applyMemberToEntity(enemy, member, squad, { overrideSpecies: true });
    tuneMonster(w, enemy);
    onSpawnEnemy?.(w, enemy);
    return enemy;
  });
  w.enemies.push(...spawned);
  room.bountyTrial = { eventId: event.id, enemyIds: spawned.map(e => e.id), kind: 'codex-gambit', salvage: 32, claimed: false };
  room.cleared = false;
  for (const door of w.props) if (door.portal) door.active = false;
  m.goal = game.message = '秘典破阵赌局已开启，击破咏唱团即可缴获法术与赏金。';
}

/** 由宿主检查点提交选项的资源、房间和事件状态。 */
export function resolveRogueEventChoice(game, choiceId, options = {}) {
  const w = game.runtime, m = w?.mission, p = w?.player;
  if (!m || !(m.abyss || m.gauntlet) || m.settled || w.defeated || !m.pendingEvent)
    throw new Error('当前没有可处理的肉鸽事件');
  const event = m.pendingEvent;
  if (options.eventId != null && options.eventId !== event.id) throw new Error('事件已过期或与当前房间不匹配');
  if (options.runId != null && options.runId !== m.runId) throw new Error('当前行动批次已变更，事件选项已失效');
  const choice = event.choices.find(option => option.id === choiceId);
  if (!choice) throw new Error('无效的事件选项');
  m.resolvedEvents ??= [];
  if (m.resolvedEvents.includes(event.id)) throw new Error('该事件已完成结算');

  const profile = game.profile;
  const claimId = `${m.runId}:${event.id}`;
  const wave = m.floor ?? (m.roomIndex + 1);
  switch (choice.id) {
    case 'skip':
      game.message = '已略过事件，继续前行。';
      break;
    case 'pact-crimson':
      p.hp = Math.max(1, Math.round(p.hp * 0.75 * 100) / 100);
      p.mana = p.maxMana;
      p.altarBoon = { element: 'fire', until: w.time + 45 };
      profile.grant({ salvage: 24 }, 'rogue-event', '血契祭坛·献血换能', claimId);
      break;
    case 'pact-ward':
      p.hp = Math.max(1, Math.round(p.hp * 0.85 * 100) / 100);
      p.shield = Math.min(40 + (p.bonuses?.shieldCapBonus ?? 0), (p.shield ?? 0) + 40);
      p.shieldUntil = Math.max(p.shieldUntil ?? 0, w.time + 30);
      profile.offerRelicChoice(m.runId, event.id, m.seed, wave);
      break;
    case 'forge-temper':
      profile.checkSalvageCost(12);
      profile.spendSalvage(12, 'rogue-event', '过载法术锻炉·残骸淬剑');
      p.hp = Math.min(p.maxHp, p.hp + 30);
      p.forgedSwordUntil = Math.max(p.forgedSwordUntil ?? 0, w.time + 45);
      break;
    case 'forge-focus':
      p.focusStacks = 3;
      p.focusUntil = Math.max(p.focusUntil ?? 0, w.time + 15);
      p.mana = Math.min(p.maxMana, p.mana + 45);
      break;
    case 'bounty-accept':
      startBountyTrial(game, event, options);
      break;
    case 'gambit-accept':
      startCodexGambit(game, event, options);
      break;
    case 'broker-relic':
      profile.checkSalvageCost(20);
      profile.spendSalvage(20, 'rogue-event', '残骸置换商·残骸换圣物');
      profile.offerRelicChoice(m.runId, event.id, m.seed, wave);
      break;
    case 'broker-supply':
      profile.grant({ salvage: 18 }, 'rogue-event', '残骸置换商·废料换补给', claimId);
      p.hp = Math.min(p.maxHp, p.hp + p.maxHp * 0.30);
      p.mana = Math.min(p.maxMana, p.mana + p.maxMana * 0.40);
      break;
  }
  m.resolvedEvents.push(event.id);
  clearPendingEvent(m);
  game.epoch++;
  game.save();
  return { ok: true, eventId: event.id, kind: event.kind, choiceId: choice.id };
}

/** 两名目标均倒下后发奖，由当前检查点同时保存领取标记。 */
export function settleBountyTrial(w, room, ctx = {}) {
  const trial = room?.bountyTrial;
  if (!trial || trial.claimed || !ctx.profile) return false;
  if (w.enemies.some(e => trial.enemyIds.includes(e.id) && e.hp > 0 && !e.dead)) return false;

  const m = w.mission, runId = m.runId || 'bounty';
  const node = `${trial.eventId}:bounty`;
  const settle = () => {
    trial.claimed = true;
    const isGambit = trial.kind === 'codex-gambit';
    ctx.profile.grant({ salvage: trial.salvage ?? 36 }, 'rogue-bounty', isGambit ? '秘典破阵赌局奖赏' : '悬赏试炼奖赏', `${runId}:${node}`);
    ctx.profile.offerRelicChoice(runId, node, m.seed || w.seed || 'ashwood', m.floor ?? ((m.roomIndex ?? 0) + 1));
    if (isGambit && !w.capturedSpellOffer) {
      const caster = w.enemies.find(e => trial.enemyIds.includes(e.id) && e.codexSpellId);
      if (caster) maybeOfferCapturedSpell(w, caster, { force: true });
    }
    return true;
  };
  try {
    return ctx.checkpointBounty ? ctx.checkpointBounty(settle) : settle();
  } catch (error) {
    trial.claimed = false;
    throw error;
  }
}
