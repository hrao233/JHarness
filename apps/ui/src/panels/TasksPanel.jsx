import React from 'react';
import { ListChecks, RefreshCw } from 'lucide-react';

export default function TasksPanel({ panel, close, projects, openChat, copy, busy, taskStatus, error, setRevision, tasks }) {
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
    </>}
  </>;
}
