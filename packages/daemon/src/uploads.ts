// 傳檔案給 agent（CONTRACTS §29）：hub 一塊一塊送來的檔案存在 `<dataDir>/uploads/<sessionId>/`，
// 在工作資料夾外（跟在 CLI 把桌面上的檔案拖進終端機一樣，不會進專案的 git）。
// 另外判斷「Claude 要讀的檔案是不是這個 session 收到的上傳檔」：是的話讀取不必再問（GM 2026-12-06）。
import { lstat, mkdir, open, readdir, rename, rmdir, unlink } from 'node:fs/promises';
import { realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';
import {
  numberedUploadName,
  sanitizeUploadName,
  UPLOAD_DIR_NAME,
  UPLOAD_MAX_BYTES,
  UPLOAD_RETENTION_DAYS,
  type UploadWrite,
} from '@agent-board/protocol';

/** 傳到一半的暫存檔：`.part-<uploadId>`。開頭是 `.`，正式檔名清理後不會以 `.` 開頭，不會撞名。 */
const PART_PREFIX = '.part-';
/** 傳到一半就斷掉的暫存檔，放多久之後清掉。 */
const PART_STALE_MS = 24 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
/** 同名檔案最多試到第幾號。 */
const MAX_NUMBERED = 999;
/** session id 會變成資料夾名稱：只收英數、`-`、`_`，擋掉路徑分隔與 `..`。 */
const SAFE_SESSION_ID = /^[A-Za-z0-9_-]{1,128}$/;

export interface UploadWriteOutcome {
  path: string | null;
  error: string | null;
}

export class UploadStore {
  constructor(
    /** `<dataDir>/uploads` */
    readonly root: string,
    private readonly now: () => number = Date.now,
  ) {}

  static forDataDir(dataDir: string): UploadStore {
    return new UploadStore(join(dataDir, UPLOAD_DIR_NAME));
  }

  dirFor(sessionId: string): string | null {
    return SAFE_SESSION_ID.test(sessionId) ? join(this.root, sessionId) : null;
  }

  /**
   * 寫一塊。offset 0 建新的暫存檔（已存在就失敗：同一個 uploadId 不會傳兩次）；之後每一塊的 offset
   * 必須等於暫存檔目前的大小。最後一塊寫完改成正式檔名（同名就加 -2、-3…），回傳絕對路徑。
   * 任何失敗都刪掉暫存檔，hub 不會續傳。
   */
  async write(message: UploadWrite): Promise<UploadWriteOutcome> {
    const dir = this.dirFor(message.sessionId);
    if (dir === null) return { path: null, error: 'invalid session id' };
    const part = join(dir, `${PART_PREFIX}${message.uploadId}`);
    const data = Buffer.from(message.data, 'base64');
    try {
      if (message.offset + data.length > UPLOAD_MAX_BYTES) {
        throw new Error(`file is larger than ${UPLOAD_MAX_BYTES} bytes`);
      }
      // 只有自己能讀（上傳的可能是私人文件）；Windows 上 mode 沒有作用，靠資料夾本身的 ACL。
      await mkdir(dir, { recursive: true, mode: 0o700 });
      if (message.offset === 0) {
        // wx：已經有同名檔案（或捷徑）就失敗，不會寫到別的地方。
        const handle = await open(part, 'wx', 0o600);
        try {
          await handle.write(data);
        } finally {
          await handle.close();
        }
      } else {
        const info = await lstat(part);
        if (!info.isFile()) throw new Error('upload part is not a regular file');
        if (info.size !== message.offset) throw new Error('upload offset mismatch');
        const handle = await open(part, 'a');
        try {
          await handle.write(data);
        } finally {
          await handle.close();
        }
      }
      if (!message.last) return { path: null, error: null };
      const finalPath = await this.claimName(dir, sanitizeUploadName(message.name));
      await rename(part, finalPath);
      return { path: realpathSync.native(finalPath), error: null };
    } catch (error) {
      await unlink(part).catch(() => {});
      return { path: null, error: error instanceof Error ? error.message : String(error) };
    }
  }

  /** 找一個還沒被用的檔名。 */
  private async claimName(dir: string, name: string): Promise<string> {
    for (let n = 1; n <= MAX_NUMBERED; n += 1) {
      const candidate = join(dir, n === 1 ? name : numberedUploadName(name, n));
      try {
        await lstat(candidate);
      } catch {
        return candidate;
      }
    }
    throw new Error('too many files with the same name');
  }

  /**
   * 這個檔案是不是這個 session 收到的上傳檔（直接放在它的上傳資料夾裡、不是傳到一半的暫存檔）。
   * 兩邊都先換成真實路徑再比，`..`、捷徑（symlink）、大小寫不同都繞不過去；檔案不存在就不算。
   */
  isUploadedFile(sessionId: string, filePath: unknown): boolean {
    if (typeof filePath !== 'string' || filePath === '') return false;
    const dir = this.dirFor(sessionId);
    if (dir === null) return false;
    let realDir: string;
    let realFile: string;
    try {
      realDir = realpathSync.native(dir);
      realFile = realpathSync.native(filePath);
    } catch {
      return false;
    }
    if (dirname(realFile) !== realDir) return false;
    const name = realFile.slice(realDir.length + 1);
    return name !== '' && !name.startsWith(PART_PREFIX);
  }

  /**
   * 清掉超過保留天數的檔案、放太久的暫存檔，以及清空的 session 資料夾。捷徑一律刪掉（不跟進去）。
   * 回傳刪掉的檔案數。
   */
  async sweep(): Promise<number> {
    const now = this.now();
    const keepAfter = now - UPLOAD_RETENTION_DAYS * DAY_MS;
    let removed = 0;
    let sessions: string[];
    try {
      sessions = await readdir(this.root);
    } catch {
      return 0;
    }
    for (const sessionDir of sessions) {
      const dir = join(this.root, sessionDir);
      let entries: string[];
      try {
        if (!(await lstat(dir)).isDirectory()) continue;
        entries = await readdir(dir);
      } catch {
        continue;
      }
      let left = entries.length;
      for (const entry of entries) {
        const file = join(dir, entry);
        try {
          const info = await lstat(file);
          if (info.isDirectory()) continue;
          const stale = entry.startsWith(PART_PREFIX)
            ? info.mtimeMs < now - PART_STALE_MS
            : info.mtimeMs < keepAfter;
          if (stale || info.isSymbolicLink()) {
            await unlink(file);
            removed += 1;
            left -= 1;
          }
        } catch {
          // 讀不到或刪不掉：下次再試。
        }
      }
      if (left === 0) await rmdir(dir).catch(() => {});
    }
    return removed;
  }
}
