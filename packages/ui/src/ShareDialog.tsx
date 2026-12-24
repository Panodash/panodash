import { useId, useMemo, useState } from 'react';
import type { DataStream, WidgetInstance } from '@panodash/widget-sdk';
import { widgetToSnippet } from '@panodash/core/share';
import { ModalDialog } from './ModalDialog';

/**
 * Exports a widget + sanitized stream blueprints as portable JSON.
 * Credentials and connection IDs are stripped automatically.
 */
export function ShareDialog({
  instance,
  streams,
  onClose,
}: {
  instance: WidgetInstance;
  streams: DataStream[];
  onClose: () => void;
}) {
  const titleId = useId();
  const [copied, setCopied] = useState(false);
  const json = useMemo(
    () => JSON.stringify(widgetToSnippet(instance, streams), null, 2),
    [instance, streams],
  );

  async function copy() {
    await navigator.clipboard.writeText(json);
    setCopied(true);
    setTimeout(() => setCopied(false), 1800);
  }

  return (
    <ModalDialog className="dialog" labelledBy={titleId} onClose={onClose}>
      <div className="dialog-header">
        <h1 id={titleId} className="dialog-title">
          Share widget
        </h1>
        <button type="button" className="icon-button" aria-label="Close" onClick={onClose}>
          ✕
        </button>
      </div>
      <p className="share-note">
        Anyone with Panodash can paste this snippet under <strong>+ Add widget → Import</strong>.
        All credentials and account IDs have been stripped — recipients map each stream blueprint to
        their own connections.
      </p>
      <textarea
        className="share-code"
        readOnly
        rows={14}
        value={json}
        aria-label="Shareable widget snippet"
        onFocus={(e) => e.currentTarget.select()}
      />
      <div className="dialog-actions">
        <button type="button" className="button-ghost" onClick={onClose}>
          Close
        </button>
        <button type="button" className="button-primary" onClick={() => void copy()}>
          {copied ? 'Copied!' : 'Copy snippet'}
        </button>
      </div>
    </ModalDialog>
  );
}
