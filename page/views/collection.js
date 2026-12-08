// Collection: header, Items (filters, sweep, grid/list) / Activity / Analytics.
import { h, s, icon, mount, remount } from '../lib/dom.js';
import { art } from '../lib/art.js';
import { price, badge, presence, seg, sw, tip, toast, empty, skeletonRows, overlay } from '../lib/ui.js';
import { btc, compact, pct, itemName, num, parseAmount, ago, sats, SATS, say, usd } from '../lib/fmt.js';
import { tool } from '../api.js';
import { onAreas } from '../app.js';
import { get, on, inCart, toggleCart, setCart } from '../lib/store.js';
import { activityTable } from './activity.js';
import { vlist } from '../lib/vlist.js';

const prefs = { view: 'grid', sort: 'price', online: true };
const sorts = [['price', 'Price: low to high'], ['recent', 'Recently listed'], ['number', 'Lowest number']];
const PAGE = 100;

export function render(root, r) {
  const slug = r.slug;
  // "Rarest first" when the collection publishes traits (its items carry a rarity rank).
  const sortOptions = () => data?.ranked ? [...sorts, ['rarity', 'Rarest first']] : sorts;
  let sort = prefs.sort;
  let tab = r.q.tab || 'items';
  let stopped = false;
  const f = { min: null, max: null, attrs: {} };
  let data = null; // last collection response
  let sweepN = 0, sweepMax = null;
  const cleanups = [];

  const header = h('div.col-head', h('div.sk-head'));
  const tabsEl = h('div.tabs');
  const body = h('div.col-body');

  function paintHeader(c) {
    const stat = (label, v, t) => h('div.stat', h('b', v), h('small', label, t ? tip(t) : null));
    remount(header, 
      art(c.image, { cls: 'hero' }),
      h('div.col-title',
        h('div.nm', h('h1', c.name), badge(c.verified), c.kind === 'dmt' ? h('span.tag', 'DMT') : null),
        h('div.hstats',
          stat('Floor', price(c.floor)),
          stat('24h change', h('span.' + ((c.change24h ?? 0) >= 0 ? 'pos' : 'neg'), pct(c.change24h))),
          stat('24h volume', price(c.volume), 'Only sales seen on chain count.'),
          stat('24h sales', compact(c.sales)),
          stat('Listed', compact(c.listed) + (c.supply ? ` / ${compact(c.supply)}` : '')),
          c.owners ? stat('Owners', compact(c.owners)) : null,
        )),
      h('div.col-acts', h('button.btn.sec.sm', { type: 'button', onclick: () => openWatch(c), tip: 'Get an alert when an item is listed below a price.' }, icon('bell', 's'), 'Alert')),
    );
  }

  function paintTabs() {
    mount(tabsEl, ...[['items', 'Items'], ['activity', 'Activity'], ['analytics', 'Analytics']].map(([k, l]) =>
      h('button' + (k === tab ? '.on' : ''), { type: 'button', onclick: () => { tab = k; history.replaceState(null, '', `#/c/${encodeURIComponent(slug)}${k === 'items' ? '' : '?tab=' + k}`); paintTabs(); paintBody(); } }, l)));
  }

  // ---------- Items ----------
  const rail = h('aside.rail');
  const grid = h('div.items');
  const toolbar = h('div.toolbar');
  const sweepBar = h('div.sweep');
  let itemsBuilt = false;

  function buildItems() {
    itemsBuilt = true;
    return h('div.items-wrap', rail, h('div.items-main', toolbar, sweepBar, grid));
  }

  function attrsArg() {
    const out = {};
    for (const [k, vs] of Object.entries(f.attrs)) if (vs.length) out[k] = vs.length === 1 ? vs[0] : vs;
    return Object.keys(out).length ? out : undefined;
  }

  let lastData = '';
  let next = null; // cursor of the next page of listings
  const page = (cursor, limit = PAGE) => tool('collection', { slug, sort, min: f.min ?? undefined, max: f.max ?? undefined, attrs: attrsArg(), online: prefs.online, limit, cursor });
  async function load(ev) {
    try {
      // A refresh keeps as many listings as were already scrolled into view.
      const want = Math.max(PAGE, data?.listings.length ?? 0);
      const res = await page(undefined, Math.min(want, 200));
      let listings = res.listings, cursor = res.nextCursor;
      while (cursor && listings.length < want && !stopped) {
        const more = await page(cursor, 200);
        listings = listings.concat(more.listings); cursor = more.nextCursor;
      }
      if (stopped) return;
      // A market event with unchanged data must not repaint (every preview would reload).
      const sig = JSON.stringify([res.collection, res.attrs, res.total, listings, cursor]);
      if (ev?.areas && sig === lastData) return;
      lastData = sig;
      data = { ...res, listings };
      next = cursor;
      paintHeader(res.collection);
      if (tab === 'items') { paintRail(); paintToolbar(); paintSweep(); paintGrid(); }
    } catch (e) {
      mount(header, h('div', h('h1', 'Collection'), h('p.err', say(e))));
    }
  }

  // A trait can have thousands of values (a unique id per item): show the most common ones and a search box.
  const MAX_VALUES = 50;
  function fvals(a, sel) {
    const box = h('div.fvals');
    const value = (v) => h('label.fval' + (sel.includes(v.value) ? '.on' : ''),
      h('input', { type: 'checkbox', checked: sel.includes(v.value), onchange: (e) => {
        const cur = new Set(f.attrs[a.name] || []);
        e.target.checked ? cur.add(v.value) : cur.delete(v.value);
        f.attrs[a.name] = [...cur];
        load();
      } }),
      h('span.box', icon('check', 'xs')), h('span.v', v.value), h('span.n', v.count));
    if (a.values.length <= MAX_VALUES) { mount(box, a.values.map(value)); return box; }
    const list = h('div');
    const paint = (q) => {
      const n = q.trim().toLowerCase();
      const hits = a.values.filter((v) => sel.includes(v.value) || !n || String(v.value).toLowerCase().includes(n));
      mount(list, hits.slice(0, MAX_VALUES).map(value), hits.length > MAX_VALUES ? h('small.dim', `${hits.length - MAX_VALUES} more, type to narrow`) : null);
    };
    mount(box, h('input.fsearch', { type: 'search', placeholder: `Search ${a.values.length} values`, 'aria-label': `Search ${a.name}`, oninput: (e) => paint(e.target.value) }), list);
    paint('');
    return box;
  }

  function paintRail() {
    const priceIn = (key, ph) => h('input.num', {
      inputMode: 'decimal', placeholder: ph, value: f[key] != null ? btc(f[key]) : '',
      onchange: (e) => { f[key] = parseAmount(e.target.value, 'btc'); load(); }, 'aria-label': ph + ' price in BTC',
    });
    const groups = (data?.attrs || []).map((a) => {
      const sel = f.attrs[a.name] || [];
      const det = h('details.fgroup', { open: sel.length > 0 || a.values.length <= 4 },
        h('summary', h('span', a.name), sel.length ? h('span.badge', sel.length) : h('span.dim', a.values.length), icon('chevron', 'xs')),
        fvals(a, sel));
      return det;
    });
    const active = (f.min != null || f.max != null || Object.values(f.attrs).some((v) => v.length));
    mount(rail, 
      h('div.rail-head', h('b', 'Filters'), active ? h('button.link', { type: 'button', onclick: () => { f.min = f.max = null; f.attrs = {}; load(); } }, 'Clear') : null,
        h('button.ib.rail-close', { type: 'button', onclick: () => document.body.classList.remove('rail-open'), 'aria-label': 'Close filters' }, icon('close'))),
      h('div.fgroup.open', h('div.fsum', 'Price', h('span.dim', 'BTC')), h('div.prange', priceIn('min', 'Min'), h('span.dim', 'to'), priceIn('max', 'Max'))),
      ...groups,
    );
  }

  function paintToolbar() {
    const n = data?.total ?? data?.listings.length ?? 0;
    mount(toolbar, 
      h('button.btn.sec.sm.filter-btn', { type: 'button', onclick: () => document.body.classList.add('rail-open') }, icon('filter', 's'), 'Filters'),
      h('span.count-lbl', h('b', n), ` listed${prefs.online ? ' online' : ''}`),
      h('div.sp'),
      h('label.onl', sw(prefs.online, (v) => { prefs.online = v; load(); }, 'Online sellers only'), h('span', 'Online sellers'),
        tip('A seller’s app must be running to sell. Offline listings can’t be bought right now.')),
      h('div.selectwrap', h('select', { 'aria-label': 'Sort', onchange: (e) => { sort = prefs.sort = e.target.value; load(); } },
        sortOptions().map(([v, l]) => h('option', { value: v, selected: sort === v }, l))), icon('chevron', 'xs')),
      seg([['grid', icon('grid', 's')], ['list', icon('list', 's')]], prefs.view, (v) => { prefs.view = v; paintToolbar(); paintGrid(); }, 'icons'),
    );
  }

  function sweepable() {
    return (data?.listings || []).filter((l) => l.seller.online && !l.seller.busy && !l.own && (sweepMax == null || l.price <= sweepMax)).sort((a, b) => a.price - b.price);
  }

  function paintSweep() {
    const pool = sweepable();
    const maxN = Math.min(pool.length, 20);
    sweepN = Math.min(sweepN, maxN);
    const chosen = pool.slice(0, sweepN);
    const total = chosen.reduce((a, l) => a + l.price, 0);
    const range = h('input.range', { type: 'range', min: 0, max: maxN, value: sweepN, 'aria-label': 'Number of items to sweep',
      oninput: (e) => { sweepN = Number(e.target.value); paintSweepInfo(); markSweep(); } });
    range.style.setProperty('--p', maxN ? (sweepN / maxN) * 100 + '%' : '0%');
    const nIn = h('input.num.sweepn', { inputMode: 'numeric', value: sweepN, 'aria-label': 'Sweep count', onchange: (e) => { sweepN = Math.max(0, Math.min(maxN, parseInt(e.target.value, 10) || 0)); paintSweep(); markSweep(); } });
    const maxIn = h('input.num', { inputMode: 'decimal', placeholder: 'Max price', value: sweepMax != null ? btc(sweepMax) : '', 'aria-label': 'Max price per item in BTC',
      onchange: (e) => { sweepMax = parseAmount(e.target.value, 'btc'); paintSweep(); markSweep(); } });
    const info = h('div.sw-info');
    const addBtn = h('button.btn.pri.sm', { type: 'button', onclick: () => {
      const pick = sweepable().slice(0, sweepN);
      if (!pick.length) return;
      const keep = get().cart.filter((l) => !pick.some((p) => p.id === l.id));
      setCart([...keep, ...pick]);
      toast(`${pick.length} added to cart`);
      import('./cart.js').then((m) => m.openCart({ sweep: { slug, count: pick.length, maxPrice: Math.max(...pick.map((p) => p.price)) } }));
    } });
    function paintSweepInfo() {
      const c = pool.slice(0, sweepN);
      const t = c.reduce((a, l) => a + l.price, 0);
      range.style.setProperty('--p', maxN ? (sweepN / maxN) * 100 + '%' : '0%');
      nIn.value = sweepN;
      mount(info, ...(sweepN ? [h('span.dim', 'Total '), price(t)] : [h('span.dim', 'Pick how many')]));
      addBtn.disabled = !sweepN;
      mount(addBtn, icon('cart', 's'), sweepN ? `Add ${sweepN}` : 'Add');
    }
    mount(sweepBar, 
      h('div.sw-l', icon('sweep', 's'), h('b', 'Sweep'), tip('Adds the cheapest items from online sellers to your cart, up to your max price each.')),
      range, nIn,
      h('div.field.sm.maxp', maxIn, h('span.dim', 'BTC')),
      info, addBtn,
    );
    paintSweepInfo();
    sweepBar.hidden = !maxN && sweepMax == null;
    void total; void chosen;
  }

  let sweeping = new Set();
  function markSweep() {
    sweeping = new Set(sweepable().slice(0, sweepN).map((l) => l.id));
    for (const el of grid.querySelectorAll('[data-lid]')) el.classList.toggle('sweeping', sweeping.has(el.dataset.lid));
  }

  function buyBtn(l, small = false) {
    if (l.own) return h('span.ownlbl', 'Yours');
    const inFrame = get().inFrame;
    return h('button.btn.pri' + (small ? '.xs' : '.sm') + '.buy', {
      type: 'button', disabled: !l.seller.online || l.seller.busy,
      tip: !l.seller.online ? 'Seller is offline' : l.seller.busy ? 'Someone is buying this right now' : inFrame ? 'Opens the market in a browser tab' : null,
      onclick: (e) => { e.preventDefault(); e.stopPropagation(); import('./buy.js').then((m) => m.buyOne(l)); },
    }, 'Buy');
  }
  function cartBtn(l) {
    if (l.own) return null;
    const on = inCart(l.id);
    return h('button.ib.cartbtn' + (on ? '.on' : ''), {
      type: 'button', 'aria-label': on ? 'Remove from cart' : 'Add to cart', tip: on ? 'In cart' : 'Add to cart', disabled: (!l.seller.online || l.seller.busy) && !on,
      onclick: (e) => { e.preventDefault(); e.stopPropagation(); toggleCart(l); },
    }, icon(on ? 'check' : 'plus', 's'));
  }
  const openItem = (l) => import('./item.js').then((m) => m.openItem(l.item.id));

  // Only the rows near the screen are in the page; more listings load while scrolling (see lib/vlist.js).
  let vg = null;
  const more = async () => {
    if (!next) return null;
    const res = await page(next);
    if (stopped) return null;
    next = res.nextCursor;
    data.listings = data.listings.concat(res.listings);
    return res.listings;
  };
  const listRow = (l) => h('div.lrow' + (inCart(l.id) ? '.incart' : '') + (sweeping.has(l.id) ? '.sweeping' : ''), { dataset: { lid: l.id }, onclick: () => openItem(l), tabIndex: 0, onkeydown: (e) => { if (e.key === 'Enter') openItem(l); } },
    h('span.l-item', art(l.item.art, { cls: 'thumb' }), h('span', h('b', itemName(l.item)), h('small.dim', l.item.attrs.slice(0, 2).map((a) => a.value).join(' · ')))),
    h('span.l-price', price(l.price)),
    h('span.l-seller', presence(l.seller)),
    h('span.l-ago.dim', ago(l.ts)),
    h('span.l-act', cartBtn(l), buyBtn(l, true)));
  const card = (l) => h('div.card.icard' + (inCart(l.id) ? '.incart' : '') + (!l.seller.online ? '.offline' : '') + (sweeping.has(l.id) ? '.sweeping' : ''), {
    dataset: { lid: l.id }, onclick: () => openItem(l), tabIndex: 0, onkeydown: (e) => { if (e.key === 'Enter') openItem(l); },
  },
  h('div.ic-art', art(l.item.art, { title: itemName(l.item) }), cartBtn(l)),
  h('div.ic-body',
    h('div.ic-name', h('span', l.item.name ?? num(l.item)), presence(l.seller, { full: false })),
    h('div.ic-foot', price(l.price), buyBtn(l, true))));

  let vgView = null, vgEl = null;
  function paintGrid() {
    const ls = data?.listings || [];
    grid.className = 'items ' + prefs.view;
    // Live updates (heartbeats, sales) only update the list in place: cards whose data is unchanged stay, previews keep
    // running (lib/vlist.js set). The list is rebuilt only when the view mode changes.
    if (ls.length && vg && vgView === prefs.view && vgEl?.isConnected) { vg.set(ls, { complete: !next }); return; }
    vg?.destroy(); vg = null; vgView = null; vgEl = null;
    if (!ls.length) {
      mount(grid, empty(prefs.online ? 'No online listings match.' : 'No listings match.', prefs.online ? h('button.btn.sec.sm', { type: 'button', onclick: () => { prefs.online = false; load(); } }, 'Show offline too') : null));
      return;
    }
    if (prefs.view === 'list') {
      const rows = h('div.vbody');
      mount(grid, h('div.lrow.lhead', h('span.l-item', 'Item'), h('span.l-price', 'Price'), h('span.l-seller', 'Seller'), h('span.l-ago', 'Listed'), h('span.l-act', '')), rows);
      vg = vlist(rows, { render: listRow, more });
      vgEl = rows;
    } else {
      grid.replaceChildren();
      vg = vlist(grid, { render: card, more });
      vgEl = grid;
    }
    vgView = prefs.view;
    vg.set(ls, { complete: !next });
  }

  // ---------- Analytics ----------
  async function buildAnalytics() {
    const wrap = h('div.analytics', h('div.panel.chart-panel', h('div.sk-chart')), h('div.panel.chart-panel', h('div.sk-chart')));
    const [col, act] = await Promise.all([data ? Promise.resolve(data) : tool('collection', { slug, limit: 1 }), tool('activity', { slug, kind: 'sale', limit: 200 })]);
    if (stopped) return wrap;
    const c = col.collection;
    mount(wrap, 
      h('div.panel.chart-panel', h('div.panel-head', h('h2', 'Floor price'), h('span.dim', '30 days')), lineChart(c.chart || [])),
      h('div.panel.chart-panel', h('div.panel-head', h('h2', 'Sales'), h('span.dim', `${act.rows.length} on chain`)), dotChart(act.rows)),
    );
    return wrap;
  }

  let actT = null;
  async function paintBody() {
    actT?.destroy(); actT = null;
    if (tab === 'items') {
      mount(body, buildItems());
      if (data) { paintRail(); paintToolbar(); paintSweep(); paintGrid(); } else mount(grid, ...skeletonRows(12, 'sk-card'));
    } else if (tab === 'activity') {
      actT = activityTable(slug);
      mount(body, h('div.panel', actT.el));
    } else {
      mount(body, h('div.analytics', h('div.panel.chart-panel', h('div.sk-chart'))));
      const el = await buildAnalytics();
      if (tab === 'analytics') mount(body, el);
    }
  }

  root.append(h('section.page.collection', header, tabsEl, body));
  paintTabs(); paintBody(); load();
  cleanups.push(onAreas(['book'], (ev) => load(ev)));
  cleanups.push(on(['cart'], () => { if (tab === 'items' && vg) vg.repaint(); }));
  return () => { stopped = true; actT?.destroy(); vg?.destroy(); cleanups.forEach((f) => f()); document.body.classList.remove('rail-open'); };
}

// ---------- charts (single series: one accent, no legend; hover tooltip) ----------
function chartFrame(w, ht, pad) {
  const svg = s('svg.chart', { viewBox: `0 0 ${w} ${ht}`, preserveAspectRatio: 'none', role: 'img' });
  const box = h('div.chart-box', svg);
  const tipEl = h('div.ctip');
  box.append(tipEl);
  return { svg, box, tipEl, pad };
}
function yTicks(lo, hi, n = 4) {
  const span = hi - lo || hi || 1;
  return Array.from({ length: n + 1 }, (_, i) => lo + (span * i) / n);
}
const day = (t) => new Date(t).toLocaleDateString('en-US', { month: 'short', day: 'numeric' });

function lineChart(points) {
  if (points.length < 2) return empty('Not enough data yet.');
  const W = 640, Hh = 220, P = { l: 8, r: 64, t: 12, b: 24 };
  const { svg, box, tipEl } = chartFrame(W, Hh);
  const ys = points.map((p) => p.floor);
  let lo = Math.min(...ys), hi = Math.max(...ys);
  const padv = (hi - lo) * 0.15 || hi * 0.1; lo = Math.max(0, lo - padv); hi += padv;
  const t0 = points[0].t, t1 = points[points.length - 1].t;
  const X = (t) => P.l + ((t - t0) / (t1 - t0 || 1)) * (W - P.l - P.r);
  const Y = (v) => P.t + (1 - (v - lo) / (hi - lo || 1)) * (Hh - P.t - P.b);
  for (const v of yTicks(lo, hi)) {
    svg.append(s('line.grid', { x1: P.l, x2: W - P.r, y1: Y(v), y2: Y(v) }));
    svg.append(s('text.axis', { x: W - P.r + 8, y: Y(v) + 4 }, btc(v)));
  }
  for (const i of [0, Math.floor(points.length / 2), points.length - 1]) svg.append(s('text.axis', { x: X(points[i].t), y: Hh - 6, 'text-anchor': i === 0 ? 'start' : i === points.length - 1 ? 'end' : 'middle' }, day(points[i].t)));
  const d = points.map((p, i) => (i ? 'L' : 'M') + X(p.t).toFixed(1) + ' ' + Y(p.floor).toFixed(1)).join(' ');
  svg.append(s('path.c-area', { d: d + ` L${X(t1)} ${Hh - P.b} L${X(t0)} ${Hh - P.b} Z` }));
  svg.append(s('path.c-line', { d }));
  const cross = s('line.cross', { y1: P.t, y2: Hh - P.b, x1: -10, x2: -10 });
  const dot = s('circle.c-dot', { r: 4, cx: -10, cy: -10 });
  svg.append(cross, dot);
  box.addEventListener('pointermove', (e) => {
    const r = box.getBoundingClientRect();
    const x = ((e.clientX - r.left) / r.width) * W;
    let best = points[0];
    for (const p of points) if (Math.abs(X(p.t) - x) < Math.abs(X(best.t) - x)) best = p;
    cross.setAttribute('x1', X(best.t)); cross.setAttribute('x2', X(best.t));
    dot.setAttribute('cx', X(best.t)); dot.setAttribute('cy', Y(best.floor));
    mount(tipEl, h('small', day(best.t)), h('b', btc(best.floor) + ' BTC' + (usd(best.floor) ? ' · ' + usd(best.floor) : '')));
    tipEl.classList.add('on');
    const px = (X(best.t) / W) * r.width;
    tipEl.style.left = Math.min(r.width - 110, Math.max(0, px - 55)) + 'px';
  });
  box.addEventListener('pointerleave', () => { tipEl.classList.remove('on'); cross.setAttribute('x1', -10); cross.setAttribute('x2', -10); dot.setAttribute('cx', -10); });
  return box;
}

function dotChart(rows) {
  const pts = rows.filter((r) => r.price > 0);
  if (pts.length < 2) return empty('No sales yet.');
  const W = 640, Hh = 220, P = { l: 8, r: 64, t: 12, b: 24 };
  const { svg, box, tipEl } = chartFrame(W, Hh);
  const t1 = Date.now(), t0 = Math.min(...pts.map((p) => p.ts));
  let lo = 0, hi = Math.max(...pts.map((p) => p.price)) * 1.1;
  const X = (t) => P.l + ((t - t0) / (t1 - t0 || 1)) * (W - P.l - P.r);
  const Y = (v) => P.t + (1 - (v - lo) / (hi - lo || 1)) * (Hh - P.t - P.b);
  for (const v of yTicks(lo, hi)) {
    svg.append(s('line.grid', { x1: P.l, x2: W - P.r, y1: Y(v), y2: Y(v) }));
    svg.append(s('text.axis', { x: W - P.r + 8, y: Y(v) + 4 }, btc(v)));
  }
  svg.append(s('text.axis', { x: P.l, y: Hh - 6 }, day(t0)), s('text.axis', { x: W - P.r, y: Hh - 6, 'text-anchor': 'end' }, 'now'));
  for (const p of pts) {
    const c = s('circle.c-pt', { cx: X(p.ts), cy: Y(p.price), r: 4.5 });
    c.addEventListener('pointerenter', () => {
      const r = box.getBoundingClientRect();
      mount(tipEl, h('small', itemName(p.listing.item) + ' · ' + ago(p.ts) + ' ago'), h('b', btc(p.price) + ' BTC' + (usd(p.price) ? ' · ' + usd(p.price) : '')));
      tipEl.classList.add('on');
      tipEl.style.left = Math.min(r.width - 160, Math.max(0, (X(p.ts) / W) * r.width - 80)) + 'px';
    });
    c.addEventListener('pointerleave', () => tipEl.classList.remove('on'));
    svg.append(c);
  }
  return box;
}

// ---------- watch ----------
function openWatch(c) {
  const inp = h('input.num', { inputMode: 'decimal', placeholder: btc(Math.round(c.floor * 0.9)), 'aria-label': 'Alert price in BTC' });
  const m = overlay({
    title: `Alert for ${c.name}`,
    body: [h('label.flabel', 'When an item is listed below'), h('div.field', inp, h('span.dim', 'BTC'))],
    foot: [h('button.btn.sec', { type: 'button', onclick: () => m.close() }, 'Cancel'),
      h('button.btn.pri', { type: 'button', onclick: async () => {
        const below = parseAmount(inp.value || inp.placeholder, 'btc');
        if (!below) return toast('Enter a price', 'bad');
        try { await tool('watch', { slug: c.slug, below }); toast('Alert set'); m.close(); } catch (e) { toast(say(e), 'bad'); }
      } }, 'Set alert')],
  });
  setTimeout(() => inp.focus(), 30);
}

void SATS; void sats;
