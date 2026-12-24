import type {
  ConnectionInstance,
  ConnectorCategory,
  ConnectorDefinition,
  ConnectorGroup,
  DataStream,
  StreamDefinition,
  StreamSnapshot,
  WidgetDefinition,
  WidgetInstance,
} from '@panodash/widget-sdk';
import type { VaultInventory } from './vault';
import { widgetReferencedStreamIds } from './storage';

/**
 * Pure, DOM-free view-model builders for the Data sources hub (Connections +
 * Streams) and the grouped connector catalog. Every rule — auth status,
 * dependent streams/widgets, orphan credentials, header error count, and
 * visual grouping of Google connectors — stays unit-testable and UI-agnostic.
 */

export type ConnectionAuthStatus = 'connected' | 'not-connected' | 'keyless' | 'orphaned';

export interface ConnectionView {
  connection: ConnectionInstance;
  connector?: ConnectorDefinition;
  authStatus: ConnectionAuthStatus;
  authMethodLabel: string;
  /** Masked tail for secret-based connections (never the secret itself). */
  hint?: string;
  updatedAt?: number;
  bridgeUrl?: string;
  bridgeProvider?: string;
  streams: DataStream[];
  errorCount: number;
}

export type StreamHealthStatus = 'ok' | 'paused' | 'auth' | 'permission' | 'error' | 'pending';

export interface StreamView {
  stream: DataStream;
  connector?: ConnectorDefinition;
  streamDef?: StreamDefinition;
  connection?: ConnectionInstance;
  snapshot?: StreamSnapshot;
  sampleCount: number;
  usedByWidgets: { widgetId: string; title: string }[];
  status: StreamHealthStatus;
}

export interface OrphanCredential {
  connectionId: string;
  kinds: ('secret' | 'oauth' | 'bridge')[];
  hint?: string;
  updatedAt?: number;
  bridgeUrl?: string;
  bridgeProvider?: string;
}

/** One entry in the "+ Connect a service" catalog: either a standalone
 *  connector or a visual group (e.g. "Google" containing the 8 Google services). */
export type CatalogEntry =
  | { kind: 'connector'; category: ConnectorCategory; connector: ConnectorDefinition }
  | {
      kind: 'group';
      category: ConnectorCategory;
      group: ConnectorGroup;
      connectors: ConnectorDefinition[];
    };

export function widgetDisplayTitle(
  widget: WidgetInstance,
  widgetDef: WidgetDefinition | undefined,
  streams: DataStream[],
): string {
  return widget.title?.trim() || widgetDef?.defaultTitle(widget, streams) || widget.widgetType;
}

export function streamDisplayName(
  stream: DataStream,
  streamDef: StreamDefinition | undefined,
  connection?: ConnectionInstance,
): string {
  return stream.name.trim() || streamDef?.defaultName(stream.config, connection) || stream.streamType;
}

/** Build the grouped connector catalog: connectors sharing `group.id` (such as
 *  all 8 Google services) appear visually together under one group entry while
 *  still instantiating distinct least-privilege per-service connections. */
export function buildConnectorCatalog(
  connectors: ConnectorDefinition[],
  options: { query?: string; category?: 'all' | ConnectorCategory } = {},
): CatalogEntry[] {
  const categoryFilter = options.category ?? 'all';
  const terms = (options.query ?? '').trim().toLocaleLowerCase().split(/\s+/).filter(Boolean);

  const matching = connectors.filter((connector) => {
    if (categoryFilter !== 'all' && connector.category !== categoryFilter) return false;
    if (terms.length === 0) return true;
    const haystack = [
      connector.name,
      connector.description,
      connector.id,
      connector.category,
      connector.group?.name,
      connector.group?.description,
      ...connector.streams.map((s) => `${s.name} ${s.description}`),
    ]
      .filter(Boolean)
      .join(' ')
      .toLocaleLowerCase();
    return terms.every((term) => haystack.includes(term));
  });

  const entries: CatalogEntry[] = [];
  const groups = new Map<string, Extract<CatalogEntry, { kind: 'group' }>>();

  for (const connector of matching) {
    if (connector.group) {
      let entry = groups.get(connector.group.id);
      if (!entry) {
        entry = {
          kind: 'group',
          category: connector.category,
          group: connector.group,
          connectors: [],
        };
        groups.set(connector.group.id, entry);
        entries.push(entry);
      }
      entry.connectors.push(connector);
    } else {
      entries.push({ kind: 'connector', category: connector.category, connector });
    }
  }

  return entries;
}

/** Assemble connection rows with masked credential status, dependent streams, and error counts. */
export function buildConnectionViews(
  connectors: ConnectorDefinition[],
  connections: ConnectionInstance[],
  streams: DataStream[],
  snapshots: Map<string, StreamSnapshot>,
  vault: VaultInventory,
): ConnectionView[] {
  const connectorMap = new Map(connectors.map((c) => [c.id, c]));
  const secretMap = new Map(vault.secrets.map((s) => [s.connectionId, s]));
  const oauthSet = new Set(vault.oauthConnectionIds);
  const bridgeMap = new Map(vault.bridgeConnections.map((b) => [b.connectionId, b]));

  return connections
    .map((connection): ConnectionView => {
      const connector = connectorMap.get(connection.connectorId);
      const secretMeta = secretMap.get(connection.id);
      const hasOAuth = oauthSet.has(connection.id);
      const bridge = bridgeMap.get(connection.id);
      const boundStreams = streams.filter((s) => s.connectionId === connection.id);
      const errorCount = boundStreams.filter((s) => {
        if (s.paused) return false;
        const snap = snapshots.get(s.id);
        return !!snap?.error;
      }).length;

      let authStatus: ConnectionAuthStatus;
      let authMethodLabel: string;

      if (!connector) {
        authStatus = 'orphaned';
        authMethodLabel = 'Unknown connector';
      } else if (connector.auth.kind === 'none') {
        authStatus = 'keyless';
        authMethodLabel = 'No credentials';
      } else if (connector.auth.kind === 'secret') {
        authStatus = secretMeta ? 'connected' : connector.auth.required ? 'not-connected' : 'keyless';
        authMethodLabel = secretMeta
          ? 'API token'
          : connector.auth.required
            ? 'API token required'
            : 'Public (optional token)';
      } else if (connector.auth.kind === 'oauth-pkce') {
        authStatus = hasOAuth ? 'connected' : 'not-connected';
        authMethodLabel = 'OAuth (PKCE)';
      } else {
        const mode = connection.config.connector === 'own-app' ? 'own-app' : 'bridge';
        if (bridge) {
          authStatus = 'connected';
          authMethodLabel = 'Via auth bridge';
        } else if (hasOAuth) {
          authStatus = 'connected';
          authMethodLabel = 'Own OAuth app';
        } else {
          authStatus = 'not-connected';
          authMethodLabel = mode === 'own-app' ? 'Own OAuth app' : 'Auth bridge';
        }
      }

      return {
        connection,
        connector,
        authStatus,
        authMethodLabel,
        hint: secretMeta?.hint,
        updatedAt: secretMeta?.updatedAt,
        bridgeUrl: bridge?.url,
        bridgeProvider: bridge?.provider,
        streams: boundStreams,
        errorCount,
      };
    })
    .sort((a, b) => a.connection.name.localeCompare(b.connection.name));
}

/** Assemble tracked stream rows with health status, sample counts, and widget usage. */
export function buildStreamViews(
  connectors: ConnectorDefinition[],
  widgetDefs: WidgetDefinition[],
  connections: ConnectionInstance[],
  streams: DataStream[],
  widgets: WidgetInstance[],
  snapshots: Map<string, StreamSnapshot>,
  sampleCounts: Map<string, number>,
): StreamView[] {
  const connectorMap = new Map(connectors.map((c) => [c.id, c]));
  const widgetDefMap = new Map(widgetDefs.map((w) => [w.type, w]));
  const connectionMap = new Map(connections.map((c) => [c.id, c]));

  return streams
    .map((stream): StreamView => {
      const connector = connectorMap.get(stream.connectorId);
      const streamDef = connector?.streams.find((def) => def.id === stream.streamType);
      const connection = stream.connectionId ? connectionMap.get(stream.connectionId) : undefined;
      const snapshot = snapshots.get(stream.id);
      const usedByWidgets = widgets
        .filter((w) => widgetReferencedStreamIds(w).includes(stream.id))
        .map((w) => ({
          widgetId: w.id,
          title: widgetDisplayTitle(w, widgetDefMap.get(w.widgetType), streams),
        }));

      let status: StreamHealthStatus;
      if (stream.paused) {
        status = 'paused';
      } else if (snapshot?.errorCode === 'auth' || snapshot?.errorCode === 'activation') {
        status = 'auth';
      } else if (snapshot?.errorCode === 'permission') {
        status = 'permission';
      } else if (snapshot?.error) {
        status = 'error';
      } else if (snapshot) {
        status = 'ok';
      } else {
        status = stream.pollMinutes === 0 ? 'ok' : 'pending';
      }

      return {
        stream,
        connector,
        streamDef,
        connection,
        snapshot,
        sampleCount: sampleCounts.get(stream.id) ?? 0,
        usedByWidgets,
        status,
      };
    })
    .sort((a, b) => {
      const rank = (s: StreamHealthStatus) =>
        s === 'auth' || s === 'permission' || s === 'error' ? 0 : s === 'paused' ? 2 : 1;
      return rank(a.status) - rank(b.status) || a.stream.name.localeCompare(b.stream.name);
    });
}

/** Find stored credentials in the vault whose ConnectionInstance no longer exists. */
export function findOrphanCredentials(
  connections: ConnectionInstance[],
  vault: VaultInventory,
): OrphanCredential[] {
  const knownIds = new Set(connections.map((c) => c.id));
  const byId = new Map<string, OrphanCredential>();

  function ensure(connectionId: string): OrphanCredential {
    let found = byId.get(connectionId);
    if (!found) {
      found = { connectionId, kinds: [] };
      byId.set(connectionId, found);
    }
    return found;
  }

  for (const s of vault.secrets) {
    if (knownIds.has(s.connectionId)) continue;
    const entry = ensure(s.connectionId);
    entry.kinds.push('secret');
    entry.hint = s.hint;
    entry.updatedAt = s.updatedAt;
  }

  for (const id of vault.oauthConnectionIds) {
    if (knownIds.has(id)) continue;
    ensure(id).kinds.push('oauth');
  }

  for (const b of vault.bridgeConnections) {
    if (knownIds.has(b.connectionId)) continue;
    const entry = ensure(b.connectionId);
    entry.kinds.push('bridge');
    entry.bridgeUrl = b.url;
    entry.bridgeProvider = b.provider;
  }

  return [...byId.values()].sort((a, b) => a.connectionId.localeCompare(b.connectionId));
}

/** Count connections needing auth plus active streams with errors — powers the header indicator. */
export function countDataSourceIssues(
  connectionViews: ConnectionView[],
  streamViews: StreamView[],
): number {
  const connIssues = connectionViews.filter(
    (c) => c.authStatus === 'not-connected' || c.authStatus === 'orphaned',
  ).length;
  const streamIssues = streamViews.filter(
    (s) => s.status === 'auth' || s.status === 'permission' || s.status === 'error',
  ).length;
  return connIssues + streamIssues;
}
