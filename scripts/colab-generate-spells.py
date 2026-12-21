#!/usr/bin/env python3
"""
Batch-generate Ashwood Outpost codex spell candidates on a Colab GPU using an open-weight Coder model.
Outputs JSON array of raw candidate objects strictly following the 12-primitive Runtime v3 contract.
"""
import argparse
import gc
import json
import os
import re
import sys
import time
from pathlib import Path

CONTRACT_BRIEF = """你是《灰林前哨》法术设计师兼受限 JS 程序员。只能使用以下精确契约编写 `function step(view, event, memory)`，返回一个纯 JSON 对象，不要输出多余说明。

【硬性边界】
- spaceVersion 固定 2，tier 为指定整数 1..5（T1 仅允许 7 个基础原语；T2–T5 可用全部 12 原语）。
- manaCost：T1 为 8..35；T2–T5 为 8..60。cooldown 为 3..16。duration：T1 为 0.1..4；T2–T5 为 0.1..16。
- 施法总功率预算 remainingPower = manaCost * 2（超支原子回滚！所有算力消耗务必远低于预算，宁低勿超）。
- 仅允许 7 种官方源系：`fire`、`wind`、`lightning`、`ice`、`plant`、`space`、`shadow`（可附带 `fusionElements:[主, 副]` 两个不同元素）。
- 禁止使用 `eval`、`Function`、`import`、`export`、`require`、`process`、`globalThis`、`window`、`document`、`fetch`、`setTimeout`、`Promise`、`Proxy`、`Reflect`、`__proto__`。
- 禁止使用 `let`/`const` 在顶层外部泄漏，把所有逻辑放进 `function step(view, event, memory){ ... }` 内。
- 单条 `source` 尽量简洁精炼（约 300–1100 字符，无冗余注释），不要写冗长辅助函数。
- 每次调用最多 20 条 `ops`，必须返回 `{ops: ops, memory: m}`（`memory` 为可 JSON 序列化纯对象，<6000 字符）。
- 所有伤害/控制效果都要在正前方瞄准点 `(view.target.x, view.target.y)` 附近真实生效（靶场木桩距离主角约 4 米，方向沿 `view.aim` / `view.target - view.hero`）。

【观察对象 view】
- `view.hero`: `{x,y,z,surfaceId,hp,maxHp,mana,shield,lastHit}`
- `view.aim`: `{x,y}`（已归一化方向）
- `view.target`: `{x,y,z,surfaceId,id}`（绝对坐标）
- `view.enemies`: `[{id,x,y,z,surfaceId,hp,statuses}]`
- `view.bolts`: `[{tag,x,y,z,vx,vy,vz}]`
- `view.remainingPower`, `view.time`, `view.dt`, `view.tier`
- `event`: `{type:'cast'|'tick'|'impact', elapsed, dt, hits?:[{tag,kind:'target'|'ground'|'wall',targetId?,x,y,z,surfaceId?}]}`

【7 个基础原语（T1–T5 均可用）】
1. projectile: `{type:'projectile', tag:'p1', dx:0, dy:0, vx:8, vy:0, damage:8, life:2.2, radius:0.28, element:'fire', pierce:false, z:0.6, vz:0, gravity:0}`
   - dx/dy 相对主角 hypot<=2.5；速度 hypot(vx,vy)<=12；damage 1..14；life 0.2..8(T1)/12(T2+)；radius 0.1..0.4。
   - 功率：damage（pierce:true 为 damage*1.6）。
2. steer: `{type:'steer', tag:'p1', vx:0, vy:8, vz:0}` — 更新存活弹体速度，0 功率。
3. despawn: `{type:'despawn', tag:'p1'}` — 移除弹体，0 功率。
4. marker: `{type:'marker', tag:'m1', x, y, radius:2, duration:1, element:'fire'}` — 地面环，0 功率。
5. burst: `{type:'burst', x, y, radius:1.8, damage:10, element:'fire', impulse:0, surfaceId?}`
   - radius 0.3..3(T1)/6(T2+)；damage 1..18；impulse -3..3（负拉正推）。
   - 功率：damage*(1+radius*0.6) + abs(impulse)*(1+radius*0.4)*2.5。
6. beam: `{type:'beam', x1?, y1?, x2, y2, width:0.4, damage:12, push:0, element:'lightning'}`
   - 长度 0.2..8(T1)/16(T2+)；width 0.15..0.8；damage 1..14；push -2..2。
   - 功率：damage*(1+len*0.06+width*0.6) + abs(push)*1.5。
7. end: `{type:'end'}` — 终止后续 tick/impact。

【6 个二阶原语（仅 T2–T5 可用，T1 严禁出现！）】
8. field: `{type:'field', tag:'f1', x, y, radius:2.4, damage:3, duration:3, vx:0, vy:0, pull:0, element:'wind', surfaceId?}`
   - radius 0.3..6；damage 1..5(每秒)；duration 0.5..4；pull 0..4。
   - 功率：damage*duration*(1+radius*0.5)*(1+pull*0.25)。同 tag 重复发射只改坐标/速度/pull，0 功率。
9. status: `{type:'status', targetId, key:'mark', label:'印记', element:'fire', damage:2, duration:3}`
   或引爆 `{type:'status', targetId, key:'mark', consume:true}`（消耗 1 功率，按剩余秒数*dps*1.25 爆裂）。
   - 禁止填写 unsupported 字段如 slow/vulnerable！原语自动触发元素效果（ice 减速/两次冻结、plant 定身、shadow 易伤、lightning 连锁、wind 轻推、space 微拉）。
10. push: `{type:'push', targetId, dx, dy, force:1.8}` — force 0.2..3；功率 force<=0.6 为 force*0.8 否则 force*2。
11. shield: `{type:'shield', amount:16, duration:3}` — amount 1..30；duration 0.5..6；功率 amount*0.8。
12. decoy: `{type:'decoy', x, y, radius:0.5, duration:5, element:'plant', surfaceId?}` — 诱饵图腾，功率 6+max(0,radius-0.3)*6。
13. shift: `{type:'shift', x, y, mode:'dash'}` — 位移 0.5..6m，功率 4+actualDist*0.8。

【输出 JSON 格式（严格单对象，不含 markdown 代码块也行，若有 ```json 请完整闭合）】
{"name":"四到八字中文雅名","summary":"一句话说明玩法机制（<=32字）","description":"自然中文描述效果、元素与战斗手感，不要出现任何代码字段名或英文术语（<=100字）","element":"fire","fusionElements":[],"tier":2,"manaCost":28,"cooldown":6,"duration":3.5,"archetypes":["projectile","burst"],"tags":["爆发","弹道"],"source":"function step(view,event,memory){...}"}

【黄金示范（极简稳定）】
{"name":"寒霜双星矢","summary":"连发两道寒冰飞矢命中减速并叠加冻结","description":"朝瞄准方向连续射出两枚寒霜飞矢，第一发刺骨减速，第二发命中立即冻结目标并炸开小范围冰屑。","element":"ice","fusionElements":[],"tier":1,"manaCost":24,"cooldown":5,"duration":2.5,"archetypes":["projectile","burst"],"tags":["控制","弹道"],"source":"function step(v,e,m){var ops=[];m=m||{};if(e.type==='cast'){var dx=v.target.x-v.hero.x,dy=v.target.y-v.hero.y,d=Math.hypot(dx,dy)||1;m.ux=dx/d;m.uy=dy/d;m.n=0;ops.push({type:'projectile',tag:'ice1',dx:m.ux*0.5,dy:m.uy*0.5,vx:m.ux*10,vy:m.uy*10,damage:7,life:1.8,radius:0.28,element:'ice'});m.n=1;}if(e.type==='tick'&&m.n===1&&e.elapsed>=0.18){ops.push({type:'projectile',tag:'ice2',dx:m.ux*0.5,dy:m.uy*0.5,vx:m.ux*10.5,vy:m.uy*10.5,damage:7,life:1.8,radius:0.28,element:'ice'});m.n=2;}if(e.type==='impact'&&!m.b){for(var i=0;i<(e.hits||[]).length;i++){var h=e.hits[i];if(h.kind==='target'){ops.push({type:'burst',x:h.x,y:h.y,z:h.z,surfaceId:h.surfaceId,radius:1.6,damage:6,element:'ice'});m.b=true;break;}}}return {ops:ops,memory:m};}"}
"""

# 110 个精细策划的槽位矩阵：覆盖全部 7 元素 + 双系融合 + 全部原型 + T1–T5 + 高创意脑洞
SPELL_SPECS = [
    # --- T1 基础 7 原语（18 个）---
    (1, "fire", [], "projectile", "炽焰三连矢", "朝前方微扇形连射三枚小火球，覆盖近中距离敌群，功率控制在T1以内"),
    (1, "fire", [], "burst", "赤烬裂地爆", "在目标落点瞬发一次火焰爆发并略微震退周围目标，附带地面警示环"),
    (1, "wind", [], "beam", "流风斩影束", "沿瞄准方向释放一道窄幅高速风刃光束，瞬间贯穿直线上多个敌人并轻推"),
    (1, "wind", [], "projectile", "双旋风飞镰", "向左右偏角各发一枚回旋风弹并在0.35秒后用steer向目标收束合击"),
    (1, "lightning", [], "beam", "惊雷一线天", "向前射出高伤瞬发雷霆光束，借雷系原生特性连锁跳伤邻近目标"),
    (1, "lightning", [], "projectile", "磁雷脉冲丸", "发射贯穿雷球，击中第一个目标后触发小范围电弧爆裂"),
    (1, "ice", [], "projectile", "霜针连刺", "快速连发三枚小冰针，连续两次命中同一目标即可将其冻结"),
    (1, "ice", [], "burst", "凛冬冰晶炸", "在目标落点生成寒冰环并引爆两次小范围霜击，先减速后冻结"),
    (1, "plant", [], "projectile", "青藤毒棘弹", "发射带弧线的剧毒孢子抛射弹，落地爆裂并触发植物缠绕定身（标签含剧毒）"),
    (1, "plant", [], "burst", "古木根须震", "在落点唤起范围藤蔓震爆，将附近敌人定身在原地"),
    (1, "space", [], "beam", "星芒折光射线", "释放一道圣光感十足的瞬发折光射线（标签含圣光），高速度贯通目标"),
    (1, "space", [], "burst", "虚空聚星爆", "在目标落点施放带负向impulse(-1.4)的爆发，把周围敌人拉向爆心"),
    (1, "shadow", [], "projectile", "幽影穿刺镖", "发射高速暗影飞镖穿透直线上敌人并施加易伤"),
    (1, "shadow", [], "beam", "暮光噬甲束", "释放暗影光束穿透护盾与敌阵，精准击中同层直线上的目标"),
    (1, "fire", ["fire", "lightning"], "projectile", "炎雷双星爆", "先射出一枚雷弹，命中后在hit点补发一颗火焰范围爆发"),
    (1, "ice", ["ice", "wind"], "burst", "风霜扫叶斩", "扇形发射两道疾风刃并在落点炸出寒霜小爆发（标签含斩击）"),
    (1, "plant", ["plant", "fire"], "projectile", "腐孢燃爆丸", "抛射一枚植物毒孢，落地时引发炽焰毒雾爆裂（标签含剧毒）"),
    (1, "space", ["space", "lightning"], "beam", "耀光裂穹枪", "发出耀眼圣光雷霆长枪光束，远距离精准贯穿目标（标签含圣光）"),

    # --- T2 复合学者（24 个）---
    (2, "fire", [], "field", "焦土余烬阵", "在落点铺开持续3秒的火焰领域，灼烧同层进入的敌人"),
    (2, "fire", [], "detonate", "燃印连环引", "给落点附近敌人挂燃烧status，1秒后consume引爆剩余伤害"),
    (2, "fire", [], "shield", "炎铠反震环", "展开吸收护盾并同时在周围引爆火焰震环击退近身敌人"),
    (2, "wind", [], "vortex", "清风聚灵涡", "展开持续3秒的牵引旋风field，将附近敌人持续拉向风眼并切割"),
    (2, "wind", [], "shift", "踏风瞬步斩", "向前方侧翼dash突进3米并立即释放一道wind穿透光束"),
    (2, "wind", [], "orbit", "四方御风刃", "召唤3枚环绕主角的贯穿风刃，用steer旋转并在碰到敌人时造成切割"),
    (2, "lightning", [], "field", "雷云轰顶域", "在落点展开持续2.5秒的雷电场，周期落雷连锁跳伤周围目标"),
    (2, "lightning", [], "detonate", "感电爆破印", "给目标挂上雷系status印记，0.8秒后consume引爆触发连锁闪电"),
    (2, "lightning", [], "shift", "雷闪突袭枪", "向目标方向dash突进并立刻向正前方发射高速雷电射线"),
    (2, "ice", [], "field", "霜寒凝狱阵", "在目标落点展开持续3秒的玄冰领域，反复冻伤并冰封范围内敌军"),
    (2, "ice", [], "shield", "玄冰晶盾术", "展开厚实护盾并向周围震出寒霜爆发，减速逼近的敌人"),
    (2, "ice", [], "detonate", "冰魄碎印诀", "对目标施加霜痕status，片刻后consume引爆余霜冻结目标"),
    (2, "plant", [], "totem", "毒藤哨兵桩", "立起植物诱饵图腾decoy，并在0.5秒后从图腾锚点朝敌人发射毒刺弹（标签含剧毒）"),
    (2, "plant", [], "field", "瘴气孢子林", "在落点展开毒孢植物领域field，持续伤害并定身范围内敌群（标签含剧毒）"),
    (2, "plant", [], "mark", "荆棘缠魂锁", "给附近最多两名敌人施加植物持续伤害status，不断触发定身缠绕"),
    (2, "space", [], "vortex", "星渊引力井", "展开空间牵引field，持续把周围敌人拽入奇点中心并造成伤害"),
    (2, "space", [], "shift", "星界折跃阵", "向前安全dash位移3.5米，并在出发点留下爆发圣光波（标签含圣光）"),
    (2, "space", [], "shield", "折光棱镜壁", "张开折光护盾并朝正前方释放一道圣光折光射线（标签含圣光）"),
    (2, "shadow", [], "mark", "蚀骨暗影蚀", "对落点附近敌人施加暗影持续status，全额维持易伤减防"),
    (2, "shadow", [], "detonate", "夜幕噬印爆", "给目标种下暗影status印记，1秒后consume引爆高额暗影伤"),
    (2, "shadow", [], "beam", "影遁断罪光", "先用shift短距横移2米再射出穿透暗影射线，附带击退push"),
    (2, "fire", ["fire", "wind"], "vortex", "赤岚炎卷", "发射一枚火焰飞弹同时在落点拉起微牵引狂岚旋风field"),
    (2, "lightning", ["lightning", "ice"], "projectile", "雷霜双极箭", "连发一枚玄冰箭与一枚狂雷束，先冻后电连锁清场"),
    (2, "shadow", ["shadow", "plant"], "totem", "幽影枯木桩", "召唤暗影植物诱饵图腾并朝最近敌人挂上易伤status"),

    # --- T3 进阶构筑（24 个）---
    (3, "fire", [], "orbit", "赤阳绕身剑", "在身周召唤4枚环绕飞行的炽焰剑气弹，自动 steer 扫过四周敌军（标签含剑阵）"),
    (3, "fire", [], "totem", "火灵烽火台", "放置火焰诱饵图腾decoy，每隔0.6秒从图腾朝敌人发射小火球"),
    (3, "fire", [], "vortex", "熔炉漩涡", "展开高能火焰field并带pull拉扯敌人，结束前补发中心burst爆裂"),
    (3, "wind", [], "orbit", "青霄剑轮阵", "生成4柄绕身旋转的风系剑气弹，steer 追击最近敌人并造成贯穿斩击（标签含剑阵）"),
    (3, "wind", [], "push", "怒涛排山掌", "向目标释放风压burst并用push强力击退范围内最多两名敌人"),
    (3, "wind", ["wind", "lightning"], "field", "岚霆风暴眼", "展开向目标缓缓移动的雷风field（vx/vy随动），持续拉扯与连锁电击"),
    (3, "lightning", [], "orbit", "天雷飞剑匣", "展开3道高速雷弧飞弹环绕自身，感应到敌人即steer突刺（标签含剑阵）"),
    (3, "lightning", [], "totem", "导雷镇岳桩", "召唤雷系图腾decoy，从图腾位置定期向敌群射出连锁雷束"),
    (3, "lightning", ["lightning", "shadow"], "detonate", "紫霄破甲印", "先施加暗影易伤status再射出穿透雷束，最后consume引爆暗影印记"),
    (3, "ice", [], "vortex", "寒渊冰漩", "展开带强力pull的玄冰漩涡field，把敌人聚拢并连续冻结"),
    (3, "ice", [], "totem", "冰晶守护塔", "立起冰霜图腾decoy，周期朝最近敌人发射冰锥触发减速冻结"),
    (3, "ice", ["ice", "space"], "detonate", "星霜碎界爆", "在目标处拉起聚怪冰burst并挂霜印status，1秒后consume裂爆"),
    (3, "plant", [], "totem", "百草机甲桩", "放置耐打的植物图腾decoy，周期向周围释放定身藤蔓burst（标签含剧毒）"),
    (3, "plant", ["plant", "wind"], "vortex", "毒雾风旋", "释放带牵引的毒孢风field，把敌群卷在一起定身腐蚀（标签含剧毒）"),
    (3, "plant", [], "detonate", "万毒催芽爆", "同时给两只敌人挂上植物status，0.9秒后连续consume引爆（标签含剧毒）"),
    (3, "space", [], "orbit", "星辰护体阵", "展开3颗星光飞弹环绕主角旋转，遇到近敌自动steer飞扑（标签含圣光）"),
    (3, "space", [], "totem", "星门灯塔", "放置空间诱饵图腾decoy，从灯塔向敌人发射折光圣光束（标签含圣光）"),
    (3, "space", ["space", "fire"], "vortex", "日冕奇点", "在落点开启空间牵引field聚怪，1.2秒后向奇点中央炸开炽焰burst"),
    (3, "shadow", [], "vortex", "暗潮噬魂涡", "展开带牵引pull的暗影field，聚拢敌军同时施加群体易伤"),
    (3, "shadow", [], "shield", "幽冥反伤衣", "开启暗影护盾并持续监测lastHit，受击立刻在四周释放暗影震爆"),
    (3, "shadow", ["shadow", "ice"], "detonate", "玄幽绝域印", "给目标种下暗影与寒霜双status，1.2秒后同步consume引爆"),
    (3, "fire", ["fire", "plant"], "totem", "爆燃荆棘偶", "立起植物图腾decoy并在图腾旁铺开燃烧field灼烧围攻敌人"),
    (3, "wind", ["wind", "space"], "shift", "折空疾风刃", "先dash突进至安全角度，再放出带负向impulse的折空斩击burst（标签含斩击）"),
    (3, "ice", ["ice", "lightning"], "beam", "冰雷双生枪", "射出两道平行交错的寒冰光束与雷霆光束，冻结兼连锁杀伤"),

    # --- T4 宗师级复合联动（22 个）---
    (4, "fire", [], "projectile", "流星陨火雨", "从高空worldZ先后落下3颗火陨石（gravity=9），落地各触发范围burst"),
    (4, "fire", ["fire", "shadow"], "detonate", "业火噬魂阵", "先挂暗影易伤status，再展开火焰field灼烧，最后consume引爆"),
    (4, "wind", [], "orbit", "万刃归宗阵", "召唤5柄风系飞剑环绕自身并分批steer出击刺穿敌群（标签含剑阵）"),
    (4, "wind", ["wind", "fire"], "vortex", "焚天飓风眼", "召唤移动火焰风暴field牵引聚怪，并每隔0.8秒射出一道风刃"),
    (4, "lightning", [], "beam", "五雷轰顶阵", "从高空与主角依次打出3道交叉雷霆beam，借连锁彻底清理怪群"),
    (4, "lightning", ["lightning", "space"], "vortex", "穹顶磁暴圈", "开启空间引力field把敌人拉到中央，紧接着补上高伤雷霆burst"),
    (4, "ice", [], "projectile", "九霄玄冰坠", "从高空垂直落下3根冰锥弹体，落地连续爆裂大面积冻结"),
    (4, "ice", ["ice", "shadow"], "field", "永夜霜封域", "展开寒冰field冻住敌人，同时给最近两只敌人挂暗影易伤status"),
    (4, "plant", ["plant", "lightning"], "totem", "雷藤神木哨", "立起大半径植物图腾decoy，周期从图腾朝敌人射出连锁雷球"),
    (4, "plant", [], "vortex", "古树缠心狱", "先用pull风藤field聚拢定身，再引爆一次植物毒孢burst（标签含剧毒）"),
    (4, "space", [], "shift", "星穹三折斩", "发动一次瞬步dash并在起终点各释放一道高雅圣光beam（标签含圣光）"),
    (4, "space", ["space", "wind"], "vortex", "天穹回流阵", "在目标处拉起超大牵引field，并朝四周发射两枚折返风刃"),
    (4, "shadow", [], "orbit", "幽冥飞刃阵", "唤出4枚暗影飞刃环绕自身，自动steer追击易伤目标（标签含剑阵）"),
    (4, "shadow", ["shadow", "fire"], "detonate", "烬夜双绝斩", "向目标射出火焰穿透弹并挂暗影status，0.9秒后引爆造成连环爆发"),
    (4, "fire", ["fire", "ice"], "detonate", "冰火两重天", "先发寒冰弹冻结目标，随后投出火弹落地触发烈焰burst"),
    (4, "lightning", ["lightning", "wind"], "shift", "御雷乘风闪", "开启护盾并dash前冲，同时在路径发射雷风双色光束"),
    (4, "plant", ["plant", "space"], "totem", "星蔓圣树塔", "召唤空间植物图腾decoy，每隔0.6秒发射一枚折光毒孢（标签含剧毒）"),
    (4, "ice", ["ice", "plant"], "field", "霜藤困兽牢", "铺开玄冰领域field，同时对目标施加植物毒蚀status双重硬控"),
    (4, "shadow", [], "totem", "影武者分身", "召唤暗影诱饵图腾decoy吸引火力，并从分身位置反复射出暗影束"),
    (4, "space", ["space", "ice"], "shield", "琉璃圣盾诀", "展开强力护盾并在周围释放冰光折跃burst震退并冻结贴脸敌人（标签含圣光）"),
    (4, "fire", [], "shield", "浴火重生铠", "展开护盾同时在脚下点燃持续2.5秒的火焰field，受击时再炸开火环"),
    (4, "wind", ["wind", "plant"], "beam", "青萍落羽斩", "连发两道带推力的狂岚光束，末尾补发一枚植物根须burst（标签含斩击）"),

    # --- T5 深渊宗师脑洞构筑（22 个）---
    (5, "fire", ["fire", "lightning"], "projectile", "天火雷劫柱", "T5终极构筑：高空连坠2颗火陨石并同步打出贯通雷霆光束"),
    (5, "wind", ["wind", "space"], "orbit", "太虚剑罡阵", "T5终极构筑：召唤4道飞剑环绕自身并辅以空间牵引爆发聚怪（标签含剑阵）"),
    (5, "lightning", ["lightning", "ice"], "vortex", "凛雷寂灭涡", "T5终极构筑：展开冰霜牵引field聚怪冻结，随后两道雷beam交叉轰击"),
    (5, "ice", ["ice", "space"], "projectile", "广寒星陨落", "T5终极构筑：从高空抛落冰星弹，落地引爆大范围寒霜聚怪burst"),
    (5, "plant", ["plant", "fire"], "totem", "焚林毒心柱", "T5终极构筑：立起植物图腾decoy，围绕图腾点燃灼烧field并挂毒status（标签含剧毒）"),
    (5, "space", ["space", "shadow"], "vortex", "黑洞吞星域", "T5终极构筑：开启强力空间pull黑洞field，并叠加暗影易伤status"),
    (5, "shadow", ["shadow", "lightning"], "detonate", "九幽雷罚印", "T5终极构筑：挂暗影status后用雷束贯通，最后consume引爆收割"),
    (5, "fire", ["fire", "wind"], "orbit", "赤霄凤舞轮", "T5终极构筑：3枚火羽环绕旋转飞击敌人，同时在落点拉起微风牵引field"),
    (5, "wind", ["wind", "shadow"], "shift", "无影残风斩", "T5终极构筑：开启护盾后dash闪现切入，连续释放暗影风系光束（标签含斩击）"),
    (5, "lightning", [], "shield", "雷神护体甲", "T5终极构筑：展开高额护盾并铺开随动雷电field反击贴身敌人"),
    (5, "ice", ["ice", "fire"], "detonate", "霜火逆乱诀", "T5终极构筑：给目标挂寒霜status，投火弹命中后立即consume引爆"),
    (5, "plant", ["plant", "shadow"], "field", "百鬼毒瘴泽", "T5终极构筑：大范围毒植物field持续定身，同步挂暗影易伤status（标签含剧毒）"),
    (5, "space", [], "beam", "耀世圣光裁", "T5终极构筑：在落点召唤星门图腾decoy，由主角与星门各发射一道圣光beam（标签含圣光）"),
    (5, "shadow", [], "projectile", "群鸦夜袭阵", "T5终极构筑：连发4只追踪steer的暗影飞弹分头扑击附近敌人"),
    (5, "fire", [], "detonate", "焚心爆炎种", "T5终极构筑：连给两只目标种下燃烧status并放出一记范围burst，片刻后同步consume"),
    (5, "wind", [], "push", "九天扶摇波", "T5终极构筑：展开移动狂岚field，0.8秒后释放强烈wind击退burst清场"),
    (5, "lightning", ["lightning", "plant"], "totem", "天雷枯荣阵", "T5终极构筑：放置植物图腾decoy并在落点展开雷电field形成阵地防线"),
    (5, "ice", [], "orbit", "玄霜飞剑幕", "T5终极构筑：召唤4枚玄冰飞剑环绕自身，自动steer飞刺冻结敌军（标签含剑阵）"),
    (5, "plant", ["plant", "ice"], "detonate", "寒毒连枝爆", "T5终极构筑：给目标同时施加毒棘与冰霜status，依次consume连爆（标签含剧毒）"),
    (5, "space", ["space", "fire"], "shift", "星火巡天跃", "T5终极构筑：向前dash跃迁并在落点铺开烈焰field与折光护盾（标签含圣光）"),
    (5, "shadow", ["shadow", "wind"], "vortex", "夜刃千风牢", "T5终极构筑：开启暗影牵引field聚怪易伤，期间连发两道疾风穿透弹（标签含斩击）"),
    (5, "fire", ["fire", "space"], "burst", "赤星天幕破", "T5终极构筑：先放出聚怪空间burst，0.5秒后同点降下炽焰陨爆收割"),
]


def extract_json_object(text: str):
    text = text.strip()
    fence = re.search(r"```(?:json)?\s*(\{[\s\S]*?\})\s*```", text)
    if fence:
        try:
            return json.loads(fence.group(1))
        except Exception:
            pass
    start = text.find("{")
    if start == -1:
        return None
    depth = 0
    in_str = False
    esc = False
    for i in range(start, len(text)):
        ch = text[i]
        if in_str:
            if esc:
                esc = False
            elif ch == "\\":
                esc = True
            elif ch == '"':
                in_str = False
        else:
            if ch == '"':
                in_str = True
            elif ch == "{":
                depth += 1
            elif ch == "}":
                depth -= 1
                if depth == 0:
                    chunk = text[start : i + 1]
                    try:
                        return json.loads(chunk)
                    except Exception:
                        break
    return None


def load_coder_model(model_name: str, torch, AutoModelForCausalLM, AutoTokenizer, use_4bit_force=False):
    vram_gb = torch.cuda.get_device_properties(0).total_memory / (1024**3) if torch.cuda.is_available() else 0
    major = torch.cuda.get_device_capability(0)[0] if torch.cuda.is_available() else 0
    compute_dtype = torch.bfloat16 if major >= 8 else torch.float16
    print(f"Detected GPU VRAM: {vram_gb:.1f} GB | sm_major={major} | dtype={compute_dtype} | model={model_name}", flush=True)

    tokenizer = AutoTokenizer.from_pretrained(model_name, trust_remote_code=False)
    tokenizer.padding_side = "left"
    if tokenizer.pad_token is None:
        tokenizer.pad_token = tokenizer.eos_token

    if not use_4bit_force and (vram_gb >= 35 or ("7B" in model_name and vram_gb >= 22)):
        model = AutoModelForCausalLM.from_pretrained(
            model_name, torch_dtype=compute_dtype, device_map="auto", trust_remote_code=False
        )
        default_bs = 8 if vram_gb >= 35 else 4
    else:
        from transformers import BitsAndBytesConfig
        bnb = BitsAndBytesConfig(
            load_in_4bit=True,
            bnb_4bit_compute_dtype=compute_dtype,
            bnb_4bit_quant_type="nf4",
            bnb_4bit_use_double_quant=True,
        )
        model = AutoModelForCausalLM.from_pretrained(
            model_name, quantization_config=bnb, device_map="auto", trust_remote_code=False
        )
        default_bs = 8 if vram_gb >= 14 else 4
    return model, tokenizer, default_bs


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--model", default="Qwen/Qwen2.5-Coder-14B-Instruct")
    parser.add_argument("--fallback-model", default="Qwen/Qwen2.5-Coder-7B-Instruct")
    parser.add_argument("--out", default="/content/codex-colab-raw.json")
    parser.add_argument("--repair", default="")
    parser.add_argument("--limit", type=int, default=0)
    parser.add_argument("--batch-size", type=int, default=0)
    args = parser.parse_args()

    import torch
    from transformers import AutoModelForCausalLM, AutoTokenizer

    t0 = time.time()
    prompts = []
    repair_mode = bool(args.repair)

    if repair_mode:
        raw_fail = json.loads(Path(args.repair).read_text(encoding="utf-8"))
        fail_list = raw_fail.get("failures", []) if isinstance(raw_fail, dict) else raw_fail
        if args.limit > 0:
            fail_list = fail_list[: args.limit]
        print(f"Repair mode: {len(fail_list)} failed candidates", flush=True)
    else:
        specs = SPELL_SPECS[: args.limit] if args.limit > 0 else SPELL_SPECS
        print(f"Generate mode: specs={len(specs)}", flush=True)

    # T4 (15GB VRAM) 4-bit 量化 7B 只占 ~5GB 显存，大 batch 并行 + 关闭重复日志，速度远超 14B/FP16
    vram_gb_probe = torch.cuda.get_device_properties(0).total_memory / (1024**3) if torch.cuda.is_available() else 0
    primary_model = args.model
    force_4bit = False
    if vram_gb_probe < 20 and "14B" in primary_model:
        print(f"[INFO] VRAM={vram_gb_probe:.1f}GB < 20GB -> using 4-bit {args.fallback_model} directly", flush=True)
        primary_model = args.fallback_model
        force_4bit = True
    elif vram_gb_probe < 20 and "7B" in primary_model:
        force_4bit = True

    try:
        model, tokenizer, default_bs = load_coder_model(primary_model, torch, AutoModelForCausalLM, AutoTokenizer, use_4bit_force=force_4bit)
        active_model = primary_model
    except Exception as exc:
        print(f"[WARN] Primary model {primary_model} failed ({exc}); falling back to {args.fallback_model}", flush=True)
        gc.collect()
        if torch.cuda.is_available():
            torch.cuda.empty_cache()
        model, tokenizer, default_bs = load_coder_model(args.fallback_model, torch, AutoModelForCausalLM, AutoTokenizer, use_4bit_force=False)
        active_model = args.fallback_model

    print(f"Model ready in {time.time() - t0:.1f}s | active={active_model} | default_bs={default_bs}", flush=True)

    if repair_mode:
        for idx, entry in enumerate(fail_list):
            item = entry.get("item") if isinstance(entry, dict) else {}
            reason = str(entry.get("reason", "")) if isinstance(entry, dict) else ""
            if not isinstance(item, dict):
                continue
            tier = int(item.get("tier") or 2)
            element = item.get("element") or "fire"
            fusion = item.get("fusionElements") or []
            archetypes = item.get("archetypes") or ["projectile"]
            name_hint = item.get("name") or f"修复术式{idx+1}"
            mana_cap = 35 if tier == 1 else 60
            dur_cap = 4 if tier == 1 else 16
            user_msg = (
                f"以下《灰林前哨》法术候选未通过 QuickJS 沙箱质检，请精准修复错误并输出完整合法 JSON：\n"
                f"- 失败原因：{reason[:450]}\n"
                f"- 原候选：{json.dumps(item, ensure_ascii=False)[:1800]}\n"
                f"- 硬性约束：tier={tier}（manaCost 8..{mana_cap}，duration 0.5..{dur_cap}），"
                f"T1 严禁 field/status/push/shield/decoy/shift；总功率消耗远低于 manaCost*2；"
                f"确保施放后 2 秒内对正前方 4 米处的 view.target 造成真实伤害/控制/护盾/位移/图腾效果；"
                f"source 简洁（300..1100 字符），只输出单个合法 JSON 对象。"
            )
            text = tokenizer.apply_chat_template(
                [{"role": "system", "content": CONTRACT_BRIEF}, {"role": "user", "content": user_msg}],
                tokenize=False,
                add_generation_prompt=True,
            )
            prompts.append((idx, tier, element, fusion, archetypes[0], name_hint, text))
    else:
        for idx, (tier, element, fusion, archetype, name_hint, desc_hint) in enumerate(specs):
            mana_cap = 35 if tier == 1 else 60
            dur_cap = 4 if tier == 1 else 16
            fusion_hint = f"fusionElements 建议 {json.dumps(fusion)}" if fusion else "fusionElements 为 []"
            t1_note = "【注意】T1 严禁出现 field/status/push/shield/decoy/shift！" if tier == 1 else "可自由组合二阶原语，但严控功率预算远低于 manaCost*2。"
            user_msg = (
                f"请设计并实现一个《灰林前哨》精品法术 JSON：\n"
                f"- 目标阶位 tier: {tier}（manaCost 范围 8..{mana_cap}，duration 范围 0.5..{dur_cap}）\n"
                f"- 主源系 element: {element}（{fusion_hint}）\n"
                f"- 核心原型 archetype: {archetype}\n"
                f"- 参考创意名：{name_hint}（可优化为更具奇幻武侠质感的 4-8 字中文名）\n"
                f"- 构筑要求：{desc_hint}\n"
                f"- {t1_note}\n"
                f"- 务必保证施放后 2 秒内对正前方 4 米处的敌方目标（view.target）产生真实伤害、控制、护盾、位移或召唤效果；source 简洁（300..1100 字符）。\n"
                f"请只输出严格合法的 JSON 对象，所有 JS 代码必须写在 source 字符串内并正确转义引号。"
            )
            text = tokenizer.apply_chat_template(
                [{"role": "system", "content": CONTRACT_BRIEF}, {"role": "user", "content": user_msg}],
                tokenize=False,
                add_generation_prompt=True,
            )
            prompts.append((idx, tier, element, fusion, archetype, name_hint, text))

    batch_size = args.batch_size if args.batch_size > 0 else default_bs
    results = []
    out_path = Path(args.out)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    gen_start = time.time()
    pos = 0
    while pos < len(prompts):
        batch = prompts[pos : pos + batch_size]
        texts = [item[6] for item in batch]
        try:
            inputs = tokenizer(texts, return_tensors="pt", padding=True, truncation=True, max_length=3584).to(model.device)
            with torch.inference_mode():
                outputs = model.generate(
                    **inputs,
                    max_new_tokens=640,
                    do_sample=True,
                    temperature=0.35 if repair_mode else 0.55,
                    top_p=0.9,
                    pad_token_id=tokenizer.pad_token_id,
                    eos_token_id=tokenizer.eos_token_id,
                )
        except RuntimeError as exc:
            if "out of memory" in str(exc).lower() and batch_size > 1:
                batch_size = max(1, batch_size // 2)
                print(f"[WARN] CUDA OOM -> lowering batch_size to {batch_size}", flush=True)
                gc.collect()
                torch.cuda.empty_cache()
                continue
            raise
        in_len = inputs["input_ids"].shape[1]
        for row_idx, item in enumerate(batch):
            _, tier, element, fusion, archetype, name_hint, _ = item
            gen_ids = outputs[row_idx][in_len:]
            decoded = tokenizer.decode(gen_ids, skip_special_tokens=True)
            obj = extract_json_object(decoded)
            if isinstance(obj, dict) and isinstance(obj.get("source"), str) and obj.get("source").strip():
                obj["tier"] = int(tier)
                obj["spaceVersion"] = 2
                obj["element"] = element
                if fusion:
                    obj["fusionElements"] = fusion
                if not obj.get("name"):
                    obj["name"] = name_hint
                if not isinstance(obj.get("archetypes"), list) or not obj["archetypes"]:
                    obj["archetypes"] = [archetype]
                elif archetype not in obj["archetypes"]:
                    obj["archetypes"].insert(0, archetype)
                results.append(obj)
            else:
                print(f"[WARN] Failed parse for {name_hint}: {decoded[:160]!r}", flush=True)

        pos += len(batch)
        out_path.write_text(
            json.dumps({"generatedAt": int(time.time()), "model": active_model, "repair": repair_mode, "partial": pos < len(prompts), "candidates": results}, ensure_ascii=False, indent=2),
            encoding="utf-8",
        )
        pct = round(pos * 100 / max(1, len(prompts)))
        elapsed = time.time() - gen_start
        eta = round(elapsed / max(1, pos) * (len(prompts) - pos))
        print(f"AGY_PROGRESS {pct} ETA {eta}s | done={pos}/{len(prompts)} parsed={len(results)}", flush=True)

    out_path.write_text(json.dumps({"generatedAt": int(time.time()), "model": active_model, "repair": repair_mode, "candidates": results}, ensure_ascii=False, indent=2), encoding="utf-8")
    print(f"DONE! parsed={len(results)}/{len(prompts)} elapsed={time.time()-gen_start:.1f}s saved={out_path}", flush=True)

    del model
    gc.collect()
    if torch.cuda.is_available():
        torch.cuda.empty_cache()


if __name__ == "__main__":
    main()
