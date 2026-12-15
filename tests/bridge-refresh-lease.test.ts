import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  loadProviders,
  ProviderError,
  type BridgeEvent,
  type BridgeProvider,
  type SessionRecord,
  type TokenSet,
} from '@panodash/bridge-core';
import { createStore } from '../apps/bridge/src/store.ts';
import { listen, mockProvider, postJson, startBridge } from './helpers/bridge.ts';

function expiredSession(refreshToken: string): SessionRecord {
  return {
    provider: 'whoop',
    refreshToken,
    accessToken: 'STALE',
    accessExpiresAt: Date.now() - 1,
    createdAt: Date.now(),
    lastUsedAt: Date.now(),
  };
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

describe('two bridge instances sharing one store', () => {
  const provider = mockProvider();
  const store = createStore();
  const events: BridgeEvent[] = [];
  const bridges: { url: string; close: () => Promise<void> }[] = [];

  beforeAll(async () => {
    const providerUrl = await listen(provider.server);
    for (let i = 0; i < 2; i += 1) {
      bridges.push(
        await startBridge((baseUrl) => ({
          baseUrl,
          providers: loadProviders({
            WHOOP_CLIENT_ID: 'cid',
            WHOOP_CLIENT_SECRET: 'sec',
            WHOOP_TOKEN_URL: `${providerUrl}/token`,
          }),
          store,
          rateLimitPerMinute: Infinity,
          refresh: { waitTimeoutMs: 400 },
          onEvent: (event) => events.push(event),
          onError: () => undefined,
        })),
      );
    }
  });

  afterAll(async () => {
    await Promise.all(bridges.map((bridge) => bridge.close()));
    provider.close();
  });

  beforeEach(() => {
    provider.control.delayMs = 0;
    events.length = 0;
  });

  it('spends a rotating refresh token once when both instances get a burst', async () => {
    provider.issue('RT-shared');
    await store.putSession('s-shared', expiredSession('RT-shared'));
    provider.control.delayMs = 150;
    const before = provider.counts().refreshes;
    const replies = await Promise.all(
      Array.from({ length: 20 }, (_, i) => postJson(`${bridges[i % 2].url}/v1/token`, { session: 's-shared' })),
    );
    expect(replies.map((res) => res.status)).toEqual(Array(20).fill(200));
    const tokens = await Promise.all(
      replies.map(async (res) => ((await res.json()) as { accessToken: string }).accessToken),
    );
    expect(new Set(tokens).size).toBe(1);
    expect(provider.counts().refreshes - before).toBe(1);
    const stored = await store.getSession('s-shared');
    expect(stored?.accessToken).toBe(tokens[0]);
    expect(stored?.refreshToken).not.toBe('RT-shared');
    // One instance refreshed; the other waited for what it stored.
    expect(events.filter((event) => event.type === 'refresh_contended')).toEqual([
      { type: 'refresh_contended', provider: 'whoop', outcome: 'waited' },
    ]);
  });

  it('answers 503 and keeps the session when another holder never finishes', async () => {
    provider.issue('RT-stuck');
    await store.putSession('s-stuck', expiredSession('RT-stuck'));
    expect(await store.acquireRefreshLease('s-stuck', 'a-crashed-instance', 60_000)).toBe(true);
    const before = provider.counts().refreshes;
    const res = await postJson(`${bridges[0].url}/v1/token`, { session: 's-stuck' });
    expect(res.status).toBe(503);
    expect(res.headers.get('retry-after')).toBe('2');
    expect(((await res.json()) as { code: string }).code).toBe('provider_unavailable');
    expect(provider.counts().refreshes).toBe(before);
    expect((await store.getSession('s-stuck'))?.refreshToken).toBe('RT-stuck');
    expect(events).toContainEqual({ type: 'refresh_contended', provider: 'whoop', outcome: 'timed_out' });

    // Once that lease is gone the same session refreshes normally.
    await store.releaseRefreshLease('s-stuck', 'a-crashed-instance');
    expect((await postJson(`${bridges[1].url}/v1/token`, { session: 's-stuck' })).status).toBe(200);
  });

  it('frees the lease after a provider outage so the next request can retry at once', async () => {
    provider.issue('RT-retry');
    await store.putSession('s-retry', expiredSession('RT-retry'));
    provider.control.failure = 'http500';
    expect((await postJson(`${bridges[0].url}/v1/token`, { session: 's-retry' })).status).toBe(503);
    provider.control.failure = null;
    const startedAt = Date.now();
    expect((await postJson(`${bridges[1].url}/v1/token`, { session: 's-retry' })).status).toBe(200);
    expect(Date.now() - startedAt).toBeLessThan(300);
  });
});

/** A provider whose refresh the test resolves by hand. */
function manualProvider() {
  const calls: { refreshToken: string; resolve: (tokens: TokenSet) => void; reject: (err: unknown) => void }[] = [];
  const provider: BridgeProvider = {
    id: 'whoop',
    buildAuthUrl: () => 'http://localhost/unused',
    exchangeCode: async () => {
      throw new Error('unused');
    },
    refresh: ({ refreshToken }) =>
      new Promise<TokenSet>((resolve, reject) => {
        calls.push({ refreshToken, resolve, reject });
      }),
  };
  const nextCall = async () => {
    for (let i = 0; i < 200 && calls.length === 0; i += 1) await sleep(5);
    const call = calls.shift();
    if (!call) throw new Error('the bridge never called the provider');
    return call;
  };
  return { provider, nextCall };
}

describe('refresh edge cases across holders', () => {
  const manual = manualProvider();
  const store = createStore();
  let bridgeUrl = '';
  let closeBridge: () => Promise<void>;

  beforeAll(async () => {
    const bridge = await startBridge((baseUrl) => ({
      baseUrl,
      providers: new Map([['whoop', manual.provider]]),
      store,
      rateLimitPerMinute: Infinity,
      // Shorter than the provider call below, so the lease always lapses.
      refresh: { leaseTtlMs: 40, waitTimeoutMs: 400 },
      onError: () => undefined,
    }));
    bridgeUrl = bridge.url;
    closeBridge = bridge.close;
  });

  afterAll(() => closeBridge());
  afterEach(() => sleep(0));

  const fresh: TokenSet = { accessToken: 'AT-new', refreshToken: 'RT-new', expiresInSeconds: 3600 };

  it('still stores the rotated token when its lease lapsed and nobody else wrote', async () => {
    await store.putSession('s-lapsed', expiredSession('RT-old'));
    const reply = postJson(`${bridgeUrl}/v1/token`, { session: 's-lapsed' });
    const call = await manual.nextCall();
    await sleep(80);
    call.resolve(fresh);
    const res = await reply;
    expect(res.status).toBe(200);
    expect(((await res.json()) as { accessToken: string }).accessToken).toBe('AT-new');
    expect((await store.getSession('s-lapsed'))?.refreshToken).toBe('RT-new');
  });

  it('does not overwrite tokens another holder stored after its lease lapsed', async () => {
    await store.putSession('s-overtaken', expiredSession('RT-old'));
    const reply = postJson(`${bridgeUrl}/v1/token`, { session: 's-overtaken' });
    const call = await manual.nextCall();
    await sleep(80);
    await store.putSession('s-overtaken', {
      ...expiredSession('RT-theirs'),
      accessToken: 'AT-theirs',
      accessExpiresAt: Date.now() + 3_600_000,
    });
    call.resolve(fresh);
    const res = await reply;
    expect(res.status).toBe(200);
    expect(((await res.json()) as { accessToken: string }).accessToken).toBe('AT-theirs');
    expect((await store.getSession('s-overtaken'))?.refreshToken).toBe('RT-theirs');
  });

  it('never recreates a session that was deleted while its refresh was in flight', async () => {
    await store.putSession('s-deleted', expiredSession('RT-old'));
    const reply = postJson(`${bridgeUrl}/v1/token`, { session: 's-deleted' });
    const call = await manual.nextCall();
    // As another instance handling the disconnect would.
    await store.deleteSession('s-deleted');
    call.resolve(fresh);
    expect((await reply).status).toBe(404);
    expect(await store.getSession('s-deleted')).toBeUndefined();
  });

  it('keeps the session when the rejected refresh token is no longer the stored one', async () => {
    await store.putSession('s-stale-reject', expiredSession('RT-old'));
    const reply = postJson(`${bridgeUrl}/v1/token`, { session: 's-stale-reject' });
    const call = await manual.nextCall();
    await store.putSession('s-stale-reject', {
      ...expiredSession('RT-theirs'),
      accessToken: 'AT-theirs',
      accessExpiresAt: Date.now() + 3_600_000,
    });
    call.reject(new ProviderError('invalid_grant', 'Provider rejected the grant'));
    const res = await reply;
    expect(res.status).toBe(200);
    expect(((await res.json()) as { accessToken: string }).accessToken).toBe('AT-theirs');
    expect((await store.getSession('s-stale-reject'))?.refreshToken).toBe('RT-theirs');
  });

  it('deletes the session when the provider rejects the token that is still stored', async () => {
    await store.putSession('s-rejected', expiredSession('RT-old'));
    const reply = postJson(`${bridgeUrl}/v1/token`, { session: 's-rejected' });
    (await manual.nextCall()).reject(new ProviderError('invalid_grant', 'Provider rejected the grant'));
    expect((await reply).status).toBe(401);
    expect(await store.getSession('s-rejected')).toBeUndefined();
  });

  it('treats an error that is not a ProviderError as transient', async () => {
    await store.putSession('s-thrown', expiredSession('RT-old'));
    const reply = postJson(`${bridgeUrl}/v1/token`, { session: 's-thrown' });
    (await manual.nextCall()).reject(new TypeError('adapter bug'));
    expect((await reply).status).toBe(503);
    expect((await store.getSession('s-thrown'))?.refreshToken).toBe('RT-old');
  });
});
