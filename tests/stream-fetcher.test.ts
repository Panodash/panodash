import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ConnectorDefinition, DataStream, StreamFetchContext } from '@panodash/widget-sdk';
import { registerConnector } from '@panodash/widget-sdk/registry';
import { resetHistoryDb } from '@panodash/core/history';
import { fetchWithTimeout, isTimeoutError } from '@panodash/core/http';
import { getStreamSnapshot, setStreamSnapshot } from '@panodash/core/storage';
import { refreshStream, refreshStreamIfStale } from '@panodash/core/streamFetcher';
import { createMemoryIndexedDB, memoryLocalStorage } from './helpers/extension';

function makeStream(id: string, connectorId: string, pollMinutes = 15): DataStream {
  return {
    id,
    connectorId,
    streamType: 'test-metric',
    name: 'Test stream',
    config: {},
    pollMinutes,
    createdAt: 0,
  };
}

function registerMockConnector(
  id: string,
  fetchFn: (ctx: StreamFetchContext) => Promise<{ fetchedAt: number; metric?: { value: number } }>,
): void {
  const connector: ConnectorDefinition = {
    id,
    name: id,
    category: 'general',
    description: 'Test connector',
    icon: '🧪',
    auth: { kind: 'none' },
    configFields: [],
    defaultConfig: {},
    streams: [
      {
        id: 'test-metric',
        name: 'Test metric',
        description: 'Test stream',
        facets: ['metric'],
        configFields: [],
        defaultConfig: {},
        defaultName: () => 'Test',
        defaultPollMinutes: 15,
        fetch: fetchFn,
      },
    ],
  };
  registerConnector(connector);
}

describe('fetchWithTimeout', () => {
  it('aborts hung requests with a TimeoutError and respects caller abort signals', async () => {
    const neverResolving = vi.fn(
      (_input: RequestInfo | URL, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true });
        }),
    ) as unknown as typeof fetch;

    await expect(fetchWithTimeout('https://example.test/slow', undefined, 25, neverResolving)).rejects.toSatisfy(
      (err: unknown) => isTimeoutError(err),
    );

    const caller = new AbortController();
    const pending = fetchWithTimeout(
      'https://example.test/cancel',
      { signal: caller.signal },
      5_000,
      neverResolving,
    );
    caller.abort(new Error('caller-cancelled'));
    await expect(pending).rejects.toThrow('caller-cancelled');
  });
});

describe('streamFetcher timeouts and locking', () => {
  beforeEach(() => {
    resetHistoryDb();
    const mem = createMemoryIndexedDB();
    vi.stubGlobal('localStorage', memoryLocalStorage());
    vi.stubGlobal('indexedDB', mem.indexedDB);
    vi.stubGlobal('IDBKeyRange', mem.IDBKeyRange);
  });

  afterEach(() => {
    resetHistoryDb();
    vi.unstubAllGlobals();
  });

  it('aborts a hung stream refresh at timeoutMs and preserves prior good readings', async () => {
    const connectorId = 'test-timeout-connector';
    let observedSignal: AbortSignal | undefined;
    registerMockConnector(connectorId, async (ctx) => {
      observedSignal = ctx.signal;
      return new Promise(() => {
        // Intentionally never settles.
      });
    });

    const stream = makeStream('str-timeout', connectorId);
    await setStreamSnapshot(stream.id, {
      streamId: stream.id,
      fetchedAt: Date.now() - 60 * 60 * 1000,
      metric: { value: 42 },
    });

    const snap = await refreshStream(stream, undefined, { timeoutMs: 30 });
    expect(observedSignal?.aborted).toBe(true);
    expect(snap?.errorCode).toBe('network');
    expect(snap?.error).toMatch(/timed out/i);
    expect(snap?.metric?.value).toBe(42);
  });

  it('deduplicates concurrent in-process refreshStreamIfStale calls for the same stream', async () => {
    const connectorId = 'test-dedupe-connector';
    let calls = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });

    registerMockConnector(connectorId, async () => {
      calls += 1;
      await gate;
      return { fetchedAt: Date.now(), metric: { value: 99 } };
    });

    const stream = makeStream('str-dedupe', connectorId, 15);
    const p1 = refreshStreamIfStale(stream);
    const p2 = refreshStreamIfStale(stream);
    const p3 = refreshStreamIfStale(stream);

    release();
    const [r1, r2, r3] = await Promise.all([p1, p2, p3]);
    expect(calls).toBe(1);
    expect(r1?.metric?.value).toBe(99);
    expect(r2).toEqual(r1);
    expect(r3).toEqual(r1);
  });

  it('skips duplicate upstream fetch when another context refreshes while waiting on Web Lock', async () => {
    const connectorId = 'test-weblock-connector';
    let calls = 0;
    registerMockConnector(connectorId, async () => {
      calls += 1;
      return { fetchedAt: Date.now(), metric: { value: 7 } };
    });

    const stream = makeStream('str-weblock', connectorId, 15);
    await setStreamSnapshot(stream.id, {
      streamId: stream.id,
      fetchedAt: Date.now() - 60 * 60 * 1000,
      metric: { value: 1 },
    });

    const lockRequests: string[] = [];
    vi.stubGlobal('navigator', {
      locks: {
        request: async <T>(name: string, _opts: unknown, cb: () => Promise<T>): Promise<T> => {
          lockRequests.push(name);
          // Simulate another tab/service-worker finishing a refresh right before we acquire the lock.
          await setStreamSnapshot(stream.id, {
            streamId: stream.id,
            fetchedAt: Date.now(),
            metric: { value: 123 },
          });
          return cb();
        },
      },
    });

    const snap = await refreshStreamIfStale(stream);
    expect(lockRequests).toEqual(['panodash:stream:str-weblock']);
    expect(calls).toBe(0);
    expect(snap?.metric?.value).toBe(123);
    expect((await getStreamSnapshot(stream.id))?.metric?.value).toBe(123);
  });
});
