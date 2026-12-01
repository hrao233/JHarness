import React from 'react';
import { ExternalLink, CalendarClock, Pause, Play, Plus, RefreshCw, Trash2 } from 'lucide-react';

export default function AutomationsPanel({ panel, close, project, openChat, busy, error, setRevision, automations, automationBusy, automationName, setAutomationName, automationPrompt, setAutomationPrompt, automationSchedule, setAutomationSchedule, automationInterval, setAutomationInterval, automationTime, setAutomationTime, automationRunAt, setAutomationRunAt, createAutomation, automationAction }) {
  return <>
    {panel === 'automations' && <>
      <div className="review-head"><span>{project?.name || '项目'}的自动任务</span>
        <button type="button" className="secondary" onClick={() => setRevision(value => value + 1)}>
          <RefreshCw size={15}/>刷新
        </button>
      </div>
      {project && <form className="automation-create" onSubmit={createAutomation}>
        <input maxLength={80} value={automationName} aria-label="自动任务名称"
          placeholder="自动任务名称" onChange={event => setAutomationName(event.target.value)}/>
        <textarea rows="3" maxLength={16000} value={automationPrompt} aria-label="自动任务内容"
          placeholder="每次触发时交给 Agent 的完整任务"
          onChange={event => setAutomationPrompt(event.target.value)}/>
        <div className="automation-schedule">
          <select aria-label="触发方式" value={automationSchedule}
            onChange={event => setAutomationSchedule(event.target.value)}>
            <option value="interval">固定间隔</option>
            <option value="daily">每天定时</option>
            <option value="once">执行一次</option>
          </select>
          {automationSchedule === 'interval'
            ? <label>每 <input type="number" min="1" max="10080" value={automationInterval}
              aria-label="间隔分钟" onChange={event => setAutomationInterval(event.target.value)}/> 分钟</label>
            : automationSchedule === 'daily'
              ? <label>每天 <input type="time" value={automationTime}
                aria-label="每日执行时间" onChange={event => setAutomationTime(event.target.value)}/></label>
              : <input type="datetime-local" value={automationRunAt} aria-label="执行时间"
                onChange={event => setAutomationRunAt(event.target.value)}/>}
          <button type="submit" className="primary"
            disabled={!!automationBusy || !automationName.trim() || !automationPrompt.trim()
              || (automationSchedule === 'daily' && !automationTime)
              || (automationSchedule === 'once' && !automationRunAt)}>
            <Plus size={15}/>创建
          </button>
        </div>
        <small>自动任务使用可续跑 durable 模式；应用关闭时不会触发。</small>
      </form>}
      <section className="automation-list">
        <div className="side-label">任务定义</div>
        {!automations && !error && <p className="muted">正在读取自动任务…</p>}
        {automations?.definitions.filter(item => item.projectId === project?.id).map(definition =>
          <div className="automation-definition" key={definition.id}>
            <div className="automation-heading">
              <CalendarClock size={17}/>
              <span><strong>{definition.name}</strong>
                <small>{definition.enabled
                  ? (definition.scheduleType === 'once'
                    ? '执行一次 · ' + new Date(definition.nextRunAt).toLocaleString()
                    : definition.scheduleType === 'daily'
                      ? (definition.daysOfWeek?.length
                        ? '每' + definition.daysOfWeek.map(day => ['', '周一', '周二', '周三', '周四', '周五', '周六', '周日'][day])
                            .filter(Boolean).join('、')
                        : '每天') + ' ' + definition.timeOfDay + ' · 下次 '
                          + new Date(definition.nextRunAt).toLocaleString()
                      : '每 ' + definition.intervalMinutes + ' 分钟 · 下次 ' +
                        new Date(definition.nextRunAt).toLocaleString())
                  : '已暂停'}</small></span>
              <span className={'task-state ' + (definition.enabled ? 'state-completed' : 'state-cancelled')}>
                {definition.enabled ? '已启用' : '已暂停'}
              </span>
            </div>
            <p>{definition.prompt}</p>
            <div className="automation-actions">
              <button type="button" className="secondary" disabled={!!automationBusy}
                onClick={() => automationAction('toggle', definition.id,
                  { enabled: !definition.enabled })}>
                {definition.enabled ? <Pause size={14}/> : <Play size={14}/>}
                {definition.enabled ? '暂停' : '恢复'}
              </button>
              <button type="button" className="secondary" disabled={!!automationBusy}
                onClick={() => automationAction('run', definition.id)}>
                <Play size={14}/>立即运行
              </button>
              <button type="button" className="secondary" disabled={busy}
                onClick={() => { close(); void openChat(definition.projectId, definition.sessionId); }}>
                <ExternalLink size={14}/>打开会话
              </button>
              <button type="button" className="secondary" disabled={!!automationBusy}
                onClick={() => {
                  if (confirm('删除自动任务“' + definition.name + '”？已有运行记录会保留。'))
                    automationAction('remove', definition.id);
                }}><Trash2 size={14}/>删除</button>
            </div>
            <details className="automation-runs">
              <summary>运行记录（{automations.runs.filter(run =>
                run.automationId === definition.id).length}）</summary>
              {automations.runs.filter(run => run.automationId === definition.id)
                .slice(0, 20).map(run => <div className="automation-run" key={run.id}>
                  <span className={'task-state state-' + (run.status === 'completed' ? 'completed'
                    : run.status === 'failed' ? 'failed'
                      : run.status === 'suspended' ? 'suspended' : 'interrupted')}>
                    {run.status}
                  </span>
                  <code>{new Date(run.startedAt || run.scheduledFor).toLocaleString()}</code>
                  <small>{run.trigger}</small>
                  {['queued', 'running', 'suspended'].includes(run.status)
                    && <button type="button" className="secondary"
                      disabled={!!automationBusy} onClick={() => automationAction('cancel', run.runId)}>取消</button>}
                  {['failed', 'interrupted', 'cancelled'].includes(run.status)
                    && <button type="button" className="secondary"
                      disabled={!!automationBusy} onClick={() => automationAction('retry', run.runId)}>重跑</button>}
                  {run.error && <p className="error-text">{run.error}</p>}
                </div>)}
            </details>
          </div>)}
        {automations?.definitions.filter(item => item.projectId === project?.id).length === 0
          && <p className="muted">当前项目还没有自动任务。</p>}
      </section>
    </>}
  </>;
}
