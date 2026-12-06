// 閒置 session 的判斷（CONTRACTS §32）。
import { describe, expect, it } from 'vitest';
import { idleItems, isIdle, lastActivity, type IdleSession } from './model';

const NOW = Date.parse('2026-12-06T12:00:00.000Z');
const daysAgo = (d: number) => new Date(NOW - d * 24 * 60 * 60_000).toISOString();

const s = (id: string, over: Partial<IdleSession> = {}): IdleSession => ({
  id,
  name: id,
  status: 'waiting_input',
  archived: false,
  lastOutputAt: daysAgo(5),
  statusSince: daysAgo(5),
  createdAt: daysAgo(10),
  endedAt: null,
  ...over,
});

describe('閒置判斷', () => {
  it('最後動靜取輸出與狀態變化較晚的；都沒有用建立時間', () => {
    expect(lastActivity(s('a', { lastOutputAt: daysAgo(4), statusSince: daysAgo(1) }))).toBe(
      daysAgo(1),
    );
    expect(lastActivity(s('a', { lastOutputAt: null, statusSince: daysAgo(6) }))).toBe(daysAgo(6));
  });

  it('剛好 N 天算；不滿 N 天、封存、執行中／啟動中／排隊中都不算', () => {
    expect(isIdle(s('a', { lastOutputAt: daysAgo(3), statusSince: daysAgo(3) }), NOW, 3)).toBe(
      true,
    );
    expect(isIdle(s('a', { lastOutputAt: daysAgo(2.9) }), NOW, 3)).toBe(false);
    expect(isIdle(s('a', { archived: true }), NOW, 3)).toBe(false);
    for (const status of ['running', 'starting', 'queued'] as const) {
      expect(isIdle(s('a', { status }), NOW, 3)).toBe(false);
    }
    for (const status of ['waiting_input', 'done', 'error', 'stuck', 'offline'] as const) {
      expect(isIdle(s('a', { status }), NOW, 3)).toBe(true);
    }
  });

  it('閒最久的排前面；隊長照列但標 blocked；天數無條件捨去', () => {
    const items = idleItems(
      [
        s('newer', { lastOutputAt: daysAgo(3.5), statusSince: daysAgo(3.5) }),
        s('lead', { lastOutputAt: daysAgo(8), statusSince: daysAgo(8) }),
        s('busy', { status: 'running' }),
      ],
      [
        { sessionId: 'lead', role: 'lead' },
        { sessionId: 'newer', role: 'worker' },
      ],
      NOW,
      3,
    );
    expect(items.map((i) => [i.session.id, i.days, i.blocked])).toEqual([
      ['lead', 8, 'lead'],
      ['newer', 3, null],
    ]);
  });
});
