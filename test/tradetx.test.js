import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as bitcoin from 'bitcoinjs-lib';
import ecc from '@bitcoinerlab/secp256k1';
import { PinLock, LEVELS, search, jsFilter, Tx, hex } from '@qord/vault-core';
import { buildTrade, toPsbt, checkSkeleton, checkBuyerSigned, finalTx, scriptType } from '../src/tradetx.js';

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
