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
import { callTool } from '../src/tools.js';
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
    assert.ok(t.vout.some(o => o.scriptpubkey_address === payout && o.value === 100_000 + 10_000 - 546), 'seller paid (price + the coin beyond the item)');
    assert.ok(t.vout.some(o => o.value === 1500), 'market fee paid');
    const itemCoin = chain.coins.get(`${txid}:0`);
    assert.deepEqual(itemCoin.ids, ['ab'.repeat(32) + 'i0']);
    assert.ok(B.market.vaults.byAddress(itemCoin.address), 'item landed in a fresh vault of the buyer app');
    assert.equal(itemCoin.value, 546 + 15_000, 'item coin carries the fee reserve');
    assert.equal(S.market.vaults.row(vaultId).state, 'spent');
    await until(() => B.stats.sales.length === 1, 'buyer saw the sale');
    const act = await callTool(B.market, { kind: 'owner' }, 'activity', {});
    assert.equal(act.rows[0].listing.item?.id, 'ab'.repeat(32) + 'i0', 'activity rows describe the sold item');

    // The same payout address is refused for the next listing; without one the app makes a fresh BTC vault.
    const v2 = S.market.vaults.create();
    chain.fund(v2.address, 546, ['cd'.repeat(32) + 'i0']);
    await S.market.vaults.refresh();
    await assert.rejects(S.market.list({ vaultId: v2.vaultId, price: 50_000, payout }), /used for another listing|already holds coins/);
    const l2 = (await S.market.list({ vaultId: v2.vaultId, price: 50_000 })).listing;
    const payVault = S.market.vaults.byAddress(l2.payout);
    assert.equal(payVault.purpose, 'payout');

    // The bought item pays its own move from its reserve: one input, no other key.
    chain.confirmAll();
    const bought = B.market.vaults.byAddress(itemCoin.address);
    await B.market.vaults.refresh();
    const dest = bitcoin.payments.p2wpkh({ pubkey: Buffer.from(ecc.pointFromScalar(Buffer.alloc(32, 5), true)), network: bitcoin.networks.testnet }).address;
    const m1 = await B.market.moveOut({ vaultId: bought.id, to: dest });
    assert.equal(m1.feeFrom, 'reserve');
    const mt = bitcoin.Transaction.fromHex(chain.broadcasts.find(b => b.txid === m1.txid).hex);
    assert.equal(mt.ins.length, 1); assert.equal(mt.outs.length, 1);
    assert.ok(mt.outs[0].value >= 546 && mt.outs[0].value < 546 + 15_000);

    // An item without a reserve needs fuel: refused with a fuel vault address, then paid by a fee coin made from it.
    S.market.delist({ listingId: l2.id });
    await assert.rejects(S.market.moveOut({ vaultId: v2.vaultId, to: dest }), e => e.code === 'fuel_needed');
    const fuel = S.market.fuelAddress();
    chain.fund(fuel.address, 200_000);
    await S.market.vaults.refresh();
    const m2 = await S.market.moveOut({ vaultId: v2.vaultId, to: dest });
    assert.equal(m2.feeFrom, 'fee-coin');
    const t2 = bitcoin.Transaction.fromHex(chain.broadcasts.find(b => b.txid === m2.txid).hex);
    assert.equal(t2.ins.length, 2);
    assert.equal(t2.outs[0].value, 546 + 15_000, 'the move tops the item up to the reserve target');
    const feeTx = bitcoin.Transaction.fromHex(chain.broadcasts.at(-2).hex);
    assert.equal(feeTx.ins.length, 1, 'fee coins come from one vault spend');
    assert.ok(feeTx.outs.every(o => o.script.length === 22 || o.script.length === 34));
    const addrs = feeTx.outs.map(o => bitcoin.address.fromOutputScript(o.script, bitcoin.networks.testnet));
    assert.equal(new Set(addrs).size, addrs.length, 'every fee coin has its own address');
    assert.ok(S.market.funds().feeCoins.count >= 2);

    // A buy paid by a fresh (unconfirmed) vault pay coin waits for it and then starts by itself, with the same tid.
    const v3 = S.market.vaults.create();
    chain.fund(v3.address, 546, ['ef'.repeat(32) + 'i0']);
    await S.market.vaults.refresh();
    const l3 = (await S.market.list({ vaultId: v3.vaultId, price: 20_000 })).listing;
    await until(() => B.market.book.get(l3.id)?.verified === true, 'listing 3 verified');
    S.transport.send('qord/v1/book/test', { t: 'hb', v: 1, net: 'test', ids: [l3.id], busy: [], queue: 0, ts: Date.now() });
    await until(() => B.market.book.get(l3.id)?.online, 'seller online 3');
    const payCoin = bitcoin.payments.p2wpkh({ pubkey: Buffer.from(ecc.pointFromScalar(Buffer.alloc(32, 11), true)), network: bitcoin.networks.testnet });
    chain.fund(payCoin.address, 60_000, [], { confirmed: false });
    await assert.rejects(B.market.buy({ listingId: l3.id, payer: { address: payCoin.address }, to: 'market' }), e => e.code === 'bad_coins');
    const waiting = (await B.market.buy({ listingId: l3.id, payer: { address: payCoin.address }, to: 'market', waitForCoins: true })).trade;
    assert.equal(waiting.state, 'funding');
    chain.confirmAll();
    await B.market.retryFunding();
    const started = B.market.trades().rows.find(r => r.tid === waiting.tid);
    assert.ok(started && started.state !== 'funding', 'the buy started once the coin confirmed');
  } finally {
    await S.market.close(); await B.market.close();
    await S.transport.close?.(); await B.transport.close?.();
    rmSync(S.dataDir, { recursive: true, force: true }); rmSync(B.dataDir, { recursive: true, force: true });
  }
});

test('my items: an empty move-in address is not an incoming item; a sent item is until it confirms', async () => {
  const hub = createMemoryHub(), chain = fakeChain('test');
  const root = keyFromSeed(randomBytes(32).toString('hex')).publicKey.toString('hex');
  const S = node(hub, chain, root, 'mi');
  try {
    const empty = S.market.vaults.create();
    const sent = S.market.vaults.create();
    chain.fund(sent.address, 10_000, ['cd'.repeat(32) + 'i0'], { confirmed: false });
    await S.market.vaults.refresh();
    let mine = await S.market.myItems();
    assert.deepEqual(mine.incoming.map(h => h.vaultId), [sent.vaultId]);
    assert.ok(!JSON.stringify(mine).includes(empty.address));
    assert.equal(mine.ready.length, 0);
    chain.fund(empty.address, 10_000, ['ef'.repeat(32) + 'i0']);
    await S.market.vaults.refresh();
    mine = await S.market.myItems();
    assert.deepEqual(mine.ready.map(h => h.vaultId), [empty.vaultId]);
  } finally { await S.market.close?.(); rmSync(S.dataDir, { recursive: true, force: true }); }
});

test('move-in addresses: a released address is handed out again only while it is still empty', async () => {
  const hub = createMemoryHub(), chain = fakeChain('test');
  const root = keyFromSeed(randomBytes(32).toString('hex')).publicKey.toString('hex');
  const S = node(hub, chain, root, 'mv');
  const page = { page: true, owner: true };
  try {
    const a = await callTool(S.market, page, 'move_in_address');
    const b = await callTool(S.market, page, 'move_in_address');
    assert.notEqual(a.address, b.address, 'an address still in use is never handed out twice');
    assert.deepEqual(await callTool(S.market, page, 'release_address', { vaultId: a.vaultId }), { released: true });
    assert.equal((await callTool(S.market, page, 'move_in_address')).address, a.address);
    await callTool(S.market, page, 'release_address', { vaultId: a.vaultId });
    chain.fund(a.address, 10_000, ['12'.repeat(32) + 'i0'], { confirmed: false });
    const c = await callTool(S.market, page, 'move_in_address');
    assert.notEqual(c.address, a.address, 'something arrived meanwhile: not reused');
    await S.market.vaults.refresh();
    await assert.rejects(callTool(S.market, page, 'release_address', { vaultId: a.vaultId }), /not an empty move-in address/);
  } finally { await S.market.close?.(); rmSync(S.dataDir, { recursive: true, force: true }); }
});
