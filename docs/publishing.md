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

## Chrome Web Store (Dev)

`.github/workflows/publish-chrome.yml` automatically uploads and submits the extension to the **dev** Chrome Web Store listing on every `v*` product release tag (and on manual `workflow_dispatch`, with optional `dry_run` and `publish` toggles). Production Chrome Web Store publishing is not enabled yet; once a production listing exists, a matching `chrome-web-store-prod` job can follow the exact same pattern.

The workflow uses **Chrome Web Store API v2** (`scripts/cws-publish.mjs`) and **Google Cloud Workload Identity Federation (OIDC)** — no OAuth refresh token or service account JSON key is stored in GitHub. A short-lived 30-minute access token scoped to `https://www.googleapis.com/auth/chromewebstore` is minted only after `npm ci`, `typecheck`, `test`, `build`, and ZIP packaging succeed.

### One-time dev listing & Google Cloud OIDC setup

1. **Create the dev item once in Chrome Web Store Developer Dashboard:**
   - Chrome Web Store API v2 cannot create new items. Upload an initial ZIP manually in the Developer Dashboard, set its visibility (e.g. **Private / Trusted Testers** or **Unlisted**), fill out the Store listing and Privacy tabs, and publish it once so its visibility is locked in (API v2 `:publish` always reuses the listing's saved visibility).
   - Copy your **Publisher ID** UUID from **Publisher → Settings** (`CWS_PUBLISHER_ID`) and the 32-character **Extension ID** from the item's URL or Package tab (`CWS_EXTENSION_ID`).
2. **Create a zero-role GCP service account & GitHub Workload Identity Provider:**
   ```bash
   PROJECT_ID="panodash-cws-publish"
   PROJECT_NUMBER="$(gcloud projects describe "$PROJECT_ID" --format='value(projectNumber)')"

   gcloud services enable \
     chromewebstore.googleapis.com \
     iam.googleapis.com \
     iamcredentials.googleapis.com \
     sts.googleapis.com \
     --project "$PROJECT_ID"

   gcloud iam service-accounts create cws-publisher \
     --display-name "Panodash Chrome Web Store publisher" \
     --project "$PROJECT_ID"

   gcloud iam workload-identity-pools create github-actions \
     --location global \
     --display-name "GitHub Actions" \
     --project "$PROJECT_ID"

   gcloud iam workload-identity-pools providers create-oidc github \
     --location global \
     --workload-identity-pool github-actions \
     --issuer-uri "https://token.actions.githubusercontent.com" \
     --attribute-mapping "google.subject=assertion.sub,attribute.repository=assertion.repository,attribute.environment=assertion.environment" \
     --attribute-condition "assertion.repository == 'Panodash/panodash' && assertion.environment == 'chrome-web-store-dev'" \
     --project "$PROJECT_ID"

   gcloud iam service-accounts add-iam-policy-binding \
     "cws-publisher@${PROJECT_ID}.iam.gserviceaccount.com" \
     --role roles/iam.workloadIdentityUser \
     --member "principalSet://iam.googleapis.com/projects/${PROJECT_NUMBER}/locations/global/workloadIdentityPools/github-actions/attribute.repository/Panodash/panodash" \
     --project "$PROJECT_ID"
   ```
   The full `CWS_WIF_PROVIDER` value is:
   `projects/<PROJECT_NUMBER>/locations/global/workloadIdentityPools/github-actions/providers/github`
3. **Link the service account in Chrome Web Store Developer Dashboard:**
   - Open **Account** in the Developer Dashboard and add `cws-publisher@<PROJECT_ID>.iam.gserviceaccount.com` under the service account section (Google allows one service account per publisher).
4. **Configure the `chrome-web-store-dev` GitHub Environment:**
   - Under **Settings → Environments**, create `chrome-web-store-dev` (optionally with required reviewers or deployment tag/branch rules) and add these **Environment variables** (all are non-secret identifiers):
     - `CWS_WIF_PROVIDER` — full Workload Identity Provider resource name
     - `CWS_SERVICE_ACCOUNT` — service account email (`cws-publisher@<PROJECT_ID>.iam.gserviceaccount.com`)
     - `CWS_PUBLISHER_ID` — Publisher ID UUID from Developer Dashboard
     - `CWS_EXTENSION_ID` — 32-character dev extension ID
     - `VITE_PANODASH_DEFAULT_BRIDGE_URL` *(optional)* — dev bridge URL to preselect on dev store builds (leave unset if none)
5. **Verify with a dry run:**
   - Run **Actions → Publish Chrome (Dev) → Run workflow** with `dry_run: true` to confirm OIDC authentication and `:fetchStatus` read access without uploading. Subsequent `v*` release tags will automatically build, upload, poll async processing, and submit for review (and skip cleanly if the version is already published or pending review).
