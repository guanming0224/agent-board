// 新版提示（CONTRACTS §34，GM 2026-12-06）：hub 換版後，開著的頁面還在跑舊的網頁程式，看起來像沒更新。
// 開頁時記下 hub 的 buildId（/api/health，不需登入）；之後連線恢復、切回分頁、每 10 分鐘再問一次，
// 不一樣就提示「有新版，重新載入」。網頁和 hub 是同一份發布檔，所以 hub 的 buildId 就是網頁的版本。
// 不自動重新載入：輸入框裡打到一半的字、正在看的終端機捲動位置會不見，由使用者決定時機。
import { HealthInfo } from '@agent-board/protocol';
import { create } from 'zustand';
import { newerBuild } from './newVersionModel';
import { useBoard } from './store';

export const RECHECK_MS = 10 * 60 * 1000;

interface NewVersionState {
  /** 開頁時的 buildId；問不到（hub 沒開、demo 的開發伺服器）就是 null，什麼都不提示。 */
  loaded: string | null;
  /** hub 上的新版（buildId 和開頁時不同）；沒有就 null。 */
  available: { version: string; buildId: string } | null;
  /** 使用者按了「稍後」的那一版：同一版不再提示，再換一版才提示。 */
  dismissed: string | null;
  dismiss(): void;
}

export const useNewVersion = create<NewVersionState>((set, get) => ({
  loaded: null,
  available: null,
  dismissed: null,
  dismiss: () => set({ dismissed: get().available?.buildId ?? null }),
}));

async function fetchHealth(): Promise<{ version: string; buildId: string } | null> {
  try {
    const res = await fetch('/api/health', { cache: 'no-store' });
    if (!res.ok) return null;
    const parsed = HealthInfo.safeParse(await res.json());
    return parsed.success ? { version: parsed.data.version, buildId: parsed.data.buildId } : null;
  } catch {
    return null;
  }
}

let started = false;
let checking = false;
let again = false;

export async function checkNewVersion(): Promise<void> {
  // 正在問的時候又被叫：問完再問一次（hub 可能就在這中間換版）。
  if (checking) {
    again = true;
    return;
  }
  checking = true;
  try {
    const now = await fetchHealth();
    const state = useNewVersion.getState();
    if (state.loaded === null) {
      if (now) useNewVersion.setState({ loaded: now.buildId });
      return;
    }
    const available = newerBuild(state.loaded, now);
    // 問不到（hub 正在重啟）就維持原狀，不把已經發現的新版收掉。
    if (available) useNewVersion.setState({ available });
  } finally {
    checking = false;
    if (again) {
      again = false;
      void checkNewVersion();
    }
  }
}

/** App 開頁時呼叫一次。 */
export function startNewVersionWatch(): void {
  if (started) return;
  started = true;
  void checkNewVersion();
  // hub 換版一定會重啟、WebSocket 一定會斷再接：接回來時問一次。
  let wasConnected = useBoard.getState().connected;
  useBoard.subscribe((s) => {
    if (s.connected && !wasConnected) void checkNewVersion();
    wasConnected = s.connected;
  });
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') void checkNewVersion();
  });
  setInterval(() => void checkNewVersion(), RECHECK_MS);
}
