import { createServer, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createBridgeServer, type BridgeConfig } from '@panodash/bridge-core';

export const EXT_REDIRECT = `https://${'a'.repeat(32)}.chromiumapp.org/`;

/**
 * Fake WHOOP token endpoint. Refresh tokens rotate and are single-use, as
 * WHOOP's are: presenting anything but the latest one is `invalid_grant`.
 */
export function mockProvider() {
  let exchanges = 0;
  let refreshes = 0;
  let currentRefresh = '';
  const control: { failure: 'http500' | 'hang' | null; delayMs: number } = { failure: null, delayMs: 0 };
  const hung = new Set<ServerResponse>();
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (c: Buffer) => (body += c.toString()));
    req.on('end', () => {
      const params = new URLSearchParams(body);
      const grant = params.get('grant_type');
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
      if (grant === 'authorization_code') {
        exchanges += 1;
        currentRefresh = 'RT1';
        res.end(JSON.stringify({ access_token: 'AT1', refresh_token: 'RT1', expires_in: 3600 }));
      } else if (grant === 'refresh_token') {
        refreshes += 1;
        if (params.get('refresh_token') !== currentRefresh) {
          res.statusCode = 400;
          res.end(JSON.stringify({ error: 'invalid_grant' }));
          return;
        }
        const next = refreshes + 1;
        currentRefresh = `RT${next}`;
        const reply = JSON.stringify({ access_token: `AT${next}`, refresh_token: currentRefresh, expires_in: 3600 });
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
    counts: () => ({ exchanges, refreshes }),
    /** Issue a refresh token out of band, for tests that seed a session. */
    issue: (refreshToken: string) => {
      currentRefresh = refreshToken;
    },
    close: () => {
      for (const res of hung) res.destroy();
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
