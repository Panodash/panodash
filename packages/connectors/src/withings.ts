import type {
  ConnectionInstance,
  ConnectorDefinition,
  Direction,
  StreamDefinition,
  StreamFetchResult,
} from '@panodash/widget-sdk';
import {
  clearTokens,
  expiryFrom,
  formPost,
  getRedirectUrl,
  getTokens,
  launchAuthFlow,
  randomState,
  setTokens,
} from '@panodash/core/oauth';
import { addDays, ymdLocal } from '@panodash/core/dates';
import {
  bridgeAccessToken,
  bridgeActivationSnapshot,
  invalidateBridgeAccess,
} from '@panodash/core/bridge';

export type WithingsMetric = 'steps' | 'weight';

const TOKEN_URL = 'https://wbsapi.withings.net/v2/oauth2';

export const WITHINGS_METRICS: Record<
  WithingsMetric,
  { id: string; label: string; unit?: string; direction: Direction; decimals?: number }
> = {
  steps: { id: 'steps', label: 'Steps today', direction: 'up-good' },
  weight: { id: 'weight', label: 'Weight (latest)', unit: 'kg', direction: 'neutral', decimals: 1 },
};

interface WithingsEnvelope {
  status?: number;
  error?: string;
  body?: Record<string, unknown>;
}

function unwrap(json: Record<string, unknown>): Record<string, unknown> {
  const env = json as WithingsEnvelope;
  if (env.status !== 0) {
    throw new Error(`Withings error ${env.status ?? '?'}${env.error ? ` — ${env.error}` : ''}`);
  }
  return env.body ?? {};
}

export const WITHINGS_SCOPES = 'user.activity,user.metrics';

export async function connectWithingsOwnApp(
  connection: ConnectionInstance,
  creds: { clientId: string; clientSecret: string },
): Promise<void> {
  const existing = await getTokens(connection.id);
  const clientId = creds.clientId.trim() || existing?.clientId || '';
  const clientSecret = creds.clientSecret.trim() || existing?.clientSecret || '';
  if (!clientId || !clientSecret) {
    throw new Error('Enter your Withings Client ID and Secret first');
  }
  const redirect = getRedirectUrl();
  const state = randomState();
  const authUrl =
    'https://account.withings.com/oauth2_user/authorize2?' +
    new URLSearchParams({
      response_type: 'code',
      client_id: clientId,
      scope: WITHINGS_SCOPES,
      redirect_uri: redirect,
      state,
    });
  const callback = await launchAuthFlow(authUrl);
  if (callback.searchParams.get('state') !== state) throw new Error('OAuth state mismatch — try again');
  const code = callback.searchParams.get('code');
  if (!code) throw new Error('Withings did not return an authorization code');
  const body = unwrap(
    await formPost(TOKEN_URL, {
      action: 'requesttoken',
      grant_type: 'authorization_code',
      client_id: clientId,
      client_secret: clientSecret,
      code,
      redirect_uri: redirect,
    }),
  );
  await setTokens(connection.id, {
    accessToken: String(body.access_token),
    refreshToken: body.refresh_token ? String(body.refresh_token) : undefined,
    expiresAt: expiryFrom(body.expires_in),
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
    const body = unwrap(
      await formPost(TOKEN_URL, {
        action: 'requesttoken',
        grant_type: 'refresh_token',
        client_id: tokens.clientId,
        client_secret: tokens.clientSecret,
        refresh_token: tokens.refreshToken,
      }),
    );
    const next = {
      accessToken: String(body.access_token),
      refreshToken: body.refresh_token ? String(body.refresh_token) : tokens.refreshToken,
      expiresAt: expiryFrom(body.expires_in),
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

/** Most recent weight in kg from a getmeas response (grps newest-first). */
export function latestWithingsKg(
  measuregrps: Array<{ measures?: Array<{ type: number; value: number; unit: number }> }>,
): number | undefined {
  for (const grp of measuregrps) {
    const m = grp.measures?.find((x) => x.type === 1);
    if (m) return Math.round(m.value * Math.pow(10, m.unit) * 10) / 10;
  }
  return undefined;
}

async function fetchWithingsMetric(metric: WithingsMetric, token: string): Promise<StreamFetchResult> {
  const spec = WITHINGS_METRICS[metric];
  const auth = { Authorization: `Bearer ${token}` };
  if (metric === 'weight') {
    const body = unwrap(
      await formPost(
        'https://wbsapi.withings.net/measure',
        { action: 'getmeas', meastype: '1', category: '1' },
        auth,
      ),
    );
    const value = latestWithingsKg(
      (body.measuregrps as Array<{ measures?: Array<{ type: number; value: number; unit: number }> }>) ?? [],
    );
    if (value === undefined) {
      return { fetchedAt: Date.now(), error: 'No weight measurements found', errorCode: 'parse' };
    }
    return {
      fetchedAt: Date.now(),
      metric: { value, unit: spec.unit, decimals: spec.decimals, direction: spec.direction },
    };
  }

  const body = unwrap(
    await formPost(
      'https://wbsapi.withings.net/v2/measure',
      {
        action: 'getactivity',
        startdateymd: ymdLocal(addDays(new Date(), -7)),
        enddateymd: ymdLocal(),
      },
      auth,
    ),
  );
  const activities = (body.activities as Array<{ date?: string; steps?: number }>) ?? [];
  for (let i = activities.length - 1; i >= 0; i--) {
    const steps = activities[i]?.steps;
    if (typeof steps === 'number') {
      return {
        fetchedAt: Date.now(),
        metric: { value: steps, unit: spec.unit, decimals: spec.decimals, direction: spec.direction },
      };
    }
  }
  return { fetchedAt: Date.now(), error: 'No activity in the last 7 days', errorCode: 'parse' };
}

function makeWithingsStream(metric: WithingsMetric): StreamDefinition {
  const spec = WITHINGS_METRICS[metric];
  return {
    id: spec.id,
    name: spec.label,
    description: `${spec.label} from Withings.`,
    facets: ['metric'],
    quickAddDefault: true,
    configFields: [],
    defaultConfig: {},
    defaultName: (_config, conn) => (conn ? `${conn.name}: ${spec.label}` : `Withings ${spec.label}`),
    defaultPollMinutes: 30,
    fetch: async ({ connection }): Promise<StreamFetchResult> => {
      if (!connection) {
        return { fetchedAt: Date.now(), error: 'Connect Withings in Data sources', errorCode: 'auth' };
      }
      const bridged = connection.config.connector !== 'own-app';
      const authError: StreamFetchResult = {
        fetchedAt: Date.now(),
        error: `${connection.name} is not connected`,
        errorCode: 'auth',
      };
      let token: string | null;
      try {
        token = bridged ? await bridgeAccessToken(connection.id) : await localAccessToken(connection.id);
      } catch (err) {
        const activation = bridgeActivationSnapshot(err);
        if (activation) return activation;
        throw err;
      }
      if (!token) return authError;

      try {
        return await fetchWithingsMetric(metric, token);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        if (!/error 401/.test(message)) return { fetchedAt: Date.now(), error: message, errorCode: 'http' };
        if (bridged) {
          await invalidateBridgeAccess(connection.id);
          let fresh: string | null;
          try {
            fresh = await bridgeAccessToken(connection.id);
          } catch (e) {
            const activation = bridgeActivationSnapshot(e);
            if (activation) return activation;
            throw e;
          }
          if (fresh) {
            try {
              return await fetchWithingsMetric(metric, fresh);
            } catch {
              return authError;
            }
          }
          return authError;
        }
        await clearTokens(connection.id);
        return authError;
      }
    },
  };
}

export const withingsConnector: ConnectorDefinition = {
  id: 'withings',
  name: 'Withings',
  category: 'health',
  description: 'Steps and weight from Withings scales and trackers (OAuth).',
  icon: '⚖️',
  auth: {
    kind: 'oauth-confidential',
    bridgeProviderId: 'withings',
    setupNote: () =>
      'Auth bridge: no app registration — uses the bridge configured in Data sources → Auth bridge. ' +
      `Own app: register at developer.withings.com with Callback URL exactly: ${getRedirectUrl()} — keys stay local.`,
    connectOwnApp: connectWithingsOwnApp,
  },
  configFields: [
    {
      key: 'connector',
      label: 'Connection method',
      type: 'select',
      options: [
        { value: 'bridge', label: 'Auth bridge (no app registration)' },
        { value: 'own-app', label: 'Your own Withings app (keys stay local)' },
      ],
    },
  ],
  defaultConfig: { connector: 'bridge' },
  permissionOrigins: () => ['https://wbsapi.withings.net/*'],
  streams: (Object.keys(WITHINGS_METRICS) as WithingsMetric[]).map(makeWithingsStream),
};
