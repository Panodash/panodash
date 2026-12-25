import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { extractReleaseNotes } from './version-lib.mjs';

const USAGE = 'Usage: node scripts/release-notes.mjs <product|bridge-core> <version-or-tag>';

const [line, rawVersion] = process.argv.slice(2);
if ((line !== 'product' && line !== 'bridge-core') || !rawVersion || process.argv.length > 4) {
  console.error(USAGE);
  process.exit(1);
}

const version =
  line === 'product'
    ? rawVersion.replace(/^v/, '')
    : rawVersion.replace(/^bridge-core-v/, '');

const root = resolve(import.meta.dirname, '..');
const changelog = readFileSync(resolve(root, 'CHANGELOG.md'), 'utf8');

try {
  process.stdout.write(extractReleaseNotes(changelog, line, version));
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
}
