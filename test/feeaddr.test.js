import test from 'node:test';
import assert from 'node:assert/strict';
import { xpubAddress, feeDay, feeAddressFor, feeAddressesOk, parseXpub } from '../src/feeaddr.js';
import { validConfig, DEFAULT_CONFIG } from '../src/market.js';

// BIP84 test vector (mnemonic "abandon ... about"), account m/84'/0'/0'.
const ZPUB = 'zpub6rFR7y4Q2AijBEqTUquhVz398htDFrtymD9xYYfG1m4wAcvPhXNfE3EfH1r1ADqtfSdVCToUG868RvUUkgDKf31mGDtKsAYz2oz2AGutZYs';

test('xpub fee addresses follow BIP84 receive addresses', () => {
  assert.equal(xpubAddress(ZPUB, 'main', 0), 'bc1qcr8te4kr609gcawutmrza0j4xv80jy8z306fyu');
  assert.equal(xpubAddress(ZPUB, 'main', 1), 'bc1qnjg0jd8228aq7egyzacy8cys3knf9xvrerkf9g');
  assert.throws(() => parseXpub(ZPUB, 'test'), /another network/);
  assert.throws(() => parseXpub(ZPUB.slice(0, -1) + 't', 'main'), /checksum/);
});

test('one fee address per UTC day; sellers accept the neighbouring days', () => {
  const day0 = Date.UTC(2026, 11, 1, 12);
  assert.equal(feeDay(day0), 0);
  assert.equal(feeDay(day0 + 86_400_000), 1);
  const cfg = { ...DEFAULT_CONFIG, feeXpub: { main: ZPUB, test: null } };
  assert.ok(validConfig(cfg));
  assert.equal(feeAddressFor(cfg, 'main', day0 + 86_400_000), xpubAddress(ZPUB, 'main', 1));
  assert.deepEqual(feeAddressesOk(cfg, 'main', day0 + 86_400_000), [0, 1, 2].map(i => xpubAddress(ZPUB, 'main', i)));
  assert.equal(feeAddressFor(cfg, 'test'), DEFAULT_CONFIG.feeAddress.test);
  assert.ok(!validConfig({ ...cfg, feeXpub: { main: 'xpub-nonsense' } }));
});
