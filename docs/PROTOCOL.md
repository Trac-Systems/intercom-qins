# intercom-qord protocol v1

Peer-to-peer trading of ordinals and DMT collectibles that sit in quantum-safe PQSB vaults (the TAP Wallet vault
script, `packages/vault-core`). Every trade is ONE Bitcoin transaction between a buyer and a seller. There is no
custodian, committee or venue. Peers find each other over Intercom sidechannels (Hyperswarm) and fall back to blind
relays that forward end-to-end encrypted traffic they cannot read.

## Why the seller must be online

A vault input is spent with openings bound to the BIP 143 digests (type ALL) of the exact transaction, found by grinding
the transaction's locktime and the vault input's sequence (`search.js`). Nothing can be signed before the buyer's coins
are known, so listings carry no signatures, and two vault inputs never share a transaction (a joint search would need
about 2^64 tries). The seller's app grinds when a buyer asks; that is why it runs in the background (AgentHub).

## Keys of an app

| Key | Use |
|---|---|
| Identity (Intercom peer key, ed25519, `keys/peer.json`) | Signs every sidechannel envelope; its curve25519 form receives sealed trade messages. |
| Swarm key (`keys/swarm.json`) | Hyperswarm/HyperDHT only. |
| Sale vaults (`vaults/<id>.json`, PinLock level 80, one per item) | Hold the items for sale; spent once. |
| Gas key (`keys/gas.json`, P2WPKH) | Pays network fees of moves (move-out, re-vault). Holds only small amounts. |

## Channels

| Channel | Who writes | Max bytes | PoW | Content |
|---|---|---|---|---|
| `qord/v1/ctl` | owner root key only | 65536 | 0 | `config` (signed market config) |
| `qord/v1/book/main`, `qord/v1/book/test` | anyone | 8192 | 10 | `list`, `hb`, `delist`, `sold` |
| `qord/v1/t/<identity hex>` | anyone | 65536 | 8 | sealed trade messages for that identity |

An app joins `ctl`, the book of its network and its own `t/<identity>` channel. A buyer joins the seller's `t/` channel
for the duration of a take and leaves it after.

## Book messages (signed envelope `message` objects)

### `list` (on listing, then every 15 min while listed)

```json
{"t":"list","v":1,"net":"main","id":"<sha256 hex of 'txid:vout'>","outpoint":"txid:vout","value":10000,
 "address":"bc1q…(P2WSH of the sale vault)","price":125000,"payout":"bc1…",
 "items":[{"id":"<inscription id>","n":123456}],"collection":"<slug or null>",
 "proof":{"mid":"<64 hex>","len":1920,"tail":"<hex>"},"lockSig":"<DER hex>","ts":1765000000000,"seq":7}
```

- `proof` shows that the vault script ends in `push(pub) OP_CHECKSIG`: `mid` is the SHA-256 state after the first
  `len` bytes of the witness script (`len` a multiple of 64), `tail` the rest of the script. sha256 from `mid` over
  `tail` (with the padding of a `len + tail.length` byte message) must equal the address's witness program, and the
  tail must end with `21 <33-byte pub> ac`. Forging this needs a SHA-256 preimage.
- `lockSig` is ECDSA (low s, DER, no hash type byte) by that pub over sha256(`"qord/list/v1\n"` + canonical JSON of the
  message without `lockSig`). It proves the announcer holds the vault's ordinary key, so nobody can relist someone
  else's vault. Canonical JSON = keys sorted, no spaces.
- A buyer's app shows a listing only after checking on chain (cached): the outpoint is unspent, pays `address` with
  `value`, and carries exactly `items` (ord API). Price and payout come from the newest `seq` signed by the identity
  that first listed the outpoint with a valid `lockSig`.

### `hb` (every 60 s)

`{"t":"hb","v":1,"net":"main","ids":["…"],"busy":["…"],"queue":2,"ts":…}`. A listing whose seller sent no `hb` naming it for
180 s is shown as offline and cannot be bought. `busy` lists listings in a trade right now; `queue` = grinds waiting.

### `delist` and `sold`

`{"t":"delist","v":1,"net":"main","ids":["…"],"ts":…}` and
`{"t":"sold","v":1,"net":"main","id":"…","txid":"…","price":125000,"ts":…}`. Sold counts in volume and sales only after the
app has seen the transaction on chain spending the outpoint and paying `price` to `payout` (checked lazily, rate
limited). Sellers repeat their last 50 `sold` messages in the 15-minute announce so new peers learn history.

## Market config (`qord/v1/ctl`, owner-signed)

```json
{"t":"config","v":1,"seq":3,"feeBps":150,"feeAddress":{"main":"bc1p3wvz62nlrtmh44duqrw8spl7dhgpffdvza45zz0fjng3nyagx2lst5m9w9","test":"tb1…"},
 "curated":[{"slug":"…","name":"…","parents":["<inscription id>"],"ids":[],"image":"<inscription id>"}],
 "relays":["<hyperswarm key hex>"],"ts":…}
```

The newest `seq` wins and is stored. Releases ship a default config with the same fields; the fee can change without a
release. Fee = floor(price × feeBps / 10000) sats, paid by the buyer on top of the price; the fee output exists only
when the fee is at least 546 sats.

## Trade (sealed messages on `qord/v1/t/<recipient>`)

Every trade message is `{"t":"sealed","to":"<recipient identity>","box":"<base64url crypto_box_seal of JSON>"}` inside the
signed envelope of the sender. The plaintext always carries `tid` (16 random bytes, hex) and `from`, which must equal
the envelope's signer.

1. **take** (buyer → seller)
   `{"t":"take","tid","from","listing":"<id>","price","feeBps","feeAddress","feerate":<sat/vB>,"coins":[{"txid","vout","value","script":"<scriptPubKey hex>"}],"to":"<receive address>","change":"<address>","exp":<ms>}`.
   Coins must be confirmed, unspent, without inscriptions or runes, and cover price + fee + network fee. Allowed coin
   types: P2TR, P2WPKH, P2SH-P2WPKH. `to` is where the item goes (the buyer's TAP Wallet vault or the buyer app's own
   sale vault).
2. **busy** / **refuse** (seller → buyer) `{"t":"busy","tid","queue":n,"eta":s}` keeps the buyer waiting;
   `{"t":"refuse","tid","code":"sold|delisted|price_changed|bad_coins|rate_limited|expired|offline","message"}` ends the take.
3. The seller builds the transaction: version 2; input 0 = the sale-vault coin (sequence and locktime ground), inputs
   1..n = the buyer's coins in the given order with sequence `0xfffffffd`; outputs in this order: item to `to` (value =
   vault coin value), price to `payout`, fee to the configured fee address (when ≥ 546), change to `change` (when ≥ 546,
   otherwise added to the network fee). Network fee = feerate × estimated vsize (vault witness at its longest,
   `witnessWeight()`, plus each buyer input's witness at its longest).
   The seller app grinds (minutes), sends **grinding** `{"t":"grinding","tid","eta":s}` when it starts and then
   **psbt** `{"t":"psbt","tid","psbt":"<base64>","exp":<ms>}`: every input has `witnessUtxo`, the vault input has no
   witness, the buyer inputs are unsigned.
4. The buyer's app checks the PSBT against its take (outputs, amounts, fee, change, no other inputs, the item still on
   input 0 per two sources) and asks TAP Wallet to sign inputs 1..n (`signPsbt`/`signPsbts`, sighash ALL/DEFAULT). It
   sends **signed** `{"t":"signed","tid","psbt":"<base64>"}` with the buyer inputs finalized.
5. The seller app verifies every buyer signature locally, re-checks that the buyer coins are unspent, adds the vault
   witness and broadcasts at once (electrs-tw first, mempool.space second). It sends **done** `{"t":"done","tid","txid"}`
   and announces `sold`. Openings are revealed only in this step.

The seller never reveals vault openings before it holds valid buyer signatures over the final transaction. Until step
4 the buyer can walk away at no cost to either side except the seller's grinding time (rate limited per buyer and
listing). After step 5 a buyer can only pull out by double-spending a coin in the seconds before the transaction
propagates, outbidding its whole fee (BIP 125). If the transaction does not confirm because a buyer coin was
double-spent, the seller app moves the item to a fresh sale vault (re-vault, paid from gas) and relists it.

## Limits

- One take at a time per listing; others get `busy` with their queue position or `refuse`.
- Per buyer identity: at most 3 takes waiting per seller, at most 1 per listing, and at most 6 takes a buyer abandoned
  after a `psbt` in 24 h before that seller refuses the buyer (`rate_limited`).
- Takes expire after 15 min (`exp`).

## Moves

- Move in: the user sends an item from TAP Wallet (vault or not) to a fresh sale-vault address of the app. The app
  sees the coin on chain (one sale vault per coin; a second coin to the same address is reported and kept apart).
- Move out: the app grinds a spend of the sale vault: item to the target address (default: a fresh TAP Wallet
  collectible-vault address), network fee from the gas coin (input 1, P2WPKH, signed by the gas key, change back to gas).
- Re-vault: like move out with a new sale vault of the same app as target.
