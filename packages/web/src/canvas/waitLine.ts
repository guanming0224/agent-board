// 展開頁清單每一項的一行說明（§31.1，GM 2026-12-06）：不用點進去就知道它在等你什麼、或最後在做什麼。
// 純函式，不碰 store（單元測試用）。遮蔽由呼叫端做（useMaskText）。
import type { Approval, Session } from '@agent-board/protocol';
import { summarizeTool } from '../flows/toolView';

export type WaitLine =
  | { kind: 'tool'; tool: string; text: string }
  | { kind: 'plan'; text: string }
  | { kind: 'question'; text: string }
  | { kind: 'text'; text: string };

const firstLine = (text: string | null | undefined): string | null => {
  if (!text) return null;
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (line) return line;
  }
  return null;
};

/** 最後一行有字的輸出。 */
function lastLine(lines: readonly string[]): string | null {
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]?.trim();
    if (line) return line;
  }
  return null;
}

function questionText(approval: Approval): string | null {
  const raw = approval.toolInput?.['questions'];
  if (Array.isArray(raw)) {
    for (const q of raw) {
      const question = (q as { question?: unknown } | null)?.question;
      if (typeof question === 'string' && question.trim()) return firstLine(question);
    }
  }
  return firstLine(approval.message);
}

/**
 * 有等你決定的請求就說請求的內容（工具＋指令／檔案、提問的第一題、計畫第一行）；
 * 錯誤、卡住用狀態說明；其他用最後一行輸出。什麼都沒有就 null（不畫這一行）。
 */
export function waitLine(
  session: Pick<Session, 'status' | 'statusDetail' | 'lastLines'>,
  approval: Approval | undefined,
): WaitLine | null {
  if (approval) {
    if (approval.kind === 'question') {
      const text = questionText(approval);
      if (text) return { kind: 'question', text };
    } else if (approval.kind === 'plan') {
      const plan = approval.toolInput?.['plan'];
      const text = firstLine(typeof plan === 'string' ? plan : approval.message);
      if (text) return { kind: 'plan', text };
    } else {
      const view = summarizeTool(approval.toolName, approval.toolInput);
      const text =
        view.kind === 'command'
          ? firstLine(view.text)
          : view.kind === 'diff'
            ? view.file
            : firstLine(approval.message);
      if (approval.toolName) return { kind: 'tool', tool: approval.toolName, text: text ?? '' };
      if (text) return { kind: 'text', text };
    }
  }
  if ((session.status === 'error' || session.status === 'stuck') && session.statusDetail) {
    const text = firstLine(session.statusDetail);
    if (text) return { kind: 'text', text };
  }
  const text = lastLine(session.lastLines);
  return text ? { kind: 'text', text } : null;
}
