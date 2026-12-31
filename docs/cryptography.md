# Cryptography

This is the inventory of the cryptography Panodash uses and depends on, and the policy for changing it. It was written in response to the United States government's post-quantum guidance of December 2026 and was last reviewed on December 31, 2026.

It covers the extension, the reference bridge in `apps/bridge`, `@panodash/bridge-core`, and the parts of the Panodash-hosted service that matter for the same review. The hosted service lives in a private repository; see [hosted-bridge.md](hosted-bridge.md) for that boundary.

## Summary

- Panodash uses none of the algorithms the guidance singles out for immediate mitigation: DSA, deprecated Diffie-Hellman groups, and pairing-based cryptography.
- First-party code contains no elliptic-curve cryptography. Elliptic curves under 384 bits (P-256, Ed25519, X25519) appear only in TLS and in signing done by third parties.
- First-party code uses SHA-256, HMAC-SHA256, AES-256-GCM and random values from the platform's cryptographic generator. The guidance does not cover these.
- The one gap under our control was the key exchange the bridge offers on its outbound TLS connections. The bridge now restricts it; see [Outbound TLS from the bridge](#outbound-tls-from-the-bridge).

## Sources and dates

The review used three sources: the NSA joint statement of December 2, 2026, the NIST Cryptographic Algorithm Transitions page as updated on December 30, 2026, and Executive Order 14412. The NSA advisory PDF could not be retrieved during the review and has not been read, so nothing here quotes it.

The dates below are NIST's, as that page stood on December 30, 2026:

| Algorithms | Status |
| --- | --- |
| Elliptic curves under 384 bits, which includes P-256, Ed25519 and X25519 | Deprecated now; disallowed after December 31, 2027 |
| RSA, and elliptic curves of 384 bits or larger | Deprecated after December 31, 2028 |

P-384 and P-521 key exchange and RSA or P-384 certificates are therefore interim choices, not an end state.

## First-party primitives

| Primitive | Where | Purpose |
| --- | --- | --- |
| SHA-256 | `packages/core/src/oauth.ts`, `packages/bridge-core/src/pairing.ts` | PKCE (RFC 7636 S256): the extension derives the challenge and the bridge checks the verifier. |
| SHA-256 | `packages/bridge-core/src/pairing.ts` | Derives a pairing's verification token from its handle and its store id from that token, and hashes one-time codes before they are stored. |
| HMAC-SHA256 | `packages/bridge-core/src/providers.ts` | Signs Withings API requests with the client secret, as Withings requires. |
| AES-256-GCM | `src/keys.ts` in the hosted service | Encrypts provider tokens under a data key, and wraps that data key under the 32-byte key in `HOSTED_TOKEN_KEK`. A SHA-256 digest identifies the wrapped key. |
| Random values | `node:crypto` (`randomBytes`, `randomInt`, `randomUUID`) in `bridge-core`; `crypto.getRandomValues` in the extension | Session handles, OAuth states, one-time codes, pairing codes, refresh lease ids, PKCE verifiers. |

The reference bridge does not encrypt its JSON session store. It relies on file permissions and disk encryption, as [self-hosting.md](self-hosting.md#the-session-store) explains.

## Policy

1. **First-party code uses only symmetric and hash primitives.** That means hash functions, MACs, authenticated symmetric encryption, and random values from the platform's cryptographic generator. Signatures, key agreement and public-key encryption are left to TLS and to the platforms listed under [Vendor-controlled items](#vendor-controlled-items).
2. **A KMS wrapper for `HOSTED_TOKEN_KEK` uses a symmetric key.** The hosted service wraps its data key with a local AES-256-GCM key today. When that moves to a key management service, the KMS key must be symmetric, not an RSA or elliptic-curve key pair.
3. **The bridge offers only approved key-exchange groups on outbound TLS**, unless the operator chooses otherwise.
4. **This document changes with the code.** A change that adds, removes or replaces a primitive, or changes the TLS policy, updates this file in the same pull request.

## TLS

### Outbound TLS from the bridge

The bridge calls provider endpoints over TLS with the global `fetch`. `@panodash/bridge-core` exports the policy for those connections from `packages/bridge-core/src/tls-policy.ts`:

- `DEFAULT_TLS_GROUPS` is `X25519MLKEM768:secp384r1:secp521r1`: the hybrid post-quantum group first, then P-384 and P-521. The rest of this document calls it the approved list.
- `resolveTlsGroups(raw)` is pure and returns `{ groups, warnings }`:
  - unset or empty gives the default list. On a runtime without ML-KEM it falls back to `secp384r1:secp521r1` and adds a warning;
  - `system` leaves the runtime's default untouched;
  - anything else is a colon-separated list of group names. Each name must be one the runtime supports, and the rest of OpenSSL's group-list syntax (`?name`, `-name`, `*name`, `/`, `DEFAULT`) and Node.js's `auto` are refused, because they would add groups that the list does not name. An invalid list throws. A list that contains an elliptic curve under 384 bits without ML-KEM, such as X25519 or P-256, adds a warning. Finite-field Diffie-Hellman groups are not classified.
- `applyTlsGroups(groups)` sets `tls.DEFAULT_ECDH_CURVE`, which governs the global `fetch`; for `system` it does nothing. Only a process entry point calls it. Library code never does, so importing `@panodash/bridge-core` changes nothing by itself.

The reference bridge reads `BRIDGE_TLS_GROUPS`, applies the result before it listens, and shows the policy, either the list or `system`, in its startup log line. Operator guidance is in [self-hosting.md](self-hosting.md#tls-and-cryptography).

The default is fail-closed. A provider that supports only X25519 or P-256 does not connect until the operator sets `BRIDGE_TLS_GROUPS`, and the bridge's log names the refused TLS handshake as the cause. Listing the approved groups first and the deprecated ones last would not be enough, because the server picks the group.

The hosted service adopts the same policy once a `@panodash/bridge-core` release that contains it is published.

### Inbound TLS

The reference bridge serves plain HTTP and expects a reverse proxy to terminate TLS. The key exchange and the certificate a client sees are the proxy's. The extension's own connections, to a bridge and to every provider API, use Chrome's TLS stack, so no code in this repository affects them.

### What the links negotiate

These are results of live probes made in December 2026 with Node.js 24.24.0 and OpenSSL 3.5.10, using the runtime's default groups. The bridge rows cover every provider `@panodash/bridge-core` has: WHOOP, Withings and Google. The extension rows are a sample of the hosts its connectors call, and show what those hosts negotiate with Node.js. Chrome was not measured.

| Link | Key exchange | Certificate | Controlled by |
| --- | --- | --- | --- |
| Panodash-operated hosts behind Render's edge, including `panodash.app` | `X25519MLKEM768` | ECDSA P-256 (Google Trust Services WE1) | Render |
| Bridge to WHOOP (`api.prod.whoop.com`) and Google (`oauth2.googleapis.com`) | `X25519MLKEM768` | P-256 | The provider |
| Bridge to Withings (`wbsapi.withings.net`) | X25519 only | RSA 4096 | The provider, but the bridge chooses what it offers |
| Hosted service to the Clerk and Stripe APIs | `X25519MLKEM768` | P-256 / RSA 2048 | The vendor |
| Extension to Fitbit (`api.fitbit.com`) | `X25519MLKEM768` | P-256 | Chrome and the vendor |
| Extension to Oura (`api.ouraring.com`) | X25519 only | RSA 2048 | Chrome and the vendor |
| Extension to the GitHub API (`api.github.com`) | X25519 only | P-256 | Chrome and the vendor |
| Extension to Open-Meteo (`api.open-meteo.com`) | X25519 only | P-384 | Chrome and the vendor |

With only `X25519MLKEM768:secp384r1:secp521r1` on offer, connections to WHOOP, Withings, Google, Fitbit, Clerk, Stripe and Oura still succeed on Node.js 22.24, 24.24 and 26.15. Withings then negotiates P-521 instead of X25519. `api.github.com` refuses that list, but only the extension calls GitHub, through Chrome.

Both container images support the hybrid group: the reference image (Alpine 3.25, Node.js 26) and the hosted image (`node:22-bookworm-slim`, Node.js 22.24.0) ship OpenSSL 3.5.10.

### Auditing

`npm run audit:tls` runs `scripts/tls-audit.mjs`, which reports what the current Node.js runtime negotiates with a set of hosts. For each host it prints the TLS version, the negotiated group, the leaf certificate's key and the algorithm that signed the leaf.

- **Hosts.** It always probes the default hosts of the bridge's provider endpoints: `api.prod.whoop.com`, `wbsapi.withings.net` and `oauth2.googleapis.com`. Extra hosts are given as `host`, `host:port` or an `https://` URL.
- **`--groups <list>`** offers only the listed groups, colon-separated as in `BRIDGE_TLS_GROUPS`, instead of the runtime's default. The audit does not read `BRIDGE_TLS_GROUPS`, so this is how to see what a policy will negotiate: `npm run audit:tls -- --strict --groups X25519MLKEM768:secp384r1:secp521r1`.
- **`--strict`** passes a host only when it negotiates an ML-KEM group or an elliptic-curve group of 384 bits or more. A smaller curve, finite-field Diffie-Hellman, a static RSA key exchange, a group the runtime cannot name, and a handshake that does not complete all fail.
- **Exit codes.** `0` without `--strict`, whatever the hosts negotiate; `1` when `--strict` is set and a host does not pass; `2` for an unknown option, an argument that is not a host, or a group list the runtime does not accept.
- **Runtime.** Run it with Node.js 24 or newer. On Node.js 22.23 the hybrid group and the leaf signature print as `unknown`, and `--strict` then fails every host that negotiates the hybrid group.

It is not part of CI, because it opens connections to third-party hosts and its result depends on them.

On December 31, 2026, `--strict` failed with the runtime's default groups, because Withings negotiated X25519, and passed for all three provider hosts with `--groups X25519MLKEM768:secp384r1:secp521r1`.

## Vendor-controlled items

Panodash cannot change these. They are tracked here so that each can be raised with its vendor and checked again.

Observed by probe:

| Item | Observed | Controlled by |
| --- | --- | --- |
| Certificate on Panodash-operated hosts | ECDSA P-256. RSA or P-384 would be preferable. | Render |
| Withings API endpoint | Negotiates X25519 with the runtime's default groups, and P-521 when only the approved list is offered. | Withings |
| Oura API endpoint | Negotiates X25519 with the runtime's default groups. It still connects when only the approved list is offered. | Oura |
| GitHub API endpoint | Negotiates X25519 with the runtime's default groups, and refuses the approved list. | GitHub |
| Open-Meteo API endpoint | Negotiates X25519 with the runtime's default groups. | Open-Meteo |

**Not verified by probe.** The algorithms behind the following have not been checked, so this document makes no claim about them:

| Item | Where Panodash relies on it | Controlled by |
| --- | --- | --- |
| npm provenance attestations and registry signatures | Publishing and installing `@panodash/bridge-core` | npm |
| Chrome Web Store package signing | Distributing the extension | Google |
| GitHub and Google OIDC tokens | The publishing workflows: npm Trusted Publishing and Google Cloud Workload Identity Federation | GitHub, Google |
| Clerk session tokens | Accounts on the hosted service | Clerk |
| Maintainers' SSH and commit-signing keys | Pushing and signing commits. Ed25519 or P-256 keys should move to RSA 4096 or ECDSA P-384 as an interim step. | Each maintainer |

## Reporting

Use of deprecated cryptography in Panodash is a valued security report. See [SECURITY.md](../SECURITY.md).
