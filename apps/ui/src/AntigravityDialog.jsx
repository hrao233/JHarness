import React, { useEffect, useRef, useState } from 'react';
import { X } from 'lucide-react';

const installUrl = 'https://antigravity.google/docs/getting-started?tab=cli';

export default function AntigravityDialog({ api, project, close, t, errorText, onAuthChange }) {
  const modal = useRef(null);
  const [attempt, setAttempt] = useState(0);
  const [connection, setConnection] = useState(null);
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');

  useEffect(() => { modal.current.showModal(); }, []);
  useEffect(() => {
    let cancelled = false;
    let id;
    setConnection(null);
    setError('');
    setBusy('opening');
    const unsubscribe = api.onAntigravityEvent(event => {
      if (cancelled || !id || event.id !== id) return;
      if (event.kind === 'models') setConnection(previous => ({ ...previous, ...event.state }));
      if (event.kind === 'closed') setConnection(null);
    });
    api.antigravityOpen(project.id).then(result => {
      id = result.id;
      if (cancelled) { void api.antigravityClose(id).catch(() => {}); return; }
      setConnection(result);
    }, failure => { if (!cancelled) setError(errorText(failure)); })
      .finally(() => { if (!cancelled) setBusy(''); });
    return () => {
      cancelled = true;
      unsubscribe();
      if (id) void api.antigravityClose(id).catch(() => {});
    };
  }, [api, project.id, errorText, attempt]);

  async function act(kind, task) {
    setBusy(kind);
    setError('');
    try { await task(); }
    catch (failure) { setError(errorText(failure)); }
    finally { setBusy(''); }
  }

  const currentModel = connection?.models.find(model => model.id === connection.modelId)?.name;
  return <dialog ref={modal} className="dialog antigravity-dialog" aria-labelledby="antigravity-title"
    onCancel={event => { event.preventDefault(); close(); }}>
    <div className="settings-section-head">
      <h2 id="antigravity-title">Google Antigravity</h2>
      <button type="button" className="icon-button" aria-label={t('关闭', 'Close')} onClick={close}><X size={18}/></button>
    </div>
    <small>{t('在新会话的输入区选择 Google Antigravity，即可使用当前 Google 账号。',
      'Select Google Antigravity in a new chat to use your current Google account.')}</small>
    <div className="model-row-actions">
      {!connection && <button type="button" className="secondary" disabled={!!busy}
        onClick={() => setAttempt(value => value + 1)}>{t('重新连接', 'Reconnect')}</button>}
      {!connection && <button type="button" className="secondary"
        onClick={() => act('install', () => api.openExternalUrl(installUrl))}>{t('安装说明', 'Installation')}</button>}
      {connection && !connection.connected && connection.canSignIn && <button type="button" className="secondary"
        onClick={() => act('sign-in', async () => {
          setConnection({ id: connection.id, ...await api.antigravitySignIn(connection.id) });
          onAuthChange?.();
        })} disabled={!!busy}>{t('使用 Google 登录', 'Sign in with Google')}</button>}
      {connection?.connected && connection.canSignOut && <button type="button" className="secondary"
        onClick={() => act('sign-out', async () => {
          setConnection({ id: connection.id, ...await api.antigravitySignOut(connection.id) });
          onAuthChange?.();
        })} disabled={!!busy}>{t('退出 Antigravity', 'Sign out of Antigravity')}</button>}
    </div>
    {connection?.connected && <small role="status">{t('已连接 Google Antigravity', 'Connected to Google Antigravity')}
      {currentModel && ' · ' + currentModel}</small>}
    {connection?.connected && !connection.canSignOut &&
      <small>{t('在官方 CLI 中执行 /logout 可退出账号。', 'Use /logout in the official CLI to sign out.')}</small>}
    {connection && !connection.connected && !connection.canSignIn &&
      <small>{t('请在官方 CLI 登录后重新连接。', 'Sign in in the official CLI and reconnect.')}</small>}
    {connection && !connection.connected && !connection.canSignIn && <button type="button" className="secondary"
      onClick={() => act('disconnect', async () => {
        await api.antigravityClose(connection.id); setConnection(null);
      })}>{t('断开连接', 'Disconnect')}</button>}
    {busy === 'opening' && <small role="status">{t('正在连接 Antigravity…', 'Connecting to Antigravity…')}</small>}
    {busy === 'sign-in' && <small role="status">{t('请在系统浏览器完成 Google 授权。', 'Complete Google authorization in your browser.')}</small>}
    {error && <small role="alert">{error}</small>}
  </dialog>;
}
