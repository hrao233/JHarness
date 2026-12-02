import React, { useEffect, useRef, useState } from 'react';
import { X } from 'lucide-react';
import { effortLabel, effortLabels } from './Composer.jsx';

function modelForm(value, defaultModelId) {
  return { id: value?.id || '', provider: value?.provider || 'deepseek', baseUrl: value?.baseUrl || '',
    model: value?.model || 'deepseek-flash', key: '', makeDefault: !defaultModelId || value?.id === defaultModelId,
    fastTier: value?.fastTier ?? '', efforts: value?.efforts
      || ['minimal', 'low', 'medium', 'high', 'xhigh'] };
}

export function SettingsDialog({ api, t, errorText, appearance, onAppearance, initialTab, models, defaultModelId,
    auxModelId, selectedId, close, onSave, limit, onLimit, onSkillsChanged }) {
  const [tab, setTab] = useState(initialTab);
  const [appearanceBusy, setAppearanceBusy] = useState(false);
  const [appearanceError, setAppearanceError] = useState('');
  const [skillBusy, setSkillBusy] = useState(false);
  const [skillNotice, setSkillNotice] = useState('');

  async function saveAppearance(field, value) {
    setAppearanceBusy(true);
    setAppearanceError('');
    try { onAppearance(await api.setAppearance({ ...appearance, [field]: value })); }
    catch (error) { setAppearanceError(errorText(error)); }
    finally { setAppearanceBusy(false); }
  }

  async function openResources(kind) {
    setAppearanceError('');
    try { await api.openGlobalResources(kind); }
    catch (error) { setAppearanceError(errorText(error)); }
  }

  async function importSkill(mode) {
    setSkillBusy(true);
    setAppearanceError('');
    setSkillNotice('');
    try {
      const imported = await api.importSkill(mode);
      if (imported?.skills?.length) {
        const names = imported.skills.map(item => item.name).join('、');
        const overrides = imported.skills.some(item => item.overridesBuiltin);
        setSkillNotice(t(
          `已导入技能：${names}（可在对话中输入 /${imported.skills[0].name} 使用${overrides ? '；同名项已优先覆盖内置版本' : ''}）`,
          `Imported: ${names} (type /${imported.skills[0].name} in chat${overrides ? '; overrides built-in skill' : ''})`
        ));
        onSkillsChanged?.();
      }
    } catch (error) {
      setAppearanceError(errorText(error));
    } finally {
      setSkillBusy(false);
    }
  }

  const [limitValue, setLimitValue] = useState(String(limit));
  async function saveLimit() {
    try {
      const state = await api.setSubagentLimit(Number(limitValue));
      onLimit(state);
      setLimitValue(String(state.subagentLimit));
    } catch (error) { setFailed(true); setStatus(errorText(error)); }
  }
  const [auxId, setAuxId] = useState(auxModelId || '');
  const [form, setForm] = useState(() => modelForm(models.find(value => value.id === selectedId), defaultModelId));
  const [status, setStatus] = useState('');
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const [testEffort, setTestEffort] = useState('');
  const [testFast, setTestFast] = useState(false);
  const panel = useRef(null);
  const compatible = form.provider === 'compatible';
  const levels = compatible ? form.efforts : ['none', 'low', 'high', 'max'];
  const selectedTestEffort = levels.includes(testEffort) ? testEffort : levels.includes('high') ? 'high' : levels[0];
  const value = models.find(item => item.id === form.id);
  const keepKey = value?.hasKey && value.provider === form.provider && (!compatible || value.baseUrl === form.baseUrl.trim());

  useEffect(() => { panel.current.showModal(); }, []);

  function edit(field, value) {
    setStatus('');
    setForm(previous => ({ ...previous, [field]: value }));
  }

  async function execute(save) {
    setBusy(true);
    setFailed(false);
    setStatus('');
    try {
      const next = await (save ? api.saveModel({ ...form, auxModelId: auxId }) : api.testModel({ ...form, testEffort: selectedTestEffort,
        testFast: compatible && !!form.fastTier && testFast }));
      if (save) {
        onSave(next);
        close();
      } else setStatus(t('连接成功 · ', 'Connected · ') + next.model);
    } catch (error) {
      setFailed(true);
      setStatus(errorText(error));
    } finally { setBusy(false); }
  }

  return <dialog ref={panel} className="dialog settings-dialog"
    onCancel={event => { event.preventDefault(); if (!busy && !appearanceBusy && !skillBusy) close(); }}>
    <div className="dialog-head"><h2>{t('设置', 'Settings')}</h2>
      <button aria-label={t('关闭', 'Close')} disabled={busy || appearanceBusy || skillBusy} onClick={close}><X size={18}/></button></div>
    <div className="view-switch settings-tabs" role="group" aria-label={t('设置分类', 'Settings sections')}>
      <button type="button" aria-pressed={tab === 'general'} disabled={busy}
        onClick={() => setTab('general')}>{t('通用', 'General')}</button>
      <button type="button" aria-pressed={tab === 'models'} disabled={appearanceBusy || skillBusy}
        onClick={() => setTab('models')}>{t('模型与子代理', 'Models and subagents')}</button>
    </div>
    {tab === 'general' && <>
      <label>{t('背景主题', 'Theme')}
        <select value={appearance.theme} disabled={appearanceBusy} onChange={event => saveAppearance('theme', event.target.value)}>
          <option value="light">{t('浅色', 'Light')}</option>
          <option value="dark">{t('深色', 'Dark')}</option>
          <option value="system">{t('跟随系统', 'System')}</option>
        </select>
      </label>
      <label>{t('界面语言', 'Interface language')}
        <select value={appearance.language} disabled={appearanceBusy}
          onChange={event => saveAppearance('language', event.target.value)}>
          <option value="zh-CN">简体中文</option>
          <option value="en">English</option>
        </select>
      </label>
      <div className="settings-resources">
        <button type="button" className="primary" disabled={skillBusy} onClick={() => importSkill('zip')}>{t('导入技能 (ZIP)', 'Import skill (ZIP)')}</button>
        <button type="button" className="secondary" disabled={skillBusy} onClick={() => importSkill('folder')}>{t('导入技能 (文件夹)', 'Import skill (folder)')}</button>
        <button type="button" className="secondary" disabled={skillBusy} onClick={() => openResources('skills')}>{t('打开我的技能文件夹', 'Open my skills folder')}</button>
        <button type="button" className="secondary" disabled={skillBusy} onClick={() => openResources('plugins')}>{t('打开我的插件文件夹', 'Open my plugins folder')}</button>
      </div>
      <p className="muted">{t('PDF、Word、PPT、Excel 基础技能随程序提供。可直接导入下载的 ZIP 或技能文件夹，供所有项目使用；更新程序不会覆盖。工具插件在「Skills 与插件」中安装。',
        'PDF, Word, PowerPoint, and Excel skills are included. Import downloaded ZIPs or skill folders for all projects; app updates preserve them. Install tool plugins in Skills and plugins.')}</p>
      {skillNotice && <p className="success-text" role="status">{skillNotice}</p>}
      {appearanceError && <p className="error-text" role="alert">{appearanceError}</p>}
    </>}
    {tab === 'models' && <>
    <div><label>{t('子代理并发上限（1–8）', 'Concurrent subagents (1–8)')}
      <input type="number" min="1" max="8" value={limitValue} onChange={event => setLimitValue(event.target.value)}/>
    </label><button type="button" className="secondary" onClick={saveLimit}>{t('保存并发上限', "Save limit")}</button></div>
    <form onSubmit={event => { event.preventDefault(); void execute(true); }}>
      {!!models.length && <label>{t('配置', "Profile")}<select value={form.id} disabled={busy} onChange={event => {
        const id = event.target.value;
        setStatus('');
        setTestEffort('');
        setTestFast(false);
        setForm(modelForm(models.find(item => item.id === id), defaultModelId));
      }}><option value="">{t('添加模型', "Add model")}</option>{models.map(item =>
        <option value={item.id} key={item.id}>{item.model} · {item.provider === 'deepseek' ? t('DeepSeek 官方', "DeepSeek official") : item.baseUrl}</option>)}
      </select></label>}
      {!!models.length && <label>{t('辅助模型（记忆整理、上下文压缩、自动审查与提交说明）', "Auxiliary model (memory, context, reviews, and commit messages)")}<select
        value={auxId} disabled={busy} onChange={event => setAuxId(event.target.value)}>
        <option value="">{t('沿用当前模型策略', "Use current model")}</option>
        {models.map(item => <option key={item.id} value={item.id}>{item.model} · {item.baseUrl}</option>)}
      </select></label>}
      <label>{t('服务商', "Provider")}<select name="provider" value={form.provider} disabled={busy} onChange={event => {
        const provider = event.target.value;
        setStatus('');
        setTestEffort('');
        setTestFast(false);
        setForm(previous => ({ ...previous, provider, key: '', baseUrl: value?.provider === provider ? value.baseUrl : '',
          model: value?.provider === provider ? value.model : provider === 'deepseek' ? 'deepseek-flash' : '' }));
      }}><option value="deepseek">{t('DeepSeek 官方', "DeepSeek official")}</option><option value="compatible">{t('OpenAI 兼容接口', "OpenAI-compatible API")}</option></select></label>
      {compatible ? <>
        <label>Base URL<input required type="url" placeholder="https://api.example.com/v1" value={form.baseUrl}
          onChange={event => edit('baseUrl', event.target.value)}/></label>
        <label>{t('模型 ID', "Model ID")}<input required value={form.model} onChange={event => edit('model', event.target.value)}/></label>
        <label>{t('服务商快速档位', "Fast service tier")}<select value={form.fastTier} onChange={event => {
          edit('fastTier', event.target.value);
          setTestFast(false);
        }}>
          <option value="">{t('关闭', "Off")}</option><option value="fast">fast</option><option value="priority">priority</option>
        </select></label>
        <details className="effort-config"><summary>{t('配置服务商支持的推理强度', "Configure supported reasoning levels")}</summary>
          <div>{Object.entries(effortLabels).map(([id]) =>
            <label className="check-row" key={id}><input type="checkbox" checked={form.efforts.includes(id)}
              onChange={event => {
                edit('efforts', event.target.checked ? [...form.efforts, id] : form.efforts.filter(value => value !== id));
                if (testEffort === id) setTestEffort('');
              }}/>{effortLabel(t, id)}</label>)}</div>
        </details>
      </> : <label>{t('模型', "Model")}<select value={form.model} onChange={event => edit('model', event.target.value)}>
        <option value="deepseek-flash">DeepSeek Flash</option>
        <option value="deepseek-v4-pro">DeepSeek V4 Pro</option>
      </select></label>}
      <label>API Key<input type="password" autoComplete="off" required={!keepKey} value={form.key}
        placeholder={keepKey ? t('已保存，留空继续使用', "Leave blank to keep the saved key") : t('粘贴 API Key', "Paste API Key")} onChange={event => edit('key', event.target.value)}/></label>
      <label className="check-row"><input type="checkbox" checked={form.makeDefault}
        disabled={!defaultModelId || form.id === defaultModelId}
        onChange={event => edit('makeDefault', event.target.checked)}/>{t('设为默认模型', "Set as default model")}</label>
      <details className="effort-config"><summary>{t('连接测试选项', "Connection test options")}</summary>
        {!!levels.length && <label>{t('测试推理强度', "Test reasoning level")}<select value={selectedTestEffort} onChange={event => setTestEffort(event.target.value)}>
          {levels.map(level =>
            <option key={level} value={level}>{effortLabel(t, level)}</option>)}
        </select></label>}
        {compatible && form.fastTier && <label className="check-row"><input type="checkbox" checked={testFast}
          onChange={event => setTestFast(event.target.checked)}/>{t('测试快速档位', "Test fast service tier")}</label>}
      </details>
      {status && <p className={failed ? 'error-text' : 'success-text'} role="status">{status}</p>}
      <div className="dialog-actions">
        <button type="button" className="secondary" disabled={busy} onClick={() => execute(false)}>{t('测试连接', "Test connection")}</button>
        <button className="primary" disabled={busy}>{busy ? t('处理中…', "Working…") : t('保存', "Save")}</button>
      </div>
    </form>
    </>}
  </dialog>;
}
