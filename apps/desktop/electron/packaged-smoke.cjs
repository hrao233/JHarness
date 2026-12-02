const path = require('node:path');
const { existsSync } = require('node:fs');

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
    () => pluginDialog.innerText.includes('尚未显式安装外部工具插件')
      && pluginDialog.innerText.includes('内置 · 文档工具'),
    'External plugin empty state or built-in skills did not load');
  const importMenuButton = [...pluginDialog.querySelectorAll('button')]
    .find(button => button.textContent.trim().startsWith('导入技能'));
  if (!importMenuButton) throw new Error('Import skill menu button missing');
  importMenuButton.click();
  const importMenu = await waitFor(
    () => pluginDialog.querySelector('.settings-dropdown-menu'), 'Import skill menu did not open');
  const pluginsText = pluginDialog.innerText;
  const importMenuText = importMenu.innerText;
  importMenuButton.click();
  return {
    title: document.title,
    text: document.body.innerText,
    taskCenter: dialog.innerText,
    plugins: pluginsText,
    importMenu: importMenuText,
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
    const lightBackground = getComputedStyle(document.querySelector('.app')).backgroundColor;
    const darkThemeButton = await waitFor(
      () => button(dialog, '深色'), 'Dark theme option missing');
    darkThemeButton.click();
    await waitFor(() => document.documentElement.dataset.theme === 'dark'
      && getComputedStyle(document.querySelector('.app')).backgroundColor !== lightBackground, 'Dark theme did not apply');
    const language = await waitFor(
      () => dialog.querySelector('select[aria-label="界面语言"], select[aria-label="Interface language"]'),
      'Language selector missing');
    setValue(language, HTMLSelectElement.prototype, 'en', 'change');
    await waitFor(() => !language.disabled && document.documentElement.lang === 'en'
      && dialog.querySelector('h2').innerText === 'General'
      && document.querySelector('.composer textarea').placeholder.includes('drop files'), 'English did not apply');
    setValue(language, HTMLSelectElement.prototype, 'zh-CN', 'change');
    const modelsNav = await waitFor(
      () => document.documentElement.lang === 'zh-CN' && dialog.querySelector('h2')?.innerText === '通用' && button(dialog, '模型'),
      'Chinese did not apply');
    modelsNav.click();
    const provider = await waitFor(() => dialog.querySelector('select[name="provider"]'), 'Model provider selector missing');
    setValue(provider, HTMLSelectElement.prototype, 'compatible', 'change');
    const endpoint = await waitFor(
      () => dialog.querySelector('input[type="url"]'), 'Compatible provider did not expose its endpoint');
    setValue(endpoint, HTMLInputElement.prototype, fixture.endpoint);
    setValue(dialog.querySelector('input[required]:not([type])'), HTMLInputElement.prototype, fixture.model);
    setValue(dialog.querySelector('input[type="password"]'), HTMLInputElement.prototype, fixture.key);
    button(dialog, '测试连接').click();
    await waitFor(() => dialog.querySelector('.success-text')?.innerText.includes(fixture.model),
      'Connection test did not receive the mock model reply');
    button(dialog, '保存').click();
    await waitFor(() => dialog.querySelector('.model-row')?.innerText.includes(fixture.model),
      'Model settings did not save');
    dialog.querySelector('.settings-close').click();
    await waitFor(() => !dialog.isConnected, 'Settings dialog did not close');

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
    const mention = text => Array.from(document.querySelectorAll('.mention-menu [role="option"]'))
      .find(option => option.innerText.includes(text));
    const key = value => input.dispatchEvent(new KeyboardEvent('keydown', { key: value, bubbles: true, cancelable: true }));
    setValue(input, HTMLTextAreaElement.prototype, '/');
    await waitFor(() => mention('review-guide') && mention('pdf') && mention('xlsx'),
      'Slash browse menu truncated user or built-in skills beyond 8 items');
    setValue(input, HTMLTextAreaElement.prototype, '/review-g');
    await waitFor(() => mention('review-guide'), 'Global Skill was missing from slash search');
    key('Enter');
    await waitFor(() => !input.value && document.querySelector('.attachment[title*="review-guide"]'),
      'Slash selection did not attach the global Skill');
    document.querySelector('.attachment button[aria-label="移除 review-guide"]').click();
    setValue(input, HTMLTextAreaElement.prototype, '/pdf');
    await waitFor(() => mention('pdf'), 'Built-in pdf Skill was missing from slash search');
    key('Enter');
    await waitFor(() => !input.value && document.querySelector('.attachment[title*="pdf"]'),
      'Slash selection did not attach the built-in pdf Skill');
    document.querySelector('.attachment button[aria-label="移除 pdf"]').click();
    setValue(input, HTMLTextAreaElement.prototype, '@report-check');
    (await waitFor(() => mention('Report Helper / report-check'), 'Plugin Skill was missing from @ search')).click();
    await waitFor(() => document.querySelector('.attachment[title*="report-check"]'), 'Plugin Skill was not attached');
    document.querySelector('.attachment button[aria-label="移除 Report Helper / report-check"]').click();
    setValue(input, HTMLTextAreaElement.prototype, '@README');
    await waitFor(() => mention('README.md'), 'Project file was missing from @ search');
    key('Tab');
    await waitFor(() => input.value === '@README.md ', 'Project file reference was not completed');
    setValue(input, HTMLTextAreaElement.prototype, '/plugin_echo');
    (await waitFor(() => mention('Fixture Echo'), 'Enabled tool plugin was missing from slash search')).click();
    await waitFor(() => input.value.includes('Fixture Echo') && input.value.includes('plugin_echo'),
      'Tool plugin selection did not fill the draft');
    await window.jharness.uninstallExternalPlugin('fixture.echo');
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
  if (fixture.tokenUsage) {
    await waitFor(() => {
      const footer = document.querySelector('.bottom .token-usage')?.innerText || '';
      return [fixture.tokenUsage.total, fixture.tokenUsage.cached, fixture.tokenUsage.rate]
        .every(value => footer.includes(value));
    }, 'Token footer did not retain session usage and cache rate after completion or restart');
  }
  button(document.querySelector('.view-switch'), '最近会话').click();
  const saved = await waitFor(() => Array.from(document.querySelectorAll('.recent-session'))
    .find(session => session.innerText.trim() === fixture.prompt),
    'The completed conversation did not appear under recent sessions');
  const result = { prompt: document.querySelector('.user-msg').innerText, reply: reply(fixture.reply).innerText.trim(),
    session: saved.innerText.trim(), project: (await fixtureProject()).name, url: location.href };
  if (stage === 'reopen') {
    await waitFor(() => document.documentElement.dataset.theme === 'dark', 'Dark theme was not restored on restart');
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

async function smokeDesktopConversation(win, reopen) {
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


async function smokeUpgrade(fixture) {
  const api = window.jharness;
  const { projectId, sessionId, englishSessionId, baseUrl, prompt } = fixture;
  async function waitFor(check, message) {
    const deadline = Date.now() + 12000;
    while (Date.now() < deadline) {
      const value = check();
      if (value) return value;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    throw new Error(message);
  }

  const projects = (await api.state()).projects;
  const history = await api.history(projectId, sessionId);
  const englishHistory = await api.history(projectId, englishSessionId);
  const bookmarks = await api.bookmarks();
  const chinese = await api.searchSessions('旧版迁移');
  const english = await api.searchSessions('legacy answer');
  const memory = await api.memory(projectId, 'list');
  const reports = await api.report(projectId, sessionId);
  const checkpoints = await api.checkpoints(projectId, sessionId);
  const checkpoint = await api.checkpoint(projectId, fixture.checkpointId);

  const library = await waitFor(() => document.querySelector('button[title="资料库"]'), 'Library button missing');
  library.click();
  const bookmark = await waitFor(() => document.querySelector('.nav-library .library-item button'), 'Bookmark did not render');
  bookmark.click();
  const original = await waitFor(
    () => !document.querySelector('.nav-library') && document.querySelector('[data-message-id="legacy-import-user"]'),
    'Bookmark did not open its original message');

  await api.saveModel({ provider: 'compatible', model: 'upgrade-fixture', key: 'fixture-key', baseUrl, makeDefault: true });
  const runId = crypto.randomUUID();
  let terminal;
  const off = api.onEvent(event => {
    if (event.runId === runId && (event.event === 'done' || event.event === 'error')) terminal = event;
  });
  try {
    await api.chat(projectId, sessionId, prompt, runId, { permission: 'ask' });
    await waitFor(() => terminal, 'Continued conversation did not finish');
    if (terminal.event === 'error') throw new Error(terminal.data.message);
    const continued = await api.history(projectId, sessionId);
    return { url: location.href, original: original.dataset.messageId, projects, history, englishHistory,
      bookmarks, chinese, english, memory, reports, checkpoints, checkpoint, continued };
  } finally {
    off();
  }
}

module.exports = { smokeInterruptedApproval, smokeTaskCenter, smokeRecoverableTask, smokeDesktopConversation, smokeUpgrade };
