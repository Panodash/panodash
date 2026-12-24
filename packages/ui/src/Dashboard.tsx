import { useRef, useState } from 'react';
import type { DashboardSettings } from '@panodash/widget-sdk';
import { WidgetShell } from './WidgetShell';

/**
 * The widget grid. Rearranging is drag-to-reorder: grab a card's grip and
 * hover over another card — the dragged card slots in live, and dropping
 * commits the order.
 */
export function Dashboard({
  settings,
  onReorder,
  onCommitOrder,
  onEdit,
  onRemove,
  onResize,
  onShowHistory,
  onShare,
  onUpdateStream,
  onOpenDataSources,
}: {
  settings: DashboardSettings;
  onReorder: (fromId: string, toId: string) => void;
  onCommitOrder: () => void;
  onEdit: (id: string) => void;
  onRemove: (id: string) => void;
  onResize: (id: string, w: number, h: number) => void;
  onShowHistory: (id: string) => void;
  onShare: (id: string) => void;
  onUpdateStream: (streamId: string, patch: Record<string, unknown>) => Promise<void>;
  onOpenDataSources: (connectionId?: string) => void;
}) {
  const [dragId, setDragId] = useState<string | null>(null);
  const lastSwap = useRef(0);

  return (
    <div className="dashboard">
      {settings.widgets.map((instance) => (
        <WidgetShell
          key={instance.id}
          instance={instance}
          settings={settings}
          onEdit={() => onEdit(instance.id)}
          onRemove={() => onRemove(instance.id)}
          onResize={(w, h) => onResize(instance.id, w, h)}
          onShowHistory={() => onShowHistory(instance.id)}
          onShare={() => onShare(instance.id)}
          onUpdateStream={onUpdateStream}
          onOpenDataSources={onOpenDataSources}
          dragHandlers={{
            isDragging: dragId === instance.id,
            onDragStart: (e) => {
              setDragId(instance.id);
              e.dataTransfer.effectAllowed = 'move';
              e.dataTransfer.setData('text/plain', instance.id);
            },
            onDragEnter: (e) => {
              if (dragId && dragId !== instance.id) e.preventDefault();
            },
            onDragOver: (e) => {
              if (!dragId || dragId === instance.id) return;
              e.preventDefault();
              e.dataTransfer.dropEffect = 'move';
              const now = performance.now();
              if (now - lastSwap.current > 120) {
                lastSwap.current = now;
                onReorder(dragId, instance.id);
              }
            },
            onDrop: (e) => {
              e.preventDefault();
              setDragId(null);
              onCommitOrder();
            },
            onDragEnd: () => {
              setDragId(null);
              onCommitOrder();
            },
          }}
        />
      ))}
    </div>
  );
}
