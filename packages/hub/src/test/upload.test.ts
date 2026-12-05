// 傳檔案給 agent（CONTRACTS §29）：REST 收檔、分塊轉給 daemon、權限與錯誤、audit。
import { afterEach, describe, expect, it } from 'vitest';
import {
  DAEMON_FEATURES,
  UPLOAD_CHUNK_BYTES,
  UPLOAD_MAX_BYTES,
  UPLOAD_NAME_HEADER,
  type UploadWrite,
} from '@agent-board/protocol';
import { runtime, spec, startHub, until, type Peer, type TestHub } from './helpers';

let hub: TestHub;
afterEach(async () => {
  await hub?.stop();
});

const FEATURES = [DAEMON_FEATURES.signalGuard, DAEMON_FEATURES.upload];

const auditRows = (action: string) =>
  (
    hub.running.db
      .prepare('SELECT session_id, detail FROM audit_log WHERE action = ? ORDER BY rowid')
      .all(action) as { session_id: string | null; detail: string }[]
  ).map((r) => ({
    sessionId: r.session_id,
    detail: JSON.parse(r.detail) as Record<string, unknown>,
  }));

async function setup(features: string[] = FEATURES) {
  hub = await startHub();
  const cookie = await hub.setupOwner();
  const { daemon, machineId } = await hub.onlineDaemon(cookie, { features });
  const res = await hub.api('POST', '/api/sessions', {
    cookie,
    body: { ...spec({ name: 'U1' }), machineId },
  });
  const create = await daemon.next('session.create');
  daemon.send({
    type: 'session.created',
    requestId: create.requestId,
    session: runtime(res.body.id),
  });
  await until(() => hub.running.store.getSession(res.body.id)?.status === 'running', 'running');
  return { cookie, daemon, machineId, id: res.body.id as string };
}

function upload(
  id: string,
  data: Uint8Array,
  options: { cookie?: string; name?: string; type?: string; origin?: string } = {},
) {
  const headers: Record<string, string> = {
    'content-type': options.type ?? 'application/octet-stream',
    [UPLOAD_NAME_HEADER]: encodeURIComponent(options.name ?? '報告 1.pdf'),
  };
  if (options.cookie) headers.cookie = options.cookie;
  if (options.origin) headers.origin = options.origin;
  return fetch(`${hub.url}/api/sessions/${id}/uploads`, {
    method: 'POST',
    headers,
    body: data,
  }).then(async (res) => ({
    status: res.status,
    body: (await res.json()) as Record<string, unknown>,
  }));
}

/** 假 daemon：收下每一塊，照順序回成功；最後一塊回路徑。回傳收到的塊。 */
function acceptChunks(daemon: Peer, path = '/data/uploads/s/報告 1.pdf') {
  const chunks: { offset: number; bytes: number; last: boolean; name: string; uploadId: string }[] =
    [];
  const seen = new Set<string>();
  const timer = setInterval(() => {
    for (const msg of daemon.of('upload.write') as UploadWrite[]) {
      if (seen.has(msg.requestId)) continue;
      seen.add(msg.requestId);
      chunks.push({
        offset: msg.offset,
        bytes: Buffer.from(msg.data, 'base64').length,
        last: msg.last,
        name: msg.name,
        uploadId: msg.uploadId,
      });
      daemon.send({
        type: 'upload.writeResult',
        requestId: msg.requestId,
        path: msg.last ? path : null,
        error: null,
      });
    }
  }, 5);
  return { chunks, stop: () => clearInterval(timer) };
}

describe('POST /api/sessions/:id/uploads', () => {
  it('分塊送給 daemon、回路徑；記 audit（不記內容）', async () => {
    const { cookie, daemon, id } = await setup();
    const fake = acceptChunks(daemon);
    const size = UPLOAD_CHUNK_BYTES * 2 + 10;
    const res = await upload(id, new Uint8Array(size).fill(7), { cookie });
    fake.stop();
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ path: '/data/uploads/s/報告 1.pdf', name: '報告 1.pdf', size });
    expect(fake.chunks.map((c) => [c.offset, c.bytes, c.last])).toEqual([
      [0, UPLOAD_CHUNK_BYTES, false],
      [UPLOAD_CHUNK_BYTES, UPLOAD_CHUNK_BYTES, false],
      [UPLOAD_CHUNK_BYTES * 2, 10, true],
    ]);
    expect(new Set(fake.chunks.map((c) => c.uploadId)).size).toBe(1);
    expect(fake.chunks[0]?.name).toBe('報告 1.pdf');
    expect(auditRows('session.upload')).toEqual([
      { sessionId: id, detail: { name: '報告 1.pdf', size, path: '/data/uploads/s/報告 1.pdf' } },
    ]);
  });

  it('空檔案：送一塊 last', async () => {
    const { cookie, daemon, id } = await setup();
    const fake = acceptChunks(daemon, '/data/uploads/s/empty.txt');
    const res = await upload(id, new Uint8Array(0), { cookie, name: 'empty.txt' });
    fake.stop();
    expect(res.status).toBe(200);
    expect(fake.chunks).toEqual([expect.objectContaining({ offset: 0, bytes: 0, last: true })]);
  });

  it('daemon 回錯：502 upload_failed，記 upload_failed', async () => {
    const { cookie, daemon, id } = await setup();
    const pending = upload(id, new Uint8Array(5), { cookie });
    const msg = await daemon.next('upload.write');
    daemon.send({
      type: 'upload.writeResult',
      requestId: msg.requestId,
      path: null,
      error: 'disk full',
    });
    const res = await pending;
    expect(res.status).toBe(502);
    expect(res.body.code).toBe('upload_failed');
    expect(auditRows('session.upload_failed')[0]?.detail).toMatchObject({ error: 'disk full' });
  });

  it('daemon 沒回（逾時）：504，一樣記 upload_failed', async () => {
    hub = await startHub({ timing: { uploadChunkTimeoutMs: 50 } });
    const cookie = await hub.setupOwner();
    const { daemon, machineId } = await hub.onlineDaemon(cookie, { features: FEATURES });
    const res = await hub.api('POST', '/api/sessions', {
      cookie,
      body: { ...spec({ name: 'U2' }), machineId },
    });
    const create = await daemon.next('session.create');
    daemon.send({
      type: 'session.created',
      requestId: create.requestId,
      session: runtime(res.body.id),
    });
    await until(() => hub.running.store.getSession(res.body.id)?.status === 'running', 'running');
    const slow = await upload(res.body.id, new Uint8Array(3), { cookie });
    expect(slow.status).toBe(504);
    expect(auditRows('session.upload_failed')[0]?.detail).toMatchObject({ size: 3 });
  });

  it('member 也能傳（同打字）；沒登入 401；別的來源 403', async () => {
    const { cookie, daemon, id } = await setup();
    const fake = acceptChunks(daemon);
    const member = await hub.createMember(cookie);
    expect((await upload(id, new Uint8Array(3), { cookie: member.cookie })).status).toBe(200);
    expect((await upload(id, new Uint8Array(3))).status).toBe(401);
    expect(
      (await upload(id, new Uint8Array(3), { cookie, origin: 'https://evil.example' })).status,
    ).toBe(403);
    fake.stop();
    expect(fake.chunks).toHaveLength(1);
  });

  it('不是 octet-stream：415；超過上限：413；不存在的 session：404', async () => {
    const { cookie, daemon, id } = await setup();
    const json = await fetch(`${hub.url}/api/sessions/${id}/uploads`, {
      method: 'POST',
      headers: { cookie, 'content-type': 'text/plain' },
      body: 'hello',
    });
    expect(json.status).toBe(415);
    // 超過上限時 hub 可能不讀完就關連線，fetch 端看到的是 413 或連線被關（兩種都算擋下）。
    const big = await upload(id, new Uint8Array(UPLOAD_MAX_BYTES + 1), { cookie }).catch(() => ({
      status: 413,
    }));
    expect(big.status).toBe(413);
    expect(daemon.of('upload.write')).toHaveLength(0);
    expect((await upload('nope', new Uint8Array(1), { cookie })).status).toBe(404);
  });

  it('舊 daemon：409 daemon_too_old、不送；session 已結束：409 session_ended', async () => {
    const { cookie, daemon, id } = await setup([DAEMON_FEATURES.signalGuard]);
    const old = await upload(id, new Uint8Array(1), { cookie });
    expect(old.status).toBe(409);
    expect(old.body.code).toBe('daemon_too_old');
    expect(daemon.of('upload.write')).toHaveLength(0);
    daemon.send({
      type: 'session.runtime',
      session: runtime(id, { status: 'offline', endedAt: new Date().toISOString() }),
    });
    await until(() => hub.running.store.getSession(id)?.endedAt != null, 'ended');
    const ended = await upload(id, new Uint8Array(1), { cookie });
    expect(ended.status).toBe(409);
    expect(ended.body.code).toBe('session_ended');
  });
});
