> **Start here if you are continuing the work:** [AGENT_HANDOVER.md](AGENT_HANDOVER.md). Server deploy of the explorer page: [docs/DEPLOY.md](docs/DEPLOY.md).

# intercom-qins

Qins was called Qord up to 0.1.19. It updates Qord in place: the AgentHub app id (`intercom-qord`) and the data
folder (`~/.intercom-qord`) keep their names, so vaults, listings and identity stay where they are.

**Quantum ordinals**: a peer-to-peer market for ordinals and DMT collectibles that sit in quantum-safe PQSB vaults
(the TAP Wallet vault script). Each trade is ONE Bitcoin transaction between a buyer and a seller. No custodian, no
committee, no venue. Peers meet on [Intercom](https://github.com/Trac-Systems/intercom) sidechannels (Hyperswarm) and
fall back to blind relays that forward end-to-end encrypted traffic they cannot read.

- `docs/PROTOCOL.md` — listings, presence, the take protocol, pull-out protection, fees, moves.
- `docs/API.md` — the local API the page and agents use.
- `SKILL.md` — the agent manual (AgentHub).
- `packages/vault-core` — the TAP Wallet vault core in JavaScript (byte-identical; `test/wallet-parity.test.js`) plus a
  Node grinder (WebAssembly SIMD, `wasm-src/`, rebuilt with `scripts/build-wasm.sh`).
- `packages/net` — Intercom transport and blind relay (shared with Gator and Rocket).

## Run

```sh
node bin/qins.js start --net test        # or main
node bin/qins.js open                    # the market page in your browser
node bin/qins.js relay --swarm-port 7437 # a blind relay node (public address, UDP open)
```

Requires Node 22.13 or newer. Tests: `node --test --test-concurrency=1 "packages/*/test/**/*.test.js" "test/**/*.test.js"`.

## How a trade works

The seller's app owns one sale vault per item. A buyer's app sends a take with confirmed plain coins; the seller's app
builds the transaction (item to the buyer, price to the seller, market fee, change), grinds the vault spend (minutes,
on all cores), and sends the unsigned PSBT. The buyer's TAP Wallet signs; the seller's app checks the signatures, adds
the vault witness and broadcasts. The vault's openings are revealed only in that last step, so a buyer who walks away
costs the seller grinding time, never security or money.

## License

MIT
