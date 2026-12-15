/**
 * Durable state required by the bridge protocol.
 *
 * Hosted operators can implement this interface with a database and
 * application-layer token encryption. The reference bridge includes a
 * single-process JSON file implementation.
 */
export interface SessionRecord {
  provider: string;
  refreshToken: string;
  accessToken?: string;
  accessExpiresAt?: number;
  createdAt: number;
  lastUsedAt: number;
}

export interface PendingRecord {
  session: string;
  provider: string;
  extensionRedirect: string;
  createdAt: number;
}

export interface Store {
  getSession(id: string): Promise<SessionRecord | undefined>;
  putSession(id: string, record: SessionRecord): Promise<void>;
  deleteSession(id: string): Promise<void>;
  /** Optional: record activity without rewriting the token fields, so a
   * concurrent refresh can never be overwritten by a stale copy. Without
   * it the bridge re-reads and re-writes the whole record. */
  touchSession?(id: string, at: number): Promise<void>;
  putPending(state: string, record: PendingRecord): Promise<void>;
  /** Single-use: returns and removes the pending record. */
  takePending(state: string): Promise<PendingRecord | undefined>;
  prunePending(ttlMs: number): Promise<void>;
}
