/** 在独立线程复用 QuickJS 上下文，只向主线程返回可克隆的预检报告。 */
import { parentPort, workerData } from 'node:worker_threads';
import { prepareAbilityRuntime } from '../ability.mjs';
import { inspectionKey, inspectChipCompatibility } from './caster.mjs';
import { inspectNemesisSpell } from './nemesis.mjs';

// 复用正式战斗钩子，独立脚本只启用调用方已注册的内置系统。
import { registerWorldSystems } from './world.mjs';
import { listSimSystems, unregisterSimSystem } from './sim-hooks.mjs';

if (workerData?.systems?.length) {
  registerWorldSystems();
  for (const system of listSimSystems()) {
    if (!workerData.systems.includes(system.id)) unregisterSimSystem(system.id);
  }
}

parentPort.on('message', ({ requestId, skill, kind, key }) => {
  const reply = { requestId, kind, key };
  try {
    prepareAbilityRuntime();
    if (inspectionKey(skill, kind) !== key) throw new Error('排队期间法术定义已变更');
    const result = kind === 'nemesis' ? inspectNemesisSpell(skill) : inspectChipCompatibility(skill, kind);
    parentPort.postMessage({ ...reply, result });
  } catch (error) {
    parentPort.postMessage({ ...reply, error: String(error?.message ?? error) });
  }
});
