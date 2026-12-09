// Collections are outside assets. qins reads each collection's own published metadata at runtime, in the common
// ordinals collection format: [{id, meta: {name, attributes: [{trait_type, value}], image | collection_page_img_url}}].
// Which sources exist comes from the root-signed market config (collectionSources), so new or changed collections
// never need a qins release. Files are cached on disk and refreshed with ETags; a failed refresh keeps the last copy.
import { mkdirSync, readFileSync, writeFileSync, renameSync } from 'node:fs';
import { join } from 'node:path';

export const DEFAULT_SOURCES = Object.freeze([
  {
    slug: 'dmt-gibnat', name: 'GibNat', kind: 'dmt', ticker: 'dmt-gibnat',
    items: 'https://trac-systems.github.io/gibnat-satflow-assets/satflow-gibnats.json',
    icon: 'https://trac-systems.github.io/gibnat-satflow-assets/icon.jpg',
  },
]);

/** Hosts collection metadata and images may come from (declared in agenthub.json and allowed by the page CSP). */
export const SOURCE_HOSTS = ['*.github.io', 'raw.githubusercontent.com'];
export const MAX_SOURCES = 500;
const MAX_BYTES = 64 * 1024 * 1024;
const MAX_ITEMS = 200_000;
const REFRESH = 6 * 3600_000;
const RETRY = 15 * 60_000;
const TIMEOUT = 120_000;
const INSCRIPTION_ID = /^[0-9a-f]{64}i\d+$/;

export function allowedUrl(value) {
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' || url.username || url.password || url.port) return false;
    const host = url.hostname.toLowerCase();
    return host === 'raw.githubusercontent.com' || (host.endsWith('.github.io') && host.split('.').length === 3);
  } catch { return false; }
}

export function validSource(s) {
  return !!s && typeof s === 'object' && typeof s.slug === 'string' && /^[a-z0-9][a-z0-9-]{1,63}$/.test(s.slug) &&
    typeof s.name === 'string' && s.name.trim().length > 0 && s.name.length <= 80 &&
    (s.kind === 'dmt' ? typeof s.ticker === 'string' && /^dmt-[a-z0-9-]{1,32}$/.test(s.ticker) : s.kind === 'ordinals' && s.ticker === undefined) &&
    allowedUrl(s.items) && (s.icon === undefined || allowedUrl(s.icon));
}

const text = (v, max = 200) => (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') ? String(v).slice(0, max) : null;
// Per-trait rarity labels and counts describe other traits; they do not count towards the rarity rank.
const derived = (trait) => /(^|\s)rarity(\s|$)|trait count/i.test(trait);

/** Parses one metadata file into {items: Map(id -> {name, attrs, image}), count}, with a statistical rarity rank. */
export function parseItems(json) {
  if (!Array.isArray(json)) throw new TypeError('collection metadata must be a list');
  if (json.length > MAX_ITEMS) throw new RangeError('collection metadata has too many items');
  const items = new Map();
  for (const row of json) {
    const id = row?.id;
    if (typeof id !== 'string' || !INSCRIPTION_ID.test(id) || items.has(id)) continue;
    const meta = row.meta && typeof row.meta === 'object' ? row.meta : {};
    const attrs = [];
    for (const a of Array.isArray(meta.attributes) ? meta.attributes.slice(0, 64) : []) {
      const name = text(a?.trait_type, 60), value = text(a?.value);
      if (name && value !== null) attrs.push({ name, value });
    }
    const image = [meta.image, meta.collection_page_img_url].find(allowedUrl) ?? null;
    items.set(id, { name: text(meta.name, 120) ?? undefined, attrs, image });
  }
  // Statistical rarity: an item scores the sum of (items / items with that trait value) over its traits, from the same
  // per-value counts marketplaces show. Rank 1 is the rarest; equal scores share a rank (1, 2, 2, 4). A collection
  // without traits has no rank.
  const counts = new Map();
  for (const item of items.values()) for (const a of item.attrs) if (!derived(a.name)) {
    const key = a.name + '\u0000' + a.value; counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  if (!counts.size) return { items, count: items.size };
  // Exact fractions: floating point made a few different scores look equal (or equal ones different).
  const scored = [...items.values()].map(item => [item, rarityScore(item.attrs, counts)]);
  const cmp = (a, b) => { const d = b.num * a.den - a.num * b.den; return d > 0n ? 1 : d < 0n ? -1 : 0; };
  scored.sort((a, b) => cmp(a[1], b[1]));
  let rank = 0;
  scored.forEach(([item, score], i) => {
    if (i === 0 || cmp(scored[i - 1][1], score) !== 0) rank = i + 1;
    item.rank = rank;
  });
  return { items, count: items.size };
}

const gcd = (a, b) => { while (b) [a, b] = [b, a % b]; return a; };

/** One item's rarity score without the constant factor (items): the sum of 1 / count over its traits, as {num, den}. */
export function rarityScore(attrs, counts) {
  let num = 0n, den = 1n;
  for (const a of attrs) if (!derived(a.name)) {
    const c = BigInt(counts.get(a.name + '\u0000' + a.value));
    num = num * c + den; den *= c;
    const g = gcd(num, den); num /= g; den /= g;
  }
  return { num, den };
}

/**
 * @param {{cacheDir: string, fetchImpl?: typeof fetch, log?: (m: string) => void, now?: () => number}} options
 */
export function createExternal({ cacheDir, fetchImpl = globalThis.fetch, log = () => {}, now = Date.now } = {}) {
  const dir = cacheDir ? join(cacheDir, 'collections') : null;
  if (dir) mkdirSync(dir, { recursive: true });
  let sources = new Map(DEFAULT_SOURCES.map(s => [s.slug, s]));
  const loaded = new Map();   // slug -> {source, items, count, etag, fetchedAt, url}
  const byId = new Map();     // inscription id -> slug
  const inflight = new Map();
  let changed = () => {};

  const cacheFile = slug => join(dir, slug + '.json');

  function index() {
    byId.clear();
    for (const [slug, entry] of loaded) {
      if (!sources.has(slug)) continue;
      for (const id of entry.items.keys()) if (!byId.has(id)) byId.set(id, slug);
    }
  }

  function install(source, json, meta) {
    const { items, count } = parseItems(json);
    loaded.set(source.slug, { source, items, count, ...meta });
    index();
  }

  function restore(source) {
    if (!dir) return;
    try {
      const saved = JSON.parse(readFileSync(cacheFile(source.slug), 'utf8'));
      if (saved?.url !== source.items) return;
      install(source, saved.json, { etag: saved.etag ?? null, fetchedAt: saved.fetchedAt ?? 0, url: saved.url });
    } catch { /* no cache yet */ }
  }

  async function refresh(source) {
    const have = loaded.get(source.slug);
    const fresh = have && have.url === source.items;
    const headers = fresh && have.etag ? { 'if-none-match': have.etag } : {};
    const res = await fetchImpl(source.items, { headers, redirect: 'error', signal: AbortSignal.timeout(TIMEOUT) });
    if (res.status === 304 && fresh) { have.fetchedAt = now(); return false; }
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const size = Number(res.headers.get('content-length') ?? 0);
    if (size > MAX_BYTES) throw new RangeError('collection metadata is too large');
    const body = Buffer.from(await res.arrayBuffer());
    if (body.length > MAX_BYTES) throw new RangeError('collection metadata is too large');
    const json = JSON.parse(body.toString('utf8'));
    const meta = { etag: res.headers.get('etag'), fetchedAt: now(), url: source.items };
    install(source, json, meta);
    if (dir) {
      const tmp = cacheFile(source.slug) + '.tmp';
      writeFileSync(tmp, JSON.stringify({ ...meta, json }));
      renameSync(tmp, cacheFile(source.slug));
    }
    return true;
  }

  function load(source) {
    if (inflight.has(source.slug)) return inflight.get(source.slug);
    const p = refresh(source)
      .then(updated => { if (updated) { log(`collection ${source.slug}: ${loaded.get(source.slug).count} items`); changed(); } })
      .catch(error => { const entry = loaded.get(source.slug); if (entry) entry.fetchedAt = now() - REFRESH + RETRY; log(`collection ${source.slug}: ${error.message}`); })
      .finally(() => inflight.delete(source.slug));
    inflight.set(source.slug, p);
    return p;
  }

  /** Loads every source that is missing or older than the refresh interval. */
  function tick() {
    return Promise.all([...sources.values()].filter(s => {
      const entry = loaded.get(s.slug);
      return !entry || entry.url !== s.items || now() - entry.fetchedAt >= REFRESH;
    }).map(load));
  }

  for (const source of sources.values()) restore(source);

  return {
    /** Sources from the signed config replace or add to the defaults (same slug: the config wins). */
    setSources(list = []) {
      const next = new Map(DEFAULT_SOURCES.map(s => [s.slug, s]));
      for (const s of (Array.isArray(list) ? list : []).slice(0, MAX_SOURCES)) if (validSource(s)) next.set(s.slug, s);
      sources = next;
      for (const s of sources.values()) if (!loaded.has(s.slug)) restore(s);
      index();
      return tick();
    },
    tick,
    onChange(fn) { changed = fn; },
    /** The collection item for an inscription id, or null. */
    lookup(id) {
      const slug = byId.get(id);
      if (!slug) return null;
      const entry = loaded.get(slug);
      const item = entry?.items.get(id);
      return item ? { source: entry.source, count: entry.count, ...item } : null;
    },
    source(slug) { return sources.get(slug) ?? null; },
    sources() { return [...sources.values()]; },
    status() {
      return [...sources.values()].map(s => ({ slug: s.slug, items: loaded.get(s.slug)?.count ?? 0, fetchedAt: loaded.get(s.slug)?.fetchedAt ?? null }));
    },
  };
}
