import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createServer } from 'node:http';
import {
  createBridgeHandler,
  createBridgeServer,
  loadProviders,
  type BridgeEvent,
  type SessionAuthorizationContext,
  type SessionAuthorizationDecision,
} from '@panodash/bridge-core';
import { createStore } from '../apps/bridge/src/store.ts';
import { deleteJson, EXT_REDIRECT, listen, mockProvider, postJson, startBridge } from './helpers/bridge.ts';

const whoopEnv = { WHOOP_CLIENT_ID: 'cid', WHOOP_CLIENT_SECRET: 'sec' };
const OTHER_EXTENSION = `https://${'b'.repeat(32)}.chromiumapp.org/`;

describe('extension redirect allowlist', () => {
  const start = (url: string, extensionRedirect: string) =>
    postJson(`${url}/v1/auth/whoop/start`, { extensionRedirect });

  it('serves only the listed extensions, and not localhost unless it is listed', async () => {
    const bridge = await startBridge((baseUrl) => ({
      baseUrl,
      providers: loadProviders(whoopEnv),
      store: createStore(),
      allowedExtensionRedirects: [`https://${'a'.repeat(32)}.chromiumapp.org`],
    }));
    try {
      expect((await start(bridge.url, EXT_REDIRECT)).status).toBe(200);
      expect((await start(bridge.url, `${EXT_REDIRECT}oauth2?x=1`)).status).toBe(200);
      const other = await start(bridge.url, OTHER_EXTENSION);
      expect(other.status).toBe(400);
      expect(((await other.json()) as { error: string }).error).toBe(
        'extensionRedirect is not an extension this bridge serves',
      );
      expect((await start(bridge.url, 'http://localhost:5173/')).status).toBe(400);
      // Same origin as an allowed entry only after the parser normalizes it.
      expect((await start(bridge.url, `https://${'a'.repeat(32)}.chromiumapp.org\\@evil.example.com/`)).status).toBe(400);
      expect((await start(bridge.url, `https://user@${'a'.repeat(32)}.chromiumapp.org/`)).status).toBe(400);
    } finally {
      await bridge.close();
    }
  });

  it('keeps accepting any extension and localhost when no list is set', async () => {
    const bridge = await startBridge((baseUrl) => ({
      baseUrl,
      providers: loadProviders(whoopEnv),
      store: createStore(),
    }));
    try {
      expect((await start(bridge.url, EXT_REDIRECT)).status).toBe(200);
      expect((await start(bridge.url, OTHER_EXTENSION)).status).toBe(200);
      expect((await start(bridge.url, 'http://localhost:5173/')).status).toBe(200);
      expect((await start(bridge.url, 'https://evil.example.com/')).status).toBe(400);
    } finally {
      await bridge.close();
    }
  });

  it('refuses to construct a bridge with an entry that is not a bare origin', () => {
    const build = (allowedExtensionRedirects: string[]) =>
      createBridgeServer({
        baseUrl: 'http://localhost:1',
        providers: loadProviders(whoopEnv),
        store: createStore(),
        allowedExtensionRedirects,
      });
    expect(() => build(['not a url'])).toThrow(/is not a URL/);
    expect(() => build([`${EXT_REDIRECT}callback`])).toThrow(/must be an origin/);
    expect(() => build(['http://example.com'])).toThrow(/must use https/);
    expect(() => build([EXT_REDIRECT, 'http://localhost:5173'])).not.toThrow();
  });
});

describe('authorizeSession decisions', () => {
  const provider = mockProvider();
  const store = createStore();
  const events: BridgeEvent[] = [];
  const errors: string[] = [];
  const seen: Pick<SessionAuthorizationContext, 'phase' | 'provider' | 'session' | 'subject'>[] = [];
  let decide: (context: SessionAuthorizationContext) => SessionAuthorizationDecision = () => ({ authorized: true });
  let bridgeUrl = '';
  let closeBridge: () => Promise<void>;

  beforeAll(async () => {
    const providerUrl = await listen(provider.server);
    const bridge = await startBridge((baseUrl) => ({
      baseUrl,
      providers: loadProviders({
        ...whoopEnv,
        WHOOP_AUTH_URL: `${providerUrl}/auth`,
        WHOOP_TOKEN_URL: `${providerUrl}/token`,
      }),
      store,
      rateLimitPerMinute: Infinity,
      onEvent: (event) => events.push(event),
      onError: (error) => errors.push(error instanceof Error ? error.message : String(error)),
      authorizeSession: async (context) => {
        const { phase, provider: providerId, session, subject } = context;
        seen.push({ phase, provider: providerId, session, subject });
        return decide(context);
      },
    }));
    bridgeUrl = bridge.url;
    closeBridge = bridge.close;
  });

  afterAll(async () => {
    await closeBridge();
    provider.close();
  });

  beforeEach(() => {
    decide = () => ({ authorized: true });
    events.length = 0;
    errors.length = 0;
    seen.length = 0;
  });

  async function connect(): Promise<string> {
    const start = (await (
      await postJson(`${bridgeUrl}/v1/auth/whoop/start`, { extensionRedirect: EXT_REDIRECT })
    ).json()) as { authUrl: string; session: string };
    const state = new URL(start.authUrl).searchParams.get('state') ?? '';
    await fetch(`${bridgeUrl}/v1/auth/whoop/callback?code=c1&state=${encodeURIComponent(state)}`, {
      redirect: 'manual',
    });
    return start.session;
  }

  it('stores the subject from the start decision and hands it back on token requests', async () => {
    decide = ({ phase }) => (phase === 'start' ? { authorized: true, subject: 'account-7' } : { authorized: true });
    const session = await connect();
    expect((await store.getSession(session))?.subject).toBe('account-7');
    expect((await postJson(`${bridgeUrl}/v1/token`, { session })).status).toBe(200);
    expect(seen).toEqual([
      { phase: 'start', provider: 'whoop', session, subject: undefined },
      { phase: 'token', provider: 'whoop', session, subject: 'account-7' },
    ]);
  });

  it('keeps the subject through a refresh', async () => {
    decide = ({ phase }) => (phase === 'start' ? { authorized: true, subject: 'account-8' } : { authorized: true });
    const session = await connect();
    const record = (await store.getSession(session))!;
    await store.putSession(session, { ...record, accessExpiresAt: Date.now() - 1 });
    expect((await postJson(`${bridgeUrl}/v1/token`, { session })).status).toBe(200);
    const refreshed = (await store.getSession(session))!;
    expect(refreshed.refreshToken).not.toBe(record.refreshToken);
    expect(refreshed.subject).toBe('account-8');
  });

  it('returns the operator status and body for a custom refusal, in either phase', async () => {
    const session = await connect();
    decide = () => ({
      authorized: false,
      status: 403,
      body: { error: 'This workspace was suspended', code: 'account_suspended' },
    });
    const token = await postJson(`${bridgeUrl}/v1/token`, { session });
    expect(token.status).toBe(403);
    expect(await token.json()).toEqual({ error: 'This workspace was suspended', code: 'account_suspended' });
    // A refusal is the operator's call; the bridge keeps the session.
    expect(await store.getSession(session)).toBeDefined();

    const start = await postJson(`${bridgeUrl}/v1/auth/whoop/start`, { extensionRedirect: EXT_REDIRECT });
    expect(start.status).toBe(403);
    expect(events.filter((event) => event.type === 'authorization_denied')).toEqual([
      { type: 'authorization_denied', provider: 'whoop', phase: 'token', status: 403 },
      { type: 'authorization_denied', provider: 'whoop', phase: 'start', status: 403 },
    ]);
  });

  it('still maps an activationUrl decision to 402 activation_required', async () => {
    decide = () => ({ authorized: false, activationUrl: 'https://accounts.example.com/activate' });
    const res = await postJson(`${bridgeUrl}/v1/auth/whoop/start`, { extensionRedirect: EXT_REDIRECT });
    expect(res.status).toBe(402);
    expect(await res.json()).toEqual({
      error: 'This bridge requires activation',
      code: 'activation_required',
      activationUrl: 'https://accounts.example.com/activate',
    });
  });

  it.each([200, 302, 399, 600, 402.5])(
    'answers 500 rather than sending a refusal with status %s',
    async (status) => {
      decide = () => ({ authorized: false, status, body: { error: 'nope' } });
      const res = await postJson(`${bridgeUrl}/v1/auth/whoop/start`, { extensionRedirect: EXT_REDIRECT });
      expect(res.status).toBe(500);
      expect(await res.json()).toEqual({ error: 'Internal error' });
      expect(errors).toEqual(['authorizeSession must refuse with a 4xx or 5xx status']);
    },
  );
});

describe('mounting, readiness, and events', () => {
  const provider = mockProvider();
  const store = createStore();
  const events: BridgeEvent[] = [];
  const errors: string[] = [];
  let ready = true;
  let failEvents = false;
  let url = '';
  const handler = () =>
    createBridgeHandler({
      baseUrl: url,
      providers: loadProviders({
        ...whoopEnv,
        WHOOP_AUTH_URL: `${providerUrl}/auth`,
        WHOOP_TOKEN_URL: `${providerUrl}/token`,
      }),
      store,
      rateLimitPerMinute: 30,
      readinessCheck: async () => {
        if (!ready) throw new Error('database unreachable at db.internal');
      },
      onEvent: (event) => {
        events.push(event);
        if (failEvents) throw new Error('metrics sink is down');
      },
      onError: (error) => errors.push(error instanceof Error ? error.message : String(error)),
    });
  let providerUrl = '';
  let bridge: ReturnType<typeof handler>;
  // An operator's own server: the bridge handles one prefix-free set of
  // routes next to routes the operator owns.
  const server = createServer((req, res) => {
    if (req.url === '/operator/status') {
      res.end('operator route');
      return;
    }
    bridge(req, res);
  });

  beforeAll(async () => {
    providerUrl = await listen(provider.server);
    url = await listen(server);
    bridge = handler();
  });

  afterAll(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    provider.close();
  });

  beforeEach(() => {
    ready = true;
    failEvents = false;
    events.length = 0;
    errors.length = 0;
  });

  /** The `request` event is emitted as the response finishes, which can
   * be a tick after the client has it. */
  async function requestEvents(count: number) {
    const pick = () => events.filter((event) => event.type === 'request');
    for (let i = 0; i < 100 && pick().length < count; i += 1) await new Promise((resolve) => setTimeout(resolve, 5));
    return pick();
  }

  it('serves the protocol through a handler inside another server', async () => {
    expect(await (await fetch(`${url}/operator/status`)).text()).toBe('operator route');
    expect(await (await fetch(`${url}/v1/providers`)).json()).toMatchObject({ providers: ['whoop'] });
    expect((await fetch(`${url}/nope`)).status).toBe(404);
  });

  it('reports readiness from the operator check without leaking why it failed', async () => {
    expect(await (await fetch(`${url}/readyz`)).json()).toEqual({ ok: true });
    ready = false;
    const res = await fetch(`${url}/readyz`);
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ ok: false });
    expect(errors).toEqual(['database unreachable at db.internal']);
    // Liveness is about the process, not its dependencies.
    expect((await fetch(`${url}/healthz`)).status).toBe(200);
  });

  it('keeps answering probes for a client that is being rate limited', async () => {
    const limited = createBridgeHandler({
      baseUrl: url,
      providers: loadProviders(whoopEnv),
      store,
      rateLimitPerMinute: 1,
      readinessCheck: async () => undefined,
    });
    const probeServer = createServer(limited);
    const probeUrl = await listen(probeServer);
    try {
      expect((await fetch(`${probeUrl}/v1/providers`)).status).toBe(200);
      expect((await fetch(`${probeUrl}/v1/providers`)).status).toBe(429);
      expect((await fetch(`${probeUrl}/readyz`)).status).toBe(200);
      expect((await fetch(`${probeUrl}/healthz`)).status).toBe(200);
    } finally {
      probeServer.closeAllConnections();
      probeServer.close();
    }
  });

  it('emits events for a whole connection lifecycle, with no credentials in them', async () => {
    const start = (await (
      await postJson(`${url}/v1/auth/whoop/start`, { extensionRedirect: EXT_REDIRECT })
    ).json()) as { authUrl: string; session: string };
    const state = new URL(start.authUrl).searchParams.get('state') ?? '';
    await fetch(`${url}/v1/auth/whoop/callback?code=the-oauth-code&state=${encodeURIComponent(state)}`, {
      redirect: 'manual',
    });
    const cached = (await (await postJson(`${url}/v1/token`, { session: start.session })).json()) as {
      accessToken: string;
    };
    const record = (await store.getSession(start.session))!;
    await store.putSession(start.session, { ...record, accessExpiresAt: Date.now() - 1 });
    const refreshed = (await (await postJson(`${url}/v1/token`, { session: start.session })).json()) as {
      accessToken: string;
    };
    const rotated = (await store.getSession(start.session))!;
    await deleteJson(`${url}/v1/session`, { session: start.session });

    const requests = await requestEvents(5);
    expect(requests.map((event) => (event.type === 'request' ? `${event.method} ${event.route} ${event.status}` : ''))).toEqual([
      'POST start 200',
      'GET callback 302',
      'POST token 200',
      'POST token 200',
      'DELETE session 200',
    ]);
    for (const event of requests) {
      expect(event.type === 'request' && event.durationMs >= 0).toBe(true);
    }
    expect(events.filter((event) => event.type !== 'request')).toEqual([
      { type: 'auth_started', provider: 'whoop', protocol: 1 },
      { type: 'auth_completed', provider: 'whoop', protocol: 1 },
      { type: 'token_served', provider: 'whoop', source: 'cache' },
      { type: 'token_served', provider: 'whoop', source: 'refresh' },
      // The reference mock has no developer API here, so revocation fails.
      { type: 'session_deleted', provider: 'whoop', cause: 'disconnect', revokedUpstream: false },
    ]);

    const serialized = JSON.stringify(events);
    for (const secret of [
      start.session,
      state,
      'the-oauth-code',
      cached.accessToken,
      refreshed.accessToken,
      record.refreshToken,
      rotated.refreshToken,
    ]) {
      expect(serialized).not.toContain(secret);
    }
  });

  it('reports why a connection attempt failed', async () => {
    const begin = async () => {
      const start = (await (
        await postJson(`${url}/v1/auth/whoop/start`, { extensionRedirect: EXT_REDIRECT })
      ).json()) as { authUrl: string };
      return encodeURIComponent(new URL(start.authUrl).searchParams.get('state') ?? '');
    };
    await fetch(`${url}/v1/auth/whoop/callback?error=access_denied&state=${await begin()}`, { redirect: 'manual' });
    provider.control.failure = 'http500';
    await fetch(`${url}/v1/auth/whoop/callback?code=c&state=${await begin()}`, { redirect: 'manual' });
    provider.control.failure = null;
    expect(events.filter((event) => event.type === 'auth_failed')).toEqual([
      { type: 'auth_failed', provider: 'whoop', reason: 'denied' },
      { type: 'auth_failed', provider: 'whoop', reason: 'exchange_failed' },
    ]);
  });

  it('labels unmatched paths and methods as other, never by their raw path', async () => {
    await fetch(`${url}/v1/token`);
    await fetch(`${url}/wp-login.php?user=someone@example.com`);
    const requests = await requestEvents(2);
    expect(requests).toMatchObject([
      { route: 'other', method: 'GET', status: 404 },
      { route: 'other', method: 'GET', status: 404 },
    ]);
    expect(JSON.stringify(events)).not.toContain('someone@example.com');
  });

  it('does not fail a request when the event hook throws', async () => {
    failEvents = true;
    const res = await postJson(`${url}/v1/auth/whoop/start`, { extensionRedirect: EXT_REDIRECT });
    expect(res.status).toBe(200);
    expect(errors).toContain('metrics sink is down');
  });

  it('answers 400 to a request line it cannot parse instead of crashing', async () => {
    const { connect } = await import('node:net');
    const { port } = new URL(url);
    const reply = await new Promise<string>((resolve, reject) => {
      const socket = connect(Number(port), '127.0.0.1', () => {
        socket.write('GET // HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n');
      });
      let data = '';
      socket.on('data', (chunk) => (data += chunk.toString()));
      socket.on('end', () => resolve(data));
      socket.on('error', reject);
    });
    expect(reply.startsWith('HTTP/1.1 400')).toBe(true);
    expect((await fetch(`${url}/healthz`)).status).toBe(200);
  });
});
