import React, { useEffect, useRef, useState } from 'react';
import { chatGptUsageUrl } from './model-connection.js';

export function ChatGptUsageButton({ t, open }) {
  return <button type="button" className="secondary" onClick={() => open(chatGptUsageUrl)}>
    {t('管理用量', 'Manage usage')}
  </button>;
}

export default function ChatGptPlanSettings({ api, t, errorText, onState, onSave }) {
  const [accounts, setAccounts] = useState([]);
  const [selected, setSelected] = useState('');
  const [models, setModels] = useState([]);
  const [modelId, setModelId] = useState('');
  const [makeDefault, setMakeDefault] = useState(false);
  const [busy, setBusy] = useState('');
  const [status, setStatus] = useState('');
  const [failed, setFailed] = useState(false);
  const [welcome, setWelcome] = useState(false);
  const welcomeDialog = useRef(null);
  const account = accounts.find(item => item.id === selected);

  useEffect(() => {
    let active = true;
    api.chatGptAccounts().then(list => {
      if (!active) return;
      setAccounts(list);
      setSelected(list.find(item => item.connected)?.id || list[0]?.id || '');
    }, error => {
      if (!active) return;
      setFailed(true);
      setStatus(errorText(error));
    });
    return () => { active = false; };
  }, [api, errorText]);

  useEffect(() => {
    if (welcome) welcomeDialog.current.showModal();
  }, [welcome]);

  async function loadModels(id) {
    setModels([]);
    setModelId('');
    const list = await api.chatGptModels(id);
    setModels(list);
    setModelId(list[0]?.id || '');
    if (!list.length) setStatus(t('此账号当前没有可用的订阅模型。', 'This account has no plan models available right now.'));
  }

  async function perform(action, performAction) {
    setBusy(action);
    setStatus('');
    setFailed(false);
    try { await performAction(); }
    catch (error) {
      setFailed(true);
      setStatus(errorText(error));
      if (action !== 'sign-in') {
        try { setAccounts(await api.chatGptAccounts()); } catch { /* Retain the original error. */ }
      }
    } finally { setBusy(''); }
  }

  async function signIn(id) {
    const result = await api.chatGptSignIn(id || undefined);
    setAccounts(await api.chatGptAccounts());
    setSelected(result.accountId);
    onState(await api.state());
    if (result.firstPlanSignIn) setWelcome(true);
    await loadModels(result.accountId);
  }

  async function signOut() {
    const result = await api.chatGptSignOut(selected);
    setAccounts(await api.chatGptAccounts());
    setModels([]);
    setModelId('');
    onState(await api.state());
    setStatus(result.remoteRevoked
      ? t('已退出此 ChatGPT 账号。', 'Signed out of this ChatGPT account.')
      : t('本地凭证已清理。请到 ChatGPT 设置撤销此应用的访问。', 'Local credentials were removed. Revoke this app’s access in ChatGPT settings.'));
  }

  async function removeAccount() {
    const result = await api.chatGptRemoveAccount(selected);
    const next = await api.chatGptAccounts();
    setAccounts(next);
    setSelected(next.find(item => item.connected)?.id || next[0]?.id || '');
    setModels([]);
    setModelId('');
    onState(await api.state());
    setStatus(result.remoteRevoked
      ? t('已移除此 ChatGPT 账号及其关联模型配置。', 'Removed this ChatGPT account and its saved plan models.')
      : t('已移除本地账号记录。请到 ChatGPT 设置撤销此应用的访问。', 'Removed local account record. Revoke this app’s access in ChatGPT settings.'));
  }

  return <section className="settings-section">
    <div className="settings-section-head">
      <h3>{t('ChatGPT 套餐', 'ChatGPT plan')}</h3>
      <ChatGptUsageButton t={t} open={url => perform('link', () => api.openExternalUrl(url))}/>
    </div>
    <div className="settings-card model-editor-form">
      <small>{t(
        '选择套餐模型时，手动发起的任务使用你授权的 ChatGPT 额度或点数。JHarness 在本机加密保存账号信息和授权凭证，将任务所需消息、附件和工具结果发送给 OpenAI。',
        'Tasks you start with a plan model use the ChatGPT allowance or credits you authorize. JHarness encrypts account details and credentials on this device and sends the messages, attachments, and tool results needed for the task to OpenAI.'
      )}</small>
      {accounts.length > 0 && <label>{t('ChatGPT 账号', 'ChatGPT account')}
        <select value={selected} disabled={!!busy} onChange={event => {
          setSelected(event.target.value); setModels([]); setModelId(''); setStatus('');
        }}>
          {accounts.map(item => <option key={item.id} value={item.id}>
            {item.email || 'ChatGPT'} · {item.ordinal} · {item.connected ? t('已连接', 'Connected') : t('需登录', 'Sign-in needed')}
          </option>)}
        </select>
      </label>}
      <div className="model-row-actions">
        <button type="button" className="secondary" disabled={!!busy}
          onClick={() => perform('sign-in', () => signIn(''))}>
          {accounts.length ? t('添加 ChatGPT 账号', 'Add ChatGPT account') : t('使用 ChatGPT 继续', 'Continue with ChatGPT')}
        </button>
        {account && <button type="button" className="secondary" disabled={!!busy}
          onClick={() => perform('sign-in', () => signIn(selected))}>{t('重新授权', 'Reconnect')}</button>}
        {account?.connected && <>
          <button type="button" className="secondary" disabled={!!busy}
            onClick={() => perform('models', () => loadModels(selected))}>{t('加载可用模型', 'Load available models')}</button>
          <button type="button" className="secondary" disabled={!!busy}
            onClick={() => perform('sign-out', signOut)}>{t('退出账号', 'Sign out')}</button>
        </>}
        {account && api.chatGptRemoveAccount && <button type="button" className="secondary" disabled={!!busy}
          onClick={() => perform('remove', removeAccount)}>{t('移除账号', 'Remove account')}</button>}
      </div>
      {models.length > 0 && account?.connected && <>
        <label>{t('可用订阅模型', 'Available plan models')}
          <select value={modelId} disabled={!!busy} onChange={event => setModelId(event.target.value)}>
            {models.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
          </select>
        </label>
        <label className="toggle"><input type="checkbox" checked={makeDefault}
          onChange={event => setMakeDefault(event.target.checked)}/>{t('设为默认模型', 'Set as default model')}</label>
        <div className="model-row-actions">
          <button type="button" className="secondary" disabled={!modelId || !!busy}
            onClick={() => perform('test', async () => {
              await api.chatGptTestModel(selected, modelId);
              setStatus(t('连接成功。', 'Connected.'));
            })}>{t('测试连接', 'Test connection')}</button>
          <button type="button" className="secondary" disabled={!modelId || !!busy}
            onClick={() => perform('save', async () => {
              onSave(await api.chatGptSaveModel(selected, modelId, makeDefault));
              setStatus(t('已保存模型配置。', 'Model profile saved.'));
            })}>{t('保存模型', 'Save model')}</button>
        </div>
      </>}
      {busy === 'sign-in' && <small role="status">{t('请在系统浏览器完成授权。', 'Complete authorization in your system browser.')}</small>}
      {status && <small role={failed ? 'alert' : 'status'}>{status}</small>}
    </div>
    {welcome && <dialog ref={welcomeDialog} className="dialog full-access-dialog"
      aria-labelledby="chatgpt-plan-welcome" onCancel={() => setWelcome(false)}>
      <h2 id="chatgpt-plan-welcome">{t('你正在使用 ChatGPT 套餐', 'You’re using your ChatGPT plan')}</h2>
      <p>{t('选择订阅模型后，符合条件的请求将计入你的 ChatGPT 套餐。', 'Eligible requests with a plan model count toward your ChatGPT plan.')}</p>
      <div className="dialog-actions">
        <ChatGptUsageButton t={t} open={url => perform('link', () => api.openExternalUrl(url))}/>
        <button type="button" className="secondary" autoFocus
          onClick={() => setWelcome(false)}>{t('知道了', 'Got it')}</button>
      </div>
    </dialog>}
  </section>;
}
