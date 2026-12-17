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

export type YouTubeMetric =
  | 'subscribers'
  | 'totalViews'
  | 'watchHours28d'
  | 'views28d'
  | 'subsGained28d'
  | 'videoCount';

interface YouTubeConfig extends GoogleBaseConfig {
  metric: YouTubeMetric;
  pollMinutes: number;
}

export const YOUTUBE_SPEC: GoogleServiceSpec = {
  providerId: 'youtube',
  name: 'YouTube',
  scope:
    'https://www.googleapis.com/auth/youtube.readonly https://www.googleapis.com/auth/yt-analytics.readonly',
  permissionOrigins: ['https://www.googleapis.com/*', 'https://youtubeanalytics.googleapis.com/*'],
};

const DATA_API = 'https://www.googleapis.com/youtube/v3/channels?part=statistics&mine=true';
const ANALYTICS_API = 'https://youtubeanalytics.googleapis.com/v2/reports';

export const YOUTUBE_METRICS: Record<
  YouTubeMetric,
  {
    label: string;
    source: 'data' | 'analytics';
    field: string;
    unit?: string;
    decimals?: number;
    direction: Direction;
  }
> = {
  subscribers: { label: 'Subscribers', source: 'data', field: 'subscriberCount', direction: 'up-good' },
  totalViews: { label: 'Total views', source: 'data', field: 'viewCount', direction: 'up-good' },
  watchHours28d: {
    label: 'Watch hours (28d)',
    source: 'analytics',
    field: 'estimatedMinutesWatched',
    unit: 'h',
    decimals: 1,
    direction: 'up-good',
  },
  views28d: { label: 'Views (28d)', source: 'analytics', field: 'views', direction: 'up-good' },
  subsGained28d: {
    label: 'Subs gained (28d)',
    source: 'analytics',
    field: 'subscribersGained',
    direction: 'up-good',
  },
  videoCount: { label: 'Videos', source: 'data', field: 'videoCount', direction: 'up-good' },
};

export interface YouTubeChannelResponse {
  items?: Array<{
    statistics?: {
      subscriberCount?: string;
      hiddenSubscriberCount?: boolean;
      viewCount?: string;
      videoCount?: string;
    };
  }>;
}

export interface YouTubeAnalyticsResponse {
  rows?: Array<Array<number | string>>;
}

export function youtubeAnalyticsDateRange(
  windowDays = 28,
  now = new Date(),
): { startDate: string; endDate: string } {
  const end = addDays(now, -2);
  const start = addDays(end, -(Math.max(1, windowDays) - 1));
  return { startDate: ymdLocal(start), endDate: ymdLocal(end) };
}

export function extractYouTubeChannelMetric(
  response: YouTubeChannelResponse,
  metric: 'subscribers' | 'totalViews' | 'videoCount',
): { value?: number; error?: string } {
  const stats = response.items?.[0]?.statistics;
  if (!stats) return { error: 'No YouTube channel found for this Google account' };
  if (metric === 'subscribers' && stats.hiddenSubscriberCount) {
    return { error: 'Subscriber count is hidden on this channel' };
  }
  const field = YOUTUBE_METRICS[metric].field as keyof typeof stats;
  const parsed = Number(stats[field]);
  if (!Number.isFinite(parsed)) return { error: 'YouTube did not return a numeric statistic' };
  return { value: parsed };
}

export function extractYouTubeAnalyticsMetric(
  response: YouTubeAnalyticsResponse,
  metric: 'watchHours28d' | 'views28d' | 'subsGained28d',
): number {
  const raw = response.rows?.[0]?.[0];
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) return 0;
  return metric === 'watchHours28d' ? parsed / 60 : parsed;
}

async function fetchYouTube(
  rawConfig: Record<string, unknown>,
  { widgetId }: FetchContext,
): Promise<Snapshot> {
  const config = rawConfig as unknown as YouTubeConfig;
  const metric: YouTubeMetric = YOUTUBE_METRICS[config.metric] ? config.metric : 'subscribers';
  const spec = YOUTUBE_METRICS[metric];

  try {
    if (spec.source === 'data') {
      const json = await googleFetchJson<YouTubeChannelResponse>(
        widgetId,
        rawConfig,
        YOUTUBE_SPEC,
        DATA_API,
      );
      const result = extractYouTubeChannelMetric(
        json,
        metric as 'subscribers' | 'totalViews' | 'videoCount',
      );
      if (result.error) return { fetchedAt: Date.now(), error: result.error, errorCode: 'parse' };
      return { fetchedAt: Date.now(), value: result.value };
    }

    const { startDate, endDate } = youtubeAnalyticsDateRange(28);
    const params = new URLSearchParams({
      ids: 'channel==MINE',
      startDate,
      endDate,
      metrics: spec.field,
    });
    const json = await googleFetchJson<YouTubeAnalyticsResponse>(
      widgetId,
      rawConfig,
      YOUTUBE_SPEC,
      `${ANALYTICS_API}?${params.toString()}`,
    );
    return {
      fetchedAt: Date.now(),
      value: extractYouTubeAnalyticsMetric(
        json,
        metric as 'watchHours28d' | 'views28d' | 'subsGained28d',
      ),
    };
  } catch (error) {
    return googleErrorSnapshot(error);
  }
}

function YouTubeWidget({ instance, snapshot, samples, refresh }: WidgetComponentProps) {
  const config = instance.config as unknown as YouTubeConfig;
  const spec = YOUTUBE_METRICS[config.metric] ?? YOUTUBE_METRICS.subscribers;
  if (snapshot?.errorCode === 'auth') {
    const credentialKey = resolveGoogleCredentialKey(
      instance.id,
      instance.config,
      YOUTUBE_SPEC.providerId,
    );
    return (
      <ConnectPrompt
        service={YOUTUBE_SPEC.name}
        onConnect={() => connectGoogle(instance, YOUTUBE_SPEC)}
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

export const youtubeProvider: WidgetProvider = {
  type: 'youtube',
  name: 'YouTube',
  description: 'Channel subscribers, views, and 28-day watch hours (OAuth).',
  icon: '▶️',
  kind: 'metric',
  auth: 'confidential',
  defaultSize: { w: 1, h: 1 },
  setupNote: () => googleSetupNote('YouTube Data API v3 and YouTube Analytics API'),
  configFields: [
    ...googleAuthConfigFields('YouTube'),
    {
      key: 'metric',
      label: 'Metric',
      type: 'select',
      options: (Object.keys(YOUTUBE_METRICS) as YouTubeMetric[]).map((key) => ({
        value: key,
        label: YOUTUBE_METRICS[key].label,
      })),
    },
    { key: 'pollMinutes', label: 'Refresh every (minutes)', type: 'number', min: 15, max: 1440, step: 15 },
  ],
  presets: [
    { label: 'Subscribers', config: { metric: 'subscribers' } },
    { label: 'Total views', config: { metric: 'totalViews' } },
    { label: 'Watch hours (28d)', config: { metric: 'watchHours28d' } },
  ],
  defaultConfig: {
    ...GOOGLE_DEFAULT_AUTH_CONFIG,
    metric: 'subscribers',
    pollMinutes: 30,
  },
  defaultTitle: (config) =>
    `YouTube ${YOUTUBE_METRICS[(config.metric as YouTubeMetric) ?? 'subscribers']?.label ?? ''}`.trim(),
  pollMinutes: (config) => Math.max(15, Number(config.pollMinutes) || 30),
  permissionOrigins: () => [...YOUTUBE_SPEC.permissionOrigins],
  fetchSnapshot: fetchYouTube,
  component: YouTubeWidget,
};
