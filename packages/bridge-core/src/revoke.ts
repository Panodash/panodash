import type { BridgeProvider } from './providers.js';
import type { Store } from './store.js';

export interface RevokeSessionResult {
  /** The session existed and has been deleted. */
  found: boolean;
  provider?: string;
  /** The provider confirmed the grant is gone. False when the provider has
   * no revocation call or the call failed; the session is deleted either way. */
  revokedUpstream: boolean;
}

/**
 * End a session: delete it from the store, then revoke the grant at the
 * provider where the adapter supports it. Disconnect uses this, and it is
 * exported so an operator's cleanup jobs and account deletion do exactly
 * the same thing.
 *
 * The session is deleted first so it stops working immediately even when
 * the provider is slow or down. Upstream revocation is best effort.
 */
export async function revokeSession(
  deps: {
    store: Store;
    providers: Map<string, BridgeProvider>;
    onError?: (error: unknown) => void;
  },
  sessionId: string,
): Promise<RevokeSessionResult> {
  const session = await deps.store.getSession(sessionId);
  if (!session) return { found: false, revokedUpstream: false };
  await deps.store.deleteSession(sessionId);
  const provider = deps.providers.get(session.provider);
  if (!provider?.revoke) return { found: true, provider: session.provider, revokedUpstream: false };
  try {
    await provider.revoke({
      refreshToken: session.refreshToken,
      accessToken: session.accessToken,
      accessExpiresAt: session.accessExpiresAt,
      providerUserId: session.providerUserId,
    });
    return { found: true, provider: session.provider, revokedUpstream: true };
  } catch (err) {
    deps.onError?.(err);
    return { found: true, provider: session.provider, revokedUpstream: false };
  }
}
