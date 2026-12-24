import { beforeAll, describe, expect, it } from 'vitest';
import { registerBuiltins } from '@panodash/connectors';
import { registerBuiltinWidgets } from '@panodash/ui/widgets';
import {
  materializeSnippet,
  parseWidgetSnippet,
  sanitizeFieldsConfig,
  widgetToSnippet,
} from '@panodash/core/share';
import { getStreamDefinition } from '@panodash/widget-sdk/registry';
import type { DataStream, WidgetInstance } from '@panodash/widget-sdk';

beforeAll(() => {
  registerBuiltins();
  registerBuiltinWidgets();
});

function restStream(overrides: Partial<DataStream> = {}): DataStream {
  return {
    id: 'str-rest-1',
    connectorId: 'rest-api',
    streamType: 'json-metric',
    connectionId: 'conn-private-secret',
    name: 'GitHub stars',
    pollMinutes: 60,
    createdAt: 1,
    config: {
      url: 'https://api.github.com/repos/x/y',
      valuePath: 'stargazers_count',
      method: 'GET',
      headers: 'Authorization: Bearer SUPER_SECRET_TOKEN',
      body: '',
      unit: '',
      decimals: 0,
      direction: 'up-good',
    },
    ...overrides,
  };
}

function statWidget(streamId: string): WidgetInstance {
  return {
    id: 'w-1',
    widgetType: 'stat',
    title: 'GitHub stars',
    size: { w: 2, h: 1 },
    options: {},
    goal: { value: 2000, direction: 'at-least' },
    bindings: {
      series: [{ alias: 'a', streamId }],
    },
  };
}

describe('widgetToSnippet (v2)', () => {
  it('exports v2 widget metadata, stream blueprints, and strips sensitive fields & connection IDs', () => {
    const stream = restStream();
    const snippet = widgetToSnippet(statWidget(stream.id), [stream]);

    expect(snippet.app).toBe('panodash');
    expect(snippet.kind).toBe('widget');
    expect(snippet.version).toBe(2);
    expect(snippet.widget.widgetType).toBe('stat');
    expect(snippet.widget.title).toBe('GitHub stars');
    expect(snippet.widget.size).toEqual({ w: 2, h: 1 });
    expect(snippet.widget.goal).toEqual({ value: 2000, direction: 'at-least' });

    expect(snippet.streamBlueprints).toHaveLength(1);
    expect(snippet.streamBlueprints[0].ref).toBe('s1');
    expect(snippet.streamBlueprints[0].config.url).toBe('https://api.github.com/repos/x/y');
    expect(snippet.streamBlueprints[0].config.headers).toBeFalsy();
    expect(snippet.widget.bindings.series?.[0].streamId).toBe('s1');

    const serialized = JSON.stringify(snippet);
    expect(serialized).not.toContain('SUPER_SECRET_TOKEN');
    expect(serialized).not.toContain('conn-private-secret');
  });

  it('exports multi-source cross-account comparison charts with derived formulas intact', () => {
    const workStars: DataStream = {
      id: 'str-work',
      connectorId: 'github',
      streamType: 'repo-stars',
      connectionId: 'conn-gh-work',
      name: 'Work repo stars',
      pollMinutes: 60,
      createdAt: 1,
      config: { repo: 'acme/platform' },
    };
    const personalStars: DataStream = {
      id: 'str-personal',
      connectorId: 'github',
      streamType: 'repo-stars',
      connectionId: 'conn-gh-personal',
      name: 'OSS repo stars',
      pollMinutes: 60,
      createdAt: 1,
      config: { repo: 'me/tool' },
    };
    const chart: WidgetInstance = {
      id: 'w-diff',
      widgetType: 'chart',
      title: 'Work vs OSS spread',
      size: { w: 2, h: 2 },
      options: { rangeDays: 30, normalize: false },
      bindings: {
        series: [
          { alias: 'a', streamId: workStars.id },
          { alias: 'b', streamId: personalStars.id },
        ],
        derived: [
          {
            id: 'd1',
            label: 'Spread',
            expression: 'a - b',
            alignment: { kind: 'bucket', interval: 'day', agg: 'last', carryForward: true },
          },
        ],
      },
    };

    const snippet = widgetToSnippet(chart, [workStars, personalStars]);
    expect(snippet.streamBlueprints).toHaveLength(2);
    expect(snippet.widget.bindings.series?.map((s) => s.streamId)).toEqual(['s1', 's2']);
    expect(snippet.widget.bindings.derived?.[0].expression).toBe('a - b');
    expect(JSON.stringify(snippet)).not.toContain('conn-gh-work');
    expect(JSON.stringify(snippet)).not.toContain('conn-gh-personal');
  });
});

describe('parseWidgetSnippet & materializeSnippet (v2)', () => {
  it('round-trips a multi-source snippet and maps blueprints to existing or new streams', () => {
    const sA = restStream({ id: 'str-a', name: 'Source A' });
    const sB = restStream({ id: 'str-b', name: 'Source B' });
    const widget: WidgetInstance = {
      id: 'w-orig',
      widgetType: 'chart',
      title: 'A minus B',
      size: { w: 2, h: 2 },
      options: { rangeDays: 90, normalize: true },
      bindings: {
        series: [
          { alias: 'a', streamId: sA.id },
          { alias: 'b', streamId: sB.id },
        ],
        derived: [
          {
            id: 'd1',
            label: 'Diff',
            expression: 'a - b',
            alignment: { kind: 'carry-forward' },
          },
        ],
      },
    };

    const parsed = parseWidgetSnippet(JSON.stringify(widgetToSnippet(widget, [sA, sB])));
    expect(parsed.widgetDef.type).toBe('chart');
    expect(parsed.streamBlueprints).toHaveLength(2);

    const { newStreams, widget: materialized } = materializeSnippet(parsed, {
      s1: { mode: 'existing', streamId: 'my-existing-stream' },
      s2: { mode: 'create', connectionId: 'my-conn-2', name: 'Imported Source B' },
    });

    expect(materialized.id).not.toBe(widget.id);
    expect(newStreams).toHaveLength(1);
    expect(newStreams[0].connectionId).toBe('my-conn-2');
    expect(newStreams[0].name).toBe('Imported Source B');
    expect(materialized.bindings.series?.[0].streamId).toBe('my-existing-stream');
    expect(materialized.bindings.series?.[1].streamId).toBe(newStreams[0].id);
    expect(materialized.bindings.derived?.[0].expression).toBe('a - b');
    expect(materialized.options.normalize).toBe(true);
  });

  it('strips smuggled secrets and unknown keys from pasted snippets', () => {
    const text = JSON.stringify({
      app: 'panodash',
      kind: 'widget',
      version: 2,
      widget: {
        widgetType: 'stat',
        size: { w: 99, h: -4 },
        goal: { value: 'nan', direction: 'sideways' },
        options: {},
        bindings: { series: [{ alias: 'a', streamId: 's1' }] },
      },
      streamBlueprints: [
        {
          ref: 's1',
          connectorId: 'rest-api',
          streamType: 'json-metric',
          name: 'API',
          config: {
            url: 'https://example.com/api',
            headers: 'Authorization: Bearer planted',
            injected: 'nope',
          },
          pollMinutes: 30,
        },
      ],
    });

    const parsed = parseWidgetSnippet(text);
    expect(parsed.widget.size).toEqual({ w: 4, h: 1 });
    expect(parsed.widget.goal).toBeUndefined();
    expect(parsed.streamBlueprints[0].config.headers).toBeFalsy();
    expect('injected' in parsed.streamBlueprints[0].config).toBe(false);
  });

  it('rejects non-JSON, non-v2 snippets, unknown widgets, and unknown streams', () => {
    expect(() => parseWidgetSnippet('not json')).toThrow(/JSON/);
    expect(() => parseWidgetSnippet('{"app":"panodash","kind":"widget","version":1}')).toThrow(
      /v2 widget snippet/,
    );
    expect(() =>
      parseWidgetSnippet(
        JSON.stringify({
          app: 'panodash',
          kind: 'widget',
          version: 2,
          widget: { widgetType: 'from-the-future', size: { w: 1, h: 1 }, options: {}, bindings: {} },
          streamBlueprints: [],
        }),
      ),
    ).toThrow(/from-the-future/);
    expect(() =>
      parseWidgetSnippet(
        JSON.stringify({
          app: 'panodash',
          kind: 'widget',
          version: 2,
          widget: { widgetType: 'stat', size: { w: 1, h: 1 }, options: {}, bindings: {} },
          streamBlueprints: [
            { ref: 's1', connectorId: 'mystery', streamType: 'foo', name: 'x', config: {}, pollMinutes: 15 },
          ],
        }),
      ),
    ).toThrow(/mystery\/foo/);
  });

  it('coerces field values to their declared shapes in sanitizeFieldsConfig', () => {
    const def = getStreamDefinition('rest-api', 'json-metric')!;
    const config = sanitizeFieldsConfig(def.configFields, def.defaultConfig, {
      decimals: '2',
      direction: 'bogus-option',
      url: 12345,
      headers: 'Secret: should-strip',
    });
    expect(config.decimals).toBe(2);
    expect(config.direction).toBe('up-good');
    expect(config.url).toBe('12345');
    expect(config.headers).toBeFalsy();
  });
});
