import React, { useEffect, useState } from 'react';
import { ListChecks, RefreshCw } from 'lucide-react';

export default function TasksPanel({ panel, close, projects, openChat, copy, busy, taskStatus, error, setRevision, tasks, api, errorText }) {
  const [selection, setSelection] = useState('');
  const [agents, setAgents] = useState([]);
  const [agentError, setAgentError] = useState('');
  const sessions = projects.flatMap(project => project.sessions.map(session => ({ project, session })));
  const selected = sessions.find(item => item.project.id + '/' + item.session.id === selection);
  useEffect(() => {
    if (!selected) { setAgents([]); return undefined; }
    let live = true;
    async function refresh() {
      try {
        const values = await api.subagents(selected.project.id, selected.session.id);
        if (live) { setAgents(values); setAgentError(''); }
      } catch (failure) { if (live) setAgentError(errorText(failure)); }
    }
    void refresh();
    const timer = setInterval(refresh, 2000);
    return () => { live = false; clearInterval(timer); };
  }, [selection, api, errorText]);
  async function stop(agent) {
    try {
      await api.stopSubagent(selected.project.id, selected.session.id, agent.runId, agent.id);
      setAgents(await api.subagents(selected.project.id, selected.session.id));
    } catch (failure) { setAgentError(errorText(failure)); }
  }
  return <>
    {panel === 'tasks' && <>
      <div className="review-head"><span>运行中与等待处理</span>
        <button type="button" className="secondary" onClick={() => setRevision(value => value + 1)}>
          <RefreshCw size={15}/>刷新
        </button>
      </div>
      <div className="nav-list task-list">
        {!tasks && !error && <p className="muted">正在读取任务…</p>}
        {tasks?.map(task => <button className="menu-row task-row" disabled={busy} key={task.turnId}
          onClick={() => {
            const target = projects.find(value => value.id === task.projectId);
            const chat = target?.sessions.find(value => value.id === task.sessionId);
            if (!chat) return;
            close();
            void openChat(task.projectId, task.sessionId);
          }}>
          <ListChecks size={17}/>
          <span className="menu-copy">
            <strong>{task.title || task.sessionTitle || '未命名任务'}</strong>
            <small>{task.projectName || '项目'} · {task.sessionTitle || '会话'}</small>
          </span>
          <span className={'task-state state-' + task.status}>{taskStatus[task.status] || task.status}</span>
          {!!task.approvals?.length && <span className="task-badge">{task.approvals.length}</span>}
        </button>)}
        {tasks?.length === 0 && <p className="muted">没有运行中或等待处理的任务。</p>}
      </div>
      <section className="task-subagents">
        <h3>子代理</h3>
        <label>会话<select aria-label="子代理所属会话" value={selection} onChange={event => setSelection(event.target.value)}>
          <option value="">选择会话</option>
          {sessions.map(({ project, session }) => <option key={project.id + '/' + session.id}
            value={project.id + '/' + session.id}>{project.name} · {session.title}</option>)}
        </select></label>
        {agentError && <p className="error-text" role="alert">{agentError}</p>}
        {selected && agents.length === 0 && <p className="muted">此会话暂无近期子代理。</p>}
        {agents.map(agent => <article key={agent.id} className="subagent-card">
          <strong>{agent.role} · {agent.status === 'RUNNING' ? '运行中' : agent.status}</strong>
          <p>{agent.task}</p><small>步骤 {agent.steps || agent.step || 0} · {Math.round((agent.durationMs || 0) / 1000)} 秒</small>
          {agent.status === 'RUNNING' && <button type="button" className="secondary" onClick={() => stop(agent)}>停止子代理</button>}
          {agent.result && <details><summary>查看结论</summary><pre>{agent.result}</pre></details>}
        </article>)}
      </section>
    </>}
  </>;
}
