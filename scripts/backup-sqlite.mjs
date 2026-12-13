import { DatabaseSync } from 'node:sqlite';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';

const snapshotName = /^backup-\d{8}-\d{6}(?:-\d+)?$/;
function snapshots(outDir) {
  return readdirSync(outDir, { withFileTypes: true })
    .filter(entry => entry.isDirectory() && snapshotName.test(entry.name))
    .map(entry => entry.name).sort((a, b) => a.localeCompare(b, 'en', { numeric: true }));
}

export function runBackup({ dataDir, outDir, keep = 7, warnMb = 512, now = new Date() }) {
  if (!Number.isInteger(keep) || keep < 1) throw new Error('--keep 需要正整数');
  if (!Number.isFinite(warnMb) || warnMb < 0) throw new Error('--warn-mb 需要非负数');
  if (!statSync(dataDir).isDirectory()) throw new Error('存档目录不存在');
  const timestamp = now.toISOString().slice(0, 19).replace(/[-:]/g, '').replace('T', '-');
  const prefix = `backup-${timestamp}`;
  mkdirSync(outDir, { recursive: true });
  const staging = mkdtempSync(join(outDir, '.pending-'));
  const backedUpFiles = [];
  let fileCount = 0, totalBytes = 0, snapshotDir;

  function backupDatabase(relative) {
    const dest = resolve(staging, relative);
    mkdirSync(dirname(dest), { recursive: true });
    const db = new DatabaseSync(join(dataDir, relative), { readOnly: true, timeout: 5000 });
    try { db.exec(`VACUUM INTO '${dest.replaceAll("'", "''")}'`); }
    finally { db.close(); }
    backedUpFiles.push(relative);
  }

  function playerFiles(directory, includeSessionDirs) {
    for (const entry of readdirSync(join(dataDir, directory), { withFileTypes: true })) {
      const relative = join(directory, entry.name);
      if (entry.isDirectory() && includeSessionDirs && /^[a-f\d]{32}$/.test(entry.name)) {
        playerFiles(relative, false);
      } else if (entry.isFile() && /\.sqlite(?:-wal|-shm)?$/.test(entry.name)) {
        const stat = statSync(join(dataDir, relative), { throwIfNoEntry: false });
        if (!stat) continue; // WAL 辅助文件可由正在运行的 SQLite 回收。
        fileCount++;
        totalBytes += stat.size;
        if (entry.name.endsWith('.sqlite')) backupDatabase(relative);
      }
    }
  }

  try {
    if (existsSync(join(dataDir, 'worlds.sqlite'))) backupDatabase('worlds.sqlite');
    if (existsSync(join(dataDir, 'players'))) playerFiles('players', true);
    if (existsSync(join(dataDir, 'sessions.json'))) {
      copyFileSync(join(dataDir, 'sessions.json'), join(staging, 'sessions.json'));
      backedUpFiles.push('sessions.json');
    }
    const latest = snapshots(outDir).filter(name => name.startsWith(prefix)).at(-1);
    let suffix = latest ? Number(latest.split('-')[3] || 0) + 1 : 0;
    for (;;) {
      snapshotDir = resolve(outDir, suffix ? `${prefix}-${suffix}` : prefix);
      try { renameSync(staging, snapshotDir); break; }
      catch (error) { if (!existsSync(snapshotDir)) throw error; suffix++; }
    }
  } finally { rmSync(staging, { recursive: true, force: true }); }

  const removedBackups = snapshots(outDir).slice(0, -keep).map(name => resolve(outDir, name));
  for (const directory of removedBackups) rmSync(directory, { recursive: true, force: true });
  const totalMB = totalBytes / (1024 * 1024);
  return { snapshotDir, backedUpFiles, removedBackups, playersStats: { fileCount, totalBytes, totalMB, warnMb, warning: totalMB > warnMb } };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { values } = parseArgs({ options: {
    'data-dir': { type: 'string', default: process.env.ASHWOOD_DATA_DIR || 'data' },
    'out-dir': { type: 'string' }, keep: { type: 'string', default: '7' },
    'warn-mb': { type: 'string', default: '512' }, json: { type: 'boolean' },
  } });
  const dataDir = values['data-dir'];
  const result = runBackup({ dataDir, outDir: values['out-dir'] || join(dataDir, 'backups'), keep: Number(values.keep), warnMb: Number(values['warn-mb']) });
  if (values.json) console.log(JSON.stringify(result));
  else {
    console.log(`已备份 ${result.backedUpFiles.length} 个文件至 ${result.snapshotDir}`);
    if (result.playersStats.warning) console.warn(`玩家数据库已超过 ${result.playersStats.warnMb} MB`);
  }
}
