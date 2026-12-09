// Item: modal from grids, page on #/i/<id>.
import { h, icon, mount } from '../lib/dom.js';
import { art } from '../lib/art.js';
import { price, presence, overlay, copy, empty, tip, spinner } from '../lib/ui.js';
import { itemName, ago, short, btc, say } from '../lib/fmt.js';
import { tool } from '../api.js';
import { get, inCart, toggleCart, on } from '../lib/store.js';

function content(res, close) {
  const { listing: l, history = [] } = res;
  const item = res.item ?? { id: '', attrs: [] };
  const buyBox = h('div.buybox');
  const paintBuy = () => {
    if (!l) { mount(buyBox, h('div.bb-top', h('span.dim', 'Not listed'))); return; }
    const fee = get().status?.config?.feeBps ?? 150;
    const incart = inCart(l.id);
    mount(buyBox, 
      h('div.bb-top', h('small.dim', 'Price'), presence(l.seller)),
      h('div.bb-price', price(l.price, { big: true }), h('small.dim', ` + ${fee / 100}% fee`, tip('The buyer pays the market fee and the network fee on top of the price. The exact total shows before you sign.'))),
      l.own ? h('p.muted', 'This is your listing.') : h('div.bb-acts',
        h('button.btn.pri', { type: 'button', disabled: !l.seller.online || l.seller.busy, onclick: () => { close?.(); import('./buy.js').then((m) => m.buyOne(l)); } },
          !l.seller.online ? 'Seller offline' : l.seller.busy ? 'Being bought' : 'Buy now'),
        h('button.btn.sec', { type: 'button', onclick: () => { toggleCart(l); paintBuy(); } }, icon(incart ? 'check' : 'cart', 's'), incart ? 'In cart' : 'Add to cart')),
    );
  };
  paintBuy();
  const off = on(['cart'], paintBuy);

  // Long values (an inscription id as a DMT element) are shortened like the ids under Details; the full value is in the tooltip.
  const attrValue = (v) => { const s = String(v); return s.length > 18 ? h('b.mono', { title: s }, short(s, 8, 6)) : h('b', { title: s }, s); };
  const attrs = item.attrs?.length ? h('div.attrs', item.attrs.map((a) => h('div.attr', h('small', a.name), attrValue(a.value)))) : null;
  const rows = [
    ['Inscription', h('span.r', h('span.mono', short(item.id, 8, 6)), h('button.ib.xs', { type: 'button', onclick: () => copy(item.id), 'aria-label': 'Copy id' }, icon('copy', 's')))],
    item.number != null ? ['Number', h('span.r', '#' + Number(item.number).toLocaleString('en-US'))] : null,
    item.rank ? ['Rarity rank', h('span.r', `${Number(item.rank).toLocaleString('en-US')} of ${Number(item.of).toLocaleString('en-US')}`)] : null,
    item.outpoint ? ['Output', h('span.r.mono', { tip: item.outpoint }, short(item.outpoint, 8, 4))] : null,
    l ? ['Seller', h('span.r.mono', { tip: l.seller.identity }, short(l.seller.identity, 6, 4))] : null,
    l ? ['Listed', h('span.r', ago(l.ts) + ' ago')] : null,
  ].filter(Boolean);
  const hist = history.length
    ? h('div.hist', history.map((x) => h('div.hrow', h('span.k', x.kind === 'sale' ? 'Sale' : x.kind), price(x.price), h('span.mono.dim', { tip: x.txid }, short(x.txid, 6, 4)), h('span.dim', ago(x.ts) + ' ago'))))
    : h('p.muted', 'No sales yet');

  const el = h('div.itemview',
    h('div.iv-art', art(item.art, { cls: 'big', title: itemName(item) })),
    h('div.iv-info',
      item.collection ? h('a.iv-col', { href: `#/c/${encodeURIComponent(item.collection.slug)}`, onclick: () => close?.() }, item.collection.name, icon('arrowRight', 'xs')) : null,
      h('h1.iv-name', itemName(item)),
      buyBox,
      attrs ? h('div.sect', h('div.label', 'Attributes'), attrs) : null,
      h('div.sect', h('div.label', 'Details'), h('div.card.pad', rows.map(([k, v]) => h('div.kv', h('span', k), v)))),
      h('div.sect', h('div.label', 'History'), hist),
    ));
  return { el, off };
}

export async function openItem(id) {
  const m = overlay({ kind: 'modal', wide: true, title: '', body: h('div.center.pad', spinner()) });
  try {
    const res = await tool('item', { id });
    const c = content(res, m.close);
    m.setBody(c.el);
    const prevClose = m.close;
    m.root.addEventListener('transitionend', () => {}, { once: true });
    void prevClose;
  } catch (e) { m.setBody(empty(say(e))); }
}

export function render(root, r) {
  const wrap = h('section.page.narrow.itempage', h('div.center.pad', spinner()));
  root.append(wrap);
  let off;
  tool('item', { id: r.id }).then((res) => { const c = content(res, null); off = c.off; mount(wrap, c.el); }).catch((e) => mount(wrap, empty(say(e))));
  return () => off?.();
}

void btc;
