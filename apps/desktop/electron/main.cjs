const { smokeInterruptedApproval, smokeTaskCenter, smokeRecoverableTask, smokeDesktopConversation, smokeUpgrade } = require('./packaged-smoke.cjs');
const { app, BrowserWindow, clipboard, dialog, ipcMain, net, safeStorage, session, shell } = require('electron');
const { execFile, spawn } = require('node:child_process');
const { promisify } = require('node:util');
const { randomUUID } = require('node:crypto');
const { existsSync, mkdirSync, writeFileSync } = require('node:fs');
const path = require('node:path');
const { createMcpActions } = require('./mcp-confirmation.cjs');
const { importAttachment, projectParts: listSkillParts, label } = require('./context-parts.cjs');
const { createManager } = require('./worktree-manager.cjs');
const maintenance = require('./data-maintenance.cjs');
const { createStore: createAutomationStore } = require('./automation-store.cjs');
const { createChatGptOAuth, chatGptResponseProxy } = require('./chatgpt-oauth.cjs');
const { CHATGPT_PROVIDER, chatGptEffortLevels, createChatGptAccounts, registerChatGptIpc } = require('./chatgpt-accounts.cjs');
const { askAntigravityPermission, createAntigravityChats, registerAntigravityIpc } = require('./antigravity.cjs');
const { readSettings, updateSettings, findProject, legacyProject, addProject,
  ensureDefaultWorkspace, insertProject, subagentLimit, appearance,
  allPresets, defaultPresetId, normalizePreset } = require(
  app.isPackaged ? '../shared/settings-store.cjs' : '../../shared/settings-store.cjs');
const git = promisify(execFile);
const { resourceLayout, initializeResources } = require(
  app.isPackaged ? '../shared/resource-layout.cjs' : '../../shared/resource-layout.cjs');
const resourceRoot = app.isPackaged ? process.resourcesPath : path.resolve(__dirname, '../../..');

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
let closeAntigravity = () => {};

const attachments = new Map();
const userWorkspace = () => path.join(dataDirectory, 'workspaces');
const projectParts = (directory, options) => listSkillParts(directory, userWorkspace(), {
  ...options, sources: resourceLayout(resourceRoot, dataDirectory).sources
});
const effortValues = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
const deepseekEfforts = ['none', 'low', 'high', 'max'];
const automationScheduler = require('./automation-scheduler.cjs').createAutomationScheduler({
  app, path, createAutomationStore, settings, changeSettings, changeSession, conversationModel, call, activeRuns, subagentLimit,
  backendReady: () => !!backendClient.backend?.stdin.writable
});
const { initializeAutomations, observeAutomationEvent, syncAutomationSessions, launchAutomationRun, tickAutomations } = automationScheduler;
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
  if (profile.provider === CHATGPT_PROVIDER) return chatGptEffortLevels(profile.model);
  if (profile.provider === 'deepseek') return deepseekEfforts;
  return profile.efforts || ['minimal', 'low', 'medium', 'high', 'xhigh'];
}

function resolveEffort(profile, selected) {
  const levels = effortLevels(profile);
  if (levels.includes(selected)) return selected;
  if (selected && selected !== 'default') throw new Error('当前模型未配置此推理强度。');
  if (profile.provider === CHATGPT_PROVIDER) return levels[0];
  return levels.includes('high') ? 'high' : levels[0];
}

function settings() {
  return readSettings(dataDirectory);
}

function changeSettings(change) {
  return updateSettings(dataDirectory, change);
}

const chatGptAccounts = createChatGptAccounts({ settings, changeSettings, safeStorage,
  oauth: createChatGptOAuth({ openExternal: url => shell.openExternal(url), fetcher: (url, options) => net.fetch(url, options) }) });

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

const backendClient = require('./backend-client.cjs').createBackendClient({
  app, spawn, getWin: () => win, getBrowserPanes: () => browserPanes,
  observeAutomationEvent: message => observeAutomationEvent(message), activeRuns,
  isQuitting: () => quitting, logger: () => console,
  chatGptAccess: async accountId => {
    const proxy = await chatGptResponseProxy(url => session.defaultSession.resolveProxy(url));
    return { access: await chatGptAccounts.accessToken(accountId), proxy };
  }
});
function startBackend(directory) { backendClient.startBackend(directory); backend = backendClient.backend; backendLogFlushed = backendClient.flushed; }
function call(method, params = {}) { return backendClient.call(method, params); }

function publicSettings() {
  const state = settings();
  const accounts = new Map(chatGptAccounts.list().map(account => [account.id, account]));
  const models = state.models.map(({ encryptedKey, ...model }) => {
    const account = accounts.get(model.accountId);
    return {
      ...model, fastTier: fastTier(model), effortLevels: effortLevels(model), initialEffort: resolveEffort(model),
      hasKey: Boolean(encryptedKey),
      ...(model.provider === CHATGPT_PROVIDER && {
        accountLabel: account ? [account.email, '#' + account.ordinal].filter(Boolean).join(' · ') : '',
        connected: account?.connected === true
      })
    };
  });
  return { projects: state.projects, models, defaultModelId: state.defaultModelId, auxModelId: state.auxModelId || '',
    subagentLimit: subagentLimit(state), appearance: appearance(state),
    presets: allPresets(state), defaultPresetId: defaultPresetId(state) };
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
  const resolve = item => item.provider === CHATGPT_PROVIDER
    ? { provider: CHATGPT_PROVIDER, accountId: item.accountId, model: item.model, contextWindow: item.contextWindow }
    : modelInput(item);
  const model = resolve(profile);
  if (state.auxModelId) {
    const aux = state.models.find(item => item.id === state.auxModelId);
    if (!aux) throw new Error('找不到辅助模型，请检查模型设置。');
    const { provider, baseUrl, model: name, key, accountId, contextWindow } = resolve(aux);
    Object.assign(model, { auxProvider: provider, auxBaseUrl: baseUrl, auxModel: name, auxKey: key,
      auxAccountId: accountId, auxContextWindow: contextWindow });
  }
  const effort = resolveEffort(model, options.effort);
  const fast = options.fast === true;
  if (fast && !model.fastTier) throw new Error('当前模型未配置快速模式。');
  return { model, effort, fast };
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

  const ipcContext = { handleMain, ipcMain, getWin: () => win, browserPanes, settings, call,
    publicSettings, activeRuns, changeProject, clipboard, migrateBookmarks, context, git, managedWorktrees, conversationModel,
    path, changeSettings, randomUUID, insertProject, app, maintenance, dialog, shell, automationScheduler,
    syncAutomationSessions, launchAutomationRun, findProject, addProject, legacyProject, subagentLimit,
    getDataDirectory: () => dataDirectory, openBlankSession, existsSync, writeFileSync, importAttachment,
    projectParts, label, attachments, createMcpActions, modelInput, resolveEffort, safeStorage,
    appearance, allPresets, defaultPresetId, normalizePreset, userWorkspace, mkdirSync };
  require('./ipc-browser.cjs').registerIpcBrowser(ipcContext);
  require('./ipc-workspace.cjs').registerIpcWorkspace(ipcContext);
  require('./ipc-project.cjs').registerIpcProject(ipcContext);
  require('./ipc-settings.cjs').registerIpcSettings(ipcContext);
  registerChatGptIpc({ handleMain, chatGptAccounts, changeSettings, publicSettings, call });
  const resolveProxy = url => session.defaultSession.resolveProxy(url);
  const antigravityChats = createAntigravityChats({ call, changeSession, resolveProxy,
    emit: event => { if (win && !win.isDestroyed()) win.webContents.send('jh:event', event); },
    askPermission: tool => askAntigravityPermission(dialog, () => win, tool)
  });
  const closeAntigravitySettings = registerAntigravityIpc({
    handleMain, settings, dialog, getWin: () => win,
    resolveProxy,
    onAuthChange: () => antigravityChats.clearCache(),
    events: update => { if (win && !win.isDestroyed()) win.webContents.send('jh:antigravity-event', update); }
  });
  closeAntigravity = () => { closeAntigravitySettings(); antigravityChats.close(); };
  require('./ipc-conversation.cjs').registerConversationIpc({ handleMain, call, context, settings,
    conversationModel, activeRuns, changeSession, taskSessions, attachments, projectParts, label, subagentLimit, allPresets, antigravityChats });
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
    initializeResources(resourceLayout(resourceRoot, directory));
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
        const testUpgrade = process.argv.includes('--jharness-smoke-upgrade');
        const testConversation = process.argv.includes('--jharness-smoke-conversation');
        const reopenConversation = process.argv.includes('--jharness-smoke-reopen');
        const script = testUpgrade
          ? `(${smokeUpgrade.toString()})(${JSON.stringify(JSON.parse(process.env.JHARNESS_SMOKE_UPGRADE))})`
          : testApproval
          ? `(${smokeInterruptedApproval.toString()})()`
          : testTask
            ? `(${smokeRecoverableTask.toString()})()`
            : `(${smokeTaskCenter.toString()})()`;
        setTimeout(() => {
          const verification = testConversation || reopenConversation
            ? smokeDesktopConversation(win, reopenConversation) : win.webContents.executeJavaScript(script);
          verification
            .then(result => {
              console.log('JHARNESS_SMOKE_OK ' + JSON.stringify(result));
              app.quit();
            })
            .catch(error => {
              console.error('JHARNESS_SMOKE_ERROR ' + error.message);
              app.exit(1);
            });
        }, testApproval || testConversation || reopenConversation || testUpgrade ? 0 : 1200);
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
  closeAntigravity();
  if (quitting || !backendClient.backend) return;
  event.preventDefault();
  quitting = true;
  automationScheduler.stop();
  browserPanes.close();
  const child = backendClient.backend;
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
