import type { ComponentType } from 'react';

export type ThemeMode = 'system' | 'light' | 'dark';

export interface BrandColors {
  ink950: string;
  ink900: string;
  ink800: string;
  ink700: string;
  ink600: string;
  ink500: string;
  mist400: string;
  mist300: string;
  mist200: string;
  mist100: string;
  signal500: string;
  signal600: string;
  signal700: string;
  alert500: string;
  amber500: string;
  cyan500: string;
  violet500: string;
}

/** Grid footprint in cells. The dashboard grid is 4 columns wide on desktop. */
export interface WidgetSize {
  w: number;
  h: number;
}

/** An optional target for a metric: draws a goal line on its chart and
 *  powers the streak counter (consecutive days meeting the goal). */
export interface Goal {
  value: number;
  direction: 'at-least' | 'at-most';
}

/** Direction semantics for delta coloring: is a rising number good news? */
export type Direction = 'up-good' | 'down-good' | 'neutral';

export type SemanticTone = 'neutral' | 'good' | 'warning' | 'danger';

/**
 * Declarative config schema — connection and stream forms render from this,
 * so connector authors never write settings UI.
 */
export type ConfigField = {
  key: string;
  label: string;
  help?: string;
  required?: boolean;
  placeholder?: string;
  /** Free-text fields that may carry credentials (e.g. custom headers).
   *  Stripped from shared snippets like password fields are. */
  sensitive?: boolean;
  /** Show this field only when another config value matches. Hidden fields
   *  are exempt from required validation. */
  visibleWhen?: { key: string; equals: string };
} & (
  | { type: 'text' | 'url' | 'password' | 'textarea' }
  | { type: 'number'; min?: number; max?: number; step?: number }
  | { type: 'select'; options: { value: string; label: string }[] }
  | { type: 'checkbox' }
);

/** A named partial config offered as a one-click starting point. */
export interface ConfigPreset {
  label: string;
  config: Record<string, unknown>;
}

// ============================================================================
// Connectors & Multi-Account Connections
// ============================================================================

export type ConnectorCategory = 'developer' | 'google' | 'health' | 'productivity' | 'general';

/** Visual grouping for related connectors (e.g. the 8 Google services). */
export interface ConnectorGroup {
  id: string;
  name: string;
  icon: string;
  description?: string;
}

/** A user-created named instance of a connector (supports N accounts per service). */
export interface ConnectionInstance {
  id: string;
  connectorId: string;
  name: string;
  /** Non-secret connection settings only (e.g. self-hosted GitLab origin, OAuth mode). */
  config: Record<string, unknown>;
  createdAt: number;
}

export type AuthStrategy =
  | { kind: 'none' }
  | {
      kind: 'secret';
      secretLabel: string;
      placeholder?: string;
      required?: boolean;
      help?: string;
    }
  | {
      kind: 'oauth-pkce';
      setupNote: () => string;
      connect: (connection: ConnectionInstance) => Promise<void>;
    }
  | {
      kind: 'oauth-confidential';
      /** Bridge-core provider ID (e.g. 'whoop', 'withings', 'google-sheets', 'gmail'). */
      bridgeProviderId: string;
      setupNote: () => string;
      /** Notes shown for restricted or specialized services (e.g. Gmail CASA scope). */
      scopeNote?: string;
      connectOwnApp: (
        connection: ConnectionInstance,
        creds: { clientId: string; clientSecret: string },
      ) => Promise<void>;
    };

export interface ConnectionContext {
  connection?: ConnectionInstance;
  /** Reads the saved secret (`secret:<connectionId>`) if present. */
  getSecret: () => Promise<string | undefined>;
  /** Optional abort signal bound to the current refresh/test budget. */
  signal?: AbortSignal;
  /** Optional timeout-bounded fetch provided by the runtime. */
  fetch?: typeof fetch;
}

// ============================================================================
// Data Streams & Canonical Payloads
// ============================================================================

export type StreamFacet = 'metric' | 'feed' | 'status' | 'progress';

export interface MetricReading {
  value: number;
  display?: string;
  unit?: string;
  decimals?: number;
  direction?: Direction;
}

/** A standardized item in any feed-producing stream (PRs, tasks, events, RSS). */
export interface FeedRecord {
  id: string;
  title: string;
  url?: string;
  subtitle?: string;
  badge?: string;
  tone?: SemanticTone;
  /** Epoch ms for chronological sorting across merged streams. */
  timestamp?: number;
  /** Lower number = higher urgency when sorting merged queues by priority. */
  priority?: number;
  /** Populated by multi-source feed aggregators to attribute each row. */
  sourceName?: string;
  sourceStreamId?: string;
}

export interface StatusReading {
  state: SemanticTone;
  label: string;
  detail?: string;
  url?: string;
}

export interface ProgressReading {
  completed: number;
  total: number;
  percent: number;
  label: string;
  dueLabel?: string;
  tone?: SemanticTone;
  url?: string;
}

export type StreamErrorCode = 'permission' | 'http' | 'parse' | 'network' | 'auth' | 'activation';

/** Latest fetched state of a DataStream, cached in chrome.storage.local. */
export interface StreamSnapshot {
  streamId: string;
  fetchedAt: number;
  metric?: MetricReading;
  /** Optional named sub-metrics produced by the same poll (e.g. views, visitors, median, p90). */
  metrics?: Record<string, MetricReading>;
  feed?: FeedRecord[];
  status?: StatusReading;
  progress?: ProgressReading;
  /** Optional connector-specific metadata (e.g. Open-Meteo WMO code, hi/lo, wind). */
  meta?: Record<string, unknown>;
  /** Set when the last refresh failed; previous good values are preserved. */
  error?: string;
  errorCode?: StreamErrorCode;
}

export type StreamFetchResult = Omit<StreamSnapshot, 'streamId'>;

export interface SubMetricSpec {
  key: string;
  label: string;
  unit?: string;
  decimals?: number;
  direction?: Direction;
}

/** A user-configured, independently polled & recorded data stream. */
export interface DataStream {
  id: string;
  connectorId: string;
  streamType: string;
  connectionId?: string;
  name: string;
  config: Record<string, unknown>;
  /** Poll cadence in minutes; 0 = push/manual-only (never polled). */
  pollMinutes: number;
  paused?: boolean;
  createdAt: number;
}

export interface StreamFetchContext extends ConnectionContext {
  stream: DataStream;
}

/** Declarative definition of one stream type exposed by a Connector. */
export interface StreamDefinition {
  id: string;
  name: string;
  description: string;
  facets: StreamFacet[];
  subMetrics?: SubMetricSpec[];
  /** Checked by default in post-connect quick-add stream pickers. */
  quickAddDefault?: boolean;
  configFields: ConfigField[];
  defaultConfig: Record<string, unknown>;
  presets?: ConfigPreset[];
  defaultName: (config: Record<string, unknown>, connection?: ConnectionInstance) => string;
  defaultPollMinutes: number;
  permissionOrigins?: (config: Record<string, unknown>, connection?: ConnectionInstance) => string[];
  fetch?: (ctx: StreamFetchContext) => Promise<StreamFetchResult>;
}

/**
 * A pure, DOM-free integration plugin. Registered in `@panodash/connectors`.
 * Contains authentication metadata and stream definitions — zero React UI.
 */
export interface ConnectorDefinition {
  id: string;
  name: string;
  category: ConnectorCategory;
  group?: ConnectorGroup;
  description: string;
  icon: string;
  auth: AuthStrategy;
  configFields: ConfigField[];
  defaultConfig: Record<string, unknown>;
  permissionOrigins?: (config: Record<string, unknown>) => string[];
  testConnection?: (ctx: ConnectionContext) => Promise<{ ok: boolean; detail?: string }>;
  streams: StreamDefinition[];
}

// ============================================================================
// Time-Series Samples & Multi-Source Querying
// ============================================================================

/** One point in a stream's local time series (stored in IndexedDB). */
export interface Sample {
  /** `<streamId>` for a primary metric, or `<streamId>:<subMetric>` for a sub-metric. */
  seriesKey: string;
  t: number;
  value: number;
}

export function seriesKeyFor(streamId: string, subMetric?: string): string {
  return subMetric ? `${streamId}:${subMetric}` : streamId;
}

export function parseSeriesKey(seriesKey: string): { streamId: string; subMetric?: string } {
  const idx = seriesKey.indexOf(':');
  if (idx < 0) return { streamId: seriesKey };
  return {
    streamId: seriesKey.slice(0, idx),
    subMetric: seriesKey.slice(idx + 1) || undefined,
  };
}

/** Reference to a raw metric series (primary or sub-metric of a DataStream). */
export interface SeriesRef {
  /** Short identifier used in derived expressions (e.g. 'a', 'b', 'c'). */
  alias: string;
  streamId: string;
  subMetric?: string;
  label?: string;
  color?: string;
  /** When true, the series is fetched for formulas but hidden from chart rendering. */
  hidden?: boolean;
}

export type BucketInterval = 'hour' | 'day' | 'week';
export type BucketAgg = 'last' | 'avg' | 'sum' | 'max' | 'min';

export type AlignmentMode =
  | {
      kind: 'bucket';
      interval: BucketInterval;
      agg: BucketAgg;
      carryForward?: boolean;
    }
  | {
      kind: 'carry-forward';
      maxGapMs?: number;
    }
  | {
      kind: 'interpolate';
      maxGapMs?: number;
    };

/** A dynamically evaluated multi-source or transformed time series. */
export interface DerivedSeriesSpec {
  id: string;
  label: string;
  /** CSP-safe expression referencing SeriesRef aliases (e.g. "a - b", "pctDiff(a, b)"). */
  expression: string;
  alignment: AlignmentMode;
  unit?: string;
  decimals?: number;
  direction?: Direction;
  color?: string;
}

export interface WidgetBindings {
  /** Metric series bound to stat, chart, scorecard, or progress widgets. */
  series?: SeriesRef[];
  /** Formula / transformed series evaluated over aligned `series` inputs. */
  derived?: DerivedSeriesSpec[];
  /** Stream IDs bound to feed, status, progress, manual, or weather widgets. */
  streamIds?: string[];
}

// ============================================================================
// Pure Visualization Widgets & Dashboard Settings
// ============================================================================

export interface WidgetInstance {
  id: string;
  widgetType: string;
  title?: string;
  size: WidgetSize;
  options: Record<string, unknown>;
  bindings: WidgetBindings;
  goal?: Goal;
}

export interface ResolvedSeries {
  id: string;
  alias?: string;
  label: string;
  streamId?: string;
  subMetric?: string;
  connectionName?: string;
  derived?: boolean;
  expression?: string;
  hidden?: boolean;
  value?: number;
  display?: string;
  unit?: string;
  decimals?: number;
  direction?: Direction;
  color?: string;
  samples: Sample[];
  error?: string;
  errorCode?: StreamErrorCode;
}

export interface WidgetStreamState {
  stream: DataStream;
  connection?: ConnectionInstance;
  snapshot: StreamSnapshot | null;
}

export interface WidgetComponentProps {
  instance: WidgetInstance;
  streams: WidgetStreamState[];
  series: ResolvedSeries[];
  feedItems: FeedRecord[];
  statuses: { stream: DataStream; connectionName?: string; status: StatusReading }[];
  progresses: { stream: DataStream; connectionName?: string; progress: ProgressReading }[];
  refresh: () => void;
  recordValue: (streamId: string, value: number) => Promise<void>;
  updateStreamConfig: (streamId: string, patch: Record<string, unknown>) => Promise<void>;
  openDataSources: (connectionId?: string) => void;
}

export interface WidgetDefinition {
  type: string;
  name: string;
  description: string;
  icon: string;
  /** Stream facets this visualization can bind to (empty for standalone utilities like clock). */
  acceptedFacets: StreamFacet[];
  /** True when the widget can combine 2+ streams. */
  supportsMultiple: boolean;
  /** True when the widget supports derived expressions across metric streams. */
  supportsFormulas?: boolean;
  defaultSize: WidgetSize;
  defaultOptions: Record<string, unknown>;
  defaultTitle: (instance: WidgetInstance, streams: DataStream[]) => string;
  component: ComponentType<WidgetComponentProps>;
}

export interface DashboardSettings {
  version: 2;
  theme: ThemeMode;
  colors: BrandColors;
  bridgeUrl?: string;
  connections: ConnectionInstance[];
  streams: DataStream[];
  widgets: WidgetInstance[];
}
