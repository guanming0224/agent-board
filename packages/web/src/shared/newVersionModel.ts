// 新版提示的判斷（CONTRACTS §34），獨立出來給單元測試用。

/** index.html 裡的 module script（打包後是 `/assets/index-<內容雜湊>.js`，開發模式是 `/src/main.tsx`）。 */
export function moduleScripts(html: string): string[] {
  const out: string[] = [];
  for (const match of html.matchAll(/<script\b[^>]*>/gi)) {
    const tag = match[0];
    if (!/\btype\s*=\s*["']module["']/i.test(tag)) continue;
    const src = /\bsrc\s*=\s*["']([^"']+)["']/i.exec(tag)?.[1];
    if (src) out.push(src);
  }
  return out;
}

/**
 * 這頁載入的 module script（ownSrcs，開發模式會多一個 `/@vite/client`）都不在 hub 現在的 index.html 裡
 * → 有新版，回傳新的主程式路徑；否則 null。讀不到自己的、或 index.html 裡找不到 module script（回應不是首頁）都不算。
 */
export function newerBundle(ownSrcs: readonly string[], html: string | null): string | null {
  if (ownSrcs.length === 0 || html === null) return null;
  const scripts = moduleScripts(html);
  if (scripts.length === 0 || scripts.some((src) => ownSrcs.includes(src))) return null;
  return scripts[0]!;
}
