import type { ConnectorDefinition, Direction, StreamFetchResult } from '@panodash/widget-sdk';
import { addDays, ymdLocal } from '@panodash/core/dates';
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

export type SearchConsoleMetric = 'clicks' | 'impressions' | 'ctr' | 'position';

export const GOOGLE_SEARCH_CONSOLE_SPEC: GoogleServiceSpec = {
  providerId: 'google-search-console',
  name: 'Google Search Console',
  scope: 'https://www.googleapis.com/auth/webmasters.readonly',
  permissionOrigins: ['https://searchconsole.googleapis.com/*'],
};

const API_BASE = 'https://searchconsole.googleapis.com/webmasters/v3/sites';

export const SEARCH_CONSOLE_METRICS: Record<
  SearchConsoleMetric,
  { label: string; unit?: string; decimals?: number; direction: Direction }
> = {
  clicks: { label: 'Clicks', direction: 'up-good' },
  impressions: { label: 'Impressions', direction: 'up-good' },
  ctr: { label: 'CTR', unit: '%', decimals: 1, direction: 'up-good' },
  position: { label: 'Avg position', decimals: 1, direction: 'down-good' },
};

export interface SearchAnalyticsResponse {
  rows?: Array<{
    clicks?: number;
    impressions?: number;
    ctr?: number;
    position?: number;
  }>;
}

export function normalizeSearchConsoleSite(raw: unknown): string | null {
  const input = String(raw ?? '').trim();
  if (!input) return null;
  if (/^sc-domain:[a-z0-9.-]+$/i.test(input)) return input.toLowerCase();
  try {
    const url = new URL(input);
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
    return url.toString();
  } catch {
    return null;
  }
}

export function searchConsoleDateRange(
  windowDays: number,
  now = new Date(),
): { startDate: string; endDate: string } {
  const days = Math.max(1, Math.min(90, Math.round(windowDays) || 7));
  const end = addDays(now, -2);
  const start = addDays(end, -(days - 1));
  return { startDate: ymdLocal(start), endDate: ymdLocal(end) };
}

export function extractSearchConsoleMetric(
  response: SearchAnalyticsResponse,
  metric: SearchConsoleMetric,
): number | undefined {
  const row = response.rows?.[0];
  if (!row) return metric === 'position' ? undefined : 0;
  if (metric === 'ctr') {
    const value = row.ctr;
    return typeof value === 'number' && Number.isFinite(value) ? value * 100 : 0;
  }
  const value = row[metric];
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  return metric === 'position' ? undefined : 0;
}

export const googleSearchConsoleConnector: ConnectorDefinition = {
  id: 'google-search-console',
  name: 'Google Search Console',
  category: 'google',
  group: GOOGLE_GROUP,
  description: 'Search clicks, impressions, CTR, and average ranking position.',
  icon: '🔎',
  auth: {
    kind: 'oauth-confidential',
    bridgeProviderId: GOOGLE_SEARCH_CONSOLE_SPEC.providerId,
    setupNote: () =>
      googleSetupNote(
        'Google Search Console API',
        'Use your exact property identifier: https://example.com/ or sc-domain:example.com.',
      ),
    connectOwnApp: (conn, creds) => connectGoogleOwnApp(conn, creds, GOOGLE_SEARCH_CONSOLE_SPEC),
  },
  configFields: googleConnectionConfigFields(),
  defaultConfig: { ...GOOGLE_DEFAULT_CONNECTION_CONFIG },
  permissionOrigins: () => [...GOOGLE_SEARCH_CONSOLE_SPEC.permissionOrigins],
  streams: [
    {
      id: 'search-metric',
      name: 'Search performance',
      description: 'Track clicks, impressions, CTR, or average ranking position for a site.',
      facets: ['metric'],
      configFields: [
        {
          key: 'siteUrl',
          label: 'Site property',
          type: 'text',
          required: true,
          placeholder: 'sc-domain:example.com or https://example.com/',
        },
        {
          key: 'metric',
          label: 'Metric',
          type: 'select',
          options: (Object.keys(SEARCH_CONSOLE_METRICS) as SearchConsoleMetric[]).map((key) => ({
            value: key,
            label: SEARCH_CONSOLE_METRICS[key].label,
          })),
        },
        {
          key: 'windowDays',
          label: 'Date window',
          type: 'select',
          help: 'Search Console data typically lags ~2 days; windows end 2 days ago.',
          options: [
            { value: '7', label: 'Last 7 days' },
            { value: '28', label: 'Last 28 days' },
          ],
        },
      ],
      presets: [
        { label: 'Clicks (7d)', config: { metric: 'clicks', windowDays: '7' } },
        { label: 'Impressions (7d)', config: { metric: 'impressions', windowDays: '7' } },
        { label: 'Avg position (28d)', config: { metric: 'position', windowDays: '28' } },
      ],
      defaultConfig: { siteUrl: '', metric: 'clicks', windowDays: '7' },
      defaultName: (config) => {
        const label = SEARCH_CONSOLE_METRICS[(config.metric as SearchConsoleMetric) ?? 'clicks']?.label ?? 'Clicks';
        const days = Number(config.windowDays) || 7;
        return `Search ${label} (${days}d)`;
      },
      defaultPollMinutes: 60,
      fetch: async ({ stream, connection }): Promise<StreamFetchResult> => {
        const siteUrl = normalizeSearchConsoleSite(stream.config.siteUrl);
        if (!siteUrl) {
          return {
            fetchedAt: Date.now(),
            error: 'Enter a valid site URL (https://example.com/) or domain property (sc-domain:example.com)',
            errorCode: 'parse',
          };
        }
        const metricKey: SearchConsoleMetric = SEARCH_CONSOLE_METRICS[stream.config.metric as SearchConsoleMetric]
          ? (stream.config.metric as SearchConsoleMetric)
          : 'clicks';
        const spec = SEARCH_CONSOLE_METRICS[metricKey];
        const windowDays = Number(stream.config.windowDays) || 7;
        const { startDate, endDate } = searchConsoleDateRange(windowDays);
        const endpoint = `${API_BASE}/${encodeURIComponent(siteUrl)}/searchAnalytics/query`;

        try {
          const json = await googleFetchJson<SearchAnalyticsResponse>(
            connection,
            GOOGLE_SEARCH_CONSOLE_SPEC,
            endpoint,
            { method: 'POST', body: JSON.stringify({ startDate, endDate, dataState: 'all' }) },
          );
          const value = extractSearchConsoleMetric(json, metricKey);
          if (value === undefined) {
            return {
              fetchedAt: Date.now(),
              error: 'No Search Console impressions in this date window yet',
              errorCode: 'parse',
            };
          }
          return {
            fetchedAt: Date.now(),
            metric: { value, unit: spec.unit, decimals: spec.decimals, direction: spec.direction },
          };
        } catch (error) {
          return googleErrorResult(error);
        }
      },
    },
  ],
};
