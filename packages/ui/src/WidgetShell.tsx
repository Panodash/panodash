import { useCallback, useEffect, useMemo, useState } from 'react';
import type { DashboardSettings, WidgetInstance } from '@panodash/widget-sdk';
import { getWidget } from '@panodash/widget-sdk/registry';
import { resolveWidgetData, type ResolvedWidgetData } from '@panodash/core/query';
import {
  findConnection,
  findStream,
  storageSubscribe,
  streamSnapshotKey,
  widgetReferencedStreamIds,
} from '@panodash/core/storage';
import {
  recordManualStreamValue,
  refreshStream,
  refreshStreamIfStale,
  requestStreamPermission,
} from '@panodash/core/streamFetcher';
import { Menu, type MenuItem } from './Menu';
import { SIZE_PRESETS } from './WidgetDialog';

const EMPTY_DATA: ResolvedWidgetData = {
  streams: [],
  series: [],
  feedItems: [],
  feedTotalCount: 0,
  statuses: [],
  progresses: [],
};

export function WidgetShell({
  instance,
  settings,
  onEdit,
  onRemove,
  onResize,
  onShowHistory,
  onShare,
  onUpdateStream,
  onOpenDataSources,
  dragHandlers,
}: {
  instance: WidgetInstance;
  settings: DashboardSettings;
  onEdit: () => void;
  onRemove: () => void;
  onResize: (w: number, h: number) => void;
  onShowHistory: () => void;
  onShare: () => void;
  onUpdateStream: (streamId: string, patch: Record<string, unknown>) => Promise<void>;
  onOpenDataSources: (connectionId?: string) => void;
  dragHandlers: {
    onDragStart: (e: React.DragEvent) => void;
    onDragEnter: (e: React.DragEvent) => void;
    onDragOver: (e: React.DragEvent) => void;
    onDragEnd: (e: React.DragEvent) => void;
    onDrop: (e: React.DragEvent) => void;
    isDragging: boolean;
  };
}) {
  const widgetDef = getWidget(instance.widgetType);
  const [data, setData] = useState<ResolvedWidgetData>(EMPTY_DATA);
  const [grabbable, setGrabbable] = useState(false);

  const referencedIds = useMemo(() => widgetReferencedStreamIds(instance), [instance]);
  const referencedKey = referencedIds.join(',');
  const rangeDays = Number(instance.options.rangeDays) || 30;
  const rangeMs = rangeDays * 24 * 60 * 60 * 1000;

  const reload = useCallback(async () => {
    const resolved = await resolveWidgetData(instance, settings, { rangeMs });
    setData(resolved);
  }, [instance, settings, rangeMs]);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      const initial = await resolveWidgetData(instance, settings, { rangeMs });
      if (!cancelled) setData(initial);

      // Refresh any stale referenced streams once on mount.
      await Promise.allSettled(
        referencedIds.map(async (id) => {
          const stream = findStream(settings, id);
          if (!stream) return;
          const conn = findConnection(settings, stream.connectionId);
          await refreshStreamIfStale(stream, conn);
        }),
      );
      if (!cancelled) {
        const fresh = await resolveWidgetData(instance, settings, { rangeMs });
        if (!cancelled) setData(fresh);
      }
    })();

    const watchedKeys = new Set(referencedIds.map(streamSnapshotKey));
    const unsubscribe = storageSubscribe((key) => {
      if (watchedKeys.has(key)) void reload();
    });
    return () => {
      cancelled = true;
      unsubscribe();
    };
  }, [instance, settings, referencedKey, rangeMs, reload, referencedIds]);

  const refresh = useCallback(() => {
    void Promise.allSettled(
      referencedIds.map(async (id) => {
        const stream = findStream(settings, id);
        if (!stream) return;
        const conn = findConnection(settings, stream.connectionId);
        await refreshStream(stream, conn);
      }),
    ).then(() => reload());
  }, [referencedIds, settings, reload]);

  const recordValue = useCallback(
    async (streamId: string, value: number) => {
      const stream = findStream(settings, streamId);
      if (!stream) return;
      await recordManualStreamValue(stream, value);
      await reload();
    },
    [settings, reload],
  );

  const updateStreamConfig = useCallback(
    async (streamId: string, patch: Record<string, unknown>) => {
      await onUpdateStream(streamId, patch);
      const stream = findStream(settings, streamId);
      if (stream) {
        const updated = { ...stream, config: { ...stream.config, ...patch } };
        const conn = findConnection(settings, updated.connectionId);
        await refreshStream(updated, conn);
      }
      await reload();
    },
    [onUpdateStream, settings, reload],
  );

  if (!widgetDef) {
    return (
      <div className="widget-card widget-unknown">
        <div className="widget-header">
          <span className="widget-title">Unknown widget “{instance.widgetType}”</span>
          <button type="button" className="icon-button" onClick={onRemove} aria-label="Remove widget">
            ✕
          </button>
        </div>
        <p className="feed-empty">This widget type isn't registered in this build.</p>
      </div>
    );
  }

  const title = instance.title?.trim() || widgetDef.defaultTitle(instance, settings.streams);
  const hasHistory =
    widgetDef.acceptedFacets.includes('metric') &&
    (data.series.length > 0 || (instance.bindings.series?.length ?? 0) > 0);
  const Body = widgetDef.component;

  // Surface first error across any bound stream so auth/permission recovery stays one click away.
  const erroredStream = data.streams.find((entry) => !!entry.snapshot?.error);

  const menuItems: (MenuItem | 'divider')[] = [
    ...(referencedIds.length > 0 ? [{ label: 'Refresh sources', onSelect: refresh }] : []),
    ...(hasHistory ? [{ label: 'View history', onSelect: onShowHistory }] : []),
    { label: 'Edit widget…', onSelect: onEdit },
    { label: 'Share…', onSelect: onShare },
    'divider' as const,
    ...SIZE_PRESETS.map((p) => ({
      label: p.label,
      checked: p.size.w === instance.size.w && p.size.h === instance.size.h,
      onSelect: () => onResize(p.size.w, p.size.h),
    })),
    'divider' as const,
    { label: 'Remove from dashboard', onSelect: onRemove, danger: true },
  ];

  return (
    <div
      className={`widget-card w-${instance.size.w} h-${instance.size.h}${dragHandlers.isDragging ? ' dragging' : ''}`}
      draggable={grabbable}
      onDragStart={dragHandlers.onDragStart}
      onDragEnter={dragHandlers.onDragEnter}
      onDragOver={dragHandlers.onDragOver}
      onDragEnd={(e) => {
        setGrabbable(false);
        dragHandlers.onDragEnd(e);
      }}
      onDrop={dragHandlers.onDrop}
    >
      <div className="widget-header">
        <button
          type="button"
          className="drag-grip"
          aria-label={`Move ${title}`}
          title="Drag to rearrange"
          onPointerDown={() => setGrabbable(true)}
          onPointerUp={() => setGrabbable(false)}
        >
          ⠿
        </button>
        <span className="widget-title" title={title}>
          {title}
        </span>
        <Menu
          trigger={
            <svg width="15" height="15" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
              <circle cx="3" cy="8" r="1.4" />
              <circle cx="8" cy="8" r="1.4" />
              <circle cx="13" cy="8" r="1.4" />
            </svg>
          }
          ariaLabel={`${title} options`}
          items={menuItems}
        />
      </div>

      {erroredStream?.snapshot?.error && (
        <div className="widget-error" role="status">
          <span>
            {data.streams.length > 1 ? `${erroredStream.stream.name}: ` : ''}
            {erroredStream.snapshot.error}
          </span>
          {erroredStream.snapshot.errorCode === 'permission' && (
            <button
              type="button"
              className="button-small"
              onClick={() => {
                void requestStreamPermission(erroredStream.stream, erroredStream.connection).then(
                  (granted) => granted && refresh(),
                );
              }}
            >
              Grant access
            </button>
          )}
          {erroredStream.snapshot.errorCode === 'auth' && (
            <button
              type="button"
              className="button-small"
              onClick={() => onOpenDataSources(erroredStream.connection?.id)}
            >
              Reconnect…
            </button>
          )}
          {erroredStream.snapshot.errorCode === 'activation' &&
            typeof erroredStream.snapshot.meta?.activationUrl === 'string' && (
              <a
                className="button-small"
                href={erroredStream.snapshot.meta.activationUrl}
                target="_blank"
                rel="noreferrer"
              >
                Activate bridge →
              </a>
            )}
        </div>
      )}

      <div className="widget-body">
        <Body
          instance={instance}
          streams={data.streams}
          series={data.series}
          feedItems={data.feedItems}
          statuses={data.statuses}
          progresses={data.progresses}
          refresh={refresh}
          recordValue={recordValue}
          updateStreamConfig={updateStreamConfig}
          openDataSources={onOpenDataSources}
        />
      </div>
    </div>
  );
}
