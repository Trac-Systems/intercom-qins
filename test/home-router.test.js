import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { createMemoryHub, keyFromSeed, MemoryTransport } from '@gator/net';
import { startApp } from '../src/app.js';
import { writeJson } from '../src/files.js';
import { Market } from '../src/market.js';
import { callTool } from '../src/tools.js';
import { fakeChain, fakeCollections } from './helpers/fake-chain.js';

const bin = fileURLToPath(new URL('../bin/qins.js', import.meta.url));
const run = promisify(execFile);
const expected = homeRouter => ({ homeRouter, appliesAfterRestart: true });
const caller = { kind: 'agent' };

function dataDirFor(t) {
  const dataDir = mkdtempSync(join(tmpdir(), 'qins-home-router-'));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  return dataDir;
}

async function cli(dataDir, ...args) {
  const { stdout } = await run(process.execPath, [bin, ...args, '--data', dataDir]);
  return JSON.parse(stdout);
}

async function mcp(dataDir, hub, messages) {
  const args = [bin, 'mcp', '--data', dataDir, ...(hub ? ['--for', 'agent-hub'] : [])];
  const child = spawn(process.execPath, args, { stdio: ['pipe', 'pipe', 'inherit'], timeout: 10_000 });
  let output = '';
  child.stdout.setEncoding('utf8').on('data', chunk => { output += chunk; });
  child.stdin.end(messages.map(message => JSON.stringify({ jsonrpc: '2.0', ...message })).join('\n') + '\n');
  await new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (code, signal) => {
      if (code === 0) resolve();
      else reject(new Error(`MCP exited with ${code ?? signal}`));
    });
  });
  return Object.fromEntries(output.trim().split('\n').map(line => {
    const reply = JSON.parse(line);
    return [reply.id, reply.result];
  }));
}

test('the offline CLI reads and saves the preference in the existing private settings file', async t => {
  const dataDir = dataDirFor(t);
  const file = join(dataDir, 'settings.json');
  assert.deepEqual(await cli(dataDir, 'home-router'), expected(false));
  assert.equal(existsSync(file), false);
  writeJson(file, { reserve: 4321 });
  assert.deepEqual(await cli(dataDir, 'status'), { running: false, homeRouter: false, homeRouterConfigured: false });
  assert.deepEqual(await cli(dataDir, 'home-router', 'off'), expected(false));
  assert.deepEqual(await cli(dataDir, 'status'), { running: false, homeRouter: false, homeRouterConfigured: true });
  assert.deepEqual(await cli(dataDir, 'home-router', 'on'), expected(true));
  assert.deepEqual(await cli(dataDir, 'home-router'), expected(true));
  await assert.rejects(cli(dataDir, 'home-router', 'maybe'), /Use qins home-router/);
  assert.deepEqual(await cli(dataDir, 'home-router'), expected(true));
  if (process.platform !== 'win32') assert.equal(statSync(file).mode & 0o777, 0o600);
});

test('the home_router tool validates input, records an explicit no, and preserves reserve settings', async t => {
  const dataDir = dataDirFor(t);
  const wallet = keyFromSeed('07'.repeat(32));
  const transport = new MemoryTransport({ hub: createMemoryHub(), wallet });
  const market = new Market({ dataDir, net: 'test', transport, wallet, chain: fakeChain('test'), collections: fakeCollections() });
  t.after(async () => { await market.close(); await transport.close(); });
  const homeRouter = args => callTool(market, caller, 'home_router', args);
  market.setReserve({ reserve: 4321 });
  assert.deepEqual(await homeRouter({}), expected(false));
  assert.equal(market.status().homeRouterConfigured, false);
  await assert.rejects(homeRouter({ enable: 'true' }), { code: 'invalid_argument' });
  assert.equal(market.status().homeRouterConfigured, false);
  assert.deepEqual(await homeRouter({ enable: false }), expected(false));
  assert.equal(market.status().homeRouterConfigured, true);
  assert.deepEqual(await homeRouter({ enable: true }), expected(true));
  assert.equal(market.status().homeRouter, false);
  assert.equal(market.status().funds.reserve, 4321);
  market.setReserve({ reserve: 5432 });
  assert.deepEqual(await homeRouter({}), expected(true));
  assert.equal(market.status().funds.reserve, 5432);
});

test('MCP lists home_router with the normal standalone and AgentHub names', async t => {
  const dataDir = dataDirFor(t);
  const request = [{ id: 1, method: 'tools/list' }];
  for (const [hub, name] of [[false, 'qins_home_router'], [true, 'home_router']]) {
    const reply = await mcp(dataDir, hub, request);
    const tool = reply[1].tools.find(tool => tool.name === name);
    assert.deepEqual(tool.inputSchema, {
      type: 'object', properties: { enable: { type: 'boolean' } }, required: [], additionalProperties: false,
    });
  }
});

test('MCP saves the choice and the market applies it after restart through the normal startup path', { timeout: 30_000 }, async t => {
  const dataDir = dataDirFor(t);
  const start = () => startApp({ dataDir, net: 'test', port: 0, bootstrap: [], log: () => {} });
  let app = await start();
  try {
    assert.equal((await cli(dataDir, 'status')).homeRouter, false);
    const call = (id, name, args) => ({ id, method: 'tools/call', params: { name, arguments: args } });
    const first = await mcp(dataDir, false, [call(1, 'qins_home_router', {})]);
    assert.deepEqual(JSON.parse(first[1].content[0].text), { ok: true, data: expected(false) });
    const saved = await mcp(dataDir, true, [call(1, 'home_router', { enable: true })]);
    assert.deepEqual(JSON.parse(saved[1].content[0].text), { ok: true, data: expected(true) });
    const beforeRestart = await cli(dataDir, 'status');
    assert.equal(beforeRestart.homeRouter, false);
    assert.equal(beforeRestart.homeRouterConfigured, true);
    await app.close();
    app = await start();
    assert.equal((await cli(dataDir, 'status')).homeRouter, true);
    assert.deepEqual(await cli(dataDir, 'home-router', 'off'), expected(false));
    assert.equal((await cli(dataDir, 'status')).homeRouter, true);
  } finally {
    await app.close();
  }
});
