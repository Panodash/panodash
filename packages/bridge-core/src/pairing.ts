/**
 * Protocol v2 pairing and PKCE helpers, and the functions an operator's
 * account page calls to resolve a pairing.
 *
 * Three values name one pairing, each derived one way from the previous:
 *
 *   handle (extension only)  ->  verification token (in the URL)  ->  store id
 *
 * so the page a user opens can approve the pairing but cannot use it, and
 * the store can find it but can do neither.
 */
import { createHash, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';
import type { PairingRecord, Store } from './store.js';

export interface PairingConfig {
  /**
   * The page where the user signs in to the operator's service and
   * confirms the connection. A string gets the verification token appended
   * as its `token` query parameter; a function builds the URL itself.
   * Must be https (or localhost during development).
   *
   * The token only identifies the pairing. The page must authenticate the
   * user itself, show `userCode` for them to compare with the extension,
   * and call `approvePairing` from a CSRF-protected POST, never on load.
   */
  verificationUrl: string | ((input: { token: string; provider: string }) => string);
  /** How long the user has to finish, sign-up and payment included.
   * Defaults to 30 minutes. */
  ttlMs?: number;
  /** Where to send extensions that only speak protocol v1, which cannot
   * pair. They get `402 activation_required` with this link; without it,
   * `426` with a message asking the user to update. */
  updateUrl?: string;
}

export const DEFAULT_PAIRING_TTL_MS = 30 * 60 * 1000;

const CHALLENGE = /^[A-Za-z0-9_-]{43}$/;
const VERIFIER = /^[A-Za-z0-9\-._~]{43,128}$/;
/** No 0/O, 1/I/L, or vowels that could spell something. */
const USER_CODE_ALPHABET = 'BCDFGHJKMNPQRSTVWXZ23456789';

function digest(label: string, value: string): string {
  return createHash('sha256').update(`${label}:${value}`).digest('base64url');
}

export function randomId(bytes: number): string {
  return randomBytes(bytes).toString('base64url');
}

export function verificationTokenFor(handle: string): string {
  return digest('panodash-pairing-verification', handle);
}

export function pairingIdFor(verificationToken: string): string {
  return digest('panodash-pairing-id', verificationToken);
}

/** One-time codes are stored under a hash, like every other secret that
 * is redeemed for a session. */
export function authCodeKey(code: string): string {
  return digest('panodash-auth-code', code);
}

export function newUserCode(): string {
  let code = '';
  for (let i = 0; i < 8; i += 1) {
    code += USER_CODE_ALPHABET[randomInt(USER_CODE_ALPHABET.length)];
  }
  return `${code.slice(0, 4)}-${code.slice(4)}`;
}

export function isCodeChallenge(value: unknown): value is string {
  return typeof value === 'string' && CHALLENGE.test(value);
}

/** RFC 7636 S256. False for a verifier outside the RFC's alphabet. */
export function verifierMatches(codeVerifier: unknown, codeChallenge: string): boolean {
  if (typeof codeVerifier !== 'string' || !VERIFIER.test(codeVerifier)) return false;
  const expected = Buffer.from(codeChallenge);
  const actual = Buffer.from(createHash('sha256').update(codeVerifier).digest('base64url'));
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}

function isSafeWebUrl(url: URL): boolean {
  return url.protocol === 'https:' || (url.protocol === 'http:' && url.hostname === 'localhost');
}

/** Throws at construction rather than on a user's first connect. */
export function validatePairingConfig(config: PairingConfig): void {
  for (const [name, value] of [
    ['verificationUrl', typeof config.verificationUrl === 'string' ? config.verificationUrl : undefined],
    ['updateUrl', config.updateUrl],
  ] as const) {
    if (value === undefined) continue;
    let url: URL;
    try {
      url = new URL(value);
    } catch {
      throw new Error(`pairing.${name} must be an absolute URL`);
    }
    if (!isSafeWebUrl(url)) throw new Error(`pairing.${name} must use https (or localhost for development)`);
  }
  if (config.ttlMs !== undefined && !(config.ttlMs > 0)) {
    throw new Error('pairing.ttlMs must be a positive number of milliseconds');
  }
}

export function buildVerificationUrl(config: PairingConfig, token: string, provider: string): string {
  let url: URL;
  if (typeof config.verificationUrl === 'function') {
    url = new URL(config.verificationUrl({ token, provider }));
    if (!isSafeWebUrl(url)) {
      throw new Error('pairing.verificationUrl must use https (or localhost for development)');
    }
  } else {
    url = new URL(config.verificationUrl);
    url.searchParams.set('token', token);
  }
  return url.toString();
}

/** What an operator's page may know about a pairing. */
export interface PairingView {
  provider: string;
  userCode: string;
  status: PairingRecord['status'] | 'expired';
  expiresAt: number;
}

function view(record: PairingRecord, now: number): PairingView {
  return {
    provider: record.provider,
    userCode: record.userCode,
    status: record.expiresAt <= now ? 'expired' : record.status,
    expiresAt: record.expiresAt,
  };
}

/**
 * Look up the pairing a verification URL refers to, to render the
 * confirmation page. Undefined for a token the bridge never issued or has
 * already forgotten.
 */
export async function readPairing(
  deps: { store: Store },
  verificationToken: string,
): Promise<PairingView | undefined> {
  const record = await deps.store.getPairing(pairingIdFor(verificationToken));
  return record ? view(record, Date.now()) : undefined;
}

/**
 * Approve a pairing on behalf of `subject`, the operator's reference to
 * the signed-in account. The session the extension then creates carries
 * that subject, and `authorizeSession` receives it.
 *
 * Returns whether this call approved it: false when the token is unknown,
 * the pairing expired, or it was already approved or denied.
 */
export async function approvePairing(
  deps: { store: Store },
  verificationToken: string,
  subject: string,
): Promise<boolean> {
  if (typeof subject !== 'string' || subject === '') {
    throw new Error('approvePairing needs the subject that owns the connection');
  }
  return deps.store.approvePairing(pairingIdFor(verificationToken), subject, Date.now());
}

/** Refuse a pairing, so the extension can stop waiting. Same result
 * convention as `approvePairing`. */
export async function denyPairing(deps: { store: Store }, verificationToken: string): Promise<boolean> {
  return deps.store.denyPairing(pairingIdFor(verificationToken), Date.now());
}
