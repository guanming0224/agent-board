import './shared/zodConfig';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App';
import { registerServiceWorker } from './flows/push';
import { ErrorBoundary } from './shared/ErrorBoundary';
import { hasFiles } from './shared/upload';
import './shared/styles/tokens.css';
import './shared/styles/controls.css';
import './shared/styles/error.css';

// 推播與點通知開收件匣要有 service worker；它不快取任何東西，demo 也可以註冊。
registerServiceWorker();

// 檔案沒放到終端機或輸入框上（§29）：瀏覽器預設會整頁打開那個檔案、離開面板，這裡擋掉。
for (const type of ['dragover', 'drop'] as const) {
  addEventListener(type, (event) => {
    if (hasFiles(event.dataTransfer)) event.preventDefault();
  });
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <ErrorBoundary>
      <App />
    </ErrorBoundary>
  </StrictMode>,
);
