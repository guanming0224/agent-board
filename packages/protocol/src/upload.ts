// 傳檔案給 agent（GM 2026-12-06，CONTRACTS §29）：網頁把檔案傳到 agent 所在的機器，
// 存在工作資料夾外的暫存區，再把路徑「貼上」到終端機——跟在 CLI 把檔案拖進終端機一樣。
// daemon（存檔、放行讀取）、hub（轉送、權限、audit）、網頁（拖放、貼上、選檔）共用這裡的常數與格式。
import { z } from 'zod';

/** daemon 在 hello `features` 宣告：認得 `upload.write`。舊 daemon 沒有 → hub 回 409 `daemon_too_old`。 */
export const UPLOAD_FEATURE = 'session.upload';

/** 單一檔案上限（GM 2026-12-06 建議值）。 */
export const UPLOAD_MAX_BYTES = 50 * 1024 * 1024;
/** 一次最多幾個檔案（網頁端限制；hub 一個請求只收一個檔案）。 */
export const UPLOAD_MAX_FILES = 10;
/** hub → daemon 每一塊的原始大小。base64 後約 1.4MB，遠低於 daemon 端 WS 上限 32MiB。 */
export const UPLOAD_CHUNK_BYTES = 1024 * 1024;
/** base64 後一塊的長度上限（schema 用；比實際多一點餘裕）。 */
export const UPLOAD_CHUNK_BASE64_MAX = Math.ceil(UPLOAD_CHUNK_BYTES / 3) * 4 + 4;
/** 存檔後保留幾天，之後 daemon 自動刪除。 */
export const UPLOAD_RETENTION_DAYS = 30;
/** 檔名（清理後）最多幾個字元，副檔名另計但整體不超過 UPLOAD_NAME_MAX + 16。 */
export const UPLOAD_NAME_MAX = 120;
/** daemon 資料夾底下放上傳檔的子資料夾名稱：`<dataDir>/uploads/<sessionId>/`。 */
export const UPLOAD_DIR_NAME = 'uploads';
/** REST：`POST`，body 是檔案本身（application/octet-stream），回 `UploadResult`。 */
export const UPLOAD_PATH = '/api/sessions/:id/uploads';
/** 網頁送檔名用的 header（值是 encodeURIComponent 過的原始檔名）。 */
export const UPLOAD_NAME_HEADER = 'x-upload-name';

/** REST `POST /api/sessions/:id/uploads` 的回應。 */
export const UploadResult = z.object({
  /** 檔案在 agent 機器上的絕對路徑（貼進終端機的就是它）。 */
  path: z.string().min(1),
  /** 清理後實際存的檔名。 */
  name: z.string().min(1),
  size: z.number().int().nonnegative(),
});
export type UploadResult = z.infer<typeof UploadResult>;

/** hub → daemon：一塊檔案內容。offset 0 開新檔，last 為 true 時存成正式檔名並回路徑。 */
export const UploadWrite = z.object({
  type: z.literal('upload.write'),
  requestId: z.string().min(1),
  sessionId: z.string().min(1),
  /** 同一個檔案的每一塊都帶同一個 uploadId（暫存檔名用，只能是英數與 -）。 */
  uploadId: z.string().regex(/^[A-Za-z0-9-]{8,64}$/),
  name: z.string().min(1).max(1024),
  offset: z.number().int().nonnegative().max(UPLOAD_MAX_BYTES),
  data: z.string().max(UPLOAD_CHUNK_BASE64_MAX),
  last: z.boolean(),
});
export type UploadWrite = z.infer<typeof UploadWrite>;

/** daemon → hub：每一塊的結果。最後一塊成功時 path 是存好的絕對路徑；其他塊成功時 path 為 null。 */
export const UploadWriteResult = z.object({
  type: z.literal('upload.writeResult'),
  requestId: z.string().min(1),
  path: z.string().nullable(),
  error: z.string().nullable(),
});
export type UploadWriteResult = z.infer<typeof UploadWriteResult>;

/** Windows 看第一個 `.` 之前（`con.tar.gz` 也不行），含上標數字的 COM¹ 等。 */
const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])$/i;
/**
 * 檔名的位元組上限（UTF-8）。ext4、APFS 等是 255 bytes；留空間給同名時加的 `-999`。
 * 中文一個字 3 bytes，只算字數的話 120 個中文字＋副檔名就超過。
 */
const NAME_MAX_BYTES = 240;

const utf8Length = (text: string) => new TextEncoder().encode(text).length;

/**
 * 把使用者給的檔名變成可以安全放在單一資料夾裡、在 shell 單引號裡也不出事的名稱：
 * 拿掉路徑（只留最後一段）、控制字元、Windows 不允許的字元、引號與 shell 特殊字元；開頭不能是 `.`
 * （不產生隱藏檔、不會是 `.`／`..`）；結尾不能是空白或 `.`（Windows）；Windows 保留名稱加底線。
 * 中文等非 ASCII 字元保留。太長時（字數或 UTF-8 位元組）保留副檔名、截掉主檔名。清完是空的就叫 `file`。
 */
export function sanitizeUploadName(raw: string): string {
  const base = raw.split(/[\\/]/).pop() ?? '';
  let name = base
    .normalize('NFC')
    // 控制字元、Windows 不允許的字元、引號、shell 會解讀的字元。
    .replace(/[\u0000-\u001f\u007f<>:"|?*'`$\\]/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^[.\s]+/, '')
    .replace(/[.\s]+$/, '');
  if (!name) name = 'file';
  if (WINDOWS_RESERVED.test(name.split('.')[0]!.trim())) name = `_${name}`;
  const dot = name.lastIndexOf('.');
  let stem = dot > 0 ? name.slice(0, dot) : name;
  let ext = dot > 0 ? name.slice(dot) : '';
  if (ext.length > 16) {
    stem = name;
    ext = '';
  }
  let chars = [...stem];
  if (chars.length > UPLOAD_NAME_MAX) chars = chars.slice(0, UPLOAD_NAME_MAX);
  while (chars.length > 1 && utf8Length(chars.join('') + ext) > NAME_MAX_BYTES) chars.pop();
  stem = chars.join('').trimEnd() || 'file';
  return `${stem}${ext}`;
}

/**
 * 同名檔案已存在時的下一個候選名稱：`報告.pdf` → `報告-2.pdf` → `報告-3.pdf`。
 * n 從 2 開始。
 */
export function numberedUploadName(name: string, n: number): string {
  const dot = name.lastIndexOf('.');
  return dot > 0 ? `${name.slice(0, dot)}-${n}${name.slice(dot)}` : `${name}-${n}`;
}

/**
 * 貼進終端機的文字：每個路徑一段、用空白隔開，最後多一個空白（接著打字不會黏在路徑上）。
 * 只有安全字元的路徑原樣；其他用單引號包起來（Claude Code 2.1.337 實測：原樣、反斜線跳脫空白、
 * 單引號三種寫法的圖片路徑都會變成 `[Image #N]`）。檔名已清掉單引號，但資料夾路徑可能有，照 POSIX 寫法跳脫。
 */
export function uploadPasteText(paths: readonly string[]): string {
  const quoted = paths.map((path) =>
    /^[\w@%+=:,./\\-]+$/.test(path) ? path : `'${path.replace(/'/g, `'\\''`)}'`,
  );
  return quoted.length > 0 ? `${quoted.join(' ')} ` : '';
}
