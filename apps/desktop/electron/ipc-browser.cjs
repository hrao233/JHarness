function registerIpcBrowser({ ipcMain, getWin, browserPanes, settings, call }) {
  function browserProject(event, projectId) {
    const trusted = (getWin() && !getWin().isDestroyed() && event.sender === getWin().webContents)
      || browserPanes.ownsSender(event.sender, projectId);
    if (!trusted || !settings().projects.some(p => p.id === projectId))
      throw new Error('无效的浏览器项目');
  }
  ipcMain.handle('jh:browser-layout', (event, projectId, bounds) => {
    browserProject(event, projectId);
    browserPanes.layout(projectId, bounds);
  });
  ipcMain.handle('jh:browser-present', (event, projectId, mode) => {
    browserProject(event, projectId);
    browserPanes.present(projectId, mode);
  });
  ipcMain.handle('jh:browser-state', async (event, projectId) => {
    browserProject(event, projectId);
    return { ...await call('browserState', { projectId }), ...await browserPanes.state(projectId) };
  });
  ipcMain.handle('jh:browser-control', async (event, projectId, action, url) => {
    browserProject(event, projectId);
    const result = await call('browserControl', { projectId, action, url });
    if (getWin() && !getWin().isDestroyed()) {
      getWin().webContents.send('jh:event', { event: 'browser-state-changed', data: { projectId } });
    }
    return result;
  });
  ipcMain.handle('jh:browser-open', async (event, projectId, url) => {
    browserProject(event, projectId);
    const current = await browserPanes.state(projectId);
    await call('browserControl', { projectId, action: 'navigate', url });
    if (current.detached) {
      browserPanes.present(projectId, current.fullscreen ? 'fullscreen' : 'window');
    } else if (getWin() && !getWin().isDestroyed()) {
      getWin().webContents.send('jh:event', { event: 'browser-dock-request', data: { projectId } });
    }
    if (getWin() && !getWin().isDestroyed()) {
      getWin().webContents.send('jh:event', { event: 'browser-state-changed', data: { projectId } });
    }
    return true;
  });
}
module.exports = { registerIpcBrowser };
