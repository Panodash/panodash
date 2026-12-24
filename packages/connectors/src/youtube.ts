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

export type YouTubeMetric =
  | 'subscribers'
  | 'totalViews'
  | 'watchHours28d'
  | 'views28d'
  | 'subsGained28d'
  | 'videoCount';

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

export const youtubeConnector: ConnectorDefinition = {
  id: 'youtube',
  name: 'YouTube',
  category: 'google',
  group: GOOGLE_GROUP,
  description: 'Channel subscribers, views, and 28-day watch hours.',
  icon: '▶️',
  auth: {
    kind: 'oauth-confidential',
    bridgeProviderId: YOUTUBE_SPEC.providerId,
    setupNote: () => googleSetupNote('YouTube Data API v3 and YouTube Analytics API'),
    connectOwnApp: (conn, creds) => connectGoogleOwnApp(conn, creds, YOUTUBE_SPEC),
  },
  configFields: googleConnectionConfigFields(),
  defaultConfig: { ...GOOGLE_DEFAULT_CONNECTION_CONFIG },
  permissionOrigins: () => [...YOUTUBE_SPEC.permissionOrigins],
  streams: [
    {
      id: 'channel-metric',
      name: 'Channel metric',
      description: 'Track subscribers, total views, videos, or 28-day analytics.',
      facets: ['metric'],
      quickAddDefault: true,
      configFields: [
        {
          key: 'metric',
          label: 'Metric',
          type: 'select',
          options: (Object.keys(YOUTUBE_METRICS) as YouTubeMetric[]).map((key) => ({
            value: key,
            label: YOUTUBE_METRICS[key].label,
          })),
        },
      ],
      presets: [
        { label: 'Subscribers', config: { metric: 'subscribers' } },
        { label: 'Total views', config: { metric: 'totalViews' } },
        { label: 'Watch hours (28d)', config: { metric: 'watchHours28d' } },
      ],
      defaultConfig: { metric: 'subscribers' },
      defaultName: (config, conn) => {
        const label = YOUTUBE_METRICS[(config.metric as YouTubeMetric) ?? 'subscribers']?.label ?? 'Subscribers';
        return conn ? `${conn.name}: ${label}` : `YouTube ${label}`;
      },
      defaultPollMinutes: 30,
      fetch: async ({ stream, connection }): Promise<StreamFetchResult> => {
        const metric: YouTubeMetric = YOUTUBE_METRICS[stream.config.metric as YouTubeMetric]
          ? (stream.config.metric as YouTubeMetric)
          : 'subscribers';
        const spec = YOUTUBE_METRICS[metric];
        try {
          if (spec.source === 'data') {
            const json = await googleFetchJson<YouTubeChannelResponse>(connection, YOUTUBE_SPEC, DATA_API);
            const result = extractYouTubeChannelMetric(
              json,
              metric as 'subscribers' | 'totalViews' | 'videoCount',
            );
            if (result.error) return { fetchedAt: Date.now(), error: result.error, errorCode: 'parse' };
            return {
              fetchedAt: Date.now(),
              metric: { value: result.value!, unit: spec.unit, decimals: spec.decimals, direction: spec.direction },
            };
          }
          const { startDate, endDate } = youtubeAnalyticsDateRange(28);
          const params = new URLSearchParams({
            ids: 'channel==MINE',
            startDate,
            endDate,
            metrics: spec.field,
          });
          const json = await googleFetchJson<YouTubeAnalyticsResponse>(
            connection,
            YOUTUBE_SPEC,
            `${ANALYTICS_API}?${params.toString()}`,
          );
          return {
            fetchedAt: Date.now(),
            metric: {
              value: extractYouTubeAnalyticsMetric(
                json,
                metric as 'watchHours28d' | 'views28d' | 'subsGained28d',
              ),
              unit: spec.unit,
              decimals: spec.decimals,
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
