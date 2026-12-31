import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createServer, type Server } from 'node:http';
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_TLS_GROUPS, type SessionRecord } from '@panodash/bridge-core';
import { assertStoreConformance, storeConformanceChecks } from '@panodash/bridge-core/testing';
import { closeGracefully, createApp } from '../apps/bridge/src/app.ts';
import { ConfigError, loadConfig } from '../apps/bridge/src/config.ts';
import { createStore, StoreCorruptError } from '../apps/bridge/src/store.ts';
import { listen } from './helpers/bridge.ts';

const record: SessionRecord = {
  provider: 'whoop',
  refreshToken: 'RT1',
  accessToken: 'AT1',
  accessExpiresAt: 2_000_000_000_000,
  createdAt: 1_700_000_000_000,
  lastUsedAt: 1_700_000_000_000,
};

describe('JSON session store', () => {
  let dir = '';
  let file = '';

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'panodash-store-'));
    file = join(dir, 'data', 'sessions.json');
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('creates the file on first run so an unwritable location fails at startup', () => {
    createStore(file);
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ sessions: {}, pending: {}, pairings: {} });

    writeFileSync(join(dir, 'not-a-directory'), 'x');
    expect(() => createStore(join(dir, 'not-a-directory', 'sessions.json'))).toThrow();
  });

  it('persists across restarts, privately, and leaves no temporary files', async () => {
    const store = createStore(file);
    await store.putSession('s1', record);
    await store.putPending('state1', {
      session: 's2',
      provider: 'whoop',
      extensionRedirect: 'http://localhost/',
      createdAt: Date.now(),
      expiresAt: Date.now() + 60_000,
    });
    await store.touchSession!('s1', 1_800_000_000_000);

    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(readdirSync(join(dir, 'data'))).toEqual(['sessions.json']);

    const reopened = createStore(file);
    expect(await reopened.getSession('s1')).toEqual({ ...record, lastUsedAt: 1_800_000_000_000 });
    expect((await reopened.takePending('state1'))?.session).toBe('s2');
    expect(await reopened.takePending('state1')).toBeUndefined();
  });

  it.each([
    ['truncated JSON', '{"sessions":{"s1":{"provider":"whoop","refre'],
    ['an empty file', ''],
    ['a non-object root', '[]'],
    ['a malformed table', '{"sessions":[]}'],
    ['a malformed session record', '{"sessions":{"s1":{"provider":"whoop"}}}'],
    ['a malformed pairing record', '{"pairings":{"p1":{"provider":"whoop"}}}'],
  ])('refuses to start on %s and leaves the file untouched', (_label, contents) => {
    createStore(file);
    writeFileSync(file, contents);
    expect(() => createStore(file)).toThrow(StoreCorruptError);
    expect(readFileSync(file, 'utf8')).toBe(contents);
  });

  it('opens a store written before pairing and expiry timestamps existed', async () => {
    createStore(file);
    const createdAt = Date.now();
    writeFileSync(
      file,
      JSON.stringify({
        sessions: { s1: record },
        pending: { state1: { session: 's2', provider: 'whoop', extensionRedirect: 'http://localhost/', createdAt } },
      }),
    );
    const store = createStore(file);
    expect(await store.getSession('s1')).toEqual(record);
    expect(await store.getPairing('anything')).toBeUndefined();
    // The ten minutes such a record was always given.
    expect((await store.takePending('state1'))?.expiresAt).toBe(createdAt + 10 * 60 * 1000);
  });

  it('does not echo store contents in the corruption error', () => {
    createStore(file);
    writeFileSync(file, '{"sessions":{"s1":{"provider":"whoop","refreshToken":"RT-SECRET"');
    try {
      createStore(file);
      expect.unreachable();
    } catch (err) {
      expect((err as Error).message).not.toContain('RT-SECRET');
    }
  });

  it('never resolves a session id to an inherited property', async () => {
    const store = createStore();
    expect(await store.getSession('constructor')).toBeUndefined();
    expect(await store.getSession('__proto__')).toBeUndefined();
    expect(await store.takePending('toString')).toBeUndefined();
  });
});

describe('store conformance: the reference JSON store', () => {
  let dir = '';
  let files = 0;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'panodash-conformance-'));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  describe('in memory', () => {
    it.each(storeConformanceChecks)('$name', (check) => check.run(() => createStore()));
  });

  describe('file backed', () => {
    it.each(storeConformanceChecks)('$name', (check) =>
      check.run(() => createStore(join(dir, `sessions-${(files += 1)}.json`))),
    );
  });

  it('names the failing check when a store breaks the contract', async () => {
    const broken = () => ({
      ...createStore(),
      // Hands the lease to everyone, as a non-atomic read-then-write would.
      acquireRefreshLease: async () => true,
    });
    await expect(assertStoreConformance(broken)).rejects.toThrow(
      'Store conformance failed: grants the refresh lease to exactly one of several concurrent claimants',
    );
    await expect(assertStoreConformance(() => createStore())).resolves.toBeUndefined();
  });
});

describe('reference bridge configuration', () => {
  const base = { WHOOP_CLIENT_ID: 'cid', WHOOP_CLIENT_SECRET: 'sec' };

  it('applies local development defaults', () => {
    expect(loadConfig(base)).toEqual({
      port: 8787,
      baseUrl: 'http://localhost:8787',
      storeFile: undefined,
      trustProxy: undefined,
      allowedExtensionRedirects: undefined,
      tlsGroups: DEFAULT_TLS_GROUPS,
      warnings: [],
    });
  });

  it('requires https for any public origin', () => {
    expect(loadConfig({ ...base, BRIDGE_BASE_URL: 'https://bridge.example.com/' }).baseUrl).toBe(
      'https://bridge.example.com',
    );
    expect(() => loadConfig({ ...base, BRIDGE_BASE_URL: 'http://bridge.example.com' })).toThrow(ConfigError);
    expect(() => loadConfig({ ...base, BRIDGE_BASE_URL: 'bridge.example.com' })).toThrow(ConfigError);
    expect(() => loadConfig({ ...base, BRIDGE_BASE_URL: 'https://bridge.example.com/?x=1' })).toThrow(ConfigError);
  });

  it('rejects half-configured providers, bad ports, and no providers at all', () => {
    expect(() => loadConfig({ WHOOP_CLIENT_ID: 'cid' })).toThrow(/WHOOP_CLIENT_SECRET/);
    expect(() => loadConfig({ ...base, WITHINGS_CLIENT_SECRET: 'sec' })).toThrow(/WITHINGS_CLIENT_ID/);
    expect(() => loadConfig({ ...base, PORT: 'eighty' })).toThrow(ConfigError);
    expect(() => loadConfig({})).toThrow(/No providers configured/);
  });

  it('reads the trusted proxy setting as a count or a header', () => {
    expect(loadConfig({ ...base, BRIDGE_TRUST_PROXY: '3' }).trustProxy).toBe(3);
    expect(loadConfig({ ...base, BRIDGE_TRUST_PROXY: 'true' }).trustProxy).toBe(1);
    expect(loadConfig({ ...base, BRIDGE_TRUST_PROXY: 'CF-Connecting-IP' }).trustProxy).toEqual({
      header: 'cf-connecting-ip',
    });
    expect(loadConfig({ ...base, BRIDGE_TRUST_PROXY: '0' }).trustProxy).toBeUndefined();
    expect(() => loadConfig({ ...base, BRIDGE_TRUST_PROXY: '1, 2' })).toThrow(ConfigError);
  });

  it('warns about production settings that silently degrade the service', () => {
    const { warnings } = loadConfig({ ...base, BRIDGE_BASE_URL: 'https://bridge.example.com' });
    expect(warnings).toHaveLength(3);
    expect(warnings[0]).toMatch(/BRIDGE_STORE_FILE/);
    expect(warnings[1]).toMatch(/BRIDGE_TRUST_PROXY/);
    expect(warnings[2]).toMatch(/BRIDGE_ALLOWED_EXTENSION_REDIRECTS/);
  });

  it('reads the extension allowlist as ids or origins', () => {
    const id = 'abcdefghijklmnop'.repeat(2);
    expect(
      loadConfig({
        ...base,
        BRIDGE_ALLOWED_EXTENSION_REDIRECTS: `${id}, https://${'b'.repeat(32)}.chromiumapp.org/ ,http://localhost:5173`,
      }).allowedExtensionRedirects,
    ).toEqual([
      `https://${id}.chromiumapp.org`,
      `https://${'b'.repeat(32)}.chromiumapp.org`,
      'http://localhost:5173',
    ]);
    expect(loadConfig({ ...base, BRIDGE_ALLOWED_EXTENSION_REDIRECTS: ' , ' }).allowedExtensionRedirects).toBeUndefined();
    for (const bad of ['not-an-id', 'https://example.com/path', 'http://example.com', `https://${id}.chromiumapp.org/cb`]) {
      expect(() => loadConfig({ ...base, BRIDGE_ALLOWED_EXTENSION_REDIRECTS: bad })).toThrow(ConfigError);
    }
  });

  it('refuses to build the app on a corrupt store', () => {
    const dir = mkdtempSync(join(tmpdir(), 'panodash-app-'));
    try {
      const file = join(dir, 'sessions.json');
      writeFileSync(file, 'not json');
      expect(() => createApp({ ...base, BRIDGE_STORE_FILE: file })).toThrow(StoreCorruptError);
      expect(readFileSync(file, 'utf8')).toBe('not json');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('graceful shutdown', () => {
  function slowServer(delayMs: number): Server {
    return createServer((_req, res) => {
      setTimeout(() => res.end('done'), delayMs);
    });
  }

  it('lets an in-flight request finish before closing', async () => {
    const server = slowServer(100);
    const url = await listen(server);
    const inFlight = fetch(url).then((res) => res.text());
    await new Promise((resolve) => setTimeout(resolve, 20));
    const outcome = await closeGracefully(server, 2_000);
    expect(outcome).toBe('drained');
    expect(await inFlight).toBe('done');
    await expect(fetch(url)).rejects.toThrow();
  });

  it('drops connections that outlive the grace period', async () => {
    const server = slowServer(60_000);
    const url = await listen(server);
    const inFlight = fetch(url).then(
      () => 'answered',
      () => 'dropped',
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(await closeGracefully(server, 50)).toBe('forced');
    expect(await inFlight).toBe('dropped');
  });
});
