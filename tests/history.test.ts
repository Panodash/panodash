import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  addSample,
  deleteStreamSamples,
  exportAllSamples,
  getSamples,
  recordSample,
  resetHistoryDb,
} from '@panodash/core/history';
import { createMemoryIndexedDB } from './helpers/extension';

describe('history IndexedDB store', () => {
  let mem: ReturnType<typeof createMemoryIndexedDB>;

  beforeEach(() => {
    resetHistoryDb();
    mem = createMemoryIndexedDB();
    vi.stubGlobal('indexedDB', mem.indexedDB);
    vi.stubGlobal('IDBKeyRange', mem.IDBKeyRange);
  });

  afterEach(() => {
    resetHistoryDb();
    vi.unstubAllGlobals();
  });

  it('deduplicates concurrent recordSample calls atomically in a single readwrite transaction', async () => {
    const base = 1_700_000_000_000;
    const [first, second, third] = await Promise.all([
      recordSample('str-1', 10, base),
      recordSample('str-1', 11, base + 1_000),
      recordSample('str-1', 12, base + 2_000),
    ]);

    expect([first, second, third]).toEqual([true, false, false]);
    const rows = await getSamples('str-1');
    expect(rows.map((r) => r.value)).toEqual([10]);

    // Recording after the 4-minute dedupe gap succeeds in one readwrite transaction.
    const txCountBefore = mem.stats.transactions.length;
    const afterGap = await recordSample('str-1', 15, base + 5 * 60 * 1000);
    expect(afterGap).toBe(true);
    expect(mem.stats.transactions.slice(txCountBefore)).toEqual([{ mode: 'readwrite' }]);
    expect((await getSamples('str-1')).map((r) => r.value)).toEqual([10, 15]);
  });

  it('deletes primary and sub-metric samples via bySeriesTime index without a full-store scan', async () => {
    const t = 1_700_000_000_000;
    await addSample('str-1', 100, t);
    await addSample('str-1', 101, t + 10);
    await addSample('str-1:humidity', 55, t);
    await addSample('str-1:wind', 12, t);
    // Prefix-adjacent stream IDs that MUST survive deletion of `str-1`.
    await addSample('str-10', 200, t);
    await addSample('str-10:humidity', 60, t);
    await addSample('str-1-other', 300, t);
    await addSample('str-1;adjacent', 400, t);
    await addSample('str-2', 500, t);

    mem.stats.storeCursorOpens = 0;
    mem.stats.indexCursorSteps = 0;

    await deleteStreamSamples('str-1');

    // Never falls back to an unindexed full-table scan.
    expect(mem.stats.storeCursorOpens).toBe(0);
    // Only visited the 4 matching rows belonging to `str-1` and `str-1:*`.
    expect(mem.stats.indexCursorSteps).toBe(4);

    const remaining = await exportAllSamples();
    expect(remaining.map((r) => r.seriesKey).sort()).toEqual([
      'str-1-other',
      'str-10',
      'str-10:humidity',
      'str-1;adjacent',
      'str-2',
    ]);
  });

  it('ignores empty streamId in deleteStreamSamples', async () => {
    await addSample(':orphan', 1, 1_700_000_000_000);
    await deleteStreamSamples('');
    expect(await exportAllSamples()).toHaveLength(1);
  });
});
