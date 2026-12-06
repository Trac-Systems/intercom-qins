import { N } from './ecc.js';
import * as pr from './predicate.js';
import { PinLock, LOCKTIME_START, LOCKTIME_COUNT } from './lock.js';
import { Tx, SEQ_NO_RELATIVE, SEQ_NO_RBF, SEQ_FINAL } from './tx.js';
export const K256 = Uint32Array.from([
    0x428a2f98,
    0x71374491,
    0xb5c0fbcf,
    0xe9b5dba5,
    0x3956c25b,
    0x59f111f1,
    0x923f82a4,
    0xab1c5ed5,
    0xd807aa98,
    0x12835b01,
    0x243185be,
    0x550c7dc3,
    0x72be5d74,
    0x80deb1fe,
    0x9bdc06a7,
    0xc19bf174,
    0xe49b69c1,
    0xefbe4786,
    0x0fc19dc6,
    0x240ca1cc,
    0x2de92c6f,
    0x4a7484aa,
    0x5cb0a9dc,
    0x76f988da,
    0x983e5152,
    0xa831c66d,
    0xb00327c8,
    0xbf597fc7,
    0xc6e00bf3,
    0xd5a79147,
    0x06ca6351,
    0x14292967,
    0x27b70a85,
    0x2e1b2138,
    0x4d2c6dfc,
    0x53380d13,
    0x650a7354,
    0x766a0abb,
    0x81c2c92e,
    0x92722c85,
    0xa2bfe8a1,
    0xa81a664b,
    0xc24b8b70,
    0xc76c51a3,
    0xd192e819,
    0xd6990624,
    0xf40e3585,
    0x106aa070,
    0x19a4c116,
    0x1e376c08,
    0x2748774c,
    0x34b0bcb5,
    0x391c0cb3,
    0x4ed8aa4a,
    0x5b9cca4f,
    0x682e6ff3,
    0x748f82ee,
    0x78a5636f,
    0x84c87814,
    0x8cc70208,
    0x90befffa,
    0xa4506ceb,
    0xbef9a3f7,
    0xc67178f2
]);
export const IV = Uint32Array.from([
    0x6a09e667,
    0xbb67ae85,
    0x3c6ef372,
    0xa54ff53a,
    0x510e527f,
    0x9b05688c,
    0x1f83d9ab,
    0x5be0cd19
]);
const ror = (x, n)=>x >>> n | x << 32 - n;
function rounds(v, w, from, to) {
    let [a, b, c, d, e, f, g, h] = v;
    for(let i = from; i < to; i++){
        if (i >= 16) {
            const w15 = w[i + 1 & 15], w2 = w[i + 14 & 15];
            w[i & 15] = w[i & 15] + (ror(w15, 7) ^ ror(w15, 18) ^ w15 >>> 3) + w[i + 9 & 15] + (ror(w2, 17) ^ ror(w2, 19) ^ w2 >>> 10) >>> 0;
        }
        const t1 = h + (ror(e, 6) ^ ror(e, 11) ^ ror(e, 25)) + (e & f ^ ~e & g) + K256[i] + w[i & 15] >>> 0;
        const t2 = (ror(a, 2) ^ ror(a, 13) ^ ror(a, 22)) + (a & b ^ a & c ^ b & c) >>> 0;
        h = g;
        g = f;
        f = e;
        e = d + t1 >>> 0;
        d = c;
        c = b;
        b = a;
        a = t1 + t2 >>> 0;
    }
    return Uint32Array.of(a, b, c, d, e, f, g, h);
}
function compress(st, block) {
    const v = rounds(st, Uint32Array.from(block), 0, 64);
    return st.map((x, i)=>x + v[i] >>> 0);
}
const beWords = (b)=>{
    const dv = new DataView(b.buffer, b.byteOffset, b.byteLength), out = new Uint32Array(b.length / 4);
    for(let i = 0; i < out.length; i++)out[i] = dv.getUint32(4 * i, false);
    return out;
};
export function digestJob(pre) {
    const cut = Math.floor((pre.length - 8) / 64) * 64, at = pre.length - 8 - cut;
    let mid = IV.slice();
    for(let off = 0; off < cut; off += 64)mid = compress(mid, beWords(pre.subarray(off, off + 64)));
    const tailLen = pre.length - cut, nb = tailLen + 9 <= 64 ? 1 : 2;
    const block = new Uint8Array(64 * nb);
    block.set(pre.subarray(cut));
    block[tailLen] = 0x80;
    new DataView(block.buffer).setBigUint64(block.length - 8, BigInt(pre.length * 8), false);
    const words = new Uint32Array(32);
    words.set(beWords(block));
    const skip = Math.min(at >> 2, 16);
    return {
        mid,
        pre: rounds(mid, words.slice(0, 16), 0, skip),
        words,
        skip,
        nb,
        at
    };
}
export function gateJob(lock, tx, index, amount, seq) {
    tx.inputs[index].sequence = (SEQ_NO_RELATIVE | seq) >>> 0;
    const saved = tx.locktime;
    tx.locktime = 0;
    const first = [
        ...Array(lock.h).keys()
    ].sort((a, b)=>lock.D[a] - lock.D[b])[0];
    const dj = (k)=>digestJob(tx.bip143Preimage(index, lock.script.subarray(lock.codes[k]), amount));
    const job = {
        first,
        z1: dj(first),
        z0: dj(first + 1),
        floor: pr.bounds(lock.D[first])[0] - 1n,
        bound: pr.bounds(lock.D[first])[1],
        targets: lock.signedTable().map((t)=>t.v),
        sequence: tx.inputs[index].sequence
    };
    tx.locktime = saved;
    return job;
}
const bswap = (x)=>((x & 0xff) << 24 | (x & 0xff00) << 8 | x >>> 8 & 0xff00 | x >>> 24) >>> 0;
export function jobDigest(j, lt) {
    const x = bswap(lt), wi = j.at >> 2, sh = 8 * (j.at & 3);
    const w = j.words.slice();
    w[wi] |= x >>> sh;
    if (sh) w[wi + 1] |= x << 32 - sh >>> 0;
    const v = rounds(j.pre, w.slice(0, 16), j.skip, 64);
    let st = j.mid.map((m, i)=>m + v[i] >>> 0);
    if (j.nb === 2) st = compress(st, w.slice(16, 32));
    const blk = new Uint32Array(16);
    blk.set(st);
    blk[8] = 0x80000000;
    blk[15] = 256;
    const z = compress(IV.slice(), blk);
    return z.reduce((acc, x)=>acc << 32n | BigInt(x), 0n);
}
export function gatePasses(job, lt) {
    const z1 = jobDigest(job.z1, lt) % N, z0 = jobDigest(job.z0, lt) % N;
    const d = ((z0 - z1) * 2n % N + N) % N, want = (N - d) % N, T = job.targets;
    let lo = 0, hi = T.length;
    while(lo < hi){
        const mid = lo + hi >> 1;
        if (T[mid] < want) lo = mid + 1;
        else hi = mid;
    }
    for (const c of [
        lo - 1,
        lo,
        0,
        T.length - 1
    ]){
        if (c < 0 || c >= T.length) continue;
        const t = (d + T[c]) % N, u = t < N - t ? t : N - t;
        if (job.floor < u && u <= job.bound) return true;
    }
    return false;
}
function* searchRanges(sequence, inputs) {
    if (sequence === SEQ_NO_RBF && inputs === 1) {
        yield {
            seq: SEQ_FINAL,
            start: LOCKTIME_START,
            end: 0x100000000
        };
        yield {
            seq: SEQ_FINAL,
            start: 0,
            end: LOCKTIME_START
        };
        yield {
            seq: SEQ_NO_RBF,
            start: LOCKTIME_START,
            end: LOCKTIME_START + LOCKTIME_COUNT
        };
    }
    for(let seq = 1; seq < 0x7fffffff; seq++){
        yield {
            seq,
            start: LOCKTIME_START,
            end: LOCKTIME_START + LOCKTIME_COUNT
        };
    }
}
export async function search(lock, tx, index, amount, filter, opts = {}) {
    const launch = opts.launch ?? 1 << 24, t0 = performance.now();
    let tries = 0;
    for (const { seq, start, end } of searchRanges(tx.inputs[index].sequence, tx.inputs.length)){
        const job = gateJob(lock, tx, index, amount, seq);
        for(let at = start; at < end; at += launch){
            if (opts.signal?.aborted) throw new Error('search cancelled');
            const count = Math.min(launch, end - at);
            const hits = (await filter.run(job, at, count)).sort((a, b)=>a - b);
            if (opts.signal?.aborted) throw new Error('search cancelled');
            for (const lt of hits){
                tx.locktime = lt;
                tx.inputs[index].sequence = job.sequence;
                const sol = lock.tryTx(tx, index, amount);
                if (sol) return {
                    sol,
                    tries: tries + (lt - at) + 1,
                    seconds: (performance.now() - t0) / 1000
                };
            }
            tries += count;
            opts.onProgress?.({
                tries,
                seconds: (performance.now() - t0) / 1000,
                sequence: seq
            });
        }
    }
    throw new Error('search space exhausted');
}
export const jsFilter = {
    async run (job, start, count) {
        const out = [];
        for(let lt = start; lt < start + count; lt++)if (gatePasses(job, lt)) out.push(lt);
        return out;
    }
};
