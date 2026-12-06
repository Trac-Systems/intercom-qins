import { N, inv, mulG, pubOf, der, derLen } from './ecc.js';
import { mod } from './bytes.js';
export const K = (N + 1n) / 2n;
export const KINV = 2n;
export const r = mod(mulG(K)[0], N);
export const RINV = inv(r);
if (r !== 0x3b78ce563f89a0ed9414f5aa28ad0d96d6795f9c63n || derLen(r) !== 21 || derLen(N - r) !== 33) throw new Error('predicate constants');
export function bounds(D) {
    const b = D - 28;
    if (b < 2) throw new Error('D below 30');
    return [
        1n << BigInt(8 * b - 9),
        (1n << BigInt(8 * b - 1)) - 1n
    ];
}
export function signOf(z0, z1, s, D) {
    const [a, L] = bounds(D);
    const d = mod((z0 - z1) * KINV, N);
    for (const e of [
        1n,
        -1n
    ]){
        const t = mod(d + e * s, N);
        const u = t < N - t ? t : N - t;
        if (a <= u && u <= L) return Number(e);
    }
    return 0;
}
export function items(z0, z1, s, e) {
    const E = BigInt(e);
    const t = mod((z0 - z1) * KINV + E * s, N);
    const c = mod(E * s * K, N);
    const a = mod((c - z1) * RINV, N), b = mod((-c - z0) * RINV, N);
    if (a === 0n || b === 0n) return null;
    return [
        der(r, t < N - t ? t : N - t),
        pubOf(a),
        pubOf(b)
    ];
}
export function pExact(D) {
    const [a, L] = bounds(D);
    return 4 * Number(L - a + 1n) / Number(N);
}
