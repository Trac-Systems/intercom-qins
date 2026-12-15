# Deploy runbook: Qord market page on pqsbexplorer.com

Server Master, the server-operations owner, runs this deploy. Checked read-only on 2026-12-16 (IST).

Live: https://pqsbexplorer.com/qord (read-only market view). Server 51.161.132.74 (ssh alias `srv51`, user `ubuntu`).
Deployed 2026-12-08: v1 about 20:35 IST, v2 restyle about 21:40 IST. The owner approved "option A: nginx only, no menu link" and deploying the files as they are. The explorer itself (quantum-inscriptions) was not edited.

Nothing here signs, lists, buys or holds funds. Never fund, list from, or connect a wallet to this node.

## What is deployed

| Part | Version |
|---|---|
| Qord node | This repository (`Trac-Systems/intercom-qord`) at `bd1d9eee1d0d0f53c5d2c14e1b470c85d98c81c7` (qord 0.1.18). Recorded in `/opt/qord/intercom-qord/DEPLOYED_SHA`. `main` has since moved to Qins 0.2.2; the server was not upgraded |
| Page and bridge | `qord.html`, `static/qord.js`, `static/qord.css`, `static/qord-exo.ttf` and `qord-bridge.mjs` (v2). These files are deployment artifacts kept outside this repository, on the ops box under `/workspace/qord/explorer-page/` |

sha256 of the live files (matched on 2026-12-16):

```
2f16e1a4523858bfc1eb64e593ca40bf165b47054c25fa16d43bee01982a3405  /var/www/pqsbexplorer/qord.html
25a027f4ee00a8019c81703859c2e88fa26c9d6f560f37a7bd8fcc3a5f7f5c56  /var/www/pqsbexplorer/static/qord.js
f0328988b909dccf323f903467effd68b2712f6871ea3b0c6301ea08cc4d6323  /var/www/pqsbexplorer/static/qord.css
ea3e3fc7937e6f41d76b21a1e005a84b4284671a7df75d6d50b6382fb553b62f  /var/www/pqsbexplorer/static/qord-exo.ttf
3bfc18aaebf210444fba8b17409a01fc88ba573b7cf9e8c7453537c98001be14  /opt/qord/bridge/qord-bridge.mjs
```

## Paths

| What | Path |
|---|---|
| Linux user | `qord` (system user, nologin, home `/opt/qord`) |
| Qord code | `/opt/qord/intercom-qord` (`npm ci --omit=dev` via `/opt/qord/install.sh`) |
| Bridge | `/opt/qord/bridge/qord-bridge.mjs` (zero-dependency Node, GET only, read tools only) |
| Source copy of the page bundle | `/opt/qord/explorer-page/` |
| Page files served by nginx | `/var/www/pqsbexplorer/qord.html`, `/var/www/pqsbexplorer/static/qord.{js,css}`, `/var/www/pqsbexplorer/static/qord-exo.ttf` (root, 644) |
| Data dir (node keys and tokens) | `/var/lib/qord/main` (qord, 700; systemd `StateDirectory`) |
| nginx cache | `/var/cache/nginx/qord` |
| vhost | `/etc/nginx/sites-available/pqsbexplorer.com` (symlinked in `sites-enabled`) |
| Node | system `/usr/bin/node` (v22.24.0 on 2026-12-16; needs 22.13 or newer) |

## Units and ports

- `qord.service`: `node bin/qord.js start --net main --data /var/lib/qord/main --port 7435`, listens on `127.0.0.1:7435`. (`bin/qord.js` is the 0.1.18 name; later versions renamed it `bin/qins.js`.)
- `qord-bridge.service`: listens on `127.0.0.1:7440`, requires `qord.service`, reads the node's data dir read-only.
- Both enabled and active. No inbound ports and no ufw change. Outbound Hyperswarm UDP/TCP and HTTPS.

## Environment variable names

No secrets are in the environment.

- `qord-bridge.service` sets `QORD_PORT`, `QORD_DATA`, `BRIDGE_PORT`. Optional in the bridge: `CACHE_TTL_MS`, `RATE_PER_MIN`.
- The node writes its owner, control (agent) and stop tokens into `/var/lib/qord/main` (mode 600, dir 700). The bridge reads the control token from there. Tokens are never in nginx config or responses. Never print them.

## nginx (pqsbexplorer.com, 443 block only)

- http context at the top of the vhost file: `limit_req_zone` zones `qordapi` (30 r/m) and `qordart` (300 r/m), and `proxy_cache_path /var/cache/nginx/qord ... inactive=1h`.
- Exact-match locations `= /qord`, `= /static/qord.js`, `= /static/qord.css`, `= /static/qord-exo.ttf`, aliased to `/var/www/pqsbexplorer`, with CSP, nosniff, Referrer-Policy and X-Frame-Options.
- `location = /api/qord/art` (GET only, cache 200 for 1 h, 404 for 1 m) before `location /api/qord/` (GET only, others 403, proxy to `127.0.0.1:7440`, 5 s cache).
- Everything else still goes to quantum-inscriptions on `127.0.0.1:4361`, unchanged.
- Changes: `sudo nginx -t && sudo systemctl reload nginx`. Never restart nginx.

## Health checks

```bash
systemctl is-active qord qord-bridge
curl -s -o /dev/null -w '%{http_code} %{content_type}\n' https://pqsbexplorer.com/qord            # 200 text/html
curl -s -o /dev/null -w '%{http_code} %{content_type}\n' https://pqsbexplorer.com/static/qord.js   # 200 javascript
curl -s -o /dev/null -w '%{http_code} %{content_type}\n' https://pqsbexplorer.com/static/qord.css  # 200 text/css
curl -s -o /dev/null -w '%{http_code} %{content_type}\n' https://pqsbexplorer.com/static/qord-exo.ttf  # 200 font/ttf
curl -s -o /dev/null -w '%{http_code}\n' https://pqsbexplorer.com/api/qord/status                  # 200
curl -s -o /dev/null -w '%{http_code}\n' https://pqsbexplorer.com/api/qord/collections             # 200
curl -s -o /dev/null -w '%{http_code}\n' -X POST https://pqsbexplorer.com/api/qord/status          # 403
curl -s -o /dev/null -w '%{http_code}\n' https://pqsbexplorer.com/                                 # 200, explorer unchanged
sudo sha256sum /var/www/pqsbexplorer/qord.html /var/www/pqsbexplorer/static/qord.* /opt/qord/bridge/qord-bridge.mjs
```

On 2026-12-16 about 00:15 IST all of these returned the expected results, both units were active, and the file hashes matched the table above.

## Update

- Page files: back up `/var/www/pqsbexplorer` first (for example `sudo cp -a /var/www/pqsbexplorer /var/www/pqsbexplorer.bak-<ts>`), install the new files with `sudo install -m 644`, and record their sha256 here. No nginx change is needed unless locations change.
- Bridge: back up `/opt/qord/bridge/qord-bridge.mjs`, copy the new file, `sudo systemctl restart qord-bridge` (only this unit).
- Qord node upgrade: `git archive` the new merged commit into a new directory, install detached (`sudo -u qord setsid nohup /opt/qord/install.sh > /tmp/qord-install.log 2>&1 < /dev/null &`), switch, `sudo systemctl restart qord`, update `DEPLOYED_SHA`. Check that the bridge still finds the read tools, because later versions renamed Qord to Qins.

## Backups (rollback sources)

- `/var/www/pqsbexplorer.bak-qord-v1-20261208-213819` (v1 page files)
- `/opt/qord/bridge/qord-bridge.mjs.v1-20261208-213819`
- `/etc/nginx/sites-available/pqsbexplorer.com.bak-qord-v2-20261208-213819` (vhost with the v1 locations)
- `/etc/nginx/sites-available/pqsbexplorer.com.bak-qord-20261208` (vhost before qord)

## Rollback

v2 back to v1:

```bash
sudo cp -a /var/www/pqsbexplorer.bak-qord-v1-20261208-213819/. /var/www/pqsbexplorer/
sudo rm -f /var/www/pqsbexplorer/static/qord-exo.ttf
sudo cp -p /opt/qord/bridge/qord-bridge.mjs.v1-20261208-213819 /opt/qord/bridge/qord-bridge.mjs
sudo cp -p /etc/nginx/sites-available/pqsbexplorer.com.bak-qord-v2-20261208-213819 /etc/nginx/sites-available/pqsbexplorer.com
sudo nginx -t && sudo systemctl reload nginx
sudo systemctl restart qord-bridge
```

Remove qord from the site entirely:

```bash
sudo cp -p /etc/nginx/sites-available/pqsbexplorer.com.bak-qord-20261208 /etc/nginx/sites-available/pqsbexplorer.com
sudo nginx -t && sudo systemctl reload nginx
sudo systemctl disable --now qord-bridge qord
```

Full removal of files, units and the user destroys the node data and needs the owner's approval.

## Logs

`sudo journalctl -u qord -n 200 --no-pager`, `sudo journalctl -u qord-bridge -n 200 --no-pager`; nginx `/var/log/nginx/access.log` and `error.log`.

## Known limits

- Thumbnails come only from the explorer's `/content/<id>` or the bridge art proxy. HTML or recursive inscriptions show a placeholder.
- Filters work client-side on up to 200 listings per collection. Sweep, cart, alerts, analytics, search palette and "My items" are removed.
- `owners` is present on collection rows but was null at deploy time (the node returned no owner count).

## Shared-server hard rules

- Never restart nginx or bitcoind. nginx changes, only when adding or changing a vhost or location, are `sudo nginx -t && sudo systemctl reload nginx`.
- Do not disturb the other services on this shared server: pokesium, meridian, mimiqo-web, quantumsafe-web, dmtondoge, tap-reader-btc, and quantum-inscriptions (the explorer that serves pqsbexplorer.com). Leave quantum-marketplace, quantum-tokens and Jobot alone too.
- Never fund, list from, or connect a wallet to the qord node.
- Never print tokens, keys, passwords or env contents.
