const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const { once } = require('node:events');
const { existsSync } = require('node:fs');
const { mkdir, mkdtemp, rm, writeFile } = require('node:fs/promises');
const { createServer } = require('node:http');
const { tmpdir } = require('node:os');
const path = require('node:path');
const { createInterface } = require('node:readline');
const { resourceLayout, initializeResources, runtimeEnvironment } = require('../../shared/resource-layout.cjs');

const root = path.resolve(__dirname, '..', '..', '..');
const jar = path.join(root, 'apps', 'backend', 'target', 'jharness-backend.jar');
const bundledJava = path.join(root, 'runtime', 'bin', 'java.exe');

test('resourceLayout resolves bundled catalog, creates user dirs, and rejects path traversal', async () => {
  const temp = await mkdtemp(path.join(tmpdir(), 'jharness-layout-'));
  try {
    const data = path.join(temp, 'data');
    const layout = resourceLayout(root, data);
    assert.equal(layout.sources.length, 2);
    assert.deepEqual(layout.sources.map(source => source.scope), ['builtin:core', 'builtin:documents']);
    initializeResources(layout);
    assert.equal(existsSync(layout.skills), true);
    assert.equal(existsSync(layout.plugins), true);
    const env = runtimeEnvironment(layout, {});
    assert.equal(env.JHARNESS_DOCUMENT_RUNTIME, path.join(root, 'document-runtime'));
    assert.equal(env.JHARNESS_DOCUMENT_TOOL, path.join(root, 'document-runtime', 'document_tool.py'));
    assert.equal(env.JHARNESS_SKILLS_DIRECTORY, layout.skills);
    assert.equal(JSON.parse(env.JHARNESS_BUILTIN_SKILLS).length, 2);

    const maliciousRoot = path.join(temp, 'bad-root');
    await mkdir(path.join(maliciousRoot, 'bundled'), { recursive: true });
    await writeFile(path.join(maliciousRoot, 'bundled', 'catalog.json'), JSON.stringify({
      schemaVersion: 1,
      plugins: [{ id: 'escape', name: 'Escape', version: '1.0.0', path: '../../outside' }]
    }));
    assert.throws(() => resourceLayout(maliciousRoot, data), /Invalid bundled plugin path/);
  } finally {
    await rm(temp, { recursive: true, force: true, maxRetries: 5 });
  }
});

test('backend discovers built-in skills and exposes document_runtime tool', { timeout: 60000 }, async () => {
  assert.equal(existsSync(jar), true, 'build the backend JAR before running document-runtime test');
  const temp = await mkdtemp(path.join(tmpdir(), 'jharness-doc-backend-'));
  const data = path.join(temp, 'data');
  const project = path.join(temp, 'project');
  await mkdir(project, { recursive: true });
  const layout = resourceLayout(root, data);
  initializeResources(layout);

  const requests = [];
  const server = createServer(async (request, response) => {
    let raw = '';
    for await (const chunk of request) raw += chunk;
    const body = JSON.parse(raw);
    requests.push(body);
    const toolResults = body.messages.filter(message => message.role === 'tool');
    const delta = toolResults.length
      ? { role: 'assistant', content: 'DOC-RUNTIME-VERIFIED' }
      : { role: 'assistant', tool_calls: [{ index: 0, id: 'doc-rt-call', type: 'function',
          function: { name: 'document_runtime', arguments: '{}' } }] };
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    response.end('data: ' + JSON.stringify({
      id: 'chatcmpl-' + randomUUID(),
      object: 'chat.completion.chunk',
      created: 1,
      model: 'fixture',
      choices: [{ index: 0, delta, finish_reason: delta.tool_calls ? 'tool_calls' : 'stop' }]
    }) + '\n\ndata: [DONE]\n\n');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');

  const java = existsSync(bundledJava) ? bundledJava : 'java';
  const child = spawn(java, ['-Dfile.encoding=UTF-8', '-jar', jar, layout.user], {
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
    env: runtimeEnvironment(layout)
  });
  let stderr = '';
  child.stderr.on('data', chunk => { stderr += chunk; });
  const pending = new Map();
  const events = [];
  createInterface({ input: child.stdout }).on('line', line => {
    const message = JSON.parse(line);
    if (message.event) {
      events.push(message);
      return;
    }
    const resolve = pending.get(message.id);
    if (!resolve) return;
    pending.delete(message.id);
    resolve(message);
  });
  const call = (method, params) => new Promise((resolve, reject) => {
    const id = randomUUID();
    const timer = setTimeout(() => reject(new Error('timeout ' + method + '\n' + stderr)), 30000);
    pending.set(id, message => {
      clearTimeout(timer);
      if (message.error) reject(new Error(message.error + '\n' + stderr));
      else resolve(message.result);
    });
    child.stdin.write(JSON.stringify({ id, method, params }) + '\n');
  });

  try {
    const runId = randomUUID();
    await call('chat', {
      projectId: randomUUID(),
      sessionId: randomUUID(),
      projectPath: project,
      provider: 'compatible',
      model: 'fixture',
      key: 'fixture-key',
      baseUrl: 'http://127.0.0.1:' + server.address().port + '/v1',
      runId,
      permission: 'assist',
      message: '请检查内置文档运行时'
    });
    for (let i = 0; i < 300; i++) {
      if (events.some(event => event.runId === runId && event.event === 'done')) break;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    const done = events.find(event => event.runId === runId && event.event === 'done');
    assert.equal(done?.data?.status, 'completed', stderr);
    assert.equal(requests.length, 2);

    // First model request must include the built-in skills catalog and document_runtime tool.
    const firstSystem = JSON.stringify(requests[0].messages);
    for (const skillName of ['pdf', 'docx', 'pptx', 'xlsx', 'frontend-design', 'skill-creator',
      'systematic-debugging', 'webapp-testing']) {
      assert.ok(firstSystem.includes(skillName), 'Built-in skill missing from prompt: ' + skillName);
    }
    assert.ok(requests[0].tools.some(tool => tool.function.name === 'document_runtime'));

    // Second model request must carry the document_runtime tool output.
    const toolResult = requests[1].messages.find(message => message.role === 'tool');
    assert.equal(toolResult?.tool_call_id, 'doc-rt-call');
    const expectedAvailable = existsSync(path.join(root, 'document-runtime', 'python', 'python.exe'))
      && existsSync(path.join(root, 'document-runtime', 'libreoffice', 'program', 'soffice.exe'))
      && existsSync(path.join(root, 'document-runtime', 'document_tool.py'));
    assert.match(toolResult.content, new RegExp(`"available"\\s*:\\s*${expectedAvailable}`));
    assert.ok(toolResult.content.includes('document_tool.py'), toolResult.content);
  } finally {
    child.stdin.end();
    child.kill();
    server.closeAllConnections();
    server.close();
    await rm(temp, { recursive: true, force: true, maxRetries: 5 });
  }
});
