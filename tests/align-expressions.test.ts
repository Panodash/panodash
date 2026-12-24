import { describe, expect, it } from 'vitest';
import { alignSeries } from '@panodash/core/align';
import {
  evaluateDerivedSeries,
  evaluateScalar,
  parseDurationMs,
  parseExpression,
  validateExpression,
} from '@panodash/core/expressions';

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

describe('multi-source time-series alignment', () => {
  const base = Date.UTC(2026, 4, 1, 12, 0, 0); // May 1, 2026

  it('aligns staggered timestamps across two accounts with carry-forward', () => {
    // Work GitHub polls on the hour; Personal GitHub polls at :15 past.
    const rows = alignSeries(
      {
        a: [
          { t: base, value: 100 },
          { t: base + HOUR, value: 108 },
          { t: base + 2 * HOUR, value: 115 },
        ],
        b: [
          { t: base + 15 * 60_000, value: 40 },
          { t: base + HOUR + 15 * 60_000, value: 43 },
        ],
      },
      { kind: 'carry-forward' },
    );

    expect(rows).toEqual([
      { t: base + 15 * 60_000, values: { a: 100, b: 40 } },
      { t: base + HOUR, values: { a: 108, b: 40 } },
      { t: base + HOUR + 15 * 60_000, values: { a: 108, b: 43 } },
      { t: base + 2 * HOUR, values: { a: 115, b: 43 } },
    ]);
  });

  it('respects maxGapMs in carry-forward mode', () => {
    const rows = alignSeries(
      {
        a: [
          { t: base, value: 10 },
          { t: base + 10 * HOUR, value: 20 },
        ],
        b: [{ t: base + HOUR, value: 5 }],
      },
      { kind: 'carry-forward', maxGapMs: 2 * HOUR },
    );
    expect(rows).toEqual([{ t: base + HOUR, values: { a: 10, b: 5 } }]);
  });

  it('aligns daily buckets with carryForward for slowly changing counters', () => {
    const d1 = new Date(2026, 4, 1, 9, 0).getTime();
    const d2 = new Date(2026, 4, 2, 10, 0).getTime();
    const d3 = new Date(2026, 4, 3, 14, 0).getTime();

    const rows = alignSeries(
      {
        a: [
          { t: d1, value: 10 },
          { t: d2, value: 15 },
          { t: d3, value: 22 },
        ],
        b: [
          { t: d1 + HOUR, value: 4 },
          // Day 2 omitted for b — carryForward preserves 4
          { t: d3 + HOUR, value: 9 },
        ],
      },
      { kind: 'bucket', interval: 'day', agg: 'last', carryForward: true },
    );

    expect(rows.map((r) => r.values)).toEqual([
      { a: 10, b: 4 },
      { a: 15, b: 4 },
      { a: 22, b: 9 },
    ]);
  });

  it('supports linear interpolation between adjacent samples', () => {
    const rows = alignSeries(
      {
        a: [
          { t: 0, value: 0 },
          { t: 100, value: 100 },
        ],
        b: [
          { t: 50, value: 20 },
        ],
      },
      { kind: 'interpolate' },
    );
    expect(rows).toEqual([{ t: 50, values: { a: 50, b: 20 } }]);
  });
});

describe('CSP-safe expression parser and derived series evaluator', () => {
  it('parses operator precedence, unary negation, parentheses, and function calls', () => {
    expect(evaluateScalar('a + b * 2', { a: 5, b: 3 })).toBe(11);
    expect(evaluateScalar('(a + b) * 2', { a: 5, b: 3 })).toBe(16);
    expect(evaluateScalar('-a + b', { a: 5, b: 12 })).toBe(7);
    expect(evaluateScalar('sum(a, b, c) / 3', { a: 3, b: 6, c: 9 })).toBe(6);
    expect(evaluateScalar('pctDiff(a, b)', { a: 120, b: 100 })).toBeCloseTo(20, 6);
    expect(evaluateScalar('round(a / b, 2)', { a: 10, b: 3 })).toBe(3.33);
    expect(evaluateScalar('clamp(a - b, 0, 10)', { a: 5, b: 20 })).toBe(0);
  });

  it('guards against division by zero without throwing or producing NaN', () => {
    expect(evaluateScalar('a / b', { a: 10, b: 0 })).toBeUndefined();
    expect(evaluateScalar('pctDiff(a, b)', { a: 10, b: 0 })).toBeUndefined();
  });

  it('validates aliases, function names, and window durations cleanly', () => {
    expect(validateExpression('a - b', ['a', 'b'])).toEqual({ valid: true, aliases: ['a', 'b'] });
    expect(validateExpression("rollingAvg(a - b, '7d')", ['a', 'b']).valid).toBe(true);
    expect(validateExpression('a - c', ['a', 'b']).valid).toBe(false);
    expect(validateExpression('eval(a)', ['a']).valid).toBe(false);
    expect(validateExpression("delta(a, 'bad')", ['a']).valid).toBe(false);
    expect(() => parseExpression('a + ')).toThrow();
    expect(parseDurationMs('24h')).toBe(DAY);
    expect(parseDurationMs('7d')).toBe(7 * DAY);
  });

  it('computes retroactive difference between two staggered sources over time', () => {
    const start = new Date(2026, 4, 1, 9, 0).getTime();
    const derived = evaluateDerivedSeries(
      {
        id: 'diff-1',
        label: 'Work minus Personal',
        expression: 'a - b',
        alignment: { kind: 'bucket', interval: 'day', agg: 'last', carryForward: true },
      },
      {
        a: [
          { t: start, value: 100 },
          { t: start + DAY, value: 112 },
          { t: start + 2 * DAY, value: 130 },
        ],
        b: [
          { t: start + 3 * HOUR, value: 40 },
          { t: start + DAY + 2 * HOUR, value: 42 },
          { t: start + 2 * DAY + 5 * HOUR, value: 50 },
        ],
      },
    );

    expect(derived.map((s) => s.value)).toEqual([60, 70, 80]);
    expect(derived.every((s) => s.seriesKey === 'diff-1')).toBe(true);
  });

  it('composes rollingAvg and index100 over cross-source expressions', () => {
    const start = new Date(2026, 4, 1, 9, 0).getTime();
    const raw = {
      a: [
        { t: start, value: 100 },
        { t: start + DAY, value: 110 },
        { t: start + 2 * DAY, value: 120 },
      ],
      b: [
        { t: start, value: 50 },
        { t: start + DAY, value: 50 },
        { t: start + 2 * DAY, value: 50 },
      ],
    };

    const smoothedSpread = evaluateDerivedSeries(
      {
        id: 'smooth',
        label: 'Smoothed diff',
        expression: "rollingAvg(a - b, '7d')",
        alignment: { kind: 'bucket', interval: 'day', agg: 'last', carryForward: true },
      },
      raw,
    );
    // Differences are 50, 60, 70 -> cumulative 7d rolling averages: 50, 55, 60
    expect(smoothedSpread.map((s) => s.value)).toEqual([50, 55, 60]);

    const indexed = evaluateDerivedSeries(
      {
        id: 'idx',
        label: 'Indexed spread',
        expression: 'index100(a) - index100(b)',
        alignment: { kind: 'bucket', interval: 'day', agg: 'last', carryForward: true },
      },
      raw,
    );
    // index100(a) = [100, 110, 120], index100(b) = [100, 100, 100] -> [0, 10, 20]
    expect(indexed.map((s) => s.value)).toEqual([0, 10, 20]);
  });
});
