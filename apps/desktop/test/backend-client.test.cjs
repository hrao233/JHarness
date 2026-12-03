const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter, once } = require('node:events');
const { PassThrough } = require('node:stream');
const { mkdtemp, rm } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const path = require('node:path');
const { createBackendClient } = require('../electron/backend-client.cjs');

async function fixture(t, overrides = {}) {
  const directory = await mkdtemp(path.join(tmpdir(), 'jharness-client-'));
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough()
  });
  const requests = [];
  child.stdin.on('data', chunk => requests.push(JSON.parse(chunk.toString())));
  const client = createBackendClient({
    app: { isPackaged: false, getPath: () => directory }, spawn: () => child,
    getWin: () => null, getBrowserPanes: () => ({ event() {} }),
    observeAutomationEvent() {}, activeRuns: new Set(), isQuitting: () => true,
    logger: () => ({ error() {} }), ...overrides
  });
  client.startBackend(directory);
  t.after(async () => {
    child.emit('exit', 0);
    child.stderr.end();
    await client.flushed;
    await rm(directory, { recursive: true, force: true });
  });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  return { client, child, requests };
}

test('rerun waits through a 600-second command and accepts the final evidence', async t => {
  const { client, child, requests } = await fixture(t);
  let settled = false;
  const response = client.call('rerunCommand', { commandId: 'original' });
  response.then(() => { settled = true; }, () => { settled = true; });
  t.mock.timers.tick(150000);
  await Promise.resolve();
  assert.equal(settled, false, 'the desktop must still wait after 150 seconds');
  t.mock.timers.tick(450000);
  await Promise.resolve();
  assert.equal(settled, false, 'allow the full command timeout plus result finalization');
  child.stdout.write(JSON.stringify({ id: requests[0].id, result: { id: 'fresh' } }) + '\n');
  assert.deepEqual(await response, { id: 'fresh' });
  t.mock.timers.tick(660000);
});

test('rerun still expires when the backend never responds', async t => {
  const { client } = await fixture(t);
  const rejection = assert.rejects(client.call('rerunCommand'), /Java 后端响应超时/);
  t.mock.timers.tick(660000);
  await rejection;
});

test('ordinary RPCs keep their short timeout and backend exit rejects pending reruns', async t => {
  const { client, child } = await fixture(t);
  const rejection = assert.rejects(client.call('ping'), /Java 后端响应超时/);
  t.mock.timers.tick(35000);
  await rejection;
  const exited = assert.rejects(client.call('rerunCommand'), /Java 后端已退出/);
  child.emit('exit', 1);
  await exited;
});

test('subscription credentials return on the private pipe and never become renderer events', { timeout: 3000 }, async t => {
  const { child, requests } = await fixture(t, {
    isQuitting: () => false,
    chatGptAccess: async account => {
      assert.equal(account, 'fake-account');
      return { access: 'fake-test-access', proxy: 'localhost:8080' };
    },
    getWin: () => null,
    getBrowserPanes: () => ({ event: () => assert.fail('Host request reached renderer') })
  });
  const reply = once(child.stdin, 'data');
  child.stdout.write(JSON.stringify({ hostRequest: 'chatGptAccess', id: 'private-request', accountId: 'fake-account' }) + '\n');
  await reply;
  assert.deepEqual(requests, [
    { method: 'hostCredentials', params: { id: 'private-request', access: 'fake-test-access', proxy: 'localhost:8080' } }
  ]);
});
