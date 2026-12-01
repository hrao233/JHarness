const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');

const DEFAULT_WORKSPACE_DIRECTORY = 'default-workspace';
const DEFAULT_WORKSPACE_NAME = '默认工作区';

function readJson(file, fallback) {
  for (let attempt = 0; ; attempt++) {
    try {
      return JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (error) {
      if (error.code === 'ENOENT') return fallback;
      if (process.platform !== 'win32' || !['EPERM', 'EACCES', 'EBUSY'].includes(error.code) || attempt >= 5) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20 * (attempt + 1));
    }
  }
}

function subagentLimit(settings, project) {
  const configured = project?.subagentLimit ?? settings.subagentLimit;
  return Number.isFinite(configured) ? Math.max(1, Math.min(8, Math.trunc(configured))) : 4;
}

function appearance(settings) {
  const { theme, language } = settings.appearance || {};
  return {
    theme: ['light', 'dark', 'system'].includes(theme) ? theme : 'light',
    language: ['zh-CN', 'en'].includes(language) ? language : 'zh-CN'
  };
}

function readSettings(directory) {
  return readJson(path.join(directory, 'settings.json'), { projects: [] });
}

function updateSettings(directory, change) {
  // The OS releases SQLite's writer lock even when a process is killed.
  const { DatabaseSync } = require('node:sqlite');
  fs.mkdirSync(directory, { recursive: true });
  const lock = new DatabaseSync(path.join(directory, 'settings-lock.sqlite'));
  try {
    lock.exec('PRAGMA busy_timeout=15000');
    lock.exec('BEGIN IMMEDIATE');
    const settings = readSettings(directory);
    const before = JSON.stringify(settings);
    const result = change(settings);
    if (JSON.stringify(settings) !== before) {
      const file = path.join(directory, 'settings.json');
      const temporary = file + '.' + randomUUID() + '.tmp';
      try {
        fs.writeFileSync(temporary, JSON.stringify(settings, null, 2) + '\n', 'utf8');
        for (let attempt = 0; ; attempt++) {
          try {
            fs.renameSync(temporary, file);
            break;
          } catch (error) {
            if (process.platform !== 'win32' || !['EPERM', 'EACCES', 'EBUSY'].includes(error.code) || attempt >= 5) throw error;
            Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20 * (attempt + 1));
          }
        }
      } finally {
        fs.rmSync(temporary, { force: true });
      }
    }
    return result;
  } finally {
    lock.close();
  }
}

function pathKey(directory) {
  try { directory = fs.realpathSync.native(directory); }
  catch (error) { if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error; }
  return process.platform === 'win32' ? directory.toLowerCase() : directory;
}

function sameDirectory(left, right) {
  return typeof left === 'string' && typeof right === 'string' && pathKey(left) === pathKey(right);
}

function findProject(settings, directory) {
  return settings.projects.find(item => typeof item.directory === 'string'
    && sameDirectory(item.directory, directory));
}

function legacyProject(data, directory) {
  let resolved = directory;
  try { resolved = fs.realpathSync.native(directory); } catch { /* Removed projects keep their CLI identity. */ }
  return readJson(path.join(data, 'cli-projects.json'), {}).projects?.[resolved.toLowerCase()];
}

function defaultWorkspaceDirectory(dataDirectory) {
  return path.join(dataDirectory, DEFAULT_WORKSPACE_DIRECTORY);
}

function ensureDefaultWorkspace(settings, dataDirectory) {
  if (!Array.isArray(settings.projects)) settings.projects = [];
  const directory = defaultWorkspaceDirectory(dataDirectory);
  fs.mkdirSync(directory, { recursive: true });
  let project = settings.projects.find(item => item?.isDefault === true);
  if (!project) {
    // A project registered before this feature may already point at the managed
    // directory. Upgrade it instead of adding a duplicate.
    project = settings.projects.find(item => sameDirectory(item?.directory, directory));
    if (project) {
      project.isDefault = true;
      project.name = DEFAULT_WORKSPACE_NAME;
    }
  }
  if (!project) {
    project = { id: randomUUID(), directory, name: DEFAULT_WORKSPACE_NAME,
      isDefault: true, sessions: [] };
    settings.projects.unshift(project);
    return project;
  }
  if (!sameDirectory(project.directory, directory)) project.directory = directory;
  if (!project.name) project.name = DEFAULT_WORKSPACE_NAME;
  if (!Array.isArray(project.sessions)) project.sessions = [];
  const index = settings.projects.indexOf(project);
  if (index > 0) {
    settings.projects.splice(index, 1);
    settings.projects.unshift(project);
  }
  return project;
}

function insertProject(settings, project) {
  if (!Array.isArray(settings.projects)) settings.projects = [];
  // The managed default workspace always keeps the first position.
  settings.projects.splice(settings.projects[0]?.isDefault ? 1 : 0, 0, project);
  return project;
}

function addProject(settings, directory, legacy) {
  const project = { id: legacy?.projectId || randomUUID(), directory,
    name: path.basename(directory) || directory, sessions: [] };
  if (legacy?.sessionId) project.sessions.push({ id: legacy.sessionId, title: 'CLI 会话' });
  return insertProject(settings, project);
}

module.exports = { appearance, subagentLimit, DEFAULT_WORKSPACE_DIRECTORY, DEFAULT_WORKSPACE_NAME, readSettings, updateSettings,
  findProject, legacyProject, defaultWorkspaceDirectory, ensureDefaultWorkspace, insertProject, addProject };
