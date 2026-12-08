import { randomUUID } from 'node:crypto';
import { appendFileSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const HOUR = 60 * 60 * 1_000;
const DAY = 24 * HOUR;
const RETENTION = 90 * DAY;
const JOURNAL_LIMIT = 16 * 1024 * 1024;
const WINDOWS = { '24h': DAY, '7d': 7 * DAY, '30d': 30 * DAY };

const label = (value) => typeof value === 'string' && value.length > 0 && value.length <= 256;
const nonnegativeInteger = (value) => Number.isSafeInteger(value) && value >= 0;
const hourOf = (ts) => Math.floor(ts / HOUR) * HOUR;
const saleKey = (row) => row.txid.toLowerCase();
const floorKey = (row) => JSON.stringify([row.slug, row.t]);
const saleRow = (row) => row && (row.slug === null || label(row.slug)) && label(row.listingId) &&
  label(row.txid) && nonnegativeInteger(row.price) && nonnegativeInteger(row.ts) &&
  (row.item == null || label(row.item));
const floorRow = (row) => label(row?.slug) && (row.floor === null || nonnegativeInteger(row.floor)) &&
  nonnegativeInteger(row.t) && row.t % HOUR === 0;
const lineFor = (row) => JSON.stringify(row) + '\n';

function fileInfo(file) {
  try {
    const stat = statSync(file, { bigint: true });
    return { stamp: `${stat.ino}:${stat.mtimeNs}:${stat.size}`, bytes: Number(stat.size) };
  } catch (error) {
    if (error.code === 'ENOENT') return { stamp: null, bytes: 0 };
    throw error;
  }
}

// better(old, row): a later record with the same key replaces the earlier one (a sale first seen without its collection).
function createJournal(file, keyFor, timeFor, validate, better = () => false) {
  let stamp;
  let bytes = 0;
  let maintenanceHour = -1;
  let endsWithNewline = true;
  let rows = new Map();

  function replace(entries) {
    const temporary = `${file}.${randomUUID()}.tmp`;
    const content = entries.map(lineFor).join('');
    try {
      writeFileSync(temporary, content, { mode: 0o600 });
      renameSync(temporary, file);
    } finally {
      rmSync(temporary, { force: true });
    }
    stamp = fileInfo(file).stamp;
    bytes = Buffer.byteLength(content);
    rows = new Map(entries.map((row) => [keyFor(row), row]));
    endsWithNewline = true;
  }

  function compact(now, addition) {
    const cutoff = now - RETENTION;
    const retained = [...rows.values()].filter((row) => timeFor(row) >= cutoff);
    if (addition) retained.push(addition);
    if (!addition && bytes <= JOURNAL_LIMIT && retained.length === rows.size) return;

    retained.sort((a, b) => timeFor(a) - timeFor(b));
    let size = 0;
    let start = retained.length;
    const target = bytes >= JOURNAL_LIMIT || addition ? JOURNAL_LIMIT * 0.75 : JOURNAL_LIMIT;
    while (start > 0) {
      size += Buffer.byteLength(lineFor(retained[start - 1]));
      if (size > target) break;
      start--;
    }
    replace(retained.slice(start));
  }

  function refresh(now) {
    const info = fileInfo(file);
    if (info.stamp !== stamp) {
      const content = info.stamp === null ? '' : readFileSync(file, 'utf8');
      const loaded = new Map();
      for (const line of content.split('\n')) {
        if (!line) continue;
        let row;
        try {
          row = JSON.parse(line);
        } catch {
          // A process interrupted during append may leave an incomplete line.
          continue;
        }
        if (!validate(row)) continue;
        const old = loaded.get(keyFor(row));
        if (!old || better(old, row)) loaded.set(keyFor(row), row);
      }
      rows = loaded;
      endsWithNewline = content.length === 0 || content.endsWith('\n');
      stamp = info.stamp;
      bytes = info.bytes;
      maintenanceHour = -1;
    }
    if (maintenanceHour !== hourOf(now)) {
      compact(now);
      maintenanceHour = hourOf(now);
    }
  }

  function add(row, now) {
    refresh(now);
    const key = keyFor(row);
    const old = rows.get(key);
    if ((old && !better(old, row)) || timeFor(row) < now - RETENTION) return false;
    if (old) rows.delete(key);
    const line = (endsWithNewline ? '' : '\n') + lineFor(row);
    const size = Buffer.byteLength(line);
    if (bytes + size > JOURNAL_LIMIT) {
      compact(now, row);
      return rows.has(key);
    }
    appendFileSync(file, line, { mode: 0o600 });
    stamp = fileInfo(file).stamp;
    rows.set(key, row);
    bytes += size;
    endsWithNewline = true;
    return true;
  }

  return {
    add,
    read(now) {
      refresh(now);
      return rows.values();
    },
  };
}

/**
 * Store verified sales and hourly collection floor observations in JSON Lines.
 * @param {{dataDir: string}} options
 */
export function createStats({ dataDir }) {
  const directory = resolve(dataDir);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const salesLog = createJournal(join(directory, 'sales.jsonl'), saleKey, (row) => row.ts, saleRow,
    (old, row) => old.slug === null && row.slug !== null);
  const floorsLog = createJournal(join(directory, 'floors.jsonl'), floorKey, (row) => row.t, floorRow);

  function recordSale({ slug = null, listingId, price, txid, ts = Date.now(), item }) {
    const row = { slug, listingId, price, txid, ts, ...(item == null ? {} : { item }) };
    if (!saleRow(row)) throw new TypeError('Invalid sale record');
    return salesLog.add(row, Date.now());
  }

  function recordFloor(slug, floor, ts = Date.now()) {
    if (!nonnegativeInteger(ts)) throw new TypeError('Invalid observation time');
    const row = { slug, floor, t: hourOf(ts) };
    if (!floorRow(row)) throw new TypeError('Invalid floor record');
    return floorsLog.add(row, Date.now());
  }

  function summary(slug, window, { floor = null, listed = 0 } = {}) {
    if (!Object.hasOwn(WINDOWS, window)) throw new RangeError('Invalid collection statistics window');
    const now = Date.now();
    const since = now - WINDOWS[window];
    const yesterday = now - DAY;
    let sales = 0;
    let volume = 0;
    let baseline;
    const chart = [];
    for (const row of salesLog.read(now)) {
      if (row.slug === slug && row.ts >= since && row.ts <= now) {
        sales++;
        volume += row.price;
      }
    }
    for (const row of floorsLog.read(now)) {
      if (row.slug !== slug || row.t < now - RETENTION || row.t > now) continue;
      if (row.t >= since) chart.push({ t: row.t, floor: row.floor });
      if (row.t <= yesterday && (!baseline || row.t > baseline.t)) baseline = row;
    }
    chart.sort((a, b) => a.t - b.t);
    const change24h = floor != null && baseline?.floor > 0
      ? 100 * (floor - baseline.floor) / baseline.floor
      : null;
    return { floor, change24h, volume, sales, listed, chart };
  }

  function activity({ slug, item, limit = 50 } = {}) {
    if (!nonnegativeInteger(limit)) throw new RangeError('Invalid activity limit');
    const now = Date.now();
    return [...salesLog.read(now)]
      .filter((row) => (slug == null || row.slug === slug) && (item == null || row.item === item) &&
        row.ts >= now - RETENTION && row.ts <= now)
      .sort((a, b) => b.ts - a.ts)
      .slice(0, limit)
      .map(({ listingId, price, txid, ts, item, slug: s }) => ({ kind: 'sale', listing: listingId, price, txid, ts, item: item ?? null, slug: s ?? null }));
  }

  return { recordSale, recordFloor, summary, activity };
}
