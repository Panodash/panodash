/**
 * Provider registry for the auth bridge core. A provider is enabled when its
 * client id + secret are present in the environment; the bridge only ever
 * exposes the providers its operator configured.
 *
 * AUTH_URL / TOKEN_URL env overrides exist so tests (and providers'
 * sandbox environments) can point at a different host.
 */

export interface TokenSet {
  accessToken: string;
  refreshToken?: string;
  expiresInSeconds: number;
}

export interface BridgeProvider {
  id: string;
  buildAuthUrl(input: { redirectUri: string; state: string }): string;
  exchangeCode(input: { code: string; redirectUri: string }): Promise<TokenSet>;
  /** Throw `ProviderError('invalid_grant')` only when the provider says the
   * grant itself is dead. Any other failure keeps the session. */
  refresh(input: { refreshToken: string }): Promise<TokenSet>;
}

/**
 * - `invalid_grant`: the provider rejected the refresh token itself; the
 *   session can never work again and the user must reconnect.
 * - `transient`: anything else — outage, timeout, throttling, a malformed
 *   reply, or operator misconfiguration such as a rotated client secret.
 *   None of these say anything about the user's grant, so the session stays.
 */
export type ProviderErrorKind = 'invalid_grant' | 'transient';

/** Messages are built from fixed strings and status codes only, so they are
 * safe to log: they never contain tokens, codes, or provider response bodies. */
export class ProviderError extends Error {
  constructor(
    readonly kind: ProviderErrorKind,
    message: string,
  ) {
    super(message);
    this.name = 'ProviderError';
  }
}

export interface ProviderOptions {
  /** Upper bound for one call to a provider token endpoint. */
  timeoutMs?: number;
}

export const DEFAULT_PROVIDER_TIMEOUT_MS = 8_000;

type Env = Record<string, string | undefined>;

interface ProviderReply {
  status: number;
  json: Record<string, unknown> | null;
}

async function formPost(
  url: string,
  params: Record<string, string>,
  timeoutMs: number,
): Promise<ProviderReply> {
  let res: Response;
  try {
    res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams(params).toString(),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    const timedOut = err instanceof Error && err.name === 'TimeoutError';
    throw new ProviderError(
      'transient',
      timedOut ? 'Provider token endpoint timed out' : 'Provider token endpoint is unreachable',
    );
  }
  const json = (await res.json().catch(() => null)) as Record<string, unknown> | null;
  return { status: res.status, json: json && typeof json === 'object' ? json : null };
}

function standardTokenSet(json: Record<string, unknown>): TokenSet {
  if (typeof json.access_token !== 'string' || json.access_token === '') {
    throw new ProviderError('transient', 'Provider returned no access token');
  }
  return {
    accessToken: json.access_token,
    refreshToken: typeof json.refresh_token === 'string' ? json.refresh_token : undefined,
    expiresInSeconds: Number(json.expires_in) || 3600,
  };
}

/** RFC 6749 `invalid_grant`, plus the code some OAuth servers use for a
 * refresh token that was already rotated away. */
const DEAD_GRANT_CODES = new Set(['invalid_grant', 'token_inactive']);

/** RFC 6749 token endpoint: errors are HTTP 400/401 with an `error` code. */
function standardTokens({ status, json }: ProviderReply): TokenSet {
  if (status >= 200 && status < 300 && json) return standardTokenSet(json);
  const code = typeof json?.error === 'string' ? json.error : '';
  if ((status === 400 || status === 401) && DEAD_GRANT_CODES.has(code)) {
    throw new ProviderError('invalid_grant', 'Provider rejected the grant');
  }
  throw new ProviderError('transient', `Provider token endpoint failed (HTTP ${status})`);
}

function makeWhoop(env: Env, timeoutMs: number): BridgeProvider | null {
  const clientId = env.WHOOP_CLIENT_ID;
  const clientSecret = env.WHOOP_CLIENT_SECRET;
  if (!clientId || !clientSecret) return null;
  const authUrl = env.WHOOP_AUTH_URL ?? 'https://api.prod.whoop.com/oauth/oauth2/auth';
  const tokenUrl = env.WHOOP_TOKEN_URL ?? 'https://api.prod.whoop.com/oauth/oauth2/token';
  return {
    id: 'whoop',
    buildAuthUrl: ({ redirectUri, state }) =>
      `${authUrl}?` +
      new URLSearchParams({
        response_type: 'code',
        client_id: clientId,
        redirect_uri: redirectUri,
        scope: 'offline read:recovery read:cycles read:sleep',
        state,
      }),
    exchangeCode: async ({ code, redirectUri }) =>
      standardTokens(
        await formPost(
          tokenUrl,
          {
            grant_type: 'authorization_code',
            code,
            client_id: clientId,
            client_secret: clientSecret,
            redirect_uri: redirectUri,
          },
          timeoutMs,
        ),
      ),
    refresh: async ({ refreshToken }) =>
      standardTokens(
        await formPost(
          tokenUrl,
          {
            grant_type: 'refresh_token',
            refresh_token: refreshToken,
            client_id: clientId,
            client_secret: clientSecret,
            scope: 'offline',
          },
          timeoutMs,
        ),
      ),
  };
}

/** Withings' "Authentication failed" status family. Its other families
 * (invalid params — which is also what a wrong client secret returns —
 * throttling, timeouts, generic errors) say nothing about the user's grant. */
const WITHINGS_DEAD_GRANT_STATUSES = new Set([100, 101, 102, 200, 401]);

/** Withings answers HTTP 200 with a {status, body} envelope, errors included. */
function unwrapWithings({ status, json }: ProviderReply): Record<string, unknown> {
  if (status < 200 || status >= 300 || !json) {
    throw new ProviderError('transient', `Withings token endpoint failed (HTTP ${status})`);
  }
  const envelopeStatus = Number(json.status);
  if (envelopeStatus === 0) {
    return json.body && typeof json.body === 'object' ? (json.body as Record<string, unknown>) : {};
  }
  const detail = typeof json.error === 'string' ? json.error : '';
  if (WITHINGS_DEAD_GRANT_STATUSES.has(envelopeStatus) || /invalid_grant|invalid refresh_token/i.test(detail)) {
    throw new ProviderError('invalid_grant', 'Withings rejected the grant');
  }
  throw new ProviderError(
    'transient',
    `Withings error ${Number.isFinite(envelopeStatus) ? envelopeStatus : 'unknown'}`,
  );
}

function makeWithings(env: Env, timeoutMs: number): BridgeProvider | null {
  const clientId = env.WITHINGS_CLIENT_ID;
  const clientSecret = env.WITHINGS_CLIENT_SECRET;
  if (!clientId || !clientSecret) return null;
  const authUrl = env.WITHINGS_AUTH_URL ?? 'https://account.withings.com/oauth2_user/authorize2';
  const tokenUrl = env.WITHINGS_TOKEN_URL ?? 'https://wbsapi.withings.net/v2/oauth2';
  return {
    id: 'withings',
    buildAuthUrl: ({ redirectUri, state }) =>
      `${authUrl}?` +
      new URLSearchParams({
        response_type: 'code',
        client_id: clientId,
        scope: 'user.activity,user.metrics',
        redirect_uri: redirectUri,
        state,
      }),
    exchangeCode: async ({ code, redirectUri }) =>
      standardTokenSet(
        unwrapWithings(
          await formPost(
            tokenUrl,
            {
              action: 'requesttoken',
              grant_type: 'authorization_code',
              client_id: clientId,
              client_secret: clientSecret,
              code,
              redirect_uri: redirectUri,
            },
            timeoutMs,
          ),
        ),
      ),
    refresh: async ({ refreshToken }) =>
      standardTokenSet(
        unwrapWithings(
          await formPost(
            tokenUrl,
            {
              action: 'requesttoken',
              grant_type: 'refresh_token',
              client_id: clientId,
              client_secret: clientSecret,
              refresh_token: refreshToken,
            },
            timeoutMs,
          ),
        ),
      ),
  };
}

export function loadProviders(env: Env, options: ProviderOptions = {}): Map<string, BridgeProvider> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_PROVIDER_TIMEOUT_MS;
  const providers = new Map<string, BridgeProvider>();
  for (const provider of [makeWhoop(env, timeoutMs), makeWithings(env, timeoutMs)]) {
    if (provider) providers.set(provider.id, provider);
  }
  return providers;
}
