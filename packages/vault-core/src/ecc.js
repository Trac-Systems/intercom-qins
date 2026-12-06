import { secp256k1 } from '@noble/curves/secp256k1';
import { bigToBytes, concat } from './bytes.js';
export const N = secp256k1.CURVE.n;
export const P = 2n ** 256n - 2n ** 32n - 977n;
const G = secp256k1.ProjectivePoint.BASE;
export const inv = (a, m = N)=>{
    let [x, y, u, v] = [
        (a % m + m) % m,
        m,
        1n,
        0n
    ];
    while(x){
        const q = y / x;
        [x, y, u, v] = [
            y - q * x,
            x,
            v - q * u,
            u
        ];
    }
    if (y !== 1n) throw new Error('no inverse');
    return (v % m + m) % m;
};
export const mulG = (k)=>{
    const p = G.multiply(k).toAffine();
    return [
        p.x,
        p.y
    ];
};
export const pubOf = (k)=>G.multiply(k).toRawBytes(true);
const derInt = (v)=>{
    let h = v.toString(16);
    if (h.length % 2) h = '0' + h;
    let b = bigToBytes(v, h.length / 2);
    if (b[0] & 0x80) b = concat(Uint8Array.of(0), b);
    return b;
};
export function der(r, s, hashtype = 1) {
    const a = derInt(r), b = derInt(s);
    const body = concat(Uint8Array.of(0x02, a.length), a, Uint8Array.of(0x02, b.length), b);
    return concat(Uint8Array.of(0x30, body.length), body, Uint8Array.of(hashtype));
}
export const derLen = (v)=>derInt(v).length;
export function sign(key, z) {
    const sig = secp256k1.sign(bigToBytes(z, 32), bigToBytes(key, 32), {
        lowS: true
    });
    return [
        sig.r,
        sig.s
    ];
}
