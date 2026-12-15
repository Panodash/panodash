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
import type {
  AuthFailureReason,
  BridgeErrorListener,
  BridgeEvent,
  BridgeEventListener,
  BridgeRoute,
} from './events.js';
import { describeError, HttpError, readBody, sendJson } from './http.js';
import {
  authCodeKey,
  buildVerificationUrl,
  DEFAULT_PAIRING_TTL_MS,
  isCodeChallenge,
  newUserCode,
  pairingIdFor,
  randomId,
  validatePairingConfig,
  verificationTokenFor,
  verifierMatches,
  type PairingConfig,
} from './pairing.js';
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
import type { PairingRecord, SessionRecord, Store } from './store.js';

export type {
  AuthFailureReason,
  BridgeErrorListener,
  BridgeEvent,
  BridgeEventListener,
  BridgeRoute,
} from './events.js';
export {
  approvePairing,
  DEFAULT_PAIRING_TTL_MS,
  denyPairing,
  readPairing,
  type PairingConfig,
  type PairingView,
} from './pairing.js';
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
  /**
   * Require every new connection to be paired with an operator account
   * first (protocol v2). Unset, the bridge serves protocol v1 and v2
   * without pairing, which is what a personal bridge wants.
   */
  pairing?: PairingConfig;
  /** How long the user has to finish at the provider. Defaults to ten
   * minutes. */
  stateTtlMs?: number;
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
  /** Who owns the session: in the `token` phase, the owner recorded for
   * it; in the `start` phase of a paired connection, the subject the
   * pairing was approved for. */
  subject?: string;
  request: IncomingMessage;
}

export type SessionAuthorizationDecision =
  /** In the `start` phase, `subject` is stored with the session and handed
   * back on every later `token` decision. It overrides a pairing's. */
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

const DEFAULT_STATE_TTL_MS = 10 * 60 * 1000;
/** A v2 one-time code only has to survive the hop from the auth window
 * back to the extension. */
const AUTH_CODE_TTL_MS = 2 * 60 * 1000;
/** Expired records are left in the store this long, so a flow that passed
 * its expiry check is never undone by housekeeping a moment later. */
const PRUNE_GRACE_MS = 60 * 1000;
/** `lastUsedAt` is operator bookkeeping; persisting it on every cached read
 * would turn each new tab into a store write. */
const LAST_USED_WRITE_INTERVAL_MS = 5 * 60 * 1000;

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

interface Match {
  route: BridgeRoute;
  version: 1 | 2;
  provider: string;
}

function matchRoute(method: string, path: string): Match {
  const matched = (route: BridgeRoute, version: 1 | 2 = 1, provider = ''): Match => ({ route, version, provider });
  if (method === 'GET' && path === '/healthz') return matched('health');
  if (method === 'GET' && path === '/readyz') return matched('ready');
  if (method === 'GET' && path === '/v1/providers') return matched('providers');
  if (method === 'POST' && path === '/v1/token') return matched('token');
  if (method === 'DELETE' && path === '/v1/session') return matched('session');
  if (method === 'POST' && path === '/v2/pairings') return matched('pairing', 2);
  if (method === 'POST' && path === '/v2/auth/complete') return matched('complete', 2);
  const auth = path.match(/^\/v([12])\/auth\/([a-z0-9-]+)\/(start|callback)$/);
  if (auth && method === 'POST' && auth[3] === 'start') return matched('start', auth[1] === '2' ? 2 : 1, auth[2]);
  // Provider apps register one callback URL, so both versions share it.
  if (auth && method === 'GET' && auth[3] === 'callback' && auth[1] === '1') return matched('callback', 1, auth[2]);
  return matched('other');
}

/**
 * The bridge as a plain request handler, for operators who serve it next
 * to other routes. Mount it by hostname: its permissive CORS headers are
 * safe only because nothing here uses cookies, and must never be applied
 * to a cookie-authenticated site sharing the process.
 */
export function createBridgeHandler(config: BridgeConfig): BridgeHandler {
  const { store, providers, pairing: pairingConfig } = config;
  const baseUrl = config.baseUrl.replace(/\/+$/, '');
  const stateTtlMs = config.stateTtlMs ?? DEFAULT_STATE_TTL_MS;
  if (!(stateTtlMs > 0)) throw new Error('stateTtlMs must be a positive number of milliseconds');
  if (pairingConfig) validatePairingConfig(pairingConfig);
  const pairingTtlMs = pairingConfig?.ttlMs ?? DEFAULT_PAIRING_TTL_MS;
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

  const badRedirect = () => ({
    error: config.allowedExtensionRedirects
      ? 'extensionRedirect is not an extension this bridge serves'
      : 'extensionRedirect must be a chromiumapp.org (or localhost) URL',
  });
  const callbackUrl = (provider: BridgeProvider) => `${baseUrl}/v1/auth/${provider.id}/callback`;
  const prune = (now: number) => store.pruneExpired(now - PRUNE_GRACE_MS);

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

  /** The part of starting a connection that both protocol versions share:
   * authorize it, remember it under a fresh state, and build the consent
   * URL. Returns the response body for the version that asked. */
  async function beginFlow(
    req: IncomingMessage,
    res: ServerResponse,
    provider: BridgeProvider,
    flow: {
      redirect: string;
      codeChallenge?: string;
      pairing?: { id: string; record: PairingRecord };
    },
  ): Promise<void> {
    const now = Date.now();
    await prune(now);
    const session = randomId(32);
    const authorization = await authorize({
      phase: 'start',
      provider: provider.id,
      session,
      subject: flow.pairing?.record.subject,
      request: req,
    });
    if (!authorization.authorized) {
      return sendJson(res, authorization.status, authorization.body);
    }
    const subject = authorization.subject ?? flow.pairing?.record.subject;
    const state = randomId(16);
    await store.putPending(state, {
      session,
      provider: provider.id,
      extensionRedirect: flow.redirect,
      createdAt: now,
      // A paired flow must finish while its pairing can still be consumed.
      expiresAt: Math.min(now + stateTtlMs, flow.pairing?.record.expiresAt ?? Infinity),
      ...(subject ? { subject } : {}),
      ...(flow.codeChallenge ? { codeChallenge: flow.codeChallenge } : {}),
      ...(flow.pairing ? { pairing: flow.pairing.id } : {}),
    });
    const authUrl = provider.buildAuthUrl({ redirectUri: callbackUrl(provider), state });
    const v2 = flow.codeChallenge !== undefined;
    emit({ type: 'auth_started', provider: provider.id, protocol: v2 ? 2 : 1 });
    // In v2 the session handle is withheld until the extension proves, with
    // its PKCE verifier, that it is the one that started this flow.
    return sendJson(res, 200, v2 ? { authUrl } : { authUrl, session });
  }

  async function handleStartV1(req: IncomingMessage, res: ServerResponse, provider: BridgeProvider): Promise<void> {
    if (pairingConfig) {
      // Protocol v1 has no pairing step, so this extension has to update.
      const error = 'This bridge needs a newer version of Panodash — update the extension, then connect again';
      return pairingConfig.updateUrl
        ? sendJson(res, 402, { error, code: 'activation_required', activationUrl: pairingConfig.updateUrl })
        : sendJson(res, 426, { error, code: 'client_update_required' });
    }
    const body = await readBody(req);
    const redirect = String(body.extensionRedirect ?? '');
    if (!redirectAllowed(redirect)) return sendJson(res, 400, badRedirect());
    return beginFlow(req, res, provider, { redirect });
  }

  async function handleStartV2(req: IncomingMessage, res: ServerResponse, provider: BridgeProvider): Promise<void> {
    const body = await readBody(req);
    const redirect = String(body.extensionRedirect ?? '');
    if (!redirectAllowed(redirect)) return sendJson(res, 400, badRedirect());
    const codeChallenge = body.codeChallenge;
    if (!isCodeChallenge(codeChallenge)) {
      return sendJson(res, 400, { error: 'codeChallenge must be a PKCE S256 challenge' });
    }
    if (!pairingConfig) {
      if (body.pairing !== undefined) {
        return sendJson(res, 400, { error: 'This bridge does not use pairing', code: 'pairing_not_supported' });
      }
      return beginFlow(req, res, provider, { redirect, codeChallenge });
    }
    if (typeof body.pairing !== 'string' || body.pairing === '') {
      return sendJson(res, 400, {
        error: 'This bridge requires pairing before connecting',
        code: 'pairing_required',
      });
    }
    const id = pairingIdFor(verificationTokenFor(body.pairing));
    const record = await store.getPairing(id);
    if (!record || record.expiresAt <= Date.now()) {
      return sendJson(res, 410, { error: 'This pairing has expired — connect again', code: 'pairing_expired' });
    }
    if (record.provider !== provider.id || record.codeChallenge !== codeChallenge) {
      return sendJson(res, 400, {
        error: 'This pairing was created for a different connection',
        code: 'pairing_mismatch',
      });
    }
    if (record.status === 'pending') {
      return sendJson(res, 409, {
        error: 'Finish on the page Panodash opened, then continue',
        code: 'pairing_pending',
      });
    }
    if (record.status === 'denied') {
      return sendJson(res, 403, { error: 'This connection was declined', code: 'pairing_denied' });
    }
    return beginFlow(req, res, provider, { redirect, codeChallenge, pairing: { id, record } });
  }

  async function handlePairing(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!pairingConfig) {
      return sendJson(res, 404, { error: 'This bridge does not use pairing', code: 'pairing_not_supported' });
    }
    const body = await readBody(req);
    const provider = providers.get(String(body.provider ?? ''));
    if (!provider) return sendJson(res, 404, { error: 'That provider is not configured on this bridge' });
    const codeChallenge = body.codeChallenge;
    if (!isCodeChallenge(codeChallenge)) {
      return sendJson(res, 400, { error: 'codeChallenge must be a PKCE S256 challenge' });
    }
    const now = Date.now();
    await prune(now);
    const handle = randomId(32);
    const token = verificationTokenFor(handle);
    const verificationUrl = buildVerificationUrl(pairingConfig, token, provider.id);
    const userCode = newUserCode();
    const expiresAt = now + pairingTtlMs;
    await store.putPairing(pairingIdFor(token), {
      provider: provider.id,
      codeChallenge,
      userCode,
      status: 'pending',
      createdAt: now,
      expiresAt,
    });
    emit({ type: 'pairing_created', provider: provider.id });
    return sendJson(res, 200, { pairing: handle, verificationUrl, userCode, expiresAt });
  }

  async function handleCallback(res: ServerResponse, url: URL, providerId: string): Promise<void> {
    const state = url.searchParams.get('state') ?? '';
    const pending = await store.takePending(state);
    if (
      !pending ||
      pending.stage === 'complete' ||
      pending.provider !== providerId ||
      (pending.expiresAt ?? pending.createdAt + stateTtlMs) <= Date.now()
    ) {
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
    const fail = (reason: AuthFailureReason, message: string) => {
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
      tokens = await provider.exchangeCode({ code, redirectUri: callbackUrl(provider) });
    } catch (err) {
      reportError(err, { route: 'callback' });
      return fail('exchange_failed', 'Token exchange failed');
    }
    const refreshToken = tokens.refreshToken;
    if (!refreshToken) return fail('no_refresh_token', 'Provider returned no refresh token');
    const now = Date.now();
    const accessExpiresAt = now + tokens.expiresInSeconds * 1000;
    /** The user consented but the bridge will not keep the grant: end it
     * at the provider too, rather than leave it live with no session. */
    const discardGrant = () => {
      provider
        .revoke?.({
          refreshToken,
          accessToken: tokens.accessToken,
          accessExpiresAt,
          providerUserId: tokens.providerUserId,
        })
        .catch((err: unknown) => reportError(err, { route: 'callback' }));
    };

    try {
      if (pending.pairing) {
        // Consumed here, not at start, so a consent window the user closed
        // can be reopened without pairing again.
        const pairing = await store.takePairing(pending.pairing);
        if (pairing?.status !== 'approved') {
          discardGrant();
          return fail('pairing_unavailable', 'This pairing was already used — connect again');
        }
      }
      await store.putSession(pending.session, {
        provider: provider.id,
        refreshToken,
        accessToken: tokens.accessToken,
        accessExpiresAt,
        createdAt: now,
        lastUsedAt: now,
        ...(tokens.providerUserId ? { providerUserId: tokens.providerUserId } : {}),
        ...(pending.subject ? { subject: pending.subject } : {}),
      });
    } catch (err) {
      reportError(err, { route: 'callback' });
      discardGrant();
      return fail('store_failed', 'The bridge could not save this connection');
    }
    if (pending.codeChallenge) {
      const oneTimeCode = randomId(32);
      try {
        await store.putPending(authCodeKey(oneTimeCode), {
          session: pending.session,
          provider: provider.id,
          extensionRedirect: pending.extensionRedirect,
          createdAt: now,
          expiresAt: now + AUTH_CODE_TTL_MS,
          codeChallenge: pending.codeChallenge,
          stage: 'complete',
        });
      } catch (err) {
        reportError(err, { route: 'callback' });
        await revokeSession(
          { store, providers, onError: (error) => reportError(error, { route: 'callback' }) },
          pending.session,
        );
        return fail('store_failed', 'The bridge could not save this connection');
      }
      return redirectTo({ bridge: 'ok', code: oneTimeCode });
    }
    emit({ type: 'auth_completed', provider: provider.id, protocol: 1 });
    return redirectTo({ bridge: 'ok', session: pending.session });
  }

  async function handleComplete(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const body = await readBody(req);
    const invalid = () =>
      sendJson(res, 400, { error: 'This sign-in could not be completed — connect again', code: 'invalid_code' });
    if (typeof body.code !== 'string' || body.code === '') return invalid();
    const record = await store.takePending(authCodeKey(body.code));
    if (!record || record.stage !== 'complete' || !record.codeChallenge) return invalid();
    // The code is spent either way, so a session it can no longer deliver
    // is ended rather than left holding a live grant nobody can reach.
    const reject = async (reason: AuthFailureReason) => {
      emit({ type: 'auth_failed', provider: record.provider, reason });
      await revokeSession(
        { store, providers, onError: (error) => reportError(error, { route: 'complete' }) },
        record.session,
      );
      return invalid();
    };
    if (record.expiresAt <= Date.now()) return reject('code_expired');
    if (!verifierMatches(body.codeVerifier, record.codeChallenge)) return reject('verifier_mismatch');
    emit({ type: 'auth_completed', provider: record.provider, protocol: 2 });
    return sendJson(res, 200, { session: record.session, provider: record.provider });
  }

  async function handle(req: IncomingMessage, res: ServerResponse, url: URL, match: Match): Promise<void> {
    const { route } = match;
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

    if (route === 'providers') {
      return sendJson(res, 200, {
        providers: [...providers.keys()],
        protocols: [1, 2],
        pairing: pairingConfig ? 'required' : 'none',
      });
    }
    if (route === 'pairing') return handlePairing(req, res);
    if (route === 'start') {
      const provider = providers.get(match.provider);
      if (!provider) {
        return sendJson(res, 404, { error: `Provider '${match.provider}' is not configured on this bridge` });
      }
      return match.version === 2 ? handleStartV2(req, res, provider) : handleStartV1(req, res, provider);
    }
    if (route === 'callback') return handleCallback(res, url, match.provider);
    if (route === 'complete') return handleComplete(req, res);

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
    const match = matchRoute(method, url.pathname.replace(/\/+$/, '') || '/');
    const { route } = match;
    res.once('finish', () => {
      emit({ type: 'request', route, method, status: res.statusCode, durationMs: Date.now() - startedAt });
    });
    handle(req, res, url, match).catch((err: unknown) => {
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
