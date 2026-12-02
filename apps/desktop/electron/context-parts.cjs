const fs = require('node:fs/promises');
const path = require('node:path');
const { TextDecoder } = require('node:util');
const YAML = require('yaml');

const maxBytes = 64 * 1024;
const maxImageBytes = 5 * 1024 * 1024;
const excluded = new Set(['node_modules', 'target', 'build', 'dist', 'vendor']);
const visible = entry => !entry.name.startsWith('.') && !excluded.has(entry.name.toLowerCase());

function formatSize(bytes) {
  if (bytes >= 1024 * 1024) return (bytes / (1024 * 1024)).toFixed(2) + ' MiB';
  return (bytes / 1024).toFixed(1) + ' KiB';
}

function decodeUtf8Buffer(buffer, truncated = false) {
  if (!truncated) {
    return new TextDecoder('utf-8', { fatal: true }).decode(buffer);
  }
  for (let trim = 0; trim <= Math.min(3, buffer.length); trim++) {
    try {
      return new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, buffer.length - trim));
    } catch { /* Trim incomplete multi-byte UTF-8 sequence at the 64 KiB cut boundary. */ }
  }
  throw new Error('请选择 UTF-8 文本或 PNG、JPEG、WebP 图片。');
}

async function readBytes(file, limit, sizeError) {
  const handle = await fs.open(file, 'r');
  try {
    const info = await handle.stat();
    if (!info.isFile()) throw new Error('请选择普通文件。');
    if (info.size > limit) throw new Error(sizeError);
    const buffer = Buffer.alloc(info.size + 1);
    let length = 0;
    while (length < buffer.length) {
      const { bytesRead } = await handle.read(buffer, length, buffer.length - length, null);
      if (!bytesRead) break;
      length += bytesRead;
    }
    if (length > info.size) throw new Error('文件在读取时发生变化，请重新添加。');
    return buffer.subarray(0, length);
  } finally {
    await handle.close();
  }
}

async function readText(file) {
  const buffer = await readBytes(file, maxBytes, '文本文件超过 64 KiB。');
  let text;
  try { text = decodeUtf8Buffer(buffer, false); }
  catch { throw new Error('请选择 UTF-8 文本或 PNG、JPEG、WebP 图片。'); }
  if (!text.trim() || text.includes('\u0000')) throw new Error('请选择非空 UTF-8 文本。');
  return text;
}

async function describeFileLocation(file, project) {
  try {
    const realProject = await fs.realpath(project);
    const realFile = await fs.realpath(file);
    const rel = path.relative(realProject, realFile);
    const inside = rel && !path.isAbsolute(rel) && !rel.split(path.sep).includes('..');
    if (inside) {
      const normalized = rel.replace(/\\/g, '/');
      return { inside: true, display: normalized, raw: realFile };
    }
    return { inside: false, display: realFile, raw: realFile };
  } catch {
    return { inside: false, display: file, raw: file };
  }
}

async function readTextOrPreview(file, project) {
  const handle = await fs.open(file, 'r');
  let info;
  let buffer;
  let truncated = false;
  try {
    info = await handle.stat();
    if (!info.isFile()) throw new Error('请选择普通文件。');
    const toRead = Math.min(info.size, maxBytes);
    truncated = info.size > maxBytes;
    buffer = Buffer.alloc(toRead);
    let length = 0;
    while (length < toRead) {
      const { bytesRead } = await handle.read(buffer, length, toRead - length, null);
      if (!bytesRead) break;
      length += bytesRead;
    }
    buffer = buffer.subarray(0, length);
  } finally {
    await handle.close();
  }
  const loc = await describeFileLocation(file, project);
  let text = null;
  try {
    const decoded = decodeUtf8Buffer(buffer, truncated);
    if (!decoded.includes('\u0000')) text = decoded;
  } catch {
    text = null;
  }
  if (text === null) {
    const scope = loc.inside ? `项目内路径：${loc.display}` : `本地路径：${loc.display}（位于当前项目目录之外）`;
    return `[二进制或非 UTF-8 文件附件]\n文件名：${path.basename(file)}\n大小：${formatSize(info.size)}\n${scope}\n说明：此文件不是纯 UTF-8 文本（如 PDF、Office 文档、压缩包或 GBK 编码文件），未内联原始字节。请按路径使用合适的工具、脚本或 Skill 读取与处理。`;
  }
  if (!text.trim()) {
    const scope = loc.inside ? `项目内路径：${loc.display}` : `本地路径：${loc.display}`;
    return `[空文本文件]\n文件名：${path.basename(file)}\n${scope}`;
  }
  if (!truncated) return text;
  const locationHint = loc.inside
    ? `该文件位于项目内：${loc.display}，如需查看后续内容请调用 read_file("${loc.display}", offset=..., limit=...)。`
    : `原始路径：${loc.display}（位于当前项目目录之外）。`;
  return `${text}\n\n[文件共 ${formatSize(info.size)}，已展示前 64 KiB 预览。${locationHint}]`;
}

async function entries(directory) {
  return fs.readdir(directory, { withFileTypes: true });
}

async function folderListing(directory) {
  const lines = [];
  async function visit(current, depth) {
    const children = (await entries(current)).filter(visible)
      .filter(entry => entry.isDirectory() || entry.isFile());
    children.sort((a, b) => a.name.localeCompare(b.name));
    for (const child of children) {
      if (lines.length >= 100) return;
      const target = path.join(current, child.name);
      lines.push(path.relative(directory, target) + (child.isDirectory() ? '/' : ''));
      if (child.isDirectory() && depth < 2) await visit(target, depth + 1);
    }
  }
  await visit(directory, 0);
  return '目录清单（最多三层、100 项）\n' + (lines.join('\n') || '空目录');
}

async function importAttachment(target, kind, project) {
  const name = path.basename(target) || target;
  let effectiveKind = kind;
  if (effectiveKind === 'auto') {
    const info = await fs.stat(target);
    if (info.isDirectory()) effectiveKind = 'folder';
    else if (info.isFile()) effectiveKind = 'file';
    else throw new Error('请选择普通文件或文件夹。');
  }
  if (effectiveKind === 'file') {
    const extension = path.extname(name).toLowerCase();
    if (['.png', '.jpg', '.jpeg', '.webp'].includes(extension)) {
      const buffer = await readBytes(target, maxImageBytes, '图片超过 5 MiB。');
      const isPng = extension === '.png';
      const isWebp = extension === '.webp';
      const valid = isPng
        ? buffer.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))
        : isWebp
          ? buffer.length >= 12 && buffer.subarray(0, 4).toString('ascii') === 'RIFF'
            && buffer.subarray(8, 12).toString('ascii') === 'WEBP'
          : buffer.subarray(0, 3).equals(Buffer.from('ffd8ff', 'hex'));
      if (!valid) throw new Error('图片格式与扩展名不符。');
      const mime = isPng ? 'image/png' : isWebp ? 'image/webp' : 'image/jpeg';
      return { name, kind: 'image', mime, image: buffer.toString('base64') };
    }
    return { name, kind: 'file', text: await readTextOrPreview(target, project) };
  }
  const relative = path.relative(project, target);
  const inProject = relative === '' || (!path.isAbsolute(relative) && !relative.split(path.sep).includes('..'));
  const prefix = inProject ? '项目内目录 ' + (relative || '.') : '附件目录 ' + name;
  return { name, kind: 'folder', text: prefix + '\n' + await folderListing(target) };
}

async function skillParts(root, scope, { metadataOnly = false, requested, origin } = {}) {
  const parts = [];
  const realRoot = await fs.realpath(root);
  async function inside(target) {
    const real = await fs.realpath(target);
    const relative = path.relative(realRoot, real);
    if (path.isAbsolute(relative) || relative.split(path.sep).includes('..')) {
      throw new Error('项目资料位于项目目录之外。');
    }
    return real;
  }
  async function scan(folder, plugin) {
    let directories;
    try { directories = await entries(await inside(folder)); } catch { return; }
    for (const entry of directories.filter(value => value.isDirectory() && visible(value))) {
      try {
        const skill = await inside(path.join(folder, entry.name, 'SKILL.md'));
        const content = await readText(skill);
        const frontmatter = content.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
        const metadata = frontmatter ? YAML.parse(frontmatter[1]) : {};
        const skillName = typeof metadata?.name === 'string' && metadata.name.trim() ? metadata.name.trim() : entry.name;
        const name = plugin ? plugin + ' / ' + skillName : skillName;
        const part = { name, kind: plugin ? 'plugin' : 'skill',
          source: path.relative(realRoot, skill), ...(scope !== 'project' && { scope }),
          ...(origin && { origin }) };
        if (requested && !requested.some(item =>
          item.source === part.source && item.kind === part.kind && item.scope === part.scope)) continue;
        if (metadataOnly) {
          if (!(await fs.stat(skill)).isFile()) continue;
        } else part.text = content;
        parts.push(part);
      } catch { /* Skip absent or unreadable skill instructions. */ }
    }
  }
  await scan(path.join(root, 'skills'));
  if (scope === 'project') await scan(path.join(root, '.agents', 'skills'));
  let plugins;
  const folder = path.join(root, 'plugins');
  try { plugins = await entries(await inside(folder)); } catch { return parts; }
  for (const entry of plugins.filter(value => value.isDirectory() && visible(value))) {
    const directory = path.join(folder, entry.name);
    try {
      const file = await inside(path.join(directory, '.codex-plugin', 'plugin.json'));
      const manifest = JSON.parse(await readText(file));
      const name = typeof manifest.name === 'string' ? manifest.name.slice(0, 80) : entry.name;
      const skillsDirectory = path.resolve(directory, typeof manifest.skills === 'string' ? manifest.skills : 'skills');
      const relative = path.relative(directory, skillsDirectory);
      if (path.isAbsolute(relative) || relative.split(path.sep).includes('..')) continue;
      await scan(skillsDirectory, name);
    } catch { /* Ignore entries without a valid local plugin manifest. */ }
  }
  return parts;
}

async function projectParts(root, userWorkspace, options = {}) {
  const effective = new Map();
  // Resolve the effective catalog BEFORE filtering a requested attachment, so a
  // stale selection cannot revive a shadowed skill. Same order as the backend.
  const scanOptions = { ...options, requested: undefined };
  const sources = [...(options.sources || []),
    ...(userWorkspace ? [{ root: userWorkspace, scope: 'global' }] : []),
    ...(root ? [{ root, scope: 'project' }] : [])];
  for (const source of sources) {
    try {
      for (const part of await skillParts(source.root, source.scope, { ...scanOptions, origin: source.origin })) {
        effective.set(part.kind + ':' + part.name, part);
      }
    } catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  const parts = [...effective.values()];
  return options.requested ? parts.filter(part => options.requested.some(item =>
    item.source === part.source && item.kind === part.kind && item.scope === part.scope)) : parts;
}

const label = part => ({ file: '文件', folder: '文件夹', image: '图片', skill: 'Skill', plugin: '插件 Skill' }[part.kind]
  + ' · ' + part.name);

module.exports = { importAttachment, projectParts, label };
