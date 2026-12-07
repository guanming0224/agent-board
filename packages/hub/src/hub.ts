// hub 的執行期核心：daemon 與瀏覽器連線、session 生命週期、併發排隊、approval 快取、推播。
// 資料歸屬見 CONTRACTS §2：終端機內容只經過這裡，不落地；approval 只快取，daemon 才是擁有者。
import { randomUUID } from 'node:crypto';
import type { WebSocket } from 'ws';
import { execGh, ReleaseManager, type GhRunner } from './release';
import type { ReleaseSigningKey } from './releaseSigning';
import { APP_VERSION, type AppVersion } from './version';
import {
  agentOf,
  PROTOCOL_VERSION,
  rollbackSupported,
  UPDATE_IN_PROGRESS,
  UPDATE_STALE_MS,
  type UpdateState,
  type SessionHostState,
  ClientToHub,
  DAEMON_FEATURES,
  UPLOAD_CHUNK_BYTES,
  UPLOAD_MAX_BYTES,
  type UploadResult,
  allowedModelOptions,
  findCodexModel,
  isSafeModelName,
  sameModel,
  supportsFallbackModel,
  validEffort,
  type GitInitResult,
  SEARCH_DEEP_DEADLINE_MS,
  SEARCH_DEEP_GRACE_MS,
  isMemoryTool,
  DaemonToHub,
  isAwaitingTeam,
  needsAttention,
  sessionWaitsForUser,
  QUEUE_DETAIL_RATE_LIMITED,
  WaitingThreshold,
  waitingSessions,
  AbsolutePath,
  ClaudeSessionId,
  CANVAS_LAYOUT_SET,
  zoneMoveShift,
  SessionSpec,
  type Approval,
  type AutoContinue,
  type BoardHeld,
  type BoardInterruptResult,
  type BoardPauseMode,
  type BoardPauseState,
  type DirEntry,
  type PurgeOptions,
  type PurgeResult,
  type SessionInspect,
  type SessionLocator,
  type TranscriptPage,
  type RepoInfo,
  type HubToClient,
  type HubToDaemon,
  type Machine,
  type Session,
  type SessionRuntime,
  type SessionStatus,
  type Settings,
  type Task,
  type AgentKind,
  READ_ONLY_ROLES,
  TEAM_MODE_CODEX_MIN_VERSION,
  type TeamModeMember,
  type TeamModeResult,
  teamModeSupport,
  type Team,
  type TeamHold,
  type TeamHoldMode,
  type TeamHoldResult,
  type TeamResumeResult,
  type TeamSessionRef,
  type TerminalSignal,
  buildUsageReport,
  buildUsageHistoryReport,
  detailToHistoryCells,
  historyToCells,
  StoredUsage,
  USAGE_HISTORY_VERSION,
  utcUsageDay,
  type UsageHistory,
  type UsageHistoryCell,
  type UsageHistoryReport,
  usableDetail,
  type LatestUsage,
  type CodexUsage,
  type UsageDetail,
  type Review,
  type UsageReport,
  type UsageSummary,
  type User,
  type Zone,
  type ZoneNotEmpty,
  type TeamActivity,
  type StaffRequest,
  type StaffActivity,
  STAFF_REQUEST_TTL_MS,
  buildDailySummary,
  SUMMARY_AUDIT_ACTIONS,
  SUMMARY_EVENT_TYPES,
  SUMMARY_ROW_LIMIT,
  summarySpanProblem,
  type Summary,
  type SummaryQuery,
} from '@agent-board/protocol';
import type { z } from 'zod';
import {
  buildSummary,
  DEFAULT_WINDOWS,
  NotifyCoalescer,
  type SummaryItem,
  type SummaryTeamItem,
} from './attention';
import { InputLineBuffer, PromptWatcher, REDACTED_INPUT, redactSecrets } from './audit';
import { AutoContinueEngine, isAutoContinueKey } from './autoContinue';
import { BroadcastEngine } from './broadcast';
import { TeamPresets } from './presets';
import { ZoneGroupStore } from './zoneGroups';
import { REVIEW_PREPARE_TIMEOUT_MS, ReviewEngine } from './reviews';
import { conflict, HttpError, notFound } from './errors';
import { SafeDelivery, type DeliveryItem } from './delivery';
import { DEFAULT_TEAM_COLOR, DispatchEngine, type DispatchDeps } from './dispatch';
import { StaffRequestEngine } from './staffRequests';
import { ProgressEngine } from './progress';
import { HandoffEngine } from './handoff';
import {
  attentionPayload,
  inQuietHours,
  type AttentionReason,
  type PushTransport,
  type VapidKeys,
} from './push';
import { parseRateLimitReset } from './rateLimitReset';
import { TerminalRelay, type RelayClient } from './relay';
import { AWAITING_GRACE_MS, type Store, type StoredBoardPause } from './store';
import { TaskEngine } from './tasks';
import { DeepSearchEngine } from './deepSearch';

export interface Timing {
  heartbeatMs: number;
  browseTimeoutMs: number;
  createTimeoutMs: number;
  helloTimeoutMs: number;
  pushRetryMs: number;
  maxClientBufferBytes: number;
  /** 非終端機訊息的硬上限：連這個都超過，連線就是死了。 */
  hardClientBufferBytes: number;
  drainPollMs: number;
  drainTimeoutMs: number;
  /** 刪除時等 daemon 清掉機器上檔案的上限（CONTRACTS §9.4）。 */
  purgeTimeoutMs: number;
  /** 刪除前檢查與讀對話紀錄（daemon 要掃資料夾、跑 git、讀大檔），比資料夾瀏覽久。 */
  sessionFilesTimeoutMs: number;
  /** 刪除鎖的上限：daemon 一直不回又不斷線時自動解鎖（daemon 端另有 purging／session_active 防護）。 */
  deleteLockMaxMs: number;
  /** 送進 TUI 的文字和 Enter 之間的間隔，太短會被當成貼上。 */
  handoffEnterDelayMs: number;
  /** 合併通知的等待時間（protocol NOTIFY_*；測試縮短）。 */
  notifyWindowMs: number;
  notifyPermissionWindowMs: number;
  notifyMaxWindowMs: number;
  /** 深層搜尋（P3 ③b）：每台 daemon 的時間上限，以及 hub 多等的寬限（之後當逾時）。測試縮短。 */
  deepSearchDeadlineMs: number;
  deepSearchGraceMs: number;
  /** 派工成員手上有工作、已經 waiting_input 時還算「等隊長／在做事」的寬限期（GM 2026-11-11 審查）。測試縮短。 */
  awaitingGraceMs: number;
  /** 加開申請沒處理多久失效（CONTRACTS §23，預設 30 分鐘）。測試縮短。 */
  staffRequestTtlMs: number;
  /** 一鍵 git init（§24）等 daemon 回覆的上限：大資料夾 add／commit 要時間（daemon 每步上限 5 分鐘）。 */
  gitInitTimeoutMs: number;
  /** 傳檔案（§29）每一塊等 daemon 回覆的上限。 */
  uploadChunkTimeoutMs: number;
}

export const DEFAULT_TIMING: Timing = {
  heartbeatMs: 30_000,
  browseTimeoutMs: 10_000,
  gitInitTimeoutMs: 11 * 60_000,
  uploadChunkTimeoutMs: 30_000,
  createTimeoutMs: 120_000,
  helloTimeoutMs: 10_000,
  pushRetryMs: 5_000,
  maxClientBufferBytes: 1024 * 1024,
  hardClientBufferBytes: 16 * 1024 * 1024,
  drainPollMs: 200,
  drainTimeoutMs: 60_000,
  purgeTimeoutMs: 30_000,
  sessionFilesTimeoutMs: 20_000,
  deleteLockMaxMs: 5 * 60_000,
  handoffEnterDelayMs: 100,
  notifyWindowMs: DEFAULT_WINDOWS.normalMs,
  notifyPermissionWindowMs: DEFAULT_WINDOWS.urgentMs,
  notifyMaxWindowMs: DEFAULT_WINDOWS.maxMs,
  deepSearchDeadlineMs: SEARCH_DEEP_DEADLINE_MS,
  deepSearchGraceMs: SEARCH_DEEP_GRACE_MS,
  awaitingGraceMs: AWAITING_GRACE_MS,
  staffRequestTtlMs: STAFF_REQUEST_TTL_MS,
};

export const CLOSE_REVOKED = 4401;
export const CLOSE_REPLACED = 4409;
export const CLOSE_HELLO_TIMEOUT = 4408;
/** 協定版本差太多（CONTRACTS §21.4），先送 daemon.rejected 再用這個碼斷線。 */
export const CLOSE_INCOMPATIBLE = 4426;

export interface HubLog {
  info(obj: object, msg: string): void;
  warn(obj: object, msg: string): void;
  error(obj: object, msg: string): void;
}

interface DaemonConn {
  ws: WebSocket;
  machineId: string;
  helloed: boolean;
  alive: boolean;
  /** 已撤銷或被新連線取代：在 close 事件來之前，它送的東西一律不理。 */
  retired: boolean;
  helloTimer: NodeJS.Timeout | null;
  /** hello 宣告的協定功能（DAEMON_FEATURES）。hello 前是空的。 */
  features: Set<string>;
  /** daemon 回報的 session host 狀態（hello、sessionHost.status；CONTRACTS §20.8）。舊 daemon 為 null。 */
  sessionHost: SessionHostState | null;
  /** 這條連線送過 `usage.history`（新 daemon）：之後不再拿 90 天細項寫歷史（CONTRACTS §28.2）。 */
  sentHistory?: boolean;
}

export interface ClientConn extends RelayClient {
  ws: WebSocket;
  userId: string;
  tokenHash: string;
  alive: boolean;
  watching: boolean;
  /** 每個 session 一份行緩衝，湊滿一行（Enter）才寫 audit。 */
  inputs: Map<string, InputLineBuffer>;
}

interface PendingCreate {
  sessionId: string;
  machineId: string;
  timer: NodeJS.Timeout;
}

/** 一問一答的 daemon 請求（資料夾瀏覽、封存相關）。 */
type DaemonRequest = Extract<
  HubToDaemon,
  {
    type:
      | 'fs.list'
      | 'fs.mkdir'
      | 'fs.gitInit'
      | 'session.inspect'
      | 'session.purge'
      | 'session.transcript'
      | 'review.prepare'
      | 'upload.write';
  }
>;
type DaemonReply = Extract<
  DaemonToHub,
  {
    type:
      | 'fs.listResult'
      | 'fs.gitInitResult'
      | 'session.inspectResult'
      | 'session.purgeResult'
      | 'session.transcriptResult'
      | 'review.prepared'
      | 'upload.writeResult';
  }
>;

/** 刪除中的 session（§9.6）：鎖到 daemon 回 purgeResult 或斷線。hub 先回 504 也不解。 */
interface DeleteLock {
  userId: string;
  machineId: string;
  cwd: string;
  worktreePath: string | null;
  requestId: string | null;
  /** 到上限自動解鎖。 */
  timer: NodeJS.Timeout;
}

interface PendingRequest {
  machineId: string;
  /** 期待的回應類型：daemon 不能拿別種回應結掉這個請求。 */
  expects: DaemonReply['type'];
  timer: NodeJS.Timeout;
  resolve(reply: DaemonReply): void;
  reject(error: Error): void;
}

interface BrowseResult {
  path: string;
  entries: z.infer<typeof DirEntry>[];
  repo: RepoInfo | null;
}

const SESSION_DETAIL_LOST = 'ended while the machine was disconnected; outcome unknown';
const SESSION_DETAIL_CREATE_TIMEOUT = 'daemon did not confirm session start in time';
const SESSION_DETAIL_CANCELLED = 'cancelled while queued';

/** 由 hub 設定的狀態（CONTRACTS §5）。例外只有一個：PTY exit 0 由 daemon 回報 done + endedAt。 */
const HUB_ONLY_STATUSES: readonly SessionStatus[] = ['queued', 'done', 'offline'];

const holdsSlot = (s: Session): boolean =>
  s.endedAt === null && s.status !== 'queued' && s.status !== 'done';

/**
 * 同一個帳號：同機器、同 CLI、同 CLAUDE_CONFIG_DIR（null 是該機器的預設帳號）。
 * Codex 用的是 ChatGPT 方案的額度，Claude 限流不擋 Codex，反之亦然（§19）。
 */
type AccountKey = Pick<Session, 'machineId' | 'accountProfile' | 'agent'>;
const sameAccount = (a: AccountKey, b: AccountKey): boolean =>
  a.machineId === b.machineId &&
  agentOf(a) === agentOf(b) &&
  (a.accountProfile || null) === (b.accountProfile || null);

/** approval 對應的狀態（危險指令命中時 session 常常還是 running）。 */
const APPROVAL_STATUS: Record<Approval['kind'], SessionStatus> = {
  permission: 'waiting_permission',
  danger: 'waiting_permission',
  plan: 'plan_review',
  question: 'waiting_input',
};

/** 送字佇列 key 的前綴 → 被暫停擋下時 audit 裡寫的種類（key 由各引擎決定）。 */
const HELD_KINDS: [prefix: string, kind: string][] = [
  ['rule:', 'handoff'],
  ['task:', 'task'],
  ['dispatch-result:', 'dispatch_result'],
  ['dispatch:', 'dispatch'],
  ['auto-continue:', 'auto_continue'],
];
const heldKind = (key: string): string =>
  HELD_KINDS.find(([prefix]) => key.startsWith(prefix))?.[1] ?? 'other';
/** board.held audit 裡的訊息只留開頭（全文送出時另有 terminal.input）。 */
const HELD_MESSAGE_MAX = 200;

/** 重置時間到了之後多等一下再開，時鐘差一點就開會馬上又撞到限流。 */
const RATE_LIMIT_RESET_GRACE_MS = 60_000;

function browseResult(reply: Extract<DaemonToHub, { type: 'fs.listResult' }>): BrowseResult {
  if (reply.error !== null) throw new HttpError(400, 'fs_error', reply.error);
  return { path: reply.path, entries: reply.entries, repo: reply.repo };
}

/** 資料庫裡的 claude id 不合格式就當沒有：daemon 拿它組檔名，協定也會拒收。 */
function validClaudeId(id: string | null): string | null {
  if (id === null) return null;
  const parsed = ClaudeSessionId.safeParse(id);
  return parsed.success ? parsed.data : null; // 協定已轉小寫
}

/** 資料庫裡的 accountProfile（舊資料可能是 '' 或相對路徑）：'' 當 null，不合法回 undefined。 */
function validAccountProfile(profile: string | null): string | null | undefined {
  if (!profile) return null;
  return AbsolutePath.safeParse(profile).success ? profile : undefined;
}

/** 排隊中的 spec 來自資料庫（可能是舊版寫的）：送出前照協定再驗一次，'' 當 null、id 轉小寫。 */
/** 研究、審查一律開成唯讀 session（同建立團隊表單與 spawn_member）。 */
const isReadOnlyTeamRole = (role: string): boolean =>
  (READ_ONLY_ROLES as readonly string[]).includes(role);

function sanitizeSpec(spec: SessionSpec): SessionSpec | null {
  const parsed = SessionSpec.safeParse({ ...spec, accountProfile: spec.accountProfile || null });
  return parsed.success ? parsed.data : null;
}

/** daemon 不一定還記得已結束的 session，路徑一律由 hub 從資料庫帶過去。 */
function locatorFor(session: Session): SessionLocator {
  return {
    sessionId: session.id,
    cwd: session.cwd,
    worktreePath: session.worktreePath,
    branch: session.branch,
    claudeSessionId: validClaudeId(session.claudeSessionId),
    accountProfile: session.accountProfile || null,
  };
}

export interface HubDeps {
  store: Store;
  log: HubLog;
  timing: Timing;
  now(): Date;
  pushTransport: PushTransport;
  vapid: VapidKeys;
  /** 發版與自動更新（CONTRACTS §21）。dataDir null：不下載（測試、記憶體資料庫）。 */
  release?: {
    dataDir: string | null;
    gh?: GhRunner;
    version?: AppVersion;
    signingKeys?: readonly ReleaseSigningKey[];
  };
}

/** 保留順序的聯集。 */
const union = (a: readonly string[], b: readonly string[]): string[] => [...new Set([...a, ...b])];

export class Hub {
  private readonly store: Store;
  private readonly log: HubLog;
  private readonly timing: Timing;
  private readonly daemons = new Map<string, DaemonConn>();
  private readonly clients = new Set<ClientConn>();
  private readonly approvals = new Map<string, { approval: Approval; machineId: string }>();
  private readonly pendingCreates = new Map<string, PendingCreate>();
  private readonly pendingRequests = new Map<string, PendingRequest>();
  private readonly deleting = new Map<string, DeleteLock>();
  /** 每台機器最新一筆用量（總數＋細項）；也存在 settings 表，重啟後先用上次的（GM 2026-11-09）。 */
  private readonly usage = new Map<string, LatestUsage>();
  private readonly pushes = new Set<Promise<void>>();
  private readonly relay: TerminalRelay<ClientConn>;
  private readonly prompts = new PromptWatcher();
  /** 交接與任務自動執行共用的送字佇列：同一個目標一次只送一則。 */
  private readonly delivery: SafeDelivery;
  private readonly handoff: HandoffEngine;
  private readonly tasks: TaskEngine;
  private readonly autoContinue: AutoContinueEngine;
  /** session 派工（MCP 工具，CONTRACTS §11）。 */
  private readonly dispatch: DispatchEngine;
  /** 交叉審查（Codex 第二輪，CONTRACTS §22）。 */
  readonly reviews: ReviewEngine;
  /** 加開申請（CONTRACTS §23）：REST 的同意／拒絕直接呼叫。 */
  readonly staffRequests: StaffRequestEngine;
  /** 團隊群發（P2 項目二）：GM 親手下的，走同一條送字佇列，全部暫停不擋。 */
  private readonly broadcasts: BroadcastEngine;
  /** 進度卡（P3 項目一）：REST 與 MCP 工具共用。 */
  readonly progress: ProgressEngine;
  /** 團隊 Presets（P3 項目二）：只存設定與 audit，不建立、不送字（套用在前端走 runPlan）。 */
  readonly presets: TeamPresets;
  /** 分頁群組與頂部列順序（CONTRACTS §25）。 */
  readonly zoneGroups: ZoneGroupStore;
  /** 全域搜尋的深層（P3 ③b）：扇出給各台 daemon、轉送片段、取消、audit。不存內容。 */
  private readonly deepSearch: DeepSearchEngine<ClientConn>;
  /** 合併通知（Settings.notifications.coalesce）：哪時候送；送什麼在 flushSummary 決定。 */
  private readonly coalescer: NotifyCoalescer;
  /** 同時等你的上限：每次跨過只通知一次，回到上限以內才重設。 */
  private readonly waiting = new WaitingThreshold();
  /** 合併通知等待期間跨過了上限：值是上限。 */
  private overloadPending: number | null = null;
  /** 等待期間自動接續的 session（合併通知裡寫「已自動接續」）。 */
  private autoContinued: { sessionId: string; name: string }[] = [];
  /** 等合併通知送出的團隊動態（隊長新增／封存成員）。 */
  private teamPending: SummaryTeamItem[] = [];
  /** 自動流程停下等使用者決定的 session（合併通知送出時再確認還成不成立）。 */
  private readonly roundLimits = new Map<string, number>();
  private readonly taskLimits = new Map<
    string,
    { taskId: string; number: number; limit: number }
  >();
  /** daemon 最後一次回報：畫面最下面是平常的輸入框（SessionRuntime.inputReady）。不落地。 */
  private readonly inputReady = new Map<string, boolean>();
  private heartbeat: NodeJS.Timeout | null = null;
  /** 限流帳號的重置時間到時重新排隊（§8-5）。 */
  private resetTimer: NodeJS.Timeout | null = null;
  /** 全部暫停（P2 項目三）：null＝沒暫停。和資料庫同步，hub 重啟後照樣暫停。 */
  private pause: StoredBoardPause | null = null;
  private pauseBroadcastQueued = false;
  /** 最後一次推給 client 的暫停狀態（沒變就不再推）。 */
  private lastPauseFrame: string | null = null;
  /** 「立刻中斷」送出、等 daemon 回報結果的 session → 按暫停的使用者。 */
  private readonly pauseInterrupts = new Map<string, string>();
  private closed = false;
  /** 發版與自動更新（CONTRACTS §21）：通道、目標、release-cache、各機更新狀態。 */
  readonly release: ReleaseManager;
  /** 每個 session 最後一次送給畫面的 awaiting（awaitingChanged 比對用）。 */
  private readonly shownAwaiting = new Map<string, Session['awaiting']>();
  private awaitingDepth = 0;
  private awaitingBefore = new Map<string, Session['awaiting']>();
  private awaitingNotify = new Set<string>();

  constructor(private readonly deps: HubDeps) {
    this.store = deps.store;
    this.log = deps.log;
    this.timing = deps.timing;
    this.release = new ReleaseManager({
      store: deps.store,
      dataDir: deps.release?.dataDir ?? null,
      gh: deps.release?.gh ?? execGh(),
      now: deps.now,
      hubVersion: deps.release?.version ?? APP_VERSION,
      log: deps.log,
      audit: (userId, action, detail) => this.audit(userId, null, action, detail),
      isOnline: (machineId) => this.daemonFor(machineId) !== null,
      onTargetsChanged: () => this.sendReleaseTargets(),
      notifyUpdateFailed: (machineId, name, state) =>
        this.notifyUpdateFailed(machineId, name, state),
      ...(deps.release?.signingKeys ? { signingKeys: deps.release.signingKeys } : {}),
      sessionHost: (machineId) => {
        const conn = this.daemonFor(machineId);
        return {
          state: conn?.sessionHost ?? null,
          restartSupported: conn?.features.has(DAEMON_FEATURES.sessionHostRestart) ?? false,
        };
      },
    });
    // 暫停狀態要在任何引擎還原（可能排進送字）之前讀出來。
    this.pause = this.loadPause();
    this.store.awaitingGraceMs = deps.timing.awaitingGraceMs;
    this.loadUsage();
    this.relay = new TerminalRelay<ClientConn>({
      subscribeUpstream: (id) =>
        this.toSessionDaemon(id, { type: 'terminal.subscribe', sessionId: id }),
      unsubscribeUpstream: (id) =>
        this.toSessionDaemon(id, { type: 'terminal.unsubscribe', sessionId: id }),
      maxBufferBytes: deps.timing.maxClientBufferBytes,
      drainPollMs: deps.timing.drainPollMs,
      drainTimeoutMs: deps.timing.drainTimeoutMs,
      now: () => deps.now().getTime(),
    });
    const sendDeps = {
      store: deps.store,
      now: deps.now,
      enterDelayMs: deps.timing.handoffEnterDelayMs,
      audit: (sessionId: string, action: string, detail: string) =>
        this.audit(null, sessionId, action, detail),
      isReachable: (sessionId: string) => {
        const machineId = this.store.sessionMachineId(sessionId);
        return machineId !== null && this.daemonFor(machineId) !== null;
      },
      // hub 唯一自己送字進 PTY 的地方（交接規則、任務自動執行、自動接續、session 派工，docs/no-llm-review.md）。
      // 直接送給 daemon，不經過使用者輸入那條路：不算使用者輸入，不會重設交接鏈。
      sendInput: (sessionId: string, data: string) =>
        this.toSessionDaemon(sessionId, { type: 'terminal.input', sessionId, data }),
      guarded: (label: string, fn: () => void) => this.guarded(label, fn),
    };
    this.delivery = new SafeDelivery({
      ...sendDeps,
      paused: () => this.pause !== null,
      held: (item) => this.auditHeld(item),
      changed: () => this.pauseCountsChanged(),
    });
    this.handoff = new HandoffEngine({
      ...sendDeps,
      delivery: this.delivery,
      addEvent: (sessionId, type, payload, at) => this.addEvent(sessionId, type, payload, at),
      notifyRoundLimit: (sessionId, maxRounds) => {
        const session = this.store.getSession(sessionId);
        if (session) {
          this.roundLimits.set(sessionId, maxRounds);
          this.notifyAttention(session, { reason: 'handoff_round_limit', maxRounds });
        }
      },
    });
    this.tasks = new TaskEngine({
      store: deps.store,
      now: deps.now,
      delivery: this.delivery,
      audit: (sessionId, action, detail) => this.audit(null, sessionId, action, detail),
      addEvent: (sessionId, type, payload, at) => this.addEvent(sessionId, type, payload, at),
      notifyLimit: (sessionId, task, limit) => {
        const session = this.store.getSession(sessionId);
        if (session) {
          this.taskLimits.set(sessionId, { taskId: task.id, number: task.number, limit });
          this.notifyAttention(session, {
            reason: 'task_reject_limit',
            maxRounds: limit,
            task: task.number,
          });
        }
      },
    });
    this.autoContinue = new AutoContinueEngine({
      store: deps.store,
      now: deps.now,
      delivery: this.delivery,
      save: (session, autoContinue) => this.saveAutoContinue(session.id, autoContinue),
      audit: (sessionId, action, detail) => this.audit(null, sessionId, action, detail),
      addEvent: (sessionId, type, payload) => this.addEvent(sessionId, type, payload),
      inputReady: (sessionId) => this.inputReady.get(sessionId) === true,
      sent: (session) => this.notifyAutoContinued(session),
      guarded: (label, fn) => this.guarded(label, fn),
    });
    this.dispatch = new DispatchEngine({
      store: deps.store,
      now: deps.now,
      delivery: this.delivery,
      audit: (sessionId, action, detail) => this.audit(null, sessionId, action, detail),
      addEvent: (sessionId, type, payload, at) => this.addEvent(sessionId, type, payload, at),
      enabled: () => this.store.getSettings().dispatch,
      paused: () => this.pause !== null,
      createSession: (input, dispatchedBy) => this.createSessionAs(input, null, dispatchedBy),
      machineOnline: (machineId) => this.daemonFor(machineId) !== null,
      autoStaff: () => this.store.getSettings().autoStaff,
      accountLimited: (session) => this.accountLimited(session),
      codexEffortSupported: (machineId, model, effort) =>
        this.codexEffortSupported(machineId, model, effort),
      archiveMember: (member, by) => {
        this.archive(member, null, by);
      },
      teamActivity: (entry) => this.recordTeamActivity(entry),
      teamChanged: (team) => {
        const current = this.store.getTeam(team.id);
        if (current) this.broadcast({ type: 'team.updated', team: current });
      },
      awaitingChanged: (ids, change, notify) => this.awaitingChanged(ids, change, notify),
      // 加開申請（§23）：staffRequests 在下面才建，呼叫時一定已經有了。
      staffRequests: {
        pendingFor: (teamId) => this.staffRequests.pendingFor(teamId),
        lastDecisionFor: (teamId) => this.staffRequests.lastDecisionFor(teamId),
        create: (input) => this.staffRequests.create(input),
      },
      // 交叉審查（Codex 第二輪）：reviews 在下面才建，呼叫時一定已經有了。
      requestReview: (input) => this.reviews.requestByLead(input),
      reviewsLeft: (teamId) => this.reviews.leadRequestsLeft(teamId),
      boardReviewsLeft: () => this.reviews.boardRequestsLeft(),
      reviewLimit: () => this.store.getSettings().review.leadPerHour,
    });
    this.staffRequests = new StaffRequestEngine({
      store: deps.store,
      now: deps.now,
      ttlMs: deps.timing.staffRequestTtlMs,
      delivery: this.delivery,
      audit: (userId, sessionId, action, detail) => this.audit(userId, sessionId, action, detail),
      spawn: (leadId, teamId, args, bypass) =>
        this.dispatch.spawnApproved(leadId, teamId, args, bypass),
      activity: (entry) => this.recordStaffActivity(entry),
      changed: (items) => this.broadcast({ type: 'staff.requests', items }),
      notify: (request) => this.notifyStaffRequest(request),
      guarded: (label, fn) => this.guarded(label, fn),
    });
    this.reviews = new ReviewEngine({
      store: deps.store,
      now: deps.now,
      delivery: this.delivery,
      audit: (userId, sessionId, action, detail) => this.audit(userId, sessionId, action, detail),
      broadcast: (review) => this.broadcast({ type: 'review.updated', review }),
      features: (machineId) => this.daemonFor(machineId)?.features ?? null,
      machine: (machineId) => this.store.getMachine(machineId),
      send: (machineId, message) => {
        const conn = this.daemonFor(machineId);
        if (!conn) return false;
        this.send(conn.ws, message);
        return true;
      },
      prepare: async (machineId, message) => {
        const reply = await this.askDaemon(
          machineId,
          'review.prepared',
          REVIEW_PREPARE_TIMEOUT_MS,
          message,
        );
        return { diff: reply.diff, error: reply.error };
      },
      settings: () => this.store.getSettings().review,
      paused: () => this.pause !== null,
      teamHeld: (teamId) => this.store.getTeam(teamId)?.hold != null,
      notify: (event) => this.notifyReview(event),
      guarded: (label, fn) => this.guarded(label, fn),
    });
    this.broadcasts = new BroadcastEngine({
      store: deps.store,
      now: deps.now,
      delivery: this.delivery,
      audit: (userId, sessionId, action, detail) => this.audit(userId, sessionId, action, detail),
      paused: () => this.pause !== null,
      changed: (broadcast) => this.broadcast({ type: 'broadcast.updated', broadcast }),
      userInput: (sessionId) => {
        this.handoff.onUserInput(sessionId);
        this.roundLimits.delete(sessionId);
        this.guarded('auto continue', () => this.autoContinue.onUserInput(sessionId));
      },
    });
    this.progress = new ProgressEngine({
      store: deps.store,
      now: deps.now,
      audit: (userId, sessionId, action, detail) => this.audit(userId, sessionId, action, detail),
      changed: (card) => this.broadcast({ type: 'progress.updated', card }),
      enabled: () => this.store.getSettings().memory,
      broadcasts: this.broadcasts,
      staffing: (caller, team) =>
        this.store.getSettings().dispatch ? this.dispatch.staffingFor(caller, team) : null,
    });
    this.zoneGroups = new ZoneGroupStore({
      store: deps.store,
      audit: (userId, sessionId, action, detail) => this.audit(userId, sessionId, action, detail),
      changed: (zoneGroups) => this.broadcast({ type: 'zone.groups', zoneGroups }),
    });
    this.presets = new TeamPresets({
      db: deps.store.db,
      now: deps.now,
      audit: (userId, sessionId, action, detail) => this.audit(userId, sessionId, action, detail),
      changed: (presets) => this.broadcast({ type: 'preset.list', presets }),
    });
    this.deepSearch = new DeepSearchEngine<ClientConn>({
      store: deps.store,
      daemon: (machineId) => {
        const conn = this.daemonFor(machineId);
        return conn
          ? { features: conn.features, send: (message) => this.send(conn.ws, message) }
          : null;
      },
      sendClient: (client, message) => this.send(client.ws, message),
      audit: (userId, action, detail) => this.audit(userId, null, action, detail),
      now: () => deps.now().getTime(),
      limits: { deadlineMs: deps.timing.deepSearchDeadlineMs },
      graceMs: deps.timing.deepSearchGraceMs,
    });
    this.coalescer = new NotifyCoalescer({
      now: () => deps.now().getTime(),
      windows: {
        normalMs: deps.timing.notifyWindowMs,
        urgentMs: deps.timing.notifyPermissionWindowMs,
        maxMs: deps.timing.notifyMaxWindowMs,
      },
      flush: (triggered) => this.guarded('notify summary', () => this.flushSummary(triggered)),
    });
    // 送字佇列在記憶體，上次關機時排隊的已經不在：標成沒送出，不自動重送。
    this.tasks.restore();
    // 上次關機時的連線都不在了：機器與 session 先視為離線，等 daemon 回來對帳。
    for (const machine of this.store.listMachines()) this.markMachineOffline(machine.id);
    // 排好的自動接續存在資料庫：照樣計時（到時候 session 還沒回來就等它回來）。
    this.autoContinue.restore();
    // 等隊長：送字佇列沒了，指向已經不在的隊長的記錄清掉；寬限期計時器重排。
    this.store.pruneAwaitingLead();
    this.dispatch.resumeTimers();
    // 加開申請（§23）：待處理的重排 30 分鐘計時器；已處理但通知還沒送到隊長的重新排送。
    this.staffRequests.restore();
    // 交叉審查：上一輪沒跑完的（hub 重啟後收不到結果）標成失敗。
    this.reviews.recover();
    this.heartbeat = setInterval(
      () => this.guarded('heartbeat', () => this.tick()),
      deps.timing.heartbeatMs,
    );
    this.heartbeat.unref();
  }

  private nowIso(): string {
    return this.deps.now().toISOString();
  }

  /** 計時器與 socket 事件裡的例外沒有人接，不擋下來整個 hub 會掛掉。 */
  private guarded(label: string, fn: () => void): void {
    try {
      fn();
    } catch (error) {
      this.log.error({ err: error }, `${label} failed`);
    }
  }

  // ── 連線：daemon ─────────────────────────────────────
  attachDaemon(ws: WebSocket, machine: Machine): void {
    const conn: DaemonConn = {
      ws,
      machineId: machine.id,
      helloed: false,
      alive: true,
      retired: false,
      helloTimer: null,
      features: new Set(),
      sessionHost: null,
    };
    conn.helloTimer = setTimeout(() => {
      this.log.warn({ machineId: machine.id }, 'daemon did not send hello in time');
      ws.close(CLOSE_HELLO_TIMEOUT, 'hello timeout');
    }, this.timing.helloTimeoutMs);
    conn.helloTimer.unref();

    // 同一台機器重連：新連線為準，舊連線的 close 事件不能把機器標成離線。
    const previous = this.daemons.get(machine.id);
    if (previous) {
      this.retireDaemon(previous);
      previous.ws.close(CLOSE_REPLACED, 'replaced by newer connection');
    }
    this.daemons.set(machine.id, conn);

    ws.on('pong', () => {
      conn.alive = true;
    });
    ws.on('message', (raw, isBinary) => {
      if (conn.retired) return;
      try {
        this.onDaemonRaw(conn, raw.toString(), isBinary);
      } catch (error) {
        this.log.error({ err: error, machineId: conn.machineId }, 'daemon message failed');
      }
    });
    ws.on('close', () => this.guarded('daemon close', () => this.onDaemonClose(conn)));
    ws.on('error', (error) => this.log.warn({ err: error }, 'daemon socket error'));
  }

  private retireDaemon(conn: DaemonConn): void {
    conn.retired = true;
    // 被取代或撤銷的連線不會再回搜尋結果：進行中的深層搜尋這台標失聯。
    this.deepSearch.onDaemonGone(conn.machineId);
    if (conn.helloTimer) clearTimeout(conn.helloTimer);
    conn.helloTimer = null;
  }

  private onDaemonRaw(conn: DaemonConn, raw: string, isBinary: boolean): void {
    // HubToDaemon 沒有 error 訊息可回，只記 log、丟棄，不斷線。
    let json: unknown;
    try {
      json = isBinary ? undefined : JSON.parse(raw);
    } catch {
      json = undefined;
    }
    const parsed = DaemonToHub.safeParse(json);
    if (!parsed.success) {
      this.log.warn({ machineId: conn.machineId }, 'dropped invalid daemon message');
      return;
    }
    const msg = parsed.data;
    if (msg.type === 'daemon.hello') {
      this.onHello(conn, msg);
      return;
    }
    if (!conn.helloed) {
      this.log.warn({ machineId: conn.machineId, type: msg.type }, 'message before daemon.hello');
      return;
    }
    switch (msg.type) {
      case 'session.created': {
        const pending = this.takePendingCreate(msg.requestId, conn.machineId);
        if (pending && pending.sessionId !== msg.session.id) {
          this.log.warn({ requestId: msg.requestId }, 'session.created id mismatch');
          return;
        }
        if (this.ownsSession(conn, msg.session.id)) {
          this.store.setPendingSpec(msg.session.id, null);
          this.applyRuntime(msg.session);
          // 新 PTY 的 seq 重新開始，daemon 也還沒有這個 PTY 的訂閱，畫面開著的人要重新要快照。
          this.relay.resubscribe([msg.session.id]);
        }
        return;
      }
      case 'session.createFailed': {
        const pending = this.takePendingCreate(msg.requestId, conn.machineId);
        if (pending) this.failStart(pending.sessionId, msg.error);
        return;
      }
      case 'session.runtime': {
        if (!this.ownsSession(conn, msg.session.id)) return;
        const wasEnded = this.store.getSession(msg.session.id)?.endedAt !== null;
        this.applyRuntime(msg.session);
        // 已結束的 session 又活過來（daemon 修好環境後重啟）：同樣是新的 PTY。
        if (wasEnded && msg.session.endedAt === null) this.relay.resubscribe([msg.session.id]);
        return;
      }
      case 'terminal.signalResult':
        if (this.ownsSession(conn, msg.sessionId)) this.onPauseSignalResult(msg);
        return;
      case 'session.event':
        // handoff.*、task.*、dispatch.* 只能由 hub 自己寫（引擎讀它當分界，畫布拿它畫動畫），daemon 送來的不收。
        if (/^(handoff|task|dispatch)\./.test(msg.event.type)) return;
        if (this.ownsSession(conn, msg.event.sessionId) && this.store.insertEvent(msg.event)) {
          this.broadcast({ type: 'session.event', event: msg.event });
          this.guarded('handoff', () => this.handoff.onEvent(msg.event));
          this.guarded('tasks', () => this.tasks.onEvent(msg.event));
          this.guarded('dispatch', () => this.dispatch.onEvent(msg.event));
        }
        return;
      case 'dispatch.request':
        this.onDispatchRequest(conn, msg);
        return;
      case 'update.status':
        this.release.onUpdateStatus(conn.machineId, msg.state);
        return;
      case 'daemon.alert':
        this.onDaemonAlert(conn.machineId, msg.code, msg.message);
        return;
      case 'sessionHost.status':
        conn.sessionHost = msg.state;
        return;
      case 'daemon.capabilities':
        // Codex 模型目錄在背景抓完、CLI 版本變了（§26.11）：整份換掉，推給畫面。
        this.store.setMachineCapabilities(conn.machineId, msg.capabilities);
        this.broadcastMachine(conn.machineId);
        return;
      case 'session.modelOptionsDropped':
        if (this.ownsSession(conn, msg.sessionId)) this.onModelOptionsDropped(msg);
        return;
      case 'terminal.output':
        if (this.ownsSession(conn, msg.sessionId)) {
          this.prompts.onOutput(msg.sessionId, msg.data);
          this.relay.onOutput(msg.sessionId, JSON.stringify(msg));
        }
        return;
      case 'terminal.snapshot':
        if (this.ownsSession(conn, msg.sessionId)) {
          this.prompts.onSnapshot(msg.sessionId, msg.data);
          this.relay.onSnapshot(msg.sessionId, JSON.stringify(msg), msg);
        }
        return;
      case 'approval.requested':
        if (this.ownsSession(conn, msg.approval.sessionId)) {
          this.cacheApproval(msg.approval, conn.machineId);
        }
        return;
      case 'approval.resolved':
        if (this.ownsSession(conn, msg.sessionId)) {
          this.resolveCachedApproval(msg.approvalId, msg.sessionId, msg.by);
        }
        return;
      case 'resources':
        this.broadcastToWatchers({
          type: 'resources',
          sample: { ...msg.sample, machineId: conn.machineId },
        });
        return;
      case 'usage':
        this.recordUsage(conn.machineId, msg.summary, msg.detail ?? null, msg.codex ?? null);
        this.recordUsageHistory(conn, msg.detail ?? null, msg.codex ?? null, msg.history ?? null);
        return;
      case 'fs.listResult':
      case 'fs.gitInitResult':
      case 'session.inspectResult':
      case 'session.purgeResult':
      case 'session.transcriptResult':
      case 'review.prepared':
      case 'upload.writeResult':
        this.onDaemonReply(conn, msg);
        return;
      case 'review.side':
        this.reviews.onSide(conn.machineId, msg.reviewId, msg.side);
        return;
      case 'search.result':
      case 'search.done':
        this.deepSearch.onDaemonMessage(conn.machineId, msg);
        return;
    }
  }

  /**
   * 派工工具（CONTRACTS §11）：daemon 已用 session 的密鑰確認是它本人；這裡再確認 session 在這台機器上，
   * 能做什麼由 DispatchEngine 依團隊判斷。結果原樣回給 daemon，再交給 Claude。
   */
  private onDispatchRequest(
    conn: DaemonConn,
    msg: Extract<DaemonToHub, { type: 'dispatch.request' }>,
  ): void {
    let reply: { ok: boolean; text: string };
    if (!this.store.getSession(msg.sessionId) || !this.ownsSession(conn, msg.sessionId)) {
      reply = isMemoryTool(msg.tool)
        ? { ok: false, text: 'no_card_owner: This session is not known to Agent Board.' }
        : { ok: false, text: 'caller_inactive: This session is not known to Agent Board.' };
    } else {
      try {
        const { tool } = msg;
        reply = isMemoryTool(tool)
          ? this.progress.handleTool(msg.sessionId, tool, msg.args)
          : this.dispatch.handle(msg.sessionId, tool, msg.args);
      } catch (error) {
        this.log.error({ err: error, tool: msg.tool }, 'dispatch failed');
        reply = { ok: false, text: 'internal_error: Agent Board could not complete this request.' };
      }
    }
    this.send(conn.ws, { type: 'dispatch.reply', requestId: msg.requestId, ...reply });
  }

  /** daemon 只能碰自己機器上的 session；別台機器的 id 視同不存在。 */
  private ownsSession(conn: DaemonConn, sessionId: string): boolean {
    const owner = this.store.sessionMachineId(sessionId);
    if (owner === conn.machineId) return true;
    this.log.warn({ machineId: conn.machineId, sessionId }, 'daemon referenced foreign session');
    return false;
  }

  private onHello(conn: DaemonConn, msg: Extract<DaemonToHub, { type: 'daemon.hello' }>): void {
    if (conn.helloTimer) clearTimeout(conn.helloTimer);
    conn.helloTimer = null;
    // 協定版本差太多（§21.4）：記下版本（面板顯示「需要更新」），告訴 daemon 可以更新到哪一版，然後斷線。
    const compat = this.release.onHello(conn.machineId, msg);
    if (compat !== 'ok') {
      this.log.warn(
        { machineId: conn.machineId, protocolVersion: msg.protocolVersion, compat },
        'daemon protocol not compatible',
      );
      this.send(conn.ws, {
        type: 'daemon.rejected',
        reason: compat,
        hubProtocolVersion: PROTOCOL_VERSION,
        release: compat === 'needs_update' ? this.release.targetFor(conn.machineId) : null,
      });
      conn.ws.close(CLOSE_INCOMPATIBLE, compat);
      return;
    }
    conn.helloed = true;
    conn.features = new Set(msg.features);
    conn.sessionHost = msg.sessionHost ?? null;
    this.store.machineHello(conn.machineId, msg.os, msg.capabilities, this.nowIso());
    // 機器上線：它的 QUE 變成繼續後會開的（排隊統計）。
    this.pauseCountsChanged();
    this.send(conn.ws, this.welcomeFor(conn.machineId));
    // 團隊模式（審查 W3）：斷線期間設定或團隊變了，daemon 本機清單裡接回用的守則旗標重送一次。
    this.syncTeamLeads(conn.machineId);

    // session：有回報的用真實狀態；還標著活著但沒回報的，就是在斷線期間消失了。
    const reported = new Set<string>();
    for (const runtime of msg.sessions) {
      if (!this.store.getSession(runtime.id)) {
        // 只會發生在 hub 資料庫被換掉時。runtime 沒有名稱與模式，補建會顯示假資料，所以只記錄。
        this.log.warn({ sessionId: runtime.id }, 'daemon reported unknown session');
        continue;
      }
      if (!this.ownsSession(conn, runtime.id)) continue;
      reported.add(runtime.id);
      // 排隊中的 session 還要靠 pending_spec 才開得起來，這裡不能清。
      if (this.store.getSession(runtime.id)?.status !== 'queued') {
        this.store.setPendingSpec(runtime.id, null);
      }
      this.applyRuntime(runtime);
      // 封存時機器離線、沒停成的，現在補停（§9.1）。
      const current = this.store.getSession(runtime.id);
      if (current?.archived && current.endedAt === null) {
        this.send(conn.ws, { type: 'session.stop', sessionId: runtime.id });
      }
    }
    for (const session of this.store.listMachineSessions(conn.machineId)) {
      if (reported.has(session.id) || session.endedAt !== null || session.status === 'queued') {
        continue;
      }
      this.store.setPendingSpec(session.id, null);
      this.store.setPreOfflineStatus(session.id, null);
      // 使用者已經處理過的（done、archived）不改狀態也不推播，只記下結束時間，併發名額才會放出來。
      if (session.status === 'done' || session.archived) {
        this.updateFields(session, { endedAt: this.nowIso() });
      } else {
        // 分不出正常結束還是崩潰，推播會變成假警報：標在畫面上讓人自己看。
        this.setStatus(
          session,
          'error',
          SESSION_DETAIL_LOST,
          'daemon_reconcile',
          { endedAt: this.nowIso() },
          false,
        );
      }
    }

    this.reconcileApprovals(conn, msg.pendingApprovals);
    this.broadcastMachine(conn.machineId);

    // 串流與資源監看都在舊連線上，重連後要重新要。
    const mine = this.relay
      .subscribedSessions()
      .filter((id) => this.store.sessionMachineId(id) === conn.machineId);
    this.relay.resubscribe(mine);
    if (this.hasWatchers()) this.send(conn.ws, { type: 'resources.watch', watching: true });
    this.drainQueue();
  }

  private welcomeFor(machineId: string): HubToDaemon {
    const settings = this.store.getSettings();
    return {
      type: 'hub.welcome',
      machineId,
      dangerRules: settings.dangerRules,
      stuckMinutes: settings.stuckMinutes,
      dispatch: settings.dispatch,
      memory: settings.memory,
      codexMcp: settings.codexMcp,
      protocolVersion: PROTOCOL_VERSION,
      release: this.release.targetFor(machineId),
      usageHistory: true,
    };
  }

  /** 目標版本變了（新 canary、升 stable、切通道）：送給每台連著的 daemon（§21.3）。 */
  private sendReleaseTargets(): void {
    for (const conn of this.daemons.values()) {
      if (!conn.helloed || conn.retired) continue;
      this.send(conn.ws, {
        type: 'release.target',
        target: this.release.targetFor(conn.machineId),
        force: false,
      });
    }
  }

  /** 面板「立即更新」。 */
  updateMachineNow(machineId: string, user: User): void {
    if (!this.store.getMachine(machineId)) throw notFound('Machine');
    const conn = this.daemonFor(machineId);
    if (!conn) throw new HttpError(409, 'machine_offline', 'Machine is offline');
    // 更新程式還在跑（最近一小時內的進行中狀態）：不再送第二個（N2）。
    const running = this.release.record(machineId).update;
    if (
      running &&
      UPDATE_IN_PROGRESS.includes(running.phase) &&
      this.deps.now().getTime() - Date.parse(running.at) < UPDATE_STALE_MS
    ) {
      throw new HttpError(
        409,
        'update_in_progress',
        'An update is already running on this machine',
      );
    }
    // 「立即更新」解除手動回滾的暫停（M1）。
    this.release.releaseHold(machineId);
    const target = this.release.targetFor(machineId);
    if (!target) throw new HttpError(409, 'no_target', 'No release for this machine');
    this.audit(
      user.id,
      null,
      'release.update_now',
      JSON.stringify({ machineId, version: target.version }),
    );
    this.send(conn.ws, { type: 'release.target', target, force: true });
  }

  /** 面板「回滾到上一版」。 */
  rollbackMachine(machineId: string, user: User): void {
    if (!this.store.getMachine(machineId)) throw notFound('Machine');
    const conn = this.daemonFor(machineId);
    if (!conn) throw new HttpError(409, 'machine_offline', 'Machine is offline');
    // 更新程式還在跑（最近一小時內的進行中狀態）：不再送第二個（N2）。
    const running = this.release.record(machineId).update;
    if (
      running &&
      UPDATE_IN_PROGRESS.includes(running.phase) &&
      this.deps.now().getTime() - Date.parse(running.at) < UPDATE_STALE_MS
    ) {
      throw new HttpError(
        409,
        'update_in_progress',
        'An update is already running on this machine',
      );
    }
    const previous = this.release.record(machineId).previousVersion;
    if (!previous) throw new HttpError(409, 'no_previous', 'No previous version on this machine');
    // 0.0.0-legacy 或比第一個有更新程式的版本舊：舊 daemon 不寫健康狀態檔，自動回滾一定失敗（W6）。
    // win-x64 另有最低版本（審查 W4：0.1.6 以前的 hello 帶明文 token）。
    if (!rollbackSupported(previous, this.release.record(machineId).platform)) {
      throw new HttpError(
        409,
        'previous_unsupported',
        `Version ${previous} predates automatic updates; reinstall it with install.sh --from instead`,
      );
    }
    this.audit(user.id, null, 'release.rollback', JSON.stringify({ machineId, to: previous }));
    // 暫停退掉的那一版（M1）：不然 daemon 重連拿到同一個通道目標，一分鐘內又升回去。
    const current = this.release.record(machineId).version;
    if (current) this.release.holdVersion(machineId, current);
    this.send(conn.ws, { type: 'release.rollback' });
  }

  /**
   * 面板「重啟 session host」（owner，CONTRACTS §20.8）：該機所有 agent 結束一次、之後 --resume 接回。
   * 要 confirm；舊 daemon（沒有 `sessionHost.restart` 功能）回 409 daemon_too_old；daemon 不能自己重啟回 409 restart_unsupported。
   */
  restartSessionHost(machineId: string, user: User, confirm: boolean): void {
    const machine = this.store.getMachine(machineId);
    if (!machine) throw notFound('Machine');
    if (!confirm) {
      throw new HttpError(
        400,
        'confirm_required',
        'Restarting the session host ends every agent on this machine once. Send confirm: true.',
      );
    }
    const conn = this.daemonFor(machineId);
    if (!conn) throw new HttpError(409, 'machine_offline', 'Machine is offline');
    if (!conn.features.has(DAEMON_FEATURES.sessionHostRestart)) {
      throw new HttpError(409, 'daemon_too_old', 'This daemon cannot restart its session host');
    }
    if (conn.sessionHost?.mode === 'off') {
      throw new HttpError(
        409,
        'session_host_off',
        'This machine is set not to use a session host (AGENT_BOARD_SESSION_HOST=off)',
      );
    }
    if (conn.sessionHost && !conn.sessionHost.canRestart) {
      throw new HttpError(
        409,
        'restart_unsupported',
        'This machine cannot restart its session host by itself; restart the service manually',
      );
    }
    this.audit(
      user.id,
      null,
      'machine.sessionHostRestart',
      JSON.stringify({ machineId, machine: machine.name, mode: conn.sessionHost?.mode ?? null }),
    );
    this.send(conn.ws, { type: 'sessionHost.restart' });
  }

  /** session host 輸入可能失效的推播（固定文字，只有機器名稱；不帶使用者輸入或 Claude 寫的內容）。 */
  private notifyHostInputStuck(machineId: string, name: string): void {
    const settings = this.store.getSettings();
    if (!this.pushAllowed(settings)) return;
    this.sendPush(
      JSON.stringify({ kind: 'host_input_stuck', machineId, machine: name, at: this.nowIso() }),
    );
  }

  /** 更新失敗的推播：只有機器名稱、版本、原因代碼（不帶 Claude 寫的內容）。 */
  private notifyUpdateFailed(machineId: string, name: string, state: UpdateState): void {
    const settings = this.store.getSettings();
    if (!this.pushAllowed(settings)) return;
    this.sendPush(
      JSON.stringify({
        kind: 'update_failed',
        machineId,
        machine: name,
        version: state.toVersion,
        phase: state.phase,
        reason: state.reason,
        at: state.at,
      }),
    );
  }

  private onDaemonClose(conn: DaemonConn): void {
    if (conn.helloTimer) clearTimeout(conn.helloTimer);
    conn.helloTimer = null;
    if (conn.retired || this.daemons.get(conn.machineId) !== conn) return;
    this.daemons.delete(conn.machineId);
    this.deepSearch.onDaemonGone(conn.machineId);
    // 等 daemon 回報 Esc 結果的，斷線就不會有回報了（送了沒送不知道；成員之後 Stop 照常結算）。
    for (const sessionId of this.pauseInterrupts.keys()) {
      if (this.store.sessionMachineId(sessionId) === conn.machineId) {
        this.pauseInterrupts.delete(sessionId);
      }
    }
    if (this.closed) return;
    if (conn.helloed) this.release.onDisconnect(conn.machineId);
    this.markMachineOffline(conn.machineId);
  }

  private markMachineOffline(machineId: string): void {
    this.store.setMachineOffline(machineId, this.nowIso());
    this.pauseCountsChanged();
    for (const [requestId, pending] of this.pendingCreates) {
      if (pending.machineId !== machineId) continue;
      clearTimeout(pending.timer);
      this.pendingCreates.delete(requestId);
    }
    this.rejectRequests(
      machineId,
      new HttpError(502, 'daemon_disconnected', 'Daemon disconnected'),
    );
    for (const session of this.store.listMachineSessions(machineId)) {
      if (
        session.endedAt !== null ||
        session.status === 'done' ||
        session.status === 'queued' ||
        session.status === 'offline'
      ) {
        continue;
      }
      this.store.setPreOfflineStatus(session.id, session.status);
      this.setStatus(session, 'offline', null, 'daemon_disconnected');
    }
    this.broadcastMachine(machineId);
  }

  // ── 連線：瀏覽器 ─────────────────────────────────────
  attachClient(ws: WebSocket, user: User, tokenHash: string): void {
    const client: ClientConn = {
      ws,
      userId: user.id,
      tokenHash,
      alive: true,
      watching: false,
      inputs: new Map(),
    };
    this.clients.add(client);
    ws.on('pong', () => {
      client.alive = true;
    });
    ws.on('message', (raw, isBinary) => {
      try {
        this.onClientRaw(client, raw.toString(), isBinary);
      } catch (error) {
        this.log.error({ err: error }, 'client message failed');
        this.sendClientError(client, 'internal', 'Internal error');
      }
    });
    ws.on('close', () => this.guarded('client close', () => this.onClientClose(client)));
    ws.on('error', (error) => this.log.warn({ err: error }, 'client socket error'));
    this.send(ws, this.boardState());
  }

  private boardState(): HubToClient {
    return {
      type: 'board.state',
      machines: this.store.listMachines(),
      sessions: this.store.listSessions(false),
      approvals: this.approvalList(),
      waitingLimit: this.store.getSettings().notifications.waitingLimit,
      pause: this.boardPauseState(),
      zones: this.store.listZones(),
      zoneGroups: this.zoneGroups.get(),
      broadcasts: this.broadcasts.list(),
      progress: this.progress.list(),
      presets: this.presets.list(),
      teamActivity: this.store.listTeamActivity(),
      reviews: this.reviews.list(),
      staffRequests: this.staffRequests.list(),
      staffActivity: this.store.listStaffActivity(),
    };
  }

  // ── 團隊動態（隊長自主擴編，GM 2026-11-10，CONTRACTS §11.1） ──────────

  /**
   * 隊長新增或封存了成員：記一筆團隊動態（收件匣「團隊動態」）、推給每個 client，設定開著時推播。
   * 推播只帶名稱與種類（同其他推播：不帶 Claude 寫的理由），理由在收件匣看。
   */
  private recordTeamActivity(entry: Parameters<DispatchDeps['teamActivity']>[0]): void {
    const item: TeamActivity = {
      id: randomUUID(),
      at: this.nowIso(),
      kind: entry.kind,
      teamId: entry.team.id,
      teamName: entry.team.name,
      leadSessionId: entry.lead.id,
      leadName: entry.lead.name,
      memberSessionId: entry.member.id,
      memberName: entry.member.name,
      role: entry.role,
      reason: entry.reason,
      read: false,
      ...(entry.reviewId ? { reviewId: entry.reviewId } : {}),
    };
    const items = [item, ...this.store.listTeamActivity()];
    this.store.saveTeamActivity(items);
    this.broadcast({ type: 'team.activity', items: this.store.listTeamActivity() });
    this.notifyTeamActivity(item);
  }

  /**
   * 加開申請（§23）的團隊動態：申請、同意（成員欄位是開出來的成員）、拒絕、失效、開不起來。
   * 推播另外送（notifyStaffRequest，只有新申請），這裡不推。
   */
  private recordStaffActivity(entry: {
    kind: StaffActivity['kind'];
    request: StaffRequest;
    member?: Session;
    error?: string;
  }): void {
    const { request, member } = entry;
    const memberName = member?.name ?? request.memberName ?? request.name;
    const item: StaffActivity = {
      id: randomUUID(),
      at: this.nowIso(),
      kind: entry.kind,
      staffRequestId: request.id,
      teamId: request.teamId,
      teamName: request.teamName,
      leadSessionId: request.leadSessionId,
      leadName: request.leadName,
      role: request.role,
      limit: request.limit,
      reason: request.reason,
      ...(member ? { memberSessionId: member.id } : {}),
      ...(memberName ? { memberName } : {}),
      ...(entry.error ? { error: entry.error } : {}),
      read: false,
    };
    this.store.saveStaffActivity([item, ...this.store.listStaffActivity()]);
    this.broadcast({ type: 'staff.activity', items: this.store.listStaffActivity() });
  }

  /** 加開申請的動態標已讀：ids 沒給＝全部。 */
  readStaffActivity(ids: readonly string[] | undefined, user: User): StaffActivity[] {
    const pick = ids ? new Set(ids) : null;
    const items = this.store
      .listStaffActivity()
      .map((a) => (!pick || pick.has(a.id) ? { ...a, read: true } : a));
    this.store.saveStaffActivity(items);
    this.audit(user.id, null, 'staff_activity.read', JSON.stringify({ ids: ids ?? 'all' }));
    this.broadcast({ type: 'staff.activity', items });
    return items;
  }

  /** 加開申請的動態清除：ids 沒給＝全部。 */
  clearStaffActivity(ids: readonly string[] | undefined, user: User): StaffActivity[] {
    const pick = ids ? new Set(ids) : null;
    const items = pick ? this.store.listStaffActivity().filter((a) => !pick.has(a.id)) : [];
    this.store.saveStaffActivity(items);
    this.audit(user.id, null, 'staff_activity.clear', JSON.stringify({ ids: ids ?? 'all' }));
    this.broadcast({ type: 'staff.activity', items });
    return items;
  }

  /** 標已讀：ids 沒給＝全部。回傳新清單。 */
  readTeamActivity(ids: readonly string[] | undefined, user: User): TeamActivity[] {
    const pick = ids ? new Set(ids) : null;
    const items = this.store
      .listTeamActivity()
      .map((a) => (!pick || pick.has(a.id) ? { ...a, read: true } : a));
    this.store.saveTeamActivity(items);
    this.audit(user.id, null, 'team_activity.read', JSON.stringify({ ids: ids ?? 'all' }));
    this.broadcast({ type: 'team.activity', items });
    return items;
  }

  /** 清除：ids 沒給＝全部。回傳新清單。 */
  clearTeamActivity(ids: readonly string[] | undefined, user: User): TeamActivity[] {
    const pick = ids ? new Set(ids) : null;
    const items = pick ? this.store.listTeamActivity().filter((a) => !pick.has(a.id)) : [];
    this.store.saveTeamActivity(items);
    this.audit(user.id, null, 'team_activity.clear', JSON.stringify({ ids: ids ?? 'all' }));
    this.broadcast({ type: 'team.activity', items });
    return items;
  }

  /**
   * 擴編的帳號限流檢查（§11.1）：同機器、同帳號有還沒到重置時間的 rate_limited session（含呼叫者自己）。
   * 和排隊的 limitedSessions 不同：不看「限流時排隊」設定，一律不擴編。
   */
  private accountLimited(session: Session): boolean {
    const now = this.deps.now().getTime();
    return this.store
      .listMachineSessions(session.machineId)
      .some(
        (s) =>
          s.endedAt === null &&
          !s.archived &&
          s.status === 'rate_limited' &&
          sameAccount(s, session) &&
          !this.resetPassed(s, now),
      );
  }

  private approvalList(): Approval[] {
    return [...this.approvals.values()].map((a) => a.approval);
  }

  private onClientRaw(client: ClientConn, raw: string, isBinary: boolean): void {
    let json: unknown;
    try {
      json = isBinary ? undefined : JSON.parse(raw);
    } catch {
      json = undefined;
    }
    const parsed = ClientToHub.safeParse(json);
    if (!parsed.success) {
      this.sendClientError(client, 'invalid_message', 'Message failed validation');
      return;
    }
    const msg = parsed.data;
    switch (msg.type) {
      case 'ping':
        this.send(client.ws, { type: 'pong', at: msg.at });
        return;
      case 'resources.watch':
        this.setWatching(client, msg.watching);
        return;
      case 'terminal.unsubscribe':
        this.relay.unsubscribe(client, msg.sessionId);
        return;
      case 'approval.decide':
        this.decideApproval(client, msg);
        return;
      case 'search.deep': {
        // 深層搜尋（P3 ③b）：auth user 即可（同對話紀錄檢視）；結果只推給這條連線。
        this.deepSearch.start(client, client.userId, {
          searchId: msg.searchId,
          q: msg.q,
          scope: msg.scope,
          ...(msg.zoneId === undefined ? {} : { zoneId: msg.zoneId }),
          since: msg.since,
          archived: msg.archived,
          mask: msg.mask,
        });
        return;
      }
      case 'search.cancel':
        this.deepSearch.cancel(client, msg.searchId);
        return;
      default:
        break;
    }
    const session = this.store.getSession(msg.sessionId);
    if (!session) {
      this.sendClientError(client, 'session_not_found', `Unknown session ${msg.sessionId}`);
      return;
    }
    if (msg.type === 'terminal.subscribe') {
      this.relay.subscribe(client, msg.sessionId);
      return;
    }
    if (session.endedAt !== null) {
      this.sendClientError(client, 'session_ended', 'Session has ended');
      return;
    }
    if (!this.daemonFor(session.machineId)) {
      this.sendClientError(client, 'machine_offline', 'Machine is offline');
      return;
    }
    switch (msg.type) {
      case 'terminal.input':
        // 先寫 audit 再轉送：寫失敗就不送進終端機（例外由外層回 error）。
        this.auditInput(client, msg.sessionId, msg.data);
        if (/[\r\n]/.test(msg.data)) {
          this.handoff.onUserInput(msg.sessionId);
          this.roundLimits.delete(msg.sessionId);
        }
        // 使用者打了任何字：這次限流的自動接續取消（不能把我們的字接在他的字後面）。
        this.guarded('auto continue', () => this.autoContinue.onUserInput(msg.sessionId));
        // 在終端機裡按 Esc／Ctrl+C 中斷回合：派工成員手上的工作不會有 Stop，清掉（CONTRACTS §11）。
        if (msg.data === '\x1b' || msg.data === '\x03') this.interrupted(session);
        this.toSessionDaemon(msg.sessionId, msg);
        return;
      case 'terminal.resize': {
        // 只有尺寸擁有者的 resize 會套用（CONTRACTS §6.1 第 6 點）；claim 只在 hub 用，不轉給 daemon。
        const size = this.relay.resize(
          client,
          msg.sessionId,
          msg.cols,
          msg.rows,
          msg.claim === true,
        );
        if (size) {
          this.toSessionDaemon(msg.sessionId, {
            type: 'terminal.resize',
            sessionId: msg.sessionId,
            ...size,
          });
        }
        return;
      }
      case 'terminal.signal':
        client.inputs.get(msg.sessionId)?.clear();
        this.signal(client.userId, session, msg.signal);
        return;
    }
  }

  /** 使用者在終端機按的中斷／結束。 */
  private signal(userId: string, session: Session, signal: TerminalSignal): void {
    if (signal === 'terminate') this.handoff.onUserStop(session.id);
    else this.interrupted(session);
    this.guarded('auto continue', () => this.autoContinue.onUserInput(session.id));
    this.audit(userId, session.id, 'terminal.signal', signal);
    this.toSessionDaemon(session.id, { type: 'terminal.signal', sessionId: session.id, signal });
  }

  /** 只有回合進行中（會被中斷）才算；等輸入時按 Esc 只是關選單。 */
  private interrupted(session: Session): void {
    if (!['running', 'stuck', 'waiting_permission'].includes(session.status)) return;
    this.guarded('dispatch', () => this.dispatch.onInterrupt(session.id));
  }

  private auditInput(client: ClientConn, sessionId: string, data: string): void {
    let buffer = client.inputs.get(sessionId);
    if (!buffer) {
      buffer = new InputLineBuffer();
      client.inputs.set(sessionId, buffer);
    }
    for (const line of buffer.push(data)) {
      const atPrompt = this.prompts.atPasswordPrompt(sessionId);
      this.audit(client.userId, sessionId, 'terminal.input', atPrompt ? REDACTED_INPUT : line);
    }
  }

  private onClientClose(client: ClientConn): void {
    // 先算 watcher 再移除：setWatching 要看得到它原本的狀態才知道要不要通知 daemon。
    this.setWatching(client, false);
    this.clients.delete(client);
    this.relay.removeClient(client);
    this.deepSearch.onClientGone(client);
    // 還沒按 Enter 就離開的內容還留在 PTY 輸入列，也要留下紀錄。
    for (const [sessionId, buffer] of client.inputs) {
      const partial = buffer.flush();
      if (partial === null) continue;
      const atPrompt = this.prompts.atPasswordPrompt(sessionId);
      this.audit(
        client.userId,
        sessionId,
        'terminal.input.partial',
        atPrompt ? REDACTED_INPUT : partial,
      );
    }
  }

  private setWatching(client: ClientConn, watching: boolean): void {
    if (client.watching === watching) return;
    const before = this.hasWatchers();
    client.watching = watching;
    const after = this.hasWatchers();
    if (before === after || this.closed) return;
    for (const conn of this.daemons.values()) {
      if (conn.helloed) this.send(conn.ws, { type: 'resources.watch', watching: after });
    }
  }

  private hasWatchers(): boolean {
    for (const client of this.clients) if (client.watching) return true;
    return false;
  }

  /** 登出、改密碼、刪使用者時，既有的 WebSocket 要一起失效。 */
  dropClients(predicate: (client: { userId: string; tokenHash: string }) => boolean): void {
    for (const client of this.clients) {
      if (predicate(client)) client.ws.close(CLOSE_REVOKED, 'session revoked');
    }
  }

  // ── Approval ────────────────────────────────────────
  private cacheApproval(approval: Approval, machineId: string): void {
    const known = this.approvals.has(approval.id);
    this.approvals.set(approval.id, { approval, machineId });
    if (known) return;
    this.addEvent(approval.sessionId, 'approval.requested', {
      approvalId: approval.id,
      kind: approval.kind,
      toolName: approval.toolName,
    });
    this.broadcast({ type: 'approval.requested', approval });
    this.checkWaiting(true);
  }

  private resolveCachedApproval(
    approvalId: string,
    sessionId: string,
    by: 'web' | 'terminal' | 'timeout',
  ): void {
    const entry = this.approvals.get(approvalId);
    // 網頁決定時 hub 已經先處理完，daemon 的回音不用再發一次。
    if (!entry || entry.approval.sessionId !== sessionId) return;
    this.approvals.delete(approvalId);
    this.audit(null, sessionId, 'approval.resolved', JSON.stringify({ approvalId, by }));
    this.addEvent(sessionId, 'approval.resolved', { approvalId, by });
    this.broadcast({ type: 'approval.resolved', approvalId, sessionId, by });
    this.checkWaiting(true);
  }

  private reconcileApprovals(conn: DaemonConn, pending: Approval[]): void {
    const live = new Set<string>();
    for (const approval of pending) {
      if (
        !this.store.getSession(approval.sessionId) ||
        !this.ownsSession(conn, approval.sessionId)
      ) {
        continue;
      }
      live.add(approval.id);
      this.cacheApproval(approval, conn.machineId);
    }
    for (const [id, entry] of [...this.approvals]) {
      if (entry.machineId === conn.machineId && !live.has(id)) {
        this.resolveCachedApproval(id, entry.approval.sessionId, 'timeout');
      }
    }
  }

  private decideApproval(
    client: ClientConn,
    msg: Extract<ClientToHub, { type: 'approval.decide' }>,
  ): void {
    const entry = this.approvals.get(msg.approvalId);
    if (!entry || entry.approval.sessionId !== msg.sessionId) {
      this.sendClientError(client, 'approval_not_found', 'Approval is no longer pending');
      return;
    }
    // 危險指令只有 owner 能決定（CONTRACTS §2）。角色每次重查，不信連線建立時的狀態。
    if (entry.approval.kind === 'danger' && this.store.getUser(client.userId)?.role !== 'owner') {
      this.audit(
        client.userId,
        msg.sessionId,
        'approval.decide_forbidden',
        JSON.stringify({
          approvalId: msg.approvalId,
          matchedRule: entry.approval.matchedRule,
          behavior: msg.decision.behavior,
        }),
      );
      this.sendClientError(client, 'forbidden', 'Only an owner can decide dangerous commands');
      return;
    }
    const conn = this.daemonFor(entry.machineId);
    if (!conn) {
      this.sendClientError(client, 'machine_offline', 'Machine is offline');
      return;
    }
    // 先從快取移除：兩個人同時按，第二個會拿到 approval_not_found，不會把兩個決定都送出去。
    this.approvals.delete(msg.approvalId);
    const detail = {
      approvalId: msg.approvalId,
      kind: entry.approval.kind,
      toolName: entry.approval.toolName,
      matchedRule: entry.approval.matchedRule,
      decision: msg.decision,
    };
    this.audit(client.userId, msg.sessionId, 'approval.decide', JSON.stringify(detail));
    this.addEvent(msg.sessionId, 'approval.decided', { ...detail, userId: client.userId });
    this.send(conn.ws, {
      type: 'approval.decide',
      approvalId: msg.approvalId,
      sessionId: msg.sessionId,
      decision: msg.decision,
    });
    this.broadcast({
      type: 'approval.resolved',
      approvalId: msg.approvalId,
      sessionId: msg.sessionId,
      by: 'web',
    });
    this.checkWaiting(true);
  }

  // ── Session 生命週期 ─────────────────────────────────
  createSession(
    input: SessionSpec & {
      machineId: string;
      zoneId?: string;
      teamMode?: boolean;
      teamMembers?: TeamModeMember[];
    },
    user: User,
  ): Session & { teamModeResult?: TeamModeResult } {
    const { teamMode, teamMembers, ...rest } = input;
    if (teamMode !== true) return this.createSessionAs(rest, user.id, null);
    const result: { value?: TeamModeResult } = {};
    const session = this.createSessionAs(rest, user.id, null, {
      members: teamMembers ?? [],
      result,
    });
    return result.value ? { ...session, teamModeResult: result.value } : session;
  }

  /**
   * 團隊模式（CONTRACTS §27）能不能開：daemon 要認得（hello 宣告 `session.teamMode`）、派工工具要開著；
   * Codex 還要「Codex 掛 agent-board MCP」開著（不然 Codex 沒有派工工具）。回傳要放進 spec 的布林。
   * Claude 這台認不認得 `--append-system-prompt` 不擋：照樣建團隊，daemon 不帶守則（網頁事先提示）。
   */
  private teamLeadSpec(
    machineId: string,
    agent: AgentKind,
    presetMembers: boolean,
  ): NonNullable<SessionSpec['teamLead']> {
    if (!this.daemonFor(machineId)?.features.has(DAEMON_FEATURES.teamMode)) {
      throw conflict(
        'team_mode_unavailable',
        'The daemon on this machine is too old for team mode. Update Agent Board on that machine.',
      );
    }
    const settings = this.store.getSettings();
    if (!settings.dispatch) {
      throw conflict(
        'team_mode_dispatch_off',
        'Team mode needs session dispatch (MCP tools). Turn it on in Settings first.',
      );
    }
    if (agent === 'codex' && !settings.codexMcp) {
      throw conflict(
        'team_mode_codex_mcp_off',
        'Team mode for Codex needs the Agent Board MCP tools for Codex. Turn them on in Settings first.',
      );
    }
    // Codex 太舊（審查 W4）：不確定認得 developer_instructions，Codex 不開團隊模式。
    const capabilities = this.store.getMachine(machineId)?.capabilities;
    if (agent === 'codex' && teamModeSupport('codex', capabilities) === 'codex_too_old') {
      throw conflict(
        'team_mode_codex_too_old',
        `Team mode for Codex needs codex-cli ${TEAM_MODE_CODEX_MIN_VERSION} or newer on this machine.`,
      );
    }
    return { autoStaff: settings.autoStaff.enabled, presetMembers };
  }

  /**
   * 團隊模式的隊員（審查 W2）先檢查再開：人數（含隊長）不能超過設定的上限；主資料夾（沒開 worktree、會改檔案的）
   * 最多一位，隊長算在內（同 hub 的同資料夾規則）。不合就 400／409，什麼都不建。
   */
  private checkTeamModeMembers(lead: SessionSpec, members: readonly TeamModeMember[]): void {
    const limit = this.store.getSettings().autoStaff.teamLimit;
    if (members.length + 1 > limit) {
      throw new HttpError(
        400,
        'team_members_over_limit',
        `The team size limit is ${limit} (lead included); send at most ${limit - 1} members`,
      );
    }
    const writesMain = (readOnly: boolean, useWorktree: boolean) => !readOnly && !useWorktree;
    const mainWriters =
      (writesMain(lead.readOnly, lead.useWorktree) ? 1 : 0) +
      members.filter((m) => writesMain(isReadOnlyTeamRole(m.role), m.useWorktree)).length;
    if (mainWriters > 1) {
      throw conflict(
        'worktree_required',
        'Members that edit files each need their own worktree (only one may share the folder).',
      );
    }
  }

  /** 開一位團隊模式的隊員並加進團隊（同機器、同資料夾、沒有第一個指令）。失敗回錯誤代碼。 */
  private startTeamModeMember(
    lead: SessionSpec,
    member: TeamModeMember,
    team: Team,
    machineId: string,
    userId: string | null,
  ): { sessionId: string } | { code: string } {
    try {
      const created = this.createSessionAs(
        {
          name: member.name,
          projectId: lead.projectId,
          cwd: lead.cwd,
          useWorktree: member.useWorktree,
          permissionMode: member.permissionMode,
          model: member.model,
          accountProfile: null,
          resumeClaudeSessionId: null,
          firstPrompt: null,
          readOnly: isReadOnlyTeamRole(member.role),
          machineId,
          zoneId: team.zoneId,
        },
        userId,
        null,
      );
      this.store.upsertTeamMember({
        teamId: team.id,
        sessionId: created.id,
        role: member.role,
        ...(member.kind ? { kind: member.kind } : {}),
      });
      return { sessionId: created.id };
    } catch (error) {
      return { code: error instanceof HttpError ? error.code : 'start_failed' };
    }
  }

  /**
   * userId 為 null：派工工具開的（系統動作，dispatchedBy 是呼叫者）。
   * teamMode 不是 null：團隊模式（§27），建立時一起建新團隊、自己當隊長。
   */
  private createSessionAs(
    input: SessionSpec & { machineId: string; zoneId?: string },
    userId: string | null,
    dispatchedBy: string | null,
    teamMode: {
      members: readonly TeamModeMember[];
      result: { value?: TeamModeResult };
    } | null = null,
  ): Session {
    // teamLead 只能由 hub 依 teamMode 布林填（REST body 本來就沒有這個欄位，這裡再拿掉一次）。
    const { machineId, zoneId = this.store.defaultZoneId(), ...withLead } = input;
    const base: SessionSpec = { ...withLead };
    delete base.teamLead;
    if (!this.store.getMachine(machineId)) throw notFound('Machine');
    this.requireZone(zoneId);
    if (!this.daemonFor(machineId)) throw conflict('machine_offline', 'Machine is offline');
    const agent = agentOf(base);
    if (agent === 'codex') this.assertCodexReady(machineId, base);
    const given: SessionSpec = teamMode
      ? { ...base, teamLead: this.teamLeadSpec(machineId, agent, false) }
      : base;
    let spec = this.checkModelOptions(machineId, given);
    this.assertCwdNotDeleting(machineId, spec.cwd);
    if (teamMode) this.checkTeamModeMembers(spec, teamMode.members);
    // 團隊模式：一建立就是新團隊的隊長（名稱＝session 名稱，同 spawn_member 第一次開人時建的團隊）。
    const team: Team | null = teamMode
      ? {
          id: randomUUID(),
          name: spec.name,
          goal: '',
          doneCriteria: '',
          color: DEFAULT_TEAM_COLOR,
          contextMd: '',
          taskAuto: false,
          zoneId,
        }
      : null;
    if (team && teamMode) {
      // 隊員先開好、加進團隊，再開隊長（審查 W2）：隊長一開始 list_members 就看得到他們；守則那一句照實際結果帶。
      this.store.upsertTeam(team);
      const result: TeamModeResult = { teamId: team.id, members: [], failed: [] };
      teamMode.members.forEach((member, index) => {
        const started = this.startTeamModeMember(spec, member, team, machineId, userId);
        if ('sessionId' in started) {
          result.members.push({ index, sessionId: started.sessionId, name: member.name });
        } else {
          result.failed.push({ index, name: member.name, code: started.code });
        }
      });
      teamMode.result.value = result;
      spec = { ...spec, teamLead: { ...spec.teamLead!, presetMembers: result.members.length > 0 } };
    }
    const now = this.nowIso();
    const session: Session = {
      id: randomUUID(),
      machineId,
      projectId: spec.projectId,
      name: spec.name,
      cwd: spec.cwd,
      branch: null,
      worktreePath: null,
      permissionMode: spec.permissionMode,
      model: spec.model,
      accountProfile: spec.accountProfile,
      status: 'starting',
      statusDetail: null,
      claudeSessionId: spec.resumeClaudeSessionId,
      lastLines: [],
      lastOutputAt: null,
      statusSince: now,
      contextTokens: null,
      contextWindow: null,
      repoRoot: null,
      repoCommonDir: null,
      createdAt: now,
      endedAt: null,
      archived: false,
      archivedAt: null,
      readOnly: spec.readOnly,
      autoContinue: null,
      dispatchedBy,
      zoneId,
      ...(agent === 'codex' ? { agent } : {}),
      ...(spec.effort ? { effort: spec.effort } : {}),
      ...(spec.fallbackModel ? { fallbackModel: spec.fallbackModel } : {}),
      ...(teamMode ? { teamMode: true as const } : {}),
    };
    const blocked = this.queueReason(session);
    if (blocked !== undefined) {
      session.status = 'queued';
      session.statusDetail = blocked;
    }
    this.store.db.transaction(() => {
      this.store.insertSession(session, spec);
      if (agent === 'codex') this.store.setSessionAgent(session.id, agent);
      this.store.setSessionModelOpts(session.id, spec);
      if (team) {
        this.store.setSessionTeamMode(session.id);
        this.store.upsertTeamMember({ teamId: team.id, sessionId: session.id, role: 'lead' });
      }
      this.audit(
        userId,
        session.id,
        'session.create',
        JSON.stringify({
          ...(team
            ? {
                teamMode: true,
                teamId: team.id,
                presetMembers: spec.teamLead?.presetMembers ?? false,
                members: teamMode?.result.value?.members.length ?? 0,
                membersFailed: teamMode?.result.value?.failed.length ?? 0,
              }
            : {}),
          ...(agent === 'codex' ? { agent } : {}),
          name: spec.name,
          machineId,
          cwd: spec.cwd,
          permissionMode: spec.permissionMode,
          model: spec.model,
          ...(spec.effort ? { effort: spec.effort } : {}),
          ...(spec.fallbackModel ? { fallbackModel: spec.fallbackModel } : {}),
          useWorktree: spec.useWorktree,
          readOnly: spec.readOnly,
          ...(dispatchedBy ? { dispatchedBy } : {}),
        }),
      );
      // firstPrompt 也是送入終端機的輸入。
      if (spec.firstPrompt !== null) {
        this.audit(userId, session.id, 'terminal.input', spec.firstPrompt);
      }
    })();
    this.broadcast({ type: 'session.updated', session });
    // 畫布馬上出現團隊框（不等 10 秒輪詢）。
    if (team) this.broadcastTeam(team.id);
    if (session.status === 'starting') this.dispatchCreate(session, spec);
    else {
      this.scheduleResetDrain();
      this.pauseCountsChanged();
    }
    return session;
  }

  /**
   * 模型細部設定（CONTRACTS §26）：模型名稱只收安全字元、推理強度依 agent 白名單、備援只有 Claude 而且不能和主模型相同，
   * 不合就 400。daemon 太舊（hello 沒有 `session.modelOptions`）：強度與備援拿掉（不送、不記），session 照開。
   */
  private checkModelOptions(machineId: string, spec: SessionSpec): SessionSpec {
    const agent = agentOf(spec);
    if (spec.model && !isSafeModelName(spec.model)) {
      throw new HttpError(
        400,
        'invalid_model',
        'Model names may only use letters, digits and . _ : / @ - [ ] (up to 100, not starting with -)',
      );
    }
    if (spec.effort && !validEffort(agent, spec.effort)) {
      throw new HttpError(
        400,
        'invalid_effort',
        `Effort ${spec.effort} is not available for ${agent}`,
      );
    }
    // Codex 的強度依那台模型目錄（§26.11）：目錄說這個模型不支援就 400（模型不在目錄、沒有目錄照白名單）。
    if (
      agent === 'codex' &&
      spec.effort &&
      !this.codexEffortSupported(machineId, spec.model, spec.effort)
    ) {
      const info = findCodexModel(
        this.store.getMachine(machineId)?.capabilities.codexModels,
        spec.model,
      );
      throw new HttpError(
        400,
        'invalid_effort',
        `Effort ${spec.effort} is not supported by ${spec.model ?? 'the default model'} on this machine` +
          (info?.efforts ? ` (supported: ${info.efforts.join(', ')})` : ''),
      );
    }
    if (spec.fallbackModel) {
      if (!supportsFallbackModel(agent)) {
        throw new HttpError(400, 'fallback_unsupported', 'Codex has no fallback model');
      }
      if (sameModel(spec.fallbackModel, spec.model)) {
        throw new HttpError(
          400,
          'fallback_same_as_model',
          'The fallback model must differ from the main model',
        );
      }
    }
    return this.supportedSpec(machineId, spec);
  }

  /**
   * 拿掉那台機器實際帶不了的強度與備援（§26.3、§26.10）：daemon 太舊（hello 沒有 `session.modelOptions`）全拿掉；
   * Claude 還要看那台 claude 認得的參數（`capabilities.claudeFlags`，`claude --help` 偵測；沒有＝都不帶）。
   * 建立、排隊後開始、接續、派工都經過這裡，所以舊版 claude 的機器不會收到它不認得的參數而開不起來。
   */
  private supportedSpec(machineId: string, spec: SessionSpec): SessionSpec {
    const { effort, fallbackModel, ...rest } = spec;
    if (!effort && !fallbackModel) return rest;
    const daemon = this.daemonFor(machineId);
    if (!daemon?.features.has(DAEMON_FEATURES.modelOptions)) return rest;
    const capabilities = this.store.getMachine(machineId)?.capabilities;
    const allowed = allowedModelOptions(agentOf(spec), capabilities?.claudeFlags ?? null, {
      model: spec.model,
      catalog: capabilities?.codexModels ?? null,
      // 舊 daemon（沒宣告依模型）只收 minimal～high，ultra 這類它的 SessionSpec 根本不認得（§26.11）。
      byModel: daemon.features.has(DAEMON_FEATURES.codexEffortsByModel),
    });
    return {
      ...rest,
      ...(effort && allowed.efforts.includes(effort) ? { effort } : {}),
      ...(fallbackModel && allowed.fallback ? { fallbackModel } : {}),
    };
  }

  /**
   * daemon 開 session 時沒帶的強度／備援（§26.11）：清掉記錄並推給畫面（比照 dispatchCreate 拿掉時的處理）。
   */
  private onModelOptionsDropped(
    msg: Extract<DaemonToHub, { type: 'session.modelOptionsDropped' }>,
  ): void {
    const session = this.store.getSession(msg.sessionId);
    if (!session) return;
    const effort = msg.effort ? undefined : session.effort;
    const fallbackModel = msg.fallbackModel ? undefined : session.fallbackModel;
    if (effort === session.effort && fallbackModel === session.fallbackModel) return;
    this.store.setSessionModelOpts(session.id, { effort, fallbackModel });
    this.audit(
      null,
      session.id,
      'session.model_options_dropped',
      JSON.stringify({
        ...(msg.effort && session.effort ? { effort: session.effort } : {}),
        ...(msg.fallbackModel && session.fallbackModel
          ? { fallbackModel: session.fallbackModel }
          : {}),
      }),
    );
    const fresh = this.store.getSession(session.id);
    if (fresh) this.broadcast({ type: 'session.updated', session: fresh });
  }

  /**
   * 那台的 Codex 模型目錄說這個模型支援這個強度嗎（§26.11）。模型不在目錄、沒有目錄：只看白名單。
   * 只看目錄，不看 daemon 新舊（舊 daemon 的限制由 supportedSpec 拿掉，不擋建立）。
   */
  private codexEffortSupported(machineId: string, model: string | null, effort: string): boolean {
    const catalog = this.store.getMachine(machineId)?.capabilities.codexModels ?? null;
    return allowedModelOptions('codex', null, { model, catalog, byModel: true }).efforts.includes(
      effort as never,
    );
  }

  private slotAvailable(): boolean {
    const max = this.store.getSettings().quotaGuards.maxConcurrentSessions;
    return max === null || this.store.countActiveSessions() < max;
  }

  /**
   * 現在不能開的原因（寫進 statusDetail）；undefined 表示可以開。帳號限流比較具體，先看；
   * 併發上限沿用舊行為，detail 是 null。
   */
  private queueReason(target: Session): string | null | undefined {
    if (this.limitedSessions(target).length > 0) return QUEUE_DETAIL_RATE_LIMITED;
    if (!this.slotAvailable()) return null;
    return undefined;
  }

  /**
   * 擋住 target 的限流中 session（§8-5）：同帳號、還活著、狀態是 rate_limited，
   * 而且訊息裡的重置時間（認得出來的話）還沒到。設定關掉就一律不擋。
   */
  private limitedSessions(target: Session): Session[] {
    if (!this.store.getSettings().quotaGuards.queueWhenRateLimited) return [];
    const now = this.deps.now().getTime();
    return this.store
      .listMachineSessions(target.machineId)
      .filter(
        (s) =>
          s.id !== target.id &&
          s.endedAt === null &&
          s.status === 'rate_limited' &&
          sameAccount(s, target) &&
          !this.resetPassed(s, now),
      );
  }

  private resetAt(session: Session): number | null {
    return parseRateLimitReset(session.statusDetail, new Date(session.statusSince));
  }

  private resetPassed(session: Session, now: number): boolean {
    const at = this.resetAt(session);
    return at !== null && now >= at + RATE_LIMIT_RESET_GRACE_MS;
  }

  /** 排隊中有人在等限流帳號、而且知道重置時間時，到時候再跑一次 drainQueue。 */
  private scheduleResetDrain(): void {
    if (this.resetTimer) clearTimeout(this.resetTimer);
    this.resetTimer = null;
    if (this.closed) return;
    let earliest: number | null = null;
    for (const { session } of this.store.queuedSessions()) {
      for (const limited of this.limitedSessions(session)) {
        const at = this.resetAt(limited);
        if (at !== null && (earliest === null || at < earliest)) earliest = at;
      }
    }
    if (earliest === null) return;
    const delay = earliest + RATE_LIMIT_RESET_GRACE_MS - this.deps.now().getTime();
    // setTimeout 上限約 24.8 天；超過就先睡到上限，醒來會重算。
    this.resetTimer = setTimeout(
      () => this.guarded('rate limit reset', () => this.drainQueue()),
      Math.min(Math.max(delay, 0), 2 ** 31 - 1),
    );
    this.resetTimer.unref();
  }

  /**
   * 開 Codex 的前提（§19）：那台的 daemon 宣告了 agent.codex（偵測到 codex；舊版 daemon 不認得 agent 欄位、
   * 會照 Claude 開，絕不能送）；帳號資料夾是 Claude Code 的設定，Codex 不支援。
   */
  private assertCodexReady(machineId: string, spec: Pick<SessionSpec, 'accountProfile'>): void {
    // 審查 W5：Codex 的 hook 指令用 POSIX 單引號，Windows 的 cmd 讀不懂（--socket、--key-file 會壞，危險指令檢查
    // 就失效）。Windows 機器先不開 Codex，說清楚原因。
    if (this.store.getMachine(machineId)?.os === 'win32') {
      throw conflict(
        'codex_windows_unsupported',
        'Codex sessions are not supported on Windows machines yet (the hook command does not work under cmd)',
      );
    }
    if (!this.daemonFor(machineId)?.features.has(DAEMON_FEATURES.codex)) {
      throw conflict('codex_unavailable', 'Codex CLI is not available on this machine');
    }
    if (spec.accountProfile) {
      throw new HttpError(
        400,
        'codex_account_profile',
        'Codex sessions do not support account folders',
      );
    }
  }

  /** 這個 session 現在是不是某一隊的隊長（team_members 的 role）。 */
  private isTeamLead(sessionId: string): boolean {
    return this.store
      .teamsOfSession(sessionId)
      .some((team) =>
        this.store
          .listTeamMembers(team.id)
          .some((m) => m.sessionId === sessionId && m.role === 'lead'),
      );
  }

  /**
   * 團隊模式的 session 現在該帶的守則旗標（審查 W3）；null＝不帶。不再是隊長就順便清掉 `sessionTeamMode`（不可逆）；
   * 派工、Codex MCP 關著只是這次不帶（設定打開後再接續又會帶）。presetMembers 一律 false（團隊早就在了）。
   */
  private currentTeamLead(session: Session): NonNullable<SessionSpec['teamLead']> | null {
    if (!session.teamMode) return null;
    if (!this.isTeamLead(session.id)) {
      this.dropTeamMode(session.id);
      return null;
    }
    const settings = this.store.getSettings();
    if (!settings.dispatch) return null;
    if (agentOf(session) === 'codex') {
      const capabilities = this.store.getMachine(session.machineId)?.capabilities;
      if (!settings.codexMcp || teamModeSupport('codex', capabilities) !== 'ok') return null;
    }
    return { autoStaff: settings.autoStaff.enabled, presetMembers: false };
  }

  /** 清掉團隊模式記錄，推給畫面，告訴 daemon 之後接回不帶守則。 */
  private dropTeamMode(sessionId: string): void {
    if (!this.store.clearSessionTeamMode(sessionId)) return;
    const fresh = this.store.getSession(sessionId);
    if (fresh) {
      this.broadcast({ type: 'session.updated', session: fresh });
      this.sendTeamLead(fresh, null);
    }
  }

  /** 送 daemon 本機清單要用的守則旗標（只給宣告 session.teamMode 的 daemon；已結束的不用）。 */
  private sendTeamLead(
    session: Session,
    teamLead: NonNullable<SessionSpec['teamLead']> | null,
  ): void {
    if (session.endedAt !== null) return;
    const conn = this.daemonFor(session.machineId);
    if (!conn?.features.has(DAEMON_FEATURES.teamMode)) return;
    this.send(conn.ws, { type: 'session.teamLead', sessionId: session.id, teamLead });
  }

  /**
   * 團隊刪了、成員被移出或改角色之後（審查 W3）：團隊模式的 session 不再是任何一隊的隊長就清掉記錄，
   * 之後接續、daemon 接回都不帶守則。rest.ts 的 teamsDelete／teamMembersPut／teamMembersDelete 呼叫。
   */
  revalidateTeamModes(): void {
    for (const id of this.store.teamModeSessionIds()) {
      if (!this.isTeamLead(id)) this.dropTeamMode(id);
    }
  }

  /**
   * 把現在該帶的守則旗標同步給 daemon（審查 W3）：daemon 重啟接回時用本機 sessions.json 的 spec，這裡讓它跟著
   * 設定（自主擴編、派工、Codex MCP）與團隊變化。machineId 給了只送那一台（daemon 剛連上）。
   */
  private syncTeamLeads(machineId?: string): void {
    for (const id of this.store.teamModeSessionIds()) {
      const session = this.store.getSession(id);
      if (!session || session.endedAt !== null) continue;
      if (machineId && session.machineId !== machineId) continue;
      this.sendTeamLead(session, this.currentTeamLead(session));
    }
  }

  private dispatchCreate(session: Session, spec: SessionSpec): void {
    const conn = this.daemonFor(session.machineId);
    if (!conn) return;
    // 排隊期間 daemon 換成沒有 codex 的版本：不送（舊 daemon 會照 Claude 開），直接標失敗。
    if (agentOf(spec) === 'codex' && !conn.features.has(DAEMON_FEATURES.codex)) {
      this.guarded('codex unavailable', () => this.failStart(session.id, 'codex_unavailable'));
      return;
    }
    // 團隊模式（§27）：排隊或接續期間 daemon 換成舊版就不帶守則（舊 daemon 的 zod 本來也會丟掉）；團隊照舊。
    if (spec.teamLead && !conn.features.has(DAEMON_FEATURES.teamMode)) {
      spec = { ...spec };
      delete spec.teamLead;
    }
    // 排隊或接續期間 daemon 換成舊版、或那台 claude 不認得（§26.10）：不送，也不再記著，並推給畫面（畫面才不會誤顯示）。
    if (spec.effort || spec.fallbackModel) {
      const supported = this.supportedSpec(session.machineId, spec);
      if (supported.effort !== spec.effort || supported.fallbackModel !== spec.fallbackModel) {
        spec = supported;
        this.store.setSessionModelOpts(session.id, supported);
        const fresh = this.store.getSession(session.id);
        if (fresh) this.broadcast({ type: 'session.updated', session: fresh });
      }
    }
    const requestId = randomUUID();
    const timer = setTimeout(() => {
      if (!this.pendingCreates.delete(requestId)) return;
      // 也許 session.created 沒來但 session.runtime 來了：已經動起來就不算失敗。
      if (this.store.getSession(session.id)?.status === 'starting') {
        this.guarded('create timeout', () =>
          this.failStart(session.id, SESSION_DETAIL_CREATE_TIMEOUT),
        );
      }
    }, this.timing.createTimeoutMs);
    timer.unref();
    this.pendingCreates.set(requestId, {
      sessionId: session.id,
      machineId: session.machineId,
      timer,
    });
    this.send(conn.ws, { type: 'session.create', requestId, sessionId: session.id, spec });
  }

  private takePendingCreate(requestId: string, machineId: string): PendingCreate | null {
    const pending = this.pendingCreates.get(requestId);
    if (!pending || pending.machineId !== machineId) return null;
    clearTimeout(pending.timer);
    this.pendingCreates.delete(requestId);
    return pending;
  }

  private failStart(sessionId: string, detail: string): void {
    const session = this.store.getSession(sessionId);
    if (!session) return;
    this.store.setPendingSpec(sessionId, null);
    this.setStatus(session, 'error', detail, 'create_failed', { endedAt: this.nowIso() });
  }

  /**
   * 有名額就依序開始；機器離線的先跳過，不擋後面的人。帳號限流的也跳過（別的帳號照開），
   * 排隊原因變了就更新 statusDetail，畫面才說得出現在在等什麼。
   * 全部暫停中一個都不開（QUE 維持排隊，繼續時再跑一次）。
   */
  private drainQueue(): void {
    if (this.closed) return;
    for (const { session, spec } of this.store.queuedSessions()) {
      const reason = this.queueReason(session);
      if (reason === undefined && this.daemonFor(session.machineId) && this.pause === null) {
        const clean = sanitizeSpec(spec);
        // 不合協定的 spec daemon 會整則丟掉，等到逾時；直接標失敗。
        if (clean === null) {
          const badProfile = validAccountProfile(spec.accountProfile) === undefined;
          this.failStart(
            session.id,
            badProfile ? 'invalid_account_profile' : 'invalid_session_spec',
          );
          continue;
        }
        const started = this.setStatus(session, 'starting', null, 'dequeued');
        this.dispatchCreate(started, clean);
        continue;
      }
      // 名額滿了但這個帳號沒限流：維持 null（等名額）。
      const detail = reason ?? null;
      if (session.statusDetail !== detail) this.updateFields(session, { statusDetail: detail });
    }
    this.scheduleResetDrain();
  }

  /** user 是 null＝系統（隊長用 release_member 封存成員時，GM 2026-11-10）。 */
  stopSession(id: string, user: User | null): Session {
    const session = this.requireSession(id);
    if (session.status === 'queued') {
      this.store.setPendingSpec(id, null);
      this.audit(user?.id ?? null, id, 'session.cancel', '');
      return this.setStatus(session, 'done', SESSION_DETAIL_CANCELLED, 'user_cancelled', {
        endedAt: this.nowIso(),
      });
    }
    if (session.endedAt !== null) throw conflict('session_ended', 'Session has already ended');
    const conn = this.daemonFor(session.machineId);
    if (!conn) throw conflict('machine_offline', 'Machine is offline');
    this.audit(user?.id ?? null, id, 'session.stop', '');
    this.handoff.onUserStop(id);
    this.send(conn.ws, { type: 'session.stop', sessionId: id });
    return session;
  }

  /** 協定沒有 resume 訊息：沿用 sessionId 再送一次 session.create，帶舊的 claude id。 */
  resumeSession(id: string, user: User): Session {
    let session = this.requireSession(id);
    this.assertNotDeleting(id);
    if (session.endedAt === null) throw conflict('session_active', 'Session is still active');
    // 不合 UUID 格式的 id daemon 會整則丟掉（§9.6），當成沒有。
    const claudeSessionId = validClaudeId(session.claudeSessionId);
    if (claudeSessionId === null) {
      throw conflict('no_claude_session', 'Session has no Claude conversation to resume');
    }
    // daemon 會把相對路徑當成相對於它自己的工作資料夾（§9.6）：不送出。
    const accountProfile = validAccountProfile(session.accountProfile);
    if (accountProfile === undefined) {
      throw conflict('invalid_account_profile', 'The account folder is not an absolute path');
    }
    // 模型名稱規則是 §26 才加的：舊資料不合就說清楚（daemon 不會默默改用預設），讓使用者清掉模型再接續。
    if (session.model && !isSafeModelName(session.model)) {
      throw conflict(
        'invalid_model',
        'The saved model name has characters Agent Board no longer passes to the CLI. Clear the model (Settings for this session) and resume again.',
      );
    }
    if (!this.daemonFor(session.machineId)) throw conflict('machine_offline', 'Machine is offline');
    if (agentOf(session) === 'codex') this.assertCodexReady(session.machineId, { accountProfile });
    // 接續已封存的：先還原，不然它會在跑卻不出現在畫布上（§9.1）。
    if (session.archived) session = this.restore(session, user, 'resume');
    const spec: SessionSpec = {
      name: session.name,
      projectId: session.projectId,
      cwd: session.worktreePath ?? session.cwd,
      useWorktree: false,
      permissionMode: session.permissionMode,
      model: session.model,
      accountProfile,
      resumeClaudeSessionId: claudeSessionId,
      firstPrompt: null,
      // 唯讀是建立時決定的，接續時照舊（daemon 才會再帶 --disallowedTools）。
      readOnly: session.readOnly,
      // Codex：`codex resume <thread id>`（claudeSessionId 存的是 thread id）。
      ...(agentOf(session) === 'codex' ? { agent: 'codex' as const } : {}),
      // 推理強度與備援模型（§26）：建立時指定的，接續照舊帶。
      ...(session.effort ? { effort: session.effort } : {}),
      ...(session.fallbackModel ? { fallbackModel: session.fallbackModel } : {}),
    };
    // 團隊模式（§27，審查 W3）：接續時即時判斷——還是某一隊的隊長、派工開著、Codex 還要 MCP 開著與版本夠新——
    // 才帶守則（claude 的 --append-system-prompt 只對這次啟動有效）；自主擴編照現在的設定。已經不是隊長就清掉記錄。
    const teamLead = this.currentTeamLead(session);
    if (teamLead) spec.teamLead = teamLead;
    this.audit(user.id, id, 'session.resume', '');
    this.store.setPendingSpec(id, spec);
    const blocked = this.queueReason(session);
    const available = blocked === undefined;
    const next = this.setStatus(
      session,
      available ? 'starting' : 'queued',
      available ? null : blocked,
      'user_resumed',
      { endedAt: null },
    );
    if (available) this.dispatchCreate(next, spec);
    else this.scheduleResetDrain();
    return next;
  }

  /**
   * 補救（§26.10）：已結束的 session 拿掉推理強度與備援（options），或把模型改回 CLI 預設（model），下次接續就不帶。
   * 只改 hub 的記錄；daemon 本機的 spec 在接續時由 session.create 整份換掉，所以不用另外同步。只有 owner。
   */
  resetSessionModel(id: string, body: { options?: boolean; model?: boolean }, user: User): Session {
    const session = this.requireSession(id);
    this.assertNotDeleting(id);
    if (session.endedAt === null) {
      throw conflict(
        'session_active',
        'Stop the session first; the CLI already runs with these settings',
      );
    }
    if (!body.options && !body.model)
      throw new HttpError(400, 'nothing_to_reset', 'Nothing to reset');
    const before = {
      model: session.model,
      effort: session.effort ?? null,
      fallbackModel: session.fallbackModel ?? null,
    };
    this.store.db.transaction(() => {
      if (body.options) this.store.setSessionModelOpts(id, {});
      if (body.model) this.store.setSessionModel(id, null);
      this.audit(user.id, id, 'session.model_reset', JSON.stringify({ ...body, before }));
    })();
    const next = this.requireSession(id);
    this.broadcast({ type: 'session.updated', session: next });
    return next;
  }

  updateSession(
    id: string,
    patch: {
      name?: string;
      projectId?: string | null;
      archived?: boolean;
      markDone?: true;
      zoneId?: string;
    },
    user: User,
  ): Session {
    let session = this.requireSession(id);
    // 單獨 session 真的換了工作區（是團隊成員時這欄被忽略，卡片不會動）：存好之後排到目標工作區右側空白。
    let placeInZone: string | null = null;
    if (patch.zoneId !== undefined) {
      this.requireZone(patch.zoneId);
      if (patch.zoneId !== session.zoneId) {
        this.audit(
          user.id,
          id,
          'session.zone',
          JSON.stringify({ from: session.zoneId, to: patch.zoneId }),
        );
        if (this.store.teamsOfSession(id).length === 0) placeInZone = patch.zoneId;
      }
    }
    const { markDone, archived, ...fields } = patch;
    // 封存要先停（可能因機器離線失敗），失敗時其他欄位也不改。
    if (archived === true && !session.archived) session = this.archive(session, user);
    else if (archived === false && session.archived) {
      this.assertNotDeleting(id);
      session = this.restore(session, user);
    }
    const defined = Object.fromEntries(
      Object.entries(fields).filter(([, value]) => value !== undefined),
    );
    if (Object.keys(defined).length > 0) session = this.updateFields(session, defined);
    if (placeInZone !== null) this.placeInZone([id], placeInZone);
    if (markDone && session.status !== 'done') {
      this.audit(user.id, id, 'session.mark_done', '');
      // 使用者親自判定完成，接下來的交接不算上一條鏈的延續。
      this.handoff.onUserInput(id);
      this.store.setPendingSpec(id, null);
      session = this.setStatus(
        session,
        'done',
        null,
        'user_marked_done',
        session.status === 'queued' ? { endedAt: this.nowIso() } : {},
      );
    }
    return session;
  }

  /**
   * §9.1：還沒結束的先停（排隊的取消，其他與 sessionsStop 同一條路；機器離線就 409，不封存），
   * 再暫停從它出發或指向它的交接規則。
   */
  private archive(session: Session, user: User | null, by?: Session): Session {
    const live = session.endedAt === null;
    // 機器離線停不了：照樣封存，等 daemon 重連的 hello 對帳時補送 stop。
    const stopPending = live && session.status !== 'queued' && !this.daemonFor(session.machineId);
    const stopped = live && !stopPending;
    if (stopped) this.stopSession(session.id, user);
    if (stopPending) this.handoff.onUserStop(session.id);
    const rulesPaused = this.store.disableRulesTouching(session.id);
    const current = this.requireSession(session.id);
    const next = this.updateFields(current, { archived: true, archivedAt: this.nowIso() });
    this.audit(
      user?.id ?? null,
      session.id,
      'session.archive',
      JSON.stringify({ stopped, stopPending, rulesPaused, ...(by ? { byLead: by.id } : {}) }),
    );
    return next;
  }

  /** 不自動重開，也不恢復被暫停的交接規則。 */
  private restore(session: Session, user: User, via: 'resume' | null = null): Session {
    const next = this.updateFields(session, { archived: false, archivedAt: null });
    this.audit(user.id, session.id, 'session.restore', via ? JSON.stringify({ via }) : '');
    return next;
  }

  private requireSession(id: string): Session {
    const session = this.store.getSession(id);
    if (!session) throw notFound('Session');
    return session;
  }

  /** daemon 回報的欄位覆蓋 hub 的（§2）；archived、projectId、name 與 hub 專屬狀態不動。 */
  private applyRuntime(runtime: SessionRuntime): void {
    const prev = this.store.getSession(runtime.id);
    if (!prev || prev.status === 'queued') return;
    this.inputReady.set(runtime.id, runtime.inputReady === true);
    const wasOffline = prev.status === 'offline';
    const preOffline = wasOffline ? this.store.preOfflineStatus(runtime.id) : null;
    const exitedCleanly = runtime.status === 'done' && runtime.endedAt !== null;
    // 使用者標記完成後又在同一個行程裡開始工作（例如送了 /clear 再下指令），就不算完成了。
    const resumedAfterDone =
      prev.status === 'done' &&
      runtime.endedAt === null &&
      runtime.status === 'running' &&
      runtime.statusSince > prev.statusSince;
    const keepStatus =
      (prev.status === 'done' && !resumedAfterDone) ||
      (HUB_ONLY_STATUSES.includes(runtime.status) && !exitedCleanly);
    const next: Session = {
      ...prev,
      cwd: runtime.cwd,
      branch: runtime.branch,
      worktreePath: runtime.worktreePath,
      claudeSessionId: runtime.claudeSessionId,
      lastLines: runtime.lastLines,
      lastOutputAt: runtime.lastOutputAt,
      contextTokens: runtime.contextTokens,
      contextWindow: runtime.contextWindow,
      repoRoot: runtime.repoRoot,
      repoCommonDir: runtime.repoCommonDir,
      endedAt: runtime.endedAt,
      ...(keepStatus
        ? {}
        : {
            status: runtime.status,
            statusDetail: runtime.statusDetail,
            statusSince: runtime.statusSince,
          }),
    };
    this.store.updateSession(next);
    if (wasOffline && !keepStatus) this.store.setPreOfflineStatus(runtime.id, null);
    // 斷線前就在等人的 session，重連不算「新進入」，不重複推播。
    this.afterChange(prev, next, !(wasOffline && preOffline === next.status));
  }

  /** hub 自己決定的狀態變化：寫 session_events 並通知前端。 */
  private setStatus(
    session: Session,
    status: SessionStatus,
    detail: string | null,
    reason: string,
    extra: Partial<Session> = {},
    notify = true,
  ): Session {
    const next: Session = {
      ...session,
      ...extra,
      status,
      statusDetail: detail,
      statusSince: status === session.status ? session.statusSince : this.nowIso(),
    };
    this.store.updateSession(next);
    if (status !== session.status) {
      // 狀態歷史也存 detail（舊資料頁要分得出 NEW 與 ASK，GM 2026-11-08）。
      this.addEvent(session.id, 'status', {
        from: session.status,
        fromDetail: session.statusDetail,
        to: status,
        detail,
        reason,
      });
    }
    this.afterChange(session, next, notify);
    return next;
  }

  private updateFields(session: Session, fields: Partial<Session>): Session {
    const next = { ...session, ...fields };
    this.store.updateSession(next);
    this.afterChange(session, next, false);
    return next;
  }

  private afterChange(prev: Session, rawNext: Session, mayNotify: boolean): void {
    // 等隊長／等成員結果是讀的時候算的（store.withAwaiting）：組出來的 next 可能帶著舊值，先重算。
    const next = this.store.withAwaiting(rawNext);
    this.sessionUpdated(next);
    // QUE 數、會放出的 QUE 數（名額、限流、機器在線都看狀態）都可能變了；沒變的不會推。
    if (prev.status !== next.status) this.pauseCountsChanged();
    // 「結果不明」當時沒推播；daemon 補送真正的結果時才算第一次得知，所以就算同樣是 error 也要發。
    const outcomeLearned =
      prev.statusDetail === SESSION_DETAIL_LOST && next.statusDetail !== SESSION_DETAIL_LOST;
    const entered = prev.status !== next.status || outcomeLearned;
    // 在等隊長／等成員結果的 waiting_input 不是在等你（GM 2026-11-11），不推播。
    if (mayNotify && entered && needsAttention(next.status) && !isAwaitingTeam(next)) {
      this.notifyAttention(next);
    }
    this.guarded('delivery', () => this.delivery.onSessionChange(prev, next));
    this.guarded('handoff', () => this.handoff.onSessionChange(prev, next, mayNotify && entered));
    this.guarded('auto continue', () => this.autoContinue.onSessionChange(prev, next));
    this.guarded('dispatch', () => this.dispatch.onSessionChange(prev, next));
    // 加開申請（§23 S1）：隊長被封存或結束，它的待處理申請直接失敗。
    if (prev.archived !== next.archived || prev.endedAt !== next.endedAt) {
      this.guarded('staff requests', () => this.staffRequests.revalidate());
    }
    if (next.endedAt !== null || next.archived) {
      this.roundLimits.delete(next.id);
      this.inputReady.delete(next.id);
    }
    if (
      prev.status !== next.status ||
      prev.statusDetail !== next.statusDetail ||
      prev.archived !== next.archived
    ) {
      this.checkWaiting(mayNotify);
    }
    // 離開限流（例如重置後繼續工作）也可能放出同帳號排隊中的 session（§8-5）；
    // 進入限流或重置時間變了，要重排計時器。
    const limitChanged =
      prev.status === 'rate_limited' || next.status === 'rate_limited'
        ? prev.status !== next.status || prev.statusDetail !== next.statusDetail
        : false;
    if ((holdsSlot(prev) && !holdsSlot(next)) || limitChanged) this.drainQueue();
  }

  private addEvent(
    sessionId: string,
    type: string,
    payload: Record<string, unknown>,
    at: string = this.nowIso(),
  ): void {
    const event = { id: randomUUID(), sessionId, type, payload, at };
    this.store.insertEvent(event);
    this.broadcast({ type: 'session.event', event });
  }

  // ── 團隊任務（任務自動執行，GM 2026-11-06）────────────
  createTask(teamId: string, input: Pick<Task, 'title' | 'ownerSessionId'>): Task {
    const task: Task = {
      id: randomUUID(),
      teamId,
      title: input.title,
      ownerSessionId: input.ownerSessionId,
      column: 'todo',
      number: this.store.takeTaskNumber(teamId),
      rejectCount: 0,
      needsUser: false,
      reviewerSessionId: null,
      auto: null,
    };
    this.store.upsertTask(task);
    return task;
  }

  /**
   * 使用者在任務板上改任務。移欄或換負責人：清掉「等你決定」與最後一步的顯示（使用者已經接手），
   * 退回次數保留（是任務的歷史，不悄悄歸零）。開關開著時，進入進行中／待審查會自動送出。
   */
  updateTask(
    id: string,
    patch: Partial<Pick<Task, 'title' | 'ownerSessionId' | 'column'>>,
    user: User,
  ): Task {
    const current = this.store.getTask(id);
    if (!current) throw notFound('Task');
    const defined = Object.fromEntries(
      Object.entries(patch).filter(([, value]) => value !== undefined),
    ) as typeof patch;
    let next: Task = { ...current, ...defined };
    if (next.column !== 'todo' && next.ownerSessionId === null) {
      throw conflict('task_unassigned', 'Assign the task before moving it');
    }
    const moved = next.column !== current.column || next.ownerSessionId !== current.ownerSessionId;
    if (moved) next = { ...next, needsUser: false, auto: null };
    this.store.upsertTask(next);
    if (moved) {
      this.audit(
        user.id,
        next.ownerSessionId,
        'task.update',
        JSON.stringify({
          taskId: id,
          teamId: next.teamId,
          number: next.number,
          column: next.column,
          ownerSessionId: next.ownerSessionId,
        }),
      );
    }
    this.guarded('tasks', () => this.tasks.userChanged(current, next));
    return this.store.getTask(id) ?? next;
  }

  deleteTask(id: string): void {
    const current = this.store.getTask(id);
    if (!current || !this.store.deleteTask(id)) throw notFound('Task');
    this.tasks.userDeleted(current);
  }

  /** 開關會決定要不要花成員的額度：誰開、誰關都寫 audit。關掉時排隊中的任務不送了。 */
  updateTeam(id: string, patch: Partial<Omit<Team, 'id'>>, user: User): Team {
    const current = this.store.getTeam(id);
    if (!current) throw notFound('Team');
    const defined = Object.fromEntries(
      Object.entries(patch).filter(([, value]) => value !== undefined),
    ) as typeof patch;
    const next: Team = { ...current, ...defined };
    if (next.zoneId !== current.zoneId) {
      this.requireZone(next.zoneId);
      this.audit(
        user.id,
        null,
        'team.zone',
        JSON.stringify({ teamId: id, from: current.zoneId, to: next.zoneId }),
      );
    }
    this.store.upsertTeam(next);
    if (next.zoneId !== current.zoneId) {
      this.placeInZone(
        this.store.listTeamMembers(id).map((m) => m.sessionId),
        next.zoneId,
      );
    }
    this.broadcastTeam(id);
    if (Boolean(current.sharedWriters) !== Boolean(next.sharedWriters)) {
      this.audit(
        user.id,
        null,
        'team.shared_writers',
        JSON.stringify({ teamId: id, on: !!next.sharedWriters }),
      );
    }
    if (Boolean(current.taskAuto) !== Boolean(next.taskAuto)) {
      this.audit(
        user.id,
        null,
        'team.task_auto',
        JSON.stringify({ teamId: id, on: !!next.taskAuto }),
      );
    }
    this.guarded('tasks', () => this.tasks.teamChanged(current, next));
    return this.store.getTeam(id) ?? next;
  }

  /** 團隊建立、修改後推給每個 client（不等前端輪詢）。不存在了就推 team.removed。 */
  broadcastTeam(teamId: string): void {
    const team = this.store.getTeam(teamId);
    this.broadcast(team ? { type: 'team.updated', team } : { type: 'team.removed', teamId });
  }

  // ── 全隊暫停／停止與恢復（CONTRACTS §17）──────────────
  /** 團隊目前的成員 session（封存的不算，和畫面一致）。 */
  private teamSessions(teamId: string): Session[] {
    return this.store
      .listTeamMembers(teamId)
      .map((m) => this.store.getSession(m.sessionId))
      .filter((s): s is Session => s !== null && !s.archived);
  }

  /**
   * 全隊暫停（pause）／全隊停止（stop）。hub 一次做完，瀏覽器做到一半斷線也不會只關了一半：
   * 1. 先關掉啟用中的交接規則與任務自動執行（不然中斷或結束本身又會觸發交接、送下一個任務），立刻記下關了哪些；
   * 2. pause：對工作中、卡住的成員送 Esc（等你允許的不送：對權限對話框按 Esc 等於拒絕）；
   *    stop：停掉活著的成員，記下停掉的（排隊中的只是取消，沒有對話可接回，不記）。
   * 已有記錄時再按＝合併：規則、成員取聯集，任務自動執行只要有一次是被關的就算，停止優先於暫停。
   */
  holdTeam(teamId: string, mode: TeamHoldMode, user: User): TeamHoldResult {
    const team = this.store.getTeam(teamId);
    if (!team) throw notFound('Team');
    const prev = team.hold ?? null;
    const turnedOff = this.store.listRules(teamId).filter((r) => r.enabled);
    for (const rule of turnedOff) {
      const next = { ...rule, enabled: false };
      this.store.upsertRule(next);
      this.audit(user.id, next.fromSessionId, 'handoff_rule.update', JSON.stringify(next));
    }
    const taskAuto = team.taskAuto === true;
    if (taskAuto) this.updateTeam(teamId, { taskAuto: false }, user);
    let hold: TeamHold = {
      mode: prev?.mode === 'stop' || mode === 'stop' ? 'stop' : 'pause',
      since: prev?.since ?? this.nowIso(),
      by: user.id,
      byName: user.name,
      ruleIds: union(
        prev?.ruleIds ?? [],
        turnedOff.map((r) => r.id),
      ),
      taskAuto: (prev?.taskAuto ?? false) || taskAuto,
      stoppedSessionIds: prev?.stoppedSessionIds ?? [],
    };
    this.store.setTeamHold(teamId, hold);

    const ref = (s: Session): TeamSessionRef => ({ sessionId: s.id, name: s.name });
    const result: TeamHoldResult = {
      team,
      rules: turnedOff.length,
      taskAuto,
      interrupted: [],
      offline: [],
      stopped: [],
      failed: [],
    };
    const members = this.teamSessions(teamId);
    if (mode === 'pause') {
      for (const s of members) {
        if (s.endedAt !== null || (s.status !== 'running' && s.status !== 'stuck')) continue;
        if (!this.daemonFor(s.machineId)) {
          result.offline.push(ref(s));
          continue;
        }
        this.signal(user.id, s, 'escape');
        result.interrupted.push(ref(s));
      }
    } else {
      const stoppedIds: string[] = [];
      for (const s of members) {
        if (s.endedAt !== null || s.status === 'done') continue;
        try {
          this.stopSession(s.id, user);
          result.stopped.push(ref(s));
          if (s.status !== 'queued') stoppedIds.push(s.id);
        } catch (e) {
          result.failed.push({ ...ref(s), code: e instanceof HttpError ? e.code : 'error' });
        }
      }
      hold = { ...hold, stoppedSessionIds: union(hold.stoppedSessionIds, stoppedIds) };
      this.store.setTeamHold(teamId, hold);
    }
    this.audit(
      user.id,
      null,
      'team.hold',
      JSON.stringify({
        teamId,
        mode,
        rules: turnedOff.map((r) => r.id),
        taskAuto,
        interrupted: result.interrupted.map((x) => x.sessionId),
        offline: result.offline.map((x) => x.sessionId),
        stopped: result.stopped.map((x) => x.sessionId),
        failed: result.failed,
      }),
    );
    this.broadcastTeam(teamId);
    return { ...result, team: this.store.getTeam(teamId) ?? team };
  }

  /**
   * 全隊繼續（pause 的記錄）／全隊啟動（stop 的記錄）。不自動送字（和「全部繼續」一樣不自動花額度）：
   * - stop：當初停掉、現在仍結束、機器在線的成員 `--resume` 接回原對話；失聯的留在記錄裡，機器回來再按一次；
   * - 打開當初關掉、現在還關著的規則與任務自動執行；暫停後被刪掉的略過、已被手動打開的不重複開。
   * 沒有失聯的就清掉記錄；有的話記錄只剩那些成員（規則與任務自動執行已經恢復過，不再碰）。
   */
  resumeTeam(teamId: string, user: User): TeamResumeResult {
    const team = this.store.getTeam(teamId);
    if (!team) throw notFound('Team');
    const hold = team.hold ?? null;
    const result: TeamResumeResult = {
      team,
      mode: hold?.mode ?? null,
      rules: { enabled: 0, alreadyOn: 0, deleted: 0 },
      taskAuto: 'none',
      resumed: [],
      offline: [],
      alreadyRunning: [],
      failed: [],
      gone: 0,
      boardPaused: this.pause !== null,
    };
    if (!hold) return result;

    const ref = (s: Session): TeamSessionRef => ({ sessionId: s.id, name: s.name });
    const memberIds = new Set(this.store.listTeamMembers(teamId).map((m) => m.sessionId));
    for (const id of hold.stoppedSessionIds) {
      const s = this.store.getSession(id);
      if (!s || !memberIds.has(id)) {
        result.gone += 1;
      } else if (s.endedAt === null) {
        result.alreadyRunning.push(ref(s));
      } else if (!this.daemonFor(s.machineId)) {
        result.offline.push(ref(s));
      } else {
        try {
          this.resumeSession(id, user);
          result.resumed.push(ref(s));
        } catch (e) {
          result.failed.push({ ...ref(s), code: e instanceof HttpError ? e.code : 'error' });
        }
      }
    }

    const enabled: string[] = [];
    for (const id of hold.ruleIds) {
      const rule = this.store.getRule(id);
      if (!rule || rule.teamId !== teamId) {
        result.rules.deleted += 1;
      } else if (rule.enabled) {
        result.rules.alreadyOn += 1;
      } else {
        const next = { ...rule, enabled: true };
        this.store.upsertRule(next);
        this.audit(user.id, next.fromSessionId, 'handoff_rule.update', JSON.stringify(next));
        enabled.push(id);
      }
    }
    result.rules.enabled = enabled.length;
    if (hold.taskAuto) {
      if (this.store.getTeam(teamId)?.taskAuto) {
        result.taskAuto = 'already_on';
      } else {
        this.updateTeam(teamId, { taskAuto: true }, user);
        result.taskAuto = 'enabled';
      }
    }

    this.store.setTeamHold(
      teamId,
      result.offline.length > 0
        ? {
            ...hold,
            ruleIds: [],
            taskAuto: false,
            stoppedSessionIds: result.offline.map((x) => x.sessionId),
          }
        : null,
    );
    this.audit(
      user.id,
      null,
      'team.resume',
      JSON.stringify({
        teamId,
        mode: hold.mode,
        rules: { enabled, alreadyOn: result.rules.alreadyOn, deleted: result.rules.deleted },
        taskAuto: result.taskAuto,
        resumed: result.resumed.map((x) => x.sessionId),
        offline: result.offline.map((x) => x.sessionId),
        alreadyRunning: result.alreadyRunning.map((x) => x.sessionId),
        failed: result.failed,
        gone: result.gone,
        boardPaused: result.boardPaused,
      }),
    );
    this.broadcastTeam(teamId);
    return { ...result, team: this.store.getTeam(teamId) ?? team };
  }

  /**
   * 成員離開團隊（或團隊刪掉）：它自己的工作區欄位原本被忽略，改成團隊所在的工作區，
   * 卡片才不會跳到別的工作區（P2 §2.2）。回傳有沒有改。
   */
  leaveTeamZone(sessionId: string, team: Team): void {
    const session = this.store.getSession(sessionId);
    if (!session || session.zoneId === team.zoneId) return;
    if (this.store.teamsOfSession(sessionId).length > 0) return;
    this.store.setSessionZone(sessionId, team.zoneId);
    this.broadcastSession(sessionId);
  }

  /** session 實際所在的工作區：團隊成員跟著團隊（在幾個團隊時取名稱排序第一個），否則看自己的。 */
  private effectiveZones(): Map<string, string> {
    const teamZone = new Map<string, string>();
    const teams = [...this.store.listTeams()].sort((a, b) => a.name.localeCompare(b.name));
    for (const team of teams) {
      for (const m of this.store.listTeamMembers(team.id)) {
        if (!teamZone.has(m.sessionId)) teamZone.set(m.sessionId, team.zoneId);
      }
    }
    const out = new Map<string, string>();
    for (const s of this.store.listSessions()) {
      if (!s.archived) out.set(s.id, teamZone.get(s.id) ?? s.zoneId);
    }
    return out;
  }

  /**
   * 移入工作區時排到目標工作區現有內容的右側空白（P2 §2.3、§2.8 必要規則：座標共用，不能疊在別人上面）。
   * 在 hub 做，所以不管從哪裡移（手機團隊面板、沒開畫布的瀏覽器、API），每個使用者存的版面都會排好。
   * 開著畫布的瀏覽器自己也會照同一個規則（zoneMoveShift）排一次再存回來，結果一樣。
   * 目標工作區沒有別的卡就不動。
   */
  private placeInZone(sessionIds: readonly string[], zoneId: string): void {
    this.guarded('zone placement', () => {
      const zones = this.effectiveZones();
      const moving = new Set(sessionIds.filter((sid) => zones.has(sid)));
      if (moving.size === 0) return;
      for (const userId of this.store.layoutUserIds(CANVAS_LAYOUT_SET)) {
        const rows = this.store.listLayouts(userId, CANVAS_LAYOUT_SET);
        const group = rows.filter((r) => moving.has(r.sessionId));
        const others = rows.filter(
          (r) => !moving.has(r.sessionId) && zones.get(r.sessionId) === zoneId,
        );
        const shift = zoneMoveShift(group, others);
        if (!shift) continue;
        this.store.shiftLayouts(
          userId,
          CANVAS_LAYOUT_SET,
          group.map((r) => r.sessionId),
          shift.dx,
          shift.dy,
        );
      }
    });
  }

  // ── 群發（P2 項目二）─────────────────────────────────
  teamBroadcast(teamId: string, text: string, targets: string[] | undefined, user: User) {
    return this.broadcasts.send(teamId, text, targets, user);
  }

  cancelBroadcast(broadcastId: string, sessionId: string, user: User) {
    return this.broadcasts.cancel(broadcastId, sessionId, user);
  }

  // ── 工作區（P2 項目二；程式內叫 zone）────────────────
  private requireZone(id: string): Zone {
    const zone = this.store.getZone(id);
    if (!zone) throw new HttpError(400, 'unknown_zone', `Unknown workspace ${id}`);
    return zone;
  }

  private broadcastZones(): void {
    this.broadcast({ type: 'zone.list', zones: this.store.listZones() });
  }

  createZone(name: string, user: User): Zone {
    const zone = this.store.insertZone({ id: randomUUID(), name, createdAt: this.nowIso() });
    this.audit(user.id, null, 'zone.create', JSON.stringify({ id: zone.id, name }));
    this.broadcastZones();
    return zone;
  }

  renameZone(id: string, name: string, user: User): Zone {
    const zone = this.store.getZone(id);
    if (!zone) throw notFound('Workspace');
    this.store.renameZone(id, name);
    this.audit(user.id, null, 'zone.rename', JSON.stringify({ id, from: zone.name, to: name }));
    this.broadcastZones();
    return { ...zone, name };
  }

  /**
   * 只有沒有團隊、也沒有單獨 session（沒封存的）時才能刪；最後一個不能刪。
   * 封存的 session、成員那欄、便利貼搬到第一個剩下的工作區。
   */
  deleteZone(id: string, user: User): void {
    const zones = this.store.listZones();
    const zone = zones.find((z) => z.id === id);
    if (!zone) throw notFound('Workspace');
    if (zones.length <= 1) throw conflict('last_zone', 'The last workspace cannot be deleted');
    const { teams, sessions } = this.store.zoneContents(id);
    if (teams > 0 || sessions > 0) {
      const detail: ZoneNotEmpty = { teams, sessions };
      throw new HttpError(
        409,
        'zone_not_empty',
        `Move ${teams} team(s) and ${sessions} session(s) to another workspace first (teams=${teams}, sessions=${sessions})`,
        undefined,
        detail,
      );
    }
    const fallback = zones.find((z) => z.id !== id)!;
    const moved = this.store
      .listSessions()
      .filter((s) => s.zoneId === id)
      .map((s) => s.id);
    // 便利貼不擋刪除（規格只看團隊與單獨 session），但會搬走：audit 記下搬了幾張、搬到哪裡。
    const movedNotes = this.store.countNotes(id);
    this.store.deleteZone(id, fallback.id);
    this.audit(
      user.id,
      null,
      'zone.delete',
      JSON.stringify({ id, name: zone.name, movedNotes, movedTo: fallback.id }),
    );
    for (const sessionId of moved) this.broadcastSession(sessionId);
    this.broadcastZones();
    // 分頁群組（§25）：刪掉的工作區從群組與順序拿掉；群組本身留著。
    this.zoneGroups.zoneDeleted();
  }

  // ── 機器 ─────────────────────────────────────────────
  deleteMachine(id: string, user: User): void {
    const machine = this.store.getMachine(id);
    if (!machine) throw notFound('Machine');
    const sessions = this.store.listMachineSessions(id);
    this.audit(user.id, null, 'machine.delete', JSON.stringify({ id, name: machine.name }));
    // 先刪 token（連同機器），這之後就算 daemon 重連也會在升級時被 401。
    this.store.deleteMachine(id);
    this.release.forgetMachine(id);
    const conn = this.daemons.get(id);
    if (conn) {
      // token 撤銷後沒人管得到那邊的 claude，連線還在就請它一起停。
      // 機器離線時送不到：daemon 重連被 401 持續拒絕後會自己停（daemon.ts REVOKED_GRACE_MS）。
      for (const session of sessions) {
        if (session.endedAt === null && conn.helloed) {
          this.send(conn.ws, { type: 'session.stop', sessionId: session.id });
        }
      }
      this.daemons.delete(id);
      this.retireDaemon(conn);
      conn.ws.close(CLOSE_REVOKED, 'machine removed');
      // 對方不回 close frame 也要斷。
      setTimeout(() => conn.ws.terminate(), 2000).unref();
    }
    for (const [requestId, pending] of this.pendingCreates) {
      if (pending.machineId !== id) continue;
      clearTimeout(pending.timer);
      this.pendingCreates.delete(requestId);
    }
    this.rejectRequests(id, new HttpError(502, 'daemon_disconnected', 'Machine removed'));
    this.usage.delete(id);
    this.store.deleteUsage(id);
    // session 已刪，不能寫 session_events；audit 沒有外鍵，照記。
    for (const [approvalId, entry] of [...this.approvals]) {
      if (entry.machineId !== id) continue;
      const { sessionId } = entry.approval;
      this.approvals.delete(approvalId);
      this.audit(
        null,
        sessionId,
        'approval.resolved',
        JSON.stringify({ approvalId, by: 'timeout', reason: 'machine_removed' }),
      );
      this.broadcast({ type: 'approval.resolved', approvalId, sessionId, by: 'timeout' });
    }
    for (const session of sessions) {
      this.prompts.forget(session.id);
      this.relay.dropSession(session.id);
      this.broadcast({ type: 'session.removed', sessionId: session.id });
    }
    this.broadcast({ type: 'machine.removed', machineId: id });
    this.drainQueue();
  }

  broadcastMachine(machineId: string): void {
    const machine = this.store.getMachine(machineId);
    if (machine) this.broadcast({ type: 'machine.updated', machine });
  }

  /**
   * 派工改了會影響 awaiting 的資料（DispatchDeps.awaitingChanged）：前後比對 `ids`，有變的重新廣播；
   * 從「等隊長／等成員結果」變回在等你而且 `notify` 時照常推播。巢狀呼叫（change 裡又 touch）只在最外層比對一次，
   * 同一個變化不會推兩次。「之前」用畫面上最後一次送出的值（寬限期到時 change 是空的，靠這個比出差別）。
   */
  private awaitingChanged(ids: readonly string[], change: () => void, notify: boolean): void {
    for (const id of ids) {
      if (!this.awaitingBefore.has(id)) {
        this.awaitingBefore.set(
          id,
          this.shownAwaiting.has(id)
            ? this.shownAwaiting.get(id)
            : this.store.getSession(id)?.awaiting,
        );
      }
      if (notify) this.awaitingNotify.add(id);
    }
    this.awaitingDepth += 1;
    try {
      change();
    } finally {
      this.awaitingDepth -= 1;
    }
    if (this.awaitingDepth > 0) return;
    const before = this.awaitingBefore;
    const notifyIds = this.awaitingNotify;
    this.awaitingBefore = new Map();
    this.awaitingNotify = new Set();
    let changed = false;
    for (const [id, was] of before) {
      const session = this.store.getSession(id);
      if (!session) {
        this.shownAwaiting.delete(id);
        continue;
      }
      // 和畫面上最後一次送出的值比（期間已經被狀態變化那條路廣播過同樣的值：不重送、不重複推播）。
      const shown = this.shownAwaiting.has(id) ? this.shownAwaiting.get(id) : was;
      if (session.awaiting === shown) continue;
      changed = true;
      this.sessionUpdated(session);
      if (notifyIds.has(id) && was !== undefined && sessionWaitsForUser(session)) {
        this.notifyAttention(session);
      }
    }
    if (changed) this.checkWaiting(notifyIds.size > 0);
  }

  broadcastSession(sessionId: string): void {
    const session = this.store.getSession(sessionId);
    if (session) this.sessionUpdated(session);
  }

  /** 推 session.updated，記下畫面上現在的 awaiting（寬限期到時、巢狀變動時拿來比對）。 */
  private sessionUpdated(session: Session): void {
    this.shownAwaiting.set(session.id, session.awaiting);
    this.broadcast({ type: 'session.updated', session });
  }

  latestUsage(machineId: string): UsageSummary | null {
    return this.usage.get(machineId)?.summary ?? null;
  }

  /** 用量詳情（GET /api/usage）：各機器最新的細項合成一份，Claude session 對應到看板上的東西。 */
  /**
   * 每日／每週摘要（CONTRACTS §33）：唯讀，只整理既有資料，不呼叫任何模型、不寫任何東西。
   * 時間比對用 ISO 字串（hub 寫入的時間都是 UTC `Z`），所以查詢前把 from／to 換成同一種格式。
   */
  summary(query: SummaryQuery): Summary {
    const problem = summarySpanProblem(query);
    if (problem) throw new HttpError(400, 'invalid_range', problem);
    const from = new Date(query.from).toISOString();
    const to = new Date(query.to).toISOString();
    const events = this.store.summaryEvents(SUMMARY_EVENT_TYPES, from, to, SUMMARY_ROW_LIMIT + 1);
    const audit = this.store.summaryAudit(SUMMARY_AUDIT_ACTIONS, from, to, SUMMARY_ROW_LIMIT + 1);
    const truncated = events.length > SUMMARY_ROW_LIMIT || audit.length > SUMMARY_ROW_LIMIT;
    const teams = this.store.listTeams();
    return buildDailySummary({
      from,
      to,
      now: this.deps.now(),
      sessions: this.store.listSessions(),
      teams,
      members: teams.flatMap((t) => this.store.listTeamMembers(t.id)),
      zones: this.store.listZones(),
      events: events.slice(0, SUMMARY_ROW_LIMIT),
      audit: audit.slice(0, SUMMARY_ROW_LIMIT),
      truncated,
    });
  }

  usageReport(): UsageReport {
    const teams = this.store.listTeams();
    return buildUsageReport({
      now: this.deps.now(),
      machines: this.store.listMachines(),
      latest: this.usage,
      sessions: this.store.listSessions(),
      teams,
      members: teams.flatMap((t) => this.store.listTeamMembers(t.id)),
      zones: this.store.listZones(),
      projects: this.store.listProjects(),
    });
  }

  private recordUsage(
    machineId: string,
    summary: Omit<UsageSummary, 'machineId'>,
    detail: UsageDetail | null,
    codex: CodexUsage | null = null,
  ): void {
    const codexDetail = usableDetail(codex?.detail);
    const stored: StoredUsage = {
      summary: { ...summary, machineId },
      // 看不懂的版本不存，畫面當這台沒有細項。
      detail: usableDetail(detail),
      // Codex 第二輪：細項版本看不懂就整份不存（總數沒有細項對照，畫面會誤導）。
      codex: codex && codexDetail ? { summary: codex.summary, detail: codexDetail } : null,
    };
    this.usage.set(machineId, { ...stored, restored: false });
    try {
      this.store.saveUsage(machineId, stored);
    } catch (error) {
      // 存不下只影響重啟後那一段時間，記憶體裡照樣有。
      this.log.warn({ err: error, machineId }, 'failed to persist usage');
    }
  }

  /**
   * 用量歷史（§28）：新 daemon 送 `history` 就寫它，寫完回 `usage.historyAck`（失敗回 ok:false，daemon 下次重送）。
   * 舊 daemon（這條連線從沒送過 history）才把 90 天細項壓成「日期 × 模型」寫。保存規則與日期把關在
   * store.upsertUsageHistory（舊日子不會被清掉的紀錄歸零；daemon 的今天、未來與太舊的日子用 hub 的時鐘檢查）。
   * 換了時區的完整回填（B1）不比大小、直接換掉送來的格。寫不進去只記 log。
   */
  private recordUsageHistory(
    conn: DaemonConn,
    detail: UsageDetail | null,
    codex: CodexUsage | null,
    history: UsageHistory | null,
  ): void {
    const machineId = conn.machineId;
    const useHistory = history !== null && history.version === USAGE_HISTORY_VERSION;
    // 看得懂的歷史才算「新 daemon」；版本看不懂（更新的 daemon）照舊用細項。
    if (useHistory) conn.sentHistory = true;
    // 新 daemon 這次沒帶（或帶了看不懂的版本）：不退回用細項，免得 90 天細項蓋掉歷史的最近兩天。
    if (!useHistory && conn.sentHistory) {
      if (history?.id) this.send(conn.ws, { type: 'usage.historyAck', id: history.id, ok: false });
      return;
    }
    const claudeDetail = usableDetail(detail);
    const codexDetail = usableDetail(codex?.detail);
    if (!useHistory && claudeDetail === null && codexDetail === null) {
      if (history?.id) this.send(conn.ws, { type: 'usage.historyAck', id: history.id, ok: false });
      return;
    }
    const cells: UsageHistoryCell[] = useHistory
      ? historyToCells(history)
      : [
          ...(claudeDetail ? detailToHistoryCells(claudeDetail, 'claude') : []),
          ...(codexDetail ? detailToHistoryCells(codexDetail, 'codex') : []),
        ];
    const today = useHistory
      ? history.today
      : (claudeDetail?.days.at(-1) ?? codexDetail?.days.at(-1) ?? null);
    const timeZone = useHistory
      ? history.timeZone
      : (claudeDetail?.timeZone ?? codexDetail?.timeZone ?? null);
    const now = this.deps.now();
    let ok = true;
    try {
      const before = this.store.getUsageHistoryMachine(machineId);
      const force =
        useHistory &&
        history.complete &&
        before?.timeZone != null &&
        before.timeZone !== history.timeZone;
      const result = this.store.upsertUsageHistory(
        { machineId, name: this.store.getMachine(machineId)?.name ?? machineId, timeZone, today },
        cells,
        now.toISOString(),
        { complete: useHistory && history.complete, hubToday: utcUsageDay(now), force },
      );
      if (result.skipped > 0 || result.dropped > 0) {
        this.log.warn(
          { machineId, skipped: result.skipped, dropped: result.dropped },
          'usage history rows skipped (machine row limit) or dropped (day out of range)',
        );
      }
    } catch (error) {
      ok = false;
      this.log.warn({ err: error, machineId }, 'failed to persist usage history');
    }
    if (history?.id) {
      this.send(conn.ws, { type: 'usage.historyAck', id: history.id, ok: useHistory && ok });
    }
  }

  /**
   * 「全部」期間（GET /api/usage/history）：hub 歷史 ∪ 各機器記憶體裡最新的細項，每格取較大者，按月加總。
   * 只有和細項重疊的最近日子逐日讀出來比；更早的在 SQL 端先按月加好（回應大小和天數無關）。
   */
  usageHistoryReport(): UsageHistoryReport {
    const current = new Map<string, UsageHistoryCell[]>();
    let cutoff = '9999-12-31';
    for (const [machineId, latest] of this.usage) {
      const claude = usableDetail(latest.detail);
      const codex = usableDetail(latest.codex?.detail);
      const cells = [
        ...(claude ? detailToHistoryCells(claude, 'claude') : []),
        ...(codex ? detailToHistoryCells(codex, 'codex') : []),
      ];
      current.set(machineId, cells);
      for (const c of cells) if (c.day < cutoff) cutoff = c.day;
    }
    return buildUsageHistoryReport({
      now: this.deps.now(),
      machines: this.store.listMachines(),
      monthly: this.store.listUsageHistoryMonthly(cutoff),
      daily: this.store.listUsageHistory(cutoff),
      ranges: this.store.listUsageHistoryRanges(),
      storedMachines: this.store.listUsageHistoryMachines(),
      current,
    });
  }

  /** 啟動時讀回上次存的用量；壞掉的、機器已刪的略過。 */
  private loadUsage(): void {
    const known = new Set(this.store.listMachines().map((m) => m.id));
    for (const { machineId, value } of this.store.loadUsage()) {
      const parsed = StoredUsage.safeParse(value);
      if (!known.has(machineId) || !parsed.success) {
        this.store.deleteUsage(machineId);
        continue;
      }
      this.usage.set(machineId, { ...parsed.data, restored: true });
    }
  }

  async browse(machineId: string, path: string): Promise<BrowseResult> {
    const reply = await this.askDaemon(
      machineId,
      'fs.listResult',
      this.timing.browseTimeoutMs,
      (requestId) => ({ type: 'fs.list', requestId, path }),
    );
    return browseResult(reply);
  }

  /** 在 parent 底下建一層資料夾；回傳新資料夾的列表。不覆蓋已存在的。 */
  async mkdir(
    userId: string,
    machineId: string,
    parent: string,
    name: string,
  ): Promise<BrowseResult> {
    const reply = await this.askDaemon(
      machineId,
      'fs.listResult',
      this.timing.browseTimeoutMs,
      (requestId) => ({ type: 'fs.mkdir', requestId, parent, name }),
    );
    const result = browseResult(reply);
    this.audit(userId, null, 'fs.mkdir', JSON.stringify({ machineId, path: result.path }));
    return result;
  }

  /**
   * 一鍵 git init（CONTRACTS §24，REST 已限 owner）。daemon 太舊（hello 沒有 `fs.gitInit`）回 409 daemon_too_old，
   * 不送出（舊 daemon 不認得會回 error，網頁會卡到逾時）。拒絕也回結果（ok: false），一律記 audit。
   */
  async gitInit(userId: string, machineId: string, path: string): Promise<GitInitResult> {
    if (!this.store.getMachine(machineId)) throw notFound('Machine');
    const conn = this.daemonFor(machineId);
    if (conn && !conn.features.has(DAEMON_FEATURES.gitInit)) {
      throw conflict(
        'daemon_too_old',
        'The daemon on this machine is too old for git init; update it first',
      );
    }
    const reply = await this.askDaemon(
      machineId,
      'fs.gitInitResult',
      this.timing.gitInitTimeoutMs,
      (requestId) => ({ type: 'fs.gitInit', requestId, path }),
    );
    this.auditGitInit(userId, machineId, path, reply.result);
    return reply.result;
  }

  private auditGitInit(
    userId: string | null,
    machineId: string,
    requested: string,
    result: GitInitResult,
    late = false,
  ): void {
    this.audit(
      userId,
      null,
      'fs.git_init',
      JSON.stringify({
        machineId,
        path: result.path || requested,
        ok: result.ok,
        ...(late ? { late: true } : {}),
        ...(result.ok
          ? {
              commit: result.commit,
              files: result.files,
              gitignoreCreated: result.gitignoreCreated,
              identity: result.identity,
              skipped: result.skipped.length + result.skippedMore,
            }
          : { code: result.code }),
      }),
    );
  }

  /**
   * 傳檔案給 agent（CONTRACTS §29）：分塊送到 session 所在的 daemon，存在工作資料夾外的暫存區，回傳絕對路徑。
   * 貼進終端機由網頁做（走一般的 terminal.input，跟使用者自己貼上一樣）。已結束、離線、daemon 太舊都擋。
   * 一律記 audit（檔名、大小、路徑，不記內容）。
   */
  async uploadFile(
    userId: string,
    sessionId: string,
    rawName: string,
    data: Buffer,
  ): Promise<UploadResult> {
    const session = this.requireSession(sessionId);
    if (session.endedAt !== null) throw conflict('session_ended', 'Session has ended');
    if (data.length > UPLOAD_MAX_BYTES) {
      throw new HttpError(413, 'upload_too_large', `File is larger than ${UPLOAD_MAX_BYTES} bytes`);
    }
    const conn = this.daemonFor(session.machineId);
    if (!conn) throw conflict('machine_offline', 'Machine is offline');
    if (!conn.features.has(DAEMON_FEATURES.upload)) {
      throw conflict(
        'daemon_too_old',
        'The daemon on this machine is too old to receive files; update it first',
      );
    }
    const name = rawName.trim() || 'file';
    const uploadId = randomUUID();
    let path: string | null = null;
    try {
      for (let offset = 0; ; offset += UPLOAD_CHUNK_BYTES) {
        const last = offset + UPLOAD_CHUNK_BYTES >= data.length;
        const reply = await this.askDaemon(
          session.machineId,
          'upload.writeResult',
          this.timing.uploadChunkTimeoutMs,
          (requestId) => ({
            type: 'upload.write',
            requestId,
            sessionId,
            uploadId,
            name,
            offset,
            data: data.subarray(offset, offset + UPLOAD_CHUNK_BYTES).toString('base64'),
            last,
          }),
        );
        if (reply.error !== null) throw new HttpError(502, 'upload_failed', reply.error);
        if (last) {
          path = reply.path;
          break;
        }
      }
    } catch (error) {
      // 逾時、斷線、daemon 回錯都記下來。逾時的那一塊 daemon 可能其實寫好了（機器上多一個檔、或暫存檔
      // 留到 daemon 清掉），記錄才查得到。
      this.audit(
        userId,
        sessionId,
        'session.upload_failed',
        JSON.stringify({
          name,
          size: data.length,
          error: error instanceof Error ? error.message : String(error),
        }),
      );
      throw error;
    }
    if (path === null) throw new HttpError(502, 'upload_failed', 'Daemon returned no path');
    const saved = path.split(/[\\/]/).pop() || name;
    this.audit(
      userId,
      sessionId,
      'session.upload',
      JSON.stringify({ name: saved, size: data.length, path }),
    );
    return { path, name: saved, size: data.length };
  }

  // ── 封存、刪除、看舊資料（CONTRACTS §9） ─────────────────
  /** 刪除前的檢查：daemon 看機器上的狀況，hooksShared 由 hub 依資料庫算。 */
  async inspectSession(id: string): Promise<SessionInspect> {
    const session = this.requireSession(id);
    const reply = await this.askDaemon(
      session.machineId,
      'session.inspectResult',
      this.timing.sessionFilesTimeoutMs,
      (requestId) => ({ type: 'session.inspect', requestId, target: locatorFor(session) }),
    );
    if (reply.error !== null || reply.inspect === null) {
      throw new HttpError(502, 'daemon_error', reply.error ?? 'Daemon returned no result');
    }
    return {
      ...reply.inspect,
      hooksShared: this.hooksShared(session),
      worktreeShared: this.worktreeShared(session),
      transcriptShared: this.transcriptShared(session),
    };
  }

  /** 讀 Claude 的對話紀錄。沒有 claude id（或格式不對，daemon 不會接受）就不用問 daemon。 */
  async sessionTranscript(
    id: string,
    query: { cursor: number; limit: number; q?: string | undefined },
  ): Promise<TranscriptPage> {
    const session = this.requireSession(id);
    const claudeSessionId = validClaudeId(session.claudeSessionId);
    if (claudeSessionId === null) {
      return { entries: [], total: 0, matched: null, nextCursor: null, missing: true };
    }
    const q = query.q?.trim() ? query.q : null;
    const reply = await this.askDaemon(
      session.machineId,
      'session.transcriptResult',
      this.timing.sessionFilesTimeoutMs,
      (requestId) => ({
        type: 'session.transcript',
        requestId,
        claudeSessionId,
        accountProfile: session.accountProfile || null,
        cursor: query.cursor,
        limit: query.limit,
        query: q,
      }),
    );
    if (reply.error !== null || reply.page === null) {
      throw new HttpError(502, 'daemon_error', reply.error ?? 'Daemon returned no result');
    }
    return reply.page;
  }

  /**
   * 永久刪除（§9.4）：只刪已封存且已結束的。勾了清理項目就先等 daemon 清完（逾時不刪 hub 資料），
   * 再刪資料列並廣播。audit_log 沒有外鍵，紀錄保留。
   */
  async deleteSession(id: string, options: PurgeOptions, user: User): Promise<PurgeResult> {
    const session = this.requireSession(id);
    this.assertNotDeleting(id);
    this.assertDeletable(session);
    const wantsPurge = options.removeWorktree || options.removeTranscript || options.removeHooks;
    if (wantsPurge && !this.daemonFor(session.machineId)) {
      throw conflict('machine_offline', 'Machine is offline');
    }
    if (options.removeHooks && this.hooksShared(session)) {
      throw conflict('hooks_shared', 'Another session uses the same folder and its hooks');
    }
    if (options.removeWorktree && this.worktreeShared(session)) {
      throw conflict('worktree_shared', 'Another session works in the same worktree');
    }
    if (options.removeTranscript && this.transcriptShared(session)) {
      throw conflict('transcript_shared', 'Another session uses the same Claude conversation');
    }
    const skipped = { status: 'skipped', detail: null } as const;
    let result: PurgeResult = { worktree: skipped, transcript: skipped, hooks: skipped };
    if (!wantsPurge) return this.removeSessionRow(id, result, user);

    const lock: DeleteLock = {
      userId: user.id,
      machineId: session.machineId,
      cwd: session.cwd,
      worktreePath: session.worktreePath,
      requestId: null,
      timer: setTimeout(() => {
        if (this.deleting.get(id) !== lock) return;
        this.deleting.delete(id);
        this.log.warn(
          { sessionId: id, machineId: lock.machineId },
          'delete lock expired without a purge result',
        );
      }, this.timing.deleteLockMaxMs),
    };
    lock.timer.unref();
    this.deleting.set(id, lock);
    let reply: Extract<DaemonReply, { type: 'session.purgeResult' }>;
    try {
      reply = await this.askDaemon(
        session.machineId,
        'session.purgeResult',
        this.timing.purgeTimeoutMs,
        (requestId) => {
          lock.requestId = requestId;
          return { type: 'session.purge', requestId, target: locatorFor(session), options };
        },
      );
    } catch (error) {
      // 逾時：daemon 可能還在清，鎖留到 purgeResult 或斷線（onDaemonReply／rejectRequests）。
      if (!(error instanceof HttpError && error.status === 504)) this.releaseDeleteLock(id, lock);
      throw error;
    }
    try {
      if (reply.error !== null || reply.result === null) {
        throw new HttpError(
          reply.error === 'session_active' ? 409 : 502,
          reply.error === 'session_active' ? 'session_active' : 'daemon_error',
          reply.error ?? 'Daemon returned no result',
        );
      }
      result = reply.result;
      return this.removeSessionRow(id, result, user);
    } finally {
      this.releaseDeleteLock(id, lock);
    }
  }

  private removeSessionRow(id: string, result: PurgeResult, user: User): PurgeResult {
    // 等 daemon 的期間可能被還原或接續了：那就不刪資料列（機器上已清的檔案記進 audit）。
    const current = this.store.getSession(id);
    if (!current) throw notFound('Session');
    try {
      this.assertDeletable(current);
    } catch (error) {
      this.audit(
        user.id,
        id,
        'session.purge_aborted',
        JSON.stringify({ name: current.name, result }),
      );
      throw error;
    }
    const work = this.store.dispatchWork(id);
    this.awaitingChanged(work ? [work.from] : [], () => this.store.deleteSession(id), true);
    this.shownAwaiting.delete(id);
    this.prompts.forget(id);
    this.relay.dropSession(id);
    this.audit(
      user.id,
      id,
      'session.delete',
      JSON.stringify({
        name: current.name,
        cwd: current.cwd,
        machineId: current.machineId,
        result,
      }),
    );
    this.broadcast({ type: 'session.removed', sessionId: id });
    return result;
  }

  private assertDeletable(session: Session): void {
    if (!session.archived) throw conflict('not_archived', 'Archive the session before deleting it');
    if (session.endedAt !== null) return;
    throw conflict('session_active', 'Session is still active');
  }

  private assertNotDeleting(id: string): void {
    if (this.deleting.has(id)) throw conflict('session_deleting', 'Session is being deleted');
  }

  /** 新 session 開在刪除中 session 的 cwd 或它的 worktree 裡：daemon 可能正在清那裡。 */
  private assertCwdNotDeleting(machineId: string, cwd: string): void {
    for (const lock of this.deleting.values()) {
      if (lock.machineId !== machineId) continue;
      const wt = lock.worktreePath;
      if (cwd === lock.cwd || (wt !== null && (cwd === wt || cwd.startsWith(`${wt}/`)))) {
        throw conflict('session_deleting', 'A session in this folder is being deleted');
      }
    }
  }

  private releaseDeleteLock(id: string, lock: DeleteLock): void {
    if (this.deleting.get(id) !== lock) return;
    clearTimeout(lock.timer);
    this.deleting.delete(id);
  }

  private worktreeShared(session: Session): boolean {
    if (session.worktreePath === null) return false;
    return (
      this.store.countSessionsInWorktree(session.machineId, session.worktreePath, session.id) > 0
    );
  }

  private transcriptShared(session: Session): boolean {
    if (session.claudeSessionId === null) return false;
    return (
      this.store.countSessionsSharingClaudeId(
        session.machineId,
        session.accountProfile,
        session.claudeSessionId,
        session.id,
      ) > 0
    );
  }

  /** 同機器同 cwd 還有別的 session：hook 設定共用，不能拿掉。 */
  private hooksShared(session: Session): boolean {
    return this.store.countSessionsSharingCwd(session.machineId, session.cwd, session.id) > 0;
  }

  private askDaemon<T extends DaemonReply['type']>(
    machineId: string,
    expects: T,
    timeoutMs: number,
    message: (requestId: string) => DaemonRequest,
  ): Promise<Extract<DaemonReply, { type: T }>> {
    if (!this.store.getMachine(machineId)) throw notFound('Machine');
    const conn = this.daemonFor(machineId);
    if (!conn) throw conflict('machine_offline', 'Machine is offline');
    const requestId = randomUUID();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingRequests.delete(requestId);
        reject(new HttpError(504, 'daemon_timeout', 'Daemon did not respond in time'));
      }, timeoutMs);
      timer.unref();
      this.pendingRequests.set(requestId, {
        machineId,
        expects,
        timer,
        resolve: (reply) => resolve(reply as Extract<DaemonReply, { type: T }>),
        reject,
      });
      this.send(conn.ws, message(requestId));
    });
  }

  /** daemon 只能回自己機器、且是同一種請求的 requestId；其他一律丟掉。 */
  private onDaemonReply(conn: DaemonConn, msg: DaemonReply): void {
    if (msg.type === 'session.purgeResult') {
      // hub 已經回 504 的刪除，daemon 晚到的結果也要解鎖。
      for (const [sessionId, lock] of this.deleting) {
        if (lock.requestId === msg.requestId && lock.machineId === conn.machineId) {
          // hub 已經回了 504：沒人等這個結果，但機器上可能已刪了東西，要查得到。
          if (!this.pendingRequests.has(msg.requestId)) {
            this.audit(
              lock.userId,
              sessionId,
              'session.purge_late',
              JSON.stringify({ result: msg.result, error: msg.error }),
            );
          }
          this.releaseDeleteLock(sessionId, lock);
        }
      }
    }
    if (msg.type === 'fs.gitInitResult' && !this.pendingRequests.has(msg.requestId)) {
      // hub 已經回 504：機器上可能已經 init 了，記下來才查得到。
      this.auditGitInit(null, conn.machineId, msg.result.path, msg.result, true);
      return;
    }
    const pending = this.pendingRequests.get(msg.requestId);
    if (!pending || pending.machineId !== conn.machineId || pending.expects !== msg.type) return;
    clearTimeout(pending.timer);
    this.pendingRequests.delete(msg.requestId);
    pending.resolve(msg);
  }

  private rejectRequests(machineId: string, error: Error): void {
    // daemon 斷線或機器被移除：刪除鎖一起解（daemon 那邊的清理已經中斷或結束）。
    for (const [sessionId, lock] of this.deleting) {
      if (lock.machineId === machineId) this.releaseDeleteLock(sessionId, lock);
    }
    for (const [requestId, pending] of this.pendingRequests) {
      if (pending.machineId !== machineId) continue;
      clearTimeout(pending.timer);
      this.pendingRequests.delete(requestId);
      pending.reject(error);
    }
  }

  // ── 全部暫停（P2 項目三） ────────────────────────────
  /**
   * 讀出上次的暫停狀態。暫停中 hub 重啟：記憶體裡被擋下的送字已經不在，把則數記進 clearedOnRestart
   * 讓畫面交代（自動接續存在資料庫，會重新排進來，不算）。
   */
  private loadPause(): StoredBoardPause | null {
    const { pause, invalid } = this.store.getBoardPause();
    if (invalid) this.log.warn({}, 'stored board pause state is invalid; treating as not paused');
    if (!pause || pause.heldInMemory === 0) return pause;
    const next: StoredBoardPause = {
      ...pause,
      clearedOnRestart: pause.clearedOnRestart + pause.heldInMemory,
      heldInMemory: 0,
    };
    this.store.setBoardPause(next);
    this.audit(
      null,
      null,
      'board.held_cleared',
      JSON.stringify({ reason: 'hub_restarted', count: pause.heldInMemory }),
    );
    return next;
  }

  isPaused(): boolean {
    return this.pause !== null;
  }

  /** 記憶體佇列裡的送字（不含自動接續，自動接續存在資料庫）。 */
  private heldDeliveries(): number {
    return this.delivery.pendingKeys().filter((key) => !isAutoContinueKey(key)).length;
  }

  /**
   * 排隊統計。sessions 只算繼續後 drainQueue 會馬上開的：帳號沒限流、機器在線，再依同時 session 上限截斷
   * （順序和 drainQueue 一樣）。其餘的 QUE 算在 sessionsWaiting。
   */
  private heldCounts(): BoardHeld {
    const keys = this.delivery.pendingKeys();
    const autoContinues = keys.filter(isAutoContinueKey).length;
    const max = this.store.getSettings().quotaGuards.maxConcurrentSessions;
    let free = max === null ? Infinity : Math.max(0, max - this.store.countActiveSessions());
    let sessions = 0;
    let sessionsWaiting = 0;
    for (const { session } of this.store.queuedSessions()) {
      const startable =
        free > 0 &&
        this.limitedSessions(session).length === 0 &&
        this.daemonFor(session.machineId) !== null;
      if (startable) {
        sessions += 1;
        free -= 1;
      } else {
        sessionsWaiting += 1;
      }
    }
    return { deliveries: keys.length - autoContinues, sessions, sessionsWaiting, autoContinues };
  }

  boardPauseState(): BoardPauseState {
    const held = this.heldCounts();
    if (!this.pause) return { paused: null, held };
    const { mode, since, by, byName, clearedOnRestart } = this.pause;
    return { paused: { mode, since, by, byName, clearedOnRestart }, held };
  }

  /**
   * 全部暫停。finish_turn：擋自動送字與自動開新 session，正在跑的跑完。interrupt：同上，
   * 另外對每個 RUN 的 session 送一次 Esc（離線機器上的不送，列為 offline）。已暫停時再按＝改模式
   * （interrupt 會再送一次 Esc），開始時間不變。GM 自己的手動輸入一律不擋（Q6）。
   */
  pauseBoard(
    user: User,
    mode: BoardPauseMode,
  ): { state: BoardPauseState; interrupted: BoardInterruptResult[] } {
    const prev = this.pause;
    this.pause = {
      mode,
      since: prev?.since ?? this.nowIso(),
      by: user.id,
      byName: user.name,
      clearedOnRestart: prev?.clearedOnRestart ?? 0,
      heldInMemory: this.heldDeliveries(),
    };
    this.store.setBoardPause(this.pause);
    // 全部暫停時隊長不算「等成員結果」（結果送不進去，要等 GM 繼續）。GM 自己按的，不推播。
    if (!prev) this.awaitingChanged(this.store.leadsWithPending(), () => undefined, false);
    // 剛暫停：已在佇列裡等目標空下來的，從現在起也是被擋下的，一則一則記下來。
    if (!prev) this.delivery.noteHeld();
    const interrupted = mode === 'interrupt' ? this.interruptRunning() : [];
    // 剛被 spawn_member 開、還在啟動的成員：daemon 啟動後會自己把派工訊息（firstPrompt）送進去，閘門擋不到。
    // 記下來讓 GM 知道（CONTRACTS §12）。
    const startingDispatched = this.store
      .listSessions()
      .filter((s) => s.endedAt === null && s.status === 'starting' && s.dispatchedBy !== null)
      .map((s) => s.id);
    for (const r of interrupted) {
      if (r.result === 'requested') this.pauseInterrupts.set(r.sessionId, user.id);
    }
    this.audit(
      user.id,
      null,
      'board.pause',
      JSON.stringify({
        mode,
        previous: prev?.mode ?? null,
        interrupted,
        ...(startingDispatched.length > 0 ? { startingDispatched } : {}),
      }),
    );
    this.broadcastPause();
    return { state: this.boardPauseState(), interrupted };
  }

  /**
   * 請 daemon 對每個 RUN 送一次 Esc（`onlyIfStatus: 'running'`，daemon 看到的不是 running 就不送）。
   * 派工工作、自動接續、`terminal.signal` audit 等 daemon 回報真的送了才處理（onPauseSignalResult），
   * 否則 daemon 沒送、成員其實沒被中斷，hub 卻先清掉它手上的工作，之後 Stop 的結果就送不回呼叫者。
   * 舊版 daemon 不會再確認狀態（Esc 可能把權限請求按成拒絕），不送，列為 unsupported。
   */
  private interruptRunning(): BoardInterruptResult[] {
    const results: BoardInterruptResult[] = [];
    for (const session of this.store.listSessions()) {
      if (session.endedAt !== null) continue;
      const running = session.status === 'running';
      // 機器斷線時 RUN 會變成 OFF：記得斷線前在跑的，回報「沒送到：失聯」。
      const wasRunning =
        session.status === 'offline' && this.store.preOfflineStatus(session.id) === 'running';
      if (!running && !wasRunning) continue;
      const base = { sessionId: session.id, name: session.name };
      const conn = running ? this.daemonFor(session.machineId) : null;
      if (!conn) {
        results.push({ ...base, result: 'offline' });
      } else if (!conn.features.has(DAEMON_FEATURES.signalGuard)) {
        results.push({ ...base, result: 'unsupported' });
      } else {
        this.toSessionDaemon(session.id, {
          type: 'terminal.signal',
          sessionId: session.id,
          signal: 'escape',
          onlyIfStatus: 'running',
        });
        results.push({ ...base, result: 'requested' });
      }
    }
    return results;
  }

  /** daemon 回報「立刻中斷」的 Esc 有沒有送。只認這次暫停送出的；送了才照使用者按 Esc 處理。 */
  private onPauseSignalResult(msg: Extract<DaemonToHub, { type: 'terminal.signalResult' }>): void {
    const userId = this.pauseInterrupts.get(msg.sessionId);
    if (userId === undefined) return;
    this.pauseInterrupts.delete(msg.sessionId);
    if (!msg.sent) {
      this.audit(
        userId,
        msg.sessionId,
        'board.interrupt_skipped',
        JSON.stringify({ status: msg.status }),
      );
      return;
    }
    this.audit(userId, msg.sessionId, 'terminal.signal', msg.signal);
    // daemon 確認送 Esc 時在跑：中斷的回合不會有 Stop，派工成員手上的工作清掉（CONTRACTS §11）。
    this.guarded('dispatch', () => this.dispatch.onInterrupt(msg.sessionId));
    this.guarded('auto continue', () => this.autoContinue.onUserInput(msg.sessionId));
  }

  /** 全部繼續：只解除閘門，不對被中斷的 session 送「繼續」（Q8）。沒暫停時什麼都不做。 */
  resumeBoard(user: User): { state: BoardPauseState; released: BoardHeld } {
    const prev = this.pause;
    if (!prev) {
      return {
        state: this.boardPauseState(),
        released: { deliveries: 0, sessions: 0, sessionsWaiting: 0, autoContinues: 0 },
      };
    }
    const released = this.heldCounts();
    this.pause = null;
    this.pauseInterrupts.clear();
    this.store.setBoardPause(null);
    this.awaitingChanged(this.store.leadsWithPending(), () => undefined, false);
    this.audit(
      user.id,
      null,
      'board.resume',
      JSON.stringify({ mode: prev.mode, since: prev.since, released }),
    );
    // 放出排隊的送字與 session，再推狀態（推的是放出之後的排隊數）。
    this.guarded('delivery', () => this.delivery.flush());
    this.drainQueue();
    this.broadcastPause();
    return { state: this.boardPauseState(), released };
  }

  private auditHeld(item: DeliveryItem): void {
    const chars = [...item.message];
    const message =
      chars.length > HELD_MESSAGE_MAX
        ? `${chars.slice(0, HELD_MESSAGE_MAX).join('')}…`
        : item.message;
    this.audit(
      null,
      item.targetId,
      'board.held',
      JSON.stringify({ kind: heldKind(item.key), key: item.key, message }),
    );
  }

  /**
   * 排隊數可能變了：暫停中資料庫記下記憶體佇列的則數（重啟時交代）；不論有沒有暫停，合併成一則推給 client
   * （沒暫停時 held 照算，同一個事件迴圈內的變化合併，沒變不推）。
   */
  private pauseCountsChanged(): void {
    if (this.closed) return;
    if (this.pause) {
      const inMemory = this.heldDeliveries();
      if (inMemory !== this.pause.heldInMemory) {
        this.pause = { ...this.pause, heldInMemory: inMemory };
        this.store.setBoardPause(this.pause);
      }
    }
    if (this.pauseBroadcastQueued) return;
    this.pauseBroadcastQueued = true;
    queueMicrotask(() =>
      this.guarded('pause broadcast', () => {
        this.pauseBroadcastQueued = false;
        if (!this.closed) this.broadcastPause(false);
      }),
    );
  }

  private broadcastPause(force = true): void {
    const pause = this.boardPauseState();
    const frame = JSON.stringify(pause);
    if (!force && frame === this.lastPauseFrame) return;
    this.lastPauseFrame = frame;
    this.broadcast({ type: 'board.pause', pause });
  }

  // ── 設定 ─────────────────────────────────────────────
  /** 危險指令規則不能等 daemon 重連才生效：重送 welcome。 */
  onSettingsChanged(prev: Settings, next: Settings): void {
    const changed =
      prev.stuckMinutes !== next.stuckMinutes ||
      prev.dispatch !== next.dispatch ||
      prev.memory !== next.memory ||
      prev.codexMcp !== next.codexMcp ||
      JSON.stringify(prev.dangerRules) !== JSON.stringify(next.dangerRules);
    if (changed) {
      for (const conn of this.daemons.values()) {
        if (conn.helloed) this.send(conn.ws, this.welcomeFor(conn.machineId));
      }
    }
    // 團隊模式（審查 W3）：影響守則的設定變了，daemon 接回用的旗標跟著更新。
    if (
      prev.dispatch !== next.dispatch ||
      prev.codexMcp !== next.codexMcp ||
      prev.autoStaff.enabled !== next.autoStaff.enabled
    ) {
      this.guarded('team lead sync', () => this.syncTeamLeads());
    }
    this.drainQueue();
    // 名額上限或限流設定改了：會放出的 QUE 數可能變了。
    this.pauseCountsChanged();
    // 改成不合併：手上這批馬上送，不丟。
    if (prev.notifications.coalesce && !next.notifications.coalesce) this.coalescer.flushNow();
    if (prev.notifications.waitingLimit !== next.notifications.waitingLimit) {
      this.broadcast({ type: 'board.waitingLimit', waitingLimit: next.notifications.waitingLimit });
      this.checkWaiting(true);
    }
    this.guarded('auto continue', () =>
      this.autoContinue.onSettingsChanged(prev.autoContinue, next.autoContinue),
    );
  }

  private saveAutoContinue(sessionId: string, autoContinue: AutoContinue | null): void {
    const current = this.store.getSession(sessionId);
    if (current) this.updateFields(current, { autoContinue });
  }

  // ── 推播 ─────────────────────────────────────────────
  /** 推播開著、不在勿擾時段。 */
  private pushAllowed(settings: Settings): boolean {
    return (
      settings.notifications.enabled &&
      !inQuietHours(settings.notifications.quietHours, this.deps.now())
    );
  }

  /**
   * 狀態需要人（等你回覆等）時推播；`extra` 是同一條路的其他原因，例如雙向交接到了輪數上限。
   * 合併通知開著時只記下來，等一小段時間後送一則總表（flushSummary）；關著就照舊每個事件一則。
   */
  private notifyAttention(session: Session, extra?: AttentionReason): void {
    // 封存的不推播（§9.1）：停止中的 session 可能還會回報一次狀態。
    if (session.archived) return;
    const settings = this.store.getSettings();
    if (!this.pushAllowed(settings)) return;
    if (settings.notifications.coalesce) {
      this.coalescer.add(session.id, session.status === 'waiting_permission' && !extra);
      return;
    }
    this.sendPush(attentionPayload(session, extra));
  }

  /**
   * 團隊動態的推播（設定 autoStaff.push，預設開）：合併通知開著時併進下一則總表（「LD 新增了 BD3」），
   * 關著時單獨一則。只帶名稱與種類。
   */
  private notifyTeamActivity(item: TeamActivity): void {
    const settings = this.store.getSettings();
    // 隊長要求審查的推播另外送（notifyReview：「<隊長> 要求交叉審查」），這裡不重複。
    // 加開申請（staff_*）的推播另外送（notifyStaffRequest）。
    if (item.kind !== 'member_added' && item.kind !== 'member_released') return;
    const { memberName: member, memberSessionId: sessionId } = item;
    if (member === undefined || sessionId === undefined) return;
    if (!settings.autoStaff.push || !this.pushAllowed(settings)) return;
    const reason = item.kind === 'member_added' ? 'team_member_added' : 'team_member_released';
    if (settings.notifications.coalesce) {
      this.teamPending = [...this.teamPending, { reason, lead: item.leadName, member, sessionId }];
      this.coalescer.add(null, false);
      return;
    }
    this.sendPush(
      JSON.stringify({
        reason,
        name: item.leadName,
        member,
        sessionId,
        at: item.at,
      }),
    );
  }

  /**
   * 加開申請的推播（§23）：固定文字「<隊長> 請求加開成員（超過人數上限／10 分鐘內新增太多）」，只帶隊長名稱與
   * 上限種類，不帶理由、prompt（Claude 寫的字不進推播）。要 GM 處理，不併進合併通知，也不看 autoStaff.push。
   */
  private notifyStaffRequest(request: StaffRequest): void {
    const settings = this.store.getSettings();
    if (!this.pushAllowed(settings)) return;
    this.sendPush(
      JSON.stringify({
        kind: 'staff_request',
        requestId: request.id,
        lead: request.leadName,
        limit: request.limit,
        at: request.at,
      }),
    );
  }

  /**
   * 交叉審查的推播（Codex 第二輪）：只說「審查完成」或「<隊長> 要求交叉審查」，不帶審查內容、不帶理由。
   * 不併進合併通知（不是「等你」），單獨一則，點了開那份審查。
   */
  private notifyReview(event: { kind: 'done' | 'requested'; review: Review; lead?: string }): void {
    const settings = this.store.getSettings();
    if (!this.pushAllowed(settings)) return;
    this.sendPush(
      JSON.stringify({
        kind: 'review',
        event: event.kind,
        reviewId: event.review.id,
        ...(event.lead ? { lead: event.lead } : {}),
        at: this.nowIso(),
      }),
    );
  }

  /** 自動接續送出了：合併通知裡寫「BD1 已自動接續」；不合併時單獨一則。 */
  private notifyAutoContinued(session: Session): void {
    if (session.archived) return;
    const settings = this.store.getSettings();
    if (!this.pushAllowed(settings)) return;
    if (settings.notifications.coalesce) {
      this.autoContinued = [
        ...this.autoContinued.filter((a) => a.sessionId !== session.id),
        { sessionId: session.id, name: session.name },
      ];
      this.coalescer.add(session.id, false);
      return;
    }
    this.sendPush(attentionPayload(session, { reason: 'auto_continued' }));
  }

  /**
   * 「等你」的數量跨過上限時通知一次（protocol WaitingThreshold）。`notify` 為 false（機器重連帶回原本的狀態）
   * 時只更新計數、不推播。合併通知開著時併進下一則總表（標題改成超過上限）。
   */
  private checkWaiting(notify: boolean): void {
    const settings = this.store.getSettings();
    const limit = settings.notifications.waitingLimit;
    const count = waitingSessions(this.store.listSessions(false), this.approvalList()).length;
    const crossed = this.waiting.update(count, limit);
    if (!crossed || !notify || !this.pushAllowed(settings)) return;
    if (settings.notifications.coalesce) {
      this.overloadPending = limit;
      this.coalescer.add(null, false);
      return;
    }
    this.sendPush(JSON.stringify({ kind: 'overload', count, limit, at: this.nowIso() }));
  }

  /** 合併通知的時間到了：列出現在所有在等你的（等待期間已處理掉的不列），什麼都不剩就不送。 */
  private flushSummary(triggered: string[]): void {
    const autoContinued = this.autoContinued;
    const overLimit = this.overloadPending;
    const team = this.teamPending;
    this.autoContinued = [];
    this.overloadPending = null;
    this.teamPending = [];
    const settings = this.store.getSettings();
    if (!this.pushAllowed(settings)) return;
    const items = this.summaryItems();
    const stillOver = overLimit !== null && items.length > settings.notifications.waitingLimit;
    const payload = buildSummary(
      items,
      triggered,
      autoContinued,
      this.nowIso(),
      stillOver ? overLimit : undefined,
      team,
    );
    if (payload) this.sendPush(JSON.stringify(payload));
  }

  /** 現在在等你的：收件匣的範圍（protocol waitingSessions），加上自動流程停下等你決定、還沒處理的。 */
  private summaryItems(): SummaryItem[] {
    const approvals = this.approvalList();
    const sessions = this.store.listSessions(false);
    const waiting = new Set(waitingSessions(sessions, approvals).map((s) => s.id));
    const items: SummaryItem[] = [];
    for (const session of sessions) {
      const taskLimit = this.taskLimits.get(session.id);
      const task = taskLimit ? this.store.getTask(taskLimit.taskId) : null;
      if (taskLimit && !task?.needsUser) this.taskLimits.delete(session.id);
      const roundLimit = this.roundLimits.get(session.id);
      const flagged = Boolean(task?.needsUser) || roundLimit !== undefined;
      if (!waiting.has(session.id) && !(flagged && session.endedAt === null)) continue;
      const approval = approvals.find((a) => a.sessionId === session.id);
      const status: SessionStatus =
        approval && !needsAttention(session.status)
          ? APPROVAL_STATUS[approval.kind]
          : session.status;
      const item: SummaryItem = { sessionId: session.id, name: session.name, status };
      if (task?.needsUser && taskLimit) {
        item.reason = 'task_reject_limit';
        item.maxRounds = taskLimit.limit;
        item.task = taskLimit.number;
      } else if (roundLimit !== undefined) {
        item.reason = 'handoff_round_limit';
        item.maxRounds = roundLimit;
      }
      items.push(item);
    }
    return items;
  }

  private sendPush(payload: string): void {
    const settings = this.store.getSettings();
    const subject = settings.publicOrigin?.startsWith('https:')
      ? settings.publicOrigin
      : 'mailto:agent-board@localhost';
    for (const subscription of this.store.listPushSubscriptions()) {
      const job = this.deliverPush(subscription, payload, subject).catch((error: unknown) => {
        this.log.warn({ err: error }, 'push delivery failed');
      });
      this.pushes.add(job);
      void job.finally(() => this.pushes.delete(job));
    }
  }

  /** 暫時性失敗重試一次；訂閱失效（404／410）就刪掉。endpoint 不寫 log：它本身就是憑證。 */
  private async deliverPush(
    subscription: Parameters<PushTransport['send']>[0],
    payload: string,
    subject: string,
  ): Promise<void> {
    const { pushTransport, vapid } = this.deps;
    let result = await pushTransport.send(subscription, payload, vapid, subject);
    if (result === 'retry' && !this.closed) {
      await new Promise((resolve) => setTimeout(resolve, this.timing.pushRetryMs).unref());
      result = await pushTransport.send(subscription, payload, vapid, subject);
    }
    if (result === 'gone' && !this.closed) this.store.deletePushEndpoint(subscription.endpoint);
    if (result === 'retry' || result === 'failed') {
      this.log.warn({ result }, 'push not delivered');
    }
  }

  /** 等目前排定的推播都送完（關機與測試用）。 */
  async pushesSettled(): Promise<void> {
    await Promise.all(this.pushes);
  }

  // ── 共用 ─────────────────────────────────────────────
  audit(userId: string | null, sessionId: string | null, action: string, detail: string): void {
    this.store.insertAudit({
      id: randomUUID(),
      userId,
      sessionId,
      action,
      detail: redactSecrets(detail),
      at: this.nowIso(),
    });
  }

  /** 上次記下某台某種警示的時間（同一台同一種一小時記一次，daemon 每次重連都會再報）。 */
  private readonly alertedAt = new Map<string, number>();

  /**
   * 機器警示（審查 W3）：session host 證明不了自己、hook pipe 被占。寫 audit `machine.alert`（面板的操作紀錄看得到），
   * 同一台同一種一小時一次。
   */
  private onDaemonAlert(machineId: string, code: string, message: string): void {
    const key = `${machineId}:${code}`;
    const now = Date.parse(this.nowIso());
    const last = this.alertedAt.get(key);
    if (last !== undefined && now - last < 60 * 60_000) return;
    this.alertedAt.set(key, now);
    const machine = this.store.getMachine(machineId);
    this.log.warn({ machineId, code }, 'machine alert');
    this.audit(
      null,
      null,
      'machine.alert',
      JSON.stringify({ machineId, machine: machine?.name ?? null, code, message }),
    );
    // session host 輸入可能失效（事故 9）：推播提醒（同一台一小時一次，同上）。
    if (code === 'session_host_input_stuck') {
      this.notifyHostInputStuck(machineId, machine?.name ?? machineId);
    }
  }

  private daemonFor(machineId: string): DaemonConn | null {
    const conn = this.daemons.get(machineId);
    return conn?.helloed ? conn : null;
  }

  private toSessionDaemon(sessionId: string, msg: HubToDaemon): void {
    const machineId = this.store.sessionMachineId(sessionId);
    const conn = machineId ? this.daemonFor(machineId) : null;
    if (conn) this.send(conn.ws, msg);
  }

  private send(ws: WebSocket, msg: HubToDaemon | HubToClient): void {
    if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(msg));
  }

  private sendClientError(client: ClientConn, code: string, message: string): void {
    this.send(client.ws, { type: 'error', code, message });
  }

  private broadcast(msg: HubToClient): void {
    this.fanOut(this.clients, JSON.stringify(msg));
  }

  private broadcastToWatchers(msg: HubToClient): void {
    const watchers = [...this.clients].filter((client) => client.watching);
    this.fanOut(watchers, JSON.stringify(msg));
  }

  private fanOut(clients: Iterable<ClientConn>, frame: string): void {
    for (const client of clients) {
      if (client.ws.readyState !== client.ws.OPEN) continue;
      if (client.ws.bufferedAmount > this.timing.hardClientBufferBytes) {
        client.ws.terminate();
        continue;
      }
      client.ws.send(frame);
    }
  }

  private tick(): void {
    const now = this.nowIso();
    // 交叉審查跑太久（daemon 重啟、結果送不回來）：標成失敗。只會結束，不會開始任何審查。
    this.guarded('review expire', () => this.reviews.expire());
    for (const client of this.clients) {
      if (!client.alive) {
        client.ws.terminate();
        continue;
      }
      if (!this.store.authSessionUser(client.tokenHash, now)) {
        client.ws.close(CLOSE_REVOKED, 'session expired');
        continue;
      }
      client.alive = false;
      client.ws.ping();
    }
    for (const conn of this.daemons.values()) {
      if (!conn.alive) {
        conn.ws.terminate();
        continue;
      }
      conn.alive = false;
      conn.ws.ping();
      if (conn.helloed) this.store.touchMachine(conn.machineId, now);
    }
    this.store.pruneExpired(now);
    this.delivery.flush();
    // 時鐘可能跳過（睡眠、改時間）：心跳時也看一次排定的自動接續到了沒。
    this.autoContinue.tick();
  }

  async close(): Promise<void> {
    if (this.closed) return;
    // 先把未完成的行寫進 audit，連線關閉的事件不一定來得及在資料庫關閉前觸發。
    for (const client of this.clients) {
      for (const [sessionId, buffer] of client.inputs) {
        const partial = buffer.flush();
        if (partial !== null) {
          this.audit(client.userId, sessionId, 'terminal.input.partial', partial);
        }
      }
    }
    this.closed = true;
    if (this.heartbeat) clearInterval(this.heartbeat);
    if (this.resetTimer) clearTimeout(this.resetTimer);
    this.relay.close();
    this.deepSearch.dispose();
    this.coalescer.close();
    this.dispatch.close();
    this.staffRequests.close();
    this.autoContinue.close();
    this.delivery.close();
    for (const pending of this.pendingCreates.values()) clearTimeout(pending.timer);
    this.pendingCreates.clear();
    for (const lock of this.deleting.values()) clearTimeout(lock.timer);
    this.deleting.clear();
    for (const pending of this.pendingRequests.values()) {
      clearTimeout(pending.timer);
      pending.reject(new HttpError(503, 'shutting_down', 'Hub is shutting down'));
    }
    this.pendingRequests.clear();
    await this.pushesSettled();
    for (const conn of this.daemons.values()) {
      this.retireDaemon(conn);
      conn.ws.terminate();
    }
    this.daemons.clear();
    for (const client of this.clients) client.ws.terminate();
    this.clients.clear();
  }
}
