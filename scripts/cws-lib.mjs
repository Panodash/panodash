/**
 * Chrome Web Store API v2 client for automated extension uploads and publishes.
 * Uses only the built-in Node.js fetch API against https://chromewebstore.googleapis.com.
 */

const CWS_API_ORIGIN = 'https://chromewebstore.googleapis.com';
const ITEM_ID_RE = /^[a-p]{32}$/;
const PUBLISHER_ID_RE = /^[A-Za-z0-9._-]+$/;
const VERSION_RE = /^\d+(?:\.\d+){0,3}$/;

function defaultSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function validateItemConfig({ publisherId, itemId, version }) {
  if (!publisherId || !PUBLISHER_ID_RE.test(publisherId)) {
    throw new Error(
      `Invalid CWS_PUBLISHER_ID "${publisherId ?? ''}". Copy your Publisher ID UUID from Chrome Web Store Developer Dashboard -> Publisher -> Settings.`,
    );
  }
  if (!itemId || !ITEM_ID_RE.test(itemId)) {
    throw new Error(
      `Invalid CWS_EXTENSION_ID "${itemId ?? ''}". Expected a 32-character extension ID (lowercase letters a-p).`,
    );
  }
  if (!version || !VERSION_RE.test(version)) {
    throw new Error(`Invalid manifest version "${version ?? ''}". Expected 1 to 4 dot-separated integers.`);
  }
}

export function extractChannelVersions(revisionStatus) {
  const channels = revisionStatus?.distributionChannels;
  if (!Array.isArray(channels)) return [];
  return channels
    .map((channel) => channel?.crxVersion)
    .filter((v) => typeof v === 'string' && v.length > 0);
}

export function formatCwsError(status, bodyText) {
  let message = bodyText.trim();
  let reason;
  let apiStatus;
  try {
    const parsed = JSON.parse(bodyText);
    const err = parsed?.error;
    if (err && typeof err === 'object') {
      if (typeof err.message === 'string') message = err.message;
      if (typeof err.status === 'string') apiStatus = err.status;
      if (Array.isArray(err.details)) {
        for (const detail of err.details) {
          if (typeof detail?.reason === 'string') {
            reason = detail.reason;
            break;
          }
        }
      }
    }
  } catch {
    // Non-JSON response body; preserve trimmed raw text.
  }

  const parts = [`HTTP ${status}`];
  if (apiStatus) parts.push(apiStatus);
  if (reason) parts.push(`(${reason})`);
  if (message) parts.push(`— ${message}`);

  let hint = '';
  if (status === 403) {
    hint =
      ' Hint: verify the GCP service account is linked in Chrome Web Store Developer Dashboard -> Account and that CWS_PUBLISHER_ID / CWS_EXTENSION_ID match this listing.';
  } else if (reason === 'NOT_UPDATEABLE') {
    hint =
      ' Hint: Chrome Web Store rejects uploads while a previous submission is pending review or if the manifest version is not higher than the published version.';
  }
  return `${parts.join(' ')}${hint}`;
}

async function fetchStatus({ publisherId, itemId, accessToken, fetchImpl }) {
  const url = `${CWS_API_ORIGIN}/v2/publishers/${publisherId}/items/${itemId}:fetchStatus`;
  const res = await fetchImpl(url, {
    method: 'GET',
    headers: { Authorization: `Bearer ${accessToken}` },
    redirect: 'error',
  });
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`Chrome Web Store :fetchStatus failed: ${formatCwsError(res.status, text)}`);
  }
  return text ? JSON.parse(text) : {};
}

async function uploadPackage({ publisherId, itemId, accessToken, zipBytes, fetchImpl }) {
  const url = `${CWS_API_ORIGIN}/upload/v2/publishers/${publisherId}/items/${itemId}:upload`;
  const res = await fetchImpl(url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/zip',
    },
    body: zipBytes,
    redirect: 'error',
  });
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`Chrome Web Store :upload failed: ${formatCwsError(res.status, text)}`);
  }
  return text ? JSON.parse(text) : {};
}

async function submitPublish({ publisherId, itemId, accessToken, fetchImpl }) {
  const url = `${CWS_API_ORIGIN}/v2/publishers/${publisherId}/items/${itemId}:publish`;
  const res = await fetchImpl(url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ publishType: 'DEFAULT_PUBLISH' }),
    redirect: 'error',
  });
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`Chrome Web Store :publish failed: ${formatCwsError(res.status, text)}`);
  }
  return text ? JSON.parse(text) : {};
}

export async function publishToChromeWebStore({
  publisherId,
  itemId,
  accessToken,
  zipBytes,
  version,
  publish = true,
  dryRun = false,
  pollIntervalMs = 5000,
  maxPollAttempts = 24,
  fetchImpl = fetch,
  sleep = defaultSleep,
  log = console.log,
}) {
  validateItemConfig({ publisherId, itemId, version });
  if (!accessToken) {
    throw new Error('Missing CWS_ACCESS_TOKEN for Chrome Web Store API v2.');
  }
  if (!zipBytes || zipBytes.byteLength === 0) {
    throw new Error('Extension ZIP archive is empty.');
  }

  const status = await fetchStatus({ publisherId, itemId, accessToken, fetchImpl });
  const publishedState = status.publishedItemRevisionStatus?.state ?? 'UNPUBLISHED';
  const publishedVersions = extractChannelVersions(status.publishedItemRevisionStatus);
  const submittedState = status.submittedItemRevisionStatus?.state;
  const submittedVersions = extractChannelVersions(status.submittedItemRevisionStatus);

  log(
    `Chrome Web Store item ${itemId}: published=${publishedState} [${publishedVersions.join(', ') || 'none'}], submitted=${submittedState ?? 'none'} [${submittedVersions.join(', ') || 'none'}]`,
  );
  if (status.warned) {
    log('WARNING: This Chrome Web Store item has an active policy warning. Check the Developer Dashboard.');
  }
  if (status.takenDown) {
    throw new Error('Chrome Web Store item is currently taken down for a policy violation. Resolve in the Developer Dashboard first.');
  }

  if (publishedVersions.includes(version)) {
    log(`Version ${version} is already published on Chrome Web Store; skipping upload.`);
    return { outcome: 'skipped', reason: 'already-published', version, state: publishedState, status };
  }

  if (submittedVersions.includes(version) && submittedState && submittedState !== 'REJECTED' && submittedState !== 'CANCELLED') {
    log(`Version ${version} is already submitted (${submittedState}); skipping upload.`);
    return { outcome: 'skipped', reason: 'already-submitted', version, state: submittedState, status };
  }

  if (submittedState === 'PENDING_REVIEW') {
    throw new Error(
      `Another submission (${submittedVersions.join(', ') || 'unknown version'}) is currently PENDING_REVIEW. Cancel it or wait for review to complete before uploading ${version}.`,
    );
  }

  if (dryRun) {
    log(`Dry run: validated access and store state. Would upload${publish ? ' and submit for review' : ' as draft'} version ${version}.`);
    return { outcome: 'dry-run', version, state: publishedState, publish, status };
  }

  log(`Uploading version ${version} (${zipBytes.byteLength} bytes) to Chrome Web Store API v2...`);
  const uploadResult = await uploadPackage({ publisherId, itemId, accessToken, zipBytes, fetchImpl });
  let uploadState = uploadResult.uploadState ?? 'SUCCEEDED';

  if (uploadState === 'FAILED') {
    throw new Error(`Chrome Web Store rejected the uploaded package (${JSON.stringify(uploadResult)}).`);
  }

  if (uploadState === 'IN_PROGRESS') {
    log('Upload is processing asynchronously; polling :fetchStatus...');
    let settled = false;
    for (let attempt = 1; attempt <= maxPollAttempts; attempt += 1) {
      await sleep(pollIntervalMs);
      const polled = await fetchStatus({ publisherId, itemId, accessToken, fetchImpl });
      const asyncState = polled.lastAsyncUploadState;
      log(`Async upload poll ${attempt}/${maxPollAttempts}: ${asyncState ?? 'PENDING'}`);
      if (asyncState === 'SUCCEEDED') {
        uploadState = 'SUCCEEDED';
        settled = true;
        break;
      }
      if (asyncState === 'FAILED') {
        throw new Error('Chrome Web Store async package processing failed. Check the Developer Dashboard Package tab for details.');
      }
    }
    if (!settled) {
      throw new Error(`Timed out waiting for Chrome Web Store async upload processing after ${maxPollAttempts} polls.`);
    }
  }

  if (uploadState !== 'SUCCEEDED') {
    throw new Error(`Unexpected Chrome Web Store uploadState "${uploadState}".`);
  }

  if (!publish) {
    log(`Uploaded version ${version} as a draft (publish skipped).`);
    return { outcome: 'uploaded', version, state: 'DRAFT', uploadResult, status };
  }

  log(`Submitting version ${version} for review (publishType=DEFAULT_PUBLISH)...`);
  const publishResult = await submitPublish({ publisherId, itemId, accessToken, fetchImpl });
  const finalState = publishResult.state ?? 'PENDING_REVIEW';
  log(`Submitted version ${version}; Chrome Web Store state: ${finalState}`);
  return { outcome: 'submitted', version, state: finalState, uploadResult, publishResult, status };
}
