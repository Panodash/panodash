import { useMemo, useState } from 'react';
import type {
  ConnectionInstance,
  ConnectorDefinition,
  DataStream,
  StreamDefinition,
  StreamFacet,
} from '@panodash/widget-sdk';
import { allConnectors, getConnector } from '@panodash/widget-sdk/registry';
import { newStreamId } from '@panodash/core/storage';
import { requestStreamPermission } from '@panodash/core/streamFetcher';
import { ConfigForm } from './ConfigForm';

interface SourceTarget {
  key: string;
  label: string;
  connector: ConnectorDefinition;
  connection?: ConnectionInstance;
}

/**
 * Reusable DataStream editor used both inside Data sources → Streams and
 * inline inside the Widget Builder (`+ New stream…`), so creating a stream
 * never requires leaving the current flow.
 */
export function StreamForm({
  connections,
  existing,
  initialConnectionId,
  initialConnectorId,
  allowedFacets,
  submitLabel,
  onSave,
  onCancel,
}: {
  connections: ConnectionInstance[];
  existing?: DataStream;
  initialConnectionId?: string;
  initialConnectorId?: string;
  /** Optional facet filter when launched inline from a specific widget type. */
  allowedFacets?: StreamFacet[];
  submitLabel?: string;
  onSave: (stream: DataStream) => Promise<void> | void;
  onCancel: () => void;
}) {
  const connectors = useMemo(() => allConnectors(), []);

  const streamMatchesFacets = (stream: StreamDefinition) =>
    !allowedFacets ||
    allowedFacets.length === 0 ||
    stream.facets.some((facet) => allowedFacets.includes(facet));

  // Eligible sources: every saved Connection (supporting multi-account!) PLUS
  // keyless/optional-auth connectors (RSS, Open-Meteo, Manual, public GitHub/GitLab/REST/Codecov).
  const targets = useMemo<SourceTarget[]>(() => {
    const out: SourceTarget[] = [];
    for (const conn of connections) {
      const connector = connectors.find((c) => c.id === conn.connectorId);
      if (!connector) continue;
      if (!connector.streams.some(streamMatchesFacets)) continue;
      out.push({
        key: `conn:${conn.id}`,
        label: `${connector.icon} ${conn.name} (${connector.name})`,
        connector,
        connection: conn,
      });
    }
    for (const connector of connectors) {
      if (!connector.streams.some(streamMatchesFacets)) continue;
      const canRunWithoutConn =
        connector.auth.kind === 'none' ||
        (connector.auth.kind === 'secret' && !connector.auth.required);
      if (!canRunWithoutConn) continue;
      out.push({
        key: `public:${connector.id}`,
        label:
          connector.auth.kind === 'none'
            ? `${connector.icon} ${connector.name} (built-in)`
            : `${connector.icon} ${connector.name} (public / no connection)`,
        connector,
      });
    }
    return out;
  }, [connections, connectors, allowedFacets]);

  const defaultTargetKey = (() => {
    if (existing) {
      return existing.connectionId ? `conn:${existing.connectionId}` : `public:${existing.connectorId}`;
    }
    if (initialConnectionId) return `conn:${initialConnectionId}`;
    if (initialConnectorId) {
      const conn = connections.find((c) => c.connectorId === initialConnectorId);
      return conn ? `conn:${conn.id}` : `public:${initialConnectorId}`;
    }
    return targets[0]?.key ?? '';
  })();

  const [targetKey, setTargetKey] = useState(defaultTargetKey);
  const selectedTarget =
    targets.find((t) => t.key === targetKey) ??
    (existing
      ? (() => {
          const connector = getConnector(existing.connectorId);
          return connector
            ? {
                key: defaultTargetKey,
                label: connector.name,
                connector,
                connection: connections.find((c) => c.id === existing.connectionId),
              }
            : undefined;
        })()
      : undefined);

  const availableStreams = useMemo(
    () => (selectedTarget?.connector.streams ?? []).filter(streamMatchesFacets),
    [selectedTarget, allowedFacets],
  );

  const [streamType, setStreamType] = useState(
    existing?.streamType ?? availableStreams[0]?.id ?? '',
  );
  const selectedStreamDef =
    availableStreams.find((s) => s.id === streamType) ?? availableStreams[0];

  const [config, setConfig] = useState<Record<string, unknown>>(
    existing?.config ?? { ...(selectedStreamDef?.defaultConfig ?? {}) },
  );
  const [name, setName] = useState(existing?.name ?? '');
  const [pollMinutes, setPollMinutes] = useState<number>(
    existing?.pollMinutes ?? selectedStreamDef?.defaultPollMinutes ?? 30,
  );
  const [saving, setSaving] = useState(false);

  function handleTargetChange(nextKey: string) {
    setTargetKey(nextKey);
    const nextTarget = targets.find((t) => t.key === nextKey);
    const nextStreams = (nextTarget?.connector.streams ?? []).filter(streamMatchesFacets);
    const first = nextStreams[0];
    setStreamType(first?.id ?? '');
    setConfig({ ...(first?.defaultConfig ?? {}) });
    setPollMinutes(first?.defaultPollMinutes ?? 30);
  }

  function handleStreamTypeChange(nextType: string) {
    setStreamType(nextType);
    const def = availableStreams.find((s) => s.id === nextType);
    if (def) {
      setConfig({ ...def.defaultConfig });
      setPollMinutes(def.defaultPollMinutes);
    }
  }

  const missingRequired =
    !selectedTarget ||
    !selectedStreamDef ||
    selectedStreamDef.configFields.some(
      (f) =>
        f.required &&
        (!f.visibleWhen || String(config[f.visibleWhen.key] ?? '') === f.visibleWhen.equals) &&
        String(config[f.key] ?? '').trim() === '',
    );

  const computedDefaultName = selectedStreamDef
    ? selectedStreamDef.defaultName(config, selectedTarget?.connection)
    : 'Data stream';

  async function handleSubmit() {
    if (!selectedTarget || !selectedStreamDef || missingRequired || saving) return;
    setSaving(true);
    try {
      const stream: DataStream = {
        id: existing?.id ?? newStreamId(),
        connectorId: selectedTarget.connector.id,
        streamType: selectedStreamDef.id,
        ...(selectedTarget.connection ? { connectionId: selectedTarget.connection.id } : {}),
        name: name.trim() || computedDefaultName,
        config,
        pollMinutes: selectedStreamDef.defaultPollMinutes === 0 ? 0 : Math.max(5, Number(pollMinutes) || 15),
        paused: existing?.paused,
        createdAt: existing?.createdAt ?? Date.now(),
      };
      // Request Chrome host permissions inside the user's Save click gesture.
      await requestStreamPermission(stream, selectedTarget.connection);
      await onSave(stream);
    } finally {
      setSaving(false);
    }
  }

  if (targets.length === 0 && !existing) {
    return (
      <div className="inline-empty">
        <p className="form-help">
          No compatible connections are available yet. Connect a service in <strong>Data sources → Connections</strong> first.
        </p>
        <button type="button" className="button-ghost" onClick={onCancel}>
          Back
        </button>
      </div>
    );
  }

  return (
    <form
      className="stream-form"
      onSubmit={(e) => {
        e.preventDefault();
        void handleSubmit();
      }}
    >
      <div className="form-field">
        <label htmlFor="stream-source-target">Connection / Source</label>
        <select
          id="stream-source-target"
          value={targetKey}
          disabled={!!existing}
          onChange={(e) => handleTargetChange(e.target.value)}
        >
          {targets.map((t) => (
            <option key={t.key} value={t.key}>
              {t.label}
            </option>
          ))}
        </select>
      </div>

      {availableStreams.length > 1 && (
        <div className="form-field">
          <label htmlFor="stream-type-select">Stream type</label>
          <select
            id="stream-type-select"
            value={selectedStreamDef?.id ?? ''}
            disabled={!!existing}
            onChange={(e) => handleStreamTypeChange(e.target.value)}
          >
            {availableStreams.map((s) => (
              <option key={s.id} value={s.id}>
                {s.name} ({s.facets.join(' + ')})
              </option>
            ))}
          </select>
          {selectedStreamDef?.description && (
            <p className="form-help">{selectedStreamDef.description}</p>
          )}
        </div>
      )}

      {!existing && selectedStreamDef?.presets && selectedStreamDef.presets.length > 0 && (
        <div className="preset-row" role="group" aria-label="Start from a preset">
          {selectedStreamDef.presets.map((preset) => (
            <button
              key={preset.label}
              type="button"
              className="preset-chip"
              onClick={() => setConfig((prev) => ({ ...prev, ...preset.config }))}
            >
              {preset.label}
            </button>
          ))}
        </div>
      )}

      {selectedStreamDef && (
        <ConfigForm
          fields={selectedStreamDef.configFields}
          values={config}
          onChange={(key, value) => setConfig((prev) => ({ ...prev, [key]: value }))}
        />
      )}

      <div className="form-field">
        <label htmlFor="stream-name-input">Stream name</label>
        <input
          id="stream-name-input"
          type="text"
          value={name}
          placeholder={computedDefaultName}
          onChange={(e) => setName(e.target.value)}
        />
        <p className="form-help">
          Shown in Data sources and when picking streams inside multi-source widgets.
        </p>
      </div>

      {selectedStreamDef && selectedStreamDef.defaultPollMinutes > 0 && (
        <div className="form-field">
          <label htmlFor="stream-poll-input">Refresh every (minutes)</label>
          <input
            id="stream-poll-input"
            type="number"
            min={5}
            max={1440}
            step={5}
            value={pollMinutes}
            onChange={(e) => setPollMinutes(Math.max(5, Number(e.target.value) || 5))}
          />
        </div>
      )}

      <div className="dialog-actions">
        <button type="button" className="button-ghost" onClick={onCancel}>
          Cancel
        </button>
        <button type="submit" className="button-primary" disabled={missingRequired || saving}>
          {saving ? 'Saving…' : submitLabel ?? (existing ? 'Save stream' : 'Add stream')}
        </button>
      </div>
    </form>
  );
}
