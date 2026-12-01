const assert = require('node:assert/strict');
const { createHash, randomUUID } = require('node:crypto');
const { once } = require('node:events');
const { mkdir, readFile, stat, writeFile } = require('node:fs/promises');
const { createServer } = require('node:http');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const compatibility = '../../apps/backend/src/test/resources/compatibility';
const baseline = require(compatibility + '/session-v1-baseline.json');
const native = require(compatibility + '/session-v1.json');
const createdAt = 1700000000000;
const sha256 = value => createHash('sha256').update(value).digest('hex');
const encode = value => 's_' + Buffer.from(value).toString('base64url');

async function jsonFile(file, contents) {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, JSON.stringify(contents, null, 2) + '\n');
}

async function seedLegacyData(data, directory) {
  const projectId = randomUUID();
  const sessionId = randomUUID();
  const englishSessionId = randomUUID();
  const checkpointId = randomUUID();
  const runId = randomUUID();
  const bookmark = { id: randomUUID(), projectId, sessionId, turn: 1,
    role: 'user', text: '核对旧版迁移记录' };
  const project = { id: projectId, name: '0.1.0 升级项目', directory, sessions: [
    { id: sessionId, title: '旧版会话', updatedAt: createdAt },
    { id: englishSessionId, title: 'Legacy transcript', updatedAt: createdAt - 1 }
  ] };
  await mkdir(directory, { recursive: true });
  await jsonFile(path.join(data, 'settings.json'), { projects: [project], bookmarks: [bookmark] });

  const workspace = path.join(data, 'workspaces', projectId);
  const runtime = path.join(workspace, '.agentscope-runtime');
  await mkdir(runtime, { recursive: true });
  const journal = new DatabaseSync(path.join(runtime, 'journal.sqlite3'));
  try {
    journal.exec('CREATE TABLE session_objects (path TEXT PRIMARY KEY, version INTEGER NOT NULL CHECK(version > 0), payload BLOB NOT NULL)');
    const insert = journal.prepare('INSERT INTO session_objects VALUES (?, 1, ?)');
    for (const [id, { events }] of [[sessionId, baseline], [englishSessionId, native]]) {
      const prefix = ['agents', encode('jharness'), 'sessions', encode('local'), encode(id)].join('/');
      const batchId = 'legacy-fixture-' + id;
      const commitId = sha256(batchId);
      const entries = {
        'session.json': { formatVersion: 1, authority: 'event_log', replayCoverage: 'adapter_chunks', createdAt },
        'head.json': { seq: events.length, epoch: 1, owner: null, leaseUntil: 0, commitId },
        ['commits/' + commitId + '.json']: {
          batchId, parent: null, firstSeq: 1, lastSeq: events.length,
          hash: sha256(JSON.stringify(events)), events, payloadBlobs: {}
        }
      };
      for (const [file, content] of Object.entries(entries))
        insert.run(prefix + '/' + file, Buffer.from(JSON.stringify(content)));
    }
  } finally {
    journal.close();
  }

  const before = 'old contents';
  const after = 'saved contents';
  await writeFile(path.join(directory, 'legacy.txt'), after);
  await writeFile(path.join(workspace, 'MEMORY.md'), '# Long-term memory\n\n升级夹具保留项目事实。\n');
  await jsonFile(path.join(workspace, 'checkpoints', checkpointId + '.json'), {
    id: checkpointId, sessionId, runId, operation: 'edit_file', path: 'legacy.txt',
    createdAt, updatedAt: createdAt, status: 'SUCCESS',
    before: { exists: true, text: before, hash: sha256(before) },
    after: { exists: true, text: after, hash: sha256(after) }
  });
  await jsonFile(path.join(workspace, 'task-reports', sessionId, runId, 'plan.json'), {
    sessionId, runId, revision: 1, updatedAt: createdAt,
    steps: [{ content: '核查旧版交付物', status: 'completed', priority: 'high' }]
  });
  return { project, bookmark, sessionId, englishSessionId, checkpointId, runId };
}

async function verifyUpgrade(root, run, executable) {
  const data = path.join(root, 'data');
  const projectPath = path.join(root, 'project');
  const legacy = await seedLegacyData(data, projectPath);
  const projectId = legacy.project.id;
  const searchIndex = path.join(data, 'workspaces', 'session-search.sqlite');
  await assert.rejects(stat(searchIndex), { code: 'ENOENT' });
  const prompt = '继续使用旧版会话';
  const answer = '升级后已在原会话继续';
  const requests = [];
  const server = createServer(async (request, response) => {
    const body = [];
    for await (const chunk of request) body.push(chunk);
    requests.push(JSON.parse(Buffer.concat(body).toString('utf8')));
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    response.end('data: ' + JSON.stringify({ id: 'chatcmpl-upgrade', object: 'chat.completion.chunk',
      created: 1, model: 'upgrade-fixture', choices: [{ index: 0,
        delta: { role: 'assistant', content: answer }, finish_reason: 'stop' }] }) + '\n\ndata: [DONE]\n\n');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const result = await run(data, 'upgrade', { upgradeFixture: {
      projectId, sessionId: legacy.sessionId, englishSessionId: legacy.englishSessionId,
      checkpointId: legacy.checkpointId, baseUrl: 'http://127.0.0.1:' + server.address().port + '/v1', prompt
    } });
    assert.equal(result.projects[0].isDefault, true);
    assert.equal(result.projects[0].directory, path.join(data, 'default-workspace'));
    assert.deepEqual(result.projects.slice(1), [legacy.project]);
    assert.deepEqual(result.history.map(message => message.id), ['legacy-import-user', 'legacy-import-assistant']);
    assert.deepEqual(result.englishHistory.map(message => message.id), ['legacy-user', 'legacy-assistant']);
    assert.deepEqual(result.bookmarks, [{ ...legacy.bookmark, messageId: 'legacy-import-user' }]);
    assert.equal(result.original, 'legacy-import-user');
    assert.ok(result.chinese.some(hit => hit.sessionId === legacy.sessionId && hit.messageId === 'legacy-import-user'));
    assert.ok(result.english.some(hit => hit.sessionId === legacy.englishSessionId && hit.messageId === 'legacy-assistant'));
    assert.ok((await stat(searchIndex)).size > 0);
    assert.match(result.memory.summary, /升级夹具保留项目事实/);
    const report = result.reports.find(item => item.runId === legacy.runId);
    assert.ok(report, "Legacy task report missing");
    assert.equal(report.plan.steps[0].content, '核查旧版交付物');
    assert.ok(report.checkpoints.some(item => item.id === legacy.checkpointId));
    assert.equal(result.checkpoints[0].id, legacy.checkpointId);
    assert.equal(result.checkpoint.before.text, 'old contents');
    assert.equal(result.checkpoint.after.text, 'saved contents');
    assert.deepEqual(result.continued.slice(0, 2), result.history);
    assert.equal(result.continued.at(-2).text, prompt);
    assert.equal(result.continued.at(-1).text, answer);
    assert.equal(requests.length, 1);
    assert.ok(requests[0].messages.some(message => message.role === 'user'
      && JSON.stringify(message.content).includes('核对旧版迁移记录')));

    const settings = JSON.parse(await readFile(path.join(data, 'settings.json'), 'utf8'));
    assert.equal(Object.hasOwn(settings, 'bookmarks'), false);
    assert.equal(settings.projects[1].id, projectId);
    assert.deepEqual(settings.projects[1].sessions.map(session => session.id), legacy.project.sessions.map(session => session.id));
    const packaged = path.join(path.dirname(executable), 'resources', 'app', 'desktop');
    const { createBackup, inspectBackup } = require(path.join(packaged, 'data-maintenance.cjs'));
    const backup = await createBackup(data, root);
    const inspected = await inspectBackup(backup.path);
    assert.deepEqual(inspected.entries, backup.entries);
    assert.equal(inspected.files, backup.files);
    assert.ok(inspected.entries.includes('settings.json') && inspected.entries.includes('default-workspace'));
    const manifest = JSON.parse(await readFile(path.join(backup.path, 'manifest.json'), 'utf8'));
    const files = manifest.filesManifest.map(file => file.path);
    for (const relative of [
      '.agentscope-runtime/journal.sqlite3', 'MEMORY.md', 'checkpoints/' + legacy.checkpointId + '.json',
      'task-reports/' + legacy.sessionId + '/' + legacy.runId + '/plan.json'
    ]) {
      assert.ok(files.includes('workspaces/' + projectId + '/' + relative), relative);
    }
    assert.ok(files.includes('workspaces/bookmarks.json'));
    assert.ok(!files.some(file => file.includes('session-search.sqlite')));
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
}

module.exports = { verifyUpgrade };
