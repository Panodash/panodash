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

export type GmailMetric = 'unreadInbox' | 'unreadAll' | 'starred' | 'awaitingReply';

export const GMAIL_SPEC: GoogleServiceSpec = {
  providerId: 'gmail',
  name: 'Gmail',
  scope: 'https://www.googleapis.com/auth/gmail.readonly',
  permissionOrigins: ['https://gmail.googleapis.com/*'],
};

const API_BASE = 'https://gmail.googleapis.com/gmail/v1/users/me';
export const DEFAULT_AWAITING_REPLY_QUERY = 'in:inbox -from:me is:unread';

export const GMAIL_METRICS: Record<GmailMetric, { label: string; direction: Direction }> = {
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
  if (response.nextPageToken) return { value: count, display: `${count}+` };
  return { value: count };
}

export const gmailConnector: ConnectorDefinition = {
  id: 'gmail',
  name: 'Gmail',
  category: 'google',
  group: GOOGLE_GROUP,
  description: 'Unread inbox threads, starred count, or threads awaiting reply.',
  icon: '✉️',
  auth: {
    kind: 'oauth-confidential',
    bridgeProviderId: GMAIL_SPEC.providerId,
    scopeNote:
      'Restricted gmail.readonly scope (isolated on public bridges; works immediately with your own Google Cloud OAuth app).',
    setupNote: () =>
      googleSetupNote(
        'Gmail API',
        'Gmail uses Google’s restricted gmail.readonly scope (requires CASA Tier 2 review on public bridges; works immediately with your own Google Cloud OAuth app).',
      ),
    connectOwnApp: (conn, creds) => connectGoogleOwnApp(conn, creds, GMAIL_SPEC),
  },
  configFields: googleConnectionConfigFields(),
  defaultConfig: { ...GOOGLE_DEFAULT_CONNECTION_CONFIG },
  permissionOrigins: () => [...GMAIL_SPEC.permissionOrigins],
  streams: [
    {
      id: 'inbox-metric',
      name: 'Inbox counter',
      description: 'Track unread inbox threads, all unread, starred, or custom search count.',
      facets: ['metric'],
      quickAddDefault: true,
      configFields: [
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
      ],
      presets: [
        { label: 'Unread inbox', config: { metric: 'unreadInbox' } },
        { label: 'Starred', config: { metric: 'starred' } },
        { label: 'Awaiting reply', config: { metric: 'awaitingReply', query: DEFAULT_AWAITING_REPLY_QUERY } },
      ],
      defaultConfig: { metric: 'unreadInbox', query: DEFAULT_AWAITING_REPLY_QUERY },
      defaultName: (config, conn) => {
        const label = GMAIL_METRICS[(config.metric as GmailMetric) ?? 'unreadInbox']?.label ?? 'Unread';
        return conn ? `${conn.name}: ${label}` : `Gmail ${label}`;
      },
      defaultPollMinutes: 10,
      fetch: async ({ stream, connection }): Promise<StreamFetchResult> => {
        const metric: GmailMetric = GMAIL_METRICS[stream.config.metric as GmailMetric]
          ? (stream.config.metric as GmailMetric)
          : 'unreadInbox';
        const spec = GMAIL_METRICS[metric];
        try {
          if (metric === 'awaitingReply') {
            const query = String(stream.config.query ?? '').trim() || DEFAULT_AWAITING_REPLY_QUERY;
            const url = `${API_BASE}/threads?q=${encodeURIComponent(query)}&maxResults=100`;
            const json = await googleFetchJson<GmailThreadsResponse>(connection, GMAIL_SPEC, url);
            const { value, display } = extractGmailThreadCount(json);
            return { fetchedAt: Date.now(), metric: { value, display, direction: spec.direction } };
          }
          const labelId = metric === 'unreadInbox' ? 'INBOX' : metric === 'unreadAll' ? 'UNREAD' : 'STARRED';
          const url = `${API_BASE}/labels/${labelId}`;
          const json = await googleFetchJson<GmailLabelResponse>(connection, GMAIL_SPEC, url);
          return {
            fetchedAt: Date.now(),
            metric: { value: extractGmailLabelCount(json, metric), direction: spec.direction },
          };
        } catch (error) {
          return googleErrorResult(error);
        }
      },
    },
  ],
};
