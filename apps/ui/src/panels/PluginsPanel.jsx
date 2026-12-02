import React, { useEffect, useRef, useState } from 'react';
import { ChevronDown, FileArchive, FolderInput, FolderOpen, Plus, Power, Puzzle, RefreshCw, Trash2 } from 'lucide-react';

export default function PluginsPanel({ panel, close, project, copy, addPart, busy, result, error, setGlobalPlugins, pluginProject, externalPlugins, mcpServers, pluginBusy, skillNotice, importSkill, mcpForm, setMcpForm, installExternalPlugin, upgradeExternalPlugin, toggleExternalPlugin, uninstallExternalPlugin, saveMcpServer, mcpAction }) {
  const [importMenuOpen, setImportMenuOpen] = useState(false);
  const importMenuRef = useRef(null);
  useEffect(() => {
    if (!importMenuOpen) return undefined;
    const dismiss = event => {
      if (!importMenuRef.current?.contains(event.target)) setImportMenuOpen(false);
    };
    const onKey = event => { if (event.key === 'Escape') setImportMenuOpen(false); };
    document.addEventListener('pointerdown', dismiss);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('pointerdown', dismiss);
      document.removeEventListener('keydown', onKey);
    };
  }, [importMenuOpen]);
  return <>
    {panel === 'plugins' && <>
      <div className="review-head"><span>Skill、插件资源与已安装工具</span>
        <button type="button" className="secondary" disabled={!!pluginBusy}
          onClick={installExternalPlugin}><Plus size={15}/>{pluginProject ? "为当前项目安装" : "为所有项目安装"}</button>
      </div>
      <div className="settings-resources">
        <div className="import-menu-anchor" ref={importMenuRef}>
          <button type="button" className="secondary" disabled={!!pluginBusy}
            aria-expanded={importMenuOpen} aria-haspopup="menu"
            onClick={() => setImportMenuOpen(open => !open)}>
            <FolderInput size={15}/>导入技能<ChevronDown size={13}/>
          </button>
          {importMenuOpen && <div className="settings-dropdown-menu align-left" role="menu">
            <button type="button" role="menuitem" className="menu-row"
              onClick={() => { setImportMenuOpen(false); void importSkill('zip'); }}>
              <FileArchive size={15}/><span>从 ZIP 压缩包导入</span>
            </button>
            <button type="button" role="menuitem" className="menu-row"
              onClick={() => { setImportMenuOpen(false); void importSkill('folder'); }}>
              <FolderOpen size={15}/><span>从技能文件夹导入</span>
            </button>
          </div>}
        </div>
      </div>
      {skillNotice && <p className="success-text" role="status">{skillNotice}</p>}
      <div className="nav-list plugin-list">
        <div className="side-label">可用 Skill 与插件资源</div>
        {!result && !error && <p className="muted">正在读取资源…</p>}
        {result?.map(part => <button key={(part.scope || '') + part.kind + part.source} className="menu-row" disabled={busy || !project}
          onClick={() => { addPart(part); close(); }}>
          <Puzzle size={17}/><span className="menu-copy">{part.name}<small>{part.origin || (part.scope === 'global' ? '我的技能' : '项目提供')} · {part.source}</small></span>
        </button>)}
        {result?.length === 0 && <p className="muted">暂无可用的 Skill 或插件资源。</p>}
        <label className="side-label">外部插件范围 <select disabled={!!pluginBusy}
          value={pluginProject ? 'project' : 'global'} onChange={event => {
            setGlobalPlugins(event.target.value === 'global');
          }}>
          {project && <option value="project">当前项目</option>}
          <option value="global">所有项目</option>
        </select></label>
        {externalPlugins.map(plugin => <div className="external-plugin" key={plugin.id}>
          <div className="external-plugin-head">
            <span className="menu-copy">
              <strong>{plugin.name || plugin.id}</strong>
              <small>{plugin.id}{plugin.version ? ' · ' + plugin.version : ''}{plugin.digest && ' · ' + plugin.digest.slice(0, 12)}</small>
            </span>
            <button type="button" className="secondary" disabled={!!pluginBusy}
              aria-pressed={plugin.enabled} onClick={() => toggleExternalPlugin(plugin)}>
              <Power size={15}/>{plugin.enabled ? '已启用' : '已停用'}
            </button>
            <button type="button" className="secondary" aria-label={'卸载 ' + plugin.name}
              disabled={!!pluginBusy} onClick={() => uninstallExternalPlugin(plugin)}><Trash2 size={15}/></button>
          </div>
          {plugin.digest && <button type="button" className="secondary" disabled={!!pluginBusy}
            onClick={() => upgradeExternalPlugin(plugin)}>检查更新</button>}
          {plugin.description && <p>{plugin.description}</p>}
          <div className="plugin-tools">{plugin.tools?.map(tool => <code key={tool.name}>{tool.name}</code>)}</div>
          {plugin.error && <p className="error-text" role="alert">{plugin.error}</p>}
          {plugin.diagnostics && <details><summary>插件诊断</summary><pre>{plugin.diagnostics}</pre></details>}
        </div>)}
        {externalPlugins.length === 0 && <p className="muted">尚未显式安装外部工具插件。</p>}
        <div className="side-label">MCP 服务（Model Context Protocol）</div>
        <details className="mcp-add">
          <summary className="secondary"><Plus size={14}/>添加 MCP 服务</summary>
          <form className="automation-create mcp-form" onSubmit={saveMcpServer}>
            <div className="mcp-row">
              <input maxLength={48} required placeholder="服务 ID（如 filesystem）" aria-label="MCP 服务标识"
                value={mcpForm.id} onChange={event => setMcpForm(prev => ({ ...prev, id: event.target.value }))}/>
              <select aria-label="MCP 传输方式" value={mcpForm.transport}
                onChange={event => setMcpForm(prev => ({ ...prev, transport: event.target.value }))}>
                <option value="stdio">stdio 本地进程</option>
                <option value="http">Streamable HTTP</option>
                <option value="sse">HTTP SSE</option>
              </select>
            </div>
            {mcpForm.transport === 'stdio' ? <>
              <input maxLength={512} required placeholder="启动命令（如 npx 或 python）" aria-label="MCP 启动命令"
                value={mcpForm.command} onChange={event => setMcpForm(prev => ({ ...prev, command: event.target.value }))}/>
              <input maxLength={512} placeholder="启动参数，空格分隔（如 -y @modelcontextprotocol/server-filesystem .）" aria-label="MCP 启动参数"
                value={mcpForm.args} onChange={event => setMcpForm(prev => ({ ...prev, args: event.target.value }))}/>
            </> : <input maxLength={512} required placeholder="服务地址（如 http://127.0.0.1:3000/mcp）" aria-label="MCP 服务地址"
              value={mcpForm.url} onChange={event => setMcpForm(prev => ({ ...prev, url: event.target.value }))}/>}
            <div className="mcp-row">
              <label className="check-row"><input type="checkbox" checked={mcpForm.prefixToolNames}
                onChange={event => setMcpForm(prev => ({ ...prev, prefixToolNames: event.target.checked }))}/>自动添加服务名前缀防止重名</label>
              <button type="submit" className="primary" disabled={!!pluginBusy || !mcpForm.id.trim()}>保存并连接</button>
            </div>
          </form>
        </details>
        {mcpServers.map(server => <div className="external-plugin mcp-server" key={server.id}>
          <div className="external-plugin-head">
            <span className="menu-copy">
              <strong>{server.name || server.id}</strong>
              <small>{server.transport.toUpperCase()} · {server.transport === 'stdio'
                ? [server.command, ...(server.args || [])].join(' ')
                : server.url}</small>
            </span>
            <button type="button" className="secondary" disabled={!!pluginBusy}
              onClick={() => mcpAction('test', server)}><RefreshCw size={14}/>重连</button>
            <button type="button" className="secondary" disabled={!!pluginBusy}
              aria-pressed={server.enabled} onClick={() => mcpAction('toggle', server)}>
              <Power size={15}/>{server.enabled ? (server.connected ? '已连接' : '已启用') : '已停用'}
            </button>
            <button type="button" className="secondary" aria-label={'移除 MCP 服务 ' + server.id}
              disabled={!!pluginBusy} onClick={() => mcpAction('remove', server)}><Trash2 size={15}/></button>
          </div>
          {!!server.tools?.length && <div className="plugin-tools">
            {server.tools.map(tool => <code key={tool.name} title={tool.description || tool.name}>
              {tool.name}{tool.readOnly ? ' · 只读' : ''}
            </code>)}
          </div>}
          {server.error && <p className="error-text" role="alert">{server.error}</p>}
        </div>)}
        {mcpServers.length === 0 && <p className="muted">尚未配置 MCP 服务。</p>}
      </div>
    </>}
  </>;
}
