const { app, BrowserWindow, Menu, ipcMain, shell, utilityProcess } = require('electron');
const crypto = require('node:crypto');
const path = require('node:path');
const fs = require('node:fs');
const { validateServerUrl, isTrustedLocalFileUrl, assertTrustedIpcSender } = require('./ipcSecurity.cjs');

if (process.env.KILIFI_USER_DATA_DIR && process.env.KILIFI_USER_DATA_DIR.trim()) {
  app.setPath('userData', path.resolve(process.env.KILIFI_USER_DATA_DIR.trim()));
}

const CONFIG_PATH = path.join(app.getPath('userData'), 'config.json');
const HYBRID_CONFIG_PATH = path.join(app.getPath('userData'), 'hybrid-config.json');

const gotSingleInstanceLock = app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) {
  app.quit();
}

function loadConfig() {
  try {
    if (fs.existsSync(CONFIG_PATH)) {
      const parsed = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
      if (parsed && typeof parsed.serverUrl === 'string' && parsed.serverUrl.trim()) {
        return { serverUrl: validateServerUrl(parsed.serverUrl) };
      }
    }
  } catch {
    // ignore corrupt/insecure config and fall back to default
  }
  const envUrl = process.env.KILIFI_POS_URL ? process.env.KILIFI_POS_URL.trim() : '';
  if (envUrl) {
    try {
      return { serverUrl: validateServerUrl(envUrl) };
    } catch {
      return { serverUrl: '' };
    }
  }
  return { serverUrl: 'https://ice-cream-shop-kilifi-pos.onrender.com' };
}

function saveConfig(serverUrl) {
  const normalized = validateServerUrl(serverUrl);
  fs.mkdirSync(path.dirname(CONFIG_PATH), { recursive: true });
  fs.writeFileSync(CONFIG_PATH, JSON.stringify({ serverUrl: normalized }, null, 2));
  return normalized;
}

function ensureHybridIdentity() {
  try {
    if (fs.existsSync(HYBRID_CONFIG_PATH)) {
      const parsed = JSON.parse(fs.readFileSync(HYBRID_CONFIG_PATH, 'utf8'));
      if (parsed && typeof parsed.deviceId === 'string' && typeof parsed.jwtSecret === 'string' && parsed.jwtSecret.length >= 64) {
        return parsed;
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
  fs.writeFileSync(HYBRID_CONFIG_PATH, JSON.stringify(identity, null, 2));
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
  const pgliteDataDir = path.join(userDataDir, 'pgdata');
  const backupDir = path.join(userDataDir, 'backups');
  fs.mkdirSync(pgliteDataDir, { recursive: true });
  fs.mkdirSync(backupDir, { recursive: true });

  const identity = ensureHybridIdentity();
  const { serverUrl } = loadConfig();

  const childEnv = {
    ...process.env,
    NODE_ENV: 'production',
    HYBRID_LOCAL_MODE: 'true',
    USE_EMBEDDED_PG: 'true',
    HOST: '127.0.0.1',
    PORT: '0',
    DEVICE_ID: identity.deviceId,
    JWT_SECRET: identity.jwtSecret,
    PGLITE_DATA_DIR: pgliteDataDir,
    BACKUP_DIR: backupDir,
    CLIENT_DIST_DIR: resolveClientDistDir(),
    APP_VERSION: app.getVersion(),
    REMOTE_SERVER_URL: serverUrl || '',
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

    if (child.stdout) {
      child.stdout.on('data', (chunk) => {
        const text = String(chunk);
        const match = text.match(/KILIFI_POS_READY:([^\s:]+):(\d+)/);
        if (match) {
          handleReady(match[1], Number(match[2]));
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
  try {
    await mainWindow.loadFile(path.join(__dirname, 'loading.html'));
    const origin = await startLocalBackend();
    await mainWindow.loadURL(origin);
  } catch (err) {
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

  mainWindow.webContents.on('did-fail-load', (_event, errorCode) => {
    if (errorCode !== -3) {
      mainWindow.loadFile(path.join(__dirname, 'offline.html'));
    }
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
  const saved = saveConfig(url);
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
  };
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

app.on('second-instance', () => {
  if (mainWindow) {
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.focus();
  }
});

app.whenReady().then(() => {
  if (!gotSingleInstanceLock) return;
  createMenu();
  createWindow();
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('before-quit', (event) => {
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
