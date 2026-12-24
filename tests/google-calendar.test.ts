import { describe, expect, it } from 'vitest';
import {
  eventMeetingUrl,
  formatCalendarAgenda,
  isDeclinedBySelf,
  type GoogleCalendarEvent,
} from '@panodash/connectors/googleCalendar';

describe('Google Calendar agenda formatting', () => {
  const now = Date.parse('2026-12-17T15:00:00Z');

  it('filters cancelled, declined, and already-ended events and highlights the next meeting', () => {
    const events: GoogleCalendarEvent[] = [
      {
        id: 'past',
        summary: 'Morning Standup',
        start: { dateTime: '2026-12-17T14:00:00Z' },
        end: { dateTime: '2026-12-17T14:30:00Z' },
      },
      {
        id: 'cancelled',
        status: 'cancelled',
        summary: 'Cancelled Sync',
        start: { dateTime: '2026-12-17T15:10:00Z' },
        end: { dateTime: '2026-12-17T15:40:00Z' },
      },
      {
        id: 'declined',
        summary: 'Optional Coffee',
        start: { dateTime: '2026-12-17T15:10:00Z' },
        end: { dateTime: '2026-12-17T15:40:00Z' },
        attendees: [{ self: true, responseStatus: 'declined' }],
      },
      {
        id: 'soon',
        summary: 'Design Review',
        hangoutLink: 'https://meet.google.com/abc-defg-hij',
        start: { dateTime: '2026-12-17T15:10:00Z' },
        end: { dateTime: '2026-12-17T15:45:00Z' },
      },
      {
        id: 'allday',
        summary: 'Release Day',
        start: { date: '2026-12-17' },
        end: { date: '2026-12-18' },
      },
    ];

    const result = formatCalendarAgenda(events, { includeAllDay: true, hideDeclined: true, maxItems: 6 }, now);
    expect(result.count).toBe(2);
    expect(result.items.map((item) => item.id)).toEqual(['soon', 'allday']);
    expect(result.items[0]).toMatchObject({
      title: 'Design Review',
      badge: 'in 10m',
      tone: 'warning',
      url: 'https://meet.google.com/abc-defg-hij',
    });
    expect(result.items[1]).toMatchObject({ title: 'Release Day', badge: 'All day' });
    expect(result.meta).toEqual({ nextSummary: 'Design Review', nextWhen: 'Starts in 10m' });
  });

  it('marks an in-progress meeting as Now with good tone and resolves video conference links', () => {
    const live: GoogleCalendarEvent = {
      id: 'live',
      summary: 'Sprint Demo',
      start: { dateTime: '2026-12-17T14:45:00Z' },
      end: { dateTime: '2026-12-17T15:15:00Z' },
      conferenceData: {
        entryPoints: [
          { entryPointType: 'phone', uri: 'tel:+12345' },
          { entryPointType: 'video', uri: 'https://zoom.us/j/123456' },
        ],
      },
    };
    expect(isDeclinedBySelf(live)).toBe(false);
    expect(eventMeetingUrl(live)).toBe('https://zoom.us/j/123456');
    const result = formatCalendarAgenda([live], { includeAllDay: false, hideDeclined: true, maxItems: 5 }, now);
    expect(result.items[0]).toMatchObject({ badge: 'Now', tone: 'good' });
    expect(result.meta).toEqual({ nextSummary: 'Sprint Demo', nextWhen: 'Happening now' });
  });
});
