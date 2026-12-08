// Cart drawer: items, quote (price + fee + network fee), Buy all.
import { h, icon, mount } from '../lib/dom.js';
import { art } from '../lib/art.js';
import { price, overlay, toast, tip, spinner, empty, presence } from '../lib/ui.js';
import { itemName, say } from '../lib/fmt.js';
import { tool } from '../api.js';
import { get, on, setCart } from '../lib/store.js';
import * as wallet from '../wallet.js';
import { ensureWallet, destPicker, feeRows } from './buy.js';

let open = null;

export function openCart(opts = {}) {
  if (open) { open.close(); }
  const list = h('div.cart-list');
  const sum = h('div.cart-sum');
  const dest = destPicker();
  const btn = h('button.btn.pri.wide', { type: 'button' }, 'Buy all');
  let seq = 0;
  let q = null, marked = [];

  async function paint() {
    const cart = get().cart;
    if (!cart.length) {
      mount(list, empty('Your cart is empty.'));
      mount(sum); btn.disabled = true; btn.textContent = 'Buy all';
      return;
    }
    mount(list, 
      h('div.cart-top', h('b', `${cart.length} item${cart.length === 1 ? '' : 's'}`), h('button.link', { type: 'button', onclick: () => setCart([]) }, 'Clear')),
      ...cart.map((l) => h('div.crow',
        art(l.item.art, { cls: 'thumb' }),
        h('div.t', h('b', itemName(l.item)), presence(l.seller)),
        price(l.price),
        h('button.ib.xs', { type: 'button', 'aria-label': 'Remove', onclick: () => setCart(get().cart.filter((x) => x.id !== l.id)) }, icon('close', 's')))));
    const my = ++seq;
    const p = wallet.payer();
    if (!p) {
      const subtotal = cart.reduce((a, l) => a + l.price, 0);
      mount(sum, h('div.card.pad.sum', h('div.kv', h('span', 'Subtotal'), h('span.r', price(subtotal))), h('p.dim.small', 'Connect TAP Wallet to see fees and the total.')));
      btn.disabled = false; mount(btn, get().inFrame ? 'Open Market to buy' : 'Connect TAP Wallet');
      return;
    }
    mount(sum, h('div.center.pad', spinner()));
    try {
      // Price first; TAP Wallet's marked coins only when plain BTC is short (that list can be slow).
      const ids = cart.map((l) => l.id);
      let nq = await tool('quote', { listingIds: ids, payer: p }), mk = [];
      if (my !== seq) return;
      if (!nq.coinsOk && !nq.needsSplit) {
        mount(sum, feeRows(nq), h('p.dim.small', spinner(), ' Checking your wallet'));
        mk = await wallet.markedCoins();
        if (my !== seq) return;
        if (mk.length) nq = await tool('quote', { listingIds: ids, payer: p, marked: mk });
      }
      if (my !== seq) return;
      q = nq; marked = mk;
      const split = !q.coinsOk && (q.needsSplit || q.freeUp);
      mount(sum, feeRows(q),
        split ? h('p.dim.small', q.freeUp ? 'Uses BTC from inscriptions you marked spendable. They stay in your wallet.' : 'Your coins get split first (one extra signature).',
          tip('The buys start by themselves after one confirmation (about 10 minutes).')) : null,
        !q.coinsOk && !split ? h('p.err', 'Not enough confirmed BTC in your TAP Wallet.') : null);
      btn.disabled = !q.coinsOk && !split;
      mount(btn, `Buy ${cart.length} for `, price(q.total));
    } catch (e) { mount(sum, h('p.err', say(e))); }
  }

  btn.onclick = async () => {
    if (!wallet.payer()) { if (await ensureWallet()) paint(); return; }
    const cart = get().cart.slice();
    if (!cart.length) return;
    btn.disabled = true; mount(btn, spinner(), 'Starting');
    try {
      let trades = [];
      const quoted = q && q.amounts.length === cart.length ? q : await tool('quote', { listingIds: cart.map((l) => l.id), payer: wallet.payer(), marked });
      const split = !quoted.coinsOk && (quoted.needsSplit || quoted.freeUp);
      if (split) {
        // One plain coin per buy first (from marked inscriptions too; they stay in the wallet); the buys wait for it.
        mount(btn, spinner(), 'Approve in TAP Wallet');
        const r = await tool('split_coins', { payer: wallet.payer(), amounts: quoted.amounts, marked });
        await wallet.signAndPushSplit(r.psbt);
      }
      for (const l of cart) {
        // one fresh vault per item
        try { trades.push((await tool('buy', { listingId: l.id, payer: wallet.payer(), to: await dest.resolve(), change: (await wallet.receiveAddress('btc'))?.address, ...(split ? { waitForCoins: true, freed: true } : {}) })).trade); }
        catch (e) { toast(`${itemName(l.item)}: ${say(e)}`, 'bad'); }
      }
      setCart([]);
      m.close();
      const t = await import('./trades.js');
      t.track(trades);
      t.openTrades();
    } catch (e) {
      toast(say(e), 'bad');
      btn.disabled = false; mount(btn, 'Try again');
    }
  };

  const m = overlay({ kind: 'drawer', title: 'Cart', body: [list, sum, dest.el], foot: [btn], onClose: () => { off(); open = null; } });
  open = m;
  const off = on(['cart', 'wallet'], paint);
  paint();
}
