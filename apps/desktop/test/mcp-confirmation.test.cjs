const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createMcpActions } = require('../electron/mcp-confirmation.cjs');

const project = '11111111-1111-1111-1111-111111111111';
const stored = { id: 'demo', transport: 'stdio', command: 'demo.exe', args: ['--local', 'one two'],
  enabled: true, digest: 'version' };

function fixture(existing = [], response = 1) {
  const calls = [];
  const dialogs = [];
  const actions = createMcpActions(async (method, params) => {
    calls.push({ method, params });
    if (method === 'listMcpServers') return existing;
    return 'saved';
  }, async options => {
    dialogs.push(options);
    return { response };
  });
  return { actions, calls, dialogs };
}

test('new stdio save uses backend defaults, shows complete argv in scope and defaults to cancel', async () => {
  const { actions, calls, dialogs } = fixture([], 0);
  await assert.rejects(actions.save({ id: 'demo', command: 'C:\\My Tools\\demo.exe',
    args: ['--label', 'one two', '', '"quoted"'] }, project), /已取消运行 MCP 服务/);
  assert.deepEqual(calls, [{ method: 'listMcpServers', params: { projectId: project } }]);
  assert.equal(dialogs.length, 1);
  const [options] = dialogs;
  assert.equal(options.buttons[options.defaultId], '取消');
  assert.equal(options.buttons[options.cancelId], '取消');
  for (const text of ['demo', '当前项目', project, JSON.stringify('C:\\My Tools\\demo.exe'),
    JSON.stringify(['--label', 'one two', '', '"quoted"'])]) assert.ok(options.detail.includes(text));
});

test('new, previously disabled, converted or edited stdio configurations require confirmation', async () => {
  for (const previous of [null, { ...stored, enabled: false }, { ...stored, transport: 'http' },
    { ...stored, command: 'different' }, { ...stored, args: ['--local', 'one', 'two'] }]) {
    const { actions, calls, dialogs } = fixture(previous ? [previous] : []);
    assert.equal(await actions.save(stored), 'saved');
    assert.deepEqual(calls[0], { method: 'listMcpServers', params: {} });
    assert.equal(dialogs.length, 1);
    assert.ok(dialogs[0].detail.includes('所有项目'));
    assert.equal(calls[1].method, 'saveMcpServer');
    assert.equal(calls[1].params.expectedDigest, previous?.digest ?? '');
  }
});

test('unchanged enabled command and form arguments, inactive saves and network saves skip confirmation', async () => {
  const previous = { ...stored, args: ['--local', 'one'] };
  const { actions, dialogs, calls } = fixture([previous]);
  await actions.save({ ...previous, transport: ' STDIO ', args: '--local\t one' }, project);
  assert.deepEqual(calls[1].params.server.args, previous.args);
  assert.equal(calls[1].params.expectedDigest, previous.digest);
  await actions.save({ ...stored, enabled: false }, project);
  await actions.save({ id: 'remote', transport: 'http', url: 'https://localhost/' });
  assert.deepEqual(calls.map(item => item.method), ['listMcpServers', 'saveMcpServer', 'saveMcpServer', 'saveMcpServer']);
  assert.deepEqual(dialogs, []);
});

test('enabling a disabled stdio server uses its saved command and requires native approval', async () => {
  for (const response of [0, 1]) {
    const { actions, dialogs, calls } = fixture([{ ...stored, enabled: false }], response);
    const change = actions.setEnabled(stored.id, true, project);
    if (response === 0) {
      await assert.rejects(change, /已取消运行 MCP 服务/);
      assert.equal(calls.length, 1);
    } else {
      assert.equal(await change, 'saved');
      assert.deepEqual(calls[1], { method: 'setMcpServerEnabled', params: {
        serverId: stored.id, enabled: true, projectId: project, expectedDigest: stored.digest
      } });
    }
    assert.equal(dialogs.length, 1);
    assert.ok(dialogs[0].detail.includes(stored.command));
    assert.ok(dialogs[0].detail.includes(JSON.stringify(stored.args)));
  }
});

test('disabling, enabling an existing enabled server and enabling a network server skip confirmation', async () => {
  for (const server of [stored, { ...stored, enabled: false, transport: 'sse' }]) {
    const { actions, dialogs, calls } = fixture([server]);
    await actions.setEnabled(server.id, false);
    await actions.setEnabled(server.id, true);
    assert.deepEqual(calls.map(item => item.method), ['setMcpServerEnabled', 'listMcpServers', 'setMcpServerEnabled']);
    assert.deepEqual(dialogs, []);
  }
});
