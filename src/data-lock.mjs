import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { closeSync, fstatSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { join, parse, resolve, sep } from 'node:path';

/** 保留盘符根目录，将存档目录转换为无尾部分隔符的绝对路径。 */
export function normalizeDataDir(dir) {
  const absolute = resolve(dir);
  return absolute.length > parse(absolute).root.length && absolute.endsWith(sep) ? absolute.slice(0, -1) : absolute;
}

const waitCell = new Int32Array(new SharedArrayBuffer(4));
const wait = ms => Atomics.wait(waitCell, 0, 0, ms);
const claimPrefix = '.ashwood-server.lock.claim-';

/** 无查询权限也说明 PID 存在；只有明确的 ESRCH 表示可以接管。 */
function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0 || pid > 0x7fffffff) return false;
  try { process.kill(pid, 0); return true; }
  catch (error) {
    if (error.code === 'ESRCH') return false;
    if (error.code === 'EPERM') return true;
    throw error;
  }
}

/** 读取内核的进程创建标识；无查询权限时沿用保守的 PID 存活判定。 */
function processIdentity(pid) {
  try {
    if (process.platform === 'linux') {
      const boot = readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
      const stat = readFileSync('/proc/' + pid + '/stat', 'utf8');
      const ticks = stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19];
      if (boot && /^\d+$/.test(ticks)) return boot + '/' + ticks;
    } else if (process.platform === 'win32') {
      const query = '[Diagnostics.Process]::GetProcessById(' + pid + ').StartTime.ToUniversalTime().Ticks';
      const output = join(tmpdir(), 'ashwood-pid-' + randomUUID());
      const fd = openSync(output,'wx');
      try {
        const result = spawnSync('powershell.exe', ['-NoProfile','-NonInteractive','-Command',query],
          {windowsHide:true, stdio:['ignore',fd,'ignore'], timeout:3000});
        const ticks = readFileSync(output,'utf8').trim();
        if (result.status === 0 && /^\d+$/.test(ticks)) return ticks;
      } finally { closeSync(fd); removeIfPresent(output); }
    } else {
      const result = spawnSync('ps', ['-p',String(pid),'-o','lstart='], {encoding:'utf8', timeout:2000,env:{...process.env,LC_ALL:'C'}});
      if (result.status === 0) return result.stdout.trim() || null;
    }
  } catch { /* 系统可能拒绝读取其它用户的进程信息。 */ }
  return null;
}

let selfIdentity;
function liveOwner(owner) {
  if (!isPidAlive(owner?.pid)) return false;
  if (!owner.processIdentity) {
    // 旧版锁只有建锁时间。系统中同号进程若更晚才启动，就不是原持有者。
    const acquired = Date.parse(owner.startedAt);
    if (!Number.isFinite(acquired)) return true;
    if (process.platform === 'win32') {
      const ticks = owner.pid === process.pid ? selfIdentity : processIdentity(owner.pid);
      return !ticks || Number(BigInt(ticks) / 10000n - 62135596800000n) <= acquired + 1000;
    }
    const started = spawnSync('ps',['-p',String(owner.pid),'-o','lstart='],{encoding:'utf8',timeout:2000,env:{...process.env,LC_ALL:'C'}});
    const time = Date.parse(started.stdout?.trim());
    return !Number.isFinite(time) || time <= acquired + 1000;
  }
  const current = owner.pid === process.pid ? selfIdentity : processIdentity(owner.pid);
  return !current || current === owner.processIdentity;
}

function removeIfPresent(path) {
  try { unlinkSync(path); } catch (error) { if (error.code !== 'ENOENT') throw error; }
}

/** 区分不存在与写入中断的锁，为仍在发布 JSON 的进程留出三个短暂窗口。 */
function readOwner(path, retries = 3) {
  for (let attempt = 0; ; attempt++) {
    try { return JSON.parse(readFileSync(path, 'utf8')) ?? {}; }
    catch (error) {
      if (error.code === 'ENOENT') return null;
      if (!(error instanceof SyntaxError)) throw error;
      if (attempt === retries) return {};
      wait(15);
    }
  }
}

/** 临时声明只串行化建锁与回收。先登记再扫描，避免两名接管者先后删除同一路径的新主人。 */
function hasCompetingClaim(dir, ownName) {
  let busy = false;
  for (const name of readdirSync(dir)) {
    if (name === ownName || !name.startsWith(claimPrefix)) continue;
    const match = /^(\d+)-[0-9a-f-]{36}$/.exec(name.slice(claimPrefix.length));
    if (!match) continue;
    const claim = readOwner(join(dir,name),0);
    if (liveOwner({ ...claim, pid: Number(match[1]) })) busy = true;
    else removeIfPresent(join(dir, name));
  }
  return busy;
}

/** 取得整个存档目录的独占写权限，返回的句柄只能更新或释放本人创建的文件。 */
export function acquireDataDirLock(dir, meta = {}) {
  const saveDirectory = normalizeDataDir(dir);
  mkdirSync(saveDirectory, { recursive: true });
  const path = join(saveDirectory, '.ashwood-server.lock');
  const claimName = claimPrefix + process.pid + '-' + randomUUID();
  const claim = join(saveDirectory, claimName);
  if (selfIdentity === undefined) selfIdentity = processIdentity(process.pid);
  const payload = { pid: process.pid, processIdentity:selfIdentity, port: meta.port ?? null, bind: meta.bind ?? null, saveDirectory, startedAt: new Date().toISOString() };
  let identity;
  function checkOwner(retries) {
    const owner = readOwner(path, retries);
    if (liveOwner(owner)) throw new Error(`存档目录已被占用：pid=${owner.pid}，port=${owner.port ?? '未知'}，saveDirectory=${saveDirectory}`);
    return owner;
  }
  for (let attempt = 0; attempt < 32 && !identity; attempt++) {
    checkOwner(0);
    writeFileSync(claim, JSON.stringify(payload), { flag:'wx' });
    try {
      if (!hasCompetingClaim(saveDirectory, claimName)) {
        let fd;
        try { fd = openSync(path, 'wx'); }
        catch (error) {
          if (error.code !== 'EEXIST') throw error;
          if (checkOwner() !== null) removeIfPresent(path);
          fd = openSync(path, 'wx');
        }
        try {
          writeFileSync(fd, JSON.stringify(payload));
          identity = fstatSync(fd, { bigint: true });
        } finally {
          closeSync(fd);
          if (!identity) removeIfPresent(path);
        }
      }
    } finally { removeIfPresent(claim); }
    if (!identity) wait(10 + Math.random() * 20);
  }
  if (!identity) throw new Error(`存档目录正在被其他进程接管：${saveDirectory}`);

  // Windows 原子替换前需要关闭文件；以文件编号、创建时间和启动记录核对归属。
  function stillOwned() {
    if (!identity) return false;
    const actual = statSync(path, { bigint: true, throwIfNoEntry: false });
    if (!actual || actual.dev !== identity.dev || actual.ino !== identity.ino || actual.birthtimeNs !== identity.birthtimeNs) return false;
    const owner = readOwner(path);
    return owner?.pid === process.pid && owner.startedAt === payload.startedAt;
  }
  // 启动器读取锁的瞬间，Windows 可能暂时拒绝替换或删除，每次重试均重新核对文件。
  function changeOwnedFile(change) {
    for (let attempt = 0; stillOwned(); attempt++) {
      try { change(); return true; }
      catch (error) {
        if (attempt === 3 || !['EPERM', 'EACCES', 'EBUSY'].includes(error.code)) throw error;
        wait(15);
      }
    }
    return false;
  }
  return {
    path, saveDirectory,
    updatePort(actualPort) {
      if (!stillOwned()) throw new Error(`存档目录锁已更换：${saveDirectory}`);
      const temporary = path + '.' + randomUUID();
      let next;
      try {
        writeFileSync(temporary, JSON.stringify({ ...payload, port: actualPort }), { flag: 'wx' });
        next = statSync(temporary, { bigint: true });
        if (!changeOwnedFile(() => renameSync(temporary, path))) throw new Error(`存档目录锁已更换：${saveDirectory}`);
      } finally { removeIfPresent(temporary); }
      identity = next;
    },
    release() {
      changeOwnedFile(() => removeIfPresent(path));
      identity = null;
    },
  };
}
