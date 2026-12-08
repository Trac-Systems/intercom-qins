import { Transaction } from 'bitcoinjs-lib';
import { createHttp, HttpError } from './http.js';

export const CHAIN_ENDPOINTS = Object.freeze({
  main: Object.freeze({
    electrs: 'https://electrs-tw.tap-hosting.xyz',
    ord: 'https://ord-tw.tap-hosting.xyz',
    secondElectrs: 'https://electrs-tm.tap-hosting.xyz',
    secondOrd: 'https://ord-tm.tap-hosting.xyz',
    mempool: 'https://mempool.space/api',
  }),
  test: Object.freeze({
    electrs: 'http://trac.intern.ungueltig.com:55001',
    ord: 'http://trac.intern.ungueltig.com:55002',
    mempool: 'https://mempool.space/testnet/api',
  }),
});

const TXID = /^[a-f0-9]{64}$/;
export const INSCRIPTION_ID = /^[a-f0-9]{64}i\d+$/;
const SHORT_TTL = 5_000;
const MINUTE = 60_000;
const SOURCE_RECHECK = 5 * MINUTE;
const DISAGREEMENT = Object.freeze({ error: 'sources_disagree' });
const ALREADY_KNOWN = /\b(?:txn-already-(?:in-mempool|known)|(?:transaction )?already in (?:the )?(?:mem\s*pool|block\s*chain)|(?:transaction )?already known|already have transaction)\b/i;

function txPath(txid) {
  if (typeof txid !== 'string' || !TXID.test(txid)) throw new TypeError('Invalid transaction ID');
  return `/tx/${txid}`;
}

function outputIndex(vout) {
  if (!Number.isInteger(vout) || vout < 0 || vout > 0xffffffff) throw new RangeError('Invalid output index');
  return vout;
}

function splitOutpoint(outpoint) {
  if (typeof outpoint !== 'string' || !/^[a-f0-9]{64}:(?:0|[1-9]\d*)$/.test(outpoint)) {
    throw new TypeError('Invalid outpoint');
  }
  const [txid, vout] = outpoint.split(':');
  return [txid, outputIndex(Number(vout))];
}

function inscriptionKey(id) {
  if (typeof id !== 'string' || !INSCRIPTION_ID.test(id)) throw new TypeError('Invalid inscription ID');
  return id;
}

function inscriptionIds(ids) {
  if (!Array.isArray(ids) || !ids.every((id) => typeof id === 'string' && INSCRIPTION_ID.test(id)) ||
      new Set(ids).size !== ids.length) {
    throw new TypeError('Invalid ord inscription list');
  }
  return ids;
}

function sats(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

function matchesCoin(a, b) {
  return a.value === b.value && a.address === b.address && a.script === b.script && a.spent === b.spent;
}

function unavailable(error) {
  return error instanceof HttpError &&
    (error.status === undefined || [401, 403, 404, 429].includes(error.status) || error.status >= 500);
}

// Ord returns inscription metadata as hex-encoded CBOR. Keep maps and scalar attributes
// available to callers and bound the work spent parsing untrusted metadata.
function decodeMetadata(hex) {
  if (typeof hex !== 'string' || !/^(?:[a-f0-9]{2})+$/i.test(hex)) return null;
  const bytes = Buffer.from(hex, 'hex');
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let offset = 0;
  let nodes = 0;

  function argument(info) {
    if (info < 24) return info;
    const length = [1, 2, 4, 8][info - 24];
    if (!length || offset + length > bytes.length) throw new RangeError('Invalid CBOR length');
    const start = offset;
    offset += length;
    if (length === 8) return Number(bytes.readBigUInt64BE(start));
    return bytes.readUIntBE(start, length);
  }

  function read(depth) {
    if (depth > 32 || ++nodes > 8_192 || offset >= bytes.length) throw new RangeError('Invalid CBOR metadata');
    const initial = bytes[offset++];
    const kind = initial >> 5;
    const info = initial & 31;
    const start = offset;
    const value = info === 31 ? Infinity : argument(info);
    if (kind === 0) return value;
    if (kind === 1) return -1 - value;
    if (kind === 2 || kind === 3) {
      if (value === Infinity) {
        const chunks = [];
        while (bytes[offset] !== 0xff) {
          if (bytes[offset] >> 5 !== kind || (bytes[offset] & 31) === 31) throw new RangeError('Invalid CBOR chunk');
          chunks.push(read(depth + 1));
        }
        offset++;
        return kind === 3 ? chunks.join('') : Buffer.concat(chunks);
      }
      if (value > bytes.length - offset) throw new RangeError('Truncated CBOR string');
      const data = bytes.subarray(offset, offset + value);
      offset += value;
      return kind === 3 ? decoder.decode(data) : data;
    }
    if (kind === 4 || kind === 5) {
      const result = kind === 4 ? [] : Object.create(null);
      for (let index = 0; index < value && (value !== Infinity || bytes[offset] !== 0xff); index++) {
        const item = read(depth + 1);
        if (kind === 4) result.push(item);
        else {
          const field = read(depth + 1);
          if (typeof item === 'string') result[item] = field;
        }
      }
      if (value === Infinity) offset++;
      return result;
    }
    if (kind === 6) return read(depth + 1);
    if (info === 20 || info === 21) return info === 21;
    if (info === 26) return bytes.readFloatBE(start);
    if (info === 27) return bytes.readDoubleBE(start);
    return null;
  }

  try {
    const data = read(0);
    return offset === bytes.length ? data : null;
  } catch {
    return null;
  }
}

/**
 * @param {{net?: 'main'|'test', fetch?: typeof globalThis.fetch, cacheDir?: string,
 *   log?: {warn?: (message: string) => void}}} [options]
 */
const PRICE_SOURCES = [
  ['https://mempool.space/api/v1/prices', (d) => d?.USD],
  ['https://api.coinbase.com/v2/prices/BTC-USD/spot', (d) => d?.data?.amount],
  ['https://api.kraken.com/0/public/Ticker?pair=XBTUSD', (d) => Object.values(d?.result ?? {})[0]?.c?.[0]],
  ['https://www.bitstamp.net/api/v2/ticker/btcusd/', (d) => d?.last],
];

export function createChain({ net = 'main', fetch, cacheDir, log } = {}) {
  const sources = CHAIN_ENDPOINTS[net];
  if (!Object.hasOwn(CHAIN_ENDPOINTS, net)) throw new TypeError('Invalid Bitcoin network');
  const http = createHttp({ fetch, cacheDir, log });
  const { electrs, ord, secondElectrs, secondOrd, mempool } = sources;
  const recheckAt = new Map();

  async function tip() {
    const height = Number((await http.text(electrs + '/blocks/tip/height', { ttl: SHORT_TTL })).trim());
    if (!Number.isSafeInteger(height) || height <= 0) throw new TypeError('Invalid chain tip');
    return height;
  }

  async function utxos(address) {
    const records = await http.json(`${electrs}/address/${encodeURIComponent(address)}/utxo`, { ttl: SHORT_TTL });
    return records.map(({ txid, vout, value, status }) => {
      txPath(txid);
      outputIndex(vout);
      if (!sats(value) || typeof status?.confirmed !== 'boolean' ||
          (status.confirmed && !sats(status.block_height))) throw new TypeError('Invalid Esplora UTXO');
      return { txid, vout, value, confirmed: status.confirmed, height: status.block_height ?? null };
    });
  }

  async function getOutspend(base, txid, vout) {
    const result = await http.json(`${base}${txPath(txid)}/outspend/${outputIndex(vout)}`, { ttl: SHORT_TTL });
    if (typeof result?.spent !== 'boolean') throw new TypeError('Invalid Esplora outspend');
    return result;
  }

  async function outspend(txid, vout) {
    const result = await getOutspend(electrs, txid, vout);
    if (!result.spent) return { spent: false };
    return {
      spent: true,
      ...(result.txid ? { txid: result.txid } : {}),
      ...(typeof result.status?.confirmed === 'boolean' ? { confirmed: result.status.confirmed } : {}),
    };
  }

  async function tx(txid) {
    return http.json(electrs + txPath(txid), { ttl: SHORT_TTL });
  }

  async function txHex(txid) {
    const url = electrs + txPath(txid) + '/hex';
    return http.immutable(url, async () => {
      const hex = (await http.text(url)).trim();
      if (!/^(?:[0-9a-f]{2})+$/i.test(hex) || Transaction.fromHex(hex).getId() !== txid) {
        throw new TypeError('Esplora transaction hex does not match the transaction ID');
      }
      return hex;
    });
  }

  async function txStatus(txid) {
    return http.json(electrs + txPath(txid) + '/status', { ttl: SHORT_TTL });
  }

  async function broadcast(hex) {
    if (typeof hex !== 'string' || !/^(?:[0-9a-f]{2})+$/i.test(hex)) throw new TypeError('Invalid transaction hex');
    const txid = Transaction.fromHex(hex).getId();
    async function submit(base) {
      try {
        const returned = (await http.text(base + '/tx', { method: 'POST', body: hex })).trim();
        if (returned !== txid) throw new TypeError('Unexpected broadcast transaction ID');
        return returned;
      } catch (error) {
        if (error instanceof HttpError && [400, 409, 422, 500].includes(error.status) &&
            ALREADY_KNOWN.test(error.body)) return txid;
        throw error;
      }
    }

    try {
      return await submit(electrs);
    } catch (primaryError) {
      try {
        return await submit(mempool);
      } catch (secondaryError) {
        throw new AggregateError([primaryError, secondaryError], 'Both Bitcoin broadcast sources failed');
      }
    }
  }

  async function feerates() {
    const data = await http.json(mempool + '/v1/fees/recommended', { ttl: MINUTE });
    const limits = { fast: data.fastestFee, normal: data.halfHourFee, slow: data.hourFee, minimum: data.minimumFee };
    if (Object.values(limits).some((value) => !Number.isFinite(value) || value <= 0)) {
      throw new TypeError('Invalid recommended fee rates');
    }
    return limits;
  }

  // BTC/USD from several public sources (no keys); the median of those that answer, so one bad or missing source
  // changes nothing. null when none answers.
  async function btcUsd() {
    const got = await Promise.all(PRICE_SOURCES.map(async ([url, pick]) => {
      try {
        const value = Number(pick(await http.json(url, { ttl: MINUTE, maxBytes: 64 * 1024, retries: 0 })));
        return Number.isFinite(value) && value > 1_000 && value < 10_000_000 ? value : null;
      } catch { return null; }
    }));
    const ok = got.filter((value) => value !== null).sort((a, b) => a - b);
    if (!ok.length) return null;
    const mid = ok.length >> 1;
    return { usd: Math.round(ok.length % 2 ? ok[mid] : (ok[mid - 1] + ok[mid]) / 2), sources: ok.length, ts: Date.now() };
  }

  async function ordOutput(base, outpoint) {
    const data = await http.json(`${base}/output/${outpoint}`, { ttl: SHORT_TTL });
    if (!sats(data?.value) || typeof data.spent !== 'boolean' ||
        typeof data.script_pubkey !== 'string' || !/^(?:[0-9a-f]{2})*$/i.test(data.script_pubkey) ||
        (data.address != null && typeof data.address !== 'string') ||
        (data.outpoint != null && data.outpoint !== outpoint)) {
      throw new TypeError('Invalid ord output');
    }
    if ((!data.spent && data.indexed === false) || data.inscriptions == null) return null;
    if (data.runes != null && typeof data.runes !== 'object') throw new TypeError('Invalid ord rune balances');
    return {
      value: data.value,
      address: data.address ?? null,
      script: data.script_pubkey.toLowerCase(),
      inscriptions: inscriptionIds(data.inscriptions),
      // The testnet ord index has no rune index (runes: null): testnet runes carry no value, so there it counts as none.
      // On mainnet an unknown balance stays null and such a coin is never used.
      runes: data.runes == null ? (net === 'test' ? false : null) : Object.keys(data.runes).length > 0,
      spent: data.spent,
    };
  }

  async function output(outpoint) {
    splitOutpoint(outpoint);
    const result = await ordOutput(ord, outpoint);
    if (!result || result.runes === null) {
      throw Object.assign(new Error('Ord output or rune balances unavailable'), { code: 'unavailable' });
    }
    return result;
  }

  async function allParents(id) {
    const ids = [];
    let page = 0;
    for (;;) {
      const data = await http.json(`${ord}/r/parents/${id}${page ? `/${page}` : ''}`, { ttl: MINUTE });
      ids.push(...inscriptionIds(data.ids));
      if (!data.more) return inscriptionIds(ids);
      if (++page === 100) throw new RangeError('Ord parent list exceeds page limit');
    }
  }

  async function inscription(id) {
    const query = typeof id === 'number' && Number.isSafeInteger(id) ? String(id) : id;
    const isNumber = typeof query === 'string' && /^-?(?:0|[1-9]\d*)$/.test(query);
    const data = await http.json(`${ord}/inscription/${isNumber ? query : inscriptionKey(query)}`, { ttl: SHORT_TTL });
    inscriptionKey(data?.id);
    if (!Number.isSafeInteger(data.number) || !sats(data.height) || !sats(data.timestamp)) {
      throw new TypeError('Invalid ord inscription metadata');
    }
    if (!isNumber && data.id !== id) throw new TypeError('Unexpected ord inscription ID');
    const satpoint = data.satpoint ?? null;
    let outpoint = null;
    if (satpoint !== null) {
      if (typeof satpoint !== 'string' || !/^[a-f0-9]{64}:\d+:\d+$/.test(satpoint)) {
        throw new TypeError('Invalid ord satpoint');
      }
      outpoint = satpoint.slice(0, satpoint.lastIndexOf(':'));
      splitOutpoint(outpoint);
    }
    // The main inscription endpoint only includes the first four parents.
    const parents = data.parents?.length < 4 ? inscriptionIds(data.parents) : await allParents(data.id);
    return {
      id: data.id,
      number: data.number,
      contentType: data.content_type ?? null,
      // A delegating inscription has no content of its own; ord serves the delegate's (effective type).
      effectiveType: data.effective_content_type ?? data.content_type ?? null,
      contentLength: data.content_length ?? null,
      satpoint,
      outpoint,
      address: data.address ?? null,
      parents,
      height: data.height,
      timestamp: data.timestamp * 1_000,
    };
  }

  async function inscriptionMetadata(id) {
    const url = `${ord}/r/metadata/${inscriptionKey(id)}`;
    try {
      return decodeMetadata(await http.json(url, { immutable: true, maxBytes: 128 * 1024 }));
    } catch (error) {
      if (error instanceof HttpError && error.status === 404) return null;
      throw error;
    }
  }

  async function children(id, page = 0) {
    outputIndex(page);
    const data = await http.json(`${ord}/r/children/${inscriptionKey(id)}/${page}`, { ttl: MINUTE });
    return { ids: inscriptionIds(data.ids), more: data.more === true, page: data.page ?? data.page_index ?? page };
  }

  async function content(id, maxBytes = 4_096) {
    return http.text(`${ord}/content/${inscriptionKey(id)}`, {
      maxBytes: Math.min(maxBytes, 64 * 1024), textOnly: true, ttl: MINUTE,
    });
  }

  // What a confirmed output carries never changes: remember each one's verdict (clean with its script, or not).
  // Only definite answers are kept; an output the index has not reached yet is asked again next time.
  const verdicts = new Map();
  const VERDICTS = 100_000;

  async function cleanVerdict(address, coin) {
    const outpoint = `${coin.txid}:${coin.vout}`;
    const known = verdicts.get(outpoint);
    if (known && known.address === address && known.value === coin.value) return known.script;
    let result;
    try {
      result = await ordOutput(ord, outpoint);
    } catch (error) {
      if (error instanceof HttpError && error.status === 404) return null;
      throw error;
    }
    if (!result || result.spent) return null;
    const clean = result.address === address && result.value === coin.value && result.runes === false && !result.inscriptions.length;
    if (verdicts.size >= VERDICTS) verdicts.delete(verdicts.keys().next().value);
    verdicts.set(outpoint, { address, value: coin.value, script: clean ? result.script : null });
    return clean ? result.script : null;
  }

  /**
   * Confirmed coins at the address that carry no inscription or rune, largest first. With `enough`, the coins are
   * checked largest first, four at a time, and checking stops once enough({ clean, next, rest }) says the answer is
   * settled (clean: the clean coins so far; next: the value of the next unchecked coin, 0 if none; rest: the value of
   * all unchecked coins; pending: the unchecked coins, largest first). A wallet with hundreds of inscriptions then costs one or two lookups, not hundreds.
   */
  async function cleanCoins(address, { enough } = {}) {
    const coins = (await utxos(address)).filter((coin) => coin.confirmed).sort((a, b) => b.value - a.value);
    const clean = [];
    let rest = coins.reduce((sum, coin) => sum + coin.value, 0);
    for (let i = 0; i < coins.length; i += 4) {
      const batch = coins.slice(i, i + 4);
      const scripts = await Promise.all(batch.map((coin) => cleanVerdict(address, coin)));
      batch.forEach((coin, j) => { if (scripts[j]) clean.push({ ...coin, script: scripts[j] }); });
      for (const coin of batch) rest -= coin.value;
      if (enough?.({ clean, next: coins[i + 4]?.value ?? 0, rest, pending: coins.slice(i + 4) })) break;
    }
    return clean;
  }

  async function alternate(base, load) {
    if (!base || (recheckAt.get(base) ?? 0) > Date.now()) return null;
    try {
      return await load();
    } catch (error) {
      if (!unavailable(error)) throw error;
      if (error.status !== 404) recheckAt.set(base, error.retryAt ?? Date.now() + SOURCE_RECHECK);
      return null;
    }
  }

  async function esploraCoin(base, txid, vout) {
    const path = txPath(txid);
    const [transaction, spend] = await Promise.all([
      http.json(base + path, { ttl: SHORT_TTL }),
      getOutspend(base, txid, vout),
    ]);
    if (transaction?.txid !== txid || !Array.isArray(transaction.vout)) throw new TypeError('Invalid Esplora transaction');
    const coin = transaction.vout[vout];
    if (!coin) return null;
    if (!sats(coin.value) || typeof coin.scriptpubkey !== 'string') throw new TypeError('Invalid Esplora output');
    return { address: coin.scriptpubkey_address ?? null, value: coin.value, script: coin.scriptpubkey.toLowerCase(), spent: spend.spent };
  }

  async function itemsAt(outpoint) {
    const [txid, vout] = splitOutpoint(outpoint);
    const primary = await ordOutput(ord, outpoint);
    if (!primary) throw Object.assign(new Error('Ord inscription index unavailable for output'), { code: 'unavailable' });
    const secondary = await alternate(secondOrd, () => ordOutput(secondOrd, outpoint));
    if (secondary) {
      const secondaryIds = new Set(secondary.inscriptions);
      const runesDisagree = primary.runes !== null && secondary.runes !== null && primary.runes !== secondary.runes;
      if (!matchesCoin(primary, secondary) || runesDisagree ||
          primary.inscriptions.length !== secondaryIds.size ||
          primary.inscriptions.some((id) => !secondaryIds.has(id))) return DISAGREEMENT;
    } else {
      let coin = await alternate(secondElectrs, () => esploraCoin(secondElectrs, txid, vout));
      if (!coin) {
        try {
          coin = await esploraCoin(mempool, txid, vout);
        } catch (error) {
          if (error instanceof HttpError && error.status === 404) return DISAGREEMENT;
          throw error;
        }
      }
      // Esplora can independently verify the coin. Inscription IDs require an ord index.
      if (!coin || !matchesCoin(primary, coin)) return DISAGREEMENT;
    }
    return { ids: [...primary.inscriptions], value: primary.value, address: primary.address, unspent: !primary.spent };
  }

  /** A coin as the mempool sees it (also unconfirmed): {address, value, script, spent, confirmed} or null. */
  async function mempoolCoin(txid, vout) {
    txPath(txid); outputIndex(vout);
    const [coin, status] = await Promise.all([esploraCoin(electrs, txid, vout), txStatus(txid)]);
    return coin && { ...coin, confirmed: status?.confirmed === true };
  }

  return { tip, utxos, outspend, tx, txHex, txStatus, broadcast, feerates, btcUsd, output, inscription,
    inscriptionMetadata, children, content, cleanCoins, itemsAt, mempoolCoin };
}
