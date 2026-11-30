const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { readFileSync } = require('node:fs');
const { mkdtemp, readFile, rm } = require('node:fs/promises');
const { createRequire } = require('node:module');
const { tmpdir } = require('node:os');
const path = require('node:path');
const { PassThrough } = require('node:stream');
const { compileFunction } = require('node:vm');

function loadElectronScript(name, mocks, fixture = {}, entry = '') {
  const file = path.resolve(__dirname, '../electron', name);
  const localRequire = createRequire(file);
  const source = readFileSync(file, 'utf8');
  return compileFunction(source + '\n' + entry, ['require', '__dirname', 'fixture'], { filename: file })(
    id => mocks[id] ?? localRequire(id), path.dirname(file), fixture);
}

test('backend exit rejects pending IPC immediately and logs the last stderr line after pipe closure', async t => {
  const data = await mkdtemp(path.join(tmpdir(), 'jharness-backend-exit-'));
  t.after(() => rm(data, { recursive: true, force: true }));
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough()
  });
  const errors = [];
  const { ping, flushed } = loadElectronScript('main.cjs', {
    electron: { app: { setName() {}, requestSingleInstanceLock: () => false, quit() {}, on() {}, getPath: () => data } },
    'node:child_process': { ...require('node:child_process'), spawn: () => child }
  }, { data, console: { error: message => errors.push(message) } }, [
    'const console = fixture.console;',
    'startBackend(fixture.data);',
    "return { ping: call('ping'), flushed: backendLogFlushed };"
  ].join('\n'));

  child.emit('exit', 7, null);
  await assert.rejects(ping, /Java 后端已退出/);
  child.stderr.end('last\nreason\n');
  child.stdout.end();
  await flushed;
  child.emit('close', 7, null);
  assert.deepEqual(errors, ['Java 后端已退出。 code=7 last reason']);
  assert.equal(await readFile(path.join(data, 'logs', 'backend.log'), 'utf8'), 'last\nreason\n');
});

test('registered IPC handlers reject foreign senders before accessing sensitive resources', async () => {
  const handlers = new Map();
  const main = {};
  const parking = {};
  const unknown = {};
  let destroyed = false;
  let copied;
  const layouts = [];
  loadElectronScript('main.cjs', {
    electron: {
      app: { setName() {}, requestSingleInstanceLock: () => false, quit() {}, on() {} },
      ipcMain: { handle: (channel, fn) => handlers.set(channel, fn) },
      clipboard: { writeText: text => { copied = text; } }
    },
    './browser-pane.cjs': { createBrowserPanes: () => ({
      ownsSender: (sender, project) => sender === parking && project === 'a',
      layout: project => layouts.push(project)
    }) },
    '../../shared/settings-store.cjs': { readSettings: () => ({ projects: [{ id: 'a' }, { id: 'b' }] }) }
  }, { webContents: main, isDestroyed: () => destroyed }, 'win = fixture; register();');

  for (const [channel, invoke] of handlers) {
    if (channel.startsWith('jh:browser-')) {
      await assert.rejects(async () => invoke({ sender: parking }, 'b'), /无效的浏览器项目/, channel);
      await assert.rejects(async () => invoke({ sender: unknown }, 'a'), /无效的浏览器项目/, channel);
    } else {
      await assert.rejects(async () => invoke({ sender: parking }), /拒绝来自未知窗口的请求。/, channel);
    }
  }
  handlers.get('jh:copy')({ sender: main }, 'text');
  assert.equal(copied, 'text');
  const layout = handlers.get('jh:browser-layout');
  layout({ sender: main }, 'b', {});
  layout({ sender: parking }, 'a', {});
  assert.deepEqual(layouts, ['b', 'a']);
  destroyed = true;
  assert.throws(() => handlers.get('jh:copy')({ sender: main }, 'other'), /拒绝来自未知窗口的请求。/);
});

test('detached browser preload exposes four APIs and forwards only browser events', () => {
  let api;
  const ipcRenderer = new EventEmitter();
  ipcRenderer.invoke = (...args) => args;
  loadElectronScript('browser-preload.cjs', { electron: { ipcRenderer, contextBridge: {
    exposeInMainWorld(key, value) { assert.equal(key, 'jharness'); api = value; }
  } } });
  assert.deepEqual(Object.keys(api).sort(), ['browserControl', 'browserPresent', 'browserState', 'onEvent']);
  assert.deepEqual(api.browserControl('a', 'reload'), ['jh:browser-control', 'a', 'reload', '']);
  assert.deepEqual(api.browserState('a'), ['jh:browser-state', 'a']);
  assert.deepEqual(api.browserPresent('a', 'dock'), ['jh:browser-present', 'a', 'dock']);
  const events = [];
  const unsubscribe = api.onEvent((...args) => events.push(args));
  for (const event of ['browser', 'error', 'browser-state-changed', 'done']) {
    ipcRenderer.emit('jh:event', { sender: ipcRenderer }, { event });
  }
  unsubscribe();
  ipcRenderer.emit('jh:event', {}, { event: 'browser' });
  assert.deepEqual(events, [[{ event: 'browser' }], [{ event: 'browser-state-changed' }]]);
});
