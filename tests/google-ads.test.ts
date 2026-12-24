import { describe, expect, it } from 'vitest';
import {
  buildGoogleAdsQuery,
  extractGoogleAdsMetric,
  parseGoogleAdsCustomerId,
} from '@panodash/connectors/googleAds';

describe('Google Ads helpers', () => {
  it('parses 10-digit customer ids with or without hyphens', () => {
    expect(parseGoogleAdsCustomerId('123-456-7890')).toBe('1234567890');
    expect(parseGoogleAdsCustomerId('1234567890')).toBe('1234567890');
    expect(parseGoogleAdsCustomerId('12345')).toBeNull();
    expect(parseGoogleAdsCustomerId('abc-def-ghij')).toBeNull();
  });

  it('builds a safe GAQL query for allowed date ranges', () => {
    expect(buildGoogleAdsQuery('LAST_7_DAYS')).toContain('DURING LAST_7_DAYS');
    expect(buildGoogleAdsQuery('TODAY')).toContain('DURING TODAY');
  });

  it('computes spend from cost_micros, conversions, and ROAS across result rows', () => {
    const res = {
      results: [
        { metrics: { costMicros: '250000000', conversions: 12, conversionsValue: 1000 } },
        { metrics: { cost_micros: '50000000', conversions: 3.5, conversions_value: 200 } },
      ],
    };
    expect(extractGoogleAdsMetric(res, 'spend')).toBeCloseTo(300, 2);
    expect(extractGoogleAdsMetric(res, 'conversions')).toBeCloseTo(15.5, 2);
    expect(extractGoogleAdsMetric(res, 'roas')).toBeCloseTo(4, 2);
  });

  it('returns undefined for ROAS when spend is zero', () => {
    expect(extractGoogleAdsMetric({ results: [] }, 'spend')).toBe(0);
    expect(extractGoogleAdsMetric({ results: [] }, 'conversions')).toBe(0);
    expect(extractGoogleAdsMetric({ results: [] }, 'roas')).toBeUndefined();
  });
});
