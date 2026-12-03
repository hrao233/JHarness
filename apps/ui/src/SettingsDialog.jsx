import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Bot, Check, ChevronDown, ChevronRight, Copy, Cpu, Eye, EyeOff, FileArchive, FolderInput, FolderOpen,
  Keyboard, Minus, Pencil, Plus, RotateCcw, SlidersHorizontal, Sparkles, Trash2, X
} from 'lucide-react';
import { effortLabel, effortLabels } from './Composer.jsx';
import ChatGptPlanSettings from './ChatGptPlanSettings.jsx';
import { isChatGptPlan } from './model-connection.js';
import {
  DARK_THEME_PRESETS, DEFAULT_APPEARANCE, LIGHT_THEME_PRESETS,
  applyAppearanceToDocument, computePaletteColors, resolveEffectiveMode
} from './theme.js';

const PERMISSION_CHOICES = [
  { id: 'plan', label: ['规划模式', 'Plan'] },
  { id: 'ask', label: ['请求批准', 'Ask'] },
  { id: 'assist', label: ['帮我批准', 'Assist'] },
  { id: 'create', label: ['创造模式', 'Create'] },
  { id: 'full', label: ['完全访问权限', 'Full access'] }
];

const ALL_EFFORTS = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];

function modelForm(value, defaultModelId) {
  return {
    id: value?.id || '',
    provider: value?.provider || 'deepseek',
    baseUrl: value?.baseUrl || '',
    model: value?.model || 'deepseek-flash',
    key: '',
    makeDefault: !defaultModelId || value?.id === defaultModelId,
    fastTier: value?.fastTier ?? '',
    efforts: value?.efforts || ['minimal', 'low', 'medium', 'high', 'xhigh']
  };
}

function emptyPresetForm(source) {
  return {
    id: source?.builtin ? '' : (source?.id || ''),
    name: source ? (source.builtin ? `${source.name} 副本` : source.name) : '',
    description: source?.description || '',
    permission: source?.permission || 'assist',
    durable: source?.durable === true,
    modelId: source?.modelId || '',
    effort: source?.effort || '',
    instructions: source?.instructions || '',
    makeDefault: false
  };
}

function presetDisplayName(t, preset) {
  return preset.builtin && preset.enName ? t(preset.name, preset.enName) : preset.name;
}

function presetDisplayDesc(t, preset) {
  return preset.builtin && preset.enDescription ? t(preset.description, preset.enDescription) : (preset.description || '');
}

function permissionText(t, id) {
  const item = PERMISSION_CHOICES.find(entry => entry.id === id);
  return item ? t(...item.label) : id;
}

const modelOptionLabel = item => {
  const base = item.label || item.model;
  return isChatGptPlan(item) && item.accountLabel ? `${base} · ${item.accountLabel}` : base;
};

export default function SettingsDialog({
  api, t, errorText, appearance, onAppearance, initialTab, models, defaultModelId,
  auxModelId, selectedId, presets = [], defaultPresetId = 'builtin:standard',
  close, onSave, onState, limit, onLimit, onSkillsChanged, openAntigravity
}) {
  const initialSection = ['general', 'presets', 'models', 'agents', 'shortcuts'].includes(initialTab)
    ? initialTab : 'general';
  const [section, setSection] = useState(initialSection);
  const [busy, setBusy] = useState(false);

  // Appearance & color slider state (local draft for buttery-smooth dragging)
  const mergedAppearance = useMemo(() => ({
    ...DEFAULT_APPEARANCE,
    ...(appearance || {}),
    darkPalette: { ...DEFAULT_APPEARANCE.darkPalette, ...(appearance?.darkPalette || {}) },
    lightPalette: { ...DEFAULT_APPEARANCE.lightPalette, ...(appearance?.lightPalette || {}) }
  }), [appearance]);
  const [draftAppearance, setDraftAppearance] = useState(mergedAppearance);
  useEffect(() => { setDraftAppearance(mergedAppearance); }, [mergedAppearance]);

  const prefersDark = typeof window !== 'undefined' && window.matchMedia?.('(prefers-color-scheme: dark)').matches;
  const activeMode = resolveEffectiveMode(draftAppearance.theme, prefersDark);
  const [paletteMode, setPaletteMode] = useState(activeMode);
  useEffect(() => { setPaletteMode(activeMode); }, [activeMode]);

  const [showMoreFonts, setShowMoreFonts] = useState(false);
  const [fontDraft, setFontDraft] = useState(draftAppearance.fontFamily || '');
  const [codeFontDraft, setCodeFontDraft] = useState(draftAppearance.codeFontFamily || '');
  useEffect(() => {
    setFontDraft(draftAppearance.fontFamily || '');
    setCodeFontDraft(draftAppearance.codeFontFamily || '');
  }, [draftAppearance.fontFamily, draftAppearance.codeFontFamily]);

  const [appearanceError, setAppearanceError] = useState('');
  const [skillBusy, setSkillBusy] = useState(false);
  const [skillNotice, setSkillNotice] = useState('');
  const [importMenuOpen, setImportMenuOpen] = useState(false);
  const importMenuRef = useRef(null);
  const saveTimer = useRef(null);

  useEffect(() => {
    if (!importMenuOpen) return undefined;
    const dismiss = event => {
      if (!importMenuRef.current?.contains(event.target)) setImportMenuOpen(false);
    };
    const onKey = event => { if (event.key === 'Escape') setImportMenuOpen(false); };
    document.addEventListener('pointerdown', dismiss);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('pointerdown', dismiss);
      document.removeEventListener('keydown', onKey);
    };
  }, [importMenuOpen]);

  useEffect(() => () => { if (saveTimer.current) clearTimeout(saveTimer.current); }, []);

  async function commitAppearance(next) {
    setAppearanceError('');
    try {
      const saved = await api.setAppearance(next);
      onAppearance(saved);
    } catch (error) {
      setAppearanceError(errorText(error));
    }
  }

  function updateAppearanceField(patch, immediate = true) {
    const next = { ...draftAppearance, ...patch };
    setDraftAppearance(next);
    applyAppearanceToDocument(next, prefersDark);
    if (immediate) {
      if (saveTimer.current) clearTimeout(saveTimer.current);
      void commitAppearance(next);
    } else {
      if (saveTimer.current) clearTimeout(saveTimer.current);
      saveTimer.current = setTimeout(() => { void commitAppearance(next); }, 140);
    }
  }

  function updatePalette(mode, patch, immediate = false) {
    const key = mode === 'dark' ? 'darkPalette' : 'lightPalette';
    const nextPalette = { ...draftAppearance[key], ...patch };
    updateAppearanceField({ [key]: nextPalette }, immediate);
  }

  function selectPalettePreset(mode, presetId) {
    const list = mode === 'dark' ? DARK_THEME_PRESETS : LIGHT_THEME_PRESETS;
    const found = list.find(item => item.id === presetId);
    if (!found) return;
    updatePalette(mode, {
      preset: found.id,
      background: found.background,
      foreground: found.foreground,
      accent: found.accent
    }, true);
  }

  function resetPalette(mode) {
    const defaults = mode === 'dark' ? DEFAULT_APPEARANCE.darkPalette : DEFAULT_APPEARANCE.lightPalette;
    updatePalette(mode, { ...defaults }, true);
  }

  // Skills & subagents state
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

  const [limitValue, setLimitValue] = useState(Number(limit) || 4);
  useEffect(() => { setLimitValue(Number(limit) || 4); }, [limit]);
  async function stepLimit(next) {
    const clamped = Math.max(1, Math.min(8, next));
    setLimitValue(clamped);
    setAppearanceError('');
    try {
      const state = await api.setSubagentLimit(clamped);
      onLimit(state);
    } catch (error) {
      setAppearanceError(errorText(error));
    }
  }

  // Presets state
  const [editingPreset, setEditingPreset] = useState(null);
  const [presetBusy, setPresetBusy] = useState(false);
  const [presetError, setPresetError] = useState('');

  async function savePresetForm(event) {
    event.preventDefault();
    if (!editingPreset) return;
    setPresetBusy(true);
    setPresetError('');
    try {
      const { savedPresetId, ...state } = await api.savePreset(editingPreset);
      onState?.(state);
      setEditingPreset(null);
    } catch (error) {
      setPresetError(errorText(error));
    } finally {
      setPresetBusy(false);
    }
  }

  async function removePreset(id) {
    setPresetBusy(true);
    setPresetError('');
    try {
      const state = await api.deletePreset(id);
      onState?.(state);
      if (editingPreset?.id === id) setEditingPreset(null);
    } catch (error) {
      setPresetError(errorText(error));
    } finally {
      setPresetBusy(false);
    }
  }

  async function makeDefaultPreset(id) {
    setPresetBusy(true);
    setPresetError('');
    try {
      const state = await api.setDefaultPreset(id);
      onState?.(state);
    } catch (error) {
      setPresetError(errorText(error));
    } finally {
      setPresetBusy(false);
    }
  }

  // Models state
  const [editingModel, setEditingModel] = useState(() => !models.length);
  const [form, setForm] = useState(() => modelForm(models.find(value => value.id === selectedId && !isChatGptPlan(value)), defaultModelId));
  const [showKey, setShowKey] = useState(false);
  const [status, setStatus] = useState('');
  const [failed, setFailed] = useState(false);
  const [testEffort, setTestEffort] = useState('');
  const [testFast, setTestFast] = useState(false);
  const [auxBusy, setAuxBusy] = useState(false);

  const compatible = form.provider === 'compatible';
  const levels = compatible ? form.efforts : ['none', 'low', 'high', 'max'];
  const selectedTestEffort = levels.includes(testEffort) ? testEffort : levels.includes('high') ? 'high' : levels[0];
  const existingModel = models.find(item => item.id === form.id);
  const keepKey = existingModel?.hasKey && existingModel.provider === form.provider
    && (!compatible || existingModel.baseUrl === form.baseUrl.trim());

  const panel = useRef(null);
  useEffect(() => { panel.current.showModal(); }, []);

  function editModelField(field, value) {
    setStatus('');
    setForm(previous => ({ ...previous, [field]: value }));
  }

  function startAddModel() {
    setStatus('');
    setFailed(false);
    setShowKey(false);
    setTestEffort('');
    setTestFast(false);
    setForm(modelForm(null, defaultModelId));
    setEditingModel(true);
  }

  function startEditModel(item) {
    setStatus('');
    setFailed(false);
    setShowKey(false);
    setTestEffort('');
    setTestFast(false);
    setForm(modelForm(item, defaultModelId));
    setEditingModel(true);
  }

  async function executeModel(save) {
    setBusy(true);
    setFailed(false);
    setStatus('');
    try {
      const next = await (save
        ? api.saveModel({ ...form, auxModelId })
        : api.testModel({ ...form, testEffort: selectedTestEffort, testFast: compatible && !!form.fastTier && testFast }));
      if (save) {
        onSave(next);
        setEditingModel(false);
        setShowKey(false);
        setStatus(t('已保存模型配置', 'Model profile saved'));
      } else {
        setStatus(t('连接成功 · ', 'Connected · ') + next.model);
      }
    } catch (error) {
      setFailed(true);
      setStatus(errorText(error));
    } finally {
      setBusy(false);
    }
  }

  async function setModelDefault(id) {
    setBusy(true);
    setFailed(false);
    setStatus('');
    try {
      const state = await api.setDefaultModel(id);
      onState?.(state);
    } catch (error) {
      setFailed(true);
      setStatus(errorText(error));
    } finally {
      setBusy(false);
    }
  }

  async function removeModel(id) {
    setBusy(true);
    setFailed(false);
    setStatus('');
    try {
      const state = await api.deleteModel(id);
      onState?.(state);
      if (form.id === id) setEditingModel(!state.models.length);
    } catch (error) {
      setFailed(true);
      setStatus(errorText(error));
    } finally {
      setBusy(false);
    }
  }

  async function changeAuxModel(nextAuxId) {
    setAuxBusy(true);
    setFailed(false);
    setStatus('');
    try {
      const state = await api.setAuxModel(nextAuxId);
      onState?.(state);
    } catch (error) {
      setFailed(true);
      setStatus(errorText(error));
    } finally {
      setAuxBusy(false);
    }
  }

  // Navigation items
  const navItems = [
    {
      id: 'general',
      Icon: SlidersHorizontal,
      title: t('通用', 'General'),
      subtitle: t('主题配色、字体字号、语言与对话输入习惯', 'Theme colors, typography, language, and chat preferences')
    },
    {
      id: 'presets',
      Icon: Sparkles,
      title: t('预设', 'Presets'),
      subtitle: t('配置内置与自定义工作模式、默认权限及附加系统指令', 'Manage built-in and custom agent modes, permissions, and instructions')
    },
    {
      id: 'models',
      Icon: Cpu,
      title: t('模型', 'Models'),
      subtitle: t('管理服务商配置、API 密钥、推理档位与辅助模型', 'Configure providers, API keys, reasoning levels, and auxiliary model')
    },
    {
      id: 'agents',
      Icon: Bot,
      title: t('子代理与技能', 'Agents & Skills'),
      subtitle: t('调整子代理并发上限，导入个人技能与打开本地资源目录', 'Set subagent concurrency, import personal skills, and open folders')
    },
    {
      id: 'shortcuts',
      Icon: Keyboard,
      title: t('快捷键', 'Shortcuts'),
      subtitle: t('常用键盘快捷键速查', 'Keyboard shortcuts reference')
    }
  ];

  const activeNav = navItems.find(item => item.id === section) || navItems[0];

  // Color preview values for the currently edited paletteMode
  const editingPalette = paletteMode === 'dark' ? draftAppearance.darkPalette : draftAppearance.lightPalette;
  const previewColors = computePaletteColors(paletteMode, editingPalette);
  const themePresets = paletteMode === 'dark' ? DARK_THEME_PRESETS : LIGHT_THEME_PRESETS;
  const bgGradient = paletteMode === 'dark'
    ? 'linear-gradient(to right, #000000, #121213, #242426)'
    : 'linear-gradient(to right, #ffffff, #f3f3f5, #eceae4)';
  const fgGradient = paletteMode === 'dark'
    ? 'linear-gradient(to right, #b8bac0, #dfe1e5, #ffffff)'
    : 'linear-gradient(to right, #52555c, #2f3238, #111215)';
  const accentGradient = paletteMode === 'dark'
    ? 'linear-gradient(to right, hsl(0 78% 58%), hsl(45 78% 58%), hsl(90 78% 58%), hsl(150 78% 58%), hsl(200 78% 58%), hsl(235 78% 58%), hsl(280 78% 58%), hsl(325 78% 58%), hsl(360 78% 58%))'
    : 'linear-gradient(to right, hsl(0 72% 50%), hsl(45 72% 50%), hsl(90 72% 50%), hsl(150 72% 50%), hsl(200 72% 50%), hsl(235 72% 50%), hsl(280 72% 50%), hsl(325 72% 50%), hsl(360 72% 50%))';

  const builtinPresets = presets.filter(item => item.builtin);
  const userPresets = presets.filter(item => !item.builtin);

  const shortcutGroups = [
    {
      title: t('全局与界面', 'Window & Interface'),
      rows: [
        { label: t('打开或关闭设置', 'Open or close settings'), keys: ['Ctrl', ','] },
        { label: t('收起 / 展开左侧栏', 'Toggle sidebar'), keys: ['Ctrl', 'B'] },
        { label: t('增大正文字号', 'Increase font size'), keys: ['Ctrl', '+'] },
        { label: t('减小正文字号', 'Decrease font size'), keys: ['Ctrl', '-'] },
        { label: t('重置正文字号', 'Reset font size'), keys: ['Ctrl', '0'] }
      ]
    },
    {
      title: t('会话与输入', 'Chat & Composer'),
      rows: [
        { label: t('新建会话', 'New chat'), keys: ['Ctrl', 'N'] },
        { label: t('打开项目文件夹', 'Open project folder'), keys: ['Ctrl', 'O'] },
        { label: t('快速切换模型与推理强度', 'Model & reasoning menu'), keys: ['Ctrl', 'Shift', 'M'] },
        {
          label: t('发送消息', 'Send message'),
          keys: draftAppearance.sendKey === 'ctrl-enter' ? ['Ctrl', 'Enter'] : ['Enter']
        },
        {
          label: t('输入框换行', 'Insert newline'),
          keys: draftAppearance.sendKey === 'ctrl-enter' ? ['Enter'] : ['Shift', 'Enter']
        }
      ]
    }
  ];

  const isLocked = busy || skillBusy || presetBusy;

  return <dialog ref={panel} className="dialog settings-dialog"
    onCancel={event => { event.preventDefault(); if (!isLocked) close(); }}>
    <div className="settings-shell">
      <aside className="settings-sidebar" aria-label={t('设置分类', 'Settings sections')}>
        <div className="settings-nav-label">{t('设置', 'Settings')}</div>
        <nav className="settings-nav">
          {navItems.map(({ id, Icon, title }) => (
            <button type="button" key={id} className="settings-nav-item"
              aria-current={section === id ? 'page' : undefined}
              disabled={busy && section !== id}
              onClick={() => setSection(id)}>
              <Icon size={16}/><span>{title}</span>
            </button>
          ))}
        </nav>
        <div className="settings-nav-footer">
          <span>JHarness</span>
          <span>v0.3.1</span>
        </div>
      </aside>

      <div className="settings-main">
        <div className="settings-header">
          <div>
            <h2>{activeNav.title}</h2>
            <p>{activeNav.subtitle}</p>
          </div>
          <button type="button" className="settings-close" aria-label={t('关闭', 'Close')}
            disabled={isLocked} onClick={close}><X size={18}/></button>
        </div>

        <div className="settings-content">
          {section === 'general' && <>
            <section className="settings-section">
              <div className="settings-section-head">
                <h3>{t('外观模式', 'Theme Mode')}</h3>
              </div>
              <div className="theme-mode-grid" role="group" aria-label={t('外观模式', 'Theme mode')}>
                {[
                  { id: 'light', label: t('浅色', 'Light'), cls: 'preview-light' },
                  { id: 'dark', label: t('深色', 'Dark'), cls: 'preview-dark' },
                  { id: 'system', label: t('跟随系统', 'System'), cls: 'preview-system' }
                ].map(item => (
                  <button type="button" key={item.id} className="theme-mode-card"
                    aria-pressed={draftAppearance.theme === item.id}
                    onClick={() => updateAppearanceField({ theme: item.id }, true)}>
                    <div className={`theme-mode-preview ${item.cls}`}><span/><span/></div>
                    <strong>{item.label}</strong>
                  </button>
                ))}
              </div>
            </section>

            <section className="settings-section">
              <div className="settings-section-head">
                <h3>{t('配色微调', 'Theme Colors')}</h3>
              </div>
              <div className="settings-card">
                <div className="palette-card-head">
                  <div className="palette-card-head-left">
                    <div className="segmented-control" role="group" aria-label={t('选择调整的配色模式', 'Select palette to customize')}>
                      <button type="button" aria-pressed={paletteMode === 'dark'}
                        onClick={() => setPaletteMode('dark')}>{t('深色配色', 'Dark Theme')}</button>
                      <button type="button" aria-pressed={paletteMode === 'light'}
                        onClick={() => setPaletteMode('light')}>{t('浅色配色', 'Light Theme')}</button>
                    </div>
                  </div>
                  <button type="button" className="palette-reset-btn" onClick={() => resetPalette(paletteMode)}>
                    <RotateCcw size={12}/>{t('恢复默认', 'Reset')}
                  </button>
                </div>

                <div className="settings-row">
                  <div className="settings-row-copy">
                    <strong>{t('风格预设', 'Preset')}</strong>
                    <small>{t('快速切换内置配色，拖动下方滑块将自动切为自定义', 'Pick a built-in palette or drag sliders below to customize')}</small>
                  </div>
                  <div className="settings-row-control">
                    <select aria-label={t('风格预设', 'Theme preset')} value={editingPalette.preset}
                      onChange={event => selectPalettePreset(paletteMode, event.target.value)}>
                      {themePresets.map(item => (
                        <option key={item.id} value={item.id}>{t(...item.label)}</option>
                      ))}
                      {editingPalette.preset === 'custom' && <option value="custom">{t('自定义', 'Custom')}</option>}
                    </select>
                  </div>
                </div>

                <div className="settings-row">
                  <div className="settings-row-copy">
                    <strong>{t('背景色', 'Background')}</strong>
                    <small>{paletteMode === 'dark'
                      ? t('向左偏向纯黑，向右更柔和', 'Pure black on the left, softer dark gray on the right')
                      : t('向左为纯净白，向右更柔和护眼', 'Pure white on the left, softer off-white on the right')}</small>
                  </div>
                  <div className="settings-row-control">
                    <div className="color-slider-wrap">
                      <input type="range" className="color-slider" min="0" max="100" step="1"
                        aria-label={t('背景色深浅', 'Background lightness')}
                        value={editingPalette.background}
                        style={{ background: bgGradient, '--thumb-color': previewColors.canvas }}
                        onChange={event => updatePalette(paletteMode, {
                          preset: 'custom', background: Number(event.target.value)
                        }, false)}/>
                      <span className="color-swatch-dot" style={{ background: previewColors.canvas }} aria-hidden="true"/>
                    </div>
                  </div>
                </div>

                <div className="settings-row">
                  <div className="settings-row-copy">
                    <strong>{t('文字颜色', 'Foreground')}</strong>
                    <small>{t('调节界面与对话正文的柔和度与清晰度', 'Adjust text contrast and readability')}</small>
                  </div>
                  <div className="settings-row-control">
                    <div className="color-slider-wrap">
                      <input type="range" className="color-slider" min="0" max="100" step="1"
                        aria-label={t('文字颜色柔和度', 'Foreground contrast')}
                        value={editingPalette.foreground}
                        style={{ background: fgGradient, '--thumb-color': previewColors.text }}
                        onChange={event => updatePalette(paletteMode, {
                          preset: 'custom', foreground: Number(event.target.value)
                        }, false)}/>
                      <span className="color-swatch-aa"
                        style={{ background: previewColors.canvas, color: previewColors.text }}
                        aria-hidden="true">Aa</span>
                    </div>
                  </div>
                </div>

                <div className="settings-row">
                  <div className="settings-row-copy">
                    <strong>{t('强调色', 'Accent')}</strong>
                    <small>{t('用于主要按钮、选中态与焦点高亮', 'Used for primary buttons, active states, and focus rings')}</small>
                  </div>
                  <div className="settings-row-control">
                    <div className="color-slider-wrap">
                      <input type="range" className="color-slider" min="0" max="360" step="1"
                        aria-label={t('强调色色相', 'Accent color hue')}
                        value={editingPalette.accent}
                        style={{ background: accentGradient, '--thumb-color': previewColors.accent }}
                        onChange={event => updatePalette(paletteMode, {
                          preset: 'custom', accent: Number(event.target.value)
                        }, false)}/>
                      <span className="color-swatch-dot" style={{ background: previewColors.accent }} aria-hidden="true"/>
                    </div>
                  </div>
                </div>
              </div>
            </section>

            <section className="settings-section">
              <div className="settings-section-head">
                <h3>{t('字体与字号', 'Typography')}</h3>
              </div>
              <div className="settings-card">
                <div className="settings-row">
                  <div className="settings-row-copy">
                    <strong>{t('正文字号', 'Font size')}</strong>
                    <small>{t('调整对话正文、气泡与界面文字大小（支持 Ctrl + / -）', 'Adjust chat and interface text size (Ctrl + / -)')}</small>
                  </div>
                  <div className="settings-row-control">
                    <div className="stepper-control">
                      <button type="button" aria-label={t('减小正文字号', 'Decrease font size')}
                        disabled={draftAppearance.fontSize <= 12}
                        onClick={() => updateAppearanceField({ fontSize: draftAppearance.fontSize - 1 }, true)}>
                        <Minus size={14}/>
                      </button>
                      <span>{draftAppearance.fontSize} px</span>
                      <button type="button" aria-label={t('增大正文字号', 'Increase font size')}
                        disabled={draftAppearance.fontSize >= 20}
                        onClick={() => updateAppearanceField({ fontSize: draftAppearance.fontSize + 1 }, true)}>
                        <Plus size={14}/>
                      </button>
                    </div>
                  </div>
                </div>

                <button type="button" className="settings-fold-trigger" aria-expanded={showMoreFonts}
                  onClick={() => setShowMoreFonts(value => !value)}>
                  <span>{t('更多字体设置', 'More font settings')}</span>
                  {showMoreFonts ? <ChevronDown size={15}/> : <ChevronRight size={15}/>}
                </button>

                {showMoreFonts && <div className="settings-fold-body">
                  <div className="settings-row">
                    <div className="settings-row-copy">
                      <strong>{t('代码字号', 'Code font size')}</strong>
                      <small>{t('用于代码块与行内代码', 'Applies to code blocks and inline code')}</small>
                    </div>
                    <div className="settings-row-control">
                      <div className="stepper-control">
                        <button type="button" aria-label={t('减小代码字号', 'Decrease code font size')}
                          disabled={draftAppearance.codeFontSize <= 10}
                          onClick={() => updateAppearanceField({ codeFontSize: draftAppearance.codeFontSize - 1 }, true)}>
                          <Minus size={14}/>
                        </button>
                        <span>{draftAppearance.codeFontSize} px</span>
                        <button type="button" aria-label={t('增大代码字号', 'Increase code font size')}
                          disabled={draftAppearance.codeFontSize >= 16}
                          onClick={() => updateAppearanceField({ codeFontSize: draftAppearance.codeFontSize + 1 }, true)}>
                          <Plus size={14}/>
                        </button>
                      </div>
                    </div>
                  </div>

                  <div className="settings-row">
                    <div className="settings-row-copy">
                      <strong>{t('正文字体', 'Interface font')}</strong>
                      <small>{t('输入本机字体名（逗号分隔），留空恢复默认', 'Comma-separated font names; leave blank for default')}</small>
                    </div>
                    <div className="settings-row-control">
                      <input type="text" value={fontDraft} placeholder={t('系统默认字体', 'System default')}
                        aria-label={t('正文字体', 'Interface font')}
                        onChange={event => setFontDraft(event.target.value)}
                        onBlur={() => updateAppearanceField({ fontFamily: fontDraft }, true)}
                        onKeyDown={event => {
                          if (event.key === 'Enter') {
                            event.preventDefault();
                            updateAppearanceField({ fontFamily: fontDraft }, true);
                          }
                        }}/>
                    </div>
                  </div>

                  <div className="settings-row">
                    <div className="settings-row-copy">
                      <strong>{t('等宽代码字体', 'Code font')}</strong>
                      <small>{t('用于代码块与终端输出，留空恢复默认', 'Used for code blocks and output; leave blank for default')}</small>
                    </div>
                    <div className="settings-row-control">
                      <input type="text" value={codeFontDraft} placeholder={t('默认等宽字体', 'Default monospace')}
                        aria-label={t('等宽代码字体', 'Code font')}
                        onChange={event => setCodeFontDraft(event.target.value)}
                        onBlur={() => updateAppearanceField({ codeFontFamily: codeFontDraft }, true)}
                        onKeyDown={event => {
                          if (event.key === 'Enter') {
                            event.preventDefault();
                            updateAppearanceField({ codeFontFamily: codeFontDraft }, true);
                          }
                        }}/>
                    </div>
                  </div>
                </div>}
              </div>
            </section>

            <section className="settings-section">
              <div className="settings-section-head">
                <h3>{t('语言与输入交互', 'Language & Input')}</h3>
              </div>
              <div className="settings-card">
                <div className="settings-row">
                  <div className="settings-row-copy">
                    <strong>{t('界面语言', 'Interface language')}</strong>
                    <small>{t('切换菜单与界面文案显示语言', 'Choose the display language for menus and labels')}</small>
                  </div>
                  <div className="settings-row-control">
                    <select aria-label={t('界面语言', 'Interface language')} value={draftAppearance.language}
                      onChange={event => updateAppearanceField({ language: event.target.value }, true)}>
                      <option value="zh-CN">简体中文</option>
                      <option value="en">English</option>
                    </select>
                  </div>
                </div>

                <div className="settings-row">
                  <div className="settings-row-copy">
                    <strong>{t('发送消息快捷键', 'Send message')}</strong>
                    <small>{t('选择在输入框中直接发送消息的按键方式', 'Choose which key sends a message in the chat composer')}</small>
                  </div>
                  <div className="settings-row-control">
                    <div className="segmented-control" role="group" aria-label={t('发送消息快捷键', 'Send message shortcut')}>
                      <button type="button" aria-pressed={draftAppearance.sendKey === 'enter'}
                        onClick={() => updateAppearanceField({ sendKey: 'enter' }, true)}>Enter</button>
                      <button type="button" aria-pressed={draftAppearance.sendKey === 'ctrl-enter'}
                        onClick={() => updateAppearanceField({ sendKey: 'ctrl-enter' }, true)}>Ctrl+Enter</button>
                    </div>
                  </div>
                </div>

                <div className="settings-row">
                  <div className="settings-row-copy">
                    <strong>{t('任务运行中的发送行为', 'Queued messages')}</strong>
                    <small>{t('助手正在执行时，按发送键是立即补充当前轮次还是排入后续任务（需开启可续跑）', 'When a run is active, steer immediately or queue as a follow-up (requires resumable mode)')}</small>
                  </div>
                  <div className="settings-row-control">
                    <div className="segmented-control" role="group" aria-label={t('运行中发送行为', 'Queued message behavior')}>
                      <button type="button" aria-pressed={draftAppearance.busyBehavior === 'steer'}
                        onClick={() => updateAppearanceField({ busyBehavior: 'steer' }, true)}>{t('立即补充', 'Send Immediately')}</button>
                      <button type="button" aria-pressed={draftAppearance.busyBehavior === 'queue'}
                        onClick={() => updateAppearanceField({ busyBehavior: 'queue' }, true)}>{t('排队任务', 'Queue')}</button>
                    </div>
                  </div>
                </div>

                <div className="settings-row">
                  <div className="settings-row-copy">
                    <strong>{t('网页链接打开方式', 'Web links')}</strong>
                    <small>{t('点击对话中的网页链接时默认打开的位置', 'Choose where HTTP/HTTPS links open when clicked in chat')}</small>
                  </div>
                  <div className="settings-row-control">
                    <div className="segmented-control" role="group" aria-label={t('网页链接打开方式', 'Link open target')}>
                      <button type="button" aria-pressed={draftAppearance.linkTarget === 'browser'}
                        onClick={() => updateAppearanceField({ linkTarget: 'browser' }, true)}>{t('应用内浏览器', 'In-app browser')}</button>
                      <button type="button" aria-pressed={draftAppearance.linkTarget === 'external'}
                        onClick={() => updateAppearanceField({ linkTarget: 'external' }, true)}>{t('系统默认浏览器', 'Default browser')}</button>
                    </div>
                  </div>
                </div>
              </div>
            </section>
            {appearanceError && <p className="error-text" role="alert">{appearanceError}</p>}
          </>}

          {section === 'presets' && <>
            <section className="settings-section">
              <div className="settings-section-head">
                <div>
                  <h3>{t('自定义预设', 'Custom Presets')}</h3>
                  <p className="settings-section-desc">{t('组合权限、模型、推理强度与附加系统指令，在新建会话或输入栏中一键切换', 'Combine permissions, model, reasoning effort, and custom system instructions.')}</p>
                </div>
                {!editingPreset && <button type="button" className="secondary" disabled={presetBusy}
                  onClick={() => { setPresetError(''); setEditingPreset(emptyPresetForm()); }}>
                  <Plus size={15}/>{t('新建预设', 'New preset')}
                </button>}
              </div>

              {editingPreset && <div className="settings-card">
                <form className="preset-editor" onSubmit={savePresetForm}>
                  <div className="preset-editor-grid">
                    <label>{t('预设名称', 'Preset name')}
                      <input required maxLength={48} value={editingPreset.name}
                        placeholder={t('例如：代码审查 / 深度重构', 'e.g. Code Review / Deep Refactor')}
                        onChange={event => setEditingPreset(prev => ({ ...prev, name: event.target.value }))}/>
                    </label>
                    <label>{t('权限模式', 'Permission mode')}
                      <select value={editingPreset.permission}
                        onChange={event => setEditingPreset(prev => ({ ...prev, permission: event.target.value }))}>
                        {PERMISSION_CHOICES.map(item => (
                          <option key={item.id} value={item.id}>{t(...item.label)}</option>
                        ))}
                      </select>
                    </label>
                    <label>{t('绑定模型', 'Model')}
                      <select value={editingPreset.modelId}
                        onChange={event => setEditingPreset(prev => ({ ...prev, modelId: event.target.value }))}>
                        <option value="">{t('跟随全局默认模型', 'Follow default model')}</option>
                        {models.map(item => (
                          <option key={item.id} value={item.id}>{modelOptionLabel(item)}</option>
                        ))}
                      </select>
                    </label>
                    <label>{t('默认推理强度', 'Reasoning level')}
                      <select value={editingPreset.effort}
                        onChange={event => setEditingPreset(prev => ({ ...prev, effort: event.target.value }))}>
                        <option value="">{t('沿用模型默认', 'Use model default')}</option>
                        {ALL_EFFORTS.map(id => (
                          <option key={id} value={id}>{effortLabel(t, id)}</option>
                        ))}
                      </select>
                    </label>
                  </div>
                  <label>{t('简短描述（可选）', 'Description (optional)')}
                    <input maxLength={200} value={editingPreset.description}
                      placeholder={t('说明此预设的适用场景', 'Describe when to use this preset')}
                      onChange={event => setEditingPreset(prev => ({ ...prev, description: event.target.value }))}/>
                  </label>
                  <label>{t('附加系统指令（可选）', 'Additional system instructions (optional)')}
                    <textarea maxLength={4000} value={editingPreset.instructions}
                      placeholder={t('例如：优先给出最小改动方案，每次修改代码后自动运行测试并总结变更要点。', 'e.g. Prefer minimal edits, run tests after changes, and summarize key diffs.')}
                      onChange={event => setEditingPreset(prev => ({ ...prev, instructions: event.target.value }))}/>
                  </label>
                  <div className="preset-editor-grid">
                    <label className="check-row">
                      <input type="checkbox" checked={editingPreset.durable}
                        onChange={event => setEditingPreset(prev => ({ ...prev, durable: event.target.checked }))}/>
                      {t('默认开启可续跑与排队', 'Enable resumable runs by default')}
                    </label>
                    <label className="check-row">
                      <input type="checkbox" checked={editingPreset.makeDefault}
                        onChange={event => setEditingPreset(prev => ({ ...prev, makeDefault: event.target.checked }))}/>
                      {t('保存后设为新会话默认', 'Set as default for new chats')}
                    </label>
                  </div>
                  {presetError && <p className="error-text" role="alert">{presetError}</p>}
                  <div className="dialog-actions">
                    <button type="button" className="secondary" disabled={presetBusy}
                      onClick={() => { setEditingPreset(null); setPresetError(''); }}>{t('取消', 'Cancel')}</button>
                    <button type="submit" className="primary" disabled={presetBusy}>
                      {presetBusy ? t('保存中…', 'Saving…') : t('保存预设', 'Save preset')}
                    </button>
                  </div>
                </form>
              </div>}

              {userPresets.length > 0 ? <div className="preset-grid">
                {userPresets.map(preset => {
                  const isDefault = defaultPresetId === preset.id;
                  const boundModel = models.find(item => item.id === preset.modelId);
                  return <div key={preset.id} className={'preset-card' + (isDefault ? ' is-default' : '')}>
                    <div className="preset-card-head">
                      <strong>{presetDisplayName(t, preset)}</strong>
                      {isDefault && <span className="preset-badge">{t('默认', 'Default')}</span>}
                    </div>
                    <p className="preset-card-desc">
                      {presetDisplayDesc(t, preset) || t('未填写描述', 'No description')}
                    </p>
                    <div className="preset-tags">
                      <span className="preset-tag">{permissionText(t, preset.permission)}</span>
                      {preset.durable && <span className="preset-tag">{t('可续跑', 'Resumable')}</span>}
                      {boundModel && <span className="preset-tag">{boundModel.model}</span>}
                      {preset.effort && <span className="preset-tag">{t('推理：', 'Effort: ')}{effortLabel(t, preset.effort)}</span>}
                      {preset.instructions && <span className="preset-tag">{t('含系统指令', 'Custom instructions')}</span>}
                    </div>
                    <div className="preset-card-actions">
                      {!isDefault && <button type="button" className="secondary" disabled={presetBusy}
                        onClick={() => makeDefaultPreset(preset.id)}><Check size={13}/>{t('设为默认', 'Set default')}</button>}
                      <button type="button" className="secondary" disabled={presetBusy}
                        onClick={() => { setPresetError(''); setEditingPreset({ ...preset, makeDefault: isDefault }); }}>
                        <Pencil size={13}/>{t('编辑', 'Edit')}
                      </button>
                      <button type="button" className="secondary" disabled={presetBusy}
                        onClick={() => {
                          setPresetError('');
                          setEditingPreset({ ...preset, id: '', name: `${preset.name} 副本`, makeDefault: false });
                        }}>
                        <Copy size={13}/>{t('复制', 'Duplicate')}
                      </button>
                      <button type="button" className="secondary" disabled={presetBusy}
                        aria-label={t('删除预设 ', 'Delete preset ') + preset.name}
                        onClick={() => removePreset(preset.id)}><Trash2 size={13}/></button>
                    </div>
                  </div>;
                })}
              </div> : !editingPreset && <div className="settings-card">
                <div className="settings-row">
                  <div className="settings-row-copy">
                    <strong>{t('还没有自定义预设', 'No custom presets yet')}</strong>
                    <small>{t('可以点击右上角「新建预设」，或从下方内置预设复制修改', 'Click "New preset" above or duplicate a built-in preset below')}</small>
                  </div>
                </div>
              </div>}
            </section>

            <section className="settings-section">
              <div className="settings-section-head">
                <h3>{t('内置预设', 'Built-in Presets')}</h3>
              </div>
              <div className="preset-grid">
                {builtinPresets.map(preset => {
                  const isDefault = defaultPresetId === preset.id;
                  return <div key={preset.id} className={'preset-card' + (isDefault ? ' is-default' : '')}>
                    <div className="preset-card-head">
                      <strong>{presetDisplayName(t, preset)}</strong>
                      {isDefault && <span className="preset-badge">{t('默认', 'Default')}</span>}
                    </div>
                    <p className="preset-card-desc">{presetDisplayDesc(t, preset)}</p>
                    <div className="preset-tags">
                      <span className="preset-tag">{permissionText(t, preset.permission)}</span>
                      {preset.durable && <span className="preset-tag">{t('可续跑', 'Resumable')}</span>}
                      {preset.effort && <span className="preset-tag">{t('推理：', 'Effort: ')}{effortLabel(t, preset.effort)}</span>}
                    </div>
                    <div className="preset-card-actions">
                      {!isDefault && <button type="button" className="secondary" disabled={presetBusy}
                        onClick={() => makeDefaultPreset(preset.id)}><Check size={13}/>{t('设为默认', 'Set default')}</button>}
                      <button type="button" className="secondary" disabled={presetBusy}
                        onClick={() => { setPresetError(''); setEditingPreset(emptyPresetForm(preset)); }}>
                        <Copy size={13}/>{t('复制为自定义', 'Duplicate')}
                      </button>
                    </div>
                  </div>;
                })}
              </div>
              {presetError && !editingPreset && <p className="error-text" role="alert">{presetError}</p>}
            </section>
          </>}

          {section === 'models' && <>
            <section className="settings-section">
              <div className="settings-section-head">
                <h3>{t('已配置模型', 'Configured Models')}</h3>
                <button type="button" className="secondary" disabled={busy} onClick={startAddModel}>
                  <Plus size={15}/>{t('添加模型', 'Add model')}
                </button>
              </div>
              {models.length > 0 && <div className="settings-card">
                {models.map(item => {
                  const isDefault = item.id === defaultModelId;
                  const chatGpt = isChatGptPlan(item);
                  return <div key={item.id} className="model-row">
                    <div className="model-row-info">
                      <div className="model-row-title">
                        <strong>{item.label || item.model}</strong>
                        {isDefault && <span className="preset-badge">{t('默认', 'Default')}</span>}
                        {chatGpt && !item.connected && <span className="preset-tag">{t('需重新登录', 'Sign-in needed')}</span>}
                        {!chatGpt && !item.hasKey && <span className="preset-tag">{t('未设置 Key', 'Missing key')}</span>}
                      </div>
                      <small>{chatGpt ? [t('ChatGPT 套餐', 'ChatGPT plan'), item.accountLabel].filter(Boolean).join(' · ')
                        : item.provider === 'deepseek' ? t('DeepSeek 官方', 'DeepSeek official') : item.baseUrl}</small>
                    </div>
                    <div className="model-row-actions">
                      {!isDefault && <button type="button" className="secondary" disabled={busy}
                        onClick={() => setModelDefault(item.id)}>{t('设为默认', 'Set default')}</button>}
                      {!chatGpt && <button type="button" className="secondary" disabled={busy}
                        onClick={() => startEditModel(item)}><Pencil size={13}/>{t('编辑', 'Edit')}</button>}
                      <button type="button" className="secondary" disabled={busy}
                        aria-label={t('删除模型 ', 'Delete model ') + item.model}
                        onClick={() => removeModel(item.id)}><Trash2 size={13}/></button>
                    </div>
                  </div>;
                })}
              </div>}
            </section>

            {api.chatGptAccounts && <ChatGptPlanSettings api={api} t={t} errorText={errorText}
              onState={onState} onSave={next => { onSave(next); setEditingModel(false); }}/>}
            {api.antigravityOpen && <section className="settings-section">
              <div className="settings-section-head">
                <h3>{t('Gemini · Google Antigravity', 'Gemini · Google Antigravity')}</h3>
                <button type="button" className="secondary" disabled={!openAntigravity}
                  onClick={openAntigravity}>{t('管理 Google 登录', 'Manage Google sign-in')}</button>
              </div>
              <p className="settings-section-desc">{t('从新会话的输入区选择 Google Antigravity，然后直接发送消息。', 'Select Google Antigravity in a new chat and send a message from the composer.')}</p>
            </section>}

            {editingModel && <section className="settings-section">
              <div className="settings-section-head">
                <h3>{form.id ? t('编辑模型配置', 'Edit Model Profile') : t('添加新模型', 'Add Model Profile')}</h3>
              </div>
              <div className="settings-card">
                <form className="model-editor-form" onSubmit={event => { event.preventDefault(); void executeModel(true); }}>
                  <label>{t('服务商', 'Provider')}
                    <select name="provider" value={form.provider} disabled={busy} onChange={event => {
                      const provider = event.target.value;
                      setStatus('');
                      setTestEffort('');
                      setTestFast(false);
                      setForm(previous => ({
                        ...previous,
                        provider,
                        key: '',
                        baseUrl: existingModel?.provider === provider ? existingModel.baseUrl : '',
                        model: existingModel?.provider === provider ? existingModel.model : provider === 'deepseek' ? 'deepseek-flash' : ''
                      }));
                    }}>
                      <option value="deepseek">{t('DeepSeek 官方', 'DeepSeek official')}</option>
                      <option value="compatible">{t('OpenAI 兼容接口', 'OpenAI-compatible API')}</option>
                    </select>
                  </label>
                  {compatible ? <>
                    <label>Base URL
                      <input required type="url" placeholder="https://api.example.com/v1" value={form.baseUrl}
                        onChange={event => editModelField('baseUrl', event.target.value)}/>
                    </label>
                    <label>{t('模型 ID', 'Model ID')}
                      <input required value={form.model} onChange={event => editModelField('model', event.target.value)}/>
                    </label>
                    <label>{t('服务商快速档位', 'Fast service tier')}
                      <select value={form.fastTier} onChange={event => {
                        editModelField('fastTier', event.target.value);
                        setTestFast(false);
                      }}>
                        <option value="">{t('关闭', 'Off')}</option>
                        <option value="fast">fast</option>
                        <option value="priority">priority</option>
                      </select>
                    </label>
                    <details className="effort-config">
                      <summary>{t('配置服务商支持的推理强度', 'Configure supported reasoning levels')}</summary>
                      <div>{Object.entries(effortLabels).map(([id]) => (
                        <label className="check-row" key={id}>
                          <input type="checkbox" checked={form.efforts.includes(id)}
                            onChange={event => {
                              editModelField('efforts', event.target.checked
                                ? [...form.efforts, id] : form.efforts.filter(value => value !== id));
                              if (testEffort === id) setTestEffort('');
                            }}/>{effortLabel(t, id)}
                        </label>
                      ))}</div>
                    </details>
                  </> : <label>{t('模型', 'Model')}
                    <select value={form.model} onChange={event => editModelField('model', event.target.value)}>
                      <option value="deepseek-flash">DeepSeek Flash</option>
                      <option value="deepseek-v4-pro">DeepSeek V4 Pro</option>
                    </select>
                  </label>}

                  <label>API Key
                    <div className="secret-input-wrap">
                      <input type={showKey ? 'text' : 'password'} autoComplete="new-password" required={!keepKey}
                        value={form.key}
                        placeholder={keepKey ? t('已保存，留空继续使用', 'Leave blank to keep the saved key') : t('粘贴 API Key', 'Paste API Key')}
                        onChange={event => editModelField('key', event.target.value)}/>
                      {form.key && <button type="button" aria-label={showKey ? t('隐藏密钥', 'Hide key') : t('显示密钥', 'Show key')}
                        onClick={() => setShowKey(value => !value)}>
                        {showKey ? <EyeOff size={15}/> : <Eye size={15}/>}
                      </button>}
                    </div>
                  </label>

                  <label className="check-row">
                    <input type="checkbox" checked={form.makeDefault}
                      disabled={!defaultModelId || form.id === defaultModelId}
                      onChange={event => editModelField('makeDefault', event.target.checked)}/>
                    {t('设为默认模型', 'Set as default model')}
                  </label>

                  <details className="effort-config">
                    <summary>{t('连接测试选项', 'Connection test options')}</summary>
                    {!!levels.length && <label>{t('测试推理强度', 'Test reasoning level')}
                      <select value={selectedTestEffort} onChange={event => setTestEffort(event.target.value)}>
                        {levels.map(level => <option key={level} value={level}>{effortLabel(t, level)}</option>)}
                      </select>
                    </label>}
                    {compatible && form.fastTier && <label className="check-row">
                      <input type="checkbox" checked={testFast} onChange={event => setTestFast(event.target.checked)}/>
                      {t('测试快速档位', 'Test fast service tier')}
                    </label>}
                  </details>

                  <div className="dialog-actions">
                    {models.length > 0 && <button type="button" className="secondary" disabled={busy}
                      onClick={() => { setEditingModel(false); setStatus(''); }}>{t('取消', 'Cancel')}</button>}
                    <button type="button" className="secondary" disabled={busy} onClick={() => executeModel(false)}>
                      {t('测试连接', 'Test connection')}
                    </button>
                    <button type="submit" className="primary" disabled={busy}>
                      {busy ? t('处理中…', 'Working…') : t('保存', 'Save')}
                    </button>
                  </div>
                </form>
              </div>
            </section>}

            {status && <p className={failed ? 'error-text' : 'success-text'} role="status">{status}</p>}

            {models.length > 0 && <section className="settings-section">
              <div className="settings-section-head">
                <h3>{t('辅助模型', 'Auxiliary Model')}</h3>
              </div>
              <div className="settings-card">
                <div className="settings-row">
                  <div className="settings-row-copy">
                    <strong>{t('后台辅助模型', 'Background helper model')}</strong>
                    <small>{t('用于记忆整理、上下文压缩、自动审查与生成提交说明', 'Used for memory, context compaction, auto-reviews, and commit messages')}</small>
                  </div>
                  <div className="settings-row-control">
                    <select aria-label={t('辅助模型', 'Auxiliary model')} value={auxModelId || ''}
                      disabled={auxBusy || busy} onChange={event => changeAuxModel(event.target.value)}>
                      <option value="">{t('沿用当前模型策略', 'Use current model')}</option>
                      {models.map(item => (
                        <option key={item.id} value={item.id}>{modelOptionLabel(item)}</option>
                      ))}
                    </select>
                  </div>
                </div>
              </div>
            </section>}
          </>}

          {section === 'agents' && <>
            <section className="settings-section">
              <div className="settings-section-head">
                <h3>{t('子代理运行限制', 'Subagent Limits')}</h3>
              </div>
              <div className="settings-card">
                <div className="settings-row">
                  <div className="settings-row-copy">
                    <strong>{t('子代理并发上限', 'Concurrent subagents')}</strong>
                    <small>{t('同一时刻允许同时运行的子代理数量（1–8），修改后即时生效', 'Maximum number of concurrent subagents (1–8), saved automatically')}</small>
                  </div>
                  <div className="settings-row-control">
                    <div className="stepper-control">
                      <button type="button" aria-label={t('减少并发上限', 'Decrease limit')}
                        disabled={limitValue <= 1} onClick={() => stepLimit(limitValue - 1)}>
                        <Minus size={14}/>
                      </button>
                      <span>{limitValue}</span>
                      <button type="button" aria-label={t('增加并发上限', 'Increase limit')}
                        disabled={limitValue >= 8} onClick={() => stepLimit(limitValue + 1)}>
                        <Plus size={14}/>
                      </button>
                    </div>
                  </div>
                </div>
              </div>
            </section>

            <section className="settings-section">
              <div className="settings-section-head">
                <h3>{t('技能与本地资源', 'Skills & Local Resources')}</h3>
              </div>
              <div className="settings-card">
                <div className="settings-row">
                  <div className="settings-row-copy">
                    <strong>{t('导入个人技能', 'Import personal skills')}</strong>
                    <small>{t('从本地压缩包或目录导入技能，供所有项目使用', 'Import skills from a ZIP archive or folder for all projects')}</small>
                  </div>
                  <div className="settings-row-control">
                    <div className="import-menu-anchor" ref={importMenuRef}>
                      <button type="button" className="secondary" disabled={skillBusy}
                        aria-expanded={importMenuOpen} aria-haspopup="menu"
                        onClick={() => setImportMenuOpen(open => !open)}>
                        <FolderInput size={14}/>{t('导入技能', 'Import skill')}<ChevronDown size={13}/>
                      </button>
                      {importMenuOpen && <div className="settings-dropdown-menu" role="menu">
                        <button type="button" role="menuitem" className="menu-row"
                          onClick={() => { setImportMenuOpen(false); void importSkill('zip'); }}>
                          <FileArchive size={15}/><span>{t('从 ZIP 压缩包导入', 'Import from ZIP archive')}</span>
                        </button>
                        <button type="button" role="menuitem" className="menu-row"
                          onClick={() => { setImportMenuOpen(false); void importSkill('folder'); }}>
                          <FolderOpen size={15}/><span>{t('从技能文件夹导入', 'Import from folder')}</span>
                        </button>
                      </div>}
                    </div>
                  </div>
                </div>

                <div className="settings-row">
                  <div className="settings-row-copy">
                    <strong>{t('本地资源目录', 'Resource folders')}</strong>
                    <small>{t('在资源管理器中查看或手动管理技能与插件文件', 'Open your personal skills or plugins directory in File Explorer')}</small>
                  </div>
                  <div className="settings-row-control">
                    <button type="button" className="secondary" disabled={skillBusy} onClick={() => openResources('skills')}>
                      <FolderOpen size={14}/>{t('打开我的技能文件夹', 'Open skills folder')}
                    </button>
                    <button type="button" className="secondary" disabled={skillBusy} onClick={() => openResources('plugins')}>
                      <FolderOpen size={14}/>{t('打开我的插件文件夹', 'Open plugins folder')}
                    </button>
                  </div>
                </div>
              </div>
              {skillNotice && <p className="success-text" role="status">{skillNotice}</p>}
              {appearanceError && <p className="error-text" role="alert">{appearanceError}</p>}
            </section>
          </>}

          {section === 'shortcuts' && <>
            {shortcutGroups.map(group => (
              <section key={group.title} className="settings-section">
                <div className="settings-section-head">
                  <h3>{group.title}</h3>
                </div>
                <div className="settings-card">
                  {group.rows.map(row => (
                    <div key={row.label} className="shortcut-row">
                      <span>{row.label}</span>
                      <div className="shortcut-keys">
                        {row.keys.map((key, index) => (
                          <React.Fragment key={key + index}>
                            {index > 0 && <span className="muted">+</span>}
                            <kbd>{key}</kbd>
                          </React.Fragment>
                        ))}
                      </div>
                    </div>
                  ))}
                </div>
              </section>
            ))}
          </>}
        </div>
      </div>
    </div>
  </dialog>;
}
