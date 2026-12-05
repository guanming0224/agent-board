import {
  useEffect,
  useId,
  useRef,
  useState,
  type ClipboardEvent,
  type DragEvent,
  type KeyboardEvent,
  type RefObject,
} from 'react';
import type { Session } from '@agent-board/protocol';
import { useT } from '../shared/i18n';
import { useBoard } from '../shared/store';
import {
  filesFrom,
  hasFiles,
  pastedFiles,
  pastePending,
  uploadAndPaste,
  useUploadNotes,
} from '../shared/upload';
import { errorText } from '../views';
import { dialogBlock } from './dialogBlock';

export function CommandInput({
  session,
  inputRef,
}: {
  session: Session;
  inputRef?: RefObject<HTMLInputElement | null>;
}) {
  const t = useT();
  const backend = useBoard((s) => s.backend);
  const connected = useBoard((s) => s.connected);
  // 原生對話框在等決定：這裡打的字會被當成選項，改指向核准按鈕（xterm 裡照原生操作）。
  const block = useBoard((s) => dialogBlock(session, s.approvals));
  const upload = useUploadNotes((s) => s.notes[session.id]);
  const hintId = useId();
  const fileRef = useRef<HTMLInputElement>(null);
  const [text, setText] = useState('');
  const [msg, setMsg] = useState('');

  useEffect(() => {
    if (!msg) return;
    const timer = setTimeout(() => setMsg(''), 3000);
    return () => clearTimeout(timer);
  }, [msg]);

  const send = () => {
    const prompt = text.trim();
    if (!prompt) return;
    // 打字時還在等輸入、按 Enter 前對話框剛跳出來：不送，字留著。
    if (block) {
      setMsg(t('canvas.cmd.blockedSend'));
      return;
    }
    try {
      backend.sendPrompt(session.id, prompt);
      setText('');
      setMsg(t('canvas.cmd.sent'));
    } catch (e) {
      setMsg(t('canvas.cmd.failed', { detail: errorText(e) }));
    }
  };

  /**
   * 傳檔案（§29）：跟拖進終端機一樣，路徑貼進 session 的輸入列（不按 Enter）；圖片會變成 [Image #N]。
   * 接著在這裡打問題送出，就會跟檔案一起送。對話框在等決定時不貼（會被當成選項）。
   */
  const sendFiles = (files: File[]) => {
    if (files.length === 0) return;
    if (block) {
      setMsg(t('canvas.upload.blocked'));
      return;
    }
    void uploadAndPaste(backend, session.id, files, (pasted) =>
      backend.pasteToSession(session.id, pasted),
    );
  };

  // 中文輸入法選字時按的 Enter 不算送出。
  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key !== 'Enter' || e.nativeEvent.isComposing || e.keyCode === 229) return;
    e.preventDefault();
    send();
  };

  // 在輸入框貼上截圖、把檔案拖到輸入框：一樣傳檔案。有文字（從 Excel／網頁複製）照常貼進輸入框。
  const onPaste = (e: ClipboardEvent<HTMLInputElement>) => {
    const files = pastedFiles(e.clipboardData);
    if (files.length === 0) return;
    e.preventDefault();
    sendFiles(files);
  };
  const onDragOver = (e: DragEvent<HTMLElement>) => {
    if (!hasFiles(e.dataTransfer)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
  };
  const onDrop = (e: DragEvent<HTMLElement>) => {
    const files = filesFrom(e.dataTransfer);
    if (files.length === 0) return;
    e.preventDefault();
    e.stopPropagation();
    sendFiles(files);
  };

  const disabled = !connected || block !== null;
  const status = upload?.text || msg;

  return (
    <div
      className={`cmd-row nodrag${block ? ' blocked' : ''}`}
      onDragOver={onDragOver}
      onDrop={onDrop}
    >
      <button
        type="button"
        className="sm cmd-attach"
        disabled={disabled || upload?.busy === true}
        aria-label={t('canvas.upload.aria', { name: session.name })}
        title={t('canvas.upload.title')}
        data-testid={`upload-${session.id}`}
        onClick={() => fileRef.current?.click()}
      >
        📎
      </button>
      <input
        ref={fileRef}
        type="file"
        multiple
        hidden
        data-testid={`upload-input-${session.id}`}
        onChange={(e) => {
          const files = [...(e.target.files ?? [])];
          // 清掉才選得了同一個檔案第二次。
          e.target.value = '';
          sendFiles(files);
        }}
      />
      <input
        ref={inputRef}
        className="cmd sm"
        value={text}
        disabled={disabled}
        placeholder={t(block ? 'canvas.cmd.blocked' : 'canvas.cmd.placeholder')}
        title={block ? t(`canvas.cmd.hint.${block}`) : undefined}
        aria-label={t('canvas.cmd.aria', { name: session.name })}
        aria-describedby={block ? hintId : undefined}
        data-blocked={block ?? undefined}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={onKeyDown}
        onPaste={onPaste}
      />
      {status && (
        <span
          className={`msg${upload ? ' upload-note' : ''}${upload?.failed ? ' failed' : ''}`}
          role="status"
          data-testid={upload ? `upload-note-${session.id}` : undefined}
        >
          {status}
        </span>
      )}
      {upload?.pending && (
        // 傳的時候跳出了對話框，路徑先沒貼：處理完再按（對話框還在就停用）。
        <button
          type="button"
          className="sm"
          disabled={!connected || block !== null}
          data-testid={`upload-paste-${session.id}`}
          onClick={() =>
            pastePending(session.id, (pasted) => backend.pasteToSession(session.id, pasted))
          }
        >
          {t('canvas.upload.pastePending')}
        </button>
      )}
      {block && (
        <p id={hintId} className="cmd-hint">
          {t(`canvas.cmd.hint.${block}`)}
        </p>
      )}
    </div>
  );
}
