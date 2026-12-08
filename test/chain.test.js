import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { mkdtemp, readdir, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { CHAIN_ENDPOINTS, createChain } from '../src/chain/index.js';
import { createHttp, createLru, HttpError } from '../src/chain/http.js';

const fixture = JSON.parse(readFileSync(new URL('./fixtures/data-mainnet.json', import.meta.url), 'utf8'));
const { electrs, ord, secondElectrs, secondOrd, mempool } = CHAIN_ENDPOINTS.main;
const { childId, parentId, bitmapId, mintId } = fixture.examples;
const getJson = (url) => JSON.parse(fixture.responses[url].body);
const parent = getJson(`${ord}/inscription/${parentId}`);
const [parentTxid, parentVout] = parent.satpoint.split(':');
const parentOutpoint = `${parentTxid}:${parentVout}`;
const parentOutputUrl = `${ord}/output/${parentOutpoint}`;
const fixtureCoin = getJson(parentOutputUrl);
const mintTxid = mintId.split('i')[0];
const mintHex = fixture.responses[`${electrs}/tx/${mintTxid}/hex`].body.trim();

function fixtureFetch(overrides = new Map(), calls = []) {
  return async (url, options) => {
    calls.push({ url, options });
    if (overrides.has(url)) {
      const replacement = overrides.get(url);
      return typeof replacement === 'function' ? replacement(options) : replacement;
    }
    const recorded = fixture.responses[url];
    if (recorded) return new Response(recorded.body, { headers: { 'content-type': recorded.type } });
    const status = fixture.probes[url]?.status;
    if (status >= 400) return new Response('', { status });
    assert.fail(`Fixture is missing ${url}`);
  };
}

async function cacheDirectory(t) {
  const directory = await mkdtemp(join(tmpdir(), 'qord-chain-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

test('reads Esplora tip, outputs, statuses, fees and normalizes UTXOs', async () => {
  const chain = createChain({ fetch: fixtureFetch() });
  const result = await chain.utxos(parent.address);
  assert.deepEqual(result.find((coin) => coin.txid === parentTxid), {
    txid: parentTxid, vout: +parentVout, value: 606, confirmed: true, height: 881332,
  });
  assert.equal(await chain.tip(), +fixture.responses[electrs + '/blocks/tip/height'].body);
  assert.equal((await chain.tx(parentTxid)).txid, parentTxid);
  assert.equal((await chain.txStatus(parentTxid)).confirmed, true);
  assert.deepEqual(await chain.outspend(parentTxid, +parentVout), { spent: false });
  const fees = getJson(mempool + '/v1/fees/recommended');
  assert.deepEqual(await chain.feerates(), {
    fast: fees.fastestFee, normal: fees.halfHourFee, slow: fees.hourFee, minimum: fees.minimumFee,
  });
});

test('uses the TAP Wallet testnet endpoints', async () => {
  const calls = [];
  const chain = createChain({ net: 'test', fetch: fixtureFetch(new Map(), calls) });
  await chain.tip();
  await chain.feerates();
  assert.deepEqual(calls.map(({ url }) => url), [
    'http://trac.intern.ungueltig.com:55001/blocks/tip/height',
    'https://mempool.space/testnet/api/v1/fees/recommended',
  ]);
});

test('testnet (no rune index) verifies inscription locations and treats the missing rune balance as none', async () => {
  const net = CHAIN_ENDPOINTS.test;
  const url = Object.keys(fixture.responses).find((key) => key.startsWith(net.ord + '/output/'));
  const coin = getJson(url);
  const [txid, vout] = coin.outpoint.split(':');
  assert.equal(coin.runes, null);
  const deposits = `${net.electrs}/address/${coin.address}/utxo`;
  const chain = createChain({ net: 'test', fetch: fixtureFetch(new Map([
    [deposits, Response.json([{
      txid, vout: +vout, value: coin.value, status: { confirmed: true, block_height: 1 },
    }])],
  ])) });
  assert.deepEqual(await chain.itemsAt(coin.outpoint), {
    ids: coin.inscriptions, value: coin.value, address: coin.address, unspent: !coin.spent,
  });
  assert.equal((await chain.output(coin.outpoint)).runes, false);
  assert.equal((await chain.cleanCoins(coin.address)).length, coin.inscriptions.length ? 0 : 1);
});

test('reads Ord output, inscription, recursive children and small text', async () => {
  const calls = [];
  const chain = createChain({ fetch: fixtureFetch(new Map(), calls) });
  assert.deepEqual(await chain.output(parentOutpoint), {
    value: 606, address: parent.address, script: fixtureCoin.script_pubkey,
    inscriptions: [parentId], runes: false, spent: false,
  });
  const child = await chain.inscription(childId);
  assert.deepEqual(child.parents, [parentId]);
  assert.equal(child.timestamp, 1713237187000);
  assert.equal(child.outpoint, child.satpoint.split(':').slice(0, 2).join(':'));
  assert.equal((await chain.inscription(0)).number, 0);
  const children = await chain.children(parentId);
  assert.ok(children.ids.includes(childId));
  assert.equal(children.more, false);
  assert.equal(children.page, 0);
  assert.equal(await chain.content(bitmapId, 20), '800000.bitmap');
  assert.ok(calls.some(({ url, options }) => url === parentOutputUrl &&
    options.headers.accept === 'application/json'));
});

test('reads the full recursive parent set when the inscription list reaches four', async () => {
  const url = `${ord}/inscription/${childId}`;
  const shaId = (digit) => digit.repeat(64) + 'i0';
  const parents = [parentId, shaId('1'), shaId('2'), shaId('3'), shaId('4')];
  const chain = createChain({ fetch: fixtureFetch(new Map([
    [url, Response.json({ ...getJson(url), parents: parents.slice(0, 4) })],
    [`${ord}/r/parents/${childId}`, Response.json({ ids: parents.slice(0, 4), more: true, page_index: 0 })],
    [`${ord}/r/parents/${childId}/1`, Response.json({ ids: parents.slice(4), more: false, page_index: 1 })],
  ])) });
  assert.deepEqual((await chain.inscription(childId)).parents, parents);
});

test('rejects binary content and cuts off oversized streamed text', async () => {
  const bitmapUrl = `${ord}/content/${bitmapId}`;
  const parentUrl = `${ord}/content/${parentId}`;
  const chain = createChain({ fetch: fixtureFetch(new Map([
    [parentUrl, new Response('png', { headers: { 'content-type': 'image/png' } })],
    [bitmapUrl, new Response('800000.bitmap', { headers: { 'content-type': 'text/plain' } })],
  ])) });
  await assert.rejects(chain.content(parentId, 32), /Expected text or JSON/);
  await assert.rejects(chain.content(bitmapId, 4), /byte limit/);
});

test('keeps immutable tx hex and CBOR metadata across instances while refreshing the satpoint', async (t) => {
  const cacheDir = await cacheDirectory(t);
  const chain = createChain({ cacheDir, fetch: fixtureFetch() });
  assert.equal(await chain.txHex(mintTxid), mintHex);
  const metadata = await chain.inscriptionMetadata(childId);
  assert.equal(metadata.PHOTOGRAPHER, 'PARKER DAY');
  assert.equal(metadata.CREW.ASSISTANCE[0], 'ARIAS BURDELLI');
  const moved = { ...parent, satpoint: 'f'.repeat(64) + ':1:0' };
  const again = createChain({ cacheDir, fetch: fixtureFetch(new Map([
    [`${ord}/inscription/${parentId}`, Response.json(moved)],
    [`${ord}/r/metadata/${childId}`, () => assert.fail('cached metadata fetched')],
    [`${electrs}/tx/${mintTxid}/hex`, () => assert.fail('cached tx hex fetched')],
  ])) });
  assert.equal(await again.txHex(mintTxid), mintHex);
  assert.deepEqual(await again.inscriptionMetadata(childId), metadata);
  assert.equal((await again.inscription(parentId)).satpoint, moved.satpoint);
});

test('cleanCoins requires confirmed, indexed and asset-free outputs', async () => {
  const [clean, runic, pending, spent, unindexed] = ['1', '2', '3', '4', '5'].map((digit) => digit.repeat(64));
  const address = parent.address;
  const calls = [];
  const utxo = (txid, confirmed = true) => ({
    txid, vout: 0, value: 606, status: confirmed ? { confirmed, block_height: 881332 } : { confirmed },
  });
  const withoutAssets = { ...fixtureCoin, inscriptions: [] };
  const at = (txid, data) => [`${ord}/output/${txid}:0`, Response.json({ ...withoutAssets, ...data, outpoint: `${txid}:0` })];
  const chain = createChain({ fetch: fixtureFetch(new Map([
    [`${electrs}/address/${address}/utxo`, () => Response.json([
      utxo(parentTxid), utxo(clean), utxo(runic), utxo(pending, false), utxo(spent), utxo(unindexed),
    ])],
    at(clean, {}),
    at(runic, { runes: { RUNE: { amount: 1 } } }),
    at(spent, { spent: true, indexed: false }),
    at(unindexed, { indexed: false, runes: null }),
  ]), calls) });
  const allowed = await chain.cleanCoins(address);
  assert.deepEqual(allowed, [{ txid: clean, vout: 0, value: 606, confirmed: true, height: 881332, script: fixtureCoin.script_pubkey }]);
  assert.deepEqual(await chain.cleanCoins(address), allowed);
  assert.equal(calls.filter(({ url }) => url === `${ord}/output/${clean}:0`).length, 1);
  assert.ok(calls.every(({ url }) => !url.includes(pending)));
});

test('itemsAt compares both Ord sources including the inscription set', async () => {
  const secondary = `${secondOrd}/output/${parentOutpoint}`;
  const ok = createChain({ fetch: fixtureFetch(new Map([[secondary, Response.json(fixtureCoin)]])) });
  assert.deepEqual(await ok.itemsAt(parentOutpoint), {
    ids: [parentId], value: 606, address: parent.address, unspent: true,
  });
  const wrong = createChain({ fetch: fixtureFetch(new Map([
    [secondary, Response.json({ ...fixtureCoin, inscriptions: [childId] })],
  ])) });
  assert.deepEqual(await wrong.itemsAt(parentOutpoint), { error: 'sources_disagree' });
});

test('itemsAt falls back to Mempool Esplora and rejects mismatched spend or script', async () => {
  const unavailable = () => new Response('', { status: 403 });
  const overrides = new Map([
    [`${secondOrd}/output/${parentOutpoint}`, unavailable],
    [`${secondElectrs}/tx/${parentTxid}`, unavailable],
    [`${secondElectrs}/tx/${parentTxid}/outspend/${parentVout}`, unavailable],
  ]);
  const chain = createChain({ fetch: fixtureFetch(overrides) });
  assert.deepEqual(await chain.itemsAt(parentOutpoint), {
    ids: [parentId], value: 606, address: parent.address, unspent: true,
  });
  const spendUrl = `${mempool}/tx/${parentTxid}/outspend/${parentVout}`;
  const spent = createChain({ fetch: fixtureFetch(new Map([...overrides, [spendUrl, Response.json({ spent: true })]])) });
  assert.deepEqual(await spent.itemsAt(parentOutpoint), { error: 'sources_disagree' });
  const txUrl = `${mempool}/tx/${parentTxid}`;
  const transaction = getJson(txUrl);
  transaction.vout[+parentVout].scriptpubkey = '00';
  const wrong = createChain({ fetch: fixtureFetch(new Map([...overrides, [txUrl, Response.json(transaction)]])) });
  assert.deepEqual(await wrong.itemsAt(parentOutpoint), { error: 'sources_disagree' });
});

test('broadcasts to electrs first and accepts an identical already-known transaction on fallback', async () => {
  const calls = [];
  const chain = createChain({ fetch: fixtureFetch(new Map([
    [electrs + '/tx', new Response('txn-mempool-conflict', { status: 400 })],
    [mempool + '/tx', new Response('sendrawtransaction: txn-already-in-mempool', { status: 400 })],
  ]), calls) });
  assert.equal(await chain.broadcast(mintHex), mintTxid);
  assert.deepEqual(calls.map(({ url }) => url), [electrs + '/tx', mempool + '/tx']);
  assert.ok(calls.every(({ options }) => options.method === 'POST' && options.body === mintHex));
  const success = createChain({ fetch: fixtureFetch(new Map([[electrs + '/tx', new Response(mintTxid)]])) });
  assert.equal(await success.broadcast(mintHex), mintTxid);
});

test('HTTP retries two transient errors and coalesces cache fills', async () => {
  let calls = 0;
  const http = createHttp({
    backoffMs: 1,
    fetch: async () => {
      if (++calls === 1) throw new TypeError('network failure');
      if (calls === 2) return new Response('temporarily unavailable', { status: 503 });
      return Response.json({ ok: true });
    },
  });
  const url = 'https://esplora.invalid/tip';
  const first = await Promise.all([http.json(url, { ttl: 30_000 }), http.json(url, { ttl: 30_000 })]);
  assert.deepEqual(first, [{ ok: true }, { ok: true }]);
  assert.deepEqual(await http.json(url, { ttl: 30_000 }), { ok: true });
  assert.equal(calls, 3);
});

test('HTTP caps each host at four requests in flight', async () => {
  const releases = [];
  const http = createHttp({ fetch: () => new Promise((resolve) => releases.push(() => resolve(new Response('ok')))) });
  const urls = Array.from({ length: 5 }, (_, i) => http.text(`https://esplora.invalid/${i}`));
  await delay(240);
  assert.equal(releases.length, 4);
  releases[0]();
  await delay(20);
  assert.equal(releases.length, 5);
  releases.slice(1).forEach((release) => release());
  assert.deepEqual(await Promise.all(urls), Array(5).fill('ok'));
});

test('HTTP honors Retry-After and applies the fallback cooldown only to that host', async (t) => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  let hostCalls = 0;
  const http = createHttp({
    fetch: async (url) => {
      if (new URL(url).hostname === 'other.invalid') return new Response('ok');
      hostCalls++;
      const headers = hostCalls === 1 ? { 'retry-after': '5' } : {};
      return new Response('', { status: 429, headers });
    },
  });
  const url = 'https://esplora.invalid/1';
  await assert.rejects(http.text(url), (error) => error instanceof HttpError &&
    error.status === 429 && error.retryAt === now + 5_000);
  await assert.rejects(http.text(url), { status: 429, code: 'rate_limited' });
  assert.equal(hostCalls, 1);
  assert.equal(await http.text('https://other.invalid/1'), 'ok');
  now += 5_001;
  await assert.rejects(http.text(url), (error) => error.retryAt === now + 30_000);
  assert.equal(hostCalls, 2);
});

test('HTTP aborts a slow request with its deadline', async () => {
  const http = createHttp({
    timeoutMs: 5,
    fetch: async (url, { signal }) => new Promise((_, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    }),
  });
  await Promise.all([
    assert.rejects(http.text('https://slow.invalid/1', { retries: 0 }), (error) => error.cause?.name === 'TimeoutError'),
    delay(15),
  ]);
});

test('LRU entries expire by TTL and disk writes honor the byte cap', async (t) => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const cache = createLru(2);
  cache.set('a', 'first', 10);
  cache.set('b', 'second', 20);
  assert.equal(cache.get('a'), 'first');
  cache.set('c', 'third', 30);
  assert.equal(cache.get('b'), undefined);
  now += 10;
  assert.equal(cache.get('a'), undefined);

  const cacheDir = await cacheDirectory(t);
  const options = { cacheDir, diskBytes: 50, fetch: () => assert.fail('Unexpected HTTP request') };
  const first = createHttp(options);
  const second = createHttp(options);
  await Promise.all([
    first.immutable('a', () => 'a'.repeat(20)),
    second.immutable('b', () => 'b'.repeat(20)),
    first.immutable('c', () => 'c'.repeat(20)),
  ]);
  const files = await readdir(cacheDir);
  const info = await Promise.all(files.map((file) => stat(join(cacheDir, file))));
  assert.equal(files.length, 2);
  assert.ok(info.reduce((bytes, entry) => bytes + entry.size, 0) <= 50);
});

test('BTC/USD is the median of the public sources that answer', async () => {
  const json = (body) => () => new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } });
  const chain = createChain({ fetch: fixtureFetch(new Map([
    ['https://mempool.space/api/v1/prices', json({ time: 1, USD: 100_000 })],
    ['https://api.coinbase.com/v2/prices/BTC-USD/spot', json({ data: { amount: '100200.5' } })],
    ['https://api.kraken.com/0/public/Ticker?pair=XBTUSD', () => new Response('', { status: 503 })],
    ['https://www.bitstamp.net/api/v2/ticker/btcusd/', json({ last: '7' })], // nonsense: ignored
  ])) });
  const p = await chain.btcUsd();
  assert.equal(p.sources, 2);
  assert.equal(p.usd, 100_100);
  const none = createChain({ fetch: async () => new Response('', { status: 500 }) });
  assert.equal(await none.btcUsd(), null);
});

test('a wallet full of inscriptions costs one lookup when its largest coin pays, and every verdict is remembered', async () => {
  const address = parent.address;
  const calls = [];
  const big = 'b'.repeat(64);
  const inscribed = Array.from({ length: 40 }, (_, i) => i.toString(16).padStart(64, 'c'));
  const utxo = (txid, value) => ({ txid, vout: 0, value, status: { confirmed: true, block_height: 881332 } });
  const withoutAssets = { ...fixtureCoin, inscriptions: [], address };
  const routes = new Map([
    [`${electrs}/address/${address}/utxo`, () => Response.json([...inscribed.map(txid => utxo(txid, 546)), utxo(big, 250_000)])],
    [`${ord}/output/${big}:0`, () => Response.json({ ...withoutAssets, value: 250_000, outpoint: `${big}:0` })],
    ...inscribed.map(txid => [`${ord}/output/${txid}:0`, () => Response.json({ ...withoutAssets, value: 546, inscriptions: [txid + 'i0'], outpoint: `${txid}:0` })]),
  ]);
  const chain = createChain({ fetch: fixtureFetch(routes, calls) });
  const lookups = () => calls.filter(({ url }) => url.startsWith(`${ord}/output/`)).length;
  const pays = need => ({ clean }) => clean.reduce((sum, c) => sum + c.value, 0) >= need;
  const first = await chain.cleanCoins(address, { enough: pays(100_000) });
  assert.deepEqual(first.map(c => c.txid), [big]);
  assert.ok(lookups() <= 4, 'largest coins first, one batch: ' + lookups());
  // Without a stop, every coin is checked once; afterwards nothing is asked again.
  const all = await chain.cleanCoins(address);
  assert.deepEqual(all.map(c => c.txid), [big]);
  const counted = lookups();
  assert.ok(counted >= 41 - 4 && counted <= 41, 'each coin at most once: ' + counted);
  await chain.cleanCoins(address);
  assert.equal(lookups(), counted, 'clean and inscribed verdicts are remembered');
});
