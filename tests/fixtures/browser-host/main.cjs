// Exercise the production single-view bridge without loading a personal Electron profile.
const { app, BrowserWindow, nativeImage } = require('electron');
const { createBrowserPanes } = require('../../../apps/desktop/electron/browser-pane.cjs');
app.setPath('userData', process.argv.at(-1));
if (process.argv.includes('--stall-surface-capture')) {
  app.on('web-contents-created', (_event, contents) => {
    const debug = contents.debugger;
    const sendCommand = debug.sendCommand.bind(debug);
    debug.sendCommand = (method, params, ...rest) => {
      if (method === 'Page.captureScreenshot' && params?.fromSurface)
        return new Promise(() => {});
      return sendCommand(method, params, ...rest);
    };
    const capturePage = contents.capturePage.bind(contents);
    contents.capturePage = (...args) => contents.getURL().endsWith('#empty-capture')
      ? Promise.resolve(nativeImage.createEmpty())
      : capturePage(...args);
  });
}
app.whenReady().then(async () => {
  const window = new BrowserWindow({ show: false });
  const panes = createBrowserPanes(() => window, (_, url) => process.stdout.write(JSON.stringify({ url }) + '\n'));
  await panes.ensure('fixture');
  panes.event({ event: 'browser', data: { projectId: 'fixture', phase: 'start' } });
  const stop = require('node:path').join(process.argv.at(-1), 'stop-host');
  const timer = setInterval(() => {
    if (require('node:fs').existsSync(stop)) { clearInterval(timer); panes.close(); app.quit(); }
  }, 100);
}).catch(error => { console.error(error); app.exit(1); });
