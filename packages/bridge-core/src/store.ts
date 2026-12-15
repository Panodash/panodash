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
   * returned by `authorizeSession` or given to `approvePairing`. The bridge
   * stores and echoes it; it never interprets it. */
  subject?: string;
}

/**
 * A connect flow in progress. One record type covers both steps of it:
 *
 * - while the user is at the provider, keyed by the OAuth `state`;
 * - in protocol v2, after the provider callback, keyed by a hash of the
 *   one-time code the extension redeems (`stage: 'complete'`).
 *
 * The bridge decides the keys; a store treats them as opaque.
 */
export interface PendingRecord {
  session: string;
  provider: string;
  extensionRedirect: string;
  createdAt: number;
  /** The bridge rejects the record after this time; `pruneExpired`
   * removes it. */
  expiresAt: number;
  subject?: string;
  /** Protocol v2: the PKCE S256 challenge whose verifier redeems the
   * one-time code. Its presence marks a v2 flow. */
  codeChallenge?: string;
  /** Protocol v2: id of the pairing this flow consumes when it yields a
   * session. */
  pairing?: string;
  stage?: 'complete';
}

/**
 * Protocol v2: links one extension connect attempt to an operator account.
 * The extension creates it, the operator's account page approves or denies
 * it, and the connect flow that follows consumes it.
 *
 * The id a pairing is stored under is a hash; neither the handle the
 * extension holds nor the token in the verification URL can be recovered
 * from the store.
 */
export interface PairingRecord {
  provider: string;
  codeChallenge: string;
  /** Short code shown by the extension and by the operator's page, so the
   * user can tell that both are the same connect attempt. */
  userCode: string;
  status: 'pending' | 'approved' | 'denied';
  /** Set on approval. */
  subject?: string;
  createdAt: number;
  expiresAt: number;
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

  putPending(key: string, record: PendingRecord): Promise<void>;
  /** Single-use: atomically returns and removes the pending record, so of
   * any number of concurrent callers at most one gets it. */
  takePending(key: string): Promise<PendingRecord | undefined>;

  putPairing(id: string, record: PairingRecord): Promise<void>;
  getPairing(id: string): Promise<PairingRecord | undefined>;
  /**
   * Atomically mark a pairing approved for `subject`, only if it is still
   * `pending` and `expiresAt` is later than `at`. Returns whether this call
   * approved it. A pairing is resolved once: approving or denying an
   * already resolved pairing changes nothing and returns `false`.
   */
  approvePairing(id: string, subject: string, at: number): Promise<boolean>;
  /** The same, marking it denied. */
  denyPairing(id: string, at: number): Promise<boolean>;
  /** Single-use: atomically returns and removes the pairing. */
  takePairing(id: string): Promise<PairingRecord | undefined>;

  /** Remove pending records and pairings whose `expiresAt` is at or before
   * `cutoff`. Housekeeping only: the bridge checks expiry itself. */
  pruneExpired(cutoff: number): Promise<void>;
}
