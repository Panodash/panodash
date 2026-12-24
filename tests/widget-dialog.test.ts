import { beforeAll, describe, expect, it } from 'vitest';
import type { DataStream, WidgetDefinition } from '@panodash/widget-sdk';
import { registerBuiltins } from '@panodash/connectors';
import { registerBuiltinWidgets } from '@panodash/ui/widgets';
import {
  buildWidgetTemplates,
  filterWidgetDefinitions,
} from '@panodash/ui/WidgetDialog';

beforeAll(() => {
  registerBuiltins();
  registerBuiltinWidgets();
});

function widgetDef(
  type: string,
  name: string,
  description: string,
  acceptedFacets: WidgetDefinition['acceptedFacets'],
): WidgetDefinition {
  return {
    type,
    name,
    description,
    icon: '',
    acceptedFacets,
    supportsMultiple: true,
    defaultSize: { w: 1, h: 1 },
    defaultOptions: {},
    defaultTitle: () => name,
    component: () => null,
  };
}

const sampleWidgets = [
  widgetDef('chart', 'Trend chart', 'Plot 1–6 metrics and formulas over time.', ['metric']),
  widgetDef('feed', 'Feed / Queue', 'Unified list merging PRs, tasks, or RSS feeds.', ['feed']),
  widgetDef('clock', 'Clock & greeting', 'Local time and date.', []),
];

describe('filterWidgetDefinitions', () => {
  it('returns all widgets when query is empty', () => {
    expect(filterWidgetDefinitions(sampleWidgets, '')).toEqual(sampleWidgets);
  });

  it('matches names, descriptions, widget types, and facets case-insensitively', () => {
    expect(filterWidgetDefinitions(sampleWidgets, 'CHART')).toEqual([sampleWidgets[0]]);
    expect(filterWidgetDefinitions(sampleWidgets, 'formulas')).toEqual([sampleWidgets[0]]);
    expect(filterWidgetDefinitions(sampleWidgets, 'feed')).toEqual([sampleWidgets[1]]);
    expect(filterWidgetDefinitions(sampleWidgets, 'greeting time')).toEqual([sampleWidgets[2]]);
  });

  it('requires every whitespace-separated term to match', () => {
    expect(filterWidgetDefinitions(sampleWidgets, 'chart formulas')).toEqual([sampleWidgets[0]]);
    expect(filterWidgetDefinitions(sampleWidgets, 'chart rss')).toEqual([]);
  });
});

describe('buildWidgetTemplates', () => {
  it('returns empty list when no streams exist', () => {
    expect(buildWidgetTemplates([], [])).toEqual([]);
  });

  it('synthesizes A - B diff templates and scorecard when two or more metric streams exist', () => {
    const streams: DataStream[] = [
      {
        id: 'str-a',
        connectorId: 'github',
        streamType: 'repo-stars',
        name: 'Work stars',
        config: { repo: 'acme/a' },
        pollMinutes: 60,
        createdAt: 1,
      },
      {
        id: 'str-b',
        connectorId: 'github',
        streamType: 'repo-stars',
        name: 'Personal stars',
        config: { repo: 'me/b' },
        pollMinutes: 60,
        createdAt: 2,
      },
    ];

    const templates = buildWidgetTemplates([], streams);
    const diffChart = templates.find((t) => t.id === 'compare-diff-chart');
    const diffStat = templates.find((t) => t.id === 'compare-diff-stat');
    const scorecard = templates.find((t) => t.id === 'metric-scorecard');

    expect(diffChart).toBeDefined();
    expect(diffChart?.bindings.derived?.[0].expression).toBe('a - b');
    expect(diffChart?.bindings.series?.map((s) => s.streamId)).toEqual(['str-a', 'str-b']);
    expect(diffStat?.widgetType).toBe('stat');
    expect(scorecard?.widgetType).toBe('scorecard');
  });

  it('synthesizes unified feed and multi-repo status templates from matching streams', () => {
    const streams: DataStream[] = [
      {
        id: 'str-feed-1',
        connectorId: 'rss',
        streamType: 'feed',
        name: 'Tech news',
        config: { url: 'https://example.com/rss' },
        pollMinutes: 30,
        createdAt: 1,
      },
      {
        id: 'str-feed-2',
        connectorId: 'linear',
        streamType: 'assigned-issues',
        name: 'Linear tasks',
        config: {},
        pollMinutes: 15,
        createdAt: 2,
      },
      {
        id: 'str-ci-1',
        connectorId: 'github',
        streamType: 'branch-health',
        name: 'Repo A CI',
        config: { repo: 'a/b' },
        pollMinutes: 15,
        createdAt: 3,
      },
      {
        id: 'str-ci-2',
        connectorId: 'gitlab',
        streamType: 'branch-health',
        name: 'Repo B CI',
        config: { project: 'g/p' },
        pollMinutes: 15,
        createdAt: 4,
      },
    ];

    const templates = buildWidgetTemplates([], streams);
    expect(templates.some((t) => t.id === 'unified-feed')).toBe(true);
    expect(templates.some((t) => t.id === 'multi-status-board')).toBe(true);
  });
});
