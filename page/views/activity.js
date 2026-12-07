// Global activity (and reused by the collection's Activity tab).
import { h, icon, mount } from '../lib/dom.js';
import { art } from '../lib/art.js';
import { price, seg, empty, skeletonRows } from '../lib/ui.js';
import { ago, itemName, short, say } from '../lib/fmt.js';
import { tool } from '../api.js';
import { onAreas } from '../app.js';

const LABEL = { sale: 'Sale', list: 'Listing', delist: 'Delisted' };

export function activityTable(slug) {
  let kind = '';
  let stopped = false;
  const body = h('div.act-body', skeletonRows(8));
  const filt = h('div');
  const paintFilt = () => mount(filt, seg([['', 'All'], ['sale', 'Sales'], ['list', 'Listings']], kind, (v) => { kind = v; paintFilt(); load(); }));
  let lastRows = '';
  async function load(ev) {
    try {
      const { rows } = await tool('activity', { slug, kind: kind || undefined, limit: 60 });
      if (stopped) return;
      const sig = JSON.stringify(rows);
      if (ev?.areas && sig === lastRows) return;
      lastRows = sig;
      if (!rows.length) { mount(body, empty('Nothing yet.')); return; }
      mount(body, ...rows.filter((a) => a.listing?.item).map((a) => h('a.act-row', { href: `#/i/${encodeURIComponent(a.listing.item.id)}` },
        h('span.a-kind.' + a.kind, h('span.dot'), LABEL[a.kind] || a.kind),
        h('span.a-item', art(a.listing.item.art, { cls: 'thumb' }), h('span', h('b', itemName(a.listing.item)), !slug && a.listing.item.collection ? null : null)),
        h('span.a-price', price(a.price)),
        h('span.a-who.mono.dim', { tip: 'Seller identity' }, short(a.listing.seller?.identity, 4, 4)),
        h('span.a-tx', a.txid ? h('span.mono.dim', { tip: a.txid }, short(a.txid, 6, 4)) : h('span.dim', '–')),
        h('span.a-ago.dim', ago(a.ts)),
      )));
    } catch (e) { mount(body, empty(say(e))); }
  }
  paintFilt(); load();
  const off = onAreas(['book'], load);
  const el = h('div.activity', h('div.act-top', filt),
    h('div.act-head', h('span.a-kind', 'Event'), h('span.a-item', 'Item'), h('span.a-price', 'Price'), h('span.a-who', 'Seller'), h('span.a-tx', 'Tx'), h('span.a-ago', 'Time')),
    body);
  return { el, destroy: () => { stopped = true; off(); } };
}

export function render(root) {
  const t = activityTable(undefined);
  root.append(h('section.page.narrow', h('div.page-head', h('h1', icon('activity'), 'Activity')), h('div.panel', t.el)));
  return t.destroy;
}
