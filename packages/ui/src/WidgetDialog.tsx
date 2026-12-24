import { useEffect, useId, useMemo, useState } from 'react';
import type {
  AlignmentMode,
  ConnectionInstance,
  DataStream,
  DerivedSeriesSpec,
  SeriesRef,
  StreamFacet,
  WidgetBindings,
  WidgetDefinition,
  WidgetInstance,
  WidgetSize,
} from '@panodash/widget-sdk';
import {
  allWidgets,
  getConnector,
  getStreamDefinition,
  getWidget,
} from '@panodash/widget-sdk/registry';
import { getStreamSnapshot, newWidgetId, SEED_WEATHER_STREAM_ID } from '@panodash/core/storage';
import {
  evaluateScalar,
  FORMULA_PRESETS,
  validateExpression,
} from '@panodash/core/expressions';
import {
  materializeSnippet,
  parseWidgetSnippet,
  type BlueprintResolution,
  type ParsedSnippet,
} from '@panodash/core/share';
import { ModalDialog } from './ModalDialog';
import { StreamForm } from './StreamForm';

export const SIZE_PRESETS: { label: string; size: WidgetSize }[] = [
  { label: 'Small (1×1)', size: { w: 1, h: 1 } },
  { label: 'Wide (2×1)', size: { w: 2, h: 1 } },
  { label: 'Tall (1×2)', size: { w: 1, h: 2 } },
  { label: 'Large (2×2)', size: { w: 2, h: 2 } },
  { label: 'Banner (4×1)', size: { w: 4, h: 1 } },
];

export function sizeLabel(size: WidgetSize): string {
  return (
    SIZE_PRESETS.find((p) => p.size.w === size.w && p.size.h === size.h)?.label ??
    `${size.w}×${size.h}`
  );
}

const ALIAS_POOL = 'abcdefghijklmnopqrstuvwxyz'.split('');

function nextFreeAlias(existing: SeriesRef[]): string {
  const used = new Set(existing.map((s) => s.alias));
  for (const ch of ALIAS_POOL) {
    if (!used.has(ch)) return ch;
  }
  return `s${existing.length + 1}`;
}

type AlignmentPresetKey =
  | 'bucket-day-last'
  | 'bucket-hour-last'
  | 'bucket-day-avg'
  | 'bucket-week-last'
  | 'carry-forward'
  | 'interpolate';

const ALIGNMENT_PRESETS: { key: AlignmentPresetKey; label: string; mode: AlignmentMode }[] = [
  {
    key: 'bucket-day-last',
    label: 'Daily buckets (latest, carry forward)',
    mode: { kind: 'bucket', interval: 'day', agg: 'last', carryForward: true },
  },
  {
    key: 'bucket-hour-last',
    label: 'Hourly buckets (latest, carry forward)',
    mode: { kind: 'bucket', interval: 'hour', agg: 'last', carryForward: true },
  },
  {
    key: 'bucket-day-avg',
    label: 'Daily buckets (average, carry forward)',
    mode: { kind: 'bucket', interval: 'day', agg: 'avg', carryForward: true },
  },
  {
    key: 'bucket-week-last',
    label: 'Weekly buckets (latest, carry forward)',
    mode: { kind: 'bucket', interval: 'week', agg: 'last', carryForward: true },
  },
  {
    key: 'carry-forward',
    label: 'Exact timestamps (carry forward)',
    mode: { kind: 'carry-forward' },
  },
  {
    key: 'interpolate',
    label: 'Exact timestamps (linear interpolation)',
    mode: { kind: 'interpolate' },
  },
];

function alignmentToKey(mode: AlignmentMode): AlignmentPresetKey {
  if (mode.kind === 'carry-forward') return 'carry-forward';
  if (mode.kind === 'interpolate') return 'interpolate';
  if (mode.interval === 'hour') return 'bucket-hour-last';
  if (mode.interval === 'week') return 'bucket-week-last';
  if (mode.agg === 'avg') return 'bucket-day-avg';
  return 'bucket-day-last';
}

function keyToAlignment(key: AlignmentPresetKey): AlignmentMode {
  return (
    ALIGNMENT_PRESETS.find((p) => p.key === key)?.mode ?? {
      kind: 'bucket',
      interval: 'day',
      agg: 'last',
      carryForward: true,
    }
  );
}

/** Pure search filter for the 9-card visualization gallery. */
export function filterWidgetDefinitions(
  widgets: WidgetDefinition[],
  query: string,
): WidgetDefinition[] {
  const terms = query.trim().toLocaleLowerCase().split(/\s+/).filter(Boolean);
  if (terms.length === 0) return widgets;

  return widgets.filter((w) => {
    const searchable = [w.name, w.description, w.type, ...w.acceptedFacets]
      .join(' ')
      .toLocaleLowerCase();
    return terms.every((term) => searchable.includes(term));
  });
}

export interface WidgetTemplate {
  id: string;
  label: string;
  description: string;
  icon: string;
  widgetType: string;
  title?: string;
  size: WidgetSize;
  options: Record<string, unknown>;
  bindings: WidgetBindings;
}

/**
 * Dynamically synthesize source-aware quick templates based on the user's
 * configured connections and streams (e.g. comparing two metric streams with
 * `a - b` or merging multiple feeds into a single queue).
 */
export function buildWidgetTemplates(
  _connections: ConnectionInstance[],
  streams: DataStream[],
): WidgetTemplate[] {
  const metricStreams = streams
    .filter((s) => getStreamDefinition(s.connectorId, s.streamType)?.facets.includes('metric'))
    .sort(
      (a, b) =>
        (a.id === SEED_WEATHER_STREAM_ID ? 1 : 0) - (b.id === SEED_WEATHER_STREAM_ID ? 1 : 0),
    );
  const feedStreams = streams.filter((s) =>
    getStreamDefinition(s.connectorId, s.streamType)?.facets.includes('feed'),
  );
  const statusStreams = streams.filter((s) =>
    getStreamDefinition(s.connectorId, s.streamType)?.facets.includes('status'),
  );
  const progressStreams = streams.filter((s) =>
    getStreamDefinition(s.connectorId, s.streamType)?.facets.includes('progress'),
  );

  const templates: WidgetTemplate[] = [];

  if (metricStreams.length >= 2) {
    const [first, second] = metricStreams;
    templates.push({
      id: 'compare-diff-chart',
      label: 'Compare two metrics (A − B)',
      description: `Plot ${first.name}, ${second.name}, and their difference over time.`,
      icon: '📈',
      widgetType: 'chart',
      size: { w: 2, h: 2 },
      options: { rangeDays: 30, normalize: false },
      bindings: {
        series: [
          { alias: 'a', streamId: first.id },
          { alias: 'b', streamId: second.id },
        ],
        derived: [
          {
            id: 'd1',
            label: `${first.name} − ${second.name}`,
            expression: 'a - b',
            alignment: { kind: 'bucket', interval: 'day', agg: 'last', carryForward: true },
          },
        ],
      },
    });
    templates.push({
      id: 'compare-diff-stat',
      label: 'Difference KPI (A − B)',
      description: `Big stat tile tracking ${first.name} minus ${second.name}.`,
      icon: '◈',
      widgetType: 'stat',
      size: { w: 1, h: 1 },
      options: {},
      bindings: {
        series: [
          { alias: 'a', streamId: first.id },
          { alias: 'b', streamId: second.id },
        ],
        derived: [
          {
            id: 'd1',
            label: `${first.name} − ${second.name}`,
            expression: 'a - b',
            alignment: { kind: 'bucket', interval: 'day', agg: 'last', carryForward: true },
          },
        ],
      },
    });
    templates.push({
      id: 'metric-scorecard',
      label: 'Multi-metric scorecard',
      description: `Track ${Math.min(metricStreams.length, 4)} streams side by side with deltas.`,
      icon: '☰',
      widgetType: 'scorecard',
      title: 'Scorecard',
      size: { w: 2, h: 1 },
      options: {},
      bindings: {
        series: metricStreams.slice(0, 4).map((s, idx) => ({
          alias: ALIAS_POOL[idx] ?? `s${idx + 1}`,
          streamId: s.id,
        })),
      },
    });
  }

  if (feedStreams.length >= 2) {
    templates.push({
      id: 'unified-feed',
      label: 'Unified queue',
      description: `Merge ${feedStreams.length} feed streams into one sorted list.`,
      icon: '▤',
      widgetType: 'feed',
      title: 'Unified queue',
      size: { w: 2, h: 2 },
      options: { sortBy: 'newest', maxItems: 12, deduplicate: true },
      bindings: { streamIds: feedStreams.map((s) => s.id) },
    });
  }

  if (statusStreams.length >= 2) {
    templates.push({
      id: 'multi-status-board',
      label: 'Multi-repo CI board',
      description: `Monitor ${statusStreams.length} branch health streams at once.`,
      icon: '●',
      widgetType: 'status',
      title: 'CI status',
      size: { w: 2, h: 1 },
      options: {},
      bindings: { streamIds: statusStreams.map((s) => s.id) },
    });
  }

  if (progressStreams.length >= 1) {
    templates.push({
      id: 'milestones-board',
      label: 'Milestones progress',
      description: `Track ${progressStreams.length} milestone stream${progressStreams.length === 1 ? '' : 's'}.`,
      icon: '◒',
      widgetType: 'progress',
      title: 'Milestones',
      size: { w: 1, h: 1 },
      options: {},
      bindings: { streamIds: progressStreams.map((s) => s.id) },
    });
  }

  return templates;
}

function streamSupportsFacet(stream: DataStream, facet: StreamFacet): boolean {
  const def = getStreamDefinition(stream.connectorId, stream.streamType);
  return def?.facets.includes(facet) ?? false;
}

function streamLabelWithConn(stream: DataStream, connections: ConnectionInstance[]): string {
  const conn = stream.connectionId
    ? connections.find((c) => c.id === stream.connectionId)
    : undefined;
  const connector = getConnector(stream.connectorId);
  const prefix = connector?.icon ? `${connector.icon} ` : '';
  return conn ? `${prefix}${stream.name} (${conn.name})` : `${prefix}${stream.name}`;
}

function defaultBindingsForStream(
  widgetDef: WidgetDefinition,
  stream: DataStream,
): WidgetBindings {
  if (widgetDef.type === 'stat' || widgetDef.type === 'chart' || widgetDef.type === 'scorecard') {
    return { series: [{ alias: 'a', streamId: stream.id }] };
  }
  if (
    widgetDef.type === 'feed' ||
    widgetDef.type === 'status' ||
    widgetDef.type === 'progress' ||
    widgetDef.type === 'manual' ||
    widgetDef.type === 'weather'
  ) {
    return { streamIds: [stream.id] };
  }
  return {};
}

function preferredWidgetTypeForStream(stream: DataStream): string {
  if (stream.connectorId === 'manual') return 'manual';
  if (stream.connectorId === 'open-meteo') return 'weather';
  const def = getStreamDefinition(stream.connectorId, stream.streamType);
  const facets = def?.facets ?? [];
  if (facets.includes('metric')) return 'stat';
  if (facets.includes('feed')) return 'feed';
  if (facets.includes('status')) return 'status';
  if (facets.includes('progress')) return 'progress';
  return 'stat';
}

/**
 * Decoupled v2 Widget Builder: pick a visualization (or source-aware template),
 * bind one or more DataStreams from any connection/account, optionally add
 * CSP-safe derived formulas (e.g. `a - b` across accounts), or import a v2
 * shared snippet with blueprint-to-stream mapping.
 */
export function WidgetDialog({
  existing,
  initialStreamId,
  connections,
  streams,
  onSave,
  onCreateStream,
  onOpenDataSources,
  onClose,
}: {
  existing?: WidgetInstance;
  /** Optional stream pre-selected when launching from Data sources → Streams. */
  initialStreamId?: string;
  connections: ConnectionInstance[];
  streams: DataStream[];
  onSave: (instance: WidgetInstance, newStreams?: DataStream[]) => Promise<void> | void;
  onCreateStream: (stream: DataStream) => Promise<void> | void;
  onOpenDataSources: () => void;
  onClose: () => void;
}) {
  const titleId = useId();
  const widgets = useMemo(() => allWidgets(), []);

  const initialStream = initialStreamId
    ? streams.find((s) => s.id === initialStreamId)
    : undefined;

  const initialWidgetDef = (() => {
    if (existing) return getWidget(existing.widgetType) ?? null;
    if (initialStream) return getWidget(preferredWidgetTypeForStream(initialStream)) ?? null;
    return null;
  })();

  const [widgetDef, setWidgetDef] = useState<WidgetDefinition | null>(initialWidgetDef);
  const [title, setTitle] = useState(existing?.title ?? '');
  const [size, setSize] = useState<WidgetSize>(
    existing?.size ?? initialWidgetDef?.defaultSize ?? { w: 1, h: 1 },
  );
  const [options, setOptions] = useState<Record<string, unknown>>(
    existing?.options ?? { ...(initialWidgetDef?.defaultOptions ?? {}) },
  );
  const [seriesRefs, setSeriesRefs] = useState<SeriesRef[]>(() => {
    if (existing?.bindings.series) return existing.bindings.series.map((s) => ({ ...s }));
    if (initialStream && initialWidgetDef) {
      return defaultBindingsForStream(initialWidgetDef, initialStream).series ?? [];
    }
    return [];
  });
  const [derivedSpecs, setDerivedSpecs] = useState<DerivedSeriesSpec[]>(() =>
    existing?.bindings.derived ? existing.bindings.derived.map((d) => ({ ...d })) : [],
  );
  const [streamIds, setStreamIds] = useState<string[]>(() => {
    if (existing?.bindings.streamIds) return [...existing.bindings.streamIds];
    if (initialStream && initialWidgetDef) {
      return defaultBindingsForStream(initialWidgetDef, initialStream).streamIds ?? [];
    }
    return [];
  });
  const [goalValue, setGoalValue] = useState(existing?.goal ? String(existing.goal.value) : '');
  const [goalDirection, setGoalDirection] = useState<'at-least' | 'at-most'>(
    existing?.goal?.direction ?? 'at-least',
  );

  // Gallery search & import state
  const [galleryQuery, setGalleryQuery] = useState('');
  const [importing, setImporting] = useState(false);
  const [importText, setImportText] = useState('');
  const [importError, setImportError] = useState<string | null>(null);
  const [parsedSnippet, setParsedSnippet] = useState<ParsedSnippet | null>(null);
  const [blueprintResolutions, setBlueprintResolutions] = useState<
    Record<string, BlueprintResolution>
  >({});
  const [pendingNewStreams, setPendingNewStreams] = useState<DataStream[]>([]);

  // Inline "+ New stream…" creation inside Step 2
  const [creatingInlineStream, setCreatingInlineStream] = useState(false);

  // Live snapshot cache for instant formula scalar preview
  const [liveValues, setLiveValues] = useState<Record<string, number>>({});
  const [saving, setSaving] = useState(false);

  // All streams available in this dialog (saved + any pending materialized from import)
  const allAvailableStreams = useMemo(
    () => [...streams, ...pendingNewStreams],
    [streams, pendingNewStreams],
  );

  const filteredWidgets = useMemo(
    () => filterWidgetDefinitions(widgets, galleryQuery),
    [widgets, galleryQuery],
  );
  const templates = useMemo(
    () => buildWidgetTemplates(connections, streams),
    [connections, streams],
  );

  const metricStreams = useMemo(
    () => allAvailableStreams.filter((s) => streamSupportsFacet(s, 'metric')),
    [allAvailableStreams],
  );
  const feedStreams = useMemo(
    () => allAvailableStreams.filter((s) => streamSupportsFacet(s, 'feed')),
    [allAvailableStreams],
  );
  const statusStreams = useMemo(
    () => allAvailableStreams.filter((s) => streamSupportsFacet(s, 'status')),
    [allAvailableStreams],
  );
  const progressStreams = useMemo(
    () => allAvailableStreams.filter((s) => streamSupportsFacet(s, 'progress')),
    [allAvailableStreams],
  );
  const manualStreams = useMemo(
    () => allAvailableStreams.filter((s) => s.connectorId === 'manual'),
    [allAvailableStreams],
  );
  const weatherStreams = useMemo(
    () => allAvailableStreams.filter((s) => s.connectorId === 'open-meteo'),
    [allAvailableStreams],
  );

  // Load cached latest metric values for live formula preview
  useEffect(() => {
    if (seriesRefs.length === 0 || derivedSpecs.length === 0) {
      setLiveValues({});
      return;
    }
    let cancelled = false;
    void (async () => {
      const env: Record<string, number> = {};
      await Promise.all(
        seriesRefs.map(async (ref) => {
          const snap = await getStreamSnapshot(ref.streamId);
          if (!snap) return;
          if (ref.subMetric) {
            const v = snap.metrics?.[ref.subMetric]?.value;
            if (typeof v === 'number' && Number.isFinite(v)) env[ref.alias] = v;
          } else if (typeof snap.metric?.value === 'number' && Number.isFinite(snap.metric.value)) {
            env[ref.alias] = snap.metric.value;
          }
        }),
      );
      if (!cancelled) setLiveValues(env);
    })();
    return () => {
      cancelled = true;
    };
  }, [seriesRefs, derivedSpecs.length]);

  const isMetricSeriesWidget =
    widgetDef?.type === 'stat' ||
    widgetDef?.type === 'chart' ||
    widgetDef?.type === 'scorecard';
  const isMultiStreamWidget =
    widgetDef?.type === 'feed' ||
    widgetDef?.type === 'status' ||
    widgetDef?.type === 'progress';
  const isSingleStreamWidget =
    widgetDef?.type === 'manual' || widgetDef?.type === 'weather';

  function pickWidget(def: WidgetDefinition) {
    setWidgetDef(def);
    setSize(def.defaultSize);
    setOptions({ ...def.defaultOptions });
    setTitle('');
    setDerivedSpecs([]);
    setPendingNewStreams([]);

    if (def.type === 'stat' || def.type === 'chart' || def.type === 'scorecard') {
      const defaultSeries = metricStreams[0]
        ? [{ alias: 'a', streamId: metricStreams[0].id }]
        : [];
      setSeriesRefs(defaultSeries);
      setStreamIds([]);
    } else if (def.type === 'feed') {
      setSeriesRefs([]);
      setStreamIds(feedStreams.slice(0, 3).map((s) => s.id));
    } else if (def.type === 'status') {
      setSeriesRefs([]);
      setStreamIds(statusStreams.slice(0, 3).map((s) => s.id));
    } else if (def.type === 'progress') {
      setSeriesRefs([]);
      setStreamIds(progressStreams.slice(0, 3).map((s) => s.id));
    } else if (def.type === 'manual') {
      setSeriesRefs([]);
      setStreamIds(manualStreams[0] ? [manualStreams[0].id] : []);
    } else if (def.type === 'weather') {
      setSeriesRefs([]);
      setStreamIds(weatherStreams[0] ? [weatherStreams[0].id] : []);
    } else {
      setSeriesRefs([]);
      setStreamIds([]);
    }
  }

  function pickTemplate(tpl: WidgetTemplate) {
    const def = getWidget(tpl.widgetType);
    if (!def) return;
    setWidgetDef(def);
    setTitle(tpl.title ?? '');
    setSize(tpl.size);
    setOptions({ ...def.defaultOptions, ...tpl.options });
    setSeriesRefs(tpl.bindings.series ? tpl.bindings.series.map((s) => ({ ...s })) : []);
    setDerivedSpecs(tpl.bindings.derived ? tpl.bindings.derived.map((d) => ({ ...d })) : []);
    setStreamIds(tpl.bindings.streamIds ? [...tpl.bindings.streamIds] : []);
    setPendingNewStreams([]);
  }

  function handleParseSnippet() {
    try {
      const parsed = parseWidgetSnippet(importText);
      const defaults: Record<string, BlueprintResolution> = {};
      for (const bp of parsed.streamBlueprints) {
        const matchingStream = streams.find(
          (s) => s.connectorId === bp.connectorId && s.streamType === bp.streamType,
        );
        if (matchingStream) {
          defaults[bp.ref] = { mode: 'existing', streamId: matchingStream.id };
        } else {
          const matchingConn = connections.find((c) => c.connectorId === bp.connectorId);
          defaults[bp.ref] = {
            mode: 'create',
            ...(matchingConn ? { connectionId: matchingConn.id } : {}),
            name: bp.name,
          };
        }
      }
      setParsedSnippet(parsed);
      setBlueprintResolutions(defaults);
      setImportError(null);
      // If there are no blueprints (e.g. a Clock snippet), go directly to review.
      if (parsed.streamBlueprints.length === 0) {
        finishSnippetMapping(parsed, defaults);
      }
    } catch (err) {
      setImportError(err instanceof Error ? err.message : String(err));
    }
  }

  function finishSnippetMapping(
    parsed: ParsedSnippet,
    resolutions: Record<string, BlueprintResolution>,
  ) {
    const { newStreams, widget } = materializeSnippet(parsed, resolutions);
    setPendingNewStreams(newStreams);
    setWidgetDef(parsed.widgetDef);
    setTitle(widget.title ?? '');
    setSize(widget.size);
    setOptions({ ...widget.options });
    setSeriesRefs(widget.bindings.series ?? []);
    setDerivedSpecs(widget.bindings.derived ?? []);
    setStreamIds(widget.bindings.streamIds ?? []);
    setGoalValue(widget.goal ? String(widget.goal.value) : '');
    setGoalDirection(widget.goal?.direction ?? 'at-least');
    setImporting(false);
    setParsedSnippet(null);
    setImportText('');
    setImportError(null);
  }

  function addSeriesRow() {
    if (metricStreams.length === 0) {
      setCreatingInlineStream(true);
      return;
    }
    const usedIds = new Set(seriesRefs.map((s) => s.streamId));
    const nextStream = metricStreams.find((s) => !usedIds.has(s.id)) ?? metricStreams[0];
    setSeriesRefs((prev) => [
      ...prev,
      { alias: nextFreeAlias(prev), streamId: nextStream.id },
    ]);
  }

  function addFormula(expression = 'a - b', label = '') {
    const id = `d${derivedSpecs.length + 1}`;
    const defaultLabel =
      label ||
      (expression === 'a - b' && seriesRefs.length >= 2
        ? `${streamNameForRef(seriesRefs[0])} − ${streamNameForRef(seriesRefs[1])}`
        : expression);
    const nextSpec: DerivedSeriesSpec = {
      id,
      label: defaultLabel,
      expression,
      alignment: { kind: 'bucket', interval: 'day', agg: 'last', carryForward: true },
    };
    setDerivedSpecs((prev) => (widgetDef?.type === 'stat' ? [nextSpec] : [...prev, nextSpec]));
  }

  function streamNameForRef(ref: SeriesRef): string {
    if (ref.label?.trim()) return ref.label.trim();
    const st = allAvailableStreams.find((s) => s.id === ref.streamId);
    return st?.name ?? ref.alias;
  }

  async function handleInlineStreamCreated(created: DataStream) {
    await onCreateStream(created);
    setCreatingInlineStream(false);
    if (!widgetDef) return;
    if (isMetricSeriesWidget) {
      setSeriesRefs((prev) => [...prev, { alias: nextFreeAlias(prev), streamId: created.id }]);
    } else if (isMultiStreamWidget) {
      setStreamIds((prev) => (prev.includes(created.id) ? prev : [...prev, created.id]));
    } else if (isSingleStreamWidget) {
      setStreamIds([created.id]);
    }
  }

  const aliases = useMemo(() => seriesRefs.map((s) => s.alias), [seriesRefs]);
  const derivedValidations = useMemo(
    () => derivedSpecs.map((d) => validateExpression(d.expression, aliases)),
    [derivedSpecs, aliases],
  );
  const hasInvalidFormula = derivedValidations.some((v) => !v.valid);

  const canSave = (() => {
    if (!widgetDef || saving || hasInvalidFormula) return false;
    if (widgetDef.type === 'clock') return true;
    if (isMetricSeriesWidget) return seriesRefs.length > 0;
    if (isMultiStreamWidget || isSingleStreamWidget) return streamIds.length > 0;
    return true;
  })();

  const draftBindings: WidgetBindings = useMemo(() => {
    if (isMetricSeriesWidget) {
      return {
        series: seriesRefs,
        ...(derivedSpecs.length > 0 ? { derived: derivedSpecs } : {}),
      };
    }
    if (isMultiStreamWidget || isSingleStreamWidget) {
      return { streamIds };
    }
    return {};
  }, [isMetricSeriesWidget, isMultiStreamWidget, isSingleStreamWidget, seriesRefs, derivedSpecs, streamIds]);

  const draftPlaceholderTitle = widgetDef
    ? widgetDef.defaultTitle(
        {
          id: existing?.id ?? 'draft',
          widgetType: widgetDef.type,
          size,
          options,
          bindings: draftBindings,
        },
        allAvailableStreams,
      )
    : 'Widget';

  async function handleSubmit() {
    if (!widgetDef || !canSave) return;
    setSaving(true);
    try {
      const goalNum = Number(goalValue);
      const supportsGoal =
        widgetDef.type === 'stat' ||
        widgetDef.type === 'manual' ||
        (widgetDef.type === 'chart' && seriesRefs.filter((s) => !s.hidden).length + derivedSpecs.length === 1);
      const goal =
        supportsGoal && goalValue.trim() !== '' && Number.isFinite(goalNum)
          ? { value: goalNum, direction: goalDirection }
          : undefined;

      const instance: WidgetInstance = {
        id: existing?.id ?? newWidgetId(),
        widgetType: widgetDef.type,
        title: title.trim() || undefined,
        size,
        options,
        bindings: draftBindings,
        goal,
      };
      await onSave(instance, pendingNewStreams.length > 0 ? pendingNewStreams : undefined);
      onClose();
    } finally {
      setSaving(false);
    }
  }

  const compatibleMultiStreams =
    widgetDef?.type === 'feed'
      ? feedStreams
      : widgetDef?.type === 'status'
        ? statusStreams
        : progressStreams;

  const compatibleSingleStreams =
    widgetDef?.type === 'manual' ? manualStreams : weatherStreams;

  const dialogClass =
    !widgetDef && !importing
      ? 'dialog widget-dialog widget-picker-dialog'
      : 'dialog widget-dialog widget-builder-dialog';

  const heading = existing
    ? 'Edit widget'
    : parsedSnippet
      ? 'Map imported streams'
      : importing
        ? 'Import widget snippet'
        : creatingInlineStream
          ? 'New data stream'
          : widgetDef
            ? `Configure ${widgetDef.name.toLowerCase()}`
            : 'Add a widget';

  return (
    <ModalDialog className={dialogClass} labelledBy={titleId} onClose={onClose}>
      <div className="dialog-header">
        <h1 id={titleId} className="dialog-title">
          {heading}
        </h1>
        <button type="button" className="icon-button" aria-label="Close" onClick={onClose}>
          ✕
        </button>
      </div>

      {/* Step 1: Visualization-first 9-card gallery + source-aware templates */}
      {!widgetDef && !importing && !parsedSnippet && (
        <div className="provider-picker">
          <search className="provider-picker-tools">
            <div className="provider-search">
              <input
                type="search"
                value={galleryQuery}
                placeholder="Search visualizations (chart, stat, feed, status…)"
                aria-label="Search widgets"
                autoFocus
                onChange={(e) => setGalleryQuery(e.target.value)}
              />
              {galleryQuery && (
                <button
                  type="button"
                  className="provider-search-clear"
                  aria-label="Clear widget search"
                  onClick={() => setGalleryQuery('')}
                >
                  Clear
                </button>
              )}
            </div>
          </search>

          {!galleryQuery && templates.length > 0 && (
            <section className="template-section" aria-label="Quick templates from your streams">
              <div className="template-section-head">
                <strong>Quick starts from your streams</strong>
                <span>Pre-bound &amp; editable</span>
              </div>
              <div className="template-strip">
                {templates.map((tpl) => (
                  <button
                    key={tpl.id}
                    type="button"
                    className="template-card"
                    onClick={() => pickTemplate(tpl)}
                  >
                    <span className="template-icon" aria-hidden="true">
                      {tpl.icon}
                    </span>
                    <span className="template-copy">
                      <strong>{tpl.label}</strong>
                      <span>{tpl.description}</span>
                    </span>
                  </button>
                ))}
              </div>
            </section>
          )}

          <p className="provider-results-count" role="status">
            {filteredWidgets.length === widgets.length
              ? `${widgets.length} visualizations · combine any streams from Data sources`
              : `${filteredWidgets.length} of ${widgets.length} visualizations`}
          </p>

          <div className="provider-picker-results">
            {filteredWidgets.length > 0 ? (
              <div className="provider-grid">
                {filteredWidgets.map((w) => (
                  <button
                    key={w.type}
                    type="button"
                    className="provider-card"
                    onClick={() => pickWidget(w)}
                  >
                    <span className="provider-icon" aria-hidden="true">
                      {w.icon}
                    </span>
                    <span className="provider-name">
                      {w.name}
                      {w.supportsFormulas && <span className="provider-auth">Formulas</span>}
                      {!w.supportsFormulas && w.supportsMultiple && (
                        <span className="provider-auth">Multi-source</span>
                      )}
                    </span>
                    <span className="provider-desc">{w.description}</span>
                  </button>
                ))}
              </div>
            ) : (
              <div className="provider-empty">
                <strong>No visualizations match “{galleryQuery}”</strong>
                <span>Try searching for chart, stat, scorecard, feed, or status.</span>
                <button
                  type="button"
                  className="button-ghost"
                  onClick={() => setGalleryQuery('')}
                >
                  Clear search
                </button>
              </div>
            )}
          </div>

          <div className="import-row">
            <button type="button" className="button-ghost" onClick={() => setImporting(true)}>
              Import a shared widget…
            </button>
            <button
              type="button"
              className="button-ghost"
              onClick={() => {
                onClose();
                onOpenDataSources();
              }}
            >
              Manage data sources…
            </button>
          </div>
        </div>
      )}

      {/* Import step 1: Paste JSON snippet */}
      {!widgetDef && importing && !parsedSnippet && (
        <div className="dialog-body">
          <p className="share-note">
            Paste a Panodash v2 widget snippet. Credentials and account IDs are never included —
            you’ll map each stream blueprint to your own streams or connections before saving.
          </p>
          <textarea
            className="share-code"
            rows={10}
            value={importText}
            placeholder='{"app": "panodash", "kind": "widget", "version": 2, …}'
            onChange={(e) => {
              setImportText(e.target.value);
              setImportError(null);
            }}
            aria-label="Widget snippet"
          />
          {importError && <p className="import-error">{importError}</p>}
          <div className="dialog-actions">
            <button
              type="button"
              className="button-ghost"
              onClick={() => {
                setImporting(false);
                setImportError(null);
              }}
            >
              Back
            </button>
            <button
              type="button"
              className="button-primary"
              disabled={importText.trim() === ''}
              onClick={handleParseSnippet}
            >
              Continue
            </button>
          </div>
        </div>
      )}

      {/* Import step 2: Map stream blueprints to local streams or connections */}
      {!widgetDef && parsedSnippet && (
        <div className="dialog-body">
          <p className="share-note">
            This <strong>{parsedSnippet.widgetDef.name}</strong> uses{' '}
            {parsedSnippet.streamBlueprints.length} data stream
            {parsedSnippet.streamBlueprints.length === 1 ? '' : 's'}. Choose an existing stream or
            create a new one for each blueprint.
          </p>

          <div className="blueprint-map-list">
            {parsedSnippet.streamBlueprints.map((bp) => {
              const connector = getConnector(bp.connectorId);
              const matchingStreams = streams.filter(
                (s) => s.connectorId === bp.connectorId && s.streamType === bp.streamType,
              );
              const matchingConnections = connections.filter(
                (c) => c.connectorId === bp.connectorId,
              );
              const res = blueprintResolutions[bp.ref] ?? { mode: 'create', name: bp.name };
              const selectValue =
                res.mode === 'existing'
                  ? `existing:${res.streamId}`
                  : `create:${res.connectionId ?? ''}`;

              return (
                <div key={bp.ref} className="blueprint-map-row">
                  <div className="blueprint-map-info">
                    <strong>
                      {connector?.icon ? `${connector.icon} ` : ''}
                      {bp.name}
                    </strong>
                    <span className="form-help">
                      {connector?.name ?? bp.connectorId} · {bp.streamType}
                    </span>
                  </div>
                  <select
                    aria-label={`Target for ${bp.name}`}
                    value={selectValue}
                    onChange={(e) => {
                      const val = e.target.value;
                      if (val.startsWith('existing:')) {
                        setBlueprintResolutions((prev) => ({
                          ...prev,
                          [bp.ref]: { mode: 'existing', streamId: val.slice('existing:'.length) },
                        }));
                      } else {
                        const connId = val.slice('create:'.length);
                        setBlueprintResolutions((prev) => ({
                          ...prev,
                          [bp.ref]: {
                            mode: 'create',
                            ...(connId ? { connectionId: connId } : {}),
                            name: bp.name,
                          },
                        }));
                      }
                    }}
                  >
                    {matchingStreams.length > 0 && (
                      <optgroup label="Reuse existing stream">
                        {matchingStreams.map((s) => (
                          <option key={s.id} value={`existing:${s.id}`}>
                            {streamLabelWithConn(s, connections)}
                          </option>
                        ))}
                      </optgroup>
                    )}
                    <optgroup label="Create new stream">
                      {matchingConnections.map((c) => (
                        <option key={c.id} value={`create:${c.id}`}>
                          New stream on {c.name}
                        </option>
                      ))}
                      {(matchingConnections.length === 0 ||
                        connector?.auth.kind === 'none' ||
                        (connector?.auth.kind === 'secret' && !connector.auth.required)) && (
                        <option value="create:">
                          New stream ({connector?.auth.kind === 'none' ? 'built-in' : 'public / connect later'})
                        </option>
                      )}
                    </optgroup>
                  </select>
                </div>
              );
            })}
          </div>

          <div className="dialog-actions">
            <button
              type="button"
              className="button-ghost"
              onClick={() => setParsedSnippet(null)}
            >
              Back
            </button>
            <button
              type="button"
              className="button-primary"
              onClick={() => finishSnippetMapping(parsedSnippet, blueprintResolutions)}
            >
              Review widget
            </button>
          </div>
        </div>
      )}

      {/* Inline "+ New stream…" form launched from inside Widget Builder */}
      {widgetDef && creatingInlineStream && (
        <div className="dialog-body">
          <StreamForm
            connections={connections}
            allowedFacets={widgetDef.acceptedFacets}
            initialConnectorId={
              widgetDef.type === 'manual'
                ? 'manual'
                : widgetDef.type === 'weather'
                  ? 'open-meteo'
                  : undefined
            }
            submitLabel="Create & bind stream"
            onSave={handleInlineStreamCreated}
            onCancel={() => setCreatingInlineStream(false)}
          />
        </div>
      )}

      {/* Step 2: Configure Widget bindings, formulas, options, goal, and size */}
      {widgetDef && !creatingInlineStream && (
        <form
          className="dialog-body"
          onSubmit={(e) => {
            e.preventDefault();
            void handleSubmit();
          }}
        >
          {/* Metric series bindings (Stat, Chart, Scorecard) */}
          {isMetricSeriesWidget && (
            <section className="builder-section">
              <div className="builder-section-head">
                <div>
                  <strong>Data streams</strong>
                  <span className="form-help">
                    Pick one or more metric streams from any account. Each gets an alias (<code>a</code>,{' '}
                    <code>b</code>, …) you can reference in formulas.
                  </span>
                </div>
                <div className="builder-section-actions">
                  <button
                    type="button"
                    className="button-small"
                    onClick={() => setCreatingInlineStream(true)}
                  >
                    + New stream…
                  </button>
                  {seriesRefs.length < 6 && metricStreams.length > 0 && (
                    <button type="button" className="button-small" onClick={addSeriesRow}>
                      + Add source
                    </button>
                  )}
                </div>
              </div>

              {metricStreams.length === 0 ? (
                <div className="builder-empty-callout">
                  <p>No metric streams exist yet. Create a Manual stream or connect a service first.</p>
                  <div className="builder-empty-actions">
                    <button
                      type="button"
                      className="button-primary"
                      onClick={() => setCreatingInlineStream(true)}
                    >
                      + Create a metric stream
                    </button>
                    <button
                      type="button"
                      className="button-ghost"
                      onClick={() => {
                        onClose();
                        onOpenDataSources();
                      }}
                    >
                      Open Data sources…
                    </button>
                  </div>
                </div>
              ) : (
                <div className="series-binding-list">
                  {seriesRefs.map((ref, idx) => {
                    const stream = allAvailableStreams.find((s) => s.id === ref.streamId);
                    const streamDef = stream
                      ? getStreamDefinition(stream.connectorId, stream.streamType)
                      : undefined;
                    const subMetrics = streamDef?.subMetrics ?? [];

                    return (
                      <div key={`${ref.alias}-${idx}`} className="series-binding-row">
                        <span className="alias-pill" title={`Formula alias "${ref.alias}"`}>
                          {ref.alias}
                        </span>
                        <div className="series-binding-controls">
                          <select
                            aria-label={`Stream for alias ${ref.alias}`}
                            value={ref.streamId}
                            onChange={(e) => {
                              const nextId = e.target.value;
                              setSeriesRefs((prev) =>
                                prev.map((item, i) =>
                                  i === idx
                                    ? { ...item, streamId: nextId, subMetric: undefined }
                                    : item,
                                ),
                              );
                            }}
                          >
                            {metricStreams.map((s) => (
                              <option key={s.id} value={s.id}>
                                {streamLabelWithConn(s, connections)}
                              </option>
                            ))}
                          </select>

                          {subMetrics.length > 0 && (
                            <select
                              aria-label={`Metric field for ${ref.alias}`}
                              value={ref.subMetric ?? ''}
                              onChange={(e) => {
                                const sub = e.target.value || undefined;
                                setSeriesRefs((prev) =>
                                  prev.map((item, i) =>
                                    i === idx ? { ...item, subMetric: sub } : item,
                                  ),
                                );
                              }}
                            >
                              <option value="">Primary metric</option>
                              {subMetrics.map((sm) => (
                                <option key={sm.key} value={sm.key}>
                                  {sm.label}
                                </option>
                              ))}
                            </select>
                          )}

                          <input
                            type="text"
                            value={ref.label ?? ''}
                            placeholder="Custom label (optional)"
                            aria-label={`Custom label for ${ref.alias}`}
                            onChange={(e) => {
                              const nextLabel = e.target.value;
                              setSeriesRefs((prev) =>
                                prev.map((item, i) =>
                                  i === idx
                                    ? { ...item, label: nextLabel || undefined }
                                    : item,
                                ),
                              );
                            }}
                          />

                          {widgetDef.type === 'chart' && (
                            <label className="inline-check">
                              <input
                                type="checkbox"
                                checked={!ref.hidden}
                                onChange={(e) => {
                                  const show = e.target.checked;
                                  setSeriesRefs((prev) =>
                                    prev.map((item, i) =>
                                      i === idx ? { ...item, hidden: show ? undefined : true } : item,
                                    ),
                                  );
                                }}
                              />
                              <span>Plot line</span>
                            </label>
                          )}
                        </div>
                        <button
                          type="button"
                          className="icon-button"
                          aria-label={`Remove source ${ref.alias}`}
                          disabled={seriesRefs.length === 1 && derivedSpecs.length === 0}
                          onClick={() =>
                            setSeriesRefs((prev) => prev.filter((_, i) => i !== idx))
                          }
                        >
                          ✕
                        </button>
                      </div>
                    );
                  })}
                </div>
              )}
            </section>
          )}

          {/* Formulas / Derived Series section */}
          {widgetDef.supportsFormulas && seriesRefs.length > 0 && (
            <section className="builder-section">
              <div className="builder-section-head">
                <div>
                  <strong>Formulas (optional)</strong>
                  <span className="form-help">
                    Compare streams over time (e.g. <code>a - b</code>, <code>pctDiff(a, b)</code>,{' '}
                    <code>rollingAvg(a - b, '7d')</code>). Evaluated retroactively over history.
                  </span>
                </div>
                {(widgetDef.type !== 'stat' || derivedSpecs.length === 0) && (
                  <button
                    type="button"
                    className="button-small"
                    onClick={() =>
                      addFormula(seriesRefs.length >= 2 ? 'a - b' : "delta(a, '24h')")
                    }
                  >
                    + Add formula
                  </button>
                )}
              </div>

              {/* Guided one-click presets */}
              <div className="formula-presets" role="group" aria-label="Quick formula presets">
                {FORMULA_PRESETS.filter((p) => seriesRefs.length >= p.minSources).map((preset) => (
                  <button
                    key={preset.id}
                    type="button"
                    className="preset-chip"
                    title={preset.description}
                    onClick={() => addFormula(preset.expression, preset.label)}
                  >
                    {preset.label}
                  </button>
                ))}
              </div>

              {derivedSpecs.length > 0 && (
                <div className="formula-list">
                  {derivedSpecs.map((spec, idx) => {
                    const check = derivedValidations[idx];
                    const previewVal =
                      check?.valid && Object.keys(liveValues).length > 0
                        ? (() => {
                            try {
                              return evaluateScalar(spec.expression, liveValues);
                            } catch {
                              return undefined;
                            }
                          })()
                        : undefined;

                    return (
                      <div key={spec.id} className="formula-row">
                        <div className="formula-row-head">
                          <input
                            type="text"
                            value={spec.label}
                            placeholder="Formula label (e.g. Spread)"
                            aria-label={`Formula ${idx + 1} label`}
                            onChange={(e) => {
                              const nextLabel = e.target.value;
                              setDerivedSpecs((prev) =>
                                prev.map((d, i) => (i === idx ? { ...d, label: nextLabel } : d)),
                              );
                            }}
                          />
                          <button
                            type="button"
                            className="icon-button"
                            aria-label={`Remove formula ${spec.label || idx + 1}`}
                            onClick={() =>
                              setDerivedSpecs((prev) => prev.filter((_, i) => i !== idx))
                            }
                          >
                            ✕
                          </button>
                        </div>

                        <div className="formula-expr-field">
                          <input
                            type="text"
                            className="formula-expr-input"
                            value={spec.expression}
                            placeholder="e.g. a - b"
                            aria-label={`Formula ${idx + 1} expression`}
                            aria-invalid={!check?.valid}
                            autoCorrect="off"
                            autoCapitalize="off"
                            spellCheck={false}
                            onChange={(e) => {
                              const expr = e.target.value;
                              setDerivedSpecs((prev) =>
                                prev.map((d, i) => (i === idx ? { ...d, expression: expr } : d)),
                              );
                            }}
                          />
                          <div className="formula-status">
                            {check && !check.valid ? (
                              <span className="formula-error">{check.error}</span>
                            ) : (
                              <span className="formula-ok">
                                Valid formula
                                {previewVal !== undefined
                                  ? ` · Latest preview: ${Number(previewVal.toFixed(spec.decimals ?? 2))}${spec.unit ? ` ${spec.unit}` : ''}`
                                  : ''}
                              </span>
                            )}
                          </div>
                        </div>

                        <div className="formula-meta-grid">
                          <label className="formula-mini-field">
                            <span>Time alignment</span>
                            <select
                              value={alignmentToKey(spec.alignment)}
                              onChange={(e) => {
                                const mode = keyToAlignment(e.target.value as AlignmentPresetKey);
                                setDerivedSpecs((prev) =>
                                  prev.map((d, i) => (i === idx ? { ...d, alignment: mode } : d)),
                                );
                              }}
                            >
                              {ALIGNMENT_PRESETS.map((p) => (
                                <option key={p.key} value={p.key}>
                                  {p.label}
                                </option>
                              ))}
                            </select>
                          </label>

                          <label className="formula-mini-field">
                            <span>Unit</span>
                            <input
                              type="text"
                              value={spec.unit ?? ''}
                              placeholder="e.g. %, ms"
                              onChange={(e) => {
                                const unit = e.target.value || undefined;
                                setDerivedSpecs((prev) =>
                                  prev.map((d, i) => (i === idx ? { ...d, unit } : d)),
                                );
                              }}
                            />
                          </label>

                          <label className="formula-mini-field">
                            <span>Direction</span>
                            <select
                              value={spec.direction ?? 'neutral'}
                              onChange={(e) => {
                                const direction = e.target.value as
                                  | 'up-good'
                                  | 'down-good'
                                  | 'neutral';
                                setDerivedSpecs((prev) =>
                                  prev.map((d, i) => (i === idx ? { ...d, direction } : d)),
                                );
                              }}
                            >
                              <option value="neutral">Neutral</option>
                              <option value="up-good">Higher is better</option>
                              <option value="down-good">Lower is better</option>
                            </select>
                          </label>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </section>
          )}

          {/* Multi-stream checkbox list (Feed, Status, Progress) */}
          {isMultiStreamWidget && (
            <section className="builder-section">
              <div className="builder-section-head">
                <div>
                  <strong>Bound streams</strong>
                  <span className="form-help">
                    Select one or more compatible streams to combine inside this widget.
                  </span>
                </div>
                <button
                  type="button"
                  className="button-small"
                  onClick={() => setCreatingInlineStream(true)}
                >
                  + New stream…
                </button>
              </div>

              {compatibleMultiStreams.length === 0 ? (
                <div className="builder-empty-callout">
                  <p>No compatible streams configured yet.</p>
                  <div className="builder-empty-actions">
                    <button
                      type="button"
                      className="button-primary"
                      onClick={() => setCreatingInlineStream(true)}
                    >
                      + Create a stream
                    </button>
                    <button
                      type="button"
                      className="button-ghost"
                      onClick={() => {
                        onClose();
                        onOpenDataSources();
                      }}
                    >
                      Open Data sources…
                    </button>
                  </div>
                </div>
              ) : (
                <div className="stream-checklist">
                  {compatibleMultiStreams.map((s) => {
                    const checked = streamIds.includes(s.id);
                    return (
                      <label key={s.id} className="stream-check-item">
                        <input
                          type="checkbox"
                          checked={checked}
                          onChange={(e) => {
                            if (e.target.checked) {
                              setStreamIds((prev) => [...prev, s.id]);
                            } else {
                              setStreamIds((prev) => prev.filter((id) => id !== s.id));
                            }
                          }}
                        />
                        <span>{streamLabelWithConn(s, connections)}</span>
                      </label>
                    );
                  })}
                </div>
              )}

              {widgetDef.type === 'feed' && (
                <div className="formula-meta-grid">
                  <label className="formula-mini-field">
                    <span>Sort order</span>
                    <select
                      value={String(options.sortBy ?? 'newest')}
                      onChange={(e) =>
                        setOptions((prev) => ({ ...prev, sortBy: e.target.value }))
                      }
                    >
                      <option value="newest">Newest first</option>
                      <option value="oldest">Oldest first</option>
                      <option value="urgency">Urgency (red/amber first)</option>
                      <option value="priority">Priority</option>
                    </select>
                  </label>
                  <label className="formula-mini-field">
                    <span>Max items</span>
                    <input
                      type="number"
                      min={3}
                      max={50}
                      value={Number(options.maxItems ?? 10)}
                      onChange={(e) =>
                        setOptions((prev) => ({
                          ...prev,
                          maxItems: Math.max(3, Math.min(50, Number(e.target.value) || 10)),
                        }))
                      }
                    />
                  </label>
                  <label className="inline-check">
                    <input
                      type="checkbox"
                      checked={options.deduplicate !== false}
                      onChange={(e) =>
                        setOptions((prev) => ({ ...prev, deduplicate: e.target.checked }))
                      }
                    />
                    <span>Deduplicate links</span>
                  </label>
                </div>
              )}
            </section>
          )}

          {/* Single-stream picker (Manual, Weather) */}
          {isSingleStreamWidget && (
            <section className="builder-section">
              <div className="builder-section-head">
                <div>
                  <strong>
                    {widgetDef.type === 'manual' ? 'Manual / CSV stream' : 'Open-Meteo weather stream'}
                  </strong>
                  <span className="form-help">
                    {widgetDef.type === 'manual'
                      ? 'Numbers you log here are stored on this stream and can also be plotted in charts or formulas.'
                      : 'Choose an existing Open-Meteo stream or create one for a new city.'}
                  </span>
                </div>
                <button
                  type="button"
                  className="button-small"
                  onClick={() => setCreatingInlineStream(true)}
                >
                  + New stream…
                </button>
              </div>

              {compatibleSingleStreams.length === 0 ? (
                <div className="builder-empty-callout">
                  <p>
                    No {widgetDef.type === 'manual' ? 'manual' : 'weather'} streams yet.
                  </p>
                  <button
                    type="button"
                    className="button-primary"
                    onClick={() => setCreatingInlineStream(true)}
                  >
                    + Create {widgetDef.type === 'manual' ? 'manual' : 'weather'} stream
                  </button>
                </div>
              ) : (
                <div className="form-field">
                  <label htmlFor="single-stream-select">Stream</label>
                  <select
                    id="single-stream-select"
                    value={streamIds[0] ?? ''}
                    onChange={(e) => setStreamIds(e.target.value ? [e.target.value] : [])}
                  >
                    {compatibleSingleStreams.map((s) => (
                      <option key={s.id} value={s.id}>
                        {streamLabelWithConn(s, connections)}
                      </option>
                    ))}
                  </select>
                </div>
              )}
            </section>
          )}

          {/* Clock-specific options */}
          {widgetDef.type === 'clock' && (
            <>
              <div className="form-field">
                <label htmlFor="clock-name">Name for greeting (optional)</label>
                <input
                  id="clock-name"
                  type="text"
                  value={String(options.name ?? '')}
                  placeholder="Alex"
                  onChange={(e) => setOptions((prev) => ({ ...prev, name: e.target.value }))}
                />
              </div>
              <div className="form-field">
                <label htmlFor="clock-format">Time format</label>
                <select
                  id="clock-format"
                  value={String(options.hour12 ?? 'auto')}
                  onChange={(e) => setOptions((prev) => ({ ...prev, hour12: e.target.value }))}
                >
                  <option value="auto">Match system locale</option>
                  <option value="12">12-hour (AM/PM)</option>
                  <option value="24">24-hour</option>
                </select>
              </div>
            </>
          )}

          {/* Chart options */}
          {widgetDef.type === 'chart' && (
            <div className="formula-meta-grid">
              <label className="formula-mini-field">
                <span>Time window</span>
                <select
                  value={Number(options.rangeDays ?? 30)}
                  onChange={(e) =>
                    setOptions((prev) => ({ ...prev, rangeDays: Number(e.target.value) }))
                  }
                >
                  <option value={7}>Last 7 days</option>
                  <option value={30}>Last 30 days</option>
                  <option value={90}>Last 90 days</option>
                  <option value={0}>All history</option>
                </select>
              </label>
              <label className="inline-check">
                <input
                  type="checkbox"
                  checked={Boolean(options.normalize)}
                  onChange={(e) =>
                    setOptions((prev) => ({ ...prev, normalize: e.target.checked }))
                  }
                />
                <span>Index all lines to 100</span>
              </label>
            </div>
          )}

          {/* Title, optional Goal, and Size */}
          <div className="form-field">
            <label htmlFor="cfg-widget-title">Widget title</label>
            <input
              id="cfg-widget-title"
              type="text"
              value={title}
              placeholder={draftPlaceholderTitle}
              onChange={(e) => setTitle(e.target.value)}
            />
          </div>

          {(widgetDef.type === 'stat' ||
            widgetDef.type === 'manual' ||
            (widgetDef.type === 'chart' &&
              seriesRefs.filter((s) => !s.hidden).length + derivedSpecs.length === 1)) && (
            <>
              <div className="form-field">
                <label htmlFor="cfg-widget-goal">Goal (optional)</label>
                <input
                  id="cfg-widget-goal"
                  type="number"
                  step="any"
                  value={goalValue}
                  placeholder="e.g. 8000"
                  onChange={(e) => setGoalValue(e.target.value)}
                />
                <p className="form-help">
                  Draws a goal line on the chart and tracks your daily streak.
                </p>
              </div>
              {goalValue.trim() !== '' && (
                <div className="form-field">
                  <label htmlFor="cfg-widget-goal-dir">A day meets the goal when it’s…</label>
                  <select
                    id="cfg-widget-goal-dir"
                    value={goalDirection}
                    onChange={(e) => setGoalDirection(e.target.value as 'at-least' | 'at-most')}
                  >
                    <option value="at-least">At or above the goal</option>
                    <option value="at-most">At or below the goal</option>
                  </select>
                </div>
              )}
            </>
          )}

          <div className="form-field">
            <label htmlFor="cfg-widget-size">Size</label>
            <select
              id="cfg-widget-size"
              value={`${size.w}x${size.h}`}
              onChange={(e) => {
                const [w, h] = e.target.value.split('x').map(Number);
                setSize({ w, h });
              }}
            >
              {SIZE_PRESETS.map((p) => (
                <option key={p.label} value={`${p.size.w}x${p.size.h}`}>
                  {p.label}
                </option>
              ))}
            </select>
          </div>

          <div className="dialog-actions">
            {!existing && (
              <button
                type="button"
                className="button-ghost"
                onClick={() => {
                  setWidgetDef(null);
                  setPendingNewStreams([]);
                }}
              >
                Back
              </button>
            )}
            <button type="submit" className="button-primary" disabled={!canSave}>
              {saving ? 'Saving…' : existing ? 'Save changes' : 'Add widget'}
            </button>
          </div>
        </form>
      )}
    </ModalDialog>
  );
}
