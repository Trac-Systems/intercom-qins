import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as bitcoin from 'bitcoinjs-lib';
import ecc from '@bitcoinerlab/secp256k1';
import { PinLock, LEVELS, search, jsFilter, Tx, hex } from '@qins/vault-core';
import { buildTrade, toPsbt, checkSkeleton, checkBuyerSigned, finalTx, scriptType, MIN_KEEP } from '../src/tradetx.js';
import { validList } from '../src/book.js';

const net = 'test', network = bitcoin.networks.testnet;
const priv = n => Buffer.from(n.toString(16).padStart(64, '0'), 'hex');
function signer(d) {
  const publicKey = Buffer.from(ecc.pointFromScalar(d, true));
  return { publicKey, sign: h => Buffer.from(ecc.sign(h, d)), signSchnorr: h => Buffer.from(ecc.signSchnorr(h, d)) };
}
const toX = p => p.subarray(1, 33);

for (const kind of ['p2wpkh', 'p2tr']) {
  test(`full trade round trip with a ${kind} buyer`, async () => {
    const lock = PinLock.generate(LEVELS[80][0].map(() => 59), 79, 4);   // short test lengths: fast search
    const d = priv(0x1234 + (kind === 'p2tr' ? 1 : 0));
    const s = signer(d);
    let pay, tweaked;
    if (kind === 'p2wpkh') pay = bitcoin.payments.p2wpkh({ pubkey: s.publicKey, network });
    else { pay = bitcoin.payments.p2tr({ internalPubkey: toX(s.publicKey), network }); tweaked = s; }
    const coins = [{ txid: 'aa'.repeat(32), vout: 1, value: 300000, script: pay.output.toString('hex') }];
    const payout = bitcoin.payments.p2wpkh({ pubkey: signer(priv(99)).publicKey, network }).address;
    const feeAddress = bitcoin.payments.p2wpkh({ pubkey: signer(priv(98)).publicKey, network }).address;
    const to = lock.address('test');
    const listing = { outpoint: 'bb'.repeat(32) + ':0', value: 10000, keep: 546, payout, price: 100000 };
    const take = { coins, to, change: pay.address, feerate: 3, reserve: 15000 };
    const built = buildTrade({ net, vault: { txid: 'bb'.repeat(32), vout: 0, value: 10000, witnessBytes: lock.witnessWeight() },
      coins, to, payout, price: 100000, feeBps: 150, feeAddress, change: pay.address, feerate: 3, keep: 546, reserve: 15000 });
    // item + the buyer's reserve; the seller's payout gets the price + the coin's sats beyond the item
    assert.equal(Number(built.tx.outputs[0].value), 546 + 15000);
    assert.equal(Number(built.tx.outputs[1].value), 100000 + 10000 - 546);
    assert.equal(built.fee, 1500);
    const { tx } = built;
    tx.inputs[0].sequence = 0x80000001;
    const { sol } = await search(lock, tx, 0, 10000n, jsFilter, { launch: 4096 });
    const psbtB64 = toPsbt(tx, { net, vaultScript: lock.outputScript(), vaultValue: 10000, coins });
    const checked = checkSkeleton(psbtB64, { net, take, listing, feeAddress, feeBps: 150 });
    assert.equal(checked.fee, 1500);
    assert.throws(() => checkSkeleton(psbtB64, { net, take: { ...take, reserve: 0 }, listing, feeAddress, feeBps: 150 }), /output 0 differs/);
    assert.ok(checked.networkFee > 0);
    // buyer signs input 1 like TAP Wallet does (sign + finalize own inputs only)
    const psbt = bitcoin.Psbt.fromBase64(psbtB64, { network });
    if (kind === 'p2tr') {
      psbt.updateInput(1, { tapInternalKey: toX(s.publicKey) });
      const dd = ecc.pointFromScalar(d, true)[0] === 3 ? ecc.privateNegate(d) : d;
      const tweakedKey = Buffer.from(ecc.privateAdd(dd, bitcoin.crypto.taggedHash('TapTweak', toX(s.publicKey))));
      psbt.signInput(1, signer(tweakedKey));
    } else psbt.signInput(1, s);
    psbt.finalizeInput(1);
    // tampering is refused
    const other = Tx.parse(tx.serialize(false)); other.locktime = tx.locktime + 1;
    assert.throws(() => checkBuyerSigned(psbt.toBase64(), other, { net }), /not the offered/);
    const buyer = checkBuyerSigned(psbt.toBase64(), tx, { net });
    const w = lock.witness(tx, 0, 10000n, sol);
    const raw = finalTx(tx, w, buyer);
    const parsed = Tx.parse(Buffer.from(raw, 'hex'));
    assert.equal(parsed.txid(), tx.txid());
    assert.deepEqual(lock.tryTx(parsed, 0, 10000n), sol);
    assert.equal(scriptType(coins[0].script), kind);
  });
}

test('items on 330-sat postage (the usual ordinal and DMT postage) can be listed and traded', () => {
  const network = bitcoin.networks.testnet;
  const lock = PinLock.generate(LEVELS[80][0].map(() => 59), 79, 4);
  const pay = bitcoin.payments.p2wpkh({ pubkey: Buffer.from(ecc.pointFromScalar(Buffer.alloc(32, 3), true)), network });
  const payout = bitcoin.payments.p2wpkh({ pubkey: Buffer.from(ecc.pointFromScalar(Buffer.alloc(32, 4), true)), network }).address;
  const coins = [{ txid: 'aa'.repeat(32), vout: 1, value: 300000, script: pay.output.toString('hex') }];
  const vault = { txid: 'bb'.repeat(32), vout: 0, value: 330, witnessBytes: lock.witnessWeight() };
  const base = { net: 'test', vault, coins, payout, price: 100000, feeBps: 150, feeAddress: payout, change: pay.address, feerate: 3, keep: 330 };
  // To a vault address (P2WSH): 330 alone is enough; with the fee reserve the item carries 330 + 15,000.
  assert.equal(Number(buildTrade({ ...base, to: lock.address('test'), reserve: 0 }).tx.outputs[0].value), 330);
  assert.equal(Number(buildTrade({ ...base, to: lock.address('test'), reserve: 15000 }).tx.outputs[0].value), 15330);
  // A legacy address needs 546: refused without a reserve instead of building a non-standard output.
  const legacy = bitcoin.payments.p2pkh({ pubkey: Buffer.from(ecc.pointFromScalar(Buffer.alloc(32, 5), true)), network }).address;
  assert.throws(() => buildTrade({ ...base, to: legacy, reserve: 0 }), { code: 'invalid_argument' });
  assert.throws(() => buildTrade({ ...base, to: lock.address('test'), keep: MIN_KEEP - 1, reserve: 0 }), { code: 'invalid_argument' });
  // The listing message with keep 330 passes the book check (it failed before, so no app ever showed it).
  const m = { t: 'list', v: 1, net: 'test', outpoint: 'bb'.repeat(32) + ':0', value: 330, keep: 330, address: lock.address('test'), price: 100000,
    payout, items: [{ id: 'cc'.repeat(32) + 'i0', n: 5 }], collection: 'dmt-gibnat', proof: {}, lockSig: 'ab', ts: 1, seq: 1 };
  m.id = createHashId(m.outpoint);
  assert.equal(validList(m, 'test'), true);
  assert.equal(validList({ ...m, keep: 329 }, 'test'), false);
});

import { listingId as createHashId } from '../src/book.js';
