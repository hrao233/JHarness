import React, { useEffect, useId, useRef, useState } from 'react';
import { chinese } from './locale.js';
import { chatGptUsageUrl, isAntigravity, isChatGptPlan } from './model-connection.js';
import { findMention, rankMentions } from './composer-mentions.js';
import { ArrowUp, Check, ChevronDown, ChevronRight, Compass, FileText, FolderOpen, Hand, History, Image, ListPlus, Paperclip, Plus,
  RotateCw, Sparkles, TriangleAlert, Puzzle, ShieldAlert, ShieldCheck, Square, X, Zap } from 'lucide-react';

const permissionOptions = [
  { id: 'plan', label: ['规划模式', 'Plan'], description: ['只读探索代码库并输出实施方案（PLAN.md），不修改项目文件', 'Explore the project and propose a plan without editing files.'], Icon: Compass },
  { id: 'ask', label: ['请求批准', 'Ask'], description: ['每次修改文件、运行命令或调用外部工具前询问', 'Ask before edits, commands, and external tool calls.'], Icon: Hand },
  { id: 'assist', label: ['帮我批准', 'Assist'], description: ['用当前模型单独审查拟议文件改动；不确定或运行命令时由你决定', 'Review edits with the model and ask when unsure or running commands.'], Icon: ShieldCheck },
  { id: 'create', label: ['创造模式', 'Create'], description: ['让助手编写工具插件，经你批准后安装并启用', 'Install tool plugins after your approval.'], Icon: Puzzle },
  { id: 'full', label: ['完全访问权限', 'Full access'], description: ['自动允许项目内文件操作、命令运行、网络请求与外部插件，无需逐次批准', 'Automatically allow project file operations, commands, network requests, and external plugins.'], Icon: ShieldAlert }
];
export const effortLabels = { none: '关闭', minimal: '最低', low: '低', medium: '中',
  high: '高', xhigh: '很高', max: '极高' };
const englishEffortLabels = { none: 'Off', minimal: 'Minimal', low: 'Low', medium: 'Medium',
  high: 'High', xhigh: 'Very high', max: 'Maximum' };
export const effortLabel = (t, id) => id === 'default' ? t('默认', 'Default') : t(effortLabels[id], englishEffortLabels[id]);
const partIcons = { file: FileText, folder: FolderOpen, image: Image, skill: FileText, plugin: Puzzle };

export function Composer({ t = chinese, draft, setDraft, project, loading, sendBlocked, run, send, stop, parts, remove, attach,
    pasteImage, dropFiles, loadProjectFiles, loadMentionResources,
    availableParts, loadParts, addPart, permission, setPermission, durable, setDurable, models, modelId, model,
    sessionId, antigravityCatalog: externalAntigravityCatalog, antigravityLoading: externalAntigravityLoading,
    loadAntigravityModels, antigravityModelId, selectAntigravityModel,
    antigravityThinkingLevel, selectAntigravityThinking, errorText = error => String(error?.message || error),
    defaultModelId, effort, setEffort, fast, setFast, selectModel, settings, canSteer, queueTask, changingPermission, openExternal,
    sendKey = 'enter', busyBehavior = 'steer', presets = [], presetId = '', selectPreset, openPresetSettings }) {
  const [menu, setMenu] = useState(null);
  const [confirmFullAccess, setConfirmFullAccess] = useState(false);
  const [pendingPreset, setPendingPreset] = useState(null);
  const [mention, setMention] = useState(null);
  const [mentionIndex, setMentionIndex] = useState(0);
  const [mentionResources, setMentionResources] = useState(null);
  const [fileCache, setFileCache] = useState({ projectId: null, files: null });
  const [dragging, setDragging] = useState(false);
  const dragDepth = useRef(0);
  const box = useRef(null);
  const inputRef = useRef(null);
  const permissionButton = useRef(null);
  const [localAntigravityCatalog, setLocalAntigravityCatalog] = useState(null);
  const [localAntigravityLoading, setLocalAntigravityLoading] = useState(false);
  const controlledAntigravity = externalAntigravityCatalog !== undefined || externalAntigravityLoading !== undefined;
  const antigravityCatalog = controlledAntigravity ? externalAntigravityCatalog : localAntigravityCatalog;
  const antigravityLoading = controlledAntigravity ? Boolean(externalAntigravityLoading) : localAntigravityLoading;
  const catalogRequest = useRef(0);
  const menuId = useId();
  const projectId = project?.id;
  const choice = permissionOptions.find(option => option.id === permission) || permissionOptions.find(option => option.id === 'assist');
  const levels = model?.effortLevels || [];
  const tick = Math.max(0, levels.indexOf(effort));
  const searchOpen = !!mention && !!projectId && !run && !loading;
  const searchFiles = searchOpen && mention.trigger === '@';
  const files = fileCache.projectId === projectId ? fileCache.files : null;
  const resources = mentionResources?.projectId === projectId ? mentionResources?.entries : null;
  const fileMatches = searchFiles && files ? rankMentions(files, mention.query, { limit: 20 }) : [];
  const browseOrder = list => {
    const custom = [];
    const builtin = [];
    for (const item of list) {
      if (typeof item.scope === 'string' && item.scope.startsWith('builtin:')) builtin.push(item);
      else custom.push(item);
    }
    return [...custom, ...builtin];
  };
  const eligibleResources = searchOpen && resources ? resources.filter(item =>
    item.kind === 'tool-plugin' ? !isAntigravity(model) : parts.length < 8) : [];
  const resourceMatches = searchOpen && resources
    ? rankMentions(mention.query ? eligibleResources : browseOrder(eligibleResources), mention.query, { limit: Infinity })
    : [];
  const matches = [...fileMatches, ...resourceMatches];
  const mentionGroups = [
    { label: t('项目文件', 'Project files'), entries: fileMatches, offset: 0 },
    { label: t('Skill 与插件', 'Skills and plugins'), entries: resourceMatches, offset: fileMatches.length }
  ];
  const selectedIndex = Math.min(mentionIndex, matches.length - 1);
  const selectedId = selectedIndex >= 0 ? menuId + '-' + selectedIndex : undefined;
  const searchPending = searchOpen && ((searchFiles && loadProjectFiles && !files) || (loadMentionResources && !resources));

  useEffect(() => {
    function dismiss(event) {
      if (!box.current?.contains(event.target)) {
        setMenu(null);
        setMention(null);
      }
    }
    function keydown(event) {
      if (event.key === 'Escape' && menu) {
        setMenu(null);
        box.current?.querySelector('[aria-expanded="true"]')?.focus();
      }
      if (event.ctrlKey && event.shiftKey && event.code === 'KeyM' && !event.repeat
          && !document.querySelector('dialog:modal') && !run) {
        event.preventDefault();
        if (isAntigravity(model)) { box.current?.querySelector('.model-button')?.click(); return; }
        setMenu(current => current === 'reasoning' || current === 'models' ? null : 'reasoning');
      }
    }
    document.addEventListener('pointerdown', dismiss);
    document.addEventListener('keydown', keydown);
    return () => {
      document.removeEventListener('pointerdown', dismiss);
      document.removeEventListener('keydown', keydown);
    };
  }, [menu, run, modelId]);

  useEffect(() => {
    setMenu(null);
    setMention(null);
  }, [projectId, run, loading]);

  useEffect(() => {
    if (!searchFiles || !loadProjectFiles || fileCache.projectId === projectId) return;
    let active = true;
    loadProjectFiles(projectId).then(files => {
      if (active) setFileCache({ projectId, files: (Array.isArray(files) ? files : []).map(file => ({
        kind: 'project-file', name: file, terms: [file.split(/[\\/]/).at(-1)]
      })) });
    });
    return () => { active = false; };
  }, [searchFiles, projectId, loadProjectFiles, fileCache.projectId]);

  useEffect(() => {
    if (!searchOpen || !loadMentionResources) return;
    let active = true;
    loadMentionResources(projectId).then(entries => {
      if (active) setMentionResources({ projectId, entries: entries.map(item => ({
        ...item, terms: item.kind === 'tool-plugin' ? [item.id, ...item.tools] : [item.source]
      })) });
    });
    return () => { active = false; };
  }, [searchOpen, projectId, loadMentionResources]);

  useEffect(() => {
    if (!selectedId) return;
    document.getElementById(selectedId)?.scrollIntoView({ block: 'nearest' });
  }, [selectedId]);

  function updateMention(text, caret) {
    const token = !run && projectId ? findMention(text, caret) : null;
    if (token) {
      if (!mention) setMentionResources(null);
      setMenu(null);
    }
    setMention(token);
    setMentionIndex(0);
  }

  function applyMention(item) {
    if (!mention || !item) return;
    const prefix = draft.slice(0, mention.start);
    const suffix = draft.slice(mention.end);
    let replacement;
    if (item.kind === 'project-file') {
      replacement = '@' + item.name;
    } else if (item.kind === 'tool-plugin') {
      const tools = item.tools.join(', ');
      replacement = t(`请使用 ${item.name} 插件（工具 ${tools}）。`, `Use the ${item.name} plugin (tools ${tools}).`);
    } else {
      const { terms, ...part } = item;
      addPart(part);
      replacement = '';
    }
    if (replacement && !/^\s/.test(suffix)) replacement += ' ';
    const nextDraft = (prefix + replacement + suffix).slice(0, 16000);
    const caret = Math.min(prefix.length + replacement.length, nextDraft.length);
    setDraft(nextDraft);
    setMention(null);
    requestAnimationFrame(() => {
      if (inputRef.current) {
        inputRef.current.focus();
        inputRef.current.setSelectionRange(caret, caret);
      }
    });
  }

  function handlePaste(event) {
    if (!project || run || loading || !pasteImage) return;
    const items = Array.from(event.clipboardData?.items || []);
    const imageItem = items.find(item => ['image/png', 'image/jpeg', 'image/webp'].includes(item.type));
    if (!imageItem) return;
    const blob = imageItem.getAsFile();
    if (!blob) return;
    event.preventDefault();
    const reader = new FileReader();
    reader.onload = () => {
      const result = String(reader.result || '');
      const comma = result.indexOf(',');
      if (comma > 0) {
        void pasteImage({ mime: imageItem.type, data: result.slice(comma + 1), name: blob.name || '' });
      }
    };
    reader.readAsDataURL(blob);
  }

  function toggle(next) {
    setMention(null);
    setMenu(menu === next ? null : next);
    if (next === 'add' && menu !== 'add') void loadParts();
  }

  async function refreshAntigravityCatalog(id, options = {}) {
    if (!loadAntigravityModels) return;
    const refresh = options === true || options?.refresh === true;
    const keepModels = refresh || options?.keepModels === true;
    if (controlledAntigravity) {
      await loadAntigravityModels(id, { refresh });
      return;
    }
    const request = ++catalogRequest.current;
    setLocalAntigravityLoading(true);
    if (!keepModels) setLocalAntigravityCatalog(null);
    else setLocalAntigravityCatalog(previous => previous?.models ? { ...previous, error: '', modelUnavailable: false } : null);
    try {
      const catalog = await loadAntigravityModels(id, { refresh });
      if (request === catalogRequest.current) setLocalAntigravityCatalog(catalog);
    } catch (error) {
      if (request === catalogRequest.current) setLocalAntigravityCatalog({ error: errorText(error) });
    } finally {
      if (request === catalogRequest.current) setLocalAntigravityLoading(false);
    }
  }

  const defaultAntigravityModelId = antigravityCatalog?.defaultModelId || antigravityCatalog?.modelId || '';
  const effectiveAntigravityModelId = antigravityModelId || defaultAntigravityModelId;
  const selectedAntigravityModel = antigravityCatalog?.models?.find(value => value.id === effectiveAntigravityModelId) || null;
  const antigravityModelUnavailable = Boolean(
    antigravityCatalog?.models
    && (antigravityModelId
      ? !antigravityCatalog.models.some(value => value.id === antigravityModelId)
      : antigravityCatalog.modelUnavailable)
  );
  const antigravityThinkingEntry = antigravityModelUnavailable
    ? { thinkingLevels: [], thinkingLevel: '' }
    : (Array.isArray(selectedAntigravityModel?.thinkingLevels)
      ? { thinkingLevels: selectedAntigravityModel.thinkingLevels, thinkingLevel: selectedAntigravityModel.thinkingLevel || '' }
      : (antigravityCatalog?.thinkingByModel && effectiveAntigravityModelId
        && Object.hasOwn(antigravityCatalog.thinkingByModel, effectiveAntigravityModelId)
        ? antigravityCatalog.thinkingByModel[effectiveAntigravityModelId]
        : (antigravityCatalog?.models && (!antigravityModelId || antigravityCatalog.modelId === antigravityModelId)
          ? { thinkingLevels: antigravityCatalog.thinkingLevels || [], thinkingLevel: antigravityCatalog.thinkingLevel || '' }
          : null)));

  function chooseAntigravityModel(id) {
    if (id === effectiveAntigravityModelId) return;
    selectAntigravityModel(id);
    const targetId = id || defaultAntigravityModelId;
    const targetModel = antigravityCatalog?.models?.find(value => value.id === targetId);
    const hasCachedLevels = Boolean(
      Array.isArray(targetModel?.thinkingLevels)
      || (antigravityCatalog?.thinkingByModel
        && targetId
        && Object.hasOwn(antigravityCatalog.thinkingByModel, targetId))
    );
    if (!hasCachedLevels && antigravityCatalog?.models) {
      void refreshAntigravityCatalog(id, { keepModels: true });
    }
  }

  const antigravityLevels = antigravityThinkingEntry?.thinkingLevels || [];
  const antigravityLevelLabel = level => level?.name || level?.id || '';
  const effectiveAntigravityThinkingLevel = antigravityThinkingLevel || antigravityThinkingEntry?.thinkingLevel || '';
  const selectedAntigravityLevel = antigravityLevels.find(level => level.id === effectiveAntigravityThinkingLevel)
    || { id: effectiveAntigravityThinkingLevel, name: effectiveAntigravityThinkingLevel };
  const unavailableThinkingLevel = !!antigravityThinkingLevel
    && !antigravityLoading
    && !antigravityLevels.some(level => level.id === antigravityThinkingLevel);

  function chooseFile(kind) {
    setMenu(null);
    void attach(kind);
  }

  function choosePermission(id) {
    setMenu(null);
    if (id === 'full' && permission !== 'full') {
      setPendingPreset(null);
      setConfirmFullAccess(true);
    } else {
      setPermission(id);
    }
  }

  function choosePreset(preset) {
    setMenu(null);
    if (!selectPreset) return;
    if (preset.permission === 'full' && permission !== 'full') {
      setPendingPreset(preset);
      setConfirmFullAccess(true);
    } else {
      selectPreset(preset);
    }
  }

  function finishFullAccess(confirmed) {
    if (confirmed) {
      if (pendingPreset && selectPreset) selectPreset(pendingPreset);
      else setPermission('full');
    }
    setPendingPreset(null);
    setConfirmFullAccess(false);
    permissionButton.current?.focus();
  }

  const activePreset = presets.find(item => item.id === presetId);
  const presetLabel = activePreset
    ? (activePreset.builtin && activePreset.enName ? t(activePreset.name, activePreset.enName) : activePreset.name)
    : t('预设', 'Preset');

  function canAcceptDrop(event) {
    return Boolean(project && !run && !loading && dropFiles && event.dataTransfer?.types?.includes('Files'));
  }

  function handleDragEnter(event) {
    if (!canAcceptDrop(event)) return;
    event.preventDefault();
    dragDepth.current += 1;
    setDragging(true);
  }

  function handleDragOver(event) {
    if (!canAcceptDrop(event)) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = 'copy';
  }

  function handleDragLeave(event) {
    if (!dragging) return;
    event.preventDefault();
    dragDepth.current = Math.max(0, dragDepth.current - 1);
    if (dragDepth.current === 0) setDragging(false);
  }

  function handleDrop(event) {
    dragDepth.current = 0;
    setDragging(false);
    if (!canAcceptDrop(event)) return;
    event.preventDefault();
    const files = Array.from(event.dataTransfer?.files || []);
    if (files.length) void dropFiles(files);
  }

  return <><form className={'composer' + (dragging ? ' dragging' : '')} ref={box}
    onDragEnter={handleDragEnter} onDragOver={handleDragOver} onDragLeave={handleDragLeave} onDrop={handleDrop}
    onSubmit={event => { setMenu(null); setMention(null); void send(event); }}>
    {dragging && <div className="drop-overlay" aria-live="polite">{t('松开鼠标即可添加文件、图片或文件夹', "Drop to attach files, images, or folders")}</div>}
    {!!parts.length && <div className="attachment-list">{parts.map(part => {
      const Icon = partIcons[part.kind];
      return <span className="attachment" key={part.id || (part.scope || '') + part.kind + part.source} title={part.source || part.name}>
        <Icon size={15}/><span>{part.name}</span>
        <button type="button" aria-label={'移除 ' + part.name} disabled={!!run} onClick={() => remove(part)}><X size={14}/></button>
      </span>;
    })}</div>}
    {searchOpen && <div className="popover mention-menu" id={menuId} role="listbox"
      aria-label={searchFiles ? t('搜索文件、Skill 和插件', 'Search files, skills, and plugins')
        : t('搜索 Skill 和插件', 'Search skills and plugins')} aria-busy={!!searchPending}>
      {mentionGroups.filter(group => group.entries.length).map(group => <div key={group.label} role="group" aria-label={group.label}>
        <div className="menu-label">{group.label}</div>
        {group.entries.map((item, index) => {
          const number = group.offset + index;
          const Icon = item.kind === 'tool-plugin' ? Puzzle : partIcons[item.kind] || FileText;
          const type = { skill: 'Skill', plugin: t('插件 Skill', 'Plugin skill'), 'tool-plugin': t('工具插件', 'Tool plugin') }[item.kind];
          return <button type="button" role="option" tabIndex={-1} id={menuId + '-' + number}
            key={item.kind + (item.scope || '') + (item.id || item.source || item.name)}
            aria-selected={number === selectedIndex} className="menu-row"
            onMouseDown={event => event.preventDefault()} onClick={() => applyMention(item)}>
            <Icon size={16}/><span className="menu-copy">{item.name}
              {type && <small>{type}</small>}
            </span>
          </button>;
        })}
      </div>)}
      {!matches.length && <div className="menu-empty" role="status">{searchPending ? t('正在搜索…', 'Searching…')
        : parts.length >= 8 ? t('没有匹配项，附件已达 8 项。', 'No matches. The 8-attachment limit has been reached.')
          : t('没有匹配项。', 'No matches.')}</div>}
    </div>}
    <textarea ref={inputRef} rows="2" maxLength={16000} value={draft}
      placeholder={!project ? t('先打开项目文件夹', "Open a project folder first") : run ? (queueTask ? t('补充当前任务，或排队后续任务', "Steer the current task or queue a follow-up") : t('补充当前任务，Enter 发送', "Steer this task and press Enter to send"))
        : t('输入 @ 引用项目文件，用 / 搜索 Skill 或插件，拖放文件或 Ctrl+V 粘贴截图',
          'Type @ for project files, / for skills or plugins, drop files, or paste screenshots with Ctrl+V')}
      aria-label={t('消息', "Message")} aria-controls={searchOpen ? menuId : undefined}
      aria-activedescendant={selectedId} disabled={!project || loading}
      onPaste={handlePaste}
      onChange={event => {
        const value = event.target.value;
        setDraft(value);
        updateMention(value, event.target.selectionStart);
      }}
      onClick={event => {
        updateMention(event.currentTarget.value, event.currentTarget.selectionStart);
      }}
      onKeyDown={event => {
        if (event.nativeEvent.isComposing) return;
        if (searchOpen) {
          if (event.key === 'Escape') {
            event.preventDefault();
            setMention(null);
            return;
          }
          if (matches.length && ['ArrowDown', 'ArrowUp'].includes(event.key)) {
            event.preventDefault();
            const delta = event.key === 'ArrowDown' ? 1 : -1;
            setMentionIndex((selectedIndex + delta + matches.length) % matches.length);
            return;
          }
          if (!event.shiftKey && matches.length && ['Enter', 'Tab'].includes(event.key)) {
            event.preventDefault();
            applyMention(matches[selectedIndex]);
            return;
          }
          if (!event.shiftKey && event.key === 'Enter' && searchPending) {
            event.preventDefault();
            return;
          }
        }
        const triggerSend = sendKey === 'ctrl-enter'
          ? (event.key === 'Enter' && (event.ctrlKey || event.metaKey))
          : (event.key === 'Enter' && !event.shiftKey);
        if (triggerSend) {
          setMenu(null);
          setMention(null);
          if (run && busyBehavior === 'queue' && queueTask && draft.trim() && !parts.length) {
            event.preventDefault();
            void queueTask();
          } else {
            void send(event);
          }
        }
      }}/>
    <div className="compose-actions">
      <div className="action-group">
        <div className="menu-anchor">
          <button type="button" className="compose-button icon-button" title={t('添加文件、Skill 或插件', "Add files, skills, or plugins")} aria-label={t('添加文件、Skill 或插件', "Add files, skills, or plugins")}
            aria-expanded={menu === 'add'} disabled={!project || !!run} onClick={() => toggle('add')}><Plus size={21}/></button>
          {menu === 'add' && <div className="popover add-menu" aria-label={t('添加', "Add")}>
            <div className="menu-label">{t('添加', "Add")}</div>
            <button type="button" className="menu-row" onClick={() => chooseFile('file')}><Paperclip size={17}/>{t('文件', "Files")}</button>
            <button type="button" className="menu-row" onClick={() => chooseFile('folder')}><FolderOpen size={17}/>{t('文件夹', "Folders")}</button>
            <button type="button" className="menu-row" onClick={() => chooseFile('image')}><Image size={17}/>{t('图片', "Images")}</button>
            {['skill', 'plugin'].map(kind => {
              const entries = availableParts?.filter(part => part.kind === kind);
              const Icon = partIcons[kind];
              return <React.Fragment key={kind}>
                <div className="menu-label">{kind === 'skill' ? 'Skills' : t('插件', "Plugins")}</div>
                {entries?.length ? entries.map(part => <button type="button" className="menu-row" key={(part.scope || '') + part.source}
                  onClick={() => { addPart(part); setMenu(null); }}><Icon size={17}/>{part.name}
                  </button>)
                  : <div className="menu-empty">{entries
                    ? (kind === 'skill' ? t('暂无可用 Skill', 'No skills available') : t('暂无可用插件资源', 'No plugin resources available'))
                    : t('正在加载…', 'Loading…')}</div>}
              </React.Fragment>;
            })}
          </div>}
        </div>
        {!isAntigravity(model) && <div className="menu-anchor">
          <button type="button" ref={permissionButton} className="compose-button permission-button" disabled={!!run && changingPermission}
            aria-expanded={menu === 'permission'} onClick={() => toggle('permission')}>
            <choice.Icon size={17}/>{t(...choice.label)}
          </button>
          {menu === 'permission' && <div className="popover permission-menu" aria-label={t('选择审批方式', "Select approval mode")}>
            <div className="menu-label">{t('应如何批准操作？', "How should actions be approved?")}</div>
            {permissionOptions.map(({ id, label, description, Icon }) =>
              <button type="button" className={'menu-row mode-' + id} key={id} aria-pressed={id === permission}
                onClick={() => choosePermission(id)}>
                <Icon size={19}/><span className="menu-copy">{t(...label)}<small>{t(...description)}</small></span>
                {id === permission && <Check size={18}/>}
              </button>)}
          </div>}
        </div>}
        {!!presets.length && selectPreset && <div className="menu-anchor">
          <button type="button" className="compose-button preset-button"
            title={t('切换预设模式', 'Switch preset')} aria-expanded={menu === 'presets'}
            disabled={!project || !!run} onClick={() => toggle('presets')}>
            <Sparkles size={15}/><span>{presetLabel}</span>
          </button>
          {menu === 'presets' && <div className="popover preset-menu" aria-label={t('选择预设', 'Choose preset')}>
            <div className="menu-label">{t('预设模式', 'Presets')}</div>
            {presets.map(preset => {
              const label = preset.builtin && preset.enName ? t(preset.name, preset.enName) : preset.name;
              const desc = preset.builtin && preset.enDescription ? t(preset.description, preset.enDescription) : preset.description;
              return <button type="button" className="menu-row" key={preset.id}
                aria-pressed={preset.id === presetId} onClick={() => choosePreset(preset)}>
                <Sparkles size={16}/><span className="menu-copy">{label}{desc && <small>{desc}</small>}</span>
                {preset.id === presetId && <Check size={17}/>}
              </button>;
            })}
            {openPresetSettings && <button type="button" className="menu-row"
              onClick={() => { setMenu(null); openPresetSettings(); }}>
              <Plus size={16}/>{t('管理预设', 'Manage presets')}
            </button>}
          </div>}
        </div>}
        {setDurable && <button type="button" className="compose-button durable-button"
          title={durable ? t('可续跑已开启：支持排队后续任务，中断或挂起后可无缝继续（可与任意审批模式组合）', "Resumable runs are on. You can queue follow-ups and resume interrupted tasks.") : t('开启可续跑：支持排队后续任务与断电续跑，可与任意审批模式同时开启', "Enable task queues and recovery after interruption.")}
          aria-label={t('可续跑模式', "Resumable mode")} aria-pressed={!!durable} disabled={!project || !!run}
          onClick={() => setDurable(!durable)}>
          <History size={16}/>可续跑
        </button>}
      </div>
      <div className="action-group">
        {!!model && !isAntigravity(model) && <div className="menu-anchor">
          <button type="button" className="compose-button icon-button speed-button"
            title={fast ? t('快速模式已开启', "Fast mode is on") : t('设置生成速度', "Set generation speed")} aria-label={t('设置生成速度', "Set generation speed")}
            aria-expanded={menu === 'speed'} aria-pressed={fast} disabled={!!run} onClick={() => toggle('speed')}>
            <Zap size={17}/>
          </button>
          {menu === 'speed' && <div className="popover speed-menu right-menu" aria-label={t('生成速度', "Generation speed")}>
            <div className="menu-label">{t('生成速度', "Generation speed")}</div>
            <button type="button" className="menu-row" aria-pressed={!fast}
              onClick={() => { setFast(false); setMenu(null); }}>
              <span className="menu-copy">{t('标准', "Standard")}<small>{t('使用服务商的默认处理档位', "Use the provider's default tier")}</small></span>{!fast && <Check size={17}/>}
            </button>
            {model.fastTier ? <button type="button" className="menu-row" aria-pressed={fast}
              onClick={() => { setFast(true); setMenu(null); }}>
              <span className="menu-copy">{t('快速', "Fast")}<small>{t('请求服务商快速档位，可能有额外用量费用', "The provider may charge extra for its fast tier")}</small></span>{fast && <Check size={17}/>}
            </button> : <div className="menu-empty">{model.provider === 'deepseek'
              ? t('DeepSeek 官方接口未提供独立快速档位。', "The official DeepSeek API does not offer a separate fast tier.")
              : t('到模型设置配置服务商支持的快速档位。', "Set a supported fast tier in model settings.")}</div>}
          </div>}
        </div>}
        <div className="menu-anchor">
          <button type="button" className="compose-button model-button" title={t('选择推理强度（Ctrl+Shift+M）', "Choose reasoning level (Ctrl+Shift+M)")}
            disabled={!!run} aria-expanded={['reasoning', 'models', 'antigravity-models'].includes(menu)}
            onClick={() => {
              if (menu === 'models') setMenu(null);
              else if (isAntigravity(model)) {
                const opening = menu !== 'antigravity-models';
                toggle('antigravity-models');
                if (opening && (!antigravityCatalog?.models || antigravityCatalog?.error)) {
                  void refreshAntigravityCatalog(antigravityModelId);
                }
              }
              else toggle(model ? 'reasoning' : 'models');
            }}>
            <span className="model-name">{model?.label || model?.model || t('选择模型', "Choose model")}</span>
            {isChatGptPlan(model) && <span className="effort-label">{t('ChatGPT 套餐', 'ChatGPT plan')}</span>}
            {isAntigravity(model) && effectiveAntigravityThinkingLevel && <span className="effort-label">
              {antigravityLevelLabel(selectedAntigravityLevel)}</span>}
            {!!levels.length && <span className="effort-label">{effortLabel(t, levels[tick])}</span>}<ChevronDown size={14}/>
          </button>
          {menu === 'antigravity-models' && <div className="popover model-menu right-menu" aria-label="Google Antigravity">
            <div className="antigravity-menu-head">
              <button type="button" className="model-picker-link" onClick={() => setMenu('models')}>
                {t('选择其他模型或 Agent', 'Choose another model or agent')}<ChevronRight size={15}/>
              </button>
              {loadAntigravityModels && <button type="button" className="icon-button antigravity-refresh"
                disabled={antigravityLoading}
                title={t('刷新模型与推理档位', 'Refresh models and reasoning levels')}
                aria-label={t('刷新模型与推理档位', 'Refresh models and reasoning levels')}
                onClick={() => void refreshAntigravityCatalog(antigravityModelId, { refresh: true })}>
                <RotateCw size={14} className={antigravityLoading ? 'spin' : ''}/>
              </button>}
            </div>
            {antigravityCatalog?.models && !antigravityLoading && antigravityModelUnavailable &&
              <div className="menu-empty" role="status">{t('先前选择的模型不可用，请重新选择模型。', 'The previously selected model is unavailable. Choose another model.')}</div>}
            {antigravityCatalog?.models && antigravityLoading &&
              <div className="menu-empty" role="status">{t('正在刷新 Antigravity 模型和推理档位…', 'Refreshing Antigravity models and reasoning levels…')}</div>}
            {antigravityCatalog?.models && !antigravityLoading && !antigravityModelUnavailable
              && (antigravityLevels.length > 0 || antigravityThinkingLevel) &&
              <label className="antigravity-effort">
                {t('推理强度', 'Reasoning level')}
                <select value={effectiveAntigravityThinkingLevel}
                  onChange={event => selectAntigravityThinking(event.target.value)}>
                  {unavailableThinkingLevel && <option value={antigravityThinkingLevel} disabled>
                    {t('先前选择的档位不可用', 'Previous level is unavailable')} ({antigravityThinkingLevel})</option>}
                  {antigravityLevels.map(level => <option key={level.id} value={level.id}>{antigravityLevelLabel(level)}</option>)}
                </select>
              </label>}
            {antigravityCatalog?.models && !antigravityLoading && !antigravityModelUnavailable
              && !antigravityLevels.length && !antigravityThinkingLevel &&
              <div className="menu-empty">{t('推理强度由 Antigravity 决定。', 'Antigravity sets the reasoning level.')}</div>}
            {antigravityCatalog?.models?.map(value => <button type="button" className="menu-row" key={value.id}
              aria-pressed={effectiveAntigravityModelId === value.id}
              onClick={() => chooseAntigravityModel(value.id)}>
              <span className="menu-copy">{value.name}</span>{effectiveAntigravityModelId === value.id && <Check size={17}/>}
            </button>)}
            {antigravityCatalog?.error && <div className="menu-empty" role="status">{antigravityCatalog.error}</div>}
            {!antigravityCatalog?.models && antigravityLoading && loadAntigravityModels && <div className="menu-empty" role="status">
              {t('正在加载 Antigravity 模型和推理档位…', 'Loading Antigravity models and reasoning levels…')}
            </div>}
          </div>}
          {menu === 'reasoning' && <div className="popover reasoning-menu right-menu" aria-label={t('选择推理强度', "Choose reasoning level")}>
            {!!levels.length && <div className="reasoning-head"><strong>{effortLabel(t, levels[tick])}</strong></div>}
            <button type="button" className="model-picker-link" onClick={() => setMenu('models')}>
              {model?.label || model?.model || t('选择模型', "Choose model")}<ChevronRight size={15}/>
            </button>
            {levels.length > 1 ? <div className="reasoning-slider">
              <input type="range" min="0" max={levels.length - 1} step="1" value={tick}
                aria-label={t('推理强度', "Reasoning level")} aria-valuetext={effortLabel(t, levels[tick])}
                style={{ '--progress': (tick * 100 / (levels.length - 1)) + '%' }}
                onChange={event => setEffort(levels[Number(event.target.value)])}/>
              <div className="slider-labels"><span>{effortLabel(t, levels[0])}</span><span>{effortLabel(t, levels.at(-1))}</span></div>
            </div> : !levels.length && <p className="menu-empty">{isChatGptPlan(model)
              ? t('使用服务端默认推理强度。', 'Uses the provider’s default reasoning effort.')
              : t('此模型配置未启用推理档位。', 'Reasoning levels are disabled for this model.')}</p>}
          </div>}
          {menu === 'models' && <div className="popover model-menu right-menu" aria-label={t('选择模型', "Choose model")}>
            <div className="menu-label">{t('选择模型', "Choose model")}</div>
            {models.some(value => value.id === defaultModelId) && <button type="button" className="menu-row" aria-pressed={!modelId}
              onClick={() => { selectModel(''); setMenu('reasoning'); }}>
              <span className="menu-copy">{t('默认', "Default")}<small>{models.find(value => value.id === defaultModelId)?.model}</small></span>
              {!modelId && <Check size={17}/>}
            </button>}
            {models.map(value => <button type="button" className="menu-row" key={value.id} aria-pressed={modelId === value.id}
              onClick={() => { selectModel(value.id); setMenu(isAntigravity(value) ? null : 'reasoning'); }}>
              <span className="menu-copy">{value.label || value.model}<small>{isChatGptPlan(value)
                ? [t('ChatGPT 套餐', 'ChatGPT plan'), value.accountLabel].filter(Boolean).join(' · ')
                : isAntigravity(value) ? t('官方 Agent · 使用 Google 账号', 'Official agent · Google account')
                  : value.provider === 'deepseek' ? t('DeepSeek 官方', "DeepSeek official") : value.baseUrl}</small></span>
              {modelId === value.id && <Check size={17}/>}
            </button>)}
            <button type="button" className="menu-row" onClick={() => { setMenu(null); settings(); }}><Plus size={17}/>{t('管理模型', "Manage models")}</button>
          </div>}
        </div>
        {isChatGptPlan(model) && <button type="button" className="compose-button"
          title={t('查询 ChatGPT 套餐用量', 'View ChatGPT plan usage')} onClick={() => openExternal?.(chatGptUsageUrl)}>
          {t('用量查询', 'View usage')}
        </button>}
        {run ? <>
          {canSteer && draft.trim() && <>
            {queueTask && <button type="button" className="compose-button icon-button queue-task-button"
              title={t('排队作为后续任务', "Queue follow-up")} aria-label={t('排队作为后续任务', "Queue follow-up")} onClick={queueTask}><ListPlus size={18}/></button>}
            <button type="submit" className="send" aria-label={t('补充当前任务', "Steer current task")}><ArrowUp size={20}/></button>
          </>}
          <button type="button" className="send" aria-label={t('停止', "Stop")} onClick={stop}><Square size={14}/></button>
        </>
          : <button type="submit" className="send" aria-label={t('发送', "Send")}
            disabled={!project || (!draft.trim() && !parts.length) || loading || sendBlocked}>
            <ArrowUp size={20}/>
          </button>}
      </div>
    </div>
  </form>
  {confirmFullAccess && <FullAccessDialog t={t} finish={finishFullAccess}/>}
  </>;
}

function FullAccessDialog({ finish, t }) {
  const panel = useRef(null);
  useEffect(() => { panel.current.showModal(); }, []);

  function close(confirmed) {
    panel.current.close();
    finish(confirmed);
  }

  return <dialog ref={panel} className="dialog full-access-dialog"
    aria-labelledby="full-access-title" aria-describedby="full-access-risk"
    onCancel={event => { event.preventDefault(); close(false); }}>
    <h2 id="full-access-title"><TriangleAlert size={22}/>{t('要开启完全访问权限吗？', "Enable full access?")}</h2>
    <p>{t('开启后，JHarness 可在当前项目中自动修改文件、运行命令、发起网络请求与调用已启用插件，无需逐次批准（遇到浏览器人工接管等场景仍会暂停等你处理）。', "JHarness can edit files, run commands, make network requests, and invoke enabled plugins without asking each time. It still pauses when your input is required, such as for browser takeover.")}</p>
    <p id="full-access-risk">{t('误操作或项目内容中的恶意指令可能导致文件被意外修改、命令被自动执行。你可以随时从输入栏切回其他审批模式。', "Mistakes or malicious project instructions can cause unintended file changes or command execution. Switch approval modes at any time in the composer.")}</p>
    <div className="dialog-actions">
      <button type="button" className="secondary" autoFocus onClick={() => close(false)}>{t('取消', "Cancel")}</button>
      <button type="button" className="confirm-full-access" onClick={() => close(true)}><TriangleAlert size={16}/>{t('确认开启', "Enable full access")}</button>
    </div>
  </dialog>;
}

export function InterruptedApprovals({ projectId, api, errorText }) {
  const [records, setRecords] = useState([]);
  const [loadError, setLoadError] = useState('');
  const [dismissError, setDismissError] = useState('');
  const [dismissing, setDismissing] = useState(null);
  const [retry, setRetry] = useState(0);

  useEffect(() => {
    let mounted = true;
    api.listInterruptedApprovals(projectId).then(value => {
      if (mounted) setRecords(value);
    }).catch(error => {
      if (mounted) setLoadError(errorText(error));
    });
    return () => { mounted = false; };
  }, [api, errorText, projectId, retry]);

  async function dismiss(id) {
    setDismissing(id);
    setDismissError('');
    try {
      await api.dismissInterruptedApproval(projectId, id);
      setRecords(previous => previous.filter(item => item.id !== id));
    } catch (error) {
      setDismissError(errorText(error));
    } finally {
      setDismissing(null);
    }
  }

  if (loadError) return <div className="interrupted-approvals" role="alert">
    无法读取中断的审批。{loadError}
    <button type="button" className="secondary" onClick={() => { setLoadError(''); setRetry(value => value + 1); }}>重试</button>
  </div>;
  if (!records.length) return null;
  return <details className="interrupted-approvals">
    <summary>中断的审批（{records.length}）</summary>
    {dismissError && <p className="error-text" role="alert">{dismissError}</p>}
    <div className="interrupted-approval-list">
      {records.map(item => <ApprovalCard key={item.id} item={item} dismiss={dismiss}
        disabled={dismissing !== null} dismissing={dismissing === item.id}/>)}
    </div>
  </details>;
}

export function TaskRecovery({ task, blocked, canceling, resume, cancel, refresh }) {
  const [answers, setAnswers] = useState({});
  const [outcomes, setOutcomes] = useState({});
  const [notes, setNotes] = useState({});
  const { approvals = [], uncertain } = task;
  const uncertainCalls = task.uncertainCalls || [];
  const needsApproval = approvals.length > 0;
  const approvalsReady = approvals.every(item => typeof answers[item.id] === 'boolean');
  const outcomesReady = !uncertain || (uncertainCalls.length > 0
    && uncertainCalls.every(item => ['success', 'error'].includes(outcomes[item.id])));
  const lease = Math.max(0, Number(task.leaseSeconds) || 0);
  const [remaining, setRemaining] = useState(lease);

  useEffect(() => { setRemaining(lease); }, [lease, task.turnId]);
  useEffect(() => {
    if (remaining <= 0) return undefined;
    const timer = setTimeout(() => setRemaining(value => Math.max(0, value - 1)), 1000);
    return () => clearTimeout(timer);
  }, [remaining]);
  useEffect(() => {
    if (!refresh || lease <= 0) return undefined;
    const timer = setInterval(() => { refresh(); }, 5000);
    return () => clearInterval(timer);
  }, [refresh, lease]);

  const locked = remaining > 0;
  const canResume = !locked && approvalsReady && outcomesReady;
  const title = uncertain ? '任务执行结果待核对'
    : locked ? '任务等待会话锁释放'
      : needsApproval ? '任务等待审批' : task.status === 'interrupted' ? '任务已中断' : '任务等待继续';

  function choose(id, allow) {
    setAnswers(previous => ({ ...previous, [id]: allow }));
  }

  return <section className="recoverable-task" aria-label={title}>
    <div className="approval-title"><History size={18}/><strong>{title}</strong></div>
    {locked && <p className="recoverable-task-lease" role="status">
      检测到上次异常退出残留的会话锁，约 {remaining} 秒后可继续。正在等待锁自动释放…
    </p>}
    {!locked && task.status === 'interrupted' && !uncertain && !needsApproval &&
      <p className="muted">上次生成在关闭窗口时中断，已生成的内容仍在上方。可以直接继续这个任务。</p>}
    {uncertain && <div className="uncertain-calls">
      <p className="muted">请先在项目中核对这些工具操作的结果，再选择实际状态。</p>
      {uncertainCalls.map(item => <div className="uncertain-call" key={item.id}>
        <span><code>{item.name}</code><small>{item.id}</small></span>
        <div>
          <button type="button" className="secondary" disabled={blocked} aria-pressed={outcomes[item.id] === 'error'}
            onClick={() => setOutcomes(previous => ({ ...previous, [item.id]: 'error' }))}>未执行</button>
          <button type="button" className="secondary" disabled={blocked} aria-pressed={outcomes[item.id] === 'success'}
            onClick={() => setOutcomes(previous => ({ ...previous, [item.id]: 'success' }))}>已完成</button>
        </div>
        <label>核对说明（可选）
          <input aria-label={'核对说明 ' + item.name} maxLength={1000} value={notes[item.id] || ''}
            disabled={blocked} onChange={event => setNotes(previous => ({ ...previous, [item.id]: event.target.value }))}/>
        </label>
      </div>)}
    </div>}
    {needsApproval && <div className="recoverable-task-approvals">
      {approvals.map(item => <ApprovalCard key={item.id} item={item}>
        <>
          <button type="button" className="secondary" disabled={blocked} aria-pressed={answers[item.id] === false}
            onClick={() => choose(item.id, false)}>拒绝</button>
          <button type="button" className="secondary" disabled={blocked} aria-pressed={answers[item.id] === true}
            onClick={() => choose(item.id, true)}>批准</button>
        </>
      </ApprovalCard>)}
    </div>}
    <div className="approval-actions recoverable-task-actions">
      <button type="button" className="secondary" disabled={blocked || uncertain || locked} onClick={cancel}>
        {canceling ? '正在取消…' : '取消任务'}
      </button>
      <button type="button" className="primary" disabled={blocked || !canResume}
        onClick={() => resume(
          Object.fromEntries(approvals.map(item => [item.id, answers[item.id]])),
          Object.fromEntries(uncertainCalls.map(item => [item.id, notes[item.id]?.trim()
            ? { status: outcomes[item.id], note: notes[item.id].trim() } : outcomes[item.id]])))}>
        {uncertain ? '提交核对并继续' : needsApproval ? '提交决定并继续' : '继续任务'}
      </button>
    </div>
  </section>;
}

export function ApprovalCard({ item, decide, openBrowser, dismiss, disabled, dismissing, children }) {
  const takeover = item.operation === 'browser_takeover';
  const origin = item.operation === 'browser_origin';
  const background = item.operation === 'start_background_command';
  const command = background || item.operation === 'run_command';
  const pluginTool = item.operation === 'plugin_tool';
  const plugin = item.operation === 'install_plugin';
  const web = item.operation === 'web_fetch' || item.operation === 'web_search';
  const automation = item.operation === 'automation_create'
    || item.operation === 'automation_update'
    || item.operation === 'automation_delete';
  const interruption = item.interruptedFrom === 'PENDING' ? '等待批准时中断。'
    : item.interruptedFrom === 'APPROVED' ? '已记录批准，执行结果待核对。' : '此记录已中断，执行结果待核对。';
  return <div className="approval-card" role={!dismiss && children === undefined ? 'alert' : undefined}>
    <div className="approval-title"><ShieldAlert size={18}/><strong>{background ? '启动后台服务' : command ? '运行 PowerShell 命令'
      : takeover ? '人工接管浏览器' : origin ? '访问外部站点'
      : pluginTool ? '运行外部插件工具' : plugin ? '安装并启用工具插件'
      : automation ? (item.operation === 'automation_create' ? '创建定时自动任务'
        : item.operation === 'automation_update' ? '更新定时自动任务' : '删除定时自动任务')
      : web ? (item.operation === 'web_search' ? '搜索网页' : '读取网页')
      : item.operation === 'create_file' ? '创建文件'
      : item.operation === 'delete_file' ? '删除文件'
      : item.operation === 'move_file' ? '移动或重命名文件'
      : item.operation === 'apply_patch' ? '应用补丁'
      : item.operation === 'plan_exit' ? '批准实施方案并开始执行'
      : '编辑文件'}</strong>
      {item.path && <code>{item.path}</code>}</div>
    {dismiss && <p className="muted">{interruption}清除记录只会将其从此处移除。</p>}
    {takeover && openBrowser && <button type="button" onClick={openBrowser}>打开内置浏览器</button>}
    {command || web || plugin || pluginTool || automation || origin || takeover ? <>
      {!dismiss && <div>{command ? '命令以当前 Windows 用户权限运行，可以访问项目目录之外的资源。'
        : origin ? '批准后，本会话可继续读取和操作此来源的网页。'
        : takeover ? '请在内置浏览器完成以下操作，再继续任务。'
        : pluginTool ? '批准后，外部插件将以当前用户权限运行并接收以下参数。'
        : plugin ? '批准后仅在当前项目启用此版本。插件副本以当前 Windows 用户权限运行。'
        : automation ? '批准后将在当前项目更新自动任务配置；已启用任务会在桌面应用运行期间按计划触发。'
        : '批准后，下面的地址或搜索内容将用于发起网络请求。'}</div>}
      <pre className="approval-command" tabIndex={0}
        aria-label={command ? 'PowerShell 命令' : pluginTool ? '插件工具参数 JSON' : plugin ? '插件启动配置' : automation ? '自动任务配置' : '网络请求'}>{item.after}</pre>
    </> : <details><summary>查看变更内容</summary>
      {!!item.before && <pre className="before">{item.before}</pre>}
      <pre className="after">{item.after || '（移除选中的原文）'}</pre>
    </details>}
    {children !== null && <div className="approval-actions">{children ?? (dismiss ?
      <button type="button" className="secondary" disabled={disabled} onClick={() => dismiss(item.id)}>
        {dismissing ? '正在清除…' : '清除记录'}
      </button> : <>
      <button className="secondary" onClick={() => decide(item.id, false)}>{takeover ? '中止浏览器任务' : '拒绝'}</button>
      <button className="primary" onClick={() => decide(item.id, true)}>{takeover ? '我已完成操作，继续任务' : origin ? '批准访问此来源' : '批准这一次'}</button>
    </>)}</div>}
  </div>;
}
