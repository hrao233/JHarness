const { app, BrowserWindow } = require('electron');
const { readFileSync, writeFileSync } = require('node:fs');
const path = require('node:path');

app.whenReady().then(async () => {
  const win = new BrowserWindow({ show: false, width: 1200, height: 800,
    webPreferences: { contextIsolation: true, nodeIntegration: false } });
  await win.loadFile(path.join(process.argv[2], 'index.html'));
  const mock = `
    window.savedUsage = null;
    window.contextPending = [];
    window.jharness = new Proxy({
      state: async () => ({ projects: [{ id: 'p1', name: 'Test project', sessions: [
        { id: 's1', title: 'First session', updatedAt: 2 }, { id: 's2', title: 'Empty session', updatedAt: 1 }
      ] }], models: [{ id: 'model', name: 'Test model', hasKey: true }], defaultModelId: 'model' }),
      task: async () => ({}),
      onEvent: callback => { window.emit = callback; return () => {}; },
      chat: async (project, session, text, runId) => { window.runId = runId; },
      context: async (project, session) => {
        if (window.deferContext) return new Promise(resolve => window.contextPending.push(resolve));
        return { tokenUsage: session === 's1' ? window.savedUsage : null };
      }
    }, { get: (target, key) => target[key] || (async () => []) });
    void 0;
  `;
  const bundle = readFileSync(path.join(process.argv[2], 'fixture.js'), 'utf8');
  await win.webContents.executeJavaScript(mock);
  await win.webContents.executeJavaScript(bundle);
  await win.webContents.executeJavaScript(`(async () => {
    const wait = () => new Promise(resolve => setTimeout(resolve, 30));
    const until = async (check, label) => {
      for (let i = 0; i < 100; i++) { if (check()) return; await wait(); }
      throw new Error(label + ': ' + document.body.innerText);
    };
    const footer = () => document.querySelector('.token-usage');
    const assert = (value, label) => { if (!value) throw new Error(label + ': ' + document.body.innerText); };
    const send = async () => {
      const input = document.querySelector('.composer textarea');
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(input, 'hello');
      input.dispatchEvent(new Event('input', { bubbles: true }));
      await wait();
      input.closest('form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      await until(() => window.runId, 'chat started');
    };
    const emit = (event, data) => window.emit({ runId: window.runId, event, data });
    await until(() => document.querySelector('.composer textarea') && !document.querySelector('.composer textarea').disabled, 'app ready');
    await wait();
    await send();
    emit('loop-phase', { step: 1, phase: 'reasoning' });
    emit('usage', { modelCalls: 1, inputTokens: 1000, outputTokens: 250, cachedTokens: 750, totalTokens: 1250 });
    // Let React render the real running status before completing the turn.
    await until(() => document.body.innerText.includes('1,250'), 'live usage');
    window.savedUsage = { modelCalls: 1, inputTokens: 1000, outputTokens: 250, cachedTokens: 750, totalTokens: 1250 };
    emit('done', {});
    await wait();
    assert(footer()?.textContent.includes('1,250'), 'completed usage remains in footer');
    assert(footer().textContent.includes('75.0%'), 'cache rate uses input tokens');
    assert(footer().textContent.includes('750'), 'cached token count remains');

    const switchTo = async title => {
      [...document.querySelectorAll('button')].find(button => button.textContent.includes(title)).click();
      await wait();
    };
    await switchTo('Empty session');
    assert(!footer(), 'empty session must not inherit usage');
    await switchTo('First session');
    await until(() => footer()?.textContent.includes('1,250'), 'persisted session usage restored');

    // The next run is a new per-run counter; the footer is a session total.
    window.runId = null;
    await send();
    emit('usage', { modelCalls: 1, inputTokens: 100, outputTokens: 50, cachedTokens: 0, totalTokens: 150 });
    await until(() => footer()?.textContent.includes('1,400'), 'next run adds to existing usage');
    emit('usage', { modelCalls: 2, inputTokens: 200, outputTokens: 100, cachedTokens: 50, totalTokens: 300 });
    await until(() => footer()?.textContent.includes('1,550'), 'cumulative run events are not double counted');
    assert(footer().textContent.includes('66.7%'), 'cumulative cache rate');
    window.savedUsage = { modelCalls: 3, inputTokens: 1200, outputTokens: 350, cachedTokens: 800, totalTokens: 1550 };
    emit('done', {});
    await wait();
    assert(footer()?.textContent.includes('1,550'), 'second completed usage remains');

    // Delayed snapshots from another selection cannot overwrite the visible session.
    window.deferContext = true;
    await switchTo('Empty session');
    await switchTo('First session');
    window.deferContext = false;
    const pending = window.contextPending.splice(0);
    pending.at(-1)?.({ tokenUsage: window.savedUsage });
    await wait();
    pending[0]?.({ tokenUsage: { modelCalls: 1, inputTokens: 999, totalTokens: 999 } });
    await wait();
    assert(footer()?.textContent.includes('1,550'), 'stale session response ignored');

    // Interrupted/error runs keep observed usage even if archive refresh fails.
    window.runId = null;
    await send();
    emit('usage', { modelCalls: 1, inputTokens: 100, outputTokens: 50, cachedTokens: 0, totalTokens: 150 });
    await until(() => footer()?.textContent.includes('1,700'), 'partial run usage');
    window.jharness.context = async () => { throw new Error('temporarily unavailable'); };
    emit('error', { message: 'interrupted test run' });
    emit('done', { status: 'INTERRUPTED' });
    await wait();
    assert(footer()?.textContent.includes('1,700'), 'interrupted usage remains when refresh fails');
  })()`);
  // A fresh page must recover usage without receiving any live usage events.
  await win.loadFile(path.join(process.argv[2], 'index.html'));
  await win.webContents.executeJavaScript(mock + `
    window.savedUsage = { modelCalls: 3, inputTokens: 1200, outputTokens: 350, cachedTokens: 800, totalTokens: 1550 };
    void 0;
  `);
  await win.webContents.executeJavaScript(bundle);
  await win.webContents.executeJavaScript(`(async () => {
    for (let i = 0; i < 100; i++) {
      const footer = document.querySelector('.token-usage');
      if (footer?.textContent.includes('1,550') && footer.textContent.includes('66.7%')) return;
      await new Promise(resolve => setTimeout(resolve, 30));
    }
    throw new Error('page reload did not restore archived token usage');
  })()`);
  if (process.env.JHARNESS_TOKEN_SCREENSHOT) {
    writeFileSync(process.env.JHARNESS_TOKEN_SCREENSHOT, (await win.webContents.capturePage()).toPNG());
  }
  // A provider can report no cached input, or output without any input usage.
  for (const [inputTokens, outputTokens, rate] of [[100, 10, '0.0%'], [0, 10, '—']]) {
    await win.loadFile(path.join(process.argv[2], 'index.html'));
    await win.webContents.executeJavaScript(mock + `
      window.savedUsage = { modelCalls: 1, inputTokens: ${inputTokens}, outputTokens: ${outputTokens}, cachedTokens: 0, totalTokens: ${inputTokens + outputTokens} };
      void 0;
    `);
    await win.webContents.executeJavaScript(bundle);
    await win.webContents.executeJavaScript(`(async () => {
      for (let i = 0; i < 100; i++) {
        const text = document.querySelector('.token-usage')?.textContent || '';
        if (text.includes('${rate}') && !text.includes('NaN') && !text.includes('Infinity')) return;
        await new Promise(resolve => setTimeout(resolve, 30));
      }
      throw new Error('Incorrect cache rate for zero cached/input tokens');
    })()`);
  }
  console.log('TOKEN_USAGE_UI_OK');
  app.quit();
}).catch(error => { console.error(error); app.exit(1); });
