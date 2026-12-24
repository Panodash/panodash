import type { AlignmentMode, BucketAgg, BucketInterval } from '@panodash/widget-sdk';
import type { Point } from './series';

export interface AlignedRow {
  t: number;
  values: Record<string, number>;
}

export const DEFAULT_BUCKET_ALIGNMENT: AlignmentMode = {
  kind: 'bucket',
  interval: 'day',
  agg: 'last',
  carryForward: true,
};

export const DEFAULT_CARRY_ALIGNMENT: AlignmentMode = {
  kind: 'carry-forward',
};

/** Compute the local calendar start timestamp for a bucket containing `t`. */
export function bucketStart(t: number, interval: BucketInterval): number {
  const d = new Date(t);
  if (interval === 'hour') {
    return new Date(d.getFullYear(), d.getMonth(), d.getDate(), d.getHours(), 0, 0, 0).getTime();
  }
  if (interval === 'day') {
    return new Date(d.getFullYear(), d.getMonth(), d.getDate(), 0, 0, 0, 0).getTime();
  }
  // ISO-style week starting Monday in local time.
  const day = d.getDay();
  const daysSinceMonday = (day + 6) % 7;
  return new Date(
    d.getFullYear(),
    d.getMonth(),
    d.getDate() - daysSinceMonday,
    0,
    0,
    0,
    0,
  ).getTime();
}

function aggregateBucket(values: number[], agg: BucketAgg): number {
  switch (agg) {
    case 'last':
      return values[values.length - 1];
    case 'sum':
      return values.reduce((a, b) => a + b, 0);
    case 'avg':
      return values.reduce((a, b) => a + b, 0) / values.length;
    case 'max':
      return Math.max(...values);
    case 'min':
      return Math.min(...values);
  }
}

function normalizeSeries(points: Point[]): Point[] {
  return [...points]
    .filter((p) => Number.isFinite(p.t) && Number.isFinite(p.value))
    .sort((a, b) => a.t - b.t);
}

/**
 * Align multiple named time series onto shared timestamps so cross-source
 * arithmetic (e.g. `a - b` from two accounts polling on different schedules)
 * produces a clean, deterministic time series.
 */
export function alignSeries(
  seriesMap: Record<string, Point[]>,
  mode: AlignmentMode = DEFAULT_CARRY_ALIGNMENT,
): AlignedRow[] {
  const keys = Object.keys(seriesMap);
  if (keys.length === 0) return [];

  const normalized: Record<string, Point[]> = {};
  for (const key of keys) {
    normalized[key] = normalizeSeries(seriesMap[key] ?? []);
    if (normalized[key].length === 0) return [];
  }

  if (mode.kind === 'bucket') {
    const bucketed: Record<string, Map<number, number>> = {};
    const allBuckets = new Set<number>();

    for (const key of keys) {
      const grouped = new Map<number, number[]>();
      for (const p of normalized[key]) {
        const b = bucketStart(p.t, mode.interval);
        let list = grouped.get(b);
        if (!list) {
          list = [];
          grouped.set(b, list);
        }
        list.push(p.value);
        allBuckets.add(b);
      }
      const reduced = new Map<number, number>();
      for (const [b, vals] of grouped.entries()) {
        reduced.set(b, aggregateBucket(vals, mode.agg));
      }
      bucketed[key] = reduced;
    }

    const sortedBuckets = [...allBuckets].sort((a, b) => a - b);
    const lastSeen: Record<string, number | undefined> = {};
    const rows: AlignedRow[] = [];

    for (const b of sortedBuckets) {
      const values: Record<string, number> = {};
      let complete = true;
      for (const key of keys) {
        const direct = bucketed[key].get(b);
        if (direct !== undefined) {
          lastSeen[key] = direct;
          values[key] = direct;
        } else if (mode.carryForward && lastSeen[key] !== undefined) {
          values[key] = lastSeen[key]!;
        } else {
          complete = false;
        }
      }
      if (complete) rows.push({ t: b, values });
    }
    return rows;
  }

  // Gather sorted unique timestamps across all input series.
  const tsSet = new Set<number>();
  for (const key of keys) {
    for (const p of normalized[key]) tsSet.add(p.t);
  }
  const timestamps = [...tsSet].sort((a, b) => a - b);

  if (mode.kind === 'carry-forward') {
    const maxGapMs = mode.maxGapMs ?? Infinity;
    const cursors: Record<string, number> = {};
    for (const key of keys) cursors[key] = -1;
    const rows: AlignedRow[] = [];

    for (const t of timestamps) {
      const values: Record<string, number> = {};
      let complete = true;
      for (const key of keys) {
        const pts = normalized[key];
        while (cursors[key] + 1 < pts.length && pts[cursors[key] + 1].t <= t) {
          cursors[key] += 1;
        }
        const idx = cursors[key];
        if (idx < 0 || t - pts[idx].t > maxGapMs) {
          complete = false;
        } else {
          values[key] = pts[idx].value;
        }
      }
      if (complete) rows.push({ t, values });
    }
    return rows;
  }

  // Linear interpolation mode.
  const maxGapMs = mode.maxGapMs ?? Infinity;
  const cursors: Record<string, number> = {};
  for (const key of keys) cursors[key] = -1;
  const rows: AlignedRow[] = [];

  for (const t of timestamps) {
    const values: Record<string, number> = {};
    let complete = true;
    for (const key of keys) {
      const pts = normalized[key];
      while (cursors[key] + 1 < pts.length && pts[cursors[key] + 1].t <= t) {
        cursors[key] += 1;
      }
      const idx = cursors[key];
      if (idx < 0) {
        complete = false;
        continue;
      }
      const prev = pts[idx];
      if (prev.t === t) {
        values[key] = prev.value;
        continue;
      }
      const next = pts[idx + 1];
      if (!next || next.t - prev.t > maxGapMs || next.t === prev.t) {
        complete = false;
        continue;
      }
      const ratio = (t - prev.t) / (next.t - prev.t);
      values[key] = prev.value + (next.value - prev.value) * ratio;
    }
    if (complete) rows.push({ t, values });
  }
  return rows;
}
