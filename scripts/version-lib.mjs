/** Last-released versions for the product line and @panodash/bridge-core. */

export const TRACKED_FILES = [
  'CHANGELOG.md',
  'package.json',
  'package-lock.json',
  'apps/extension/package.json',
  'apps/extension/public/manifest.json',
  'apps/bridge/package.json',
  'packages/core/package.json',
  'packages/ui/package.json',
  'packages/connectors/package.json',
  'packages/widget-sdk/package.json',
  'packages/bridge-core/package.json',
];

const PRODUCT_JSON = [
  'package.json',
  'apps/extension/package.json',
  'apps/extension/public/manifest.json',
  'packages/core/package.json',
  'packages/ui/package.json',
  'packages/connectors/package.json',
  'packages/widget-sdk/package.json',
];

const PRODUCT_LOCK_DIRS = [
  '',
  'apps/extension',
  'packages/core',
  'packages/ui',
  'packages/connectors',
  'packages/widget-sdk',
];

const CORE_JSON = 'packages/bridge-core/package.json';
const CORE_JSONS = [CORE_JSON, 'apps/bridge/package.json'];
const CORE_LOCK_DIRS = ['packages/bridge-core', 'apps/bridge'];
const VERSION_RE = /^\d+\.\d+\.\d+$/;
const PRODUCT_SUBSECTION = '### Product';
const CORE_SUBSECTION = '### @panodash/bridge-core';

export function bumpVersion(current, level) {
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(current);
  if (!match) throw new Error(`Version ${current} is not MAJOR.MINOR.PATCH`);
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);
  if (level === 'major') return `${major + 1}.0.0`;
  if (level === 'minor') return `${major}.${minor + 1}.0`;
  if (level === 'patch') return `${major}.${minor}.${patch + 1}`;
  throw new Error(`Unknown release level ${level}`);
}

export function releaseDate(now = new Date()) {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/New_York',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(now);
}

export function tagMatchesProduct(tag, productVersion) {
  return tag === `v${productVersion}`;
}

export function tagMatchesBridgeCore(tag, coreVersion) {
  return tag === `bridge-core-v${coreVersion}`;
}

function changelogLines(markdown) {
  const lines = markdown.replace(/\r\n/g, '\n').split('\n');
  if (lines.at(-1) === '') lines.pop();
  return lines;
}

function unreleasedRange(lines) {
  const at = [];
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].trim() === '## Unreleased') at.push(i);
  }
  if (at.length !== 1) return { count: at.length, start: -1, end: -1 };
  const start = at[0];
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) {
    if (lines[i].startsWith('## ')) {
      end = i;
      break;
    }
  }
  return { count: 1, start, end };
}

function subsectionBody(lines, start, end, heading) {
  let headingAt = -1;
  for (let i = start + 1; i < end; i++) {
    if (lines[i].trim() === heading) {
      headingAt = i;
      break;
    }
  }
  if (headingAt < 0) return null;
  let bodyEnd = end;
  for (let i = headingAt + 1; i < end; i++) {
    if (lines[i].startsWith('### ')) {
      bodyEnd = i;
      break;
    }
  }
  return { headingAt, body: lines.slice(headingAt + 1, bodyEnd), bodyEnd };
}

function trimEdges(body) {
  let start = 0;
  let end = body.length;
  while (start < end && body[start].trim() === '') start += 1;
  while (end > start && body[end - 1].trim() === '') end -= 1;
  return body.slice(start, end);
}

function firstVersion(lines, pattern) {
  for (const line of lines) {
    const match = pattern.exec(line);
    if (match) return match[1];
  }
  return undefined;
}

function jsonVersion(text, path) {
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { error: `${path} is not valid JSON` };
  }
  if (typeof parsed.version !== 'string') return { error: `${path} has no version string` };
  return { version: parsed.version };
}

export function collectProblems(files) {
  const problems = [];
  for (const path of TRACKED_FILES) {
    if (typeof files[path] !== 'string') problems.push(`${path} is missing`);
  }
  if (problems.length > 0) return problems;

  const versions = new Map();
  for (const path of [...PRODUCT_JSON, ...CORE_JSONS]) {
    const read = jsonVersion(files[path], path);
    if (read.error) problems.push(read.error);
    else versions.set(path, read.version);
  }

  let lock;
  try {
    lock = JSON.parse(files['package-lock.json']);
  } catch {
    problems.push('package-lock.json is not valid JSON');
  }

  const product = versions.get('package.json');
  if (product && !VERSION_RE.test(product)) {
    problems.push(`Product version ${product} is not MAJOR.MINOR.PATCH`);
  }
  for (const path of PRODUCT_JSON) {
    if (path === 'package.json') continue;
    const version = versions.get(path);
    if (product && version && version !== product) {
      problems.push(`${path} is ${version}; the product version is ${product}`);
    }
  }

  const core = versions.get(CORE_JSON);
  if (core && !VERSION_RE.test(core)) {
    problems.push(`@panodash/bridge-core version ${core} is not MAJOR.MINOR.PATCH`);
  }
  for (const path of CORE_JSONS) {
    if (path === CORE_JSON) continue;
    const version = versions.get(path);
    if (core && version && version !== core) {
      problems.push(`${path} is ${version}; @panodash/bridge-core is ${core}`);
    }
  }

  if (lock) {
    if (product && lock.version !== product) {
      problems.push(`package-lock.json version is ${lock.version}; the product version is ${product}`);
    }
    for (const dir of PRODUCT_LOCK_DIRS) {
      const entry = lock.packages?.[dir];
      const version = entry?.version;
      if (version !== product) {
        const where = dir === '' ? 'the root package' : dir;
        problems.push(`package-lock.json ${where} is ${version ?? 'missing'}; the product version is ${product}`);
      }
    }
    for (const dir of CORE_LOCK_DIRS) {
      const coreLock = lock.packages?.[dir]?.version;
      if (core && coreLock !== core) {
        problems.push(`package-lock.json ${dir} is ${coreLock ?? 'missing'}; @panodash/bridge-core is ${core}`);
      }
    }
  }

  const lines = changelogLines(files['CHANGELOG.md']);
  const unreleased = unreleasedRange(lines);
  if (unreleased.count !== 1) {
    problems.push(`CHANGELOG.md has ${unreleased.count} ## Unreleased sections`);
  } else {
    for (const heading of [PRODUCT_SUBSECTION, CORE_SUBSECTION]) {
      if (!subsectionBody(lines, unreleased.start, unreleased.end, heading)) {
        problems.push(`CHANGELOG.md is missing ${heading} under ## Unreleased`);
      }
    }
  }

  const releasedProduct = firstVersion(lines, /^## (\d+\.\d+\.\d+)(?:\s|$)/);
  if (product && releasedProduct !== product) {
    problems.push(
      `Latest product changelog heading is ${releasedProduct ?? 'missing'}; the product version is ${product}`,
    );
  }
  const releasedCore = firstVersion(lines, /^## @panodash\/bridge-core (\d+\.\d+\.\d+)(?:\s|$)/);
  if (core && releasedCore !== core) {
    problems.push(
      `Latest @panodash/bridge-core changelog heading is ${releasedCore ?? 'missing'}; the package version is ${core}`,
    );
  }

  return problems;
}

export function releaseChangelog(markdown, line, nextVersion, date) {
  if (!VERSION_RE.test(nextVersion)) throw new Error(`Next version ${nextVersion} is not MAJOR.MINOR.PATCH`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error(`Release date ${date} is not YYYY-MM-DD`);

  const lines = changelogLines(markdown);
  const unreleased = unreleasedRange(lines);
  if (unreleased.count !== 1) {
    throw new Error('CHANGELOG.md must contain exactly one ## Unreleased section');
  }
  const heading = line === 'product' ? PRODUCT_SUBSECTION : CORE_SUBSECTION;
  const section = subsectionBody(lines, unreleased.start, unreleased.end, heading);
  if (!section) throw new Error(`CHANGELOG.md is missing ${heading} under ## Unreleased`);
  const notes = trimEdges(section.body);
  if (notes.length === 0) throw new Error(`No unreleased ${line} notes to release`);

  const released = line === 'product'
    ? `## ${nextVersion} — ${date}`
    : `## @panodash/bridge-core ${nextVersion} — ${date}`;

  const rebuilt = [
    ...lines.slice(0, section.headingAt + 1),
    '',
    ...lines.slice(section.bodyEnd, unreleased.end),
    '',
    released,
    '',
    ...notes,
    '',
    ...lines.slice(unreleased.end),
  ];
  return `${rebuilt.join('\n').replace(/\n{3,}/g, '\n\n')}\n`;
}

export function extractReleaseNotes(markdown, line, version) {
  if (!VERSION_RE.test(version)) throw new Error(`Version ${version} is not MAJOR.MINOR.PATCH`);
  const lines = changelogLines(markdown);
  const escaped = version.replace(/\./g, '\\.');
  const pattern =
    line === 'product'
      ? new RegExp(`^## ${escaped}(?:\\s|$)`)
      : new RegExp(`^## @panodash/bridge-core ${escaped}(?:\\s|$)`);

  let start = -1;
  for (let i = 0; i < lines.length; i++) {
    if (pattern.test(lines[i].trim())) {
      start = i;
      break;
    }
  }
  if (start < 0) {
    throw new Error(`No ${line} release notes found in CHANGELOG.md for ${version}`);
  }

  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) {
    if (lines[i].startsWith('## ')) {
      end = i;
      break;
    }
  }

  const body = trimEdges(lines.slice(start + 1, end));
  if (body.length === 0) {
    throw new Error(`Release notes in CHANGELOG.md for ${line} ${version} are empty`);
  }
  return `${body.join('\n')}\n`;
}

export function setPackageVersion(jsonText, version) {
  const pattern = /"version"\s*:\s*"[^"]+"/;
  if (!pattern.test(jsonText)) throw new Error('JSON has no version field');
  let seen = 0;
  const next = jsonText.replace(pattern, (found) => {
    seen += 1;
    return seen === 1 ? `"version": "${version}"` : found;
  });
  const parsed = JSON.parse(next);
  if (parsed.version !== version) throw new Error('version field was not updated');
  return next;
}

export function setLockfilePackageVersion(lockText, dir, version) {
  const lines = lockText.split('\n');
  const header = dir === '' ? '"": {' : `"${dir}": {`;
  let headerAt = -1;
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].trim() === header) {
      headerAt = i;
      break;
    }
  }
  if (headerAt < 0) throw new Error(`package-lock.json has no ${header} entry`);

  let versionAt = -1;
  for (let i = headerAt + 1; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (trimmed.startsWith('"version":')) {
      versionAt = i;
      break;
    }
    if (trimmed === '},' || trimmed === '}') break;
  }
  if (versionAt < 0) throw new Error(`package-lock.json entry ${dir || 'root'} has no version`);
  lines[versionAt] = lines[versionAt].replace(/"version": "[^"]+"/, `"version": "${version}"`);

  let text = lines.join('\n');
  if (dir === '') {
    let replaced = false;
    text = text.replace(/"version": "[^"]+"/, (found) => {
      if (replaced) return found;
      replaced = true;
      return `"version": "${version}"`;
    });
  }
  return text;
}

export function applyRelease(files, line, level, date) {
  const problems = collectProblems(files);
  if (problems.length > 0) throw new Error(problems.join('\n'));

  const currentPath = line === 'product' ? 'package.json' : CORE_JSON;
  const current = JSON.parse(files[currentPath]).version;
  const version = bumpVersion(current, level);
  const next = {
    ...files,
    'CHANGELOG.md': releaseChangelog(files['CHANGELOG.md'], line, version, date),
  };

  if (line === 'product') {
    for (const path of PRODUCT_JSON) next[path] = setPackageVersion(files[path], version);
    let lock = files['package-lock.json'];
    for (const dir of PRODUCT_LOCK_DIRS) lock = setLockfilePackageVersion(lock, dir, version);
    next['package-lock.json'] = lock;
  } else {
    for (const path of CORE_JSONS) next[path] = setPackageVersion(files[path], version);
    let lock = files['package-lock.json'];
    for (const dir of CORE_LOCK_DIRS) lock = setLockfilePackageVersion(lock, dir, version);
    next['package-lock.json'] = lock;
  }

  return { version, files: next };
}
