import type {
  AlignmentMode,
  ConfigField,
  DataStream,
  DerivedSeriesSpec,
  Goal,
  SeriesRef,
  WidgetBindings,
  WidgetDefinition,
  WidgetInstance,
} from '@panodash/widget-sdk';
import { getStreamDefinition, getWidget } from '@panodash/widget-sdk/registry';
import { newStreamId, newWidgetId, widgetReferencedStreamIds } from './storage';

/**
 * Portable multi-source widget sharing (v2): exports a widget along with
 * sanitized stream blueprints (zero credentials, zero connection IDs).
 * Recipients map each blueprint to one of their own existing streams or
 * connections before saving.
 */

export interface StreamBlueprint {
  ref: string;
  connectorId: string;
  streamType: string;
  name: string;
  config: Record<string, unknown>;
  pollMinutes: number;
}

export interface WidgetSnippet {
  app: 'panodash';
  kind: 'widget';
  version: 2;
  widget: {
    widgetType: string;
    title?: string;
    size: { w: number; h: number };
    options: Record<string, unknown>;
    bindings: WidgetBindings;
    goal?: Goal;
  };
  streamBlueprints: StreamBlueprint[];
}

export interface ParsedSnippet {
  widgetDef: WidgetDefinition;
  widget: Omit<WidgetInstance, 'id'>;
  streamBlueprints: StreamBlueprint[];
}

export type BlueprintResolution =
  | { mode: 'existing'; streamId: string }
  | { mode: 'create'; connectionId?: string; name?: string };

const MAX_W = 4;
const MAX_H = 2;
const MAX_TITLE = 80;

/** Rebuild a config from defaults + only non-sensitive declared fields. */
export function sanitizeFieldsConfig(
  fields: ConfigField[],
  defaults: Record<string, unknown>,
  raw: Record<string, unknown> | undefined,
): Record<string, unknown> {
  const out: Record<string, unknown> = { ...defaults };
  if (!raw) return out;
  for (const field of fields) {
    if (field.type === 'password' || field.sensitive) continue;
    const value = raw[field.key];
    if (value === undefined || value === null) continue;
    switch (field.type) {
      case 'number': {
        const n = Number(value);
        if (Number.isFinite(n)) out[field.key] = n;
        break;
      }
      case 'select': {
        const s = String(value);
        if (field.options.some((opt) => opt.value === s)) out[field.key] = s;
        break;
      }
      case 'checkbox': {
        out[field.key] = Boolean(value);
        break;
      }
      default:
        out[field.key] = String(value);
    }
  }
  return out;
}

function clamp(n: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, n));
}

function sanitizeGoal(raw: unknown): Goal | undefined {
  const g = raw as { value?: unknown; direction?: unknown } | undefined;
  if (!g || typeof g.value !== 'number' || !Number.isFinite(g.value)) return undefined;
  return {
    value: g.value,
    direction: g.direction === 'at-most' ? 'at-most' : 'at-least',
  };
}

function sanitizeAlignment(raw: unknown): AlignmentMode {
  const a = raw as Record<string, unknown> | undefined;
  if (a?.kind === 'bucket') {
    const interval = a.interval === 'hour' || a.interval === 'week' ? a.interval : 'day';
    const agg =
      a.agg === 'avg' || a.agg === 'sum' || a.agg === 'max' || a.agg === 'min' ? a.agg : 'last';
    return { kind: 'bucket', interval, agg, carryForward: a.carryForward !== false };
  }
  if (a?.kind === 'interpolate') {
    const maxGapMs =
      typeof a.maxGapMs === 'number' && Number.isFinite(a.maxGapMs) && a.maxGapMs > 0
        ? a.maxGapMs
        : undefined;
    return maxGapMs ? { kind: 'interpolate', maxGapMs } : { kind: 'interpolate' };
  }
  const maxGapMs =
    typeof a?.maxGapMs === 'number' && Number.isFinite(a.maxGapMs) && a.maxGapMs > 0
      ? a.maxGapMs
      : undefined;
  return maxGapMs ? { kind: 'carry-forward', maxGapMs } : { kind: 'carry-forward' };
}

function sanitizeOptions(
  defaults: Record<string, unknown>,
  raw: Record<string, unknown> | undefined,
): Record<string, unknown> {
  const out: Record<string, unknown> = { ...defaults };
  if (!raw || typeof raw !== 'object') return out;
  for (const [k, v] of Object.entries(raw)) {
    if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') {
      out[k] = v;
    }
  }
  return out;
}

/** Export a widget and its referenced streams into a secret-stripped portable JSON snippet. */
export function widgetToSnippet(instance: WidgetInstance, streams: DataStream[]): WidgetSnippet {
  const widgetDef = getWidget(instance.widgetType);
  if (!widgetDef) throw new Error(`Unknown widget type '${instance.widgetType}'`);

  const refByStreamId = new Map<string, string>();
  const streamBlueprints: StreamBlueprint[] = [];
  const referenced = widgetReferencedStreamIds(instance);

  for (const streamId of referenced) {
    const stream = streams.find((s) => s.id === streamId);
    if (!stream) continue;
    const streamDef = getStreamDefinition(stream.connectorId, stream.streamType);
    if (!streamDef) continue;
    const ref = `s${streamBlueprints.length + 1}`;
    refByStreamId.set(stream.id, ref);
    streamBlueprints.push({
      ref,
      connectorId: stream.connectorId,
      streamType: stream.streamType,
      name: stream.name.slice(0, MAX_TITLE),
      config: sanitizeFieldsConfig(streamDef.configFields, streamDef.defaultConfig, stream.config),
      pollMinutes: stream.pollMinutes,
    });
  }

  const bindings: WidgetBindings = {};
  if (instance.bindings.series) {
    bindings.series = instance.bindings.series
      .filter((s) => refByStreamId.has(s.streamId))
      .map((s) => ({
        alias: s.alias,
        streamId: refByStreamId.get(s.streamId)!,
        ...(s.subMetric ? { subMetric: s.subMetric } : {}),
        ...(s.label ? { label: s.label } : {}),
        ...(s.color ? { color: s.color } : {}),
        ...(s.hidden ? { hidden: true } : {}),
      }));
  }
  if (instance.bindings.derived) {
    bindings.derived = instance.bindings.derived.map((d) => ({ ...d }));
  }
  if (instance.bindings.streamIds) {
    bindings.streamIds = instance.bindings.streamIds
      .filter((id) => refByStreamId.has(id))
      .map((id) => refByStreamId.get(id)!);
  }

  return {
    app: 'panodash',
    kind: 'widget',
    version: 2,
    widget: {
      widgetType: instance.widgetType,
      title: instance.title,
      size: { w: instance.size.w, h: instance.size.h },
      options: sanitizeOptions(widgetDef.defaultOptions, instance.options),
      bindings,
      goal: instance.goal ? { ...instance.goal } : undefined,
    },
    streamBlueprints,
  };
}

/** Parse and sanitize a pasted v2 widget snippet without creating any records yet. */
export function parseWidgetSnippet(text: string): ParsedSnippet {
  let payload: unknown;
  try {
    payload = JSON.parse(text);
  } catch {
    throw new Error('That doesn’t look like JSON — paste the whole snippet.');
  }
  const p = payload as Partial<WidgetSnippet> | null;
  const widget = p?.widget;
  if (p?.app !== 'panodash' || p?.kind !== 'widget' || p?.version !== 2 || !widget || typeof widget.widgetType !== 'string') {
    throw new Error('That doesn’t look like a Panodash v2 widget snippet.');
  }

  const widgetDef = getWidget(widget.widgetType);
  if (!widgetDef) {
    throw new Error(`This snippet needs the “${widget.widgetType}” widget type, which isn’t registered.`);
  }

  const rawBlueprints = Array.isArray(p.streamBlueprints) ? p.streamBlueprints : [];
  const validRefs = new Set<string>();
  const streamBlueprints: StreamBlueprint[] = [];

  for (const raw of rawBlueprints) {
    if (!raw || typeof raw !== 'object') continue;
    const bp = raw as Partial<StreamBlueprint>;
    if (
      typeof bp.ref !== 'string' ||
      !bp.ref ||
      typeof bp.connectorId !== 'string' ||
      typeof bp.streamType !== 'string'
    ) {
      continue;
    }
    const streamDef = getStreamDefinition(bp.connectorId, bp.streamType);
    if (!streamDef) {
      throw new Error(
        `This snippet needs the “${bp.connectorId}/${bp.streamType}” stream, which isn’t available in this build.`,
      );
    }
    if (validRefs.has(bp.ref)) continue;
    validRefs.add(bp.ref);
    streamBlueprints.push({
      ref: bp.ref,
      connectorId: bp.connectorId,
      streamType: bp.streamType,
      name:
        typeof bp.name === 'string' && bp.name.trim()
          ? bp.name.trim().slice(0, MAX_TITLE)
          : streamDef.name,
      config: sanitizeFieldsConfig(
        streamDef.configFields,
        streamDef.defaultConfig,
        bp.config as Record<string, unknown> | undefined,
      ),
      pollMinutes:
        typeof bp.pollMinutes === 'number' && Number.isFinite(bp.pollMinutes) && bp.pollMinutes >= 0
          ? Math.round(bp.pollMinutes)
          : streamDef.defaultPollMinutes,
    });
  }

  const rawSize = widget.size as { w?: unknown; h?: unknown } | undefined;
  const size = {
    w: clamp(Math.round(Number(rawSize?.w)) || widgetDef.defaultSize.w, 1, MAX_W),
    h: clamp(Math.round(Number(rawSize?.h)) || widgetDef.defaultSize.h, 1, MAX_H),
  };
  const title =
    typeof widget.title === 'string' && widget.title.trim() !== ''
      ? widget.title.trim().slice(0, MAX_TITLE)
      : undefined;

  const rawBindings = (widget.bindings ?? {}) as WidgetBindings;
  const bindings: WidgetBindings = {};
  if (Array.isArray(rawBindings.series)) {
    bindings.series = rawBindings.series
      .filter(
        (s): s is SeriesRef =>
          !!s &&
          typeof s.alias === 'string' &&
          /^[A-Za-z_][A-Za-z0-9_]*$/.test(s.alias) &&
          typeof s.streamId === 'string' &&
          validRefs.has(s.streamId),
      )
      .map((s) => ({
        alias: s.alias,
        streamId: s.streamId,
        ...(typeof s.subMetric === 'string' && s.subMetric ? { subMetric: s.subMetric } : {}),
        ...(typeof s.label === 'string' && s.label.trim() ? { label: s.label.trim().slice(0, MAX_TITLE) } : {}),
        ...(typeof s.color === 'string' && s.color ? { color: s.color } : {}),
        ...(s.hidden ? { hidden: true } : {}),
      }));
  }
  if (Array.isArray(rawBindings.derived)) {
    bindings.derived = rawBindings.derived
      .filter(
        (d): d is DerivedSeriesSpec =>
          !!d &&
          typeof d.id === 'string' &&
          typeof d.expression === 'string' &&
          d.expression.trim() !== '',
      )
      .map((d) => ({
        id: d.id,
        label: typeof d.label === 'string' && d.label.trim() ? d.label.trim().slice(0, MAX_TITLE) : d.expression.trim(),
        expression: d.expression.trim(),
        alignment: sanitizeAlignment(d.alignment),
        ...(typeof d.unit === 'string' && d.unit.trim() ? { unit: d.unit.trim() } : {}),
        ...(typeof d.decimals === 'number' && Number.isFinite(d.decimals)
          ? { decimals: clamp(Math.round(d.decimals), 0, 4) }
          : {}),
        ...(d.direction === 'up-good' || d.direction === 'down-good' || d.direction === 'neutral'
          ? { direction: d.direction }
          : {}),
        ...(typeof d.color === 'string' && d.color ? { color: d.color } : {}),
      }));
  }
  if (Array.isArray(rawBindings.streamIds)) {
    bindings.streamIds = rawBindings.streamIds.filter(
      (id): id is string => typeof id === 'string' && validRefs.has(id),
    );
  }

  return {
    widgetDef,
    widget: {
      widgetType: widgetDef.type,
      title,
      size,
      options: sanitizeOptions(widgetDef.defaultOptions, widget.options),
      bindings,
      goal: sanitizeGoal(widget.goal),
    },
    streamBlueprints,
  };
}

/**
 * Materialize a parsed snippet into real DataStreams + a WidgetInstance using
 * the recipient's blueprint mapping (reusing existing streams or creating new
 * streams bound to chosen connections).
 */
export function materializeSnippet(
  parsed: ParsedSnippet,
  resolutions: Record<string, BlueprintResolution>,
): { newStreams: DataStream[]; widget: WidgetInstance } {
  const newStreams: DataStream[] = [];
  const idByRef = new Map<string, string>();
  const now = Date.now();

  for (const bp of parsed.streamBlueprints) {
    const choice = resolutions[bp.ref];
    if (choice?.mode === 'existing' && choice.streamId) {
      idByRef.set(bp.ref, choice.streamId);
    } else {
      const id = newStreamId();
      idByRef.set(bp.ref, id);
      newStreams.push({
        id,
        connectorId: bp.connectorId,
        streamType: bp.streamType,
        ...(choice?.mode === 'create' && choice.connectionId
          ? { connectionId: choice.connectionId }
          : {}),
        name: (choice?.mode === 'create' && choice.name?.trim()) || bp.name,
        config: { ...bp.config },
        pollMinutes: bp.pollMinutes,
        createdAt: now,
      });
    }
  }

  const bindings: WidgetBindings = {};
  if (parsed.widget.bindings.series) {
    bindings.series = parsed.widget.bindings.series
      .filter((s) => idByRef.has(s.streamId))
      .map((s) => ({ ...s, streamId: idByRef.get(s.streamId)! }));
  }
  if (parsed.widget.bindings.derived) {
    bindings.derived = parsed.widget.bindings.derived.map((d) => ({ ...d }));
  }
  if (parsed.widget.bindings.streamIds) {
    bindings.streamIds = parsed.widget.bindings.streamIds
      .filter((ref) => idByRef.has(ref))
      .map((ref) => idByRef.get(ref)!);
  }

  return {
    newStreams,
    widget: {
      ...parsed.widget,
      id: newWidgetId(),
      bindings,
    },
  };
}
