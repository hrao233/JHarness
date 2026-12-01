const { test } = require('node:test');
const assert = require('node:assert/strict');
const { mkdtemp, rm, writeFile } = require('node:fs/promises');
const { spawn } = require('node:child_process');
const os = require('node:os');
const path = require('node:path');

test('uncertain calls require individual decisions and submit their notes', { timeout: 45000 }, async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'jh-reconcile-ui-'));
  try {
    const { build } = await import('vite');
    const [bundle] = await build({ configFile: false, logLevel: 'error', define: { 'process.env.NODE_ENV': '"production"' },
      build: { write: false, lib: { entry: path.resolve(__dirname, '../../../tests/fixtures/reconciliation.jsx'), formats: ['iife'], name: 'RecoveryFixture' } } });
    const file = path.join(directory, 'fixture.js');
    await writeFile(file, bundle.output[0].code);
    const env = { ...process.env };
    delete env.ELECTRON_RUN_AS_NODE;
    const result = await new Promise((resolve, reject) => {
      const child = spawn(require('electron'), [path.resolve(__dirname, '../../../tests/fixtures/reconciliation-main.cjs'), file], { env, windowsHide: true });
      let stdout = '', stderr = '';
      child.stdout.on('data', data => { stdout += data; });
      child.stderr.on('data', data => { stderr += data; });
      child.once('error', reject);
      child.once('close', code => code === 0 ? resolve(stdout) : reject(new Error(stderr)));
    });
    const match = result.match(/RECONCILIATION_UI (.+)/);
    assert.ok(match, result);
    assert.deepEqual(JSON.parse(match[1]), { initiallyDisabled: true, partialDisabled: true, ready: true,
      result: { answers: {}, outcomes: { 'call-a': { status: 'success', note: '已核对输出' }, 'call-b': 'error' } } });
  } finally { await rm(directory, { recursive: true, force: true }); }
});

