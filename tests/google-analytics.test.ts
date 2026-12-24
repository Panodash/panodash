import { describe, expect, it } from 'vitest';
import { extractGa4MetricValue, parseGa4PropertyId } from '@panodash/connectors/googleAnalytics';

describe('parseGa4PropertyId', () => {
  it('accepts numeric property ids with or without the properties/ prefix', () => {
    expect(parseGa4PropertyId('123456789')).toBe('123456789');
    expect(parseGa4PropertyId('properties/123456789')).toBe('123456789');
    expect(parseGa4PropertyId('  properties/987654321  ')).toBe('987654321');
  });

  it('rejects measurement ids and non-numeric strings', () => {
    expect(parseGa4PropertyId('G-ABCDEF1234')).toBeNull();
    expect(parseGa4PropertyId('')).toBeNull();
    expect(parseGa4PropertyId('abc')).toBeNull();
  });
});

describe('extractGa4MetricValue', () => {
  it('parses GA4 string metric values and treats missing rows as zero', () => {
    expect(extractGa4MetricValue({ rows: [{ metricValues: [{ value: '342' }] }] })).toBe(342);
    expect(extractGa4MetricValue({ rows: [] })).toBe(0);
    expect(extractGa4MetricValue({})).toBe(0);
  });
});
