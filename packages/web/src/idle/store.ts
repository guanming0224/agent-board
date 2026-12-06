// 閒置提醒的天數（CONTRACTS §32）：hub 的 `Settings.idleDays`，一般使用者用 `GET /api/idle` 讀。
// 讀一次就記在這裡；owner 在設定頁存了新值時直接更新（不用重讀）。
import { useEffect } from 'react';
import { create } from 'zustand';
import { IDLE_DAYS_DEFAULT } from '@agent-board/protocol';
import type { BoardBackend } from '../shared/backend';
import { useBoard } from '../shared/store';

interface IdleDaysState {
  days: number;
  loadedFor: BoardBackend | null;
}

export const useIdleDaysStore = create<IdleDaysState>(() => ({
  days: IDLE_DAYS_DEFAULT,
  loadedFor: null,
}));

export function setIdleDays(days: number): void {
  useIdleDaysStore.setState({ days });
}

/** 閒置天數；第一次用到時向 hub 讀（讀不到就用預設 3）。 */
export function useIdleDays(): number {
  const backend = useBoard((s) => s.backend);
  const days = useIdleDaysStore((s) => s.days);
  useEffect(() => {
    if (useIdleDaysStore.getState().loadedFor === backend) return;
    useIdleDaysStore.setState({ loadedFor: backend });
    backend.getIdleDays().then(
      (n) => useIdleDaysStore.setState({ days: n }),
      () => undefined,
    );
  }, [backend]);
  return days;
}
