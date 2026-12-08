import assert from 'node:assert/strict';
import { appendFileSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createStats } from '../src/stats.js';

const HOUR = 60 * 60 * 1_000;
const DAY = 24 * HOUR;
const now = Date.UTC(2026, 11, 6, 12, 30);

function setup(t) {
  t.mock.method(Date, 'now', () => now);
  const dataDir = mkdtempSync(join(tmpdir(), 'qord-stats-'));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  return { dataDir, stats: createStats({ dataDir }) };
}

const sale = (listingId, price, ts, slug = 'bitmap') => ({
  slug, listingId, price, txid: listingId.repeat(64), ts,
});

test('deduplicates verified sales by transaction ID across collection slugs and restarts', (t) => {
  const { stats, dataDir } = setup(t);
  const first = sale('a', 200, now - 1);
  assert.equal(stats.recordSale(first), true);
  assert.equal(stats.recordSale({ ...first, slug: 'sub10k', txid: first.txid.toUpperCase() }), false);
  const reopened = createStats({ dataDir });
  assert.equal(reopened.recordSale(first), false);
  assert.deepEqual(reopened.activity(), [
    { kind: 'sale', listing: first.listingId, price: first.price, txid: first.txid, ts: first.ts, item: first.item ?? null, slug: first.slug ?? null },
  ]);
  assert.equal(readFileSync(join(dataDir, 'sales.jsonl'), 'utf8').trim().split('\n').length, 1);
});

test('aggregates requested windows with live floor, 24-hour change, and ordered chart', (t) => {
  const { stats } = setup(t);
  stats.recordSale(sale('a', 100, now - HOUR));
  stats.recordSale(sale('b', 200, now - 3 * DAY));
  stats.recordSale(sale('c', 300, now - 8 * DAY));
  stats.recordSale(sale('d', 400, now - 31 * DAY));
  stats.recordSale(sale('e', 500, now - HOUR, 'sub10k'));
  stats.recordSale(sale('f', 600, now + 30_000));
  stats.recordFloor('bitmap', 2_000, now - 4 * HOUR);
  stats.recordFloor('bitmap', 1_000, now - DAY);
  stats.recordFloor('bitmap', 1_500, now - 2 * HOUR);
  const options = { floor: 1_250, listed: 8 };
  assert.deepEqual(stats.summary('bitmap', '24h', options), {
    floor: 1_250, change24h: 25, volume: 100, sales: 1, listed: 8,
    chart: [
      { t: now - 4.5 * HOUR, floor: 2_000 },
      { t: now - 2.5 * HOUR, floor: 1_500 },
    ],
  });
  const week = stats.summary('bitmap', '7d', options);
  assert.equal(week.volume, 300);
  assert.equal(week.sales, 2);
  assert.equal(week.chart[0].floor, 1_000);
  const month = stats.summary('bitmap', '30d', options);
  assert.equal(month.sales, 3);
  assert.equal(month.volume, 600);
  assert.equal(month.change24h, 25);
  assert.deepEqual(stats.summary('no-sales', '30d'), {
    floor: null, change24h: null, volume: 0, sales: 0, listed: 0, chart: [],
  });
});

test('keeps one floor observation per UTC hour per slug', (t) => {
  const { stats, dataDir } = setup(t);
  assert.equal(stats.recordFloor('bitmap', 300, now - 20_000), true);
  assert.equal(stats.recordFloor('bitmap', 250, now), false);
  assert.equal(stats.recordFloor('sub10k', 600, now), true);
  assert.equal(stats.recordFloor('bitmap', null, now - HOUR), true);
  const reopened = createStats({ dataDir });
  assert.equal(reopened.recordFloor('bitmap', 1, now), false);
  assert.deepEqual(reopened.summary('bitmap', '24h', { floor: 250 }).chart, [
    { t: now - 1.5 * HOUR, floor: null }, { t: now - 0.5 * HOUR, floor: 300 },
  ]);
  assert.equal(readFileSync(join(dataDir, 'floors.jsonl'), 'utf8').trim().split('\n').length, 3);
});

test('filters activity by collection, newest first, honoring the requested limit', (t) => {
  const { stats } = setup(t);
  stats.recordSale({ ...sale('a', 60, now - HOUR), item: 'inscription-a' });
  stats.recordSale(sale('b', 20, now));
  stats.recordSale({ ...sale('c', 30, now - HOUR / 2, 'sub100k'), item: 'inscription-b' });
  stats.recordSale({ ...sale('d', 40, now - HOUR / 4, null), item: 'inscription-a' });
  assert.deepEqual(stats.activity({ limit: 2 }).map(({ listing }) => listing), ['b', 'd']);
  assert.deepEqual(stats.activity({ item: 'inscription-a' }).map(({ listing }) => listing), ['d', 'a']);
  assert.deepEqual(stats.activity({ slug: 'bitmap' }).map(({ listing }) => listing), ['b', 'a']);
  assert.deepEqual(stats.activity({ limit: 0 }), []);
});

test('compacts stale rows and preserves recent rows across instances', (t) => {
  const { stats, dataDir } = setup(t);
  const old = sale('a', 100, now - 91 * DAY);
  const recent = sale('b', 200, now - 89 * DAY);
  const path = join(dataDir, 'sales.jsonl');
  writeFileSync(path, JSON.stringify(old) + '\n' + JSON.stringify(recent) + '\n');
  const floorPast = { slug: 'bitmap', floor: 300, t: now - 91 * DAY - HOUR / 2 };
  const floorCurrent = { ...floorPast, t: now - HOUR / 2 };
  const floorPath = join(dataDir, 'floors.jsonl');
  writeFileSync(floorPath, JSON.stringify(floorPast) + '\n' + JSON.stringify(floorCurrent) + '\n');
  assert.equal(stats.recordSale(old), false);
  assert.equal(stats.activity()[0].txid, recent.txid);
  assert.equal(readFileSync(path, 'utf8').trim(), JSON.stringify(recent));
  assert.equal(stats.summary('bitmap', '24h').chart.length, 1);
  assert.equal(readFileSync(floorPath, 'utf8').trim(), JSON.stringify(floorCurrent));
  const reopened = createStats({ dataDir });
  assert.equal(reopened.recordSale(sale('c', 200, now)), true);
  assert.equal(stats.recordSale(sale('c', 200, now)), false);
  assert.equal(stats.activity().length, 2);
});

test('recovers after a partial append without losing the next sale', (t) => {
  const { stats, dataDir } = setup(t);
  const file = join(dataDir, 'sales.jsonl');
  stats.recordSale(sale('a', 1, now - 20));
  appendFileSync(file, '{"slug":"bitmap","price":');
  assert.equal(stats.recordSale(sale('b', 2, now - 10)), true);
  const reopened = createStats({ dataDir });
  assert.deepEqual(reopened.activity().map(({ listing }) => listing), ['b', 'a']);
});

test('compacts before a JSONL file grows past its size cap', (t) => {
  const { stats, dataDir } = setup(t);
  const file = join(dataDir, 'sales.jsonl');
  const cap = 16 * 1024 * 1024;
  const retained = JSON.stringify(sale('a', 1, now - 20)) + '\n';
  writeFileSync(file, retained + 'x'.repeat(cap - Buffer.byteLength(retained) - 5) + '\n');
  assert.equal(stats.recordSale(sale('b', 2, now - 10)), true);
  assert.ok(statSync(file).size < 1_024);
  assert.deepEqual(stats.activity().map(({ listing }) => listing), ['b', 'a']);
});

test('a sale first recorded without its collection takes the collection when it is known, also after a restart', (t) => {
  const { stats, dataDir } = setup(t);
  const first = { ...sale('b', 10_000, now - 1, null), item: 'ab'.repeat(32) + 'i0' };
  assert.equal(stats.recordSale(first), true);
  assert.deepEqual(stats.activity({ slug: 'dmt-gibnat' }), []);
  assert.equal(stats.recordSale({ ...first, slug: 'dmt-gibnat' }), true, 'the collection replaces the empty one');
  assert.equal(stats.recordSale({ ...first, slug: 'other' }), false, 'a known collection is not replaced');
  assert.equal(stats.activity({ slug: 'dmt-gibnat' }).length, 1);
  assert.equal(stats.activity({ item: first.item }).length, 1, 'still one sale for the item');
  const reopened = createStats({ dataDir });
  assert.deepEqual(reopened.activity({ item: first.item }).map(r => r.slug), ['dmt-gibnat']);
  assert.equal(reopened.summary('dmt-gibnat', '24h').sales, 1);
});
