// The market service: Intercom channels, the book, sale vaults, the trade desks, moves and the tools of docs/API.md.
import { EventEmitter } from 'node:events';
import { join } from 'node:path';
import * as bitcoin from 'bitcoinjs-lib';
import { listingProof, signListing, Tx, hex, fromHex, canonical } from '@qord/vault-core';
import { ROOT_KEY } from '@gator/bundle/src/root-key.js';
import { Book, listingId, HB_EVERY, ANNOUNCE_EVERY, OTHER } from './book.js';
import { Vaults } from './vaults.js';
import { Gas } from './gas.js';
import { Grinder } from './grinder.js';
import { sealer } from './seal.js';
import { TradeLink, SellerDesk, BuyerDesk, tradeChannel } from './trades.js';
import { addressScript, buyerInputWeight, feeFor, DUST, networkOf, scriptType, outputWeight } from './tradetx.js';
import { readJson, writeJson } from './files.js';

export const DEFAULT_CONFIG = Object.freeze({
  t: 'config', v: 1, seq: 0, feeBps: 150,
  feeAddress: { main: 'bc1p3wvz62nlrtmh44duqrw8spl7dhgpffdvza45zz0fjng3nyagx2lst5m9w9', test: 'tb1p3wvz62nlrtmh44duqrw8spl7dhgpffdvza45zz0fjng3nyagx2lsuud252' },
  curated: [], relays: [], ts: 0,
});
const CTL = 'qord/v1/ctl';
const bookChannel = net => 'qord/v1/book/' + net;
const err = (code, message) => Object.assign(new Error(message), { code });
const int = (v, min = 0, max = 21e14) => Number.isSafeInteger(v) && v >= min && v <= max;

export function validConfig(c) {
  return c && c.t === 'config' && c.v === 1 && int(c.seq, 0, 1e12) && int(c.feeBps, 0, 1000) && c.feeAddress &&
    typeof c.feeAddress.main === 'string' && typeof c.feeAddress.test === 'string' && Array.isArray(c.curated) && c.curated.length <= 5000 &&
    Array.isArray(c.relays ?? []) && (c.relays ?? []).every(k => /^[a-f0-9]{64}$/.test(k));
}

export class Market extends EventEmitter {
  constructor({ dataDir, net, transport, wallet, chain, collections, stats, log = () => {}, rootKey = ROOT_KEY, threads, lockFactory }) {
    super();
    Object.assign(this, { dataDir, net, transport, chain, collections, stats, log, rootKey });
    this.self = transport.publicKey;
    this.vaults = new Vaults({ dataDir, net, chain, log, lockFactory });
    this.gas = new Gas({ dataDir, net, chain });
    this.grinder = new Grinder({ threads, log });
    this.config = this.#loadConfig();
    this.link = new TradeLink({ transport, sealer: sealer(wallet), self: this.self, log });
    const ctx = { net, link: this.link, chain, vaults: this.vaults, grinder: this.grinder, market: this, log, onChange: a => this.changed(a) };
    this.seller = new SellerDesk(ctx);
    this.buyer = new BuyerDesk(ctx);
    this.book = new Book({ net, chain, collections, stats, log, self: this.self, onChange: a => this.changed(a) });
    this.watchesList = this.#load('watches.json', []);
    this.approvals = new Map();
    this.sold = this.#load('sold.json', []);
    this.timers = [];
    this.started = Date.now();
  }

  #load(name, fallback) { try { return readJson(join(this.dataDir, name), 4 << 20); } catch { return fallback; } }
  #store(name, value) { writeJson(join(this.dataDir, name), value); }
  #loadConfig() { const c = this.#load('market-config.json', null); return validConfig(c) && c.seq >= DEFAULT_CONFIG.seq ? c : { ...DEFAULT_CONFIG }; }

  changed(area) {
    this.emit('change', area);
    if (area === 'book' && this.watchesList.length && !this.watchTimer) {
      this.watchTimer = setTimeout(() => { this.watchTimer = null; this.#checkWatches(); }, 2000);
      this.watchTimer.unref?.();
    }
  }

  saveWatches() { this.#store('watches.json', this.watchesList); this.emit('change', 'watches'); }

  #checkWatches() {
    let hit = false;
    for (const w of this.watchesList) {
      for (const l of this.book.listings({ slug: w.slug, online: true, includeOwn: false })) {
        if (l.price < w.below && !w.hits.some(h => h.listingId === l.id && h.price === l.price)) {
          w.hits.push({ listingId: l.id, price: l.price, item: l.item?.id ?? null, ts: Date.now() });
          w.hits = w.hits.slice(-50); hit = true;
        }
      }
    }
    if (hit) this.saveWatches();
  }

  async start() {
    const t = this.transport;
    t.on('message', (channel, env) => this.#onMessage(channel, env));
    await t.join(CTL, { ownerKey: this.rootKey, ownerWriteOnly: true, maxReceiveBytes: 65536 });
    await t.join(bookChannel(this.net), { maxReceiveBytes: 8192, powDifficulty: 10 });
    await t.join(tradeChannel(this.self), { maxReceiveBytes: 65536, powDifficulty: 8 });
    const every = (ms, fn) => { const h = setInterval(() => fn().catch?.(e => this.log(e.message)), ms); h.unref(); this.timers.push(h); };
    every(HB_EVERY, async () => this.#heartbeat());
    every(ANNOUNCE_EVERY, async () => this.#announceAll());
    every(60_000, async () => { const c = await this.vaults.refresh(); if (c.length) { this.changed('vaults'); this.#afterRefresh(c); } });
    every(5 * 60_000, async () => { const c = await this.vaults.refresh({ all: true }); if (c.length) this.changed('vaults'); this.book.sweep(); });
    every(60_000, async () => this.buyer.confirmations());
    every(3600_000, async () => this.#snapshotFloors());
    every(30 * 60_000, async () => { if (this.configEnvelope) this.transport.rebroadcast(this.configEnvelope); });
    every(60_000, async () => this.#revaults());
    setTimeout(() => { this.#heartbeat(); this.#announceAll(); this.vaults.refresh().then(c => c.length && this.changed('vaults')).catch(() => {}); }, 2000).unref();
  }

  async close() {
    for (const h of this.timers) clearInterval(h);
    await this.grinder.close();
  }

  #onMessage(channel, env) {
    try {
      if (channel === CTL) return this.#onConfig(env);
      if (channel === bookChannel(this.net)) return this.book.onEnvelope(env);
      if (channel.startsWith('qord/v1/t/')) {
        const p = this.link.open(env);
        if (!p) return;
        if (channel === tradeChannel(this.self) && ['take', 'signed', 'cancel'].includes(p.t)) return this.seller.onMessage(p, env.from);
        return this.buyer.onMessage(p, env.from);
      }
    } catch (error) { this.log(`message on ${channel}: ${error.message}`); }
  }

  #onConfig(env) {
    if (env.from !== this.rootKey || !validConfig(env.message)) return;
    if (env.message.seq <= this.config.seq) return;
    this.config = env.message;
    this.configEnvelope = env;
    this.#store('market-config.json', env.message);
    if (this.config.relays?.length) this.transport.setRelays?.(this.config.relays);
    this.changed('config');
  }

  // ---------- selling ----------

  ownListing(id) {
    const row = this.vaults.rows().find(r => r.listing?.id === id && ['listed', 'trading'].includes(r.state));
    return row && row.state === 'listed' ? row : null;
  }

  #listMessage(row) {
    const lock = this.vaults.lock(row.id);
    const outpoint = `${row.coin.txid}:${row.coin.vout}`;
    const msg = { t: 'list', v: 1, net: this.net, id: listingId(outpoint), outpoint, value: row.coin.value, address: row.address,
      price: row.listing.price, payout: row.listing.payout, items: row.items.map(id => ({ id, n: row.numbers?.[id] })),
      collection: row.listing.collection ?? null, proof: listingProof(lock.script), ts: Date.now(), seq: row.listing.seq };
    msg.items = msg.items.map(i => (i.n === undefined ? { id: i.id } : i));
    msg.lockSig = signListing(lock, msg);
    return msg;
  }

  #announce(row) { return this.transport.send(bookChannel(this.net), this.#listMessage(row)); }
  async #announceAll() {
    for (const row of this.vaults.rows()) if (row.state === 'listed') this.#announce(row);
    for (const s of this.sold.slice(-50)) this.transport.send(bookChannel(this.net), s);
  }
  async #heartbeat() {
    const ids = this.vaults.rows().filter(r => ['listed', 'trading'].includes(r.state) && r.listing).map(r => r.listing.id);
    this.transport.send(bookChannel(this.net), { t: 'hb', v: 1, net: this.net, ids, busy: this.seller.busyIds(), queue: this.seller.queueLength(), ts: Date.now() });
  }

  announceSold(row, take, txid) {
    const m = { t: 'sold', v: 1, net: this.net, id: row.listing?.id ?? take.listingId, txid, price: take.price, ts: Date.now() };
    this.sold.push(m); this.sold = this.sold.slice(-200); this.#store('sold.json', this.sold);
    this.transport.send(bookChannel(this.net), m);
    this.stats?.recordSale({ slug: row.listing?.collection ?? null, listingId: m.id, price: take.price, txid, ts: m.ts, item: row.items[0] });
    this.changed('vaults');
  }

  async list({ vaultId, price, payout, confirm }) {
    const row = this.vaults.row(vaultId);
    if (!int(price, DUST, 21e14)) throw err('invalid_argument', 'price in sats, at least 546');
    if (!['ready', 'listed'].includes(row.state) || !row.coin) throw err('conflict', 'this vault has no item ready to sell');
    if (!row.coin.confirmed) throw err('conflict', 'wait for the deposit to confirm');
    if (row.revealed) throw err('conflict', 'this vault was revealed in a failed trade; it is being moved to a fresh vault');
    if (!row.items.length) throw err('conflict', 'no inscription in this vault');
    payout = payout ?? row.listing?.payout ?? this.#load('settings.json', {}).payout;
    if (!payout) throw err('invalid_argument', 'payout address needed');
    addressScript(payout, this.net);
    const cls = await this.collections.classify(row.items[0]).catch(() => null);
    const slug = cls?.collection?.slug ?? OTHER.slug;
    const floor = this.#floor(slug);
    if (floor && price < floor / 2 && !confirm) throw err('confirm_needed', `price is under half the floor (${floor} sats); repeat with confirm`);
    const outpoint = `${row.coin.txid}:${row.coin.vout}`;
    const listing = { id: listingId(outpoint), price, payout, seq: (row.listing?.seq ?? row.lastSeq ?? 0) + 1, ts: Date.now(), collection: slug };
    this.vaults.update(row.id, { state: 'listed', listing, lastSeq: listing.seq });
    this.#store('settings.json', { ...this.#load('settings.json', {}), payout });
    this.#announce(this.vaults.row(row.id));
    this.#heartbeat();
    this.changed('vaults');
    return { listing: this.#ownListingView(this.vaults.row(row.id)) };
  }

  reprice({ listingId: id, price, confirm }) {
    const row = this.vaults.rows().find(r => r.listing?.id === id);
    if (!row) throw err('not_found', 'unknown listing');
    if (row.state === 'trading') throw err('conflict', 'a buyer is in a trade for this item right now');
    return this.list({ vaultId: row.id, price, payout: row.listing.payout, confirm });
  }

  delist({ listingId: id }) {
    const row = this.vaults.rows().find(r => r.listing?.id === id);
    if (!row) throw err('not_found', 'unknown listing');
    this.seller.dropListing(id);
    this.vaults.update(row.id, { state: 'ready', listing: null });
    this.transport.send(bookChannel(this.net), { t: 'delist', v: 1, net: this.net, ids: [id], ts: Date.now() });
    this.#heartbeat();
    this.changed('vaults');
    return {};
  }

  #afterRefresh(ids) {
    for (const id of ids) {
      const row = this.vaults.row(id);
      if (row.state === 'ready' && row.relist && row.coin?.confirmed) {
        this.list({ vaultId: id, price: row.relist.price, payout: row.relist.payout, confirm: true })
          .then(() => this.vaults.update(id, { relist: null })).catch(e => this.log(`relist ${id}: ${e.message}`));
      }
    }
  }

  // ---------- moves ----------

  /** Spend a sale vault: the item to `to`, fee from the gas key. Returns {txid}. */
  async moveOut({ vaultId, to, relist = null }) {
    const row = this.vaults.row(vaultId);
    if (!row.coin || !['ready', 'listed'].includes(row.state)) throw err('conflict', 'nothing to move in this vault');
    if (row.listing) this.delist({ listingId: row.listing.id });
    const toScript = addressScript(to, this.net);
    const lock = this.vaults.lock(row.id);
    const feerate = Math.max(1, Math.ceil((await this.chain.feerates()).normal));
    const gasCoins = await this.gas.coins();
    const weight = 4 * 10 + 2 + 164 + lock.witnessWeight() + buyerInputWeight(this.gas.script) + outputWeight(toScript) + outputWeight(fromHex(this.gas.script));
    const fee = Math.ceil(feerate * weight / 4);
    const coin = gasCoins.find(c => c.value >= fee + DUST);
    if (!coin) throw err('gas_needed', `send at least ${fee + DUST + 2000} sats to the gas address ${this.gas.address}`);
    this.vaults.update(row.id, { state: 'moving' });
    this.changed('vaults');
    try {
      const tx = new Tx();
      tx.addInput(row.coin.txid, row.coin.vout, 0).addInput(coin.txid, coin.vout, 0xfffffffd);
      tx.addOutput(BigInt(row.coin.value), toScript).addOutput(BigInt(coin.value - fee), fromHex(this.gas.script));
      const { sol } = await this.grinder.run({ lock, tx, index: 0, amount: BigInt(row.coin.value), label: 'move-' + row.id });
      const btx = bitcoin.Transaction.fromBuffer(Buffer.from(tx.serialize(false)));
      btx.setWitness(1, this.gas.witness(btx, 1, coin.value));
      btx.setWitness(0, lock.witness(tx, 0, BigInt(row.coin.value), sol).map(x => Buffer.from(x)));
      this.vaults.update(row.id, { revealed: true });
      const txid = await this.chain.broadcast(btx.toHex());
      this.vaults.update(row.id, { state: 'spent', spentBy: txid, movedTo: to });
      if (relist) { const target = this.vaults.byAddress(to); if (target) this.vaults.update(target.id, { relist }); }
      this.changed('vaults');
      return { txid };
    } catch (error) {
      this.vaults.update(row.id, { state: 'ready' });
      this.changed('vaults');
      throw error;
    }
  }

  needsRevault(vaultId, reason) {
    const row = this.vaults.row(vaultId);
    this.vaults.update(vaultId, { state: 'ready', revealed: true, needsRevault: { reason, since: Date.now(), relist: row.listing ? { price: row.listing.price, payout: row.listing.payout } : null }, listing: null });
    this.transport.send(bookChannel(this.net), { t: 'delist', v: 1, net: this.net, ids: row.listing ? [row.listing.id] : [], ts: Date.now() });
    this.changed('vaults');
  }

  async #revaults() {
    for (const row of this.vaults.rows()) {
      if (!row.needsRevault || row.state !== 'ready' || this.revaulting?.has(row.id)) continue;
      // Only once the failed transaction is surely gone: the coin still unspent after 10 minutes.
      if (Date.now() - row.needsRevault.since < 10 * 60_000) continue;
      const out = await this.chain.outspend(row.coin.txid, row.coin.vout).catch(() => null);
      if (!out || out.spent) { if (out?.spent) this.vaults.update(row.id, { state: 'spent', spentBy: out.txid ?? null, needsRevault: null }); continue; }
      (this.revaulting ??= new Set()).add(row.id);
      const fresh = this.vaults.create({ purpose: 'revault' });
      this.moveOut({ vaultId: row.id, to: fresh.address, relist: row.needsRevault.relist })
        .then(() => this.vaults.update(row.id, { needsRevault: null }))
        .catch(e => { this.log(`re-vault ${row.id}: ${e.message}`); this.vaults.update(row.id, { needsRevault: { ...row.needsRevault, error: e.message } }); })
        .finally(() => this.revaulting.delete(row.id));
    }
  }

  // ---------- buying ----------

  #payer(payer) {
    if (!payer || typeof payer.address !== 'string') throw err('invalid_argument', 'payer {address} from TAP Wallet');
    addressScript(payer.address, this.net);
    return { address: payer.address, publicKey: payer.publicKey ?? null };
  }

  async #to(to) {
    if (to === 'market' || to === undefined) return this.vaults.create({ purpose: 'bought' }).address;
    addressScript(to, this.net);
    return to;
  }

  async #feerate(feerate) {
    if (int(feerate, 1, 2000)) return feerate;
    return Math.max(1, Math.ceil((await this.chain.feerates()).normal));
  }

  #tradeCost(price, feerate, coinScript, coinCount) {
    const fee = feeFor(price, this.config.feeBps);
    const weight = 4 * 10 + 2 + 164 + 3950 + coinCount * buyerInputWeight(coinScript) + 4 * outputWeight(Buffer.alloc(34));
    return { price, fee: fee >= DUST ? fee : 0, networkFee: Math.ceil(feerate * weight / 4) };
  }

  async quote({ listingIds, payer, feerate }) {
    payer = this.#payer(payer); feerate = await this.#feerate(feerate);
    const script = hex(addressScript(payer.address, this.net));
    const rows = listingIds.map(id => this.book.get(id)).filter(Boolean);
    let price = 0, fee = 0, networkFee = 0;
    for (const l of rows) { const c = this.#tradeCost(l.price, feerate, script, 1); price += c.price; fee += c.fee; networkFee += c.networkFee; }
    const coins = await this.chain.cleanCoins(payer.address);
    const sorted = coins.map(c => c.value).sort((a, b) => b - a);
    const needs = rows.map(l => { const c = this.#tradeCost(l.price, feerate, script, 1); return c.price + c.fee + c.networkFee; }).sort((a, b) => b - a);
    const coinsOk = needs.every((n, i) => (sorted[i] ?? 0) >= n);
    const total = price + fee + networkFee;
    return { total, price, fee, networkFee, feerate, coinsOk, needsSplit: !coinsOk && sorted.reduce((a, b) => a + b, 0) >= total + 1000 * rows.length, missing: rows.length !== listingIds.length };
  }

  async buy({ listingId: id, payer, to, feerate }) {
    payer = this.#payer(payer); feerate = await this.#feerate(feerate);
    const listing = this.book.get(id);
    if (!listing || listing.verified !== true) throw err('not_found', 'listing not available');
    if (listing.own) throw err('conflict', 'that is your own listing');
    if (!listing.online) throw err('offline', 'the seller is offline right now');
    const script = hex(addressScript(payer.address, this.net));
    const cost = this.#tradeCost(listing.price, feerate, script, 1);
    let coins = await this.buyer.pickCoins(payer, cost.price + cost.fee + cost.networkFee, { exclude: this.buyer.busyCoins() });
    if (coins && coins.length > 1) {
      const c2 = this.#tradeCost(listing.price, feerate, script, coins.length);
      coins = await this.buyer.pickCoins(payer, c2.price + c2.fee + c2.networkFee, { exclude: this.buyer.busyCoins() });
    }
    if (!coins) throw err('bad_coins', 'not enough confirmed plain bitcoin in TAP Wallet for this buy');
    const trade = await this.buyer.start({ listing, payer, to: await this.#to(to), feerate, coins });
    return { trade };
  }

  /** Destination of the i-th item: to[i], a single address only for one item, or a fresh market vault. */
  #toList(to, n) {
    if (Array.isArray(to)) {
      if (to.length !== n) throw err('invalid_argument', 'one destination per item');
      if (new Set(to.filter(x => x !== 'market')).size !== to.filter(x => x !== 'market').length) throw err('invalid_argument', 'every item needs its own address');
      return to;
    }
    if (n > 1 && to !== undefined && to !== 'market') throw err('invalid_argument', 'every item needs its own address: pass to as a list');
    return Array(n).fill(to ?? 'market');
  }

  async buyMany({ listingIds, payer, to, feerate }) {
    if (!Array.isArray(listingIds) || !listingIds.length || listingIds.length > 20) throw err('invalid_argument', '1 to 20 listings');
    const dest = this.#toList(to, listingIds.length);
    payer = this.#payer(payer); feerate = await this.#feerate(feerate);
    const trades = [], failed = [];
    for (let i = 0; i < listingIds.length; i++) {
      try { trades.push((await this.buy({ listingId: listingIds[i], payer, to: dest[i], feerate })).trade); }
      catch (error) { failed.push({ listingId: listingIds[i], code: error.code ?? 'failed', message: error.message }); }
    }
    if (!trades.length && failed.some(f => f.code === 'bad_coins')) {
      const script = hex(addressScript(payer.address, this.net));
      const amounts = listingIds.map(id => this.book.get(id)).filter(Boolean).map(l => { const c = this.#tradeCost(l.price, feerate, script, 1); return c.price + c.fee + c.networkFee; });
      return { trades: [], failed, split: await this.splitPsbt({ payer, amounts, feerate }) };
    }
    return { trades, failed };
  }

  async sweep({ slug, count, maxPrice, payer, to, feerate }) {
    if (!int(count, 1, 20)) throw err('invalid_argument', 'count 1 to 20');
    if (!int(maxPrice, DUST)) throw err('invalid_argument', 'maxPrice in sats');
    const pick = this.book.listings({ slug, online: true, includeOwn: false }).filter(l => l.price <= maxPrice && !l.busy).sort((a, b) => a.price - b.price).slice(0, count);
    if (!pick.length) throw err('not_found', 'no online listing under that price');
    const dest = Array.isArray(to) ? to.slice(0, pick.length) : to;
    return this.buyMany({ listingIds: pick.map(l => l.id), payer, to: dest, feerate });
  }

  /** A PSBT that splits the payer's plain coins into one coin per buy (signed by TAP Wallet, broadcast by the page). */
  async splitPsbt({ payer, amounts, feerate }) {
    const script = addressScript(payer.address, this.net);
    const coins = (await this.chain.cleanCoins(payer.address)).sort((a, b) => b.value - a.value);
    const psbt = new bitcoin.Psbt({ network: networkOf(this.net) });
    let sum = 0, weight = 4 * 10 + 2;
    const need = amounts.reduce((a, b) => a + b, 0);
    for (const c of coins) {
      if (sum >= need + Math.ceil(feerate * (weight + outputWeight(script) * (amounts.length + 1)) / 4)) break;
      psbt.addInput({ hash: c.txid, index: c.vout, sequence: 0xfffffffd, witnessUtxo: { script: Buffer.from(script), value: c.value } });
      sum += c.value; weight += buyerInputWeight(script);
    }
    for (const a of amounts) psbt.addOutput({ script: Buffer.from(script), value: a });
    weight += outputWeight(script) * (amounts.length + 1);
    const change = sum - need - Math.ceil(feerate * weight / 4);
    if (change < 0) throw err('bad_coins', 'not enough plain bitcoin');
    if (change >= DUST) psbt.addOutput({ script: Buffer.from(script), value: change });
    return { psbt: psbt.toBase64(), outputs: amounts.length };
  }

  // ---------- views ----------

  #floor(slug) {
    const prices = this.book.listings({ slug, online: true }).map(l => l.price);
    return prices.length ? Math.min(...prices) : null;
  }

  async #snapshotFloors() {
    const slugs = new Set(this.book.listings({}).map(l => l.item?.collection?.slug).filter(Boolean));
    for (const slug of slugs) { const f = this.#floor(slug); if (f) this.stats?.recordFloor(slug, f, Date.now()); }
  }

  listingView(l) {
    return { id: l.id, item: l.item, price: l.price, payout: l.payout, ts: l.ts, own: !!l.own,
      seller: { identity: l.seller, online: l.online, seenSec: l.seenSec, busy: l.busy, queue: l.queue } };
  }

  #ownListingView(row) {
    const l = this.book.get(row.listing?.id);
    return l ? this.listingView(l) : { id: row.listing?.id, price: row.listing?.price, payout: row.listing?.payout, own: true, pending: true };
  }

  status() {
    const rows = this.vaults.rows();
    return {
      running: true, net: this.net, identity: this.self, peers: this.transport.peerCount(),
      relay: this.transport.relayStats?.() ?? null,
      selling: { online: this.transport.peerCount() > 0, listed: rows.filter(r => r.state === 'listed').length,
        busy: this.seller.busyIds().length, queue: this.seller.queueLength() },
      grinder: { threads: this.grinder.threads, rate: Math.round(this.grinder.rate) },
      gas: { address: this.gas.address },
      config: { feeBps: this.config.feeBps, feeAddress: this.config.feeAddress[this.net], seq: this.config.seq },
      book: { listings: this.book.size },
      warnings: rows.filter(r => r.needsRevault?.error).map(r => ({ vaultId: r.id, code: 'revault', message: r.needsRevault.error })),
    };
  }

  async myItems() {
    const out = { ready: [], listed: [], moving: [], incoming: [] };
    for (const row of this.vaults.rows()) {
      if (row.state === 'spent') continue;
      const v = this.vaults.view(row);
      let item = null;
      if (row.items.length) {
        const c = await this.collections.classify(row.items[0]).catch(() => null);
        const meta = await this.chain.inscription(row.items[0]).catch(() => null);
        item = { id: row.items[0], number: meta?.number ?? null, art: c?.art ?? null, collection: c?.collection ?? OTHER, attrs: c?.attrs ?? [],
          outpoint: row.coin ? `${row.coin.txid}:${row.coin.vout}` : null, value: row.coin?.value ?? null, count: row.items.length };
      }
      const holding = { vaultId: v.vaultId, address: v.address, item, outpoint: item?.outpoint ?? null, value: row.coin?.value ?? null,
        listing: row.listing ? this.#ownListingView(row) : null, state: row.state, confirmed: !!row.coin?.confirmed,
        needsRevault: row.needsRevault ? { reason: row.needsRevault.reason, error: row.needsRevault.error ?? null } : null };
      if (row.state === 'waiting') { if (Date.now() - row.created < 24 * 3600_000) out.incoming.push(holding); }
      else if (row.state === 'moving') out.moving.push(holding);
      else if (row.state === 'listed' || row.state === 'trading') out.listed.push(holding);
      else out.ready.push(holding);
    }
    return out;
  }

  trades({ active } = {}) {
    const rows = [...this.buyer.trades().map(t => this.buyer.view(t)),
      ...this.seller.trades().map(t => ({ tid: t.tid, side: 'sell', listing: { id: t.listingId }, price: t.price, fee: t.fee ?? null,
        networkFee: t.networkFee ?? null, state: t.state, txid: t.txid ?? null, error: t.error ?? null, ts: t.ts }))];
    return { rows: (active ? rows.filter(r => !['failed', 'cancelled', 'confirmed'].includes(r.state)) : rows).sort((a, b) => b.ts - a.ts) };
  }
}
