import { describe, expect, it } from 'vitest';
import { moduleScripts, newerBundle } from './newVersionModel';

const page = (src: string) =>
  `<!doctype html><head><script src="/boot-check.js"></script>
   <script type="module" crossorigin src="${src}"></script></head>`;

describe('新版提示（CONTRACTS §34）', () => {
  it('只抓 module script', () => {
    expect(moduleScripts(page('/assets/index-aaa.js'))).toEqual(['/assets/index-aaa.js']);
  });
  it('hub 的首頁換了主程式才算新版', () => {
    expect(newerBundle(['/assets/index-aaa.js'], page('/assets/index-bbb.js'))).toBe(
      '/assets/index-bbb.js',
    );
    expect(newerBundle(['/assets/index-aaa.js'], page('/assets/index-aaa.js'))).toBeNull();
  });
  it('開發模式多一個 /@vite/client：主程式還在就不算', () => {
    expect(newerBundle(['/@vite/client', '/src/main.tsx'], page('/src/main.tsx'))).toBeNull();
  });
  it('讀不到自己的、問不到、或回應不是首頁，都不算', () => {
    expect(newerBundle([], page('/assets/index-bbb.js'))).toBeNull();
    expect(newerBundle(['/assets/index-aaa.js'], null)).toBeNull();
    expect(newerBundle(['/assets/index-aaa.js'], '{"error":"down"}')).toBeNull();
  });
});
