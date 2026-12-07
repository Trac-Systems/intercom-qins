import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { createChain, CHAIN_ENDPOINTS } from '../src/chain/index.js';
import { createHttp } from '../src/chain/http.js';
import { createCollections } from '../src/collections/index.js';
import { loadGibnat, lookupGibnat } from '../src/collections/gibnat.js';
import { callTool } from '../src/tools.js';

const fixture = JSON.parse(readFileSync(new URL('./fixtures/data-mainnet.json', import.meta.url), 'utf8'));
const { childId, parentId, mintId, bitmapId, deployId } = fixture.examples;
const { ord } = CHAIN_ENDPOINTS.main;
const reader = 'https://reader.tapscope.io';
const renderer = 'https://dmt.tapalytics.xyz/render';
const registry = 'https://inscriber.trac.network/v1/inscribe/order/unats/dmt-nat';
const mintLookup = `${reader}/getDmtMintHolder/${mintId}`;
const deployLookup = `${reader}/getDeployment/dmt-nat`;
const fromFixture = (url) => JSON.parse(fixture.responses[url].body);
const mintEntry = fromFixture(mintLookup).result;
const deployment = fromFixture(deployLookup).result;
const mintAddress = fromFixture(`${ord}/inscription/${mintId}`).address;
const tapalytics = `https://api.tapalytics.xyz/address/${mintAddress}/collections/dmt-nat`;
const renderRow = fromFixture(tapalytics).collections.find((row) => row.inscription === mintId);
const gibnatTicker = 'dmt-gibnat';
const gibnatId = '2c5935c1d89c70a4b578cf92176eec4bfbf1444c550ce2e49adfe7c08349f4bci0';
const rareGibnat = '00f03553da5141b42b8b2dc7f4276ca174d0374846b822d7610d95dc5a3bbc20i0';
const mythicGibnat = '745685d85b462ff27bd5d424398af4d95836aaaab4e4bf532d2c755ddd936d34i0';
const assets = 'https://trac-systems.github.io/gibnat-satflow-assets';

function setup({ config, overrides = new Map(), calls = [], net } = {}) {
  const fetch = async (url) => {
    calls.push(url);
    if (overrides.has(url)) {
      const replacement = overrides.get(url);
      return typeof replacement === 'function' ? replacement() : replacement;
    }
    const recorded = fixture.responses[url];
    if (recorded) return new Response(recorded.body, { headers: { 'content-type': recorded.type } });
    const status = fixture.probes[url]?.status;
    if (status >= 400) return new Response('', { status });
    assert.fail(`Fixture is missing ${url}`);
  };
  return createCollections({ net, config, chain: createChain({ net, fetch }), http: createHttp({ fetch }) });
}

function gibnatFixture({ ticker = gibnatTicker, ids = [gibnatId], mint = {}, deploy = {} } = {}) {
  // Model the TAP payloads on the recorded dmt-nat fixture using the GibNat ticker and snapshot IDs.
  const overrides = new Map([
    [`${reader}/getDeployment/${ticker}`, Response.json({ result: {
      ...deployment, tick: ticker, script_inscription: parentId, ...deploy,
    } })],
  ]);
  for (const id of ids) {
    const ordinal = { ...fromFixture(`${ord}/inscription/${mintId}`), id };
    const holder = { ...mintEntry, ins: id, tick: ticker, dmtblck: lookupGibnat(id)?.n ?? 830590, ...mint };
    overrides.set(`${ord}/inscription/${id}`, Response.json(ordinal));
    overrides.set(`${reader}/getDmtMintHolder/${id}`, Response.json({ result: holder }));
  }
  const http = new Map([...overrides].map(([url, response]) => [url, () => response.clone()]));
  return setup({ overrides: http });
}

test('loads the pinned GibNat snapshot, verifies its bytes and looks up visible traits', () => {
  const bytes = readFileSync(new URL('../src/collections/data/dmt-gibnat.json', import.meta.url));
  const { count, indexedThroughBlock, items, ticker, traitValues } = loadGibnat(bytes);
  assert.equal(ticker, gibnatTicker);
  assert.equal(indexedThroughBlock, 965673);
  assert.equal(count, 5598);
  const ids = Object.keys(items);
  assert.equal(ids.length, count);
  assert.deepEqual(ids, [...ids].sort());
  // Under the 768 KiB the AgentHub scanner reads in full.
  assert.ok(bytes.length < 768 * 1024);
  assert.deepEqual(traitValues[items[gibnatId][1][0]], ['Background', 'Background 7', 'common']);
  assert.deepEqual(lookupGibnat(gibnatId), {
    n: 123045, traits: { Background: 'Background 7', Base: 'Gib', Jacket: 'Jacket 9', Head: 'Head 2', Overlay: 'Gib 3' },
    rarity: 'Uncommon', traitCount: 4,
  });
  assert.equal(lookupGibnat(mintId), null);
  bytes[bytes.length - 1] = 32;
  assert.throws(() => loadGibnat(bytes), /SHA-256 mismatch/);
});

test('uses snapshot metadata and a WebP with a renderer fallback for a verified GibNat mint', async () => {
  const collections = gibnatFixture();
  const image = { type: 'image', preview: `${assets}/icon.jpg` };
  assert.deepEqual((await collections.info(gibnatTicker)).image, image);
  const item = await collections.classify(gibnatId);
  assert.equal(item.name, 'GibNat #123045');
  assert.deepEqual(item.collection, { slug: gibnatTicker, name: 'GibNat', kind: 'dmt', verified: 'onchain', image });
  assert.deepEqual(Object.fromEntries(item.attrs.map(({ name, value }) => [name, value])), {
    block: 123045, Background: 'Background 7', Base: 'Gib', Jacket: 'Jacket 9', Head: 'Head 2', Overlay: 'Gib 3',
    Rarity: 'Uncommon', Traits: 4,
  });
  assert.deepEqual(item.art, {
    type: 'image', preview: `${assets}/images/${gibnatId}.webp`, fallback: `${renderer}/${parentId}/${gibnatId}`,
  });
  assert.deepEqual((await collections.known('dmt'))[0].image, image);
});

test('keeps verified GibNat mints outside the snapshot on the generic DMT path', async () => {
  const collections = gibnatFixture({ ids: [mintId] });
  const item = await collections.classify(mintId);
  assert.equal(item.collection.slug, gibnatTicker);
  assert.equal(item.name, undefined);
  assert.deepEqual(item.attrs, [
    { name: 'block', value: 830590 }, { name: 'element', value: mintEntry.elem.ins }, { name: 'field', value: 11 },
  ]);
  assert.deepEqual(item.art, { type: 'dmt', preview: `${renderer}/${parentId}/${mintId}` });
});

test('requires a successful mint and a matching GibNat deployment before using the snapshot', async () => {
  for (const fixture of [{ mint: { fail: true } }, { mint: { duplicate: true } },
    { mint: { dep: parentId } }, { deploy: { tick: 'dmt-nat' } }]) {
    const collections = gibnatFixture(fixture);
    const item = await collections.classify(gibnatId);
    assert.equal(item.collection, null);
    assert.equal(item.art.type, 'inscription');
    assert.deepEqual(await collections.known('dmt'), []);
  }
  const otherTicker = await gibnatFixture({ ticker: 'dmt-nat' }).classify(gibnatId);
  assert.equal(otherTicker.collection.slug, 'dmt-nat');
  assert.equal(otherTicker.name, undefined);
  assert.equal(otherTicker.art.type, 'dmt');
});

test('filters GibNat listings by traits and sorts by rarity before pagination', async () => {
  const ids = [gibnatId, rareGibnat, mythicGibnat, mintId];
  const collections = gibnatFixture({ ids });
  const listings = await Promise.all(ids.map(async (id, index) => ({
    id, item: { id, ...await collections.classify(id) }, price: 1000 + index * 100, online: true,
  })));
  const market = { book: { listings: () => [...listings] }, collections, listingView: l => l };
  const caller = { kind: 'owner' };
  const filtered = await callTool(market, caller, 'collection', { slug: gibnatTicker, attrs: { Jacket: 'Jacket 9' } });
  assert.deepEqual(filtered.listings.map(l => l.id), [gibnatId]);
  assert.ok(filtered.attrs.find(a => a.name === 'Jacket').values.some(v => v.value === 'Jacket 9'));
  assert.equal(filtered.collection.image.preview, `${assets}/icon.jpg`);

  const first = await callTool(market, caller, 'collection', { slug: gibnatTicker, sort: 'rarity', limit: 2 });
  assert.deepEqual(first.listings.map(l => l.id), [mythicGibnat, rareGibnat]);
  const second = await callTool(market, caller, 'collection', { slug: gibnatTicker, sort: 'rarity', limit: 2, cursor: first.nextCursor });
  assert.deepEqual(second.listings.map(l => l.id), [gibnatId, mintId]);
});

test('classifies a valid recorded DMT-NAT mint and uses its Tapalytics script', async () => {
  const collections = setup();
  const result = await collections.classify(mintId);
  assert.deepEqual(result.collection, { slug: 'dmt-nat', name: 'DMT-NAT', kind: 'dmt', verified: 'onchain' });
  assert.deepEqual(result.attrs, [
    { name: 'block', value: 800000 },
    { name: 'element', value: mintEntry.elem.ins },
    { name: 'field', value: 11 },
  ]);
  assert.deepEqual(result.art, { type: 'dmt', preview: renderRow.render_path });
  assert.equal((await collections.info('dmt-nat')).image.preview, renderRow.render_path);
  assert.deepEqual((await collections.known('dmt')).map(({ slug }) => slug), ['dmt-nat']);
  assert.deepEqual((await collections.search('NaT')).map(({ slug }) => slug), ['dmt-nat']);
});

test('curated IDs and parents outrank DMT and onchain provenance', async () => {
  const calls = [];
  const config = { curated: [
    { slug: 'selected', name: 'Selected Mints', ids: [mintId], image: parentId },
    { slug: 'sugar', name: 'Sugar Skulls', parents: [parentId] },
  ] };
  const collections = setup({ config, calls });
  const curatedMint = await collections.classify(mintId);
  assert.deepEqual(curatedMint.collection, {
    slug: 'selected', name: 'Selected Mints', kind: 'ordinals', verified: 'curated',
  });
  assert.equal(curatedMint.art.preview, `${ord}/preview/${mintId}`);
  assert.equal((await collections.classify(childId)).collection.slug, 'sugar');
  assert.equal((await collections.info('selected')).image.preview, `${ord}/preview/${parentId}`);
  assert.ok(calls.every((url) => !url.startsWith(reader)));
  config.curated = [];
  assert.equal(await collections.info('selected'), null);
});

test('classifies an Ord child by its parent with a stable short slug', async () => {
  const collections = setup();
  const { collection, art } = await collections.classify(childId);
  assert.deepEqual(collection, {
    slug: 'p-6fb976ab49dcec01', name: 'Inscription #0', kind: 'ordinals', verified: 'onchain',
  });
  assert.equal(art.preview, `${ord}/preview/${childId}`);
  const info = await collections.info(collection.slug);
  assert.equal(info.image.preview, `${ord}/preview/${parentId}`);
  assert.equal(info.image.contentType, 'image/png');
});

test('uses the parent title from Ord CBOR metadata when one exists', async () => {
  // CBOR map with a single entry `title: Sugar Skulls`.
  const cbor = 'a1657469746c656c' + Buffer.from('Sugar Skulls').toString('hex');
  const collections = setup({ overrides: new Map([
    [`${ord}/r/metadata/${parentId}`, Response.json(cbor)],
  ]) });
  const result = await collections.classify(childId);
  assert.equal(result.collection.name, 'Sugar Skulls');
  assert.equal((await collections.search('skulls'))[0].slug, result.collection.slug);
});

test('recognizes the real #0 and bitmap fixtures and applies the numbered rule cutoffs', async () => {
  const collections = setup();
  const early = await collections.classify(parentId);
  assert.equal(early.collection.slug, 'sub10k');
  assert.equal(early.collection.verified, 'rule');
  const bitmap = await collections.classify(bitmapId);
  assert.equal(bitmap.collection.slug, 'bitmap');
  assert.deepEqual(bitmap.attrs, [{ name: 'block', value: 800000 }]);
  assert.equal(bitmap.art.content, `${ord}/content/${bitmapId}`);
  assert.ok((await collections.known('ordinals')).every(({ kind }) => kind === 'ordinals'));

  const url = `${ord}/inscription/${parentId}`;
  for (const [number, slug] of [[10_000, 'sub100k'], [100_000, undefined]]) {
    const changed = setup({ overrides: new Map([[url, Response.json({ ...fromFixture(url), number })]]) });
    assert.equal((await changed.classify(parentId)).collection?.slug, slug);
  }
});

test('rejects invalid mints, duplicate mints and mints whose deploy does not match', async () => {
  for (const result of [null, { ...mintEntry, fail: true }, { ...mintEntry, duplicate: true },
    { ...mintEntry, dep: parentId }]) {
    const collections = setup({ overrides: new Map([
      [mintLookup, Response.json({ result })],
      [`${ord}/content/${mintId}`, new Response('{"p":"tap","op":"dmt-mint"}')],
    ]) });
    const classification = await collections.classify(mintId);
    assert.equal(classification.collection, null);
    assert.equal(classification.art.type, 'inscription');
    assert.deepEqual(await collections.known('dmt'), []);
  }
});

test('prefers a script named by the deploy and ignores unrelated or unsafe render URLs', async () => {
  const calls = [];
  const explicit = setup({ calls, overrides: new Map([
    [deployLookup, Response.json({ result: { ...deployment, script_inscription: parentId } })],
  ]) });
  assert.equal((await explicit.classify(mintId)).art.preview, `${renderer}/${parentId}/${mintId}`);
  assert.ok(!calls.includes(tapalytics));

  const fallback = setup({ overrides: new Map([
    [tapalytics, Response.json({
      collections: [{ ...renderRow, script_inscription: null, render_path: 'https://elsewhere.invalid/script' }],
    })],
  ]) });
  const { scriptInscription } = fromFixture(registry).data;
  assert.equal((await fallback.classify(mintId)).art.preview, `${renderer}/${scriptInscription}/${mintId}`);
});

test('keeps DMT membership when a verified deploy has no available render script', async () => {
  const collections = setup({ overrides: new Map([
    [tapalytics, Response.json({ collections: [] })],
    [registry, Response.json({ data: { scriptInscription: null } })],
  ]) });
  const result = await collections.classify(mintId);
  assert.equal(result.collection.kind, 'dmt');
  assert.equal(result.collection.verified, 'onchain');
  assert.equal(result.art.preview, `${ord}/preview/${mintId}`);
});

test('resolves a known DMT ticker before any of its mints have been classified', async () => {
  const collections = setup();
  assert.equal((await collections.info('dmt-nat')).image.preview, `${ord}/preview/${deployId}`);
  assert.deepEqual((await collections.known('dmt')).map(({ slug }) => slug), ['dmt-nat']);
  assert.equal((await collections.classify(mintId)).art.preview, renderRow.render_path);
  assert.equal((await collections.info('dmt-nat')).image.preview, renderRow.render_path);
});

test('uses testnet Ord previews and the TAP Wallet testnet reader', async () => {
  const testOrd = CHAIN_ENDPOINTS.test.ord;
  const calls = [];
  const collections = setup({ net: 'test', calls, overrides: new Map([
    [`${testOrd}/inscription/${parentId}`, Response.json(fromFixture(`${ord}/inscription/${parentId}`))],
    [`http://31.204.118.7:55005/getDmtMintHolder/${parentId}`, Response.json({ result: null })],
  ]) });
  const item = await collections.classify(parentId);
  assert.equal(item.art.preview, `${testOrd}/preview/${parentId}`);
  assert.equal(item.collection.slug, 'sub10k');
  assert.ok(calls.every((url) => !url.startsWith(reader)));
});
