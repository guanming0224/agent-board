// 閒置 session（GM 2026-12-06，CONTRACTS §32）：沒封存、不在執行中、最後輸出或狀態變化超過 N 天。純函式，畫面與測試共用。
import type { Session, SessionStatus, TeamMember } from '@agent-board/protocol';

const DAY_MS = 24 * 60 * 60_000;

/** 還在動的：執行中、啟動中、排隊中。不算閒置（也不能在這裡封存）。 */
const ACTIVE: ReadonlySet<SessionStatus> = new Set<SessionStatus>([
  'running',
  'starting',
  'queued',
]);

export type IdleSession = Pick<
  Session,
  'id' | 'name' | 'status' | 'archived' | 'lastOutputAt' | 'statusSince' | 'createdAt' | 'endedAt'
>;

/** 最後有動靜的時間：最後輸出與狀態變化取較晚的；兩個都沒有（讀不懂）才用建立時間。 */
export function lastActivity(session: IdleSession): string {
  const times = [session.lastOutputAt, session.statusSince].filter(
    (t): t is string => typeof t === 'string' && !Number.isNaN(Date.parse(t)),
  );
  if (times.length === 0) return session.createdAt;
  return times.reduce((a, b) => (Date.parse(b) > Date.parse(a) ? b : a));
}

export interface IdleItem<S extends IdleSession = IdleSession> {
  session: S;
  since: string;
  /** 閒置了幾天（無條件捨去）。 */
  days: number;
  /** 不能在這裡封存的原因：團隊隊長要到團隊工作台處理。 */
  blocked: 'lead' | null;
}

export function isIdle(session: IdleSession, now: number, days: number): boolean {
  if (session.archived || ACTIVE.has(session.status)) return false;
  const since = Date.parse(lastActivity(session));
  return Number.isFinite(since) && now - since >= days * DAY_MS;
}

/** 閒置的 session，閒最久的排前面；隊長照列但標 blocked（不能勾）。 */
export function idleItems<S extends IdleSession>(
  sessions: readonly S[],
  members: readonly Pick<TeamMember, 'sessionId' | 'role'>[],
  now: number,
  days: number,
): IdleItem<S>[] {
  const leads = new Set(members.filter((m) => m.role === 'lead').map((m) => m.sessionId));
  return sessions
    .filter((s) => isIdle(s, now, days))
    .map((session) => {
      const since = lastActivity(session);
      return {
        session,
        since,
        days: Math.floor((now - Date.parse(since)) / DAY_MS),
        blocked: leads.has(session.id) ? ('lead' as const) : null,
      };
    })
    .sort(
      (a, b) =>
        Date.parse(a.since) - Date.parse(b.since) || a.session.name.localeCompare(b.session.name),
    );
}
