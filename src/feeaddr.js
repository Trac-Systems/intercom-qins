// Market fee addresses. With an extended public key in the market config (BIP84 account key: zpub/xpub, vpub/tpub on
// testnet), every UTC day pays a fresh P2WPKH address m/0/<day> (day 0 = 2026-12-01): only a key hash is on chain until
// the owner spends it, and no address collects more than one day of fees. Without one, the config's fixed address.
import { createHash, createHmac } from 'node:crypto';
import * as bitcoin from 'bitcoinjs-lib';
import ecc from '@bitcoinerlab/secp256k1';
import { networkOf } from './tradetx.js';

export const FEE_EPOCH_DAY = 20788;   // Date.UTC(2026, 11, 1) / 86400000
const DAY = 86_400_000;
const ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const VERSIONS = { main: ['0488b21e', '04b24746'], test: ['043587cf', '045f1cf6'], regtest: ['043587cf', '045f1cf6'] };

const sha256 = b => createHash('sha256').update(b).digest();

function base58check(text) {
  let n = 0n;
  for (const ch of text) {
    const v = ALPHABET.indexOf(ch);
    if (v < 0) throw new Error('bad base58');
    n = n * 58n + BigInt(v);
  }
  let hexed = n.toString(16);
  if (hexed.length % 2) hexed = '0' + hexed;
  const lead = text.match(/^1*/)[0].length;
  const raw = Buffer.concat([Buffer.alloc(lead), Buffer.from(n ? hexed : '', 'hex')]);
  const body = raw.subarray(0, -4);
  if (!sha256(sha256(body)).subarray(0, 4).equals(raw.subarray(-4))) throw new Error('bad checksum');
  return body;
}

/** {key, chain} of an extended public key of the network, or throws. */
export function parseXpub(text, net) {
  const raw = base58check(String(text));
  if (raw.length !== 78) throw new Error('bad extended key length');
  if (!VERSIONS[net]?.includes(raw.subarray(0, 4).toString('hex'))) throw new Error('extended key of another network or kind');
  const key = raw.subarray(45, 78);
  if (!ecc.isPoint(key) || key.length !== 33) throw new Error('not a public key');
  return { chain: raw.subarray(13, 45), key };
}

function child({ key, chain }, i) {
  if (!Number.isInteger(i) || i < 0 || i >= 0x80000000) throw new Error('bad index');
  const data = Buffer.alloc(37); key.copy(data, 0); data.writeUInt32BE(i, 33);
  const I = createHmac('sha512', chain).update(data).digest();
  const k = ecc.pointAddScalar(key, I.subarray(0, 32), true);
  if (!k) throw new Error('invalid child');
  return { key: Buffer.from(k), chain: I.subarray(32) };
}

const cache = new Map();
/** P2WPKH address m/0/<index> under the extended public key. */
export function xpubAddress(xpub, net, index) {
  const id = `${net}|${xpub}|${index}`;
  let a = cache.get(id);
  if (!a) {
    const leaf = child(child(parseXpub(xpub, net), 0), index);
    a = bitcoin.payments.p2wpkh({ pubkey: leaf.key, network: networkOf(net) }).address;
    if (cache.size > 1000) cache.clear();
    cache.set(id, a);
  }
  return a;
}

export const feeDay = (ts = Date.now()) => Math.max(0, Math.floor(ts / DAY) - FEE_EPOCH_DAY);

/** The fee address a buyer uses now. */
export function feeAddressFor(config, net, ts = Date.now()) {
  const xpub = config.feeXpub?.[net];
  return xpub ? xpubAddress(xpub, net, feeDay(ts)) : config.feeAddress[net];
}

/** Fee addresses a seller accepts now: the day before, today and tomorrow (clock skew), or the fixed address. */
export function feeAddressesOk(config, net, ts = Date.now()) {
  const xpub = config.feeXpub?.[net];
  if (!xpub) return [config.feeAddress[net]];
  const d = feeDay(ts);
  return [d - 1, d, d + 1].filter(x => x >= 0).map(x => xpubAddress(xpub, net, x));
}
