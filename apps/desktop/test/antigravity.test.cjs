const assert = require('node:assert/strict');
const { EventEmitter, once } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createInterface } = require('node:readline');
const { PassThrough } = require('node:stream');
const { test } = require('node:test');
const React = require('react');
const { renderToStaticMarkup } = require('react-dom/server');
const { ANTIGRAVITY_MODEL_ID, acpConnection, createAntigravityChats, registerAntigravityIpc } = require('../electron/antigravity.cjs');
const { registerConversationIpc } = require('../electron/ipc-conversation.cjs');

function fixture(handle) {
  const child = new EventEmitter();
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.kill = () => {
    if (child.stdout.destroyed) return;
    child.stdout.destroy();
    child.stderr.destroy();
    child.emit('exit');
  };
  createInterface({ input: child.stdin }).on('line', line => handle(JSON.parse(line)));
  const send = message => child.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
  return { child, send, result: (request, value) => send({ id: request.id, result: value }) };
}

const sessionId = 'official-agent-test-session';
function modelOptions(currentValue, levels = [], thinkingLevel = '') {
  const options = [{ id: 'test-model', type: 'select', category: 'model', currentValue,
    options: [{ name: 'Group', options: [{ name: 'Test Flash', value: 'flash' },
      { name: 'Test Pro', value: 'pro' }] }] }];
  if (levels.length) options.push({ id: 'test-thought', type: 'select', category: 'thought_level',
    currentValue: thinkingLevel, options: levels.map(level => ({ value: level, name: level })) });
  return options;
}

test('ACP checks thinking levels after changing models and applies the selection before prompting', async () => {
  let signedIn = false;
  let choice;
  let promptRequest;
  const observed = [];
  const configCalls = [];
  const { child, send, result } = fixture(message => {
    switch (message.method) {
      case 'initialize':
        assert.equal(message.params.protocolVersion, 1);
        assert.deepEqual(message.params.clientCapabilities, {});
        result(message, { protocolVersion: 1, authMethods: [{ id: 'oauth-personal' }],
          agentCapabilities: { auth: { logout: true } } });
        break;
      case 'session/new':
        assert.deepEqual(message.params.mcpServers, []);
        if (!signedIn) send({ id: message.id, error: { code: -32000 } });
        else result(message, { sessionId, configOptions: modelOptions('flash', ['low', 'high'], 'low') });
        break;
      case 'authenticate':
        assert.equal(message.params.methodId, 'oauth-personal');
        signedIn = true;
        result(message, {});
        break;
      case 'session/set_config_option':
        assert.equal(message.params.sessionId, sessionId);
        configCalls.push([message.params.configId, message.params.value]);
        result(message, { configOptions: modelOptions('pro', ['high', 'xhigh'],
          message.params.configId === 'test-model' ? 'high' : message.params.value) });
        break;
      case 'session/prompt':
        promptRequest = message;
        assert.deepEqual(message.params.prompt, [{ type: 'text', text: 'Explain the project' }]);
        for (const id of ['wrong-session', sessionId]) send({ method: 'session/update', params: { sessionId: id,
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'project summary' } } } });
        send({ id: 'one-approval', method: 'session/request_permission', params: { sessionId,
          options: [{ kind: 'allow_always', optionId: 'forever' }, { kind: 'allow_once', optionId: 'once' }],
          toolCall: { title: 'Read project file' } } });
        break;
      case 'logout':
        signedIn = false;
        result(message, {});
        break;
      default:
        choice = message.result.outcome;
        result(promptRequest, { stopReason: 'end_turn' });
    }
  });
  const agent = acpConnection(child, event => observed.push(event), async tool => {
    assert.equal(tool.title, 'Read project file');
    return true;
  });
  try {
    assert.deepEqual(await agent.initialize('C:/example/project'),
      { connected: false, models: [], modelId: '', thinkingLevels: [], thinkingLevel: '', canSignIn: true, canSignOut: true });
    assert.deepEqual((await agent.signIn('C:/example/project')).models.map(model => model.id), ['flash', 'pro']);
    await assert.rejects(agent.configure('pro', 'low'), /未提供所选推理强度/);
    const configured = await agent.configure('pro', 'xhigh');
    assert.deepEqual(configured.thinkingLevels.map(level => level.id), ['high', 'xhigh']);
    assert.equal(configured.thinkingLevel, 'xhigh');
    assert.deepEqual(configCalls, [['test-model', 'pro'], ['test-thought', 'xhigh']]);
    assert.deepEqual(await agent.prompt('Explain the project'), { stopReason: 'end_turn' });
    assert.deepEqual(choice, { outcome: 'selected', optionId: 'once' });
    assert.deepEqual(observed, [{ kind: 'text', text: 'project summary' }]);
    assert.equal((await agent.signOut()).connected, false);
  } finally { agent.close(); }
});

test('ACP cancellation rejects pending permissions and discards a late approval', async () => {
  const pending = new EventEmitter();
  let promptRequest;
  const replies = [];
  const { child, send, result } = fixture(message => {
    switch (message.method) {
      case 'initialize':
        result(message, { protocolVersion: 1 });
        break;
      case 'session/new':
        result(message, { sessionId });
        break;
      case 'session/prompt':
        promptRequest = message;
        send({ id: 'permission', method: 'session/request_permission', params: { sessionId,
          options: [{ kind: 'allow_once', optionId: 'yes' }], toolCall: { title: 'Pending test' } } });
        break;
      case 'session/cancel':
        assert.deepEqual(message.params, { sessionId });
        result(promptRequest, { stopReason: 'cancelled' });
        break;
      default:
        replies.push(message.result.outcome);
    }
  });
  let allow;
  const agent = acpConnection(child, () => {}, () => new Promise(resolve => {
    allow = resolve;
    pending.emit('waiting');
  }));
  try {
    await agent.initialize('C:/example/project');
    const permission = once(pending, 'waiting');
    const turn = agent.prompt('Cancel me');
    await permission;
    agent.cancel();
    assert.deepEqual(await turn, { stopReason: 'cancelled' });
    allow(true);
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(replies, [{ outcome: 'cancelled' }]);
  } finally { agent.close(); }
});

test('missing official CLI is reported without starting a substitute process', async () => {
  const handlers = new Map();
  registerAntigravityIpc({ handleMain: (method, callback) => handlers.set(method, callback),
    settings: () => ({ projects: [{ id: 'test', directory: 'C:/example/project' }] }),
    locate: () => null,
    launch: () => assert.fail('Do not run a substitute process') });
  await assert.rejects(handlers.get('jh:antigravity-open')(null, 'test'), /找不到官方 Antigravity CLI/);
});

test('main chat switches from Antigravity to a native model and resumes Antigravity with new context', async () => {
  const handlers = new Map();
  const events = new EventEmitter();
  const selected = { projectId: 'test', sessionId: 'chat', projectPath: 'C:/example/project' };
  const session = { id: selected.sessionId, title: '新会话' };
  const settings = () => ({ projects: [{ id: selected.projectId, sessions: [session] }] });
  const changeSession = (_, __, update) => update(session);
  const recorded = [];
  const methods = [];
  const native = [];
  const prompts = [];
  const call = async (method, params) => {
    if (method === 'antigravityContext') return params.resume ? [{ role: 'assistant', text: 'Native reply' }] : [];
    if (method === 'chat') { native.push(params); return true; }
    assert.equal(method, 'recordAntigravityTurn');
    recorded.push(params);
    return true;
  };
  const antigravityChats = createAntigravityChats({ call, changeSession,
    locate: () => 'agy', emit: update => events.emit(update.event, update),
    launch: () => {
      const { child, result, send } = fixture(request => {
        methods.push(request.method);
        if (request.method === 'initialize') {
          result(request, { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { resume: {} } } });
        } else if (request.method === 'session/new') {
          result(request, { sessionId });
        } else if (request.method === 'session/resume') {
          assert.equal(request.params.sessionId, sessionId);
          result(request, {});
        } else if (request.method === 'session/prompt') {
          assert.equal(request.params.sessionId, sessionId);
          prompts.push(request.params.prompt);
          send({ method: 'session/update', params: { sessionId, update: {
            sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Reply to ' + request.params.prompt[0].text }
          } } });
          result(request, { stopReason: 'end_turn' });
        }
      });
      return child;
    }
  });
  registerConversationIpc({ handleMain: (name, handler) => handlers.set(name, handler), call,
    context: () => selected, settings, changeSession, antigravityChats, subagentLimit: () => 2,
    conversationModel: options => {
      assert.notEqual(options.modelId, ANTIGRAVITY_MODEL_ID);
      return { model: { provider: 'deepseek', model: 'fixture-deepseek' }, effort: '', fast: false };
    }, activeRuns: new Set() });
  try {
    for (const [runId, message] of [['first-run', 'first message'], ['next-run', 'follow-up']]) {
      const text = once(events, 'text');
      const done = once(events, 'done');
      assert.equal(await handlers.get('jh:chat')(null, selected.projectId, selected.sessionId,
        message, runId, { modelId: ANTIGRAVITY_MODEL_ID }), 'first message');
      assert.equal((await text)[0].data.delta, 'Reply to ' + message);
      assert.deepEqual((await done)[0], { runId, event: 'done', data: { status: 'end_turn', persisted: true } });
      if (runId === 'first-run') {
        await handlers.get('jh:chat')(null, selected.projectId, selected.sessionId,
          'switch providers', 'native-run', { modelId: 'fixture-deepseek' });
        assert.equal(session.modelId, 'fixture-deepseek');
        assert.equal(native[0].model, 'fixture-deepseek');
        assert.equal(native[0].continuesAntigravity, true);
      }
    }
    assert.equal(session.antigravitySessionId, sessionId);
    assert.deepEqual(methods, ['initialize', 'session/new', 'session/prompt', 'initialize', 'session/resume', 'session/prompt']);
    assert.deepEqual(recorded.map(turn => [turn.sessionId, turn.message, turn.text]), [
      ['chat', 'first message', 'Reply to first message'], ['chat', 'follow-up', 'Reply to follow-up']
    ]);
    assert.equal(prompts[0].length, 1);
    assert.match(prompts[1][1].text, /Native reply/);
  } finally { antigravityChats.close(); }
});

test('Windows ACP uses the official install directory and system proxy before a shell restart',
  { skip: process.platform !== 'win32' }, async t => {
    const localAppData = fs.mkdtempSync(path.join(os.tmpdir(), 'jharness-agy-install-'));
    const bin = path.join(localAppData, 'agy', 'bin', 'agy.exe');
    fs.mkdirSync(path.dirname(bin), { recursive: true });
    fs.writeFileSync(bin, '');
    const keys = ['LOCALAPPDATA', 'PATH', 'HTTPS_PROXY'];
    const original = Object.fromEntries(keys.map(key => [key, process.env[key]]));
    t.after(() => {
      for (const key of keys) {
        if (original[key] === undefined) delete process.env[key];
        else process.env[key] = original[key];
      }
      fs.rmSync(localAppData, { recursive: true, force: true });
    });
    process.env.LOCALAPPDATA = localAppData;
    process.env.PATH = localAppData;
    delete process.env.HTTPS_PROXY;

    const handlers = new Map();
    const { child, result } = fixture(message => result(message, message.method === 'initialize'
      ? { protocolVersion: 1 } : { sessionId }));
    const close = registerAntigravityIpc({
      handleMain: (method, callback) => handlers.set(method, callback),
      settings: () => ({ projects: [{ id: 'test', directory: localAppData }] }),
      resolveProxy: async () => 'PROXY 127.0.0.1:1234',
      launch(executable, args, options) {
        assert.equal(executable, bin);
        assert.deepEqual(args, ['acp', '--sandbox']);
        assert.equal(options.env.HTTPS_PROXY, 'http://127.0.0.1:1234');
        return child;
      },
      events: () => {}
    });
    try {
      assert.equal((await handlers.get('jh:antigravity-open')(null, 'test')).connected, true);
    } finally { close(); }
  });

test('jh:antigravity-models previews model-specific thinking levels without mutating saved sessions', async () => {
  const handlers = new Map();
  const session = {
    id: 'chat',
    title: '已有会话',
    antigravitySessionId: sessionId,
    antigravityModelId: 'opus',
    antigravityThinkingLevel: 'medium'
  };
  const methods = [];
  const antigravityChats = createAntigravityChats({
    call: async () => [],
    changeSession: (_, __, update) => update(session),
    locate: () => 'agy',
    emit: () => {},
    launch: () => {
      const { child, result } = fixture(request => {
        methods.push(request.method);
        const allModels = [
          { value: 'neon', name: 'Neon' },
          { value: 'opus', name: 'Opus' },
          { value: 'orchestrator', name: 'Orchestrator' }
        ];
        const buildOptions = (currentModel, levels, currentLevel) => {
          const opts = [{ id: 'model', type: 'select', category: 'model', currentValue: currentModel, options: allModels }];
          if (levels.length) opts.push({
            id: 'thought_level', type: 'select', category: 'thought_level',
            currentValue: currentLevel, options: levels.map(id => ({ value: id, name: id }))
          });
          return opts;
        };
        if (request.method === 'initialize') {
          result(request, { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { resume: {}, close: {} } } });
        } else if (request.method === 'session/new') {
          result(request, { sessionId: 'temp-session', configOptions: buildOptions('neon', ['low', 'medium', 'high', 'xhigh'], 'high') });
        } else if (request.method === 'session/resume') {
          // Simulate real CLI behavior where resume returns the default model instead of the previously selected model.
          result(request, { sessionId, configOptions: buildOptions('neon', ['low', 'medium', 'high', 'xhigh'], 'high') });
        } else if (request.method === 'session/set_config_option') {
          if (request.params.value === 'opus') {
            result(request, { configOptions: buildOptions('opus', ['low', 'medium', 'high'], 'high') });
          } else if (request.params.value === 'orchestrator') {
            result(request, { configOptions: buildOptions('orchestrator', [], '') });
          }
        } else if (request.method === 'session/close') {
          result(request, {});
        }
      });
      return child;
    }
  });
  registerConversationIpc({
    handleMain: (name, handler) => handlers.set(name, handler),
    call: async () => [],
    context: () => ({ projectId: 'test', sessionId: 'chat', projectPath: 'C:/example/project' }),
    settings: () => ({ projects: [{ id: 'test', directory: 'C:/example/project', sessions: [session] }] }),
    changeSession: (_, __, update) => update(session),
    antigravityChats,
    subagentLimit: () => 2,
    conversationModel: () => assert.fail('native model should not be used'),
    activeRuns: new Set()
  });
  try {
    // 1. Even when modelId matches session.antigravityModelId, preview queries that model's exact thinking levels
    //    using a temporary session and keeps defaultModelId as the CLI's default model.
    const opus = await handlers.get('jh:antigravity-models')(null, 'test', 'chat', 'opus');
    assert.equal(opus.modelId, 'opus');
    assert.equal(opus.defaultModelId, 'neon');
    assert.deepEqual(opus.thinkingLevels.map(level => level.id), ['low', 'medium', 'high']);
    assert.equal(opus.thinkingLevel, 'high');
    assert.ok(!methods.includes('session/resume'));

    // 2. Models without thought_level return an empty thinkingLevels list.
    const orchestrator = await handlers.get('jh:antigravity-models')(null, 'test', 'chat', 'orchestrator');
    assert.equal(orchestrator.modelId, 'orchestrator');
    assert.equal(orchestrator.defaultModelId, 'neon');
    assert.deepEqual(orchestrator.thinkingLevels, []);
    assert.equal(orchestrator.thinkingLevel, '');

    // 3. Retired/unknown models return modelUnavailable while preserving the full model list for recovery.
    const retired = await handlers.get('jh:antigravity-models')(null, 'test', 'chat', 'retired-model');
    assert.equal(retired.modelUnavailable, true);
    assert.deepEqual(retired.models.map(model => model.id), ['neon', 'opus', 'orchestrator']);
    assert.deepEqual(retired.thinkingLevels, []);

    // 4. Empty modelId ("Current Antigravity model") inspects the saved session via session/resume.
    const current = await handlers.get('jh:antigravity-models')(null, 'test', 'chat', '');
    assert.equal(current.modelId, 'neon');
    assert.equal(current.defaultModelId, 'neon');
    assert.deepEqual(current.thinkingLevels.map(level => level.id), ['low', 'medium', 'high', 'xhigh']);
    assert.ok(methods.includes('session/resume'));
  } finally { antigravityChats.close(); }
});

test('jh:chat applies and persists selected Antigravity model and thinking level', async () => {
  const handlers = new Map();
  const events = new EventEmitter();
  const selected = { projectId: 'test', sessionId: 'chat', projectPath: 'C:/example/project' };
  const session = { id: selected.sessionId, title: '新会话' };
  const configCalls = [];
  const antigravityChats = createAntigravityChats({
    call: async method => (method === 'antigravityContext' ? [] : true),
    changeSession: (_, __, update) => update(session),
    locate: () => 'agy',
    emit: update => events.emit(update.event, update),
    launch: () => {
      const { child, result, send } = fixture(request => {
        if (request.method === 'initialize') {
          result(request, { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { close: {} } } });
        } else if (request.method === 'session/new') {
          result(request, { sessionId, configOptions: modelOptions('flash', ['low', 'high'], 'low') });
        } else if (request.method === 'session/set_config_option') {
          configCalls.push([request.params.configId, request.params.value]);
          result(request, { configOptions: modelOptions('pro', ['high', 'xhigh'],
            request.params.configId === 'test-model' ? 'high' : request.params.value) });
        } else if (request.method === 'session/prompt') {
          send({ method: 'session/update', params: { sessionId, update: {
            sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Configured reply' }
          } } });
          result(request, { stopReason: 'end_turn' });
        } else if (request.method === 'session/close') {
          result(request, {});
        }
      });
      return child;
    }
  });
  registerConversationIpc({
    handleMain: (name, handler) => handlers.set(name, handler),
    call: async () => true,
    context: () => selected,
    settings: () => ({ projects: [{ id: selected.projectId, directory: selected.projectPath, sessions: [session] }] }),
    changeSession: (_, __, update) => update(session),
    antigravityChats,
    subagentLimit: () => 2,
    conversationModel: () => assert.fail('native model should not be used'),
    activeRuns: new Set()
  });
  try {
    const done = once(events, 'done');
    await handlers.get('jh:chat')(null, selected.projectId, selected.sessionId, 'hello', 'run-thinking', {
      modelId: ANTIGRAVITY_MODEL_ID,
      antigravityModelId: 'pro',
      antigravityThinkingLevel: 'xhigh'
    });
    assert.deepEqual((await done)[0].data, { status: 'end_turn', persisted: true });
    assert.deepEqual(configCalls, [['test-model', 'pro'], ['test-thought', 'xhigh']]);
    assert.equal(session.antigravityModelId, 'pro');
    assert.equal(session.antigravityThinkingLevel, 'xhigh');
  } finally { antigravityChats.close(); }
});

test('Composer renders Antigravity agent badge with localized thinking level', async () => {
  const { createServer } = await import('vite');
  const vite = await createServer({ configFile: false, server: { middlewareMode: true, hmr: false, watch: null } });
  try {
    const { Composer } = await vite.ssrLoadModule('/apps/ui/src/Composer.jsx');
    const { antigravityAgent } = await vite.ssrLoadModule('/apps/ui/src/model-connection.js');
    const { translator } = await vite.ssrLoadModule('/apps/ui/src/locale.js');
    const baseProps = {
      draft: '', setDraft: () => {}, project: { id: 'p1' }, loading: false, sendBlocked: false,
      run: null, send: () => {}, stop: () => {}, parts: [], remove: () => {}, attach: () => {},
      availableParts: [], loadParts: () => {}, addPart: () => {}, permission: 'assist',
      setPermission: () => {}, durable: false, setDurable: null, models: [antigravityAgent],
      modelId: antigravityAgent.id, model: antigravityAgent, sessionId: 's1',
      loadAntigravityModels: async () => ({ models: [], modelId: '', thinkingLevels: [], thinkingLevel: '' }),
      antigravityModelId: 'gemini-4-neon', selectAntigravityModel: () => {},
      antigravityThinkingLevel: 'xhigh', selectAntigravityThinking: () => {},
      defaultModelId: '', effort: '', setEffort: () => {}, fast: false, setFast: () => {},
      selectModel: () => {}, settings: () => {}, canSteer: false, queueTask: null, changingPermission: false
    };
    const zhHtml = renderToStaticMarkup(React.createElement(Composer, { ...baseProps, t: translator('zh') }));
    assert.match(zhHtml, /Google Antigravity/);
    assert.match(zhHtml, /<span class="effort-label">很高<\/span>/);
    const enHtml = renderToStaticMarkup(React.createElement(Composer, { ...baseProps, t: translator('en') }));
    assert.match(enHtml, /<span class="effort-label">Very high<\/span>/);
  } finally {
    await vite.close();
  }
});

test('Antigravity selection falls back cleanly in commit generation and explains durable task limitation', async () => {
  const { registerIpcWorkspace } = require('../electron/ipc-workspace.cjs');
  const workspaceHandlers = new Map();
  const calls = [];
  registerIpcWorkspace({
    handleMain: (name, handler) => workspaceHandlers.set(name, handler),
    settings: () => ({ projects: [{ id: 'p1', directory: 'C:/example/project', sessions: [] }] }),
    git: async (_, args) => ({ stdout: args.includes('status') ? '## main\n M README.md\n' : '+hello\n' }),
    conversationModel: options => {
      assert.equal(options.modelId, '');
      return { model: { provider: 'deepseek', model: 'deepseek-flash', key: 'fake' } };
    },
    call: async (method, params) => { calls.push({ method, params }); return { message: 'chore: update readme' }; }
  });
  const generated = await workspaceHandlers.get('jh:git-commit-message')(null, 'p1', ANTIGRAVITY_MODEL_ID);
  assert.equal(generated.message, 'chore: update readme');
  assert.equal(calls[0].method, 'generateCommitMessage');
  assert.equal(calls[0].params.model, 'deepseek-flash');

  const convHandlers = new Map();
  registerConversationIpc({
    handleMain: (name, handler) => convHandlers.set(name, handler),
    call: async () => assert.fail('Should not call backend when Antigravity is selected for durable tasks'),
    context: () => ({ projectId: 'p1', sessionId: 's1', projectPath: 'C:/example/project' }),
    settings: () => ({ projects: [{ id: 'p1', sessions: [{ id: 's1', title: 'Test' }] }] }),
    conversationModel: () => assert.fail('Should not resolve Antigravity through conversationModel'),
    activeRuns: new Set()
  });
  await assert.rejects(
    convHandlers.get('jh:resume-task')(null, 'p1', 's1', 't1', 'r1', {}, { modelId: ANTIGRAVITY_MODEL_ID }),
    /可续跑任务仅支持常规模型/
  );
  await assert.rejects(
    convHandlers.get('jh:reconcile-task')(null, 'p1', 's1', 't1', 'r1', {}, {}, { modelId: ANTIGRAVITY_MODEL_ID }),
    /可续跑任务仅支持常规模型/
  );
  await assert.rejects(
    convHandlers.get('jh:queue-task')(null, 'p1', 's1', 'hello', 'r1', { modelId: ANTIGRAVITY_MODEL_ID }),
    /可续跑任务仅支持常规模型/
  );
});
