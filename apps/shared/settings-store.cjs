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

const DARK_THEME_PRESETS = ['pure-black', 'charcoal', 'slate', 'warm-dark', 'custom'];
const LIGHT_THEME_PRESETS = ['pure-white', 'soft-gray', 'warm-paper', 'custom'];
const PRESET_PERMISSIONS = ['plan', 'ask', 'assist', 'create', 'full'];
const EFFORT_VALUES = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];

const BUILTIN_PRESETS = [
  {
    id: 'builtin:standard',
    builtin: true,
    name: '标准协作',
    enName: 'Standard',
    description: '日常编码与问答的平衡模式，由模型协助审查文件改动。',
    enDescription: 'Balanced coding and Q&A with model-assisted file review.',
    permission: 'assist',
    durable: false,
    modelId: '',
    effort: '',
    instructions: ''
  },
  {
    id: 'builtin:plan',
    builtin: true,
    name: '只读规划',
    enName: 'Read-only Plan',
    description: '只读探索代码库并输出实施方案，不修改项目文件。',
    enDescription: 'Explore the workspace read-only and propose a plan without editing files.',
    permission: 'plan',
    durable: false,
    modelId: '',
    effort: '',
    instructions: ''
  },
  {
    id: 'builtin:deep',
    builtin: true,
    name: '深度编码',
    enName: 'Deep Coding',
    description: '开启可续跑任务队列与高推理强度，适合多步骤复杂改动。',
    enDescription: 'Resumable runs with high reasoning effort for multi-step changes.',
    permission: 'assist',
    durable: true,
    modelId: '',
    effort: 'high',
    instructions: ''
  }
];

function clampInt(value, min, max, fallback) {
  const num = Number(value);
  return Number.isFinite(num) ? Math.max(min, Math.min(max, Math.round(num))) : fallback;
}

function normalizePalette(input, presets, defaults) {
  const source = input && typeof input === 'object' ? input : {};
  return {
    preset: presets.includes(source.preset) ? source.preset : defaults.preset,
    background: clampInt(source.background, 0, 100, defaults.background),
    foreground: clampInt(source.foreground, 0, 100, defaults.foreground),
    accent: clampInt(source.accent, 0, 360, defaults.accent)
  };
}

function normalizeFontFamily(value) {
  if (typeof value !== 'string') return '';
  return value.replace(/[\r\n<>\\"]/g, '').trim().slice(0, 200);
}

function appearance(settings) {
  const raw = settings?.appearance && typeof settings.appearance === 'object' ? settings.appearance : {};
  return {
    theme: ['light', 'dark', 'system'].includes(raw.theme) ? raw.theme : 'light',
    language: ['zh-CN', 'en'].includes(raw.language) ? raw.language : 'zh-CN',
    fontSize: clampInt(raw.fontSize, 12, 20, 14),
    codeFontSize: clampInt(raw.codeFontSize, 10, 16, 13),
    fontFamily: normalizeFontFamily(raw.fontFamily),
    codeFontFamily: normalizeFontFamily(raw.codeFontFamily),
    sendKey: ['enter', 'ctrl-enter'].includes(raw.sendKey) ? raw.sendKey : 'enter',
    busyBehavior: ['steer', 'queue'].includes(raw.busyBehavior) ? raw.busyBehavior : 'steer',
    linkTarget: ['browser', 'external'].includes(raw.linkTarget) ? raw.linkTarget : 'browser',
    darkPalette: normalizePalette(raw.darkPalette, DARK_THEME_PRESETS, {
      preset: 'pure-black', background: 0, foreground: 92, accent: 222
    }),
    lightPalette: normalizePalette(raw.lightPalette, LIGHT_THEME_PRESETS, {
      preset: 'pure-white', background: 0, foreground: 86, accent: 222
    })
  };
}

function normalizePreset(item) {
  if (!item || typeof item !== 'object') return null;
  const id = typeof item.id === 'string' ? item.id.trim() : '';
  const name = typeof item.name === 'string' ? item.name.trim().slice(0, 48) : '';
  if (!id || !name || id.startsWith('builtin:')) return null;
  return {
    id,
    builtin: false,
    name,
    description: typeof item.description === 'string' ? item.description.trim().slice(0, 200) : '',
    permission: PRESET_PERMISSIONS.includes(item.permission) ? item.permission : 'assist',
    durable: item.durable === true,
    modelId: typeof item.modelId === 'string' ? item.modelId.trim() : '',
    effort: EFFORT_VALUES.includes(item.effort) ? item.effort : '',
    instructions: typeof item.instructions === 'string' ? item.instructions.trim().slice(0, 4000) : ''
  };
}

function customPresets(settings) {
  if (!Array.isArray(settings?.presets)) return [];
  const seen = new Set();
  const list = [];
  for (const item of settings.presets) {
    const normalized = normalizePreset(item);
    if (normalized && !seen.has(normalized.id)) {
      seen.add(normalized.id);
      list.push(normalized);
    }
  }
  return list;
}

function allPresets(settings) {
  return [...BUILTIN_PRESETS, ...customPresets(settings)];
}

function defaultPresetId(settings) {
  const configured = typeof settings?.defaultPresetId === 'string' ? settings.defaultPresetId : '';
  return allPresets(settings).some(item => item.id === configured) ? configured : BUILTIN_PRESETS[0].id;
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

module.exports = { appearance, subagentLimit, BUILTIN_PRESETS, customPresets, allPresets, defaultPresetId, normalizePreset,
  DEFAULT_WORKSPACE_DIRECTORY, DEFAULT_WORKSPACE_NAME, readSettings, updateSettings,
  findProject, legacyProject, defaultWorkspaceDirectory, ensureDefaultWorkspace, insertProject, addProject };
