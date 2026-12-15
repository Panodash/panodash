import { createHmac } from 'node:crypto';
import { createServer, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createBridgeServer, type BridgeConfig } from '@panodash/bridge-core';

export const EXT_REDIRECT = `https://${'a'.repeat(32)}.chromiumapp.org/`;

/**
 * Fake WHOOP. Refresh tokens rotate and are single-use, as WHOOP's are:
 * presenting anything but the latest one is `invalid_grant`. Token calls
 * are served on any path; `/api/v2/user/profile/basic` and
 * `/api/v2/user/access` stand in for the developer API.
 */
export function mockProvider() {
  let exchanges = 0;
  let refreshes = 0;
  let profileLookups = 0;
  let revocations = 0;
  let currentRefresh = '';
  let currentAccess = '';
  const control: {
    failure: 'http500' | 'hang' | null;
    delayMs: number;
    /** Fail only the developer API, leaving the token endpoint working. */
    apiFailure: boolean;
  } = { failure: null, delayMs: 0, apiFailure: false };
  const hung = new Set<ServerResponse>();
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (c: Buffer) => (body += c.toString()));
    req.on('end', () => {
      const params = new URLSearchParams(body);
      const grant = params.get('grant_type');
      const path = new URL(req.url ?? '/', 'http://provider').pathname;
      res.setHeader('Content-Type', 'application/json');
      if (control.failure === 'hang') {
        hung.add(res);
        return;
      }
      if (control.failure === 'http500') {
        res.statusCode = 500;
        res.end(JSON.stringify({ error: 'server_error', error_description: 'upstream-secret-detail' }));
        return;
      }
      if (path.startsWith('/api/')) {
        const authorized = currentAccess !== '' && req.headers.authorization === `Bearer ${currentAccess}`;
        if (control.apiFailure) {
          res.statusCode = 500;
          res.end('{}');
        } else if (!authorized) {
          res.statusCode = 401;
          res.end('{}');
        } else if (req.method === 'GET' && path === '/api/v2/user/profile/basic') {
          profileLookups += 1;
          res.end(JSON.stringify({ user_id: 10129, email: 'someone@example.com', first_name: 'Some', last_name: 'One' }));
        } else if (req.method === 'DELETE' && path === '/api/v2/user/access') {
          revocations += 1;
          currentAccess = '';
          currentRefresh = '';
          res.statusCode = 204;
          res.end();
        } else {
          res.statusCode = 404;
          res.end('{}');
        }
        return;
      }
      if (grant === 'authorization_code') {
        exchanges += 1;
        currentRefresh = 'RT1';
        currentAccess = 'AT1';
        res.end(JSON.stringify({ access_token: 'AT1', refresh_token: 'RT1', expires_in: 3600 }));
      } else if (grant === 'refresh_token') {
        refreshes += 1;
        if (currentRefresh === '' || params.get('refresh_token') !== currentRefresh) {
          res.statusCode = 400;
          res.end(JSON.stringify({ error: 'invalid_grant' }));
          return;
        }
        const next = refreshes + 1;
        currentRefresh = `RT${next}`;
        currentAccess = `AT${next}`;
        const reply = JSON.stringify({ access_token: currentAccess, refresh_token: currentRefresh, expires_in: 3600 });
        if (control.delayMs > 0) setTimeout(() => res.end(reply), control.delayMs);
        else res.end(reply);
      } else {
        res.statusCode = 400;
        res.end(JSON.stringify({ error: 'bad grant' }));
      }
    });
  });
  return {
    server,
    control,
    counts: () => ({ exchanges, refreshes, profileLookups, revocations }),
    /** Issue tokens out of band, for tests that seed a session. */
    issue: (refreshToken: string, accessToken = '') => {
      currentRefresh = refreshToken;
      currentAccess = accessToken;
    },
    close: () => {
      for (const res of hung) res.destroy();
      server.closeAllConnections();
      server.close();
    },
  };
}

/**
 * Fake Withings: every reply is HTTP 200 with a `{status, body}` envelope,
 * and revocation is a signed call that needs a fresh single-use nonce.
 * Serves `/token` (the `v2/oauth2` endpoint) and `/signature`.
 */
export function mockWithings(clientId: string, clientSecret: string, userId = 363) {
  let refreshes = 0;
  let currentRefresh = '';
  const nonces = new Set<string>();
  const revoked: string[] = [];
  const control = { revokeStatus: 0 };
  const sign = (action: string, last: string) =>
    createHmac('sha256', clientSecret).update(`${action},${clientId},${last}`).digest('hex');
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (c: Buffer) => (body += c.toString()));
    req.on('end', () => {
      const params = new URLSearchParams(body);
      const path = new URL(req.url ?? '/', 'http://provider').pathname;
      const action = params.get('action');
      const reply = (status: number, payload: Record<string, unknown> = {}, error?: string) => {
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ status, body: payload, ...(error ? { error } : {}) }));
      };
      const tokens = () => {
        currentRefresh = `WRT${refreshes + 1}`;
        return {
          userid: userId,
          access_token: `WAT${refreshes + 1}`,
          refresh_token: currentRefresh,
          expires_in: 10800,
        };
      };
      if (path === '/signature' && action === 'getnonce') {
        const timestamp = params.get('timestamp') ?? '';
        if (params.get('client_id') !== clientId || params.get('signature') !== sign('getnonce', timestamp)) {
          return reply(294, {}, 'Invalid signature');
        }
        const nonce = `nonce-${nonces.size + 1}-${timestamp}`;
        nonces.add(nonce);
        return reply(0, { nonce });
      }
      if (path !== '/token') return reply(503, {}, 'Invalid Params');
      if (action === 'revoke') {
        const nonce = params.get('nonce') ?? '';
        if (!nonces.delete(nonce) || params.get('signature') !== sign('revoke', nonce)) {
          return reply(294, {}, 'Invalid signature');
        }
        if (control.revokeStatus !== 0) return reply(control.revokeStatus, {}, 'Revoke failed');
        revoked.push(params.get('userid') ?? '');
        currentRefresh = '';
        return reply(0);
      }
      if (action !== 'requesttoken' || params.get('client_secret') !== clientSecret) {
        return reply(503, {}, 'Invalid Params');
      }
      if (params.get('grant_type') === 'authorization_code') return reply(0, tokens());
      if (params.get('grant_type') === 'refresh_token') {
        if (currentRefresh === '' || params.get('refresh_token') !== currentRefresh) {
          return reply(401, {}, 'invalid_token: The access token provided is invalid');
        }
        refreshes += 1;
        return reply(0, tokens());
      }
      return reply(503, {}, 'Invalid Params');
    });
  });
  return {
    server,
    control,
    counts: () => ({ refreshes }),
    revoked,
    issue: (refreshToken: string) => {
      currentRefresh = refreshToken;
    },
    close: () => {
      server.closeAllConnections();
      server.close();
    },
  };
}

export function listen(server: Server): Promise<string> {
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as AddressInfo;
      resolve(`http://127.0.0.1:${port}`);
    });
  });
}

/** Start a bridge whose baseUrl matches the port it listens on. */
export async function startBridge(
  build: (baseUrl: string) => BridgeConfig,
): Promise<{ url: string; server: Server; close: () => Promise<void> }> {
  // Bind once to discover a free port, close fully, then start the real
  // bridge on that port so baseUrl matches what it listens on.
  const probe = createServer();
  const probeUrl = await listen(probe);
  const port = Number(new URL(probeUrl).port);
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  const url = `http://127.0.0.1:${port}`;
  const server = createBridgeServer(build(url));
  await new Promise<void>((resolve) => {
    server.listen(port, '127.0.0.1', () => resolve());
  });
  return {
    url,
    server,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

export function postJson(url: string, body: unknown, headers: Record<string, string> = {}): Promise<Response> {
  return fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
}

export function deleteJson(url: string, body: unknown): Promise<Response> {
  return fetch(url, {
    method: 'DELETE',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}
