# Hosted bridge boundary

A paid hosted bridge sells custody and operations, not exclusive dashboard features. Self-hosters using their own provider credentials must be able to use the same providers and extension behavior.

## Kept open in this repository

- the complete reference bridge in `apps/bridge`;
- the versioned bridge protocol and conformance tests;
- the extension-side bridge client with no preferred host or hidden service URL;
- built-in and future provider OAuth adapters;
- the store interface, including the refresh lease that lets several instances share one store, and the conformance checks for implementations of it;
- the optional `authorizeSession` policy seam, the extension redirect allowlist, readiness and metrics hooks, and upstream revocation on disconnect;
- the provider-neutral `activation_required` response and UI;
- protocol v2: PKCE-bound connection, and pairing with an operator account through `approvePairing`, `denyPairing`, and `readPairing`;
- security fixes that affect the shared OAuth or session implementation.

## Kept in private service repositories

- billing, plans, quotas, invoices, and entitlement decisions;
- account linkage, email, and activation web pages;
- production database adapters, envelope encryption, key rotation, and backup implementation;
- infrastructure, secrets management, monitoring, incident runbooks, and abuse controls;
- registered provider applications, credentials, quota agreements, and approval material;
- administrative and support tools;
- aggregate operational analytics limited to service and connection activity.

The hosted service should import or build on the open bridge core and inject private storage and authorization implementations. Everything it needs is a parameter of `createBridgeHandler`: a `Store`, `authorizeSession`, `pairing`, `allowedExtensionRedirects`, `readinessCheck`, `onError`, and `onEvent`. `revokeSession` gives its cleanup jobs the same teardown that disconnect uses. It should not maintain a fork of the OAuth protocol logic, and the extension must treat it as an ordinary user-selected bridge URL.

## How an account is linked to a connection

The extension has no account system and must not grow one. A hosted bridge instead sets `pairing.verificationUrl` to a page on its own site. For each new connection the extension asks the bridge for a pairing, opens that page in an ordinary tab, and shows a short code. The page authenticates the user however the operator likes, shows the same code, and after an explicit confirmation calls `approvePairing(deps, token, subject)` with its own reference to the account. The bridge stores that `subject` on the session and passes it to `authorizeSession` on every token request, which is where a lapsed subscription is refused.

The page is the operator's responsibility and belongs in the private repository. It must:

- authenticate the user itself; the token in the URL only identifies the pairing;
- show `userCode` from `readPairing` and tell the user to continue only if the extension shows the same code, since a link to this page can be sent to someone else;
- approve from a CSRF-protected `POST`, never on page load;
- send `Referrer-Policy: no-referrer` and keep the token out of its logs and analytics.

To see the whole flow without a provider account or a hosted service, run `npm run bridge:pairing-demo` and point an unpacked build of the extension at `http://localhost:8787`. `scripts/pairing-demo-bridge.ts` is a bridge with pairing on, a stand-in operator page, and a fake WHOOP. Its page skips every requirement above and is for development only.

Panodash remains MIT-licensed. Competing operators may host the code, but the trademark policy governs use of the Panodash name and visual identity.
