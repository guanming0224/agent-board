// 連不上 session host 時把它拉起來（CONTRACTS §20.2）：它是另一個服務，不是 daemon 的子程序
// （launchd 停 daemon 會殺掉整個程序群組，agent 要活下來就不能掛在 daemon 底下）。
import { execFile } from 'node:child_process';
import { errorMessage, log } from './log';

const LAUNCH_TIMEOUT_MS = 5_000;

/** 服務管理程式的指令（純函式，方便測試）。不認得的平台回 null。 */
export function launchCommand(
  service: string,
  platform: NodeJS.Platform = process.platform,
  uid: number | null = typeof process.getuid === 'function' ? process.getuid() : null,
): { command: string; args: string[] } | null {
  if (platform === 'darwin' && uid !== null) {
    return { command: 'launchctl', args: ['kickstart', `gui/${uid}/${service}`] };
  }
  if (platform === 'linux') return { command: 'systemctl', args: ['--user', 'start', service] };
  if (platform === 'win32') return { command: 'schtasks', args: ['/Run', '/TN', service] };
  return null;
}

/** 叫服務管理程式啟動 session host；回傳指令有沒有成功（不代表 host 已經能連）。 */
export function launchSessionHost(service: string): Promise<boolean> {
  const launch = launchCommand(service);
  if (!launch) return Promise.resolve(false);
  return new Promise((resolve) => {
    execFile(launch.command, launch.args, { timeout: LAUNCH_TIMEOUT_MS }, (error) => {
      if (error) log.warn(`無法啟動 session host（${service}）：${errorMessage(error)}`);
      resolve(!error);
    });
  });
}

/**
 * Windows：結束工作排程器的工作（`schtasks /End`）。只用在「收掉 host 的 node 之後 /Run 沒起來」時再試一次：
 * 工作設定 IgnoreNew，工作排程器以為上一次還在跑時會默默略過 /Run（同安裝程式，CONTRACTS §20.7）。
 * 不是 Windows 回 false、什麼都不做。
 */
export function endSessionHostTask(
  service: string,
  platform: NodeJS.Platform = process.platform,
): Promise<boolean> {
  if (platform !== 'win32' || !/^[\w.-]+$/.test(service)) return Promise.resolve(false);
  return new Promise((resolve) => {
    execFile(
      'schtasks',
      ['/End', '/TN', service],
      { timeout: LAUNCH_TIMEOUT_MS, windowsHide: true },
      (error) => resolve(!error),
    );
  });
}

/**
 * 重啟 session host 的指令（機器面板「重啟 session host」，CONTRACTS §20.8）。host 會先把養著的 agent 全部結束
 * （送 shutdown 給 daemon），再由服務管理程式重開。這裡只有 macOS（launchctl kickstart -k）與 Linux（systemctl restart）：
 * Windows 的 schtasks /End 收不到 cmd 底下的 node（事故 6），改由 daemon 找出 host 的 node 程序結束後 /Run
 * （`hostProcesses.ts`、`Daemon.restartHostByProcesses`）。不支援回 null。
 */
export function restartCommand(
  service: string,
  platform: NodeJS.Platform = process.platform,
  uid: number | null = typeof process.getuid === 'function' ? process.getuid() : null,
): { command: string; args: string[] } | null {
  // 服務名稱會拼進參數：只收 [\w.-]+（審查 N7）。
  if (!/^[\w.-]+$/.test(service)) return null;
  if (platform === 'darwin' && uid !== null) {
    return { command: 'launchctl', args: ['kickstart', '-k', `gui/${uid}/${service}`] };
  }
  if (platform === 'linux') return { command: 'systemctl', args: ['--user', 'restart', service] };
  return null;
}

/** 叫服務管理程式重啟 session host；回傳指令有沒有成功。 */
export function restartSessionHost(service: string): Promise<boolean> {
  const restart = restartCommand(service);
  if (!restart) return Promise.resolve(false);
  return new Promise((resolve) => {
    // host 結束 agent 最多要 4 秒左右，kickstart -k 會等它結束：時限放寬。
    execFile(restart.command, restart.args, { timeout: 30_000 }, (error) => {
      if (error) log.warn(`無法重啟 session host（${service}）：${errorMessage(error)}`);
      resolve(!error);
    });
  });
}
