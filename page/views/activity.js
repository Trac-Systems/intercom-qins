// Global activity (and reused by the collection's Activity tab).
import { h, icon, mount } from '../lib/dom.js';
import { art } from '../lib/art.js';
import { price, seg, empty, skeletonRows } from '../lib/ui.js';
import { ago, itemName, short, say } from '../lib/fmt.js';
import { tool } from '../api.js';
import { onAreas } from '../app.js';
import { vlist } from '../lib/vlist.js';

const LABEL = { sale: 'Sale', list: 'Listing', delist: 'Delisted' };

export function activityTable(slug) {
  let kind = '';
  let stopped = false;
  const body = h('div.act-body', skeletonRows(8));
  const filt = h('div');
  const paintFilt = () => mount(filt, seg([['', 'All'], ['sale', 'Sales'], ['list', 'Listings']], kind, (v) => { kind = v; paintFilt(); load(); }));
  let lastRows = '';
  let next = null, shown = 0;
  const page = (cursor, limit = 60) => tool('activity', { slug, kind: kind || undefined, limit, cursor });
  const row = (a) => h('a.act-row', { href: `#/i/${encodeURIComponent(a.listing.item.id)}` },
    h('span.a-kind.' + a.kind, h('span.dot'), LABEL[a.kind] || a.kind),
    h('span.a-item', art(a.listing.item.art, { cls: 'thumb' }), h('span', h('b', itemName(a.listing.item)))),
    h('span.a-price', price(a.price)),
    h('span.a-who.mono.dim', { tip: 'Seller identity' }, short(a.listing.seller?.identity, 4, 4)),
    h('span.a-tx', a.txid ? h('span.mono.dim', { tip: a.txid }, short(a.txid, 6, 4)) : h('span.dim', '–')),
    h('span.a-ago.dim', ago(a.ts)),
  );
  const shownRows = (rows) => rows.filter((a) => a.listing?.item);
  // History grows without end: only the rows near the screen are in the page, older ones load while scrolling.
  const list = vlist(body, { render: row, more: async () => {
    if (!next) return null;
    const res = await page(next);
    if (stopped) return null;
    next = res.nextCursor; shown += res.rows.length;
    return shownRows(res.rows);
  } });
  async function load(ev) {
    try {
      const want = Math.max(60, shown);
      let { rows, nextCursor } = await page(undefined, Math.min(want, 200));
      while (nextCursor && rows.length < want && !stopped) {
        const more = await page(nextCursor, 200);
        rows = rows.concat(more.rows); nextCursor = more.nextCursor;
      }
      if (stopped) return;
      const sig = JSON.stringify(rows);
      if (ev?.areas && sig === lastRows) return;
      lastRows = sig;
      next = nextCursor; shown = rows.length;
      const visible = shownRows(rows);
      if (!visible.length && !next) { list.set([]); mount(body, empty('Nothing yet.')); return; }
      list.set(visible, { complete: !next });
    } catch (e) { list.set([]); mount(body, empty(say(e))); }
  }
  paintFilt(); load();
  const off = onAreas(['book'], load);
  const el = h('div.activity', h('div.act-top', filt),
    h('div.act-head', h('span.a-kind', 'Event'), h('span.a-item', 'Item'), h('span.a-price', 'Price'), h('span.a-who', 'Seller'), h('span.a-tx', 'Tx'), h('span.a-ago', 'Time')),
    body);
  return { el, destroy: () => { stopped = true; off(); list.destroy(); } };
}

export function render(root) {
  const t = activityTable(undefined);
  root.append(h('section.page.narrow', h('div.page-head', h('h1', icon('activity'), 'Activity')), h('div.panel', t.el)));
  return t.destroy;
}
