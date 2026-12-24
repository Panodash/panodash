import type { ConnectorDefinition, FeedRecord, StreamFetchResult } from '@panodash/widget-sdk';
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
): { items: FeedRecord[]; count: number; meta: { nextSummary?: string; nextWhen?: string } } {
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

  const items: FeedRecord[] = usable.slice(0, Math.max(1, options.maxItems)).map((event) => {
    const title = event.summary?.trim() || '(No title)';
    const isAllDay = !event.start?.dateTime && !!event.start?.date;
    let badge = 'All day';
    let tone: FeedRecord['tone'] = 'neutral';
    let subtitle = event.location?.trim() || undefined;
    let timestamp: number | undefined;

    if (!isAllDay && event.start?.dateTime) {
      const startMs = Date.parse(event.start.dateTime);
      const endMs = event.end?.dateTime ? Date.parse(event.end.dateTime) : NaN;
      if (Number.isFinite(startMs)) {
        timestamp = startMs;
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
    } else if (event.start?.date) {
      const dayMs = Date.parse(event.start.date);
      if (Number.isFinite(dayMs)) timestamp = dayMs;
    }

    return {
      id: event.id,
      title,
      url: eventMeetingUrl(event),
      subtitle,
      badge,
      tone,
      timestamp,
    };
  });

  return {
    items,
    count: usable.length,
    meta: { nextSummary, nextWhen },
  };
}

export const googleCalendarConnector: ConnectorDefinition = {
  id: 'google-calendar',
  name: 'Google Calendar',
  category: 'google',
  group: GOOGLE_GROUP,
  description: "Today's agenda and upcoming meetings with quick join links.",
  icon: '📅',
  auth: {
    kind: 'oauth-confidential',
    bridgeProviderId: GOOGLE_CALENDAR_SPEC.providerId,
    setupNote: () => googleSetupNote('Google Calendar API'),
    connectOwnApp: (conn, creds) => connectGoogleOwnApp(conn, creds, GOOGLE_CALENDAR_SPEC),
  },
  configFields: googleConnectionConfigFields(),
  defaultConfig: { ...GOOGLE_DEFAULT_CONNECTION_CONFIG },
  permissionOrigins: () => [...GOOGLE_CALENDAR_SPEC.permissionOrigins],
  streams: [
    {
      id: 'today-agenda',
      name: "Today's agenda",
      description: 'Remaining events today as a feed and remaining-event count metric.',
      facets: ['feed', 'metric'],
      quickAddDefault: true,
      configFields: [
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
        { key: 'maxItems', label: 'Max events per poll', type: 'number', min: 1, max: 20, step: 1 },
      ],
      defaultConfig: { calendarId: 'primary', includeAllDay: 'yes', hideDeclined: 'yes', maxItems: 10 },
      defaultName: (config, conn) => {
        const id = String(config.calendarId ?? '').trim();
        const base = id && id !== 'primary' ? `Calendar (${id})` : "Today's agenda";
        return conn ? `${conn.name}: ${base}` : base;
      },
      defaultPollMinutes: 10,
      fetch: async ({ stream, connection }): Promise<StreamFetchResult> => {
        const calendarId = String(stream.config.calendarId ?? '').trim() || 'primary';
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
            connection,
            GOOGLE_CALENDAR_SPEC,
            url,
          );
          const maxItems = Math.min(20, Math.max(1, Number(stream.config.maxItems) || 10));
          const agenda = formatCalendarAgenda(
            json.items ?? [],
            {
              includeAllDay: stream.config.includeAllDay !== 'no',
              hideDeclined: stream.config.hideDeclined !== 'no',
              maxItems,
            },
            now.getTime(),
          );
          return {
            fetchedAt: Date.now(),
            metric: { value: agenda.count, direction: 'neutral' },
            feed: agenda.items,
            meta: agenda.meta,
          };
        } catch (error) {
          return googleErrorResult(error);
        }
      },
    },
  ],
};
