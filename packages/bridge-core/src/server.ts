/**
 * Panodash auth bridge core — protocol and OAuth request handling for a
 * self-hosted or managed service that holds OAuth
 * client secrets and refresh tokens for `confidential` providers, so
 * extension users can connect without registering their own developer
 * apps. See docs/architecture.md ("The bridge") for the design and trust
 * statement, and apps/bridge/README.md for the reference operator.
 *
 * The bridge proxies TOKENS, never data: the extension fetches metrics
 * directly from providers with the short-lived access tokens it gets here.
 *
 * The caller supplies providers, durable storage, and any hosted-service
 * authorization policy.
 */
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { randomBytes } from 'node:crypto';
import type { SessionRecord, Store } from './store.js';
import { ProviderError, type BridgeProvider } from './providers.js';

export type BridgeRoute = 'start' | 'callback' | 'token' | 'session' | 'other';

/** How to find the client address when the bridge runs behind reverse
 * proxies. A number is the count of trusted proxies in front of the bridge:
 * the client is that entry counted from the right of `X-Forwarded-For`
 * (entries further left are client-supplied and spoofable). `{ header }`
 * names a single-valued header that a trusted edge always overwrites. */
export type TrustProxy = number | { header: string };

export interface BridgeConfig {
  /** Public base URL of this bridge (used to build provider redirect URIs). */
  baseUrl: string;
  providers: Map<string, BridgeProvider>;
  store: Store;
  /** Requests per client address per minute. `Infinity` disables the limiter
   * for operators that rate limit at the edge. */
  rateLimitPerMinute?: number;
  /** Unset means the socket address is the client, which is only right when
   * nothing proxies the bridge. */
  trustProxy?: TrustProxy;
  /** Receives every failure the bridge hides from clients. Defaults to a
   * one-line `console.error` of the error name and message. */
  onError?: (error: unknown, info: { route: BridgeRoute }) => void;
  /** Optional hosted-operator policy seam. The reference bridge allows all
   * sessions; hosted deployments can require activation without changing
   * the extension or bridge protocol. */
  authorizeSession?: SessionAuthorizer;
}

export interface SessionAuthorizationContext {
  phase: 'start' | 'token';
  provider: string;
  session: string;
  request: IncomingMessage;
}

export type SessionAuthorizationDecision =
  | { authorized: true }
  | { authorized: false; activationUrl: string; error?: string };

export type SessionAuthorizer = (
  context: SessionAuthorizationContext,
) => Promise<SessionAuthorizationDecision>;

const PENDING_TTL_MS = 10 * 60 * 1000;
const ACCESS_SLACK_MS = 60 * 1000;
const BODY_LIMIT = 10 * 1024;
const RATE_WINDOW_MS = 60 * 1000;
const PROVIDER_RETRY_AFTER_SECONDS = 30;
/** `lastUsedAt` is operator bookkeeping; persisting it on every cached read
 * would turn each new tab into a store write. */
const LAST_USED_WRITE_INTERVAL_MS = 5 * 60 * 1000;

/** A failure whose message is written for the client and safe to return. */
class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

type TokenResult =
  | { ok: true; accessToken: string; expiresAt: number; provider: string }
  | {
      ok: false;
      status: number;
      error: string;
      code?: 'activation_required' | 'provider_unavailable';
      activationUrl?: string;
      retryAfterSeconds?: number;
    };

function id(bytes: number): string {
  return randomBytes(bytes).toString('base64url');
}

/** Only Chrome extension auth windows (and localhost during development)
 *  may be redirect targets — anything else would make us an open redirector. */
export function isAllowedExtensionRedirect(url: string): boolean {
  return (
    /^https:\/\/[a-p]{32}\.chromiumapp\.org\/([\w\-./?=&%]*)?$/.test(url) ||
    /^http:\/\/localhost(:\d{1,5})?\/([\w\-./?=&%]*)?$/.test(url)
  );
}

function sendJson(
  res: ServerResponse,
  status: number,
  body: unknown,
  headers: Record<string, string> = {},
): void {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Cache-Control': 'no-store',
    ...headers,
  });
  res.end(text);
}

function normalizeActivationUrl(raw: string): string {
  const url = new URL(raw);
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && url.hostname === 'localhost')) {
    throw new Error('authorizeSession activationUrl must use https (or localhost for development)');
  }
  return url.toString();
}

function readBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    let size = 0;
    let tooLarge = false;
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => {
      if (tooLarge) return;
      size += chunk.length;
      if (size > BODY_LIMIT) {
        // Keep draining so the 413 can still be written to the socket.
        tooLarge = true;
        chunks.length = 0;
        reject(new HttpError(413, 'Request body is too large'));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (tooLarge) return;
      if (chunks.length === 0) return resolve({});
      let parsed: unknown;
      try {
        parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      } catch {
        return reject(new HttpError(400, 'Request body must be JSON'));
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return reject(new HttpError(400, 'Request body must be a JSON object'));
      }
      resolve(parsed as Record<string, unknown>);
    });
    req.on('error', reject);
  });
}

/** Exported for operators who put their own limiter in front of the bridge
 * and need the same answer the built-in one uses. */
export function clientAddress(req: IncomingMessage, trustProxy?: TrustProxy): string {
  const socketAddress = req.socket.remoteAddress ?? 'unknown';
  if (!trustProxy) return socketAddress;
  if (typeof trustProxy === 'object') {
    const value = req.headers[trustProxy.header.toLowerCase()];
    const first = Array.isArray(value) ? value[0] : value;
    return first?.trim() || socketAddress;
  }
  const forwarded = req.headers['x-forwarded-for'];
  const entries = (Array.isArray(forwarded) ? forwarded.join(',') : (forwarded ?? ''))
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean);
  if (entries.length === 0) return socketAddress;
  return entries[Math.max(0, entries.length - trustProxy)];
}

/** Fixed-window limiter. Returns 0 when allowed, otherwise the number of
 * seconds until the caller's window resets. */
function createRateLimiter(limit: number): (key: string) => number {
  const hits = new Map<string, { count: number; resetAt: number }>();
  let nextSweepAt = 0;
  return (key) => {
    const now = Date.now();
    if (now >= nextSweepAt) {
      for (const [seen, entry] of hits) {
        if (now > entry.resetAt) hits.delete(seen);
      }
      nextSweepAt = now + RATE_WINDOW_MS;
    }
    const entry = hits.get(key);
    if (!entry || now > entry.resetAt) {
      hits.set(key, { count: 1, resetAt: now + RATE_WINDOW_MS });
      return 0;
    }
    entry.count += 1;
    return entry.count > limit ? Math.max(1, Math.ceil((entry.resetAt - now) / 1000)) : 0;
  };
}

function describeError(error: unknown): string {
  return error instanceof Error ? `${error.name}: ${error.message}` : 'a non-Error value was thrown';
}

function extensionRedirect(target: string, params: Record<string, string>): string {
  const url = new URL(target);
  for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
  return url.toString();
}

export function createBridgeServer(config: BridgeConfig) {
  const { store, providers } = config;
  const baseUrl = config.baseUrl.replace(/\/+$/, '');
  const rateLimitRetryAfter = createRateLimiter(config.rateLimitPerMinute ?? 60);
  const reportError =
    config.onError ??
    ((error: unknown, info: { route: BridgeRoute }) => {
      console.error(`[bridge] ${info.route}: ${describeError(error)}`);
    });
  /** One provider refresh per session at a time: a burst of tabs waking on
   * an expired token must not spend a rotating refresh token twice. */
  const refreshing = new Map<string, Promise<TokenResult>>();

  async function authorize(
    context: SessionAuthorizationContext,
  ): Promise<{ authorized: true } | { authorized: false; activationUrl: string; error: string }> {
    if (!config.authorizeSession) return { authorized: true };
    const decision = await config.authorizeSession(context);
    if (decision.authorized) return decision;
    return {
      authorized: false,
      activationUrl: normalizeActivationUrl(decision.activationUrl),
      error: decision.error ?? 'This bridge requires activation',
    };
  }

  function sendAuthorizationRequired(
    res: ServerResponse,
    decision: { authorized: false; activationUrl: string; error: string },
  ): void {
    sendJson(res, 402, {
      error: decision.error,
      code: 'activation_required',
      activationUrl: decision.activationUrl,
    });
  }

  function cachedAccess(session: SessionRecord): TokenResult | null {
    if (
      session.accessToken &&
      session.accessExpiresAt &&
      Date.now() < session.accessExpiresAt - ACCESS_SLACK_MS
    ) {
      return {
        ok: true,
        accessToken: session.accessToken,
        expiresAt: session.accessExpiresAt,
        provider: session.provider,
      };
    }
    return null;
  }

  async function touch(sessionId: string, session: SessionRecord): Promise<void> {
    const now = Date.now();
    if (now - session.lastUsedAt < LAST_USED_WRITE_INTERVAL_MS) return;
    try {
      if (store.touchSession) {
        await store.touchSession(sessionId, now);
        return;
      }
      // Re-read so a refresh that finished since our read is not overwritten
      // with the stale copy, and stay out of the way of one still running.
      const latest = await store.getSession(sessionId);
      if (latest && !refreshing.has(sessionId)) {
        await store.putSession(sessionId, { ...latest, lastUsedAt: now });
      }
    } catch (err) {
      reportError(err, { route: 'token' });
    }
  }

  async function refresh(sessionId: string): Promise<TokenResult> {
    // Read again inside the flight: the request that triggered it may have
    // seen the session before an earlier flight stored the rotated tokens.
    const session = await store.getSession(sessionId);
    if (!session) return { ok: false, status: 404, error: 'Unknown session' };
    const cached = cachedAccess(session);
    if (cached) return cached;
    const provider = providers.get(session.provider);
    if (!provider) return { ok: false, status: 410, error: 'Provider no longer configured' };

    let tokens;
    try {
      tokens = await provider.refresh({ refreshToken: session.refreshToken });
    } catch (err) {
      if (err instanceof ProviderError && err.kind === 'invalid_grant') {
        // The grant is dead; make the client reconnect.
        await store.deleteSession(sessionId);
        return { ok: false, status: 401, error: 'Provider rejected the refresh — reconnect' };
      }
      reportError(err, { route: 'token' });
      return {
        ok: false,
        status: 503,
        error: 'The provider is temporarily unavailable — try again shortly',
        code: 'provider_unavailable',
        retryAfterSeconds: PROVIDER_RETRY_AFTER_SECONDS,
      };
    }
    const now = Date.now();
    const expiresAt = now + tokens.expiresInSeconds * 1000;
    await store.putSession(sessionId, {
      ...session,
      refreshToken: tokens.refreshToken ?? session.refreshToken,
      accessToken: tokens.accessToken,
      accessExpiresAt: expiresAt,
      lastUsedAt: now,
    });
    return { ok: true, accessToken: tokens.accessToken, expiresAt, provider: session.provider };
  }

  function refreshOnce(sessionId: string): Promise<TokenResult> {
    let flight = refreshing.get(sessionId);
    if (!flight) {
      flight = refresh(sessionId).finally(() => refreshing.delete(sessionId));
      refreshing.set(sessionId, flight);
    }
    return flight;
  }

  async function freshAccessToken(sessionId: string, req: IncomingMessage): Promise<TokenResult> {
    const session = await store.getSession(sessionId);
    if (!session) return { ok: false, status: 404, error: 'Unknown session' };
    if (!providers.has(session.provider)) {
      return { ok: false, status: 410, error: 'Provider no longer configured' };
    }
    const authorization = await authorize({
      phase: 'token',
      provider: session.provider,
      session: sessionId,
      request: req,
    });
    if (!authorization.authorized) {
      return {
        ok: false,
        status: 402,
        error: authorization.error,
        code: 'activation_required',
        activationUrl: authorization.activationUrl,
      };
    }

    const cached = cachedAccess(session);
    if (cached) {
      await touch(sessionId, session);
      return cached;
    }
    return refreshOnce(sessionId);
  }

  async function handle(
    req: IncomingMessage,
    res: ServerResponse,
    setRoute: (route: BridgeRoute) => void,
  ): Promise<void> {
    // The extension calls from a chrome-extension:// origin; no cookies or
    // credentials are involved, so a permissive CORS policy is safe here.
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    const url = new URL(req.url ?? '/', baseUrl);
    const path = url.pathname.replace(/\/+$/, '') || '/';

    // Liveness must keep answering while a client is being throttled.
    if (req.method === 'GET' && path === '/healthz') {
      return sendJson(res, 200, { ok: true });
    }

    const retryAfter = rateLimitRetryAfter(clientAddress(req, config.trustProxy));
    if (retryAfter > 0) {
      return sendJson(res, 429, { error: 'Rate limited — slow down' }, { 'Retry-After': String(retryAfter) });
    }

    if (req.method === 'GET' && path === '/v1/providers') {
      return sendJson(res, 200, { providers: [...providers.keys()] });
    }

    const startMatch = path.match(/^\/v1\/auth\/([a-z0-9-]+)\/start$/);
    if (req.method === 'POST' && startMatch) {
      setRoute('start');
      const provider = providers.get(startMatch[1]);
      if (!provider) return sendJson(res, 404, { error: `Provider '${startMatch[1]}' is not configured on this bridge` });
      const body = await readBody(req);
      const redirect = String(body.extensionRedirect ?? '');
      if (!isAllowedExtensionRedirect(redirect)) {
        return sendJson(res, 400, { error: 'extensionRedirect must be a chromiumapp.org (or localhost) URL' });
      }
      await store.prunePending(PENDING_TTL_MS);
      const session = id(32);
      const authorization = await authorize({
        phase: 'start',
        provider: provider.id,
        session,
        request: req,
      });
      if (!authorization.authorized) {
        sendAuthorizationRequired(res, authorization);
        return;
      }
      const state = id(16);
      await store.putPending(state, {
        session,
        provider: provider.id,
        extensionRedirect: redirect,
        createdAt: Date.now(),
      });
      const authUrl = provider.buildAuthUrl({
        redirectUri: `${baseUrl}/v1/auth/${provider.id}/callback`,
        state,
      });
      return sendJson(res, 200, { authUrl, session });
    }

    const callbackMatch = path.match(/^\/v1\/auth\/([a-z0-9-]+)\/callback$/);
    if (req.method === 'GET' && callbackMatch) {
      setRoute('callback');
      const state = url.searchParams.get('state') ?? '';
      const pending = await store.takePending(state);
      if (!pending || pending.provider !== callbackMatch[1] || Date.now() - pending.createdAt > PENDING_TTL_MS) {
        return sendJson(res, 400, { error: 'Unknown or expired state — restart the connect flow' });
      }
      const redirectTo = (params: Record<string, string>) => {
        res.writeHead(302, {
          Location: extensionRedirect(pending.extensionRedirect, params),
          'Cache-Control': 'no-store',
        });
        res.end();
      };
      // Only fixed messages go back through the redirect: provider replies
      // and internal errors can carry details that do not belong in a URL.
      const fail = (message: string) => redirectTo({ bridge: 'error', message });
      const provider = providers.get(pending.provider);
      const code = url.searchParams.get('code');
      if (!provider) return fail('Provider no longer configured');
      if (!code) {
        return fail(
          url.searchParams.get('error') === 'access_denied'
            ? 'Authorization was denied'
            : 'Authorization did not complete',
        );
      }
      let tokens;
      try {
        tokens = await provider.exchangeCode({
          code,
          redirectUri: `${baseUrl}/v1/auth/${provider.id}/callback`,
        });
      } catch (err) {
        reportError(err, { route: 'callback' });
        return fail('Token exchange failed');
      }
      if (!tokens.refreshToken) return fail('Provider returned no refresh token');
      const now = Date.now();
      try {
        await store.putSession(pending.session, {
          provider: provider.id,
          refreshToken: tokens.refreshToken,
          accessToken: tokens.accessToken,
          accessExpiresAt: now + tokens.expiresInSeconds * 1000,
          createdAt: now,
          lastUsedAt: now,
        });
      } catch (err) {
        reportError(err, { route: 'callback' });
        return fail('The bridge could not save this connection');
      }
      return redirectTo({ bridge: 'ok', session: pending.session });
    }

    if (req.method === 'POST' && path === '/v1/token') {
      setRoute('token');
      const body = await readBody(req);
      const session = String(body.session ?? '');
      if (!session) return sendJson(res, 400, { error: 'Missing session' });
      const result = await freshAccessToken(session, req);
      if (!result.ok) {
        return sendJson(
          res,
          result.status,
          {
            error: result.error,
            ...(result.code ? { code: result.code } : {}),
            ...(result.activationUrl ? { activationUrl: result.activationUrl } : {}),
          },
          result.retryAfterSeconds ? { 'Retry-After': String(result.retryAfterSeconds) } : {},
        );
      }
      return sendJson(res, 200, {
        accessToken: result.accessToken,
        expiresAt: result.expiresAt,
        provider: result.provider,
      });
    }

    if (req.method === 'DELETE' && path === '/v1/session') {
      setRoute('session');
      const body = await readBody(req);
      const session = String(body.session ?? '');
      if (session) await store.deleteSession(session);
      return sendJson(res, 200, { ok: true });
    }

    sendJson(res, 404, { error: 'Not found' });
  }

  return createServer((req, res) => {
    let route: BridgeRoute = 'other';
    handle(req, res, (next) => {
      route = next;
    }).catch((err: unknown) => {
      if (res.headersSent) {
        res.end();
        return;
      }
      if (err instanceof HttpError) {
        // A rejected body may still be arriving; do not reuse the connection.
        sendJson(res, err.status, { error: err.message }, err.status === 413 ? { Connection: 'close' } : {});
        return;
      }
      reportError(err, { route });
      sendJson(res, 500, { error: 'Internal error' });
    });
  });
}
