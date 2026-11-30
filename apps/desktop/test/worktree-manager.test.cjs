const { test } = require('node:test');
const assert = require('node:assert/strict');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const path = require('node:path');
const { createManager } = require('../electron/worktree-manager.cjs');

const execute = promisify(execFile);

async function git(cwd, args) {
  return (await execute('git', args, { cwd, windowsHide: true, encoding: 'utf8' })).stdout;
}

test('reports a non-git project directory without crashing', async () => {
  const temporary = await mkdtemp(path.join(tmpdir(), 'jharness-worktree-plain-'));
  const project = path.join(temporary, 'plain-project');
  await mkdir(project);
  try {
    const manager = createManager(path.join(temporary, 'worktrees'));
    await assert.rejects(manager.source(project), /当前目录不是 Git 仓库/);
    await assert.rejects(manager.create({ projectRoot: project }), /当前目录不是 Git 仓库/);
    await assert.rejects(manager.list(project), /当前目录不是 Git 仓库/);
  } finally {
    await rm(temporary, { recursive: true, force: true, maxRetries: 5 });
  }
});

test('creates, inspects and safely removes isolated git worktrees', { timeout: 30000 }, async () => {
  const temporary = await mkdtemp(path.join(tmpdir(), 'jharness-worktree-'));
  const repository = path.join(temporary, 'repository');
  const worktrees = path.join(temporary, 'worktrees');
  const worktreeAlias = path.join(temporary, 'worktrees-alias');
  await mkdir(repository);
  try {
    await mkdir(worktrees);
    await symlink(worktrees, worktreeAlias, process.platform === 'win32' ? 'junction' : 'dir');
    await git(repository, ['init']);
    await git(repository, ['config', 'user.name', 'JHarness Test']);
    await git(repository, ['config', 'user.email', 'test@example.invalid']);
    await writeFile(path.join(repository, 'README.md'), 'BASE\n');
    await git(repository, ['add', 'README.md']);
    await git(repository, ['commit', '-m', 'base']);

    const manager = createManager(worktreeAlias);
    const isolated = await manager.create({ projectRoot: repository, label: 'Feature Work' });
    assert.match(isolated.branch, /^jharness\/feature-work-[a-f0-9]{8}$/);
    assert.equal(path.dirname(isolated.path), await realpath(worktrees));
    assert.match(await readFile(path.join(isolated.path, 'README.md'), 'utf8'), /^BASE\r?\n$/);
    assert.equal((await manager.status(isolated)).dirty, false);
    assert.equal((await manager.list(repository)).some(item => item.path === isolated.path), true);

    await writeFile(path.join(isolated.path, 'dirty.txt'), 'DIRTY');
    const dirty = await manager.status(isolated);
    assert.equal(dirty.dirty, true);
    assert.equal(dirty.changedFiles, 1);
    await assert.rejects(manager.remove(isolated), /未提交/);
    const legacyRecord = { ...isolated, path: path.join(worktreeAlias, isolated.id) };
    await manager.remove(legacyRecord, { force: true });
    assert.equal((await manager.status(isolated)).exists, false);

    const committed = await manager.create({ projectRoot: repository, label: 'Committed' });
    await writeFile(path.join(committed.path, 'change.txt'), 'CHANGE');
    await git(committed.path, ['add', 'change.txt']);
    await git(committed.path, ['commit', '-m', 'isolated change']);
    assert.equal((await manager.status(committed)).ahead, 1);
    const review = await manager.review(committed);
    assert.equal(review.canMerge, true);
    assert.match(review.patch, /change\.txt/);
    assert.match(review.commits[0], /isolated change/);
    const integration = await manager.integrate(committed, repository);
    assert.equal(integration.committed, false);
    assert.deepEqual(integration.files, ['change.txt']);
    assert.equal(await readFile(path.join(repository, 'change.txt'), 'utf8'), 'CHANGE');
    await git(repository, ['reset', '--hard', 'HEAD']);
    await git(repository, ['clean', '-fd']);
    await assert.rejects(manager.remove(committed), /尚未合并/);
    await manager.remove(committed, { force: true });

    await writeFile(path.join(repository, 'UNCOMMITTED.md'), 'SOURCE DIRTY');
    const fromDirty = await manager.create({ projectRoot: repository, label: 'Dirty Source' });
    assert.equal(fromDirty.sourceDirty, true);
    assert.equal(fromDirty.sourceChangedFiles, 1);
    await manager.remove(fromDirty, { force: true });
  } finally {
    await rm(temporary, { recursive: true, force: true, maxRetries: 5 });
  }
});
