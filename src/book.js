// The order book: listings other apps announce on qord/v1/book/<net>, checked before they are shown (listing proof,
// vault-key signature, the coin on chain with exactly the announced items), with seller presence from heartbeats.
import { createHash } from 'node:crypto';
import { verifyListingProof, verifyListingSig } from '@qins/vault-core';
import { MIN_KEEP } from './tradetx.js';

export const HB_EVERY = 60_000;
export const ONLINE_FOR = 180_000;
export const ANNOUNCE_EVERY = 15 * 60_000;
const RECHECK = 10 * 60_000;
const MAX_LISTINGS = 20_000;
const MAX_PER_SELLER = 2_000;

const hex64 = /^[a-f0-9]{64}$/;
const outpointRe = /^([a-f0-9]{64}):(\d{1,6})$/;
const inscRe = /^[a-f0-9]{64}i\d{1,6}$/;
/** Items no collection rule claims still need a place to be browsed. */
export const OTHER = Object.freeze({ slug: 'other', name: 'Other ordinals', kind: 'ordinals', verified: 'rule' });
export const listingId = outpoint => createHash('sha256').update(outpoint).digest('hex');

const int = (v, min = 0, max = 21e14) => Number.isSafeInteger(v) && v >= min && v <= max;

/** Shape check of a `list` message (no chain, no crypto). */
export function validList(m, net) {
  return m && m.t === 'list' && m.v === 1 && m.net === net && typeof m.outpoint === 'string' && outpointRe.test(m.outpoint) &&
    m.id === listingId(m.outpoint) && int(m.value, 1) && typeof m.address === 'string' && m.address.length < 100 &&
    int(m.price, 546) && int(m.keep, MIN_KEEP, m.value) && typeof m.payout === 'string' && m.payout.length < 100 && Array.isArray(m.items) && m.items.length >= 1 &&
    m.items.length <= 50 && m.items.every(i => i && typeof i.id === 'string' && inscRe.test(i.id) && (i.n === undefined || int(i.n, -1e9, 1e10))) &&
    (m.collection === null || m.collection === undefined || (typeof m.collection === 'string' && m.collection.length <= 80)) &&
    m.proof && typeof m.lockSig === 'string' && m.lockSig.length <= 160 && int(m.ts, 1) && int(m.seq, 0, 1e12);
}

export class Book {
  #rows = new Map();          // id -> listing
  #sellers = new Map();       // identity -> {lastHb, ids:Set, busy:Set, queue}
  #delisted = new Map();      // id -> seq at delist
  #checks = [];               // ids waiting for a chain check
  #checking = false;
  #retries = new Map();       // id -> timer of a check retried after a network error
  constructor({ net, chain, collections, stats, log = () => {}, onChange = () => {}, self, retryMs = 30_000 }) {
    Object.assign(this, { net, chain, collections, stats, log, onChange, self, retryMs });
  }

  /** One envelope from the book channel. */
  onEnvelope(env) {
    const m = env.message, from = env.from;
    if (!m || m.net !== this.net) return;
    if (m.t === 'list') return this.#onList(m, from);
    if (m.t === 'hb' && Array.isArray(m.ids) && m.ids.length <= MAX_PER_SELLER && m.ids.every(x => hex64.test(x)) && int(m.ts, 1)) {
      if (Math.abs(Date.now() - m.ts) > 10 * 60_000) return;
      const s = this.#seller(from);
      const busy = Array.isArray(m.busy) ? m.busy.filter(x => hex64.test(x)).slice(0, 200) : [];
      const queue = int(m.queue, 0, 1000) ? m.queue : 0;
      // Heartbeats arrive every minute from every seller: only a change (back online, listings, busy, queue) is news.
      const key = (ids, b, q) => [...ids].sort().join(',') + '|' + [...b].sort().join(',') + '|' + q;
      const wasOnline = Date.now() - s.lastHb < HB_EVERY * 2.5;
      const changed = !wasOnline || key(s.ids, s.busy, s.queue) !== key(m.ids, busy, queue);
      s.lastHb = Date.now(); s.ids = new Set(m.ids); s.busy = new Set(busy); s.queue = queue;
      if (changed) this.onChange('book');
      return;
    }
    if (m.t === 'delist' && Array.isArray(m.ids) && m.ids.length <= MAX_PER_SELLER) {
      for (const id of m.ids) {
        const row = this.#rows.get(id);
        if (row && row.seller === from) {
          this.#delisted.set(id, row.seq); this.#rows.delete(id);
          if (this.#delisted.size > 50_000) this.#delisted.delete(this.#delisted.keys().next().value);
        }
      }
      this.onChange('book');
      return;
    }
    if (m.t === 'sold' && typeof m.id === 'string' && hex64.test(m.id) && typeof m.txid === 'string' && hex64.test(m.txid) && int(m.price, 546)) {
      const row = this.#rows.get(m.id);
      if (row && row.seller === from) { row.soldTxid = m.txid; this.#rows.delete(m.id); }
      this.#verifySale({ id: m.id, txid: m.txid, price: m.price, row, from, ts: m.ts });
      this.onChange('book');
    }
  }

  #seller(id) {
    let s = this.#sellers.get(id);
    if (!s) { s = { lastHb: 0, ids: new Set(), busy: new Set(), queue: 0, listings: 0 }; this.#sellers.set(id, s); }
    return s;
  }

  #onList(m, from) {
    if (!validList(m, this.net)) return;
    const old = this.#rows.get(m.id);
    if (old && m.seq <= old.seq) return;
    if ((this.#delisted.get(m.id) ?? -1) >= m.seq) return;
    const pub = verifyListingProof(m.proof, m.address);
    if (!pub || !verifyListingSig(pub, m)) return;
    if (!old && this.#rows.size >= MAX_LISTINGS) return;
    const s = this.#seller(from);
    if (!old && s.listings >= MAX_PER_SELLER) return;
    if (!old) s.listings++;
    const sameCoin = old && old.outpoint === m.outpoint && old.value === m.value && old.address === m.address && old.keep === m.keep;
    const row = { id: m.id, outpoint: m.outpoint, value: m.value, keep: m.keep, address: m.address, price: m.price, payout: m.payout,
      items: m.items, seller: from, seq: m.seq, ts: m.ts, seen: Date.now(),
      verified: sameCoin ? old.verified : null, checkedAt: sameCoin ? old.checkedAt : 0, verifyError: sameCoin ? old.verifyError : null,
      item: sameCoin ? old.item : null, own: from === this.self };
    this.#rows.set(m.id, row);
    if (!sameCoin || Date.now() - row.checkedAt > RECHECK) this.#queueCheck(m.id);
    this.onChange('book');
  }

  /** A check that failed on a network error is tried again: 30 s, 1, 2, 4, 8 min, then every 10 min. Without this one
   *  failed request after a restart hid the listing on this node until the seller listed it again. */
  #retry(id, row) {
    if (this.#retries.has(id)) return;
    row.tries = (row.tries ?? 0) + 1;
    const wait = Math.min(this.retryMs * 2 ** (row.tries - 1), RECHECK);
    const timer = setTimeout(() => {
      this.#retries.delete(id);
      const now = this.#rows.get(id);
      if (now && now.verified !== true) this.#queueCheck(id);
    }, wait);
    timer.unref?.();
    this.#retries.set(id, timer);
  }

  #queueCheck(id) {
    if (!this.#checks.includes(id)) this.#checks.push(id);
    if (!this.#checking) this.#drain();
  }

  async #drain() {
    this.#checking = true;
    try {
      while (this.#checks.length) {
        const id = this.#checks.shift(), row = this.#rows.get(id);
        if (!row) continue;
        try {
          const at = await this.chain.itemsAt(row.outpoint);
          const want = row.items.map(i => i.id).sort().join(',');
          let error = null;
          if (at.error) error = at.error;
          else if (!at.unspent) error = 'spent';
          else if (at.address !== row.address || at.value !== row.value) error = 'coin_mismatch';
          else if ([...at.ids].sort().join(',') !== want) error = 'items_mismatch';
          // The item output gets the first `keep` sats of the coin: every inscription must sit inside them.
          if (!error) {
            for (const i of row.items) {
              const sp = (await this.chain.inscription(i.id)).satpoint ?? '';
              const cut = sp.lastIndexOf(':');
              if (sp.slice(0, cut) !== row.outpoint || !(Number(sp.slice(cut + 1)) < row.keep)) { error = 'keep_mismatch'; break; }
            }
          }
          row.verified = !error; row.verifyError = error; row.checkedAt = Date.now();
          if (!error && !row.item) row.item = await this.#describe(row).catch(e => { this.log(`classify ${row.items[0].id}: ${e.message}`); return null; });
          if (error === 'spent') this.#rows.delete(id);
          row.tries = 0;
        } catch (error) {
          row.verifyError = 'unavailable'; this.log(`check ${row.outpoint}: ${error.message}`);
          if (error.code === 'rate_limited') { this.#checks.unshift(id); await new Promise(r => setTimeout(r, 30_000)); }
          else this.#retry(id, row);
          // The item page still needs the item while the coin check waits for its retry.
          if (!row.item) row.item = await this.#describe(row).catch(() => null);
        }
        this.onChange('book');
      }
    } finally { this.#checking = false; }
  }

  /** Collection metadata changed (outside sources refreshed): describe the listed items again. */
  async redescribe() {
    for (const row of this.#rows.values()) if (row.item) row.item = await this.#describe(row).catch(() => row.item);
    this.onChange('book');
  }

  async #describe(row) {
    const first = row.items[0].id;
    const c = await this.collections.classify(first);
    const meta = await this.chain.inscription(first).catch(() => null);
    return { id: first, number: meta?.number ?? row.items[0].n ?? null, ...(c.name ? { name: c.name } : {}), ...(c.rank ? { rank: c.rank, of: c.of } : {}), art: c.art, collection: c.collection ?? OTHER, attrs: c.attrs ?? [],
      outpoint: row.outpoint, value: row.value, count: row.items.length };
  }

  async #verifySale({ id, txid, price, row, from, ts }) {
    try {
      const tx = await this.chain.tx(txid);
      if (!tx?.status?.confirmed && !tx?.vin) return;
      const outpoint = row?.outpoint;
      const spends = outpoint && tx.vin?.some(v => `${v.txid}:${v.vout}` === outpoint);
      const pays = row && tx.vout?.some(o => o.scriptpubkey_address === row.payout && o.value === price + row.value - row.keep);
      if (!spends || !pays) return;
      this.stats?.recordSale({ slug: row.item?.collection?.slug ?? null, listingId: id, price, txid, ts: (tx.status?.block_time ?? Math.floor((ts ?? Date.now()) / 1000)) * 1000,
        item: row.item?.id ?? row.items[0].id });
      this.onChange('activity');
    } catch (error) { this.log(`sale ${txid}: ${error.message}`); }
  }

  presence(identity) {
    const s = this.#sellers.get(identity);
    const seenSec = s?.lastHb ? Math.round((Date.now() - s.lastHb) / 1000) : null;
    return { online: !!s && Date.now() - s.lastHb < ONLINE_FOR, seenSec, queue: s?.queue ?? 0, s };
  }

  /** Listing rows that passed every check, with presence. */
  listings({ slug, online = false, includeOwn = true } = {}) {
    const out = [];
    for (const row of this.#rows.values()) {
      if (row.verified !== true || !row.item) continue;
      if (!includeOwn && row.own) continue;
      if (slug !== undefined && (row.item.collection?.slug ?? null) !== slug) continue;
      const p = this.presence(row.seller);
      const live = p.online && p.s.ids.has(row.id);
      if (online && !live) continue;
      out.push({ ...row, online: live, seenSec: p.seenSec, busy: !!p.s?.busy.has(row.id), queue: p.queue });
    }
    return out;
  }

  get(id) {
    const row = this.#rows.get(id);
    if (!row) return null;
    const p = this.presence(row.seller);
    return { ...row, online: p.online && p.s.ids.has(row.id), seenSec: p.seenSec, busy: !!p.s?.busy.has(row.id), queue: p.queue };
  }

  byItem(inscriptionId) { for (const r of this.#rows.values()) if (r.items.some(i => i.id === inscriptionId)) return this.get(r.id); return null; }

  /** Drop listings of sellers silent for a day and re-check old ones. */
  sweep() {
    const now = Date.now();
    for (const [id, row] of this.#rows) {
      const p = this.presence(row.seller);
      if (now - Math.max(row.seen, p.s?.lastHb ?? 0) > 24 * 3600_000) { this.#rows.delete(id); continue; }
      if (row.verified && now - row.checkedAt > 6 * RECHECK && p.online) this.#queueCheck(id);
      else if (row.verifyError === 'unavailable' && !this.#retries.has(id)) this.#queueCheck(id);
    }
  }

  get size() { return this.#rows.size; }
}
