import { useEffect, useState } from 'react';
import {
  BridgeActivationRequiredError,
  cancelBridgePairing,
  getPendingBridgePairing,
  type BridgeConnectOutcome,
  type BridgePairingPrompt,
} from '@panodash/core/bridge';

/**
 * Pre-connection state for OAuth widgets: one button that runs the consent
 * flow (must stay inside the click gesture) and refreshes on success.
 *
 * A bridge that pairs connections with an account adds a step in between:
 * the user finishes on the operator's page, in a tab the first click
 * opened, and then continues here.
 */
export function ConnectPrompt({
  service,
  onConnect,
  onConnected,
  pairingFor,
}: {
  service: string;
  onConnect: () => Promise<BridgeConnectOutcome | void>;
  onConnected: () => void;
  /** The widget whose bridge connection this prompt makes, so a connect
   * attempt started in another tab can be resumed here. */
  pairingFor?: string;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<{ message: string; activationUrl?: string } | null>(null);
  const [pairing, setPairing] = useState<BridgePairingPrompt | null>(null);
  const [waiting, setWaiting] = useState(false);

  useEffect(() => {
    if (!pairingFor) return;
    let current = true;
    void getPendingBridgePairing(pairingFor).then((pending) => {
      if (current && pending) setPairing(pending);
    });
    return () => {
      current = false;
    };
  }, [pairingFor]);

  const connect = () => {
    setBusy(true);
    setError(null);
    setWaiting(false);
    onConnect()
      .then((outcome) => {
        if (outcome?.status === 'pairing') {
          setPairing(outcome.pairing);
          setWaiting(outcome.waiting);
          return;
        }
        setPairing(null);
        onConnected();
      })
      .catch(async (err: unknown) => {
        // A closed consent window leaves the pairing usable; a refusal from
        // the bridge removes it. Show whichever state is true now.
        const pending = pairingFor ? await getPendingBridgePairing(pairingFor).catch(() => undefined) : undefined;
        setPairing(pending ?? null);
        setError({
          message: err instanceof Error ? err.message : String(err),
          ...(err instanceof BridgeActivationRequiredError ? { activationUrl: err.activationUrl } : {}),
        });
      })
      .finally(() => setBusy(false));
  };

  const startOver = () => {
    setError(null);
    setWaiting(false);
    setPairing(null);
    if (pairingFor) void cancelBridgePairing(pairingFor);
  };

  const errorLine = error && (
    <p className="connect-error" role="alert">
      <span>{error.message}</span>
      {error.activationUrl && (
        <>
          {' '}
          <a href={error.activationUrl} target="_blank" rel="noreferrer">
            Activate bridge →
          </a>
        </>
      )}
    </p>
  );

  if (pairing) {
    return (
      <div className="connect-prompt">
        <p>Finish on the page Panodash opened. Continue only if it shows this code:</p>
        <p className="connect-code">{pairing.userCode}</p>
        <div className="connect-actions">
          <button type="button" className="button-primary" disabled={busy} onClick={connect}>
            {busy ? 'Connecting…' : `Continue to ${service}`}
          </button>
          <a href={pairing.verificationUrl} target="_blank" rel="noreferrer">
            Reopen the page
          </a>
          <button type="button" className="connect-link" disabled={busy} onClick={startOver}>
            Start over
          </button>
        </div>
        {waiting && !error && (
          <p className="connect-note" role="status">
            Not confirmed yet. Finish on the opened page, then continue.
          </p>
        )}
        {errorLine}
      </div>
    );
  }

  return (
    <div className="connect-prompt">
      <p>Connect your {service} account to start tracking.</p>
      <button type="button" className="button-primary" disabled={busy} onClick={connect}>
        {busy ? 'Connecting…' : `Connect ${service}`}
      </button>
      {errorLine}
    </div>
  );
}
