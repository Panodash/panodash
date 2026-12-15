/**
 * Environment configuration for the reference bridge. Everything is checked
 * before the server listens: a bridge that starts with a half-read
 * configuration fails in ways that only show up as broken connections.
 */
import { resolve } from 'node:path';
import type { TrustProxy } from '@panodash/bridge-core';

export type Env = Record<string, string | undefined>;

export interface BridgeAppConfig {
  port: number;
  baseUrl: string;
  storeFile?: string;
  trustProxy?: TrustProxy;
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
] as const;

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

export function loadConfig(env: Env): BridgeAppConfig {
  const port = parsePort(env.PORT);
  const baseUrl = parseBaseUrl(env.BRIDGE_BASE_URL, port);
  const trustProxy = parseTrustProxy(env.BRIDGE_TRUST_PROXY);
  const storeFile = env.BRIDGE_STORE_FILE ? resolve(env.BRIDGE_STORE_FILE) : undefined;

  let configured = 0;
  for (const [idKey, secretKey] of PROVIDER_CREDENTIALS) {
    if (!!env[idKey] !== !!env[secretKey]) {
      throw new ConfigError(`${idKey} and ${secretKey} must be set together`);
    }
    if (env[idKey]) configured += 1;
  }
  if (configured === 0) {
    throw new ConfigError(
      'No providers configured. Set e.g. WHOOP_CLIENT_ID + WHOOP_CLIENT_SECRET (see apps/bridge/README.md)',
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
  return { port, baseUrl, storeFile, trustProxy, warnings };
}
