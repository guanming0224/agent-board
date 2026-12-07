// 每日／每週摘要（GM 2026-12-06，CONTRACTS §33）：置中次畫面 `#/summary`（手機是全螢幕頁），從側欄或手機收件匣頂部打開。
// 選「今天／近 7 天」；依分頁分組：新開、結束、封存的 session 數、各團隊完成的任務、等你決定的次數、卡住或錯誤的 session、token。
// 只讀 hub 既有資料的彙整（GET /api/summary、GET /api/usage），不呼叫任何模型。
import { useCallback, useEffect, useState } from 'react';
import type { Summary, SummaryTrouble, UsageReport } from '@agent-board/protocol';
import { terminalHash } from '../canvas/terminalRoute';
import { useMaskText } from '../security';
import { useLocale, useT } from '../shared/i18n';
import { useBoard } from '../shared/store';
import { Seg } from '../usage/parts';
import { conversation } from '../usage/model';
import { closeModal } from '../views/overlayStore';
import { formatTokens, formatTokensFull } from '../views/usage';
import { useViewsUi } from '../views/uiStore';
import {
  summaryTotals,
  summaryWindow,
  timeZoneMismatches,
  tokensByZone,
  usagePeriod,
  zoneQuiet,
  type SummaryRange,
} from './model';
import './messages';
import '../usage/usage.css';
import './summary.css';

const REFRESH_MS = 60_000;
const PHONE_QUERY = '(max-width: 640px)';

type Loaded<T> =
  { state: 'loading' } | { state: 'ready'; data: T } | { state: 'error'; detail: string };

const errorDetail = (e: unknown) => (e instanceof Error ? e.message : String(e));

function useSummaryData(range: SummaryRange): {
  summary: Loaded<Summary>;
  usage: Loaded<UsageReport>;
  reload: () => void;
} {
  const backend = useBoard((s) => s.backend);
  const [summary, setSummary] = useState<Loaded<Summary>>({ state: 'loading' });
  const [usage, setUsage] = useState<Loaded<UsageReport>>({ state: 'loading' });
  const [tick, setTick] = useState(0);
  const [shown, setShown] = useState(range);
  // 換期間時先清掉舊期間的數字（重新整理同一個期間則保留畫面，不閃白）。
  if (shown !== range) {
    setShown(range);
    setSummary({ state: 'loading' });
  }
  useEffect(() => {
    let live = true;
    const { from, to } = summaryWindow(range, new Date());
    backend.summary(from, to).then(
      (data) => live && setSummary({ state: 'ready', data }),
      (e: unknown) => live && setSummary({ state: 'error', detail: errorDetail(e) }),
    );
    backend.usageReport().then(
      (data) => live && setUsage({ state: 'ready', data }),
      (e: unknown) => live && setUsage({ state: 'error', detail: errorDetail(e) }),
    );
    const timer = setTimeout(() => setTick((n) => n + 1), REFRESH_MS);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [backend, range, tick]);
  return { summary, usage, reload: useCallback(() => setTick((n) => n + 1), []) };
}

/** 點卡住／錯誤的 session：桌面在畫布上聚焦那張卡；手機開全螢幕終端機；已封存的開封存頁。 */
function openSession(sessionId: string, archived: boolean): void {
  if (archived) {
    location.hash = `#/archive/${encodeURIComponent(sessionId)}`;
    return;
  }
  if (typeof matchMedia !== 'undefined' && matchMedia(PHONE_QUERY).matches) {
    location.hash = terminalHash(sessionId);
    return;
  }
  useViewsUi.getState().focusSession(sessionId);
  closeModal();
}

function Stat({ label, value, testId }: { label: string; value: string | number; testId: string }) {
  return (
    <div className="summary-stat" data-testid={testId}>
      <dt>{label}</dt>
      <dd className="num">{value}</dd>
    </div>
  );
}

function TroubleList({ items }: { items: readonly SummaryTrouble[] }) {
  const t = useT();
  const { locale } = useLocale();
  const mask = useMaskText();
  const live = useBoard((s) => s.sessions);
  if (items.length === 0) return <p className="hint">{t('summary.troubleNone')}</p>;
  return (
    <ul className="summary-trouble">
      {items.map((item) => {
        const archived = !live.some((s) => s.id === item.sessionId);
        return (
          <li key={item.sessionId} data-testid={`summary-trouble-${item.sessionId}`}>
            <button
              type="button"
              className="link"
              onClick={() => openSession(item.sessionId, archived)}
            >
              {mask(item.name)}
            </button>
            <span className={`chip summary-st st-${item.status}`}>
              {t(`summary.trouble.${item.status}`)}
            </span>
            {item.count > 1 && (
              <span className="hint-inline">{t('summary.trouble.times', { n: item.count })}</span>
            )}
            <time className="hint-inline" dateTime={item.at}>
              {new Date(item.at).toLocaleString(locale, {
                month: 'numeric',
                day: 'numeric',
                hour: '2-digit',
                minute: '2-digit',
                hour12: false,
              })}
            </time>
            {item.still && <span className="you-text">{t('summary.trouble.still')}</span>}
          </li>
        );
      })}
    </ul>
  );
}

function Detail({
  summary,
  usage,
  range,
}: {
  summary: Summary;
  usage: Loaded<UsageReport>;
  range: SummaryRange;
}) {
  const t = useT();
  const { locale } = useLocale();
  const mask = useMaskText();
  const byZone =
    usage.state === 'ready' ? tokensByZone(usage.data, usagePeriod(range, new Date())) : null;
  const tokenText = (zoneId: string | null): string => {
    if (usage.state === 'loading') return '…';
    if (!byZone) return t('summary.tokens.failed');
    const counts = byZone.get(zoneId);
    return counts ? formatTokens(conversation(counts), locale) : t('summary.tokens.none');
  };
  const tokenOf = (zoneId: string | null) => {
    const counts = byZone?.get(zoneId);
    return counts ? conversation(counts) : 0;
  };
  const totals = summaryTotals(summary);
  const allTokens = byZone ? [...byZone.values()].reduce((a, c) => a + conversation(c), 0) : null;
  const busy = summary.zones.filter((z) => !zoneQuiet(z, tokenOf(z.zoneId)));
  const quiet = summary.zones.filter((z) => zoneQuiet(z, tokenOf(z.zoneId)));
  const outside = tokenOf(null);
  return (
    <>
      <section className="usage-card summary-total" data-testid="summary-total">
        <h3>{t('summary.total')}</h3>
        <dl className="summary-stats">
          <Stat
            label={t('summary.created')}
            value={totals.created}
            testId="summary-total-created"
          />
          <Stat label={t('summary.ended')} value={totals.ended} testId="summary-total-ended" />
          <Stat
            label={t('summary.archived')}
            value={totals.archived}
            testId="summary-total-archived"
          />
          <Stat
            label={t('summary.decisions')}
            value={totals.decisions}
            testId="summary-total-decisions"
          />
          <Stat
            label={t('summary.tasksDone')}
            value={totals.tasksDone}
            testId="summary-total-tasks"
          />
          <Stat
            label={t('summary.trouble')}
            value={totals.trouble}
            testId="summary-total-trouble"
          />
          <Stat
            label={t('summary.tokens')}
            value={
              allTokens === null
                ? usage.state === 'loading'
                  ? '…'
                  : t('summary.tokens.failed')
                : formatTokens(allTokens, locale)
            }
            testId="summary-total-tokens"
          />
        </dl>
      </section>
      {busy.map((zone) => (
        <section
          key={zone.zoneId}
          className="usage-card summary-zone"
          aria-labelledby={`summary-zone-h-${zone.zoneId}`}
          data-testid={`summary-zone-${zone.zoneId}`}
        >
          <h3 id={`summary-zone-h-${zone.zoneId}`}>{zone.name}</h3>
          <dl className="summary-stats">
            <Stat label={t('summary.created')} value={zone.created} testId="summary-created" />
            <Stat label={t('summary.ended')} value={zone.ended} testId="summary-ended" />
            <Stat label={t('summary.archived')} value={zone.archived} testId="summary-archived" />
            <Stat
              label={t('summary.decisions')}
              value={zone.decisions}
              testId="summary-decisions"
            />
            <Stat
              label={t('summary.tokens')}
              value={tokenText(zone.zoneId)}
              testId="summary-tokens"
            />
          </dl>
          <div className="summary-cols">
            <div>
              <h4>{t('summary.teams')}</h4>
              {zone.teams.length === 0 ? (
                <p className="hint">{t('summary.noTeams')}</p>
              ) : (
                <ul className="summary-teams">
                  {zone.teams.map((team) => (
                    <li key={team.teamId} data-testid={`summary-team-${team.teamId}`}>
                      <span>{mask(team.name)}</span>
                      <span className="num">{t('summary.team.done', { n: team.tasksDone })}</span>
                    </li>
                  ))}
                </ul>
              )}
            </div>
            <div>
              <h4>{t('summary.trouble')}</h4>
              <TroubleList items={zone.trouble} />
            </div>
          </div>
        </section>
      ))}
      {quiet.length > 0 && (
        <p className="hint summary-quiet" data-testid="summary-quiet">
          {t('summary.quietZones', { names: quiet.map((z) => z.name).join('、') })}
        </p>
      )}
      {outside > 0 && (
        <p className="hint" data-testid="summary-outside">
          {t('summary.outside')}：
          <span className="num" title={formatTokensFull(outside, locale)}>
            {formatTokens(outside, locale)}
          </span>
        </p>
      )}
      {summary.truncated && (
        <p className="hint you" role="status" data-testid="summary-truncated">
          ⚠ {t('summary.truncated')}
        </p>
      )}
      {summary.unattributed > 0 && (
        <p className="hint" data-testid="summary-unattributed">
          {t('summary.unattributed', { n: summary.unattributed })}
        </p>
      )}
      <p className="hint summary-foot">{t('summary.foot')}</p>
      {usage.state === 'ready' && <TimeZoneNote report={usage.data} />}
    </>
  );
}

/** 有機器的用量時區和瀏覽器不同：說「今天」的 token 可能差幾小時。 */
function TimeZoneNote({ report }: { report: UsageReport }) {
  const t = useT();
  const browser = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const list = timeZoneMismatches(report, browser);
  if (list.length === 0) return null;
  return (
    <p className="hint" data-testid="summary-tz">
      {t('summary.tzMismatch', {
        machines: list.map((m) => `${m.name} (${m.timeZone})`).join(t('summary.sep')),
        browser,
      })}
    </p>
  );
}

export function SummaryPage() {
  const t = useT();
  const [range, setRange] = useState<SummaryRange>('today');
  const { summary, usage, reload } = useSummaryData(range);
  return (
    <div className="page usage-page summary-page" data-testid="summary-page">
      <header className="panel-head usage-page-head">
        <h1>{t('summary.title')}</h1>
        <div className="panel-acts">
          <button type="button" className="sm" onClick={reload} data-testid="summary-refresh">
            {t('summary.refresh')}
          </button>
        </div>
      </header>
      <p className="usage-note" data-testid="summary-note">
        <span aria-hidden="true">ⓘ </span>
        {t('summary.note')}
      </p>
      <div className="usage-filters">
        <Seg
          label={t('summary.range')}
          value={range}
          options={[
            { value: 'today', label: t('summary.range.today') },
            { value: 'week', label: t('summary.range.week') },
          ]}
          onChange={setRange}
          testId="summary-range"
        />
      </div>
      {summary.state === 'error' && (
        <div className="alert" role="alert" data-testid="summary-error">
          <span aria-hidden="true">✕</span>
          <div>{t('summary.error', { detail: summary.detail })}</div>
          <button type="button" className="sm" onClick={reload}>
            {t('summary.retry')}
          </button>
        </div>
      )}
      {summary.state === 'loading' && (
        <p className="hint" role="status">
          {t('summary.loading')}
        </p>
      )}
      {summary.state === 'ready' && <Detail summary={summary.data} usage={usage} range={range} />}
    </div>
  );
}
