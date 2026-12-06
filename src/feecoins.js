// Fee coins: single-use P2WPKH keys of the app that pay the network fee of a move when the item's coin carries no fee
// reserve. Each key receives ONE coin (made by a spend of one of the app's BTC vaults, or as the change of an earlier
// fee coin) and is spent once: only its key hash is on chain until the move that spends it, so at rest it is as safe as
// a vault. Kept in dataDir/keys/fee-coins.json (0600); `qord backup` includes them.
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import * as bitcoin from 'bitcoinjs-lib';
import ecc from '@bitcoinerlab/secp256k1';
import { readJson, writeJson } from './files.js';
import { networkOf } from './tradetx.js';

const MAX_KEYS = 5000;

export class FeeCoins {
  #file; #rows; #net; #chain;
  constructor({ dataDir, net, chain }) {
    this.#file = join(dataDir, 'keys', 'fee-coins.json');
    this.#net = net; this.#chain = chain;
    let doc;
    try { doc = readJson(this.#file, 4 << 20); } catch (error) { if (error.code !== 'ENOENT') throw error; doc = { kind: 'qord-fee-coins', v: 1, keys: [] }; }
    this.#rows = (doc.keys ?? []).filter(k => k.net === net);
    this.others = (doc.keys ?? []).filter(k => k.net !== net);
  }

  #save() {
    const spent = this.#rows.filter(r => r.state === 'spent');
    if (this.#rows.length > MAX_KEYS && spent.length) this.#rows = this.#rows.filter(r => r.state !== 'spent' || Date.now() - (r.spentAt ?? 0) < 30 * 86_400_000);
    writeJson(this.#file, { kind: 'qord-fee-coins', v: 1, keys: [...this.others, ...this.#rows] });
  }

  #payment(priv) {
    const pub = Buffer.from(ecc.pointFromScalar(Buffer.from(priv, 'hex'), true));
    return { pub, p: bitcoin.payments.p2wpkh({ pubkey: pub, network: networkOf(this.#net) }) };
  }

  /** A new single-use address (state 'waiting' until its coin shows up). */
  fresh(purpose = 'fee') {
    let priv;
    do priv = randomBytes(32); while (!ecc.isPrivate(priv));
    const { p } = this.#payment(priv.toString('hex'));
    const row = { net: this.#net, address: p.address, script: p.output.toString('hex'), priv: priv.toString('hex'), purpose,
      state: 'waiting', coin: null, created: Date.now() };
    this.#rows.push(row);
    this.#save();
    return { address: row.address, script: row.script };
  }

  /** Records a coin we made ourselves (known at broadcast; usable before it confirms). */
  expect(address, coin) {
    const row = this.#rows.find(r => r.address === address);
    if (!row) return;
    Object.assign(row, { state: 'ready', coin: { ...coin, confirmed: false, expectedAt: Date.now() } });
    this.#save();
  }

  drop(address) { this.#rows = this.#rows.filter(r => r.address !== address || r.coin); this.#save(); }

  /** Picks up coins sent to waiting addresses and notices spent ones. */
  async refresh() {
    let changed = false;
    for (const row of this.#rows) {
      if (row.state === 'spent' || row.state === 'reserved') continue;
      try {
        const coins = await this.#chain.utxos(row.address);
        if (row.state === 'waiting' && coins.length) {
          const c = coins.sort((a, b) => b.value - a.value)[0];
          row.coin = { txid: c.txid, vout: c.vout, value: c.value, confirmed: c.confirmed }; row.state = 'ready'; changed = true;
        } else if (row.state === 'ready' && row.coin) {
          const still = coins.find(c => c.txid === row.coin.txid && c.vout === row.coin.vout);
          if (still && still.confirmed && !row.coin.confirmed) { row.coin.confirmed = true; changed = true; }
          // Gone: spent (confirmed coin), or a coin we expected whose transaction never made it (after a day).
          if (!still && (row.coin.confirmed || Date.now() - (row.coin.expectedAt ?? 0) > 86_400_000)) { row.state = 'spent'; row.spentAt = Date.now(); changed = true; }
        }
      } catch {}
    }
    if (changed) this.#save();
    return changed;
  }

  ready() { return this.#rows.filter(r => r.state === 'ready' && r.coin); }
  stats() { const r = this.ready(); return { count: r.length, sats: r.reduce((a, x) => a + x.coin.value, 0) }; }

  /** Reserves the smallest ready coin worth at least `min` sats. */
  take(min) {
    const row = this.ready().filter(r => r.coin.value >= min).sort((a, b) => a.coin.value - b.coin.value)[0];
    if (!row) return null;
    row.state = 'reserved'; this.#save();
    return { address: row.address, script: row.script, ...row.coin };
  }

  release(address) { const r = this.#rows.find(x => x.address === address); if (r?.state === 'reserved') { r.state = 'ready'; this.#save(); } }
  spent(address, txid) { const r = this.#rows.find(x => x.address === address); if (r) { r.state = 'spent'; r.spentBy = txid; r.spentAt = Date.now(); this.#save(); } }

  /** Witness [sig, pub] for input `index` of an unsigned bitcoinjs Transaction spending this key's coin (BIP 143, ALL). */
  witness(address, tx, index, value) {
    const row = this.#rows.find(r => r.address === address);
    if (!row) throw new Error('unknown fee coin');
    const priv = Buffer.from(row.priv, 'hex');
    const { pub } = this.#payment(row.priv);
    const code = bitcoin.payments.p2pkh({ hash: bitcoin.crypto.hash160(pub) }).output;
    const hash = tx.hashForWitnessV0(index, code, value, bitcoin.Transaction.SIGHASH_ALL);
    const sig = bitcoin.script.signature.encode(Buffer.from(ecc.sign(hash, priv)), bitcoin.Transaction.SIGHASH_ALL);
    return [sig, pub];
  }

  /** Keys holding coins, for the person's backup. */
  backupRows() { return this.#rows.filter(r => r.state !== 'spent').map(({ address, priv, coin, state }) => ({ address, priv, coin, state })); }
}

/** Weight of a fee-coin input beyond the 41-byte base (P2WPKH witness, longest signature). */
export const FEE_INPUT_WEIGHT = 164 + 1 + 1 + 73 + 1 + 33;
