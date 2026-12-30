import { shutdownInspectionPool } from './src/inspection-pool.mjs';
import { channel } from 'node:diagnostics_channel';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { encodeSnapshot, findSnapshot, snapshotGeneration } from './src/snapshot-encoder.mjs';
import { createStreamRegistry } from './src/sse-stream.mjs';
import { JobScheduler, verifyVipCode, reserveQuota } from './src/job-ledger.mjs';
import { SessionHub, IpRateLimiter, pageSessionId } from './src/session-hub.mjs';
import { Research, validateResearchInput } from './src/research.mjs';
import { assertServerContentAllowed } from './src/content-guard-node.mjs';
import { createServer } from 'node:http';
import { createGzip, constants as zlibConstants } from 'node:zlib';
import { existsSync, realpathSync } from 'node:fs';
import { readFile, lstat } from 'node:fs/promises';
import { resolve, join, extname, dirname, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WorldStore } from './src/store.mjs';
import { acquireDataDirLock, normalizeDataDir } from './src/data-lock.mjs';
import { prepareAbilityRuntime, compileCheckAbility } from './ability.mjs';
import { StreamingWorld, registerWorldSystems } from './src/world.mjs';
import { BlueprintForge } from './src/world-blueprint.mjs';
import { isMission } from './src/missions.mjs';
import { normalizeSharedSpell } from './src/spell-share.mjs';
import { appendFeedbackRecord, appendForgeTelemetry, recordResearchTelemetry } from './src/spell-feedback-store.mjs';
import { runWorkshopRangeTrial, trialAbility } from './trial.mjs';
import { GENERATOR_VERSION_V4 } from './src/generator.mjs';
import { ECONOMY, spellTier, unlockedSlots } from './src/economy.mjs';
import { reviewResponse, collectReviewBundle, exportReviewJson, exportReviewMarkdown } from './src/review-export.mjs';
import { maintenanceManager, revertStationProtocol } from './src/maintenance-agent.mjs';
import { modelState, updateModelSettings } from './model.mjs';
import { probeByok } from './src/byok-probe.mjs';
import { BYOK_HEADERS, validateByokGatewayHeaders } from './src/llm-safety.mjs';

prepareAbilityRuntime();
registerWorldSystems();

const root = dirname(fileURLToPath(import.meta.url));
let port = Number(process.env.ASHWOOD_PORT || process.env.PORT || process.env.LAYERS_PORT || 63941);
const multiuser = process.env.ASHWOOD_MULTIUSER === '1';
function parseBoolEnv(raw, fallback) {
  const value = raw?.trim().toLowerCase();
  if (['1','true','yes','on'].includes(value)) return true;
  if (['0','false','no','off'].includes(value)) return false;
  return fallback;
}
const publicMode = parseBoolEnv(process.env.ASHWOOD_PUBLIC_MODE, false);
const enableReview = parseBoolEnv(process.env.ASHWOOD_ENABLE_REVIEW, !publicMode);
const allowServerSim = parseBoolEnv(process.env.ASHWOOD_ALLOW_SERVER_SIM, !publicMode);
function buildPublicConfig() {
  const icpNumber = process.env.ASHWOOD_ICP_NUMBER?.trim() || '';
  const mpsNumber = process.env.ASHWOOD_MPS_NUMBER?.trim() || '';
  const mpsCode = process.env.ASHWOOD_MPS_CODE?.trim() || '';
  return { icpNumber, icpUrl: icpNumber ? 'https://beian.miit.gov.cn/' : '', mpsNumber, mpsCode,
    mpsUrl: mpsNumber ? (mpsCode ? 'https://beian.mps.gov.cn/#/query/webSearch?code=' + encodeURIComponent(mpsCode) : 'https://beian.mps.gov.cn/') : '',
    siteNotice: process.env.ASHWOOD_SITE_NOTICE || '', assetBase: process.env.ASHWOOD_ASSET_BASE || '',
    enableReview, allowServerSim, multiuser };
}
const bind = process.env.ASHWOOD_BIND || '127.0.0.1';
const dbPath = resolve(process.env.ASHWOOD_DATA_DIR || process.env.LAYERS_DATA_DIR || join(root, 'data'), 'worlds.sqlite');
// 必须先取得目录写权，后续构造函数会迁移 SQLite 并恢复研究预留。
const dataLock = acquireDataDirLock(dirname(dbPath), { port, bind });
process.on('exit', () => dataLock.release());
const parseOptionalInt = raw => {
  if (raw === undefined || raw === '') return undefined;
  const value = Number(raw);
  return Number.isInteger(value) ? value : undefined;
};
const rawStartTier = parseOptionalInt(process.env.ASHWOOD_START_TIER);
const rawStartSalvage = parseOptionalInt(process.env.ASHWOOD_START_SALVAGE);
// 多用户公网模式严禁自动授予便携检视预设，确保新玩家仍从 Tier 0 起步。
const portableReview = !multiuser && process.env.ASHWOOD_PORTABLE_REVIEW === '1';
const startTier = rawStartTier !== undefined
  ? Math.max(0, Math.min(4, rawStartTier))
  : (portableReview ? 4 : undefined);
const startSalvage = !multiuser
  ? (rawStartSalvage !== undefined ? Math.max(0, rawStartSalvage) : (portableReview ? 10000 : undefined))
  : undefined;
const portablePresetActive = !multiuser && (portableReview || (startTier === 4 && (startSalvage ?? 0) > 0));
const emptyLibrary = process.env.ASHWOOD_EMPTY_LIBRARY === '1';
if (!process.env.ASHWOOD_USAGE_DIR) process.env.ASHWOOD_USAGE_DIR = dirname(dbPath);
const feedbackSalt = process.env.ASHWOOD_FEEDBACK_SALT || randomBytes(32).toString('hex');
const emitRetention = event => { try { appendForgeTelemetry(dirname(dbPath), event); } catch { /* 留存遥测不阻塞战斗 */ } };
const hub = multiuser ? new SessionHub({
  directory: dirname(dbPath),
  startTier,
  onResearchFinish: (job, handle) => recordResearchTelemetry(dirname(dbPath), job, join(handle.dir, 'generated')),
  onRetentionEvent: emitRetention,
}) : null;
const scheduler = multiuser ? null : new JobScheduler();
const blueprintForge = multiuser ? null : new BlueprintForge(dirname(dbPath), { scheduler, outputRoot: join(dirname(dbPath), 'generated') });
const store = multiuser ? null : new WorldStore(dbPath), game = multiuser ? null : new StreamingWorld(store, { startTier, startSalvage, emptyLibrary, blueprintForge, scheduler, onRetentionEvent: emitRetention });
const research = multiuser ? null : new Research(dirname(dbPath), {
  scheduler,
  outputRoot: join(dirname(dbPath), 'generated'),
  onFinish: job => recordResearchTelemetry(dirname(dbPath), job, join(dirname(dbPath), 'generated')),
  // 重启时以同一笔 SQLite 预留的核销状态恢复任务；本地模拟任务不读写远端档案。
  isSettled: job => job.localSim ? Boolean(job.settled) : game.profile.state.researchReservations?.[job.reservationId || job.id]?.status === 'settled',
  onSettle: (job, candidate) => { if (!job.localSim) game.settleResearchSkill(job, candidate); },
  onReserve:(job,id)=>job.localSim?0:game.profile.reserveResearch(job.mode||'create',job.request.slice(0,24),id),
  onRefund: (job, reason) => {
    if (job.localSim) return 0;
    const refunded = game.profile.refundResearch(job.reserved, reason, job.reservationId||job.id);
    if (refunded > 0) game.message = `研究未完成，已全额退还 ${refunded} 研究点。`;
    return refunded;
  },
});
if(blueprintForge){
  blueprintForge.referencedOutputs=()=>research.jobs.map(j=>j.generationId);
  blueprintForge.runningResearch=()=>research.jobs.filter(j=>j.status==='running').map(j=>j.id);
}
for(const [id,r] of Object.entries(game?.profile.state.researchReservations||{})){
  if(r.status==='reserved'&&!research.jobs.some(j=>(j.reservationId||j.id)===id))game.profile.refundResearch(r.amount,'启动中断退还',id);
}
const mime = { '.svg': 'image/svg+xml; charset=utf-8', '.html': 'text/html; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8', '.glb': 'model/gltf-binary', '.wasm': 'application/wasm', '.webp': 'image/webp', '.png': 'image/png', '.ogg': 'audio/ogg', '.webm': 'audio/webm', '.m4a': 'audio/mp4', '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.ttf': 'font/ttf', '.txt': 'text/plain; charset=utf-8' };
/** 直接发送已经编码的 JSON，避免再次遍历快照。 */
function jsonWire(res, code, wire) {
  const body = Buffer.isBuffer(wire) ? wire : Buffer.from(String(wire), 'utf8');
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'Content-Length': body.byteLength });
  if (res.req?.method === 'HEAD') return res.end();
  res.end(body);
}
/** 普通业务对象沿用相同的响应头。 */
function json(res, code, value) { return jsonWire(res, code, JSON.stringify(value)); }

/** 验收目录只提供普通文件，逐级检查目录项以拒绝链接及目录访问。 */
async function serveAcceptance(res, pathname) {
  const forbidden = { error: '路径不在验收目录中' };
  let rel;
  try {
    rel = pathname === '/acceptance' || pathname === '/acceptance/' ? 'index.html'
      : decodeURIComponent(pathname.slice('/acceptance/'.length));
  } catch (error) {
    if (error instanceof URIError) return json(res, 403, forbidden);
    throw error;
  }
  const parts = rel.split('/');
  // 冒号可在 Windows 上指向备用数据流，末尾空格或句点也会改变路径含义。
  if (rel.includes('\0') || rel.includes('\\') || rel.includes(':') || rel.startsWith('/')
    || parts.some(part => /[. ]$/.test(part) || !part)) return json(res, 403, forbidden);
  const acceptanceRoot = resolve(root, 'evidence', 'v4-showcase');
  const target = resolve(acceptanceRoot, rel);
  if (target !== acceptanceRoot && !target.startsWith(acceptanceRoot + sep)) return json(res, 403, forbidden);

  let current = root;
  for (const part of ['evidence', 'v4-showcase', ...parts.slice(0, -1)]) {
    current = join(current, part);
    const entry = await lstat(current);
    if (entry.isSymbolicLink() || !entry.isDirectory()) return json(res, 403, forbidden);
  }
  const entry = await lstat(target);
  if (entry.isSymbolicLink() || !entry.isFile()) return json(res, 403, forbidden);

  const bytes = await readFile(target);
  const extension = extname(target).toLowerCase();
  const contentType = extension === '.webm' ? 'video/webm' : mime[extension] || 'application/octet-stream';
  res.writeHead(200, { 'Content-Type': contentType, 'Cache-Control': 'no-cache' });
  res.end(bytes);
}
const saveFingerprint = multiuser ? null : createHash('sha256').update(normalizeDataDir(dirname(dbPath)).toLowerCase()).digest('hex').slice(0, 16);
function assertJsonContentType(req) {
  const ct = String(req.headers['content-type'] || '').toLowerCase();
  if (!ct.includes('application/json')) {
    const err = new Error('仅接受 application/json 请求体');
    err.status = 415;
    err.publicMessage = '仅接受 application/json 请求体';
    throw err;
  }
}
async function body(req, maxBytes = 32768) {
  assertJsonContentType(req);
  const chunks=[];let size=0;
  for await (const part of req) {
    size+=part.length;
    if(size>maxBytes){
      const err=new Error(maxBytes<=16384?'反馈内容超过 16 KiB 上限':'请求过大');
      err.status=413;
      err.publicMessage=err.message;
      throw err;
    }
    chunks.push(part);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
}
const gamePosts = new Set(['create','delete-world','enter','camp','pause','input','attack','dash','research','research-resume','research-cancel','research-adopt','adopt-manual','research-dismiss','forge-blueprint','upgrade','weapon','difficulty','cast','equip','unequip','equip-chip','companion-kind','delete-skill','activate','save','station-revert','relic-choose','relic-equip','relic-set','abyss-boon','abyss-boon-reroll','overclock','spell-share','spell-refactor','prune-lineage','trial-range','trial-spell','skip-trials','range-options','claim-captured-spell','event-choice']);
const sessionPosts = new Set(['export','revoke-export','vip']);
const values = value => (value || '').split(/[\s,]+/).filter(Boolean);
function hosts() {
  return new Set([`127.0.0.1:${port}`, `localhost:${port}`, ...(bind === '0.0.0.0' || bind === '::' ? [] : [`${bind.includes(':') ? '[' + bind + ']' : bind}:${port}`]), ...values(process.env.ASHWOOD_ALLOWED_HOSTS)].map(h => h.toLowerCase()));
}
function origins() {
  return new Set([...hosts()].flatMap(h => ['http://' + h, 'https://' + h]).concat(values(process.env.ASHWOOD_ALLOWED_ORIGINS)));
}
function cookie(req, res, code) {
  const secure = req.socket?.encrypted || hub?.limiter.trusted(req.socket?.remoteAddress) && req.headers['x-forwarded-proto'] === 'https';
  res.setHeader('Set-Cookie', `ashwood_sid=${code}; HttpOnly; SameSite=Lax; Path=/; Max-Age=2592000${secure ? '; Secure' : ''}`);
}
function sessionCookie(req) {
  return (req.headers.cookie || '').split(';').map(s => s.trim()).find(s => s.startsWith('ashwood_sid='))?.slice('ashwood_sid='.length);
}
const reviewRoutes = new Set(['/api/review', '/api/review-export']);
const reviewLimiter = hub?.limiter ?? new IpRateLimiter();
const feedbackLimiter = new IpRateLimiter({ limits: { feedback: 5 } });
const campActions = new Map([
  ['equip', (game, data) => game.equip(data.id,data.slot)],
  ['unequip', (game, data) => game.unequip(data.slot)],
  ['equip-chip', (game, data) => game.equipChip(data.slot,data.id??data.skillId??null)],
  ['delete-skill', (game, data) => game.deleteSkill(data.id)],
  ['adopt-manual', (game, data) => game.adoptTrialManual(data.manualId)],
  ['skip-trials', (game, data) => game.skipTrials({ returnCamp: data?.returnCamp !== false })],
  ['delete-world', (game, data) => game.deleteWorld(data.id)],
  ['upgrade', (game, data) => game.upgrade(data.key)],
  ['difficulty', (game, data) => game.setDifficulty(data.key || data.difficulty)],
  ['weapon', (game, data) => game.setWeapon(data.weapon)],
  ['companion-kind', (game, data) => game.setCompanionKind(data?.kind ?? data?.companionKind)],
]);

/** 访客在第一次写盘前使用与正式请求相同的业务规则。 */
function validateFirstWrite(action, data) {
  if (campActions.has(action)) return campActions.get(action)(hub.guestGame(), data);
  switch (action) {
    case 'create': {
      if (data?.blueprintPrompt != null && String(data.blueprintPrompt).trim()) {
        blueprintPrompt({ prompt: typeof data.blueprintPrompt === 'string' ? data.blueprintPrompt : String(data.blueprintPrompt) });
      }
      return hub.guestGame().createSlot(data.id, data.name, data.seed, {version:data.version||GENERATOR_VERSION_V4,worldModifiers:data.worldModifiers});
    }
    case 'enter':
      if (!isMission(data.id)) throw new Error('世界尚未创建');
      hub.guestGame().missionEntry(data.id);
      if (data.id === 'ABYSS' && data.seed != null && !String(data.seed).trim()) throw new Error('请输入种子');
      break;
    case 'forge-blueprint': blueprintPrompt(data); break;
    case 'research-cancel':
    case 'research-dismiss':
      if (data.jobId) throw new Error('研究任务不存在');
      break;
    case 'research-adopt': throw new Error('研究尚未通过试演');
    case 'station-revert': throw new Error('尚未进入世界');
    case 'abyss-boon': return hub.guestGame().chooseAbyssBoon(data.boonId);
    case 'abyss-boon-reroll': return hub.guestGame().rerollAbyssBoons();
    case 'overclock': return hub.guestGame().buyOverclock(data.key);
    case 'relic-choose': return hub.guestGame().chooseRelic(data.choiceId, data.relicId);
    case 'relic-set': return hub.guestGame().setEquippedRelics(data.ids);
    case 'relic-equip': return Array.isArray(data.ids) ? hub.guestGame().setEquippedRelics(data.ids) : hub.guestGame().equipRelic(data.relicId, data.equip !== false);
    case 'spell-share': return hub.guestGame().importSharedSpell(data?.code ?? data?.spell);
    case 'spell-refactor': return hub.guestGame().refactorSkill({ baseId: data?.baseId, operatorId: data?.operatorId, equipSlot: data?.equipSlot });
    case 'prune-lineage': return hub.guestGame().pruneLineageSkills({ rootId: data?.rootId });
    case 'trial-spell': return normalizeSharedSpell(data?.spell);
    case 'event-choice': throw new Error('当前无法处理肉鸽事件');
    case 'range-options': throw new Error('当前不在法术靶场中');
    case 'claim-captured-spell': throw new Error('当前没有可收录的缴获法术');
    case 'trial-range': {
      if (data?.action === 'exit') return;
      const guest = hub.guestGame();
      if (data?.mode === 'equipped') {
        const unlocked = unlockedSlots(guest.profile.state);
        const equipped = guest.profile.state.equipped || {};
        const targets = unlocked.map(slot => guest.library.find(s => s.id === equipped[slot])).filter(Boolean);
        if (!targets.length && guest.library[0]) targets.push(guest.library[0]);
        if (!targets.length) throw new Error('请选择要试放的魔法');
        for (const s of targets) compileCheckAbility(s.source);
        return;
      }
      const skillId = typeof data?.skillId === 'string' && data.skillId.trim() ? data.skillId.trim() : null;
      if (skillId) {
        const target = guest.library.find(s => s.id === skillId);
        if (!target) throw new Error('请选择要试放的魔法');
        compileCheckAbility(target.source);
        return;
      }
      if (!data?.spell || typeof data.spell !== 'object') throw new Error('请选择要试放的魔法');
      const normalized = normalizeSharedSpell(data.spell);
      compileCheckAbility(normalized.source);
      break;
    }
    case 'session/vip': if (!verifyVipCode(data.code)) throw new Error('会话凭证无效'); break;
  }
}

function blueprintPrompt(data) {
  const prompt = typeof data.prompt === 'string' ? data.prompt.trim() : '';
  if (prompt.length > 200) throw new Error('蓝图词条不能超过 200 字');
  if (prompt) assertServerContentAllowed(prompt, { field: '蓝图词条' });
  return prompt;
}

const archiveCache = new WeakMap();
/** 同一游戏实例只暂存最近一次已提交版本的编码结果。 */
function archiveWire(game, sessionId) {
  game.save();
  const version = game.store.db.prepare('SELECT total_changes() AS n').get().n;
  const cached = archiveCache.get(game);
  if (cached?.version === version && cached.profileVersion === game.profile.version) return cached.wire;
  if (cached) clearTimeout(cached.timer);
  const wire = Buffer.from(JSON.stringify({hasArchive:true, ...(sessionId && {sessionId}), snapshot:game.store.exportSnapshot()}));
  const timer = setTimeout(() => archiveCache.delete(game), 250);
  timer.unref();
  archiveCache.set(game, {version, profileVersion:game.profile.version, wire, timer});
  return wire;
}

const researchRoutes = new Set(['/api/research', '/api/research-resume']);

/** 正常读完正文也会销毁可读流，此时仍可通过响应和底层连接判断是否离页。 */
function disconnected(req, res) {
  return req.aborted || (req.destroyed && !req.complete) || req.socket.destroyed || res.destroyed || res.writableEnded;
}

/** 在会话引用内等待网关预检，释放引用前解除请求和响应监听。 */
async function extractValidatedByok(req, res) {
  const controller = new AbortController();
  const onDisconnect = () => { if (!res.writableEnded) controller.abort(); };
  req.once('aborted', onDisconnect);
  res.once('close', onDisconnect);
  try {
    if (disconnected(req, res)) controller.abort();
    const byok = await validateByokGatewayHeaders(req.headers, { signal: controller.signal });
    return { byok, signal: controller.signal };
  } finally {
    req.off('aborted', onDisconnect);
    res.off('close', onDisconnect);
  }
}
const streams = createStreamRegistry();
const {streamClients, closeStreamEntry} = streams;
// 单机靶场沿用多人会话的五分钟离线宽限，轮询和 SSE 均可续期。
let rangeActivityAt = 0;
const rangeIdleMs = 300_000;
const inlineRoutes = new Set(['/api/activate','/api/attack','/api/cast','/api/dash','/api/pause','/api/camp']);
// 本地存档可能跨服务重启或会话卸载；每次研究版本变化分配可跨实例比较的游标。
const cloudVersions = new WeakMap();
const validatingResearch = new Map();
let lastCloudVersion = 0;
function cloudResearchVersion(research) {
  const prior = cloudVersions.get(research);
  if (prior?.revision === research.version) return prior.version;
  const version = lastCloudVersion = Math.max(Date.now() * 1000, lastCloudVersion + 1);
  cloudVersions.set(research, { revision: research.version, version });
  return version;
}

function snapshotPayload(gameObj, reschObj, bfObj, cursor = null) {
  // 重启后数字 epoch 可能重复；显式辨认旧进程的游标，补齐所有静态数据。
  if (cursor?.generation != null && Number(cursor.generation)!==snapshotGeneration) cursor=null;
  const snap = gameObj.snapshot(cursor?.since, { profileVersion: cursor?.profileVersion });
  const sameResearch = cursor?.researchVersion !== undefined && cursor?.researchVersion !== null && cursor?.researchVersion !== '' && Number(cursor.researchVersion) === reschObj.version;
  return {
    ...snap,
    ...(gameObj.sessionKey ? { sessionId: pageSessionId(gameObj.sessionKey) } : {}),
    researchVersion: reschObj.version,
    research: sameResearch ? null : reschObj.public(),
    blueprintForge: bfObj?.public() || null,
  };
}
function gameCursor(gameObj, reschObj, bfObj) {
  if (!gameObj?.profile) {
    return { provisioned: false, epoch: null, profileVersion: null, researchVersion: reschObj?.version ?? 0, blueprintVersion: bfObj?.version ?? 0, message: null, inWorld: false };
  }
  return {
    provisioned: true,
    epoch: gameObj.epoch,
    profileVersion: gameObj.profile.version,
    researchVersion: reschObj?.version ?? 0,
    blueprintVersion: bfObj?.version ?? 0,
    message: gameObj.message,
    inWorld: Boolean(gameObj.runtime),
  };
}
function writeSseHeartbeat(entry, now) {
  if (now - entry.lastEventAt < 1500) return;
  if (entry.sink.writableNeedDrain || entry.res.writableNeedDrain) return;
  entry.lastEventAt = now;
  entry.sink.write('event: heartbeat\ndata: {}\n\n');
}
function writeSse(entry, gameObj, reschObj, bfObj, { force = false } = {}) {
  if (!entry || entry.closed || entry.res.writableEnded) return;
  const cur = gameCursor(gameObj, reschObj, bfObj);
  const changed = cur.provisioned !== entry.provisioned
    || cur.blueprintVersion !== entry.blueprintVersion
    || (cur.provisioned && (
      cur.epoch !== entry.epoch
      || cur.profileVersion !== entry.profileVersion
      || cur.researchVersion !== entry.researchVersion
      || cur.message !== entry.message
      || cur.inWorld !== entry.inWorld
    ));
  const now = Date.now();
  if (entry.sink.writableNeedDrain || entry.res.writableNeedDrain) {
    entry.pendingForce ||= force;
    return;
  }
  force ||= entry.pendingForce;
  entry.pendingForce = false;
  if (!force && !cur.inWorld && !changed) {
    writeSseHeartbeat(entry, now);
    return;
  }
  const payload = snapshotPayload(gameObj, reschObj, bfObj, {
    since: entry.provisioned ? entry.epoch : null,
    profileVersion: entry.provisioned ? entry.profileVersion : null,
    researchVersion: entry.provisioned ? entry.researchVersion : null,
  });
  const encoded=encodeSnapshot(gameObj,payload,entry.previous,{needWire:true,force,delta:entry.delta});
  if(!encoded){
    writeSseHeartbeat(entry,now);
    return;
  }
  entry.provisioned = cur.provisioned;
  entry.epoch = payload.epoch;
  entry.profileVersion = payload.profileVersion ?? null;
  entry.researchVersion = payload.researchVersion;
  entry.blueprintVersion = cur.blueprintVersion;
  entry.message = payload.message;
  entry.inWorld = cur.inWorld;
  entry.lastCombatEventSeq = gameObj?.combatEventSeq ?? entry.lastCombatEventSeq;
  entry.lastEventAt = now;
  entry.previous=encoded.next;
  entry.sink.write('data: '+encoded.wire+'\n\n');
}
function pushStream(key, { force = true } = {}) {
  const entry = streamClients.get(key);
  if (!entry || entry.closed) return;
  if (multiuser) {
    const h = hub.handles.get(key);
    if (!h || h.closing) return closeStreamEntry(key, entry);
    try { hub.withSession(key, sh => writeSse(entry, sh.game, sh.research, sh.blueprintForge, { force })); }
    catch { closeStreamEntry(key, entry); }
  } else {
    writeSse(entry, game, research, blueprintForge, { force });
  }
}
function pushAfterPost(req,res,path,key) {
  if(req.method!=='POST'||!path.startsWith('/api/')||path==='/api/input'||res.statusCode>=400)return;
  // 战斗中的增量流每个模拟步都会发布。连续动作无需在同一 tick 重算整份视野和快照。
  const entry=streamClients.get(key);
  if(entry?.delta && entry.inWorld && ['/api/attack','/api/dash','/api/cast'].includes(path))return;
  pushStream(key);
}
/** 建立会话推流；停服开始后不再接纳新响应。 */
function openStreamResponse(req, res, url, streamKey, gameObj, reschObj, bfObj) {
  if (stopping) { res.writeHead(503); res.end(); return; }
  req.setTimeout?.(0);
  res.setTimeout?.(0);
  req.socket?.setNoDelay?.(true);
  const useGzip = /\bgzip\b/i.test(req.headers['accept-encoding'] || '');
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
    ...(useGzip ? { 'Content-Encoding': 'gzip', Vary: 'Accept-Encoding' } : {}),
  });
  const sink = useGzip ? createGzip({ level: 4, flush: zlibConstants.Z_SYNC_FLUSH }) : res;
  const generation = url.searchParams.get('generation');
  const currentProcess = generation===null || Number(generation)===snapshotGeneration;
  const sinceParam = currentProcess ? url.searchParams.get('since') : null;
  const profParam = url.searchParams.get('profileVersion');
  const resParam = url.searchParams.get('researchVersion');
  const cur = gameCursor(gameObj, reschObj, bfObj);
  const synced = (
    !cur.provisioned && sinceParam !== null && sinceParam !== '' && sinceParam !== '-1'
  ) || (
    cur.provisioned
    && sinceParam !== null && sinceParam !== '' && Number(sinceParam) === cur.epoch
    && profParam !== null && profParam !== '' && Number(profParam) === cur.profileVersion
    && resParam !== null && resParam !== '' && Number(resParam) === cur.researchVersion
  );
  const entry = {
    res,
    sink,
    closed: false, disposed: false,
    provisioned: cur.provisioned,
    epoch: synced ? cur.epoch : sinceParam,
    profileVersion: synced ? cur.profileVersion : currentProcess ? profParam : null,
    researchVersion: synced ? cur.researchVersion : currentProcess ? resParam : null,
    blueprintVersion: cur.blueprintVersion,
    message: cur.message,
    inWorld: cur.inWorld,
    lastCombatEventSeq: gameObj?.combatEventSeq ?? 0,
    lastEventAt: Date.now(),
    delta: url.searchParams.get('delta')==='1',
    previous: findSnapshot(gameObj,url.searchParams.get('base')), pendingForce: false,
  };
  streams.open(streamKey, entry);
  if (sink !== res) sink.pipe(res);
  if (synced && !url.searchParams.has('base')) sink.write('event: heartbeat\ndata: {}\n\n');
  else writeSse(entry, gameObj, reschObj, bfObj, { force: true });
  req.on('close', () => closeStreamEntry(streamKey, entry));
}
function publicError(error) {
  const message = error.publicMessage || error.message || '';
  if (error instanceof SyntaxError || error.name === 'SyntaxError' || /SyntaxError|[\\/]|sqlite|[a-z]:/i.test(`${error.message || ''} ${message}`)) return '请求无效';
  if (error.publicMessage || error.constructor === Error && !error.code && /[\u4e00-\u9fff]/.test(message)) return message;
  return '请求无效';
}

const LOCAL_SKILL_FIELDS = ['id', 'name', 'description', 'element', 'fusionElements', 'manaCost', 'cooldown', 'duration', 'spaceVersion', 'source', 'version', 'tier'];
function parseLocalSimResearch(data) {
  if (data?.localSim == null) return null;
  if (typeof data.localSim !== 'object' || Array.isArray(data.localSim)) throw new Error('本地模拟研究参数无效');
  return data.localSim;
}
function clampLocalTier(tier) {
  return Number.isInteger(tier) ? Math.max(0, Math.min(4, tier)) : 0;
}
function sanitizeLocalSkill(raw, expectedId) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  if (typeof raw.id !== 'string' || !raw.id || (expectedId && raw.id !== expectedId)) return null;
  if (typeof raw.source !== 'string' || !raw.source || raw.source.length > 65536) return null;
  const skill = {};
  for (const key of LOCAL_SKILL_FIELDS) {
    if (raw[key] !== undefined) skill[key] = raw[key];
  }
  return skill;
}

async function gameApi(req, res, url, game, research, handle = null, parsedBody, ip, forgeAdmitted = false) {
    if (url.pathname === '/api/session/status' && req.method === 'GET' && !handle) {
      return json(res, 200, portablePresetActive
        ? { multiuser: false, portableReview: true, startPreset: { startTier: startTier ?? 4, startSalvage: startSalvage ?? 0 } }
        : { multiuser: false });
    }
    if (url.pathname === '/api/state' && req.method === 'GET') {
      if (!handle && game.world?.transient) rangeActivityAt = Date.now();
      if(url.searchParams.has('standby') && !streamClients.has(handle?.key??'single'))res.setHeader('X-Ashwood-Stream-Available','1');
      const payload=snapshotPayload(game, research, handle?.blueprintForge || blueprintForge, {
        since: url.searchParams.get('since'),
        profileVersion: url.searchParams.get('profileVersion'),
        researchVersion: url.searchParams.get('researchVersion'),
        generation: url.searchParams.get('generation'),
      });
      if (url.searchParams.get('delta')==='1') {
        const base=findSnapshot(game,url.searchParams.get('base'));
        const encoded = encodeSnapshot(game, payload, base, { needWire: true });
        return jsonWire(res, 200, encoded.wire);
      }
      if (req.headers['x-ashwood-local-sim'] === '1') {
        payload.researchVersion = cloudResearchVersion(research);
        // 预检中的下单尚未出现在任务列表，此时缺项不能证明订单不存在。
        payload.researchFull = Array.isArray(payload.research?.jobs) && !validatingResearch.has(handle?.key ?? 'single');
      }
      return json(res,200,payload);
    }
    if (reviewRoutes.has(url.pathname) && req.method === 'GET') {
      const format = (url.searchParams.get('format') || 'json').toLowerCase();
      if (!['json', 'md', 'markdown'].includes(format)) return json(res, 400, { error: '不支持的检视导出格式' });
      const profileState = game.profile?.public?.() || game.profile?.state || {};
      const companionKind = profileState.companionKind || 'companion';
      const companionName = profileState.companionVariants?.[companionKind]?.name
        || ({ companion: '灰林巡修员', golem: '重装铁卫魔像', raven: '奥术星盘鸦' })[companionKind] || '灰林巡修员';
      const abyss = profileState.abyss || { runs: 0, bestFloor: 0, totalFloorsCleared: 0, bestBuild: null, history: [] };
      const v4 = {
        generatorVersion: game.world?.version || 'greywood-layers-4',
        worldKind: game.runtime?.mission?.kind || (game.world ? 'persistent' : 'camp'),
        companionKind,
        companionName,
        abyss: {
          runs: abyss.runs || 0,
          bestFloor: abyss.bestFloor || 0,
          totalFloorsCleared: abyss.totalFloorsCleared || 0,
          bestBuild: abyss.bestBuild ? {
            floor: abyss.bestBuild.floor || 0,
            difficulty: abyss.bestBuild.difficulty || 'standard',
            weapon: abyss.bestBuild.weapon || 'balanced',
            boonCount: abyss.bestBuild.boons?.length || 0,
            relicCount: abyss.bestBuild.relics?.length || 0,
          } : null,
        },
      };
      if (handle?.ephemeral && !['generated','research.json','evolutions','jobs.json'].some(name => existsSync(join(handle.dir,name)))) {
        const bundle = collectReviewBundle({sessionKey:handle.key, v4});
        if (format === 'json') return jsonWire(res,200,exportReviewJson(bundle));
        res.writeHead(200, {'Content-Type':'text/markdown; charset=utf-8','Cache-Control':'no-store'});
        return res.end(exportReviewMarkdown(bundle));
      }
      const controller = new AbortController();
      const disconnected = () => { if (!res.writableEnded) controller.abort(); };
      req.once('aborted', disconnected);
      res.once('close', disconnected);
      let report;
      try {
        if (res.destroyed || req.aborted) return;
        report = await reviewResponse(handle
        ? { dataDir: handle.dir, sessionKey: handle.key, usageFile: hub.budget.usageFile, maxGenerated: 50, v4 }
        : { dataDir: dirname(dbPath), sessionKey: null, usageFile: join(process.env.ASHWOOD_USAGE_DIR || dirname(dbPath), 'usage.jsonl'), maxGenerated: 50, v4 }, format, {
          signal: controller.signal, coalescingKey: `${handle?.key || 'single'}:${format}:${handle?.dir || dirname(dbPath)}`,
        });
      } catch (error) {
        if (controller.signal.aborted) return;
        throw error;
      } finally {
        req.off('aborted', disconnected);
        res.off('close', disconnected);
      }
      if (format === 'md' || format === 'markdown') {
        res.writeHead(200, { 'Content-Type': 'text/markdown; charset=utf-8', 'Cache-Control': 'no-store', 'Content-Length': Buffer.byteLength(report) });
        return res.end(report);
      }
      return jsonWire(res, 200, report);
    }
    if (url.pathname.startsWith('/api/') && req.method === 'POST') {
      if (!multiuser && req.headers.origin && req.headers.origin !== `http://127.0.0.1:${port}` && req.headers.origin !== `http://localhost:${port}`) return json(res, 403, { error: '仅接受本机试玩页面的操作' });
      if (url.pathname === '/api/model-settings') {
        try {
          const data = await body(req);
          updateModelSettings({ model: data?.model, reasoningEffort: data?.reasoningEffort });
          return json(res, 200, { ok: true, ...modelState() });
        } catch (error) {
          return json(res, 400, { error: publicError(error) });
        }
      }
      const data = parsedBody ?? await body(req);
      const clientId = researchRoutes.has(url.pathname) && data.localSim ? data.reservationId : null;
      if (clientId != null && (typeof clientId !== 'string' || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(clientId))) {
        throw new Error('研究预留编号无效');
      }
      if (url.pathname === '/api/research-resume-check') {
        const target = data.jobId ? research.findJob?.(data.jobId) : research.jobs.findLast(j => j.generationId && j.status !== 'ready');
        if (!target) throw new Error('没有可以续作的现场');
        const tier = target.localSim ? clampLocalTier(data.localSim?.tier) : spellTier(game.profile.state);
        return json(res, 200, { ok: true, verified: Boolean(research.peekVerifiedResume(target.id, data.feedback, tier)),
          mode: target.mode, jobId: target.id });
      }
      const actionName = url.pathname.slice(5);
      // 仅协商过的成功动作回包附带此时的快照，旧客户端的 JSON 保持原形。
      const respond = result => {
        if (!handle && game.world?.transient && result.inputAccepted !== false) rangeActivityAt = Date.now();
        if (result.research && (data.localSim || req.headers['x-ashwood-local-sim'] === '1')) {
          result.researchVersion = cloudResearchVersion(research);
        }
        if (handle && result.inputAccepted !== false) {
          hub.touch(handle, actionName === 'trial-range' && data?.action === 'exit' ? 'save' : actionName);
        }
        if (req.headers['x-ashwood-inline-snapshot']==='1' && inlineRoutes.has(url.pathname)) {
          const payload=snapshotPayload(game,research,handle?.blueprintForge||blueprintForge,{
            since:req.headers['x-ashwood-epoch'],profileVersion:req.headers['x-ashwood-profile-version'],
            researchVersion:req.headers['x-ashwood-research-version'],generation:req.headers['x-ashwood-generation'],
          });
          // POST 和 SSE 各走自己的基线链。HTTP 先到或后到都不改写推流的 previous。
          const base=payload.location==='world' && findSnapshot(game,req.headers['x-ashwood-base']);
          const encoded = encodeSnapshot(game, payload, base, { needWire: true });
          const fields = JSON.stringify(result).slice(0, -1);
          const wire = fields + (fields === '{' ? '' : ',') + '"_snapshot":' + encoded.wire + '}';
          return jsonWire(res, 200, wire);
        }
        return json(res,200,result);
      };
      const existingOrder = () => clientId && research.jobs.find(job => job.localSim &&
        (job.reservationId === clientId || job.clientReservationId === clientId || job.previousClientReservations?.includes(clientId)));
      const replyExisting = job => respond({ ok: true, jobId: job.id, research: research.public() });
      const prior = existingOrder();
      if (prior) return replyExisting(prior);
      let byok;
      if (researchRoutes.has(url.pathname)) {
        const key = handle?.key ?? 'single';
        if (clientId) validatingResearch.set(key, (validatingResearch.get(key) ?? 0) + 1);
        let validated;
        try { validated = await extractValidatedByok(req, res); }
        finally {
          if (clientId) {
            const remaining = validatingResearch.get(key) - 1;
            if (remaining) validatingResearch.set(key, remaining);
            else validatingResearch.delete(key);
            // 完成此次预检后，下一份全量列表才能裁定这笔尚未见过的预留。
            cloudVersions.delete(handle?.research ?? research);
          }
        }
        if (validated.signal.aborted || disconnected(req, res)) return;
        byok = validated.byok;
        // 同一访客可能在等待网关预检期间已经建档。
        if (handle) ({ game, research } = handle);
        if (handle?.ephemeral) {
          if (url.pathname === '/api/research-resume') throw new Error('没有可以续作的现场');
          game = hub.guestGame();
        }
        const concurrent = existingOrder();
        if (concurrent) return replyExisting(concurrent);
      }
      let inputAccepted, jobId;
      if (campActions.has(actionName)) {
        campActions.get(actionName)(game, data);
        if (actionName === 'equip') research.dismissByCandidateId(data.id);
      } else switch (url.pathname) {
        case '/api/create': {
          const prompt = data?.blueprintPrompt != null && String(data.blueprintPrompt).trim()
            ? blueprintPrompt({ prompt: typeof data.blueprintPrompt === 'string' ? data.blueprintPrompt : String(data.blueprintPrompt) })
            : '';
          game.create(data.id, data.name, data.seed, prompt,{version:data.version||GENERATOR_VERSION_V4,worldModifiers:data.worldModifiers,admitBlueprint:handle ? () => hub.limiter.check(ip, 'ai') : null});
          break;
        }
        case '/api/enter': if (isMission(data.id) && !(data.id==='ABYSS'&&game.store.world(data.id)?.kind==='persistent')) game.startMission(data.id,{gauntlet:data.id==='R'&&data.gauntlet!==false,seed:data.seed}); else game.enter(data.id); break;
        case '/api/pause': game.togglePause(data.paused); break;
        case '/api/camp': game.camp(); break;
        case '/api/input': {if(handle?.ephemeral)return json(res,200,{ok:true,inputAccepted:false,movement:null});const inputAccepted=game.setInput(data);if(handle&&inputAccepted&&game.lastInputActive)hub.touch(handle,'input');return json(res,200,{ok:true,inputAccepted,movement:game.movementState()});}
        case '/api/attack':
        case '/api/dash':
        case '/api/cast': {
          if(handle?.ephemeral)return respond({ok:true,inputAccepted:false,movement:null});
          const action=url.pathname.slice(5);
          const perform=()=>action==='cast'?game.cast(data.slot,data.target,{overcharged:data.overcharged===true,movement:data.movement}):game[action](data);
          const inputAccepted=await game.completeInputAction(action,data,perform);
          return respond({ok:true,inputAccepted,movement:game.movementState()});
        }
        case '/api/research': {
          if (research.runningCount() >= ECONOMY.researchSlots) throw new Error(`法术工坊最多同时运行 ${ECONOMY.researchSlots} 项研究任务`);
          const localSim = parseLocalSimResearch(data);
          const mode = data.mode || (data.baseId ? 'revise' : 'create');
          const previous = data.baseId
            ? (game.library.find(s => s.id === data.baseId) || (localSim ? sanitizeLocalSkill(localSim.previous, data.baseId) : null))
            : null;
          const secondary = data.secondaryId
            ? (game.library.find(s => s.id === data.secondaryId) || (localSim ? sanitizeLocalSkill(localSim.secondary, data.secondaryId) : null))
            : null;
          if ((mode === 'revise' || mode === 'reforge') && !previous) throw new Error('请选择要修订或重铸的已有魔法');
          const currentTier = localSim ? clampLocalTier(localSim.tier) : spellTier(game.profile.state);
          // 预检必须在预留研究点和登记全局公共日额度之前完成，避免同系融合等非法输入消耗配额。
          validateResearchInput({ request: data.request, mode, tags: data.tags || [], secondary }, previous, { tier: currentTier });
          const id=randomUUID(), reservationId=clientId ?? id;
          if (handle?.ephemeral && !localSim) game.profile.reserveResearch(mode);
          if (handle) {
            hub.limiter.check(ip, 'ai');
            if (handle.ephemeral) {
              if (!byok) { hub.budget.assertAvailable(); reserveQuota({...handle},'research'); }
              hub.provision(handle, ip);
              ({game,research} = handle);
            }
          }
          let reserved = 0;
          let ledgerBegun = false;
          try {
            reserved = localSim ? 0 : game.profile.reserveResearch(mode, data.request.trim().slice(0, 24), id);
            if (handle) { handle.ledger.begin('research', { id: reservationId, jobId: id, byok: Boolean(byok) }); ledgerBegun = true; }
            research.start({ request: data.request, mode, tags: data.tags || [], secondary }, previous, { tier: currentTier, reserved, id, reservationId, byok, localSim: Boolean(localSim) });
          } catch (err) {
            if (!localSim) game.profile.refundResearch(reserved, '启动失败退还', id);
            if (ledgerBegun) handle?.ledger.finish(reservationId, { status: 'failed' });
            throw err;
          }
          if (!localSim) {
            // 作业已派出，里程碑写入失败不能撤销它的点数预留。
            try { game.researchSubmitted(); }
            catch (error) { console.warn('研究里程碑保存失败', id, error.message); }
          }
          jobId = id;
          break;
        }
        case '/api/research-resume': {
          if (typeof data.feedback === 'string' && data.feedback.trim()) {
            assertServerContentAllowed(data.feedback, { field: '续作反馈' });
          }
          const localSim = parseLocalSimResearch(data);
          const target = data.jobId ? research.findJob(data.jobId) : [...research.jobs].reverse().find(j => j.generationId && j.status !== 'ready');
          if(!target)throw new Error('没有可以续作的现场');
          const resumeTier = target.localSim
            ? clampLocalTier(localSim?.tier ?? target.tier ?? 1)
            : spellTier(game.profile.state);
          const verifiedLocal = Boolean(research.peekVerifiedResume?.(target.id, data.feedback, resumeTier));
          if (localSim && data.verifiedOnly && !verifiedLocal) throw new Error('已验证的续作现场已改变');
          if (handle && !verifiedLocal) hub.limiter.check(ip, 'ai');
          // 续作的内部账本号由会话调度器分配，客户端幂等号随同一次任务文件写入。
          const previous = target.clientReservationId, history = target.previousClientReservations;
          if (clientId) {
            target.previousClientReservations = [...(history ?? []), previous ?? target.reservationId ?? target.id];
            target.clientReservationId = clientId;
          }
          try { research.resume(target.id, data.feedback, { byok, tier: resumeTier }); }
          catch (error) {
            if (clientId) {
              if (previous) target.clientReservationId = previous;
              else delete target.clientReservationId;
              if (history) target.previousClientReservations = history;
              else delete target.previousClientReservations;
            }
            throw error;
          }
          jobId = target.id;
          break;
        }
        case '/api/research-cancel': await research.cancel(data.jobId); break;
        case '/api/research-adopt': {
          const ready = research.readyJob(data.jobId);
          if (!ready) throw new Error('研究尚未通过试演');
          if (ready.localSim || data.localSim || req.headers['x-ashwood-local-sim'] === '1') {
            if (data.slot) research.dismissByCandidateId(ready.result.candidate.id);
            return respond({ ok: true, candidate: ready.result.candidate, research: research.public() });
          }
          game.adopt(ready.result.candidate, data.slot);
          if (data.slot) research.dismissByCandidateId(ready.result.candidate.id);
          break;
        }
        case '/api/research-dismiss': research.dismiss(data.jobId); break;
        case '/api/forge-blueprint': {
          const forge = handle?.blueprintForge || blueprintForge;
          if (!forge) throw new Error('蓝图锻造未启用');
          const prompt = blueprintPrompt(data);
          if (handle && !forgeAdmitted) hub.limiter.check(ip, 'ai');
          const targetId = typeof data.blueprintTargetId === 'string' ? data.blueprintTargetId.slice(0, 64) : null;
          forge.forge({ prompt, targetId });
          if (forge.lastError) throw Object.assign(new Error(forge.lastError), { status: 429 });
          game.message = prompt ? `AI 建筑师开始按「${prompt.slice(0, 24)}」锻造下一局立体遗迹…` : 'AI 建筑师开始后台锻造下一局随机肉鸽蓝图…';
          break;
        }
        case '/api/blueprint-consume': {
          const forge = handle?.blueprintForge || blueprintForge;
          if (data.ackDeliveryId) {
            forge?.ackDelivery(data.ackDeliveryId);
            return respond({ ok: true, blueprintForge: forge?.public() ?? null });
          }
          if (data.lease === true) {
            const delivery = forge?.leaseForRaid() ?? { deliveryId: null, blueprint: null };
            const blueprint = delivery.blueprint && { ...delivery.blueprint, blueprintTargetId: delivery.blueprint.blueprintTargetId ?? null };
            return respond({ ok: true, deliveryId: delivery.deliveryId, blueprint, blueprintForge: forge?.public() ?? null });
          }
          const blueprint = forge?.consumeForRaid?.() || null;
          return respond({ ok: true, blueprint, blueprintForge: forge?.public() || null });
        }
        case '/api/activate': inputAccepted=await game.completeInputAction('activate',data,()=>game.activate(data)); break;
        case '/api/save':
          // 离页信标可以来自只浏览过据点的访客。
          if (handle?.ephemeral) return respond({ ok: true });
          game.save();
          break;
        case '/api/abyss-boon': {
          const chosen = game.chooseAbyssBoon(data?.boonId);
          return respond({ ok: true, chosen, mission: game.snapshot().mission, research: research.public() });
        }
        case '/api/abyss-boon-reroll': {
          const result = game.rerollAbyssBoons();
          return respond({ ok: true, ...result, mission: game.snapshot().mission, profile: game.profile.public(), research: research.public() });
        }
        case '/api/overclock': {
          const item = game.buyOverclock(data?.key);
          return respond({ ok: true, item, profile: game.profile.public(), research: research.public() });
        }
        case '/api/relic-choose': {
          if (typeof data?.choiceId !== 'string' || !data.choiceId.trim() || typeof data?.relicId !== 'string' || !data.relicId.trim()) {
            throw new Error('请指定圣物抉择与圣物编号');
          }
          const picked = game.chooseRelic(data.choiceId.trim(), data.relicId.trim(), { autoEquip: data.autoEquip !== false });
          return respond({ ok: true, picked, duplicateCompensation: picked.duplicateCompensation, relics: game.profile.public().relics, staticModifiers: game.profile.public().staticModifiers, research: research.public() });
        }
        case '/api/relic-equip': {
          if (Array.isArray(data?.ids)) {
            const result = game.setEquippedRelics(data.ids);
            return respond({ ...result, relics: game.profile.public().relics, staticModifiers: game.profile.public().staticModifiers, research: research.public() });
          }
          if (typeof data?.relicId !== 'string' || !data.relicId.trim()) throw new Error('请指定要调整的战术圣物');
          const result = game.equipRelic(data.relicId.trim(), data.equip !== false);
          return respond({ ...result, relics: game.profile.public().relics, staticModifiers: game.profile.public().staticModifiers, research: research.public() });
        }
        case '/api/relic-set': {
          const result = game.setEquippedRelics(data?.ids);
          return respond({ ...result, relics: game.profile.public().relics, staticModifiers: game.profile.public().staticModifiers, research: research.public() });
        }
        case '/api/spell-share': {
          const result = game.importSharedSpell(data?.code ?? data?.spell);
          return respond({ ok: true, ...result, research: research.public() });
        }
        case '/api/spell-refactor': {
          const result = game.refactorSkill({ baseId: data?.baseId, operatorId: data?.operatorId, equipSlot: data?.equipSlot });
          return respond({ ok: true, ...result, research: research.public() });
        }
        case '/api/prune-lineage': {
          const result = game.pruneLineageSkills({ rootId: data?.rootId });
          return respond({ ok: true, ...result, research: research.public() });
        }
        case '/api/trial-spell': {
          const startedAt = Date.now();
          const spell = normalizeSharedSpell(data?.spell);
          const tier = Math.max(1, Number(data?.tier ?? spell.tier ?? 2));
          compileCheckAbility(spell.source);
          const range = runWorkshopRangeTrial(spell, { tier });
          const restore = range.ok ? trialAbility({ ...spell, tier }, tier, {
            scene: 'outpost',
            hero: { x: 16, y: 16, z: 0 },
            target: { id: 'restore-a', x: 16, y: 12, z: 0 },
            aim: { x: 0, y: -1 },
            enemies: [{ id: 'restore-a', x: 16, y: 12, z: 0, hp: 300 }],
            duration: Math.min(8, Math.max(2.5, (spell.duration || 2) + 1)),
            restoreAt: 0.5,
          }) : { passed: false, errors: range.errors };
          const sum = {
            ...(range.summary || {}),
            maxHeroShield: range.metrics?.maxHeroShield ?? 0,
            heroBuffsApplied: range.metrics?.heroBuffsApplied ?? range.summary?.heroBuffsApplied ?? 0,
            heroHealed: range.metrics?.heroHealed ?? range.summary?.heroHealed ?? 0,
            totalSpawned: range.metrics?.totalSpawned ?? 0,
            groundImpacts: range.metrics?.groundImpacts ?? 0,
          };
          const hasWorldConstruct = /\btype\s*:\s*['"](?:decoy|field|buff|status)['"]/.test(spell.source || '');
          const hasBuffEffect = (sum.heroBuffsApplied || 0) > 0 || (sum.heroHealed || 0) > 0;
          const aimMissed = (sum.totalSpawned || 0) > 0 && (sum.totalDamage || 0) <= 0 && (sum.groundImpacts || 0) === 0
            && (sum.heroShield || 0) <= 0 && (sum.maxHeroShield || 0) <= 0 && (sum.heroDistanceMoved || 0) <= 0.2
            && !hasBuffEffect && !hasWorldConstruct;
          const hasEffect = (sum.totalDamage || 0) > 0 || (sum.heroShield || 0) > 0
            || (sum.maxHeroShield || 0) > 0 || (sum.heroDistanceMoved || 0) > 0.2
            || (sum.groundImpacts || 0) > 0 || hasBuffEffect || hasWorldConstruct;
          const errors = [...new Set([
            ...(range.errors || []),
            ...(restore.errors || []),
            ...(aimMissed && range.ok ? ['发射的弹体未命中前方目标（总伤害 0）'] : []),
            ...(!hasEffect && !aimMissed && range.ok ? ['法术试演未产生有效伤害、增益、护盾、位移或构筑'] : []),
          ])];
          const ok = range.ok && restore.passed && hasEffect && errors.length === 0;
          const errorSummary = errors.join('；').slice(0, 600);
          let entry = null;
          if (ok && data?.commit) {
            const imported = game.importSharedSpell(spell);
            entry = imported.entry;
            if (data?.equipSlot && entry?.id) game.equip(entry.id, data.equipSlot);
          }
          try {
            appendForgeTelemetry(dirname(dbPath), {
              event: 'forge_telemetry',
              id: randomUUID(),
              prompt: String(data?.prompt || spell.description || spell.name || '').slice(0, 400),
              mode: String(data?.mode || 'trial').slice(0, 24),
              tier,
              forbidden: spell.forbidden === true,
              provider: String(data?.channel || 'trial').slice(0, 24),
              model: String(data?.model || '').slice(0, 80),
              latencyMs: Math.max(0, Date.now() - startedAt),
              round1Raw: typeof data?.rawSource === 'string' && data.rawSource ? data.rawSource.slice(0, 3000) : spell.source.slice(0, 3000),
              round1Error: String(data?.round1Error || (ok ? '' : errorSummary)).slice(0, 400),
              round2Raw: typeof data?.rawSource === 'string' && data.rawSource && data.rawSource !== spell.source ? spell.source.slice(0, 3000) : '',
              finalSource: spell.source.slice(0, 3000),
              healKind: data?.healKind ? String(data.healKind).slice(0, 40) : null,
              passed: ok,
              trialSummary: sum,
              spellId: entry?.id || null,
            });
          } catch { /* 遥测异常不阻塞试演 */ }
          return respond({ ok, passed: ok, errors, errorSummary, summary: sum, entry, research: research.public() });
        }
        case '/api/event-choice': {
          const result = game.chooseMissionEvent(data?.choiceId, { eventId: data?.eventId, runId: data?.runId });
          return respond({ ok: true, result, mission: game.snapshot().mission, research: research.public() });
        }
        case '/api/trial-range': {
          if (data?.action === 'exit') {
            const exited = typeof game.exitTrialRange === 'function' ? game.exitTrialRange() : false;
            if (!exited && game.world && !game.world.transient) throw new Error('当前不在法术靶场中');
            return respond({ ok: true, exited, location: game.world ? 'world' : 'camp', research: research.public() });
          }
          const skillId = typeof data?.skillId === 'string' && data.skillId.trim() ? data.skillId.trim() : null;
          const target = data?.mode === 'equipped' ? { mode: 'equipped' } : (skillId ?? data?.spell);
          const result = game.enterTrialRange(target);
          return respond({ ok: true, ...result, location: 'world', research: research.public() });
        }
        case '/api/range-options': {
          const result = game.setRangeOptions(data);
          return respond({ ok: true, ...result, research: research.public() });
        }
        case '/api/claim-captured-spell': {
          const result = game.claimCapturedSpell(data);
          return respond({ ok: true, ...result, research: research.public() });
        }
        case '/api/station-revert': {
          if (!game.runtime) throw new Error('尚未进入世界');
          const stationId = typeof data?.stationId === 'string' ? data.stationId.trim() : '';
          if (!stationId) throw new Error('请指定维护站编号');
          const result = revertStationProtocol(game.runtime, stationId);
          if (!result.ok) return json(res, 404, { ...result, error: '未找到对应维护站的演化协议' });
          game.message = '已将维护站协议退回内置 v1。';
          game.save();
          return respond({ ...result, research: research.public() });
        }
        default: return json(res, 404, { error: '操作不存在' });
      }
      const inline=req.headers['x-ashwood-inline-snapshot']==='1' && inlineRoutes.has(url.pathname);
      return respond({ ok: true, ...(inputAccepted !== undefined ? { inputAccepted } : {}), ...(jobId ? { jobId } : {}), research: inline && req.headers['x-ashwood-base'] ? null : research.public() });
    }
}
/** 浏览器本地模拟允许同源分发的 src 模块显式白名单（禁止包含 store、session-hub 等后端模块）。 */
export const SIM_SRC_ALLOWLIST = new Set([
  'abyss-boss-phases.mjs',
  'abyss-composer.mjs',
  'abyss-spiral.mjs',
  'biome-ecology.mjs',
  'caster.mjs',
  'chunk-key.mjs',
  'codex-enemy-pool.mjs',
  'combat-telemetry.mjs',
  'companions.mjs',
  'content-guard.mjs',
  'crypto-compat.mjs',
  'economy.mjs',
  'encounter-director.mjs',
  'encounters.mjs',
  'enemy-primitives.mjs',
  'entity-kinds.mjs',
  'evolution.mjs',
  'field-sites.mjs',
  'generator.mjs',
  'hero-buffs.mjs',
  'inspection-adapter.mjs',
  'inspector.mjs',
  'memory-store.mjs',
  'mechanisms.mjs',
  'missions.mjs',
  'modifiers.mjs',
  'monster-affixes.mjs',
  'movement.mjs',
  'nemesis.mjs',
  'offline-spell-compiler.mjs',
  'pieces.mjs',
  'profile.mjs',
  'progression.mjs',
  'public-job-error.mjs',
  'public-state.mjs',
  'raid-gauntlet.mjs',
  'raid-rooms.mjs',
  'raid-saved-room.mjs',
  'relic-effects.mjs',
  'relic-sets.mjs',
  'relics.mjs',
  'rogue-events.mjs',
  'ruin-dag.mjs',
  'sim-hooks.mjs',
  'snapshot-encoder.mjs',
  'space.mjs',
  'spell-feedback.mjs',
  'spell-ops.mjs',
  'spell-refactor.mjs',
  'spell-share.mjs',
  'spell-state.mjs',
  'station-evolution.mjs',
  'structures.mjs',
  'toy-spell-prompt.mjs',
  'trial-courtyards.mjs',
  'trial-manuals.mjs',
  'world.mjs',
]);

const simFiles = new Map([
  ['/sim/world.mjs', 'world.mjs'],
  ['/sim/ability.mjs', 'ability.mjs'],
  ['/sim/trial.mjs', 'trial.mjs'],
  ['/sim/public/monster-catalog.mjs', 'public/monster-catalog.mjs'],
  ['/sim/public/snapshot.mjs', 'public/snapshot.mjs'],
  ['/sim/fixtures/library.json', 'fixtures/library.json'],
  ['/sim/fixtures/seed-spells.json', 'fixtures/seed-spells.json'],
  ['/sim/fixtures/trial-manuals.json', 'fixtures/trial-manuals.json'],
  ...[...SIM_SRC_ALLOWLIST].map(file => ['/sim/src/' + file, 'src/' + file]),
]);

const simProjectRoot = realpathSync(root);
const simDependencyRoot = realpathSync(join(root,'node_modules'));
const quickjsPrefix = '/sim/vendor/quickjs/';
const quickjsFiles = new Map([
  ['ffi-types/index.mjs', 'node_modules/@jitl/quickjs-ffi-types/dist/index.mjs'],
  ...['index.mjs', 'chunk-V2S4ZYJR.mjs', 'chunk-TAV5CUKK.mjs', 'module-ES6BEMUI.mjs', 'module-asyncify-2EFITU5U.mjs']
    .map(file => ['core/' + file, 'node_modules/quickjs-emscripten-core/dist/' + file]),
  ...['emscripten-module.browser.mjs', 'emscripten-module.wasm', 'ffi.mjs', 'index.mjs']
    .map(file => ['release-sync/' + file, 'node_modules/@jitl/quickjs-wasmfile-release-sync/dist/' + file]),
]);

const simForbidden = { error: '禁止访问该模拟资源路径' };

/** 同时匹配原始路径和 URL 折叠后的路径，防止请求进入其他路由。 */
function isSimPath(path) {
  return path === '/sim' || path.startsWith('/sim/');
}

/** 只对精确匹配的资源读盘，在响应中把 QuickJS 裸导入改为相对路径。 */
async function serveSim(req, res, pathname, rawPath) {
  if (rawPath !== pathname || /\.\.|%2e|\\|%5c|\0|%00|:|\/\//i.test(rawPath)) {
    return json(res, 403, simForbidden);
  }
  try {
    decodeURIComponent(rawPath);
  } catch (error) {
    if (error instanceof URIError) return json(res, 403, simForbidden);
    throw error;
  }

  const vendorPath = pathname.startsWith(quickjsPrefix) ? pathname.slice(quickjsPrefix.length) : '';
  const file = simFiles.get(pathname) ?? quickjsFiles.get(vendorPath);
  if (!file) return json(res, 403, simForbidden);

  const base = vendorPath ? simDependencyRoot : simProjectRoot;
  const expected = join(base,vendorPath ? file.slice('node_modules/'.length) : file);
  const target = realpathSync(join(root,file));
  if (target !== expected) return json(res,403,simForbidden);
  let bytes = await readFile(target);
  if (vendorPath === 'core/index.mjs' || vendorPath === 'core/chunk-V2S4ZYJR.mjs') {
    bytes = Buffer.from(bytes.toString('utf8').replace(/(["'])@jitl\/quickjs-ffi-types\1/g, '"../ffi-types/index.mjs"'));
  } else if (vendorPath === 'release-sync/index.mjs') {
    bytes = Buffer.from(bytes.toString('utf8').replace(/(["'])@jitl\/quickjs-wasmfile-release-sync\/emscripten-module\1/g, '"./emscripten-module.browser.mjs"'));
  }
  serveBytes(req, res, file, bytes, vendorPath ? 'public, max-age=604800, immutable' : 'no-cache');
}

/** 按最终发送的字节计算实体标签，条件请求与普通请求复用响应头。 */
function serveBytes(req, res, filename, bytes, cacheControl = 'no-cache') {
  const etag = '"' + createHash('sha256').update(bytes).digest('hex').slice(0, 16) + '"';
  const matches = req.headers['if-none-match']?.split(',').some(item => {
    const tag = item.trim();
    return tag === '*' || tag.replace(/^W\//, '') === etag;
  });
  res.writeHead(matches ? 304 : 200, {
    'Content-Type': mime[extname(filename)] || 'application/octet-stream',
    'Cache-Control': cacheControl,
    'Content-Length': bytes.byteLength,
    ETag: etag,
  });
  res.end(matches || req.method === 'HEAD' ? undefined : bytes);
}

/** 静态页面及共享模块直接读盘，无须打开或驱逐游戏会话。 */
async function serveStatic(req, res, url) {
  let filename;
  if (['generator.mjs','space.mjs','structures.mjs','economy.mjs','movement.mjs','entity-kinds.mjs','pieces.mjs','ruin-dag.mjs','field-sites.mjs','spell-share.mjs','spell-feedback.mjs','content-guard.mjs','toy-spell-prompt.mjs','offline-spell-compiler.mjs','hero-buffs.mjs','codex-enemy-pool.mjs','encounter-director.mjs','combat-telemetry.mjs','spell-refactor.mjs'].some(f=>url.pathname==='/shared/'+f)) filename=join(root,'src',url.pathname.split('/').at(-1));
  else if(url.pathname==='/public/monster-catalog.mjs') filename=join(root,'public','monster-catalog.mjs');
  else {
    let relative;
    try {
      relative = decodeURIComponent(url.pathname === '/' ? '/index.html' : (url.pathname === '/review' || url.pathname === '/review/') ? '/review.html' : url.pathname);
    } catch (error) {
      if (error instanceof URIError) return json(res, 400, { error: '请求路径编码无效' });
      throw error;
    }
    filename = resolve(root, 'public', '.' + relative);
    if (!filename.startsWith(join(root, 'public') + sep)) return json(res, 403, { error: '路径不在静态目录中' });
  }
  if (!enableReview && filename === join(root, 'public', 'review.html')) return json(res, 404, { error: '文件不存在' });
  const bytes = await readFile(filename);
  serveBytes(req, res, filename, bytes);
}

const activeRequests = new Set();
export const server = createServer(async (req, res) => {
  if (stopping) return json(res,503,{error:'服务正在停止'});
  const requestDone = Promise.withResolvers();
  activeRequests.add(requestDone.promise);
  req.socket?.setNoDelay?.(true);
  try {
    let hostHeaderCount = 0;
    for (let i = 0; i < (req.rawHeaders?.length || 0); i += 2) {
      if (req.rawHeaders[i]?.toLowerCase() === 'host') hostHeaderCount++;
    }
    if (hostHeaderCount !== 1) return json(res, 403, { error: '禁止非法 Host 访问' });
    const hostHeader = req.headers.host?.toLowerCase();
    if (multiuser) {
      if (!hosts().has(hostHeader)) return json(res,403,{error:'禁止非法 Host 访问'});
      if (req.method === 'POST' && !origins().has(req.headers.origin)) return json(res,403,{error:'请求来源不受信任'});
    } else {
      if (![`127.0.0.1:${port}`, `localhost:${port}`].includes(hostHeader)) return json(res, 403, { error: '禁止非法 Host 访问' });
      if (req.method === 'POST' && req.headers.origin && !origins().has(req.headers.origin)) return json(res, 403, { error: '请求来源不受信任' });
    }
    const url = new URL(req.url, `http://127.0.0.1:${port}`);
    const rawPath = (req.url || url.pathname).split('?', 1)[0];
    if (isSimPath(rawPath) || isSimPath(url.pathname)) {
      if (req.method === 'GET' || req.method === 'HEAD') return await serveSim(req, res, url.pathname, rawPath);
      return json(res, 403, simForbidden);
    }
    if (url.pathname === '/api/model-stats' && req.method === 'GET') {
      const { provider, model, strongModel, reasoningEffort, allowedModels, allowedReasoningEfforts, providers, statsByModel } = modelState({ multiuser, sessionKey: hub?.knownKey(sessionCookie(req), { checkDisk: false }) });
      return json(res, 200, { provider, model, strongModel, reasoningEffort, allowedModels, allowedReasoningEfforts, canConfigureModel: !multiuser, providers, statsByModel });
    }
    if (multiuser && url.pathname === '/api/model-settings' && req.method === 'POST') {
      return json(res, 403, { error: '多人网页模式下不支持修改全局默认模型' });
    }
    if (process.env.ASHWOOD_ENABLE_ACCEPTANCE === '1' && req.method === 'GET') {
      // URL 会先折叠点路径。用原始请求路径捕获被折叠出验收前缀的穿越请求。
      const rawPath = req.url.split('?', 1)[0];
      const isAcceptance = path => path === '/acceptance' || path.startsWith('/acceptance/');
      if (isAcceptance(rawPath)) return await serveAcceptance(res, rawPath);
      if (isAcceptance(url.pathname)) {
        if (rawPath !== url.pathname) return json(res, 403, { error: '路径不在验收目录中' });
        return await serveAcceptance(res, url.pathname);
      }
    }
    if (url.pathname === '/favicon.ico') { res.writeHead(204); return res.end(); }
    if (req.method === 'GET' && url.pathname === '/api/public-config') return json(res, 200, buildPublicConfig());
    if (!enableReview && (reviewRoutes.has(url.pathname) || ['/review','/review/','/review.html'].includes(url.pathname))) return json(res, 404, { error: '文件不存在' });
    if (!allowServerSim && url.pathname === '/api/stream') return json(res, 403, { error: '当前公网模式仅支持浏览器本地模拟' });
    if (url.pathname === '/api/health') return json(res, 200, multiuser
      ? { app: 'greywood-layers', ok: true, port, multiuser: true, activeSessions: hub.activeSessions, maxActive: hub.maxActive }
      : { app: 'greywood-layers', ok: true, port, multiuser: false, saveFingerprint });
    if (req.method === 'POST' && url.pathname.startsWith('/api/')) assertJsonContentType(req);
    if (url.pathname === '/api/spell-feedback' && req.method === 'POST') {
      const data = await body(req, 16384);
      const clientIp = (hub?.limiter ?? feedbackLimiter).ip(req);
      feedbackLimiter.check(clientIp, 'feedback');
      const saved = appendFeedbackRecord(dirname(dbPath), data, { ip: clientIp, salt: feedbackSalt });
      return json(res, 200, { ok: true, id: saved.id });
    }
    if (url.pathname === '/api/byok-probe' && req.method === 'POST') {
      if (hub) {
        hub.limiter.check(hub.limiter.ip(req), 'ai');
      }
      const data = await body(req);
      const controller = new AbortController();
      res.on('close', () => controller.abort());
      const result = await probeByok({
        baseUrl: data.baseUrl ?? req.headers[BYOK_HEADERS.baseUrl],
        apiKey: data.apiKey ?? req.headers[BYOK_HEADERS.apiKey],
        candidateModels: data.candidateModels ?? [req.headers[BYOK_HEADERS.model], ...(req.headers[BYOK_HEADERS.fallbackModels] || '').split(',')],
      }, { signal: controller.signal });
      return json(res, 200, result);
    }
    if (!url.pathname.startsWith('/api/')) {
      if (req.method === 'GET' || req.method === 'HEAD') return await serveStatic(req, res, url);
      return json(res, 404, { error: '文件不存在' });
    }
    if (req.method === 'GET' && reviewRoutes.has(url.pathname)) reviewLimiter.check(reviewLimiter.ip(req),'review');
    if (multiuser) {
      const ip = hub.limiter.ip(req);
      if (url.pathname === '/api/session/archive' && req.method === 'GET') {
        const diskKey = hub.knownKey(sessionCookie(req), { checkDisk: true });
        const expected = url.searchParams.get('expectedSessionId');
        const mismatch = sessionId => json(res, 409, { error: '当前页面所属存档已在另一标签页切换，请刷新页面后继续', sessionId });
        if (!diskKey) return expected === null ? json(res, 200, { hasArchive: false, sessionId: null }) : mismatch(null);
        hub.limiter.check(`session:${diskKey}`, 'poll');
        const identified = await hub.identify(sessionCookie(req), { write: false, ip, rateKey: `session:${diskKey}` });
        if (identified.issued) cookie(req, res, identified.sessionCode);
        return hub.withSession(identified.handle.key, h => {
          const sessionId = pageSessionId(h.key);
          if (expected !== null && expected !== sessionId) return mismatch(sessionId);
          if (h.ephemeral) return json(res, 200, { hasArchive: false, sessionId });
          return jsonWire(res,200,archiveWire(h.game,sessionId));
        });
      }
      const key = hub.knownKey(sessionCookie(req));
      const rateKey = key ? `session:${key}` : ip;
      if(req.method==='GET'&&['/api/state','/api/session/status','/api/stream'].includes(url.pathname))hub.limiter.check(rateKey,'poll');
      const regularAction=req.method==='POST'&&url.pathname.startsWith('/api/')&&
        !['/api/research','/api/research-resume','/api/forge-blueprint','/api/session/switch','/api/session/vip'].includes(url.pathname);
      const data = req.method === 'POST' ? await body(req) : undefined;
      if (url.pathname === '/api/session/switch' && req.method === 'POST') {
        hub.limiter.check(ip, 'switch');
        const switched = await hub.switchSession(data);
        cookie(req, res, switched.sessionCode);
        return hub.withSession(switched.handle.key, h => json(res, 200, { ok: true, ...hub.status(h) }));
      }
      if (url.pathname === '/api/session/vip' && req.method === 'POST') hub.limiter.check(ip, 'vip');
      const action = url.pathname.slice(5);
      const write = req.method === 'POST' && (gamePosts.has(action) && !['input','attack','dash','cast','save','range-options'].includes(action) && !(action === 'trial-range' && data?.action === 'exit') && !researchRoutes.has(url.pathname) || sessionPosts.has(url.pathname.slice('/api/session/'.length)));
      const pageSession = req.headers['x-ashwood-session'] ?? url.searchParams.get('sessionId');
      let forgeAdmitted = false;
      const deferredResearch = !key && req.method === 'POST' && researchRoutes.has(url.pathname);
      const identified = await hub.identify(sessionCookie(req), { write, ip, rateKey, action:regularAction, pageSession, deferRegistration: deferredResearch,
        validateFirstWrite: () => {
          validateFirstWrite(action, data);
          if (action === 'forge-blueprint') {
            hub.limiter.check(ip,'ai');
            hub.budget.assertAvailable();
            reserveQuota({vip:false,quotaUsed:0},'blueprint');
            forgeAdmitted = true;
          }
        } });
      if (identified.issued) cookie(req, res, identified.sessionCode);
      if (deferredResearch) {
        const h = identified.handle;
        return await gameApi(req, res, url, h.game, h.research, h, data, ip);
      }
      if (url.pathname === '/api/stream' && req.method === 'GET') {
        return hub.withSession(identified.handle.key, h => openStreamResponse(req, res, url, identified.handle.key, h.game, h.research, h.blueprintForge));
      }
      await hub.withSession(identified.handle.key, async h => {
        if (url.pathname === '/api/session/status' && req.method === 'GET') return json(res, 200, hub.status(h));
        if (req.method === 'POST' && url.pathname.startsWith('/api/session/')) {
          hub.touch(h, 'session');
          if (url.pathname === '/api/session/export') return json(res, 200, hub.exportSession(h));
          if (url.pathname === '/api/session/revoke-export') return json(res, 200, hub.revokeExport(h, data.exportCode));
          if (url.pathname === '/api/session/vip') return json(res, 200, hub.activateVip(h, data.code));
        }
        await gameApi(req, res, url, h.game, h.research, h, data, ip, forgeAdmitted);
      });
      pushAfterPost(req,res,url.pathname,identified.handle.key);
    } else {
      if (url.pathname === '/api/session/archive' && req.method === 'GET') {
        const hasData = store.worldCount() > 0 || Boolean(store.getProfileState());
        if (!hasData) return json(res, 200, { hasArchive: false });
        return jsonWire(res,200,archiveWire(game));
      }
      if (url.pathname === '/api/stream' && req.method === 'GET') {
        return openStreamResponse(req, res, url, 'single', game, research, blueprintForge);
      }
      await gameApi(req, res, url, game, research);
      pushAfterPost(req,res,url.pathname,'single');
    }
    if (res.writableEnded || res.destroyed) return;
    return json(res, 404, { error: '文件不存在' });
  } catch (error) {
    if (res.destroyed || res.writableEnded) return;
    if (error.code === 'ENOENT' || error.code === 'EISDIR') return json(res, 404, { error: '文件不存在' });
    console.error(error.message);
    if (multiuser) {
      if (error.retryAfter) res.setHeader('Retry-After', String(error.retryAfter));
      return json(res, error.status || 400, { error: publicError(error), ...(error.retryAfter ? { retryAfter: error.retryAfter } : {}) });
    }
    json(res, error.publicMessage ? error.status : 400, { error: error.message });
  } finally {
    activeRequests.delete(requestDone.promise);
    requestDone.resolve();
  }
});
const tickMetrics=channel('ashwood.runTick');
const tickMs=1000/30;
let stopping=false,timer,nextTick=performance.now()+tickMs;
/** 按绝对截止时刻调度，消除 Windows 定时器取整累积；阻塞后最多追回 100ms。 */
function runTick(){
  const now = performance.now();
  const steps=Math.min(3,Math.max(0,1+Math.floor((now-nextTick)/tickMs)));
  nextTick+=steps*tickMs;
  if(nextTick<=now)nextTick=now+tickMs;
  try {
    if (!hub && game.world?.transient) {
      if (streamClients.has('single')) rangeActivityAt = Date.now();
      else if (Date.now() - rangeActivityAt >= rangeIdleMs) game.exitTrialRange();
    }
    for(let i=0;i<steps;i++){
      if(hub)hub.tickAll(1/30);
      else game.tick(1/30);
    }
    // 物理步结束便可见新弹体。背压时保留上次实际写出的基线，下一拍直接追至最新状态。
    const simEnd=tickMetrics.hasSubscribers?performance.now():0;
    if(steps)for (const key of streamClients.keys()) pushStream(key, {force:false});
    if(steps && simEnd){
      const end=performance.now();
      tickMetrics.publish({simTick:simEnd-now,pushTick:end-simEnd,tick:end-now,streams:streamClients.size});
    }
  } catch (e) { console.error('tick:', e); }
  if(!stopping)timer=setTimeout(runTick,Math.max(1,nextTick-performance.now()));
}
timer=setTimeout(runTick,tickMs);
/** 停止调度并释放全部 SSE 响应，然后保存会话。 */
export async function stop(exitCode=0){
  if(stopping)return;stopping=true;clearTimeout(timer);
  const closed = new Promise(resolve => server.close(resolve));
  streams.stop();
  game?.stopInput();
  await Promise.all([...activeRequests]);
  if (hub) { try { await hub.shutdown(); } catch(error) { console.error('stop:', error); exitCode=1; } }
  for(const flush of (hub ? [] : [()=>research.stop(),async()=>{blueprintForge?.cancel();await blueprintForge?.activePromise;},
    ()=>maintenanceManager.releaseDirectory(dirname(dbPath)),()=>game.cancelInspections(),()=>research.persist(),()=>game.save(),()=>store.close()])){
    try{await flush();}catch(error){console.error('stop:',error);exitCode=1;}
  }
  await shutdownInspectionPool();
  try { dataLock.release(); } catch (error) { console.error('释放存档目录锁失败', error); exitCode=1; }
  await closed;
  process.exit(exitCode);
}
for(const signal of ['SIGINT','SIGTERM','SIGHUP'])process.on(signal,()=>stop());
process.on('uncaughtException',error=>{console.error('uncaughtException:',error);stop(1);});
process.on('unhandledRejection',error=>{console.error('unhandledRejection:',error);if(!multiuser)stop(1);});
if (hub) await hub.warmSeedSpells();
if (!stopping) server.listen(port, bind, () => {
  port = server.address().port;
  dataLock.updatePort(port);
  console.log(`Layers ready: http://${bind}:${port}/${multiuser ? '' : '\nSave: ' + dbPath}`);
});
