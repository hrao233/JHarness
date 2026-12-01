function registerIpcSettings({ handleMain, getWin, call, publicSettings, changeSettings, randomUUID, dialog,
    createMcpActions, modelInput, resolveEffort, safeStorage, subagentLimit, appearance, userWorkspace, path, shell, mkdirSync }) {
  handleMain('jh:set-appearance', (_, input) => {
    const next = appearance({ appearance: input });
    if (next.theme !== input?.theme || next.language !== input?.language) throw new Error('主题或语言选项无效。');
    changeSettings(state => { state.appearance = next; });
    return next;
  });
  handleMain('jh:open-global-resources', async (_, kind) => {
    if (kind !== 'skills' && kind !== 'plugins') throw new Error('无效的资源类型。');
    const folder = path.join(userWorkspace(), kind);
    mkdirSync(folder, { recursive: true });
    const error = await shell.openPath(folder);
    if (error) throw new Error(error);
  });
  handleMain('jh:external-plugins', (_, projectId) => call('listExternalPlugins', { projectId }));
  handleMain('jh:install-external-plugin', async (_, projectId) => {
    const result = await dialog.showOpenDialog(getWin(), {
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
      await dialog.showMessageBox(getWin(), { message: '已是当前版本', detail: pluginId + ' · ' + change.version });
      return;
    }
    const answer = await dialog.showMessageBox(getWin(), {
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
  const mcpActions = createMcpActions(call, options => dialog.showMessageBox(getWin(), options));
  handleMain('jh:save-mcp-server', (_, server, projectId) => mcpActions.save(server, projectId));
  handleMain('jh:set-mcp-server', (_, serverId, enabled, projectId) =>
    mcpActions.setEnabled(serverId, enabled, projectId));
  handleMain('jh:test-mcp-server', (_, serverId, projectId) =>
    call('testMcpServer', projectId ? { serverId, projectId } : { serverId }));
  handleMain('jh:remove-mcp-server', (_, serverId, projectId) =>
    call('removeMcpServer', projectId ? { serverId, projectId } : { serverId }));
  handleMain('jh:set-subagent-limit', (_, value) => {
    if (typeof value !== 'number' || !Number.isFinite(value)) throw new Error('并发上限无效。');
    changeSettings(state => { state.subagentLimit = subagentLimit({ subagentLimit: value }); });
    return publicSettings();
  });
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
}
module.exports = { registerIpcSettings };
