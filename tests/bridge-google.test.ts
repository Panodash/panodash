import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  GOOGLE_PROVIDER_IDS,
  loadProviders,
  ProviderError,
  type BridgeProvider,
} from '@panodash/bridge-core';
import { ConfigError, loadConfig } from '../apps/bridge/src/config.ts';
import { createStore } from '../apps/bridge/src/store.ts';
import { deleteJson, EXT_REDIRECT, listen, postJson, startBridge } from './helpers/bridge.ts';

function readForm(req: IncomingMessage): Promise<URLSearchParams> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => resolve(new URLSearchParams(Buffer.concat(chunks).toString('utf8'))));
  });
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body));
}

function mockGoogle() {
  const control: {
    tokenError: { status: number; body: unknown } | null;
    revokeStatus: number;
    revokeBody: unknown;
  } = {
    tokenError: null,
    revokeStatus: 200,
    revokeBody: {},
  };
  const tokenCalls: Record<string, string>[] = [];
  const revokeTokens: string[] = [];

  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const form = await readForm(req);
    if (url.pathname === '/token') {
      const entry: Record<string, string> = {};
      for (const [k, v] of form.entries()) entry[k] = v;
      tokenCalls.push(entry);
      if (control.tokenError) return sendJson(res, control.tokenError.status, control.tokenError.body);
      if (entry.grant_type === 'authorization_code') {
        return sendJson(res, 200, {
          access_token: 'G-AT-1',
          refresh_token: 'G-RT-1',
          expires_in: 3600,
          token_type: 'Bearer',
        });
      }
      if (entry.grant_type === 'refresh_token') {
        // Google omits refresh_token on normal refresh responses.
        return sendJson(res, 200, {
          access_token: 'G-AT-2',
          expires_in: 3600,
          token_type: 'Bearer',
        });
      }
      return sendJson(res, 400, { error: 'unsupported_grant_type' });
    }
    if (url.pathname === '/revoke') {
      revokeTokens.push(form.get('token') ?? '');
      return sendJson(res, control.revokeStatus, control.revokeBody);
    }
    return sendJson(res, 404, { error: 'not_found' });
  });

  return {
    server,
    control,
    tokenCalls,
    revokeTokens,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

describe('Google bridge providers', () => {
  const google = mockGoogle();
  let mockUrl = '';

  beforeAll(async () => {
    mockUrl = await listen(google.server);
  });

  afterAll(() => google.close());

  beforeEach(() => {
    google.control.tokenError = null;
    google.control.revokeStatus = 200;
    google.control.revokeBody = {};
    google.tokenCalls.length = 0;
    google.revokeTokens.length = 0;
  });

  const baseEnv = () => ({
    GOOGLE_CLIENT_ID: 'g-cid',
    GOOGLE_CLIENT_SECRET: 'g-sec',
    GOOGLE_AUTH_URL: `${mockUrl}/auth`,
    GOOGLE_TOKEN_URL: `${mockUrl}/token`,
    GOOGLE_REVOKE_URL: `${mockUrl}/revoke`,
  });

  it('registers the 7 non-restricted services by default and keeps gmail isolated', () => {
    const providers = loadProviders(baseEnv());
    expect([...providers.keys()].sort()).toEqual(
      GOOGLE_PROVIDER_IDS.filter((id) => id !== 'gmail').sort(),
    );
    expect(providers.has('gmail')).toBe(false);
  });

  it('enables gmail with dedicated credentials without enabling other Google services', () => {
    const providers = loadProviders({
      GMAIL_CLIENT_ID: 'gmail-cid',
      GMAIL_CLIENT_SECRET: 'gmail-sec',
      GOOGLE_AUTH_URL: `${mockUrl}/auth`,
    });
    expect([...providers.keys()]).toEqual(['gmail']);
    const authUrl = new URL(
      providers.get('gmail')!.buildAuthUrl({ redirectUri: 'http://localhost/cb', state: 'st' }),
    );
    expect(authUrl.searchParams.get('client_id')).toBe('gmail-cid');
    expect(authUrl.searchParams.get('scope')).toBe('https://www.googleapis.com/auth/gmail.readonly');
  });

  it('respects GOOGLE_SERVICES allowlist and allows self-hosters to opt into gmail explicitly', () => {
    const subset = loadProviders({
      ...baseEnv(),
      GOOGLE_SERVICES: 'google-sheets, google-analytics',
    });
    expect([...subset.keys()].sort()).toEqual(['google-analytics', 'google-sheets']);

    const withGmail = loadProviders({
      ...baseEnv(),
      GOOGLE_SERVICES: 'google-sheets,gmail',
    });
    expect([...withGmail.keys()].sort()).toEqual(['gmail', 'google-sheets']);
    const gmailAuth = new URL(
      withGmail.get('gmail')!.buildAuthUrl({ redirectUri: 'http://localhost/cb', state: 's' }),
    );
    expect(gmailAuth.searchParams.get('client_id')).toBe('g-cid');
  });

  it('builds least-privilege auth URLs with offline access and forced consent', () => {
    const sheets = loadProviders(baseEnv()).get('google-sheets')!;
    const authUrl = new URL(sheets.buildAuthUrl({ redirectUri: 'https://bridge.example/cb', state: 'xyz' }));
    expect(authUrl.searchParams.get('response_type')).toBe('code');
    expect(authUrl.searchParams.get('client_id')).toBe('g-cid');
    expect(authUrl.searchParams.get('redirect_uri')).toBe('https://bridge.example/cb');
    expect(authUrl.searchParams.get('scope')).toBe('https://www.googleapis.com/auth/spreadsheets.readonly');
    expect(authUrl.searchParams.get('state')).toBe('xyz');
    expect(authUrl.searchParams.get('access_type')).toBe('offline');
    expect(authUrl.searchParams.get('prompt')).toBe('consent');
    expect(authUrl.searchParams.get('include_granted_scopes')).toBe('false');
  });

  it('exchanges codes, refreshes without rotation, and classifies invalid_grant', async () => {
    const sheets = loadProviders(baseEnv()).get('google-sheets')!;
    const initial = await sheets.exchangeCode({ code: 'auth-code', redirectUri: 'https://bridge.example/cb' });
    expect(initial).toEqual({ accessToken: 'G-AT-1', refreshToken: 'G-RT-1', expiresInSeconds: 3600 });

    const refreshed = await sheets.refresh({ refreshToken: 'G-RT-1' });
    expect(refreshed).toEqual({ accessToken: 'G-AT-2', refreshToken: undefined, expiresInSeconds: 3600 });

    google.control.tokenError = { status: 400, body: { error: 'invalid_grant' } };
    await expect(sheets.refresh({ refreshToken: 'G-RT-dead' })).rejects.toMatchObject({
      name: 'ProviderError',
      kind: 'invalid_grant',
    } satisfies Partial<ProviderError>);
  });

  it('revokes grants and treats 400 invalid_token as already revoked', async () => {
    const sheets = loadProviders(baseEnv()).get('google-sheets')!;
    await expect(sheets.revoke!({ refreshToken: 'G-RT-1' })).resolves.toBeUndefined();
    expect(google.revokeTokens).toEqual(['G-RT-1']);

    google.control.revokeStatus = 400;
    google.control.revokeBody = { error: 'invalid_token' };
    await expect(sheets.revoke!({ refreshToken: 'G-RT-already-gone' })).resolves.toBeUndefined();

    google.control.revokeStatus = 500;
    google.control.revokeBody = { error: 'server_error' };
    await expect(sheets.revoke!({ refreshToken: 'G-RT-err' })).rejects.toThrow('Google revocation failed (HTTP 500)');
  });

  it('runs full connect, refresh, and disconnect lifecycle through the bridge server', async () => {
    const providers: Map<string, BridgeProvider> = loadProviders({
      ...baseEnv(),
      GOOGLE_SERVICES: 'google-sheets',
    });
    const store = createStore();
    const bridge = await startBridge((baseUrl) => ({
      baseUrl,
      providers,
      store,
      rateLimitPerMinute: Infinity,
    }));
    try {
      const start = (await (
        await postJson(`${bridge.url}/v1/auth/google-sheets/start`, { extensionRedirect: EXT_REDIRECT })
      ).json()) as { authUrl: string; session: string };
      const state = new URL(start.authUrl).searchParams.get('state') ?? '';
      const callback = await fetch(
        `${bridge.url}/v1/auth/google-sheets/callback?code=c1&state=${encodeURIComponent(state)}`,
        { redirect: 'manual' },
      );
      expect(new URL(callback.headers.get('location') ?? '').searchParams.get('bridge')).toBe('ok');

      // Expire the cached access token so /v1/token exercises refresh without rotation.
      const saved = (await store.getSession(start.session))!;
      await store.putSession(start.session, { ...saved, accessExpiresAt: Date.now() - 1 });

      const tokenRes = await postJson(`${bridge.url}/v1/token`, { session: start.session });
      expect(tokenRes.status).toBe(200);
      expect(await tokenRes.json()).toMatchObject({ accessToken: 'G-AT-2', provider: 'google-sheets' });
      expect((await store.getSession(start.session))?.refreshToken).toBe('G-RT-1');

      const delRes = await deleteJson(`${bridge.url}/v1/session`, { session: start.session });
      expect(delRes.status).toBe(200);
      expect(google.revokeTokens).toEqual(['G-RT-1']);
    } finally {
      await bridge.close();
    }
  });
});

describe('reference bridge Google config validation', () => {
  it('accepts GOOGLE or GMAIL credential pairs and rejects half-set pairs or unknown services', () => {
    expect(loadConfig({ GOOGLE_CLIENT_ID: 'id', GOOGLE_CLIENT_SECRET: 'sec' }).port).toBe(8787);
    expect(loadConfig({ GMAIL_CLIENT_ID: 'id', GMAIL_CLIENT_SECRET: 'sec' }).port).toBe(8787);
    expect(
      loadConfig({
        GOOGLE_CLIENT_ID: 'id',
        GOOGLE_CLIENT_SECRET: 'sec',
        GOOGLE_SERVICES: 'google-sheets,google-analytics',
      }).port,
    ).toBe(8787);

    expect(() => loadConfig({ GOOGLE_CLIENT_ID: 'id' })).toThrow(ConfigError);
    expect(() => loadConfig({ GMAIL_CLIENT_SECRET: 'sec' })).toThrow(ConfigError);
    expect(() =>
      loadConfig({
        GOOGLE_CLIENT_ID: 'id',
        GOOGLE_CLIENT_SECRET: 'sec',
        GOOGLE_SERVICES: 'google-sheets,google-unknown',
      }),
    ).toThrow(/unknown Google provider/);
  });
});
