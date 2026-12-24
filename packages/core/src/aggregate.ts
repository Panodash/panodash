import type {
  DataStream,
  FeedRecord,
  ProgressReading,
  SemanticTone,
  StatusReading,
  StreamSnapshot,
} from '@panodash/widget-sdk';

export type FeedSortMode = 'newest' | 'oldest' | 'urgency' | 'priority';

export interface StreamSnapshotEntry {
  stream: DataStream;
  connectionName?: string;
  snapshot: StreamSnapshot | null;
}

const TONE_URGENCY: Record<SemanticTone, number> = {
  danger: 0,
  warning: 1,
  neutral: 2,
  good: 3,
};

/**
 * Merge feed items from 1..N streams into a single unified feed, attributing
 * every row to its source stream, optionally deduplicating by URL/id, and
 * sorting by timestamp, urgency, or priority.
 */
export function mergeFeedSnapshots(
  entries: StreamSnapshotEntry[],
  options: { sort?: FeedSortMode; maxItems?: number; deduplicate?: boolean } = {},
): { items: FeedRecord[]; totalCount: number } {
  const sort = options.sort ?? 'newest';
  const maxItems = Math.max(1, options.maxItems ?? 12);
  const deduplicate = options.deduplicate !== false;

  const combined: FeedRecord[] = [];
  const seen = new Set<string>();
  let totalCount = 0;

  for (const { stream, connectionName, snapshot } of entries) {
    if (!snapshot) continue;
    if (typeof snapshot.metric?.value === 'number' && Number.isFinite(snapshot.metric.value)) {
      totalCount += snapshot.metric.value;
    } else if (snapshot.feed) {
      totalCount += snapshot.feed.length;
    }
    const sourceLabel = connectionName ? `${connectionName} · ${stream.name}` : stream.name;
    for (const item of snapshot.feed ?? []) {
      const dedupeKey = item.url || `${stream.id}:${item.id}`;
      if (deduplicate && seen.has(dedupeKey)) continue;
      seen.add(dedupeKey);
      combined.push({
        ...item,
        id: `${stream.id}:${item.id}`,
        sourceName: item.sourceName ?? sourceLabel,
        sourceStreamId: stream.id,
      });
    }
  }

  combined.sort((a, b) => {
    if (sort === 'urgency') {
      const ta = TONE_URGENCY[a.tone ?? 'neutral'];
      const tb = TONE_URGENCY[b.tone ?? 'neutral'];
      if (ta !== tb) return ta - tb;
      return (a.timestamp ?? Infinity) - (b.timestamp ?? Infinity);
    }
    if (sort === 'priority') {
      const pa = a.priority ?? 999;
      const pb = b.priority ?? 999;
      if (pa !== pb) return pa - pb;
      return (a.timestamp ?? Infinity) - (b.timestamp ?? Infinity);
    }
    if (sort === 'oldest') {
      return (a.timestamp ?? Infinity) - (b.timestamp ?? Infinity);
    }
    // Default: newest first
    return (b.timestamp ?? 0) - (a.timestamp ?? 0);
  });

  return { items: combined.slice(0, maxItems), totalCount };
}

export interface AggregatedStatus {
  overall: SemanticTone;
  counts: Record<SemanticTone, number>;
  items: { stream: DataStream; connectionName?: string; status: StatusReading }[];
}

export function aggregateStatusSnapshots(entries: StreamSnapshotEntry[]): AggregatedStatus {
  const counts: Record<SemanticTone, number> = { good: 0, warning: 0, danger: 0, neutral: 0 };
  const items: { stream: DataStream; connectionName?: string; status: StatusReading }[] = [];

  for (const { stream, connectionName, snapshot } of entries) {
    if (!snapshot?.status) continue;
    counts[snapshot.status.state] += 1;
    items.push({ stream, connectionName, status: snapshot.status });
  }

  items.sort((a, b) => TONE_URGENCY[a.status.state] - TONE_URGENCY[b.status.state]);

  const overall: SemanticTone =
    counts.danger > 0
      ? 'danger'
      : counts.warning > 0
        ? 'warning'
        : counts.good > 0
          ? 'good'
          : 'neutral';

  return { overall, counts, items };
}

export function aggregateProgressSnapshots(
  entries: StreamSnapshotEntry[],
): { stream: DataStream; connectionName?: string; progress: ProgressReading }[] {
  const items: { stream: DataStream; connectionName?: string; progress: ProgressReading }[] = [];
  for (const { stream, connectionName, snapshot } of entries) {
    if (!snapshot?.progress) continue;
    items.push({ stream, connectionName, progress: snapshot.progress });
  }
  items.sort((a, b) => TONE_URGENCY[a.progress.tone ?? 'neutral'] - TONE_URGENCY[b.progress.tone ?? 'neutral']);
  return items;
}
