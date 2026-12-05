// 傳檔案給 agent（CONTRACTS §29）：hub 一塊一塊送來的檔案存在 `<dataDir>/uploads/<sessionId>/`，
// 在工作資料夾外（跟在 CLI 把桌面上的檔案拖進終端機一樣，不會進專案的 git）。
// 另外判斷「Claude 要讀的檔案是不是這個 session 收到的上傳檔」：是的話讀取不必再問（GM 2026-12-06）。
import { link, lstat, mkdir, open, readdir, rename, rmdir, unlink } from 'node:fs/promises';
import { lstatSync, realpathSync, statSync } from 'node:fs';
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

/** 開新檔寫入；已經有同名檔案（或捷徑）就失敗，不會寫到別的地方。 */
async function writeNew(path: string, data: Buffer): Promise<void> {
  const handle = await open(path, 'wx', 0o600);
  try {
    await handle.write(data);
  } finally {
    await handle.close();
  }
}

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
      if (message.offset === 0) {
        // 清理可能剛好把空的 session 資料夾刪掉（建好資料夾、開檔之前）：再建一次重試。
        try {
          await this.ensureDir(dir);
          await writeNew(part, data);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
          await this.ensureDir(dir);
          await writeNew(part, data);
        }
      } else {
        await this.assertRealDir(dir);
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
      const finalPath = await this.claimName(dir, part, sanitizeUploadName(message.name));
      return { path: realpathSync.native(finalPath), error: null };
    } catch (error) {
      await unlink(part).catch(() => {});
      return { path: null, error: error instanceof Error ? error.message : String(error) };
    }
  }

  /**
   * 建上傳資料夾，並確認 `uploads/` 與 `uploads/<sessionId>/` 都是真的資料夾、不是捷徑
   * （被換成指到別處的捷徑時，上傳會寫到別處，讀取放行也會跟著擴大）。
   * 只有自己能讀（上傳的可能是私人文件）；Windows 上 mode 沒有作用，靠資料夾本身的 ACL。
   */
  private async ensureDir(dir: string): Promise<void> {
    await mkdir(dir, { recursive: true, mode: 0o700 });
    await this.assertRealDir(dir);
  }

  private async assertRealDir(dir: string): Promise<void> {
    for (const path of [this.root, dir]) {
      const info = await lstat(path);
      if (info.isSymbolicLink() || !info.isDirectory()) {
        throw new Error('upload folder is not a real directory');
      }
    }
  }

  /**
   * 把暫存檔放到還沒被用的檔名。用 hard link 佔名字（目標已存在會 EEXIST，不會蓋掉別人同時傳的同名檔），
   * 再刪掉暫存檔名。檔案系統不支援 hard link 時，先用 `wx` 建一個空檔佔名字，再把暫存檔改名蓋過自己佔好的那個。
   */
  private async claimName(dir: string, part: string, name: string): Promise<string> {
    for (let n = 1; n <= MAX_NUMBERED; n += 1) {
      const candidate = join(dir, n === 1 ? name : numberedUploadName(name, n));
      try {
        await link(part, candidate);
        await unlink(part);
        return candidate;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === 'EEXIST') continue;
        if (code !== 'EPERM' && code !== 'ENOTSUP' && code !== 'EXDEV' && code !== 'ENOSYS') {
          throw error;
        }
      }
      try {
        await (await open(candidate, 'wx', 0o600)).close();
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'EEXIST') continue;
        throw error;
      }
      await rename(part, candidate);
      return candidate;
    }
    throw new Error('too many files with the same name');
  }

  /**
   * 這個檔案是不是這個 session 收到的上傳檔（直接放在它的上傳資料夾裡、不是傳到一半的暫存檔）。
   * 檔案先換成真實路徑（`..`、指到外面的捷徑都繞不過去）；資料夾只把 `uploads/` 換成真實路徑，
   * `uploads/<sessionId>` 本身必須是真的資料夾——被換成捷徑時不算（否則放行會擴大到捷徑指的整個資料夾）。
   * 另有其他名稱連到同一個檔案（hard link）的也不算。檔案不存在就不算。
   */
  isUploadedFile(sessionId: string, filePath: unknown): boolean {
    if (typeof filePath !== 'string' || filePath === '') return false;
    if (!SAFE_SESSION_ID.test(sessionId)) return false;
    try {
      const rootInfo = lstatSync(this.root);
      if (rootInfo.isSymbolicLink() || !rootInfo.isDirectory()) return false;
      const dir = join(realpathSync.native(this.root), sessionId);
      const dirInfo = lstatSync(dir);
      if (dirInfo.isSymbolicLink() || !dirInfo.isDirectory()) return false;
      const realFile = realpathSync.native(filePath);
      if (dirname(realFile) !== dir) return false;
      const name = realFile.slice(dir.length + 1);
      if (name === '' || name.startsWith(PART_PREFIX)) return false;
      const info = statSync(realFile);
      return info.isFile() && info.nlink === 1;
    } catch {
      return false;
    }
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
