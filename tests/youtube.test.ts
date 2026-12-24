import { describe, expect, it } from 'vitest';
import {
  extractYouTubeAnalyticsMetric,
  extractYouTubeChannelMetric,
  youtubeAnalyticsDateRange,
} from '@panodash/connectors/youtube';

describe('YouTube parsing', () => {
  it('reads subscriber, view, and video counts from channel statistics', () => {
    const res = {
      items: [
        {
          statistics: {
            subscriberCount: '12400',
            hiddenSubscriberCount: false,
            viewCount: '987654',
            videoCount: '84',
          },
        },
      ],
    };
    expect(extractYouTubeChannelMetric(res, 'subscribers')).toEqual({ value: 12400 });
    expect(extractYouTubeChannelMetric(res, 'totalViews')).toEqual({ value: 987654 });
    expect(extractYouTubeChannelMetric(res, 'videoCount')).toEqual({ value: 84 });
  });

  it('surfaces hidden subscriber counts and missing channels cleanly', () => {
    expect(
      extractYouTubeChannelMetric({ items: [{ statistics: { hiddenSubscriberCount: true } }] }, 'subscribers'),
    ).toEqual({ error: 'Subscriber count is hidden on this channel' });
    expect(extractYouTubeChannelMetric({ items: [] }, 'subscribers')).toEqual({
      error: 'No YouTube channel found for this Google account',
    });
  });

  it('converts estimatedMinutesWatched to watch hours and handles empty analytics rows', () => {
    expect(extractYouTubeAnalyticsMetric({ rows: [[375]] }, 'watchHours28d')).toBeCloseTo(6.25, 2);
    expect(extractYouTubeAnalyticsMetric({ rows: [[4200]] }, 'views28d')).toBe(4200);
    expect(extractYouTubeAnalyticsMetric({}, 'watchHours28d')).toBe(0);
  });

  it('computes a 28-day window ending 2 days ago', () => {
    const now = new Date(2026, 11, 17, 12, 0, 0);
    expect(youtubeAnalyticsDateRange(28, now)).toEqual({
      startDate: '2026-11-18',
      endDate: '2026-12-15',
    });
  });
});
