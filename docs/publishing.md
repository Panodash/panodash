# Publishing

Versions in this repository are the last release. They change only when a release is cut:

```bash
node scripts/bump-version.mjs <product|bridge-core> <patch|minor|major>
```

The script updates every copy of that version and moves the matching `## Unreleased` subsection of `CHANGELOG.md` into a dated heading. It does not commit, tag, or publish. `npm run check:versions` fails when a version file has been edited by hand and the copies disagree.

There are two version lines:

- **Product** — the extension, the new-tab label, the Chrome manifest, and the private extension workspaces (`core`, `ui`, `connectors`, `widget-sdk`). A GitHub tag `vX.Y.Z` must match this number and is marked as the repository's **Latest** GitHub release. The manifest stays `MAJOR.MINOR.PATCH`, which is what the Chrome Web Store accepts.
- **`@panodash/bridge-core` & reference bridge (`apps/bridge`)** — the published npm package together with the private `apps/bridge` reference server (and any container images built from `apps/bridge/Dockerfile`). They move on their own line, tagged `bridge-core-vX.Y.Z` (GitHub releases created with `--latest=false` so the main Panodash extension stays marked Latest). A breaking change to `Store` or the bridge server does not by itself change the extension version.

While a line's major version is `0`:

- **patch** — fixes, docs, refactors, and dependency bumps with no user-visible behavior change and no public-contract change
- **minor** — new user-visible behavior, or a breaking change to a public contract (`Store`, the widget SDK, or removed protocol fields)
- **major** — `1.0.0`, only when a contract is intentionally frozen

Bridge protocol v1 and v2 are a separate contract. See [bridge-protocol.md](bridge-protocol.md).

## Prepare a product release

1. Run `node scripts/bump-version.mjs product patch`, `minor`, or `major`. The `### Product` subsection must contain the notes for this release.
2. Run `npm ci`, `npm run typecheck`, `npm test`, and `npm run build`.
3. Load `apps/extension/dist` as an unpacked extension and smoke-test the new-tab page, widget creation, editing, permissions, and theme controls.
4. Review `store/description.md`, `store/privacy-disclosures.md`, screenshots, and the privacy policy for accuracy.

## GitHub release

Create and push an annotated tag matching the product version, for example `v1.0.0`. `.github/workflows/release.yml` checks that the tag matches `package.json`, rebuilds the extension, creates a zip from the contents of `apps/extension/dist`, extracts the matching section of `CHANGELOG.md` via `scripts/release-notes.mjs`, and publishes it as the repository's **Latest** GitHub release.

## `@panodash/bridge-core` (and `apps/bridge`)

`@panodash/bridge-core` is published automatically by `.github/workflows/publish-npm.yml` using **npm Trusted Publishing (OIDC)** — no `NPM_TOKEN` secret is stored in GitHub, and npm automatically attaches SLSA provenance attestations on publish. `apps/bridge` (and any published Docker images of the reference bridge) track the same `bridge-core-vX.Y.Z` version line.

### One-time npm Trusted Publishing setup

1. If `@panodash/bridge-core` has never been published to npm yet, publish the first version once manually from `packages/bridge-core` (`npm publish`) — npm requires a package to exist before a Trusted Publisher can be attached.
2. On npmjs.com, open `@panodash/bridge-core` → **Settings → Trusted Publisher → GitHub Actions** and enter:
   - **Organization or user:** `Panodash` *(case-sensitive)*
   - **Repository:** `panodash`
   - **Workflow filename:** `publish-npm.yml`
   - **Environment name:** `npm`
   - **Allowed actions:** `npm publish`
3. Under **Settings → Publishing access**, select **Require two-factor authentication and disallow tokens** so publishes can only come from the trusted workflow or a 2FA-verified maintainer.
4. *(Recommended)* Create a GitHub Environment named `npm` with deployment protection rules (such as required reviewers) so the OIDC token is minted only after approval.

### Cut and publish a `@panodash/bridge-core` release

1. Run `node scripts/bump-version.mjs bridge-core patch`, `minor`, or `major`. The `### @panodash/bridge-core` subsection under `## Unreleased` must contain the notes for this release.
2. Run `npm ci`, `npm run check:versions`, `npm run typecheck`, and `npm test`, then merge the version-bump PR into `main`.
3. Create and push an annotated tag matching the package version (`bridge-core-vX.Y.Z`):
   ```bash
   git checkout main && git pull
   git tag -a bridge-core-vX.Y.Z -m "@panodash/bridge-core vX.Y.Z"
   git push origin bridge-core-vX.Y.Z
   ```
   `.github/workflows/publish-npm.yml` verifies `bridge-core-vX.Y.Z` matches `packages/bridge-core/package.json` and `apps/bridge/package.json`, runs `npm ci`, `typecheck`, and `test`, publishes `@panodash/bridge-core` (its `prepack` script builds `dist/`), and creates a GitHub Release (`--latest=false`) using the matching `CHANGELOG.md` notes extracted by `scripts/release-notes.mjs`. You can also dispatch the workflow manually from GitHub Actions.

## Chrome Web Store

The `Publish Chrome` workflow is manually dispatched. Configure these protected repository secrets:

- `CHROME_EXTENSION_ID`
- `CHROME_CLIENT_ID`
- `CHROME_CLIENT_SECRET`
- `CHROME_REFRESH_TOKEN`

The workflow rebuilds from the selected commit, uploads the zip, and publishes it. Use a protected GitHub environment named `chrome-web-store` if publication requires approval. Never upload a locally modified build that did not pass the same checks.
