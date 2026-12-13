import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { GENERATOR_VERSION,GENERATOR_VERSION_V2,GENERATOR_VERSION_V3,GENERATOR_VERSION_V4 } from './generator.mjs';
import { keyAt } from './chunk-key.mjs';
export { keyAt };
function parseModifiers(raw){
  if(!raw)return null;
  try{
    const value=JSON.parse(raw);
    return Array.isArray(value?.traits)?{traits:value.traits.filter(t=>typeof t==='string')}:null;
  }catch{return null;}
}
// JSON 数值与真值判定保持原有 JavaScript 统计语义，不把 false 或字符串零当作生命值零。
const countColumns=`SUM(CASE WHEN json_extract(state,'$.kind')='crate' AND json_type(state,'$.hp') IN ('integer','real') AND json_extract(state,'$.hp')=0 THEN 1 ELSE 0 END) destroyed,
  SUM(CASE WHEN json_extract(state,'$.kind')='beacon' AND (json_type(state,'$.active') IN ('true','object','array') OR (json_type(state,'$.active') IN ('integer','real') AND json_extract(state,'$.active')<>0) OR (json_type(state,'$.active')='text' AND json_extract(state,'$.active')<>'')) THEN 1 ELSE 0 END) beacons,
  SUM(CASE WHEN json_extract(state,'$.kind') IN ('rusher','ranger') AND json_type(state,'$.hp') IN ('integer','real') AND json_extract(state,'$.hp')=0 THEN 1 ELSE 0 END) kills`;
/** 与 SQL 摘要沿用相同的数字零值与 JavaScript 真值口径。 */
export function entityCounter(e){
  if(e.kind==='crate'&&e.hp===0)return 'destroyed';
  if(e.kind==='beacon'&&e.active)return 'beacons';
  if((e.kind==='rusher'||e.kind==='ranger')&&e.hp===0)return 'kills';
  return null;
}
export class WorldStore {
  constructor(filename){
    this.filename=filename;
    mkdirSync(dirname(filename),{recursive:true});this.db=new DatabaseSync(filename);
    this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;
      CREATE TABLE IF NOT EXISTS worlds(id TEXT PRIMARY KEY,name TEXT,seed TEXT,version TEXT,state TEXT);
      CREATE TABLE IF NOT EXISTS entities(world_id TEXT,id TEXT,chunk_key TEXT,state TEXT,PRIMARY KEY(world_id,id));
      CREATE INDEX IF NOT EXISTS entity_location ON entities(world_id,chunk_key);
      CREATE TABLE IF NOT EXISTS chunks(world_id TEXT,key TEXT,state TEXT,PRIMARY KEY(world_id,key));
      CREATE TABLE IF NOT EXISTS chunk_gen(world_id TEXT,key TEXT,generator_version TEXT,blueprint_rev INTEGER,PRIMARY KEY(world_id,key));
      CREATE TABLE IF NOT EXISTS world_blueprints(world_id TEXT,rev INTEGER,blueprint_json TEXT,PRIMARY KEY(world_id,rev));
      CREATE TABLE IF NOT EXISTS visits(world_id TEXT,key TEXT,PRIMARY KEY(world_id,key));
      CREATE TABLE IF NOT EXISTS session(id INTEGER PRIMARY KEY,world_id TEXT);
      CREATE TABLE IF NOT EXISTS skill_removals(world_id TEXT,skill_id TEXT,PRIMARY KEY(world_id,skill_id));
      CREATE TABLE IF NOT EXISTS metadata(key TEXT PRIMARY KEY,value TEXT);
      INSERT OR IGNORE INTO session VALUES(1,NULL);`);
    // 旧库升级：worlds 增加 kind 列（persistent 持久世界 / trial 试炼层 / raid 区域行动）
    const columns=new Set(this.db.prepare('PRAGMA table_info(worlds)').all().map(c=>c.name));
    for(const [name,type] of [['kind',"TEXT NOT NULL DEFAULT 'persistent'"],['blueprint_json','TEXT'],['blueprint_rev','INTEGER NOT NULL DEFAULT 1'],['created_at','TEXT'],['updated_at','TEXT'],['world_modifiers','TEXT']]){
      if(!columns.has(name))this.db.exec(`ALTER TABLE worlds ADD COLUMN ${name} ${type}`);
    }
    this.db.exec("UPDATE worlds SET created_at=COALESCE(created_at,datetime('now')), updated_at=COALESCE(updated_at,datetime('now')) WHERE created_at IS NULL OR updated_at IS NULL");
    this.db.exec('PRAGMA journal_size_limit=4194304;');
    this.getWorldStmt=this.db.prepare('SELECT * FROM worlds WHERE id=?');
    this.getEntityStmt=this.db.prepare('SELECT state FROM entities WHERE world_id=? AND id=?');
    this.getEntitiesByChunkStmt=this.db.prepare('SELECT state FROM entities WHERE world_id=? AND chunk_key=?');
    this.getChunkStmt=this.db.prepare('SELECT state FROM chunks WHERE world_id=? AND key=?');
    this.getChunkGenStmt=this.db.prepare('SELECT generator_version,blueprint_rev FROM chunk_gen WHERE world_id=? AND key=?');
    this.setChunkGenStmt=this.db.prepare('INSERT OR IGNORE INTO chunk_gen(world_id,key,generator_version,blueprint_rev) VALUES(?,?,?,?)');
    this.getWorldBlueprintStmt=this.db.prepare('SELECT blueprint_rev,blueprint_json FROM worlds WHERE id=?');
    this.getBlueprintRevisionStmt=this.db.prepare('SELECT blueprint_json FROM world_blueprints WHERE world_id=? AND rev=?');
    this.insertBlueprintStmt=this.db.prepare('INSERT INTO world_blueprints(world_id,rev,blueprint_json) VALUES(?,?,?)');
    this.visitStmt=this.db.prepare('INSERT OR IGNORE INTO visits VALUES(?,?)');
    this.countsStmt=this.db.prepare(`SELECT ${countColumns} FROM entities WHERE world_id=?`);
    this.listWorldsStmt=this.db.prepare(`SELECT w.id,w.name,w.seed,w.version,w.created_at,w.updated_at,w.world_modifiers,
      (SELECT COUNT(*) FROM visits WHERE world_id=w.id) visited FROM worlds w WHERE w.kind='persistent' ORDER BY COALESCE(w.created_at,''),w.id`);
    this.touchWorldStmt=this.db.prepare('UPDATE worlds SET updated_at=? WHERE id=?');
    this.updateWorldStmt=this.db.prepare('UPDATE worlds SET state=? WHERE id=?');
    this.putEntityStmt=this.db.prepare('INSERT INTO entities VALUES(?,?,?,?) ON CONFLICT(world_id,id) DO UPDATE SET chunk_key=excluded.chunk_key,state=excluded.state');
    this.deleteEntityStmt=this.db.prepare('DELETE FROM entities WHERE world_id=? AND id=?');
    this.putChunkStmt=this.db.prepare('INSERT INTO chunks VALUES(?,?,?) ON CONFLICT(world_id,key) DO UPDATE SET state=excluded.state');
    this.updateSessionStmt=this.db.prepare('UPDATE session SET world_id=? WHERE id=1');
    this.entityBatchStmts=new Map();
    this.chunkBatchStmts=new Map();
    this.baselines=new Map();
    this.savedLocation=this.session();
    this.committed=null;
    this.txBaselines=null;
    this.txInvalidated=null;
  }
  get isOpen(){return this.db.isOpen!==false;}
  get isTransaction(){return Boolean(this.db.isTransaction);}
  ensureProfileStorage(){
    this.db.exec(`CREATE TABLE IF NOT EXISTS profile(id INTEGER PRIMARY KEY CHECK(id=1),state TEXT);
      CREATE TABLE IF NOT EXISTS ledger(seq INTEGER PRIMARY KEY AUTOINCREMENT,at TEXT,kind TEXT,rp REAL,salvage REAL,note TEXT);`);
  }
  getProfileState(){
    const row=this.db.prepare('SELECT state FROM profile WHERE id=1').get();
    return row?JSON.parse(row.state):null;
  }
  saveProfileState(state){
    this.db.prepare('INSERT INTO profile VALUES(1,?) ON CONFLICT(id) DO UPDATE SET state=excluded.state').run(JSON.stringify(state));
  }
  worldCount(){return this.db.prepare('SELECT COUNT(*) n FROM worlds').get().n;}
  appendLedger({at,kind,rp,salvage,note}){
    this.db.prepare('INSERT INTO ledger(at,kind,rp,salvage,note) VALUES(?,?,?,?,?)').run(at,kind,rp,salvage,note);
  }
  listLedger(limit=20){
    return this.db.prepare('SELECT seq,at,kind,rp,salvage,note FROM ledger ORDER BY seq DESC LIMIT ?').all(limit);
  }
  listDormantCastRows(worldId){
    return this.db.prepare(`
      SELECT key, state, 0 AS entity FROM chunks
        WHERE world_id = ? AND (instr(state, '"castId":') OR instr(state, '"caster":'))
      UNION ALL
      SELECT chunk_key AS key, state, 1 AS entity FROM entities
        WHERE world_id = ? AND instr(state, '"castId":')`).all(worldId,worldId);
  }
  transaction(fn){
    // A room handoff commits the profile ledger and the world checkpoint together.
    if(this.db.isTransaction)return fn();
    this.db.exec('BEGIN IMMEDIATE');
    const publish=this.committed=[];
    this.txBaselines=new Map();
    this.txInvalidated=new Set();
    let result;
    try{result=fn();this.db.exec('COMMIT');}
    catch(e){if(this.db.isTransaction)this.db.exec('ROLLBACK');throw e;}
    finally{this.committed=null;this.txBaselines=null;this.txInvalidated=null;}
    for(const apply of publish)apply();
    return result;
  }
  createWorld(id,name,seed,kind='persistent',version=GENERATOR_VERSION,worldModifiers=null){
    if(kind==='persistent'&&(typeof id!=='string'||!/^[A-Za-z0-9_-]{1,32}$/.test(id)||/^(T[1-5]|R|ABYSS)$/.test(id)))throw new Error('世界编号须为 1 至 32 位字母、数字、下划线或短横线，试炼和行动编号已保留');
    if(this.world(id))throw new Error(`世界 ${id} 已存在`);if(!String(seed||'').trim())throw new Error('请输入种子');
    if(![GENERATOR_VERSION,GENERATOR_VERSION_V2,GENERATOR_VERSION_V3,GENERATOR_VERSION_V4].includes(version))throw new Error(`不支持的世界生成版本：${version}`);
    const now=new Date().toISOString();
    this.db.prepare('INSERT INTO worlds(id,name,seed,version,state,kind,created_at,updated_at,world_modifiers) VALUES(?,?,?,?,?,?,?,?,?)')
      .run(id,String(name||id).slice(0,30),String(seed).slice(0,64),version,
        kind==='persistent'?JSON.stringify({worldInstanceId:randomUUID()}):'{}',kind,now,now,worldModifiers?JSON.stringify(worldModifiers):null);
  }
  /** 删除一个世界的全部数据（一次性任务实例每次进入前重置）。 */
  resetWorld(id){this.transaction(()=>{
    for(const t of ['entities','chunks','visits','chunk_gen','world_blueprints','skill_removals'])this.db.prepare(`DELETE FROM ${t} WHERE world_id=?`).run(id);
    this.db.prepare('DELETE FROM worlds WHERE id=?').run(id);
    if(this.session()===id){
      this.updateSessionStmt.run(null);
      if(this.committed)this.committed.push(()=>{this.savedLocation=null;});
      else this.savedLocation=undefined;
    }
    this.invalidateBaseline(id);
  });}
  /** 在过门事务内清空旧层的区块与实体，保留本局世界和会话。 */
  clearAbyssRoom(){
    for(const table of ['entities','chunks','visits','chunk_gen'])
      this.db.prepare('DELETE FROM '+table+" WHERE world_id='ABYSS'").run();
    this.invalidateBaseline('ABYSS');
  }
  world(id){const row=this.getWorldStmt.get(id);return row?{...row,state:JSON.parse(row.state),worldModifiers:parseModifiers(row.world_modifiers)}:null;}
  /** 只列出持久世界（试炼与区域行动实例不出现在存档列表里）。 */
  worlds(){return this.listWorldsStmt.all().map(w=>({...w,worldModifiers:parseModifiers(w.world_modifiers),...this.counts(w.id)}));}
  counts(id){const row=(!this.db.isTransaction&&this.baselines.get(id)?.counts)||this.countsStmt.get(id);return{destroyed:row.destroyed||0,beacons:row.beacons||0,kills:row.kills||0};}
  session(){return this.db.prepare('SELECT world_id FROM session WHERE id=1').get().world_id;}
  library(){const row=this.db.prepare('SELECT value FROM metadata WHERE key=?').get('library');return row?JSON.parse(row.value):null;}
  saveLibrary(library){this.db.prepare('INSERT INTO metadata VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run('library',JSON.stringify(library));}
  entity(worldId,id){const row=this.getEntityStmt.get(worldId,id);return row?JSON.parse(row.state):null;}
  /** 按 SQLite 参数限额分批读取实体原始 JSON 字符串，避免全表反序列化。 */
  entityJsonByIds(worldId,ids){
    const result=new Map();if(!ids?.length)return result;
    for(let i=0;i<ids.length;i+=400){
      const batch=ids.slice(i,i+400);let stmt=this.entityBatchStmts.get(batch.length);
      if(!stmt){stmt=this.db.prepare(`SELECT id,state FROM entities WHERE world_id=? AND id IN (${batch.map(()=>'?').join(',')})`);this.entityBatchStmts.set(batch.length,stmt);}
      for(const row of stmt.all(worldId,...batch))result.set(row.id,row.state);
    }
    return result;
  }
  /** 按 SQLite 参数限额分批读取区块原始 JSON 字符串。 */
  chunkJsonByKeys(worldId,keys){
    const result=new Map();if(!keys?.length)return result;
    for(let i=0;i<keys.length;i+=400){
      const batch=keys.slice(i,i+400);let stmt=this.chunkBatchStmts.get(batch.length);
      if(!stmt){stmt=this.db.prepare(`SELECT key,state FROM chunks WHERE world_id=? AND key IN (${batch.map(()=>'?').join(',')})`);this.chunkBatchStmts.set(batch.length,stmt);}
      for(const row of stmt.all(worldId,...batch))result.set(row.key,row.state);
    }
    return result;
  }
  /** 按 SQLite 参数限额分批读取，重复 ID 自动合并。 */
  entitiesByIds(worldId,ids){
    const result=new Map();
    for(const [id,state] of this.entityJsonByIds(worldId,ids))result.set(id,JSON.parse(state));
    return result;
  }
  entities(worldId,key){return this.getEntitiesByChunkStmt.all(worldId,key).map(r=>JSON.parse(r.state));}
  chunk(worldId,key){const r=this.getChunkStmt.get(worldId,key);return r?JSON.parse(r.state):null;}
  getChunkGen(worldId,key){const row=this.getChunkGenStmt.get(worldId,key);return row?{...row}:null;}
  /** 首次生成后冻结；重复加载不能改写已有区块的版本。 */
  setChunkGen(worldId,key,generatorVersion,blueprintRev){this.setChunkGenStmt.run(worldId,key,generatorVersion,blueprintRev);return this.getChunkGen(worldId,key);}
  /** 返回已经绑定生成器与蓝图修订的区块，包括跨区块遗迹预留的部分。 */
  listChunkGens(worldId){
    return this.db.prepare('SELECT key,generator_version,blueprint_rev FROM chunk_gen WHERE world_id=?').all(worldId);
  }
  /** 空快照表示该修订按种子生成；只有尚未拆分修订的老档可从世界行补读基线。 */
  getWorldBlueprint(worldId,rev=null){
    const world=this.getWorldBlueprintStmt.get(worldId);
    if(!world)return null;
    const wanted=rev??world.blueprint_rev;
    const row=this.getBlueprintRevisionStmt.get(worldId,wanted);
    const raw=row ? row.blueprint_json : wanted===1&&world.blueprint_rev===1 ? world.blueprint_json : null;
    return raw==null?null:JSON.parse(raw);
  }
  setWorldBlueprint(worldId,jsonOrRev,maybeRev){
    return typeof jsonOrRev==='number'
      ? this.saveWorldBlueprintRevision(worldId,maybeRev,jsonOrRev)
      : this.saveWorldBlueprintRevision(worldId,jsonOrRev,maybeRev);
  }
  /** 先冻结老档基线，再原子发布新快照和当前指针；新行动可直接从自定义修订一开始。 */
  saveWorldBlueprintRevision(worldId,bp,targetRev=null){
    const value=typeof bp==='string'?JSON.parse(bp):bp;
    const json=value==null?null:JSON.stringify(value);
    return this.transaction(()=>{
      const world=this.getWorldBlueprintStmt.get(worldId);
      if(!world)throw new Error('世界尚未创建');
      const maxChunk=this.db.prepare('SELECT MAX(blueprint_rev) rev FROM chunk_gen WHERE world_id=?').get(worldId).rev;
      const maxSaved=this.db.prepare('SELECT MAX(rev) rev FROM world_blueprints WHERE world_id=?').get(worldId).rev;
      const latest=Math.max(world.blueprint_rev,maxChunk??1,maxSaved??1);
      const next=targetRev??latest+1;
      const fresh=next===1&&world.blueprint_rev===1&&maxSaved===null&&maxChunk===null;
      if(!Number.isSafeInteger(next)||(!fresh&&next<=latest))throw new Error(`蓝图修订号已占用或无效：${next}`);
      if(!fresh&&!this.getBlueprintRevisionStmt.get(worldId,1))
        this.insertBlueprintStmt.run(worldId,1,world.blueprint_rev===1?world.blueprint_json:null);
      this.insertBlueprintStmt.run(worldId,next,json);
      this.db.prepare('UPDATE worlds SET blueprint_rev=?,blueprint_json=? WHERE id=?').run(next,json,worldId);
      return next;
    });
  }
  visit(id,key){return this.visitStmt.run(id,key).changes>0;}
  /** 清理操作与同一事务的检查点按提交顺序发布。 */
  invalidateBaseline(id){
    if(this.txBaselines)this.txBaselines.delete(id);
    if(this.txInvalidated)this.txInvalidated.add(id);
    if(this.committed)this.committed.push(()=>this.baselines.delete(id));
    else this.baselines.delete(id);
  }
  /** 在最新提交的计数基础上加上当前驻留实体尚未保存的变化。 */
  liveCounts(id,entities,counts){
    const baseline=!this.db.isTransaction&&this.baselines.get(id);
    const missing=[];
    for(const e of entities)if(!baseline||!baseline.entities.has(e.id))missing.push(e.id);
    const fetched=missing.length?this.entityJsonByIds(id,missing):null;
    for(const e of entities){
      let before=null;
      if(baseline?.entities.has(e.id))before=baseline.counters.get(e.id)??null;
      else if(fetched?.has(e.id)){
        const raw=fetched.get(e.id);
        before=entityCounter(JSON.parse(raw));
        if(baseline){baseline.entities.set(e.id,raw);baseline.counters.set(e.id,before);}
      }else if(baseline){
        baseline.entities.set(e.id,null);baseline.counters.set(e.id,null);
      }
      const after=entityCounter(e);
      if(before)counts[before]--;
      if(after)counts[after]++;
    }
    // 实时计数也会回填冷行，驻留实体过多时遵守与检查点相同的上限。
    if(baseline&&baseline.entities.size>512)this.pruneBaseline(id);
  }
  /** 记录删除时已存在的世界，重进时才对账该世界的休眠状态。 */
  markSkillRemoval(id){
    this.db.prepare('INSERT OR IGNORE INTO skill_removals SELECT id,? FROM worlds').run(id);
  }
  /** 读取尚未应用到指定世界的库删除记录。 */
  pendingSkillRemovals(worldId){
    return this.db.prepare('SELECT skill_id FROM skill_removals WHERE world_id=?').all(worldId).map(row=>row.skill_id);
  }
  /** 在旧绑定清理提交的同一事务中消费标记。 */
  finishSkillRemoval(worldId,id){
    this.db.prepare('DELETE FROM skill_removals WHERE world_id=? AND skill_id=?').run(worldId,id);
  }
  /** 在冷路径按技能 ID 查找候选行，只回写确有残留的世界、区块和实体。 */
  cleanSkillRows(id,worldId,clean){
    this.transaction(()=>{
      for(const [table,worldKey,rowKey] of [['worlds','id','id'],['chunks','world_id','key'],['entities','world_id','id']]){
        const rows=this.db.prepare(`SELECT ${rowKey} rid,state FROM ${table} WHERE ${worldKey}=? AND instr(state,?)>0`)
          .all(worldId,JSON.stringify(id).slice(1,-1));
        const update=this.db.prepare(`UPDATE ${table} SET state=? WHERE ${worldKey}=? AND ${rowKey}=?`);
        for(const row of rows){
          const value=clean(JSON.parse(row.state),table==='entities');
          const json=JSON.stringify(value);
          if(json===row.state)continue;
          if(value===null)this.db.prepare('DELETE FROM entities WHERE world_id=? AND id=?').run(worldId,row.rid);
          else update.run(json,worldId,row.rid);
          this.invalidateBaseline(worldId);
        }
      }
    });
  }
  /** 仅从摘要与聚合计数初始化基线，不对 entities/chunks 执行全表扫描。 */
  checkpointBaseline(id){
    const world=this.getWorldStmt.get(id);
    const row=this.countsStmt.get(id)||{};
    return {
      worldStateJson:world?.state,
      entities:new Map(),
      chunks:new Map(),
      counts:{destroyed:row.destroyed||0,beacons:row.beacons||0,kills:row.kills||0},
      counters:new Map(),
    };
  }
  /** 只驱逐行级缓存；世界状态摘要与累计计数始终保留。 */
  pruneBaseline(worldId, residentEntityIds=null, residentChunkKeys=null, {maxEntities=512,maxChunks=64}={}) {
    if(this.db.isTransaction)return;
    const base=this.baselines.get(worldId);
    if(!base)return;
    // 先清除已经卸载的行；驻留集本身超限时再从最老的行开始清理。
    const prune=(rows,resident,limit,counters)=>{
      const keep=resident===null||resident instanceof Set?resident:new Set(resident);
      for(const key of rows.keys()){
        if(keep&&!keep.has(key)){rows.delete(key);counters?.delete(key);}
      }
      for(const key of rows.keys()){
        if(rows.size<=limit)break;
        rows.delete(key);
        counters?.delete(key);
      }
    };
    prune(base.entities,residentEntityIds,maxEntities,base.counters);
    prune(base.chunks,residentChunkKeys,maxChunks);
  }
  /** 仅持久化变化行。嵌套检查点通过事务叠加层与定向批量查询比较，提交后再发布到基线。 */
  checkpoint(world,state,entities,chunks,location=world?.id??null,deletedEntityIds=[]){
    const nested=this.db.isTransaction,managed=Boolean(this.committed);
    let old=null,tx=null;
    if(world){
      if(!nested)old=this.baselines.get(world.id)??this.checkpointBaseline(world.id);
      else if(managed){
        tx=this.txBaselines.get(world.id);
        if(!tx){
          const parent=!this.txInvalidated?.has(world.id)?this.baselines.get(world.id):null;
          if(parent)tx={parent,initialWorldJson:parent.worldStateJson,initialCounts:{...parent.counts},worldStateJson:parent.worldStateJson,entities:new Map(),chunks:new Map(),counters:new Map()};
          else{
            const snap=this.checkpointBaseline(world.id);
            tx={parent:null,initialWorldJson:snap.worldStateJson,initialCounts:{...snap.counts},worldStateJson:snap.worldStateJson,entities:new Map(),chunks:new Map(),counters:new Map()};
          }
          // 首次定向读取的旧贡献与当前叠加值分开；无变化检查点也可能是该实体的第一次读取。
          tx.initialCounters=new Map();
          this.txBaselines.set(world.id,tx);
        }
        old=tx;
      }else old=this.checkpointBaseline(world.id);
    }
    const json=world&&JSON.stringify(state), worldChanged=world&&json!==old.worldStateJson;
    const entityRows=[],chunkRows=[],deleteRows=[],fetchedEntList=[],fetchedChkList=[];
    const residentIds=new Set(),residentKeys=new Set();
    let candidateDeletes=[];
    if(world){
      const missingEntityIds=[];
      for(const e of entities){
        if(!residentIds.has(e.id)&&!old.entities.has(e.id)&&!old.parent?.entities.has(e.id))missingEntityIds.push(e.id);
        residentIds.add(e.id);
      }
      candidateDeletes=deletedEntityIds?.length?[...new Set(deletedEntityIds)].filter(id=>!residentIds.has(id)):[];
      for(const id of candidateDeletes){
        if(!old.entities.has(id)&&!old.parent?.entities.has(id))missingEntityIds.push(id);
      }
      const missingChunkKeys=[];
      for(const key of chunks.keys()){
        residentKeys.add(key);
        if(!old.chunks.has(key)&&!old.parent?.chunks.has(key))missingChunkKeys.push(key);
      }
      const fetchedEntities=missingEntityIds.length?this.entityJsonByIds(world.id,missingEntityIds):null;
      for(const id of missingEntityIds){
        const raw=fetchedEntities?.get(id)??null;
        const counter=raw?entityCounter(JSON.parse(raw)):null;
        if(tx&&!tx.initialCounters.has(id))tx.initialCounters.set(id,counter);
        fetchedEntList.push([id,raw,counter]);
      }
      const fetchedChunks=missingChunkKeys.length?this.chunkJsonByKeys(world.id,missingChunkKeys):null;
      for(const key of missingChunkKeys)fetchedChkList.push([key,fetchedChunks?.get(key)??null]);
      const fetchedEntMap=fetchedEntList.length?new Map(fetchedEntList.map(([id,raw])=>[id,raw])):null;
      const fetchedChkMap=fetchedChkList.length?new Map(fetchedChkList):null;
      for(const e of entities){
        const {nav,...durable}=e, value=JSON.stringify(durable);
        if(tx&&!tx.initialCounters.has(e.id)&&tx.parent?.entities.has(e.id))
          tx.initialCounters.set(e.id,tx.parent.counters.get(e.id)??null);
        const prev=old.entities.has(e.id)?old.entities.get(e.id):old.parent?.entities.has(e.id)?old.parent.entities.get(e.id):fetchedEntMap?.get(e.id);
        // 连续嵌套检查点间可能驱逐同一行，记住本次写入前的贡献以便依次发布。
        if(value!==(prev??undefined)){
          const before=tx?.counters.has(e.id)?tx.counters.get(e.id):tx?.initialCounters.get(e.id);
          entityRows.push([e.id,keyAt(e),value,entityCounter(e),before]);
        }
      }
      for(const id of candidateDeletes){
        if(tx&&!tx.initialCounters.has(id)&&tx.parent?.entities.has(id))
          tx.initialCounters.set(id,tx.parent.counters.get(id)??null);
        const prev=old.entities.has(id)?old.entities.get(id):old.parent?.entities.has(id)?old.parent.entities.get(id):fetchedEntMap?.get(id);
        if(prev!=null){
          const before=tx?.counters.has(id)?tx.counters.get(id):tx?.initialCounters.get(id);
          deleteRows.push([id,before]);
        }
      }
      for(const [key,chunkState] of chunks){
        const value=JSON.stringify(chunkState);
        const prev=old.chunks.has(key)?old.chunks.get(key):old.parent?.chunks.has(key)?old.parent.chunks.get(key):fetchedChkMap?.get(key);
        if(value!==(prev??undefined))chunkRows.push([key,value]);
      }
    }
    const locationChanged=location!==((nested||this.savedLocation===undefined)?this.session():this.savedLocation);
    if(!worldChanged&&!entityRows.length&&!deleteRows.length&&!chunkRows.length&&!locationChanged){
      if(world){
        for(const [id,raw,counter] of fetchedEntList){old.entities.set(id,raw);old.counters.set(id,counter);}
        for(const [key,raw] of fetchedChkList)old.chunks.set(key,raw);
        if(!nested){
          this.baselines.set(world.id,old);
          this.pruneBaseline(world.id,residentIds,residentKeys);
        }
      }
      return false;
    }
    this.transaction(()=>{
      if(world)this.touchWorldStmt.run(new Date().toISOString(),world.id);
      if(worldChanged)this.updateWorldStmt.run(json,world.id);
      for(const [id,key,value] of entityRows)this.putEntityStmt.run(world.id,id,key,value);
      for(const [id] of deleteRows)this.deleteEntityStmt.run(world.id,id);
      for(const [key,value] of chunkRows)this.putChunkStmt.run(world.id,key,value);
      if(locationChanged)this.updateSessionStmt.run(location);
      if(this.committed){
        if(world&&nested&&tx){
          tx.worldStateJson=json;
          for(const [id,raw,counter] of fetchedEntList){tx.entities.set(id,raw);tx.counters.set(id,counter);}
          for(const [key,raw] of fetchedChkList)tx.chunks.set(key,raw);
          for(const [id,,value,after] of entityRows){tx.entities.set(id,value);tx.counters.set(id,after);}
          for(const [id] of deleteRows){tx.entities.set(id,null);tx.counters.set(id,null);}
          for(const [key,value] of chunkRows)tx.chunks.set(key,value);
        }
        const preCounts=tx?.initialCounts??old?.counts;
        const preWorldJson=tx?.initialWorldJson??old?.worldStateJson;
        this.committed.push(()=>{
          if(world){
            let base=this.baselines.get(world.id);
            if(!base){
              base=(old&&!tx)?old:{worldStateJson:preWorldJson,entities:new Map(),chunks:new Map(),counts:{...(preCounts||{destroyed:0,beacons:0,kills:0})},counters:new Map()};
            }
            base.worldStateJson=json;
            for(const [id,raw,counter] of fetchedEntList)if(!base.entities.has(id)){base.entities.set(id,raw);base.counters.set(id,counter);}
            for(const [key,raw] of fetchedChkList)if(!base.chunks.has(key))base.chunks.set(key,raw);
            for(const [id,,value,after,txBefore] of entityRows){
              const before=tx?txBefore:base.counters.get(id);
              if(before)base.counts[before]--;
              if(after){base.counts[after]++;base.counters.set(id,after);}else base.counters.set(id,null);
              base.entities.delete(id);
              base.entities.set(id,value);
            }
            for(const [id,txBefore] of deleteRows){
              const before=tx?txBefore:base.counters.get(id);
              if(before)base.counts[before]--;
              base.counters.delete(id);
              base.entities.delete(id);
            }
            for(const [key,value] of chunkRows){
              base.chunks.delete(key);
              base.chunks.set(key,value);
            }
            this.baselines.set(world.id,base);
            this.pruneBaseline(world.id,residentIds,residentKeys);
          }
          this.savedLocation=location;
        });
      }else {
        // 外部直接控制事务时，下一次保存重新读取实际提交的行。
        if(world)this.baselines.delete(world.id);
        this.savedLocation=undefined;
      }
    });
    return true;
  }
  /** 导出与 MemoryStore 完全同构的完整存档快照，供本地模拟无缝迁移恢复。 */
  exportSnapshot(){
    const tableExists=name=>Boolean(this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name));
    const worlds=this.db.prepare('SELECT id,name,seed,version,state,kind,blueprint_json,blueprint_rev,created_at,updated_at,world_modifiers FROM worlds').all().map(w=>[w.id,w]);
    const metadata=this.db.prepare('SELECT key,value FROM metadata').all().map(r=>[r.key,r.value]);
    const profileRow=tableExists('profile')?this.db.prepare('SELECT state FROM profile WHERE id=1').get():null;
    const ledger=tableExists('ledger')?this.db.prepare('SELECT seq,at,kind,rp,salvage,note FROM ledger ORDER BY seq ASC').all():[];
    const nextLedgerSeq=ledger.length?ledger.at(-1).seq+1:1;
    const groupByWorld=(rows,read)=>{
      const map=new Map();
      for(const row of rows){
        let list=map.get(row.world_id);
        if(!list){list=[];map.set(row.world_id,list);}
        list.push(read(row));
      }
      return [...map];
    };
    return {
      version:1,
      worlds,
      metadata,
      sessionWorldId:this.session(),
      profileState:profileRow?profileRow.state:null,
      ledger,
      nextLedgerSeq,
      entities:groupByWorld(this.db.prepare('SELECT world_id,id,chunk_key,state FROM entities').all(),r=>[r.id,{key:r.chunk_key,state:r.state}]),
      chunks:groupByWorld(this.db.prepare('SELECT world_id,key,state FROM chunks').all(),r=>[r.key,r.state]),
      chunkGens:groupByWorld(this.db.prepare('SELECT world_id,key,generator_version,blueprint_rev FROM chunk_gen').all(),r=>[r.key,{generator_version:r.generator_version,blueprint_rev:r.blueprint_rev}]),
      blueprints:groupByWorld(this.db.prepare('SELECT world_id,rev,blueprint_json FROM world_blueprints').all(),r=>[r.rev,r.blueprint_json]),
      visits:groupByWorld(this.db.prepare('SELECT world_id,key FROM visits').all(),r=>[r.key,true]),
      skillRemovals:groupByWorld(this.db.prepare('SELECT world_id,skill_id FROM skill_removals').all(),r=>[r.skill_id,true]),
    };
  }
  /** 尝试回收 WAL；检查点失败时仍释放连接。 */
  close(){
    if(this.db.isOpen===false)return;
    try{
      this.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    }catch(error){
      console.warn('[WorldStore] WAL 检查点失败',this.filename,error);
    }finally{
      this.db.close();
    }
  }
}
