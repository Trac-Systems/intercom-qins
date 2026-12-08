import { CHAIN_ENDPOINTS, INSCRIPTION_ID } from '../chain/index.js';
import { createHttp, HttpError } from '../chain/http.js';

const TAP_ENDPOINTS = {
  main: {
    reader: 'https://reader.tapscope.io',
    renderer: 'https://dmt.tapalytics.xyz/render',
    inscriber: 'https://inscriber.trac.network',
  },
  test: {
    reader: 'http://31.204.118.7:55005',
    renderer: 'http://157.230.45.91:8081/render-dmt',
    inscriber: 'http://157.230.45.91:8080',
  },
};
const TAPALYTICS = 'https://api.tapalytics.xyz';
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const RULES = [
  { slug: 'sub10k', name: '<10k', kind: 'ordinals', verified: 'rule' },
  { slug: 'sub100k', name: '<100k', kind: 'ordinals', verified: 'rule' },
  { slug: 'bitmap', name: 'Bitmap', kind: 'ordinals', verified: 'onchain' },
];
// Bitmap: "<block>.bitmap" in text/plain, digits without a leading zero, not cursed, no later block than the one it was
// inscribed in, and the first such inscription of that block number. Only the first-is-first part needs an index;
// the TAP indexer keeps it (DMT builds on bitmaps), so a later copy of "800000.bitmap" is never shown as Bitmap.
const BITMAP = /^(0|[1-9]\d*)\.bitmap$/;

function isId(id) {
  return typeof id === 'string' && INSCRIPTION_ID.test(id);
}

function isTicker(ticker) {
  return typeof ticker === 'string' && ticker.startsWith('dmt-') && ticker.length > 4;
}

function parentSlug(id) {
  const [txid, index] = id.split('i');
  return `p-${txid.slice(0, 16)}${index === '0' ? '' : `i${index}`}`;
}

function renderScript(data) {
  return [data?.script_inscription, data?.scriptInscription, data?.render_script, data?.script, data?.render].find(isId);
}

function blockNumber(value) {
  if (typeof value === 'string' && /^\d+$/.test(value)) value = Number(value);
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function titleFrom(metadata) {
  if (!metadata || typeof metadata !== 'object') return undefined;
  const title = Object.entries(metadata).find(([key, value]) =>
    /^(?:name|title)$/i.test(key) && typeof value === 'string' && value.trim(),
  )?.[1];
  return title?.trim();
}

function descriptor({ slug, name, kind, verified }) {
  return { slug, name, kind, verified };
}

// Per-trait rarity labels ("Head Rarity") repeat what the rank says; the item shows its traits and its rank.
const shownAttr = (a) => !/\sRarity$/i.test(a.name);

// Our ord servers have no sat index, so art that reads sats (/r/sat/...) breaks there; it renders from UniSat's ord
// (which has one) as in TAP Wallet. Checked once per inscription: content never changes.
const SAT_RECURSION = /\/r\/sat\//;
const SAT_INDEX_PREVIEW = 'https://static.unisat.space/preview/';
const RENDERED = /^(?:text\/html|image\/svg\+xml)/i;

async function optional(load) {
  try {
    return await load();
  } catch (error) {
    if (error instanceof HttpError || error instanceof TypeError ||
        error instanceof SyntaxError || error instanceof RangeError) return null;
    throw error;
  }
}

/**
 * @param {{chain: ReturnType<import('../chain/index.js').createChain>,
 *   net?: 'main'|'test', http?: ReturnType<typeof createHttp>,
 *   config?: {curated?: Array<{slug: string, name: string, parents?: string[], ids?: string[], image?: string}>},
 *   cacheDir?: string}} options
 */
export function createCollections({ chain, net = 'main', cacheDir, http = createHttp({ cacheDir }), config = {}, external = null } = {}) {
  if (!chain) throw new TypeError('Collections require chain data');
  if (!Object.hasOwn(TAP_ENDPOINTS, net)) throw new TypeError('Invalid Bitcoin network');
  const { reader, renderer, inscriber } = TAP_ENDPOINTS[net];
  const { ord } = CHAIN_ENDPOINTS[net];
  const catalog = new Map(RULES.map((rule) => [rule.slug, { ...rule, image: null }]));

  function ordinalArt(id, contentType) {
    return {
      type: 'inscription',
      preview: `${ord}/preview/${id}`,
      content: `${ord}/content/${id}`,
      ...(contentType ? { contentType } : {}),
    };
  }

  // A collection published outside qord (see external.js): name and icon from its source.
  function dmtDescriptor(slug) {
    const collection = { slug, name: slug.toUpperCase(), kind: 'dmt', verified: 'onchain' };
    const source = external?.source(slug);
    if (source?.kind === 'dmt') {
      collection.name = source.name;
      if (source.icon) collection.image = { type: 'image', preview: source.icon };
    }
    return collection;
  }

  function externalInfo(source) {
    return {
      slug: source.slug, name: source.name, kind: source.kind, verified: source.kind === 'dmt' ? 'onchain' : 'curated',
      image: source.icon ? { type: 'image', preview: source.icon } : null,
    };
  }

  function curatedEntries() {
    return config.curated ?? [];
  }

  function curatedInfo(entry) {
    const image = [entry.image, ...(entry.parents ?? []), ...(entry.ids ?? [])].find(isId);
    return {
      slug: entry.slug, name: entry.name, kind: 'ordinals', verified: 'curated',
      image: image ? ordinalArt(image) : null,
    };
  }

  async function lookup(path, ttl) {
    try {
      const response = await http.json(reader + path, { ttl });
      if (response?.result !== null && typeof response?.result !== 'object') {
        throw new TypeError('Unexpected TAP reader result');
      }
      return response.result;
    } catch (error) {
      if (error instanceof HttpError && error.status === 404) return null;
      throw error;
    }
  }

  async function deployment(ticker) {
    const result = await lookup(`/getDeployment/${encodeURIComponent(ticker)}`, HOUR);
    return result?.dmt === true && result.tick === ticker && isId(result.ins) ? result : null;
  }

  async function artistScript(deploy, mint, inscription) {
    const onchain = renderScript(deploy);
    if (onchain) return onchain;
    const deployContent = await optional(async () => JSON.parse(await chain.content(deploy.ins, 8_192)));
    const fromContent = renderScript(deployContent);
    if (fromContent) return fromContent;

    const owner = inscription.address ?? mint.ownr;
    if (net === 'main' && owner) {
      const path = `/address/${encodeURIComponent(owner)}/collections/${encodeURIComponent(deploy.tick)}`;
      const data = await optional(() => http.json(TAPALYTICS + path, { ttl: MINUTE }));
      const row = Array.isArray(data?.collections) && data.collections.find((entry) =>
        entry?.inscription === inscription.id && entry.tick === deploy.tick &&
        (entry.token?.ins == null || entry.token.ins === deploy.ins),
      );
      const script = renderScript(row);
      if (script) return script;
      if (typeof row?.render_path === 'string') {
        const path = row.render_path.slice(renderer.length + 1).split('/');
        if (row.render_path.startsWith(renderer + '/') && path.length === 2 &&
            isId(path[0]) && path[1] === inscription.id) return path[0];
      }
    }

    // TAP Wallet falls back to the ticker-level script from its inscription service.
    const path = `/v1/inscribe/order/unats/${encodeURIComponent(deploy.tick)}`;
    const data = await optional(() => http.json(inscriber + path, { ttl: HOUR }));
    return renderScript(data?.data);
  }

  async function classifyDmt(inscription, ordinal) {
    // The reader's holder table only contains successful mints. The ticker mint
    // history also contains rejected mints and cannot prove membership by itself.
    const mint = await lookup(`/getDmtMintHolder/${inscription.id}`, MINUTE);
    const block = blockNumber(mint?.dmtblck);
    if (mint?.ins !== inscription.id || mint.fail || mint.duplicate ||
        !isTicker(mint.tick) || !isId(mint.dep) || block === null) return null;
    const deploy = await deployment(mint.tick);
    if (!deploy || deploy.ins !== mint.dep) return null;

    const script = await artistScript(deploy, mint, inscription);
    const art = script ? { type: 'dmt', preview: `${renderer}/${script}/${inscription.id}` } : ordinal;
    const collection = dmtDescriptor(mint.tick);
    const existing = catalog.get(collection.slug);
    if (!existing || (!collection.image && existing.image?.type !== 'dmt' && art.type === 'dmt')) {
      catalog.set(collection.slug, { ...collection, image: collection.image ?? art });
    }

    const attrs = [{ name: 'block', value: block }];
    const ext = external?.lookup(inscription.id);
    if (ext && ext.source.kind === 'dmt' && ext.source.ticker === mint.tick) {
      attrs.push(...ext.attrs.filter(shownAttr));
      return {
        ...(ext.name ? { name: ext.name } : {}), collection, attrs, rank: ext.rank, of: ext.count,
        art: ext.image ? { type: 'image', preview: ext.image, fallback: art.preview } : art,
      };
    }

    for (const [name, value] of [
      ['element', mint.elem?.ins ?? mint.elem?.tick],
      ['pattern', mint.elem?.pat ?? mint.pat],
      ['field', mint.elem?.fld],
    ]) {
      if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
        attrs.push({ name, value });
      }
    }

    return { collection, attrs, art };
  }

  async function classifyParent(id) {
    const slug = parentSlug(id);
    let entry = catalog.get(slug);
    if (entry) return descriptor(entry);

    const parent = await chain.inscription(id);
    const metadata = await optional(() => chain.inscriptionMetadata?.(id));
    const name = titleFrom(metadata) ?? titleFrom(parent) ??
      (Number.isSafeInteger(parent.number) ? `Inscription #${parent.number}` : `Inscription ${id.slice(0, 16)}`);
    entry = {
      slug, name, kind: 'ordinals', verified: 'onchain',
      image: ordinalArt(id, parent.contentType),
    };
    catalog.set(slug, entry);
    return descriptor(entry);
  }

  async function satIndexArt(inscription, art) {
    if (net !== 'main' || !RENDERED.test(inscription.effectiveType ?? inscription.contentType ?? '')) return art;
    const check = await optional(() => http.immutable(`sat-recursion:${inscription.id}`, async () => {
      let body;
      try {
        body = await chain.content(inscription.id, 64 * 1024);
      } catch (error) {
        // Too large or not text: decided for good. Network and server errors are not cached.
        if (error instanceof RangeError || error?.message === 'Expected text or JSON content') return { sat: false };
        throw error;
      }
      return { sat: typeof body === 'string' && SAT_RECURSION.test(body) };
    }));
    return check?.sat ? { ...art, preview: SAT_INDEX_PREVIEW + inscription.id } : art;
  }

  async function canonicalBitmap(inscription) {
    const { id, number, contentType, contentLength, height } = inscription;
    if (!Number.isSafeInteger(number) || number < 0 || !/^text\/plain/i.test(contentType ?? '') ||
        !Number.isSafeInteger(contentLength) || contentLength > 32) return null;
    const body = await optional(() => chain.content(id, 32));
    const match = typeof body === 'string' && BITMAP.exec(body);
    const block = match ? blockNumber(match[1]) : null;
    if (block === null || (Number.isSafeInteger(height) && block > height)) return null;
    // A confirmed bitmap stays the bitmap of its block for good; "not (yet) indexed" is asked again soon.
    const known = await lookup(`/getBitmapByInscription/${id}`, MINUTE);
    return known?.ins === id && blockNumber(known.bm) === block ? block : null;
  }

  async function ruleFor(inscription) {
    const block = await optional(() => canonicalBitmap(inscription));
    if (block !== null) return { slug: 'bitmap', attrs: [{ name: 'block', value: block }] };
    const { number } = inscription;
    // Cursed inscriptions have negative numbers; they are not among the first 100,000.
    if (Number.isSafeInteger(number) && number >= 0 && number < 100_000) {
      return { slug: number < 10_000 ? 'sub10k' : 'sub100k', attrs: [] };
    }
    return null;
  }

  async function classify(id) {
    if (!isId(id)) throw new TypeError('Invalid inscription ID');
    const inscription = await chain.inscription(id);
    const art = await satIndexArt(inscription, ordinalArt(id, inscription.contentType));
    const curated = curatedEntries().find((entry) =>
      entry.ids?.includes(id) || inscription.parents.some((parent) => entry.parents?.includes(parent)),
    );
    if (curated) return { collection: descriptor(curatedInfo(curated)), attrs: [], art };
    const ext = external?.lookup(id);
    if (ext && ext.source.kind === 'ordinals') {
      const info = externalInfo(ext.source);
      if (!catalog.has(info.slug)) catalog.set(info.slug, { ...info, image: info.image ?? art });
      return { ...(ext.name ? { name: ext.name } : {}), collection: descriptor(info), attrs: ext.attrs.filter(shownAttr),
        rank: ext.rank, of: ext.count, art };
    }

    const dmt = await classifyDmt(inscription, art);
    if (dmt) return dmt;
    const parent = inscription.parents[0];
    if (parent) return { collection: await classifyParent(parent), attrs: [], art };

    const rule = await ruleFor(inscription);
    if (!rule) return { collection: null, attrs: [], art };
    const entry = catalog.get(rule.slug);
    if (!entry.image) catalog.set(rule.slug, { ...entry, image: art });
    return { collection: descriptor(entry), attrs: rule.attrs, art };
  }

  async function info(slug) {
    const curated = curatedEntries().find((entry) => entry.slug === slug);
    if (curated) return curatedInfo(curated);
    const source = external?.source(slug);
    if (source?.kind === 'ordinals') return catalog.get(slug) ?? externalInfo(source);
    const known = catalog.get(slug);
    if (known) return known;
    if (!isTicker(slug)) return null;

    const deploy = await deployment(slug);
    if (!deploy) return null;
    const collection = dmtDescriptor(slug);
    const entry = { ...collection, image: collection.image ?? ordinalArt(deploy.ins) };
    catalog.set(slug, entry);
    return entry;
  }

  async function known(kind) {
    const rows = new Map(catalog);
    // Every published source shows from the start, DMT or ordinals, also before one of its items was seen.
    for (const source of external?.sources() ?? []) if (!rows.has(source.slug)) rows.set(source.slug, externalInfo(source));
    for (const entry of curatedEntries()) rows.set(entry.slug, curatedInfo(entry));
    return [...rows.values()].filter((entry) => kind == null || entry.kind === kind);
  }

  async function search(query) {
    const term = String(query ?? '').trim().toLowerCase();
    return (await known()).filter(({ slug, name }) => slug.toLowerCase().includes(term) || name.toLowerCase().includes(term));
  }

  return { classify, info, known, search };
}
