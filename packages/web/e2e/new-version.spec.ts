// 新版提示（CONTRACTS §34）：hub 的 buildId 和開頁時不同就提示重新載入。用 page.route 假裝 hub 換版。
// 跑法：corepack pnpm exec playwright test -c e2e/canvas.config.ts e2e/new-version.spec.ts（canvas.config 的 testMatch 有含）
import { expect, test, type Page } from '@playwright/test';

test.use({ locale: 'zh-TW' });

async function serveBuild(page: Page, build: { version: string; buildId: string }) {
  await page.unroute('**/api/health');
  await page.route('**/api/health', (route) =>
    route.fulfill({ json: { ok: true, protocolVersion: 1, ...build } }),
  );
}

async function becomeVisible(page: Page) {
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
}

test('hub 換版後提示重新載入；稍後＝同一版不再出現，再換一版才出現', async ({ page }) => {
  await serveBuild(page, { version: '0.1.19', buildId: 'old' });
  await page.goto('/#/canvas');
  await expect(page.getByTestId('zoom-level')).toBeVisible();
  await becomeVisible(page);
  await expect(page.getByTestId('new-version')).toHaveCount(0);

  await serveBuild(page, { version: '0.1.20', buildId: 'new' });
  await becomeVisible(page);
  const bar = page.getByTestId('new-version');
  await expect(bar).toBeVisible();
  await expect(bar).toContainText('有新版 0.1.20');

  await page.getByTestId('new-version-later').click();
  await expect(bar).toHaveCount(0);
  await becomeVisible(page);
  await expect(bar).toHaveCount(0);

  await serveBuild(page, { version: '0.1.21', buildId: 'newer' });
  await becomeVisible(page);
  await expect(bar).toContainText('0.1.21');

  // 重新載入：拿到的是新頁，hub 的 buildId 就是開頁時的，不再提示。
  await page.getByTestId('new-version-reload').click();
  await page.waitForLoadState('load');
  await expect(page.getByTestId('zoom-level')).toBeVisible();
  await becomeVisible(page);
  await expect(page.getByTestId('new-version')).toHaveCount(0);
});

test('問不到 hub（demo 的開發伺服器）就什麼都不提示', async ({ page }) => {
  await page.goto('/#/canvas');
  await expect(page.getByTestId('zoom-level')).toBeVisible();
  await becomeVisible(page);
  await expect(page.getByTestId('new-version')).toHaveCount(0);
});

test('展開頁也看得到', async ({ page }) => {
  await serveBuild(page, { version: '0.1.19', buildId: 'old' });
  await page.goto('/#/terminal/s-auth');
  await expect(page.getByTestId('full-back')).toBeVisible();
  await serveBuild(page, { version: '0.1.20', buildId: 'new' });
  await becomeVisible(page);
  await expect(page.getByTestId('new-version')).toBeVisible();
});
