import { sha256 } from '@noble/hashes/sha2';
import { concat, hex, fromHex, mod, randBelow, secureRandom } from './bytes.js';
import { OP, push, num, encodeNum, hash160, separatorsAfter, countOps } from './script.js';
import { N, der, pubOf, sign } from './ecc.js';
import * as pr from './predicate.js';
import { Tx, p2wshAddress, p2wshScript } from './tx.js';
export const LEVELS = {
    64: [
        [
            58,
            59,
            59,
            59,
            59,
            59,
            59,
            59,
            59
        ],
        79,
        4
    ],
    72: [
        [
            57,
            59,
            59,
            59,
            59,
            59,
            59,
            59,
            59
        ],
        79,
        4
    ],
    80: [
        [
            56,
            59,
            59,
            59,
            59,
            59,
            59,
            59,
            59
        ],
        79,
        4
    ],
    88: [
        [
            55,
            59,
            59,
            59,
            59,
            59,
            59,
            59,
            59
        ],
        79,
        4
    ]
};
const KEPT = {
    '79,9,4': 0.952,
    '88,8,6': 0.947
};
export const LOCKTIME_START = 500_000_000;
export const LOCKTIME_COUNT = 1 << 29;
const factorial = (n)=>n <= 1 ? 1 : n * factorial(n - 1);
export function scriptOf(coms, pub, limits, k) {
    const n = coms.length, h = limits.length;
    const below = [];
    for(let i = h - 1; i >= 0; i--){
        if (i < k) below.push(`tag${i}`);
        below.push(`T${i}`, `A${i}`, `H${i}`, `B${i}`, `idx${i}`);
    }
    let pool = n, top = 0;
    const depth = (label)=>top + pool + below.length - 1 - below.indexOf(label);
    const s = [];
    for(let j = n; j >= 1; j--)s.push(push(coms[j - 1]));
    for(let i = 0; i < h; i++){
        if (i < k) s.push(num(depth(`idx${i}`)), Uint8Array.of(OP.OP_PICK));
        else {
            s.push(num(depth(`idx${i}`)), Uint8Array.of(OP.OP_ROLL));
            below.splice(below.indexOf(`idx${i}`), 1);
        }
        s.push(Uint8Array.of(OP.OP_ROLL));
        pool -= 1;
        top = 1;
        s.push(num(depth(`H${i}`)), Uint8Array.of(OP.OP_PICK, OP.OP_HASH160, OP.OP_EQUALVERIFY));
        top = 0;
        if (i < k) {
            s.push(num(depth(`idx${i}`)), Uint8Array.of(OP.OP_ROLL));
            below.splice(below.indexOf(`idx${i}`), 1);
            if (i) s.push(num(i), Uint8Array.of(OP.OP_ADD));
            s.push(Uint8Array.of(OP.OP_ROLL));
            pool -= 1;
            top = 1;
            s.push(num(depth(`tag${i}`)), Uint8Array.of(OP.OP_ROLL, OP.OP_RIPEMD160, OP.OP_EQUALVERIFY));
            below.splice(below.indexOf(`tag${i}`), 1);
            top = 0;
        }
    }
    for(let x = 0; x < Math.floor(pool / 2); x++)s.push(Uint8Array.of(OP.OP_2DROP));
    if (pool % 2) s.push(Uint8Array.of(OP.OP_DROP));
    for(let i = 0; i < h; i++){
        s.push(Uint8Array.of(OP.OP_OVER), num(3), Uint8Array.of(OP.OP_PICK, OP.OP_CHECKSIGVERIFY));
        s.push(num(3), Uint8Array.of(OP.OP_PICK, OP.OP_SIZE), num(limits[i]), Uint8Array.of(OP.OP_EQUALVERIFY, OP.OP_OVER, OP.OP_CHECKSIGVERIFY));
        s.push(Uint8Array.of(OP.OP_CODESEPARATOR, OP.OP_CHECKSIGVERIFY, OP.OP_CHECKSIGVERIFY));
    }
    s.push(push(pub), Uint8Array.of(OP.OP_CHECKSIG));
    return concat(...s);
}
export function picks(n, k, entries) {
    const pool = Array.from({
        length: n
    }, (_, i)=>i), idx = [], tags = [];
    for(let i = 0; i < entries.length; i++){
        const e = entries[i], d = pool.indexOf(e);
        if (d < 0) return null;
        pool.splice(d, 1);
        idx.push(d);
        if (i < k) {
            if (d + i >= pool.length || entries.slice(i + 1).includes(pool[d + i])) return null;
            tags.push(pool.splice(d + i, 1)[0]);
        }
    }
    return [
        idx,
        tags
    ];
}
export function arrangements(n, h, k, gates, tags) {
    const gateSet = new Set(gates), tagSet = new Set(tags), memo = new Map();
    const go = (used, shown)=>{
        const i = used.size;
        if (i === k) return factorial(h - k);
        const key = [
            ...used
        ].sort((a, b)=>a - b).join(',') + '|' + [
            ...shown
        ].sort((a, b)=>a - b).join(',');
        const hit = memo.get(key);
        if (hit !== undefined) return hit;
        let total = 0;
        for (const g of gateSet){
            if (used.has(g)) continue;
            let at = g + 1, skip = i;
            while(at < n && (used.has(at) || shown.has(at) || skip)){
                if (!(used.has(at) || shown.has(at))) skip -= 1;
                at += 1;
            }
            if (at < n && tagSet.has(at) && !shown.has(at)) total += go(new Set([
                ...used,
                g
            ]), new Set([
                ...shown,
                at
            ]));
        }
        memo.set(key, total);
        return total;
    };
    return go(new Set(), new Set());
}
export class PinLock {
    s;
    key;
    D;
    k;
    n;
    h;
    cutoff;
    openings;
    coms;
    tags;
    pub;
    script;
    codes;
    table;
    constructor(scalars, key, limits, k, cutoff){
        this.s = [
            ...scalars
        ];
        this.key = key;
        this.D = [
            ...limits
        ];
        this.k = k;
        this.n = this.s.length;
        this.h = this.D.length;
        this.cutoff = cutoff ?? factorial(this.h - k);
        this.openings = this.s.map((x)=>der(pr.r, x));
        this.coms = this.openings.map(hash160);
        this.tags = this.openings.map((o)=>sha256(o));
        this.pub = pubOf(key);
        this.script = scriptOf(this.coms, this.pub, this.D, k);
        this.codes = [
            0,
            ...separatorsAfter(this.script)
        ];
        if (this.codes.length !== this.h + 1) throw new Error('separator count');
        this.checkSetup();
    }
    static level(bits, random) {
        const L = LEVELS[bits];
        if (!L) throw new Error(`no level ${bits}`);
        return PinLock.generate(L[0], L[1], L[2], random);
    }
    static generate(limits, n, k, random = secureRandom) {
        const L = pr.bounds(Math.max(...limits))[1];
        const lo = L + 1n, hi = (N - 1n) / 2n - L;
        const width = (hi - lo + 1n) / BigInt(n);
        const spread = width - 2n * L - 1n;
        if (spread < 1n << 200n) throw new Error('the cells are too narrow');
        const cells = Array.from({
            length: n
        }, (_, i)=>i);
        for(let i = n - 1; i > 0; i--){
            const j = Number(randBelow(BigInt(i + 1), random));
            [cells[i], cells[j]] = [
                cells[j],
                cells[i]
            ];
        }
        const scalars = cells.map((c)=>lo + BigInt(c) * width + randBelow(spread, random));
        return new PinLock(scalars, 1n + randBelow(N - 1n, random), limits, k);
    }
    checkSetup() {
        const L = pr.bounds(Math.max(...this.D))[1];
        if (!this.s.every((x)=>L < x && x <= (N - 1n) / 2n)) throw new Error('a scalar outside L < s <= (q - 1) / 2');
        if (new Set(this.coms.map(hex)).size !== this.n) throw new Error('two commitments are the same');
        const signed = this.s.flatMap((x)=>[
                x,
                N - x
            ]).sort((a, b)=>a < b ? -1 : a > b ? 1 : 0);
        for(let i = 0; i < signed.length; i++){
            const gap = i + 1 < signed.length ? signed[i + 1] - signed[i] : signed[0] + N - signed[i];
            if (gap <= 2n * L) throw new Error('two acceptance windows overlap');
        }
        if (countOps(this.script) > 201) throw new Error('more than 201 operations');
    }
    address(network) {
        return p2wshAddress(network, this.script);
    }
    outputScript() {
        return p2wshScript(this.script);
    }
    signedTable() {
        if (!this.table) {
            this.table = this.s.flatMap((x, j)=>[
                    {
                        v: x,
                        j,
                        e: 1
                    },
                    {
                        v: N - x,
                        j,
                        e: -1
                    }
                ]).sort((a, b)=>a.v < b.v ? -1 : a.v > b.v ? 1 : 0);
        }
        return this.table;
    }
    matches(z0, z1, D) {
        const table = this.signedTable();
        const d = mod((z0 - z1) * pr.KINV, N), want = mod(-d, N);
        let lo = 0, hi = table.length;
        while(lo < hi){
            const mid = lo + hi >> 1;
            if (table[mid].v < want) lo = mid + 1;
            else hi = mid;
        }
        const out = [];
        for (const t of [
            lo - 1,
            lo,
            0,
            table.length - 1
        ]){
            if (t < 0 || t >= table.length) continue;
            const { j, e } = table[t];
            if (pr.signOf(z0, z1, this.s[j], D) === e && !out.some(([a, b])=>a === j && b === e)) out.push([
                j,
                e
            ]);
        }
        return out;
    }
    digests(tx, index, amount) {
        return this.codes.map((at)=>tx.bip143Digest(index, this.script.subarray(at), amount));
    }
    assign(cand) {
        const out = [];
        const go = (i)=>{
            if (i === this.h) {
                const got = picks(this.n, this.k, out.map(([j])=>j));
                return !!got && arrangements(this.n, this.h, this.k, out.map(([j])=>j), got[1]) <= this.cutoff;
            }
            for (const [j, e] of cand[i]){
                if (out.every(([x])=>x !== j)) {
                    out.push([
                        j,
                        e
                    ]);
                    if (go(i + 1)) return true;
                    out.pop();
                }
            }
            return false;
        };
        return go(0) ? [
            ...out
        ] : null;
    }
    tryTx(tx, index, amount) {
        const dig = new Map();
        const Dg = (i)=>{
            let v = dig.get(i);
            if (v === undefined) {
                v = tx.bip143Digest(index, this.script.subarray(this.codes[i]), amount);
                dig.set(i, v);
            }
            return v;
        };
        const cand = new Array(this.h);
        const order = [
            ...Array(this.h).keys()
        ].sort((a, b)=>this.D[a] - this.D[b]);
        for (const i of order){
            cand[i] = this.matches(Dg(i + 1), Dg(i), this.D[i]);
            if (!cand[i].length) return null;
        }
        const sol = this.assign(cand);
        if (!sol) return null;
        const dg = this.digests(tx, index, amount);
        return sol.every(([j, e], i)=>pr.items(dg[i + 1], dg[i], this.s[j], e)) ? sol : null;
    }
    witness(tx, index, amount, sol) {
        const dig = this.digests(tx, index, amount);
        const got = picks(this.n, this.k, sol.map(([j])=>j));
        if (!got) throw new Error('the pins of this solution cannot be met');
        const [idx, tags] = got;
        const left = arrangements(this.n, this.h, this.k, sol.map(([j])=>j), tags);
        if (left > this.cutoff) throw new Error(`this solution leaves ${left} arrangements, more than ${this.cutoff}`);
        const groups = [];
        sol.forEach(([j, e], i)=>{
            const it = pr.items(dig[i + 1], dig[i], this.s[j], e);
            if (!it) throw new Error('zero key');
            const [T, A, B] = it;
            groups.push([
                ...i < this.k ? [
                    this.tags[tags[i]]
                ] : [],
                T,
                A,
                this.openings[j],
                B,
                encodeNum(idx[i])
            ]);
        });
        const last = der(...sign(this.key, dig[dig.length - 1]));
        return [
            last,
            ...groups.reverse().flat(),
            this.script
        ];
    }
    witnessWeight() {
        const items = [
            73
        ];
        for(let i = 0; i < this.h; i++)items.push(...i < this.k ? [
            32
        ] : [], this.D[i], 33, this.openings[0].length, 33, 1);
        items.push(this.script.length);
        const size = (n)=>n < 253 ? 1 : 3;
        return size(items.length) + items.reduce((a, n)=>a + size(n) + n, 0);
    }
    ownerTries() {
        const kept = KEPT[`${this.n},${this.h},${this.k}`] ?? 0.95;
        let ways = 1, m = this.n;
        this.D.forEach((D, i)=>{
            ways *= (m - (i < this.k ? i + 1 : 0)) * pr.pExact(D);
            m -= i < this.k ? 2 : 1;
        });
        return 1 / (ways * kept);
    }
    toJSON(network) {
        return {
            lock: 'p2wsh-pins',
            network,
            limits: [
                ...this.D
            ],
            pins: this.k,
            scalars: this.s.map((x)=>x.toString(16).padStart(64, '0')),
            key: this.key.toString(16).padStart(64, '0'),
            script: hex(this.script),
            spent_by: null
        };
    }
    static fromJSON(d) {
        if (d.lock !== 'p2wsh-pins') throw new Error('not a p2wsh-pins lock file');
        const lock = new PinLock(d.scalars.map((x)=>BigInt('0x' + x)), BigInt('0x' + d.key), d.limits, d.pins);
        if (hex(lock.script) !== d.script) throw new Error('the secrets do not give the script of this file');
        return lock;
    }
}
export { fromHex };
