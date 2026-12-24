<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="brand/assets/panodash-lockup-dark.svg">
    <img src="brand/assets/panodash-lockup-light.svg" alt="Panodash — your whole signal, locally" width="520">
  </picture>
</p>

<p align="center"><strong>Every metric you care about. One private new tab.</strong></p>

Panodash replaces the browser's most disposable surface with a field of view
you own: health, work, audience, prices, weather, and feeds in one place,
with local history behind every number. Connect an API, type a value, or
import a CSV — Panodash keeps the record, draws the trend, and tracks your
goals and streaks. **No account. No telemetry. No data middleman.** Your
data doesn't need a landlord.

![Panodash dashboard](store/screenshots/dashboard-light.png)

## What it does

- **Decoupled Data sources & composable Widgets** — Manage multiple named accounts per service (e.g. *GitHub — Work* and *GitHub — Personal*) and reusable Data Streams in the top-level **Data sources** hub, then bind any combination of streams to Stat tiles, Multi-Series Trend Charts, Scorecards, Unified Feeds, CI Status Boards, and Milestone Progress widgets.
- **Cross-source formulas over history** — Compare metrics across accounts or services over time (`a - b`, `pctDiff(a, b)`, `rollingAvg(a - b, '7d')`, `delta(a, '24h')`, `index100(a)`) using a CSP-safe client-side expression engine evaluated retroactively over local IndexedDB history.
- **One field of view** — 20 built-in connectors spanning GitHub, GitLab, Codecov, Linear, 8 Google services (Sheets, Analytics, Search Console, Calendar, Gmail, YouTube, Ads, Play), Oura, Fitbit, WHOOP, Withings, REST APIs, RSS, Open-Meteo weather, and Manual/CSV streams.
- **Private by architecture** — Everything stays in local extension storage and IndexedDB; network requests go only to origins you configure, behind per-origin permissions. Every credential Panodash holds is isolated per connection and inspectable or revocable from **Data sources**.
- **Yours to extend** — Connectors are pure DOM-free TypeScript modules, multi-source widgets share as secret-stripped v2 snippets with stream blueprints, and the palette itself is yours to edit.

## Repository layout

```text
apps/
  extension/      Chrome Manifest V3 extension
  bridge/         Optional self-hostable OAuth bridge
packages/
  bridge-core/    Reusable OAuth bridge protocol and provider adapters
  widget-sdk/     Public connector, stream, and widget contracts + registries
  core/           Storage, history, alignment, expressions, aggregators, OAuth & bridge clients
  connectors/     Built-in DOM-free data connectors and stream fetchers
  ui/             Data sources hub, visualization widgets, charts, shared UI components
docs/             Architecture, protocol, privacy, editions, hosting, publishing
store/            Chrome Web Store copy, disclosures, screenshots
```

The package dependency direction is deliberate:

```text
widget-sdk <- core <- { connectors, ui } <- extension
```

`packages/connectors` has zero dependency on React or `@panodash/ui` so the MV3 service worker stays DOM-free. Shared packages never import the extension. The bridge is independently deployable.

## Develop

Requires Node.js 22 or newer and npm.

```bash
npm ci
npm run dev
```

Load the unpacked extension from `apps/extension/dist` after running a
production build:

```bash
npm run build
```

Quality checks:

```bash
npm run typecheck
npm test
npm run build
```

Run the optional OAuth bridge with `npm run bridge`. Provider credentials
are described in [apps/bridge/README.md](apps/bridge/README.md).
GitLab token setup, self-managed instance support, and API differences are
documented in [docs/gitlab.md](docs/gitlab.md).

The bridge remains fully self-hostable. Paid operators can use the public,
provider-neutral activation response without changing the extension; see
[docs/bridge-protocol.md](docs/bridge-protocol.md) and
[docs/hosted-bridge.md](docs/hosted-bridge.md).

## Add a connector or widget

If it has a number, feed, status, or milestone, it belongs in a connector. Implement the `ConnectorDefinition` contract from `@panodash/widget-sdk`, place the DOM-free module under `packages/connectors/src`, and register it in `packages/connectors/src/index.ts`. Visualization widgets live in `packages/ui/src/widgets.tsx`. Parsing, storage, alignment, and calculations belong in `@panodash/core`.

See [CONTRIBUTING.md](CONTRIBUTING.md) for the contribution workflow and
[docs/architecture.md](docs/architecture.md) for system boundaries.

## Privacy and security

Your metrics. Your machine. Panodash stores dashboard configuration,
snapshots, and history locally in the browser and makes provider requests
only for widgets you configure. The optional bridge stores OAuth refresh
tokens but never proxies metric payloads — and anyone can run their own.
Read [docs/privacy.md](docs/privacy.md) and report vulnerabilities
according to [SECURITY.md](SECURITY.md).

## License

Panodash is available under the [MIT License](LICENSE). The license covers
code, not permission to imply endorsement or use Panodash trademarks; see
[TRADEMARK.md](TRADEMARK.md).
