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
import {
  bridgeAccessToken,
  bridgeActivationSnapshot,
  invalidateBridgeAccess,
} from '@panodash/core/bridge';
import { fetchWithTimeout } from '@panodash/core/http';

export type WhoopMetric = 'recovery' | 'hrv' | 'restingHeartRate' | 'strain' | 'sleepPerformance';

const AUTH_URL = 'https://api.prod.whoop.com/oauth/oauth2/auth';
const TOKEN_URL = 'https://api.prod.whoop.com/oauth/oauth2/token';
const API_BASE = 'https://api.prod.whoop.com/developer/v2';
export const WHOOP_SCOPES = 'offline read:recovery read:cycles read:sleep';

export const WHOOP_METRICS: Record<
  WhoopMetric,
  {
    id: string;
    label: string;
    endpoint: string;
    field: string;
    unit?: string;
    direction: Direction;
    decimals?: number;
  }
> = {
  recovery: { id: 'recovery', label: 'Recovery score', endpoint: 'recovery', field: 'recovery_score', unit: '%', direction: 'up-good' },
  hrv: { id: 'hrv', label: 'HRV (RMSSD)', endpoint: 'recovery', field: 'hrv_rmssd_milli', unit: 'ms', direction: 'up-good', decimals: 1 },
  restingHeartRate: { id: 'resting-hr', label: 'Resting heart rate', endpoint: 'recovery', field: 'resting_heart_rate', unit: 'bpm', direction: 'down-good' },
  strain: { id: 'strain', label: 'Day strain', endpoint: 'cycle', field: 'strain', direction: 'neutral', decimals: 1 },
  sleepPerformance: { id: 'sleep-performance', label: 'Sleep performance', endpoint: 'activity/sleep', field: 'sleep_performance_percentage', unit: '%', direction: 'up-good' },
};

export interface WhoopRecord {
  score_state?: string;
  nap?: boolean;
  score?: Record<string, unknown>;
}

/** Newest usable value from a WHOOP collection (skipping unscored records and naps). */
export function pickWhoopValue(records: WhoopRecord[], field: string): number | undefined {
  for (const record of records) {
    if (record.score_state !== 'SCORED') continue;
    if (record.nap === true) continue;
    const value = record.score?.[field];
    if (typeof value === 'number' && Number.isFinite(value)) return value;
  }
  return undefined;
}

export async function connectWhoopOwnApp(
  connection: ConnectionInstance,
  creds: { clientId: string; clientSecret: string },
): Promise<void> {
  const existing = await getTokens(connection.id);
  const clientId = creds.clientId.trim() || existing?.clientId || '';
  const clientSecret = creds.clientSecret.trim() || existing?.clientSecret || '';
  if (!clientId || !clientSecret) {
    throw new Error('Enter your WHOOP Client ID and Secret first');
  }
  const redirect = getRedirectUrl();
  const state = randomState();
  const authUrl =
    `${AUTH_URL}?` +
    new URLSearchParams({
      response_type: 'code',
      client_id: clientId,
      redirect_uri: redirect,
      scope: WHOOP_SCOPES,
      state,
    });
  const callback = await launchAuthFlow(authUrl);
  if (callback.searchParams.get('state') !== state) throw new Error('OAuth state mismatch — try again');
  const code = callback.searchParams.get('code');
  if (!code) throw new Error('WHOOP did not return an authorization code');
  const json = await formPost(TOKEN_URL, {
    grant_type: 'authorization_code',
    code,
    client_id: clientId,
    client_secret: clientSecret,
    redirect_uri: redirect,
  });
  await setTokens(connection.id, {
    accessToken: String(json.access_token),
    refreshToken: json.refresh_token ? String(json.refresh_token) : undefined,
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
    const json = await formPost(TOKEN_URL, {
      grant_type: 'refresh_token',
      refresh_token: tokens.refreshToken,
      client_id: tokens.clientId,
      client_secret: tokens.clientSecret,
      scope: 'offline',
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

function makeWhoopStream(metric: WhoopMetric): StreamDefinition {
  const spec = WHOOP_METRICS[metric];
  return {
    id: spec.id,
    name: spec.label,
    description: `${spec.label} from WHOOP.`,
    facets: ['metric'],
    quickAddDefault: metric === 'recovery' || metric === 'hrv',
    configFields: [],
    defaultConfig: {},
    defaultName: (_config, conn) => (conn ? `${conn.name}: ${spec.label}` : `WHOOP ${spec.label}`),
    defaultPollMinutes: 30,
    fetch: async ({ connection, fetch: fetchFn = fetchWithTimeout }): Promise<StreamFetchResult> => {
      if (!connection) {
        return { fetchedAt: Date.now(), error: 'Connect WHOOP in Data sources', errorCode: 'auth' };
      }
      const bridged = connection.config.connector !== 'own-app';
      let token: string | null;
      try {
        token = bridged ? await bridgeAccessToken(connection.id) : await localAccessToken(connection.id);
      } catch (err) {
        const activation = bridgeActivationSnapshot(err);
        if (activation) return activation;
        throw err;
      }
      if (!token) {
        return { fetchedAt: Date.now(), error: `${connection.name} is not connected`, errorCode: 'auth' };
      }

      let res = await fetchFn(`${API_BASE}/${spec.endpoint}?limit=10`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      if (res.status === 401 && bridged) {
        await invalidateBridgeAccess(connection.id);
        try {
          token = await bridgeAccessToken(connection.id);
        } catch (err) {
          const activation = bridgeActivationSnapshot(err);
          if (activation) return activation;
          throw err;
        }
        if (token) {
          res = await fetchFn(`${API_BASE}/${spec.endpoint}?limit=10`, {
            headers: { Authorization: `Bearer ${token}` },
          });
        }
      }
      if (res.status === 401 || !token) {
        if (!bridged) await clearTokens(connection.id);
        return { fetchedAt: Date.now(), error: `${connection.name} needs reconnection`, errorCode: 'auth' };
      }
      if (!res.ok) return { fetchedAt: Date.now(), error: `WHOOP HTTP ${res.status}`, errorCode: 'http' };
      const json = (await res.json()) as { records?: WhoopRecord[] };
      const value = pickWhoopValue(json.records ?? [], spec.field);
      if (value === undefined) {
        return {
          fetchedAt: Date.now(),
          error: 'No scored data yet — WHOOP scores arrive after it syncs',
          errorCode: 'parse',
        };
      }
      return {
        fetchedAt: Date.now(),
        metric: { value, unit: spec.unit, decimals: spec.decimals, direction: spec.direction },
      };
    },
  };
}

export const whoopConnector: ConnectorDefinition = {
  id: 'whoop',
  name: 'WHOOP',
  category: 'health',
  description: 'Recovery, HRV, resting heart rate, strain, and sleep performance (OAuth).',
  icon: '💪',
  auth: {
    kind: 'oauth-confidential',
    bridgeProviderId: 'whoop',
    setupNote: () =>
      'Auth bridge: no app registration — uses the bridge configured in Data sources → Auth bridge. ' +
      'Own app: create one at developer.whoop.com with read:recovery, read:cycles, and read:sleep scopes ' +
      `and Redirect URL exactly: ${getRedirectUrl()} — keys stay local.`,
    connectOwnApp: connectWhoopOwnApp,
  },
  configFields: [
    {
      key: 'connector',
      label: 'Connection method',
      type: 'select',
      options: [
        { value: 'bridge', label: 'Auth bridge (no app registration)' },
        { value: 'own-app', label: 'Your own WHOOP app (keys stay local)' },
      ],
    },
  ],
  defaultConfig: { connector: 'bridge' },
  permissionOrigins: () => ['https://api.prod.whoop.com/*'],
  streams: (Object.keys(WHOOP_METRICS) as WhoopMetric[]).map(makeWhoopStream),
};
