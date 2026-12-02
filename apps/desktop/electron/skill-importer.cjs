const fs = require('node:fs/promises');
const path = require('node:path');
const { tmpdir } = require('node:os');
const zlib = require('node:zlib');
const YAML = require('yaml');

const MAX_ARCHIVE_BYTES = 25 * 1024 * 1024;
const MAX_EXTRACTED_BYTES = 50 * 1024 * 1024;
const MAX_ARCHIVE_ENTRIES = 500;
const MAX_SKILL_MD_BYTES = 256 * 1024;
const MAX_SEARCH_DEPTH = 4;
const VALID_SKILL_NAME = /^[a-z0-9][a-z0-9-]{0,63}$/;
const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;
const IGNORED_DIRS = new Set(['.git', '__MACOSX', 'node_modules']);

function isIgnoredEntry(normalized) {
  const parts = normalized.split('/');
  return parts.some(part => part === '__MACOSX' || part === '.DS_Store' || part === '.git');
}

function validateRelativeZipPath(rawName) {
  const normalized = rawName.replace(/\\/g, '/').replace(/\/+$/, '');
  if (!normalized) return '';
  if (normalized.startsWith('/') || /^[A-Za-z]:/.test(normalized)) {
    throw new Error('压缩包包含不安全的绝对路径：' + rawName);
  }
  const parts = normalized.split('/');
  for (const part of parts) {
    if (!part || part === '.' || part === '..') {
      throw new Error('压缩包包含不安全的相对路径：' + rawName);
    }
  }
  return normalized;
}

function findEocd(buffer) {
  const minOffset = Math.max(0, buffer.length - 65557);
  for (let offset = buffer.length - 22; offset >= minOffset; offset--) {
    if (buffer.readUInt32LE(offset) === 0x06054b50) {
      const commentLen = buffer.readUInt16LE(offset + 20);
      if (offset + 22 + commentLen === buffer.length) return offset;
    }
  }
  throw new Error('所选文件不是有效的 ZIP 压缩包。');
}

async function extractZipSafely(zipFile, destination) {
  const info = await fs.stat(zipFile);
  if (!info.isFile()) throw new Error('请选择有效的 ZIP 文件。');
  if (info.size > MAX_ARCHIVE_BYTES) {
    throw new Error('压缩包体积超过 25 MiB 上限。');
  }
  const buffer = await fs.readFile(zipFile);
  const eocd = findEocd(buffer);
  const entryCount = buffer.readUInt16LE(eocd + 10);
  const centralSize = buffer.readUInt32LE(eocd + 12);
  const centralOffset = buffer.readUInt32LE(eocd + 16);
  if (entryCount === 0xffff || centralSize === 0xffffffff || centralOffset === 0xffffffff) {
    throw new Error('暂不支持 ZIP64 超大压缩包，请解压后按文件夹导入。');
  }
  if (entryCount > MAX_ARCHIVE_ENTRIES) {
    throw new Error('压缩包内文件数超过 500 个上限。');
  }
  if (centralOffset + centralSize > buffer.length) {
    throw new Error('ZIP 压缩包目录结构已损坏。');
  }

  let cursor = centralOffset;
  let extractedBytes = 0;
  const realDest = path.resolve(destination);
  for (let index = 0; index < entryCount; index++) {
    if (cursor + 46 > buffer.length || buffer.readUInt32LE(cursor) !== 0x02014b50) {
      throw new Error('ZIP 压缩包目录记录损坏。');
    }
    const flags = buffer.readUInt16LE(cursor + 8);
    const method = buffer.readUInt16LE(cursor + 10);
    const compressedSize = buffer.readUInt32LE(cursor + 20);
    const uncompressedSize = buffer.readUInt32LE(cursor + 24);
    const nameLen = buffer.readUInt16LE(cursor + 28);
    const extraLen = buffer.readUInt16LE(cursor + 30);
    const commentLen = buffer.readUInt16LE(cursor + 32);
    const externalAttr = buffer.readUInt32LE(cursor + 38);
    const localOffset = buffer.readUInt32LE(cursor + 42);
    const nameBytes = buffer.subarray(cursor + 46, cursor + 46 + nameLen);
    cursor += 46 + nameLen + extraLen + commentLen;

    if (flags & 0x0001) throw new Error('暂不支持加密的 ZIP 压缩包，请先解压后再导入。');
    const rawName = nameBytes.toString('utf8');
    const isDirectory = rawName.endsWith('/') || rawName.endsWith('\\');
    const unixMode = (externalAttr >>> 16) & 0o170000;
    if (unixMode === 0o120000) {
      throw new Error('压缩包包含符号链接，出于安全原因拒绝导入：' + rawName);
    }

    const normalized = validateRelativeZipPath(rawName);
    if (!normalized || isIgnoredEntry(normalized)) continue;
    const target = path.resolve(realDest, normalized);
    if (target !== realDest && !target.startsWith(realDest + path.sep)) {
      throw new Error('压缩包路径越界：' + rawName);
    }
    if (isDirectory) {
      await fs.mkdir(target, { recursive: true });
      continue;
    }

    extractedBytes += uncompressedSize;
    if (extractedBytes > MAX_EXTRACTED_BYTES) {
      throw new Error('压缩包解压后体积超过 50 MiB 上限。');
    }
    if (localOffset + 30 > buffer.length || buffer.readUInt32LE(localOffset) !== 0x04034b50) {
      throw new Error('ZIP 压缩包本地文件头损坏：' + rawName);
    }
    const localNameLen = buffer.readUInt16LE(localOffset + 26);
    const localExtraLen = buffer.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + localNameLen + localExtraLen;
    const dataEnd = dataStart + compressedSize;
    if (dataEnd > buffer.length) throw new Error('ZIP 压缩包数据截断：' + rawName);
    const compressed = buffer.subarray(dataStart, dataEnd);
    let content;
    if (method === 0) content = compressed;
    else if (method === 8) content = zlib.inflateRawSync(compressed, { maxOutputLength: MAX_EXTRACTED_BYTES });
    else throw new Error('不支持的 ZIP 压缩算法（method ' + method + '）：' + rawName);

    if (content.length !== uncompressedSize) {
      extractedBytes += content.length - uncompressedSize;
      if (extractedBytes > MAX_EXTRACTED_BYTES) {
        throw new Error('压缩包解压后体积超过 50 MiB 上限。');
      }
    }
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, content);
  }
}

async function parseSkillDirectory(directory) {
  const skillFile = path.join(directory, 'SKILL.md');
  const fileStat = await fs.lstat(skillFile);
  if (!fileStat.isFile()) throw new Error('SKILL.md 必须是普通文件。');
  if (fileStat.size > MAX_SKILL_MD_BYTES) throw new Error('SKILL.md 超过 256 KiB 上限。');
  const raw = await fs.readFile(skillFile);
  if (raw.includes(0)) throw new Error('SKILL.md 不是有效的 UTF-8 文本文件。');
  const text = new TextDecoder('utf-8', { fatal: true }).decode(raw).replace(/^\uFEFF/, '');
  const match = text.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  if (!match) {
    throw new Error('SKILL.md 缺少 YAML 头部（需要包含 name 与 description）：' + path.basename(directory));
  }
  let metadata;
  try {
    metadata = YAML.parse(match[1]);
  } catch (error) {
    throw new Error('SKILL.md 的 YAML 头部解析失败：' + error.message);
  }
  const name = typeof metadata?.name === 'string' ? metadata.name.trim() : '';
  const description = typeof metadata?.description === 'string' ? metadata.description.trim() : '';
  const body = text.slice(match[0].length).trim();
  if (!name || !description) {
    throw new Error('SKILL.md 的 YAML 头部必须同时包含非空的 name 和 description。');
  }
  if (!VALID_SKILL_NAME.test(name) || WINDOWS_RESERVED.test(name)) {
    throw new Error(`技能名称 "${name}" 无效：仅支持 1–64 位小写字母、数字和连字符，且以字母或数字开头。`);
  }
  if (!body) {
    throw new Error(`技能 "${name}" 的 SKILL.md 缺少正文说明。`);
  }
  return { name, description, sourceDir: directory, folderName: name };
}

async function hasDirectSkillMd(directory) {
  try {
    return (await fs.lstat(path.join(directory, 'SKILL.md'))).isFile();
  } catch {
    return false;
  }
}

async function discoverSkillDirectories(root, depth = 0) {
  if (await hasDirectSkillMd(root)) return [root];
  if (depth >= MAX_SEARCH_DEPTH) return [];
  const entries = await fs.readdir(root, { withFileTypes: true });
  const found = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
    if (IGNORED_DIRS.has(entry.name) || entry.name.startsWith('.')) continue;
    found.push(...await discoverSkillDirectories(path.join(root, entry.name), depth + 1));
  }
  return found;
}

async function findExistingUserSkills(skillsDirectory) {
  const byName = new Map();
  let entries;
  try {
    entries = await fs.readdir(skillsDirectory, { withFileTypes: true });
  } catch (error) {
    if (error.code === 'ENOENT') return byName;
    throw error;
  }
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.isSymbolicLink() || entry.name.startsWith('.')) continue;
    const full = path.join(skillsDirectory, entry.name);
    if (!await hasDirectSkillMd(full)) continue;
    try {
      const content = await fs.readFile(path.join(full, 'SKILL.md'), 'utf8');
      const match = content.replace(/^\uFEFF/, '').match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
      const parsed = match ? YAML.parse(match[1]) : null;
      const skillName = typeof parsed?.name === 'string' && parsed.name.trim()
        ? parsed.name.trim() : entry.name;
      byName.set(skillName, full);
    } catch {
      byName.set(entry.name, full);
    }
  }
  return byName;
}

async function copyDirectorySafely(source, target) {
  const entries = await fs.readdir(source, { withFileTypes: true });
  await fs.mkdir(target, { recursive: true });
  for (const entry of entries) {
    if (IGNORED_DIRS.has(entry.name) || entry.name === '.DS_Store') continue;
    if (entry.isSymbolicLink()) {
      throw new Error('技能目录包含符号链接，出于安全原因拒绝导入：' + entry.name);
    }
    const from = path.join(source, entry.name);
    const to = path.join(target, entry.name);
    if (entry.isDirectory()) {
      await copyDirectorySafely(from, to);
    } else if (entry.isFile()) {
      await fs.copyFile(from, to);
    }
  }
}

async function prepareSkillImport(sourcePath, destinationSkillsDir, builtinNames = new Set()) {
  const resolved = path.resolve(sourcePath);
  const stat = await fs.stat(resolved);
  let staging = null;
  let searchRoot = resolved;
  const cleanup = async () => {
    if (staging) await fs.rm(staging, { recursive: true, force: true, maxRetries: 5 });
  };
  try {
    if (stat.isFile()) {
      if (!resolved.toLowerCase().endsWith('.zip')) {
        throw new Error('请选择包含 SKILL.md 的文件夹，或 .zip 压缩包。');
      }
      staging = await fs.mkdtemp(path.join(tmpdir(), 'jharness-skill-import-'));
      await extractZipSafely(resolved, staging);
      searchRoot = staging;
    } else if (!stat.isDirectory()) {
      throw new Error('请选择有效的文件夹或 .zip 压缩包。');
    }

    const dirs = await discoverSkillDirectories(searchRoot);
    if (!dirs.length) {
      throw new Error('所选位置中未找到 SKILL.md，请选择包含 SKILL.md 的技能文件夹或 ZIP 压缩包。');
    }
    const skills = [];
    const seenNames = new Set();
    const existingByName = await findExistingUserSkills(destinationSkillsDir);
    for (const dir of dirs) {
      const parsed = await parseSkillDirectory(dir);
      if (seenNames.has(parsed.name)) {
        throw new Error(`所选来源中存在重复的技能名称 "${parsed.name}"，请单独导入。`);
      }
      seenNames.add(parsed.name);
      const targetDir = path.join(destinationSkillsDir, parsed.folderName);
      let existingDir = existingByName.get(parsed.name) || null;
      if (!existingDir) {
        try {
          await fs.lstat(targetDir);
          existingDir = targetDir;
        } catch { /* absent */ }
      }
      skills.push({
        ...parsed,
        targetDir,
        existingDir,
        overridesBuiltin: builtinNames.has(parsed.name)
      });
    }
    return { skills, cleanup };
  } catch (error) {
    await cleanup();
    throw error;
  }
}

async function applySkillImport(prepared, destinationSkillsDir, { overwrite = false } = {}) {
  const conflicts = prepared.skills.filter(item => item.existingDir);
  if (conflicts.length && !overwrite) {
    throw new Error('已存在同名技能：' + conflicts.map(item => item.name).join('、'));
  }
  await fs.mkdir(destinationSkillsDir, { recursive: true });
  const destReal = await fs.realpath(destinationSkillsDir);
  const imported = [];
  for (const item of prepared.skills) {
    const targetDir = path.resolve(destReal, item.folderName);
    if (!targetDir.startsWith(destReal + path.sep)) {
      throw new Error('目标技能路径越界：' + item.folderName);
    }
    if (item.existingDir && path.resolve(item.existingDir) !== targetDir) {
      const existingReal = await fs.realpath(item.existingDir);
      if (existingReal.startsWith(destReal + path.sep)) {
        await fs.rm(existingReal, { recursive: true, force: true, maxRetries: 5 });
      }
    }
    const sourceReal = await fs.realpath(item.sourceDir);
    if (targetDir === sourceReal) {
      imported.push({
        name: item.name,
        description: item.description,
        directory: targetDir,
        overwrote: true,
        overridesBuiltin: item.overridesBuiltin
      });
      continue;
    }
    if (targetDir.startsWith(sourceReal + path.sep)) {
      throw new Error('不能将技能目录导入到其自身子目录中。');
    }
    await fs.rm(targetDir, { recursive: true, force: true, maxRetries: 5 });
    await copyDirectorySafely(item.sourceDir, targetDir);
    imported.push({
      name: item.name,
      description: item.description,
      directory: targetDir,
      overwrote: Boolean(item.existingDir),
      overridesBuiltin: item.overridesBuiltin
    });
  }
  return imported;
}

module.exports = { prepareSkillImport, applySkillImport, extractZipSafely };
