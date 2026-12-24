import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import type {
  ConnectionInstance,
  ConnectorCategory,
  ConnectorDefinition,
  DataStream,
  StreamFacet,
  StreamSnapshot,
  WidgetInstance,
} from '@panodash/widget-sdk';
import { allConnectors, allWidgets } from '@panodash/widget-sdk/registry';
import {
  buildConnectionViews,
  buildConnectorCatalog,
  buildStreamViews,
  findOrphanCredentials,
  type ConnectionView,
  type OrphanCredential,
  type StreamView,
} from '@panodash/core/dataSources';
import {
  removeConnectionSecret,
  saveConnectionSecret,
} from '@panodash/core/connections';
import {
  bridgeProviders,
  connectViaBridge,
  normalizeBridgeUrl,
} from '@panodash/core/bridge';
import { inspectVault, revokeConnectionCredentials, type VaultInventory } from '@panodash/core/vault';
import {
  getStreamSnapshot,
  newConnectionId,
  newStreamId,
} from '@panodash/core/storage';
import { addSamples, countSamples } from '@panodash/core/history';
import { parseCsvSamples } from '@panodash/core/csv';
import {
  connectionPermissionOrigins,
  refreshStream,
  requestOriginsPermission,
  requestStreamPermission,
} from '@panodash/core/streamFetcher';
import { formatValue, timeAgo, withUnit } from '@panodash/core/format';
import { ModalDialog } from './ModalDialog';
import { ConfigForm } from './ConfigForm';
import { ConnectPrompt } from './ConnectPrompt';
import { StreamForm } from './StreamForm';

type HubTab = 'connections' | 'streams' | 'bridge';

const CATEGORY_FILTERS: { value: 'all' | ConnectorCategory; label: string }[] = [
  { value: 'all', label: 'All' },
  { value: 'developer', label: 'Developer' },
  { value: 'google', label: 'Google' },
  { value: 'health', label: 'Health' },
  { value: 'productivity', label: 'Productivity' },
  { value: 'general', label: 'General' },
];

const FACET_FILTERS: { value: 'all' | StreamFacet; label: string }[] = [
  { value: 'all', label: 'All' },
  { value: 'metric', label: 'Metrics' },
  { value: 'feed', label: 'Feeds' },
  { value: 'status', label: 'Status' },
  { value: 'progress', label: 'Progress' },
];

function uniqueConnectionName(base: string, existing: ConnectionInstance[]): string {
  const names = new Set(existing.map((c) => c.name.toLowerCase()));
  if (!names.has(base.toLowerCase())) return base;
  for (let i = 2; i < 100; i++) {
    const candidate = `${base} (${i})`;
    if (!names.has(candidate.toLowerCase())) return candidate;
  }
  return `${base} (${Date.now().toString(36)})`;
}

function summarizeSnapshot(view: StreamView): string {
  const snap = view.snapshot;
  if (!snap) return view.stream.pollMinutes === 0 ? 'Manual / CSV stream' : 'Waiting for first poll';
  if (snap.error) return snap.error;
  const parts: string[] = [];
  if (snap.metric) {
    const text =
      snap.metric.display ??
      (Number.isFinite(snap.metric.value)
        ? withUnit(formatValue(snap.metric.value, snap.metric.decimals), snap.metric.unit)
        : '—');
    parts.push(text);
  }
  if (snap.status) parts.push(`${snap.status.label}${snap.status.detail ? ` (${snap.status.detail})` : ''}`);
  if (snap.progress) parts.push(`${Math.round(snap.progress.percent)}% · ${snap.progress.dueLabel ?? ''}`.trim());
  if (snap.feed) parts.push(`${snap.feed.length} item${snap.feed.length === 1 ? '' : 's'}`);
  if (parts.length === 0) return 'Synced';
  return `${parts.join(' · ')} · ${timeAgo(snap.fetchedAt)}`;
}

/**
 * First-class Data sources hub with Connections, Streams, and Auth bridge tabs.
 * Supports unlimited named accounts per connector, visually grouped Google
 * services with scoped per-service connections, in-hub OAuth / Bridge v2
 * consent, quick-add streams, and full stream lifecycle management.
 */
export function DataSourceDialog({
  connections,
  streams,
  widgets,
  bridgeUrl,
  initialTab = 'connections',
  focusConnectionId,
  onSaveConnection,
  onDeleteConnection,
  onSaveStream,
  onSaveStreams,
  onDeleteStream,
  onSaveBridgeUrl,
  onShowStreamHistory,
  onCreateWidgetForStream,
  onClose,
}: {
  connections: ConnectionInstance[];
  streams: DataStream[];
  widgets: WidgetInstance[];
  bridgeUrl?: string;
  initialTab?: HubTab;
  focusConnectionId?: string;
  onSaveConnection: (connection: ConnectionInstance) => Promise<void> | void;
  onDeleteConnection: (connectionId: string) => Promise<void> | void;
  onSaveStream: (stream: DataStream) => Promise<void> | void;
  onSaveStreams: (streams: DataStream[]) => Promise<void> | void;
  onDeleteStream: (streamId: string) => Promise<void> | void;
  onSaveBridgeUrl: (url: string | undefined) => Promise<void> | void;
  onShowStreamHistory: (streamId: string) => void;
  onCreateWidgetForStream?: (stream: DataStream) => void;
  onClose: () => void;
}) {
  const titleId = useId();
  const connectors = useMemo(() => allConnectors(), []);
  const widgetDefs = useMemo(() => allWidgets(), []);

  const [tab, setTab] = useState<HubTab>(initialTab);
  const [vault, setVault] = useState<VaultInventory>({
    secrets: [],
    oauthConnectionIds: [],
    bridgeConnections: [],
  });
  const [snapshots, setSnapshots] = useState<Map<string, StreamSnapshot>>(new Map());
  const [sampleCounts, setSampleCounts] = useState<Map<string, number>>(new Map());
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  // Connections sub-views
  const [catalogOpen, setCatalogOpen] = useState(false);
  const [catalogQuery, setCatalogQuery] = useState('');
  const [catalogCategory, setCatalogCategory] = useState<'all' | ConnectorCategory>('all');
  const [expandedGroupId, setExpandedGroupId] = useState<string | null>(null);
  const [draftConnector, setDraftConnector] = useState<ConnectorDefinition | null>(null);
  const [editingConn, setEditingConn] = useState<ConnectionInstance | null>(null);
  const [connName, setConnName] = useState('');
  const [connConfig, setConnConfig] = useState<Record<string, unknown>>({});
  const [connSecret, setConnSecret] = useState('');
  const [ownAppClientId, setOwnAppClientId] = useState('');
  const [ownAppClientSecret, setOwnAppClientSecret] = useState('');
  const [authFlowConnId, setAuthFlowConnId] = useState<string | null>(focusConnectionId ?? null);
  const [quickAddConnId, setQuickAddConnId] = useState<string | null>(null);
  const [quickAddSelected, setQuickAddSelected] = useState<Record<string, boolean>>({});
  const [testResults, setTestResults] = useState<Record<string, { ok: boolean; detail?: string }>>({});

  // Streams sub-views
  const [streamSearch, setStreamSearch] = useState('');
  const [streamConnFilter, setStreamConnFilter] = useState<string>('all');
  const [streamFacetFilter, setStreamFacetFilter] = useState<'all' | StreamFacet>('all');
  const [streamFormState, setStreamFormState] = useState<
    | null
    | { mode: 'add'; connectionId?: string }
    | { mode: 'edit'; stream: DataStream }
  >(null);
  const csvTargetStreamId = useRef<string | null>(null);
  const csvInputRef = useRef<HTMLInputElement>(null);

  // Auth bridge tab state
  const [bridgeDraft, setBridgeDraft] = useState(bridgeUrl ?? '');
  const [bridgeTesting, setBridgeTesting] = useState(false);
  const [bridgeFound, setBridgeFound] = useState<string[] | null>(null);
  const [bridgeErr, setBridgeErr] = useState<string | null>(null);

  const loadState = useCallback(async () => {
    const [nextVault, snapEntries, countEntries] = await Promise.all([
      inspectVault(),
      Promise.all(
        streams.map(async (s) => [s.id, await getStreamSnapshot(s.id)] as const),
      ),
      Promise.all(
        streams.map(async (s) => [s.id, await countSamples(s.id)] as const),
      ),
    ]);
    setVault(nextVault);
    const nextSnaps = new Map<string, StreamSnapshot>();
    for (const [id, snap] of snapEntries) {
      if (snap) nextSnaps.set(id, snap);
    }
    setSnapshots(nextSnaps);
    setSampleCounts(new Map(countEntries));
  }, [streams]);

  useEffect(() => {
    void loadState();
  }, [loadState]);

  const connectionViews = useMemo(
    () => buildConnectionViews(connectors, connections, streams, snapshots, vault),
    [connectors, connections, streams, snapshots, vault],
  );
  const streamViews = useMemo(
    () =>
      buildStreamViews(
        connectors,
        widgetDefs,
        connections,
        streams,
        widgets,
        snapshots,
        sampleCounts,
      ),
    [connectors, widgetDefs, connections, streams, widgets, snapshots, sampleCounts],
  );
  const orphans = useMemo(() => findOrphanCredentials(connections, vault), [connections, vault]);
  const catalogEntries = useMemo(
    () => buildConnectorCatalog(connectors, { query: catalogQuery, category: catalogCategory }),
    [connectors, catalogQuery, catalogCategory],
  );

  const filteredStreams = useMemo(() => {
    const terms = streamSearch.trim().toLocaleLowerCase().split(/\s+/).filter(Boolean);
    return streamViews.filter((view) => {
      if (streamConnFilter !== 'all') {
        if (streamConnFilter === 'none' && view.stream.connectionId) return false;
        if (streamConnFilter !== 'none' && view.stream.connectionId !== streamConnFilter) return false;
      }
      if (streamFacetFilter !== 'all') {
        if (!view.streamDef?.facets.includes(streamFacetFilter)) return false;
      }
      if (terms.length === 0) return true;
      const text = [
        view.stream.name,
        view.connector?.name,
        view.connection?.name,
        view.streamDef?.name,
      ]
        .filter(Boolean)
        .join(' ')
        .toLocaleLowerCase();
      return terms.every((t) => text.includes(t));
    });
  }, [streamViews, streamSearch, streamConnFilter, streamFacetFilter]);

  function beginNewConnection(connector: ConnectorDefinition) {
    setDraftConnector(connector);
    setEditingConn(null);
    setCatalogOpen(false);
    setExpandedGroupId(null);
    setConnName(uniqueConnectionName(connector.name, connections));
    setConnConfig({ ...connector.defaultConfig });
    setConnSecret('');
    setOwnAppClientId('');
    setOwnAppClientSecret('');
    setError(null);
    setNotice(null);
  }

  function beginEditConnection(view: ConnectionView) {
    if (!view.connector) return;
    setDraftConnector(view.connector);
    setEditingConn(view.connection);
    setCatalogOpen(false);
    setConnName(view.connection.name);
    setConnConfig({ ...view.connector.defaultConfig, ...view.connection.config });
    setConnSecret('');
    setOwnAppClientId('');
    setOwnAppClientSecret('');
    setError(null);
    setNotice(null);
  }

  function offerQuickAddStreams(conn: ConnectionInstance, connector: ConnectorDefinition) {
    // Only offer zero-required-config streams for one-click onboarding (e.g. Oura, WHOOP, Fitbit, Withings, Linear, GitHub Review Queue).
    const quickEligible = connector.streams.filter(
      (s) => !s.configFields.some((f) => f.required),
    );
    if (quickEligible.length === 0) return;
    const defaults: Record<string, boolean> = {};
    for (const s of quickEligible) {
      defaults[s.id] = !!s.quickAddDefault;
    }
    setQuickAddConnId(conn.id);
    setQuickAddSelected(defaults);
  }

  async function submitConnectionForm() {
    if (!draftConnector || busy) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const instance: ConnectionInstance = {
        id: editingConn?.id ?? newConnectionId(),
        connectorId: draftConnector.id,
        name: connName.trim() || uniqueConnectionName(draftConnector.name, connections),
        config: connConfig,
        createdAt: editingConn?.createdAt ?? Date.now(),
      };
      const origins = connectionPermissionOrigins(instance);
      await requestOriginsPermission(origins);
      if (draftConnector.auth.kind === 'secret' && connSecret.trim()) {
        await saveConnectionSecret(instance.id, connSecret);
      }
      await onSaveConnection(instance);
      await loadState();

      // Refresh any existing streams bound to this connection after credential updates.
      const bound = streams.filter((s) => s.connectionId === instance.id);
      for (const s of bound) void refreshStream(s, instance);

      const isNew = !editingConn;
      const needsOAuth =
        draftConnector.auth.kind === 'oauth-pkce' || draftConnector.auth.kind === 'oauth-confidential';
      setDraftConnector(null);
      setEditingConn(null);
      setConnSecret('');

      if (isNew && needsOAuth) {
        setAuthFlowConnId(instance.id);
      } else if (isNew) {
        offerQuickAddStreams(instance, draftConnector);
      }
      setNotice(`Saved connection “${instance.name}”.`);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  async function handleDeleteConn(view: ConnectionView) {
    const depCount = view.streams.length;
    const warning =
      depCount > 0
        ? `\n\n${depCount} stream${depCount === 1 ? '' : 's'} use this connection (${view.streams.map((s) => s.name).join(', ')}). Their historical data will stay intact, and you can rebind them to another connection.`
        : '';
    if (!window.confirm(`Remove connection “${view.connection.name}” and its stored credentials?${warning}`)) {
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await revokeConnectionCredentials(view.connection.id);
      await onDeleteConnection(view.connection.id);
      await loadState();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  async function handleTestConnection(view: ConnectionView) {
    if (!view.connector?.testConnection) return;
    setBusy(true);
    setError(null);
    try {
      const { getConnectionSecret } = await import('@panodash/core/connections');
      const result = await view.connector.testConnection({
        connection: view.connection,
        getSecret: () => getConnectionSecret(view.connection.id),
      });
      setTestResults((prev) => ({ ...prev, [view.connection.id]: result }));
    } catch (err) {
      setTestResults((prev) => ({
        ...prev,
        [view.connection.id]: { ok: false, detail: err instanceof Error ? err.message : String(err) },
      }));
    } finally {
      setBusy(false);
    }
  }

  async function handleQuickAddConfirm(conn: ConnectionInstance, connector: ConnectorDefinition) {
    const chosen = connector.streams.filter((s) => quickAddSelected[s.id]);
    if (chosen.length === 0) {
      setQuickAddConnId(null);
      return;
    }
    setBusy(true);
    try {
      const created: DataStream[] = chosen.map((def) => ({
        id: newStreamId(),
        connectorId: connector.id,
        streamType: def.id,
        connectionId: conn.id,
        name: def.defaultName(def.defaultConfig, conn),
        config: { ...def.defaultConfig },
        pollMinutes: def.defaultPollMinutes,
        createdAt: Date.now(),
      }));
      await onSaveStreams(created);
      for (const s of created) void refreshStream(s, conn);
      setQuickAddConnId(null);
      setNotice(`Added ${created.length} stream${created.length === 1 ? '' : 's'} from ${conn.name}.`);
    } finally {
      setBusy(false);
    }
  }

  async function handleRemoveOrphan(orphan: OrphanCredential) {
    if (!window.confirm('Remove this unused credential from local storage?')) return;
    setBusy(true);
    try {
      await revokeConnectionCredentials(orphan.connectionId);
      await loadState();
    } finally {
      setBusy(false);
    }
  }

  async function handleRefreshStream(view: StreamView) {
    setBusy(true);
    try {
      await refreshStream(view.stream, view.connection);
      await loadState();
    } finally {
      setBusy(false);
    }
  }

  async function handleDeleteStream(view: StreamView) {
    const used = view.usedByWidgets;
    const warning =
      used.length > 0
        ? `\n\nUsed by ${used.length} widget${used.length === 1 ? '' : 's'}: ${used.map((w) => w.title).join(', ')}.`
        : '';
    if (!window.confirm(`Delete stream “${view.stream.name}” and all of its recorded history?${warning}`)) {
      return;
    }
    setBusy(true);
    try {
      await onDeleteStream(view.stream.id);
      await loadState();
    } finally {
      setBusy(false);
    }
  }

  async function handleImportCsv(file: File) {
    const streamId = csvTargetStreamId.current;
    if (!streamId) return;
    const rows = parseCsvSamples(await file.text());
    if (rows.length === 0) {
      setError('No usable rows found. Expected CSV columns: time, value.');
      return;
    }
    await addSamples(streamId, rows);
    await loadState();
    setNotice(`Imported ${rows.length} historical point${rows.length === 1 ? '' : 's'}.`);
  }

  async function handleSaveBridge(remove = false) {
    setBridgeErr(null);
    if (remove || bridgeDraft.trim() === '') {
      await onSaveBridgeUrl(undefined);
      setBridgeDraft('');
      setBridgeFound(null);
      setNotice('Auth bridge removed — operating fully locally.');
      return;
    }
    let normalized: string;
    try {
      normalized = normalizeBridgeUrl(bridgeDraft);
    } catch (err) {
      setBridgeErr(err instanceof Error ? err.message : String(err));
      return;
    }
    setBridgeTesting(true);
    try {
      const origin = `${new URL(normalized).origin}/*`;
      const granted = await requestOriginsPermission([origin]);
      if (!granted) {
        setBridgeErr('Permission to reach that bridge URL was denied.');
        return;
      }
      const list = await bridgeProviders(normalized);
      setBridgeFound(list);
      await onSaveBridgeUrl(normalized);
      setNotice(`Auth bridge saved (${list.length} provider${list.length === 1 ? '' : 's'} enabled).`);
    } catch (err) {
      setBridgeErr(err instanceof Error ? err.message : String(err));
    } finally {
      setBridgeTesting(false);
    }
  }

  const quickAddConn = quickAddConnId ? connections.find((c) => c.id === quickAddConnId) : undefined;
  const quickAddConnector = quickAddConn
    ? connectors.find((c) => c.id === quickAddConn.connectorId)
    : undefined;

  return (
    <ModalDialog className="dialog dialog-hub" labelledBy={titleId} onClose={onClose}>
      <div className="dialog-header">
        <div>
          <h1 id={titleId} className="dialog-title">
            Data sources
          </h1>
          <p className="dialog-subtitle">
            Manage accounts, API keys, and polled streams independently of dashboard widgets.
          </p>
        </div>
        <button type="button" className="icon-button" aria-label="Close" onClick={onClose}>
          ✕
        </button>
      </div>

      <div className="hub-tablist" role="tablist" aria-label="Data source sections">
        <button
          type="button"
          role="tab"
          id="tab-connections"
          aria-selected={tab === 'connections'}
          onClick={() => {
            setTab('connections');
            setError(null);
          }}
        >
          Connections <span className="tab-count">{connections.length}</span>
        </button>
        <button
          type="button"
          role="tab"
          id="tab-streams"
          aria-selected={tab === 'streams'}
          onClick={() => {
            setTab('streams');
            setError(null);
          }}
        >
          Streams <span className="tab-count">{streams.length}</span>
        </button>
        <button
          type="button"
          role="tab"
          id="tab-bridge"
          aria-selected={tab === 'bridge'}
          onClick={() => {
            setTab('bridge');
            setError(null);
          }}
        >
          Auth bridge {bridgeUrl && <span className="tab-dot" aria-label="Configured" />}
        </button>
      </div>

      {notice && (
        <p className="hub-notice" role="status">
          {notice}
        </p>
      )}
      {error && (
        <p className="import-error" role="alert">
          {error}
        </p>
      )}

      <input
        ref={csvInputRef}
        type="file"
        accept=".csv,text/csv"
        hidden
        onChange={(e) => {
          const file = e.target.files?.[0];
          if (file) void handleImportCsv(file);
          e.target.value = '';
        }}
      />

      <div className="dialog-body hub-body">
        {/* ==================== TAB 1: CONNECTIONS ==================== */}
        {tab === 'connections' && (
          <div role="tabpanel" aria-labelledby="tab-connections">
            {draftConnector ? (
              <form
                className="hub-subform"
                onSubmit={(e) => {
                  e.preventDefault();
                  void submitConnectionForm();
                }}
              >
                <div className="subform-head">
                  <h3>
                    {draftConnector.icon} {editingConn ? `Edit ${editingConn.name}` : `Connect ${draftConnector.name}`}
                  </h3>
                  <button
                    type="button"
                    className="button-ghost button-small"
                    onClick={() => {
                      setDraftConnector(null);
                      setEditingConn(null);
                    }}
                  >
                    Back
                  </button>
                </div>

                {(draftConnector.auth.kind === 'oauth-pkce' ||
                  draftConnector.auth.kind === 'oauth-confidential') && (
                  <p className="setup-note">{draftConnector.auth.setupNote()}</p>
                )}

                <div className="form-field">
                  <label htmlFor="conn-label-input">
                    Connection name <span className="req-mark" aria-hidden="true">*</span>
                  </label>
                  <input
                    id="conn-label-input"
                    type="text"
                    required
                    value={connName}
                    placeholder={`e.g. Work ${draftConnector.name}`}
                    autoFocus
                    onChange={(e) => setConnName(e.target.value)}
                  />
                  <p className="form-help">
                    Give each account a clear label (e.g. “Work {draftConnector.name}” vs “Personal {draftConnector.name}”).
                  </p>
                </div>

                <ConfigForm
                  fields={draftConnector.configFields}
                  values={connConfig}
                  onChange={(k, v) => setConnConfig((prev) => ({ ...prev, [k]: v }))}
                />

                {draftConnector.auth.kind === 'secret' && (
                  <div className="form-field">
                    <label htmlFor="conn-secret-input">
                      {draftConnector.auth.secretLabel}
                      {draftConnector.auth.required && !editingConn && (
                        <span className="req-mark" aria-hidden="true"> *</span>
                      )}
                    </label>
                    <input
                      id="conn-secret-input"
                      type="password"
                      value={connSecret}
                      required={!!draftConnector.auth.required && !editingConn}
                      placeholder={
                        editingConn
                          ? 'Leave blank to keep existing saved secret'
                          : draftConnector.auth.placeholder
                      }
                      autoComplete="off"
                      onChange={(e) => setConnSecret(e.target.value)}
                    />
                    {draftConnector.auth.help && <p className="form-help">{draftConnector.auth.help}</p>}
                  </div>
                )}

                <div className="dialog-actions">
                  <button
                    type="button"
                    className="button-ghost"
                    onClick={() => {
                      setDraftConnector(null);
                      setEditingConn(null);
                    }}
                  >
                    Cancel
                  </button>
                  <button type="submit" className="button-primary" disabled={busy}>
                    {editingConn ? 'Save connection' : 'Save & continue'}
                  </button>
                </div>
              </form>
            ) : catalogOpen ? (
              <div className="connector-catalog">
                <div className="subform-head">
                  <h3>Connect a service</h3>
                  <button
                    type="button"
                    className="button-ghost button-small"
                    onClick={() => {
                      setCatalogOpen(false);
                      setExpandedGroupId(null);
                    }}
                  >
                    Back to connections
                  </button>
                </div>

                <search className="provider-picker-tools">
                  <div className="provider-search">
                    <input
                      type="search"
                      value={catalogQuery}
                      placeholder="Search services (GitHub, Google, Oura…)"
                      aria-label="Search connectors"
                      autoFocus
                      onChange={(e) => setCatalogQuery(e.target.value)}
                    />
                    {catalogQuery && (
                      <button
                        type="button"
                        className="provider-search-clear"
                        onClick={() => setCatalogQuery('')}
                      >
                        Clear
                      </button>
                    )}
                  </div>
                  <div className="provider-filters" role="group" aria-label="Filter services by category">
                    {CATEGORY_FILTERS.map((cat) => (
                      <button
                        key={cat.value}
                        type="button"
                        className="provider-filter"
                        aria-pressed={catalogCategory === cat.value}
                        onClick={() => setCatalogCategory(cat.value)}
                      >
                        {cat.label}
                      </button>
                    ))}
                  </div>
                </search>

                <div className="catalog-list">
                  {catalogEntries.map((entry) => {
                    if (entry.kind === 'group') {
                      const isExpanded =
                        expandedGroupId === entry.group.id ||
                        catalogCategory === 'google' ||
                        catalogQuery.trim() !== '';
                      return (
                        <div key={entry.group.id} className="catalog-group-card">
                          <button
                            type="button"
                            className="catalog-group-header"
                            aria-expanded={isExpanded}
                            onClick={() =>
                              setExpandedGroupId((prev) =>
                                prev === entry.group.id ? null : entry.group.id,
                              )
                            }
                          >
                            <span className="provider-icon" aria-hidden="true">
                              {entry.group.icon}
                            </span>
                            <span className="catalog-group-copy">
                              <span className="provider-name">
                                {entry.group.name}
                                <span className="provider-auth">
                                  {entry.connectors.length} scoped services
                                </span>
                              </span>
                              {entry.group.description && (
                                <span className="provider-desc">{entry.group.description}</span>
                              )}
                            </span>
                            <span className="catalog-chevron" aria-hidden="true">
                              {isExpanded ? '▾' : '▸'}
                            </span>
                          </button>
                          {isExpanded && (
                            <div className="provider-grid catalog-group-grid">
                              {entry.connectors.map((c) => (
                                <button
                                  key={c.id}
                                  type="button"
                                  className="provider-card"
                                  onClick={() => beginNewConnection(c)}
                                >
                                  <span className="provider-icon" aria-hidden="true">
                                    {c.icon}
                                  </span>
                                  <span className="provider-name">
                                    {c.name}
                                    <span className="provider-auth">Scoped OAuth</span>
                                  </span>
                                  <span className="provider-desc">{c.description}</span>
                                </button>
                              ))}
                            </div>
                          )}
                        </div>
                      );
                    }

                    const c = entry.connector;
                    const badge =
                      c.auth.kind === 'none'
                        ? 'Keyless'
                        : c.auth.kind === 'secret'
                          ? c.auth.required
                            ? 'API key'
                            : 'Optional token'
                          : c.auth.kind === 'oauth-pkce'
                            ? 'OAuth PKCE'
                            : 'OAuth / Bridge';
                    return (
                      <button
                        key={c.id}
                        type="button"
                        className="provider-card catalog-single-card"
                        onClick={() => beginNewConnection(c)}
                      >
                        <span className="provider-icon" aria-hidden="true">
                          {c.icon}
                        </span>
                        <span className="provider-name">
                          {c.name}
                          <span className="provider-auth">{badge}</span>
                        </span>
                        <span className="provider-desc">{c.description}</span>
                      </button>
                    );
                  })}
                </div>
              </div>
            ) : (
              <>
                <div className="hub-toolbar">
                  <p className="form-help">
                    Add as many named accounts as you need — even multiple accounts of the same service (e.g. Work + Personal GitHub or Google).
                  </p>
                  <button
                    type="button"
                    className="button-primary button-small"
                    onClick={() => setCatalogOpen(true)}
                  >
                    + Connect a service
                  </button>
                </div>

                {quickAddConn && quickAddConnector && (
                  <div className="quick-add-box">
                    <h4>Track streams from {quickAddConn.name}</h4>
                    <p className="form-help">
                      Select any built-in streams to start collecting history right away:
                    </p>
                    <div className="quick-add-checks">
                      {quickAddConnector.streams
                        .filter((s) => !s.configFields.some((f) => f.required))
                        .map((s) => (
                          <label key={s.id} className="checkbox-row">
                            <input
                              type="checkbox"
                              checked={!!quickAddSelected[s.id]}
                              onChange={(e) =>
                                setQuickAddSelected((prev) => ({
                                  ...prev,
                                  [s.id]: e.target.checked,
                                }))
                              }
                            />
                            <span>
                              <strong>{s.name}</strong> — {s.description}
                            </span>
                          </label>
                        ))}
                    </div>
                    <div className="data-source-actions">
                      <button
                        type="button"
                        className="button-small"
                        onClick={() => setQuickAddConnId(null)}
                      >
                        Skip
                      </button>
                      <button
                        type="button"
                        className="button-primary button-small"
                        disabled={busy}
                        onClick={() => void handleQuickAddConfirm(quickAddConn, quickAddConnector)}
                      >
                        Add selected streams
                      </button>
                    </div>
                  </div>
                )}

                {connectionViews.length === 0 ? (
                  <div className="hub-empty">
                    <strong>No connections yet</strong>
                    <p className="form-help">
                      Connect GitHub, GitLab, Google services, Oura, WHOOP, Linear, or a custom REST API. Keyless sources (Weather, RSS, Manual) work straight from the Streams tab.
                    </p>
                    <button
                      type="button"
                      className="button-primary"
                      onClick={() => setCatalogOpen(true)}
                    >
                      + Connect your first service
                    </button>
                  </div>
                ) : (
                  <ul className="data-source-list">
                    {connectionViews.map((view) => {
                      const conn = view.connection;
                      const connector = view.connector;
                      const showAuthBox =
                        authFlowConnId === conn.id &&
                        connector &&
                        (connector.auth.kind === 'oauth-pkce' ||
                          connector.auth.kind === 'oauth-confidential');
                      const isOwnApp =
                        connector?.auth.kind === 'oauth-confidential' &&
                        conn.config.connector === 'own-app';
                      const testRes = testResults[conn.id];

                      return (
                        <li key={conn.id} className="data-source-row">
                          <div className="data-source-head">
                            <span className="data-source-name">
                              {connector?.icon && <span aria-hidden="true">{connector.icon} </span>}
                              {conn.name}
                              {connector && conn.name !== connector.name && (
                                <span className="source-sub-tag">{connector.name}</span>
                              )}
                            </span>
                            <span
                              className={`data-source-status${
                                view.authStatus === 'connected'
                                  ? ' connected'
                                  : view.authStatus === 'not-connected' || view.authStatus === 'orphaned'
                                    ? ' warning'
                                    : ''
                              }`}
                            >
                              {view.authStatus === 'connected'
                                ? 'Connected'
                                : view.authStatus === 'not-connected'
                                  ? 'Sign-in needed'
                                  : view.authStatus === 'keyless'
                                    ? 'Public'
                                    : 'Unknown connector'}
                            </span>
                          </div>

                          <p className="data-source-meta">
                            {view.authMethodLabel}
                            {view.hint && (
                              <>
                                {' · '}
                                <code>{view.hint}</code>
                              </>
                            )}
                            {view.updatedAt && ` · updated ${timeAgo(view.updatedAt)}`}
                            {view.bridgeUrl && ` · ${view.bridgeUrl}`}
                            {' · '}
                            {view.streams.length === 0
                              ? 'No streams yet'
                              : `${view.streams.length} stream${view.streams.length === 1 ? '' : 's'}`}
                            {view.errorCount > 0 && ` · ${view.errorCount} with errors`}
                          </p>

                          {testRes && (
                            <p
                              className={`form-help ${testRes.ok ? 'text-good' : 'text-danger'}`}
                              role="status"
                            >
                              {testRes.ok ? '✓ ' : '✕ '}
                              {testRes.detail ?? (testRes.ok ? 'Connection OK' : 'Connection test failed')}
                            </p>
                          )}

                          {showAuthBox && connector && (
                            <div className="in-hub-auth">
                              {isOwnApp && connector.auth.kind === 'oauth-confidential' && (
                                <div className="own-app-creds">
                                  <div className="form-field">
                                    <label htmlFor={`cid-${conn.id}`}>OAuth Client ID</label>
                                    <input
                                      id={`cid-${conn.id}`}
                                      type="text"
                                      value={ownAppClientId}
                                      autoComplete="off"
                                      onChange={(e) => setOwnAppClientId(e.target.value)}
                                    />
                                  </div>
                                  <div className="form-field">
                                    <label htmlFor={`csec-${conn.id}`}>OAuth Client Secret</label>
                                    <input
                                      id={`csec-${conn.id}`}
                                      type="password"
                                      value={ownAppClientSecret}
                                      autoComplete="off"
                                      onChange={(e) => setOwnAppClientSecret(e.target.value)}
                                    />
                                  </div>
                                </div>
                              )}
                              <ConnectPrompt
                                service={conn.name}
                                pairingFor={
                                  connector.auth.kind === 'oauth-confidential' && !isOwnApp
                                    ? conn.id
                                    : undefined
                                }
                                onConnect={async () => {
                                  await requestOriginsPermission(connectionPermissionOrigins(conn));
                                  if (connector.auth.kind === 'oauth-pkce') {
                                    await connector.auth.connect(conn);
                                    return;
                                  }
                                  if (connector.auth.kind === 'oauth-confidential') {
                                    if (isOwnApp) {
                                      await connector.auth.connectOwnApp(conn, {
                                        clientId: ownAppClientId,
                                        clientSecret: ownAppClientSecret,
                                      });
                                      return;
                                    }
                                    return connectViaBridge(conn.id, connector.auth.bridgeProviderId);
                                  }
                                }}
                                onConnected={() => {
                                  setAuthFlowConnId(null);
                                  void loadState();
                                  for (const s of view.streams) void refreshStream(s, conn);
                                  if (view.streams.length === 0) offerQuickAddStreams(conn, connector);
                                  setNotice(`Connected ${conn.name}.`);
                                }}
                              />
                            </div>
                          )}

                          <div className="data-source-actions">
                            {connector &&
                              (connector.auth.kind === 'oauth-pkce' ||
                                connector.auth.kind === 'oauth-confidential') && (
                                <button
                                  type="button"
                                  className={`button-small${view.authStatus === 'not-connected' ? ' button-primary' : ''}`}
                                  onClick={() =>
                                    setAuthFlowConnId((prev) => (prev === conn.id ? null : conn.id))
                                  }
                                >
                                  {view.authStatus === 'connected' ? 'Reconnect' : 'Sign in…'}
                                </button>
                              )}
                            {connector && (
                              <button
                                type="button"
                                className="button-small"
                                onClick={() => {
                                  setTab('streams');
                                  setStreamFormState({ mode: 'add', connectionId: conn.id });
                                }}
                              >
                                + Add stream
                              </button>
                            )}
                            {connector?.testConnection && (
                              <button
                                type="button"
                                className="button-small"
                                disabled={busy}
                                onClick={() => void handleTestConnection(view)}
                              >
                                Test
                              </button>
                            )}
                            {connector && (
                              <button
                                type="button"
                                className="button-small"
                                onClick={() => beginEditConnection(view)}
                              >
                                Edit
                              </button>
                            )}
                            {connector?.auth.kind === 'secret' && view.hint && (
                              <button
                                type="button"
                                className="button-small"
                                disabled={busy}
                                onClick={() => {
                                  if (!window.confirm(`Forget the saved token for ${conn.name}?`)) return;
                                  void removeConnectionSecret(conn.id).then(() => loadState());
                                }}
                              >
                                Clear token
                              </button>
                            )}
                            <button
                              type="button"
                              className="button-small danger"
                              disabled={busy}
                              onClick={() => void handleDeleteConn(view)}
                            >
                              Remove
                            </button>
                          </div>
                        </li>
                      );
                    })}
                  </ul>
                )}

                {orphans.length > 0 && (
                  <section className="data-source-section">
                    <h3>Unused stored credentials</h3>
                    <p className="form-help">
                      Saved secrets or grants whose connection was removed — safe to delete.
                    </p>
                    <ul className="data-source-list">
                      {orphans.map((o) => (
                        <li key={o.connectionId} className="data-source-row">
                          <div className="data-source-head">
                            <span className="data-source-name">
                              <code>{o.connectionId}</code>
                            </span>
                            <span className="data-source-status">{o.kinds.join(' + ')}</span>
                          </div>
                          <p className="data-source-meta">
                            {o.hint && <code>{o.hint}</code>}
                            {o.bridgeProvider && ` · ${o.bridgeProvider} at ${o.bridgeUrl}`}
                          </p>
                          <div className="data-source-actions">
                            <button
                              type="button"
                              className="button-small danger"
                              disabled={busy}
                              onClick={() => void handleRemoveOrphan(o)}
                            >
                              Remove credential
                            </button>
                          </div>
                        </li>
                      ))}
                    </ul>
                  </section>
                )}
              </>
            )}
          </div>
        )}

        {/* ==================== TAB 2: STREAMS ==================== */}
        {tab === 'streams' && (
          <div role="tabpanel" aria-labelledby="tab-streams">
            {streamFormState ? (
              <div className="hub-subform">
                <div className="subform-head">
                  <h3>
                    {streamFormState.mode === 'edit'
                      ? `Edit ${streamFormState.stream.name}`
                      : 'Add data stream'}
                  </h3>
                  <button
                    type="button"
                    className="button-ghost button-small"
                    onClick={() => setStreamFormState(null)}
                  >
                    Back
                  </button>
                </div>
                <StreamForm
                  connections={connections}
                  existing={streamFormState.mode === 'edit' ? streamFormState.stream : undefined}
                  initialConnectionId={
                    streamFormState.mode === 'add' ? streamFormState.connectionId : undefined
                  }
                  onSave={async (stream) => {
                    await onSaveStream(stream);
                    const conn = connections.find((c) => c.id === stream.connectionId);
                    void refreshStream(stream, conn);
                    setStreamFormState(null);
                    setNotice(`Saved stream “${stream.name}”.`);
                    await loadState();
                  }}
                  onCancel={() => setStreamFormState(null)}
                />
              </div>
            ) : (
              <>
                <div className="hub-toolbar">
                  <search className="stream-filters">
                    <input
                      type="search"
                      value={streamSearch}
                      placeholder="Filter streams…"
                      aria-label="Filter streams"
                      onChange={(e) => setStreamSearch(e.target.value)}
                    />
                    <select
                      aria-label="Filter by connection"
                      value={streamConnFilter}
                      onChange={(e) => setStreamConnFilter(e.target.value)}
                    >
                      <option value="all">All connections</option>
                      <option value="none">Keyless / Built-in</option>
                      {connections.map((c) => (
                        <option key={c.id} value={c.id}>
                          {c.name}
                        </option>
                      ))}
                    </select>
                  </search>
                  <button
                    type="button"
                    className="button-primary button-small"
                    onClick={() => setStreamFormState({ mode: 'add' })}
                  >
                    + Add stream
                  </button>
                </div>

                <div className="provider-filters" role="group" aria-label="Filter streams by facet">
                  {FACET_FILTERS.map((f) => (
                    <button
                      key={f.value}
                      type="button"
                      className="provider-filter"
                      aria-pressed={streamFacetFilter === f.value}
                      onClick={() => setStreamFacetFilter(f.value)}
                    >
                      {f.label}
                    </button>
                  ))}
                </div>

                {filteredStreams.length === 0 ? (
                  <div className="hub-empty">
                    <strong>No streams match</strong>
                    <p className="form-help">
                      Streams poll data and record local time-series history independently of widgets — even background streams used only in formulas.
                    </p>
                    <button
                      type="button"
                      className="button-primary"
                      onClick={() => setStreamFormState({ mode: 'add' })}
                    >
                      + Add a stream
                    </button>
                  </div>
                ) : (
                  <ul className="data-source-list">
                    {filteredStreams.map((view) => (
                      <li key={view.stream.id} className="data-source-row">
                        <div className="data-source-head">
                          <span className="data-source-name">
                            {view.connector?.icon && (
                              <span aria-hidden="true">{view.connector.icon} </span>
                            )}
                            {view.stream.name}
                            {view.connection && (
                              <span className="source-sub-tag">{view.connection.name}</span>
                            )}
                          </span>
                          <span
                            className={`data-source-status${
                              view.status === 'ok'
                                ? ' connected'
                                : view.status === 'auth' || view.status === 'permission' || view.status === 'error'
                                  ? ' warning'
                                  : ''
                            }`}
                          >
                            {view.status === 'ok'
                              ? 'Active'
                              : view.status === 'paused'
                                ? 'Paused'
                                : view.status === 'auth'
                                  ? 'Auth needed'
                                  : view.status === 'permission'
                                    ? 'Permission needed'
                                    : view.status === 'error'
                                      ? 'Error'
                                      : 'Pending'}
                          </span>
                        </div>

                        <p className="data-source-meta">
                          {summarizeSnapshot(view)}
                          {' · '}
                          {view.stream.pollMinutes > 0
                            ? `every ${view.stream.pollMinutes}m`
                            : 'manual'}
                          {view.sampleCount > 0 &&
                            ` · ${view.sampleCount} sample${view.sampleCount === 1 ? '' : 's'}`}
                          {' · '}
                          {view.usedByWidgets.length === 0
                            ? 'Background only'
                            : `Used by ${view.usedByWidgets.map((w) => w.title).join(', ')}`}
                        </p>

                        <div className="data-source-actions">
                          {view.status === 'permission' && (
                            <button
                              type="button"
                              className="button-primary button-small"
                              onClick={() => {
                                void requestStreamPermission(view.stream, view.connection).then(
                                  (ok) => ok && void handleRefreshStream(view),
                                );
                              }}
                            >
                              Grant access
                            </button>
                          )}
                          {view.status === 'auth' && view.connection && (
                            <button
                              type="button"
                              className="button-primary button-small"
                              onClick={() => {
                                setTab('connections');
                                setAuthFlowConnId(view.connection!.id);
                              }}
                            >
                              Reconnect…
                            </button>
                          )}
                          {view.streamDef?.fetch && (
                            <button
                              type="button"
                              className="button-small"
                              disabled={busy}
                              onClick={() => void handleRefreshStream(view)}
                            >
                              Refresh
                            </button>
                          )}
                          {view.streamDef?.facets.includes('metric') && (
                            <>
                              <button
                                type="button"
                                className="button-small"
                                onClick={() => onShowStreamHistory(view.stream.id)}
                              >
                                History
                              </button>
                              <button
                                type="button"
                                className="button-small"
                                onClick={() => {
                                  csvTargetStreamId.current = view.stream.id;
                                  csvInputRef.current?.click();
                                }}
                              >
                                Import CSV
                              </button>
                            </>
                          )}
                          {onCreateWidgetForStream && (
                            <button
                              type="button"
                              className="button-small"
                              onClick={() => onCreateWidgetForStream(view.stream)}
                            >
                              + Widget
                            </button>
                          )}
                          <button
                            type="button"
                            className="button-small"
                            onClick={() => setStreamFormState({ mode: 'edit', stream: view.stream })}
                          >
                            Edit
                          </button>
                          {view.stream.pollMinutes > 0 && (
                            <button
                              type="button"
                              className="button-small"
                              onClick={() =>
                                void onSaveStream({ ...view.stream, paused: !view.stream.paused })
                              }
                            >
                              {view.stream.paused ? 'Resume' : 'Pause'}
                            </button>
                          )}
                          <button
                            type="button"
                            className="button-small danger"
                            disabled={busy}
                            onClick={() => void handleDeleteStream(view)}
                          >
                            Delete
                          </button>
                        </div>
                      </li>
                    ))}
                  </ul>
                )}
              </>
            )}
          </div>
        )}

        {/* ==================== TAB 3: AUTH BRIDGE ==================== */}
        {tab === 'bridge' && (
          <div role="tabpanel" aria-labelledby="tab-bridge" className="hub-subform">
            <p className="setup-note">
              An optional self-hostable or hosted OAuth bridge holds confidential OAuth client secrets and refresh tokens so you don’t have to register your own developer apps. Metric data still flows directly from each API to your browser.
            </p>
            <form
              onSubmit={(e) => {
                e.preventDefault();
                void handleSaveBridge(false);
              }}
            >
              <div className="form-field">
                <label htmlFor="hub-bridge-url">Bridge URL</label>
                <input
                  id="hub-bridge-url"
                  type="url"
                  value={bridgeDraft}
                  placeholder="https://bridge.example.com"
                  autoComplete="off"
                  spellCheck={false}
                  onChange={(e) => {
                    setBridgeDraft(e.target.value);
                    setBridgeErr(null);
                  }}
                />
                <p className="form-help">
                  Must be https:// (or http://localhost for local development).
                </p>
              </div>
              {bridgeErr && (
                <p className="import-error" role="alert">
                  {bridgeErr}
                </p>
              )}
              {bridgeFound && (
                <p className="form-help text-good" role="status">
                  Enabled bridge providers: {bridgeFound.join(', ') || 'none'}
                </p>
              )}
              <div className="dialog-actions">
                {bridgeUrl && (
                  <button
                    type="button"
                    className="button-small danger"
                    disabled={bridgeTesting}
                    onClick={() => void handleSaveBridge(true)}
                  >
                    Remove bridge
                  </button>
                )}
                <span className="dialog-action-spacer" />
                <button type="submit" className="button-primary" disabled={bridgeTesting}>
                  {bridgeTesting ? 'Checking…' : 'Test & save bridge'}
                </button>
              </div>
            </form>
          </div>
        )}
      </div>

      <div className="dialog-actions hub-footer">
        <button type="button" className="button-primary" onClick={onClose}>
          Done
        </button>
      </div>
    </ModalDialog>
  );
}
