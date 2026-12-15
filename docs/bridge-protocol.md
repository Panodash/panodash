# Bridge protocol

This document is the compatibility contract between the Panodash extension and any OAuth bridge. A self-hosted or third-party implementation that follows this contract can be used without a special extension build. `tests/bridge.test.ts` and `tests/bridge-v2.test.ts` are the executable conformance suites for the reference implementation.

There are two versions of the connect flow. Both end with the same session handle, and `POST /v1/token` and `DELETE /v1/session` serve sessions from either:

- **v1** returns the session handle when the flow starts and confirms it in the redirect back to the extension.
- **v2** adds PKCE, so the handle is never placed in a URL, and optional pairing with an operator account before the provider is involved. See [Protocol v2](#protocol-v2).

A bridge states what it supports in `GET /v1/providers`. The reference bridge serves both.

All responses are JSON unless an OAuth callback redirects to the extension. JSON responses must use `Cache-Control: no-store`. Production bridge and activation URLs must use HTTPS; localhost HTTP is permitted for development.

## Endpoints

| Endpoint | Successful response |
| --- | --- |
| `GET /healthz` | `200 { "ok": true }` |
| `GET /v1/providers` | `200 { "providers": ["provider-id"], "protocols": [1, 2], "pairing": "none" }` |
| `POST /v1/auth/:provider/start` | `200 { "authUrl": "...", "session": "..." }` |
| `GET /v1/auth/:provider/callback` | `302` to the bound extension redirect with `bridge=ok&session=...` or `bridge=error&message=...` |
| `POST /v1/token` | `200 { "accessToken": "...", "expiresAt": 0, "provider": "..." }` |
| `DELETE /v1/session` | `200 { "ok": true }` |

`POST /v1/auth/:provider/start` accepts `{ "extensionRedirect": "..." }`. Redirects must be a Chrome identity URL under `*.chromiumapp.org`, or localhost during development. A bridge may narrow this to the exact extension origins it serves and answer `400` to any other. `POST /v1/token` and `DELETE /v1/session` accept `{ "session": "..." }`.

`DELETE /v1/session` deletes the session and its refresh token, whether or not the session exists. A bridge should then revoke the grant at the provider where the provider supports it; the response does not wait on, or report, the outcome.

A bridge may also serve `GET /readyz` (`200 { "ok": true }` or `503 { "ok": false }`) for its own load balancer. The extension does not call it.

Session handles are bearer credentials. Implementations must generate high-entropy, unguessable values, avoid logging them, and return `401`, `404`, or `410` when the extension must discard a connection.

`protocols` lists the connect-flow versions the bridge serves; a response without it means v1 only. `pairing` is `"none"` or `"required"` and applies to v2.

## Temporary failures

`401`, `404`, and `410` are the only statuses that end a connection. A bridge that cannot answer for a reason unrelated to the user's grant must use a different status so the extension keeps the session:

| Status | Meaning | Client behavior |
| --- | --- | --- |
| `429` | The client is rate limited. `Retry-After` gives the wait in seconds. | Keep the session; retry later. |
| `503` | The provider is unreachable, slow, or throttling, or the bridge is temporarily unable to refresh. May carry `Retry-After` and `"code": "provider_unavailable"`. | Keep the session; retry later. |
| other `5xx` | The bridge failed. | Keep the session; retry later. |
| other `4xx` | The operator refused the request, for example `403` for a suspended account. | Keep the session; do not ask the user to reconnect. |

A bridge must delete a session and answer `401` only when the provider rejects the refresh token itself. Error bodies carry a fixed, human-readable `error`; they must not echo provider responses or internal error text.

## Optional activation response

A bridge may require operator-neutral account activation before starting OAuth or issuing a token. Either `POST /v1/auth/:provider/start` or `POST /v1/token` may return:

```json
{
  "error": "This bridge requires activation",
  "code": "activation_required",
  "activationUrl": "https://bridge.example.com/activate"
}
```

Use HTTP `402`. The extension renders the message and activation link generically; it does not interpret plans, prices, billing providers, or entitlement state. After activation, the user retries the connection or refresh. Any bridge operator, including a nonprofit or cost-sharing cooperative, may use the same response.

The reference server exposes an optional `authorizeSession` hook for this decision. The hook may also refuse with any other `4xx` or `5xx` status and a JSON body of the operator's choosing, subject to the status meanings above. Without the hook, every valid session is authorized and the self-hosted behavior is unchanged.

## Protocol v2

v2 changes how a connection is made, not how it is used afterwards.

```mermaid
sequenceDiagram
    participant Ext as Extension
    participant Bridge
    participant Page as Operator account page
    participant Prov as Provider
    Note over Ext,Page: Only when pairing is required
    Ext->>Bridge: POST /v2/pairings { provider, codeChallenge }
    Bridge-->>Ext: { pairing, verificationUrl, userCode, expiresAt }
    Ext->>Page: open verificationUrl in a normal tab
    Page->>Bridge: approve for the signed-in account
    Note over Ext,Prov: Always
    Ext->>Bridge: POST /v2/auth/:provider/start { extensionRedirect, codeChallenge, pairing? }
    Bridge-->>Ext: { authUrl }
    Ext->>Prov: consent in the browser's auth window
    Prov->>Bridge: GET /v1/auth/:provider/callback
    Bridge-->>Ext: redirect with bridge=ok&code=...
    Ext->>Bridge: POST /v2/auth/complete { code, codeVerifier }
    Bridge-->>Ext: { session, provider }
```

| Endpoint | Successful response |
| --- | --- |
| `POST /v2/pairings` | `200 { "pairing": "...", "verificationUrl": "...", "userCode": "ABCD-2345", "expiresAt": 0 }` |
| `POST /v2/auth/:provider/start` | `200 { "authUrl": "..." }` |
| `GET /v1/auth/:provider/callback` | `302` to the bound extension redirect with `bridge=ok&code=...` or `bridge=error&message=...` |
| `POST /v2/auth/complete` | `200 { "session": "...", "provider": "..." }` |

### PKCE

The extension generates a random `codeVerifier` (43 to 128 characters from `A-Z a-z 0-9 - . _ ~`) and sends `codeChallenge`, the base64url SHA-256 of it, as in RFC 7636 `S256`. The provider callback URL is the same one v1 uses, because a provider application registers a single callback. For a flow started through v2, the bridge redirects to the extension with a one-time `code` instead of a session handle.

`POST /v2/auth/complete` exchanges that code and the verifier for the session handle. A code is valid for two minutes and for one attempt. A bridge must answer `400` with `"code": "invalid_code"` for a code that is unknown, used, expired, or presented with the wrong verifier, and must delete the session and revoke the provider grant when a known code fails, since that session can no longer be delivered to anyone.

### Pairing

A bridge whose `pairing` is `"required"` links each new connection to an account with its operator before the provider is involved, in an ordinary browser tab where the user can sign in, sign up, or pay.

`POST /v2/pairings` accepts `{ "provider": "...", "codeChallenge": "..." }` and returns:

| Field | Purpose |
| --- | --- |
| `pairing` | A secret handle the extension keeps and later sends to `start`. It must not appear in any URL. |
| `verificationUrl` | The operator's page, to open in a normal tab. It carries a different token, which identifies the pairing to that page and cannot be turned into the handle. Must be HTTPS (localhost HTTP is permitted for development). |
| `userCode` | A short code. The extension shows it, and so does the operator's page, so the user can see that both belong to the same attempt before confirming. |
| `expiresAt` | When the pairing stops being usable, in milliseconds since the epoch. |

The extension then calls `POST /v2/auth/:provider/start` with the same `codeChallenge` and the `pairing` handle. Until the user has finished on the operator's page, the bridge answers `409`:

| Status | `code` | Meaning | Client behavior |
| --- | --- | --- | --- |
| `409` | `pairing_pending` | The user has not confirmed yet. | Keep the pairing; let the user try again. |
| `403` | `pairing_denied` | The operator's page declined. | Discard the pairing. |
| `410` | `pairing_expired` | The pairing is unknown, expired, or already produced a session. | Discard the pairing; start over. |
| `400` | `pairing_required` | The bridge requires pairing and none was sent. | Create a pairing first. |
| `400` | `pairing_mismatch` | The pairing was created for another provider or `codeChallenge`. | Discard the pairing. |
| `400`, `404` | `pairing_not_supported` | The bridge does not use pairing. | Call `start` without one. |

An approved pairing can start the flow more than once, so a consent window the user closed can be reopened, but it yields at most one session. `start` may also return `402 activation_required` or another refusal, exactly as in v1; the pairing stays usable.

A bridge that requires pairing answers v1's `POST /v1/auth/:provider/start` with `402 activation_required` and an `activationUrl` that tells the user to update the extension, or with `426` and `"code": "client_update_required"`. Sessions created earlier through v1 keep working.

## Compatibility policy

Fields may be added to responses. Clients must ignore unknown fields. Removing or changing existing fields, status semantics, redirect validation, or token-custody behavior requires a new protocol version. Built-in provider OAuth adapters and the extension client remain open source and must not special-case a Panodash-operated bridge.
