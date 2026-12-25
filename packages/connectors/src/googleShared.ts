import type {
  ConfigField,
  ConnectionInstance,
  ConnectorGroup,
  StreamFetchResult,
} from '@panodash/widget-sdk';
import { fetchWithTimeout } from '@panodash/core/http';
import {
  clearTokens,
  expiryFrom,
  formPost,
  getRedirectUrl,
  getTokens,
  launchAuthFlow,
  pkcePair,
  randomState,
  setTokens,
} from '@panodash/core/oauth';
import {
  bridgeAccessToken,
  bridgeActivationSnapshot,
  invalidateBridgeAccess,
} from '@panodash/core/bridge';

export const GOOGLE_AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
export const GOOGLE_TOKEN_URL = 'https://oauth2.googleapis.com/token';

/** Visual group shared by all 8 Google connectors so the catalog shows one
 *  Google section while each service mints its own least-privilege OAuth connection. */
export const GOOGLE_GROUP: ConnectorGroup = {
  id: 'google',
  name: 'Google',
  icon: 'G',
  description:
    'Scoped per-service Google OAuth connections. Connect multiple Google accounts (e.g. Work + Personal) with least-privilege scopes.',
};

export interface GoogleServiceSpec {
  providerId: string;
  name: string;
  scope: string;
  permissionOrigins: readonly string[];
}

export class GoogleApiError extends Error {
  constructor(
    message: string,
    readonly errorCode: 'auth' | 'http' | 'parse',
  ) {
    super(message);
    this.name = 'GoogleApiError';
  }
}

export function googleConnectionConfigFields(): ConfigField[] {
  return [
    {
      key: 'connector',
      label: 'Connection method',
      type: 'select',
      options: [
        { value: 'bridge', label: 'Auth bridge (no app registration)' },
        { value: 'own-app', label: 'Your own Google Cloud OAuth app (keys stay local)' },
      ],
    },
  ];
}

export function googleSetupNote(apis: string, extra?: string): string {
  const detail = extra ? ` ${extra}` : '';
  return (
    `Auth bridge: no app registration — uses the bridge configured in Data sources → Auth bridge. ` +
    `Own app: enable ${apis} in Google Cloud Console, create a Web application OAuth client with ` +
    `Authorized redirect URI exactly: ${getRedirectUrl()} — keys stay local.${detail}`
  );
}

export const GOOGLE_DEFAULT_CONNECTION_CONFIG: Record<string, unknown> = {
  connector: 'bridge',
};

/** Run the own-app Google OAuth PKCE + client-secret consent flow for one ConnectionInstance. */
export async function connectGoogleOwnApp(
  connection: ConnectionInstance,
  creds: { clientId: string; clientSecret: string },
  spec: GoogleServiceSpec,
): Promise<void> {
  const existing = await getTokens(connection.id);
  const clientId = creds.clientId.trim() || existing?.clientId || '';
  const clientSecret = creds.clientSecret.trim() || existing?.clientSecret || '';
  if (!clientId || !clientSecret) {
    throw new Error(`Enter your Google OAuth Client ID and Secret for ${spec.name} first`);
  }

  const redirect = getRedirectUrl();
  const state = randomState();
  const { verifier, challenge } = await pkcePair();
  const authUrl =
    `${GOOGLE_AUTH_URL}?` +
    new URLSearchParams({
      response_type: 'code',
      client_id: clientId,
      redirect_uri: redirect,
      scope: spec.scope,
      state,
      access_type: 'offline',
      prompt: 'consent',
      include_granted_scopes: 'false',
      code_challenge: challenge,
      code_challenge_method: 'S256',
    });

  const callback = await launchAuthFlow(authUrl);
  if (callback.searchParams.get('state') !== state) {
    throw new Error('OAuth state mismatch — try again');
  }
  const errorParam = callback.searchParams.get('error');
  if (errorParam) {
    throw new Error(
      errorParam === 'access_denied'
        ? 'Google authorization was cancelled'
        : `Google OAuth error: ${errorParam}`,
    );
  }
  const code = callback.searchParams.get('code');
  if (!code) throw new Error('Google did not return an authorization code');

  const json = await formPost(GOOGLE_TOKEN_URL, {
    grant_type: 'authorization_code',
    code,
    client_id: clientId,
    client_secret: clientSecret,
    code_verifier: verifier,
    redirect_uri: redirect,
  });

  await setTokens(connection.id, {
    accessToken: String(json.access_token),
    refreshToken: json.refresh_token ? String(json.refresh_token) : existing?.refreshToken,
    expiresAt: expiryFrom(json.expires_in),
    clientId,
    clientSecret,
  });
}

async function localAccessToken(connectionId: string): Promise<string | null> {
  const tokens = await getTokens(connectionId);
  if (!tokens) return null;
  if (Date.now() < tokens.expiresAt) return tokens.accessToken;
  if (!tokens.refreshToken || !tokens.clientId || !tokens.clientSecret) return null;

  try {
    const json = await formPost(GOOGLE_TOKEN_URL, {
      grant_type: 'refresh_token',
      refresh_token: tokens.refreshToken,
      client_id: tokens.clientId,
      client_secret: tokens.clientSecret,
    });
    const next = {
      accessToken: String(json.access_token),
      refreshToken: json.refresh_token ? String(json.refresh_token) : tokens.refreshToken,
      expiresAt: expiryFrom(json.expires_in),
      clientId: tokens.clientId,
      clientSecret: tokens.clientSecret,
    };
    await setTokens(connectionId, next);
    return next.accessToken;
  } catch {
    await clearTokens(connectionId);
    return null;
  }
}

export function extractGoogleApiErrorMessage(body: unknown): string | undefined {
  if (!body || typeof body !== 'object') return undefined;
  const root = body as Record<string, unknown>;
  if (root.error && typeof root.error === 'object') {
    const err = root.error as Record<string, unknown>;
    if (typeof err.message === 'string' && err.message.trim()) return err.message.trim();
  }
  if (typeof root.error_description === 'string' && root.error_description.trim()) {
    return root.error_description.trim();
  }
  if (typeof root.message === 'string' && root.message.trim()) {
    return root.message.trim();
  }
  return undefined;
}

/**
 * Perform an authenticated Google API JSON request bound to a specific
 * ConnectionInstance (supporting unlimited named Google accounts per service).
 */
export async function googleFetchJson<T>(
  connection: ConnectionInstance | undefined,
  spec: GoogleServiceSpec,
  url: string,
  init: RequestInit = {},
): Promise<T> {
  if (!connection) {
    throw new GoogleApiError(`Select or connect a ${spec.name} connection in Data sources`, 'auth');
  }

  const bridged = connection.config.connector !== 'own-app';
  let token = bridged
    ? await bridgeAccessToken(connection.id)
    : await localAccessToken(connection.id);

  if (!token) {
    throw new GoogleApiError(`${connection.name} (${spec.name}) is not connected`, 'auth');
  }

  const send = (accessToken: string) =>
    fetchWithTimeout(url, {
      ...init,
      headers: {
        ...(init.body ? { 'Content-Type': 'application/json' } : {}),
        ...(init.headers as Record<string, string> | undefined),
        Authorization: `Bearer ${accessToken}`,
      },
    });

  let res = await send(token);
  if (res.status === 401 && bridged) {
    await invalidateBridgeAccess(connection.id);
    token = await bridgeAccessToken(connection.id);
    if (token) res = await send(token);
  }

  if (res.status === 401 || !token) {
    if (!bridged) await clearTokens(connection.id);
    throw new GoogleApiError(`${connection.name} (${spec.name}) needs reconnection`, 'auth');
  }

  const body = await res.json().catch(() => null);
  if (!res.ok) {
    const detail = extractGoogleApiErrorMessage(body);
    if (res.status === 403) {
      throw new GoogleApiError(
        detail
          ? `${spec.name} access denied: ${detail}`
          : `${spec.name} HTTP 403 — check permissions or API access`,
        'http',
      );
    }
    if (res.status === 429) {
      throw new GoogleApiError(`${spec.name} quota exceeded — increase refresh interval`, 'http');
    }
    throw new GoogleApiError(
      detail ? `${spec.name} HTTP ${res.status}: ${detail}` : `${spec.name} HTTP ${res.status}`,
      'http',
    );
  }

  if (body === null) {
    throw new GoogleApiError(`${spec.name} returned an empty or non-JSON response`, 'parse');
  }
  return body as T;
}

export function googleErrorResult(error: unknown): StreamFetchResult {
  const activation = bridgeActivationSnapshot(error);
  if (activation) return activation;
  if (error instanceof GoogleApiError) {
    return { fetchedAt: Date.now(), error: error.message, errorCode: error.errorCode };
  }
  throw error;
}
