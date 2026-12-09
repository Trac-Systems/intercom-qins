# intercom-qins protocol v1

Qins was called Qord up to 0.1.19. The protocol is unchanged: channel names and the listing proof domain keep the
`qord/` prefix, so Qins and Qord 0.1.x peers share one order book and every existing listing stays valid.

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
| BTC vaults (same files, purpose `payout` or `fuel`) | A fresh one receives each sale's payout unless the seller names a fresh TAP Wallet vault address; `fuel` vaults hold BTC for fees. |
| Fee coins (`keys/fee-coins.json`, P2WPKH, one random key per coin) | Pay the network fee of a move when the item carries no fee reserve. Each key receives one coin and spends it once. |

Nothing an app holds sits behind an exposed public key: vaults are quantum-safe, and a fee coin shows only its key hash
until the one move that spends it (the same mempool window a vault spend has).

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
 "keep":546,"address":"bc1q…(P2WSH of the sale vault)","price":125000,"payout":"bc1…",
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
- `keep`: the item's own sats, the first `keep` sats of the coin (at least 330, the usual ordinal postage, and past the
  last inscription's offset). The trade's item output (`keep` + the buyer's reserve) must be standard for the buyer's `to`
  address (546 for legacy addresses).
  The coin's sats beyond `keep` are the seller's fee reserve and go back to the seller in a sale.
- `payout` is a fresh address for every listing (an address that never received anything).
- A buyer's app shows a listing only after checking on chain (cached): the outpoint is unspent, pays `address` with
  `value`, carries exactly `items` (ord API), and every item sits at an offset below `keep`. Price and payout come from the newest `seq` signed by the identity
  that first listed the outpoint with a valid `lockSig`.

### `hb` (every 60 s)

`{"t":"hb","v":1,"net":"main","ids":["…"],"busy":["…"],"queue":2,"ts":…}`. A listing whose seller sent no `hb` naming it for
180 s is shown as offline and cannot be bought. `busy` lists listings being bought right now (a trade or a reservation, see
Hold): they show as "being bought" and nobody else can start buying them. A seller sends a `hb` at once whenever `busy`
changes, not only every minute. `queue` = grinds waiting.

When a new peer connects, an app re-sends its `list` messages, a `hb` and the signed config it holds (at most once per
2 minutes), so a freshly started app sees the market within seconds instead of at the next 15-minute announce.

### `delist` and `sold`

`{"t":"delist","v":1,"net":"main","ids":["…"],"ts":…}` and
`{"t":"sold","v":1,"net":"main","id":"…","txid":"…","price":125000,"ts":…}`. Sold counts in volume and sales only after the
app has seen the transaction on chain spending the outpoint and paying `price + value - keep` to `payout` (checked lazily, rate
limited). Sellers repeat their last 50 `sold` messages in the 15-minute announce so new peers learn history.

## Market config (`qord/v1/ctl`, owner-signed)

```json
{"t":"config","v":1,"seq":3,"feeBps":150,"feeAddress":{"main":"bc1p3wvz62nlrtmh44duqrw8spl7dhgpffdvza45zz0fjng3nyagx2lst5m9w9","test":"tb1…"},
 "feeXpub":{"main":"zpub…","test":null},
 "curated":[{"slug":"…","name":"…","parents":["<inscription id>"],"ids":[],"image":"<inscription id>"}],
 "relays":["<hyperswarm key hex>"],
 "collectionSources":[{"slug":"dmt-gibnat","name":"GibNat","kind":"dmt","ticker":"dmt-gibnat",
   "items":"https://trac-systems.github.io/gibnat-satflow-assets/satflow-gibnats.json","icon":"https://…/icon.jpg"}],"ts":…}
```

The newest `seq` wins and is stored. Releases ship a default config with the same fields; the fee can change without a
release. Fee = floor(price × feeBps / 10000) sats, paid by the buyer on top of the price; the fee output exists only
when the fee is at least 546 sats.

Fee address: with `feeXpub[net]` (a BIP84 account key, xpub/zpub or tpub/vpub) the fee goes to the P2WPKH address
`m/0/<day>` under it, day = UTC days since 2026-12-01; a seller accepts the previous, current and next day's address.
Without it, `feeAddress[net]`.

### Collections are outside assets

qins never ships collection data. Each collection publishes its own metadata in the common ordinals format
(`[{id, meta: {name, attributes: [{trait_type, value}], image | collection_page_img_url}}]`), and `collectionSources`
in the signed config says where (https on `*.github.io` or `raw.githubusercontent.com`; GibNat is the built-in default).
Apps read every source at runtime, cache it, refresh it every 6 hours with its ETag and keep the last copy when a source
is unreachable. New or changed collections therefore never need a qins release. A DMT source applies only to verified
mints of its ticker (TAP reader mint holder and matching deployment, as for every DMT ticker); an ordinals source
groups the listed inscription ids into one collection. Items get the published name, traits (per-trait rarity labels
hidden), image (renderer or inscription as fallback) and a rarity rank from the traits: statistical rarity, the
sum of items / items with that value over the item's traits (per-trait rarity labels and trait counts excluded); rank
1 = rarest, equal scores (compared as exact fractions) share a rank, a collection without traits has no rank. HTML or SVG art that reads sats
(`/r/sat/`) previews from an ord with a sat index (UniSat's), as in TAP Wallet.

Collections defined by a rule need no list. **Bitmap**: a `text/plain` inscription whose whole content is
`<block>.bitmap` (digits, no leading zero), not cursed, naming a block no later than the one it was inscribed in, and the
first such inscription of that block number. The first-is-first part needs an index of every inscription; the TAP
indexer keeps it (DMT builds on bitmaps), so an item counts as Bitmap only when the TAP reader's
`/getBitmapByInscription/<id>` names this inscription for this block. A later copy of a bitmap's text is no Bitmap.
**<10k / <100k**: inscription numbers 0–9,999 and 10,000–99,999 (cursed, negative numbers are not included), for items no
other collection claims. Every collection, ordinals or DMT, shows in one ranking.

## Trade (sealed messages on `qord/v1/t/<recipient>`)

Every trade message is `{"t":"sealed","to":"<recipient identity>","box":"<base64url crypto_box_seal of JSON>"}` inside the
signed envelope of the sender. The plaintext always carries `tid` (16 random bytes, hex) and `from`, which must equal
the envelope's signer.

1. **take** (buyer → seller)
   `{"t":"take","tid","from","listing":"<id>","price","feeBps","feeAddress","feerate":<sat/vB>,"coins":[{"txid","vout","value","script":"<scriptPubKey hex>"}],"to":"<receive address>","change":"<address>","reserve":<sats>,"exp":<ms>}`.
   Coins must be confirmed, unspent, without inscriptions or runes, and cover price + fee + reserve + network fee.
   `reserve` (0 to 1,000,000; the app's default is 15,000) is added to the item's coin so it can pay its later moves. Allowed coin
   types: P2TR, P2WPKH, P2SH-P2WPKH. `to` is where the item goes (the buyer's TAP Wallet vault or the buyer app's own
   sale vault).
2. **busy** / **refuse** (seller → buyer) `{"t":"busy","tid","queue":n,"eta":s}` keeps the buyer waiting;
   `{"t":"refuse","tid","code":"sold|delisted|price_changed|bad_coins|rate_limited|expired|offline","message"}` ends the take.
3. The seller builds the transaction: version 2; input 0 = the sale-vault coin (sequence and locktime ground), inputs
   1..n = the buyer's coins in the given order with sequence `0xfffffffd`; outputs in this order: item to `to` (value =
   `keep + reserve`), price plus the coin's sats beyond `keep` to `payout`, fee to the configured fee address (when ≥ 546), change to `change` (when ≥ 546,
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
double-spent, the seller app moves the item to a fresh sale vault (re-vault, see Moves) and relists it.

## Hold (reservation while the payment confirms)

A buy paid with a fresh coin (a TAP Wallet vault pay coin, or BTC freed from marked inscriptions) waits about one block
for that coin to confirm. So that nobody else buys the item meanwhile, the buyer's app reserves it at once:

1. **hold** (buyer → seller) `{"t":"hold","tid","from","listing":"<id>","price","coin":{"txid","vout","value"}}`, the same
   `tid` the later take uses. Repeated every 5 minutes while waiting (a seller restart forgets holds).
2. The seller accepts when the listing is its own and listed at `price`, nobody else trades or holds it, the buyer holds
   no other listing of this seller, no other hold uses the same coin, and the coin exists **unconfirmed** in the mempool,
   unspent, worth at least price + market fee. An already confirmed coin cannot reserve (the buyer takes at once
   instead), so one idle coin cannot block listings. Reply **held** `{"t":"held","tid","until":<ms>}` or `refuse`
   (`busy`, `bad_coins`, `price_changed`, `delisted`, `rate_limited`).
3. The listing is in `busy` until the hold ends: the buyer's take (same identity) turns it into the trade; a `cancel`
   with its `tid` ends it; the seller re-checks the coin every minute and ends it when the coin is spent elsewhere or
   5 minutes after the coin confirmed without a take, and at the latest 45 minutes after the first hold. A hold that runs
   out that way counts as an abandoned take of that buyer (see Limits); a cancel does not (it frees the listing early). Ending a hold sends a `hb` at once, so the
   listing is for sale again within seconds.

Griefing costs the griefer a new transaction (fee) per reservation and capital worth the price, and a reservation lasts
about one block.

## Limits

- One buyer at a time per listing: while a listing is in a trade or held, every other take or hold is refused with
  `busy` (no queue).
- Per buyer identity: at most 3 takes waiting per seller, at most 1 per listing, at most 1 hold per seller, and at most
  6 takes or holds a buyer abandoned (no signature after a `psbt`, a hold that ran out without a take; cancels do not
  count) in 24 h before that one seller refuses that buyer (`rate_limited`). The count lives in the seller app's memory.
- Takes expire after 15 min (`exp`).

## Moves

- Move in: the user sends an item from TAP Wallet (vault or not) to a fresh sale-vault address of the app. The app
  sees the coin on chain (one sale vault per coin; a second coin to the same address is reported and kept apart).
- Move out: the app grinds a spend of the vault: the item to the target address (default: a fresh TAP Wallet
  collectible-vault address). The fee comes from the coin's own reserve when it is enough: one input, one output
  (`coin - fee`, at least `keep`). Otherwise from one fee coin (input 1, sequence `0xfffffffd`): the item output gets the
  coin plus a top-up to the reserve target, the fee coin's rest goes to a NEW fee coin. A payout or fuel vault moves the
  same way with `keep` = 0.
- Fee coins: one spend of a BTC vault (fuel first, then payouts) makes 3 fee coins (each: a move at twice the fast
  fee rate + the reserve target) and a successor fuel vault with the rest. Made when a move needs one, and kept at two
  ready while a funded fuel vault exists. Without any BTC vault the move is refused with `fuel_needed` and a fuel vault
  address.
- Re-vault: like move out with a new sale vault of the same app as target.
