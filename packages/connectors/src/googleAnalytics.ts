import type { ConnectorDefinition, Direction, StreamFetchResult } from '@panodash/widget-sdk';
import {
  connectGoogleOwnApp,
  GOOGLE_DEFAULT_CONNECTION_CONFIG,
  GOOGLE_GROUP,
  googleConnectionConfigFields,
  googleErrorResult,
  googleFetchJson,
  googleSetupNote,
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

export const googleAnalyticsConnector: ConnectorDefinition = {
  id: 'google-analytics',
  name: 'Google Analytics (GA4)',
  category: 'google',
  group: GOOGLE_GROUP,
  description: 'Live users, visitors, pageviews, sessions, and key events from GA4 properties.',
  icon: '📈',
  auth: {
    kind: 'oauth-confidential',
    bridgeProviderId: GOOGLE_ANALYTICS_SPEC.providerId,
    setupNote: () => googleSetupNote('Google Analytics Data API'),
    connectOwnApp: (conn, creds) => connectGoogleOwnApp(conn, creds, GOOGLE_ANALYTICS_SPEC),
  },
  configFields: googleConnectionConfigFields(),
  defaultConfig: { ...GOOGLE_DEFAULT_CONNECTION_CONFIG },
  permissionOrigins: () => [...GOOGLE_ANALYTICS_SPEC.permissionOrigins],
  streams: [
    {
      id: 'ga4-metric',
      name: 'GA4 metric',
      description: 'Track active users, live users, pageviews, sessions, or key events.',
      facets: ['metric'],
      configFields: [
        {
          key: 'propertyId',
          label: 'GA4 Property ID',
          type: 'text',
          required: true,
          placeholder: '123456789',
          help: 'Found in GA4 under Admin → Property details.',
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
      ],
      presets: [
        { label: 'Visitors today', config: { metric: 'visitorsToday' } },
        { label: 'Live users (30m)', config: { metric: 'liveUsers' } },
        { label: 'Pageviews today', config: { metric: 'pageviewsToday' } },
      ],
      defaultConfig: { propertyId: '', metric: 'visitorsToday' },
      defaultName: (config) =>
        `GA4 ${GA4_METRICS[(config.metric as Ga4Metric) ?? 'visitorsToday']?.label ?? ''}`.trim(),
      defaultPollMinutes: 15,
      fetch: async ({ stream, connection }): Promise<StreamFetchResult> => {
        const propertyId = parseGa4PropertyId(stream.config.propertyId);
        if (!propertyId) {
          return {
            fetchedAt: Date.now(),
            error: 'Enter a numeric GA4 Property ID (Admin → Property details)',
            errorCode: 'parse',
          };
        }
        const metricKey = (stream.config.metric as Ga4Metric) ?? 'visitorsToday';
        const spec = GA4_METRICS[metricKey] ?? GA4_METRICS.visitorsToday;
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
            connection,
            GOOGLE_ANALYTICS_SPEC,
            endpoint,
            { method: 'POST', body: JSON.stringify(body) },
          );
          return {
            fetchedAt: Date.now(),
            metric: {
              value: extractGa4MetricValue(json),
              direction: spec.direction,
            },
          };
        } catch (error) {
          return googleErrorResult(error);
        }
      },
    },
  ],
};
