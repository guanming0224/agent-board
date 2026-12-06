// 收件匣依分頁（工作區）分開看（CONTRACTS §30，GM 2026-12-06）：預設只看目前畫布所在的分頁，
// 頂部一排分頁標籤帶各自的數量，點一下看那一頁，另有「全部分頁」。只有一個分頁時整排不出現。
// 篩選條件用 context 傳給收件匣裡的各區塊（加開申請、交叉審查、團隊動態），沒有 provider 時一律全部顯示。
import { createContext, useContext, useMemo } from 'react';
import { DEFAULT_ZONE_ID, type Session } from '@agent-board/protocol';
import { useT } from '../shared/i18n';
import { useBoard } from '../shared/store';
import { useTeams } from '../team/store';
import { useCurrentZoneId, useZones } from '../zones';
import { zoneOfSession } from '../zones/model';

/** 某一項在不在目前看的範圍：給得出團隊就看團隊所在分頁，否則看 session 所在分頁；兩個都沒有就算在。 */
export type InScope = (ref: { teamId?: string | null; sessionId?: string | null }) => boolean;

const ScopeContext = createContext<InScope | null>(null);
export const InboxScopeProvider = ScopeContext.Provider;

const everything: InScope = () => true;

export function useInScope(): InScope {
  return useContext(ScopeContext) ?? everything;
}

/** 'all'＝全部分頁；null＝跟著目前畫布的分頁；其他是指定的分頁 id。 */
export type ScopeChoice = string | null;
export const ALL_ZONES = 'all';

/** 查一項屬於哪個分頁（團隊優先，跟畫布同一套規則）。 */
export function useZoneOf(): (ref: {
  teamId?: string | null;
  sessionId?: string | null;
}) => string | null {
  const sessions = useBoard((s) => s.sessions);
  const teams = useTeams((s) => s.teams);
  const members = useTeams((s) => s.members);
  return useMemo(() => {
    const byId = new Map(sessions.map((s) => [s.id, s]));
    return ({ teamId, sessionId }) => {
      if (teamId) {
        const team = teams.find((x) => x.id === teamId);
        if (team) return team.zoneId ?? DEFAULT_ZONE_ID;
      }
      const session: Pick<Session, 'id' | 'zoneId'> | undefined = sessionId
        ? byId.get(sessionId)
        : undefined;
      return session ? zoneOfSession(session, teams, members) : null;
    };
  }, [sessions, teams, members]);
}

/** 解析使用者的選擇：指定的分頁被刪了就回到目前分頁；只有一個分頁時一律全部。 */
export function useInboxScope(
  choice: ScopeChoice,
  /** 哪個算「目前」（預設目前畫布的分頁）。 */
  currentProp?: string,
): {
  zoneId: string | null;
  inScope: InScope;
  multi: boolean;
} {
  const zones = useZones();
  const canvasZone = useCurrentZoneId();
  const current = currentProp ?? canvasZone;
  const zoneOf = useZoneOf();
  const multi = zones.length > 1;
  const zoneId = !multi
    ? null
    : choice === ALL_ZONES
      ? null
      : choice !== null && zones.some((z) => z.id === choice)
        ? choice
        : current;
  const inScope = useMemo<InScope>(() => {
    if (zoneId === null) return everything;
    return (ref) => {
      const zone = zoneOf(ref);
      return zone === null || zone === zoneId;
    };
  }, [zoneId, zoneOf]);
  return { zoneId, inScope, multi };
}

/**
 * 分頁標籤列：「目前」的分頁排第一（標「目前」），其他照頂部列的順序；最後「全部分頁」。
 * counts：每個分頁的數量（等你處理頁是等你的數量，動態頁是未讀數，展開頁是 session 數）。
 * current：哪個算「目前」（預設目前畫布的分頁；展開頁給正在看的 session 所在分頁）。
 * 收件匣與展開頁（§31）共用；testId 前綴分開。
 */
export function InboxZoneBar({
  zoneId,
  counts,
  onPick,
  current: currentProp,
  testIdPrefix = 'inbox-zone',
}: {
  zoneId: string | null;
  counts: ReadonlyMap<string, number>;
  onPick: (choice: ScopeChoice) => void;
  current?: string;
  testIdPrefix?: string;
}) {
  const t = useT();
  const zones = useZones();
  const canvasZone = useCurrentZoneId();
  const current = currentProp ?? canvasZone;
  if (zones.length < 2) return null;
  const ordered = [
    ...zones.filter((z) => z.id === current),
    ...zones.filter((z) => z.id !== current),
  ];
  const total = [...counts.values()].reduce((a, b) => a + b, 0);
  return (
    <div className="inbox-zones" role="group" aria-label={t('flows.inbox.zones.aria')}>
      {ordered.map((zone) => {
        const n = counts.get(zone.id) ?? 0;
        return (
          <button
            key={zone.id}
            type="button"
            className={`sm inbox-zone${n === 0 ? ' is-empty' : ''}`}
            aria-pressed={zoneId === zone.id}
            onClick={() => onPick(zone.id === current ? null : zone.id)}
            data-testid={`${testIdPrefix}-${zone.id}`}
          >
            <span className="name">{zone.name}</span>
            {zone.id === current && <span className="here">{t('flows.inbox.zones.current')}</span>}
            <span className="count num">{n}</span>
          </button>
        );
      })}
      <button
        type="button"
        className="sm inbox-zone all"
        aria-pressed={zoneId === null}
        onClick={() => onPick(ALL_ZONES)}
        data-testid={`${testIdPrefix}-all`}
      >
        <span className="name">{t('flows.inbox.zones.all')}</span>
        <span className="count num">{total}</span>
      </button>
    </div>
  );
}

/** 數一串東西在各分頁各有幾個（找不到分頁的不算）。 */
export function countByZone<T>(
  items: readonly T[],
  zoneOf: (item: T) => string | null,
): Map<string, number> {
  const counts = new Map<string, number>();
  for (const item of items) {
    const zone = zoneOf(item);
    if (zone !== null) counts.set(zone, (counts.get(zone) ?? 0) + 1);
  }
  return counts;
}
