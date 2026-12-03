const { CHATGPT_PROVIDER } = require('./chatgpt-accounts.cjs');

function createAutomationScheduler({ app, path, createAutomationStore, settings, changeSettings, changeSession,
  conversationModel, call, activeRuns, subagentLimit, backendReady }) {
  let automationStore;
  let automationTimer;
  let automationTicking = false;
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
    if ([model.provider, model.auxProvider].includes(CHATGPT_PROVIDER))
      throw new Error('自动化需要 API Key 模型。ChatGPT 套餐目前仅用于手动发起的任务。');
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
      subagentLimit: subagentLimit(settings(), project),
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
  if (automationTicking || !automationStore || !backendReady()) return;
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


return { initializeAutomations, observeAutomationEvent, syncAutomationSessions, launchAutomationRun, tickAutomations, get store() { return automationStore; }, stop() { clearInterval(automationTimer); } };
}
module.exports = { createAutomationScheduler };
