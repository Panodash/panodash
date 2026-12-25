import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  TRACKED_FILES,
  applyRelease,
  bumpVersion,
  collectProblems,
  extractReleaseNotes,
  releaseChangelog,
  tagMatchesBridgeCore,
  tagMatchesProduct,
} from '../scripts/version-lib.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function packageJson(name: string, version: string): string {
  return `${JSON.stringify({ name, version }, null, 2)}\n`;
}

function fixture(): Record<string, string> {
  const lock = {
    name: 'panodash',
    version: '0.1.0',
    lockfileVersion: 3,
    packages: {
      '': { name: 'panodash', version: '0.1.0' },
      'apps/bridge': { name: '@panodash/bridge', version: '0.2.0' },
      'apps/extension': { name: '@panodash/extension', version: '0.1.0' },
      'packages/core': { name: '@panodash/core', version: '0.1.0' },
      'packages/ui': { name: '@panodash/ui', version: '0.1.0' },
      'packages/connectors': { name: '@panodash/connectors', version: '0.1.0' },
      'packages/widget-sdk': { name: '@panodash/widget-sdk', version: '0.1.0' },
      'packages/bridge-core': { name: '@panodash/bridge-core', version: '0.2.0' },
      'node_modules/typescript': { version: '5.6.3' },
    },
  };
  const changelog = `# Changelog

## Unreleased

### Product

- Product note.

### @panodash/bridge-core

- Library note.

## 0.1.0

- Product baseline.

## @panodash/bridge-core 0.2.0

- Library baseline.
`;
  return {
    'CHANGELOG.md': changelog,
    'package.json': packageJson('panodash', '0.1.0'),
    'package-lock.json': `${JSON.stringify(lock, null, 2)}\n`,
    'apps/extension/package.json': packageJson('@panodash/extension', '0.1.0'),
    'apps/extension/public/manifest.json': `${JSON.stringify({ manifest_version: 3, version: '0.1.0' }, null, 2)}\n`,
    'apps/bridge/package.json': packageJson('@panodash/bridge', '0.2.0'),
    'packages/core/package.json': packageJson('@panodash/core', '0.1.0'),
    'packages/ui/package.json': packageJson('@panodash/ui', '0.1.0'),
    'packages/connectors/package.json': packageJson('@panodash/connectors', '0.1.0'),
    'packages/widget-sdk/package.json': packageJson('@panodash/widget-sdk', '0.1.0'),
    'packages/bridge-core/package.json': packageJson('@panodash/bridge-core', '0.2.0'),
  };
}

function readRepo(): Record<string, string> {
  return Object.fromEntries(TRACKED_FILES.map((path) => [path, readFileSync(resolve(root, path), 'utf8')]));
}

describe('bumpVersion', () => {
  it('increments patch, minor, and major', () => {
    expect(bumpVersion('0.7.1', 'patch')).toBe('0.7.2');
    expect(bumpVersion('0.7.1', 'minor')).toBe('0.8.0');
    expect(bumpVersion('0.7.1', 'major')).toBe('1.0.0');
  });
});

describe('applyRelease', () => {
  it('releases product notes without moving bridge-core or apps/bridge', () => {
    const files = fixture();
    const released = applyRelease(files, 'product', 'minor', '2026-12-17');

    expect(released.version).toBe('0.2.0');
    expect(JSON.parse(released.files['package.json']).version).toBe('0.2.0');
    expect(JSON.parse(released.files['apps/extension/public/manifest.json'])).toEqual({
      manifest_version: 3,
      version: '0.2.0',
    });
    expect(JSON.parse(released.files['packages/bridge-core/package.json']).version).toBe('0.2.0');
    expect(released.files['packages/bridge-core/package.json']).toBe(files['packages/bridge-core/package.json']);
    expect(JSON.parse(released.files['apps/bridge/package.json']).version).toBe('0.2.0');
    expect(released.files['apps/bridge/package.json']).toBe(files['apps/bridge/package.json']);

    const lock = JSON.parse(released.files['package-lock.json']);
    expect(lock.version).toBe('0.2.0');
    expect(lock.packages[''].version).toBe('0.2.0');
    expect(lock.packages['apps/extension'].version).toBe('0.2.0');
    expect(lock.packages['packages/bridge-core'].version).toBe('0.2.0');
    expect(lock.packages['apps/bridge'].version).toBe('0.2.0');
    expect(lock.packages['node_modules/typescript'].version).toBe('5.6.3');

    const changelog = released.files['CHANGELOG.md'];
    expect(changelog.match(/^## Unreleased$/gm)).toHaveLength(1);
    expect(changelog).toContain('## 0.2.0 — 2026-12-17\n\n- Product note.');
    expect(changelog).toContain('### @panodash/bridge-core\n\n- Library note.');
    expect(changelog).not.toMatch(/### Product\n\n- Product note/);
    expect(collectProblems(released.files)).toEqual([]);
  });

  it('releases bridge-core notes and moves apps/bridge together without moving the product', () => {
    const files = fixture();
    const released = applyRelease(files, 'bridge-core', 'patch', '2026-12-17');

    expect(released.version).toBe('0.2.1');
    expect(JSON.parse(released.files['package.json']).version).toBe('0.1.0');
    expect(JSON.parse(released.files['apps/extension/public/manifest.json']).version).toBe('0.1.0');
    expect(JSON.parse(released.files['packages/bridge-core/package.json']).version).toBe('0.2.1');
    expect(JSON.parse(released.files['apps/bridge/package.json']).version).toBe('0.2.1');
    expect(JSON.parse(released.files['package-lock.json']).packages['packages/bridge-core'].version).toBe('0.2.1');
    expect(JSON.parse(released.files['package-lock.json']).packages['apps/bridge'].version).toBe('0.2.1');
    expect(JSON.parse(released.files['package-lock.json']).version).toBe('0.1.0');

    const changelog = released.files['CHANGELOG.md'];
    expect(changelog.match(/^## Unreleased$/gm)).toHaveLength(1);
    expect(changelog).toContain('## @panodash/bridge-core 0.2.1 — 2026-12-17\n\n- Library note.');
    expect(changelog).toContain('### Product\n\n- Product note.');
    expect(collectProblems(released.files)).toEqual([]);
  });

  it('refuses an empty subsection and a tree whose versions disagree', () => {
    const empty = `# Changelog

## Unreleased

### Product

### @panodash/bridge-core

- Library note.

## 0.1.0

- Baseline.

## @panodash/bridge-core 0.2.0

- Baseline.
`;
    expect(() => releaseChangelog(empty, 'product', '0.1.1', '2026-12-17')).toThrow(/No unreleased product notes/);

    const files = fixture();
    files['apps/extension/public/manifest.json'] = files['apps/extension/public/manifest.json'].replace(
      '0.1.0',
      '0.1.1',
    );
    expect(collectProblems(files).join('\n')).toMatch(/manifest.json is 0.1.1/);
    expect(() => applyRelease(files, 'product', 'patch', '2026-12-17')).toThrow(/manifest.json is 0.1.1/);

    const bridgeDrift = fixture();
    bridgeDrift['apps/bridge/package.json'] = bridgeDrift['apps/bridge/package.json'].replace('0.2.0', '9.9.9');
    expect(collectProblems(bridgeDrift).join('\n')).toMatch(/apps\/bridge\/package\.json is 9\.9\.9/);
  });
});

describe('extractReleaseNotes', () => {
  it('extracts curated product and bridge-core sections independently', () => {
    const md = `# Changelog

## Unreleased

### Product

### @panodash/bridge-core

## @panodash/bridge-core 0.8.0 — 2026-12-24

- Bridge protocol v2.
- Refresh leases.

## 1.0.0 — 2026-12-24

- Decoupled Data sources from Widgets.

## 0.7.1

- Old product release.
`;

    expect(extractReleaseNotes(md, 'bridge-core', '0.8.0')).toBe('- Bridge protocol v2.\n- Refresh leases.\n');
    expect(extractReleaseNotes(md, 'product', '1.0.0')).toBe('- Decoupled Data sources from Widgets.\n');
    expect(extractReleaseNotes(md, 'product', '0.7.1')).toBe('- Old product release.\n');
    expect(() => extractReleaseNotes(md, 'product', '0.8.0')).toThrow(/No product release notes found/);
    expect(() => extractReleaseNotes(md, 'bridge-core', '1.0.0')).toThrow(/No bridge-core release notes found/);
  });
});

describe('repository versions', () => {
  it('matches the last released changelog headings', () => {
    expect(collectProblems(readRepo())).toEqual([]);
  });

  it('can extract curated release notes for both current release lines from CHANGELOG.md', () => {
    const files = readRepo();
    const product = JSON.parse(files['package.json']).version;
    const core = JSON.parse(files['packages/bridge-core/package.json']).version;

    expect(extractReleaseNotes(files['CHANGELOG.md'], 'product', product).trim().length).toBeGreaterThan(0);
    expect(extractReleaseNotes(files['CHANGELOG.md'], 'bridge-core', core).trim().length).toBeGreaterThan(0);
  });

  it('can cut the next product release in memory without moving bridge-core, apps/bridge, or dependencies', () => {
    const files = readRepo();
    const currentProduct = JSON.parse(files['package.json']).version;
    const currentCore = JSON.parse(files['packages/bridge-core/package.json']).version;
    const before = JSON.parse(files['package-lock.json']);

    // Right after cutting a release, `### Product` under `## Unreleased` is legitimately empty;
    // seed a synthetic note in memory so the in-memory release simulation can run on release commits.
    const withNote = {
      ...files,
      'CHANGELOG.md': files['CHANGELOG.md'].replace(
        '### Product\n',
        '### Product\n\n- Synthetic next-release test note.\n',
      ),
    };

    const released = applyRelease(withNote, 'product', 'minor', '2026-12-24');
    const lock = JSON.parse(released.files['package-lock.json']);

    expect(released.version).toBe(bumpVersion(currentProduct, 'minor'));
    expect(JSON.parse(released.files['packages/bridge-core/package.json']).version).toBe(currentCore);
    expect(JSON.parse(released.files['apps/bridge/package.json']).version).toBe(currentCore);
    expect(lock.packages['packages/bridge-core'].version).toBe(currentCore);
    expect(lock.packages['apps/bridge'].version).toBe(currentCore);
    expect(lock.packages['node_modules/typescript'].version).toBe(before.packages['node_modules/typescript'].version);
    expect(released.files['CHANGELOG.md'].match(/^## Unreleased$/gm)).toHaveLength(1);
    expect(collectProblems(released.files)).toEqual([]);
  });

  it('accepts a tag only when it is v plus the product version', () => {
    const product = JSON.parse(readRepo()['package.json']).version;
    expect(tagMatchesProduct(`v${product}`, product)).toBe(true);
    expect(tagMatchesProduct(`v${bumpVersion(product, 'patch')}`, product)).toBe(false);
    expect(tagMatchesProduct(`${product}`, product)).toBe(false);
  });

  it('accepts a bridge-core tag only when it is bridge-core-v plus the package version', () => {
    const core = JSON.parse(readRepo()['packages/bridge-core/package.json']).version;
    expect(tagMatchesBridgeCore(`bridge-core-v${core}`, core)).toBe(true);
    expect(tagMatchesBridgeCore(`bridge-core-v${bumpVersion(core, 'patch')}`, core)).toBe(false);
    expect(tagMatchesBridgeCore(`v${core}`, core)).toBe(false);
    expect(tagMatchesBridgeCore(`${core}`, core)).toBe(false);
  });
});
