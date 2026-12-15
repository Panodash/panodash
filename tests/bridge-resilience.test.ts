import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { IncomingMessage } from 'node:http';
import {
  clientAddress,
  loadProviders,
  ProviderError,
  type SessionRecord,
  type Store,
} from '@panodash/bridge-core';
import { createStore } from '../apps/bridge/src/store.ts';
import { EXT_REDIRECT, listen, mockProvider, postJson, startBridge } from './helpers/bridge.ts';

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

describe('token refresh under failure and concurrency', () => {
  const provider = mockProvider();
  const store = createStore();
  const errors: string[] = [];
  let bridgeUrl = '';
  let closeBridge: () => Promise<void>;

  beforeAll(async () => {
    const providerUrl = await listen(provider.server);
    const bridge = await startBridge((baseUrl) => ({
      baseUrl,
      providers: loadProviders(
        {
          WHOOP_CLIENT_ID: 'cid',
          WHOOP_CLIENT_SECRET: 'sec',
          WHOOP_AUTH_URL: `${providerUrl}/auth`,
          WHOOP_TOKEN_URL: `${providerUrl}/token`,
        },
        { timeoutMs: 250 },
      ),
      store,
      rateLimitPerMinute: Infinity,
      onError: (error) => errors.push(error instanceof Error ? error.message : String(error)),
    }));
    bridgeUrl = bridge.url;
    closeBridge = bridge.close;
  });

  afterAll(async () => {
    await closeBridge();
    provider.close();
  });

  beforeEach(() => {
    provider.control.failure = null;
    provider.control.delayMs = 0;
    errors.length = 0;
  });

  it('keeps the session and answers 503 when the provider has an outage', async () => {
    provider.issue('RT-outage');
    await store.putSession('s-outage', expiredSession('RT-outage'));
    provider.control.failure = 'http500';
    const res = await postJson(`${bridgeUrl}/v1/token`, { session: 's-outage' });
    expect(res.status).toBe(503);
    expect(res.headers.get('retry-after')).toBe('30');
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.code).toBe('provider_unavailable');
    expect(JSON.stringify(body)).not.toContain('upstream-secret-detail');
    expect((await store.getSession('s-outage'))?.refreshToken).toBe('RT-outage');
    expect(errors).toEqual(['Provider token endpoint failed (HTTP 500)']);

    // The same session works again once the provider recovers.
    provider.control.failure = null;
    const retry = await postJson(`${bridgeUrl}/v1/token`, { session: 's-outage' });
    expect(retry.status).toBe(200);
  });

  it('keeps the session when the provider does not answer in time', async () => {
    provider.issue('RT-hang');
    await store.putSession('s-hang', expiredSession('RT-hang'));
    provider.control.failure = 'hang';
    const res = await postJson(`${bridgeUrl}/v1/token`, { session: 's-hang' });
    expect(res.status).toBe(503);
    expect(await store.getSession('s-hang')).toBeDefined();
    expect(errors).toEqual(['Provider token endpoint timed out']);
  });

  it('deletes the session only when the provider rejects the grant itself', async () => {
    provider.issue('RT-current');
    await store.putSession('s-dead', expiredSession('RT-revoked'));
    const res = await postJson(`${bridgeUrl}/v1/token`, { session: 's-dead' });
    expect(res.status).toBe(401);
    expect(await store.getSession('s-dead')).toBeUndefined();
    expect(errors).toEqual([]);
  });

  it('spends a rotating refresh token once for a burst of concurrent requests', async () => {
    provider.issue('RT-burst');
    await store.putSession('s-burst', expiredSession('RT-burst'));
    provider.control.delayMs = 50;
    const before = provider.counts().refreshes;
    const replies = await Promise.all(
      Array.from({ length: 20 }, () => postJson(`${bridgeUrl}/v1/token`, { session: 's-burst' })),
    );
    expect(replies.map((res) => res.status)).toEqual(Array(20).fill(200));
    const tokens = await Promise.all(replies.map(async (res) => ((await res.json()) as { accessToken: string }).accessToken));
    expect(new Set(tokens).size).toBe(1);
    expect(provider.counts().refreshes - before).toBe(1);
    // The session survived: a second spend would have been invalid_grant.
    expect(await store.getSession('s-burst')).toBeDefined();
  });

  it('reports a failed code exchange with a fixed message', async () => {
    const start = (await (
      await postJson(`${bridgeUrl}/v1/auth/whoop/start`, { extensionRedirect: EXT_REDIRECT })
    ).json()) as { authUrl: string };
    const state = new URL(start.authUrl).searchParams.get('state') ?? '';
    provider.control.failure = 'http500';
    const res = await fetch(`${bridgeUrl}/v1/auth/whoop/callback?code=c1&state=${encodeURIComponent(state)}`, {
      redirect: 'manual',
    });
    expect(res.status).toBe(302);
    const location = new URL(res.headers.get('location') ?? '');
    expect(location.searchParams.get('bridge')).toBe('error');
    expect(location.searchParams.get('message')).toBe('Token exchange failed');
  });

  it('never reflects a provider-supplied error into the extension redirect', async () => {
    const start = (await (
      await postJson(`${bridgeUrl}/v1/auth/whoop/start`, { extensionRedirect: EXT_REDIRECT })
    ).json()) as { authUrl: string };
    const state = new URL(start.authUrl).searchParams.get('state') ?? '';
    const res = await fetch(
      `${bridgeUrl}/v1/auth/whoop/callback?error=${encodeURIComponent('<b>injected</b>')}&state=${encodeURIComponent(state)}`,
      { redirect: 'manual' },
    );
    const location = new URL(res.headers.get('location') ?? '');
    expect(location.searchParams.get('message')).toBe('Authorization did not complete');
  });

  it('rejects malformed and oversized bodies without a 500', async () => {
    const malformed = await fetch(`${bridgeUrl}/v1/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{not json',
    });
    expect(malformed.status).toBe(400);
    const array = await postJson(`${bridgeUrl}/v1/token`, ['session']);
    expect(array.status).toBe(400);
    const oversized = await postJson(`${bridgeUrl}/v1/token`, { session: 'x'.repeat(20_000) });
    expect(oversized.status).toBe(413);
    expect(errors).toEqual([]);
  });
});

describe('store writes on the token hot path', () => {
  const backing = createStore();
  const writes: string[] = [];
  const store: Store = {
    ...backing,
    putSession: async (id, record) => {
      writes.push('put');
      await backing.putSession(id, record);
    },
    touchSession: async (id, at) => {
      writes.push('touch');
      await backing.touchSession!(id, at);
    },
  };
  let bridgeUrl = '';
  let closeBridge: () => Promise<void>;

  beforeAll(async () => {
    const bridge = await startBridge((baseUrl) => ({
      baseUrl,
      providers: loadProviders({ WHOOP_CLIENT_ID: 'cid', WHOOP_CLIENT_SECRET: 'sec' }),
      store,
      rateLimitPerMinute: Infinity,
    }));
    bridgeUrl = bridge.url;
    closeBridge = bridge.close;
  });

  afterAll(() => closeBridge());

  it('serves a cached token without writing, and records activity at most every few minutes', async () => {
    await backing.putSession('s-cached', {
      provider: 'whoop',
      refreshToken: 'RT',
      accessToken: 'AT',
      accessExpiresAt: Date.now() + 3_600_000,
      createdAt: Date.now(),
      lastUsedAt: Date.now(),
    });
    for (let i = 0; i < 5; i += 1) {
      const res = await postJson(`${bridgeUrl}/v1/token`, { session: 's-cached' });
      expect(res.status).toBe(200);
    }
    expect(writes).toEqual([]);

    const stale = (await backing.getSession('s-cached'))!;
    await backing.putSession('s-cached', { ...stale, lastUsedAt: Date.now() - 10 * 60 * 1000 });
    await postJson(`${bridgeUrl}/v1/token`, { session: 's-cached' });
    await postJson(`${bridgeUrl}/v1/token`, { session: 's-cached' });
    expect(writes).toEqual(['touch']);
    expect((await backing.getSession('s-cached'))!.refreshToken).toBe('RT');
  });
});

describe('error redaction', () => {
  it('answers 500 with a fixed body and hands the real error to the operator', async () => {
    const seen: { message: string; route: string }[] = [];
    const store: Store = {
      ...createStore(),
      getSession: async () => {
        throw new Error('connection string postgres://user:hunter2@db/prod');
      },
    };
    const bridge = await startBridge((baseUrl) => ({
      baseUrl,
      providers: loadProviders({ WHOOP_CLIENT_ID: 'cid', WHOOP_CLIENT_SECRET: 'sec' }),
      store,
      onError: (error, info) => seen.push({ message: (error as Error).message, route: info.route }),
    }));
    try {
      const res = await postJson(`${bridge.url}/v1/token`, { session: 'whatever' });
      expect(res.status).toBe(500);
      expect(await res.json()).toEqual({ error: 'Internal error' });
      expect(seen).toEqual([{ message: 'connection string postgres://user:hunter2@db/prod', route: 'token' }]);
    } finally {
      await bridge.close();
    }
  });

  it('builds provider errors from fixed text only', () => {
    const error = new ProviderError('transient', 'Provider token endpoint failed (HTTP 502)');
    expect(error.kind).toBe('transient');
    expect(error.name).toBe('ProviderError');
  });
});

describe('rate limiting behind a proxy', () => {
  const hit = (url: string, forwardedFor?: string) =>
    fetch(`${url}/v1/providers`, { headers: forwardedFor ? { 'X-Forwarded-For': forwardedFor } : {} });

  it('gives each forwarded client its own bucket and ignores spoofed entries', async () => {
    const bridge = await startBridge((baseUrl) => ({
      baseUrl,
      providers: loadProviders({ WHOOP_CLIENT_ID: 'cid', WHOOP_CLIENT_SECRET: 'sec' }),
      store: createStore(),
      rateLimitPerMinute: 2,
      trustProxy: 1,
    }));
    try {
      expect((await hit(bridge.url, '203.0.113.1')).status).toBe(200);
      expect((await hit(bridge.url, '203.0.113.1')).status).toBe(200);
      const limited = await hit(bridge.url, '203.0.113.1');
      expect(limited.status).toBe(429);
      expect(Number(limited.headers.get('retry-after'))).toBeGreaterThan(0);

      // A second client is unaffected by the first one's bucket.
      expect((await hit(bridge.url, '203.0.113.2')).status).toBe(200);

      // Rotating a client-supplied left entry does not earn a fresh bucket.
      expect((await hit(bridge.url, '10.0.0.1, 203.0.113.1')).status).toBe(429);
      expect((await hit(bridge.url, '10.0.0.2, 203.0.113.1')).status).toBe(429);

      // Liveness keeps answering for a throttled client.
      const health = await fetch(`${bridge.url}/healthz`, { headers: { 'X-Forwarded-For': '203.0.113.1' } });
      expect(health.status).toBe(200);
    } finally {
      await bridge.close();
    }
  });

  it('shares one bucket across forwarded clients when no proxy is trusted', async () => {
    const bridge = await startBridge((baseUrl) => ({
      baseUrl,
      providers: loadProviders({ WHOOP_CLIENT_ID: 'cid', WHOOP_CLIENT_SECRET: 'sec' }),
      store: createStore(),
      rateLimitPerMinute: 2,
    }));
    try {
      expect((await hit(bridge.url, '203.0.113.1')).status).toBe(200);
      expect((await hit(bridge.url, '203.0.113.2')).status).toBe(200);
      expect((await hit(bridge.url, '203.0.113.3')).status).toBe(429);
    } finally {
      await bridge.close();
    }
  });

  it('resolves the client address from the trusted part of the chain', () => {
    const request = (headers: Record<string, string>) =>
      ({ headers, socket: { remoteAddress: '10.9.9.9' } }) as unknown as IncomingMessage;
    const chain = request({ 'x-forwarded-for': '198.51.100.7, 203.0.113.5, 172.71.0.1, 10.0.0.4' });
    expect(clientAddress(chain)).toBe('10.9.9.9');
    expect(clientAddress(chain, 1)).toBe('10.0.0.4');
    expect(clientAddress(chain, 3)).toBe('203.0.113.5');
    expect(clientAddress(chain, 9)).toBe('198.51.100.7');
    expect(clientAddress(request({}), 2)).toBe('10.9.9.9');
    expect(clientAddress(request({ 'cf-connecting-ip': '203.0.113.5' }), { header: 'CF-Connecting-IP' })).toBe(
      '203.0.113.5',
    );
    expect(clientAddress(request({}), { header: 'cf-connecting-ip' })).toBe('10.9.9.9');
  });
});
