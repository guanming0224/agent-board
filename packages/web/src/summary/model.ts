// 每日／每週摘要的計算（CONTRACTS §33，純函式，畫面與測試共用）。
// 事件、任務、封存的數字來自 hub 的 `GET /api/summary`；token 用既有的 `GET /api/usage`（UsageReport 的每個 session 已帶分頁）自己拆。
import type { Summary, UsageReport } from '@agent-board/protocol';
import { periodEnding, todayOf, zeroCounts, type Counts, type Period } from '../usage/model';

export type SummaryRange = 'today' | 'week';
export const RANGE_DAYS: Record<SummaryRange, number> = { today: 1, week: 7 };

/**
 * 查詢範圍：今天＝本機時區今天 0 點到現在；近 7 天＝6 天前的 0 點到現在。
 * to 多給一分鐘，剛發生的也算進來（hub 的範圍是 [from, to)）。
 */
export function summaryWindow(range: SummaryRange, now: Date): { from: string; to: string } {
  const start = new Date(now);
  start.setHours(0, 0, 0, 0);
  start.setDate(start.getDate() - (RANGE_DAYS[range] - 1));
  return {
    from: start.toISOString(),
    to: new Date(now.getTime() + 60_000).toISOString(),
  };
}

/** 用量的期間（日期字串，各機器自己的時區）。 */
export const usagePeriod = (range: SummaryRange, now: Date): Period =>
  periodEnding(todayOf(now), RANGE_DAYS[range]);

/** 依分頁加總用量；key null＝中控台外開的 session 與「其他」（對不到分頁的）。 */
export function tokensByZone(report: UsageReport, period: Period): Map<string | null, Counts> {
  const out = new Map<string | null, Counts>();
  for (const row of report.rows) {
    const day = report.days[row[1]];
    if (day === undefined || day < period.from || day > period.to) continue;
    const zoneId = report.sessions[row[3]]?.zoneId ?? null;
    const sum = out.get(zoneId) ?? zeroCounts();
    sum.input += row[4];
    sum.output += row[5];
    sum.cacheRead += row[6];
    sum.cacheCreation += row[7];
    out.set(zoneId, sum);
  }
  return out;
}

export interface SummaryTotals {
  created: number;
  ended: number;
  archived: number;
  decisions: number;
  tasksDone: number;
  trouble: number;
}

export function summaryTotals(summary: Summary): SummaryTotals {
  const totals: SummaryTotals = {
    created: 0,
    ended: 0,
    archived: 0,
    decisions: 0,
    tasksDone: 0,
    trouble: 0,
  };
  for (const zone of summary.zones) {
    totals.created += zone.created;
    totals.ended += zone.ended;
    totals.archived += zone.archived;
    totals.decisions += zone.decisions;
    totals.tasksDone += zone.teams.reduce((a, t) => a + t.tasksDone, 0);
    totals.trouble += zone.trouble.length;
  }
  return totals;
}

/** 這個分頁在期間內有沒有任何動靜（全部是 0 的分頁收成一行）。 */
export const zoneQuiet = (zone: Summary['zones'][number], tokens: number): boolean =>
  zone.created + zone.ended + zone.archived + zone.decisions === 0 &&
  zone.trouble.length === 0 &&
  zone.teams.every((t) => t.tasksDone === 0) &&
  tokens === 0;

/**
 * 用量日期和瀏覽器的「今天」不同時區的機器（2026-12-07）：token 是各機器以自己時區的日期記的，
 * 時區不同時「今天」的 token 可能差幾小時。只列有細項、有回報時區、而且和瀏覽器不同的。
 */
export function timeZoneMismatches(
  report: UsageReport,
  browserTimeZone: string,
): { name: string; timeZone: string }[] {
  return report.machines.flatMap((m) =>
    m.state === 'detail' && m.timeZone && m.timeZone !== browserTimeZone
      ? [{ name: m.name, timeZone: m.timeZone }]
      : [],
  );
}
