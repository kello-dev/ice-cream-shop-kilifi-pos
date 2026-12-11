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
});
