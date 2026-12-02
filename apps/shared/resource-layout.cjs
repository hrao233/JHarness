const fs = require('node:fs');
const path = require('node:path');

// Both desktop and CLI resolve this layout. Only the user directories are writable.
function resourceLayout(root, dataDirectory) {
  const bundled = fs.existsSync(path.join(root, 'bundled', 'catalog.json'))
    ? path.join(root, 'bundled') : path.join(root, 'resources', 'bundled');
  const runtime = path.join(root, 'document-runtime');
  const user = path.join(dataDirectory, 'workspaces');
  let catalog = { plugins: [] };
  if (fs.existsSync(path.join(bundled, 'catalog.json'))) {
    catalog = JSON.parse(fs.readFileSync(path.join(bundled, 'catalog.json'), 'utf8'));
  }
  const sources = catalog.plugins.map(plugin => {
    const directory = path.resolve(bundled, plugin.path);
    const relative = path.relative(bundled, directory);
    if (path.isAbsolute(relative) || relative.split(path.sep).includes('..')) throw new Error('Invalid bundled plugin path');
    return { root: directory, scope: 'builtin:' + plugin.id, origin: '内置 · ' + plugin.name, skills: path.join(directory, 'skills') };
  });
  return { bundled, runtime, user, skills: path.join(user, 'skills'), plugins: path.join(user, 'plugins'), sources };
}

function initializeResources(layout) {
  fs.mkdirSync(layout.skills, { recursive: true });
  fs.mkdirSync(layout.plugins, { recursive: true });
}

function runtimeEnvironment(layout, base = process.env) {
  return { ...base,
    JHARNESS_BUILTIN_SKILLS: JSON.stringify(layout.sources.map(source => source.skills)),
    JHARNESS_DOCUMENT_RUNTIME: layout.runtime,
    JHARNESS_PYTHON: path.join(layout.runtime, 'python', 'python.exe'),
    JHARNESS_DOCUMENT_TOOL: path.join(layout.runtime, 'document_tool.py'),
    JHARNESS_SKILLS_DIRECTORY: layout.skills,
    PYTHONUTF8: '1', PYTHONDONTWRITEBYTECODE: '1'
  };
}

module.exports = { resourceLayout, initializeResources, runtimeEnvironment };
