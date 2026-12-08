// Buy one listing: quote → choose where it lands → buy → progress in the trades drawer.
import { h, icon, mount } from '../lib/dom.js';
import { art } from '../lib/art.js';
import { price, overlay, toast, tip, spinner, seg } from '../lib/ui.js';
import { itemName, say } from '../lib/fmt.js';
import { tool, openInTab } from '../api.js';
import { get } from '../lib/store.js';
import * as wallet from '../wallet.js';

export async function ensureWallet() {
  if (get().inFrame) { await openInTab(); return false; }
  if (get().wallet.connected) return true;
  if (!get().wallet.present) { toast('Install or unlock TAP Wallet, then reload', 'bad'); return false; }
  try { await wallet.connect(); return true; } catch (e) { toast(say(e, 'Connection refused'), 'bad'); return false; }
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
  let q, marked = [];
  try {
    // Price first; TAP Wallet's marked coins only when plain BTC is short (that list can be slow).
    q = await tool('quote', { listingIds: [l.id], payer: wallet.payer() });
    if (!q.coinsOk && !q.needsSplit) {
      mount(sum, feeRows(q), h('p.dim.small', spinner(), ' Checking your wallet'));
      marked = await wallet.markedCoins();
      if (marked.length) q = await tool('quote', { listingIds: [l.id], payer: wallet.payer(), marked });
    }
    mount(sum, feeRows(q),
      !q.coinsOk && q.freeUp ? h('p.dim.small', 'Uses BTC from inscriptions you marked spendable. They stay in your wallet.', tip('One extra signature first. The buy starts by itself after one confirmation (about 10 minutes).')) : null,
      !q.coinsOk && !q.freeUp && !wallet.canVaultPay() ? h('p.err', 'Not enough confirmed BTC in your TAP Wallet for this.') : null);
    btn.disabled = !q.coinsOk && !q.freeUp && !wallet.canVaultPay();
    mount(btn, 'Buy for ', price(q.total));
    if (q.busy) { mount(sum, h('p.err', 'Someone else is buying this right now.')); btn.disabled = true; return; }
  } catch (e) { mount(sum, h('p.err', say(e))); return; }
  btn.onclick = async () => {
    btn.disabled = true; mount(btn, spinner(), 'Starting');
    try {
      const to = await dest.resolve();
      const change = (await wallet.receiveAddress('btc'))?.address;
      let trade;
      if (pay.from === 'vault') {
        mount(btn, spinner(), 'Approve in TAP Wallet');
        const vq = await tool('quote', { listingIds: [l.id], payer: wallet.payer(), coinType: 'p2wpkh' });
        // Last look before the vault makes the payment coin: nobody else may be buying it.
        if (vq.busy || vq.missing) throw new Error(vq.busy ? 'Someone else is buying this right now.' : 'This listing is gone.');
        const coin = await wallet.vaultPayCoin(vq.amounts[0]);
        ({ trade } = await tool('buy', { listingId: l.id, payer: { address: coin.address }, to, change, waitForCoins: true }));
      } else if (!q.coinsOk && q.freeUp) {
        // Free the BTC on the marked inscriptions into a plain coin (inscriptions stay in the wallet); the buy waits for it.
        mount(btn, spinner(), 'Approve in TAP Wallet');
        const split = await tool('split_coins', { payer: wallet.payer(), amounts: q.amounts, marked });
        await wallet.signAndPushSplit(split.psbt);
        ({ trade } = await tool('buy', { listingId: l.id, payer: wallet.payer(), to, change, waitForCoins: true, freed: true }));
      } else {
        ({ trade } = await tool('buy', { listingId: l.id, payer: wallet.payer(), to, change }));
      }
      m.close();
      const t = await import('./trades.js');
      t.track([trade]);
      t.openTrades();
    } catch (e) {
      toast(say(e), 'bad');
      btn.disabled = false; mount(btn, 'Try again');
    }
  };
}

void icon;
