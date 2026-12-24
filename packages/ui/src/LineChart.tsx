import { useEffect, useMemo, useRef, useState } from 'react';
import type { Goal, Sample } from '@panodash/widget-sdk';
import { niceTicks } from '@panodash/core/series';
import { formatValue, withUnit } from '@panodash/core/format';

export interface ChartSeriesInput {
  id: string;
  label: string;
  samples: Sample[];
  unit?: string;
  decimals?: number;
  color?: string;
}

export const SERIES_PALETTE = [
  'var(--accent)',
  'var(--chart-2)',
  'var(--chart-3)',
  'var(--warning)',
  'var(--danger)',
  'var(--text-secondary)',
];

const PAD = { top: 14, right: 16, bottom: 26, left: 6 };

/**
 * Single- and multi-series SVG time-series chart: hairline gridlines, crisp
 * 2px lines, area wash for single-series, compact legend for multi-series,
 * and keyboard/pointer hover crosshair snapping across all plotted series.
 */
export function LineChart({
  samples,
  series,
  unit,
  goal,
  height = 260,
  compact = false,
}: {
  /** Single-series shorthand. */
  samples?: Sample[];
  /** Multi-series mode (overrides `samples`). */
  series?: ChartSeriesInput[];
  unit?: string;
  goal?: Goal;
  height?: number;
  compact?: boolean;
}) {
  const containerRef = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(compact ? 380 : 640);
  const [hoverTime, setHoverTime] = useState<number | null>(null);

  const activeSeries = useMemo<ChartSeriesInput[]>(() => {
    const raw: ChartSeriesInput[] =
      series && series.length > 0
        ? series
        : samples && samples.length > 0
          ? [{ id: 'single', label: 'Value', samples, unit }]
          : [];
    return raw
      .map((s, idx) => ({
        ...s,
        color: s.color || SERIES_PALETTE[idx % SERIES_PALETTE.length],
        samples: [...s.samples].sort((a, b) => a.t - b.t),
      }))
      .filter((s) => s.samples.length > 0);
  }, [series, samples, unit]);

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const observer = new ResizeObserver((entries) => {
      const w = entries[0]?.contentRect.width;
      if (w) setWidth(Math.max(180, w));
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  const allTimes = useMemo(() => {
    const set = new Set<number>();
    for (const s of activeSeries) {
      for (const p of s.samples) set.add(p.t);
    }
    return [...set].sort((a, b) => a - b);
  }, [activeSeries]);

  const plot = useMemo(() => {
    if (activeSeries.length === 0 || allTimes.length === 0) return null;
    const allValues = activeSeries.flatMap((s) => s.samples.map((p) => p.value));
    let min = Math.min(...allValues);
    let max = Math.max(...allValues);
    if (goal) {
      min = Math.min(min, goal.value);
      max = Math.max(max, goal.value);
    }
    if (min === max) {
      min -= Math.abs(min) * 0.1 || 1;
      max += Math.abs(max) * 0.1 || 1;
    }
    const t0 = allTimes[0];
    const t1 = allTimes[allTimes.length - 1];
    const span = Math.max(1, t1 - t0);
    const ticks = niceTicks(min, max, compact ? 3 : 4);
    const gutter = Math.max(...ticks.map((v) => formatValue(v).length), 2) * 7.5 + 10;
    const x = (t: number) =>
      PAD.left + gutter + ((t - t0) / span) * (width - PAD.left - gutter - PAD.right);
    const y = (v: number) =>
      PAD.top + (1 - (v - min) / (max - min)) * (height - PAD.top - PAD.bottom);
    return { min, max, t0, t1, ticks, gutter, x, y };
  }, [activeSeries, allTimes, width, height, goal, compact]);

  if (!plot) return null;
  const { ticks, x, y, t0, t1 } = plot;
  const baselineY = height - PAD.bottom;
  const timeTicks = makeTimeTicks(t0, t1, compact ? 2 : 4);
  const isMulti = activeSeries.length > 1;

  function nearestTimestamp(clientX: number): number {
    const rect = containerRef.current!.getBoundingClientRect();
    const px = clientX - rect.left;
    let best = allTimes[0];
    let bestDist = Infinity;
    for (const t of allTimes) {
      const d = Math.abs(x(t) - px);
      if (d < bestDist) {
        bestDist = d;
        best = t;
      }
    }
    return best;
  }

  function nearestPoint(pts: Sample[], target: number): Sample {
    let best = pts[0];
    let bestDist = Math.abs(pts[0].t - target);
    for (const p of pts) {
      const d = Math.abs(p.t - target);
      if (d < bestDist) {
        bestDist = d;
        best = p;
      }
    }
    return best;
  }

  const hoveredRows =
    hoverTime !== null
      ? activeSeries.map((s) => ({ series: s, point: nearestPoint(s.samples, hoverTime) }))
      : null;

  const hoverX = hoverTime !== null ? x(hoverTime) : 0;
  const tooltipLeft =
    hoverTime !== null ? Math.min(Math.max(hoverX + 12, plot.gutter), Math.max(plot.gutter, width - 190)) : 0;

  return (
    <div className={`line-chart-wrap${compact ? ' compact' : ''}`}>
      {isMulti && (
        <div className="chart-legend" aria-label="Chart series legend">
          {activeSeries.map((s) => (
            <span key={s.id} className="chart-legend-item">
              <span className="chart-legend-swatch" style={{ background: s.color }} aria-hidden="true" />
              <span className="chart-legend-label">{s.label}</span>
            </span>
          ))}
        </div>
      )}
      <div
        className="line-chart"
        ref={containerRef}
        role="img"
        aria-label={`Time-series chart with ${activeSeries.length} series from ${new Date(t0).toLocaleDateString()} to ${new Date(t1).toLocaleDateString()}`}
        tabIndex={0}
        onPointerMove={(e) => setHoverTime(nearestTimestamp(e.clientX))}
        onPointerLeave={() => setHoverTime(null)}
        onKeyDown={(e) => {
          if (allTimes.length === 0) return;
          const curIdx = hoverTime !== null ? allTimes.indexOf(hoverTime) : allTimes.length - 1;
          if (e.key === 'ArrowRight') {
            setHoverTime(allTimes[Math.min(allTimes.length - 1, curIdx + 1)]);
            e.preventDefault();
          } else if (e.key === 'ArrowLeft') {
            setHoverTime(allTimes[Math.max(0, curIdx - 1)]);
            e.preventDefault();
          } else if (e.key === 'Escape') {
            setHoverTime(null);
          }
        }}
      >
        <svg width={width} height={height}>
          {ticks.map((v) => (
            <g key={v}>
              <line
                className="grid-line"
                x1={PAD.left + plot.gutter}
                x2={width - PAD.right}
                y1={y(v)}
                y2={y(v)}
              />
              <text className="tick-label" x={PAD.left + plot.gutter - 6} y={y(v) + 4} textAnchor="end">
                {formatValue(v)}
              </text>
            </g>
          ))}
          <line
            className="axis-line"
            x1={PAD.left + plot.gutter}
            x2={width - PAD.right}
            y1={baselineY}
            y2={baselineY}
          />
          {timeTicks.map((tick, idx) => (
            <text
              key={tick.t}
              className="tick-label"
              x={x(tick.t)}
              y={height - 6}
              textAnchor={
                timeTicks.length > 1
                  ? idx === 0
                    ? 'start'
                    : idx === timeTicks.length - 1
                      ? 'end'
                      : 'middle'
                  : 'middle'
              }
            >
              {tick.label}
            </text>
          ))}

          {goal && (
            <g>
              <line
                className="goal-line"
                x1={PAD.left + plot.gutter}
                x2={width - PAD.right}
                y1={y(goal.value)}
                y2={y(goal.value)}
              />
              <text
                className="tick-label goal-label"
                x={width - PAD.right}
                y={y(goal.value) - 5}
                textAnchor="end"
              >
                Goal {formatValue(goal.value)}
              </text>
            </g>
          )}

          {activeSeries.map((s) => {
            const linePath = s.samples
              .map((p, i) => `${i === 0 ? 'M' : 'L'}${x(p.t).toFixed(1)},${y(p.value).toFixed(1)}`)
              .join(' ');
            const first = s.samples[0];
            const last = s.samples[s.samples.length - 1];
            const areaPath =
              !isMulti && s.samples.length > 1
                ? `${linePath} L${x(last.t).toFixed(1)},${baselineY} L${x(first.t).toFixed(1)},${baselineY} Z`
                : '';
            return (
              <g key={s.id}>
                {areaPath && <path className="chart-area" d={areaPath} style={{ fill: s.color }} />}
                <path className="chart-line" d={linePath} style={{ stroke: s.color }} />
                <circle className="dot-ring" cx={x(last.t)} cy={y(last.value)} r={compact ? 4.5 : 5.5} />
                <circle
                  className="chart-dot"
                  cx={x(last.t)}
                  cy={y(last.value)}
                  r={compact ? 3 : 3.8}
                  style={{ fill: s.color }}
                />
              </g>
            );
          })}

          {hoverTime !== null && hoveredRows && (
            <g>
              <line className="crosshair" x1={hoverX} x2={hoverX} y1={PAD.top} y2={baselineY} />
              {hoveredRows.map(({ series: s, point }) => (
                <g key={s.id}>
                  <circle className="dot-ring" cx={x(point.t)} cy={y(point.value)} r={5.5} />
                  <circle
                    className="chart-dot"
                    cx={x(point.t)}
                    cy={y(point.value)}
                    r={3.8}
                    style={{ fill: s.color }}
                  />
                </g>
              ))}
            </g>
          )}
        </svg>

        {hoverTime !== null && hoveredRows && (
          <div className="chart-tooltip" style={{ left: tooltipLeft, top: 8 }}>
            <span className="tooltip-time">{new Date(hoverTime).toLocaleString()}</span>
            {hoveredRows.map(({ series: s, point }) => (
              <div key={s.id} className="tooltip-series-row">
                <span className="tooltip-swatch" style={{ background: s.color }} aria-hidden="true" />
                {isMulti && <span className="tooltip-label">{s.label}</span>}
                <span className="tooltip-value">
                  {withUnit(formatValue(point.value, s.decimals), s.unit)}
                </span>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

function makeTimeTicks(t0: number, t1: number, count: number): { t: number; label: string }[] {
  const span = t1 - t0;
  const ticks: { t: number; label: string }[] = [];
  const dayMs = 24 * 60 * 60 * 1000;
  for (let i = 0; i <= count; i++) {
    const t = t0 + (span * i) / count;
    const d = new Date(t);
    const label =
      span <= 2 * dayMs
        ? d.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })
        : d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
    ticks.push({ t, label });
  }
  return ticks;
}
