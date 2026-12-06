// 新版提示的判斷（CONTRACTS §34），獨立出來給單元測試用。
/** 判斷要不要提示：開頁時有記到、hub 現在的不一樣。純函式（單元測試用）。 */
export function newerBuild(
  loaded: string | null,
  now: { version: string; buildId: string } | null,
): { version: string; buildId: string } | null {
  if (loaded === null || now === null) return null;
  return now.buildId === loaded ? null : { version: now.version, buildId: now.buildId };
}
