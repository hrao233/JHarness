const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createServer } = require('node:http');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { randomUUID } = require('node:crypto');
const { createInterface } = require('node:readline');
const { existsSync } = require('node:fs');
const fs = require('node:fs/promises');
const { tmpdir } = require('node:os');
const path = require('node:path');

/**
 * Phase four end-to-end coverage.
 *
 * <p>The desktop promise is "close the window, reopen, keep going". These tests drive a real
 * backend process, kill it politely mid-stream, restart it, and check that the half written reply
 * is still in history and that the task can be continued immediately — plus that delegated
 * subagents stay inside the parent's approval and reporting boundary.
 */

function sse(delta, finish = 'stop') {
  return 'data: ' + JSON.stringify({
    id: 'chatcmpl-' + randomUUID(),
    object: 'chat.completion.chunk',
    created: 1,
    model: 'fixture',
    choices: [{ index: 0, delta, finish_reason: finish }]
  }) + '\n\n';
}
function launch(dataDirectory) {
  const bundledJava = path.join('runtime', 'bin', 'java.exe');
  const child = spawn(existsSync(bundledJava) ? bundledJava : 'java',
    ['-jar', 'apps/backend/target/jharness-backend.jar', dataDirectory],
    { stdio: ['pipe', 'pipe', 'pipe'] });
  const state = { child, stderr: '', events: [], pending: new Map() };
  child.stderr.on('data', chunk => { state.stderr = (state.stderr + chunk).slice(-16000); });
  child.on('error', error => { state.stderr += '\n' + error.message; });
  createInterface({ input: child.stdout }).on('line', line => {
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      return;
    }
    if (message.event) {
      state.events.push(message);
      return;
    }
    const request = state.pending.get(message.id);
    if (!request) return;
    state.pending.delete(message.id);
    if (message.error) request.reject(new Error(message.error + '\n' + state.stderr));
    else request.resolve(message.result);
  });
  child.on('exit', () => {
    for (const request of state.pending.values()) request.reject(new Error(state.stderr || 'Java exited'));
    state.pending.clear();
  });
  state.call = (method, params) => new Promise((resolve, reject) => {
    const id = randomUUID();
    state.pending.set(id, { resolve, reject });
    child.stdin.write(JSON.stringify({ id, method, params }) + '\n');
  });
  state.waitEvent = async (runId, type, timeoutMs = 60000) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const found = state.events.find(event => event.runId === runId && event.event === type);
      if (found) return found;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    assert.fail('missing event ' + type + ' for ' + runId + '\n'
      + JSON.stringify(state.events.filter(event => event.runId === runId)) + '\n' + state.stderr);
  };
  /** Closing stdin is the desktop's graceful shutdown request. */
  state.closeGracefully = async (timeoutMs = 20000) => {
    const exited = once(child, 'exit');
    child.stdin.end();
    let timer;
    const timeout = new Promise(resolve => { timer = setTimeout(() => resolve('timeout'), timeoutMs); });
    try {
      const result = await Promise.race([exited.then(() => 'exited'), timeout]);
      if (result === 'timeout') child.kill();
      return result;
    } finally {
      clearTimeout(timer);
    }
  };
  return state;
}

test('assist streaming survives a graceful restart and resumes immediately',
  { timeout: 240000 }, async () => {
    const root = await fs.mkdtemp(path.join(tmpdir(), 'jharness-restart-'));
    const projectPath = path.join(root, 'project');
    const data = path.join(root, 'data');
    await fs.mkdir(projectPath);
    await fs.writeFile(path.join(projectPath, 'README.md'), '# Fixture\nRESTART-FACT-1\n');

    let resumeMode = false;
    const server = createServer(async (request, response) => {
      let raw = '';
      for await (const chunk of request) raw += chunk;
      const body = JSON.parse(raw);
      const reviewing = body.messages.some(message =>
        JSON.stringify(message.content).includes('review one proposed project file write'));
      if (reviewing) {
        response.writeHead(200, { 'content-type': 'text/event-stream' });
        response.end(sse({ role: 'assistant', content: 'APPROVE' }));
        return;
      }
      response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
      if (resumeMode) {
        response.end(sse({ role: 'assistant', content: 'FINAL-ANSWER' }));
        return;
      }
      // Keep streaming slowly so the turn is interrupted between chunks, exactly like a window
      // closed while a reply is still arriving.
      response.write(sse({ role: 'assistant', content: 'PARTIAL-ANSWER-' }));
      const timer = setInterval(() => {
        if (!response.writableEnded) response.write(sse({ role: 'assistant', content: 'MORE-' }));
      }, 200);
      response.on('close', () => clearInterval(timer));
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const model = {
      provider: 'compatible', model: 'fixture', key: 'fixture-key',
      baseUrl: 'http://127.0.0.1:' + server.address().port + '/v1'
    };
    const graceful = { projectId: randomUUID(), sessionId: randomUUID(), projectPath };
    const abrupt = { projectId: randomUUID(), sessionId: randomUUID(), projectPath };
    let backend = launch(data);
    try {
      assert.equal((await backend.call('testModel', model)).model, 'fixture');

      const gracefulRun = randomUUID();
      await backend.call('chat', {
        ...graceful, ...model, runId: gracefulRun, permission: 'assist', message: 'summarise the README'
      });
      const partial = await backend.waitEvent(gracefulRun, 'text');
      assert.match(partial.data.delta, /PARTIAL-ANSWER-/);

      // Give the recorder heartbeat time to commit the streamed deltas, then close politely.
      await new Promise(resolve => setTimeout(resolve, 1500));
      assert.equal(await backend.closeGracefully(), 'exited', backend.stderr);
    } finally {
      if (backend.child.exitCode === null) backend.child.kill();
    }

    // A brand new process must recover the conversation without waiting out a lease.
    backend = launch(data);
    try {
      const started = Date.now();
      const history = await backend.call('history', graceful);
      const text = history.map(message => message.text).join('\n');
      assert.match(text, /PARTIAL-ANSWER-/, JSON.stringify(history));

      let task;
      for (let attempt = 0; attempt < 100; attempt++) {
        task = await backend.call('task', graceful);
        if (task.turnId) break;
        await new Promise(resolve => setTimeout(resolve, 50));
      }
      assert.ok(task.turnId, 'the interrupted task must stay recoverable');
      assert.ok(Date.now() - started < 20000, 'recovery must not wait for the two minute lease');
      assert.equal(task.leaseSeconds, 0, JSON.stringify(task));
      assert.equal(task.permission, 'assist', JSON.stringify(task));

      resumeMode = true;
      const resumeRun = randomUUID();
      await backend.call('resumeTask', {
        ...graceful, ...model, runId: resumeRun, turnId: task.turnId, answers: {}
      });
      const done = await backend.waitEvent(resumeRun, 'done');
      assert.equal(done.data.status, 'completed', backend.stderr);
      const finalHistory = await backend.call('history', graceful);
      assert.equal(finalHistory.at(-1).text, 'FINAL-ANSWER');
      assert.deepEqual(await backend.call('task', graceful), {});

      // A second conversation dies without a graceful close: the residual lock must be reported
      // instead of hiding the task, and it must stay resumable-looking rather than vanish.
      resumeMode = false;
      const abruptRun = randomUUID();
      await backend.call('chat', {
        ...abrupt, ...model, runId: abruptRun, permission: 'assist', message: 'summarise again'
      });
      await backend.waitEvent(abruptRun, 'text');
      await new Promise(resolve => setTimeout(resolve, 1500));
      const killed = once(backend.child, 'exit');
      backend.child.kill();
      await killed;
    } finally {
      if (backend.child.exitCode === null) backend.child.kill();
    }

    backend = launch(data);
    try {
      const abruptHistory = await backend.call('history', abrupt);
      const partialText = abruptHistory.map(message => message.text).join('\n');
      assert.match(partialText, /PARTIAL-ANSWER-/, JSON.stringify(abruptHistory));
      const abruptTask = await backend.call('task', abrupt);
      assert.ok(abruptTask.turnId, JSON.stringify(abruptTask));
      assert.equal(abruptTask.status, 'interrupted', JSON.stringify(abruptTask));
      assert.ok(Number(abruptTask.leaseSeconds) > 0, JSON.stringify(abruptTask));
      await assert.rejects(backend.call('resumeTask', {
        ...abrupt, ...model, runId: randomUUID(), turnId: abruptTask.turnId, answers: {}
      }), /秒后可继续/);
    } finally {
      server.close();
      if (backend.child.exitCode === null) backend.child.kill();
    }
  });

test('explore, verifier and worker subagents delegate inside the parent boundary',
  { timeout: 240000 }, async () => {
    const root = await fs.mkdtemp(path.join(tmpdir(), 'jharness-subagents-'));
    const projectPath = path.join(root, 'project');
    const data = path.join(root, 'data');
    await fs.mkdir(projectPath);
    await fs.writeFile(path.join(projectPath, 'README.md'), '# Fixture\nSUBAGENT-TARGET-9\n');
    const approvals = [];
    const events = [];
    const childCalls = { explore: 0, verifier: 0, worker: 0 };

    const server = createServer(async (request, response) => {
      let raw = '';
      for await (const chunk of request) raw += chunk;
      const body = JSON.parse(raw);
      const flat = JSON.stringify(body.messages);
      const results = body.messages.filter(message => message.role === 'tool');
      const send = delta => {
        response.writeHead(200, { 'content-type': 'text/event-stream' });
        response.end(sse(delta));
      };
      if (flat.includes('review one proposed project file write')) return send({ role: 'assistant', content: 'APPROVE' });
      if (flat.includes('你是 JHarness 的只读代码探索子代理')) {
        childCalls.explore++;
        if (results.length === 0) {
          return send({ role: 'assistant', tool_calls: [{ index: 0, id: 'explore-read',
            type: 'function', function: { name: 'read_file', arguments: '{"path":"README.md"}' } }] });
        }
        return send({ role: 'assistant', content: 'EXPLORE-SUMMARY: README holds SUBAGENT-TARGET-9' });
      }
      if (flat.includes('你是 JHarness 的验证子代理')) {
        childCalls.verifier++;
        if (results.length === 0) {
          return send({ role: 'assistant', tool_calls: [{ index: 0, id: 'verify-run',
            type: 'function', function: { name: 'run_command', arguments: '{"command":"Write-Output VERIFIER-OK"}' } }] });
        }
        return send({ role: 'assistant', content: 'VERIFIER-SUMMARY: build ok' });
      }
      if (flat.includes('你是 JHarness 的受控实现子代理')) {
        childCalls.worker++;
        if (results.length === 0) {
          return send({ role: 'assistant', tool_calls: [{ index: 0, id: 'worker-write',
            type: 'function', function: { name: 'create_file',
              arguments: '{"path":"Worker.txt","content":"WORKER-WROTE"}' } }] });
        }
        return send({ role: 'assistant', content: 'WORKER-SUMMARY: wrote Worker.txt' });
      }
      if (flat.includes('approvals') && flat.includes('subagents')) {
        return send({ role: 'assistant', content: 'unused' });
      }
      if (results.length === 0) {
        // Real providers stream one tool call per delta; deliver them the same way.
        response.writeHead(200, { 'content-type': 'text/event-stream' });
        response.write(sse({ role: 'assistant', tool_calls: [{ index: 0, id: 'spawn-explore',
          type: 'function', function: { name: 'agent_spawn',
            arguments: '{"agent_id":"explore","task":"find SUBAGENT-TARGET-9"}' } }] }, null));
        response.write(sse({ role: 'assistant', tool_calls: [{ index: 1, id: 'spawn-verifier',
          type: 'function', function: { name: 'agent_spawn',
            arguments: '{"agent_id":"verifier","task":"run the build"}' } }] }, null));
        return response.end(sse({ role: 'assistant', tool_calls: [{ index: 2, id: 'spawn-worker',
          type: 'function', function: { name: 'agent_spawn',
            arguments: '{"agent_id":"worker","task":"write Worker.txt"}' } }] }, 'tool_calls'));
      }
      return send({ role: 'assistant', content: 'DELEGATION-COMPLETE' });
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const model = {
      provider: 'compatible', model: 'fixture', key: 'fixture-key',
      baseUrl: 'http://127.0.0.1:' + server.address().port + '/v1',
      auxProvider: 'compatible', auxBaseUrl: 'http://127.0.0.1:' + server.address().port + '/aux/v2',
      auxModel: 'reviewer', auxKey: 'review-key'
    };
    const context = { projectId: randomUUID(), sessionId: randomUUID(), projectPath };
    const backend = launch(data);
    try {
      const runId = randomUUID();
      await backend.call('chat', {
        ...context, ...model, runId, permission: 'assist', subagentLimit: 8,
        message: 'delegate the investigation, verification and implementation'
      });
      // The verifier's command must arrive at the parent approval gate.
      const approval = await backend.waitEvent(runId, 'approval');
      assert.equal(approval.data.operation, 'run_command');
      assert.match(approval.data.after, /VERIFIER-OK/);
      approvals.push(approval.data);
      const runningAgents = await backend.call('subagents', context);
      const verifier = runningAgents.find(agent => agent.role === 'verifier' && agent.status === 'RUNNING');
      assert.ok(verifier, JSON.stringify(runningAgents));
      assert.equal(await backend.call('stopSubagent', { ...context, sessionId: randomUUID(), runId,
        subagentId: verifier.id }), false);
      assert.equal(await backend.call('approve', {
        runId, approvalId: approval.data.id, allow: true
      }), true);

      const done = await backend.waitEvent(runId, 'done');
      assert.equal(done.data.status, 'completed', backend.stderr);
      events.push(...backend.events.filter(event => event.runId === runId));

      // All three roles ran and reported their results back to the main conversation.
      assert.ok(childCalls.explore >= 2, JSON.stringify(childCalls)
        + '\nspawns: ' + JSON.stringify(backend.events
          .filter(event => event.runId === runId && event.event === 'tool-start')
          .map(event => event.data.name))
        + '\nsubagents: ' + JSON.stringify(backend.events.filter(event => event.event.startsWith('subagent-')))
        + '\n' + backend.stderr.slice(-4000));
      assert.ok(childCalls.verifier >= 2, JSON.stringify(childCalls));
      assert.ok(childCalls.worker >= 2, JSON.stringify(childCalls));

      const subagentEvents = events.filter(event => event.event.startsWith('subagent-'));
      assert.ok(subagentEvents.some(event => event.event === 'subagent-start'
        && event.data.role === 'explore'), JSON.stringify(subagentEvents));
      assert.ok(subagentEvents.some(event => event.data.role === 'verifier'
        && event.data.name === 'run_command'), JSON.stringify(subagentEvents));
      assert.ok(subagentEvents.some(event => event.event === 'subagent-end'
        && event.data.role === 'worker' && event.data.status === 'SUCCESS'),
        JSON.stringify(subagentEvents));

      // The worker's write went through the project checkpoints, not around them.
      assert.equal(await fs.readFile(path.join(projectPath, 'Worker.txt'), 'utf8'), 'WORKER-WROTE');
      const checkpoints = await backend.call('checkpoints', context);
      assert.ok(checkpoints.some(item => item.path === 'Worker.txt'), JSON.stringify(checkpoints));

      // The task center can inspect recent results after the parent turn finishes.
      const agents = await backend.call('subagents', context);
      assert.ok(['explore', 'verifier', 'worker'].every(role => agents.some(agent => agent.role === role)));
      assert.ok(agents.every(agent => agent.status !== 'RUNNING' && agent.runId === runId));
      assert.ok(agents.some(agent => agent.role === 'worker' && agent.result.includes('WORKER')));
      assert.deepEqual(await backend.call('subagents', { ...context, sessionId: randomUUID() }), []);
      const history = await backend.call('history', context);
      assert.equal(history.at(-1).text, 'DELEGATION-COMPLETE');
    } finally {
      await backend.closeGracefully();
      server.close();
      if (backend.child.exitCode === null) backend.child.kill();
    }
  });

test('a live interactive turn applies the new permission and consumes steering before finishing', { timeout: 90000 }, async () => {
  const directory = await fs.mkdtemp(path.join(tmpdir(), 'jharness-steer-'));
  const context = { projectPath: directory, projectId: randomUUID(), sessionId: randomUUID() };
  const runId = randomUUID();
  const correction = 'use the corrected direction';
  let release;
  const ready = new Promise(resolve => { release = resolve; });
  const calls = [];
  const server = createServer(async (request, response) => {
    let raw = '';
    for await (const chunk of request) raw += chunk;
    calls.push(JSON.parse(raw).messages);
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    if (calls.length === 1) {
      response.write(sse({ role: 'assistant', content: 'working' }, null));
      await ready;
      response.end(sse({ tool_calls: [{ index: 0, id: 'live-file', type: 'function',
        function: { name: 'create_file', arguments: '{"path":"live.txt","content":"written"}' } }] }, 'tool_calls'));
    } else response.end(sse({ role: 'assistant', content: 'finished' }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const backend = launch(path.join(directory, 'data'));
  try {
    await backend.call('chat', { ...context, provider: 'compatible', model: 'fixture', key: 'fixture',
      baseUrl: 'http://127.0.0.1:' + server.address().port + '/v1', runId, permission: 'ask', message: 'write live.txt' });
    await backend.waitEvent(runId, 'text');
    assert.equal(await backend.call('changePermission', { ...context, runId, permission: 'full' }), true);
    assert.equal(await backend.call('steer', { runId, message: correction }), true);
    release();
    await backend.waitEvent(runId, 'done');
    assert.equal(await fs.readFile(path.join(directory, 'live.txt'), 'utf8'), 'written');
    assert.equal(backend.events.some(e => e.event === 'approval'), false);
    assert.ok(calls.slice(1).some(messages => messages.some(m => m.role === 'user' && JSON.stringify(m.content).includes(correction))));
    assert.equal(await backend.call('steer', { runId, message: correction }), false);
  } finally {
    release();
    server.closeAllConnections();
    server.close();
    await backend.closeGracefully();
    await fs.rm(directory, { recursive: true, force: true, maxRetries: 5 });
  }
});
