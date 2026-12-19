import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { serialize } from 'node:v8';
import { fileURLToPath } from 'node:url';
import { homeRouterSwarmOptions } from '../src/home-router.js';
import { swarmOptions } from '../src/swarm.js';

test('default and explicit off pass the original constructor options byte for byte', () => {
  for (const [bootstrap, port] of [[undefined, undefined], [[], 7437]]) {
    const keyPair = { publicKey: Buffer.alloc(32, 1), secretKey: Buffer.alloc(64, 2) };
    const original = { keyPair, bootstrap, port };
    const originalBytes = serialize(original);
    for (const homeRouter of [undefined, false]) {
      assert.deepEqual(serialize(swarmOptions(keyPair, bootstrap, port, homeRouter)), originalBytes);
    }
  }
});

test('home router mode adds the profile and preserves lower limits', () => {
  const profile = { maxPeers: 32, maxParallel: 3, randomPunchInterval: Infinity, deferRandomPunch: true };
  assert.deepEqual(homeRouterSwarmOptions({}, true), profile);
  assert.deepEqual(homeRouterSwarmOptions({ maxPeers: 12, maxParallel: 2, port: 7437 }, true),
    { ...profile, maxPeers: 12, maxParallel: 2, port: 7437 });
  assert.deepEqual(homeRouterSwarmOptions({ maxPeers: 100, maxParallel: 5 }, true), profile);
});

test('Hyperswarm constructs with the profile and no public bootstrap nodes', () => {
  // Check construction in a child that exits before HyperDHT tries to bind UDP sockets.
  execFileSync(process.execPath, ['--input-type=module', '--eval', `
    import assert from 'node:assert/strict';
    import DHT from 'hyperdht';
    import Hyperswarm from 'hyperswarm';
    import { swarmOptions } from './src/swarm.js';

    const swarm = new Hyperswarm(swarmOptions(DHT.keyPair(), [], undefined, true));
    assert.equal(swarm.maxPeers, 32);
    assert.equal(swarm.maxParallel, 3);
    assert.equal(swarm.dht._randomPunchInterval, Infinity);
    assert.equal(swarm.dht._deferRandomPunch, true);
    process.exit(0);
  `], { cwd: fileURLToPath(new URL('..', import.meta.url)) });
});
