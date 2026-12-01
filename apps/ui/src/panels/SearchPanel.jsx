import React from 'react';

export default function SearchPanel({ panel, close, openChat, copy, busy, query, setQuery, search, error, needle, results }) {
  return <>
    {panel === 'search' && <>
      <input type="search" autoFocus maxLength={160} aria-label="搜索项目、会话标题或消息正文" placeholder="搜索项目、会话标题或消息正文"
        value={query} onChange={event => setQuery(event.target.value)}/>
      <div className="nav-list">
        {results.map(({ p, s, messageId, excerpt }) => <button className="menu-row" disabled={busy} key={s.id}
          onClick={() => { close(); void openChat(p.id, s.id, messageId ? { messageId } : null); }}>
          <span className="menu-copy">{s.title}<small>{p.name}</small>{excerpt && <small>{excerpt}</small>}</span>
        </button>)}
        {needle && search?.needle !== needle && <p className="muted" role="status">正在搜索会话…</p>}
        {needle && search?.needle === needle && search.error && <p className="error-text" role="alert">{search.error}</p>}
        {!results.length && (!needle || (search?.needle === needle && !search.error)) && <p className="muted">没有匹配的会话。</p>}
      </div>
    </>}
  </>;
}
