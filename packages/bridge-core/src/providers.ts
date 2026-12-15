/**
 * Provider registry for the auth bridge core. A provider is enabled when its
 * client id + secret are present in the environment; the bridge only ever
 * exposes the providers its operator configured.
 *
 * AUTH_URL / TOKEN_URL / API_URL env overrides exist so tests (and
 * providers' sandbox environments) can point at a different host.
 */
import { createHmac } from 'node:crypto';

export interface TokenSet {
  accessToken: string;
  refreshToken?: string;
  expiresInSeconds: number;
  /** The provider's stable identifier for the user, when it is known. */
  providerUserId?: string;
}

export interface RevokeInput {
  refreshToken: string;
  accessToken?: string;
  accessExpiresAt?: number;
  providerUserId?: string;
}

export interface BridgeProvider {
  id: string;
  buildAuthUrl(input: { redirectUri: string; state: string }): string;
  exchangeCode(input: { code: string; redirectUri: string }): Promise<TokenSet>;
  /** Throw `ProviderError('invalid_grant')` only when the provider says the
   * grant itself is dead. Any other failure keeps the session. Bound the
   * call well below the bridge's refresh lease (15 seconds by default). */
  refresh(input: { refreshToken: string }): Promise<TokenSet>;
  /** End the user's grant at the provider. Resolves when the grant is gone,
   * including when it was already gone; throws when that is not known.
   * Omit for providers with no revocation call. */
  revoke?(input: RevokeInput): Promise<void>;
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
  /** Upper bound for one call to a provider endpoint. */
  timeoutMs?: number;
}

export const DEFAULT_PROVIDER_TIMEOUT_MS = 8_000;

type Env = Record<string, string | undefined>;

interface ProviderReply {
  status: number;
  json: Record<string, unknown> | null;
}

const ACCESS_SLACK_MS = 60 * 1000;

function enabled(value: string | undefined): boolean {
  return value === '1' || value?.toLowerCase() === 'true';
}

async function request(url: string, init: RequestInit, timeoutMs: number): Promise<ProviderReply> {
  let res: Response;
  try {
    res = await fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
  } catch (err) {
    const timedOut = err instanceof Error && err.name === 'TimeoutError';
    throw new ProviderError('transient', timedOut ? 'Provider endpoint timed out' : 'Provider endpoint is unreachable');
  }
  const json = (await res.json().catch(() => null)) as Record<string, unknown> | null;
  return { status: res.status, json: json && typeof json === 'object' ? json : null };
}

function formPost(url: string, params: Record<string, string>, timeoutMs: number): Promise<ProviderReply> {
  return request(
    url,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams(params).toString(),
    },
    timeoutMs,
  );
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

/** The access token on file, if it will still be valid for the next call. */
function usableAccessToken(input: RevokeInput): string | undefined {
  return input.accessToken && input.accessExpiresAt && Date.now() < input.accessExpiresAt - ACCESS_SLACK_MS
    ? input.accessToken
    : undefined;
}

function isDeadGrant(err: unknown): boolean {
  return err instanceof ProviderError && err.kind === 'invalid_grant';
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
  const apiUrl = (env.WHOOP_API_URL ?? 'https://api.prod.whoop.com/developer').replace(/\/+$/, '');
  // WHOOP only exposes its user id through the profile endpoint, whose
  // scope also grants name and email. Operators who need the id (to match
  // deauthorization notices to sessions) opt in; nobody else asks for it.
  const identifyUsers = enabled(env.WHOOP_IDENTIFY_USERS);
  const scope = `offline read:recovery read:cycles read:sleep${identifyUsers ? ' read:profile' : ''}`;

  const bearer = (accessToken: string) => ({ Authorization: `Bearer ${accessToken}` });

  async function userId(accessToken: string): Promise<string> {
    const { status, json } = await request(
      `${apiUrl}/v2/user/profile/basic`,
      { headers: bearer(accessToken) },
      timeoutMs,
    );
    const id = json?.user_id;
    if (status !== 200 || (typeof id !== 'number' && typeof id !== 'string')) {
      throw new ProviderError('transient', `WHOOP profile lookup failed (HTTP ${status})`);
    }
    return String(id);
  }

  const refresh: BridgeProvider['refresh'] = async ({ refreshToken }) =>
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
    );

  const revokeWith = (accessToken: string) =>
    request(`${apiUrl}/v2/user/access`, { method: 'DELETE', headers: bearer(accessToken) }, timeoutMs);

  return {
    id: 'whoop',
    buildAuthUrl: ({ redirectUri, state }) =>
      `${authUrl}?` +
      new URLSearchParams({
        response_type: 'code',
        client_id: clientId,
        redirect_uri: redirectUri,
        scope,
        state,
      }),
    exchangeCode: async ({ code, redirectUri }) => {
      const tokens = standardTokens(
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
      );
      return identifyUsers ? { ...tokens, providerUserId: await userId(tokens.accessToken) } : tokens;
    },
    refresh,
    // WHOOP revokes by access token, so a stale one has to be refreshed
    // first. A grant the provider already considers dead counts as revoked.
    revoke: async (input) => {
      let accessToken = usableAccessToken(input);
      let reply = accessToken ? await revokeWith(accessToken) : null;
      if (!reply || reply.status === 401) {
        try {
          accessToken = (await refresh({ refreshToken: input.refreshToken })).accessToken;
        } catch (err) {
          if (isDeadGrant(err)) return;
          throw err;
        }
        reply = await revokeWith(accessToken);
      }
      if (reply.status < 200 || reply.status >= 300) {
        throw new ProviderError('transient', `WHOOP revocation failed (HTTP ${reply.status})`);
      }
    },
  };
}

/** Withings' "Authentication failed" status family. Its other families
 * (invalid params — which is also what a wrong client secret returns —
 * throttling, timeouts, generic errors) say nothing about the user's grant. */
const WITHINGS_DEAD_GRANT_STATUSES = new Set([100, 101, 102, 200, 401]);

/** Withings answers HTTP 200 with a {status, body} envelope, errors
 * included. `grantCall` is false for signed calls that carry no user token:
 * there an authentication failure is about the client, not the user. */
function unwrapWithings({ status, json }: ProviderReply, grantCall = true): Record<string, unknown> {
  if (status < 200 || status >= 300 || !json) {
    throw new ProviderError('transient', `Withings endpoint failed (HTTP ${status})`);
  }
  const envelopeStatus = Number(json.status);
  if (envelopeStatus === 0) {
    return json.body && typeof json.body === 'object' ? (json.body as Record<string, unknown>) : {};
  }
  const detail = typeof json.error === 'string' ? json.error : '';
  if (
    grantCall &&
    (WITHINGS_DEAD_GRANT_STATUSES.has(envelopeStatus) || /invalid_grant|invalid refresh_token/i.test(detail))
  ) {
    throw new ProviderError('invalid_grant', 'Withings rejected the grant');
  }
  throw new ProviderError(
    'transient',
    `Withings error ${Number.isFinite(envelopeStatus) ? envelopeStatus : 'unknown'}`,
  );
}

/** Withings returns the user id with every token response. */
function withingsTokenSet(body: Record<string, unknown>): TokenSet {
  const userId = body.userid;
  return {
    ...standardTokenSet(body),
    ...(typeof userId === 'string' || typeof userId === 'number' ? { providerUserId: String(userId) } : {}),
  };
}

function makeWithings(env: Env, timeoutMs: number): BridgeProvider | null {
  const clientId = env.WITHINGS_CLIENT_ID;
  const clientSecret = env.WITHINGS_CLIENT_SECRET;
  if (!clientId || !clientSecret) return null;
  const authUrl = env.WITHINGS_AUTH_URL ?? 'https://account.withings.com/oauth2_user/authorize2';
  const tokenUrl = env.WITHINGS_TOKEN_URL ?? 'https://wbsapi.withings.net/v2/oauth2';
  const signatureUrl = env.WITHINGS_SIGNATURE_URL ?? 'https://wbsapi.withings.net/v2/signature';

  /** Withings signs the values of action, client_id and nonce/timestamp. */
  const sign = (action: string, last: string) =>
    createHmac('sha256', clientSecret).update(`${action},${clientId},${last}`).digest('hex');

  const refresh: BridgeProvider['refresh'] = async ({ refreshToken }) =>
    withingsTokenSet(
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
    );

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
      withingsTokenSet(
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
    refresh,
    // Withings revokes by user id in a signed call, with a single-use nonce.
    revoke: async (input) => {
      let userId = input.providerUserId;
      if (!userId) {
        // Sessions stored before the id was kept: a refresh returns it.
        try {
          userId = (await refresh({ refreshToken: input.refreshToken })).providerUserId;
        } catch (err) {
          if (isDeadGrant(err)) return;
          throw err;
        }
      }
      if (!userId) throw new ProviderError('transient', 'Withings did not identify the user to revoke');
      const timestamp = String(Math.floor(Date.now() / 1000));
      const { nonce } = unwrapWithings(
        await formPost(
          signatureUrl,
          { action: 'getnonce', client_id: clientId, timestamp, signature: sign('getnonce', timestamp) },
          timeoutMs,
        ),
        false,
      );
      if (typeof nonce !== 'string' || nonce === '') {
        throw new ProviderError('transient', 'Withings returned no nonce');
      }
      unwrapWithings(
        await formPost(
          tokenUrl,
          { action: 'revoke', client_id: clientId, userid: userId, nonce, signature: sign('revoke', nonce) },
          timeoutMs,
        ),
        false,
      );
    },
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
