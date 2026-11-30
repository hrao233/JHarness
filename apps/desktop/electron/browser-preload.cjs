const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('jharness', {
  browserState: project => ipcRenderer.invoke('jh:browser-state', project),
  browserControl: (project, action, url = '') => ipcRenderer.invoke('jh:browser-control', project, action, url),
  browserPresent: (project, mode) => ipcRenderer.invoke('jh:browser-present', project, mode),
  onEvent: callback => {
    const listener = (_, message) => {
      if (message?.event === 'browser-state-changed' || message?.event === 'browser') callback(message);
    };
    ipcRenderer.on('jh:event', listener);
    return () => ipcRenderer.removeListener('jh:event', listener);
  }
});
