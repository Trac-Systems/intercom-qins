// Listing proofs: that a P2WSH vault address ends in `push(pub) OP_CHECKSIG` without revealing the script, and that the
// announcer holds that key. The proof is the SHA-256 state after the first `len` bytes of the witness script (len a
// multiple of 64) plus the remaining bytes; finishing the hash must give the address's witness program. Forging a
// proof for someone else's address needs a SHA-256 preimage.
import { sha256 } from '@noble/hashes/sha2';
import { secp256k1 } from '@noble/curves/secp256k1';
import { bech32 } from '@scure/base';
import { K256, IV } from './search.js';
import { concat, equal, fromHex, hex, bigToBytes } from './bytes.js';

const ror = (x, n) => (x >>> n) | (x << (32 - n));
function compress(st, block) {
  const w = new Uint32Array(64);
  const dv = new DataView(block.buffer, block.byteOffset, 64);
  for (let i = 0; i < 16; i++) w[i] = dv.getUint32(4 * i, false);
  for (let i = 16; i < 64; i++) {
    const a = w[i - 15], b = w[i - 2];
    w[i] = (w[i - 16] + (ror(a, 7) ^ ror(a, 18) ^ (a >>> 3)) + w[i - 7] + (ror(b, 17) ^ ror(b, 19) ^ (b >>> 10))) >>> 0;
  }
  let [a, b, c, d, e, f, g, h] = st;
  for (let i = 0; i < 64; i++) {
    const t1 = (h + (ror(e, 6) ^ ror(e, 11) ^ ror(e, 25)) + ((e & f) ^ (~e & g)) + K256[i] + w[i]) >>> 0;
    const t2 = ((ror(a, 2) ^ ror(a, 13) ^ ror(a, 22)) + ((a & b) ^ (a & c) ^ (b & c))) >>> 0;
    h = g; g = f; f = e; e = (d + t1) >>> 0; d = c; c = b; b = a; a = (t1 + t2) >>> 0;
  }
  return Uint32Array.of(a, b, c, d, e, f, g, h).map((x, i) => (x + st[i]) >>> 0);
}
const words = st => { const out = new Uint8Array(32); const dv = new DataView(out.buffer); st.forEach((x, i) => dv.setUint32(4 * i, x, false)); return out; };
const state = b => { const dv = new DataView(b.buffer, b.byteOffset, 32); return Uint32Array.from({ length: 8 }, (_, i) => dv.getUint32(4 * i, false)); };

/** SHA-256 of a message whose first `len` bytes left the state `mid`, finished over `tail`. */
export function finishSha256(mid, len, tail) {
  if (len % 64) throw new Error('len must be a multiple of 64');
  const total = len + tail.length;
  const padLen = (tail.length + 9 + 63) & ~63;
  const pad = new Uint8Array(padLen);
  pad.set(tail); pad[tail.length] = 0x80;
  new DataView(pad.buffer).setBigUint64(padLen - 8, BigInt(total) * 8n, false);
  let st = state(mid);
  for (let off = 0; off < padLen; off += 64) st = compress(st, pad.subarray(off, off + 64));
  return words(st);
}

/** {mid, len, tail} (hex) for a witness script whose last 35 bytes are `21 <pub> ac`. */
export function listingProof(script) {
  const len = Math.floor((script.length - 35) / 64) * 64;
  let st = IV.slice();
  for (let off = 0; off < len; off += 64) st = compress(st, script.subarray(off, off + 64));
  return { mid: hex(words(st)), len, tail: hex(script.subarray(len)) };
}

/** The vault's ordinary public key (33 bytes) when the proof matches the P2WSH address, else null. */
export function verifyListingProof(proof, address) {
  try {
    if (!proof || typeof proof.mid !== 'string' || typeof proof.tail !== 'string' || !Number.isSafeInteger(proof.len) ||
      proof.len < 0 || proof.len % 64 || proof.mid.length !== 64 || proof.tail.length > 2 * 200) return null;
    const { prefix, words: w } = bech32.decode(address, 120);
    if (!['bc', 'tb', 'bcrt'].includes(prefix) || w[0] !== 0) return null;
    const program = Uint8Array.from(bech32.fromWords(w.slice(1)));
    if (program.length !== 32) return null;
    const tail = fromHex(proof.tail);
    if (tail.length < 35 || tail[tail.length - 35] !== 0x21 || tail[tail.length - 1] !== 0xac) return null;
    if (!equal(finishSha256(fromHex(proof.mid), proof.len, tail), program)) return null;
    return tail.subarray(tail.length - 34, tail.length - 1);
  } catch { return null; }
}

/** Canonical JSON: keys sorted at every level, no spaces. */
export function canonical(value) {
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  if (value && typeof value === 'object') {
    return '{' + Object.keys(value).filter(k => value[k] !== undefined).sort().map(k => JSON.stringify(k) + ':' + canonical(value[k])).join(',') + '}';
  }
  return JSON.stringify(value);
}

const listingDigest = message => {
  const { lockSig, ...rest } = message;
  return sha256(new TextEncoder().encode('qord/list/v1\n' + canonical(rest)));
};

/** DER signature (hex) by the vault's ordinary key over a listing message. */
export function signListing(lock, message) {
  const sig = secp256k1.sign(listingDigest(message), bigToBytes(lock.key, 32), { lowS: true });
  return hex(sig.toDERRawBytes());
}

export function verifyListingSig(pub, message) {
  try {
    if (typeof message.lockSig !== 'string') return false;
    return secp256k1.verify(fromHex(message.lockSig), listingDigest(message), pub, { lowS: true, format: 'der' });
  } catch { return false; }
}

export { concat };
