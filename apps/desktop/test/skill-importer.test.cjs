const { test } = require('node:test');
const assert = require('node:assert/strict');
const { mkdir, mkdtemp, readFile, rm, writeFile } = require('node:fs/promises');
const { existsSync } = require('node:fs');
const { tmpdir } = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const { prepareSkillImport, applySkillImport } = require('../electron/skill-importer.cjs');
const { projectParts } = require('../electron/context-parts.cjs');
const { registerIpcSettings } = require('../electron/ipc-settings.cjs');

function createZip(entries) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, 'utf8');
    const raw = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(entry.data || '', 'utf8');
    const method = entry.deflate ? 8 : 0;
    const payload = method === 8 ? zlib.deflateRawSync(raw) : raw;
    const crc = crc32(raw);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(crc >>> 0, 14);
    local.writeUInt32LE(payload.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    locals.push(local, nameBuf, payload);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(0x031e, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt32LE(crc >>> 0, 16);
    central.writeUInt32LE(payload.length, 20);
    central.writeUInt32LE(raw.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt32LE((entry.externalAttr || 0) >>> 0, 38);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, nameBuf);
    offset += local.length + nameBuf.length + payload.length;
  }
  const centralBuf = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, centralBuf, eocd]);
}

function crc32(buffer) {
  let crc = 0xffffffff;
  for (const byte of buffer) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) {
      crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

test('imports nested GitHub-style ZIP skills and preserves references', async () => {
  const temp = await mkdtemp(path.join(tmpdir(), 'jharness-skill-zip-'));
  try {
    const zipFile = path.join(temp, 'java-review-main.zip');
    const skillsDir = path.join(temp, 'user', 'skills');
    const skillMd = '---\nname: java-review\ndescription: 检查 Java 源码与异常处理\n---\n\n先阅读 pom.xml 再审查代码。\n';
    const archive = createZip([
      { name: 'repo-main/skills/java-review/SKILL.md', data: skillMd, deflate: true },
      { name: 'repo-main/skills/java-review/references/checklist.md', data: '检查空指针与资源释放。', deflate: true },
      { name: 'repo-main/skills/java-review/upstream/SKILL.md', data: '---\nname: upstream-ignored\ndescription: ignore\n---\nignored' },
      { name: '__MACOSX/repo-main/._SKILL.md', data: 'junk' }
    ]);
    await writeFile(zipFile, archive);

    const prepared = await prepareSkillImport(zipFile, skillsDir, new Set(['pdf']));
    try {
      assert.equal(prepared.skills.length, 1);
      assert.equal(prepared.skills[0].name, 'java-review');
      assert.equal(prepared.skills[0].existingDir, null);
      const imported = await applySkillImport(prepared, skillsDir);
      assert.equal(imported.length, 1);
      assert.equal(imported[0].name, 'java-review');
    } finally {
      await prepared.cleanup();
    }

    assert.equal(await readFile(path.join(skillsDir, 'java-review', 'references', 'checklist.md'), 'utf8'),
      '检查空指针与资源释放。');
    const parts = await projectParts(null, path.join(temp, 'user'));
    assert.ok(parts.some(part => part.name === 'java-review' && part.scope === 'global'));
  } finally {
    await rm(temp, { recursive: true, force: true, maxRetries: 5 });
  }
});

test('detects frontmatter conflicts, replaces old folder on overwrite, and flags built-in overrides', async () => {
  const temp = await mkdtemp(path.join(tmpdir(), 'jharness-skill-conflict-'));
  try {
    const skillsDir = path.join(temp, 'user', 'skills');
    const oldFolder = path.join(skillsDir, 'legacy-pdf-folder');
    await mkdir(oldFolder, { recursive: true });
    await writeFile(path.join(oldFolder, 'SKILL.md'),
      '---\nname: pdf\ndescription: Old personal PDF\n---\nOld body.');

    const incoming = path.join(temp, 'downloads', 'my-pdf');
    await mkdir(incoming, { recursive: true });
    await writeFile(path.join(incoming, 'SKILL.md'),
      '---\nname: pdf\ndescription: Updated personal PDF\n---\nNew body.');

    const prepared = await prepareSkillImport(incoming, skillsDir, new Set(['pdf']));
    try {
      assert.equal(prepared.skills[0].existingDir, oldFolder);
      assert.equal(prepared.skills[0].overridesBuiltin, true);
      await assert.rejects(() => applySkillImport(prepared, skillsDir, { overwrite: false }), /已存在同名技能/);
      const imported = await applySkillImport(prepared, skillsDir, { overwrite: true });
      assert.equal(imported[0].overwrote, true);
      assert.equal(imported[0].overridesBuiltin, true);
    } finally {
      await prepared.cleanup();
    }

    assert.equal(existsSync(oldFolder), false, 'old conflicting folder should be replaced cleanly');
    assert.match(await readFile(path.join(skillsDir, 'pdf', 'SKILL.md'), 'utf8'), /New body/);
  } finally {
    await rm(temp, { recursive: true, force: true, maxRetries: 5 });
  }
});

test('rejects Zip Slip, symlink entries, and invalid SKILL.md files', async () => {
  const temp = await mkdtemp(path.join(tmpdir(), 'jharness-skill-security-'));
  try {
    const skillsDir = path.join(temp, 'skills');
    const slipZip = path.join(temp, 'slip.zip');
    await writeFile(slipZip, createZip([{ name: '../escape/SKILL.md', data: 'bad' }]));
    await assert.rejects(() => prepareSkillImport(slipZip, skillsDir), /不安全的相对路径/);

    const symlinkZip = path.join(temp, 'symlink.zip');
    await writeFile(symlinkZip, createZip([
      { name: 'demo/SKILL.md', data: 'target', externalAttr: (0o120777 << 16) }
    ]));
    await assert.rejects(() => prepareSkillImport(symlinkZip, skillsDir), /符号链接/);

    const badNameDir = path.join(temp, 'bad-name');
    await mkdir(badNameDir, { recursive: true });
    await writeFile(path.join(badNameDir, 'SKILL.md'),
      '---\nname: Bad_Name\ndescription: Invalid underscore\n---\nBody');
    await assert.rejects(() => prepareSkillImport(badNameDir, skillsDir), /技能名称.*无效/);

    const missingDescDir = path.join(temp, 'missing-desc');
    await mkdir(missingDescDir, { recursive: true });
    await writeFile(path.join(missingDescDir, 'SKILL.md'), '---\nname: valid-name\n---\nBody');
    await assert.rejects(() => prepareSkillImport(missingDescDir, skillsDir), /必须同时包含非空的 name 和 description/);

    const emptyDir = path.join(temp, 'empty');
    await mkdir(emptyDir, { recursive: true });
    await assert.rejects(() => prepareSkillImport(emptyDir, skillsDir), /未找到 SKILL.md/);
  } finally {
    await rm(temp, { recursive: true, force: true, maxRetries: 5 });
  }
});

test('jh:import-skill IPC defaults to Downloads and prompts before overwriting', async () => {
  const temp = await mkdtemp(path.join(tmpdir(), 'jharness-skill-ipc-'));
  try {
    const downloads = path.join(temp, 'Downloads');
    const workspace = path.join(temp, 'workspaces');
    await mkdir(downloads, { recursive: true });
    const zipFile = path.join(downloads, 'demo.zip');
    await writeFile(zipFile, createZip([
      { name: 'demo/SKILL.md', data: '---\nname: demo-skill\ndescription: Demo skill\n---\nRun demo.' }
    ]));

    const handlers = new Map();
    const openCalls = [];
    let confirmResponse = 0;
    registerIpcSettings({
      handleMain: (channel, fn) => handlers.set(channel, fn),
      getWin: () => ({}),
      call: async () => [],
      publicSettings: () => ({}),
      changeSettings: () => {},
      randomUUID: () => 'id',
      dialog: {
        showOpenDialog: async (_, options) => {
          openCalls.push(options);
          return { canceled: false, filePaths: [zipFile] };
        },
        showMessageBox: async () => ({ response: confirmResponse })
      },
      app: { getPath: name => (name === 'downloads' ? downloads : temp) },
      createMcpActions: () => ({ save() {}, setEnabled() {} }),
      modelInput: x => x,
      resolveEffort: () => '',
      safeStorage: { isEncryptionAvailable: () => true },
      subagentLimit: () => 4,
      appearance: x => x,
      userWorkspace: () => workspace,
      projectParts: async () => [{ name: 'pdf', scope: 'builtin:documents' }],
      path,
      shell: { openPath: async () => '' },
      mkdirSync: () => {}
    });

    const importSkill = handlers.get('jh:import-skill');
    const first = await importSkill(null, 'zip');
    assert.equal(openCalls[0].defaultPath, downloads);
    assert.equal(first.skills.length, 1);
    assert.equal(first.skills[0].name, 'demo-skill');

    // Second import triggers conflict prompt; canceling preserves existing skill cleanly.
    confirmResponse = 0;
    const second = await importSkill(null, 'zip');
    assert.deepEqual(second, { canceled: true });

    // Confirming overwrite succeeds.
    confirmResponse = 1;
    const third = await importSkill(null, 'zip');
    assert.equal(third.skills[0].overwrote, true);
  } finally {
    await rm(temp, { recursive: true, force: true, maxRetries: 5 });
  }
});

test('rankMentions returns all skills beyond 8 when limit is Infinity', async () => {
  const { pathToFileURL } = require('node:url');
  const { rankMentions } = await import(pathToFileURL(path.resolve(__dirname, '../../ui/src/composer-mentions.js')).href);
  const candidates = [
    ...Array.from({ length: 8 }, (_, index) => ({ name: 'builtin-' + index })),
    { name: 'frontend-slides' },
    { name: 'mcp-builder' },
    { name: 'security-best-practices' }
  ];
  assert.equal(rankMentions(candidates, '', { limit: Infinity }).length, 11);
  assert.ok(rankMentions(candidates, '', { limit: Infinity }).some(item => item.name === 'frontend-slides'));
  assert.deepEqual(rankMentions(candidates, 'frontend-slides', { limit: Infinity }).map(item => item.name),
    ['frontend-slides']);
});
