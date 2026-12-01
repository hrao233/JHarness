import React from 'react';

export default function LibraryPanel({ panel, close, projects, bookmarks, openChat, removeBookmark, copy, busy }) {
  return <>
    {panel === 'library' && <div className="nav-list">
      {bookmarks.map(value => <div className="library-item" key={value.id}>
        <small>{projects.find(p => p.id === value.projectId)?.name} · 第 {value.turn} 轮</small>
        <p>{value.text}</p>
        <div>
          <button className="secondary" disabled={busy} onClick={() => {
            close();
            void openChat(value.projectId, value.sessionId, { messageId: value.messageId, turn: value.turn });
          }}>打开原会话</button>
          <button className="secondary" onClick={() => copy(value.text)}>复制</button>
          <button className="secondary" onClick={() => removeBookmark(value.id)}>移除收藏</button>
        </div>
      </div>)}
      {!bookmarks.length && <p className="muted">可以从消息的「更多操作」收藏内容。</p>}
    </div>}
  </>;
}
