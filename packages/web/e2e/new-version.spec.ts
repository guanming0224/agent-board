// 新版提示（CONTRACTS §34）：hub 現在的 /index.html 指向的主程式和這頁的不同就提示重新載入。
// 用 page.route 假裝 hub 換版（開發伺服器上這頁的主程式是 /src/main.tsx）。
// 跑法：corepack pnpm exec playwright test -c e2e/canvas.config.ts e2e/new-version.spec.ts（canvas.config 的 testMatch 有含）
import { expect, test, type Page } from '@playwright/test';

test.use({ locale: 'zh-TW' });

const SELF = '/src/main.tsx';
const html = (script: string) =>
  `<!doctype html><html><head><script src="/boot-check.js"></script>` +
  `<script type="module" crossorigin src="${script}"></script></head><body></body></html>`;

/** hub 現在的首頁指向 script；version 為 null＝/api/health 問不到。 */
async function serveBuild(page: Page, script: string, version: string | null) {
  await page.unroute('**/index.html');
  await page.unroute('**/api/health');
  await page.route('**/index.html', (route) =>
    route.fulfill({ contentType: 'text/html', body: html(script) }),
  );
  await page.route('**/api/health', (route) =>
    version === null
      ? route.fulfill({ status: 503, body: '' })
      : route.fulfill({ json: { ok: true, protocolVersion: 1, version, buildId: script } }),
  );
}

async function becomeVisible(page: Page) {
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
}

test('hub 換版後提示重新載入；稍後＝同一版不再出現，再換一版才出現', async ({ page }) => {
  await serveBuild(page, SELF, '0.1.19');
  await page.goto('/#/canvas');
  await expect(page.getByTestId('zoom-level')).toBeVisible();
  await becomeVisible(page);
  await expect(page.getByTestId('new-version')).toHaveCount(0);

  await serveBuild(page, '/assets/index-new.js', '0.1.20');
  await becomeVisible(page);
  const bar = page.getByTestId('new-version');
  await expect(bar).toBeVisible();
  await expect(bar).toContainText('有新版 0.1.20');

  await page.getByTestId('new-version-later').click();
  await expect(bar).toHaveCount(0);
  await becomeVisible(page);
  await expect(bar).toHaveCount(0);

  await serveBuild(page, '/assets/index-newer.js', '0.1.21');
  await becomeVisible(page);
  await expect(bar).toContainText('0.1.21');

  // 重新載入：拿到的是開發伺服器真正的首頁（主程式和這頁相同），不再提示。
  await serveBuild(page, SELF, '0.1.21');
  await page.getByTestId('new-version-reload').click();
  await page.waitForLoadState('load');
  await expect(page.getByTestId('zoom-level')).toBeVisible();
  await becomeVisible(page);
  await expect(page.getByTestId('new-version')).toHaveCount(0);
});

test('沒有攔截時（開發伺服器的首頁就是這頁）什麼都不提示', async ({ page }) => {
  await page.goto('/#/canvas');
  await expect(page.getByTestId('zoom-level')).toBeVisible();
  await becomeVisible(page);
  await expect(page.getByTestId('new-version')).toHaveCount(0);
});

test('開頁時連不到 hub、回來時已經換版：照樣提示（不靠開頁時記的版本）', async ({ page }) => {
  await page.route('**/index.html', (route) => route.fulfill({ status: 503, body: '' }));
  await page.route('**/api/health', (route) => route.fulfill({ status: 503, body: '' }));
  await page.goto('/#/canvas');
  await expect(page.getByTestId('zoom-level')).toBeVisible();
  await becomeVisible(page);
  await expect(page.getByTestId('new-version')).toHaveCount(0);
  await serveBuild(page, '/assets/index-new.js', null);
  await becomeVisible(page);
  // 問不到版本號：只寫「有新版」。
  await expect(page.getByTestId('new-version')).toContainText('有新版，重新載入才會用新版。');
});

test('展開頁也看得到', async ({ page }) => {
  await serveBuild(page, SELF, '0.1.19');
  await page.goto('/#/terminal/s-auth');
  await expect(page.getByTestId('full-back')).toBeVisible();
  await serveBuild(page, '/assets/index-new.js', '0.1.20');
  await becomeVisible(page);
  await expect(page.getByTestId('new-version')).toBeVisible();
});
