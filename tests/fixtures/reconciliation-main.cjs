const { app, BrowserWindow } = require('electron');
const { readFileSync } = require('node:fs');
app.whenReady().then(async () => {
  const win = new BrowserWindow({ show: false, webPreferences: { contextIsolation: true, nodeIntegration: false } });
  await win.loadURL('data:text/html,<div id="root"></div>');
  await win.webContents.executeJavaScript(readFileSync(process.argv[2], 'utf8'));
  const result = await win.webContents.executeJavaScript(`(async () => {
    const wait = () => new Promise(resolve => setTimeout(resolve, 50));
    for (let i = 0; i < 100 && document.querySelectorAll('.uncertain-call').length !== 2; i++) await wait();
    const calls = [...document.querySelectorAll('.uncertain-call')];
    const submit = [...document.querySelectorAll('button')].find(button => button.textContent === '提交核对并继续');
    const initiallyDisabled = submit.disabled;
    calls[0].querySelectorAll('button')[1].click();
    await wait();
    const partialDisabled = submit.disabled;
    calls[1].querySelectorAll('button')[0].click();
    const input = calls[0].querySelector('input');
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, '已核对输出');
    input.dispatchEvent(new Event('input', { bubbles: true }));
    await wait();
    const ready = !submit.disabled;
    submit.click();
    await wait();
    return { initiallyDisabled, partialDisabled, ready, result: window.recoveryResult };
  })()`);
  console.log('RECONCILIATION_UI ' + JSON.stringify(result));
  app.quit();
}).catch(error => { console.error(error); app.exit(1); });
