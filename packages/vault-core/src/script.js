import { sha256 } from '@noble/hashes/sha2';
import { ripemd160 } from '@noble/hashes/legacy';
import { concat } from './bytes.js';
export const OP = {
    OP_0: 0x00,
    OP_PUSHDATA1: 0x4c,
    OP_PUSHDATA2: 0x4d,
    OP_1: 0x51,
    OP_DROP: 0x75,
    OP_2DROP: 0x6d,
    OP_OVER: 0x78,
    OP_PICK: 0x79,
    OP_ROLL: 0x7a,
    OP_SIZE: 0x82,
    OP_EQUALVERIFY: 0x88,
    OP_ADD: 0x93,
    OP_HASH160: 0xa9,
    OP_RIPEMD160: 0xa6,
    OP_CODESEPARATOR: 0xab,
    OP_CHECKSIG: 0xac,
    OP_CHECKSIGVERIFY: 0xad,
    OP_CHECKMULTISIG: 0xae,
    OP_CHECKMULTISIGVERIFY: 0xaf
};
export const hash160 = (b)=>ripemd160(sha256(b));
export const sha256d = (b)=>sha256(sha256(b));
export function push(data) {
    const n = data.length;
    if (n === 0) return Uint8Array.of(OP.OP_0);
    if (n <= 75) return concat(Uint8Array.of(n), data);
    if (n <= 255) return concat(Uint8Array.of(OP.OP_PUSHDATA1, n), data);
    if (n <= 520) return concat(Uint8Array.of(OP.OP_PUSHDATA2, n & 0xff, n >> 8), data);
    throw new Error('a push of more than 520 bytes');
}
export function encodeNum(v) {
    if (v === 0) return new Uint8Array(0);
    const out = [];
    let a = Math.abs(v);
    while(a){
        out.push(a & 0xff);
        a = Math.floor(a / 256);
    }
    if (out[out.length - 1] & 0x80) out.push(v < 0 ? 0x80 : 0);
    else if (v < 0) out[out.length - 1] |= 0x80;
    return Uint8Array.from(out);
}
export function num(v) {
    if (v === 0) return Uint8Array.of(OP.OP_0);
    if (v >= 1 && v <= 16) return Uint8Array.of(OP.OP_1 + v - 1);
    return push(encodeNum(v));
}
export function* parse(script) {
    let i = 0;
    while(i < script.length){
        const o = script[i];
        let j = i + 1;
        if (o >= 1 && o <= 0x4b) j += o;
        else if (o === OP.OP_PUSHDATA1) j += 1 + script[i + 1];
        else if (o === OP.OP_PUSHDATA2) j += 2 + (script[i + 1] | script[i + 2] << 8);
        else if (o === 0x4e) j += 4 + new DataView(script.buffer, script.byteOffset + i + 1, 4).getUint32(0, true);
        if (j > script.length) throw new Error('a push runs past the end of the script');
        yield [
            o,
            script.subarray(i, j)
        ];
        i = j;
    }
}
export function separatorsAfter(script) {
    const out = [];
    let at = 0;
    for (const [o, item] of parse(script)){
        at += item.length;
        if (o === OP.OP_CODESEPARATOR) out.push(at);
    }
    return out;
}
export function countOps(script) {
    let n = 0, last = null;
    for (const [o] of parse(script)){
        if (o > 0x60) n += 1;
        if (o === OP.OP_CHECKMULTISIG || o === OP.OP_CHECKMULTISIGVERIFY) n += last ?? 20;
        last = o >= 0x51 && o <= 0x60 ? o - 0x50 : null;
    }
    return n;
}
