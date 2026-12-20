import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import './index.css';
import App from './App';
import { canSafelyAutoReload, checkForNewVersionAndReloadIfSafe } from './utils/versionCheck';
import { isPosTransactionBusy, setPendingAppUpdate } from './utils/desktopUpdater';
import { CHUNK_RELOAD_AT_KEY } from './utils/lazyWithRetry';

const isElectronRenderer =
  typeof navigator !== 'undefined' && navigator.userAgent.includes('Electron');

if ('serviceWorker' in navigator && !isElectronRenderer) {
  window.addEventListener('load', () => {
    const hadController = Boolean(navigator.serviceWorker.controller);
    let refreshing = false;
    navigator.serviceWorker.addEventListener('controllerchange', () => {
      if (!hadController || refreshing) return;
      if (!canSafelyAutoReload()) {
        if (isPosTransactionBusy()) {
          setPendingAppUpdate(true);
        }
        return;
      }
      refreshing = true;
      try {
        window.sessionStorage?.setItem(CHUNK_RELOAD_AT_KEY, String(Date.now()));
      } catch {
        // ignore storage failures
      }
      window.location.reload();
    });

    navigator.serviceWorker
      .register('/sw.js', { updateViaCache: 'none' })
      .then((reg) => reg.update().catch(() => {}))
      .catch((err) => {
        console.warn('Service worker registration failed:', err);
      });
  });

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') {
      void checkForNewVersionAndReloadIfSafe(false);
    }
  });
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>
);
