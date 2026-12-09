import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { moveQordData, MOVED_NOTE } from '../src/move-qord.js';

function home() {
  const h = mkdtempSync(join(tmpdir(), 'qins-move-'));
  const qord = join(h, '.intercom-qord');
  mkdirSync(join(qord, 'keys'), { recursive: true, mode: 0o700 });
  mkdirSync(join(qord, 'vaults'), { mode: 0o700 });
  writeFileSync(join(qord, 'keys', 'peer.json'), '{"id":"me"}');
  writeFileSync(join(qord, 'vaults', 'v1.json'), '{"vault":1}');
  return h;
}

test('the first Qins start takes the whole Qord folder over and leaves a note', () => {
  const h = home();
  const to = join(h, '.intercom-qins');
  const moved = moveQordData(to, { home: h, now: () => 1 });
  assert.deepEqual(moved, { from: join(h, '.intercom-qord'), to });
  assert.equal(readFileSync(join(to, 'keys', 'peer.json'), 'utf8'), '{"id":"me"}');
  assert.equal(readFileSync(join(to, 'vaults', 'v1.json'), 'utf8'), '{"vault":1}');
  assert.deepEqual(readdirSync(join(h, '.intercom-qord')), [MOVED_NOTE]);
  assert.equal(JSON.parse(readFileSync(join(h, '.intercom-qord', MOVED_NOTE), 'utf8')).to, to);
  assert.equal(moveQordData(to, { home: h }), null, 'second start: nothing to move');
  rmSync(h, { recursive: true });
});

test('nothing moves for an explicit data folder, a fresh install, or when Qins already has an identity', () => {
  const h = home();
  assert.equal(moveQordData(join(h, 'elsewhere'), { home: h }), null);
  const to = join(h, '.intercom-qins');
  mkdirSync(join(to, 'keys'), { recursive: true });
  writeFileSync(join(to, 'keys', 'peer.json'), '{"id":"qins"}');
  assert.equal(moveQordData(to, { home: h }), null);
  assert.ok(existsSync(join(h, '.intercom-qord', 'vaults', 'v1.json')), 'Qord folder untouched');
  const fresh = mkdtempSync(join(tmpdir(), 'qins-fresh-'));
  assert.equal(moveQordData(join(fresh, '.intercom-qins'), { home: fresh }), null);
  rmSync(h, { recursive: true }); rmSync(fresh, { recursive: true });
});

test('a running Qord blocks the move; a stale lock does not; a half-started Qins folder is kept aside', () => {
  const h = home();
  const from = join(h, '.intercom-qord');
  const to = join(h, '.intercom-qins');
  writeFileSync(join(from, 'run.lock'), String(process.ppid));
  assert.throws(() => moveQordData(to, { home: h }), /Qord is still running/);
  assert.ok(existsSync(join(from, 'keys', 'peer.json')));
  writeFileSync(join(from, 'run.lock'), '999999999');
  mkdirSync(join(to, 'cache'), { recursive: true });
  assert.ok(moveQordData(to, { home: h, now: () => 7 }));
  assert.ok(existsSync(join(to + '.before-move-7', 'cache')));
  assert.ok(!existsSync(join(to, 'run.lock')));
  assert.ok(existsSync(join(to, 'vaults', 'v1.json')));
  rmSync(h, { recursive: true });
});
