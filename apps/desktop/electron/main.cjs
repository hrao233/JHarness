const { app, BrowserWindow, clipboard, dialog, ipcMain, safeStorage, shell } = require('electron');
const { execFile, spawn } = require('node:child_process');
const { promisify } = require('node:util');
const { randomUUID } = require('node:crypto');
const { createInterface } = require('node:readline');
const { finished } = require('node:stream/promises');
const { existsSync, mkdirSync, writeFileSync } = require('node:fs');
const path = require('node:path');
const { BackendStderr } = require('./backend-stderr.cjs');
const { createMcpActions } = require('./mcp-confirmation.cjs');
const { importAttachment, projectParts, label } = require('./context-parts.cjs');
const { createManager } = require('./worktree-manager.cjs');
const maintenance = require('./data-maintenance.cjs');
const { createStore: createAutomationStore } = require('./automation-store.cjs');
const { readSettings, updateSettings, findProject, legacyProject, addProject,
  ensureDefaultWorkspace, insertProject } = require(
  app.isPackaged ? '../shared/settings-store.cjs' : '../../shared/settings-store.cjs');
const git = promisify(execFile);

let win;
let backend;
let backendLogFlushed;
const browserPanes = require('./browser-pane.cjs').createBrowserPanes(() => win,
  (projectId, url) => call('configureBrowserBridge', { projectId, url }),
  message => { if (win && !win.isDestroyed()) win.webContents.send('jh:event', message); });
const activeRuns = new Set();
let dataDirectory;
let quitting = false;
let bookmarkMigration;
let worktreeManager;
let automationStore;
let automationTimer;
let automationTicking = false;
const pending = new Map();
const attachments = new Map();
const effortValues = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
const deepseekEfforts = ['none', 'low', 'high', 'max'];
const smokeMode = process.argv.includes('--jharness-smoke');

function managedWorktrees() {
  if (!worktreeManager) {
    worktreeManager = createManager(path.join(app.getPath('userData'), 'worktrees'));
  }
  return worktreeManager;
}

function fastTier(profile) {
  if (profile.provider !== 'compatible') return '';
  if (profile.fastTier !== undefined) return profile.fastTier;
  return new URL(profile.baseUrl).hostname === 'api.openai.com' ? 'fast' : '';
}

function effortLevels(profile) {
  if (profile.provider === 'deepseek') return deepseekEfforts;
  return profile.efforts || ['minimal', 'low', 'medium', 'high', 'xhigh'];
}

function resolveEffort(profile, selected) {
  const levels = effortLevels(profile);
  if (levels.includes(selected)) return selected;
  if (selected && selected !== 'default') throw new Error('当前模型未配置此推理强度。');
  return levels.includes('high') ? 'high' : levels[0];
}

function settings() {
  return readSettings(dataDirectory);
}

function changeSettings(change) {
  return updateSettings(dataDirectory, change);
}

function changeProject(id, change) {
  return changeSettings(state => {
    const project = state.projects.find(item => item.id === id);
    if (!project) throw new Error('找不到项目。');
    return change(project);
  });
}

function changeSession(projectId, sessionId, change) {
  return changeProject(projectId, project => {
    const session = project.sessions.find(item => item.id === sessionId);
    if (!session) throw new Error('找不到此会话。');
    return change(session);
  });
}

function startBackend(directory) {
  const root = app.isPackaged ? process.resourcesPath : path.join(__dirname, '..', '..', '..');
  const java = path.join(root, 'runtime', 'bin', 'java.exe');
  const jar = app.isPackaged ? path.join(root, 'backend.jar')
    : path.join(root, 'apps', 'backend', 'target', 'jharness-backend.jar');
  backend = spawn(existsSync(java) ? java : 'java', ['-Dfile.encoding=UTF-8', '-jar', jar, directory],
    { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
  createInterface({ input: backend.stdout }).on('line', line => {
    let message;
    try { message = JSON.parse(line); } catch { return; }
    if (message.event) {
      browserPanes.event(message);
      void observeAutomationEvent(message);
      if (message.event === 'done') activeRuns.delete(message.runId);
      if (win && !win.isDestroyed()) win.webContents.send('jh:event', message);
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
  const child = backend;
  function fail(reason) {
    if (backend !== child) return;
    backend = undefined;
    if (!quitting) {
      // Reject RPCs on exit immediately, but read the final diagnostic after stderr closes.
      child.once('close', () => {
        console.error(['Java 后端已退出。', reason, diagnostics.summary()].filter(Boolean).join(' '));
      });
    }
    for (const request of pending.values()) {
      clearTimeout(request.timer);
      request.reject(new Error('Java 后端已退出。请重新打开 JHarness。'));
    }
    pending.clear();
    for (const runId of activeRuns) {
      if (win && !win.isDestroyed()) {
        win.webContents.send('jh:event', { runId, event: 'error', data: { message: 'Java 后端已退出。' } });
        win.webContents.send('jh:event', { runId, event: 'done', data: {} });
      }
    }
    activeRuns.clear();
  }
  backend.once('error', error => fail(error.message));
  backend.once('exit', (code, signal) => fail(signal ? 'signal=' + signal : 'code=' + code));
}

async function call(method, params = {}) {
  if (['chat', 'resumeTask', 'reconcileTask', 'browserNavigate', 'browserControl'].includes(method))
    await browserPanes.ensure(params.projectId);
  if (!backend?.stdin.writable) return Promise.reject(new Error('Java 后端未运行。'));
  const id = randomUUID();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error('Java 后端响应超时。'));
    }, method === 'rerunCommand' ? 150000 : method === 'generateCommitMessage' ? 40000 : 35000);
    pending.set(id, { resolve, reject, timer });
    backend.stdin.write(JSON.stringify({ id, method, params }) + '\n');
  });
}

function publicSettings() {
  const state = settings();
  const models = state.models.map(({ encryptedKey, ...model }) => ({
    ...model, fastTier: fastTier(model), effortLevels: effortLevels(model), initialEffort: resolveEffort(model),
    hasKey: Boolean(encryptedKey)
  }));
  return { projects: state.projects, models, defaultModelId: state.defaultModelId, auxModelId: state.auxModelId || '' };
}

function migrateBookmarks() {
  if (!settings().bookmarks?.length) return Promise.resolve();
  if (!bookmarkMigration) {
    bookmarkMigration = call('importBookmarks', { bookmarks: settings().bookmarks }).then(() => {
      changeSettings(state => { delete state.bookmarks; });
    }).finally(() => { bookmarkMigration = undefined; });
  }
  return bookmarkMigration;
}

function modelInput(input) {
  const provider = input.provider === 'deepseek' ? 'deepseek' : 'compatible';
  const model = String(input.model || (provider === 'deepseek' ? 'deepseek-flash' : '')).trim();
  const baseUrl = provider === 'deepseek' ? 'https://api.deepseek.com' : String(input.baseUrl || '').trim();
  const saved = settings().models.find(item => item.id === input.id && item.provider === provider
    && item.baseUrl === baseUrl);
  const key = String(input.key || '').trim() || (saved?.encryptedKey
    ? safeStorage.decryptString(Buffer.from(saved.encryptedKey, 'base64')) : '');
  if (!model || !baseUrl || !key) throw new Error('请填写 Base URL、模型 ID 和 API Key。');
  if (provider === 'deepseek' && !['deepseek-flash', 'deepseek-v4-pro'].includes(model)) {
    throw new Error('请选择 DeepSeek 官方模型。');
  }
  let url;
  try { url = new URL(baseUrl); } catch { throw new Error('请输入有效的 Base URL。'); }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error('请输入有效的 HTTP 或 HTTPS Base URL。');
  }
  const profile = { provider, baseUrl, fastTier: input.fastTier };
  const tier = fastTier(profile);
  if (!['', 'fast', 'priority'].includes(tier)) throw new Error('无效的快速模式配置。');
  const efforts = Array.isArray(input.efforts) ? effortValues.filter(value => input.efforts.includes(value)) : undefined;
  return { provider, model, baseUrl, key, fastTier: tier, efforts };
}

function context(projectId, sessionId) {
  const project = settings().projects.find(item => item.id === projectId);
  if (!project || !project.sessions.some(item => item.id === sessionId)) throw new Error('找不到此会话。');
  return { projectId, sessionId, projectPath: project.directory };
}

async function openBlankSession(projectId, preferredId) {
  // Old desktop blanks have only the default title and id. A CLI writer or an
  // interrupted desktop write may have populated their log since registration.
  const examined = new Set();
  while (true) {
    const { session, created } = changeProject(projectId, project => {
      const eligible = item => item.title === '新会话' && !item.updatedAt && !examined.has(item.id);
      const preferred = project.sessions.find(item => item.id === preferredId && eligible(item));
      const blank = preferred || project.sessions.find(eligible);
      if (blank) return { session: blank, created: false };
      const session = { id: randomUUID(), title: '新会话' };
      project.sessions.unshift(session);
      return { session, created: true };
    });
    if (created) return session;
    const snapshot = await call('context', context(projectId, session.id));
    if (snapshot.asOfSeq === 0) return session;
    examined.add(session.id);
  }
}

function taskSessions() {
  return settings().projects.flatMap(project => project.sessions.map(session => ({
    projectId: project.id,
    sessionId: session.id,
    projectName: project.name,
    title: session.title
  })));
}

function conversationModel(options) {
  const state = settings();
  const profile = state.models.find(item => item.id === (options.modelId || state.defaultModelId));
  if (!profile) throw new Error('请先在设置中添加模型。');
  const model = modelInput(profile);
  if (state.auxModelId) {
    const aux = state.models.find(item => item.id === state.auxModelId);
    if (!aux) throw new Error('找不到辅助模型，请检查模型设置。');
    const { provider, baseUrl, model: name, key } = modelInput(aux);
    Object.assign(model, { auxProvider: provider, auxBaseUrl: baseUrl, auxModel: name, auxKey: key });
  }
  const effort = resolveEffort(model, options.effort);
  const fast = options.fast === true;
  if (fast && !model.fastTier) throw new Error('当前模型未配置快速模式。');
  return { model, effort, fast };
}

function automationStatus(status) {
  if (status === 'ON_COMPLETE' || status === 'completed') return 'completed';
  if (status === 'suspended') return 'suspended';
  if (status === 'ON_ERROR' || status === 'failed') return 'failed';
  if (status === 'cancelled' || status === 'ON_CANCEL') return 'cancelled';
  if (status === 'interrupted') return 'interrupted';
  return 'completed';
}

async function syncAutomationSessions() {
  if (!automationStore) return;
  const { definitions } = await automationStore.list();
  if (!definitions.length) return;
  changeSettings(state => {
    for (const definition of definitions) {
      const project = state.projects.find(item => item.id === definition.projectId);
      if (!project) continue;
      const expectedTitle = '自动任务 · ' + String(definition.name || '未命名').slice(0, 40);
      const existing = project.sessions.find(item => item.id === definition.sessionId);
      if (!existing) {
        project.sessions.unshift({
          id: definition.sessionId,
          title: expectedTitle,
          permission: 'durable',
          automation: true,
          updatedAt: definition.updatedAt || definition.createdAt || Date.now()
        });
      } else if (existing.automation && existing.title !== expectedTitle) {
        existing.title = expectedTitle;
      }
    }
  });
}

async function observeAutomationEvent(message) {
  if (!automationStore) return;
  if (message.event === 'automation-changed') {
    await syncAutomationSessions();
  } else if (message.event === 'error') {
    await automationStore.finish(message.runId, 'failed', message.data?.message || '任务失败。');
  } else if (message.event === 'done') {
    await automationStore.finish(message.runId, automationStatus(message.data?.status));
  }
}

async function launchAutomationRun(run) {
  await syncAutomationSessions();
  const project = settings().projects.find(item => item.id === run.projectId);
  const session = project?.sessions.find(item => item.id === run.sessionId);
  if (!project || !session) throw new Error('自动任务对应的项目或会话已被删除。');
  await automationStore.markRunning(run.runId);
  activeRuns.add(run.runId);
  try {
    const { model, effort, fast } = conversationModel({});
    await call('chat', {
      projectId: project.id,
      sessionId: session.id,
      projectPath: project.directory,
      ...model,
      message: run.prompt,
      runId: run.runId,
      parts: [],
      permission: 'durable',
      effort,
      autoMemory: project.autoMemory === true,
      serviceTier: fast ? model.fastTier : ''
    });
    changeSession(project.id, session.id, current => { current.updatedAt = Date.now(); });
    return true;
  } catch (error) {
    activeRuns.delete(run.runId);
    await automationStore.finish(run.runId, 'failed', error.message);
    throw error;
  }
}

async function tickAutomations() {
  if (automationTicking || !automationStore || !backend?.stdin.writable) return;
  automationTicking = true;
  try {
    const due = await automationStore.claimDue();
    for (const run of due) {
      try {
        await launchAutomationRun(run);
      } catch (error) {
        console.error('Automation failed:', run.automationName, error.message);
      }
    }
  } finally {
    automationTicking = false;
  }
}

async function initializeAutomations() {
  automationStore = createAutomationStore(path.join(app.getPath('userData'), 'automations.json'));
  await automationStore.recoverRunning();
  await syncAutomationSessions();
  clearInterval(automationTimer);
  automationTimer = setInterval(() => { void tickAutomations(); }, 15000);
  void tickAutomations();
}

function register() {
  function handleMain(channel, fn) {
    ipcMain.handle(channel, (event, ...args) => {
      if (!win || win.isDestroyed() || event.sender !== win.webContents) {
        throw new Error('拒绝来自未知窗口的请求。');
      }
      return fn(event, ...args);
    });
  }

  function browserProject(event, projectId) {
    const trusted = (win && !win.isDestroyed() && event.sender === win.webContents)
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
    if (win && !win.isDestroyed()) {
      win.webContents.send('jh:event', { event: 'browser-state-changed', data: { projectId } });
    }
    return result;
  });
  ipcMain.handle('jh:browser-open', async (event, projectId, url) => {
    browserProject(event, projectId);
    const current = await browserPanes.state(projectId);
    await call('browserControl', { projectId, action: 'navigate', url });
    if (current.detached) {
      browserPanes.present(projectId, current.fullscreen ? 'fullscreen' : 'window');
    } else if (win && !win.isDestroyed()) {
      win.webContents.send('jh:event', { event: 'browser-dock-request', data: { projectId } });
    }
    if (win && !win.isDestroyed()) {
      win.webContents.send('jh:event', { event: 'browser-state-changed', data: { projectId } });
    }
    return true;
  });
  handleMain('jh:state', () => publicSettings());
  handleMain('jh:memory', (_, projectId, operation, input = {}) => {
    const project = settings().projects.find(item => item.id === projectId);
    if (!project) throw new Error('找不到项目。');
    if (operation === 'list') return call('memoryList', { projectId });
    if (operation === 'read') return call('memoryRead', { projectId, name: input.name, archive: input.archive === true });
    if (operation === 'search') return call('memorySearch', { projectId, query: input.query });
    if (activeRuns.size) throw new Error('请在当前任务结束后修改记忆设置。');
    if (operation === 'update') return call('memoryUpdate', { projectId, text: input.text, expected: input.expected });
    if (operation === 'auto') {
      return changeProject(projectId, current => {
        current.autoMemory = input.enabled === true;
        return current.autoMemory;
      });
    }
    throw new Error('未知的记忆操作。');
  });
  handleMain('jh:copy', (_, text) => {
    if (typeof text !== 'string') throw new Error('无法复制此内容。');
    clipboard.writeText(text);
  });
  handleMain('jh:bookmarks', async () => {
    await migrateBookmarks();
    return call('listBookmarks');
  });
  handleMain('jh:bookmark-add', async (_, { projectId, sessionId, messageId }) => {
    const selected = context(projectId, sessionId);
    await migrateBookmarks();
    return call('addBookmark', { ...selected, messageId });
  });
  handleMain('jh:bookmark-remove', async (_, id) => {
    await migrateBookmarks();
    return call('removeBookmark', { id });
  });
  handleMain('jh:search-sessions', (_, query) => {
    if (typeof query !== 'string' || !query.trim() || query.length > 160) return [];
    const sessions = settings().projects.flatMap(project => project.sessions.map(session => ({
      projectId: project.id, sessionId: session.id, projectName: project.name, title: session.title,
      updatedAt: session.updatedAt || 0
    }))).sort((a, b) => b.updatedAt - a.updatedAt);
    return call('searchSessions', { query, sessions });
  });
  async function gitReview(projectId) {
    const project = settings().projects.find(item => item.id === projectId);
    if (!project) throw new Error('请先打开 Git 项目。');
    const options = { cwd: project.directory, windowsHide: true, encoding: 'utf8',
      maxBuffer: 1024 * 1024, timeout: 12000, env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' } };
    const run = args => git('git', ['--no-pager', '-c', 'color.ui=false', '-c', 'core.fsmonitor=false', ...args], options)
      .then(({ stdout }) => stdout);
    try {
      const [status, unstaged, staged] = await Promise.all([
        run(['status', '--short', '--branch', '--untracked-files=normal', '--', '.']),
        run(['diff', '--no-ext-diff', '--no-textconv', '--', '.']),
        run(['diff', '--cached', '--no-ext-diff', '--no-textconv', '--', '.'])
      ]);
      return { status, unstaged, staged, hasChanges: status.split('\n').slice(1).some(line => line.trim()) };
    } catch (error) {
      if (error.code === 'ENOENT') throw new Error('找不到 Git，请确认 Git 已安装且项目可访问。');
      if (error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') throw new Error('项目差异超过 1 MiB。');
      if (error.stderr?.includes('not a git repository')) {
        throw new Error(project.isDefault
          ? '默认工作区不是 Git 仓库，无法进行代码审查。请先在侧栏打开一个 Git 项目。'
          : '当前目录不是 Git 仓库，无法进行代码审查。');
      }
      throw new Error('无法读取当前项目的 Git 状态。');
    }
  }
  handleMain('jh:git-review', (_, projectId) => gitReview(projectId));
  handleMain('jh:git-commit-message', async (_, projectId, modelId) => {
    const { status, unstaged, staged, hasChanges } = await gitReview(projectId);
    if (!hasChanges) throw new Error('当前没有可提交的 Git 改动。');
    const { model } = conversationModel({ modelId });
    return call('generateCommitMessage', { ...model, status: status.split('\n').slice(1).join('\n').slice(0, 4000),
      diff: [staged, unstaged].filter(Boolean).join('\n').slice(0, 24000) });
  });
  handleMain('jh:worktree-create', async (_, projectId, requestedName = '') => {
    const parent = settings().projects.find(item => item.id === projectId);
    if (!parent) throw new Error('找不到项目。');
    if (parent.worktree) throw new Error('不能从隔离工作树继续创建嵌套工作树。');
    const created = await managedWorktrees().create({
      projectRoot: parent.directory,
      label: typeof requestedName === 'string' ? requestedName : ''
    }).catch(error => {
      if (parent.isDefault && /不是 Git 仓库|Git 仓库根目录/.test(error.message)) {
        throw new Error('默认工作区不是 Git 仓库，无法创建隔离工作树。请先在侧栏打开一个 Git 项目。');
      }
      throw error;
    });
    const project = {
      id: randomUUID(),
      directory: created.path,
      name: parent.name + ' · ' + created.branch.replace(/^jharness\//, ''),
      sessions: [],
      worktree: {
        ...created,
        parentProjectId: parent.id,
        parentProjectName: parent.name
      }
    };
    try {
      changeSettings(state => insertProject(state, project));
    } catch (error) {
      await managedWorktrees().remove(created, { force: true }).catch(() => {});
      throw error;
    }
    return project;
  });
  handleMain('jh:worktree-status', async (_, projectId) => {
    const project = settings().projects.find(item => item.id === projectId);
    if (!project) throw new Error('找不到项目。');
    try {
      return project.worktree
        ? await managedWorktrees().status(project.worktree)
        : await managedWorktrees().source(project.directory);
    } catch (error) {
      if (project.isDefault && /不是 Git 仓库|Git 仓库根目录/.test(error.message)) {
        throw new Error('默认工作区不是 Git 仓库，无法使用隔离工作树。请先在侧栏打开一个 Git 项目。');
      }
      throw error;
    }
  });
  handleMain('jh:worktree-review', async (_, projectId) => {
    const project = settings().projects.find(item => item.id === projectId);
    if (!project?.worktree) throw new Error('当前项目不是隔离工作树。');
    return managedWorktrees().review(project.worktree);
  });
  handleMain('jh:worktree-integrate', async (_, projectId) => {
    const project = settings().projects.find(item => item.id === projectId);
    if (!project?.worktree) throw new Error('当前项目不是隔离工作树。');
    const parent = settings().projects.find(item => item.id === project.worktree.parentProjectId);
    if (!parent || parent.worktree) throw new Error('找不到工作树的来源项目。');
    return managedWorktrees().integrate(project.worktree, parent.directory);
  });
  handleMain('jh:worktree-remove', async (_, projectId, force = false) => {
    const project = settings().projects.find(item => item.id === projectId);
    if (!project) throw new Error('找不到项目。');
    if (!project.worktree) throw new Error('当前项目不是隔离工作树。');
    await call('stopProjectBackgroundProcesses', { projectId }).catch(() => {});
    await managedWorktrees().remove(project.worktree, { force: force === true });
    changeSettings(state => { state.projects = state.projects.filter(item => item.id !== projectId); });
    return true;
  });
  handleMain('jh:maintenance-status', () => maintenance.status(app.getPath('userData')));
  handleMain('jh:maintenance-create-backup', async () => {
    const selected = await dialog.showOpenDialog(win, {
      title: '选择备份保存位置',
      properties: ['openDirectory', 'createDirectory']
    });
    if (selected.canceled || !selected.filePaths[0]) return null;
    return maintenance.createBackup(app.getPath('userData'), selected.filePaths[0]);
  });
  handleMain('jh:maintenance-inspect-backup', async () => {
    const selected = await dialog.showOpenDialog(win, {
      title: '选择 JHarness 备份目录',
      properties: ['openDirectory']
    });
    if (selected.canceled || !selected.filePaths[0]) return null;
    return maintenance.inspectBackup(selected.filePaths[0]);
  });
  handleMain('jh:maintenance-restore', async (_, backupDirectory) => {
    if (activeRuns.size) throw new Error('请等待所有任务结束后再恢复数据。');
    const result = await maintenance.restoreBackup(app.getPath('userData'), backupDirectory);
    setTimeout(() => {
      app.relaunch();
      app.exit(0);
    }, 900);
    return result;
  });
  handleMain('jh:maintenance-open-data', () => shell.openPath(app.getPath('userData')));
  handleMain('jh:automations', async () => {
    if (!automationStore) throw new Error('自动任务调度尚未启动。');
    return automationStore.list();
  });
  handleMain('jh:automation-create', async (_, input = {}) => {
    if (!automationStore) throw new Error('自动任务调度尚未启动。');
    const project = settings().projects.find(item => item.id === input.projectId);
    if (!project) throw new Error('找不到自动任务项目。');
    const session = {
      id: randomUUID(),
      title: '自动任务 · ' + String(input.name || '未命名').slice(0, 40),
      permission: 'durable',
      automation: true,
      updatedAt: Date.now()
    };
    changeProject(project.id, current => current.sessions.unshift(session));
    try {
      return await automationStore.create({
        name: input.name,
        prompt: input.prompt,
        projectId: project.id,
        sessionId: session.id,
        scheduleType: input.scheduleType,
        intervalMinutes: input.intervalMinutes,
        timeOfDay: input.timeOfDay,
        daysOfWeek: input.daysOfWeek,
        runAt: Number(input.runAt)
      });
    } catch (error) {
      changeProject(project.id, current => {
        current.sessions = current.sessions.filter(item => item.id !== session.id);
      });
      throw error;
    }
  });
  handleMain('jh:automation-update', (_, id, patch = {}) => {
    if (!automationStore) throw new Error('自动任务调度尚未启动。');
    return automationStore.update(id, patch);
  });
  handleMain('jh:automation-remove', (_, id) => {
    if (!automationStore) throw new Error('自动任务调度尚未启动。');
    return automationStore.remove(id);
  });
  handleMain('jh:automation-run', async (_, id) => {
    if (!automationStore) throw new Error('自动任务调度尚未启动。');
    const run = await automationStore.runNow(id);
    await launchAutomationRun(run);
    return run;
  });
  handleMain('jh:automation-retry', async (_, runId) => {
    if (!automationStore) throw new Error('自动任务调度尚未启动。');
    const run = await automationStore.retry(runId);
    await launchAutomationRun(run);
    return run;
  });
  handleMain('jh:automation-cancel', async (_, runId) => {
    if (!automationStore) throw new Error('自动任务调度尚未启动。');
    await call('stop', { runId });
    activeRuns.delete(runId);
    return automationStore.finish(runId, 'cancelled');
  });
  handleMain('jh:project', async () => {
    const result = await dialog.showOpenDialog(win, { title: '打开项目', properties: ['openDirectory'] });
    if (result.canceled) return null;
    const directory = result.filePaths[0];
    return changeSettings(state => findProject(state, directory)
      || addProject(state, directory, legacyProject(dataDirectory, directory)));
  });
  handleMain('jh:project-open-directory', async (_, projectId) => {
    const project = settings().projects.find(item => item.id === projectId);
    if (!project) throw new Error('找不到项目。');
    const error = await shell.openPath(project.directory);
    if (error) throw new Error('无法打开项目目录：' + error);
    return true;
  });
  handleMain('jh:session', (_, projectId, preferredId) => openBlankSession(projectId, preferredId));
  for (const [channel, method] of [
    ['background-processes', 'listBackgroundProcesses'],
    ['background-output', 'readBackgroundProcess'],
    ['background-stop', 'stopBackgroundProcess']
  ]) {
    handleMain('jh:' + channel, (_, projectId, processId) => {
      if (!settings().projects.some(project => project.id === projectId)) throw new Error('找不到项目。');
      return call(method, { projectId, processId });
    });
  }
  handleMain('jh:history', (_, project, session) => call('history', context(project, session)));
  handleMain('jh:context', (_, project, session) => call('context', context(project, session)));
  handleMain('jh:checkpoints', (_, projectId, sessionId = '') => {
    const project = settings().projects.find(item => item.id === projectId);
    if (!project) throw new Error('找不到项目。');
    return call('checkpoints', { projectId, projectPath: project.directory, sessionId });
  });
  handleMain('jh:checkpoint', (_, projectId, checkpointId) => {
    const project = settings().projects.find(item => item.id === projectId);
    if (!project) throw new Error('找不到项目。');
    return call('checkpoint', { projectId, projectPath: project.directory, checkpointId });
  });
  handleMain('jh:restore-checkpoint', (_, projectId, checkpointId) => {
    const project = settings().projects.find(item => item.id === projectId);
    if (!project) throw new Error('找不到项目。');
    return call('restoreCheckpoint', { projectId, projectPath: project.directory, checkpointId });
  });
  handleMain('jh:preview-change-set', (_, projectId, sessionId, runId) =>
    call('previewChangeSet', { ...context(projectId, sessionId), runId }));
  handleMain('jh:restore-change-set', (_, projectId, sessionId, runId) =>
    call('restoreChangeSet', { ...context(projectId, sessionId), runId }));
  handleMain('jh:change-sets', (_, projectId, sessionId, runId) =>
    call('changeSets', { ...context(projectId, sessionId), runId }));
  handleMain('jh:report', (_, projectId, sessionId) =>
    call('taskReport', context(projectId, sessionId)));
  handleMain('jh:rerun-command', (_, projectId, sessionId, runId, commandId) =>
    call('rerunCommand', { ...context(projectId, sessionId), runId, commandId }));
  handleMain('jh:verify-criterion', (_, projectId, sessionId, runId, criterionId, commandId, jsonSchema, expectedExitCode = 0) => {
    const evidence = { ...context(projectId, sessionId), runId, criterionId, commandId };
    return jsonSchema == null
      ? call('verifyCriterion', { ...evidence, expectedExitCode })
      : call('verifyJsonCriterion', { ...evidence, jsonSchema });
  });
  handleMain('jh:open-command-log', async (_, projectId, sessionId, runId, commandId) => {
    const file = await call('commandLog', { ...context(projectId, sessionId), runId, commandId });
    const error = await shell.openPath(file);
    if (error) throw new Error('无法打开命令日志：' + error);
  });
  handleMain('jh:open-artifact', async (_, projectId, sessionId, artifactId) => {
    const selected = context(projectId, sessionId);
    const artifact = await call('taskArtifact', { ...selected, artifactId });
    if (!existsSync(artifact.filePath)) throw new Error('交付物文件已被移动或删除。');
    const error = await shell.openPath(artifact.filePath);
    if (error) throw new Error('无法打开交付物：' + error);
    return true;
  });
  handleMain('jh:export-session', async (_, projectId, sessionId, format, title) => {
    const selected = context(projectId, sessionId);
    if (!['markdown', 'json'].includes(format)) throw new Error('不支持的导出格式。');
    const exported = await call('exportSession', {
      ...selected,
      format,
      title: typeof title === 'string' ? title.slice(0, 200) : ''
    });
    const result = await dialog.showSaveDialog(win, {
      title: '导出会话',
      defaultPath: path.join(app.getPath('documents'), exported.filename),
      filters: [format === 'markdown'
        ? { name: 'Markdown', extensions: ['md'] }
        : { name: 'JSON', extensions: ['json'] }]
    });
    if (result.canceled || !result.filePath) return null;
    writeFileSync(result.filePath, exported.content, 'utf8');
    return {
      path: result.filePath,
      format: exported.format,
      messages: exported.messages,
      events: exported.events
    };
  });
  handleMain('jh:fork-session', async (_, projectId, sessionId, messageId) => {
    const selected = context(projectId, sessionId);
    const project = settings().projects.find(item => item.id === projectId);
    const source = project.sessions.find(item => item.id === sessionId);
    const branchSessionId = randomUUID();
    await call('forkSession', { ...selected, branchSessionId, messageId });
    const branch = {
      id: branchSessionId,
      title: (source.title === '新会话' ? '会话' : source.title) + ' · 分叉',
      modelId: source.modelId || '',
      effort: source.effort || '',
      fast: source.fast === true,
      permission: source.permission || 'assist',
      branchOf: sessionId,
      updatedAt: Date.now()
    };
    changeProject(projectId, current => current.sessions.unshift(branch));
    return branch;
  });
  handleMain('jh:attachment', async (_, projectId, kind) => {
    const project = settings().projects.find(item => item.id === projectId);
    if (!project || !['file', 'folder', 'image'].includes(kind)) throw new Error('请选择项目和附件类型。');
    const result = await dialog.showOpenDialog(win, {
      title: { file: '添加文件', folder: '添加文件夹', image: '添加图片' }[kind],
      defaultPath: project.directory,
      properties: [kind === 'folder' ? 'openDirectory' : 'openFile', 'multiSelections'],
      ...(kind === 'image' && { filters: [{ name: '图片', extensions: ['png', 'jpg', 'jpeg'] }] })
    });
    if (result.canceled) return [];
    if (result.filePaths.length > 8) throw new Error('每次最多选择 8 项。');
    const parts = await Promise.all(result.filePaths.map(target =>
      importAttachment(target, kind === 'image' ? 'file' : kind, project.directory)));
    if (kind === 'image' && parts.some(part => part.kind !== 'image')) throw new Error('请选择 PNG 或 JPEG 图片。');
    return parts.map(({ text, image, mime, ...part }) => {
      if (attachments.size >= 16) attachments.delete(attachments.keys().next().value);
      const id = randomUUID();
      attachments.set(id, { projectId, text, image, mime, ...part });
      return { id, label: label(part), ...part };
    });
  });
  handleMain('jh:project-parts', async (_, projectId) => {
    const project = settings().projects.find(item => item.id === projectId);
    if (!project) return [];
    return (await projectParts(project.directory)).map(({ text, ...part }) => ({ ...part, label: label(part) }));
  });
  handleMain('jh:project-files', async (_, projectId) => {
    const project = settings().projects.find(item => item.id === projectId);
    if (!project) return [];
    return call('listProjectFiles', { projectPath: project.directory, limit: 2000 });
  });
  handleMain('jh:paste-image', async (_, projectId, payload = {}) => {
    const project = settings().projects.find(item => item.id === projectId);
    if (!project) throw new Error('请先打开项目。');
    const mime = String(payload.mime || '').toLowerCase();
    if (!['image/png', 'image/jpeg', 'image/webp'].includes(mime)) {
      throw new Error('仅支持粘贴 PNG、JPEG 或 WebP 图片。');
    }
    const raw = String(payload.data || '');
    if (!raw || raw.length > 7 * 1024 * 1024) throw new Error('粘贴的图片超过 5 MiB 上限。');
    const buffer = Buffer.from(raw, 'base64');
    if (!buffer.length || buffer.length > 5 * 1024 * 1024) throw new Error('粘贴的图片超过 5 MiB 上限。');
    const validMagic = mime === 'image/png'
      ? buffer.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))
      : mime === 'image/jpeg'
        ? buffer.subarray(0, 3).equals(Buffer.from('ffd8ff', 'hex'))
        : buffer.length >= 12 && buffer.subarray(0, 4).toString('ascii') === 'RIFF'
          && buffer.subarray(8, 12).toString('ascii') === 'WEBP';
    if (!validMagic) throw new Error('剪贴板图片数据格式无效。');
    const ext = mime === 'image/png' ? 'png' : mime === 'image/jpeg' ? 'jpg' : 'webp';
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(11, 19);
    const name = String(payload.name || `粘贴截图-${stamp}.${ext}`).slice(0, 80);
    if (attachments.size >= 16) attachments.delete(attachments.keys().next().value);
    const id = randomUUID();
    const item = { name, kind: 'image', mime, image: buffer.toString('base64') };
    attachments.set(id, { projectId, ...item });
    return { id, label: label(item), name, kind: 'image' };
  });
  handleMain('jh:external-plugins', (_, projectId) => call('listExternalPlugins', { projectId }));
  handleMain('jh:install-external-plugin', async (_, projectId) => {
    const result = await dialog.showOpenDialog(win, {
      title: projectId ? '为当前项目安装工具插件' : '为所有项目安装工具插件',
      properties: ['openDirectory']
    });
    if (result.canceled || !result.filePaths[0]) return null;
    return call('installExternalPlugin', { directory: result.filePaths[0], projectId });
  });
  handleMain('jh:set-external-plugin', (_, pluginId, enabled, projectId) =>
    call('setExternalPluginEnabled', { pluginId, projectId, enabled: enabled === true }));
  handleMain('jh:upgrade-external-plugin', async (_, pluginId, projectId) => {
    const change = await call('previewPluginUpgrade', { pluginId, projectId });
    const scope = projectId ? '当前项目' : '所有项目';
    if (change.fromDigest === change.toDigest) {
      await dialog.showMessageBox(win, { message: '已是当前版本', detail: pluginId + ' · ' + change.version });
      return;
    }
    const answer = await dialog.showMessageBox(win, {
      type: 'question', message: '更新' + scope + '的插件 ' + pluginId + '？',
      detail: [change.version, change.fromDigest + ' → ' + change.toDigest,
        ...change.changes.slice(0, 30), ...(change.changes.length > 30 ? ['共 ' + change.changes.length + ' 项变化'] : []),
        ...change.excerpts].join('\n'),
      buttons: ['取消', '更新此版本'], defaultId: 0, cancelId: 0
    });
    if (answer.response === 1) await call('upgradeExternalPlugin', { pluginId, projectId,
      fromDigest: change.fromDigest, toDigest: change.toDigest });
  });
  handleMain('jh:uninstall-external-plugin', (_, pluginId, projectId) =>
    call('uninstallExternalPlugin', { pluginId, projectId }));
  handleMain('jh:mcp-servers', (_, projectId) =>
    call('listMcpServers', projectId ? { projectId } : {}));
  const mcpActions = createMcpActions(call, options => dialog.showMessageBox(win, options));
  handleMain('jh:save-mcp-server', (_, server, projectId) => mcpActions.save(server, projectId));
  handleMain('jh:set-mcp-server', (_, serverId, enabled, projectId) =>
    mcpActions.setEnabled(serverId, enabled, projectId));
  handleMain('jh:test-mcp-server', (_, serverId, projectId) =>
    call('testMcpServer', projectId ? { serverId, projectId } : { serverId }));
  handleMain('jh:remove-mcp-server', (_, serverId, projectId) =>
    call('removeMcpServer', projectId ? { serverId, projectId } : { serverId }));
  handleMain('jh:test-model', (_, input) => {
    const model = modelInput(input);
    const effort = resolveEffort(model, input.testEffort);
    return call('testModel', { ...model, effort, serviceTier: input.testFast ? model.fastTier : '' });
  });
  handleMain('jh:save-model', (_, input) => {
    const { key, ...model } = modelInput(input);
    if (!safeStorage.isEncryptionAvailable()) throw new Error('Windows 凭证保护不可用。');
    const savedModelId = changeSettings(state => {
      const index = state.models.findIndex(item => item.id === input.id);
      const id = index < 0 ? randomUUID() : input.id;
      const profile = { id, ...model, encryptedKey: safeStorage.encryptString(key).toString('base64') };
      if (index < 0) state.models.push(profile);
      else state.models[index] = profile;
      if (!state.defaultModelId || input.makeDefault) state.defaultModelId = id;
      if (input.auxModelId !== undefined) {
        if (input.auxModelId && !state.models.some(item => item.id === input.auxModelId)) {
          throw new Error('请选择已保存的辅助模型。');
        }
        state.auxModelId = input.auxModelId;
      }
      return id;
    });
    return { ...publicSettings(), savedModelId };
  });
  handleMain('jh:chat', async (_, projectId, sessionId, message, runId, options = {}) => {
    const selected = context(projectId, sessionId);
    const { model, effort, fast } = conversationModel(options);
    const permission = ['ask', 'assist', 'plan', 'full', 'durable', 'create'].includes(options.permission) ? options.permission : 'assist';
    if (typeof message !== 'string' || !message.trim() || message.length > 16000) {
      throw new Error('请输入 16,000 字符以内的消息。');
    }
    activeRuns.add(runId);
    try {
      const requested = Array.isArray(options.parts) ? options.parts : [];
      if (requested.length > 8) throw new Error('每条消息最多附加 8 项。');
      const local = requested.some(part => part.source) ? await projectParts(selected.projectPath) : [];
      const parts = requested.map(part => {
        const attachment = attachments.get(part.id);
        const item = attachment?.projectId === projectId ? attachment
          : local.find(value => value.source === part.source && value.kind === part.kind);
        if (!item) throw new Error('附件已失效，请重新添加。');
        if (item.image && model.provider === 'deepseek' && model.model !== 'deepseek-flash') {
          throw new Error('当前 DeepSeek 官方模型不接受图片。请选择 DeepSeek Flash。');
        }
        return { label: label(item), text: item.text, image: item.image, mime: item.mime, kind: item.kind };
      });
      const autoMemory = settings().projects.find(item => item.id === projectId).autoMemory === true;
      await call('chat', { ...selected, ...model, message, runId, parts, permission, effort, autoMemory,
        serviceTier: fast ? model.fastTier : '' });
      const title = changeSession(projectId, sessionId, session => {
        if (session.title === '新会话') session.title = message.trim().replace(/\s+/g, ' ').slice(0, 40);
        Object.assign(session, { modelId: options.modelId || '', effort, fast, permission, updatedAt: Date.now() });
        return session.title;
      });
      for (const part of requested) attachments.delete(part.id);
      return title;
    } catch (error) {
      activeRuns.delete(runId);
      throw error;
    }
  });
  handleMain('jh:task', (_, projectId, sessionId) => call('task', context(projectId, sessionId)));
  handleMain('jh:tasks', () => call('tasks', { sessions: taskSessions() }));
  handleMain('jh:change-permission', async (_, projectId, sessionId, runId, permission) => {
    const selected = context(projectId, sessionId);
    const applied = await call('changePermission', { ...selected, runId, permission });
    if (applied) changeSession(projectId, sessionId, session => { session.permission = permission; });
    return applied;
  });
  handleMain('jh:steer', (_, runId, message) => {
    if (typeof message !== 'string' || !message.trim() || message.length > 16000) {
      throw new Error('补充指令需要在 16,000 字符以内。');
    }
    return call('steer', { runId, message });
  });
  handleMain('jh:queue-task', async (_, projectId, sessionId, message, runId, options = {}) => {
    const selected = context(projectId, sessionId);
    const { model, effort, fast } = conversationModel(options);
    if (typeof message !== 'string' || !message.trim() || message.length > 16000) {
      throw new Error('请输入 16,000 字符以内的消息。');
    }
    const autoMemory = settings().projects.find(item => item.id === projectId).autoMemory === true;
    activeRuns.add(runId);
    try {
      await call('chat', { ...selected, ...model, message, runId, parts: [], permission: 'durable', effort,
        autoMemory, serviceTier: fast ? model.fastTier : '' });
      changeSession(projectId, sessionId, session => {
        if (session.title === '新会话') session.title = message.trim().replace(/\s+/g, ' ').slice(0, 40);
        Object.assign(session, { modelId: options.modelId || '', effort, fast, permission: 'durable', updatedAt: Date.now() });
      });
      return true;
    } catch (error) {
      activeRuns.delete(runId);
      throw error;
    }
  });
  handleMain('jh:resume-task', async (_, projectId, sessionId, turnId, runId, answers = {}, options = {}) => {
    const selected = context(projectId, sessionId);
    if (!answers || typeof answers !== 'object' || Array.isArray(answers)
      || Object.values(answers).some(answer => typeof answer !== 'boolean')) {
      throw new Error('审批选择无效。');
    }
    const { model, effort, fast } = conversationModel(options);
    const autoMemory = settings().projects.find(item => item.id === projectId).autoMemory === true;
    activeRuns.add(runId);
    try {
      const result = await call('resumeTask', { ...selected, ...model, permission: options.permission, turnId, runId, answers, effort, autoMemory,
        serviceTier: fast ? model.fastTier : '' });
      if (result && options.permission) changeSession(projectId, sessionId, session => { session.permission = options.permission; });
      return result;
    } catch (error) {
      activeRuns.delete(runId);
      throw error;
    }
  });
  handleMain('jh:reconcile-task', async (_, projectId, sessionId, turnId, runId,
    answers = {}, outcomes = {}, options = {}) => {
    const selected = context(projectId, sessionId);
    if (!answers || typeof answers !== 'object' || Array.isArray(answers)
      || Object.values(answers).some(answer => typeof answer !== 'boolean')) {
      throw new Error('审批选择无效。');
    }
    if (!outcomes || typeof outcomes !== 'object' || Array.isArray(outcomes)
      || Object.values(outcomes).some(outcome => !['success', 'error'].includes(outcome))) {
      throw new Error('请逐项确认工具操作的核对结果。');
    }
    const { model, effort, fast } = conversationModel(options);
    const autoMemory = settings().projects.find(item => item.id === projectId).autoMemory === true;
    activeRuns.add(runId);
    try {
      const result = await call('reconcileTask', { ...selected, ...model, permission: options.permission, turnId, runId, answers, outcomes,
        effort, autoMemory, serviceTier: fast ? model.fastTier : '' });
      if (result && options.permission) changeSession(projectId, sessionId, session => { session.permission = options.permission; });
      return result;
    } catch (error) {
      activeRuns.delete(runId);
      throw error;
    }
  });
  handleMain('jh:cancel-task', (_, projectId, sessionId, turnId) =>
    call('cancelTask', { ...context(projectId, sessionId), turnId }));
  handleMain('jh:stop-subagent', (_, projectId, sessionId, runId, subagentId) => {
    if (typeof subagentId !== 'string' || !subagentId.trim() || subagentId.length > 400) {
      throw new Error('子代理标识无效。');
    }
    return call('stopSubagent', { ...context(projectId, sessionId), runId: runId || '', subagentId });
  });
  handleMain('jh:stop', (_, runId) => call('stop', { runId }));
  handleMain('jh:approve', (_, runId, approvalId, allow) =>
    call('approve', { runId, approvalId, allow: allow === true }));
  handleMain('jh:list-interrupted-approvals', async (_, projectId) => {
    if (!settings().projects.some(item => item.id === projectId)) throw new Error('找不到项目。');
    const approvals = await call('approvals', { projectId });
    return approvals.filter(item => item.status === 'INTERRUPTED');
  });
  handleMain('jh:dismiss-interrupted-approval', (_, projectId, approvalId) => {
    if (!settings().projects.some(item => item.id === projectId)) throw new Error('找不到项目。');
    return call('dismissApproval', { projectId, approvalId });
  });
}

async function smokeInterruptedApproval() {
  async function waitFor(check, message) {
    const deadline = Date.now() + 10000;
    while (Date.now() < deadline) {
      const value = check();
      if (value) return value;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    throw new Error(message);
  }

  const selector = 'details.interrupted-approvals';
  const details = await waitFor(() => document.querySelector(selector), 'Interrupted approval did not render');
  const summary = details.querySelector('summary');
  summary.click();
  const dismiss = [...details.querySelectorAll('button')].find(button => button.textContent.trim() === '清除记录');
  if (!details.open || !dismiss) throw new Error('Interrupted approval details could not be opened');
  const result = { heading: summary.innerText, text: details.innerText, url: location.href };
  dismiss.click();
  await waitFor(() => !document.querySelector(selector), 'Dismissed approval still renders');
  const toolsButton = document.querySelector('button[aria-label="工作区工具"]');
  if (!toolsButton || toolsButton.disabled) throw new Error('Workspace tools missing');
  async function chooseTool(id) {
    await waitFor(() => !document.querySelector('.inspector-select'), 'Previous inspector did not close');
    toolsButton.click();
    return waitFor(() => document.querySelector('.inspector-select'), 'Inspector did not open')
      .then(select => {
        select.value = id;
        select.dispatchEvent(new Event('change', { bubbles: true }));
      });
  }
  toolsButton.click();
  const contextDialog = await waitFor(
    () => document.querySelector('dialog.nav-context'), 'Context dialog did not open');
  await waitFor(
    () => contextDialog.innerText.includes('当前会话还没有模型请求记录'),
    'Context empty state did not load');
  result.context = contextDialog.innerText;
  contextDialog.querySelector('.dialog-head button').click();
  await chooseTool('reports');
  const reportDialog = await waitFor(
    () => document.querySelector('dialog.nav-reports'), 'Task report dialog did not open');
  await waitFor(
    () => reportDialog.innerText.includes('当前会话还没有任务报告'),
    'Task report empty state did not load');
  result.reports = reportDialog.innerText;
  reportDialog.querySelector('.dialog-head button').click();
  document.querySelector('.tool-list summary').click();
  const worktreeButton = [...document.querySelectorAll('button')]
    .find(button => button.title === '隔离工作树');
  if (!worktreeButton) throw new Error('Worktree entry missing');
  worktreeButton.click();
  const worktreeDialog = await waitFor(
    () => document.querySelector('dialog.nav-worktrees'), 'Worktree dialog did not open');
  await waitFor(
    () => worktreeDialog.innerText.includes('隔离工作树'),
    'Worktree panel did not render');
  result.worktrees = worktreeDialog.innerText;
  worktreeDialog.querySelector('.dialog-head button').click();
  document.querySelector('.tool-list summary').click();
  const automationButton = [...document.querySelectorAll('button')]
    .find(button => button.title === '自动任务');
  if (!automationButton) throw new Error('Automation entry missing');
  automationButton.click();
  const automationDialog = await waitFor(
    () => document.querySelector('dialog.nav-automations'), 'Automation dialog did not open');
  await waitFor(
    () => automationDialog.innerText.includes('当前项目还没有自动任务'),
    'Automation empty state did not load');
  result.automations = automationDialog.innerText;
  automationDialog.querySelector('.dialog-head button').click();
  document.querySelector('.tool-list summary').click();
  const maintenanceButton = [...document.querySelectorAll('button')]
    .find(button => button.title === '数据与运维');
  if (!maintenanceButton) throw new Error('Maintenance entry missing');
  maintenanceButton.click();
  const maintenanceDialog = await waitFor(
    () => document.querySelector('dialog.nav-maintenance'), 'Maintenance dialog did not open');
  await waitFor(
    () => maintenanceDialog.innerText.includes('本地数据与恢复'),
    'Maintenance panel did not render');
  result.maintenance = maintenanceDialog.innerText;
  maintenanceDialog.querySelector('.dialog-head button').click();
  await chooseTool('checkpoints');
  const checkpointDialog = await waitFor(
    () => document.querySelector('dialog.nav-checkpoints'), 'Checkpoint dialog did not open');
  await waitFor(
    () => checkpointDialog.innerText.includes('当前会话还没有文件检查点'),
    'Checkpoint empty state did not load');
  result.checkpoints = checkpointDialog.innerText;
  checkpointDialog.querySelector('.dialog-head button').click();
  await chooseTool('browser');
  const pane = await waitFor(() => document.querySelector('dialog.nav-browser input[aria-label="网页地址"]'),
    'Browser address bar did not render');
  result.browser = pane.getAttribute('aria-label');
  const state = await window.jharness.state();
  const project = state.projects.find(item => !item.isDefault) || state.projects[0];
  result.project = project?.name || '';
  const projectId = project.id;
  async function waitVisibility(expected) {
    for (let i = 0; i < 80; i++) {
      if ((await window.jharness.browserState(projectId)).visible === expected) return;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    throw new Error('Browser native visibility did not follow modal state');
  }
  if (document.querySelector('dialog.nav-browser.docked')) {
    await waitVisibility(true);
    document.querySelector('button[aria-label="设置"]').click();
    await waitFor(() => document.querySelector('dialog:modal'), 'Settings did not cover browser');
    await waitVisibility(false);
    document.querySelector('dialog:modal button[aria-label="关闭"]').click();
    await waitVisibility(true);
  }
  return result;
}

async function smokeTaskCenter() {
  async function waitFor(check, message) {
    const deadline = Date.now() + 10000;
    while (Date.now() < deadline) {
      const value = check();
      if (value) return value;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    throw new Error(message);
  }
  const button = await waitFor(() => document.querySelector('button[title="任务中心"]'), 'Task center entry missing');
  button.click();
  const dialog = await waitFor(() => document.querySelector('dialog.nav-tasks'), 'Task center did not open');
  await waitFor(() => dialog.innerText.includes('没有运行中或等待处理的任务'), 'Task center did not load');
  dialog.querySelector('.dialog-head button').click();
  document.querySelector('.tool-list summary').click();
  const pluginButton = await waitFor(
    () => document.querySelector('button[title="Skills 与插件"]'), 'Plugin entry missing');
  pluginButton.click();
  const pluginDialog = await waitFor(
    () => document.querySelector('dialog.nav-plugins'), 'Plugin dialog did not open');
  await waitFor(
    () => pluginDialog.innerText.includes('尚未显式安装外部工具插件'),
    'External plugin empty state did not load');
  return {
    title: document.title,
    text: document.body.innerText,
    taskCenter: dialog.innerText,
    plugins: pluginDialog.innerText,
    header: document.querySelector('.crumb > span')?.innerText || '',
    projects: Array.from(document.querySelectorAll('.project')).map(row => {
      const name = row.querySelector('.project-name');
      return { name: name?.innerText.trim() || '', directory: name?.title || '',
        isDefault: name?.classList.contains('default') === true };
    }),
    composerReady: !document.querySelector('.composer textarea')?.disabled,
    url: location.href
  };
}

async function smokeRecoverableTask() {
  async function waitFor(check, message) {
    const deadline = Date.now() + 12000;
    while (Date.now() < deadline) {
      const value = check();
      if (value) return value;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    throw new Error(message);
  }
  const task = await waitFor(
    () => document.querySelector('section.recoverable-task'),
    'Recoverable task did not render');
  await waitFor(
    () => task.innerText.includes('任务等待审批'),
    'Recoverable task did not expose suspended state');
  const taskText = task.innerText;
  const cancel = Array.from(task.querySelectorAll('button')).find(button => button.innerText === '取消任务');
  if (!cancel || cancel.disabled) throw new Error('Recoverable task cannot be cancelled');
  cancel.click();
  await waitFor(() => !task.isConnected, 'Cancelled task remained visible');
  return {
    title: document.title,
    text: document.body.innerText,
    task: taskText,
    project: document.querySelector('.crumb > span')?.innerText || '',
    url: location.href
  };
}

async function smokeConversationStage(stage, fixture) {
  async function waitFor(check, message) {
    const deadline = Date.now() + 15000;
    while (Date.now() < deadline) {
      const value = await check();
      if (value) return value;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    const detail = document.querySelector('dialog[open] .error-text, .notice[role="alert"]');
    throw new Error(message + (detail ? ': ' + detail.innerText : ''));
  }

  function button(root, text) {
    return Array.from(root.querySelectorAll('button')).find(element => element.innerText.trim() === text);
  }

  function setValue(element, prototype, value, type = 'input') {
    Object.getOwnPropertyDescriptor(prototype, 'value').set.call(element, value);
    element.dispatchEvent(new Event(type, { bubbles: true }));
  }

  const send = () => document.querySelector('.composer button[aria-label="发送"]');
  const reply = text => Array.from(document.querySelectorAll('.assistant-msg'))
    .find(message => message.innerText.trim() === text);
  const approval = () => Array.from(document.querySelectorAll('.approvals .approval-card'))
    .find(card => card.querySelector('code')?.innerText === fixture.file);
  async function fixtureProject() {
    const projects = (await window.jharness.state()).projects;
    return projects.find(item => item.name === fixture.projectName)
      || projects.find(item => !item.isDefault) || projects[0];
  }

  if (stage === 'send') {
    const settingsButton = await waitFor(
      () => document.querySelector('button[aria-label="设置"]'), 'Model settings button missing');
    settingsButton.click();
    const dialog = await waitFor(
      () => document.querySelector('dialog[open]'), 'Model settings dialog did not open');
    setValue(dialog.querySelector('select'), HTMLSelectElement.prototype, 'compatible', 'change');
    const endpoint = await waitFor(
      () => dialog.querySelector('input[type="url"]'), 'Compatible provider did not expose its endpoint');
    setValue(endpoint, HTMLInputElement.prototype, fixture.endpoint);
    setValue(dialog.querySelector('input[required]:not([type])'), HTMLInputElement.prototype, fixture.model);
    setValue(dialog.querySelector('input[type="password"]'), HTMLInputElement.prototype, fixture.key);
    button(dialog, '测试连接').click();
    await waitFor(() => dialog.querySelector('.success-text')?.innerText.includes(fixture.model),
      'Connection test did not receive the mock model reply');
    button(dialog, '保存').click();
    await waitFor(() => !dialog.isConnected, 'Model settings did not save');

    const fixtureEntry = await waitFor(fixtureProject, 'Fixture project is missing from the desktop state');
    const project = await waitFor(
      () => Array.from(document.querySelectorAll('.project-name'))
        .find(element => element.title === fixtureEntry.directory),
      'Project picker did not load the fixture project');
    project.click();
    const permission = await waitFor(
      () => document.querySelector('.permission-button'), 'Permission picker missing');
    permission.click();
    const ask = await waitFor(
      () => document.querySelector('.permission-menu button.mode-ask'), 'Ask permission option missing');
    ask.click();
    const input = await waitFor(
      () => document.querySelector('.composer textarea:not(:disabled)'), 'Composer did not open the project');
    setValue(input, HTMLTextAreaElement.prototype, fixture.prompt);
    const submit = await waitFor(() => send() && !send().disabled && send(), 'Prompt could not be submitted');
    submit.click();
    await waitFor(() => reply(fixture.lead), 'The first stream chunk did not render');
    await waitFor(() => !permission.disabled, 'Running task locked the permission menu');
    permission.click();
    (await waitFor(() => document.querySelector('.mode-full'), 'Full access option missing')).click();
    (await waitFor(() => document.querySelector('.confirm-full-access'), 'Full access confirmation missing')).click();
    await waitFor(() => !permission.disabled && permission.innerText.includes('完全访问'), 'Live upgrade failed');
    permission.click();
    (await waitFor(() => document.querySelector('.mode-ask'), 'Ask option missing')).click();
    await waitFor(() => !permission.disabled && permission.innerText.includes('请求批准'), 'Live downgrade failed');
    if (input.readOnly || input.disabled) throw new Error('Running task locked the message input');
    setValue(input, HTMLTextAreaElement.prototype, fixture.steering);
    (await waitFor(() => document.querySelector('[aria-label="补充当前任务"]'), 'Steering unavailable')).click();
    await waitFor(() => !input.value && Array.from(document.querySelectorAll('.user-msg'))
      .some(message => message.innerText === fixture.steering), 'Steering was not accepted');
    return;
  }

  if (stage === 'review') {
    const card = await waitFor(approval, 'The file creation approval did not render');
    card.querySelector('summary').click();
    await waitFor(() => card.querySelector('details[open] .after')?.innerText === fixture.content,
      'Approval did not display the proposed file contents');
    return;
  }

  if (stage === 'approve') {
    button(approval(), '批准这一次').click();
    await waitFor(() => reply(fixture.reply) && send() && !approval(),
      'The approved task did not finish in the conversation');
    if (fixture.paperUrl) {
      const link = await waitFor(() => reply(fixture.reply)?.querySelector('a.chat-link'),
        'Assistant markdown link did not render');
      if (link.href !== fixture.paperUrl) throw new Error('Unexpected link href: ' + link.href);
      link.click();
      const browserDialog = await waitFor(() => document.querySelector('dialog.nav-browser[open]'),
        'Clicking conversation link did not open built-in browser');
      const projectId = (await fixtureProject()).id;
      await waitFor(async () => {
        const state = await window.jharness.browserState(projectId);
        return state.url === fixture.paperUrl && state.title === 'Paper Inspiration';
      }, 'Built-in browser did not load clicked conversation link');
      browserDialog.querySelector('.dialog-head button[aria-label="关闭"]').click();
      await waitFor(() => !document.querySelector('dialog.nav-browser[open]'),
        'Built-in browser panel did not close');
    }
  }

  await waitFor(() => document.querySelector('.user-msg')?.innerText === fixture.prompt && reply(fixture.reply),
    'Chat history did not contain the saved prompt and reply');
  button(document.querySelector('.view-switch'), '最近会话').click();
  const saved = await waitFor(() => Array.from(document.querySelectorAll('.recent-session'))
    .find(session => session.innerText.trim() === fixture.prompt),
    'The completed conversation did not appear under recent sessions');
  const result = { prompt: document.querySelector('.user-msg').innerText, reply: reply(fixture.reply).innerText.trim(),
    session: saved.innerText.trim(), project: (await fixtureProject()).name, url: location.href };
  if (stage === 'reopen') {
    button(document.querySelector('.view-switch'), '项目').click();
    const fixtureEntry = await fixtureProject();
    const fixtureRow = () => Array.from(document.querySelectorAll('.project'))
      .find(element => element.querySelector('.project-name')?.title === fixtureEntry.directory);
    await waitFor(() => fixtureRow()?.querySelector('.project-add'),
      'Missing project new chat button');
    const newChat = document.querySelector('.new-chat');
    function burst() {
      newChat.focus();
      for (let i = 0; i < 5; i++) {
        newChat.click();
        fixtureRow()?.querySelector('.project-add')?.click();
        window.dispatchEvent(new KeyboardEvent('keydown', { code: 'KeyN', ctrlKey: true }));
      }
    }
    const project = await fixtureProject();
    const input = document.querySelector('.composer textarea');
    burst();
    await waitFor(() => document.activeElement === input && !document.querySelector('.user-msg'),
      'Did not switch from a populated conversation to a blank');
    setValue(input, HTMLTextAreaElement.prototype, '尚未发送的草稿');
    burst();
    await waitFor(() => document.activeElement === input, 'Repeated new chat did not return to composer');
    const sessions = (await window.jharness.state()).projects
      .find(item => item.id === project.id).sessions;
    if (sessions.length !== 2 || input.value !== '尚未发送的草稿') throw new Error('Duplicate blank or lost draft');
    const ids = await Promise.all(Array.from({ length: 8 }, () => window.jharness.newSession(project.id)));
    if (ids.some(session => session.id !== sessions[0].id)) throw new Error('Concurrent blank reuse failed');
    setValue(input, HTMLTextAreaElement.prototype, fixture.recoveryPrompt);
    (await waitFor(() => send() && !send().disabled && send(), 'Recovery prompt was blocked')).click();
    await waitFor(() => reply(fixture.partial), 'Recovery fixture did not start');
    document.querySelector('.composer button[aria-label="停止"]').click();
    const resume = await waitFor(() => {
      const action = document.querySelector('.recoverable-task button.primary');
      return action && !action.disabled && action;
    }, 'Interrupted turn had no active continue button');
    resume.click();
    await waitFor(() => reply(fixture.recovered) && !document.querySelector('.recoverable-task'),
      'Continue did not complete the interrupted turn');
    setValue(input, HTMLTextAreaElement.prototype, fixture.modePrompt);
    (await waitFor(() => send() && !send().disabled && send(), 'Mode-switch prompt was blocked')).click();
    await waitFor(() => reply(fixture.modePartial), 'Mode-switch fixture did not start');
    document.querySelector('.permission-button').click();
    (await waitFor(() => document.querySelector('.mode-create'), 'Creation mode unavailable')).click();
    await waitFor(() => reply(fixture.modeReply), 'Mode change did not continue the original turn');
  }
  return result;
}

async function smokeDesktopConversation(reopen) {
  const data = process.env.JHARNESS_SMOKE_DATA;
  if (!data) throw new Error('The conversation smoke test requires an isolated data directory');
  const fixture = JSON.parse(process.env.JHARNESS_SMOKE_CONVERSATION);
  async function runStage(stage) {
    try {
      return await win.webContents.executeJavaScript(
        `(${smokeConversationStage.toString()})(${JSON.stringify(stage)}, ${JSON.stringify(fixture)})`);
    } catch (error) {
      throw new Error(stage + ': ' + error.message);
    }
  }
  if (reopen) return runStage('reopen');

  await runStage('send');
  console.log('JHARNESS_SMOKE_STREAM_VISIBLE');
  await runStage('review');
  if (existsSync(path.join(data, 'project', fixture.file))) {
    throw new Error('The file was written while approval was pending');
  }
  return runStage('approve');
}

app.setName('JHarness');
if (smokeMode && process.env.JHARNESS_SMOKE_DATA) {
  app.setPath('userData', path.resolve(process.env.JHARNESS_SMOKE_DATA));
}
if (!app.requestSingleInstanceLock()) app.quit();
else {
  app.on('second-instance', () => {
    if (!win) return;
    if (win.isMinimized()) win.restore();
    win.focus();
  });
  app.whenReady().then(() => {
    const directory = app.getPath('userData');
    mkdirSync(directory, { recursive: true });
    dataDirectory = directory;
    changeSettings(state => {
      ensureDefaultWorkspace(state, directory);
      if (!Array.isArray(state.models)) {
        const legacy = state.model?.encryptedKey ? { id: randomUUID(), ...state.model } : null;
        state.models = legacy ? [legacy] : [];
        state.defaultModelId = legacy?.id;
        delete state.model;
      }
    });
    register();
    startBackend(path.join(directory, 'workspaces'));
    void initializeAutomations().catch(error => {
      console.error('Automation scheduler failed:', error.message);
    });
    win = new BrowserWindow({
      width: 1240, height: 830, minWidth: 780, minHeight: 570,
      backgroundColor: '#fcfcfb', autoHideMenuBar: true,
      show: !smokeMode,
      webPreferences: { preload: path.join(__dirname, 'preload.cjs'), contextIsolation: true,
        nodeIntegration: false, sandbox: true }
    });
    if (smokeMode) {
      win.webContents.on('did-fail-load', (_, code, description) => {
        console.error('JHARNESS_SMOKE_ERROR ' + code + ' ' + description);
        app.exit(1);
      });
      win.webContents.once('did-finish-load', () => {
        const testApproval = process.argv.includes('--jharness-smoke-approval');
        const testTask = process.argv.includes('--jharness-smoke-task');
        const testConversation = process.argv.includes('--jharness-smoke-conversation');
        const reopenConversation = process.argv.includes('--jharness-smoke-reopen');
        const script = testApproval
          ? `(${smokeInterruptedApproval.toString()})()`
          : testTask
            ? `(${smokeRecoverableTask.toString()})()`
            : `(${smokeTaskCenter.toString()})()`;
        setTimeout(() => {
          const verification = testConversation || reopenConversation
            ? smokeDesktopConversation(reopenConversation) : win.webContents.executeJavaScript(script);
          verification
            .then(result => {
              console.log('JHARNESS_SMOKE_OK ' + JSON.stringify(result));
              app.quit();
            })
            .catch(error => {
              console.error('JHARNESS_SMOKE_ERROR ' + error.message);
              app.exit(1);
            });
        }, testApproval || testConversation || reopenConversation ? 0 : 1200);
      });
    }
    win.once('closed', () => browserPanes.close());
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    win.webContents.on('will-navigate', event => event.preventDefault());
    const ui = app.isPackaged
      ? path.join(__dirname, '..', 'dist', 'index.html')
      : path.join(__dirname, '..', '..', '..', 'dist', 'index.html');
    win.loadFile(ui);
  }).catch(() => {
    dialog.showErrorBox('JHarness', '无法读取应用设置。');
    app.quit();
  });
}

app.on('window-all-closed', () => app.quit());
app.on('before-quit', event => {
  if (quitting || !backend) return;
  event.preventDefault();
  quitting = true;
  clearInterval(automationTimer);
  browserPanes.close();
  const child = backend;
  for (const runId of activeRuns) call('stop', { runId }).catch(() => {});
  // Closing stdin asks the backend to finish: it interrupts live turns, writes their terminal
  // records and releases the session writer lease. The window is wide enough for a streaming
  // reply to settle so a normal window close never leaves a two minute lease behind.
  child.stdin.end();
  const timer = setTimeout(() => { child.kill(); app.quit(); }, 5000);
  child.once('close', async () => {
    await backendLogFlushed;
    clearTimeout(timer);
    app.quit();
  });
});
