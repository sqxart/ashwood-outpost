import fs from 'node:fs';
import {runCodingAgent} from '../coding-agent.mjs';
const generationId='6177fa70-d119-495b-b5ec-3d8203675fea';
const saved=JSON.parse(fs.readFileSync(new URL(`../generated/${generationId}/agent-state.json`,import.meta.url),'utf8'));
const feedback='已定位两处问题。第一，trial-25 的野外目标 wild=(31,21.5,z0)、lateWild=(30,25.2,z0)，而火场中心(23,23,z4)、半径4.5；它们既不在范围内又是其他楼层。期望这次露台施放伤害它们违反表面绑定和原半径。请明确纠正该测试：同次施放它们应零伤害；另建真正站在野外地面、瞄准野外同层范围内目标的独立场景，验证野外有效与迟到者有效。不要改技能半径或数值去满足错误测试。第二，当前fieldOpen判断在屋顶下反而省略exposure:sky，导致大厅和地下各20伤害；火雨火场需要始终具有天空暴露条件，请修复这一逻辑，在屋顶下明确检查全程0伤害。旧程序参数35/10/4、半径4.5、5DPS、2个伤害2的非贯穿火球保持。只修这两处原因，复跑全部原意场景和套件后提交。';
const result=await runCodingAgent({request:saved.request,tier:saved.tier,jobId:saved.jobId,resumeGenerationId:generationId,feedback,onProgress:p=>console.log(p.stage,p.revision,p.attempts?.length)});
fs.writeFileSync(new URL('../evidence/revised-preserved-烬落火雨.json',import.meta.url),JSON.stringify(result,null,2));console.log('READY',result.candidate.generationId);
