import { useEffect, useId, useMemo, useState } from 'react';
import type { DashboardSettings, DataStream, ResolvedSeries, WidgetInstance } from '@panodash/widget-sdk';
import { getWidget } from '@panodash/widget-sdk/registry';
import { getSamples } from '@panodash/core/history';
import { resolveWidgetData } from '@panodash/core/query';
import { computeStreak } from '@panodash/core/series';
import { formatValue, withUnit } from '@panodash/core/format';
import { LineChart, type ChartSeriesInput } from './LineChart';
import { ModalDialog } from './ModalDialog';

const RANGES = [
  { label: '7 days', days: 7 },
  { label: '30 days', days: 30 },
  { label: '90 days', days: 90 },
  { label: 'All', days: 0 },
];

export type HistoryTarget =
  | { kind: 'widget'; instance: WidgetInstance }
  | { kind: 'stream'; stream: DataStream };

/**
 * History inspector supporting single DataStreams, multi-series Charts, and
 * retroactively evaluated derived formulas (e.g. `a - b` across two accounts),
 * with aligned table view and CSV export.
 */
export function HistoryModal({
  target,
  settings,
  onClose,
}: {
  target: HistoryTarget;
  settings: DashboardSettings;
  onClose: () => void;
}) {
  const titleId = useId();
  const [rangeDays, setRangeDays] = useState(30);
  const [seriesList, setSeriesList] = useState<ResolvedSeries[] | null>(null);
  const [showTable, setShowTable] = useState(false);
  const [streak, setStreak] = useState(0);

  const title =
    target.kind === 'stream'
      ? target.stream.name
      : target.instance.title?.trim() ||
        getWidget(target.instance.widgetType)?.defaultTitle(target.instance, settings.streams) ||
        'History';

  const goal = target.kind === 'widget' ? target.instance.goal : undefined;

  useEffect(() => {
    let cancelled = false;
    const rangeMs = rangeDays === 0 ? 0 : rangeDays * 24 * 60 * 60 * 1000;

    void (async () => {
      if (target.kind === 'stream') {
        const since = rangeMs === 0 ? 0 : Date.now() - rangeMs;
        const rows = await getSamples(target.stream.id, since);
        if (cancelled) return;
        const unit =
          typeof target.stream.config.unit === 'string' && target.stream.config.unit.trim()
            ? target.stream.config.unit.trim()
            : undefined;
        setSeriesList([
          {
            id: target.stream.id,
            label: target.stream.name,
            streamId: target.stream.id,
            unit,
            samples: rows,
          },
        ]);
        return;
      }

      const resolved = await resolveWidgetData(target.instance, settings, { rangeMs });
      if (cancelled) return;
      // On Stat tiles with a derived formula, show the derived series prominently alongside raw inputs if present.
      const visible =
        target.instance.widgetType === 'stat' && resolved.series.some((s) => s.derived)
          ? resolved.series.filter((s) => s.derived)
          : resolved.series.filter((s) => !s.hidden);
      setSeriesList(visible);
    })();

    return () => {
      cancelled = true;
    };
  }, [target, settings, rangeDays]);

  useEffect(() => {
    if (!goal || target.kind !== 'widget') {
      setStreak(0);
      return;
    }
    let cancelled = false;
    void resolveWidgetData(target.instance, settings, {
      rangeMs: 90 * 24 * 60 * 60 * 1000,
    }).then((res) => {
      if (cancelled) return;
      const primary = res.series.find((s) => s.derived) ?? res.series[0];
      setStreak(primary ? computeStreak(primary.samples, goal) : 0);
    });
    return () => {
      cancelled = true;
    };
  }, [target, settings, goal]);

  const activeSeries = seriesList ?? [];
  const loading = seriesList === null;

  const chartInputs: ChartSeriesInput[] = activeSeries.map((s) => ({
    id: s.id,
    label: s.label,
    samples: s.samples,
    unit: s.unit,
    decimals: s.decimals,
    color: s.color,
  }));

  // Build unified time rows for multi-series table + CSV export.
  const tableRows = useMemo(() => {
    const byTime = new Map<number, Record<string, number>>();
    for (const s of activeSeries) {
      for (const p of s.samples) {
        let row = byTime.get(p.t);
        if (!row) {
          row = {};
          byTime.set(p.t, row);
        }
        row[s.id] = p.value;
      }
    }
    return [...byTime.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([t, values]) => ({ t, values }));
  }, [activeSeries]);

  const csvHref = useMemo(() => {
    const headers = ['timestamp_ms', 'iso_time', ...activeSeries.map((s) => `"${s.label.replace(/"/g, '""')}"`)];
    const lines = [headers.join(',')];
    for (const row of tableRows) {
      const cols = [
        String(row.t),
        new Date(row.t).toISOString(),
        ...activeSeries.map((s) => (row.values[s.id] !== undefined ? String(row.values[s.id]) : '')),
      ];
      lines.push(cols.join(','));
    }
    return `data:text/csv;charset=utf-8,${encodeURIComponent(lines.join('\n'))}`;
  }, [activeSeries, tableRows]);

  const primaryUnit = activeSeries[0]?.unit;

  return (
    <ModalDialog className="dialog dialog-wide" labelledBy={titleId} onClose={onClose}>
      <div className="dialog-header">
        <h1 id={titleId} className="dialog-title">
          {title}
        </h1>
        <button type="button" className="icon-button" aria-label="Close" onClick={onClose}>
          ✕
        </button>
      </div>

      {goal && (
        <p className="goal-summary">
          Goal: {goal.direction === 'at-most' ? 'at most' : 'at least'}{' '}
          {withUnit(formatValue(goal.value), primaryUnit)}
          {streak > 0 && (
            <>
              {' · '}
              <span className="streak-good">🔥 {streak}-day streak</span>
            </>
          )}
        </p>
      )}

      <div className="filter-row" role="group" aria-label="Date range">
        {RANGES.map((r) => (
          <button
            key={r.label}
            type="button"
            className={`range-button${rangeDays === r.days ? ' selected' : ''}`}
            aria-pressed={rangeDays === r.days}
            onClick={() => setRangeDays(r.days)}
          >
            {rangeDays === r.days && <span className="range-check">✓</span>}
            {r.label}
          </button>
        ))}
        <span className="filter-spacer" />
        <button type="button" className="button-ghost" onClick={() => setShowTable((v) => !v)}>
          {showTable ? 'Show chart' : 'Show table'}
        </button>
        <a className="button-ghost" href={csvHref} download={`${title.replace(/[^\w-]+/g, '_')}.csv`}>
          Download CSV
        </a>
      </div>

      {tableRows.length === 0 && !loading ? (
        <p className="feed-empty">
          No history in this range yet. Values are recorded automatically whenever bound streams refresh.
        </p>
      ) : showTable ? (
        <div className="history-table-wrap" style={{ opacity: loading ? 0.5 : 1 }}>
          <table className="history-table">
            <thead>
              <tr>
                <th scope="col">Time</th>
                {activeSeries.map((s) => (
                  <th key={s.id} scope="col">
                    {s.label}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {[...tableRows].reverse().map((row) => (
                <tr key={row.t}>
                  <td>{new Date(row.t).toLocaleString()}</td>
                  {activeSeries.map((s) => (
                    <td key={s.id} className="num">
                      {row.values[s.id] !== undefined
                        ? withUnit(formatValue(row.values[s.id], s.decimals), s.unit)
                        : '—'}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <div style={{ opacity: loading ? 0.5 : 1 }}>
          <LineChart series={chartInputs} goal={activeSeries.length === 1 ? goal : undefined} />
        </div>
      )}
    </ModalDialog>
  );
}
