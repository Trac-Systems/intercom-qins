// In-browser fake of every tool in docs/API.md (?mock=1). Deterministic data, trades progress on timers,
// and a fake window.tapprotocol when TAP Wallet is not injected. No network.
import { ApiError, params } from './api.js';

// ---------- deterministic random ----------
let seed = 1337;
const rnd = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296; };
const pick = (a) => a[Math.floor(rnd() * a.length)];
const hex = (n) => Array.from({ length: n }, () => '0123456789abcdef'[Math.floor(rnd() * 16)]).join('');
const NOW = Date.now();
const H = 3600_000, D = 24 * H;

const BECH = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l';
const addr = (p = 'bc1q', n = 38) => p + Array.from({ length: n }, () => BECH[Math.floor(rnd() * 32)]).join('');

// ---------- collections ----------
const DEFS = [
  { slug: 'lattice-lynx', name: 'Lattice Lynx', kind: 'ordinals', style: 'lynx', verified: 'onchain', supply: 3333, floor: 1_820_000, n0: 71_204_112, traits: { Background: ['Dusk', 'Violet', 'Ink', 'Peach'], Fur: ['Grape', 'Lilac', 'Ember', 'Frost'], Eyes: ['Calm', 'Laser', 'Sleepy'], Gear: ['None', 'Visor', 'Scarf', 'Crown'] } },
  { slug: 'hash-moths', name: 'Hash Moths', kind: 'ordinals', style: 'moth', verified: 'onchain', supply: 2100, floor: 3_100_000, n0: 64_002_310, traits: { Wings: ['Coral', 'Amber', 'Rose', 'Pale'], Pattern: ['Dots', 'Bars', 'Plain'], Glow: ['Yes', 'No'] } },
  { slug: 'sat-golems', name: 'Sat Golems', kind: 'ordinals', style: 'golem', verified: 'curated', supply: 5000, floor: 940_000, n0: 58_441_020, traits: { Stone: ['Jade', 'Moss', 'Gold'], Core: ['Amber', 'Mint', 'Dark'], Mood: ['Grumpy', 'Happy', 'Stoic'] } },
  { slug: 'ember-owls', name: 'Ember Owls', kind: 'ordinals', style: 'owl', verified: 'onchain', supply: 777, floor: 6_500_000, n0: 702_118, traits: { Feather: ['Copper', 'Honey', 'Bark'], Eyes: ['Sun', 'Moon'], Perch: ['Branch', 'Block', 'None'] } },
  { slug: 'pixel-pilgrims', name: 'Pixel Pilgrims', kind: 'ordinals', style: 'pilgrim', verified: 'curated', supply: 10000, floor: 470_000, n0: 66_900_400, traits: { Robe: ['Navy', 'Sky', 'Snow'], Staff: ['Wood', 'Iron', 'None'], Mark: ['Red', 'None'] } },
  { slug: 'sub10k', name: 'sub 10k', kind: 'ordinals', style: 'sub10k', verified: 'rule', supply: 10000, floor: 21_000_000, n0: 1, traits: { Era: ['Genesis week', 'First month'], Type: ['Text', 'Image', 'HTML'] } },
  { slug: 'bitmap', name: 'Bitmap', kind: 'ordinals', style: 'bitmap', verified: 'rule', supply: 840000, floor: 120_000, n0: 0, traits: { District: ['< 100k', '100k–500k', '500k+'], Size: ['Small', 'Medium', 'Large'] } },
  { slug: 'dmt-rings', name: 'DMT-RINGS', kind: 'dmt', style: 'dmt', verified: 'onchain', supply: 21000, floor: 260_000, n0: 0, dmt: true },
  { slug: 'dmt-ore', name: 'DMT-ORE', kind: 'dmt', style: 'ore', verified: 'curated', supply: 8400, floor: 155_000, n0: 0, dmt: true },
  { slug: 'dmt-tide', name: 'DMT-TIDE', kind: 'dmt', style: 'tide', verified: 'onchain', supply: 4096, floor: 88_000, n0: 0, dmt: true },
];
const ELEMENTS = ['Nonce', 'Bits', 'Time', 'Merkle', 'Weight'];

const SELLERS = Array.from({ length: 14 }, (_, i) => ({
  identity: hex(64), online: i % 4 !== 3, seenSec: 3 + Math.floor(rnd() * 50), busy: i === 2 || i === 7, queue: i === 2 ? 2 : i === 7 ? 1 : 0,
}));
const ME = { identity: hex(64) };

const cols = new Map(); // slug -> {def, items:[Item], sales:[], chartBase}
const listings = new Map(); // id -> Listing
const activityLog = []; // {kind, listing, price, txid?, ts}

function makeItem(def, i) {
  const id = hex(64) + 'i0';
  let number, attrs = [], preview;
  if (def.dmt) {
    const block = 800_000 + Math.floor(rnd() * 72_000);
    number = 60_000_000 + Math.floor(rnd() * 40_000_000);
    const el = pick(ELEMENTS);
    // Like the app: block, element (often an inscription id), pattern, field.
    attrs = [{ name: 'block', value: block }, { name: 'element', value: def.slug === 'dmt-rings' ? hex(64) + 'i0' : el }, { name: 'pattern', value: hex(2) }, { name: 'field', value: 11 }];
    preview = `mock:${def.style}:${block}`;
    return { id, number, art: { type: 'dmt', preview }, collection: { slug: def.slug, name: def.name }, attrs, outpoint: hex(64) + ':0', value: 546, block };
  }
  if (def.slug === 'bitmap') number = Math.floor(rnd() * 840_000);
  else if (def.slug === 'sub10k') number = Math.floor(rnd() * 9_999);
  else number = def.n0 + Math.floor(rnd() * 3_000_000);
  for (const [k, vs] of Object.entries(def.traits)) attrs.push({ name: k, value: vs[Math.floor(Math.pow(rnd(), 1.4) * vs.length)] });
  preview = `mock:${def.style}:${def.slug === 'bitmap' || def.slug === 'sub10k' ? number : i + number}`;
  return { id, number, art: { type: 'inscription', preview }, collection: { slug: def.slug, name: def.name }, attrs, outpoint: hex(64) + ':0', value: def.slug === 'bitmap' ? 546 : 10_000 };
}

function makeListing(item, price, seller, own = false, ts = NOW - Math.floor(rnd() * 3 * D)) {
  const id = hex(64);
  const l = { id, item, price, seller: own ? { identity: ME.identity, online: true, seenSec: 1, busy: false, queue: 0 } : seller, payout: addr('bc1p', 58), ts, own };
  listings.set(id, l);
  return l;
}

for (const def of DEFS) {
  const c = { def, items: [], sales: [], listed: [] };
  cols.set(def.slug, c);
  // ?many=N lists N items in Pixel Pilgrims (long-list check).
  const nList = def.slug === 'pixel-pilgrims' && params.get('many') ? Number(params.get('many')) : def.slug === 'ember-owls' ? 7 : 9 + Math.floor(rnd() * 8);
  for (let i = 0; i < nList; i++) {
    const item = makeItem(def, i);
    c.items.push(item);
    const mult = i === 0 ? 1 : 1 + Math.pow(rnd(), 2) * 1.8;
    const price = Math.round((def.floor * mult) / 1000) * 1000;
    const l = makeListing(item, price, SELLERS[Math.floor(rnd() * SELLERS.length)]);
    activityLog.push({ kind: 'list', listing: l, price, ts: l.ts });
  }
  // sales history over 30 days, floor drifts
  const drift = 0.7 + rnd() * 0.6;
  const nSales = 25 + Math.floor(rnd() * 70);
  for (let i = 0; i < nSales; i++) {
    const age = Math.pow(rnd(), 1.6) * 30 * D;
    const f = def.floor * (1 + (drift - 1) * (age / (30 * D)));
    const price = Math.round(f * (1 + Math.pow(rnd(), 3) * 1.2) / 1000) * 1000;
    const item = makeItem(def, 100 + i);
    const ts = NOW - age;
    const listing = { id: hex(64), item, price, seller: SELLERS[Math.floor(rnd() * SELLERS.length)], payout: addr('bc1p', 58), ts, own: false };
    const s = { kind: 'sale', listing, price, txid: hex(64), ts };
    c.sales.push(s);
    activityLog.push(s);
  }
  c.drift = drift;
}

// own holdings (sale vaults of this app)
const holdings = [];
function addHolding(item, state, listing = null) {
  const h = { vaultId: hex(16), address: addr('bc1q', 58), item, outpoint: item ? item.outpoint : null, value: item ? item.value : 0, listing, state };
  holdings.push(h);
  return h;
}
{
  const lx = cols.get('lattice-lynx'), gm = cols.get('sat-golems'), dr = cols.get('dmt-rings'), hm = cols.get('hash-moths');
  addHolding(makeItem(lx.def, 900), 'ready');
  addHolding(makeItem(dr.def, 901), 'ready');
  const a = makeItem(gm.def, 902); gm.items.push(a);
  addHolding(a, 'listed', makeListing(a, 1_150_000, null, true, NOW - 5 * H));
  const b = makeItem(hm.def, 903); hm.items.push(b);
  addHolding(b, 'listed', makeListing(b, 3_400_000, null, true, NOW - 26 * H));
}

// ---------- events ----------
const subs = new Set();
let revision = 1;
function emit(...areas) { revision++; for (const f of subs) setTimeout(() => f({ areas, revision }), 0); }
export function subscribe(f) { subs.add(f); return () => subs.delete(f); }

// sellers' "seen" ticks; one seller goes offline / back now and then
setInterval(() => {
  for (const s of SELLERS) s.seenSec = s.online ? (s.seenSec + 5) % 60 : s.seenSec + 5;
}, 5000);

// ---------- stats ----------
const WIN = { '24h': D, '7d': 7 * D, '30d': 30 * D };
function floorOf(c) {
  let f = null;
  for (const l of listings.values()) if (l.item.collection?.slug === c.def.slug && (f == null || l.price < f)) f = l.price;
  return f ?? c.def.floor;
}
function chartOf(c, days = 14) {
  const out = [];
  const f = floorOf(c);
  for (let i = days; i >= 0; i--) {
    const t = NOW - i * D;
    const wob = 1 + Math.sin(i * 1.3 + c.def.floor) * 0.04;
    out.push({ t, floor: Math.round(f * (1 + (c.drift - 1) * (i / 30)) * wob) });
  }
  out[out.length - 1].floor = f;
  return out;
}
function collectionData(c, window = '24h') {
  const w = WIN[window] || D;
  const sales = c.sales.filter((s) => s.ts >= NOW - w);
  const chart = chartOf(c, 30);
  const f = floorOf(c);
  const back = window === '30d' ? chart[0].floor : window === '7d' ? chart[chart.length - 8].floor : chart[chart.length - 2].floor;
  const listed = [...listings.values()].filter((l) => l.item.collection?.slug === c.def.slug).length;
  return {
    slug: c.def.slug, name: c.def.name, kind: c.def.kind,
    image: { type: c.def.dmt ? 'dmt' : 'inscription', preview: `mock:${c.def.style}:${c.def.slug === 'sub10k' ? 'sub10k'.length : 7}` },
    verified: c.def.verified, floor: f,
    change24h: ((f - chart[chart.length - 2].floor) / chart[chart.length - 2].floor) * 100,
    change: ((f - back) / back) * 100,
    volume: sales.reduce((a, s) => a + s.price, 0), sales: sales.length, listed,
    owners: Math.round(c.def.supply * 0.41), supply: c.def.supply,
    chart: chart.slice(-8),
  };
}
if (cols.get('sub10k')) cols.get('sub10k').def.image = null;

// ---------- trades ----------
const trades = new Map();
function fakePsbt(nInputs) {
  const le32 = (n) => [n & 255, (n >> 8) & 255, (n >> 16) & 255, (n >>> 24) & 255];
  const tx = [...le32(2), nInputs];
  for (let i = 0; i < nInputs; i++) {
    for (let j = 0; j < 32; j++) tx.push(Math.floor(rnd() * 256));
    tx.push(...le32(i), 0, ...le32(0xfffffffd));
  }
  tx.push(1, 0x22, 0x02, 0, 0, 0, 0, 0, 0, 0x16, 0x00, 0x14, ...Array(20).fill(7), ...le32(0));
  const bytes = [0x70, 0x73, 0x62, 0x74, 0xff, 0x01, 0x00, ...(tx.length < 0xfd ? [tx.length] : [0xfd, tx.length & 255, tx.length >> 8]), ...tx, 0x00];
  for (let i = 0; i <= nInputs; i++) bytes.push(0x00); // input maps + one output map
  return btoa(String.fromCharCode(...bytes));
}

const feeBps = 150;
const feeOf = (p) => { const f = Math.floor((p * feeBps) / 10000); return f >= 546 ? f : 0; };
const netFeeOf = (feerate = 6) => feerate * 1180;

function step(t, state, extra = {}) {
  Object.assign(t, { state }, extra);
  emit('trades');
}
const FAIL = params.get('fail') !== '0';
let tradeNo = 0;
function runTrade(t) {
  const i = tradeNo++ % 6;
  const l = listings.get(t.listing.id);
  const sell = t.listing.seller;
  const later = (ms, f) => setTimeout(() => { if (t.state !== 'cancelled' && t.state !== 'failed') f(); }, ms);
  later(900 + i * 250, () => {
    if (!l) return step(t, 'failed', { error: 'Sold to someone else a moment ago.' });
    if (FAIL && i === 3) return step(t, 'failed', { error: 'Seller went offline. Nothing was spent.' });
    step(t, 'queued', { eta: 30 + (sell.queue || 0) * 30 + i * 8 });
    later(2200 + (sell.queue || 0) * 2500 + i * 1200, () => {
      const grind = Number(params.get('grind') || 35) + i * 6;
      step(t, 'grinding', { eta: grind });
      const iv = setInterval(() => {
        if (t.state !== 'grinding') return clearInterval(iv);
        t.eta = Math.max(1, t.eta - 1);
        emit('trades');
      }, 1000);
      later(grind * 1000, () => {
        clearInterval(iv);
        step(t, 'sign', { eta: undefined, psbt: fakePsbt(3) });
      });
    });
  });
}
function finishTrade(t) {
  step(t, 'signed');
  setTimeout(() => {
    step(t, 'broadcast', { txid: hex(64) });
    const l = listings.get(t.listing.id);
    if (l) {
      listings.delete(l.id);
      const c = cols.get(l.item.collection?.slug);
      const sale = { kind: 'sale', listing: l, price: l.price, txid: t.txid, ts: Date.now() };
      c?.sales.push(sale);
      activityLog.push(sale);
    }
    emit('book');
    setTimeout(() => step(t, 'confirmed'), 6000);
  }, 1600);
}

function newTrade(l, side = 'buy') {
  const t = { tid: hex(32), side, listing: l, price: l.price, fee: feeOf(l.price), networkFee: netFeeOf(), state: 'asking', ts: Date.now() };
  trades.set(t.tid, t);
  return t;
}

// ---------- tools ----------
const delay = () => new Promise((r) => setTimeout(r, 90 + Math.random() * 160));
const clone = (x) => JSON.parse(JSON.stringify(x));
const fail = (code, msg) => { throw new ApiError(code, msg); };

function filterListings(slug, { sort = 'price', min, max, attrs, online } = {}) {
  let rows = [...listings.values()].filter((l) => l.item.collection?.slug === slug);
  if (min != null) rows = rows.filter((l) => l.price >= min);
  if (max != null) rows = rows.filter((l) => l.price <= max);
  if (online) rows = rows.filter((l) => l.seller.online);
  for (const [k, v] of Object.entries(attrs || {})) {
    const vs = Array.isArray(v) ? v : [v];
    if (vs.length) rows = rows.filter((l) => l.item.attrs.some((a) => a.name === k && vs.includes(a.value)));
  }
  if (sort === 'recent') rows.sort((a, b) => b.ts - a.ts);
  else if (sort === 'number') rows.sort((a, b) => a.item.number - b.item.number);
  else if (sort === 'price_desc') rows.sort((a, b) => b.price - a.price);
  else rows.sort((a, b) => a.price - b.price);
  return rows;
}

// Same paging as the app: a cursor is the offset of the next page.
function page(rows, limit, cursor, key) {
  const start = Number(cursor ?? 0) || 0, n = Math.min(limit, 200);
  return { [key]: rows.slice(start, start + n), nextCursor: start + n < rows.length ? String(start + n) : null };
}

const handlers = {
  status: () => ({
    running: true, version: '0.1.0', net: 'main', identity: ME.identity, peers: 14, relay: { direct: 11, relayed: 3 },
    selling: { online: params.get('selling') !== 'off', listed: holdings.filter((h) => h.state === 'listed').length, busy: 0, queue: 0 },
    funds: { vaults: [], sats: 1_284_000, feeCoins: { count: 3, sats: 66_000 }, reserve: 15_000 },
    config: { feeBps, feeAddress: 'bc1p3wvz62nlrtmh44duqrw8spl7dhgpffdvza45zz0fjng3nyagx2lst5m9w9', seq: 3 },
  }),
  collections: ({ kind, sort = 'volume', window = '24h', q, limit = 50, cursor }) => {
    let rows = [...cols.values()].filter((c) => !kind || c.def.kind === kind).map((c) => collectionData(c, window));
    if (q) rows = rows.filter((r) => r.name.toLowerCase().includes(q.toLowerCase()));
    const key = sort === 'change' ? 'change' : sort;
    rows.sort((a, b) => (b[key] ?? 0) - (a[key] ?? 0));
    return page(rows, limit, cursor, 'rows');
  },
  collection: ({ slug, sort, min, max, attrs, online, limit = 60, cursor }) => {
    const c = cols.get(slug) || fail('not_found', 'Unknown collection');
    const rows = filterListings(slug, { sort, min, max, attrs, online });
    const all = filterListings(slug, {});
    const attrMap = new Map();
    for (const l of all) for (const a of l.item.attrs) {
      if (!attrMap.has(a.name)) attrMap.set(a.name, new Map());
      const m = attrMap.get(a.name);
      m.set(a.value, (m.get(a.value) || 0) + 1);
    }
    const out = collectionData(c, '24h');
    out.chart = chartOf(c, 30);
    return {
      collection: out, total: rows.length, ...page(rows, limit, cursor, 'listings'),
      attrs: [...attrMap].map(([name, m]) => ({ name, values: [...m].map(([value, count]) => ({ value, count })).sort((a, b) => b.count - a.count) })),
    };
  },
  activity: ({ slug, kind, limit = 50, cursor }) => {
    const rows = activityLog.filter((r) => (!slug || r.listing.item.collection?.slug === slug) && (!kind || r.kind === kind));
    return page(rows.slice().sort((a, b) => b.ts - a.ts), limit, cursor, 'rows');
  },
  item: ({ id }) => {
    let l = listings.get(id) || [...listings.values()].find((x) => x.item.id === id);
    let item = l?.item;
    if (!item) for (const c of cols.values()) { const s = c.sales.find((x) => x.listing.item.id === id || x.listing.id === id); if (s) { item = s.listing.item; break; } }
    if (!item) for (const h of holdings) if (h.item?.id === id) item = h.item;
    if (!item) fail('not_found', 'Unknown item');
    const c = cols.get(item.collection?.slug);
    const history = (c?.sales || []).filter((s) => s.listing.item.id === item.id).map((s) => ({ kind: 'sale', price: s.price, txid: s.txid, ts: s.ts }));
    if (!history.length && c) {
      // give items some plausible past
      const n = item.number % 3;
      for (let i = 0; i < n; i++) history.push({ kind: 'sale', price: Math.round(c.def.floor * (0.7 + i * 0.2)), txid: hex(64), ts: NOW - (40 + i * 30) * D });
    }
    return { item, listing: l || null, history };
  },
  search: ({ q = '' }) => {
    const t = q.trim().toLowerCase().replace(/^#/, '');
    if (!t) return { collections: [], items: [] };
    const collections = [...cols.values()].filter((c) => c.def.name.toLowerCase().includes(t) || c.def.slug.includes(t)).map((c) => collectionData(c));
    const items = [];
    for (const l of listings.values()) {
      if (String(l.item.number).startsWith(t.replace(/,/g, '')) || l.item.id.startsWith(t)) items.push(l.item);
      if (items.length >= 6) break;
    }
    return { collections, items };
  },
  my_items: () => ({
    ready: holdings.filter((h) => h.state === 'ready'),
    listed: holdings.filter((h) => h.state === 'listed' || h.state === 'trading'),
    moving: holdings.filter((h) => h.state === 'moving'),
    incoming: holdings.filter((h) => h.state === 'waiting').map((h) => ({ address: h.address, txid: h.txid, confirmations: h.conf || 0 })),
  }),
  trades: ({ active }) => {
    let rows = [...trades.values()];
    if (active) rows = rows.filter((t) => !['confirmed', 'failed', 'cancelled'].includes(t.state) || Date.now() - t.ts < 30 * 60_000);
    return { rows: rows.sort((a, b) => b.ts - a.ts) };
  },
  watches: () => ({ rows: watches }),
  watch: ({ slug, below }) => { const w = { id: hex(8), slug, below, hits: 0 }; watches.push(w); emit('watches'); return { id: w.id }; },
  unwatch: ({ id }) => { const i = watches.findIndex((w) => w.id === id); if (i >= 0) watches.splice(i, 1); emit('watches'); return {}; },

  fuel_address: () => ({ vaultId: 'fuel1', address: 'bc1qfu3lv4ult9h8w6x2k0n5p7r3s1t9y4z6a8c2e0g4j6m8q0u2w4y6a8c0e2g4' }),
  move_in_address: () => { const h = addHolding(null, 'waiting'); h.hidden = true; return { vaultId: h.vaultId, address: h.address }; },
  list: ({ vaultId, price, payout, confirm }) => {
    const h = holdings.find((x) => x.vaultId === vaultId) || fail('not_found', 'Unknown vault');
    if (h.state !== 'ready') fail('bad_state', 'This item is not ready to sell.');
    if (!Number.isInteger(price) || price < 546) fail('bad_price', 'Price too low.');
    const c = cols.get(h.item.collection?.slug);
    if (c && price < floorOf(c) * 0.5 && !confirm) fail('below_floor', 'Price is far below the floor.');
    const l = makeListing(h.item, price, null, true, Date.now());
    if (payout) l.payout = payout;
    h.listing = l; h.state = 'listed';
    activityLog.push({ kind: 'list', listing: l, price, ts: Date.now() });
    emit('book', 'vaults');
    return { listing: l };
  },
  reprice: ({ listingId, price, confirm }) => {
    const l = listings.get(listingId) || fail('not_found', 'Unknown listing');
    const c = cols.get(l.item.collection?.slug);
    if (c && price < floorOf(c) * 0.5 && !confirm) fail('below_floor', 'Price is far below the floor.');
    l.price = price; l.ts = Date.now();
    emit('book', 'vaults');
    return { listing: l };
  },
  delist: ({ listingId }) => {
    const l = listings.get(listingId) || fail('not_found', 'Unknown listing');
    listings.delete(listingId);
    const h = holdings.find((x) => x.listing?.id === listingId);
    if (h) { h.listing = null; h.state = 'ready'; }
    activityLog.push({ kind: 'delist', listing: l, price: l.price, ts: Date.now() });
    emit('book', 'vaults');
    return {};
  },
  move_out: ({ vaultId, to }) => {
    const h = holdings.find((x) => x.vaultId === vaultId) || fail('not_found', 'Unknown vault');
    if (!/^(bc1|tb1)[a-z0-9]{20,}$/.test(to || '')) fail('bad_address', 'That is not a Bitcoin address.');
    if (h.listing) { listings.delete(h.listing.id); h.listing = null; }
    h.state = 'moving';
    emit('vaults', 'book');
    setTimeout(() => { holdings.splice(holdings.indexOf(h), 1); emit('vaults'); }, 15000);
    return {};
  },
  approvals: () => ({ rows: approvals }),
  approve: ({ id, reject }) => {
    const i = approvals.findIndex((a) => a.id === id);
    if (i < 0) fail('not_found', 'Unknown request');
    const [a] = approvals.splice(i, 1);
    if (!reject && a.kind === 'move_out') handlers.move_out(a.args);
    emit('approvals');
    return {};
  },

  quote: ({ listingIds = [], feerate = 6 }) => {
    const ls = listingIds.map((id) => listings.get(id)).filter(Boolean);
    const price = ls.reduce((a, l) => a + l.price, 0);
    const fee = ls.reduce((a, l) => a + feeOf(l.price), 0);
    const networkFee = ls.length * netFeeOf(feerate);
    const reserve = ls.length * 15_000;
    return { total: price + fee + networkFee + reserve, price, fee, networkFee, reserve, coinsOk: true, needsSplit: false, feerate,
      amounts: ls.map((l) => l.price + feeOf(l.price) + netFeeOf(feerate) + 15_000) };
  },
  buy: ({ listingId, payer }) => {
    if (!payer?.address) fail('no_payer', 'Connect TAP Wallet first.');
    const l = listings.get(listingId) || fail('sold', 'Already sold.');
    if (!l.seller.online) fail('offline', 'Seller is offline.');
    const t = newTrade(l);
    runTrade(t);
    emit('trades');
    return { trade: t };
  },
  sweep: ({ slug, count, maxPrice, payer }) => {
    if (!payer?.address) fail('no_payer', 'Connect TAP Wallet first.');
    const rows = filterListings(slug, { online: true }).filter((l) => !l.own && (!maxPrice || l.price <= maxPrice)).slice(0, count);
    const out = rows.map((l) => { const t = newTrade(l); runTrade(t); return t; });
    emit('trades');
    return { trades: out, failed: [] };
  },
  sign_done: ({ tid, psbt }) => {
    const t = trades.get(tid) || fail('not_found', 'Unknown trade');
    if (t.state !== 'sign') fail('bad_state', 'Not waiting for a signature.');
    if (!psbt) fail('bad_psbt', 'Missing PSBT');
    t.psbt = psbt;
    finishTrade(t);
    return { trade: t };
  },
  cancel: ({ tid }) => {
    const t = trades.get(tid) || fail('not_found', 'Unknown trade');
    if (['signed', 'broadcast', 'confirmed'].includes(t.state)) fail('bad_state', 'Too late to cancel.');
    step(t, 'cancelled');
    return {};
  },
};
const watches = [];
const approvals = [];
{
  const r = holdings.find((x) => x.state === 'ready' && x.item?.collection?.slug === 'dmt-rings');
  if (r) approvals.push({ id: hex(12), kind: 'move_out', args: { vaultId: r.vaultId, to: 'bc1qv8n3d0yq7hx2wz6m4kfl5e9tjr2c3u8s0ga7pd' }, by: 'default', ts: NOW - 4 * 60_000 });
}

export async function tool(name, args = {}) {
  await delay();
  const f = handlers[name];
  if (!f) throw new ApiError('unknown_tool', `Unknown tool ${name}`);
  return clone(f(args || {}));
}

// ---------- fake TAP Wallet ----------
function fakeWallet() {
  let connected = params.get('connected') === '1';
  const account = { address: 'bc1p7xk2m3qv0d8l5zj6nqd0r4w2c9tq3a8h5e7syf0lwk8m4ue2vfrqk9d3c4', pubkey: '02' + hex(64) };
  const vaults = [];
  const mkVault = (kind, item) => ({ vaultId: hex(16), address: addr('bc1q', 58), kind, sats: item ? 546 : 250_000, confirmed: true, spent: false, collectibles: item ? [{ id: item.id, number: item.number, art: item.art, collection: item.collection }] : [], tap: [] });
  vaults.push(mkVault('collectible', makeItem(cols.get('ember-owls').def, 950)));
  vaults.push(mkVault('collectible', makeItem(cols.get('pixel-pilgrims').def, 951)));
  vaults.push(mkVault('collectible', makeItem(cols.get('dmt-tide').def, 952)));
  vaults.push(mkVault('btc', null));
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const need = () => { if (!connected) throw new Error('Not connected'); };
  return {
    isMock: true,
    requestAccounts: async () => { await wait(500); connected = true; return [account.address]; },
    getAccounts: async () => (connected ? [account.address] : []),
    getPublicKey: async () => { need(); return account.pubkey; },
    getNetwork: async () => 'livenet',
    getVersion: async () => '1.0.54',
    getCapabilities: async () => ({ version: '1.0.54', vault: { receive: true, list: true, send: true } }),
    getVaults: async () => { need(); return clone(vaults.filter((v) => !v.spent)); },
    getVaultReceiveAddress: async ({ kind }) => { need(); return { vaultId: hex(16), address: addr('bc1q', 58), kind }; },
    vaultSend: async ({ vaultId, to }) => {
      need(); await wait(1400);
      const v = vaults.find((x) => x.vaultId === vaultId);
      if (!v) throw new Error('Unknown vault');
      v.spent = true;
      const h = holdings.find((x) => x.address === to);
      if (h && v.collectibles[0]) {
        const c = v.collectibles[0];
        const def = cols.get(c.collection?.slug)?.def;
        h.item = { id: c.id, number: c.number, art: c.art, collection: c.collection, attrs: def ? makeItem(def, 0).attrs : [], outpoint: hex(64) + ':0', value: 546 };
        h.txid = hex(64); h.conf = 0; h.hidden = false;
        emit('vaults');
        setTimeout(() => { h.conf = 1; h.state = 'ready'; h.outpoint = h.item.outpoint; emit('vaults'); }, 7000);
      }
      return { txid: hex(64) };
    },
    signPsbt: async (psbtHex, opts) => { need(); await wait(900); if (!opts?.inputForSigns?.length) throw new Error('nothing to sign'); return psbtHex; },
    signPsbts: async (hexes, opts) => { need(); await wait(1100); if (opts && opts.length !== hexes.length) throw new Error('options mismatch'); return hexes.slice(); },
    pushPsbt: async () => { await wait(300); return hex(64); },
  };
}

if (!window.tapprotocol && params.get('nowallet') !== '1') window.tapprotocol = fakeWallet();
