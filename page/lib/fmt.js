// Formatting: amounts are integer sats, times ms since epoch.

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
