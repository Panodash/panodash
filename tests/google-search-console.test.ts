import { describe, expect, it } from 'vitest';
import {
  extractSearchConsoleMetric,
  normalizeSearchConsoleSite,
  searchConsoleDateRange,
} from '@panodash/connectors/googleSearchConsole';

describe('normalizeSearchConsoleSite', () => {
  it('accepts domain and URL-prefix properties', () => {
    expect(normalizeSearchConsoleSite('sc-domain:Example.com')).toBe('sc-domain:example.com');
    expect(normalizeSearchConsoleSite('https://example.com/')).toBe('https://example.com/');
    expect(normalizeSearchConsoleSite('https://example.com/blog')).toBe('https://example.com/blog');
  });

  it('rejects malformed entries', () => {
    expect(normalizeSearchConsoleSite('')).toBeNull();
    expect(normalizeSearchConsoleSite('example.com')).toBeNull();
    expect(normalizeSearchConsoleSite('ftp://example.com')).toBeNull();
  });
});

describe('searchConsoleDateRange', () => {
  it('computes lag-adjusted rolling date windows ending 2 days ago', () => {
    const now = new Date(2026, 11, 17, 12, 0, 0); // Dec 17, 2026
    expect(searchConsoleDateRange(7, now)).toEqual({
      startDate: '2026-12-09',
      endDate: '2026-12-15',
    });
    expect(searchConsoleDateRange(28, now)).toEqual({
      startDate: '2026-11-18',
      endDate: '2026-12-15',
    });
  });
});

describe('extractSearchConsoleMetric', () => {
  it('extracts clicks, impressions, percentage CTR, and average position', () => {
    const res = { rows: [{ clicks: 412, impressions: 12000, ctr: 0.0343, position: 8.7 }] };
    expect(extractSearchConsoleMetric(res, 'clicks')).toBe(412);
    expect(extractSearchConsoleMetric(res, 'impressions')).toBe(12000);
    expect(extractSearchConsoleMetric(res, 'ctr')).toBeCloseTo(3.43, 2);
    expect(extractSearchConsoleMetric(res, 'position')).toBe(8.7);
  });

  it('returns 0 for empty count metrics and undefined for empty position', () => {
    expect(extractSearchConsoleMetric({}, 'clicks')).toBe(0);
    expect(extractSearchConsoleMetric({}, 'impressions')).toBe(0);
    expect(extractSearchConsoleMetric({}, 'ctr')).toBe(0);
    expect(extractSearchConsoleMetric({}, 'position')).toBeUndefined();
  });
});
