// 傳檔案（§29）貼路徑用。獨立一個檔：hubBackend 要用，而 upload.ts 會 import store（store 又 import hubBackend）。

/**
 * 貼上的位元組：有 bracketed paste（Claude Code、Codex 都會開）就包起來，CLI 才會當成「貼上」而不是一個字一個字打
 * （圖片路徑要當成貼上才會變 [Image #N]）。xterm 的終端機看自己的模式；這個給沒有 xterm 的地方用。
 */
export function bracketedPaste(text: string): string {
  return `\x1b[200~${text}\x1b[201~`;
}
