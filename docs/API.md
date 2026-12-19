# Local API (v1)

The app listens on 127.0.0.1 only. The page (opened with a one-time ticket, `qins open`) and agents (MCP) call the
same tools: `POST /api/v1/tools/<name>` with a JSON object (a page session can mint a ticket for a new tab with `POST /api/v1/ticket` → `{url}`); the answer is `{"ok":true,"data":…}` or
`{"ok":false,"error":{"code","message"}}`. `GET /api/v1/status` returns the status tool's data. `GET /api/v1/events`
is a server-sent event stream: `change` events carry `{"areas":["book","trades","vaults","config","status"],"revision"}`.

Amounts are integers in sats. Times are ms since epoch. `net` is `main` or `test` (the app runs on one network).

## Read

| Tool | Args | Data |
|---|---|---|
| `status` | – | `{running, version, net, identity, peers, homeRouter, homeRouterConfigured, relay:{direct,relayed}, selling:{online, listed, busy, queue}, funds:{vaults:[{vaultId, address, purpose:"payout"\|"fuel", value, confirmed, state}], sats, feeCoins:{count, sats}, reserve}, config:{feeBps, feeAddress, feeXpub:boolean, seq}, usd:{btc, ts}\|null}` (`feeAddress` = today's fee address; `usd.btc`: BTC/USD, the median of mempool.space, Coinbase, Kraken and Bitstamp, refreshed every minute, mainnet only) |
| `collections` | `{kind?:"ordinals"\|"dmt" (default: all collections together), sort:"volume"\|"floor"\|"sales"\|"listed"\|"change", window:"24h"\|"7d"\|"30d", q?, limit?, cursor?}` | `{rows:[Collection], nextCursor}` |
| `collection` | `{slug, sort:"price"\|"recent"\|"number"\|"rarity", min?, max?, attrs?:{name:value\|[values]}, online?:boolean, limit?, cursor?}` | `{collection:Collection, total, listings:[Listing], attrs:[{name, values:[{value,count}]}], nextCursor}` (`total`: all matching listings) |
| `activity` | `{slug?, kind?:"sale"\|"list"\|"delist", limit?, cursor?}` | `{rows:[{kind, listing, price, txid?, ts}], nextCursor}` |
| `item` | `{id}` (listing id or inscription id) | `{item:Item, listing:Listing\|null, history:[{kind, price, txid, ts}]}` |
| `search` | `{q}` | `{collections:[Collection], items:[Listing]}` (q = name, slug, inscription id or number) |
| `my_items` | – | `{ready:[Holding], listed:[Holding], moving:[Holding], incoming:[Holding]}` (incoming = items sent in that wait for one confirmation; empty move-in addresses are not listed; the app's BTC vaults are in `status.funds`) |
| `trades` | `{active?:true}` | `{rows:[Trade]}` |
| `watches` | – | `{rows:[{id, slug, below, hits}]}` |

`Collection`: `{slug, name, kind, image:Art, verified:"onchain"|"curated"|"rule", floor, change24h, change, volume, sales, listed, owners?, supply?, chart:[{t, floor}]}` (`change`, `volume`, `sales` over the requested window).
`Art`: `{type:"inscription"|"dmt"|"image", preview:"<url>", content?:"<url>", contentType?, fallback?:"<url>"}`. The page loads `image` previews directly. Other previews and image fallbacks use a sandboxed frame.
`Item`: `{id, number, name?, art:Art, collection:{slug,name,image?}|null, attrs:[{name,value}], outpoint, value}`. `number` is the Ord inscription number.
`Listing`: `{id, item:Item, price, seller:{identity, online, seenSec, busy, queue}, payout, ts, own:boolean}` (`seller.busy`: this listing is being bought right now, a trade or a reservation; it cannot be bought until that ends).
`Holding`: `{vaultId, address, item:Item|null, outpoint|null, value, listing:Listing|null, state:"waiting"|"ready"|"listed"|"trading"|"moving", confirmed, needsRevault:{reason, error}|null}`.
`Trade`: `{tid, side:"buy"|"sell", listing, price, fee, networkFee, state, eta?, psbt?, txid?, error?, ts}`;
  states: `funding → asking → queued → grinding → sign → signed → broadcast → confirmed`, or `failed`/`cancelled`; `payer` = the paying address (sign its inputs by address when it is a vault pay coin).

Items of collections that publish metadata (read at runtime, see PROTOCOL.md) carry the published name, traits, `rank` and `of`, and can be filtered with `attrs` such as `{"Jacket":"Jacket 9"}`.
`sort:"rarity"` orders listings by `rank` (1 = rarest), then items without a rank; ties use price. `ranked` says whether any listing has a rank.

## Home router mode

`home_router {enable?: boolean}` returns `{homeRouter, appliesAfterRestart: true}` with the saved choice.
Omit `enable` to read it. In `status`, `homeRouter` is the mode used by the running market and
`homeRouterConfigured` tells whether the person has saved a choice.

## Sell

| Tool | Args | Data |
|---|---|---|
| `move_in_address` | – | `{vaultId, address}`: a fresh sale vault; send exactly one item there. |
| `moved_in` | `{vaultId, txid?, itemId?}` | `{vaultId, state}`: the item was sent to this move-in address (TAP Wallet returned `txid`); it shows in `my_items.incoming` at once and the address is checked now (it can no longer be released) |
| `release_address` | `vaultId` | `{released:true}`: nothing was sent to that move-in address (send failed or declined); the next `move_in_address` may reuse it after checking it is still empty |
| `list` | `{vaultId, price, payout?, confirm?:true}` | `{listing}`. Refused below 50% of the floor unless `confirm`. `payout` must be a fresh address (never paid, not used by another listing); the page takes a fresh TAP Wallet BTC vault address (`getVaultReceiveAddress({kind:"btc"})`); without it the app makes a new BTC vault of its own. On a sale the payout gets the price plus the item coin's sats beyond the item's own (its fee reserve). |
| `reprice` | `{listingId, price, confirm?:true}` | `{listing}` |
| `delist` | `{listingId}` | `{}` |
| `move_out` | `{vaultId, to}` | `{txid, feeFrom:"reserve"\|"fee-coin"}` when done within seconds, else `{moving:true, vaultId}`: the vault shows `moving`, then leaves `my_items` (spent) or shows `moveError`. Items and the app's BTC vaults (`status.funds.vaults`). The fee comes from the coin's reserve, else from a single-use fee coin (made from a BTC vault of the app when needed; the item is topped up to the reserve). No BTC vault: `fuel_needed`. From an agent: `{approval:{id}}`, the person approves it in the page (`approve`). |
| `fuel_address` | – | `{vaultId, address}`: a BTC vault of the app for fees (reused while waiting, for a day). |
| `set_reserve` | `{reserve}` (page only) | `{reserve}`: sats added to each bought item and topped up on moves (default 15,000). |
| `approvals` | – | `{rows:[{id, kind, args, by, ts}]}` (change area `approvals`) |
| `approve` | `{id, reject?}` (page only) | the result of the approved request, or `{rejected:true}` |

## Buy

The page supplies the payer from TAP Wallet: `payer = {address, publicKey}` (`getAccounts()[0]`, `getPublicKey()`), and
`to` = `getVaultReceiveAddress({kind:"collectible"})` or `"market"` for a fresh sale vault of this app.

| Tool | Args | Data |
|---|---|---|
| `quote` | `{listingIds:[…], payer, reserve?, feerate?, marked?}` | `{total, price, fee, networkFee, reserve, amounts, coinsOk, needsSplit, freeUp, feerate, busy}` (`amounts`: what each buy needs from one coin; `freeUp`: plain BTC is short, but `split_coins` with `marked` pays; `busy`: a listing is being bought by someone else right now) |
| `split_coins` | `{payer, amounts:[sats, …], feerate?, marked?}` | `{psbt, outputs, kept, networkFee}`: one plain coin per amount at the payer's address. Plain coins first; then coins in `marked` (outpoints `txid:vout` whose inscription the person marked spendable in TAP Wallet, `getBitcoinUtxos()` rows with `isUserSpendable`). Each inscription stays at the payer's address in its own output (`kept`); nothing goes to a seller. Sign and broadcast it with TAP Wallet, then `buy` with `waitForCoins:true, freed:true`. |
| `buy` | `{listingId, payer, to, change?, reserve?, feerate?, waitForCoins?:true}` | `{trade}`. `waitForCoins`: the payer's coin is still unconfirmed (a fresh TAP Wallet vault pay coin, `getVaultPayCoins`, or a `split_coins` coin with `freed:true`): the trade waits in state `funding` and starts by itself after one confirmation (2 h at most). Meanwhile the app reserves the listing with the seller (`reserved:true, reservedUntil` on the trade) so nobody else can buy it; queued buys are kept across restarts. A busy listing is refused with `busy`. |
| `buy_many` | `{listingIds:[…], payer, to:[address\|"market", …], change?:[address, …], reserve?, feerate?, marked?}` | `{trades:[Trade], failed:[{listingId, code, message}], split?:{psbt}}` |
| `sweep` | `{slug, count, maxPrice, payer, to?:[…], change?:[…], reserve?, feerate?, marked?}` | as `buy_many`, for the `count` cheapest online listings ≤ `maxPrice` |
| `sign_done` | `{tid, psbt}` (page) | `{trade}`: the PSBT signed by TAP Wallet |
| `cancel` | `{tid}` | `{}` |

`reserve` (sats, default the app's reserve setting, 15,000) is added to the item's coin and paid by the buyer, so the
item can pay its own later moves. `change` defaults to the payer address; the page passes a fresh TAP Wallet BTC vault
address per buy, so change lands in a vault.

Every item needs its own destination (a vault address receives one item): `to` is a list with one address per item, or
`"market"` (a fresh sale vault of this app each time). `split.psbt` (base64) splits the payer's coins into one coin per
buy; the page signs it with TAP Wallet, broadcasts it, and buys again after one confirmation.

Agents may call `quote`, `buy`, `buy_many` and `sweep` with `maxPrice`; nothing is spent until the person approves the
signature request in TAP Wallet on the open page.

## Watch

`watch {slug, below}` → `{id}`; `unwatch {id}`; `watches` → `{rows:[{id, slug, below, hits:[{listingId, price, item, ts}]}]}`. Hits appear in `watches` and as `change` events (`areas:["watches"]`).
