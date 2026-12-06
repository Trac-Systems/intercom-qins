import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PinLock, LEVELS, Tx, SEQ_NO_RELATIVE, concat, gateJob, gatePasses, search, makeFilter, nodeFilter } from '../src/index.js';

function vaultTx(lock, outs = 0) {
  const tx = new Tx();
  tx.addInput('22'.repeat(32), 3, 0xfffffffd).addInput('cd'.repeat(32), 0, SEQ_NO_RELATIVE | 1);
  tx.addOutput(546n, lock.outputScript()).addOutput(1234n, concat(Uint8Array.of(0, 20), new Uint8Array(20)));
  for (let k = 0; k < outs; k++) tx.addOutput(330n, lock.outputScript());
  return tx;
}

test('generated filter equals gatePasses at every locktime, several tx shapes', () => {
  const lock = PinLock.generate(LEVELS[80][0].map(() => 59), 79, 4);
  for (let outs = 0; outs < 4; outs++) {
    const tx = vaultTx(lock, outs);
    const job = gateJob(lock, tx, 1, 546n, 1 + outs);
    const run = makeFilter(job);
    const got = new Set(run(500_000_000, 1500));
    let passes = 0;
    for (let lt = 500_000_000; lt < 500_001_500; lt++) {
      const want = gatePasses(job, lt);
      assert.equal(got.has(lt), want, `outs ${outs} lt ${lt}`);
      if (want) passes++;
    }
    assert.ok(passes > 100, `passes ${passes}`);
  }
});

test('nodeFilter search finds a spend PinLock accepts (test lengths)', async () => {
  const lock = PinLock.generate(LEVELS[80][0].map(() => 59), 79, 4);
  const tx = vaultTx(lock);
  const f = nodeFilter({ threads: 2 });
  try {
    const { sol } = await search(lock, tx, 1, 546n, f, { launch: 4096 });
    assert.deepEqual(lock.tryTx(tx, 1, 546n), sol);
    const w = lock.witness(tx, 1, 546n, sol);
    assert.ok(w.length > 10);
  } finally { await f.close(); }
});

test('wasm filter equals gatePasses at every locktime, several tx shapes', async () => {
  const { makeWasmFilter } = await import('../src/grind.js');
  const lock = PinLock.generate(LEVELS[80][0].map(() => 59), 79, 4);
  for (let outs = 0; outs < 5; outs++) {
    const tx = vaultTx(lock, outs);
    const job = gateJob(lock, tx, 1, 546n, 1 + outs);
    const run = makeWasmFilter(job);
    assert.ok(run, 'wasm simd available');
    const got = run(500_000_001, 1503);
    const want = [];
    for (let lt = 500_000_001; lt < 500_001_504; lt++) if (gatePasses(job, lt)) want.push(lt);
    assert.deepEqual(got, want, `outs ${outs}`);
  }
});
