const { test } = require('node:test');
const assert = require('node:assert/strict');
const { mkdtemp, mkdir, readFile, readdir, rm, writeFile } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const path = require('node:path');
const { Readable } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const { BackendStderr } = require('../electron/backend-stderr.cjs');

async function directory(t) {
  const dir = await mkdtemp(path.join(tmpdir(), 'jharness-stderr-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test('stderr appends original bytes and retains only the latest 16 KiB across chunks', async t => {
  const dir = await directory(t);
  const file = path.join(dir, 'logs', 'backend.log');
  const chunks = [Buffer.alloc(1100, 'a'), Buffer.alloc(18000, 'b'), Buffer.alloc(521, 'c'), Buffer.from('原因\n下一行\n')];
  const collector = new BackendStderr(dir);
  await pipeline(Readable.from(chunks), collector);
  const all = Buffer.concat(chunks);
  assert.deepEqual(await readFile(file), all);
  assert.equal(collector.tail(), all.subarray(-16 * 1024).toString());
  assert.equal(collector.summary().length, 300);
  assert.ok(collector.summary().endsWith('原因 下一行'));
  await pipeline(Readable.from(['restart\n']), new BackendStderr(dir));
  assert.deepEqual(await readFile(file), Buffer.concat([all, Buffer.from('restart\n')]));
});

test('stderr rotates an existing log at 2 MiB and replaces the oldest backup', async t => {
  const dir = await directory(t);
  const logs = path.join(dir, 'logs');
  const file = path.join(logs, 'backend.log');
  const limit = 2 * 1024 * 1024;
  await mkdir(logs);
  await writeFile(file, Buffer.alloc(limit - 2, 'a'));
  await writeFile(file + '.1', 'old backup');
  await pipeline(Readable.from(['XYZ']), new BackendStderr(dir));
  assert.deepEqual(await readFile(file + '.1'), Buffer.concat([Buffer.alloc(limit - 2, 'a'), Buffer.from('XY')]));
  assert.equal(await readFile(file, 'utf8'), 'Z');
  await pipeline(Readable.from([Buffer.alloc(limit * 2, 'b')]), new BackendStderr(dir));
  assert.deepEqual(await readFile(file + '.1'), Buffer.alloc(limit, 'b'));
  assert.equal(await readFile(file, 'utf8'), 'b');
  assert.deepEqual((await readdir(logs)).sort(), ['backend.log', 'backend.log.1']);
});

test('stderr remains available in memory when the log directory cannot be created', async t => {
  const dir = await directory(t);
  await writeFile(path.join(dir, 'logs'), 'existing file');
  const collector = new BackendStderr(dir);
  await pipeline(Readable.from(['one\n', 'two']), collector);
  assert.equal(collector.summary(), 'one two');
});
