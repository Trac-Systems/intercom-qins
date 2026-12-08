// My items: In my TAP Wallet vaults → Move in; Ready to sell → List / Move out; Listed → Change price / Delist / Move out.
import { h, icon, mount, remount } from '../lib/dom.js';
import { art } from '../lib/art.js';
import { price, overlay, toast, tip, spinner, copyField, confirmBox, seg, empty, presence } from '../lib/ui.js';
import { itemName, btc, sats, parseAmount, short, SATS, say } from '../lib/fmt.js';
import { tool, openInTab } from '../api.js';
import { onAreas } from '../app.js';
import { get, on } from '../lib/store.js';
import * as wallet from '../wallet.js';
import { vlist } from '../lib/vlist.js';

export function render(root) {
  let stopped = false;
  const secApprove = h('div.msec');
  const secWallet = h('div.msec');
  const secArriving = h('div.msec');
  const secReady = h('div.msec');
  const secListed = h('div.msec');
  const floors = new Map();
  // A wallet can hold hundreds of items: each grid keeps only the cards near the screen in the page.
  const grids = new Map();   // key -> {el, v, render}
  function vgrid(key, list, render) {
    grids.get(key)?.v.destroy();
    const g = { el: h('div.mgrid'), render };
    g.v = vlist(g.el, { render: (x, i) => g.render(x, i) });
    g.v.set(list);
    grids.set(key, g);
    return g.el;
  }
  // A section = heading + grid. A live update keeps the grid element in place and updates it (lib/vlist.js set): only
  // changed cards are redrawn and previews keep running (no flicker).
  function section(sec, key, headNode, list, render, emptyNode) {
    if (sec.childElementCount !== 2 || !sec.firstElementChild.classList.contains('msh')) mount(sec, h('div.msh'), h('div.msb'));
    const [hh, bb] = sec.children;
    mount(hh, headNode);
    const g = grids.get(key);
    if (list.length && g && bb.firstChild === g.el) { g.render = render; g.v.set(list); return; }
    if (!list.length) { g?.v.destroy(); grids.delete(key); mount(bb, emptyNode); return; }
    mount(bb, vgrid(key, list, render));
  }

  const head = (title, n, t, extra) => h('div.msec-head', h('h2', title), n != null ? h('span.badge', n) : null, t ? tip(t) : null, h('div.sp'), extra || null);

  function itemCard(item, body, acts) {
    return h('div.card.mcard',
      h('a.mc-art', { href: item ? `#/i/${encodeURIComponent(item.id)}` : null }, art(item?.art)),
      h('div.mc-body', h('b.mc-name', item ? itemName(item) : 'Unknown item'), body, h('div.mc-acts', acts)));
  }

  async function floorOf(slug) {
    if (!slug) return null;
    if (!floors.has(slug)) floors.set(slug, tool('collection', { slug, limit: 1 }).then((r) => r.collection.floor).catch(() => null));
    return floors.get(slug);
  }

  async function loadWallet() {
    const w = get().wallet;
    const anyAddr = h('button.link', { type: 'button', onclick: () => moveInAddressDialog() }, 'Move in from another wallet');
    if (get().inFrame) {
      mount(secWallet, head('In my TAP Wallet vaults'), h('div.card.pad.cta', h('span', 'Open the market in a browser tab to use TAP Wallet.'), h('button.btn.pri.sm', { type: 'button', onclick: () => openInTab() }, 'Open Market', icon('external', 's'))), h('div.mt', anyAddr));
      return;
    }
    if (!w.present) {
      mount(secWallet, head('In my TAP Wallet vaults'), h('div.card.pad.cta', h('span', 'TAP Wallet not found in this browser.')), h('div.mt', anyAddr));
      return;
    }
    if (!w.connected) {
      mount(secWallet, head('In my TAP Wallet vaults'), h('div.card.pad.cta', h('span', 'Connect TAP Wallet to see your vaults.'),
        h('button.btn.pri.sm', { type: 'button', onclick: async () => { try { await wallet.connect(); } catch (e) { toast(say(e), 'bad'); } } }, icon('wallet', 's'), 'Connect')), h('div.mt', anyAddr));
      return;
    }
    if (!wallet.canVaults()) {
      mount(secWallet, head('Move in'), h('div.card.pad.cta', h('span', 'Send one item to a fresh market address.'), h('button.btn.pri.sm', { type: 'button', onclick: () => moveInAddressDialog() }, 'Get address')));
      return;
    }
    mount(secWallet, head('In my TAP Wallet vaults'), h('div.mgrid', h('div.sk-card'), h('div.sk-card')));
    try {
      const vs = (await wallet.vaults()).filter((v) => !v.spent && v.collectibles?.length);
      if (stopped) return;
      const held = await Promise.all(vs.map(async (v) => {
        const c = v.collectibles[0];
        let item = c.art ? { id: c.id, number: c.number, art: c.art, collection: c.collection || null } : null;
        if (!item) { try { item = (await tool('item', { id: c.id })).item; } catch { item = { id: c.id, number: c.number, art: null, collection: null }; } }
        return { v, item };
      }));
      if (stopped) return;
      const card = ({ v, item }) => itemCard(item, h('small.dim', v.confirmed ? `Vault ${short(v.address, 6, 4)}` : 'Waiting for confirmation'),
        [h('button.btn.pri.xs', { type: 'button', disabled: !v.confirmed || !wallet.canVaultSend(), onclick: (e) => moveIn(v, item, e.currentTarget), tip: 'Sends it from your TAP Wallet vault to a sale vault of this app. TAP Wallet asks you to approve.' }, icon('in', 's'), 'Move in')]);
      section(secWallet, 'wallet', head('In my TAP Wallet vaults', vs.length, null, anyAddr), held, card, empty('No collectibles in your vaults.'));
    } catch (e) { mount(secWallet, head('In my TAP Wallet vaults'), h('p.err', say(e))); }
  }

  async function moveIn(v, item, btn) {
    btn.disabled = true; mount(btn, spinner(), 'Approve in TAP Wallet');
    try {
      const target = await tool('move_in_address');
      let sent;
      try { sent = await wallet.vaultSend(v.vaultId, target.address); }
      catch (e) { tool('release_address', { vaultId: target.vaultId }).catch(() => {}); throw e; }
      await tool('moved_in', { vaultId: target.vaultId, ...(sent?.txid ? { txid: sent.txid } : {}), ...(item?.id ? { itemId: item.id } : {}) }).catch(() => {});
      toast(`${itemName(item)} is on its way`);
      loadWallet(); loadMine();
    } catch (e) {
      toast(say(e, 'Not sent'), 'bad');
      btn.disabled = false; mount(btn, icon('in', 's'), 'Move in');
    }
  }

  let lastMine = '';
  async function loadMine(ev) {
    try {
      const r = await tool('my_items');
      if (stopped) return;
      // Market events arrive often; repainting unchanged items would reload every preview (flicker).
      const sig = JSON.stringify(r);
      if (ev?.areas && sig === lastMine) return;
      lastMine = sig;
      const arriving = [...r.incoming.map((x) => ({ in: x })), ...r.moving.map((x) => ({ mv: x }))];
      remount(secArriving, ...(arriving.length ? [head('On the way', arriving.length, 'Items arriving from a wallet or leaving the market. They need one confirmation.'),
        h('div.card', arriving.map((a) => h('div.row',
          a.mv ? art(a.mv.item?.art, { cls: 'thumb' }) : a.in.item ? art(a.in.item.art, { cls: 'thumb' }) : h('span.thumb.ph', icon('in', 's')),
          // incoming = items sent in, waiting for one confirmation.
          h('div.t', h('b', a.mv ? itemName(a.mv.item) : a.in.item ? itemName(a.in.item) : 'Incoming item'),
            h('small.dim', a.mv ? 'Moving out' : `${a.in.confirmations ? a.in.confirmations + ' confirmation' : a.in.item ? 'Waiting for 1 confirmation' : 'Waiting for the item'} · ${short(a.in.address, 6, 4)}`)),
          h('span.pill.wait', spinner(), a.mv ? 'Moving' : 'Arriving'))))] : []));

      section(secReady, 'ready', head('Ready to sell', r.ready.length), r.ready, (x) => itemCard(x.item, x.needsRevault
          ? h('small.warntext', { tip: x.needsRevault.error || x.needsRevault.reason }, 'Being re-secured')
          : x.moveError ? h('small.warntext', { tip: x.moveError.message }, 'Move did not go through')
          : h('small.dim', 'In the market'), [
          h('button.btn.pri.xs', { type: 'button', onclick: () => listDialog(x) }, icon('tag', 's'), 'List'),
          h('button.btn.sec.xs', { type: 'button', onclick: () => moveOutDialog(x) }, 'Move out'),
        ]), empty('Nothing here yet. Move an item in to sell it.'));

      section(secListed, 'listed', head('Listed', r.listed.length), r.listed, (x) => itemCard(x.item,
          h('div.mc-price', x.listing ? price(x.listing.price) : null, x.state === 'trading' ? h('span.pill.wait', 'Selling now') : presence(get().status ? { online: get().status.selling.online, seenSec: null, busy: false } : null, { full: false })),
          [h('button.btn.sec.xs', { type: 'button', disabled: x.state === 'trading', onclick: () => listDialog(x, x.listing) }, 'Change price'),
            h('button.btn.sec.xs', { type: 'button', disabled: x.state === 'trading', onclick: () => delist(x) }, 'Delist'),
            h('button.btn.ghost.xs', { type: 'button', disabled: x.state === 'trading', onclick: () => moveOutDialog(x) }, 'Move out')]), empty('No listings.'));
    } catch (e) { mount(secReady, h('p.err', say(e))); }
  }

  async function delist(x) {
    if (!(await confirmBox({ title: 'Delist?', text: `${itemName(x.item)} stays in the market, ready to list again.`, ok: 'Delist' }))) return;
    try { await tool('delist', { listingId: x.listing.id }); toast('Delisted'); loadMine(); } catch (e) { toast(say(e), 'bad'); }
  }

  // ---------- list / reprice ----------
  async function listDialog(x, listing = null) {
    let unit = 'btc';
    const inp = h('input.amount', { inputMode: 'decimal', placeholder: '0.00', 'aria-label': 'Price', value: listing ? btc(listing.price) : '' });
    const unitSeg = h('div');
    const getP = () => parseAmount(inp.value, unit);
    const paintUnit = () => mount(unitSeg, seg([['btc', 'BTC'], ['sats', 'sats']], unit, (u) => {
      const p = getP(); unit = u; inp.value = p == null ? '' : u === 'btc' ? btc(p) : String(p); paintUnit(); upd();
    }));
    const floorEl = h('span');
    const youGet = h('div.card.pad.sum');
    const warn = h('div');
    const fee = get().status?.config?.feeBps ?? 150;
    let floor = null;
    let payout = null;
    const payoutEl = h('div');

    const upd = () => {
      const p = getP();
      mount(youGet, 
        h('div.kv', h('span', 'You get'), h('span.r', p ? price(p) : '–')),
        h('div.kv', h('span', 'Buyer pays', tip(`Price + ${fee / 100}% market fee + network fee. The fee is paid by the buyer.`)), h('span.r', p ? price(p + Math.floor((p * fee) / 10000)) : '–', p ? h('small.dim', ' + network') : null)));
      const low = p && floor && p < floor * 0.8;
      mount(warn, low ? h('div.warnbox', icon('info', 's'), `That’s ${Math.round((1 - p / floor) * 100)}% below the floor.`) : '');
      btn.disabled = !p || p < 546;
    };
    inp.addEventListener('input', upd);

    const paintPayout = (editing = false) => {
      if (editing || !payout) {
        const pin = h('input.mono', { placeholder: 'bc1…', value: payout?.address || '', 'aria-label': 'Payout address', oninput: (e) => { payout = { address: e.target.value.trim(), custom: true }; } });
        mount(payoutEl, h('label.flabel', 'Paid to', tip('Where the BTC goes when it sells.')), h('div.field', pin));
        return;
      }
      mount(payoutEl, h('div.kv.payout', h('span', 'Paid to', tip('A fresh BTC vault in your TAP Wallet. Change it to use any address.')),
        h('span.r', payout.kind ? h('span', 'TAP Wallet') : null, h('span.mono.dim', { tip: payout.address }, short(payout.address, 6, 4)), h('button.link', { type: 'button', onclick: () => paintPayout(true) }, 'Change'))));
    };

    const btn = h('button.btn.pri.wide', { type: 'button', disabled: true }, listing ? 'Update price' : 'List for sale');
    const m = overlay({
      title: listing ? 'Change price' : 'List for sale',
      body: [
        h('div.buyhead', art(x.item?.art, { cls: 'thumb lg' }), h('div', h('b', itemName(x.item)), h('div.dim', floorEl))),
        h('div.amountrow', inp, unitSeg),
        youGet, warn, listing ? null : payoutEl,
      ],
      foot: [btn],
    });
    paintUnit(); upd(); paintPayout(false);
    setTimeout(() => inp.focus(), 40);
    floorOf(x.item?.collection?.slug).then((f) => {
      floor = f;
      if (f) mount(floorEl, 'Floor ', h('button.link', { type: 'button', tip: 'Use the floor price', onclick: () => { inp.value = unit === 'btc' ? btc(f) : String(f); upd(); } }, btc(f) + ' BTC'));
      upd();
    });
    if (!listing) wallet.receiveAddress('btc').then((r) => { if (r?.address && !payout) { payout = { address: r.address, kind: 'btc' }; paintPayout(false); } });

    btn.onclick = async () => {
      const p = getP();
      if (!p) return;
      let confirm = false;
      if (floor && p < floor * 0.5) {
        confirm = await confirmBox({ title: 'Far below the floor', text: `You’re asking ${btc(p)} BTC, the floor is ${btc(floor)} BTC. List anyway?`, ok: 'List anyway', danger: true });
        if (!confirm) return;
      }
      btn.disabled = true; mount(btn, spinner(), 'Saving');
      const send = (c) => listing
        ? tool('reprice', { listingId: listing.id, price: p, confirm: c || undefined })
        : tool('list', { vaultId: x.vaultId, price: p, payout: payout?.address || undefined, confirm: c || undefined });
      try {
        try { await send(confirm); } catch (e) {
          if (e.code !== 'below_floor') throw e;
          if (!(await confirmBox({ title: 'Far below the floor', text: 'This price is far below the floor. List anyway?', ok: 'List anyway', danger: true }))) throw new Error('Not listed');
          await send(true);
        }
        toast(listing ? 'Price updated' : 'Listed');
        m.close(); loadMine();
      } catch (e) {
        toast(say(e), 'bad');
        btn.disabled = false; mount(btn, listing ? 'Update price' : 'List for sale');
      }
    };
  }

  // ---------- move out ----------
  async function moveOutDialog(x) {
    let target = null;
    const tEl = h('div');
    const paintT = (editing) => {
      if (editing || !target) {
        const inp = h('input.mono', { placeholder: 'bc1…', value: target?.custom ? target.address : '', 'aria-label': 'Send to address', oninput: (e) => { target = { address: e.target.value.trim(), custom: true }; } });
        mount(tEl, h('label.flabel', 'Send to'), h('div.field', inp));
        return;
      }
      mount(tEl, h('div.kv', h('span', 'Send to'), h('span.r', h('span', 'TAP Wallet'), h('span.mono.dim', { tip: target.address }, short(target.address, 6, 4)), h('button.link', { type: 'button', onclick: () => paintT(true) }, 'Change'))));
    };
    const btn = h('button.btn.pri.wide', { type: 'button' }, 'Move out');
    const m = overlay({
      title: 'Move out',
      body: [h('div.buyhead', art(x.item?.art, { cls: 'thumb lg' }), h('div', h('b', itemName(x.item)), h('div.dim', x.listing ? 'This also ends the listing.' : 'Leaves the market.'))), tEl,
        h('p.dim.small', 'Network fee from the item’s reserve ', tip('Items carry a small fee reserve. Without one, a single-use fee coin from your app’s BTC vault pays and refills the reserve (Settings).'))],
      foot: [btn],
    });
    paintT(false);
    wallet.receiveAddress('collectible').then((r) => { if (r?.address && !target) { target = { address: r.address }; paintT(false); } });
    btn.onclick = async () => {
      if (!target?.address) return toast('Enter an address', 'bad');
      btn.disabled = true; mount(btn, spinner(), 'Starting');
      try { await tool('move_out', { vaultId: x.vaultId, to: target.address }); toast('Moving out'); m.close(); loadMine(); }
      catch (e) { toast(say(e), 'bad'); btn.disabled = false; mount(btn, 'Move out'); }
    };
  }

  async function moveInAddressDialog() {
    const body = h('div', h('div.center.pad', spinner()));
    const m = overlay({ title: 'Move in', body });
    try {
      const { address } = await tool('move_in_address');
      mount(body, 
        h('p.lead', 'Send exactly one item to this address.', tip('Each item gets its own quantum-safe sale vault. Send one inscription only; anything else sent here is kept apart.')),
        copyField(address, 'Move-in address'),
        h('p.dim.small.mt', 'It shows under Ready to sell after one confirmation.'));
    } catch (e) { mount(body, h('p.err', say(e))); }
    void m;
  }

  async function loadApprovals() {
    try {
      const { rows } = await tool('approvals');
      if (stopped) return;
      mount(secApprove, ...(rows.length ? [head('Waiting for you', rows.length, 'An agent asked to do this. Nothing happens until you approve.'),
        h('div.card.approvals', rows.map((a) => h('div.row',
          h('span.thumb.ph', icon(a.kind === 'move_out' ? 'out' : 'bolt', 's')),
          h('div.t', h('b', a.kind === 'move_out' ? 'Move an item out' : a.kind), h('small.dim', a.args?.to ? h('span', 'to ', h('span.mono', { tip: a.args.to }, short(a.args.to, 8, 6))) : '', ` · asked by ${!a.by || a.by === 'default' ? 'your agent' : a.by}`)),
          h('button.btn.ghost.xs', { type: 'button', onclick: () => decide(a, true) }, 'Reject'),
          h('button.btn.pri.xs', { type: 'button', onclick: () => decide(a, false) }, 'Approve'))))] : []));
    } catch { mount(secApprove); }
  }
  async function decide(a, reject) {
    try { await tool('approve', { id: a.id, reject: reject || undefined }); toast(reject ? 'Rejected' : 'Approved'); loadApprovals(); loadMine(); } catch (e) { toast(say(e), 'bad'); }
  }

  root.append(h('section.page.me', h('div.page-head', h('h1', 'My items')), secApprove, secWallet, secArriving, secReady, secListed));
  loadApprovals(); loadWallet(); loadMine();
  const offs = [onAreas(['vaults', 'book', 'trades'], loadMine), on(['wallet'], loadWallet), onAreas(['vaults'], loadWallet), onAreas(['approvals'], loadApprovals)];
  return () => { stopped = true; offs.forEach((f) => f()); grids.forEach((g) => g.v.destroy()); };
}

void sats; void SATS;
