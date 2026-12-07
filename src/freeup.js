// Freeing the BTC on coins whose inscription the person marked spendable in TAP Wallet. A transaction to the payer's
// own address keeps every inscription in its own small output (KEEP sats) and turns the rest into plain coins: one per
// buy, then change. Bitcoin hands sats to outputs in order, so each keeper output starts at or just before an
// inscription's sat and the inscription never reaches a payment output. Nothing here leaves the payer's address.
import { DUST, buyerInputWeight, outputWeight } from './tradetx.js';

export const KEEP = DUST;

/**
 * Inputs: marked coins first (in the given order), then plain coins. Outputs, all to `script`: the gaps between
 * inscriptions (plain coins, absorbed into the next keeper when under dust), the keepers, one output per amount,
 * and change (or none when under dust). Returns null when the coins do not cover the amounts and the network fee.
 * marked: [{txid, vout, value, script, offsets}] (offsets: every inscription's sat offset in that coin)
 * plain: [{txid, vout, value, script}]
 */
export function buildFreeUp({ script, marked, plain = [], amounts, feerate }) {
  const inputs = [...marked, ...plain];
  const total = inputs.reduce((a, c) => a + c.value, 0);
  const at = [];
  let base = 0;
  for (const c of marked) {
    for (const o of c.offsets) {
      if (!Number.isSafeInteger(o) || o < 0 || o >= c.value) throw Object.assign(new Error('bad inscription offset'), { code: 'bad_coins' });
      at.push(base + o);
    }
    base += c.value;
  }
  at.sort((a, b) => a - b);
  const keepers = [];
  for (const a of at) {
    const last = keepers.at(-1);
    if (last && a < last.end) { last.end = Math.max(last.end, a + KEEP); continue; }
    const prev = last?.end ?? 0;
    // A gap under dust cannot be an output of its own: the keeper starts earlier and carries it.
    keepers.push({ start: a - prev < DUST ? prev : a, end: a + KEEP });
  }
  const outputs = [];
  let cursor = 0;
  for (const k of keepers) {
    if (k.start > cursor) outputs.push({ value: k.start - cursor, kind: 'plain' });
    outputs.push({ value: k.end - k.start, kind: 'keep' });
    cursor = k.end;
  }
  for (const a of amounts) outputs.push({ value: a, kind: 'pay' });
  const scriptBytes = typeof script === 'string' ? Buffer.from(script, 'hex') : script;
  let weight = 4 * 10 + 2;
  for (const c of inputs) weight += buyerInputWeight(c.script);
  weight += outputs.length * outputWeight(scriptBytes);
  const rest = total - cursor - amounts.reduce((a, b) => a + b, 0);
  const withChange = Math.ceil(feerate * (weight + outputWeight(scriptBytes)) / 4);
  let networkFee;
  if (rest - withChange >= DUST) {
    outputs.push({ value: rest - withChange, kind: 'change' });
    networkFee = withChange;
  } else {
    networkFee = rest;
    if (networkFee < Math.ceil(feerate * weight / 4)) return null;
  }
  return { inputs, outputs, networkFee };
}

/**
 * Whether plain coins (values) pay every buy. need: sats a buy needs from one coin; each further coin of that buy adds
 * perInput (its share of the network fee). Largest need first, largest coins first, at most 20 coins per buy.
 */
export function coversBuys(values, amounts, perInput) {
  const coins = [...values].sort((a, b) => b - a);
  for (const need of [...amounts].sort((a, b) => b - a)) {
    let sum = 0, k = 0;
    while (sum < need + Math.max(0, k - 1) * perInput) {
      if (!coins.length || k === 20) return false;
      sum += coins.shift(); k++;
    }
  }
  return true;
}

/**
 * Plain coins alone first: the old split, one coin per amount (largest coins first). Otherwise free marked coins (the
 * ones freeing the most BTC first) in a transaction of their own: keepers plus plain coins, with nothing for a buy yet.
 * The buys then pay with several coins: `coversBuys` checks that the plain coins after it (old and freed) pay every
 * buy. Returns the plan or null.
 */
export function planFreeUp({ script, marked, plain, amounts, feerate }) {
  const byValue = (a, b) => b.value - a.value;
  const freed = c => c.value - KEEP * c.offsets.length;
  const p = [...plain].sort(byValue);
  const m = [...marked].filter(c => freed(c) > DUST).sort((a, b) => freed(b) - freed(a));
  for (let n = 1; n <= p.length; n++) {
    const plan = buildFreeUp({ script, marked: [], plain: p.slice(0, n), amounts, feerate });
    if (plan) return plan;
  }
  const perInput = Math.ceil(feerate * buyerInputWeight(script) / 4) + 1;
  for (let n = 1; n <= m.length; n++) {
    const plan = buildFreeUp({ script, marked: m.slice(0, n), plain: [], amounts: [], feerate });
    if (!plan) continue;
    const values = [...p.map(c => c.value), ...plan.outputs.filter(o => o.kind !== 'keep').map(o => o.value)];
    if (coversBuys(values, amounts, perInput)) return { ...plan, freeUp: true };
  }
  return null;
}
