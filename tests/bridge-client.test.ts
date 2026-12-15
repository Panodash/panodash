import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  bridgeAccessToken,
  BridgeActivationRequiredError,
  BridgeUnavailableError,
  clearBridgeConnection,
  getBridgeConnection,
  invalidateBridgeAccess,
  parseBridgeCodeCallback,
  parseBridgeInfo,
  parseBridgePairing,
} from '@panodash/core/bridge';
import { memoryLocalStorage, memorySessionArea } from './helpers/extension.ts';

function reply(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

describe('extension bridge client: token requests', () => {
  const connection = { url: 'https://bridge.example.com', provider: 'whoop', session: 'handle' };
  const fetchMock = vi.fn<typeof fetch>();
  let local: ReturnType<typeof memoryLocalStorage>;
  let session: ReturnType<typeof memorySessionArea>;
  const token = (accessToken: string) =>
    reply(200, { accessToken, expiresAt: Date.now() + 3_600_000, provider: 'whoop' });

  beforeEach(() => {
    local = memoryLocalStorage();
    local.setItem('bridge:w1', JSON.stringify(connection));
    session = memorySessionArea();
    vi.stubGlobal('localStorage', local);
    vi.stubGlobal('chrome', { storage: { session } });
    vi.stubGlobal('fetch', fetchMock);
    fetchMock.mockReset();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('caches the access token until shortly before it expires', async () => {
    fetchMock.mockResolvedValue(reply(200, { accessToken: 'AT1', expiresAt: Date.now() + 3_600_000, provider: 'whoop' }));
    expect(await bridgeAccessToken('w1')).toBe('AT1');
    expect(await bridgeAccessToken('w1')).toBe('AT1');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it.each([401, 404, 410])('forgets the connection only when the bridge answers %i', async (status) => {
    fetchMock.mockResolvedValue(reply(status, { error: 'gone' }));
    expect(await bridgeAccessToken('w1')).toBeNull();
    expect(await getBridgeConnection('w1')).toBeUndefined();
  });

  it.each([429, 500, 502, 503])('keeps the connection and reports a retryable failure on %i', async (status) => {
    fetchMock.mockResolvedValue(reply(status, { error: 'unavailable', code: 'provider_unavailable' }));
    await expect(bridgeAccessToken('w1')).rejects.toBeInstanceOf(BridgeUnavailableError);
    expect(await getBridgeConnection('w1')).toEqual(connection);
  });

  it('keeps the connection when the bridge is unreachable', async () => {
    fetchMock.mockRejectedValue(new TypeError('fetch failed'));
    await expect(bridgeAccessToken('w1')).rejects.toBeInstanceOf(BridgeUnavailableError);
    expect(await getBridgeConnection('w1')).toEqual(connection);
  });

  it('still surfaces an activation requirement as its own error', async () => {
    fetchMock.mockResolvedValue(
      reply(402, { code: 'activation_required', error: 'Activate', activationUrl: 'https://accounts.example.com/a' }),
    );
    await expect(bridgeAccessToken('w1')).rejects.toBeInstanceOf(BridgeActivationRequiredError);
    expect(await getBridgeConnection('w1')).toEqual(connection);
  });

  it('returns null without a request when the widget has no connection', async () => {
    expect(await bridgeAccessToken('other')).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('keeps the access token in session storage and out of the durable record', async () => {
    fetchMock.mockResolvedValue(token('AT1'));
    expect(await bridgeAccessToken('w1')).toBe('AT1');
    expect(JSON.parse(local.getItem('bridge:w1') ?? '')).toEqual(connection);
    expect([...local.keys()].some((key) => (local.getItem(key) ?? '').includes('AT1'))).toBe(false);
    expect(session.items.get('bridge-token:w1')).toMatchObject({ session: 'handle', accessToken: 'AT1' });
  });

  it('takes a token cached by an older version off disk and does not use it', async () => {
    local.setItem(
      'bridge:w1',
      JSON.stringify({ ...connection, accessToken: 'OLD', expiresAt: Date.now() + 3_600_000 }),
    );
    fetchMock.mockResolvedValue(token('AT1'));
    expect(await bridgeAccessToken('w1')).toBe('AT1');
    expect(JSON.parse(local.getItem('bridge:w1') ?? '')).toEqual(connection);
    expect(await getBridgeConnection('w1')).toEqual(connection);
  });

  it('makes one token request for calls that overlap', async () => {
    let release: (value: Response) => void = () => undefined;
    fetchMock.mockReturnValue(new Promise<Response>((resolve) => (release = resolve)));
    const calls = [bridgeAccessToken('w1'), bridgeAccessToken('w1'), bridgeAccessToken('w1')];
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    release(token('AT1'));
    expect(await Promise.all(calls)).toEqual(['AT1', 'AT1', 'AT1']);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('holds a Web Lock named for the widget while it asks the bridge', async () => {
    const held: string[] = [];
    let chain: Promise<unknown> = Promise.resolve();
    const request = vi.fn((name: string, task: () => Promise<unknown>) => {
      const run = chain.then(async () => {
        held.push(name);
        return task();
      });
      chain = run.catch(() => undefined);
      return run;
    });
    vi.stubGlobal('navigator', { locks: { request } });
    fetchMock.mockImplementation(async () => token('AT1'));

    expect(await Promise.all([bridgeAccessToken('w1'), bridgeAccessToken('w1')])).toEqual(['AT1', 'AT1']);
    expect(held).toEqual(['panodash:bridge-token:w1', 'panodash:bridge-token:w1']);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // A cached token is served without taking the lock.
    expect(await bridgeAccessToken('w1')).toBe('AT1');
    expect(request).toHaveBeenCalledTimes(2);
  });

  it('uses a token another context put in session storage', async () => {
    session.items.set('bridge-token:w1', {
      session: 'handle',
      accessToken: 'FROM-OTHER-TAB',
      expiresAt: Date.now() + 3_600_000,
    });
    expect(await bridgeAccessToken('w1')).toBe('FROM-OTHER-TAB');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('never serves a token cached for an earlier connection', async () => {
    fetchMock.mockResolvedValueOnce(token('AT1')).mockResolvedValueOnce(token('AT2'));
    expect(await bridgeAccessToken('w1')).toBe('AT1');
    local.setItem('bridge:w1', JSON.stringify({ ...connection, session: 'second-handle' }));
    expect(await bridgeAccessToken('w1')).toBe('AT2');
    expect(JSON.parse(String(fetchMock.mock.calls[1]?.[1]?.body))).toEqual({ session: 'second-handle' });
  });

  it('refetches after the cached token is invalidated', async () => {
    fetchMock.mockResolvedValueOnce(token('AT1')).mockResolvedValueOnce(token('AT2'));
    expect(await bridgeAccessToken('w1')).toBe('AT1');
    await invalidateBridgeAccess('w1');
    expect(await bridgeAccessToken('w1')).toBe('AT2');
  });

  it('drops the cached token with the connection', async () => {
    fetchMock.mockResolvedValue(token('AT1'));
    await bridgeAccessToken('w1');
    await clearBridgeConnection('w1');
    expect(session.items.size).toBe(0);
    expect(local.getItem('bridge:w1')).toBeNull();
  });

  it('falls back to memory where session storage does not exist', async () => {
    vi.stubGlobal('chrome', undefined);
    local.setItem('bridge:dev', JSON.stringify(connection));
    fetchMock.mockResolvedValue(token('AT1'));
    expect(await bridgeAccessToken('dev')).toBe('AT1');
    expect(await bridgeAccessToken('dev')).toBe('AT1');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(JSON.parse(local.getItem('bridge:dev') ?? '')).toEqual(connection);
    await clearBridgeConnection('dev');
  });
});

describe('extension bridge client: reading bridge replies', () => {
  it('treats a bridge that names no protocols as v1 only', () => {
    expect(parseBridgeInfo(200, { providers: ['whoop'] })).toEqual({
      providers: ['whoop'],
      protocols: [1],
      pairing: 'none',
    });
  });

  it('reads the protocols and pairing mode a bridge advertises', () => {
    expect(parseBridgeInfo(200, { providers: ['whoop', 'withings'], protocols: [1, 2], pairing: 'required' })).toEqual({
      providers: ['whoop', 'withings'],
      protocols: [1, 2],
      pairing: 'required',
    });
    expect(parseBridgeInfo(200, { providers: [], protocols: [2, 'x'], pairing: 'sometimes' })).toEqual({
      providers: [],
      protocols: [2],
      pairing: 'none',
    });
  });

  it('rejects a reply that is not a bridge', () => {
    expect(() => parseBridgeInfo(404, {})).toThrow(/HTTP 404/);
    expect(() => parseBridgeInfo(200, { providers: 'whoop' })).toThrow(/bridge/);
  });

  const pairing = {
    pairing: 'handle',
    verificationUrl: 'https://accounts.example.com/pair?token=t',
    userCode: 'BCDF-2345',
    expiresAt: 2_000,
  };

  it('accepts a well-formed pairing', () => {
    expect(parseBridgePairing(pairing, 1_000)).toEqual(pairing);
    expect(
      parseBridgePairing({ ...pairing, verificationUrl: 'http://localhost:8787/pair?token=t' }, 1_000)?.verificationUrl,
    ).toBe('http://localhost:8787/pair?token=t');
  });

  it.each([
    ['a javascript: link', { verificationUrl: 'javascript:alert(1)' }],
    ['a plain http link', { verificationUrl: 'http://accounts.example.com/pair' }],
    ['an extension page', { verificationUrl: 'chrome-extension://abc/page.html' }],
    ['a missing link', { verificationUrl: undefined }],
    ['a missing handle', { pairing: '' }],
    ['markup in the code', { userCode: '<b>BCDF</b>' }],
    ['an overlong code', { userCode: 'B'.repeat(17) }],
    ['a pairing that has already expired', { expiresAt: 1_000 }],
    ['a non-numeric expiry', { expiresAt: 'soon' }],
  ])('refuses %s', (_name, change) => {
    expect(parseBridgePairing({ ...pairing, ...change }, 1_000)).toBeNull();
  });

  it('reads the one-time code from a v2 redirect', () => {
    expect(parseBridgeCodeCallback(new URL('https://x.chromiumapp.org/?bridge=ok&code=abc'))).toEqual({
      ok: true,
      code: 'abc',
    });
  });

  it('reports the bridge error from a v2 redirect', () => {
    expect(parseBridgeCodeCallback(new URL('https://x.chromiumapp.org/?bridge=error&message=Denied'))).toEqual({
      ok: false,
      error: 'Denied',
    });
  });

  it('refuses a v2 redirect without a code, including a v1-style one', () => {
    expect(parseBridgeCodeCallback(new URL('https://x.chromiumapp.org/?bridge=ok&session=handle')).ok).toBe(false);
    expect(parseBridgeCodeCallback(new URL('https://x.chromiumapp.org/')).ok).toBe(false);
  });
});
