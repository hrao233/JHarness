const path = require('node:path');
const { createInterface } = require('node:readline');
const { finished } = require('node:stream/promises');
const { existsSync } = require('node:fs');
const { randomUUID } = require('node:crypto');
const { BackendStderr } = require('./backend-stderr.cjs');
const { ChatGptError } = require('./chatgpt-oauth.cjs');

function createBackendClient({ app, spawn, getWin, getBrowserPanes, observeAutomationEvent, activeRuns, isQuitting, logger,
    chatGptAccess }) {
  let backend;
  let backendLogFlushed;
  const pending = new Map();
function startBackend(directory) {
  const root = app.isPackaged ? process.resourcesPath : path.join(__dirname, '..', '..', '..');
  const { resourceLayout, runtimeEnvironment } = require(app.isPackaged
    ? '../shared/resource-layout.cjs' : '../../shared/resource-layout.cjs');
  const java = path.join(root, 'runtime', 'bin', 'java.exe');
  const jar = app.isPackaged ? path.join(root, 'backend.jar')
    : path.join(root, 'apps', 'backend', 'target', 'jharness-backend.jar');
  backend = spawn(existsSync(java) ? java : 'java', ['-Dfile.encoding=UTF-8', '-jar', jar, directory],
    { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
      env: runtimeEnvironment(resourceLayout(root, path.dirname(directory))) });
  const child = backend;
  createInterface({ input: backend.stdout }).on('line', line => {
    let message;
    try { message = JSON.parse(line); } catch { return; }
    if (message.hostRequest === 'chatGptAccess') {
      if (typeof message.id !== 'string' || typeof message.accountId !== 'string') return;
      const reply = params => {
        if (backend === child && child.stdin.writable && !isQuitting()) {
          child.stdin.write(JSON.stringify({ method: 'hostCredentials', params: { id: message.id, ...params } }) + '\n');
        }
      };
      Promise.resolve().then(() => chatGptAccess(message.accountId)).then(
        reply,
        error => reply({ error: error instanceof ChatGptError
          ? error.message : '无法读取 ChatGPT 账号，请在模型设置检查登录状态。' })
      );
      return;
    }
    if (message.event) {
      getBrowserPanes().event(message);
      void observeAutomationEvent(message);
      if (message.event === 'done') activeRuns.delete(message.runId);
      if (getWin() && !getWin().isDestroyed()) getWin().webContents.send('jh:event', message);
      return;
    }
    const request = pending.get(message.id);
    if (!request) return;
    pending.delete(message.id);
    clearTimeout(request.timer);
    if (message.error) request.reject(new Error(message.error));
    else request.resolve(message.result);
  });
  const diagnostics = new BackendStderr(app.getPath('userData'));
  backendLogFlushed = finished(diagnostics).catch(() => {});
  backend.stderr.once('error', () => diagnostics.end());
  backend.stderr.pipe(diagnostics);
  backend.stdin.on('error', () => {});
  function fail(reason) {
    if (backend !== child) return;
    backend = undefined;
    if (!isQuitting()) {
      // Reject RPCs on exit immediately, but read the final diagnostic after stderr closes.
      child.once('close', () => {
        logger().error(['Java 后端已退出。', reason, diagnostics.summary()].filter(Boolean).join(' '));
      });
    }
    for (const request of pending.values()) {
      clearTimeout(request.timer);
      request.reject(new Error('Java 后端已退出。请重新打开 JHarness。'));
    }
    pending.clear();
    for (const runId of activeRuns) {
      if (getWin() && !getWin().isDestroyed()) {
        getWin().webContents.send('jh:event', { runId, event: 'error', data: { message: 'Java 后端已退出。' } });
        getWin().webContents.send('jh:event', { runId, event: 'done', data: {} });
      }
    }
    activeRuns.clear();
  }
  backend.once('error', error => fail(error.message));
  backend.once('exit', (code, signal) => fail(signal ? 'signal=' + signal : 'code=' + code));
}

async function call(method, params = {}) {
  if (['chat', 'resumeTask', 'reconcileTask', 'browserNavigate', 'browserControl'].includes(method))
    await getBrowserPanes().ensure(params.projectId);
  if (!backend?.stdin.writable) return Promise.reject(new Error('Java 后端未运行。'));
  const id = randomUUID();
  return new Promise((resolve, reject) => {
    // Commands can run for 600s; leave another minute for process/output cleanup and evidence writes.
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error('Java 后端响应超时。'));
    }, method === 'rerunCommand' ? 660000 : method === 'generateCommitMessage' ? 40000 : 35000);
    pending.set(id, { resolve, reject, timer });
    backend.stdin.write(JSON.stringify({ id, method, params }) + '\n');
  });
}


return { startBackend, call, get backend() { return backend; }, get flushed() { return backendLogFlushed; } };
}
module.exports = { createBackendClient };
