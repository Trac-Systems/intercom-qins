// Explore: collection ranking table (Satflow style) + live activity feed.
import { h, s, icon, mount, remount } from '../lib/dom.js';
import { art } from '../lib/art.js';
import { price, badge, seg, tip, skeletonRows, empty } from '../lib/ui.js';
import { btc, pct, compact, ago, itemName, sats, say, usd } from '../lib/fmt.js';
import { tool } from '../api.js';
import { onAreas, go } from '../app.js';
import { get } from '../lib/store.js';
import { vlist } from '../lib/vlist.js';

const pref = { window: '24h', sort: 'volume' };

export function spark(points, { w = 96, h: ht = 28 } = {}) {
  if (!points || points.length < 2) return h('span.dim', '–');
  const ys = points.map((p) => p.floor);
  const lo = Math.min(...ys), hi = Math.max(...ys), span = hi - lo || 1;
  const pts = ys.map((y, i) => [(i / (ys.length - 1)) * (w - 4) + 2, ht - 3 - ((y - lo) / span) * (ht - 6)]);
  const up = ys[ys.length - 1] >= ys[0];
  const d = pts.map((p, i) => (i ? 'L' : 'M') + p[0].toFixed(1) + ' ' + p[1].toFixed(1)).join(' ');
  const area = d + ` L${pts[pts.length - 1][0].toFixed(1)} ${ht} L${pts[0][0].toFixed(1)} ${ht} Z`;
  return s('svg.spark' + (up ? '.up' : '.down'), { viewBox: `0 0 ${w} ${ht}`, width: w, height: ht, 'aria-hidden': 'true' },
    s('path.area', { d: area }), s('path.line', { d }), s('circle', { cx: pts[pts.length - 1][0], cy: pts[pts.length - 1][1], r: 2 }));
}

const COLS = [
  ['floor', 'Floor', 'Lowest price listed now.'],
  ['change', 'Change', null],
  ['volume', 'Volume', 'Sum of sales confirmed on chain in this window.'],
  ['sales', 'Sales', null],
  ['listed', 'Listed', null],
];

export function render(root, r) {
  let stopped = false;
  const tbody = h('div.tbody', skeletonRows(8));
  const stats = h('div.hstats');
  const feed = h('div.feed-list', skeletonRows(8, 'sk-feed'));
  const strip = h('div.strip');
  const head = h('div.thead');
  const winEl = h('div');

  function paintHead() {
    mount(head, 
      h('span.c-rank', '#'),
      h('span.c-name', 'Collection'),
      ...COLS.map(([k, label, t]) => h('button.c-' + k + (pref.sort === k ? '.on' : ''), {
        type: 'button', onclick: () => { pref.sort = k; paintHead(); load(); }, 'aria-label': 'Sort by ' + label,
      }, k === 'change' ? 'Change' : label, pref.sort === k ? icon('arrowDown', 'xs') : null, t ? tip(t) : null)),
      h('span.c-spark', 'Last 7 days'),
    );
    mount(winEl, seg([['24h', '24H'], ['7d', '7D'], ['30d', '30D']], pref.window, (v) => { pref.window = v; paintHead(); load(); }));
  }

  let lastRows = '', lastFeed = '';
  let next = null, shown = 0;
  const page = (cursor, limit = 50) => tool('collections', { sort: pref.sort, window: pref.window, limit, cursor });
  const row = (c, i) => {
    const ch = c.change ?? c.change24h;
    return h('a.trow', { href: `#/c/${encodeURIComponent(c.slug)}` },
      h('span.c-rank.dim', i + 1),
      h('span.c-name', art(c.image, { cls: 'thumb' }), h('span.nm', h('b', c.name), c.kind === 'dmt' ? h('span.tag', 'DMT') : null, badge(c.verified)), h('span.sub', c.supply ? compact(c.supply) + ' items' : '')),
      h('span.c-floor', price(c.floor)),
      h('span.c-change' + (ch > 0 ? '.pos' : ch < 0 ? '.neg' : ''), pct(ch)),
      h('span.c-volume', price(c.volume)),
      h('span.c-sales', compact(c.sales)),
      h('span.c-listed', h('span', compact(c.listed)), c.supply ? h('small.dim', ` ${((c.listed / c.supply) * 100).toFixed(c.listed / c.supply < 0.01 ? 2 : 1)}%`) : null),
      h('span.c-spark', spark(c.chart)),
    );
  };
  // Every collection, DMT or not, in one ranking; only the rows near the screen are in the page.
  const list = vlist(tbody, { render: row, more: async () => {
    if (!next) return null;
    const res = await page(next);
    if (stopped) return null;
    next = res.nextCursor; shown += res.rows.length;
    return res.rows;
  } });
  async function load(ev) {
    try {
      const want = Math.max(50, shown);
      let { rows, nextCursor } = await page(undefined, Math.min(want, 200));
      while (nextCursor && rows.length < want && !stopped) {
        const more = await page(nextCursor, 200);
        rows = rows.concat(more.rows); nextCursor = more.nextCursor;
      }
      if (stopped) return;
      const sig = JSON.stringify(rows) + JSON.stringify(get().status?.usd ?? null);
      if (ev?.areas && sig === lastRows) return;
      lastRows = sig;
      next = nextCursor; shown = rows.length;
      const vol = rows.reduce((a, c) => a + (c.volume || 0), 0), sales = rows.reduce((a, c) => a + (c.sales || 0), 0);
      mount(stats, 
        h('div.stat', h('b', { tip: [sats(vol), usd(vol)].filter(Boolean).join(' · ') }, btc(vol, { min: 2 }), h('span.unit', ' BTC')), h('small', `${pref.window} volume`)),
        h('div.stat', h('b', compact(sales)), h('small', `${pref.window} sales`)),
      );
      if (!rows.length) { list.set([]); mount(tbody, empty('No collections yet.')); return; }
      list.set(rows, { complete: !next });
      if (!strip.childElementCount) {
        mount(strip, ...rows.slice(0, 10).map((c) => h('a.tile', { href: `#/c/${encodeURIComponent(c.slug)}` }, art(c.image), h('span.tname', c.name), h('span.tfloor', btc(c.floor), ' BTC'))));
      }
    } catch (e) {
      list.set([]);
      mount(tbody, empty(say(e)));
    }
  }

  async function loadFeed(ev) {
    try {
      const { rows } = await tool('activity', { limit: 18 });
      if (stopped) return;
      const sig = JSON.stringify(rows);
      if (ev?.areas && sig === lastFeed) return;
      lastFeed = sig;
      const list = rows.filter((x) => x.listing?.item);
      remount(feed, ...(list.length ? list.map((a) => h('a.feed-row', { href: `#/i/${encodeURIComponent(a.listing.item.id)}` },
        h('span.ago.dim', ago(a.ts)),
        art(a.listing.item.art, { cls: 'thumb sm' }),
        h('span.fn', itemName(a.listing.item)),
        h('span.fk.' + a.kind, a.kind === 'sale' ? 'Sold' : a.kind === 'list' ? 'Listed' : 'Delisted'),
        h('span.fp', price(a.price)),
      )) : [h('p.muted.pad', 'Nothing yet')]));
    } catch { /* keep old */ }
  }

  paintHead();
  root.append(
    h('section.page.explore',
      h('div.strip-wrap', strip),
      h('div.ex-grid',
        h('div.panel.ranking',
          h('div.panel-head',
            h('div.ttl', h('h1', 'Collections'), stats),
            winEl),
          h('div.table', { role: 'table' }, head, tbody)),
        h('aside.panel.feed', h('div.panel-head', h('h2', 'Activity'), h('a.link', { href: '#/activity' }, 'All')), feed)),
    ),
  );
  load(); loadFeed();
  const off = onAreas(['book', 'status'], (ev) => { load(ev); loadFeed(ev); });
  return () => { stopped = true; off(); list.destroy(); };
}
