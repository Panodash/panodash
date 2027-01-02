# Chrome Web Store privacy disclosures

This document is the source of truth for completing store privacy fields. Revalidate it whenever permissions, providers, or data flows change.

## Single purpose

Panodash replaces the new-tab page with a configurable personal metrics dashboard and stores the dashboard's configuration and history locally.

## Permission justifications

| Permission | Justification |
| --- | --- |
| `storage` | Saves widget configuration, layout, settings, snapshots, and history locally. Session storage (in memory, cleared when the browser closes) holds short-lived bridge access tokens and a bridge connection that is waiting for confirmation. |
| `alarms` | Schedules widget refreshes while new-tab pages are closed. |
| `identity` | Completes OAuth redirect flows initiated by the user. |
| Open-Meteo host origins | Fetches weather and geocoding for the built-in weather widget. |
| Optional HTTP/HTTPS origins | Requested only for a provider, bridge, or custom endpoint configured by the user. |

No `tabs` permission is requested. When a bridge chosen by the user requires an account with its operator, the extension opens that operator's page with `chrome.tabs.create`, which needs no permission, and does not read any tab's URL, title, or content.

## Data handling declarations

Panodash may handle website authentication information, user-provided configuration, location entered for weather, and health, developer, or custom API metrics returned by configured data sources. These data are used only to provide the configured dashboard feature.

Panodash does not sell user data, use it for personalized advertising, transfer it for unrelated purposes, or use it for creditworthiness or lending. The project does not operate a server that receives dashboard metric payloads. Data may be sent to a service explicitly selected by the user, such as the relevant provider API or optional OAuth bridge for token exchange.

### Optional OAuth bridge

A bridge is a server the user chooses; the extension ships with no bridge URL.

- **What the extension sends it:** the provider name, the extension's own OAuth redirect URL, a PKCE challenge, and afterwards the opaque session handle. No metric data, settings, or browsing data.
- **What it holds:** the provider refresh token and client secret, and optionally the provider's identifier for the connected account (a numeric user ID), which some providers require for revocation. A bridge that links connections to accounts also holds its operator's reference to the account. None of this is stored by the extension.
- **What the extension holds:** the bridge URL and session handle in local storage; the current access token in session storage only.
- **Operator page:** a bridge may require the user to finish on its operator's website before provider consent. The extension opens that page in a normal tab and displays a short code for comparison. Anything entered there goes to the operator, not to the extension.
- **Disconnect:** removing a bridge connection deletes the refresh token on the bridge and asks the provider to revoke the authorization.

## Remote code

The extension does not execute remotely hosted code. Provider responses are treated as data.

## Review checklist

- Confirm the production manifest matches every permission listed above.
- Confirm the public privacy-policy URL renders `docs/privacy.md` content.
- Confirm screenshots contain no real personal data or credentials.
- Confirm no analytics, telemetry, or new backend data flow was added.
- Confirm bridge access tokens are written to session storage only, and that no `tabs` permission was added.
- Revisit the store's data-use questionnaire for each new provider category.
