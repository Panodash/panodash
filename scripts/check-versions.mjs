import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { collectProblems, tagMatchesProduct, TRACKED_FILES } from './version-lib.mjs';

const args = process.argv.slice(2);
let tag;
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--tag') {
    tag = args[i + 1];
    i += 1;
    if (!tag) {
      console.error('Usage: node scripts/check-versions.mjs [--tag vX.Y.Z]');
      process.exit(1);
    }
  } else {
    console.error('Usage: node scripts/check-versions.mjs [--tag vX.Y.Z]');
    process.exit(1);
  }
}

const root = resolve(import.meta.dirname, '..');
const files = Object.fromEntries(
  TRACKED_FILES.map((path) => [path, readFileSync(resolve(root, path), 'utf8')]),
);
const problems = collectProblems(files);
let product;
try {
  const version = JSON.parse(files['package.json']).version;
  if (typeof version === 'string') product = version;
} catch {
  // collectProblems already reports a package.json that is not valid JSON.
}

if (tag !== undefined && product !== undefined && !tagMatchesProduct(tag, product)) {
  problems.push(`Tag ${tag} does not match the product version v${product}`);
}

if (problems.length > 0) {
  console.error(problems.join('\n'));
  process.exit(1);
}
