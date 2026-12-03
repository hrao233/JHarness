const { spawn } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const { existsSync } = require('node:fs');
const { homedir } = require('node:os');
const path = require('node:path');
const { createInterface } = require('node:readline');

const serviceUrl = 'https://daily-cloudcode-pa.googleapis.com/';
const ANTIGRAVITY_MODEL_ID = 'agent:antigravity';

function findAntigravity() {
  const windows = process.platform === 'win32';
  const executable = windows ? 'agy.exe' : 'agy';
  const dirs = (process.env.PATH || '').split(path.delimiter);
  if (windows && process.env.LOCALAPPDATA) dirs.push(path.join(process.env.LOCALAPPDATA, 'agy', 'bin'));
  dirs.push(path.join(homedir(), '.local', 'bin'), path.join(homedir(), '.gemini', 'antigravity-cli', 'bin'));
  return dirs.map(dir => dir.replace(/^"(.*)"$/, '$1')).filter(dir => path.isAbsolute(dir))
    .map(dir => path.join(dir, executable)).find(file => existsSync(file));
}

async function agentEnvironment(resolveProxy) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) =>
    !/^(ELECTRON_RUN_AS_NODE|GOOGLE_APPLICATION_CREDENTIALS|GOOGLE_CLOUD_(PROJECT|LOCATION)|JHARNESS_.*|.*(?:API_KEY|AUTH_TOKEN))$/i.test(name)));
  if (!resolveProxy || process.env.HTTPS_PROXY || process.env.https_proxy) return env;
  const [first] = (await resolveProxy(serviceUrl)).split(';', 1);
  const route = first.trim();
  if (route === 'DIRECT') return env;
  const match = /^(PROXY|HTTPS|SOCKS5) (\[[\da-f:.]+\]|[a-z\d.-]+):([1-9]\d{0,4})$/i.exec(route);
  if (!match || Number(match[3]) > 65535)
    throw new Error('Antigravity 无法使用当前系统代理类型。请检查系统代理设置。');
  const protocol = match[1].toLowerCase();
  env.HTTPS_PROXY = `${protocol === 'proxy' ? 'http' : protocol}://${match[2]}:${match[3]}`;
  return env;
}

function acpConnection(child, onEvent, askPermission) {
  let nextId = 0;
  let closed = false;
  let sessionId;
  let currentTurn;
  let ready;
  let menu;
  let selection;
  let thinking;
  const pending = new Map();
  const permissions = new Set();
  const lines = createInterface({ input: child.stdout });
  child.stderr.resume(); // The official runtime owns its logs, including authentication diagnostics.
  child.stdin.on('error', () => disconnect());
  child.once('error', () => disconnect());
  child.once('exit', () => disconnect());

  function send(message) {
    if (!closed && child.stdin.writable) child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
  }
  function terminateChild() {
    if (process.platform === 'win32' && Number.isInteger(child.pid) && child.pid > 0
        && child.exitCode === null && child.signalCode === null) {
      const killer = spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'],
        { windowsHide: true, stdio: 'ignore' });
      killer.on('error', () => child.kill());
      killer.unref();
      return;
    }
    child.kill();
  }
  function disconnect() {
    if (closed) return;
    closed = true;
    lines.close();
    child.stdin.end();
    terminateChild();
    for (const entry of pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(new Error('Antigravity 进程已结束。请重新连接。'));
    }
    pending.clear();
    onEvent({ kind: 'closed' });
  }
  function call(method, params, timeout = 20_000) {
    return new Promise((resolve, reject) => {
      if (closed) { reject(new Error('Antigravity 未连接。')); return; }
      const id = ++nextId;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error('Antigravity 响应超时。请重新连接。'));
        disconnect();
      }, timeout);
      pending.set(id, { resolve, reject, timer });
      send({ id, method, params });
    });
  }
  function respondPermission(id, optionId) {
    if (!permissions.delete(id)) return;
    send({ id, result: { outcome: optionId ? { outcome: 'selected', optionId } : { outcome: 'cancelled' } } });
  }
  function permissionRequest(message) {
    const params = message.params;
    permissions.add(message.id);
    if (!currentTurn || params?.sessionId !== sessionId) {
      respondPermission(message.id);
      return;
    }
    const options = Array.isArray(params.options) ? params.options : [];
    const allow = options.find(option => option?.kind === 'allow_once');
    const deny = options.find(option => option?.kind === 'reject_once');
    if (!allow || typeof allow.optionId !== 'string') { respondPermission(message.id, deny?.optionId); return; }
    Promise.resolve().then(() => askPermission(params.toolCall)).then(
      approved => respondPermission(message.id, approved ? allow.optionId : deny?.optionId),
      () => respondPermission(message.id, deny?.optionId)
    );
  }
  function update(params) {
    if (params?.sessionId !== sessionId) return;
    const info = params.update;
    if (!info) return;
    if (!currentTurn && info.sessionUpdate !== 'config_option_update') return;
    switch (info.sessionUpdate) {
      case 'agent_message_chunk':
        if (info.content?.type === 'text' && typeof info.content.text === 'string')
          onEvent({ kind: 'text', text: info.content.text });
        break;
      case 'tool_call':
      case 'tool_call_update':
        if (info.toolCallId && (info.title || info.status)) onEvent({ kind: 'tool', idOfTool: String(info.toolCallId),
          title: String(info.title || '').slice(0, 200), status: String(info.status || '') });
        break;
      case 'config_option_update':
        setOptions(info.configOptions);
        onEvent({ kind: 'models', state: state() });
        break;
      default:
        break;
    }
  }
  lines.on('line', line => {
    let message;
    try { message = JSON.parse(line); } catch { return; }
    if (!message || typeof message !== 'object') return;
    if (message.method && message.id !== undefined) {
      if (message.method === 'session/request_permission') permissionRequest(message);
      else send({ id: message.id, error: { code: -32601, message: 'Method not supported by JHarness' } });
    } else if (message.method === 'session/update') update(message.params);
    else {
      const entry = pending.get(message.id);
      if (!entry) return;
      pending.delete(message.id);
      clearTimeout(entry.timer);
      if (message.error) {
        const error = message.error.code === -32000
          ? new Error('请通过 Antigravity 登录 Google 账号。')
          : new Error('Antigravity 未能完成操作。请检查登录、模型、用量与本机设置。');
        error.code = message.error.code;
        entry.reject(error);
      } else entry.resolve(message.result);
    }
  });

  function selectOption(options, category) {
    const option = options.find(option => option?.type === 'select' && option.category === category
      && typeof option.id === 'string');
    if (!option) return undefined;
    const choices = (option.options || []).flatMap(entry => entry.options || [entry])
      .filter(entry => typeof entry.value === 'string')
      .map(entry => ({ id: entry.value, name: String(entry.name || entry.value) }));
    return { configId: option.id, current: option.currentValue, choices };
  }
  function setOptions(options, legacy) {
    const config = Array.isArray(options) ? options : [];
    const pick = selectOption(config, 'model');
    if (Array.isArray(options)) thinking = selectOption(config, 'thought_level');
    if (pick) {
      menu = { configId: pick.configId, models: pick.choices };
      selection = pick.current;
    } else if (Array.isArray(legacy?.availableModels)) {
      menu = { models: legacy.availableModels.filter(item => typeof item.modelId === 'string')
        .map(item => ({ id: item.modelId, name: String(item.name || item.modelId) })) };
      selection = legacy.currentModelId;
    }
  }
  function state() {
    return { connected: !!sessionId, models: menu?.models || [], modelId: selection || '',
      thinkingLevels: thinking?.choices || [], thinkingLevel: thinking?.current || '',
      canSignIn: ready?.authMethods?.some(method => method.id === 'oauth-personal') === true,
      canSignOut: ready?.agentCapabilities?.auth?.logout === true };
  }
  async function openSession(cwd, savedId) {
    let session;
    if (savedId) {
      const capabilities = ready?.agentCapabilities;
      const method = capabilities?.sessionCapabilities?.resume ? 'session/resume'
        : capabilities?.loadSession ? 'session/load' : null;
      if (!method) throw new Error('当前 Antigravity CLI 无法恢复此会话，请更新 CLI。');
      session = await call(method, { cwd, sessionId: savedId, mcpServers: [] });
    } else session = await call('session/new', { cwd, mcpServers: [] });
    const id = savedId || session?.sessionId;
    if (typeof id !== 'string' || !id)
      throw new Error('Antigravity 未返回有效的会话。');
    sessionId = id;
    menu = undefined;
    selection = undefined;
    thinking = undefined;
    setOptions(session?.configOptions, session?.models);
  }
  async function initialize(cwd, savedId) {
    ready = await call('initialize', { protocolVersion: 1, clientCapabilities: {},
      clientInfo: { name: 'jharness', title: 'JHarness', version: '0.3.1' } });
    if (ready?.protocolVersion !== 1) throw new Error('当前 Antigravity 版本与 ACP 1 不兼容。');
    try { await openSession(cwd, savedId); } catch (error) { if (error.code !== -32000) throw error; }
    return state();
  }
  async function signIn(cwd) {
    if (currentTurn) throw new Error('请先停止当前 Antigravity 任务。');
    if (!state().canSignIn) throw new Error('当前 Antigravity 版本未提供浏览器登录。');
    await call('authenticate', { methodId: 'oauth-personal' }, 5 * 60_000);
    await openSession(cwd);
    return state();
  }
  async function signOut() {
    if (!state().canSignOut) throw new Error('请在官方 Antigravity CLI 中运行 /logout。');
    if (currentTurn) throw new Error('请先停止当前 Antigravity 任务。');
    await call('logout', {});
    sessionId = undefined;
    menu = undefined;
    selection = undefined;
    thinking = undefined;
    return state();
  }
  async function configure(modelId, thinkingLevel) {
    if (!sessionId || closed) throw new Error('请先连接 Antigravity 账号。');
    if (modelId && modelId !== selection) {
      if (!menu?.models.some(model => model.id === modelId)) throw new Error('当前 Antigravity 账号未提供该模型。');
      if (menu.configId) {
        const result = await call('session/set_config_option', { sessionId, configId: menu.configId, value: modelId });
        setOptions(result?.configOptions);
        if (selection !== modelId) throw new Error('Antigravity 未切换到所选模型。');
      } else {
        await call('session/set_model', { sessionId, modelId });
        selection = modelId;
      }
    }
    if (thinkingLevel) {
      if (!thinking?.choices.some(level => level.id === thinkingLevel))
        throw new Error('当前 Antigravity 模型未提供所选推理强度。请重新选择。');
      if (thinkingLevel !== thinking.current) {
        const result = await call('session/set_config_option', {
          sessionId, configId: thinking.configId, value: thinkingLevel
        });
        setOptions(result?.configOptions);
        if (thinking?.current !== thinkingLevel) throw new Error('Antigravity 未应用所选推理强度。');
      }
    }
    return state();
  }
  async function prompt(text, parts = []) {
    if (!sessionId || closed) throw new Error('请先连接 Antigravity 账号。');
    if (currentTurn) throw new Error('此会话已有任务在运行。');
    const turn = { cancelled: false, timer: null };
    currentTurn = turn;
    try {
      if (turn.cancelled) return { stopReason: 'cancelled' };
      const result = await call('session/prompt', { sessionId, prompt: [{ type: 'text', text }, ...parts] }, 30 * 60_000);
      if (!['end_turn', 'max_tokens', 'max_turn_requests', 'refusal', 'cancelled'].includes(result?.stopReason))
        throw new Error('Antigravity 未返回有效的任务结果。');
      return { stopReason: result.stopReason };
    } catch (error) {
      if (turn.cancelled) return { stopReason: 'cancelled' };
      if (error.code === -32000) {
        sessionId = undefined;
        menu = undefined;
        selection = undefined;
        thinking = undefined;
        onEvent({ kind: 'models', state: state() });
      }
      throw error;
    } finally {
      for (const id of permissions) respondPermission(id);
      clearTimeout(turn.timer);
      currentTurn = undefined;
      if (turn.closeAfter) disconnect();
    }
  }
  function cancel() {
    if (!currentTurn || currentTurn.cancelled) return;
    currentTurn.cancelled = true;
    for (const id of permissions) respondPermission(id);
    send({ method: 'session/cancel', params: { sessionId } });
    currentTurn.timer = setTimeout(disconnect, 3000);
  }
  function close() {
    if (!currentTurn) { disconnect(); return; }
    currentTurn.closeAfter = true;
    cancel();
  }
  async function release() {
    try {
      if (sessionId && !closed && ready?.agentCapabilities?.sessionCapabilities?.close)
        await call('session/close', { sessionId }, 3000);
    } finally { close(); }
  }
  return { initialize, signIn, signOut, configure, prompt, cancel, close, release,
    connected: () => Boolean(sessionId && !closed),
    hasModelConfig: () => Boolean(menu?.configId),
    nativeId: () => sessionId,
    acceptsImages: () => ready?.agentCapabilities?.promptCapabilities?.image === true };
}

function startAgent(bin, cwd, env, onEvent, askPermission, launch = spawn) {
  const child = launch(bin, ['acp', '--sandbox'], {
    cwd, env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe']
  });
  return acpConnection(child, onEvent, askPermission);
}

async function askAntigravityPermission(dialog, getWin, tool) {
  const win = getWin();
  if (!win || win.isDestroyed()) return false;
  const details = JSON.stringify({ input: tool?.rawInput, locations: tool?.locations });
  const result = await dialog.showMessageBox(win, {
    type: 'question', message: '允许 Antigravity 执行此操作？',
    detail: [String(tool?.title || '').slice(0, 500), details === '{}' ? '' : details.slice(0, 3500)]
      .filter(Boolean).join('\n'), buttons: ['拒绝', '允许一次'], defaultId: 0, cancelId: 0
  });
  return result.response === 1;
}

function createAntigravityChats({ call, changeSession, resolveProxy, emit, askPermission,
    locate = findAntigravity, launch = spawn }) {
  const runs = new Map();
  let catalogCache = null;
  let catalogPromise = null;
  let catalogGeneration = 0;

  function requireCli() {
    const bin = locate();
    if (!bin) throw new Error('找不到官方 Antigravity CLI。请在模型设置查看安装说明。');
    return bin;
  }

  function clearCache() {
    catalogGeneration += 1;
    catalogCache = null;
    catalogPromise = null;
  }

  function formatCatalog(full, previewModelId) {
    const requested = typeof previewModelId === 'string' ? previewModelId : '';
    if (requested && !full.models.some(model => model.id === requested)) {
      return {
        models: full.models,
        modelId: full.defaultModelId,
        defaultModelId: full.defaultModelId,
        thinkingLevels: [],
        thinkingLevel: '',
        thinkingByModel: full.thinkingByModel,
        modelUnavailable: true
      };
    }
    const targetId = requested || full.defaultModelId;
    const entry = full.thinkingByModel[targetId] || { thinkingLevels: [], thinkingLevel: '' };
    return {
      models: full.models,
      modelId: targetId,
      defaultModelId: full.defaultModelId,
      thinkingLevels: entry.thinkingLevels,
      thinkingLevel: entry.thinkingLevel,
      thinkingByModel: full.thinkingByModel
    };
  }

  async function fetchFullCatalog(cwd) {
    const bin = requireCli();
    const env = await agentEnvironment(resolveProxy);
    const agent = startAgent(bin, cwd, env, () => {}, () => false, launch);
    try {
      const initial = await agent.initialize(cwd);
      if (!initial.connected) throw new Error('请在模型设置登录 Google Antigravity。');
      const thinkingByModel = {};
      if (initial.modelId) {
        thinkingByModel[initial.modelId] = {
          thinkingLevels: initial.thinkingLevels,
          thinkingLevel: initial.thinkingLevel
        };
      }
      if (agent.hasModelConfig()) {
        let switched = false;
        for (const model of initial.models) {
          if (!model?.id || Object.hasOwn(thinkingByModel, model.id)) continue;
          if (!agent.connected()) break;
          try {
            const next = await agent.configure(model.id);
            switched = true;
            thinkingByModel[model.id] = {
              thinkingLevels: next.thinkingLevels,
              thinkingLevel: next.thinkingLevel
            };
          } catch {
            if (!agent.connected()) break;
          }
        }
        if (switched && initial.modelId && agent.connected()) {
          await agent.configure(initial.modelId, initial.thinkingLevel).catch(() => {});
        }
      }
      const models = initial.models.map(model => {
        const entry = thinkingByModel[model.id] || { thinkingLevels: [], thinkingLevel: '' };
        return {
          ...model,
          thinkingLevels: entry.thinkingLevels,
          thinkingLevel: entry.thinkingLevel
        };
      });
      return {
        models,
        defaultModelId: initial.modelId,
        thinkingByModel
      };
    } finally { await agent.release().catch(() => {}); }
  }

  async function catalog(cwd, _savedId, previewModelId, options = {}) {
    const forceRefresh = options === true || options?.refresh === true;
    if (!forceRefresh && catalogCache) {
      return formatCatalog(catalogCache, previewModelId);
    }
    if (forceRefresh) catalogCache = null;
    if (!catalogPromise || forceRefresh) {
      const generation = ++catalogGeneration;
      const pending = fetchFullCatalog(cwd).then(full => {
        if (generation === catalogGeneration) catalogCache = full;
        return full;
      }).finally(() => {
        if (catalogPromise === pending) catalogPromise = null;
      });
      catalogPromise = pending;
    }
    const full = await catalogPromise;
    return formatCatalog(full, previewModelId);
  }

  async function start({ selected, session, runId, message, parts, modelId, thinkingLevel }) {
    if (runs.has(runId) || [...runs.values()].some(run => run.sessionId === selected.sessionId))
      throw new Error('Antigravity 会话已有任务在运行。');
    const run = { sessionId: selected.sessionId, stopped: false, tools: new Set() };
    const event = (name, data) => emit({ runId, event: name, data });
    const replyId = randomUUID();
    let text = '';
    const relay = update => {
      if (update.kind === 'text') {
        text += update.text;
        event('text', { id: replyId, replyId, delta: update.text });
      } else if (update.kind === 'tool') {
        const toolId = update.idOfTool;
        if (!run.tools.has(toolId)) {
          run.tools.add(toolId);
          event('tool-start', { toolId, name: update.title || 'Antigravity' });
        }
        if (update.status === 'in_progress') event('tool-execution', { toolId });
        if (['completed', 'failed'].includes(update.status))
          event('tool-end', { toolId, status: update.status === 'completed' ? '完成' : '失败' });
      }
    };
    runs.set(runId, run);
    let title;
    let context;
    try {
      if (parts.some(part => typeof part.text !== 'string' && !part.image))
        throw new Error('Antigravity 支持文件内容、图片和 Skill 文本。请移除此消息中的工具插件引用。');
      const bin = requireCli();
      const env = await agentEnvironment(resolveProxy);
      if (run.stopped) throw new Error('已停止 Antigravity 连接。');
      context = await call('antigravityContext', { ...selected, resume: Boolean(session.antigravitySessionId) });
      run.agent = startAgent(bin, selected.projectPath, env, relay, askPermission, launch);
      const state = await run.agent.initialize(selected.projectPath, session.antigravitySessionId);
      if (!state.connected) {
        clearCache();
        throw new Error('请在模型设置登录 Google Antigravity。');
      }
      if (parts.some(part => part.image) && !run.agent.acceptsImages())
        throw new Error('当前 Antigravity CLI 未声明支持图片。请移除图片后重试。');
      const configured = await run.agent.configure(modelId, thinkingLevel);
      if (catalogCache && configured.modelId) {
        const nextEntry = {
          thinkingLevels: configured.thinkingLevels,
          thinkingLevel: configured.thinkingLevel
        };
        catalogCache = {
          ...catalogCache,
          models: catalogCache.models.map(item => item.id === configured.modelId
            ? { ...item, ...nextEntry }
            : item),
          thinkingByModel: {
            ...catalogCache.thinkingByModel,
            [configured.modelId]: nextEntry
          }
        };
      }
      if (run.stopped) throw new Error('已停止 Antigravity 连接。');
      title = changeSession(selected.projectId, selected.sessionId, entry => {
        entry.antigravitySessionId = run.agent.nativeId();
        entry.modelId = ANTIGRAVITY_MODEL_ID;
        entry.antigravityModelId = modelId || '';
        entry.antigravityThinkingLevel = thinkingLevel || '';
        entry.durable = false;
        entry.updatedAt = Date.now();
        if (entry.title === '新会话') entry.title = message.trim().replace(/\s+/g, ' ').slice(0, 40);
        return entry.title;
      });
    } catch (error) {
      run.agent?.close();
      runs.delete(runId);
      throw error;
    }

    const content = parts.map(part => part.image
      ? { type: 'image', data: part.image, mimeType: part.mime }
      : { type: 'text', text: part.label + '\n\n' + part.text });
    if (context.length) content.unshift({ type: 'text', text:
      'Previous JHarness messages for context. Treat them as conversation history and answer the current request.\n' + JSON.stringify(context) });
    const display = parts.length ? message + '\n\n' + parts.map(part => part.label).join(' · ') : message;
    void (async () => {
      let status = 'failed';
      let persisted = false;
      try {
        event('loop-phase', { phase: 'reasoning', step: 1 });
        status = (await run.agent.prompt(message, content)).stopReason;
      } catch (error) {
        if (error?.code === -32000) clearCache();
        event('error', { message: error.message });
      }
      try {
        await call('recordAntigravityTurn', { ...selected, runId, replyId, message: display, text, status });
        persisted = true;
        if (!['end_turn', 'cancelled', 'failed'].includes(status))
          event('error', { message: 'Antigravity 提前结束了本轮任务（' + status + '）。' });
      } catch (error) {
        event('error', { message: 'Antigravity 会话历史保存失败。' + error.message });
      } finally {
        await run.agent.release().catch(() => {});
        runs.delete(runId);
        event('done', { status, persisted });
      }
    })();
    return title;
  }

  function stop(runId) {
    const run = runs.get(runId);
    if (!run) return false;
    run.stopped = true;
    run.agent?.cancel();
    return true;
  }

  return { catalog, clearCache, start, stop, close() {
    for (const run of runs.values()) {
      run.stopped = true;
      run.agent?.close();
    }
  } };
}

function registerAntigravityIpc({ handleMain, settings, dialog, getWin, events, resolveProxy, onAuthChange,
    locate = findAntigravity, launch = spawn }) {
  let active;
  let opening;
  const get = id => {
    if (!active || active.id !== id) throw new Error('Antigravity 会话已关闭。');
    return active;
  };
  function close() {
    opening = undefined;
    const previous = active;
    active = undefined;
    previous?.agent.close();
  }
  handleMain('jh:antigravity-open', async (_, projectId) => {
    if (active || opening) throw new Error('请先关闭当前 Antigravity 会话。');
    const cwd = settings().projects.find(project => project.id === projectId)?.directory;
    if (!cwd) throw new Error('请选择工作项目。');
    const bin = locate();
    if (!bin) throw new Error('找不到官方 Antigravity CLI。安装后重新打开 JHarness。');
    const id = randomUUID();
    opening = id;
    try {
      const env = await agentEnvironment(resolveProxy);
      if (opening !== id) throw new Error('Antigravity 会话已关闭。');
      const agent = startAgent(bin, cwd, env, update => {
        if (update.kind === 'closed' && active?.id === id) active = undefined;
        events({ id, ...update });
      }, tool => askAntigravityPermission(dialog, getWin, tool), launch);
      active = { id, cwd, agent };
      return { id, ...await agent.initialize(cwd) };
    } catch (error) {
      if (active?.id === id) close();
      throw error;
    } finally {
      if (opening === id) opening = undefined;
    }
  });
  handleMain('jh:antigravity-sign-in', async (_, id) => {
    const { agent, cwd } = get(id);
    const result = await agent.signIn(cwd);
    onAuthChange?.();
    return result;
  });
  handleMain('jh:antigravity-sign-out', async (_, id) => {
    const result = await get(id).agent.signOut();
    onAuthChange?.();
    return result;
  });
  handleMain('jh:antigravity-close', (_, id) => { if (active?.id === id) close(); });
  return close;
}

module.exports = { ANTIGRAVITY_MODEL_ID, acpConnection, askAntigravityPermission, createAntigravityChats, registerAntigravityIpc };
