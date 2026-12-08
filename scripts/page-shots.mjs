#!/usr/bin/env node
// Screenshots of the market page in mock mode (dark + light, 1440×900 + 390×844) with Playwright's
// chrome-headless-shell. Reports console errors. Hard timeout. Usage:
//   nice -n 10 node scripts/page-shots.mjs [outDir] [only-substring]
// PLAYWRIGHT_DIR may point at a node_modules/playwright install (none is added to this repo).
import { spawn } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HARD = setTimeout(() => { console.error('page-shots: hard timeout'); cleanup(); process.exit(2); }, 420_000);
const here = dirname(fileURLToPath(import.meta.url));
const out = process.argv[2] || join(here, '..', '.data', 'shots');
const only = process.argv[3] || '';
mkdirSync(out, { recursive: true });
const pwDir = process.env.PLAYWRIGHT_DIR || '/Applications/MAMP/htdocs/dmw-wt-gc1r/node_modules/playwright';
const { chromium } = await import(pathToFileURL(join(pwDir, 'index.mjs')).href);

const port = 8790 + Math.floor(Math.random() * 100);
const server = spawn(process.execPath, [join(here, 'page-dev.mjs'), String(port)], { stdio: ['ignore', 'pipe', 'inherit'] });
await new Promise((r) => server.stdout.once('data', r));
let browser;
function cleanup() { try { browser?.close(); } catch { /* */ } try { server.kill(); } catch { /* */ } }
process.on('exit', cleanup);

const base = `http://127.0.0.1:${port}/`;
const errors = [];
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

const scenarios = [
  ['explore', '?mock=1#/ordinals', async () => {}],
  ['explore-dmt', '?mock=1#/dmt', async () => {}],
  ['collection', '?mock=1&connected=1#/c/lattice-lynx', async (p, phone) => {
    await p.waitForSelector('.icard');
    await p.$eval('.range', (el) => { el.value = 4; el.dispatchEvent(new Event('input', { bubbles: true })); });
    if (!phone) await p.hover('.icard:nth-child(2)');
  }],
  ['collection-filters', '?mock=1#/c/lattice-lynx', async (p, phone) => {
    await p.waitForSelector('.icard');
    if (phone) await p.click('.filter-btn');
    await p.click('.fval >> nth=0');
    await wait(500);
    if (phone) { await p.evaluate(() => document.body.classList.add('rail-open')); await p.click('.fval >> nth=2'); }
  }],
  ['collection-list', '?mock=1#/c/dmt-rings', async (p, phone) => {
    await p.waitForSelector('.icard');
    if (phone) { await p.evaluate(() => document.querySelector('.seg.icons button:nth-child(2)').click()); }
    else await p.click('.seg.icons button:nth-child(2)');
  }],
  ['collection-activity', '?mock=1#/c/hash-moths?tab=activity', async (p) => { await p.waitForSelector('.act-row'); }],
  ['collection-analytics', '?mock=1#/c/hash-moths?tab=analytics', async (p) => {
    await p.waitForSelector('.chart');
    const b = await p.$('.chart-box');
    const bb = await b.boundingBox();
    await p.mouse.move(bb.x + bb.width * 0.6, bb.y + bb.height / 2);
  }],
  ['dmtitem', '?mock=1&connected=1#/c/dmt-rings', async (p) => { await p.waitForSelector('.icard'); await p.click('.icard >> nth=1'); await p.waitForSelector('.itemview'); await wait(300); }],
  ['item', '?mock=1&connected=1#/c/ember-owls', async (p) => { await p.waitForSelector('.icard'); await p.click('.icard >> nth=1'); await p.waitForSelector('.itemview'); await wait(300); }],
  ['cart', '?mock=1&connected=1#/c/lattice-lynx', async (p) => {
    await p.waitForSelector('.icard');
    await p.$eval('.range', (el) => { el.value = 5; el.dispatchEvent(new Event('input', { bubbles: true })); });
    await p.click('.sweep .btn.pri');
    await p.waitForSelector('.drawer .crow');
    await wait(700);
  }],
  ['buy-progress', '?mock=1&connected=1&grind=14#/c/lattice-lynx', async (p) => {
    await p.waitForSelector('.icard');
    await p.$eval('.range', (el) => { el.value = 5; el.dispatchEvent(new Event('input', { bubbles: true })); });
    await p.click('.sweep .btn.pri');
    await p.waitForSelector('.drawer .crow');
    await wait(600);
    await p.click('.drawer .ov-foot .btn.pri');
    await p.waitForSelector('.trade');
    await wait(9000);
  }],
  ['trades-button', '?mock=1&connected=1&grind=60#/c/lattice-lynx', async (p) => {
    await p.waitForSelector('.icard');
    await p.$eval('.range', (el) => { el.value = 2; el.dispatchEvent(new Event('input', { bubbles: true })); });
    await p.click('.sweep .btn.pri');
    await p.waitForSelector('.drawer .crow');
    await wait(600);
    await p.click('.drawer .ov-foot .btn.pri');
    await p.waitForSelector('.trade');
    await wait(800);
    await p.keyboard.press('Escape');
    await wait(800);
  }],
  ['buy-signed', '?mock=1&connected=1&grind=4#/c/sat-golems', async (p) => {
    await p.waitForSelector('.icard');
    await p.click('.icard .buy >> nth=0');
    await p.waitForSelector('.modal .ov-foot .btn.pri:not([disabled])');
    await p.screenshot({ path: p._shotPath.replace('buy-signed', 'buy-confirm') });
    await p.click('.modal .ov-foot .btn.pri');
    await p.waitForSelector('.trade.s-broadcast, .trade.s-confirmed', { timeout: 30000 });
    await wait(400);
  }],
  ['me', '?mock=1&connected=1#/me', async (p) => { await p.waitForSelector('.mcard'); await wait(400); }],
  ['me-list', '?mock=1&connected=1#/me', async (p) => {
    await p.waitForSelector('.mcard .btn.pri');
    await p.click('.msec:nth-of-type(4) .btn.pri, .msec .btn:has-text("List") >> nth=0');
    await p.waitForSelector('.amount');
    await p.fill('.amount', '0.008');
    await p.dispatchEvent('.amount', 'input');
    await wait(500);
  }],
  ['me-nowallet', '?mock=1&nowallet=1#/me', async (p) => { await p.waitForSelector('.mcard'); }],
  ['activity', '?mock=1#/activity', async (p) => { await p.waitForSelector('.act-row'); }],
  ['frame', '?mock=1&frame=1#/c/hash-moths', async (p) => { await p.waitForSelector('.icard'); }],
  ['settings', '?mock=1&connected=1#/ordinals', async (p) => { await wait(400); await p.evaluate(() => import('./app.js').then((m) => m.openSettings())); await p.waitForSelector('.drawer'); await wait(300); }],
  ['search', '?mock=1#/ordinals', async (p) => { await wait(300); await p.keyboard.press('Meta+k'); await p.waitForSelector('.sr-input'); await wait(150); await p.fill('.sr-input', 'mo'); await wait(700); }],
];

browser = await chromium.launch({ headless: true, args: ['--no-first-run'] });
const variants = [];
for (const scheme of ['dark', 'light']) for (const [vw, vh, tag] of [[1440, 900, 'desktop'], [390, 844, 'phone']]) variants.push({ scheme, vw, vh, tag });

for (const v of variants) {
  const ctx = await browser.newContext({ viewport: { width: v.vw, height: v.vh }, colorScheme: v.scheme, deviceScaleFactor: v.tag === 'phone' ? 2 : 1, hasTouch: v.tag === 'phone', isMobile: v.tag === 'phone' });
  // never reach the network in mock mode
  await ctx.route(/^https?:\/\/(?!127\.0\.0\.1)/, (r) => { errors.push(`blocked external request ${r.request().url()}`); r.abort(); });
  for (const [name, path, act] of scenarios) {
    if (only && !name.includes(only)) continue;
    const p = await ctx.newPage();
    const file = join(out, `ui-${name}-${v.tag}-${v.scheme}.png`);
    p._shotPath = file;
    p.on('console', (m) => { if (m.type() === 'error') errors.push(`${name} ${v.tag}/${v.scheme}: ${m.text()}`); });
    p.on('pageerror', (e) => errors.push(`${name} ${v.tag}/${v.scheme}: ${e.message}`));
    try {
      await p.goto(base + path, { waitUntil: 'load', timeout: 15000 });
      await p.waitForSelector('html.ready', { timeout: 10000 });
      await wait(500);
      await act(p, v.tag === 'phone');
      if (v.tag === 'phone') await p.mouse.move(0, 0);
      await wait(250);
      const over = await p.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
      if (over > 0) errors.push(`${name} ${v.tag}/${v.scheme}: horizontal overflow ${over}px`);
      await p.screenshot({ path: file });
      console.log('shot', file);
    } catch (e) {
      errors.push(`${name} ${v.tag}/${v.scheme}: ${e.message.split('\n')[0]}`);
      try { await p.screenshot({ path: file.replace('.png', '-FAIL.png') }); } catch { /* */ }
    }
    await p.close();
  }
  await ctx.close();
}
await browser.close();
server.kill();
clearTimeout(HARD);
console.log(errors.length ? `ERRORS (${errors.length}):\n` + errors.join('\n') : 'no console errors');
process.exit(errors.length ? 1 : 0);
