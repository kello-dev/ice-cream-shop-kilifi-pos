const { app, BrowserWindow, Menu, ipcMain, shell } = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const { validateServerUrl, isTrustedLocalFileUrl, assertTrustedIpcSender } = require('./ipcSecurity.cjs');

const CONFIG_PATH = path.join(app.getPath('userData'), 'config.json');

function loadConfig() {
  try {
    if (fs.existsSync(CONFIG_PATH)) {
      const parsed = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
      if (parsed && typeof parsed.serverUrl === 'string' && parsed.serverUrl.trim()) {
        return { serverUrl: validateServerUrl(parsed.serverUrl) };
      }
    }
  } catch {
    // ignore corrupt/insecure config and fall back to setup
  }
  const envUrl = process.env.KILIFI_POS_URL ? process.env.KILIFI_POS_URL.trim() : '';
  if (envUrl) {
    try {
      return { serverUrl: validateServerUrl(envUrl) };
    } catch {
      return { serverUrl: '' };
    }
  }
  return { serverUrl: '' };
}

function saveConfig(serverUrl) {
  const normalized = validateServerUrl(serverUrl);
  fs.mkdirSync(path.dirname(CONFIG_PATH), { recursive: true });
  fs.writeFileSync(CONFIG_PATH, JSON.stringify({ serverUrl: normalized }, null, 2));
  return normalized;
}

let mainWindow = null;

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
          label: 'Change Server URL',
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
  const { serverUrl } = loadConfig();
  if (!serverUrl) {
    await mainWindow.loadFile(path.join(__dirname, 'setup.html'));
    return;
  }
  try {
    await mainWindow.loadURL(serverUrl);
  } catch {
    await mainWindow.loadFile(path.join(__dirname, 'offline.html'));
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
    // Allowlist only WhatsApp click-to-chat receipts externally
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

ipcMain.handle('get-server-url', (event) => {
  assertTrustedIpcSender(event, {
    desktopDir: __dirname,
    configuredServerUrl: loadConfig().serverUrl,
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
  await loadConfiguredApp();
  return saved;
});
ipcMain.handle('retry-connect', async (event) => {
  assertTrustedIpcSender(event, {
    desktopDir: __dirname,
    configuredServerUrl: loadConfig().serverUrl,
    allowConfiguredOrigin: true,
    mainWebContents: mainWindow?.webContents ?? null,
  });
  await loadConfiguredApp();
});
ipcMain.handle('open-setup', async (event) => {
  assertTrustedIpcSender(event, {
    desktopDir: __dirname,
    configuredServerUrl: loadConfig().serverUrl,
    allowConfiguredOrigin: true,
    mainWebContents: mainWindow?.webContents ?? null,
  });
  if (mainWindow) await mainWindow.loadFile(path.join(__dirname, 'setup.html'));
});

app.whenReady().then(() => {
  createMenu();
  createWindow();
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
