import React, { useEffect, useState } from 'react';

const labels = { RUNNING: '运行中', STOPPED: '已停止', EXPIRED: '已到时停止', EXITED: '已退出', FAILED: '启动或运行失败' };

export function BackgroundProcesses({ api, projectId, openLink }) {
  const [items, setItems] = useState(null);
  const [selected, setSelected] = useState('');
  const [log, setLog] = useState(null);
  const [error, setError] = useState('');
  const [stopping, setStopping] = useState('');
  const [revision, setRevision] = useState(0);

  useEffect(() => api.onEvent(message => {
    if (message.event === 'background-changed' && message.data?.projectId === projectId) {
      setRevision(value => value + 1);
    }
  }), [api, projectId]);

  useEffect(() => {
    let active = true;
    let timer;
    async function refresh() {
      try {
        const services = await api.backgroundProcesses(projectId);
        if (!active) return;
        setItems(services);
        const detail = selected && services.some(item => item.id === selected)
          ? await api.backgroundOutput(projectId, selected) : null;
        if (active) {
          setLog(detail);
          setError('');
        }
      } catch (failure) {
        if (active) setError(failure.message);
      } finally {
        if (active) timer = setTimeout(refresh, 5000);
      }
    }
    refresh();
    return () => { active = false; clearTimeout(timer); };
  }, [api, projectId, selected, revision]);

  async function stop(id) {
    setStopping(id);
    try {
      await api.stopBackgroundProcess(projectId, id);
      setRevision(value => value + 1);
    } catch (failure) {
      setError(failure.message);
    } finally {
      setStopping('');
    }
  }

  return <ProcessList {...{ items, selected, setSelected, log, stopping, stop, openLink, error }}/>;
}

export function ProcessList({ items, selected, setSelected, log, stopping, stop, openLink, error }) {
  const running = items?.filter(item => item.status === 'RUNNING').length;
  return <section aria-label="项目后台服务">
    {error && <p role="alert">{error}</p>}
    {!items && !error && <p>正在读取服务列表…</p>}
    {items?.length === 0 && <p>当前项目没有后台服务。</p>}
    {running > 0 && <p>{running} 个服务运行中</p>}
    {items?.map(item => <article className="command-card" key={item.id}>
      <header><strong>{item.name}</strong><span>{labels[item.status] || item.status}</span></header>
      <code className="process-command" title={item.command}>{item.command}</code>
      <div className="process-meta">PID {item.pid} · 运行 {Math.max(0, Math.floor(((item.endedAt ?? Date.now()) - item.startedAt) / 1000))} 秒
      {item.port && <span> · 端口 {item.port}{item.portReady && ' 已就绪'}</span>}
      {item.exitCode != null && <span> · 退出码 {item.exitCode}</span>}
      </div>
      <div className="process-actions"><button className="secondary" aria-expanded={selected === item.id}
        onClick={() => setSelected(selected === item.id ? '' : item.id)}>日志</button>
        {item.status === 'RUNNING' && item.port && item.portReady && <button className="secondary"
          onClick={() => openLink('http://localhost:' + item.port)}>在内置浏览器打开</button>}
        {item.status === 'RUNNING' && <button className="secondary" disabled={!!stopping}
          onClick={() => stop(item.id)}>{stopping === item.id ? '正在停止…' : '停止服务'}</button>}</div>
      {selected === item.id && log?.process.id === item.id && <div className="command-output">
        {log.truncated && <small>仅保留最近的输出</small>}
        <pre>{log.output || '暂无日志'}</pre>
      </div>}
    </article>)}
  </section>;
}
