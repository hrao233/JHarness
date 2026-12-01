import React from 'react';
import { RefreshCw, RotateCcw } from 'lucide-react';

export default function CheckpointsPanel({ panel, project, copy, busy, session, error, setRevision, diff, checkpoints, checkpointDetail, checkpointBusy, openCheckpoint, restoreCheckpoint }) {
  return <>
    {panel === 'checkpoints' && <>
      <div className="review-head"><span>{project?.name || '项目'} 的文件检查点</span>
        <button type="button" className="secondary" onClick={() => setRevision(value => value + 1)}>
          <RefreshCw size={15}/>刷新
        </button>
      </div>
      <div className="checkpoint-list">
        {!checkpoints && !error && <p className="muted">正在读取检查点…</p>}
        {checkpoints?.map(checkpoint => <button type="button" className="checkpoint-row" key={checkpoint.id}
          aria-pressed={checkpointDetail?.id === checkpoint.id} disabled={!!checkpointBusy}
          onClick={() => openCheckpoint(checkpoint)}>
          <RotateCcw size={16}/>
          <span className="menu-copy"><strong>{checkpoint.path}</strong>
            <small>{checkpoint.operation} · {new Date(checkpoint.createdAt).toLocaleString()}</small></span>
          <span className={'task-state state-' + checkpoint.status.toLowerCase()}>{checkpoint.status}</span>
        </button>)}
        {checkpoints?.length === 0 && <p className="muted">
          {session ? '当前会话还没有文件检查点。' : '当前项目还没有文件检查点。'}
        </p>}
      </div>
      {checkpointDetail && <section className="checkpoint-detail">
        <div className="checkpoint-detail-head">
          <div><strong>{checkpointDetail.path}</strong>
            <small>{checkpointDetail.operation} · {checkpointDetail.status}</small></div>
          <button type="button" className="secondary"
            disabled={busy || checkpointDetail.status !== 'SUCCESS' || !!checkpointBusy}
            onClick={() => restoreCheckpoint(checkpointDetail)}>
            <RotateCcw size={15}/>恢复此文件
          </button>
        </div>
        <div className="checkpoint-diff">
          <div><span>修改前</span><pre>{checkpointDetail.before?.exists
            ? checkpointDetail.before.text : '（文件不存在）'}</pre></div>
          <div><span>修改后</span><pre>{checkpointDetail.after?.exists
            ? checkpointDetail.after.text : '（文件不存在）'}</pre></div>
        </div>
      </section>}
    </>}
  </>;
}
