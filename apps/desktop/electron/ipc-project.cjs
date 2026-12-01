function registerIpcProject({ handleMain, getWin, settings, call, changeProject, context, path, changeSettings, randomUUID, app, dialog, shell, findProject, addProject, legacyProject, getDataDirectory, openBlankSession, existsSync, writeFileSync, importAttachment, projectParts, label, attachments }) {
  handleMain('jh:project', async () => {
    const result = await dialog.showOpenDialog(getWin(), { title: '打开项目', properties: ['openDirectory'] });
    if (result.canceled) return null;
    const directory = result.filePaths[0];
    return changeSettings(state => findProject(state, directory)
      || addProject(state, directory, legacyProject(getDataDirectory(), directory)));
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
    const result = await dialog.showSaveDialog(getWin(), {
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
    const result = await dialog.showOpenDialog(getWin(), {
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
  handleMain('jh:attachment-paths', async (_, projectId, filePaths) => {
    const project = settings().projects.find(item => item.id === projectId);
    if (!project) throw new Error('请先打开项目。');
    if (!Array.isArray(filePaths) || !filePaths.length) return [];
    const normalized = filePaths.map(item => String(item || '').trim()).filter(Boolean);
    if (!normalized.length) return [];
    if (normalized.length > 8) throw new Error('每次最多拖入 8 项。');
    const parts = await Promise.all(normalized.map(target => importAttachment(target, 'auto', project.directory)));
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
}
module.exports = { registerIpcProject };
