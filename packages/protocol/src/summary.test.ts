// 每日／每週摘要的純函式（CONTRACTS §33）。
import { describe, expect, it } from 'vitest';
import type { Session, Team, TeamMember, Zone } from './models';
import { buildDailySummary, summarySpanProblem, type SummaryInput } from './summary';

const FROM = '2026-12-06T00:00:00.000Z';
const TO = '2026-12-07T00:00:00.000Z';
const IN = '2026-12-06T10:00:00.000Z';
const BEFORE = '2026-12-05T10:00:00.000Z';

const session = (id: string, over: Partial<Session> = {}): Session =>
  ({
    id,
    name: id,
    machineId: 'm',
    zoneId: 'main',
    status: 'waiting_input',
    createdAt: BEFORE,
    endedAt: null,
    archived: false,
    archivedAt: null,
    ...over,
  }) as Session;

const zones: Zone[] = [
  { id: 'b', name: 'B', createdAt: BEFORE, position: 1 },
  { id: 'main', name: '主要', createdAt: BEFORE, position: 0 },
];
const team = (id: string, name: string, zoneId: string): Team =>
  ({ id, name, zoneId, goal: '', doneCriteria: '', color: 'teal', contextMd: '' }) as Team;

const input = (over: Partial<SummaryInput>): SummaryInput => ({
  from: FROM,
  to: TO,
  now: new Date(TO),
  sessions: [],
  teams: [],
  members: [],
  zones,
  events: [],
  audit: [],
  truncated: false,
  ...over,
});

describe('buildDailySummary', () => {
  it('分頁照 position 排；session 跟團隊走（同時在幾個團隊取名稱第一個）', () => {
    const teams = [team('t1', 'Zeta', 'main'), team('t2', 'Alpha', 'b')];
    const members: TeamMember[] = [
      { teamId: 't1', sessionId: 's1', role: 'lead' },
      { teamId: 't2', sessionId: 's1', role: 'worker' },
    ];
    const out = buildDailySummary(
      input({
        sessions: [session('s1', { createdAt: IN }), session('s2', { createdAt: IN, endedAt: IN })],
        teams,
        members,
      }),
    );
    expect(out.zones.map((z) => z.zoneId)).toEqual(['main', 'b']);
    // s1 在 Alpha（b）與 Zeta（main）：名稱排序第一個是 Alpha，算 b。
    expect(out.zones[1]).toMatchObject({ created: 1, ended: 0 });
    expect(out.zones[0]).toMatchObject({ created: 1, ended: 1 });
  });

  it('範圍外不算；任務完成去重（審查通過＋拖到完成同一個任務只算一次）；退回不算', () => {
    const teams = [team('t1', 'T', 'main')];
    const out = buildDailySummary(
      input({
        sessions: [session('s1')],
        teams,
        audit: [
          {
            sessionId: 's1',
            action: 'task.reviewed',
            detail: '{"taskId":"k1","teamId":"t1","verdict":"pass"}',
            at: IN,
          },
          {
            sessionId: 's1',
            action: 'task.update',
            detail: '{"taskId":"k1","teamId":"t1","column":"done"}',
            at: IN,
          },
          {
            sessionId: 's1',
            action: 'task.update',
            detail: '{"taskId":"k2","teamId":"t1","column":"doing"}',
            at: IN,
          },
          {
            sessionId: 's1',
            action: 'task.reviewed',
            detail: '{"taskId":"k3","teamId":"t1","verdict":"reject"}',
            at: IN,
          },
          {
            sessionId: 's1',
            action: 'task.update',
            detail: '{"taskId":"k4","teamId":"t1","column":"done"}',
            at: BEFORE,
          },
          { sessionId: 's1', action: 'task.update', detail: 'not json', at: IN },
        ],
      }),
    );
    expect(out.zones[0]!.teams).toEqual([{ teamId: 't1', name: 'T', tasksDone: 1 }]);
  });

  it('封存去重；等你決定計次；卡住／錯誤依 session 合併、新到舊；刪掉的 session 算 unattributed', () => {
    const out = buildDailySummary(
      input({
        sessions: [
          session('s1', { status: 'stuck' }),
          session('s2', { archived: true, status: 'error' }),
        ],
        audit: [
          { sessionId: 's2', action: 'session.archive', detail: '{}', at: IN },
          { sessionId: 's2', action: 'session.archive', detail: '{}', at: IN },
          { sessionId: 'gone', action: 'session.archive', detail: '{}', at: IN },
        ],
        events: [
          { sessionId: 's1', type: 'approval.requested', payload: {}, at: IN },
          { sessionId: 's1', type: 'approval.requested', payload: {}, at: IN },
          {
            sessionId: 's2',
            type: 'status',
            payload: { to: 'error' },
            at: '2026-12-06T09:00:00.000Z',
          },
          {
            sessionId: 's1',
            type: 'status',
            payload: { to: 'error' },
            at: '2026-12-06T08:00:00.000Z',
          },
          {
            sessionId: 's1',
            type: 'status',
            payload: { to: 'stuck' },
            at: '2026-12-06T11:00:00.000Z',
          },
          { sessionId: 's1', type: 'status', payload: { to: 'running' }, at: IN },
          { sessionId: 'gone', type: 'approval.requested', payload: {}, at: IN },
        ],
      }),
    );
    const main = out.zones[0]!;
    expect(main).toMatchObject({ archived: 1, decisions: 2 });
    expect(main.trouble).toEqual([
      {
        sessionId: 's1',
        name: 's1',
        status: 'stuck',
        count: 2,
        at: '2026-12-06T11:00:00.000Z',
        still: true,
      },
      // 已封存：不算「還停在」。
      {
        sessionId: 's2',
        name: 's2',
        status: 'error',
        count: 1,
        at: '2026-12-06T09:00:00.000Z',
        still: false,
      },
    ]);
    expect(out.unattributed).toBe(2);
  });

  it('範圍檢查：from < to、最多 8 天', () => {
    expect(summarySpanProblem({ from: FROM, to: TO })).toBeNull();
    expect(summarySpanProblem({ from: TO, to: FROM })).not.toBeNull();
    expect(summarySpanProblem({ from: '2026-11-20T00:00:00.000Z', to: TO })).not.toBeNull();
  });
});
