# Privacy

Panodash is designed around data minimization: it has no Panodash account, analytics pipeline, or hosted metrics database.

## Data stored locally

The extension may store the following in Chrome's local extension storage:

- dashboard layout, theme, and widget settings;
- provider URLs, tokens, or credentials entered by the user;
- current metric snapshots and bounded history;
- optional OAuth bridge URL and opaque session handles.

Two things are kept only in Chrome's session storage, which lives in memory, is never written to disk, and is cleared when the browser closes:

- the short-lived provider access token a bridge hands back, so it is not left on disk between browser sessions;
- a bridge connection that is waiting for the user to finish on the bridge operator's page: the code shown in the widget, the link to that page, and the secrets that tie the attempt to this browser.

The local data remains in the browser profile unless the user exports it, shares a sanitized dashboard, or Chrome synchronizes the profile independently of Panodash. Removing the extension normally removes its extension storage; users can also remove widgets or clear data from the dashboard.

## Managing stored credentials

The dashboard's ⋯ menu lists every credential the extension holds under **Data sources**: shared provider tokens, per-widget OAuth authorizations, and bridge sessions. Each can be supplied, replaced, or removed there, and removing one deletes it from extension storage immediately.

That surface never displays a saved secret. It shows only a masked tail and the date it was stored — enough to tell two tokens apart, not enough to reuse one. Credentials are stored outside the settings object, so a dashboard export does not contain them and cannot restore one that has been removed. Removing a token or a direct OAuth authorization here does not revoke it at the provider; that remains a separate step the user performs there. Removing a bridge session does ask the bridge to revoke it, as described under OAuth bridge.

## Network activity

Panodash contacts only services needed by configured widgets, such as provider APIs, custom endpoints, weather services, or a bridge selected by the user. Optional host permissions are requested in response to user configuration. Panodash does not sell data, use it for advertising, or combine it into an operator-controlled profile.

## OAuth bridge

The optional bridge stores OAuth refresh tokens and provider client secrets. It returns short-lived access tokens; it does not proxy metric responses. A bridge operator can nevertheless mint tokens for stored sessions, so users should trust the operator or self-host.

Connecting through a bridge never puts the session handle in a URL when the bridge supports protocol v2: the extension receives it in a direct reply, after proving it started the flow.

Some bridges link each connection to an account with their operator. When one does, Panodash opens the operator's page in an ordinary tab before the provider's consent screen, and the widget shows a short code that the page also shows. That tab is the operator's site, under the operator's privacy notice; Panodash sends it nothing except the link the bridge supplied, and opens it only if it is HTTPS (or localhost during development). Opening a tab needs no additional browser permission. The extension still has no account of its own and never sees what the user enters there.

Disconnecting a bridge connection deletes its stored refresh token and then asks the provider to revoke the authorization. The deletion always happens; the revocation can fail if the provider is unreachable, in which case the authorization remains listed in the provider's own account settings until it is removed there.

A bridge may also store the provider's identifier for the connected account next to the session, because some providers need it to revoke an authorization or to tell the bridge that the user revoked it elsewhere. Withings returns this identifier with every token. WHOOP exposes it only through a profile permission that also covers name and email, so the bridge requests that permission only when its operator turns it on, and the WHOOP consent screen then lists it. The bridge reads the identifier alone and does not store the name or email.

A paid or community bridge may require activation using a link supplied by that operator. Its account, billing, retention, and subprocessor practices are governed by the operator's privacy notice. The draft disclosure for a future Panodash-hosted service is maintained separately in [hosted-service-privacy.md](hosted-service-privacy.md).

## Exports and sharing

Exports can contain personal metric history and should be handled as sensitive files. Share payloads are sanitized to exclude known credential fields, but users should review custom widget configuration before publishing it.

## Google API Services User Data Policy

Panodash's use and transfer of information received from Google APIs adheres to the [Google API Services User Data Policy](https://developers.google.com/terms/api-services-user-data-policy), including the Limited Use requirements.

- Google widgets fetch data directly from Google APIs inside the user's browser and store snapshots only in local extension storage.
- Neither the extension nor any bridge sends Google user data to third-party analytics, advertising networks, or AI models.
- Each Google service requests only the minimal scope required for that widget (`spreadsheets.readonly`, `analytics.readonly`, `webmasters.readonly`, `calendar.events.readonly`, `gmail.readonly`, `youtube.readonly` / `yt-analytics.readonly`, `adwords`, or `playdeveloperreporting` / `androidpublisher`).
- Removing a Google connection in **Data sources** deletes the stored token immediately and, for bridge connections, revokes the grant at Google (`oauth2.googleapis.com/revoke`).

## Permissions

`storage` persists the dashboard, `alarms` schedules refreshes, and `identity` completes OAuth redirects. Default host permissions cover bundled weather services. Broader HTTP or HTTPS origins are optional and requested only when a user configures a provider requiring them.

For the store-facing declaration, see [../store/privacy-disclosures.md](../store/privacy-disclosures.md). Security reports belong through the process in [../SECURITY.md](../SECURITY.md).
