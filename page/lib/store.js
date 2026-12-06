// Tiny global store: state object + subscribe(keys). set({…}) notifies listeners of changed keys.
const state = {
  status: null, live: false,
  wallet: { present: false, connected: false, address: null, publicKey: null, caps: null },
  inFrame: false,
  cart: [], // Listing[]
  trades: [], // Trade[]
};
const subs = new Set();

export const get = () => state;

export function set(patch) {
  Object.assign(state, patch);
  const keys = Object.keys(patch);
  for (const s of subs) if (!s.keys || s.keys.some((k) => keys.includes(k))) s.fn(state, keys);
}

export function on(keys, fn) {
  const s = { keys, fn };
  subs.add(s);
  return () => subs.delete(s);
}

// Cart
export const inCart = (id) => state.cart.some((l) => l.id === id);
export function toggleCart(l) {
  set({ cart: inCart(l.id) ? state.cart.filter((x) => x.id !== l.id) : [...state.cart, l] });
}
export function setCart(list) { set({ cart: list }); }
