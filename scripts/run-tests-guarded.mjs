import { spawn, spawnSync } from 'node:child_process';
import { readdirSync, realpathSync, existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const DEFAULT_MEM_LIMIT_MB = 3072;
const ROOT_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/** 从 NODE_OPTIONS 中安全剥离 --test-isolation=none，避免全量测试共享单进程状态与内存。 */
export function sanitizeNodeOptions(rawValue) {
  if (!rawValue) return '';
  const tokens = rawValue.match(/"[^"]*"|'[^']*'|\S+/g) ?? [];
  const kept = [];
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (token === '--test-isolation=none') continue;
    if (token === '--test-isolation' && tokens[i + 1] === 'none') {
      i++;
      continue;
    }
    kept.push(token);
  }
  return kept.join(' ');
}

/** 解析内存上限（MB），默认 3072 MB，支持通过 ASHWOOD_TEST_MEM_LIMIT_MB 覆盖。 */
function resolveMemoryLimitMb() {
  const raw = process.env.ASHWOOD_TEST_MEM_LIMIT_MB;
  if (raw === undefined || raw === '') return DEFAULT_MEM_LIMIT_MB;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0 || !Number.isInteger(parsed)) {
    throw new Error(`ASHWOOD_TEST_MEM_LIMIT_MB 必须是正整数（当前为 ${JSON.stringify(raw)}）`);
  }
  return parsed;
}

/** 将命令行参数按 Windows CommandLineToArgvW 规则转义为单个参数串。 */
function quoteWindowsArg(arg) {
  const value = String(arg);
  if (value.length > 0 && !/[\s"]/.test(value)) return value;
  let result = '"';
  let backslashes = 0;
  for (const ch of value) {
    if (ch === '\\') {
      backslashes++;
    } else if (ch === '"') {
      result += '\\'.repeat(backslashes * 2 + 1) + '"';
      backslashes = 0;
    } else {
      if (backslashes) {
        result += '\\'.repeat(backslashes);
        backslashes = 0;
      }
      result += ch;
    }
  }
  if (backslashes) result += '\\'.repeat(backslashes * 2);
  return result + '"';
}

function testFiles() {
  return readdirSync(join(ROOT_DIR, 'tests'))
    .filter(name => name.endsWith('.test.mjs'))
    .sort()
    .map(name => `tests/${name}`);
}

/** 构造传给 node 子进程的测试参数列表。 */
function buildNodeArgs(cliArgs) {
  if (cliArgs.length === 0) {
    return ['--test', '--test-concurrency=1', ...testFiles()];
  }
  const hasEval = cliArgs.some(arg => arg === '-e' || arg === '--eval');
  const hasTestFlag = cliArgs.includes('--test');
  if (hasEval && !hasTestFlag) return [...cliArgs];
  const prefix = [];
  if (!hasTestFlag) prefix.push('--test');
  if (!cliArgs.some(arg => arg.startsWith('--test-concurrency'))) prefix.push('--test-concurrency=1');
  return [...prefix, ...cliArgs];
}

/** 构造子进程环境变量（已剔除 --test-isolation=none）。 */
function buildChildEnv() {
  const env = { ...process.env };
  const cleaned = sanitizeNodeOptions(env.NODE_OPTIONS);
  if (cleaned) env.NODE_OPTIONS = cleaned;
  else delete env.NODE_OPTIONS;
  return env;
}

/** 在 Windows 下通过 Win32 Job Object 限制整棵测试进程树的 Commit 内存上限；初始化失败时降级为 Toolhelp 进程树看门狗。 */
function buildWindowsGuardScript() {
  return String.raw`
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
[Console]::InputEncoding = [System.Text.Encoding]::UTF8

Add-Type -TypeDefinition @"
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Runtime.InteropServices;

public static class WinJobGuard {
    public const int JobObjectExtendedLimitInformation = 9;
    public const uint JOB_OBJECT_LIMIT_PROCESS_MEMORY = 0x00000100;
    public const uint JOB_OBJECT_LIMIT_JOB_MEMORY = 0x00000200;
    public const uint JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x00002000;
    private const uint TH32CS_SNAPPROCESS = 0x00000002;

    [StructLayout(LayoutKind.Sequential)]
    public struct JOBOBJECT_BASIC_LIMIT_INFORMATION {
        public long PerProcessUserTimeLimit;
        public long PerJobUserTimeLimit;
        public uint LimitFlags;
        public UIntPtr MinimumWorkingSetSize;
        public UIntPtr MaximumWorkingSetSize;
        public uint ActiveProcessLimit;
        public UIntPtr Affinity;
        public uint PriorityClass;
        public uint SchedulingClass;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct IO_COUNTERS {
        public ulong ReadOperationCount;
        public ulong WriteOperationCount;
        public ulong OtherOperationCount;
        public ulong ReadTransferCount;
        public ulong WriteTransferCount;
        public ulong OtherTransferCount;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct JOBOBJECT_EXTENDED_LIMIT_INFORMATION {
        public JOBOBJECT_BASIC_LIMIT_INFORMATION BasicLimitInformation;
        public IO_COUNTERS IoInfo;
        public UIntPtr ProcessMemoryLimit;
        public UIntPtr JobMemoryLimit;
        public UIntPtr PeakProcessMemoryUsed;
        public UIntPtr PeakJobMemoryUsed;
    }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct PROCESSENTRY32W {
        public uint dwSize;
        public uint cntUsage;
        public uint th32ProcessID;
        public IntPtr th32DefaultHeapID;
        public uint th32ModuleID;
        public uint cntThreads;
        public uint th32ParentProcessID;
        public int pcPriClassBase;
        public uint dwFlags;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)]
        public string szExeFile;
    }

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    public static extern IntPtr CreateJobObjectW(IntPtr lpJobAttributes, string lpName);

    [DllImport("kernel32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    public static extern bool SetInformationJobObject(IntPtr hJob, int infoClass, ref JOBOBJECT_EXTENDED_LIMIT_INFORMATION info, int length);

    [DllImport("kernel32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    public static extern bool QueryInformationJobObject(IntPtr hJob, int infoClass, out JOBOBJECT_EXTENDED_LIMIT_INFORMATION info, int length, out int retLen);

    [DllImport("kernel32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    public static extern bool AssignProcessToJobObject(IntPtr hJob, IntPtr hProcess);

    [DllImport("kernel32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    public static extern bool TerminateJobObject(IntPtr hJob, uint uExitCode);

    [DllImport("kernel32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    public static extern bool CloseHandle(IntPtr hObject);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern IntPtr CreateToolhelp32Snapshot(uint dwFlags, uint th32ProcessID);

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool Process32FirstW(IntPtr hSnapshot, ref PROCESSENTRY32W lppe);

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool Process32NextW(IntPtr hSnapshot, ref PROCESSENTRY32W lppe);

    public static List<int> CollectTreePids(int rootPid) {
        var children = new Dictionary<int, List<int>>();
        IntPtr snap = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
        if (snap != IntPtr.Zero && snap != new IntPtr(-1)) {
            try {
                var entry = new PROCESSENTRY32W();
                entry.dwSize = (uint)Marshal.SizeOf(typeof(PROCESSENTRY32W));
                if (Process32FirstW(snap, ref entry)) {
                    do {
                        int pid = (int)entry.th32ProcessID;
                        int ppid = (int)entry.th32ParentProcessID;
                        List<int> list;
                        if (!children.TryGetValue(ppid, out list)) {
                            list = new List<int>();
                            children[ppid] = list;
                        }
                        list.Add(pid);
                    } while (Process32NextW(snap, ref entry));
                }
            } finally {
                CloseHandle(snap);
            }
        }
        var result = new List<int> { rootPid };
        var seen = new HashSet<int> { rootPid };
        for (int i = 0; i < result.Count; i++) {
            List<int> list;
            if (children.TryGetValue(result[i], out list)) {
                foreach (int child in list) {
                    if (seen.Add(child)) result.Add(child);
                }
            }
        }
        return result;
    }

    public static long SumTreePrivateBytes(int rootPid) {
        long total = 0;
        foreach (int pid in CollectTreePids(rootPid)) {
            try {
                using (var p = Process.GetProcessById(pid)) {
                    total += p.PrivateMemorySize64;
                }
            } catch {}
        }
        return total;
    }

    public static IntPtr CreateConfiguredJob(ulong limitBytes, out int win32Error) {
        win32Error = 0;
        IntPtr job = CreateJobObjectW(IntPtr.Zero, null);
        if (job == IntPtr.Zero) {
            win32Error = Marshal.GetLastWin32Error();
            return IntPtr.Zero;
        }
        var info = new JOBOBJECT_EXTENDED_LIMIT_INFORMATION();
        info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_JOB_MEMORY | JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        info.JobMemoryLimit = new UIntPtr(limitBytes);
        int size = Marshal.SizeOf(typeof(JOBOBJECT_EXTENDED_LIMIT_INFORMATION));
        if (!SetInformationJobObject(job, JobObjectExtendedLimitInformation, ref info, size)) {
            win32Error = Marshal.GetLastWin32Error();
            CloseHandle(job);
            return IntPtr.Zero;
        }
        return job;
    }

    public static Process StartProcessInJob(string exe, string args, string cwd, IntPtr job, out bool assigned, out int assignError) {
        assigned = false;
        assignError = 0;
        var psi = new ProcessStartInfo {
            FileName = exe,
            Arguments = args,
            WorkingDirectory = cwd,
            UseShellExecute = false,
            CreateNoWindow = false,
        };
        var proc = Process.Start(psi);
        if (job != IntPtr.Zero && proc != null) {
            assigned = AssignProcessToJobObject(job, proc.Handle);
            if (!assigned) assignError = Marshal.GetLastWin32Error();
        }
        return proc;
    }

    public static bool TryGetJobPeakMemory(IntPtr job, out ulong peakBytes) {
        peakBytes = 0;
        if (job == IntPtr.Zero) return false;
        var info = new JOBOBJECT_EXTENDED_LIMIT_INFORMATION();
        int ret = 0;
        if (!QueryInformationJobObject(job, JobObjectExtendedLimitInformation, out info, Marshal.SizeOf(typeof(JOBOBJECT_EXTENDED_LIMIT_INFORMATION)), out ret)) {
            return false;
        }
        peakBytes = info.PeakJobMemoryUsed.ToUInt64();
        return true;
    }

    public static void KillTree(int rootPid) {
        var pids = CollectTreePids(rootPid);
        for (int i = pids.Count - 1; i >= 0; i--) {
            try {
                using (var p = Process.GetProcessById(pids[i])) {
                    p.Kill();
                }
            } catch {}
        }
    }
}
"@

$exe = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($env:ASHWOOD_GUARD_EXE_B64))
$argsLine = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($env:ASHWOOD_GUARD_ARGS_B64))
$cwd = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($env:ASHWOOD_GUARD_CWD_B64))
$limitBytes = [UInt64]$env:ASHWOOD_GUARD_LIMIT_BYTES
$limitMb = [Math]::Round($limitBytes / 1MB)
Remove-Item Env:ASHWOOD_GUARD_EXE_B64, Env:ASHWOOD_GUARD_ARGS_B64, Env:ASHWOOD_GUARD_CWD_B64, Env:ASHWOOD_GUARD_LIMIT_BYTES, Env:ASHWOOD_GUARD_PS_B64 -ErrorAction SilentlyContinue

$job = [IntPtr]::Zero
$jobActive = $false
$proc = $null
$killedByWatchdog = $false

try {
    $jobErr = 0
    $job = [WinJobGuard]::CreateConfiguredJob($limitBytes, [ref]$jobErr)
    if ($job -eq [IntPtr]::Zero) {
        [Console]::Error.WriteLine("[test-guard] 警告: CreateConfiguredJob 失败 (err=$jobErr)，已降级为 Toolhelp 进程树内存看门狗 (上限 $($limitMb) MB)")
    }

    $assignErr = 0
    $proc = [WinJobGuard]::StartProcessInJob($exe, $argsLine, $cwd, $job, [ref]$jobActive, [ref]$assignErr)
    if ($job -ne [IntPtr]::Zero -and -not $jobActive) {
        [Console]::Error.WriteLine("[test-guard] 警告: AssignProcessToJobObject 失败 (err=$assignErr)，已降级为 Toolhelp 进程树内存看门狗 (上限 $($limitMb) MB)")
    }

    if ($jobActive) {
        while (-not $proc.WaitForExit(200)) {
            $curBytes = [WinJobGuard]::SumTreePrivateBytes($proc.Id)
            if ([UInt64]$curBytes -gt $limitBytes) {
                $killedByWatchdog = $true
                $curMb = [Math]::Round($curBytes / 1MB, 1)
                [Console]::Error.WriteLine("[test-guard] 测试进程树私有内存 ($($curMb) MB) 触及上限 ($($limitMb) MB)，已强制终止。")
                [WinJobGuard]::TerminateJobObject($job, 137) | Out-Null
                break
            }
        }
    } else {
        while (-not $proc.WaitForExit(100)) {
            $curBytes = [WinJobGuard]::SumTreePrivateBytes($proc.Id)
            if ([UInt64]$curBytes -gt $limitBytes) {
                $killedByWatchdog = $true
                $curMb = [Math]::Round($curBytes / 1MB, 1)
                [Console]::Error.WriteLine("[test-guard] 降级看门狗拦截: 测试进程树私有内存 ($($curMb) MB) 超过上限 ($($limitMb) MB)，已强杀。")
                [WinJobGuard]::KillTree($proc.Id)
                break
            }
        }
    }

    $proc.WaitForExit()
    $exitCode = if ($killedByWatchdog) { 137 } else { $proc.ExitCode }

    if ($exitCode -ne 0 -and -not $killedByWatchdog -and $jobActive) {
        [UInt64]$peakBytes = 0
        if ([WinJobGuard]::TryGetJobPeakMemory($job, [ref]$peakBytes) -and $peakBytes -ge ([UInt64]($limitBytes * 0.85))) {
            $peakMb = [Math]::Round($peakBytes / 1MB, 1)
            [Console]::Error.WriteLine("[test-guard] 测试异常退出 (code=$exitCode)，Job 峰值内存 $($peakMb) MB / 上限 $($limitMb) MB。")
        }
    }

    exit $exitCode
} finally {
    if ($job -ne [IntPtr]::Zero) {
        if ($jobActive) {
            try { [WinJobGuard]::TerminateJobObject($job, 1) | Out-Null } catch {}
        }
        [WinJobGuard]::CloseHandle($job) | Out-Null
    }
    if ($null -ne $proc) {
        $proc.Dispose()
    }
}
`;
}

/** 运行受内存护栏保护的测试命令。 */
function runGuarded() {
  const limitMb = resolveMemoryLimitMb();
  const limitBytes = BigInt(limitMb) * 1024n * 1024n;
  const nodeArgs = buildNodeArgs(process.argv.slice(2));
  const env = buildChildEnv();

  if (process.platform === 'win32') {
    // 部分 Windows 环境拒绝 Node 测试器的子进程管道，但允许继承标准输出。
    // 每个文件仍使用独立进程和原内存护栏；任何一个文件失败都会保留退出码。
    const requested = process.argv.slice(2);
    if (requested.every(arg => !arg.startsWith('-') && arg.endsWith('.test.mjs')) &&
        spawnSync(process.execPath,['--version'],{windowsHide:true,env}).error?.code==='EPERM') {
      // 显式文件列表与整库入口共用回退；每个文件仍独立受原内存护栏约束。
      for (const file of requested.length ? requested : testFiles()) {
        const run=spawnSync(process.execPath,[fileURLToPath(import.meta.url),'--test-isolation=none',file],{
          cwd:ROOT_DIR,env,stdio:'inherit',windowsHide:true,
        });
        if (run.error) throw run.error;
        if (run.status!==0) process.exitCode=run.status??1;
      }
      return;
    }
    const argsLine = nodeArgs.map(quoteWindowsArg).join(' ');
    const childEnv = {
      ...env,
      ASHWOOD_GUARD_EXE_B64: Buffer.from(process.execPath, 'utf8').toString('base64'),
      ASHWOOD_GUARD_ARGS_B64: Buffer.from(argsLine, 'utf8').toString('base64'),
      ASHWOOD_GUARD_CWD_B64: Buffer.from(ROOT_DIR, 'utf8').toString('base64'),
      ASHWOOD_GUARD_LIMIT_BYTES: limitBytes.toString(),
      ASHWOOD_GUARD_PS_B64: Buffer.from(buildWindowsGuardScript(), 'utf8').toString('base64'),
    };
    const bootstrap =
      "$ErrorActionPreference='Stop';try{$s=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($env:ASHWOOD_GUARD_PS_B64));&([ScriptBlock]::Create($s))}catch{[Console]::Error.WriteLine($_);exit 1}";
    const ps = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', bootstrap], {
      cwd: ROOT_DIR,
      env: childEnv,
      stdio: ['ignore', 'inherit', 'inherit'],
      windowsHide: true,
    });
    for (const sig of ['SIGINT', 'SIGTERM']) {
      process.on(sig, () => {
        try { ps.kill(); } catch {}
      });
    }
    ps.on('exit', (code, signal) => {
      if (signal) process.exit(1);
      process.exit(code ?? 1);
    });
    return;
  }

  // 非 Windows 平台降级：剔除 --test-isolation=none 后施加 V8 老生代上限保护
  console.error(`[test-guard] 非 Windows 平台，启用降级 V8 内存上限 (${limitMb} MB)。`);
  const child = spawn(process.execPath, [`--max-old-space-size=${limitMb}`, ...nodeArgs], {
    cwd: ROOT_DIR,
    env, detached: true,
    stdio: 'inherit',
  });
  let stopping, timer;
  const groupAlive = signal => {
    if (!child.pid) return false;
    try { process.kill(-child.pid, signal); return true; }
    catch (error) { if (error.code === 'ESRCH') return false; throw error; }
  };
  const stopGroup = signal => {
    if (stopping) return;
    stopping = signal;
    groupAlive(signal);
    timer = setTimeout(() => groupAlive('SIGKILL'), 2000);
  };
  process.on('SIGINT', () => stopGroup('SIGINT'));
  process.on('SIGTERM', () => stopGroup('SIGTERM'));
  child.once('error', error => { console.error(error.message); process.exitCode = 1; });
  child.once('close', async (code, signal) => {
    const interrupted = stopping || signal;
    if (groupAlive(0)) {
      stopGroup('SIGTERM');
      const deadline = Date.now() + 3000;
      while (groupAlive(0) && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 25));
    }
    clearTimeout(timer);
    process.exitCode = interrupted === 'SIGINT' ? 130 : interrupted === 'SIGTERM' ? 143 : code ?? 1;
  });
}

const entry = process.argv[1];
if (entry && existsSync(entry) && realpathSync.native(entry) === realpathSync.native(fileURLToPath(import.meta.url))) runGuarded();
