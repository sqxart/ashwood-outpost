import { isDeepStrictEqual } from 'node:util';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';
import { classifySpellForm } from '../public/vfx/vfx-spell-forms.mjs';
import { registerSimSystem, unregisterSimSystem } from '../src/sim-hooks.mjs';
import { decodeSpellShareCode, encodeSpellShareCode } from '../src/spell-share.mjs';
import { runAbilitySuite, runWorkshopRangeTrial, trialAbility } from '../trial.mjs';

const eq = (metric, value) => ({ metric, op: 'eq', value });
const gte = (metric, value) => ({ metric, op: 'gte', value });
const hit = id => gte('damageByTarget.' + id, 1);
const foe = (id, x, y, extra = {}) => ({ id, x, y, ...extra });

// 断言在试演沙箱内执行，使用完整事件和轨迹，而非重新计算法术效果。
const assertions = rows => 'return [' + rows.map(([name, condition]) =>
  '{name:' + JSON.stringify(name) + ', passed:Boolean(' + condition + ')}').join(',\n') + '];';

function benchCase(category, title, request, expectedForm, {
  element, fusionElements, manaCost, duration, tier = 2, description, assumption, body, scenario,
}) {
  return {
    id: category,
    title,
    tier,
    request,
    category,
    expectedForm,
    candidate: {
      spaceVersion: 2, tier, name: title, description, element,
      ...(fusionElements ? { fusionElements } : {}),
      manaCost, cooldown: 5, duration, requirements: [request], assumptions: [assumption],
      source: 'function step(view, event, memory) {\n  const ops = [];\n' +
        body.trimEnd().replace(/^\n/, '').replace(/^ {4}/gm, '') + '\n  return { ops, memory };\n}',
    },
    customScenario: { name: category, ...scenario },
  };
}

// 两种追踪弹共享转向逻辑。墙后目标暂不可见时，弹体继续沿原速度前进。
function homingBody(element, ignoreWalls = false) {
  return `
      const speed = 8;
      if (event.type === 'cast') {
        memory.targetId = view.target.id;
        ops.push({ type: 'projectile', tag: 'homing', vx: view.aim.x * speed, vy: view.aim.y * speed,
          damage: 11, life: 2.5, radius: .24, element: '${element}', ignoreWalls: ${ignoreWalls} });
      } else if (event.type === 'tick') {
        const bolt = view.bolts.find(b => b.tag === 'homing');
        const target = view.enemies.find(e => e.id === memory.targetId && Math.abs((e.z ?? 0) - (view.hero.z ?? 0)) < 1);
        if (bolt && target) {
          const dx = target.x - bolt.x, dy = target.y - bolt.y;
          const length = Math.hypot(dx, dy);
          if (length > .01) ops.push({ type: 'steer', tag: bolt.tag, vx: dx / length * speed, vy: dy / length * speed });
        }
      }
    `;
}

export const SPELLCRAFT_BENCH_CASES = [
  benchCase('tracking', '追踪火球', '给我搓个会拐弯的火球，锁定后就追这只怪，它横着跑也别改追旁边那只。', 'projectile', {
    element: 'fire', manaCost: 14, duration: 2.5,
    description: '向前射出一颗火球，持续修正方向追击锁定的敌人。',
    assumption: '火球以每秒八米飞行，持续两秒半。',
    body: homingBody('fire'),
    scenario: {
      target: { id: 'runner', x: 15, y: 12 },
      enemies: [
        foe('runner', 15, 12, { path: [{ time: 0, x: 15, y: 12 }, { time: 1, x: 15, y: 16 }] }),
        foe('other', 14, 11),
      ],
      restoreAt: .35,
      checks: [hit('runner'), eq('damageByTarget.other', 0), eq('restoreMatches', true)],
      assertions: assertions([['飞行中向横移目标转向', 'report.trace.some(f => f.projectiles.some(b => b.vy > 1))']]),
    },
  }),
  benchCase('decoy', '引雷藤偶', '先插个会拉仇恨的藤人，等它站稳了再从藤人那头放电，别从我手上起光束。', 'decoy-totem', {
    element: 'plant', manaCost: 20, duration: 1.5,
    description: '放下吸引敌人的藤偶，随后由藤偶向附近敌人射出一道闪电。',
    assumption: '藤偶存续四秒，布置半秒后放电一次。',
    body: `
      const t = view.target;
      if (event.type === 'cast') ops.push({ type: 'decoy', x: t.x, y: t.y, duration: 4, element: 'plant' });
      if (event.type === 'tick' && event.elapsed >= .5 && !memory.fired) {
        const decoy = view.objects.find(o => o.kind === 'decoy' && Math.hypot(o.x - t.x, o.y - t.y) < .5);
        if (decoy) {
          const enemy = view.enemies.find(e => Math.abs((e.z ?? 0) - (decoy.z ?? 0)) < 1 &&
            Math.hypot(e.x - decoy.x, e.y - decoy.y) >= .2 && Math.hypot(e.x - decoy.x, e.y - decoy.y) <= 6);
          if (enemy) ops.push({ type: 'beam', x1: decoy.x, y1: decoy.y, x2: enemy.x, y2: enemy.y, width: .4, damage: 12, element: 'lightning' });
          memory.fired = Boolean(enemy);
        }
      }
    `,
    scenario: {
      target: { x: 15, y: 12 }, enemies: [foe('relay', 17, 14)],
      checks: [hit('relay')],
    },
  }),
  benchCase('status-consume', '暗印引爆', '给我给点中的怪挂个暗印，一开始慢慢掉血，过一秒把剩下的印记直接炸掉。', 'residue', {
    element: 'shadow', manaCost: 12, duration: 1.5,
    description: '暗印持续侵蚀敌人，一秒后引爆剩余的侵蚀。',
    assumption: '印记原可持续三秒，引爆时消耗整枚印记。',
    body: `
      if (event.type === 'cast') {
        const target = view.enemies.find(e => e.id === view.target.id) ??
          view.enemies.find(e => Math.hypot(e.x - view.target.x, e.y - view.target.y, (e.z ?? 0) - (view.target.z ?? 0)) < 1);
        if (target) {
          memory.targetId = target.id;
          ops.push({ type: 'status', targetId: target.id, key: 'dark-mark', label: '暗印', element: 'shadow', damage: 4, duration: 3 });
        }
      } else if (event.type === 'tick' && event.elapsed >= 1 && memory.targetId && !memory.consumed) {
        ops.push({ type: 'status', targetId: memory.targetId, key: 'dark-mark', consume: true });
        memory.consumed = true;
      }
    `,
    scenario: {
      target: { id: 'marked', x: 15, y: 12 }, enemies: [foe('marked', 15, 12)],
      checks: [gte('statusDamageByTarget.marked', 1), eq('statusesAppliedByTarget.marked', 1), eq('statusExpirationsByTarget.marked', 1), hit('marked')],
      assertions: assertions([['一秒后消费印记', "report.events.some(e => e.type === 'status-expired' && e.reason === 'consumed' && e.time >= 1 && e.time <= 1.06)"]]),
    },
  }),
  benchCase('vortex', '逐风旋涡', '我要一个跟着锁定怪跑的风旋，走到哪就把边上的怪拽过来，别每走一步就重放一个圈。', 'vortex', {
    element: 'wind', manaCost: 18, duration: 2.5,
    description: '召出随锁定敌人移动的旋风，牵引并割伤附近敌人。',
    assumption: '旋风持续三秒，结束前半秒留在最后的位置。',
    body: `
      if (event.type === 'cast') {
        memory.targetId = view.target.id;
        ops.push({ type: 'field', tag: 'vortex', x: view.target.x, y: view.target.y, radius: 2, damage: 2, duration: 3, pull: 2, element: 'wind' });
      } else if (event.type === 'tick' && event.elapsed < 2.5) {
        const target = view.enemies.find(e => e.id === memory.targetId && Math.abs((e.z ?? 0) - (view.target.z ?? 0)) < 1);
        if (target && Math.hypot(target.x - view.hero.x, target.y - view.hero.y, (target.z ?? 0) - (view.hero.z ?? 0)) <= 16) {
          ops.push({ type: 'field', tag: 'vortex', x: target.x, y: target.y, surfaceId: target.surfaceId, pull: 2 });
        }
      }
    `,
    scenario: {
      target: { id: 'runner', x: 14, y: 12 },
      enemies: [
        foe('runner', 14, 12, { path: [{ time: 0, x: 14, y: 12 }, { time: 2, x: 17, y: 12 }] }),
        foe('caught', 17, 13.3),
      ],
      checks: [hit('runner'), hit('caught')],
      assertions: assertions([
        ['同一旋风随目标平移且到期时间不变', 'report.trace.some(f => f.fields.length === 1 && f.fields[0].x > 16 && f.fields[0].until === report.trace[0].fields[0].until)'],
        ['旁侧敌人被拉向旋风', "report.trace.some(f => f.enemies.some(e => e.id === 'caught' && e.y < 13))"],
      ]),
    },
  }),
  benchCase('chain', '折雷电弧', '先射一发雷针，得真的打中才行。再从命中的那个点折一道雷去劈另一只，别只是雷系自带的小跳电。', 'lightning-chain', {
    element: 'lightning', manaCost: 18, duration: 2.5,
    description: '雷针击中敌人后，从命中点向另一名敌人折射电弧。',
    assumption: '第二段在同层六米内寻找最近的其他目标。',
    body: `
      if (event.type === 'cast') ops.push({ type: 'projectile', tag: 'needle', vx: view.aim.x * 10, vy: view.aim.y * 10, damage: 8, life: 2, element: 'lightning' });
      if (event.type === 'impact') {
        const hit = event.hits.find(h => h.tag === 'needle' && h.kind === 'target');
        if (hit) {
          let next, nearest = 6;
          for (const e of view.enemies) {
            if (e.id === hit.targetId || Math.abs((e.z ?? 0) - hit.z) > 1.4) continue;
            const distance = Math.hypot(e.x - hit.x, e.y - hit.y);
            if (distance >= .2 && distance < nearest) { next = e; nearest = distance; }
          }
          if (next) ops.push({ type: 'beam', x1: hit.x, y1: hit.y, x2: next.x, y2: next.y, width: .3, damage: 12, element: 'lightning' });
        }
      }
    `,
    scenario: {
      enemies: [foe('first', 15, 12), foe('second', 15, 16)],
      checks: [hit('first'), hit('second')],
      assertions: assertions([['雷针确实碰撞首个目标', "report.events.some(e => e.type === 'impact' && e.targetId === 'first')"]]),
    },
  }),
  benchCase('parabolic', '坠火流星', '扔个能先往上抛再掉下来的火球，路上别碰怪就炸，砸地后炸一下还得留摊火。', 'residue', {
    element: 'fire', manaCost: 16, duration: 2,
    description: '抛出火流星，触地时爆炸并留下一片短暂火域。',
    assumption: '流星约一秒落地，火域持续两秒。',
    body: `
      if (event.type === 'cast') ops.push({ type: 'projectile', tag: 'meteor', vx: view.aim.x * 5, vy: view.aim.y * 5, vz: 4, gravity: 10, collision: 'ground', damage: 2, life: 2, element: 'fire' });
      if (event.type === 'impact') {
        const hit = event.hits.find(h => h.tag === 'meteor' && h.kind === 'ground');
        if (hit) {
          ops.push({ type: 'burst', x: hit.x, y: hit.y, radius: 1.5, damage: 9, element: 'fire' },
            { type: 'field', x: hit.x, y: hit.y, radius: 1.5, damage: 2, duration: 2, element: 'fire' });
        }
      }
    `,
    scenario: {
      enemies: [foe('under-arc', 12, 12), foe('landing', 14.6, 12)],
      checks: [eq('groundImpacts', 1), eq('burstCount', 1), gte('maxHeight', 1.2), eq('damageByTarget.under-arc', 0), gte('damageTicksByTarget.landing', 2)],
    },
  }),
  benchCase('push', '狂风退阵', '怪冲到跟前就吹散这一群，正在蓄力的也给我打断，正前方那个再往外推一把。', 'residue', {
    element: 'wind', manaCost: 22, duration: 1.5,
    description: '近身风爆推开围攻的敌人，并对正前方的敌人追加一次强推。',
    assumption: '四分之一秒后以施法者为中心推开三米内的敌人。',
    body: `
      if (event.type === 'tick' && event.elapsed >= .25 && !memory.released) {
        memory.released = true;
        const h = view.hero;
        ops.push({ type: 'burst', x: h.x, y: h.y, surfaceId: h.surfaceId, radius: 3, damage: 8, impulse: 1.8, element: 'wind' });
        const front = view.enemies.find(e => Math.abs((e.z ?? 0) - (h.z ?? 0)) < 1 &&
          Math.hypot(e.x - h.x, e.y - h.y) < 3 && (e.x - h.x) * view.aim.x + (e.y - h.y) * view.aim.y > 1);
        if (front) ops.push({ type: 'push', targetId: front.id, dx: view.aim.x, dy: view.aim.y, force: 2 });
      }
    `,
    scenario: {
      enemies: [foe('front', 11.6, 12, { attacking: true, moving: true }), foe('side', 10, 13.5, { attacking: true, moving: true })],
      duration: .6, checks: [hit('front'), hit('side'), eq('heroHp', 100)],
      assertions: assertions([['两只敌人都被推出近身距离', 'report.trace.some(f => f.enemies.every(e => Math.hypot(e.x - 10, e.y - 12) > 2.5))']]),
    },
  }),
  benchCase('shield-counter', '折空反震盾', '我站着不动，先给我罩个盾，挨到一下才反震。一次打击只震一次，别盾一开就炸。', 'prism-shield', {
    element: 'space', manaCost: 30, duration: 3,
    description: '展开空间护盾，每次受到新的攻击时向近身敌人反震。',
    assumption: '护盾三秒内生效，单次施法最多反震两次。',
    body: `
      if (event.type === 'cast') ops.push({ type: 'shield', amount: 22, duration: 3 });
      if (event.type === 'tick' && view.hero.lastHit && view.hero.lastHit.time !== memory.lastHitTime && (memory.counters ?? 0) < 2) {
        const hero = view.hero;
        memory.lastHitTime = hero.lastHit.time;
        memory.counters = (memory.counters ?? 0) + 1;
        ops.push({ type: 'burst', x: hero.x, y: hero.y, surfaceId: hero.surfaceId, radius: 2.4, damage: 8, element: 'space' });
      }
    `,
    scenario: {
      enemies: [foe('attacker', 11.2, 12, { attacking: true })],
      duration: 1.2, checks: [eq('burstCount', 1), eq('heroDistanceMoved', 0), eq('heroHp', 100), hit('attacker')],
      assertions: assertions([
        ['盾先承伤，反震随后出现', "report.trace[0].hero.shield > report.metrics.heroShield && report.events.some(e => e.type === 'burst' && e.time > 0)"],
      ]),
    },
  }),
  benchCase('freeze', '双凝冰狱', '一片怪先冻凉，再补第二波冰晶把它们冻住，至少两只要一起吃到。', 'ice-prison', {
    element: 'ice', manaCost: 22, duration: 1,
    description: '在同一片区域先后爆出两轮冰晶，冻结连续命中的敌人。',
    assumption: '两轮冰晶间隔半秒。',
    body: `
      if (event.type === 'cast' || (event.type === 'tick' && event.elapsed >= .5 && !memory.second)) {
        ops.push({ type: 'burst', x: view.target.x, y: view.target.y, radius: 2.1, damage: 8, element: 'ice' });
        if (event.type === 'tick') memory.second = true;
      }
    `,
    scenario: { enemies: [foe('left', 15, 11), foe('right', 15, 13)], checks: [gte('controlTargets.frozen', 2), eq('burstCount', 2)] },
  }),
  benchCase('dash-mine', '踏藤留雷', '往准星方向冲一截，冲的那下要无敌，在我出发的地方留个藤雷，亮圈之后再炸。', 'residue', {
    element: 'plant', manaCost: 18, duration: 1.6,
    description: '短暂免伤冲刺，在起点留下延时爆开的藤雷。',
    assumption: '冲刺三米，藤雷一秒后爆开。',
    body: `
      if (event.type === 'cast') {
        const h = view.hero;
        memory.origin = { x: h.x, y: h.y, surfaceId: h.surfaceId };
        ops.push({ type: 'marker', tag: 'mine', ...memory.origin, radius: 1.8, duration: 1, element: 'plant' },
          { type: 'shift', x: h.x + view.aim.x * 3, y: h.y + view.aim.y * 3, surfaceId: h.surfaceId, mode: 'dash' });
      } else if (event.type === 'tick' && event.elapsed >= 1 && !memory.triggered) {
        ops.push({ type: 'burst', ...memory.origin, radius: 1.8, damage: 12, element: 'plant' });
        memory.triggered = true;
      }
    `,
    scenario: {
      enemies: [foe('mine-victim', 10, 13)], checks: [gte('heroDistanceMoved', 2.9), eq('burstCount', 1), hit('mine-victim')],
      assertions: assertions([['起点先出现圈，之后在原地爆炸', "report.trace[0].markers.some(m => m.x === 10 && m.y === 12) && report.events.some(e => e.type === 'burst' && e.x === 10 && e.y === 12 && e.time >= 1)"]]),
    },
  }),
  benchCase('vulnerable', '蚀影贯光', '先给那排怪挂暗系易伤，再沿原方向一道光贯过去，血少的要能直接收掉。', 'beam', {
    element: 'shadow', manaCost: 22, duration: 1,
    description: '暗影先撕开敌人的防御，随后用光束贯穿并收割残敌。',
    assumption: '易伤命中后约三分之一秒打出光束。',
    body: `
      if (event.type === 'cast') ops.push({ type: 'burst', x: view.target.x, y: view.target.y, radius: 2.3, damage: 5, element: 'shadow' });
      if (event.type === 'tick' && event.elapsed >= .3 && !memory.fired) {
        ops.push({ type: 'beam', x2: view.hero.x + view.aim.x * 8, y2: view.hero.y + view.aim.y * 8, width: .4, damage: 14, element: 'shadow' });
        memory.fired = true;
      }
    `,
    scenario: {
      enemies: [foe('weak', 14, 12, { hp: 21 }), foe('rear', 16.5, 12)],
      checks: [gte('controlTargets.vulnerable', 1), eq('damageByTarget.weak', 21), gte('damageTicksByTarget.rear', 2)],
    },
  }),
  benchCase('fusion', '冰火两极', '一个法术同时铺两块地，一块火烤，一块冰冻，左右分开，别因为双系把蓝条掏空。', 'ice-prison', {
    element: 'fire', fusionElements: ['fire', 'ice'], manaCost: 12, duration: 2.5,
    description: '瞄点两侧展开火域和冰域，分别灼烧和冻结踏入的敌人。',
    assumption: '两个区域各持续两秒，合计消耗十六点效果预算。',
    body: `
      if (event.type === 'cast') {
        const { x, y, surfaceId } = view.target;
        const dx = -view.aim.y * 1.4, dy = view.aim.x * 1.4;
        ops.push({ type: 'field', tag: 'embers', x: x + dx, y: y + dy, surfaceId, radius: 2, damage: 2, duration: 2, element: 'fire' },
          { type: 'field', tag: 'frost', x: x - dx, y: y - dy, surfaceId, radius: 2, damage: 2, duration: 2, element: 'ice' });
      }
    `,
    scenario: {
      enemies: [foe('hot-side', 15, 13.8), foe('cold-side', 15, 10.2)],
      checks: [hit('hot-side'), hit('cold-side'), gte('controlTargets.frozen', 1)],
      assertions: assertions([['两个领域同时成立且中心分离', 'report.trace[0].fields.length === 2 && Math.abs(report.trace[0].fields[0].y - report.trace[0].fields[1].y) > 2']]),
    },
  }),
  benchCase('ignore-walls', '穿障影弹', '有薄墙贴脸的时候也让我把影子弹打出去，能锁就追目标，隔很远的墙别也给我穿了。', 'projectile', {
    element: 'shadow', manaCost: 14, duration: 2.5,
    description: '发射能穿过近处墙体的影弹，有锁定目标时随目标转向。',
    assumption: '发射点两米八内可穿墙。目标被遮挡时沿瞄准方向飞行。',
    body: homingBody('shadow', true),
    scenario: {
      name: 'wall-obstruction', scene: 'outpost', hero: { x: 14.5, y: 12.5 },
      target: { x: 17.5, y: 12.5 }, enemies: [foe('behind-wall', 17.5, 12.5, { hp: 10 }), foe('behind-far-wall', 21, 12.5)],
      extraCasts: [{ time: 5.1 }], duration: 8,
      walls: [[15, 12], [19, 12]], checks: [hit('behind-wall'), eq('damageByTarget.behind-far-wall', 0)],
      assertions: assertions([
        ['弹体从墙前发出并命中墙后', "report.events.some(e => e.type === 'projectile-spawn' && e.x < 15) && report.events.some(e => e.type === 'impact' && e.targetId === 'behind-wall' && e.x > 16)"],
        ['第二发在远墙处停止', "report.events.some(e => e.type === 'impact' && e.kind === 'wall' && e.x > 18.5 && e.time > 5)"],
      ]),
    },
  }),
  benchCase('blackhole', '引力坍缩', '在鼠标那儿开个小黑洞，先一直把边上的怪拖过去，快消失时再猛地往中心收一下。', 'blackhole', {
    element: 'space', manaCost: 28, duration: 2.6,
    description: '黑洞持续牵引敌人，消散时坍缩并将周围敌人拉向中心。',
    assumption: '黑洞持续两秒半，坍缩产生额外伤害并向内拉拽。',
    body: `
      const { x, y, surfaceId } = view.target;
      if (event.type === 'cast') ops.push({ type: 'field', tag: 'blackhole', x, y, surfaceId, radius: 2.5, damage: 2, duration: 2.5, pull: 2.5, element: 'space' });
      if (event.type === 'tick' && event.elapsed >= 2.5 && !memory.collapsed) {
        ops.push({ type: 'burst', x, y, surfaceId, radius: 2.5, damage: 9, impulse: -2, element: 'space' });
        memory.collapsed = true;
      }
    `,
    scenario: {
      enemies: [foe('rim', 15, 14)], checks: [eq('burstCount', 1), gte('damageTicksByTarget.rim', 3)],
      assertions: assertions([['坍缩前已拉近目标，末段再爆发', "report.trace.some(f => f.time < 2.5 && f.enemies[0].y < 13) && report.events.some(e => e.type === 'burst' && e.time >= 2.5)"]]),
    },
  }),
  benchCase('sky-rain', '露台火雨', '露天的地方给我下火雨，屋里哪怕就在圈边上也别烧，楼下也别跟着掉血。', 'residue', {
    element: 'fire', manaCost: 14, duration: 3,
    description: '在瞄准区域降下火雨，只灼烧同层露天的敌人。',
    assumption: '火雨持续三秒，屋顶和楼层可以挡住火雨。',
    body: `
      const { x, y, surfaceId } = view.target;
      if (event.type === 'cast') ops.push({ type: 'field', tag: 'rain', x, y, surfaceId, radius: 3.2, damage: 3, duration: 3, exposure: 'sky', element: 'fire' });
    `,
    scenario: {
      name: 'outpost-terrace', scene: 'outpost', hero: { x: 17, y: 23, z: 4 }, target: { x: 19, y: 21, z: 4 },
      enemies: [foe('open', 20, 22, { z: 4 }), foe('covered', 19, 19, { z: 4 }), foe('lower', 19, 19, { z: 0 })],
      checks: [hit('open'), eq('damageByTarget.covered', 0), eq('damageByTarget.lower', 0)],
      assertions: assertions([['领域启用了露天检查', "report.trace[0].fields.some(f => f.exposure === 'sky')"]]),
    },
  }),
  benchCase('ring-barrage', '八方贯雷刃', '往八个方向一口气甩八片雷刃，每片都能穿过去打后面那只。蓝就按十六点算。', 'lightning-chain', {
    element: 'lightning', manaCost: 16, duration: 2,
    description: '向八方同时射出可以贯穿敌人的雷刃。',
    assumption: '每片雷刃伤害二点五，八发合计消耗三十二点效果预算。',
    body: `
      if (event.type === 'cast') {
        const facing = Math.atan2(view.aim.y, view.aim.x);
        for (let i = 0; i < 8; i++) {
          const angle = facing + i * Math.PI / 4;
          ops.push({ type: 'projectile', tag: 'arc-blade-' + i, vx: Math.cos(angle) * 9, vy: Math.sin(angle) * 9,
            damage: 2.5, life: 1.5, radius: .22, pierce: true, element: 'lightning' });
        }
      }
    `,
    scenario: {
      enemies: [foe('front', 13, 12), foe('rear', 16.2, 12), foe('west', 7, 12)],
      checks: [eq('manaSpent', 16), eq('totalSpawned', 8), hit('front'), hit('rear'), hit('west')],
      assertions: assertions([
        ['八个方向以四十五度间隔齐射', "new Set(report.events.filter(e => e.type === 'projectile-spawn').map(e => Math.round(Math.atan2(e.vy, e.vx) / (Math.PI / 4) + 8) % 8)).size === 8"],
        ['同一枚雷刃贯穿前后两靶', "report.events.some(front => front.type === 'impact' && front.targetId === 'front' && report.events.some(rear => rear.type === 'impact' && rear.targetId === 'rear' && rear.projectileId === front.projectileId))"],
      ]),
    },
  }),
  benchCase('negative-intent', '一线冰锥', '发射冰锥穿透造成直接伤害，不要冻结敌人也不要施加持续领域', 'beam', {
    element: 'ice', manaCost: 12, duration: .5,
    description: '用单次贯穿冰锥对直线内敌人造成直接伤害。',
    assumption: '只打一次，冰锥可以使目标短暂寒冷。',
    body: `
      if (event.type === 'cast') ops.push({ type: 'beam', x2: view.hero.x + view.aim.x * 8, y2: view.hero.y + view.aim.y * 8, width: .25, damage: 14, element: 'ice' });
    `,
    scenario: {
      enemies: [foe('target', 15, 12)], checks: [eq('hits', 1), eq('damageByTarget.target', 14), eq('controlTargets.frozen', 0), eq('burstCount', 0)],
      assertions: assertions([['全程没有持续领域', 'report.trace.every(f => f.fields.length === 0)']]),
    },
  }),
  benchCase('root-totem', '藤偶锁足阵', '插个藤偶把怪骗过来，等它们靠近就从偶脚底爆一圈藤蔓，给我把怪钉那儿。', 'decoy-totem', {
    element: 'plant', manaCost: 20, duration: 2.5,
    description: '用藤偶吸引敌人，待敌人靠近后从藤偶脚下爆出缠足藤蔓。',
    assumption: '藤偶持续四秒，放置半秒后可触发一次。',
    body: `
      const t = view.target;
      if (event.type === 'cast') ops.push({ type: 'decoy', x: t.x, y: t.y, duration: 4, element: 'plant' });
      if (event.type === 'tick' && event.elapsed >= .5 && !memory.triggered) {
        const decoy = view.objects.find(o => o.kind === 'decoy' && Math.hypot(o.x - t.x, o.y - t.y) < .5);
        if (decoy && view.enemies.some(e => Math.hypot(e.x - decoy.x, e.y - decoy.y, (e.z ?? 0) - (decoy.z ?? 0)) < 2)) {
          ops.push({ type: 'burst', x: decoy.x, y: decoy.y, radius: 2, damage: 11, element: 'plant' });
          memory.triggered = true;
        }
      }
    `,
    scenario: {
      enemies: [foe('lured', 17.7, 12, { moving: true, attacking: true })],
      checks: [gte('controlTargets.rooted', 1), eq('burstCount', 1), hit('lured')],
      assertions: assertions([['诱饵位置发生爆破', "report.events.some(e => e.type === 'burst' && e.x === 15 && e.y === 12 && e.time >= .5)"]]),
    },
  }),
  benchCase('cross-floor', '高台落火弹', '站在四米高的露台边上把火弹扔下去炸地面那只，别炸在我脚下，也别隔着楼板直接算命中。', 'residue', {
    element: 'fire', manaCost: 17, duration: 2.5,
    description: '从高台向下投出火弹，弹体实际落地后才爆炸。',
    assumption: '从台边向较低的瞄点投弹，同层瞄准时仍可投掷。',
    body: `
      if (event.type === 'cast') {
        const h = view.hero, t = view.target;
        const z = .9, vz = -.5, gravity = 8;
        const drop = Math.max(.9, (h.z ?? 0) + z - (t.z ?? 0));
        const flight = (vz + Math.sqrt(vz * vz + 2 * gravity * drop)) / gravity;
        const dx = t.x - h.x, dy = t.y - h.y;
        const speedScale = Math.min(1 / flight, 11 / (Math.hypot(dx, dy) || 1));
        ops.push({ type: 'projectile', tag: 'drop', vx: dx * speedScale, vy: dy * speedScale, z, vz, gravity,
          collision: 'ground', damage: 2, life: 2, element: 'fire' });
      } else if (event.type === 'impact') {
        const hit = event.hits.find(h => h.tag === 'drop' && h.kind === 'ground');
        if (hit) ops.push({ type: 'burst', x: hit.x, y: hit.y, radius: 2, damage: 14, element: 'fire' });
      }
    `,
    scenario: {
      scene: 'outpost', hero: { x: 19, y: 25.45, z: 4 }, target: { x: 19, y: 28.5, z: 0 },
      enemies: [foe('upper', 20, 25, { z: 4 }), foe('below', 19, 28.5, { z: 0 })],
      checks: [eq('groundImpacts', 1), eq('burstCount', 1), hit('below'), eq('damageByTarget.upper', 0)],
      assertions: assertions([['弹从高处出发，在地面碰撞', "report.events.some(e => e.type === 'projectile-spawn' && e.z > 4) && report.events.some(e => e.type === 'impact' && e.kind === 'ground' && Math.abs(e.z) < .1)"]]),
    },
  }),
  benchCase('tier1-budget', '学徒火矢', '我才一阶，做个十四蓝的火矢练手就行，直飞，别加领域、瞬移这些我还用不了的东西。', 'projectile', {
    tier: 1, element: 'fire', manaCost: 14, duration: 2.5,
    description: '朝瞄准方向发出一枚直飞的火矢。',
    assumption: '火矢最多飞行两秒半，碰到第一只敌人即消失。',
    body: `
      if (event.type === 'cast') ops.push({ type: 'projectile', tag: 'apprentice', vx: view.aim.x * 8, vy: view.aim.y * 8, damage: 12, life: 2.5, element: 'fire' });
    `,
    scenario: {
      enemies: [foe('target', 15, 12)], checks: [eq('manaSpent', 14), eq('totalSpawned', 1), hit('target')],
      assertions: assertions([['一发火矢造成直接伤害', "report.events.some(e => e.type === 'impact' && e.targetId === 'target' && e.damage > 0)"]]),
    },
  }),
];

// 同时检查契约中的语法与约束。
const elements = ['fire', 'wind', 'lightning', 'ice', 'plant', 'space', 'shadow'];
const requiredVfxForms = ['decoy-totem', 'prism-shield', 'lightning-chain', 'blackhole', 'vortex', 'ice-prison', 'residue'];
const contractRules = {
  spaceVersion: [/spaceVersion:2/, /worldZ/, /surfaceId/],
  tracking: [/locate its .*id.* in current .*view\.enemies/, /\*\*`steer`\*\*:[^\n]*hypot\(vx,vy\) <= 12[^\n]*Costs `0/],
  decoyAnchor: [/Special Emission Anchors[^\n]*friendly `decoy`[^\n]*beam/],
  ignoreWalls: [/projectile\.ignoreWalls:true[^\n]*2\.8m[^\n]*floors\/ceilings/],
  skyExposure: [/field\.exposure:'sky'[^\n]*open sky/],
  statusConsume: [/With `consume:true`[^\n]*removes[^\n]*reason:'consumed'/],
  lastHit: [/view\.hero\.lastHit[^\n]*\{time, amount\}[^\n]*fully shield-absorbed/],
  fieldUpdates: [/same `tag`[^\n]*updates `x\/y`[^\n]*`0` extra power/],
  powerBudget: [/entire cast is \*{2}`manaCost \* 2`\*{2}/],
  tierLimits: [/Tier 1[^\n]*8\.\.35[^\n]*0\.1\.\.4/, /Tier 2\+[^\n]*8\.\.60[^\n]*0\.1\.\.16/,
    /Generic operations available at both tiers[\s\S]+?Additional tier 2 operations[\s\S]+?field[\s\S]+?shift/],
  ...Object.fromEntries(elements.map(element => [element, [
    new RegExp('ELEMENTS = [^\\n]+' + element),
    new RegExp('^\\s*- `' + element + '`:', 'm'),
  ]])),
};

function checkContract() {
  const contract = readFileSync(new URL('../CONTRACT.md', import.meta.url), 'utf8');
  return Object.fromEntries(Object.entries(contractRules).map(([id, patterns]) =>
    [id, patterns.every(pattern => pattern.test(contract))]));
}

// 分类器读取试演实际生成的记录，状态消费也用引擎生成的爆破特效。
function renderedOperation(world, active, op) {
  switch (op.type) {
    case 'projectile': return { ...world.projectiles.at(-1), kind: 'projectile' };
    case 'field': return { ...world.fields.findLast(field => field.owner === active.id && field.tag === op.tag), kind: 'field' };
    case 'decoy': return world.props.at(-1);
    case 'shield': return world.player;
    case 'status': return op.consume ? world.effects.findLast(effect => effect.kind === 'burst') : null;
    case 'beam':
    case 'burst':
    case 'marker': return world.effects.findLast(effect => effect.kind === op.type);
    default: return null;
  }
}

function measureIntent(bench, candidate) {
  const ops = new Set(), vfxForms = new Set(), observedElements = new Set();
  const observedForms = new Set();
  const windingEnemies = new Set();
  const beams = [];
  let interrupted = false, dashInvulnerable = false, decoyBeam = false;
  let firstFieldPower, freeFieldUpdates = 0;
  let powerSpent = 0;
  const hookId = 'spellcraft-bench-intent';

  // 原语和形态按集合计数，恢复分支的重放不会重复计入。
  registerSimSystem({
    id: hookId,
    step(world) {
      if (bench.category !== 'push') return;
      for (const enemy of world.enemies) {
        if (enemy.windup > world.time) windingEnemies.add(enemy.id);
      }
    },
    onSpellOp(world, active, op) {
      ops.add(op.type);
      powerSpent = Math.max(powerSpent, candidate.manaCost * 2 - active.power);
      const item = renderedOperation(world, active, op);
      if (op.element) observedElements.add(op.element);
      if (bench.category === 'push' && op.type === 'burst' && op.impulse > 0) {
        interrupted ||= world.enemies.some(enemy => windingEnemies.has(enemy.id) && enemy.windup === 0 && enemy.stunUntil > world.time);
      }
      if (op.type === 'shift' && op.mode === 'dash') dashInvulnerable ||= world.player.invulnerable > world.time;
      if (bench.category === 'vortex' && op.type === 'field') {
        if (firstFieldPower === active.power && op.tag && op.pull > 0) freeFieldUpdates++;
        firstFieldPower ??= active.power;
      }
      if (!item) return;
      if (op.type === 'beam') {
        beams.push(item);
        decoyBeam ||= world.props.some(prop => prop.kind === 'decoy' && prop.hp > 0 &&
          Math.hypot(item.x1 - prop.x, item.y1 - prop.y) < .15);
      }
      const form = classifySpellForm(item);
      if (form) {
        vfxForms.add(form);
        observedForms.add(form);
      }
      if (form === null && item.kind === 'projectile') observedForms.add('projectile');
      if (form === 'residue' && item.kind === 'beam') observedForms.add('beam');
    },
  });
  let report;
  try {
    report = trialAbility(candidate, bench.tier, bench.customScenario, { trackControls: true });
  } finally {
    unregisterSimSystem(hookId);
  }
  const errors = [...report.errors];
  const operationChecks = {
    decoy: ['光束须发自存活的诱饵', decoyBeam],
    vortex: ['旋风须沿用同一个标记并免费更新牵引', freeFieldUpdates > 0],
    chain: ['第二段电弧须发自真实命中点', beams.some(beam => report.events.some(event =>
      event.type === 'impact' && event.targetId === 'first' && Math.hypot(beam.x1 - event.x, beam.y1 - event.y) < .15))],
    push: ['正冲量须打断敌人的蓄力，并追加定向推动', interrupted && ops.has('push')],
    'dash-mine': ['冲刺须产生无敌帧', dashInvulnerable],
    'negative-intent': ['只允许一次光束，且不生成领域', beams.length === 1 && !ops.has('field')],
    'ring-barrage': ['八发齐射须恰好用满单次效果预算', Math.abs(powerSpent - candidate.manaCost * 2) <= 1e-6],
  };
  const operationCheck = operationChecks[bench.category];
  const checks = [...report.checks];
  if (operationCheck) {
    const [name, passed] = operationCheck;
    checks.push({ name, passed });
    if (!passed) errors.push(name);
  }
  if (!observedForms.has(bench.expectedForm)) errors.push('未观测到预期形态 ' + bench.expectedForm);
  return {
    passed: report.passed && errors.length === 0,
    errors,
    checks,
    metrics: report.metrics,
    powerSpent,
    elements: [...observedElements],
    ops: [...ops],
    vfxForms: [...vfxForms],
    observedForms: [...observedForms],
  };
}

function checkReference(bench) {
  const { candidate, tier } = bench;
  const suite = runAbilitySuite(candidate, tier);
  const intent = measureIntent(bench, candidate);
  const range = runWorkshopRangeTrial(candidate, { tier });
  const rangePassed = range.passed && range.metrics.manaSpent === candidate.manaCost;
  const errors = [
    ...suite.errors.map(error => '通用试演 · ' + error),
    ...intent.errors.map(error => '意图试演 · ' + error),
    ...range.errors.map(error => '工坊靶场 · ' + error),
  ];
  if (range.passed && !rangePassed) errors.push('工坊靶场 · 未观测到预期的施法魔力消耗');
  let sharePassed = false;
  try {
    sharePassed = isDeepStrictEqual(decodeSpellShareCode(encodeSpellShareCode(candidate)), candidate);
    if (!sharePassed) errors.push('短码往返字段不一致');
  } catch (error) {
    errors.push('短码往返 · ' + error.message);
  }
  return {
    id: bench.id,
    title: bench.title,
    category: bench.category,
    tier,
    expectedForm: bench.expectedForm,
    passed: suite.passed && intent.passed && rangePassed && sharePassed,
    suitePassed: suite.passed,
    rangePassed,
    sharePassed,
    intent,
    errors,
  };
}

async function onlineSamples(cases, provider) {
  const directory = mkdtempSync(join(tmpdir(), 'ashwood-spellcraft-'));
  try {
    // 生成记录和用量账本都在临时目录，Worker 的环境独立于调用方。
    const outputs = await new Promise((resolveResults, reject) => {
      const worker = new Worker(String.raw`
        const { parentPort, workerData } = require('node:worker_threads');
        (async () => {
          const { runCodingAgent } = await import(workerData.agentUrl);
          const results = [];
          for (const sample of workerData.samples) {
            try {
              const result = await runCodingAgent({ ...sample, outputRoot: workerData.directory });
              results.push({ candidate: result.candidate, unsupported: result.unsupported === true });
            } catch {
              results.push({});
            }
          }
          parentPort.postMessage(results);
        })().catch(() => { process.exitCode = 1; });
      `, {
        eval: true,
        execArgv: [],
        stdout: true,
        stderr: true,
        env: { ...process.env, ASHWOOD_PROVIDER: provider, ASHWOOD_USAGE_DIR: directory },
        workerData: {
          agentUrl: new URL('../coding-agent.mjs', import.meta.url).href,
          directory,
          samples: cases.map(({ id, request, tier }) => ({ jobId: id, request, tier })),
        },
      });
      // 仅采用结构化结果，避免厂商日志或异常对象进入 CLI 输出。
      worker.stdout.resume();
      worker.stderr.resume();
      let results;
      worker.on('message', value => { results = value; });
      worker.on('error', () => {});
      worker.on('exit', code => {
        if (code === 0 && results) resolveResults(results);
        else reject(new Error('在线造法执行进程异常退出'));
      });
    });
    return cases.map((bench, index) => {
      const result = outputs[index];
      if (!result.candidate) {
        return {
          id: bench.id, passed: false,
          reason: result.unsupported ? '模型报告无法实现' : '模型调用或提交失败',
        };
      }
      const suite = runAbilitySuite(result.candidate, bench.tier);
      const intent = measureIntent(bench, result.candidate);
      return { id: bench.id, passed: suite.passed && intent.passed, suitePassed: suite.passed, intentPassed: intent.passed };
    });
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

export async function runSpellcraftBench({ offline = true, onlyIds = null, sampleOnline = 0 } = {}) {
  if (!Number.isSafeInteger(sampleOnline) || sampleOnline < 0) throw new Error('在线抽样数须为非负整数');
  const ids = new Set(onlyIds ?? SPELLCRAFT_BENCH_CASES.map(bench => bench.id));
  const cases = SPELLCRAFT_BENCH_CASES.filter(bench => ids.has(bench.id));
  if (cases.length === 0 || cases.length !== ids.size) throw new Error('用例列表为空或包含未知 ID');

  const details = cases.map(checkReference);
  const passed = details.filter(detail => detail.passed).length;
  const observed = key => [...new Set(details.flatMap(detail => detail.intent[key]))].sort();
  const coverage = {
    elements: observed('elements'),
    ops: observed('ops'),
    vfxForms: observed('vfxForms'),
    contractChecks: checkContract(),
  };
  const result = { mode: 'offline', total: cases.length, passed, failed: cases.length - passed, details, coverage };
  if (offline) return result;

  const { configuredProvider, providerList } = await import('../providers.mjs');
  const provider = configuredProvider(process.env.ASHWOOD_PROVIDER?.trim()) ??
    providerList().find(entry => entry.configured)?.id;
  if (!provider) {
    return { ...result, warning: '环境变量中没有可用的模型密钥，已回退离线基准。' };
  }
  const online = await onlineSamples(cases.slice(0, sampleOnline || 3), provider);
  return { ...result, mode: 'online', online };
}

function parseArgs(args) {
  const options = {};
  for (let i = 0; i < args.length; i++) {
    switch (args[i]) {
      case '--offline': options.offline = true; break;
      case '--online': options.offline = false; break;
      case '--only': options.onlyIds = (args[++i] ?? '').split(',').map(id => id.trim()); break;
      case '--sample-online': options.sampleOnline = Number(args[++i]); break;
      default: throw new Error('用法：node scripts/bench-spellcraft-20.mjs [--offline | --online] [--only ID,ID] [--sample-online N]');
    }
  }
  return options;
}

async function main() {
  const result = await runSpellcraftBench(parseArgs(process.argv.slice(2)));
  const { total, passed, failed, details, coverage } = result;
  const shares = details.filter(detail => detail.sharePassed).length;
  const contractChecks = Object.entries(coverage.contractChecks);
  const missingContract = contractChecks.filter(([, ok]) => !ok).map(([id]) => id);
  const missingElements = elements.filter(element => !coverage.elements.includes(element));
  const missingForms = requiredVfxForms.filter(form => !coverage.vfxForms.includes(form));

  if (result.warning) console.warn(result.warning);
  console.log('参考法术 ' + passed + '/' + total + ' 通过，短码往返 ' + shares + '/' + total + ' 通过');
  console.log('元素 ' + (elements.length - missingElements.length) + '/' + elements.length + ' · ' + coverage.elements.join(', '));
  console.log('VFX 形态 ' + (requiredVfxForms.length - missingForms.length) + '/' + requiredVfxForms.length + ' · ' + coverage.vfxForms.join(', '));
  console.log('原语 · ' + coverage.ops.join(', '));
  console.log('契约 ' + (contractChecks.length - missingContract.length) + '/' + contractChecks.length);
  for (const detail of details.filter(detail => !detail.passed)) {
    console.error(detail.id + ' · ' + detail.errors.join('；'));
  }
  if (missingContract.length) console.error('契约缺项 · ' + missingContract.join(', '));
  if (result.online) {
    const onlinePassed = result.online.filter(item => item.passed).length;
    console.log('在线抽样 ' + onlinePassed + '/' + result.online.length + ' 通过');
    for (const item of result.online) {
      console.log(item.id + ' · ' + (item.passed ? '通过' : item.reason ?? '通用或意图试演未通过'));
    }
    if (onlinePassed !== result.online.length) process.exitCode = 1;
  }
  if (failed || missingContract.length ||
      (total === SPELLCRAFT_BENCH_CASES.length && (missingElements.length || missingForms.length))) {
    process.exitCode = 1;
  }
}

if (fileURLToPath(import.meta.url) === resolve(process.argv[1] || '')) {
  try {
    await main();
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
