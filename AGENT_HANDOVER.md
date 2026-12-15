# Agent handover

## Read me first

This repository is Qins (called Qord up to 0.1.19), a peer-to-peer market for ordinals and DMT collectibles held in quantum-safe PQSB vaults. Start here, then read [README.md](README.md), [docs/PROTOCOL.md](docs/PROTOCOL.md), [docs/API.md](docs/API.md) and [SKILL.md](SKILL.md).

A read-only copy of the Qord market view runs on the shared server 51.161.132.74 and is shown at https://pqsbexplorer.com/qord. Server deploys belong to the server-operations owner. The runbook is [docs/DEPLOY.md](docs/DEPLOY.md).

## What this is

Qins lets a buyer and a seller trade an ordinal or DMT item held in a PQSB vault in one Bitcoin transaction, with no custodian. Peers meet on Intercom sidechannels (Hyperswarm) and fall back to blind relays. Users trade from their own app with TAP Wallet.

The explorer page is a read-only view of what a server-run node sees: peers, collections, listings and activity. Trading stays in each user's own app. Out of scope for that page: signing, listing, buying, holding funds.

## Current status

- Repository `main`: Qins 0.2.2 (`3b00345`, 2026-12-09).
- Live explorer page: https://pqsbexplorer.com/qord, deployed 2026-12-08 (v1 about 20:35 IST, v2 restyle about 21:40 IST). The node runs this repository at `bd1d9eee1d0d0f53c5d2c14e1b470c85d98c81c7` (qord 0.1.18), recorded in `/opt/qord/intercom-qord/DEPLOYED_SHA`. The page and bridge files (v2) are deployment artifacts kept outside this repository.
- On 2026-12-16 about 00:15 IST, `/qord`, its static files, `/api/qord/status` and `/api/qord/collections` returned 200, POST to the API returned 403, and `qord.service` and `qord-bridge.service` were active.
- Known limit: `owners` on collection rows was null at deploy time.

## Architecture and directory map

- `bin/`: command line entry (`qins`; `qord` in 0.1.18).
- `src/`: app, market, trades, vaults, local API server, tools.
- `packages/vault-core`: TAP Wallet vault core in JavaScript plus a Node grinder.
- `packages/net`: Intercom transport and blind relay.
- `page/`: the app's own market page.
- `docs/`: protocol and API.
- `test/`: Node test runner tests.

Explorer deployment (not in this repository): nginx on pqsbexplorer.com serves static page files from `/var/www/pqsbexplorer` and proxies `/api/qord/` to `qord-bridge` on `127.0.0.1:7440`, which calls read-only tools on the qord node on `127.0.0.1:7435`.

## Setup, run and test

Requires Node 22.13 or newer.

```sh
npm ci
node bin/qins.js start --net test        # or main
node --test --test-concurrency=1 "packages/*/test/**/*.test.js" "test/**/*.test.js"
```

Expected test count: TBD (not run for this docs change).

## Configuration

The explorer node on the server uses command-line flags, not env vars: `--net main --data /var/lib/qord/main --port 7435`.

| Name | Where | Purpose |
|---|---|---|
| `QORD_PORT` | `qord-bridge.service` | Port of the local qord node (7435) |
| `QORD_DATA` | `qord-bridge.service` | Node data dir the bridge reads the control token from |
| `BRIDGE_PORT` | `qord-bridge.service` | Bridge listen port (7440, loopback only) |
| `CACHE_TTL_MS`, `RATE_PER_MIN` | bridge, optional | Cache time and per-IP rate limit |

Other configuration of the app itself: TBD.

## Domain knowledge

See [docs/PROTOCOL.md](docs/PROTOCOL.md) for listings, presence, the take protocol, pull-out protection, fees and moves, and [docs/API.md](docs/API.md) for the local API. The bridge uses only the read tools status, collections, collection, activity and item, and strips payout addresses, identity, funds and fee config.

## Hard rules (never break)

- Never fund, list from, or connect a wallet to the server's qord node. It is a funds-free, read-only view.
- Never restart nginx or bitcoind on 51.161.132.74. nginx changes are `sudo nginx -t && sudo systemctl reload nginx`.
- Do not disturb the other services on the shared server: pokesium, meridian, mimiqo-web, quantumsafe-web, dmtondoge, tap-reader-btc, and quantum-inscriptions (the explorer that serves pqsbexplorer.com).
- Never print node tokens, keys or secrets.
- Server changes belong to the server-operations owner.

## Decisions log

| Date | Choice | Reason | Who |
|---|---|---|---|
| 2026-12-08 | Option A: add the qord page through nginx only, with no explorer menu link, files deployed as-is | Avoids editing quantum-inscriptions | Owner |
| 2026-12-09 | Qord renamed Qins in 0.2.0; app id and data folder keep the old names | Update in place | Upstream |

## Deployment

Live at https://pqsbexplorer.com/qord: `qord.service` (node, `127.0.0.1:7435`) and `qord-bridge.service` (`127.0.0.1:7440`), Linux user `qord`, code in `/opt/qord`, data in `/var/lib/qord/main`, page files in `/var/www/pqsbexplorer`, nginx vhost `pqsbexplorer.com`. Steps, health checks, backups and rollback are in [docs/DEPLOY.md](docs/DEPLOY.md).

## Plan and open items

- TBD: whether to upgrade the server node from 0.1.18 to a newer release.
- TBD: move the explorer page and bridge sources into a repository, so they are versioned with the deploy record.

## Changelog

- 2026-12-16: Docs only. Added this handover and docs/DEPLOY.md recording the live explorer page and node commit `bd1d9eee`.
- 2026-12-08: Deployed the qord node at `bd1d9eee` (0.1.18) with the read-only bridge and page v1 to https://pqsbexplorer.com/qord (about 20:35 IST), then the v2 restyle (about 21:40 IST).

## How to keep this file current

Docs change with code: each change to behaviour, config, setup or decisions updates this file and the affected docs in the same pull request. GitHub must match what is deployed: deploy only pushed, merged commits, and record the deployed SHA, date and environment in the changelog.
