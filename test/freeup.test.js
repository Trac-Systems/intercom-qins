import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildFreeUp, planFreeUp, coversBuys, KEEP } from '../src/freeup.js';
import { DUST, buyerInputWeight, outputWeight } from '../src/tradetx.js';

const SCRIPT = '0014' + 'ab'.repeat(20);
const coin = (n, value, offsets) => ({ txid: n.repeat(64).slice(0, 64), vout: 0, value, script: SCRIPT, ...(offsets ? { offsets } : {}) });

// Where each inscription lands: walk the sats of the inputs into the outputs in order.
function landing(plan) {
  const ends = [];
  let at = 0;
  for (const o of plan.outputs) { at += o.value; ends.push(at); }
  const result = [];
  let base = 0;
  for (const c of plan.inputs) {
    for (const off of c.offsets ?? []) {
      const sat = base + off;
      const i = ends.findIndex(end => sat < end);
      result.push(i === -1 ? 'fee' : plan.outputs[i].kind);
    }
    base += c.value;
  }
  return result;
}

function checkFee(plan, feerate) {
  const inValue = plan.inputs.reduce((a, c) => a + c.value, 0);
  const outValue = plan.outputs.reduce((a, o) => a + o.value, 0);
  assert.equal(inValue - outValue, plan.networkFee);
  const weight = 4 * 10 + 2 + plan.inputs.reduce((a, c) => a + buyerInputWeight(c.script), 0) +
    plan.outputs.length * outputWeight(Buffer.from(SCRIPT, 'hex'));
  assert.ok(plan.networkFee >= Math.ceil(feerate * weight / 4), 'fee covers the size');
  for (const o of plan.outputs) assert.ok(o.value >= DUST, `${o.kind} output is not dust`);
}

test('every inscription stays in a keeper output; the freed BTC becomes plain coins that pay the buy', () => {
  // 10,000-sat inscriptions at offset 0 (the usual case), one with two inscriptions, one with an inscription mid-coin.
  const marked = [coin('a', 10_000, [0]), coin('b', 20_000, [0, 300]), coin('c', 15_000, [7_000])];
  for (const feerate of [1, 3, 10]) {
    const plan = planFreeUp({ script: SCRIPT, marked, plain: [], amounts: [30_000], feerate });
    assert.ok(plan, `rate ${feerate}`);
    assert.equal(plan.freeUp, true);
    const landed = landing(plan);
    assert.equal(landed.length, plan.inputs.reduce((n, c) => n + c.offsets.length, 0));
    assert.ok(landed.every(x => x === 'keep'), landed.join());
    assert.ok(!plan.outputs.some(o => o.kind === 'pay'));
    checkFee(plan, feerate);
    const freed = plan.outputs.filter(o => o.kind !== 'keep').map(o => o.value);
    assert.ok(freed.reduce((a, b) => a + b, 0) > 30_000);
  }
  assert.equal(planFreeUp({ script: SCRIPT, marked, plain: [], amounts: [45_000], feerate: 1 }), null);
});

test('buys may pay with several coins, each further coin adding its fee share', () => {
  assert.equal(coversBuys([10_000, 10_000], [19_000], 100), true);
  assert.equal(coversBuys([10_000, 10_000], [19_950], 100), false);
  assert.equal(coversBuys([30_000, 5_000, 5_000], [20_000, 9_000], 50), true);
  assert.equal(coversBuys(Array(25).fill(1_000), [22_000], 10), false);
});

test('a gap under dust joins the next keeper; close inscriptions share one keeper', () => {
  const plan = buildFreeUp({ script: SCRIPT, marked: [coin('d', 5_000, [100, 400])], amounts: [2_000], feerate: 1 });
  assert.ok(plan);
  assert.deepEqual(plan.outputs.map(o => o.kind), ['keep', 'pay', 'change']);
  assert.equal(plan.outputs[0].value, 400 + KEEP);
  assert.deepEqual(landing(plan), ['keep', 'keep']);
});

test('plain coins come first; marked coins only when plain BTC is short', () => {
  const plain = [coin('e', 50_000)];
  const marked = [coin('f', 10_000, [0])];
  const onlyPlain = planFreeUp({ script: SCRIPT, marked, plain, amounts: [20_000], feerate: 2 });
  assert.deepEqual(onlyPlain.inputs.map(c => c.txid[0]), ['e']);
  const both = planFreeUp({ script: SCRIPT, marked, plain, amounts: [55_000], feerate: 2 });
  // Only the marked coin is spent; the plain coin pays the buy together with the freed coin.
  assert.deepEqual(both.inputs.map(c => c.txid[0]), ['f']);
  assert.deepEqual(landing(both), ['keep']);
  checkFee(both, 2);
  assert.equal(planFreeUp({ script: SCRIPT, marked, plain, amounts: [70_000], feerate: 2 }), null);
});

test('marked coins that free nothing (postage only) are not used', () => {
  assert.equal(planFreeUp({ script: SCRIPT, marked: [coin('g', 546, [0]), coin('h', 1_000, [0])], plain: [], amounts: [1_000], feerate: 1 }), null);
});

test('an offset outside the coin is refused', () => {
  assert.throws(() => buildFreeUp({ script: SCRIPT, marked: [coin('i', 1_000, [1_000])], amounts: [600], feerate: 1 }), { code: 'bad_coins' });
});
