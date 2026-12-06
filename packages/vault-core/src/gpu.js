import { K256, IV } from './search.js';
import { N } from './ecc.js';
const PER = 16;
const WG = 256;
const MAX_HITS = 1024;
const JOB_WORDS = 48, Z1 = 4, Z0 = 52, FLOOR = 100, BOUND = 108, NTARG = 116, PARAMS = 120;
const limbs = (v)=>Array.from({
        length: 8
    }, (_, i)=>Number(v >> BigInt(32 * i) & 0xffffffffn));
const u = (x)=>`0x${(x >>> 0).toString(16)}u`;
function genRounds(from, out) {
    for(let i = from; i < 64; i++){
        if (i >= 16) {
            const a = `w${i & 15}`, w15 = `w${i + 1 & 15}`, w2 = `w${i + 14 & 15}`, w7 = `w${i + 9 & 15}`;
            out.push(`${a} = ${a} + (ror(${w15}, 7u) ^ ror(${w15}, 18u) ^ (${w15} >> 3u)) + ${w7} + (ror(${w2}, 17u) ^ ror(${w2}, 19u) ^ (${w2} >> 10u));`);
        }
        out.push(`t1 = h + (ror(e, 6u) ^ ror(e, 11u) ^ ror(e, 25u)) + ((e & f) ^ (~e & g)) + ${u(K256[i])} + w${i & 15};`, `t2 = (ror(a, 2u) ^ ror(a, 13u) ^ ror(a, 22u)) + ((a & b) ^ (a & c) ^ (b & c));`, `h = g; g = f; f = e; e = d + t1; d = c; c = b; b = a; a = t1 + t2;`);
    }
}
function genDigest(dst, base, j) {
    const wi = j.at >> 2, sh = 8 * (j.at & 3), o = [
        '{'
    ];
    for(let i = 0; i < 16; i++){
        let e = `P[${base + 16 + i}]`;
        if (i === wi) e += sh ? ` | (x >> ${sh}u)` : ' | x';
        if (sh && i === wi + 1) e += ` | (x << ${32 - sh}u)`;
        o.push(`var w${i}: u32 = ${e};`);
    }
    o.push(...'abcdefgh'.split('').map((v, i)=>`var ${v}: u32 = P[${base + 8 + i}];`), 'var t1: u32; var t2: u32;');
    genRounds(j.skip, o);
    o.push(...'abcdefgh'.split('').map((v, i)=>`var s${i}: u32 = P[${base + i}] + ${v};`));
    if (j.nb === 2) {
        for(let i = 0; i < 16; i++)o.push(`w${i} = P[${base + 32 + i}]${sh && wi === 15 && i === 0 ? ` | (x << ${32 - sh}u)` : ''};`);
        o.push(...'abcdefgh'.split('').map((v, i)=>`${v} = s${i};`));
        genRounds(0, o);
        o.push(...'abcdefgh'.split('').map((v, i)=>`s${i} = s${i} + ${v};`));
    }
    for(let i = 0; i < 16; i++)o.push(`w${i} = ${i < 8 ? `s${i}` : i === 8 ? '0x80000000u' : i === 15 ? '256u' : '0u'};`);
    o.push(...'abcdefgh'.split('').map((v, i)=>`${v} = ${u(IV[i])};`));
    genRounds(0, o);
    o.push(...'abcdefgh'.split('').map((v, i)=>`${dst}[${7 - i}] = ${u(IV[i])} + ${v};`), '}');
    return o.join('\n');
}
export function wgsl(z1, z0) {
    const NL = limbs(N);
    return `
@group(0) @binding(0) var<storage, read> P: array<u32>;
@group(0) @binding(1) var<storage, read> T: array<u32>;
@group(0) @binding(2) var<storage, read_write> H: array<atomic<u32>>;

const NN = array<u32, 8>(${NL.map(u).join(', ')});

fn ror(v: u32, n: u32) -> u32 { return (v >> n) | (v << (32u - n)); }

fn ge(a: array<u32, 8>, b: array<u32, 8>) -> bool {
  for (var i = 7; i >= 0; i--) { if (a[i] > b[i]) { return true; } if (a[i] < b[i]) { return false; } }
  return true;
}
fn sub(a: array<u32, 8>, b: array<u32, 8>) -> array<u32, 9> {
  var r: array<u32, 9>; var br = 0u;
  for (var i = 0; i < 8; i++) { let t = a[i] - b[i]; let b1 = select(0u, 1u, a[i] < b[i]); r[i] = t - br; br = b1 | select(0u, 1u, t < br); }
  r[8] = br; return r;
}
fn add(a: array<u32, 8>, b: array<u32, 8>) -> array<u32, 9> {
  var r: array<u32, 9>; var c = 0u;
  for (var i = 0; i < 8; i++) { let s = a[i] + b[i]; let c1 = select(0u, 1u, s < a[i]); r[i] = s + c; c = c1 | select(0u, 1u, r[i] < s); }
  r[8] = c; return r;
}
fn lo8(r: array<u32, 9>) -> array<u32, 8> { return array<u32, 8>(r[0], r[1], r[2], r[3], r[4], r[5], r[6], r[7]); }
fn reduce(a: array<u32, 8>) -> array<u32, 8> { if (ge(a, NN)) { return lo8(sub(a, NN)); } return a; }
fn subn(a: array<u32, 8>, b: array<u32, 8>) -> array<u32, 8> {
  let r = sub(a, b); if (r[8] != 0u) { return lo8(add(lo8(r), NN)); } return lo8(r);
}
fn addn(a: array<u32, 8>, b: array<u32, 8>) -> array<u32, 8> {
  let r = add(a, b); let s = lo8(r); if (r[8] != 0u || ge(s, NN)) { return lo8(sub(s, NN)); } return s;
}
fn targ(i: u32) -> array<u32, 8> {
  let k = 8u * i; return array<u32, 8>(T[k], T[k + 1u], T[k + 2u], T[k + 3u], T[k + 4u], T[k + 5u], T[k + 6u], T[k + 7u]);
}
fn pv(o: u32) -> array<u32, 8> {
  return array<u32, 8>(P[o], P[o + 1u], P[o + 2u], P[o + 3u], P[o + 4u], P[o + 5u], P[o + 6u], P[o + 7u]);
}
fn passes(d: array<u32, 8>, c: i32, floor_: array<u32, 8>, bound: array<u32, 8>) -> bool {
  let t = addn(d, targ(u32(c)));
  let nt = subn(array<u32, 8>(0u, 0u, 0u, 0u, 0u, 0u, 0u, 0u), t);
  var m = t; if (ge(t, nt)) { m = nt; }
  return !ge(floor_, m) && ge(bound, m);
}

fn try_lt(lt: u32) -> bool {
  let x = ((lt & 0xffu) << 24u) | ((lt & 0xff00u) << 8u) | ((lt >> 8u) & 0xff00u) | (lt >> 24u);
  var z1: array<u32, 8>; var z0: array<u32, 8>;
  ${genDigest('z1', Z1, z1)}
  ${genDigest('z0', Z0, z0)}
  let df = subn(reduce(z0), reduce(z1));
  let d = addn(df, df);
  let want = subn(array<u32, 8>(0u, 0u, 0u, 0u, 0u, 0u, 0u, 0u), d);
  let nt = i32(P[${NTARG}]);
  var lo = 0; var hi = nt;
  loop { if (lo >= hi) { break; } let mid = (lo + hi) / 2; if (!ge(targ(u32(mid)), want)) { lo = mid + 1; } else { hi = mid; } }
  let floor_ = pv(${FLOOR}u); let bound = pv(${BOUND}u);
  if (lo > 0 && passes(d, lo - 1, floor_, bound)) { return true; }
  if (lo < nt && passes(d, lo, floor_, bound)) { return true; }
  if (lo == nt && passes(d, 0, floor_, bound)) { return true; }
  if (lo == 0 && passes(d, nt - 1, floor_, bound)) { return true; }
  return false;
}

fn dump(lt: u32) {
  let x = ((lt & 0xffu) << 24u) | ((lt & 0xff00u) << 8u) | ((lt >> 8u) & 0xff00u) | (lt >> 24u);
  var z1: array<u32, 8>; var z0: array<u32, 8>;
  ${genDigest('z1', Z1, z1)}
  ${genDigest('z0', Z0, z0)}
  let df = subn(reduce(z0), reduce(z1));
  let d = addn(df, df);
  for (var i = 0u; i < 8u; i++) { atomicStore(&H[1u + i], z1[i]); atomicStore(&H[9u + i], z0[i]); atomicStore(&H[17u + i], d[i]); }
}

@compute @workgroup_size(${WG})
fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
  let start = P[0]; var count = P[1];
  if ((count & 0x80000000u) != 0u) { if (gid.x == 0u) { dump(start); } return; }
  for (var i = 0u; i < ${PER}u; i++) {
    let k = gid.x * ${PER}u + i;
    if (k >= count) { return; }
    if (try_lt(start + k)) {
      let at = atomicAdd(&H[0], 1u);
      if (at < ${MAX_HITS}u) { atomicStore(&H[at + 1u], start + k); }
    }
  }
}
`;
}
export class GpuFilter {
    pipelines = new Map();
    params;
    targets = null;
    hits;
    readback;
    targetKey = '';
    device;
    adapterInfo;
    constructor(device, adapterInfo){
        this.device = device;
        this.adapterInfo = adapterInfo;
        const GB = globalThis.GPUBufferUsage;
        this.params = device.createBuffer({
            size: PARAMS * 4,
            usage: GB.STORAGE | GB.COPY_DST
        });
        this.hits = device.createBuffer({
            size: (MAX_HITS + 1) * 4,
            usage: GB.STORAGE | GB.COPY_SRC | GB.COPY_DST
        });
        this.readback = device.createBuffer({
            size: (MAX_HITS + 1) * 4,
            usage: GB.MAP_READ | GB.COPY_DST
        });
    }
    static async requestAdapter() {
        const gpu = globalThis.navigator?.gpu;
        return gpu ? gpu.requestAdapter({
            powerPreference: 'high-performance'
        }) : null;
    }
    static async create() {
        const adapter = await GpuFilter.requestAdapter();
        if (!adapter) return null;
        const device = await adapter.requestDevice();
        const info = adapter.info ?? {};
        return new GpuFilter(device, {
            vendor: info.vendor,
            architecture: info.architecture,
            fallback: info.isFallbackAdapter
        });
    }
    destroy() {
        this.device.destroy();
    }
    pipeline(job) {
        const key = [
            job.z1.skip,
            job.z1.nb,
            job.z1.at,
            job.z0.skip,
            job.z0.nb,
            job.z0.at
        ].join(',');
        let p = this.pipelines.get(key);
        if (!p) {
            const module = this.device.createShaderModule({
                code: wgsl(job.z1, job.z0)
            });
            p = this.device.createComputePipeline({
                layout: 'auto',
                compute: {
                    module,
                    entryPoint: 'main'
                }
            });
            this.pipelines.set(key, p);
        }
        return p;
    }
    async dump(job, lt) {
        const raw = await this.run(job, lt, (0x80000000 | 1) >>> 0, true);
        const big = (a)=>a.reduceRight((acc, x)=>acc << 32n | BigInt(x >>> 0), 0n);
        return {
            z1: big(raw.slice(0, 8)),
            z0: big(raw.slice(8, 16)),
            d: big(raw.slice(16, 24))
        };
    }
    async run(job, start, count, raw = false) {
        const GB = globalThis.GPUBufferUsage, MM = globalThis.GPUMapMode, d = this.device;
        const tkey = job.targets.map(String).join(',');
        if (tkey !== this.targetKey) {
            this.targets?.destroy?.();
            this.targets = d.createBuffer({
                size: job.targets.length * 32,
                usage: GB.STORAGE | GB.COPY_DST
            });
            d.queue.writeBuffer(this.targets, 0, Uint32Array.from(job.targets.flatMap(limbs)));
            this.targetKey = tkey;
        }
        const P = new Uint32Array(PARAMS);
        P[0] = start;
        P[1] = count;
        const put = (at, j)=>{
            P.set(j.mid, at);
            P.set(j.pre, at + 8);
            P.set(j.words, at + 16);
        };
        put(Z1, job.z1);
        put(Z0, job.z0);
        P.set(limbs(job.floor), FLOOR);
        P.set(limbs(job.bound), BOUND);
        P[NTARG] = job.targets.length;
        d.queue.writeBuffer(this.params, 0, P);
        d.queue.writeBuffer(this.hits, 0, new Uint32Array(1));
        const pipe = this.pipeline(job);
        const bind = d.createBindGroup({
            layout: pipe.getBindGroupLayout(0),
            entries: [
                {
                    binding: 0,
                    resource: {
                        buffer: this.params
                    }
                },
                {
                    binding: 1,
                    resource: {
                        buffer: this.targets
                    }
                },
                {
                    binding: 2,
                    resource: {
                        buffer: this.hits
                    }
                }
            ]
        });
        const enc = d.createCommandEncoder();
        const pass = enc.beginComputePass();
        pass.setPipeline(pipe);
        pass.setBindGroup(0, bind);
        pass.dispatchWorkgroups(raw ? 1 : Math.ceil(Math.ceil(count / PER) / WG));
        pass.end();
        enc.copyBufferToBuffer(this.hits, 0, this.readback, 0, (MAX_HITS + 1) * 4);
        d.queue.submit([
            enc.finish()
        ]);
        await this.readback.mapAsync(MM.READ);
        const out = new Uint32Array(this.readback.getMappedRange().slice(0));
        this.readback.unmap();
        if (raw) return Array.from(out.subarray(1, 25));
        const n = Math.min(out[0], MAX_HITS);
        if (out[0] > MAX_HITS) throw new Error('more hits than the buffer holds: lower the launch size');
        return Array.from(out.subarray(1, 1 + n));
    }
}
export const LIMITS = {
    PER,
    WG,
    MAX_HITS
};
