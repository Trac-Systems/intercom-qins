// Qins was called Qord up to 0.1.19 (app intercom-qord, data ~/.intercom-qord). The first start of Qins with its
// default data folder takes the Qord folder over in ONE rename: identity, vault keys, fee coins, listings and trades
// move as they are, nothing is copied, nothing is left behind. A note stays in the old place so Qord knows it moved.
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmdirSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

export const MOVED_NOTE = 'MOVED-TO-QINS.json';

const alive = pid => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
const hasIdentity = dir => existsSync(join(dir, 'keys', 'peer.json'));

/** Returns { from, to } when the Qord folder was moved, otherwise null. Throws while Qord still runs. */
export function moveQordData(dataDir, { home = homedir(), now = Date.now } = {}) {
  const to = join(home, '.intercom-qins');
  if (resolve(dataDir) !== to) return null; // only the default folder; an explicit --data is used as given
  const from = join(home, '.intercom-qord');
  if (!hasIdentity(from) || hasIdentity(to)) return null;
  const lock = join(from, 'run.lock');
  if (existsSync(lock)) {
    const pid = Number(readFileSync(lock, 'utf8'));
    if (Number.isSafeInteger(pid) && pid > 0 && pid !== process.pid && alive(pid)) {
      throw new Error('Qord is still running. Stop Qord in AgentHub, then start Qins: it takes over Qord\'s vaults, listings and identity.');
    }
    rmSync(lock, { force: true });
  }
  if (existsSync(to)) {
    // A Qins folder without an identity (an earlier start that stopped early): keep it aside, never delete it.
    if (!lstatSync(to).isDirectory()) throw new Error('Expected a data directory: ' + to);
    if (readdirSync(to).length) renameSync(to, to + '.before-move-' + now());
    else rmdirSync(to);
  }
  renameSync(from, to);
  mkdirSync(from, { mode: 0o700 });
  writeFileSync(join(from, MOVED_NOTE), JSON.stringify({ to, at: new Date(now()).toISOString(),
    note: 'Qord is now Qins. Your vaults, listings and identity moved to ' + to + '. Open Qins in AgentHub.' }, null, 1) + '\n', { mode: 0o600 });
  return { from, to };
}
