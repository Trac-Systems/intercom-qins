// Buy one listing: quote → choose where it lands → buy → progress in the trades drawer.
import { h, icon, mount } from '../lib/dom.js';
import { art } from '../lib/art.js';
import { price, overlay, toast, tip, spinner, seg } from '../lib/ui.js';
import { itemName } from '../lib/fmt.js';
import { tool, openInTab } from '../api.js';
import { get } from '../lib/store.js';
import * as wallet from '../wallet.js';

export async function ensureWallet() {
  if (get().inFrame) { await openInTab(); return false; }
  if (get().wallet.connected) return true;
  if (!get().wallet.present) { toast('Install or unlock TAP Wallet, then reload', 'bad'); return false; }
  try { await wallet.connect(); return true; } catch (e) { toast(e?.message || 'Connection refused', 'bad'); return false; }
}

// Where the bought item goes: a fresh TAP Wallet vault (default) or this app's sale vault ("market").
export function destPicker() {
  const st = { to: wallet.canVaultReceive() ? 'wallet' : 'market' };
  const el = h('div');
  const paint = () => mount(el, 
    h('label.flabel', 'Receive in', tip('TAP Wallet vault: the item lands in a new quantum-safe vault in your wallet. Market: it lands in this app, ready to list again.')),
    seg(wallet.canVaultReceive() ? [['wallet', 'TAP Wallet vault'], ['market', 'Market (to resell)']] : [['market', 'Market (to resell)']], st.to, (v) => { st.to = v; paint(); }, 'full'),
  );
  paint();
  return { el, async resolve() {
    if (st.to === 'market') return 'market';
    const r = await wallet.receiveAddress('collectible');
    if (!r?.address) throw new Error('TAP Wallet gave no vault address');
    return r.address;
  } };
}

export function feeRows(q) {
  const fee = get().status?.config?.feeBps ?? 150;
  return h('div.card.pad.sum',
    h('div.kv', h('span', 'Price'), h('span.r', price(q.price))),
    h('div.kv', h('span', `Market fee ${fee / 100}%`), h('span.r', price(q.fee))),
    h('div.kv', h('span', 'Network fee', tip(`About ${q.feerate} sat/vB. Paid to miners.`)), h('span.r', price(q.networkFee))),
    q.reserve ? h('div.kv', h('span', 'Fee reserve', tip('Stays with the item in your vault and pays its later moves.')), h('span.r', price(q.reserve))) : null,
    h('div.kv.total', h('span', 'Total'), h('span.r', price(q.total))));
}

// Pay from: the BTC vault (a single-use pay coin, quantum-safe at rest) or the normal TAP Wallet balance.
export function payPicker() {
  const st = { from: wallet.canVaultPay() ? 'vault' : 'wallet' };
  const el = h('div');
  const paint = () => mount(el, !wallet.canVaultPay() ? null : [
    h('label.flabel', 'Pay from', tip('Vault: TAP Wallet makes a one-time payment coin from your BTC vault. The buy starts after it confirms (about 10 minutes).')),
    seg([['vault', 'Vault'], ['wallet', 'Wallet']], st.from, (v) => { st.from = v; paint(); }, 'full')]);
  paint();
  return { el, get from() { return st.from; } };
}

export async function buyOne(l) {
  if (!(await ensureWallet())) return;
  const dest = destPicker();
  const pay = payPicker();
  const btn = h('button.btn.pri.wide', { type: 'button', disabled: true }, 'Buy');
  const sum = h('div', h('div.center.pad', spinner()));
  const m = overlay({
    title: 'Buy',
    body: [
      h('div.buyhead', art(l.item.art, { cls: 'thumb lg' }), h('div', h('b', itemName(l.item)), h('div.dim', l.item.collection?.name || ''))),
      sum, dest.el, pay.el,
    ],
    foot: [btn],
  });
  let q;
  try {
    q = await tool('quote', { listingIds: [l.id], payer: wallet.payer() });
    mount(sum, feeRows(q), !q.coinsOk && !wallet.canVaultPay() ? h('p.err', 'Not enough confirmed BTC in your TAP Wallet for this.') : null);
    btn.disabled = !q.coinsOk && !wallet.canVaultPay();
    mount(btn, 'Buy for ', price(q.total));
  } catch (e) { mount(sum, h('p.err', e.message)); return; }
  btn.onclick = async () => {
    btn.disabled = true; mount(btn, spinner(), 'Starting');
    try {
      const to = await dest.resolve();
      const change = (await wallet.receiveAddress('btc'))?.address;
      let trade;
      if (pay.from === 'vault') {
        mount(btn, spinner(), 'Approve in TAP Wallet');
        const vq = await tool('quote', { listingIds: [l.id], payer: wallet.payer(), coinType: 'p2wpkh' });
        const coin = await wallet.vaultPayCoin(vq.amounts[0]);
        ({ trade } = await tool('buy', { listingId: l.id, payer: { address: coin.address }, to, change, waitForCoins: true }));
      } else {
        ({ trade } = await tool('buy', { listingId: l.id, payer: wallet.payer(), to, change }));
      }
      m.close();
      const t = await import('./trades.js');
      t.track([trade]);
      t.openTrades();
    } catch (e) {
      toast(e.message, 'bad');
      btn.disabled = false; mount(btn, 'Try again');
    }
  };
}

void icon;
