const { app, BrowserWindow, Menu, ipcMain, safeStorage, shell, utilityProcess, session } = require('electron');
const crypto = require('node:crypto');
const path = require('node:path');
const fs = require('node:fs');
const {
  validateServerUrl,
  isTrustedLocalFileUrl,
  assertTrustedIpcSender,
  installSessionPermissionPolicy,
} = require('./ipcSecurity.cjs');
const { validateLoopbackOnlyUrl, verifyLoopbackDestination } = require('./networkPolicy.cjs');
const { createDesktopUpdater } = require('./updater.cjs');
const { createVerifiedSqliteBackup } = require('./backupManager.cjs');
const { resolveDesktopUserDataDir } = require('./profileResolver.cjs');

const DESKTOP_CAPABILITY_SECRET = crypto.randomBytes(32).toString('hex');

let acceptanceProfile = null;
try {
  const acceptanceProfilePath = path.join(__dirname, 'acceptance-profile.json');
  if (fs.existsSync(acceptanceProfilePath)) {
    acceptanceProfile = JSON.parse(fs.readFileSync(acceptanceProfilePath, 'utf8'));
  }
} catch {
  acceptanceProfile = null;
}

const resolvedProfile = resolveDesktopUserDataDir({
  env: process.env,
  argv: process.argv,
  defaultUserDataDir: app.getPath('userData'),
  acceptanceProfile,
  localAppDataDir: process.env.LOCALAPPDATA || path.join(app.getPath('home'), 'AppData', 'Local'),
});

if (resolvedProfile.userDataDir && resolvedProfile.userDataDir !== app.getPath('userData')) {
  if (resolvedProfile.source === 'acceptance-profile') {
    fs.mkdirSync(resolvedProfile.userDataDir, { recursive: true });
    const isolatedTemp = path.join(resolvedProfile.userDataDir, acceptanceProfile.tempDirName || 'tmp');
    fs.mkdirSync(isolatedTemp, { recursive: true });
    app.setPath('temp', isolatedTemp);
  }
  app.setPath('userData', resolvedProfile.userDataDir);
}
if (resolvedProfile.pointerStatus === 'malformed' || resolvedProfile.pointerStatus === 'missing-target') {
  console.warn(`[desktop] Ignored ${resolvedProfile.pointerStatus} active-profile.json pointer; using ${app.getPath('userData')}`);
}
console.log(`[desktop] Resolved userData (${resolvedProfile.source}): ${app.getPath('userData')}`);

try {
  app.setAppLogsPath(path.join(app.getPath('userData'), 'logs'));
} catch {
  // ignore if unsupported
}

const CONFIG_PATH = path.join(app.getPath('userData'), 'config.json');
const HYBRID_CONFIG_PATH = path.join(app.getPath('userData'), 'hybrid-config.json');

const gotSingleInstanceLock = app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) {
  app.exit(0);
}

function isProductionRemoteBlocked() {
  return Boolean(acceptanceProfile && acceptanceProfile.blockProductionRemote === true);
}

function validatePolicyServerUrl(raw) {
  const baseValidated = validateServerUrl(raw);
  if (isProductionRemoteBlocked()) {
    return validateLoopbackOnlyUrl(baseValidated);
  }
  return baseValidated;
}

function loadConfig() {
  const blocked = isProductionRemoteBlocked();
  try {
    if (fs.existsSync(CONFIG_PATH)) {
      const parsed = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
      if (parsed && typeof parsed.serverUrl === 'string' && parsed.serverUrl.trim()) {
        return { serverUrl: validatePolicyServerUrl(parsed.serverUrl) };
      }
    }
  } catch {
    // ignore corrupt/insecure/blocked config and fall back to safe default
  }
  const envUrl = process.env.KILIFI_POS_URL ? process.env.KILIFI_POS_URL.trim() : '';
  if (envUrl) {
    try {
      return { serverUrl: validatePolicyServerUrl(envUrl) };
    } catch {
      return {
        serverUrl: blocked ? validateLoopbackOnlyUrl(acceptanceProfile.defaultRemoteServerUrl || 'http://127.0.0.1:4099') : '',
      };
    }
  }
  if (blocked) {
    return {
      serverUrl: validateLoopbackOnlyUrl(acceptanceProfile.defaultRemoteServerUrl || 'http://127.0.0.1:4099'),
    };
  }
  return { serverUrl: 'https://ice-cream-shop-kilifi-pos.onrender.com' };
}

async function saveConfig(serverUrl) {
  const normalized = validatePolicyServerUrl(serverUrl);
  if (isProductionRemoteBlocked()) {
    await verifyLoopbackDestination(normalized);
  }
  fs.mkdirSync(path.dirname(CONFIG_PATH), { recursive: true });
  fs.writeFileSync(CONFIG_PATH, JSON.stringify({ serverUrl: normalized }, null, 2));
  return normalized;
}

function ensureHybridIdentity() {
  try {
    if (fs.existsSync(HYBRID_CONFIG_PATH)) {
      const parsed = JSON.parse(fs.readFileSync(HYBRID_CONFIG_PATH, 'utf8'));
      if (parsed && typeof parsed.deviceId === 'string') {
        if (typeof parsed.jwtSecretEncrypted === 'string' && safeStorage.isEncryptionAvailable()) {
          try {
            const decrypted = safeStorage.decryptString(Buffer.from(parsed.jwtSecretEncrypted, 'base64'));
            if (decrypted && decrypted.length >= 64) {
              return { deviceId: parsed.deviceId, jwtSecret: decrypted };
            }
          } catch {
            // fall through if DPAPI decrypt fails
          }
        }
        if (typeof parsed.jwtSecret === 'string' && parsed.jwtSecret.length >= 64) {
          // Transparently migrate plaintext jwtSecret to DPAPI-encrypted storage
          if (safeStorage.isEncryptionAvailable()) {
            try {
              const encrypted = safeStorage.encryptString(parsed.jwtSecret).toString('base64');
              fs.writeFileSync(
                HYBRID_CONFIG_PATH,
                JSON.stringify({ deviceId: parsed.deviceId, jwtSecretEncrypted: encrypted }, null, 2)
              );
            } catch {
              // preserve working identity if write fails
            }
          }
          return { deviceId: parsed.deviceId, jwtSecret: parsed.jwtSecret };
        }
      }
    }
  } catch {
    // regenerate if corrupted
  }
  const identity = {
    deviceId: crypto.randomUUID(),
    jwtSecret: crypto.randomBytes(48).toString('hex'),
  };
  fs.mkdirSync(path.dirname(HYBRID_CONFIG_PATH), { recursive: true });
  if (safeStorage.isEncryptionAvailable()) {
    const encrypted = safeStorage.encryptString(identity.jwtSecret).toString('base64');
    fs.writeFileSync(
      HYBRID_CONFIG_PATH,
      JSON.stringify({ deviceId: identity.deviceId, jwtSecretEncrypted: encrypted }, null, 2)
    );
  } else {
    fs.writeFileSync(HYBRID_CONFIG_PATH, JSON.stringify(identity, null, 2));
  }
  return identity;
}

let mainWindow = null;
let serverChild = null;
let localOrigin = '';
let isQuitting = false;
let shutdownPromise = null;

function resolveServerEntry() {
  if (app.isPackaged) {
    return path.join(process.resourcesPath, 'server', 'dist', 'index.js');
  }
  return path.resolve(__dirname, '../server/dist/index.js');
}

function resolveClientDistDir() {
  if (app.isPackaged) {
    return path.join(process.resourcesPath, 'client-dist');
  }
  return path.resolve(__dirname, '../client/dist');
}

async function stopLocalBackend() {
  if (!serverChild) return;
  if (shutdownPromise) return shutdownPromise;

  const child = serverChild;
  shutdownPromise = new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      if (serverChild === child) {
        serverChild = null;
      }
      localOrigin = '';
      shutdownPromise = null;
      resolve();
    };

    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch {
        // ignore
      }
      finish();
    }, 3000);

    child.once('exit', () => {
      clearTimeout(timer);
      finish();
    });

    child.on('message', (msg) => {
      if (msg && msg.type === 'shutdown-complete') {
        clearTimeout(timer);
        finish();
      }
    });

    try {
      child.postMessage({ type: 'shutdown' });
    } catch {
      clearTimeout(timer);
      try {
        child.kill();
      } catch {
        // ignore
      }
      finish();
    }
  });

  return shutdownPromise;
}

async function startLocalBackend() {
  if (serverChild && localOrigin) {
    return localOrigin;
  }
  await stopLocalBackend();

  const serverEntry = resolveServerEntry();
  if (!fs.existsSync(serverEntry)) {
    throw new Error(`Bundled POS server entry not found: ${serverEntry}`);
  }

  const userDataDir = app.getPath('userData');
  const pgliteDataDir =
    acceptanceProfile && acceptanceProfile.disableLegacyPgliteLookup
      ? path.join(userDataDir, 'pgdata-isolated')
      : path.join(userDataDir, 'pgdata');
  const sqliteDbPath = path.join(userDataDir, 'kilifi-pos.sqlite');
  const backupDir = path.join(userDataDir, 'backups');
  const tempDir = app.getPath('temp');
  fs.mkdirSync(backupDir, { recursive: true });

  const identity = ensureHybridIdentity();
  const { serverUrl } = loadConfig();

  const childEnv = {
    PATH: process.env.PATH || '',
    SystemRoot: process.env.SystemRoot || '',
    COMSPEC: process.env.COMSPEC || '',
    USERPROFILE: process.env.USERPROFILE || '',
    APPDATA: process.env.APPDATA || '',
    LOCALAPPDATA: process.env.LOCALAPPDATA || '',
    NODE_ENV: 'production',
    HYBRID_LOCAL_MODE: 'true',
    USE_EMBEDDED_SQLITE: 'true',
    USE_EMBEDDED_PG: 'false',
    HOST: '127.0.0.1',
    PORT: '0',
    DEVICE_ID: identity.deviceId,
    JWT_SECRET: identity.jwtSecret,
    KILIFI_DESKTOP_SECRET: DESKTOP_CAPABILITY_SECRET,
    SQLITE_DB_PATH: sqliteDbPath,
    PGLITE_DATA_DIR: pgliteDataDir,
    BACKUP_DIR: backupDir,
    TMP: tempDir,
    TEMP: tempDir,
    CLIENT_DIST_DIR: resolveClientDistDir(),
    APP_VERSION: app.getVersion(),
    REMOTE_SERVER_URL: serverUrl || '',
    ACCEPTANCE_BLOCK_PRODUCTION_REMOTE: isProductionRemoteBlocked() ? 'true' : 'false',
  };

  return new Promise((resolve, reject) => {
    let settled = false;
    const child = utilityProcess.fork(serverEntry, [], {
      env: childEnv,
      stdio: 'pipe',
      serviceName: 'kilifi-pos-local-server',
    });
    serverChild = child;

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      stopLocalBackend().finally(() => {
        reject(new Error('Local POS backend did not start within 60 seconds.'));
      });
    }, 60_000);

    const handleReady = (host, port) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      localOrigin = `http://${host || '127.0.0.1'}:${port}`;
      resolve(localOrigin);
    };

    child.on('message', (msg) => {
      if (msg && msg.type === 'ready' && msg.port) {
        handleReady(msg.host || '127.0.0.1', msg.port);
      }
    });

    let stdoutBuf = '';
    if (child.stdout) {
      child.stdout.on('data', (chunk) => {
        stdoutBuf += String(chunk);
        const lines = stdoutBuf.split(/\r?\n/);
        stdoutBuf = lines.pop() || '';
        for (const line of lines) {
          const jsonMatch = line.match(/KILIFI_POS_READY:(\{[^\r\n]+\})/);
          if (jsonMatch) {
            try {
              const parsed = JSON.parse(jsonMatch[1]);
              if (parsed && parsed.port) {
                handleReady(parsed.host || '127.0.0.1', Number(parsed.port));
                return;
              }
            } catch {
              // fall through to colon format
            }
          }
          const colonMatch = line.match(/KILIFI_POS_READY:([^\s:]+):(\d+)/);
          if (colonMatch) {
            handleReady(colonMatch[1], Number(colonMatch[2]));
            return;
          }
        }
      });
    }

    let stderrTail = '';
    if (child.stderr) {
      child.stderr.on('data', (chunk) => {
        stderrTail = (stderrTail + String(chunk)).slice(-1500);
      });
    }

    child.once('exit', (code) => {
      if (serverChild === child) {
        serverChild = null;
        localOrigin = '';
      }
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        reject(new Error(`Local POS server exited early (code ${code}). ${stderrTail}`.trim()));
      }
    });
  });
}

function createMenu() {
  const template = [
    {
      label: 'File',
      submenu: [
        {
          label: 'Reload POS',
          accelerator: 'CmdOrCtrl+R',
          click: () => loadConfiguredApp(),
        },
        {
          label: 'Change Central Server URL',
          click: () => mainWindow && mainWindow.loadFile(path.join(__dirname, 'setup.html')),
        },
        { type: 'separator' },
        { role: 'quit', label: 'Exit' },
      ],
    },
    {
      label: 'View',
      submenu: [
        { role: 'resetZoom' },
        { role: 'zoomIn' },
        { role: 'zoomOut' },
        { type: 'separator' },
        { role: 'togglefullscreen' },
      ],
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

async function loadConfiguredApp() {
  if (!mainWindow) return;
  const startedAt = Date.now();
  try {
    const backendPromise = startLocalBackend();
    await mainWindow.loadFile(path.join(__dirname, 'loading.html'));
    const origin = await backendPromise;
    console.log(`[desktop] Local POS backend ready in ${Date.now() - startedAt}ms`);
    await mainWindow.loadURL(origin);
    console.log(`[desktop] POS renderer loaded in ${Date.now() - startedAt}ms`);
  } catch (err) {
    console.error('[desktop] Startup failure:', err?.message || err);
    if (mainWindow && !mainWindow.isDestroyed()) {
      await mainWindow.loadFile(path.join(__dirname, 'loading.html'));
      mainWindow.webContents.send('startup-error', err?.message || 'Local POS startup failed');
    }
  }
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1366,
    height: 840,
    minWidth: 1024,
    minHeight: 700,
    title: 'Ice Cream Shop Kilifi POS',
    icon: path.join(__dirname, 'build', 'icon.ico'),
    autoHideMenuBar: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    try {
      const parsed = new URL(String(url || ''));
      if (parsed.protocol === 'https:' && parsed.hostname === 'wa.me') {
        shell.openExternal(parsed.toString());
      }
    } catch {
      // ignore invalid URL
    }
    return { action: 'deny' };
  });

  mainWindow.webContents.on('will-navigate', (event, targetUrl) => {
    if (isTrustedLocalFileUrl(targetUrl, __dirname)) return;
    if (localOrigin) {
      try {
        if (new URL(targetUrl).origin === new URL(localOrigin).origin) return;
      } catch {
        // ignore
      }
    }
    const { serverUrl } = loadConfig();
    if (serverUrl) {
      try {
        const allowedOrigin = new URL(serverUrl).origin;
        const targetOrigin = new URL(targetUrl).origin;
        if (targetOrigin === allowedOrigin) return;
      } catch {
        // block invalid URL
      }
    }
    event.preventDefault();
  });

  mainWindow.webContents.on('did-fail-load', (_event, errorCode, errorDescription, validatedURL, isMainFrame) => {
    if (errorCode === -3) return;
    if (!isMainFrame) {
      console.warn(`[desktop] Subresource load failed (${errorCode}: ${errorDescription}) for ${validatedURL}`);
      return;
    }
    console.error(`[desktop] Main frame load failed (${errorCode}: ${errorDescription}) for ${validatedURL}`);
    mainWindow.loadFile(path.join(__dirname, 'offline.html'));
  });

  mainWindow.webContents.on('render-process-gone', async (_event, details) => {
    console.error('[desktop] Renderer process gone:', details?.reason, details?.exitCode);
    if (mainWindow && !mainWindow.isDestroyed()) {
      await mainWindow.loadFile(path.join(__dirname, 'loading.html'));
      mainWindow.webContents.send(
        'startup-error',
        `POS window stopped unexpectedly (${details?.reason || 'unknown'}). Click Retry Local Engine to recover.`
      );
    }
  });

  mainWindow.on('unresponsive', () => {
    console.warn('[desktop] Main window became unresponsive');
  });

  loadConfiguredApp();
}

function trustedOriginForIpc() {
  return localOrigin || loadConfig().serverUrl;
}

ipcMain.handle('get-server-url', (event) => {
  assertTrustedIpcSender(event, {
    desktopDir: __dirname,
    configuredServerUrl: trustedOriginForIpc(),
    allowConfiguredOrigin: true,
    mainWebContents: mainWindow?.webContents ?? null,
  });
  return loadConfig().serverUrl;
});

ipcMain.handle('save-server-url', async (event, url) => {
  assertTrustedIpcSender(event, {
    desktopDir: __dirname,
    allowConfiguredOrigin: false,
    mainWebContents: mainWindow?.webContents ?? null,
  });
  const saved = await saveConfig(url);
  await stopLocalBackend();
  await loadConfiguredApp();
  return saved;
});

ipcMain.handle('retry-connect', async (event) => {
  assertTrustedIpcSender(event, {
    desktopDir: __dirname,
    configuredServerUrl: trustedOriginForIpc(),
    allowConfiguredOrigin: true,
    mainWebContents: mainWindow?.webContents ?? null,
  });
  await loadConfiguredApp();
});

ipcMain.handle('open-setup', async (event) => {
  assertTrustedIpcSender(event, {
    desktopDir: __dirname,
    configuredServerUrl: trustedOriginForIpc(),
    allowConfiguredOrigin: true,
    mainWebContents: mainWindow?.webContents ?? null,
  });
  if (mainWindow) await mainWindow.loadFile(path.join(__dirname, 'setup.html'));
});

ipcMain.handle('get-hybrid-info', (event) => {
  assertTrustedIpcSender(event, {
    desktopDir: __dirname,
    configuredServerUrl: trustedOriginForIpc(),
    allowConfiguredOrigin: true,
    mainWebContents: mainWindow?.webContents ?? null,
  });
  const identity = ensureHybridIdentity();
  return {
    deviceId: identity.deviceId,
    remoteServerUrl: loadConfig().serverUrl,
    localOrigin,
    userDataDir: app.getPath('userData'),
    appVersion: app.getVersion(),
    blockProductionRemote: isProductionRemoteBlocked(),
    acceptanceProfile: Boolean(acceptanceProfile && acceptanceProfile.acceptanceProfile),
  };
});

ipcMain.handle('hybrid-enroll', async (event, payload) => {
  assertTrustedIpcSender(event, {
    desktopDir: __dirname,
    configuredServerUrl: trustedOriginForIpc(),
    allowConfiguredOrigin: true,
    mainWebContents: mainWindow?.webContents ?? null,
  });
  if (!localOrigin) throw new Error('Local backend is not ready.');
  const res = await fetch(`${localOrigin}/api/hybrid/enroll`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-kilifi-desktop-secret': DESKTOP_CAPABILITY_SECRET,
    },
    body: JSON.stringify(payload || {}),
  });
  const data = await res.json().catch(() => ({}));
  return { ok: res.ok, status: res.status, data };
});

ipcMain.handle('hybrid-activate', async (event, payload) => {
  assertTrustedIpcSender(event, {
    desktopDir: __dirname,
    configuredServerUrl: trustedOriginForIpc(),
    allowConfiguredOrigin: true,
    mainWebContents: mainWindow?.webContents ?? null,
  });
  if (!localOrigin) throw new Error('Local backend is not ready.');
  const res = await fetch(`${localOrigin}/api/hybrid/activate`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-kilifi-desktop-secret': DESKTOP_CAPABILITY_SECRET,
    },
    body: JSON.stringify(payload || {}),
  });
  const data = await res.json().catch(() => ({}));
  return { ok: res.ok, status: res.status, data };
});

ipcMain.handle('retry-startup', async (event) => {
  assertTrustedIpcSender(event, {
    desktopDir: __dirname,
    configuredServerUrl: trustedOriginForIpc(),
    allowConfiguredOrigin: true,
    mainWebContents: mainWindow?.webContents ?? null,
  });
  await stopLocalBackend();
  await loadConfiguredApp();
});

const desktopUpdater = createDesktopUpdater({
  currentVersion: app.getVersion(),
  isPackaged: app.isPackaged,
  allowTestFeedOverride: !app.isPackaged || isProductionRemoteBlocked(),
  getBackendSafety: async () => {
    if (!localOrigin) {
      return { unreachable: true };
    }
    const res = await fetch(`${localOrigin}/api/hybrid/update-safety`, {
      headers: {
        'x-kilifi-desktop-secret': DESKTOP_CAPABILITY_SECRET,
      },
    });
    if (!res.ok) {
      return { unreachable: true };
    }
    return await res.json();
  },
  onStatusChange: (nextState) => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('desktop-update-status', nextState);
    }
  },
  onBeforeInstall: async () => {
    const sqliteDbPath = path.join(userDataDir, 'kilifi-pos.sqlite');
    const backupDir = path.join(userDataDir, 'backups');
    await stopLocalBackend();
    try {
      if (fs.existsSync(sqliteDbPath)) {
        const backupResult = createVerifiedSqliteBackup({
          dbPath: sqliteDbPath,
          backupDir,
          label: `pre-upgrade-v${app.getVersion()}`,
        });
        console.log(
          `[desktop-updater] Pre-upgrade SQLite backup verified: ${backupResult.backupPath} (${backupResult.sizeBytes} bytes)`
        );
      }
      isQuitting = true;
    } catch (err) {
      isQuitting = false;
      try {
        await startLocalBackend();
      } catch (restartErr) {
        console.error('[desktop-updater] Failed to restart local backend after backup failure:', restartErr);
      }
      throw err;
    }
  },
});

function assertUpdaterIpcSender(event) {
  assertTrustedIpcSender(event, {
    desktopDir: __dirname,
    configuredServerUrl: trustedOriginForIpc(),
    allowConfiguredOrigin: true,
    mainWebContents: mainWindow?.webContents ?? null,
  });
}

ipcMain.handle('get-update-state', (event) => {
  assertUpdaterIpcSender(event);
  return desktopUpdater.getState();
});

ipcMain.handle('check-for-updates', async (event, opts) => {
  assertUpdaterIpcSender(event);
  return desktopUpdater.checkForUpdates({ manual: Boolean(opts?.manual) });
});

ipcMain.handle('download-update', async (event) => {
  assertUpdaterIpcSender(event);
  return desktopUpdater.downloadUpdate();
});

ipcMain.handle('postpone-update', (event) => {
  assertUpdaterIpcSender(event);
  return desktopUpdater.postponeUpdate();
});

ipcMain.handle('install-update', async (event, rendererSafety) => {
  assertUpdaterIpcSender(event);
  return desktopUpdater.installUpdate(rendererSafety || {});
});

app.on('second-instance', () => {
  if (mainWindow) {
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.focus();
  }
});

app.whenReady().then(() => {
  if (!gotSingleInstanceLock) return;
  installSessionPermissionPolicy(session.defaultSession);
  if (isProductionRemoteBlocked()) {
    session.defaultSession.webRequest.onBeforeRequest((details, callback) => {
      const url = String(details.url || '');
      if (url.startsWith('http://') || url.startsWith('https://')) {
        try {
          validateLoopbackOnlyUrl(url);
        } catch {
          callback({ cancel: true });
          return;
        }
      }
      callback({ cancel: false });
    });
  }
  createMenu();
  createWindow();
  desktopUpdater.startSchedules();
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('before-quit', (event) => {
  desktopUpdater.stopSchedules();
  if (isQuitting) return;
  if (serverChild) {
    event.preventDefault();
    isQuitting = true;
    stopLocalBackend().finally(() => {
      app.exit(0);
    });
  }
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
