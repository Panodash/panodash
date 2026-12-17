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

export type GoogleAdsMetric = 'spend' | 'conversions' | 'roas';
export type GoogleAdsDateRange = 'TODAY' | 'LAST_7_DAYS' | 'LAST_30_DAYS';

interface GoogleAdsConfig extends GoogleBaseConfig {
  customerId: string;
  loginCustomerId: string;
  metric: GoogleAdsMetric;
  dateRange: GoogleAdsDateRange;
  currency: string;
  pollMinutes: number;
}

export const GOOGLE_ADS_API_VERSION = 'v26';

export const GOOGLE_ADS_SPEC: GoogleServiceSpec = {
  providerId: 'google-ads',
  name: 'Google Ads',
  scope: 'https://www.googleapis.com/auth/adwords',
  permissionOrigins: ['https://googleads.googleapis.com/*'],
};

const VALID_DATE_RANGES = new Set<GoogleAdsDateRange>(['TODAY', 'LAST_7_DAYS', 'LAST_30_DAYS']);

export const GOOGLE_ADS_METRICS: Record<
  GoogleAdsMetric,
  { label: string; unit?: string; decimals: number; direction: Direction }
> = {
  spend: { label: 'Spend', decimals: 2, direction: 'neutral' },
  conversions: { label: 'Conversions', decimals: 1, direction: 'up-good' },
  roas: { label: 'ROAS', unit: 'x', decimals: 2, direction: 'up-good' },
};

export interface GoogleAdsSearchResponse {
  results?: Array<{
    metrics?: {
      costMicros?: string | number;
      cost_micros?: string | number;
      conversions?: number | string;
      conversionsValue?: number | string;
      conversions_value?: number | string;
    };
  }>;
}

/** Accept `123-456-7890` or `1234567890` and return the 10-digit customer ID. */
export function parseGoogleAdsCustomerId(raw: unknown): string | null {
  const digits = String(raw ?? '').replace(/[\s-]+/g, '').trim();
  return /^\d{10}$/.test(digits) ? digits : null;
}

export function buildGoogleAdsQuery(dateRange: GoogleAdsDateRange): string {
  const safeRange: GoogleAdsDateRange = VALID_DATE_RANGES.has(dateRange) ? dateRange : 'LAST_7_DAYS';
  return (
    'SELECT metrics.cost_micros, metrics.conversions, metrics.conversions_value ' +
    `FROM customer WHERE segments.date DURING ${safeRange}`
  );
}

export function extractGoogleAdsMetric(
  response: GoogleAdsSearchResponse,
  metric: GoogleAdsMetric,
): number | undefined {
  let totalCostMicros = 0;
  let totalConversions = 0;
  let totalConversionsValue = 0;

  for (const row of response.results ?? []) {
    const m = row.metrics;
    if (!m) continue;
    const cost = Number(m.costMicros ?? m.cost_micros ?? 0);
    const conv = Number(m.conversions ?? 0);
    const convValue = Number(m.conversionsValue ?? m.conversions_value ?? 0);
    if (Number.isFinite(cost)) totalCostMicros += cost;
    if (Number.isFinite(conv)) totalConversions += conv;
    if (Number.isFinite(convValue)) totalConversionsValue += convValue;
  }

  const spend = totalCostMicros / 1_000_000;
  if (metric === 'spend') return spend;
  if (metric === 'conversions') return totalConversions;
  if (spend <= 0) return undefined;
  return totalConversionsValue / spend;
}

async function fetchGoogleAds(
  rawConfig: Record<string, unknown>,
  { widgetId }: FetchContext,
): Promise<Snapshot> {
  const config = rawConfig as unknown as GoogleAdsConfig;
  const customerId = parseGoogleAdsCustomerId(config.customerId);
  if (!customerId) {
    return {
      fetchedAt: Date.now(),
      error: 'Enter a 10-digit Google Ads Customer ID (e.g. 123-456-7890)',
      errorCode: 'parse',
    };
  }
  const loginRaw = String(config.loginCustomerId ?? '').trim();
  const loginCustomerId = loginRaw ? parseGoogleAdsCustomerId(loginRaw) : null;
  if (loginRaw && !loginCustomerId) {
    return {
      fetchedAt: Date.now(),
      error: 'Manager Account ID must be 10 digits (e.g. 123-456-7890)',
      errorCode: 'parse',
    };
  }

  const metric: GoogleAdsMetric = GOOGLE_ADS_METRICS[config.metric] ? config.metric : 'spend';
  const dateRange: GoogleAdsDateRange = VALID_DATE_RANGES.has(config.dateRange)
    ? config.dateRange
    : 'LAST_7_DAYS';
  const url = `https://googleads.googleapis.com/${GOOGLE_ADS_API_VERSION}/customers/${customerId}/googleAds:search`;

  try {
    const json = await googleFetchJson<GoogleAdsSearchResponse>(
      widgetId,
      rawConfig,
      GOOGLE_ADS_SPEC,
      url,
      {
        method: 'POST',
        headers: loginCustomerId ? { 'login-customer-id': loginCustomerId } : undefined,
        body: JSON.stringify({ query: buildGoogleAdsQuery(dateRange) }),
      },
    );
    const value = extractGoogleAdsMetric(json, metric);
    if (value === undefined) {
      return {
        fetchedAt: Date.now(),
        error: 'No ad spend in this date range — ROAS unavailable',
        errorCode: 'parse',
      };
    }
    return { fetchedAt: Date.now(), value };
  } catch (error) {
    return googleErrorSnapshot(error);
  }
}

function GoogleAdsWidget({ instance, snapshot, samples, refresh }: WidgetComponentProps) {
  const config = instance.config as unknown as GoogleAdsConfig;
  const metric: GoogleAdsMetric = GOOGLE_ADS_METRICS[config.metric] ? config.metric : 'spend';
  const spec = GOOGLE_ADS_METRICS[metric];
  if (snapshot?.errorCode === 'auth') {
    const credentialKey = resolveGoogleCredentialKey(
      instance.id,
      instance.config,
      GOOGLE_ADS_SPEC.providerId,
    );
    return (
      <ConnectPrompt
        service={GOOGLE_ADS_SPEC.name}
        onConnect={() => connectGoogle(instance, GOOGLE_ADS_SPEC)}
        onConnected={refresh}
        pairingFor={config.connector !== 'own-app' ? credentialKey : undefined}
      />
    );
  }
  const unit = metric === 'spend' ? String(config.currency ?? '$').trim() || undefined : spec.unit;
  return (
    <StatTile
      value={snapshot?.value}
      unit={unit}
      decimals={spec.decimals}
      direction={spec.direction}
      samples={samples}
      goal={instance.goal}
    />
  );
}

export const googleAdsProvider: WidgetProvider = {
  type: 'google-ads',
  name: 'Google Ads',
  description: 'Ad spend, conversions, or ROAS across today, 7d, or 30d (OAuth).',
  icon: '📣',
  kind: 'metric',
  auth: 'confidential',
  defaultSize: { w: 1, h: 1 },
  setupNote: () =>
    googleSetupNote(
      'Google Ads API',
      'Uses pure GCP-project OAuth (no legacy developer token required). Set Manager Account ID only if accessing via an MCC.',
    ),
  configFields: [
    ...googleAuthConfigFields('Google Ads'),
    {
      key: 'customerId',
      label: 'Customer ID',
      type: 'text',
      required: true,
      placeholder: '123-456-7890',
    },
    {
      key: 'loginCustomerId',
      label: 'Manager Account ID (optional)',
      type: 'text',
      placeholder: '987-654-3210',
      help: 'Required only when accessing a client account through a Google Ads Manager (MCC) account.',
    },
    {
      key: 'metric',
      label: 'Metric',
      type: 'select',
      options: (Object.keys(GOOGLE_ADS_METRICS) as GoogleAdsMetric[]).map((key) => ({
        value: key,
        label: GOOGLE_ADS_METRICS[key].label,
      })),
    },
    {
      key: 'dateRange',
      label: 'Date range',
      type: 'select',
      options: [
        { value: 'TODAY', label: 'Today' },
        { value: 'LAST_7_DAYS', label: 'Last 7 days' },
        { value: 'LAST_30_DAYS', label: 'Last 30 days' },
      ],
    },
    {
      key: 'currency',
      label: 'Currency label',
      type: 'text',
      placeholder: '$',
      visibleWhen: { key: 'metric', equals: 'spend' },
    },
    { key: 'pollMinutes', label: 'Refresh every (minutes)', type: 'number', min: 15, max: 1440, step: 15 },
  ],
  presets: [
    { label: 'Spend (7d)', config: { metric: 'spend', dateRange: 'LAST_7_DAYS' } },
    { label: 'Conversions (7d)', config: { metric: 'conversions', dateRange: 'LAST_7_DAYS' } },
    { label: 'ROAS (7d)', config: { metric: 'roas', dateRange: 'LAST_7_DAYS' } },
  ],
  defaultConfig: {
    ...GOOGLE_DEFAULT_AUTH_CONFIG,
    customerId: '',
    loginCustomerId: '',
    metric: 'spend',
    dateRange: 'LAST_7_DAYS',
    currency: '$',
    pollMinutes: 30,
  },
  defaultTitle: (config) => {
    const label = GOOGLE_ADS_METRICS[(config.metric as GoogleAdsMetric) ?? 'spend']?.label ?? 'Spend';
    return `Ads ${label}`;
  },
  pollMinutes: (config) => Math.max(15, Number(config.pollMinutes) || 30),
  permissionOrigins: () => [...GOOGLE_ADS_SPEC.permissionOrigins],
  fetchSnapshot: fetchGoogleAds,
  component: GoogleAdsWidget,
};
