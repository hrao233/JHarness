import React from 'react';
import { ExternalLink, FileBox, RefreshCw, RotateCcw, SquareTerminal } from 'lucide-react';

export default function ReportsPanel({ panel, project, copy, busy, api, errorText, session, reports, reportError, refreshReports, rerunning, rerunCommand, error, setError, revision, checkpoints, reportBusy, changeSet, setChangeSet, changeSetBusy, changeSetNotice, criterionDrafts, criterionBusy, openArtifact, previewChangeSet, restoreChangeSet, updateCriterionDraft, verifyCriterion }) {
  return <>
    {panel === 'reports' && <>
      <div className="review-head"><span>{session?.title || '当前会话'}的任务报告</span>
        <button type="button" className="secondary" disabled={!!criterionBusy}
          onClick={refreshReports}>
          <RefreshCw size={15}/>刷新
        </button>
      </div>
      {reportError && <p className="error-text" role="alert">{reportError}</p>}
      {!reports && !reportError && !error && <p className="muted">正在读取任务报告…</p>}
      {reports?.length === 0 && <p className="muted">当前会话还没有任务报告。</p>}
      {!!reports?.length && <div className="task-report-list">
        {reports.map((report, index) => <details className="task-report" key={report.runId} open={index === 0}>
          <summary>
            <span><strong>任务 {report.runId.slice(0, 8)}</strong>
              <small>{new Date(report.updatedAt).toLocaleString()}</small></span>
            <span className="report-counts">
              {report.plan?.steps?.length || 0} 步 · {report.commands.length} 条命令 ·
              {' '}{report.artifacts.length} 个交付物 · {report.checkpoints.length} 项改动
            </span>
          </summary>
          {report.plan ? <section className="report-section">
            <div className="report-section-head"><strong>执行计划</strong><small>第 {report.plan.revision} 版</small></div>
            <ol className="report-plan">
              {report.plan.steps.map((step, stepIndex) => {
                const Icon = step.status === 'completed' ? CircleCheck
                  : CircleDashed;
                return <li className={'plan-' + step.status} key={stepIndex}>
                  <Icon size={16}/><span>{step.content}</span>
                  {step.priority && <small>{step.priority}</small>}
                </li>;
              })}
            </ol>
          </section> : <p className="muted report-section">这次任务没有记录执行计划。</p>}
          <section className="report-section">
            <div className="report-section-head"><strong>验收标准</strong>
              <small>{report.acceptance?.criteria?.length || 0} 项</small></div>
            {!report.acceptance?.criteria?.length && <p className="muted">
              这次任务没有记录验收标准。
            </p>}
            {report.acceptance?.criteria?.map(criterion => {
              const Icon = criterion.status === 'PASSED' ? CircleCheck
                : criterion.status === 'FAILED' || criterion.status === 'UNKNOWN'
                  ? CircleX : CircleDashed;
              const command = report.commands.find(item => item.id === criterion.commandId);
              const prior = criterionDrafts[criterion.id];
              const draft = prior?.boundTo === criterion.commandId ? prior : null;
              const commandId = draft?.commandId ?? criterion.commandId ?? '';
              const method = draft?.method ?? (criterion.jsonSchema ? 'json' : 'exit');
              const jsonSchema = draft?.jsonSchema ?? criterion.jsonSchema ?? '';
              const locked = !!criterionBusy || !!rerunning || busy;
              const selected = report.commands.some(item => item.id === commandId);
              return <div className={'acceptance-row acceptance-' + (criterion.changedFiles?.length ? 'stale' : criterion.status.toLowerCase())}
                key={criterion.id}>
                <Icon size={16}/>
                <span className="acceptance-copy">
                  <strong>{criterion.content}</strong>
                  <small>{criterion.status === 'PASSED' ? (criterion.changedFiles?.length ? '历史命令证据已通过' : '命令证据已通过')
                    : criterion.status === 'FAILED' ? '命令证据未通过'
                      : criterion.status === 'UNKNOWN' ? '证据不足，尚未通过'
                        : '等待确定性证据'}</small>
                  {!!criterion.changedFiles?.length && <strong className="stale-warning">
                    这次测试后又修改了：{criterion.changedFiles.join('、')}</strong>}
                  {criterion.reason && <small>{criterion.reason}</small>}
                  {command && <small>
                    {criterion.jsonSchema ? 'JSON Schema' : '期望脚本退出码 ' + criterion.expectedExitCode} · <code>{command.command}</code>
                  </small>}
                </span>
                <div className="acceptance-actions">
                  {!!criterion.changedFiles?.length && command && <button className="secondary" disabled={locked}
                    onClick={() => rerunCommand(report, command)}>重新运行</button>}
                  <select aria-label={'为“' + criterion.content + '”选择命令证据'}
                    value={selected ? commandId : ''}
                    disabled={!report.commands.length || locked}
                    onChange={event => updateCriterionDraft(criterion, {
                      commandId: event.target.value, error: ''
                    })}>
                    <option value="">选择命令</option>
                    {report.commands.map(item => <option key={item.id} value={item.id}>
                      {item.exitCode === null ? '未知' : '脚本退出码 ' + item.exitCode}
                      {item.changedFiles?.length ? ' · 测试后有改动' : ''}{' · '}{item.command.slice(0, 60)}
                    </option>)}
                  </select>
                  <select aria-label={'为“' + criterion.content + '”选择核验方式'}
                    value={method} disabled={!report.commands.length || locked}
                    onChange={event => updateCriterionDraft(criterion, { method: event.target.value, error: '' })}>
                    <option value="exit">脚本退出码为 {criterion.expectedExitCode ?? 0}</option>
                    <option value="json">JSON Schema</option>
                  </select>
                  {method === 'json' && <label className="acceptance-schema">
                    <span>命令须成功退出，完整输出须为单个 JSON 值</span>
                    <textarea aria-label={'“' + criterion.content + '”的 JSON Schema'}
                      spellCheck={false} rows={4} maxLength={65536}
                      placeholder={'{"required":["passed"],"properties":{"passed":{"const":true}},"type":"object"}'}
                      value={jsonSchema} disabled={locked}
                      onChange={event => updateCriterionDraft(criterion, {
                        jsonSchema: event.target.value, error: ''
                      })}/>
                  </label>}
                  {draft?.error && <p className="error-text acceptance-error" role="alert">{draft.error}</p>}
                  <button type="button" className="secondary"
                    disabled={!selected || locked || (method === 'json' && !jsonSchema.trim())}
                    onClick={() => verifyCriterion(
                      report, criterion, commandId, method === 'json' ? jsonSchema : undefined)}>
                    {criterionBusy === criterion.id ? '核验中…' : '核验'}
                  </button>
                </div>
              </div>;
            })}
          </section>
          <section className="report-section">
            <div className="report-section-head"><strong>命令与验证</strong><small>{report.commands.length} 条</small></div>
            {report.commands.length === 0 && <p className="muted">没有运行项目命令。</p>}
            {report.commands.map(command => <article className="command-evidence" key={command.id}>
              <div className="command-evidence-head">
                <SquareTerminal size={16}/>
                <code>{command.command}</code>
                <span className={'command-outcome outcome-' + command.outcome.toLowerCase()}>
                  {command.outcome === 'SUCCEEDED' ? '成功'
                    : command.outcome === 'FAILED' ? '失败' : '结果未知'}
                </span>
              </div>
              <small>
                {command.exitCode === null ? '无脚本退出码' : '脚本退出码 ' + command.exitCode}
                {' · '}{command.durationMs} ms
                {command.outputTruncated ? ' · 预览已截断' : ''}
              </small>
              {!!command.changedFiles?.length && <small className="stale-warning">
                测试后有改动：{command.changedFiles.join('、')}</small>}
              <button type="button" className="secondary" disabled={busy || !!rerunning || !!criterionBusy}
                onClick={() => rerunCommand(report, command)}>
                {rerunning === command.id ? '重新运行中…' : '重新运行'}</button>
              {!!command.testFailures?.length && <div>
                <strong>失败用例</strong><ul>{command.testFailures.map((failure, index) =>
                  <li key={index}>{failure}</li>)}</ul>
              </div>}
              {command.logComplete && <button type="button" className="secondary"
                onClick={() => api.openCommandLog(project.id, session.id, report.runId, command.id)
                  .catch(failure => setError(errorText(failure)))}>打开完整日志</button>}
              {command.output && <details className="command-output">
                <summary>查看输出</summary><pre>{command.output}</pre>
              </details>}
            </article>)}
          </section>
          <section className="report-section">
            <div className="report-section-head"><strong>交付物</strong><small>{report.artifacts.length} 个</small></div>
            {report.artifacts.length === 0 && <p className="muted">没有登记交付物。</p>}
            {report.artifacts.map(artifact => <div className="artifact-row" key={artifact.id}>
              <FileBox size={17}/>
              <span><strong>{artifact.fileName}</strong>
                <small>{artifact.description || artifact.sourcePath} · {artifact.size} 字节</small></span>
              <button type="button" className="secondary" disabled={!!reportBusy}
                onClick={() => openArtifact(artifact)}><ExternalLink size={15}/>打开</button>
            </div>)}
          </section>
          <section className="report-section">
            <div className="report-section-head"><strong>文件改动</strong><small>{report.checkpoints.length} 项</small></div>
            {report.checkpoints.length === 0 && <p className="muted">没有通过 JHarness 写入项目文件。</p>}
            {report.checkpoints.map(checkpoint => <div className="report-checkpoint" key={checkpoint.id}>
              <RotateCcw size={15}/><code>{checkpoint.path}</code>
              <span>{checkpoint.operation}</span>
              <small>{checkpoint.status}</small>
            </div>)}
            {report.checkpoints.some(checkpoint => checkpoint.status === 'SUCCESS')
              && <div className="change-set-toolbar">
              <button type="button" className="secondary" disabled={!!changeSetBusy}
                onClick={() => previewChangeSet(report.runId)}>
                <RotateCcw size={15}/>预览整组恢复
              </button>
              {changeSetNotice?.runId === report.runId && <span className="success-text" role="status">
                {changeSetNotice.message}
              </span>}
            </div>}
            {changeSet?.runId === report.runId && <div className="change-set-preview">
              <div className="report-section-head">
                <strong>{changeSet.files.length} 个文件</strong>
                <small>{changeSet.canRestore ? '可以安全恢复' : '存在后续修改'}</small>
              </div>
              {changeSet.files.map(file => <div className="change-set-file" key={file.path}>
                <code>{file.path}</code>
                <small>{file.checkpointCount} 次写入</small>
                <span className={file.matchesAfter ? 'state-ready' : 'state-conflict'}>
                  {file.matchesAfter ? '未再修改' : '与任务结束时不同'}
                </span>
              </div>)}
              {changeSet.conflicts.length > 0 && <p className="error-text" role="alert">
                以下文件在任务结束后又被修改或删除，整组恢复不会覆盖它们：
                {changeSet.conflicts.join('、')}
              </p>}
              <div className="change-set-actions">
                <button type="button" className="secondary"
                  onClick={() => setChangeSet(null)}>收起</button>
                <button type="button" className="primary" disabled={busy || !changeSet.canRestore || !!changeSetBusy}
                  onClick={() => restoreChangeSet(changeSet)}>恢复整组改动</button>
              </div>
            </div>}
          </section>
        </details>)}
      </div>}
    </>}
  </>;
}
