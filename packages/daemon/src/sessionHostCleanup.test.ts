// Windows 收不乾淨的舊 session host（CONTRACTS §20.8，事故 6 後續；2026-11-20 Windows 事故）與面板「重啟 session host」
// 的 Windows 做法（找出 host 的 node 程序結束、再 /Run）。程序清單與結束用替身（HostProcessControl），工作排程器的
// /Run 用 launchSessionHost 的替身；host 是真的（同一個程序裡）。不能用的舊 host 是一個回奇怪訊息的假 socket。
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:net';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { DaemonToHub } from '@agent-board/protocol';
import { HostConnectError, hostEndpoint } from '@agent-board/session-host';
import { SessionHostServer } from '@agent-board/session-host/server';
import { HOST_CLEANUP_FILE, type HostProcess, type HostProcessControl } from './hostProcesses';
import { Harness, waitUntil } from './test-support/harness';

const quiet = { info: () => {}, warn: () => {}, error: () => {} };
const SERVICE = 'AgentBoard-session-host';
const OLD_PID = 424_242;
const NEW_PID = 424_243;

let h: Harness;
let host: SessionHostServer | null = null;
let oldHost: Server | null = null;

beforeEach(async () => {
  h = new Harness();
  // 先開一次真的 host：建好資料夾（socket 太長時的 tmpdir 資料夾也是），之後依測試換成假的舊 host。
  host = new SessionHostServer({ dataDir: h.dataDir, log: quiet, version: 'test-host' });
  await host.start();
});

afterEach(async () => {
  await h.cleanup();
  await host?.close();
  host = null;
  await closeOldHost();
});

/** 更早版本留下、占著同一個 socket／pipe 的舊 host：hello 回它自己的格式（daemon 看到「回覆格式不對」）。 */
async function startOldHost(): Promise<void> {
  await host?.close();
  host = null;
  const endpoint = hostEndpoint(h.dataDir);
  writeFileSync(endpoint.tokenPath, 'sk-ant-demo-old-host-token\n', { mode: 0o600 });
  oldHost = createServer((socket) => {
    socket.on('data', () => socket.write('{"type":"welcome","version":"0.0.1"}\n'));
    socket.on('error', () => {});
  });
  await new Promise<void>((resolve) => oldHost!.listen(endpoint.path, resolve));
}

async function closeOldHost(): Promise<void> {
  const server = oldHost;
  oldHost = null;
  if (server) await new Promise((resolve) => server.close(resolve));
}

/**
 * 工作排程器 /Run 的替身：開新的（真的）host。已經有 host 在跑就什麼都不做（像 IgnoreNew；面板重啟時 daemon 自己
 * /Run、重連流程看到 host 不在也 /Run，兩次都會到這裡）。
 */
async function launchNewHost(): Promise<boolean> {
  if (host) return true;
  host = new SessionHostServer({ dataDir: h.dataDir, log: quiet, version: 'test-host-new' });
  await host.start();
  return true;
}

/** 程序清單與結束的替身：舊 host、新 host 各一個「程序」。`state.oldChildren` 可以中途改；`killDelayMs`＝結束要多久。 */
function fakeProcesses(oldChildren = 0, killDelayMs = 0) {
  const killed: number[][] = [];
  const state = { oldChildren };
  const control: HostProcessControl = {
    async find() {
      const list: HostProcess[] = [];
      if (oldHost) list.push({ pid: OLD_PID, children: state.oldChildren });
      if (host) list.push({ pid: NEW_PID, children: host.sessionCount });
      return list;
    },
    async kill(pids) {
      killed.push([...pids]);
      if (killDelayMs > 0) await new Promise((resolve) => setTimeout(resolve, killDelayMs));
      if (pids.includes(OLD_PID)) await closeOldHost();
      if (pids.includes(NEW_PID)) {
        await host?.close();
        host = null;
      }
      return [];
    },
  };
  return { control, killed, state };
}

const config = () => ({
  hubUrl: h.hub.url,
  token: 'test-machine-token',
  dataDir: h.dataDir,
  claudeBin: h.bin,
  hookBin: h.hookBin,
  machineName: 'test-machine',
  claudeConfigDir: h.claudeDir,
  sessionHostService: SERVICE,
});

const statuses = () =>
  h.hub.received.filter(
    (m): m is Extract<DaemonToHub, { type: 'sessionHost.status' }> =>
      m.type === 'sessionHost.status',
  );

async function prepareHub(): Promise<void> {
  mkdirSync(h.workDir, { recursive: true });
  await h.hub.start();
}

/** 把 session 的快照改成很舊的版本的樣子（沒有 agent 的 pid 與啟動時間）。 */
function dropSnapshotPid(sessionId: string): void {
  const file = join(h.dataDir, 'state', `${sessionId}.json`);
  const snapshot = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
  delete snapshot.agentPid;
  delete snapshot.agentStartedAt;
  writeFileSync(file, `${JSON.stringify(snapshot)}\n`, { mode: 0o600 });
}

/** --resume 要看得到對話紀錄（沒有的話改用 --session-id 重新開始）。 */
function writeTranscript(): string {
  const run = h.runs()[0]!;
  const resumeId = run.argv[run.argv.indexOf('--session-id') + 1]!;
  const projects = join(h.claudeDir, 'projects', 'p');
  mkdirSync(projects, { recursive: true });
  writeFileSync(join(projects, `${resumeId}.jsonl`), '{}\n');
  return resumeId;
}

describe('daemon 判定 host 不能用時（Windows）自動收掉舊 host', () => {
  it('回覆格式不對、舊 host 沒有子程序、沒有 agent 在跑：收掉所有 host、重開，用 host 模式；記節流', async () => {
    await startOldHost();
    await prepareHub();
    const { control, killed } = fakeProcesses(0);
    const launched: string[] = [];
    await h.startDaemon({
      config: config(),
      hostProcesses: control,
      launchSessionHost: async (service) => {
        launched.push(service);
        return launchNewHost();
      },
      sessionHostLaunchWaitMs: 3_000,
      hostStartWaitMs: 2_000,
    });
    expect(killed).toEqual([[OLD_PID]]);
    expect(launched).toEqual([SERVICE]);
    expect(h.daemons[0]!['backend'].kind).toBe('host');
    expect(h.hellos().at(-1)!.sessionHost).toMatchObject({ mode: 'host', canRestart: true });
    const history = JSON.parse(readFileSync(join(h.dataDir, HOST_CLEANUP_FILE), 'utf8')) as {
      at: number[];
    };
    expect(history.at).toHaveLength(1);
    await h.createAndSubscribe('s1');
    expect(host!.sessionCount).toBe(1);
  }, 20_000);

  it('舊 host 有子程序（可能還養著 agent）：不收、不重開，維持「不能用」', async () => {
    await startOldHost();
    await prepareHub();
    const { control, killed } = fakeProcesses(1);
    const launched: string[] = [];
    await h.startDaemon({
      config: config(),
      hostProcesses: control,
      launchSessionHost: async (service) => (launched.push(service), true),
      sessionHostLaunchWaitMs: 300,
    });
    expect(killed).toEqual([]);
    expect(launched).toEqual([]);
    expect(h.daemons[0]!['backend'].kind).toBe('local');
    expect(h.hellos().at(-1)!.sessionHost?.mode).toBe('unusable');
  });

  it('節流：10 分鐘內已經自動收過一次就不再收（不會反覆重啟）', async () => {
    await startOldHost();
    await prepareHub();
    writeFileSync(
      join(h.dataDir, HOST_CLEANUP_FILE),
      JSON.stringify({ at: [Date.now() - 60_000] }),
    );
    const { control, killed } = fakeProcesses(0);
    await h.startDaemon({
      config: config(),
      hostProcesses: control,
      launchSessionHost: async () => true,
      sessionHostLaunchWaitMs: 300,
    });
    expect(killed).toEqual([]);
    expect(h.hellos().at(-1)!.sessionHost?.mode).toBe('unusable');
  });

  it('快照裡有沒記 pid 的未結束 agent（很舊的版本留下的）：不自動收；面板重啟照樣收掉並接回', async () => {
    await prepareHub();
    await h.startDaemon({ config: config() });
    await h.createAndSubscribe('s1');
    const resumeId = writeTranscript();
    for (const daemon of h.daemons.splice(0)) await daemon.stop();
    dropSnapshotPid('s1');
    // host 換成占著 pipe 的舊 host（原本的 agent 跟著結束）；舊 host 沒有子程序，只差快照查不到 pid。
    await startOldHost();
    const { control, killed } = fakeProcesses(0);
    const launched: string[] = [];
    await h.startDaemon({
      config: config(),
      hostProcesses: control,
      launchSessionHost: async (service) => (launched.push(service), launchNewHost()),
      sessionHostLaunchWaitMs: 2_000,
      sessionHostRecoverWaitMs: 5_000,
      hostStartWaitMs: 2_000,
    });
    expect(killed).toEqual([]);
    expect(launched).toEqual([]);
    expect(h.hellos().at(-1)!.sessionHost).toMatchObject({ mode: 'unusable', canRestart: true });
    expect(() => readFileSync(join(h.dataDir, HOST_CLEANUP_FILE), 'utf8')).toThrow();
    // 使用者在面板確認過會結束所有 agent：手動重啟不受這條限制。
    h.hub.send({ type: 'sessionHost.restart' });
    await waitUntil(() => h.runs().length === 2, '--resume 重開', 20_000);
    expect(killed).toEqual([[OLD_PID]]);
    expect(launched).toEqual([SERVICE]);
    expect(h.runs()[1]!.argv.slice(0, 2)).toEqual(['--resume', resumeId]);
    expect(h.daemons[0]!['backend'].kind).toBe('host');
  }, 40_000);

  it('找不到這份安裝的 host 程序（pipe 可能被別的程式占）：什麼都不動', async () => {
    await startOldHost();
    await prepareHub();
    const killed: number[][] = [];
    await h.startDaemon({
      config: config(),
      hostProcesses: {
        find: async () => [],
        kill: async (pids) => (killed.push([...pids]), []),
      },
      launchSessionHost: async () => true,
      sessionHostLaunchWaitMs: 300,
    });
    expect(killed).toEqual([]);
    expect(h.hellos().at(-1)!.sessionHost?.mode).toBe('unusable');
  });
});

describe('面板「重啟 session host」（Windows 做法）', () => {
  it('canRestart 為 true；結束 host 的程序、/Run，daemon 重連後 --resume 接回', async () => {
    await prepareHub();
    const { control, killed } = fakeProcesses();
    const launched: string[] = [];
    await h.startDaemon({
      config: config(),
      hostProcesses: control,
      launchSessionHost: async (service) => {
        launched.push(service);
        // 像工作排程器：過一下才起來。
        setTimeout(() => void launchNewHost(), 300);
        return true;
      },
      sessionHostRecoverWaitMs: 10_000,
      hostStartWaitMs: 5_000,
    });
    expect(h.hellos().at(-1)!.sessionHost).toEqual({
      mode: 'host',
      inputSuspect: false,
      canRestart: true,
    });
    await h.createAndSubscribe('s1');
    const resumeId = writeTranscript();
    h.hub.send({ type: 'sessionHost.restart' });
    await waitUntil(() => h.runs().length === 2, '--resume 重開', 20_000);
    expect(killed).toEqual([[NEW_PID]]);
    await waitUntil(() => h.daemons[0]!['backend'].kind === 'host', '回到 host 模式');
    // 重啟流程 /Run 一次；重連流程看到 host 不在時等重啟完成，不自己再 /Run（§20.9）。
    expect(launched).toEqual([SERVICE]);
    expect(h.runs()[1]!.argv.slice(0, 2)).toEqual(['--resume', resumeId]);
    await waitUntil(() => h.daemons[0]!['backend'].kind === 'host', '回到 host 模式');
    await waitUntil(() => host?.sessionCount === 1, '新的 agent 由 host 養');
  }, 40_000);

  it('原本「不能用」（舊 host 有子程序、沒自動收）：重啟收掉舊 host，被擋住的 session --resume 接回', async () => {
    await prepareHub();
    await h.startDaemon({ config: config() });
    await h.createAndSubscribe('s1');
    const resumeId = writeTranscript();
    for (const daemon of h.daemons.splice(0)) await daemon.stop();
    // host 換成占著 pipe 的舊 host（原本的 agent 跟著結束）。
    await startOldHost();
    const { control, killed } = fakeProcesses(1);
    await h.startDaemon({
      config: config(),
      hostProcesses: control,
      launchSessionHost: async () => launchNewHost(),
      sessionHostLaunchWaitMs: 2_000,
      sessionHostRecoverWaitMs: 5_000,
      hostStartWaitMs: 2_000,
    });
    expect(killed).toEqual([]);
    expect(h.hellos().at(-1)!.sessionHost).toMatchObject({ mode: 'unusable', canRestart: true });
    expect(
      h
        .hellos()
        .at(-1)!
        .sessions.find((s) => s.id === 's1')?.status,
    ).toBe('error');
    h.hub.send({ type: 'sessionHost.restart' });
    await waitUntil(() => h.runs().length === 2, '--resume 重開', 20_000);
    expect(killed).toEqual([[OLD_PID]]);
    expect(h.runs()[1]!.argv.slice(0, 2)).toEqual(['--resume', resumeId]);
    expect(h.daemons[0]!['backend'].kind).toBe('host');
    expect(statuses().at(-1)!.state.mode).toBe('host');
  }, 40_000);

  it('面板重啟與自動收掉同時觸發：只結束一次、只 /Run 一次', async () => {
    await startOldHost();
    await prepareHub();
    // 一開始舊 host 有子程序 → 不自動收、維持不能用。結束程序要 1 秒，讓兩個要求一定重疊。
    const { control, killed, state } = fakeProcesses(1, 1_000);
    const launched: string[] = [];
    await h.startDaemon({
      config: config(),
      hostProcesses: control,
      launchSessionHost: async (service) => (launched.push(service), launchNewHost()),
      sessionHostLaunchWaitMs: 2_000,
      sessionHostRecoverWaitMs: 5_000,
      hostStartWaitMs: 2_000,
    });
    expect(h.hellos().at(-1)!.sessionHost?.mode).toBe('unusable');
    state.oldChildren = 0;
    const daemon = h.daemons[0]!;
    const cleanup = daemon['cleanUpUnusableHost'](
      new HostConnectError('bad_reply', 'session host 的回覆格式不對'),
    ) as Promise<boolean>;
    h.hub.send({ type: 'sessionHost.restart' });
    await waitUntil(() => killed.length > 0, '開始結束舊 host');
    expect(await cleanup).toBe(true);
    await waitUntil(() => daemon['backend'].kind === 'host', '回到 host 模式', 20_000);
    await waitUntil(() => !daemon['restartingHost'], '面板重啟跑完', 20_000);
    expect(killed).toEqual([[OLD_PID]]);
    expect(launched).toEqual([SERVICE]);
  }, 40_000);
});
