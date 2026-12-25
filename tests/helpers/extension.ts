/** `@panodash/core/storage` falls back to localStorage outside the extension. */
export function memoryLocalStorage() {
  const items = new Map<string, string>();
  return {
    getItem: (key: string) => items.get(key) ?? null,
    setItem: (key: string, value: string) => void items.set(key, value),
    removeItem: (key: string) => void items.delete(key),
    key: (index: number) => [...items.keys()][index] ?? null,
    keys: () => [...items.keys()],
    get length() {
      return items.size;
    },
  };
}

/** Stands in for `chrome.storage.session`. */
export function memorySessionArea() {
  const items = new Map<string, unknown>();
  return {
    items,
    get: async (key: string) => (items.has(key) ? { [key]: items.get(key) } : {}),
    set: async (entries: Record<string, unknown>) => {
      for (const [key, value] of Object.entries(entries)) items.set(key, structuredClone(value));
    },
    remove: async (key: string) => void items.delete(key),
  };
}

interface MemoryKeyRange {
  lower?: unknown;
  upper?: unknown;
  lowerOpen: boolean;
  upperOpen: boolean;
}

function compareIdbKeys(a: unknown, b: unknown): number {
  if (Array.isArray(a) && Array.isArray(b)) {
    const len = Math.min(a.length, b.length);
    for (let i = 0; i < len; i += 1) {
      const cmp = compareIdbKeys(a[i], b[i]);
      if (cmp !== 0) return cmp;
    }
    return a.length - b.length;
  }
  if (typeof a === 'number' && typeof b === 'number') {
    if (a === b) return 0;
    return a < b ? -1 : 1;
  }
  if (typeof a === 'string' && typeof b === 'string') {
    if (a === b) return 0;
    return a < b ? -1 : 1;
  }
  return String(a).localeCompare(String(b));
}

function keyInRange(key: unknown, range?: MemoryKeyRange | null): boolean {
  if (!range) return true;
  if (range.lower !== undefined) {
    const cmp = compareIdbKeys(key, range.lower);
    if (cmp < 0 || (range.lowerOpen && cmp === 0)) return false;
  }
  if (range.upper !== undefined) {
    const cmp = compareIdbKeys(key, range.upper);
    if (cmp > 0 || (range.upperOpen && cmp === 0)) return false;
  }
  return true;
}

/**
 * Lightweight in-memory IndexedDB + IDBKeyRange test double implementing the
 * subset used by `@panodash/core/history`, including serialized `readwrite`
 * transactions and cursor scan counters for verifying index usage.
 */
export function createMemoryIndexedDB() {
  interface Row {
    pk: number;
    value: Record<string, unknown>;
  }
  interface StoreState {
    nextPk: number;
    rows: Row[];
    indexes: Map<string, string | string[]>;
  }

  const stores = new Map<string, StoreState>();
  const stats = {
    storeCursorOpens: 0,
    indexCursorOpens: 0,
    indexCursorSteps: 0,
    transactions: [] as { mode: IDBTransactionMode }[],
  };
  let rwChain: Promise<void> = Promise.resolve();

  function extractKey(row: Row, keyPath: string | string[]): unknown {
    if (Array.isArray(keyPath)) return keyPath.map((k) => row.value[k]);
    return row.value[keyPath];
  }

  function makeTransaction(storeName: string, mode: IDBTransactionMode) {
    stats.transactions.push({ mode });
    const state = stores.get(storeName);
    if (!state) throw new Error(`Unknown object store: ${storeName}`);

    const queued: Array<() => void> = [];
    let finished = false;
    let pendingOps = 0;

    const tx = {
      oncomplete: null as null | (() => void),
      onerror: null as null | (() => void),
      onabort: null as null | (() => void),
      error: null as unknown,
      objectStore: () => storeApi,
    };

    let releaseLock: () => void = () => {};
    const maybeComplete = () => {
      if (finished || pendingOps > 0) return;
      finished = true;
      queueMicrotask(() => {
        tx.oncomplete?.();
        releaseLock();
      });
    };

    const schedule = (op: () => void) => {
      pendingOps += 1;
      queued.push(() => {
        try {
          op();
        } catch (err) {
          tx.error = err;
          tx.onerror?.();
        } finally {
          pendingOps -= 1;
          maybeComplete();
        }
      });
    };

    const runCursor = (
      entries: Row[],
      direction: IDBCursorDirection = 'next',
      onStep?: () => void,
    ) => {
      const req = {
        result: null as unknown,
        onsuccess: null as null | (() => void),
        onerror: null as null | (() => void),
        error: null as unknown,
      };
      const ordered = direction === 'prev' ? [...entries].reverse() : [...entries];
      let idx = 0;

      const emit = () => {
        if (idx >= ordered.length) {
          req.result = null;
          req.onsuccess?.();
          return;
        }
        onStep?.();
        const row = ordered[idx];
        idx += 1;
        req.result = {
          value: structuredClone(row.value),
          primaryKey: row.pk,
          delete: () => {
            const pos = state.rows.findIndex((r) => r.pk === row.pk);
            if (pos >= 0) state.rows.splice(pos, 1);
          },
          continue: () => {
            schedule(emit);
          },
        };
        req.onsuccess?.();
      };

      schedule(emit);
      return req;
    };

    const storeApi = {
      add: (value: Record<string, unknown>) => {
        const req = {
          result: undefined as unknown,
          onsuccess: null as null | (() => void),
          onerror: null as null | (() => void),
        };
        schedule(() => {
          const pk = state.nextPk++;
          state.rows.push({ pk, value: structuredClone(value) });
          req.result = pk;
          req.onsuccess?.();
        });
        return req;
      },
      getAll: () => {
        const req = {
          result: [] as unknown[],
          onsuccess: null as null | (() => void),
          onerror: null as null | (() => void),
        };
        schedule(() => {
          req.result = state.rows.map((r) => structuredClone(r.value));
          req.onsuccess?.();
        });
        return req;
      },
      openCursor: (range?: MemoryKeyRange | null, direction?: IDBCursorDirection) => {
        stats.storeCursorOpens += 1;
        const matched = state.rows.filter((r) => keyInRange(r.pk, range));
        return runCursor(matched, direction);
      },
      index: (indexName: string) => {
        const keyPath = state.indexes.get(indexName);
        if (!keyPath) throw new Error(`Unknown index: ${indexName}`);
        const matchingRows = (range?: MemoryKeyRange | null) =>
          state.rows
            .filter((r) => keyInRange(extractKey(r, keyPath), range))
            .sort((a, b) => compareIdbKeys(extractKey(a, keyPath), extractKey(b, keyPath)));

        return {
          openCursor: (range?: MemoryKeyRange | null, direction?: IDBCursorDirection) => {
            stats.indexCursorOpens += 1;
            const req = {
              result: null as unknown,
              onsuccess: null as null | (() => void),
              onerror: null as null | (() => void),
              error: null as unknown,
            };
            // Snapshot matched rows only when the transaction actually starts
            // executing, so serialized readwrite transactions observe prior commits.
            let started = false;
            let ordered: Row[] = [];
            let idx = 0;

            const step = () => {
              if (!started) {
                started = true;
                const matched = matchingRows(range);
                ordered = direction === 'prev' ? [...matched].reverse() : matched;
              }
              if (idx >= ordered.length) {
                req.result = null;
                req.onsuccess?.();
                return;
              }
              stats.indexCursorSteps += 1;
              const row = ordered[idx];
              idx += 1;
              req.result = {
                value: structuredClone(row.value),
                primaryKey: row.pk,
                delete: () => {
                  const pos = state.rows.findIndex((r) => r.pk === row.pk);
                  if (pos >= 0) state.rows.splice(pos, 1);
                },
                continue: () => {
                  schedule(step);
                },
              };
              req.onsuccess?.();
            };

            schedule(step);
            return req;
          },
          getAll: (range?: MemoryKeyRange | null) => {
            const req = {
              result: [] as unknown[],
              onsuccess: null as null | (() => void),
              onerror: null as null | (() => void),
            };
            schedule(() => {
              req.result = matchingRows(range).map((r) => structuredClone(r.value));
              req.onsuccess?.();
            });
            return req;
          },
          count: (range?: MemoryKeyRange | null) => {
            const req = {
              result: 0,
              onsuccess: null as null | (() => void),
              onerror: null as null | (() => void),
            };
            schedule(() => {
              req.result = matchingRows(range).length;
              req.onsuccess?.();
            });
            return req;
          },
        };
      },
    };

    const drain = () => {
      const runBatch = () => {
        while (queued.length > 0) {
          const next = queued.shift()!;
          next();
        }
        maybeComplete();
      };
      // Yield one microtask so synchronous request handlers (req.onsuccess)
      // attached by caller code after calling openCursor/add are registered first.
      queueMicrotask(runBatch);
    };

    if (mode === 'readwrite') {
      const prev = rwChain;
      rwChain = new Promise<void>((resolve) => {
        releaseLock = resolve;
      });
      void prev.then(drain);
    } else {
      void rwChain.then(drain);
    }

    return tx;
  }

  const db = {
    createObjectStore: (name: string) => {
      const state: StoreState = { nextPk: 1, rows: [], indexes: new Map() };
      stores.set(name, state);
      return {
        createIndex: (indexName: string, keyPath: string | string[]) => {
          state.indexes.set(indexName, keyPath);
        },
      };
    },
    transaction: (storeName: string, mode: IDBTransactionMode = 'readonly') =>
      makeTransaction(storeName, mode),
  };

  let initialized = false;
  const indexedDB = {
    open: () => {
      const req = {
        result: db,
        onupgradeneeded: null as null | (() => void),
        onsuccess: null as null | (() => void),
        onerror: null as null | (() => void),
        error: null as unknown,
      };
      queueMicrotask(() => {
        if (!initialized) {
          initialized = true;
          req.onupgradeneeded?.();
        }
        req.onsuccess?.();
      });
      return req;
    },
  };

  const IDBKeyRange = {
    bound: (lower: unknown, upper: unknown, lowerOpen = false, upperOpen = false): MemoryKeyRange => ({
      lower,
      upper,
      lowerOpen,
      upperOpen,
    }),
    upperBound: (upper: unknown, upperOpen = false): MemoryKeyRange => ({
      upper,
      lowerOpen: false,
      upperOpen,
    }),
  };

  return { indexedDB, IDBKeyRange, stats };
}
