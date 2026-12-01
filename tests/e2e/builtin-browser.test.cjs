const { before, test } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID, createHash } = require('node:crypto');
const { once } = require('node:events');
const { createServer } = require('node:http');
const { spawn } = require('node:child_process');
const { createInterface } = require('node:readline');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { WebSocket } = require('ws');

let searchForm;
before(async () => {
  const { build } = await import('vite');
  const [bundle] = await build({ configFile: false, logLevel: 'error', define: { 'process.env.NODE_ENV': '"production"' },
    build: { write: false, lib: { entry: path.resolve(__dirname,'../fixtures/browser-host/search-form.jsx'),
      name: 'SearchForm', formats: ['iife'] } } });
  searchForm = bundle.output[0].code;
});

function assertPng(png) {
  assert.equal(png.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
  assert.equal(png.toString('ascii', 12, 16), 'IHDR');
  assert.ok(png.readUInt32BE(16) > 0 && png.readUInt32BE(20) > 0, 'PNG must have nonzero dimensions');
  assert.equal(png.toString('ascii', png.length - 8, png.length - 4), 'IEND');
}

test('parking window returns consecutive PNGs when CDP surface capture stalls', { timeout: 30000 }, async t => {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'jharness-browser-capture-'));
  const server = createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end('<title>Hidden capture fixture</title><body style="background:#19553a"><h1>Capture me</h1></body>');
  });
  const host = spawn(require('electron'), ['tests/fixtures/browser-host/main.cjs', '--stall-surface-capture', temp],
    { windowsHide: true });
  const exited = once(host, 'exit');
  let socket;
  t.after(async () => {
    socket?.terminate();
    const kill = setTimeout(() => host.kill(), 3000);
    await fs.writeFile(path.join(temp, 'stop-host'), '');
    await exited;
    clearTimeout(kill);
    server.closeAllConnections();
    server.close();
    await fs.rm(temp, { recursive: true, force: true, maxRetries: 8, retryDelay: 150 });
  });
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  const lines = createInterface({ input: host.stdout });
  const endpoint = await Promise.race([
    (async () => {
      for await (const line of lines) if (line.startsWith('{"url":')) return JSON.parse(line).url;
      throw Error('Browser host closed its output before registering the bridge');
    })(),
    exited.then(([code]) => { throw Error('Browser host exited before registering the bridge: ' + code); })
  ]);
  socket = new WebSocket(endpoint);
  await once(socket, 'open', { signal: t.signal });
  let id = 0;
  async function send(method, params = {}) {
    const reply = once(socket, 'message', { signal: AbortSignal.timeout(6000) })
      .catch(error => { throw Error(method + ' did not return a response', { cause: error }); });
    socket.send(JSON.stringify({ id: ++id, method, params }));
    const response = JSON.parse((await reply)[0]);
    assert.equal(response.id, id);
    assert.equal(response.error, undefined, JSON.stringify(response.error));
    return response.result;
  }
  // The fixture never lays out or detaches the browser pane.
  const navigation = await send('Page.navigate', { url: 'http://127.0.0.1:' + server.address().port });
  assert.equal(navigation.errorText, undefined);
  const deadline = Date.now() + 5000;
  while (!(await send('Runtime.evaluate', {
    expression: 'document.readyState === "complete" && document.title === "Hidden capture fixture"'
  })).result.value) {
    assert.ok(Date.now() < deadline, 'Capture fixture did not finish loading');
    await new Promise(resolve => setTimeout(resolve, 30));
  }
  for (let i = 0; i < 12; i++) {
    if (i === 10) {
      // Make the native copy return empty once so the frame refresh path runs.
      await send('Runtime.evaluate', { expression: 'history.replaceState(null, "", "#empty-capture")' });
    } else if (i === 11) {
      await send('Runtime.evaluate', { expression: 'history.replaceState(null, "", location.pathname)' });
    }
    const { data } = await send('Page.captureScreenshot', { format: 'png', fromSurface: true });
    assertPng(Buffer.from(data, 'base64'));
  }
});

for (const scenario of ['hash', 'ask', 'durable', 'crash', 'cli', 'dev-server-ask', 'dev-server-durable']) test('browser workflow with ' + scenario,
  { timeout: scenario === 'crash' ? 240000 : 150000 }, async t => {
    const cli = scenario === 'cli';
    const installed = ['ProgramFiles(x86)', 'ProgramFiles', 'LOCALAPPDATA'].some(key =>
      process.env[key] && ['Microsoft/Edge/Application/msedge.exe','Google/Chrome/Application/chrome.exe']
        .some(file => require('node:fs').existsSync(path.join(process.env[key],file))));
    if (cli && !installed) {
      assert.ok(!process.env.CI, 'The Windows CI runner must provide Edge or Chrome for the CLI fallback test');
      return t.skip('CLI fallback requires an installed Edge or Chrome');
    }
    const devServer = scenario.startsWith('dev-server-');
    const hash = scenario === 'hash';
    const permission = scenario === 'crash' ? 'durable' : hash ? 'ask' : scenario.replace('dev-server-', '');
    const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'jharness-browser-'));
    const projectId = randomUUID(), sessionId = randomUUID(), runId = randomUUID();
    const requests = [], approvals = [], steps = [];
    let devPort;
    const devHost = scenario === 'dev-server-durable' ? '::1' : '127.0.0.1';
    const devOrigin = () => 'http://' + (devHost === '::1' ? '[::1]' : devHost) + ':' + devPort;
    if (devServer) {
      const probe = createServer();
      await new Promise(resolve => probe.listen(0, devHost, resolve));
      devPort = probe.address().port;
      await new Promise(resolve => probe.close(resolve));
      await fs.writeFile(path.join(temp, 'dev.cjs'), `require('node:http').createServer((req, res) => {
        res.setHeader('content-type', 'text/html');
        res.end('<title>Fixture ready</title><button onclick="document.title=&quot;Verified in browser&quot;">Verify</button>');
      }).listen(Number(process.argv[2]), process.argv[3], () => console.log('Fixture listening'));`);
    }
    const server = createServer(async (req, res) => {
      if (req.url === '/slides') {
        res.writeHead(200, { 'content-type': 'text/html;charset=utf-8' });
        return res.end(`<title>Slide 1</title><a href="#2">Next slide</a><h1>Slide 1</h1>
          <script>
            addEventListener('hashchange', () => {
              document.querySelector('h1').textContent = document.title = 'Slide ' + location.hash.slice(1);
            });
          </script>`);
      }
      if (req.url === '/fixture') {
        res.writeHead(200, { 'content-type': 'text/html;charset=utf-8' });
        return res.end('<title>Form fixture</title><main></main><script src="/search-form.js"></script>'
          + '<script>console.error("fixture-console")</script>'
          + '<iframe src="http://127.0.0.3:' + server.address().port + '/embed"></iframe>');
      }
      if (req.url === '/search-form.js') {
        res.writeHead(200, { 'content-type': 'application/javascript' });
        return res.end(searchForm);
      }
      if (req.url === '/results?q=Orchid+verification') {
        // Hold the outgoing document, then keep the result document in "loading" while parsing.
        await new Promise(resolve => setTimeout(resolve, 200));
        res.writeHead(200, { 'content-type': 'text/html;charset=utf-8' });
        res.write('<title>Loading</title><body>');
        await new Promise(resolve => setTimeout(resolve, 200));
        return res.end('<script>setTimeout(() => {document.title="Submitted";document.body.textContent="Orchid verification result"},60)</script>');
      }
      if (req.method !== 'POST') { res.writeHead(404); return res.end(); }
      let raw = '';
      for await (const chunk of req) raw += chunk;
      const body = JSON.parse(raw);
      requests.push(body);
      const names = body.tools?.map(tool => tool.function.name) || [];
      const results = body.messages.filter(m => m.role === 'tool');
      const child = names.includes('browser_snapshot');
      const plan = child ? [
        ['browser_snapshot', {}], ['browser_fill', { ref: 1, value: 'Orchid verification' }],
        scenario === 'durable' || cli ? ['browser_press_key', { key: 'Enter', ref: 1 }] : ['browser_click', { ref: 2 }],
        ['browser_snapshot', {}], ['browser_screenshot', {}],
        ['browser_request_user_takeover', { reason: '请核对结果' }],
        ['browser_navigate', { url: 'https://denied.invalid/test' }],
        ['browser_navigate', { url: 'https://denied.invalid/retry' }]
      ] : [['browser_task', { task: 'Submit the fixture form and verify it', start_url: origin + '/fixture' }]];
      let step = plan[results.length];
      if (hash) {
        const workflow = child ? [
          ['browser_snapshot', {}], ['browser_click', { ref: 1 }],
          ['browser_click', { ref: 1 }], ['browser_snapshot', {}],
          ['browser_screenshot', {}], ['browser_screenshot', {}], ['browser_screenshot', {}]
        ] : [['browser_task', { task: 'Advance to slide 2 and capture it', start_url: origin + '/slides#1' }]];
        step = workflow[results.length];
      }
      if (devServer) {
        const id = !child && results[0]?.content.match(/process_id: (bg_\w+)/)?.[1];
        const workflow = child ? [
          ['browser_snapshot', {}], ['browser_click', { ref: 1 }]
        ] : [
          ['start_background_command', { command: 'node dev.cjs ' + devPort + ' ' + devHost, wait_for_port: devPort }],
          ['browser_task', { task: 'Click Verify', start_url: results[0]?.content.match(/可用 browser_task 访问 (https?:\/\/[^)]+)/)?.[1] }],
          ['read_background_command', { process_id: id }],
          ['stop_background_command', { process_id: id }]
        ];
        step = workflow[results.length];
      }
      const delta = step && names.length ? { role: 'assistant', tool_calls: [{ index: 0, type: 'function',
        id: (child ? 'child' : 'main') + results.length, function: { name: step[0], arguments: JSON.stringify(step[1]) } }] }
        : { role: 'assistant', content: child ? 'Finished fixture' : 'Main finished' };
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end('data: ' + JSON.stringify({ id: randomUUID(), model: 'fixture', object: 'chat.completion.chunk',
        choices: [{ index: 0, delta, finish_reason: delta.tool_calls ? 'tool_calls' : 'stop' }] }) + '\n\ndata: [DONE]\n\n');
    });
    // A second loopback address exercises the external-origin gate without a public network request.
    const address = cli ? '127.0.0.1' : '127.0.0.2';
    await new Promise((resolve, reject) => server.once('error',reject).listen(0,address,resolve));
    const origin = 'http://' + address + ':' + server.address().port;
    if (cli) {
      const data = path.join(temp,'data');
      const child = spawn(process.execPath, ['apps/cli/jharness-cli.cjs','run','Verify local form','--json','--project',temp], {
        windowsHide: true, env: { ...process.env, JHARNESS_PROVIDER:'compatible', JHARNESS_MODEL:'fixture',
          JHARNESS_API_KEY:'fixture', JHARNESS_BASE_URL:origin + '/v1', JHARNESS_DATA_DIR:data,
          JHARNESS_BROWSER_WS_URL:'', JHARNESS_BROWSER_PORT:'' }
      });
      let errors = '';
      child.stderr.on('data', b => { errors += b; });
      child.stdout.resume();
      try {
        assert.equal((await once(child,'exit',{signal:t.signal}))[0], 0, errors);
        const main = requests.findLast(r => r.tools?.some(t => t.function.name === 'browser_task'));
        const output = main.messages.findLast(m => m.role === 'tool').content;
        assert.match(output, /需要人工介入/, output);
        const facts = JSON.parse(output.split('[BROWSER_HOST_FACTS]').at(-1));
        assert.equal(facts.finalTitle,'Submitted');
        assert.equal(facts.screenshotArtifacts.length,1);
        const profiles = path.join(data,'workspaces','browser-profiles');
        const [project] = await fs.readdir(profiles);
        const marker = await fs.readFile(path.join(profiles,project,'DevToolsActivePort'),'utf8');
        await assert.rejects(fetch('http://127.0.0.1:' + marker.split(/\s/)[0] + '/json/version'));
      } finally {
        child.kill(); server.closeAllConnections(); server.close();
        await fs.rm(temp,{recursive:true,force:true,maxRetries:10,retryDelay:150});
      }
      return;
    }
    const host = spawn(require('electron'), ['tests/fixtures/browser-host/main.cjs', path.join(temp, 'electron')], { windowsHide: true });
    const launch = () => spawn('runtime/bin/java.exe', ['-jar','apps/backend/target/jharness-backend.jar',path.join(temp,'data')], { windowsHide: true });
    let java = launch();
    let stderr = '';
    for (const child of [java, host]) child.stderr.on('data', data => { stderr = (stderr + data).slice(-6000); });
    const exits = [java, host].map(child => once(child, 'exit'));
    t.after(async () => {
      java.stdin.end(); await fs.writeFile(path.join(temp, 'electron', 'stop-host'), '');
      const kill = setTimeout(() => { java.kill(); host.kill(); }, 3000);
      await Promise.all(exits); clearTimeout(kill);
      server.closeAllConnections(); server.close();
      await fs.rm(temp, { recursive:true, force:true, maxRetries:8, retryDelay:150 });
    });
    const pending = new Map();
    function call(method, params) {
      const id = randomUUID();
      return new Promise((resolve, reject) => {
        pending.set(id, response => response.error ? reject(Error(response.error)) : resolve(response.result));
        java.stdin.write(JSON.stringify({ id, method, params }) + '\n');
      });
    }
    function watch() {
      const lines = createInterface({ input: java.stdout });
      return new Promise((resolve,reject) => {
      lines.on('line', line => {
        const m = JSON.parse(line);
        if (pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
        if (m.event === 'browser') steps.push(m.data);
        if (m.event === 'error') reject(Error(m.data.message));
        if (m.event === 'approval') {
          approvals.push(m.data);
          if (scenario === 'crash' && m.data.operation === 'browser_takeover') {
            java.kill();
            resolve();
            return;
          }
          (async () => {
            if (permission === 'durable') {
              const live = await call('task', { projectId,sessionId });
              assert.equal(live.liveRunId,runId);
              assert.equal(live.approvals[0].operation,m.data.operation);
            }
            await call('approve', { runId: m.runId, approvalId:m.data.id, allow: m.data.path !== 'https://denied.invalid' });
          })().catch(reject);
        }
        if (m.event === 'done' && devServer && m.data.status === 'suspended') {
          (async () => {
            const context = { projectId, sessionId, projectPath: temp };
            const task = await call('task', context);
            assert.equal(task.approvals.length, 1);
            const [approval] = task.approvals;
            assert.equal(approval.operation, 'start_background_command');
            assert.ok(approval.after.includes('node dev.cjs ' + devPort));
            assert.deepEqual(await call('listBackgroundProcesses', { projectId }), []);
            approvals.push(approval);
            await call('resumeTask', { ...context, turnId: task.turnId, runId: randomUUID(),
              provider: 'compatible', model: 'fixture', key: 'fixture', baseUrl: origin + '/v1',
              answers: { [approval.id]: true } });
          })().catch(reject);
        } else if (m.event === 'done') resolve();
      });
      });
    }
    const done = watch();
    const hostLines = createInterface({ input:host.stdout });
    const endpoint = await new Promise((resolve,reject) => {
      host.once('exit', () => reject(Error(stderr)));
      hostLines.on('line', line => { if (line.startsWith('{"url":')) resolve(JSON.parse(line).url); });
    });
    await call('configureBrowserBridge', { projectId, url:endpoint });
    await call('chat', { projectId, sessionId, projectPath:temp, runId, permission, provider:'compatible',
      model:'fixture', key:'fixture', baseUrl:origin + '/v1', message:'Verify form in browser' });
    await done;
    if (hash) {
      const output = requests.findLast(r => r.tools?.some(tool => tool.function.name === 'browser_task'))
        .messages.findLast(m => m.role === 'tool').content;
      assert.doesNotMatch(output, /浏览器任务未完成|页面已更改/, output);
      const results = requests.findLast(r => r.tools?.some(tool => tool.function.name === 'browser_snapshot'))
        .messages.filter(m => m.role === 'tool').map(m => m.content);
      assert.equal(JSON.parse(results[0]).url, origin + '/slides#1');
      assert.equal(results[1], '已点击');
      assert.match(results[2], /元素编号已失效/);
      assert.equal(JSON.parse(results[3]).url, origin + '/slides#2');
      assert.equal(JSON.parse(results[3]).title, 'Slide 2');
      for (let i = 4; i < 7; i++) assert.equal(JSON.parse(results[i]).length, i - 3);
      const facts = JSON.parse(output.split('[BROWSER_HOST_FACTS]').at(-1));
      assert.equal(facts.finalUrl, origin + '/slides#2');
      assert.equal(facts.finalTitle, 'Slide 2');
      assert.deepEqual(facts.visitedOrigins, [origin]);
      assert.deepEqual(approvals.map(a => a.operation), ['browser_origin']);
      assert.equal(facts.screenshotArtifacts.length, 4);
      for (const entry of facts.screenshotArtifacts) {
        const stored = await call('taskArtifact', { projectId, sessionId, artifactId: entry.artifactId });
        const png = await fs.readFile(stored.filePath);
        assertPng(png);
        assert.equal(createHash('sha256').update(png).digest('hex'), entry.sha256);
      }
      return;
    }
    if (devServer) {
      const results = requests.findLast(r => r.tools?.some(tool => tool.function.name === 'browser_task'))
        .messages.filter(m => m.role === 'tool').map(m => m.content);
      assert.equal(results.length, 4);
      assert.match(results[0], /LISTENING/);
      assert.ok(results[0].includes(devOrigin()));
      const facts = JSON.parse(results[1].split('[BROWSER_HOST_FACTS]').at(-1));
      assert.equal(facts.finalTitle, 'Verified in browser');
      assert.ok(facts.screenshotArtifacts.length);
      assert.match(results[2], /Fixture listening/);
      assert.match(results[3], /STOPPED/);
      const [service] = await call('listBackgroundProcesses', { projectId });
      assert.equal(service.status, 'STOPPED');
      assert.equal(service.portReady, false);
      assert.deepEqual(approvals.map(a => a.operation), ['start_background_command']);
      await assert.rejects(fetch(devOrigin()));
      return;
    }
    if (scenario === 'crash') {
      await exits[0];
      java = launch();
      java.stderr.on('data', () => {});
      exits.push(once(java, 'exit'));
      const resumed = watch();
      const ctx = { projectId, sessionId, projectPath:temp };
      // The old writer's durable lease can remain valid for two minutes after a crash. The task is
      // already reported as interrupted with the remaining wait, so wait for the lock to clear
      // before reconciling (which needs the session writer).
      let task;
      const deadline = Date.now() + 135000;
      do {
        task = await call('task',ctx);
        if (task.status === 'interrupted' && Number(task.leaseSeconds) === 0) break;
        await new Promise(resolve => setTimeout(resolve,1000));
      } while (Date.now() < deadline);
      assert.equal(task.uncertain, true);
      assert.equal(task.uncertainCalls.length, 1);
      assert.equal(task.uncertainCalls[0].name, 'browser_task');
      const valid = { ...ctx, turnId:task.turnId, provider:'compatible', model:'fixture', key:'fixture',
        baseUrl:origin + '/v1', outcomes:{ [task.uncertainCalls[0].id]: 'error' } };
      for (const invalid of [{ key:'' }, { baseUrl:'bad' }, { outcomes:{} }, { answers:{ extra:true } }]) {
        await assert.rejects(call('reconcileTask', { ...valid, ...invalid, runId:randomUUID() }));
        assert.deepEqual((await call('task',ctx)).uncertainCalls, task.uncertainCalls);
      }
      await call('reconcileTask', { ...ctx, runId:randomUUID(), turnId:task.turnId,
        provider:'compatible', model:'fixture', key:'fixture', baseUrl:origin + '/v1',
        outcomes:{ [task.uncertainCalls[0].id]: 'error' } });
      await resumed;
      assert.ok(!(await call('task',ctx)).uncertain);
      return;
    }
    const main = requests.filter(r => r.tools?.some(tool => tool.function.name === 'browser_task'));
    const output = main.at(-1)?.messages.findLast(m => m.role === 'tool')?.content;
    assert.equal(typeof output, 'string', JSON.stringify(main.at(-1)?.messages).slice(-1000));
    assert.ok(output.includes('[BROWSER_HOST_FACTS]'), output + stderr);
    const facts = JSON.parse(output.split('[BROWSER_HOST_FACTS]').at(-1));
    assert.deepEqual(facts.visitedOrigins, [origin]);
    assert.ok(facts.blockedOrigins.includes('http://127.0.0.3:' + server.address().port));
    assert.deepEqual(facts.declinedOrigins, ['https://denied.invalid']);
    assert.equal(facts.finalTitle, 'Submitted', JSON.stringify(requests.filter(r => r.tools?.some(t => t.function.name === 'browser_snapshot'))
      .at(-1)?.messages.filter(m => m.role === 'tool')).slice(0,8000));
    assert.ok(facts.consoleErrors.some(line => line.includes('fixture-console')));
    assert.ok(steps.some(step => step.takeover));
    assert.deepEqual(approvals.map(a => a.operation), ['browser_origin','browser_takeover','browser_origin']);
    assert.ok(requests.some(r => r.messages.some(m => JSON.stringify(m.content).includes('Orchid verification') && m.role === 'tool')));
    const firstResult = requests.find(r => r.tools?.some(t => t.function.name === 'browser_snapshot')
      && r.messages.filter(m => m.role === 'tool').length === 4);
    assert.match(firstResult.messages.findLast(m => m.role === 'tool').content, /Orchid verification result/);
    assert.equal(facts.screenshotArtifacts.length, 2, JSON.stringify({output, tools: requests
      .filter(r => r.tools?.some(t => t.function.name === 'browser_snapshot')).at(-1).messages
      .filter(m => m.role === 'tool').map(m => m.content.slice(0,150)) }));
    assert.ok(requests.some(r => JSON.stringify(r.messages).includes('data:image/png;base64,')));
    assert.ok(main.every(r => !JSON.stringify(r.messages).includes('data:image/png;base64,')));
    const reports = await call('taskReport', { projectId, sessionId, projectPath:temp });
    const artifacts = reports.find(report => report.runId === runId).artifacts;
    assert.equal(facts.screenshotArtifacts.length, 2);
    for (const entry of facts.screenshotArtifacts) {
      assert.ok(artifacts.some(a => a.id === entry.artifactId));
      const stored = await call('taskArtifact', { projectId, sessionId, artifactId: entry.artifactId });
      const png = await fs.readFile(stored.filePath);
      assertPng(png);
      assert.equal(createHash('sha256').update(png).digest('hex'), entry.sha256);
    }
  });
