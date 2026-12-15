/**
 * Conformance checks for `Store` implementations.
 *
 * Framework-free: each check is a name and an async function that throws
 * on failure, so it plugs into any test runner:
 *
 *   for (const check of storeConformanceChecks) {
 *     test(check.name, () => check.run(() => createMyStore()));
 *   }
 *
 * `makeStore` must return a store that shares no state with stores from
 * earlier calls (a fresh schema, table prefix, or file).
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { PairingRecord, PendingRecord, SessionRecord, Store } from './store.js';

export type StoreFactory = () => Store | Promise<Store>;

export interface StoreConformanceCheck {
  name: string;
  run(makeStore: StoreFactory): Promise<void>;
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function session(overrides: Partial<SessionRecord> = {}): SessionRecord {
  return {
    provider: 'whoop',
    refreshToken: 'refresh-1',
    accessToken: 'access-1',
    accessExpiresAt: 1_900_000_000_000,
    createdAt: 1_700_000_000_000,
    lastUsedAt: 1_700_000_000_000,
    ...overrides,
  };
}

function pending(overrides: Partial<PendingRecord> = {}): PendingRecord {
  return {
    session: 'session-1',
    provider: 'whoop',
    extensionRedirect: 'https://abcdefghijklmnopabcdefghijklmnop.chromiumapp.org/',
    createdAt: Date.now(),
    expiresAt: Date.now() + 600_000,
    ...overrides,
  };
}

function pairing(overrides: Partial<PairingRecord> = {}): PairingRecord {
  return {
    provider: 'whoop',
    codeChallenge: 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM',
    userCode: 'BCDF-2345',
    status: 'pending',
    createdAt: Date.now(),
    expiresAt: Date.now() + 600_000,
    ...overrides,
  };
}

export const storeConformanceChecks: StoreConformanceCheck[] = [
  {
    name: 'stores, returns, and deletes a session with every field',
    async run(makeStore) {
      const store = await makeStore();
      const id = randomUUID();
      assert.equal(await store.getSession(id), undefined);
      const record = session({ providerUserId: 'user-42', subject: 'account-7' });
      await store.putSession(id, record);
      assert.deepEqual({ ...(await store.getSession(id)) }, record);
      await store.deleteSession(id);
      assert.equal(await store.getSession(id), undefined);
      await store.deleteSession(id);
    },
  },
  {
    name: 'keeps sessions apart',
    async run(makeStore) {
      const store = await makeStore();
      const [first, second] = [randomUUID(), randomUUID()];
      await store.putSession(first, session({ refreshToken: 'first' }));
      await store.putSession(second, session({ refreshToken: 'second' }));
      await store.deleteSession(first);
      assert.equal(await store.getSession(first), undefined);
      assert.equal((await store.getSession(second))?.refreshToken, 'second');
    },
  },
  {
    name: 'returns a pending record exactly once, with every field',
    async run(makeStore) {
      const store = await makeStore();
      const state = randomUUID();
      const record = pending({
        subject: 'account-7',
        codeChallenge: 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM',
        pairing: 'pairing-id',
        stage: 'complete',
      });
      await store.putPending(state, record);
      assert.deepEqual({ ...(await store.takePending(state)) }, record);
      assert.equal(await store.takePending(state), undefined);
      assert.equal(await store.takePending(randomUUID()), undefined);
    },
  },
  {
    name: 'gives a pending record to only one of several concurrent takers',
    async run(makeStore) {
      const store = await makeStore();
      const state = randomUUID();
      await store.putPending(state, pending());
      const taken = await Promise.all(Array.from({ length: 10 }, () => store.takePending(state)));
      assert.equal(taken.filter(Boolean).length, 1);
    },
  },
  {
    name: 'prunes only pending records and pairings that expired by the cutoff',
    async run(makeStore) {
      const store = await makeStore();
      const now = Date.now();
      const [stale, fresh, stalePairing, freshPairing] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
      await store.putPending(stale, pending({ expiresAt: now - 60_000 }));
      await store.putPending(fresh, pending({ expiresAt: now - 10_000 }));
      await store.putPairing(stalePairing, pairing({ expiresAt: now - 60_000 }));
      await store.putPairing(freshPairing, pairing({ expiresAt: now - 10_000 }));
      const id = randomUUID();
      await store.putSession(id, session());
      // The cutoff, not the clock, decides: the bridge prunes with a grace.
      await store.pruneExpired(now - 30_000);
      assert.equal(await store.takePending(stale), undefined);
      assert.ok(await store.takePending(fresh));
      assert.equal(await store.getPairing(stalePairing), undefined);
      assert.ok(await store.getPairing(freshPairing));
      assert.ok(await store.getSession(id));
    },
  },
  {
    name: 'stores a pairing and returns it exactly once when taken',
    async run(makeStore) {
      const store = await makeStore();
      const id = randomUUID();
      assert.equal(await store.getPairing(id), undefined);
      const record = pairing();
      await store.putPairing(id, record);
      assert.deepEqual({ ...(await store.getPairing(id)) }, record);
      const taken = await Promise.all(Array.from({ length: 10 }, () => store.takePairing(id)));
      assert.equal(taken.filter(Boolean).length, 1);
      assert.equal(await store.getPairing(id), undefined);
    },
  },
  {
    name: 'approves a pending pairing once and records the subject',
    async run(makeStore) {
      const store = await makeStore();
      const id = randomUUID();
      const record = pairing();
      await store.putPairing(id, record);
      const approvals = await Promise.all(
        Array.from({ length: 10 }, (_, i) => store.approvePairing(id, `account-${i}`, Date.now())),
      );
      assert.equal(approvals.filter(Boolean).length, 1);
      const stored = await store.getPairing(id);
      assert.equal(stored?.status, 'approved');
      assert.equal(stored?.subject, `account-${approvals.indexOf(true)}`);
      assert.deepEqual({ ...stored, status: 'pending', subject: undefined }, { ...record, subject: undefined });
      // Resolved is final.
      assert.equal(await store.denyPairing(id, Date.now()), false);
      assert.equal((await store.getPairing(id))?.status, 'approved');
    },
  },
  {
    name: 'denies a pending pairing once, and never approves it afterwards',
    async run(makeStore) {
      const store = await makeStore();
      const id = randomUUID();
      await store.putPairing(id, pairing());
      assert.equal(await store.denyPairing(id, Date.now()), true);
      assert.equal(await store.denyPairing(id, Date.now()), false);
      assert.equal(await store.approvePairing(id, 'account-7', Date.now()), false);
      const stored = await store.getPairing(id);
      assert.equal(stored?.status, 'denied');
      assert.equal(stored?.subject, undefined);
    },
  },
  {
    name: 'refuses to resolve a pairing that is unknown or past its expiry',
    async run(makeStore) {
      const store = await makeStore();
      const id = randomUUID();
      const expiresAt = Date.now() + 600_000;
      await store.putPairing(id, pairing({ expiresAt }));
      // `at` is the clock the store must use, so this is exact.
      assert.equal(await store.approvePairing(id, 'account-7', expiresAt), false);
      assert.equal(await store.denyPairing(id, expiresAt + 1), false);
      assert.equal((await store.getPairing(id))?.status, 'pending');
      assert.equal(await store.approvePairing(id, 'account-7', expiresAt - 1), true);
      assert.equal(await store.approvePairing(randomUUID(), 'account-7', Date.now()), false);
      assert.equal(await store.denyPairing(randomUUID(), Date.now()), false);
    },
  },
  {
    name: 'grants the refresh lease to exactly one of several concurrent claimants',
    async run(makeStore) {
      const store = await makeStore();
      const id = randomUUID();
      await store.putSession(id, session());
      const claims = await Promise.all(
        Array.from({ length: 10 }, () => store.acquireRefreshLease(id, randomUUID(), 5_000)),
      );
      assert.equal(claims.filter(Boolean).length, 1);
    },
  },
  {
    name: 'refuses a refresh lease on a session that does not exist',
    async run(makeStore) {
      const store = await makeStore();
      assert.equal(await store.acquireRefreshLease(randomUUID(), randomUUID(), 5_000), false);
    },
  },
  {
    name: 'holds the refresh lease until it is released',
    async run(makeStore) {
      const store = await makeStore();
      const id = randomUUID();
      const [holder, other] = [randomUUID(), randomUUID()];
      await store.putSession(id, session());
      assert.equal(await store.acquireRefreshLease(id, holder, 5_000), true);
      assert.equal(await store.acquireRefreshLease(id, other, 5_000), false);
      // Only the holder can release.
      await store.releaseRefreshLease(id, other);
      assert.equal(await store.acquireRefreshLease(id, other, 5_000), false);
      await store.releaseRefreshLease(id, holder);
      assert.equal(await store.acquireRefreshLease(id, other, 5_000), true);
    },
  },
  {
    name: 'lets an expired refresh lease be claimed, and refuses the old holder',
    async run(makeStore) {
      const store = await makeStore();
      const id = randomUUID();
      const [slow, next] = [randomUUID(), randomUUID()];
      await store.putSession(id, session());
      assert.equal(await store.acquireRefreshLease(id, slow, 40), true);
      await sleep(120);
      assert.equal(await store.acquireRefreshLease(id, next, 5_000), true);
      assert.equal(await store.commitRefresh(id, slow, session({ refreshToken: 'from-slow' })), false);
      assert.equal((await store.getSession(id))?.refreshToken, 'refresh-1');
      assert.equal(await store.commitRefresh(id, next, session({ refreshToken: 'from-next' })), true);
      assert.equal((await store.getSession(id))?.refreshToken, 'from-next');
    },
  },
  {
    name: 'commits a refresh only for the lease holder, and frees the lease',
    async run(makeStore) {
      const store = await makeStore();
      const id = randomUUID();
      const [holder, other] = [randomUUID(), randomUUID()];
      await store.putSession(id, session());
      assert.equal(await store.commitRefresh(id, other, session({ refreshToken: 'no-lease' })), false);
      assert.equal(await store.acquireRefreshLease(id, holder, 5_000), true);
      assert.equal(await store.commitRefresh(id, other, session({ refreshToken: 'wrong-lease' })), false);
      const refreshed = session({
        refreshToken: 'refresh-2',
        accessToken: 'access-2',
        providerUserId: 'user-42',
        subject: 'account-7',
      });
      assert.equal(await store.commitRefresh(id, holder, refreshed), true);
      assert.deepEqual({ ...(await store.getSession(id)) }, refreshed);
      assert.equal(await store.acquireRefreshLease(id, other, 5_000), true);
    },
  },
  {
    name: 'never recreates a session that was deleted during a refresh',
    async run(makeStore) {
      const store = await makeStore();
      const id = randomUUID();
      const holder = randomUUID();
      await store.putSession(id, session());
      assert.equal(await store.acquireRefreshLease(id, holder, 5_000), true);
      await store.deleteSession(id);
      assert.equal(await store.commitRefresh(id, holder, session({ refreshToken: 'refresh-2' })), false);
      assert.equal(await store.getSession(id), undefined);
      await store.releaseRefreshLease(id, holder);
    },
  },
  {
    name: 'does not carry a refresh lease over to a session recreated under the same id',
    async run(makeStore) {
      const store = await makeStore();
      const id = randomUUID();
      await store.putSession(id, session());
      assert.equal(await store.acquireRefreshLease(id, randomUUID(), 5_000), true);
      await store.deleteSession(id);
      await store.putSession(id, session());
      assert.equal(await store.acquireRefreshLease(id, randomUUID(), 5_000), true);
    },
  },
  {
    name: 'touchSession, when implemented, changes only lastUsedAt',
    async run(makeStore) {
      const store = await makeStore();
      if (!store.touchSession) return;
      const id = randomUUID();
      const record = session({ providerUserId: 'user-42' });
      await store.putSession(id, record);
      await store.touchSession(id, 1_800_000_000_000);
      assert.deepEqual({ ...(await store.getSession(id)) }, { ...record, lastUsedAt: 1_800_000_000_000 });
      await store.touchSession(randomUUID(), 1_800_000_000_000);
    },
  },
];

/** Run every check in order; throws the first failure, prefixed with the
 * name of the check. For runners without per-test reporting. */
export async function assertStoreConformance(makeStore: StoreFactory): Promise<void> {
  for (const check of storeConformanceChecks) {
    try {
      await check.run(makeStore);
    } catch (err) {
      throw new Error(`Store conformance failed: ${check.name}`, { cause: err });
    }
  }
}
