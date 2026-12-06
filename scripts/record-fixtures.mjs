import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';

const directory = new URL('../test/fixtures/', import.meta.url);
const fixtureFile = new URL('data-mainnet.json', directory);
const ord = 'https://ord-tw.tap-hosting.xyz';
const electrs = 'https://electrs-tw.tap-hosting.xyz';
const mempool = 'https://mempool.space/api';
const reader = 'https://reader.tapscope.io';
const childId = 'b1ef66c2d1a047cbaa6260b74daac43813924378fe08ef8545da4cb79e8fcf00i0';
const parentId = '6fb976ab49dcec017f1e201e84395983204ae1a7c2abf7ced0a85d692e442799i0';
const mintId = '468b606cae06bb16186cf66661cb6338d83e5f8d04c9ac22ef89188332939572i0';
const bitmapId = '965f866bf8623bbf956c1b2aeec1efc1ad162fd428ab7fb89f128a0754ebbc32i0';
const deployId = '4d967af36dcacd7e6199c39bda855d7b1b37268f4c8031fed5403a99ac57fe67i0';
const renderScript = 'b34efa381975afe37f8ea2a5efefe1270f960471f36955aa17fbdb217a62c369i0';
const otherOutpoint = 'a8ea63181c9cde8f9dc001c46cf606f109dfed5450c13a29e8fd43e90f4620c9:0';
const fixture = { examples: { childId, parentId, mintId, bitmapId, deployId }, probes: {}, responses: {} };
const cooledDown = new Set();
let lastRequest = 0;
let requests = 0;

async function get(url, { record = true, accept = 'application/json', select } = {}) {
  const host = new URL(url).hostname;
  if (cooledDown.has(host)) return undefined;
  if (++requests > 48) throw new Error('Fixture recorder request budget exceeded');
  await delay(Math.max(0, 350 - (Date.now() - lastRequest)));
  try {
    lastRequest = Date.now();
    const response = await fetch(url, {
      signal: AbortSignal.timeout(10_000),
      redirect: 'manual',
      headers: { accept },
    });
    if (response.status === 429) cooledDown.add(host);
    const type = response.headers.get('content-type') ?? '';
    fixture.probes[url] = { status: response.status, type };
    console.log(response.status, url, type);
    if (!record || !response.ok) {
      await response.body?.cancel();
      return undefined;
    }
    const body = await response.text();
    const data = type.includes('application/json') ? JSON.parse(body) : body;
    fixture.responses[url] = { type, body: select ? JSON.stringify(select(data)) : body };
    return data;
  } catch (error) {
    fixture.probes[url] = { error: error.cause?.code ?? error.name };
    console.log(fixture.probes[url].error, url);
    return undefined;
  }
}

// Omit witness data from large Esplora JSON responses. The complete raw
// transaction of the DMT-NAT mint is recorded separately for txHex tests.
function withoutWitness(transaction) {
  return {
    ...transaction,
    vin: transaction.vin.map(({ witness, inner_witnessscript_asm, ...input }) => input),
  };
}

function mintRows(data) {
  return { collections: data.collections.filter((row, i) => row.inscription === mintId || i === 0) };
}

async function record() {
  await get(electrs + '/blocks/tip/height');
  await get('https://electrs-tm.tap-hosting.xyz/blocks/tip/height');
  await get(`https://ord-tm.tap-hosting.xyz/inscription/${childId}`);
  await get(mempool + '/blocks/tip/height');
  await get(mempool + '/v1/fees/recommended');
  await get('http://trac.intern.ungueltig.com:55001/blocks/tip/height');
  await get('http://trac.intern.ungueltig.com:55002/blockheight');
  await get('https://mempool.space/testnet/api/v1/fees/recommended');
  await get('http://31.204.118.7:55005/getDeployment/dmt-nat');

  await get(`${reader}/getDeployment/dmt-nat`);
  await get(`${reader}/getDmtMintHolderByBlock/dmt-nat/800000`);
  await get(`${reader}/getTickerMintList/dmt-nat?offset=0&max=2`);
  await get(`${reader}/getBitmap/800000`);
  await get(`${reader}/getDmtMintHolder/${mintId}`);
  await get(`${reader}/getDmtMintHolder/${bitmapId}`);
  await get(`${reader}/getDmtMintHolder/${childId}`);
  await get(`${reader}/getDmtMintHolder/${parentId}`);

  await get(`${ord}/inscription/${childId}`);
  await get(`${ord}/inscription/0`);
  const early = await get(`${ord}/inscription/${parentId}`);
  const mint = await get(`${ord}/inscription/${mintId}`);
  await get(`${ord}/inscription/${bitmapId}`);
  await get(`${ord}/r/metadata/${parentId}`);
  await get(`${ord}/r/metadata/${childId}`);
  await get(`${ord}/r/parents/${childId}`);
  await get(`${ord}/r/children/${parentId}/0`);
  await get(`${ord}/preview/${parentId}`, { record: false, accept: 'text/html' });
  await get(`${ord}/content/${deployId}`, { accept: 'text/plain' });
  await get(`${ord}/content/${bitmapId}`, { accept: 'text/plain' });
  await get(`${ord}/output/${otherOutpoint}`);

  if (mint?.address) {
    await get(`https://api.tapalytics.xyz/address/${mint.address}/collections/dmt-nat`, { select: mintRows });
  }
  await get('https://inscriber.trac.network/v1/inscribe/order/unats/dmt-nat');
  await get(`https://dmt.tapalytics.xyz/render/${renderScript}/${mintId}`, { record: false, accept: 'text/html' });
  await get(`${electrs}/tx/${mintId.split('i')[0]}/hex`);
  if (early?.satpoint) {
    const [txid, vout] = early.satpoint.split(':');
    await get(`${ord}/output/${txid}:${vout}`);
    await get(`${electrs}/tx/${txid}`, { select: withoutWitness });
    await get(`${electrs}/tx/${txid}/status`);
    await get(`${electrs}/tx/${txid}/outspend/${vout}`);
    await get(`${electrs}/address/${early.address}/utxo`);
    await get(`${mempool}/tx/${txid}`, { select: withoutWitness });
    await get(`${mempool}/tx/${txid}/outspend/${vout}`);
  }
}

async function testnetOutput() {
  const base = 'http://trac.intern.ungueltig.com:55001';
  const tip = await get(base + '/blocks/tip/hash');
  if (typeof tip !== 'string' || !/^[0-9a-f]{64}$/.test(tip.trim())) return;
  const txid = await get(`${base}/block/${tip.trim()}/txid/0`);
  if (typeof txid !== 'string' || !/^[0-9a-f]{64}$/.test(txid.trim())) return;
  const id = txid.trim();
  await get(`http://trac.intern.ungueltig.com:55002/output/${id}:0`);
  await get(`https://mempool.space/testnet/api/tx/${id}`, { select: withoutWitness });
  await get(`https://mempool.space/testnet/api/tx/${id}/outspend/0`);
}

if (process.argv[2] === 'testnet-output') {
  Object.assign(fixture, JSON.parse(await readFile(fixtureFile, 'utf8')));
  await testnetOutput();
} else {
  await record();
  await testnetOutput();
}
await mkdir(directory, { recursive: true });
await writeFile(fixtureFile, JSON.stringify(fixture, null, 2) + '\n');
console.log(`${requests} live requests`);
