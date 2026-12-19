// Starts one market app: identity, Hyperswarm transport (with blind relays), chain data, collections, stats, market,
// local server.
import { join } from 'node:path';
import { readFileSync } from 'node:fs';
import { SwarmTransport, loadOrCreateKey } from '@gator/net';
import { RELAYS } from '@gator/bundle/src/relays.js';
import { createChain } from './chain/index.js';
import { createCollections } from './collections/index.js';
import { createExternal } from './collections/external.js';
import { forgetDescriptions } from './tools.js';
import { createStats } from './stats.js';
import { Market } from './market.js';
import { serve } from './server.js';
import { createDataDir, acquireLock } from './files.js';
import { homeRouterSetting } from './settings.js';

export const version = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
export const NETS = ['main', 'test'];

export async function startApp({ dataDir, net = 'main', port, swarmPort, bootstrap, blindRelays, blindRelayServe = false, onStopped, log = m => console.error(new Date().toISOString(), m) }) {
  if (!NETS.includes(net)) throw new Error('net must be main or test');
  createDataDir(dataDir);
  const release = acquireLock(dataDir);
  let transport, market, http;
  try {
    const wallet = await loadOrCreateKey(dataDir);
    const { homeRouter } = homeRouterSetting(dataDir);
    transport = new SwarmTransport({ dataDir, wallet, bootstrap, port: swarmPort, homeRouter,
      blindRelay: { serve: blindRelayServe, relays: blindRelays ?? [], defaults: bootstrap === undefined ? RELAYS : [] } });
    const cacheDir = join(dataDir, 'cache', net);
    const chain = createChain({ net, cacheDir, log: { warn: log } });
    const live = { curated: [] };
    // Collections are outside assets: their metadata is read at runtime from the sources in the signed config.
    // Under node --test nothing is fetched from collection sources (tests never contact live services).
    const offline = async () => { throw new Error('collection sources are off in tests'); };
    const external = createExternal({ cacheDir, log, fetchImpl: process.env.NODE_TEST_CONTEXT ? offline : undefined });
    const collections = createCollections({ chain, net, cacheDir, config: live, external });
    const stats = createStats({ dataDir: join(dataDir, 'stats', net) });
    market = new Market({ dataDir, net, transport, wallet, chain, collections, stats, log, homeRouter });
    market.version = version;
    const syncConfig = () => { live.curated = market.config.curated ?? []; external.setSources(market.config.collectionSources); };
    external.onChange(() => { forgetDescriptions(); market.book.redescribe().catch(() => {}); market.changed('collections'); });
    const externalTimer = setInterval(() => external.tick(), 30 * 60_000); externalTimer.unref?.();
    syncConfig();
    market.on('change', a => { if (a === 'config') syncConfig(); });
    await market.start();
    let closing;
    const close = () => closing ??= (async () => {
      clearInterval(externalTimer);
      try { await http?.close(); } catch {}
      try { await market.close(); } catch {}
      try { await transport.close(); } catch {}
      release();
    })();
    http = await serve(market, { port, dataDir, stop: () => close().then(() => onStopped?.()) });
    log(`qins ${version} on ${net}: http://127.0.0.1:${http.port}/ identity ${market.self.slice(0, 12)}…`);
    return { market, http, transport, close };
  } catch (error) {
    try { await market?.close(); } catch {}
    try { await transport?.close(); } catch {}
    release();
    throw error;
  }
}

/** A relay node: serves Intercom's blind relay and helps spread the book; holds no vaults. */
export async function startRelay({ dataDir, swarmPort, bootstrap, log = m => console.error(new Date().toISOString(), m) }) {
  createDataDir(dataDir);
  const release = acquireLock(dataDir);
  const wallet = await loadOrCreateKey(dataDir);
  const { homeRouter } = homeRouterSetting(dataDir);
  const transport = new SwarmTransport({ dataDir, wallet, bootstrap, port: swarmPort, relayTtl: 3, homeRouter,
    blindRelay: { serve: true, relays: [], defaults: [] } });
  for (const ch of ['qord/v1/ctl', 'qord/v1/book/main', 'qord/v1/book/test']) {
    await transport.join(ch, ch.endsWith('ctl') ? { maxReceiveBytes: 65536 } : { maxReceiveBytes: 8192, powDifficulty: 10 });
  }
  log(`qins relay ${version}: swarm key ${transport.swarmPublicKey}`);
  const timer = setInterval(() => log(`relay: peers ${transport.peerCount()} ${JSON.stringify(transport.relayStats?.() ?? {})}`), 10 * 60_000);
  timer.unref();
  return { transport, homeRouter, close: async () => { clearInterval(timer); await transport.close(); release(); } };
}
