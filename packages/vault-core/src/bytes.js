export const concat = (...parts)=>{
    const out = new Uint8Array(parts.reduce((n, p)=>n + p.length, 0));
    let at = 0;
    for (const p of parts){
        out.set(p, at);
        at += p.length;
    }
    return out;
};
export const hex = (b)=>Array.from(b, (x)=>x.toString(16).padStart(2, '0')).join('');
export const fromHex = (s)=>{
    if (s.length % 2 || /[^0-9a-f]/i.test(s)) throw new Error('not hex');
    const out = new Uint8Array(s.length / 2);
    for(let i = 0; i < out.length; i++)out[i] = parseInt(s.slice(2 * i, 2 * i + 2), 16);
    return out;
};
export const equal = (a, b)=>a.length === b.length && a.every((x, i)=>x === b[i]);
export const u32le = (v)=>{
    const b = new Uint8Array(4);
    new DataView(b.buffer).setUint32(0, v >>> 0, true);
    return b;
};
export const i32le = (v)=>{
    const b = new Uint8Array(4);
    new DataView(b.buffer).setInt32(0, v, true);
    return b;
};
export const u64le = (v)=>{
    const b = new Uint8Array(8);
    new DataView(b.buffer).setBigUint64(0, v, true);
    return b;
};
export const varint = (n)=>{
    if (n < 0xfd) return Uint8Array.of(n);
    if (n <= 0xffff) return Uint8Array.of(0xfd, n & 0xff, n >> 8);
    if (n <= 0xffffffff) return concat(Uint8Array.of(0xfe), u32le(n));
    throw new Error('varint too large');
};
export const bytesToBig = (b)=>b.length ? BigInt('0x' + hex(b)) : 0n;
export const bigToBytes = (v, len)=>{
    if (v < 0n || v >= 1n << BigInt(8 * len)) throw new Error('value does not fit');
    return fromHex(v.toString(16).padStart(2 * len, '0'));
};
export const mod = (a, m)=>{
    const r = a % m;
    return r < 0n ? r + m : r;
};
export function randBelow(n, random = secureRandom) {
    if (n <= 0n) throw new Error('randBelow of a non-positive bound');
    const bits = n.toString(2).length, len = Math.ceil(bits / 8), extra = BigInt(8 * len - bits);
    for(;;){
        const v = bytesToBig(random(len)) >> extra;
        if (v < n) return v;
    }
}
export function secureRandom(len) {
    const out = new Uint8Array(len);
    for(let at = 0; at < len; at += 65536)globalThis.crypto.getRandomValues(out.subarray(at, Math.min(len, at + 65536)));
    return out;
}
