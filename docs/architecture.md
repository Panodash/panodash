# Architecture

Panodash is a local-first Chrome extension with an optional, independently deployed OAuth bridge. The monorepo separates platform code, public contracts, DOM-free data connectors, and visualization UI components so data ingestion and dashboard presentation stay cleanly decoupled.

## Workspace boundaries

| Workspace | Responsibility | May depend on |
| --- | --- | --- |
| `apps/extension` | Manifest V3 entry points, new-tab composition, service worker, static assets | all packages |
| `apps/bridge` | Reference bridge environment and JSON session store | bridge core |
| `packages/bridge-core` | OAuth bridge protocol, provider adapters, storage and authorization contracts | Node.js only |
| `packages/widget-sdk` | Stable connector, stream, and widget contracts, registries | React types |
| `packages/core` | storage, IndexedDB history, stream fetching, alignment, CSP-safe expressions, aggregators, OAuth & bridge clients | widget SDK |
| `packages/connectors` | built-in DOM-free API connectors & stream fetchers (zero React/UI dependency) | core, widget SDK |
| `packages/ui` | reusable dashboard dialogs, Data sources hub, visualization widgets, charts, controls | core, widget SDK |

The SDK is the lowest-level product contract. Code in `packages/widget-sdk` must not import the extension, a built-in connector, UI, or core storage. `packages/connectors` is strictly DOM-free and React-free so the Manifest V3 service worker can import connectors directly without bundling React. `apps/extension` owns composition and runtime entry points; shared packages remain unaware of Chrome page layout.

## Three-layer data model (Connections → Data Streams → Widgets)

Panodash separates data acquisition from presentation into three first-class layers:

1. **Connections (`ConnectionInstance`)** — Named accounts backed by a `ConnectorDefinition` (e.g., `"GitHub — Work"`, `"GitHub — Personal"`, `"Google Analytics — Blog"`). Users can create multiple accounts of the same connector. Google services are visually grouped under a single **Google** section in the picker while still minting least-privilege, per-service scoped connections underneath.
2. **Data Streams (`DataStream`)** — Reusable, polled feeds of typed readings (`metric`, `feed`, `status`, `progress`, plus optional `subMetrics`) attached to an optional Connection. Each stream owns its polling cadence, latest cached `StreamSnapshot` (`stream-snapshot:<streamId>`), and IndexedDB time-series history (`panodash-history-v2`, keyed by `seriesKey = <streamId>` or `<streamId>:<subMetric>`).
3. **Widgets (`WidgetInstance`)** — Pure visual tiles (`stat`, `chart`, `scorecard`, `feed`, `status`, `progress`, `manual`, `weather`, `clock`) that subscribe to one or many Data Streams across any connections. Removing a widget from the dashboard never deletes the underlying streams, credentials, or recorded history.

```text
remote API -> Connector (Connection + Stream) -> StreamSnapshot + IndexedDB history
                                                          ↓
              Widget <- Query Engine (align + CSP-safe formulas + aggregators)
```

## Extension runtime

`apps/extension/index.html` starts the React new-tab application (`apps/extension/src/newtab/main.tsx`), registering built-in connectors from `@panodash/connectors` and built-in visualization widgets from `@panodash/ui/widgets`.

The Manifest V3 service worker in `apps/extension/src/background/service-worker.ts` wakes on `chrome.alarms`, inspects due non-paused `DataStream`s in `chrome.storage.local`, and refreshes them through `@panodash/core/streamFetcher` and `@panodash/connectors`. Because connectors are DOM-free, background polling runs cleanly without any UI code.

## Alignment, formulas, and aggregators

Widgets compose multiple streams dynamically on the client:

- **Time alignment (`packages/core/src/align.ts`)** aligns multi-stream series with different polling intervals via calendar buckets (`hour` / `day` / `week` with `last` / `avg` / `sum` / `max` / `min` + optional carry-forward), exact-timestamp step carry-forward, or linear interpolation.
- **CSP-safe expressions (`packages/core/src/expressions.ts`)** parse and evaluate derived series (such as `a - b`, `pctDiff(a, b)`, `rollingAvg(a - b, '7d')`, `delta(a, '24h')`, `index100(a)`) using a handwritten recursive-descent parser with zero `eval()` or `new Function()` calls, making it strictly compliant with MV3 Content Security Policy. Derived formulas evaluate retroactively over existing IndexedDB history.
- **Multi-stream aggregators (`packages/core/src/aggregate.ts`)** merge feeds with source attribution, deduplication, and sorting (`newest`, `oldest`, `urgency`, `priority`), and aggregate multi-repo status and progress boards.

## Credentials

Credentials live under their own storage keys, keyed by `connectionId` and stored outside `settings`, so backups and shared snippets never carry them:

| Key | Scope | Origin |
| --- | --- | --- |
| `secret:<connectionId>` | one named connection | API key / PAT / secret stored via `@panodash/core/connections` |
| `oauth:<connectionId>` | one named connection | direct OAuth PKCE or own-app token stored via `@panodash/core/oauth` |
| `bridge:<connectionId>` | one named connection | bridge session handle stored via `@panodash/core/bridge` |

`packages/core/src/dataSources.ts` assembles provider-neutral view models for Connections, Streams, grouped Connector catalogs, and orphan credentials from registered connectors, saved settings, snapshots, and the vault (`packages/core/src/vault.ts`). The top-level **Data sources** hub (`packages/ui/src/DataSourceDialog.tsx`) renders that view with **Connections**, **Streams**, and **Auth bridge** tabs and displays only masked secret metadata.

## Portable sharing and backups (v2)

- **Widget snippets (`packages/core/src/share.ts`)** export a v2 widget together with sanitized `streamBlueprints` (zero credentials, zero connection IDs, sensitive fields stripped). Recipients map each blueprint to an existing local stream or a new stream bound to one of their own connections before saving.
- **Full backups** export `version: 2` settings (`connections`, `streams`, `widgets`, theme, palette) and IndexedDB `samples` without any vault credentials.

## OAuth bridge

Some providers do not permit a public browser client to hold the OAuth client secret. `packages/bridge-core` contains the reusable, dependency-free OAuth protocol server and provider adapters. `apps/bridge` wires it to environment configuration and the reference JSON store. The service holds client credentials and refresh tokens, while the extension receives short-lived access tokens and requests metrics directly from the provider.

Because `packages/core/src/bridge.ts` keys sessions by an opaque slot string, passing `connection.id` supports unlimited named accounts per bridged provider with zero protocol changes to `@panodash/bridge-core` or `apps/bridge`.

Refreshes are serialized per session, because providers such as WHOOP retire a refresh token the moment it is used. Within a process requests share one refresh; across processes the `Store` grants a short refresh lease to one holder and the others wait for the tokens it stores. The reference JSON store is single-process and keeps the lease in memory; a database-backed store implements it as a conditional update and can then run several instances. `@panodash/bridge-core/testing` exports the checks any store must pass.

The bridge is a trust boundary: its operator can mint access tokens for stored sessions. It must run behind HTTPS and protect its store. See [self-hosting.md](self-hosting.md).

The extension-to-bridge contract is documented in [bridge-protocol.md](bridge-protocol.md). Hosted billing and account systems remain outside this repository; see [hosted-bridge.md](hosted-bridge.md).

## Testing and releases

Root Vitest configuration resolves workspace aliases and runs tests under `tests/`. TypeScript validates all application and package sources in one project. Vite builds only the extension application and writes its unpacked output to `apps/extension/dist`.

Releases are tag-driven. The release workflow validates and packages the extension; Chrome Web Store publication is an explicit workflow with protected secrets. See [publishing.md](publishing.md).
