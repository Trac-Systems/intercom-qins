import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import * as bitcoin from 'bitcoinjs-lib';
import ecc from '@bitcoinerlab/secp256k1';
import { MemoryTransport, createMemoryHub, keyFromSeed } from '@gator/net';
import { PinLock, LEVELS } from '@qord/vault-core';
import { Market } from '../src/market.js';
import { callTool } from '../src/tools.js';
import { fakeChain, fakeCollections, memStats } from './helpers/fake-chain.js';

bitcoin.initEccLib(ecc);

test('split_coins frees BTC from coins marked spendable and keeps every inscription at the payer address', async () => {
  const hub = createMemoryHub(), chain = fakeChain('test');
  const root = keyFromSeed(randomBytes(32).toString('hex')).publicKey.toString('hex');
  const dataDir = mkdtempSync(join(tmpdir(), 'qord-free-'));
  const wallet = keyFromSeed(randomBytes(32).toString('hex'));
  const market = new Market({ dataDir, net: 'test', transport: new MemoryTransport({ hub, wallet, skipPow: true, rootKey: root }), wallet,
    chain, collections: fakeCollections(), stats: memStats(), rootKey: root, threads: 1, lockFactory: () => PinLock.generate(LEVELS[80][0].map(() => 59), 79, 4) });
  try {
    const d = Buffer.alloc(32, 9), pub = Buffer.from(ecc.pointFromScalar(d, true));
    const pay = bitcoin.payments.p2wpkh({ pubkey: pub, network: bitcoin.networks.testnet });
    const payer = { address: pay.address, publicKey: pub.toString('hex') };
    chain.fund(pay.address, 3_000);                                   // plain BTC: too little
    const a = chain.fund(pay.address, 10_000, ['aa'.repeat(32) + 'i0']);
    const b = chain.fund(pay.address, 10_000, ['bb'.repeat(32) + 'i0']);
    const other = chain.fund(bitcoin.payments.p2wpkh({ pubkey: Buffer.from(ecc.pointFromScalar(Buffer.alloc(32, 3), true)), network: bitcoin.networks.testnet }).address,
      50_000, ['cc'.repeat(32) + 'i0']);
    const marked = [`${a.txid}:0`, `${b.txid}:0`, `${other.txid}:0`, 'dd'.repeat(32) + ':0'];

    await assert.rejects(market.splitPsbt({ payer, amounts: [15_000], feerate: 2 }), { code: 'bad_coins' });
    const r = await callTool(market, { kind: 'owner' }, 'split_coins', { payer, amounts: [15_000], feerate: 2, marked });
    assert.equal(r.kept, 2);
    const psbt = bitcoin.Psbt.fromBase64(r.psbt, { network: bitcoin.networks.testnet });
    // Only the person's own marked coins are spent (another address's coin and an unknown outpoint are ignored).
    assert.deepEqual(psbt.txInputs.map(i => Buffer.from(i.hash).reverse().toString('hex')).sort(), [a.txid, b.txid].sort());
    // Every output goes back to the payer; each inscription (offset 0 of its coin) starts a 546-sat keeper output.
    assert.ok(psbt.txOutputs.every(o => o.address === pay.address));
    assert.deepEqual(psbt.txOutputs.map(o => o.value).slice(0, 2), [546, 10_000 - 546]);
    assert.equal(psbt.txOutputs[2].value, 546);
    // Signed and broadcast, then confirmed: the freed coins plus the old plain coin pay a 15,000-sat buy.
    psbt.data.inputs.forEach((_, i) => psbt.signInput(i, { publicKey: pub, sign: h => Buffer.from(ecc.sign(h, d)) }));
    psbt.finalizeAllInputs();
    await chain.broadcast(psbt.extractTransaction().toHex());
    chain.confirmAll();
    const clean = (await chain.cleanCoins(pay.address)).map(c => c.value);
    assert.ok(clean.reduce((x, y) => x + y, 0) > 15_000 + 3_000, clean.join());
  } finally {
    await market.stop?.().catch(() => {});
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('own book messages reach our own book; heartbeats without news are quiet; a sent item shows as incoming at once', async () => {
  const hub = createMemoryHub(), chain = fakeChain('test');
  const root = keyFromSeed(randomBytes(32).toString('hex')).publicKey.toString('hex');
  const dataDir = mkdtempSync(join(tmpdir(), 'qord-own-'));
  const wallet = keyFromSeed(randomBytes(32).toString('hex'));
  const market = new Market({ dataDir, net: 'test', transport: new MemoryTransport({ hub, wallet, skipPow: true, rootKey: root }), wallet,
    chain, collections: fakeCollections(), stats: memStats(), rootKey: root, threads: 1, lockFactory: () => PinLock.generate(LEVELS[80][0].map(() => 59), 79, 4) });
  try {
    // A sent item: incoming right away, before its coin is seen.
    const target = await callTool(market, { kind: 'owner' }, 'move_in_address', {});
    const itemId = 'ef'.repeat(32) + 'i0';
    await callTool(market, { kind: 'owner' }, 'moved_in', { vaultId: target.vaultId, txid: '12'.repeat(32), itemId });
    let mine = await market.myItems();
    assert.equal(mine.incoming.length, 1);
    assert.equal(mine.incoming[0].item.id, itemId);
    await assert.rejects(callTool(market, { kind: 'owner' }, 'release_address', { vaultId: target.vaultId }), { code: 'conflict' });
    // The coin arrives; the item is listed; our own book has it (no network echo needed).
    chain.fund(target.address, 10_000, [itemId]);
    await market.vaults.refresh();
    const payout = bitcoin.payments.p2wpkh({ pubkey: Buffer.from(ecc.pointFromScalar(Buffer.alloc(32, 5), true)), network: bitcoin.networks.testnet }).address;
    const { listing } = await market.list({ vaultId: target.vaultId, price: 50_000, payout });
    for (let i = 0; i < 50 && market.book.get(listing.id)?.verified !== true; i++) await new Promise(r => setTimeout(r, 20));
    assert.equal(market.book.get(listing.id)?.verified, true, 'own listing verified in own book');
    mine = await market.myItems();
    assert.equal(mine.listed[0].listing.pending, undefined);
    assert.equal(mine.listed[0].listing.own, true);
    // Heartbeats: the first is news (seller online), the same one again is not.
    const changes = [];
    market.on?.('changed', a => changes.push(a));
    const book = market.book;
    const count = { n: 0 };
    const orig = book.onChange; book.onChange = a => { count.n++; orig(a); };
    const hb = { t: 'hb', v: 1, net: 'test', ids: [listing.id], busy: [], queue: 0, ts: Date.now() };
    const other = keyFromSeed(randomBytes(32).toString('hex')).publicKey.toString('hex');
    book.onEnvelope({ from: other, message: hb });
    book.onEnvelope({ from: other, message: { ...hb, ts: Date.now() } });
    assert.equal(count.n, 1);
    book.onEnvelope({ from: other, message: { ...hb, queue: 2, ts: Date.now() } });
    assert.equal(count.n, 2);
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});
