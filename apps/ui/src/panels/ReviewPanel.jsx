import React from 'react';
import { CommitMessage } from './CommitMessage.jsx';

export default function ReviewPanel({ panel, project, modelId, copy, api, errorText, result, error, revision, setRevision, diff, setDiff }) {
  return <>
    {panel === 'review' && <>
      <div className="review-head"><span>{project?.name}</span>
        <button type="button" className="secondary" onClick={() => setRevision(value => value + 1)}>刷新</button></div>
      {!result && !error && <p className="muted">正在读取 Git 状态…</p>}
      <CommitMessage key={revision + '/' + modelId} enabled={result?.hasChanges}
        generate={() => api.generateCommitMessage(project.id, modelId)} copy={copy} errorText={errorText}/>
      {result && <>
        <pre className="review-code">{result.status || '无变更'}</pre>
        <div className="review-tabs">
          {[['unstaged', '未暂存'], ['staged', '已暂存']].map(([id, label]) =>
            <button type="button" key={id} className="secondary" aria-pressed={diff === id} onClick={() => setDiff(id)}>{label}</button>)}
        </div>
        <pre className="review-code diff">{result[diff]
          ? result[diff].split('\n').map((line, index) =>
            <span className={line.startsWith('+') ? 'diff-added' : line.startsWith('-') ? 'diff-removed' : undefined}
              key={index}>{line + '\n'}</span>) : '没有差异。'}</pre>
      </>}
    </>}
  </>;
}
