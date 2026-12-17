import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { applyRelease, releaseDate, TRACKED_FILES } from './version-lib.mjs';

const [line, level] = process.argv.slice(2);
const lines = new Set(['product', 'bridge-core']);
const levels = new Set(['patch', 'minor', 'major']);

if (!lines.has(line) || !levels.has(level) || process.argv.length > 4) {
  console.error('Usage: node scripts/bump-version.mjs <product|bridge-core> <patch|minor|major>');
  process.exit(1);
}

const root = resolve(import.meta.dirname, '..');
const files = Object.fromEntries(
  TRACKED_FILES.map((path) => [path, readFileSync(resolve(root, path), 'utf8')]),
);

let released;
try {
  released = applyRelease(files, line, level, releaseDate());
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
}

for (const path of TRACKED_FILES) {
  if (released.files[path] !== files[path]) writeFileSync(resolve(root, path), released.files[path]);
}

const name = line === 'product' ? 'Product' : '@panodash/bridge-core';
console.log(`${name} version is ${released.version}.`);
