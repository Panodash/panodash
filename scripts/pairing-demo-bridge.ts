/**
 * A local bridge for trying the protocol v2 pairing flow end to end, with
 * no provider account and no hosted service. Development only.
 *
 *   npm run bridge:pairing-demo
 *
 * One process plays three parts on http://localhost:8787:
 *
 * - the bridge itself (`@panodash/bridge-core`, with `pairing` set);
 * - a stand-in for a hosted operator's account page, `/demo/pair`, which
 *   shows the user code and calls `approvePairing` or `denyPairing`;
 * - a stand-in for WHOOP: a consent page, a token endpoint, and the few
 *   API routes the widget and the bridge call.
 *
 * In Panodash, set the auth bridge to http://localhost:8787, add a WHOOP
 * widget, choose "Auth bridge" as its connection method, and connect.
 *
 * The WHOOP widget always reads from https://api.prod.whoop.com, where the
 * tokens issued here mean nothing, so the tile returns to "Connect WHOOP"
 * after a successful connection. To see a value, give this script a TLS
 * certificate (DEMO_TLS_CERT, DEMO_TLS_KEY; any self-signed pair) and start
 * a throwaway Chrome profile with
 *
 *   --host-resolver-rules="MAP api.prod.whoop.com 127.0.0.1:8788"
 *   --ignore-certificate-errors
 *
 * Nothing here authenticates anyone. A real operator page must sign the
 * user in, protect its form against cross-site requests, and pass its own
 * account reference as the subject.
 */
import { readFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { createServer as createTlsServer } from 'node:https';
import {
  approvePairing,
  createBridgeHandler,
  denyPairing,
  loadProviders,
  readPairing,
} from '@panodash/bridge-core';
import { createStore } from '../apps/bridge/src/store.ts';

const PORT = Number(process.env.PORT ?? 8787);
const TLS_PORT = Number(process.env.DEMO_TLS_PORT ?? 8788);
const BASE_URL = `http://localhost:${PORT}`;
const DEMO_SUBJECT = 'demo-account-1';

const log = (message: string) => console.log(`${new Date().toISOString()} ${message}`);

const store = createStore();
const bridge = createBridgeHandler({
  baseUrl: BASE_URL,
  providers: loadProviders({
    WHOOP_CLIENT_ID: 'demo-client',
    WHOOP_CLIENT_SECRET: 'demo-secret',
    WHOOP_AUTH_URL: `${BASE_URL}/demo/whoop/authorize`,
    WHOOP_TOKEN_URL: `${BASE_URL}/demo/whoop/token`,
    WHOOP_API_URL: `${BASE_URL}/developer`,
  }),
  store,
  pairing: { verificationUrl: `${BASE_URL}/demo/pair` },
  authorizeSession: async (context) => {
    log(`[bridge] authorizeSession phase=${context.phase} subject=${context.subject ?? '(none)'}`);
    return { authorized: true };
  },
  onEvent: (event) => {
    if (event.type === 'request') {
      log(`[bridge] ${event.method} ${event.route} -> ${event.status}`);
    } else {
      const { type, ...detail } = event;
      log(`[bridge] event ${type} ${JSON.stringify(detail)}`);
    }
  },
});

function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);
}

function page(res: ServerResponse, status: number, title: string, body: string): void {
  res.writeHead(status, {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store',
    'Referrer-Policy': 'no-referrer',
  });
  res.end(`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)}</title>
<style>
  body { margin: 0; font: 16px/1.5 system-ui, sans-serif; background: #f4f4f5; color: #18181b; }
  main { max-width: 440px; margin: 12vh auto; padding: 32px; background: #fff; border-radius: 12px; box-shadow: 0 1px 3px rgb(0 0 0 / 0.12); }
  h1 { margin: 0 0 4px; font-size: 20px; }
  .who { margin: 0 0 20px; color: #52525b; font-size: 14px; }
  .code { margin: 16px 0; padding: 14px; border-radius: 8px; background: #f4f4f5; text-align: center; font: 600 28px ui-monospace, Menlo, monospace; letter-spacing: 0.08em; }
  .actions { display: flex; gap: 12px; margin-top: 20px; }
  button { padding: 10px 16px; border: 1px solid #d4d4d8; border-radius: 8px; background: #fff; font: inherit; cursor: pointer; }
  button.primary { border-color: #18181b; background: #18181b; color: #fff; }
  .demo { margin-top: 24px; color: #71717a; font-size: 12px; }
</style>
</head>
<body><main>${body}<p class="demo">Local demo page from scripts/pairing-demo-bridge.ts. Not a real service.</p></main></body>
</html>`);
}

function readForm(req: IncomingMessage): Promise<URLSearchParams> {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', (chunk: Buffer) => {
      body += chunk.toString();
      if (body.length > 10_000) req.destroy();
    });
    req.on('end', () => resolve(new URLSearchParams(body)));
    req.on('error', reject);
  });
}

async function operatorPage(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
  const heading = '<h1>Example Bridge Co.</h1><p class="who">Signed in as demo@example.com</p>';
  if (req.method === 'GET' && url.pathname === '/demo/pair') {
    const token = url.searchParams.get('token') ?? '';
    const pairing = await readPairing({ store }, token);
    if (!pairing || pairing.status === 'expired') {
      return page(res, 404, 'Link expired', `${heading}<p>This link has expired. Start again from Panodash.</p>`);
    }
    log(`[operator] pairing page opened: provider=${pairing.provider} code=${pairing.userCode} status=${pairing.status}`);
    if (pairing.status !== 'pending') {
      return page(res, 200, 'Already answered', `${heading}<p>This request was already ${pairing.status}.</p>`);
    }
    return page(
      res,
      200,
      'Connect Panodash',
      `${heading}
<p>Panodash is asking to connect <strong>${escapeHtml(pairing.provider.toUpperCase())}</strong> through this account.</p>
<p>Continue only if Panodash shows this same code:</p>
<p class="code" id="user-code">${escapeHtml(pairing.userCode)}</p>
<form method="post" class="actions">
  <input type="hidden" name="token" value="${escapeHtml(token)}">
  <button class="primary" type="submit" formaction="/demo/pair/approve">Approve connection</button>
  <button type="submit" formaction="/demo/pair/deny">Decline</button>
</form>`,
    );
  }
  if (req.method === 'POST' && (url.pathname === '/demo/pair/approve' || url.pathname === '/demo/pair/deny')) {
    const token = (await readForm(req)).get('token') ?? '';
    const approve = url.pathname.endsWith('/approve');
    const changed = approve
      ? await approvePairing({ store }, token, DEMO_SUBJECT)
      : await denyPairing({ store }, token);
    log(`[operator] ${approve ? 'approvePairing' : 'denyPairing'} -> ${changed}${approve ? ` subject=${DEMO_SUBJECT}` : ''}`);
    if (!changed) {
      return page(res, 409, 'Nothing to do', `${heading}<p>This request has expired or was already answered.</p>`);
    }
    return page(
      res,
      200,
      approve ? 'Approved' : 'Declined',
      approve
        ? `${heading}<p><strong>Approved.</strong> Go back to your Panodash tab and choose <em>Continue to WHOOP</em>.</p>`
        : `${heading}<p><strong>Declined.</strong> Nothing was connected. You can close this tab.</p>`,
    );
  }
  page(res, 404, 'Not found', `${heading}<p>Not found.</p>`);
}

/** Fake WHOOP. Refresh tokens rotate and are single-use, as WHOOP's are. */
const whoop = { issued: 0, access: '', refresh: '' };

function json(res: ServerResponse, status: number, body?: unknown): void {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
  res.end(body === undefined ? undefined : JSON.stringify(body));
}

function issueTokens(res: ServerResponse): void {
  whoop.issued += 1;
  whoop.access = `demo-access-${whoop.issued}`;
  whoop.refresh = `demo-refresh-${whoop.issued}`;
  json(res, 200, { access_token: whoop.access, refresh_token: whoop.refresh, expires_in: 3600 });
}

const scored = (score: Record<string, number>) => ({ records: [{ score_state: 'SCORED', nap: false, score }] });
const WHOOP_DATA: Record<string, unknown> = {
  '/developer/v2/recovery': scored({ recovery_score: 82, hrv_rmssd_milli: 64.2, resting_heart_rate: 52 }),
  '/developer/v2/cycle': scored({ strain: 11.4 }),
  '/developer/v2/activity/sleep': scored({ sleep_performance_percentage: 91 }),
};

async function fakeWhoop(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Headers': 'authorization, content-type',
      'Access-Control-Allow-Methods': 'GET, DELETE, OPTIONS',
    });
    res.end();
    return;
  }
  if (req.method === 'GET' && url.pathname === '/demo/whoop/authorize') {
    const redirect = url.searchParams.get('redirect_uri') ?? '';
    const state = url.searchParams.get('state') ?? '';
    if (redirect !== `${BASE_URL}/v1/auth/whoop/callback`) {
      return page(res, 400, 'Bad request', '<h1>Fake WHOOP</h1><p>Unexpected redirect_uri.</p>');
    }
    log(`[whoop] consent page shown: scope="${url.searchParams.get('scope') ?? ''}"`);
    const target = (query: string) => escapeHtml(`${redirect}?${query}&state=${encodeURIComponent(state)}`);
    return page(
      res,
      200,
      'Fake WHOOP sign-in',
      `<h1>Fake WHOOP</h1><p class="who">Stand-in for the WHOOP consent screen</p>
<p>Allow <strong>Panodash bridge (demo)</strong> to read recovery, cycles, and sleep?</p>
<div class="actions">
  <a href="${target('code=demo-code')}"><button class="primary" type="button" id="allow">Allow</button></a>
  <a href="${target('error=access_denied')}"><button type="button">Deny</button></a>
</div>`,
    );
  }
  if (req.method === 'POST' && url.pathname === '/demo/whoop/token') {
    const form = await readForm(req);
    const grant = form.get('grant_type');
    if (grant === 'authorization_code' && form.get('code') === 'demo-code') {
      log('[whoop] authorization code exchanged for tokens');
      return issueTokens(res);
    }
    if (grant === 'refresh_token' && whoop.refresh !== '' && form.get('refresh_token') === whoop.refresh) {
      log('[whoop] refresh token rotated');
      return issueTokens(res);
    }
    return json(res, 400, { error: 'invalid_grant' });
  }
  if (url.pathname.startsWith('/developer/')) {
    const authorized = whoop.access !== '' && req.headers.authorization === `Bearer ${whoop.access}`;
    if (!authorized) {
      log(`[whoop] ${req.method} ${url.pathname} -> 401`);
      return json(res, 401, {});
    }
    if (req.method === 'DELETE' && url.pathname === '/developer/v2/user/access') {
      whoop.access = '';
      whoop.refresh = '';
      log('[whoop] authorization revoked');
      return json(res, 204);
    }
    const data = req.method === 'GET' ? WHOOP_DATA[url.pathname] : undefined;
    log(`[whoop] ${req.method} ${url.pathname} -> ${data ? 200 : 404}`);
    return data ? json(res, 200, data) : json(res, 404, {});
  }
  json(res, 404, {});
}

function handle(req: IncomingMessage, res: ServerResponse): void {
  const url = new URL(req.url ?? '/', BASE_URL);
  const route = url.pathname.startsWith('/demo/pair')
    ? operatorPage(req, res, url)
    : url.pathname.startsWith('/demo/whoop/') || url.pathname.startsWith('/developer/')
      ? fakeWhoop(req, res, url)
      : undefined;
  if (!route) {
    bridge(req, res);
    return;
  }
  route.catch((err: unknown) => {
    console.error(err);
    if (!res.headersSent) res.writeHead(500);
    res.end();
  });
}

createServer(handle).listen(PORT, () => {
  log(`Pairing demo bridge on ${BASE_URL} (operator page: ${BASE_URL}/demo/pair)`);
});

const { DEMO_TLS_CERT, DEMO_TLS_KEY } = process.env;
if (DEMO_TLS_CERT && DEMO_TLS_KEY) {
  createTlsServer({ cert: readFileSync(DEMO_TLS_CERT), key: readFileSync(DEMO_TLS_KEY) }, handle).listen(
    TLS_PORT,
    () => log(`Fake WHOOP API over TLS on https://localhost:${TLS_PORT}`),
  );
}
