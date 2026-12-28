import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync,
  fsyncSync,
  ftruncateSync,
  linkSync,
  openSync,
  readFileSync,
  renameSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { hostname } from 'node:os';
import { dirname, resolve } from 'node:path';
import { deserialize, serialize } from 'node:v8';
import { CedarError } from './types.js';

const magic = Buffer.from('CEDARTS\x01');
const headerSize = 40;

function frame(value: unknown): Buffer {
  const payload = serialize(value);
  const header = Buffer.alloc(headerSize);
  header.writeUInt32LE(payload.length);
  header.writeUInt32LE(~payload.length >>> 0, 4);
  createHash('sha256').update(payload).digest().copy(header, 8);
  return Buffer.concat([header, payload]);
}

function corrupt(): never {
  throw new CedarError('XX001', 'Invalid Cedar database format or checksum');
}

function locked(): never {
  throw new CedarError('55P03', 'Database is already open by another writer');
}

function errno(error: unknown) {
  return (error as NodeJS.ErrnoException).code;
}

// Publish a complete owner record atomically. A contender can reclaim the lock
// of a dead local process, including after an unclean shutdown.
function acquire(path: string): string {
  const id = randomUUID();
  const owner = JSON.stringify({ format: 'CEDARTS', id, host: hostname(), pid: process.pid });
  const tmp = path + '.' + id;
  writeFileSync(tmp, owner, { flag: 'wx', mode: 0o600 });
  try {
    try {
      linkSync(tmp, path);
    } catch (error) {
      if (errno(error) !== 'EEXIST') throw error;
      const previous = readFileSync(path, 'utf8');
      let lock;
      try {
        lock = JSON.parse(previous);
      } catch {
        locked();
      }
      if (
        lock?.format !== 'CEDARTS' ||
        lock.host !== hostname() ||
        !Number.isSafeInteger(lock.pid) ||
        lock.pid < 1
      )
        locked();
      let isDead = false;
      try {
        process.kill(lock.pid, 0);
      } catch (e) {
        isDead = errno(e) === 'ESRCH';
      }
      if (!isDead) locked();
      const recovery = path + '.recovery';
      try {
        linkSync(tmp, recovery);
      } catch (e) {
        if (errno(e) === 'EEXIST') locked();
        throw e;
      }
      try {
        if (readFileSync(path, 'utf8') !== previous) locked();
        renameSync(tmp, path);
      } finally {
        rmSync(recovery, { force: true });
      }
    }
    return owner;
  } finally {
    rmSync(tmp, { force: true });
  }
}

// Each file starts with a complete checkpoint, followed by one frame per
// commit. A crash can leave a partial final append, never a partial checkpoint.
export class DurableLog<T> {
  private readonly path: string;
  private readonly owner: string;
  private fd?: number;
  private offset = 0;
  private dirty = false;
  private checkpointBytes = 0;

  constructor(path: string, initial: T, apply: (change: T) => void) {
    try {
      this.path = realpathSync(path);
    } catch (error) {
      if (errno(error) !== 'ENOENT') throw error;
      this.path = resolve(path);
    }
    this.owner = acquire(this.path + '.lock');
    try {
      let data: Buffer;
      try {
        data = readFileSync(this.path);
      } catch (error) {
        if (errno(error) !== 'ENOENT') throw error;
        data = this.checkpoint(initial);
      }
      if (!data.subarray(0, magic.length).equals(magic)) corrupt();
      let pos = magic.length;
      while (pos + headerSize <= data.length) {
        const size = data.readUInt32LE(pos);
        if (data.readUInt32LE(pos + 4) !== ~size >>> 0) corrupt();
        const end = pos + headerSize + size;
        if (end > data.length) break;
        const payload = data.subarray(pos + headerSize, end);
        if (
          !createHash('sha256')
            .update(payload)
            .digest()
            .equals(data.subarray(pos + 8, pos + headerSize))
        )
          corrupt();
        this.dirty = pos > magic.length;
        if (!this.dirty) this.checkpointBytes = end;
        try {
          apply(deserialize(payload) as T);
        } catch {
          corrupt();
        }
        pos = end;
      }
      if (pos === magic.length) corrupt();
      this.fd = openSync(this.path, 'a');
      if (pos !== data.length) {
        ftruncateSync(this.fd, pos);
        fsyncSync(this.fd);
      }
      this.offset = pos;
    } catch (error) {
      this.close();
      throw error;
    }
  }

  append(value: T, snapshot: () => T) {
    if (this.fd === undefined) throw new CedarError('58030', 'Database log is closed');
    // Compact committed history before the next append. Growth is relative
    // to the last checkpoint so a large database can amortize the rewrite.
    if (this.offset - this.checkpointBytes > Math.max(4 * 1024 * 1024, this.checkpointBytes)) {
      const fd = this.fd;
      this.fd = undefined;
      closeSync(fd);
      this.offset = this.checkpointBytes = this.checkpoint(snapshot()).length;
      this.fd = openSync(this.path, 'a');
      this.dirty = false;
    }
    const record = frame(value);
    try {
      writeFileSync(this.fd, record);
      fsyncSync(this.fd);
    } catch (error) {
      // A failed sync leaves the commit outcome uncertain. Repair the tail
      // before permitting another transaction to append to this file.
      try {
        ftruncateSync(this.fd, this.offset);
        fsyncSync(this.fd);
      } catch {
        closeSync(this.fd);
        this.fd = undefined;
      }
      throw error;
    }
    this.offset += record.byteLength;
    this.dirty = true;
  }

  private checkpoint(value: T): Buffer {
    const tmp = this.path + '.' + randomUUID() + '.tmp';
    const data = Buffer.concat([magic, frame(value)]);
    try {
      writeFileSync(tmp, data, { flag: 'wx', mode: 0o600, flush: true });
      renameSync(tmp, this.path);
      if (process.platform !== 'win32') {
        const dir = openSync(dirname(this.path), 'r');
        try {
          fsyncSync(dir);
        } finally {
          closeSync(dir);
        }
      }
    } finally {
      rmSync(tmp, { force: true });
    }
    return data;
  }

  close(snapshot?: () => T) {
    try {
      if (this.fd !== undefined) {
        closeSync(this.fd);
        this.fd = undefined;
        if (snapshot && this.dirty) this.checkpoint(snapshot());
      }
    } finally {
      const lock = this.path + '.lock';
      if (readFileSync(lock, 'utf8') === this.owner) rmSync(lock);
    }
  }
}
