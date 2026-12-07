import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const MAX_BODY_BYTES = 16 * 1024 * 1024;
const CACHE_FILE = /^[0-9a-f]{64}\.json$/;
const diskWrites = new Map();

export class HttpError extends Error {
  constructor(url, status, { body = '', retryAt, cause } = {}) {
    super(`HTTP ${status ?? 'request failed'} for ${url}`, { cause });
    this.name = 'HttpError';
    this.status = status;
    if (status === 429) this.code = 'rate_limited';
    this.body = body;
    this.retryAt = retryAt;
  }
}

/** Cache entries by recency and expire them on read. */
export function createLru(maxEntries, maxBytes = Infinity) {
  const values = new Map();
  let bytes = 0;
  function remove(key) {
    bytes -= values.get(key).size;
    values.delete(key);
  }

  return {
    get(key) {
      const entry = values.get(key);
      if (!entry) return undefined;
      remove(key);
      if (entry.expires <= Date.now()) return undefined;
      values.set(key, entry);
      bytes += entry.size;
      return entry.value;
    },
    set(key, value, ttl, size = 1) {
      if (values.has(key)) remove(key);
      if (size > maxBytes || ttl <= 0) return;
      values.set(key, { value, expires: Date.now() + ttl, size });
      bytes += size;
      while (values.size > maxEntries || bytes > maxBytes) remove(values.keys().next().value);
    },
  };
}

function requestsPerSecond(host) {
  if (host === 'mempool.space') return 1;
  if (host === 'reader.tapscope.io' || host.endsWith('.tapalytics.xyz') ||
      host === 'inscriber.trac.network' || host === '31.204.118.7' || host === '157.230.45.91') return 2;
  return 5;
}

function createBucket(rate) {
  const capacity = Math.min(rate, 4);
  const queue = [];
  let tokens = capacity;
  let updated = performance.now();
  let active = 0;
  let timer;
  let cooldown = 0;

  function pump() {
    clearTimeout(timer);
    const now = performance.now();
    tokens = Math.min(capacity, tokens + (now - updated) * rate / 1_000);
    updated = now;
    if (cooldown > Date.now()) {
      while (queue.length) {
        const { url, reject } = queue.shift();
        reject(new HttpError(url, 429, { retryAt: cooldown }));
      }
      return;
    }
    while (queue.length && active < 4 && tokens >= 1) {
      active++;
      tokens--;
      queue.shift().resolve();
    }
    if (queue.length && active < 4) {
      timer = setTimeout(pump, Math.ceil((1 - tokens) * 1_000 / rate));
    }
  }

  return {
    acquire(url) {
      return new Promise((resolve, reject) => {
        queue.push({ url, resolve, reject });
        pump();
      });
    },
    release() {
      active--;
      pump();
    },
    coolUntil(retryAt) {
      cooldown = Math.max(cooldown, retryAt);
      pump();
      return cooldown;
    },
  };
}

function retryTime(header) {
  const now = Date.now();
  if (header != null && /^\d+$/.test(header.trim())) {
    const seconds = Number(header);
    if (Number.isSafeInteger(seconds) && seconds < Number.MAX_SAFE_INTEGER / 1_000) {
      return now + seconds * 1_000;
    }
  }
  const date = header && /[A-Za-z]/.test(header) ? Date.parse(header) : NaN;
  return Number.isNaN(date) ? now + 30_000 : Math.max(now, date);
}

async function readBody(response, limit) {
  if (!response.body) return '';
  if (Number(response.headers.get('content-length')) > limit) {
    await response.body.cancel();
    throw new RangeError('HTTP response exceeds byte limit');
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let bytes = 0;
  let text = '';
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return text + decoder.decode();
      bytes += value.byteLength;
      if (bytes > limit) throw new RangeError('HTTP response exceeds byte limit');
      text += decoder.decode(value, { stream: true });
    }
  } catch (error) {
    await reader.cancel().catch(() => {});
    throw error;
  } finally {
    reader.releaseLock();
  }
}

/**
 * Make bounded HTTP requests. GET calls can opt into a memory TTL or an immutable disk entry.
 * `immutable` also caches derived facts whose fields are safe to keep across restarts.
 */
export function createHttp({
  fetch = globalThis.fetch, cacheDir, log, timeoutMs = 10_000, backoffMs = 250,
  memoryEntries = 1_024, memoryBytes = 16 * 1024 * 1024, diskBytes = 64 * 1024 * 1024,
} = {}) {
  const hosts = new Map();
  const memory = createLru(memoryEntries, memoryBytes);
  const pending = new Map();
  const directory = cacheDir && resolve(cacheDir);
  const warn = (error) => log?.warn?.(`Chain cache: ${error.code ?? error.name}`);
  const filename = (key) => join(directory, createHash('sha256').update(key).digest('hex') + '.json');

  function share(key, load) {
    if (!pending.has(key)) {
      pending.set(key, Promise.resolve().then(load).finally(() => pending.delete(key)));
    }
    return pending.get(key);
  }

  async function writeDisk(file, serialized, size) {
    if (size > diskBytes) return;
    const previous = diskWrites.get(directory) ?? Promise.resolve();
    const writing = previous.then(async () => {
      await mkdir(directory, { recursive: true, mode: 0o700 });
      const entries = await Promise.all((await readdir(directory))
        .filter((name) => CACHE_FILE.test(name))
        .map(async (name) => {
          const path = join(directory, name);
          try {
            const info = await stat(path);
            return { path, size: info.size, modified: info.mtimeMs };
          } catch (error) {
            if (error.code !== 'ENOENT') throw error;
            return null;
          }
        }));
      let total = size;
      const older = entries.filter((entry) => entry && entry.path !== file);
      for (const entry of older) total += entry.size;
      older.sort((a, b) => a.modified - b.modified);
      for (const entry of older) {
        if (total <= diskBytes) break;
        await rm(entry.path, { force: true });
        total -= entry.size;
      }
      const temporary = `${file}.${randomUUID()}.tmp`;
      try {
        await writeFile(temporary, serialized, { mode: 0o600 });
        await rename(temporary, file);
      } finally {
        await rm(temporary, { force: true });
      }
    }).catch(warn);
    diskWrites.set(directory, writing);
    await writing;
    if (diskWrites.get(directory) === writing) diskWrites.delete(directory);
  }

  async function immutable(key, load) {
    const cacheKey = `immutable:${key}`;
    const entry = memory.get(cacheKey);
    if (entry !== undefined) return entry;
    return share(cacheKey, async () => {
      if (directory) {
        try {
          const serialized = await readFile(filename(cacheKey), 'utf8');
          const value = JSON.parse(serialized);
          memory.set(cacheKey, value, Infinity, Buffer.byteLength(serialized));
          return value;
        } catch (error) {
          if (error.code !== 'ENOENT') warn(error);
        }
      }
      const value = await load();
      if (value === undefined) return undefined;
      const serialized = JSON.stringify(value);
      const size = Buffer.byteLength(serialized);
      if (directory) await writeDisk(filename(cacheKey), serialized, size);
      memory.set(cacheKey, value, Infinity, size);
      return value;
    });
  }

  async function request(url, { accept, method, body, maxBytes, textOnly, retries }) {
    const host = new URL(url).hostname;
    if (!hosts.has(host)) hosts.set(host, createBucket(requestsPerSecond(host)));
    const bucket = hosts.get(host);
    for (let attempt = 0; ; attempt++) {
      await bucket.acquire(url);
      let failure;
      try {
        const signal = AbortSignal.timeout(timeoutMs);
        const headers = { accept };
        if (body !== undefined) headers['content-type'] = 'text/plain';
        const response = await fetch(url, { method, body, signal, headers, redirect: 'manual' });
        if (response.status === 429) {
          const retryAt = bucket.coolUntil(retryTime(response.headers.get('retry-after')));
          await response.body?.cancel();
          throw new HttpError(url, 429, { retryAt });
        }
        if (!response.ok) {
          const body = await readBody(response, 16_384).catch(() => '');
          throw new HttpError(url, response.status, { body });
        }
        if (textOnly && !/^(?:text\/[^;]+|image\/svg\+xml|application\/(?:[\w.+-]+\+)?json)(?:\s*;|$)/i
          .test(response.headers.get('content-type') ?? '')) {
          await response.body?.cancel();
          throw new TypeError('Expected text or JSON content');
        }
        return await readBody(response, maxBytes);
      } catch (error) {
        if (error instanceof HttpError) {
          if (error.status < 500) throw error;
          failure = error;
        } else if (error instanceof RangeError ||
            (error instanceof TypeError && (error.message === 'Expected text or JSON content' ||
              error.code === 'ERR_ENCODING_INVALID_ENCODED_DATA'))) {
          throw error;
        } else {
          failure = new HttpError(url, undefined, { cause: error });
        }
      } finally {
        bucket.release();
      }
      if (attempt >= retries) throw failure;
      await delay(backoffMs * 2 ** attempt);
    }
  }

  async function read(url, format, {
    ttl = 0, immutable: persist = false, method = 'GET', body,
    maxBytes = MAX_BODY_BYTES, textOnly = false, retries = 2,
    accept = format === 'json' ? 'application/json' : 'text/plain, */*;q=0.1',
  } = {}) {
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) throw new RangeError('Invalid byte limit');
    const key = JSON.stringify([String(url), format, accept, maxBytes, textOnly]);
    const load = async () => {
      const response = await request(String(url), { accept, method, body, maxBytes, textOnly, retries });
      return { value: format === 'json' ? JSON.parse(response) : response, size: Buffer.byteLength(response) };
    };
    if (method !== 'GET' || body !== undefined) return (await load()).value;
    if (persist) return immutable(key, async () => (await load()).value);
    if (ttl <= 0) return (await load()).value;
    const entry = memory.get(key);
    if (entry !== undefined) return entry;
    return share(key, async () => {
      const { value, size } = await load();
      memory.set(key, value, ttl, size);
      return value;
    });
  }

  return {
    json: (url, options) => read(url, 'json', options),
    text: (url, options) => read(url, 'text', options),
    immutable,
  };
}
