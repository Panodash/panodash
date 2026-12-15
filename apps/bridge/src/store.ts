/**
 * Session store for the Panodash auth bridge.
 *
 * Three tables:
 * - sessions: session id -> refresh token custody for one connection.
 * - pending:  OAuth state or one-time code -> the connect flow in flight.
 * - pairings: pairing id -> a connect attempt awaiting account approval.
 *
 * Default is in-memory; pass a file path to persist as JSON. The file
 * contains refresh tokens in plaintext — operators must keep it private
 * (0600) and on an encrypted volume. It is owned by exactly one bridge
 * process: two instances sharing a file would overwrite each other.
 * Instances beyond personal scale should swap this for a real database;
 * the Store interface is the seam.
 */
import {
  closeSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname } from 'node:path';
import type {
  PairingRecord,
  PendingRecord,
  SessionRecord,
  Store,
} from '@panodash/bridge-core';

interface StoreData {
  sessions: Record<string, SessionRecord>;
  pending: Record<string, PendingRecord>;
  pairings: Record<string, PairingRecord>;
}

/** What a pending record written before `expiresAt` existed was given. */
const LEGACY_PENDING_TTL_MS = 10 * 60 * 1000;

/** The store file exists but cannot be trusted. Never carries file contents. */
export class StoreCorruptError extends Error {
  constructor(filePath: string, reason: string) {
    super(`Session store ${filePath} ${reason}`);
    this.name = 'StoreCorruptError';
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

/** Keys arrive from requests, so never let one resolve to an inherited
 * property such as `constructor`. */
function own<T>(table: Record<string, T>, key: string): T | undefined {
  return Object.hasOwn(table, key) ? table[key] : undefined;
}

/** Only a missing file means "first run". Anything else — unreadable,
 * truncated, not JSON, wrong shape — throws, because starting empty would
 * overwrite every stored refresh token on the next write. */
function load(filePath: string): StoreData | null {
  let raw: string;
  try {
    raw = readFileSync(filePath, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw new StoreCorruptError(filePath, `could not be read (${(err as NodeJS.ErrnoException).code ?? 'unknown error'})`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new StoreCorruptError(filePath, 'is not valid JSON');
  }
  if (!isRecord(parsed)) throw new StoreCorruptError(filePath, 'does not hold a store object');
  const sessions = parsed.sessions ?? {};
  const pending = parsed.pending ?? {};
  // Absent in files written before pairing existed.
  const pairings = parsed.pairings ?? {};
  if (!isRecord(sessions) || !isRecord(pending) || !isRecord(pairings)) {
    throw new StoreCorruptError(filePath, 'has a malformed sessions, pending, or pairings table');
  }
  for (const record of Object.values(sessions)) {
    if (!isRecord(record) || typeof record.provider !== 'string' || typeof record.refreshToken !== 'string') {
      throw new StoreCorruptError(filePath, 'holds a malformed session record');
    }
  }
  for (const record of Object.values(pending)) {
    if (!isRecord(record) || typeof record.createdAt !== 'number') {
      throw new StoreCorruptError(filePath, 'holds a malformed pending record');
    }
    if (typeof record.expiresAt !== 'number') record.expiresAt = record.createdAt + LEGACY_PENDING_TTL_MS;
  }
  for (const record of Object.values(pairings)) {
    if (!isRecord(record) || typeof record.status !== 'string' || typeof record.expiresAt !== 'number') {
      throw new StoreCorruptError(filePath, 'holds a malformed pairing record');
    }
  }
  return {
    sessions: sessions as Record<string, SessionRecord>,
    pending: pending as Record<string, PendingRecord>,
    pairings: pairings as Record<string, PairingRecord>,
  };
}

/** Flush the rename itself: without it a crash can leave the directory
 * entry pointing at the old file even though the new one was synced. */
function syncDirectory(dir: string): void {
  let fd: number | undefined;
  try {
    fd = openSync(dir, 'r');
    fsyncSync(fd);
  } catch (err) {
    // Some platforms and filesystems cannot fsync a directory.
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== 'EISDIR' && code !== 'EPERM' && code !== 'EINVAL' && code !== 'ENOTSUP' && code !== 'EACCES') {
      throw err;
    }
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

export function createStore(filePath?: string): Store {
  let data: StoreData = { sessions: {}, pending: {}, pairings: {} };
  /** Refresh leases live in memory only: this store has a single owner
   * process, and a lease never needs to outlive it. */
  const leases = new Map<string, { leaseId: string; until: number }>();
  const holdsLease = (id: string, leaseId: string) => {
    const lease = leases.get(id);
    return !!lease && lease.leaseId === leaseId && lease.until > Date.now();
  };

  /** Synchronous on purpose: a mutation and its durable write are one step
   * to every other request, so writes can never interleave or reorder. */
  function save(): void {
    if (!filePath) return;
    const dir = dirname(filePath);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const tmp = `${filePath}.${process.pid}.tmp`;
    let fd: number | undefined;
    try {
      fd = openSync(tmp, 'w', 0o600);
      writeFileSync(fd, JSON.stringify(data));
      fsyncSync(fd);
      closeSync(fd);
      fd = undefined;
      renameSync(tmp, filePath);
    } catch (err) {
      if (fd !== undefined) closeSync(fd);
      rmSync(tmp, { force: true });
      throw err;
    }
    syncDirectory(dir);
  }

  function resolvePairing(
    id: string,
    at: number,
    resolution: { status: 'approved'; subject: string } | { status: 'denied' },
  ): boolean {
    const record = own(data.pairings, id);
    if (!record || record.status !== 'pending' || record.expiresAt <= at) return false;
    data.pairings[id] = { ...record, ...resolution };
    save();
    return true;
  }

  if (filePath) {
    const loaded = load(filePath);
    if (loaded) data = loaded;
    // First run: prove the location is writable now rather than on the
    // first connection.
    else save();
  }

  return {
    getSession: async (id) => own(data.sessions, id),
    putSession: async (id, record) => {
      data.sessions[id] = record;
      save();
    },
    deleteSession: async (id) => {
      leases.delete(id);
      if (!Object.hasOwn(data.sessions, id)) return;
      delete data.sessions[id];
      save();
    },
    acquireRefreshLease: async (id, leaseId, ttlMs) => {
      if (!Object.hasOwn(data.sessions, id)) return false;
      const now = Date.now();
      const current = leases.get(id);
      if (current && current.until > now) return false;
      leases.set(id, { leaseId, until: now + ttlMs });
      return true;
    },
    commitRefresh: async (id, leaseId, record) => {
      if (!Object.hasOwn(data.sessions, id) || !holdsLease(id, leaseId)) return false;
      data.sessions[id] = record;
      save();
      leases.delete(id);
      return true;
    },
    releaseRefreshLease: async (id, leaseId) => {
      if (leases.get(id)?.leaseId === leaseId) leases.delete(id);
    },
    touchSession: async (id, at) => {
      const record = own(data.sessions, id);
      if (!record) return;
      data.sessions[id] = { ...record, lastUsedAt: at };
      save();
    },
    putPending: async (state, record) => {
      data.pending[state] = record;
      save();
    },
    takePending: async (state) => {
      const record = own(data.pending, state);
      if (record) {
        delete data.pending[state];
        save();
      }
      return record;
    },
    putPairing: async (id, record) => {
      data.pairings[id] = record;
      save();
    },
    getPairing: async (id) => own(data.pairings, id),
    approvePairing: async (id, subject, at) => resolvePairing(id, at, { status: 'approved', subject }),
    denyPairing: async (id, at) => resolvePairing(id, at, { status: 'denied' }),
    takePairing: async (id) => {
      const record = own(data.pairings, id);
      if (record) {
        delete data.pairings[id];
        save();
      }
      return record;
    },
    pruneExpired: async (cutoff) => {
      let dirty = false;
      for (const table of [data.pending, data.pairings]) {
        for (const [key, record] of Object.entries(table)) {
          if (record.expiresAt <= cutoff) {
            delete table[key];
            dirty = true;
          }
        }
      }
      if (dirty) save();
    },
  };
}
