// qins market page: boot, router, top bar.
import { h, icon, mount } from './lib/dom.js';
import { initTips, toast, overlay, copyField, tip } from './lib/ui.js';
import { short, btc, sats, num, say } from './lib/fmt.js';
import { get, set, on } from './lib/store.js';
import { isMock, params, ticketLogin, status as getStatus, events, tool, openInTab } from './api.js';
import * as wallet from './wallet.js';
import { art } from './lib/art.js';
import { badge } from './lib/ui.js';

const views = {
  explore: () => import('./views/explore.js'),
  collection: () => import('./views/collection.js'),
  item: () => import('./views/item.js'),
  me: () => import('./views/me.js'),
  activity: () => import('./views/activity.js'),
};

// ---------- change bus: views register refetchers per area ----------
const areaSubs = new Set();
export function onAreas(areas, fn) { const s = { areas, fn }; areaSubs.add(s); return () => areaSubs.delete(s); }
function fanout(ev) {
  for (const s of areaSubs) if (s.areas.some((a) => ev.areas.includes(a))) s.fn(ev);
  if (ev.areas.includes('status') || ev.areas.includes('config') || ev.areas.includes('vaults')) refreshStatus();
}

async function refreshStatus() {
  try { set({ status: await getStatus() }); } catch { set({ status: null }); }
}

// ---------- router ----------
export function go(path) { if (location.hash !== '#' + path) location.hash = path; else route(); }

function parseHash() {
  const raw = location.hash.replace(/^#/, '') || '/';
  const [path, qs = ''] = raw.split('?');
  const parts = path.split('/').filter(Boolean);
  const q = Object.fromEntries(new URLSearchParams(qs));
  if (parts[0] === 'c' && parts[1]) return { view: 'collection', slug: decodeURIComponent(parts[1]), q };
  if (parts[0] === 'i' && parts[1]) return { view: 'item', id: decodeURIComponent(parts[1]), q };
  if (parts[0] === 'me') return { view: 'me', q };
  if (parts[0] === 'activity') return { view: 'activity', q };
  // One list for every collection: DMT collections are collections like any other (#/dmt and #/ordinals stay valid links).
  return { view: 'explore', q };
}

let current = { destroy: null, key: '' };
async function route() {
  const r = parseHash();
  const key = JSON.stringify(r);
  if (key === current.key) return;
  current.destroy?.();
  current = { key, destroy: null };
  setNav(r);
  const main = document.getElementById('main');
  mount(main);
  main.scrollTop = 0;
  window.scrollTo(0, 0);
  const mod = await views[r.view]();
  if (current.key !== key) return;
  current.destroy = mod.render(main, r) || null;
}

// ---------- top bar ----------
let navEls = {};
function setNav(r) {
  for (const [key, el] of Object.entries(navEls)) {
    const k = key.replace(/_m$/, '');
    const on = (k === 'collections' && r.view === 'explore')
      || (k === r.view && ['me', 'activity'].includes(k));
    el.classList.toggle('on', on);
  }
}

function sellingChip() {
  const el = h('button.chip.selling', { type: 'button', onclick: openSettings });
  const paint = () => {
    const s = get().status;
    const live = !!s?.selling?.online;
    el.classList.toggle('on', live && !!s);
    el.classList.toggle('off', !s || !live);
    el.dataset.tip = !s ? 'The market app is not answering.' : live
      ? `Your app is online, so buyers can buy your ${s.selling.listed} listed item${s.selling.listed === 1 ? '' : 's'}.${s.selling.queue ? ` ${s.selling.queue} waiting.` : ''}`
      : 'Your app is offline. Your listings can’t be bought until it’s back.';
    mount(el, h('span.dot'), h('span.lbl', 'Selling: '), h('b', !s ? 'no app' : live ? 'online' : 'offline'));
  };
  on(['status'], paint); paint();
  return el;
}

function walletBtn() {
  const el = h('div.walletslot');
  const paint = () => {
    const w = get().wallet, inFrame = get().inFrame;
    if (inFrame) {
      mount(el, h('button.btn.pri.sm', { type: 'button', onclick: () => openInTab().catch((e) => toast(say(e), 'bad')), tip: 'TAP Wallet works in a normal browser tab. This opens the market there.' }, 'Open Market', icon('external', 's')));
      return;
    }
    if (w.connected) {
      mount(el, h('button.btn.sec.sm.acct', { type: 'button', onclick: openSettings, tip: w.address },
        h('span.avatar'), h('span.mono', short(w.address, 5, 4))));
    } else {
      mount(el, h('button.btn.pri.sm', {
        type: 'button',
        onclick: async () => {
          if (!w.present) { toast('Install or unlock TAP Wallet, then reload', 'bad'); return; }
          try { await wallet.connect(); toast('TAP Wallet connected'); } catch (e) { toast(say(e, 'Connection refused'), 'bad'); }
        },
      }, icon('wallet', 's'), h('span.lbl-long', 'Connect TAP Wallet'), h('span.lbl-short', 'Connect')));
    }
  };
  on(['wallet', 'inFrame'], paint); paint();
  return el;
}

function countBtn(name, label, keyFn, onclick) {
  const n = h('span.count');
  const b = h('button.ib.withcount', { type: 'button', 'aria-label': label, tip: label, onclick }, icon(name), n);
  const paint = () => { const c = keyFn(); n.textContent = c || ''; n.hidden = !c; };
  return { el: b, paint };
}

function topbar() {
  navEls = {
    collections: h('a', { href: '#/' }, 'Collections'),
    activity: h('a', { href: '#/activity' }, 'Activity'),
    me: h('a', { href: '#/me' }, 'My items'),
  };
  const cart = countBtn('cart', 'Cart', () => get().cart.length, () => import('./views/cart.js').then((m) => m.openCart()));
  on(['cart'], cart.paint); cart.paint();
  // Trades: a labelled button, highlighted while a trade runs, so the progress is easy to find again.
  const ordersN = h('span.count');
  const orders = { el: h('button.orders', { type: 'button', 'aria-label': 'Your trades', tip: 'Your trades', onclick: () => import('./views/trades.js').then((m) => m.openTrades()) },
    icon('activity', 's'), h('span.olbl', 'Trades'), ordersN) };
  const paintOrders = () => {
    const live = get().trades.filter((t) => !['confirmed', 'failed', 'cancelled'].includes(t.state)).length;
    ordersN.textContent = live || ''; ordersN.hidden = !live;
    orders.el.classList.toggle('live', !!live);
    orders.el.hidden = !get().trades.length;
  };
  on(['trades'], paintOrders); paintOrders();

  const search = h('button.searchbox', { type: 'button', onclick: openSearch, 'aria-label': 'Search' },
    icon('search', 's'), h('span.ph', 'Collections, inscription # or id'), h('kbd', '⌘K'));

  return h('header.top',
    h('div.top-row',
      h('a.logo', { href: '#/', 'aria-label': 'Qins home' }, h('img', { src: 'logo.svg', alt: '' }), h('span', 'Qins')),
      h('nav.tabs-main', Object.values(navEls)),
      search,
      h('div.sp'),
      sellingChip(),
      orders.el,
      cart.el,
      h('button.ib.gear', { type: 'button', onclick: openSettings, 'aria-label': 'Settings', tip: 'Settings' }, icon('settings')),
      walletBtn(),
    ),
    h('nav.tabs-mobile', Object.values(navEls).map((a) => {
      const c = a.cloneNode(true);
      const k = Object.keys(navEls).find((x) => navEls[x] === a);
      navEls[k + '_m'] = c;
      return c;
    })),
  );
}

// ---------- ⌘K search ----------
function openSearch() {
  let timer, seq = 0;
  const list = h('div.sr-list');
  const input = h('input.sr-input', { placeholder: 'Collection name, inscription number or id', autocomplete: 'off', spellcheck: false });
  const m = overlay({ kind: 'palette', title: 'Search', body: [h('div.field.big', icon('search', 's'), input), list] });
  const run = async () => {
    const q = input.value.trim(), my = ++seq;
    if (!q) { mount(list, h('p.muted.pad', 'Type to search')); return; }
    try {
      const r = await tool('search', { q });
      if (my !== seq) return;
      const rows = [];
      if (r.collections.length) rows.push(h('div.sr-h', 'Collections'));
      for (const c of r.collections) rows.push(h('a.sr-row', { href: `#/c/${encodeURIComponent(c.slug)}`, onclick: () => m.close() }, art(c.image, { cls: 'thumb' }), h('span.t', c.name, badge(c.verified)), h('span.v', btc(c.floor), h('small', ' floor'))));
      if (r.items.length) rows.push(h('div.sr-h', 'Items'));
      // docs: items are Item; the app returns Listing rows (item + price). Accept both.
      for (const row of r.items) {
        const it = row.item || row;
        rows.push(h('a.sr-row', { href: `#/i/${encodeURIComponent(it.id)}`, onclick: () => m.close() }, art(it.art, { cls: 'thumb' }), h('span.t', it.name || it.collection?.name || 'Inscription', it.name ? null : h('small', ' ' + num(it))), row.price != null ? h('span.v', btc(row.price), ' BTC') : h('span.v.mono', short(it.id, 6, 4))));
      }
      mount(list, ...(rows.length ? rows : [h('p.muted.pad', 'Nothing found')]));
    } catch (e) { mount(list, h('p.err.pad', say(e))); }
  };
  input.addEventListener('input', () => { clearTimeout(timer); timer = setTimeout(run, 160); });
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { const first = list.querySelector('a.sr-row'); if (first) { first.click(); location.hash = first.getAttribute('href'); } }
  });
  run();
  setTimeout(() => input.focus(), 30);
}
document.addEventListener('keydown', (e) => { if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') { e.preventDefault(); openSearch(); } });

// ---------- settings drawer ----------
export function openSettings() {
  const s = get().status, w = get().wallet;
  const kv = (k, v, t) => h('div.kv', h('span', k, t ? tip(t) : null), h('span.r', v));
  const body = [];
  if (w.connected) {
    body.push(h('div.sect', h('div.label', 'TAP Wallet'),
      h('div.card.pad',
        kv('Address', h('span.mono', short(w.address, 8, 6))),
        kv('Vaults', w.caps?.vault?.list ? 'Connected' : h('span.warntext', 'Update TAP Wallet'),
          w.caps?.vault?.list ? 'This page can see your TAP Wallet vaults and move items into the market.'
            : 'Your TAP Wallet is too old to share its vaults with this page. TAP Wallet 1.0.54 or newer can.'),
        h('div.kv', h('span'), h('button.link', { type: 'button', onclick: () => { wallet.disconnect(); m.close(); } }, 'Disconnect')))));
  }
  if (s) {
    body.push(h('div.sect', h('div.label', 'Market app'),
      h('div.card.pad',
        kv('Network', s.net === 'main' ? 'Bitcoin' : 'Testnet'),
        kv('Selling', s.selling.online ? 'online' : 'offline'),
        kv('Peers', `${s.peers} (${s.relay.relayed} relayed)`, 'Relayed peers are reached through a relay that forwards encrypted traffic it can’t read.'),
        kv('Market fee', `${s.config.feeBps / 100} %`, 'Paid by the buyer on top of the price.'),
        kv('Identity', h('span.mono', short(s.identity, 8, 6)), 'Your app’s public key. Buyers see your listings under it.'),
        kv('Version', s.version))));
    const f = s.funds || { sats: 0, feeCoins: { count: 0 }, reserve: 0 };
    const fuelEl = h('div.mt');
    body.push(h('div.sect', h('div.label', 'App BTC', tip('Sale proceeds and fuel, kept in vaults of your app. Move them to your TAP Wallet vault from My items.')),
      h('div.card.pad',
        kv('In vaults', h('span', { tip: sats(f.sats) }, btc(f.sats) + ' BTC')),
        kv('Fee coins', `${f.feeCoins.count} ready`, 'Single-use coins that pay a move’s network fee when an item has no reserve. Made from a vault when needed.'),
        kv('Fee reserve', h('span', { tip: sats(f.reserve) }, btc(f.reserve) + ' BTC'), 'Added to every item you buy so it can pay its own moves.'),
        ...(f.vaults || []).filter((v) => v.state === 'ready').map((v) => {
          const go = h('button.link', { type: 'button' }, 'Move to TAP Wallet');
          go.onclick = async () => {
            const r = await wallet.receiveAddress('btc');
            if (!r?.address) return toast('Connect TAP Wallet first', 'bad');
            go.disabled = true;
            try { await tool('move_out', { vaultId: v.vaultId, to: r.address }); toast('Moving to your TAP Wallet vault'); } catch (e) { toast(say(e), 'bad'); go.disabled = false; }
          };
          return kv(v.purpose === 'fuel' ? 'Fuel' : 'Sale proceeds', h('span', h('span', { tip: sats(v.value) }, btc(v.value) + ' BTC '), go));
        }),
        fuelEl)));
    tool('fuel_address', {}).then((r) => { if (r?.address) mount(fuelEl, copyField(r.address, 'Fuel vault address')); }).catch(() => {});
  } else {
    body.push(h('p.muted', 'The market app is not answering.'));
  }
  const m = overlay({ kind: 'drawer', title: 'Settings', body });
}

// ---------- boot ----------
async function boot() {
  const inFrame = window.top !== window || params.get('frame') === '1';
  if (isMock) {
    await import('./mock.js');
    document.documentElement.classList.add('mock');
  }
  set({ inFrame });
  initTips();
  try { await ticketLogin(); } catch (e) { toast('Login failed: ' + say(e), 'bad'); }

  const app = document.getElementById('app');
  mount(app, topbar(), h('main#main'));
  let warned = false;
  window.addEventListener('qins:unauthorized', () => { if (!warned) { warned = true; toast('This page was logged out (the market app restarted). Open the market again from AgentHub.', 'bad'); } });
  if (!inFrame) wallet.detect();
  await refreshStatus();
  events(fanout, (live) => set({ live }));
  const trades = await import('./views/trades.js');
  trades.init();
  window.addEventListener('hashchange', route);
  route();
  document.documentElement.classList.add('ready');
}

boot().catch((e) => {
  console.error(e);
  document.getElementById('app').append(h('p.err.pad', 'Could not start: ' + say(e)));
});
