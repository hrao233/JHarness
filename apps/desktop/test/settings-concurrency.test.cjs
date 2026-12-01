const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { mkdtemp, readFile, rm } = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { updateSettings, subagentLimit } = require('../../shared/settings-store.cjs');

test('desktop and CLI processes update shared settings concurrently without lost sessions or project settings', { timeout: 60000 }, async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'jh-settings-race-'));
  try {
    updateSettings(directory, state => { state.projects = [{ id: 'project', sessions: [], updates: [] }]; });
    const modulePath = path.resolve(__dirname, '../../shared/settings-store.cjs');
    const script = `const {updateSettings} = require(process.argv[1]);
      const [directory, role, id] = process.argv.slice(2);
      for (let i = 0; i < 30; i++) updateSettings(directory, state => {
        const project = state.projects[0];
        if (role === 'cli') project.sessions.push({id: id + '-' + i});
        else project.updates.push(id + '-' + i);
      });`;
    await Promise.all(Array.from({ length: 6 }, (_, index) => new Promise((resolve, reject) => {
      const child = spawn(process.execPath, ['-e', script, modulePath, directory, index % 2 ? 'cli' : 'desktop', String(index)], { windowsHide: true });
      let error = '';
      child.stderr.on('data', chunk => { error += chunk; });
      child.once('error', reject);
      child.once('close', code => code === 0 ? resolve() : reject(new Error(error)));
    })));
    const state = JSON.parse(await readFile(path.join(directory, 'settings.json'), 'utf8'));
    assert.equal(state.projects[0].sessions.length, 90);
    assert.equal(new Set(state.projects[0].sessions.map(item => item.id)).size, 90);
    assert.equal(new Set(state.projects[0].updates).size, 90);
    assert.equal(subagentLimit({}, null), 4);
    assert.equal(subagentLimit({ subagentLimit: 20 }, null), 8);
    assert.equal(subagentLimit({ subagentLimit: 4 }, { subagentLimit: -1 }), 1);
  } finally { await rm(directory, { recursive: true, force: true }); }
});
