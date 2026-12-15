import type { ProviderErrorKind } from './providers.js';

export type BridgeRoute =
  | 'health'
  | 'ready'
  | 'providers'
  | 'pairing'
  | 'start'
  | 'callback'
  | 'complete'
  | 'token'
  | 'session'
  | 'other';

export type AuthFailureReason =
  | 'denied'
  | 'provider_error'
  | 'exchange_failed'
  | 'no_refresh_token'
  | 'store_failed'
  /** The pairing behind a v2 flow was used or removed before it finished. */
  | 'pairing_unavailable'
  /** The extension did not redeem its one-time code in time. */
  | 'code_expired'
  | 'verifier_mismatch';

/**
 * What an operator needs for metrics and alerts. By construction an event
 * never carries a session handle, OAuth state or code, token, client
 * address, or subject, so it can be forwarded to any telemetry sink as is.
 */
export type BridgeEvent =
  | { type: 'request'; route: BridgeRoute; method: string; status: number; durationMs: number }
  | { type: 'pairing_created'; provider: string }
  | { type: 'auth_started'; provider: string; protocol: 1 | 2 }
  /** The extension holds a session: at the callback in protocol v1, when
   * it redeems its one-time code in v2. */
  | { type: 'auth_completed'; provider: string; protocol: 1 | 2 }
  | { type: 'auth_failed'; provider: string; reason: AuthFailureReason }
  | { type: 'authorization_denied'; provider: string; phase: 'start' | 'token'; status: number }
  | { type: 'token_served'; provider: string; source: 'cache' | 'refresh' }
  | { type: 'refresh_failed'; provider: string; reason: ProviderErrorKind }
  /** Another holder had the refresh lease: `waited` got the token it
   * stored, `timed_out` gave up and answered 503. */
  | { type: 'refresh_contended'; provider: string; outcome: 'waited' | 'timed_out' }
  | {
      type: 'session_deleted';
      provider: string;
      cause: 'disconnect' | 'invalid_grant';
      revokedUpstream: boolean;
    };

export type BridgeEventListener = (event: BridgeEvent) => void;

export type BridgeErrorListener = (error: unknown, info: { route: BridgeRoute }) => void;
