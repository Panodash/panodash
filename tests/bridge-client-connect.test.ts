import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  approvePairing,
  denyPairing,
  loadProviders,
  type BridgeConfig,
  type SessionAuthorizationContext,
  type SessionAuthorizationDecision,
} from '@panodash/bridge-core';
import {
  bridgeAccessToken,
  BridgeActivationRequiredError,
  cancelBridgePairing,
  connectViaBridge,
  disconnectBridge,
  getBridgeConnection,
  getPendingBridgePairing,
} from '@panodash/core/bridge';
import { launchAuthFlow } from '@panodash/core/oauth';
import { createStore } from '../apps/bridge/src/store.ts';
import { EXT_REDIRECT, listen, mockProvider, startBridge } from './helpers/bridge.ts';
import { memoryLocalStorage, memorySessionArea } from './helpers/extension.ts';

vi.mock('@panodash/core/oauth', async (original) => ({
  ...(await original<typeof import('@panodash/core/oauth')>()),
  launchAuthFlow: vi.fn(),
}));

const VERIFICATION_URL = 'https://accounts.example.com/pair';

/** The extension client against a real bridge-core server and a fake WHOOP. */
async function fixture(configure: (base: BridgeConfig) => BridgeConfig = (base) => base) {
  const whoop = mockProvider();
  const store = createStore();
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
      }),
      store,
      rateLimitPerMinute: Infinity,
    }),
  );
  return {
    whoop,
    store,
    url: bridge.url,
    close: async () => {
      await bridge.close();
      whoop.close();
    },
  };
}

/** What `chrome.identity.launchWebAuthFlow` does once the user consents:
 * the provider sends the browser to the bridge's callback, and the bridge
 * sends it on to the extension's redirect URL. */
async function consent(bridgeUrl: string, authUrl: string): Promise<URL> {
  const state = new URL(authUrl).searchParams.get('state') ?? '';
  const res = await fetch(`${bridgeUrl}/v1/auth/whoop/callback?code=c1&state=${encodeURIComponent(state)}`, {
    redirect: 'manual',
  });
  return new URL(res.headers.get('location') ?? '');
}

const authWindow = vi.mocked(launchAuthFlow);

function browser(bridgeUrl: string) {
  const local = memoryLocalStorage();
  const session = memorySessionArea();
  const createTab = vi.fn(async (_options: { url: string }) => ({}));
  local.setItem('settings', JSON.stringify({ bridgeUrl }));
  vi.stubGlobal('localStorage', local);
  vi.stubGlobal('chrome', {
    storage: { session },
    identity: { getRedirectURL: () => EXT_REDIRECT },
    tabs: { create: createTab },
  });
  const redirects: URL[] = [];
  authWindow.mockReset();
  authWindow.mockImplementation(async (authUrl) => {
    const redirect = await consent(bridgeUrl, authUrl);
    redirects.push(redirect);
    return redirect;
  });
  return { local, session, createTab, redirects };
}

const verificationToken = (url: string) => new URL(url).searchParams.get('token') ?? '';

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('extension connect flow: a bridge without pairing', () => {
  let f: Awaited<ReturnType<typeof fixture>>;
  beforeAll(async () => {
    f = await fixture();
  });
  afterAll(() => f.close());

  it('connects over v2 and never sees the session handle in the redirect', async () => {
    const b = browser(f.url);
    expect(await connectViaBridge('w1', 'whoop')).toEqual({ status: 'connected' });

    expect(b.createTab).not.toHaveBeenCalled();
    expect(b.redirects).toHaveLength(1);
    expect(b.redirects[0]?.searchParams.get('bridge')).toBe('ok');
    expect(b.redirects[0]?.searchParams.has('session')).toBe(false);

    const connection = await getBridgeConnection('w1');
    expect(connection).toMatchObject({ url: f.url, provider: 'whoop' });
    expect(connection?.session).toMatch(/\S{20,}/);
    expect(b.redirects[0]?.toString()).not.toContain(connection?.session ?? '');
    expect(await bridgeAccessToken('w1')).toBe('AT1');
    expect(b.session.items.has('bridge-pairing:w1')).toBe(false);
  });

  it('leaves nothing behind when the consent window is closed', async () => {
    browser(f.url);
    authWindow.mockRejectedValue(new Error('Authorization was cancelled'));
    await expect(connectViaBridge('w2', 'whoop')).rejects.toThrow('Authorization was cancelled');
    expect(await getBridgeConnection('w2')).toBeUndefined();
  });

  it('reports a provider error the bridge passes back', async () => {
    browser(f.url);
    authWindow.mockResolvedValue(new URL(`${EXT_REDIRECT}?bridge=error&message=Access%20denied`));
    await expect(connectViaBridge('w3', 'whoop')).rejects.toThrow('Access denied');
    expect(await getBridgeConnection('w3')).toBeUndefined();
  });

  it('revokes on the bridge and forgets everything on disconnect', async () => {
    const b = browser(f.url);
    await connectViaBridge('w4', 'whoop');
    await bridgeAccessToken('w4');
    const before = f.whoop.counts().revocations;
    await disconnectBridge('w4');
    expect(f.whoop.counts().revocations).toBe(before + 1);
    expect(await getBridgeConnection('w4')).toBeUndefined();
    expect(b.session.items.size).toBe(0);
  });
});

describe('extension connect flow: a bridge that pairs connections with an account', () => {
  let f: Awaited<ReturnType<typeof fixture>>;
  const decisions: SessionAuthorizationContext[] = [];
  let decision: SessionAuthorizationDecision = { authorized: true };

  beforeAll(async () => {
    f = await fixture((base) => ({
      ...base,
      pairing: { verificationUrl: VERIFICATION_URL },
      authorizeSession: async (context) => {
        decisions.push(context);
        return decision;
      },
    }));
  });
  afterAll(() => f.close());
  beforeEach(() => {
    decisions.length = 0;
    decision = { authorized: true };
  });

  it('opens the operator page first, waits for approval, then connects', async () => {
    const b = browser(f.url);

    const first = await connectViaBridge('w1', 'whoop');
    if (first.status !== 'pairing') throw new Error('expected a pairing');
    expect(first.waiting).toBe(false);
    expect(first.pairing.userCode).toMatch(/^[A-Z0-9]{4}-[A-Z0-9]{4}$/);
    expect(first.pairing.verificationUrl.startsWith(`${VERIFICATION_URL}?token=`)).toBe(true);
    expect(b.createTab).toHaveBeenCalledExactlyOnceWith({ url: first.pairing.verificationUrl });
    expect(authWindow).not.toHaveBeenCalled();
    expect(await getBridgeConnection('w1')).toBeUndefined();
    expect(await getPendingBridgePairing('w1')).toEqual(first.pairing);

    // The pairing handle and verifier stay in session storage only.
    expect(b.local.keys()).toEqual(['settings']);
    const pending = b.session.items.get('bridge-pairing:w1') as { pairing: string; codeVerifier: string };
    expect(first.pairing.verificationUrl).not.toContain(pending.pairing);
    expect(first.pairing).not.toHaveProperty('pairing');
    expect(first.pairing).not.toHaveProperty('codeVerifier');

    // Continuing before the operator page is finished changes nothing.
    const early = await connectViaBridge('w1', 'whoop');
    expect(early).toEqual({ status: 'pairing', pairing: first.pairing, waiting: true });
    expect(b.createTab).toHaveBeenCalledTimes(1);
    expect(authWindow).not.toHaveBeenCalled();

    await approvePairing({ store: f.store }, verificationToken(first.pairing.verificationUrl), 'user_1');

    expect(await connectViaBridge('w1', 'whoop')).toEqual({ status: 'connected' });
    expect(b.createTab).toHaveBeenCalledTimes(1);
    expect(await getPendingBridgePairing('w1')).toBeUndefined();
    const connection = await getBridgeConnection('w1');
    expect(connection?.session).toBeTruthy();
    expect(b.redirects[0]?.searchParams.has('session')).toBe(false);
    expect(await bridgeAccessToken('w1')).toBe('AT1');
    expect(decisions.every((context) => context.subject === 'user_1')).toBe(true);
    expect(decisions.map((context) => context.phase)).toContain('token');
  });

  it('lets a second tab resume the attempt the first one started', async () => {
    const b = browser(f.url);
    const first = await connectViaBridge('w1', 'whoop');
    if (first.status !== 'pairing') throw new Error('expected a pairing');
    // A new tab shares session storage and nothing else.
    expect(await getPendingBridgePairing('w1')).toEqual(first.pairing);
    await approvePairing({ store: f.store }, verificationToken(first.pairing.verificationUrl), 'user_2');
    expect(await connectViaBridge('w1', 'whoop')).toEqual({ status: 'connected' });
    expect(b.createTab).toHaveBeenCalledTimes(1);
  });

  it('keeps an approved pairing when the consent window is closed', async () => {
    const b = browser(f.url);
    const first = await connectViaBridge('w1', 'whoop');
    if (first.status !== 'pairing') throw new Error('expected a pairing');
    await approvePairing({ store: f.store }, verificationToken(first.pairing.verificationUrl), 'user_3');

    const working = authWindow.getMockImplementation();
    authWindow.mockRejectedValueOnce(new Error('Authorization was cancelled'));
    await expect(connectViaBridge('w1', 'whoop')).rejects.toThrow('Authorization was cancelled');
    expect(await getPendingBridgePairing('w1')).toEqual(first.pairing);

    if (working) authWindow.mockImplementation(working);
    expect(await connectViaBridge('w1', 'whoop')).toEqual({ status: 'connected' });
    expect(b.createTab).toHaveBeenCalledTimes(1);
  });

  it('drops a pairing the operator page declined and starts a new one next time', async () => {
    const b = browser(f.url);
    const first = await connectViaBridge('w1', 'whoop');
    if (first.status !== 'pairing') throw new Error('expected a pairing');
    await denyPairing({ store: f.store }, verificationToken(first.pairing.verificationUrl));

    await expect(connectViaBridge('w1', 'whoop')).rejects.toThrow();
    expect(await getPendingBridgePairing('w1')).toBeUndefined();
    expect(authWindow).not.toHaveBeenCalled();

    const second = await connectViaBridge('w1', 'whoop');
    if (second.status !== 'pairing') throw new Error('expected a pairing');
    expect(second.pairing.userCode).not.toBe(first.pairing.userCode);
    expect(b.createTab).toHaveBeenCalledTimes(2);
  });

  it('starts over after the user cancels a pending pairing', async () => {
    const b = browser(f.url);
    const first = await connectViaBridge('w1', 'whoop');
    await cancelBridgePairing('w1');
    expect(await getPendingBridgePairing('w1')).toBeUndefined();
    const second = await connectViaBridge('w1', 'whoop');
    expect(second).not.toEqual(first);
    expect(b.createTab).toHaveBeenCalledTimes(2);
  });

  it('forgets a pairing once it has expired', async () => {
    const b = browser(f.url);
    const first = await connectViaBridge('w1', 'whoop');
    if (first.status !== 'pairing') throw new Error('expected a pairing');
    const pending = b.session.items.get('bridge-pairing:w1') as { expiresAt: number };
    b.session.items.set('bridge-pairing:w1', { ...pending, expiresAt: Date.now() - 1 });
    expect(await getPendingBridgePairing('w1')).toBeUndefined();
    expect(b.session.items.has('bridge-pairing:w1')).toBe(false);
  });

  it('does not reuse a pairing made for a different bridge', async () => {
    const b = browser(f.url);
    await connectViaBridge('w1', 'whoop');
    const pending = b.session.items.get('bridge-pairing:w1') as Record<string, unknown>;
    b.session.items.set('bridge-pairing:w1', { ...pending, url: 'https://other.example.com' });
    const next = await connectViaBridge('w1', 'whoop');
    expect(next.status).toBe('pairing');
    expect(b.createTab).toHaveBeenCalledTimes(2);
    expect((b.session.items.get('bridge-pairing:w1') as { url: string }).url).toBe(f.url);
  });

  it('surfaces an activation requirement and keeps the pairing for a retry', async () => {
    browser(f.url);
    const first = await connectViaBridge('w1', 'whoop');
    if (first.status !== 'pairing') throw new Error('expected a pairing');
    await approvePairing({ store: f.store }, verificationToken(first.pairing.verificationUrl), 'user_4');

    decision = { authorized: false, error: 'Subscribe to connect', activationUrl: 'https://accounts.example.com/billing' };
    const error = await connectViaBridge('w1', 'whoop').catch((err: unknown) => err);
    expect(error).toBeInstanceOf(BridgeActivationRequiredError);
    expect((error as BridgeActivationRequiredError).activationUrl).toBe('https://accounts.example.com/billing');
    expect(await getPendingBridgePairing('w1')).toEqual(first.pairing);

    decision = { authorized: true };
    expect(await connectViaBridge('w1', 'whoop')).toEqual({ status: 'connected' });
  });
});

describe('extension connect flow: replies it will not act on', () => {
  const fetchMock = vi.fn<typeof fetch>();
  const BRIDGE = 'https://bridge.example.com';
  const reply = (status: number, body: unknown) =>
    new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

  function serve(routes: Record<string, () => Response>) {
    const b = browser(BRIDGE);
    vi.stubGlobal('fetch', fetchMock);
    fetchMock.mockReset();
    fetchMock.mockImplementation(async (input) => {
      const path = String(input).slice(BRIDGE.length);
      const route = routes[path];
      return route ? route() : reply(404, { error: 'Not found' });
    });
    return b;
  }

  const paths = () => fetchMock.mock.calls.map(([input]) => String(input).slice(BRIDGE.length));

  it('uses the v1 flow on a bridge that does not advertise v2', async () => {
    serve({
      '/v1/providers': () => reply(200, { providers: ['whoop'] }),
      '/v1/auth/whoop/start': () => reply(200, { authUrl: 'https://provider.example.com/auth', session: 'handle' }),
    });
    authWindow.mockReset();
    authWindow.mockResolvedValue(new URL(`${EXT_REDIRECT}?bridge=ok&session=handle`));

    expect(await connectViaBridge('w1', 'whoop')).toEqual({ status: 'connected' });
    expect(paths()).toEqual(['/v1/providers', '/v1/auth/whoop/start']);
    expect(await getBridgeConnection('w1')).toEqual({ url: BRIDGE, provider: 'whoop', session: 'handle' });
  });

  it('does not open a verification link that is not https', async () => {
    const b = serve({
      '/v1/providers': () => reply(200, { providers: ['whoop'], protocols: [1, 2], pairing: 'required' }),
      '/v2/pairings': () =>
        reply(200, {
          pairing: 'handle',
          verificationUrl: 'javascript:alert(1)',
          userCode: 'BCDF-2345',
          expiresAt: Date.now() + 60_000,
        }),
    });
    await expect(connectViaBridge('w1', 'whoop')).rejects.toThrow(/refused to start pairing/);
    expect(b.createTab).not.toHaveBeenCalled();
    expect(b.session.items.size).toBe(0);
  });

  it('sends the pairing handle and challenge only in request bodies', async () => {
    serve({
      '/v1/providers': () => reply(200, { providers: ['whoop'], protocols: [1, 2], pairing: 'required' }),
      '/v2/pairings': () =>
        reply(200, {
          pairing: 'secret-handle',
          verificationUrl: 'https://accounts.example.com/pair?token=t',
          userCode: 'BCDF-2345',
          expiresAt: Date.now() + 60_000,
        }),
      '/v2/auth/whoop/start': () => reply(409, { code: 'pairing_pending', error: 'Not confirmed yet' }),
    });
    await connectViaBridge('w1', 'whoop');
    await connectViaBridge('w1', 'whoop');

    for (const [input] of fetchMock.mock.calls) expect(String(input)).not.toContain('secret-handle');
    const pairingBody = JSON.parse(String(fetchMock.mock.calls[1]?.[1]?.body)) as Record<string, string>;
    const startBody = JSON.parse(String(fetchMock.mock.calls[3]?.[1]?.body)) as Record<string, string>;
    expect(pairingBody).toEqual({ provider: 'whoop', codeChallenge: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/) });
    expect(startBody).toEqual({
      extensionRedirect: EXT_REDIRECT,
      codeChallenge: pairingBody.codeChallenge,
      pairing: 'secret-handle',
    });
  });

  it('asks for the installed extension when there is no redirect URL', async () => {
    serve({});
    vi.stubGlobal('chrome', undefined);
    await expect(connectViaBridge('w1', 'whoop')).rejects.toThrow(/installed extension/);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
