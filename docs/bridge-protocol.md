# Bridge protocol v1

This document is the compatibility contract between the Panodash extension and any OAuth bridge. A self-hosted or third-party implementation that follows this contract can be used without a special extension build. `tests/bridge.test.ts` is the executable conformance suite for the reference implementation.

All responses are JSON unless an OAuth callback redirects to the extension. JSON responses must use `Cache-Control: no-store`. Production bridge and activation URLs must use HTTPS; localhost HTTP is permitted for development.

## Endpoints

| Endpoint | Successful response |
| --- | --- |
| `GET /healthz` | `200 { "ok": true }` |
| `GET /v1/providers` | `200 { "providers": ["provider-id"] }` |
| `POST /v1/auth/:provider/start` | `200 { "authUrl": "...", "session": "..." }` |
| `GET /v1/auth/:provider/callback` | `302` to the bound extension redirect with `bridge=ok&session=...` or `bridge=error&message=...` |
| `POST /v1/token` | `200 { "accessToken": "...", "expiresAt": 0, "provider": "..." }` |
| `DELETE /v1/session` | `200 { "ok": true }` |

`POST /v1/auth/:provider/start` accepts `{ "extensionRedirect": "..." }`. Redirects must be a Chrome identity URL under `*.chromiumapp.org`, or localhost during development. A bridge may narrow this to the exact extension origins it serves and answer `400` to any other. `POST /v1/token` and `DELETE /v1/session` accept `{ "session": "..." }`.

`DELETE /v1/session` deletes the session and its refresh token, whether or not the session exists. A bridge should then revoke the grant at the provider where the provider supports it; the response does not wait on, or report, the outcome.

A bridge may also serve `GET /readyz` (`200 { "ok": true }` or `503 { "ok": false }`) for its own load balancer. The extension does not call it.

Session handles are bearer credentials. Implementations must generate high-entropy, unguessable values, avoid logging them, and return `401`, `404`, or `410` when the extension must discard a connection.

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

## Compatibility policy

Fields may be added to v1 responses. Clients must ignore unknown fields. Removing or changing existing fields, status semantics, redirect validation, or token-custody behavior requires a new protocol version. Built-in provider OAuth adapters and the extension client remain open source and must not special-case a Panodash-operated bridge.
