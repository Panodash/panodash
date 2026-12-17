import type {
  FeedItem,
  FetchContext,
  Snapshot,
  WidgetComponentProps,
  WidgetProvider,
} from '@panodash/widget-sdk';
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

interface GoogleCalendarConfig extends GoogleBaseConfig {
  calendarId: string;
  includeAllDay: string;
  hideDeclined: string;
  maxItems: number;
  pollMinutes: number;
}

export const GOOGLE_CALENDAR_SPEC: GoogleServiceSpec = {
  providerId: 'google-calendar',
  name: 'Google Calendar',
  scope: 'https://www.googleapis.com/auth/calendar.events.readonly',
  permissionOrigins: ['https://www.googleapis.com/*'],
};

const API_BASE = 'https://www.googleapis.com/calendar/v3/calendars';

export interface GoogleCalendarEvent {
  id: string;
  status?: string;
  summary?: string;
  htmlLink?: string;
  hangoutLink?: string;
  location?: string;
  start?: { dateTime?: string; date?: string };
  end?: { dateTime?: string; date?: string };
  attendees?: Array<{ self?: boolean; responseStatus?: string }>;
  conferenceData?: { entryPoints?: Array<{ entryPointType?: string; uri?: string }> };
}

interface CalendarMeta {
  nextSummary?: string;
  nextWhen?: string;
}

export function isDeclinedBySelf(event: GoogleCalendarEvent): boolean {
  return !!event.attendees?.some((attendee) => attendee.self && attendee.responseStatus === 'declined');
}

export function eventMeetingUrl(event: GoogleCalendarEvent): string | undefined {
  if (event.hangoutLink) return event.hangoutLink;
  const video = event.conferenceData?.entryPoints?.find((entry) => entry.entryPointType === 'video' && entry.uri);
  if (video?.uri) return video.uri;
  return event.htmlLink;
}

function formatClockTime(ms: number): string {
  return new Date(ms).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
}

export function formatCalendarAgenda(
  events: GoogleCalendarEvent[],
  options: { includeAllDay: boolean; hideDeclined: boolean; maxItems: number },
  now = Date.now(),
): { items: FeedItem[]; count: number; meta: CalendarMeta } {
  const usable = events.filter((event) => {
    if (event.status === 'cancelled') return false;
    if (options.hideDeclined && isDeclinedBySelf(event)) return false;
    const isAllDay = !event.start?.dateTime && !!event.start?.date;
    if (isAllDay) return options.includeAllDay;
    const endMs = event.end?.dateTime ? Date.parse(event.end.dateTime) : NaN;
    if (Number.isFinite(endMs) && endMs <= now) return false;
    return true;
  });

  let nextSummary: string | undefined;
  let nextWhen: string | undefined;

  const items: FeedItem[] = usable.slice(0, Math.max(1, options.maxItems)).map((event) => {
    const title = event.summary?.trim() || '(No title)';
    const isAllDay = !event.start?.dateTime && !!event.start?.date;
    let badge = 'All day';
    let tone: FeedItem['tone'] = 'neutral';
    let subtitle = event.location?.trim() || undefined;

    if (!isAllDay && event.start?.dateTime) {
      const startMs = Date.parse(event.start.dateTime);
      const endMs = event.end?.dateTime ? Date.parse(event.end.dateTime) : NaN;
      if (Number.isFinite(startMs)) {
        const diffMin = Math.round((startMs - now) / 60_000);
        if (startMs <= now && (!Number.isFinite(endMs) || now < endMs)) {
          badge = 'Now';
          tone = 'good';
        } else if (diffMin >= 0 && diffMin <= 15) {
          badge = `in ${Math.max(1, diffMin)}m`;
          tone = 'warning';
        } else if (diffMin > 15 && diffMin <= 60) {
          badge = `in ${diffMin}m`;
        } else {
          badge = formatClockTime(startMs);
        }
        if (!nextSummary) {
          nextSummary = title;
          nextWhen = badge === 'Now' ? 'Happening now' : badge.startsWith('in ') ? `Starts ${badge}` : `At ${badge}`;
        }
        const timeRange = Number.isFinite(endMs)
          ? `${formatClockTime(startMs)}–${formatClockTime(endMs)}`
          : formatClockTime(startMs);
        subtitle = subtitle ? `${timeRange} · ${subtitle}` : timeRange;
      }
    }

    return {
      id: event.id,
      title,
      url: eventMeetingUrl(event),
      subtitle,
      badge,
      tone,
    };
  });

  return {
    items,
    count: usable.length,
    meta: { nextSummary, nextWhen },
  };
}

async function fetchGoogleCalendar(
  rawConfig: Record<string, unknown>,
  { widgetId }: FetchContext,
): Promise<Snapshot> {
  const config = rawConfig as unknown as GoogleCalendarConfig;
  const calendarId = String(config.calendarId ?? '').trim() || 'primary';
  const now = new Date();
  const startOfDay = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 0, 0, 0);
  const endOfDay = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 23, 59, 59, 999);

  const params = new URLSearchParams({
    singleEvents: 'true',
    orderBy: 'startTime',
    timeMin: startOfDay.toISOString(),
    timeMax: endOfDay.toISOString(),
    maxResults: '50',
  });
  const url = `${API_BASE}/${encodeURIComponent(calendarId)}/events?${params.toString()}`;

  try {
    const json = await googleFetchJson<{ items?: GoogleCalendarEvent[] }>(
      widgetId,
      rawConfig,
      GOOGLE_CALENDAR_SPEC,
      url,
    );
    const maxItems = Math.min(20, Math.max(1, Number(config.maxItems) || 6));
    const agenda = formatCalendarAgenda(
      json.items ?? [],
      {
        includeAllDay: config.includeAllDay !== 'no',
        hideDeclined: config.hideDeclined !== 'no',
        maxItems,
      },
      now.getTime(),
    );
    return {
      fetchedAt: Date.now(),
      value: agenda.count,
      items: agenda.items,
      meta: agenda.meta as Record<string, unknown>,
    };
  } catch (error) {
    return googleErrorSnapshot(error);
  }
}

function GoogleCalendarWidget({ instance, snapshot, refresh }: WidgetComponentProps) {
  const config = instance.config as unknown as GoogleCalendarConfig;
  if (snapshot?.errorCode === 'auth') {
    const credentialKey = resolveGoogleCredentialKey(
      instance.id,
      instance.config,
      GOOGLE_CALENDAR_SPEC.providerId,
    );
    return (
      <ConnectPrompt
        service={GOOGLE_CALENDAR_SPEC.name}
        onConnect={() => connectGoogle(instance, GOOGLE_CALENDAR_SPEC)}
        onConnected={refresh}
        pairingFor={config.connector !== 'own-app' ? credentialKey : undefined}
      />
    );
  }

  const items = snapshot?.items ?? [];
  const meta = snapshot?.meta as CalendarMeta | undefined;
  const count = snapshot?.value ?? 0;

  if (count === 0) {
    return (
      <div className="github-clear">
        <span className="github-status-dot status-good" aria-hidden="true" />
        No remaining events today.
      </div>
    );
  }

  return (
    <div className="feed">
      <div className="feed-count">
        {meta?.nextSummary && meta?.nextWhen
          ? `${meta.nextWhen}: ${meta.nextSummary}`
          : `${count} event${count === 1 ? '' : 's'} left today`}
      </div>
      <ul className="feed-list">
        {items.map((item) => (
          <li key={item.id} className="feed-item">
            {item.badge && (
              <span className={`feed-badge tone-${item.tone ?? 'neutral'}`}>{item.badge}</span>
            )}
            {item.url ? (
              <a href={item.url} target="_blank" rel="noreferrer" title={item.title}>
                {item.title}
              </a>
            ) : (
              <span title={item.title}>{item.title}</span>
            )}
            {item.subtitle && <span className="feed-sub">{item.subtitle}</span>}
          </li>
        ))}
      </ul>
    </div>
  );
}

export const googleCalendarProvider: WidgetProvider = {
  type: 'google-calendar',
  name: 'Google Calendar',
  description: "Today's agenda and next upcoming meeting with quick join links (OAuth).",
  icon: '📅',
  kind: 'feed',
  auth: 'confidential',
  defaultSize: { w: 2, h: 2 },
  setupNote: () => googleSetupNote('Google Calendar API'),
  configFields: [
    ...googleAuthConfigFields('Google Calendar'),
    {
      key: 'calendarId',
      label: 'Calendar ID',
      type: 'text',
      placeholder: 'primary',
      help: 'Use "primary" for your main calendar, or paste a calendar ID from Google Calendar settings.',
    },
    {
      key: 'includeAllDay',
      label: 'All-day events',
      type: 'select',
      options: [
        { value: 'yes', label: 'Show all-day events' },
        { value: 'no', label: 'Timed events only' },
      ],
    },
    {
      key: 'hideDeclined',
      label: 'Declined invites',
      type: 'select',
      options: [
        { value: 'yes', label: 'Hide declined events' },
        { value: 'no', label: 'Show declined events' },
      ],
    },
    { key: 'maxItems', label: 'Events to show', type: 'number', min: 1, max: 20, step: 1 },
    { key: 'pollMinutes', label: 'Refresh every (minutes)', type: 'number', min: 5, max: 1440, step: 5 },
  ],
  defaultConfig: {
    ...GOOGLE_DEFAULT_AUTH_CONFIG,
    calendarId: 'primary',
    includeAllDay: 'yes',
    hideDeclined: 'yes',
    maxItems: 6,
    pollMinutes: 10,
  },
  defaultTitle: (config) => {
    const id = String(config.calendarId ?? '').trim();
    return id && id !== 'primary' ? `Calendar (${id})` : "Today's agenda";
  },
  pollMinutes: (config) => Math.max(5, Number(config.pollMinutes) || 10),
  permissionOrigins: () => [...GOOGLE_CALENDAR_SPEC.permissionOrigins],
  fetchSnapshot: fetchGoogleCalendar,
  component: GoogleCalendarWidget,
};
