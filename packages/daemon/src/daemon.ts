// 把 PTY、hub 連線、hook socket、approval、資源與用量接在一起。狀態機與 hook 安裝由外部注入。
import { randomUUID } from 'node:crypto';
import { accessSync, constants, rmSync, statSync, writeFileSync } from 'node:fs';
import { realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, delimiter, dirname, extname, join, resolve, sep } from 'node:path';
import {
  agentOf,
  CODEX_PERMISSION_WAIT_MS,
  DEFAULT_DANGER_RULES,
  DEFAULT_STUCK_MINUTES,
  HOOK_COMMAND,
  HOOK_ENV,
  MachineOs,
  DAEMON_FEATURES,
  platformKey,
  PROTOCOL_VERSION,
  type AgentBoardTool,
  type AgentKind,
  type CodexMcpServer,
  type DaemonAlertCode,
  type DaemonToHub,
  type Approval,
  type HookRequest,
  type HostSessionInfo,
  type HookPayload,
  type HubToDaemon,
  type McpRequest,
  type MachineCapabilities,
  type SessionHostState,
  type SessionRuntime,
  type SessionSpec,
} from '@agent-board/protocol';
import {
  ensurePrivateDir,
  HostConnectError,
  hostEndpoint,
  probeHost,
  SessionHostClient,
} from '@agent-board/session-host';
import { acquireDaemonLock, type DaemonLock } from './daemonLock';
import { SelfUpdater, writeDaemonStatus } from './selfUpdate';
import { APP_VERSION } from './version';
import { ApprovalManager } from './approvals';
import {
  buildCodexArgs,
  codexHome,
  codexHookOutput,
  codexProjectHookFiles,
  codexThreadIds,
} from './codex';
import type { DaemonConfig } from './config';
import { DeepSearcher } from './deepSearch';
import { listDirectory, makeDirectory } from './fsList';
import { gitInitFolder, isInside } from './gitInit';
import { hookSettingsLockKey, withFileLock } from './fileLock';
import { downMarkerPath, HookServer, type HookOutput } from './hookServer';
import { attachTimeoutFor, HostPtyBackend } from './hostPty';
import { agentsStillRunning, agentStillRunning } from './processCheck';
import {
  cleanupBlockedBy,
  hostProcessControl,
  readCleanupHistory,
  recordCleanup,
  type HostProcess,
  type HostProcessControl,
} from './hostProcesses';
import { HubClient } from './hubClient';
import { errorMessage, log } from './log';
import {
  clearMcpDir,
  enabledTools,
  readMcpSecret,
  repointMcpConfig,
  removeMcpFiles,
  toolFullName,
  secretMatches,
  writeMcpFiles,
  type McpLaunch,
} from './mcpFiles';
import {
  probeCapabilities,
  probeClaudeFlags,
  probeClaudeVersion,
  loadCodexModelsCache,
  refreshCodexCapabilities,
  saveCodexModelsCache,
  ResourceMonitor,
  type ResourceMonitorOptions,
} from './resources';
import { localPtyBackend, type PtyBackend } from './pty';
import { buildClaudeArgs, ManagedSession } from './session';
import { InputHealthMonitor } from './inputHealth';
import {
  endSessionHostTask,
  launchSessionHost,
  restartCommand,
  restartSessionHost,
} from './sessionHostLauncher';
import {
  pruneSnapshots,
  readSnapshot,
  removeSnapshot,
  writeSnapshot,
  type SessionSnapshotInput,
  type SnapshotApproval,
} from './sessionState';
import { claudeConfigFor, findTranscriptFiles, inspectSession, purgeSession } from './sessionFiles';
import type { CreateStatusTracker } from './status/types';
import { SessionStore, type PersistedSession } from './store';
import { readTranscript } from './transcript';
import { UploadStore } from './uploads';
import { dayFormatter, scanCodexUsage, scanUsage } from './usage';
import {
  historyDelta,
  newHistorySendState,
  USAGE_HISTORY_CACHE_FILE,
  UsageHistoryScanner,
  type HistorySendState,
  type UsageHistoryScan,
} from './usageHistory';
import { ReviewRunner } from './review';
import {
  createWorktree,
  currentBranch,
  findLinkedWorktree,
  removeWorktree,
  repoInfo,
  type WorktreeInfo,
} from './worktree';

/** git init 成功後多久再補掃一次 session（§24 N7）。 */
const GIT_INIT_RESCAN_MS = 2_000;

const USAGE_INTERVAL_MS = 15 * 60_000;
/** 多久看一次 claude 版本有沒有變（自動更新）；變了才重跑 `claude --help`（§26.10）。 */
const CLAUDE_FLAGS_REFRESH_MS = 10 * 60_000;
/** 清過期上傳檔的間隔（§29）。 */
const UPLOAD_SWEEP_MS = 6 * 60 * 60_000;
/** 讀上傳檔直接放行（§29.4）：PermissionRequest 回 allow，Claude Code 畫面顯示「Allowed by PermissionRequest hook」。 */
const UPLOAD_READ_ALLOW: HookOutput = {
  hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'allow' } },
};

function readFilePath(payload: HookPayload): unknown {
  const input = payload.tool_input;
  return typeof input === 'object' && input !== null && !Array.isArray(input)
    ? (input as Record<string, unknown>).file_path
    : undefined;
}
/**
 * 審查 S4：e2e 測試（`AGENT_BOARD_E2E=1`）一律要給暫存的 `CODEX_HOME`，不能讀、寫使用者真的 `~/.codex`
 * （用量掃描、resume 檢查、假 codex 留的對話紀錄）。指到真的就拒絕啟動。
 */
export function assertE2eCodexHome(env: NodeJS.ProcessEnv, home: string = homedir()): void {
  if (env.AGENT_BOARD_E2E !== '1') return;
  if (resolve(codexHome(env)) === resolve(join(home, '.codex'))) {
    throw new Error(
      'AGENT_BOARD_E2E=1 but CODEX_HOME points to the real ~/.codex; set CODEX_HOME to a temporary folder',
    );
  }
}

/**
 * Codex 的設定錯誤字樣（複查 S3）：取自 codex-cli 0.167 執行檔裡的字串（`Error loading config.toml`、
 * `Error loading configuration`、`failed to load configuration`、`Failed to deserialize overridden config`、
 * serde 的 `unknown field \``／`unknown variant \``／`missing field \``、`MCP client for \``），加上我們帶的設定鍵名。
 * 只有輸出裡有這些才算 MCP 設定讓它起不來；登入過期、網路錯誤等其他早期失敗照一般結束回報。
 */
const CODEX_CONFIG_ERROR =
  /mcp_servers|default_tools_approval_mode|enabled_tools|Error loading config|failed to load configuration|Failed to deserialize overridden config|unknown field `|unknown variant `|missing field `|MCP client for `|invalid configuration/i;

export const looksLikeCodexConfigError = (output: string): boolean =>
  CODEX_CONFIG_ERROR.test(output.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, ''));

/** 帶 MCP 開的 Codex 在這段時間內、還沒有任何 hook 就失敗：當成 MCP 設定問題，不帶 MCP 重開（審查 S3）。 */
const CODEX_MCP_PROBE_MS = 15_000;
const USAGE_WINDOW_MS = 30 * 24 * 60 * 60_000;
/** 結束的 session 還留著畫面給人看，超過就丟最舊的。 */
const MAX_ENDED_SESSIONS = 20;
const MAX_EVENT_TEXT = 8_000;
/** 派工工具等 hub 回答的上限；超過就告訴 Claude 稍後再試。 */
const DISPATCH_REPLY_TIMEOUT_MS = 30_000;
/** 不能讓 claude 及其子程序讀到的環境變數。 */
const SECRET_ENV = [
  'AGENT_BOARD_MACHINE_TOKEN',
  // daemon 若是從某個 Claude Code session 裡啟動，會繼承這些標記：claude 會把自己當成子 session，
  // 不存對話紀錄（--resume 與用量統計都會失效），MESSAGING_TOKEN 還是憑證。
  // 只列 session 標記，CLAUDE_CODE_USE_BEDROCK 之類是使用者的設定，要保留。
  'AI_AGENT',
  'CLAUDECODE',
  'CLAUDE_CODE_CHILD_SESSION',
  'CLAUDE_CODE_ENTRYPOINT',
  'CLAUDE_CODE_EXECPATH',
  'CLAUDE_CODE_MESSAGING_SOCKET',
  'CLAUDE_CODE_MESSAGING_TOKEN',
  'CLAUDE_CODE_SESSION_ATTENDED',
  'CLAUDE_CODE_SESSION_ID',
  'CLAUDE_CODE_SPAWN_BACKEND',
  'CLAUDE_PID',
];

export interface DaemonDeps {
  config: DaemonConfig;
  createStatusTracker: CreateStatusTracker;
  installHooks: (cwd: string) => Promise<void>;
  /** 給 claude 的基礎環境變數，預設 process.env。 */
  baseEnv?: NodeJS.ProcessEnv;
  resources?: Partial<
    Pick<ResourceMonitorOptions, 'sampleCpuMem' | 'sampleGpu' | 'cpuIntervalMs' | 'gpuIntervalMs'>
  >;
  capabilities?: MachineCapabilities;
  runtimeThrottleMs?: number;
  terminateGraceMs?: number;
  idleResizeMs?: number;
  heartbeatMs?: number;
  approvalWaitMs?: number;
  dispatchReplyTimeoutMs?: number;
  /** 交叉審查每一邊的逾時（測試縮短；預設 REVIEW_TIMEOUT_MS）。 */
  reviewTimeoutMs?: number;
  authRetryMs?: number;
  revokedGraceMs?: number;
  /** 叫服務管理程式拉起 session host 之後，等它能連的上限（毫秒）。 */
  sessionHostLaunchWaitMs?: number;
  /** 拉起 session host 的方法；不給＝叫服務管理程式（launchctl kickstart 等）。測試用。 */
  launchSessionHost?: (service: string) => Promise<boolean>;
  /** 重播逾時（覆寫依緩衝大小算的值；測試用）。 */
  sessionHostAttachTimeoutMs?: number;
  /**
   * host 連線斷掉後（例如 host 被重啟），重新連上的等待上限（毫秒）。不給：有給 sessionHostLaunchWaitMs 就用它
   * （測試），否則 SESSION_HOST_RECOVER_WAIT_MS。
   */
  sessionHostRecoverWaitMs?: number;
  /** 舊模式下多久試一次切回 host（毫秒；測試縮短）。 */
  sessionHostReturnIntervalMs?: number;
  /** 重啟 session host 的方法；不給＝服務管理程式（launchctl kickstart -k 等）。測試用。 */
  restartSessionHost?: (service: string) => Promise<boolean>;
  /** 輸入健康偵測的回顯時限（毫秒；測試縮短）。 */
  inputEchoWindowMs?: number;
  /**
   * 找出／收掉這份安裝的 session host 程序（Windows，CONTRACTS §20.8 事故 6 後續）。不給：Windows 而且有安裝根目錄
   * （AGENT_BOARD_INSTALL_ROOT）才用真的（PowerShell CIM＋taskkill），其他平台 null。測試用替身。
   */
  hostProcesses?: HostProcessControl | null;
  /** 收掉 host 之後等它的程序出現的上限（毫秒；測試縮短）。 */
  hostStartWaitMs?: number;
  /** 重連流程等「正在重新啟動 host」的上限（毫秒；測試縮短）。 */
  hostStartingWaitMs?: number;
}

/** 拉起 session host 之後等它能連的時間。 */
const SESSION_HOST_LAUNCH_WAIT_MS = 5_000;
const SESSION_HOST_RETRY_MS = 250;
/** 重試間隔的上限（指數退避）。 */
const SESSION_HOST_RETRY_MAX_MS = 4_000;
/**
 * host 連線斷掉後重新連上的等待上限（事故 9）：host 被重啟時要先收掉所有 agent（最多約 4 秒），launchd 再重開它
 * （可能被節流到 10 秒）。等不到才退回舊模式。
 */
const SESSION_HOST_RECOVER_WAIT_MS = 30_000;
/** 舊模式下多久試一次切回 host。 */
const SESSION_HOST_RETURN_INTERVAL_MS = 30_000;
/** Windows：收掉 host 之後 /Run，等它的程序出現的上限（同安裝程式）。 */
const HOST_START_WAIT_MS = 15_000;
/** 判定 host「已無法回應」：握手的時限。 */
const HOST_UNRESPONSIVE_TIMEOUT_MS = 10_000;
/**
 * 重連流程等「正在重新啟動 host」的上限。重啟本身有各自的時限（程序清單 20 秒、結束 10 秒、/Run 後等 15 秒×2），
 * 正常不會到；到了就當成卡住，重連流程自己啟動一次（工作排程器的 IgnoreNew 仍會擋重複）。
 */
const HOST_STARTING_WAIT_MS = 90_000;
/** 輸入健康警示的固定文字（不帶使用者輸入內容）。 */
const INPUT_STUCK_ALERT =
  '送給 session 的輸入連續沒有任何回應（連回顯都沒有），session host 的輸入可能失效。請到機器頁按「重啟 session host」（該機所有 agent 會結束一次，之後自動接回）。';
/** 接不回的 session：等 host 收掉舊 agent 的上限。 */
const ORPHAN_KILL_WAIT_MS = 3_000;

/**
 * token 被拒多久後停掉本機 session。機器在離線時被移除，hub 沒機會送 session.stop，
 * 沒人看管的 claude 不能一直跑；等一下是為了 hub 只是暫時設定錯（換資料庫、還原備份）時有機會修。
 * 對話紀錄還在，重新配對後可用 --resume 接回。
 */
const REVOKED_GRACE_MS = 10 * 60_000;

const pathKey = (env: NodeJS.ProcessEnv): string =>
  // Windows 的環境變數不分大小寫，實際鍵名常是 Path。
  process.platform === 'win32'
    ? (Object.keys(env).find((key) => key.toUpperCase() === 'PATH') ?? 'PATH')
    : 'PATH';

/** 回傳實際找到的絕對路徑，找不到丟例外。 */
function findExecutable(bin: string, env: NodeJS.ProcessEnv): string {
  const hasDir = bin.includes('/') || bin.includes('\\');
  const dirs = hasDir ? [''] : (env[pathKey(env)] ?? '').split(delimiter).filter(Boolean);
  const exts =
    process.platform === 'win32' ? ['', ...(env.PATHEXT ?? '.EXE;.CMD;.BAT').split(';')] : [''];
  for (const dir of dirs) {
    for (const ext of exts) {
      const candidate = resolve(dir, bin + ext);
      try {
        accessSync(candidate, constants.X_OK);
        if (statSync(candidate).isFile()) return candidate;
      } catch {
        // 繼續找
      }
    }
  }
  throw new Error(`找不到可執行的 ${bin}`);
}

/**
 * hook 找不到時 Claude Code 只當成非阻擋錯誤、照常執行工具，危險指令檢查會被靜默跳過，
 * 所以找不到就不開 session（CONTRACTS §4.3）。settings 裡寫死的指令是 agent-board-hook，
 * 靠 PATH 解析，覆寫的檔案不叫這個名字一樣會找不到。
 */
function findHook(bin: string, env: NodeJS.ProcessEnv): string {
  const found = findExecutable(bin, env);
  const name = basename(found, extname(found));
  if (name !== HOOK_COMMAND) {
    throw new Error(`hook 執行檔必須命名為 ${HOOK_COMMAND}，目前是 ${basename(found)}`);
  }
  return found;
}

const realDir = (dir: string): Promise<string> => realpath(dir).catch(() => resolve(dir));

/** path（已 realpath）等於或落在任一 dirs 裡。 */
function within(path: string, dirs: readonly string[]): boolean {
  return dirs.some((dir) => path === dir || path.startsWith(dir.endsWith(sep) ? dir : dir + sep));
}

function assertDirectory(path: string): void {
  let isDir = false;
  try {
    isDir = statSync(path).isDirectory();
  } catch {
    // 下面統一報錯
  }
  if (!isDir) throw new Error(`工作資料夾不存在：${path}`);
}

/** 只保留 session_events 需要的欄位；prompt、工具輸入不進事件。 */
function summarizeHook(event: HookRequest['event'], payload: HookRequest['payload']) {
  const summary: Record<string, unknown> = { event };
  for (const key of ['notification_type', 'source', 'reason', 'error', 'tool_name'] as const) {
    if (typeof payload[key] === 'string') summary[key] = payload[key];
  }
  // 交接摘要的來源（docs/claude-code-notes.md）。
  if (typeof payload.last_assistant_message === 'string') {
    summary.last_assistant_message = payload.last_assistant_message.slice(0, MAX_EVENT_TEXT);
  }
  return summary;
}

/**
 * 交接要列「偵測到的檔案改動」。只有這四種工具看得到路徑：透過 Bash 改的檔案（sed、mv、產生器）不會有事件，
 * 所以清單不代表全部。只回傳路徑，內容不進事件。
 */
function editedFilePath(payload: HookRequest['payload']): string | null {
  const input = payload.tool_input as Record<string, unknown> | undefined;
  const path =
    payload.tool_name === 'NotebookEdit'
      ? input?.notebook_path
      : payload.tool_name === 'Write' ||
          payload.tool_name === 'Edit' ||
          payload.tool_name === 'MultiEdit'
        ? input?.file_path
        : undefined;
  return typeof path === 'string' && path !== '' ? path : null;
}

export class Daemon {
  private readonly store: SessionStore;
  private readonly hub: HubClient;
  /** 自動更新（CONTRACTS §21.3）。 */
  private readonly updater: SelfUpdater;
  private readonly hookServer: HookServer;
  private readonly approvals: ApprovalManager;
  private readonly resources: ResourceMonitor;
  private readonly sessions = new Map<string, ManagedSession>();
  private readonly creating = new Map<string, Promise<void>>();
  /** 還在開的 session 先收到的終端機訂閱：開好再訂（避免「找不到 session」）。 */
  private readonly pendingSubscribes = new Set<string>();
  /** 正在清理檔案的 session（§9.6）：期間不能建立；同一個 id 的 purge 依序執行。 */
  private readonly purging = new Set<string>();
  private readonly purgeChains = new Map<string, Promise<void>>();
  /**
   * 清理中的 worktree 與 cwd（realpath），以 session id 為鍵。新 session 開在這些資料夾裡一律拒絕：
   * hub 的鎖可能已經不在（斷線、到期、hub 重啟），這是第二道防線（§9.6）。
   */
  private readonly purgingDirs = new Map<string, string[]>();
  /** 每個 session 的工作資料夾 realpath（建立中先記 spec.cwd，開起來後換成實際 cwd），purge 用來找「其他」session。 */
  private readonly sessionDirs = new Map<string, string>();
  private readonly accountProfiles = new Set<string>();
  private readonly baseEnv: NodeJS.ProcessEnv;
  private dangerRules: string[];
  private stuckMinutes: number;
  private capabilities: MachineCapabilities | null = null;
  private usageTimer: NodeJS.Timeout | null = null;
  private claudeFlagsTimer: NodeJS.Timeout | null = null;
  /** 傳檔案給 agent（§29）：存檔、清理、判斷讀取要不要直接放行。 */
  private readonly uploads: UploadStore;
  private uploadSweepTimer: NodeJS.Timeout | null = null;
  private usageRunning = false;
  /** 用量回報進行中又被要求一次（例如全部時間的首次掃描剛做完）：做完再跑一次。 */
  private usageAgain = false;
  private usageReportedOnConnect = false;
  /** 全部時間的用量（GM 2026-11-21，CONTRACTS §28）：增量快取掃描器、這條連線送過的歷史。 */
  private readonly usageHistory: UsageHistoryScanner;
  private historySend: HistorySendState = newHistorySendState();
  /** hub 收得下歷史並會回 ack（welcome 的 `usageHistory`）；舊 hub 不送歷史。 */
  private hubUsageHistory = false;
  /** 送出、還沒收到 `usage.historyAck` 的歷史：編號 → 收到 ok 時記成「送過」。 */
  private historyPending = new Map<string, () => void>();
  /** 首次全掃做完了沒（做完之前回報不等它，背景跑）。 */
  private historyWarm = false;
  private historyWarming = false;
  private stopping = false;
  private revokedTimer: NodeJS.Timeout | null = null;
  /** `Settings.dispatch`（hub.welcome 下發）：新開的 PTY 要不要掛派工工具。 */
  private dispatchEnabled: boolean;
  /** `Settings.memory`（hub.welcome 下發，P3 項目一）：新開的 PTY 要不要掛進度卡工具。 */
  private memoryEnabled: boolean;
  /** 每個活著的 session 這次 PTY 的派工密鑰（只在記憶體，檔案另存 0600）。 */
  private readonly mcpSecrets = new Map<string, string>();
  /** hub 的 `codexMcp`（審查 S3）：開著才給新開的 Codex 掛 MCP。 */
  private codexMcpEnabled = false;
  /** 這個 daemon 試過帶 MCP 開 Codex 而失敗：之後都不掛。 */
  private codexMcpBroken = false;
  /** 帶 MCP 開的 Codex：還沒有 hook 前一開就失敗要不帶 MCP 重開。 */
  private readonly codexMcpLaunches = new Map<
    string,
    { at: number; how: { resumeId: string } | { newSessionId: string | null }; hooked: boolean }
  >();
  /** 全域搜尋的深層（P3 ③b）：只讀本機對話紀錄與畫面，和對話紀錄檢視分開排隊。 */
  private readonly deepSearch: DeepSearcher;
  /** 交叉審查（Codex 第二輪）：只在 hub 送 `review.run` 時開 CLI（no-llm 界線，review.ts）。 */
  private readonly reviews: ReviewRunner;
  private readonly dispatchRequests = new Map<
    string,
    { resolve: (reply: { ok: boolean; text: string }) => void; timer: NodeJS.Timeout }
  >();
  /**
   * 開 agent 用的 PTY 後端（CONTRACTS §20）：連得上 session host 就交給它養（daemon 重啟時 agent 不中斷），
   * 否則 daemon 自己開（舊模式）。
   */
  private backend: PtyBackend = localPtyBackend;
  private host: SessionHostClient | null = null;
  /** 目前的 session host 模式（回報給 hub，機器面板顯示）。 */
  private hostMode: SessionHostState['mode'] = 'legacy';
  /** 上次回報給 hub 的 session host 狀態（JSON）；一樣就不重送。 */
  private reportedHostState = '';
  /** 舊模式（確定沒有 host）時定期試著切回 host。 */
  private hostReturnTimer: NodeJS.Timeout | null = null;
  private restartingHost = false;
  /**
   * 正在重新啟動 session host（面板重啟、Windows 自動收掉）的那一次操作：結束舊 host、叫服務管理程式啟動、等程序出現。
   * 進行中時重連流程（connectSessionHost）看到 host 不在不自己啟動，等它完成（或逾時）；第二個重啟要求共用同一個
   * （同時觸發只 /Run 一次，§20.9）。
   */
  private hostStarting: Promise<boolean> | null = null;
  /** 重連流程叫服務管理程式啟動 host（`launchSessionHost`）進行中：同時有兩個時共用同一次。 */
  private hostLaunching: Promise<boolean> | null = null;
  /** 送了輸入卻完全沒輸出的偵測（事故 9，inputHealth.ts）。 */
  private readonly inputHealth: InputHealthMonitor;
  private recoveringHost = false;
  /** 正在接回時又斷了一次：接回完再跑一輪（W2）。 */
  private recoverAgain = false;
  /**
   * 不能自動重開的 session（S1／S2）：上一個 agent 可能還在跑（host 連不上但還活著、協定不相容、
   * pid 還在、接不回）。留在本機清單，回報 hub 錯誤與原因；使用者在網頁上停止才移除。
   */
  private readonly blocked = new Map<string, { entry: PersistedSession; reason: string }>();
  /** 自動重開的規則：null＝可以；否則只擋 liveIds 裡的（liveIds 為 null＝全部擋）。 */
  private resumeBlock: { reason: string; liveIds: ReadonlySet<string> | null } | null = null;
  /** `<dataDir>/daemon.lock`（複查 R1）：start 拿、stop 放。 */
  private lock: DaemonLock | null = null;
  /** 要報給 hub 的機器警示（審查 W3）：每次連上 hub（welcome）都送，hub 自己一小時去重。 */
  private readonly alerts = new Map<DaemonAlertCode, string>();
  /** daemon 崩潰前還在等的審批（快照裡的）：放進 hello 讓 hub 對上帳，welcome 後標 terminal（W6）。 */
  private staleApprovals: Approval[] = [];
  /** 啟動時接回 session host 裡的 session 完成前，hook 先等著（重試中的 hook 才找得到 session）。 */
  private sessionsReady: Promise<void> = Promise.resolve();
  /** Windows：找出／收掉 session host 程序（面板重啟、自動收掉不能用的 host）；不支援的平台 null。 */
  private readonly hostProcesses: HostProcessControl | null;

  constructor(private readonly deps: DaemonDeps) {
    const { config } = deps;
    this.baseEnv = deps.baseEnv ?? process.env;
    this.hostProcesses =
      deps.hostProcesses !== undefined
        ? deps.hostProcesses
        : process.platform === 'win32' && config.installRoot
          ? hostProcessControl(config.installRoot)
          : null;
    this.store = new SessionStore(config.dataDir);
    this.usageHistory = new UsageHistoryScanner(join(config.dataDir, USAGE_HISTORY_CACHE_FILE));
    // hub 還沒連上時也要擋危險指令：用上次下發的規則，再不然用預設值。
    this.dangerRules = this.store.dangerRules ?? DEFAULT_DANGER_RULES;
    this.stuckMinutes = this.store.stuckMinutes ?? DEFAULT_STUCK_MINUTES;
    this.dispatchEnabled = this.store.dispatch;
    this.memoryEnabled = this.store.memory;
    this.updater = new SelfUpdater({
      dataDir: config.dataDir,
      installRoot: config.installRoot ?? null,
      currentVersion: APP_VERSION.version,
      platform: platformKey(process.platform, process.arch),
      hubUrl: config.hubUrl,
      token: config.token,
      sessionStatuses: () =>
        [...this.sessions.values()].filter((s) => s.isAlive).map((s) => s.runtime().status),
      report: (state) => this.send({ type: 'update.status', state }),
      ...(config.updateHealthMs ? { healthTimeoutMs: config.updateHealthMs } : {}),
      ...(config.updateConnectMs ? { connectTimeoutMs: config.updateConnectMs } : {}),
      ...(config.nodeBin ? { nodeBin: config.nodeBin } : {}),
    });
    this.hub = new HubClient({
      url: config.hubUrl,
      token: config.token,
      heartbeatMs: deps.heartbeatMs,
      authRetryMs: deps.authRetryMs,
      onAuthRejected: () => this.handleAuthRejected(),
      buildHello: () => this.buildHello(),
      onMessage: (message) => this.handleHubMessage(message),
      onDisconnected: () => this.handleHubDisconnected(),
    });
    this.uploads = UploadStore.forDataDir(deps.config.dataDir);
    this.approvals = new ApprovalManager({
      send: (message) => this.send(message),
      dangerRules: () => this.dangerRules,
      onDangerPending: (sessionId, payload) =>
        this.sessions
          .get(sessionId)
          ?.onHook('PermissionRequest', { ...payload, hook_event_name: 'PermissionRequest' }),
      onDecided: (approval) => {
        const session = this.sessions.get(approval.sessionId);
        session?.onHook('PreToolUse', {
          session_id: session.runtime().claudeSessionId ?? '',
          hook_event_name: 'PreToolUse',
          tool_name: approval.toolName,
          tool_input: approval.toolInput,
        });
      },
      waitMs: deps.approvalWaitMs,
    });
    this.resources = new ResourceMonitor({
      send: (message) => this.send(message),
      ...deps.resources,
    });
    this.deepSearch = new DeepSearcher({
      configDir: config.claudeConfigDir,
      // 只認這台開過 session 的帳號設定目錄（記在 sessions.json，重啟後還在）與還在清單上的 session 用的。
      knownProfile: (profile) =>
        this.accountProfiles.has(profile) ||
        this.store.accountProfiles.includes(profile) ||
        this.store.sessions.some((s) => s.spec.accountProfile === profile),
      screen: (sessionId) => {
        const session = this.sessions.get(sessionId);
        // 規格只搜活著的 session 的畫面（結束後留著給人看的那些不算）。
        return session?.isAlive ? session.screenLines() : null;
      },
      send: (message) => this.send(message),
    });
    this.reviews = new ReviewRunner({
      claudeBin: config.claudeBin,
      codexBin: config.codexBin ?? 'codex',
      env: () => this.childEnv(),
      send: (message, onResult) => this.hub.sendConfirmed(message, onResult),
      timeoutMs: deps.reviewTimeoutMs,
      log,
    });
    this.inputHealth = new InputHealthMonitor({
      windowMs: deps.inputEchoWindowMs,
      onSuspect: () => {
        log.warn('送給 session 的輸入連續沒有任何輸出：session host 的輸入可能失效');
        this.raiseAlert('session_host_input_stuck', INPUT_STUCK_ALERT);
        this.reportHostState();
      },
      onRecover: () => {
        log.info('輸入恢復有回應，解除 session host 輸入失效的警示');
        this.alerts.delete('session_host_input_stuck');
        this.reportHostState();
      },
    });
    this.hookServer = new HookServer(
      config.dataDir,
      (request, signal) => this.handleHook(request, signal),
      (request) => this.handleMcp(request),
      // start() 先拿 daemon.lock 才開 hook server（複查 R1）。
      { exclusive: true },
    );
  }

  get hookSocketPath(): string {
    return this.hookServer.path;
  }

  /** session host 狀態（hello 與 `sessionHost.status`，機器面板顯示，CONTRACTS §20.8）。 */
  get sessionHostState(): SessionHostState {
    const service = this.deps.config.sessionHostService;
    return {
      mode: this.hostMode,
      inputSuspect: this.inputHealth.suspect,
      canRestart: this.hostMode !== 'off' && !!service && this.canRestartHost(service),
    };
  }

  /** 狀態變了就回報 hub（連著才送；重連時 hello 會帶）。 */
  private reportHostState(): void {
    const state = this.sessionHostState;
    const json = JSON.stringify(state);
    if (json === this.reportedHostState) return;
    this.reportedHostState = json;
    if (this.hub.connected) this.send({ type: 'sessionHost.status', state });
  }

  private setHostMode(mode: SessionHostState['mode']): void {
    if (this.hostMode !== mode) {
      // host 換了：輸入偵測從頭算。
      this.inputHealth.reset();
      this.alerts.delete('session_host_input_stuck');
    }
    this.hostMode = mode;
    if (mode === 'legacy') this.scheduleHostReturn();
    else this.cancelHostReturn();
    this.reportHostState();
  }

  /** 舊模式（確定沒有 host）：定期試著連 host，連上就切回（之後新開的 session 由 host 養）。 */
  private scheduleHostReturn(): void {
    if (this.hostReturnTimer || this.stopping) return;
    if (this.deps.config.sessionHost === 'off') return;
    const interval = this.deps.sessionHostReturnIntervalMs ?? SESSION_HOST_RETURN_INTERVAL_MS;
    this.hostReturnTimer = setInterval(() => void this.tryReturnToHost(), interval);
    this.hostReturnTimer.unref();
  }

  private cancelHostReturn(): void {
    if (this.hostReturnTimer) clearInterval(this.hostReturnTimer);
    this.hostReturnTimer = null;
  }

  private async tryReturnToHost(): Promise<void> {
    if (this.stopping || this.host || this.recoveringHost || this.hostMode !== 'legacy') return;
    const result = await this.tryConnectHost();
    if (result instanceof Error) return;
    if (this.stopping || this.host || this.recoveringHost || this.hostMode !== 'legacy') {
      result.close();
      return;
    }
    const legacy = [...this.sessions.values()].filter((s) => s.isAlive && !s.detachable).length;
    log.info(
      `session host 回來了，切回 host 模式（之後新開的 session 由 host 養；目前 ${legacy} 個舊模式 session 照常跑到結束）`,
    );
    this.adoptHost(result);
    this.recoveringHost = true;
    try {
      await this.reattachHostSessions(result.sessions);
    } catch (error) {
      log.warn(`切回 host 時接回 session 失敗：${errorMessage(error)}`);
    } finally {
      this.recoveringHost = false;
      // 切回途中 host 又斷了：handleHostLost 只記了 recoverAgain（審查 W2），這裡補跑恢復流程。
      if (this.recoverAgain && !this.stopping) void this.recoverFromHostLoss();
    }
  }

  /** 重啟 host 之後：指數退避試著切回 host，最多 SESSION_HOST_RECOVER_WAIT_MS。 */
  private async returnToHostSoon(): Promise<void> {
    const deadline =
      Date.now() +
      (this.deps.sessionHostRecoverWaitMs ??
        this.deps.sessionHostLaunchWaitMs ??
        SESSION_HOST_RECOVER_WAIT_MS);
    let delay = SESSION_HOST_RETRY_MS;
    while (!this.host && !this.stopping && this.hostMode === 'legacy' && Date.now() < deadline) {
      await this.tryReturnToHost();
      if (this.host) return;
      await new Promise((resolve) => setTimeout(resolve, delay));
      delay = Math.min(delay * 2, SESSION_HOST_RETRY_MAX_MS);
    }
  }

  /** 換成這個 host 連線。 */
  private adoptHost(client: SessionHostClient): void {
    this.host = client;
    this.backend = new HostPtyBackend(client);
    client.onClose(() => this.handleHostLost(client));
    this.setHostMode('host');
  }

  /**
   * 這台能不能自己重啟 session host：Windows（有安裝根目錄，找得到 host 的 node 程序）走 restartHostByProcesses；
   * macOS／Linux 走服務管理程式（restartCommand）。服務名稱只收 [\w.-]+。
   */
  private canRestartHost(service: string): boolean {
    if (!/^[\w.-]+$/.test(service)) return false;
    return this.hostProcesses !== null || restartCommand(service) !== null;
  }

  /** 面板「重啟 session host」（CONTRACTS §20.8）：host 先收掉所有 agent，daemon 重新連上後用 --resume 接回。 */
  private async restartHostService(): Promise<void> {
    const service = this.deps.config.sessionHostService;
    if (!service || !this.canRestartHost(service)) {
      log.warn('收到重啟 session host 的要求，但這台不能自己重啟（沒有服務名稱或不支援的平台）');
      return;
    }
    if (this.restartingHost) return;
    this.restartingHost = true;
    const wasUnusable = this.hostMode === 'unusable';
    log.warn('使用者要求重啟 session host：該機所有 agent 會結束一次，之後接回');
    try {
      // Windows：schtasks /End 收不到 cmd 底下的 node（事故 6），自己找出 host 的 node 程序結束、再 /Run。
      // 重啟進行中重連流程不自己啟動 host（startingHostOnce），避免 /Run 兩次。
      const ok = await this.startingHostOnce('使用者要求重啟', () =>
        this.hostProcesses
          ? this.restartHostByProcesses(service, '使用者要求重啟')
          : (this.deps.restartSessionHost ?? restartSessionHost)(service),
      );
      if (!ok) log.warn('重啟 session host 的指令失敗');
      if (ok && wasUnusable && !this.host) {
        // 原本不能用（協定不相容、證明不了身分）：舊 host 連同它的 agent 都結束了，被擋住的 session 照一般規則接回。
        await this.reconnectAfterHostReplaced();
      } else if (!this.host) {
        // 舊模式下（host 原本就沒連著）：等 host 準備好（token／socket）就切回，不等下一輪 30 秒（審查 N7）。
        await this.returnToHostSoon();
      }
    } finally {
      this.restartingHost = false;
    }
  }

  /**
   * 重新啟動 host 的操作同時只跑一個（§20.9）：已經有一個在跑就不再做、等它的結果。進行中時重連流程
   * （connectSessionHost）看到 host 不在也不自己叫服務管理程式（waitHostStarting）。
   * 只包「結束舊 host → 啟動 → 等程序出現」；之後的重連不能包進來（重連會等這個 promise，包進來就互等）。
   */
  private startingHostOnce(why: string, run: () => Promise<boolean>): Promise<boolean> {
    if (this.hostStarting) {
      log.info(`${why}：session host 已經在重新啟動中，不重複做，等那一次的結果`);
      return this.hostStarting;
    }
    const starting: Promise<boolean> = Promise.resolve()
      .then(run)
      .catch((error: unknown) => {
        log.warn(`${why}：重新啟動 session host 失敗：${errorMessage(error)}`);
        return false;
      })
      .finally(() => {
        if (this.hostStarting === starting) this.hostStarting = null;
      });
    this.hostStarting = starting;
    return starting;
  }

  /**
   * 重連流程要叫服務管理程式啟動 host 之前：有重啟正在進行就等它（最多 HOST_STARTING_WAIT_MS），不自己啟動；
   * 回傳 true＝等過了（呼叫端不用再啟動）。沒有進行中的重啟回 false。
   */
  private async waitHostStarting(): Promise<boolean> {
    const starting = this.hostStarting;
    if (!starting) return false;
    log.info('session host 正在重新啟動中：重連流程不另外啟動，等它完成');
    let timer: NodeJS.Timeout | undefined;
    const finished = await Promise.race([
      starting.then(() => true),
      new Promise<false>((resolve) => {
        timer = setTimeout(
          () => resolve(false),
          this.deps.hostStartingWaitMs ?? HOST_STARTING_WAIT_MS,
        );
        timer.unref();
      }),
    ]);
    clearTimeout(timer);
    if (!finished) {
      log.warn(
        `等 session host 重新啟動超過 ${(this.deps.hostStartingWaitMs ?? HOST_STARTING_WAIT_MS) / 1000} 秒，重連流程自己啟動一次`,
      );
    }
    return finished;
  }

  /** 重連流程叫服務管理程式啟動 host：重啟進行中就等它；同時有兩個重連要啟動時共用同一次。 */
  private async launchHostForReconnect(service: string): Promise<void> {
    if (await this.waitHostStarting()) return;
    if (!this.hostLaunching) {
      const launching = (this.deps.launchSessionHost ?? launchSessionHost)(service).finally(() => {
        if (this.hostLaunching === launching) this.hostLaunching = null;
      });
      this.hostLaunching = launching;
    }
    await this.hostLaunching;
  }

  /**
   * Windows：結束這份安裝**所有**的 session host 程序（不限目前路徑，連同它們養的 agent），再叫工作排程器 /Run、
   * 等 host 的程序出現（最多 15 秒；沒出現就 /End＋/Run 再一次，IgnoreNew 會默默略過 /Run）。回傳有沒有成功。
   * daemon 之後照既有流程重連：連著的 host 斷線 → handleHostLost → --resume 接回。
   */
  private async restartHostByProcesses(
    service: string,
    why: string,
    found?: readonly HostProcess[],
  ): Promise<boolean> {
    const control = this.hostProcesses;
    if (!control) return false;
    const hosts = found ?? (await control.find());
    if (hosts === null) {
      log.warn(`${why}：查不到程序清單，沒辦法找出 session host，不重啟`);
      return false;
    }
    if (hosts.length > 0) {
      const pids = hosts.map((h) => h.pid);
      log.warn(
        `${why}：結束 ${pids.length} 個 session host 程序（pid ${pids.join('、')}；連同它養的 agent）`,
      );
      const left = await control.kill(pids);
      if (left.length > 0) {
        log.error(`session host 的程序結束不了（pid ${left.join('、')}），沒有重開`);
        return false;
      }
    }
    const launch = this.deps.launchSessionHost ?? launchSessionHost;
    await launch(service);
    if (await this.waitHostProcess(control)) return true;
    log.warn('session host 啟動後沒看到它的程序：結束工作再啟動一次');
    await endSessionHostTask(service);
    await launch(service);
    if (await this.waitHostProcess(control)) return true;
    log.error(
      `叫工作排程器啟動 ${service} 之後 ${HOST_START_WAIT_MS / 1000} 秒內沒有 session host 的程序`,
    );
    return false;
  }

  /** 等 session host 的程序出現（查不了程序清單當成有）。 */
  private async waitHostProcess(control: HostProcessControl): Promise<boolean> {
    const deadline = Date.now() + (this.deps.hostStartWaitMs ?? HOST_START_WAIT_MS);
    for (;;) {
      const hosts = await control.find();
      if (hosts === null || hosts.length > 0) return true;
      if (Date.now() > deadline || this.stopping) return false;
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
  }

  /**
   * 不能用的 host 已經換掉（舊 host 連同它的 agent 都結束了）：解除「不自動重開」，被擋住的 session 照一般規則
   * 接回（resumeEach 還會用快照的 pid＋啟動時間再查一次 agent 在不在，還在就照樣擋）。
   */
  private async reconnectAfterHostReplaced(): Promise<void> {
    this.resumeBlock = null;
    this.blocked.clear();
    this.alerts.delete('session_host_unauthorized');
    await this.recoverFromHostLoss();
  }

  /**
   * daemon 判定 host 不能用（協定不相容、證明不了身分、回覆格式錯、沒回應）時，Windows 自動收掉這份安裝所有的
   * session host 再重開（2026-11-20 Windows 事故：更早版本從舊路徑跑的 host 一直占著 pipe）。保守：
   * - 只在 Windows（有 hostProcesses）、有服務名稱、不是 off；
   * - 找不到 agent-board 的 host 程序（pipe 可能被別的程式占）不動；
   * - host 有子程序（可能還養著 agent）、快照記的 agent 還在跑、或有快照沒記 pid（很舊的版本，查不到）就不動——
   *   除非 host 本身已無法回應（10 秒內連握手都沒有）；
   * - 和面板重啟共用同一個「正在重新啟動 host」（startingHostOnce），同時觸發只結束、/Run 一次；
   * - 節流：兩次至少隔 10 分鐘、24 小時最多 3 次（記在 `<dataDir>/session-host-cleanup.json`，daemon 重啟也算），
   *   不會變成反覆重啟的迴圈。
   * 每一步都寫 log。回傳有沒有收掉並重開（呼叫端再連一次）。
   */
  private async cleanUpUnusableHost(failure: Error): Promise<boolean> {
    const { config } = this.deps;
    const service = config.sessionHostService;
    if (!this.hostProcesses || !service || config.sessionHost === 'off') return false;
    const reason = failure instanceof HostConnectError ? failure.reason : null;
    if (
      reason !== 'protocol_mismatch' &&
      reason !== 'unauthorized' &&
      reason !== 'bad_reply' &&
      reason !== 'timeout'
    ) {
      return false;
    }
    const blockedBy = cleanupBlockedBy(readCleanupHistory(config.dataDir));
    if (blockedBy) {
      log.warn(`session host 不能用（${failure.message}），這次不自動收掉：${blockedBy}`);
      return false;
    }
    const hosts = await this.hostProcesses.find();
    if (hosts === null) {
      log.warn(`session host 不能用（${failure.message}），查不到程序清單，不自動收掉`);
      return false;
    }
    if (hosts.length === 0) {
      log.warn(
        `session host 不能用（${failure.message}），但找不到這份安裝的 session host 程序（可能是別的程式占用），不動`,
      );
      return false;
    }
    const unresponsive = reason === 'timeout' && (await this.hostUnresponsive());
    if (!unresponsive) {
      const parents = hosts.filter((h) => h.children > 0).map((h) => h.pid);
      const live = await this.idsWithLiveAgent();
      if (parents.length > 0 || live.size > 0) {
        log.warn(
          `session host 不能用（${failure.message}），但可能還有 agent 掛在上面（${parents.length > 0 ? `host pid ${parents.join('、')} 有子程序` : ''}${parents.length > 0 && live.size > 0 ? '；' : ''}${live.size > 0 ? `${live.size} 個 session 的 agent 還在跑` : ''}），不自動收掉。等 session 停下後在機器頁按「重啟 session host」，或重新安裝並加 --restart-session-host。`,
        );
        return false;
      }
      // 很舊的版本留下的快照沒有 pid／啟動時間：查不到那個 agent 還在不在，保守起見不收（§20.9）。
      const unknown = this.idsWithUnknownAgent();
      if (unknown.length > 0) {
        log.warn(
          `session host 不能用（${failure.message}），但有 ${unknown.length} 個 session 的快照沒有記 agent 的 pid（很舊的版本留下的），查不到 agent 還在不在，不自動收掉。等 session 停下後在機器頁按「重啟 session host」，或重新安裝並加 --restart-session-host。`,
        );
        return false;
      }
    }
    try {
      recordCleanup(config.dataDir);
    } catch (error) {
      // 記不下來就不做：不然節流失效，可能反覆重啟。
      log.warn(`記不下自動收掉 session host 的紀錄（${errorMessage(error)}），這次不動`);
      return false;
    }
    const why = `session host 不能用（${failure.message}）${unresponsive ? '而且沒有回應' : '而且沒有 agent 掛在上面'}，自動收掉再重開`;
    return this.startingHostOnce(why, () => this.restartHostByProcesses(service, why, hosts));
  }

  /** host 是否已無法回應：給 10 秒完成握手，還是逾時才算（忙一下的 host 不會被當成死掉）。 */
  private async hostUnresponsive(): Promise<boolean> {
    try {
      const client = await SessionHostClient.connect(hostEndpoint(this.deps.config.dataDir), {
        timeoutMs: HOST_UNRESPONSIVE_TIMEOUT_MS,
        protocol: this.deps.config.sessionHostTestProtocol,
      });
      client.close();
      return false;
    } catch (error) {
      return error instanceof HostConnectError && error.reason === 'timeout';
    }
  }

  async start(): Promise<void> {
    assertE2eCodexHome(this.baseEnv);
    // 一份資料夾只能有一個 daemon（複查 R1）：先拿 daemon.lock，另一個活著的 daemon 拿著就在這裡失敗，
    // 不會去搶 session host 的連線，hook pipe 被占時也才能確定對方不是 daemon。
    ensurePrivateDir(this.deps.config.dataDir);
    this.lock = await acquireDaemonLock(this.deps.config.dataDir);
    try {
      // Mac／Linux：另一個 daemon 正在用同一份資料夾時 hook socket 也會擋（舊版不拿鎖的 daemon）。
      await this.hookServer.start();
    } catch (error) {
      this.lock.release();
      this.lock = null;
      throw error;
    }
    if (this.hookServer.squattedPath) {
      this.alerts.set(
        'hook_pipe_squatted',
        `hook 的位置 ${this.hookServer.squattedPath} 被別的程式占用（證明不了自己是 daemon），改用 ${this.hookServer.path}。之前開的 session 的危險指令檢查會當成連不上；請找出占用的程式或重新開機。`,
      );
    }
    // 更新程式的健康檢查（§21.3，S3b）：程序起來了、還沒連上 hub。
    await writeDaemonStatus(this.deps.config.dataDir, { ...APP_VERSION, connected: false }).catch(
      (error: unknown) => log.warn(`寫不進 daemon 狀態檔：${errorMessage(error)}`),
    );
    let markReady: () => void = () => {};
    this.sessionsReady = new Promise((resolve) => (markReady = resolve));
    try {
      await this.attachToSessionHost();
    } finally {
      markReady();
    }
    this.capabilities =
      this.deps.capabilities ??
      (await probeCapabilities(
        this.deps.config.claudeBin,
        this.childEnv(),
        this.deps.config.codexBin,
      ));
    // Codex 模型目錄（§26.11）：先用上次存的（同一版 codex），接回的 Codex session 才帶得了強度；新的在背景抓。
    if (!this.deps.capabilities) {
      const cached = loadCodexModelsCache(this.deps.config.dataDir, this.capabilities.codexVersion);
      if (cached) this.capabilities = { ...this.capabilities, codexModels: cached };
    }
    // 先把 session 接回來（status=starting），第一則 hello 才對得上帳（CONTRACTS §3.2）。
    await this.resumePersistedSessions();
    this.hub.start();
    // 不擋 hub 連線：抓完用 daemon.capabilities 送給 hub。
    if (!this.deps.capabilities) void this.refreshCodexModels(true);
    this.usageTimer = setInterval(() => void this.reportUsage(), USAGE_INTERVAL_MS);
    this.usageTimer.unref();
    // 測試注入的 capabilities 不重新偵測。
    if (!this.deps.capabilities) {
      this.claudeFlagsTimer = setInterval(
        () => void this.refreshClaudeFlags(),
        CLAUDE_FLAGS_REFRESH_MS,
      );
      this.claudeFlagsTimer.unref();
    }
    // 上傳檔保留 UPLOAD_RETENTION_DAYS 天：啟動時清一次，之後每 6 小時。
    void this.sweepUploads();
    this.uploadSweepTimer = setInterval(() => void this.sweepUploads(), UPLOAD_SWEEP_MS);
    this.uploadSweepTimer.unref();
  }

  private async sweepUploads(): Promise<void> {
    const removed = await this.uploads.sweep();
    if (removed > 0) log.info(`清掉 ${removed} 個過期的上傳檔`);
  }

  /**
   * 關閉 daemon。session host 模式：agent 留在 host 繼續跑，狀態快照落地，下次啟動接回（CONTRACTS §20.3）。
   * 舊模式：PTY 一起結束，但本機清單保留，下次啟動用 --resume 接回（§3.2）。
   */
  async stop(): Promise<void> {
    this.stopping = true;
    this.cancelHostReturn();
    this.inputHealth.reset();
    if (this.usageTimer) clearInterval(this.usageTimer);
    this.usageTimer = null;
    if (this.claudeFlagsTimer) clearInterval(this.claudeFlagsTimer);
    this.claudeFlagsTimer = null;
    if (this.uploadSweepTimer) clearInterval(this.uploadSweepTimer);
    this.uploadSweepTimer = null;
    this.clearRevokedTimer();
    this.updater.dispose();
    this.resources.stop();
    await Promise.allSettled(this.creating.values());
    const sessions = [...this.sessions.values()];
    if (this.host?.connected) {
      // 快照（含等待中的審批 id）先落地，再把審批交回終端機（hook 連線馬上就會斷）。
      for (const session of sessions) this.saveSnapshot(session.id, true);
      this.approvals.handOffToTerminal();
      await Promise.all(sessions.map((s) => (s.detachable ? s.detach() : s.detachAndKill())));
      this.writeDownMarker();
    } else {
      this.approvals.dispose();
      await Promise.all(sessions.map((s) => s.detachAndKill()));
      // 被擋住的 session 的 agent 可能還在別處（舊的 host）跑、MCP server 還拿著密鑰檔：留著。
      clearMcpDir(this.deps.config.dataDir, new Set(this.blocked.keys()));
    }
    this.sessions.clear();
    this.mcpSecrets.clear();
    this.settleDispatchRequests('hub_unreachable: Agent Board daemon is shutting down.');
    this.deepSearch.cancelAll();
    this.reviews.stopAll();
    this.hub.stop();
    await this.hookServer.close();
    this.host?.close();
    this.host = null;
    this.lock?.release();
    this.lock = null;
  }

  // ── session host（CONTRACTS §20）──────────────────────────

  /** 啟動時：連 session host、接回它養著的 session；確定沒有 host 才退回舊模式。 */
  private async attachToSessionHost(): Promise<void> {
    const { dataDir } = this.deps.config;
    const outcome = await this.connectSessionHost();
    if (outcome.kind === 'host') {
      await this.reattachHostSessions(outcome.sessions);
      // 接回途中 host 斷了：恢復流程正在重新接回，那些 session 不在 this.sessions 裡，不能清它們的密鑰檔（N5）。
      if (this.host !== null && !this.recoveringHost) {
        // 密鑰檔只留還活著的 session 的（MCP server 還拿著它們）。
        const live = new Set([...this.sessions.values()].filter((s) => s.isAlive).map((s) => s.id));
        for (const id of this.blocked.keys()) live.add(id);
        clearMcpDir(dataDir, live);
      }
    } else if (outcome.kind === 'absent') {
      // 確定沒有 host：上次留下的派工設定與密鑰都作廢（agent 已經不在），每個 PTY 會拿到新的。
      clearMcpDir(dataDir, await this.idsWithLiveAgent());
    } else {
      // host 可能還活著、養著上一輪的 agent：不自動重開（同一個對話不能有兩個 agent），MCP 檔也留著。
      this.resumeBlock = { reason: outcome.reason, liveIds: outcome.liveIds };
      log.warn(outcome.reason);
    }
    pruneSnapshots(dataDir, new Set(this.store.sessions.map((s) => s.sessionId)));
    this.clearDownMarker();
  }

  /** 快照記的 agent 還活著的 session（舊模式下也不能刪它們的 MCP 檔）。 */
  private async idsWithLiveAgent(): Promise<Set<string>> {
    const live = await this.liveAgents(this.store.sessions.map((s) => s.sessionId));
    return new Set([...live.entries()].filter(([, alive]) => alive).map(([id]) => id));
  }

  /**
   * 還沒結束（在本機清單裡）、有快照但快照沒記 agent pid 的 session（很舊的版本留下的）：agent 還在不在查不到。
   * 沒有快照的不算（舊模式的 session，daemon 停時 agent 已跟著結束）。
   */
  private idsWithUnknownAgent(): string[] {
    return this.store.sessions
      .map((s) => s.sessionId)
      .filter((id) => {
        const snapshot = readSnapshot(this.deps.config.dataDir, id);
        return snapshot !== null && snapshot.agentPid === null;
      });
  }

  /**
   * 這些 session 快照記的上一輪 agent 是否還在跑（一次查完，Windows 只開一次 PowerShell、不阻塞，審查 W1）。
   * 沒有快照的不在結果裡（＝沒在跑）。
   */
  private async liveAgents(sessionIds: readonly string[]): Promise<Map<string, boolean>> {
    const withSnapshot = sessionIds
      .map((id) => ({ id, snapshot: readSnapshot(this.deps.config.dataDir, id) }))
      .filter((s) => s.snapshot !== null);
    const alive = await agentsStillRunning(
      withSnapshot.map((s) => ({
        pid: s.snapshot!.agentPid,
        startedAt: s.snapshot!.agentStartedAt,
      })),
    );
    return new Map(withSnapshot.map((s, i) => [s.id, alive[i]!]));
  }

  private async tryConnectHost(): Promise<SessionHostClient | Error> {
    try {
      return await SessionHostClient.connect(hostEndpoint(this.deps.config.dataDir), {
        protocol: this.deps.config.sessionHostTestProtocol,
      });
    } catch (error) {
      return error instanceof Error ? error : new Error(String(error));
    }
  }

  /**
   * 連 session host（S1）。結果三種：
   * - `host`：連上，後端換成 host。
   * - `absent`：**確定沒有 host**（socket 不存在或連線被拒，拉起也沒起來）→ 舊模式，可以用 --resume 重開。
   * - `unusable`：host 可能還活著但不能用（協定不相容、token 不符、逾時、設定成 off）→ 新的 session 用舊模式開，
   *   但上一輪的 session 不自動重開（liveIds＝確定還在 host 裡的；null＝不知道，全部不開）。
   */
  private async connectSessionHost(
    waitOverrideMs?: number,
  ): Promise<
    | { kind: 'host'; sessions: HostSessionInfo[] }
    | { kind: 'absent' }
    | { kind: 'unusable'; reason: string; liveIds: ReadonlySet<string> | null }
  > {
    const { config } = this.deps;
    const endpoint = hostEndpoint(config.dataDir);
    if (config.sessionHost === 'off') {
      if ((await probeHost(endpoint)) === 'absent') {
        this.setHostMode('off');
        return { kind: 'absent' };
      }
      this.setHostMode('off');
      // 設定成不用，但 host 還在跑：看得到清單就只擋還在 host 裡的，看不到就全部擋。
      const peek = await this.tryConnectHost();
      let liveIds: Set<string> | null = null;
      if (!(peek instanceof Error)) {
        liveIds = new Set(peek.sessions.filter((s) => s.alive).map((s) => s.id));
        peek.close();
      }
      return {
        kind: 'unusable',
        reason:
          'AGENT_BOARD_SESSION_HOST=off，但 session host 還在跑、可能還養著上一輪的 agent：這些 session 不自動重開。',
        liveIds,
      };
    }
    let result = await this.tryConnectHost();
    const waitMs =
      waitOverrideMs ?? this.deps.sessionHostLaunchWaitMs ?? SESSION_HOST_LAUNCH_WAIT_MS;
    const retryUntil = async (deadline: number) => {
      // 指數退避（250ms 起，最多 4 秒一次），最後一次不超過期限。
      let delay = SESSION_HOST_RETRY_MS;
      while (result instanceof Error && Date.now() < deadline && !this.stopping) {
        await new Promise((resolve) =>
          setTimeout(resolve, Math.max(0, Math.min(delay, deadline - Date.now()))),
        );
        delay = Math.min(delay * 2, SESSION_HOST_RETRY_MAX_MS);
        result = await this.tryConnectHost();
      }
    };
    if (result instanceof Error) {
      const probe = await probeHost(endpoint);
      const mismatch = result instanceof HostConnectError && result.reason === 'protocol_mismatch';
      if (probe === 'absent' && config.sessionHostService) {
        // host 沒在跑：叫服務管理程式拉起來（macOS launchctl kickstart），等它能連。kickstart 失敗也等：
        // 安裝程式換版時 host 正在 bootout／bootstrap，過一下就會回來。
        // 面板重啟／自動收掉正在啟動 host 時不自己再啟動（§20.9：同時觸發只 /Run 一次）。
        await this.launchHostForReconnect(config.sessionHostService);
        await retryUntil(Date.now() + waitMs);
      } else if (probe === 'absent' && waitOverrideMs !== undefined) {
        // host 斷線後的重連（例如 host 被重啟）：沒有服務名稱也等一下，服務管理程式可能正在重開它。
        await retryUntil(Date.now() + waitMs);
      } else if (probe !== 'absent' && !mismatch) {
        // host 在，但這次沒連上（剛啟動 token 還沒寫好、忙）：再試一下。
        await retryUntil(Date.now() + waitMs);
      }
    }
    // Windows：host 在但不能用（舊路徑留下的舊 host 占著 pipe 等）→ 符合條件就收掉所有 host 再重開、再連一次。
    if (
      result instanceof Error &&
      this.hostProcesses !== null &&
      (await probeHost(endpoint)) !== 'absent' &&
      (await this.cleanUpUnusableHost(result))
    ) {
      result = await this.tryConnectHost();
      await retryUntil(Date.now() + (this.deps.sessionHostLaunchWaitMs ?? HOST_START_WAIT_MS));
    }
    if (result instanceof Error) {
      const failure = result;
      if ((await probeHost(endpoint)) === 'absent') {
        log.warn(
          `沒有 session host（${failure.message}），退回舊模式：daemon 自己開 PTY，daemon 重啟時 agent 會結束、改用 --resume 接回。`,
        );
        this.backend = localPtyBackend;
        this.setHostMode('legacy');
        return { kind: 'absent' };
      }
      this.backend = localPtyBackend;
      this.setHostMode('unusable');
      const mismatch =
        failure instanceof HostConnectError && failure.reason === 'protocol_mismatch';
      if (failure instanceof HostConnectError && failure.reason === 'unauthorized') {
        // 審查 W3：對方證明不了自己（token 不符，可能是別的程式占了 pipe）。報給 hub，面板的操作紀錄看得到。
        this.alerts.set(
          'session_host_unauthorized',
          `session host 證明不了自己（${failure.message}）。可能是別的程式占用了 ${endpoint.path}；新的 session 改由 daemon 自己開（daemon 重啟時會中斷）。`,
        );
      }
      return {
        kind: 'unusable',
        reason: mismatch
          ? '舊的 session host 還在跑（協定不相容），沒有重開，避免同一個對話有兩個 agent。等沒有 session 在跑時，重新安裝並加 --restart-session-host。'
          : `session host 還在但連不上（${failure.message}），沒有重開，避免同一個對話有兩個 agent。`,
        liveIds: null,
      };
    }
    const client = result;
    this.adoptHost(client);
    log.info(
      `已連上 session host ${client.hostVersion}（養著 ${client.sessions.length} 個 session）`,
    );
    return { kind: 'host', sessions: client.sessions };
  }

  /**
   * host 裡還在（活著或剛結束、還沒 release）的 session：重播輸出、載入快照接回。
   * 接不回（重播逾時等）重試一次（逾時加倍）；還是不行就**不殺、不重開**，標成錯誤留著（S2）。
   */
  private async reattachHostSessions(list: readonly HostSessionInfo[]): Promise<void> {
    const host = this.host;
    if (!host) return;
    for (const info of list) {
      // 這一輪途中 host 又斷了（或換了一個）：剩下的交給下一輪（W2）。
      if (this.host !== host || this.stopping) return;
      if (this.sessions.get(info.id)?.isAlive) continue;
      const entry = this.store.sessions.find((s) => s.sessionId === info.id);
      if (!entry) {
        // 不在本機清單上（例如已刪除）：沒人管的 agent 不留著。
        if (info.alive) log.warn(`session host 裡的 session ${info.id} 不在本機清單上，結束它`);
        if (!(await this.killHostSession(host, info))) {
          log.warn(`session host 沒有回報 ${info.id} 已結束；留著，下次再處理`);
        }
        continue;
      }
      const base =
        this.deps.sessionHostAttachTimeoutMs ?? attachTimeoutFor(info.seqEnd - info.seqStart);
      let lastError: unknown = null;
      for (const timeoutMs of [base, base * 2]) {
        if (this.host !== host) return;
        try {
          await this.attachSession(entry, info, timeoutMs);
          lastError = null;
          break;
        } catch (error) {
          lastError = error;
          log.warn(`接回 session ${info.id} 失敗（${errorMessage(error)}）`);
          const session = this.sessions.get(info.id);
          session?.detach();
          if (session && this.sessions.get(info.id) === session) {
            this.sessions.delete(info.id);
            this.sessionDirs.delete(info.id);
          }
          this.mcpSecrets.delete(info.id);
        }
      }
      if (lastError !== null && this.host === host) {
        this.blockSession(
          entry,
          `接不回 session host 裡還在跑的 agent（${errorMessage(lastError)}），沒有重開，避免同一個對話有兩個 agent。重新啟動 daemon 會再試一次。`,
        );
      }
    }
  }

  /**
   * 強制結束 host 裡的某個 session 並丟掉它的緩衝。先 attach 到最新位置才收得到結束通知。
   * 回傳有沒有真的收到結束（沒收到＝不知道 agent 還在不在，呼叫端不能當成已經沒了）。
   */
  private killHostSession(host: SessionHostClient, info: HostSessionInfo): Promise<boolean> {
    if (!info.alive) {
      host.release(info.id);
      return Promise.resolve(true);
    }
    return new Promise((resolve) => {
      const finish = (exited: boolean) => {
        clearTimeout(timer);
        host.unregister(info.id);
        if (exited) host.release(info.id);
        resolve(exited);
      };
      const timer = setTimeout(() => finish(false), ORPHAN_KILL_WAIT_MS);
      host.register(info.id, {
        onOutput: () => {},
        onExit: () => finish(true),
        onError: (error) => finish(error === 'unknown_session'),
      });
      host.attach(info.id, info.seqEnd);
      host.kill(info.id, 'SIGKILL');
    });
  }

  private async attachSession(
    entry: PersistedSession,
    info: HostSessionInfo,
    timeoutMs: number,
  ): Promise<void> {
    const { spec, sessionId } = entry;
    if (spec.accountProfile) this.accountProfiles.add(spec.accountProfile);
    const snapshot = readSnapshot(this.deps.config.dataDir, sessionId);
    const repo = await repoInfo(entry.cwd);
    const session = this.newManagedSession(entry, [], repo, {
      snapshot,
      cols: info.cols,
      rows: info.rows,
      timeoutMs,
    });
    this.sessions.set(sessionId, session);
    this.sessionDirs.set(sessionId, await realDir(entry.cwd));
    // MCP server 還拿著上一個 daemon 寫的密鑰檔：讀回來，派工工具才繼續能用。
    const secret = readMcpSecret(this.deps.config.dataDir, sessionId);
    if (secret) this.mcpSecrets.set(sessionId, secret);
    // 設定檔裡的 node 換成現在的（0.1.1 寫的自帶 node 已經不在，§21.10）：claude 重開 MCP server 才起得來。
    try {
      const node = this.deps.config.nodeBin ?? process.execPath;
      // 0.1.6 以前寫的設定檔沒有 hook 密鑰檔的 env（W5）：一起補上。
      if (repointMcpConfig(this.deps.config.dataDir, sessionId, node, this.hookServer.keyPath)) {
        log.info(`session ${sessionId} 的 MCP 設定檔已更新（node：${node}；補上 hook 密鑰檔）`);
      }
    } catch (error) {
      log.warn(`無法更新 session ${sessionId} 的 MCP 設定檔：${errorMessage(error)}`);
    }
    await session.ready;
    this.blocked.delete(sessionId);
    // daemon 崩潰（沒跑到 stop）時還在等的審批：hook 連線已斷，改成請在終端機回答（W6）。
    if (snapshot && !snapshot.approvalsHandedOff)
      this.addStaleApprovals(sessionId, snapshot.pendingApprovals);
    log.info(`已接回 session ${sessionId}（${info.alive ? '執行中' : '停機期間已結束'}）`);
  }

  private addStaleApprovals(sessionId: string, approvals: readonly SnapshotApproval[]): void {
    for (const approval of approvals) {
      if (this.staleApprovals.some((a) => a.id === approval.id)) continue;
      this.staleApprovals.push({
        ...approval,
        sessionId,
        toolInput: null,
        suggestions: [],
        message: 'Agent Board 重新啟動，請在終端機回答',
      });
    }
  }

  /** welcome 之後：快照裡的舊審批一律標成在終端機處理（hub 在 hello 裡已經對上帳）。 */
  private settleStaleApprovals(): void {
    for (const approval of this.staleApprovals.splice(0)) {
      this.send({
        type: 'approval.resolved',
        approvalId: approval.id,
        sessionId: approval.sessionId,
        by: 'terminal',
      });
    }
  }

  /** 不自動重開這個 session：留在清單，回報 hub 錯誤與原因（S1、S2）。 */
  private blockSession(entry: PersistedSession, reason: string): void {
    log.warn(`session ${entry.sessionId}：${reason}`);
    this.blocked.set(entry.sessionId, { entry, reason });
    if (this.hub.connected) {
      this.send({ type: 'session.runtime', session: this.blockedRuntime(entry, reason) });
    }
  }

  private blockedRuntime(entry: PersistedSession, reason: string): SessionRuntime {
    const snapshot = readSnapshot(this.deps.config.dataDir, entry.sessionId);
    return {
      id: entry.sessionId,
      cwd: entry.cwd,
      branch: entry.branch,
      worktreePath: entry.worktreePath,
      status: 'error',
      statusDetail: reason,
      claudeSessionId: entry.claudeSessionId,
      lastLines: [],
      inputReady: false,
      lastOutputAt: snapshot?.lastOutputAt ?? null,
      statusSince: new Date().toISOString(),
      contextTokens: snapshot?.contextTokens ?? null,
      contextWindow: null,
      repoRoot: null,
      repoCommonDir: null,
      endedAt: null,
    };
  }

  /** 使用者在網頁上停止一個被擋住的 session：只把它從清單移除（agent 若還在別處跑，這裡管不到）。 */
  private async endBlocked(sessionId: string): Promise<void> {
    const blocked = this.blocked.get(sessionId);
    if (!blocked) return;
    // 上一輪的 agent（快照記的 pid＋啟動時間）還在：先收掉，確定沒了才移除。不然之後按「接續」會開出第二個（N1）。
    const snapshot = readSnapshot(this.deps.config.dataDir, sessionId);
    if (snapshot && (await agentStillRunning(snapshot.agentPid, snapshot.agentStartedAt))) {
      const gone = await this.killOldAgent(sessionId, snapshot.agentPid!, snapshot.agentStartedAt);
      if (!gone) {
        const reason = `舊的 agent（pid ${snapshot.agentPid}）收不掉，沒有移除這個 session。請手動結束那個程序，或重新啟動 daemon。`;
        this.blocked.set(sessionId, { entry: blocked.entry, reason });
        this.send({ type: 'session.runtime', session: this.blockedRuntime(blocked.entry, reason) });
        return;
      }
    }
    if (!this.blocked.has(sessionId)) return;
    this.blocked.delete(sessionId);
    this.store.remove(sessionId);
    removeSnapshot(this.deps.config.dataDir, sessionId);
    this.recordEnded({
      ...this.blockedRuntime(blocked.entry, blocked.reason),
      endedAt: new Date().toISOString(),
    });
  }

  /**
   * 收掉上一輪還在跑的 agent：host 連著而且認得這個 session 就請 host 送 SIGKILL；否則直接對它的程序群組
   * 送 SIGKILL（PTY 子程序是 session leader，pid 即 process group）。回傳確定收掉了沒有。
   */
  private async killOldAgent(
    sessionId: string,
    pid: number,
    startedAt: string | null,
  ): Promise<boolean> {
    const host = this.host;
    if (host?.connected) {
      const info = (await host.list().catch(() => [])).find((s) => s.id === sessionId && s.alive);
      if (info && (await this.killHostSession(host, info))) return true;
    }
    for (const target of [-pid, pid]) {
      try {
        process.kill(target, 'SIGKILL');
        break;
      } catch {
        // 群組送不了（例如 Windows）就試程序本身
      }
    }
    const deadline = Date.now() + ORPHAN_KILL_WAIT_MS;
    while (Date.now() < deadline) {
      if (!(await agentStillRunning(pid, startedAt))) return true;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    return !(await agentStillRunning(pid, startedAt));
  }

  /**
   * 和 session host 的連線斷了（host 崩潰或被停掉）：它養的 agent 多半也結束了。這些 session 不算結束、
   * 留在本機清單，重新連（拉起）host 後接回還活著的，其他的用 --resume 重開；連不上就用舊模式開。
   */
  private handleHostLost(client: SessionHostClient): void {
    if (this.stopping || this.host !== client) return;
    log.error('session host 連線中斷，重新連線並接回 session');
    this.host = null;
    this.backend = localPtyBackend;
    this.inputHealth.reset();
    this.alerts.delete('session_host_input_stuck');
    for (const session of [...this.sessions.values()]) {
      if (!session.detachable || !session.isAlive) continue;
      session.detach();
      this.sessions.delete(session.id);
      this.sessionDirs.delete(session.id);
    }
    void this.recoverFromHostLoss();
  }

  private async recoverFromHostLoss(): Promise<void> {
    if (this.recoveringHost) {
      // 正在接回時又斷了：這一輪結束後再跑一輪（W2）。
      this.recoverAgain = true;
      return;
    }
    this.recoveringHost = true;
    try {
      do {
        this.recoverAgain = false;
        const outcome = await this.connectSessionHost(
          this.deps.sessionHostRecoverWaitMs ??
            this.deps.sessionHostLaunchWaitMs ??
            SESSION_HOST_RECOVER_WAIT_MS,
        );
        if (this.stopping) return;
        if (outcome.kind === 'host') await this.reattachHostSessions(outcome.sessions);
        else if (outcome.kind === 'unusable') {
          this.resumeBlock = { reason: outcome.reason, liveIds: outcome.liveIds };
        }
        if (this.recoverAgain) continue;
        await this.resumePersistedSessions();
        for (const session of this.sessions.values()) {
          if (session.isAlive) this.send({ type: 'session.runtime', session: session.runtime() });
        }
      } while (this.recoverAgain && !this.stopping);
    } catch (error) {
      log.error(`session host 中斷後的接回失敗：${errorMessage(error)}`);
    } finally {
      this.recoveringHost = false;
    }
  }

  /** 狀態快照落地（只有 session host 模式需要：舊模式 daemon 一停 agent 就結束了）。 */
  private saveSnapshot(sessionId: string, approvalsHandedOff = false): void {
    const session = this.sessions.get(sessionId);
    if (!session?.detachable || !session.isAlive) return;
    const pending = this.approvals.pending().filter((approval) => approval.sessionId === sessionId);
    const snapshot: SessionSnapshotInput = {
      ...session.stateSnapshot(),
      pendingApprovalIds: pending.map((approval) => approval.id),
      // 不含工具輸入（快照不存 prompt、工具輸入）。
      pendingApprovals: pending.map(({ id, kind, toolName, matchedRule, createdAt }) => ({
        id,
        kind,
        toolName,
        matchedRule,
        createdAt,
      })),
      approvalsHandedOff,
    };
    writeSnapshot(this.deps.config.dataDir, snapshot);
  }

  private downMarker(): string | null {
    try {
      return downMarkerPath(this.hookServer.path);
    } catch {
      return null;
    }
  }

  /** hook CLI 看這個記號決定連不上時要不要重試（剛停＝重啟中）。 */
  private writeDownMarker(): void {
    const marker = this.downMarker();
    if (!marker) return;
    try {
      writeFileSync(marker, `${new Date().toISOString()}\n`, { mode: 0o600 });
    } catch (error) {
      log.warn(`無法寫入 daemon 停止記號：${errorMessage(error)}`);
    }
  }

  private clearDownMarker(): void {
    const marker = this.downMarker();
    if (marker) rmSync(marker, { force: true });
  }

  // ── hub ──────────────────────────────────────────────────

  private send(message: DaemonToHub): void {
    this.hub.send(message);
  }

  /** 帶 onlyIfStatus 的 terminal.signal 回報有沒有送（hub 送了才清派工工作）。 */
  private signalResult(
    sessionId: string,
    signal: Extract<DaemonToHub, { type: 'terminal.signalResult' }>['signal'],
    sent: boolean,
    status: Extract<DaemonToHub, { type: 'terminal.signalResult' }>['status'],
  ): void {
    this.send({ type: 'terminal.signalResult', sessionId, signal, sent, status });
  }

  /**
   * claude 自動更新後重新偵測認得的參數（§26.10）：版本變了才重跑 `claude --help`。新開、接續、daemon 接回的 claude
   * 立刻用新結果；hub 與網頁看到的要等下一次 hello（daemon 重新連上 hub）才更新——在那之前 hub 可能照舊結果
   * 送出這台其實不支援的參數，由這裡（buildClaudeArgs）擋掉，不會讓 session 開不起來。
   */
  private async refreshClaudeFlags(): Promise<void> {
    if (!this.capabilities) return;
    // Codex 的模型目錄同一個時機看（§26.11）：版本變了、或上次沒抓到才重跑 `codex debug models`。
    await this.refreshCodexModels(false);
    const version = await probeClaudeVersion(this.deps.config.claudeBin, this.childEnv());
    if (version === null || version === this.capabilities.claudeVersion) return;
    const claudeFlags = await probeClaudeFlags(this.deps.config.claudeBin, this.childEnv());
    log.info(`claude 版本 ${this.capabilities.claudeVersion ?? '?'} → ${version}，重新偵測參數`);
    this.capabilities = { ...this.capabilities, claudeVersion: version, claudeFlags };
    this.reportCapabilities();
  }

  /** 同一時間只抓一次（開機的背景抓與 10 分鐘計時器可能撞在一起）。 */
  private codexRefresh: Promise<void> | null = null;

  /** Codex 模型目錄（§26.11）：在背景抓，有變就存快取並送給 hub。`force`：開機後第一次一定抓。 */
  private refreshCodexModels(force: boolean): Promise<void> {
    const codexBin = this.deps.config.codexBin;
    if (!codexBin || !this.capabilities || this.stopping) return Promise.resolve();
    this.codexRefresh ??= (async () => {
      const codex = await refreshCodexCapabilities(
        this.capabilities!,
        codexBin,
        this.childEnv(),
        undefined,
        force,
      ).catch((error: unknown) => {
        log.warn(`重新偵測 codex 失敗：${errorMessage(error)}`);
        return null;
      });
      if (!codex || !this.capabilities || this.stopping) return;
      this.capabilities = { ...this.capabilities, ...codex };
      if (codex.codexModels) saveCodexModelsCache(this.deps.config.dataDir, codex.codexModels);
      this.reportCapabilities();
    })().finally(() => {
      this.codexRefresh = null;
    });
    return this.codexRefresh;
  }

  /** hello 時送給 hub 的那份；之後 capabilities 換了就送 daemon.capabilities（連線中才送，斷線的話下次 hello 會帶）。 */
  private reportedCapabilities: MachineCapabilities | null = null;

  private reportCapabilities(): void {
    if (!this.capabilities || this.capabilities === this.reportedCapabilities) return;
    if (!this.hub.connected) return;
    this.reportedCapabilities = this.capabilities;
    this.send({ type: 'daemon.capabilities', capabilities: this.capabilities });
  }

  private buildHello(): Extract<DaemonToHub, { type: 'daemon.hello' }> {
    if (!this.capabilities) throw new Error('capabilities 尚未就緒');
    this.reportedCapabilities = this.capabilities;
    const hostState = this.sessionHostState;
    // hello 已經帶了：之後狀態有變才送 sessionHost.status。
    this.reportedHostState = JSON.stringify(hostState);
    return {
      type: 'daemon.hello',
      name: this.deps.config.machineName,
      os: MachineOs.parse(process.platform),
      version: APP_VERSION.version,
      capabilities: this.capabilities,
      sessions: [
        ...[...this.sessions.values()].filter((s) => s.isAlive).map((s) => s.runtime()),
        ...[...this.blocked.values()].map(({ entry, reason }) =>
          this.blockedRuntime(entry, reason),
        ),
      ],
      pendingApprovals: [...this.approvals.pending(), ...this.staleApprovals],
      features: [
        DAEMON_FEATURES.signalGuard,
        DAEMON_FEATURES.memory,
        DAEMON_FEATURES.search,
        // 偵測到 codex 才宣告：hub 只把 Codex 的 spec 送給有這個旗標的 daemon（§19）。
        ...(this.capabilities.codexVersion ? [DAEMON_FEATURES.codex] : []),
        // 交叉審查（Codex 第二輪）：產生 diff、跑審查。
        DAEMON_FEATURES.review,
        // 不是 git 的資料夾一鍵 git init（CONTRACTS §24）。
        DAEMON_FEATURES.gitInit,
        // 新增 session 的推理強度與備援模型（CONTRACTS §26）。
        DAEMON_FEATURES.modelOptions,
        // Codex 推理強度依模型目錄驗、收 xhigh／max／ultra（CONTRACTS §26.11）。
        DAEMON_FEATURES.codexEffortsByModel,
        // 團隊模式（CONTRACTS §27）：認得 SessionSpec.teamLead，啟動時帶固定的隊長守則。
        DAEMON_FEATURES.teamMode,
        // 機器面板「重啟 session host」與 sessionHost.status（CONTRACTS §20.8）。
        DAEMON_FEATURES.sessionHostRestart,
        // 傳檔案給 agent（CONTRACTS §29）。
        DAEMON_FEATURES.upload,
      ],
      sessionHost: hostState,
      // 發版與自動更新（CONTRACTS §21）
      protocolVersion: this.deps.config.protocolVersionOverride ?? PROTOCOL_VERSION,
      buildId: APP_VERSION.buildId,
      platform: platformKey(process.platform, process.arch),
      previousVersion: this.updater.previousVersion,
      hostsHub: this.updater.hostsHub,
      // Node 版本只供 hub 擋太舊的機器（node_too_old，§21.10）；原生模組是 N-API，不比 ABI。
      nodeVersion: this.deps.config.nodeVersionOverride ?? process.versions.node,
      nodeAbi: this.deps.config.nodeVersionOverride ? '0' : process.versions.modules,
      update: this.updater.state,
    };
  }

  private handleAuthRejected(): void {
    if (this.revokedTimer || this.stopping) return;
    this.revokedTimer = setTimeout(() => {
      this.revokedTimer = null;
      const alive = [...this.sessions.values()].filter((s) => s.isAlive);
      log.error(`token 持續被 hub 拒絕，機器應已被移除：停止本機 ${alive.length} 個 session。`);
      for (const session of alive) session.terminate();
    }, this.deps.revokedGraceMs ?? REVOKED_GRACE_MS);
    this.revokedTimer.unref();
  }

  private clearRevokedTimer(): void {
    if (this.revokedTimer) clearTimeout(this.revokedTimer);
    this.revokedTimer = null;
  }

  private handleHubDisconnected(): void {
    this.usageReportedOnConnect = false;
    // 重連後再回填一次全部歷史（hub 依保存規則合併，重送不會多算）。
    this.historySend = newHistorySendState();
    this.historyPending.clear();
    this.hubUsageHistory = false;
    // hub 重連後會重新訂閱（CONTRACTS §6.1），這裡回到沒人看的狀態。
    this.resources.stop();
    this.deepSearch.cancelAll();
    for (const session of this.sessions.values()) session.unsubscribe();
    this.pendingSubscribes.clear();
    this.settleDispatchRequests(
      'hub_unreachable: Agent Board lost its connection to the hub. Try again in a minute.',
    );
  }

  private handleHubMessage(message: HubToDaemon): void {
    switch (message.type) {
      case 'hub.welcome':
        this.clearRevokedTimer();
        this.hubUsageHistory = message.usageHistory === true;
        // 設定變更時 hub 會重送 welcome；用量每條連線只需要補報一次。
        this.applyHubSettings(
          message.dangerRules,
          message.stuckMinutes,
          message.dispatch === true,
          message.memory === true,
        );
        // Codex 掛 MCP（審查 S3）：只記在記憶體，hub 沒明確開就不掛（daemon 重啟、還沒連上前一律不掛）。
        this.codexMcpEnabled = message.codexMcp === true;
        // hello 送出後、連上前 capabilities 換了（背景抓的 Codex 目錄剛好抓完）：補送（§26.11）。
        this.reportCapabilities();
        for (const runtime of this.store.endedRuntimes) this.deliverEnded(runtime);
        // 斷線期間跑完的審查結果補送。
        this.reviews.flush();
        this.settleStaleApprovals();
        for (const [code, text] of this.alerts) {
          this.send({ type: 'daemon.alert', code, message: text.slice(0, 1000) });
        }
        // 自動更新（§21.3）：健康檢查看 daemon-status.json；目標交給 SelfUpdater 判斷。
        writeDaemonStatus(this.deps.config.dataDir, { ...APP_VERSION, connected: true }).catch(
          (error: unknown) => log.warn(`寫不進 daemon 狀態檔：${errorMessage(error)}`),
        );
        this.updater.onConnected();
        if (message.release !== undefined) this.updater.onTarget(message.release, false);
        if (!this.usageReportedOnConnect) {
          this.usageReportedOnConnect = true;
          void this.reportUsage();
        }
        return;
      case 'release.target':
        this.updater.onTarget(message.target, message.force);
        return;
      case 'release.rollback':
        void this.updater.rollback();
        return;
      case 'usage.historyAck': {
        // hub 寫進資料庫才記成「送過」；失敗（ok: false）下次回報再送（CONTRACTS §28.2）。
        const commit = this.historyPending.get(message.id);
        this.historyPending.delete(message.id);
        if (message.ok) commit?.();
        return;
      }
      case 'sessionHost.restart':
        void this.restartHostService();
        return;
      case 'daemon.rejected':
        // 協定不相容（§21.4）：HubClient 已改成每 5 分鐘重試；太舊的話照 hub 給的版本自己更新（下載走 HTTP）。
        if (message.reason === 'needs_update') this.updater.onTarget(message.release, false);
        return;
      case 'session.create':
        void this.createSession(message.requestId, message.sessionId, message.spec);
        return;
      case 'session.teamLead': {
        // 團隊模式（§27，審查 W3）：只改本機清單裡的 spec，下次 daemon 重啟接回才用；正在跑的 agent 不受影響。
        const entry = this.store.sessions.find((s) => s.sessionId === message.sessionId);
        if (!entry) return;
        const spec = { ...entry.spec };
        if (message.teamLead) spec.teamLead = message.teamLead;
        else delete spec.teamLead;
        this.store.patch(message.sessionId, { spec });
        return;
      }
      case 'session.stop':
        if (this.blocked.has(message.sessionId)) {
          void this.endBlocked(message.sessionId);
          return;
        }
        this.withSession(message.sessionId, message.type, (s) => s.terminate());
        return;
      case 'terminal.subscribe': {
        const id = message.sessionId;
        const creating = this.creating.get(id);
        if (!this.sessions.has(id) && creating) {
          // 新 session：網頁比 daemon 登記早一步訂閱。等開好再訂（期間取消訂閱就不訂）。
          this.pendingSubscribes.add(id);
          void creating
            .finally(() => {
              if (this.pendingSubscribes.delete(id)) this.sessions.get(id)?.subscribe();
            })
            .catch(() => {});
          return;
        }
        this.withSession(id, message.type, (s) => s.subscribe());
        return;
      }
      case 'terminal.unsubscribe':
        if (this.pendingSubscribes.delete(message.sessionId)) return;
        this.withSession(message.sessionId, message.type, (s) => s.unsubscribe());
        return;
      case 'terminal.input':
        this.withSession(message.sessionId, message.type, (s) => {
          s.write(message.data);
          // 輸入健康偵測（事故 9）：只看 host 模式的 Claude、在等輸入的 session。
          this.inputHealth.onInput(
            s.id,
            message.data,
            s.detachable && s.agent === 'claude' && s.awaitingTyping,
          );
        });
        return;
      case 'terminal.resize':
        this.withSession(message.sessionId, message.type, (s) =>
          s.resize(message.cols, message.rows),
        );
        return;
      case 'terminal.signal': {
        const guarded = message.onlyIfStatus !== undefined;
        const s = this.sessions.get(message.sessionId);
        if (!s) {
          log.warn(`${message.type}：找不到 session ${message.sessionId}`);
          if (guarded) this.signalResult(message.sessionId, message.signal, false, null);
          return;
        }
        // 全部暫停「立刻中斷」：hub 以為在跑，這裡再確認一次（正要轉權限請求時 Esc 會變成拒絕）。
        const status = s.runtime().status;
        if (guarded && status !== message.onlyIfStatus) {
          log.info(
            `terminal.signal：session ${message.sessionId} 狀態是 ${status}，不是 ${message.onlyIfStatus}，不送`,
          );
          this.signalResult(message.sessionId, message.signal, false, status);
          return;
        }
        if (message.signal === 'escape') s.write('\x1b');
        else if (message.signal === 'ctrl_c') s.write('\x03');
        else s.terminate();
        if (guarded) this.signalResult(message.sessionId, message.signal, true, status);
        return;
      }
      case 'approval.decide':
        if (!this.approvals.decide(message.approvalId, message.sessionId, message.decision)) {
          log.warn(`approval ${message.approvalId} 已不在等待，忽略此決定`);
        }
        return;
      case 'resources.watch':
        this.resources.setWatching(message.watching);
        return;
      case 'fs.list':
        void listDirectory(message.requestId, message.path).then((result) => this.send(result));
        return;
      case 'fs.mkdir':
        void makeDirectory(message.requestId, message.parent, message.name).then((result) =>
          this.send(result),
        );
        return;
      case 'fs.gitInit':
        void this.gitInit(message.requestId, message.path);
        return;
      case 'upload.write':
        void this.writeUpload(message);
        return;
      case 'session.inspect':
      case 'session.purge':
      case 'session.transcript':
        void this.handleSessionFiles(message);
        return;
      case 'search.request':
        void this.deepSearch.start(message);
        return;
      case 'search.cancel':
        this.deepSearch.cancel(message.searchId);
        return;
      // 交叉審查（Codex 第二輪）：prepare 只跑 git；run 是 GM 按確認或隊長 request_review 之後 hub 送來的。
      case 'review.prepare':
        void this.reviews.prepare(message).then((reply) => this.send(reply));
        return;
      case 'review.run':
        this.reviews.run(message);
        return;
      case 'review.cancel':
        this.reviews.cancel(message.reviewId);
        return;
      case 'dispatch.reply': {
        const pending = this.dispatchRequests.get(message.requestId);
        if (!pending) return;
        clearTimeout(pending.timer);
        this.dispatchRequests.delete(message.requestId);
        pending.resolve({ ok: message.ok, text: message.text });
        return;
      }
      default:
        message satisfies never;
    }
  }

  /** 封存與刪除（CONTRACTS §9）：例外一律變成 error 回給 hub，不讓它等到逾時。 */
  private async handleSessionFiles(
    message: Extract<
      HubToDaemon,
      { type: 'session.inspect' | 'session.purge' | 'session.transcript' }
    >,
  ): Promise<void> {
    const { requestId } = message;
    const configDir = this.deps.config.claudeConfigDir;
    try {
      switch (message.type) {
        case 'session.inspect': {
          const inspect = await inspectSession(message.target, configDir);
          this.send({ type: 'session.inspectResult', requestId, inspect, error: null });
          return;
        }
        case 'session.purge':
          await this.purgeSerialized(message);
          return;
        case 'session.transcript': {
          const page = await readTranscript(
            claudeConfigFor(message.accountProfile, configDir),
            message.claudeSessionId,
            { cursor: message.cursor, limit: message.limit, query: message.query },
          );
          this.send({ type: 'session.transcriptResult', requestId, page, error: null });
          return;
        }
      }
    } catch (error) {
      const text = errorMessage(error);
      log.warn(`${message.type} 失敗：${text}`);
      if (message.type === 'session.inspect') {
        this.send({ type: 'session.inspectResult', requestId, inspect: null, error: text });
      } else if (message.type === 'session.purge') {
        this.send({ type: 'session.purgeResult', requestId, result: null, error: text });
      } else {
        this.send({ type: 'session.transcriptResult', requestId, page: null, error: text });
      }
    }
  }

  /** 同一個 id 的 purge 依序執行，不讓兩次清理交錯。 */
  private purgeSerialized(message: Extract<HubToDaemon, { type: 'session.purge' }>): Promise<void> {
    const id = message.target.sessionId;
    const run = (this.purgeChains.get(id) ?? Promise.resolve()).then(() => this.purgeOnce(message));
    const tail = run.then(
      () => undefined,
      () => undefined,
    );
    this.purgeChains.set(id, tail);
    void tail.then(() => {
      if (this.purgeChains.get(id) === tail) this.purgeChains.delete(id);
    });
    return run;
  }

  /**
   * hub 已保證 session 結束了；萬一 PTY 還活著或正在開（例如刪除期間被接續），
   * 回 error 'session_active'，什麼都不清、不殺（§9.6）。
   */
  private async purgeOnce(message: Extract<HubToDaemon, { type: 'session.purge' }>): Promise<void> {
    const { requestId, target, options } = message;
    const id = target.sessionId;
    // 先驗證再忘掉 session：accountProfile 不合法就整個拒絕，本機清單保持原樣。
    if (options.removeTranscript) {
      claudeConfigFor(target.accountProfile, this.deps.config.claudeConfigDir);
    }
    const dirs = [
      ...new Set(
        await Promise.all(
          [target.worktreePath, target.cwd]
            .filter((dir): dir is string => dir !== null)
            .map(realDir),
        ),
      ),
    ];
    // 從這裡到登記 purging 之間沒有 await：檢查與登記不會被建立插隊。
    if (this.sessions.get(id)?.isAlive || this.creating.has(id)) {
      log.warn(`session ${id} 還在執行，不清理`);
      this.send({ type: 'session.purgeResult', requestId, result: null, error: 'session_active' });
      return;
    }
    this.purging.add(id);
    this.purgingDirs.set(id, dirs);
    // 同一個同步區段：清理中的資料夾裡有其他活著或建立中的 session → 不清，撤銷登記。
    // createSessionOnce 也是「先查 purgingDirs、再登記 sessionDirs」同步完成，誰先誰後都看得到對方。
    const busy = [...this.sessionDirs].find(
      ([other, dir]) =>
        other !== id &&
        (this.sessions.get(other)?.isAlive === true || this.creating.has(other)) &&
        within(dir, dirs),
    );
    if (busy) {
      this.purging.delete(id);
      this.purgingDirs.delete(id);
      log.warn(`清理範圍裡有執行中的 session ${busy[0]}，不清理 ${id}`);
      this.send({ type: 'session.purgeResult', requestId, result: null, error: 'session_active' });
      return;
    }
    try {
      this.forgetSession(id);
      const result = await purgeSession(target, options, this.deps.config.claudeConfigDir);
      this.send({ type: 'session.purgeResult', requestId, result, error: null });
    } finally {
      this.purging.delete(id);
      this.purgingDirs.delete(id);
    }
  }

  /** realCwd（已 realpath）等於或落在清理中的資料夾裡。同步，讓檢查與登記在同一個區段。 */
  private inPurgingDir(realCwd: string): boolean {
    for (const dirs of this.purgingDirs.values()) {
      if (within(realCwd, dirs)) return true;
    }
    return false;
  }

  /** hub 要永久刪除：本機清單（接回清單、還沒送出的結果、留著給人看的畫面）都忘掉這個 id。 */
  private forgetSession(sessionId: string): void {
    const session = this.sessions.get(sessionId);
    session?.dispose();
    this.sessions.delete(sessionId);
    this.sessionDirs.delete(sessionId);
    this.dropMcp(sessionId);
    this.blocked.delete(sessionId);
    removeSnapshot(this.deps.config.dataDir, sessionId);
    this.approvals.cancelSession(sessionId);
    if (this.store.sessions.some((s) => s.sessionId === sessionId)) this.store.remove(sessionId);
    this.store.removeEnded(sessionId);
  }

  private withSession(id: string, action: string, fn: (session: ManagedSession) => void): void {
    const session = this.sessions.get(id);
    if (!session) {
      log.warn(`${action}：找不到 session ${id}`);
      return;
    }
    fn(session);
  }

  private applyHubSettings(
    dangerRules: string[],
    stuckMinutes: number,
    dispatch: boolean,
    memory: boolean,
  ): void {
    this.dangerRules = dangerRules;
    this.stuckMinutes = stuckMinutes;
    // 只影響之後開的 PTY；已經掛著的工具呼叫時由 hub 回「已關閉」。
    this.dispatchEnabled = dispatch;
    this.memoryEnabled = memory;
    this.store.setHubSettings(dangerRules, stuckMinutes, dispatch, memory);
    for (const session of this.sessions.values()) session.setStuckMinutes(stuckMinutes);
  }

  // ── session 生命週期 ─────────────────────────────────────

  private createSession(requestId: string, sessionId: string, spec: SessionSpec): Promise<void> {
    // hub 重送同一個 session.create 時不可開第二個 PTY。
    const task = (this.creating.get(sessionId) ?? Promise.resolve()).then(() =>
      this.createSessionOnce(requestId, sessionId, spec),
    );
    const tracked = task.finally(() => {
      if (this.creating.get(sessionId) === tracked) this.creating.delete(sessionId);
    });
    this.creating.set(sessionId, tracked);
    return tracked;
  }

  private async createSessionOnce(
    requestId: string,
    sessionId: string,
    spec: SessionSpec,
  ): Promise<void> {
    const existing = this.sessions.get(sessionId);
    if (existing?.isAlive) {
      this.send({ type: 'session.created', requestId, session: existing.runtime() });
      return;
    }
    let worktree: WorktreeInfo | null = null;
    try {
      if (this.stopping) throw new Error('daemon 正在關閉');
      // 上一輪的 agent（快照記的 pid＋啟動時間）還在跑：再開一個就是同一個對話兩個 agent（N1）。
      const previous = readSnapshot(this.deps.config.dataDir, sessionId);
      if (previous && (await agentStillRunning(previous.agentPid, previous.agentStartedAt))) {
        throw new Error(
          `這個 session 上一輪的 agent（pid ${previous.agentPid}）還在跑，不能再開一個。請先在畫布上停止它（會結束那個程序），或重新啟動 daemon 讓它接回。`,
        );
      }
      const realCwd = await realDir(spec.cwd);
      // 同步區段：查清理中的資料夾、登記自己（與 purgeOnce 對稱）。
      if (this.purging.has(sessionId) || this.inPurgingDir(realCwd)) {
        throw new Error('session_deleting');
      }
      this.sessionDirs.set(sessionId, realCwd);
      const agent = agentOf(spec);
      this.assertCanLaunch(agent);
      assertDirectory(spec.cwd);
      if (spec.useWorktree) worktree = await createWorktree(spec.cwd, spec.name, sessionId);
      // Codex 的 hook 用 -c 在啟動時帶入，不寫任何設定檔（§19.2）。
      if (agent === 'claude') await this.installHooksOrThrow(worktree?.cwd ?? spec.cwd);
      else this.assertNoCodexProjectHooks(worktree?.cwd ?? spec.cwd);
      const persisted: PersistedSession = {
        sessionId,
        spec: { ...spec, firstPrompt: null },
        // Codex 不能指定新對話的 id：等 SessionStart 回報 thread id。
        claudeSessionId: spec.resumeClaudeSessionId ?? (agent === 'codex' ? null : randomUUID()),
        cwd: worktree?.cwd ?? spec.cwd,
        branch: worktree?.branch ?? (await currentBranch(spec.cwd)),
        // 接續舊對話時 hub 把原 worktree 當 cwd 傳來，worktreePath 不能因此變成 null。
        worktreePath:
          worktree?.worktreePath ??
          (spec.resumeClaudeSessionId ? await findLinkedWorktree(spec.cwd) : null),
        pendingFirstPrompt: spec.firstPrompt,
        createdAt: new Date().toISOString(),
      };
      // 已結束的同一個 session 被接續（/api/sessions/:id/resume）：換成新的 PTY 與畫面。
      if (existing) {
        existing.dispose();
        this.sessions.delete(sessionId);
      }
      const session = await this.launch(
        persisted,
        spec.resumeClaudeSessionId
          ? { resumeId: spec.resumeClaudeSessionId }
          : { newSessionId: persisted.claudeSessionId },
      );
      if (this.codexPromptDelivered.delete(sessionId)) persisted.pendingFirstPrompt = null;
      this.store.upsert(persisted);
      this.send({ type: 'session.created', requestId, session: session.runtime() });
    } catch (error) {
      if (worktree) {
        await removeWorktree(worktree).catch((cleanupError: unknown) =>
          log.warn(`清除 worktree 失敗：${errorMessage(cleanupError)}`),
        );
      }
      // 沒開起來：不留登記（同 id 還留著已結束的畫面時，它本來就不算活著）。
      if (!this.sessions.get(sessionId)?.isAlive) this.sessionDirs.delete(sessionId);
      this.codexPromptDelivered.delete(sessionId);
      this.send({ type: 'session.createFailed', requestId, error: errorMessage(error) });
    }
  }

  private agentBin(agent: AgentKind): string {
    return agent === 'codex' ? (this.deps.config.codexBin ?? 'codex') : this.deps.config.claudeBin;
  }

  private assertCanLaunch(agent: AgentKind): void {
    // 審查 W5：Codex 的 hook 指令用 POSIX 單引號，Windows 的 cmd 讀不懂，危險指令檢查會失效。hub 也會擋，這裡是保險。
    if (agent === 'codex' && process.platform === 'win32') {
      throw new Error(
        'Windows 上還不能開 Codex session：Codex 的 hook 指令在 cmd 下會壞（危險指令檢查會失效）。請改用 Claude Code。',
      );
    }
    const env = this.childEnv();
    findExecutable(this.agentBin(agent), env);
    findHook(this.deps.config.hookBin, env);
  }

  /**
   * 專案自己有 Codex hook 設定就不開（§19.2）：`--dangerously-bypass-hook-trust` 會讓它們不經確認就執行。
   * 只看檔案在不在，不讀內容。
   */
  private assertNoCodexProjectHooks(cwd: string): void {
    const env = this.childEnv();
    const found = codexProjectHookFiles(cwd, env.HOME || homedir());
    if (found.length === 0) return;
    throw new Error(
      `這個資料夾有專案自己的 Codex 設定（${found.join('、')}），中控台開 Codex 會略過 hook 信任確認、` +
        '讓裡面的 hook 不經你確認就執行。請先在終端機用 codex 手動信任，或移除這些檔案再開。',
    );
  }

  private async resumePersistedSessions(): Promise<void> {
    if (this.store.sessions.length === 0) return;
    try {
      await this.resumeEach();
    } finally {
      this.codexThreads = null;
    }
  }

  /** 重啟時 Codex 有對話紀錄的 thread id：只掃一次 `sessions/` 的檔名，所有 Codex session 共用。 */
  private codexThreads: Promise<Set<string>> | null = null;

  private async resumeEach(): Promise<void> {
    // 上一輪的 agent 還在不在：一次查完（Windows 只開一次 PowerShell，審查 W1）。
    const live = await this.liveAgents(this.store.sessions.map((s) => s.sessionId));
    for (const entry of [...this.store.sessions]) {
      // 已經從 session host 接回的、被擋住的不用再開。
      if (this.sessions.has(entry.sessionId) || this.blocked.has(entry.sessionId)) continue;
      // host 可能還養著上一輪的 agent（S1）：不自動重開。
      const block = this.resumeBlock;
      if (block && (block.liveIds === null || block.liveIds.has(entry.sessionId))) {
        this.blockSession(entry, block.reason);
        continue;
      }
      // 上一輪的 agent（快照記的 pid＋啟動時間）還在跑：不重開（S1）。
      const snapshot = readSnapshot(this.deps.config.dataDir, entry.sessionId);
      if (snapshot && live.get(entry.sessionId)) {
        this.blockSession(
          entry,
          `上一個 agent（pid ${snapshot.agentPid}）還在跑，沒有重開，避免同一個對話有兩個 agent。`,
        );
        continue;
      }
      try {
        this.assertCanLaunch(agentOf(entry.spec));
      } catch (error) {
        // 環境問題（PATH 沒設好之類）修好就能接回，清單要留著；這次只是不開。
        log.error(`這次不接回 session ${entry.sessionId}：${errorMessage(error)}`);
        continue;
      }
      try {
        assertDirectory(entry.cwd);
      } catch (error) {
        // 接不回來就從清單移除，否則每次重啟都再失敗一次。hub 由 hello 得知它不在了。
        log.error(`無法接回 session ${entry.sessionId}：${errorMessage(error)}`);
        this.store.remove(entry.sessionId);
        continue;
      }
      try {
        if (agentOf(entry.spec) === 'claude') await this.installHooksOrThrow(entry.cwd);
        else this.assertNoCodexProjectHooks(entry.cwd);
      } catch (error) {
        // 使用者修好設定檔就能接回，清單留著；沒裝上 hook 不可開 PTY。
        log.error(`這次不接回 session ${entry.sessionId}：${errorMessage(error)}`);
        continue;
      }
      try {
        await this.launch(entry, await this.restartHow(entry));
      } catch (error) {
        if (errorMessage(error).includes('session_exists')) {
          // host 裡同一個 id 還活著（S2）：不能再開一個，也不能從清單刪掉。
          this.blockSession(
            entry,
            'session host 裡同一個 session 的 agent 還在跑，沒有重開。重新啟動 daemon 會再試著接回。',
          );
          continue;
        }
        log.error(`無法接回 session ${entry.sessionId}：${errorMessage(error)}`);
        this.store.remove(entry.sessionId);
      }
    }
  }

  /**
   * 重啟接回時用 --resume 還是重新開始。開了之後一句話都沒說的 session 沒有對話紀錄，
   * --resume 會讓 claude 直接結束（exit 1），卡片就變錯誤；這種情況用同一個 id 以 --session-id
   * 重新開始，沒送出的第一句提示也會照常送。
   */
  private async restartHow(
    entry: PersistedSession,
  ): Promise<{ resumeId: string } | { newSessionId: string | null }> {
    if (agentOf(entry.spec) === 'codex') {
      // Codex：知道 thread id 而且有對話紀錄才 `codex resume <id>`，否則重新開始（沒送出的第一句照常帶）。
      const id = entry.claudeSessionId;
      this.codexThreads ??= codexThreadIds(codexHome(this.childEnv()));
      if (id && (await this.codexThreads).has(id.toLowerCase())) return { resumeId: id };
      log.warn(`Codex session ${entry.sessionId} 沒有對話紀錄，改為重新開始`);
      return { newSessionId: null };
    }
    if (entry.claudeSessionId === null) return { newSessionId: randomUUID() };
    const configDir = claudeConfigFor(entry.spec.accountProfile, this.deps.config.claudeConfigDir);
    const files = await findTranscriptFiles(configDir, entry.claudeSessionId);
    if (files.jsonl.length > 0) return { resumeId: entry.claudeSessionId };
    log.warn(`session ${entry.sessionId} 沒有對話紀錄，改為重新開始（不用 --resume）`);
    return { newSessionId: entry.claudeSessionId };
  }

  /** hook 沒裝上時危險指令檢查不會執行，各種權限模式都不開 PTY（CONTRACTS §4.1）。 */
  private async installHooksOrThrow(cwd: string): Promise<void> {
    try {
      // 與刪除時的 hook 移除共用同一把鎖（§9.6）。
      await withFileLock(await hookSettingsLockKey(cwd), () => this.deps.installHooks(cwd));
    } catch (error) {
      throw new Error(
        `無法安裝 hook 設定（${errorMessage(error)}）。請修好 ${cwd}/.claude/settings.local.json，再重新開啟 session。`,
      );
    }
  }

  private async launch(
    entry: PersistedSession,
    how: { resumeId: string } | { newSessionId: string | null },
    options: { noMcp?: boolean } = {},
  ): Promise<ManagedSession> {
    const { spec, sessionId } = entry;
    // 接續同一個 session：上一輪還沒送出的結果已不適用，不可蓋掉新的狀態。
    this.store.removeEnded(sessionId);
    this.blocked.delete(sessionId);
    // 舊模式不寫快照：上一輪留下的（記著舊 agent 的 pid）作廢。
    if (this.backend.kind === 'local') removeSnapshot(this.deps.config.dataDir, sessionId);
    if (spec.accountProfile) {
      this.accountProfiles.add(spec.accountProfile);
      this.store.rememberAccountProfile(spec.accountProfile);
    }

    const agent = agentOf(spec);
    let args: string[];
    let launchEntry = entry;
    // 這台帶不了而沒帶的模型參數（§26.11）：回報 hub 清掉記錄，畫面才不會顯示沒生效的值。
    const dropped = new Set<'effort' | 'fallbackModel'>();
    const withMcp = !options.noMcp && this.codexMcpEnabled && !this.codexMcpBroken;
    if (agent === 'codex') {
      // 第一句用官方的 `codex [PROMPT]` 帶入（不必等 SessionStart 再打字）。
      // 派工／進度卡工具（Codex 第二輪）：同一支 MCP server、同一套密鑰，用 -c 帶入（不寫 ~/.codex）。
      // 本機清單裡的第一句等 Codex 回報 UserPromptSubmit 才清（handleHook）：開起來就崩潰的話，重啟會再帶一次。
      const resumeId = 'resumeId' in how ? how.resumeId : null;
      args = buildCodexArgs({
        resumeId,
        permissionMode: spec.permissionMode,
        readOnly: spec.readOnly,
        model: spec.model,
        effort: spec.effort ?? null,
        // 強度依那個模型在目錄裡支援的級別擋（§26.11）；用最近一次抓到的目錄。
        codexModels: this.capabilities?.codexModels ?? null,
        onDrop: (field) => dropped.add(field),
        firstPrompt: resumeId ? null : entry.pendingFirstPrompt,
        // 團隊模式（§27）：固定的隊長守則，新開、resume、daemon 接回都帶（spec 存在本機 sessions.json）。
        teamLead: spec.teamLead ?? null,
        codexVersion: this.capabilities?.codexVersion ?? null,
        hookTarget: {
          sessionId,
          socketPath: this.hookServer.path,
          keyFile: this.hookServer.keyPath,
        },
        mcp: withMcp ? this.prepareCodexMcp(sessionId) : null,
      });
      // 帶 MCP 開：記下來，開起來就以錯誤結束（例如設定鍵猜錯）時不帶 MCP 重開一次（審查 S3）。
      if (args.some((arg) => arg.startsWith('mcp_servers.'))) {
        this.codexMcpLaunches.set(sessionId, { at: Date.now(), how, hooked: false });
      } else {
        this.codexMcpLaunches.delete(sessionId);
      }
      // 已經在參數裡了，不要再用送字佇列打一次。
      if (entry.pendingFirstPrompt !== null) launchEntry = { ...entry, pendingFirstPrompt: null };
    } else {
      const claudeHow =
        'resumeId' in how ? how : { newSessionId: how.newSessionId ?? randomUUID() };
      if ('newSessionId' in claudeHow && entry.claudeSessionId !== claudeHow.newSessionId) {
        entry.claudeSessionId = claudeHow.newSessionId;
        if (this.store.sessions.some((s) => s.sessionId === sessionId)) {
          this.store.patch(sessionId, { claudeSessionId: claudeHow.newSessionId });
        }
      }
      args = buildClaudeArgs({
        ...claudeHow,
        permissionMode: spec.permissionMode,
        model: spec.model,
        // 推理強度與備援模型（§26）存在本機 sessions.json 的 spec 裡：--resume、daemon 重啟接回都沿用同一組。
        effort: spec.effort ?? null,
        fallbackModel: spec.fallbackModel ?? null,
        // 用最近一次偵測的結果（claude 自動更新後由 refreshClaudeFlags 更新）。
        claudeFlags: this.capabilities?.claudeFlags ?? null,
        onDrop: (field) => dropped.add(field),
        // 團隊模式（§27）：`--append-system-prompt` 是每次啟動的系統提示，--resume、daemon 接回也要再帶。
        teamLead: spec.teamLead ?? null,
        name: spec.name,
        readOnly: spec.readOnly,
        mcp: this.prepareMcp(sessionId),
      });
    }
    if (dropped.size > 0) {
      this.send({
        type: 'session.modelOptionsDropped',
        sessionId,
        effort: dropped.has('effort'),
        fallbackModel: dropped.has('fallbackModel'),
      });
    }
    const repo = await repoInfo(entry.cwd);
    let session: ManagedSession;
    try {
      session = this.newManagedSession(launchEntry, args, repo);
    } catch (error) {
      this.dropMcp(sessionId);
      throw error;
    }
    this.sessions.set(sessionId, session);
    // 實際的工作資料夾（worktree session 是 worktree 裡的 cwd）；daemon 重啟接回的也在這裡登記。
    this.sessionDirs.set(sessionId, await realDir(entry.cwd));
    try {
      // session host 模式：host 回報開起來了才算（本機模式 spawn 失敗已經在上面丟例外）。
      await session.ready;
    } catch (error) {
      session.dispose();
      if (this.sessions.get(sessionId) === session) this.sessions.delete(sessionId);
      this.dropMcp(sessionId);
      throw error;
    }
    return session;
  }

  /** root 裡（含子資料夾）沒有自己 worktree、還當成「不是 git」的活 session：換上新的 repo 與分支並回報 hub。 */
  private async refreshReposIn(root: string): Promise<void> {
    for (const [sessionId, dir] of [...this.sessionDirs]) {
      const session = this.sessions.get(sessionId);
      if (!session?.isAlive || !isInside(dir, root)) continue;
      const runtime = session.runtime();
      if (runtime.worktreePath !== null || runtime.repoRoot !== null) continue;
      try {
        const [repo, branch] = await Promise.all([repoInfo(dir), currentBranch(dir)]);
        if (repo === null) continue;
        session.updateRepo(repo, branch);
        this.store.patch(sessionId, { branch });
      } catch (error) {
        log.warn(`git init 後更新 session ${sessionId} 的 repo 失敗：${errorMessage(error)}`);
      }
    }
  }

  /**
   * 一鍵 git init（CONTRACTS §24）。成功後，在那個資料夾（或子資料夾）裡、沒有自己 worktree 的 session
   * 換上新的 repo 與分支並回報 hub（agent 照跑、不中斷），隊長馬上就能 spawn_member 開 worktree。
   */
  private async gitInit(requestId: string, path: string): Promise<void> {
    let result: Awaited<ReturnType<typeof gitInitFolder>>;
    try {
      result = await gitInitFolder(path);
    } catch (error) {
      result = { ok: false, path, code: 'git_failed', message: errorMessage(error).slice(0, 500) };
    }
    if (result.ok) {
      const root = result.path;
      await this.refreshReposIn(root);
      // init 進行中才登記的 session（開 session 時 repoInfo 已經算成「不是 git」）：稍後再補掃一次。
      const later = setTimeout(() => void this.refreshReposIn(root), GIT_INIT_RESCAN_MS);
      later.unref();
      log.info(
        `git init：${root}（${result.files} 個檔案，略過 ${result.skipped.length + result.skippedMore} 個大檔）`,
      );
    } else {
      log.info(`git init 拒絕／失敗：${result.path}（${result.code}）`);
    }
    this.send({ type: 'fs.gitInitResult', requestId, result });
  }

  private newManagedSession(
    entry: PersistedSession,
    args: string[],
    repo: Awaited<ReturnType<typeof repoInfo>>,
    reattach?: ConstructorParameters<typeof ManagedSession>[0]['reattach'],
  ): ManagedSession {
    const { spec, sessionId } = entry;
    // 這一個 PTY 是不是「帶 MCP 一開就失敗、要不帶 MCP 重開」（審查 S3）：結束回報與 exit 處理都跳過。
    // 判斷只做一次、都用 PTY 真正的結束碼（ManagedSession.finalExitCode）：結束時狀態追蹤可能先送出 onRuntime，
    // 再呼叫 onExit；兩邊看同一個結果，hub 才不會先收到「結束」又看到重開（複查 S3）。
    let retrying: boolean | null = null;
    // 帶 MCP 開的 Codex：留最後 8 KB 的輸出，失敗時看是不是 MCP 設定的錯誤。
    let tail = '';
    const decide = (): boolean => {
      retrying ??= this.codexMcpRetry(sessionId, managed.finalExitCode ?? 1, tail);
      return retrying;
    };
    const managed: ManagedSession = new ManagedSession({
      id: sessionId,
      agent: agentOf(spec),
      bin: this.agentBin(agentOf(spec)),
      args,
      // 接回的 agent 早就開好了，不需要（也不能再給）環境變數。
      env: reattach ? {} : this.sessionEnv(sessionId, spec),
      backend: this.backend,
      reattach,
      cwd: entry.cwd,
      branch: entry.branch,
      worktreePath: entry.worktreePath,
      repo,
      model: spec.model,
      claudeSessionId: entry.claudeSessionId,
      pendingFirstPrompt: entry.pendingFirstPrompt,
      stuckMinutes: this.stuckMinutes,
      createStatusTracker: this.deps.createStatusTracker,
      runtimeThrottleMs: this.deps.runtimeThrottleMs,
      terminateGraceMs: this.deps.terminateGraceMs,
      idleResizeMs: this.deps.idleResizeMs,
      onRuntime: (session) => {
        if (session.endedAt !== null) {
          // 帶 MCP 開的 Codex 一開就失敗：先不回報結束，handleSessionExit 會不帶 MCP 重開一次（審查 S3）。
          if (decide()) return;
          this.recordEnded(session);
        } else this.send({ type: 'session.runtime', session });
      },
      onStatusChange: (change) => {
        this.emitEvent(sessionId, 'status', {
          from: change.from,
          fromDetail: change.fromDetail ?? null,
          to: change.to,
          reason: change.reason,
          detail: change.detail,
        });
        // daemon 崩潰（沒跑到 stop）時，下一個 daemon 也有最近的狀態可以接。
        this.saveSnapshot(sessionId);
      },
      onTerminal: (message) => this.send(message),
      onOutput: (data) => {
        this.inputHealth.onOutput(sessionId);
        if (!this.codexMcpLaunches.has(sessionId)) return;
        tail = (tail + data).slice(-8_192);
      },
      onClaudeSessionId: (claudeSessionId) => this.store.patch(sessionId, { claudeSessionId }),
      onFirstPromptSent: () => this.store.patch(sessionId, { pendingFirstPrompt: null }),
      onExit: (exitCode) => {
        if (decide()) this.retryCodexWithoutMcp(sessionId);
        else this.handleSessionExit(sessionId, exitCode);
      },
    });
    return managed;
  }

  /** 記下警示（重連後補送），連著 hub 就馬上送。 */
  private raiseAlert(code: DaemonAlertCode, text: string): void {
    this.alerts.set(code, text);
    if (this.hub.connected) this.send({ type: 'daemon.alert', code, message: text.slice(0, 1000) });
  }

  /** Codex 帶 MCP 開、還沒有任何 hook、15 秒內以非 0 結束：判定是 MCP 設定讓它起不來（審查 S3）。 */
  private codexMcpRetry(sessionId: string, exitCode: number, output: string): boolean {
    const launch = this.codexMcpLaunches.get(sessionId);
    return (
      launch !== undefined &&
      !launch.hooked &&
      exitCode !== 0 &&
      Date.now() - launch.at < CODEX_MCP_PROBE_MS &&
      looksLikeCodexConfigError(output)
    );
  }

  /** 不帶 MCP 重開一次，這個 daemon 之後開的 Codex 都不帶，並回報警示（設定頁看得到）。 */
  private retryCodexWithoutMcp(sessionId: string): void {
    const launch = this.codexMcpLaunches.get(sessionId);
    this.codexMcpLaunches.delete(sessionId);
    if (!launch) return;
    this.codexMcpBroken = true;
    this.approvals.cancelSession(sessionId);
    this.dropMcp(sessionId);
    const text =
      'Codex 帶 agent-board MCP（-c mcp_servers.agent-board.*）開起來就結束了，已改成不掛 MCP 重開；這台之後開的 Codex 都不掛。請在設定關掉「Codex 掛派工工具」或回報。';
    log.warn(`session ${sessionId}：${text}`);
    this.raiseAlert('codex_mcp_failed', text);
    const entry = this.store.sessions.find((s) => s.sessionId === sessionId);
    if (!entry) return;
    void this.launch(entry, launch.how, { noMcp: true }).catch((error: unknown) => {
      log.warn(`Codex 不帶 MCP 重開也失敗：${errorMessage(error)}`);
      const session = this.sessions.get(sessionId);
      if (session) this.recordEnded(session.runtime());
    });
  }

  private handleSessionExit(sessionId: string, exitCode: number): void {
    this.inputHealth.forget(sessionId);
    this.codexMcpLaunches.delete(sessionId);
    this.approvals.cancelSession(sessionId);
    // 結束的 session 的派工密鑰立刻作廢（CONTRACTS §11）。
    this.dropMcp(sessionId);
    removeSnapshot(this.deps.config.dataDir, sessionId);
    // session host 丟掉它的緩衝與結束紀錄（不是 host 開的也無妨，host 不認得的 id 不理）。
    if (this.host?.connected) this.host.release(sessionId);
    // 先記結果再移出接回清單，中間崩潰也不會兩邊都沒有。
    const session = this.sessions.get(sessionId);
    if (session) this.recordEnded(session.runtime());
    this.store.remove(sessionId);
    this.emitEvent(sessionId, 'exit', { exitCode });
    this.evictEndedSessions();
  }

  /** 結果先落地再送；確定寫進 socket 才移除，斷線或 daemon 重啟後都會在 welcome 後補送。 */
  private recordEnded(runtime: SessionRuntime): void {
    this.store.setEnded(runtime);
    this.deliverEnded(runtime);
  }

  private deliverEnded(runtime: SessionRuntime): void {
    this.hub.sendConfirmed({ type: 'session.runtime', session: runtime }, (sent) => {
      if (sent && this.store.isCurrentEnded(runtime)) this.store.removeEnded(runtime.id);
    });
  }

  private evictEndedSessions(): void {
    const ended = [...this.sessions.values()].filter((s) => !s.isAlive);
    for (const session of ended.slice(0, Math.max(0, ended.length - MAX_ENDED_SESSIONS))) {
      session.dispose();
      this.sessions.delete(session.id);
      this.sessionDirs.delete(session.id);
    }
  }

  // ── 派工工具（CONTRACTS §11）────────────────────────────

  /**
   * 派工或進度卡設定開著、找得到 MCP server 才掛（兩個都關＝完全不掛）；`--allowedTools` 只列開著的功能的工具。
   * 每次開 PTY 換新密鑰。寫檔失敗就不掛，session 照常開。
   */
  private prepareMcp(
    sessionId: string,
  ): { configPath: string; allowedTools: readonly string[] } | null {
    const launch = this.writeMcp(sessionId);
    if (!launch) return null;
    const { tools } = launch;
    return { configPath: launch.configPath, allowedTools: tools.map(toolFullName) };
  }

  /** Codex 第二輪：和 Claude 同一支 MCP server、同一份 env（密鑰檔、hook 密鑰檔），換成 `-c` 帶入。 */
  private prepareCodexMcp(sessionId: string): CodexMcpServer | null {
    const launch = this.writeMcp(sessionId);
    return launch && { ...launch.server, tools: launch.tools };
  }

  private writeMcp(sessionId: string): (McpLaunch & { tools: AgentBoardTool[] }) | null {
    this.dropMcp(sessionId);
    const server = this.deps.config.mcpServer;
    const tools = enabledTools({ dispatch: this.dispatchEnabled, memory: this.memoryEnabled });
    if (tools.length === 0 || !server) return null;
    try {
      const launch = writeMcpFiles(
        this.deps.config.dataDir,
        sessionId,
        { command: this.deps.config.nodeBin ?? process.execPath, args: [server] },
        this.hookServer.path,
        tools,
        this.hookServer.keyPath,
      );
      this.mcpSecrets.set(sessionId, launch.secret);
      return { ...launch, tools };
    } catch (error) {
      log.warn(`無法寫入派工設定，這個 session 不掛派工工具：${errorMessage(error)}`);
      return null;
    }
  }

  private dropMcp(sessionId: string): void {
    this.mcpSecrets.delete(sessionId);
    try {
      removeMcpFiles(this.deps.config.dataDir, sessionId);
    } catch (error) {
      log.warn(`無法移除派工設定檔：${errorMessage(error)}`);
    }
  }

  /** MCP server 轉來的工具呼叫：比對密鑰（只認這次 PTY 的、session 還活著），再交給 hub 判斷。 */
  private async handleMcp(request: McpRequest): Promise<{ ok: boolean; text: string }> {
    await this.sessionsReady;
    const expected = this.mcpSecrets.get(request.sessionId);
    const alive = this.sessions.get(request.sessionId)?.isAlive === true;
    if (!expected || !alive || !secretMatches(expected, request.secret)) {
      log.warn(`拒絕派工請求：session ${request.sessionId} 的密鑰不符或已結束`);
      return {
        ok: false,
        text: 'unauthorized: This session is not allowed to use Agent Board tools.',
      };
    }
    if (!this.hub.connected) {
      return {
        ok: false,
        text: 'hub_unreachable: Agent Board is not connected to its hub right now. Try again in a minute.',
      };
    }
    const requestId = randomUUID();
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.dispatchRequests.delete(requestId);
        resolve({ ok: false, text: 'timeout: Agent Board hub did not answer in time. Try again.' });
      }, this.deps.dispatchReplyTimeoutMs ?? DISPATCH_REPLY_TIMEOUT_MS);
      timer.unref();
      this.dispatchRequests.set(requestId, { resolve, timer });
      this.send({
        type: 'dispatch.request',
        requestId,
        sessionId: request.sessionId,
        tool: request.tool,
        args: request.args,
      });
    });
  }

  private settleDispatchRequests(text: string): void {
    for (const [requestId, pending] of this.dispatchRequests) {
      clearTimeout(pending.timer);
      this.dispatchRequests.delete(requestId);
      pending.resolve({ ok: false, text });
    }
  }

  private childEnv(): Record<string, string> {
    const env: Record<string, string> = {};
    for (const [key, value] of Object.entries(this.baseEnv)) {
      if (value !== undefined && !SECRET_ENV.includes(key)) env[key] = value;
    }
    return env;
  }

  private sessionEnv(sessionId: string, spec: SessionSpec): Record<string, string> {
    const env = this.childEnv();
    // 確保 settings 裡的 agent-board-hook 解析到剛才檢查過的那一支。
    const hookDir = dirname(findHook(this.deps.config.hookBin, env));
    const key = pathKey(env);
    return {
      ...env,
      [key]: [hookDir, env[key]].filter(Boolean).join(delimiter),
      [HOOK_ENV.sessionId]: sessionId,
      [HOOK_ENV.socket]: this.hookServer.path,
      // W5：hook CLI 先用這把密鑰確認對方是 daemon 才送（密鑰本身不在環境變數裡）。
      [HOOK_ENV.keyFile]: this.hookServer.keyPath,
      TERM: 'xterm-256color',
      // 帳號資料夾是 Claude Code 的設定；Codex 第一版不支援（hub 已擋），也不設 CODEX_HOME。
      ...(spec.accountProfile && agentOf(spec) === 'claude'
        ? { CLAUDE_CONFIG_DIR: spec.accountProfile }
        : {}),
    };
  }

  private emitEvent(sessionId: string, type: string, payload: Record<string, unknown>): void {
    this.send({
      type: 'session.event',
      event: { id: randomUUID(), sessionId, type, payload, at: new Date().toISOString() },
    });
  }

  // ── hook ─────────────────────────────────────────────────

  /** 新建的 Codex session 還沒寫進本機清單前就送出了第一句：寫入時不要再留著（createSessionOnce）。 */
  private readonly codexPromptDelivered = new Set<string>();

  private clearPendingFirstPrompt(sessionId: string): void {
    const entry = this.store.sessions.find((s) => s.sessionId === sessionId);
    if (!entry) this.codexPromptDelivered.add(sessionId);
    else if (entry.pendingFirstPrompt !== null) {
      this.store.patch(sessionId, { pendingFirstPrompt: null });
    }
  }

  /** 傳檔案給 agent（§29）：只收還在跑的 session（hub 也擋了已結束的）。 */
  private async writeUpload(
    message: Extract<HubToDaemon, { type: 'upload.write' }>,
  ): Promise<void> {
    const outcome = this.sessions.has(message.sessionId)
      ? await this.uploads.write(message)
      : { path: null, error: 'session is not running on this machine' };
    if (outcome.error !== null) log.warn(`上傳檔寫入失敗：${outcome.error}`);
    this.send({ type: 'upload.writeResult', requestId: message.requestId, ...outcome });
  }

  private async handleHook(request: HookRequest, signal: AbortSignal): Promise<HookOutput> {
    // 啟動時還在接回 session host 的 session：等接完，否則這個 hook 會被當成不認得的 session 丟掉。
    await this.sessionsReady;
    const { event, sessionId, payload } = request;
    const session = this.sessions.get(sessionId);
    // 使用者透過面板傳給這個 session 的檔案：Claude 用 Read 讀它不必再問（GM 2026-12-06，§29.4）。
    // 只看 Claude 的 PermissionRequest（Read 是唯讀工具；Bash 等其他工具照舊）；不經過 session.onHook，
    // 卡片才不會閃一下「等你允許」。
    if (
      event === 'PermissionRequest' &&
      session &&
      session.agent !== 'codex' &&
      request.agent !== 'codex' &&
      payload.tool_name === 'Read' &&
      this.uploads.isUploadedFile(sessionId, readFilePath(payload))
    ) {
      return UPLOAD_READ_ALLOW;
    }
    if (session) {
      session.onHook(event, payload);
      // Codex 已經有 hook 回報：開起來了，之後結束不算 MCP 設定問題。
      const mcpLaunch = this.codexMcpLaunches.get(sessionId);
      if (mcpLaunch) mcpLaunch.hooked = true;
      // Codex 的第一句在啟動參數裡：真的送進去了（UserPromptSubmit）才從本機清單清掉。
      if (session.agent === 'codex' && event === 'UserPromptSubmit') {
        this.clearPendingFirstPrompt(sessionId);
      }
      // 每次工具呼叫都有，太吵；狀態變化另有 status 事件。
      if (event !== 'PostToolUse' && event !== 'PostToolUseFailure') {
        this.emitEvent(sessionId, 'hook', summarizeHook(event, payload));
      }
      const edited = event === 'PostToolUse' ? editedFilePath(payload) : null;
      if (edited !== null) this.emitEvent(sessionId, 'file.changed', { path: edited });
    } else if (event !== 'PreToolUse') {
      return null;
    }
    this.approvals.settleAnsweredInTerminal(event, sessionId, payload);
    // Codex 收的格式不同（§19.4）：hook CLI 說了是 codex，或這個 session 是 Codex 開的。
    const codex = request.agent === 'codex' || session?.agent === 'codex';
    // 不認得的 session 也照樣比對危險指令，往安全的方向。
    // Codex 的 PermissionRequest 會卡住終端機等 hook，所以等網頁的時間短很多（§19.4）。
    const output = await this.approvals.handleHook(event, sessionId, payload, signal, {
      ...(codex ? { permissionWaitMs: CODEX_PERMISSION_WAIT_MS } : {}),
    });
    return codex ? codexHookOutput(event, output) : output;
  }

  // ── 用量 ─────────────────────────────────────────────────

  private async reportUsage(): Promise<void> {
    if (!this.hub.connected) return;
    if (this.usageRunning) {
      this.usageAgain = true;
      return;
    }
    this.usageRunning = true;
    try {
      // 總數與細項同一次掃描（GM 2026-11-09 用量詳情），不多讀一次檔。
      const { summary, detail } = await scanUsage(
        [this.deps.config.claudeConfigDir, ...this.accountProfiles],
        new Date(),
        { windowMs: USAGE_WINDOW_MS },
      );
      // Codex 第二輪：Codex 自己的對話紀錄（只讀 sessions/，不碰 auth.json）。偵測到 codex、或資料夾裡有紀錄才送。
      const codex = await scanCodexUsage(codexHome(this.childEnv()), new Date(), {
        windowMs: USAGE_WINDOW_MS,
      }).catch((error: unknown) => {
        log.warn(`Codex 用量統計失敗：${errorMessage(error)}`);
        return null;
      });
      const sendCodex =
        codex !== null &&
        (this.capabilities?.codexVersion !== undefined ||
          codex.stats.files + codex.stats.skippedFiles > 0);
      // 全部時間（§28）：首次全掃在背景跑、不擋這次回報；做完之後每次回報都做增量掃描，只送有變的日子
      // （沒變也送一則空的，hub 才不會退回用 90 天細項寫歷史）。舊 hub 不認得歷史：不掃也不送。
      const wantHistory = this.hubUsageHistory;
      const history = wantHistory && this.historyWarm ? await this.scanHistory(sendCodex) : null;
      const delta =
        history && this.hubUsageHistory
          ? historyDelta(
              history,
              dayFormatter(history.timeZone)(Date.now()),
              this.historySend,
              undefined,
              randomUUID(),
            )
          : null;
      const message: DaemonToHub = {
        type: 'usage',
        summary,
        detail,
        ...(sendCodex ? { codex: { summary: codex.summary, detail: codex.detail } } : {}),
        ...(delta ? { history: delta.history } : {}),
      };
      if (delta?.history.id) {
        const state = this.historySend;
        // 連線換過了（state 已重設）就不記：新連線會整份回填。最多記 20 則沒回的，太舊的丟掉（下次重送）。
        this.historyPending.set(delta.history.id, () => {
          if (state === this.historySend) delta.commit();
        });
        while (this.historyPending.size > 20) {
          this.historyPending.delete(this.historyPending.keys().next().value!);
        }
      }
      this.send(message);
      if (wantHistory && !this.historyWarm) this.warmHistory(sendCodex);
    } catch (error) {
      log.warn(`用量統計失敗：${errorMessage(error)}`);
    } finally {
      this.usageRunning = false;
      if (this.usageAgain) {
        this.usageAgain = false;
        void this.reportUsage();
      }
    }
  }

  private scanHistory(codex: boolean): Promise<UsageHistoryScan> {
    return this.usageHistory.scan({
      claude: [this.deps.config.claudeConfigDir, ...this.accountProfiles],
      codex: codex ? codexHome(this.childEnv()) : null,
    });
  }

  /** 首次全掃（可能要讀幾百 MB）：背景跑，做完立刻再回報一次，把全部日子補給 hub。 */
  private warmHistory(codex: boolean): void {
    if (this.historyWarming || this.stopping) return;
    this.historyWarming = true;
    this.scanHistory(codex).then(
      (scan) => {
        this.historyWarming = false;
        this.historyWarm = true;
        log.info(
          `用量歷史首次掃描完成：${scan.stats.files} 個檔、讀 ${Math.round(scan.stats.bytesRead / 1048576)}MB、${scan.stats.ms}ms`,
        );
        if (!this.stopping) void this.reportUsage();
      },
      (error: unknown) => {
        this.historyWarming = false;
        log.warn(`用量歷史掃描失敗：${errorMessage(error)}`);
      },
    );
  }
}
