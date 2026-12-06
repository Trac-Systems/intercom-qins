// Cart drawer: items, quote (price + fee + network fee), Buy all.
import { h, icon, mount } from '../lib/dom.js';
import { art } from '../lib/art.js';
import { price, overlay, toast, spinner, empty, presence } from '../lib/ui.js';
import { itemName } from '../lib/fmt.js';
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
      const q = await tool('quote', { listingIds: cart.map((l) => l.id), payer: p });
      if (my !== seq) return;
      mount(sum, feeRows(q), q.needsSplit ? h('p.dim.small', 'Your coins get split first (one extra signature).') : null, !q.coinsOk ? h('p.err', 'Not enough confirmed BTC in your TAP Wallet.') : null);
      btn.disabled = !q.coinsOk;
      mount(btn, `Buy ${cart.length} for `, price(q.total));
      btn.dataset.split = q.needsSplit ? '1' : '';
    } catch (e) { mount(sum, h('p.err', e.message)); }
  }

  btn.onclick = async () => {
    if (!wallet.payer()) { if (await ensureWallet()) paint(); return; }
    const cart = get().cart.slice();
    if (!cart.length) return;
    btn.disabled = true; mount(btn, spinner(), 'Starting');
    try {
      let trades = [];
      const slugs = new Set(cart.map((l) => l.item.collection?.slug));
      if (btn.dataset.split && opts.sweep && slugs.size === 1) {
        // Coins must be split: use sweep, which returns the split PSBT to sign first.
        const r = await tool('sweep', { slug: opts.sweep.slug, count: cart.length, maxPrice: Math.max(...cart.map((l) => l.price)), payer: wallet.payer(), to: await dest.resolve() });
        if (r.split?.psbt) {
          // coins first get split into one coin per buy; once that confirms, Buy all again
          await wallet.signAndPushSplit(r.split.psbt);
          toast('Coins are being prepared. Buy again after 1 confirmation.');
        }
        for (const f of r.failed || []) toast(f.message || f.code, 'bad');
        trades = r.trades;
      } else {
        for (const l of cart) {
          // one fresh vault per item
          try { trades.push((await tool('buy', { listingId: l.id, payer: wallet.payer(), to: await dest.resolve(), change: (await wallet.receiveAddress('btc'))?.address })).trade); }
          catch (e) { toast(`${itemName(l.item)}: ${e.message}`, 'bad'); }
        }
      }
      setCart([]);
      m.close();
      const t = await import('./trades.js');
      t.track(trades);
      t.openTrades();
    } catch (e) {
      toast(e.message, 'bad');
      btn.disabled = false; mount(btn, 'Try again');
    }
  };

  const m = overlay({ kind: 'drawer', title: 'Cart', body: [list, sum, dest.el], foot: [btn], onClose: () => { off(); open = null; } });
  open = m;
  const off = on(['cart', 'wallet'], paint);
  paint();
}
