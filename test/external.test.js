import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createExternal, parseItems, validSource, allowedUrl, DEFAULT_SOURCES, rarityScore } from '../src/collections/external.js';

const id = (n) => n.toString(16).padStart(64, '0') + 'i0';
const meta = (n, traits, extra = {}) => ({ id: id(n), meta: { name: `Thing #${n}`, attributes: Object.entries(traits).map(([trait_type, value]) => ({ trait_type, value })), ...extra } });
const ITEMS = [
  meta(1, { Hat: 'Crown', Eyes: 'Laser', 'Hat Rarity': 'mythic' }, { image: 'https://example.github.io/art/1.webp' }),
  meta(2, { Hat: 'Cap', Eyes: 'Plain' }),
  meta(3, { Hat: 'Cap', Eyes: 'Plain' }, { image: 'https://evil.example.com/3.png' }),
  { id: 'not-an-id', meta: {} },
];
const SOURCE = { slug: 'things', name: 'Things', kind: 'ordinals', items: 'https://example.github.io/things/inscriptions.json' };

test('outside collection metadata: rank by trait rarity, safe image hosts only, bad rows skipped', () => {
  const { items, count } = parseItems(ITEMS);
  assert.equal(count, 3);
  assert.equal(items.get(id(1)).rank, 1, 'the only Crown + Laser is the rarest');
  assert.equal(items.get(id(1)).image, 'https://example.github.io/art/1.webp');
  assert.equal(items.get(id(3)).image, null, 'images only from declared hosts');
  assert.deepEqual(items.get(id(2)).attrs, [{ name: 'Hat', value: 'Cap' }, { name: 'Eyes', value: 'Plain' }]);
  assert.throws(() => parseItems({}), /must be a list/);
});

test('equal rarity shares a rank; trait order does not matter; a collection without traits has no rank', () => {
  // One trait, like OMB's color: 1 red, 2 blue, 3 orange.
  const colors = ['red', 'blue', 'blue', 'orange', 'orange', 'orange'].map((c, i) => meta(i + 1, { color: c }));
  const { items } = parseItems(colors);
  assert.deepEqual([...items.values()].map(i => i.rank), [1, 2, 2, 4, 4, 4]);
  // The same traits listed in another order score the same.
  const mixed = parseItems([
    { id: id(1), meta: { attributes: [{ trait_type: 'A', value: 'x' }, { trait_type: 'B', value: 'y' }, { trait_type: 'C', value: 'z' }] } },
    { id: id(2), meta: { attributes: [{ trait_type: 'C', value: 'z' }, { trait_type: 'A', value: 'x' }, { trait_type: 'B', value: 'y' }] } },
    { id: id(3), meta: { attributes: [{ trait_type: 'A', value: 'w' }, { trait_type: 'B', value: 'v' }, { trait_type: 'C', value: 'z' }] } },
  ]).items;
  assert.equal(mixed.get(id(1)).rank, mixed.get(id(2)).rank);
  assert.equal(mixed.get(id(3)).rank, 1);
  // Runestone-like: no traits at all.
  const plain = parseItems([meta(1, {}), meta(2, {})]).items;
  assert.ok([...plain.values()].every(i => i.rank === undefined));
});

test('rarity scores are exact fractions: 1/10 + 1/5 equals 1/20 + 1/4 (floating point says otherwise)', () => {
  const counts = new Map([['a\u0000x', 10], ['b\u0000y', 5], ['c\u0000z', 20], ['d\u0000w', 4]]);
  const one = rarityScore([{ name: 'a', value: 'x' }, { name: 'b', value: 'y' }], counts);
  const two = rarityScore([{ name: 'c', value: 'z' }, { name: 'd', value: 'w' }], counts);
  assert.notEqual(0.1 + 0.2, 0.05 + 0.25);
  assert.deepEqual(one, { num: 3n, den: 10n });
  assert.deepEqual(two, { num: 3n, den: 10n });
});

test('sources: only https on github.io or raw.githubusercontent.com, valid slugs and kinds', () => {
  assert.ok(validSource(SOURCE));
  assert.ok(DEFAULT_SOURCES.every(validSource));
  assert.ok(allowedUrl('https://raw.githubusercontent.com/a/b/main/x.json'));
  for (const url of ['http://example.github.io/x.json', 'https://example.com/x.json', 'https://a.b.github.io/x', 'https://u:p@example.github.io/x', 'https://example.github.io:8443/x'])
    assert.equal(allowedUrl(url), false, url);
  assert.equal(validSource({ ...SOURCE, kind: 'dmt' }), false, 'a DMT source needs its ticker');
  assert.equal(validSource({ ...SOURCE, slug: 'Bad Slug' }), false);
});

test('reads sources at runtime, caches them, refreshes with the ETag and keeps the last copy when offline', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'qord-ext-'));
  try {
    const calls = [];
    let online = true;
    const fetchImpl = async (url, { headers }) => {
      calls.push([url, headers['if-none-match'] ?? null]);
      if (!online) throw new Error('offline');
      if (url !== SOURCE.items) return headers['if-none-match'] ? new Response(null, { status: 304 }) : new Response('[]', { headers: { etag: '"e"' } });
      if (headers['if-none-match'] === '"v1"') return new Response(null, { status: 304 });
      return new Response(JSON.stringify(ITEMS), { headers: { etag: '"v1"' } });
    };
    let clock = 1_000_000;
    const a = createExternal({ cacheDir: dir, fetchImpl, now: () => clock });
    let changes = 0; a.onChange(() => changes++);
    await a.setSources([SOURCE, { slug: 'nope', name: 'Nope', kind: 'ordinals', items: 'https://example.com/x.json' }]);
    assert.deepEqual(a.sources().map(s => s.slug).sort(), ['dmt-gibnat', 'things'], 'invalid sources are ignored, defaults stay');
    assert.equal(a.lookup(id(2)).source.slug, 'things');
    assert.equal(a.lookup(id(2)).name, 'Thing #2');
    assert.equal(changes, 2, "each loaded source reports once");
    // Not due yet: no request. Due: conditional request, 304 keeps the data.
    await a.tick();
    assert.equal(calls.filter(([u]) => u === SOURCE.items).length, 1);
    clock += 7 * 3600_000;
    await a.tick();
    assert.deepEqual(calls.filter(([u]) => u === SOURCE.items).at(-1), [SOURCE.items, '"v1"']);
    assert.equal(changes, 2, "a 304 changes nothing");
    // A new instance starts from the disk copy even while the source is unreachable.
    online = false;
    const b = createExternal({ cacheDir: dir, fetchImpl, now: () => clock });
    await b.setSources([SOURCE]);
    assert.equal(b.lookup(id(1)).rank, 1);
    // A source removed from the signed config stops answering.
    await b.setSources([]);
    assert.equal(b.lookup(id(1)), null);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('refuses oversized metadata', async () => {
  const ext = createExternal({ fetchImpl: async () => new Response('[]', { headers: { 'content-length': String(65 * 1024 * 1024) } }) });
  await ext.setSources([SOURCE]);
  assert.equal(ext.status().find(s => s.slug === 'things').items, 0);
});
