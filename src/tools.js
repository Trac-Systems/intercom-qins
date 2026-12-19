// Tools of docs/API.md: one table for the page (owner session) and agents (MCP). Agents never spend or move value
// on their own: buys need the person's TAP Wallet signature on the page, moves need the person's approval there.
import { randomBytes } from 'node:crypto';
import { OTHER } from './book.js';

const err = (code, message) => Object.assign(new Error(message), { code });
const str = { type: 'string' };
const int = { type: 'integer' };
const obj = (properties = {}, required = []) => ({ type: 'object', properties, required, additionalProperties: false });
const payer = obj({ address: str, publicKey: str }, ['address']);
// Outpoints (txid:vout) of coins whose inscription the person marked spendable in TAP Wallet (getBitcoinUtxos isUserSpendable).
const marked = { type: 'array', items: str, maxItems: 50 };

export const TOOLS = [
  { name: 'status', who: 'all', description: 'Market status: network, peers, home router mode, selling online, listings, the app\'s BTC (vaults, fee coins), fee config.', inputSchema: obj() },
  { name: 'home_router', who: 'all', description: 'Read or save home router mode. Change it only at the user\'s request. Changes apply after restart.', inputSchema: obj({ enable: { type: 'boolean' } }) },
  { name: 'collections', who: 'all', description: 'All collections (ordinals and DMT together) with floor, change, volume, sales and listed counts; kind narrows to one kind.', inputSchema: obj({ kind: { enum: ['ordinals', 'dmt'] }, sort: { enum: ['volume', 'floor', 'sales', 'listed', 'change'] }, window: { enum: ['24h', '7d', '30d'] }, q: str, limit: int, cursor: str }) },
  { name: 'collection', who: 'all', description: 'One collection: listings (cheapest first by default), attribute filters, stats.', inputSchema: obj({ slug: str, sort: { enum: ['price', 'recent', 'number', 'rarity'] }, min: int, max: int, attrs: { type: 'object' }, online: { type: 'boolean' }, limit: int, cursor: str }, ['slug']) },
  { name: 'activity', who: 'all', description: 'Recent verified sales (and listings) overall or for one collection.', inputSchema: obj({ slug: str, kind: { enum: ['sale', 'list', 'delist'] }, limit: int, cursor: str }) },
  { name: 'item', who: 'all', description: 'One item by listing id or inscription id: art, collection, attributes, listing, seller presence.', inputSchema: obj({ id: str }, ['id']) },
  { name: 'search', who: 'all', description: 'Find collections and items by name, slug, inscription id or number.', inputSchema: obj({ q: str }, ['q']) },
  { name: 'my_items', who: 'all', description: 'Your sale vaults: incoming, ready to sell, listed, moving.', inputSchema: obj() },
  { name: 'trades', who: 'all', description: 'Your buys and sales with their state.', inputSchema: obj({ active: { type: 'boolean' } }) },
  { name: 'watches', who: 'all', description: 'Your price watches and their hits.', inputSchema: obj() },
  { name: 'move_in_address', who: 'all', description: 'A fresh sale-vault address. Send exactly one item there (from TAP Wallet).', inputSchema: obj() },
  { name: 'moved_in', who: 'all', description: 'The item was sent to this move-in address (TAP Wallet returned txid): show it as incoming now.', inputSchema: obj({ vaultId: str, txid: str, itemId: str }, ['vaultId']) },
  { name: 'release_address', who: 'all', description: 'Nothing was sent to this move-in address (the wallet send failed or was declined): the next move_in_address may hand it out again.', inputSchema: obj({ vaultId: str }, ['vaultId']) },
  { name: 'list', who: 'all', description: 'List an item of a ready sale vault at a price in sats. payout: a fresh vault address that never received anything (default: a new BTC vault of this app). Below half the floor needs confirm:true.', inputSchema: obj({ vaultId: str, price: int, payout: str, confirm: { type: 'boolean' } }, ['vaultId', 'price']) },
  { name: 'reprice', who: 'all', description: 'Change the price of your listing (sats).', inputSchema: obj({ listingId: str, price: int, confirm: { type: 'boolean' } }, ['listingId', 'price']) },
  { name: 'delist', who: 'all', description: 'Take your listing down (free).', inputSchema: obj({ listingId: str }, ['listingId']) },
  { name: 'move_out', who: 'all', description: 'Move an item (or the BTC of a payout/fuel vault) out to an address, best a fresh TAP Wallet vault address. The fee comes from the coin\'s own reserve or a single-use fee coin. From an agent this waits for the person to approve it in the market page.', inputSchema: obj({ vaultId: str, to: str }, ['vaultId', 'to']) },
  { name: 'fuel_address', who: 'all', description: 'A vault address of this app for BTC that pays network fees of moves when an item carries no fee reserve.', inputSchema: obj() },
  { name: 'set_reserve', who: 'owner', description: 'Fee reserve (sats) added to every bought item and topped up on moves (page only).', inputSchema: obj({ reserve: int }, ['reserve']) },
  { name: 'approve', who: 'owner', description: 'Approve a pending agent request (page only).', inputSchema: obj({ id: str, reject: { type: 'boolean' } }, ['id']) },
  { name: 'approvals', who: 'all', description: 'Pending agent requests that wait for the person.', inputSchema: obj() },
  { name: 'quote', who: 'all', description: 'Total cost of buying listings: price + market fee + network fee, and whether the coins suffice.', inputSchema: obj({ listingIds: { type: 'array', items: str }, payer, reserve: int, feerate: int, coinType: { enum: ['p2wpkh'] }, marked }, ['listingIds', 'payer']) },
  { name: 'split_coins', who: 'all', description: 'A PSBT for TAP Wallet that makes one plain coin per amount at the payer\'s address, using inscriptions marked spendable when plain BTC is short (each inscription stays at the payer\'s address). Then buy with waitForCoins.', inputSchema: obj({ payer, amounts: { type: 'array', items: int }, feerate: int, marked }, ['payer', 'amounts']) },
  { name: 'buy', who: 'all', description: 'Start buying a listing. Nothing is spent until the person signs in TAP Wallet on the market page.', inputSchema: obj({ listingId: str, payer, to: str, change: str, reserve: int, feerate: int, maxPrice: int, waitForCoins: { type: 'boolean' }, freed: { type: 'boolean' } }, ['listingId', 'payer']) },
  { name: 'buy_many', who: 'all', description: 'Start buying several listings at once, each to its own address (to[i] or "market"). Needs the person\'s TAP Wallet signature.', inputSchema: obj({ listingIds: { type: 'array', items: str }, payer, to: { type: 'array', items: str }, change: { type: 'array', items: str }, reserve: int, feerate: int, marked }, ['listingIds', 'payer']) },
  { name: 'sweep', who: 'all', description: 'Start buying the N cheapest online listings of a collection up to maxPrice each. Needs the person\'s TAP Wallet signature.', inputSchema: obj({ slug: str, count: int, maxPrice: int, payer, to: { type: 'array', items: str }, change: { type: 'array', items: str }, reserve: int, feerate: int, marked }, ['slug', 'count', 'maxPrice', 'payer']) },
  { name: 'sign_done', who: 'owner', description: 'Hand back the PSBT TAP Wallet signed (page only).', inputSchema: obj({ tid: str, psbt: str }, ['tid', 'psbt']) },
  { name: 'cancel', who: 'all', description: 'Cancel a buy that is not signed yet.', inputSchema: obj({ tid: str }, ['tid']) },
  { name: 'watch', who: 'all', description: 'Alert when a collection has an online listing below a price (sats).', inputSchema: obj({ slug: str, below: int }, ['slug', 'below']) },
  { name: 'unwatch', who: 'all', description: 'Remove a watch.', inputSchema: obj({ id: str }, ['id']) },
  { name: 'backup', who: 'owner', description: 'Write a backup of all vault and fee-coin keys to a private file in the data directory.', inputSchema: obj() },
];

export function toolsFor(caller) {
  return TOOLS.filter(t => t.who === 'all' || caller.kind === 'owner').map(({ name, description, inputSchema }) => ({ name, description, inputSchema }));
}

const WINDOWS = { '24h': 24 * 3600_000, '7d': 7 * 24 * 3600_000, '30d': 30 * 24 * 3600_000 };
// Rank 1 is the rarest item of a collection (from its published traits); items without a rank sort last.
const rarityRank = (listing) => listing.item?.rank ?? Infinity;

async function collectionRows(market, { kind = null, sort = 'volume', window = '7d', q, limit = 50, cursor } = {}) {
  const groups = new Map();
  for (const l of market.book.listings({})) {
    const c = l.item?.collection;
    if (!c || (kind && c.kind !== kind)) continue;
    let g = groups.get(c.slug);
    if (!g) { g = { collection: c, listings: [], art: c.image ?? l.item.art }; groups.set(c.slug, g); }
    g.listings.push(l);
  }
  for (const c of (await market.collections.known?.(kind).catch?.(() => []) ?? [])) if (!groups.has(c.slug)) groups.set(c.slug, { collection: c, listings: [], art: c.image ?? null });
  // "Other ordinals" stays in the table while it has sales, also when nothing is listed.
  if (kind !== 'dmt' && !groups.has(OTHER.slug) && (market.stats?.activity({ slug: OTHER.slug, limit: 1 }) ?? []).length) groups.set(OTHER.slug, { collection: OTHER, listings: [], art: null });
  let rows = [];
  for (const [slug, g] of groups) {
    const online = g.listings.filter(l => l.online);
    const floor = online.length ? Math.min(...online.map(l => l.price)) : null;
    const s = market.stats?.summary(slug, window, { floor, listed: online.length }) ?? {};
    rows.push({ slug, name: g.collection.name ?? slug, kind: g.collection.kind ?? 'ordinals', image: g.art ?? null, verified: g.collection.verified ?? 'rule',
      floor, change24h: s.change24h ?? null, change: s.change ?? s.change24h ?? null, volume: s.volume ?? 0, sales: s.sales ?? 0, listed: online.length, supply: g.collection.supply ?? null, chart: s.chart ?? [] });
  }
  if (q) { const n = q.toLowerCase(); rows = rows.filter(r => r.name.toLowerCase().includes(n) || r.slug.includes(n)); }
  const key = { volume: r => r.volume, floor: r => r.floor ?? 0, sales: r => r.sales, listed: r => r.listed, change: r => r.change24h ?? -1e9 }[sort] ?? (r => r.volume);
  rows.sort((a, b) => key(b) - key(a) || b.listed - a.listed);
  const start = Number(cursor ?? 0) || 0;
  return { rows: rows.slice(start, start + Math.min(limit, 200)), nextCursor: start + limit < rows.length ? String(start + limit) : null };
}

async function collectionView(market, { slug, sort = 'price', min, max, attrs, online = true, limit = 60, cursor }) {
  let ls = market.book.listings({ slug, online });
  const attrCounts = new Map();
  for (const l of ls) for (const a of l.item?.attrs ?? []) {
    const m = attrCounts.get(a.name) ?? new Map(); m.set(a.value, (m.get(a.value) ?? 0) + 1); attrCounts.set(a.name, m);
  }
  if (Number.isSafeInteger(min)) ls = ls.filter(l => l.price >= min);
  if (Number.isSafeInteger(max)) ls = ls.filter(l => l.price <= max);
  // Several values of one attribute: any of them (OR); different attributes: all (AND).
  if (attrs && typeof attrs === 'object') for (const [k, v] of Object.entries(attrs)) {
    const want = new Set((Array.isArray(v) ? v : [v]).map(String));
    ls = ls.filter(l => (l.item?.attrs ?? []).some(a => a.name === k && want.has(String(a.value))));
  }
  const byPrice = (a, b) => a.price - b.price;
  const key = {
    price: byPrice,
    recent: (a, b) => b.ts - a.ts,
    number: (a, b) => (a.item?.number ?? 1e12) - (b.item?.number ?? 1e12),
    rarity: (a, b) => rarityRank(a) - rarityRank(b) || byPrice(a, b),
  }[sort] ?? byPrice;
  ls.sort(key);
  const all = await collectionRows(market, { limit: 10_000 });
  const info = all.rows.find(r => r.slug === slug) ?? (await market.collections.info?.(slug).catch(() => null)) ?? { slug, name: slug };
  const start = Number(cursor ?? 0) || 0;
  return { collection: info, ranked: ls.some(l => l.item?.rank), total: ls.length, listings: ls.slice(start, start + Math.min(limit, 200)).map(l => market.listingView(l)),
    attrs: [...attrCounts].map(([name, m]) => ({ name, values: [...m].map(([value, count]) => ({ value, count })).sort((a, b) => b.count - a.count) })),
    nextCursor: start + limit < ls.length ? String(start + limit) : null };
}

const described = new Map();
/** Collection metadata changed: item descriptions are built again on next use. */
export function forgetDescriptions() { described.clear(); }
async function describeItem(market, id) {
  if (described.has(id)) return described.get(id);
  const c = await market.collections.classify(id).catch(() => null);
  const meta = await market.chain.inscription(id).catch(() => null);
  const item = { id, number: meta?.number ?? null, ...(c?.name ? { name: c.name } : {}), ...(c?.rank ? { rank: c.rank, of: c.of } : {}), art: c?.art ?? null, collection: c?.collection ?? OTHER, attrs: c?.attrs ?? [] };
  if (described.size > 2000) described.clear();
  described.set(id, item);
  return item;
}

export async function callTool(market, caller, name, args = {}) {
  const def = TOOLS.find(t => t.name === name);
  if (!def || (def.who === 'owner' && caller.kind !== 'owner')) throw err('not_found', 'Unknown tool');
  const page = caller.kind === 'owner';
  switch (name) {
    case 'status': return market.status();
    case 'home_router': {
      if (Object.keys(args).some(key => key !== 'enable') || (args.enable !== undefined && typeof args.enable !== 'boolean')) {
        throw err('invalid_argument', 'Use an optional boolean enable');
      }
      return market.homeRouterMode(args.enable);
    }
    case 'collections': return collectionRows(market, args);
    case 'collection': return collectionView(market, args);
    case 'activity': {
      // Sales carry the listing id and the inscription id: describe the item so the page can show it.
      const start = Math.max(0, Number(args.cursor ?? 0) || 0), limit = Math.min(args.limit ?? 50, 200);
      const rows = (market.stats?.activity({ slug: args.slug, limit: start + limit }) ?? []).slice(start);
      return { nextCursor: rows.length === limit ? String(start + limit) : null, rows: await Promise.all(rows.map(async r => {
        const live = market.book.get(r.listing);
        const item = live?.item ?? (r.item ? await describeItem(market, r.item) : null);
        return { kind: r.kind, price: r.price, txid: r.txid, ts: r.ts,
          listing: { id: r.listing, item, seller: live ? { identity: live.seller } : null } };
      })) };
    }
    case 'item': {
      const l = market.book.get(args.id) ?? market.book.byItem(args.id);
      if (l) {
        // A listing whose coin check is still waiting has no description yet: describe the item from its id.
        const item = l.item ?? await describeItem(market, l.items[0].id);
        return { item, listing: market.listingView(l), history: market.stats?.activity({ item: item.id, limit: 20 }) ?? [] };
      }
      const c = await market.collections.classify(args.id).catch(() => null);
      const meta = await market.chain.inscription(args.id).catch(() => null);
      if (!meta) throw err('not_found', 'unknown item');
      return { item: { id: args.id, number: meta.number, ...(c?.name ? { name: c.name } : {}), ...(c?.rank ? { rank: c.rank, of: c.of } : {}), art: c?.art ?? null, collection: c?.collection ?? null, attrs: c?.attrs ?? [], outpoint: meta.outpoint ?? null, value: null }, listing: null,
        history: market.stats?.activity({ item: args.id, limit: 20 }) ?? [] };
    }
    case 'search': {
      const q = String(args.q ?? '').trim();
      if (!q) return { collections: [], items: [] };
      const cols = (await collectionRows(market, { q, limit: 20 })).rows;
      const items = market.book.listings({}).filter(l => l.item && (l.item.id === q || String(l.item.number) === q.replace(/^#/, ''))).slice(0, 10).map(l => market.listingView(l));
      return { collections: cols, items };
    }
    case 'my_items': return market.myItems();
    case 'trades': return market.trades(args);
    case 'watches': return { rows: market.watchesList };
    case 'move_in_address': {
      // Reuse an address whose send never happened (released by the page), after checking it is still empty
      // on chain and in the mempool; otherwise make a new one. Each sale vault holds one item.
      for (const row of market.vaults.rows().filter(r => r.purpose === 'sale' && r.state === 'waiting' && r.released && !r.coin)) {
        const coins = await market.chain.utxos(row.address).catch(() => null);
        if (coins && !coins.length) { market.vaults.update(row.id, { released: false }); return { vaultId: row.id, address: row.address }; }
      }
      const v = market.vaults.create({ purpose: 'sale' }); market.changed('vaults'); return { vaultId: v.vaultId, address: v.address };
    }
    case 'moved_in': return market.movedIn(args);
    case 'release_address': {
      const row = market.vaults.row(args.vaultId);
      if (!row || row.purpose !== 'sale' || row.state !== 'waiting' || row.coin || row.sent) throw Object.assign(new Error('that address is not an empty move-in address'), { code: 'conflict' });
      market.vaults.update(row.id, { released: true });
      return { released: true };
    }
    case 'list': return market.list(args);
    case 'reprice': return market.reprice(args);
    case 'delist': return market.delist(args);
    case 'move_out': {
      if (page) return market.startMove(args);
      const id = randomBytes(8).toString('hex');
      market.vaults.row(args.vaultId);
      market.approvals.set(id, { id, kind: 'move_out', args: { vaultId: args.vaultId, to: args.to }, by: caller.id ?? caller.kind, ts: Date.now() });
      market.changed('approvals');
      return { approval: { id, waitsFor: 'the person approves it in the market page' } };
    }
    case 'fuel_address': { const f = market.fuelAddress(); market.changed('vaults'); return f; }
    case 'set_reserve': return market.setReserve(args);
    case 'approvals': return { rows: [...market.approvals.values()] };
    case 'approve': {
      const a = market.approvals.get(args.id);
      if (!a) throw err('not_found', 'unknown request');
      market.approvals.delete(args.id);
      market.changed('approvals');
      if (args.reject) return { rejected: true };
      if (a.kind === 'move_out') return market.startMove(a.args);
      throw err('invalid_argument', 'unknown request kind');
    }
    case 'quote': return market.quote(args);
    case 'split_coins': return market.splitPsbt(args);
    case 'buy': {
      if (Number.isSafeInteger(args.maxPrice)) { const l = market.book.get(args.listingId); if (l && l.price > args.maxPrice) throw err('price_changed', `price is ${l.price}`); }
      const { maxPrice, ...rest } = args;
      return market.buy(rest);
    }
    case 'sweep': return market.sweep(args);
    case 'buy_many': return market.buyMany(args);
    case 'sign_done': return { trade: market.buyer.signed(args.tid, args.psbt) };
    case 'cancel': return { trade: market.cancelFunding(args.tid) ?? market.buyer.cancel(args.tid) };
    case 'watch': {
      if (typeof args.slug !== 'string' || !Number.isSafeInteger(args.below)) throw err('invalid_argument', 'slug and below (sats)');
      const w = { id: randomBytes(6).toString('hex'), slug: args.slug, below: args.below, hits: [] };
      market.watchesList.push(w); market.saveWatches(); return { id: w.id };
    }
    case 'unwatch': market.watchesList = market.watchesList.filter(w => w.id !== args.id); market.saveWatches(); return {};
    case 'backup': return market.vaults.backup(market.dataDir + '/backup-' + Date.now() + '.json', { feeCoins: market.feeCoins.backupRows() });
    default: throw err('not_found', 'Unknown tool');
  }
}

export function errorResult(error) {
  const known = ['unauthorized', 'forbidden', 'not_found', 'invalid_argument', 'conflict', 'too_large', 'unsupported_media_type', 'bad_host',
    'rate_limited', 'bad_coins', 'bad_psbt', 'offline', 'fuel_needed', 'confirm_needed', 'price_changed', 'unavailable', 'delisted'];
  const code = known.includes(error?.code) ? error.code : 'internal';
  return { ok: false, error: { code, message: code === 'internal' ? 'Internal error' : String(error.message ?? code) } };
}
