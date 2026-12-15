import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  bridgeAccessToken,
  BridgeActivationRequiredError,
  BridgeUnavailableError,
  getBridgeConnection,
} from '@panodash/core/bridge';

/** `@panodash/core/storage` falls back to localStorage outside the extension. */
function memoryLocalStorage() {
  const items = new Map<string, string>();
  return {
    getItem: (key: string) => items.get(key) ?? null,
    setItem: (key: string, value: string) => void items.set(key, value),
    removeItem: (key: string) => void items.delete(key),
    key: (index: number) => [...items.keys()][index] ?? null,
    get length() {
      return items.size;
    },
  };
}

function reply(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

describe('extension bridge client: token requests', () => {
  const connection = { url: 'https://bridge.example.com', provider: 'whoop', session: 'handle' };
  const fetchMock = vi.fn<typeof fetch>();

  beforeEach(() => {
    const storage = memoryLocalStorage();
    storage.setItem('bridge:w1', JSON.stringify(connection));
    vi.stubGlobal('localStorage', storage);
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
});
