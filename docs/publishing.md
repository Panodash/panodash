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

`@panodash/bridge-core` is published automatically by `.github/workflows/publish-npm.yml` using **npm Trusted Publishing (OIDC)** — no `NPM_TOKEN` secret is stored in GitHub, and npm automatically attaches SLSA provenance attestations on publish.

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
   `.github/workflows/publish-npm.yml` verifies `bridge-core-vX.Y.Z` matches `packages/bridge-core/package.json`, runs `npm ci`, `typecheck`, and `test`, publishes `@panodash/bridge-core` (its `prepack` script builds `dist/`), and creates a GitHub Release for the tag. You can also dispatch the workflow manually from GitHub Actions.

## Chrome Web Store

The `Publish Chrome` workflow is manually dispatched. Configure these protected repository secrets:

- `CHROME_EXTENSION_ID`
- `CHROME_CLIENT_ID`
- `CHROME_CLIENT_SECRET`
- `CHROME_REFRESH_TOKEN`

The workflow rebuilds from the selected commit, uploads the zip, and publishes it. Use a protected GitHub environment named `chrome-web-store` if publication requires approval. Never upload a locally modified build that did not pass the same checks.
