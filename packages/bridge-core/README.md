# `@panodash/bridge-core`

Provider-neutral OAuth bridge protocol and provider adapters for
Panodash-compatible bridges.

The package contains the reusable HTTP handler, protocol validation, WHOOP and
Withings adapters, and asynchronous storage and authorization contracts. It
does not include billing, user accounts, infrastructure, or a production
database.

## Install

```bash
npm install @panodash/bridge-core
```

Node.js 22 or newer is required.

## Use

```ts
import {
  createBridgeServer,
  loadProviders,
  type Store,
} from '@panodash/bridge-core';

const providers = loadProviders(process.env);
const store: Store = createYourStore();

createBridgeServer({
  baseUrl: 'https://bridge.example.com',
  providers,
  store,
}).listen(8787);
```

`createBridgeHandler(config)` returns the same bridge as a plain
`(req, res)` handler, for serving it from a server you already run. Route to
it by hostname. Its CORS headers allow any origin, which is safe only because
the bridge uses no cookies; never apply them to a cookie-authenticated site
in the same process.

## Implementing `Store`

`Store` is asynchronous so operators can use Postgres or another durable
database. Refresh tokens are sensitive credentials; production adapters should
encrypt them at the application layer and keep encryption keys outside the
database.

Besides sessions, a store keeps single-use pending records (a connect flow
in flight), pairings (see [Pairing](#pairing-connections-with-accounts)), and
the **refresh lease** that lets several bridge instances share it:

| Method | Contract |
| --- | --- |
| `acquireRefreshLease(id, leaseId, ttlMs)` | Atomically claim the right to refresh a session. Exactly one concurrent caller gets `true`. `false` while another lease is live or the session does not exist. An expired lease can be claimed. |
| `commitRefresh(id, leaseId, record)` | Store the refreshed record and clear the lease, only if `leaseId` still holds it and the session exists. Returns whether it wrote. Never recreates a deleted session. |
| `releaseRefreshLease(id, leaseId)` | Clear the lease if `leaseId` holds it. |

Providers such as WHOOP rotate the refresh token on every use, so two
instances refreshing one session at once leave it holding a dead token. The
bridge takes the lease before calling the provider; other requests wait for
the token the holder stores, and answer `503` if it does not arrive within
ten seconds.

In SQL, the lease is two columns on the session row and one conditional
`UPDATE`:

```sql
UPDATE sessions
   SET refresh_lease_id = $2, refresh_lease_until = now() + $3 * interval '1 millisecond'
 WHERE id = $1 AND (refresh_lease_until IS NULL OR refresh_lease_until < now());
-- acquired when exactly one row was updated
```

That works through a transaction-mode connection pooler. Do not use
session-level advisory locks or hold a row lock across the refresh: the
bridge calls the provider between acquiring and committing.

Check an implementation with the conformance kit. It has no test-framework
dependency; each check is a name and a function that throws:

```ts
import { storeConformanceChecks } from '@panodash/bridge-core/testing';

for (const check of storeConformanceChecks) {
  test(check.name, () => check.run(() => createYourStore()));
}
```

`makeStore` must return a store that shares no state with earlier ones.
`assertStoreConformance(makeStore)` runs them all for runners without
per-test reporting.

`refresh: { leaseTtlMs, waitTimeoutMs }` tunes the defaults (15 and 10
seconds). Keep the lease longer than the slowest provider call.

## Authorizing sessions

Hosted operators can inject an authorization policy. It runs before OAuth
starts (`phase: 'start'`) and before every access token is issued
(`phase: 'token'`):

```ts
createBridgeServer({
  baseUrl,
  providers,
  store,
  authorizeSession: async ({ phase, provider, session, subject, request }) => {
    const account = await accounts.find({ phase, session, subject, request });
    if (!account) return { authorized: false, activationUrl: 'https://example.com/activate' };
    if (account.suspended) {
      return { authorized: false, status: 403, body: { error: 'Account suspended', code: 'account_suspended' } };
    }
    return { authorized: true, subject: account.id };
  },
});
```

- `{ authorized: false, activationUrl }` answers the protocol's
  `402 activation_required`.
- `{ authorized: false, status, body }` answers any other `4xx` or `5xx`.
  `401`, `404`, and `410` make the extension drop the connection; every other
  status makes it keep the connection and show the error.
- A `subject` returned in the `start` phase is stored on the session and
  passed back in each `token` phase. It is an opaque reference to whoever the
  operator says owns the session; the bridge never interprets it.

The policy returns a promise so it can query accounts, entitlements, or
another service. A refusal never deletes a session.

## Pairing connections with accounts

Protocol v2 lets a bridge link every new connection to an account on the
operator's own site before the provider is involved. The extension opens
`verificationUrl` in a normal tab; your page signs the user in and resolves
the pairing:

```ts
import { approvePairing, denyPairing, readPairing } from '@panodash/bridge-core';

createBridgeServer({
  // …
  pairing: {
    verificationUrl: 'https://accounts.example.com/connect', // gets ?token=…
    updateUrl: 'https://example.com/update',                 // for v1-only extensions
  },
});

// GET https://accounts.example.com/connect?token=…
const pairing = await readPairing({ store }, token);
// → { provider, userCode, status: 'pending' | 'approved' | 'denied' | 'expired', expiresAt }

// POST, after sign-in and an explicit confirmation
await approvePairing({ store }, token, account.id); // or denyPairing({ store }, token)
```

- The subject passed to `approvePairing` is stored on the session and given
  to `authorizeSession`, in the `start` phase and in every `token` phase.
- The token in the URL identifies the pairing; it is not authentication.
  Show `userCode` and ask the user to confirm that the extension shows the
  same one, approve only from a CSRF-protected `POST`, and send
  `Referrer-Policy: no-referrer`.
- The handle the extension holds, the token in the URL, and the id in the
  store are each a one-way hash of the previous, so the page cannot use the
  pairing and the store can do neither.
- A pairing lasts 30 minutes (`pairing.ttlMs`), can reopen a closed consent
  window, and yields at most one session.
- With `pairing` set, v1 `start` answers `402 activation_required` pointing
  at `updateUrl` (or `426` without one). Existing v1 sessions keep working.

Without `pairing`, the bridge serves v1 and v2 with PKCE alone.
`stateTtlMs` sets how long the user has at the provider (ten minutes).

## Restricting which extensions may connect

By default any Chrome extension (and localhost) can start a connection, which
suits a personal bridge. An operator whose provider apps are a shared
resource should list the extensions it serves:

```ts
createBridgeServer({
  // …
  allowedExtensionRedirects: ['https://<extension-id>.chromiumapp.org'],
});
```

Entries are exact origins. Once the list is set nothing else is accepted,
including localhost unless it is listed. An entry that is not a bare origin
throws when the bridge is created.

## Disconnecting and revoking

`DELETE /v1/session` deletes the session, then revokes the grant at the
provider when the adapter has a `revoke` method (both built-in adapters do).
The session is deleted first, so it stops working even when the provider is
down; upstream revocation is best effort.

`revokeSession({ store, providers, onError }, sessionId)` does the same for an
operator's own cleanup jobs and account deletion, and reports
`{ found, provider, revokedUpstream }`.

Adapters may return `providerUserId` with a token set; the bridge stores it on
the session. Withings returns it with every token response and needs it to
revoke. WHOOP exposes it only through the profile endpoint, whose scope also
grants name and email, so the WHOOP adapter asks for it only when
`WHOOP_IDENTIFY_USERS=true`. An operator needs it to match a provider's
deauthorization notice to a session.

## Restricting outbound TLS key exchange

The library never changes process-wide TLS settings on its own. A bridge's
entry point can restrict the key exchange groups offered to providers:

```ts
import { applyTlsGroups, resolveTlsGroups } from '@panodash/bridge-core';

const { groups, warnings } = resolveTlsGroups(process.env.BRIDGE_TLS_GROUPS);
for (const warning of warnings) console.warn(warning);
applyTlsGroups(groups);
```

- Unset selects `DEFAULT_TLS_GROUPS`, `X25519MLKEM768:secp384r1:secp521r1`.
  On a runtime without ML-KEM it is `secp384r1:secp521r1`, with a warning.
- `system` keeps the runtime's default groups.
- Any other value is a colon-separated list of group names.
  `resolveTlsGroups` throws on a name the runtime does not support, and warns
  about an elliptic curve under 384 bits that is listed without ML-KEM.

`applyTlsGroups` sets `tls.DEFAULT_ECDH_CURVE`, which the global `fetch` and
every other TLS connection or TLS server in the process uses unless it passes
its own `ecdhCurve`. Call it before the first provider request. The server
chooses the group, so a provider that supports none of the listed groups
cannot be reached: its calls fail as a `transient` `ProviderError`, which
keeps the session, and `onError` receives `Provider endpoint refused the TLS
handshake; check the key exchange groups in BRIDGE_TLS_GROUPS`.

## Operating behind a proxy, failures, and metrics

```ts
createBridgeServer({
  baseUrl,
  providers: loadProviders(process.env, { timeoutMs: 8_000 }),
  store,
  trustProxy: 1,
  readinessCheck: () => database.ping(),
  onError: (error, { route }) => logger.error({ route, error: redact(error) }),
  onEvent: (event) => metrics.record(event),
});
```

- `trustProxy` tells the rate limiter where the client address is: a count
  of trusted proxies (the client is that entry from the right of
  `X-Forwarded-For`) or `{ header }` for a header your edge overwrites. Pass
  `rateLimitPerMinute: Infinity` to rate limit only at the edge.
- `readinessCheck` backs `GET /readyz` (`200 { ok: true }` or
  `503 { ok: false }`). Check only what the bridge cannot work without, such
  as its database. `GET /healthz` reports process liveness alone. Neither is
  rate limited.
- `onError` receives every failure the bridge hides from clients. The default
  logs one line with the error name and message.
- `onEvent` receives a `BridgeEvent` for each request (route label, method,
  status, duration) and for connection lifecycle steps: `pairing_created`,
  `auth_started`, `auth_completed`, `auth_failed`, `authorization_denied`, `token_served`,
  `refresh_failed`, `refresh_contended`, and `session_deleted`. Events never
  contain session handles, OAuth states or codes, tokens, client addresses,
  subjects, or raw paths. A hook that throws does not fail the request.
- Provider adapters throw `ProviderError`. Only `kind: 'invalid_grant'`
  deletes a session; every other failure keeps it and answers `503`. A custom
  `BridgeProvider` must throw `new ProviderError('invalid_grant', …)` to
  signal a dead grant.

The complete file-backed reference application is available in
[`apps/bridge`](https://github.com/Panodash/panodash/tree/main/apps/bridge).
The protocol is documented in
[`docs/bridge-protocol.md`](https://github.com/Panodash/panodash/blob/main/docs/bridge-protocol.md).

## Upgrading from 0.7

- `Store` implementations must add `acquireRefreshLease`, `commitRefresh`,
  and `releaseRefreshLease`; `putPairing`, `getPairing`, `approvePairing`,
  `denyPairing`, and `takePairing`; and `pruneExpired(cutoff)`, which
  replaces `prunePending(ttlMs)`.
- `PendingRecord` has a required `expiresAt`. Treat stored records without
  one as expiring ten minutes after `createdAt`.
- `GET /v1/providers` also returns `protocols` and `pairing`.
- `BridgeRoute` gained `health`, `ready`, `providers`, `pairing`, and
  `complete`; update exhaustive switches in `onError` handlers.
- Disconnect now revokes the grant at the provider.

## License

MIT
