import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EventEmitter } from 'node:events';
import { serve } from '../src/server.js';
import { client } from '../src/client.js';
import { request } from 'node:http';
const rawStatus = (port, host) => new Promise((ok, fail) => request({ host: '127.0.0.1', port, path: '/api/v1/status', headers: { host } }, r => { r.resume(); ok(r.statusCode); }).on('error', fail).end());

function fakeMarket() {
  const m = new EventEmitter();
  Object.assign(m, { log: () => {}, version: '0.1.0', approvals: new Map(), watchesList: [],
    status: () => ({ running: true, net: 'test', peers: 0 }),
    vaults: { create: () => ({ vaultId: 'v1', address: 'tb1qexample' }), row: () => ({}), rows: () => [] }, changed: () => {} });
  return m;
}

test('ticket login, session cookie, agent token, owner-only tools, host and origin checks', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'qord-srv-'));
  let http;
  try {
    http = await serve(fakeMarket(), { port: 0, dataDir, stop: () => {} });
    const base = 'http://127.0.0.1:' + http.port;
    const pageHeaders = await fetch(base, { method: 'HEAD' });
    assert.equal(pageHeaders.status, 200);
    const csp = pageHeaders.headers.get('content-security-policy').split('; ');
    assert.ok(csp.find(rule => rule.startsWith('img-src ')).includes('https://trac-systems.github.io/gibnat-satflow-assets/'));
    assert.ok(csp.find(rule => rule.startsWith('frame-src ')).includes('https://dmt.tapalytics.xyz'));
    assert.ok(csp.includes("script-src 'self'"));
    // Agent token through the client (with the server's proof).
    const agent = client(dataDir);
    assert.equal((await agent('GET', 'status')).running, true);
    assert.equal((await agent('POST', 'tools/move_in_address', {})).vaultId, 'v1');
    await assert.rejects(agent('POST', 'tools/approve', { id: 'x' }), /Unknown tool/);
    // Ticket -> session -> page tools.
    const { url } = await client(dataDir, { kind: 'owner' })('POST', 'ticket', {});
    const ticket = url.split('#ticket=')[1];
    const s = await fetch(base + '/api/v1/session', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ticket }) });
    assert.equal(s.status, 200);
    const cookie = s.headers.get('set-cookie').split(';')[0];
    const again = await fetch(base + '/api/v1/session', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ticket }) });
    assert.equal(again.status, 401, 'tickets are single use');
    const page = await fetch(base + '/api/v1/tools/approvals', { method: 'POST', headers: { 'content-type': 'application/json', cookie }, body: '{}' });
    assert.equal((await page.json()).ok, true);
    const t2 = await fetch(base + '/api/v1/ticket', { method: 'POST', headers: { 'content-type': 'application/json', cookie }, body: '{}' });
    assert.ok((await t2.json()).data.url.includes('#ticket='), 'a page session can open the market in a new tab');
    // Refusals.
    assert.equal((await fetch(base + '/api/v1/status')).status, 401);
    assert.equal(await rawStatus(http.port, 'evil.example:' + http.port), 421);
    assert.equal((await fetch(base + '/api/v1/tools/status', { method: 'POST', headers: { 'content-type': 'application/json', cookie, origin: 'http://evil.example' }, body: '{}' })).status, 403);
  } finally {
    await http?.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});
