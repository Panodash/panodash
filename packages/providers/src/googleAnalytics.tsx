import type {
  Direction,
  FetchContext,
  Snapshot,
  WidgetComponentProps,
  WidgetProvider,
} from '@panodash/widget-sdk';
import { StatTile } from '@panodash/ui/StatTile';
import { ConnectPrompt } from '@panodash/ui/ConnectPrompt';
import {
  connectGoogle,
  GOOGLE_DEFAULT_AUTH_CONFIG,
  googleAuthConfigFields,
  googleErrorSnapshot,
  googleFetchJson,
  googleSetupNote,
  resolveGoogleCredentialKey,
  type GoogleBaseConfig,
  type GoogleServiceSpec,
} from './googleShared';

export type Ga4Metric =
  | 'visitorsToday'
  | 'liveUsers'
  | 'liveUsers5m'
  | 'pageviewsToday'
  | 'sessionsToday'
  | 'keyEventsToday'
  | 'visitors7d'
  | 'visitors30d';

interface Ga4Config extends GoogleBaseConfig {
  propertyId: string;
  metric: Ga4Metric;
  pollMinutes: number;
}

export const GOOGLE_ANALYTICS_SPEC: GoogleServiceSpec = {
  providerId: 'google-analytics',
  name: 'Google Analytics (GA4)',
  scope: 'https://www.googleapis.com/auth/analytics.readonly',
  permissionOrigins: ['https://analyticsdata.googleapis.com/*'],
};

const API_BASE = 'https://analyticsdata.googleapis.com/v1beta/properties';

export const GA4_METRICS: Record<
  Ga4Metric,
  {
    label: string;
    apiMetric: string;
    realtime?: boolean;
    minuteWindow?: number;
    startDate?: string;
    direction: Direction;
  }
> = {
  visitorsToday: { label: 'Visitors today', apiMetric: 'activeUsers', startDate: 'today', direction: 'up-good' },
  liveUsers: { label: 'Live users (30m)', apiMetric: 'activeUsers', realtime: true, minuteWindow: 29, direction: 'up-good' },
  liveUsers5m: { label: 'Live users (5m)', apiMetric: 'activeUsers', realtime: true, minuteWindow: 4, direction: 'up-good' },
  pageviewsToday: { label: 'Pageviews today', apiMetric: 'screenPageViews', startDate: 'today', direction: 'up-good' },
  sessionsToday: { label: 'Sessions today', apiMetric: 'sessions', startDate: 'today', direction: 'up-good' },
  keyEventsToday: { label: 'Key events today', apiMetric: 'keyEvents', startDate: 'today', direction: 'up-good' },
  visitors7d: { label: 'Visitors (7 days)', apiMetric: 'activeUsers', startDate: '6daysAgo', direction: 'up-good' },
  visitors30d: { label: 'Visitors (30 days)', apiMetric: 'activeUsers', startDate: '29daysAgo', direction: 'up-good' },
};

export interface Ga4ReportResponse {
  rows?: Array<{ metricValues?: Array<{ value?: string }> }>;
}

/** Accept either `123456789` or `properties/123456789`. */
export function parseGa4PropertyId(raw: unknown): string | null {
  const input = String(raw ?? '').trim().replace(/^properties\//i, '');
  return /^\d{4,}$/.test(input) ? input : null;
}

/** GA4 omits `rows` entirely when the metric total is zero. */
export function extractGa4MetricValue(response: Ga4ReportResponse): number {
  const raw = response.rows?.[0]?.metricValues?.[0]?.value;
  if (raw === undefined || raw === '') return 0;
  const parsed = Number(raw);
  return Number.isFinite(parsed) ? parsed : 0;
}

async function fetchGoogleAnalytics(
  rawConfig: Record<string, unknown>,
  { widgetId }: FetchContext,
): Promise<Snapshot> {
  const config = rawConfig as unknown as Ga4Config;
  const propertyId = parseGa4PropertyId(config.propertyId);
  if (!propertyId) {
    return {
      fetchedAt: Date.now(),
      error: 'Enter a numeric GA4 Property ID (Admin → Property details)',
      errorCode: 'parse',
    };
  }
  const spec = GA4_METRICS[config.metric] ?? GA4_METRICS.visitorsToday;
  const endpoint = spec.realtime
    ? `${API_BASE}/${propertyId}:runRealtimeReport`
    : `${API_BASE}/${propertyId}:runReport`;
  const body = spec.realtime
    ? {
        metrics: [{ name: spec.apiMetric }],
        minuteRanges: [{ startMinutesAgo: spec.minuteWindow ?? 29, endMinutesAgo: 0 }],
      }
    : {
        dateRanges: [{ startDate: spec.startDate ?? 'today', endDate: 'today' }],
        metrics: [{ name: spec.apiMetric }],
      };

  try {
    const json = await googleFetchJson<Ga4ReportResponse>(
      widgetId,
      rawConfig,
      GOOGLE_ANALYTICS_SPEC,
      endpoint,
      { method: 'POST', body: JSON.stringify(body) },
    );
    return { fetchedAt: Date.now(), value: extractGa4MetricValue(json) };
  } catch (error) {
    return googleErrorSnapshot(error);
  }
}

function GoogleAnalyticsWidget({ instance, snapshot, samples, refresh }: WidgetComponentProps) {
  const config = instance.config as unknown as Ga4Config;
  const spec = GA4_METRICS[config.metric] ?? GA4_METRICS.visitorsToday;
  if (snapshot?.errorCode === 'auth') {
    const credentialKey = resolveGoogleCredentialKey(
      instance.id,
      instance.config,
      GOOGLE_ANALYTICS_SPEC.providerId,
    );
    return (
      <ConnectPrompt
        service={GOOGLE_ANALYTICS_SPEC.name}
        onConnect={() => connectGoogle(instance, GOOGLE_ANALYTICS_SPEC)}
        onConnected={refresh}
        pairingFor={config.connector !== 'own-app' ? credentialKey : undefined}
      />
    );
  }
  return (
    <StatTile
      value={snapshot?.value}
      direction={spec.direction}
      samples={samples}
      goal={instance.goal}
    />
  );
}

export const googleAnalyticsProvider: WidgetProvider = {
  type: 'google-analytics',
  name: 'Google Analytics (GA4)',
  description: 'Visitors today, live realtime users, sessions, pageviews, or key events (OAuth).',
  icon: '📈',
  kind: 'metric',
  auth: 'confidential',
  defaultSize: { w: 1, h: 1 },
  setupNote: () =>
    googleSetupNote(
      'Google Analytics Data API',
      'Find your numeric Property ID in GA4 under Admin → Property details.',
    ),
  configFields: [
    ...googleAuthConfigFields('Google Analytics'),
    {
      key: 'propertyId',
      label: 'GA4 Property ID',
      type: 'text',
      required: true,
      placeholder: '123456789',
    },
    {
      key: 'metric',
      label: 'Metric',
      type: 'select',
      options: (Object.keys(GA4_METRICS) as Ga4Metric[]).map((key) => ({
        value: key,
        label: GA4_METRICS[key].label,
      })),
    },
    { key: 'pollMinutes', label: 'Refresh every (minutes)', type: 'number', min: 5, max: 1440, step: 5 },
  ],
  presets: [
    { label: 'Visitors today', config: { metric: 'visitorsToday', pollMinutes: 15 } },
    { label: 'Live users (30m)', config: { metric: 'liveUsers', pollMinutes: 5 } },
    { label: 'Live users (5m)', config: { metric: 'liveUsers5m', pollMinutes: 5 } },
  ],
  defaultConfig: {
    ...GOOGLE_DEFAULT_AUTH_CONFIG,
    propertyId: '',
    metric: 'visitorsToday',
    pollMinutes: 15,
  },
  defaultTitle: (config) =>
    `GA4 ${GA4_METRICS[(config.metric as Ga4Metric) ?? 'visitorsToday']?.label ?? ''}`.trim(),
  pollMinutes: (config) => Math.max(5, Number(config.pollMinutes) || 15),
  permissionOrigins: () => [...GOOGLE_ANALYTICS_SPEC.permissionOrigins],
  fetchSnapshot: fetchGoogleAnalytics,
  component: GoogleAnalyticsWidget,
};
