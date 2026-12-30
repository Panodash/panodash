import type { ConnectorDefinition, Direction, StreamDefinition, StreamFetchResult } from '@panodash/widget-sdk';
import { addDays, ymdLocal } from '@panodash/core/dates';
import { fetchWithTimeout } from '@panodash/core/http';

export type OuraMetric = 'hrv' | 'steps' | 'readiness' | 'sleepScore';

export const OURA_METRICS: Record<
  OuraMetric,
  { id: string; label: string; path: string; field: string; unit?: string; direction: Direction }
> = {
  hrv: { id: 'hrv', label: 'HRV (sleep avg)', path: 'sleep', field: 'average_hrv', unit: 'ms', direction: 'up-good' },
  steps: { id: 'steps', label: 'Steps today', path: 'daily_activity', field: 'steps', direction: 'up-good' },
  readiness: { id: 'readiness', label: 'Readiness score', path: 'daily_readiness', field: 'score', direction: 'up-good' },
  sleepScore: { id: 'sleep-score', label: 'Sleep score', path: 'daily_sleep', field: 'score', direction: 'up-good' },
};

/** Latest non-null value of `field` from a day-keyed Oura collection. */
export function latestOuraValue(
  data: Array<Record<string, unknown>>,
  field: string,
): number | undefined {
  const rows = [...data].sort((a, b) => String(a.day ?? '').localeCompare(String(b.day ?? '')));
  for (let i = rows.length - 1; i >= 0; i--) {
    const v = rows[i][field];
    if (typeof v === 'number' && Number.isFinite(v)) return v;
  }
  return undefined;
}

function makeOuraStream(metricKey: OuraMetric): StreamDefinition {
  const spec = OURA_METRICS[metricKey];
  return {
    id: spec.id,
    name: spec.label,
    description: `${spec.label} from your Oura ring.`,
    facets: ['metric'],
    quickAddDefault: metricKey === 'hrv' || metricKey === 'readiness',
    configFields: [],
    defaultConfig: {},
    defaultName: (_config, conn) => (conn ? `${conn.name}: ${spec.label}` : `Oura ${spec.label}`),
    defaultPollMinutes: 60,
    fetch: async ({ getSecret, fetch: fetchFn = fetchWithTimeout }): Promise<StreamFetchResult> => {
      const token = await getSecret();
      if (!token) {
        return { fetchedAt: Date.now(), error: 'Add an Oura token in Data sources', errorCode: 'auth' };
      }
      const params = new URLSearchParams({
        start_date: ymdLocal(addDays(new Date(), -7)),
        end_date: ymdLocal(),
      });
      const res = await fetchFn(`https://api.ouraring.com/v2/usercollection/${spec.path}?${params}`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      if (res.status === 401 || res.status === 403) {
        return { fetchedAt: Date.now(), error: 'Oura rejected the token — replace it in Data sources', errorCode: 'auth' };
      }
      if (!res.ok) return { fetchedAt: Date.now(), error: `Oura HTTP ${res.status}`, errorCode: 'http' };
      const json = (await res.json()) as { data?: Array<Record<string, unknown>> };
      const value = latestOuraValue(json.data ?? [], spec.field);
      if (value === undefined) {
        return { fetchedAt: Date.now(), error: 'No data in the last 7 days — has the ring synced?', errorCode: 'parse' };
      }
      return {
        fetchedAt: Date.now(),
        metric: { value, unit: spec.unit, direction: spec.direction },
      };
    },
  };
}

export const ouraConnector: ConnectorDefinition = {
  id: 'oura',
  name: 'Oura',
  category: 'health',
  description: 'HRV, steps, readiness, and sleep score from your Oura ring.',
  icon: '💍',
  auth: {
    kind: 'secret',
    secretLabel: 'Oura personal access token',
    required: true,
    help: 'Create one at cloud.ouraring.com → Personal Access Tokens. Stored locally and only sent to api.ouraring.com.',
  },
  configFields: [],
  defaultConfig: {},
  permissionOrigins: () => ['https://api.ouraring.com/*'],
  streams: (Object.keys(OURA_METRICS) as OuraMetric[]).map(makeOuraStream),
};
