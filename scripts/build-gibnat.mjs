import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';

const [satflowPath, manifestPath] = process.argv.slice(2);
if (process.argv.length !== 4) {
  throw new Error('Usage: node scripts/build-gibnat.mjs <satflow-gibnats.json> <image-manifest.json>');
}

const repo = 'Trac-Systems/gibnat-satflow-assets';
const layers = ['Background', 'Base', 'Jacket', 'Outline', 'Hand', 'Eyes', 'Head', 'Overlay'];
const idPattern = /^[a-f0-9]{64}i\d+$/u;
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

function indexRows(bytes) {
  const rows = new Map();
  for (const row of JSON.parse(bytes)) {
    if (typeof row.id !== 'string' || !idPattern.test(row.id) || rows.has(row.id)) {
      throw new Error(`Invalid or duplicate inscription ID: ${row.id}`);
    }
    rows.set(row.id, row);
  }
  return rows;
}

const satflowBytes = readFileSync(satflowPath);
const manifestBytes = readFileSync(manifestPath);
const satflow = indexRows(satflowBytes);
const manifest = indexRows(manifestBytes);
if (!satflow.size || satflow.size !== manifest.size) throw new Error('Snapshot counts differ or are empty');

// Store each visible layer/value/rarity tuple once. Item traits are indices into this table.
const rarityLevels = [];
const traitValues = [];
const traitCodes = new Map();
const items = {};
let indexedThroughBlock = 0;
for (const id of [...satflow.keys()].sort()) {
  const { meta } = satflow.get(id);
  const row = manifest.get(id);
  const image = `images/${id}.webp`;
  const imageUrl = `https://trac-systems.github.io/gibnat-satflow-assets/${image}`;
  const n = Number(/^GibNat #(\d+)$/u.exec(meta.name)?.[1]);
  if (!row || row.name !== meta.name || !Number.isSafeInteger(n) || row.dmtBlock !== n ||
      !Number.isSafeInteger(row.inscriptionBlock) || row.inscriptionBlock < 1 ||
      row.image !== image || row.imageUrl !== imageUrl || meta.collection_page_img_url !== imageUrl) {
    throw new Error(`Satflow and image manifest disagree for ${id}`);
  }
  indexedThroughBlock = Math.max(indexedThroughBlock, row.inscriptionBlock);

  const attrs = new Map(meta.attributes.map(({ trait_type, value }) => [trait_type, value]));
  const traits = [];
  for (const layer of layers) {
    const value = attrs.get(layer);
    if (value === 'None') continue;
    const rarity = attrs.get(`${layer} Rarity`);
    if (typeof value !== 'string' || !value || typeof rarity !== 'string' || !rarity) {
      throw new Error(`Missing ${layer} metadata for ${id}`);
    }
    const trait = [layer, value, rarity];
    const key = JSON.stringify(trait);
    if (!traitCodes.has(key)) {
      traitCodes.set(key, traitValues.length);
      traitValues.push(trait);
    }
    traits.push(traitCodes.get(key));
  }
  const rarity = attrs.get('Rarity Level');
  const traitCount = attrs.get('Visible Trait Count');
  if (typeof rarity !== 'string' || !rarity || !Number.isSafeInteger(traitCount) || traitCount < 0) {
    throw new Error(`Invalid rarity or visible trait count for ${id}`);
  }
  if (!rarityLevels.includes(rarity)) rarityLevels.push(rarity);
  // Compact row (the AgentHub scanner reads files up to 768 KiB): [number, trait codes, rarity level index, visible traits].
  items[id] = [n, traits, rarityLevels.indexOf(rarity), traitCount];
}

const source = {
  repo,
  successfulMints: manifest.size,
  imageFormat: 'webp',
  satflowSha256: sha256(satflowBytes),
  imageManifestSha256: sha256(manifestBytes),
};
const data = { source, ticker: 'dmt-gibnat', indexedThroughBlock, count: satflow.size, rarityLevels, traitValues, items };
const bytes = Buffer.from(JSON.stringify(data) + '\n');
const directory = new URL('../src/collections/data/', import.meta.url);
mkdirSync(directory, { recursive: true });
writeFileSync(new URL('dmt-gibnat.json', directory), bytes);
console.log(`dmt-gibnat.json: ${bytes.length} bytes, SHA-256 ${sha256(bytes)}`);
