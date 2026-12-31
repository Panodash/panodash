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

/**
 * The two alerts a TLS server sends when it shares no set of parameters with
 * the client (RFC 8446, section 4.1.1). Under a restricted group list the
 * likely cause is that the server supports none of the groups on offer.
 */
const TLS_REFUSAL = /^ERR_SSL_.*_ALERT_(?:HANDSHAKE_FAILURE|INSUFFICIENT_SECURITY)$/;

function unreachableReason(err: unknown): string {
  if (!(err instanceof Error)) return 'Provider endpoint is unreachable';
  if (err.name === 'TimeoutError') return 'Provider endpoint timed out';
  const code = (err.cause as { code?: unknown } | undefined)?.code;
  if (typeof code === 'string' && TLS_REFUSAL.test(code)) {
    return 'Provider endpoint refused the TLS handshake; check the key exchange groups in BRIDGE_TLS_GROUPS';
  }
  return 'Provider endpoint is unreachable';
}

async function request(url: string, init: RequestInit, timeoutMs: number): Promise<ProviderReply> {
  let res: Response;
  try {
    res = await fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
  } catch (err) {
    throw new ProviderError('transient', unreachableReason(err));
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

export interface GoogleProviderSpec {
  id: string;
  scope: string;
  /** Isolated providers (e.g. Gmail's restricted scope) are only enabled by
   * their own dedicated credentials, or when explicitly listed in
   * `GOOGLE_SERVICES`. */
  isolated?: boolean;
}

export const GOOGLE_PROVIDER_SPECS: readonly GoogleProviderSpec[] = [
  { id: 'google-sheets', scope: 'https://www.googleapis.com/auth/spreadsheets.readonly' },
  { id: 'google-analytics', scope: 'https://www.googleapis.com/auth/analytics.readonly' },
  { id: 'google-search-console', scope: 'https://www.googleapis.com/auth/webmasters.readonly' },
  { id: 'google-calendar', scope: 'https://www.googleapis.com/auth/calendar.events.readonly' },
  { id: 'gmail', scope: 'https://www.googleapis.com/auth/gmail.readonly', isolated: true },
  {
    id: 'youtube',
    scope: 'https://www.googleapis.com/auth/youtube.readonly https://www.googleapis.com/auth/yt-analytics.readonly',
  },
  { id: 'google-ads', scope: 'https://www.googleapis.com/auth/adwords' },
  {
    id: 'google-play',
    scope: 'https://www.googleapis.com/auth/playdeveloperreporting https://www.googleapis.com/auth/androidpublisher',
  },
];

export const GOOGLE_PROVIDER_IDS: readonly string[] = GOOGLE_PROVIDER_SPECS.map((spec) => spec.id);

function parseGoogleServices(raw: string | undefined): Set<string> | null {
  const entries = (raw ?? '')
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean);
  return entries.length > 0 ? new Set(entries) : null;
}

function makeGoogleProvider(
  spec: GoogleProviderSpec,
  creds: { clientId: string; clientSecret: string },
  env: Env,
  timeoutMs: number,
): BridgeProvider {
  const authUrl = env.GOOGLE_AUTH_URL ?? 'https://accounts.google.com/o/oauth2/v2/auth';
  const tokenUrl = env.GOOGLE_TOKEN_URL ?? 'https://oauth2.googleapis.com/token';
  const revokeUrl = env.GOOGLE_REVOKE_URL ?? 'https://oauth2.googleapis.com/revoke';

  return {
    id: spec.id,
    buildAuthUrl: ({ redirectUri, state }) =>
      `${authUrl}?` +
      new URLSearchParams({
        response_type: 'code',
        client_id: creds.clientId,
        redirect_uri: redirectUri,
        scope: spec.scope,
        state,
        access_type: 'offline',
        prompt: 'consent',
        include_granted_scopes: 'false',
      }),
    exchangeCode: async ({ code, redirectUri }) =>
      standardTokens(
        await formPost(
          tokenUrl,
          {
            grant_type: 'authorization_code',
            code,
            client_id: creds.clientId,
            client_secret: creds.clientSecret,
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
            client_id: creds.clientId,
            client_secret: creds.clientSecret,
          },
          timeoutMs,
        ),
      ),
    revoke: async (input) => {
      const reply = await formPost(revokeUrl, { token: input.refreshToken }, timeoutMs);
      if (reply.status >= 200 && reply.status < 300) return;
      // Google answers HTTP 400 with `invalid_token` when the grant was
      // already expired or revoked — which satisfies the revoke contract.
      if (reply.status === 400 && reply.json?.error === 'invalid_token') return;
      throw new ProviderError('transient', `Google revocation failed (HTTP ${reply.status})`);
    },
  };
}

function loadGoogleProviders(env: Env, timeoutMs: number): BridgeProvider[] {
  const shared =
    env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET
      ? { clientId: env.GOOGLE_CLIENT_ID, clientSecret: env.GOOGLE_CLIENT_SECRET }
      : null;
  const gmail =
    env.GMAIL_CLIENT_ID && env.GMAIL_CLIENT_SECRET
      ? { clientId: env.GMAIL_CLIENT_ID, clientSecret: env.GMAIL_CLIENT_SECRET }
      : null;
  const allowlist = parseGoogleServices(env.GOOGLE_SERVICES);
  const loaded: BridgeProvider[] = [];

  for (const spec of GOOGLE_PROVIDER_SPECS) {
    if (spec.id === 'gmail') {
      if (gmail) {
        loaded.push(makeGoogleProvider(spec, gmail, env, timeoutMs));
      } else if (shared && allowlist?.has('gmail')) {
        loaded.push(makeGoogleProvider(spec, shared, env, timeoutMs));
      }
      continue;
    }
    if (!shared) continue;
    if (allowlist && !allowlist.has(spec.id)) continue;
    loaded.push(makeGoogleProvider(spec, shared, env, timeoutMs));
  }
  return loaded;
}

export function loadProviders(env: Env, options: ProviderOptions = {}): Map<string, BridgeProvider> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_PROVIDER_TIMEOUT_MS;
  const providers = new Map<string, BridgeProvider>();
  for (const provider of [
    makeWhoop(env, timeoutMs),
    makeWithings(env, timeoutMs),
    ...loadGoogleProviders(env, timeoutMs),
  ]) {
    if (provider) providers.set(provider.id, provider);
  }
  return providers;
}
