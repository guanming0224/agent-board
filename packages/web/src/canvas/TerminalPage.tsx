// 展開的終端機（DISPATCH §5.3 畫面 5）：全尺寸 xterm、Esc 中斷、交接，旁邊並列其他 session。
// 畫布在這頁是卸載的，同一個瀏覽器分頁裡每個 session 最多只有一個 TerminalView 在訂閱與送 resize。
import { useEffect, useState } from 'react';
import { HandoffTrigger } from '@agent-board/protocol';
import type { Approval, HandoffRule, Session, Team, TeamMember } from '@agent-board/protocol';
import { SessionReviewCards } from '../flows';
import { SessionGitInitPanel } from '../flows/SessionGitInit';
import { SessionModelPanel } from '../flows/SessionModelPanel';
import { useNotGitEvents } from '../flows/gitInitState';
import { countByZone, InboxZoneBar, useInboxScope, type ScopeChoice } from '../flows/inboxScope';
import { useMaskText } from '../security';
import { useT } from '../shared/i18n';
import { useBoard } from '../shared/store';
import { ActionMessage, CostChip, useAction } from '../team/common';
import { refreshTeams, useTeams, useTeamSync } from '../team/store';
import { TerminalView } from '../terminal';
import { useSessionZones } from '../zones';
import {
  Age,
  AppHeader,
  PauseStrip,
  EmptyState,
  ErrorState,
  handsClass,
  Lamp,
  LoadingState,
  dangerApproval,
  pendingQueue,
  StaleBanner,
  useBoardLoad,
  useViewsUi,
} from '../views';
import { CommandInput } from './CommandInput';
import { DoneHint } from './DoneHint';
import { CardHead, cardClass, NO_INPUT, useSizeNote } from './SessionNode';
import { teamForHandoff } from './teams';
import { waitLine, type WaitLine } from './waitLine';
import { sessionFromHash, terminalHash } from './terminalRoute';
import './canvas.css';
import './expanded.css';
import './messages';

function useHashSession(): string | null {
  const [id, setId] = useState(() => sessionFromHash(location.hash));
  useEffect(() => {
    const onChange = () => setId(sessionFromHash(location.hash));
    addEventListener('hashchange', onChange);
    return () => removeEventListener('hashchange', onChange);
  }, []);
  return id;
}

/** 回畫布：有離開時的鏡頭就還原；直接開網址進來的，改成把畫布帶到這張卡。 */
function backToCanvas(sessionId: string | null) {
  const ui = useViewsUi.getState();
  if (!ui.canvasReturn && sessionId) ui.focusSession(sessionId);
  location.hash = '#/canvas';
}

/**
 * 展開頁左邊的 session 清單（§31，GM 2026-12-06）：跟收件匣一樣依分頁看——預設只列正在看的 session
 * 所在的分頁，上方分頁標籤帶 session 數、可切別頁或全部；清單依團隊分組（團隊名稱排序），最後是單獨的。
 * 每組裡等你的排前面（順序和待處理清單相同），其他照畫布的順序。
 */
function SessionList({ currentId }: { currentId: string | null }) {
  const t = useT();
  const { sessions, approvals } = useBoard();
  const teams = useTeams((s) => s.teams);
  const members = useTeams((s) => s.members);
  const zoneOf = useSessionZones();
  const [choice, setChoice] = useState<ScopeChoice>(null);
  const visible = sessions.filter((s) => !s.archived);
  const viewing = visible.find((s) => s.id === currentId);
  const scope = useInboxScope(choice, viewing ? zoneOf(viewing) : undefined);
  // 切到別的 session（網址變）時回到跟著它的分頁。
  useEffect(() => setChoice(null), [currentId]);
  const inZone = visible.filter((s) => scope.inScope({ sessionId: s.id }));
  const counts = countByZone(visible, (s) => zoneOf(s));
  const queue = pendingQueue(inZone, approvals);
  const queued = new Set(queue.map((s) => s.id));
  const ordered = [...queue, ...inZone.filter((s) => !queued.has(s.id))];
  const groups = groupByTeam(ordered, teams, members);
  return (
    <nav className="xpand-list" aria-label={t('canvas.full.list')}>
      <button onClick={() => backToCanvas(currentId)} data-testid="full-back">
        ← {t('canvas.full.back')}
      </button>
      <InboxZoneBar
        zoneId={scope.zoneId}
        counts={counts}
        onPick={setChoice}
        current={viewing ? zoneOf(viewing) : undefined}
        testIdPrefix="full-zone"
      />
      {groups.map((group) => (
        <section
          key={group.key}
          className="xpand-group"
          aria-labelledby={`full-group-${group.key}`}
          data-testid={`full-group-${group.key}`}
        >
          <h3 id={`full-group-${group.key}`}>
            {group.name ?? t('canvas.full.solo')}
            <span className="n num">{group.sessions.length}</span>
          </h3>
          <ul>
            {group.sessions.map((s) => (
              <li key={s.id}>
                <a
                  className={`xpand-item hands-host ${handsClass(s.permissionMode)}`}
                  href={terminalHash(s.id)}
                  aria-current={s.id === currentId ? 'page' : undefined}
                  data-testid={`full-item-${s.id}`}
                >
                  <span className="head">
                    <Lamp status={s.status} detail={s.statusDetail} awaiting={s.awaiting} />
                    <Age session={s} />
                  </span>
                  <span className="title">{s.name}</span>
                  <WaitLineText line={waitLine(s, firstApproval(approvals, s.id))} />
                </a>
              </li>
            ))}
          </ul>
        </section>
      ))}
      {groups.length === 0 && <p className="hint">{t('canvas.full.zoneEmpty')}</p>}
    </nav>
  );
}

/** 同一 session 有好幾筆在等：危險指令優先，其餘取最早的一筆（和審核卡同一個）。 */
function firstApproval(approvals: readonly Approval[], sessionId: string): Approval | undefined {
  return (
    dangerApproval(approvals, sessionId) ??
    approvals
      .filter((a) => a.sessionId === sessionId)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt))[0]
  );
}

/** 清單項目的一行說明（§31.1）：等你決定的標「等你」，其他是最後一行輸出（淡色）。遮蔽照設定。 */
function WaitLineText({ line }: { line: WaitLine | null }) {
  const t = useT();
  const mask = useMaskText();
  if (!line) return null;
  const text =
    line.kind === 'tool'
      ? line.text
        ? `${line.tool}：${mask(line.text)}`
        : line.tool
      : line.kind === 'plan'
        ? t('canvas.full.waitPlan', { text: mask(line.text) })
        : line.kind === 'question'
          ? t('canvas.full.waitQuestion', { text: mask(line.text) })
          : mask(line.text);
  return (
    <span className={`wait${line.kind === 'text' ? '' : ' asks'}`} title={text}>
      {text}
    </span>
  );
}

/** 依團隊分組（同時在幾個團隊的算名稱排序第一個，和分頁歸屬同一套），團隊照名稱排，單獨的放最後。 */
function groupByTeam(
  ordered: readonly Session[],
  teams: readonly Team[],
  members: readonly TeamMember[],
): { key: string; name: string | null; sessions: Session[] }[] {
  const byName = [...teams].sort((a, b) => a.name.localeCompare(b.name));
  const teamOf = (id: string) => {
    const ids = new Set(members.filter((m) => m.sessionId === id).map((m) => m.teamId));
    return byName.find((x) => ids.has(x.id)) ?? null;
  };
  const groups = new Map<string, { key: string; name: string | null; sessions: Session[] }>();
  for (const team of byName) groups.set(team.id, { key: team.id, name: team.name, sessions: [] });
  const solo = { key: 'solo', name: null, sessions: [] as Session[] };
  for (const s of ordered) {
    const team = teamOf(s.id);
    (team ? groups.get(team.id)! : solo).sessions.push(s);
  }
  return [...groups.values(), solo].filter((g) => g.sessions.length > 0);
}

function HandoffBox({ session }: { session: Session }) {
  const t = useT();
  const backend = useBoard((s) => s.backend);
  const sessions = useBoard((s) => s.sessions);
  const rules = useTeams((s) => s.rules);
  const members = useTeams((s) => s.members);
  const [to, setTo] = useState('');
  const [trigger, setTrigger] = useState<HandoffRule['trigger']>('on_done');
  const { busy, message, run, setMessage } = useAction();
  const outgoing = rules.filter((r) => r.fromSessionId === session.id);
  const targets = sessions.filter((s) => s.id !== session.id && !s.archived);
  const nameOf = (id: string) => sessions.find((s) => s.id === id)?.name ?? t('team.rules.gone');

  const add = () => {
    // 和畫布拖線同一條規則：來源所屬的團隊優先，其次目標。
    const teamId = teamForHandoff(session.id, to, members);
    if (!teamId) {
      setMessage({ text: t('canvas.handoff.noTeam'), failed: true });
      return;
    }
    void run(async () => {
      // 先關著：開啟才會花額度，要使用者自己按（STYLE.md 規則三之二）。
      await backend.createHandoffRule(teamId, {
        fromSessionId: session.id,
        trigger,
        action: { toSessionId: to },
        enabled: false,
      });
      await refreshTeams(backend);
      setTo('');
      return t('canvas.full.handoffAdded');
    });
  };
  const toggle = (rule: HandoffRule) =>
    void run(async () => {
      await backend.updateHandoffRule(rule.id, { enabled: !rule.enabled });
      await refreshTeams(backend);
    });

  return (
    <section className="xpand-panel" aria-labelledby="full-handoff" data-testid="full-handoff">
      <h3 id="full-handoff">{t('canvas.full.handoff')}</h3>
      {outgoing.length > 0 && (
        <ul className="xpand-rules">
          {outgoing.map((rule) => (
            <li key={rule.id} data-testid={`full-rule-${rule.id}`}>
              <div>
                → <b>{nameOf(rule.action.toSessionId)}</b>{' '}
                <span className="sub">{t(`canvas.handoff.${rule.trigger}`)}</span>
              </div>
              <div className="xpand-row">
                <button
                  className="sm"
                  aria-pressed={rule.enabled}
                  disabled={busy}
                  onClick={() => toggle(rule)}
                >
                  {rule.enabled ? t('team.rules.on') : t('team.rules.off')}
                </button>
                <CostChip />
              </div>
            </li>
          ))}
        </ul>
      )}
      <div className="xpand-row">
        <select
          className="sm"
          aria-label={t('team.rules.to')}
          value={to}
          onChange={(e) => setTo(e.target.value)}
        >
          <option value="">{t('team.rules.to')}</option>
          {targets.map((s) => (
            <option key={s.id} value={s.id}>
              {s.name}
            </option>
          ))}
        </select>
        <select
          className="sm"
          aria-label={t('team.rules.trigger')}
          value={trigger}
          onChange={(e) => setTrigger(e.target.value as HandoffRule['trigger'])}
        >
          {/* 回覆含標記要填標記字串，在團隊工作台建立。 */}
          {HandoffTrigger.options
            .filter((option) => option !== 'on_marker')
            .map((option) => (
              <option key={option} value={option}>
                {t(`canvas.handoff.${option}`)}
              </option>
            ))}
        </select>
        <button className="sm" disabled={busy || to === ''} onClick={add}>
          {t('canvas.full.handoffAdd')}
        </button>
      </div>
      <p className="sub">{t('canvas.full.handoffHint')}</p>
      <ActionMessage message={message} />
    </section>
  );
}

function EscButton({ session }: { session: Session }) {
  const t = useT();
  const backend = useBoard((s) => s.backend);
  const connected = useBoard((s) => s.connected);
  const [msg, setMsg] = useState('');
  useEffect(() => setMsg(''), [session.id]);
  return (
    <>
      <button
        className="sm"
        disabled={!connected || NO_INPUT.includes(session.status)}
        onClick={() => {
          backend.terminal.send({
            type: 'terminal.signal',
            sessionId: session.id,
            signal: 'escape',
          });
          setMsg(t('canvas.act.escSent'));
        }}
      >
        {t('canvas.act.esc')}
      </button>
      {msg && (
        <span className="msg" role="status">
          {msg}
        </span>
      )}
    </>
  );
}

function Expanded({ session }: { session: Session }) {
  const t = useT();
  const mask = useMaskText();
  const backend = useBoard((s) => s.backend);
  const canType = !NO_INPUT.includes(session.status);
  const size = useSizeNote();
  return (
    <article className={cardClass('xpand-card', session)} data-testid={`full-${session.id}`}>
      <header>
        <CardHead session={session} />
        <div className="term-acts">
          <EscButton session={session} />
        </div>
      </header>
      <DoneHint session={session} />
      <div className="xpand-body">
        {/* xterm 外框之內不疊任何東西（規則三之一）。 */}
        <div className="term-slot xpand-term" data-testid="terminal-slot">
          {session.status === 'offline' ? (
            // 失聯的機器沒有串流可接，維持凍結的最後畫面（規則四）。
            <pre className="tail">{mask(session.lastLines.join('\n'))}</pre>
          ) : (
            <TerminalView
              key={session.id}
              sessionId={session.id}
              stream={backend.terminal}
              autoFocus
              onSizeOwnerChange={size.onSizeOwnerChange}
            />
          )}
        </div>
        <aside className="xpand-side" aria-label={t('canvas.full.side')}>
          <SessionReviewCards sessionId={session.id} />
          {/* 資料夾不是 git 時的 git init（§24.5，只有 owner）。 */}
          <SessionGitInitPanel key={session.id} session={session} />
          {/* 補救：拿掉推理強度與備援、模型清回預設（§26.10，只有 owner、已結束的）。 */}
          <SessionModelPanel key={`model-${session.id}`} session={session} />
          <HandoffBox session={session} />
        </aside>
      </div>
      {size.note}
      {canType && <CommandInput session={session} />}
    </article>
  );
}

export function TerminalPage() {
  const t = useT();
  const load = useBoardLoad();
  useTeamSync();
  const backend = useBoard((s) => s.backend);
  useNotGitEvents(backend);
  const sessionId = useHashSession();
  const connected = useBoard((s) => s.connected);
  const session = useBoard((s) => s.sessions.find((x) => x.id === sessionId && !x.archived));

  // 頁首的「下一個等我的」只會框選卡片；在這頁時要真的回到畫布才看得到。
  useEffect(
    () =>
      useViewsUi.subscribe((state, prev) => {
        if (state.pendingFocus !== null && state.pendingFocus !== prev.pendingFocus) {
          location.hash = '#/canvas';
        }
      }),
    [],
  );

  let body;
  if (load.status === 'error') {
    body = (
      <ErrorState text={t('views.error.board', { detail: load.detail })} onRetry={load.retry} />
    );
  } else if (load.status === 'loading') {
    body = <LoadingState />;
  } else if (!session) {
    body = (
      <EmptyState
        text={t('canvas.full.missing')}
        action={<button onClick={() => backToCanvas(null)}>{t('canvas.full.back')}</button>}
      />
    );
  } else {
    body = <Expanded session={session} />;
  }

  return (
    <div className={`shell${connected ? '' : ' is-stale'}`}>
      <AppHeader />
      {!connected && <StaleBanner />}
      <PauseStrip />
      <div className="board xpand">
        <SessionList currentId={sessionId} />
        <main className="main xpand-main">{body}</main>
      </div>
    </div>
  );
}
