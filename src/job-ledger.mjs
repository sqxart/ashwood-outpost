import { DatabaseSync } from 'node:sqlite';
import crypto from 'node:crypto';
import { openSync, closeSync, fstatSync, readSync, appendFileSync, existsSync, mkdirSync, lstatSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

export const DAILY_BUDGET_MESSAGE = '今日前哨公共算力配额已用尽，现有魔法库与全部关卡仍可正常游玩';
const pending = new Set(['queued', 'running']);
const abortError = () => Object.assign(new Error('已取消'), { name: 'AbortError' });
export const digest = value => crypto.createHash('sha256').update(String(value)).digest('hex');
export function verifyVipCode(code, expected = process.env.ASHWOOD_VIP_CODE) {
  const actualHash = crypto.createHash('sha256').update(typeof code === 'string' ? code : '').digest();
  const expectedHash = crypto.createHash('sha256').update(expected || '').digest();
  return crypto.timingSafeEqual(actualHash, expectedHash) && Boolean(expected) && typeof code === 'string';
}

export class JobScheduler {
  constructor({ maxConcurrentJobs = Number(process.env.ASHWOOD_MAX_JOBS || 4) } = {}) {
    this.maxConcurrentJobs = maxConcurrentJobs;
    this.running = new Set();
    this.queue = [];
  }
  acquire(jobId, signal) {
    if (signal?.aborted) return Promise.reject(abortError());
    if (this.running.has(jobId) || this.queue.some(j => j.id === jobId)) return Promise.reject(new Error('任务已在调度中'));
    return new Promise((resolve, reject) => {
      const entry = { id: jobId, signal, resolve, reject };
      entry.abort = () => {
        const index = this.queue.indexOf(entry);
        if (index >= 0) this.queue.splice(index, 1);
        signal?.removeEventListener('abort', entry.abort);
        reject(abortError());
      };
      signal?.addEventListener('abort', entry.abort, { once: true });
      this.queue.push(entry);
      this.drain();
    });
  }
  drain() {
    while (this.running.size < this.maxConcurrentJobs && this.queue.length) {
      const entry = this.queue.shift();
      entry.signal?.removeEventListener('abort', entry.abort);
      if (entry.signal?.aborted) { entry.reject(abortError()); continue; }
      this.running.add(entry.id);
      entry.resolve();
    }
  }
  release(jobId) { this.running.delete(jobId); this.drain(); }
}

/** 公共额度按 UTC 自然日计算；调用的最终行覆盖同编号的开始行。 */
export class GlobalDailyBudget {
  constructor({ usageFile, tokenBudget = Number(process.env.ASHWOOD_DAILY_TOKEN_BUDGET || 2_000_000), jobBudget = Number(process.env.ASHWOOD_DAILY_JOB_BUDGET || 120), now = Date.now } = {}) {
    this.usageFile = usageFile;
    this.tokenBudget = tokenBudget;
    this.jobBudget = jobBudget;
    this.now = now;
    this.resetIndex();
  }
  /** 文件轮换时丢弃旧行、汇总及未结束行的游标。 */
  resetIndex(){
    this.stamp=null;this.offset=0;this.lastLine=null;
    this.index?.close();
    this.index=null;
    this.daily=null;
  }
  /** 历史去重索引由可丢弃的临时数据库承载，内存只缓存当前日的汇总。 */
  openIndex(){
    if (this.index) return;
    this.index=new DatabaseSync('');
    this.index.exec(`CREATE TABLE calls(id TEXT PRIMARY KEY, data TEXT, day TEXT, scope TEXT,
      job TEXT, isStart INTEGER, public INTEGER, tokens REAL);
      CREATE INDEX daily ON calls(day, public);
      CREATE INDEX byJob ON calls(scope,job,isStart)`);
    this.put=this.index.prepare(`INSERT INTO calls VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET
      data=excluded.data,day=excluded.day,scope=excluded.scope,job=excluded.job,
      isStart=excluded.isStart,public=excluded.public,tokens=excluded.tokens`);
  }
  saveRow(key,row){
    this.put.run(key,JSON.stringify(row),String(row.startedAt||row.createdAt||row.at||'').slice(0,10),
      JSON.stringify(row.sessionKey??null),JSON.stringify(row.jobId??row.id??null),Number(row.kind==='job-start'),
      Number(!row.byok),(Number(row.usage?.input_tokens??row.input_tokens)||0)+(Number(row.usage?.output_tokens??row.output_tokens)||0));
    this.daily=null;
  }
  /** 未换行的合法尾行暂时计入；追加后先撤回，再解析完整行。 */
  acceptLine(bytes,unfinished){
    let row;
    try{row=JSON.parse(bytes.toString('utf8'));}catch{return;}
    if(!row||typeof row!=='object')return;
    const key=row.id==null?'anonymous:'+crypto.randomUUID():JSON.stringify(row.id);
    if(unfinished)this.lastLine={key,previous:this.index.prepare('SELECT data FROM calls WHERE id=?').get(key)?.data};
    this.saveRow(key,row);
  }
  /** 依文件身份、长度与时间识别追加，从最后一个完整换行后的字节续读。 */
  refreshIndex(){
    if(!this.usageFile)return;
    const stat=statSync(this.usageFile,{throwIfNoEntry:false}),old=this.stamp;
    if(!stat){if(old)this.resetIndex();return;}
    if(old&&stat.dev===old.dev&&stat.ino===old.ino&&stat.size===old.size&&stat.mtimeMs===old.mtimeMs)return;
    let fd;
    try{
      fd=openSync(this.usageFile,'r');
      const stamp=fstatSync(fd);
      if(!old||stamp.dev!==old.dev||stamp.ino!==old.ino||stamp.size<=old.size)this.resetIndex();
      else if(this.lastLine){
        // 尾行可能在这次追加后变成无效 JSON，重读前先撤回旧贡献。
        const {key,previous}=this.lastLine;
        if(previous)this.saveRow(key,JSON.parse(previous));
        else this.index.prepare('DELETE FROM calls WHERE id=?').run(key);
        this.daily=null;
        this.lastLine=null;
      }
      this.openIndex();
      this.index.exec('BEGIN');
      let pos=this.offset,tail=Buffer.alloc(0);
      const block=Buffer.allocUnsafe(Math.min(65536,stamp.size-pos));
      while(pos<stamp.size){
        const n=readSync(fd,block,0,Math.min(block.length,stamp.size-pos),pos);
        if(!n){this.resetIndex();return;}
        pos+=n;
        const data=tail.length?Buffer.concat([tail,block.subarray(0,n)]):block.subarray(0,n);
        let start=0,end;
        while((end=data.indexOf(10,start))>=0){this.acceptLine(data.subarray(start,end),false);start=end+1;}
        tail=Buffer.from(data.subarray(start));this.offset=pos-tail.length;
      }
      if(tail.length)this.acceptLine(tail,true);
      this.index.exec('COMMIT');
      this.stamp=stamp;
    }catch(error){this.resetIndex();if(error.code!=='ENOENT')throw error;}
    finally{if(fd!==undefined)closeSync(fd);}
  }
  /** 提供兼容的去重历史行视图。 */
  records(){
    this.refreshIndex();
    return this.index ? Array.from(this.index.prepare('SELECT data FROM calls ORDER BY rowid').iterate(), r=>JSON.parse(r.data)) : [];
  }
  usage(){
    this.refreshIndex();
    const day=new Date(this.now()).toISOString().slice(0,10);
    if(this.daily?.day!==day){
      const totals=this.index?.prepare(`SELECT COALESCE(SUM(tokens),0) tokens, COALESCE(SUM(MAX(1,starts)),0) jobs
        FROM (SELECT SUM(tokens) tokens,SUM(isStart) starts FROM calls WHERE day=? AND public=1 GROUP BY scope,job)`).get(day);
      this.daily={day,tokens:totals?.tokens??0,jobs:totals?.jobs??0};
    }
    return {...this.daily};
  }
  isExhausted() {
    const usage = this.usage();
    return usage.tokens >= this.tokenBudget || usage.jobs >= this.jobBudget;
  }
  assertAvailable() {
    const usage = this.usage();
    if (usage.tokens >= this.tokenBudget || usage.jobs >= this.jobBudget) throw Object.assign(new Error(DAILY_BUDGET_MESSAGE), { status: 429, publicMessage: DAILY_BUDGET_MESSAGE });
    return usage;
  }
  /** 登记任务开始；BYOK 仅保留布尔标记并跳过站内日预算。 */
  start(jobId, sessionKey, taskKind, { byok = false } = {}) {
    if (!byok) this.assertAvailable();
    mkdirSync(dirname(this.usageFile), { recursive: true });
    appendFileSync(this.usageFile, JSON.stringify({ id: crypto.randomUUID(), kind: 'job-start', taskKind, jobId, sessionKey, ...(byok ? { byok: true } : {}), startedAt: new Date(this.now()).toISOString() }) + '\n', 'utf8');
  }
  calls(jobId, sessionKey) {
    this.refreshIndex();
    return this.index?.prepare('SELECT count(*) n FROM calls WHERE scope=? AND job=? AND isStart=0')
      .get(JSON.stringify(sessionKey??null),JSON.stringify(jobId??null)).n??0;
  }
}

/** 解析访客免费 AI 配额环境变量；支持 unlimited/off/none/false 关闭次数限制，保留 0 与正整数。 */
export function parseFreeAiQuota(raw = process.env.ASHWOOD_FREE_AI_QUOTA) {
  if (raw === Infinity) return Infinity;
  if (raw === undefined || raw === null) return 10;
  const text = String(raw).trim().toLowerCase();
  if (!text) return 10;
  if (text === 'unlimited' || text === 'off' || text === 'none' || text === 'false' || text === 'infinity') return Infinity;
  const parsed = Number(text);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : 10;
}

export function reserveQuota(session, kind, limit = parseFreeAiQuota()) {
  if (session.vip || kind === 'maintenance' || limit === Infinity) return 0;
  if (session.quotaUsed >= limit) throw Object.assign(new Error('访客创造次数已用尽'), { status: 429, publicMessage: '访客创造次数已用尽' });
  session.quotaUsed++;
  return 1;
}
export function refundQuota(session, job) {
  if (job.refunded || job.settled) return 0;
  session.quotaUsed = Math.max(0, session.quotaUsed - job.reservedQuota);
  job.refunded = true;
  return job.reservedQuota;
}
export function settleQuota(session, job, candidate) {
  if (job.settled || job.refunded) return;
  if (job.calls > 0 && candidate) job.settled = true;
  else refundQuota(session, job);
}

/** 普通生成任务与蓝图叶目录共用保留窗口，目录链接与活跃现场不参与回收。 */
export function pruneOutputs(outputRoot, retained = new Set(), activeJobs = new Set()) {
  if (!outputRoot || !lstatSync(outputRoot,{throwIfNoEntry:false})?.isDirectory()) return;
  const dirs=[];
  function collect(parent) {
    for(const entry of readdirSync(parent,{withFileTypes:true})){
      if(!entry.isDirectory()||entry.isSymbolicLink())continue;
      const path=join(parent,entry.name);
      if(parent===outputRoot && entry.name==='blueprints'){collect(path);continue;}
      dirs.push({path,id:entry.name,mtime:statSync(path).mtimeMs});
    }
  }
  collect(outputRoot);
  if(dirs.length<=50)return;
  dirs.sort((a,b)=>b.mtime-a.mtime||a.path.localeCompare(b.path));
  let excess=dirs.length-50;
  for(const dir of dirs.reverse()){
    if(!excess)break;
    if(retained.has(dir.id)||activeJobs.has(dir.id))continue;
    if(activeJobs.size){
      const request=join(dir.path,'request.json');
      if(lstatSync(request,{throwIfNoEntry:false})?.isFile()){
        try { if(activeJobs.has(JSON.parse(readFileSync(request,'utf8')).jobId))continue; }
        catch { continue; }
      }
    }
    rmSync(dir.path,{recursive:true,force:true});
    excess--;
  }
}

/** 配额与热任务原子保存，较早的终态明细归档后仍可核对重复登记。 */
export class JobLedger {
  constructor({ session, filename = null, outputRoot = null, budget = null, now = Date.now } = {}) {
    this.session = session;
    this.filename = filename;
    this.outputRoot = outputRoot;
    this.budget = budget;
    this.now = now;
    this.jobs = new Map();
    this.archived = { jobs:0, calls:0, settled:0, refunded:0 };
    this.archivePath = filename && join(dirname(filename),'jobs-archive.sqlite');
    if (filename && existsSync(filename)) {
      const saved = JSON.parse(readFileSync(filename, 'utf8'));
      Object.assign(session, { vip: saved.vip === true, quotaUsed: saved.quotaUsed || 0, exportTokens: saved.exportTokens || [] });
      Object.assign(this.archived,saved.archived);
      for (const job of saved.jobs || []) this.jobs.set(job.id, job);
    }
  }
  get runningOrQueuedJobs() { return [...this.jobs.values()].filter(j => pending.has(j.status)).length; }
  /** 相同编号重复归档不增加统计，旧 jobs.json 在崩溃后可以安全重放。 */
  compact(){
    if(this.jobs.size<=128)return;
    const terminal=[...this.jobs.values()].reverse().filter(j=>!pending.has(j.status))
      .sort((a,b)=>String(b.updatedAt).localeCompare(String(a.updatedAt))).slice(128);
    if(!terminal.length)return;
    const db=this.archivePath?new DatabaseSync(this.archivePath):(this.memoryArchive??=new DatabaseSync(''));
    try{
      db.exec('CREATE TABLE IF NOT EXISTS archive(id TEXT PRIMARY KEY,data TEXT); BEGIN');
      const put=db.prepare('INSERT OR IGNORE INTO archive VALUES(?,?)');
      for(const job of terminal)put.run(job.id,JSON.stringify(job));
      db.exec('COMMIT');
    }finally{if(this.archivePath)db.close();}
    for(const job of terminal){
      this.archived.jobs++;
      this.archived.calls+=Number(job.calls)||0;
      this.archived.settled+=Number(Boolean(job.settled));
      this.archived.refunded+=Number(Boolean(job.refunded));
      this.jobs.delete(job.id);
    }
  }
  hasArchived(id){
    if(!this.memoryArchive && !(this.archivePath && existsSync(this.archivePath)))return false;
    const db=this.memoryArchive??new DatabaseSync(this.archivePath,{readOnly:true});
    try{return Boolean(db.prepare('SELECT 1 FROM archive WHERE id=?').get(id));}
    finally{if(this.archivePath)db.close();}
  }
  prune(){
    const forge=this.session.blueprintForge;
    const retained=new Set([...(this.session.research?.jobs??[]).map(j=>j.generationId),
      ...(forge?.readyPool??[]).map(bp=>bp.id),...(forge?.leasedDeliveries?.keys()??[]),forge?.activeJobId]);
    const active=new Set([...this.jobs.values()].filter(j=>pending.has(j.status)).map(j=>j.jobId));
    pruneOutputs(this.outputRoot,retained,active);
  }
  persist() {
    this.compact();
    if (!this.filename || this.session.ephemeral) return;
    mkdirSync(dirname(this.filename), { recursive: true });
    const temp = `${this.filename}.${crypto.randomUUID()}.tmp`;
    writeFileSync(temp, JSON.stringify({ vip: this.session.vip, quotaUsed: this.session.quotaUsed, exportTokens: this.session.exportTokens, archived:this.archived, jobs: [...this.jobs.values()] }), 'utf8');
    renameSync(temp, this.filename);
  }
  /** 预留访客额度并登记任务；自带密钥任务不消耗公共额度。 */
  begin(kind, { id = crypto.randomUUID(), jobId = id, previousCalls = 0, byok = false } = {}) {
    if (!['research', 'maintenance', 'blueprint'].includes(kind)) throw new Error('未知任务类型');
    if (this.jobs.has(id) || this.hasArchived(id)) throw new Error('任务已经登记');
    if (!byok) this.budget?.assertAvailable();
    const reservedQuota = byok ? 0 : reserveQuota(this.session, kind);
    const at = new Date(this.now()).toISOString();
    const job = { id, kind, status: 'queued', sessionKey: this.session.key, calls: 0, reservedQuota, settled: false, refunded: false, createdAt: at, updatedAt: at, jobId, previousCalls, ...(byok ? { byok: true } : {}) };
    this.jobs.set(id, job);
    try { this.persist(); this.budget?.start(jobId, this.session.key, kind, { byok }); }
    catch (error) { refundQuota(this.session, job); job.status = 'failed'; this.persist(); throw error; }
    return job;
  }
  update(id, values) {
    const job = this.jobs.get(id);
    if (!job) return;
    Object.assign(job, values, { updatedAt: new Date(this.now()).toISOString() });
    this.persist();
    return job;
  }
  finish(id, { status, calls = 0, candidate = null } = {}) {
    const job = this.jobs.get(id);
    if (!job) return;
    if (!pending.has(job.status)) return job;
    job.calls = Math.max(job.calls, calls, (this.budget?.calls(job.jobId, this.session.key) || 0) - job.previousCalls);
    if (status === 'ready' || status === 'completed') settleQuota(this.session, job, candidate);
    else refundQuota(this.session, job);
    this.update(id, { status });
    this.prune();
    return job;
  }
  reconcile(researchJobs = []) {
    for (const job of this.jobs.values()) {
      if (!pending.has(job.status)) continue;
      const research = researchJobs.find(j => (j.reservationId || j.id) === job.id);
      this.finish(job.id, { status: research?.status === 'ready' && research.result?.candidate ? 'ready' : 'interrupted', candidate: research?.result?.candidate, calls: Math.max(0, (research?.result?.attempts?.length || research?.attempts?.length || 0) - job.previousCalls) });
    }
    this.prune();
  }
}
