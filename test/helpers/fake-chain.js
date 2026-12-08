// An in-memory chain with the createChain interface (src/chain) for protocol tests: coins, inscriptions on coins
// (first-in-first-out over the first output only), confirmations on demand, broadcast that applies a transaction.
import * as bitcoin from 'bitcoinjs-lib';
import { networkOf } from '../../src/tradetx.js';

export function fakeChain(net = 'test') {
  const network = networkOf(net);
  const coins = new Map();        // outpoint -> {txid, vout, value, script, address, ids, spent, spentBy, confirmed}
  const txs = new Map();
  let n = 0, numbers = 1000;
  const numberOf = new Map();
  const addr = script => { try { return bitcoin.address.fromOutputScript(Buffer.from(script, 'hex'), network); } catch { return null; } };
  const api = {
    coins, txs, broadcasts: [],
    fund(address, value, ids = [], { confirmed = true } = {}) {
      const txid = (++n).toString(16).padStart(64, '0');
      const script = bitcoin.address.toOutputScript(address, network).toString('hex');
      coins.set(`${txid}:0`, { txid, vout: 0, value, script, address, ids, spent: false, confirmed });
      for (const id of ids) if (!numberOf.has(id)) numberOf.set(id, numbers++);
      txs.set(txid, { txid, status: { confirmed }, vin: [], vout: [{ scriptpubkey_address: address, value }] });
      return { txid, vout: 0 };
    },
    confirmAll() { for (const c of coins.values()) c.confirmed = true; for (const t of txs.values()) t.status.confirmed = true; },
    async tip() { return 800_000; },
    async utxos(address) { return [...coins.values()].filter(c => c.address === address && !c.spent).map(c => ({ txid: c.txid, vout: c.vout, value: c.value, confirmed: c.confirmed, height: c.confirmed ? 1 : 0 })); },
    async cleanCoins(address, { enough } = {}) {
      const all = (await api.utxos(address)).filter(c => c.confirmed).sort((a, b) => b.value - a.value);
      const clean = [];
      let rest = all.reduce((sum, c) => sum + c.value, 0);
      api.outputChecks = api.outputChecks ?? 0;
      for (const [i, c] of all.entries()) {
        api.outputChecks++;
        rest -= c.value;
        if (!coins.get(`${c.txid}:${c.vout}`).ids.length) clean.push(c);
        if (enough?.({ clean, next: all[i + 1]?.value ?? 0, rest, pending: all.slice(i + 1) })) break;
      }
      return clean;
    },
    async outspend(txid, vout) { const c = coins.get(`${txid}:${vout}`); return c?.spent ? { spent: true, txid: c.spentBy, confirmed: true } : { spent: false }; },
    async tx(txid) { return txs.get(txid) ?? null; },
    async txStatus(txid) { return txs.get(txid)?.status ?? null; },
    async mempoolCoin(txid, vout) { const c = coins.get(`${txid}:${vout}`); return c ? { address: c.address, value: c.value, script: c.script, spent: !!c.spent, confirmed: !!c.confirmed } : null; },
    async feerates() { return { fast: 3, normal: 2, slow: 1, minimum: 1 }; },
    async output(outpoint) { const c = coins.get(outpoint); return c ? { value: c.value, address: c.address, script: c.script, inscriptions: c.ids, runes: false, spent: c.spent } : null; },
    async itemsAt(outpoint) { const c = coins.get(outpoint); return c ? { ids: c.ids, value: c.value, address: c.address, unspent: !c.spent } : { error: 'unknown' }; },
    async inscription(id) {
      const at = [...coins.values()].find(c => !c.spent && c.ids.includes(id));
      return { id, number: numberOf.get(id) ?? null, satpoint: at ? `${at.txid}:${at.vout}:0` : null, outpoint: at ? `${at.txid}:${at.vout}` : null };
    },
    async broadcast(hex) {
      const tx = bitcoin.Transaction.fromHex(hex);
      const ins = tx.ins.map(i => coins.get(`${Buffer.from(i.hash).reverse().toString('hex')}:${i.index}`));
      if (ins.some(c => !c || c.spent)) throw Object.assign(new Error('bad-txns-inputs-missingorspent'), { code: 'rejected' });
      if (tx.ins.some(i => !i.witness.length)) throw new Error('missing witness');
      const txid = tx.getId();
      const ids = ins.flatMap(c => c.ids);   // simplification: every inscription lands on output 0
      ins.forEach(c => { c.spent = true; c.spentBy = txid; });
      tx.outs.forEach((o, vout) => {
        const script = o.script.toString('hex');
        coins.set(`${txid}:${vout}`, { txid, vout, value: o.value, script, address: addr(script), ids: vout === 0 ? ids : [], spent: false, confirmed: false });
      });
      txs.set(txid, { txid, status: { confirmed: false }, vin: ins.map(c => ({ txid: c.txid, vout: c.vout })), vout: tx.outs.map(o => ({ scriptpubkey_address: addr(o.script.toString('hex')), value: o.value })) });
      api.broadcasts.push({ txid, hex });
      return txid;
    },
  };
  return api;
}

export const fakeCollections = () => ({
  async classify(id) { return { collection: { slug: 'test-col', name: 'Test Collection', kind: 'ordinals', verified: 'curated' }, attrs: [{ name: 'color', value: 'blue' }], art: { type: 'inscription', preview: 'about:blank' } }; },
  async known() { return []; },
  async info(slug) { return { slug, name: slug }; },
});

export function memStats() {
  const sales = [];
  return { sales, recordSale(s) { if (!sales.some(x => x.txid === s.txid)) sales.push(s); }, recordFloor() {}, summary() { return { volume: sales.reduce((a, s) => a + s.price, 0), sales: sales.length, chart: [] }; }, activity() { return sales.map(s => ({ kind: 'sale', listing: s.listingId, price: s.price, txid: s.txid, ts: s.ts, item: s.item ?? null, slug: s.slug ?? null })); } };
}
