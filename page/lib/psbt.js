// PSBT helpers: base64 <-> hex and the input count of the global unsigned tx (enough to tell TAP Wallet which
// inputs are the buyer's: input 0 is always the seller's vault, inputs 1..n the buyer's coins; PROTOCOL.md step 3).

export function b64ToHex(b64) {
  const bin = atob(b64.replace(/-/g, '+').replace(/_/g, '/'));
  let out = '';
  for (let i = 0; i < bin.length; i++) out += bin.charCodeAt(i).toString(16).padStart(2, '0');
  return out;
}

export function hexToB64(hex) {
  let bin = '';
  for (let i = 0; i < hex.length; i += 2) bin += String.fromCharCode(parseInt(hex.slice(i, i + 2), 16));
  return btoa(bin);
}

function bytes(hex) {
  const b = new Uint8Array(hex.length / 2);
  for (let i = 0; i < b.length; i++) b[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return b;
}

function varint(b, o) {
  const f = b[o];
  if (f < 0xfd) return [f, 1];
  if (f === 0xfd) return [b[o + 1] | (b[o + 2] << 8), 3];
  if (f === 0xfe) return [(b[o + 1] | (b[o + 2] << 8) | (b[o + 3] << 16)) + b[o + 4] * 2 ** 24, 5];
  throw new Error('varint too large');
}

// Number of inputs of the PSBT's unsigned transaction (global key 0x00).
export function inputCount(hex) {
  const b = bytes(hex);
  if (b[0] !== 0x70 || b[1] !== 0x73 || b[2] !== 0x62 || b[3] !== 0x74 || b[4] !== 0xff) throw new Error('not a PSBT');
  let o = 5;
  while (o < b.length) {
    const [klen, kn] = varint(b, o); o += kn;
    if (klen === 0) break;
    const ktype = b[o]; o += klen;
    const [vlen, vn] = varint(b, o); o += vn;
    if (ktype === 0x00) {
      const [n] = varint(b, o + 4); // after tx version (unsigned tx has no segwit marker)
      return n;
    }
    o += vlen;
  }
  throw new Error('PSBT without unsigned tx');
}

// TAP Wallet signPsbt options (background/internal/controller.ts + provider.formatOptionsInputForSignings):
// {autoFinalized, inputForSigns:[{index, address?|publicKey?, sighashTypes?}]}. Without inputForSigns the wallet signs
// every input that pays its own address, which would be the same set here; we name them explicitly anyway.
export function buyerSignOptions(psbtHex, payer) {
  const n = inputCount(psbtHex);
  const inputForSigns = [];
  // A vault pay coin is signed by its address (its public key stays unseen until spent).
  for (let i = 1; i < n; i++) inputForSigns.push(payer.publicKey ? { index: i, publicKey: payer.publicKey } : { index: i, address: payer.address });
  return { autoFinalized: true, inputForSigns };
}
