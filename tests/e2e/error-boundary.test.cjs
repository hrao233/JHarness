const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { mkdtemp, writeFile, rm } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const path = require('node:path');

test('render failures show recovery UI, retry safely, and reload successfully in Electron', { timeout: 30000 }, async t => {
  const { build } = await import('vite');
  const [bundle] = await build({ configFile: false, logLevel: 'error',
    define: { 'process.env.NODE_ENV': '"production"' },
    build: { write: false, lib: { entry: path.resolve(__dirname, '../fixtures/error-boundary/renderer.jsx'),
      name: 'ErrorBoundaryFixture', formats: ['iife'] } } });
  const directory = await mkdtemp(path.join(tmpdir(), 'jharness-render-'));
  const html = path.join(directory, 'index.html');
  await writeFile(path.join(directory, 'renderer.js'), bundle.output[0].code);
  const css = bundle.output.find(item => item.fileName.endsWith('.css'));
  await writeFile(path.join(directory, 'style.css'), css.source);
  await writeFile(html, '<!doctype html><meta charset="utf-8"><link rel="stylesheet" href="style.css"><div id="root"></div><script src="renderer.js"></script>');
  const child = spawn(require('electron'), [path.resolve(__dirname, '../fixtures/error-boundary/main.cjs'), html],
    { windowsHide: true });
  const exited = once(child, 'exit');
  let stdout = '', stderr = '';
  child.stdout.on('data', chunk => { stdout += chunk; });
  child.stderr.on('data', chunk => { stderr += chunk; });
  t.after(async () => {
    if (child.exitCode === null) child.kill();
    await exited;
    await rm(directory, { recursive: true, force: true, maxRetries: 5 });
  });
  const [code] = await exited;
  assert.equal(code, 0, stderr);
  assert.match(stdout, /ERROR_BOUNDARY_OK/);
});
