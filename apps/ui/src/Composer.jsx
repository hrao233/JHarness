import React, { useEffect, useRef, useState } from 'react';
import { ArrowUp, Check, ChevronDown, ChevronRight, Compass, FileText, FolderOpen, Hand, History, Image, ListPlus, Paperclip, Plus,
  TriangleAlert, Puzzle, ShieldAlert, ShieldCheck, Square, X, Zap } from 'lucide-react';

const permissionOptions = [
  { id: 'plan', label: '规划模式', description: '只读探索代码库并输出实施方案（PLAN.md），不修改项目文件', Icon: Compass },
  { id: 'ask', label: '请求批准', description: '每次修改文件、运行命令或调用外部工具前询问', Icon: Hand },
  { id: 'assist', label: '帮我批准', description: '用当前模型单独审查拟议文件改动；不确定或运行命令时由你决定', Icon: ShieldCheck },
  { id: 'create', label: '创造模式', description: '让助手编写工具插件，经你批准后安装并启用', Icon: Puzzle },
  { id: 'full', label: '完全访问权限', description: '自动允许项目内文件操作、命令运行、网络请求与外部插件，无需逐次批准', Icon: ShieldAlert }
];
export const effortLabels = { none: '关闭', minimal: '最低', low: '低', medium: '中',
  high: '高', xhigh: '很高', max: '极高' };
const partIcons = { file: FileText, folder: FolderOpen, image: Image, skill: FileText, plugin: Puzzle };

function detectAtToken(text, cursor) {
  const head = text.slice(0, cursor ?? text.length);
  const match = /(?:^|\s)@([^\s@]*)$/.exec(head);
  if (!match) return null;
  const query = match[1];
  const atIndex = head.length - query.length - 1;
  return { query, start: atIndex, end: cursor ?? text.length };
}

function rankFiles(files, query) {
  if (!files?.length) return [];
  const q = query.toLowerCase();
  if (!q) return files.slice(0, 8);
  const scored = [];
  for (const file of files) {
    const lower = file.toLowerCase();
    const slash = lower.lastIndexOf('/');
    const base = slash >= 0 ? lower.slice(slash + 1) : lower;
    let score = -1;
    if (base.startsWith(q)) score = 0;
    else if (base.includes(q)) score = 1;
    else if (lower.includes(q)) score = 2;
    else {
      let qi = 0;
      for (let i = 0; i < lower.length && qi < q.length; i++) {
        if (lower[i] === q[qi]) qi++;
      }
      if (qi === q.length) score = 3;
    }
    if (score >= 0) scored.push({ file, score, len: file.length });
  }
  scored.sort((a, b) => a.score - b.score || a.len - b.len || a.file.localeCompare(b.file));
  return scored.slice(0, 8).map(entry => entry.file);
}

export function Composer({ draft, setDraft, project, loading, sendBlocked, run, send, stop, parts, remove, attach,
    pasteImage, dropFiles, loadProjectFiles,
    availableParts, loadParts, addPart, permission, setPermission, durable, setDurable, models, modelId, model,
    defaultModelId, effort, setEffort, fast, setFast, selectModel, settings, canSteer, queueTask, changingPermission }) {
  const [menu, setMenu] = useState(null);
  const [confirmFullAccess, setConfirmFullAccess] = useState(false);
  const [atState, setAtState] = useState(null);
  const [atIndex, setAtIndex] = useState(0);
  const [fileCache, setFileCache] = useState({ projectId: null, files: null });
  const [dragging, setDragging] = useState(false);
  const dragDepth = useRef(0);
  const box = useRef(null);
  const inputRef = useRef(null);
  const permissionButton = useRef(null);
  const choice = permissionOptions.find(option => option.id === permission) || permissionOptions.find(option => option.id === 'assist');
  const levels = model?.effortLevels || [];
  const tick = Math.max(0, levels.indexOf(effort));
  const atMatches = atState && fileCache.projectId === project?.id && fileCache.files
    ? rankFiles(fileCache.files, atState.query)
    : [];

  useEffect(() => {
    function dismiss(event) {
      if (!box.current?.contains(event.target)) setMenu(null);
    }
    function keydown(event) {
      if (event.key === 'Escape' && menu) {
        setMenu(null);
        box.current?.querySelector('[aria-expanded="true"]')?.focus();
      }
      if (event.ctrlKey && event.shiftKey && event.code === 'KeyM' && !event.repeat
          && !document.querySelector('dialog:modal') && !run) {
        event.preventDefault();
        setMenu(current => current === 'reasoning' || current === 'models' ? null : 'reasoning');
      }
    }
    document.addEventListener('pointerdown', dismiss);
    document.addEventListener('keydown', keydown);
    return () => {
      document.removeEventListener('pointerdown', dismiss);
      document.removeEventListener('keydown', keydown);
    };
  }, [menu, run]);

  useEffect(() => {
    setMenu(null);
    setAtState(null);
  }, [project?.id, run]);

  useEffect(() => {
    if (!atState || !project?.id || !loadProjectFiles) return;
    if (fileCache.projectId === project.id && fileCache.files) return;
    let active = true;
    const pid = project.id;
    loadProjectFiles(pid).then(files => {
      if (active) setFileCache({ projectId: pid, files: Array.isArray(files) ? files : [] });
    });
    return () => { active = false; };
  }, [atState, project?.id, loadProjectFiles, fileCache.projectId, fileCache.files]);

  function applyAtSelection(selectedFile) {
    if (!atState) return;
    const prefix = draft.slice(0, atState.start);
    const suffix = draft.slice(atState.end);
    const replacement = '@' + selectedFile + (suffix.startsWith(' ') ? '' : ' ');
    const nextDraft = (prefix + replacement + suffix).slice(0, 16000);
    const caret = prefix.length + replacement.length;
    setDraft(nextDraft);
    setAtState(null);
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
    setMenu(menu === next ? null : next);
    if (next === 'add' && menu !== 'add') void loadParts();
  }

  function chooseFile(kind) {
    setMenu(null);
    void attach(kind);
  }

  function choosePermission(id) {
    setMenu(null);
    if (id === 'full' && permission !== 'full') {
      setConfirmFullAccess(true);
    } else {
      setPermission(id);
    }
  }

  function finishFullAccess(confirmed) {
    if (confirmed) setPermission('full');
    setConfirmFullAccess(false);
    permissionButton.current?.focus();
  }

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
    onSubmit={event => { setMenu(null); void send(event); }}>
    {dragging && <div className="drop-overlay" aria-live="polite">松开鼠标即可添加文件、图片或文件夹</div>}
    {!!parts.length && <div className="attachment-list">{parts.map(part => {
      const Icon = partIcons[part.kind];
      return <span className="attachment" key={part.id || part.kind + part.source} title={part.source || part.name}>
        <Icon size={15}/><span>{part.name}</span>
        <button type="button" aria-label={'移除 ' + part.name} disabled={!!run} onClick={() => remove(part)}><X size={14}/></button>
      </span>;
    })}</div>}
    {atState && !!atMatches.length && <div className="popover at-file-menu" role="listbox" aria-label="引用项目文件">
      <div className="menu-label">引用项目文件（@path）</div>
      {atMatches.map((file, idx) => <button type="button" role="option" key={file}
        aria-selected={idx === atIndex}
        className={'menu-row' + (idx === atIndex ? ' at-selected' : '')}
        onMouseDown={event => { event.preventDefault(); applyAtSelection(file); }}>
        <FileText size={16}/><span className="menu-copy">{file}</span>
      </button>)}
    </div>}
    <textarea ref={inputRef} rows="2" maxLength={16000} value={draft}
      placeholder={!project ? '先打开项目文件夹' : run ? (queueTask ? '补充当前任务，或排队后续任务' : '补充当前任务，Enter 发送')
        : '和 JHarness 一起工作（输入 @ 引用项目文件，拖放文件或 Ctrl+V 粘贴截图）'}
      aria-label="消息" disabled={!project || loading}
      onPaste={handlePaste}
      onChange={event => {
        const value = event.target.value;
        const caret = event.target.selectionStart;
        setDraft(value);
        const token = !run ? detectAtToken(value, caret) : null;
        setAtState(token);
        setAtIndex(0);
      }}
      onClick={event => {
        if (!run) setAtState(detectAtToken(event.currentTarget.value, event.currentTarget.selectionStart));
      }}
      onKeyDown={event => {
        if (atState && atMatches.length) {
          if (event.key === 'ArrowDown') {
            event.preventDefault();
            setAtIndex(current => (current + 1) % atMatches.length);
            return;
          }
          if (event.key === 'ArrowUp') {
            event.preventDefault();
            setAtIndex(current => (current - 1 + atMatches.length) % atMatches.length);
            return;
          }
          if ((event.key === 'Enter' || event.key === 'Tab') && !event.nativeEvent.isComposing) {
            event.preventDefault();
            applyAtSelection(atMatches[Math.min(atIndex, atMatches.length - 1)]);
            return;
          }
          if (event.key === 'Escape') {
            event.preventDefault();
            setAtState(null);
            return;
          }
        }
        if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
          setMenu(null);
          setAtState(null);
          void send(event);
        }
      }}/>
    <div className="compose-actions">
      <div className="action-group">
        <div className="menu-anchor">
          <button type="button" className="compose-button icon-button" title="添加文件、Skill 或插件" aria-label="添加文件、Skill 或插件"
            aria-expanded={menu === 'add'} disabled={!project || !!run} onClick={() => toggle('add')}><Plus size={21}/></button>
          {menu === 'add' && <div className="popover add-menu" aria-label="添加">
            <div className="menu-label">添加</div>
            <button type="button" className="menu-row" onClick={() => chooseFile('file')}><Paperclip size={17}/>文件</button>
            <button type="button" className="menu-row" onClick={() => chooseFile('folder')}><FolderOpen size={17}/>文件夹</button>
            <button type="button" className="menu-row" onClick={() => chooseFile('image')}><Image size={17}/>图片</button>
            {['skill', 'plugin'].map(kind => {
              const entries = availableParts?.filter(part => part.kind === kind);
              const Icon = partIcons[kind];
              return <React.Fragment key={kind}>
                <div className="menu-label">{kind === 'skill' ? 'Skills' : '插件'}</div>
                {entries?.length ? entries.map(part => <button type="button" className="menu-row" key={part.source}
                  onClick={() => { addPart(part); setMenu(null); }}><Icon size={17}/>{part.name}</button>)
                  : <div className="menu-empty">{entries ? '当前项目暂无可用' + (kind === 'skill' ? ' Skill' : '插件') : '正在加载…'}</div>}
              </React.Fragment>;
            })}
          </div>}
        </div>
        <div className="menu-anchor">
          <button type="button" ref={permissionButton} className="compose-button permission-button" disabled={!!run && changingPermission}
            aria-expanded={menu === 'permission'} onClick={() => toggle('permission')}>
            <choice.Icon size={17}/>{choice.label}
          </button>
          {menu === 'permission' && <div className="popover permission-menu" aria-label="选择审批方式">
            <div className="menu-label">应如何批准操作？</div>
            {permissionOptions.map(({ id, label, description, Icon }) =>
              <button type="button" className={'menu-row mode-' + id} key={id} aria-pressed={id === permission}
                onClick={() => choosePermission(id)}>
                <Icon size={19}/><span className="menu-copy">{label}<small>{description}</small></span>
                {id === permission && <Check size={18}/>}
              </button>)}
          </div>}
        </div>
        {setDurable && <button type="button" className="compose-button durable-button"
          title={durable ? '可续跑已开启：支持排队后续任务，中断或挂起后可无缝继续（可与任意审批模式组合）' : '开启可续跑：支持排队后续任务与断电续跑，可与任意审批模式同时开启'}
          aria-label="可续跑模式" aria-pressed={!!durable} disabled={!project || !!run}
          onClick={() => setDurable(!durable)}>
          <History size={16}/>可续跑
        </button>}
      </div>
      <div className="action-group">
        {!!model && <div className="menu-anchor">
          <button type="button" className="compose-button icon-button speed-button"
            title={fast ? '快速模式已开启' : '设置生成速度'} aria-label="设置生成速度"
            aria-expanded={menu === 'speed'} aria-pressed={fast} disabled={!!run} onClick={() => toggle('speed')}>
            <Zap size={17}/>
          </button>
          {menu === 'speed' && <div className="popover speed-menu right-menu" aria-label="生成速度">
            <div className="menu-label">生成速度</div>
            <button type="button" className="menu-row" aria-pressed={!fast}
              onClick={() => { setFast(false); setMenu(null); }}>
              <span className="menu-copy">标准<small>使用服务商的默认处理档位</small></span>{!fast && <Check size={17}/>}
            </button>
            {model.fastTier ? <button type="button" className="menu-row" aria-pressed={fast}
              onClick={() => { setFast(true); setMenu(null); }}>
              <span className="menu-copy">快速<small>请求服务商快速档位，可能有额外用量费用</small></span>{fast && <Check size={17}/>}
            </button> : <div className="menu-empty">{model.provider === 'deepseek'
              ? 'DeepSeek 官方接口未提供独立快速档位。'
              : '到模型设置配置服务商支持的快速档位。'}</div>}
          </div>}
        </div>}
        <div className="menu-anchor">
          <button type="button" className="compose-button model-button" title="选择推理强度（Ctrl+Shift+M）"
            disabled={!!run} aria-expanded={menu === 'reasoning' || menu === 'models'}
            onClick={() => {
              if (menu === 'models') setMenu(null);
              else toggle(model ? 'reasoning' : 'models');
            }}>
            <span className="model-name">{model?.model || '选择模型'}</span>
            {!!levels.length && <span className="effort-label">{effortLabels[levels[tick]]}</span>}<ChevronDown size={14}/>
          </button>
          {menu === 'reasoning' && <div className="popover reasoning-menu right-menu" aria-label="选择推理强度">
            {!!levels.length && <div className="reasoning-head"><strong>{effortLabels[levels[tick]]}</strong></div>}
            <button type="button" className="model-picker-link" onClick={() => setMenu('models')}>
              {model?.model || '选择模型'}<ChevronRight size={15}/>
            </button>
            {levels.length > 1 ? <div className="reasoning-slider">
              <input type="range" min="0" max={levels.length - 1} step="1" value={tick}
                aria-label="推理强度" aria-valuetext={effortLabels[levels[tick]]}
                style={{ '--progress': (tick * 100 / (levels.length - 1)) + '%' }}
                onChange={event => setEffort(levels[Number(event.target.value)])}/>
              <div className="slider-labels"><span>{effortLabels[levels[0]]}</span><span>{effortLabels[levels.at(-1)]}</span></div>
            </div> : !levels.length && <p className="menu-empty">此模型配置未启用推理档位。</p>}
          </div>}
          {menu === 'models' && <div className="popover model-menu right-menu" aria-label="选择模型">
            <div className="menu-label">选择模型</div>
            {!!models.length && <button type="button" className="menu-row" aria-pressed={!modelId}
              onClick={() => { selectModel(''); setMenu('reasoning'); }}>
              <span className="menu-copy">默认<small>{models.find(value => value.id === defaultModelId)?.model}</small></span>
              {!modelId && <Check size={17}/>}
            </button>}
            {models.map(value => <button type="button" className="menu-row" key={value.id} aria-pressed={modelId === value.id}
              onClick={() => { selectModel(value.id); setMenu('reasoning'); }}>
              <span className="menu-copy">{value.model}<small>{value.provider === 'deepseek' ? 'DeepSeek 官方' : value.baseUrl}</small></span>
              {modelId === value.id && <Check size={17}/>}
            </button>)}
            <button type="button" className="menu-row" onClick={() => { setMenu(null); settings(); }}><Plus size={17}/>管理模型</button>
          </div>}
        </div>
        {run ? <>
          {canSteer && draft.trim() && <>
            {queueTask && <button type="button" className="compose-button icon-button queue-task-button"
              title="排队作为后续任务" aria-label="排队作为后续任务" onClick={queueTask}><ListPlus size={18}/></button>}
            <button type="submit" className="send" aria-label="补充当前任务"><ArrowUp size={20}/></button>
          </>}
          <button type="button" className="send" aria-label="停止" onClick={stop}><Square size={14}/></button>
        </>
          : <button type="submit" className="send" aria-label="发送"
            disabled={!project || (!draft.trim() && !parts.length) || loading || sendBlocked}>
            <ArrowUp size={20}/>
          </button>}
      </div>
    </div>
  </form>
  {confirmFullAccess && <FullAccessDialog finish={finishFullAccess}/>}
  </>;
}

function FullAccessDialog({ finish }) {
  const panel = useRef(null);
  useEffect(() => { panel.current.showModal(); }, []);

  function close(confirmed) {
    panel.current.close();
    finish(confirmed);
  }

  return <dialog ref={panel} className="dialog full-access-dialog"
    aria-labelledby="full-access-title" aria-describedby="full-access-risk"
    onCancel={event => { event.preventDefault(); close(false); }}>
    <h2 id="full-access-title"><TriangleAlert size={22}/>要开启完全访问权限吗？</h2>
    <p>开启后，JHarness 可在当前项目中自动修改文件、运行命令、发起网络请求与调用已启用插件，无需逐次批准（遇到浏览器人工接管等场景仍会暂停等你处理）。</p>
    <p id="full-access-risk">误操作或项目内容中的恶意指令可能导致文件被意外修改、命令被自动执行。你可以随时从输入栏切回其他审批模式。</p>
    <div className="dialog-actions">
      <button type="button" className="secondary" autoFocus onClick={() => close(false)}>取消</button>
      <button type="button" className="confirm-full-access" onClick={() => close(true)}><TriangleAlert size={16}/>确认开启</button>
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
