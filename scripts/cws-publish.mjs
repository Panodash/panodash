import { appendFileSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { publishToChromeWebStore } from './cws-lib.mjs';

const USAGE =
  'Usage: node scripts/cws-publish.mjs [--zip <path>] [--manifest <path>] [--dry-run] [--no-publish]';

let zipPath = 'panodash-extension.zip';
let manifestPath = 'apps/extension/dist/manifest.json';
let dryRun = false;
let publish = true;

const args = process.argv.slice(2);
for (let i = 0; i < args.length; i += 1) {
  const arg = args[i];
  if (arg === '--zip') {
    zipPath = args[++i];
    if (!zipPath) {
      console.error(USAGE);
      process.exit(1);
    }
  } else if (arg === '--manifest') {
    manifestPath = args[++i];
    if (!manifestPath) {
      console.error(USAGE);
      process.exit(1);
    }
  } else if (arg === '--dry-run') {
    dryRun = true;
  } else if (arg === '--no-publish') {
    publish = false;
  } else {
    console.error(USAGE);
    process.exit(1);
  }
}

const publisherId = process.env.CWS_PUBLISHER_ID?.trim() ?? '';
const itemId = process.env.CWS_EXTENSION_ID?.trim() ?? '';
const accessToken = process.env.CWS_ACCESS_TOKEN?.trim() ?? '';

const root = resolve(import.meta.dirname, '..');
const manifest = JSON.parse(readFileSync(resolve(root, manifestPath), 'utf8'));
const version = manifest.version;
const zipBytes = readFileSync(resolve(root, zipPath));

const result = await publishToChromeWebStore({
  publisherId,
  itemId,
  accessToken,
  zipBytes,
  version,
  publish,
  dryRun,
});

const summaryPath = process.env.GITHUB_STEP_SUMMARY;
if (summaryPath) {
  const lines = [
    '### Chrome Web Store (Dev)',
    '',
    `- **Item ID:** \`${itemId}\``,
    `- **Version:** \`${result.version}\``,
    `- **Outcome:** \`${result.outcome}\`${result.reason ? ` (${result.reason})` : ''}`,
    `- **Store state:** \`${result.state}\``,
    '',
  ];
  appendFileSync(summaryPath, lines.join('\n'));
}
