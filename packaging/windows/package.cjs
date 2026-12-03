const { copyFileSync, cpSync, existsSync, lstatSync, mkdirSync, readdirSync, realpathSync, renameSync, rmSync,
  statSync,
  writeFileSync } = require('node:fs');
const { execFileSync } = require('node:child_process');
const path = require('node:path');
const { createManifest } = require('../../apps/desktop/electron/release-manifest.cjs');

const root = realpathSync(path.resolve(__dirname, '..', '..'));
const electron = path.dirname(require('electron'));
const backend = path.join(root, 'apps', 'backend', 'target', 'jharness-backend.jar');
const runtime = path.join(root, 'runtime');
const bundled = path.join(root, 'bundled');
const documentRuntime = path.join(root, 'document-runtime');
const output = path.join(root, 'release', 'win-unpacked');
const desktop = path.join(root, 'apps', 'desktop', 'electron');
const { name, productName, version } = require('../../package.json');
const notes = path.join(root, 'docs', 'releases', version + '.md');
const projectLicense = path.join(root, 'LICENSE');
const thirdPartyNotices = path.join(root, 'THIRD_PARTY_NOTICES.md');
const agentScopeLicense = path.join(root, 'licenses', 'AgentScope-Apache-2.0.txt');
if (process.platform !== 'win32' || process.arch !== 'x64') {
  throw new Error('This packaging command requires Windows x64.');
}
for (const input of [backend, path.join(runtime, 'bin', 'java.exe'),
  path.join(bundled, 'catalog.json'),
  path.join(documentRuntime, 'document_tool.py'),
  path.join(documentRuntime, 'python', 'python.exe'),
  path.join(documentRuntime, 'libreoffice', 'program', 'soffice.exe'),
  path.join(documentRuntime, 'libreoffice', 'program', 'soffice.com'),
  path.join(root, 'dist', 'index.html'), notes, projectLicense, thirdPartyNotices, agentScopeLicense]) {
  if (!existsSync(input)) throw new Error('Build prerequisite missing: ' + input);
}
const assets = path.join(root, 'dist', 'assets');
const chunks = readdirSync(assets).filter(file => file.endsWith('.js'));
if (!chunks.length) throw new Error('No JavaScript chunks found in ' + assets);
for (const chunk of chunks) {
  const bytes = statSync(path.join(assets, chunk)).size;
  if (bytes >= 500000) throw new Error('JavaScript chunk exceeds release budget: ' + chunk + ' (' + bytes + ' bytes)');
}

function git(args) {
  return execFileSync('git', args, { cwd: root, encoding: 'utf8', windowsHide: true,
    stdio: ['ignore', 'pipe', 'ignore'] }).trim();
}

let commit = 'unknown';
let sourceDirty = null;
try {
  commit = git(['rev-parse', 'HEAD']);
  sourceDirty = git(['status', '--porcelain', '--untracked-files=normal']).length > 0;
} catch {
  // Source archives may not contain Git metadata.
}

const parent = path.dirname(output);
mkdirSync(parent, { recursive: true });
const currentOutput = lstatSync(output, { throwIfNoEntry: false });
if (realpathSync(parent) !== parent || (currentOutput && !currentOutput.isDirectory())) {
  throw new Error('Unexpected Windows package output directory: ' + output);
}
if (currentOutput) rmSync(output, { recursive: true, force: true });
cpSync(electron, output, { recursive: true, filter: file => path.basename(file) !== 'default_app.asar' });
const resources = path.join(output, 'resources');
const app = path.join(resources, 'app');
mkdirSync(path.join(app, 'desktop'), { recursive: true });
mkdirSync(path.join(app, 'cli'), { recursive: true });
for (const file of ['main.cjs', 'packaged-smoke.cjs', 'ipc-conversation.cjs', 'ipc-browser.cjs', 'ipc-workspace.cjs', 'ipc-project.cjs', 'ipc-settings.cjs', 'backend-client.cjs', 'automation-scheduler.cjs', 'preload.cjs', 'browser-preload.cjs', 'backend-stderr.cjs', 'mcp-confirmation.cjs', 'context-parts.cjs', 'skill-importer.cjs',
  'worktree-manager.cjs', 'data-maintenance.cjs', 'automation-store.cjs', 'browser-pane.cjs', 'browser-shell.html',
  'antigravity.cjs', 'chatgpt-accounts.cjs', 'chatgpt-oauth.cjs']) {
  copyFileSync(path.join(desktop, file), path.join(app, 'desktop', file));
}
cpSync(path.dirname(require.resolve('ws/package.json')), path.join(app, 'node_modules', 'ws'), { recursive: true });
cpSync(path.dirname(require.resolve('yaml/package.json')), path.join(app, 'node_modules', 'yaml'), { recursive: true });
mkdirSync(path.join(app, 'shared'), { recursive: true });
copyFileSync(path.join(root, 'apps', 'shared', 'settings-store.cjs'),
  path.join(app, 'shared', 'settings-store.cjs'));
copyFileSync(path.join(root, 'apps', 'shared', 'resource-layout.cjs'),
  path.join(app, 'shared', 'resource-layout.cjs'));
copyFileSync(path.join(root, 'apps', 'cli', 'jharness-cli.cjs'),
  path.join(app, 'cli', 'jharness-cli.cjs'));
writeFileSync(path.join(app, 'package.json'), JSON.stringify({
  name, productName, version, main: 'desktop/main.cjs'
}));
cpSync(path.join(root, 'dist'), path.join(app, 'dist'), { recursive: true });
cpSync(runtime, path.join(resources, 'runtime'), { recursive: true });
cpSync(bundled, path.join(resources, 'bundled'), { recursive: true });
cpSync(documentRuntime, path.join(resources, 'document-runtime'), { recursive: true });
copyFileSync(backend, path.join(resources, 'backend.jar'));
const executable = path.join(output, 'JHarness.exe');
renameSync(path.join(output, 'electron.exe'), executable);
writeFileSync(path.join(output, 'jharness-cli.cmd'),
  '@echo off\r\nset ELECTRON_RUN_AS_NODE=1\r\n'
    + '"%~dp0JHarness.exe" "%~dp0resources\\app\\cli\\jharness-cli.cjs" %*\r\n');
copyFileSync(notes, path.join(output, 'RELEASE_NOTES.md'));
copyFileSync(projectLicense, path.join(output, 'JHarness-LICENSE.txt'));
copyFileSync(thirdPartyNotices, path.join(output, path.basename(thirdPartyNotices)));
copyFileSync(agentScopeLicense, path.join(output, path.basename(agentScopeLicense)));
console.log(executable);
createManifest(output, { version, commit, sourceDirty })
  .then(manifest => console.log('Manifest: ' + manifest.path))
  .catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
