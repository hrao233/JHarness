const { test } = require('node:test');
const assert = require('node:assert/strict');
const { mkdir, mkdtemp, rm, writeFile } = require('node:fs/promises');
const path = require('node:path');
const { tmpdir } = require('node:os');
const { importAttachment, projectParts } = require('../electron/context-parts.cjs');
const { resourceLayout } = require('../../shared/resource-layout.cjs');

test('import native file selections and find local skill and plugin instructions', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'jharness-parts-'));
  async function file(relative, text) {
    const target = path.join(root, relative);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, text);
    return target;
  }
  try {
    const txt = await file('notes.txt', '附件正文');
    const largeTxt = await file('large.log', '中文日志行\n'.repeat(8000));
    const image = await file('screenshot.png', Buffer.from('iVBORw0KGgo=', 'base64'));
    const binary = await file('data.bin', Buffer.from([0, 255]));
    await file('.git/hidden.txt', 'hidden');
    await file('.agents/skills/inspect/SKILL.md', 'Inspect the project.');
    await file('plugins/example/.codex-plugin/plugin.json', JSON.stringify({ name: 'Examples', skills: './custom' }));
    await file('plugins/example/custom/summary/SKILL.md', 'Summarize the project.');
    assert.equal((await importAttachment(txt, 'file', root)).text, '附件正文');
    const largePart = await importAttachment(largeTxt, 'auto', root);
    assert.equal(largePart.kind, 'file');
    assert.match(largePart.text, /已展示前 64 KiB 预览/);
    assert.match(largePart.text, /read_file\("large\.log"/);
    assert.equal((await importAttachment(image, 'auto', root)).image, 'iVBORw0KGgo=');
    assert.equal((await importAttachment(root, 'auto', root)).kind, 'folder');
    const binaryPart = await importAttachment(binary, 'auto', root);
    assert.equal(binaryPart.kind, 'file');
    assert.match(binaryPart.text, /二进制或非 UTF-8 文件附件/);
    assert.match(binaryPart.text, /data\.bin/);
    const listing = await importAttachment(root, 'folder', root);
    assert.match(listing.text, /notes\.txt/);
    assert.doesNotMatch(listing.text, /hidden\.txt/);
    const parts = await projectParts(root);
    assert.deepEqual(parts.map(({ kind, name, text }) => ({ kind, name, text })), [
      { kind: 'skill', name: 'inspect', text: 'Inspect the project.' },
      { kind: 'plugin', name: 'Examples / summary', text: 'Summarize the project.' }
    ]);
    await file('skills/shared/SKILL.md', 'Local instructions.');
    await file('user/skills/shared/SKILL.md', 'Global instructions.');
    await file('user/plugins/example/.codex-plugin/plugin.json', JSON.stringify({ name: 'Global examples' }));
    await file('user/plugins/example/skills/summary/SKILL.md', 'Global plugin instructions.');
    const combined = await projectParts(root, path.join(root, 'user'));
    assert.deepEqual(combined.filter(part => part.name === 'shared').map(({ scope, source, text }) =>
      [scope, source, text]), [
      [undefined, path.join('skills', 'shared', 'SKILL.md'), 'Local instructions.']
    ]);
    assert.ok(combined.some(part => part.kind === 'plugin' && part.scope === 'global'
      && part.text === 'Global plugin instructions.'));
    for (let index = 0; index < 55; index++) {
      await file('user/skills/extra-' + String(index).padStart(2, '0') + '/SKILL.md', 'Extra instructions ' + index);
    }
    const catalog = await projectParts(root, path.join(root, 'user'), { metadataOnly: true });
    assert.equal(catalog.filter(part => part.scope === 'global' && part.kind === 'skill').length, 55);
    const lateSkill = catalog.find(part => part.name === 'extra-54');
    assert.equal(lateSkill.text, undefined);
    const scoped = await projectParts(root, path.join(root, 'user'), { requested: [lateSkill] });
    assert.deepEqual(scoped, [{ ...lateSkill, text: 'Extra instructions 54' }]);
  } finally {
    assert.equal(path.dirname(path.resolve(root)), path.resolve(tmpdir()));
    await rm(root, { recursive: true, force: true });
  }
});

test('bundled skills deduplicate by precedence and reject shadowed selections', async () => {
  const repoRoot = path.resolve(__dirname, '..', '..', '..');
  const temp = await mkdtemp(path.join(tmpdir(), 'jharness-bundled-parts-'));
  try {
    const project = path.join(temp, 'project');
    const data = path.join(temp, 'data');
    await mkdir(project, { recursive: true });
    const layout = resourceLayout(repoRoot, data);
    assert.equal(layout.sources.length, 2);

    const baseline = await projectParts(project, layout.user, { metadataOnly: true, sources: layout.sources });
    const names = baseline.map(part => part.name).sort();
    assert.deepEqual(names, [
      'docx', 'frontend-design', 'pdf', 'pptx',
      'skill-creator', 'systematic-debugging', 'webapp-testing', 'xlsx'
    ]);
    const builtinPdf = baseline.find(part => part.name === 'pdf');
    assert.equal(builtinPdf.scope, 'builtin:documents');
    assert.equal(builtinPdf.origin, '内置 · 文档工具');

    // Personal skill overrides bundled skill of the same frontmatter name.
    const personalPdfDir = path.join(layout.skills, 'custom-pdf-folder');
    await mkdir(personalPdfDir, { recursive: true });
    await writeFile(path.join(personalPdfDir, 'SKILL.md'),
      '---\nname: pdf\ndescription: Personal PDF override\n---\nPersonal PDF body.');
    const overridden = await projectParts(project, layout.user, { sources: layout.sources });
    const pdfEntries = overridden.filter(part => part.name === 'pdf');
    assert.equal(pdfEntries.length, 1);
    assert.equal(pdfEntries[0].scope, 'global');
    assert.match(pdfEntries[0].text, /Personal PDF body/);

    // A stale request referencing the shadowed built-in skill must not revive it.
    const stale = await projectParts(project, layout.user, {
      sources: layout.sources, requested: [builtinPdf]
    });
    assert.deepEqual(stale, []);

    // Project .agents/skills overrides both personal and project/skills.
    await mkdir(path.join(project, 'skills', 'pdf'), { recursive: true });
    await writeFile(path.join(project, 'skills', 'pdf', 'SKILL.md'),
      '---\nname: pdf\ndescription: Project skills PDF\n---\nProject skills body.');
    await mkdir(path.join(project, '.agents', 'skills', 'pdf'), { recursive: true });
    await writeFile(path.join(project, '.agents', 'skills', 'pdf', 'SKILL.md'),
      '---\nname: pdf\ndescription: Project agents PDF\n---\nAgents override body.');
    const projectOverridden = await projectParts(project, layout.user, { sources: layout.sources });
    const winner = projectOverridden.find(part => part.name === 'pdf');
    assert.equal(winner.scope, undefined);
    assert.match(winner.text, /Agents override body/);
  } finally {
    await rm(temp, { recursive: true, force: true, maxRetries: 5 });
  }
});
