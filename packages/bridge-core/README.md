# `@panodash/bridge-core`

Provider-neutral OAuth bridge protocol and provider adapters for
Panodash-compatible bridges.

The package contains the reusable HTTP server, protocol validation, WHOOP and
Withings adapters, and asynchronous storage and authorization contracts. It
does not include billing, user accounts, infrastructure, or a production
database.

## Install

```bash
npm install @panodash/bridge-core
```

Node.js 22 or newer is required.

## Use

```ts
import {
  createBridgeServer,
  loadProviders,
  type Store,
} from '@panodash/bridge-core';

const providers = loadProviders(process.env);
const store: Store = createYourStore();

createBridgeServer({
  baseUrl: 'https://bridge.example.com',
  providers,
  store,
}).listen(8787);
```

`Store` is asynchronous so operators can use Postgres or another durable
database. Refresh tokens are sensitive credentials; production adapters should
encrypt them at the application layer and keep encryption keys outside the
database.

Hosted operators can inject an authorization policy:

```ts
createBridgeServer({
  baseUrl,
  providers,
  store,
  authorizeSession: async ({ phase, provider, session }) => {
    const activationUrl = await authorize({ phase, provider, session });
    return activationUrl
      ? { authorized: false, activationUrl }
      : { authorized: true };
  },
});
```

## Operating behind a proxy, and failures

```ts
createBridgeServer({
  baseUrl,
  providers: loadProviders(process.env, { timeoutMs: 8_000 }),
  store,
  trustProxy: 1,
  onError: (error, { route }) => logger.error({ route, error: redact(error) }),
});
```

- `trustProxy` tells the rate limiter where the client address is: a count
  of trusted proxies (the client is that entry from the right of
  `X-Forwarded-For`) or `{ header }` for a header your edge overwrites. Pass
  `rateLimitPerMinute: Infinity` to rate limit only at the edge.
- `onError` receives every failure the bridge hides from clients. The default
  logs one line with the error name and message.
- Provider adapters throw `ProviderError`. Only `kind: 'invalid_grant'`
  deletes a session; every other failure keeps it and answers `503`. A custom
  `BridgeProvider` must throw `new ProviderError('invalid_grant', …)` to
  signal a dead grant.
- One refresh runs per session at a time within a process.

Authorization policies return a promise so hosted implementations can query
accounts, entitlements, or another external policy service without blocking
the bridge runtime.

The complete file-backed reference application is available in
[`apps/bridge`](https://github.com/Panodash/panodash/tree/main/apps/bridge).
The protocol is documented in
[`docs/bridge-protocol.md`](https://github.com/Panodash/panodash/blob/main/docs/bridge-protocol.md).

## License

MIT
