# Publishing

Versions in this repository are the last release. They change only when a release is cut:

```bash
node scripts/bump-version.mjs <product|bridge-core> <patch|minor|major>
```

The script updates every copy of that version and moves the matching `## Unreleased` subsection of `CHANGELOG.md` into a dated heading. It does not commit, tag, or publish. `npm run check:versions` fails when a version file has been edited by hand and the copies disagree.

There are two version lines:

- **Product** — the extension, the new-tab label, the Chrome manifest, and the private workspaces. A GitHub tag `vX.Y.Z` must match this number. The manifest stays `MAJOR.MINOR.PATCH`, which is what the Chrome Web Store accepts.
- **`@panodash/bridge-core`** — the published npm package. It moves on its own. A breaking change to `Store` or the protocol does not by itself change the extension version.

While the major version is `0`:

- **patch** — fixes, docs, refactors, and dependency bumps with no user-visible behavior change and no public-contract change
- **minor** — new user-visible behavior, or a breaking change to a public contract (`Store`, the widget SDK, or removed protocol fields)
- **major** — `1.0.0`, only when a contract is intentionally frozen

Bridge protocol v1 and v2 are a separate contract. See [bridge-protocol.md](bridge-protocol.md).

## Prepare a product release

1. Run `node scripts/bump-version.mjs product patch` or `minor` (or `major` when freezing a contract). The `### Product` subsection must contain the notes for this release.
2. Run `npm ci`, `npm run typecheck`, `npm test`, and `npm run build`.
3. Load `apps/extension/dist` as an unpacked extension and smoke-test the new-tab page, widget creation, editing, permissions, and theme controls.
4. Review `store/description.md`, `store/privacy-disclosures.md`, screenshots, and the privacy policy for accuracy.

## GitHub release

Create and push an annotated tag matching the product version, for example `v0.7.1`. `.github/workflows/release.yml` checks that the tag matches `package.json`, rebuilds the extension, creates a zip from the contents of `apps/extension/dist`, and attaches it to a GitHub release.

## `@panodash/bridge-core`

1. Run `node scripts/bump-version.mjs bridge-core patch` or `minor`. The `### @panodash/bridge-core` subsection must contain the notes for this release.
2. Run `npm ci`, `npm run typecheck`, and `npm test`.
3. From `packages/bridge-core`, publish with `npm publish`. The package's `prepack` script builds it.

## Chrome Web Store

The `Publish Chrome` workflow is manually dispatched. Configure these protected repository secrets:

- `CHROME_EXTENSION_ID`
- `CHROME_CLIENT_ID`
- `CHROME_CLIENT_SECRET`
- `CHROME_REFRESH_TOKEN`

The workflow rebuilds from the selected commit, uploads the zip, and publishes it. Use a protected GitHub environment named `chrome-web-store` if publication requires approval. Never upload a locally modified build that did not pass the same checks.
