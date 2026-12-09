// Hyperswarm public keys of the blind relays this release uses when two peers cannot connect directly (not secrets).
// The market config (`relays`, owner-signed) replaces this list at runtime; `qins start --blind-relay` adds local ones.
// gitleaks flags 64-hex strings generically.
export const RELAYS = Object.freeze([
  '5676c0ba5771fc831ee49962146d63d3bd31e972f02947073ac1ffc3258db1b6', // gitleaks:allow — qins relay 1 (168.119.195.184 UDP 7437)
  '0b13c5e546be28a15275c33e0040aba90f3084dfcd172be2af36e0c9eff3a77f', // gitleaks:allow — Trac relay 1 (188.40.230.96)
]);
