// The search filter for Node: the same test as the WebGPU kernel (gpu.js) and the BigInt reference (search.js
// gatePasses), in typed-array JavaScript that V8 optimizes, on worker threads. A seller's app grinds vault spends in
// the background without a GPU.
import { Worker } from 'node:worker_threads';
import { readFileSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import { K256, IV } from './search.js';
import { N } from './ecc.js';

const P32 = 4294967296;
const limbsBE = v => Float64Array.from({ length: 8 }, (_, i) => Number((v >> BigInt(32 * (7 - i))) & 0xffffffffn));
const K = Int32Array.from(K256);
const IVI = Int32Array.from(IV);

/** Rounds [from, 64) of SHA-256 on W (64 words, scheduled here from W[0..15]) starting from st; adds base. */
function block(W, st, from, base, out) {
  for (let i = 16; i < 64; i++) {
    const w15 = W[i - 15], w2 = W[i - 2];
    W[i] = (W[i - 16] + (((w15 >>> 7) | (w15 << 25)) ^ ((w15 >>> 18) | (w15 << 14)) ^ (w15 >>> 3)) + W[i - 7] +
      (((w2 >>> 17) | (w2 << 15)) ^ ((w2 >>> 19) | (w2 << 13)) ^ (w2 >>> 10))) | 0;
  }
  let a = st[0], b = st[1], c = st[2], d = st[3], e = st[4], f = st[5], g = st[6], h = st[7];
  for (let i = from; i < 64; i++) {
    const t1 = (h + (((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7))) + ((e & f) ^ (~e & g)) + K[i] + W[i]) | 0;
    const t2 = ((((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10))) + ((a & b) ^ (a & c) ^ (b & c))) | 0;
    h = g; g = f; f = e; e = (d + t1) | 0; d = c; c = b; b = a; a = (t1 + t2) | 0;
  }
  out[0] = (base[0] + a) | 0; out[1] = (base[1] + b) | 0; out[2] = (base[2] + c) | 0; out[3] = (base[3] + d) | 0;
  out[4] = (base[4] + e) | 0; out[5] = (base[5] + f) | 0; out[6] = (base[6] + g) | 0; out[7] = (base[7] + h) | 0;
}

/** A digest job (search.js DigestJob) prepared for fast evaluation. */
function prep(j) {
  return { mid: Int32Array.from(j.mid), pre: Int32Array.from(j.pre), words: Int32Array.from(j.words), skip: j.skip, nb: j.nb,
    wi: j.at >> 2, sh: 8 * (j.at & 3) };
}

/** Sets out (Float64Array 8, big-endian unsigned words) to the job's digest at locktime word x. */
function digest(j, x, W, S, out) {
  const w = j.words;
  for (let i = 0; i < 16; i++) W[i] = w[i];
  let carry = 0;
  if (j.wi < 16) { W[j.wi] |= x >>> j.sh; if (j.sh) { if (j.wi + 1 < 16) W[j.wi + 1] |= x << (32 - j.sh); else carry = x << (32 - j.sh); } }
  else { carry = 0; }
  block(W, j.pre, j.skip, j.mid, S);
  if (j.nb === 2) {
    for (let i = 0; i < 16; i++) W[i] = w[16 + i];
    if (j.wi >= 16) { W[j.wi - 16] |= x >>> j.sh; if (j.sh && j.wi - 15 < 16) W[j.wi - 15] |= x << (32 - j.sh); }
    else W[0] |= carry;
    block(W, S, 0, S, S);
  }
  for (let i = 0; i < 8; i++) W[i] = S[i];
  W[8] = 0x80000000 | 0; W[9] = 0; W[10] = 0; W[11] = 0; W[12] = 0; W[13] = 0; W[14] = 0; W[15] = 256;
  block(W, IVI, 0, IVI, S);
  for (let i = 0; i < 8; i++) out[i] = S[i] >>> 0;
}

const ge = (a, b) => { for (let i = 0; i < 8; i++) if (a[i] !== b[i]) return a[i] > b[i]; return true; };
const sub = (a, b, r) => { let br = 0; for (let i = 7; i >= 0; i--) { let t = a[i] - b[i] - br; if (t < 0) { t += P32; br = 1; } else br = 0; r[i] = t; } };
const add = (a, b, r) => { let c = 0; for (let i = 7; i >= 0; i--) { let t = a[i] + b[i] + c; if (t >= P32) { t -= P32; c = 1; } else c = 0; r[i] = t; } return c; };

/** `(start, count) => locktimes` at which the job's strictest position passes; equal to gatePasses everywhere. */
export function makeFilter(job) {
  const NL = limbsBE(N), T = job.targets.map(limbsBE), NT = T.length, FL = limbsBE(job.floor), BD = limbsBE(job.bound);
  const j1 = prep(job.z1), j0 = prep(job.z0);
  const W = new Int32Array(64), S = new Int32Array(8);
  const z0 = new Float64Array(8), z1 = new Float64Array(8), d = new Float64Array(8), want = new Float64Array(8),
    t = new Float64Array(8), m = new Float64Array(8), tmp = new Float64Array(8);
  const cands = new Int32Array(4);
  return function run(start, count) {
    const hits = [];
    for (let lt = start; lt < start + count; lt++) {
      const x = (((lt & 0xff) << 24) | ((lt & 0xff00) << 8) | ((lt >>> 8) & 0xff00) | (lt >>> 24)) | 0;
      digest(j1, x, W, S, z1);
      digest(j0, x, W, S, z0);
      if (ge(z0, NL)) sub(z0, NL, z0);
      if (ge(z1, NL)) sub(z1, NL, z1);
      if (ge(z0, z1)) sub(z0, z1, d); else { sub(z1, z0, tmp); sub(NL, tmp, d); }
      if (add(d, d, d) || ge(d, NL)) sub(d, NL, d);
      let zero = true;
      for (let i = 0; i < 8; i++) if (d[i] !== 0) { zero = false; break; }
      if (zero) want.fill(0); else sub(NL, d, want);
      let lo = 0, hi = NT;
      while (lo < hi) { const mid = (lo + hi) >> 1; if (!ge(T[mid], want)) lo = mid + 1; else hi = mid; }
      cands[0] = lo - 1; cands[1] = lo; cands[2] = 0; cands[3] = NT - 1;
      for (let k = 0; k < 4; k++) {
        const ci = cands[k];
        if (ci < 0 || ci >= NT) continue;
        if (add(d, T[ci], t) || ge(t, NL)) sub(t, NL, t);
        sub(NL, t, m);
        const uu = ge(m, t) ? t : m;
        if (!ge(FL, uu) && ge(BD, uu)) { hits.push(lt); break; }
      }
    }
    return hits;
  };
}

let wasmModule;
/** The same filter in WebAssembly with 128-bit SIMD (wasm-src/src/lib.rs, built by scripts/build-wasm.sh), four
 * locktimes a pass; null where WebAssembly SIMD is unavailable. Equal to gatePasses everywhere. */
export function makeWasmFilter(job) {
  try {
    wasmModule ??= new WebAssembly.Module(readFileSync(new URL('./grind.wasm', import.meta.url)));
  } catch { return null; }
  const { exports: x } = new WebAssembly.Instance(wasmModule, {});
  if (job.targets.length > x.max_targets()) return null;
  const P = new Uint32Array(x.memory.buffer, x.params_ptr(), 152 + 8 * x.max_targets());
  const put = (at, j) => {
    P.set(j.mid, at); P.set(j.pre, at + 8); P.set(j.words, at + 16);
    P[at + 48] = j.skip; P[at + 49] = j.nb; P[at + 50] = j.at >> 2; P[at + 51] = 8 * (j.at & 3);
  };
  const be = v => Uint32Array.from({ length: 8 }, (_, i) => Number((v >> BigInt(32 * (7 - i))) & 0xffffffffn));
  put(0, job.z1); put(64, job.z0);
  P.set(be(job.floor), 128); P.set(be(job.bound), 136); P[144] = job.targets.length;
  job.targets.forEach((t, i) => P.set(be(t), 152 + 8 * i));
  const H = new Uint32Array(x.memory.buffer, x.hits_ptr(), x.max_hits()), max = x.max_hits();
  return function run(start, count) {
    const out = [];
    let chunk = 1 << 22;
    for (let at = start; at < start + count;) {
      const c = Math.min(start + count - at, chunk);
      const n = x.run(at >>> 0, c);
      if (n > max) { chunk = Math.max(1, chunk >> 3); continue; }   // permissive test locks: retry smaller
      for (let i = 0; i < n; i++) out.push(H[i]);
      at += c;
    }
    return out;
  };
}

/** A Filter (search.js) on worker threads. Call close() when done; idle workers do not keep the process alive. */
export function nodeFilter({ threads = Math.max(1, availableParallelism() - 1) } = {}) {
  const workers = Array.from({ length: threads }, () => {
    const w = new Worker(new URL('./grind-worker.js', import.meta.url));
    w.unref();
    return { w, job: null };
  });
  let seq = 0;
  const call = (entry, msg) => new Promise((resolve, reject) => {
    const id = ++seq;
    const onMsg = m => { if (m.id !== id) return; cleanup(); m.error ? reject(new Error(m.error)) : resolve(m.hits); };
    const onErr = e => { cleanup(); reject(e); };
    const cleanup = () => { entry.w.off('message', onMsg); entry.w.off('error', onErr); };
    entry.w.on('message', onMsg); entry.w.on('error', onErr);
    entry.w.postMessage({ id, ...msg });
  });
  let jobs = new WeakMap(), jobSeq = 0;
  return {
    threads,
    async run(job, start, count) {
      let key = jobs.get(job);
      if (!key) { key = ++jobSeq; jobs.set(job, key); }
      const per = Math.ceil(count / workers.length);
      const parts = await Promise.all(workers.map((e, i) => {
        const s = start + i * per, c = Math.min(per, start + count - s);
        if (c <= 0) return [];
        const msg = { key, job: e.job === key ? null : job, start: s, count: c };
        e.job = key;
        return call(e, msg);
      }));
      return parts.flat();
    },
    async close() { await Promise.all(workers.map(e => e.w.terminate())); },
  };
}
