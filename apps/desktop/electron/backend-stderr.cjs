const { appendFile, mkdir, rename, stat } = require('node:fs/promises');
const path = require('node:path');
const { Writable } = require('node:stream');

const tailLimit = 16 * 1024;
const fileLimit = 2 * 1024 * 1024;

class BackendStderr extends Writable {
  constructor(userData) {
    super({ highWaterMark: 1 });
    this.file = path.join(userData, 'logs', 'backend.log');
    this.ring = Buffer.alloc(tailLimit);
    this.cursor = 0;
    this.lengthInRing = 0;
    this.fileSize = undefined;
  }

  _write(chunk, encoding, done) {
    const tail = chunk.subarray(Math.max(0, chunk.length - tailLimit));
    const first = tail.copy(this.ring, this.cursor);
    tail.copy(this.ring, 0, first);
    this.cursor = (this.cursor + tail.length) % tailLimit;
    this.lengthInRing = Math.min(tailLimit, this.lengthInRing + tail.length);

    // pipe() applies backpressure until this append completes, including during rotation.
    this.appendToLog(chunk).then(() => done(), () => {
      this.fileSize = undefined;
      done();
    });
  }

  async appendToLog(chunk) {
    if (this.fileSize === undefined) {
      await mkdir(path.dirname(this.file), { recursive: true });
      try {
        this.fileSize = (await stat(this.file)).size;
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
        this.fileSize = 0;
      }
    }
    for (let offset = 0; offset < chunk.length;) {
      if (this.fileSize >= fileLimit) {
        await rename(this.file, this.file + '.1');
        this.fileSize = 0;
      }
      const end = Math.min(chunk.length, offset + fileLimit - this.fileSize);
      await appendFile(this.file, chunk.subarray(offset, end));
      this.fileSize += end - offset;
      offset = end;
    }
  }

  tail() {
    if (this.lengthInRing < tailLimit) return this.ring.toString('utf8', 0, this.cursor);
    return Buffer.concat([this.ring.subarray(this.cursor), this.ring.subarray(0, this.cursor)]).toString('utf8');
  }

  summary() {
    return this.tail().replace(/\s+/gu, ' ').trim().slice(-300);
  }
}

module.exports = { BackendStderr };
