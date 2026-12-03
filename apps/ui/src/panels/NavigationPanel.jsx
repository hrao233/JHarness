import React, { useEffect, useRef, useState } from 'react';
import { X } from 'lucide-react';
import { BrowserPanel } from '../BrowserPanel.jsx';
import { BackgroundProcesses } from '../BackgroundProcesses.jsx';
import { titles, inspectorTools } from './navigation-meta.js';
const SearchPanel = React.lazy(() => import('./SearchPanel.jsx'));
const LibraryPanel = React.lazy(() => import('./LibraryPanel.jsx'));
const TasksPanel = React.lazy(() => import('./TasksPanel.jsx'));
const ContextPanel = React.lazy(() => import('./ContextPanel.jsx'));
const AutomationsPanel = React.lazy(() => import('./AutomationsPanel.jsx'));
const ReportsPanel = React.lazy(() => import('./ReportsPanel.jsx'));
const WorktreesPanel = React.lazy(() => import('./WorktreesPanel.jsx'));
const MaintenancePanel = React.lazy(() => import('./MaintenancePanel.jsx'));
const CheckpointsPanel = React.lazy(() => import('./CheckpointsPanel.jsx'));
const PluginsPanel = React.lazy(() => import('./PluginsPanel.jsx'));
const ReviewPanel = React.lazy(() => import('./ReviewPanel.jsx'));

const taskStatus = {
  queued: '排队中', running: '运行中', suspended: '等待审批',
  interrupted: '已中断', failed: '失败', completed: '已完成', cancelled: '已取消', rejected: '已拒绝'
};
const formatBytes = value => {
  const bytes = Number(value) || 0;
  if (bytes < 1024) return bytes + ' B';
  if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KiB';
  if (bytes < 1024 * 1024 * 1024) return (bytes / (1024 * 1024)).toFixed(1) + ' MiB';
  return (bytes / (1024 * 1024 * 1024)).toFixed(2) + ' GiB';
};

export function NavigationPanel({ panel, close, projects, project, bookmarks, openChat, removeBookmark, modelId, openLink,
    copy, addPart, busy, api, errorText, session, onWorktreesChanged, openWorktree, docked, settingsOpen, switchTool, reports, reportError, refreshReports, rerunning, rerunCommand, onPartsChanged }) {
  const dialog = useRef(null);
  const [query, setQuery] = useState('');
  const [result, setResult] = useState(null);
  const [search, setSearch] = useState(null);
  const [error, setError] = useState('');
  const [skillNotice, setSkillNotice] = useState('');
  const [revision, setRevision] = useState(0);
  const [diff, setDiff] = useState('unstaged');
  const [tasks, setTasks] = useState(null);
  const [context, setContext] = useState(null);
  const [exportState, setExportState] = useState(null);
  const [globalPlugins, setGlobalPlugins] = useState(false);
  const pluginProject = globalPlugins || !project ? null : project.id;
  const [pluginListing, setPluginListing] = useState(null);
  const externalPlugins = pluginListing?.scope === pluginProject ? pluginListing.plugins : [];
  const mcpServers = pluginListing?.scope === pluginProject ? (pluginListing.mcp || []) : [];
  const [pluginBusy, setPluginBusy] = useState('');
  const [mcpForm, setMcpForm] = useState({ id: '', transport: 'stdio', command: '', args: '', url: '', prefixToolNames: true });
  const [checkpoints, setCheckpoints] = useState(null);
  const [checkpointDetail, setCheckpointDetail] = useState(null);
  const [checkpointBusy, setCheckpointBusy] = useState('');
  const [reportBusy, setReportBusy] = useState('');
  const [changeSet, setChangeSet] = useState(null);
  const [changeSetBusy, setChangeSetBusy] = useState('');
  const [changeSetNotice, setChangeSetNotice] = useState('');
  const [worktreeStatus, setWorktreeStatus] = useState(null);
  const [worktreeBusy, setWorktreeBusy] = useState('');
  const [worktreeName, setWorktreeName] = useState('');
  const [worktreeReview, setWorktreeReview] = useState(null);
  const [worktreeIntegration, setWorktreeIntegration] = useState(null);
  const [criterionDrafts, setCriterionDrafts] = useState({});
  const [criterionBusy, setCriterionBusy] = useState('');
  const [maintenanceStatus, setMaintenanceStatus] = useState(null);
  const [backupPreview, setBackupPreview] = useState(null);
  const [backupCreated, setBackupCreated] = useState(null);
  const [maintenanceBusy, setMaintenanceBusy] = useState('');
  const [automations, setAutomations] = useState(null);
  const [automationBusy, setAutomationBusy] = useState('');
  const [automationName, setAutomationName] = useState('');
  const [automationPrompt, setAutomationPrompt] = useState('');
  const [automationSchedule, setAutomationSchedule] = useState('interval');
  const [automationInterval, setAutomationInterval] = useState('60');
  const [automationTime, setAutomationTime] = useState('09:00');
  const [automationRunAt, setAutomationRunAt] = useState('');
  const dragRef = useRef(null);
  useEffect(() => {
    const element = dialog.current;
    if (docked) {
      element.style.left = '';
      element.style.top = '';
      element.style.margin = '';
      element.style.width = '';
      element.style.height = '';
      element.show();
    } else element.showModal();
    return () => element.close();
  }, [docked]);
  useEffect(() => {
    if (panel !== 'plugins' && (panel !== 'review' || !project)) return;
    let live = true;
    setResult(null);
    setError('');
    const read = panel === 'plugins'
      ? Promise.all([
        api.projectParts(project?.id),
        api.externalPlugins(pluginProject),
        api.mcpServers ? api.mcpServers(pluginProject) : Promise.resolve([])
      ]).then(([parts, plugins, mcp]) => {
        if (live) setPluginListing({ scope: pluginProject, plugins, mcp });
        return parts;
      })
      : api.review(project.id);
    read.then(value => { if (live) setResult(value); })
      .catch(error => { if (live) setError(errorText(error)); });
    return () => { live = false; };
  }, [panel, project?.id, pluginProject, revision]);

  useEffect(() => {
    if (panel !== 'tasks') return;
    let live = true;
    async function loadTasks() {
      try {
        const value = await api.tasks();
        if (!live) return;
        setTasks(value);
        setError('');
      } catch (failure) {
        if (live) setError(errorText(failure));
      }
    }
    setTasks(null);
    setError('');
    void loadTasks();
    const timer = setInterval(loadTasks, 2000);
    return () => { live = false; clearInterval(timer); };
  }, [api, errorText, panel, revision]);

  useEffect(() => {
    if (panel !== 'context' || !project || !session) return;
    let live = true;
    setContext(null);
    setError('');
    api.context(project.id, session.id).then(value => {
      if (live) setContext(value);
    }).catch(failure => {
      if (live) setError(errorText(failure));
    });
    return () => { live = false; };
  }, [api, errorText, panel, project?.id, session?.id, revision, busy]);

  useEffect(() => {
    if (panel !== 'checkpoints' || !project) return;
    let live = true;
    setCheckpoints(null);
    setCheckpointDetail(null);
    setError('');
    api.checkpoints(project.id, session?.id || '').then(value => {
      if (live) setCheckpoints(value);
    }).catch(failure => {
      if (live) setError(errorText(failure));
    });
    return () => { live = false; };
  }, [api, errorText, panel, project?.id, session?.id, revision, busy]);

  useEffect(() => {
    setChangeSet(null);
    setChangeSetNotice('');
    setCriterionDrafts({});
  }, [panel, project?.id, session?.id]);

  useEffect(() => {
    if (panel !== 'worktrees' || !project) return;
    let live = true;
    setWorktreeStatus(null);
    setWorktreeReview(null);
    setWorktreeIntegration(null);
    setWorktreeName('');
    setError('');
    api.worktreeStatus(project.id).then(value => {
      if (live) setWorktreeStatus(value);
    }).catch(failure => {
      if (live) setError(errorText(failure));
    });
    return () => { live = false; };
  }, [api, errorText, panel, project?.id, revision]);

  useEffect(() => {
    if (panel !== 'maintenance') return;
    let live = true;
    setMaintenanceStatus(null);
    setBackupPreview(null);
    setBackupCreated(null);
    setError('');
    api.maintenanceStatus().then(value => {
      if (live) setMaintenanceStatus(value);
    }).catch(failure => {
      if (live) setError(errorText(failure));
    });
    return () => { live = false; };
  }, [api, errorText, panel, revision]);

  useEffect(() => {
    if (panel !== 'automations' || !project) return;
    let live = true;
    async function load() {
      try {
        const value = await api.automations();
        if (live) {
          setAutomations(value);
          setError('');
        }
      } catch (failure) {
        if (live) setError(errorText(failure));
      }
    }
    setAutomations(null);
    setError('');
    void load();
    const timer = setInterval(load, 3000);
    const off = api.onEvent?.(message => {
      if (['automation-changed', 'done', 'error'].includes(message.event)) void load();
    });
    return () => { live = false; clearInterval(timer); off?.(); };
  }, [api, errorText, panel, project?.id, revision]);

  const needle = query.trim().toLowerCase();
  useEffect(() => {
    if (panel !== 'search' || !needle) return;
    let live = true;
    const timer = setTimeout(() => {
      api.searchSessions(needle).then(matches => {
        if (live) setSearch({ needle, matches });
      }).catch(error => {
        if (live) setSearch({ needle, error: errorText(error) });
      });
    }, 220);
    return () => { live = false; clearTimeout(timer); };
  }, [panel, needle]);

  const chats = panel === 'search' ? projects.flatMap(p => p.sessions.map(s => ({ p, s })))
    .sort((a, b) => (b.s.updatedAt || 0) - (a.s.updatedAt || 0)) : [];
  const results = !needle ? chats : search?.needle === needle && search.matches
    ? search.matches.flatMap(match => {
      const chat = chats.find(({ p, s }) => p.id === match.projectId && s.id === match.sessionId);
      return chat ? [{ ...chat, ...match }] : [];
    }) : [];

  async function exportContext(format) {
    if (!project || !session) return;
    setExportState({ busy: format, message: '' });
    try {
      const result = await api.exportSession(project.id, session.id, format, session.title);
      setExportState(result
        ? { busy: '', message: '已导出到 ' + result.path }
        : { busy: '', message: '已取消导出。' });
    } catch (failure) {
      setExportState({ busy: '', error: errorText(failure) });
    }
  }

  async function importSkill(mode) {
    setPluginBusy('import-skill');
    setError('');
    setSkillNotice('');
    try {
      const imported = await api.importSkill(mode);
      if (imported?.skills?.length) {
        const names = imported.skills.map(item => item.name).join('、');
        const overrides = imported.skills.some(item => item.overridesBuiltin);
        setSkillNotice(`已导入技能：${names}（可在对话中输入 /${imported.skills[0].name} 使用${overrides ? '；同名项已优先覆盖内置版本' : ''}）`);
        setRevision(value => value + 1);
        onPartsChanged?.();
      }
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setPluginBusy('');
    }
  }

  async function installExternalPlugin() {
    setPluginBusy('install');
    setError('');
    try {
      const installed = await api.installExternalPlugin(pluginProject);
      if (installed) setRevision(value => value + 1);
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setPluginBusy('');
    }
  }

  async function upgradeExternalPlugin(plugin) {
    setPluginBusy(plugin.id);
    setError('');
    try {
      await api.upgradeExternalPlugin(plugin.id, pluginProject);
      setRevision(value => value + 1);
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setPluginBusy('');
    }
  }

  async function toggleExternalPlugin(plugin) {
    setPluginBusy(plugin.id);
    setError('');
    try {
      await api.setExternalPlugin(plugin.id, !plugin.enabled, pluginProject);
      setRevision(value => value + 1);
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setPluginBusy('');
    }
  }

  async function uninstallExternalPlugin(plugin) {
    setPluginBusy(plugin.id);
    setError('');
    try {
      await api.uninstallExternalPlugin(plugin.id, pluginProject);
      setRevision(value => value + 1);
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setPluginBusy('');
    }
  }

  async function saveMcpServer(event) {
    event.preventDefault();
    setPluginBusy('mcp-save');
    setError('');
    try {
      await api.saveMcpServer({
        id: mcpForm.id.trim(),
        name: mcpForm.id.trim(),
        transport: mcpForm.transport,
        command: mcpForm.command.trim(),
        args: mcpForm.args.trim(),
        url: mcpForm.url.trim(),
        prefixToolNames: mcpForm.prefixToolNames,
        enabled: true
      }, pluginProject);
      setMcpForm({ id: '', transport: 'stdio', command: '', args: '', url: '', prefixToolNames: true });
      setRevision(value => value + 1);
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setPluginBusy('');
    }
  }

  async function mcpAction(kind, server) {
    setPluginBusy('mcp:' + server.id);
    setError('');
    try {
      if (kind === 'toggle') await api.setMcpServer(server.id, !server.enabled, pluginProject);
      else if (kind === 'test') await api.testMcpServer(server.id, pluginProject);
      else if (kind === 'remove') await api.removeMcpServer(server.id, pluginProject);
      setRevision(value => value + 1);
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setPluginBusy('');
    }
  }

  async function openCheckpoint(checkpoint) {
    setCheckpointBusy(checkpoint.id);
    setCheckpointDetail(null);
    setError('');
    try {
      setCheckpointDetail(await api.checkpoint(project.id, checkpoint.id));
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setCheckpointBusy('');
    }
  }

  async function restoreCheckpoint(checkpoint) {
    if (!confirm('恢复 ' + checkpoint.path + ' 到该检查点之前的内容？')) return;
    setCheckpointBusy(checkpoint.id);
    setError('');
    try {
      setCheckpointDetail(await api.restoreCheckpoint(project.id, checkpoint.id));
      refreshReports();
      setRevision(value => value + 1);
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setCheckpointBusy('');
    }
  }

  async function openArtifact(artifact) {
    if (!project || !session) return;
    setReportBusy(artifact.id);
    setError('');
    try {
      await api.openArtifact(project.id, session.id, artifact.id);
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setReportBusy('');
    }
  }

  async function previewChangeSet(runId) {
    if (!project || !session) return;
    setChangeSetBusy(runId);
    setChangeSetNotice('');
    setError('');
    try {
      setChangeSet(await api.previewChangeSet(project.id, session.id, runId));
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setChangeSetBusy('');
    }
  }

  async function restoreChangeSet(preview) {
    if (!project || !session || !preview.canRestore) return;
    if (!confirm('将 ' + preview.files.length + ' 个文件恢复到本次任务开始前？')) return;
    setChangeSetBusy(preview.runId);
    setError('');
    setChangeSetNotice('');
    try {
      await api.restoreChangeSet(project.id, session.id, preview.runId);
      refreshReports();
      setChangeSet(null);
      setChangeSetNotice({
        runId: preview.runId,
        message: '已恢复本次任务改动的 ' + preview.files.length + ' 个文件。'
      });
      setRevision(value => value + 1);
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setChangeSetBusy('');
    }
  }

  async function createWorktree() {
    if (!project || project.worktree) return;
    setWorktreeBusy('create');
    setError('');
    try {
      const created = await api.createWorktree(project.id, worktreeName.trim());
      await onWorktreesChanged(created);
      close();
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setWorktreeBusy('');
    }
  }

  async function removeWorktree() {
    if (!project?.worktree) return;
    const risky = worktreeStatus && (worktreeStatus.dirty || worktreeStatus.ahead > 0);
    const warning = risky
      ? '此工作树包含未提交修改或未合并提交。继续会永久丢弃这些内容，确定移除吗？'
      : '移除此隔离工作树及其 JHarness 会话记录？';
    if (!confirm(warning)) return;
    setWorktreeBusy('remove');
    setError('');
    try {
      await api.removeWorktree(project.id, !!risky);
      await onWorktreesChanged(null, project.id);
      close();
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setWorktreeBusy('');
    }
  }

  async function reviewWorktree() {
    if (!project?.worktree) return;
    setWorktreeBusy('review');
    setError('');
    setWorktreeIntegration(null);
    try {
      setWorktreeReview(await api.reviewWorktree(project.id));
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setWorktreeBusy('');
    }
  }

  async function integrateWorktree() {
    if (!project?.worktree || !worktreeReview?.canMerge) return;
    if (!confirm('将隔离工作树的已提交改动应用到主工作区并暂存？主工作区必须保持干净。')) return;
    setWorktreeBusy('integrate');
    setError('');
    try {
      const result = await api.integrateWorktree(project.id);
      setWorktreeIntegration(result);
      setWorktreeReview(null);
      setRevision(value => value + 1);
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setWorktreeBusy('');
    }
  }

  async function createBackup() {
    setMaintenanceBusy('backup');
    setError('');
    setBackupCreated(null);
    try {
      setBackupCreated(await api.createBackup());
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setMaintenanceBusy('');
    }
  }

  async function inspectBackup() {
    setMaintenanceBusy('inspect');
    setError('');
    setBackupPreview(null);
    try {
      setBackupPreview(await api.inspectBackup());
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setMaintenanceBusy('');
    }
  }

  async function restoreBackup() {
    if (!backupPreview) return;
    if (!confirm('恢复此备份会替换当前设置和项目 workspace。应用会先创建安全快照并自动重启。继续吗？')) return;
    setMaintenanceBusy('restore');
    setError('');
    try {
      setBackupCreated(await api.restoreBackup(backupPreview.path));
      setBackupPreview(null);
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setMaintenanceBusy('');
    }
  }

  async function createAutomation(event) {
    event.preventDefault();
    if (!project) return;
    setAutomationBusy('create');
    setError('');
    try {
      await api.createAutomation({
        projectId: project.id,
        name: automationName,
        prompt: automationPrompt,
        scheduleType: automationSchedule,
        intervalMinutes: Number(automationInterval),
        timeOfDay: automationTime,
        runAt: automationRunAt ? new Date(automationRunAt).getTime() : 0
      });
      setAutomationName('');
      setAutomationPrompt('');
      setRevision(value => value + 1);
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setAutomationBusy('');
    }
  }

  async function automationAction(action, id, value) {
    setAutomationBusy(id);
    setError('');
    try {
      if (action === 'toggle') await api.updateAutomation(id, value);
      else if (action === 'run') await api.runAutomation(id);
      else if (action === 'remove') await api.removeAutomation(id);
      else if (action === 'cancel') await api.cancelAutomationRun(id);
      else if (action === 'retry') await api.retryAutomation(id);
      setRevision(value => value + 1);
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setAutomationBusy('');
    }
  }

  function updateCriterionDraft(criterion, patch) {
    setCriterionDrafts(previous => {
      const prior = previous[criterion.id];
      const draft = prior?.boundTo === criterion.commandId ? prior : {};
      return { ...previous, [criterion.id]: { ...draft, ...patch, boundTo: criterion.commandId } };
    });
  }

  async function verifyCriterion(report, criterion, commandId, jsonSchema) {
    if (!project || !session || !commandId) return;
    setCriterionBusy(criterion.id);
    updateCriterionDraft(criterion, { error: '' });
    try {
      await api.verifyCriterion(
        project.id, session.id, report.runId, criterion.id, commandId, jsonSchema, criterion.expectedExitCode ?? 0);
      refreshReports();
    } catch (failure) {
      updateCriterionDraft(criterion, { error: errorText(failure) });
    } finally {
      setCriterionBusy('');
    }
  }

  const floatingBrowser = panel === 'browser' && !docked;
  return <dialog ref={dialog} className={'dialog nav-dialog nav-' + panel + (docked ? ' docked' : '')} aria-label={titles[panel]}
    onCancel={event => { event.preventDefault(); close(); }}>
    <div className={'dialog-head' + (floatingBrowser ? ' browser-drag-head' : '')}
      title={floatingBrowser ? '按住标题栏可拖动位置' : undefined}
      onPointerDown={floatingBrowser ? event => {
        if (event.button !== 0 || event.target.closest('button, select, input')) return;
        event.preventDefault();
        const box = dialog.current.getBoundingClientRect();
        dragRef.current = { dx: event.clientX - box.left, dy: event.clientY - box.top };
        event.currentTarget.setPointerCapture(event.pointerId);
      } : undefined}
      onPointerMove={floatingBrowser ? event => {
        if (!dragRef.current || !event.currentTarget.hasPointerCapture(event.pointerId)) return;
        const el = dialog.current;
        const box = el.getBoundingClientRect();
        const x = Math.max(4, Math.min(window.innerWidth - box.width - 4, event.clientX - dragRef.current.dx));
        const y = Math.max(4, Math.min(window.innerHeight - box.height - 4, event.clientY - dragRef.current.dy));
        el.style.margin = '0';
        el.style.left = Math.round(x) + 'px';
        el.style.top = Math.round(y) + 'px';
        window.dispatchEvent(new Event('resize'));
      } : undefined}
      onPointerUp={floatingBrowser ? event => {
        dragRef.current = null;
        if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
      } : undefined}>{inspectorTools.includes(panel)
        ? <select className="inspector-select" aria-label="工作区工具" value={panel}
            onChange={event => switchTool(event.target.value)}>
            {inspectorTools.map(id => <option key={id} value={id}
              disabled={!session && (id === 'reports' || id === 'context')}>{titles[id]}</option>)}
          </select>
        : <h2>{titles[panel]}</h2>}
      <button onClick={close} aria-label="关闭"><X size={18}/></button></div>
    {error && <p className="error-text" role="alert">{error}</p>}
    {panel === 'processes' && project && <BackgroundProcesses key={project.id} api={api} projectId={project.id} openLink={openLink}/>}
    {panel === 'browser' && project && <BrowserPanel key={project.id + '/' + session?.id} api={api}
      project={project.id} docked={docked} settingsOpen={settingsOpen}/>}
    {floatingBrowser && <div className="browser-corner-grip" title="拖动调整窗口大小"
      onPointerDown={event => {
        event.preventDefault();
        const box = dialog.current.getBoundingClientRect();
        dialog.current.style.margin = '0';
        dialog.current.style.left = Math.round(box.left) + 'px';
        dialog.current.style.top = Math.round(box.top) + 'px';
        dragRef.current = { resize: true, left: box.left, top: box.top };
        event.currentTarget.setPointerCapture(event.pointerId);
      }}
      onPointerMove={event => {
        if (!dragRef.current?.resize || !event.currentTarget.hasPointerCapture(event.pointerId)) return;
        const el = dialog.current;
        const w = Math.max(360, Math.min(window.innerWidth - dragRef.current.left - 6, event.clientX - dragRef.current.left));
        const h = Math.max(280, Math.min(window.innerHeight - dragRef.current.top - 6, event.clientY - dragRef.current.top));
        el.style.width = Math.round(w) + 'px';
        el.style.height = Math.round(h) + 'px';
        window.dispatchEvent(new Event('resize'));
      }}
      onPointerUp={event => {
        dragRef.current = null;
        if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
      }}/>}
    <React.Suspense fallback={<p className="muted" role="status">正在加载…</p>}>
    {panel === 'search' && <SearchPanel panel={panel} close={close} openChat={openChat} copy={copy} busy={busy} query={query} setQuery={setQuery} search={search} error={error} needle={needle} results={results}/>}
    {panel === 'library' && <LibraryPanel panel={panel} close={close} projects={projects} bookmarks={bookmarks} openChat={openChat} removeBookmark={removeBookmark} copy={copy} busy={busy}/>}
    {panel === 'tasks' && <TasksPanel api={api} errorText={errorText} panel={panel} close={close} projects={projects} openChat={openChat} copy={copy} busy={busy} taskStatus={taskStatus} error={error} setRevision={setRevision} tasks={tasks}/>}
    {panel === 'context' && <ContextPanel panel={panel} close={close} projects={projects} openChat={openChat} busy={busy} session={session} error={error} setRevision={setRevision} context={context} exportState={exportState} exportContext={exportContext}/>}
    {panel === 'automations' && <AutomationsPanel panel={panel} close={close} project={project} openChat={openChat} busy={busy} error={error} setRevision={setRevision} automations={automations} automationBusy={automationBusy} automationName={automationName} setAutomationName={setAutomationName} automationPrompt={automationPrompt} setAutomationPrompt={setAutomationPrompt} automationSchedule={automationSchedule} setAutomationSchedule={setAutomationSchedule} automationInterval={automationInterval} setAutomationInterval={setAutomationInterval} automationTime={automationTime} setAutomationTime={setAutomationTime} automationRunAt={automationRunAt} setAutomationRunAt={setAutomationRunAt} createAutomation={createAutomation} automationAction={automationAction}/>}
    {panel === 'reports' && <ReportsPanel panel={panel} project={project} copy={copy} busy={busy} api={api} errorText={errorText} session={session} reports={reports} reportError={reportError} refreshReports={refreshReports} rerunning={rerunning} rerunCommand={rerunCommand} error={error} setError={setError} revision={revision} checkpoints={checkpoints} reportBusy={reportBusy} changeSet={changeSet} setChangeSet={setChangeSet} changeSetBusy={changeSetBusy} changeSetNotice={changeSetNotice} criterionDrafts={criterionDrafts} criterionBusy={criterionBusy} openArtifact={openArtifact} previewChangeSet={previewChangeSet} restoreChangeSet={restoreChangeSet} updateCriterionDraft={updateCriterionDraft} verifyCriterion={verifyCriterion}/>}
    {panel === 'worktrees' && <WorktreesPanel panel={panel} close={close} projects={projects} project={project} copy={copy} busy={busy} openWorktree={openWorktree} setRevision={setRevision} worktreeStatus={worktreeStatus} worktreeBusy={worktreeBusy} worktreeName={worktreeName} setWorktreeName={setWorktreeName} worktreeReview={worktreeReview} worktreeIntegration={worktreeIntegration} createWorktree={createWorktree} removeWorktree={removeWorktree} reviewWorktree={reviewWorktree} integrateWorktree={integrateWorktree}/>}
    {panel === 'maintenance' && <MaintenancePanel panel={panel} projects={projects} api={api} formatBytes={formatBytes} result={result} error={error} setRevision={setRevision} context={context} maintenanceStatus={maintenanceStatus} backupPreview={backupPreview} setBackupPreview={setBackupPreview} backupCreated={backupCreated} maintenanceBusy={maintenanceBusy} createBackup={createBackup} inspectBackup={inspectBackup} restoreBackup={restoreBackup}/>}
    {panel === 'checkpoints' && <CheckpointsPanel panel={panel} project={project} copy={copy} busy={busy} session={session} error={error} setRevision={setRevision} diff={diff} checkpoints={checkpoints} checkpointDetail={checkpointDetail} checkpointBusy={checkpointBusy} openCheckpoint={openCheckpoint} restoreCheckpoint={restoreCheckpoint}/>}
    {panel === 'plugins' && <PluginsPanel panel={panel} close={close} project={project} copy={copy} addPart={addPart} busy={busy} result={result} error={error} setGlobalPlugins={setGlobalPlugins} pluginProject={pluginProject} externalPlugins={externalPlugins} mcpServers={mcpServers} pluginBusy={pluginBusy} skillNotice={skillNotice} importSkill={importSkill} mcpForm={mcpForm} setMcpForm={setMcpForm} installExternalPlugin={installExternalPlugin} upgradeExternalPlugin={upgradeExternalPlugin} toggleExternalPlugin={toggleExternalPlugin} uninstallExternalPlugin={uninstallExternalPlugin} saveMcpServer={saveMcpServer} mcpAction={mcpAction}/>}
    {panel === 'review' && <ReviewPanel panel={panel} project={project} modelId={modelId} copy={copy} api={api} errorText={errorText} result={result} error={error} revision={revision} setRevision={setRevision} diff={diff} setDiff={setDiff}/>}
    </React.Suspense>
  </dialog>;
}

