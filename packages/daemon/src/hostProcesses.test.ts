// 找出／收掉這份安裝的 session host 程序（hostProcesses.ts，CONTRACTS §20.8 事故 6 後續）。
// 最後一則真的開 node 程序：Windows CI 上走真的 PowerShell（Get-CimInstance）與 taskkill，Mac／Linux 走 ps。
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  cleanupBlockedBy,
  HOST_CLEANUP_MAX_PER_DAY,
  HOST_CLEANUP_MIN_INTERVAL_MS,
  hostProcessControl,
  isSessionHostCommand,
  parseProcessTable,
  readCleanupHistory,
  recordCleanup,
  sessionHostsIn,
  WINDOWS_HOST_LIST_ARGS,
} from './hostProcesses';
import { windowsPowerShell } from './processCheck';

const ROOT = 'C:\\Users\\王 小明\\AppData\\Local\\agent-board';
const NODE = '"C:\\Program Files\\nodejs\\node.exe"';

/** 該算與不該算的指令列（Windows）。 */
const WINDOWS_CASES: [string, boolean][] = [
  [`${NODE} "${ROOT}\\session-host\\dist\\main.mjs"`, true],
  // 更早版本從舊路徑跑的（事故的主角）
  [`${NODE} "${ROOT}\\current\\session-host\\dist\\main.mjs"`, true],
  [`${NODE} "${ROOT}\\releases\\0.1.9\\session-host\\dist\\main.mjs"`, true],
  [`node ${ROOT.toLowerCase().replaceAll('\\', '/')}/app/session-host/dist/main.mjs`, true],
  [`"C:\\nvm\\node.EXE"  "${ROOT}\\session-host\\dist\\main.mjs" --flag`, true],
  // 不算：不是 node、不在安裝根目錄、暫存資料夾、別的入口、別的參數位置
  [`conhost.exe --headless cmd.exe /c "${ROOT}\\services\\run-session-host.cmd"`, false],
  [`cmd.exe /c "${ROOT}\\services\\run-session-host.cmd"`, false],
  [`${NODE} "${ROOT}\\session-host.new\\dist\\main.mjs"`, false],
  [`${NODE} "${ROOT}\\current\\daemon\\dist\\index.mjs"`, false],
  [`${NODE} "C:\\work\\agent-board\\packages\\session-host\\dist\\main.mjs"`, false],
  [`${NODE} "${ROOT}-dev\\session-host\\dist\\main.mjs"`, false],
  [`${NODE} "${ROOT}\\scripts\\updater.mjs" "${ROOT}\\session-host\\dist\\main.mjs"`, false],
  [`"C:\\Users\\x\\claude.exe" "${ROOT}\\session-host\\dist\\main.mjs"`, false],
  [`${NODE} "${ROOT}\\session-host\\dist\\main.mjs.bak"`, false],
  ['', false],
];

describe('isSessionHostCommand', () => {
  it('Windows：只認 node 直接跑安裝根目錄底下任何一份 session-host\\dist\\main.mjs；不分大小寫與斜線', () => {
    for (const [command, expected] of WINDOWS_CASES) {
      expect([command, isSessionHostCommand(command, ROOT, { windows: true })]).toEqual([
        command,
        expected,
      ]);
    }
    // 根目錄結尾有斜線也一樣；沒有根目錄一律不算。
    expect(isSessionHostCommand(WINDOWS_CASES[0]![0], `${ROOT}\\`, { windows: true })).toBe(true);
    expect(isSessionHostCommand(WINDOWS_CASES[0]![0], '', { windows: true })).toBe(false);
  });

  it('Mac／Linux（ps 的輸出沒有引號）：分大小寫', () => {
    const root = '/home/a b/.local/share/agent-board';
    expect(
      isSessionHostCommand(`/usr/bin/node ${root}/session-host/dist/main.mjs`, root, {
        windows: false,
      }),
    ).toBe(true);
    expect(
      isSessionHostCommand(`/usr/bin/node ${root.toUpperCase()}/session-host/dist/main.mjs`, root, {
        windows: false,
      }),
    ).toBe(false);
  });

  it('和安裝程式（scripts/lib/service-processes.mjs）是同一套規則', async () => {
    const url = new URL('../../../scripts/lib/service-processes.mjs', import.meta.url).href;
    const lib = (await import(url)) as {
      isSessionHostCommand: (c: string, r: string, o: { windows: boolean }) => boolean;
    };
    for (const [command] of WINDOWS_CASES) {
      expect(lib.isSessionHostCommand(command, ROOT, { windows: true })).toBe(
        isSessionHostCommand(command, ROOT, { windows: true }),
      );
    }
  });
});

describe('程序清單', () => {
  it('解析 PowerShell（tab）與 ps 的輸出；算出每個 host 的子程序數；不含自己', () => {
    const list = parseProcessTable(
      [
        `100\t50\t${NODE} "${ROOT}\\session-host\\dist\\main.mjs"`,
        `101\t100\t"C:\\Users\\x\\.local\\bin\\claude.exe" --resume abc`,
        `102\t100\tC:\\Windows\\System32\\conhost.exe 0x4`,
        `200\t60\t${NODE} "${ROOT}\\releases\\0.1.9\\session-host\\dist\\main.mjs"`,
        `300\t1\t${NODE} "${ROOT}\\current\\daemon\\dist\\index.mjs"`,
        '4\t0\t',
        '',
      ].join('\r\n'),
    );
    expect(list).toHaveLength(6);
    expect(list.at(-1)).toEqual({ pid: 4, ppid: 0, command: '' });
    expect(sessionHostsIn(list, ROOT, { windows: true, self: 1 })).toEqual([
      { pid: 100, children: 2 },
      { pid: 200, children: 0 },
    ]);
    expect(sessionHostsIn(list, ROOT, { windows: true, self: 200 })).toEqual([
      { pid: 100, children: 2 },
    ]);
    expect(parseProcessTable('  301     1 /usr/bin/node /a/b.mjs\n')).toEqual([
      { pid: 301, ppid: 1, command: '/usr/bin/node /a/b.mjs' },
    ]);
  });

  it('Windows：絕對路徑的 powershell.exe（不帶 PSModulePath 由 run 處理）、CIM、不用雙引號；結束用 System32 的 taskkill /T /F', async () => {
    const calls: { file: string; args: string[] }[] = [];
    const living = new Set([100]);
    const env = { SystemRoot: 'C:\\Windows' };
    const control = hostProcessControl(ROOT, {
      platform: 'win32',
      env,
      run: async (file, args) => {
        calls.push({ file, args });
        if (file.endsWith('taskkill.exe')) living.delete(Number(args[1]));
        return `100\t50\t${NODE} "${ROOT}\\session-host\\dist\\main.mjs"\r\n`;
      },
      isAlive: (pid) => living.has(pid),
      waitMs: 200,
    });
    expect(await control.find()).toEqual([{ pid: 100, children: 0 }]);
    expect(calls[0]).toEqual({ file: windowsPowerShell(env), args: WINDOWS_HOST_LIST_ARGS });
    expect(WINDOWS_HOST_LIST_ARGS.at(-1)).toMatch(/Get-CimInstance Win32_Process/);
    expect(WINDOWS_HOST_LIST_ARGS.at(-1)).not.toMatch(/"/);
    expect(await control.kill([100])).toEqual([]);
    expect(calls[1]).toEqual({
      file: 'C:\\Windows\\System32\\taskkill.exe',
      args: ['/PID', '100', '/T', '/F'],
    });
    // 查不了回 null；結束不了回傳還活著的。
    const broken = hostProcessControl(ROOT, {
      platform: 'win32',
      env,
      run: async () => {
        throw new Error('powershell 不在');
      },
      isAlive: () => true,
      waitMs: 100,
    });
    expect(await broken.find()).toBeNull();
    expect(await broken.kill([7])).toEqual([7]);
  });
});

describe('自動收掉的節流', () => {
  it('兩次至少隔 10 分鐘、24 小時最多 3 次；紀錄寫在資料夾、超過一天的丟掉', () => {
    const now = Date.now();
    expect(cleanupBlockedBy([], now)).toBeNull();
    expect(cleanupBlockedBy([now - 60_000], now)).toMatch(/至少隔/);
    expect(cleanupBlockedBy([now - HOST_CLEANUP_MIN_INTERVAL_MS - 1], now)).toBeNull();
    const hours = (n: number) => now - n * 60 * 60_000;
    expect(cleanupBlockedBy([hours(3), hours(2), hours(1)], now)).toMatch(
      new RegExp(`上限 ${HOST_CLEANUP_MAX_PER_DAY}`),
    );
    expect(cleanupBlockedBy([hours(30), hours(2), hours(1)], now)).toBeNull();
    const dir = mkdtempSync(join(realpathSync(tmpdir()), 'ab-host-cleanup-'));
    try {
      expect(readCleanupHistory(dir, now)).toEqual([]);
      writeFileSync(join(dir, 'session-host-cleanup.json'), JSON.stringify({ at: [hours(30)] }));
      recordCleanup(dir, now);
      expect(readCleanupHistory(dir, now)).toEqual([now]);
      writeFileSync(join(dir, 'session-host-cleanup.json'), '不是 JSON');
      expect(readCleanupHistory(dir, now)).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('真的程序', () => {
  it('找到安裝根目錄底下舊路徑跑的「session host」並結束它；別的 node 不動', async () => {
    const root = mkdtempSync(join(realpathSync(tmpdir()), 'ab-host-procs-'));
    const children: number[] = [];
    try {
      const write = (rel: string[]) => {
        const file = join(root, ...rel);
        mkdirSync(join(file, '..'), { recursive: true });
        writeFileSync(file, 'setInterval(() => {}, 1000);\n');
        return file;
      };
      const oldHost = write(['releases', '0.1.9', 'session-host', 'dist', 'main.mjs']);
      const other = write(['current', 'daemon', 'dist', 'index.mjs']);
      for (const file of [oldHost, other]) {
        const child = spawn(process.execPath, [file], { stdio: 'ignore' });
        children.push(child.pid!);
      }
      const control = hostProcessControl(root);
      let found: { pid: number }[] | null = [];
      const deadline = Date.now() + 15_000;
      while (Date.now() < deadline) {
        found = await control.find();
        if (found && found.length > 0) break;
        await new Promise((resolve) => setTimeout(resolve, 200));
      }
      expect(found?.map((h) => h.pid)).toEqual([children[0]]);
      expect(await control.kill([children[0]!])).toEqual([]);
      // 別的 node 還在。
      expect(() => process.kill(children[1]!, 0)).not.toThrow();
    } finally {
      for (const pid of children) {
        try {
          process.kill(pid, 'SIGKILL');
        } catch {
          // 已經不在
        }
      }
      rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  }, 40_000);
});
