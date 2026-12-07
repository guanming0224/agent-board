// 收件匣「等你處理」底部的「閒置 N 天以上（k）」（GM 2026-12-06，CONTRACTS §32）。預設收起；
// 跟著收件匣選的分頁範圍（useInScope）。勾選後「封存選取的」→ 確認框 → 逐一呼叫既有的單筆封存
// （updateSession { archived: true }，和畫布卡片選單同一條路）。隊長不能在這裡勾；執行中的本來就不算閒置。不推播。
import { useMemo, useState } from 'react';
import { Dialog } from '../flows/Dialog';
import { useInScope, useZoneOf } from '../flows/inboxScope';
import { Msg, useNow, type Note } from '../flows/common';
import { stopsOnArchive } from '../flows/archive';
import { useMaskText } from '../security';
import { useT } from '../shared/i18n';
import { useBoard } from '../shared/store';
import { refreshTeams, useTeams } from '../team/store';
import { errorText } from '../views';
import { useZones } from '../zones';
import { idleItems } from './model';
import { useIdleDays } from './store';
import './messages';
import './idle.css';

export function IdleSection({ phone = false }: { phone?: boolean }) {
  const t = useT();
  const mask = useMaskText();
  const sessions = useBoard((s) => s.sessions);
  const backend = useBoard((s) => s.backend);
  const connected = useBoard((s) => s.connected);
  const members = useTeams((s) => s.members);
  const zones = useZones();
  const zoneOf = useZoneOf();
  const inScope = useInScope();
  const days = useIdleDays();
  const now = useNow();
  const [open, setOpen] = useState(false);
  const [picked, setPicked] = useState<ReadonlySet<string>>(new Set());
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<Note | null>(null);
  const [archivedCount, setArchivedCount] = useState(0);
  // 上一次沒封存成功的（GM 2026-12-07：可以一鍵重試，不用重新勾）。
  const [failed, setFailed] = useState<readonly string[]>([]);

  const items = useMemo(
    () =>
      idleItems(sessions, members, now, days).filter((item) =>
        inScope({ sessionId: item.session.id }),
      ),
    [sessions, members, now, days, inScope],
  );
  const selectable = items.filter((item) => item.blocked === null);
  // 勾過、但已經不在清單裡的（被別處封存、又動起來、換了分頁範圍）不算。
  const chosen = selectable.filter((item) => picked.has(item.session.id));
  const zoneName = (sessionId: string) => {
    const id = zoneOf({ sessionId });
    return zones.find((z) => z.id === id)?.name ?? null;
  };

  if (items.length === 0 && !note && archivedCount === 0) return null;

  const toggle = (id: string) =>
    setPicked((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  const allPicked = selectable.length > 0 && chosen.length === selectable.length;

  const archive = async (ids: readonly string[]) => {
    setConfirm(false);
    setBusy(true);
    setNote({ text: t('idle.busy') });
    const failures: { id: string; error: string }[] = [];
    let done = 0;
    // 逐一呼叫既有的單筆 API（沒有批次 API；不新增後端行為）。
    for (const id of ids) {
      try {
        await backend.updateSession(id, { archived: true });
        done += 1;
      } catch (e) {
        failures.push({ id, error: errorText(e) });
      }
    }
    setBusy(false);
    // 失敗的留著勾選，也可以直接按「重試」。
    setPicked(new Set(failures.map((f) => f.id)));
    setFailed(failures.map((f) => f.id));
    setArchivedCount((n) => n + done);
    const names = failures
      .map((f) => sessions.find((x) => x.id === f.id)?.name ?? f.id)
      .join(t('idle.sep'));
    setNote(
      failures.length > 0
        ? {
            text: t('idle.failed', { n: failures.length, names, detail: failures[0]!.error }),
            tone: 'err',
          }
        : null,
    );
    // 交接規則可能被 hub 暫停了，畫布上的線要跟著變。
    if (done > 0) refreshTeams(backend).catch(() => {});
  };
  // 重試只送現在仍然閒置、可以封存的（期間被別處封存或動起來的就不送）。
  const retryIds = failed.filter((id) => selectable.some((item) => item.session.id === id));

  const stopping = chosen.filter((item) => stopsOnArchive(item.session)).length;
  const touch = phone ? ' touch' : '';

  return (
    <section
      className={`team-activity idle-section${phone ? ' is-phone' : ''}`}
      aria-labelledby="idle-title"
      data-testid="idle-section"
    >
      <header className="activity-head">
        <h2 id="idle-title">
          <button
            type="button"
            className={`link idle-toggle${touch}`}
            aria-expanded={open}
            aria-controls="idle-body"
            aria-label={open ? t('idle.collapse') : t('idle.expand')}
            onClick={() => setOpen((v) => !v)}
            data-testid="idle-toggle"
          >
            <span aria-hidden="true">{open ? '▾' : '▸'}</span>
            {t('idle.title', { days })}
            <span className="count num" data-testid="idle-count">
              {items.length}
            </span>
          </button>
        </h2>
      </header>
      {archivedCount > 0 && (
        <p className="hint idle-done" role="status" data-testid="idle-done">
          {t('idle.done', { n: archivedCount })}{' '}
          <a href="#/settings/archived">{t('idle.restoreLink')}</a>
        </p>
      )}
      <Msg note={note} />
      {!busy && retryIds.length > 0 && note?.tone === 'err' && (
        <button
          type="button"
          className={`sm${touch}`}
          disabled={!connected}
          onClick={() => void archive(retryIds)}
          data-testid="idle-retry"
        >
          {t('idle.retry', { n: retryIds.length })}
        </button>
      )}
      {open && items.length > 0 && (
        <div id="idle-body">
          <p className="hint">{t('idle.hint', { days })}</p>
          <ul className="idle-list">
            {items.map((item) => {
              const id = item.session.id;
              const zone = zoneName(id);
              return (
                <li
                  key={id}
                  className={`idle-row${item.blocked ? ' is-blocked' : ''}`}
                  data-testid={`idle-row-${id}`}
                >
                  <label>
                    <input
                      type="checkbox"
                      checked={item.blocked === null && picked.has(id)}
                      disabled={item.blocked !== null || busy}
                      onChange={() => toggle(id)}
                      data-testid={`idle-pick-${id}`}
                    />
                    <span className="idle-name">{mask(item.session.name)}</span>
                    {zone && zones.length > 1 && <span className="chip idle-zone">{zone}</span>}
                    <span className="idle-age num" title={new Date(item.since).toLocaleString()}>
                      {t('idle.for', { n: item.days })}
                    </span>
                  </label>
                  {item.blocked === 'lead' && <p className="hint idle-why">{t('idle.lead')}</p>}
                </li>
              );
            })}
          </ul>
          <div className="idle-acts">
            {selectable.length > 0 && (
              <button
                type="button"
                className={`sm${touch}`}
                disabled={busy}
                onClick={() =>
                  setPicked(allPicked ? new Set() : new Set(selectable.map((i) => i.session.id)))
                }
                data-testid="idle-select-all"
              >
                {allPicked ? t('idle.selectNone') : t('idle.selectAll')}
              </button>
            )}
            <button
              type="button"
              className={`sm${touch}`}
              disabled={chosen.length === 0 || busy || !connected}
              onClick={() => setConfirm(true)}
              data-testid="idle-archive"
            >
              {t('idle.archive', { n: chosen.length })}
            </button>
          </div>
        </div>
      )}
      {confirm && chosen.length > 0 && (
        <Dialog
          title={t('idle.confirm.title', { n: chosen.length })}
          onClose={() => setConfirm(false)}
          testId="idle-confirm"
        >
          <ul className="archive-list">
            {chosen.map((item) => (
              <li key={item.session.id}>
                <span className="name">{mask(item.session.name)}</span>
              </li>
            ))}
          </ul>
          {stopping > 0 && <p className="hint you">{t('idle.confirm.stops', { n: stopping })}</p>}
          <p className="hint">{t('idle.confirm.restore')}</p>
          <div className="acts">
            <button
              type="button"
              className={stopping > 0 ? 'danger' : 'primary'}
              onClick={() => void archive(chosen.map((item) => item.session.id))}
              data-testid="idle-confirm-do"
            >
              {stopping > 0 ? t('idle.confirm.stopAndDo') : t('idle.confirm.do')}
            </button>
            <button type="button" onClick={() => setConfirm(false)}>
              {t('idle.confirm.cancel')}
            </button>
          </div>
        </Dialog>
      )}
    </section>
  );
}
