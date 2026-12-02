const { test } = require('node:test');
const assert = require('node:assert/strict');
const { existsSync, mkdtempSync, mkdirSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const path = require('node:path');
const { addProject, allPresets, appearance, defaultPresetId, defaultWorkspaceDirectory, ensureDefaultWorkspace, findProject, normalizePreset } =
  require('../../shared/settings-store.cjs');
const { registerIpcSettings } = require('../electron/ipc-settings.cjs');

function temporaryDirectory() {
  return mkdtempSync(path.join(tmpdir(), 'jharness-settings-'));
}

test('ensureDefaultWorkspace creates a managed workspace at the first position once', () => {
  const temporary = temporaryDirectory();
  try {
    const data = path.join(temporary, 'data');
    const directory = defaultWorkspaceDirectory(data);
    const settings = { projects: [{ id: 'existing', directory: path.join(temporary, 'project'), sessions: [] }] };
    const created = ensureDefaultWorkspace(settings, data);
    assert.equal(existsSync(directory), true);
    assert.equal(created.isDefault, true);
    assert.equal(created.name, '默认工作区');
    assert.equal(created.directory, directory);
    assert.deepEqual(created.sessions, []);
    assert.equal(settings.projects[0], created);
    assert.equal(settings.projects[1].id, 'existing');
    assert.equal(findProject(settings, directory), created, 'opening the managed folder must reuse its project');

    ensureDefaultWorkspace(settings, data);
    assert.equal(settings.projects.length, 2);
    assert.equal(settings.projects[0].id, created.id);
    assert.equal(settings.projects[0].isDefault, true);
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
});

test('ensureDefaultWorkspace upgrades an existing workspace path and keeps its sessions', () => {
  const temporary = temporaryDirectory();
  try {
    const data = path.join(temporary, 'data');
    const directory = defaultWorkspaceDirectory(data);
    mkdirSync(directory, { recursive: true });
    const settings = { projects: [
      { id: 'other', directory: path.join(temporary, 'project'), sessions: [] },
      { id: 'managed', directory, name: 'default-workspace', sessions: [{ id: 'session-a' }] }
    ] };
    const project = ensureDefaultWorkspace(settings, data);
    assert.equal(settings.projects.length, 2);
    assert.equal(project.id, 'managed');
    assert.equal(project.isDefault, true);
    assert.equal(project.name, '默认工作区');
    assert.deepEqual(project.sessions, [{ id: 'session-a' }]);
    assert.equal(settings.projects[0].id, 'managed');
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
});

test('ensureDefaultWorkspace heals the directory after a backup restore elsewhere', () => {
  const temporary = temporaryDirectory();
  try {
    const data = path.join(temporary, 'restored-data');
    const oldDirectory = path.join(temporary, 'old-machine', 'default-workspace');
    mkdirSync(oldDirectory, { recursive: true });
    const settings = { projects: [
      { id: 'other', directory: path.join(temporary, 'project'), sessions: [] },
      { id: 'managed', directory: oldDirectory, name: '默认工作区', isDefault: true,
        sessions: [{ id: 'session-a' }] }
    ] };
    const project = ensureDefaultWorkspace(settings, data);
    assert.equal(project.id, 'managed');
    assert.equal(project.directory, defaultWorkspaceDirectory(data));
    assert.equal(existsSync(project.directory), true);
    assert.deepEqual(project.sessions, [{ id: 'session-a' }]);
    assert.equal(settings.projects[0].id, 'managed');
    assert.equal(existsSync(oldDirectory), true, 'healing must not delete the old directory');
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
});

test('addProject inserts after the default workspace and keeps it first', () => {
  const temporary = temporaryDirectory();
  try {
    const data = path.join(temporary, 'data');
    const settings = { projects: [] };
    ensureDefaultWorkspace(settings, data);
    const first = path.join(temporary, 'first');
    const second = path.join(temporary, 'second');
    mkdirSync(first);
    mkdirSync(second);
    addProject(settings, first);
    addProject(settings, second);
    assert.equal(settings.projects.length, 3);
    assert.equal(settings.projects[0].isDefault, true);
    assert.equal(settings.projects[1].directory, second);
    assert.equal(settings.projects[2].directory, first);

    const plain = { projects: [] };
    addProject(plain, first);
    assert.equal(plain.projects[0].directory, first);
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
});

test('appearance normalizes palettes, typography, and interaction preferences with safe bounds', () => {
  const defaults = appearance({});
  assert.equal(defaults.theme, 'light');
  assert.equal(defaults.language, 'zh-CN');
  assert.equal(defaults.fontSize, 14);
  assert.equal(defaults.codeFontSize, 13);
  assert.equal(defaults.sendKey, 'enter');
  assert.equal(defaults.busyBehavior, 'steer');
  assert.equal(defaults.linkTarget, 'browser');
  assert.equal(defaults.darkPalette.preset, 'pure-black');
  assert.equal(defaults.darkPalette.background, 0);

  const custom = appearance({
    appearance: {
      theme: 'dark',
      language: 'en',
      fontSize: 99,
      codeFontSize: 4,
      fontFamily: '"Inter", <script>',
      codeFontFamily: 'JetBrains Mono',
      sendKey: 'ctrl-enter',
      busyBehavior: 'queue',
      linkTarget: 'external',
      darkPalette: { preset: 'custom', background: 150, foreground: -5, accent: 420 },
      lightPalette: { preset: 'warm-paper', background: 68, foreground: 82, accent: 28 }
    }
  });
  assert.equal(custom.fontSize, 20);
  assert.equal(custom.codeFontSize, 10);
  assert.equal(custom.fontFamily, 'Inter, script');
  assert.equal(custom.codeFontFamily, 'JetBrains Mono');
  assert.equal(custom.sendKey, 'ctrl-enter');
  assert.equal(custom.busyBehavior, 'queue');
  assert.equal(custom.linkTarget, 'external');
  assert.deepEqual(custom.darkPalette, { preset: 'custom', background: 100, foreground: 0, accent: 360 });
  assert.deepEqual(custom.lightPalette, { preset: 'warm-paper', background: 68, foreground: 82, accent: 28 });
});

test('presets IPC creates, updates, sets default, and deletes custom presets cleanly', async () => {
  const state = {
    models: [{ id: 'm1', model: 'deepseek-flash', provider: 'deepseek', encryptedKey: 'enc' }],
    defaultModelId: 'm1',
    auxModelId: '',
    presets: [],
    appearance: {}
  };
  const handlers = new Map();
  let seq = 0;
  let openedUrl = '';
  registerIpcSettings({
    handleMain: (channel, fn) => handlers.set(channel, fn),
    getWin: () => ({}),
    call: async () => [],
    publicSettings: () => ({
      models: state.models,
      defaultModelId: state.defaultModelId,
      auxModelId: state.auxModelId,
      presets: allPresets(state),
      defaultPresetId: defaultPresetId(state),
      appearance: appearance(state)
    }),
    changeSettings: fn => fn(state),
    randomUUID: () => 'preset-' + (++seq),
    dialog: {},
    app: {},
    createMcpActions: () => ({ save() {}, setEnabled() {} }),
    modelInput: x => x,
    resolveEffort: () => '',
    safeStorage: { isEncryptionAvailable: () => true },
    subagentLimit: () => 4,
    appearance,
    allPresets,
    defaultPresetId,
    normalizePreset,
    userWorkspace: () => '',
    projectParts: async () => [],
    path,
    shell: { openExternal: async url => { openedUrl = url; } },
    mkdirSync: () => {}
  });

  const saved = await handlers.get('jh:save-preset')(null, {
    name: '代码审查',
    description: '只读审查改动',
    permission: 'plan',
    durable: true,
    modelId: 'm1',
    effort: 'high',
    instructions: '重点关注边界条件与并发问题。',
    makeDefault: true
  });
  assert.equal(saved.savedPresetId, 'preset-1');
  assert.equal(saved.defaultPresetId, 'preset-1');
  assert.ok(saved.presets.some(item => item.id === 'preset-1' && item.instructions.includes('边界条件')));

  const afterAux = await handlers.get('jh:set-aux-model')(null, 'm1');
  assert.equal(afterAux.auxModelId, 'm1');

  const afterDelModel = await handlers.get('jh:delete-model')(null, 'm1');
  assert.equal(afterDelModel.models.length, 0);
  assert.equal(afterDelModel.auxModelId, '');
  assert.equal(state.presets[0].modelId, '');

  const afterDelete = await handlers.get('jh:delete-preset')(null, 'preset-1');
  assert.equal(afterDelete.defaultPresetId, 'builtin:standard');
  assert.equal(afterDelete.presets.some(item => item.id === 'preset-1'), false);

  await handlers.get('jh:open-external-url')(null, 'https://example.com/docs');
  assert.equal(openedUrl, 'https://example.com/docs');
  await assert.rejects(() => handlers.get('jh:open-external-url')(null, 'file:///C:/Windows'), /HTTP/);
});
