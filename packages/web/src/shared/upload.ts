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
import { dialogBlock } from '../canvas/dialogBlock';
import type { BoardBackend } from './backend';
import { translate, useLocale } from './i18n';
import { useBoard } from './store';

export interface UploadNote {
  text: string;
  busy: boolean;
  failed: boolean;
  /**
   * 傳好了但還沒貼的路徑文字：傳的時候跳出了原生對話框（路徑貼進去會被當成選項），
   * 等使用者處理完自己按「貼上路徑」。有這個時訊息不會自動消失。
   */
  pending?: string;
  /** 同一個 session 的新訊息蓋掉舊的；用來判斷計時器該不該清。 */
  seq: number;
}

/** 每個 session 最新的上傳訊息（輸入框旁顯示）。 */
export const useUploadNotes = create<{ notes: Record<string, UploadNote> }>(() => ({ notes: {} }));

const NOTE_MS = 6_000;
let noteSeq = 0;

function note(
  sessionId: string,
  text: string,
  options: { busy?: boolean; failed?: boolean; pending?: string } = {},
): void {
  const seq = ++noteSeq;
  const { busy = false, failed = false, pending } = options;
  useUploadNotes.setState((s) => ({
    notes: {
      ...s.notes,
      [sessionId]: { text, busy, failed, seq, ...(pending ? { pending } : {}) },
    },
  }));
  if (busy || pending) return;
  setTimeout(() => clearNote(sessionId, seq), NOTE_MS);
}

/** 清掉這個 session 的訊息（seq 給了就只在還是那一則時清）。 */
export function clearNote(sessionId: string, seq?: number): void {
  useUploadNotes.setState((s) => {
    if (!s.notes[sessionId] || (seq !== undefined && s.notes[sessionId].seq !== seq)) return s;
    const rest = { ...s.notes };
    delete rest[sessionId];
    return { notes: rest };
  });
}

const t = (key: string, vars?: Record<string, string | number>) =>
  translate(useLocale.getState().locale, key, vars);

export { bracketedPaste } from './paste';

function filesIn(data: DataTransfer): File[] {
  const files = [...data.files];
  if (files.length > 0) return files;
  // 有些瀏覽器的截圖只放在 items 裡。
  return [...data.items]
    .filter((item) => item.kind === 'file')
    .map((item) => item.getAsFile())
    .filter((file): file is File => file !== null);
}

/** 拖放帶的檔案。 */
export function filesFrom(data: DataTransfer | null): File[] {
  return data ? filesIn(data) : [];
}

/**
 * 貼上時要當成「傳檔案」的檔案。剪貼簿同時有文字時（從 Excel、Word、網頁複製表格，Chrome 會另外附一張預覽圖）
 * 照常當文字貼，不傳圖；只有文字剛好就是檔名（從 Finder 複製檔案）才當成檔案。截圖沒有文字，一律傳。
 */
export function pastedFiles(data: DataTransfer | null): File[] {
  if (!data) return [];
  const files = filesIn(data);
  if (files.length === 0) return [];
  const text = data.getData('text/plain').trim();
  if (!text) return files;
  const names = new Set(files.map((file) => file.name));
  const lines = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  return lines.every((line) => names.has(line)) ? files : [];
}

/** 拖進來的東西有沒有檔案（dragover 時只看得到種類，看不到檔案本身）。 */
export function hasFiles(data: DataTransfer | null): boolean {
  return data !== null && [...data.types].includes('Files');
}

/** 這個 session 現在有沒有原生對話框在等決定（路徑貼進去會被當成選項）。 */
function dialogOpen(sessionId: string): boolean {
  const { sessions, approvals } = useBoard.getState();
  const session = sessions.find((s) => s.id === sessionId);
  return session !== undefined && dialogBlock(session, approvals) !== null;
}

/** 使用者按「貼上路徑」：對話框還在就不貼（訊息留著），否則貼上並清掉訊息。回傳有沒有貼。 */
export function pastePending(sessionId: string, paste: (text: string) => void): boolean {
  const pending = useUploadNotes.getState().notes[sessionId]?.pending;
  if (!pending || dialogOpen(sessionId)) return false;
  paste(pending);
  clearNote(sessionId);
  return true;
}

const inFlight = new Set<string>();

/**
 * 一個一個傳，全部傳完（含部分失敗）把成功的路徑一次貼上。回傳傳好的路徑。
 * 同一個 session 上一批還沒傳完時不接新的（避免兩批路徑交錯貼進去）。
 * 貼之前再看一次有沒有對話框：大檔要傳好一陣子，這段時間可能跳出權限選單，路徑貼進去會被當成選項。
 */
export async function uploadAndPaste(
  backend: Pick<BoardBackend, 'uploadFile'>,
  sessionId: string,
  files: readonly File[],
  paste: (text: string) => void,
): Promise<string[]> {
  if (files.length === 0) return [];
  if (inFlight.has(sessionId)) {
    note(sessionId, t('canvas.upload.stillBusy'), { busy: true });
    return [];
  }
  if (files.length > UPLOAD_MAX_FILES) {
    note(sessionId, t('canvas.upload.tooMany', { max: UPLOAD_MAX_FILES }), { failed: true });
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
    if (sendable.length > 0)
      note(sessionId, t('canvas.upload.busy', { n: sendable.length }), { busy: true });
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
  const failed = problems.length > 0;
  if (paths.length > 0 && dialogOpen(sessionId)) {
    note(sessionId, [t('canvas.upload.held', { n: paths.length }), ...problems].join(' · '), {
      failed,
      pending: uploadPasteText(paths),
    });
    return paths;
  }
  if (paths.length > 0) paste(uploadPasteText(paths));
  const done = paths.length > 0 ? [t('canvas.upload.done', { n: paths.length })] : [];
  note(sessionId, [...done, ...problems].join(' · '), { failed });
  return paths;
}
