import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { createChain, CHAIN_ENDPOINTS } from '../src/chain/index.js';
import { createHttp } from '../src/chain/http.js';
import { createCollections } from '../src/collections/index.js';
import { createExternal } from '../src/collections/external.js';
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
const gibnatMeta = readFileSync(new URL('./fixtures/gibnat-meta.json', import.meta.url), 'utf8');
const gibnatBlocks = { [gibnatId]: 123045, [rareGibnat]: 44194, [mythicGibnat]: 43553 };

// The GibNat source as the app reads it at runtime: its own published metadata file.
async function gibnatExternal() {
  const external = createExternal({ fetchImpl: async (url) => {
    assert.equal(url, `${assets}/satflow-gibnats.json`);
    return new Response(gibnatMeta, { headers: { etag: '"x"' } });
  } });
  await external.tick();
  return external;
}

function setup({ config, overrides = new Map(), calls = [], net, external } = {}) {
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
  return createCollections({ net, config, external, chain: createChain({ net, fetch }), http: createHttp({ fetch }) });
}

async function gibnatFixture({ ticker = gibnatTicker, ids = [gibnatId], mint = {}, deploy = {} } = {}) {
  // Model the TAP payloads on the recorded dmt-nat fixture using the GibNat ticker and snapshot IDs.
  const overrides = new Map([
    [`${reader}/getDeployment/${ticker}`, Response.json({ result: {
      ...deployment, tick: ticker, script_inscription: parentId, ...deploy,
    } })],
  ]);
  for (const id of ids) {
    const ordinal = { ...fromFixture(`${ord}/inscription/${mintId}`), id };
    const holder = { ...mintEntry, ins: id, tick: ticker, dmtblck: gibnatBlocks[id] ?? 830590, ...mint };
    overrides.set(`${ord}/inscription/${id}`, Response.json(ordinal));
    overrides.set(`${reader}/getDmtMintHolder/${id}`, Response.json({ result: holder }));
  }
  const http = new Map([...overrides].map(([url, response]) => [url, () => response.clone()]));
  return setup({ overrides: http, external: await gibnatExternal() });
}

test('reads GibNat names, traits, rank and WebP art from its published metadata, with a renderer fallback', async () => {
  const collections = await gibnatFixture();
  const image = { type: 'image', preview: `${assets}/icon.jpg` };
  assert.deepEqual((await collections.info(gibnatTicker)).image, image);
  const item = await collections.classify(gibnatId);
  assert.equal(item.name, 'GibNat #123045');
  assert.deepEqual(item.collection, { slug: gibnatTicker, name: 'GibNat', kind: 'dmt', verified: 'onchain', image });
  const attrs = Object.fromEntries(item.attrs.map(({ name, value }) => [name, value]));
  assert.equal(attrs.block, 123045);
  assert.equal(attrs.Jacket, 'Jacket 9');
  assert.equal(attrs['Rarity Level'], 'Uncommon');
  assert.equal(attrs['Jacket Rarity'], undefined, 'per-trait rarity labels are not shown');
  assert.ok(item.rank >= 1 && item.rank <= item.of && item.of === 40);
  assert.deepEqual(item.art, {
    type: 'image', preview: `${assets}/images/${gibnatId}.webp`, fallback: `${renderer}/${parentId}/${gibnatId}`,
  });
  assert.deepEqual((await collections.known('dmt'))[0].image, image);
});

test('keeps verified GibNat mints outside the snapshot on the generic DMT path', async () => {
  const collections = await gibnatFixture({ ids: [mintId] });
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
    const collections = await gibnatFixture(fixture);
    const item = await collections.classify(gibnatId);
    assert.equal(item.collection, null);
    assert.equal(item.art.type, 'inscription');
    // The published GibNat collection is listed from the start; a rejected mint adds no collection of its own.
    assert.deepEqual((await collections.known('dmt')).map(({ slug }) => slug), [gibnatTicker]);
  }
  const otherTicker = await (await gibnatFixture({ ticker: 'dmt-nat' })).classify(gibnatId);
  assert.equal(otherTicker.collection.slug, 'dmt-nat');
  assert.equal(otherTicker.name, undefined);
  assert.equal(otherTicker.art.type, 'dmt');
});

test('filters GibNat listings by traits and sorts by rarity before pagination', async () => {
  const ids = [gibnatId, rareGibnat, mythicGibnat, mintId];
  const collections = await gibnatFixture({ ids });
  const listings = await Promise.all(ids.map(async (id, index) => ({
    id, item: { id, ...await collections.classify(id) }, price: 1000 + index * 100, online: true,
  })));
  const market = { book: { listings: () => [...listings] }, collections, listingView: l => l };
  const caller = { kind: 'owner' };
  const filtered = await callTool(market, caller, 'collection', { slug: gibnatTicker, attrs: { Jacket: 'Jacket 9' } });
  assert.deepEqual(filtered.listings.map(l => l.id), [gibnatId]);
  assert.ok(filtered.attrs.find(a => a.name === 'Jacket').values.some(v => v.value === 'Jacket 9'));
  assert.equal(filtered.collection.image.preview, `${assets}/icon.jpg`);

  const byRank = listings.filter(l => l.item.rank).sort((a, b) => a.item.rank - b.item.rank).map(l => l.id);
  const first = await callTool(market, caller, 'collection', { slug: gibnatTicker, sort: 'rarity', limit: 2 });
  assert.deepEqual(first.listings.map(l => l.id), byRank.slice(0, 2));
  const second = await callTool(market, caller, 'collection', { slug: gibnatTicker, sort: 'rarity', limit: 2, cursor: first.nextCursor });
  assert.deepEqual(second.listings.map(l => l.id), [byRank[2], mintId], 'items without a rank come last');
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
  for (const [number, slug] of [[10_000, 'sub100k'], [100_000, undefined], [-5, undefined]]) {
    const changed = setup({ overrides: new Map([[url, Response.json({ ...fromFixture(url), number })]]) });
    assert.equal((await changed.classify(parentId)).collection?.slug, slug);
  }
});

test('Bitmap only for the first valid inscription of a block: copies and invalid forms are not Bitmap', async () => {
  const copy = 'ab'.repeat(32) + 'i0';
  const real = fromFixture(`${ord}/inscription/${bitmapId}`);
  const cases = [
    // A later copy of 800000.bitmap passes every local rule; the index says it is not the bitmap of 800000.
    ['copy', '800000.bitmap', {}, { result: null }],
    ['index names another inscription', '800000.bitmap', {}, { result: { bm: 800000, ins: bitmapId } }],
    ['leading zero', '0800000.bitmap', {}, null],
    ['future block', '800001.bitmap', {}, null],
    ['cursed', '800000.bitmap', { number: -12 }, null],
    ['not text/plain', '800000.bitmap', { content_type: 'text/html;charset=utf-8' }, null],
    ['trailing newline', '800000.bitmap\n', {}, null],
  ];
  for (const [label, body, meta, index] of cases) {
    const calls = [];
    const overrides = new Map([
      [`${ord}/inscription/${copy}`, () => Response.json({ ...real, id: copy, number: 90_000_000, content_length: body.length, ...meta })],
      [`${ord}/content/${copy}`, () => new Response(body, { headers: { 'content-type': 'text/plain;charset=utf-8' } })],
      [`${reader}/getDmtMintHolder/${copy}`, () => Response.json({ result: null })],
      [`${reader}/getBitmapByInscription/${copy}`, () => Response.json(index ?? { result: null })],
    ]);
    const result = await setup({ overrides, calls }).classify(copy);
    assert.equal(result.collection, null, label);
    if (!index) assert.ok(!calls.some((u) => u.includes('getBitmapByInscription')), `${label}: decided without the index`);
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

test('art that reads sats (/r/sat/) previews from an ord with a sat index; checked once, other art unchanged', async () => {
  const satArt = '87aeec7f39914cf504523e669536f95ecaf1bfb9e31172d7458388644cd5b3cei357';
  const plainArt = '87aeec7f39914cf504523e669536f95ecaf1bfb9e31172d7458388644cd5b3cei358';
  const base = { ...fromFixture(`${ord}/inscription/${mintId}`), parents: [], number: 83187621, content_type: null, content_length: null, effective_content_type: 'text/html;charset=utf-8' };
  const html = (body) => () => new Response(`<html><script>${body}</script></html>`, { headers: { 'content-type': 'text/html;charset=utf-8' } });
  const overrides = new Map([
    [`${ord}/inscription/${satArt}`, () => Response.json({ ...base, id: satArt })],
    [`${ord}/inscription/${plainArt}`, () => Response.json({ ...base, id: plainArt, number: 83187622 })],
    [`${ord}/content/${satArt}`, html("fetch('/r/sat/854398411017953/at/-1')")],
    [`${ord}/content/${plainArt}`, html("fetch('/r/blockheight')")],
    [`${reader}/getDmtMintHolder/${satArt}`, () => Response.json({ result: null })],
    [`${reader}/getDmtMintHolder/${plainArt}`, () => Response.json({ result: null })],
  ]);
  const calls = [];
  const collections = setup({ overrides, calls });
  const sat = await collections.classify(satArt);
  assert.equal(sat.art.preview, `https://static.unisat.space/preview/${satArt}`);
  assert.equal(sat.art.content, `${ord}/content/${satArt}`);
  const plain = await collections.classify(plainArt);
  assert.equal(plain.art.preview, `${ord}/preview/${plainArt}`);
  await collections.classify(satArt);
  assert.equal(calls.filter(u => u === `${ord}/content/${satArt}`).length, 1, 'content read once');
});
