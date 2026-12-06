// Sale vaults: one PinLock (level 80, the TAP Wallet vault script) per item, kept in dataDir/vaults/<id>.json (0600).
// The lock files hold the secrets that move the items: they never leave this directory except through `backup`.
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { PinLock } from '@qord/vault-core';
import { listJson, readJson, writeJson, writePrivate } from './files.js';

export const SALE_LEVEL = 80;
const idOf = address => createHash('sha256').update(address).digest('hex').slice(0, 16);

/** Vault record states: waiting (no coin yet) → ready → listed → trading → spent; moving while a move/re-vault runs. */
export class Vaults {
  #dir; #net; #chain; #log; #locks = new Map(); #rows = new Map();
  constructor({ dataDir, net, chain, log = () => {}, lockFactory = () => PinLock.level(SALE_LEVEL) }) {
    this.#dir = join(dataDir, 'vaults'); this.#net = net; this.#chain = chain; this.#log = log; this.lockFactory = lockFactory;
    for (const f of listJson(this.#dir)) {
      try {
        const row = readJson(join(this.#dir, f), 1 << 20);
        if (row.net === net) this.#rows.set(row.id, row);
      } catch (error) { log(`vault file ${f}: ${error.message}`); }
    }
  }

  #save(row) { writeJson(join(this.#dir, row.id + '.json'), row); }

  create({ purpose = 'sale' } = {}) {
    const lock = this.lockFactory();
    const address = lock.address(this.#net);
    const row = { id: idOf(address), net: this.#net, purpose, address, created: Date.now(), state: 'waiting',
      coin: null, items: [], extra: [], listing: null, spentBy: null, revealed: false, lock: lock.toJSON(this.#net) };
    this.#rows.set(row.id, row);
    this.#locks.set(row.id, lock);
    this.#save(row);
    return this.view(row);
  }

  lock(id) {
    let lock = this.#locks.get(id);
    if (!lock) {
      const row = this.#rows.get(id);
      if (!row) throw Object.assign(new Error('unknown vault'), { code: 'not_found' });
      lock = PinLock.fromJSON(row.lock);
      this.#locks.set(id, lock);
    }
    return lock;
  }

  row(id) {
    const row = this.#rows.get(id);
    if (!row) throw Object.assign(new Error('unknown vault'), { code: 'not_found' });
    return row;
  }
  byAddress(address) { for (const r of this.#rows.values()) if (r.address === address) return r; return null; }
  byOutpoint(outpoint) { for (const r of this.#rows.values()) if (r.coin && `${r.coin.txid}:${r.coin.vout}` === outpoint) return r; return null; }
  rows() { return [...this.#rows.values()]; }

  update(id, patch) {
    const row = Object.assign(this.row(id), patch);
    this.#save(row);
    return row;
  }

  /** Public view (no secrets). */
  view(row) {
    const { lock, ...rest } = row;
    return { vaultId: rest.id, address: rest.address, state: rest.state, purpose: rest.purpose, coin: rest.coin, items: rest.items,
      extra: rest.extra, listing: rest.listing, spentBy: rest.spentBy, revealed: rest.revealed, created: rest.created };
  }

  /** Looks for coins at waiting vaults and checks that held coins are still unspent. Returns changed ids. */
  async refresh({ all = false } = {}) {
    const changed = [];
    for (const row of this.#rows.values()) {
      try {
        if (row.state === 'waiting' || (all && row.state === 'ready' && !row.coin)) {
          const coins = await this.#chain.utxos(row.address);
          if (!coins.length) continue;
          const [first, ...rest] = coins.sort((a, b) => (a.height || 1e9) - (b.height || 1e9));
          const at = await this.#chain.itemsAt(`${first.txid}:${first.vout}`);
          if (at.error) { this.#log(`vault ${row.id}: ${at.error}`); continue; }
          this.update(row.id, { coin: { txid: first.txid, vout: first.vout, value: first.value, confirmed: first.confirmed },
            items: at.ids, extra: rest.map(c => ({ txid: c.txid, vout: c.vout, value: c.value })), state: 'ready' });
          changed.push(row.id);
        } else if (row.coin && ['ready', 'listed'].includes(row.state)) {
          if (!row.coin.confirmed) {
            const st = await this.#chain.txStatus(row.coin.txid);
            if (st?.confirmed) { this.update(row.id, { coin: { ...row.coin, confirmed: true } }); changed.push(row.id); }
          }
          const out = await this.#chain.outspend(row.coin.txid, row.coin.vout);
          if (out.spent) {
            this.update(row.id, { state: 'spent', spentBy: out.txid ?? null, listing: null });
            changed.push(row.id);
          }
        }
      } catch (error) { this.#log(`vault ${row.id} refresh: ${error.message}`); }
    }
    return changed;
  }

  /** All lock files of this network as one JSON document (for the person's own backup). */
  backup(file, { feeCoins = [] } = {}) {
    const doc = { kind: 'qord-vault-backup', v: 2, net: this.#net, created: Date.now(),
      vaults: this.rows().filter(r => r.state !== 'spent').map(r => ({ id: r.id, purpose: r.purpose, address: r.address, coin: r.coin, items: r.items, lock: r.lock })),
      feeCoins };
    writePrivate(file, JSON.stringify(doc, null, 1) + '\n');
    return { file, vaults: doc.vaults.length, feeCoins: feeCoins.length };
  }
}
