// 手機 PWA 收件匣：只列待處理項目，大按鈕；複雜操作回電腦（DISPATCH §5.3-6）。
import { InboxProgressHint } from '../progress/InboxHint';
import { useEffect, useRef, useState } from 'react';
import type { Approval, Machine, Project, Session, User } from '@agent-board/protocol';
import { MaskChip, useMaskText } from '../security';
import { AutoContinueNote, PhonePauseControls, WaitingBanner } from '../views';
import { ZoneChip } from '../zones';
import { useT } from '../shared/i18n';
import { useBoard } from '../shared/store';
import { SearchIcon } from '../shared/SearchIcon';
import {
  answerDecision,
  parseQuestions,
  ToolBody,
  useBlockedReason,
  useDecide,
} from './approvalParts';
import {
  callsign,
  Callsign,
  Empty,
  ErrorBox,
  handsClass,
  Lamp,
  Loading,
  ModeChip,
  Msg,
  Page,
  useCurrentUser,
  useListSettling,
  useNow,
  useProjects,
  useTargetSession,
  useTwoStep,
  WaitAge,
  Waiting,
  type Loaded,
  type Note,
} from './common';
import { codeClass, statusCode } from '../shared/status';
import { DenyForm } from './DenyForm';
import { TeamActivitySection } from './TeamActivity';
import { StaffRequestsSection } from './StaffRequests';
import { ReviewInboxSection } from '../review/ReviewInbox';
import { IdleSection } from '../idle';
import '../summary/messages';
import { summarizeTool } from './toolView';
import { isFault, workItems, type WorkItem } from './workItems';
import {
  ALL_ZONES,
  countByZone,
  InboxScopeProvider,
  InboxZoneBar,
  useInboxScope,
  useZoneOf,
  type ScopeChoice,
} from './inboxScope';

interface ItemContext {
  machines: Machine[];
  projects: Project[];
  now: number;
  me: Loaded<User | null>;
  settling: boolean;
}

function PermissionItem({
  approval,
  disabled,
  lead,
}: {
  approval: Approval;
  disabled: boolean;
  lead: boolean;
}) {
  const t = useT();
  const decide = useDecide(approval);
  const twoStep = useTwoStep();
  const [denying, setDenying] = useState(false);
  const danger = approval.kind === 'danger';
  const view = summarizeTool(approval.toolName, approval.toolInput);
  const mask = useMaskText();
  const off = disabled || decide.busy;
  const allow = () => {
    if (!danger) return void decide.decide({ behavior: 'allow', remember: false });
    twoStep.press(() => void decide.decide({ behavior: 'allow', remember: false }));
  };
  return (
    <>
      <ToolBody approval={approval} />
      {/*
       * 拒絕展開時整排「允許一次／拒絕」收起（審查 blocker）：不然「允許一次」會補到剛才「拒絕」的格子，
       * 連點兩下「拒絕」第二下就變成允許；危險指令也不會同時有兩顆紅鈕。
       */}
      {!denying && (
        <div className="big">
          <button
            type="button"
            className={`${danger ? 'danger' : lead ? 'primary' : 'cue'} act`}
            disabled={off}
            onClick={allow}
          >
            {twoStep.armed ? t('flows.review.confirmAgain') : t('flows.review.allowOnce')}
          </button>
          <button
            type="button"
            className="act"
            disabled={off}
            aria-expanded={false}
            onClick={() => {
              twoStep.disarm();
              setDenying(true);
            }}
          >
            {t('flows.review.deny')}
          </button>
        </div>
      )}
      {twoStep.armed && (
        <div className="armed" role="status">
          <div>{t('flows.review.armedHint')}</div>
          {(view.kind === 'command' || view.kind === 'raw') && (
            <pre className="command">{mask(view.text)}</pre>
          )}
        </div>
      )}
      {denying && (
        <DenyForm phone disabled={off} decide={decide} onCancel={() => setDenying(false)} />
      )}
      <Msg note={decide.note} />
    </>
  );
}

function ReplyBox({
  options,
  disabled,
  onSend,
  note,
  setNote,
}: {
  options: string[];
  disabled: boolean;
  onSend: (text: string) => void;
  note: Note | null;
  setNote: (note: Note | null) => void;
}) {
  const t = useT();
  const [text, setText] = useState('');
  const [invalid, setInvalid] = useState(false);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const send = () => {
    const value = text.trim();
    if (!value) {
      setInvalid(true);
      setNote({ text: t('flows.review.answerRequired'), tone: 'err' });
      inputRef.current?.focus();
      return;
    }
    onSend(value);
    setText('');
  };
  return (
    <>
      {options.length > 0 && (
        // 先選（選中反白）再按「送出回答」（GM Q3）：手機以前按了選項直接送出，看錯 session 也收不回。
        <div className="big options" role="group" aria-label={t('flows.review.options')}>
          {options.map((option) => (
            <button
              type="button"
              key={option}
              className="wide"
              aria-pressed={text === option}
              disabled={disabled}
              onClick={() => {
                setText(option);
                setInvalid(false);
              }}
            >
              {option}
            </button>
          ))}
        </div>
      )}
      <textarea
        ref={inputRef}
        className="field-input"
        rows={2}
        value={text}
        aria-label={t('flows.review.answer')}
        aria-invalid={invalid}
        placeholder={t('flows.review.answer')}
        onChange={(e) => {
          setText(e.target.value);
          setInvalid(false);
        }}
      />
      <div className="big">
        {/* 開始填了（選了選項或打了字）就是主按鈕；還沒填時用代碼色框，畫面上不會一排白色（GM Q2）。 */}
        <button
          type="button"
          className={`${text.trim() ? 'primary' : 'cue'} act wide`}
          disabled={disabled}
          onClick={send}
        >
          {t('flows.review.sendAnswer')}
        </button>
      </div>
      <Msg note={note} />
    </>
  );
}

function QuestionItem({ approval, disabled }: { approval: Approval; disabled: boolean }) {
  const mask = useMaskText();
  const decide = useDecide(approval);
  const questions = parseQuestions(approval);
  // 多題的提問一鍵按不完，只能打字一次回答；單題才給選項按鈕。
  const options = questions.length === 1 ? (questions[0]?.options ?? []) : [];
  return (
    <>
      {questions.map((q) => (
        <p key={q.question} className="body-text">
          {mask(q.question)}
        </p>
      ))}
      <ReplyBox
        options={options}
        disabled={disabled || decide.busy}
        note={decide.note}
        setNote={decide.setNote}
        onSend={(text) => void decide.decide(answerDecision(text))}
      />
    </>
  );
}

function SessionReply({ session, disabled }: { session: Session; disabled: boolean }) {
  const t = useT();
  const { backend } = useBoard();
  const [note, setNote] = useState<Note | null>(null);
  const mask = useMaskText();
  return (
    <>
      <pre className="command">{mask(session.lastLines.join('\n'))}</pre>
      <ReplyBox
        options={[]}
        disabled={disabled}
        note={note}
        setNote={setNote}
        onSend={(text) => {
          backend.sendPrompt(session.id, text);
          setNote({ text: t('flows.review.sent') });
        }}
      />
    </>
  );
}

function InboxItem({
  item,
  context,
  targeted,
  lead,
}: {
  item: WorkItem;
  context: ItemContext;
  targeted: boolean;
  /** 排第一的（＝「下一個等我的」）：允許鈕用白色主按鈕，其他卡用代碼色框（GM Q2）。 */
  lead: boolean;
}) {
  const t = useT();
  const itemRef = useRef<HTMLElement>(null);
  // 從推播通知點進來：只在變成目標時捲到那一項，之後的資料更新不再搶畫面。
  useEffect(() => {
    if (!targeted) return;
    itemRef.current?.scrollIntoView({ block: 'center' });
    itemRef.current?.focus({ preventScroll: true });
  }, [targeted]);
  const { approval, session } = item;
  const machine = context.machines.find((m) => m.id === session?.machineId);
  const blocked = useBlockedReason(session !== null, machine, approval, context.me);
  const disabled = blocked !== null || context.settling;
  const fault = isFault(item);
  const gone = machine !== undefined && !machine.online;

  let body;
  if (approval?.kind === 'permission' || approval?.kind === 'danger') {
    body = <PermissionItem approval={approval} disabled={disabled} lead={lead} />;
  } else if (approval?.kind === 'question') {
    body = <QuestionItem approval={approval} disabled={disabled} />;
  } else if (session?.status === 'waiting_input') {
    body = <SessionReply session={session} disabled={disabled} />;
  } else {
    body = (
      <p className="back">
        {t(approval?.kind === 'plan' ? 'flows.inbox.planBack' : 'flows.inbox.back')}
      </p>
    );
  }

  return (
    <article
      ref={itemRef}
      tabIndex={-1}
      // 卡片外框跟狀態代碼同色（STYLE 規則一，和畫布上同一張卡一樣）：--sc 由 c-<code> 給。
      className={`inbox-item ${codeClass(statusCode({ status: item.status, statusDetail: null }))} ${session ? handsClass(session.permissionMode) : ''}${fault ? ' is-fault' : ''}${gone ? ' gone' : ''}${targeted ? ' targeted' : ''}`}
      data-testid={`inbox-${item.key}`}
    >
      {approval?.kind === 'danger' && (
        <div className="alert" role="alert">
          <span aria-hidden="true">⛔</span>
          <div className="alert-body">
            <div>
              {t('flows.review.dangerHit')}{' '}
              {approval.matchedRule && <Callsign text={approval.matchedRule} />}
            </div>
          </div>
        </div>
      )}
      <div className="sign">
        {session ? (
          <>
            <Callsign text={callsign(session, context.machines, context.projects)} />
            <ZoneChip session={session} />
            <ModeChip mode={session.permissionMode} />
            <AutoContinueNote session={session} />
          </>
        ) : (
          <Callsign text={t('flows.review.unknownSession')} />
        )}
      </div>
      {/* 屬於有進度卡的團隊：呼號下一行淡色「下一步：…」，點了展開整張卡（P3 §1.6）。 */}
      {session && <InboxProgressHint session={session} />}
      <div className="head">
        <Lamp status={item.status} badge />
        {session && <span className="title">{session.name}</span>}
        <WaitAge since={item.since} now={context.now} />
      </div>
      {blocked && <p className="blocked">{blocked}</p>}
      {body}
    </article>
  );
}

export function InboxPage() {
  const t = useT();
  const board = useBoard();
  const projects = useProjects();
  const me = useCurrentUser();
  const target = useTargetSession();
  const now = useNow();
  const allItems = workItems(board);
  // 依分頁看、兩頁（§30，同桌機抽屜）：預設只看目前分頁；告知類放「動態」頁。
  const [tab, setTab] = useState<'waiting' | 'activity'>('waiting');
  const [scopeChoice, setScopeChoice] = useState<ScopeChoice>(null);
  const scope = useInboxScope(scopeChoice);
  const zoneOf = useZoneOf();
  const itemSession = (item: WorkItem) => item.approval?.sessionId ?? item.session?.id ?? null;
  const items = allItems.filter((item) => scope.inScope({ sessionId: itemSession(item) }));
  const elsewhere = allItems.length - items.length;
  const unreadActivity = [...(board.teamActivity ?? []), ...(board.staffActivity ?? [])].filter(
    (a) => !a.read,
  );
  const unreadInScope = unreadActivity.filter((a) =>
    scope.inScope({ teamId: a.teamId, sessionId: a.leadSessionId }),
  ).length;
  const counts =
    tab === 'waiting'
      ? countByZone(allItems, (item) => zoneOf({ sessionId: itemSession(item) }))
      : countByZone(unreadActivity, (a) =>
          zoneOf({ teamId: a.teamId, sessionId: a.leadSessionId }),
        );
  // 推播指到別的分頁的那一項：切到那個分頁看。
  useEffect(() => {
    if (!target) return;
    setTab('waiting');
    const zone = zoneOf({ sessionId: target });
    if (zone !== null && !scope.inScope({ sessionId: target })) setScopeChoice(zone);
  }, [target]);
  // 推播只帶 session id；同一個 session 有多項時指向排最前面的那項。
  const targetKey = items.find(
    (item) => (item.approval?.sessionId ?? item.session?.id) === target,
  )?.key;
  const settling = useListSettling(items.map((item) => item.key).join('|'));
  const context: ItemContext = {
    machines: board.machines,
    projects: projects.data ?? [],
    now,
    me,
    settling,
  };

  return (
    <Page narrow>
      <header className="page-head">
        <h1>{t('flows.inbox.title')}</h1>
        <span className="waiting-slot">
          <Waiting count={allItems.length} />
        </span>
        {/* 全域搜尋（P3 §3.4）：手機的入口在收件匣頂部，開全螢幕搜尋頁。 */}
        <a
          className="button icon touch inbox-search"
          href="#/search"
          aria-label={t('flows.inbox.search')}
          title={t('flows.inbox.search')}
          data-testid="inbox-search"
        >
          <SearchIcon />
        </a>
        {/* 每日摘要（§33）：手機的入口在收件匣頂部，開全螢幕頁。 */}
        <a
          className="button touch inbox-summary"
          href="#/summary"
          title={t('summary.open')}
          data-testid="inbox-summary"
        >
          {t('summary.openShort')}
        </a>
        <MaskChip />
      </header>
      <WaitingBanner />
      <PhonePauseControls />
      {projects.error && (
        <ErrorBox
          what={t('flows.error.projects', { error: projects.error })}
          how={t('flows.error.projectsHow')}
          onRetry={projects.reload}
        />
      )}
      <div className="inbox-tabs" role="tablist" aria-label={t('flows.inbox.tabs.aria')}>
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'waiting'}
          className="inbox-tab touch"
          onClick={() => setTab('waiting')}
          data-testid="inbox-tab-waiting"
        >
          {t('flows.inbox.tabs.waiting')}
          <span className="count num">{items.length}</span>
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'activity'}
          className="inbox-tab touch"
          onClick={() => setTab('activity')}
          data-testid="inbox-tab-activity"
        >
          {t('flows.inbox.tabs.activity')}
          {unreadInScope > 0 && <span className="count num">{unreadInScope}</span>}
        </button>
      </div>
      <InboxZoneBar zoneId={scope.zoneId} counts={counts} onPick={setScopeChoice} />
      <InboxScopeProvider value={scope.inScope}>
        {tab === 'activity' ? (
          <div className="inbox-activity" role="tabpanel" data-testid="inbox-activity">
            <TeamActivitySection />
            {unreadInScope === 0 && (
              <p className="hint" data-testid="inbox-activity-none">
                {t('flows.inbox.activityNone')}
              </p>
            )}
            <p className="inbox-summary-link">
              <a href="#/summary" data-testid="inbox-summary-link">
                {t('summary.open')} →
              </a>
            </p>
          </div>
        ) : (
          <div role="tabpanel">
            {scope.zoneId !== null && elsewhere > 0 && (
              <p className="triage-note inbox-elsewhere" data-testid="inbox-elsewhere">
                {t('flows.inbox.elsewhere', { n: elsewhere })}{' '}
                <button
                  type="button"
                  className="link touch"
                  onClick={() => setScopeChoice(ALL_ZONES)}
                  data-testid="inbox-elsewhere-all"
                >
                  {t('flows.inbox.zones.showAll')}
                </button>
              </p>
            )}
            {projects.loading && !projects.data ? (
              <Loading />
            ) : items.length === 0 ? (
              <Empty title={t('flows.waiting.none')} next={t('flows.inbox.emptyNext')} />
            ) : (
              <div className="phone">
                {items.map((item, i) => (
                  <InboxItem
                    key={item.key}
                    item={item}
                    context={context}
                    targeted={item.key === targetKey}
                    lead={i === 0}
                  />
                ))}
              </div>
            )}
            <StaffRequestsSection owner={me.data?.role === 'owner'} />
            <ReviewInboxSection />
            <IdleSection phone />
          </div>
        )}
      </InboxScopeProvider>
    </Page>
  );
}
