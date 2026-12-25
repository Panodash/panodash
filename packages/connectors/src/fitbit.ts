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
  pkcePair,
  setTokens,
} from '@panodash/core/oauth';
import { addDays, ymdLocal } from '@panodash/core/dates';
import { fetchWithTimeout } from '@panodash/core/http';
import { extractPath, toNumber } from '@panodash/core/jsonpath';

export type FitbitMetric = 'steps' | 'hrv' | 'restingHeartRate';

const TOKEN_URL = 'https://api.fitbit.com/oauth2/token';
const SCOPES = 'activity heartrate';

export const FITBIT_METRICS: Record<
  FitbitMetric,
  { id: string; label: string; unit?: string; direction: Direction; decimals?: number }
> = {
  steps: { id: 'steps', label: 'Steps today', direction: 'up-good' },
  hrv: { id: 'hrv', label: 'HRV (daily RMSSD)', unit: 'ms', direction: 'up-good', decimals: 1 },
  restingHeartRate: { id: 'resting-hr', label: 'Resting heart rate', unit: 'bpm', direction: 'down-good' },
};

export async function connectFitbit(connection: ConnectionInstance): Promise<void> {
  const clientId = String(connection.config.clientId ?? '').trim();
  if (!clientId) throw new Error('Enter your Fitbit app Client ID first');
  const { verifier, challenge } = await pkcePair();
  const redirect = getRedirectUrl();
  const authUrl =
    'https://www.fitbit.com/oauth2/authorize?' +
    new URLSearchParams({
      response_type: 'code',
      client_id: clientId,
      scope: SCOPES,
      code_challenge: challenge,
      code_challenge_method: 'S256',
      redirect_uri: redirect,
    });
  const callback = await launchAuthFlow(authUrl);
  const code = callback.searchParams.get('code');
  if (!code) throw new Error('Fitbit did not return an authorization code');
  const json = await formPost(TOKEN_URL, {
    client_id: clientId,
    grant_type: 'authorization_code',
    code,
    code_verifier: verifier,
    redirect_uri: redirect,
  });
  await setTokens(connection.id, {
    accessToken: String(json.access_token),
    refreshToken: json.refresh_token ? String(json.refresh_token) : undefined,
    expiresAt: expiryFrom(json.expires_in),
    clientId,
  });
}

async function fitbitAccessToken(connection: ConnectionInstance): Promise<string | null> {
  const tokens = await getTokens(connection.id);
  if (!tokens) return null;
  if (Date.now() < tokens.expiresAt) return tokens.accessToken;
  const clientId = String(connection.config.clientId ?? '').trim() || tokens.clientId || '';
  if (!tokens.refreshToken || !clientId) return null;
  try {
    const json = await formPost(TOKEN_URL, {
      client_id: clientId,
      grant_type: 'refresh_token',
      refresh_token: tokens.refreshToken,
    });
    const next = {
      accessToken: String(json.access_token),
      refreshToken: json.refresh_token ? String(json.refresh_token) : tokens.refreshToken,
      expiresAt: expiryFrom(json.expires_in),
      clientId,
    };
    await setTokens(connection.id, next);
    return next.accessToken;
  } catch {
    await clearTokens(connection.id);
    return null;
  }
}

function makeFitbitStream(metric: FitbitMetric): StreamDefinition {
  const spec = FITBIT_METRICS[metric];
  return {
    id: spec.id,
    name: spec.label,
    description: `${spec.label} from your Fitbit account.`,
    facets: ['metric'],
    quickAddDefault: metric === 'steps' || metric === 'hrv',
    configFields: [],
    defaultConfig: {},
    defaultName: (_config, conn) => (conn ? `${conn.name}: ${spec.label}` : `Fitbit ${spec.label}`),
    defaultPollMinutes: 30,
    fetch: async ({ connection, fetch: fetchFn = fetchWithTimeout }): Promise<StreamFetchResult> => {
      if (!connection) {
        return { fetchedAt: Date.now(), error: 'Connect Fitbit in Data sources', errorCode: 'auth' };
      }
      const token = await fitbitAccessToken(connection);
      if (!token) {
        return { fetchedAt: Date.now(), error: `${connection.name} is not connected`, errorCode: 'auth' };
      }

      let url: string;
      let path = '';
      if (metric === 'steps') {
        url = 'https://api.fitbit.com/1/user/-/activities/date/today.json';
        path = 'summary.steps';
      } else if (metric === 'restingHeartRate') {
        url = 'https://api.fitbit.com/1/user/-/activities/heart/date/today/1d.json';
        path = 'activities-heart[0].value.restingHeartRate';
      } else {
        const start = ymdLocal(addDays(new Date(), -1));
        url = `https://api.fitbit.com/1/user/-/hrv/date/${start}/${ymdLocal()}.json`;
      }

      const res = await fetchFn(url, { headers: { Authorization: `Bearer ${token}` } });
      if (res.status === 401) {
        await clearTokens(connection.id);
        return { fetchedAt: Date.now(), error: `${connection.name} needs reconnection`, errorCode: 'auth' };
      }
      if (!res.ok) return { fetchedAt: Date.now(), error: `Fitbit HTTP ${res.status}`, errorCode: 'http' };
      const json = (await res.json()) as Record<string, unknown>;

      let value: number | undefined;
      if (metric === 'hrv') {
        const entries = (json.hrv as Array<{ value?: { dailyRmssd?: number } }> | undefined) ?? [];
        for (let i = entries.length - 1; i >= 0; i--) {
          const v = entries[i]?.value?.dailyRmssd;
          if (typeof v === 'number') {
            value = v;
            break;
          }
        }
        if (value === undefined) {
          return { fetchedAt: Date.now(), error: 'No HRV yet — appears after tonight syncs', errorCode: 'parse' };
        }
      } else {
        value = toNumber(extractPath(json, path));
        if (value === undefined) {
          return { fetchedAt: Date.now(), error: 'No data for today yet', errorCode: 'parse' };
        }
      }
      return {
        fetchedAt: Date.now(),
        metric: { value, unit: spec.unit, decimals: spec.decimals, direction: spec.direction },
      };
    },
  };
}

export const fitbitConnector: ConnectorDefinition = {
  id: 'fitbit',
  name: 'Fitbit',
  category: 'health',
  description: 'Steps, HRV, and resting heart rate via OAuth PKCE (no client secret needed).',
  icon: '⌚',
  auth: {
    kind: 'oauth-pkce',
    setupNote: () =>
      'Register a free app at dev.fitbit.com/apps (Application Type: “Personal”) with Redirect URL exactly: ' +
      `${getRedirectUrl()} — paste the Client ID and connect once to share across all Fitbit streams.`,
    connect: connectFitbit,
  },
  configFields: [
    { key: 'clientId', label: 'Fitbit app Client ID', type: 'text', required: true, placeholder: '23ABCD' },
  ],
  defaultConfig: { clientId: '' },
  permissionOrigins: () => ['https://api.fitbit.com/*'],
  streams: (Object.keys(FITBIT_METRICS) as FitbitMetric[]).map(makeFitbitStream),
};
