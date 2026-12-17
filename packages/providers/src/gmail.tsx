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

export type GmailMetric = 'unreadInbox' | 'unreadAll' | 'starred' | 'awaitingReply';

interface GmailConfig extends GoogleBaseConfig {
  metric: GmailMetric;
  query: string;
  pollMinutes: number;
}

export const GMAIL_SPEC: GoogleServiceSpec = {
  providerId: 'gmail',
  name: 'Gmail',
  scope: 'https://www.googleapis.com/auth/gmail.readonly',
  permissionOrigins: ['https://gmail.googleapis.com/*'],
};

const API_BASE = 'https://gmail.googleapis.com/gmail/v1/users/me';
export const DEFAULT_AWAITING_REPLY_QUERY = 'in:inbox -from:me is:unread';

export const GMAIL_METRICS: Record<
  GmailMetric,
  { label: string; direction: Direction }
> = {
  unreadInbox: { label: 'Unread in inbox', direction: 'down-good' },
  unreadAll: { label: 'All unread', direction: 'down-good' },
  starred: { label: 'Starred threads', direction: 'neutral' },
  awaitingReply: { label: 'Awaiting reply', direction: 'down-good' },
};

export interface GmailLabelResponse {
  threadsTotal?: number;
  threadsUnread?: number;
  messagesTotal?: number;
  messagesUnread?: number;
}

export interface GmailThreadsResponse {
  threads?: Array<{ id: string }>;
  nextPageToken?: string;
  resultSizeEstimate?: number;
}

export function extractGmailLabelCount(
  label: GmailLabelResponse,
  metric: Exclude<GmailMetric, 'awaitingReply'>,
): number {
  if (metric === 'unreadInbox') {
    return Number(label.threadsUnread ?? label.messagesUnread ?? 0) || 0;
  }
  return Number(label.threadsTotal ?? label.messagesTotal ?? 0) || 0;
}

export function extractGmailThreadCount(
  response: GmailThreadsResponse,
): { value: number; display?: string } {
  const count = response.threads?.length ?? 0;
  if (response.nextPageToken) {
    return { value: count, display: `${count}+` };
  }
  return { value: count };
}

async function fetchGmail(
  rawConfig: Record<string, unknown>,
  { widgetId }: FetchContext,
): Promise<Snapshot> {
  const config = rawConfig as unknown as GmailConfig;
  const metric: GmailMetric = GMAIL_METRICS[config.metric] ? config.metric : 'unreadInbox';

  try {
    if (metric === 'awaitingReply') {
      const query = String(config.query ?? '').trim() || DEFAULT_AWAITING_REPLY_QUERY;
      const url = `${API_BASE}/threads?q=${encodeURIComponent(query)}&maxResults=100`;
      const json = await googleFetchJson<GmailThreadsResponse>(widgetId, rawConfig, GMAIL_SPEC, url);
      const { value, display } = extractGmailThreadCount(json);
      return { fetchedAt: Date.now(), value, display };
    }

    const labelId = metric === 'unreadInbox' ? 'INBOX' : metric === 'unreadAll' ? 'UNREAD' : 'STARRED';
    const url = `${API_BASE}/labels/${labelId}`;
    const json = await googleFetchJson<GmailLabelResponse>(widgetId, rawConfig, GMAIL_SPEC, url);
    return { fetchedAt: Date.now(), value: extractGmailLabelCount(json, metric) };
  } catch (error) {
    return googleErrorSnapshot(error);
  }
}

function GmailWidget({ instance, snapshot, samples, refresh }: WidgetComponentProps) {
  const config = instance.config as unknown as GmailConfig;
  const spec = GMAIL_METRICS[config.metric] ?? GMAIL_METRICS.unreadInbox;
  if (snapshot?.errorCode === 'auth') {
    const credentialKey = resolveGoogleCredentialKey(
      instance.id,
      instance.config,
      GMAIL_SPEC.providerId,
    );
    return (
      <ConnectPrompt
        service={GMAIL_SPEC.name}
        onConnect={() => connectGoogle(instance, GMAIL_SPEC)}
        onConnected={refresh}
        pairingFor={config.connector !== 'own-app' ? credentialKey : undefined}
      />
    );
  }
  return (
    <StatTile
      value={snapshot?.value}
      display={snapshot?.display}
      direction={spec.direction}
      samples={samples}
      goal={instance.goal}
    />
  );
}

export const gmailProvider: WidgetProvider = {
  type: 'gmail',
  name: 'Gmail',
  description: 'Unread inbox threads, starred count, or threads awaiting reply (OAuth).',
  icon: '✉️',
  kind: 'metric',
  auth: 'confidential',
  defaultSize: { w: 1, h: 1 },
  setupNote: () =>
    googleSetupNote(
      'Gmail API',
      'Gmail uses Google’s restricted gmail.readonly scope (requires CASA Tier 2 review on public bridges; works immediately with your own Google Cloud OAuth app).',
    ),
  configFields: [
    ...googleAuthConfigFields('Gmail'),
    {
      key: 'metric',
      label: 'Metric',
      type: 'select',
      options: (Object.keys(GMAIL_METRICS) as GmailMetric[]).map((key) => ({
        value: key,
        label: GMAIL_METRICS[key].label,
      })),
    },
    {
      key: 'query',
      label: 'Gmail search query',
      type: 'text',
      placeholder: DEFAULT_AWAITING_REPLY_QUERY,
      help: 'Standard Gmail search syntax (capped at 100+ threads per poll).',
      visibleWhen: { key: 'metric', equals: 'awaitingReply' },
    },
    { key: 'pollMinutes', label: 'Refresh every (minutes)', type: 'number', min: 5, max: 1440, step: 5 },
  ],
  presets: [
    { label: 'Unread inbox', config: { metric: 'unreadInbox' } },
    { label: 'Starred', config: { metric: 'starred' } },
    { label: 'Awaiting reply', config: { metric: 'awaitingReply', query: DEFAULT_AWAITING_REPLY_QUERY } },
  ],
  defaultConfig: {
    ...GOOGLE_DEFAULT_AUTH_CONFIG,
    metric: 'unreadInbox',
    query: DEFAULT_AWAITING_REPLY_QUERY,
    pollMinutes: 10,
  },
  defaultTitle: (config) =>
    `Gmail ${GMAIL_METRICS[(config.metric as GmailMetric) ?? 'unreadInbox']?.label ?? ''}`.trim(),
  pollMinutes: (config) => Math.max(5, Number(config.pollMinutes) || 10),
  permissionOrigins: () => [...GMAIL_SPEC.permissionOrigins],
  fetchSnapshot: fetchGmail,
  component: GmailWidget,
};
