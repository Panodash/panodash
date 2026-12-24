import { useCallback, useEffect, useRef, useState } from 'react';
import packageJson from '../../package.json';
import type {
  ConnectionInstance,
  DashboardSettings,
  DataStream,
  Sample,
  StreamSnapshot,
  WidgetInstance,
} from '@panodash/widget-sdk';
import { allConnectors, allWidgets } from '@panodash/widget-sdk/registry';
import {
  DEFAULT_SETTINGS,
  getSettings,
  getStreamSnapshot,
  onSettingsChange,
  onStreamSnapshotChange,
  saveSettings,
  storageRemove,
  streamSnapshotKey,
  widgetReferencedStreamIds,
} from '@panodash/core/storage';
import {
  deleteStreamSamples,
  exportAllSamples,
  importSamples,
} from '@panodash/core/history';
import {
  buildConnectionViews,
  buildStreamViews,
  countDataSourceIssues,
} from '@panodash/core/dataSources';
import { inspectVault, revokeConnectionCredentials } from '@panodash/core/vault';
import {
  refreshStream,
  requestStreamPermission,
} from '@panodash/core/streamFetcher';
import { applyColors, applyTheme, nextTheme, themeLabel } from '@panodash/core/theme';
import { Dashboard } from '@panodash/ui/Dashboard';
import { WidgetDialog } from '@panodash/ui/WidgetDialog';
import { HistoryModal, type HistoryTarget } from '@panodash/ui/HistoryModal';
import { ShareDialog } from '@panodash/ui/ShareDialog';
import { DataSourceDialog } from '@panodash/ui/DataSourceDialog';
import { Menu } from '@panodash/ui/Menu';
import { BrandMark } from '@panodash/ui/BrandMark';
import { ColorDialog } from '@panodash/ui/ColorDialog';

const REPO_URL = 'https://github.com/Panodash/panodash';

type WidgetDialogState =
  | { mode: 'add'; initialStreamId?: string }
  | { mode: 'edit'; id: string }
  | null;

type DataSourcesState = {
  tab: 'connections' | 'streams' | 'bridge';
  focusConnectionId?: string;
} | null;

export function App() {
  const [settings, setSettings] = useState<DashboardSettings | null>(null);
  const [widgetDialog, setWidgetDialog] = useState<WidgetDialogState>(null);
  const [dataSources, setDataSources] = useState<DataSourcesState>(null);
  const [historyTarget, setHistoryTarget] = useState<HistoryTarget | null>(null);
  const [shareId, setShareId] = useState<string | null>(null);
  const [colorsOpen, setColorsOpen] = useState(false);
  const [issueCount, setIssueCount] = useState(0);
  const importRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    void getSettings().then(setSettings);
    return onSettingsChange(setSettings);
  }, []);

  useEffect(() => {
    if (!settings) return;
    applyTheme(settings.theme);
    applyColors(settings.colors);
  }, [settings?.theme, settings?.colors]);

  // Compute live Data sources issue count for the header status badge.
  useEffect(() => {
    if (!settings) return;
    let cancelled = false;

    async function refreshIssues() {
      const current = settings!;
      const [vault, snaps] = await Promise.all([
        inspectVault(),
        Promise.all(
          current.streams.map(
            async (s) => [s.id, await getStreamSnapshot(s.id)] as const,
          ),
        ),
      ]);
      if (cancelled) return;
      const snapMap = new Map<string, StreamSnapshot>();
      for (const [id, snap] of snaps) {
        if (snap) snapMap.set(id, snap);
      }
      const connViews = buildConnectionViews(
        allConnectors(),
        current.connections,
        current.streams,
        snapMap,
        vault,
      );
      const streamViews = buildStreamViews(
        allConnectors(),
        allWidgets(),
        current.connections,
        current.streams,
        current.widgets,
        snapMap,
        new Map(),
      );
      setIssueCount(countDataSourceIssues(connViews, streamViews));
    }

    void refreshIssues();
    const unsubs = settings.streams.map((s) =>
      onStreamSnapshotChange(s.id, () => void refreshIssues()),
    );
    return () => {
      cancelled = true;
      for (const u of unsubs) u();
    };
  }, [settings]);

  const persist = useCallback((next: DashboardSettings) => {
    setSettings(next);
    void saveSettings(next);
  }, []);

  if (!settings) return null;

  const themeIcon = settings.theme === 'light' ? '☀' : settings.theme === 'dark' ? '☾' : '◐';

  // --- Connection CRUD ---
  async function handleSaveConnection(connection: ConnectionInstance) {
    const current = settings!;
    const exists = current.connections.some((c) => c.id === connection.id);
    const connections = exists
      ? current.connections.map((c) => (c.id === connection.id ? connection : c))
      : [...current.connections, connection];
    const next: DashboardSettings = { ...current, connections };
    setSettings(next);
    await saveSettings(next);

    // Refresh any streams bound to this connection so newly saved tokens recover immediately.
    for (const stream of next.streams) {
      if (stream.connectionId === connection.id && !stream.paused) {
        void refreshStream(stream, connection);
      }
    }
  }

  async function handleDeleteConnection(connectionId: string) {
    const current = settings!;
    const connections = current.connections.filter((c) => c.id !== connectionId);
    // Keep streams and their history intact; detach the deleted connection ID.
    const streams = current.streams.map((s) =>
      s.connectionId === connectionId ? { ...s, connectionId: undefined } : s,
    );
    const next: DashboardSettings = { ...current, connections, streams };
    setSettings(next);
    await saveSettings(next);
    await revokeConnectionCredentials(connectionId);
  }

  // --- Stream CRUD ---
  async function handleSaveStream(stream: DataStream) {
    const current = settings!;
    const exists = current.streams.some((s) => s.id === stream.id);
    const streams = exists
      ? current.streams.map((s) => (s.id === stream.id ? stream : s))
      : [...current.streams, stream];
    const next: DashboardSettings = { ...current, streams };
    setSettings(next);
    await saveSettings(next);

    if (!stream.paused && stream.pollMinutes > 0) {
      const conn = stream.connectionId
        ? next.connections.find((c) => c.id === stream.connectionId)
        : undefined;
      void refreshStream(stream, conn);
    }
  }

  async function handleSaveStreams(newStreams: DataStream[]) {
    if (newStreams.length === 0) return;
    const current = settings!;
    const byId = new Map(current.streams.map((s) => [s.id, s]));
    for (const st of newStreams) byId.set(st.id, st);
    const next: DashboardSettings = { ...current, streams: [...byId.values()] };
    setSettings(next);
    await saveSettings(next);

    for (const st of newStreams) {
      if (!st.paused && st.pollMinutes > 0) {
        const conn = st.connectionId
          ? next.connections.find((c) => c.id === st.connectionId)
          : undefined;
        void refreshStream(st, conn);
      }
    }
  }

  async function handleDeleteStream(streamId: string) {
    const current = settings!;
    const streams = current.streams.filter((s) => s.id !== streamId);
    const next: DashboardSettings = { ...current, streams };
    setSettings(next);
    await saveSettings(next);
    await storageRemove(streamSnapshotKey(streamId));
    await deleteStreamSamples(streamId);
  }

  async function handleUpdateStreamConfig(streamId: string, patch: Record<string, unknown>) {
    const current = settings!;
    const existing = current.streams.find((s) => s.id === streamId);
    if (!existing) return;
    const updated: DataStream = {
      ...existing,
      config: { ...existing.config, ...patch },
    };
    const conn = updated.connectionId
      ? current.connections.find((c) => c.id === updated.connectionId)
      : undefined;
    await requestStreamPermission(updated, conn);
    const next: DashboardSettings = {
      ...current,
      streams: current.streams.map((s) => (s.id === streamId ? updated : s)),
    };
    setSettings(next);
    await saveSettings(next);
    if (!updated.paused && updated.pollMinutes > 0) {
      void refreshStream(updated, conn);
    }
  }

  // --- Widget CRUD ---
  async function handleSaveWidget(instance: WidgetInstance, newStreams?: DataStream[]) {
    const current = settings!;
    let nextStreams = current.streams;
    if (newStreams && newStreams.length > 0) {
      for (const st of newStreams) {
        const conn = st.connectionId
          ? current.connections.find((c) => c.id === st.connectionId)
          : undefined;
        await requestStreamPermission(st, conn);
      }
      nextStreams = [...current.streams, ...newStreams];
    }

    const exists = current.widgets.some((w) => w.id === instance.id);
    const widgets = exists
      ? current.widgets.map((w) => (w.id === instance.id ? instance : w))
      : [...current.widgets, instance];
    const next: DashboardSettings = { ...current, streams: nextStreams, widgets };
    setSettings(next);
    await saveSettings(next);

    // Trigger an initial refresh for any newly bound streams that do not yet have a snapshot.
    const referenced = new Set([
      ...(newStreams ?? []).map((s) => s.id),
      ...widgetReferencedStreamIds(instance),
    ]);
    for (const sid of referenced) {
      const st = nextStreams.find((s) => s.id === sid);
      if (!st || st.paused || st.pollMinutes === 0) continue;
      const snap = await getStreamSnapshot(sid);
      if (!snap || (newStreams && newStreams.some((ns) => ns.id === sid))) {
        const conn = st.connectionId
          ? next.connections.find((c) => c.id === st.connectionId)
          : undefined;
        void refreshStream(st, conn);
      }
    }
  }

  function handleRemoveWidget(id: string) {
    const widget = settings!.widgets.find((w) => w.id === id);
    const name = widget?.title ?? 'this widget';
    if (
      !window.confirm(
        `Remove “${name}” from your dashboard? Your data streams and recorded history will be kept in Data sources.`,
      )
    ) {
      return;
    }
    persist({ ...settings!, widgets: settings!.widgets.filter((w) => w.id !== id) });
  }

  function handleReorder(fromId: string, toId: string) {
    const widgets = [...settings!.widgets];
    const from = widgets.findIndex((w) => w.id === fromId);
    const to = widgets.findIndex((w) => w.id === toId);
    if (from < 0 || to < 0 || from === to) return;
    const [moved] = widgets.splice(from, 1);
    widgets.splice(to, 0, moved);
    setSettings({ ...settings!, widgets });
  }

  function handleResize(id: string, w: number, h: number) {
    persist({
      ...settings!,
      widgets: settings!.widgets.map((widget) =>
        widget.id === id ? { ...widget, size: { w, h } } : widget,
      ),
    });
  }

  // --- Backup Export / Import (v2) ---
  async function handleExport() {
    const samples = await exportAllSamples();
    const payload = {
      app: 'panodash',
      version: 2,
      exportedAt: new Date().toISOString(),
      settings,
      samples,
    };
    const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `panodash-backup-${new Date().toISOString().slice(0, 10)}.json`;
    a.click();
    URL.revokeObjectURL(url);
  }

  async function handleImportFile(file: File) {
    try {
      const payload = JSON.parse(await file.text()) as {
        app?: string;
        version?: number;
        settings?: DashboardSettings;
        samples?: Sample[];
      };
      if (payload.app !== 'panodash' || payload.version !== 2 || !payload.settings) {
        window.alert('That file does not look like a Panodash v2 backup.');
        return;
      }
      if (
        !window.confirm(
          'Importing replaces your connections, streams, and dashboard layout, and merges the backup’s history. Credentials are never stored in backups and will need to be re-entered. Continue?',
        )
      ) {
        return;
      }
      persist({
        ...DEFAULT_SETTINGS,
        ...payload.settings,
        version: 2,
        connections: Array.isArray(payload.settings.connections)
          ? payload.settings.connections
          : [],
        streams: Array.isArray(payload.settings.streams) ? payload.settings.streams : [],
        widgets: Array.isArray(payload.settings.widgets) ? payload.settings.widgets : [],
        colors: { ...DEFAULT_SETTINGS.colors, ...payload.settings.colors },
      });
      if (Array.isArray(payload.samples) && payload.samples.length > 0) {
        const validSamples = payload.samples.filter(
          (s) =>
            s &&
            typeof s.seriesKey === 'string' &&
            typeof s.t === 'number' &&
            typeof s.value === 'number',
        );
        if (validSamples.length > 0) await importSamples(validSamples);
      }
    } catch {
      window.alert('Could not read that backup file.');
    }
  }

  const editingWidget =
    widgetDialog?.mode === 'edit'
      ? settings.widgets.find((w) => w.id === widgetDialog.id)
      : undefined;

  const dataSourcesLabel =
    issueCount > 0
      ? `Data sources — ${settings.streams.length} streams, ${issueCount} need attention`
      : `Data sources — ${settings.connections.length} connections, ${settings.streams.length} streams`;

  return (
    <div className="app">
      <header className="app-header">
        <div className="wordmark-lockup">
          <BrandMark />
          <div className="wordmark">
            <span>
              pano<span className="wordmark-accent">dash_</span>
            </span>
            <span className="wordmark-sub">your whole signal, locally</span>
          </div>
        </div>
        <div className="header-actions">
          <button
            type="button"
            className="button-ghost header-sources-btn"
            aria-label={dataSourcesLabel}
            onClick={() => setDataSources({ tab: 'connections' })}
          >
            {issueCount > 0 && <span className="status-dot-alert" aria-hidden="true" />}
            <span>Data sources</span>
            <span className="header-sources-count">{settings.streams.length}</span>
          </button>
          <button
            type="button"
            className="button-primary"
            onClick={() => setWidgetDialog({ mode: 'add' })}
          >
            + Add widget
          </button>
          <button
            type="button"
            className="icon-button theme-toggle"
            title={themeLabel(settings.theme)}
            aria-label={`${themeLabel(settings.theme)} — click to switch`}
            onClick={() => persist({ ...settings, theme: nextTheme(settings.theme) })}
          >
            {themeIcon}
          </button>
          <Menu
            ariaLabel="Dashboard options"
            trigger={
              <svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
                <circle cx="3" cy="8" r="1.4" />
                <circle cx="8" cy="8" r="1.4" />
                <circle cx="13" cy="8" r="1.4" />
              </svg>
            }
            items={[
              { heading: 'Data sources' },
              {
                label: 'Connections…',
                onSelect: () => setDataSources({ tab: 'connections' }),
              },
              {
                label: 'Streams…',
                onSelect: () => setDataSources({ tab: 'streams' }),
              },
              {
                label: 'Auth bridge…',
                onSelect: () => setDataSources({ tab: 'bridge' }),
                checked: !!settings.bridgeUrl,
              },
              { heading: 'Dashboard' },
              { label: 'Export data…', onSelect: () => void handleExport() },
              { label: 'Import backup…', onSelect: () => importRef.current?.click() },
              { label: 'Color palette…', onSelect: () => setColorsOpen(true) },
              'divider',
              { label: 'View on GitHub', onSelect: () => window.open(REPO_URL, '_blank') },
            ]}
          />
        </div>
      </header>

      {settings.widgets.length === 0 ? (
        <div className="empty-state">
          <svg className="empty-signal" viewBox="0 0 560 130" aria-hidden="true">
            <path className="empty-horizon" d="M-20 118 H580" />
            <path
              className="empty-signal-path"
              pathLength="1"
              d="M-20 104 C50 96 84 112 128 90 S208 102 252 66 S336 80 388 40 S492 54 545 22"
            />
            <circle className="empty-now-ring" cx="545" cy="22" r="9" />
            <circle className="empty-now" cx="545" cy="22" r="5" />
          </svg>
          <h1>See your whole signal.</h1>
          <p>
            Connect your accounts once in Data sources, then compose stats, multi-series charts,
            formulas, and unified feeds — all stored locally on this machine.
          </p>
          <div className="empty-state-actions">
            <button
              type="button"
              className="button-ghost"
              onClick={() => setDataSources({ tab: 'connections' })}
            >
              Manage data sources
            </button>
            <button
              type="button"
              className="button-primary"
              onClick={() => setWidgetDialog({ mode: 'add' })}
            >
              + Add your first widget
            </button>
          </div>
        </div>
      ) : (
        <Dashboard
          settings={settings}
          onReorder={handleReorder}
          onCommitOrder={() => void saveSettings(settings)}
          onEdit={(id) => setWidgetDialog({ mode: 'edit', id })}
          onRemove={handleRemoveWidget}
          onResize={handleResize}
          onShowHistory={(id) => {
            const inst = settings.widgets.find((w) => w.id === id);
            if (inst) setHistoryTarget({ kind: 'widget', instance: inst });
          }}
          onShare={setShareId}
          onUpdateStream={handleUpdateStreamConfig}
          onOpenDataSources={(connectionId) =>
            setDataSources({ tab: 'connections', focusConnectionId: connectionId })
          }
        />
      )}

      <input
        ref={importRef}
        type="file"
        accept="application/json"
        hidden
        onChange={(e) => {
          const file = e.target.files?.[0];
          if (file) void handleImportFile(file);
          e.target.value = '';
        }}
      />

      {widgetDialog && (
        <WidgetDialog
          existing={editingWidget}
          initialStreamId={widgetDialog.mode === 'add' ? widgetDialog.initialStreamId : undefined}
          connections={settings.connections}
          streams={settings.streams}
          onSave={handleSaveWidget}
          onCreateStream={handleSaveStream}
          onOpenDataSources={() => setDataSources({ tab: 'connections' })}
          onClose={() => setWidgetDialog(null)}
        />
      )}

      {historyTarget && (
        <HistoryModal
          target={historyTarget}
          settings={settings}
          onClose={() => setHistoryTarget(null)}
        />
      )}

      {shareId && settings.widgets.some((w) => w.id === shareId) && (
        <ShareDialog
          instance={settings.widgets.find((w) => w.id === shareId)!}
          streams={settings.streams}
          onClose={() => setShareId(null)}
        />
      )}

      {dataSources && (
        <DataSourceDialog
          connections={settings.connections}
          streams={settings.streams}
          widgets={settings.widgets}
          bridgeUrl={settings.bridgeUrl}
          initialTab={dataSources.tab}
          focusConnectionId={dataSources.focusConnectionId}
          onSaveConnection={handleSaveConnection}
          onDeleteConnection={handleDeleteConnection}
          onSaveStream={handleSaveStream}
          onSaveStreams={handleSaveStreams}
          onDeleteStream={handleDeleteStream}
          onSaveBridgeUrl={(bridgeUrl) => persist({ ...settings, bridgeUrl })}
          onShowStreamHistory={(streamId) => {
            const stream = settings.streams.find((s) => s.id === streamId);
            if (stream) {
              setDataSources(null);
              setHistoryTarget({ kind: 'stream', stream });
            }
          }}
          onCreateWidgetForStream={(stream) => {
            setDataSources(null);
            setWidgetDialog({ mode: 'add', initialStreamId: stream.id });
          }}
          onClose={() => setDataSources(null)}
        />
      )}

      {colorsOpen && (
        <ColorDialog
          current={settings.colors}
          onSave={(colors) => persist({ ...settings, colors })}
          onClose={() => setColorsOpen(false)}
        />
      )}

      <div className="app-version" aria-label={`Panodash version ${packageJson.version}`}>
        v{packageJson.version}
      </div>
    </div>
  );
}
