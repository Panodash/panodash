import { describe, expect, it } from 'vitest';
import type { DashboardSettings, Sample, StreamSnapshot, WidgetInstance } from '@panodash/widget-sdk';
import {
  aggregateProgressSnapshots,
  aggregateStatusSnapshots,
  mergeFeedSnapshots,
} from '@panodash/core/aggregate';
import { resolveWidgetData } from '@panodash/core/query';
import { DEFAULT_BRAND_COLORS } from '@panodash/core/theme';

const DAY = 24 * 60 * 60 * 1000;

describe('multi-source aggregators and widget query resolver', () => {
  it('merges feed items from multiple connections/providers, tags sources, and sorts by urgency', () => {
    const merged = mergeFeedSnapshots(
      [
        {
          stream: {
            id: 'str-gh',
            connectorId: 'github',
            streamType: 'review-queue',
            connectionId: 'conn-gh-work',
            name: 'Review queue',
            config: {},
            pollMinutes: 15,
            createdAt: 0,
          },
          connectionName: 'GitHub Work',
          snapshot: {
            streamId: 'str-gh',
            fetchedAt: 1000,
            metric: { value: 2 },
            feed: [
              { id: '1', title: 'Fix billing race', url: 'https://gh/1', tone: 'danger', timestamp: 100 },
              { id: '2', title: 'Update docs', url: 'https://gh/2', tone: 'neutral', timestamp: 300 },
            ],
          },
        },
        {
          stream: {
            id: 'str-lin',
            connectorId: 'linear',
            streamType: 'assigned-issues',
            connectionId: 'conn-lin',
            name: 'My issues',
            config: {},
            pollMinutes: 15,
            createdAt: 0,
          },
          connectionName: 'Linear',
          snapshot: {
            streamId: 'str-lin',
            fetchedAt: 1000,
            metric: { value: 1 },
            feed: [
              { id: '9', title: 'Ship v2 auth', url: 'https://lin/9', tone: 'warning', timestamp: 200 },
            ],
          },
        },
      ],
      { sort: 'urgency', maxItems: 10 },
    );

    expect(merged.totalCount).toBe(3);
    expect(merged.items.map((i) => i.title)).toEqual([
      'Fix billing race',
      'Ship v2 auth',
      'Update docs',
    ]);
    expect(merged.items[0].sourceName).toBe('GitHub Work · Review queue');
    expect(merged.items[1].sourceName).toBe('Linear · My issues');
  });

  it('aggregates multi-repo status and progress boards', () => {
    const status = aggregateStatusSnapshots([
      {
        stream: { id: 's1', connectorId: 'github', streamType: 'branch-health', name: 'api main', config: {}, pollMinutes: 10, createdAt: 0 },
        snapshot: { streamId: 's1', fetchedAt: 100, status: { state: 'good', label: 'Passing' } },
      },
      {
        stream: { id: 's2', connectorId: 'gitlab', streamType: 'branch-health', name: 'web main', config: {}, pollMinutes: 10, createdAt: 0 },
        snapshot: { streamId: 's2', fetchedAt: 100, status: { state: 'danger', label: 'Failing' } },
      },
    ]);
    expect(status.overall).toBe('danger');
    expect(status.items[0].stream.id).toBe('s2');

    const progress = aggregateProgressSnapshots([
      {
        stream: { id: 'p1', connectorId: 'github', streamType: 'milestone', name: 'v1.0', config: {}, pollMinutes: 30, createdAt: 0 },
        snapshot: { streamId: 'p1', fetchedAt: 100, progress: { completed: 8, total: 10, percent: 80, label: 'v1.0', tone: 'neutral' } },
      },
      {
        stream: { id: 'p2', connectorId: 'gitlab', streamType: 'milestone', name: 'Q4 Launch', config: {}, pollMinutes: 30, createdAt: 0 },
        snapshot: { streamId: 'p2', fetchedAt: 100, progress: { completed: 3, total: 10, percent: 30, label: 'Q4 Launch', tone: 'danger' } },
      },
    ]);
    expect(progress.map((p) => p.stream.id)).toEqual(['p2', 'p1']);
  });

  it('resolves a cross-account multi-source diff widget retroactively from stream history', async () => {
    const start = new Date(2026, 4, 1, 10, 0).getTime();
    const settings: DashboardSettings = {
      version: 2,
      theme: 'system',
      colors: DEFAULT_BRAND_COLORS,
      connections: [
        { id: 'conn-gh-work', connectorId: 'github', name: 'Work GitHub', config: {}, createdAt: 0 },
        { id: 'conn-gh-personal', connectorId: 'github', name: 'Personal GitHub', config: {}, createdAt: 0 },
      ],
      streams: [
        {
          id: 'str-work-stars',
          connectorId: 'github',
          streamType: 'repo-stars',
          connectionId: 'conn-gh-work',
          name: 'Work repo stars',
          config: { repository: 'acme/app' },
          pollMinutes: 60,
          createdAt: 0,
        },
        {
          id: 'str-personal-stars',
          connectorId: 'github',
          streamType: 'repo-stars',
          connectionId: 'conn-gh-personal',
          name: 'Side project stars',
          config: { repository: 'me/tool' },
          pollMinutes: 60,
          createdAt: 0,
        },
      ],
      widgets: [],
    };

    const widget: WidgetInstance = {
      id: 'w-diff',
      widgetType: 'chart',
      title: 'Work vs Personal Stars',
      size: { w: 2, h: 2 },
      options: {},
      bindings: {
        series: [
          { alias: 'a', streamId: 'str-work-stars' },
          { alias: 'b', streamId: 'str-personal-stars' },
        ],
        derived: [
          {
            id: 'd-spread',
            label: 'Star lead (Work − Personal)',
            expression: 'a - b',
            alignment: { kind: 'bucket', interval: 'day', agg: 'last', carryForward: true },
          },
        ],
      },
    };

    const sampleStore: Record<string, Sample[]> = {
      'str-work-stars': [
        { seriesKey: 'str-work-stars', t: start, value: 200 },
        { seriesKey: 'str-work-stars', t: start + DAY, value: 225 },
      ],
      'str-personal-stars': [
        { seriesKey: 'str-personal-stars', t: start + 1000, value: 80 },
        { seriesKey: 'str-personal-stars', t: start + DAY + 1000, value: 90 },
      ],
    };

    const snapshots: Record<string, StreamSnapshot> = {
      'str-work-stars': { streamId: 'str-work-stars', fetchedAt: start + 2 * DAY, metric: { value: 250 } },
      'str-personal-stars': { streamId: 'str-personal-stars', fetchedAt: start + 2 * DAY, metric: { value: 100 } },
    };

    const resolved = await resolveWidgetData(widget, settings, {
      now: start + 3 * DAY,
      loaders: {
        loadSnapshot: async (id) => snapshots[id],
        loadSamples: async (key) => sampleStore[key] ?? [],
      },
    });

    expect(resolved.series).toHaveLength(3);
    expect(resolved.series[0].connectionName).toBe('Work GitHub');
    expect(resolved.series[1].connectionName).toBe('Personal GitHub');
    const diff = resolved.series[2];
    expect(diff.derived).toBe(true);
    expect(diff.value).toBe(150);
    expect(diff.samples.map((s) => s.value)).toEqual([120, 135, 150]);
  });
});
