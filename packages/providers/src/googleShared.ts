import type { ConfigField, Snapshot, WidgetInstance } from '@panodash/widget-sdk';
import {
  clearTokens,
  expiryFrom,
  formPost,
  getRedirectUrl,
  getTokens,
  launchAuthFlow,
  pkcePair,
  randomState,
  serviceCredentialKey,
  setTokens,
} from '@panodash/core/oauth';
import {
  bridgeAccessToken,
  bridgeActivationSnapshot,
  connectViaBridge,
  invalidateBridgeAccess,
  type BridgeConnectOutcome,
} from '@panodash/core/bridge';

export const GOOGLE_AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
export const GOOGLE_TOKEN_URL = 'https://oauth2.googleapis.com/token';

export type GoogleAccountScope = 'shared' | 'separate';

export interface GoogleBaseConfig {
  connector: 'bridge' | 'own-app';
  accountScope?: GoogleAccountScope;
  clientId?: string;
  clientSecret?: string;
  pollMinutes?: number;
}

export interface GoogleServiceSpec {
  /** Bridge provider ID and WidgetProvider type (e.g. 'google-sheets'). */
  providerId: string;
  /** Human-readable name (e.g. 'Google Sheets'). */
  name: string;
  /** Space-separated OAuth scopes. */
  scope: string;
  /** Optional host permission origins required to fetch data. */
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

/**
 * Credential slot for a Google widget: defaults to a service-level slot shared
 * across all widgets of the same Google service (`service:<providerId>`), with
 * an opt-in per-widget slot (`<widgetId>`) for multi-account dashboards.
 */
export function resolveGoogleCredentialKey(
  widgetId: string,
  config: Record<string, unknown>,
  providerId: string,
): string {
  return config.accountScope === 'separate' ? widgetId : serviceCredentialKey(providerId);
}

export function googleAuthConfigFields(serviceName: string): ConfigField[] {
  return [
    {
      key: 'connector',
      label: 'Connection method',
      type: 'select',
      options: [
        { value: 'bridge', label: 'Auth bridge (no app registration)' },
        { value: 'own-app', label: `Your own Google Cloud OAuth app (keys stay local)` },
      ],
    },
    {
      key: 'accountScope',
      label: 'Google account',
      type: 'select',
      help: `Share one ${serviceName} sign-in across tiles, or isolate this tile on a separate Google account.`,
      options: [
        { value: 'shared', label: `Shared ${serviceName} connection` },
        { value: 'separate', label: 'Separate account for this widget' },
      ],
    },
    {
      key: 'clientId',
      label: 'Google OAuth Client ID',
      type: 'text',
      sensitive: true,
      placeholder: '1234567890-abc….apps.googleusercontent.com',
      visibleWhen: { key: 'connector', equals: 'own-app' },
    },
    {
      key: 'clientSecret',
      label: 'Google OAuth Client Secret',
      type: 'password',
      visibleWhen: { key: 'connector', equals: 'own-app' },
    },
  ];
}

export function googleSetupNote(apis: string, extra?: string): string {
  const detail = extra ? ` ${extra}` : '';
  return (
    `Auth bridge: no app registration — uses the bridge configured in the dashboard ⋯ menu. ` +
    `Own app: enable ${apis} in Google Cloud Console, create a Web application OAuth client with ` +
    `Authorized redirect URI exactly: ${getRedirectUrl()} — keys stay local.${detail}`
  );
}

export const GOOGLE_DEFAULT_AUTH_CONFIG: Pick<
  GoogleBaseConfig,
  'connector' | 'accountScope' | 'clientId' | 'clientSecret'
> = {
  connector: 'bridge',
  accountScope: 'shared',
  clientId: '',
  clientSecret: '',
};

/** Run the OAuth consent flow for a Google widget (bridge or own-app). */
export async function connectGoogle(
  instance: WidgetInstance,
  spec: GoogleServiceSpec,
): Promise<BridgeConnectOutcome | void> {
  const config = instance.config as unknown as GoogleBaseConfig;
  const credentialKey = resolveGoogleCredentialKey(instance.id, instance.config, spec.providerId);

  if (config.connector !== 'own-app') {
    return connectViaBridge(credentialKey, spec.providerId);
  }

  const existing = await getTokens(credentialKey);
  const clientId = String(config.clientId ?? '').trim() || existing?.clientId || '';
  const clientSecret = String(config.clientSecret ?? '').trim() || existing?.clientSecret || '';
  if (!clientId || !clientSecret) {
    throw new Error(`Add your Google OAuth Client ID and Secret in the ${spec.name} widget settings first`);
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
    throw new Error(errorParam === 'access_denied' ? 'Google authorization was cancelled' : `Google OAuth error: ${errorParam}`);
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

  await setTokens(credentialKey, {
    accessToken: String(json.access_token),
    refreshToken: json.refresh_token ? String(json.refresh_token) : existing?.refreshToken,
    expiresAt: expiryFrom(json.expires_in),
    clientId,
    clientSecret,
  });
}

async function localAccessToken(credentialKey: string, config: GoogleBaseConfig): Promise<string | null> {
  const tokens = await getTokens(credentialKey);
  if (!tokens) return null;
  if (Date.now() < tokens.expiresAt) return tokens.accessToken;
  if (!tokens.refreshToken) return null;

  const clientId = String(config.clientId ?? '').trim() || tokens.clientId || '';
  const clientSecret = String(config.clientSecret ?? '').trim() || tokens.clientSecret || '';
  if (!clientId || !clientSecret) return null;

  try {
    const json = await formPost(GOOGLE_TOKEN_URL, {
      grant_type: 'refresh_token',
      refresh_token: tokens.refreshToken,
      client_id: clientId,
      client_secret: clientSecret,
    });
    const next = {
      accessToken: String(json.access_token),
      refreshToken: json.refresh_token ? String(json.refresh_token) : tokens.refreshToken,
      expiresAt: expiryFrom(json.expires_in),
      clientId,
      clientSecret,
    };
    await setTokens(credentialKey, next);
    return next.accessToken;
  } catch {
    await clearTokens(credentialKey);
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
 * Perform an authenticated Google API JSON request, resolving either the
 * shared service slot or per-widget slot, retrying once on 401 for bridged
 * tokens, and translating errors cleanly into `GoogleApiError` or
 * `BridgeActivationRequiredError` (handled by `googleErrorSnapshot`).
 */
export async function googleFetchJson<T>(
  widgetId: string,
  rawConfig: Record<string, unknown>,
  spec: GoogleServiceSpec,
  url: string,
  init: RequestInit = {},
): Promise<T> {
  const config = rawConfig as unknown as GoogleBaseConfig;
  const bridged = config.connector !== 'own-app';
  const credentialKey = resolveGoogleCredentialKey(widgetId, rawConfig, spec.providerId);

  let token = bridged
    ? await bridgeAccessToken(credentialKey)
    : await localAccessToken(credentialKey, config);

  if (!token) {
    throw new GoogleApiError(`${spec.name} is not connected`, 'auth');
  }

  const send = (accessToken: string) =>
    fetch(url, {
      ...init,
      headers: {
        ...(init.body ? { 'Content-Type': 'application/json' } : {}),
        ...(init.headers as Record<string, string> | undefined),
        Authorization: `Bearer ${accessToken}`,
      },
    });

  let res = await send(token);
  if (res.status === 401 && bridged) {
    await invalidateBridgeAccess(credentialKey);
    token = await bridgeAccessToken(credentialKey);
    if (token) res = await send(token);
  }

  if (res.status === 401 || !token) {
    if (!bridged) await clearTokens(credentialKey);
    throw new GoogleApiError(`${spec.name} is not connected`, 'auth');
  }

  const body = await res.json().catch(() => null);
  if (!res.ok) {
    const detail = extractGoogleApiErrorMessage(body);
    if (res.status === 403) {
      throw new GoogleApiError(
        detail ? `${spec.name} access denied: ${detail}` : `${spec.name} HTTP 403 — check permissions or API access`,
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

export function googleErrorSnapshot(error: unknown): Snapshot {
  const activation = bridgeActivationSnapshot(error);
  if (activation) return activation;
  if (error instanceof GoogleApiError) {
    return { fetchedAt: Date.now(), error: error.message, errorCode: error.errorCode };
  }
  throw error;
}
