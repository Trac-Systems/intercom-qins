import { test } from 'node:test';
import assert from 'node:assert/strict';
import { sha256 } from '@noble/hashes/sha2';
import { PinLock, LEVELS, listingProof, verifyListingProof, signListing, verifyListingSig, finishSha256, hex, fromHex } from '../src/index.js';

test('finishSha256 equals sha256 for many lengths', () => {
  for (let n = 0; n < 300; n += 7) {
    const msg = Uint8Array.from({ length: n }, (_, i) => (i * 31 + n) & 0xff);
    const cut = Math.floor(n / 64) * 64;
    // midstate of the first `cut` bytes via listingProof's path: sha256 of prefix is not a midstate, so build by hand
    const p = listingProof(new Uint8Array([...msg, 0x21, ...new Uint8Array(33).fill(2), 0xac]));
    const full = new Uint8Array([...msg, 0x21, ...new Uint8Array(33).fill(2), 0xac]);
    assert.equal(hex(finishSha256(fromHex(p.mid), p.len, fromHex(p.tail))), hex(sha256(full)), `n ${n} cut ${cut}`);
  }
});

test('a real vault: proof gives the lock pub, signature verifies, tampering fails', () => {
  const lock = PinLock.generate(LEVELS[80][0].map(() => 59), 79, 4);
  const address = lock.address('main');
  const proof = listingProof(lock.script);
  const pub = verifyListingProof(proof, address);
  assert.ok(pub);
  assert.equal(hex(pub), hex(lock.pub));
  const msg = { t: 'list', v: 1, outpoint: 'aa:0', price: 1000, address, proof };
  msg.lockSig = signListing(lock, msg);
  assert.ok(verifyListingSig(pub, msg));
  assert.ok(!verifyListingSig(pub, { ...msg, price: 999 }));
  const other = PinLock.generate(LEVELS[80][0].map(() => 59), 79, 4);
  assert.equal(verifyListingProof(proof, other.address('main')), null);
  assert.equal(verifyListingProof({ ...proof, tail: proof.tail.slice(0, -2) + 'ad' }, address), null);
});
