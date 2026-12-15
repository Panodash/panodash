/**
 * Durable state required by the bridge protocol.
 *
 * Hosted operators can implement this interface with a database and
 * application-layer token encryption. The reference bridge includes a
 * single-process JSON file implementation. `@panodash/bridge-core/testing`
 * exports the checks every implementation must pass.
 */
export interface SessionRecord {
  provider: string;
  refreshToken: string;
  accessToken?: string;
  accessExpiresAt?: number;
  createdAt: number;
  lastUsedAt: number;
  /** The provider's stable identifier for the user, when the adapter can
   * supply one. Needed to revoke some grants upstream and to match a
   * provider's deauthorization notice to a session. */
  providerUserId?: string;
  /** Opaque reference to whoever the operator says owns this session, as
   * returned by `authorizeSession`. The bridge stores and echoes it; it
   * never interprets it. */
  subject?: string;
}

export interface PendingRecord {
  session: string;
  provider: string;
  extensionRedirect: string;
  createdAt: number;
  subject?: string;
}

export interface Store {
  getSession(id: string): Promise<SessionRecord | undefined>;
  putSession(id: string, record: SessionRecord): Promise<void>;
  deleteSession(id: string): Promise<void>;
  /** Optional: record activity without rewriting the token fields, so a
   * concurrent refresh can never be overwritten by a stale copy. Without
   * it the bridge re-reads and re-writes the whole record. */
  touchSession?(id: string, at: number): Promise<void>;

  /**
   * Claim the exclusive right to refresh a session for `ttlMs`. Must be one
   * atomic step: of any number of concurrent callers exactly one gets
   * `true`. Returns `false` while another holder's lease is live, and for a
   * session that does not exist. An expired lease can be claimed.
   *
   * In SQL this is a single conditional UPDATE on the session row, which
   * also works through a transaction-mode connection pooler. Do not
   * implement it with session-level advisory locks or by holding a row
   * lock: the bridge calls the provider between acquiring and committing.
   */
  acquireRefreshLease(id: string, leaseId: string, ttlMs: number): Promise<boolean>;
  /**
   * Store the refreshed record and clear the lease, only if `leaseId`
   * still holds it and the session still exists. Returns whether it wrote.
   * Must never recreate a deleted session.
   */
  commitRefresh(id: string, leaseId: string, record: SessionRecord): Promise<boolean>;
  /** Clear the lease if `leaseId` holds it; otherwise do nothing. */
  releaseRefreshLease(id: string, leaseId: string): Promise<void>;

  putPending(state: string, record: PendingRecord): Promise<void>;
  /** Single-use: returns and removes the pending record. */
  takePending(state: string): Promise<PendingRecord | undefined>;
  prunePending(ttlMs: number): Promise<void>;
}
