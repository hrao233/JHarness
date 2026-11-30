const { test } = require('node:test');
const assert = require('node:assert/strict');
const { existsSync, mkdtempSync, mkdirSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const path = require('node:path');
const { addProject, defaultWorkspaceDirectory, ensureDefaultWorkspace, findProject } =
  require('../../shared/settings-store.cjs');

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
