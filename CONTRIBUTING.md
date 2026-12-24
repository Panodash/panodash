# Contributing to Panodash

Thanks for helping make personal metrics more useful without making them less private.

## Before you start

Use an issue for large features, new data-handling behavior, or architecture changes. Security vulnerabilities must follow [SECURITY.md](SECURITY.md), not a public issue. Participation is governed by [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md).

## Development setup

Use Node.js 22 or newer.

```bash
npm ci
npm run dev
```

Before submitting a pull request, run:

```bash
npm run check:versions
npm run typecheck
npm test
npm run build
```

The production extension is written to `apps/extension/dist` and can be loaded from Chrome's Extensions page with Developer mode enabled.

## Where changes belong

- `apps/extension`: Chrome entry points, manifest, service worker, and application composition.
- `apps/bridge`: the independently deployable confidential-OAuth service.
- `packages/widget-sdk`: stable public types and connector/widget registries only.
- `packages/core`: storage, IndexedDB history, alignment, expressions, aggregators, stream polling, and protocol clients.
- `packages/connectors`: built-in DOM-free data connectors and stream fetchers (no React or UI imports).
- `packages/ui`: Data sources hub, reusable visualization widgets, charts, and shared controls.

Keep dependencies pointed toward the SDK and core. Shared packages must not import from `apps/extension`.

## Adding a built-in connector

1. Implement a DOM-free `ConnectorDefinition` with one or more `StreamDefinition`s under `packages/connectors/src` using exports from `@panodash/widget-sdk` and `@panodash/core`.
2. Convert remote data into canonical `StreamFetchResult` facets (`metric`, `metrics`, `feed`, `status`, `progress`). Keep API response shapes inside the connector.
3. Put reusable parsing, alignment, or calculations in `@panodash/core` and reusable presentation or visualization widgets in `@panodash/ui`.
4. Register the connector in `packages/connectors/src/index.ts`.
5. Add unit tests for parsing, validation, error handling, and any calculations.
6. Document permissions, credentials, OAuth behavior, and privacy impact.

Never commit credentials, refresh tokens, exported personal history, or production bridge stores.

## Pull requests

Keep changes focused and explain user-visible behavior, privacy impact, and verification. Add notable changes under `### Product` or `### @panodash/bridge-core` in the `## Unreleased` section of `CHANGELOG.md`. Leave version fields unchanged; they move only when a release is cut with `node scripts/bump-version.mjs`. Screenshots are expected for interface changes. By contributing, you agree that your contribution is licensed under the repository's MIT License.
