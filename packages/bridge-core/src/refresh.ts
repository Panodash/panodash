/**
 * Serializes provider refreshes per session. Providers such as WHOOP rotate
 * the refresh token on every use, so two refreshes racing on one session
 * leave it holding a dead token. Requests in one process share a single
 * flight; across processes the store's refresh lease picks one holder and
 * the rest wait for the token it stores.
 */
import { randomUUID } from 'node:crypto';
import type { BridgeErrorListener, BridgeEventListener } from './events.js';
import { ProviderError, type BridgeProvider, type TokenSet } from './providers.js';
import type { SessionRecord, Store } from './store.js';

export type TokenResult =
  | { ok: true; accessToken: string; expiresAt: number; provider: string }
  | { ok: false; status: number; body: Record<string, unknown>; retryAfterSeconds?: number };

export interface RefreshOptions {
  /** How long one holder may take. Must exceed the slowest provider call,
   * or a second holder can start while the first is still in flight. */
  leaseTtlMs?: number;
  /** How long a request waits for another holder before answering 503. */
  waitTimeoutMs?: number;
}

export const DEFAULT_REFRESH_LEASE_TTL_MS = 15_000;
export const DEFAULT_REFRESH_WAIT_TIMEOUT_MS = 10_000;

const ACCESS_SLACK_MS = 60 * 1000;
const PROVIDER_RETRY_AFTER_SECONDS = 30;
const CONTENDED_RETRY_AFTER_SECONDS = 2;
const COMMIT_ATTEMPTS = 3;

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export function cachedAccess(session: SessionRecord): TokenResult | null {
  if (
    session.accessToken &&
    session.accessExpiresAt &&
    Date.now() < session.accessExpiresAt - ACCESS_SLACK_MS
  ) {
    return {
      ok: true,
      accessToken: session.accessToken,
      expiresAt: session.accessExpiresAt,
      provider: session.provider,
    };
  }
  return null;
}

const unknownSession: TokenResult = { ok: false, status: 404, body: { error: 'Unknown session' } };

function unavailable(retryAfterSeconds: number): TokenResult {
  return {
    ok: false,
    status: 503,
    body: {
      error: 'The provider is temporarily unavailable — try again shortly',
      code: 'provider_unavailable',
    },
    retryAfterSeconds,
  };
}

export interface RefreshCoordinator {
  /** A token for a session whose cached one has expired. */
  refresh(sessionId: string): Promise<TokenResult>;
  isRefreshing(sessionId: string): boolean;
  /** Resolves once this process has no refresh in flight for the session. */
  settled(sessionId: string): Promise<void>;
}

export function createRefreshCoordinator(deps: {
  store: Store;
  providers: Map<string, BridgeProvider>;
  reportError: BridgeErrorListener;
  emit: BridgeEventListener;
  options?: RefreshOptions;
}): RefreshCoordinator {
  const { store, providers, reportError, emit } = deps;
  const leaseTtlMs = deps.options?.leaseTtlMs ?? DEFAULT_REFRESH_LEASE_TTL_MS;
  const waitTimeoutMs = deps.options?.waitTimeoutMs ?? DEFAULT_REFRESH_WAIT_TIMEOUT_MS;
  const flights = new Map<string, Promise<TokenResult>>();

  /** The provider has already rotated the refresh token, so this record is
   * the only copy of the new one: a store hiccup here is worth retrying. */
  async function commit(sessionId: string, leaseId: string, record: SessionRecord): Promise<boolean> {
    for (let attempt = 1; ; attempt += 1) {
      try {
        return await store.commitRefresh(sessionId, leaseId, record);
      } catch (err) {
        if (attempt >= COMMIT_ATTEMPTS) throw err;
        reportError(err, { route: 'token' });
        await sleep(100 * attempt);
      }
    }
  }

  async function refreshWithLease(sessionId: string, leaseId: string): Promise<TokenResult> {
    // Read again now that we hold the lease: the previous holder may have
    // stored rotated tokens between our first read and our claim.
    const session = await store.getSession(sessionId);
    if (!session) return unknownSession;
    const cached = cachedAccess(session);
    const provider = providers.get(session.provider);
    if (cached || !provider) {
      await store.releaseRefreshLease(sessionId, leaseId);
      return cached ?? { ok: false, status: 410, body: { error: 'Provider no longer configured' } };
    }

    let tokens: TokenSet;
    try {
      tokens = await provider.refresh({ refreshToken: session.refreshToken });
    } catch (err) {
      const kind = err instanceof ProviderError ? err.kind : 'transient';
      emit({ type: 'refresh_failed', provider: session.provider, reason: kind });
      if (kind === 'invalid_grant') {
        // If someone else replaced the token while we were asking, the
        // rejection is about a token nobody stores any more.
        const latest = await store.getSession(sessionId);
        if (latest && latest.refreshToken !== session.refreshToken) {
          await store.releaseRefreshLease(sessionId, leaseId);
          return cachedAccess(latest) ?? unavailable(CONTENDED_RETRY_AFTER_SECONDS);
        }
        // The grant is dead; make the client reconnect.
        await store.deleteSession(sessionId);
        emit({ type: 'session_deleted', provider: session.provider, cause: 'invalid_grant', revokedUpstream: false });
        return {
          ok: false,
          status: 401,
          body: { error: 'Provider rejected the refresh — reconnect' },
        };
      }
      reportError(err, { route: 'token' });
      await store.releaseRefreshLease(sessionId, leaseId);
      return unavailable(PROVIDER_RETRY_AFTER_SECONDS);
    }

    const now = Date.now();
    const expiresAt = now + tokens.expiresInSeconds * 1000;
    const record: SessionRecord = {
      ...session,
      refreshToken: tokens.refreshToken ?? session.refreshToken,
      accessToken: tokens.accessToken,
      accessExpiresAt: expiresAt,
      lastUsedAt: now,
      ...(tokens.providerUserId ? { providerUserId: tokens.providerUserId } : {}),
    };
    const result: TokenResult = {
      ok: true,
      accessToken: tokens.accessToken,
      expiresAt,
      provider: session.provider,
    };
    if (await commit(sessionId, leaseId, record)) return result;

    // We lost the lease (it expired while the provider was answering).
    const latest = await store.getSession(sessionId);
    if (!latest) return unknownSession;
    if (latest.refreshToken === session.refreshToken) {
      // Nobody else stored anything, and the token on file is the one we
      // just spent: ours is the only usable copy.
      await store.putSession(sessionId, record);
      return result;
    }
    return cachedAccess(latest) ?? result;
  }

  async function run(sessionId: string): Promise<TokenResult> {
    const leaseId = randomUUID();
    const deadline = Date.now() + waitTimeoutMs;
    let contendedFor: string | null = null;
    for (;;) {
      const session = await store.getSession(sessionId);
      if (!session) return unknownSession;
      const cached = cachedAccess(session);
      if (cached) {
        if (contendedFor) emit({ type: 'refresh_contended', provider: contendedFor, outcome: 'waited' });
        return cached;
      }
      if (await store.acquireRefreshLease(sessionId, leaseId, leaseTtlMs)) {
        try {
          return await refreshWithLease(sessionId, leaseId);
        } catch (err) {
          // Do not make the next request wait out a lease nobody is using.
          await store.releaseRefreshLease(sessionId, leaseId).catch(() => undefined);
          throw err;
        }
      }
      contendedFor = session.provider;
      if (Date.now() >= deadline) {
        emit({ type: 'refresh_contended', provider: contendedFor, outcome: 'timed_out' });
        return unavailable(CONTENDED_RETRY_AFTER_SECONDS);
      }
      // Jitter so a burst of waiters does not re-read in lockstep.
      await sleep(100 + Math.random() * 150);
    }
  }

  return {
    refresh(sessionId) {
      let flight = flights.get(sessionId);
      if (!flight) {
        flight = run(sessionId).finally(() => flights.delete(sessionId));
        flights.set(sessionId, flight);
      }
      return flight;
    },
    isRefreshing: (sessionId) => flights.has(sessionId),
    settled: async (sessionId) => {
      await flights.get(sessionId)?.catch(() => undefined);
    },
  };
}
