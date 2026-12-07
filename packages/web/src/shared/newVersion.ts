// 新版提示（CONTRACTS §34，GM 2026-12-06）：hub 換版後，開著的頁面還在跑舊的網頁程式，看起來像沒更新。
// 判斷：這頁自己的主程式（index.html 裡 module script 的路徑，打包後檔名帶內容雜湊）和 hub 現在的
// `/index.html` 指向的不同，就是有新版。不靠開頁時記下的版本，所以開頁時剛好連不到 hub 也不會漏（2026-12-07）。
// 何時問：開頁、連線恢復（hub 換版一定會重啟）、切回分頁、每 10 分鐘。版本號另外問 `/api/health`，問不到就不寫版本號。
// 不自動重新載入：輸入框裡打到一半的字、正在看的終端機捲動位置會不見，由使用者決定時機。
import { HealthInfo } from '@agent-board/protocol';
import { create } from 'zustand';
import { newerBundle } from './newVersionModel';
import { useBoard } from './store';

export const RECHECK_MS = 10 * 60 * 1000;

interface NewVersionState {
  /** hub 上的新版：key 是新的主程式路徑；version 問不到是 null。 */
  available: { key: string; version: string | null } | null;
  /** 使用者按了「稍後」的那一版：同一版不再提示，再換一版才提示。 */
  dismissed: string | null;
  dismiss(): void;
}

export const useNewVersion = create<NewVersionState>((set, get) => ({
  available: null,
  dismissed: null,
  dismiss: () => set({ dismissed: get().available?.key ?? null }),
}));

/** 這頁載入的 module script。 */
function ownBundles(): string[] {
  return [...document.querySelectorAll('script[type="module"][src]')].flatMap((el) => {
    const src = el.getAttribute('src');
    return src ? [src] : [];
  });
}

async function fetchText(url: string): Promise<string | null> {
  try {
    const res = await fetch(url, { cache: 'no-store' });
    return res.ok ? await res.text() : null;
  } catch {
    return null;
  }
}

async function hubVersion(): Promise<string | null> {
  const text = await fetchText('/api/health');
  if (text === null) return null;
  try {
    const parsed = HealthInfo.safeParse(JSON.parse(text));
    return parsed.success ? parsed.data.version : null;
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
    const key = newerBundle(ownBundles(), await fetchText('/index.html'));
    // 問不到（hub 重啟中）就維持原狀，不把已經發現的新版收掉。
    if (key && useNewVersion.getState().available?.key !== key) {
      useNewVersion.setState({ available: { key, version: await hubVersion() } });
    }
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
