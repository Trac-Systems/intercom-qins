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
  constructor(ctx) { this.ctx = ctx; }   // {net, link, chain, vaults, grinder, market, log, onChange}

  busyIds() { return [...this.#active.keys()]; }
  queueLength() { return [...this.#waiting.values()].reduce((a, l) => a + l.length, 0) + this.ctx.grinder.length; }
  trades() { return [...this.#byTid.values()]; }

  async onMessage(p, from) {
    const t = this.#byTid.get(p.tid);
    if (p.t === 'take') return this.#onTake(p, from);
    if (!t || t.buyer !== from) return;
    if (p.t === 'signed') return this.#onSigned(t, p);
    if (p.t === 'cancel') return this.#end(t, 'cancelled', 'buyer cancelled');
  }

  #refuse(from, tid, code, message) { this.ctx.link.send(this.ctx.link.self, from, { t: 'refuse', tid, code, message }); }

  async #onTake(p, from) {
    const { market, vaults, net } = this.ctx;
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
    if ([...(this.#waiting.get(p.listing) ?? [])].some(x => x.buyer === from) || this.#active.get(p.listing)?.buyer === from) {
      return this.#refuse(from, tid, 'rate_limited', 'one take per listing');
    }
    this.#byTid.set(tid, take);
    if (this.#active.has(p.listing)) {
      const q = this.#waiting.get(p.listing) ?? [];
      if (q.length >= 3) { this.#byTid.delete(tid); return this.#refuse(from, tid, 'busy', 'too many buyers waiting'); }
      q.push(take); this.#waiting.set(p.listing, q);
      this.ctx.link.send(this.ctx.link.self, from, { t: 'busy', tid, queue: q.length, eta: this.ctx.grinder.eta(vaults.lock(row.id)) * (q.length + 1) });
      return;
    }
    this.#start(take);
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
    const coins = (await this.ctx.chain.cleanCoins(payer.address)).filter(c => !exclude.has(`${c.txid}:${c.vout}`)).sort((a, b) => b.value - a.value);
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

  async start({ listing, payer, to, change, reserve = 0, feerate, coins, tid = randomBytes(16).toString('hex') }) {
    const { link, market, net } = this.ctx;
    const cfg = market.config;
    change = change ?? payer.address;
    const trade = { tid, side: 'buy', listingId: listing.id, listing: { id: listing.id, outpoint: listing.outpoint, value: listing.value, keep: listing.keep, payout: listing.payout, price: listing.price, item: listing.item },
      seller: listing.seller, price: listing.price, fee: feeFor(listing.price, cfg.feeBps) >= DUST ? feeFor(listing.price, cfg.feeBps) : 0,
      feeBps: cfg.feeBps, feeAddress: feeAddressFor(cfg, net), feerate, coins, to, change, reserve, payer: payer.address, state: 'asking', ts: Date.now(), exp: Date.now() + TAKE_TTL };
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
      ts: t.ts, to: t.to, payer: t.payer, coins: coins.map(c => `${c.txid}:${c.vout}`) };
  }
}

export { Tx };
