const { isDeepStrictEqual } = require('node:util');

function mcpScope(projectId) {
  if (!projectId) return {};
  if (typeof projectId !== 'string' || !/^[a-f0-9-]{36}$/.test(projectId)) {
    throw new Error('无效的项目标识。');
  }
  return { projectId };
}

function normalizeServer(server) {
  const transport = (server.transport ?? 'stdio').trim().toLowerCase();
  if (!['stdio', 'sse', 'http', 'streamable-http', 'streamablehttp'].includes(transport)) {
    throw new Error('不支持的 MCP 传输方式。');
  }
  const enabled = server.enabled ?? true;
  if (typeof enabled !== 'boolean') throw new Error('无效的 MCP 启用状态。');
  const next = { ...server, id: server.id.trim(), transport, enabled };
  if (transport === 'stdio') {
    next.command = (server.command ?? '').trim();
    // The form supplies whitespace-separated text. Array entries are already individual arguments.
    next.args = Array.isArray(server.args) ? server.args.filter(arg => typeof arg === 'string')
      : (server.args ?? '').trim().split(/[ \t\r\n\f\v]+/).filter(Boolean);
  }
  return next;
}

function createMcpActions(call, showMessageBox) {
  async function confirm(previous, next, projectId) {
    if (next.transport !== 'stdio' || (previous?.enabled && previous.transport === 'stdio'
        && previous.command === next.command && isDeepStrictEqual(previous.args, next.args))) return;

    const answer = await showMessageBox({
      type: 'warning', message: '允许 MCP 服务以当前用户权限运行本地命令？',
      detail: ['服务 ID：' + next.id, '作用域：' + (projectId ? '当前项目（' + projectId + '）' : '所有项目'),
        '命令：' + JSON.stringify(next.command), '参数：' + JSON.stringify(next.args)].join('\n'),
      buttons: ['取消', '允许运行'], defaultId: 0, cancelId: 0, noLink: true
    });
    if (answer.response !== 1) throw new Error('已取消运行 MCP 服务。');
  }

  return {
    async save(input, projectId) {
      const server = normalizeServer(input);
      const scope = mcpScope(projectId);
      const params = { ...scope, server };
      if (server.enabled && server.transport === 'stdio') {
        const servers = await call('listMcpServers', scope);
        const previous = servers.find(item => item.id === server.id);
        await confirm(previous, server, projectId);
        params.expectedDigest = previous?.digest ?? '';
      }
      return call('saveMcpServer', params);
    },

    async setEnabled(serverId, enabled, projectId) {
      const scope = mcpScope(projectId);
      const params = { ...scope, serverId: serverId.trim(), enabled: enabled === true };
      if (params.enabled) {
        const servers = await call('listMcpServers', scope);
        const previous = servers.find(item => item.id === params.serverId);
        if (!previous) throw new Error('找不到 MCP 服务：' + params.serverId);
        await confirm(previous, previous, projectId);
        params.expectedDigest = previous.digest;
      }
      return call('setMcpServerEnabled', params);
    }
  };
}

module.exports = { createMcpActions };
