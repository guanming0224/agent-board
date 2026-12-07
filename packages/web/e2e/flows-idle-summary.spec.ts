// 閒置提醒與一次封存（CONTRACTS §32）、每日／每週摘要（§33）：假後端（demo），不連外、不呼叫 LLM。
// demo 的 Nav tweaks（s-web）失聯 4 天、一直沒輸出，是預設 3 天的閒置示範；Write tests（s-tests）是登入重構的隊長。
import { expect, test, type Page } from './flows-fixture';

const DAY = 24 * 60 * 60_000;

async function open(page: Page, route: string) {
  await page.goto('about:blank');
  await page.goto(`/?demo=1${route}`);
}

/** 有給 AB_SHOTS_DIR 時順便截圖（給人看畫面用，平常不截）。 */
async function shot(page: Page, name: string) {
  const dir = process.env.AB_SHOTS_DIR;
  if (dir) await page.screenshot({ path: `${dir}/${name}.png` });
}

async function patch(page: Page, code: string) {
  await page.evaluate(async (body) => {
    const path = '/src/shared/store.ts';
    const { useBoard } = await import(/* @vite-ignore */ path);
    new Function('backend', body)(useBoard.getState().backend);
  }, code);
}

/** 讓隊長 s-tests 也閒置（等你回覆、5 天沒動靜）。 */
const idleLead = (page: Page) =>
  patch(
    page,
    `const at = new Date(Date.now() - ${5.5 * DAY}).toISOString();
     backend.patchSession('s-tests', { status: 'waiting_input', lastOutputAt: at, statusSince: at });`,
  );

test.beforeEach(async ({ page }) => {
  // 摘要的「今天」從當地 0:00 算，demo 的 session 是 90 分鐘前開的、等你決定有一筆是 3 小時前：
  // 半夜跑會跨日。把瀏覽器的時鐘固定在今天下午 2 點（計時器照常跑），數字才穩定。
  const afternoon = new Date();
  afternoon.setHours(14, 0, 0, 0);
  await page.clock.setFixedTime(afternoon);
  await page.route('**/*', (route) => {
    const url = new URL(route.request().url());
    if (url.hostname === '127.0.0.1' || !url.protocol.startsWith('http')) return route.continue();
    return route.abort();
  });
});

test.describe('閒置提醒（桌面）', () => {
  test.use({ locale: 'zh-TW', viewport: { width: 1440, height: 900 } });

  test('收件匣「等你處理」底部摺疊；隊長不能勾；確認框寫可還原；封存後從畫布移走', async ({
    page,
  }) => {
    await open(page, '#/inbox');
    const section = page.getByTestId('idle-section');
    await expect(section).toBeVisible();
    await expect(section.getByTestId('idle-toggle')).toContainText('閒置 3 天以上');
    await expect(section.getByTestId('idle-count')).toHaveText('1');
    // 預設收起。
    await expect(section.getByTestId('idle-row-s-web')).toHaveCount(0);
    await expect(section.getByTestId('idle-toggle')).toHaveAttribute('aria-expanded', 'false');

    await idleLead(page);
    await expect(section.getByTestId('idle-count')).toHaveText('2');
    await section.getByTestId('idle-toggle').click();
    // 閒最久的排前面：隊長 5 天、Nav tweaks 4 天。
    const rows = section.locator('.idle-row');
    await expect(rows).toHaveCount(2);
    await expect(rows.nth(0)).toContainText('Write tests');
    await expect(rows.nth(0)).toContainText('閒置 5 天');
    await expect(rows.nth(0)).toContainText('團隊隊長');
    await expect(section.getByTestId('idle-pick-s-tests')).toBeDisabled();
    await expect(rows.nth(1)).toContainText('Nav tweaks');
    await expect(rows.nth(1)).toContainText('閒置 4 天');
    await section.getByTestId('idle-archive').scrollIntoViewIfNeeded();
    await shot(page, 'desktop-inbox-idle');

    // 全選只選得到不是隊長的。
    const archive = section.getByTestId('idle-archive');
    await expect(archive).toBeDisabled();
    await section.getByTestId('idle-select-all').click();
    await expect(section.getByTestId('idle-pick-s-web')).toBeChecked();
    await expect(section.getByTestId('idle-pick-s-tests')).not.toBeChecked();
    await expect(archive).toHaveText('封存選取的（1）');
    // 按鈕尺寸：桌面精簡 32。
    expect((await archive.boundingBox())!.height).toBeGreaterThanOrEqual(31.5);

    await archive.click();
    const dialog = page.getByTestId('idle-confirm');
    await expect(dialog).toContainText('封存 1 個閒置的 session？');
    await expect(dialog).toContainText('封存可以還原');
    await expect(dialog).toContainText('設定 → 封存');
    await shot(page, 'desktop-idle-confirm');
    // 先取消：什麼都沒動。
    await dialog.getByRole('button', { name: '取消' }).click();
    await expect(dialog).toHaveCount(0);
    await expect(page.locator('.react-flow__node[data-id="s-web"]')).toHaveCount(1);

    await archive.click();
    await page.getByTestId('idle-confirm-do').click();
    await expect(section.getByTestId('idle-done')).toContainText('已封存 1 個');
    await expect(section.getByTestId('idle-done').getByRole('link')).toHaveAttribute(
      'href',
      '#/settings/archived',
    );
    await expect(page.locator('.react-flow__node[data-id="s-web"]')).toHaveCount(0);
    await expect(section.getByTestId('idle-count')).toHaveText('1');
  });

  test('封存沒成功的會列名稱、保留勾選，按「重試」再送一次', async ({ page }) => {
    await open(page, '#/inbox');
    // 第一次封存 s-web 時讓假後端丟錯，之後恢復正常。
    await patch(
      page,
      `const original = backend.updateSession.bind(backend);
       let failOnce = true;
       backend.updateSession = async (id, patch) => {
         if (id === 's-web' && patch.archived && failOnce) {
           failOnce = false;
           throw new Error('hub 暫時連不上');
         }
         return original(id, patch);
       };`,
    );
    const section = page.getByTestId('idle-section');
    await section.getByTestId('idle-toggle').click();
    await section.getByTestId('idle-select-all').click();
    await section.getByTestId('idle-archive').click();
    await page.getByTestId('idle-confirm-do').click();
    await expect(section).toContainText('1 個沒封存成功（Nav tweaks）');
    await expect(section.getByTestId('idle-pick-s-web')).toBeChecked();
    const retry = section.getByTestId('idle-retry');
    await expect(retry).toHaveText('重試沒成功的 1 個');
    await retry.click();
    await expect(section.getByTestId('idle-done')).toContainText('已封存 1 個');
    await expect(section.getByTestId('idle-retry')).toHaveCount(0);
    await expect(page.locator('.react-flow__node[data-id="s-web"]')).toHaveCount(0);
  });

  test('跟著收件匣選的分頁範圍；設定改天數後清單跟著變', async ({ page }) => {
    await open(page, '#/canvas');
    // 開第二個分頁：s-web 留在「主要」。
    await patch(page, `void backend.createZone('交易');`);
    await page.evaluate(() => (location.hash = '#/inbox'));
    const section = page.getByTestId('idle-section');
    await expect(section.getByTestId('idle-count')).toHaveText('1');
    const zoneBar = page.locator('.inbox-zones');
    await expect(zoneBar).toBeVisible();
    // 切到「交易」：沒有閒置的，整區不出現。
    await zoneBar.getByRole('button', { name: /交易/ }).click();
    await expect(section).toHaveCount(0);
    await page.getByTestId('inbox-zone-all').click();
    await expect(page.getByTestId('idle-count')).toHaveText('1');
    // 展開時看得到分頁名稱（兩個以上分頁）。
    await page.getByTestId('idle-toggle').click();
    await expect(page.getByTestId('idle-row-s-web')).toContainText('主要');

    // 設定：5 天以上才算 → Nav tweaks（4 天）不算了。
    await page.evaluate(() => (location.hash = '#/settings/stuck'));
    const field = page.getByTestId('settings-idle-days');
    await expect(field).toHaveValue('3');
    await field.fill('0');
    await expect(page.getByText('請填 1 到 90 的整數。')).toBeVisible();
    await field.fill('5');
    await page.getByRole('button', { name: '儲存設定' }).click();
    await expect(page.getByText('已儲存').first()).toBeVisible();
    await page.evaluate(() => (location.hash = '#/inbox'));
    await expect(page.getByTestId('triage')).toBeVisible();
    await expect(page.getByTestId('idle-section')).toHaveCount(0);
  });
});

test.describe('每日摘要（桌面）', () => {
  test.use({ locale: 'zh-TW', viewport: { width: 1440, height: 900 } });

  test('側欄打開 #/summary；今天／近 7 天；依分頁列數字、團隊完成的任務、卡住或錯誤、token', async ({
    page,
  }) => {
    await open(page, '#/canvas');
    // 側欄在桌面預設展開。
    if ((await page.getByTestId('sidebar').count()) === 0) {
      await page.getByTestId('side-toggle').click();
    }
    await page.getByTestId('summary-side-open').click();
    await expect(page).toHaveURL(/#\/summary$/);
    const panel = page.getByTestId('summary-page');
    await expect(panel).toBeVisible();
    await expect(page.getByTestId('summary-note')).toContainText('不呼叫任何模型');

    // 今天：demo 的 6 個 session 有 5 個是今天開的（Nav tweaks 5 天前）；等你決定＝目前 2 個＋3 小時前 1 個。
    await expect(page.getByTestId('summary-total-created')).toContainText('5');
    await expect(page.getByTestId('summary-total-decisions')).toContainText('3');
    await expect(page.getByTestId('summary-total-archived')).toContainText('0');
    const main = page.getByTestId('summary-zone-main');
    await expect(main).toContainText('主要');
    await expect(main.getByTestId('summary-team-team-demo-auth')).toContainText('登入重構');
    await expect(main.getByTestId('summary-team-team-demo-auth')).toContainText('1 個');
    await expect(main.getByTestId('summary-trouble-s-ml')).toContainText('卡住');
    await expect(main.getByTestId('summary-trouble-s-ml')).toContainText('現在仍是');
    await expect(main.getByTestId('summary-trouble-s-docs')).toContainText('錯誤');
    await expect(main.getByTestId('summary-tokens')).not.toContainText('…');
    await expect(main.getByTestId('summary-tokens')).not.toContainText('讀不到');
    await shot(page, 'desktop-summary-today');

    // 近 7 天：多了前幾天封存的 3 個、團隊多完成 1 個任務、已封存 session 的錯誤。
    await page.getByTestId('summary-range').getByRole('button', { name: '近 7 天' }).click();
    await expect(page.getByTestId('summary-total-archived')).toContainText('3');
    await expect(main.getByTestId('summary-team-team-demo-auth')).toContainText('2 個');
    await expect(main.getByTestId('summary-trouble-s-old-api')).toContainText('錯誤');
    await expect(page.getByTestId('summary-total-decisions')).toContainText('6');
    await shot(page, 'desktop-summary-week');

    // Esc 關掉。
    await page.keyboard.press('Escape');
    await expect(panel).toHaveCount(0);
  });

  test('收件匣「動態」頁也有入口', async ({ page }) => {
    await open(page, '#/inbox');
    await page.getByTestId('inbox-tab-activity').click();
    await page.getByTestId('inbox-summary-link').click();
    await expect(page.getByTestId('summary-page')).toBeVisible();
  });
});

test.describe('手機（390×844）', () => {
  test.use({ locale: 'zh-TW', viewport: { width: 390, height: 844 }, hasTouch: true });

  test('收件匣閒置區塊與觸控尺寸；頂部的「摘要」開全螢幕頁', async ({ page }) => {
    await open(page, '#/inbox');
    const section = page.getByTestId('idle-section');
    await expect(section).toBeVisible();
    const toggle = section.getByTestId('idle-toggle');
    expect((await toggle.boundingBox())!.height).toBeGreaterThanOrEqual(43.5);
    await toggle.click();
    await section.getByTestId('idle-select-all').click();
    const archive = section.getByTestId('idle-archive');
    expect((await archive.boundingBox())!.height).toBeGreaterThanOrEqual(43.5);
    await archive.scrollIntoViewIfNeeded();
    await shot(page, 'phone-inbox-idle');
    // 頁面不橫向捲動。
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= document.documentElement.clientWidth,
      ),
    ).toBe(true);

    const entry = page.getByTestId('inbox-summary');
    expect((await entry.boundingBox())!.height).toBeGreaterThanOrEqual(43.5);
    await entry.click();
    await expect(page.getByTestId('phone-summary')).toBeVisible();
    await expect(page.getByTestId('summary-zone-main')).toBeVisible();
    await shot(page, 'phone-summary');
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= document.documentElement.clientWidth,
      ),
    ).toBe(true);
  });
});

test.describe('英文', () => {
  test.use({ locale: 'en-US', viewport: { width: 1440, height: 900 } });

  test('字串有英文', async ({ page }) => {
    await open(page, '#/inbox');
    await expect(page.getByTestId('idle-toggle')).toContainText('Idle 3+ days');
    await page.evaluate(() => (location.hash = '#/summary'));
    await expect(page.getByTestId('summary-page')).toContainText('Daily summary');
    await expect(page.getByTestId('summary-total')).toContainText('Needed you');
  });
});
