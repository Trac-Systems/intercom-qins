// TAP Wallet (window.tapprotocol) wrapper. The wallet's content script injects only into top-level pages, so inside
// AgentHub's iframe the market is read-only and offers "Open Market" in a real tab.
import { get, set } from './lib/store.js';
import { b64ToHex, hexToB64, buyerSignOptions } from './lib/psbt.js';

const tp = () => window.tapprotocol;

export async function detect() {
  // The wallet injects at document_start, but give it a moment.
  for (let i = 0; i < 10 && !tp(); i++) await new Promise((r) => setTimeout(r, 100));
  const present = !!tp();
  set({ wallet: { ...get().wallet, present } });
  if (!present) return;
  try {
    const [address] = (await tp().getAccounts()) || [];
    if (address) await afterConnect(address);
  } catch { /* not connected */ }
}

async function afterConnect(address) {
  let publicKey = null, caps = null;
  try { publicKey = await tp().getPublicKey(); } catch { /* older wallet */ }
  try { caps = await tp().getCapabilities?.(); } catch { caps = null; }
  set({ wallet: { present: true, connected: true, address, publicKey, caps } });
}

export async function connect() {
  if (!tp()) throw new Error('TAP Wallet not found');
  const [address] = await tp().requestAccounts();
  await afterConnect(address);
  return address;
}

export function disconnect() {
  set({ wallet: { ...get().wallet, connected: false, address: null, publicKey: null } });
}

export const payer = () => {
  const w = get().wallet;
  return w.connected ? { address: w.address, publicKey: w.publicKey } : null;
};

export const canVaults = () => !!get().wallet.caps?.vault?.list;
export const canVaultSend = () => !!get().wallet.caps?.vault?.send;
export const canVaultReceive = () => !!get().wallet.caps?.vault?.receive;
export const canVaultPay = () => !!get().wallet.caps?.vault?.payCoins;
// One single-use pay coin from the BTC vault (TAP Wallet asks for approval and searches for minutes).
export async function vaultPayCoin(amount) {
  const [coin] = await tp().getVaultPayCoins({ amounts: [amount] });
  return coin;
}

export async function vaults() { return canVaults() ? tp().getVaults() : null; }
export async function vaultSend(vaultId, to) { return tp().vaultSend({ vaultId, to }); }
export async function receiveAddress(kind) {
  if (!canVaultReceive()) return null;
  try { return await tp().getVaultReceiveAddress({ kind }); } catch { return null; }
}

// Sign the buyer inputs of one or more trade PSBTs (base64 from the app). Returns base64 PSBTs in the same order.
export async function signTrades(psbtsB64, payers = []) {
  const p = payer();
  if (!p) throw new Error('Connect TAP Wallet first');
  const hexes = psbtsB64.map(b64ToHex);
  const opts = hexes.map((x, i) => buyerSignOptions(x, payers[i] && payers[i] !== p.address ? { address: payers[i] } : p));
  let out;
  if (hexes.length === 1) out = [await tp().signPsbt(hexes[0], opts[0])];
  else out = await tp().signPsbts(hexes, opts);
  return out.map(hexToB64);
}

// Coins whose inscription the person marked spendable in TAP Wallet ("txid:vout"). qord frees their BTC with
// split_coins only when plain BTC is short; each inscription stays at the person's address. TAP Wallet's coin list
// can take minutes on wallets with many DMT mints, so callers ask only when plain BTC is short, and give up after `ms`.
export async function markedCoins(ms = 20_000) {
  let timer;
  try {
    const late = new Promise((resolve) => { timer = setTimeout(() => resolve(null), ms); });
    const rows = (await Promise.race([tp()?.getBitcoinUtxos?.(), late])) || [];
    return rows.filter((u) => u?.isUserSpendable && u.inscriptions?.length).map((u) => `${u.txid}:${u.vout}`).slice(0, 50);
  } catch { return []; } finally { clearTimeout(timer); }
}

// Coin split before a sweep (API: sweep → split.psbt). Sign every own input and broadcast via the wallet.
export async function signAndPushSplit(psbtB64) {
  const hex = b64ToHex(psbtB64);
  const signed = await tp().signPsbt(hex, { autoFinalized: true });
  return tp().pushPsbt(signed);
}
