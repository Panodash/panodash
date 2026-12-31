# Self-hosting the OAuth bridge

The bridge is needed only for providers that require a confidential OAuth
client. It is intentionally independent of the extension. The reference
application uses the dependency-free `@panodash/bridge-core` package.

## Requirements

- Node.js 24 or newer, or Docker;
- a public HTTPS origin;
- OAuth applications registered with each provider;
- durable private storage if sessions must survive restarts.

## Local run

From the repository root:

```bash
npm ci
WHOOP_CLIENT_ID=... WHOOP_CLIENT_SECRET=... npm run bridge
```

Set `BRIDGE_BASE_URL` to the public origin in production. Use `BRIDGE_STORE_FILE` for a persistent JSON store; the file contains refresh tokens and should live on an encrypted volume with access limited to the bridge process.

## Docker

```bash
docker build -f apps/bridge/Dockerfile -t panodash-bridge .
docker run --restart unless-stopped -p 8787:8787 \
  -e BRIDGE_BASE_URL=https://bridge.example.com \
  -e BRIDGE_STORE_FILE=/data/sessions.json \
  -e BRIDGE_TRUST_PROXY=1 \
  -e WHOOP_CLIENT_ID=... \
  -e WHOOP_CLIENT_SECRET=... \
  -v panodash-bridge-data:/data \
  panodash-bridge
```

The container runs as an unprivileged user (uid 1000). The image owns `/data`, so a new named volume is writable; a bind mount or platform disk must be writable by uid 1000, or the bridge refuses to start.

Terminate TLS at a reverse proxy (see [TLS and cryptography](#tls-and-cryptography)), forward only to the bridge's private port, and monitor `GET /healthz`. Rotating provider client secrets does not remove stored refresh tokens; revoking a provider app or deleting the store invalidates connections.

Provider-specific variables and endpoints are listed in [../apps/bridge/README.md](../apps/bridge/README.md).

## Startup checks

The bridge checks its configuration before it listens and exits non-zero with a `Refusing to start:` line when:

- `BRIDGE_BASE_URL` is not `https` (plain `http` is accepted only for localhost);
- a provider has a client ID without its secret, or no provider is configured;
- `PORT`, `BRIDGE_TRUST_PROXY`, or `BRIDGE_ALLOWED_EXTENSION_REDIRECTS` cannot be parsed;
- `BRIDGE_TLS_GROUPS` is not a plain colon-separated list of group names, or names a group the runtime does not support;
- the session store exists but is unreadable, truncated, or not a valid store;
- the session store's directory cannot be written.

A damaged store is never replaced with an empty one. Restore it from a backup, or move it aside deliberately to start with no sessions.

## The session store

`BRIDGE_STORE_FILE` is a single JSON file. Three properties follow from that:

- **One instance only.** The file belongs to exactly one bridge process. Two instances sharing it would overwrite each other's refresh tokens. Do not scale the reference bridge horizontally; use a database-backed `Store` for that.
- **Plaintext tokens.** Refresh tokens in the file are readable by the bridge process and by anyone with access to the disk or a shell on the host. Disk encryption at rest protects a stolen disk, not a compromised host. Tell the people who connect through your bridge who operates it.
- **Atomic writes.** Each change is written to a temporary file, synced, and renamed over the store, so the file on disk is always a complete store, including while the bridge is running.

### Backup and restore

Because the file is replaced atomically, copying it at any moment yields a consistent backup. Copy it off the host on a schedule, encrypt the copy, and treat it as the secret it is.

To restore: stop the bridge, put the file back with mode `0600` and the bridge's user as owner, then start the bridge. Test this once before you rely on it.

A backup ages quickly for providers that rotate refresh tokens. WHOOP issues a new refresh token on every refresh and retires the previous one, so a restored backup revives only the sessions that have not refreshed since it was taken; the rest must reconnect from the extension.

## Running behind a reverse proxy

Rate limiting is per client address. Behind a proxy the bridge sees only the proxy's address, so every user would share one bucket of 60 requests per minute. Set `BRIDGE_TRUST_PROXY` to tell the bridge where the real client address is:

| Value | Meaning |
| --- | --- |
| a number, such as `1` | The count of proxies you control in front of the bridge. The client is that entry counted from the right of `X-Forwarded-For`. |
| a header name, such as `cf-connecting-ip` | A single-valued header that your edge always overwrites. |

Entries to the left of your own proxies in `X-Forwarded-For` are supplied by the client and can be forged, which is why the bridge counts from the right and never trusts the first entry. To find the count for a platform, log one request's `X-Forwarded-For` and count the entries from your real address to the end.

Platforms that front services with Cloudflare, Render among them, reject or overwrite a client-supplied `CF-Connecting-IP`, so `BRIDGE_TRUST_PROXY=cf-connecting-ip` is the simplest correct setting there. Confirm it against your own service before relying on it.

Leave the variable unset only when clients reach the bridge directly.

## TLS and cryptography

The bridge takes part in TLS in two directions: the reverse proxy accepts connections from the extension, and the bridge itself connects out to providers. [cryptography.md](cryptography.md) has the full inventory and the dates behind the choices below.

### Outbound: `BRIDGE_TLS_GROUPS`

`BRIDGE_TLS_GROUPS` sets the key-exchange groups the bridge offers on every outbound TLS connection.

| Value | Meaning |
| --- | --- |
| unset or empty | `X25519MLKEM768:secp384r1:secp521r1`: the hybrid post-quantum group, then P-384 and P-521. On a runtime without ML-KEM the bridge falls back to `secp384r1:secp521r1` and warns at startup. |
| `system` | The runtime's default groups, untouched. |
| a colon-separated list, such as `X25519MLKEM768:secp384r1:secp521r1:X25519` | Exactly those groups. An invalid list is a startup failure. A list that contains an elliptic curve under 384 bits without ML-KEM, such as X25519 or P-256, starts with a warning. |

A list holds group names only, as OpenSSL spells them (`secp384r1` or `P-384`), and each name must be one the runtime supports. The rest of OpenSSL's group-list syntax (`?name`, `-name`, `*name`, `/`, `DEFAULT`) and Node.js's `auto` are refused, because they would add groups that the list does not name. Use `system` for the runtime default.

The startup log line shows the policy in effect, either the list or `system`:

```
Panodash auth bridge on https://bridge.example.com (providers: whoop; outbound TLS groups: X25519MLKEM768:secp384r1:secp521r1)
```

The bridge refuses to start on a bad list. It starts with a warning when the list contains a small curve, and when the runtime has no ML-KEM:

```
Refusing to start: BRIDGE_TLS_GROUPS is invalid: TLS group "nope" is not supported by this runtime
Refusing to start: BRIDGE_TLS_GROUPS is invalid: "DEFAULT" is not a TLS group name (expected a colon-separated list such as X25519MLKEM768:secp384r1:secp521r1, or "system")
Warning: BRIDGE_TLS_GROUPS: X25519 is an elliptic curve under 384 bits without ML-KEM, and a server may select it
Warning: BRIDGE_TLS_GROUPS: this runtime does not support X25519MLKEM768, so outbound TLS offers secp384r1:secp521r1 with no post-quantum key exchange
```

The default is fail-closed. A provider that supports only X25519 or P-256 does not connect until you add its group to `BRIDGE_TLS_GROUPS`. Putting the stronger groups first is not enough to keep a weaker one unused, because the server picks the group, so add a deprecated group only for a provider that needs it and remove it when the provider no longer does.

The built-in providers work with the default: WHOOP, Withings and Google all connect with only `X25519MLKEM768:secp384r1:secp521r1` on offer.

**If a provider becomes unreachable after upgrading,** check `BRIDGE_TLS_GROUPS` first. A provider that supports none of the offered groups refuses the TLS handshake, and the bridge logs the cause:

```
[bridge] token: ProviderError: Provider endpoint refused the TLS handshake; check the key exchange groups in BRIDGE_TLS_GROUPS
```

The bridge treats this like any other failed provider call: existing sessions are kept, and the extension gets the same `503` as for a provider outage, with no TLS detail. A provider that drops the connection without a TLS alert is logged as `Provider endpoint is unreachable` instead. Run `npm run audit:tls -- --groups <list>` with your bridge's list to see whether each provider completes the handshake and which group it picks, as described below.

### Auditing what hosts negotiate

Run the audit from the repository root with Node.js 24 or newer:

```bash
npm run audit:tls
npm run audit:tls -- --strict --groups X25519MLKEM768:secp384r1:secp521r1
npm run audit:tls -- bridge.example.com
```

It connects to the default hosts of the bridge's provider endpoints (`api.prod.whoop.com`, `wbsapi.withings.net` and `oauth2.googleapis.com`) and to any extra hosts you pass as `host`, `host:port` or an `https://` URL. For each one it prints the TLS version, the negotiated group, the leaf certificate's key and the algorithm that signed it.

| Option | Effect |
| --- | --- |
| `--groups <list>` | Offer only these groups, colon-separated as in `BRIDGE_TLS_GROUPS`, instead of the runtime's default. The audit does not read `BRIDGE_TLS_GROUPS`, so pass your bridge's list here to see what the bridge will negotiate. |
| `--strict` | Exit `1` unless every host negotiates an ML-KEM group or an elliptic-curve group of 384 bits or more. A smaller curve, finite-field Diffie-Hellman, a static RSA key exchange, a group the runtime cannot name, and a handshake that does not complete all fail. |

Without `--strict` the exit code is `0` whatever the hosts negotiate. An unknown option, an argument that is not a host, or a group list the runtime does not accept exits `2`.

On Node.js 22.23 the hybrid group and the leaf signature print as `unknown`, and `--strict` then fails every host that negotiates the hybrid group.

### Inbound: the reverse proxy

The bridge serves plain HTTP, so the proxy decides what the extension negotiates:

- the proxy must offer TLS 1.3 with the `X25519MLKEM768` group;
- prefer an RSA 3072 or P-384 certificate over a P-256 one.

Pass your bridge's hostname to `npm run audit:tls` to check: the `PROTOCOL`, `GROUP` and `LEAF KEY` columns show what the proxy negotiated and the certificate it presented.

## Deploying on a platform with a persistent disk

- Run exactly one instance, on a paid plan that does not sleep or lose its disk.
- Mount the disk at the directory that holds `BRIDGE_STORE_FILE`, for example `/data`.
- Point the platform's health check at `/healthz`. It reports process liveness only and is never rate limited.
- Expect a short outage on every deploy: a disk can be attached to one instance at a time, so the platform stops the old instance before it starts the new one.
- Let the platform send `SIGTERM`. The bridge stops accepting connections, finishes in-flight requests for up to ten seconds, and exits `0`.
- Deploy only commits that passed CI.

## Limiting which extensions can connect

Out of the box the bridge starts a connection for any Chrome extension that asks, so anyone who learns its URL can run OAuth through your provider applications and consume their quota. Set `BRIDGE_ALLOWED_EXTENSION_REDIRECTS` to the extension IDs you serve, separated by commas:

```bash
BRIDGE_ALLOWED_EXTENSION_REDIRECTS=abcdefghijklmnopabcdefghijklmnop
```

The ID is on `chrome://extensions`. The published Panodash extension and an unpacked development build have different IDs; list each one you use. Once the variable is set, every other extension and localhost are refused unless listed (`http://localhost:5173` is a valid entry). The bridge warns at startup when a public `BRIDGE_BASE_URL` has no allowlist.

## Disconnecting and revocation

When someone disconnects a widget, the bridge deletes the session and then revokes the authorization at the provider, so it also disappears from the provider's list of connected apps. If the provider cannot be reached the session is still deleted and the failure is logged.

For WHOOP, the bridge does not know which WHOOP account a session belongs to. Set `WHOOP_IDENTIFY_USERS=true` only if you need that, for example to act on WHOOP's deauthorization webhooks. It adds the `read:profile` scope, which people see on the consent screen and which also covers their name and email; the bridge stores the numeric user ID alone. Withings returns its user ID with every token and the bridge stores it, because Withings revocation requires it.

## When a provider is unavailable

A provider outage, timeout, or throttling does not disconnect anyone. The bridge keeps the session, answers `503` with `Retry-After`, and the extension shows a retryable error while keeping the last values on screen. A session is deleted only when the provider rejects the refresh token itself, which is the one case where reconnecting is the fix.

Provider calls time out after eight seconds. Failures the bridge hides from clients are written to its log as one line with the route and the error name and message; tokens, authorization codes, and provider response bodies are never logged.
