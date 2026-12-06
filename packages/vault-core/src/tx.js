import { sha256 } from '@noble/hashes/sha2';
import { bech32 } from '@scure/base';
import { concat, fromHex, hex, i32le, u32le, u64le, varint, bytesToBig } from './bytes.js';
import { sha256d } from './script.js';
export const ALL = 0x01;
export const SEQ_NO_RELATIVE = 0x80000000;
export const SEQ_NO_RBF = 0xfffffffe;
export const SEQ_FINAL = 0xffffffff;
export class Tx {
    version = 2;
    locktime = 0;
    inputs = [];
    outputs = [];
    addInput(txid, vout, sequence = 0xffffffff) {
        this.inputs.push({
            txid,
            vout,
            sequence,
            witness: []
        });
        return this;
    }
    addOutput(value, script) {
        this.outputs.push({
            value,
            script
        });
        return this;
    }
    static outpoint(i) {
        return concat(fromHex(i.txid).reverse(), u32le(i.vout));
    }
    outputsBytes() {
        return concat(...this.outputs.map((o)=>concat(u64le(o.value), varint(o.script.length), o.script)));
    }
    serialize(witness = true) {
        const wit = witness && this.inputs.some((i)=>i.witness.length);
        const parts = [
            i32le(this.version)
        ];
        if (wit) parts.push(Uint8Array.of(0, 1));
        parts.push(varint(this.inputs.length));
        for (const i of this.inputs)parts.push(Tx.outpoint(i), Uint8Array.of(0), u32le(i.sequence));
        parts.push(varint(this.outputs.length), this.outputsBytes());
        if (wit) for (const i of this.inputs)parts.push(varint(i.witness.length), ...i.witness.map((x)=>concat(varint(x.length), x)));
        parts.push(u32le(this.locktime));
        return concat(...parts);
    }
    txid() {
        return hex(sha256d(this.serialize(false)).reverse());
    }
    weight() {
        return 3 * this.serialize(false).length + this.serialize(true).length;
    }
    vsize() {
        return Math.ceil(this.weight() / 4);
    }
    bip143Preimage(index, scriptCode, amount) {
        const i = this.inputs[index];
        const prevouts = sha256d(concat(...this.inputs.map(Tx.outpoint)));
        const sequences = sha256d(concat(...this.inputs.map((x)=>u32le(x.sequence))));
        const outs = sha256d(this.outputsBytes());
        return concat(i32le(this.version), prevouts, sequences, Tx.outpoint(i), varint(scriptCode.length), scriptCode, u64le(amount), u32le(i.sequence), outs, u32le(this.locktime), u32le(ALL));
    }
    bip143Digest(index, scriptCode, amount) {
        return bytesToBig(sha256d(this.bip143Preimage(index, scriptCode, amount)));
    }
    static parse(raw) {
        const dv = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
        let i = 0;
        const rd = ()=>{
            const v = raw[i];
            if (v < 0xfd) {
                i += 1;
                return v;
            }
            if (v === 0xfd) {
                i += 3;
                return dv.getUint16(i - 2, true);
            }
            i += 5;
            return dv.getUint32(i - 4, true);
        };
        const tx = new Tx();
        tx.version = dv.getInt32(0, true);
        i = 4;
        const seg = raw[4] === 0 && raw[5] === 1;
        if (seg) i = 6;
        const nin = rd();
        for(let k = 0; k < nin; k++){
            const txid = hex(raw.slice(i, i + 32).reverse());
            const vout = dv.getUint32(i + 32, true);
            i += 36;
            const ls = rd();
            i += ls;
            tx.inputs.push({
                txid,
                vout,
                sequence: dv.getUint32(i, true),
                witness: []
            });
            i += 4;
        }
        const nout = rd();
        for(let k = 0; k < nout; k++){
            const value = dv.getBigUint64(i, true);
            i += 8;
            const ls = rd();
            tx.outputs.push({
                value,
                script: raw.slice(i, i + ls)
            });
            i += ls;
        }
        if (seg) for (const inp of tx.inputs){
            const n = rd();
            for(let k = 0; k < n; k++){
                const ls = rd();
                inp.witness.push(raw.slice(i, i + ls));
                i += ls;
            }
        }
        tx.locktime = dv.getUint32(i, true);
        if (i + 4 !== raw.length) throw new Error('trailing bytes after the transaction');
        return tx;
    }
}
const HRP = {
    main: 'bc',
    test: 'tb',
    regtest: 'bcrt'
};
export const p2wshScript = (witnessScript)=>concat(Uint8Array.of(0, 32), sha256(witnessScript));
export const p2wshAddress = (network, witnessScript)=>bech32.encode(HRP[network], [
        0,
        ...bech32.toWords(sha256(witnessScript))
    ]);
