const { ANTIGRAVITY_MODEL_ID } = require('./antigravity.cjs');

function registerConversationIpc({ handleMain, call, context, settings, conversationModel, activeRuns, changeSession, taskSessions, attachments, projectParts, label, subagentLimit, allPresets, antigravityChats }) {
  function resolvePreset(projectId, sessionId, requestedId) {
    const state = settings();
    const session = state.projects.find(item => item.id === projectId)?.sessions?.find(item => item.id === sessionId);
    const id = typeof requestedId === 'string' && requestedId ? requestedId : (session?.presetId || '');
    if (!id || !allPresets) return { presetId: '', presetName: '', presetInstructions: '' };
    const found = allPresets(state).find(item => item.id === id);
    if (!found) return { presetId: '', presetName: '', presetInstructions: '' };
    return { presetId: found.id, presetName: found.name || '', presetInstructions: found.instructions || '' };
  }
  handleMain('jh:antigravity-models', (_, projectId, sessionId, modelId, options) => {
    const project = settings().projects.find(item => item.id === projectId);
    const session = project?.sessions.find(item => item.id === sessionId);
    if (!project || (sessionId && !session)) throw new Error('找不到此会话。');
    const previewModelId = typeof modelId === 'string' ? modelId : '';
    const refresh = options === true || options?.refresh === true;
    return antigravityChats.catalog(project.directory, session?.antigravitySessionId, previewModelId, { refresh });
  });
  handleMain('jh:chat', async (_, projectId, sessionId, message, runId, options = {}) => {
    const selected = context(projectId, sessionId);
    const project = settings().projects.find(item => item.id === projectId);
    const session = project.sessions.find(item => item.id === sessionId);
    const delegated = options.modelId === ANTIGRAVITY_MODEL_ID;
    const { model, effort, fast } = delegated ? {} : conversationModel(options);
    const permission = ['ask', 'assist', 'plan', 'full', 'durable', 'create'].includes(options.permission) ? options.permission : 'assist';
    const durable = options.durable === true || permission === 'durable';
    const preset = resolvePreset(projectId, sessionId, options.presetId);
    if (typeof message !== 'string' || !message.trim() || message.length > 16000) {
      throw new Error('请输入 16,000 字符以内的消息。');
    }
    if (!delegated) activeRuns.add(runId);
    try {
      const requested = Array.isArray(options.parts) ? options.parts : [];
      if (requested.length > 8) throw new Error('每条消息最多附加 8 项。');
      const skills = requested.some(part => part.source) ? await projectParts(selected.projectPath, { requested }) : [];
      const parts = requested.map(part => {
        const attachment = attachments.get(part.id);
        const item = attachment?.projectId === projectId ? attachment
          : skills.find(value => value.source === part.source && value.kind === part.kind && value.scope === part.scope);
        if (!item) throw new Error('附件已失效，请重新添加。');
        if (item.image && model?.provider === 'deepseek' && model.model !== 'deepseek-flash') {
          throw new Error('当前 DeepSeek 官方模型不接受图片。请选择 DeepSeek Flash。');
        }
        return { label: label(item), text: item.text, image: item.image, mime: item.mime, kind: item.kind };
      });
      if (delegated) {
        const title = await antigravityChats.start({ selected, session, runId, message, parts,
          modelId: typeof options.antigravityModelId === 'string' ? options.antigravityModelId : '',
          thinkingLevel: typeof options.antigravityThinkingLevel === 'string' ? options.antigravityThinkingLevel : '' });
        for (const part of requested) attachments.delete(part.id);
        return title;
      }
      const autoMemory = settings().projects.find(item => item.id === projectId).autoMemory === true;
      await call('chat', { ...selected, ...model, message, runId, parts, permission, durable, effort, autoMemory,
        continuesAntigravity: Boolean(session.antigravitySessionId),
        presetName: preset.presetName, presetInstructions: preset.presetInstructions,
        subagentLimit: subagentLimit(settings(), settings().projects.find(item => item.id === projectId)),
        serviceTier: fast ? model.fastTier : '' });
      const title = changeSession(projectId, sessionId, session => {
        if (session.title === '新会话') session.title = message.trim().replace(/\s+/g, ' ').slice(0, 40);
        Object.assign(session, { modelId: options.modelId || '', effort, fast, permission, durable,
          presetId: preset.presetId, updatedAt: Date.now() });
        return session.title;
      });
      for (const part of requested) attachments.delete(part.id);
      return title;
    } catch (error) {
      if (!delegated) activeRuns.delete(runId);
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
  const requireNativeModel = options => {
    if (options?.modelId === ANTIGRAVITY_MODEL_ID) {
      throw new Error('可续跑任务仅支持常规模型。请先在输入区切换回已配置的模型后再继续。');
    }
    return conversationModel(options);
  };
  handleMain('jh:queue-task', async (_, projectId, sessionId, message, runId, options = {}) => {
    const selected = context(projectId, sessionId);
    const { model, effort, fast } = requireNativeModel(options);
    if (typeof message !== 'string' || !message.trim() || message.length > 16000) {
      throw new Error('请输入 16,000 字符以内的消息。');
    }
    const permission = ['ask', 'assist', 'plan', 'full', 'durable', 'create'].includes(options.permission) ? options.permission : 'durable';
    const preset = resolvePreset(projectId, sessionId, options.presetId);
    const autoMemory = settings().projects.find(item => item.id === projectId).autoMemory === true;
    activeRuns.add(runId);
    try {
      await call('chat', { ...selected, ...model, message, runId, parts: [], permission, durable: true, effort,
        presetName: preset.presetName, presetInstructions: preset.presetInstructions,
        autoMemory, subagentLimit: subagentLimit(settings(), settings().projects.find(item => item.id === projectId)), serviceTier: fast ? model.fastTier : '' });
      changeSession(projectId, sessionId, session => {
        if (session.title === '新会话') session.title = message.trim().replace(/\s+/g, ' ').slice(0, 40);
        Object.assign(session, { modelId: options.modelId || '', effort, fast, permission, durable: true,
          presetId: preset.presetId, updatedAt: Date.now() });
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
    const { model, effort, fast } = requireNativeModel(options);
    const preset = resolvePreset(projectId, sessionId, options.presetId);
    const autoMemory = settings().projects.find(item => item.id === projectId).autoMemory === true;
    activeRuns.add(runId);
    try {
      const result = await call('resumeTask', { ...selected, ...model, permission: options.permission, turnId, runId, answers, effort, autoMemory,
        presetName: preset.presetName, presetInstructions: preset.presetInstructions,
        subagentLimit: subagentLimit(settings(), settings().projects.find(item => item.id === projectId)),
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
      || Object.values(outcomes).some(outcome => {
        if (typeof outcome === 'string') return !['success', 'error'].includes(outcome);
        return !outcome || typeof outcome !== 'object' || Array.isArray(outcome)
          || !['success', 'error'].includes(outcome.status) || typeof outcome.note !== 'string'
          || outcome.note.length > 1000 || Object.keys(outcome).some(key => !['status', 'note'].includes(key));
      })) {
      throw new Error('请逐项确认工具操作的核对结果。');
    }
    const { model, effort, fast } = requireNativeModel(options);
    const preset = resolvePreset(projectId, sessionId, options.presetId);
    const autoMemory = settings().projects.find(item => item.id === projectId).autoMemory === true;
    activeRuns.add(runId);
    try {
      const result = await call('reconcileTask', { ...selected, ...model, permission: options.permission, turnId, runId, answers, outcomes,
        presetName: preset.presetName, presetInstructions: preset.presetInstructions,
        effort, autoMemory, subagentLimit: subagentLimit(settings(), settings().projects.find(item => item.id === projectId)), serviceTier: fast ? model.fastTier : '' });
      if (result && options.permission) changeSession(projectId, sessionId, session => { session.permission = options.permission; });
      return result;
    } catch (error) {
      activeRuns.delete(runId);
      throw error;
    }
  });
  handleMain('jh:cancel-task', (_, projectId, sessionId, turnId) =>
    call('cancelTask', { ...context(projectId, sessionId), turnId }));
  handleMain('jh:subagents', (_, projectId, sessionId) => call('subagents', context(projectId, sessionId)));
  handleMain('jh:stop-subagent', (_, projectId, sessionId, runId, subagentId) => {
    if (typeof subagentId !== 'string' || !subagentId.trim() || subagentId.length > 400) {
      throw new Error('子代理标识无效。');
    }
    return call('stopSubagent', { ...context(projectId, sessionId), runId: runId || '', subagentId });
  });
  handleMain('jh:stop', (_, runId) => antigravityChats?.stop(runId) || call('stop', { runId }));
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
module.exports = { registerConversationIpc };
