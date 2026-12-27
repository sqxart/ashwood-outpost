import { inspectionKey } from './caster.mjs';
import { inspectionReady, recordInspection, runInspectionTask, shutdownInspectionPool } from './inspection-pool.mjs';
import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { maintenanceManager } from './maintenance-agent.mjs';
import { BlockList, isIP } from 'node:net';
import { MemoryStore } from './memory-store.mjs';
import { WorldStore } from './store.mjs';
import { StreamingWorld, registerWorldSystems } from './world.mjs';
import { listSimSystems, unregisterSimSystem } from './sim-hooks.mjs';
import { Research } from './research.mjs';
import { BlueprintForge } from './world-blueprint.mjs';
import { GlobalDailyBudget, JobLedger, JobScheduler, digest, parseFreeAiQuota, verifyVipCode } from './job-ledger.mjs';

const COOKIE_TTL_MS = 30 * 24 * 60 * 60 * 1000;
export const sessionKey = code => digest(code.toLowerCase()).slice(0, 32);
export const pageSessionId = key => key.slice(0, 12);
const busy = () => Object.assign(new Error('前哨通道繁忙，请稍候片刻再试'), { status: 503, publicMessage: '前哨通道繁忙，请稍候片刻再试', retryAfter: 5 });
const invalid = () => Object.assign(new Error('会话凭证无效'), { status: 400 });
const seedSpells = JSON.parse(readFileSync(new URL('../fixtures/seed-spells.json', import.meta.url), 'utf8'));
const randomCode = () => randomBytes(16).toString('base64url');
const activeHubs = new Set();
const hubRegisteredIds = new Set();

/** 解析正整数限额配置，非法或非正数时回退默认值。 */
const positiveInt = (value, fallback) => {
  if (typeof value !== 'number' && typeof value !== 'string') return fallback;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : fallback;
};

function trustedNetworks(extra) {
  const networks = new BlockList();
  for (const entry of ['127.0.0.1', '::1', ...String(extra ?? '').split(',')]) {
    const [address, prefix, ...rest] = entry.trim().split('/');
    const family = isIP(address);
    if (!family || rest.length) continue;
    const type = family === 4 ? 'ipv4' : 'ipv6';
    if (prefix === undefined) networks.addAddress(address, type);
    else if (/^\d+$/.test(prefix) && Number(prefix) <= (family === 4 ? 32 : 128))
      networks.addSubnet(address, Number(prefix), type);
  }
  return networks;
}

export class IpRateLimiter {
  constructor({ now = Date.now, trustProxy = process.env.ASHWOOD_TRUST_PROXY === '1', trustedProxies = process.env.ASHWOOD_TRUSTED_PROXY_CIDRS, limits = {} } = {}) {
    this.networks = trustedNetworks(trustedProxies);
    this.now = now; this.trustProxy = trustProxy; this.buckets = new Map();
    const createLimit = positiveInt(limits?.create, positiveInt(process.env.ASHWOOD_IP_CREATE_LIMIT, 30));
    const aiLimit = positiveInt(limits?.ai, positiveInt(process.env.ASHWOOD_IP_AI_LIMIT, 15));
    const switchLimit = positiveInt(limits?.switch, positiveInt(process.env.ASHWOOD_IP_SWITCH_LIMIT, 5));
    this.rules = {
      create: [createLimit, 3_600_000],
      review: [positiveInt(limits.review, 30), 60_000],
      feedback: [positiveInt(limits?.feedback, 5), 60_000],
      ai: [aiLimit, 86_400_000],
      switch: [switchLimit, 60_000],
      vip: [switchLimit, 60_000],
      poll: [positiveInt(limits?.poll, positiveInt(process.env.ASHWOOD_SESSION_POLL_LIMIT, 2000)), 10_000],
      action: [positiveInt(limits?.action, positiveInt(process.env.ASHWOOD_SESSION_ACTION_LIMIT, 1500)), 10_000],
    };
  }
  trusted(address) {
    const family = isIP(address);
    return this.trustProxy && family && this.networks.check(address, family === 4 ? 'ipv4' : 'ipv6');
  }
  ip(req) {
    const peer = req.socket?.remoteAddress || 'unknown';
    const forwarded = req.headers?.['x-forwarded-for'];
    if (this.trusted(peer) && typeof forwarded === 'string') {
      for (const hop of forwarded.split(',').reverse()) {
        const address = hop.trim();
        if (isIP(address) && !this.trusted(address)) return address.replace(/^::ffff:(?=\d+\.)/i, '');
      }
    }
    return peer;
  }
  check(ip, kind) {
    const [limit, window] = this.rules[kind];
    const now = this.now();
    for (const [key, bucket] of this.buckets) if (now >= bucket.until) this.buckets.delete(key);
    const key = `${kind === 'vip' ? 'switch' : kind}:${ip}`;
    let bucket = this.buckets.get(key);
    if (!bucket) { bucket = { count: 0, until: now + window }; this.buckets.set(key, bucket); }
    if (bucket.count >= limit) throw Object.assign(new Error('请求过于频繁，请稍后再试'), { status: 429, publicMessage: '请求过于频繁，请稍后再试' });
    bucket.count++;
  }
}

export class SessionHub {
  constructor({ directory = process.env.ASHWOOD_DATA_DIR || process.env.LAYERS_DATA_DIR || fileURLToPath(new URL('../data', import.meta.url)), maxActive = Number(process.env.ASHWOOD_MAX_ACTIVE || 10), scheduler = new JobScheduler(), budget = null, limiter = new IpRateLimiter(), now = Date.now, startTier, researchOptions = {}, onResearchFinish = null, onRetentionEvent = null } = {}) {
    this.directory = resolve(directory);
    this.players = join(this.directory, 'players');
    this.indexFile = join(this.directory, 'sessions.json');
    this.index = existsSync(this.indexFile) ? JSON.parse(readFileSync(this.indexFile, 'utf8')) : { cookies: {}, exports: {} };
    this.handles = new Map(); this.locks = new Map();
    this.nextCookieExpiry = 0;
    Object.assign(this, { maxActive, scheduler, limiter, now, startTier, researchOptions, onResearchFinish, onRetentionEvent });
    // 旧索引未记签发时间，迁移时给予最后一个完整有效期并保存截止时间。
    if (Object.values(this.index.cookies).some(value => typeof value === 'string')) {
      for (const [hash, key] of Object.entries(this.index.cookies)) if (typeof key === 'string')
        this.index.cookies[hash] = { key, expiresAt: this.now() + COOKIE_TTL_MS };
      this.persistIndex();
    }
    this.ownsBudget = !budget;
    this.budget = budget || new GlobalDailyBudget({ usageFile: join(process.env.ASHWOOD_USAGE_DIR || this.directory, 'usage.jsonl'), now });
    this.stopping = false;
    const beforeSystems = new Set(listSimSystems().map(s => s.id));
    registerWorldSystems();
    for (const s of listSimSystems()) if (!beforeSystems.has(s.id)) hubRegisteredIds.add(s.id);
    activeHubs.add(this);
  }
  /** 开服时一次性预热共用的初始法术，首次建档即可直接使用完整报告。 */
  async warmSeedSpells() {
    const pending = [];
    for (const skill of seedSpells) for (const kind of ['companion', 'anchor', 'nemesis']) {
      const key = inspectionKey(skill, kind);
      if (inspectionReady(skill, kind, key)) continue;
      pending.push(new Promise(resolve => {
        runInspectionTask({ owner: this, skill, kind, key }, reply => {
          if (reply.result && reply.key === key && reply.kind === kind) recordInspection(reply);
          resolve();
        });
      }));
    }
    await Promise.all(pending);
  }
  get activeSessions() { return this.handles.size; }
  /** 最早的别名到期时清扫整张表，正常请求只比较一次时钟。 */
  pruneCookies() {
    const now = this.now();
    if (now < this.nextCookieExpiry) return;
    this.nextCookieExpiry = Infinity;
    for (const [hash, alias] of Object.entries(this.index.cookies)) {
      if (alias.expiresAt > now) this.nextCookieExpiry = Math.min(this.nextCookieExpiry, alias.expiresAt);
      else delete this.index.cookies[hash];
    }
  }
  persistIndex() {
    this.pruneCookies();
    mkdirSync(this.directory, { recursive: true });
    const temp = this.indexFile + '.tmp';
    writeFileSync(temp, JSON.stringify(this.index), 'utf8');
    renameSync(temp, this.indexFile);
  }
  template() {
    if (!this.initialState) {
      const store = new WorldStore(':memory:');
      try { this.initialState = new StreamingWorld(store, { startTier: this.startTier, emptyLibrary: true }).snapshot(); }
      finally { store.close(); }
    }
    return this.initialState;
  }
  /** 首写预检在独立内存存档运行，沿用首次建档的术库、槽位和权限。 */
  guestGame() {
    const store = new MemoryStore();
    store.saveLibrary(seedSpells);
    const game = new StreamingWorld(store, { startTier: this.startTier, warmInspections: false });
    game.profile.state.equipped = { q: seedSpells[0].id, e: seedSpells[1].id };
    return game;
  }
  async locked(key, fn) {
    const previous = this.locks.get(key) || Promise.resolve();
    const next = previous.catch(() => {}).then(fn);
    this.locks.set(key, next);
    try { return await next; }
    finally { if (this.locks.get(key) === next) this.locks.delete(key); }
  }
  async open(code, options = {}) { return this.openKey(sessionKey(code), options); }
  knownKey(code, { checkDisk = true } = {}) {
    this.pruneCookies();
    if (typeof code !== 'string' || !/^[A-Za-z0-9_-]{22}$/.test(code)) return null;
    const indexed = this.index.cookies[digest(code)];
    if (indexed) return indexed.key;
    const key = sessionKey(code);
    return this.handles.has(key) || (checkDisk && existsSync(join(this.players, key, 'worlds.sqlite'))) ? key : null;
  }
  async identify(code, options = {}) {
    const known = this.knownKey(code);
    const issued = !known;
    const sessionCode = issued ? randomCode() : code;
    const key = known || sessionKey(sessionCode);
    // 切档后的旧页要在建档、扣限额和业务写入前拒绝。
    if (options.pageSession != null && options.pageSession !== pageSessionId(key))
      throw Object.assign(new Error('当前页面所属存档已在另一标签页切换，请刷新页面后继续'), { status: 409 });
    const handle = await this.openKey(key, options);
    return { handle, sessionCode, issued };
  }
  async openKey(key, { write = false, ip = 'unknown', action = false, rateKey = ip, validateFirstWrite, deferRegistration = false } = {}) {
    if (!/^[a-f0-9]{32}$/.test(key)) throw invalid();
    return this.locked(key, () => {
      if (this.stopping) throw busy();
      let handle = this.handles.get(key);
      const dir = join(this.players, key);
      const persisted = (!handle || handle.ephemeral) && existsSync(join(dir, 'worlds.sqlite'));
      if (write && (!handle || handle.ephemeral) && !persisted) {
        try { validateFirstWrite?.(); }
        catch (error) {
          if (action) this.limiter.check(rateKey, 'action');
          throw error;
        }
      }
      const pendingProvision = !persisted && (write || deferRegistration);
      if (!handle) {
        // 匿名研究在异步预检后才占用会话槽。
        if (!pendingProvision) this.makeRoom();
        const at = this.now();
        const state = this.template();
        const epoch = parseInt(key.slice(0, 8), 16);
        const research = { version: 0, jobs: [], workers: new Map(), runningCount: () => 0, public: () => ({ status: 'idle', stage: '', jobs: [], runningCount: 0, readyCount: 0, maxSlots: 3 }) };
        handle = { key, dir, store: null, game: { sessionKey: key, world: null, snapshot: () => ({ ...state, epoch }) }, research, ledger: null, refs: 0, closing: false, ephemeral: true, lastActionAt: at, lastInputAt: at, createdAt: at, faultCount: 0, vip: false, quotaUsed: 0, exportTokens: [] };
        handle.ledger = new JobLedger({ session: handle, now: this.now });
        if (!pendingProvision) this.handles.set(key, handle);
      }
      if (handle.closing) throw busy();
      // 首次落盘由 create 计数，其它普通操控才占用 action 窗口。
      if(action&&!(handle.ephemeral&&write&&!persisted))this.limiter.check(rateKey,'action');
      if (handle.ephemeral && (write || persisted)) {
        if (this.handles.has(key)) this.withSession(key, () => this.provision(handle, ip));
        else this.provision(handle, ip);
      }
      return handle;
    });
  }
  provision(handle, ip) {
    const filename = join(handle.dir, 'worlds.sqlite');
    const fresh = !existsSync(filename);
    if (fresh) this.limiter.check(ip, 'create');
    if (!this.handles.has(handle.key)) {
      this.makeRoom();
      this.handles.set(handle.key, handle);
    }
    let store;
    try {
      store = new WorldStore(filename);
      if (!store.library()) store.saveLibrary(seedSpells);
      handle.ledger = new JobLedger({ session: handle, filename: join(handle.dir, 'jobs.json'), outputRoot: join(handle.dir, 'generated'), budget: this.budget, now: this.now });
      const blueprintForge = new BlueprintForge(handle.dir, { outputRoot: join(handle.dir, 'generated'), autoRefill: false, scheduler: this.scheduler, ledger: handle.ledger, sessionKey: handle.key });
      const game = new StreamingWorld(store, { startTier: this.startTier, blueprintForge, scheduler: this.scheduler, ledger: handle.ledger, dataDir: handle.dir, sessionKey: handle.key, onRetentionEvent: this.onRetentionEvent });
      game.epoch += parseInt(handle.key.slice(0, 8), 16);
      if (fresh) {
        game.profile.state.equipped = { q: seedSpells[0].id, e: seedSpells[1].id };
        game.profile.persist();
      }
      Object.assign(handle, { store, game, blueprintForge, ephemeral: false, lastInputAt: this.now() });
      handle.savePhase = parseInt(handle.key.slice(0, 8), 16) % 2500;
      const nextSave = () => this.now() + (2500 - ((this.now() - handle.savePhase) % 2500 + 2500) % 2500);
      const save = game.save.bind(game);
      game.save = (...args) => { const result = save(...args); handle.nextSaveAt = nextSave(); return result; };
      handle.nextSaveAt = nextSave();
      const within = fn => this.withSession(handle.key, fn);
      const finish = job => {
        const row = handle.ledger.jobs.get(job.reservationId || job.id);
        if (row) handle.ledger.finish(row.id, { status: job.status, candidate: job.result?.candidate, calls: Math.max(0, (job.result?.attempts?.length || job.attempts?.length || 0) - row.previousCalls) });
        try { this.onResearchFinish?.(job, handle); } catch { /* 遥测异常不阻塞结算 */ }
      };
      handle.research = new Research(handle.dir, {
        ...this.researchOptions, outputRoot: join(handle.dir, 'generated'), sessionKey: handle.key, withSession: within,
        scheduler: {
          acquire: async (id, signal) => {
            await this.scheduler.acquire(id, signal);
            try { within(() => { const job = handle.research.findJob(id); handle.ledger.update(job?.reservationId || id, { status: 'running' }); }); }
            catch (error) { this.scheduler.release(id); throw error; }
          },
          release: id => this.scheduler.release(id),
        },
        // 结算与恢复都读取当前玩家自己的 SQLite 档案；本地模拟任务仅借用远端算力，不改远端档案与术库。
        isSettled: job => job.localSim ? Boolean(job.settled) : within(() => game.profile.state.researchReservations?.[job.reservationId || job.id]?.status === 'settled'),
        onSettle: (job, candidate) => { if (!job.localSim) within(() => game.settleResearchSkill(job, candidate)); },
        onResume: (job, { byok = null, verified = false } = {}) => within(() => {
          const id = randomUUID();
          const reserved = job.localSim ? 0 : game.profile.reserveResearch(job.mode || 'create', job.request.slice(0, 24), id);
          // 已在磁盘通过验证的成果仅需本地入库核销，不消耗模型任务账本与公共日预算。
          if (verified) return { reserved, reservationId: id, refunded: false, settled: false };
          try {
            handle.ledger.begin('research', { id, jobId: job.id, previousCalls: Math.max(job.attempts?.length || 0, this.budget.calls(job.id, handle.key)), byok: Boolean(byok) });
            return { reserved, reservationId: id, refunded: false, settled: false };
          } catch (error) {
            if (!job.localSim) game.profile.refundResearch(reserved, '启动失败退还', id);
            handle.ledger.finish(id, { status: 'failed' });
            throw error;
          }
        }),
        onRefund: (job, reason) => job.localSim ? 0 : within(() => {
          const refunded = game.profile.refundResearch(job.reserved, reason, job.reservationId || job.id);
          if (refunded > 0) game.message = `研究未完成，已全额退还 ${refunded} 研究点。`;
          return refunded;
        }),
        onFinish: job => within(() => finish(job)),
      });
      handle.ledger.reconcile(handle.research.jobs);
      for (const [id, reservation] of Object.entries(game.profile.state.researchReservations || {})) {
        if (reservation.status === 'reserved' && !handle.research.jobs.some(j => (j.reservationId || j.id) === id)) game.profile.refundResearch(reservation.amount, '启动中断退还', id);
      }
      handle.ledger.persist();
      this.persistIndex();
    } catch (error) {
      store?.close(); this.handles.delete(handle.key); throw error;
    }
  }
  /** 同步回调直接返回，异步回调结束后释放会话引用；迟到的回调不能重新开启会话。 */
  withSession(key, callback) {
    const handle = this.handles.get(key);
    if (!handle || handle.closing) throw busy();
    handle.refs++;
    const release = () => { if (--handle.refs === 0) { handle.idle?.(); handle.idle = null; } };
    try {
      const result = callback(handle);
      if (result?.then) return Promise.resolve(result).finally(release);
      release(); return result;
    } catch (error) { release(); throw error; }
  }
  touch(handle, action) {
    handle.lastActionAt = this.now();
    // 成功的前台操作续期；离页保存与会话访问只更新会话计时；进入靶场同样解除冻结。
    if (action !== 'save' && action !== 'session') handle.lastInputAt = handle.lastActionAt;
    if (['enter', 'create', 'trial-range'].includes(action)) handle.frozen = false;
  }
  runningOrQueuedJobs(handle) { return handle.ledger.runningOrQueuedJobs + handle.research.workers.size; }
  makeRoom() {
    if (this.handles.size < this.maxActive) return;
    const candidates = [...this.handles.values()].filter(h => !h.closing && h.refs === 0 && !h.game.world && this.runningOrQueuedJobs(h) === 0).sort((a, b) => a.lastActionAt - b.lastActionAt);
    if (!candidates.length) throw busy();
    this.evict(candidates[0].key);
  }
  evict(key, shutdown = false) {
    const h = this.handles.get(key);
    if (!h || h.refs || h.closing || (!shutdown && this.runningOrQueuedJobs(h))) return false;
    h.closing = true;
    let failure;
    try { if (h.dir) maintenanceManager.releaseDirectory(h.dir); } catch (error) { failure = error; }
    if (!h.ephemeral) for (const flush of [() => h.game.cancelInspections(), () => h.blueprintForge?.cancel(), () => h.research.persist(), () => h.game.save(), () => h.ledger.persist(), () => h.store.close()]) {
      try { flush(); } catch (error) { failure ||= error; }
    }
    this.handles.delete(key);
    if (failure) throw failure;
    return true;
  }
  tickAll(dt) {
    const now = this.now();
    let savedThisTick = 0;
    for (const h of this.handles.values()) {
      if (h.closing) continue;
      try {
        this.withSession(h.key, () => {
          if (h.ephemeral) return;
          if (h.game.world && now - h.lastInputAt > 300_000) h.game.camp();
          if (!h.frozen) {
            // 会话统一调度周期保存，关键操作仍立即写入 SQLite。
            h.game.savedAt = h.game.clock;
            h.game.tick(Math.min(.1, dt));
            // 多会话周期保存按帧错峰，刚到期时每帧至多一次；逾期 >=1s（含假时钟大跳）立即落盘。
            if (h.game.world && now >= h.nextSaveAt && (savedThisTick === 0 || now - h.nextSaveAt >= 1000)) {
              if (h.game.save()) savedThisTick++;
            }
          }
          h.faultCount = 0;
        });
      } catch (error) {
        console.warn('session tick:', h.key, error.message);
        if (++h.faultCount >= 5) {
          h.frozen = true; h.faultCount = 0;
          try { this.withSession(h.key, () => h.game.camp()); } catch (campError) { console.warn('session camp:', h.key, campError.message); }
        }
      }
      if (now - h.lastActionAt > 900_000) {
        try { this.evict(h.key); } catch (error) { console.warn('session eviction:', h.key, error.message); }
      }
    }
  }
  status(handle) {
    const limit = parseFreeAiQuota();
    return { sessionId: pageSessionId(handle.key), ephemeral: handle.ephemeral, vip: handle.vip,
      quotaUsed: handle.quotaUsed, freeAIQuota: Number.isFinite(limit) ? limit : '不限', exportTokens: handle.exportTokens.length,
      freeRemaining: handle.vip || !Number.isFinite(limit) ? null : Math.max(0, limit - handle.quotaUsed),
      dailyBudgetExhausted: this.budget.isExhausted() };
  }
  exportSession(handle) {
    const exportCode = randomCode(), hash = digest(exportCode);
    handle.exportTokens.push(hash); handle.ledger.persist();
    this.index.exports[hash] = handle.key; this.persistIndex();
    return { exportCode };
  }
  revokeExport(handle, exportCode) {
    const hashes = exportCode ? [digest(exportCode)] : [...handle.exportTokens];
    for (const hash of hashes) if (handle.exportTokens.includes(hash)) {
      handle.exportTokens = handle.exportTokens.filter(t => t !== hash);
      delete this.index.exports[hash];
    }
    handle.ledger.persist(); this.persistIndex();
    return { ok: true };
  }
  async switchSession({ exportCode, roomCode } = {}) {
    let key;
    if (typeof exportCode === 'string') { key = this.index.exports[digest(exportCode)]; if (!key) throw invalid(); }
    else if (typeof roomCode === 'string' && roomCode.length >= 12) key = sessionKey(roomCode);
    else throw invalid();
    const handle = await this.openKey(key);
    return this.withSession(key, () => {
      if (exportCode && !handle.exportTokens.includes(digest(exportCode))) throw invalid();
      this.touch(handle, 'session');
      const sessionCode = randomCode();
      this.pruneCookies();
      const expiresAt = this.now() + COOKIE_TTL_MS;
      this.index.cookies[digest(sessionCode)] = { key, expiresAt };
      this.nextCookieExpiry = Math.min(this.nextCookieExpiry, expiresAt);
      if (!handle.ephemeral) this.persistIndex();
      return { handle, sessionCode };
    });
  }
  activateVip(handle, code) {
    if (!verifyVipCode(code)) throw invalid();
    handle.vip = true; handle.ledger.persist();
    return this.status(handle);
  }
  shutdown() {
    return this.shutdownPromise ||= (async () => {
      this.stopping = true;
      try {
        await Promise.allSettled([...this.locks.values()]);
        const errors=[];
        for (const h of this.handles.values()) {
          try {
            if (!h.ephemeral) await this.withSession(h.key, async () => {
              for (const id of [...h.research.workers.keys()]) {
                try { await h.research.cancel(id); } catch (error) { errors.push(error); }
              }
              for (const row of h.ledger.jobs.values()) if (['queued','running'].includes(row.status)) {
                try { h.ledger.finish(row.id,{status:'cancelled'}); } catch (error) { errors.push(error); }
              }
            });
          } catch (error) { errors.push(error); }
          try {
            if (h.refs) await new Promise(resolve => { h.idle=resolve; });
            this.evict(h.key,true);
          } catch (error) { errors.push(error); }
        }
        if(errors.length)throw new AggregateError(errors,'SessionHub.shutdown');
      } finally {
        if (this.ownsBudget) this.budget.resetIndex();
        activeHubs.delete(this);
        if (activeHubs.size === 0 && hubRegisteredIds.size > 0) {
          for (const id of hubRegisteredIds) unregisterSimSystem(id);
          hubRegisteredIds.clear();
        }
        if (!activeHubs.size) await shutdownInspectionPool();
      }
    })();
  }
}
