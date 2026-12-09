// Trade transactions: building the seller's transaction (PROTOCOL.md "Trade" step 3), sizes and fees, the PSBT the
// buyer signs, checking a PSBT against the buyer's own take, checking the buyer's signatures, and adding the vault
// witness. bitcoinjs-lib handles PSBTs and signature checks; vault-core handles the vault input.
import * as bitcoin from 'bitcoinjs-lib';
import ecc from '@bitcoinerlab/secp256k1';
import { Tx, fromHex, hex } from '@qins/vault-core';

bitcoin.initEccLib(ecc);

export const DUST = 546;
// Item postage (`keep`) can be as small as 330 sats: the usual postage of ordinals and DMT items (taproot dust).
// 546 here made every such item unlistable (the listing failed our own check and every other app's).
export const MIN_KEEP = 330;
/** Smallest standard output for a script (Bitcoin Core dust at 3 sat/vB). */
export function dustFor(script) {
  switch (scriptType(script)) {
    case 'p2wpkh': return 294;
    case 'p2tr': case 'p2wsh': return 330;
    case 'p2sh': return 540;
    default: return DUST;
  }
}
export const MAX_RESERVE = 1_000_000;
export const BUYER_SEQUENCE = 0xfffffffd;

export const networkOf = net => (net === 'main' ? bitcoin.networks.bitcoin : net === 'regtest' ? bitcoin.networks.regtest : bitcoin.networks.testnet);

/** 'p2tr' | 'p2wpkh' | 'p2sh' | 'p2wsh' | 'p2pkh' | null for a scriptPubKey (hex or bytes). */
export function scriptType(script) {
  const s = typeof script === 'string' ? fromHex(script) : script;
  if (s.length === 34 && s[0] === 0x51 && s[1] === 0x20) return 'p2tr';
  if (s.length === 22 && s[0] === 0x00 && s[1] === 0x14) return 'p2wpkh';
  if (s.length === 34 && s[0] === 0x00 && s[1] === 0x20) return 'p2wsh';
  if (s.length === 23 && s[0] === 0xa9 && s[1] === 0x14 && s[22] === 0x87) return 'p2sh';
  if (s.length === 25 && s[0] === 0x76 && s[1] === 0xa9) return 'p2pkh';
  return null;
}

/** Weight units of a buyer input at its longest (base 41 bytes x4 + witness). */
export function buyerInputWeight(script) {
  switch (scriptType(script)) {
    case 'p2tr': return 164 + 1 + 1 + 65;            // one Schnorr signature (with a sighash byte at most)
    case 'p2wpkh': return 164 + 1 + 1 + 73 + 1 + 33;
    case 'p2sh': return (41 + 23) * 4 + 1 + 1 + 73 + 1 + 33;   // P2SH-P2WPKH
    default: throw Object.assign(new Error('unsupported coin type'), { code: 'bad_coins' });
  }
}

export const outputWeight = script => 4 * (8 + 1 + script.length);

/** Script of an address of the network (throws on a bad or foreign address). */
export function addressScript(address, net) {
  try { return new Uint8Array(bitcoin.address.toOutputScript(address, networkOf(net))); }
  catch { throw Object.assign(new Error('invalid address for this network'), { code: 'invalid_argument' }); }
}

export const feeFor = (price, feeBps) => Math.floor(price * feeBps / 10000);

/**
 * The trade transaction (unsigned, locktime/sequence not yet ground) and its amounts.
 * vault: {txid, vout, value, witnessBytes} (witnessBytes = lock.witnessWeight()); coins: [{txid, vout, value, script}].
 */
export function buildTrade({ net, vault, coins, to, payout, price, feeBps, feeAddress, change, feerate, keep, reserve = 0 }) {
  if (!Number.isSafeInteger(price) || price < DUST) throw Object.assign(new Error('price below dust'), { code: 'invalid_argument' });
  if (!(feerate >= 1 && feerate <= 2000)) throw Object.assign(new Error('fee rate out of range'), { code: 'invalid_argument' });
  if (!coins.length || coins.length > 20) throw Object.assign(new Error('1 to 20 coins'), { code: 'bad_coins' });
  if (!Number.isSafeInteger(keep) || keep < MIN_KEEP || keep > vault.value) throw Object.assign(new Error('bad item postage'), { code: 'invalid_argument' });
  if (!Number.isSafeInteger(reserve) || reserve < 0 || reserve > MAX_RESERVE) throw Object.assign(new Error('bad fee reserve'), { code: 'invalid_argument' });
  const fee = feeFor(price, feeBps);
  // The item output: the item's own sats (`keep`) plus the fee reserve the buyer adds for later moves. The seller's
  // payout: the price plus whatever the vault coin carried beyond the item's sats (its own reserve).
  const toScript = addressScript(to, net);
  if (keep + reserve < dustFor(toScript)) throw Object.assign(new Error('the item output would be below dust for that address: add a fee reserve'), { code: 'invalid_argument' });
  const outs = [
    { script: toScript, value: keep + reserve },
    { script: addressScript(payout, net), value: price + vault.value - keep },
  ];
  if (fee >= DUST) outs.push({ script: addressScript(feeAddress, net), value: fee });
  const changeScript = addressScript(change, net);
  let weight = 4 * 10 + 2 + 164 + vault.witnessBytes;
  for (const c of coins) weight += buyerInputWeight(c.script);
  for (const o of outs) weight += outputWeight(o.script);
  const withChange = weight + outputWeight(changeScript);
  const paid = coins.reduce((a, c) => a + c.value, 0);
  const due = price + (fee >= DUST ? fee : 0) + reserve;
  let networkFee = Math.ceil(feerate * withChange / 4);
  let rest = paid - due - networkFee;
  if (rest >= DUST) outs.push({ script: changeScript, value: rest });
  else { networkFee = paid - due; rest = 0; if (networkFee < Math.ceil(feerate * weight / 4)) throw Object.assign(new Error('coins do not cover price, fee and network fee'), { code: 'bad_coins' }); }
  const tx = new Tx();
  tx.addInput(vault.txid, vault.vout, 0);
  for (const c of coins) tx.addInput(c.txid, c.vout, BUYER_SEQUENCE);
  for (const o of outs) tx.addOutput(BigInt(o.value), o.script);
  return { tx, fee: fee >= DUST ? fee : 0, networkFee, change: rest, vsize: Math.ceil(withChange / 4) };
}

/** Cost of buying at a price with a fee rate, for quotes (coins of one type). */
export function quoteCost({ price, feeBps, feerate, coinScript, coinCount = 1, witnessBytes = 2400 }) {
  const fee = feeFor(price, feeBps);
  const weight = 4 * 10 + 2 + 164 + witnessBytes + coinCount * buyerInputWeight(coinScript) + 4 * (8 + 1 + 34) * 4;
  return { price, fee: fee >= DUST ? fee : 0, networkFee: Math.ceil(feerate * weight / 4) };
}

/** PSBT (base64) of a ground trade: witnessUtxo everywhere, nothing signed. */
export function toPsbt(tx, { net, vaultScript, vaultValue, coins }) {
  const psbt = new bitcoin.Psbt({ network: networkOf(net) });
  psbt.setVersion(tx.version);
  psbt.setLocktime(tx.locktime);
  tx.inputs.forEach((input, i) => {
    const prev = i === 0 ? { script: vaultScript, value: vaultValue } : { script: fromHex(coins[i - 1].script), value: coins[i - 1].value };
    psbt.addInput({ hash: input.txid, index: input.vout, sequence: input.sequence,
      witnessUtxo: { script: Buffer.from(prev.script), value: prev.value } });
  });
  for (const o of tx.outputs) psbt.addOutput({ script: Buffer.from(o.script), value: Number(o.value) });
  return psbt.toBase64();
}

const sameTx = (psbt, tx) => {
  const u = psbt.txInputs, o = psbt.txOutputs;
  return psbt.version === tx.version && psbt.locktime === tx.locktime && u.length === tx.inputs.length && o.length === tx.outputs.length &&
    u.every((x, i) => Buffer.from(x.hash).reverse().toString('hex') === tx.inputs[i].txid && x.index === tx.inputs[i].vout && x.sequence === tx.inputs[i].sequence) &&
    o.every((x, i) => Buffer.from(x.script).toString('hex') === hex(tx.outputs[i].script) && BigInt(x.value) === tx.outputs[i].value);
};

/**
 * Buyer side: the PSBT matches what the buyer asked for. Returns {fee, networkFee, change} or throws with a reason.
 * take: the buyer's own take; listing: {outpoint, value, payout, price}.
 */
export function checkSkeleton(psbtB64, { net, take, listing, feeAddress, feeBps }) {
  const psbt = bitcoin.Psbt.fromBase64(psbtB64, { network: networkOf(net) });
  const fail = m => { throw Object.assign(new Error(m), { code: 'bad_psbt' }); };
  const ins = psbt.txInputs, outs = psbt.txOutputs;
  const [vtxid, vvout] = listing.outpoint.split(':');
  if (psbt.version !== 2) fail('version');
  if (!ins.length || Buffer.from(ins[0].hash).reverse().toString('hex') !== vtxid || ins[0].index !== Number(vvout)) fail('input 0 is not the listed item');
  if (psbt.locktime < 500_000_000 && psbt.locktime !== 0) fail('locktime');
  if (ins.length !== take.coins.length + 1) fail('unexpected inputs');
  take.coins.forEach((c, i) => {
    const x = ins[i + 1];
    if (Buffer.from(x.hash).reverse().toString('hex') !== c.txid || x.index !== c.vout) fail('coins changed');
    const w = psbt.data.inputs[i + 1].witnessUtxo;
    if (!w || w.value !== c.value || w.script.toString('hex') !== c.script) fail('coin data changed');
    if (psbt.data.inputs[i + 1].partialSig?.length || psbt.data.inputs[i + 1].tapKeySig || psbt.data.inputs[i + 1].finalScriptWitness) fail('coin already signed');
  });
  const w0 = psbt.data.inputs[0].witnessUtxo;
  if (!w0 || w0.value !== listing.value) fail('item value');
  const reserve = take.reserve ?? 0;
  const want = [[take.to, listing.keep + reserve], [listing.payout, listing.price + listing.value - listing.keep]];
  const fee = feeFor(listing.price, feeBps);
  if (fee >= DUST) want.push([feeAddress, fee]);
  if (outs.length !== want.length && outs.length !== want.length + 1) fail('unexpected outputs');
  want.forEach(([addr, value], i) => {
    if (Buffer.from(outs[i].script).toString('hex') !== hex(addressScript(addr, net)) || outs[i].value !== value) fail(`output ${i} differs`);
  });
  let change = 0;
  if (outs.length === want.length + 1) {
    const c = outs[want.length];
    if (Buffer.from(c.script).toString('hex') !== hex(addressScript(take.change, net))) fail('change address');
    change = c.value;
  }
  const paid = take.coins.reduce((a, c) => a + c.value, 0);
  const networkFee = paid + listing.value - outs.reduce((a, o) => a + o.value, 0);
  const maxFee = Math.ceil(take.feerate * 1.25 * (4 * 10 + 2 + 164 + 4000 + take.coins.reduce((a, c) => a + buyerInputWeight(c.script), 0) + outs.reduce((a, o) => a + outputWeight(o.script), 0)) / 4) + DUST;
  if (networkFee < 0 || networkFee > maxFee) fail('network fee too high');
  return { fee: fee >= DUST ? fee : 0, networkFee, change, txid: bitcoin.Transaction.fromBuffer(psbt.data.getTransaction()).getId() };
}

/** Seller side: the buyer's signed PSBT is the ground transaction with every buyer input finalized and valid. */
export function checkBuyerSigned(psbtB64, tx, { net }) {
  const psbt = bitcoin.Psbt.fromBase64(psbtB64, { network: networkOf(net) });
  const fail = m => { throw Object.assign(new Error(m), { code: 'bad_signature' }); };
  if (!sameTx(psbt, tx)) fail('the signed transaction is not the offered one');
  // Verify each finalized buyer input by script execution of its witness type.
  const unsigned = bitcoin.Transaction.fromBuffer(Buffer.from(tx.serialize(false)));
  const prevScripts = psbt.data.inputs.map(i => i.witnessUtxo?.script);
  const values = psbt.data.inputs.map(i => i.witnessUtxo?.value);
  if (prevScripts.some(s => !s)) fail('missing coin data');
  const witnesses = [];
  for (let i = 1; i < psbt.data.inputs.length; i++) {
    const inp = psbt.data.inputs[i];
    if (!inp.finalScriptWitness) fail(`input ${i} not signed`);
    const wit = decodeWitness(inp.finalScriptWitness);
    const type = scriptType(prevScripts[i]);
    if (type === 'p2tr') {
      if (wit.length !== 1 || (wit[0].length !== 64 && wit[0].length !== 65)) fail(`input ${i} witness`);
      const sighashType = wit[0].length === 65 ? wit[0][64] : bitcoin.Transaction.SIGHASH_DEFAULT;
      if (![bitcoin.Transaction.SIGHASH_DEFAULT, bitcoin.Transaction.SIGHASH_ALL].includes(sighashType)) fail(`input ${i} sighash`);
      const hash = unsigned.hashForWitnessV1(i, prevScripts, values, sighashType);
      if (!ecc.verifySchnorr(hash, prevScripts[i].subarray(2), wit[0].subarray(0, 64))) fail(`input ${i} signature`);
    } else if (type === 'p2wpkh' || type === 'p2sh') {
      if (wit.length !== 2) fail(`input ${i} witness`);
      const [sig, pub] = wit;
      const hash160 = bitcoin.crypto.hash160(pub);
      if (type === 'p2wpkh' && !hash160.equals(prevScripts[i].subarray(2))) fail(`input ${i} key`);
      if (type === 'p2sh') {
        const redeem = Buffer.concat([Buffer.from([0x00, 0x14]), hash160]);
        if (!bitcoin.crypto.hash160(redeem).equals(prevScripts[i].subarray(2, 22))) fail(`input ${i} key`);
        if (!inp.finalScriptSig || !inp.finalScriptSig.equals(bitcoin.script.compile([redeem]))) fail(`input ${i} redeem script`);
      }
      const { signature, hashType } = bitcoin.script.signature.decode(sig);
      if (hashType !== bitcoin.Transaction.SIGHASH_ALL) fail(`input ${i} sighash`);
      const code = bitcoin.payments.p2pkh({ hash: hash160 }).output;
      const hash = unsigned.hashForWitnessV0(i, code, values[i], hashType);
      if (!ecc.verify(hash, pub, signature)) fail(`input ${i} signature`);
    } else fail(`input ${i} type`);
    witnesses.push({ witness: wit, scriptSig: inp.finalScriptSig ?? null });
  }
  return witnesses;
}

function decodeWitness(buf) {
  let at = 0;
  const rd = () => { const v = buf[at]; if (v < 0xfd) { at += 1; return v; } if (v === 0xfd) { at += 3; return buf.readUInt16LE(at - 2); } at += 5; return buf.readUInt32LE(at - 4); };
  const n = rd(), out = [];
  for (let k = 0; k < n; k++) { const len = rd(); out.push(buf.subarray(at, at + len)); at += len; }
  return out;
}

/** Full transaction hex: vault witness on input 0, the buyer's witnesses (and P2SH scriptSigs) on the rest. */
export function finalTx(tx, vaultWitness, buyer) {
  const t = bitcoin.Transaction.fromBuffer(Buffer.from(tx.serialize(false)));
  t.setWitness(0, vaultWitness.map(x => Buffer.from(x)));
  buyer.forEach((b, i) => {
    t.setWitness(i + 1, b.witness);
    if (b.scriptSig) t.ins[i + 1].script = b.scriptSig;
  });
  return t.toHex();
}
