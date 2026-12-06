// 每日／每週摘要（GM 2026-12-06，CONTRACTS §33）：只整理 hub 既有的資料（sessions、session_events、audit_log），
// 依分頁（工作區）分組。純函式，hub 與網頁的 demo 後端共用（規則只有一份）。**不呼叫任何 LLM**，也不寫任何東西。
// token 用量不在這裡：網頁用既有的 `GET /api/usage`（UsageReport 已經帶每個 session 的分頁）自己拆。
import { z } from 'zod';
import {
  DEFAULT_ZONE_ID,
  Id,
  IsoTime,
  type Session,
  type Team,
  type TeamMember,
  type Zone,
} from './models';

/** 一次最多查幾天（「近 7 天」從 6 天前的 0 點起算，時區差再留一天）。 */
export const SUMMARY_MAX_SPAN_DAYS = 8;
/** 事件與 audit 各最多讀幾列；超過就截斷，回應帶 `truncated: true`，畫面註明數字不完整。 */
export const SUMMARY_ROW_LIMIT = 20_000;
/** 每個分頁最多列幾個卡住／錯誤的 session（照最後一次的時間新到舊）。 */
export const SUMMARY_TROUBLE_MAX = 20;

/** 摘要要讀的 session_events 種類。 */
export const SUMMARY_EVENT_TYPES = ['status', 'approval.requested'] as const;
/** 摘要要讀的 audit 動作。 */
export const SUMMARY_AUDIT_ACTIONS = ['session.archive', 'task.reviewed', 'task.update'] as const;

/** `GET /api/summary?from=&to=`：時間範圍 [from, to)，跨度不超過 SUMMARY_MAX_SPAN_DAYS。 */
export const SummaryQuery = z.object({ from: IsoTime, to: IsoTime });
export type SummaryQuery = z.infer<typeof SummaryQuery>;

export const SummaryTrouble = z.object({
  sessionId: Id,
  name: z.string(),
  /** 期間內最後一次進入的是哪一種。 */
  status: z.enum(['error', 'stuck']),
  /** 期間內進入 error／stuck 的次數。 */
  count: z.number().int().positive(),
  at: IsoTime,
  /** 現在還停在 error／stuck。 */
  still: z.boolean(),
});
export type SummaryTrouble = z.infer<typeof SummaryTrouble>;

export const SummaryTeam = z.object({
  teamId: Id,
  name: z.string(),
  /** 期間內移到「完成」的任務數（審查通過，或使用者拖到完成；同一個任務只算一次）。 */
  tasksDone: z.number().int().nonnegative(),
});
export type SummaryTeam = z.infer<typeof SummaryTeam>;

export const SummaryZone = z.object({
  zoneId: Id,
  name: z.string(),
  /** 期間內新開的 session（含之後封存的）。 */
  created: z.number().int().nonnegative(),
  /** 期間內結束的（endedAt 落在期間內）。 */
  ended: z.number().int().nonnegative(),
  /** 期間內被封存的 session 數（同一個封存兩次只算一個；之後還原的也算）。 */
  archived: z.number().int().nonnegative(),
  /** 期間內等你決定的次數（權限、計畫、問題：approval.requested 事件）。 */
  decisions: z.number().int().nonnegative(),
  /** 這個分頁的團隊（全部列出，沒完成任務的是 0）。 */
  teams: z.array(SummaryTeam),
  trouble: z.array(SummaryTrouble),
});
export type SummaryZone = z.infer<typeof SummaryZone>;

export const Summary = z.object({
  from: IsoTime,
  to: IsoTime,
  generatedAt: IsoTime,
  /** 照頂部列的順序（position）。 */
  zones: z.array(SummaryZone),
  /** 事件或 audit 超過 SUMMARY_ROW_LIMIT 被截斷。 */
  truncated: z.boolean(),
  /** 找不到歸屬的紀錄數（session 或團隊已經刪掉）：不算進任何分頁。 */
  unattributed: z.number().int().nonnegative(),
});
export type Summary = z.infer<typeof Summary>;

export interface SummaryEventRow {
  sessionId: string;
  type: string;
  payload: unknown;
  at: string;
}

export interface SummaryAuditRow {
  sessionId: string | null;
  action: string;
  detail: string;
  at: string;
}

export interface SummaryInput {
  from: string;
  to: string;
  now: Date;
  /** 含封存的全部 session。 */
  sessions: readonly Session[];
  teams: readonly Team[];
  members: readonly TeamMember[];
  zones: readonly Zone[];
  /** 已經依時間與種類篩過的事件（SUMMARY_EVENT_TYPES）。 */
  events: readonly SummaryEventRow[];
  /** 已經依時間與動作篩過的 audit（SUMMARY_AUDIT_ACTIONS）。 */
  audit: readonly SummaryAuditRow[];
  truncated: boolean;
}

/** 跨度檢查：from < to，而且不超過 SUMMARY_MAX_SPAN_DAYS。不合法回 null。 */
export function summarySpanProblem(query: SummaryQuery): string | null {
  const from = Date.parse(query.from);
  const to = Date.parse(query.to);
  if (!(from < to)) return 'from must be before to';
  if (to - from > SUMMARY_MAX_SPAN_DAYS * 24 * 60 * 60_000) {
    return `range must be at most ${SUMMARY_MAX_SPAN_DAYS} days`;
  }
  return null;
}

const inRange = (at: string | null | undefined, from: number, to: number): boolean => {
  if (!at) return false;
  const t = Date.parse(at);
  return t >= from && t < to;
};

function parseJson(text: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(text);
    return value && typeof value === 'object' ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

export function buildDailySummary(input: SummaryInput): Summary {
  const from = Date.parse(input.from);
  const to = Date.parse(input.to);
  const teamById = new Map(input.teams.map((t) => [t.id, t]));
  const sessionById = new Map(input.sessions.map((s) => [s.id, s]));
  // session 的分頁：是團隊成員就跟著團隊（同時在幾個團隊取名稱排序第一個），否則自己的 zoneId（同畫布）。
  const teamOfSession = new Map<string, Team>();
  for (const m of input.members) {
    const team = teamById.get(m.teamId);
    if (!team) continue;
    const seen = teamOfSession.get(m.sessionId);
    if (!seen || team.name.localeCompare(seen.name) < 0) teamOfSession.set(m.sessionId, team);
  }
  const zoneOf = (session: Session): string =>
    teamOfSession.get(session.id)?.zoneId ?? session.zoneId ?? DEFAULT_ZONE_ID;

  const zones = [...input.zones].sort((a, b) => a.position - b.position);
  const out = new Map<string, SummaryZone>();
  for (const zone of zones) {
    out.set(zone.id, {
      zoneId: zone.id,
      name: zone.name,
      created: 0,
      ended: 0,
      archived: 0,
      decisions: 0,
      teams: input.teams
        .filter((t) => (t.zoneId ?? DEFAULT_ZONE_ID) === zone.id)
        .sort((a, b) => a.name.localeCompare(b.name))
        .map((t) => ({ teamId: t.id, name: t.name, tasksDone: 0 })),
      trouble: [],
    });
  }
  let unattributed = 0;
  const zoneEntry = (zoneId: string): SummaryZone | null => out.get(zoneId) ?? null;
  const forSession = (sessionId: string | null): SummaryZone | null => {
    const session = sessionId ? sessionById.get(sessionId) : undefined;
    const entry = session ? zoneEntry(zoneOf(session)) : null;
    if (!entry) unattributed += 1;
    return entry;
  };

  for (const session of input.sessions) {
    const entry = zoneEntry(zoneOf(session));
    if (!entry) continue;
    if (inRange(session.createdAt, from, to)) entry.created += 1;
    if (inRange(session.endedAt, from, to)) entry.ended += 1;
  }

  const archivedSeen = new Set<string>();
  const doneSeen = new Set<string>();
  for (const row of input.audit) {
    if (!inRange(row.at, from, to)) continue;
    if (row.action === 'session.archive') {
      if (!row.sessionId || archivedSeen.has(row.sessionId)) continue;
      archivedSeen.add(row.sessionId);
      const entry = forSession(row.sessionId);
      if (entry) entry.archived += 1;
      continue;
    }
    const detail = parseJson(row.detail);
    if (!detail) continue;
    const done =
      (row.action === 'task.reviewed' && detail.verdict === 'pass') ||
      (row.action === 'task.update' && detail.column === 'done');
    const taskId = typeof detail.taskId === 'string' ? detail.taskId : null;
    const teamId = typeof detail.teamId === 'string' ? detail.teamId : null;
    if (!done || !taskId || !teamId || doneSeen.has(taskId)) continue;
    doneSeen.add(taskId);
    const team = teamById.get(teamId);
    const entry = team ? zoneEntry(team.zoneId ?? DEFAULT_ZONE_ID) : null;
    const row2 = entry?.teams.find((t) => t.teamId === teamId);
    if (row2) row2.tasksDone += 1;
    else unattributed += 1;
  }

  const trouble = new Map<string, SummaryTrouble>();
  for (const event of input.events) {
    if (!inRange(event.at, from, to)) continue;
    if (event.type === 'approval.requested') {
      const entry = forSession(event.sessionId);
      if (entry) entry.decisions += 1;
      continue;
    }
    if (event.type !== 'status') continue;
    const payload = event.payload as { to?: unknown } | null;
    const status = payload?.to;
    if (status !== 'error' && status !== 'stuck') continue;
    const session = sessionById.get(event.sessionId);
    if (!session) {
      unattributed += 1;
      continue;
    }
    const seen = trouble.get(session.id);
    if (!seen) {
      trouble.set(session.id, {
        sessionId: session.id,
        name: session.name,
        status,
        count: 1,
        at: event.at,
        still: false,
      });
    } else {
      seen.count += 1;
      if (event.at >= seen.at) {
        seen.at = event.at;
        seen.status = status;
      }
    }
  }
  for (const item of trouble.values()) {
    const session = sessionById.get(item.sessionId)!;
    item.still = !session.archived && (session.status === 'error' || session.status === 'stuck');
    zoneEntry(zoneOf(session))?.trouble.push(item);
  }
  for (const entry of out.values()) {
    entry.trouble.sort((a, b) => b.at.localeCompare(a.at));
    entry.trouble = entry.trouble.slice(0, SUMMARY_TROUBLE_MAX);
  }

  return {
    from: input.from,
    to: input.to,
    generatedAt: input.now.toISOString(),
    zones: [...out.values()],
    truncated: input.truncated,
    unattributed,
  };
}
