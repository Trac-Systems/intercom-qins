import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

export const GIBNAT_ASSETS = 'https://trac-systems.github.io/gibnat-satflow-assets';
const SNAPSHOT_SHA256 = '647d42b6944f7741806d2168502de683651e45d7202cbf25c2fd546481a5a6af';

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
  const { n, traits, rarity, traitCount } = snapshot.items[id];
  return {
    n,
    traits: Object.fromEntries(traits.map(code => snapshot.traitValues[code].slice(0, 2))),
    rarity,
    traitCount,
  };
}
