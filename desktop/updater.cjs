const { validateLoopbackOnlyUrl } = require('./networkPolicy.cjs');

const GITHUB_RELEASE_CHANNEL = {
  provider: 'github',
  owner: 'kello-dev',
  repo: 'ice-cream-shop-kilifi-pos',
};

const STARTUP_CHECK_DELAY_MS = 10_000;
const PERIODIC_CHECK_INTERVAL_MS = 4 * 60 * 60 * 1000; // 4 hours

function normalizeReleaseNotes(rawNotes) {
  if (!rawNotes) return '';
  if (typeof rawNotes === 'string') {
    return rawNotes.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 1200);
  }
  if (Array.isArray(rawNotes)) {
    return rawNotes
      .map((entry) => {
        if (!entry) return '';
        const ver = entry.version ? `v${entry.version}: ` : '';
        const note = typeof entry.note === 'string' ? entry.note.replace(/<[^>]+>/g, ' ') : '';
        return `${ver}${note}`.trim();
      })
      .filter(Boolean)
      .join(' | ')
      .slice(0, 1200);
  }
  return '';
}

function evaluateUpdateSafetyGate(backendSafety, rendererSafety = {}) {
  const blockers = [];

  if (!backendSafety || backendSafety.unreachable) {
    blockers.push(
      'Unable to verify local shift and synchronization safety with the POS engine. Please retry in a moment.'
    );
    return blockers;
  }

  if (Number(backendSafety.activeShiftCount || 0) > 0 || Boolean(rendererSafety.hasActiveShift)) {
    blockers.push('An active shift is currently open. Close the shift before installing the update.');
  }

  if (Number(rendererSafety.unfinishedCartItems || 0) > 0) {
    blockers.push(
      'There is an unfinished sale in the POS cart. Complete or clear the current order before updating.'
    );
  }

  if (Boolean(rendererSafety.hasUnsavedChanges)) {
    blockers.push('There are unsaved changes in the POS. Save or discard them before updating.');
  }

  const pendingTotal =
    Number(backendSafety.pendingOutboxCount || 0) +
    Number(rendererSafety.indexedDbPendingCount || 0);
  if (pendingTotal > 0) {
    blockers.push(
      `${pendingTotal} pending offline record(s) are waiting to synchronize. Sync before installing the update.`
    );
  }

  if (Number(backendSafety.failedOutboxCount || 0) > 0) {
    blockers.push(
      `${backendSafety.failedOutboxCount} failed synchronization record(s) need attention in Sync Centre before updating.`
    );
  }

  if (Boolean(backendSafety.syncInProgress) || Boolean(rendererSafety.isSyncing)) {
    blockers.push('Synchronization is currently in progress. Wait for sync to finish before updating.');
  }

  return blockers;
}

function formatFriendlyUpdateError(err) {
  const raw = String(err?.message || err || 'Update check failed').trim();
  if (/ERR_INTERNET_DISCONNECTED|ENOTFOUND|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|net::ERR_/i.test(raw)) {
    return 'Update server is currently unreachable. Your POS continues operating normally offline.';
  }
  if (/sha512|checksum|signature|integrity|corrupt|blockmap/i.test(raw)) {
    return 'Downloaded update failed integrity verification and was rejected. Existing POS installation is untouched.';
  }
  if (/404|Cannot find latest\.yml|No published versions/i.test(raw)) {
    return 'No published Windows desktop update metadata is available yet on the release channel.';
  }
  return raw.slice(0, 240);
}

function createDesktopUpdater({
  currentVersion,
  isPackaged = false,
  allowTestFeedOverride = false,
  autoUpdater: injectedUpdater = null,
  getBackendSafety,
  onStatusChange = () => {},
  onBeforeInstall = async () => {},
  testFeedUrl = process.env.KILIFI_TEST_UPDATE_FEED_URL || '',
  logger = console,
} = {}) {
  let updater = injectedUpdater;
  let startupTimer = null;
  let periodicTimer = null;

  const state = {
    supported: true,
    channel: 'github-releases',
    currentVersion: String(currentVersion || '1.0.0'),
    status: 'idle',
    availableVersion: null,
    releaseNotes: '',
    releaseDate: null,
    progress: null,
    lastCheckedAt: null,
    postponedVersion: null,
    errorMessage: null,
    safetyBlockers: [],
  };

  function snapshot() {
    return {
      ...state,
      progress: state.progress ? { ...state.progress } : null,
      safetyBlockers: [...state.safetyBlockers],
    };
  }

  function emit() {
    onStatusChange(snapshot());
  }

  function configureUpdater() {
    if (!updater) {
      try {
        // Lazy-load so unit tests without Electron app context can inject a mock
        ({ autoUpdater: updater } = require('electron-updater'));
      } catch (err) {
        state.supported = false;
        state.status = 'unsupported';
        state.errorMessage = `Auto-updater unavailable: ${err?.message || err}`;
        return false;
      }
    }

    updater.autoDownload = false;
    updater.autoInstallOnAppQuit = false;
    updater.allowDowngrade = false;
    updater.allowPrerelease = false;

    const trimmedTestFeed = String(testFeedUrl || '').trim();
    const canOverrideFeed = Boolean(trimmedTestFeed) && (!isPackaged || allowTestFeedOverride === true);
    if (trimmedTestFeed && !canOverrideFeed) {
      logger.warn('[desktop-updater] Ignoring KILIFI_TEST_UPDATE_FEED_URL in packaged production mode.');
    }

    if (canOverrideFeed) {
      const safeLoopback = validateLoopbackOnlyUrl(trimmedTestFeed);
      updater.forceDevUpdateConfig = true;
      updater.setFeedURL({
        provider: 'generic',
        url: safeLoopback,
      });
      state.channel = 'isolated-loopback-test';
    } else if (!isPackaged) {
      // In unpackaged local dev without KILIFI_TEST_UPDATE_FEED_URL, keep checks safe & non-destructive
      state.supported = false;
      state.status = 'unsupported';
      state.errorMessage = 'Automatic updates apply only to the installed Windows desktop application.';
      return false;
    } else {
      updater.setFeedURL(GITHUB_RELEASE_CHANNEL);
      state.channel = 'github-releases';
    }

    updater.on('checking-for-update', () => {
      state.status = 'checking';
      state.errorMessage = null;
      state.safetyBlockers = [];
      emit();
    });

    updater.on('update-available', (info) => {
      const nextVersion = info?.version ? String(info.version) : null;
      if (state.postponedVersion && nextVersion && state.postponedVersion !== nextVersion) {
        state.postponedVersion = null;
      }
      state.status = 'available';
      state.availableVersion = nextVersion;
      state.releaseNotes = normalizeReleaseNotes(info?.releaseNotes);
      state.releaseDate = info?.releaseDate ? String(info.releaseDate) : null;
      state.progress = null;
      state.errorMessage = null;
      state.lastCheckedAt = new Date().toISOString();
      emit();
    });

    updater.on('update-not-available', () => {
      state.status = 'up-to-date';
      state.availableVersion = null;
      state.releaseNotes = '';
      state.releaseDate = null;
      state.progress = null;
      state.errorMessage = null;
      state.lastCheckedAt = new Date().toISOString();
      emit();
    });

    updater.on('download-progress', (progressObj) => {
      state.status = 'downloading';
      state.progress = {
        percent: Math.round(Number(progressObj?.percent || 0) * 10) / 10,
        bytesPerSecond: Number(progressObj?.bytesPerSecond || 0),
        transferred: Number(progressObj?.transferred || 0),
        total: Number(progressObj?.total || 0),
      };
      state.errorMessage = null;
      emit();
    });

    updater.on('update-downloaded', (info) => {
      state.status = 'downloaded';
      state.availableVersion = info?.version ? String(info.version) : state.availableVersion;
      if (info?.releaseNotes) {
        state.releaseNotes = normalizeReleaseNotes(info.releaseNotes);
      }
      state.progress = {
        percent: 100,
        bytesPerSecond: 0,
        transferred: state.progress?.total || 0,
        total: state.progress?.total || 0,
      };
      state.errorMessage = null;
      emit();
    });

    updater.on('error', (err) => {
      logger.error('[desktop-updater] Error:', err?.message || err);
      state.status = 'error';
      state.progress = null;
      state.errorMessage = formatFriendlyUpdateError(err);
      state.lastCheckedAt = new Date().toISOString();
      emit();
    });

    return true;
  }

  const configured = configureUpdater();

  async function checkForUpdates({ manual = false } = {}) {
    if (!configured || !state.supported) {
      return snapshot();
    }
    if (state.status === 'checking' || state.status === 'downloading') {
      return snapshot();
    }
    if (manual) {
      // Explicit manual check clears postponement so user sees any available update
      state.postponedVersion = null;
    }
    state.status = 'checking';
    state.errorMessage = null;
    emit();
    try {
      await updater.checkForUpdates();
    } catch (err) {
      logger.warn('[desktop-updater] Check failed:', err?.message || err);
      if (state.status === 'checking') {
        state.status = 'error';
        state.errorMessage = formatFriendlyUpdateError(err);
        state.lastCheckedAt = new Date().toISOString();
        emit();
      }
    }
    return snapshot();
  }

  async function downloadUpdate() {
    if (!configured || !state.supported) {
      return snapshot();
    }
    if (state.status === 'downloading' || state.status === 'downloaded') {
      return snapshot();
    }
    if (state.status !== 'available' && state.status !== 'error') {
      return snapshot();
    }
    state.status = 'downloading';
    state.progress = { percent: 0, bytesPerSecond: 0, transferred: 0, total: 0 };
    state.errorMessage = null;
    state.postponedVersion = null;
    emit();
    try {
      await updater.downloadUpdate();
    } catch (err) {
      logger.error('[desktop-updater] Download failed:', err?.message || err);
      if (state.status === 'downloading') {
        state.status = 'error';
        state.progress = null;
        state.errorMessage = formatFriendlyUpdateError(err);
        emit();
      }
    }
    return snapshot();
  }

  function postponeUpdate() {
    if (state.availableVersion) {
      state.postponedVersion = state.availableVersion;
    }
    state.safetyBlockers = [];
    emit();
    return snapshot();
  }

  async function installUpdate(rendererSafety = {}) {
    if (!configured || !state.supported || state.status !== 'downloaded') {
      return {
        installed: false,
        blocked: true,
        blockers: ['No downloaded update is ready to install.'],
        state: snapshot(),
      };
    }

    let backendSafety = { unreachable: true };
    try {
      backendSafety = await getBackendSafety();
    } catch {
      backendSafety = { unreachable: true };
    }

    const blockers = evaluateUpdateSafetyGate(backendSafety, rendererSafety);
    state.safetyBlockers = blockers;
    emit();

    if (blockers.length > 0) {
      return {
        installed: false,
        blocked: true,
        blockers,
        state: snapshot(),
      };
    }

    try {
      await onBeforeInstall();
    } catch (err) {
      const msg = err?.message || 'Pre-install backup or preparation failed. Update aborted.';
      logger.error('[desktop-updater] onBeforeInstall failed:', msg);
      state.safetyBlockers = [msg];
      state.errorMessage = msg;
      emit();
      return {
        installed: false,
        blocked: true,
        blockers: [msg],
        state: snapshot(),
      };
    }
    updater.quitAndInstall(false, true);
    return {
      installed: true,
      blocked: false,
      blockers: [],
      state: snapshot(),
    };
  }

  function startSchedules() {
    if (!configured || !state.supported) return;
    if (!startupTimer) {
      startupTimer = setTimeout(() => {
        checkForUpdates({ manual: false }).catch(() => {});
      }, STARTUP_CHECK_DELAY_MS);
      if (typeof startupTimer.unref === 'function') startupTimer.unref();
    }
    if (!periodicTimer) {
      periodicTimer = setInterval(() => {
        checkForUpdates({ manual: false }).catch(() => {});
      }, PERIODIC_CHECK_INTERVAL_MS);
      if (typeof periodicTimer.unref === 'function') periodicTimer.unref();
    }
  }

  function stopSchedules() {
    if (startupTimer) {
      clearTimeout(startupTimer);
      startupTimer = null;
    }
    if (periodicTimer) {
      clearInterval(periodicTimer);
      periodicTimer = null;
    }
  }

  return {
    getState: snapshot,
    checkForUpdates,
    downloadUpdate,
    postponeUpdate,
    installUpdate,
    startSchedules,
    stopSchedules,
  };
}

module.exports = {
  GITHUB_RELEASE_CHANNEL,
  createDesktopUpdater,
  evaluateUpdateSafetyGate,
  formatFriendlyUpdateError,
  normalizeReleaseNotes,
};
