// 摘要頁的計算（CONTRACTS §33）。
import { describe, expect, it } from 'vitest';
import type { Summary, UsageReport } from '@agent-board/protocol';
import { summaryTotals, summaryWindow, timeZoneMismatches, tokensByZone, zoneQuiet } from './model';

describe('摘要的時間範圍', () => {
  it('今天＝本機 0 點起；近 7 天＝6 天前 0 點起；to 多一分鐘', () => {
    const now = new Date(2026, 11, 6, 15, 30);
    const today = summaryWindow('today', now);
    expect(new Date(today.from).getTime()).toBe(new Date(2026, 11, 6).getTime());
    expect(Date.parse(today.to) - now.getTime()).toBe(60_000);
    const week = summaryWindow('week', now);
    expect(new Date(week.from).getTime()).toBe(new Date(2026, 10, 30).getTime());
  });
});

describe('token 依分頁拆', () => {
  it('依 session 的分頁加總期間內的列；中控台外（zoneId null）另外一組', () => {
    const session = (zoneId: string | null) =>
      ({
        machineId: 'm',
        agent: 'claude',
        claudeSessionId: 'c',
        cwd: null,
        boardSessionId: null,
        name: null,
        archived: false,
        teamId: null,
        teamName: null,
        zoneId,
        zoneName: null,
        projectId: null,
        projectName: null,
      }) as UsageReport['sessions'][number];
    const report = {
      generatedAt: '2026-12-06T00:00:00.000Z',
      days: ['2026-12-01', '2026-12-06'],
      models: ['m'],
      machines: [],
      sessions: [session('main'), session('b'), session(null)],
      rows: [
        [0, 1, 0, 0, 10, 5, 100, 100],
        [0, 1, 0, 0, 1, 1, 0, 0],
        [0, 0, 0, 1, 7, 7, 0, 0],
        [0, 1, 0, 2, 3, 0, 0, 0],
      ],
    } as UsageReport;
    const out = tokensByZone(report, { from: '2026-12-06', to: '2026-12-06', days: 1 });
    expect(out.get('main')).toEqual({ input: 11, output: 6, cacheRead: 100, cacheCreation: 100 });
    expect(out.has('b')).toBe(false);
    expect(out.get(null)?.input).toBe(3);
  });
});

describe('合計與沒有動靜', () => {
  const zone = (over: Partial<Summary['zones'][number]> = {}): Summary['zones'][number] => ({
    zoneId: 'z',
    name: 'Z',
    created: 0,
    ended: 0,
    archived: 0,
    decisions: 0,
    teams: [],
    trouble: [],
    ...over,
  });
  it('加總各分頁；全部是 0 才算沒有動靜', () => {
    const summary: Summary = {
      from: '2026-12-06T00:00:00.000Z',
      to: '2026-12-07T00:00:00.000Z',
      generatedAt: '2026-12-06T00:00:00.000Z',
      zones: [
        zone({ created: 2, teams: [{ teamId: 't', name: 'T', tasksDone: 3 }] }),
        zone({ zoneId: 'y', decisions: 4 }),
      ],
      truncated: false,
      unattributed: 0,
    };
    expect(summaryTotals(summary)).toMatchObject({ created: 2, decisions: 4, tasksDone: 3 });
    expect(zoneQuiet(zone(), 0)).toBe(true);
    expect(zoneQuiet(zone(), 5)).toBe(false);
    expect(zoneQuiet(zone({ teams: [{ teamId: 't', name: 'T', tasksDone: 0 }] }), 0)).toBe(true);
  });
});

describe('timeZoneMismatches（用量時區和瀏覽器不同的機器）', () => {
  const machine = (name: string, timeZone: string | null, state = 'detail') =>
    ({ machineId: name, name, online: true, state, timeZone }) as never;
  it('只列有細項、有時區、而且和瀏覽器不同的', () => {
    const report = {
      machines: [
        machine('mac', 'Asia/Taipei'),
        machine('win', 'America/Los_Angeles'),
        machine('old', 'Europe/London', 'old_daemon'),
        machine('none', null),
      ],
    } as never;
    expect(timeZoneMismatches(report, 'Asia/Taipei')).toEqual([
      { name: 'win', timeZone: 'America/Los_Angeles' },
    ]);
  });
});
