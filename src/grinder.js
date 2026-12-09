// The grind queue: one vault search at a time on all grinding threads; ETA from the measured rate.
import { availableParallelism } from 'node:os';
import { search, nodeFilter } from '@qins/vault-core';

export function defaultThreads(env = process.env) {
  const asked = Number(env.QINS_GRIND_THREADS);
  if (Number.isSafeInteger(asked) && asked > 0) return Math.min(asked, 64);
  return Math.max(1, Math.floor(availableParallelism() * 0.75));
}

export class Grinder {
  #queue = []; #running = null; #filter = null; #rate; #threads; #idleTimer = null;
  constructor({ threads = defaultThreads(), rate = 1.2e6 * threads, log = () => {} } = {}) {
    this.#threads = threads; this.#rate = rate; this.log = log;
  }
  get rate() { return this.#rate; }
  get threads() { return this.#threads; }
  get length() { return this.#queue.length + (this.#running ? 1 : 0); }

  /** Seconds until a new job would finish (queue + its own expected tries). */
  eta(lock) {
    const own = lock.ownerTries() / this.#rate;
    const ahead = this.#queue.reduce((a, j) => a + j.lock.ownerTries() / this.#rate, 0) + (this.#running ? this.#running.left() : 0);
    return Math.ceil(own + ahead);
  }

  /** Queue a search; resolves {sol, tries, seconds} with tx's locktime and input sequence set. */
  run({ lock, tx, index, amount, signal, onStart, label }) {
    return new Promise((resolve, reject) => {
      const job = { lock, tx, index, amount, signal, onStart, label, resolve, reject, tries: 0, started: 0,
        left: () => Math.max(0, (lock.ownerTries() - job.tries) / this.#rate) };
      if (signal?.aborted) return reject(new Error('search cancelled'));
      signal?.addEventListener('abort', () => {
        const at = this.#queue.indexOf(job);
        if (at >= 0) { this.#queue.splice(at, 1); reject(new Error('search cancelled')); }
      }, { once: true });
      this.#queue.push(job);
      this.#next();
    });
  }

  position(signalOrLabel) {
    const at = this.#queue.findIndex(j => j.label === signalOrLabel);
    return at < 0 ? (this.#running?.label === signalOrLabel ? 0 : -1) : at + 1;
  }

  async #next() {
    if (this.#running || !this.#queue.length) return;
    clearTimeout(this.#idleTimer);
    const job = this.#running = this.#queue.shift();
    this.#filter ??= nodeFilter({ threads: this.#threads });
    job.started = performance.now();
    try {
      job.onStart?.(Math.ceil(job.left()));
      const result = await search(job.lock, job.tx, job.index, job.amount, this.#filter, {
        launch: 1 << 22, signal: job.signal,
        onProgress: p => {
          job.tries = p.tries;
          if (p.seconds > 2) this.#rate = 0.8 * this.#rate + 0.2 * (p.tries / p.seconds);
        },
      });
      this.log(`grind ${job.label ?? ''}: ${result.tries} tries in ${result.seconds.toFixed(1)} s`);
      job.resolve(result);
    } catch (error) {
      job.reject(error);
    } finally {
      this.#running = null;
      if (!this.#queue.length) this.#idleTimer = setTimeout(() => this.#closeFilter(), 60_000).unref?.() ?? null;
      this.#next();
    }
  }

  async #closeFilter() { const f = this.#filter; this.#filter = null; await f?.close(); }
  async close() {
    for (const j of this.#queue.splice(0)) j.reject(new Error('shutting down'));
    await this.#closeFilter();
  }
}
