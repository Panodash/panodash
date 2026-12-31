import { afterEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import tls from 'node:tls';
import { applyTlsGroups, DEFAULT_TLS_GROUPS, resolveTlsGroups } from '@panodash/bridge-core';
import { createApp } from '../apps/bridge/src/app.ts';
import { ConfigError, loadConfig } from '../apps/bridge/src/config.ts';

const RUNTIME_DEFAULT = tls.DEFAULT_ECDH_CURVE;

afterEach(() => {
  tls.DEFAULT_ECDH_CURVE = RUNTIME_DEFAULT;
});

describe('resolveTlsGroups', () => {
  it('defaults to the hybrid group and curves of 384 bits or more', () => {
    expect(DEFAULT_TLS_GROUPS).toBe('X25519MLKEM768:secp384r1:secp521r1');
    expect(resolveTlsGroups(undefined)).toEqual({ groups: DEFAULT_TLS_GROUPS, warnings: [] });
    expect(resolveTlsGroups('  ')).toEqual({ groups: DEFAULT_TLS_GROUPS, warnings: [] });
  });

  it('falls back to the classical curves on a runtime without ML-KEM', () => {
    const policy = resolveTlsGroups(undefined, { isSupported: (groups) => !/mlkem/i.test(groups) });
    expect(policy.groups).toBe('secp384r1:secp521r1');
    expect(policy.warnings).toHaveLength(1);
    expect(policy.warnings[0]).toMatch(/does not support X25519MLKEM768/);
  });

  it('keeps the runtime default for "system"', () => {
    expect(resolveTlsGroups('system')).toEqual({ groups: 'system', warnings: [] });
    expect(resolveTlsGroups(' System ')).toEqual({ groups: 'system', warnings: [] });
  });

  it('accepts a colon-separated list of groups the runtime supports', () => {
    expect(resolveTlsGroups(' secp384r1 : P-521 ')).toEqual({ groups: 'secp384r1:P-521', warnings: [] });
    expect(resolveTlsGroups('X25519MLKEM768:SecP256r1MLKEM768').warnings).toEqual([]);
  });

  it('rejects unknown groups and anything that is not a plain list of names', () => {
    expect(() => resolveTlsGroups('nope')).toThrow(/"nope" is not supported/);
    expect(() => resolveTlsGroups('secp384r1:nope')).toThrow(/"nope" is not supported/);
    for (const bad of [
      'secp384r1::secp521r1',
      'secp384r1,secp521r1',
      '?nope:secp384r1',
      '-secp384r1',
      'X25519MLKEM768/secp384r1',
      'DEFAULT',
      'auto',
    ]) {
      expect(() => resolveTlsGroups(bad), bad).toThrow(/is not a TLS group name/);
    }
  });

  it('warns about curves under 384 bits that are offered without ML-KEM', () => {
    const policy = resolveTlsGroups('X25519MLKEM768:X25519:prime256v1:secp384r1');
    expect(policy.groups).toBe('X25519MLKEM768:X25519:prime256v1:secp384r1');
    expect(policy.warnings).toHaveLength(1);
    expect(policy.warnings[0]).toMatch(/^X25519, prime256v1 are elliptic curves under 384 bits/);
    expect(resolveTlsGroups('P-256').warnings[0]).toMatch(/^P-256 is an elliptic curve under 384 bits/);
  });

  it('leaves the process default alone until the policy is applied', () => {
    const { groups } = resolveTlsGroups(undefined);
    expect(tls.DEFAULT_ECDH_CURVE).toBe(RUNTIME_DEFAULT);

    applyTlsGroups('system');
    expect(tls.DEFAULT_ECDH_CURVE).toBe(RUNTIME_DEFAULT);

    applyTlsGroups(groups);
    expect(tls.DEFAULT_ECDH_CURVE).toBe(DEFAULT_TLS_GROUPS);
  });
});

describe('BRIDGE_TLS_GROUPS', () => {
  const base = { WHOOP_CLIENT_ID: 'cid', WHOOP_CLIENT_SECRET: 'sec' };

  it('is read into the bridge configuration', () => {
    expect(loadConfig(base).tlsGroups).toBe(DEFAULT_TLS_GROUPS);
    expect(loadConfig({ ...base, BRIDGE_TLS_GROUPS: '' }).tlsGroups).toBe(DEFAULT_TLS_GROUPS);
    expect(loadConfig({ ...base, BRIDGE_TLS_GROUPS: 'system' }).tlsGroups).toBe('system');
    expect(loadConfig({ ...base, BRIDGE_TLS_GROUPS: 'secp384r1' })).toMatchObject({
      tlsGroups: 'secp384r1',
      warnings: [],
    });
  });

  it('refuses an invalid list', () => {
    expect(() => loadConfig({ ...base, BRIDGE_TLS_GROUPS: 'nope' })).toThrow(ConfigError);
    expect(() => loadConfig({ ...base, BRIDGE_TLS_GROUPS: 'nope' })).toThrow(/BRIDGE_TLS_GROUPS is invalid/);
  });

  it('warns when the list brings back a curve under 384 bits', () => {
    const { tlsGroups, warnings } = loadConfig({ ...base, BRIDGE_TLS_GROUPS: `${DEFAULT_TLS_GROUPS}:X25519` });
    expect(tlsGroups).toBe(`${DEFAULT_TLS_GROUPS}:X25519`);
    expect(warnings).toEqual([expect.stringMatching(/^BRIDGE_TLS_GROUPS: X25519 is an elliptic curve under 384 bits/)]);
  });

  it('is not applied by building the app', () => {
    const app = createApp({ ...base, BRIDGE_TLS_GROUPS: 'secp384r1' });
    expect(app.config.tlsGroups).toBe('secp384r1');
    expect(tls.DEFAULT_ECDH_CURVE).toBe(RUNTIME_DEFAULT);
  });
});

/** A throwaway P-384 certificate for `localhost`, or nothing without the `openssl` CLI. */
function selfSignedCertificate(): { key: string; cert: string } | undefined {
  const dir = mkdtempSync(join(tmpdir(), 'panodash-tls-'));
  const keyFile = join(dir, 'key.pem');
  const certFile = join(dir, 'cert.pem');
  try {
    execFileSync(
      'openssl',
      [
        'req', '-x509', '-nodes', '-days', '1',
        '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:secp384r1',
        '-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost',
        '-keyout', keyFile, '-out', certFile,
      ],
      { stdio: 'ignore' },
    );
    return { key: readFileSync(keyFile, 'utf8'), cert: readFileSync(certFile, 'utf8') };
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw err;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const certificate = selfSignedCertificate();

describe.skipIf(!certificate)('outbound TLS under the policy', () => {
  const { key, cert } = certificate ?? { key: '', cert: '' };
  const servers: tls.Server[] = [];

  afterEach(async () => {
    await Promise.all(servers.splice(0).map((server) => new Promise((done) => server.close(done))));
  });

  /** `groups` is always explicit: a server without it would inherit the applied policy. */
  async function serve(groups: string): Promise<number> {
    const server = tls.createServer({ key, cert, ecdhCurve: groups }, (socket) => {
      socket.on('error', () => {});
      socket.end();
    });
    servers.push(server);
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    return (server.address() as AddressInfo).port;
  }

  /** Resolves with the negotiated group; Node 22 cannot name a hybrid group. */
  function handshake(port: number): Promise<string | undefined> {
    return new Promise((done, fail) => {
      const socket = tls.connect({ port, host: '127.0.0.1', servername: 'localhost', ca: cert }, () => {
        const info = socket.getEphemeralKeyInfo() as { name?: string } | null;
        socket.destroy();
        done(info?.name);
      });
      socket.on('error', fail);
    });
  }

  async function fetchFailure(port: number): Promise<string | undefined> {
    const err = await fetch(`https://localhost:${port}/`).then(
      () => undefined,
      (reason: unknown) => reason,
    );
    return ((err as Error | undefined)?.cause as NodeJS.ErrnoException | undefined)?.code;
  }

  it('refuses a server that only supports X25519', async () => {
    const port = await serve('X25519');
    await expect(handshake(port)).resolves.toBe('X25519');

    applyTlsGroups(resolveTlsGroups(undefined).groups);
    await expect(handshake(port)).rejects.toMatchObject({ code: expect.stringMatching(/HANDSHAKE_FAILURE/) });
  });

  it('connects to a server that only supports P-384', async () => {
    const port = await serve('secp384r1');
    applyTlsGroups(resolveTlsGroups(undefined).groups);
    await expect(handshake(port)).resolves.toBe('secp384r1');
  });

  it('negotiates X25519MLKEM768 with a server on its default groups', async () => {
    const port = await serve('auto');
    applyTlsGroups(resolveTlsGroups(undefined).groups);
    // The two curves on the list are always reported by name, so a group
    // without a name is the hybrid one.
    expect((await handshake(port)) ?? 'X25519MLKEM768').toBe('X25519MLKEM768');
  });

  it('governs the global fetch that provider calls use', async () => {
    const port = await serve('X25519');
    // The certificate is not trusted by fetch, so reaching certificate
    // verification shows that the key exchange itself succeeded.
    expect(await fetchFailure(port)).toBe('DEPTH_ZERO_SELF_SIGNED_CERT');

    applyTlsGroups(resolveTlsGroups(undefined).groups);
    expect(await fetchFailure(port)).toMatch(/HANDSHAKE_FAILURE/);
    expect(await fetchFailure(await serve('secp384r1'))).toBe('DEPTH_ZERO_SELF_SIGNED_CERT');
  });
});
