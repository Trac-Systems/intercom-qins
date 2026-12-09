// The JS core must behave byte-identically to TAP Wallet's TypeScript core (src/vault/core). Skipped when the wallet
// checkout is not next to this repo (only the maintainer's machine has it).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import * as js from '../src/index.js';

const WALLET = process.env.QINS_WALLET_CORE ?? '/Applications/MAMP/htdocs/tap-indexer/upgrade/tap-wallet-wt-redesign/src/vault/core';
const seeded = seed => { let x = seed >>> 0; return len => Uint8Array.from({ length: len }, () => { x = (Math.imul(x, 1664525) + 1013904223) >>> 0; return x >>> 24; }); };

test('same lock, script, digests and witness as the wallet core', { skip: !existsSync(WALLET + '/lock.ts') }, async () => {
  const ts = { ...(await import(WALLET + '/lock.ts')), ...(await import(WALLET + '/tx.ts')), ...(await import(WALLET + '/search.ts')) };
  for (const seed of [1, 2]) {
    const a = js.PinLock.level(80, seeded(seed)), b = ts.PinLock.level(80, seeded(seed));
    assert.equal(js.hex(a.script), Buffer.from(b.script).toString('hex'));
    assert.equal(a.address('main'), b.address('main'));
    assert.deepEqual(a.toJSON('main'), b.toJSON('main'));
    const build = T => { const tx = new T(); tx.addInput('ab'.repeat(32), 1, js.SEQ_NO_RELATIVE | 3).addInput('cd'.repeat(32), 0, 0xfffffffd);
      tx.addOutput(546n, a.outputScript()).addOutput(5000n, Uint8Array.of(0, 20, ...new Uint8Array(20))); tx.locktime = 500_000_123; return tx; };
    const ja = a.digests(build(js.Tx), 0, 546n), jb = b.digests(build(ts.Tx), 0, 546n);
    assert.deepEqual(ja, jb);
    const ga = js.gateJob(a, build(js.Tx), 0, 546n, 5), gb = ts.gateJob(b, build(ts.Tx), 0, 546n, 5);
    for (const lt of [500_000_000, 777_777_777]) assert.equal(js.gatePasses(ga, lt), ts.gatePasses(gb, lt));
  }
});
