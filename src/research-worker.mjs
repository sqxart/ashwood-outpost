import {parentPort,workerData} from 'node:worker_threads';
import {runCodingAgent} from '../coding-agent.mjs';
import {importCooldowns,setCooldownListener} from '../providers.mjs';
importCooldowns(workerData?.cooldowns);
setCooldownListener(entry=>{try{parentPort.postMessage({type:'cooldown',entry});}catch{}});
try{
  const result=await runCodingAgent({...workerData,tier:workerData.tier??2,onProgress:progress=>parentPort.postMessage({type:'progress',progress})});
  parentPort.postMessage({type:'ready',result});
}catch(error){parentPort.postMessage({type:'failed',error:error.message,generationId:error.generationId});}
