// 傳檔案給 agent（CONTRACTS §29）：跟在 CLI 把檔案拖進終端機一樣——檔案先送到 agent 那台機器，
// 再把路徑「貼上」到終端機（不按 Enter）。圖片會變成 Claude Code 的 [Image #N]，其他檔案留路徑讓它讀。
// 拖進終端機、在終端機貼上截圖、按輸入框旁的 📎 三個入口都走這裡；結果顯示在那張卡的輸入框旁。
import { create } from 'zustand';
import {
  UPLOAD_MAX_BYTES,
  UPLOAD_MAX_FILES,
  uploadPasteText,
  type UploadResult,
} from '@agent-board/protocol';
import type { BoardBackend } from './backend';
import { translate, useLocale } from './i18n';

export interface UploadNote {
  text: string;
  busy: boolean;
  failed: boolean;
  /** 同一個 session 的新訊息蓋掉舊的；用來判斷計時器該不該清。 */
  seq: number;
}

/** 每個 session 最新的上傳訊息（輸入框旁顯示）。 */
export const useUploadNotes = create<{ notes: Record<string, UploadNote> }>(() => ({ notes: {} }));

const NOTE_MS = 6_000;
let noteSeq = 0;

function note(sessionId: string, text: string, busy = false, failed = false): void {
  const seq = ++noteSeq;
  useUploadNotes.setState((s) => ({
    notes: { ...s.notes, [sessionId]: { text, busy, failed, seq } },
  }));
  if (busy) return;
  setTimeout(() => {
    useUploadNotes.setState((s) => {
      if (s.notes[sessionId]?.seq !== seq) return s;
      const rest = { ...s.notes };
      delete rest[sessionId];
      return { notes: rest };
    });
  }, NOTE_MS);
}

const t = (key: string, vars?: Record<string, string | number>) =>
  translate(useLocale.getState().locale, key, vars);

/**
 * 貼上的位元組：有 bracketed paste（Claude Code、Codex 都會開）就包起來，CLI 才會當成「貼上」而不是一個字一個字打
 * （圖片路徑要當成貼上才會變 [Image #N]）。xterm 的 paste() 會自己看終端機的模式；這個給沒有 xterm 的地方用。
 */
export function bracketedPaste(text: string): string {
  return `\x1b[200~${text}\x1b[201~`;
}

/** 剪貼簿或拖放帶的檔案（瀏覽器截圖貼上時 name 常是 image.png）。 */
export function filesFrom(data: DataTransfer | null): File[] {
  if (!data) return [];
  const files = [...data.files];
  if (files.length > 0) return files;
  // 有些瀏覽器的截圖只放在 items 裡。
  return [...data.items]
    .filter((item) => item.kind === 'file')
    .map((item) => item.getAsFile())
    .filter((file): file is File => file !== null);
}

/** 拖進來的東西有沒有檔案（dragover 時只看得到種類，看不到檔案本身）。 */
export function hasFiles(data: DataTransfer | null): boolean {
  return data !== null && [...data.types].includes('Files');
}

const inFlight = new Set<string>();

/**
 * 一個一個傳，全部傳完（含部分失敗）把成功的路徑一次貼上。回傳貼上的路徑。
 * 同一個 session 上一批還沒傳完時不接新的（避免兩批路徑交錯貼進去）。
 */
export async function uploadAndPaste(
  backend: Pick<BoardBackend, 'uploadFile'>,
  sessionId: string,
  files: readonly File[],
  paste: (text: string) => void,
): Promise<string[]> {
  if (files.length === 0 || inFlight.has(sessionId)) return [];
  if (files.length > UPLOAD_MAX_FILES) {
    note(sessionId, t('canvas.upload.tooMany', { max: UPLOAD_MAX_FILES }), false, true);
    return [];
  }
  const maxMb = Math.round(UPLOAD_MAX_BYTES / 1024 / 1024);
  const tooLarge = files.filter((file) => file.size > UPLOAD_MAX_BYTES);
  const sendable = files.filter((file) => file.size <= UPLOAD_MAX_BYTES);
  const problems = tooLarge.map((file) =>
    t('canvas.upload.tooLarge', { name: file.name, max: maxMb }),
  );
  const paths: string[] = [];
  inFlight.add(sessionId);
  try {
    if (sendable.length > 0) note(sessionId, t('canvas.upload.busy', { n: sendable.length }), true);
    for (const file of sendable) {
      try {
        const result: UploadResult = await backend.uploadFile(sessionId, file);
        paths.push(result.path);
      } catch (error) {
        problems.push(
          t('canvas.upload.failed', {
            name: file.name || 'file',
            detail: error instanceof Error ? error.message : String(error),
          }),
        );
      }
    }
  } finally {
    inFlight.delete(sessionId);
  }
  if (paths.length > 0) paste(uploadPasteText(paths));
  const done = paths.length > 0 ? [t('canvas.upload.done', { n: paths.length })] : [];
  note(sessionId, [...done, ...problems].join(' · '), false, problems.length > 0);
  return paths;
}

/** 上傳中的 session（📎 按鈕停用用）。 */
export const uploadBusy = (sessionId: string) => inFlight.has(sessionId);
