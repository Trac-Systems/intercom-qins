// The market service: Intercom channels, the book, sale vaults, the trade desks, moves and the tools of docs/API.md.
import { EventEmitter } from 'node:events';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import * as bitcoin from 'bitcoinjs-lib';
import { listingProof, signListing, Tx, hex, fromHex, canonical } from '@qins/vault-core';
import { ROOT_KEY } from '@gator/bundle/src/root-key.js';
import { Book, listingId, HB_EVERY, ANNOUNCE_EVERY, OTHER } from './book.js';
import { Vaults } from './vaults.js';
import { FeeCoins, FEE_INPUT_WEIGHT } from './feecoins.js';
import { feeAddressFor, parseXpub } from './feeaddr.js';
import { Grinder } from './grinder.js';
import { sealer } from './seal.js';
import { TradeLink, SellerDesk, BuyerDesk, tradeChannel } from './trades.js';
import { addressScript, buyerInputWeight, feeFor, DUST, MAX_RESERVE, networkOf, scriptType, outputWeight } from './tradetx.js';
import { readJson, writeJson } from './files.js';
import { readSettings, updateSettings, homeRouterSetting } from './settings.js';
import { planFreeUp } from './freeup.js';
import { MAX_SOURCES } from './collections/external.js';

// The largest common inscription postage; coins up to this size are treated as likely inscriptions in quotes.
const POSTAGE_MAX = 10_000;
const GREET_EVERY = 2 * 60_000;
export const DEFAULT_CONFIG = Object.freeze({
  t: 'config', v: 1, seq: 0, feeBps: 150,
  feeAddress: { main: 'bc1p3wvz62nlrtmh44duqrw8spl7dhgpffdvza45zz0fjng3nyagx2lst5m9w9', test: 'tb1p3wvz62nlrtmh44duqrw8spl7dhgpffdvza45zz0fjng3nyagx2lsuud252' },
  feeXpub: { main: null, test: null },
  curated: [], relays: [], ts: 0,
});
export const RESERVE = 15_000;        // default fee reserve the buyer adds to a bought item's coin
const FEE_COINS = 3;                  // fee coins made per spend of a BTC vault
const BTC_PURPOSES = new Set(['payout', 'fuel']);
const CTL = 'qord/v1/ctl';
const bookChannel = net => 'qord/v1/book/' + net;
const err = (code, message) => Object.assign(new Error(message), { code });
const int = (v, min = 0, max = 21e14) => Number.isSafeInteger(v) && v >= min && v <= max;

export function validConfig(c) {
  return c && c.t === 'config' && c.v === 1 && int(c.seq, 0, 1e12) && int(c.feeBps, 0, 1000) && c.feeAddress &&
    typeof c.feeAddress.main === 'string' && typeof c.feeAddress.test === 'string' && Array.isArray(c.curated) && c.curated.length <= 5000 &&
    Array.isArray(c.relays ?? []) && (c.relays ?? []).every(k => /^[a-f0-9]{64}$/.test(k)) && validXpubs(c.feeXpub) &&
    (c.collectionSources === undefined || (Array.isArray(c.collectionSources) && c.collectionSources.length <= MAX_SOURCES));
}

function validXpubs(x) {
  if (x === undefined || x === null) return true;
  if (typeof x !== 'object') return false;
  for (const net of ['main', 'test']) {
    if (x[net] === null || x[net] === undefined) continue;
    try { parseXpub(x[net], net); } catch { return false; }
  }
  return true;
}

export class Market extends EventEmitter {
  constructor({ dataDir, net, transport, wallet, chain, collections, stats, log = () => {}, rootKey = ROOT_KEY, threads, lockFactory, homeRouter = false }) {
    super();
    Object.assign(this, { dataDir, net, transport, chain, collections, stats, log, rootKey, homeRouter });
    this.self = transport.publicKey;
    this.vaults = new Vaults({ dataDir, net, chain, log, lockFactory });
    this.feeCoins = new FeeCoins({ dataDir, net, chain });
    this.grinder = new Grinder({ threads, log });
    this.config = this.#loadConfig();
    // The signed config as received, so this app can pass it on to new peers after a restart too.
    const ce = this.#load('market-config-envelope.json', null);
    this.configEnvelope = ce?.message?.seq === this.config.seq && ce.message?.t === 'config' ? ce : null;
    this.link = new TradeLink({ transport, sealer: sealer(wallet), self: this.self, log });
    const ctx = { net, link: this.link, chain, vaults: this.vaults, grinder: this.grinder, market: this, log, onChange: a => this.changed(a) };
    this.seller = new SellerDesk(ctx);
    this.buyer = new BuyerDesk(ctx);
    this.book = new Book({ net, chain, collections, stats, log, self: this.self, onChange: a => this.changed(a) });
    this.watchesList = this.#load('watches.json', []);
    // Buys waiting for their payment coin to confirm; kept on disk so a restart does not lose them.
    this.funding = new Map(this.#load('funding.json', []).filter(f => f?.tid && f.args && f.listing && Date.now() - f.ts < 3 * 3600_000)
      .map(f => [f.tid, { ...f, hold: f.hold?.state === 'held' ? { ...f.hold, state: 'asking' } : f.hold ?? null }]));
    this.approvals = new Map();
    this.sold = this.#load('sold.json', []);
    this.timers = [];
    this.started = Date.now();
  }

  #saveFunding() {
    const rows = [...this.funding.values()].map(({ joined, ...f }) => f);
    const key = JSON.stringify(rows);
    if (key === this.fundingKey) return;
    this.fundingKey = key;
    try { this.#store('funding.json', rows); } catch (error) { this.log(`funding: ${error.message}`); }
  }

  #load(name, fallback) { try { return readJson(join(this.dataDir, name), 4 << 20); } catch { return fallback; } }
  #store(name, value) { writeJson(join(this.dataDir, name), value); }
  #loadConfig() { const c = this.#load('market-config.json', null); return validConfig(c) && c.seq >= DEFAULT_CONFIG.seq ? c : { ...DEFAULT_CONFIG }; }

  changed(area) {
    this.emit('change', area);
    if (area === 'trades') {
      this.#saveFunding();
      // Others must see at once that a listing is being bought (or free again), not at the next minute's heartbeat.
      const key = this.seller.busyIds().sort().join(',');
      if (key !== this.busyKey && this.started && this.timers.length) { this.busyKey = key; this.#heartbeat(); }
    }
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
    // A new peer only hears listings at the next 15-minute announce: greet new connections with what we have.
    t.on('peer', n => { if (n > (this.peersSeen ?? 0)) this.#greet(); this.peersSeen = n; });
    await t.join(CTL, { ownerKey: this.rootKey, ownerWriteOnly: true, maxReceiveBytes: 65536 });
    await t.join(bookChannel(this.net), { maxReceiveBytes: 8192, powDifficulty: 10 });
    await t.join(tradeChannel(this.self), { maxReceiveBytes: 65536, powDifficulty: 8 });
    const every = (ms, fn) => { const h = setInterval(() => fn().catch?.(e => this.log(e.message)), ms); h.unref(); this.timers.push(h); };
    every(HB_EVERY, async () => this.#heartbeat());
    every(ANNOUNCE_EVERY, async () => this.#announceAll());
    every(60_000, async () => { const c = await this.vaults.refresh(); if (c.length) { this.changed('vaults'); this.#afterRefresh(c); } });
    every(5 * 60_000, async () => { const c = await this.vaults.refresh({ all: true }); if (c.length) this.changed('vaults'); this.book.sweep(); });
    every(60_000, async () => this.buyer.confirmations());
    every(60_000, async () => this.retryFunding());
    every(60_000, async () => this.#refreshPrice());
    every(3600_000, async () => this.#snapshotFloors());
    every(30 * 60_000, async () => { if (this.configEnvelope) this.transport.rebroadcast(this.configEnvelope); });
    every(60_000, async () => this.#revaults());
    every(5 * 60_000, async () => { if (await this.feeCoins.refresh()) this.changed('vaults'); await this.#topUpFuel(); });
    setTimeout(() => { this.#heartbeat(); this.#announceAll(); this.vaults.refresh().then(c => c.length && this.changed('vaults')).catch(() => {}); }, 2000).unref();
    this.#refreshPrice().catch(() => {});
    setTimeout(() => this.#repairSales().catch(e => this.log(`sales: ${e.message}`)), 10_000).unref();
  }

  /** Sales recorded without a collection (before 0.1.16 the seller used the listing's, empty for some items): look the
   * item up once and record the collection, so the sale counts in that collection's activity and volume. */
  async #repairSales() {
    for (const s of this.stats?.activity({ limit: 10_000 }) ?? []) {
      if (s.slug !== null || !s.item || this.closed) continue;
      const c = await this.collections.classify(s.item).catch(() => null);
      if (c?.collection?.slug) this.stats.recordSale({ slug: c.collection.slug, listingId: s.listing, price: s.price, txid: s.txid, ts: s.ts, item: s.item });
    }
    this.changed('activity');
  }

  /** BTC/USD for the page (mainnet only; testnet coins have no price). */
  async #refreshPrice() {
    if (this.net !== 'main' || !this.chain.btcUsd) return;
    const p = await this.chain.btcUsd();
    if (!p) return;
    const before = this.btcUsd?.usd;
    this.btcUsd = p;
    if (!before || Math.abs(p.usd - before) / before > 0.001) this.changed('status');
  }

  /**
   * The page sent an item to a move-in address (TAP Wallet returned the txid): show it as incoming at once and look
   * for the coin now instead of at the next minute's refresh.
   */
  async movedIn({ vaultId, txid, itemId }) {
    const row = this.vaults.row(vaultId);
    if (!row || row.purpose !== 'sale') throw err('not_found', 'unknown move-in address');
    if (txid != null && !/^[0-9a-f]{64}$/.test(txid)) throw err('invalid_argument', 'txid');
    if (itemId != null && !/^[0-9a-f]{64}i\d+$/.test(itemId)) throw err('invalid_argument', 'itemId');
    if (row.state === 'waiting') this.vaults.update(row.id, { sent: { txid: txid ?? null, itemId: itemId ?? null, ts: Date.now() }, released: false });
    this.changed('vaults');
    const c = await this.vaults.refresh().catch(() => []);
    if (c.length) { this.changed('vaults'); this.#afterRefresh(c); }
    return { vaultId, state: this.vaults.row(vaultId)?.state };
  }

  async close() {
    this.closed = true; clearTimeout(this.greetTimer);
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
        if (channel === tradeChannel(this.self) && ['take', 'hold', 'signed', 'cancel'].includes(p.t)) return this.seller.onMessage(p, env.from);
        const f = this.funding.get(p.tid);
        if (f && f.listing.seller === env.from && ['held', 'refuse'].includes(p.t)) return this.#onHoldReply(f, p);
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
    this.#store('market-config-envelope.json', env);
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
    const msg = { t: 'list', v: 1, net: this.net, id: listingId(outpoint), outpoint, value: row.coin.value, keep: row.listing.keep, address: row.address,
      price: row.listing.price, payout: row.listing.payout, items: row.items.map(id => ({ id, n: row.numbers?.[id] })),
      collection: row.listing.collection ?? null, proof: listingProof(lock.script), ts: Date.now(), seq: row.listing.seq };
    msg.items = msg.items.map(i => (i.n === undefined ? { id: i.id } : i));
    msg.lockSig = signListing(lock, msg);
    return msg;
  }

  /**
   * Send on the book channel and apply the same message to our own book: the network does not echo our own messages,
   * so without this our own listings never reached our book ("Not listed", missing from the collection).
   */
  #bookSend(message) {
    const sent = this.transport.send(bookChannel(this.net), message);
    try { this.book.onEnvelope({ from: this.self, message }); } catch (error) { this.log(`own book: ${error.message}`); }
    return sent;
  }

  #announce(row) { return this.#bookSend(this.#listMessage(row)); }
  async #announceAll() {
    for (const row of this.vaults.rows()) if (row.state === 'listed') this.#announce(row);
    for (const s of this.sold.slice(-50)) this.#bookSend(s);
  }
  /** Listings, presence and the signed config for peers that just connected; at most once per GREET_EVERY. */
  #greet() {
    if (this.greetTimer || this.closed) return;
    const wait = Math.max(5000, (this.lastGreet ?? 0) + GREET_EVERY - Date.now());
    this.greetTimer = setTimeout(() => {
      this.greetTimer = null; this.lastGreet = Date.now();
      if (this.closed) return;
      this.#heartbeat(); this.#announceAll();
      if (this.configEnvelope) this.transport.rebroadcast(this.configEnvelope);
    }, wait);
    this.greetTimer.unref?.();
  }

  async #heartbeat() {
    this.busyKey = this.seller.busyIds().sort().join(',');
    const ids = this.vaults.rows().filter(r => ['listed', 'trading'].includes(r.state) && r.listing).map(r => r.listing.id);
    this.#bookSend({ t: 'hb', v: 1, net: this.net, ids, busy: this.seller.busyIds(), queue: this.seller.queueLength(), ts: Date.now() });
  }

  announceSold(row, take, txid) {
    const m = { t: 'sold', v: 1, net: this.net, id: row.listing?.id ?? take.listingId, txid, price: take.price, ts: Date.now() };
    const used = this.#load('payouts.json', []);
    if (row.lastPayout && !used.includes(row.lastPayout)) this.#store('payouts.json', [...used, row.lastPayout].slice(-20_000));
    this.sold.push(m); this.sold = this.sold.slice(-200); this.#store('sold.json', this.sold);
    this.#bookSend(m);
    // The collection as it is now (a listing made before its collection was known carries none).
    const record = slug => this.stats?.recordSale({ slug, listingId: m.id, price: take.price, txid, ts: m.ts, item: row.items[0] });
    record(row.listing?.collection ?? null);
    this.collections.classify(row.items[0]).then(c => { if (c?.collection?.slug) { record(c.collection.slug); this.changed('activity'); } }).catch(() => {});
    this.changed('vaults');
  }

  async list({ vaultId, price, payout, confirm }) {
    const row = this.vaults.row(vaultId);
    if (!int(price, DUST, 21e14)) throw err('invalid_argument', 'price in sats, at least 546');
    if (!['ready', 'listed'].includes(row.state) || !row.coin) throw err('conflict', 'this vault has no item ready to sell');
    if (!row.coin.confirmed) throw err('conflict', 'wait for the deposit to confirm');
    if (row.revealed) throw err('conflict', 'this vault was revealed in a failed trade; it is being moved to a fresh vault');
    if (!row.items.length) throw err('conflict', 'no inscription in this vault');
    // Every listing pays a fresh address (a vault address receives one coin): the person's TAP Wallet vault address,
    // or a new BTC vault of this app. A relist of the same listing keeps its own, still unpaid, address.
    const keep = await this.keepOf(row);
    if (payout === undefined || payout === null) payout = row.listing?.payout ?? row.lastPayout ?? null;
    if (payout && payout !== row.lastPayout) {
      addressScript(payout, this.net);
      const used = this.#load('payouts.json', []);
      if (used.includes(payout) || this.vaults.rows().some(r => r.id !== row.id && r.listing?.payout === payout)) throw err('invalid_argument', 'that payout address was used for another listing: use a fresh vault address');
      if ((await this.chain.utxos(payout)).length) throw err('invalid_argument', 'that payout address already holds coins: use a fresh vault address');
    }
    if (!payout) payout = this.vaults.create({ purpose: 'payout' }).address;
    const cls = await this.collections.classify(row.items[0]).catch(() => null);
    const slug = cls?.collection?.slug ?? OTHER.slug;
    const floor = this.#floor(slug);
    if (floor && price < floor / 2 && !confirm) throw err('confirm_needed', `price is under half the floor (${floor} sats); repeat with confirm`);
    const outpoint = `${row.coin.txid}:${row.coin.vout}`;
    const listing = { id: listingId(outpoint), price, payout, keep, seq: (row.listing?.seq ?? row.lastSeq ?? 0) + 1, ts: Date.now(), collection: slug };
    this.vaults.update(row.id, { state: 'listed', listing, lastSeq: listing.seq, lastPayout: payout });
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
    this.#bookSend({ t: 'delist', v: 1, net: this.net, ids: [id], ts: Date.now() });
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
  // A vault is spent once, as one coin, and two vault inputs in one transaction cannot be searched together. So a move
  // pays its network fee from the item coin's own reserve (the sats beyond the item's `keep`), or, when that is too
  // small, from one single-use fee coin made by a spend of one of the app's BTC vaults. No reused key ever pays.

  /** Sats the item output must keep: up to the last inscription's sat (at least dust). 0 for a BTC vault. */
  async keepOf(row) {
    if (!row.items.length) return 0;
    if (row.keep && row.keepFor === `${row.coin.txid}:${row.coin.vout}`) return row.keep;
    const outpoint = `${row.coin.txid}:${row.coin.vout}`;
    let last = 0;
    for (const id of row.items) {
      const sp = (await this.chain.inscription(id)).satpoint ?? '';
      const cut = sp.lastIndexOf(':');
      if (sp.slice(0, cut) !== outpoint) throw err('unavailable', 'the inscription index does not show the item in this coin yet');
      last = Math.max(last, Number(sp.slice(cut + 1)));
    }
    const keep = Math.min(row.coin.value, Math.max(DUST, last + 1));
    this.vaults.update(row.id, { keep, keepFor: outpoint });
    return keep;
  }

  #reserveTarget() { const r = readSettings(this.dataDir).reserve; return int(r, 0, MAX_RESERVE) ? r : RESERVE; }

  /** For tools: starts a move and answers within seconds. Early refusals (fuel_needed, bad address…) are thrown; a move
   * that runs on (search, fee coins first) answers {moving:true}; its txid or error appears on the vault (my_items/status). */
  async startMove(args) {
    const run = this.moveOut(args);
    const early = await Promise.race([run.then(r => ({ done: r }), e => ({ error: e })), new Promise(r => setTimeout(() => r(null), 5000).unref())]);
    if (early?.error) throw early.error;
    if (early?.done) return early.done;
    run.catch(() => {});
    return { moving: true, vaultId: args.vaultId };
  }

  /** Spend a vault: the item (or the BTC) to `to`. Returns {txid, feeFrom}. */
  async moveOut({ vaultId, to, relist = null }) {
    const row = this.vaults.row(vaultId);
    if (!row.coin || !['ready', 'listed'].includes(row.state)) throw err('conflict', 'nothing to move in this vault');
    const toScript = addressScript(to, this.net);
    if (to === row.address) throw err('invalid_argument', 'that is this vault itself');
    const lock = this.vaults.lock(row.id);
    const feerate = Math.max(1, Math.ceil((await this.chain.feerates()).normal));
    const keep = await this.keepOf(row);
    const isItem = row.items.length > 0;
    const base = 4 * 10 + 2 + 164 + lock.witnessWeight() + outputWeight(toScript);
    const selfFee = Math.ceil(feerate * base / 4);
    const minOut = Math.max(keep, DUST);
    let feeCoin = null, change = null;
    if (row.coin.value - selfFee < minOut) {
      const withCoin = Math.ceil(feerate * (base + FEE_INPUT_WEIGHT + outputWeight(Buffer.alloc(22))) / 4);
      feeCoin = this.feeCoins.take(withCoin + DUST);
      if (!feeCoin) {
        await this.#makeFeeCoins({ minEach: withCoin + DUST, exclude: row.id });
        feeCoin = this.feeCoins.take(withCoin + DUST);
      }
      if (!feeCoin) {
        const fuel = this.fuelAddress();
        throw err('fuel_needed', `this move needs about ${withCoin} sats of network fee: send BTC (from your TAP Wallet vault) to the app's fuel vault ${fuel.address}`);
      }
      change = this.feeCoins.fresh();
    }
    if (row.listing) this.delist({ listingId: row.listing.id });
    this.vaults.update(row.id, { state: 'moving', moveError: null });
    this.changed('vaults');
    try {
      const tx = new Tx();
      tx.addInput(row.coin.txid, row.coin.vout, 0);
      let feeFrom = 'reserve';
      if (!feeCoin) {
        tx.addOutput(BigInt(row.coin.value - selfFee), toScript);
      } else {
        feeFrom = 'fee-coin';
        const fee = Math.ceil(feerate * (base + FEE_INPUT_WEIGHT + outputWeight(fromHex(change.script))) / 4);
        let avail = feeCoin.value - fee;
        // Top the item back up so its next move pays itself.
        let topUp = isItem ? Math.min(Math.max(0, this.#reserveTarget() - (row.coin.value - keep)), avail) : 0;
        let rest = avail - topUp;
        if (rest < DUST) { topUp += isItem ? rest : 0; rest = 0; }
        tx.addInput(feeCoin.txid, feeCoin.vout, 0xfffffffd);
        tx.addOutput(BigInt(row.coin.value + topUp), toScript);
        if (rest) tx.addOutput(BigInt(rest), fromHex(change.script));
      }
      const { sol } = await this.grinder.run({ lock, tx, index: 0, amount: BigInt(row.coin.value), label: 'move-' + row.id });
      const btx = bitcoin.Transaction.fromBuffer(Buffer.from(tx.serialize(false)));
      if (feeCoin) btx.setWitness(1, this.feeCoins.witness(feeCoin.address, btx, 1, feeCoin.value));
      btx.setWitness(0, lock.witness(tx, 0, BigInt(row.coin.value), sol).map(x => Buffer.from(x)));
      this.vaults.update(row.id, { revealed: true });
      const txid = await this.chain.broadcast(btx.toHex());
      if (feeCoin) {
        this.feeCoins.spent(feeCoin.address, txid);
        if (tx.outputs.length > 1) this.feeCoins.expect(change.address, { txid, vout: 1, value: Number(tx.outputs[1].value) });
        else this.feeCoins.drop(change.address);
      }
      this.vaults.update(row.id, { state: 'spent', spentBy: txid, movedTo: to });
      const target = this.vaults.byAddress(to);
      if (target && relist) this.vaults.update(target.id, { relist });
      this.changed('vaults');
      return { txid, feeFrom };
    } catch (error) {
      if (feeCoin) { this.feeCoins.release(feeCoin.address); this.feeCoins.drop(change.address); }
      this.vaults.update(row.id, { state: 'ready', moveError: { code: error.code ?? 'failed', message: error.message, ts: Date.now() } });
      this.changed('vaults');
      throw error;
    }
  }

  /** BTC vaults of the app (sale payouts and fuel), ready to spend. */
  btcVaults() {
    return this.vaults.rows().filter(r => BTC_PURPOSES.has(r.purpose) && r.state === 'ready' && r.coin && !r.items.length && !r.needsRevault);
  }

  /** A fuel vault address to send BTC to (a waiting one from the last day, or a fresh one). */
  fuelAddress() {
    const waiting = this.vaults.rows().find(r => r.purpose === 'fuel' && r.state === 'waiting' && Date.now() - r.created < 24 * 3600_000 && !r.successor);
    const v = waiting ? this.vaults.view(waiting) : this.vaults.create({ purpose: 'fuel' });
    return { vaultId: v.vaultId, address: v.address };
  }

  /** One spend of a BTC vault into FEE_COINS fresh fee coins and a successor fuel vault with the rest. */
  async #makeFeeCoins({ minEach = 5000, exclude = null } = {}) {
    if (this.making) return this.making;
    this.making = (async () => {
      const rates = await this.chain.feerates();
      const feerate = Math.max(1, Math.ceil(rates.normal));
      const fast = Math.max(feerate, Math.ceil(rates.fast ?? rates.normal));
      // One fee coin pays a move at twice today's fast rate and tops the item up to its reserve target.
      const each = Math.max(minEach, 5000, Math.ceil(fast * 2 * (4 * 10 + 2 + 164 + 4000 + FEE_INPUT_WEIGHT + 2 * outputWeight(Buffer.alloc(34))) / 4) + this.#reserveTarget());
      const candidates = this.btcVaults().filter(r => r.id !== exclude && r.coin.confirmed)
        .sort((a, b) => (a.purpose === 'fuel' ? 0 : 1) - (b.purpose === 'fuel' ? 0 : 1) || b.coin.value - a.coin.value);
      for (const row of candidates) {
        const lock = this.vaults.lock(row.id);
        const p2wpkh = outputWeight(Buffer.alloc(22)), p2wsh = outputWeight(Buffer.alloc(34));
        const fixed = 4 * 10 + 2 + 164 + lock.witnessWeight();
        let n = FEE_COINS;
        while (n > 0 && row.coin.value < n * each + Math.ceil(feerate * (fixed + n * p2wpkh) / 4)) n--;
        if (!n) continue;
        const feeNoRest = Math.ceil(feerate * (fixed + n * p2wpkh) / 4);
        const feeRest = Math.ceil(feerate * (fixed + n * p2wpkh + p2wsh) / 4);
        let rest = row.coin.value - n * each - feeRest;
        const keys = Array.from({ length: n }, () => this.feeCoins.fresh());
        const tx = new Tx();
        tx.addInput(row.coin.txid, row.coin.vout, 0);
        for (const k of keys) tx.addOutput(BigInt(each), fromHex(k.script));
        let next = null;
        if (rest >= 10_000) { next = this.vaults.create({ purpose: 'fuel' }); this.vaults.update(next.vaultId, { successor: row.id }); tx.addOutput(BigInt(rest), addressScript(next.address, this.net)); }
        else { const extra = row.coin.value - n * each - feeNoRest; tx.outputs[n - 1].value += BigInt(Math.max(0, extra)); }
        this.vaults.update(row.id, { state: 'moving' });
        try {
          const { sol } = await this.grinder.run({ lock, tx, index: 0, amount: BigInt(row.coin.value), label: 'fuel-' + row.id });
          tx.inputs[0].witness = lock.witness(tx, 0, BigInt(row.coin.value), sol);
          this.vaults.update(row.id, { revealed: true });
          const txid = await this.chain.broadcast(hex(tx.serialize()));
          keys.forEach((k, i) => this.feeCoins.expect(k.address, { txid, vout: i, value: Number(tx.outputs[i].value) }));
          this.vaults.update(row.id, { state: 'spent', spentBy: txid, movedTo: 'fee-coins' });
          if (next) this.vaults.update(next.vaultId, { state: 'ready', coin: { txid, vout: n, value: rest, confirmed: false } });
          this.changed('vaults');
          return { txid, coins: n };
        } catch (error) {
          for (const k of keys) this.feeCoins.drop(k.address);
          this.vaults.update(row.id, { state: 'ready' });
          this.log(`fee coins from ${row.id}: ${error.message}`);
          throw error;
        }
      }
      return null;
    })().finally(() => { this.making = null; });
    return this.making;
  }

  /** Keeps two fee coins ready while the person funded a fuel vault. */
  async #topUpFuel() {
    if (this.feeCoins.ready().length >= 2 || !this.btcVaults().some(r => r.purpose === 'fuel' && r.coin.confirmed)) return;
    await this.#makeFeeCoins().catch(e => this.log(`fuel: ${e.message}`));
  }

  needsRevault(vaultId, reason) {
    const row = this.vaults.row(vaultId);
    this.vaults.update(vaultId, { state: 'ready', revealed: true, needsRevault: { reason, since: Date.now(), relist: row.listing ? { price: row.listing.price, payout: row.listing.payout } : null }, listing: null });
    this.#bookSend({ t: 'delist', v: 1, net: this.net, ids: row.listing ? [row.listing.id] : [], ts: Date.now() });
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

  #tradeCost(price, feerate, coinScript, coinCount, reserve = 0) {
    const fee = feeFor(price, this.config.feeBps);
    const weight = 4 * 10 + 2 + 164 + 3950 + coinCount * buyerInputWeight(coinScript) + 4 * outputWeight(Buffer.alloc(34));
    return { price, fee: fee >= DUST ? fee : 0, reserve, networkFee: Math.ceil(feerate * weight / 4) };
  }

  #reserve(reserve) {
    if (reserve === undefined || reserve === null) return this.#reserveTarget();
    if (!int(reserve, 0, MAX_RESERVE)) throw err('invalid_argument', `reserve 0 to ${MAX_RESERVE} sats`);
    return reserve;
  }

  #change(change, payer) {
    if (change === undefined || change === null) return payer.address;
    addressScript(change, this.net);
    return change;
  }

  async quote({ listingIds, payer, feerate, reserve, coinType, marked }) {
    payer = this.#payer(payer); feerate = await this.#feerate(feerate); reserve = this.#reserve(reserve);
    // coinType 'p2wpkh': price the buy for a TAP Wallet vault pay coin (P2WPKH) instead of the payer's own coin type.
    const script = coinType === 'p2wpkh' ? '0014' + '00'.repeat(20) : hex(addressScript(payer.address, this.net));
    const rows = listingIds.map(id => this.book.get(id)).filter(Boolean);
    let price = 0, fee = 0, networkFee = 0;
    for (const l of rows) { const c = this.#tradeCost(l.price, feerate, script, 1); price += c.price; fee += c.fee; networkFee += c.networkFee; }
    const reserves = reserve * rows.length;
    const needs = rows.map(l => { const c = this.#tradeCost(l.price, feerate, script, 1); return c.price + c.fee + c.networkFee + reserve; }).sort((a, b) => b - a);
    const total = price + fee + networkFee + reserves;
    const target = total + 1000 * rows.length;
    const values = list => list.map(c => c.value).sort((a, b) => b - a);
    const covers = list => needs.every((n, i) => (values(list)[i] ?? 0) >= n);
    // Largest coins first; stop as soon as they pay each listing, or once no unchecked coin could pay one alone and
    // the split question (enough BTC in total?) is settled either way.
    // Coins of inscription size (10,000 sats or less) are nearly all mints and inscriptions: they do not keep the split
    // question open, or a wallet of mints would still cost a lookup per mint.
    const coins = await this.chain.cleanCoins(payer.address, { enough: ({ clean, next, pending }) => {
      if (covers(clean)) return true;
      if (next >= (needs.at(-1) ?? 0)) return false;
      const sum = clean.reduce((a, c) => a + c.value, 0);
      const open = pending.reduce((a, c) => a + (c.value > POSTAGE_MAX ? c.value : 0), 0);
      return sum >= target || sum + open < target;
    } });
    const sorted = values(coins);
    const coinsOk = covers(coins);
    const needsSplit = !coinsOk && sorted.reduce((a, b) => a + b, 0) >= target;
    // freeUp: plain BTC alone does not pay, but together with the inscriptions marked spendable in TAP Wallet it does.
    let freeUp = false;
    if (!coinsOk && !needsSplit && coinType !== 'p2wpkh' && Array.isArray(marked) && marked.length && needs.length) {
      const own = await this.#markedCoins(payer, marked);
      // Freeing inscriptions can use every plain coin: check the rest too (each answer is remembered).
      const plain = (await this.chain.cleanCoins(payer.address)).filter(c => !this.buyer.busyCoins().has(`${c.txid}:${c.vout}`)).map(c => ({ ...c, script: c.script ?? script }));
      freeUp = !!planFreeUp({ script, marked: own, plain, amounts: needs, feerate });
    }
    return { total, price, fee, networkFee, reserve: reserves, feerate, amounts: needs, coinsOk, needsSplit, freeUp, missing: rows.length !== listingIds.length,
      busy: rows.some(l => l.busy) };
  }

  /** A buy whose payment coin (a fresh TAP Wallet vault pay coin) waits for its confirmation: it starts by itself. */
  #queueFunding(args, cost) {
    const tid = randomBytes(16).toString('hex');
    const listing = this.book.get(args.listingId);
    this.funding.set(tid, { tid, args: { ...args, tid }, ts: Date.now(), listing: { id: listing.id, price: listing.price, item: listing.item, seller: listing.seller }, cost, hold: null });
    this.#askHold(this.funding.get(tid)).catch(e => this.log(`hold: ${e.message}`));
    this.changed('trades');
    return this.#fundingView(this.funding.get(tid));
  }

  /** Reserve the listing with the seller while the payment coin confirms (PROTOCOL.md "Hold"): the payment coin is
   * the unconfirmed coin at the payer address that covers this buy. Repeated every few minutes until the take. */
  async #askHold(f) {
    if (f.error || !f.listing.seller) return;
    const need = f.cost.price + f.cost.fee;
    const coins = (await this.chain.utxos(f.args.payer.address)).filter(c => c.value >= need).sort((a, b) => Number(a.confirmed) - Number(b.confirmed) || a.value - b.value);
    const coin = coins[0];
    if (!coin || !this.funding.has(f.tid)) return;
    if (!f.joined) { await this.link.join(f.listing.seller); f.joined = true; }
    f.hold = { ...(f.hold ?? {}), state: f.hold?.state === 'held' ? 'held' : 'asking', asked: Date.now(), coin: `${coin.txid}:${coin.vout}` };
    this.link.send(f.listing.seller, f.listing.seller, { t: 'hold', tid: f.tid, listing: f.listing.id, price: f.listing.price,
      coin: { txid: coin.txid, vout: coin.vout, value: coin.value } });
    this.changed('trades');
  }

  #onHoldReply(f, p) {
    if (p.t === 'held') {
      f.hold = { ...(f.hold ?? {}), state: 'held', until: Number.isSafeInteger(p.until) ? p.until : null };
    } else {
      const code = String(p.code ?? 'refused');
      if (code === 'bad_coins' && f.hold?.state !== 'held') { f.hold = { ...(f.hold ?? {}), state: 'asking' }; this.changed('trades'); return; }
      f.hold = { ...(f.hold ?? {}), state: 'refused' };
      f.error = { code, message: code === 'busy' ? 'someone else is buying this right now' : code === 'expired' ? 'the reservation ran out before your payment confirmed' : String(p.message ?? code).slice(0, 200) };
      this.#leaveHold(f);
    }
    this.changed('trades');
  }

  #leaveHold(f) { if (f.joined) { f.joined = false; this.link.leave(f.listing.seller).catch(() => {}); } }

  #fundingView(f) {
    return { tid: f.tid, side: 'buy', listing: f.listing, price: f.listing.price, fee: f.cost.fee, networkFee: f.cost.networkFee,
      state: f.error ? 'failed' : 'funding', error: f.error ?? null, ts: f.ts, to: f.args.to ?? 'market', payer: f.args.payer.address, txid: null,
      funding: true, payTx: f.hold?.coin?.split(':')[0] ?? null, reserved: f.hold?.state === 'held', reservedUntil: f.hold?.state === 'held' ? f.hold.until ?? null : null,
      ...(f.args.freed ? { freed: true } : {}) };
  }

  async retryFunding() {
    for (const f of this.funding.values()) {
      if (f.error) { if (Date.now() - f.ts > 3600_000 * 3) this.funding.delete(f.tid); continue; }
      if (Date.now() - f.ts > 2 * 3600_000) { f.error = { code: 'expired', message: 'the payment did not confirm in 2 hours' }; this.changed('trades'); continue; }
      try {
        await this.buy({ ...f.args, waitForCoins: false, payTx: f.hold?.coin?.split(':')[0] });
        this.funding.delete(f.tid);
        this.#leaveHold(f);
        this.changed('trades');
      } catch (error) {
        if (error.code === 'bad_coins') {
          // Still confirming: keep the reservation alive (a seller restart forgets it) and retry it if it was not taken.
          if (f.hold?.state !== 'held' || Date.now() - (f.hold.asked ?? 0) > 5 * 60_000) await this.#askHold(f).catch(e => this.log(`hold: ${e.message}`));
          continue;
        }
        f.error = { code: error.code ?? 'failed', message: error.message }; this.changed('trades');
      }
    }
  }

  cancelFunding(tid) {
    const f = this.funding.get(tid);
    if (!f) return null;
    if (f.hold && f.listing.seller) this.link.send(f.listing.seller, f.listing.seller, { t: 'cancel', tid });
    this.#leaveHold(f);
    this.funding.delete(tid); this.changed('trades');
    return { ...this.#fundingView(f), state: 'cancelled' };
  }

  async buy({ listingId: id, payer, to, change, reserve, feerate, waitForCoins = false, tid, freed, payTx }) {
    payer = this.#payer(payer); feerate = await this.#feerate(feerate); reserve = this.#reserve(reserve); change = this.#change(change, payer);
    const listing = this.book.get(id);
    if (!listing || listing.verified !== true) throw err('not_found', 'listing not available');
    if (listing.own) throw err('conflict', 'that is your own listing');
    if (!listing.online) throw err('offline', 'the seller is offline right now');
    if (listing.busy && this.funding.get(tid)?.hold?.state !== 'held') throw err('busy', 'someone else is buying this right now');
    const script = hex(addressScript(payer.address, this.net));
    const cost = this.#tradeCost(listing.price, feerate, script, 1);
    let coins = await this.buyer.pickCoins(payer, cost.price + cost.fee + cost.networkFee + reserve, { exclude: this.buyer.busyCoins() });
    if (coins && coins.length > 1) {
      const c2 = this.#tradeCost(listing.price, feerate, script, coins.length);
      coins = await this.buyer.pickCoins(payer, c2.price + c2.fee + c2.networkFee + reserve, { exclude: this.buyer.busyCoins() });
    }
    if (!coins && waitForCoins) {
      const need = cost.price + cost.fee + cost.networkFee + reserve;
      const all = await this.chain.utxos(payer.address);
      if (all.reduce((a, c) => a + c.value, 0) < need) throw err('bad_coins', 'the payment coin does not cover this buy');
      return { trade: this.#queueFunding({ listingId: id, payer, to, change, reserve, feerate, ...(freed ? { freed: true } : {}) }, cost) };
    }
    if (!coins) throw err('bad_coins', 'not enough confirmed plain bitcoin in TAP Wallet for this buy');
    const trade = await this.buyer.start({ listing, payer, to: await this.#to(to), change, reserve, feerate, coins, ...(tid ? { tid } : {}),
      ...(typeof payTx === 'string' && /^[a-f0-9]{64}$/.test(payTx) ? { payTx } : {}) });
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

  async buyMany({ listingIds, payer, to, change, reserve, feerate, marked }) {
    if (!Array.isArray(listingIds) || !listingIds.length || listingIds.length > 20) throw err('invalid_argument', '1 to 20 listings');
    const dest = this.#toList(to, listingIds.length);
    payer = this.#payer(payer); feerate = await this.#feerate(feerate); reserve = this.#reserve(reserve);
    if (Array.isArray(change) ? change.length !== listingIds.length : (listingIds.length > 1 && change != null && change !== payer.address)) throw err('invalid_argument', 'one change address per item: pass change as a list');
    const trades = [], failed = [];
    for (let i = 0; i < listingIds.length; i++) {
      try { trades.push((await this.buy({ listingId: listingIds[i], payer, to: dest[i], change: Array.isArray(change) ? change[i] : change, reserve, feerate })).trade); }
      catch (error) { failed.push({ listingId: listingIds[i], code: error.code ?? 'failed', message: error.message }); }
    }
    if (!trades.length && failed.some(f => f.code === 'bad_coins')) {
      const script = hex(addressScript(payer.address, this.net));
      const amounts = listingIds.map(id => this.book.get(id)).filter(Boolean).map(l => { const c = this.#tradeCost(l.price, feerate, script, 1); return c.price + c.fee + c.networkFee + reserve; });
      return { trades: [], failed, split: await this.splitPsbt({ payer, amounts, feerate, marked }) };
    }
    return { trades, failed };
  }

  async sweep({ slug, count, maxPrice, payer, to, change, reserve, feerate, marked }) {
    if (!int(count, 1, 20)) throw err('invalid_argument', 'count 1 to 20');
    if (!int(maxPrice, DUST)) throw err('invalid_argument', 'maxPrice in sats');
    const pick = this.book.listings({ slug, online: true, includeOwn: false }).filter(l => l.price <= maxPrice && !l.busy).sort((a, b) => a.price - b.price).slice(0, count);
    if (!pick.length) throw err('not_found', 'no online listing under that price');
    const dest = Array.isArray(to) ? to.slice(0, pick.length) : to;
    return this.buyMany({ listingIds: pick.map(l => l.id), payer, to: dest, change: Array.isArray(change) ? change.slice(0, pick.length) : change, reserve, feerate, marked });
  }

  /**
   * A PSBT that splits the payer's plain coins into one coin per buy (signed by TAP Wallet, broadcast by the page).
   * marked: outpoints ("txid:vout") of coins whose inscription the person marked spendable in TAP Wallet. They are
   * used only when plain coins do not pay, and each inscription stays at the payer's address in its own small output.
   */
  async splitPsbt({ payer, amounts, feerate, marked }) {
    payer = this.#payer(payer); feerate = await this.#feerate(feerate);
    if (!Array.isArray(amounts) || !amounts.length || amounts.length > 20 || !amounts.every(a => int(a, DUST))) throw err('invalid_argument', '1 to 20 amounts in sats');
    const script = addressScript(payer.address, this.net);
    const busy = this.buyer.busyCoins();
    const plain = (await this.chain.cleanCoins(payer.address)).filter(c => !busy.has(`${c.txid}:${c.vout}`))
      .map(c => ({ ...c, script: c.script ?? hex(script) }));
    const own = Array.isArray(marked) && marked.length ? await this.#markedCoins(payer, marked) : [];
    const plan = planFreeUp({ script, marked: own, plain, amounts, feerate });
    if (!plan) throw err('bad_coins', own.length ? 'not enough bitcoin, even with the inscriptions marked spendable' : 'not enough plain bitcoin');
    const psbt = new bitcoin.Psbt({ network: networkOf(this.net) });
    for (const c of plan.inputs) {
      psbt.addInput({ hash: c.txid, index: c.vout, sequence: 0xfffffffd, witnessUtxo: { script: Buffer.from(fromHex(c.script)), value: c.value } });
    }
    for (const o of plan.outputs) psbt.addOutput({ script: Buffer.from(script), value: o.value });
    const kept = plan.outputs.filter(o => o.kind === 'keep').length;
    return { psbt: psbt.toBase64(), outputs: amounts.length, kept, networkFee: plan.networkFee };
  }

  /** The payer's coins among `marked` that carry inscriptions, with every inscription's sat offset (checked on ord). */
  async #markedCoins(payer, marked) {
    if (!Array.isArray(marked) || marked.length > 50) throw err('invalid_argument', 'at most 50 marked coins');
    const busy = this.buyer.busyCoins();
    const confirmed = new Map((await this.chain.utxos(payer.address)).filter(c => c.confirmed).map(c => [`${c.txid}:${c.vout}`, c]));
    const out = [];
    for (const outpoint of new Set(marked)) {
      if (typeof outpoint !== 'string' || !/^[0-9a-f]{64}:\d+$/.test(outpoint)) throw err('invalid_argument', 'marked coins are txid:vout');
      const coin = confirmed.get(outpoint);
      if (!coin || busy.has(outpoint)) continue;
      let o;
      try { o = await this.chain.output(outpoint); } catch { continue; }
      // Runes would follow the first output: such a coin is never used. A coin without inscriptions is a plain coin.
      if (o.spent || o.address !== payer.address || o.value !== coin.value || o.runes !== false || !o.inscriptions.length) continue;
      const offsets = [];
      for (const id of o.inscriptions) {
        const info = await this.chain.inscription(id).catch(() => null);
        if (!info?.satpoint?.startsWith(outpoint + ':')) { offsets.length = 0; break; }
        offsets.push(Number(info.satpoint.slice(outpoint.length + 1)));
      }
      if (offsets.length !== o.inscriptions.length || offsets.some(x => !(x >= 0 && x < coin.value))) continue;
      out.push({ txid: coin.txid, vout: coin.vout, value: coin.value, script: o.script, offsets });
    }
    return out;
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
    const peers = this.transport.peerCount(), rs = this.transport.relayStats?.() ?? null;
    const relayed = Number.isSafeInteger(rs?.relay_connections) ? rs.relay_connections : 0;
    return {
      running: true, net: this.net, identity: this.self, peers, homeRouter: this.homeRouter,
      homeRouterConfigured: typeof readSettings(this.dataDir).homeRouter === 'boolean',
      relay: { direct: Math.max(0, peers - relayed), relayed },
      selling: { online: this.transport.peerCount() > 0, listed: rows.filter(r => r.state === 'listed').length,
        busy: this.seller.busyIds().length, queue: this.seller.queueLength() },
      grinder: { threads: this.grinder.threads, rate: Math.round(this.grinder.rate) },
      funds: this.funds(),
      usd: this.btcUsd ? { btc: this.btcUsd.usd, ts: this.btcUsd.ts } : null,
      config: { feeBps: this.config.feeBps, feeAddress: feeAddressFor(this.config, this.net), feeXpub: !!this.config.feeXpub?.[this.net], seq: this.config.seq },
      book: { listings: this.book.size },
      warnings: rows.filter(r => r.needsRevault?.error).map(r => ({ vaultId: r.id, code: 'revault', message: r.needsRevault.error })),
    };
  }

  /** The app's BTC: vaults (sale payouts, fuel) and fee coins. */
  funds() {
    const vaults = this.vaults.rows().filter(r => BTC_PURPOSES.has(r.purpose) && r.coin && ['ready', 'moving'].includes(r.state))
      .map(r => ({ vaultId: r.id, address: r.address, purpose: r.purpose, value: r.coin.value, confirmed: !!r.coin.confirmed, state: r.state, moveError: r.moveError ?? null }));
    return { vaults, sats: vaults.reduce((a, v) => a + v.value, 0), feeCoins: this.feeCoins.stats(), reserve: this.#reserveTarget() };
  }

  setReserve({ reserve }) {
    if (!int(reserve, 0, MAX_RESERVE)) throw err('invalid_argument', `reserve 0 to ${MAX_RESERVE} sats`);
    updateSettings(this.dataDir, { reserve });
    this.changed('status');
    return { reserve };
  }

  homeRouterMode(enable) {
    const result = homeRouterSetting(this.dataDir, enable);
    if (enable !== undefined) this.changed('status');
    return result;
  }

  async myItems() {
    const out = { ready: [], listed: [], moving: [], incoming: [] };
    for (const row of this.vaults.rows()) {
      if (row.state === 'spent' || BTC_PURPOSES.has(row.purpose)) continue;
      const v = this.vaults.view(row);
      let item = null;
      // A sent item still on its way (reported by the page) shows before its coin is seen.
      const itemIds = row.items.length ? row.items : row.state === 'waiting' && row.sent?.itemId ? [row.sent.itemId] : [];
      if (itemIds.length) {
        const c = await this.collections.classify(itemIds[0]).catch(() => null);
        const meta = await this.chain.inscription(itemIds[0]).catch(() => null);
        item = { id: itemIds[0], number: meta?.number ?? null, ...(c?.name ? { name: c.name } : {}), ...(c?.rank ? { rank: c.rank, of: c.of } : {}), art: c?.art ?? null, collection: c?.collection ?? OTHER, attrs: c?.attrs ?? [],
          outpoint: row.coin ? `${row.coin.txid}:${row.coin.vout}` : null, value: row.coin?.value ?? null, count: Math.max(1, row.items.length) };
      }
      const holding = { vaultId: v.vaultId, address: v.address, item, outpoint: item?.outpoint ?? null, value: row.coin?.value ?? null,
        listing: row.listing ? this.#ownListingView(row) : null, state: row.state, confirmed: !!row.coin?.confirmed,
        needsRevault: row.needsRevault ? { reason: row.needsRevault.reason, error: row.needsRevault.error ?? null } : null,
        moveError: row.moveError ?? null, movedBy: row.state === 'spent' ? row.spentBy : null };
      // An empty move-in address is not an incoming item: nothing was sent yet (the wallet send may never happen).
      // It stays watched and shows up here once a coin arrives.
      if (row.state === 'waiting') {
        // Sent from TAP Wallet within the last 2 hours: on its way (the coin is not seen yet).
        if (row.sent && Date.now() - row.sent.ts < 2 * 3600_000) out.incoming.push({ ...holding, sentTxid: row.sent.txid });
        continue;
      }
      if (row.state === 'ready' && row.coin && !row.coin.confirmed) out.incoming.push(holding);
      else if (row.state === 'moving') out.moving.push(holding);
      else if (row.state === 'listed' || row.state === 'trading') out.listed.push(holding);
      else out.ready.push(holding);
    }
    return out;
  }

  trades({ active } = {}) {
    const rows = [...[...this.funding.values()].map(f => this.#fundingView(f)), ...this.buyer.trades().map(t => this.buyer.view(t)),
      ...this.seller.trades().map(t => ({ tid: t.tid, side: 'sell', listing: { id: t.listingId }, price: t.price, fee: t.fee ?? null,
        networkFee: t.networkFee ?? null, state: t.state, txid: t.txid ?? null, error: t.error ?? null, ts: t.ts }))];
    return { rows: (active ? rows.filter(r => !['failed', 'cancelled', 'confirmed'].includes(r.state)) : rows).sort((a, b) => b.ts - a.ts) };
  }
}
