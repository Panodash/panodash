import { useEffect, useState } from 'react';
import type { WidgetComponentProps, WidgetDefinition } from '@panodash/widget-sdk';
import { registerWidget } from '@panodash/widget-sdk/registry';
import { computeDelta } from '@panodash/core/series';
import { formatDelta, formatValue, withUnit } from '@panodash/core/format';
import { StatTile } from './StatTile';
import { Sparkline } from './Sparkline';
import { LineChart, type ChartSeriesInput } from './LineChart';

// ============================================================================
// 1. Stat Tile (single stream OR derived multi-source formula)
// ============================================================================

function StatWidget({ instance, series }: WidgetComponentProps) {
  const derived = series.find((s) => s.derived);
  const primary = derived ?? series[0];
  if (!primary) {
    return <div className="feed-empty">Bind a metric stream or formula in widget settings.</div>;
  }
  const footerText = derived
    ? derived.expression
    : primary.connectionName
      ? primary.connectionName
      : undefined;

  return (
    <StatTile
      value={primary.value}
      display={primary.display}
      unit={primary.unit}
      decimals={
        typeof instance.options.decimals === 'number' ? instance.options.decimals : primary.decimals
      }
      direction={primary.direction ?? 'neutral'}
      samples={primary.samples}
      goal={instance.goal}
      footer={footerText ? <div className="stat-sub">{footerText}</div> : undefined}
    />
  );
}

export const statWidget: WidgetDefinition = {
  type: 'stat',
  name: 'Stat tile',
  description: 'Big KPI number with delta, goal streak, and sparkline — from one stream or a formula across multiple sources.',
  icon: '◈',
  acceptedFacets: ['metric'],
  supportsMultiple: true,
  supportsFormulas: true,
  defaultSize: { w: 1, h: 1 },
  defaultOptions: {},
  defaultTitle: (instance, streams) => {
    if (instance.bindings.derived?.[0]?.label) return instance.bindings.derived[0].label;
    const first = instance.bindings.series?.[0];
    const stream = first ? streams.find((s) => s.id === first.streamId) : undefined;
    return first?.label || stream?.name || 'Stat';
  },
  component: StatWidget,
};

// ============================================================================
// 2. Multi-Series Trend Chart
// ============================================================================

function ChartWidget({ instance, series }: WidgetComponentProps) {
  const visible = series.filter((s) => !s.hidden);
  const normalize = Boolean(instance.options.normalize);

  const chartSeries: ChartSeriesInput[] = visible.map((s) => {
    let samples = s.samples;
    let unit = s.unit;
    if (normalize && samples.length > 0) {
      const base = samples.find((p) => p.value !== 0);
      if (base) {
        samples = samples.map((p) => ({
          ...p,
          value: (p.value * 100) / Math.abs(base.value),
        }));
        unit = '';
      }
    }
    return {
      id: s.id,
      label: s.label,
      samples,
      unit,
      decimals: normalize ? 1 : s.decimals,
      color: s.color,
    };
  });

  const hasPoints = chartSeries.some((s) => s.samples.length > 0);
  if (visible.length === 0) {
    return <div className="feed-empty">Bind one or more metric streams or formulas to plot.</div>;
  }
  if (!hasPoints) {
    return <div className="feed-empty">Waiting for historical samples to plot…</div>;
  }

  return (
    <div className="chart-widget-body">
      <LineChart
        series={chartSeries}
        goal={visible.length === 1 ? instance.goal : undefined}
        height={instance.size.h >= 2 ? 210 : 120}
        compact
      />
    </div>
  );
}

export const chartWidget: WidgetDefinition = {
  type: 'chart',
  name: 'Trend chart',
  description: 'Plot 1–6 metrics and derived formulas (such as A − B) together over time.',
  icon: '📈',
  acceptedFacets: ['metric'],
  supportsMultiple: true,
  supportsFormulas: true,
  defaultSize: { w: 2, h: 2 },
  defaultOptions: { rangeDays: 30, normalize: false },
  defaultTitle: (instance, streams) => {
    const derived = instance.bindings.derived?.[0];
    if (derived?.label) return derived.label;
    const names = (instance.bindings.series ?? [])
      .filter((s) => !s.hidden)
      .map((s) => s.label || streams.find((st) => st.id === s.streamId)?.name)
      .filter(Boolean);
    return names.length > 0 ? names.slice(0, 2).join(' vs ') : 'Trend chart';
  },
  component: ChartWidget,
};

// ============================================================================
// 3. Scorecard (Multi-Metric KPI List)
// ============================================================================

function ScorecardWidget({ series }: WidgetComponentProps) {
  const visible = series.filter((s) => !s.hidden);
  if (visible.length === 0) {
    return <div className="feed-empty">Add metric streams or formulas to compare side by side.</div>;
  }
  return (
    <ul className="scorecard-list">
      {visible.map((s) => {
        const delta = computeDelta(s.samples);
        const dir = s.direction ?? 'neutral';
        const deltaClass =
          !delta || delta.delta === 0 || dir === 'neutral'
            ? 'delta-neutral'
            : (delta.delta > 0) === (dir === 'up-good')
              ? 'delta-good'
              : 'delta-bad';
        return (
          <li key={s.id} className="scorecard-row">
            <div className="scorecard-info">
              <span className="scorecard-label" title={s.label}>
                {s.label}
              </span>
              {(s.connectionName || s.expression) && (
                <span className="scorecard-sub">{s.expression ?? s.connectionName}</span>
              )}
            </div>
            <div className="scorecard-spark">
              <Sparkline samples={s.samples} height={20} />
            </div>
            <div className="scorecard-metrics">
              <strong className="scorecard-value">
                {s.display ??
                  (s.value !== undefined ? withUnit(formatValue(s.value, s.decimals), s.unit) : '—')}
              </strong>
              {delta && delta.delta !== 0 && (
                <span className={`scorecard-delta ${deltaClass}`}>
                  {formatDelta(delta.delta, s.decimals)}
                </span>
              )}
            </div>
          </li>
        );
      })}
    </ul>
  );
}

export const scorecardWidget: WidgetDefinition = {
  type: 'scorecard',
  name: 'Scorecard',
  description: 'Compact multi-row table of metrics and formulas with deltas and sparklines.',
  icon: '☰',
  acceptedFacets: ['metric'],
  supportsMultiple: true,
  supportsFormulas: true,
  defaultSize: { w: 2, h: 1 },
  defaultOptions: {},
  defaultTitle: () => 'Scorecard',
  component: ScorecardWidget,
};

// ============================================================================
// 4. Unified Feed / Queue
// ============================================================================

function FeedWidget({ streams, feedItems }: WidgetComponentProps) {
  const showSourceTag = streams.length > 1;
  if (streams.length === 0) {
    return <div className="feed-empty">Bind one or more feed streams in widget settings.</div>;
  }
  if (feedItems.length === 0) {
    return (
      <div className="github-clear">
        <span className="github-status-dot status-good" aria-hidden="true" />
        All clear — no items right now.
      </div>
    );
  }
  return (
    <div className="feed">
      <div className="feed-count">
        {feedItems.length} item{feedItems.length === 1 ? '' : 's'}
        {showSourceTag ? ` across ${streams.length} streams` : ''}
      </div>
      <ul className="feed-list">
        {feedItems.map((item) => (
          <li key={item.id} className="feed-item">
            {item.badge && (
              <span className={`feed-badge tone-${item.tone ?? 'neutral'}`}>{item.badge}</span>
            )}
            {item.url ? (
              <a href={item.url} target="_blank" rel="noreferrer" title={item.title}>
                {item.title}
              </a>
            ) : (
              <span title={item.title}>{item.title}</span>
            )}
            {(item.subtitle || (showSourceTag && item.sourceName)) && (
              <span className="feed-sub">
                {showSourceTag && item.sourceName ? `${item.sourceName}${item.subtitle ? ` · ${item.subtitle}` : ''}` : item.subtitle}
              </span>
            )}
          </li>
        ))}
      </ul>
    </div>
  );
}

export const feedWidget: WidgetDefinition = {
  type: 'feed',
  name: 'Feed / Queue',
  description: 'Unified list merging PR reviews, Linear tasks, calendars, alerts, or RSS feeds.',
  icon: '▤',
  acceptedFacets: ['feed'],
  supportsMultiple: true,
  defaultSize: { w: 2, h: 2 },
  defaultOptions: { sortBy: 'newest', maxItems: 10, deduplicate: true },
  defaultTitle: (instance, streams) => {
    const ids = instance.bindings.streamIds ?? [];
    if (ids.length === 1) {
      return streams.find((s) => s.id === ids[0])?.name || 'Feed';
    }
    return ids.length > 1 ? 'Unified feed' : 'Feed';
  },
  component: FeedWidget,
};

// ============================================================================
// 5. Status Board (Single or Multi-Repo CI / Service Health)
// ============================================================================

function StatusBoardWidget({ streams, statuses }: WidgetComponentProps) {
  if (streams.length === 0) {
    return <div className="feed-empty">Bind one or more branch-health or status streams.</div>;
  }
  if (statuses.length === 0) {
    return <div className="feed-empty">Waiting for status check…</div>;
  }
  if (statuses.length === 1) {
    const { status } = statuses[0];
    const body = (
      <>
        <span className={`github-status-dot status-${status.state}`} aria-hidden="true" />
        <span className="github-health-copy">
          <strong>{status.label}</strong>
          {status.detail && <span>{status.detail}</span>}
        </span>
      </>
    );
    return status.url ? (
      <a className="github-health" href={status.url} target="_blank" rel="noreferrer">
        {body}
      </a>
    ) : (
      <div className="github-health">{body}</div>
    );
  }
  return (
    <ul className="status-board-list">
      {statuses.map(({ stream, connectionName, status }) => {
        const inner = (
          <>
            <span className={`github-status-dot status-${status.state}`} aria-hidden="true" />
            <span className="status-board-name">
              <strong>{stream.name}</strong>
              {connectionName && <span className="status-board-conn">{connectionName}</span>}
            </span>
            <span className={`feed-badge tone-${status.state}`}>{status.label}</span>
          </>
        );
        return (
          <li key={stream.id} className="status-board-row">
            {status.url ? (
              <a href={status.url} target="_blank" rel="noreferrer">
                {inner}
              </a>
            ) : (
              <div>{inner}</div>
            )}
          </li>
        );
      })}
    </ul>
  );
}

export const statusWidget: WidgetDefinition = {
  type: 'status',
  name: 'Status board',
  description: 'Red, amber, or green health signals for one or many branches across GitHub and GitLab.',
  icon: '●',
  acceptedFacets: ['status'],
  supportsMultiple: true,
  defaultSize: { w: 1, h: 1 },
  defaultOptions: {},
  defaultTitle: (instance, streams) => {
    const ids = instance.bindings.streamIds ?? [];
    if (ids.length === 1) return streams.find((s) => s.id === ids[0])?.name || 'Status';
    return 'Status board';
  },
  component: StatusBoardWidget,
};

// ============================================================================
// 6. Progress / Milestones Board
// ============================================================================

function ProgressWidget({ streams, progresses }: WidgetComponentProps) {
  if (streams.length === 0) {
    return <div className="feed-empty">Bind one or more milestone or progress streams.</div>;
  }
  if (progresses.length === 0) {
    return <div className="feed-empty">Waiting for progress data…</div>;
  }
  return (
    <div className="progress-board">
      {progresses.map(({ stream, progress }) => {
        const tone = progress.tone ?? 'neutral';
        const pct = Math.max(0, Math.min(100, Math.round(progress.percent)));
        const inner = (
          <>
            <div className="github-milestone-heading">
              <strong>{pct}%</strong>
              {progress.dueLabel && (
                <span className={`feed-badge tone-${tone}`}>{progress.dueLabel}</span>
              )}
            </div>
            <div
              className={`github-milestone-track tone-${tone}`}
              role="progressbar"
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={pct}
              aria-label={`${progress.label} progress`}
            >
              <span style={{ width: `${pct}%` }} />
            </div>
            <div className="github-milestone-title">{progress.label}</div>
            <div className="github-milestone-meta">
              {progress.completed} done · {Math.max(0, progress.total - progress.completed)} remaining
            </div>
          </>
        );
        return progress.url ? (
          <a key={stream.id} className="github-milestone" href={progress.url} target="_blank" rel="noreferrer">
            {inner}
          </a>
        ) : (
          <div key={stream.id} className="github-milestone">
            {inner}
          </div>
        );
      })}
    </div>
  );
}

export const progressWidget: WidgetDefinition = {
  type: 'progress',
  name: 'Progress',
  description: 'Milestone completion bars with due-date urgency across one or more repositories.',
  icon: '◒',
  acceptedFacets: ['progress'],
  supportsMultiple: true,
  defaultSize: { w: 1, h: 1 },
  defaultOptions: {},
  defaultTitle: (instance, streams) => {
    const ids = instance.bindings.streamIds ?? [];
    if (ids.length === 1) return streams.find((s) => s.id === ids[0])?.name || 'Progress';
    return 'Milestones';
  },
  component: ProgressWidget,
};

// ============================================================================
// 7. Manual Logger (Writes to a local Manual DataStream)
// ============================================================================

function ManualWidget({ instance, streams, series, recordValue }: WidgetComponentProps) {
  const [draft, setDraft] = useState('');
  const [saving, setSaving] = useState(false);
  const stream = streams[0]?.stream;
  const primary = series[0];

  if (!stream) {
    return <div className="feed-empty">Bind a Manual / CSV stream in widget settings.</div>;
  }

  async function submit() {
    const n = Number(draft);
    if (draft.trim() === '' || !Number.isFinite(n) || saving || !stream) return;
    setSaving(true);
    try {
      await recordValue(stream.id, n);
      setDraft('');
    } finally {
      setSaving(false);
    }
  }

  return (
    <StatTile
      value={primary?.value}
      unit={primary?.unit}
      decimals={primary?.decimals}
      direction={primary?.direction ?? 'up-good'}
      samples={primary?.samples ?? []}
      goal={instance.goal}
      footer={
        <form
          className="manual-entry"
          onSubmit={(e) => {
            e.preventDefault();
            void submit();
          }}
        >
          <input
            type="number"
            step="any"
            inputMode="decimal"
            value={draft}
            placeholder="Log a value"
            aria-label={`Log value for ${stream.name}`}
            onChange={(e) => setDraft(e.target.value)}
          />
          <button type="submit" disabled={draft.trim() === '' || saving}>
            Log
          </button>
        </form>
      }
    />
  );
}

export const manualWidget: WidgetDefinition = {
  type: 'manual',
  name: 'Manual logger',
  description: 'Quick-entry number tile backed by a local stream (composable in charts & formulas).',
  icon: '✏️',
  acceptedFacets: ['metric'],
  supportsMultiple: false,
  defaultSize: { w: 1, h: 1 },
  defaultOptions: {},
  defaultTitle: (instance, streams) => {
    const id = instance.bindings.streamIds?.[0];
    return (id && streams.find((s) => s.id === id)?.name) || 'Manual metric';
  },
  component: ManualWidget,
};

// ============================================================================
// 8. Weather (Ambient tile backed by an Open-Meteo DataStream)
// ============================================================================

function describeWmoLocal(code: number): { label: string; emoji: string } {
  if (code === 0) return { label: 'Clear', emoji: '☀️' };
  if (code === 1) return { label: 'Mostly clear', emoji: '🌤️' };
  if (code === 2) return { label: 'Partly cloudy', emoji: '⛅' };
  if (code === 3) return { label: 'Overcast', emoji: '☁️' };
  if (code === 45 || code === 48) return { label: 'Fog', emoji: '🌫️' };
  if (code >= 51 && code <= 57) return { label: 'Drizzle', emoji: '🌦️' };
  if (code >= 61 && code <= 67) return { label: 'Rain', emoji: '🌧️' };
  if (code >= 71 && code <= 77) return { label: 'Snow', emoji: '🌨️' };
  if (code >= 80 && code <= 82) return { label: 'Showers', emoji: '🌦️' };
  if (code >= 85 && code <= 86) return { label: 'Snow showers', emoji: '🌨️' };
  if (code === 95) return { label: 'Thunderstorm', emoji: '⛈️' };
  if (code === 96 || code === 99) return { label: 'Thunderstorm, hail', emoji: '⛈️' };
  return { label: 'Weather', emoji: '🌡️' };
}

function WeatherWidget({ streams, series, updateStreamConfig }: WidgetComponentProps) {
  const [draft, setDraft] = useState('');
  const [saving, setSaving] = useState(false);
  const state = streams[0];
  const primary = series[0];

  if (!state) {
    return <div className="feed-empty">Bind an Open-Meteo Weather stream in widget settings.</div>;
  }

  const location = String(state.stream.config.location ?? '').trim();
  if (!location) {
    return (
      <div className="weather-setup">
        <p className="feed-empty">Where are you?</p>
        <form
          className="manual-entry"
          onSubmit={(e) => {
            e.preventDefault();
            if (draft.trim() === '' || saving) return;
            setSaving(true);
            void updateStreamConfig(state.stream.id, { location: draft.trim() }).finally(() =>
              setSaving(false),
            );
          }}
        >
          <input
            type="text"
            value={draft}
            placeholder="City, e.g. Stockholm"
            aria-label="Your city"
            onChange={(e) => setDraft(e.target.value)}
          />
          <button type="submit" disabled={draft.trim() === '' || saving}>
            Set
          </button>
        </form>
      </div>
    );
  }

  const meta = state.snapshot?.meta as
    | { code?: number; hi?: number; lo?: number; wind?: number; windUnit?: string; place?: string }
    | undefined;
  const cond = typeof meta?.code === 'number' ? describeWmoLocal(meta.code) : null;
  const temp = state.snapshot?.metric?.value ?? primary?.value;

  return (
    <div className="weather-tile">
      <div className="weather-now">
        <span className="weather-temp">{temp !== undefined ? `${Math.round(temp)}°` : '—'}</span>
        {cond && (
          <span className="weather-emoji" role="img" aria-label={cond.label}>
            {cond.emoji}
          </span>
        )}
      </div>
      <div className="weather-cond">
        {cond?.label ?? 'Loading…'}
        {typeof meta?.hi === 'number' && typeof meta?.lo === 'number'
          ? ` · H ${Math.round(meta.hi)}° L ${Math.round(meta.lo)}°`
          : ''}
      </div>
      <div className="weather-sub">
        {meta?.place && typeof meta.wind === 'number'
          ? `${meta.place} · wind ${Math.round(meta.wind)} ${meta.windUnit ?? ''}`
          : ''}
      </div>
      <div className="stat-spacer" />
      <Sparkline samples={primary?.samples ?? []} height={26} />
    </div>
  );
}

export const weatherWidget: WidgetDefinition = {
  type: 'weather',
  name: 'Weather',
  description: 'Ambient conditions card backed by an Open-Meteo stream.',
  icon: '⛅',
  acceptedFacets: ['metric'],
  supportsMultiple: false,
  defaultSize: { w: 1, h: 1 },
  defaultOptions: {},
  defaultTitle: (instance, streams) => {
    const id = instance.bindings.streamIds?.[0];
    return (id && streams.find((s) => s.id === id)?.name) || 'Weather';
  },
  component: WeatherWidget,
};

// ============================================================================
// 9. Clock Utility
// ============================================================================

function greetingFor(hour: number): string {
  if (hour < 5) return 'Still up';
  if (hour < 12) return 'Good morning';
  if (hour < 18) return 'Good afternoon';
  return 'Good evening';
}

function ClockWidget({ instance }: WidgetComponentProps) {
  const [now, setNow] = useState(() => new Date());
  const name = String(instance.options.name ?? '').trim();
  const hour12Opt = instance.options.hour12;

  useEffect(() => {
    const msToNextSecond = 1000 - (Date.now() % 1000);
    let interval: ReturnType<typeof setInterval> | undefined;
    const timeout = setTimeout(() => {
      setNow(new Date());
      interval = setInterval(() => setNow(new Date()), 1000);
    }, msToNextSecond);
    return () => {
      clearTimeout(timeout);
      if (interval) clearInterval(interval);
    };
  }, []);

  const hour12 = hour12Opt === '12' ? true : hour12Opt === '24' ? false : undefined;
  const time = now.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', hour12 });
  const date = now.toLocaleDateString(undefined, { weekday: 'long', month: 'long', day: 'numeric' });

  return (
    <div className="clock-widget">
      <div className="clock-time">{time}</div>
      <div className="clock-greeting">
        {greetingFor(now.getHours())}
        {name ? `, ${name}` : ''}
      </div>
      <div className="clock-date">{date}</div>
    </div>
  );
}

export const clockWidget: WidgetDefinition = {
  type: 'clock',
  name: 'Clock & greeting',
  description: 'Local time, date, and greeting.',
  icon: '🕒',
  acceptedFacets: [],
  supportsMultiple: false,
  defaultSize: { w: 2, h: 1 },
  defaultOptions: { name: '', hour12: 'auto' },
  defaultTitle: () => 'Clock',
  component: ClockWidget,
};

// ============================================================================
// Built-in Widget Registration
// ============================================================================

let widgetsRegistered = false;

export function registerBuiltinWidgets(): void {
  if (widgetsRegistered) return;
  widgetsRegistered = true;
  registerWidget(statWidget);
  registerWidget(chartWidget);
  registerWidget(scorecardWidget);
  registerWidget(feedWidget);
  registerWidget(statusWidget);
  registerWidget(progressWidget);
  registerWidget(manualWidget);
  registerWidget(weatherWidget);
  registerWidget(clockWidget);
}
