import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  loadProviders,
  revokeSession,
  type BridgeEvent,
  type BridgeProvider,
  type SessionRecord,
} from '@panodash/bridge-core';
import { createStore } from '../apps/bridge/src/store.ts';
import {
  deleteJson,
  EXT_REDIRECT,
  listen,
  mockProvider,
  mockWithings,
  postJson,
  startBridge,
} from './helpers/bridge.ts';

function session(overrides: Partial<SessionRecord> = {}): SessionRecord {
  return {
    provider: 'whoop',
    refreshToken: 'RT-seeded',
    accessToken: 'AT-seeded',
    accessExpiresAt: Date.now() + 3_600_000,
    createdAt: Date.now(),
    lastUsedAt: Date.now(),
    ...overrides,
  };
}

describe('WHOOP adapter: revocation and user id', () => {
  const whoop = mockProvider();
  let env: Record<string, string> = {};

  beforeAll(async () => {
    const url = await listen(whoop.server);
    env = {
      WHOOP_CLIENT_ID: 'cid',
      WHOOP_CLIENT_SECRET: 'sec',
      WHOOP_AUTH_URL: `${url}/auth`,
      WHOOP_TOKEN_URL: `${url}/token`,
      WHOOP_API_URL: `${url}/api`,
    };
  });

  afterAll(() => whoop.close());

  beforeEach(() => {
    whoop.control.failure = null;
    whoop.control.apiFailure = false;
  });

  const adapter = (extra: Record<string, string> = {}) => loadProviders({ ...env, ...extra }).get('whoop')!;

  it('revokes with the cached access token, without spending the refresh token', async () => {
    whoop.issue('RT-a', 'AT-a');
    const before = whoop.counts();
    await adapter().revoke!({ refreshToken: 'RT-a', accessToken: 'AT-a', accessExpiresAt: Date.now() + 3_600_000 });
    expect(whoop.counts().revocations - before.revocations).toBe(1);
    expect(whoop.counts().refreshes).toBe(before.refreshes);
  });

  it('refreshes first when the stored access token has expired', async () => {
    whoop.issue('RT-b', 'AT-b');
    const before = whoop.counts();
    await adapter().revoke!({ refreshToken: 'RT-b', accessToken: 'AT-b', accessExpiresAt: Date.now() - 1 });
    expect(whoop.counts().refreshes - before.refreshes).toBe(1);
    expect(whoop.counts().revocations - before.revocations).toBe(1);
  });

  it('refreshes and retries once when the provider rejects the cached access token', async () => {
    whoop.issue('RT-c', 'AT-current');
    const before = whoop.counts();
    await adapter().revoke!({
      refreshToken: 'RT-c',
      accessToken: 'AT-superseded',
      accessExpiresAt: Date.now() + 3_600_000,
    });
    expect(whoop.counts().refreshes - before.refreshes).toBe(1);
    expect(whoop.counts().revocations - before.revocations).toBe(1);
  });

  it('counts a grant the provider already considers dead as revoked', async () => {
    whoop.issue('RT-current', 'AT-current');
    const before = whoop.counts();
    await expect(adapter().revoke!({ refreshToken: 'RT-long-gone' })).resolves.toBeUndefined();
    expect(whoop.counts().revocations).toBe(before.revocations);
  });

  it('throws when revocation cannot be confirmed', async () => {
    whoop.issue('RT-d', 'AT-d');
    whoop.control.apiFailure = true;
    await expect(
      adapter().revoke!({ refreshToken: 'RT-d', accessToken: 'AT-d', accessExpiresAt: Date.now() + 3_600_000 }),
    ).rejects.toThrow('WHOOP revocation failed (HTTP 500)');
  });

  it('does not ask for the profile scope or look the user up by default', async () => {
    const before = whoop.counts().profileLookups;
    const authUrl = new URL(adapter().buildAuthUrl({ redirectUri: 'http://localhost/cb', state: 's' }));
    expect(authUrl.searchParams.get('scope')).toBe('offline read:recovery read:cycles read:sleep');
    const tokens = await adapter().exchangeCode({ code: 'c', redirectUri: 'http://localhost/cb' });
    expect(tokens.providerUserId).toBeUndefined();
    expect(whoop.counts().profileLookups).toBe(before);
  });

  it('records the user id when the operator opts in, and fails the connect if it cannot', async () => {
    const identifying = adapter({ WHOOP_IDENTIFY_USERS: 'true' });
    const authUrl = new URL(identifying.buildAuthUrl({ redirectUri: 'http://localhost/cb', state: 's' }));
    expect(authUrl.searchParams.get('scope')).toBe('offline read:recovery read:cycles read:sleep read:profile');
    const tokens = await identifying.exchangeCode({ code: 'c', redirectUri: 'http://localhost/cb' });
    expect(tokens.providerUserId).toBe('10129');

    whoop.control.apiFailure = true;
    await expect(identifying.exchangeCode({ code: 'c', redirectUri: 'http://localhost/cb' })).rejects.toThrow(
      'WHOOP profile lookup failed (HTTP 500)',
    );
  });
});

describe('Withings adapter: revocation and user id', () => {
  const withings = mockWithings('wcid', 'wsec');
  let adapter: BridgeProvider;

  beforeAll(async () => {
    const url = await listen(withings.server);
    adapter = loadProviders({
      WITHINGS_CLIENT_ID: 'wcid',
      WITHINGS_CLIENT_SECRET: 'wsec',
      WITHINGS_TOKEN_URL: `${url}/token`,
      WITHINGS_SIGNATURE_URL: `${url}/signature`,
    }).get('withings')!;
  });

  afterAll(() => withings.close());

  beforeEach(() => {
    withings.control.revokeStatus = 0;
    withings.revoked.length = 0;
  });

  it('returns the user id with the tokens, on exchange and on refresh', async () => {
    const exchanged = await adapter.exchangeCode({ code: 'c', redirectUri: 'http://localhost/cb' });
    expect(exchanged.providerUserId).toBe('363');
    const refreshed = await adapter.refresh({ refreshToken: exchanged.refreshToken! });
    expect(refreshed.providerUserId).toBe('363');
  });

  it('revokes with a correctly signed call and a fresh nonce', async () => {
    withings.issue('WRT-a');
    const before = withings.counts().refreshes;
    await adapter.revoke!({ refreshToken: 'WRT-a', providerUserId: '363' });
    expect(withings.revoked).toEqual(['363']);
    expect(withings.counts().refreshes).toBe(before);
  });

  it('refreshes to learn the user id for sessions stored without one', async () => {
    withings.issue('WRT-b');
    const before = withings.counts().refreshes;
    await adapter.revoke!({ refreshToken: 'WRT-b' });
    expect(withings.counts().refreshes - before).toBe(1);
    expect(withings.revoked).toEqual(['363']);
  });

  it('counts a dead grant as revoked when there is no user id to revoke by', async () => {
    withings.issue('WRT-current');
    await expect(adapter.revoke!({ refreshToken: 'WRT-long-gone' })).resolves.toBeUndefined();
    expect(withings.revoked).toEqual([]);
  });

  it('throws when the signed revocation is refused, whatever the status', async () => {
    withings.issue('WRT-c');
    // 401 would mean a dead grant on a token call; on a signed call it is
    // about the client, so the revocation must not be reported as done.
    withings.control.revokeStatus = 401;
    await expect(adapter.revoke!({ refreshToken: 'WRT-c', providerUserId: '363' })).rejects.toThrow('Withings error 401');
    expect(withings.revoked).toEqual([]);
  });
});

describe('disconnect revokes the grant upstream', () => {
  const whoop = mockProvider();
  const store = createStore();
  const events: BridgeEvent[] = [];
  const errors: string[] = [];
  let providers: Map<string, BridgeProvider>;
  let bridgeUrl = '';
  let closeBridge: () => Promise<void>;

  beforeAll(async () => {
    const url = await listen(whoop.server);
    providers = loadProviders({
      WHOOP_CLIENT_ID: 'cid',
      WHOOP_CLIENT_SECRET: 'sec',
      WHOOP_AUTH_URL: `${url}/auth`,
      WHOOP_TOKEN_URL: `${url}/token`,
      WHOOP_API_URL: `${url}/api`,
      WHOOP_IDENTIFY_USERS: '1',
    });
    const bridge = await startBridge((baseUrl) => ({
      baseUrl,
      providers,
      store,
      rateLimitPerMinute: Infinity,
      onEvent: (event) => events.push(event),
      onError: (error) => errors.push(error instanceof Error ? error.message : String(error)),
    }));
    bridgeUrl = bridge.url;
    closeBridge = bridge.close;
  });

  afterAll(async () => {
    await closeBridge();
    whoop.close();
  });

  beforeEach(() => {
    whoop.control.apiFailure = false;
    whoop.control.delayMs = 0;
    events.length = 0;
    errors.length = 0;
  });

  it('stores the provider user id at connect, then revokes and deletes on disconnect', async () => {
    const start = (await (
      await postJson(`${bridgeUrl}/v1/auth/whoop/start`, { extensionRedirect: EXT_REDIRECT })
    ).json()) as { authUrl: string; session: string };
    const state = new URL(start.authUrl).searchParams.get('state') ?? '';
    const callback = await fetch(`${bridgeUrl}/v1/auth/whoop/callback?code=c1&state=${encodeURIComponent(state)}`, {
      redirect: 'manual',
    });
    expect(new URL(callback.headers.get('location') ?? '').searchParams.get('bridge')).toBe('ok');
    expect((await store.getSession(start.session))?.providerUserId).toBe('10129');

    const before = whoop.counts().revocations;
    const res = await deleteJson(`${bridgeUrl}/v1/session`, { session: start.session });
    expect(res.status).toBe(200);
    expect(whoop.counts().revocations - before).toBe(1);
    expect(await store.getSession(start.session)).toBeUndefined();
    expect(events).toContainEqual({
      type: 'session_deleted',
      provider: 'whoop',
      cause: 'disconnect',
      revokedUpstream: true,
    });
  });

  it('still deletes the session and answers 200 when the provider cannot be reached', async () => {
    whoop.issue('RT-seeded', 'AT-seeded');
    await store.putSession('s-unreachable', session());
    whoop.control.apiFailure = true;
    const res = await deleteJson(`${bridgeUrl}/v1/session`, { session: 's-unreachable' });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    expect(await store.getSession('s-unreachable')).toBeUndefined();
    expect(errors).toEqual(['WHOOP revocation failed (HTTP 500)']);
    expect(events).toContainEqual({
      type: 'session_deleted',
      provider: 'whoop',
      cause: 'disconnect',
      revokedUpstream: false,
    });
  });

  it('waits for an in-flight refresh so it revokes the tokens that refresh stored', async () => {
    whoop.issue('RT-seeded', 'AT-seeded');
    await store.putSession('s-racing', session({ accessExpiresAt: Date.now() - 1 }));
    whoop.control.delayMs = 150;
    const before = whoop.counts();
    const token = postJson(`${bridgeUrl}/v1/token`, { session: 's-racing' });
    await new Promise((resolve) => setTimeout(resolve, 40));
    const res = await deleteJson(`${bridgeUrl}/v1/session`, { session: 's-racing' });
    expect(res.status).toBe(200);
    expect((await token).status).toBe(200);
    // One refresh (the token request's own), then a revocation that the
    // provider accepted: a revoke with the spent tokens would need a second.
    expect(whoop.counts().refreshes - before.refreshes).toBe(1);
    expect(whoop.counts().revocations - before.revocations).toBe(1);
    expect(await store.getSession('s-racing')).toBeUndefined();
  });

  it('is a quiet no-op for an unknown session', async () => {
    const before = whoop.counts().revocations;
    const res = await deleteJson(`${bridgeUrl}/v1/session`, { session: 'never-existed' });
    expect(res.status).toBe(200);
    expect(whoop.counts().revocations).toBe(before);
    expect(events.filter((event) => event.type === 'session_deleted')).toEqual([]);
  });

  it('exposes the same teardown to operators as revokeSession', async () => {
    whoop.issue('RT-seeded', 'AT-seeded');
    await store.putSession('s-operator', session());
    expect(await revokeSession({ store, providers }, 's-operator')).toEqual({
      found: true,
      provider: 'whoop',
      revokedUpstream: true,
    });
    expect(await store.getSession('s-operator')).toBeUndefined();
    expect(await revokeSession({ store, providers }, 's-operator')).toEqual({ found: false, revokedUpstream: false });

    const noRevoke = new Map([['whoop', { ...providers.get('whoop')!, revoke: undefined }]]);
    await store.putSession('s-no-revoke', session());
    expect(await revokeSession({ store, providers: noRevoke }, 's-no-revoke')).toEqual({
      found: true,
      provider: 'whoop',
      revokedUpstream: false,
    });
    expect(await store.getSession('s-no-revoke')).toBeUndefined();
  });
});
