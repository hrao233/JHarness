const { app, BrowserWindow } = require('electron');
const assert = require('node:assert/strict');

app.whenReady().then(async () => {
  const win = new BrowserWindow({ show: false, webPreferences: { sandbox: true, contextIsolation: true } });
  await win.loadFile(process.argv[2]);
  const evaluate = script => win.webContents.executeJavaScript(script);
  async function waitFor(selector) {
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      if (await evaluate(`!!document.querySelector(${JSON.stringify(selector)})`)) return;
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    throw new Error('Missing element: ' + selector);
  }
  await waitFor('#healthy');
  await evaluate('window.failRendering = true; window.renderFixture()');
  await waitFor('[role="alert"]');
  assert.match(await evaluate('document.body.textContent'), /界面遇到错误/);
  // A persistent bad record must keep the recovery screen usable after retry.
  const attempts = await evaluate('window.renderAttempts');
  await evaluate('document.querySelector("button").click()');
  await evaluate('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
  await waitFor('[role="alert"]');
  assert.ok(await evaluate('window.renderAttempts') > attempts, 'Retry must remount the failed subtree');
  await evaluate('window.failRendering = false; document.querySelector("button").click()');
  await waitFor('#healthy');
  await evaluate('window.failRendering = true; window.renderFixture()');
  await waitFor('[role="alert"]');
  const reloaded = new Promise(resolve => win.webContents.once('did-finish-load', resolve));
  await evaluate('document.querySelectorAll("button")[1].click()').catch(() => {});
  await reloaded;
  await waitFor('#healthy');
  process.stdout.write('ERROR_BOUNDARY_OK\n');
  win.destroy();
  app.quit();
}).catch(error => {
  console.error(error);
  app.exit(1);
});
