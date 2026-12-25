import { randomUUID } from 'node:crypto';
import {
  closeSync, fstatSync, linkSync, lstatSync, openSync, readFileSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { DATA_DIR, prepareDirectory } from './config.js';

const LOCK_PATH = join(DATA_DIR, 'config.lock');

function ownerIsGone(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return error.code === 'ESRCH';
  }
}

function identify(file) {
  const fd = openSync(file, 'r');
  try {
    const { dev, ino, mtimeNs } = fstatSync(fd, { bigint: true });
    const pid = Number(readFileSync(fd, 'utf8'));
    return { dev, ino, mtimeNs, pid };
  } finally {
    closeSync(fd);
  }
}

export async function withConfigLock(action) {
  prepareDirectory();
  const ownerFile = join(DATA_DIR, `config.lock.${randomUUID()}.owner`);
  writeFileSync(ownerFile, String(process.pid), { flag: 'wx', mode: 0o600 });
  const deadline = performance.now() + 5000;
  try {
    for (;;) {
      try {
        // Linking a complete PID record exclusively creates config.lock.
        linkSync(ownerFile, LOCK_PATH);
        break;
      } catch (error) {
        if (error.code !== 'EEXIST') throw error;
      }
      try {
        const identity = identify(LOCK_PATH);
        if (ownerIsGone(identity.pid)) {
          const current = lstatSync(LOCK_PATH, { bigint: true });
          if (current.dev === identity.dev && current.ino === identity.ino && current.mtimeNs === identity.mtimeNs) {
            unlinkSync(LOCK_PATH);
          }
        }
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      }
      const remaining = deadline - performance.now();
      if (remaining <= 0) throw new Error('Timed out waiting for the configuration lock');
      await delay(Math.min(25, remaining));
    }

    try {
      return await action();
    } finally {
      unlinkSync(LOCK_PATH);
    }
  } finally {
    unlinkSync(ownerFile);
  }
}
