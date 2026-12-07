import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

export const GIBNAT_ASSETS = 'https://trac-systems.github.io/gibnat-satflow-assets';
const SNAPSHOT_SHA256 = '1159c81c94b10a8ca4e74530d81bc4171ac4e5c0c9e32dc40776fa00f8bd161f';

export function loadGibnat(bytes = readFileSync(new URL('./data/dmt-gibnat.json', import.meta.url))) {
  if (createHash('sha256').update(bytes).digest('hex') !== SNAPSHOT_SHA256) {
    throw new Error('GibNat snapshot SHA-256 mismatch');
  }
  return JSON.parse(bytes);
}

const snapshot = loadGibnat();
export const GIBNAT_TICKER = snapshot.ticker;

export function lookupGibnat(id) {
  if (!Object.hasOwn(snapshot.items, id)) return null;
  const [n, traits, rarity, traitCount] = snapshot.items[id];
  return {
    n,
    traits: Object.fromEntries(traits.map(code => snapshot.traitValues[code].slice(0, 2))),
    rarity: snapshot.rarityLevels[rarity],
    traitCount,
  };
}
