import { describe, expect, it } from 'vitest';
import {
  extractPlayVitalsMetric,
  parsePackageName,
  playReportingTimeline,
  summarizePlayReviews,
} from '@panodash/connectors/googlePlay';

describe('Google Play REST helpers', () => {
  it('validates Android package names', () => {
    expect(parsePackageName('com.panodash.app')).toBe('com.panodash.app');
    expect(parsePackageName('org.example.my_app2')).toBe('org.example.my_app2');
    expect(parsePackageName('notapackage')).toBeNull();
    expect(parsePackageName('123.bad.pkg')).toBeNull();
  });

  it('picks the newest daily vitals row and converts rates to percentages', () => {
    const response = {
      rows: [
        {
          startTime: { year: 2026, month: 12, day: 14 },
          metrics: [{ metric: 'userPerceivedCrashRate', decimalValue: { value: '0.015' } }],
        },
        {
          startTime: { year: 2026, month: 12, day: 15 },
          metrics: [{ metric: 'userPerceivedCrashRate', decimalValue: { value: '0.0085' } }],
        },
      ],
    };
    expect(extractPlayVitalsMetric(response, 'userPerceivedCrashRate', true)).toBeCloseTo(0.85, 4);
    expect(extractPlayVitalsMetric({}, 'userPerceivedCrashRate', true)).toBeUndefined();
  });

  it('extracts integer distinctUsers without scaling', () => {
    const response = {
      rows: [
        {
          startTime: { year: 2026, month: 12, day: 15 },
          metrics: [{ metric: 'distinctUsers', decimalValue: { value: '18420' } }],
        },
      ],
    };
    expect(extractPlayVitalsMetric(response, 'distinctUsers', false)).toBe(18420);
  });

  it('builds a daily reporting timeline ending yesterday', () => {
    const now = new Date(2026, 11, 17, 12, 0, 0);
    expect(playReportingTimeline(7, now)).toEqual({
      aggregationPeriod: 'DAILY',
      startTime: { year: 2026, month: 12, day: 9 },
      endTime: { year: 2026, month: 12, day: 16 },
    });
  });

  it('summarizes recent reviews count and average star rating', () => {
    const summary = summarizePlayReviews({
      reviews: [
        { comments: [{ userComment: { starRating: 5 } }] },
        { comments: [{ userComment: { starRating: 4 } }] },
        { comments: [{ userComment: { starRating: 3 } }] },
      ],
    });
    expect(summary).toEqual({ count: 3, averageRating: 4 });
    expect(summarizePlayReviews({ reviews: [] })).toEqual({ count: 0 });
  });
});
