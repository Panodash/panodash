/**
 * Environment configuration for the reference bridge. Everything is checked
 * before the server listens: a bridge that starts with a half-read
 * configuration fails in ways that only show up as broken connections.
 */
import { resolve } from 'node:path';
import { GOOGLE_PROVIDER_IDS, resolveTlsGroups, type TlsGroupPolicy, type TrustProxy } from '@panodash/bridge-core';

export type Env = Record<string, string | undefined>;

export interface BridgeAppConfig {
  port: number;
  baseUrl: string;
  storeFile?: string;
  trustProxy?: TrustProxy;
  /** Exact extension redirect origins to serve; unset serves any extension. */
  allowedExtensionRedirects?: string[];
  /** Key exchange groups offered to providers, or `system` for the runtime default. */
  tlsGroups: string;
  /** Settings that are allowed but that an operator should know about. */
  warnings: string[];
}

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConfigError';
  }
}

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);
const PROVIDER_CREDENTIALS = [
  ['WHOOP_CLIENT_ID', 'WHOOP_CLIENT_SECRET'],
  ['WITHINGS_CLIENT_ID', 'WITHINGS_CLIENT_SECRET'],
  ['GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET'],
  ['GMAIL_CLIENT_ID', 'GMAIL_CLIENT_SECRET'],
] as const;
const KNOWN_GOOGLE_SERVICES = new Set(GOOGLE_PROVIDER_IDS);

function parsePort(raw: string | undefined): number {
  if (raw === undefined || raw === '') return 8787;
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new ConfigError('PORT must be an integer between 1 and 65535');
  }
  return port;
}

function parseBaseUrl(raw: string | undefined, port: number): string {
  if (raw === undefined || raw === '') return `http://localhost:${port}`;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new ConfigError('BRIDGE_BASE_URL must be an absolute URL');
  }
  const loopback = LOOPBACK_HOSTS.has(url.hostname);
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) {
    throw new ConfigError('BRIDGE_BASE_URL must use https (http is allowed only for localhost)');
  }
  if (url.username || url.password || url.search || url.hash) {
    throw new ConfigError('BRIDGE_BASE_URL must not contain credentials, a query string, or a fragment');
  }
  return url.origin + url.pathname.replace(/\/+$/, '');
}

function parseTrustProxy(raw: string | undefined): TrustProxy | undefined {
  const value = (raw ?? '').trim().toLowerCase();
  if (value === '' || value === '0' || value === 'false') return undefined;
  if (value === 'true') return 1;
  if (/^\d+$/.test(value)) {
    const hops = Number(value);
    if (hops > 10) throw new ConfigError('BRIDGE_TRUST_PROXY must be at most 10 proxies');
    return hops;
  }
  if (/^[a-z][a-z0-9-]*$/.test(value)) return { header: value };
  throw new ConfigError('BRIDGE_TRUST_PROXY must be a proxy count or a header name');
}

/** Comma-separated extension ids or redirect origins. */
function parseAllowedRedirects(raw: string | undefined): string[] | undefined {
  const entries = (raw ?? '')
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean);
  if (entries.length === 0) return undefined;
  return entries.map((entry) => {
    if (/^[a-p]{32}$/.test(entry)) return `https://${entry}.chromiumapp.org`;
    let url: URL;
    try {
      url = new URL(entry);
    } catch {
      throw new ConfigError(
        'BRIDGE_ALLOWED_EXTENSION_REDIRECTS entries must be extension ids or origins such as https://<id>.chromiumapp.org',
      );
    }
    const loopback = url.protocol === 'http:' && url.hostname === 'localhost';
    if (entry.replace(/\/+$/, '') !== url.origin || (url.protocol !== 'https:' && !loopback)) {
      throw new ConfigError(
        'BRIDGE_ALLOWED_EXTENSION_REDIRECTS entries must be bare https origins (or http://localhost) with no path',
      );
    }
    return url.origin;
  });
}

function parseTlsGroups(raw: string | undefined): TlsGroupPolicy {
  try {
    return resolveTlsGroups(raw);
  } catch (err) {
    throw new ConfigError(`BRIDGE_TLS_GROUPS is invalid: ${err instanceof Error ? err.message : 'unknown error'}`);
  }
}

export function loadConfig(env: Env): BridgeAppConfig {
  const port = parsePort(env.PORT);
  const baseUrl = parseBaseUrl(env.BRIDGE_BASE_URL, port);
  const trustProxy = parseTrustProxy(env.BRIDGE_TRUST_PROXY);
  const allowedExtensionRedirects = parseAllowedRedirects(env.BRIDGE_ALLOWED_EXTENSION_REDIRECTS);
  const storeFile = env.BRIDGE_STORE_FILE ? resolve(env.BRIDGE_STORE_FILE) : undefined;
  const tls = parseTlsGroups(env.BRIDGE_TLS_GROUPS);

  let configured = 0;
  for (const [idKey, secretKey] of PROVIDER_CREDENTIALS) {
    if (!!env[idKey] !== !!env[secretKey]) {
      throw new ConfigError(`${idKey} and ${secretKey} must be set together`);
    }
    if (env[idKey]) configured += 1;
  }
  if (env.GOOGLE_SERVICES) {
    const unknown = env.GOOGLE_SERVICES.split(',')
      .map((entry) => entry.trim())
      .filter((entry) => entry && !KNOWN_GOOGLE_SERVICES.has(entry));
    if (unknown.length > 0) {
      throw new ConfigError(`GOOGLE_SERVICES contains unknown Google provider(s): ${unknown.join(', ')}`);
    }
  }
  if (configured === 0) {
    throw new ConfigError(
      'No providers configured. Set e.g. GOOGLE_CLIENT_ID + GOOGLE_CLIENT_SECRET or WHOOP_CLIENT_ID + WHOOP_CLIENT_SECRET (see apps/bridge/README.md)',
    );
  }

  const warnings: string[] = [];
  const production = baseUrl.startsWith('https:');
  if (production && !storeFile) {
    warnings.push('BRIDGE_STORE_FILE is not set: sessions live in memory and every restart disconnects all users');
  }
  if (production && !trustProxy) {
    warnings.push(
      'BRIDGE_TRUST_PROXY is not set: behind a reverse proxy every user shares one rate-limit bucket',
    );
  }
  if (production && !allowedExtensionRedirects) {
    warnings.push(
      'BRIDGE_ALLOWED_EXTENSION_REDIRECTS is not set: any Chrome extension can start connections through this bridge',
    );
  }
  warnings.push(...tls.warnings.map((warning) => `BRIDGE_TLS_GROUPS: ${warning}`));
  return { port, baseUrl, storeFile, trustProxy, allowedExtensionRedirects, tlsGroups: tls.groups, warnings };
}
