import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  collectProblems,
  tagMatchesBridgeCore,
  tagMatchesProduct,
  TRACKED_FILES,
} from './version-lib.mjs';

const USAGE =
  'Usage: node scripts/check-versions.mjs [--tag vX.Y.Z | --bridge-core-tag bridge-core-vX.Y.Z]';

const args = process.argv.slice(2);
let tag;
let bridgeCoreTag;
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--tag') {
    tag = args[i + 1];
    i += 1;
    if (!tag) {
      console.error(USAGE);
      process.exit(1);
    }
  } else if (args[i] === '--bridge-core-tag') {
    bridgeCoreTag = args[i + 1];
    i += 1;
    if (!bridgeCoreTag) {
      console.error(USAGE);
      process.exit(1);
    }
  } else {
    console.error(USAGE);
    process.exit(1);
  }
}

if (tag !== undefined && bridgeCoreTag !== undefined) {
  console.error(USAGE);
  process.exit(1);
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

let bridgeCore;
try {
  const version = JSON.parse(files['packages/bridge-core/package.json']).version;
  if (typeof version === 'string') bridgeCore = version;
} catch {
  // collectProblems already reports a package.json that is not valid JSON.
}

if (tag !== undefined && product !== undefined && !tagMatchesProduct(tag, product)) {
  problems.push(`Tag ${tag} does not match the product version v${product}`);
}

if (
  bridgeCoreTag !== undefined &&
  bridgeCore !== undefined &&
  !tagMatchesBridgeCore(bridgeCoreTag, bridgeCore)
) {
  problems.push(
    `Tag ${bridgeCoreTag} does not match @panodash/bridge-core version bridge-core-v${bridgeCore}`,
  );
}

if (problems.length > 0) {
  console.error(problems.join('\n'));
  process.exit(1);
}
