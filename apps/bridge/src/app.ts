/**
 * Wires environment configuration to the bridge core and the reference
 * JSON store. Kept apart from the process entry point so it can be
 * exercised without spawning a process.
 */
import type { Server } from 'node:http';
import { createBridgeServer, loadProviders } from '@panodash/bridge-core';
import { loadConfig, type BridgeAppConfig, type Env } from './config.ts';
import { createStore } from './store.ts';

export interface BridgeApp {
  config: BridgeAppConfig;
  providerIds: string[];
  server: Server;
}

/** Throws `ConfigError` or `StoreCorruptError`; the caller must not start. */
export function createApp(env: Env): BridgeApp {
  const config = loadConfig(env);
  const providers = loadProviders(env);
  const store = createStore(config.storeFile);
  const server = createBridgeServer({
    baseUrl: config.baseUrl,
    providers,
    store,
    trustProxy: config.trustProxy,
    allowedExtensionRedirects: config.allowedExtensionRedirects,
  });
  return { config, providerIds: [...providers.keys()], server };
}

/**
 * Stop accepting connections and let in-flight requests finish — a token
 * refresh that is cut off after the provider rotated the refresh token
 * would lose the only copy of the new one. Past the grace period the
 * remaining connections are dropped.
 */
export function closeGracefully(server: Server, graceMs: number): Promise<'drained' | 'forced'> {
  return new Promise((resolve) => {
    // A keep-alive connection only becomes idle once its request finishes,
    // and nothing closes it then, so keep sweeping until the server is done.
    const sweep = setInterval(() => server.closeIdleConnections(), 50);
    const timer = setTimeout(() => {
      clearInterval(sweep);
      server.closeAllConnections();
      resolve('forced');
    }, graceMs);
    server.close(() => {
      clearInterval(sweep);
      clearTimeout(timer);
      resolve('drained');
    });
  });
}
