# Changelog

Notable changes to Panodash are documented here. The product version and the `@panodash/bridge-core` version change only when a release is cut with `node scripts/bump-version.mjs`. Rules live in [docs/publishing.md](docs/publishing.md).

## Unreleased

### Product

### @panodash/bridge-core

## 1.1.0 — 2027-01-01

- Automated dev Chrome Web Store publishing on `v*` tags (and manual dispatch with `dry_run` / `publish` toggles) via Chrome Web Store API v2 (`scripts/cws-publish.mjs`) and Google Cloud Workload Identity Federation (OIDC) in `.github/workflows/publish-chrome.yml` (`chrome-web-store-dev` environment, supporting optional `VITE_PANODASH_DEFAULT_BRIDGE_URL`).
- Release workflow now publishes curated `CHANGELOG.md` release notes via `scripts/release-notes.mjs` and keeps `vX.Y.Z` tags pinned as the repository's Latest GitHub release.
- Hardened stream polling and local history: added default fetch/refresh timeouts across connectors, OAuth, and bridge requests; added in-process deduplication and cross-tab Web Locks to `streamFetcher`; made IndexedDB `recordSample` atomic and switched `deleteStreamSamples` to indexed range cursors; added an OAuth provider/scope contract test and SHA-pinned GitHub Actions workflows.

## @panodash/bridge-core 0.9.0 — 2027-01-01

- Aligned `apps/bridge` (and future bridge container image tags) with the `@panodash/bridge-core` `bridge-core-vX.Y.Z` release line; `publish-npm.yml` now publishes curated `CHANGELOG.md` notes with `--latest=false` so GitHub's Latest badge stays on the Panodash product release.
- Added an outbound TLS key-exchange policy in response to the US government's post-quantum guidance. `@panodash/bridge-core` exports `DEFAULT_TLS_GROUPS` (`X25519MLKEM768:secp384r1:secp521r1`), `resolveTlsGroups`, and `applyTlsGroups`; library code never applies the policy, a process entry point does. The reference bridge reads the new `BRIDGE_TLS_GROUPS` and by default offers only `X25519MLKEM768`, P-384 and P-521 on outbound TLS connections, so a provider that supports only X25519 or P-256 does not connect until the operator lists its group; `system` keeps the runtime default. A provider call that fails because the server refused the TLS handshake now reports `Provider endpoint refused the TLS handshake; check the key exchange groups in BRIDGE_TLS_GROUPS` to `onError` instead of `Provider endpoint is unreachable`; it is still a `transient` `ProviderError`, and clients see no change. Added `npm run audit:tls` and the cryptography inventory in [docs/cryptography.md](docs/cryptography.md).

## @panodash/bridge-core 0.8.0 — 2026-12-24

- Automated npm publishing via `.github/workflows/publish-npm.yml` using npm Trusted Publishing (OIDC) on `bridge-core-v*` tags, with `--bridge-core-tag` verification in `scripts/check-versions.mjs`.
- Bridge protocol v2: `POST /v2/auth/:provider/start` and `POST /v2/auth/complete` bind a connection to a PKCE verifier, so the session handle is never placed in a URL. `GET /v1/providers` advertises `protocols` and `pairing`. v1 is unchanged and still served.
- Bridge protocol v2: optional pairing. `POST /v2/pairings` lets a hosted operator link each new connection to an account on its own page, in a normal tab, before provider consent. `@panodash/bridge-core` exports `approvePairing`, `denyPairing`, and `readPairing` for that page, and a `pairing` option. The reference bridge does not use pairing.
- `@panodash/bridge-core` (breaking for `Store` implementers): `Store` requires pairing methods and `pruneExpired`, which replaces `prunePending`; `PendingRecord.expiresAt` is required. Added `stateTtlMs`.
- Bridge: a provider grant is revoked when the bridge cannot keep the connection it was created for, instead of being left live with no session.
- `@panodash/bridge-core` (breaking for `Store` implementers): `Store` requires `acquireRefreshLease`, `commitRefresh`, and `releaseRefreshLease`. Bridge instances sharing one store now spend a rotating refresh token once; requests that lose the lease wait for the stored result and answer `503` after ten seconds.
- `@panodash/bridge-core`: added `@panodash/bridge-core/testing` with framework-free conformance checks for `Store` implementations.
- Bridge: disconnecting revokes the authorization at WHOOP or Withings after deleting the session. `revokeSession` exposes the same teardown, and provider adapters may implement `revoke` and return `providerUserId`.
- `@panodash/bridge-core`: `authorizeSession` may refuse with any `4xx`/`5xx` status and body, and may return a `subject` that is stored with the session and passed back on token requests.
- `@panodash/bridge-core`: added `createBridgeHandler` for mounting the bridge in an existing server, `GET /readyz` backed by `readinessCheck`, and an `onEvent` hook whose events carry no credentials or identifiers.
- Bridge: a provider outage, timeout, or throttling no longer deletes sessions. The token endpoint answers `503` with `Retry-After` and only a provider's rejection of the refresh token itself disconnects a user.
- Bridge: concurrent token requests for one session share a single provider refresh, so a burst of new tabs cannot spend a rotating refresh token twice.
- `@panodash/bridge-core`: added `ProviderError`, `trustProxy`, `onError`, `clientAddress`, provider timeouts, and an optional `Store.touchSession`. Custom providers must throw `ProviderError('invalid_grant')` to have a session deleted.
- Added a provider-neutral `activation_required` bridge response and optional `authorizeSession` hook for hosted operators.

## 1.0.0 — 2026-12-24

- Decoupled Data sources from Widgets into a three-layer `Connections → Data Streams → Widgets` architecture: manage multiple named accounts per service (with Google services visually grouped while keeping scoped per-service connections) and reusable polled streams from a promoted top-level **Data sources** hub, and compose multi-source Stat tiles, Multi-Series Trend Charts, Scorecards, Unified Feeds, CI Status Boards, and Milestone Progress widgets.
- Added client-side time-series alignment (`hour`/`day`/`week` buckets, carry-forward, linear interpolation) and a CSP-safe expression engine (`a - b`, `pctDiff`, `rollingAvg`, `delta`, `index100`, etc.) that evaluates derived cross-source formulas retroactively over IndexedDB history.
- Renamed `@panodash/providers` to DOM-free `@panodash/connectors` (zero React/UI dependencies), updated the MV3 service worker to poll Data Streams directly, upgraded widget sharing to v2 portable multi-source stream blueprints, and made removing a widget non-destructive to underlying streams and history.
- Versions change only when a release is cut with `node scripts/bump-version.mjs`. The product line stays in lockstep, and `@panodash/bridge-core` versions on its own.
- Bridge: the Docker image tracks Alpine 3.25 and installs the Node.js 26 and npm 12 line that release ships.
- Extension: a store build can preselect a bridge URL with `VITE_PANODASH_DEFAULT_BRIDGE_URL`. The GitHub release leaves it unset. A person who removes the bridge is not pointed back at it.
- Extension: connects through bridge protocol v2 when a bridge advertises it, so the session handle no longer travels in the redirect URL. Bridges that only serve v1 work as before.
- Extension: on a bridge that links connections to an account, Connect opens the operator's page in a tab and the widget shows a code to compare, then a "Continue to" button that runs provider consent. A new tab can resume an attempt another tab started. No new permission is requested.
- Extension: the provider access token returned by a bridge is kept in session storage (memory only) instead of on disk, and a token stored by an earlier version is removed the next time the widget refreshes. Open tabs and the service worker now share one token request.
- Bridge: added `BRIDGE_ALLOWED_EXTENSION_REDIRECTS` (`allowedExtensionRedirects` in the core) to serve only listed extensions, and `WHOOP_IDENTIFY_USERS` to store the WHOOP user ID, which is off by default because it adds the `read:profile` scope.
- Bridge: the JSON session store is written through a synced temporary file, and the bridge refuses to start on a damaged or unwritable store instead of replacing it with an empty one.
- Bridge: added `BRIDGE_TRUST_PROXY` so rate limiting keys on the real client behind a reverse proxy; `/healthz` is no longer rate limited.
- Bridge: configuration is validated at startup, `SIGTERM` drains in-flight requests, and internal or provider error text is no longer returned to clients or placed in redirect URLs.
- Bridge: the Docker image pins its base by digest and owns `/data`, so the documented named-volume command works as the unprivileged user. `npm run bridge` builds `@panodash/bridge-core` first.
- Extension: a rate-limited, failing, or unreachable bridge now shows a retryable error and keeps the last values instead of asking the user to reconnect.
- Added a Data sources section to the dashboard menu for inspecting, adding, replacing, and removing stored credentials.
- Added management of per-widget OAuth authorizations and bridge sessions, including credentials stranded by a removed widget.
- Added first-class GitLab support with a shared local personal access token.
- Added GitLab stars, review queue, branch health, personal merge requests, milestones, pipeline failures, issue triage, release assets, first-time contributors, merge-request cycle time, and to-do widgets.
- Added GitLab.com and self-managed GitLab project URL support, including nested group paths.
- Added first-class GitHub stars, review queue, and branch health widgets with a shared local connection.
- Added ambient age and build-state signals for GitHub attention metrics.
- Added a personal GitHub PR widget with weekly merge momentum, first-review wait, and configurable size warnings.
- Added a GitHub milestone progress widget with in-tile selection and ambient due-date signals.
- Added a GitHub Actions failure feed with configurable branch, lookback window, and direct run links.
- Added a GitHub issue triage widget comparing open and unassigned issues, with oldest-first ownerless work.
- Added a GitHub release download widget with stable/prerelease selection and per-asset adoption counts.
- Added a GitHub first-time contributor queue with oldest-first welcome signals and optional draft inclusion.
- Added a GitHub PR cycle-time widget with average, median, P90, and configurable friction thresholds.
- Added a GitHub unread notifications widget with focused attention, participating, and all-unread scopes.
- Documented the bridge v1 compatibility contract, open/private hosted-service boundary, and a pre-launch hosted privacy notice template.
- Reorganized the repository as npm workspaces with separate extension, bridge, core, widget SDK, provider, and UI boundaries.
- Added publishing, self-hosting, privacy, governance, store, and contributor documentation.
- Added CI, GitHub release, and Chrome Web Store publishing workflows.

## 0.7.1

### Changed

- Refreshed the brand palette around Bone, Ember, Signal, Ultramarine, and Ink.
- Added root-level palette controls, an on-page version label, compact tile menu overflow handling, and caret suppression for non-editable surfaces.

## @panodash/bridge-core 0.7.1

- Extracted the reusable OAuth bridge server, provider adapters, and asynchronous storage and authorization contracts into the publishable `@panodash/bridge-core` package.
