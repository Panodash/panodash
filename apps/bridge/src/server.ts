/**
 * Panodash reference OAuth bridge.
 *
 * The reusable protocol and provider implementation lives in
 * `@panodash/bridge-core`; this entry point only starts the app, and stops
 * it cleanly when the platform asks.
 */
import { applyTlsGroups } from '@panodash/bridge-core';
import { closeGracefully, createApp, type BridgeApp } from './app.ts';

/** Longer than one provider call, shorter than a platform's kill timeout. */
const SHUTDOWN_GRACE_MS = 10_000;

function start(): BridgeApp {
  try {
    return createApp(process.env);
  } catch (err) {
    console.error(`Refusing to start: ${err instanceof Error ? err.message : 'unknown error'}`);
    process.exit(1);
  }
}

const app = start();
for (const warning of app.config.warnings) console.warn(`Warning: ${warning}`);
applyTlsGroups(app.config.tlsGroups);

app.server.on('error', (err) => {
  console.error(`Bridge server failed: ${err.message}`);
  process.exit(1);
});
app.server.listen(app.config.port, () => {
  console.log(
    `Panodash auth bridge on ${app.config.baseUrl} (providers: ${app.providerIds.join(', ')}; outbound TLS groups: ${app.config.tlsGroups})`,
  );
});

let stopping = false;
for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.on(signal, () => {
    if (stopping) return;
    stopping = true;
    console.log(`${signal} received — finishing in-flight requests`);
    void closeGracefully(app.server, SHUTDOWN_GRACE_MS).then((outcome) => {
      if (outcome === 'forced') console.error('Shutdown grace period ended with requests still running');
      process.exit(outcome === 'drained' ? 0 : 1);
    });
  });
}
