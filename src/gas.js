// The gas key: an ordinary P2WPKH key of the app that pays the network fee of moves (move-out, re-vault). It holds
// small amounts only; items never sit on it.
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import * as bitcoin from 'bitcoinjs-lib';
import ecc from '@bitcoinerlab/secp256k1';
import { readJson, writeJson } from './files.js';
import { networkOf } from './tradetx.js';

export class Gas {
  #priv; #pub;
  constructor({ dataDir, net, chain }) {
    const file = join(dataDir, 'keys', 'gas.json');
    let doc;
    try { doc = readJson(file, 4096); }
    catch (error) {
      if (error.code !== 'ENOENT') throw error;
      let priv;
      do priv = randomBytes(32); while (!ecc.isPrivate(priv));
      doc = { kind: 'qord-gas', priv: priv.toString('hex') };
      writeJson(file, doc);
    }
    this.#priv = Buffer.from(doc.priv, 'hex');
    this.#pub = Buffer.from(ecc.pointFromScalar(this.#priv, true));
    this.net = net; this.chain = chain;
    this.payment = bitcoin.payments.p2wpkh({ pubkey: this.#pub, network: networkOf(net) });
    this.address = this.payment.address;
    this.script = this.payment.output.toString('hex');
  }

  /** Confirmed gas coins without inscriptions or runes, largest first. */
  async coins() {
    const coins = await this.chain.cleanCoins(this.address);
    return coins.map(c => ({ ...c, script: this.script })).sort((a, b) => b.value - a.value);
  }

  async balance() {
    try { return (await this.chain.utxos(this.address)).reduce((a, c) => a + c.value, 0); } catch { return null; }
  }

  /** Witness [sig, pub] of input `index` of an unsigned bitcoinjs Transaction (BIP 143, ALL). */
  witness(tx, index, value) {
    const code = bitcoin.payments.p2pkh({ hash: bitcoin.crypto.hash160(this.#pub) }).output;
    const hash = tx.hashForWitnessV0(index, code, value, bitcoin.Transaction.SIGHASH_ALL);
    const sig = bitcoin.script.signature.encode(Buffer.from(ecc.sign(hash, this.#priv)), bitcoin.Transaction.SIGHASH_ALL);
    return [sig, this.#pub];
  }
}
