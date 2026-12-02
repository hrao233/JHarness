const { test } = require('node:test');
const assert = require('node:assert/strict');
const { mkdtemp, rm, writeFile } = require('node:fs/promises');
const { spawn } = require('node:child_process');
const os = require('node:os');
const path = require('node:path');

test('token footer survives completed turns, reloads and session switches', { timeout: 45000 }, async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'jh-token-ui-'));
  try {
    const { build } = await import('vite');
    const [bundle] = await build({ configFile: false, logLevel: 'error', define: { 'process.env.NODE_ENV': '"production"' },
      build: { write: false, lib: { entry: path.resolve(__dirname, '../../ui/src/main.jsx'), formats: ['iife'], name: 'TokenFixture' },
        rollupOptions: { output: { inlineDynamicImports: true } } } });
    await writeFile(path.join(directory, 'index.html'), '<link rel="stylesheet" href="fixture.css"><div id="root"></div>');
    await writeFile(path.join(directory, 'fixture.css'), bundle.output.find(file => file.fileName.endsWith('.css')).source);
    await writeFile(path.join(directory, 'fixture.js'), bundle.output.find(file => file.type === 'chunk').code);
    const env = { ...process.env };
    delete env.ELECTRON_RUN_AS_NODE;
    const result = await new Promise((resolve, reject) => {
      const child = spawn(require('electron'), [path.resolve(__dirname, '../../../tests/fixtures/token-usage-main.cjs'), directory], { env, windowsHide: true });
      let stdout = '', stderr = '';
      child.stdout.on('data', data => { stdout += data; });
      child.stderr.on('data', data => { stderr += data; });
      child.once('error', reject);
      child.once('close', code => code === 0 ? resolve(stdout) : reject(new Error(stderr || stdout)));
    });
    assert.match(result, /TOKEN_USAGE_UI_OK/);
  } finally { await rm(directory, { recursive: true, force: true }); }
});
