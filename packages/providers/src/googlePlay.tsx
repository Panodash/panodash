import type {
  Direction,
  FetchContext,
  Snapshot,
  WidgetComponentProps,
  WidgetProvider,
} from '@panodash/widget-sdk';
import { addDays } from '@panodash/core/dates';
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

export type GooglePlayMetric =
  | 'crashRate'
  | 'anrRate'
  | 'distinctUsers'
  | 'recentRating'
  | 'recentReviews';

interface GooglePlayConfig extends GoogleBaseConfig {
  packageName: string;
  metric: GooglePlayMetric;
  pollMinutes: number;
}

export const GOOGLE_PLAY_SPEC: GoogleServiceSpec = {
  providerId: 'google-play',
  name: 'Google Play Console',
  scope:
    'https://www.googleapis.com/auth/playdeveloperreporting https://www.googleapis.com/auth/androidpublisher',
  permissionOrigins: [
    'https://playdeveloperreporting.googleapis.com/*',
    'https://androidpublisher.googleapis.com/*',
  ],
};

const REPORTING_BASE = 'https://playdeveloperreporting.googleapis.com/v1beta1/apps';
const PUBLISHER_BASE = 'https://androidpublisher.googleapis.com/androidpublisher/v3/applications';

export const GOOGLE_PLAY_METRICS: Record<
  GooglePlayMetric,
  {
    label: string;
    source: 'reporting' | 'reviews';
    metricSet?: 'crashRateMetricSet' | 'anrRateMetricSet';
    apiMetric?: string;
    isRate?: boolean;
    unit?: string;
    decimals?: number;
    direction: Direction;
  }
> = {
  crashRate: {
    label: 'Crash rate',
    source: 'reporting',
    metricSet: 'crashRateMetricSet',
    apiMetric: 'userPerceivedCrashRate',
    isRate: true,
    unit: '%',
    decimals: 2,
    direction: 'down-good',
  },
  anrRate: {
    label: 'ANR rate',
    source: 'reporting',
    metricSet: 'anrRateMetricSet',
    apiMetric: 'userPerceivedAnrRate',
    isRate: true,
    unit: '%',
    decimals: 2,
    direction: 'down-good',
  },
  distinctUsers: {
    label: 'Active users (daily)',
    source: 'reporting',
    metricSet: 'crashRateMetricSet',
    apiMetric: 'distinctUsers',
    direction: 'up-good',
  },
  recentRating: {
    label: 'Recent rating (7d)',
    source: 'reviews',
    unit: '★',
    decimals: 2,
    direction: 'up-good',
  },
  recentReviews: {
    label: 'Recent reviews (7d)',
    source: 'reviews',
    direction: 'neutral',
  },
};

export interface PlayDate {
  year: number;
  month: number;
  day: number;
}

export interface PlayReportingRow {
  startTime?: PlayDate;
  metrics?: Array<{
    metric?: string;
    decimalValue?: { value?: string };
  }>;
}

export interface PlayReportingResponse {
  rows?: PlayReportingRow[];
}

export interface PlayReviewsResponse {
  reviews?: Array<{
    reviewId?: string;
    authorName?: string;
    comments?: Array<{
      userComment?: {
        starRating?: number;
        text?: string;
      };
    }>;
  }>;
}

export function parsePackageName(raw: unknown): string | null {
  const input = String(raw ?? '').trim();
  return /^[a-zA-Z][a-zA-Z0-9_]*(\.[a-zA-Z][a-zA-Z0-9_]*)+$/.test(input) ? input : null;
}

function toPlayDate(date: Date): PlayDate {
  return {
    year: date.getFullYear(),
    month: date.getMonth() + 1,
    day: date.getDate(),
  };
}

/** 7-day DAILY timeline ending 2 days ago to avoid incomplete vitals buckets. */
export function playReportingTimeline(
  windowDays = 7,
  now = new Date(),
): { aggregationPeriod: 'DAILY'; startTime: PlayDate; endTime: PlayDate } {
  const end = addDays(now, -1);
  const start = addDays(end, -Math.max(1, windowDays));
  return {
    aggregationPeriod: 'DAILY',
    startTime: toPlayDate(start),
    endTime: toPlayDate(end),
  };
}

function dateScore(date: PlayDate | undefined): number {
  if (!date) return 0;
  return date.year * 10_000 + date.month * 100 + date.day;
}

/** Pick the newest daily row carrying the requested metric. */
export function extractPlayVitalsMetric(
  response: PlayReportingResponse,
  apiMetric: string,
  isRate: boolean,
): number | undefined {
  const rows = [...(response.rows ?? [])].sort((a, b) => dateScore(b.startTime) - dateScore(a.startTime));
  for (const row of rows) {
    const match = row.metrics?.find((m) => m.metric === apiMetric);
    const raw = match?.decimalValue?.value;
    if (raw === undefined || raw === '') continue;
    const parsed = Number(raw);
    if (!Number.isFinite(parsed)) continue;
    return isRate ? parsed * 100 : parsed;
  }
  return undefined;
}

export function summarizePlayReviews(
  response: PlayReviewsResponse,
): { count: number; averageRating?: number } {
  const ratings: number[] = [];
  for (const review of response.reviews ?? []) {
    const stars = review.comments?.[0]?.userComment?.starRating;
    if (typeof stars === 'number' && Number.isFinite(stars) && stars >= 1 && stars <= 5) {
      ratings.push(stars);
    }
  }
  if (ratings.length === 0) return { count: 0 };
  const total = ratings.reduce((sum, rating) => sum + rating, 0);
  return { count: ratings.length, averageRating: total / ratings.length };
}

async function fetchGooglePlay(
  rawConfig: Record<string, unknown>,
  { widgetId }: FetchContext,
): Promise<Snapshot> {
  const config = rawConfig as unknown as GooglePlayConfig;
  const packageName = parsePackageName(config.packageName);
  if (!packageName) {
    return {
      fetchedAt: Date.now(),
      error: 'Enter a valid Android package name (e.g. com.example.app)',
      errorCode: 'parse',
    };
  }
  const metric: GooglePlayMetric = GOOGLE_PLAY_METRICS[config.metric] ? config.metric : 'crashRate';
  const spec = GOOGLE_PLAY_METRICS[metric];

  try {
    if (spec.source === 'reporting' && spec.metricSet && spec.apiMetric) {
      const url = `${REPORTING_BASE}/${encodeURIComponent(packageName)}/${spec.metricSet}:query`;
      const json = await googleFetchJson<PlayReportingResponse>(
        widgetId,
        rawConfig,
        GOOGLE_PLAY_SPEC,
        url,
        {
          method: 'POST',
          body: JSON.stringify({
            timelineSpec: playReportingTimeline(7),
            metrics: [spec.apiMetric],
          }),
        },
      );
      const value = extractPlayVitalsMetric(json, spec.apiMetric, !!spec.isRate);
      if (value === undefined) {
        return {
          fetchedAt: Date.now(),
          error: 'No Android Vitals data available for this package yet',
          errorCode: 'parse',
        };
      }
      return { fetchedAt: Date.now(), value };
    }

    const url = `${PUBLISHER_BASE}/${encodeURIComponent(packageName)}/reviews?maxResults=100`;
    const json = await googleFetchJson<PlayReviewsResponse>(
      widgetId,
      rawConfig,
      GOOGLE_PLAY_SPEC,
      url,
    );
    const summary = summarizePlayReviews(json);
    if (metric === 'recentReviews') {
      return { fetchedAt: Date.now(), value: summary.count };
    }
    if (summary.averageRating === undefined) {
      return {
        fetchedAt: Date.now(),
        error: 'No user reviews in the last 7 days',
        errorCode: 'parse',
      };
    }
    return {
      fetchedAt: Date.now(),
      value: summary.averageRating,
      meta: { reviewCount: summary.count },
    };
  } catch (error) {
    return googleErrorSnapshot(error);
  }
}

function GooglePlayWidget({ instance, snapshot, samples, refresh }: WidgetComponentProps) {
  const config = instance.config as unknown as GooglePlayConfig;
  const metric: GooglePlayMetric = GOOGLE_PLAY_METRICS[config.metric] ? config.metric : 'crashRate';
  const spec = GOOGLE_PLAY_METRICS[metric];
  if (snapshot?.errorCode === 'auth') {
    const credentialKey = resolveGoogleCredentialKey(
      instance.id,
      instance.config,
      GOOGLE_PLAY_SPEC.providerId,
    );
    return (
      <ConnectPrompt
        service={GOOGLE_PLAY_SPEC.name}
        onConnect={() => connectGoogle(instance, GOOGLE_PLAY_SPEC)}
        onConnected={refresh}
        pairingFor={config.connector !== 'own-app' ? credentialKey : undefined}
      />
    );
  }
  const reviewCount = typeof snapshot?.meta?.reviewCount === 'number' ? snapshot.meta.reviewCount : undefined;
  return (
    <StatTile
      value={snapshot?.value}
      unit={spec.unit}
      decimals={spec.decimals}
      direction={spec.direction}
      samples={samples}
      goal={instance.goal}
      footer={
        metric === 'recentRating' && reviewCount !== undefined ? (
          <div className="stat-sub">{reviewCount} recent review{reviewCount === 1 ? '' : 's'}</div>
        ) : undefined
      }
    />
  );
}

export const googlePlayProvider: WidgetProvider = {
  type: 'google-play',
  name: 'Google Play Console',
  description: 'Android Vitals (crash rate, ANR rate, active users) and recent 7-day reviews via REST (OAuth).',
  icon: '🤖',
  kind: 'metric',
  auth: 'confidential',
  defaultSize: { w: 1, h: 1 },
  setupNote: () =>
    googleSetupNote(
      'Google Play Developer Reporting API and Google Play Android Publisher API',
      'Your Google account needs read access to the app in Google Play Console.',
    ),
  configFields: [
    ...googleAuthConfigFields('Google Play Console'),
    {
      key: 'packageName',
      label: 'Android package name',
      type: 'text',
      required: true,
      placeholder: 'com.example.app',
    },
    {
      key: 'metric',
      label: 'Metric',
      type: 'select',
      options: (Object.keys(GOOGLE_PLAY_METRICS) as GooglePlayMetric[]).map((key) => ({
        value: key,
        label: GOOGLE_PLAY_METRICS[key].label,
      })),
    },
    { key: 'pollMinutes', label: 'Refresh every (minutes)', type: 'number', min: 30, max: 1440, step: 30 },
  ],
  presets: [
    { label: 'Crash rate', config: { metric: 'crashRate' } },
    { label: 'ANR rate', config: { metric: 'anrRate' } },
    { label: 'Recent rating (7d)', config: { metric: 'recentRating' } },
  ],
  defaultConfig: {
    ...GOOGLE_DEFAULT_AUTH_CONFIG,
    packageName: '',
    metric: 'crashRate',
    pollMinutes: 60,
  },
  defaultTitle: (config) =>
    `Play ${GOOGLE_PLAY_METRICS[(config.metric as GooglePlayMetric) ?? 'crashRate']?.label ?? ''}`.trim(),
  pollMinutes: (config) => Math.max(30, Number(config.pollMinutes) || 60),
  permissionOrigins: () => [...GOOGLE_PLAY_SPEC.permissionOrigins],
  fetchSnapshot: fetchGooglePlay,
  component: GooglePlayWidget,
};
