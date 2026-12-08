// The take protocol (PROTOCOL.md "Trade"): the seller side answers takes for its own listings, grinds and broadcasts;
// the buyer side asks, checks the seller's PSBT, hands it to TAP Wallet (through the page) and returns the signatures.
// All messages of a trade travel sealed on the seller's channel qord/v1/t/<seller>.
import { randomBytes } from 'node:crypto';
import * as bitcoin from 'bitcoinjs-lib';
import { Tx } from '@qord/vault-core';
import { buildTrade, toPsbt, checkSkeleton, checkBuyerSigned, finalTx, scriptType, feeFor, DUST, MAX_RESERVE, networkOf } from './tradetx.js';
import { feeAddressFor, feeAddressesOk } from './feeaddr.js';

export const TAKE_TTL = 15 * 60_000;
export const PSBT_TTL = 10 * 60_000;
// A reservation while the buyer's payment coin confirms (PROTOCOL.md "Hold"): at most this long from the first hold.
export const HOLD_MAX = 45 * 60_000;
// After the payment coin confirms the buyer has this long to take; the seller re-checks the coin every HOLD_CHECK.
export const HOLD_AFTER_CONFIRM = 5 * 60_000;
const HOLD_CHECK = 60_000;
const REPLY_WAIT = 60_000;
const hex64 = /^[a-f0-9]{64}$/;
const tidRe = /^[a-f0-9]{32}$/;
const int = (v, min = 0, max = 21e14) => Number.isSafeInteger(v) && v >= min && v <= max;
const err = (code, message) => Object.assign(new Error(message), { code });
export const tradeChannel = seller => 'qord/v1/t/' + seller;
export const psbtTxid = psbt => bitcoin.Transaction.fromBuffer(psbt.data.getTransaction()).getId();

/** Shared plumbing: sealed send/receive on trade channels, joined while needed. */
export class TradeLink {
  #joined = new Map();   // channel -> refcount
  constructor({ transport, sealer, self, log }) { Object.assign(this, { transport, sealer, self, log }); }
  async join(seller) {
    const ch = tradeChannel(seller);
    const n = this.#joined.get(ch) ?? 0;
    this.#joined.set(ch, n + 1);
    if (!n) await this.transport.join(ch, { maxReceiveBytes: 65536, powDifficulty: 8 });
  }
  async leave(seller) {
    const ch = tradeChannel(seller);
    const n = (this.#joined.get(ch) ?? 1) - 1;
    if (n > 0) { this.#joined.set(ch, n); return; }
    this.#joined.delete(ch);
    if (seller !== this.self) await this.transport.leave(ch).catch(() => {});
  }
  send(seller, to, plain) {
    const box = this.sealer.seal({ ...plain, from: this.self }, to);
    return this.transport.send(tradeChannel(seller), { t: 'sealed', to, box });
  }
  /** Opened plaintext of an envelope addressed to us, or null. */
  open(env) {
    const m = env.message;
    if (env.from === this.self || m?.t !== 'sealed' || m.to !== this.self || typeof m.box !== 'string') return null;
    const p = this.sealer.open(m.box);
    if (!p || p.from !== env.from || typeof p.t !== 'string' || !tidRe.test(p.tid ?? '')) return null;
    return p;
  }
}

/** Seller side. */
export class SellerDesk {
  #active = new Map();      // listingId -> trade
  #waiting = new Map();     // listingId -> [take]
  #byTid = new Map();
  #abandoned = new Map();   // buyer -> [ts]
  #holds = new Map();       // listingId -> {tid, buyer, coin, first, until, timer}
  constructor(ctx) { this.ctx = ctx; }   // {net, link, chain, vaults, grinder, market, log, onChange}

  /** Listings being bought right now (a trade or a reservation): nobody else can start buying them. */
  busyIds() { return [...new Set([...this.#active.keys(), ...this.#holds.keys()])]; }
  holds() { return [...this.#holds.entries()].map(([listingId, h]) => ({ listingId, buyer: h.buyer, until: h.until })); }
  queueLength() { return [...this.#waiting.values()].reduce((a, l) => a + l.length, 0) + this.ctx.grinder.length; }
  trades() { return [...this.#byTid.values()]; }

  async onMessage(p, from) {
    const t = this.#byTid.get(p.tid);
    if (p.t === 'take') return this.#onTake(p, from);
    if (p.t === 'hold') return this.#onHold(p, from);
    if (p.t === 'cancel') { const h = [...this.#holds.entries()].find(([, x]) => x.tid === p.tid && x.buyer === from); if (h) this.#dropHold(h[0], 'cancelled'); }
    if (!t || t.buyer !== from) return;
    if (p.t === 'signed') return this.#onSigned(t, p);
    if (p.t === 'cancel') return this.#end(t, 'cancelled', 'buyer cancelled');
  }

  #refuse(from, tid, code, message) { this.ctx.link.send(this.ctx.link.self, from, { t: 'refuse', tid, code, message }); }

  async #onTake(p, from) {
    const { market, net } = this.ctx;
    const tid = p.tid;
    if (this.#byTid.has(tid)) return;
    if (!hex64.test(p.listing ?? '') || !int(p.price, 546) || !int(p.feerate, 1, 2000) || !Array.isArray(p.coins) ||
      !p.coins.length || p.coins.length > 20 || typeof p.to !== 'string' || typeof p.change !== 'string' || !int(p.exp, 1) || !int(p.reserve ?? 0, 0, MAX_RESERVE) ||
      typeof p.feeAddress !== 'string') {
      return this.#refuse(from, tid, 'bad_request', 'malformed take');
    }
    if (p.exp < Date.now()) return this.#refuse(from, tid, 'expired', 'take expired');
    const row = market.ownListing(p.listing);
    if (!row) return this.#refuse(from, tid, 'delisted', 'not listed');
    if (row.listing.price !== p.price) return this.#refuse(from, tid, 'price_changed', `price is ${row.listing.price}`);
    const cfg = market.config;
    if (p.feeBps !== cfg.feeBps || !feeAddressesOk(cfg, net).includes(p.feeAddress)) return this.#refuse(from, tid, 'config_mismatch', JSON.stringify({ feeBps: cfg.feeBps, seq: cfg.seq }));
    const recent = (this.#abandoned.get(from) ?? []).filter(ts => Date.now() - ts < 24 * 3600_000);
    if (recent.length >= 6) return this.#refuse(from, tid, 'rate_limited', 'too many abandoned takes');
    const mine = [...this.#waiting.values()].flat().filter(x => x.buyer === from).length + [...this.#active.values()].filter(x => x.buyer === from).length;
    if (mine >= 3) return this.#refuse(from, tid, 'rate_limited', 'too many takes waiting');
    const take = { tid, buyer: from, listingId: p.listing, vaultId: row.id, price: p.price, feerate: p.feerate, coins: p.coins,
      to: p.to, change: p.change, reserve: p.reserve ?? 0, feeAddress: p.feeAddress, exp: p.exp, state: 'queued', ts: Date.now(), side: 'sell' };
    if (this.#active.get(p.listing)?.buyer === from) return this.#refuse(from, tid, 'rate_limited', 'one take per listing');
    // One buyer at a time: while another buyer trades or holds a reservation, the listing is not for sale.
    if (this.#active.has(p.listing)) return this.#refuse(from, tid, 'busy', 'someone else is buying this right now');
    const hold = this.#holds.get(p.listing);
    if (hold && hold.buyer !== from) return this.#refuse(from, tid, 'busy', 'someone else is buying this right now');
    if (hold) this.#dropHold(p.listing, null, true);
    this.#byTid.set(tid, take);
    this.#start(take);
  }

  /** A buyer reserves a listing while its payment coin confirms. The coin must exist (mempool or chain), be unspent
   * and cover price + market fee; one reservation per buyer per seller; it ends at the take, a cancel, a delist or
   * HOLD_MAX after the first hold. A reservation that runs out without a take counts as an abandoned take. */
  async #onHold(p, from) {
    const { market, chain } = this.ctx;
    const tid = p.tid, c = p.coin;
    if (!hex64.test(p.listing ?? '') || !int(p.price, 546) || !c || !hex64.test(c.txid ?? '') || !int(c.vout, 0, 1e6) || !int(c.value, 1)) {
      return this.#refuse(from, tid, 'bad_request', 'malformed hold');
    }
    const row = market.ownListing(p.listing);
    if (!row) return this.#refuse(from, tid, 'delisted', 'not listed');
    if (row.listing.price !== p.price) return this.#refuse(from, tid, 'price_changed', `price is ${row.listing.price}`);
    const taken = () => (this.#active.has(p.listing) && this.#active.get(p.listing).buyer !== from) ||
      (this.#holds.has(p.listing) && this.#holds.get(p.listing).buyer !== from);
    if (taken()) return this.#refuse(from, tid, 'busy', 'someone else is buying this right now');
    const recent = (this.#abandoned.get(from) ?? []).filter(ts => Date.now() - ts < 24 * 3600_000);
    if (recent.length >= 6) return this.#refuse(from, tid, 'rate_limited', 'too many abandoned takes');
    if ([...this.#holds.entries()].some(([id, h]) => id !== p.listing && h.buyer === from)) return this.#refuse(from, tid, 'rate_limited', 'one reservation per seller');
    const outpoint = `${c.txid}:${c.vout}`;
    if ([...this.#holds.entries()].some(([id, h]) => id !== p.listing && h.coin === outpoint)) return this.#refuse(from, tid, 'bad_coins', 'that coin already reserves another listing');
    const need = p.price + feeFor(p.price, market.config.feeBps);
    let coin;
    try { coin = await chain.mempoolCoin(c.txid, c.vout); } catch { coin = null; }
    if (!coin || coin.spent || coin.value !== c.value || coin.value < need) return this.#refuse(from, tid, 'bad_coins', 'the payment coin is missing, spent or too small');
    // Only a payment that is still confirming reserves (an idle coin would let one coin block listings forever).
    const renewing = this.#holds.get(p.listing)?.buyer === from && this.#holds.get(p.listing)?.coin === outpoint;
    if (coin.confirmed && !renewing) return this.#refuse(from, tid, 'bad_coins', 'the payment coin is already confirmed: buy now instead');
    if (taken()) return this.#refuse(from, tid, 'busy', 'someone else is buying this right now');
    if (!market.ownListing(p.listing)) return this.#refuse(from, tid, 'delisted', 'not listed');
    const old = this.#holds.get(p.listing);
    if (old) clearTimeout(old.timer);
    const first = old?.buyer === from ? old.first : Date.now();
    const hold = { tid, buyer: from, coin: outpoint, first, until: first + HOLD_MAX, confirmedAt: old?.confirmedAt ?? null };
    hold.timer = setInterval(() => this.#checkHold(p.listing, hold).catch(() => {}), HOLD_CHECK); hold.timer.unref?.();
    this.#holds.set(p.listing, hold);
    this.ctx.link.send(this.ctx.link.self, from, { t: 'held', tid, until: hold.until });
    if (!old) this.ctx.onChange('trades');
  }

  /** Every minute: the coin must stay unspent; once it confirms the buyer has HOLD_AFTER_CONFIRM to take. */
  async #checkHold(listingId, hold) {
    if (this.#holds.get(listingId) !== hold) return clearInterval(hold.timer);
    if (Date.now() > hold.until) return this.#dropHold(listingId, 'expired');
    const [txid, vout] = hold.coin.split(':');
    const coin = await this.ctx.chain.mempoolCoin(txid, Number(vout)).catch(() => undefined);
    if (this.#holds.get(listingId) !== hold || coin === undefined) return;
    if (!coin || coin.spent) return this.#dropHold(listingId, 'bad_coins');
    if (coin.confirmed && !hold.confirmedAt) hold.confirmedAt = Date.now();
    if (hold.confirmedAt) hold.until = Math.min(hold.until, hold.confirmedAt + HOLD_AFTER_CONFIRM);
  }

  /** End a reservation. Only one that ran out without a take ('expired') counts as abandoned: a cancel frees the
   * listing early (good), and a spent coin may be an honest wallet's doing. quiet = converted into a take. */
  #dropHold(listingId, why = null, quiet = false) {
    const h = this.#holds.get(listingId);
    if (!h) return;
    clearInterval(h.timer);
    this.#holds.delete(listingId);
    if (why === 'expired') this.#abandoned.set(h.buyer, [...(this.#abandoned.get(h.buyer) ?? []), Date.now()].slice(-20));
    if (why && why !== 'cancelled') this.#refuse(h.buyer, h.tid, why, why === 'expired' ? 'the reservation ran out' : 'the payment coin was spent');
    if (!quiet) this.ctx.onChange('trades');
  }

  async #start(take) {
    const { vaults, chain, grinder, market, link, net } = this.ctx;
    this.#active.set(take.listingId, take);
    this.ctx.onChange('trades');
    try {
      const row = vaults.row(take.vaultId);
      if (row.state !== 'listed') throw err('delisted', 'not listed');
      // The buyer's coins: confirmed, unspent, plain, as described.
      for (const c of take.coins) {
        if (!hex64.test(c.txid ?? '') || !int(c.vout, 0, 1e6) || !int(c.value, 1) || typeof c.script !== 'string' || !/^[a-f0-9]{2,200}$/.test(c.script) ||
          !['p2tr', 'p2wpkh', 'p2sh'].includes(scriptType(c.script))) throw err('bad_coins', 'unsupported coin');
        const out = await chain.output(`${c.txid}:${c.vout}`);
        if (!out || out.spent || out.value !== c.value || out.script !== c.script) throw err('bad_coins', 'coin spent or different');
        if (out.inscriptions?.length || out.runes) throw err('bad_coins', 'coin carries inscriptions or runes');
        const st = await chain.txStatus(c.txid);
        if (!st?.confirmed) throw err('bad_coins', 'coin not confirmed');
      }
      const lock = vaults.lock(row.id);
      const cfg = market.config;
      const built = buildTrade({ net, vault: { txid: row.coin.txid, vout: row.coin.vout, value: row.coin.value, witnessBytes: lock.witnessWeight() },
        coins: take.coins, to: take.to, payout: row.listing.payout, price: take.price, feeBps: cfg.feeBps, feeAddress: take.feeAddress,
        change: take.change, feerate: take.feerate, keep: row.listing.keep, reserve: take.reserve });
      take.tx = built.tx; take.fee = built.fee; take.networkFee = built.networkFee;
      take.abort = new AbortController();
      vaults.update(row.id, { state: 'trading' });
      take.state = 'grinding';
      this.ctx.onChange('trades');
      const { sol } = await grinder.run({ lock, tx: built.tx, index: 0, amount: BigInt(row.coin.value), signal: take.abort.signal, label: take.tid,
        onStart: eta => link.send(link.self, take.buyer, { t: 'grinding', tid: take.tid, eta }) });
      take.sol = sol;
      if (Date.now() > take.exp) throw err('expired', 'take expired while grinding');
      take.psbt = toPsbt(built.tx, { net, vaultScript: lock.outputScript(), vaultValue: row.coin.value, coins: take.coins });
      take.psbtExp = Date.now() + PSBT_TTL;
      take.state = 'sign';
      link.send(link.self, take.buyer, { t: 'psbt', tid: take.tid, psbt: take.psbt, exp: take.psbtExp });
      take.timer = setTimeout(() => {
        if (take.state !== 'sign') return;
        this.#abandoned.set(take.buyer, [...(this.#abandoned.get(take.buyer) ?? []), Date.now()].slice(-20));
        this.#end(take, 'expired', 'no signature in time');
      }, PSBT_TTL).unref();
      this.ctx.onChange('trades');
    } catch (error) {
      this.#end(take, error.code ?? 'failed', error.message);
    }
  }

  async #onSigned(take, p) {
    const { vaults, chain, net, link, market } = this.ctx;
    if (take.state !== 'sign' || typeof p.psbt !== 'string' || p.psbt.length > 200_000) return;
    clearTimeout(take.timer);
    take.state = 'signed';
    try {
      const buyerWitness = checkBuyerSigned(p.psbt, take.tx, { net });
      for (const c of take.coins) {
        const o = await chain.outspend(c.txid, c.vout);
        if (o.spent) throw err('bad_coins', 'a coin was spent meanwhile');
      }
      const row = vaults.row(take.vaultId);
      if (row.state !== 'trading') throw err('delisted', 'item no longer for sale');
      const lock = vaults.lock(row.id);
      const witness = lock.witness(take.tx, 0, BigInt(row.coin.value), take.sol);
      const hex = finalTx(take.tx, witness, buyerWitness);
      vaults.update(row.id, { revealed: true });
      let txid;
      try { txid = await chain.broadcast(hex); }
      catch (error) {
        market.needsRevault(row.id, error.message);
        throw err('broadcast_failed', error.message);
      }
      take.txid = txid; take.state = 'broadcast';
      vaults.update(row.id, { state: 'spent', spentBy: txid, listing: null, soldTo: take.to, soldPrice: take.price });
      link.send(link.self, take.buyer, { t: 'done', tid: take.tid, txid });
      market.announceSold(row, take, txid);
      this.#finish(take);
    } catch (error) {
      this.#end(take, error.code ?? 'failed', error.message);
    }
  }

  #end(take, code, message) {
    const { link, vaults } = this.ctx;
    clearTimeout(take.timer);
    take.abort?.abort();
    if (!['broadcast', 'failed', 'cancelled', 'expired'].includes(take.state)) {
      link.send(link.self, take.buyer, { t: 'refuse', tid: take.tid, code, message });
    }
    take.state = code === 'cancelled' ? 'cancelled' : 'failed'; take.error = { code, message };
    try { const row = vaults.row(take.vaultId); if (row.state === 'trading') vaults.update(row.id, { state: 'listed' }); } catch {}
    this.#finish(take);
  }

  #finish(take) {
    if (this.#active.get(take.listingId) === take) {
      this.#active.delete(take.listingId);
      const q = this.#waiting.get(take.listingId) ?? [];
      const next = q.shift();
      if (!q.length) this.#waiting.delete(take.listingId);
      if (next) {
        if (take.state === 'broadcast') { this.#byTid.delete(next.tid); this.#refuse(next.buyer, next.tid, 'sold', 'sold'); for (const x of q.splice(0)) { this.#byTid.delete(x.tid); this.#refuse(x.buyer, x.tid, 'sold', 'sold'); } this.#waiting.delete(take.listingId); }
        else this.#start(next);
      }
    } else {
      for (const [id, q] of this.#waiting) { const at = q.indexOf(take); if (at >= 0) q.splice(at, 1); if (!q.length) this.#waiting.delete(id); }
    }
    setTimeout(() => this.#byTid.delete(take.tid), 3600_000).unref();
    this.ctx.onChange('trades');
  }

  /** Delist/move: refuse everybody waiting on a listing. */
  dropListing(listingId, code = 'delisted') {
    const h = this.#holds.get(listingId);
    if (h) { this.#refuse(h.buyer, h.tid, code, code); this.#dropHold(listingId); }
    const a = this.#active.get(listingId);
    if (a) this.#end(a, code, code);
    for (const x of this.#waiting.get(listingId) ?? []) { this.#byTid.delete(x.tid); this.#refuse(x.buyer, x.tid, code, code); }
    this.#waiting.delete(listingId);
  }
}

/** Buyer side. */
export class BuyerDesk {
  #byTid = new Map();
  constructor(ctx) { this.ctx = ctx; }   // {net, link, chain, market, vaults, log, onChange}
  trades() { return [...this.#byTid.values()]; }
  get(tid) { const t = this.#byTid.get(tid); if (!t) throw err('not_found', 'unknown trade'); return t; }

  /** Coins of the payer that can pay `need` sats, largest first, skipping coins already promised to other takes. */
  async pickCoins(payer, need, { exclude = new Set() } = {}) {
    const usable = list => list.filter(c => !exclude.has(`${c.txid}:${c.vout}`));
    // Largest first: stop checking once the clean coins found so far pay `need`.
    const coins = usable(await this.ctx.chain.cleanCoins(payer.address, {
      enough: ({ clean }) => usable(clean).reduce((sum, c) => sum + c.value, 0) >= need,
    })).sort((a, b) => b.value - a.value);
    const script = Buffer.from(bitcoin.address.toOutputScript(payer.address, networkOf(this.ctx.net))).toString('hex');
    if (!['p2tr', 'p2wpkh', 'p2sh'].includes(scriptType(script))) throw err('bad_coins', 'pay from a Taproot or SegWit address');
    const out = []; let sum = 0;
    for (const c of coins) { if (sum >= need) break; out.push({ txid: c.txid, vout: c.vout, value: c.value, script }); sum += c.value; }
    return sum >= need ? out : null;
  }

  busyCoins() {
    const s = new Set();
    for (const t of this.#byTid.values()) if (!['failed', 'cancelled', 'confirmed'].includes(t.state)) for (const c of t.coins) s.add(`${c.txid}:${c.vout}`);
    return s;
  }

  async start({ listing, payer, to, change, reserve = 0, feerate, coins, tid = randomBytes(16).toString('hex'), payTx = null }) {
    const { link, market, net } = this.ctx;
    const cfg = market.config;
    change = change ?? payer.address;
    const trade = { tid, side: 'buy', listingId: listing.id, listing: { id: listing.id, outpoint: listing.outpoint, value: listing.value, keep: listing.keep, payout: listing.payout, price: listing.price, item: listing.item },
      seller: listing.seller, price: listing.price, fee: feeFor(listing.price, cfg.feeBps) >= DUST ? feeFor(listing.price, cfg.feeBps) : 0,
      feeBps: cfg.feeBps, feeAddress: feeAddressFor(cfg, net), feerate, coins, to, change, reserve, payer: payer.address, state: 'asking', ts: Date.now(), exp: Date.now() + TAKE_TTL, payTx };
    this.#byTid.set(tid, trade);
    await link.join(listing.seller);
    trade.joined = true;
    link.send(listing.seller, listing.seller, { t: 'take', tid, listing: listing.id, price: listing.price, feeBps: trade.feeBps,
      feeAddress: trade.feeAddress, feerate, coins, to, change, reserve, exp: trade.exp });
    trade.timer = setTimeout(() => { if (trade.state === 'asking') this.#fail(trade, 'offline', 'the seller did not answer'); }, REPLY_WAIT).unref();
    this.ctx.onChange('trades');
    return this.view(trade);
  }

  async onMessage(p, from) {
    const t = this.#byTid.get(p.tid);
    if (!t || t.seller !== from) return;
    clearTimeout(t.timer);
    if (p.t === 'busy') { t.state = 'queued'; t.queue = p.queue; t.eta = p.eta; t.timer = setTimeout(() => this.#fail(t, 'offline', 'the seller went quiet'), Math.min(TAKE_TTL, (p.eta + 120) * 1000)).unref(); }
    else if (p.t === 'grinding') { t.state = 'grinding'; t.eta = p.eta; t.grindStarted = Date.now(); t.timer = setTimeout(() => this.#fail(t, 'offline', 'the seller went quiet'), Math.min(TAKE_TTL, Math.max(300, 4 * p.eta) * 1000)).unref(); }
    else if (p.t === 'psbt') {
      if (t.state !== 'grinding' && t.state !== 'queued' && t.state !== 'asking') return;
      try {
        const c = checkSkeleton(p.psbt, { net: this.ctx.net, take: t, listing: t.listing, feeAddress: t.feeAddress, feeBps: t.feeBps });
        t.networkFee = c.networkFee; t.changeOut = c.change;
        t.psbt = p.psbt; t.psbtExp = p.exp; t.state = 'sign';
        t.unsignedTxid = psbtTxid(bitcoin.Psbt.fromBase64(p.psbt));
      } catch (error) { return this.#fail(t, 'bad_psbt', error.message, true); }
    } else if (p.t === 'refuse') return this.#fail(t, p.code ?? 'refused', String(p.message ?? '').slice(0, 200));
    else if (p.t === 'done') {
      if (t.state !== 'signed' || p.txid !== t.unsignedTxid) return;
      t.txid = p.txid; t.state = 'broadcast'; this.#release(t);
    }
    this.ctx.onChange('trades');
  }

  /** The page hands back the PSBT TAP Wallet signed (hex or base64). */
  signed(tid, psbtIn) {
    const t = this.get(tid);
    if (t.state !== 'sign') throw err('conflict', 'this trade does not wait for a signature');
    const psbt = /^[0-9a-f]+$/i.test(psbtIn) ? bitcoin.Psbt.fromHex(psbtIn) : bitcoin.Psbt.fromBase64(psbtIn);
    if (psbtTxid(psbt) !== t.unsignedTxid) throw err('bad_psbt', 'the wallet returned a different transaction');
    for (let i = 1; i < psbt.data.inputs.length; i++) if (!psbt.data.inputs[i].finalScriptWitness) throw err('bad_psbt', `input ${i} was not signed`);
    t.state = 'signed';
    this.ctx.link.send(t.seller, t.seller, { t: 'signed', tid, psbt: psbt.toBase64() });
    t.timer = setTimeout(() => this.#checkLanded(t), REPLY_WAIT).unref();
    this.ctx.onChange('trades');
    return this.view(t);
  }

  async #checkLanded(t) {
    if (t.state !== 'signed') return;
    const st = await this.ctx.chain.txStatus(t.unsignedTxid).catch(() => null);
    if (st) { t.txid = t.unsignedTxid; t.state = 'broadcast'; this.#release(t); this.ctx.onChange('trades'); return; }
    this.#fail(t, 'offline', 'the seller did not broadcast; your coins were not spent');
  }

  cancel(tid) {
    const t = this.get(tid);
    if (['broadcast', 'confirmed', 'failed', 'cancelled'].includes(t.state)) return this.view(t);
    if (t.state !== 'signed') this.ctx.link.send(t.seller, t.seller, { t: 'cancel', tid });
    this.#fail(t, 'cancelled', 'cancelled');
    return this.view(t);
  }

  #fail(t, code, message, tellSeller = false) {
    clearTimeout(t.timer);
    if (tellSeller) this.ctx.link.send(t.seller, t.seller, { t: 'cancel', tid: t.tid });
    t.state = code === 'cancelled' ? 'cancelled' : 'failed'; t.error = { code, message };
    this.#release(t);
    this.ctx.onChange('trades');
  }

  #release(t) { if (t.joined) { t.joined = false; this.ctx.link.leave(t.seller).catch(() => {}); } }

  /** Poll broadcast trades until confirmed. */
  async confirmations() {
    for (const t of this.#byTid.values()) {
      if (t.state !== 'broadcast') continue;
      const st = await this.ctx.chain.txStatus(t.txid).catch(() => null);
      if (st?.confirmed) { t.state = 'confirmed'; this.ctx.onChange('trades'); }
    }
  }

  view(t) {
    const { timer, coins, ...rest } = t;
    return { tid: t.tid, side: 'buy', listing: t.listing, price: t.price, fee: t.fee, networkFee: t.networkFee ?? null, state: t.state,
      eta: t.eta ?? null, queue: t.queue ?? null, psbt: t.state === 'sign' ? t.psbt : undefined, txid: t.txid ?? null, error: t.error ?? null,
      ts: t.ts, to: t.to, payer: t.payer, coins: coins.map(c => `${c.txid}:${c.vout}`), payTx: t.payTx ?? null };
  }
}

export { Tx };
