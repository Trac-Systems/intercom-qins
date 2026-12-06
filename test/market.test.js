import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import * as bitcoin from 'bitcoinjs-lib';
import ecc from '@bitcoinerlab/secp256k1';
import { MemoryTransport, createMemoryHub, keyFromSeed } from '@gator/net';
import { PinLock, LEVELS } from '@qord/vault-core';
import { Market } from '../src/market.js';
import { fakeChain, fakeCollections, memStats } from './helpers/fake-chain.js';

const testLock = () => PinLock.generate(LEVELS[80][0].map(() => 59), 79, 4);
const until = async (check, what, ms = 20_000) => { const end = Date.now() + ms; while (!(await check())) { if (Date.now() > end) assert.fail('timed out: ' + what); await delay(25); } };

function node(hub, chain, root, name) {
  const dataDir = mkdtempSync(join(tmpdir(), 'qord-' + name + '-'));
  const wallet = keyFromSeed(randomBytes(32).toString('hex'));
  const transport = new MemoryTransport({ hub, wallet, skipPow: true, rootKey: root });
  const stats = memStats();
  const market = new Market({ dataDir, net: 'test', transport, wallet, chain, collections: fakeCollections(), stats, rootKey: root, threads: 2, lockFactory: testLock });
  return { dataDir, market, transport, stats };
}

test('a full trade between two apps over a memory swarm', { timeout: 90_000 }, async () => {
  const hub = createMemoryHub(), chain = fakeChain('test');
  const root = keyFromSeed(randomBytes(32).toString('hex')).publicKey.toString('hex');
  const S = node(hub, chain, root, 's'), B = node(hub, chain, root, 'b');
  try {
    await S.market.start(); await B.market.start();
    // Seller moves an item in and lists it.
    const { vaultId, address } = S.market.vaults.create();
    chain.fund(address, 10_000, ['ab'.repeat(32) + 'i0']);
    await S.market.vaults.refresh();
    assert.equal(S.market.vaults.row(vaultId).state, 'ready');
    const payout = bitcoin.payments.p2wpkh({ pubkey: Buffer.from(ecc.pointFromScalar(Buffer.alloc(32, 7), true)), network: bitcoin.networks.testnet }).address;
    const { listing } = await S.market.list({ vaultId, price: 100_000, payout });
    // The buyer's book sees it once the heartbeat arrives.
    await until(() => B.market.book.get(listing.id)?.verified === true, 'listing verified');
    S.transport.send('qord/v1/book/test', { t: 'hb', v: 1, net: 'test', ids: [listing.id], busy: [], queue: 0, ts: Date.now() });
    await until(() => B.market.book.get(listing.id)?.online, 'seller online');
    // Buyer pays from a P2WPKH key (signs like TAP Wallet).
    const d = Buffer.alloc(32, 9), pub = Buffer.from(ecc.pointFromScalar(d, true));
    const pay = bitcoin.payments.p2wpkh({ pubkey: pub, network: bitcoin.networks.testnet });
    chain.fund(pay.address, 400_000);
    const q = await B.market.quote({ listingIds: [listing.id], payer: { address: pay.address } });
    assert.equal(q.fee, 1500); assert.ok(q.coinsOk);
    const { trade } = await B.market.buy({ listingId: listing.id, payer: { address: pay.address, publicKey: pub.toString('hex') }, to: 'market' });
    await until(() => B.market.buyer.get(trade.tid).state === 'sign', 'psbt to sign', 60_000);
    const view = B.market.buyer.view(B.market.buyer.get(trade.tid));
    const psbt = bitcoin.Psbt.fromBase64(view.psbt, { network: bitcoin.networks.testnet });
    psbt.signInput(1, { publicKey: pub, sign: h => Buffer.from(ecc.sign(h, d)) });
    psbt.finalizeInput(1);
    B.market.buyer.signed(trade.tid, psbt.toHex());
    await until(() => B.market.buyer.get(trade.tid).state === 'broadcast', 'broadcast', 30_000);
    const txid = B.market.buyer.get(trade.tid).txid;
    const t = await chain.tx(txid);
    assert.ok(t.vout.some(o => o.scriptpubkey_address === payout && o.value === 100_000), 'seller paid');
    assert.ok(t.vout.some(o => o.value === 1500), 'market fee paid');
    const itemCoin = chain.coins.get(`${txid}:0`);
    assert.deepEqual(itemCoin.ids, ['ab'.repeat(32) + 'i0']);
    assert.ok(B.market.vaults.byAddress(itemCoin.address), 'item landed in a fresh vault of the buyer app');
    assert.equal(S.market.vaults.row(vaultId).state, 'spent');
    await until(() => B.stats.sales.length === 1, 'buyer saw the sale');
  } finally {
    await S.market.close(); await B.market.close();
    await S.transport.close?.(); await B.transport.close?.();
    rmSync(S.dataDir, { recursive: true, force: true }); rmSync(B.dataDir, { recursive: true, force: true });
  }
});
