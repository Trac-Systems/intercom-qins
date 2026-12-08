// Trades: live progress per trade (asking → queued → grinding → sign → signed → broadcast → confirmed | failed).
// When trades reach "sign", TAP Wallet signs them (one signPsbts call for all that are waiting), then sign_done.
import { h, icon, mount, remount } from '../lib/dom.js';
import { art } from '../lib/art.js';
import { price, overlay, toast, tip, spinner } from '../lib/ui.js';
import { itemName, dur, short, say } from '../lib/fmt.js';
import { tool, openInTab } from '../api.js';
import { onAreas } from '../app.js';
import { get, set, on } from '../lib/store.js';
import * as wallet from '../wallet.js';

const DONE = ['confirmed', 'failed', 'cancelled'];
const STEPS = [
  ['ask', 'Ask', ['funding', 'asking', 'queued']],
  ['prep', 'Prepare', ['grinding']],
  ['sign', 'Sign', ['sign', 'signed']],
  ['send', 'Send', ['broadcast']],
  ['done', 'Done', ['confirmed']],
];

const etaAt = new Map(); // tid -> {eta, at}
const signing = new Set(); // tids being signed now
const declined = new Set(); // tids the wallet refused (user can retry)
let signTimer = null;

function remember(rows) {
  for (const t of rows) {
    const prev = etaAt.get(t.tid);
    if (t.eta != null && (!prev || prev.eta !== t.eta || prev.state !== t.state)) etaAt.set(t.tid, { eta: t.eta, at: Date.now(), state: t.state });
  }
}
const etaLeft = (t) => { const e = etaAt.get(t.tid); return e ? Math.max(0, e.eta - (Date.now() - e.at) / 1000) : t.eta; };

export function track(trades) {
  const cur = new Map(get().trades.map((t) => [t.tid, t]));
  for (const t of trades) cur.set(t.tid, t);
  const rows = [...cur.values()].sort((a, b) => b.ts - a.ts);
  remember(rows);
  set({ trades: rows });
  scheduleSign();
}

async function refresh() {
  try { const { rows } = await tool('trades', { active: true }); remember(rows); set({ trades: rows }); scheduleSign(); } catch { /* keep */ }
}

function scheduleSign() {
  clearTimeout(signTimer);
  if (get().inFrame) return;
  const waiting = get().trades.filter((t) => t.side === 'buy' && t.state === 'sign' && t.psbt && !signing.has(t.tid) && !declined.has(t.tid));
  if (!waiting.length) return;
  // gather trades that reach "sign" close together into one wallet prompt
  signTimer = setTimeout(() => signNow(), 1200);
}

export async function signNow(only) {
  const list = get().trades.filter((t) => t.side === 'buy' && t.state === 'sign' && t.psbt && !signing.has(t.tid) && (only ? only.includes(t.tid) : !declined.has(t.tid)));
  if (!list.length) return;
  list.forEach((t) => { signing.add(t.tid); declined.delete(t.tid); });
  set({ trades: get().trades.slice() });
  try {
    const signed = await wallet.signTrades(list.map((t) => t.psbt), list.map((t) => t.payer));
    const res = await Promise.allSettled(list.map((t, i) => tool('sign_done', { tid: t.tid, psbt: signed[i] })));
    res.forEach((r, i) => { if (r.status === 'rejected') toast(`${itemName(list[i].listing.item)}: ${r.reason.message}`, 'bad'); });
    track(res.filter((r) => r.status === 'fulfilled').map((r) => r.value.trade));
  } catch (e) {
    list.forEach((t) => declined.add(t.tid));
    toast(e?.message?.includes('reject') || e?.code === 4001 ? 'Signature declined' : (say(e, 'TAP Wallet did not sign')), 'bad');
  } finally {
    list.forEach((t) => signing.delete(t.tid));
    set({ trades: get().trades.slice() });
  }
}

// Why a trade stopped, in plain words (t.error = {code, message} from the app).
const WHY = {
  busy: 'Someone else is buying this.', sold: 'Someone else bought it first.', delisted: 'The seller took it off sale.',
  price_changed: 'The seller changed the price.', offline: 'The seller’s app stopped answering.', expired: 'It took too long.',
  bad_coins: 'Your payment coin was spent or changed.', cancelled: 'Cancelled.', rate_limited: 'Too many tries with this seller today.',
};
function why(t) {
  const e = t.error;
  if (!e) return '';
  if (typeof e === 'string') return e;
  return WHY[e.code] ?? (e.message ? e.message.charAt(0).toUpperCase() + e.message.slice(1) + '.' : 'Did not go through.');
}

function stateLine(t) {
  const sellerQ = t.queue ?? t.listing?.seller?.queue;
  switch (t.state) {
    case 'funding': return [icon('clock', 's'), `${t.reserved ? 'Reserved for you · ' : ''}${t.freed ? 'Freed BTC confirms' : 'Payment from your Vault confirms'}`,
      tip(t.reserved ? 'Nobody else can buy it while your payment confirms. Starts by itself after one confirmation (about 10 minutes).' : 'Starts by itself after one confirmation (about 10 minutes).')];
    case 'asking': return [spinner(), 'Asking the seller'];
    case 'queued': return [icon('clock', 's'), `In line${sellerQ ? ` (${sellerQ} ahead)` : ''}${t.eta ? ` · about ${dur(etaLeft(t))}` : ''}`];
    case 'grinding': return [icon('clock', 's'), `Seller is preparing your trade${t.eta != null ? ` · about ${dur(etaLeft(t))}` : ''}`,
      tip('The seller’s app computes a quantum-safe signature for this exact transaction. This takes a few minutes. Nothing is spent yet, and you can leave this page open in the background.')];
    case 'sign':
      if (get().inFrame) return [icon('wallet', 's'), 'Ready to sign in TAP Wallet'];
      if (signing.has(t.tid)) return [spinner(), 'Confirm in TAP Wallet'];
      return [icon('wallet', 's'), 'Waiting for your signature'];
    case 'signed': return [spinner(), 'Signed. Seller is sending it'];
    case 'broadcast': return [spinner(), 'Sent. Waiting for a block'];
    case 'confirmed': return [icon('check', 's'), 'Done. It’s yours'];
    case 'cancelled': return [icon('close', 's'), 'Cancelled'];
    case 'failed': {
      const w = why(t) || 'Did not go through.';
      const tail = t.funding ? ' Your payment coin stays in TAP Wallet for your next buy.' : /nothing was spent/i.test(w) ? '' : ' Nothing was spent.';
      return [icon('info', 's'), w + tail];
    }
    default: return [t.state];
  }
}

function stepper(t) {
  const idx = DONE.includes(t.state) && t.state !== 'confirmed' ? -1 : STEPS.findIndex(([, , st]) => st.includes(t.state));
  return h('div.stepper' + (t.state === 'failed' || t.state === 'cancelled' ? '.stopped' : ''),
    STEPS.map(([k, label], i) => h('div.st' + (i < idx || t.state === 'confirmed' ? '.done' : i === idx ? '.cur' : ''), h('span.bar'), h('small', label))));
}

// A transaction on mempool.space (mainnet or testnet, from the app's network).
function txLink(txid, label) {
  const net = get().status?.net === 'test' ? 'testnet/' : '';
  return h('a.mono.dim.txlink', { href: `https://mempool.space/${net}tx/${txid}`, target: '_blank', rel: 'noopener noreferrer', tip: txid },
    label + ' ' + short(txid, 6, 4), icon('external', 's'));
}

function grindBar(t) {
  if (t.state !== 'grinding' || t.eta == null) return null;
  const e = etaAt.get(t.tid);
  const total = e ? e.eta : t.eta;
  const left = etaLeft(t);
  const p = total ? Math.min(0.97, 1 - left / total) : 0;
  const bar = h('div.gbar', h('span'));
  bar.firstChild.style.width = (p * 100).toFixed(1) + '%';
  return bar;
}

function tradeRow(t) {
  const [ico, text, extra] = stateLine(t);
  const canCancel = ['funding', 'asking', 'queued', 'grinding', 'sign'].includes(t.state) && !signing.has(t.tid);
  const needsSign = t.state === 'sign' && !signing.has(t.tid);
  return h('div.trade.s-' + t.state, { dataset: { tid: t.tid } },
    h('div.tr-top',
      art(t.listing.item.art, { cls: 'thumb' }),
      h('div.t', h('b', itemName(t.listing.item)), h('small.dim', { tip: t.listing.seller?.identity }, 'Seller ', short(t.listing.seller?.identity, 4, 4))),
      price(t.price)),
    stepper(t),
    h('div.tr-line', h('span.tr-ico', ico), h('span.tr-text', text), extra || null),
    grindBar(t),
    (needsSign || canCancel || t.txid || t.payTx) ? h('div.tr-acts',
      t.txid ? txLink(t.txid, 'tx') : t.payTx ? txLink(t.payTx, 'payment') : null,
      h('div.sp'),
      canCancel ? h('button.btn.ghost.xs', { type: 'button', onclick: async () => { try { await tool('cancel', { tid: t.tid }); refresh(); } catch (e) { toast(say(e), 'bad'); } } }, 'Cancel') : null,
      needsSign ? (get().inFrame
        ? h('button.btn.pri.xs', { type: 'button', onclick: () => openInTab() }, 'Open Market to sign', icon('external', 's'))
        : h('button.btn.pri.xs', { type: 'button', onclick: () => signNow([t.tid]) }, 'Sign')) : null,
    ) : null,
  );
}

let drawer = null;
export function openTrades() {
  if (drawer) return;
  const body = h('div.trades');
  const paint = () => {
    const rows = get().trades;
    const active = rows.filter((t) => !DONE.includes(t.state));
    const done = rows.filter((t) => DONE.includes(t.state));
    const waitSign = active.filter((t) => t.state === 'sign' && !signing.has(t.tid));
    remount(body, 
      waitSign.length > 1 && !get().inFrame ? h('button.btn.pri.wide.mb', { type: 'button', onclick: () => signNow(waitSign.map((t) => t.tid)) }, `Sign ${waitSign.length} in TAP Wallet`) : null,
      active.length ? h('div.label', `In progress · ${active.length}`) : null,
      ...active.map(tradeRow),
      done.length ? h('div.label.mt', 'Finished') : null,
      ...done.map(tradeRow),
      !rows.length ? h('p.muted.pad', 'No trades yet.') : null,
    );
  };
  paint();
  const off = on(['trades'], paint);
  // Every second only the countdown text and bar change, in place: redrawing the rows would restart previews and
  // swallow a click that lands between mouse down and up.
  const tick = setInterval(() => {
    for (const t of get().trades) {
      if (t.state !== 'grinding' && t.state !== 'queued') continue;
      const row = body.querySelector(`.trade[data-tid="${t.tid}"]`);
      if (!row) continue;
      const text = stateLine(t)[1];
      const el = row.querySelector('.tr-text');
      if (el && typeof text === 'string' && el.textContent !== text) el.textContent = text;
      const bar = grindBar(t)?.firstChild?.style.width, cur = row.querySelector('.gbar > span');
      if (cur && bar && cur.style.width !== bar) cur.style.width = bar;
    }
  }, 1000);
  drawer = overlay({ kind: 'drawer', title: 'Your trades', body, onClose: () => { off(); clearInterval(tick); drawer = null; } });
}

export function init() {
  refresh();
  onAreas(['trades'], refresh);
  // On wallet connect, retry anything that was waiting.
  on(['wallet'], () => scheduleSign());
}

void price;
