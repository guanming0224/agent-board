// 閒置提醒的天數（CONTRACTS §32）與每日／每週摘要（§33）：真的 hub、假 daemon。
// 摘要只讀既有資料（sessions、session_events、audit_log），不寫任何東西；權限是登入使用者；範圍有上限。
import { afterEach, describe, expect, it } from 'vitest';
import type { Session, SessionStatus, Summary } from '@agent-board/protocol';
import { approval, runtime, spec, startHub, until, type Peer, type TestHub } from './helpers';

let hub: TestHub;
afterEach(async () => {
  await hub?.stop();
});

interface Board {
  cookie: string;
  daemon: Peer;
  machineId: string;
}

async function board(): Promise<Board> {
  hub = await startHub();
  const cookie = await hub.setupOwner();
  const { daemon, machineId } = await hub.onlineDaemon(cookie);
  return { cookie, daemon, machineId };
}

const get = (id: string): Session | null => hub.running.store.getSession(id);

async function start(b: Board, name: string, zoneId?: string): Promise<string> {
  const cwd = `/fake/${name}`;
  const res = await hub.api('POST', '/api/sessions', {
    cookie: b.cookie,
    body: { ...spec({ name, cwd }), machineId: b.machineId, ...(zoneId ? { zoneId } : {}) },
  });
  expect(res.status).toBe(200);
  const create = await b.daemon.next('session.create', (m) => m.sessionId === res.body.id);
  b.daemon.send({
    type: 'session.created',
    requestId: create.requestId,
    session: runtime(res.body.id, { status: 'running', cwd, branch: `ab/${name}` }),
  });
  await until(() => get(res.body.id)?.status === 'running', `${name} started`);
  return res.body.id as string;
}

/** 和真的 daemon 一樣：狀態變化送 runtime，也送一筆 `status` 事件（session.event）。 */
const setStatus = async (b: Board, id: string, status: SessionStatus) => {
  const s = get(id)!;
  b.daemon.send({
    type: 'session.event',
    event: {
      id: crypto.randomUUID(),
      sessionId: id,
      type: 'status',
      payload: { from: s.status, to: status, reason: 'test', detail: null },
      at: new Date().toISOString(),
    },
  });
  b.daemon.send({
    type: 'session.runtime',
    session: runtime(id, { status, cwd: s.cwd, branch: s.branch }),
  });
  await until(() => get(id)?.status === status, `status ${status}`);
};

const range = (hoursBack = 1) => {
  const to = new Date(Date.now() + 60_000).toISOString();
  const from = new Date(Date.now() - hoursBack * 3_600_000).toISOString();
  return `/api/summary?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`;
};

const counts = (table: string) =>
  (hub.running.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;

describe('閒置提醒的天數（§32）', () => {
  it('預設 3；owner 改設定後一般使用者用 GET /api/idle 讀得到；超出範圍 400', async () => {
    hub = await startHub();
    const owner = await hub.setupOwner();
    const member = await hub.createMember(owner);
    expect((await hub.api('GET', '/api/idle', { cookie: member.cookie })).body).toEqual({
      days: 3,
    });
    const saved = await hub.api('PATCH', '/api/settings', {
      cookie: owner,
      body: { idleDays: 7 },
    });
    expect(saved.status).toBe(200);
    expect(saved.body.idleDays).toBe(7);
    expect((await hub.api('GET', '/api/idle', { cookie: member.cookie })).body).toEqual({
      days: 7,
    });
    // 存別的設定不會把它改回預設。
    await hub.api('PATCH', '/api/settings', { cookie: owner, body: { stuckMinutes: 9 } });
    expect((await hub.api('GET', '/api/idle', { cookie: member.cookie })).body.days).toBe(7);
    for (const bad of [0, 91, 2.5]) {
      const res = await hub.api('PATCH', '/api/settings', {
        cookie: owner,
        body: { idleDays: bad },
      });
      expect(res.status).toBe(400);
    }
    // 沒登入不能讀。
    expect((await hub.api('GET', '/api/idle')).status).toBe(401);
  });
});

describe('每日／每週摘要（§33）', () => {
  it('依分頁分組：新開、結束、封存、等你決定、卡住／錯誤、團隊完成的任務；不寫任何東西', async () => {
    const b = await board();
    const zone = await hub.api('POST', '/api/zones', { cookie: b.cookie, body: { name: '交易' } });
    const zoneId = zone.body.id as string;
    const a = await start(b, 'alpha');
    const c = await start(b, 'charlie');
    const d = await start(b, 'delta', zoneId);

    // 等你決定兩次（alpha 一次、delta 一次）。
    b.daemon.send({ type: 'approval.requested', approval: approval(a) });
    b.daemon.send({ type: 'approval.requested', approval: approval(d) });
    await until(
      () =>
        (
          hub.running.db
            .prepare("SELECT COUNT(*) AS n FROM session_events WHERE type = 'approval.requested'")
            .get() as { n: number }
        ).n === 2,
      'approval events',
    );
    // charlie 卡住兩次、最後錯誤；alpha 結束。
    await setStatus(b, c, 'stuck');
    await setStatus(b, c, 'running');
    await setStatus(b, c, 'error');
    await setStatus(b, a, 'waiting_input');
    // 封存 delta（同一個封存兩次只算一個）。
    for (const archived of [true, false, true]) {
      const res = await hub.api('PATCH', `/api/sessions/${d}`, {
        cookie: b.cookie,
        body: { archived },
      });
      expect(res.status).toBe(200);
    }
    // 團隊（在「主要」）：一個任務拖到完成、另一個留在進行中。
    const team = await hub.api('POST', '/api/teams', {
      cookie: b.cookie,
      body: { name: 'T', goal: '', doneCriteria: '', color: 'teal', contextMd: '' },
    });
    const teamId = team.body.id as string;
    await hub.api('PUT', `/api/teams/${teamId}/members/${a}`, {
      cookie: b.cookie,
      body: { role: 'lead' },
    });
    const t1 = await hub.api('POST', `/api/teams/${teamId}/tasks`, {
      cookie: b.cookie,
      body: { title: 'one', ownerSessionId: a },
    });
    const t2 = await hub.api('POST', `/api/teams/${teamId}/tasks`, {
      cookie: b.cookie,
      body: { title: 'two', ownerSessionId: a },
    });
    for (const column of ['doing', 'done']) {
      await hub.api('PATCH', `/api/tasks/${t1.body.id}`, { cookie: b.cookie, body: { column } });
    }
    await hub.api('PATCH', `/api/tasks/${t2.body.id}`, {
      cookie: b.cookie,
      body: { column: 'doing' },
    });

    const member = await hub.createMember(b.cookie);
    const before = { events: counts('session_events'), audit: counts('audit_log') };
    const res = await hub.api<Summary>('GET', range(), { cookie: member.cookie });
    expect(res.status).toBe(200);
    // 讀摘要不寫任何東西（audit、事件都不多一筆）。
    expect({ events: counts('session_events'), audit: counts('audit_log') }).toEqual(before);
    const body = res.body;
    expect(body.truncated).toBe(false);
    expect(body.zones.map((z) => z.name)).toEqual(['主要', '交易']);
    const main = body.zones[0]!;
    const other = body.zones[1]!;
    expect(main).toMatchObject({ created: 2, archived: 0, decisions: 1 });
    expect(main.teams).toEqual([{ teamId, name: 'T', tasksDone: 1 }]);
    expect(main.trouble).toEqual([
      expect.objectContaining({
        sessionId: c,
        name: 'charlie',
        status: 'error',
        count: 2,
        still: true,
      }),
    ]);
    expect(other).toMatchObject({ created: 1, archived: 1, decisions: 1, teams: [], trouble: [] });

    // 範圍外（明天以後）全部是 0。
    const later = await hub.api<Summary>(
      'GET',
      `/api/summary?from=${encodeURIComponent(new Date(Date.now() + 3_600_000).toISOString())}&to=${encodeURIComponent(new Date(Date.now() + 7_200_000).toISOString())}`,
      { cookie: b.cookie },
    );
    expect(later.body.zones.every((z) => z.created === 0 && z.decisions === 0)).toBe(true);
  });

  it('權限與上限：沒登入 401；超過 8 天或 from ≥ to 回 400 invalid_range；缺參數 400', async () => {
    hub = await startHub();
    const cookie = await hub.setupOwner();
    expect((await hub.api('GET', range())).status).toBe(401);
    const tooLong = await hub.api('GET', range(24 * 9), { cookie });
    expect(tooLong.status).toBe(400);
    expect(tooLong.body.code).toBe('invalid_range');
    const now = new Date().toISOString();
    const empty = await hub.api(
      'GET',
      `/api/summary?from=${encodeURIComponent(now)}&to=${encodeURIComponent(now)}`,
      { cookie },
    );
    expect(empty.status).toBe(400);
    expect((await hub.api('GET', '/api/summary', { cookie })).status).toBe(400);
    expect((await hub.api('GET', range(24 * 7), { cookie })).status).toBe(200);
  });
});
