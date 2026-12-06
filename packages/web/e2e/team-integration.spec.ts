// 交接與請隊長拆解走完整條路：假 claude 真的收到 hub 送進 PTY 的內容。不連外、不呼叫 LLM。
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  expect,
  test as base,
  type APIRequestContext,
  type BrowserContext,
  type Page,
} from '@playwright/test';
import type { Machine, Review, Session, Team, TeamMember } from '@agent-board/protocol';

const PORT = 5197;
const HUB = `http://127.0.0.1:${PORT}`;
const DAEMON_DIR = resolve(import.meta.dirname, '../../daemon');
const FAKE_CLAUDE = resolve(import.meta.dirname, 'fixtures/fake-claude.mjs');
// Codex 第二輪：假 codex（互動模式＋`exec` 審查模式）。CODEX_HOME 放暫存資料夾，不碰 ~/.codex。
const FAKE_CODEX = resolve(import.meta.dirname, 'fixtures/fake-codex.mjs');
const TSX = resolve(DAEMON_DIR, '../../node_modules/.bin/tsx');
const PASSWORD = 'integration-password';

let shared: BrowserContext;
const test = base.extend({
  context: async ({}, use) => {
    await use(shared);
  },
  page: async ({ context }, use) => {
    const page = await context.newPage();
    await use(page);
    if (!page.isClosed()) await page.close();
  },
});

test.describe.configure({ mode: 'serial' });

let daemon: ChildProcess | undefined;
let daemonDir: string;
/** 測完要刪的暫存資料夾（§24 的非 git 資料夾，daemon 停掉後才刪）。 */
const cleanupDirs: string[] = [];
let codexHome: string;
let repo: string;
let machineId: string;
let lead: Session;
let worker: Session;
let plain: Session;
let teamId: string;
/** 「等隊長」測試的隊長與成員，下一則（送字被吃掉）接著用。 */
let awaitPair: { lead: string; member: string } | undefined;

function daemonEnv(): NodeJS.ProcessEnv {
  return {
    ...process.env,
    // 審查 S4：daemon 在 e2e 模式下拒絕用真的 ~/.codex；用量掃描、resume 檢查都只碰暫存資料夾。
    AGENT_BOARD_E2E: '1',
    AGENT_BOARD_HUB_URL: `ws://127.0.0.1:${PORT}`,
    AGENT_BOARD_DATA_DIR: daemonDir,
    AGENT_BOARD_CLAUDE_BIN: FAKE_CLAUDE,
    AGENT_BOARD_CODEX_BIN: FAKE_CODEX,
    CODEX_HOME: codexHome,
    AGENT_BOARD_MACHINE_NAME: 'team-e2e-machine',
  };
}

const getSession = async (request: APIRequestContext, id: string): Promise<Session> => {
  const sessions = (await (await request.get('/api/sessions')).json()) as Session[];
  const found = sessions.find((s) => s.id === id);
  if (!found) throw new Error(`no session ${id}`);
  return found;
};

const expectStatus = (request: APIRequestContext, id: string, status: Session['status']) =>
  expect.poll(async () => (await getSession(request, id)).status, { timeout: 20_000 }).toBe(status);

async function createSession(
  page: Page,
  name: string,
  useWorktree: boolean,
  cwd = repo,
): Promise<Session> {
  const response = await page.request.post('/api/sessions', {
    data: {
      machineId,
      name,
      projectId: null,
      cwd,
      useWorktree,
      permissionMode: 'default',
      model: null,
      accountProfile: null,
      resumeClaudeSessionId: null,
      firstPrompt: null,
    },
  });
  expect(response.ok()).toBe(true);
  const session = (await response.json()) as Session;
  await expectStatus(page.request, session.id, 'waiting_input');
  return getSession(page.request, session.id);
}

async function readScreen(page: Page, sessionId: string): Promise<string> {
  return page.evaluate(
    (id) =>
      new Promise<string>((done, fail) => {
        const ws = new WebSocket(`ws://${location.host}/ws/client`);
        const timer = setTimeout(() => fail(new Error('no snapshot')), 10_000);
        ws.onopen = () => ws.send(JSON.stringify({ type: 'terminal.subscribe', sessionId: id }));
        ws.onmessage = (event) => {
          const message = JSON.parse(String(event.data)) as { type: string; data: string };
          if (message.type !== 'terminal.snapshot') return;
          clearTimeout(timer);
          ws.close();
          done(message.data);
        };
      }),
    sessionId,
  );
}

async function typeInto(page: Page, sessionId: string, text: string): Promise<void> {
  await page.evaluate(
    ({ id, data }) =>
      new Promise<void>((done) => {
        const ws = new WebSocket(`ws://${location.host}/ws/client`);
        ws.onopen = () => {
          ws.send(JSON.stringify({ type: 'terminal.input', sessionId: id, data }));
          setTimeout(() => {
            ws.close();
            done();
          }, 100);
        };
      }),
    { id: sessionId, data: `${text}\r` },
  );
}

const screenOf = (page: Page, id: string) =>
  expect.poll(async () => (await readScreen(page, id)).replace(/\s+/g, ' '), { timeout: 20_000 });

const auditOf = async (page: Page, action: string) => {
  const response = await page.request.get(`/api/audit?action=${action}`);
  expect(response.ok()).toBe(true);
  return (await response.json()) as { sessionId: string; detail: string }[];
};

test.beforeAll(async ({ browser }) => {
  shared = await browser.newContext({ baseURL: HUB, locale: 'zh-TW' });
  // P2 §2.3：工作台的區塊在團隊面板裡預設收合；這裡測的是區塊本身，先記成全部打開。
  await shared.addInitScript(() => {
    try {
      localStorage.setItem(
        'agent-board.team.folds',
        JSON.stringify(['members', 'add', 'phase', 'tasks', 'handoff', 'goal']),
      );
    } catch {
      // 沒有 localStorage 就照預設（收合）。
    }
  });
  chmodSync(FAKE_CLAUDE, 0o755);
  chmodSync(FAKE_CODEX, 0o755);
  daemonDir = mkdtempSync(join(tmpdir(), 'ab-team-e2e-daemon-'));
  codexHome = mkdtempSync(join(tmpdir(), 'ab-team-e2e-codex-'));
  repo = mkdtempSync(join(tmpdir(), 'ab-team-e2e-repo-'));
  execFileSync('git', ['init', '-q', '-b', 'main', repo]);
  execFileSync(
    'git',
    [
      '-c',
      'user.name=t',
      '-c',
      'user.email=t@example.invalid',
      'commit',
      '-q',
      '--allow-empty',
      '-m',
      'init',
    ],
    { cwd: repo },
  );
});

test.afterAll(async () => {
  await shared.close();
  const running = daemon;
  if (running && running.exitCode === null) {
    await new Promise((done) => {
      running.once('exit', done);
      running.kill('SIGTERM');
    });
  }
  for (const dir of cleanupDirs) rmSync(dir, { recursive: true, force: true });
});

/**
 * 新增團隊在桌面是浮動對話框（GM 2026-11-14，STYLE §5.2）：沒開就按「新增團隊」打開，回傳名稱欄。
 * 關掉只是藏起來（已填的內容留著），所以用「看不看得到」判斷要不要開。
 */
async function newTeamName(page: Page) {
  const dialog = page.getByTestId('new-team-dialog');
  if (!(await dialog.isVisible())) {
    await page.getByTestId('new-team-open').click();
    await expect(dialog).toBeVisible();
  }
  return dialog.getByLabel('團隊名稱');
}

test('建立管理員、配對、開好 session', async ({ page }) => {
  const setup = await page.request.post('/api/auth/setup', {
    data: { name: 'owner', password: PASSWORD, locale: 'zh-TW' },
  });
  expect(setup.ok()).toBe(true);
  const pairing = (await (await page.request.post('/api/machines/pairing-codes')).json()) as {
    code: string;
  };
  execFileSync(TSX, ['src/index.ts', 'pair', '--hub', HUB, '--code', pairing.code], {
    cwd: DAEMON_DIR,
    env: daemonEnv(),
    stdio: 'pipe',
  });
  daemon = spawn(process.execPath, ['--import', 'tsx', 'src/index.ts'], {
    cwd: DAEMON_DIR,
    env: daemonEnv(),
    stdio: 'ignore',
  });
  await expect
    .poll(
      async () => {
        const machines = (await (await page.request.get('/api/machines')).json()) as Machine[];
        machineId = machines.find((m) => m.online)?.id ?? '';
        return machineId !== '';
      },
      { timeout: 30_000 },
    )
    .toBe(true);
  lead = await createSession(page, 'lead-session', true);
  worker = await createSession(page, 'worker-session', true);
  plain = await createSession(page, 'plain-session', false);
  expect(lead.worktreePath).not.toBeNull();
  expect(worker.worktreePath).not.toBe(lead.worktreePath);
});

test('在工作台建立團隊與成員；同資料夾沒 worktree 的被擋', async ({ page }) => {
  await page.goto('/#/team');
  await (await newTeamName(page)).fill('整合團隊');
  await page.getByRole('button', { name: '建立團隊' }).click();
  await expect(page.getByRole('heading', { name: '整合團隊' })).toBeVisible();
  teamId = decodeURIComponent(new URL(page.url()).hash.split('/')[2]!);

  await page.getByLabel('選 session').selectOption({ label: 'lead-session' });
  await page.getByLabel('角色', { exact: true }).selectOption('lead');
  await page.getByRole('button', { name: '加入團隊' }).click();
  await expect(page.getByTestId(`member-${lead.id}`)).toBeVisible();

  await page.getByLabel('選 session').selectOption({ label: 'worker-session' });
  await page.getByLabel('角色', { exact: true }).selectOption('worker');
  await page.getByRole('button', { name: '加入團隊' }).click();
  await expect(page.getByTestId(`member-${worker.id}`)).toBeVisible();

  // 沒用 worktree 的 session 和成員的 worktree 是不同資料夾，可以加；再來一個同資料夾的就不行。
  await page.getByLabel('選 session').selectOption({ label: 'plain-session' });
  await page.getByRole('button', { name: '加入團隊' }).click();
  await expect(page.getByTestId(`member-${plain.id}`)).toBeVisible();
  const second = await createSession(page, 'plain-two', false);
  await expect(
    page.getByLabel('選 session').getByRole('option', { name: 'plain-two' }),
  ).toHaveCount(1);
  await page.getByLabel('選 session').selectOption({ label: 'plain-two' });
  await page.getByRole('button', { name: '加入團隊' }).click();
  await expect(page.getByTestId('worktree-conflict')).toContainText('plain-session');
  await expect(page.getByTestId(`member-${second.id}`)).toHaveCount(0);

  // 繞過前端也一樣被 hub 擋下；已是成員改角色不受影響
  const direct = await page.request.put(`/api/teams/${teamId}/members/${second.id}`, {
    data: { role: 'worker' },
  });
  expect(direct.status()).toBe(409);
  expect(((await direct.json()) as { code: string }).code).toBe('worktree_required');
  const roleChange = await page.request.put(`/api/teams/${teamId}/members/${plain.id}`, {
    data: { role: 'reviewer' },
  });
  expect(roleChange.ok()).toBe(true);

  // 重新整理後還在（真的存到 hub）
  await page.reload();
  await expect(page.getByTestId(`member-${lead.id}`)).toBeVisible();
});

test('請隊長拆解：提示真的送進隊長，回覆解析後放入待分配', async ({ page }) => {
  await page.goto(`/#/team/${teamId}`);
  await page.getByLabel('目標', { exact: true }).fill('Ship the login fix');
  await page
    .locator('section', { hasText: '目標與完成條件' })
    .getByRole('button', { name: '儲存' })
    .click();
  await expect(
    page.locator('section', { hasText: '目標與完成條件' }).getByRole('status'),
  ).toHaveText('已儲存');

  await page.getByRole('button', { name: '請隊長拆解' }).click();
  await expect(page.getByTestId('decompose-msg')).toHaveText(
    '放入待分配 2 項（已有的略過 0 項），依角色指派了 0 項。',
    {
      timeout: 20_000,
    },
  );
  await expect(page.getByTestId('column-todo').locator('.task')).toHaveCount(2);
  await screenOf(page, lead.id).toContain('GOT Break this team goal into tasks.');
  await screenOf(page, lead.id).toContain('Goal: Ship the login fix');

  // 未指派推不動：hub 也擋（409）
  const tasks = (await (await page.request.get(`/api/teams/${teamId}/tasks`)).json()) as {
    id: string;
  }[];
  const refused = await page.request.patch(`/api/tasks/${tasks[0]!.id}`, {
    data: { column: 'doing' },
  });
  expect(refused.status()).toBe(409);
  const card = page.locator('.task', { hasText: 'Integration task one' });
  await expect(card.getByRole('button', { name: '移到「進行中」' })).toBeDisabled();
  await card
    .getByLabel('「Integration task one」的負責人')
    .selectOption({ label: 'worker-session' });
  await card.getByRole('button', { name: '移到「進行中」' }).click();
  await expect(card).toHaveAttribute('data-column', 'doing');
});

test('完成時交接：關著不交接；回合結束不觸發；標記完成才送，只有摘要、檔案、分支', async ({
  page,
}) => {
  await page.goto(`/#/team/${teamId}`);
  await page.getByLabel('從', { exact: true }).selectOption({ label: 'lead-session' });
  await page.getByLabel('交給', { exact: true }).selectOption({ label: 'worker-session' });
  await page.getByRole('button', { name: '新增規則' }).click();
  const rule = page.locator('.rule', { hasText: 'lead-session → worker-session' });
  await expect(rule.getByRole('button', { name: /自動交接/ })).toHaveAttribute(
    'aria-pressed',
    'false',
  );
  await rule.getByRole('button', { name: /自動交接/ }).click();
  await expect(rule.getByRole('button', { name: /自動交接/ })).toHaveAttribute(
    'aria-pressed',
    'true',
  );

  // 真 daemon 從 PostToolUse 送 file.changed；Stop 只是回合結束，不交接。
  await expectStatus(page.request, lead.id, 'waiting_input');
  await typeInto(page, lead.id, 'edit-file /tmp/ab-team/login.ts');
  await screenOf(page, lead.id).toContain('GOT edit-file /tmp/ab-team/login.ts');
  await expectStatus(page.request, lead.id, 'waiting_input');
  await page.waitForTimeout(500);
  expect(await readScreen(page, worker.id)).not.toContain('[Handoff]');
  expect(await auditOf(page, 'handoff.fired')).toHaveLength(0);

  // 重新載入規則還在
  await page.reload();
  const member = page.getByTestId(`member-${lead.id}`);
  await expect(member.locator('.chip.cost')).toHaveText('◈ 耗額度');
  await member.getByRole('button', { name: '標記完成' }).click();

  await screenOf(page, worker.id).toContain(
    'GOT [Handoff] Summary: done: edit-file /tmp/ab-team/login.ts',
  );
  const screen = (await readScreen(page, worker.id)).replace(/\s+/g, ' ');
  expect(screen).toContain('Detected file edits: /tmp/ab-team/login.ts');
  expect(screen).toContain(`Branch: ${lead.branch}`);
  await expect(member.locator('.lamp')).toContainText('完成');

  const fired = await auditOf(page, 'handoff.fired');
  expect(fired).toHaveLength(1);
  expect(fired[0]!.sessionId).toBe(lead.id);
  expect(JSON.parse(fired[0]!.detail)).toMatchObject({
    trigger: 'on_done',
    toSessionId: worker.id,
  });
  const typed = await auditOf(page, 'terminal.input');
  expect(typed.some((a) => a.sessionId === worker.id && a.detail.startsWith('[Handoff]'))).toBe(
    true,
  );
  expect((await auditOf(page, 'handoff_rule.update')).length).toBeGreaterThanOrEqual(1);
});

test('A → B → A：回頭的那條被擋下，畫面看得到', async ({ page }) => {
  await page.goto(`/#/team/${teamId}`);
  const addFileRule = async (from: string, to: string) => {
    await page.getByLabel('從', { exact: true }).selectOption({ label: from });
    await page.getByLabel('交給', { exact: true }).selectOption({ label: to });
    await page.locator('.new-rule').getByLabel('觸發條件').selectOption('on_file');
    await page.getByRole('button', { name: '新增規則' }).click();
    const rule = page.locator('.rule', { hasText: `${from} → ${to}` });
    await rule.getByRole('button', { name: /自動交接/ }).click();
    await expect(rule.getByRole('button', { name: /自動交接/ })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
  };
  await addFileRule('worker-session', 'plain-session');
  await addFileRule('plain-session', 'worker-session');
  await expectStatus(page.request, worker.id, 'waiting_input');
  await expectStatus(page.request, plain.id, 'waiting_input');

  await typeInto(page, worker.id, 'edit-file /tmp/ab-team/round.ts');
  // 假 claude 收到交接後會改檔，所以 plain 的回合結束會想交接回 worker。
  await screenOf(page, plain.id).toContain('GOT [Handoff] Summary: done: edit-file');
  await expect
    .poll(async () => (await auditOf(page, 'handoff.blocked')).length, { timeout: 20_000 })
    .toBe(1);
  const blocked = await auditOf(page, 'handoff.blocked');
  expect(JSON.parse(blocked[0]!.detail)).toMatchObject({
    reason: 'loop',
    fromSessionId: plain.id,
    toSessionId: worker.id,
  });

  await page.reload();
  await expect(page.getByTestId('handoff-activity')).toContainText('會形成迴圈');

  // 畫布：團隊框與交接線來自 hub
  await page.goto('/#/canvas');
  await expect(page.locator('.team')).toContainText('團隊・整合團隊');
  await expect(page.getByTestId(`handoff-${lead.id}-${worker.id}`)).toHaveText('完成時交接');
});

test('畫布的交接動畫：真的交接時線在動、送達後目標卡有光圈；回頭的那條閃一下並寫原因', async ({
  page,
}) => {
  await page.goto('/#/canvas');
  const forward = page.getByTestId(`handoff-label-${worker.id}-${plain.id}`);
  const back = page.getByTestId(`handoff-label-${plain.id}-${worker.id}`);
  await expect(forward).toBeVisible();
  await expect(back).toBeVisible();
  await expectStatus(page.request, worker.id, 'waiting_input');
  await expectStatus(page.request, plain.id, 'waiting_input');

  // 事件走 hub 的 WebSocket（session.event），畫布不輪詢。
  await typeInto(page, worker.id, 'edit-file /tmp/ab-team/canvas.ts');
  await expect(page.getByTestId(`handoff-anim-${worker.id}-${plain.id}`)).toHaveClass(
    'edge-talk-flow',
    { timeout: 20_000 },
  );
  // fired（排入）之後 hub 真的打進 plain，寫 handoff.delivered：標籤變「已送達」、plain 亮一圈。
  await expect(forward).toHaveAttribute('data-talk', 'delivered', { timeout: 20_000 });
  await expect(forward).toContainText(/已送達 \d\d:\d\d/);
  await expect(page.getByTestId(`card-${plain.id}`)).toHaveAttribute('data-handoff', 'in');
  await forward.hover();
  await expect(page.getByTestId(`handoff-tip-${worker.id}-${plain.id}`)).toContainText(
    'worker-session → plain-session：done: edit-file /tmp/ab-team/canvas.ts',
  );

  // plain 改了檔，想交接回 worker：迴圈，被擋下。
  await expect(back).toHaveAttribute('data-talk', 'blocked', { timeout: 20_000 });
  await page.mouse.move(5, 5);
  await back.hover();
  await expect(page.getByTestId(`handoff-tip-${plain.id}-${worker.id}`)).toContainText(
    'plain-session → worker-session：擋下：會形成迴圈',
  );
});

test('全部暫停（真 hub）：按暫停→自動交接被擋下、另一個畫面 1 秒內同步、GM 手動輸入照送→全部繼續後才送達', async ({
  page,
  context,
}) => {
  await page.goto('/#/canvas');
  await expect(page.getByTestId('command-bar')).toBeVisible();
  await expect(page.getByTestId('resume-button')).toBeDisabled();
  // 另一個畫面（同一個帳號的另一個分頁）：只靠 WebSocket 的 board.pause 同步。
  const other = await context.newPage();
  await other.goto('/#/canvas');
  await expect(other.getByTestId('command-bar')).toBeVisible();
  await expectStatus(page.request, worker.id, 'waiting_input');
  await expectStatus(page.request, plain.id, 'waiting_input');

  await page.getByTestId('pause-button').click();
  await page.getByTestId('pause-finish-turn').click();
  await expect(page.getByTestId('pause-strip')).toContainText('已暫停（做完這輪就停）');
  await expect(page.getByTestId('pause-strip')).toContainText('・owner');
  await expect(other.getByTestId('pause-strip')).toContainText('已暫停（做完這輪就停）', {
    timeout: 1000,
  });
  await expect(other.getByTestId('pause-button')).toHaveAttribute('aria-pressed', 'true', {
    timeout: 1000,
  });
  const paused = await auditOf(page, 'board.pause');
  expect(JSON.parse(paused[0]!.detail)).toMatchObject({ mode: 'finish_turn', interrupted: [] });

  // 暫停中 GM 自己在卡片指令框送字：照常送達（閘門只擋 hub 自己送的字）。
  // 用不在任何交接規則裡的 plain-two，回合結束不會再觸發別的交接。
  const all = (await (await page.request.get('/api/sessions')).json()) as Session[];
  const loose = all.find((x) => x.name === 'plain-two')!;
  const input = page.getByTestId(`card-${loose.id}`).getByRole('textbox');
  await input.fill('typed-while-paused');
  await input.press('Enter');
  await screenOf(page, loose.id).toContain('GOT typed-while-paused');
  await expectStatus(page.request, loose.id, 'waiting_input');
  expect(await auditOf(page, 'board.held')).toHaveLength(0);

  // worker 改了檔、回合結束：worker → plain 的交接觸發了，但 plain 沒收到，排隊 +1。
  await typeInto(page, worker.id, 'edit-file /tmp/ab-team/paused.ts');
  await screenOf(page, worker.id).toContain('GOT edit-file /tmp/ab-team/paused.ts');
  await expect
    .poll(async () => (await auditOf(page, 'board.held')).length, { timeout: 20_000 })
    .toBe(1);
  const held = await auditOf(page, 'board.held');
  expect(held[0]!.sessionId).toBe(plain.id);
  expect(JSON.parse(held[0]!.detail)).toMatchObject({ kind: 'handoff' });
  await expect(page.getByTestId('pause-held')).toHaveText('排隊：排隊送字 1 則');
  await expect(page.getByTestId('resume-release')).toHaveText('會放出：排隊送字 1 則');
  await expect(other.getByTestId('pause-held')).toHaveText('排隊：排隊送字 1 則');
  await page.waitForTimeout(1000);
  expect(await readScreen(page, plain.id)).not.toContain('paused.ts');

  // 全部繼續：放出排隊的交接，兩個畫面的提示列都消失。
  await page.getByTestId('command-bar').getByTestId('resume-button').click();
  await expect(page.getByTestId('pause-msg')).toHaveText('已繼續，放出：排隊送字 1 則');
  await screenOf(page, plain.id).toContain(
    'GOT [Handoff] Summary: done: edit-file /tmp/ab-team/paused.ts',
  );
  await expect(page.getByTestId('pause-strip')).toHaveCount(0);
  await expect(other.getByTestId('pause-strip')).toHaveCount(0, { timeout: 1000 });
  await expect(page.getByTestId('resume-button')).toBeDisabled();
  const resumed = await auditOf(page, 'board.resume');
  expect(JSON.parse(resumed[0]!.detail)).toMatchObject({
    mode: 'finish_turn',
    released: { deliveries: 1 },
  });
  await other.close();
});

test('全隊停止：規則先關，session 真的結束，不會因結束再觸發交接', async ({ page }) => {
  await page.goto(`/#/team/${teamId}`);
  await page.getByRole('button', { name: '全隊停止' }).click();
  await expect(page.getByRole('button', { name: /再按一次，停止/ })).toBeVisible();
  await page.waitForTimeout(400); // 350ms 內的連點不算確認（useTwoStep）
  await page.getByRole('button', { name: /再按一次，停止/ }).click();
  await expect(page.getByTestId('team-controls-msg')).toContainText('已要求停止');
  await expect
    .poll(async () => (await getSession(page.request, worker.id)).endedAt, { timeout: 20_000 })
    .not.toBeNull();
  const firedBefore = (await auditOf(page, 'handoff.fired')).length;
  await page.waitForTimeout(500);
  expect((await auditOf(page, 'handoff.fired')).length).toBe(firedBefore);
  const rules = (await (await page.request.get(`/api/teams/${teamId}/handoff-rules`)).json()) as {
    enabled: boolean;
  }[];
  expect(rules.every((r) => !r.enabled)).toBe(true);
});

test('全隊啟動：真的用 --resume 接回當初停掉的 session，規則恢復，按鈕回到全隊暫停', async ({
  page,
}) => {
  await page.goto(`/#/team/${teamId}`);
  const holds = await auditOf(page, 'team.hold');
  const held = JSON.parse(holds[0]!.detail) as { rules: string[]; stopped: string[] };
  expect(held.stopped).toContain(worker.id);
  const before = await getSession(page.request, worker.id);
  expect(before.endedAt).not.toBeNull();
  // 停止後：只剩「全隊啟動」（其他裝置靠 team.updated 同步，這裡是重新開的頁面）。
  await expect(page.getByRole('button', { name: '全隊暫停' })).toHaveCount(0);
  await expect(page.getByTestId('team-hold-note')).toContainText('--resume');
  await page.getByRole('button', { name: '全隊啟動' }).click();
  const msg = page.getByTestId('team-controls-msg');
  await expect(msg).toContainText(`已啟動：接回 ${held.stopped.length} 個 session`);
  await expect(msg).toContainText(`打開 ${held.rules.length} 條交接規則`);
  // 假 claude 用 --resume 接回同一段對話，回到等輸入；不送字。
  await expectStatus(page.request, worker.id, 'waiting_input');
  const after = await getSession(page.request, worker.id);
  expect(after.endedAt).toBeNull();
  expect(after.claudeSessionId).toBe(before.claudeSessionId);
  const rules = (await (await page.request.get(`/api/teams/${teamId}/handoff-rules`)).json()) as {
    id: string;
    enabled: boolean;
  }[];
  for (const id of held.rules) expect(rules.find((r) => r.id === id)?.enabled).toBe(true);
  await expect(page.getByRole('button', { name: '全隊暫停' })).toBeVisible();
  await expect(page.getByTestId('team-hold-note')).toHaveCount(0);
  const team = (
    (await (await page.request.get('/api/teams')).json()) as { id: string; hold?: unknown }[]
  ).find((x) => x.id === teamId);
  expect(team?.hold).toBeUndefined();
  const resumed = JSON.parse((await auditOf(page, 'team.resume'))[0]!.detail) as {
    resumed: string[];
  };
  expect(resumed.resumed.sort()).toEqual([...held.stopped].sort());
});

test('建立團隊時一起開 LD + BD + RV：真的建出 session、BD 有自己的 worktree、RV 只讀共用資料夾', async ({
  page,
}) => {
  await page.goto('/#/team');
  await (await newTeamName(page)).fill('trio');
  await page.getByRole('group', { name: '成員' }).getByRole('button', { name: '標準' }).click();
  await page.getByRole('button', { name: '移除第 3 位' }).click();
  await expect(page.getByLabel('第 2 位的 session 名稱')).toHaveValue('trio-BD1');
  await expect(page.getByLabel('第 3 位的 session 名稱')).toHaveValue('trio-RV');
  await page.getByLabel('工作目錄').fill(repo);
  // daemon 回報這是 git repo：BD 開 worktree，不出現「不是 git」的提醒。
  await expect(page.locator('.plan-row').nth(1)).toContainText('自己的 worktree');
  await expect(page.getByTestId('team-not-git')).toHaveCount(0);
  await page.getByRole('button', { name: '建立團隊和 3 個 session' }).click();
  await expect(page.getByRole('heading', { name: 'trio' })).toBeVisible({ timeout: 20_000 });
  const trioId = decodeURIComponent(new URL(page.url()).hash.split('/')[2]!);

  const members = (await (await page.request.get(`/api/teams/${trioId}/members`)).json()) as {
    sessionId: string;
    role: string;
  }[];
  expect(members).toHaveLength(3);
  const all = (await (await page.request.get('/api/sessions')).json()) as Session[];
  const named = (name: string) => all.find((s) => s.name === name)!;
  const roleOf = (name: string) => members.find((m) => m.sessionId === named(name).id)?.role;
  expect(roleOf('trio-LD')).toBe('lead');
  expect(roleOf('trio-BD1')).toBe('worker');
  expect(roleOf('trio-RV')).toBe('reviewer');

  for (const name of ['trio-LD', 'trio-BD1', 'trio-RV']) {
    await expectStatus(page.request, named(name).id, 'waiting_input');
  }
  const [ld, bd, rv] = await Promise.all(
    ['trio-LD', 'trio-BD1', 'trio-RV'].map((n) => getSession(page.request, named(n).id)),
  );
  expect(ld!).toMatchObject({ worktreePath: null, permissionMode: 'default', readOnly: false });
  expect(bd!.worktreePath).not.toBeNull();
  expect(bd!.worktreePath).toContain('.agent-board-wt');
  expect(bd!.permissionMode).toBe('acceptEdits');
  expect(bd!.readOnly).toBe(false);
  expect(rv!).toMatchObject({ worktreePath: null, permissionMode: 'plan', readOnly: true });
  await expect(page.getByTestId(`member-${rv!.id}`).locator('.chip.read-only')).toHaveText('唯讀');

  // RV 改成 worker 就會改檔案：hub 重新檢查同資料夾並拒絕，畫面說明，角色不變。
  await page.getByLabel('trio-RV 的角色').selectOption('worker');
  await expect(page.getByTestId('worktree-conflict')).toContainText('角色維持不變');
  await expect(page.getByLabel('trio-RV 的角色')).toHaveValue('reviewer');
  const stillReviewer = (await (await page.request.get(`/api/teams/${trioId}/members`)).json()) as {
    sessionId: string;
    role: string;
  }[];
  expect(stillReviewer.find((m) => m.sessionId === rv!.id)?.role).toBe('reviewer');
  expect(rv!.cwd).toBe(ld!.cwd);

  // hub 的規則：RV（唯讀 session）可以和 LD 共用資料夾；不是唯讀的審查（就算角色是 reviewer）照樣擋。
  const extra = await createSession(page, 'trio-extra', false);
  const refused = await page.request.put(`/api/teams/${trioId}/members/${extra.id}`, {
    data: { role: 'reviewer' },
  });
  expect(refused.status()).toBe(409);
  expect(((await refused.json()) as { code: string }).code).toBe('worktree_required');
});

test('工作區（P2 §2）：真 hub 建立、把團隊移過去；目前工作區重新整理後還在；不在目前工作區的 session 不訂閱終端機；群發真的送進 PTY', async ({
  browser,
}) => {
  // 所有卡都畫成 xterm（縮小時不換摘要條），看得出「看得到的卡才訂閱」。
  const context = await browser.newContext({ baseURL: HUB, locale: 'zh-TW' });
  await context.addInitScript(() => {
    try {
      localStorage.setItem('agent-board.canvas.summary-when-zoomed-out', 'off');
    } catch {
      // 不給存就照預設。
    }
  });
  const login = await context.request.post('/api/auth/login', {
    data: { name: 'owner', password: PASSWORD },
  });
  expect(login.ok()).toBe(true);
  const page = await context.newPage();
  const teams = (await (await page.request.get('/api/teams')).json()) as {
    id: string;
    name: string;
    zoneId: string;
  }[];
  const trioTeam = teams.find((x) => x.name === 'trio')!;
  // 團隊 trio 的成員（trio-extra 加入被擋，不是成員，留在「主要」）。
  const memberIds = (
    (await (await page.request.get(`/api/teams/${trioTeam.id}/members`)).json()) as {
      sessionId: string;
    }[]
  ).map((m) => m.sessionId);
  const all = (await (await page.request.get('/api/sessions')).json()) as Session[];
  const trio = all.filter((x) => memberIds.includes(x.id));
  expect(trio).toHaveLength(3);
  expect(trioTeam.zoneId).toBe('main');

  await page.goto('/#/canvas');
  await page.getByTestId('zone-add').click();
  await page.getByTestId('zone-add-input').fill('Z2');
  await page.getByTestId('zone-add-input').press('Enter');
  const zones = (await (await page.request.get('/api/zones')).json()) as {
    id: string;
    name: string;
  }[];
  const z2 = zones.find((z) => z.name === 'Z2')!;
  await expect(page.getByTestId(`zone-tab-${z2.id}`)).toHaveAttribute('aria-selected', 'true');
  await page.reload();
  await expect(page.getByTestId(`zone-tab-${z2.id}`)).toHaveAttribute('aria-selected', 'true');

  await page.getByTestId('zone-tab-main').click();
  await page.goto(`/#/team/${trioTeam.id}`);
  await page.getByTestId('team-zone-select').selectOption({ label: 'Z2' });
  await expect
    .poll(async () => {
      const list = (await (await page.request.get('/api/teams')).json()) as typeof teams;
      return list.find((x) => x.id === trioTeam.id)?.zoneId;
    })
    .toBe(z2.id);
  await expect(page.getByTestId(`card-${trio[0]!.id}`)).toHaveCount(0);

  // 重新開一頁停在「主要」：記下這一頁送出的 terminal.subscribe。
  const fresh = await context.newPage();
  const subscribed: string[] = [];
  fresh.on('websocket', (ws) =>
    ws.on('framesent', (frame) => {
      const text = typeof frame.payload === 'string' ? frame.payload : frame.payload.toString();
      const message = JSON.parse(text) as { type: string; sessionId?: string };
      if (message.type === 'terminal.subscribe' && message.sessionId) {
        subscribed.push(message.sessionId);
      }
    }),
  );
  await fresh.goto('/#/canvas');
  await expect(fresh.getByTestId('zone-tab-main')).toHaveAttribute('aria-selected', 'true');
  await expect(fresh.getByTestId(`card-${lead.id}`)).toBeVisible();
  await expect.poll(() => subscribed.includes(lead.id), { timeout: 10_000 }).toBe(true);
  await fresh.waitForTimeout(500);
  for (const s of trio) expect(subscribed, `${s.name} 不在目前工作區`).not.toContain(s.id);

  // 群發：真的走 hub 的送字佇列進 PTY（假 claude 會把收到的字印在畫面上）。
  await fresh.goto(`/#/team/${trioTeam.id}`);
  await expect(fresh.getByTestId('zone-tab-' + z2.id)).toHaveAttribute('aria-selected', 'true');
  const box = fresh.getByTestId('team-panel').getByTestId('broadcast-input');
  await box.fill('roll call from GM');
  await box.press('Enter');
  for (const s of trio) {
    await expect(
      fresh.getByTestId('team-panel').getByTestId(`broadcast-result-${s.id}`),
    ).toBeVisible();
  }
  await screenOf(fresh, trio[0]!.id).toContain('roll call from GM');
  const audit = await auditOf(fresh, 'team.broadcast');
  expect(audit.filter((a) => trio.some((s) => s.id === a.sessionId))).toHaveLength(trio.length);
  await context.close();
});

test('進度卡（P3 §1.8 驗收 2，真 hub）：一個瀏覽器存卡，另一個瀏覽器 1 秒內看到；audit 有 progress.update', async ({
  browser,
}) => {
  const open = async () => {
    const context = await browser.newContext({ baseURL: HUB, locale: 'zh-TW' });
    const login = await context.request.post('/api/auth/login', {
      data: { name: 'owner', password: PASSWORD },
    });
    expect(login.ok()).toBe(true);
    const page = await context.newPage();
    await page.goto(`/#/team/${teamId}`);
    await expect(page.getByTestId('team-progress')).toBeVisible();
    return { context, page };
  };
  const a = await open();
  const b = await open();
  await a.page.getByTestId('team-progress-edit').click();
  await a.page.getByTestId('team-progress-input-status').fill('真 hub 同步測試');
  await a.page.getByTestId('team-progress-input-next').fill('另一個瀏覽器要看到這行');
  await a.page.getByTestId('team-progress-save').click();
  await expect(
    a.page.getByTestId('team-progress').getByTestId('progress-field-next'),
  ).toContainText('另一個瀏覽器要看到這行');
  await expect(
    b.page.getByTestId('team-progress').getByTestId('progress-field-next'),
  ).toContainText('另一個瀏覽器要看到這行', { timeout: 1000 });
  const audit = await auditOf(a.page, 'progress.update');
  expect(audit.length).toBeGreaterThanOrEqual(1);
  expect(JSON.parse(audit[0]!.detail)).toMatchObject({ source: 'web' });
  await a.context.close();
  await b.context.close();
});

test('隊長自主擴編（真 hub、真 MCP server）：spawn_member → 新成員進團隊、名單看得到理由、收件匣有團隊動態；release_member → 成員封存', async ({
  page,
}) => {
  await page.goto('/#/canvas');
  const staffLead = await createSession(page, 'staff-ld', false);
  // 舊的寫法（沒有 reason）被擋下，說明要補理由。
  await typeInto(page, staffLead.id, 'mcp spawn_member {"role":"researcher","prompt":"Survey."}');
  await screenOf(page, staffLead.id).toContain('MCP error reason_required');
  await typeInto(
    page,
    staffLead.id,
    'mcp spawn_member {"role":"researcher","prompt":"Survey the code.","reason":"Need a survey first."}',
  );
  await screenOf(page, staffLead.id).toContain('MCP ok');

  // 新成員：以隊長命名的團隊、角色研究、記下誰加的與理由。
  let team: Team | undefined;
  let added: TeamMember | undefined;
  await expect
    .poll(
      async () => {
        const teams = (await (await page.request.get('/api/teams')).json()) as Team[];
        team = teams.find((t) => t.name === 'staff-ld');
        if (!team) return null;
        const members = (await (
          await page.request.get(`/api/teams/${team.id}/members`)
        ).json()) as TeamMember[];
        added = members.find((m) => m.role === 'researcher');
        return added?.added?.reason ?? null;
      },
      { timeout: 20_000 },
    )
    .toBe('Need a survey first.');
  expect(added!.added).toMatchObject({ bySessionId: staffLead.id, byName: 'staff-ld' });
  const member = await getSession(page.request, added!.sessionId);
  expect(member).toMatchObject({ name: 'staff-ld-RS', readOnly: true, dispatchedBy: staffLead.id });
  // 成員真的開起來、做完第一個工作（假 claude 收到 [From staff-ld] 後回合結束）。
  await expectStatus(page.request, member.id, 'waiting_input');
  await screenOf(page, member.id).toContain('[From staff-ld] Survey the code.');

  // 團隊名單：「由 staff-ld 新增：理由」。
  await page.goto(`/#/team/${team!.id}`);
  await expect(page.getByTestId(`roster-added-${member.id}`)).toHaveText(
    '由 staff-ld 新增：Need a survey first.',
  );
  // 收件匣的團隊動態（WS 推來的；§30 起在「動態」頁）。
  await page.goto('/#/inbox');
  await page.getByTestId('inbox-drawer').getByTestId('inbox-tab-activity').click();
  const activity = page.getByTestId('inbox-drawer').getByTestId('team-activity');
  await expect(activity.locator('.activity-row').first().locator('.activity-text')).toHaveText(
    'staff-ld 新增了 staff-ld-RS（研究）',
  );
  await expect(activity.locator('.activity-row').first().locator('.activity-reason')).toHaveText(
    '理由：Need a survey first.',
  );

  // release_member：成員封存（停 session、對話保留，可以還原）。
  // 先等成員的結果送回隊長：結果打進隊長終端機的同時又打 release 指令，兩行會混在一起（偶發失敗的原因，2026-11-13）。
  await screenOf(page, staffLead.id).toContain('GOT [Result from staff-ld-RS]');
  await expectStatus(page.request, staffLead.id, 'waiting_input');
  await typeInto(
    page,
    staffLead.id,
    'mcp release_member {"member":"staff-ld-RS","reason":"Survey done."}',
  );
  await expect
    .poll(
      async () => {
        const archived = (await (
          await page.request.get('/api/sessions?archived=true')
        ).json()) as Session[];
        return archived.find((s) => s.id === member.id)?.archived ?? false;
      },
      { timeout: 20_000 },
    )
    .toBe(true);
  await expect(activity.locator('.activity-row').first().locator('.activity-text')).toHaveText(
    'staff-ld 封存了 staff-ld-RS（研究）',
  );
  const release = await auditOf(page, 'dispatch.release');
  expect(JSON.parse(release[0]!.detail)).toMatchObject({
    fromSessionId: staffLead.id,
    toSessionId: member.id,
    reason: 'Survey done.',
  });
  const archive = await auditOf(page, 'session.archive');
  expect(archive.some((a) => a.sessionId === member.id)).toBe(true);
});

test('派工的成員做完、結果送回隊長後：卡片是 NEW「等隊長」，不算在頁首的等你（GM 2026-11-11）', async ({
  page,
}) => {
  await page.goto('/#/canvas');
  const awaitLead = await createSession(page, 'await-ld', false);
  await typeInto(
    page,
    awaitLead.id,
    'mcp spawn_member {"role":"researcher","prompt":"Check the docs.","reason":"Need the docs checked."}',
  );
  await screenOf(page, awaitLead.id).toContain('MCP ok');

  // 成員開起來、做完第一個工作（假 claude 收到 [From await-ld] 後回合結束）→ 結果送回隊長。
  let memberId = '';
  await expect
    .poll(
      async () => {
        const sessions = (await (await page.request.get('/api/sessions')).json()) as Session[];
        const member = sessions.find((s) => s.dispatchedBy === awaitLead.id && !s.archived);
        memberId = member?.id ?? '';
        return member ? [member.status, member.awaiting ?? null] : null;
      },
      { timeout: 30_000 },
    )
    .toEqual(['waiting_input', 'lead']);
  await screenOf(page, awaitLead.id).toContain('[Result from await-ld-RS]');
  awaitPair = { lead: awaitLead.id, member: memberId };

  // 卡片：NEW 灰、提示框「等隊長」，不是 ASK，不算等你。
  const card = page.getByTestId(`card-${memberId}`);
  await expect(card.locator('.lamp')).toHaveText('◌NEW', { timeout: 20_000 });
  await expect(card.locator('.lamp')).toHaveAttribute('title', 'NEW：等隊長');
  await expect(card).not.toHaveAttribute('data-waits', 'true');

  // 頁首的「等你 N」：和 API 上「真的在等你」的數量一樣，不含這位成員。
  const waits = (s: Session) =>
    !s.archived &&
    ['waiting_permission', 'waiting_input', 'plan_review', 'error', 'stuck'].includes(s.status) &&
    s.statusDetail !== 'idle:start' &&
    !(s.status === 'waiting_input' && s.awaiting);
  await expect
    .poll(
      async () => {
        const sessions = (await (await page.request.get('/api/sessions')).json()) as Session[];
        const expected = String(sessions.filter(waits).length);
        const shown = (await page.getByTestId('waiting-count').textContent())?.trim();
        return [shown === expected, sessions.some((s) => s.id === memberId && waits(s))];
      },
      { timeout: 20_000 },
    )
    .toEqual([true, false]);
});

test('送進成員的工作被吃掉（成員沒開始做）：寬限期（30 秒）內是 NEW，過了變回 ASK、算在等你（GM 2026-11-11 審查）', async ({
  page,
}) => {
  test.setTimeout(120_000);
  expect(awaitPair).toBeDefined();
  const { lead, member } = awaitPair!;
  await page.goto('/#/canvas');
  // 隊長先把上一則結果讀完（回合結束），再送下一份工作。
  await screenOf(page, lead).toContain('GOT [Result from await-ld-RS]');
  await expectStatus(page.request, lead, 'waiting_input');
  // 假 claude 收到含 #eaten 的那一行什麼都不做（沒有 UserPromptSubmit、沒有 Stop）。
  await typeInto(page, lead, 'mcp send_task {"member":"await-ld-RS","text":"Check again #eaten"}');
  await screenOf(page, lead).toContain('MCP ok {"member":"await-ld-RS"');
  await screenOf(page, member).toContain('[From await-ld] Check again #eaten');
  const awaitingOf = async (id: string) => (await getSession(page.request, id)).awaiting ?? null;
  // 工作送達、成員一直沒動：寬限期內還是等隊長，隊長是等成員結果。
  await expect.poll(() => awaitingOf(member), { timeout: 10_000 }).toBe('lead');
  await expect.poll(() => awaitingOf(lead), { timeout: 20_000 }).toBe('members');
  // 寬限期過了：兩邊都變回 ASK。
  await expect.poll(() => awaitingOf(member), { timeout: 60_000 }).toBeNull();
  await expect.poll(() => awaitingOf(lead), { timeout: 10_000 }).toBeNull();
  const card = page.getByTestId(`card-${member}`);
  await expect(card.locator('.lamp')).toHaveText('◇ASK', { timeout: 10_000 });
  await expect(card).toHaveAttribute('data-waits', 'true');
});

test('Codex 成員（Codex 第二輪，真 hub、真 MCP server、假 codex）：Claude 隊長指定 agent codex 開審查員 → Codex 帶 -c 的 MCP、收到工作 → Stop 時結果送回隊長', async ({
  page,
}) => {
  await page.goto('/#/canvas');
  // Codex 掛 MCP 預設關（審查 S3：還沒用真 codex 驗證），這裡打開才測得到 -c 帶入。
  const patched = await page.request.patch('/api/settings', { data: { codexMcp: true } });
  expect(patched.ok()).toBe(true);
  const cxLead = await createSession(page, 'cx-ld', false);
  await typeInto(
    page,
    cxLead.id,
    'mcp spawn_member {"role":"reviewer","prompt":"Review the change.","reason":"Need a second opinion.","agent":"codex"}',
  );
  await screenOf(page, cxLead.id).toContain('MCP ok');
  await screenOf(page, cxLead.id).toContain('"agent":"codex"');
  let member: Session | undefined;
  await expect
    .poll(
      async () => {
        const sessions = (await (await page.request.get('/api/sessions')).json()) as Session[];
        member = sessions.find((s) => s.name === 'cx-ld-RV');
        return member?.agent ?? null;
      },
      { timeout: 20_000 },
    )
    .toBe('codex');
  expect(member).toMatchObject({ readOnly: true, dispatchedBy: cxLead.id, model: null });
  // 假 codex 把收到的參數印出來：MCP server 用 -c 帶入（同一支程式、只露出開著的工具、免核准）。
  await screenOf(page, member!.id).toContain('mcp_servers.agent-board.enabled_tools=');
  await screenOf(page, member!.id).toContain('default_tools_approval_mode="approve"');
  // 唯讀成員：Codex 唯讀沙盒。
  await screenOf(page, member!.id).toContain('-s read-only');
  await screenOf(page, member!.id).toContain('GOT [From cx-ld] Review the change.');
  // Codex 的 Stop hook → 結果照 Claude 的路徑送回隊長。
  await screenOf(page, cxLead.id).toContain(
    'GOT [Result from cx-ld-RV] Summary: done: [From cx-ld] Review the change.',
  );
  const results = await auditOf(page, 'dispatch.result_delivered');
  expect(results.some((r) => r.sessionId === member!.id)).toBe(true);
});

test('交叉審查（Codex 第二輪，真 hub、真 daemon、真 git、假 claude／假 codex）：隊長 request_review → 自動開始 → 兩邊結果 → 摘要送回隊長；GM 發起要先確認', async ({
  page,
}) => {
  await page.goto('/#/canvas');
  const sessions = (await (await page.request.get('/api/sessions')).json()) as Session[];
  const cxLead = sessions.find((s) => s.name === 'cx-ld')!;
  const untracked = join(repo, 'review-me.ts');
  writeFileSync(untracked, 'export const reviewMe = true;\n');
  try {
    // 沒有理由：擋下。
    await typeInto(page, cxLead.id, 'mcp request_review {"member":"cx-ld-RV"}');
    await screenOf(page, cxLead.id).toContain('MCP error reason_required');
    await typeInto(
      page,
      cxLead.id,
      'mcp request_review {"member":"cx-ld-RV","reason":"Check before merge."}',
    );
    await screenOf(page, cxLead.id).toContain('MCP ok');
    let review: Review | undefined;
    await expect
      .poll(
        async () => {
          const list = (await (await page.request.get('/api/reviews')).json()) as Review[];
          review = list.find((r) => r.reason === 'Check before merge.');
          return review?.status ?? null;
        },
        { timeout: 30_000 },
      )
      .toBe('done');
    expect(review).toMatchObject({
      requestedBy: { kind: 'lead', name: 'cx-ld' },
      claude: { status: 'done', inputTokens: 150, outputTokens: 45 },
      codex: { status: 'done', inputTokens: 200, outputTokens: 60 },
    });
    expect(review!.diff!.files.map((f) => [f.path, f.status])).toContainEqual([
      'review-me.ts',
      'untracked',
    ]);
    // 清單只有摘要（意見換成字數，審查 W7）；全文讀單一份。
    expect(review!.claude.output).toBeNull();
    expect(review!.claude.outputChars).toBeGreaterThan(0);
    const full = (await (await page.request.get(`/api/reviews/${review!.id}`)).json()) as Review;
    expect(full.claude.output).toContain('Claude 假審查');
    expect(full.codex.output).toContain('Codex 假審查');
    // 摘要送回隊長（固定格式，每邊一句結論）。
    await screenOf(page, cxLead.id).toContain(
      'GOT [Review from Agent Board] cx-ld-RV: uncommitted changes | Claude: Claude 假審查：可以合併。 | Codex: Codex 假審查：可以合併。',
    );
    const audit = await auditOf(page, 'dispatch.review');
    expect(audit.some((a) => a.detail.includes('Check before merge.'))).toBe(true);

    // GM 發起：prepare 只有檔案清單，確認之前不會跑。
    const prepared = (await (
      await page.request.post('/api/reviews/prepare', {
        data: { target: { kind: 'session', sessionId: cxLead.id } },
      })
    ).json()) as Review;
    expect(prepared.status).toBe('awaiting_confirm');
    expect(prepared.diff!.files.map((f) => f.path)).toContain('review-me.ts');
    await page.waitForTimeout(1_000);
    expect(
      ((await (await page.request.get(`/api/reviews/${prepared.id}`)).json()) as Review).status,
    ).toBe('awaiting_confirm');
    const started = await page.request.post(`/api/reviews/${prepared.id}/start`);
    expect(started.ok()).toBe(true);
    await expect
      .poll(
        async () =>
          ((await (await page.request.get(`/api/reviews/${prepared.id}`)).json()) as Review).status,
        { timeout: 30_000 },
      )
      .toBe('done');
  } finally {
    rmSync(untracked, { force: true });
  }
});

test('不是 git 的資料夾（§24，真 daemon、真 git）：隊長開 BD 被擋並說要 git init；補成員按 git init 後隊長不用重開就能開 BD worktree', async ({
  page,
}) => {
  // 只在暫存資料夾裡 init（worktree 會開在 parent/.agent-board-wt，一起刪）。
  const parent = realpathSync(mkdtempSync(join(tmpdir(), 'ab-team-e2e-nongit-')));
  cleanupDirs.push(parent);
  const plain = join(parent, 'notes');
  mkdirSync(plain);
  writeFileSync(join(plain, 'notes.md'), '# notes\n');

  await page.goto('/#/canvas');
  const ngLead = await createSession(page, 'ng-ld', false, plain);
  expect(ngLead.repoRoot).toBeNull();
  const created = await page.request.post('/api/teams', {
    data: { name: 'ng-team', goal: '', doneCriteria: '', color: 'teal', contextMd: '' },
  });
  const ngTeam = (await created.json()) as Team;
  expect(
    (
      await page.request.put(`/api/teams/${ngTeam.id}/members/${ngLead.id}`, {
        data: { role: 'lead' },
      })
    ).ok(),
  ).toBe(true);

  // 隊長開 BD：不是 git、這一隊沒勾共用 → 被擋，回固定指引。
  await typeInto(
    page,
    ngLead.id,
    'mcp spawn_member {"role":"worker","prompt":"Edit notes.","reason":"Need an editor."}',
  );
  await screenOf(page, ngLead.id).toContain('MCP error worktree_unavailable');

  // 團隊面板補成員：位置沿用隊長，偵測到不是 git，按 git init。
  await page.goto(`/#/team/${ngTeam.id}`);
  await page.getByTestId('add-members-toggle').click();
  const add = page.getByTestId('add-members');
  await expect(add.getByTestId('plan-place-fixed')).toContainText(plain);
  await add.getByRole('button', { name: '小隊' }).click();
  await expect(add.getByTestId('team-not-git')).toBeVisible({ timeout: 20_000 });
  await add.getByTestId('git-init-open').click();
  await add.getByTestId('git-init-confirm').click();
  await expect(add.getByTestId('git-init-done')).toContainText('已 git init', { timeout: 30_000 });
  await expect(add.getByTestId('team-not-git')).toHaveCount(0, { timeout: 20_000 });
  await expect(add.locator('.plan-row').first()).toContainText('自己的 worktree');
  await add.getByRole('button', { name: '開 1 個 session 並加入' }).click();
  await expect(add.getByTestId('add-members-msg')).toContainText('已加入 1 位', {
    timeout: 20_000,
  });

  // 真的 init 了：第一個 commit、分支 main、沒有 remote。
  expect(
    execFileSync('git', ['-C', plain, 'log', '-1', '--format=%s'], { encoding: 'utf8' }).trim(),
  ).toBe('Agent Board：初始 commit');
  expect(execFileSync('git', ['-C', plain, 'remote'], { encoding: 'utf8' }).trim()).toBe('');
  // 隊長沒有中斷：同一個 session 還在等輸入，repo 已更新。
  await expect
    .poll(async () => (await getSession(page.request, ngLead.id)).repoRoot, { timeout: 20_000 })
    .not.toBeNull();
  const leadNow = await getSession(page.request, ngLead.id);
  expect(leadNow).toMatchObject({ status: 'waiting_input', endedAt: null, branch: 'main' });
  expect(leadNow.claudeSessionId).toBe(ngLead.claudeSessionId);
  const sessions = (await (await page.request.get('/api/sessions')).json()) as Session[];
  expect(sessions.find((s) => s.name === 'ng-team-BD1')?.worktreePath).toBeTruthy();

  // 隊長不用重開：spawn_member 開 BD 成功，有自己的 worktree。
  await typeInto(
    page,
    ngLead.id,
    'mcp spawn_member {"role":"worker","prompt":"Edit notes now.","reason":"Folder is a repo now."}',
  );
  await screenOf(page, ngLead.id).toContain('MCP ok');
  await expect
    .poll(
      async () => {
        const all = (await (await page.request.get('/api/sessions')).json()) as Session[];
        const spawned = all.find((s) => s.dispatchedBy === ngLead.id && s.name !== 'ng-team-BD1');
        return spawned?.worktreePath ?? null;
      },
      { timeout: 20_000 },
    )
    .not.toBeNull();
  const gitInits = await auditOf(page, 'fs.git_init');
  expect(gitInits.some((a) => a.detail.includes('"ok":true'))).toBe(true);
});

test('還沒有團隊的 session（§24.5，真 daemon、真 git）：開 BD 被擋 → 卡片提示 → 在 session 頁 git init → 提示消失、不用重開就開到 worktree', async ({
  page,
}) => {
  const parent = realpathSync(mkdtempSync(join(tmpdir(), 'ab-team-e2e-solo-')));
  cleanupDirs.push(parent);
  const plain = join(parent, 'draft');
  mkdirSync(plain);
  writeFileSync(join(plain, 'draft.md'), '# draft\n');

  await page.goto('/#/canvas');
  const solo = await createSession(page, 'solo-ld', false, plain);
  expect(solo.repoRoot).toBeNull();
  // 全尺寸頁：標題下「不是 git」，側欄有 git init（owner）。
  await page.goto(`/#/terminal/${solo.id}`);
  const full = page.getByTestId(`full-${solo.id}`);
  await expect(full.getByTestId('not-git')).toBeVisible({ timeout: 20_000 });
  const panel = page.getByTestId('session-git-init');
  await expect(panel).toContainText('這個資料夾不是 git');

  // 沒有團隊的 session 開 BD：被擋，hub 記固定事件，標示改成「開成員被擋」。
  await typeInto(
    page,
    solo.id,
    'mcp spawn_member {"role":"worker","prompt":"Edit draft.","reason":"Need an editor."}',
  );
  await screenOf(page, solo.id).toContain('MCP error worktree_unavailable');
  await expect(full.getByTestId('not-git-blocked')).toBeVisible({ timeout: 20_000 });
  await expect(panel.getByTestId('session-git-init-blocked')).toBeVisible();
  const blocked = await auditOf(page, 'dispatch.blocked');
  expect(
    blocked.some((a) => a.sessionId === solo.id && a.detail.includes('"reason":"not_git"')),
  ).toBe(true);

  await panel.getByTestId('git-init-open').click();
  await panel.getByTestId('git-init-confirm').click();
  await expect(panel.getByTestId('git-init-done')).toContainText('已 git init', {
    timeout: 30_000,
  });
  // daemon 讓這個 session 即時換上 repo：標示消失，不用重整。
  await expect(full.getByTestId('not-git-blocked')).toHaveCount(0, { timeout: 20_000 });
  await expect(full.getByTestId('not-git')).toHaveCount(0);
  const soloNow = await getSession(page.request, solo.id);
  expect(soloNow).toMatchObject({ endedAt: null, branch: 'main' });
  expect(soloNow.repoRoot).not.toBeNull();
  expect(
    execFileSync('git', ['-C', plain, 'log', '-1', '--format=%s'], { encoding: 'utf8' }).trim(),
  ).toBe('Agent Board：初始 commit');

  // 不用重開：spawn_member 開 BD 成功（自己成為新團隊的隊長），有自己的 worktree。
  await typeInto(
    page,
    solo.id,
    'mcp spawn_member {"role":"worker","prompt":"Edit draft now.","reason":"Folder is a repo now."}',
  );
  await screenOf(page, solo.id).toContain('MCP ok');
  await expect
    .poll(
      async () => {
        const all = (await (await page.request.get('/api/sessions')).json()) as Session[];
        return all.find((s) => s.dispatchedBy === solo.id)?.worktreePath ?? null;
      },
      { timeout: 20_000 },
    )
    .not.toBeNull();
});

test('團隊模式（§27，真 hub、真 daemon、假 claude）：新增頁開團隊模式＋小隊 → 建立即團隊、畫布團隊框、隊員開好；隊長帶 --append-system-prompt，接續也帶', async ({
  page,
}) => {
  await page.goto('/#/new');
  await page.getByLabel('名稱', { exact: true }).fill('tm-lead');
  await page.getByLabel('工作目錄').fill(repo);
  const toggle = page.getByTestId('team-mode-toggle');
  await expect(toggle).toBeEnabled();
  await toggle.check();
  await page.getByTestId('team-mode-preset').selectOption('builtin:squad');
  await expect(page.getByTestId('team-mode-members')).toContainText('tm-lead-BD1');
  await expect(page.getByTestId('command-preview')).toContainText(
    '--append-system-prompt <team-mode guide>',
  );
  await page.getByRole('button', { name: '建立 session' }).click();
  await expect(page.getByText('團隊「tm-lead」：開好 1 位隊員')).toBeVisible({ timeout: 20_000 });

  const teams = (await (await page.request.get('/api/teams')).json()) as Team[];
  const team = teams.find((t) => t.name === 'tm-lead')!;
  expect(team).toBeTruthy();
  const members = (await (
    await page.request.get(`/api/teams/${team.id}/members`)
  ).json()) as TeamMember[];
  const all = (await (await page.request.get('/api/sessions')).json()) as Session[];
  const leadSession = all.find((s) => s.name === 'tm-lead')!;
  const bd = all.find((s) => s.name === 'tm-lead-BD1')!;
  expect(leadSession.teamMode).toBe(true);
  expect(members.find((m) => m.sessionId === leadSession.id)?.role).toBe('lead');
  expect(members.find((m) => m.sessionId === bd.id)?.role).toBe('worker');
  await expectStatus(page.request, leadSession.id, 'waiting_input');
  await expectStatus(page.request, bd.id, 'waiting_input');
  expect((await getSession(page.request, bd.id)).worktreePath).toContain('.agent-board-wt');

  // 假 claude 收到的參數：隊長有固定守則，隊員沒有。
  await screenOf(page, leadSession.id).toContain(
    'SYSPROMPT Agent Board team mode: you are the lead',
  );
  expect(await readScreen(page, bd.id)).not.toContain('SYSPROMPT');
  // list_members 一開始就看得到 yourRole lead 與人數上限。
  await typeInto(page, leadSession.id, 'mcp list_members {}');
  await screenOf(page, leadSession.id).toContain('"yourRole":"lead"');
  await screenOf(page, leadSession.id).toContain('"limit":12');

  // 畫布：團隊框直接出現。
  await page.goto('/#/canvas');
  await expect(page.getByTestId(`team-open-${team.id}`)).toBeVisible({ timeout: 20_000 });

  // 接續：hub 記著團隊模式，--resume 也帶守則。
  await typeInto(page, leadSession.id, 'quit');
  await expect
    .poll(async () => (await getSession(page.request, leadSession.id)).endedAt, {
      timeout: 20_000,
    })
    .not.toBeNull();
  const resumed = await page.request.post(`/api/sessions/${leadSession.id}/resume`);
  expect(resumed.ok()).toBe(true);
  await expectStatus(page.request, leadSession.id, 'waiting_input');
  await screenOf(page, leadSession.id).toContain('--resume');
  await screenOf(page, leadSession.id).toContain('SYSPROMPT Agent Board team mode');
  // 不會多建第二個團隊。
  const after = (await (await page.request.get('/api/teams')).json()) as Team[];
  expect(after.filter((t) => t.name === 'tm-lead')).toHaveLength(1);
});
