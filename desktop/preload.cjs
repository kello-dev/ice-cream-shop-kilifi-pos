const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('kilifiDesktop', {
  getServerUrl: () => ipcRenderer.invoke('get-server-url'),
  saveServerUrl: (url) => ipcRenderer.invoke('save-server-url', url),
  retryConnect: () => ipcRenderer.invoke('retry-connect'),
  openSetup: () => ipcRenderer.invoke('open-setup'),
});
