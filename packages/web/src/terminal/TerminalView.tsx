import { useEffect, useRef, type CSSProperties } from 'react';
import { useBoard } from '../shared/store';
import type { TerminalViewProps } from '../shared/terminal-contract';
import { uploadAndPaste } from '../shared/upload';
import { TerminalController } from './controller';

const containerStyle: CSSProperties = {
  width: '100%',
  height: '100%',
  overflow: 'hidden',
  background: 'var(--term-bg)',
};

/** 原生 CLI 的畫面，外框之內不疊任何東西。尺寸由父層決定，父層要有明確高度。 */
export function TerminalView({
  sessionId,
  stream,
  visible = true,
  autoFocus = false,
  className,
  onSizeOwnerChange,
  scrollback,
  webgl,
}: TerminalViewProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const controllerRef = useRef<TerminalController | null>(null);
  // callback 換了不重建終端機，用 ref 拿最新的。
  const onSizeOwnerRef = useRef(onSizeOwnerChange);
  onSizeOwnerRef.current = onSizeOwnerChange;
  const backend = useBoard((s) => s.backend);
  const backendRef = useRef(backend);
  backendRef.current = backend;

  useEffect(() => {
    const controller = new TerminalController(
      containerRef.current!,
      sessionId,
      stream,
      visible,
      (owner) => onSizeOwnerRef.current?.(owner),
      {
        scrollback,
        webgl,
        // 拖進來或貼上的檔案：傳到 agent 那台機器，再把路徑貼進這個終端機（§29）。
        onFiles: (files) =>
          void uploadAndPaste(backendRef.current, sessionId, files, (text) => {
            // 傳的時候換頁了（這個終端機已拆掉）：照樣貼進這個 session，不讓路徑不見、也不會貼到別的終端機。
            if (!controller.isDisposed) controller.pasteText(text);
            else backendRef.current.pasteToSession(sessionId, text);
          }),
      },
    );
    controllerRef.current = controller;
    return () => {
      controllerRef.current = null;
      controller.dispose();
      onSizeOwnerRef.current?.(null);
    };
    // visible、scrollback、webgl 只取建立當下的值，之後的變化由下面的 effect 處理，不重建終端機。
  }, [sessionId, stream]);

  useEffect(() => {
    controllerRef.current?.setVisible(visible);
  }, [visible]);

  useEffect(() => {
    if (scrollback !== undefined) controllerRef.current?.setScrollback(scrollback);
  }, [scrollback]);

  useEffect(() => {
    controllerRef.current?.setWebglPreferred(webgl ?? true);
  }, [webgl]);

  useEffect(() => {
    if (autoFocus && visible) controllerRef.current?.focus();
  }, [autoFocus, visible, sessionId, stream]);

  return (
    <div
      ref={containerRef}
      className={className}
      style={containerStyle}
      data-terminal-session={sessionId}
    />
  );
}
