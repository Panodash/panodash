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
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { randomBytes } from 'node:crypto';
import type { BridgeErrorListener, BridgeEvent, BridgeEventListener, BridgeRoute } from './events.js';
import { describeError, HttpError, readBody, sendJson } from './http.js';
import type { BridgeProvider, TokenSet } from './providers.js';
import { clientAddress, createRateLimiter, type TrustProxy } from './rate-limit.js';
import { createRedirectPolicy } from './redirects.js';
import {
  cachedAccess,
  createRefreshCoordinator,
  type RefreshOptions,
  type TokenResult,
} from './refresh.js';
import { revokeSession } from './revoke.js';
import type { SessionRecord, Store } from './store.js';

export type {
  AuthFailureReason,
  BridgeErrorListener,
  BridgeEvent,
  BridgeEventListener,
  BridgeRoute,
} from './events.js';
export { clientAddress, type TrustProxy } from './rate-limit.js';
export { isAllowedExtensionRedirect } from './redirects.js';
export {
  DEFAULT_REFRESH_LEASE_TTL_MS,
  DEFAULT_REFRESH_WAIT_TIMEOUT_MS,
  type RefreshOptions,
} from './refresh.js';
export { revokeSession, type RevokeSessionResult } from './revoke.js';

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
  /**
   * Exact origins of the extension auth windows this bridge serves, such as
   * `https://<extension-id>.chromiumapp.org`. Unset accepts any Chrome
   * extension and localhost, which suits a personal bridge; an operator
   * whose provider apps are a shared resource should list its extensions.
   */
  allowedExtensionRedirects?: readonly string[];
  /** Backs `GET /readyz`: resolve when the bridge can serve, reject when it
   * cannot. Check only what the bridge cannot work without (its store);
   * a provider outage must not take the bridge out of rotation. */
  readinessCheck?: () => Promise<void>;
  refresh?: RefreshOptions;
  /** Receives every failure the bridge hides from clients. Defaults to a
   * one-line `console.error` of the error name and message. */
  onError?: BridgeErrorListener;
  /** Metrics hook. Events never contain credentials or identifiers. */
  onEvent?: BridgeEventListener;
  /** Optional hosted-operator policy seam. The reference bridge allows all
   * sessions; hosted deployments can require activation without changing
   * the extension or bridge protocol. */
  authorizeSession?: SessionAuthorizer;
}

export interface SessionAuthorizationContext {
  phase: 'start' | 'token';
  provider: string;
  session: string;
  /** The owner recorded for this session, in the `token` phase. */
  subject?: string;
  request: IncomingMessage;
}

export type SessionAuthorizationDecision =
  /** In the `start` phase, `subject` is stored with the session and handed
   * back on every later `token` decision. */
  | { authorized: true; subject?: string }
  /** Shorthand for the protocol's `402 activation_required` response. */
  | { authorized: false; activationUrl: string; error?: string }
  /** Any other refusal. `401`, `404`, and `410` tell the extension to drop
   * the connection; every other status tells it to keep it and retry. */
  | { authorized: false; status: number; body: Record<string, unknown> };

export type SessionAuthorizer = (
  context: SessionAuthorizationContext,
) => Promise<SessionAuthorizationDecision>;

export type BridgeHandler = (req: IncomingMessage, res: ServerResponse) => void;

type Authorization =
  | { authorized: true; subject?: string }
  | { authorized: false; status: number; body: Record<string, unknown> };

const PENDING_TTL_MS = 10 * 60 * 1000;
/** `lastUsedAt` is operator bookkeeping; persisting it on every cached read
 * would turn each new tab into a store write. */
const LAST_USED_WRITE_INTERVAL_MS = 5 * 60 * 1000;

function id(bytes: number): string {
  return randomBytes(bytes).toString('base64url');
}

function normalizeActivationUrl(raw: string): string {
  const url = new URL(raw);
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && url.hostname === 'localhost')) {
    throw new Error('authorizeSession activationUrl must use https (or localhost for development)');
  }
  return url.toString();
}

function extensionRedirect(target: string, params: Record<string, string>): string {
  const url = new URL(target);
  for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
  return url.toString();
}

function matchRoute(method: string, path: string): { route: BridgeRoute; provider?: string } {
  if (method === 'GET' && path === '/healthz') return { route: 'health' };
  if (method === 'GET' && path === '/readyz') return { route: 'ready' };
  if (method === 'GET' && path === '/v1/providers') return { route: 'providers' };
  if (method === 'POST' && path === '/v1/token') return { route: 'token' };
  if (method === 'DELETE' && path === '/v1/session') return { route: 'session' };
  const auth = path.match(/^\/v1\/auth\/([a-z0-9-]+)\/(start|callback)$/);
  if (auth && method === 'POST' && auth[2] === 'start') return { route: 'start', provider: auth[1] };
  if (auth && method === 'GET' && auth[2] === 'callback') return { route: 'callback', provider: auth[1] };
  return { route: 'other' };
}

/**
 * The bridge as a plain request handler, for operators who serve it next
 * to other routes. Mount it by hostname: its permissive CORS headers are
 * safe only because nothing here uses cookies, and must never be applied
 * to a cookie-authenticated site sharing the process.
 */
export function createBridgeHandler(config: BridgeConfig): BridgeHandler {
  const { store, providers } = config;
  const baseUrl = config.baseUrl.replace(/\/+$/, '');
  const rateLimitRetryAfter = createRateLimiter(config.rateLimitPerMinute ?? 60);
  const redirectAllowed = createRedirectPolicy(config.allowedExtensionRedirects);
  const reportError: BridgeErrorListener =
    config.onError ??
    ((error, info) => {
      console.error(`[bridge] ${info.route}: ${describeError(error)}`);
    });
  const emit: BridgeEventListener = (event: BridgeEvent) => {
    if (!config.onEvent) return;
    try {
      config.onEvent(event);
    } catch (err) {
      // Telemetry must never fail a request.
      reportError(err, { route: 'other' });
    }
  };
  const refreshes = createRefreshCoordinator({
    store,
    providers,
    reportError,
    emit,
    options: config.refresh,
  });

  async function authorize(context: SessionAuthorizationContext): Promise<Authorization> {
    if (!config.authorizeSession) return { authorized: true };
    const decision = await config.authorizeSession(context);
    if (decision.authorized) return decision;
    let denial: { authorized: false; status: number; body: Record<string, unknown> };
    if ('activationUrl' in decision) {
      denial = {
        authorized: false,
        status: 402,
        body: {
          error: decision.error ?? 'This bridge requires activation',
          code: 'activation_required',
          activationUrl: normalizeActivationUrl(decision.activationUrl),
        },
      };
    } else {
      if (!Number.isInteger(decision.status) || decision.status < 400 || decision.status > 599) {
        throw new Error('authorizeSession must refuse with a 4xx or 5xx status');
      }
      denial = { authorized: false, status: decision.status, body: decision.body };
    }
    emit({
      type: 'authorization_denied',
      provider: context.provider,
      phase: context.phase,
      status: denial.status,
    });
    return denial;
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
      if (latest && !refreshes.isRefreshing(sessionId)) {
        await store.putSession(sessionId, { ...latest, lastUsedAt: now });
      }
    } catch (err) {
      reportError(err, { route: 'token' });
    }
  }

  async function freshAccessToken(sessionId: string, req: IncomingMessage): Promise<TokenResult> {
    const session = await store.getSession(sessionId);
    if (!session) return { ok: false, status: 404, body: { error: 'Unknown session' } };
    if (!providers.has(session.provider)) {
      return { ok: false, status: 410, body: { error: 'Provider no longer configured' } };
    }
    const authorization = await authorize({
      phase: 'token',
      provider: session.provider,
      session: sessionId,
      subject: session.subject,
      request: req,
    });
    if (!authorization.authorized) {
      return { ok: false, status: authorization.status, body: authorization.body };
    }

    const cached = cachedAccess(session);
    if (cached) {
      await touch(sessionId, session);
      emit({ type: 'token_served', provider: session.provider, source: 'cache' });
      return cached;
    }
    const result = await refreshes.refresh(sessionId);
    if (result.ok) emit({ type: 'token_served', provider: session.provider, source: 'refresh' });
    return result;
  }

  async function handleStart(req: IncomingMessage, res: ServerResponse, providerId: string): Promise<void> {
    const provider = providers.get(providerId);
    if (!provider) {
      return sendJson(res, 404, { error: `Provider '${providerId}' is not configured on this bridge` });
    }
    const body = await readBody(req);
    const redirect = String(body.extensionRedirect ?? '');
    if (!redirectAllowed(redirect)) {
      return sendJson(res, 400, {
        error: config.allowedExtensionRedirects
          ? 'extensionRedirect is not an extension this bridge serves'
          : 'extensionRedirect must be a chromiumapp.org (or localhost) URL',
      });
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
      return sendJson(res, authorization.status, authorization.body);
    }
    const state = id(16);
    await store.putPending(state, {
      session,
      provider: provider.id,
      extensionRedirect: redirect,
      createdAt: Date.now(),
      ...(authorization.subject ? { subject: authorization.subject } : {}),
    });
    const authUrl = provider.buildAuthUrl({
      redirectUri: `${baseUrl}/v1/auth/${provider.id}/callback`,
      state,
    });
    emit({ type: 'auth_started', provider: provider.id });
    return sendJson(res, 200, { authUrl, session });
  }

  async function handleCallback(res: ServerResponse, url: URL, providerId: string): Promise<void> {
    const state = url.searchParams.get('state') ?? '';
    const pending = await store.takePending(state);
    if (!pending || pending.provider !== providerId || Date.now() - pending.createdAt > PENDING_TTL_MS) {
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
    const fail = (
      reason: Extract<BridgeEvent, { type: 'auth_failed' }>['reason'],
      message: string,
    ) => {
      emit({ type: 'auth_failed', provider: pending.provider, reason });
      redirectTo({ bridge: 'error', message });
    };
    const provider = providers.get(pending.provider);
    const code = url.searchParams.get('code');
    if (!provider) return fail('provider_error', 'Provider no longer configured');
    if (!code) {
      return url.searchParams.get('error') === 'access_denied'
        ? fail('denied', 'Authorization was denied')
        : fail('provider_error', 'Authorization did not complete');
    }
    let tokens: TokenSet;
    try {
      tokens = await provider.exchangeCode({
        code,
        redirectUri: `${baseUrl}/v1/auth/${provider.id}/callback`,
      });
    } catch (err) {
      reportError(err, { route: 'callback' });
      return fail('exchange_failed', 'Token exchange failed');
    }
    if (!tokens.refreshToken) return fail('no_refresh_token', 'Provider returned no refresh token');
    const now = Date.now();
    try {
      await store.putSession(pending.session, {
        provider: provider.id,
        refreshToken: tokens.refreshToken,
        accessToken: tokens.accessToken,
        accessExpiresAt: now + tokens.expiresInSeconds * 1000,
        createdAt: now,
        lastUsedAt: now,
        ...(tokens.providerUserId ? { providerUserId: tokens.providerUserId } : {}),
        ...(pending.subject ? { subject: pending.subject } : {}),
      });
    } catch (err) {
      reportError(err, { route: 'callback' });
      return fail('store_failed', 'The bridge could not save this connection');
    }
    emit({ type: 'auth_completed', provider: provider.id });
    return redirectTo({ bridge: 'ok', session: pending.session });
  }

  async function handle(
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
    route: BridgeRoute,
    providerId: string,
  ): Promise<void> {
    // Probes must keep answering while a client is being throttled.
    if (route === 'health') return sendJson(res, 200, { ok: true });
    if (route === 'ready') {
      try {
        await config.readinessCheck?.();
      } catch (err) {
        reportError(err, { route });
        return sendJson(res, 503, { ok: false });
      }
      return sendJson(res, 200, { ok: true });
    }

    const retryAfter = rateLimitRetryAfter(clientAddress(req, config.trustProxy));
    if (retryAfter > 0) {
      return sendJson(res, 429, { error: 'Rate limited — slow down' }, { 'Retry-After': String(retryAfter) });
    }

    if (route === 'providers') return sendJson(res, 200, { providers: [...providers.keys()] });
    if (route === 'start') return handleStart(req, res, providerId);
    if (route === 'callback') return handleCallback(res, url, providerId);

    if (route === 'token') {
      const body = await readBody(req);
      const session = String(body.session ?? '');
      if (!session) return sendJson(res, 400, { error: 'Missing session' });
      const result = await freshAccessToken(session, req);
      if (!result.ok) {
        return sendJson(
          res,
          result.status,
          result.body,
          result.retryAfterSeconds ? { 'Retry-After': String(result.retryAfterSeconds) } : {},
        );
      }
      return sendJson(res, 200, {
        accessToken: result.accessToken,
        expiresAt: result.expiresAt,
        provider: result.provider,
      });
    }

    if (route === 'session') {
      const body = await readBody(req);
      const session = String(body.session ?? '');
      if (session) {
        // Let a refresh in this process finish, so the grant is revoked
        // with the tokens it just stored rather than the ones it spent.
        await refreshes.settled(session);
        const outcome = await revokeSession(
          { store, providers, onError: (err) => reportError(err, { route }) },
          session,
        );
        if (outcome.found && outcome.provider) {
          emit({
            type: 'session_deleted',
            provider: outcome.provider,
            cause: 'disconnect',
            revokedUpstream: outcome.revokedUpstream,
          });
        }
      }
      return sendJson(res, 200, { ok: true });
    }

    sendJson(res, 404, { error: 'Not found' });
  }

  return (req, res) => {
    const startedAt = Date.now();
    const method = req.method ?? 'GET';
    // The extension calls from a chrome-extension:// origin; no cookies or
    // credentials are involved, so a permissive CORS policy is safe here.
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
    if (method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    let url: URL;
    try {
      url = new URL(req.url ?? '/', baseUrl);
    } catch {
      sendJson(res, 400, { error: 'Malformed request URL' });
      return;
    }
    const { route, provider } = matchRoute(method, url.pathname.replace(/\/+$/, '') || '/');
    res.once('finish', () => {
      emit({ type: 'request', route, method, status: res.statusCode, durationMs: Date.now() - startedAt });
    });
    handle(req, res, url, route, provider ?? '').catch((err: unknown) => {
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
  };
}

export function createBridgeServer(config: BridgeConfig): Server {
  return createServer(createBridgeHandler(config));
}
