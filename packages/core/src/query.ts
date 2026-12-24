import {
  seriesKeyFor,
  type DashboardSettings,
  type FeedRecord,
  type ProgressReading,
  type ResolvedSeries,
  type Sample,
  type StatusReading,
  type StreamSnapshot,
  type WidgetInstance,
  type WidgetStreamState,
} from '@panodash/widget-sdk';
import { getStreamDefinition } from '@panodash/widget-sdk/registry';
import {
  aggregateProgressSnapshots,
  aggregateStatusSnapshots,
  mergeFeedSnapshots,
  type FeedSortMode,
} from './aggregate';
import { evaluateDerivedSeries } from './expressions';
import { getSamples } from './history';
import type { Point } from './series';
import { findConnection, findStream, getStreamSnapshot, widgetReferencedStreamIds } from './storage';

export interface WidgetDataLoaders {
  loadSnapshot: (streamId: string) => Promise<StreamSnapshot | undefined>;
  loadSamples: (seriesKey: string, since: number) => Promise<Sample[]>;
}

const DEFAULT_LOADERS: WidgetDataLoaders = {
  loadSnapshot: getStreamSnapshot,
  loadSamples: getSamples,
};

export interface ResolvedWidgetData {
  streams: WidgetStreamState[];
  series: ResolvedSeries[];
  feedItems: FeedRecord[];
  feedTotalCount: number;
  statuses: { stream: WidgetStreamState['stream']; connectionName?: string; status: StatusReading }[];
  progresses: { stream: WidgetStreamState['stream']; connectionName?: string; progress: ProgressReading }[];
}

const DEFAULT_RANGE_MS = 30 * 24 * 60 * 60 * 1000;

/**
 * Append a live snapshot reading to the in-memory sample list if it is newer
 * than the latest persisted IndexedDB sample (e.g. inside the 4-minute dedupe
 * gap) so derived formulas immediately reflect fresh fetches.
 */
function withLivePoint(samples: Sample[], seriesKey: string, value?: number, fetchedAt?: number): Sample[] {
  if (value === undefined || !Number.isFinite(value) || !fetchedAt) return samples;
  const last = samples[samples.length - 1];
  if (!last || fetchedAt > last.t) {
    return [...samples, { seriesKey, t: fetchedAt, value }];
  }
  return samples;
}

/**
 * Resolve all streams, raw metric series, derived formula series, merged feeds,
 * statuses, and progress items for a widget. Pure with injectable loaders so
 * complex multi-account / multi-source scenarios stay unit-testable.
 */
export async function resolveWidgetData(
  instance: WidgetInstance,
  settings: DashboardSettings,
  options: { rangeMs?: number; now?: number; loaders?: WidgetDataLoaders } = {},
): Promise<ResolvedWidgetData> {
  const loaders = options.loaders ?? DEFAULT_LOADERS;
  const now = options.now ?? Date.now();
  const rangeMs = options.rangeMs ?? DEFAULT_RANGE_MS;
  const since = rangeMs === 0 ? 0 : now - rangeMs;

  const referencedIds = widgetReferencedStreamIds(instance);
  const rawStates = await Promise.all(
    referencedIds.map(async (id): Promise<WidgetStreamState | null> => {
      const stream = findStream(settings, id);
      if (!stream) return null;
      const connection = findConnection(settings, stream.connectionId);
      const snapshot = (await loaders.loadSnapshot(stream.id)) ?? null;
      return { stream, connection, snapshot };
    }),
  );
  const streamStates: WidgetStreamState[] = rawStates.filter(
    (entry): entry is WidgetStreamState => entry !== null,
  );

  const stateById = new Map(streamStates.map((entry) => [entry.stream.id, entry]));

  // 1. Resolve raw SeriesRef bindings (plus fallback for manual/weather single-stream widgets).
  const seriesRefs = instance.bindings.series ?? [];
  const rawSeriesByAlias: Record<string, Point[]> = {};
  const resolvedSeries: ResolvedSeries[] = [];

  for (const ref of seriesRefs) {
    const state = stateById.get(ref.streamId);
    const key = seriesKeyFor(ref.streamId, ref.subMetric);
    let samples = await loaders.loadSamples(key, since);
    if (samples.length === 0 && since > 0) {
      samples = await loaders.loadSamples(key, 0);
    }

    const reading = ref.subMetric
      ? state?.snapshot?.metrics?.[ref.subMetric]
      : state?.snapshot?.metric;
    const streamDef = state
      ? getStreamDefinition(state.stream.connectorId, state.stream.streamType)
      : undefined;
    const subSpec = ref.subMetric
      ? streamDef?.subMetrics?.find((m) => m.key === ref.subMetric)
      : undefined;

    const liveSamples = withLivePoint(
      samples,
      key,
      reading?.value,
      !state?.snapshot?.error ? state?.snapshot?.fetchedAt : undefined,
    );

    rawSeriesByAlias[ref.alias] = liveSamples.map((s) => ({ t: s.t, value: s.value }));

    const latestSample = liveSamples[liveSamples.length - 1];
    const value = reading?.value ?? latestSample?.value;
    const defaultLabel = state
      ? subSpec
        ? `${state.stream.name} · ${subSpec.label}`
        : state.stream.name
      : 'Removed stream';

    resolvedSeries.push({
      id: key,
      alias: ref.alias,
      label: ref.label?.trim() || defaultLabel,
      streamId: ref.streamId,
      subMetric: ref.subMetric,
      connectionName: state?.connection?.name,
      hidden: ref.hidden,
      value,
      display: reading?.display,
      unit: reading?.unit ?? subSpec?.unit ?? (typeof state?.stream.config.unit === 'string' && state.stream.config.unit.trim() ? state.stream.config.unit.trim() : undefined),
      decimals: reading?.decimals ?? subSpec?.decimals,
      direction: reading?.direction ?? subSpec?.direction,
      color: ref.color,
      samples: liveSamples,
      error: state ? state.snapshot?.error : 'Bound data stream was removed',
      errorCode: state ? state.snapshot?.errorCode : 'parse',
    });
  }

  // Also load samples for streamIds-bound numeric widgets (manual, weather).
  if (seriesRefs.length === 0 && (instance.widgetType === 'manual' || instance.widgetType === 'weather')) {
    for (const id of instance.bindings.streamIds ?? []) {
      const state = stateById.get(id);
      if (!state) continue;
      let samples = await loaders.loadSamples(id, since);
      if (samples.length === 0 && since > 0) {
        samples = await loaders.loadSamples(id, 0);
      }
      const reading = state.snapshot?.metric;
      const liveSamples = withLivePoint(
        samples,
        id,
        reading?.value,
        !state.snapshot?.error ? state.snapshot?.fetchedAt : undefined,
      );
      const latest = liveSamples[liveSamples.length - 1];
      resolvedSeries.push({
        id,
        label: state.stream.name,
        streamId: id,
        connectionName: state.connection?.name,
        value: reading?.value ?? latest?.value,
        display: reading?.display,
        unit: reading?.unit ?? (typeof state.stream.config.unit === 'string' && state.stream.config.unit.trim() ? state.stream.config.unit.trim() : undefined),
        decimals: reading?.decimals,
        direction: reading?.direction,
        samples: liveSamples,
        error: state.snapshot?.error,
        errorCode: state.snapshot?.errorCode,
      });
    }
  }

  // 2. Evaluate derived formula series retroactively over aligned historical samples.
  for (const derived of instance.bindings.derived ?? []) {
    const samples = evaluateDerivedSeries(derived, rawSeriesByAlias);
    const latest = samples[samples.length - 1];
    resolvedSeries.push({
      id: derived.id,
      label: derived.label.trim() || derived.expression,
      derived: true,
      expression: derived.expression,
      value: latest?.value,
      unit: derived.unit || undefined,
      decimals: derived.decimals,
      direction: derived.direction,
      color: derived.color,
      samples,
    });
  }

  // 3. Resolve merged feeds, statuses, and progress items for streamIds bindings.
  const boundEntries = (instance.bindings.streamIds ?? [])
    .map((id) => stateById.get(id))
    .filter((entry): entry is WidgetStreamState => entry !== undefined)
    .map((entry) => ({
      stream: entry.stream,
      connectionName: entry.connection?.name,
      snapshot: entry.snapshot,
    }));

  const sortBy = (instance.options.sortBy as FeedSortMode | undefined) ?? 'newest';
  const maxItems = Math.max(1, Number(instance.options.maxItems) || 10);
  const deduplicate = instance.options.deduplicate !== false;

  const mergedFeed = mergeFeedSnapshots(boundEntries, { sort: sortBy, maxItems, deduplicate });
  const aggStatus = aggregateStatusSnapshots(boundEntries);
  const aggProgress = aggregateProgressSnapshots(boundEntries);

  return {
    streams: streamStates,
    series: resolvedSeries,
    feedItems: mergedFeed.items,
    feedTotalCount: mergedFeed.totalCount,
    statuses: aggStatus.items,
    progresses: aggProgress,
  };
}
