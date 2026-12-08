// Formatting: amounts are integer sats, times ms since epoch.
import { get } from './store.js';

export const SATS = 100_000_000;

// BTC with up to 8 decimals, trimmed, at least 2 significant digits for small values.
export function btc(sats, { min = 4 } = {}) {
  if (sats == null || Number.isNaN(sats)) return '–';
  const v = sats / SATS;
  if (v === 0) return '0';
  let d = min;
  while (d < 8 && Math.abs(v) < Math.pow(10, 2 - d)) d++;
  return v.toFixed(d).replace(/\.?0+$/, '');
}

// US dollars for sats at the app's BTC price (median of public sources), or null while no price is known.
export function usd(sats) {
  const rate = get().status?.usd?.btc;
  if (!rate || sats == null || Number.isNaN(sats)) return null;
  const v = sats / SATS * rate;
  if (v >= 1000) return '$' + Math.round(v).toLocaleString('en-US');
  if (v >= 0.01) return '$' + v.toFixed(2);
  return '<$0.01';
}

export function sats(n) {
  if (n == null) return '–';
  return Math.round(n).toLocaleString('en-US') + ' sats';
}

export function compact(n) {
  if (n == null) return '–';
  if (n >= 1e6) return (n / 1e6).toFixed(n >= 1e7 ? 0 : 1).replace(/\.0$/, '') + 'M';
  if (n >= 1e4) return (n / 1e3).toFixed(n >= 1e5 ? 0 : 1).replace(/\.0$/, '') + 'K';
  return n.toLocaleString('en-US');
}

export function pct(x) {
  if (x == null || Number.isNaN(x)) return '–';
  const v = Math.abs(x) >= 100 ? Math.round(x) : Math.round(x * 10) / 10;
  return (x > 0 ? '+' : '') + v + '%';
}

export function ago(ts, now = Date.now()) {
  const s = Math.max(0, Math.round((now - ts) / 1000));
  if (s < 60) return s + 's';
  if (s < 3600) return Math.floor(s / 60) + 'm';
  if (s < 86400) return Math.floor(s / 3600) + 'h';
  return Math.floor(s / 86400) + 'd';
}

export function seen(sec) {
  if (sec == null) return '';
  if (sec < 60) return `seen ${Math.max(1, Math.round(sec))} s ago`;
  if (sec < 3600) return `seen ${Math.round(sec / 60)} min ago`;
  return `seen ${Math.round(sec / 3600)} h ago`;
}

export function dur(sec) {
  if (sec == null) return '';
  sec = Math.max(0, Math.round(sec));
  if (sec < 60) return `${sec} s`;
  const m = Math.floor(sec / 60), r = sec % 60;
  return r && m < 5 ? `${m} min ${r} s` : `${Math.round(sec / 60)} min`;
}

export function short(s, a = 6, b = 4) {
  if (!s) return '';
  return s.length <= a + b + 1 ? s : `${s.slice(0, a)}…${s.slice(-b)}`;
}

export function num(item) {
  if (!item) return '';
  return item.number != null ? '#' + Number(item.number).toLocaleString('en-US') : short(item.id, 6, 4);
}

export function itemName(item) {
  if (!item) return '';
  if (item.name) return item.name;
  const base = item.collection?.name || 'Inscription';
  return item.number != null ? `${base} #${Number(item.number).toLocaleString('en-US')}` : `${base} ${short(item.id, 6, 4)}`;
}

// Parse a typed amount. unit 'btc' or 'sats' → integer sats or null.
export function parseAmount(str, unit) {
  const t = String(str || '').trim().replace(/,/g, '');
  if (!t || !/^\d*\.?\d*$/.test(t)) return null;
  if (unit === 'sats') return /^\d+$/.test(t) ? Number(t) : null;
  const [i, f = ''] = t.split('.');
  if (f.length > 8) return null;
  return Number(i || '0') * SATS + Number((f + '00000000').slice(0, 8));
}

// TAP Wallet and app errors in plain words. TAP Wallet answers with codes such as VAULT_NO_FEE_COIN.
const SAY = {
  VAULT_NO_FEE_COIN: 'TAP Wallet has no BTC in the vault to pay the network fee. Add a little BTC to your vault (Vault › Move to Vault) and try again.',
  VAULT_INSUFFICIENT_BALANCE: 'Not enough BTC in your TAP Wallet to pay the network fee.',
  VAULT_INSUFFICIENT_FEE_RESERVE: 'Not enough BTC in the vault to pay the network fee.',
  VAULT_WALLET_LOCKED: 'Unlock TAP Wallet first.',
  VAULT_JOB_BUSY: 'TAP Wallet is still signing another vault move. Try again when it finishes.',
  VAULT_SEARCHER_UNAVAILABLE: 'This computer can’t sign vault moves.',
  NO_WEBGPU: 'This computer can’t sign vault moves.',
  VAULT_CONFIRMATION_REQUIRED: 'Wait until the last move confirms, then try again.',
  VAULT_ALREADY_SPENT: 'This item already left that vault.',
  VAULT_NOT_FOUND: 'TAP Wallet can’t find that vault any more.',
  VAULT_SEND_MULTIPLE_COINS: 'That vault holds more than one coin. Use Combine in TAP Wallet first.',
  VAULT_SEND_MIXED_ASSETS: 'That vault also holds tokens, so it can’t be sent from here.',
  VAULT_SEND_LOCKED_TAP: 'Some tokens in that vault are locked. Try again later.',
  VAULT_BROADCAST_REJECTED: 'The Bitcoin network refused the transaction. Nothing was sent.',
  VAULT_BROADCAST_UNCERTAIN: 'Sent, but the network hasn’t confirmed it yet. Check again in a few minutes.',
  VAULT_SEARCH_FAILED: 'Signing stopped. Try again.',
  VAULT_FEE_COIN_SPENT: 'Fees changed while you were reviewing. Try again.',
  VAULT_UNEXPECTED_INSCRIPTION: 'Something unexpected arrived in that vault, so TAP Wallet didn’t send it.',
  VAULT_TAP_BALANCE_MISMATCH: 'New tokens arrived in that vault. Try again.',
  VAULT_APPROVAL_REQUIRED: 'Not approved in TAP Wallet.',
  unauthorized: 'This page was logged out (the market app restarted). Open the market again from AgentHub.',
  busy: 'Someone else is buying this right now.',
  VAULT_NO_BTC_FOR_PAY_COINS: 'Not enough BTC in your TAP Wallet vault for this. Choose Pay from Wallet, or add BTC to your vault.',
  VAULT_FEE_BTC_UNCONFIRMED: 'The BTC in your vault isn’t confirmed yet. Try again after the next block.',
  VAULT_CHAIN_UNAVAILABLE: 'TAP Wallet can’t reach the Bitcoin network right now. Try again in a minute.',
  VAULT_CHAIN_INVALID_RESPONSE: 'TAP Wallet got a bad answer from the Bitcoin network. Try again in a minute.',
  VAULT_NO_ACTIVE_ACCOUNT: 'Open TAP Wallet and pick an account first.',
  VAULT_UNSUPPORTED_WALLET: 'This TAP Wallet account can’t use vaults.',
  VAULT_TOO_MANY_RECEIVE: 'TAP Wallet made too many new vault addresses for this site in the last hour. Try again later.',
  VAULT_CONTEXT_CHANGED: 'You switched accounts in TAP Wallet. Try again.',
  VAULT_UTXO_NOT_UNSPENT: 'A coin TAP Wallet wanted to use was just spent. Try again.',
  VAULT_SEARCH_EXHAUSTED: 'Signing stopped. Try again.',
  VAULT_INVALID_AMOUNT: 'That amount is too small to send.',
  VAULT_DUST_OUTPUT: 'That amount is too small to send.',
};

/** A message people can read, for any error from TAP Wallet or the app. */
export function say(e, fallback = 'Something went wrong. Try again.') {
  if (e?.code === 4001 || /user rejected|rejected by user|declined/i.test(e?.message ?? '')) return 'You declined in TAP Wallet.';
  const text = String(e?.message ?? e ?? '');
  const code = [e?.code, ...(text.match(/\b(?:VAULT_[A-Z0-9_]+|NO_WEBGPU)\b/g) ?? [])].find((c) => typeof c === 'string' && SAY[c]);
  if (code) return SAY[code];
  if (!text) return fallback;
  // An answer we have no words for yet: keep its code so the person (and support) can see what TAP Wallet said.
  if (/^[A-Z][A-Z0-9_]{3,}$/.test(text)) return `${fallback} (TAP Wallet: ${text})`;
  return text;
}
