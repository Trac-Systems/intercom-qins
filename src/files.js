// Private files in the data directory: 0700 directories, 0600 files, atomic replace, one running app per directory.
import { randomUUID } from 'node:crypto';
import { closeSync, fstatSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync, readdirSync } from 'node:fs';
import { ensureWindowsDirectory, openPrivateRead, windowsDirectory } from '@gator/net/src/private-file.js';
import { dirname, join, resolve } from 'node:path';

export function checkDataDir(dir) {
  const stat = process.platform === 'win32' ? windowsDirectory(dir) : lstatSync(dir);
  if (!stat.isDirectory()) throw new Error('Expected a data directory');
  if (process.platform !== 'win32' && (stat.mode & 0o077)) throw new Error('Data directory must be private (chmod 700): ' + dir);
}

export function createDataDir(dir) {
  if (process.platform === 'win32') { ensureWindowsDirectory(dir); return; }
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  checkDataDir(dir);
}

export function writePrivate(file, contents) {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const tmp = file + '.' + randomUUID() + '.tmp';
  try {
    writeFileSync(tmp, contents, { flag: 'wx', mode: 0o600 });
    renameSync(tmp, file);
  } finally {
    rmSync(tmp, { force: true });
  }
}

export function readPrivate(file, maxBytes = 4096) {
  const fd = openPrivateRead(file);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > maxBytes) throw new Error('Expected a small regular file: ' + file);
    if (process.platform !== 'win32' && (stat.mode & 0o077) !== 0) throw new Error('File must not be readable by other users (chmod 600): ' + file);
    return readFileSync(fd, 'utf8').trim();
  } finally {
    closeSync(fd);
  }
}

export const readJson = (file, maxBytes = 1 << 20) => JSON.parse(readPrivate(file, maxBytes));
export const writeJson = (file, value) => writePrivate(file, JSON.stringify(value, null, 1) + '\n');
export const listJson = dir => { try { return readdirSync(dir).filter(f => f.endsWith('.json')); } catch (e) { if (e.code === 'ENOENT') return []; throw e; } };

const alive = pid => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };

/** One running app per data dir. Returns release(). */
export function acquireLock(dataDir) {
  const file = resolve(dataDir, 'run.lock');
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      writeFileSync(file, String(process.pid), { flag: 'wx', mode: 0o600 });
      return () => rmSync(file, { force: true });
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      const pid = Number(readFileSync(file, 'utf8'));
      if (Number.isSafeInteger(pid) && pid > 0 && pid !== process.pid && alive(pid)) throw new Error('qins is already running for ' + dataDir);
      rmSync(file, { force: true });
    }
  }
  throw new Error('Could not lock ' + dataDir);
}

export const dataPath = (dataDir, ...parts) => join(dataDir, ...parts);
