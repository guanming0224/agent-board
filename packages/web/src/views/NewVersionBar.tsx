// 新版提示列（CONTRACTS §34）：畫面底部置中，所有頁面（畫布、展開頁、手機頁、登入頁）都看得到。
import { useEffect } from 'react';
import { useT } from '../shared/i18n';
import { startNewVersionWatch, useNewVersion } from '../shared/newVersion';
import './messages';

export function NewVersionBar() {
  const t = useT();
  const available = useNewVersion((s) => s.available);
  const dismissed = useNewVersion((s) => s.dismissed);
  const dismiss = useNewVersion((s) => s.dismiss);
  useEffect(() => startNewVersionWatch(), []);
  if (!available || available.key === dismissed) return null;
  return (
    <div className="new-version" role="status" data-testid="new-version">
      <span>
        {available.version
          ? t('views.newVersion.text', { version: available.version })
          : t('views.newVersion.textNoVersion')}
      </span>
      <button
        type="button"
        className="sm primary"
        onClick={() => location.reload()}
        data-testid="new-version-reload"
      >
        {t('views.newVersion.reload')}
      </button>
      <button type="button" className="sm" onClick={dismiss} data-testid="new-version-later">
        {t('views.newVersion.later')}
      </button>
    </div>
  );
}
