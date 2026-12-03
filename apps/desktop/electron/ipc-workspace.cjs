const { ANTIGRAVITY_MODEL_ID } = require('./antigravity.cjs');

function registerIpcWorkspace({ handleMain, getWin, settings, call, publicSettings, activeRuns, changeProject, clipboard, migrateBookmarks, context, git, managedWorktrees, conversationModel, path, changeSettings, randomUUID, insertProject, app, maintenance, dialog, shell, automationScheduler, launchAutomationRun, label }) {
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
    let model;
    try {
      ({ model } = conversationModel({ modelId: modelId === ANTIGRAVITY_MODEL_ID ? '' : modelId }));
    } catch (error) {
      if (modelId === ANTIGRAVITY_MODEL_ID) {
        throw new Error('生成提交说明需要常规模型。请先在模型设置中添加 API Key 或 ChatGPT 套餐模型。');
      }
      throw error;
    }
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
    const selected = await dialog.showOpenDialog(getWin(), {
      title: '选择备份保存位置',
      properties: ['openDirectory', 'createDirectory']
    });
    if (selected.canceled || !selected.filePaths[0]) return null;
    return maintenance.createBackup(app.getPath('userData'), selected.filePaths[0]);
  });
  handleMain('jh:maintenance-inspect-backup', async () => {
    const selected = await dialog.showOpenDialog(getWin(), {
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
    if (!automationScheduler.store) throw new Error('自动任务调度尚未启动。');
    return automationScheduler.store.list();
  });
  handleMain('jh:automation-create', async (_, input = {}) => {
    if (!automationScheduler.store) throw new Error('自动任务调度尚未启动。');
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
      return await automationScheduler.store.create({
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
    if (!automationScheduler.store) throw new Error('自动任务调度尚未启动。');
    return automationScheduler.store.update(id, patch);
  });
  handleMain('jh:automation-remove', (_, id) => {
    if (!automationScheduler.store) throw new Error('自动任务调度尚未启动。');
    return automationScheduler.store.remove(id);
  });
  handleMain('jh:automation-run', async (_, id) => {
    if (!automationScheduler.store) throw new Error('自动任务调度尚未启动。');
    const run = await automationScheduler.store.runNow(id);
    await launchAutomationRun(run);
    return run;
  });
  handleMain('jh:automation-retry', async (_, runId) => {
    if (!automationScheduler.store) throw new Error('自动任务调度尚未启动。');
    const run = await automationScheduler.store.retry(runId);
    await launchAutomationRun(run);
    return run;
  });
  handleMain('jh:automation-cancel', async (_, runId) => {
    if (!automationScheduler.store) throw new Error('自动任务调度尚未启动。');
    await call('stop', { runId });
    activeRuns.delete(runId);
    return automationScheduler.store.finish(runId, 'cancelled');
  });
}
module.exports = { registerIpcWorkspace };
