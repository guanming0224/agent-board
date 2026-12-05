import {
  linkSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { UPLOAD_MAX_BYTES, UPLOAD_RETENTION_DAYS, type UploadWrite } from '@agent-board/protocol';
import { UploadStore } from './uploads';

const SESSION = 'sess-1';

function chunk(overrides: Partial<UploadWrite> = {}): UploadWrite {
  return {
    type: 'upload.write',
    requestId: 'r1',
    sessionId: SESSION,
    uploadId: 'upload-0001',
    name: 'report.pdf',
    offset: 0,
    data: Buffer.from('hello').toString('base64'),
    last: true,
    ...overrides,
  };
}

describe('UploadStore', () => {
  let root: string;
  let now: number;
  let store: UploadStore;

  beforeEach(() => {
    root = join(mkdtempSync(join(tmpdir(), 'ab-uploads-')), 'uploads');
    now = Date.now();
    store = new UploadStore(root, () => now);
  });

  it('一塊就完成：存成清理後的檔名，回傳真實絕對路徑', async () => {
    const result = await store.write(chunk({ name: '../../etc/報告 1.pdf' }));
    expect(result.error).toBeNull();
    expect(result.path).toMatch(/報告 1\.pdf$/);
    expect(readFileSync(result.path!, 'utf8')).toBe('hello');
    expect(readdirSync(join(root, SESSION))).toEqual(['報告 1.pdf']);
  });

  it('分好幾塊：offset 要接得上，最後一塊才出現正式檔名', async () => {
    const first = await store.write(
      chunk({ data: Buffer.from('ab').toString('base64'), last: false }),
    );
    expect(first).toEqual({ path: null, error: null });
    expect(readdirSync(join(root, SESSION))).toEqual(['.part-upload-0001']);
    const done = await store.write(
      chunk({ offset: 2, data: Buffer.from('cd').toString('base64'), last: true }),
    );
    expect(done.error).toBeNull();
    expect(readFileSync(done.path!, 'utf8')).toBe('abcd');
  });

  it('offset 對不上：失敗並刪掉暫存檔', async () => {
    await store.write(chunk({ last: false }));
    const bad = await store.write(chunk({ offset: 99, last: true }));
    expect(bad.error).toMatch(/offset/);
    expect(readdirSync(join(root, SESSION))).toEqual([]);
  });

  it('同一個 uploadId 從頭再傳一次：拒絕（不覆蓋）', async () => {
    await store.write(chunk({ last: false }));
    const again = await store.write(chunk({ last: false }));
    expect(again.error).not.toBeNull();
  });

  it('同名檔案：加 -2、-3', async () => {
    const a = await store.write(chunk({ uploadId: 'upload-000a' }));
    const b = await store.write(chunk({ uploadId: 'upload-000b' }));
    const c = await store.write(chunk({ uploadId: 'upload-000c' }));
    expect([a.path, b.path, c.path].map((p) => p!.split(/[\\/]/).pop())).toEqual([
      'report.pdf',
      'report-2.pdf',
      'report-3.pdf',
    ]);
  });

  it('兩邊同時傳同名檔案：不互相覆蓋，各自拿到自己的路徑', async () => {
    const [a, b] = await Promise.all([
      store.write(chunk({ uploadId: 'upload-same-a', data: Buffer.from('A').toString('base64') })),
      store.write(chunk({ uploadId: 'upload-same-b', data: Buffer.from('B').toString('base64') })),
    ]);
    expect(a.path).not.toBe(b.path);
    expect(new Set([readFileSync(a.path!, 'utf8'), readFileSync(b.path!, 'utf8')])).toEqual(
      new Set(['A', 'B']),
    );
    expect(readdirSync(join(root, SESSION)).sort()).toEqual(['report-2.pdf', 'report.pdf']);
  });

  it('超過大小上限：拒絕', async () => {
    const big = await store.write(chunk({ offset: UPLOAD_MAX_BYTES - 1, last: true }));
    expect(big.error).toMatch(/larger/);
  });

  it('session id 不能拿來跳出資料夾', async () => {
    expect((await store.write(chunk({ sessionId: '../x' }))).error).toMatch(/session/);
    expect(store.dirFor('a/b')).toBeNull();
  });

  describe('isUploadedFile', () => {
    it('這個 session 的上傳檔：是', async () => {
      const { path } = await store.write(chunk());
      expect(store.isUploadedFile(SESSION, path)).toBe(true);
      // 繞一圈的寫法也認得（先換成真實路徑再比）。
      expect(store.isUploadedFile(SESSION, join(root, SESSION, '..', SESSION, 'report.pdf'))).toBe(
        true,
      );
    });

    it('別的 session、不存在、資料夾外、暫存檔、不是字串：都不是', async () => {
      const { path } = await store.write(chunk());
      expect(store.isUploadedFile('other', path)).toBe(false);
      expect(store.isUploadedFile(SESSION, join(root, SESSION, 'nope.txt'))).toBe(false);
      const outside = join(root, '..', 'secret.txt');
      writeFileSync(outside, 'x');
      expect(store.isUploadedFile(SESSION, outside)).toBe(false);
      expect(store.isUploadedFile(SESSION, join(root, SESSION, '..', '..', 'secret.txt'))).toBe(
        false,
      );
      await store.write(chunk({ uploadId: 'upload-part', last: false }));
      expect(store.isUploadedFile(SESSION, join(root, SESSION, '.part-upload-part'))).toBe(false);
      expect(store.isUploadedFile(SESSION, undefined)).toBe(false);
      expect(store.isUploadedFile(SESSION, 42)).toBe(false);
    });

    it.skipIf(process.platform === 'win32')('放在上傳資料夾裡、指到外面的捷徑：不是', async () => {
      await store.write(chunk());
      const outside = join(root, '..', 'private.txt');
      writeFileSync(outside, 'x');
      const link = join(root, SESSION, 'link.txt');
      symlinkSync(outside, link);
      expect(store.isUploadedFile(SESSION, link)).toBe(false);
    });
  });

  describe.skipIf(process.platform === 'win32')('資料夾被換成捷徑', () => {
    it('session 資料夾是指到別處的捷徑：不放行讀取、也不寫進去', async () => {
      const elsewhere = mkdtempSync(join(tmpdir(), 'ab-elsewhere-'));
      writeFileSync(join(elsewhere, 'id_rsa'), 'secret');
      await mkdir(root, { recursive: true });
      symlinkSync(elsewhere, join(root, SESSION));
      expect(store.isUploadedFile(SESSION, join(elsewhere, 'id_rsa'))).toBe(false);
      expect(store.isUploadedFile(SESSION, join(root, SESSION, 'id_rsa'))).toBe(false);
      const result = await store.write(chunk());
      expect(result.error).toMatch(/real directory/);
      expect(readdirSync(elsewhere)).toEqual(['id_rsa']);
    });

    it('上傳檔另外有 hard link（別的名稱連到同一個檔）：不放行', async () => {
      const { path } = await store.write(chunk());
      linkSync(path!, join(root, '..', 'other-name.pdf'));
      expect(store.isUploadedFile(SESSION, path)).toBe(false);
    });
  });

  describe('sweep', () => {
    it('刪掉超過保留天數的檔案、放太久的暫存檔與空資料夾，新的留著', async () => {
      const old = await store.write(chunk({ uploadId: 'upload-old1', name: 'old.txt' }));
      const fresh = await store.write(chunk({ uploadId: 'upload-new1', name: 'new.txt' }));
      await store.write(chunk({ uploadId: 'upload-prt1', last: false }));
      const ago = (days: number) => (now - days * 24 * 60 * 60 * 1000) / 1000;
      utimesSync(old.path!, ago(UPLOAD_RETENTION_DAYS + 1), ago(UPLOAD_RETENTION_DAYS + 1));
      utimesSync(join(root, SESSION, '.part-upload-prt1'), ago(2), ago(2));
      await mkdir(join(root, 'empty-session'));
      expect(await store.sweep()).toBe(2);
      expect(readdirSync(join(root, SESSION))).toEqual(['new.txt']);
      expect(readdirSync(root)).toEqual([SESSION]);
      expect(fresh.path).toBeTruthy();
    });

    it('全部過期：連 session 資料夾一起清掉；沒有 uploads 資料夾也不出錯', async () => {
      const only = await store.write(chunk());
      const ago = (now - (UPLOAD_RETENTION_DAYS + 1) * 24 * 60 * 60 * 1000) / 1000;
      utimesSync(only.path!, ago, ago);
      expect(await store.sweep()).toBe(1);
      expect(readdirSync(root)).toEqual([]);
      expect(await new UploadStore(join(root, 'missing')).sweep()).toBe(0);
    });
  });
});
