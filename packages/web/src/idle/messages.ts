import { registerMessages } from '../shared/i18n';

export const zhTW: Record<string, string> = {
  'idle.title': '閒置 {days} 天以上',
  'idle.expand': '展開閒置清單',
  'idle.collapse': '收起閒置清單',
  'idle.hint':
    '超過 {days} 天沒有輸出、狀態也沒變（不含執行中、啟動中、排隊中的）。做完沒收的可以勾起來一次封存。',
  'idle.for': '閒置 {n} 天',
  'idle.lead': '團隊隊長，這裡不能封存：請到團隊工作台處理',
  'idle.selectAll': '全選',
  'idle.selectNone': '全不選',
  'idle.archive': '封存選取的（{n}）',
  'idle.confirm.title': '封存 {n} 個閒置的 session？',
  'idle.confirm.stops': '還沒結束的 {n} 個會先停止。',
  'idle.confirm.restore':
    '封存可以還原：到「設定 → 封存」按「還原」，對話紀錄都留著。從它出發或指向它的交接規則會被暫停。',
  'idle.confirm.do': '封存',
  'idle.confirm.stopAndDo': '停止並封存',
  'idle.confirm.cancel': '取消',
  'idle.done': '已封存 {n} 個。',
  'idle.restoreLink': '到「設定 → 封存」還原',
  'idle.failed': '{n} 個沒封存成功（{names}）：{detail}',
  'idle.retry': '重試沒成功的 {n} 個',
  'idle.sep': '、',
  'idle.busy': '封存中…',
  'idle.settings.label': '閒置提醒：超過幾天沒動靜（1–90 天）',
  'idle.settings.hint':
    '收件匣「等你處理」底部列出超過這麼多天沒輸出、狀態也沒變的 session，方便一次封存。只是提醒，不會自動封存、也不推播。',
  'idle.settings.invalid': '請填 1 到 90 的整數。',
};

export const en: Record<string, string> = {
  'idle.title': 'Idle {days}+ days',
  'idle.expand': 'Show idle sessions',
  'idle.collapse': 'Hide idle sessions',
  'idle.hint':
    'No output and no status change for {days}+ days (running, starting and queued sessions are excluded). Tick the finished ones and archive them in one go.',
  'idle.for': 'Idle {n} d',
  'idle.lead': 'Team lead — can’t be archived here; use the team workbench',
  'idle.selectAll': 'Select all',
  'idle.selectNone': 'Select none',
  'idle.archive': 'Archive selected ({n})',
  'idle.confirm.title': 'Archive {n} idle sessions?',
  'idle.confirm.stops': '{n} still open will be stopped first.',
  'idle.confirm.restore':
    'Archiving can be undone: Settings → Archived → Restore. Conversations are kept. Handoff rules from or to them are paused.',
  'idle.confirm.do': 'Archive',
  'idle.confirm.stopAndDo': 'Stop and archive',
  'idle.confirm.cancel': 'Cancel',
  'idle.done': 'Archived {n}.',
  'idle.restoreLink': 'Restore in Settings → Archived',
  'idle.failed': '{n} could not be archived ({names}): {detail}',
  'idle.retry': 'Retry {n} failed',
  'idle.sep': ', ',
  'idle.busy': 'Archiving…',
  'idle.settings.label': 'Idle reminder: days without activity (1–90)',
  'idle.settings.hint':
    'The bottom of the inbox lists sessions with no output and no status change for this many days, so you can archive them together. Only a reminder: nothing is archived automatically and no push is sent.',
  'idle.settings.invalid': 'Enter a whole number from 1 to 90.',
};

registerMessages('zh-TW', zhTW);
registerMessages('en', en);
