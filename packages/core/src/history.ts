import type { Sample } from '@panodash/widget-sdk';

/**
 * Local time-series store in IndexedDB keyed by `seriesKey` (`<streamId>` or
 * `<streamId>:<subMetric>`). Works in both the new-tab page and the background
 * service worker; nothing ever leaves the machine.
 */

const DB_NAME = 'panodash-history-v2';
const STORE = 'samples';
export const DEFAULT_RETENTION_DAYS = 365;

/** Skip recording if the last sample is this recent — dedupes page-load
 *  refreshes against the background poller. */
const MIN_SAMPLE_GAP_MS = 4 * 60 * 1000;

let dbPromise: Promise<IDBDatabase> | null = null;

function openRaw(name: string): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(name, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      const store = db.createObjectStore(STORE, { autoIncrement: true });
      store.createIndex('bySeriesTime', ['seriesKey', 't']);
      store.createIndex('byTime', 't');
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function openDb(): Promise<IDBDatabase> {
  if (dbPromise) return dbPromise;
  dbPromise = openRaw(DB_NAME);
  return dbPromise;
}

/** Reset cached DB handle (used in unit tests). */
export function resetHistoryDb(): void {
  dbPromise = null;
}

function txDone(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
}

function requestValue<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function drainCursor(
  req: IDBRequest<IDBCursorWithValue | null>,
  fn: (cursor: IDBCursorWithValue) => void,
): Promise<void> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => {
      const cursor = req.result;
      if (!cursor) return resolve();
      fn(cursor);
      cursor.continue();
    };
    req.onerror = () => reject(req.error);
  });
}

export async function addSample(
  seriesKey: string,
  value: number,
  t = Date.now(),
): Promise<void> {
  const db = await openDb();
  const tx = db.transaction(STORE, 'readwrite');
  tx.objectStore(STORE).add({ seriesKey, t, value } satisfies Sample);
  await txDone(tx);
}

/** Bulk insert (CSV import) — one transaction for the whole batch. */
export async function addSamples(
  seriesKey: string,
  rows: { t: number; value: number }[],
): Promise<void> {
  if (rows.length === 0) return;
  const db = await openDb();
  const tx = db.transaction(STORE, 'readwrite');
  const store = tx.objectStore(STORE);
  for (const row of rows) {
    store.add({ seriesKey, t: row.t, value: row.value } satisfies Sample);
  }
  await txDone(tx);
}

/**
 * Record a sample unless one for this series is more recent than the gap.
 * Runs the check and insert inside a single `readwrite` transaction so
 * concurrent tabs or the background worker cannot insert duplicate samples.
 */
export async function recordSample(
  seriesKey: string,
  value: number,
  t = Date.now(),
): Promise<boolean> {
  const db = await openDb();
  const tx = db.transaction(STORE, 'readwrite');
  const done = txDone(tx);
  const store = tx.objectStore(STORE);
  const index = store.index('bySeriesTime');
  const range = IDBKeyRange.bound([seriesKey, -Infinity], [seriesKey, Infinity]);
  let recorded = false;
  const req = index.openCursor(range, 'prev');
  req.onsuccess = () => {
    const last = req.result ? (req.result.value as Sample) : undefined;
    if (!last || t - last.t >= MIN_SAMPLE_GAP_MS) {
      store.add({ seriesKey, t, value } satisfies Sample);
      recorded = true;
    }
  };
  await done;
  return recorded;
}

export async function getLastSample(seriesKey: string): Promise<Sample | undefined> {
  const db = await openDb();
  const tx = db.transaction(STORE, 'readonly');
  const index = tx.objectStore(STORE).index('bySeriesTime');
  const range = IDBKeyRange.bound([seriesKey, -Infinity], [seriesKey, Infinity]);
  const cursor = await requestValue(index.openCursor(range, 'prev'));
  return cursor ? (cursor.value as Sample) : undefined;
}

/** Samples for one series, oldest first, optionally since a timestamp. */
export async function getSamples(seriesKey: string, since = 0): Promise<Sample[]> {
  const db = await openDb();
  const tx = db.transaction(STORE, 'readonly');
  const index = tx.objectStore(STORE).index('bySeriesTime');
  const range = IDBKeyRange.bound([seriesKey, since], [seriesKey, Infinity]);
  return requestValue(index.getAll(range)) as Promise<Sample[]>;
}

/** Count stored samples for a single seriesKey. */
export async function countSamples(seriesKey: string): Promise<number> {
  const db = await openDb();
  const tx = db.transaction(STORE, 'readonly');
  const index = tx.objectStore(STORE).index('bySeriesTime');
  const range = IDBKeyRange.bound([seriesKey, -Infinity], [seriesKey, Infinity]);
  return requestValue(index.count(range));
}

/** Delete samples for one exact seriesKey. */
export async function deleteSeriesSamples(seriesKey: string): Promise<void> {
  const db = await openDb();
  const tx = db.transaction(STORE, 'readwrite');
  const done = txDone(tx);
  const index = tx.objectStore(STORE).index('bySeriesTime');
  const range = IDBKeyRange.bound([seriesKey, -Infinity], [seriesKey, Infinity]);
  await drainCursor(index.openCursor(range), (c) => c.delete());
  await done;
}

/**
 * Delete primary AND all `<streamId>:*` sub-metric samples for a DataStream
 * using the `bySeriesTime` index rather than scanning the entire object store.
 */
export async function deleteStreamSamples(streamId: string): Promise<void> {
  if (!streamId) return;
  const db = await openDb();
  const tx = db.transaction(STORE, 'readwrite');
  const done = txDone(tx);
  const index = tx.objectStore(STORE).index('bySeriesTime');
  const primaryRange = IDBKeyRange.bound([streamId, -Infinity], [streamId, Infinity]);
  // UTF-16 code unit after ':' (0x3A) is ';' (0x3B), bounding every `<streamId>:*` key.
  const subRange = IDBKeyRange.bound(
    [`${streamId}:`, -Infinity],
    [`${streamId};`, -Infinity],
    false,
    true,
  );
  await Promise.all([
    drainCursor(index.openCursor(primaryRange), (c) => c.delete()),
    drainCursor(index.openCursor(subRange), (c) => c.delete()),
  ]);
  await done;
}

/** Drop samples older than the retention window. */
export async function pruneSamples(retentionDays = DEFAULT_RETENTION_DAYS): Promise<void> {
  const cutoff = Date.now() - retentionDays * 24 * 60 * 60 * 1000;
  const db = await openDb();
  const tx = db.transaction(STORE, 'readwrite');
  const done = txDone(tx);
  const index = tx.objectStore(STORE).index('byTime');
  await drainCursor(index.openCursor(IDBKeyRange.upperBound(cutoff)), (c) => c.delete());
  await done;
}

export async function exportAllSamples(): Promise<Sample[]> {
  const db = await openDb();
  const tx = db.transaction(STORE, 'readonly');
  return requestValue(tx.objectStore(STORE).getAll()) as Promise<Sample[]>;
}

export async function importSamples(samples: Sample[]): Promise<void> {
  const db = await openDb();
  const tx = db.transaction(STORE, 'readwrite');
  const store = tx.objectStore(STORE);
  for (const s of samples) {
    if (
      typeof s?.seriesKey === 'string' &&
      s.seriesKey !== '' &&
      typeof s.t === 'number' &&
      Number.isFinite(s.t) &&
      typeof s.value === 'number' &&
      Number.isFinite(s.value)
    ) {
      store.add({ seriesKey: s.seriesKey, t: s.t, value: s.value });
    }
  }
  await txDone(tx);
}
