import React from 'react';
import { Download, RefreshCw } from 'lucide-react';
import { cacheHitRate } from '../TokenUsage.jsx';

export default function ContextPanel({ panel, close, projects, openChat, busy, session, error, setRevision, context, exportState, exportContext }) {
  return <>
    {panel === 'context' && <>
      <div className="review-head"><span>{session?.title || '当前会话'}</span>
        <div className="context-actions">
          <button type="button" className="secondary" disabled={!!exportState?.busy}
            onClick={() => exportContext('markdown')}><Download size={15}/>Markdown</button>
          <button type="button" className="secondary" disabled={!!exportState?.busy}
            onClick={() => exportContext('json')}><Download size={15}/>JSON</button>
          <button type="button" className="secondary" onClick={() => setRevision(value => value + 1)}>
            <RefreshCw size={15}/>刷新
          </button>
        </div>
      </div>
      {exportState?.error && <p className="error-text" role="alert">{exportState.error}</p>}
      {exportState?.message && <p className="success-text" role="status">{exportState.message}</p>}
      {!context && !error && <p className="muted">正在读取上下文…</p>}
      {context && <div className="context-view">
        <div className="context-metrics">
          <span><b>{context.transcriptMessages}</b>条原始消息</span>
          <span><b>{context.compactionCount}</b>次压缩</span>
          <span><b>{context.checkpointCount}</b>个检查点</span>
          <span><b>{context.pendingInteractions}</b>项待处理</span>
        </div>
        {context.tokenUsage?.modelCalls > 0 && <div className="context-usage" aria-label="Token 与缓存用量">
          <span>模型调用 <b>{context.tokenUsage.modelCalls}</b> 次</span>
          <span>输入 <b>{context.tokenUsage.inputTokens.toLocaleString()}</b></span>
          <span>输出 <b>{context.tokenUsage.outputTokens.toLocaleString()}</b></span>
          <span>缓存命中 <b>{context.tokenUsage.cachedTokens.toLocaleString()}</b>（{cacheHitRate(context.tokenUsage)}）</span>
          {context.tokenUsage.reasoningTokens > 0 && <span>推理 <b>{context.tokenUsage.reasoningTokens.toLocaleString()}</b></span>}
        </div>}
        {context.branch && <div className="context-note">
          <span>分叉自会话 {context.branch.sourceSessionId.slice(0, 8)} 的第 {context.branch.sourceSeq} 条事件。</span>
          <button type="button" className="secondary" onClick={() => {
            const source = projects.find(value =>
              value.sessions.some(chat => chat.id === context.branch.sourceSessionId));
            if (!source) return;
            close();
            void openChat(source.id, context.branch.sourceSessionId);
          }}>打开来源会话</button>
        </div>}
        {context.lastRequest ? <>
          <div className="context-request">
            <strong>{context.lastRequest.model || '最近模型请求'}</strong>
            <small>{context.lastRequest.messageCount} 条消息 · {context.lastRequest.toolCount} 个工具 · {context.lastRequest.characters} 字符</small>
          </div>
          {context.lastRequest.tools?.length > 0 && <details className="context-details">
            <summary>可用工具（{context.lastRequest.tools.length}）</summary>
            <div className="context-tags">{context.lastRequest.tools.map(name => <code key={name}>{name}</code>)}</div>
          </details>}
          <div className="context-messages">
            {context.lastRequest.messages.map((message, index) => <article className="context-message" key={index}>
              <span className={'context-role role-' + message.role}>{message.role}</span>
              {message.name && <code>{message.name}</code>}
              <p>{message.preview}</p>
              {message.items.length > 0 && <div className="context-items">
                {message.items.map((item, itemIndex) => <span key={itemIndex}>
                  <b>{item.kind}</b>{item.source}
                </span>)}
              </div>}
            </article>)}
          </div>
        </> : <p className="muted">当前会话还没有模型请求记录。</p>}
      </div>}
    </>}
  </>;
}
