import { beforeAll, describe, expect, it } from 'vitest';
import type { ConnectionInstance, DataStream, StreamSnapshot, WidgetInstance } from '@panodash/widget-sdk';
import { allConnectors } from '@panodash/widget-sdk/registry';
import { registerBuiltins } from '@panodash/connectors';
import { maskSecret } from '@panodash/core/connections';
import {
  buildConnectionViews,
  buildConnectorCatalog,
  buildStreamViews,
  countDataSourceIssues,
  findOrphanCredentials,
} from '@panodash/core/dataSources';

describe('maskSecret', () => {
  it('masks short secrets entirely and preserves only the last 4 characters of long secrets', () => {
    expect(maskSecret('short')).toBe('••••');
    expect(maskSecret('12345678')).toBe('••••');
    expect(maskSecret('github_pat_11ABCDEF4f21')).toBe('••••4f21');
  });
});

describe('v2 data sources catalog and view models', () => {
  beforeAll(() => registerBuiltins());

  it('groups all 8 Google connectors under one visual Google group while keeping distinct per-service connectors', () => {
    const catalog = buildConnectorCatalog(allConnectors());
    const googleEntries = catalog.filter(
      (entry) => entry.kind === 'group' && entry.group.id === 'google',
    );
    expect(googleEntries).toHaveLength(1);
    const googleGroup = googleEntries[0];
    if (googleGroup.kind !== 'group') throw new Error('expected group');
    expect(googleGroup.connectors.map((c) => c.id).sort()).toEqual([
      'gmail',
      'google-ads',
      'google-analytics',
      'google-calendar',
      'google-play',
      'google-search-console',
      'google-sheets',
      'youtube',
    ]);
    // Search narrows inside the Google group without losing grouping
    const search = buildConnectorCatalog(allConnectors(), { query: 'calendar' });
    expect(search).toHaveLength(1);
    expect(search[0].kind).toBe('group');
    if (search[0].kind === 'group') {
      expect(search[0].connectors.map((c) => c.id)).toEqual(['google-calendar']);
    }
  });

  it('builds multi-account connection views, tracks stream/widget usage, and surfaces orphan vault credentials', () => {
    const connectors = allConnectors();
    const connections: ConnectionInstance[] = [
      { id: 'conn-gh-work', connectorId: 'github', name: 'GitHub — Work', config: {}, createdAt: 1 },
      { id: 'conn-gh-personal', connectorId: 'github', name: 'GitHub — Personal', config: {}, createdAt: 2 },
      { id: 'conn-whoop', connectorId: 'whoop', name: 'My WHOOP', config: { connector: 'bridge' }, createdAt: 3 },
      { id: 'conn-gmail', connectorId: 'gmail', name: 'Work Gmail', config: { connector: 'bridge' }, createdAt: 4 },
    ];
    const streams: DataStream[] = [
      {
        id: 'str-work-stars',
        connectorId: 'github',
        streamType: 'repo-stars',
        connectionId: 'conn-gh-work',
        name: 'Work stars',
        config: { repository: 'acme/app' },
        pollMinutes: 60,
        createdAt: 10,
      },
      {
        id: 'str-personal-stars',
        connectorId: 'github',
        streamType: 'repo-stars',
        connectionId: 'conn-gh-personal',
        name: 'Personal stars',
        config: { repository: 'me/app' },
        pollMinutes: 60,
        createdAt: 11,
      },
    ];
    const widgets: WidgetInstance[] = [
      {
        id: 'w-spread',
        widgetType: 'stat',
        title: 'Star Spread',
        size: { w: 1, h: 1 },
        options: {},
        bindings: {
          series: [
            { alias: 'a', streamId: 'str-work-stars' },
            { alias: 'b', streamId: 'str-personal-stars' },
          ],
          derived: [
            {
              id: 'd1',
              label: 'Lead',
              expression: 'a - b',
              alignment: { kind: 'carry-forward' },
            },
          ],
        },
      },
    ];
    const snapshots = new Map<string, StreamSnapshot>([
      ['str-work-stars', { streamId: 'str-work-stars', fetchedAt: 1000, metric: { value: 200 } }],
      ['str-personal-stars', { streamId: 'str-personal-stars', fetchedAt: 1000, error: 'HTTP 401', errorCode: 'auth' }],
    ]);
    const vault = {
      secrets: [
        { connectionId: 'conn-gh-work', updatedAt: 500, hint: '••••1111' },
        { connectionId: 'conn-deleted', updatedAt: 400, hint: '••••9999' },
      ],
      oauthConnectionIds: [],
      bridgeConnections: [
        { connectionId: 'conn-whoop', url: 'https://bridge.example.com', provider: 'whoop' },
      ],
    };

    const connViews = buildConnectionViews(connectors, connections, streams, snapshots, vault);
    const byId = new Map(connViews.map((v) => [v.connection.id, v]));

    expect(byId.get('conn-gh-work')?.authStatus).toBe('connected');
    expect(byId.get('conn-gh-work')?.hint).toBe('••••1111');
    expect(byId.get('conn-gh-personal')?.authStatus).toBe('keyless'); // GitHub token is optional
    expect(byId.get('conn-gh-personal')?.errorCount).toBe(1);
    expect(byId.get('conn-whoop')?.authStatus).toBe('connected');
    expect(byId.get('conn-whoop')?.bridgeUrl).toBe('https://bridge.example.com');
    expect(byId.get('conn-gmail')?.authStatus).toBe('not-connected');

    const streamViews = buildStreamViews(
      connectors,
      [],
      connections,
      streams,
      widgets,
      snapshots,
      new Map([['str-work-stars', 12]]),
    );
    // Auth-errored stream surfaces first
    expect(streamViews[0].stream.id).toBe('str-personal-stars');
    expect(streamViews[0].status).toBe('auth');
    expect(streamViews[1].sampleCount).toBe(12);
    expect(streamViews[1].usedByWidgets).toEqual([{ widgetId: 'w-spread', title: 'Star Spread' }]);

    const orphans = findOrphanCredentials(connections, vault);
    expect(orphans).toEqual([
      { connectionId: 'conn-deleted', kinds: ['secret'], hint: '••••9999', updatedAt: 400 },
    ]);

    // 1 unconnected Gmail connection + 1 auth-errored stream = 2 issues
    expect(countDataSourceIssues(connViews, streamViews)).toBe(2);
  });
});
