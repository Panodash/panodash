import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  approvePairing,
  createBridgeServer,
  denyPairing,
  loadProviders,
  readPairing,
  type BridgeConfig,
  type BridgeEvent,
  type SessionAuthorizationContext,
  type SessionAuthorizationDecision,
} from '@panodash/bridge-core';
import { createStore } from '../apps/bridge/src/store.ts';
import { EXT_REDIRECT, listen, mockProvider, postJson, startBridge } from './helpers/bridge.ts';

function pkce() {
  const codeVerifier = randomBytes(32).toString('base64url');
  const codeChallenge = createHash('sha256').update(codeVerifier).digest('base64url');
  return { codeVerifier, codeChallenge };
}

async function json(res: Response | Promise<Response>): Promise<Record<string, unknown>> {
  return (await (await res).json()) as Record<string, unknown>;
}

/** Follow the provider callback for a started flow, as the auth window would. */
async function callback(bridgeUrl: string, authUrl: string, query = 'code=c1'): Promise<URL> {
  const state = new URL(authUrl).searchParams.get('state') ?? '';
  const res = await fetch(`${bridgeUrl}/v1/auth/whoop/callback?${query}&state=${encodeURIComponent(state)}`, {
    redirect: 'manual',
  });
  expect(res.status).toBe(302);
  return new URL(res.headers.get('location') ?? '');
}

async function eventually(check: () => boolean): Promise<void> {
  for (let i = 0; i < 200 && !check(); i += 1) await new Promise((resolve) => setTimeout(resolve, 5));
  expect(check()).toBe(true);
}

/** A bridge on a file-backed store, so a test can read exactly what an
 * operator's database would hold. */
async function fixture(configure: (base: BridgeConfig) => BridgeConfig = (base) => base) {
  const whoop = mockProvider();
  const dir = mkdtempSync(join(tmpdir(), 'panodash-v2-'));
  const file = join(dir, 'sessions.json');
  const store = createStore(file);
  const events: BridgeEvent[] = [];
  const errors: string[] = [];
  const providerUrl = await listen(whoop.server);
  const bridge = await startBridge((baseUrl) =>
    configure({
      baseUrl,
      providers: loadProviders({
        WHOOP_CLIENT_ID: 'cid',
        WHOOP_CLIENT_SECRET: 'sec',
        WHOOP_AUTH_URL: `${providerUrl}/auth`,
        WHOOP_TOKEN_URL: `${providerUrl}/token`,
        WHOOP_API_URL: `${providerUrl}/api`,
        WITHINGS_CLIENT_ID: 'wcid',
        WITHINGS_CLIENT_SECRET: 'wsec',
      }),
      store,
      rateLimitPerMinute: Infinity,
      onEvent: (event) => events.push(event),
      onError: (error) => errors.push(error instanceof Error ? error.message : String(error)),
    }),
  );
  return {
    whoop,
    store,
    events,
    errors,
    url: bridge.url,
    stored: () =>
      JSON.parse(readFileSync(file, 'utf8')) as {
        sessions: Record<string, { subject?: string }>;
        pending: Record<string, unknown>;
        pairings: Record<string, unknown>;
      },
    storedText: () => readFileSync(file, 'utf8'),
    close: async () => {
      await bridge.close();
      whoop.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

describe('protocol v2 without pairing (a personal bridge)', () => {
  let f: Awaited<ReturnType<typeof fixture>>;

  beforeAll(async () => {
    f = await fixture();
  });
  afterAll(() => f.close());
  beforeEach(() => {
    f.events.length = 0;
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  const start = (body: Record<string, unknown>) => postJson(`${f.url}/v2/auth/whoop/start`, body);

  it('advertises both protocol versions and no pairing', async () => {
    expect(await json(fetch(`${f.url}/v1/providers`))).toEqual({
      providers: ['whoop', 'withings'],
      protocols: [1, 2],
      pairing: 'none',
    });
  });

  it('connects with PKCE and never puts the session handle in a URL', async () => {
    const { codeVerifier, codeChallenge } = pkce();
    const started = await json(start({ extensionRedirect: EXT_REDIRECT, codeChallenge }));
    expect(Object.keys(started)).toEqual(['authUrl']);

    const redirect = await callback(f.url, String(started.authUrl));
    expect(redirect.origin + redirect.pathname).toBe(EXT_REDIRECT);
    expect(redirect.searchParams.get('bridge')).toBe('ok');
    expect(redirect.searchParams.get('session')).toBeNull();
    const code = redirect.searchParams.get('code') ?? '';
    expect(code.length).toBeGreaterThan(30);
    // The store keeps a hash of the code, never the code.
    expect(f.storedText()).not.toContain(code);

    const completed = await postJson(`${f.url}/v2/auth/complete`, { code, codeVerifier });
    expect(completed.status).toBe(200);
    const { session, provider } = (await completed.json()) as { session: string; provider: string };
    expect(provider).toBe('whoop');
    expect(redirect.toString()).not.toContain(session);
    expect(String(started.authUrl)).not.toContain(session);

    expect((await postJson(`${f.url}/v1/token`, { session })).status).toBe(200);
    expect(f.events.filter((event) => event.type.startsWith('auth_'))).toEqual([
      { type: 'auth_started', provider: 'whoop', protocol: 2 },
      { type: 'auth_completed', provider: 'whoop', protocol: 2 },
    ]);
    expect(JSON.stringify(f.events)).not.toContain(code);

    // The code is single-use, even for the extension that earned it.
    const replay = await postJson(`${f.url}/v2/auth/complete`, { code, codeVerifier });
    expect(replay.status).toBe(400);
    expect(await replay.json()).toMatchObject({ code: 'invalid_code' });
    expect((await postJson(`${f.url}/v1/token`, { session })).status).toBe(200);
  });

  it('refuses a code without the verifier that started the flow, and ends the grant', async () => {
    const { codeChallenge } = pkce();
    const started = await json(start({ extensionRedirect: EXT_REDIRECT, codeChallenge }));
    const code = (await callback(f.url, String(started.authUrl))).searchParams.get('code') ?? '';
    const sessionsBefore = Object.keys(f.stored().sessions).length;
    const revocationsBefore = f.whoop.counts().revocations;

    const stolen = await postJson(`${f.url}/v2/auth/complete`, { code, codeVerifier: pkce().codeVerifier });
    expect(stolen.status).toBe(400);
    expect(await stolen.json()).toMatchObject({ code: 'invalid_code' });
    // The session the code pointed at is gone, and revoked upstream.
    expect(Object.keys(f.stored().sessions).length).toBe(sessionsBefore - 1);
    expect(f.whoop.counts().revocations - revocationsBefore).toBe(1);
    expect(f.events).toContainEqual({ type: 'auth_failed', provider: 'whoop', reason: 'verifier_mismatch' });
  });

  it('expires an unredeemed code after two minutes', async () => {
    const { codeVerifier, codeChallenge } = pkce();
    const started = await json(start({ extensionRedirect: EXT_REDIRECT, codeChallenge }));
    const code = (await callback(f.url, String(started.authUrl))).searchParams.get('code') ?? '';
    const sessionsBefore = Object.keys(f.stored().sessions).length;
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 2 * 60 * 1000 + 1000 });
    const late = await postJson(`${f.url}/v2/auth/complete`, { code, codeVerifier });
    expect(late.status).toBe(400);
    expect(f.events).toContainEqual({ type: 'auth_failed', provider: 'whoop', reason: 'code_expired' });
    expect(Object.keys(f.stored().sessions).length).toBe(sessionsBefore - 1);
  });

  it('does not let an OAuth state stand in for a one-time code', async () => {
    const { codeVerifier, codeChallenge } = pkce();
    const started = await json(start({ extensionRedirect: EXT_REDIRECT, codeChallenge }));
    const state = new URL(String(started.authUrl)).searchParams.get('state') ?? '';
    expect((await postJson(`${f.url}/v2/auth/complete`, { code: state, codeVerifier })).status).toBe(400);
    // The flow itself is untouched by the attempt.
    const redirect = await callback(f.url, String(started.authUrl));
    expect(redirect.searchParams.get('bridge')).toBe('ok');
  });

  it('validates start and complete requests', async () => {
    const { codeChallenge } = pkce();
    expect((await start({ extensionRedirect: EXT_REDIRECT })).status).toBe(400);
    expect((await start({ extensionRedirect: EXT_REDIRECT, codeChallenge: 'too-short' })).status).toBe(400);
    expect((await start({ extensionRedirect: 'https://evil.example.com/', codeChallenge })).status).toBe(400);
    expect(
      (await postJson(`${f.url}/v2/auth/nope/start`, { extensionRedirect: EXT_REDIRECT, codeChallenge })).status,
    ).toBe(404);
    for (const body of [{}, { code: 5 }, { code: 'unknown', codeVerifier: 'x' }]) {
      expect((await postJson(`${f.url}/v2/auth/complete`, body)).status).toBe(400);
    }
  });

  it('reports a provider-side failure through the redirect, as in v1', async () => {
    const { codeChallenge } = pkce();
    const started = await json(start({ extensionRedirect: EXT_REDIRECT, codeChallenge }));
    const redirect = await callback(f.url, String(started.authUrl), 'error=access_denied');
    expect(redirect.searchParams.get('bridge')).toBe('error');
    expect(redirect.searchParams.get('message')).toBe('Authorization was denied');
    expect(redirect.searchParams.get('code')).toBeNull();
  });

  it('keeps serving protocol v1 next to v2', async () => {
    const started = await json(postJson(`${f.url}/v1/auth/whoop/start`, { extensionRedirect: EXT_REDIRECT }));
    const redirect = await callback(f.url, String(started.authUrl));
    expect(redirect.searchParams.get('session')).toBe(started.session);
    expect(redirect.searchParams.get('code')).toBeNull();
  });

  it('has no pairing endpoint, and rejects a pairing it did not ask for', async () => {
    const { codeChallenge } = pkce();
    const pairing = await postJson(`${f.url}/v2/pairings`, { provider: 'whoop', codeChallenge });
    expect(pairing.status).toBe(404);
    expect(await pairing.json()).toMatchObject({ code: 'pairing_not_supported' });
    const started = await start({ extensionRedirect: EXT_REDIRECT, codeChallenge, pairing: 'something' });
    expect(started.status).toBe(400);
    expect(await started.json()).toMatchObject({ code: 'pairing_not_supported' });
  });
});

describe('protocol v2 with pairing (a hosted bridge)', () => {
  let f: Awaited<ReturnType<typeof fixture>>;
  const seen: Pick<SessionAuthorizationContext, 'phase' | 'subject'>[] = [];
  let decide: (context: SessionAuthorizationContext) => SessionAuthorizationDecision = () => ({ authorized: true });

  beforeAll(async () => {
    f = await fixture((base) => ({
      ...base,
      pairing: {
        verificationUrl: 'https://accounts.example.com/connect?source=extension',
        updateUrl: 'https://example.com/update',
      },
      authorizeSession: async (context) => {
        seen.push({ phase: context.phase, subject: context.subject });
        return decide(context);
      },
    }));
  });
  afterAll(() => f.close());
  beforeEach(() => {
    f.events.length = 0;
    f.errors.length = 0;
    seen.length = 0;
    decide = () => ({ authorized: true });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  async function pair(provider = 'whoop') {
    const keys = pkce();
    const res = await postJson(`${f.url}/v2/pairings`, { provider, codeChallenge: keys.codeChallenge });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      pairing: string;
      verificationUrl: string;
      userCode: string;
      expiresAt: number;
    };
    const token = new URL(body.verificationUrl).searchParams.get('token') ?? '';
    return { ...keys, ...body, token };
  }

  const start = (pairing: Awaited<ReturnType<typeof pair>>, overrides: Record<string, unknown> = {}) =>
    postJson(`${f.url}/v2/auth/whoop/start`, {
      extensionRedirect: EXT_REDIRECT,
      codeChallenge: pairing.codeChallenge,
      pairing: pairing.pairing,
      ...overrides,
    });

  it('advertises that pairing is required', async () => {
    expect(await json(fetch(`${f.url}/v1/providers`))).toMatchObject({ protocols: [1, 2], pairing: 'required' });
  });

  it('sends extensions that only speak v1 to the update notice', async () => {
    const res = await postJson(`${f.url}/v1/auth/whoop/start`, { extensionRedirect: EXT_REDIRECT });
    expect(res.status).toBe(402);
    expect(await res.json()).toEqual({
      error: 'This bridge needs a newer version of Panodash — update the extension, then connect again',
      code: 'activation_required',
      activationUrl: 'https://example.com/update',
    });
  });

  it('creates a pairing whose URL token cannot be turned into the handle, and stores neither', async () => {
    const pairing = await pair();
    expect(pairing.pairing.length).toBeGreaterThan(30);
    expect(pairing.userCode).toMatch(/^[BCDFGHJKMNPQRSTVWXZ2-9]{4}-[BCDFGHJKMNPQRSTVWXZ2-9]{4}$/);
    expect(pairing.expiresAt - Date.now()).toBeGreaterThan(29 * 60 * 1000);
    const url = new URL(pairing.verificationUrl);
    expect(url.origin + url.pathname).toBe('https://accounts.example.com/connect');
    expect(url.searchParams.get('source')).toBe('extension');
    expect(pairing.token).not.toBe('');
    expect(pairing.verificationUrl).not.toContain(pairing.pairing);
    expect(f.storedText()).not.toContain(pairing.pairing);
    expect(f.storedText()).not.toContain(pairing.token);
    expect(f.events).toContainEqual({ type: 'pairing_created', provider: 'whoop' });
    for (const secret of [pairing.pairing, pairing.token, pairing.userCode]) {
      expect(JSON.stringify(f.events)).not.toContain(secret);
    }

    // The handle is not a verification token, and the token is not a handle.
    expect(await readPairing(f, pairing.pairing)).toBeUndefined();
    expect(await approvePairing(f, pairing.pairing, 'account-7')).toBe(false);
    expect((await start(pairing, { pairing: pairing.token })).status).toBe(410);
  });

  it('waits for the account page, then connects for the approved subject', async () => {
    const pairing = await pair();
    const early = await start(pairing);
    expect(early.status).toBe(409);
    expect(await early.json()).toMatchObject({ code: 'pairing_pending' });

    // What the operator's page does: show the pairing, then approve it.
    expect(await readPairing(f, pairing.token)).toEqual({
      provider: 'whoop',
      userCode: pairing.userCode,
      status: 'pending',
      expiresAt: pairing.expiresAt,
    });
    expect(await approvePairing(f, pairing.token, 'account-7')).toBe(true);
    expect(await approvePairing(f, pairing.token, 'account-8')).toBe(false);
    expect(await denyPairing(f, pairing.token)).toBe(false);
    expect((await readPairing(f, pairing.token))?.status).toBe('approved');

    const started = await json(start(pairing));
    expect(Object.keys(started)).toEqual(['authUrl']);
    const code = (await callback(f.url, String(started.authUrl))).searchParams.get('code') ?? '';
    const completed = await json(
      postJson(`${f.url}/v2/auth/complete`, { code, codeVerifier: pairing.codeVerifier }),
    );
    const session = String(completed.session);
    expect(f.stored().sessions[session].subject).toBe('account-7');
    expect((await postJson(`${f.url}/v1/token`, { session })).status).toBe(200);
    expect(seen).toEqual([
      { phase: 'start', subject: 'account-7' },
      { phase: 'token', subject: 'account-7' },
    ]);

    // One pairing, one session.
    expect(await readPairing(f, pairing.token)).toBeUndefined();
    const again = await start(pairing);
    expect(again.status).toBe(410);
    expect(await again.json()).toMatchObject({ code: 'pairing_expired' });
  });

  it('lets the user reopen a consent window they closed, but yields one session', async () => {
    const pairing = await pair();
    await approvePairing(f, pairing.token, 'account-7');
    const abandoned = await json(start(pairing));
    const retried = await json(start(pairing));
    expect((await callback(f.url, String(retried.authUrl))).searchParams.get('bridge')).toBe('ok');

    const before = f.whoop.counts().revocations;
    const sessions = Object.keys(f.stored().sessions).length;
    const late = await callback(f.url, String(abandoned.authUrl));
    expect(late.searchParams.get('bridge')).toBe('error');
    expect(late.searchParams.get('message')).toBe('This pairing was already used — connect again');
    expect(Object.keys(f.stored().sessions).length).toBe(sessions);
    expect(f.events).toContainEqual({ type: 'auth_failed', provider: 'whoop', reason: 'pairing_unavailable' });
    // The grant the second consent created is not left live at the provider.
    await eventually(() => f.whoop.counts().revocations - before === 1);
  });

  it('refuses a start with no pairing, an unknown one, or one for another connection', async () => {
    const pairing = await pair();
    await approvePairing(f, pairing.token, 'account-7');

    const none = await start(pairing, { pairing: undefined });
    expect(none.status).toBe(400);
    expect(await none.json()).toMatchObject({ code: 'pairing_required' });

    expect((await start(pairing, { pairing: 'never-issued' })).status).toBe(410);

    const otherChallenge = await start(pairing, { codeChallenge: pkce().codeChallenge });
    expect(otherChallenge.status).toBe(400);
    expect(await otherChallenge.json()).toMatchObject({ code: 'pairing_mismatch' });

    const otherProvider = await postJson(`${f.url}/v2/auth/withings/start`, {
      extensionRedirect: EXT_REDIRECT,
      codeChallenge: pairing.codeChallenge,
      pairing: pairing.pairing,
    });
    expect(otherProvider.status).toBe(400);
    expect(await otherProvider.json()).toMatchObject({ code: 'pairing_mismatch' });

    // None of that used the pairing up.
    expect((await start(pairing)).status).toBe(200);
  });

  it('tells the extension when the account page declined', async () => {
    const pairing = await pair();
    expect(await denyPairing(f, pairing.token)).toBe(true);
    expect(await approvePairing(f, pairing.token, 'account-7')).toBe(false);
    const res = await start(pairing);
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ code: 'pairing_denied' });
  });

  it('expires a pairing for the extension and for the account page alike', async () => {
    const pairing = await pair();
    vi.useFakeTimers({ toFake: ['Date'], now: pairing.expiresAt + 1 });
    expect((await readPairing(f, pairing.token))?.status).toBe('expired');
    expect(await approvePairing(f, pairing.token, 'account-7')).toBe(false);
    expect((await start(pairing)).status).toBe(410);
  });

  it('runs the operator policy with the subject, and keeps the pairing when it refuses', async () => {
    const pairing = await pair();
    await approvePairing(f, pairing.token, 'account-unpaid');
    decide = ({ subject }) =>
      subject === 'account-unpaid'
        ? { authorized: false, activationUrl: 'https://accounts.example.com/billing' }
        : { authorized: true };
    const refused = await start(pairing);
    expect(refused.status).toBe(402);
    expect(await refused.json()).toMatchObject({ code: 'activation_required' });
    expect(seen).toEqual([{ phase: 'start', subject: 'account-unpaid' }]);

    decide = () => ({ authorized: true });
    expect((await start(pairing)).status).toBe(200);
  });

  it('rejects a pairing request for an unknown provider or without a challenge', async () => {
    expect((await postJson(`${f.url}/v2/pairings`, { provider: 'nope', codeChallenge: pkce().codeChallenge })).status).toBe(404);
    expect((await postJson(`${f.url}/v2/pairings`, { provider: 'whoop' })).status).toBe(400);
    expect(Object.keys(f.stored().pairings).length).toBeGreaterThan(0);
  });

  it('requires a subject to approve', async () => {
    const pairing = await pair();
    await expect(approvePairing(f, pairing.token, '')).rejects.toThrow(/subject/);
    expect((await readPairing(f, pairing.token))?.status).toBe('pending');
  });
});

describe('pairing configuration', () => {
  const base = (pairing: BridgeConfig['pairing'], extra: Partial<BridgeConfig> = {}): BridgeConfig => ({
    baseUrl: 'http://localhost:1',
    providers: loadProviders({ WHOOP_CLIENT_ID: 'cid', WHOOP_CLIENT_SECRET: 'sec' }),
    store: createStore(),
    pairing,
    ...extra,
  });

  it('refuses to construct a bridge with an unsafe or malformed pairing setup', () => {
    expect(() => createBridgeServer(base({ verificationUrl: 'http://accounts.example.com/connect' }))).toThrow(
      /verificationUrl must use https/,
    );
    expect(() => createBridgeServer(base({ verificationUrl: 'not a url' }))).toThrow(/absolute URL/);
    expect(() =>
      createBridgeServer(base({ verificationUrl: 'https://a.example/', updateUrl: 'javascript:alert(1)' })),
    ).toThrow(/updateUrl must use https/);
    expect(() => createBridgeServer(base({ verificationUrl: 'https://a.example/', ttlMs: 0 }))).toThrow(/ttlMs/);
    expect(() => createBridgeServer(base(undefined, { stateTtlMs: -1 }))).toThrow(/stateTtlMs/);
    expect(() => createBridgeServer(base({ verificationUrl: 'http://localhost:3000/connect' }))).not.toThrow();
  });

  it('answers 426 to v1 extensions when there is no update notice to link to', async () => {
    const bridge = await startBridge((baseUrl) => ({
      ...base({ verificationUrl: 'https://accounts.example.com/connect' }),
      baseUrl,
    }));
    try {
      const res = await postJson(`${bridge.url}/v1/auth/whoop/start`, { extensionRedirect: EXT_REDIRECT });
      expect(res.status).toBe(426);
      expect(await res.json()).toMatchObject({ code: 'client_update_required' });
    } finally {
      await bridge.close();
    }
  });

  it('accepts a function that builds the URL, and checks what it returns', async () => {
    const errors: string[] = [];
    let target = 'https://accounts.example.com/pair/';
    const bridge = await startBridge((baseUrl) => ({
      ...base({ verificationUrl: ({ token, provider }) => `${target}${provider}/${token}`, ttlMs: 60_000 }),
      baseUrl,
      onError: (error) => errors.push((error as Error).message),
    }));
    try {
      const { codeChallenge } = pkce();
      const created = await json(postJson(`${bridge.url}/v2/pairings`, { provider: 'whoop', codeChallenge }));
      expect(String(created.verificationUrl)).toMatch(/^https:\/\/accounts\.example\.com\/pair\/whoop\/[\w-]{43}$/);
      expect(Number(created.expiresAt) - Date.now()).toBeLessThanOrEqual(60_000);

      target = 'http://accounts.example.com/pair/';
      const res = await postJson(`${bridge.url}/v2/pairings`, { provider: 'whoop', codeChallenge });
      expect(res.status).toBe(500);
      expect(errors).toEqual(['pairing.verificationUrl must use https (or localhost for development)']);
    } finally {
      await bridge.close();
    }
  });

  it('bounds a paired flow by the time its pairing has left', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'panodash-v2-ttl-'));
    const file = join(dir, 'sessions.json');
    const store = createStore(file);
    const bridge = await startBridge((baseUrl) => ({
      ...base({ verificationUrl: 'https://accounts.example.com/connect', ttlMs: 30_000 }),
      store,
      baseUrl,
    }));
    try {
      const { codeChallenge } = pkce();
      const created = await json(postJson(`${bridge.url}/v2/pairings`, { provider: 'whoop', codeChallenge }));
      const token = new URL(String(created.verificationUrl)).searchParams.get('token') ?? '';
      await approvePairing({ store }, token, 'account-7');
      const started = await postJson(`${bridge.url}/v2/auth/whoop/start`, {
        extensionRedirect: EXT_REDIRECT,
        codeChallenge,
        pairing: created.pairing,
      });
      expect(started.status).toBe(200);
      const pending = Object.values(
        (JSON.parse(readFileSync(file, 'utf8')) as { pending: Record<string, { expiresAt: number }> }).pending,
      );
      expect(pending).toHaveLength(1);
      expect(pending[0].expiresAt).toBe(created.expiresAt);
    } finally {
      await bridge.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
