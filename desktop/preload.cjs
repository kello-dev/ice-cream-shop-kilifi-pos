const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('kilifiDesktop', {
  getServerUrl: () => ipcRenderer.invoke('get-server-url'),
  saveServerUrl: (url) => ipcRenderer.invoke('save-server-url', url),
  retryConnect: () => ipcRenderer.invoke('retry-connect'),
  openSetup: () => ipcRenderer.invoke('open-setup'),
  getHybridInfo: () => ipcRenderer.invoke('get-hybrid-info'),
  hybridEnroll: (payload) => ipcRenderer.invoke('hybrid-enroll', payload),
  hybridActivate: (payload) => ipcRenderer.invoke('hybrid-activate', payload),
  retryStartup: () => ipcRenderer.invoke('retry-startup'),
  onStartupError: (cb) => {
    if (typeof cb !== 'function') return;
    ipcRenderer.on('startup-error', (_event, msg) => cb(msg));
  },
  getUpdateState: () => ipcRenderer.invoke('get-update-state'),
  checkForUpdates: (opts) => ipcRenderer.invoke('check-for-updates', opts),
  downloadUpdate: () => ipcRenderer.invoke('download-update'),
  postponeUpdate: () => ipcRenderer.invoke('postpone-update'),
  installUpdate: (safetyState) => ipcRenderer.invoke('install-update', safetyState),
  onUpdateStatus: (cb) => {
    if (typeof cb !== 'function') return () => {};
    const listener = (_event, state) => cb(state);
    ipcRenderer.on('desktop-update-status', listener);
    return () => ipcRenderer.removeListener('desktop-update-status', listener);
  },
});
