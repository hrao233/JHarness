import React from 'react';
import { CircleCheck, GitBranch, GitPullRequest, RefreshCw, Trash2 } from 'lucide-react';

export default function WorktreesPanel({ panel, close, projects, project, copy, busy, openWorktree, setRevision, worktreeStatus, worktreeBusy, worktreeName, setWorktreeName, worktreeReview, worktreeIntegration, createWorktree, removeWorktree, reviewWorktree, integrateWorktree }) {
  return <>
    {panel === 'worktrees' && <>
      <div className="review-head"><span>{project?.name || '项目'}的隔离工作树</span>
        <button type="button" className="secondary" onClick={() => setRevision(value => value + 1)}>
          <RefreshCw size={15}/>刷新
        </button>
      </div>
      {project && !project.worktree && <section className="worktree-create">
        <p className="muted">从当前 Git 提交创建独立分支和目录。未提交修改不会复制到工作树。</p>
        {worktreeStatus?.source && <div className="worktree-source-state">
          <GitBranch size={15}/><span>{worktreeStatus.branch}</span>
          <small className={worktreeStatus.dirty ? 'state-conflict' : 'state-ready'}>
            {worktreeStatus.dirty
              ? worktreeStatus.changedFiles + ' 项未提交修改，不会复制'
              : '来源工作区干净'}
          </small>
        </div>}
        <div className="worktree-create-row">
          <input maxLength={40} value={worktreeName} aria-label="工作树名称"
            placeholder="例如 fix-login" onChange={event => setWorktreeName(event.target.value)}/>
          <button type="button" className="primary" disabled={!!worktreeBusy || busy} onClick={createWorktree}>
            <GitBranch size={15}/>创建工作树
          </button>
        </div>
      </section>}
      {project?.worktree && <section className="worktree-current">
        <div className="worktree-heading">
          <GitBranch size={18}/><span><strong>{project.worktree.branch}</strong>
            <small>{project.worktree.parentProjectName || project.name}</small></span>
          <span className={'task-state ' + (worktreeStatus?.dirty || worktreeStatus?.ahead
            ? 'state-interrupted' : 'state-completed')}>
            {!worktreeStatus ? '读取中' : !worktreeStatus.exists ? '目录缺失'
              : worktreeStatus.dirty ? '有未提交修改'
                : worktreeStatus.ahead > 0 ? worktreeStatus.ahead + ' 个提交待处理' : '干净'}
          </span>
        </div>
        <code className="worktree-path">{project.directory}</code>
        <div className="worktree-metrics">
          <span><b>{worktreeStatus?.changedFiles ?? 0}</b> 项修改</span>
          <span><b>{worktreeStatus?.ahead ?? 0}</b> 个新提交</span>
          <span>起始提交 <code>{project.worktree.baseCommit?.slice(0, 8)}</code></span>
        </div>
        <div className="worktree-actions">
          <button type="button" className="secondary" disabled={!!worktreeBusy || busy}
            onClick={reviewWorktree}><GitPullRequest size={15}/>审阅待合并改动</button>
          <button type="button" className="secondary" disabled={!!worktreeBusy || busy}
            onClick={removeWorktree}><Trash2 size={15}/>移除工作树</button>
        </div>
        {worktreeReview && <div className="worktree-review">
          <div className="report-section-head"><strong>隔离分支改动</strong>
            <small>{worktreeReview.ahead} 个提交</small></div>
          <pre className="worktree-stat">{worktreeReview.stat || '没有文件差异。'}</pre>
          {!!worktreeReview.commits.length && <ul className="worktree-commits">
            {worktreeReview.commits.map(commit => <li key={commit}><code>{commit}</code></li>)}
          </ul>}
          <details><summary>查看补丁</summary>
            <pre className="worktree-patch">{worktreeReview.patch || '没有补丁。'}</pre>
          </details>
          <div className="change-set-actions">
            <button type="button" className="primary"
              disabled={!worktreeReview.canMerge || !!worktreeBusy || busy}
              onClick={integrateWorktree}>应用到主工作区</button>
          </div>
        </div>}
        {worktreeIntegration && <div className="worktree-integration" role="status">
          <CircleCheck size={17}/>
          <span><strong>已应用到主工作区并暂存</strong>
            <small>{worktreeIntegration.files.length} 个文件；尚未提交。</small></span>
        </div>}
      </section>}
      <section className="worktree-list">
        <div className="side-label">已有工作树</div>
        {projects.filter(item => item.worktree).map(item => <button type="button" className="menu-row"
          key={item.id} disabled={busy || item.id === project?.id}
          onClick={() => { close(); openWorktree(item); }}>
          <GitBranch size={16}/><span className="menu-copy">
            <strong>{item.worktree.branch}</strong>
            <small>{item.worktree.parentProjectName || item.name}</small>
          </span>
        </button>)}
        {!projects.some(item => item.worktree)
          && <p className="muted">还没有隔离工作树。</p>}
      </section>
    </>}
  </>;
}
