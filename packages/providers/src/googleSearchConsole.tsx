import type {
  Direction,
  FetchContext,
  Snapshot,
  WidgetComponentProps,
  WidgetProvider,
} from '@panodash/widget-sdk';
import { addDays, ymdLocal } from '@panodash/core/dates';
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

export type SearchConsoleMetric = 'clicks' | 'impressions' | 'ctr' | 'position';

interface SearchConsoleConfig extends GoogleBaseConfig {
  siteUrl: string;
  metric: SearchConsoleMetric;
  windowDays: string;
  pollMinutes: number;
}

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

/** Accept URL-prefix (`https://example.com/`) or domain (`sc-domain:example.com`) properties. */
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

/**
 * Rolling date window ending 2 days ago (Search Console reporting typically
 * lags ~2 days; `dataState: 'all'` includes fresh unfinalized data too).
 */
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
  if (!row) {
    return metric === 'position' ? undefined : 0;
  }
  if (metric === 'ctr') {
    const value = row.ctr;
    return typeof value === 'number' && Number.isFinite(value) ? value * 100 : 0;
  }
  const value = row[metric];
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  return metric === 'position' ? undefined : 0;
}

async function fetchSearchConsole(
  rawConfig: Record<string, unknown>,
  { widgetId }: FetchContext,
): Promise<Snapshot> {
  const config = rawConfig as unknown as SearchConsoleConfig;
  const siteUrl = normalizeSearchConsoleSite(config.siteUrl);
  if (!siteUrl) {
    return {
      fetchedAt: Date.now(),
      error: 'Enter a valid site URL (https://example.com/) or domain property (sc-domain:example.com)',
      errorCode: 'parse',
    };
  }
  const metric: SearchConsoleMetric = SEARCH_CONSOLE_METRICS[config.metric] ? config.metric : 'clicks';
  const windowDays = Number(config.windowDays) || 7;
  const { startDate, endDate } = searchConsoleDateRange(windowDays);
  const endpoint = `${API_BASE}/${encodeURIComponent(siteUrl)}/searchAnalytics/query`;

  try {
    const json = await googleFetchJson<SearchAnalyticsResponse>(
      widgetId,
      rawConfig,
      GOOGLE_SEARCH_CONSOLE_SPEC,
      endpoint,
      {
        method: 'POST',
        body: JSON.stringify({
          startDate,
          endDate,
          dataState: 'all',
        }),
      },
    );
    const value = extractSearchConsoleMetric(json, metric);
    if (value === undefined) {
      return {
        fetchedAt: Date.now(),
        error: 'No Search Console impressions in this date window yet',
        errorCode: 'parse',
      };
    }
    return { fetchedAt: Date.now(), value };
  } catch (error) {
    return googleErrorSnapshot(error);
  }
}

function GoogleSearchConsoleWidget({ instance, snapshot, samples, refresh }: WidgetComponentProps) {
  const config = instance.config as unknown as SearchConsoleConfig;
  const spec = SEARCH_CONSOLE_METRICS[config.metric] ?? SEARCH_CONSOLE_METRICS.clicks;
  if (snapshot?.errorCode === 'auth') {
    const credentialKey = resolveGoogleCredentialKey(
      instance.id,
      instance.config,
      GOOGLE_SEARCH_CONSOLE_SPEC.providerId,
    );
    return (
      <ConnectPrompt
        service={GOOGLE_SEARCH_CONSOLE_SPEC.name}
        onConnect={() => connectGoogle(instance, GOOGLE_SEARCH_CONSOLE_SPEC)}
        onConnected={refresh}
        pairingFor={config.connector !== 'own-app' ? credentialKey : undefined}
      />
    );
  }
  return (
    <StatTile
      value={snapshot?.value}
      unit={spec.unit}
      decimals={spec.decimals}
      direction={spec.direction}
      samples={samples}
      goal={instance.goal}
    />
  );
}

export const googleSearchConsoleProvider: WidgetProvider = {
  type: 'google-search-console',
  name: 'Google Search Console',
  description: 'Search clicks, impressions, CTR, or average ranking position (OAuth).',
  icon: '🔎',
  kind: 'metric',
  auth: 'confidential',
  defaultSize: { w: 1, h: 1 },
  setupNote: () =>
    googleSetupNote(
      'Google Search Console API',
      'Use your exact property identifier: https://example.com/ for URL-prefix properties, or sc-domain:example.com for Domain properties.',
    ),
  configFields: [
    ...googleAuthConfigFields('Google Search Console'),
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
    { key: 'pollMinutes', label: 'Refresh every (minutes)', type: 'number', min: 30, max: 1440, step: 30 },
  ],
  presets: [
    { label: 'Clicks (7d)', config: { metric: 'clicks', windowDays: '7' } },
    { label: 'Impressions (7d)', config: { metric: 'impressions', windowDays: '7' } },
    { label: 'Avg position (28d)', config: { metric: 'position', windowDays: '28' } },
  ],
  defaultConfig: {
    ...GOOGLE_DEFAULT_AUTH_CONFIG,
    siteUrl: '',
    metric: 'clicks',
    windowDays: '7',
    pollMinutes: 60,
  },
  defaultTitle: (config) => {
    const label = SEARCH_CONSOLE_METRICS[(config.metric as SearchConsoleMetric) ?? 'clicks']?.label ?? 'Clicks';
    const days = Number(config.windowDays) || 7;
    return `Search ${label} (${days}d)`;
  },
  pollMinutes: (config) => Math.max(30, Number(config.pollMinutes) || 60),
  permissionOrigins: () => [...GOOGLE_SEARCH_CONSOLE_SPEC.permissionOrigins],
  fetchSnapshot: fetchSearchConsole,
  component: GoogleSearchConsoleWidget,
};
