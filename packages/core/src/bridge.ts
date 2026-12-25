import { fetchWithTimeout } from './http';
import { getSettings, storageGet, storageKeys, storageRemove, storageSet } from './storage';
import { sessionGet, sessionRemove, sessionSet } from './sessionStorage';
import { launchAuthFlow, pkcePair } from './oauth';
import type { StreamFetchResult } from '@panodash/widget-sdk';

/**
 * Client for the optional auth bridge (apps/bridge): confidential-OAuth
 * providers without registering your own developer app. The extension
 * holds only an opaque session handle — the refresh token lives on the
 * bridge — and still fetches all data directly from the provider.
 *
 * Three things are stored per widget:
 *
 * - `bridge:<widgetId>` in local storage: the bridge URL, provider, and
 *   session handle. Outside the settings object (like OAuth tokens), so
 *   dashboard backups and shared snippets never contain session handles.
 * - `bridge-token:<widgetId>` in session storage: the current provider
 *   access token. Memory only, gone when the browser closes.
 * - `bridge-pairing:<widgetId>` in session storage: a connect attempt
 *   waiting for the user to finish on the bridge operator's page.
 */

export interface BridgeConnection {
  url: string;
  provider: string;
  session: string;
}

/** Versions before the session-storage cache kept the access token in the
 * durable record. */
type StoredBridgeConnection = BridgeConnection & { accessToken?: string; expiresAt?: number };

interface CachedAccess {
  /** The session the token was issued for, so a reconnect never serves the
   * previous connection's token. */
  session: string;
  accessToken: string;
  expiresAt: number;
}

interface PendingPairing {
  url: string;
  provider: string;
  /** Secret handle; sent only to the bridge, in a request body. */
  pairing: string;
  codeVerifier: string;
  codeChallenge: string;
  userCode: string;
  verificationUrl: string;
  expiresAt: number;
}

/** What the UI may show about a connect attempt awaiting confirmation. */
export interface BridgePairingPrompt {
  provider: string;
  userCode: string;
  verificationUrl: string;
  expiresAt: number;
}

export type BridgeConnectOutcome =
  | { status: 'connected' }
  /** The user has to finish on the operator's page first. `waiting` is
   * true when they asked to continue and the bridge has not seen the
   * confirmation yet. */
  | { status: 'pairing'; pairing: BridgePairingPrompt; waiting: boolean };

export interface BridgeInfo {
  providers: string[];
  /** Connect-flow versions the bridge serves. */
  protocols: number[];
  pairing: 'none' | 'required';
}

/** A bridge-neutral signal that an operator requires account activation.
 * The extension understands only the message and link; plans, billing, and
 * entitlement logic remain entirely on the operator's service. */
export class BridgeActivationRequiredError extends Error {
  readonly code = 'activation_required';

  constructor(
    message: string,
    readonly activationUrl: string,
  ) {
    super(message);
    this.name = 'BridgeActivationRequiredError';
  }
}

/** The bridge (or the provider behind it) could not answer right now. The
 * stored session is still good, so callers must not ask the user to
 * reconnect; the next refresh simply tries again. */
export class BridgeUnavailableError extends Error {
  constructor(message = 'The auth bridge is temporarily unavailable — Panodash will retry') {
    super(message);
    this.name = 'BridgeUnavailableError';
  }
}

/** A link a bridge sent that the extension is willing to open: https, or
 * localhost during development. Returns the normalized URL. */
function safeWebUrl(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  try {
    const url = new URL(raw);
    if (url.protocol !== 'https:' && !(url.protocol === 'http:' && url.hostname === 'localhost')) {
      return null;
    }
    return url.toString();
  } catch {
    return null;
  }
}

export function parseBridgeActivationRequired(
  body: Record<string, unknown>,
): BridgeActivationRequiredError | null {
  if (body.code !== 'activation_required') return null;
  const activationUrl = safeWebUrl(body.activationUrl);
  if (!activationUrl) return null;
  return new BridgeActivationRequiredError(
    typeof body.error === 'string' ? body.error : 'This bridge requires activation',
    activationUrl,
  );
}

/** Convert an activation exception into the provider-neutral snapshot shape
 * rendered by WidgetShell. Returns null for unrelated failures. */
export function bridgeActivationSnapshot(error: unknown): StreamFetchResult | null {
  if (!(error instanceof BridgeActivationRequiredError)) return null;
  return {
    fetchedAt: Date.now(),
    error: error.message,
    errorCode: 'activation',
    meta: { activationUrl: error.activationUrl },
  };
}

const key = (widgetId: string) => `bridge:${widgetId}`;
const tokenKey = (widgetId: string) => `bridge-token:${widgetId}`;
const pairingKey = (widgetId: string) => `bridge-pairing:${widgetId}`;

export function normalizeBridgeUrl(raw: string): string {
  const url = new URL(raw.trim());
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && url.hostname === 'localhost')) {
    throw new Error('Bridge URL must be https:// (or http://localhost for development)');
  }
  return url.origin + url.pathname.replace(/\/+$/, '');
}

export async function getBridgeConnection(widgetId: string): Promise<BridgeConnection | undefined> {
  const stored = await storageGet<StoredBridgeConnection>(key(widgetId));
  return stored ? { url: stored.url, provider: stored.provider, session: stored.session } : undefined;
}

/** Forget a connection the bridge no longer has. */
export async function clearBridgeConnection(widgetId: string): Promise<void> {
  await storageRemove(key(widgetId));
  await sessionRemove(tokenKey(widgetId));
}

/** Every stored bridge session — for connection management. The opaque
 *  session handle stays here; callers get only the widget, URL, and provider. */
export async function listBridgeConnections(): Promise<
  { widgetId: string; url: string; provider: string }[]
> {
  const keys = await storageKeys('bridge:');
  const records = await Promise.all(
    keys.map(async (storageKey) => {
      const widgetId = storageKey.slice('bridge:'.length);
      const record = await storageGet<BridgeConnection>(storageKey);
      return record ? { widgetId, url: record.url, provider: record.provider } : null;
    }),
  );
  return records.filter((record): record is { widgetId: string; url: string; provider: string } => !!record);
}

async function bridgeFetch(
  url: string,
  path: string,
  init: RequestInit,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = await fetchWithTimeout(`${url}${path}`, {
    ...init,
    headers: { 'Content-Type': 'application/json', ...init.headers },
  });
  const body = ((await res.json().catch(() => null)) ?? {}) as Record<string, unknown>;
  return { status: res.status, body };
}

function bridgePost(url: string, path: string, body: Record<string, unknown>) {
  return bridgeFetch(url, path, { method: 'POST', body: JSON.stringify(body) });
}

/** The configured bridge URL, or a helpful error naming where to set it. */
export async function requireBridgeUrl(): Promise<string> {
  const settings = await getSettings();
  if (!settings.bridgeUrl) {
    throw new Error('No auth bridge set — add one via the dashboard ⋯ menu → Auth bridge');
  }
  return settings.bridgeUrl;
}

/** Pure: read a bridge's `GET /v1/providers` reply. A bridge that does not
 * say which protocols it serves predates v2. */
export function parseBridgeInfo(status: number, body: Record<string, unknown>): BridgeInfo {
  if (status !== 200 || !Array.isArray(body.providers)) {
    throw new Error(`That doesn’t look like a Panodash bridge (HTTP ${status})`);
  }
  const protocols = Array.isArray(body.protocols)
    ? body.protocols.filter((version): version is number => typeof version === 'number')
    : [1];
  return {
    providers: body.providers.map(String),
    protocols,
    pairing: body.pairing === 'required' ? 'required' : 'none',
  };
}

export async function bridgeInfo(url: string): Promise<BridgeInfo> {
  const { status, body } = await bridgeFetch(url, '/v1/providers', { method: 'GET' });
  return parseBridgeInfo(status, body);
}

/** Which providers a bridge instance offers. */
export async function bridgeProviders(url: string): Promise<string[]> {
  return (await bridgeInfo(url)).providers;
}

/** Pure: read a bridge's `POST /v2/pairings` reply, or null when it is not
 * one the extension should act on. */
export function parseBridgePairing(
  body: Record<string, unknown>,
  now = Date.now(),
): { pairing: string; verificationUrl: string; userCode: string; expiresAt: number } | null {
  const verificationUrl = safeWebUrl(body.verificationUrl);
  if (
    typeof body.pairing !== 'string' ||
    body.pairing === '' ||
    !verificationUrl ||
    // Shown to the user verbatim, so keep it to what a code looks like.
    typeof body.userCode !== 'string' ||
    !/^[A-Za-z0-9-]{4,16}$/.test(body.userCode) ||
    typeof body.expiresAt !== 'number' ||
    body.expiresAt <= now
  ) {
    return null;
  }
  return { pairing: body.pairing, verificationUrl, userCode: body.userCode, expiresAt: body.expiresAt };
}

/** Pure: interpret the auth-window redirect of a v1 flow. */
export function parseBridgeCallback(
  callback: URL,
  expectedSession: string,
): { ok: true } | { ok: false; error: string } {
  if (callback.searchParams.get('bridge') === 'error') {
    return { ok: false, error: callback.searchParams.get('message') ?? 'The bridge reported an error' };
  }
  if (
    callback.searchParams.get('bridge') !== 'ok' ||
    callback.searchParams.get('session') !== expectedSession
  ) {
    return { ok: false, error: 'Bridge session mismatch — try connecting again' };
  }
  return { ok: true };
}

/** Pure: interpret the auth-window redirect of a v2 flow, which carries a
 * one-time code and never a session handle. */
export function parseBridgeCodeCallback(
  callback: URL,
): { ok: true; code: string } | { ok: false; error: string } {
  if (callback.searchParams.get('bridge') === 'error') {
    return { ok: false, error: callback.searchParams.get('message') ?? 'The bridge reported an error' };
  }
  const code = callback.searchParams.get('code');
  if (callback.searchParams.get('bridge') !== 'ok' || !code) {
    return { ok: false, error: 'The bridge did not finish the sign-in — try connecting again' };
  }
  return { ok: true, code };
}

function pairingPrompt(pending: PendingPairing): BridgePairingPrompt {
  return {
    provider: pending.provider,
    userCode: pending.userCode,
    verificationUrl: pending.verificationUrl,
    expiresAt: pending.expiresAt,
  };
}

async function pendingPairing(widgetId: string): Promise<PendingPairing | undefined> {
  const pending = await sessionGet<PendingPairing>(pairingKey(widgetId));
  if (!pending) return undefined;
  if (pending.expiresAt <= Date.now()) {
    await sessionRemove(pairingKey(widgetId));
    return undefined;
  }
  return pending;
}

/** The connect attempt this widget is waiting on, if any. It lives in
 * session storage, so any new tab can pick it up. */
export async function getPendingBridgePairing(widgetId: string): Promise<BridgePairingPrompt | undefined> {
  const pending = await pendingPairing(widgetId);
  return pending ? pairingPrompt(pending) : undefined;
}

/** Abandon a connect attempt that is waiting for confirmation. */
export async function cancelBridgePairing(widgetId: string): Promise<void> {
  await sessionRemove(pairingKey(widgetId));
}

async function openInTab(url: string): Promise<void> {
  // `tabs.create` needs no permission; the `tabs` permission only guards
  // reading other tabs' URLs and titles.
  if (typeof chrome !== 'undefined' && chrome.tabs?.create) {
    await chrome.tabs.create({ url });
    return;
  }
  window.open(url, '_blank', 'noopener');
}

/** Bridge answers after which a pairing can never succeed. */
const DEAD_PAIRING_CODES = new Set(['pairing_denied', 'pairing_expired', 'pairing_mismatch', 'pairing_not_supported']);

async function connectV1(widgetId: string, url: string, provider: string, redirect: string): Promise<void> {
  const start = await bridgePost(url, `/v1/auth/${provider}/start`, { extensionRedirect: redirect });
  const activation = parseBridgeActivationRequired(start.body);
  if (activation) throw activation;
  if (start.status !== 200 || typeof start.body.authUrl !== 'string' || typeof start.body.session !== 'string') {
    throw new Error(String(start.body.error ?? `Bridge refused to start the flow (HTTP ${start.status})`));
  }
  const callback = await launchAuthFlow(start.body.authUrl);
  const result = parseBridgeCallback(callback, start.body.session);
  if (!result.ok) throw new Error(result.error);
  await saveConnection(widgetId, { url, provider, session: start.body.session });
}

async function saveConnection(widgetId: string, connection: BridgeConnection): Promise<void> {
  await storageSet(key(widgetId), connection);
  await sessionRemove(tokenKey(widgetId));
  await sessionRemove(pairingKey(widgetId));
}

async function connectV2(
  widgetId: string,
  url: string,
  provider: string,
  redirect: string,
  pairingRequired: boolean,
): Promise<BridgeConnectOutcome> {
  let pending: PendingPairing | undefined;
  if (pairingRequired) {
    pending = await pendingPairing(widgetId);
    // A pairing made for another bridge or provider is of no use here.
    if (pending && (pending.url !== url || pending.provider !== provider)) pending = undefined;
    if (!pending) {
      const keys = await pkcePair();
      const created = await bridgePost(url, '/v2/pairings', { provider, codeChallenge: keys.challenge });
      const activation = parseBridgeActivationRequired(created.body);
      if (activation) throw activation;
      const pairing = created.status === 200 ? parseBridgePairing(created.body) : null;
      if (!pairing) {
        throw new Error(String(created.body.error ?? `Bridge refused to start pairing (HTTP ${created.status})`));
      }
      pending = { url, provider, codeVerifier: keys.verifier, codeChallenge: keys.challenge, ...pairing };
      await sessionSet(pairingKey(widgetId), pending);
      await openInTab(pending.verificationUrl);
      return { status: 'pairing', pairing: pairingPrompt(pending), waiting: false };
    }
  }

  const keys = pending
    ? { verifier: pending.codeVerifier, challenge: pending.codeChallenge }
    : await pkcePair();
  const start = await bridgePost(url, `/v2/auth/${provider}/start`, {
    extensionRedirect: redirect,
    codeChallenge: keys.challenge,
    ...(pending ? { pairing: pending.pairing } : {}),
  });
  const activation = parseBridgeActivationRequired(start.body);
  if (activation) throw activation;
  if (pending && start.body.code === 'pairing_pending') {
    return { status: 'pairing', pairing: pairingPrompt(pending), waiting: true };
  }
  if (start.status !== 200 || typeof start.body.authUrl !== 'string') {
    if (pending && DEAD_PAIRING_CODES.has(String(start.body.code))) await cancelBridgePairing(widgetId);
    throw new Error(String(start.body.error ?? `Bridge refused to start the flow (HTTP ${start.status})`));
  }

  const callback = await launchAuthFlow(start.body.authUrl);
  const result = parseBridgeCodeCallback(callback);
  if (!result.ok) throw new Error(result.error);
  const completed = await bridgePost(url, '/v2/auth/complete', {
    code: result.code,
    codeVerifier: keys.verifier,
  });
  if (completed.status !== 200 || typeof completed.body.session !== 'string' || completed.body.session === '') {
    throw new Error(String(completed.body.error ?? `Bridge could not finish the sign-in (HTTP ${completed.status})`));
  }
  await saveConnection(widgetId, { url, provider, session: completed.body.session });
  return { status: 'connected' };
}

/**
 * Run the consent flow through the bridge. Call from a user gesture.
 *
 * On a bridge that pairs connections with an account, the first call opens
 * the operator's page in a tab and returns `pairing`; call again once the
 * user has finished there.
 */
export async function connectViaBridge(widgetId: string, provider: string): Promise<BridgeConnectOutcome> {
  const url = await requireBridgeUrl();
  const redirect = typeof chrome !== 'undefined' ? chrome.identity?.getRedirectURL?.() : undefined;
  if (!redirect) {
    throw new Error('Connecting requires the installed extension (chrome://extensions → Load unpacked)');
  }
  const info = await bridgeInfo(url);
  if (!info.protocols.includes(2)) {
    await connectV1(widgetId, url, provider, redirect);
    return { status: 'connected' };
  }
  return connectV2(widgetId, url, provider, redirect, info.pairing === 'required');
}

async function cachedAccess(widgetId: string, session: string): Promise<string | null> {
  const cached = await sessionGet<CachedAccess>(tokenKey(widgetId));
  return cached && cached.session === session && Date.now() < cached.expiresAt - 30_000
    ? cached.accessToken
    : null;
}

/** Longer than a bridge takes to give up on a slow provider refresh. */
const TOKEN_REQUEST_TIMEOUT_MS = 30_000;

const localQueues = new Map<string, Promise<unknown>>();

/**
 * Run `task` while holding a lock that every tab and the service worker
 * share, so they make one token request between them instead of one each.
 * Without the Web Locks API (tests, old runtimes) calls are still
 * serialized within this context.
 */
function withLock<T>(name: string, task: () => Promise<T>): Promise<T> {
  const locks = typeof navigator !== 'undefined' ? navigator.locks : undefined;
  if (locks) return locks.request(name, task) as Promise<T>;
  const run = (localQueues.get(name) ?? Promise.resolve()).then(task, task);
  const settled = run.catch(() => undefined);
  localQueues.set(name, settled);
  void settled.then(() => {
    if (localQueues.get(name) === settled) localQueues.delete(name);
  });
  return run;
}

async function requestAccessToken(widgetId: string): Promise<string | null> {
  // Read again under the lock: another tab may have just fetched the token,
  // or removed the connection.
  const record = await getBridgeConnection(widgetId);
  if (!record) return null;
  const cached = await cachedAccess(widgetId, record.session);
  if (cached) return cached;

  let reply: { status: number; body: Record<string, unknown> };
  try {
    // The lock is shared with every other tab, so a request that never
    // settles must not hold it forever.
    reply = await bridgeFetch(record.url, '/v1/token', {
      method: 'POST',
      body: JSON.stringify({ session: record.session }),
      signal: AbortSignal.timeout(TOKEN_REQUEST_TIMEOUT_MS),
    });
  } catch {
    // Bridge unreachable — keep the session; it may come back.
    throw new BridgeUnavailableError();
  }
  const { status, body } = reply;
  const activation = parseBridgeActivationRequired(body);
  if (activation) throw activation;
  // Only these statuses mean the session is gone for good.
  if (status === 401 || status === 404 || status === 410) {
    await clearBridgeConnection(widgetId);
    return null;
  }
  if (status !== 200 || typeof body.accessToken !== 'string') {
    throw new BridgeUnavailableError(
      status === 429
        ? 'The auth bridge is rate limiting this browser — Panodash will retry'
        : undefined,
    );
  }
  await sessionSet(tokenKey(widgetId), {
    session: record.session,
    accessToken: body.accessToken,
    expiresAt: Number(body.expiresAt) || Date.now() + 5 * 60 * 1000,
  } satisfies CachedAccess);
  return body.accessToken;
}

/**
 * A fresh provider access token via the bridge, or null when the widget
 * needs (re)connecting. Cached in session storage until near expiry; the
 * bridge refreshes upstream on its side. Throws `BridgeUnavailableError`
 * when the bridge cannot answer but the session is still valid.
 */
export async function bridgeAccessToken(widgetId: string): Promise<string | null> {
  const stored = await storageGet<StoredBridgeConnection>(key(widgetId));
  if (!stored) return null;
  if ('accessToken' in stored || 'expiresAt' in stored) {
    // Written by a version that cached the token on disk: take it off.
    await storageSet(key(widgetId), {
      url: stored.url,
      provider: stored.provider,
      session: stored.session,
    } satisfies BridgeConnection);
  }
  const cached = await cachedAccess(widgetId, stored.session);
  if (cached) return cached;
  return withLock(`panodash:bridge-token:${widgetId}`, () => requestAccessToken(widgetId));
}

/** Drop the cached access token so the next call refetches. */
export async function invalidateBridgeAccess(widgetId: string): Promise<void> {
  await sessionRemove(tokenKey(widgetId));
}

/** Disconnect: best-effort delete on the bridge, always clear locally. */
export async function disconnectBridge(widgetId: string): Promise<void> {
  const record = await getBridgeConnection(widgetId);
  if (record) {
    try {
      await bridgeFetch(record.url, '/v1/session', {
        method: 'DELETE',
        body: JSON.stringify({ session: record.session }),
      });
    } catch {
      // Bridge unreachable; the session will age out server-side.
    }
  }
  await clearBridgeConnection(widgetId);
  await cancelBridgePairing(widgetId);
}
