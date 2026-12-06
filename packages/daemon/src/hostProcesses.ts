// Windows：找出／收掉這份安裝的 session host 程序（CONTRACTS §20.8，事故 6 後續；2026-11-20 Windows 事故）。
// 為什麼要：工作排程器的工作是 `conhost.exe --headless cmd.exe /c run-session-host.cmd`，`schtasks /End` 收不到 cmd
// 底下的 node；更早版本從別的路徑（`current\`、`releases\<版本>\`）跑的 host 還占著 named pipe 時，daemon 一直連到
// 舊的（「回覆格式不對」「協定不相容」），新 host 也開不起來。
// 辨識規則和安裝程式（`scripts/lib/service-processes.mjs` 的 `isSessionHostCommand`）同一套：node 直接跑
// `<安裝根目錄>\…\session-host\dist\main.mjs` 才算，別的 node（claude、hub、daemon、使用者自己的）不動。
// 只讀程序清單（指令列、父程序），結束時用 System32 的 taskkill（連子程序：host 養的 agent 跟著結束，同 Mac 停 host）。
import { execFile } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join, win32 } from 'node:path';
import { windowsPowerShell, withoutPSModulePath } from './processCheck';

/** 程序清單逾時（Windows 冷啟動 PowerShell＋CIM 可能要好幾秒）。 */
export const HOST_LIST_TIMEOUT_MS = 20_000;
/** 結束之後等程序真的不在的上限。 */
export const HOST_KILL_WAIT_MS = 10_000;

/** Windows 的查詢：每行 `pid<tab>父 pid<tab>指令列`，UTF-8（路徑可能有中文）；不用雙引號（命令列跳脫容易壞）。 */
export const WINDOWS_HOST_LIST_ARGS = [
  '-NoProfile',
  '-NonInteractive',
  '-Command',
  '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; Get-CimInstance Win32_Process | ForEach-Object { [string]$_.ProcessId + [char]9 + [string]$_.ParentProcessId + [char]9 + [string]$_.CommandLine }',
];

export interface ProcessEntry {
  pid: number;
  ppid: number;
  command: string;
}

export interface HostProcess {
  pid: number;
  /** 直接子程序數（Windows 上 host 養著的 agent、ConPTY 的 conhost）。大於 0＝可能還有 agent 掛著。 */
  children: number;
}

/** 執行外部指令（測試換成假的）：成功回 stdout；失敗、逾時丟例外。 */
export type RunCommand = (file: string, args: string[], timeoutMs: number) => Promise<string>;

const defaultRun: RunCommand = (file, args, timeoutMs) =>
  new Promise((resolve, reject) => {
    execFile(
      file,
      args,
      {
        encoding: 'utf8',
        timeout: timeoutMs,
        windowsHide: true,
        maxBuffer: 16 * 1024 * 1024,
        // 從 pwsh 7 開出來時帶著它的 PSModulePath，5.1 會載不到內建模組（2026-11-12 Windows CI）。
        env: withoutPSModulePath(process.env),
      },
      (error, stdout) => (error ? reject(error) : resolve(String(stdout ?? ''))),
    );
  });

const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** 和 `scripts/lib/service-processes.mjs` 的 `isSessionHostCommand` 同一套規則（測試會比對兩邊）。 */
export function isSessionHostCommand(
  command: string,
  root: string,
  { windows = process.platform === 'win32' }: { windows?: boolean } = {},
): boolean {
  if (!root) return false;
  const norm = (text: string) => (windows ? text.replaceAll('/', '\\').toLowerCase() : text);
  const sep = windows ? '\\' : '/';
  const base = norm(root).replace(/[\\/]+$/, '');
  if (!base) return false;
  const s = escapeRegExp(sep);
  const pattern = new RegExp(
    `^\\s*"?(?:[^"]*${s})?node(?:\\.exe)?"?\\s+"?${escapeRegExp(base + sep)}(?:[^"]*${s})?session-host${s}dist${s}main\\.mjs(?:"|\\s|$)`,
  );
  return pattern.test(norm(String(command ?? '')));
}

/** `pid<tab>ppid<tab>指令列`（Windows）或 ps 的 `  pid  ppid 指令列` 一行一筆。 */
export function parseProcessTable(text: string): ProcessEntry[] {
  const list: ProcessEntry[] = [];
  for (const line of String(text ?? '').split(/\r?\n/)) {
    const match = /^\s*(\d+)[\t ]+(\d+)(?:[\t ](.*))?$/.exec(line);
    if (!match) continue;
    const pid = Number(match[1]);
    if (pid > 0) list.push({ pid, ppid: Number(match[2]), command: (match[3] ?? '').trim() });
  }
  return list;
}

/** 這份安裝的 session host 程序與各自的子程序數（不含自己）。 */
export function sessionHostsIn(
  list: readonly ProcessEntry[],
  root: string,
  { windows = process.platform === 'win32', self = process.pid } = {},
): HostProcess[] {
  return list
    .filter(({ pid, command }) => pid !== self && isSessionHostCommand(command, root, { windows }))
    .map(({ pid }) => ({ pid, children: list.filter((p) => p.ppid === pid).length }));
}

export interface HostProcessControl {
  /** 這份安裝所有的 session host 程序（不限從哪個路徑跑）；查不了回 null。 */
  find(): Promise<HostProcess[] | null>;
  /** 結束這些 host（連子程序），等它們真的不在；回傳還活著的 pid（空陣列＝都停了）。 */
  kill(pids: readonly number[]): Promise<number[]>;
}

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
};

/**
 * 真的實作。Windows：PowerShell `Get-CimInstance Win32_Process` 讀指令列與父程序、System32 的 `taskkill /T /F`；
 * 其他平台（只給測試）：`ps` 與 SIGKILL。
 */
export function hostProcessControl(
  root: string,
  {
    platform = process.platform,
    run = defaultRun,
    env = process.env,
    isAlive = alive,
    waitMs = HOST_KILL_WAIT_MS,
  }: {
    platform?: NodeJS.Platform;
    run?: RunCommand;
    env?: NodeJS.ProcessEnv;
    isAlive?: (pid: number) => boolean;
    waitMs?: number;
  } = {},
): HostProcessControl {
  const windows = platform === 'win32';
  const taskkill = win32.join(
    env.SystemRoot || env.windir || 'C:\\Windows',
    'System32',
    'taskkill.exe',
  );
  return {
    async find() {
      try {
        const out = windows
          ? await run(windowsPowerShell(env), WINDOWS_HOST_LIST_ARGS, HOST_LIST_TIMEOUT_MS)
          : await run('ps', ['-axww', '-o', 'pid=,ppid=,args='], HOST_LIST_TIMEOUT_MS);
        return sessionHostsIn(parseProcessTable(out), root, { windows });
      } catch {
        return null;
      }
    },
    async kill(pids) {
      for (const pid of pids) {
        if (!isAlive(pid)) continue;
        if (windows) {
          // /T：host 養的 agent（子程序）一起；/F：node 在 Windows 沒有可以好好收尾的訊號。
          await run(taskkill, ['/PID', String(pid), '/T', '/F'], 15_000).catch(() => '');
        }
        try {
          process.kill(pid, 'SIGKILL');
        } catch {
          // 已經不在
        }
      }
      const deadline = Date.now() + waitMs;
      for (;;) {
        const left = pids.filter(isAlive);
        if (left.length === 0 || Date.now() > deadline) return left;
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    },
  };
}

// ── daemon 自動收掉不能用的 host 的節流（不能變成反覆重啟的迴圈）───────────

/** 兩次自動收掉之間至少隔多久。 */
export const HOST_CLEANUP_MIN_INTERVAL_MS = 10 * 60_000;
/** 24 小時內最多自動收掉幾次（daemon 重啟也算，記在檔案裡）。 */
export const HOST_CLEANUP_MAX_PER_DAY = 3;
const DAY_MS = 24 * 60 * 60_000;
/** `<dataDir>/session-host-cleanup.json`：最近幾次自動收掉的時間（毫秒）。不含其他資訊。 */
export const HOST_CLEANUP_FILE = 'session-host-cleanup.json';

export function readCleanupHistory(dataDir: string, now = Date.now()): number[] {
  try {
    const raw = JSON.parse(readFileSync(join(dataDir, HOST_CLEANUP_FILE), 'utf8')) as unknown;
    const list = Array.isArray((raw as { at?: unknown })?.at) ? (raw as { at: unknown[] }).at : [];
    return list.filter((t): t is number => typeof t === 'number' && t > now - DAY_MS && t <= now);
  } catch {
    return [];
  }
}

/** 這次能不能自動收掉；不能的話回原因（寫 log 用）。 */
export function cleanupBlockedBy(history: readonly number[], now = Date.now()): string | null {
  const recent = history.filter((t) => t > now - DAY_MS);
  const last = Math.max(0, ...recent);
  if (last > now - HOST_CLEANUP_MIN_INTERVAL_MS) {
    return `上次自動收掉 session host 才 ${Math.round((now - last) / 1000)} 秒前（至少隔 ${HOST_CLEANUP_MIN_INTERVAL_MS / 60_000} 分鐘）`;
  }
  if (recent.length >= HOST_CLEANUP_MAX_PER_DAY) {
    return `24 小時內已經自動收掉 ${recent.length} 次（上限 ${HOST_CLEANUP_MAX_PER_DAY} 次）`;
  }
  return null;
}

export function recordCleanup(dataDir: string, now = Date.now()): void {
  const at = [...readCleanupHistory(dataDir, now), now];
  writeFileSync(join(dataDir, HOST_CLEANUP_FILE), `${JSON.stringify({ at })}\n`, { mode: 0o600 });
}
